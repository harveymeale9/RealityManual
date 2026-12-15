'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

test('manual Facebook cards remember Done state and visibly change on mobile', async function (t) {
  const browser = await chromium.launch({ headless: true,
    executablePath: '/root/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome',
    args: ['--no-sandbox'] });
  t.after(function () { return browser.close(); });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'manual-facebook.html'), 'utf8');
  const posts = [
    { id: 'first-piece', title: 'First video', description: 'First video\n\nCaption',
      contentType: 'longform', width: 1920, height: 1080, sizeBytes: 500000000,
      views: 100, sourceLabel: 'Finished master',
      downloadUrl: '/download/first-piece', fastDownloadUrl: null },
    { id: 'second-piece', title: 'Second video', description: 'Second video\n\nCaption',
      contentType: 'short', width: 1080, height: 1920, sizeBytes: 25000000,
      views: 50, sourceLabel: 'Finished master',
      downloadUrl: '/download/second-piece', fastDownloadUrl: null }
  ];
  await page.route('**/*', async function (route) {
    const url = new URL(route.request().url());
    if (url.pathname === '/manual-facebook.html') {
      return route.fulfill({ status: 200, contentType: 'text/html', body: html });
    }
    if (url.pathname === '/api/manual-facebook/posts') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ posts }) });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto('http://manual-facebook.test/manual-facebook.html');
  const cards = page.locator('.post');
  assert.equal(await cards.count(), 2);
  const first = cards.first();
  const second = cards.nth(1);
  assert.equal(await first.locator('input[type="checkbox"]').isChecked(), false);
  assert.equal(await first.evaluate(node => node.classList.contains('is-done')), false);
  const originalColor = await first.evaluate(node => getComputedStyle(node).backgroundColor);
  await first.getByLabel('Done: First video').check();
  assert.equal(await first.evaluate(node => node.classList.contains('is-done')), true);
  await page.waitForFunction(function (before) {
    return getComputedStyle(document.querySelector('.post')).backgroundColor !== before;
  }, originalColor);
  const doneColor = await first.evaluate(node => getComputedStyle(node).backgroundColor);
  assert.notEqual(doneColor, originalColor);
  assert.equal(await second.evaluate(node => node.classList.contains('is-done')), false);
  await page.reload();
  assert.equal(await cards.first().getByLabel('Done: First video').isChecked(), true);
  assert.equal(await cards.first().evaluate(node => node.classList.contains('is-done')), true);
  assert.equal(await cards.nth(1).getByLabel('Done: Second video').isChecked(), false);
  await cards.first().getByLabel('Done: First video').uncheck();
  await page.reload();
  assert.equal(await cards.first().getByLabel('Done: First video').isChecked(), false);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});
