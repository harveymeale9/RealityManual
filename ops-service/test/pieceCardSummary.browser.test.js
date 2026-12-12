'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

test('Content Pipeline renders summary cards and loads their thumbnails separately', async function (t) {
  const publicRoot = path.join(__dirname, '..', 'public');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l6sAAAAASUVORK5CYII=', 'base64');
  const piece = {
    id: 'synthetic-light-card', title: 'Synthetic card', stage: 'uploaded', contentType: 'longform',
    createdAt: new Date().toISOString(), _recordVersion: 'synthetic-v1', _summaryRecord: true,
    thumbnailUrl: '/api/store/pieces/synthetic-light-card/thumbnail?v=synthetic-v1'
  };
  const finalCheckPiece = {
    id: 'synthetic-final-check-card', title: 'Synthetic review card', stage: 'final_check', contentType: 'longform',
    createdAt: new Date().toISOString(), _recordVersion: 'synthetic-v1', _summaryRecord: true,
    hasVideo: true, finalBuildStatus: 'done', finalReviewStatus: 'ready', platforms: [], ytTitles: [],
    thumbnailUrl: '/api/store/pieces/synthetic-final-check-card/thumbnail?v=synthetic-v1'
  };
  const pieces = [piece, finalCheckPiece];
  const requests = [];
  const server = http.createServer(function (req, res) {
    const url = new URL(req.url, 'http://localhost');
    requests.push(url.pathname + url.search);
    if (url.pathname === '/api/me') return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true,"role":"admin"}');
    if (url.pathname === '/api/store/pieces' && url.searchParams.get('view') === 'priority-cards') {
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify([finalCheckPiece]));
    }
    if (url.pathname === '/api/store/pieces' && url.searchParams.get('view') === 'cards') {
      return setTimeout(function () {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(pieces));
      }, 1200);
    }
    if (url.pathname === '/api/store/pieces/synthetic-light-card/thumbnail') {
      return res.writeHead(200, { 'Content-Type': 'image/png', ETag: '"synthetic-v1"' }).end(png);
    }
    if (url.pathname === '/api/store/pieces/synthetic-light-card') {
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(Object.assign({}, piece, {
        _summaryRecord: false, notesHtml: '<p>Full card notes loaded on open</p>'
      })));
    }
    if (url.pathname.startsWith('/api/')) return res.writeHead(200, { 'Content-Type': 'application/json' }).end('[]');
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
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  const errors = [];
  page.on('pageerror', function (error) { errors.push(error.message); });
  page.on('console', function (message) { if (message.type() === 'error') errors.push(message.text()); });
  page.setDefaultTimeout(10000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/#content-ops');
  await page.locator('.final-check-card[data-id="synthetic-final-check-card"]').waitFor({ timeout: 900 });
  assert.equal(await page.locator('.column-count').first().innerText(), '…');
  const card = page.locator('.card[data-id="synthetic-light-card"]');
  try { await card.waitFor({ state: 'visible' }); } catch (error) {
    throw new Error('Synthetic card did not render; requests=' + JSON.stringify(requests) + '; text=' + (await page.locator('body').innerText()).slice(0, 1000) + '; console=' + errors.join(' | '));
  }
  const image = card.locator('img');
  await image.waitFor({ state: 'attached' });
  await image.scrollIntoViewIfNeeded();
  try {
  await page.waitForFunction(function () {
      const image = document.querySelector('.card[data-id="synthetic-light-card"] img');
      return image && image.complete && image.naturalWidth === 1;
    });
  } catch (error) {
    throw new Error('Thumbnail did not load; requests=' + JSON.stringify(requests) + '; image=' + JSON.stringify(await image.evaluate(function (el) { return { src: el.src, complete: el.complete, naturalWidth: el.naturalWidth }; })) + '; console=' + errors.join(' | '));
  }
  assert.ok(requests.some(function (request) { return request === '/api/store/pieces?view=cards'; }));
  assert.ok(requests.some(function (request) { return request === '/api/store/pieces?view=priority-cards'; }));
  assert.ok(requests.some(function (request) { return request.startsWith('/api/store/pieces/synthetic-light-card/thumbnail?'); }));
  await card.click();
  await page.locator('#pieceModal[aria-hidden="false"]').waitFor();
  assert.match(await page.locator('#fieldNotes').innerText(), /Full card notes loaded on open/);
  assert.ok(requests.includes('/api/store/pieces/synthetic-light-card'));
  assert.equal(await page.locator('.final-check-card[data-id="synthetic-final-check-card"]').count(), 1);
  const speed = page.locator('.final-check-card[data-id="synthetic-final-check-card"] .fc-speed');
  assert.equal(await speed.inputValue(), '1');
  await speed.selectOption('1.5');
  assert.equal(await page.locator('.final-check-card[data-id="synthetic-final-check-card"] video').evaluate(function (video) { return video.playbackRate; }), 1.5);
  await page.reload();
  await page.locator('.final-check-card[data-id="synthetic-final-check-card"] .fc-speed').waitFor();
  assert.equal(await page.locator('.final-check-card[data-id="synthetic-final-check-card"] .fc-speed').inputValue(), '1.5');
  assert.deepEqual(errors, []);
});

test('Content Production renders its targeted response without fetching every full piece', async function (t) {
  const publicRoot = path.join(__dirname, '..', 'public');
  const requests = [];
  const production = { id: 'synthetic-production', seq: 351, title: 'Synthetic Production',
    stage: 'in_production', hasVideo: true, contentType: 'longform', platforms: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), _recordVersion: 'v1' };
  const other = { id: 'synthetic-live', seq: 352, stage: 'live', _summaryRecord: true };
  const server = http.createServer(function (req, res) {
    const url = new URL(req.url, 'http://localhost');
    requests.push(url.pathname + url.search);
    if (url.pathname === '/api/me') return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true,"role":"admin"}');
    if (url.pathname === '/api/store/pieces' && url.searchParams.get('view') === 'production') {
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify([production, other]));
    }
    if (url.pathname.startsWith('/api/')) return res.writeHead(200, { 'Content-Type': 'application/json' }).end('[]');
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
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', function (error) { errors.push(error.message); });
  await page.goto('http://127.0.0.1:' + server.address().port + '/#upload-files');
  await page.locator('.upload-row[data-id="synthetic-production"]').waitFor({ timeout: 10000 });
  assert.ok(requests.includes('/api/store/pieces?view=production'));
  assert.ok(!requests.includes('/api/store/pieces'));
  assert.deepEqual(errors, []);
});
