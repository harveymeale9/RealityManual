'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { asCardRecord, asQuickAddRecord, asProductionRecord, isPriorityCard, mergeCardWrite, parseThumbnailDataUrl } = require('../src/pieceCardView');

test('quick-add view returns only fields needed for the next rough-idea card', function () {
  const piece = { id: 'piece-1', seq: 12, stage: 'ideation', order: -30, notesHtml: 'large notes',
    transcript: 'large transcript', thumbnailDataUrl: 'large thumbnail', _recordVersion: 'version-1' };
  assert.deepEqual(asQuickAddRecord(piece), { id: 'piece-1', seq: 12, stage: 'ideation', order: -30 });
});

test('board view omits full text and embedded thumbnail bytes but retains a versioned image URL', function () {
  const piece = { id: 'piece-1', stage: 'to_film', title: 'A card', notesHtml: '<p>Notes</p>',
    thumbnailDataUrl: 'data:image/png;base64,aGVsbG8=', _recordVersion: 'version-2' };
  const card = asCardRecord(piece);
  assert.equal(card.title, piece.title);
  assert.equal(card.notesHtml, undefined);
  assert.equal(card.transcript, undefined);
  assert.equal(card.thumbnailDataUrl, undefined);
  assert.equal(card.thumbnailUrl, '/api/store/pieces/piece-1/thumbnail?v=version-2');
  assert.equal(card._summaryRecord, true);
  assert.equal(piece.thumbnailDataUrl, 'data:image/png;base64,aGVsbG8=');
});

test('active video stages appear in the small first response', function () {
  assert.equal(isPriorityCard({ stage: 'final_check' }), true);
  assert.equal(isPriorityCard({ stage: 'in_production' }), true);
  assert.equal(isPriorityCard({ stage: 'ideation' }), false);
  assert.equal(isPriorityCard({ stage: 'live' }), false);
});

test('Production keeps the editable item full but sends only sequence metadata for other pieces', function () {
  const production = { id: 'a', stage: 'in_production', seq: 5, notesHtml: 'edit me', thumbnailDataUrl: 'image' };
  const other = { id: 'b', stage: 'live', seq: 9, notesHtml: 'large notes', thumbnailDataUrl: 'image' };
  assert.equal(asProductionRecord(production), production);
  assert.deepEqual(asProductionRecord(other), { id: 'b', seq: 9, stage: 'live', order: undefined, _summaryRecord: true });
});

test('a board-card write merges with the full saved record instead of deleting hidden thumbnail data', function () {
  const current = { id: 'piece-1', title: 'Before', thumbnailDataUrl: 'data:image/png;base64,aGVsbG8=',
    transcript: 'full transcript', _recordVersion: 'version-2' };
  const incoming = { id: 'piece-1', title: 'After', thumbnailUrl: '/api/store/pieces/piece-1/thumbnail?v=version-2',
    _summaryRecord: true, _recordVersion: 'version-2' };
  const merged = mergeCardWrite(current, incoming);
  assert.equal(merged.title, 'After');
  assert.equal(merged.thumbnailDataUrl, current.thumbnailDataUrl);
  assert.equal(merged.transcript, current.transcript);
  assert.equal(merged.thumbnailUrl, undefined);
  assert.equal(merged._summaryRecord, undefined);
  assert.equal(merged._recordVersion, current._recordVersion);
});

test('thumbnail data URLs accept supported raster images only and enforce a size cap', function () {
  assert.equal(parseThumbnailDataUrl('data:image/svg+xml;base64,PHN2Zz4='), null);
  assert.equal(parseThumbnailDataUrl('data:image/png;base64,%%%'), null);
  assert.equal(parseThumbnailDataUrl('data:image/png;base64,aGVsbG8=').mimeType, 'image/png');
  const tooLarge = Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64');
  assert.equal(parseThumbnailDataUrl('data:image/jpeg;base64,' + tooLarge), null);
});
