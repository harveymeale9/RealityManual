'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const recovery = require('../src/finalBuildRecovery');

test('requeues an interrupted Production build once and marks it for safe retry', function () {
  const piece = {
    id: 'piece-1', hasVideo: true, stage: 'in_production', finalBuildStatus: 'error',
    finalBuildStep: 'rendering_picture',
    finalBuildError: 'Service restarted while this was in progress — try again.'
  };
  const result = recovery.recoverInterruptedFinalBuild(piece, '2026-12-12T10:00:00.000Z');
  assert.equal(result.action, 'retry');
  assert.equal(result.piece.finalBuildStatus, 'pending');
  assert.equal(result.piece.finalBuildAutomaticRetryCount, 1);
  assert.equal(result.piece.finalBuildError, '');
  assert.equal(result.piece.finalBuildRecoveryQueuedAt, '2026-12-12T10:00:00.000Z');
  assert.equal(piece.finalBuildStatus, 'error', 'recovery must not mutate the caller’s record');
});

test('does not loop after the bounded restart retry is interrupted again', function () {
  const result = recovery.recoverInterruptedFinalBuild({
    hasVideo: true, stage: 'in_production', finalBuildStatus: 'running', finalBuildAutomaticRetryCount: 1
  }, '2026-12-12T10:05:00.000Z');
  assert.equal(result.action, 'error');
  assert.equal(result.piece.finalBuildStatus, 'error');
  assert.match(result.piece.finalBuildError, /automatic retry limit/);
});

test('retries a transient transport failure once, but not permanent build errors', function () {
  assert.equal(recovery.shouldRetryTransientBuild(new Error('HTTP error 503 Service Unavailable'), 0), true);
  assert.equal(recovery.shouldRetryTransientBuild(new Error('Connection reset by peer'), 0), true);
  assert.equal(recovery.shouldRetryTransientBuild(new Error('No space left on device'), 0), false);
  assert.equal(recovery.shouldRetryTransientBuild(new Error('HTTP error 503'), 1), false);
});

test('leaves ordinary render errors and non-Production records untouched', function () {
  const ordinaryError = { stage: 'in_production', hasVideo: true, finalBuildStatus: 'error', finalBuildError: 'No space left on device' };
  assert.equal(recovery.recoverInterruptedFinalBuild(ordinaryError).action, 'none');
  const wrongStage = { stage: 'final_check', hasVideo: true, finalBuildStatus: 'running' };
  assert.equal(recovery.recoverInterruptedFinalBuild(wrongStage).action, 'error');
});
