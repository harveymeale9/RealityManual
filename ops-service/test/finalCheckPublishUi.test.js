'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('Production treats a pending merged 4K master as waiting, not a failed final build', function () {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const start = source.indexOf('function isWaitingForMerged4kMaster(');
  const end = source.indexOf('function productionProgressHtml(', start);
  assert.ok(start >= 0 && end > start);
  const isWaiting = vm.runInNewContext(source.slice(start, end) + '\nisWaitingForMerged4kMaster');
  assert.equal(isWaiting({ finalBuildStatus: 'waiting_4k' }), true);
  assert.equal(isWaiting({ finalBuildStatus: 'error', finalBuildError: 'The merged 4K master is still building. Keep this card in Production.' }), true);
  assert.equal(isWaiting({ finalBuildStatus: 'error', finalBuildError: 'Encoder crashed' }), false);
  assert.match(page, /app\.js\?v=\d{8}-[a-z0-9-]+/);
});

test('Final video build UI describes automatic recovery instead of sending Harvey back to retry', function () {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.match(source, /Automatically recovering final video…/);
  assert.match(source, /Automatic recovery could not complete this build/);
  assert.doesNotMatch(source, /Open Content Production to retry\./);
  assert.doesNotMatch(source, /try Send to final check again/);
});

test('Final Check exposes one publishing-queue action and no visibility selector', function () {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.doesNotMatch(source, /fc-yt-privacy|YouTube visibility/);
  assert.match(source, /Send to Publishing Queue/);
  assert.doesNotMatch(source, /privacyStatus:\s*privacyStatus/);
});

