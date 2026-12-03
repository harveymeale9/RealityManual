'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const handoff = require('../src/finalReviewHandoff');

test('Final Check waits for a fresh playable review and settled analysis', function () {
  const piece = { stage: 'in_production', finalBuildStatus: 'done', finalReviewStatus: 'preparing', analysisStatus: 'done' };
  assert.equal(handoff.canAdvance(piece, false), false);
  piece.finalReviewStatus = 'error';
  assert.equal(handoff.canAdvance(piece, false), false);
  piece.finalReviewStatus = 'ready';
  assert.equal(handoff.canAdvance(piece, false), false);
  piece.analysisStatus = 'running';
  assert.equal(handoff.canAdvance(piece, true), false);
  piece.analysisStatus = 'error';
  assert.equal(handoff.canAdvance(piece, true), true);
  piece.stage = 'final_check';
  assert.equal(handoff.canAdvance(piece, true), false);
});
