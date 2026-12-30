'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const fs = require('node:fs');
const path = require('node:path');
const monitor = require('../src/checkoutIncidentMonitor');

test('checkout incident work stays off the owner conversation feed', function () {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(server, /stmts\.insertPrivateMonitor\.run\(incident\.id, prompt, stamp\)/);
  assert.match(server, /'private_monitor'\s*,\s*0\)/);
  assert.match(server, /notification_kind NOT IN \('superseded_mail_alert','mail_work','private_monitor'\)/);
  assert.match(server, /notification_kind === 'private_monitor'/);
  assert.match(server, /Record routine findings in the private work log, never in Project Manager chat/);
});

test('groups privacy-safe checkout blockers and ignores completed payment timeouts', function () {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE analytics_events(id TEXT,session_id TEXT,order_id TEXT,country TEXT,
    classification_reason TEXT,event_name TEXT,verified_human INTEGER,created_at TEXT);
    CREATE TABLE orders(id TEXT,order_status TEXT);`);
  const at = '2026-12-01T14:48:43.000Z';
  const add = db.prepare('INSERT INTO analytics_events VALUES(?,?,?,?,?,?,?,?)');
  add.run('one', 'session-a', null, 'DE', 'shipping_quote_missing', 'checkout_form_error', 1, at);
  add.run('two', 'session-a', null, 'DE', 'shipping_quote_failed', 'checkout_form_error', 1, at);
  add.run('three', 'session-b', 'paid-id', 'AU', 'payment_uncertain:confirm_timeout', 'checkout_form_error', 1, at);
  add.run('four', 'session-c', null, 'US', 'field_validation', 'checkout_form_error', 1, at);
  add.run('five', 'session-d', null, 'DE', 'shipping_quote_failed', 'checkout_form_error', 0, at);
  add.run('six', 'session-e', null, 'US', 'payment_config_error:stripe_setup', 'checkout_form_error', 1, at);
  add.run('seven', 'session-e', null, 'US', 'verified', 'payment_submitted', 1, '2026-12-01T14:53:00.000Z');
  add.run('eight', 'session-f', null, 'US', 'shipping_quote_failed:server', 'checkout_form_error', 1, at);
  add.run('nine', 'session-f', null, 'US', 'applied', 'checkout_quote_state', 1, '2026-12-01T14:54:00.000Z');
  add.run('ten', 'session-g', 'later-paid', 'US', 'payment_uncertain:confirm_timeout', 'checkout_form_error', 1, at);
  add.run('eleven', 'session-g', null, 'US', 'verified', 'order_complete', 1, '2026-12-01T14:55:00.000Z');
  add.run('twelve', 'session-h', null, 'US', 'payment_config_error:stripe_setup', 'checkout_form_error', 1, '2026-12-01T14:58:00.000Z');
  db.prepare('INSERT INTO orders VALUES(?,?)').run('paid-id', 'BOOKVAULT_ACCEPTED');
  const incidents = monitor.dueIncidents(db, Date.parse('2026-12-01T15:00:00.000Z'));
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].country, 'DE');
  assert.deepEqual(incidents[0].codes, ['shipping_quote_missing', 'shipping_quote_failed']);
  assert.equal(incidents[0].firstEventId, 'one');
  assert.equal(incidents[0].id.length, 32);
  db.close();
});

test('checkout incident monitor does not queue the same incident twice', async function () {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE analytics_events(id TEXT,session_id TEXT,order_id TEXT,country TEXT,
    classification_reason TEXT,event_name TEXT,verified_human INTEGER,created_at TEXT);
    CREATE TABLE orders(id TEXT,order_status TEXT);`);
  db.prepare('INSERT INTO analytics_events VALUES(?,?,?,?,?,?,?,?)').run(
    'event', 'session-a', null, 'DE', 'shipping_quote_failed', 'checkout_form_error', 1, new Date(Date.now() - 9 * 60000).toISOString());
  const seen = new Set();
  const service = monitor.setup({ getReportDb: () => db, autoStart: false, enqueue: async (item) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  } });
  assert.equal(await service.check(), 1);
  assert.equal(await service.check(), 0);
  db.close();
});
