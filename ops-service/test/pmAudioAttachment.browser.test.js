'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');

test('desktop and phone Project Manager attach and render MP3 and MP4 together', async (t) => {
  const publicRoot = path.join(__dirname, '..', 'public');
  const uploads = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/me') return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true,"role":"admin"}');
    if (url.pathname === '/api/voice/messages' && req.method === 'GET') return res.writeHead(200, { 'Content-Type': 'application/json' }).end('[]');
    if (url.pathname === '/api/voice/messages' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('latin1');
        uploads.push({ contentType: req.headers['content-type'], hasAudio: body.includes('audio/mpeg'),
          hasVideo: body.includes('video/mp4'), hasAudioName: body.includes('sample.mp3'), hasVideoName: body.includes('sample.mp4') });
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          id: 'mock-audio-' + uploads.length, transcript: 'Please check this audio', status: 'pending',
          attachments: [
            { name: 'sample.mp3', mime: 'audio/mpeg', url: '/api/voice/messages/mock-audio/attachments/0' },
            { name: 'sample.mp4', mime: 'video/mp4', url: '/api/voice/messages/mock-audio/attachments/1' }
          ]
        }));
      });
      return;
    }
    if (url.pathname.startsWith('/api/')) return res.writeHead(404).end();
    const file = path.resolve(publicRoot, '.' + decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
    if (!file.startsWith(publicRoot + path.sep)) return res.writeHead(403).end();
    fs.readFile(file, (error, body) => {
      if (error) return res.writeHead(404).end();
      const ext = path.extname(file);
      res.writeHead(200, { 'Content-Type': ext === '.js' ? 'text/javascript' : ext === '.css' ? 'text/css' : 'text/html' }).end(body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const browser = await chromium.launch({ headless: true,
    executablePath: '/root/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome', args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  for (const view of [
    { path: '/index.html#project-manager', input: '#pmImageInput', text: '#pmTextInput', send: '#pmSendBtn', width: 1366 },
    { path: '/voice-mobile.html', input: '#vImageInput', text: '#vTextInput', send: '#vSendBtn', width: 390 }
  ]) {
    const page = await browser.newPage({ viewport: { width: view.width, height: 844 } });
    await page.goto(base + view.path);
    await page.locator(view.input).waitFor({ state: 'attached' });
    assert.match(await page.locator(view.input).getAttribute('accept'), /audio\/mpeg,.mp3/);
    await page.locator(view.input).setInputFiles([
      { name: 'sample.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('ID3\x03\x00\x00') },
      { name: 'sample.mp4', mimeType: 'video/mp4', buffer: Buffer.from('mock-video') }
    ]);
    await page.locator('.pm-audio-preview').waitFor({ state: 'visible' });
    assert.equal(await page.locator('.pm-image-preview-item').count(), 2);
    await page.locator(view.text).fill('Please check this audio');
    await page.locator(view.send).click();
    await page.locator('.pm-msg-user .pm-msg-audio-wrap audio').waitFor();
    await page.locator('.pm-msg-user video.pm-msg-image').waitFor();
    assert.match(await page.locator('.pm-msg-user .pm-msg-file-name').last().innerText(), /sample\.mp3/);
    assert.equal(await page.locator('.pm-msg-user .pm-msg-audio-wrap audio').last().getAttribute('controls'), '');
    assert.match(await page.locator('.pm-msg-user .pm-msg-audio-wrap audio').last().getAttribute('src'), /attachments\/0$/);
    assert.match(await page.locator('.pm-msg-user video.pm-msg-image').last().getAttribute('src'), /attachments\/1$/);
    await page.close();
  }
  assert.equal(uploads.length, 2);
  assert(uploads.every((upload) => upload.contentType.startsWith('multipart/form-data;') &&
    upload.hasAudio && upload.hasVideo && upload.hasAudioName && upload.hasVideoName));
});
