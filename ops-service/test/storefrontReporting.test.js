'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Database = require('better-sqlite3');
const reporting = require('../src/storefrontReporting');

test('Orders health keeps payment acceptance separate from BookVault status and 60-hour deadline', function () {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE orders (id TEXT, created_at TEXT, updated_at TEXT, payment_received_at TEXT,
    order_status TEXT, stripe_payment_status TEXT, total_price_cents INTEGER, currency TEXT, quantity INTEGER,
    bookvault_order_id TEXT, fulfillment_last_error TEXT, fulfillment_next_attempt_at TEXT,
    fulfillment_attempts INTEGER, fulfillment_alert_sent_at TEXT, fulfillment_deadline_alert_sent_at TEXT,
    confirmation_email_sent_at TEXT, shipping_email_sent_at TEXT, refund_email_sent_at TEXT)`);
  const add = db.prepare(`INSERT INTO orders VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const at = '2026-11-14T01:00:00.000Z';
  add.run('paid-draft', at, at, at, 'FULFILLMENT_RETRY', 'succeeded', 7823, 'usd', 1,
    '3074628', 'Existing BookVault order is not active (status: BatchPayment).', '2026-11-14T03:00:00.000Z',
    2, at, null, at, null, null);
  add.run('active', at, at, at, 'BOOKVAULT_ACCEPTED', 'succeeded', 7944, 'usd', 1,
    '3074646', null, null, 0, null, null, at, null, null);
  const result = reporting.getOrdersHealth(db, '2026-11-14T02:00:00.000Z', []);
  assert.equal(result.summary.paid_orders, 2);
  assert.equal(result.summary.awaiting_bookvault, 1);
  assert.equal(result.summary.in_production, 1);
  const draft = result.orders.find(function (order) { return order.id === 'paid-draft'; });
  assert.equal(draft.deadline_at, '2026-11-16T13:00:00.000Z');
  assert.match(draft.issue, /draft awaiting BookVault payment/);
  assert.equal(draft.receipt_email_sent, true);
  assert.equal(result.orders.find(function (order) { return order.id === 'active'; }).awaiting_bookvault, false);
  db.close();
});

test('saved sales exclusions decode IDs from records.getAll data rows', function () {
  const rows = [
    { data: JSON.stringify({ orderId: 'owner-order-1' }), updated_at: '2026-10-19T00:00:00.000Z' },
    { data: '{broken' },
    { data: JSON.stringify({ orderId: 'bad id' }) }
  ];
  assert.deepEqual(reporting.idsFromExclusionRows(rows), ['owner-order-1']);
  const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(serverSource, /idsFromExclusionRows\(stmts\.getAll\.all\('salesExclusions'\)\)/);
});

