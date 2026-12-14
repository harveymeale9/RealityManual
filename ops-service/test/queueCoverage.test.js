'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const coverage = require('../public/lib/queueCoverage');
const cadence = require('../src/shortformSchedule');

const NOW = Date.parse('2026-10-15T15:36:00Z');
const DAILY = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map(function (day) {
  return { day: day, paused: false, times: ['01:55'] };
});
function ready(id, type) {
  return { id: id, contentType: type, hasVideo: true, stage: 'publishing_queue', queuedPublishDestinations: [{ platform: 'youtube' }] };
}

test('runway follows Tuesday and Saturday long-form slots, not previous publication dates', function () {
  const pieces = [
    { id: 'published', contentType: 'longform', stage: 'live', postedAt: '2026-10-15T11:05:58Z' },
    ready('next', 'longform')
  ];
  const result = coverage.calculate({ pieces: pieces, now: NOW, longformAnchor: cadence.LONGFORM_ANCHOR,
    longformIntervalHours: 60, postingSchedule: DAILY });
  assert.equal(new Date(result.longform.coveredThrough).toISOString(), '2026-10-16T22:45:00.000Z');
  assert.equal(new Date(result.longform.nextNeededAt).toISOString(), '2026-10-19T22:25:00.000Z');
  assert.equal(result.longform.coveredSlots, 1);
  assert.equal(result.longform.readyCount, 1);
  assert.equal(result.longform.timeline.length, 15);
  assert.equal(result.longform.timeline[0].state, 'queued');
  assert.equal(result.longform.timeline[1].state, 'open');
  assert.equal(result.longform.timeline[0].at,
    Date.parse(cadence.nextAvailableLongformSlots(NOW, cadence.LONGFORM_ANCHOR, 60, [pieces[0].postedAt], 1)[0]));
  assert.equal(new Date(result.longform.timeline[14].at).toISOString(), '2026-11-30T22:45:00.000Z');
});

test('current runway shows only Saturday long-form and short-form opportunities', function () {
  const now = Date.parse('2026-12-14T22:30:00Z');
  const result = coverage.calculate({ pieces: [], now,
    postingSchedule: cadence.SHORTFORM_POSTING_SCHEDULE });
  assert.deepEqual(result.longform.timeline.slice(0, 3).map(function (slot) {
    return new Date(slot.at).toISOString();
  }), [
    '2026-12-18T22:45:00.000Z', '2026-12-25T22:45:00.000Z', '2027-01-01T22:45:00.000Z'
  ]);
  assert.deepEqual(result.shortform.timeline.slice(0, 2).map(function (slot) {
    return new Date(slot.at).toISOString();
  }), ['2026-12-19T17:00:00.000Z', '2026-12-26T17:00:00.000Z']);
});

test('one-off Friday and Sunday releases replace Saturday without consuming the old queue early', function () {
  const now = Date.parse('2026-11-20T04:00:00Z');
  const money = Object.assign(ready('5574bd8e-d0f9-417c-8877-0d21f2db777a', 'longform'),
    { publishingQueuedAt: '2026-11-15T06:53:42Z' });
  const old = Object.assign(ready('old', 'longform'), { publishingQueuedAt: '2026-11-15T09:21:25Z' });
  const result = coverage.calculate({ pieces: [money, old], now: now, postingSchedule: DAILY }).longform;
  assert.deepEqual(result.timeline.slice(0, 4).map(function (slot) { return [new Date(slot.at).toISOString(), slot.state]; }), [
    ['2026-11-20T15:00:00.000Z', 'open'],
    ['2026-11-21T22:45:00.000Z', 'queued'],
    ['2026-11-23T22:45:00.000Z', 'queued'],
    ['2026-11-27T22:45:00.000Z', 'open']
  ]);
});

test('Friday exception is reserved for the exact uploaded Editor card', function () {
  const now = Date.parse('2026-11-20T05:00:00Z');
  const another = Object.assign(ready('another-new-longform', 'longform'), { publishingQueuedAt: '2026-11-20T05:00:00Z' });
  const target = Object.assign(ready('83d9ec23-e8e5-4d78-afbb-d27dcc62e31e', 'longform'),
    { publishingQueuedAt: '2026-11-20T05:01:00Z' });
  const withoutTarget = coverage.calculate({ pieces: [another], now: now, postingSchedule: DAILY }).longform;
  assert.equal(withoutTarget.timeline[0].state, 'open');
  const withTarget = coverage.calculate({ pieces: [another, target], now: now, postingSchedule: DAILY }).longform;
  assert.equal(withTarget.timeline[0].state, 'queued');
});

