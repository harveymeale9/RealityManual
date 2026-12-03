const test = require('node:test');
const assert = require('node:assert/strict');
const { validateCheckoutInput } = require('../src/lib/validation');

const order = {
  customer_name: 'Test Customer', email: 'test@example.test', phone: '1234567890',
  country_code: 'NL', street1: '1 Test Road', city: 'Test City', postal_code: '1234',
};

test('Dutch checkout requires four digits and two letters before payment', () => {
  assert.equal(validateCheckoutInput(order).postal_code, 'Enter a Dutch postcode in the format 1234 AB.');
  assert.equal(validateCheckoutInput({ ...order, postal_code: '1234 AB' }).postal_code, undefined);
  assert.equal(validateCheckoutInput({ ...order, postal_code: '1234ab' }).postal_code, undefined);
});
