// BookVault API client.
//
// Docs: https://api.bookvault.app/v3/docs (ReDoc UI over the OpenAPI spec at
// https://api.bookvault.app/v3/swagger/docs/v3 — fetched directly since the
// ReDoc page itself renders client-side and isn't scrapeable). Researched
// 2026-09-17, see CLAUDE.md §64 for a summary of what's implemented here vs.
// what's still outstanding (order creation, fulfillment confirmation).
//
// Auth: `Authorization: basic <api key>` — a literal "basic " prefix on the
// raw key, NOT base64-encoded HTTP Basic auth, per
// https://help.bookvault.app/api-setup. BookVault has no sandbox — every
// call here hits their live API (see config.js and CLAUDE.md §26).

const config = require('../config');
const { latestGbpUsdRate } = require('./exchangeRateService');

const REQUEST_TIMEOUT_MS = 8000;
// The title is printed by BookVault UK. Partner 1 is confirmed by the live
// accepted order and by /Dispatch's PartnerID response; do not let BookVault
// choose a different partner for a shipping quote than the order uses.
const UK_PARTNER_ID = 1;

function authHeader() {
  return `basic ${config.bookvault.apiKey}`;
}

async function request(method, path, body) {
  if (!config.bookvault.apiKey) {
    throw new Error('BOOKVAULT_API_KEY is not configured.');
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(`${config.bookvault.apiBaseUrl}${path}`, {
      method,
      headers: {
        Authorization: authHeader(),
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });

    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }

    if (!res.ok) {
      const message = (data && data.Message) || (typeof data === 'string' ? data : null) || `BookVault ${method} ${path} returned ${res.status}`;
      const error = new Error(message);
      error.status = res.status;
      throw error;
    }

    return data;
  } finally {
    clearTimeout(timeout);
  }
}

function declaredBookValueGbp(order, rate) {
  const quantity = Number(order.quantity);
  const unitCents = Number(order.book_price_cents);
  const shippingCents = Number(order.shipping_price_cents);
  const totalCents = Number(order.total_price_cents);
  if (String(order.currency || '').toLowerCase() !== 'usd' ||
      !Number.isSafeInteger(quantity) || quantity < 1 ||
      !Number.isSafeInteger(unitCents) || unitCents <= 0 ||
      !Number.isSafeInteger(shippingCents) || shippingCents < 0 ||
      !Number.isSafeInteger(totalCents) || !Number.isFinite(rate) || rate <= 0) {
    throw new Error('Cannot determine the paid book value for customs.');
  }
  const bookCents = unitCents * quantity;
  if (!Number.isSafeInteger(bookCents) || totalCents - shippingCents !== bookCents) {
    throw new Error('Paid book value does not match order total for customs.');
  }
  const declaredValue = Math.round(bookCents / rate) / 100;
  if (!Number.isFinite(declaredValue) || declaredValue <= 0) {
    throw new Error('Converted book value is invalid for customs.');
  }
  return declaredValue;
}

function orderPayload(order, rate) {
  if (!config.bookvault.titleIsbn) {
    throw new Error('BOOKVAULT_TITLE_ISBN is not configured.');
  }

  const dispatchRequest = order.shipping_service_id
    ? { RequestedService: 'Specified', RequestedServID: [Number(order.shipping_service_id)] }
    : { RequestedService: 'CheapestTracked' };

  const payload = {
    Status: 'Active',
    DocRef: order.id,
    CustRef: order.id,
    PartnerID: UK_PARTNER_ID,
    ProductionLevel: 'Standard',
    DispatchRequest: dispatchRequest,
    Notifications: { NotifyCustomer: false },
    Address: {
      Addressee: order.customer_name,
      Address1: order.street1,
      Address2: order.street2 || '',
      Town: order.city,
      County: order.state || order.city,
      Postcode: String(order.country).toUpperCase() === 'GR' && /^\d{3} ?\d{2}$/.test(String(order.postal_code).trim())
        ? String(order.postal_code).trim().replace(/^(\d{3}) ?(\d{2})$/, '$1 $2') : order.postal_code,
      Country: { ISO_Code: order.country },
      TelNumber: order.phone,
      Email: order.email,
    },
    OrderLines: [{
      LineNumber: 1,
      ISBN: config.bookvault.titleIsbn,
      Quantity: Number(order.quantity),
    }],
  };

  // BookVault requires an explicit declaration when a UK account sends an
  // order overseas. The storefront does not collect destination duties or
  // taxes (terms.html), so DDU keeps those charges with the recipient. The
  // supplier's UseOrderValue means its production cost, not our sale price.
  // Declare the customer's paid goods value excluding shipping instead.
  if (String(order.country || '').toUpperCase() !== 'GB') {
    payload.CustomsDeclaration = {
      UseOrderValue: false,
      DeclaredValue: declaredBookValueGbp(order, rate),
      HSCode: '49019900',
      UseIOSS: false,
      IncoTerms: 'DDU',
    };
  }

  return payload;
}

