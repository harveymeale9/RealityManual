'use strict';

// The local Kanban date is not proof that a scheduled YouTube upload still
// exists, or that Harvey has not moved it in YouTube Studio. Use the remote
// publishAt when choosing the next slot; never treat a missing/public/
// unscheduled upload as a future reservation.
function reconcile(pieces, statuses, now) {
  const byId = new Map((statuses || []).map(function (status) { return [status.id, status]; }));
  const verifiedPieces = [];
  const moved = [];
  const unavailable = [];
  for (const piece of pieces || []) {
    if (piece && piece.contentType === 'longform' && piece.youtubeAdvanceStatus === 'missing') continue;
    if (!piece || piece.contentType !== 'longform' || piece.stage !== 'scheduled' ||
        piece.youtubeAdvanceStatus !== 'scheduled') {
      verifiedPieces.push(piece);
      continue;
    }
    const status = byId.get(piece.youtubeVideoId);
    const remoteAt = Date.parse(status && status.publishAt || '');
    if (status && status.privacyStatus === 'private' && Number.isFinite(remoteAt) && remoteAt > now) {
      const dueAt = new Date(remoteAt).toISOString();
      verifiedPieces.push(Object.assign({}, piece, { youtubeAdvanceDueAt: dueAt, scheduledAt: dueAt }));
      if (Date.parse(piece.scheduledAt || '') !== remoteAt ||
          Date.parse(piece.youtubeAdvanceDueAt || '') !== remoteAt) moved.push({ piece: piece, dueAt: dueAt });
    } else if (!status || status.privacyStatus !== 'public') {
      unavailable.push({ piece: piece, reason: !status ? 'missing' : 'not_scheduled' });
    }
    // A public upload has already left the future schedule. Its local date
    // must not block another upload, even if Kanban reconciliation lags.
  }
  return { pieces: verifiedPieces, moved: moved, unavailable: unavailable };
}

module.exports = { reconcile };