test('Final Check waits for a deliberate Play click before fetching the 720p review', function () {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const card = source.slice(source.indexOf('function finalCheckCardHtml('), source.indexOf('// Platforms that have a real backend publish integration.'));
  assert.doesNotMatch(card, /src="\/api\/files\/videos\/.*-final/);
  assert.match(card, /preload="none"/);
  assert.doesNotMatch(card, /preload="auto"/);
  assert.match(source, /final-review-status/);
  assert.match(source, /final-review-stream/);
  assert.match(source, /v\.dataset\.reviewVersion = result\.version/);
  assert.match(server, /app\.get\('\/api\/videos\/:id\/final-review-stream'/);
  assert.match(server, /signedFinalReviewUrl\(id, reviewPath, version, review\.size\)/);
  assert.match(server, /id\.endsWith\(FINAL_REVIEW_SUFFIX\)[\s\S]{0,120}\? 'video\/mp4'/);
  assert.match(source, /v\.dataset\.reviewSrc = '\/api\/videos\//);
  assert.match(source, /reviewSrc = v\.dataset\.reviewSrc/);
  assert.match(source, /if \(v\.getAttribute\('src'\) !== reviewSrc \|\| v\.error\)/);
  assert.match(source, /Loading preview…/);
  assert.match(source, /Buffering preview…/);
  assert.match(source, /Preparing ' \+ reviewQualityLabel \+ ' review/);
  assert.match(source, /Preview did not start\. Tap Play to try again\./);
});

test('Production thumbnail cleanup checkbox persists a request without changing video captions', function () {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const store = fs.readFileSync(path.join(__dirname, '..', 'public', 'lib', 'store.js'), 'utf8');
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(source, /Remove yellow captions from this thumbnail/);
  assert.match(source, /Flags this frame for cleanup\. The video itself is unchanged\./);
  assert.match(source, /captionCleanupCheckbox\.checked = !!p\.thumbnailCaptionRemovalRequested/);
  assert.match(source, /p\.thumbnailCaptionRemovalRequested = captionCleanupCheckbox\.checked/);
  assert.match(source, /Store\.put\('pieces', p\)/);
  assert.match(source, /thumbnail_caption_cleanup_requested/);
  assert.match(store, /id:\s*'thumbnail_caption_cleanup_requested',\s*label:\s*'Caption cleanup requested'/);
  assert.match(page, /app\.js\?v=[0-9]{8}-[a-z0-9-]+/);
  assert.match(page, /style\.css\?v=[0-9]{8}-[a-z0-9-]+/);
});

test('Production, Final Check and the edit form ask for one publishing title', function () {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const card = source.slice(source.indexOf('function finalCheckCardHtml('), source.indexOf('// Platforms that have a real backend publish integration.'));
  assert.match(card, /data-index="0"/);
  assert.doesNotMatch(card, /titleSlotCount|Title option/);
  assert.match(source, /var titleInputs = \[0\]\.map/);
  assert.doesNotMatch(source, /fieldYtTitle2|fieldYtTitle3|titleSlotCount/);
  assert.match(page, /<label>Publishing title<\/label>/);
  assert.doesNotMatch(page, /fieldYtTitle2|fieldYtTitle3|YouTube can rotate/);
});

test('Kanban refresh retains in-progress Final Check and Publishing Queue players with bound controls', function () {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.match(source, /board\.querySelectorAll\('\.final-check-card\[data-id\], \.publishing-queue-group \.card\[data-id\]'\)/);
  assert.match(source, /activeBoardPlayers\.push\(\{ id: card\.dataset\.id, queue: card\.classList\.contains\('card'\), wrap: wrap, controls: controls \}\)/);
  assert.match(source, /var selector = saved\.queue \? '\.publishing-queue-group \.card\[data-id\]' : '\.final-check-card\[data-id\]'/);
  assert.match(source, /newWrap\.replaceWith\(saved\.wrap\)/);
  assert.match(source, /newControls\.replaceWith\(saved\.controls\)/);
  assert.match(source, /if \(wrap\.dataset\.playerBound === 'true'\) return/);
});

test('Publishing Queue is natural inventory with no configurable reserve targets', function () {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const store = fs.readFileSync(path.join(__dirname, '..', 'public', 'lib', 'store.js'), 'utf8');
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.doesNotMatch(source, /id="publishingQueueShortTarget"/);
  assert.doesNotMatch(source, /id="publishingQueueLongformTarget"/);
  assert.doesNotMatch(store, /publishingQueueShortTarget:/);
  assert.doesNotMatch(store, /publishingQueueLongformTarget:/);
  assert.match(store, /id:\s*'publishing_queue',\s*label:\s*'Publishing Queue'/);
  assert.match(server, /piece\.stage\s*=\s*'publishing_queue'/);
  assert.match(server, /piece\.queuedPublishDestinations\s*=\s*destinations/);
  assert.doesNotMatch(server, /function publishingQueueTargets\(\)/);
  assert.match(server, /publishingQueue\.readyQueues\(queued, pieces\)/);
  assert.match(server, /publishingQueue\.preparationDue\(candidateDueAt, now\)/);
  assert.match(server, /runPlatformPublishBatch\(candidate\.id, candidate\.queuedPublishDestinations, \{ dueAt: dueAt \}\)/);
  assert.match(server, /schedulePublishingQueueDrain\(\)/);
});

test('partial releases remain visible with a destination-specific retry notice', function () {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(source, /Other platforms are not reposted/);
  assert.match(source, /publishRetryDestinations/);
  assert.match(server, /retryFailedPlatforms\(\)/);
  assert.match(server, /runPlatformPublishBatch\(piece\.id, failed, \{ retryFailed: true \}\)/);
  assert.match(server, /notification_kind IN \('mail_alert','publish_alert'\)/);
});

test('publishing recovery retries quietly and emails only after repeated failures', function () {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const retrySection = server.slice(server.indexOf('function notifyPublishRetry('), server.indexOf('const youtubeDescriptionsInFlight'));
  assert.match(retrySection, /publishRetryAttempts\) \|\| 0\) < 5/);
  assert.match(retrySection, /mailbox\.sendAutomated/);
  assert.doesNotMatch(retrySection, /INSERT INTO voice_messages|Publishing recovered/);
  assert.match(server, /piece\.publishBatchDestinations = destinations/);
  assert.match(server, /piece\.stage = publishBatchState\.completedStage\(piece, piece\.publishBatchPlatforms\) \|\| 'scheduled'/);
  assert.match(server, /Facebook accepted the upload but has not confirmed publication yet/);
});

test('Kanban presents the durable uploaded stage to users as Filmed', function () {
  const store = fs.readFileSync(path.join(__dirname, '..', 'public', 'lib', 'store.js'), 'utf8');
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

  assert.match(store, /id:\s*'uploaded',\s*label:\s*'Filmed'/);
  assert.doesNotMatch(store, /id:\s*'uploaded',\s*label:\s*'Uploaded'/);
  assert.match(page, /store\.js\?v=[0-9]{8}-[a-z0-9-]+/);
  assert.match(page, /app\.js\?v=[0-9]{8}-[a-z0-9-]+/);
});
