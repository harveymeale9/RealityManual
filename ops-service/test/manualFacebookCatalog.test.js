'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const catalog = require('../src/manualFacebookCatalog');

test('quality gate rejects sub-HD files and accepts finished Full HD formats', function () {
  assert.equal(catalog.acceptable({ contentType: 'longform' }, { width: 1280, height: 720 }), false);
  assert.equal(catalog.acceptable({ contentType: 'longform' }, { width: 1920, height: 1080 }), true);
  assert.equal(catalog.acceptable({ contentType: 'short' }, { width: 720, height: 1280 }), false);
  assert.equal(catalog.acceptable({ contentType: 'short' }, { width: 1080, height: 1920 }), true);
});

test('manual Facebook list ranks eligible published masters and starts copy with title', async function (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-facebook-test-'));
  t.after(function () { fs.rmSync(dir, { recursive: true, force: true }); });
  const ready = { id: '1d3ef992-27e3-4b93-a1d1-6a13683c5976', title: 'Top post',
    socialDescriptionText: 'The body.', contentType: 'long_short', stage: 'live',
    postedAt: '2026-12-03T22:47:07.103Z', storageStatus: 'ready',
    storageObjectKey: 'publish-ready/1d3ef992-27e3-4b93-a1d1-6a13683c5976/final.mp4' };
  const weak = { id: 'weak', title: 'Weak', contentType: 'short', stage: 'live',
    postedAt: '2026-12-02T00:00:00Z', storageStatus: 'released' };
  const service = catalog.setup({ dataDir: dir, listPieces: function () { return [weak, ready]; },
    analytics: { dashboard: function () { return { pieces: [{ id: ready.id, views: 1200 }] }; } },
    r2: { configured: true, headKey: async function (key) {
      return { key: key, sizeBytes: 267980555 };
    } } });
  const posts = await service.list();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].title, 'Top post');
  assert.equal(posts[0].description, 'Top post\n\nThe body.');
  assert.equal(posts[0].views, 1200);
  assert.equal(posts[0].width, 1080);
  assert.equal((await service.downloadSource(ready.id)).kind, 'r2');
  assert.equal(await service.downloadSource(weak.id), null);
});