test('legacy hour setting cannot move the long-form chart', function () {
  const at = Date.parse('2026-10-22T12:00:00Z');
  const result = coverage.calculate({ pieces: [], now: at, longformAnchor: cadence.LONGFORM_ANCHOR,
    longformIntervalHours: 48, postingSchedule: DAILY });
  assert.equal(new Date(result.longform.timeline[1].at).toISOString(), '2026-10-26T22:45:00.000Z');
  assert.equal(result.days.length, 15);
});

test('runway previews fixed slots even if the old immediate flag remains set', function () {
  const waiting = coverage.calculate({ pieces: [], now: NOW, longformReleaseOnNext: true,
    longformIntervalHours: 168, postingSchedule: DAILY });
  assert.equal(waiting.longform.timeline[0].at, Date.parse('2026-10-16T22:45:00Z'));
  const readyNow = coverage.calculate({ pieces: [ready('first', 'longform')], now: NOW,
    longformReleaseOnNext: true, longformIntervalHours: 168, postingSchedule: DAILY });
  assert.equal(readyNow.longform.timeline[0].at, Date.parse('2026-10-16T22:45:00Z'));
  assert.equal(readyNow.longform.timeline[0].state, 'queued');
  assert.equal(readyNow.longform.timeline[1].at, Date.parse('2026-10-19T22:45:00Z'));
});

test('short-form runway counts the actual Buffer calendar and scheduled inventory', function () {
  const pieces = [
    { id: 'sent', contentType: 'short', stage: 'live', scheduledAt: '2026-10-14T18:55:00Z' },
    { id: 'scheduled', contentType: 'short', stage: 'scheduled', scheduledAt: '2026-10-15T18:55:00Z' },
    ready('one', 'short'), ready('two', 'ultra_short'), ready('three', 'long_short')
  ];
  const result = coverage.calculate({ pieces: pieces, now: NOW, postingSchedule: DAILY }).shortform;
  assert.equal(result.estimated, false);
  assert.equal(result.coveredSlots, 4);
  assert.equal(result.timeline[0].state, 'scheduled');
  assert.equal(result.timeline[1].state, 'queued');
  assert.equal(new Date(result.nextNeededAt).toISOString(), '2026-10-19T18:35:00.000Z');
});

test('short-form runway leaves slots open until a linked long-form has been live for seven days', function () {
  const now = Date.parse('2026-11-21T12:00:00Z');
  const short = Object.assign(ready('short', 'long_short'), { relatedLongformPieceId: 'long' });
  const long = { id: 'long', contentType: 'longform', stage: 'live', postedAt: '2026-11-20T23:00:00Z' };
  const result = coverage.calculate({ pieces: [short, long], now: now,
    postingSchedule: cadence.SHORTFORM_POSTING_SCHEDULE }).shortform;
  assert.equal(new Date(result.timeline[0].at).toISOString(), '2026-11-21T17:00:00.000Z');
  assert.equal(result.timeline[0].state, 'open');
  assert.equal(result.timeline[1].state, 'queued');
  assert.equal(result.timeline[2].state, 'open');
});

test('short-form runway shows Saturday at New York noon across DST', function () {
  const winter = coverage.shortformSlots(Date.parse('2026-12-04T00:00:00Z'), [], cadence.SHORTFORM_POSTING_SCHEDULE, 2);
  assert.deepEqual(winter.slots.map(function (ms) { return new Date(ms).toISOString(); }), [
    '2026-12-05T17:00:00.000Z', '2026-12-12T17:00:00.000Z'
  ]);
  const summer = coverage.shortformSlots(Date.parse('2027-06-04T00:00:00Z'), [], cadence.SHORTFORM_POSTING_SCHEDULE, 2);
  assert.deepEqual(summer.slots.map(function (ms) { return new Date(ms).toISOString(); }), [
    '2027-06-05T16:00:00.000Z', '2027-06-12T16:00:00.000Z'
  ]);
});

test('short-form runway resolves a planning-card link through its published video', function () {
  const now = Date.parse('2026-11-21T12:00:00Z');
  const short = Object.assign(ready('short', 'long_short'), { relatedLongformPieceId: 'outline' });
  const outline = { id: 'outline', contentType: 'longform', hasVideo: false, stage: 'uploaded', editorProjectId: 'video' };
  const video = { id: 'video', contentType: 'longform', hasVideo: true, sourcePlanningPieceId: 'outline', stage: 'live', postedAt: '2026-11-20T23:00:00Z' };
  const result = coverage.calculate({ pieces: [short, outline, video], now: now,
    postingSchedule: cadence.SHORTFORM_POSTING_SCHEDULE }).shortform;
  assert.equal(result.timeline[0].state, 'open');
  assert.equal(result.timeline[1].state, 'queued');
});

