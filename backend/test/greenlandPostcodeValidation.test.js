const test = require('node:test');
const assert = require('node:assert/strict');
const { validateCheckoutInput } = require('../src/lib/validation');

const order = {
  customer_name: 'Test Customer', email: 'test@example.test', phone: '1234567890',
  country_code: 'DK', street1: '1 Test Road', city: 'Nuuk', postal_code: '3900',
};

test('fallback checkout blocks a Greenland postcode under Denmark', () => {
  assert.match(validateCheckoutInput(order).postal_code, /Select Greenland/);
  assert.equal(validateCheckoutInput({ ...order, country_code: 'GL' }).postal_code, undefined);
  assert.equal(validateCheckoutInput({ ...order, postal_code: '2100', city: 'Copenhagen' }).postal_code, undefined);
});
