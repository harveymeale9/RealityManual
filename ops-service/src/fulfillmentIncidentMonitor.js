'use strict';

const crypto = require('crypto');

function dueIncidents(reportDb, now = Date.now()) {
  // The report mirror intentionally contains no customer address or email.
  // Pick up recent paid failures even if the Worker has not sent an owner alert.
  const since = new Date(now - 24 * 60 * 60 * 1000).toISOString();
  const rows = reportDb.prepare(`SELECT id,country,order_status,bookvault_order_id,
      fulfillment_attempts,payment_received_at,fulfillment_next_attempt_at
    FROM orders WHERE payment_received_at >= ? AND stripe_payment_status = 'succeeded'
      AND order_status = 'FULFILLMENT_RETRY' AND fulfillment_attempts > 0
    ORDER BY payment_received_at DESC LIMIT 100`).all(since);
  return rows.map(function (row) {
    return {
      id: crypto.createHash('sha256').update('fulfillment-incident:' + row.id).digest('hex').slice(0, 32),
      orderId: row.id, country: row.country || 'unknown',
      paidAt: row.payment_received_at, attempts: row.fulfillment_attempts,
      hasPrintReference: !!row.bookvault_order_id,
      nextAttemptAt: row.fulfillment_next_attempt_at
    };
  });
}

function setup(options) {
  const getReportDb = options.getReportDb;
  const enqueue = options.enqueue;
  const intervalMs = options.intervalMs || 30000;
  let busy = false;
  async function check() {
    if (busy) return 0;
    busy = true;
    try {
      let count = 0;
      for (const incident of dueIncidents(getReportDb())) {
        if (await enqueue(incident)) count++;
      }
      return count;
    } finally { busy = false; }
  }
  const timer = options.autoStart === false ? null : setInterval(function () {
    check().catch(function (error) { console.error('Fulfillment incident monitor failed:', error.message); });
  }, intervalMs);
  if (timer?.unref) timer.unref();
  return { check, close: function () { if (timer) clearInterval(timer); } };
}

module.exports = { dueIncidents, setup };
