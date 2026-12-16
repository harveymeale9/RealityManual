'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('../../ops-service/node_modules/playwright-core');

test('timed-out confirmation retries the same intent only after Stripe says no payment started', async (t) => {
  const root = path.join(__dirname, '..');
  const server = http.createServer((req, res) => {
    const file = path.resolve(root, '.' + decodeURIComponent(new URL(req.url, 'http://localhost').pathname));
    if (!file.startsWith(root + path.sep)) return res.writeHead(403).end();
    fs.readFile(file, (error, body) => {
      if (error) return res.writeHead(404).end();
      const type = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html';
      res.writeHead(200, { 'Content-Type': type }).end(body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const browser = await chromium.launch({ headless: true,
    executablePath: '/root/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome', args: ['--no-sandbox'] });
  t.after(() => browser.close());

  async function checkout(stripeStatus, firstErrorType = null) {
    const page = await browser.newPage();
    await page.addInitScript(({ status, errorType }) => {
      window.__stripeStatus = status;
      window.__firstErrorType = errorType;
      window.__confirmCount = 0;
      window.__confirmedSecrets = [];
      const originalSetTimeout = window.setTimeout;
      window.setTimeout = (callback, delay, ...args) => originalSetTimeout(callback,
        delay === 35000 || delay === 2000 ? 15 : delay, ...args);
    }, { status: stripeStatus, errorType: firstErrorType });
    await page.route('https://js.stripe.com/v3/', (route) => route.fulfill({ contentType: 'text/javascript', body: `
      window.Stripe = () => ({
        elements: () => ({ create: () => ({ mount() {}, on(_name, callback) { callback(); } }),
          update() {}, submit: async () => ({}) }),
        confirmPayment: ({ clientSecret }) => {
          window.__confirmCount++;
          window.__confirmedSecrets.push(clientSecret);
          return window.__confirmCount === 1 ?
            (window.__firstErrorType ? Promise.resolve({ error: { type: window.__firstErrorType,
              code: 'payment_intent_unexpected_state', param: 'payment_method_data[card]',
              request_id: 'req_123456789012', message: 'Private buyer@example.invalid' } }) : new Promise(() => {})) :
            Promise.resolve({ error: { type: 'card_error', message: 'Mock card decline' } });
        },
        retrievePaymentIntent: async () => ({ paymentIntent: {
          status: window.__stripeStatus, amount_received: 0,
        } }),
      });
    ` }));
    let created = 0;
    const recorded = [];
    await page.route('https://api.realitymanual.com/**', (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/checkout/availability') return route.fulfill({ json: { available: true } });
      if (url.pathname === '/api/config/stripe') return route.fulfill({ json: { publishable_key: 'pk_test_mock' } });
      if (url.pathname === '/api/analytics/event') {
        recorded.push(JSON.parse(route.request().postData()));
        return route.fulfill({ status: 204 });
      }
      if (url.pathname === '/api/shipping/calculate') return route.fulfill({ json: {
        book_subtotal_cents: 6500, voucher_discount_cents: 0, shipping_price_cents: 1700,
        total_price_cents: 8200, shipping_option: 'tracked',
        shipping_options: [{ option: 'tracked', priceCents: 1700 }], quantity: 1,
        shipping_upgraded: false, voucher_invalid: false,
      } });
      if (url.pathname === '/api/checkout/create-payment-intent') {
        created++;
        return route.fulfill({ json: { order_id: '11111111-1111-4111-8111-111111111111',
          client_secret: 'pi_mock_secret_once', total_price_cents: 8200 } });
      }
      if (url.pathname.endsWith('/status')) return route.fulfill({ json: { order_status: 'PAYMENT_PENDING' } });
      return route.fulfill({ status: 204 });
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/checkout.html`);
    await page.fill('#customer_name', 'Test Buyer');
    await page.fill('#email', 'buyer@example.invalid');
    await page.fill('#phone', '+12025550123');
    await page.selectOption('#country_code', 'US');
    await page.fill('#street1', '1 Test St');
    await page.fill('#city', 'New York');
    await page.fill('#state', 'NY');
    await page.fill('#postal_code', '10001');
    await page.locator('#summary-total').getByText('$82.00').waitFor();
    await page.locator('#submit-button').click();
    return { page, created: () => created, recorded };
  }

  const retry = await checkout('requires_payment_method');
  t.after(() => retry.page.close());
  await retry.page.getByRole('button', { name: 'Try secure payment again' }).waitFor();
  assert.equal(retry.created(), 1);
  await retry.page.fill('#customer_name', 'Changed Buyer');
  await retry.page.getByRole('button', { name: 'Try secure payment again' }).click();
  await retry.page.getByText(/Your order details changed after the payment interruption/).waitFor();
  assert.equal(retry.created(), 1);
  assert.equal(await retry.page.evaluate(() => window.__confirmCount), 1);
  await retry.page.fill('#customer_name', 'Test Buyer');
  await retry.page.getByRole('button', { name: 'Try secure payment again' }).click();
  await retry.page.getByText('Mock card decline').waitFor();
  assert.equal(retry.created(), 1, 'retry must not create another order or intent');
  assert.deepEqual(await retry.page.evaluate(() => window.__confirmedSecrets),
    ['pi_mock_secret_once', 'pi_mock_secret_once']);

  const uncertain = await checkout('processing');
  t.after(() => uncertain.page.close());
  await uncertain.page.getByRole('button', { name: 'Check order status above' }).waitFor();
  assert.equal(await uncertain.page.locator('#submit-button').isDisabled(), true);
  assert.equal(uncertain.created(), 1);
  assert.equal(await uncertain.page.evaluate(() => window.__confirmCount), 1);

  const paid = await checkout('succeeded');
  t.after(() => paid.page.close());
  await paid.page.waitForURL('**/confirmation.html?order=11111111-1111-4111-8111-111111111111');
  assert.equal(paid.created(), 1);

  const integration = await checkout('requires_payment_method', 'invalid_request_error');
  t.after(() => integration.page.close());
  await integration.page.getByRole('button', { name: 'Try secure payment again' }).waitFor();
  const diagnostic = integration.recorded.find((event) => event.event_name === 'checkout_form_error' &&
    event.error_code === 'payment_uncertain:confirm_non_card_error_integration');
  assert(diagnostic);
  assert.equal(diagnostic.stripe_error_type, 'invalid_request_error');
  assert.equal(diagnostic.stripe_error_code, 'payment_intent_unexpected_state');
  assert.equal(diagnostic.stripe_error_param, 'payment_method_data[card]');
  assert.equal(diagnostic.stripe_request_id, 'req_123456789012');
  assert.equal(JSON.stringify(diagnostic).includes('buyer@example.invalid'), false);
  assert.equal(integration.created(), 1);
});
