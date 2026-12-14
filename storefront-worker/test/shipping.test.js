import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateTotal } from '../src/shipping.js';

const env = { BOOKVAULT_API_KEY: 'fixture-key', BOOKVAULT_TITLE_ISBN: '9780000000000' };
const now = Date.parse('2026-11-14T12:00:00Z');

function fixtureFetch({ services, fxDate = '2026-11-13', failQuote = false, failFx = false }) {
  const seen = [];
  const fetcher = async (url, options) => {
    seen.push({ url, options });
    if (url.endsWith('/Dispatch')) {
      if (failQuote) return { ok: false, status: 503 };
      return { ok: true, json: async () => ({ PartnerID: 1, Services: services(JSON.parse(options.body).OrderLines[0].Quantity) }) };
    }
    if (failFx) return { ok: false, status: 503 };
    return { ok: true, json: async () => ({ base: 'GBP', quote: 'USD', rate: 1.25, date: fxDate }) };
  };
  return { fetcher, seen };
}

test('matches live US preferred-service pricing and includes quantity', async () => {
  const { fetcher, seen } = fixtureFetch({ services: (quantity) => quantity === 1
    ? [
      { ServName: 'Fedex Priority', ServID: 2, DelTotal: 10, Tracked: true },
      { ServName: 'USPS Consolidator', ServID: 4, DelTotal: 12, Tracked: true },
    ]
    : [{ ServName: 'Fedex Priority', ServID: 2, DelTotal: 18, Tracked: true }] });
  const one = await calculateTotal(env, 'US', '10001', 1, 'auto', fetcher, now);
  assert.equal(one.shippingPriceCents, 1500);
  assert.equal(one.serviceId, 4);
  const two = await calculateTotal(env, 'US', '10001', 2, 'auto', fetcher, now);
  assert.equal(two.shippingPriceCents, 2250);
  assert.equal(two.totalPriceCents, 15250);
  assert.equal(two.shippingUpgraded, true);
  const dispatch = seen.filter((item) => item.url.endsWith('/Dispatch'));
  assert.equal(JSON.parse(dispatch[1].options.body).Currency, 'GBP');
  assert.equal(JSON.parse(dispatch[1].options.body).PartnerID, 1);
  assert.equal(JSON.parse(dispatch[1].options.body).OrderLines[0].Quantity, 2);
});

test('retries a transient supplier 500 for a quote but not a permanent 400', async () => {
  let dispatchCalls = 0;
  const transient = async (url) => {
    if (url.endsWith('/Dispatch')) {
      dispatchCalls++;
      if (dispatchCalls < 3) return { ok: false, status: 500 };
      return { ok: true, json: async () => ({ PartnerID: 1, Services: [
        { ServName: 'Tracked', ServID: 8, DelTotal: 9.99, Tracked: true },
      ] }) };
    }
    return { ok: true, json: async () => ({ base: 'GBP', quote: 'USD', rate: 1.25, date: '2026-11-13' }) };
  };
  const quote = await calculateTotal(env, 'IS', '101', 1, 'auto', transient, now);
  assert.equal(dispatchCalls, 3);
  assert.equal(quote.shippingPriceCents, 1249);

  let badRequestCalls = 0;
  await assert.rejects(calculateTotal(env, 'IS', '101', 1, 'auto', async () => {
    badRequestCalls++;
    return { ok: false, status: 400 };
  }, now), /BookVault dispatch quote failed \(400\)/);
  assert.equal(badRequestCalls, 1);
});

test('retries one timed-out read-only dispatch quote without retrying unrelated failures', async () => {
  const services = [{ ServName: 'Tracked', ServID: 8, DelTotal: 9.99, Tracked: true }];
  let dispatchCalls = 0;
  const transient = async (url) => {
    if (url.endsWith('/Dispatch')) {
      dispatchCalls++;
      if (dispatchCalls === 1) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      return { ok: true, json: async () => ({ PartnerID: 1, Services: services }) };
    }
    return { ok: true, json: async () => ({ base: 'GBP', quote: 'USD', rate: 1.25, date: '2026-11-13' }) };
  };
  const quote = await calculateTotal(env, 'SG', '018956', 1, 'auto', transient, now);
  assert.equal(quote.shippingPriceCents, 1249);
  assert.equal(dispatchCalls, 2);

  dispatchCalls = 0;
  await assert.rejects(calculateTotal(env, 'SG', '018956', 1, 'auto', async (url) => {
    if (url.endsWith('/Dispatch')) dispatchCalls++;
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  }, now), { name: 'TimeoutError' });
  assert.equal(dispatchCalls, 2);

  let otherFailureCalls = 0;
  await assert.rejects(calculateTotal(env, 'SG', '018956', 1, 'auto', async () => {
    otherFailureCalls++;
    throw new Error('unrelated failure');
  }, now), /unrelated failure/);
  assert.equal(otherFailureCalls, 1);
});

