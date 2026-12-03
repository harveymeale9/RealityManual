'use strict';

function canAdvance(piece, reviewFresh) {
  return !!piece && piece.stage === 'in_production' && piece.finalBuildStatus === 'done' &&
    piece.finalReviewStatus === 'ready' && !!reviewFresh &&
    piece.analysisStatus !== 'pending' && piece.analysisStatus !== 'running';
}

module.exports = { canAdvance: canAdvance };
