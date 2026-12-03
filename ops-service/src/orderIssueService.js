'use strict';

// Supplier-side holds are tracked as one issue per incident, even when a
// number of paid orders are affected. Storefront fulfillment retries are
// derived from the live report and disappear when the order recovers.
function setup(adminDb) {
  adminDb.exec(`CREATE TABLE IF NOT EXISTS order_issue_groups (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    order_prefix TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('open', 'resolved')),
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS order_issue_views (
    issue_id TEXT PRIMARY KEY,
    issue_version TEXT NOT NULL,
    viewed_at TEXT NOT NULL
  )`);
  adminDb.prepare(`INSERT OR IGNORE INTO order_issue_groups
    (id, title, order_prefix, status, updated_at) VALUES (?, ?, ?, 'open', ?)`).run(
    'eu-customs-2026-12', 'EU customs dispatch hold', 'fb9e95a6', new Date().toISOString()
  );
  const manual = adminDb.prepare(`SELECT id, title, order_prefix, updated_at FROM order_issue_groups
    WHERE status = 'open' ORDER BY updated_at DESC`);
  const update = adminDb.prepare(`UPDATE order_issue_groups SET status = ?, updated_at = ? WHERE id = ?`);
  const viewed = adminDb.prepare('SELECT issue_version FROM order_issue_views WHERE issue_id = ?');
  const markViewed = adminDb.prepare(`INSERT INTO order_issue_views (issue_id, issue_version, viewed_at)
    VALUES (?, ?, ?) ON CONFLICT(issue_id) DO UPDATE SET
    issue_version = excluded.issue_version, viewed_at = excluded.viewed_at`);

  function list(reportDb, excludedIds) {
    const excluded = new Set(excludedIds || []);
    const groups = manual.all().map(function (row) {
      return { id: row.id, title: row.title, order_prefix: row.order_prefix,
        source: 'supplier', version: row.updated_at };
    });
    const retries = reportDb.prepare(`SELECT id FROM orders WHERE order_status = 'FULFILLMENT_RETRY'
      AND stripe_payment_status IN ('succeeded', 'paid') ORDER BY created_at DESC`).all();
    retries.forEach(function (row) {
      if (excluded.has(row.id) || groups.some(function (group) { return row.id.startsWith(group.order_prefix); })) return;
      groups.push({ id: 'fulfillment-' + row.id, title: 'Paid order needs fulfillment attention',
        order_prefix: row.id.slice(0, 8), source: 'storefront', version: row.id });
    });
    return groups;
  }

  function setStatus(id, status) {
    if (!['open', 'resolved'].includes(status)) return false;
    return update.run(status, new Date().toISOString(), id).changes === 1;
  }

  function unseenCount(issues) {
    return issues.filter(function (issue) {
      return viewed.get(issue.id)?.issue_version !== issue.version;
    }).length;
  }

  function acknowledge(ids, issues) {
    const requested = new Set(Array.isArray(ids) ? ids.filter(function (id) { return typeof id === 'string'; }) : []);
    const active = issues.filter(function (issue) { return requested.has(issue.id); });
    adminDb.transaction(function () {
      const at = new Date().toISOString();
      active.forEach(function (issue) { markViewed.run(issue.id, issue.version, at); });
    })();
    return unseenCount(issues);
  }

  return { list: list, setStatus: setStatus, unseenCount: unseenCount, acknowledge: acknowledge };
}

module.exports = { setup: setup };
