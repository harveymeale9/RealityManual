'use strict';

const BANGKOK_OFFSET_MS = 7 * 60 * 60 * 1000;
const DEFAULT_SLOTS = ['00:00', '12:00'];
const SHORTFORM_POSTING_SCHEDULE = [
  { day: 'sat', paused: false, times: ['12:00'], timezone: 'America/New_York' }
];
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const NEW_YORK_FORMAT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});
// 11 p.m. on 23 October 2026 in Bangkok (UTC+7). Future slots are elapsed
// hours from this instant, so the local publication clock deliberately moves.
const LONGFORM_ANCHOR = '2026-10-23T16:00:00.000Z';
const DEFAULT_LONGFORM_INTERVAL_HOURS = 168;

function normalizeTime(value) {
  const match = String(value || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0');
}

function scheduleMap(postingSchedule) {
  const map = {};
  (Array.isArray(postingSchedule) ? postingSchedule : []).forEach(function (day) {
    const key = String(day && day.day || '').toLowerCase().slice(0, 3);
    if (DAY_NAMES.indexOf(key) === -1 || (day && day.paused)) return;
    const times = (Array.isArray(day.times) ? day.times : []).map(normalizeTime).filter(Boolean).sort();
    if (times.length) map[key] = Array.from(new Set(times));
  });
  return map;
}

function fallbackSchedule() {
  const map = {};
  DAY_NAMES.forEach(function (day) { map[day] = DEFAULT_SLOTS.slice(); });
  return map;
}

function newYorkParts(ms) {
  return Object.fromEntries(NEW_YORK_FORMAT.formatToParts(new Date(ms))
    .filter(function (part) { return part.type !== 'literal'; })
    .map(function (part) { return [part.type, Number(part.value)]; }));
}

// The published day and noon clock are New York wall time. Resolve the offset
// separately for each release: EST is UTC-5 and EDT is UTC-4.
function newYorkCandidate(dayMs, time) {
  const parts = time.split(':').map(Number);
  const wallMs = dayMs + parts[0] * 3600000 + parts[1] * 60000;
  const local = newYorkParts(wallMs);
  const offset = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute) - wallMs;
  return wallMs - offset;
}

function nextNewYorkSlot(afterMs, schedule) {
  const local = newYorkParts(afterMs);
  const midnight = Date.UTC(local.year, local.month - 1, local.day);
  for (let dayOffset = 0; dayOffset < 15; dayOffset++) {
    const dayMs = midnight + dayOffset * 86400000;
    const times = schedule[DAY_NAMES[new Date(dayMs).getUTCDay()]] || [];
    for (const time of times) {
      const candidate = newYorkCandidate(dayMs, time);
      if (candidate > afterMs) return new Date(candidate).toISOString();
    }
  }
  throw new Error('No active short-form posting slot is available in the next two weeks.');
}

// Buffer's connected Reality Manual channel and Content Studio both operate in
// Asia/Bangkok (UTC+7, with no daylight-saving changes). Treat the local wall
// clock as UTC while doing calendar arithmetic, then subtract seven hours to
// produce the real instant. This keeps midnight/noon slots exact and avoids the
// host/container timezone affecting the result.
function nextBangkokSlot(after, postingSchedule) {
  const afterMs = after instanceof Date ? after.getTime() : Number(after);
  if (!Number.isFinite(afterMs)) throw new Error('A valid starting time is required.');
  const configured = scheduleMap(postingSchedule);
  if (Array.isArray(postingSchedule) && postingSchedule.length && !Object.keys(configured).length) {
    throw new Error('No active short-form posting slot is available in Buffer.');
  }
  const schedule = Object.keys(configured).length ? configured : fallbackSchedule();
  if (Array.isArray(postingSchedule) && postingSchedule.some(function (day) {
    return day && day.timezone === 'America/New_York';
  })) return nextNewYorkSlot(afterMs, schedule);
  const localAfter = new Date(afterMs + BANGKOK_OFFSET_MS);
  const localMidnight = Date.UTC(localAfter.getUTCFullYear(), localAfter.getUTCMonth(), localAfter.getUTCDate());

  for (let dayOffset = 0; dayOffset < 15; dayOffset++) {
    const localDayMs = localMidnight + dayOffset * 86400000;
    const localDay = new Date(localDayMs);
    const times = schedule[DAY_NAMES[localDay.getUTCDay()]] || [];
    for (const time of times) {
      const parts = time.split(':').map(Number);
      const candidate = localDayMs + parts[0] * 3600000 + parts[1] * 60000 - BANGKOK_OFFSET_MS;
      if (candidate > afterMs) return new Date(candidate).toISOString();
    }
  }
  throw new Error('No active short-form posting slot is available in the next two weeks.');
}

function nextAvailableBangkokSlots(after, postingSchedule, occupiedTimes, count) {
  const wanted = Math.max(1, Math.min(100, Number(count) || 1));
  const occupied = new Set((occupiedTimes || []).map(function (value) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }).filter(function (value) { return value !== null; }));
  const slots = [];
  let cursor = after instanceof Date ? after.getTime() : Number(after);
  while (slots.length < wanted) {
    const next = Date.parse(nextBangkokSlot(cursor, postingSchedule));
    cursor = next;
    if (!occupied.has(next)) slots.push(new Date(next).toISOString());
  }
  return slots;
}

