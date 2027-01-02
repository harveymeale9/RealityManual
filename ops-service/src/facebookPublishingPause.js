'use strict';

// Owner pause: remove only unpublished Facebook work. Keep confirmed posts,
// IDs and credentials for history; never auto-restore destinations on resume.
function removeUnpublished(piece) {
  if (!piece || piece.facebookPublishStatus === 'done') return false;
  let changed = false;
  if (Array.isArray(piece.platforms) && piece.platforms.includes('facebook')) {
    piece.platforms = piece.platforms.filter((platform) => platform !== 'facebook');
    changed = true;
  }
  for (const field of ['queuedPublishDestinations', 'publishBatchDestinations',
    'scheduledPublishDestinations', 'publishRetryDestinations']) {
    if (!Array.isArray(piece[field]) || !piece[field].some((destination) => destination.platform === 'facebook')) continue;
    piece[field] = piece[field].filter((destination) => destination.platform !== 'facebook');
    changed = true;
  }
  if (Array.isArray(piece.publishBatchPlatforms) && piece.publishBatchPlatforms.includes('facebook')) {
    piece.publishBatchPlatforms = piece.publishBatchPlatforms.filter((platform) => platform !== 'facebook');
    changed = true;
  }
  if (!changed) return false;
  piece.facebookPublishStatus = 'not_required';
  piece.facebookPublishError = '';
  if (Array.isArray(piece.publishRetryDestinations) && !piece.publishRetryDestinations.length) {
    piece.publishRetryNextAt = '';
    piece.publishRetryAttempts = 0;
  }
  if (piece.directShortPublishStatus === 'scheduled' &&
      Array.isArray(piece.scheduledPublishDestinations) && !piece.scheduledPublishDestinations.length) {
    piece.directShortPublishStatus = 'not_required';
  }
  if (piece.directLongformPublishStatus === 'scheduled' &&
      Array.isArray(piece.scheduledPublishDestinations) && !piece.scheduledPublishDestinations.length) {
    piece.directLongformPublishStatus = 'not_required';
  }
  if (piece.stage === 'publishing_queue' && Array.isArray(piece.queuedPublishDestinations) &&
      !piece.queuedPublishDestinations.length) piece.stage = 'final_check';
  return true;
}

module.exports = { removeUnpublished };
