import test from 'node:test';
import assert from 'node:assert/strict';
import { assertActive, cancelUnpaidDraft, orderPayload, submitOrder } from '../src/bookvault.js';
import { validateCheckoutInput } from '../src/validation.js';

const env = { BOOKVAULT_API_KEY: 'test-key', BOOKVAULT_TITLE_ISBN: '9658364000016' };
const order = {
  id: 'order-1', customer_name: 'Test Customer', street1: '1 Test Road', city: 'London',
  postal_code: 'SW1A 1AA', country: 'GB', phone: '123456789', email: 'test@example.test', quantity: 1,
};
const response = (data, status = 200) => new Response(JSON.stringify(data), { status });

test('a saved BookVault batch is pending, not production acceptance', async () => {
  const batch = { PodRef: 123, DocRef: order.id, Status: 'BatchPayment', Progress: { Status: 'Created' } };
  assert.equal(orderPayload(order, env.BOOKVAULT_TITLE_ISBN).DocRef, order.id);
  assert.throws(() => assertActive(batch), (error) => error.pendingPayment === true && error.podRef === 123);
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push([url, options.method]);
    if (calls.length === 1) return response(null, 404);
    return response(batch);
  };
  await assert.rejects(submitOrder(env, order, fetcher), (error) => error.pendingPayment === true && error.podRef === 123);
  assert.deepEqual(calls.map(([, method]) => method), ['GET', 'POST', 'GET']);
});

test('an existing BookVault payment draft is monitored without another POST or owner alert', async () => {
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push([url, options.method]);
    return response({ PodRef: 456, DocRef: order.id, Status: 'Draft', Progress: { Status: 'Created' } });
  };
  await assert.rejects(submitOrder(env, order, fetcher),
    (error) => error.pendingPayment === true && error.podRef === 456);
  assert.deepEqual(calls.map(([, method]) => method), ['GET']);
});

test('a BookVault draft with a critical error still escalates', () => {
  assert.throws(() => assertActive({ PodRef: 456, Status: 'Draft', CriticalError: 'Invalid address' }),
    (error) => error.pendingPayment === false);
});

test('existing DocRef prevents a duplicate BookVault POST', async () => {
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push([url, options.method]);
    return response({ PodRef: 123, DocRef: order.id, Status: 'Active' });
  };
  const found = await submitOrder(env, order, fetcher);
  assert.equal(found.PodRef, 123);
  assert.deepEqual(calls.map(([, method]) => method), ['GET']);
});

test('BookVault payload repairs an older unspaced Canadian postal code', () => {
  const payload = orderPayload({ ...order, country: 'CA', postal_code: 'K1A0B1' }, env.BOOKVAULT_TITLE_ISBN);
  assert.equal(payload.Address.Postcode, 'K1A 0B1');
});

test('BookVault payload formats a customer-confirmed Greek postcode without changing its digits', () => {
  const payload = orderPayload({ ...order, country: 'GR', postal_code: '11524' }, env.BOOKVAULT_TITLE_ISBN);
  assert.equal(payload.Address.Postcode, '115 24');
  assert.throws(() => orderPayload({ ...order, country: 'GR', postal_code: '1152' }, env.BOOKVAULT_TITLE_ISBN),
    /invalid/);
});

test('Greek checkout rejects an incomplete postcode before payment', () => {
  const input = { customer_name: 'Test Customer', email: 'test@example.test', phone: '1234567890',
    country_code: 'GR', street1: '1 Test Road', city: 'Athens', postal_code: '1152' };
  assert.equal(validateCheckoutInput(input).postal_code, 'Enter a Greek postcode with five digits, such as 123 45.');
  assert.equal(validateCheckoutInput({ ...input, postal_code: '11524' }).postal_code, undefined);
  assert.equal(validateCheckoutInput({ ...input, postal_code: '115 24' }).postal_code, undefined);
});

test('refund cancellation refuses an active BookVault order', async () => {
  const fetcher = async () => response({ PodRef: 123, DocRef: order.id, Status: 'Active' });
  await assert.rejects(cancelUnpaidDraft(env, order.id, 123, fetcher), /not a verified unpaid draft/);
});
