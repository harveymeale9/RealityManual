'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

test('a genuine same-field conflict can explicitly reapply the visible draft without losing other fields', async function (t) {
  const publicRoot = path.join(__dirname, '..', 'public');
  let piece = { id: 'synthetic-conflict-card', seq: 23, title: 'Synthetic save test', stage: 'to_film',
    contentType: 'longform', platforms: ['ytlong'], hasVideo: false, notesHtml: '<p>Original text</p>',
    createdAt: '2026-12-11T00:00:00.000Z', updatedAt: '2026-12-11T00:00:00.000Z', _recordVersion: 'v1' };
  let conflictInjected = false;
  const server = http.createServer(function (req, res) {
    const url = new URL(req.url, 'http://localhost');
    function send(status, value) {
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    }
    if (url.pathname === '/api/me') return send(200, { ok: true, role: 'admin' });
    if (url.pathname === '/api/store/pieces' && req.method === 'GET') return send(200, [piece]);
    if (url.pathname === '/api/store/pieces/' + piece.id && req.method === 'GET') return send(200, piece);
    if (url.pathname === '/api/store/pieces/' + piece.id && req.method === 'PUT') {
      let raw = '';
      req.on('data', chunk => { raw += chunk; });
      req.on('end', function () {
        const body = JSON.parse(raw);
        if (!conflictInjected) {
          conflictInjected = true;
          piece = { ...piece, notesHtml: '<p>Concurrent server edit</p>', stage: 'uploaded', _recordVersion: 'v2' };
          return send(409, { error: 'stale_write', message: 'This card changed on another device.', latest: piece });
        }
        if (body._recordVersion !== piece._recordVersion) return send(409, { error: 'stale_write', latest: piece });
        piece = { ...body, _recordVersion: 'v3' };
        return send(200, piece);
      });
      return;
    }
    if (url.pathname.startsWith('/api/piece-text-backups/')) return send(200, { ok: true });
    if (url.pathname.startsWith('/api/store/')) return send(200, []);
    if (url.pathname.startsWith('/api/')) return send(200, {});
    const file = path.resolve(publicRoot, '.' + decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
    if (!file.startsWith(publicRoot + path.sep)) return res.writeHead(403).end();
    fs.readFile(file, function (error, body) {
      if (error) return res.writeHead(404).end();
      const ext = path.extname(file);
      res.writeHead(200, { 'Content-Type': ext === '.js' ? 'text/javascript' : ext === '.css' ? 'text/css' : 'text/html' }).end(body);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const browser = await chromium.launch({ headless: true,
    executablePath: '/root/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome', args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('http://127.0.0.1:' + server.address().port + '/#content-ops');
  await page.locator('.card[data-id="synthetic-conflict-card"]').waitFor({ state: 'visible' });
  await page.locator('.card[data-id="synthetic-conflict-card"]').click();
  await page.locator('#pieceModal[aria-hidden="false"]').waitFor();
  await page.locator('#fieldNotes').fill("Harvey's complete visible draft");
  await page.getByRole('button', { name: 'Save my edits on latest card' }).waitFor({ state: 'visible' });
  assert.match(await page.locator('#pieceConflictToast').innerText(), /other fields stay as they are/i);
  assert.equal(await page.locator('#fieldNotes').innerText(), "Harvey's complete visible draft");
  await page.getByRole('button', { name: 'Save my edits on latest card' }).click();
  await page.waitForFunction(() => document.querySelector('#saveFlag')?.textContent === 'Saved');
  assert.equal(piece.notesHtml, "<p>Harvey's complete visible draft</p>");
  assert.equal(piece.stage, 'uploaded');
  assert.equal(piece.contentType, 'longform');

  await page.evaluate(function () {
    localStorage.setItem('rm-content-piece-recovery-v1', JSON.stringify({
      'synthetic-conflict-card': [{ revision: (Date.now() + 10000) + '-protected', piece: {
        id: 'synthetic-conflict-card', title: 'Recovered title', notesHtml: '<p>Recovered protected notes</p>'
      } }]
    }));
  });
  await page.reload();
  await page.locator('.card[data-id="synthetic-conflict-card"]').waitFor({ state: 'visible' });
  await page.locator('.card[data-id="synthetic-conflict-card"]').click();
  await page.locator('#pieceModal[aria-hidden="false"]').waitFor();
  await page.getByRole('button', { name: 'Restore protected text onto latest card' }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Restore protected text onto latest card' }).click();
  await new Promise(function (resolve, reject) {
    const deadline = Date.now() + 5000;
    (function waitForProtectedWrite() {
      if (piece.title === 'Recovered title') return resolve();
      if (Date.now() >= deadline) return reject(new Error('Protected draft was not saved before the deadline.'));
      setTimeout(waitForProtectedWrite, 20);
    })();
  });
  assert.equal(piece.title, 'Recovered title');
  assert.equal(piece.notesHtml, '<p>Recovered protected notes</p>');
  assert.equal(piece.stage, 'uploaded');
  await page.locator('#modalClose').click();
  await page.evaluate(function () {
    window.dispatchEvent(new CustomEvent('rm-store-conflict', { detail: {
      storeName: 'pieces', id: 'synthetic-conflict-card'
    } }));
  });
  await page.waitForTimeout(50);
  assert.equal(await page.locator('#pieceConflictToast.show').count(), 0,
    'a background/stale-card conflict must not leave a floating warning over Production');
  assert.deepEqual(errors, []);
});
