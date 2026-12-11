'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

test('Quick Add reports failed loads, preserves the draft, and saves using compact piece metadata', async function (t) {
  const publicRoot = path.join(__dirname, '..', 'public');
  let metadataAttempts = 0;
  let saved = null;
  const requests = [];
  const server = http.createServer(function (req, res) {
    const url = new URL(req.url, 'http://localhost');
    requests.push({ method: req.method, path: url.pathname + url.search });
    if (url.pathname === '/api/me') {
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true,"role":"admin"}');
    }
    if (url.pathname === '/api/store/pieces' && req.method === 'GET' && url.searchParams.get('view') === 'quick-add') {
      metadataAttempts++;
      if (metadataAttempts === 1) return res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"error":"temporary"}');
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify([
        { id: 'existing', seq: 41, stage: 'ideation', order: -20 }
      ]));
    }
    if (url.pathname.startsWith('/api/store/pieces/') && req.method === 'PUT') {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', function (chunk) { body += chunk; });
      req.on('end', function () {
        saved = JSON.parse(body);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(Object.assign({}, saved, { _recordVersion: 'synthetic-version' })));
      });
      return;
    }
    if (url.pathname.startsWith('/api/')) return res.writeHead(404).end('{}');
    const file = path.resolve(publicRoot, '.' + decodeURIComponent(url.pathname === '/' ? '/quick-add.html' : url.pathname));
    if (!file.startsWith(publicRoot + path.sep)) return res.writeHead(403).end();
    fs.readFile(file, function (error, body) {
      if (error) return res.writeHead(404).end();
      const ext = path.extname(file);
      const type = ext === '.js' ? 'text/javascript' : ext === '.css' ? 'text/css' : ext === '.json' ? 'application/json' : 'text/html';
      res.writeHead(200, { 'Content-Type': type }).end(body);
    });
  });
  await new Promise(function (resolve) { server.listen(0, '127.0.0.1', resolve); });
  t.after(function () { server.close(); });
  const browser = await chromium.launch({ headless: true, executablePath: '/root/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome', args: ['--no-sandbox'] });
  t.after(function () { browser.close(); });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', function (error) { errors.push(error.message); });
  await page.goto('http://127.0.0.1:' + server.address().port + '/quick-add.html');
  await page.locator('#ideaText').waitFor({ state: 'visible' });
  await page.locator('#ideaText').fill('A quick thought\nwith a second line');
  await page.locator('#saveBtn').click();
  await page.locator('#saveError:not([hidden])').waitFor();
  assert.equal(await page.locator('#saveBtn').isDisabled(), false);
  assert.match(await page.locator('#saveError').innerText(), /Could not load the idea list/);
  assert.equal(await page.locator('#ideaText').inputValue(), 'A quick thought\nwith a second line');
  assert.equal(requests.some(function (item) { return item.method === 'PUT'; }), false);

  await page.locator('#saveBtn').click();
  await page.locator('#toast.show').waitFor();
  assert.equal(await page.locator('#toastText').innerText(), 'Saved as #042');
  assert.equal(await page.locator('#ideaText').inputValue(), '');
  assert.equal(await page.locator('#saveBtn').isDisabled(), false);
  assert.equal(saved.seq, 42);
  assert.equal(saved.order, -30);
  assert.equal(saved.title, 'A quick thought');
  assert.equal(saved.notesHtml, 'A quick thought<br>with a second line');
  assert.equal(requests.filter(function (item) { return item.method === 'GET' && item.path === '/api/store/pieces?view=quick-add'; }).length, 2);
  assert.deepEqual(errors, []);
});
