'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const monitor = require('../src/fulfillmentIncidentMonitor');

test('queues only recent paid retries once, without customer PII', async function () {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE orders(id TEXT,country TEXT,order_status TEXT,bookvault_order_id TEXT,
    fulfillment_attempts INTEGER,payment_received_at TEXT,fulfillment_next_attempt_at TEXT,
    stripe_payment_status TEXT,email TEXT,postal_code TEXT);`);
  const insert = db.prepare('INSERT INTO orders VALUES(?,?,?,?,?,?,?,?,?,?)');
  const paidAt = new Date().toISOString();
  insert.run('paid-retry', 'NL', 'FULFILLMENT_RETRY', null, 2, paidAt, paidAt, 'succeeded', 'private@example.test', '1234 AB');
  insert.run('accepted', 'NL', 'BOOKVAULT_ACCEPTED', '123', 1, paidAt, null, 'succeeded', 'private@example.test', '1234 AB');
  insert.run('unpaid', 'NL', 'FULFILLMENT_RETRY', null, 2, paidAt, paidAt, 'failed', 'private@example.test', '1234 AB');
  const found = monitor.dueIncidents(db);
  assert.equal(found.length, 1);
  assert.equal(found[0].orderId, 'paid-retry');
  assert.equal(JSON.stringify(found).includes('private@example.test'), false);
  assert.equal(JSON.stringify(found).includes('1234 AB'), false);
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