test('quote or FX failure closes checkout rather than inventing a price', async () => {
  const services = () => [{ ServName: 'Tracked', ServID: 8, DelTotal: 9.99, Tracked: true }];
  await assert.rejects(calculateTotal(env, 'GB', 'SW1A 1AA', 1,
    'auto', fixtureFetch({ services, failQuote: true }).fetcher, now), /BookVault/);
  await assert.rejects(calculateTotal(env, 'GB', 'SW1A 1AA', 1,
    'auto', fixtureFetch({ services, failFx: true }).fetcher, now), /rate request failed/);
  await assert.rejects(calculateTotal(env, 'GB', 'SW1A 1AA', 1,
    'auto', fixtureFetch({ services, fxDate: '2026-10-01' }).fetcher, now), /stale/);
});

test('untracked stays the default for costly upgrades; explicit tracked choice uses cheapest tracked service', async () => {
  const services = () => [
    { ServName: 'World Post', ServID: 125, DelTotal: 17.41, Tracked: false },
    { ServName: 'World Post', ServID: 122, DelTotal: 39.69, Tracked: true },
    { ServName: 'Fedex', ServID: 18, DelTotal: 38.19, Tracked: true },
  ];
  const { fetcher } = fixtureFetch({ services });
  const normal = await calculateTotal(env, 'CA', 'M5V 2T6', 1, 'auto', fetcher, now);
  const tracked = await calculateTotal(env, 'CA', 'M5V 2T6', 1, 'tracked', fetcher, now);
  assert.equal(normal.serviceId, 125);
  assert.equal(normal.shippingOption, 'untracked');
  assert.equal(tracked.serviceId, 18);
  assert.equal(tracked.shippingPriceCents, 4774);
  assert.deepEqual(normal.shippingOptions, [
    { option: 'untracked', priceCents: 2177 },
    { option: 'tracked', priceCents: 4774 },
  ]);
});

test('near-free tracked upgrade defaults on; buyer can still choose untracked', async () => {
  const { fetcher } = fixtureFetch({ services: () => [
    { ServName: 'World Post', ServID: 125, DelTotal: 10.15, Tracked: false },
    { ServName: 'World Post', ServID: 122, DelTotal: 10.43, Tracked: true },
  ] });
  const normal = await calculateTotal(env, 'FR', '75001', 1, 'auto', fetcher, now);
  const untracked = await calculateTotal(env, 'FR', '75001', 1, 'untracked', fetcher, now);
  assert.equal(normal.serviceId, 122);
  assert.equal(normal.shippingOption, 'tracked');
  assert.equal(untracked.serviceId, 125);
  await assert.rejects(calculateTotal(env, 'FR', '75001', 1, 'invalid', fetcher, now), /Invalid shipping option/);
});

test('a more expensive untracked service is never offered, including after an explicit prior choice', async () => {
  const { fetcher } = fixtureFetch({ services: () => [
    { ServName: 'World Post', ServID: 122, DelTotal: 22.56, Tracked: true },
    { ServName: 'World Post', ServID: 125, DelTotal: 26.12, Tracked: false },
  ] });
  const normal = await calculateTotal(env, 'TH', '10110', 1, 'auto', fetcher, now);
  assert.equal(normal.serviceId, 122);
  assert.equal(normal.shippingOption, 'tracked');
  assert.deepEqual(normal.shippingOptions, [{ option: 'tracked', priceCents: 2820 }]);
  const priorChoice = await calculateTotal(env, 'TH', '10110', 1, 'untracked', fetcher, now);
  assert.equal(priorChoice.serviceId, 122);
  assert.equal(priorChoice.shippingOption, 'tracked');
  assert.deepEqual(priorChoice.shippingOptions, [{ option: 'tracked', priceCents: 2820 }]);
});

test('US never silently falls back to an untracked service', async () => {
  const { fetcher } = fixtureFetch({ services: () => [
    { ServName: 'USPS Consolidator', ServID: 128, DelTotal: 13.64, Tracked: false },
    { ServName: 'Fedex', ServID: 55, DelTotal: 33.99, Tracked: true },
  ] });
  const quote = await calculateTotal(env, 'US', '10001', 1, 'auto', fetcher, now);
  assert.equal(quote.serviceId, 55);
  assert.equal(quote.shippingOption, 'tracked');
  await assert.rejects(calculateTotal(env, 'US', '10001', 1, 'untracked', fetcher, now), /unavailable/);
});