function assertAcceptedOrder(data) {
  const status = String(data?.Status || '').toLowerCase();
  if (!data || data.CriticalError || !data.PodRef ||
      (status && status !== 'active' && status !== 'batchpayment')) {
    const messages = Array.isArray(data?.Messages)
      ? data.Messages.map((message) => message.Message || message.Text || JSON.stringify(message)).join('; ')
      : '';
    const error = new Error(messages || 'BookVault did not accept the order.');
    if (data?.PodRef) error.podRef = data.PodRef;
    throw error;
  }
  return data;
}

async function findOrderByDocRef(docRef) {
  try {
    return await request('GET', `/Order?DocRef=${encodeURIComponent(docRef)}`);
  } catch (err) {
    if (err.status === 404 || /not found/i.test(err.message)) return null;
    throw err;
  }
}

async function cancelUnpaidDraft(docRef, podRef) {
  let order = null;
  if (podRef) {
    try { order = await getOrder(podRef); }
    catch (error) { if (error.status !== 404) throw error; }
  }
  if (!order) order = await findOrderByDocRef(docRef);
  if (!order) return true;
  if (order.DocRef && order.DocRef !== docRef) throw new Error('BookVault reference mismatch; refund requires manual review.');
  if (String(order.Status).toLowerCase() === 'deleted') return true;
  if (String(order.Status).toLowerCase() !== 'batchpayment' || String(order.Progress?.Status).toLowerCase() !== 'created') {
    throw new Error('BookVault order is not a verified unpaid draft; refund requires manual review.');
  }
  await request('DELETE', `/Order?PodRef=${encodeURIComponent(order.PodRef)}`);
  try {
    const after = await getOrder(order.PodRef);
    if (String(after?.Status).toLowerCase() !== 'deleted') {
      throw new Error('BookVault draft still exists after cancellation; refund requires manual review.');
    }
  } catch (error) { if (error.status !== 404) throw error; }
  const byReference = await findOrderByDocRef(docRef);
  if (byReference && String(byReference.Status).toLowerCase() !== 'deleted') {
    throw new Error('BookVault draft still exists after cancellation; refund requires manual review.');
  }
  return true;
}

function assertExistingOrderPaid(order) {
  if (!order?.PodRef) return null;
  // A failed saved-card submission can leave a BookVault draft with a PodRef.
  // Returning that reference as accepted sends a false customer confirmation.
  // Never POST another order with the same DocRef; wait for an actual Active
  // state or let the existing retry/refund policy handle it.
  if (String(order.Status || '').toLowerCase() !== 'active') {
    const error = new Error('Existing BookVault order is not active (status: ' + String(order.Status || 'unknown') + ').');
    error.podRef = order.PodRef;
    // Scheduled card collection may leave a saved order here for hours.
    error.pendingPayment = isAwaitingBookVaultPayment(order);
    throw error;
  }
  return order;
}

function isScheduledPaymentPending(order) {
  return String(order?.Status || '').toLowerCase() === 'batchpayment' &&
    String(order?.Progress?.Status || '').toLowerCase() === 'created';
}

function isAwaitingBookVaultPayment(order) {
  return isScheduledPaymentPending(order) || (Boolean(order?.PodRef) &&
    String(order.Status || '').toLowerCase() === 'draft' && !order.CriticalError);
}

async function submitOrder(order) {
  // BookVault has no idempotency key. Looking up our unique DocRef before
  // POSTing prevents duplicate print orders after webhook retries or a
  // timeout where BookVault accepted the order but our response was lost.
  const existing = order.bookvault_order_id
    ? await getOrder(order.bookvault_order_id)
    : await findOrderByDocRef(order.id);
  if (existing?.PodRef) return assertExistingOrderPaid(existing);

  const rate = String(order.country || '').toUpperCase() === 'GB' ? null : await latestGbpUsdRate();

  const data = await request(
    'POST',
    '/Order?payMethod=Saved',
    orderPayload(order, rate),
  );
  // A BatchPayment response is a saved, pending payment rather than a hard
  // rejection. Its GET state below determines whether to wait or escalate.
  const created = assertAcceptedOrder(data);
  // A PodRef in the POST response can still be an unpaid draft. Check the
  // saved order before claiming printer acceptance to the storefront.
  try {
    return assertExistingOrderPaid(await getOrder(created.PodRef));
  } catch (error) {
    error.podRef = created.PodRef;
    // The read-after-write can briefly lag a saved BatchPayment response.
    // Keep its reference and retry the GET without a duplicate POST.
    if (String(created.Status || '').toLowerCase() === 'batchpayment' && error.status === 404) {
      error.pendingPayment = true;
    }
    throw error;
  }
}

async function getOrder(podRef) {
  return request('GET', `/Order?PodRef=${encodeURIComponent(podRef)}`);
}

// Harvey's explicit instruction (2026-09-17): USPS Consolidator must always
// be used for US orders when BookVault offers it, not just "whatever happens
// to be cheapest" — verified by direct API testing that it's already the
// cheapest US option today (vs. Fedex Priority), but that's a coincidence of
// current pricing, not a guarantee, and it can disappear from the list
// entirely for a large enough order (its weight bracket tops out somewhere
// between qty 3 and qty 5 — see CLAUDE.md §66). Match by name rather than a
// hardcoded ServID since BookVault doesn't document ServID stability.
const PREFERRED_SERVICE_NAME = 'USPS Consolidator';

