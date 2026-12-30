'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const service = require('../src/backgroundMonitorService');

function request() {
  return {
    kind: 'github_release_asset', title: 'Wait for manuscript PDF', agent: 'codex',
    continuationPrompt: 'Download the PDF and continue the reader conversion.',
    config: { owner: 'harveymeale9', repo: 'RealityManual', tag: 'source', asset: 'interior.pdf' },
    intervalSeconds: 15, minWeeklyRemaining: 15
  };
}

test('monitor wakes the agent exactly once when an asset becomes ready', async function () {
  const db = new Database(':memory:');
  let ready = false;
  const queued = [];
  const monitor = service.setup(db, {
    autoStart: false,
    fetch: async function () { return { ok: true, json: async function () { return { assets: ready ? [{ id: 7, name: 'interior.pdf', state: 'uploaded', size: 99, browser_download_url: 'https://example.test/file' }] : [] }; } }; },
    getUsage: async function () { return { providers: [{ provider: 'codex', available: true, limits: [{ kind: 'weekly', remainingPercentage: 62 }] }] }; },
    enqueueContinuation: async function (item) { queued.push(item); return 'message-1'; }
  });
  const row = monitor.register(request());
  assert.equal((await monitor.checkRow(row)).status, 'watching');
  ready = true;
  assert.equal((await monitor.checkRow(db.prepare('SELECT * FROM background_monitors WHERE id=?').get(row.id))).status, 'triggered');
  assert.equal(queued.length, 1);
  assert.match(queued[0].prompt, /reader conversion/);
  assert.match(queued[0].messageId, /^[a-f0-9]{32}$/);
  assert.equal(db.prepare('SELECT status FROM background_monitors WHERE id=?').get(row.id).status, 'triggered');
  monitor.close(); db.close();
});

test('ready monitor pauses below its weekly credit floor and resumes later', async function () {
  const db = new Database(':memory:');
  let remaining = 8;
  const queued = [];
  const monitor = service.setup(db, {
    autoStart: false,
    fetch: async function () { return { ok: true, json: async function () { return { assets: [{ id: 8, name: 'interior.pdf', state: 'uploaded', size: 99, browser_download_url: 'https://example.test/file' }] }; } }; },
    getUsage: async function () { return { providers: [{ provider: 'codex', available: true, limits: [{ kind: 'weekly', remainingPercentage: remaining }] }] }; },
    enqueueContinuation: async function (item) { queued.push(item); return 'message-2'; }
  });
  const row = monitor.register(request());
  assert.equal((await monitor.checkRow(row)).status, 'paused_credits');
  assert.equal(queued.length, 0);
  remaining = 35;
  assert.equal((await monitor.checkRow(db.prepare('SELECT * FROM background_monitors WHERE id=?').get(row.id))).status, 'triggered');
  assert.equal(queued.length, 1);
  monitor.close(); db.close();
});

test('private follow-up passes its visibility flag to the durable enqueue path', async function () {
  const db = new Database(':memory:');
  const queued = [];
  const monitor = service.setup(db, {
    autoStart: false,
    getUsage: async function () { return { providers: [] }; },
    enqueueContinuation: async function (item) { queued.push(item); return 'private-message'; }
  });
  const row = monitor.register({
    kind: 'time', title: 'Private customer follow-up',
    continuationPrompt: 'Check the existing order and supplier reply.',
    config: { at: '2020-01-01T00:00:00Z', private: true }
  });
  assert.equal((await monitor.checkRow(row)).status, 'triggered');
  assert.equal(queued.length, 1);
  assert.equal(queued[0].private, true);
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(server, /if \(item\.private\) stmts\.insertPrivateMonitor\.run\(id, transcript, stamp\)/);
  monitor.close(); db.close();
});

test('file monitor handles a null first observation and wakes after size stabilizes', async function () {
  const db = new Database(':memory:');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-file-monitor-'));
  const file = path.join(directory, 'finished.mp4');
  const queued = [];
  const monitor = service.setup(db, {
    autoStart: false,
    getUsage: async function () { return { providers: [] }; },
    enqueueContinuation: async function (item) { queued.push(item); return 'file-ready'; }
  });
  try {
    const row = monitor.register({
      kind: 'file', title: 'Wait for render', continuationPrompt: 'Check the render.',
      config: { path: '/data/finished.mp4', minimumBytes: 3 }
    });
    db.prepare('UPDATE background_monitors SET config_json=? WHERE id=?')
      .run(JSON.stringify({ path: file, minimumBytes: 3 }), row.id);
    fs.writeFileSync(file, 'finished');
    assert.equal((await monitor.checkRow(db.prepare('SELECT * FROM background_monitors WHERE id=?').get(row.id))).status, 'watching');
    let current = db.prepare('SELECT * FROM background_monitors WHERE id=?').get(row.id);
    assert.equal(current.last_error, null);
    assert.equal(JSON.parse(current.result_json).observedSize, 8);
    assert.equal((await monitor.checkRow(current)).status, 'triggered');
    assert.equal(queued.length, 1);
  } finally {
    monitor.close(); db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