test('website analytics shows refunds and one count per funnel row', function () {
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(appSource, /order_refunded: 'Order refunded'/);
  assert.match(appSource, /last_30_days\.refunded_orders/);
  assert.match(appSource, /Refunds &amp; reasons/);
  assert.match(appSource, /View refunded orders and reasons in Sales Analytics/);
  assert.match(serverSource, /app\.put\('\/api\/reports\/refunds\/:id\/note', requireAuth/);
  assert.match(serverSource, /app\.put\('\/api\/reports\/sales-exclusions\/:id', requireAuth/);
  assert.match(serverSource, /app\.delete\('\/api\/reports\/sales-exclusions\/:id', requireAuth/);
  assert.match(appSource, /Exclude test order/);
  assert.match(appSource, /Restore to reporting/);
  assert.doesNotMatch(appSource, /f\.unique_sessions \+ ' visits'/);
});

test('website traffic chart combines compacted and live verified pageviews across two completed weeks', function () {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE analytics_daily_events(day TEXT,event_name TEXT,event_count INTEGER);
    CREATE TABLE analytics_events(created_at TEXT,event_name TEXT,verified_human INTEGER);
  `);
  const daily = db.prepare('INSERT INTO analytics_daily_events VALUES (?,?,?)');
  daily.run('2026-09-17', 'page_view', 500); // outside the 30-day line
  daily.run('2026-10-03', 'page_view', 99); // in the line, outside the 14-day bars
  daily.run('2026-10-05', 'page_view', 3);
  daily.run('2026-10-11', 'page_view', 4);
  daily.run('2026-10-12', 'page_view', 5);
  daily.run('2026-10-14', 'page_view', 2);
  daily.run('2026-10-16', 'checkout_view', 100); // wrong event
  const event = db.prepare('INSERT INTO analytics_events VALUES (?,?,?)');
  event.run('2026-10-17T09:00:00.000Z', 'page_view', 1);
  event.run('2026-10-17T10:00:00.000Z', 'page_view', 0); // excluded bot
  event.run('2026-10-18T09:00:00.000Z', 'page_view', 1); // partial today
  const result = reporting.getWebsiteTraffic(db, '2026-10-18T12:00:00.000Z');
  assert.equal(result.daily.length, 14);
  assert.equal(result.line_daily.length, 30);
  assert.equal(result.line_daily[0].day, '2026-09-18');
  assert.equal(result.line_daily.find((row) => row.day === '2026-10-03').page_views, 0);
  assert.equal(result.line_daily.find((row) => row.day === '2026-10-12').page_views, 0);
  assert.equal(result.line_daily.find((row) => row.day === '2026-10-14').page_views, 2);
  assert.equal(result.line_daily.find((row) => row.day === '2026-09-17'), undefined);
  assert.equal(result.daily[0].day, '2026-10-04');
  assert.equal(result.daily[13].day, '2026-10-17');
  assert.equal(result.daily.find((row) => row.day === '2026-10-04').page_views, 0);
  assert.equal(result.daily.find((row) => row.day === '2026-10-17').page_views, 1);
  assert.equal(result.previous_7_days, 0);
  assert.equal(result.last_7_days, 3);
  assert.equal(result.excluded_before, '2026-10-14');
  assert.equal(JSON.stringify(result).includes('2026-10-18'), false);
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(appSource, /website-traffic/);
  assert.match(appSource, /websiteTrafficHtml\(traffic\)/);
  assert.match(appSource, /class="website-line-path"/);
  assert.match(serverSource, /app\.get\('\/api\/reports\/website-traffic', requireAuth/);
  db.close();
});

test('website summary excludes all activity through October 13 without losing current visits', function () {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE analytics_daily_events(day TEXT,event_name TEXT,event_count INTEGER,verified_visits INTEGER);
    CREATE TABLE analytics_daily_utm_sources(day TEXT,utm_source TEXT,verified_visits INTEGER);
    CREATE TABLE analytics_daily_utm_landings(day TEXT,utm_source TEXT,utm_medium TEXT,utm_campaign TEXT,utm_content TEXT,verified_visits INTEGER);
    CREATE TABLE analytics_events(created_at TEXT,event_name TEXT,session_id TEXT,utm_source TEXT,verified_human INTEGER,utm_medium TEXT,utm_campaign TEXT,utm_content TEXT);
  `);
  const daily = db.prepare('INSERT INTO analytics_daily_events VALUES (?,?,?,?)');
  daily.run('2026-10-13', 'page_view', 50, 10);
  daily.run('2026-10-13', 'checkout_view', 2, 2);
  daily.run('2026-10-14', 'page_view', 3, 2);
  daily.run('2026-10-14', 'checkout_view', 1, 1);
  db.prepare('INSERT INTO analytics_daily_utm_sources VALUES (?,?,?)').run('2026-10-13', 'owner', 5);
  db.prepare('INSERT INTO analytics_daily_utm_sources VALUES (?,?,?)').run('2026-10-14', 'youtube', 2);
  const raw = db.prepare('INSERT INTO analytics_events(created_at,event_name,session_id,utm_source,verified_human) VALUES (?,?,?,?,?)');
  raw.run('2026-10-13T23:59:59.000Z', 'page_view', 'owner', 'owner', 1);
  raw.run('2026-10-19T09:00:00.000Z', 'page_view', 'viewer', 'youtube', 1);
  raw.run('2026-10-20T09:00:00.000Z', 'page_view', 'today', 'tiktok', 1);
  raw.run('2026-10-20T10:00:00.000Z', 'page_view', 'bot', '', 0);
  const result = reporting.getWebsiteAnalyticsSummary(db, '2026-10-20T12:00:00.000Z');
  assert.equal(result.excluded_before, '2026-10-14');
  assert.deepEqual(result.today, { page_views: 1, unique_visitors: 1 });
  assert.deepEqual(result.last_30_days, { page_views: 5, unique_visitors: 4 });
  assert.equal(result.funnel.find((row) => row.step === 'page_view').count, 5);
  assert.equal(result.funnel.find((row) => row.step === 'checkout_view').count, 1);
  assert.deepEqual(result.top_utm_sources, [
    { source: 'youtube', sessions: 3 }, { source: 'tiktok', sessions: 1 }
  ]);
  assert.equal(result.excluded_unverified_events, 1);
  assert.equal(result.referrals.total_sessions, 4);
  assert.equal(result.referrals.sources.find((row) => row.source === 'youtube').segments[0].legacy, true);
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.match(appSource, /fetch\('\/api\/reports\/website-summary'/);
  assert.match(appSource, /excludes activity through 13 October 2026/);
  db.close();
});

test('referral breakdown attributes verified arrivals to posts and keeps older source-only visits honest', function () {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE analytics_daily_events(day TEXT,event_name TEXT,event_count INTEGER,verified_visits INTEGER);
    CREATE TABLE analytics_daily_utm_sources(day TEXT,utm_source TEXT,verified_visits INTEGER);
    CREATE TABLE analytics_daily_utm_landings(day TEXT,utm_source TEXT,utm_medium TEXT,utm_campaign TEXT,utm_content TEXT,verified_visits INTEGER);
    CREATE TABLE analytics_events(created_at TEXT,event_name TEXT,session_id TEXT,utm_source TEXT,verified_human INTEGER,utm_medium TEXT,utm_campaign TEXT,utm_content TEXT);
  `);
  db.prepare('INSERT INTO analytics_daily_utm_sources VALUES (?,?,?)').run('2026-10-22', 'youtube', 4);
  db.prepare('INSERT INTO analytics_daily_utm_landings VALUES (?,?,?,?,?,?)').run('2026-10-24', 'youtube', 'video', 'longform', '230', 3);
  db.prepare('INSERT INTO analytics_daily_utm_landings VALUES (?,?,?,?,?,?)').run('2026-10-24', 'youtube', 'profile', '', 'profile', 1);
  const insert = db.prepare('INSERT INTO analytics_events VALUES (?,?,?,?,?,?,?,?)');
  insert.run('2026-10-25T09:00:00.000Z', 'utm_landing', 'returning', 'youtube', 1, 'video', 'longform', '230');
  insert.run('2026-10-25T09:01:00.000Z', 'utm_landing', 'returning', 'facebook', 1, 'video', 'short', '201');
  insert.run('2026-10-25T09:02:00.000Z', 'utm_landing', 'bot', 'facebook', 0, 'video', 'short', '201');
  insert.run('2026-10-25T09:03:00.000Z', 'page_view', 'returning', 'youtube', 1, '', '', '');
  const result = reporting.getWebsiteAnalyticsSummary(db, '2026-10-25T12:00:00.000Z').referrals;
  assert.equal(result.total_sessions, 10);
  assert.equal(result.detailed_since, '2026-10-24');
  assert.deepEqual(result.sources.map((row) => [row.source, row.sessions]), [['youtube', 9], ['facebook', 1]]);
  assert.deepEqual(result.sources[0].segments.map((row) => [row.content, row.sessions, row.legacy]), [
    ['230', 4, false], ['', 4, true], ['profile', 1, false]
  ]);
  db.close();
});

test('both analytics views show the nested source-and-video referral chart', function () {
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(app, /function referralBreakdownHtml\(referrals, youtubeClickthrough\)/);
  assert.match(app, /referralBreakdownHtml\(data\.referrals, youtubeClickthrough\)/);
  assert.match(app, /referralBreakdownHtml\(website\.referrals, youtubeClickthrough\)/);
  assert.match(app, /conic-gradient\(/);
  assert.match(app, /segment\.piece_title/);
  assert.match(page, /style\.css\?v=[^"\s]+/);
});

test('hourly sales timing counts book units without multiplying order profit', function () {
  const store = new Database(':memory:');
  const ops = new Database(':memory:');
  store.exec(`CREATE TABLE orders (id TEXT, order_status TEXT, stripe_payment_status TEXT,
    quantity INTEGER, country TEXT, created_at TEXT, payment_received_at TEXT,
    total_price_cents INTEGER, bookvault_total_cost_usd_cents INTEGER)`);
  const add = store.prepare('INSERT INTO orders VALUES (?,?,?,?,?,?,?,?,?)');
  add.run('three', 'COMPLETE', 'succeeded', 3, 'US', '2026-11-20T10:10:00.000Z',
    '2026-11-20T10:10:00.000Z', 12000, 4000);
  add.run('one', 'COMPLETE', 'succeeded', 1, 'GB', '2026-11-20T10:20:00.000Z',
    '2026-11-20T10:20:00.000Z', 4000, 1000);
  add.run('refunded', 'REFUNDED', 'succeeded', 5, 'US', '2026-11-20T10:30:00.000Z',
    '2026-11-20T10:30:00.000Z', 20000, 5000);
  const report = reporting.getHourlySalesTiming(store, ops, [], '2026-11-20T11:00:00.000Z', [], 3);
  const hour = report.hourly.find(function (bin) { return bin.at === '2026-11-20T10:00:00.000Z'; });
  assert.equal(hour.orders, 2);
  assert.equal(hour.units, 4);
  assert.equal(hour.us_orders, 1);
  assert.equal(hour.us_units, 3);
  assert.equal(hour.gross_profit_cents, 11000);
  assert.equal(report.totals.orders, 2);
  assert.equal(report.totals.units, 4);
  assert.equal(report.totals.us_units, 3);
  store.close();
  ops.close();
});

test('sales timing chart shows hourly views, books sold, upload markers and all periods', function () {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const start = source.indexOf('  function salesTimingHtml(');
  const end = source.indexOf('  function renderSalesAnalytics()', start);
  assert.ok(start > 0 && end > start);
  const render = vm.runInNewContext(source.slice(start, end) + '\nsalesTimingHtml', {
    Date, Math, Number, Intl, escapeHtml: function (value) { return String(value); },
    salesMoney: function (cents) { return '$' + (Number(cents) / 100).toFixed(2); }
  });
  const html = render({ days: 3, totals: { measured_views: 35, orders: 7, us_orders: 2, units: 9, us_units: 4 }, hourly: [
    { at: '2026-11-19T15:00:00.000Z', views: null, orders: 0, units: 0, us_units: 0, view_coverage: 'missing', uploads: [{ title: 'A long film' }] },
    { at: '2026-11-19T16:00:00.000Z', views: 35, orders: 1, units: 3, us_units: 3, gross_profit_cents: 4500, profit_pending_orders: 0, view_coverage: 'complete', uploads: [] },
    { at: '2026-11-19T17:00:00.000Z', views: 20, orders: 2, units: 2, us_units: 1, gross_profit_cents: 2000, profit_pending_orders: 1, view_coverage: 'complete', uploads: [] },
    { at: '2026-11-20T17:00:00.000Z', views: 25, orders: 4, units: 4, us_units: 0, view_coverage: 'complete', uploads: [] }
  ] });
  assert.match(html, /data-sales-days="3"[^>]*aria-pressed="true"/);
  for (const days of [7, 14, 21, 30]) assert.match(html, new RegExp('data-sales-days="' + days + '"'));
  assert.match(html, /35 measured long-form views/);
  assert.match(html, /Long-form views per book sold <b>4<\/b>/);
  assert.match(html, /Average books sold per day <b>3\.0<\/b>/);
  assert.match(html, /Total books sold over period<\/span><strong>9<\/strong>/);
  assert.match(html, /Total profit over period<\/span><strong>\$65\.00<\/strong><small>1 cost pending<\/small>/);
  assert.match(html, /Average profit per day<\/span><strong>\$21\.67<\/strong>/);
  assert.doesNotMatch(html, /◆ Long-form published/);
  assert.match(html, /all books; not attributed/);
  assert.match(html, /4 books sold \(0 US\)/);
  assert.match(html, /New York/);
  assert.match(html, /class="sales-timing-release"/);
  assert.match(html, /aria-label="Long-form published: A long film"/);
  assert.match(html, /Published: A long film/);
  assert.match(html, /views-missing/);
  assert.match(html, /class="sales-timing-line"/);
  assert.match(html, /<polyline points="/);
  assert.match(html, /class="sales-timing-day day-base"/);
  assert.match(html, /class="sales-timing-day day-alt"/);
  assert.match(html, /class="sales-timing-grid"/);
  assert.match(html, /width:50\.00000%/);
  assert.match(html, /class="sales-timing-line"[^>]*width="100%"/);
  assert.match(html, /viewBox="0 0 60 231"/);
  const scaledHtml = render({ days: 3, totals: { measured_views: 3000, orders: 0, us_orders: 0 }, hourly: [
    { at: '2026-11-19T15:00:00.000Z', views: 100, orders: 0, view_coverage: 'complete', uploads: [] },
    { at: '2026-11-19T16:00:00.000Z', views: 2900, orders: 0, view_coverage: 'complete', uploads: [] }
  ] });
  assert.match(scaledHtml, /<polyline points="7\.5,216 22\.5,14"\/>/);
  assert.match(html, /3 books<\/strong><small>Est book profit \$45\.00/);
  assert.match(html, /2 books<\/strong><small>Est book profit \$20\.00 · 1 pending/);
  assert.match(html, /4 books<\/strong><small>Est book profit \$0\.00/);
  assert.match(html, /height:75%"><b>3<\/b>/);
  assert.match(html, /height:50%"><b>2<\/b>/);
  assert.match(html, /height:100%"><b>4<\/b>/);
  assert.doesNotMatch(html, /--us-share/);
  assert.doesNotMatch(html, /Blue line: observed hourly/);
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  assert.doesNotMatch(css, /\.sales-timing-hour\.views-partial \.sales-timing-views\s*\{/);
  const noUploadHtml = render({ days: 3, totals: { measured_views: 0, orders: 0, us_orders: 0 }, hourly: [
    { at: '2026-11-20T16:00:00.000Z', views: 0, orders: 0, us_orders: 0, view_coverage: 'complete', uploads: [] }
  ] });
  assert.match(noUploadHtml, /Average books sold per day <b>0\.0<\/b>/);
  assert.match(noUploadHtml, /Total profit over period<\/span><strong>\$0\.00<\/strong>/);
  assert.match(noUploadHtml, /Long-form views per book sold <b>—<\/b>/);
  assert.doesNotMatch(noUploadHtml, /class="sales-timing-release"/);
  const pendingOnlyHtml = render({ days: 3, totals: { measured_views: 0, orders: 1, us_orders: 0 }, hourly: [
    { at: '2026-11-20T16:00:00.000Z', views: 0, orders: 1, us_orders: 0, gross_profit_cents: 0, profit_pending_orders: 1, view_coverage: 'complete', uploads: [] }
  ] });
  assert.match(pendingOnlyHtml, /Total profit over period<\/span><strong>—<\/strong><small>1 cost pending<\/small>/);
  assert.match(pendingOnlyHtml, /Average profit per day<\/span><strong>—<\/strong>/);
  const denseHtml = render({ days: 30, totals: { measured_views: 0, orders: 0, us_orders: 0 }, hourly: [
    { at: '2026-11-19T17:00:00.000Z', views: 0, orders: 0, us_orders: 0, view_coverage: 'complete', uploads: [] }
  ] });
  assert.match(denseHtml, /class="sales-timing-grid dense very-dense"/);
  const shortGapHtml = render({ days: 3, totals: { measured_views: 30, orders: 0, us_orders: 0 }, hourly: [
    { at: '2026-11-13T12:00:00.000Z', views: 10, orders: 0, view_coverage: 'complete', uploads: [] },
    { at: '2026-11-13T13:00:00.000Z', views: null, orders: 0, view_coverage: 'missing', uploads: [] },
    { at: '2026-11-13T14:00:00.000Z', views: 20, orders: 0, view_coverage: 'complete', uploads: [] }
  ] });
  assert.match(shortGapHtml, /class="sales-timing-hour views-estimated"/);
  assert.match(shortGapHtml, /No poll; chart estimates ~10\/hour from the next 2-hour gain/);
  assert.match(shortGapHtml, /20 views measured across 2 hours; chart estimates ~10\/hour/);
  assert.match(shortGapHtml, /<polyline points="7\.5,\d+ 22\.5,\d+ 37\.5,\d+"\/>/);
  const partialGapHtml = render({ days: 3, totals: { measured_views: 30, orders: 0, us_orders: 0 }, hourly: [
    { at: '2026-11-22T04:00:00.000Z', views: 10, orders: 0, view_coverage: 'partial', uploads: [] },
    { at: '2026-11-22T05:00:00.000Z', views: null, orders: 0, view_coverage: 'missing', uploads: [] },
    { at: '2026-11-22T06:00:00.000Z', views: 20, orders: 0, view_coverage: 'partial', uploads: [] }
  ] });
  assert.match(partialGapHtml, /class="sales-timing-hour views-estimated"/);
  assert.doesNotMatch(partialGapHtml, /class="sales-timing-hour views-missing"/);
  assert.match(partialGapHtml, /No poll; chart interpolates ~15\/hour between neighboring readings/);
  assert.match(partialGapHtml, /<polyline points="7\.5,118 22\.5,66 37\.5,14"\/>/);
  const longGapHtml = render({ days: 3, totals: { measured_views: 30, orders: 0, us_orders: 0 }, hourly: [
    { at: '2026-11-13T10:00:00.000Z', views: 10, orders: 0, view_coverage: 'complete', uploads: [] },
    { at: '2026-11-13T11:00:00.000Z', views: null, orders: 0, view_coverage: 'missing', uploads: [] },
    { at: '2026-11-13T12:00:00.000Z', views: null, orders: 0, view_coverage: 'missing', uploads: [] },
    { at: '2026-11-13T13:00:00.000Z', views: null, orders: 0, view_coverage: 'missing', uploads: [] },
    { at: '2026-11-13T14:00:00.000Z', views: 20, orders: 0, view_coverage: 'complete', uploads: [] }
  ] });
  assert.doesNotMatch(longGapHtml, /views-estimated/);
  assert.match(source, /<section class="sales-block sales-timing-block"/);
  assert.match(source, /'\/api\/reports\/sales-timing\?days='/);
});

test('Sales Analytics omits the crossed-out summary panels but keeps detailed reports', function () {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const start = source.indexOf('  function renderSalesAnalytics()');
  const end = source.indexOf('  function websiteTrafficHtml(', start);
  const section = source.slice(start, end);
  assert.ok(start > 0 && end > start);
  for (const removed of ['sales-secondary-grid', 'sales-attribution-block', 'sales-payment-overview', 'salesRefundJump']) {
    assert.doesNotMatch(section, new RegExp(removed));
  }
  for (const kept of ['sales-timing-block', 'sales-books-grid', 'sales-metric-grid', 'sales-country-block', 'sales-orders', 'sales-refunds']) {
    assert.match(section, new RegExp(kept));
  }
});

test('email health card separates Resend outcomes from ops inbox connectivity', function () {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const start = source.indexOf('  function emailHealthHtml(');
  const end = source.indexOf('  function renderSalesAnalytics()', start);
  assert.ok(start > 0 && end > start);
  const render = vm.runInNewContext(source.slice(start, end) + '\nemailHealthHtml', { Date });
  const html = render({
    last_7_days: { sent: 8, delivered: 7, bounced: 1, failed: 0, suppressed: 0, complained: 0, delivery_rate: 87.5, bounce_rate: 12.5 },
    last_30_days: { sent: 20, delivered: 19, bounced: 1, failed: 0, complained: 0 }
  }, { configured: true, connected: true, lastSyncAt: new Date().toISOString() });
  assert.match(html, /Needs attention/);
  assert.match(html, /8 sent · 7 delivered · 1 bounced/);
  assert.match(html, /Bounce rate 12\.5%/);
  assert.match(html, /Ops inbox · Namecheap.*Connected/);
  assert.match(render(null, null), /Metrics unavailable/);
  assert.doesNotMatch(render(null, null), /0 bounced/);
});

test('Sales Analytics updates only on tab entry or explicit Refresh, never on a background timer', function () {
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.match(app, /if \(refresh\) refresh\.addEventListener\('click', renderSalesAnalytics\)/);
  assert.match(app, /use Refresh for the latest orders/);
  assert.doesNotMatch(app, /salesAnalyticsTimer|setTimeout\(function refreshSalesAnalytics/);
  assert.match(app, /request !== salesAnalyticsRequest/);
});

test('mobile website analytics exposes today and exact daily pageview counts', function () {
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  assert.match(app, /Today so far \(UTC\)/);
  assert.match(app, /data\.today\.page_views/);
  assert.match(app, /Last 14 full days · exact daily counts/);
  assert.match(css, /\.panel-main--website-analytics \.overview-row \{ display: grid/);
  assert.match(css, /\.website-traffic-chart \{ display: block; height: auto/);
  assert.match(css, /\.website-traffic-value \{ color: var\(--ink\); font-size: \.88rem/);
});

test('storefront report aggregates traffic, funnel, paid sales and refunds without returning PII', function () {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE analytics_events(session_id TEXT,event_name TEXT,utm_source TEXT,utm_campaign TEXT,created_at TEXT);
    CREATE TABLE orders(order_status TEXT,stripe_payment_status TEXT,quantity INTEGER,total_price_cents INTEGER,shipping_price_cents INTEGER DEFAULT 0,country TEXT,created_at TEXT,updated_at TEXT,bookvault_total_cost_usd_cents INTEGER);
  `);
  const event = db.prepare('INSERT INTO analytics_events VALUES (?,?,?,?,?)');
  event.run('a','page_view','tiktok','launch','2026-09-15T10:00:00.000Z');
  event.run('a','landing_page_view','tiktok','launch','2026-09-15T10:00:01.000Z');
  event.run('a','checkout_arrival_primary','tiktok','launch','2026-09-15T10:00:30.000Z');
  event.run('a','checkout_view','tiktok','launch','2026-09-15T10:01:00.000Z');
  event.run('a','order_complete','tiktok','launch','2026-09-15T10:02:00.000Z');
  event.run('b','page_view','','','2026-09-16T10:00:00.000Z');
  event.run('outside','page_view','other','','2026-09-22T00:00:00.000Z');
  const order = db.prepare('INSERT INTO orders (order_status,stripe_payment_status,quantity,total_price_cents,country,created_at,updated_at) VALUES (?,?,?,?,?,?,?)');
  order.run('COMPLETE','succeeded',2,14200,'GB','2026-09-15T10:02:00.000Z','2026-09-15T10:02:00.000Z');
  order.run('REFUNDED','succeeded',1,7100,'US','2026-09-15T11:00:00.000Z','2026-09-16T11:00:00.000Z');
  order.run('PAYMENT_PENDING','requires_payment_method',1,7100,'US','2026-09-16T11:00:00.000Z','2026-09-16T11:00:00.000Z');
  db.prepare('UPDATE orders SET bookvault_total_cost_usd_cents = ? WHERE order_status = ?').run(5000, 'COMPLETE');
  const report = reporting.getPeriodReport(db, '2026-09-15T00:00:00.000Z', '2026-09-22T00:00:00.000Z');
  assert.equal(report.website.page_views, 2);
  assert.equal(report.website.unique_visitors, 2);
  assert.equal(report.website.landing_to_checkout_percent, 100);
  assert.equal(report.website.checkout_to_order_percent, 100);
  assert.equal(report.website.funnel.find(function (row) { return row.step === 'checkout_arrival_primary'; }).count, 1);
  assert.deepEqual(report.website.top_sources, [{ source: 'tiktok', sessions: 1 }]);
  assert.equal(report.sales.paid_orders, 1);
  assert.equal(report.sales.units, 2);
  assert.equal(report.sales.revenue_cents, 14200);
  assert.equal(report.sales.gross_profit_cents, 9200);
  assert.equal(report.sales.refunded_orders, 1);
  assert.deepEqual(report.sales.countries, [{ country: 'GB', orders: 1, revenue_cents: 14200 }]);
  assert.equal(JSON.stringify(report).includes('customer@example.com'), false);
  db.close();
});

test('sales dashboard returns live periods, a filled daily series and privacy-safe order state', function () {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE orders(
      id TEXT, order_status TEXT, stripe_payment_status TEXT, quantity INTEGER,
      book_price_cents INTEGER DEFAULT 0, shipping_price_cents INTEGER DEFAULT 0,
      bookvault_production_cost_gbp_cents INTEGER, bookvault_shipping_cost_gbp_cents INTEGER,
      bookvault_total_cost_gbp_cents INTEGER, bookvault_total_cost_usd_cents INTEGER,
      total_price_cents INTEGER, currency TEXT, country TEXT, shipping_service_name TEXT,
      payment_failure_type TEXT, payment_failure_code TEXT, payment_decline_code TEXT, payment_failure_message TEXT,
      bookvault_order_id TEXT, confirmation_email_sent_at TEXT, shipping_email_sent_at TEXT,
      resend_contact_synced_at TEXT, created_at TEXT, updated_at TEXT,
      customer_name TEXT, email TEXT, street1 TEXT, fulfillment_last_error TEXT
    );
    CREATE TABLE error_logs(order_id TEXT, service TEXT, error_type TEXT, created_at TEXT);
  `);
  const order = db.prepare('INSERT INTO orders (id,order_status,stripe_payment_status,quantity,total_price_cents,currency,country,shipping_service_name,bookvault_order_id,confirmation_email_sent_at,shipping_email_sent_at,resend_contact_synced_at,created_at,updated_at,customer_name,email,street1,fulfillment_last_error) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  order.run('paid-1','BOOKVAULT_ACCEPTED','succeeded',2,14200,'usd','GB','Tracked','BV-1','2026-10-09T10:03:00.000Z',null,'2026-10-09T10:04:00.000Z','2026-10-09T10:00:00.000Z','2026-10-09T10:04:00.000Z','Private Person','private@example.com','Secret street',null);
  order.run('paid-2','SHIPPED','succeeded',1,7100,'usd','US','Standard','BV-2','2026-10-10T08:03:00.000Z','2026-10-10T09:00:00.000Z','2026-10-10T08:04:00.000Z','2026-10-10T08:00:00.000Z','2026-10-10T09:00:00.000Z','Private Person','private@example.com','Secret street',null);
  order.run('refund','REFUNDED','succeeded',1,7100,'usd','US','Standard',null,null,null,null,'2026-10-08T08:00:00.000Z','2026-10-10T09:30:00.000Z','Private Person','private@example.com','Secret street','Title inactive; insufficient funds; customs declaration required; private@example.com');
  order.run('pending','PAYMENT_PENDING','requires_payment_method',1,7100,'usd','US','Standard',null,null,null,null,'2026-10-10T09:00:00.000Z','2026-10-10T09:00:00.000Z','Private Person','private@example.com','Secret street',null);
  order.run('declined','FAILED','requires_payment_method',1,8327,'usd','US','Standard',null,null,null,null,'2026-10-10T08:30:00.000Z','2026-10-10T08:30:00.000Z','Private Person','private@example.com','Secret street',null);
  db.prepare('UPDATE orders SET payment_failure_type = ?, payment_failure_code = ?, payment_decline_code = ?, payment_failure_message = ? WHERE id = ?').run('card_error', 'card_declined', 'try_again_later', 'Your card was declined.', 'declined');
  db.prepare('UPDATE orders SET book_price_cents = ?, shipping_price_cents = ? WHERE id = ?').run(6500, 1200, 'paid-1');
  db.prepare('UPDATE orders SET bookvault_production_cost_gbp_cents = ?, bookvault_shipping_cost_gbp_cents = ?, bookvault_total_cost_gbp_cents = ?, bookvault_total_cost_usd_cents = ? WHERE id = ?').run(1977, 1750, 3727, 5000, 'paid-1');

  const dashboard = reporting.getSalesDashboard(db, '2026-10-10T12:00:00.000Z');
  assert.equal(dashboard.periods.today.paid_orders, 1);
  assert.equal(dashboard.periods.yesterday.units, 2);
  assert.deepEqual(dashboard.books_sold, { today: 1, yesterday: 2, last_7_days: 3, last_14_days: 3, last_30_days: 3, monthly_average: 3, month_count: 1 });
  assert.equal(dashboard.periods.last_7_days.paid_orders, 2);
  assert.equal(dashboard.periods.last_7_days.revenue_cents, 21300);
  assert.equal(dashboard.periods.last_7_days.book_revenue_cents, 20100);
  assert.equal(dashboard.periods.last_7_days.shipping_revenue_cents, 1200);
  assert.equal(dashboard.periods.last_7_days.book_revenue_cents + dashboard.periods.last_7_days.shipping_revenue_cents, dashboard.periods.last_7_days.revenue_cents);
  assert.equal(dashboard.periods.last_7_days.gross_profit_cents, 9200);
  assert.equal(dashboard.periods.last_7_days.profit_known_orders, 1);
  assert.equal(dashboard.periods.last_7_days.profit_pending_orders, 1);
  assert.equal(dashboard.periods.last_14_days.paid_orders, 2);
  assert.equal(dashboard.periods.last_14_days.revenue_cents, 21300);
  assert.equal(dashboard.daily.find((row) => row.day === '2026-10-09').gross_profit_cents, 9200);
  assert.equal(dashboard.daily.find((row) => row.day === '2026-10-10').profit_pending_orders, 1);
  assert.equal(dashboard.periods.today.refunded_orders, 1);
  assert.equal(dashboard.daily.length, 30);
  assert.deepEqual(dashboard.countries[0], { country: 'GB', orders: 1, units: 2, revenue_cents: 14200 });
  assert.equal(dashboard.recent_orders.length, 5);
  assert.equal(dashboard.recent_orders[0].id, 'pending');
  assert.equal(dashboard.recent_orders.find((item) => item.id === 'paid-2').shipping_email_sent, true);
  assert.deepEqual(dashboard.payment_overview, { paid: 2, issuer_declined: 1, payment_other_failed: 0, paid_awaiting_bookvault: 0 });
  assert.equal(dashboard.recent_orders.find((item) => item.id === 'declined').payment_decline_code, 'try_again_later');
  assert.equal(dashboard.recent_orders.find((item) => item.id === 'paid-1').book_subtotal_cents, 13000);
  assert.equal(dashboard.recent_orders.find((item) => item.id === 'paid-1').shipping_price_cents, 1200);
  assert.equal(dashboard.recent_orders.find((item) => item.id === 'paid-1').gross_profit_cents, 9200);
  assert.equal(dashboard.recent_orders.find((item) => item.id === 'paid-2').gross_profit_cents, null);
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.match(appSource, /Total charged · including shipping/);
  assert.match(appSource, /salesMoney\(totals\.shipping_revenue_cents\)/);
  assert.equal(dashboard.recent_refunds.length, 1);
  assert.equal(dashboard.recent_refunds[0].reason_source, 'unrecorded');
  assert.equal(dashboard.recent_refunds[0].fulfillment_context, 'BookVault: title inactive, insufficient BookVault funds, customs declaration missing');
  db.prepare('INSERT INTO error_logs VALUES (?,?,?,?)').run('refund','refund','fulfillment_exhausted_refunded','2026-10-10T09:30:00.000Z');
  assert.equal(reporting.getSalesDashboard(db, '2026-10-10T12:00:00.000Z').recent_refunds[0].reason_source, 'automatic');
  assert.equal(JSON.stringify(dashboard).includes('private@example.com'), false);
  assert.equal(JSON.stringify(dashboard).includes('Secret street'), false);
  for (let i = 0; i < 28; i++) {
    order.run('newer-' + i,'PAYMENT_PENDING','requires_payment_method',1,7100,'usd','US','Standard',null,null,null,null,
      '2026-10-10T11:' + String(i).padStart(2, '0') + ':00.000Z','2026-10-10T11:30:00.000Z','Private Person','private@example.com','Secret street',null);
  }
  const withOlderUnseen = reporting.getSalesDashboard(db, '2026-10-10T12:00:00.000Z', [], ['paid-1']);
  assert.equal(withOlderUnseen.recent_orders.some((item) => item.id === 'paid-1'), true,
    'every unread paid order must be visible before its alert can clear');
  order.run('older-paid','BOOKVAULT_ACCEPTED','succeeded',1,7100,'usd','US','Standard','BV-older',null,null,null,
    '2026-09-01T10:00:00.000Z','2026-09-01T10:00:00.000Z','Private Person','private@example.com','Secret street',null);
  assert.equal(reporting.getSalesDashboard(db, '2026-10-10T12:00:00.000Z').books_sold.monthly_average, 2);
  db.exec(`ALTER TABLE orders ADD COLUMN attribution_json TEXT;
    CREATE TABLE analytics_daily_utm_landings(day TEXT, utm_source TEXT, utm_medium TEXT,
      utm_campaign TEXT, utm_content TEXT, verified_visits INTEGER);`);
  db.prepare('UPDATE orders SET created_at=?,attribution_json=? WHERE id=?').run(
    '2026-11-12T12:00:00.000Z', JSON.stringify({
      first: { source: 'instagram', medium: 'bio', campaign: '', content: '', referrer_host: 'instagram.com' },
      last_tagged: { source: 'youtube', medium: 'video', campaign: 'longform', content: '235',
        captured_at: '2026-11-12T11:00:00.000Z' }
    }), 'paid-1');
  db.prepare('INSERT INTO analytics_daily_utm_landings VALUES (?,?,?,?,?,?)')
    .run('2026-11-12', 'youtube', 'video', 'longform', '235', 2);
  const attributed = reporting.getSalesDashboard(db, '2026-11-13T12:00:00.000Z');
  assert.equal(attributed.recent_orders.find((item) => item.id === 'paid-1').attribution.last_tagged.content, '235');
  assert.deepEqual(attributed.longform_conversion, {
    since: '2026-11-12', arrivals: 2, paid_orders: 1, rate_percent: 50
  });
  assert.equal(reporting.getSalesDashboard(db, '2026-11-13T12:00:00.000Z', ['paid-1'])
    .longform_conversion.paid_orders, 0);
  for (let i = 0; i < 13; i++) {
    order.run('country-' + i,'BOOKVAULT_ACCEPTED','succeeded',1,7100,'usd','X' + i,'Standard','BV-' + i,null,null,null,
      '2026-10-01T10:00:00.000Z','2026-10-01T10:00:00.000Z','Private Person','private@example.com','Secret street',null);
  }
  const allCountries = reporting.getSalesDashboard(db, '2026-11-13T12:00:00.000Z');
  assert.equal(allCountries.countries.length, 15, 'pie needs every paid destination, not the former top-12 cap');
  assert.equal(allCountries.countries.reduce((sum, row) => sum + row.orders, 0), allCountries.periods.all_time.paid_orders);
  db.close();
});

test('sales periods, chart days and monthly average use Bangkok midnight, not UTC midnight', function () {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE orders(
      id TEXT, order_status TEXT, stripe_payment_status TEXT, quantity INTEGER,
      book_price_cents INTEGER, shipping_price_cents INTEGER, total_price_cents INTEGER,
      bookvault_production_cost_gbp_cents INTEGER, bookvault_shipping_cost_gbp_cents INTEGER,
      bookvault_total_cost_gbp_cents INTEGER, bookvault_total_cost_usd_cents INTEGER,
      currency TEXT, country TEXT, shipping_service_name TEXT,
      payment_failure_type TEXT, payment_failure_code TEXT, payment_decline_code TEXT,
      payment_failure_message TEXT, fulfillment_last_error TEXT, bookvault_order_id TEXT,
      confirmation_email_sent_at TEXT, shipping_email_sent_at TEXT, resend_contact_synced_at TEXT,
      created_at TEXT, updated_at TEXT
    );
    CREATE TABLE error_logs(order_id TEXT, service TEXT, error_type TEXT, created_at TEXT);
  `);
  const add = db.prepare(`INSERT INTO orders
    (id,order_status,stripe_payment_status,quantity,total_price_cents,created_at,updated_at)
    VALUES (?,'BOOKVAULT_ACCEPTED','succeeded',1,6500,?,?)`);
  for (const [id, at] of [
    ['october', '2026-10-31T16:59:00.000Z'],
    ['yesterday', '2026-11-02T16:59:00.000Z'],
    ['midnight', '2026-11-02T17:00:00.000Z'],
    ['morning', '2026-11-03T00:00:00.000Z']
  ]) add.run(id, at, at);
  const report = reporting.getSalesDashboard(db, '2026-11-03T03:00:00.000Z');
  assert.equal(report.timezone, 'Asia/Bangkok');
  assert.equal(report.books_sold.today, 2);
  assert.equal(report.books_sold.yesterday, 1);
  assert.equal(report.books_sold.month_count, 2);
  assert.equal(report.books_sold.monthly_average, 2);
  assert.equal(report.periods.today.revenue_cents, 13000);
  assert.equal(report.daily.find((row) => row.day === '2026-11-02').units, 1);
  assert.equal(report.daily.find((row) => row.day === '2026-11-03').units, 2);
  assert.equal(report.daily.find((row) => row.day === '2026-10-31').units, 1);
  add.run('before-14-days', '2026-10-20T16:59:00.000Z', '2026-10-20T16:59:00.000Z');
  add.run('first-14-day', '2026-10-20T17:00:00.000Z', '2026-10-20T17:00:00.000Z');
  const withBoundaryOrders = reporting.getSalesDashboard(db, '2026-11-03T03:00:00.000Z');
  assert.equal(withBoundaryOrders.books_sold.last_14_days, 5);
  assert.equal(withBoundaryOrders.periods.last_14_days.revenue_cents, 32500);
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.match(appSource, /Bangkok time \(UTC\+7\)/);
  assert.match(appSource, /timeZone: 'Asia\/Bangkok'/);
  db.close();
});

test('owner test-order exclusions remove paid and refunded orders from sales reporting but keep a reversible reference', function () {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE analytics_events(session_id TEXT,event_name TEXT,utm_source TEXT,utm_campaign TEXT,created_at TEXT);
    CREATE TABLE orders(
      id TEXT, order_status TEXT, stripe_payment_status TEXT, quantity INTEGER,
      book_price_cents INTEGER DEFAULT 0, shipping_price_cents INTEGER DEFAULT 0,
      bookvault_production_cost_gbp_cents INTEGER, bookvault_shipping_cost_gbp_cents INTEGER,
      bookvault_total_cost_gbp_cents INTEGER, bookvault_total_cost_usd_cents INTEGER,
      total_price_cents INTEGER, currency TEXT, country TEXT, shipping_service_name TEXT,
      payment_failure_type TEXT, payment_failure_code TEXT, payment_decline_code TEXT, payment_failure_message TEXT,
      bookvault_order_id TEXT, confirmation_email_sent_at TEXT, shipping_email_sent_at TEXT,
      resend_contact_synced_at TEXT, created_at TEXT, updated_at TEXT,
      fulfillment_last_error TEXT
    );
    CREATE TABLE error_logs(order_id TEXT, service TEXT, error_type TEXT, created_at TEXT);
  `);
  const order = db.prepare('INSERT INTO orders (id,order_status,stripe_payment_status,quantity,total_price_cents,currency,country,shipping_service_name,bookvault_order_id,confirmation_email_sent_at,shipping_email_sent_at,resend_contact_synced_at,created_at,updated_at,fulfillment_last_error) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  order.run('real-paid', 'BOOKVAULT_ACCEPTED', 'succeeded', 2, 15000, 'usd', 'US', null, null, null, null, null, '2026-10-13T08:00:00.000Z', '2026-10-13T08:00:00.000Z', null);
  order.run('owner-paid', 'BOOKVAULT_ACCEPTED', 'succeeded', 1, 8229, 'usd', 'TH', null, null, null, null, null, '2026-10-13T09:00:00.000Z', '2026-10-13T09:00:00.000Z', null);
  order.run('owner-refund', 'REFUNDED', 'succeeded', 1, 8229, 'usd', 'TH', null, null, null, null, null, '2026-10-13T07:00:00.000Z', '2026-10-13T10:00:00.000Z', null);
  db.prepare('UPDATE orders SET bookvault_total_cost_usd_cents = ? WHERE id = ?').run(6000, 'real-paid');
  db.prepare('UPDATE orders SET bookvault_total_cost_usd_cents = ? WHERE id = ?').run(1000, 'owner-paid');
  const excluded = ['owner-paid', 'owner-refund'];
  assert.deepEqual(reporting.paidOrderIds(db, excluded), ['real-paid']);
  const dashboard = reporting.getSalesDashboard(db, '2026-10-19T12:00:00.000Z', excluded);
  assert.equal(dashboard.periods.all_time.paid_orders, 1);
  assert.equal(dashboard.periods.all_time.revenue_cents, 15000);
  assert.equal(dashboard.periods.all_time.gross_profit_cents, 9000);
  assert.equal(dashboard.periods.all_time.refunded_orders, 0);
  assert.equal(dashboard.periods.last_30_days.average_order_cents, 15000);
  assert.equal(dashboard.daily.find((row) => row.day === '2026-10-13').revenue_cents, 15000);
  assert.deepEqual(dashboard.countries.map((row) => row.country), ['US']);
  assert.deepEqual(dashboard.recent_orders.map((row) => row.id), ['real-paid']);
  assert.equal(dashboard.recent_refunds.length, 0);
  assert.deepEqual(dashboard.excluded_orders.map((row) => row.id), ['owner-paid', 'owner-refund']);
  const weekly = reporting.getPeriodReport(db, '2026-10-13T00:00:00.000Z', '2026-10-14T00:00:00.000Z', excluded);
  assert.equal(weekly.sales.paid_orders, 1);
  assert.equal(weekly.sales.refunded_orders, 0);
  assert.deepEqual(weekly.sales.countries.map((row) => row.country), ['US']);
  const restored = reporting.getSalesDashboard(db, '2026-10-19T12:00:00.000Z', ['owner-refund']);
  assert.equal(restored.periods.all_time.paid_orders, 2);
  assert.equal(restored.periods.all_time.revenue_cents, 23229);
  assert.equal(restored.periods.all_time.gross_profit_cents, 16229);
  db.close();
});
