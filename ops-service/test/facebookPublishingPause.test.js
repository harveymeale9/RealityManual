'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const pause = require('../src/facebookPublishingPause');

test('removes a Facebook-only retry and its timer without losing upload history', () => {
  const piece = {
    stage: 'scheduled', platforms: ['ytlong', 'facebook'],
    publishBatchPlatforms: ['ytlong', 'facebook'],
    scheduledPublishDestinations: [{ platform: 'facebook' }],
    publishRetryDestinations: [{ platform: 'facebook' }],
    publishRetryNextAt: '2027-01-02T09:37:24Z', publishRetryAttempts: 5,
    facebookPublishStatus: 'error', facebookPublishError: 'old Meta failure',
    facebookUploadVideoId: 'preserved-for-audit', youtubePublishStatus: 'done'
  };
  assert.equal(pause.removeUnpublished(piece), true);
  assert.deepEqual(piece.platforms, ['ytlong']);
  assert.deepEqual(piece.scheduledPublishDestinations, []);
  assert.deepEqual(piece.publishRetryDestinations, []);
  assert.equal(piece.publishRetryNextAt, '');
  assert.equal(piece.publishRetryAttempts, 0);
  assert.equal(piece.facebookPublishStatus, 'not_required');
  assert.equal(piece.facebookUploadVideoId, 'preserved-for-audit');
  assert.equal(piece.youtubePublishStatus, 'done');
});

test('removes future Facebook destination but preserves other scheduled platforms', () => {
  const piece = {
    stage: 'scheduled', platforms: ['ytlong', 'facebook'],
    scheduledPublishDestinations: [{ platform: 'ytlong' }, { platform: 'facebook' }],
    publishRetryDestinations: [{ platform: 'ytlong' }, { platform: 'facebook' }],
    publishRetryNextAt: '2027-01-03T09:00:00Z',
    facebookPublishStatus: 'queued', youtubePublishStatus: 'queued'
  };
  assert.equal(pause.removeUnpublished(piece), true);
  assert.deepEqual(piece.scheduledPublishDestinations, [{ platform: 'ytlong' }]);
  assert.deepEqual(piece.publishRetryDestinations, [{ platform: 'ytlong' }]);
  assert.equal(piece.publishRetryNextAt, '2027-01-03T09:00:00Z');
  assert.equal(piece.youtubePublishStatus, 'queued');
});

test('preserves already published Facebook history', () => {
  const piece = { platforms: ['ytlong', 'facebook'], facebookPublishStatus: 'done', facebookVideoId: 'posted' };
  const before = structuredClone(piece);
  assert.equal(pause.removeUnpublished(piece), false);
  assert.deepEqual(piece, before);
});
