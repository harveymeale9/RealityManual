const UK_PARTNER_ID = 1;
const BOOK_PRICE_CENTS = 6500;
const PREFERRED_US_SERVICE = 'USPS Consolidator';
const RATE_URL = 'https://api.frankfurter.dev/v2/rate/GBP/USD';
const MAX_RATE_AGE_MS = 7 * 24 * 60 * 60 * 1000;

async function bookvaultQuote(env, countryCode, postalCode, quantity, shippingOption, fetcher) {
  if (!env.BOOKVAULT_API_KEY || !env.BOOKVAULT_TITLE_ISBN) {
    throw new Error('BookVault quote configuration is incomplete.');
  }
  const requestBody = JSON.stringify({
    OrderLines: [{ LineNumber: 1, ISBN: env.BOOKVAULT_TITLE_ISBN, Quantity: quantity }],
    CountryCode: countryCode,
    AreaCode: postalCode,
    ServiceLevel: 'NotSpecified',
    PartnerID: UK_PARTNER_ID,
    Currency: 'GBP',
    ShipmentDate: new Date().toISOString(),
  });
  let response;
  // Dispatch is a read-only quote despite its POST method. Retry only transient
  // supplier 5xx responses; never invent a price or retry order/payment writes.
  let timeoutRetries = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      response = await fetcher(`${env.BOOKVAULT_API_BASE_URL || 'https://api.bookvault.app/v3'}/Dispatch`, {
        method: 'POST',
        headers: {
          authorization: `basic ${env.BOOKVAULT_API_KEY}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: requestBody,
        signal: AbortSignal.timeout(7000),
      });
    } catch (error) {
      // A quote has no fulfillment side effect. Retry one supplier timeout,
      // but keep the worst-case request inside the browser's 20-second limit.
      if (!['TimeoutError', 'AbortError'].includes(error?.name) || timeoutRetries++ || attempt === 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
      continue;
    }
    if (response.ok || ![500, 502, 503, 504].includes(response.status) || attempt === 2) break;
    await response.body?.cancel?.();
    await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
  }
  if (!response.ok) throw new Error(`BookVault dispatch quote failed (${response.status}).`);
  const data = await response.json();
  if (Number(data?.PartnerID) !== UK_PARTNER_ID || !Array.isArray(data.Services) || !data.Services.length) {
    throw new Error('BookVault did not return UK partner shipping services.');
  }
  const valid = data.Services.filter((service) =>
    Number.isFinite(Number(service.DelTotal)) && Number(service.DelTotal) >= 0);
  if (!valid.length) throw new Error('BookVault returned no valid shipping prices.');
  const cheapest = (items) => items.reduce((min, service) =>
    Number(service.DelTotal) < Number(min.DelTotal) ? service : min, items[0]);
  const tracked = valid.filter((service) => service.Tracked === true);
  const untracked = valid.filter((service) => service.Tracked === false);
  const cheapestTracked = tracked.length ? cheapest(tracked) : null;
  const cheapestUntracked = untracked.length ? cheapest(untracked) : null;
  // Never offer untracked when tracked costs the same or less, even if a
  // previously selected untracked service becomes dearer between quotes.
  const offerUntracked = cheapestUntracked && countryCode !== 'US' &&
    (!cheapestTracked || Number(cheapestUntracked.DelTotal) < Number(cheapestTracked.DelTotal));
  const preferred = countryCode === 'US' ? valid.find((service) => service.ServName === PREFERRED_US_SERVICE && service.Tracked === true) : null;
  if (countryCode === 'US' && !cheapestTracked) throw new Error('No tracked US delivery service is available.');
  const normal = countryCode === 'US' ? (preferred || cheapestTracked) : cheapest(valid);
  // A near-free tracked upgrade is worth selecting by default. Otherwise
  // preserve the inexpensive untracked default and let the buyer opt in.
  const defaultService = normal.Tracked === false && cheapestTracked &&
    Number(cheapestTracked.DelTotal) - Number(normal.DelTotal) <= 0.50
    ? cheapestTracked : normal;
  const chosen = shippingOption === 'tracked' ? cheapestTracked
    : shippingOption === 'untracked' && countryCode !== 'US' ? (offerUntracked ? cheapestUntracked : cheapestTracked)
      : shippingOption === 'auto' ? defaultService : null;
  if (!chosen) throw new Error('The selected shipping service is unavailable for this destination.');
  return {
    shippingPriceGbpCents: Math.round(Number(chosen.DelTotal) * 100),
    serviceName: chosen.ServName || null,
    serviceId: Number(chosen.ServID) || null,
    minDeliveryDays: Number(chosen.MinDeliveryDays) > 0 ? Number(chosen.MinDeliveryDays) : null,
    maxDeliveryDays: Number(chosen.MaxDeliveryDays) > 0 ? Number(chosen.MaxDeliveryDays) : null,
    shippingOption: chosen.Tracked === true ? 'tracked' : 'untracked',
    options: [offerUntracked ? { option: 'untracked', gbpCents: Math.round(Number(cheapestUntracked.DelTotal) * 100) } : null,
      cheapestTracked ? { option: 'tracked', gbpCents: Math.round(Number(cheapestTracked.DelTotal) * 100) } : null].filter(Boolean),
  };
}

export async function gbpUsdRate(fetcher, now) {
  const response = await fetcher(RATE_URL, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`GBP/USD rate request failed (${response.status}).`);
  const data = await response.json();
  const rate = Number(data.rate);
  const publishedAt = Date.parse(`${data.date}T00:00:00Z`);
  if (data.base !== 'GBP' || data.quote !== 'USD' || !Number.isFinite(rate) || rate <= 0 ||
      !Number.isFinite(publishedAt) || publishedAt > now + 86400000 || now - publishedAt > MAX_RATE_AGE_MS) {
    throw new Error('GBP/USD rate response is invalid or stale.');
  }
  return rate;
}

export async function calculateTotal(env, countryCode, postalCode, quantity = 1, shippingOption = 'auto', fetcher = fetch, now = Date.now()) {
  if (!/^[A-Z]{2}$/.test(countryCode) || !postalCode || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
    throw new Error('Invalid shipping destination or quantity.');
  }
  if (!['auto', 'tracked', 'untracked'].includes(shippingOption)) throw new Error('Invalid shipping option.');
  const quote = await bookvaultQuote(env, countryCode, postalCode, quantity, shippingOption, fetcher);
  const rate = await gbpUsdRate(fetcher, now);
  const shippingPriceCents = Math.ceil(quote.shippingPriceGbpCents * rate);
  let shippingUpgraded = false;
  if (quantity > 1) {
    try {
      const baseline = await bookvaultQuote(env, countryCode, postalCode, 1, shippingOption, fetcher);
      shippingUpgraded = Boolean(baseline.serviceName) && baseline.serviceName !== quote.serviceName;
    } catch {
      // Baseline is informational only; the authoritative quantity quote above succeeded.
    }
  }
  return {
    bookPriceCents: BOOK_PRICE_CENTS,
    bookSubtotalCents: BOOK_PRICE_CENTS * quantity,
    shippingPriceCents,
    totalPriceCents: BOOK_PRICE_CENTS * quantity + shippingPriceCents,
    currency: 'usd',
    quantity,
    serviceName: quote.serviceName,
    serviceId: quote.serviceId,
    minDeliveryDays: quote.minDeliveryDays,
    maxDeliveryDays: quote.maxDeliveryDays,
    shippingUpgraded,
    shippingOption: quote.shippingOption,
    shippingOptions: quote.options.map((option) => ({ option: option.option, priceCents: Math.ceil(option.gbpCents * rate) })),
  };
}
