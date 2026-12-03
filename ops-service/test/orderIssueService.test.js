'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const orderIssueService = require('../src/orderIssueService');

test('counts one supplier hold plus active paid retries and clears recovered orders', function () {
  const admin = new Database(':memory:');
  const report = new Database(':memory:');
  report.exec(`CREATE TABLE orders (
    id TEXT PRIMARY KEY, order_status TEXT, stripe_payment_status TEXT, created_at TEXT
  )`);
  const add = report.prepare('INSERT INTO orders VALUES (?, ?, ?, ?)');
  add.run('c21c714d-1', 'FULFILLMENT_RETRY', 'succeeded', '2026-12-03T09:00:00Z');
  add.run('failed-unpaid', 'FULFILLMENT_RETRY', 'failed', '2026-12-03T09:00:00Z');
  const issues = orderIssueService.setup(admin);
  const active = issues.list(report, []);
  assert.equal(active.length, 2);
  assert.equal(issues.unseenCount(active), 2);
  assert.equal(issues.acknowledge(active.map(function (issue) { return issue.id; }), active), 0);
  assert.equal(orderIssueService.setup(admin).unseenCount(active), 0);
  assert.equal(issues.acknowledge(['not-an-active-issue'], active), 0);
  assert.equal(orderIssueService.setup(admin).list(report, []).length, 2);
  assert.equal(issues.list(report, ['c21c714d-1']).length, 1);
  report.prepare("UPDATE orders SET order_status = 'BOOKVAULT_ACCEPTED' WHERE id = ?").run('c21c714d-1');
  assert.equal(issues.list(report, []).length, 1);
  assert.equal(issues.setStatus('eu-customs-2026-12', 'resolved'), true);
  assert.equal(issues.list(report, []).length, 0);
  assert.equal(issues.setStatus('eu-customs-2026-12', 'open'), true);
  assert.equal(issues.list(report, []).length, 1);
  assert.equal(issues.unseenCount(issues.list(report, [])), 1, 'reopened hold is a new notification');
  admin.close();
  report.close();
});
