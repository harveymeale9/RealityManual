'use strict';

const crypto = require('crypto');

const BLOCKERS = [
  'shipping_quote_failed', 'shipping_quote_missing', 'checkout_server_error',
  'payment_config_error', 'payment_uncertain'
];
// Let short-lived checkout/network failures recover before asking the agent
// to investigate. The successful checkout in the same session can arrive
// several minutes after the first Stripe confirmation warning.
const RECOVERY_WINDOW_MS = 8 * 60000;

function isBlocker(code) {
  return BLOCKERS.some(function (prefix) { return code === prefix || code.startsWith(prefix + ':'); });
}

function dueIncidents(reportDb, now = Date.now()) {
  const since = new Date(now - 30 * 60000).toISOString();
  const readyBefore = new Date(now - RECOVERY_WINDOW_MS).toISOString();
  const rows = reportDb.prepare(`SELECT id,session_id,order_id,country,classification_reason AS code,created_at
    FROM analytics_events WHERE verified_human=1 AND event_name='checkout_form_error'
      AND created_at>=? AND created_at<=? ORDER BY created_at,id`).all(since, readyBefore);
  const groups = new Map();
  for (const row of rows) {
    if (!row.session_id || !isBlocker(row.code || '')) continue;
    const recovered = reportDb.prepare(`SELECT 1 FROM analytics_events
      WHERE session_id=? AND created_at>? AND (
        event_name='order_complete' OR
        (event_name='checkout_quote_state' AND classification_reason='applied' AND ?=1) OR
        (event_name='payment_submitted' AND ?=1)
      ) LIMIT 1`).get(row.session_id, row.created_at,
      Number(row.code.startsWith('shipping_quote')), Number(row.code.startsWith('payment_config_error')));
    if (recovered) continue;
    // A completed order supersedes a browser-side payment timeout. The
    // payment is not retried, and no owner/agent alert is needed for it.
    if (row.code.startsWith('payment_uncertain') && row.order_id) {
      const order = reportDb.prepare('SELECT order_status FROM orders WHERE id=?').get(row.order_id);
      if (['PAYMENT_RECEIVED', 'FULFILLMENT_RETRY', 'BOOKVAULT_ACCEPTED', 'SHIPPED'].includes(order?.order_status)) continue;
    }
    const hour = row.created_at.slice(0, 13);
    const key = row.session_id + ':' + hour;
    if (!groups.has(key)) groups.set(key, {
      id: crypto.createHash('sha256').update('checkout-incident:' + key).digest('hex').slice(0, 32),
      firstEventId: row.id, country: row.country || 'unknown', codes: new Set(),
      at: row.created_at
    });
    groups.get(key).codes.add(row.code);
  }
  return [...groups.values()].map(function (item) { return { ...item, codes: [...item.codes] }; });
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
        const accepted = await enqueue(incident);
        if (accepted) count++;
      }
      return count;
    } finally { busy = false; }
  }
  const timer = options.autoStart === false ? null : setInterval(function () {
    check().catch(function (error) { console.error('Checkout incident monitor failed:', error.message); });
  }, intervalMs);
  if (timer?.unref) timer.unref();
  return { check, close: function () { if (timer) clearInterval(timer); } };
}

module.exports = { dueIncidents, setup };
