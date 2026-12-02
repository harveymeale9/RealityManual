const test = require('node:test');
const assert = require('node:assert/strict');
const { validateCheckoutInput } = require('../src/lib/validation');

const order = {
  customer_name: 'Test Customer', email: 'test@example.test', phone: '1234567890',
  country_code: 'FR', street1: '1 Test Road', city: 'Test City', postal_code: '6930',
};

test('French checkout requires five postal digits before payment', () => {
  assert.equal(validateCheckoutInput(order).postal_code, 'Enter a French postal code with five digits.');
  assert.equal(validateCheckoutInput({ ...order, postal_code: '06930' }).postal_code, undefined);
  assert.equal(validateCheckoutInput({ ...order, postal_code: '0693A' }).postal_code, 'Enter a French postal code with five digits.');
});
