'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildDatabase, setup } = require('../src/storefrontRemoteSnapshot');
const reporting = require('../src/storefrontReporting');

function snapshot() {
  return {
    generated_at: new Date().toISOString(),
    tables: {
      orders: [{
        id: 'order-1', country: 'US', quantity: 1, book_price_cents: 6500,
        shipping_price_cents: 1810, total_price_cents: 8310, currency: 'usd',
        stripe_payment_status: 'succeeded', stripe_livemode: 1,
        order_status: 'PAYMENT_RECEIVED',
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      }],
      analytics_events: [], analytics_daily_events: [], analytics_daily_utm_sources: [],
      analytics_daily_utm_landings: [], error_logs: [],
    },
  };
}

test('PII-free in-memory Worker snapshot supports existing sales and website reports', () => {
  const data = snapshot();
  const db = buildDatabase(data);
  try {
    assert.equal(reporting.getSalesDashboard(db).periods.today.paid_orders, 1);
    assert.equal(reporting.getOrdersHealth(db).summary.awaiting_bookvault, 1);
    assert.equal(reporting.getWebsiteTraffic(db).last_7_days, 0);
    assert.equal(reporting.getWebsiteAnalyticsSummary(db).today.page_views, 0);
    const orderTime = Date.parse(data.tables.orders[0].created_at);
    assert.equal(reporting.getPeriodReport(db,
      new Date(orderTime - 86400000).toISOString(), new Date(orderTime + 86400000).toISOString()).sales.paid_orders, 1);
    assert.equal(db.prepare('PRAGMA database_list').all()[0].file, '');
  } finally { db.close(); }
});

test('website analytics exposes only safe mobile quote-state categories', () => {
  const data = snapshot();
  data.tables.analytics_events.push({ id: 'quote-1', session_id: 'synthetic-browser',
    event_name: 'checkout_quote_state', page: '/checkout.html', country: 'AU',
    verified_human: 1, classification_reason: 'stale_retry', created_at: new Date().toISOString() });
  const db = buildDatabase(data);
  try {
    const states = reporting.getWebsiteAnalyticsSummary(db).checkout_quote_states_24h;
    assert.equal(states.length, 1);
    assert.deepEqual(states[0], { state: 'stale_retry', country: 'AU', count: 1, shoppers: 1 });
  } finally { db.close(); }
});

test('additive Worker report fields are ignored without disabling sales reports', () => {
  const data = snapshot();
  data.tables.analytics_events.push({ id: 'event-1', session_id: 'synthetic-browser',
    event_name: 'checkout_error', page: '/checkout.html', order_id: 'order-1',
    future_field: 'never import me', created_at: new Date().toISOString() });
  const db = buildDatabase(data);
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM orders').get().count, 1);
    assert.equal(db.prepare('SELECT order_id FROM analytics_events WHERE id=?').get('event-1').order_id, 'order-1');
    assert.equal(db.prepare('PRAGMA table_info(analytics_events)').all().some((column) => column.name === 'future_field'), false);
  } finally { db.close(); }
});

test('remote report source fails closed when its snapshot is unavailable or stale', async () => {
  let reportSchema;
  const source = setup({ url: 'https://example.test/report', accessToken: 'test-token', fetchImpl: async (_url, options) => {
    reportSchema = options.headers['x-rm-report-schema'];
    return Response.json(snapshot());
  } });
  assert.throws(() => source.getDb(), /unavailable or stale/);
  await source.refresh();
  assert.equal(reportSchema, '2');
  assert.equal(source.getDb().prepare('SELECT COUNT(*) AS n FROM orders').get().n, 1);
});