function isShortform(piece) {
  return ['ultra_short', 'short', 'long_short'].indexOf(piece && piece.contentType) !== -1;
}

// A short only has a counterpart when Harvey explicitly links the two cards.
// Topic similarity is intentionally not enough to decide which long-form a
// short belongs to. Wait for the real public release, then count seven full
// 24-hour days; a scheduled-but-delayed long-form must not start the clock.
function shortformEligibleAt(piece, pieces, dueAt) {
  if (!piece || !piece.relatedLongformPieceId) return true;
  const records = pieces || [];
  const parent = records.find(function (item) { return item.id === piece.relatedLongformPieceId; });
  if (!parent || parent.contentType !== 'longform') return false;
  // Planning and published-video cards have separate identities. A short can
  // point at the outline before filming; only its actual linked video starts
  // the seven-day clock, never the outline's Uploaded stage.
  const video = parent.hasVideo === false
    ? (parent.editorProjectId
      ? records.find(function (item) { return item.id === parent.editorProjectId; })
      : records.find(function (item) { return item.sourcePlanningPieceId === parent.id; }) ||
        records.find(function (item) { return item.analysisMatchedPieceId === parent.id; }))
    : parent;
  const release = video && video.hasVideo !== false && video.contentType === 'longform' ? video : null;
  if (!release || release.stage !== 'live') return false;
  const published = Date.parse(release.postedAt || '');
  const due = dueAt instanceof Date ? dueAt.getTime() : Date.parse(String(dueAt || ''));
  return Number.isFinite(published) && Number.isFinite(due) && due >= published + 7 * 86400000;
}

function normalizeLongformIntervalHours(value) {
  const hours = Number(value);
  return Number.isInteger(hours) && hours >= 1 && hours <= 720 ? hours : DEFAULT_LONGFORM_INTERVAL_HOURS;
}

function nextLongformSlot(after, anchor, intervalHours) {
  const afterMs = after instanceof Date ? after.getTime() : Number(after);
  if (!Number.isFinite(afterMs)) throw new Error('A valid starting time is required.');
  // From 15 December 2026, long-form releases are Saturday only at
  // 5:45 a.m. Bangkok (Friday 22:45 UTC). Keep historical dates on the
  // old Tuesday/Saturday calendar for retrospective coverage.
  const local = new Date(afterMs + BANGKOK_OFFSET_MS);
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  for (let offset = 0; offset < 8; offset++) {
    const day = midnight + offset * 86400000;
    const allowedDays = day >= Date.UTC(2026, 11, 15) ? [6] : [2, 6];
    if (!allowedDays.includes(new Date(day).getUTCDay())) continue;
    // One-off 20 November release replaces this Saturday with Sunday.
    if (new Date(day).toISOString().slice(0, 10) === '2026-11-21') continue;
    const candidate = day + 5 * 3600000 + 45 * 60000 - BANGKOK_OFFSET_MS;
    if (candidate > afterMs) return new Date(candidate).toISOString();
  }
  throw new Error('No long-form slot is available.');
}

function nextLongformReleaseSlot(after, anchor, intervalHours, releaseOnNext) {
  const afterMs = after instanceof Date ? after.getTime() : Number(after);
  if (!Number.isFinite(afterMs)) throw new Error('A valid starting time is required.');
  return nextLongformSlot(afterMs, anchor, intervalHours);
}

function nextAvailableLongformSlots(after, anchor, intervalHours, occupiedTimes, count) {
  const afterMs = after instanceof Date ? after.getTime() : Number(after);
  if (!Number.isFinite(afterMs)) throw new Error('A valid starting time is required.');
  const wanted = Math.max(1, Math.min(120, Number(count) || 1));
  const occupiedSet = new Set((occupiedTimes || []).map(function (value) { return Date.parse(value); }).filter(Number.isFinite));
  let candidate = Date.parse(nextLongformSlot(afterMs, anchor, intervalHours));
  const slots = [];
  while (slots.length < wanted) {
    if (!occupiedSet.has(candidate)) slots.push(new Date(candidate).toISOString());
    candidate = Date.parse(nextLongformSlot(candidate, anchor, intervalHours));
  }
  return slots;
}

module.exports = {
  DEFAULT_SLOTS: DEFAULT_SLOTS,
  SHORTFORM_POSTING_SCHEDULE: SHORTFORM_POSTING_SCHEDULE,
  nextBangkokSlot: nextBangkokSlot,
  nextAvailableBangkokSlots: nextAvailableBangkokSlots,
  LONGFORM_ANCHOR: LONGFORM_ANCHOR,
  DEFAULT_LONGFORM_INTERVAL_HOURS: DEFAULT_LONGFORM_INTERVAL_HOURS,
  nextLongformSlot: nextLongformSlot,
  nextLongformReleaseSlot: nextLongformReleaseSlot,
  nextAvailableLongformSlots: nextAvailableLongformSlots,
  normalizeLongformIntervalHours: normalizeLongformIntervalHours,
  scheduleMap: scheduleMap,
  isShortform: isShortform,
  shortformEligibleAt: shortformEligibleAt
};
