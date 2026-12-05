'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

test('Orders badge and Production review wait render on a laptop', async function (t) {
  const publicRoot = path.join(__dirname, '..', 'public');
  const issues = [
    { id: 'eu-customs-2026-12', title: 'EU customs dispatch hold', order_prefix: 'fb9e95a6', source: 'supplier' },
    { id: 'fulfillment-c21c714d', title: 'Paid order needs fulfillment attention', order_prefix: 'c21c714d', source: 'storefront' }
  ];
  const viewed = new Set();
  const server = http.createServer(function (req, res) {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/me') return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true,"role":"admin"}');
    if (url.pathname === '/api/reports/order-issues' && req.method === 'GET') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      count: issues.filter(function (issue) { return !viewed.has(issue.id); }).length,
      activeCount: issues.length, issues: issues
    }));
    if (url.pathname === '/api/reports/order-issues/viewed' && req.method === 'POST') {
      let body = '';
      req.on('data', function (chunk) { body += chunk; });
      req.on('end', function () {
        JSON.parse(body).issueIds.forEach(function (id) { if (issues.some(function (issue) { return issue.id === id; })) viewed.add(id); });
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          count: issues.filter(function (issue) { return !viewed.has(issue.id); }).length, activeCount: issues.length
        }));
      });
      return;
    }
    if (url.pathname === '/api/reports/orders-health') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      summary: { paid_orders: 1, awaiting_bookvault: 1, overdue: 0, in_production: 0, shipped: 0 }, orders: []
    }));
    if (url.pathname === '/api/store/pieces') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify([{
      id: 'review-wait-example', seq: 999, title: 'Review wait example', stage: 'in_production', hasVideo: true,
      contentType: 'longform', finalBuildStatus: 'done', finalReviewStatus: 'preparing', analysisStatus: 'done',
      platforms: ['youtube'], createdAt: '2026-12-03T09:00:00.000Z'
    }]));
    if (url.pathname === '/api/store/videos' || url.pathname === '/api/store/audioTracks' ||
        url.pathname === '/api/store/settings') return res.writeHead(200, { 'Content-Type': 'application/json' }).end('[]');
    if (url.pathname.startsWith('/api/')) return res.writeHead(404).end();
    const file = path.resolve(publicRoot, '.' + decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
    if (!file.startsWith(publicRoot + path.sep)) return res.writeHead(403).end();
    fs.readFile(file, function (error, body) {
      if (error) return res.writeHead(404).end();
      const ext = path.extname(file);
      res.writeHead(200, { 'Content-Type': ext === '.js' ? 'text/javascript' : ext === '.css' ? 'text/css' : 'text/html' }).end(body);
    });
  });
  await new Promise(function (resolve) { server.listen(0, '127.0.0.1', resolve); });
  t.after(function () { server.close(); });
  const browser = await chromium.launch({ headless: true, executablePath: '/root/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome', args: ['--no-sandbox'] });
  t.after(function () { browser.close(); });
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  await page.addInitScript(function () {
    localStorage.setItem('rm-content-piece-drafts-v1', JSON.stringify({
      'review-wait-example': { revision: 'previous-workflow-state', piece: {
        id: 'review-wait-example', title: 'Review wait example', stage: 'final_check', hasVideo: true,
        contentType: 'longform', notesHtml: ''
      } }
    }));
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  await page.goto(base + '/#project-manager');
  await page.locator('[data-order-issue-badge]').first().waitFor({ state: 'visible' });
  assert.equal(await page.locator('.panel-tab[data-order-issue-link] [data-order-issue-badge]').textContent(), '2');
  await page.locator('.panel-tab[data-order-issue-link]').click();
  await page.locator('.panel-tab[data-order-issue-link] [data-order-issue-badge]').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.orders-active-issues li').count(), 2);
  assert.match(await page.locator('.orders-active-issues').innerText(), /EU customs dispatch hold/);
  await page.reload();
  assert.equal(await page.locator('.panel-tab[data-order-issue-link] [data-order-issue-badge]').isVisible(), false);
  issues.push({ id: 'fulfillment-new', title: 'Another paid order needs attention', order_prefix: '12345678', source: 'storefront' });
  await page.goto(base + '/#project-manager');
  await page.reload();
  await page.locator('.panel-tab[data-order-issue-link] [data-order-issue-badge]').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.panel-tab[data-order-issue-link] [data-order-issue-badge]').textContent(), '1');
  await page.goto(base + '/#content-ops');
  await page.getByText('Preparing playable Final Check review…').first().waitFor({ state: 'visible' });
  assert.equal(await page.locator('.final-check-card').count(), 0);
  assert.equal(await page.locator('#pieceConflictToast').count(), 0);
  assert.match(await page.evaluate(function () { return localStorage.getItem('rm-content-piece-recovery-v1'); }), /previous-workflow-state/);
  await page.goto(base + '/#upload-files');
  await page.getByText('Final video ready — preparing playable Final Check review…').first().waitFor({ state: 'visible' });
});
