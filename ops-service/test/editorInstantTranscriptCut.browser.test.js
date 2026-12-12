'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

test('Editor transcript cuts appear immediately while the saved edit is still pending', async function (t) {
  const publicRoot = path.join(__dirname, '..', 'public');
  const project = {
    id: 'synthetic-instant-cut', title: 'Instant cut test', createdAt: new Date().toISOString(),
    duration: 12, sizeBytes: 1000, width: 1920, height: 1080, sourceSha256: 'synthetic',
    transcriptionStatus: 'ready', sourcePreparationStatus: 'ready', browserPreviewRequired: false,
    renderStatus: 'idle', renderDirty: false, editRevision: 0, editStarted: true,
    words: [
      { index: 0, text: 'This', start: 1, end: 1.3 },
      { index: 1, text: 'should', start: 1.3, end: 1.7 },
      { index: 2, text: 'disappear', start: 1.7, end: 2.2 }
    ], removedWordIndices: [], gapDecisions: [], insertedClips: [],
    retakeHighlights: [], transcriptParagraphStartIndices: [],
    cuts: [], manualTrimCuts: [], autoSilenceEnabled: false, captionsEnabled: true
  };
  let patchStarted = false;
  let patchFinished = false;
  let patchAttempts = 0;
  const server = http.createServer(function (req, res) {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/') {
      return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end('<!doctype html><meta charset="utf-8"><div id="mount"></div><script src="/editor.js"></script><script>window.RMEditor.mount(document.getElementById("mount"));</script>');
    }
    if (url.pathname === '/editor.js') return fs.readFile(path.join(publicRoot, 'editor.js'), function (error, body) {
      if (error) return res.writeHead(404).end();
      res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(body);
    });
    if (url.pathname === '/api/desktop-uploader/devices') return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"devices":[]}');
    if (url.pathname === '/api/editor' && req.method === 'GET') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify([project]));
    if (url.pathname === '/api/editor/synthetic-instant-cut' && req.method === 'GET') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(project));
    if (url.pathname === '/api/editor/synthetic-instant-cut/review-started' && req.method === 'POST') return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    if (url.pathname === '/api/editor/synthetic-instant-cut' && req.method === 'PATCH') {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', chunk => { body += chunk; });
      req.on('end', function () {
        patchAttempts++;
        patchStarted = true;
        const payload = JSON.parse(body);
        if (patchAttempts > 1) return res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"error":"temporary"}');
        setTimeout(function () {
          project.removedWordIndices = payload.removedWordIndices;
          project.cuts = [{ start: 1, end: 1.3, reason: 'transcript_cut' }];
          project.editRevision++;
          project.renderDirty = true;
          project.renderStatus = 'idle';
          patchFinished = true;
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(project));
        }, 800);
      });
      return;
    }
    if (url.pathname.startsWith('/api/')) return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    const file = path.resolve(publicRoot, '.' + decodeURIComponent(url.pathname));
    if (!file.startsWith(publicRoot + path.sep)) return res.writeHead(403).end();
    fs.readFile(file, function (error, body) {
      if (error) return res.writeHead(404).end();
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end(body);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(function () { server.close(); });
  const browser = await chromium.launch({ headless: true, executablePath: '/root/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome', args: ['--no-sandbox'] });
  t.after(function () { browser.close(); });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => dialog.dismiss());
  page.setDefaultTimeout(10000);
  await page.goto('http://127.0.0.1:' + server.address().port + '/');
  const firstWord = page.locator('.editor-word[data-index="0"]');
  await firstWord.waitFor({ state: 'visible' });
  await firstWord.click();
  const cutStartedAt = Date.now();
  await page.locator('#editorCut').click();
  await page.waitForFunction(() => document.querySelector('.editor-word[data-index="0"]').classList.contains('removed'));
  const localUpdateMs = Date.now() - cutStartedAt;
  assert.ok(localUpdateMs < 250, 'cut should update locally without waiting for the network (' + localUpdateMs + ' ms)');
  assert.equal(patchStarted, true);
  assert.equal(patchFinished, false, 'the delayed save should still be pending when the transcript updates');
  assert.equal(await page.locator('#editorSaveState').innerText(), 'Saving…');
  await page.waitForFunction(() => document.querySelector('#editorSaveState').innerText === 'Saved');
  assert.equal(patchFinished, true);
  assert.deepEqual(project.removedWordIndices, [0]);
  assert.match(await page.locator('.editor-topbar > div:first-child > span').innerText(), /0\.3s removed/);

  // A failed save must reconcile the optimistic styling with the authoritative
  // project rather than leaving an unsaved cut looking permanent.
  await page.locator('.editor-word[data-index="1"]').click();
  await page.locator('#editorCut').click();
  await page.waitForFunction(() => document.querySelector('.editor-word[data-index="1"]').classList.contains('removed'));
  await page.waitForFunction(() => document.querySelector('#editorSaveState').innerText === 'Save failed');
  assert.equal(await page.locator('.editor-word[data-index="0"]').evaluate(el => el.classList.contains('removed')), true);
  assert.equal(await page.locator('.editor-word[data-index="1"]').evaluate(el => el.classList.contains('removed')), false);
  assert.deepEqual(project.removedWordIndices, [0]);
  assert.deepEqual(errors, []);
});