test('runway slots carry scheduled titles and identify queued titles as tentative candidates', function () {
  const now = Date.parse('2026-11-20T04:00:00Z');
  const pieces = [
    { id: 'fixed', contentType: 'longform', stage: 'scheduled', scheduledAt: '2026-11-20T15:00:00Z',
      title: 'Planning title', ytTitles: ['Published YouTube title'] },
    Object.assign(ready('5574bd8e-d0f9-417c-8877-0d21f2db777a', 'longform'), { title: 'Money video' }),
    Object.assign(ready('another', 'longform'), { title: 'Queue candidate' })
  ];
  const result = coverage.calculate({ pieces: pieces, now: now, postingSchedule: DAILY }).longform;
  assert.deepEqual(result.timeline.slice(0, 3).map(function (slot) { return [slot.state, slot.title]; }), [
    ['scheduled', 'Published YouTube title'], ['queued', 'Money video'], ['queued', 'Queue candidate']
  ]);
});

test('when Buffer is unavailable, short dates are labelled estimates from the last real slot', function () {
  const pieces = [{ id: 'last', contentType: 'short', stage: 'live', scheduledAt: '2026-10-14T19:03:20Z' }, ready('one', 'short')];
  const result = coverage.calculate({ pieces: pieces, now: NOW }).shortform;
  assert.equal(result.estimated, true);
  assert.equal(new Date(result.coveredThrough).toISOString(), '2026-10-15T19:03:20.000Z');
  assert.equal(new Date(result.nextNeededAt).toISOString(), '2026-10-16T18:43:20.000Z');
  assert.equal(coverage.calculate({ pieces: [ready('one', 'short')], now: NOW }).shortform.nextNeededAt, null);
});

test('Final Check does not count as ready and paused Buffer days cannot be promised', function () {
  const fridayOnly = DAILY.map(function (day) { return Object.assign({}, day, { paused: day.day !== 'fri' }); });
  const pieces = [{ id: 'unapproved', contentType: 'short', hasVideo: true, stage: 'final_check' }];
  const result = coverage.calculate({ pieces: pieces, now: NOW, postingSchedule: fridayOnly }).shortform;
  assert.equal(result.readyCount, 0);
  assert.equal(result.coveredSlots, 0);
  assert.equal(new Date(result.timeline[0].at).toISOString(), '2026-10-15T18:55:00.000Z');
  assert.equal(new Date(result.timeline[1].at).toISOString(), '2026-10-22T18:55:00.000Z');
});

test('15-day map starts today in Bangkok and marks every slot separately', function () {
  const twiceDaily = DAILY.map(function (day) { return Object.assign({}, day, { times: ['12:00', '14:00'] }); });
  const now = Date.parse('2026-10-15T01:00:00Z'); // 08:00 on 15 October in Bangkok
  const pieces = [
    { id: 'scheduled', contentType: 'short', stage: 'scheduled', scheduledAt: '2026-10-15T05:00:00Z' },
    ready('next', 'short')
  ];
  const result = coverage.calculate({ pieces: pieces, now: now, postingSchedule: twiceDaily });
  assert.equal(result.days.length, 15);
  assert.equal(new Date(result.days[0].at).toISOString(), '2026-10-14T17:00:00.000Z');
  assert.equal(new Date(result.days[14].at).toISOString(), '2026-10-28T17:00:00.000Z');
  assert.deepEqual(result.days[0].shortform.map(function (slot) { return slot.state; }), ['scheduled', 'queued']);
  assert.deepEqual(result.days[1].shortform.map(function (slot) { return slot.state; }), ['open', 'open']);
  assert.equal(result.days[0].today, true);
  assert.equal(result.days[1].today, false);
});

test('today shows posts already published without using them to cover future slots', function () {
  const now = Date.parse('2026-10-15T23:00:00Z'); // 06:00 Friday in Bangkok
  const pieces = [
    { id: 'live-short', contentType: 'short', stage: 'live', postedAt: '2026-10-15T18:56:47Z', scheduledAt: '2026-10-15T18:55:00Z' },
    { id: 'yesterday', contentType: 'longform', stage: 'live', postedAt: '2026-10-15T10:00:00Z' },
    ready('next-short', 'short')
  ];
  const noonSchedule = DAILY.map(function (day) { return Object.assign({}, day, { times: ['12:00'] }); });
  const result = coverage.calculate({ pieces: pieces, now: now, postingSchedule: noonSchedule });
  assert.deepEqual(result.days[0].publishedShortform.map(function (slot) { return slot.state; }), ['published']);
  assert.equal(result.days[0].publishedShortform[0].at, Date.parse(pieces[0].postedAt));
  assert.deepEqual(result.days[0].publishedLongform, []);
  assert.equal(result.days[0].shortform[0].state, 'queued');
  assert.equal(result.shortform.readyCount, 1);
  assert.equal(result.shortform.coveredSlots, 1);
});
