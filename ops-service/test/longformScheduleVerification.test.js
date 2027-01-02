'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const verification = require('../src/longformScheduleVerification');
const shortformSchedule = require('../src/shortformSchedule');

const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const start = server.indexOf('const ONE_OFF_MONEY_ID =');
const end = server.indexOf('async function verifiedLongformSchedulingPieces(', start);
assert.ok(start > 0 && end > start);
const chooseSlot = vm.runInNewContext(server.slice(start, end) + '\nadvancedLongformSlot', {
  Date, shortformSchedule
});
const now = Date.parse('2027-01-01T00:30:00Z');
const candidate = {
  id: 'new', contentType: 'longform', stage: 'publishing_queue',
  publishingQueuedAt: '2027-01-01T00:30:00Z', queuedPublishDestinations: [{ platform: 'ytlong' }]
};
function scheduled(id, dueAt) {
  return { id, contentType: 'longform', stage: 'scheduled', youtubeAdvanceStatus: 'scheduled',
    youtubeVideoId: id, youtubeAdvanceDueAt: dueAt, scheduledAt: dueAt };
}

test('a deleted upload cannot consume the imminent Saturday slot', function () {
  const stale = scheduled('deleted-upload', '2027-01-01T22:45:00Z');
  const result = verification.reconcile([candidate, stale], [], now);
  assert.deepEqual(result.unavailable.map(function (issue) { return issue.reason; }), ['missing']);
  assert.equal(chooseSlot(candidate, result.pieces, now), '2027-01-01T22:45:00.000Z');
  assert.equal(stale.scheduledAt, '2027-01-01T22:45:00Z'); // pure; no silent database write
});

test('a previously flagged missing upload stays out of later slot calculations', function () {
  const missing = Object.assign(scheduled('already-missing', '2027-01-01T22:45:00Z'), {
    youtubeAdvanceStatus: 'missing'
  });
  const result = verification.reconcile([candidate, missing], [], now);
  assert.equal(result.pieces.length, 1);
  assert.equal(chooseSlot(candidate, result.pieces, now), '2027-01-01T22:45:00.000Z');
});

test('a YouTube Studio move occupies its actual date, not the stale Kanban date', function () {
  const moved = scheduled('moved-upload', '2027-01-15T22:45:00Z');
  const result = verification.reconcile([candidate, moved], [{
    id: moved.youtubeVideoId, privacyStatus: 'private', publishAt: '2027-01-08T22:45:00Z'
  }], now);
  assert.equal(result.moved.length, 1);
  assert.equal(result.pieces[1].scheduledAt, '2027-01-08T22:45:00.000Z');
  assert.equal(chooseSlot(candidate, result.pieces, now), '2027-01-01T22:45:00.000Z');
});

test('a public or no-longer-scheduled upload does not hold a future slot', function () {
  const publicPiece = scheduled('public-upload', '2027-01-01T22:45:00Z');
  const unscheduled = scheduled('private-without-date', '2027-01-08T22:45:00Z');
  const result = verification.reconcile([candidate, publicPiece, unscheduled], [
    { id: publicPiece.youtubeVideoId, privacyStatus: 'public', publishAt: null },
    { id: unscheduled.youtubeVideoId, privacyStatus: 'private', publishAt: null }
  ], now);
  assert.equal(result.unavailable[0].reason, 'not_scheduled');
  assert.equal(chooseSlot(candidate, result.pieces, now), '2027-01-01T22:45:00.000Z');
});

test('the Jan 2 deletion and Jan 9 manual move leave Jan 16 as the next slot', function () {
  const stale = scheduled('old-missing', '2027-01-01T22:45:00Z');
  const moved = scheduled('manual-move', '2027-01-15T22:45:00Z');
  const result = verification.reconcile([candidate, stale, moved], [{
    id: moved.youtubeVideoId, privacyStatus: 'private', publishAt: '2027-01-08T22:45:00Z'
  }], now);
  assert.equal(chooseSlot(candidate, result.pieces, now), '2027-01-01T22:45:00.000Z');
  const next = Object.assign({}, candidate, { id: 'after-first', youtubeAdvanceDueAt: '2027-01-01T22:45:00.000Z' });
  assert.equal(chooseSlot(candidate, result.pieces.concat(next), now), '2027-01-15T22:45:00.000Z');
});

test('the server aligns a moved card but never reuploads a missing one', async function () {
  const verifyStart = server.indexOf('let longformScheduleVerificationInFlight =');
  const verifyEnd = server.indexOf('async function advanceQueuedLongformYouTube()', verifyStart);
  const missing = scheduled('old-missing', '2027-01-01T22:45:00Z');
  const moved = scheduled('manual-move', '2027-01-15T22:45:00Z');
  const pieces = [candidate, missing, moved];
  const saved = [];
  const verify = vm.runInNewContext(server.slice(verifyStart, verifyEnd) + '\nverifiedLongformSchedulingPieces', {
    Date, allPieceRecords: function () { return pieces; },
    youtubeAuth: { fetchVideoStatuses: async function () { return [
      { id: moved.youtubeVideoId, privacyStatus: 'private', publishAt: '2027-01-08T22:45:00Z' }
    ]; } },
    getValidYoutubeAccessToken: async function () { return 'synthetic-token'; },
    longformScheduleVerification: verification,
    getPieceRecord: function (id) { return pieces.find(function (piece) { return piece.id === id; }); },
    updatePieceFields: function (id, fields) {
      Object.assign(pieces.find(function (piece) { return piece.id === id; }), fields);
      saved.push(id);
    },
    mailboxTransport: null
  });
  const available = await verify(now);
  assert.deepEqual(saved, [moved.id, missing.id]);
  assert.equal(moved.scheduledAt, '2027-01-08T22:45:00.000Z');
  assert.equal(missing.youtubeAdvanceStatus, 'missing');
  assert.equal(missing.directLongformPublishStatus, 'error');
  assert.equal(available.some(function (piece) { return piece.id === missing.id; }), false);
});