// Get a live shipping quote for the given quantity of books to a
// country/postcode. Returns a GBP price from BookVault UK, the selected
// service, and BookVault's estimated delivery-day range or throws. Callers
// must convert GBP to storefront USD; a quote failure blocks checkout.
//
// POST /Dispatch — "Loads all the available dispatch services based on the
// supplied data to give you the current prices". ServiceLevel "NotSpecified"
// asks for every available service rather than letting BookVault pre-filter
// to just one, so PREFERRED_SERVICE_NAME can be matched by name against the
// full list. For non-US destinations the default is the cheapest service,
// unless tracked costs at most £0.50 extra; shoppers can opt into the
// cheapest tracked service. US deliveries require a tracked service.
async function getShippingQuote({ countryCode, postalCode, quantity = 1, shippingOption = 'auto' }) {
  if (!config.bookvault.titleIsbn) {
    throw new Error('BOOKVAULT_TITLE_ISBN is not configured.');
  }

  const body = {
    OrderLines: [
      {
        LineNumber: 1,
        ISBN: config.bookvault.titleIsbn,
        Quantity: quantity,
      },
    ],
    CountryCode: countryCode,
    AreaCode: postalCode,
    ServiceLevel: 'NotSpecified',
    PartnerID: UK_PARTNER_ID,
    Currency: 'GBP', // quote in the UK partner's actual billing currency
    ShipmentDate: new Date().toISOString(),
  };

  const data = await request('POST', '/Dispatch', body);
  if (Number(data?.PartnerID) !== UK_PARTNER_ID) {
    throw new Error('BookVault did not quote the UK print partner.');
  }
  const services = Array.isArray(data?.Services) ? data.Services : [];

  if (services.length === 0) {
    throw new Error(`BookVault returned no shipping services for ${countryCode}/${postalCode}.`);
  }

  const valid = services.filter((s) => Number.isFinite(Number(s.DelTotal)) && Number(s.DelTotal) >= 0);
  if (!valid.length) throw new Error('BookVault returned no valid shipping prices.');
  const cheapest = (items) => items.reduce((min, s) => Number(s.DelTotal) < Number(min.DelTotal) ? s : min, items[0]);
  const tracked = valid.filter((s) => s.Tracked === true);
  const untracked = valid.filter((s) => s.Tracked === false);
  const cheapestTracked = tracked.length ? cheapest(tracked) : null;
  const cheapestUntracked = untracked.length ? cheapest(untracked) : null;
  // Never offer untracked when tracked costs the same or less, including
  // when an earlier untracked selection becomes dearer between quotes.
  const offerUntracked = cheapestUntracked && countryCode !== 'US' &&
    (!cheapestTracked || Number(cheapestUntracked.DelTotal) < Number(cheapestTracked.DelTotal));
  const preferred = countryCode === 'US' ? valid.find((s) => s.ServName === PREFERRED_SERVICE_NAME && s.Tracked === true) : null;
  if (countryCode === 'US' && !cheapestTracked) throw new Error('No tracked US delivery service is available.');
  const normal = countryCode === 'US' ? (preferred || cheapestTracked) : cheapest(valid);
  const defaultService = normal.Tracked === false && cheapestTracked &&
    Number(cheapestTracked.DelTotal) - Number(normal.DelTotal) <= 0.50 ? cheapestTracked : normal;
  const chosen = shippingOption === 'tracked' ? cheapestTracked
    : shippingOption === 'untracked' && countryCode !== 'US' ? (offerUntracked ? cheapestUntracked : cheapestTracked)
      : shippingOption === 'auto' ? defaultService : null;
  if (!chosen) throw new Error('The selected shipping service is unavailable for this destination.');

  return {
    shippingPriceCents: Math.round(Number(chosen.DelTotal) * 100),
    currency: 'GBP',
    serviceName: chosen.ServName || null,
    serviceId: Number(chosen.ServID) || null,
    minDeliveryDays: Number(chosen.MinDeliveryDays) > 0 ? Number(chosen.MinDeliveryDays) : null,
    maxDeliveryDays: Number(chosen.MaxDeliveryDays) > 0 ? Number(chosen.MaxDeliveryDays) : null,
    shippingOption: chosen.Tracked === true ? 'tracked' : 'untracked',
    options: [offerUntracked ? { option: 'untracked', gbpCents: Math.round(Number(cheapestUntracked.DelTotal) * 100) } : null,
      cheapestTracked ? { option: 'tracked', gbpCents: Math.round(Number(cheapestTracked.DelTotal) * 100) } : null].filter(Boolean),
  };
}

module.exports = { getShippingQuote, submitOrder, getOrder, findOrderByDocRef, cancelUnpaidDraft, orderPayload, declaredBookValueGbp, assertExistingOrderPaid, isScheduledPaymentPending, isAwaitingBookVaultPayment, UK_PARTNER_ID };
