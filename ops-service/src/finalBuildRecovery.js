'use strict';

const RESTART_INTERRUPTION_PREFIX = 'Service restarted while this was in progress';
const MAX_AUTOMATIC_RETRIES = 1;

function isRestartInterruption(piece) {
  if (!piece) return false;
  if (piece.finalBuildStatus === 'pending' || piece.finalBuildStatus === 'running') return true;
  return piece.finalBuildStatus === 'error' &&
    String(piece.finalBuildError || '').startsWith(RESTART_INTERRUPTION_PREFIX);
}

function recoverInterruptedFinalBuild(piece, now) {
  if (!isRestartInterruption(piece)) return { action: 'none', piece: piece };
  const updated = Object.assign({}, piece);
  const retryCount = Math.max(0, Number(updated.finalBuildAutomaticRetryCount) || 0);
  if (updated.stage === 'in_production' && updated.hasVideo === true && retryCount < MAX_AUTOMATIC_RETRIES) {
    updated.finalBuildAutomaticRetryCount = retryCount + 1;
    updated.finalBuildStatus = 'pending';
    updated.finalBuildProgress = 0;
    updated.finalBuildStep = 'recovery_retry';
    updated.finalBuildError = '';
    updated.finalBuildRecoveryQueuedAt = now || new Date().toISOString();
    updated.updatedAt = now || new Date().toISOString();
    return { action: 'retry', piece: updated };
  }
  updated.finalBuildStatus = 'error';
  updated.finalBuildProgress = 0;
  updated.finalBuildStep = 'error';
  updated.finalBuildError = 'The final video build was interrupted by a service restart and its automatic retry limit was reached.';
  updated.updatedAt = now || new Date().toISOString();
  return { action: 'error', piece: updated };
}

function isRetryableTransientBuildError(error) {
  const message = String(error && error.message || error || '');
  return /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|HTTP(?: error)? 5\d\d|timed out|connection reset|unexpected eof|temporarily unavailable)\b/i.test(message);
}

function shouldRetryTransientBuild(error, automaticRetryCount) {
  return Math.max(0, Number(automaticRetryCount) || 0) < MAX_AUTOMATIC_RETRIES &&
    isRetryableTransientBuildError(error);
}

module.exports = {
  isRestartInterruption,
  recoverInterruptedFinalBuild,
  isRetryableTransientBuildError,
  shouldRetryTransientBuild,
  MAX_AUTOMATIC_RETRIES
};
