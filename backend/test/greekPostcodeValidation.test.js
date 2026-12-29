const test = require('node:test');
const assert = require('node:assert/strict');
process.env.BOOKVAULT_TITLE_ISBN = '9781234567890';
const { validateCheckoutInput } = require('../src/lib/validation');
const bookvault = require('../src/services/bookvaultService');

const order = {
  customer_name: 'Test Customer', email: 'test@example.test', phone: '1234567890',
  country_code: 'GR', street1: '1 Test Road', city: 'Athens', postal_code: '11524',
};

test('Greek checkout accepts five digits with or without the standard space', () => {
  assert.equal(validateCheckoutInput(order).postal_code, undefined);
  assert.equal(validateCheckoutInput({ ...order, postal_code: '115 24' }).postal_code, undefined);
  assert.equal(validateCheckoutInput({ ...order, postal_code: '1152' }).postal_code,
    'Enter a Greek postcode with five digits, such as 123 45.');
});

test('fallback BookVault payload preserves Greek postcode digits and adds standard spacing', () => {
  const payload = bookvault.orderPayload({ ...order, country: 'GR', id: 'test-gr', quantity: 1,
    book_price_cents: 6500, shipping_price_cents: 1000,
    total_price_cents: 7500, currency: 'usd' }, 1.3);
  assert.equal(payload.Address.Postcode, '115 24');
});
