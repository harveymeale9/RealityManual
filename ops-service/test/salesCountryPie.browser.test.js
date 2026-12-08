'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

test('country sales pie shows complete paid-order shares and stays readable on mobile', async function (t) {
  const root = path.join(__dirname, '..', 'public');
  const source = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  const start = source.indexOf('  function salesCountryPieHtml(');
  const end = source.indexOf('  function renderSalesAnalytics()', start);
  assert.ok(start > 0 && end > start, 'chart renderer is wired before Sales Analytics');
  assert.match(source.slice(end), /salesCountryPieHtml\(data\.countries, data\.periods\.all_time\.paid_orders\)/);

  const browser = await chromium.launch({ headless: true,
    executablePath: '/root/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome', args: ['--no-sandbox'] });
  t.after(function () { browser.close(); });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const css = fs.readFileSync(path.join(root, 'style.css'), 'utf8');
  await page.setContent('<style>' + css + '</style><section class="sales-country-block"></section>');
  await page.evaluate(function (renderer) {
    const escapeHtml = function (value) {
      return String(value).replace(/[&<>"']/g, function (character) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character];
      });
    };
    const pie = new Function('escapeHtml', renderer + '\nreturn salesCountryPieHtml;')(escapeHtml);
    const codes = ['DE', 'FR', 'GB', '<unsafe>', 'US', 'CA', 'AU', 'NZ'];
    const countries = codes.map(function (code, index) {
      return { country: code, orders: 8 - index, revenue_cents: (8 - index) * 1000 };
    });
    document.querySelector('.sales-country-block').innerHTML = pie(countries, 36);
  }, source.slice(start, end));
  assert.equal(await page.locator('.sales-country-pie').count(), 1);
  assert.match(await page.locator('.sales-country-pie').getAttribute('style'), /conic-gradient/);
  assert.equal(await page.locator('.sales-country-legend li').count(), 7);
  assert.equal(await page.locator('.sales-country-legend li').first().innerText(), 'EU\n15\n41.7%');
  assert.equal(await page.locator('.sales-country-legend li').nth(1).innerText(), 'GB\n6\n16.7%');
  assert.equal(await page.locator('.sales-country-legend li').last().innerText(), 'Other non-EU countries\n1\n2.8%');
  assert.equal(await page.locator('.sales-country-legend li strong').evaluateAll(function (nodes) {
    return nodes.reduce(function (sum, node) { return sum + Number(node.textContent); }, 0);
  }), 36);
  assert.equal(await page.locator('.sales-country-block unsafe').count(), 0);
  assert.match(await page.locator('.sales-country-pie').getAttribute('aria-label'), /<UNSAFE>: 5/);
  assert.equal(await page.locator('.sales-country-viz').evaluate(function (node) { return getComputedStyle(node).flexDirection; }), 'column');
  assert.equal(await page.evaluate(function () { return document.documentElement.scrollWidth <= innerWidth; }), true);
  await page.evaluate(function (renderer) {
    const escapeHtml = function (value) { return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;'); };
    const pie = new Function('escapeHtml', renderer + '\nreturn salesCountryPieHtml;')(escapeHtml);
    document.querySelector('.sales-country-block').innerHTML = pie([
      { country: 'EU', orders: 0 }, { country: 'DE', orders: 17 },
      { country: 'GB', orders: 16 }, { country: 'US', orders: 103 },
      { country: 'AU', orders: 16 }, { country: 'CA', orders: 15 },
      { country: 'NZ', orders: 3 }, { country: 'JP', orders: 2 },
      { country: 'NO', orders: 2 }, { country: 'CH', orders: 2 },
      { country: 'SG', orders: 2 }, { country: 'IN', orders: 2 }
    ], 180);
  }, source.slice(start, end));
  assert.deepEqual(await page.locator('.sales-country-legend li span').allTextContents(),
    ['US', 'EU', 'GB', 'AU', 'CA', 'Other non-EU countries', 'NZ']);
  assert.equal(await page.locator('.sales-country-note').evaluate(function (note) {
    const card = note.closest('.sales-country-block').getBoundingClientRect();
    const rect = note.getBoundingClientRect();
    return rect.left >= card.left && rect.right <= card.right;
  }), true);
});
