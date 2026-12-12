'use strict';

function asCardRecord(piece) {
  const card = Object.assign({}, piece, { _summaryRecord: true });
  delete card.thumbnailDataUrl;
  // Neither field appears on a board card. Fetch the full record only when
  // its editor is opened (or the user explicitly searches card body text).
  delete card.notesHtml;
  delete card.transcript;
  if (piece.thumbnailDataUrl) {
    card.thumbnailUrl = '/api/store/pieces/' + encodeURIComponent(piece.id) +
      '/thumbnail?v=' + encodeURIComponent(piece._recordVersion || '');
  } else {
    delete card.thumbnailUrl;
  }
  return card;
}

function isPriorityCard(piece) {
  return ['in_production', 'final_check', 'publishing_queue', 'scheduled', 'in_editor'].includes(piece.stage);
}

function asQuickAddRecord(piece) {
  return { id: piece.id, seq: piece.seq, stage: piece.stage, order: piece.order };
}

function asProductionRecord(piece) {
  return piece.stage === 'in_production' ? piece :
    Object.assign(asQuickAddRecord(piece), { _summaryRecord: true });
}

function mergeCardWrite(current, incoming) {
  if (!incoming || incoming._summaryRecord !== true) return incoming;
  const merged = Object.assign({}, current || {}, incoming);
  delete merged._summaryRecord;
  delete merged.thumbnailUrl;
  return merged;
}

function parseThumbnailDataUrl(value) {
  const match = /^data:(image\/(?:png|jpe?g|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/.exec(String(value || ''));
  if (!match) return null;
  const data = Buffer.from(match[2], 'base64');
  if (!data.length || data.length > 2 * 1024 * 1024) return null;
  return { mimeType: match[1] === 'image/jpg' ? 'image/jpeg' : match[1], data: data };
}

module.exports = { asCardRecord, asQuickAddRecord, asProductionRecord, isPriorityCard, mergeCardWrite, parseThumbnailDataUrl };
