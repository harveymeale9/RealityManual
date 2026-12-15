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

  async function openCheckout(scriptFailures) {
    const page = await browser.newPage();
    t.after(() => page.close());
    let scriptRequests = 0;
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
      return route.fulfill({ status: 204 });
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/checkout.html`);
    return { page, scriptRequests: () => scriptRequests };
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
});
