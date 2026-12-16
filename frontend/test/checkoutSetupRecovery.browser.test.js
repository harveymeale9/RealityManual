'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('../../ops-service/node_modules/playwright-core');

test('a missing Stripe script recovers automatically or through an in-page retry', async (t) => {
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

  async function openCheckout(scriptFailures, quoteFailures = 0, withoutNativeTimeout = false) {
    const page = await browser.newPage();
    t.after(() => page.close());
    if (withoutNativeTimeout) {
      await page.addInitScript(() => {
        Object.defineProperty(AbortSignal, 'timeout', { value: undefined, configurable: true });
      });
    }
    let scriptRequests = 0;
    let quoteRequests = 0;
    await page.route('https://js.stripe.com/v3/', (route) => {
      scriptRequests++;
      if (scriptRequests <= scriptFailures) return route.abort('failed');
      return route.fulfill({ contentType: 'text/javascript', body: `
        window.Stripe = () => ({ elements: () => ({ create: () => ({
          mount() {}, on(name, ready) { if (name === 'ready') ready(); }
        }), update() {} }) });
      ` });
    });
    await page.route('https://api.realitymanual.com/**', (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/api/checkout/availability') return route.fulfill({ json: { available: true } });
      if (pathname === '/api/config/stripe') return route.fulfill({ json: { publishable_key: 'pk_test_mock' } });
      if (pathname === '/api/shipping/calculate') {
        quoteRequests++;
        if (quoteRequests <= quoteFailures) return route.fulfill({ status: 500,
          json: { message: 'Unable to calculate shipping right now.' } });
        return route.fulfill({ json: { book_subtotal_cents: 6500, voucher_discount_cents: 0,
          shipping_price_cents: 1700, total_price_cents: 8200,
          shipping_option: 'tracked', shipping_options: [{ option: 'tracked', priceCents: 1700 }],
          quantity: 1, shipping_upgraded: false, voucher_invalid: false } });
      }
      return route.fulfill({ status: 204 });
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/checkout.html`);
    return { page, scriptRequests: () => scriptRequests, quoteRequests: () => quoteRequests };
  }

  const automatic = await openCheckout(1);
  await automatic.page.waitForFunction(() => !document.getElementById('submit-button').disabled);
  assert.equal(automatic.scriptRequests(), 2);
  assert.equal(await automatic.page.locator('#form-error-banner').isVisible(), false);

  const manual = await openCheckout(2);
  await manual.page.getByRole('button', { name: 'Retry secure payment' }).waitFor();
  assert.equal(await manual.page.locator('#submit-button').isDisabled(), true);
  assert.equal(manual.scriptRequests(), 2);
  await manual.page.getByRole('button', { name: 'Retry secure payment' }).click();
  await manual.page.waitForFunction(() => !document.getElementById('submit-button').disabled);
  assert.equal(manual.scriptRequests(), 3);
  assert.equal(await manual.page.locator('#form-error-banner').isVisible(), false);

  const quote = await openCheckout(0, 1);
  await quote.page.selectOption('#country_code', 'US');
  await quote.page.fill('#postal_code', '10001');
  await quote.page.getByRole('button', { name: 'Retry shipping price' }).waitFor();
  const beforeRetry = quote.quoteRequests();
  await quote.page.getByRole('button', { name: 'Retry shipping price' }).click();
  await quote.page.getByText('$82.00', { exact: true }).first().waitFor();
  assert(quote.quoteRequests() > beforeRetry);
  assert.equal(await quote.page.locator('#form-error-banner').isVisible(), false);

  const olderBrowser = await openCheckout(0, 0, true);
  await olderBrowser.page.waitForFunction(() => !document.getElementById('submit-button').disabled);
  assert.equal(await olderBrowser.page.locator('#form-error-banner').isVisible(), false);
  await olderBrowser.page.selectOption('#country_code', 'US');
  await olderBrowser.page.fill('#postal_code', '10001');
  await olderBrowser.page.getByText('$82.00', { exact: true }).first().waitFor();
});
