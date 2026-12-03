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
  )`);
  adminDb.prepare(`INSERT OR IGNORE INTO order_issue_groups
    (id, title, order_prefix, status, updated_at) VALUES (?, ?, ?, 'open', ?)`).run(
    'eu-customs-2026-12', 'EU customs dispatch hold', 'fb9e95a6', new Date().toISOString()
  );
  const manual = adminDb.prepare(`SELECT id, title, order_prefix FROM order_issue_groups
    WHERE status = 'open' ORDER BY updated_at DESC`);
  const update = adminDb.prepare(`UPDATE order_issue_groups SET status = ?, updated_at = ? WHERE id = ?`);

  function list(reportDb, excludedIds) {
    const excluded = new Set(excludedIds || []);
    const groups = manual.all().map(function (row) {
      return { id: row.id, title: row.title, order_prefix: row.order_prefix, source: 'supplier' };
    });
    const retries = reportDb.prepare(`SELECT id FROM orders WHERE order_status = 'FULFILLMENT_RETRY'
      AND stripe_payment_status IN ('succeeded', 'paid') ORDER BY created_at DESC`).all();
    retries.forEach(function (row) {
      if (excluded.has(row.id) || groups.some(function (group) { return row.id.startsWith(group.order_prefix); })) return;
      groups.push({ id: 'fulfillment-' + row.id, title: 'Paid order needs fulfillment attention',
        order_prefix: row.id.slice(0, 8), source: 'storefront' });
    });
    return groups;
  }

  function setStatus(id, status) {
    if (!['open', 'resolved'].includes(status)) return false;
    return update.run(status, new Date().toISOString(), id).changes === 1;
  }

  return { list: list, setStatus: setStatus };
}

module.exports = { setup: setup };
