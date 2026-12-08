'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('../../ops-service/node_modules/playwright-core');

test('checkout explains untracked shipping, re-quotes tracked choice, and defaults a cheap French upgrade', async (t) => {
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
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const seen = [];
  let trackedNowCheaperInCanada = false;
  await page.route('https://js.stripe.com/v3/', (route) => route.fulfill({ contentType: 'text/javascript', body: `
    window.Stripe = () => ({ elements: () => ({ create: () => ({ mount() {}, on(_name, cb) { cb(); } }), update() {} }) });
  ` }));
  await page.route('https://api.realitymanual.com/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/checkout/availability') return route.fulfill({ json: { available: true } });
    if (url.pathname === '/api/config/stripe') return route.fulfill({ json: { publishable_key: 'pk_test_mock' } });
    if (url.pathname === '/api/shipping/calculate') {
      const body = JSON.parse(route.request().postData());
      seen.push(body);
      const french = body.country_code === 'FR';
      const thai = body.country_code === 'TH';
      const selected = trackedNowCheaperInCanada ? 'tracked' : body.shipping_option === 'auto' ? (french || thai ? 'tracked' : 'untracked') : body.shipping_option;
      const untracked = thai ? 3394 : french ? 1319 : 2262;
      const tracked = thai ? 2932 : french ? 1355 : trackedNowCheaperInCanada ? 2000 : 4962;
      const price = selected === 'tracked' ? tracked : untracked;
      return route.fulfill({ json: { book_subtotal_cents: 6500, voucher_discount_cents: 0,
        shipping_price_cents: price, total_price_cents: 6500 + price,
        shipping_option: selected, shipping_options: [
          ...(thai || trackedNowCheaperInCanada ? [] : [{ option: 'untracked', priceCents: untracked }]), { option: 'tracked', priceCents: tracked }],
        quantity: 1, shipping_upgraded: false, voucher_invalid: false } });
    }
    return route.fulfill({ status: 204 });
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/checkout.html`);
  await page.selectOption('#country_code', 'CA');
  await page.fill('#postal_code', 'M5V 2T6');
  await page.locator('#shipping-options').waitFor({ state: 'visible' });
  const choiceTop = await page.locator('#shipping-options').evaluate((node) => node.getBoundingClientRect().top + window.scrollY);
  const paymentTop = await page.locator('#submit-button').evaluate((node) => node.getBoundingClientRect().top + window.scrollY);
  assert(choiceTop < paymentTop, 'delivery choice must appear before the payment button on phones');
  assert.equal(await page.locator('#shipping-options input:checked').inputValue(), 'untracked');
  assert.match(await page.locator('#shipping-tracking-note').innerText(), /no tracking updates or delivery confirmation/i);
  assert.equal(await page.locator('#summary-shipping').innerText(), '$22.62');
  await page.locator('#shipping-tracked-row').click();
  await page.getByText('$49.62', { exact: true }).first().waitFor();
  assert.equal(seen.at(-1).shipping_option, 'tracked');
  assert.equal(await page.locator('#summary-total').innerText(), '$114.62');
  await page.locator('#shipping-untracked-row').click();
  await page.getByText('$22.62', { exact: true }).first().waitFor();
  trackedNowCheaperInCanada = true;
  await page.fill('#postal_code', 'M5V 2T7');
  await page.locator('#summary-shipping').getByText('$20.00').waitFor();
  assert.equal(seen.at(-1).shipping_option, 'untracked');
  assert.equal(await page.locator('#shipping-options input:checked').inputValue(), 'tracked');
  assert.equal(await page.locator('#shipping-untracked-row').isVisible(), false);
  await page.fill('#postal_code', 'M5V 2T8');
  for (let attempt = 0; attempt < 40 && seen.at(-1).postal_code !== 'M5V 2T8'; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(seen.at(-1).postal_code, 'M5V 2T8');
  assert.equal(seen.at(-1).shipping_option, 'tracked');
  await page.selectOption('#country_code', 'FR');
  await page.fill('#postal_code', '75001');
  await page.locator('#summary-shipping').getByText('$13.55').waitFor();
  assert.equal(await page.locator('#shipping-options input:checked').inputValue(), 'tracked');
  assert.equal(seen.at(-1).shipping_option, 'auto');
  await page.selectOption('#country_code', 'TH');
  await page.fill('#postal_code', '10110');
  await page.locator('#summary-shipping').getByText('$29.32').waitFor();
  assert.equal(await page.locator('#shipping-options input:checked').inputValue(), 'tracked');
  assert.equal(await page.locator('#shipping-untracked-row').isVisible(), false);
  assert.equal(await page.locator('#shipping-tracked-row').isVisible(), true);
});
