'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const monitor = require('../src/checkoutIncidentMonitor');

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
  db.prepare('INSERT INTO orders VALUES(?,?)').run('paid-id', 'BOOKVAULT_ACCEPTED');
  const incidents = monitor.dueIncidents(db, Date.parse('2026-12-01T14:50:00.000Z'));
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
    'event', 'session-a', null, 'DE', 'shipping_quote_failed', 'checkout_form_error', 1, new Date().toISOString());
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
