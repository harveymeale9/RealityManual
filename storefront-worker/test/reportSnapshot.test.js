import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { reportSnapshot } from '../src/reportSnapshot.js';

test('report snapshot denies other IPs and excludes customer identity/address', async () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../../backend/src/db/schema.sql', import.meta.url), 'utf8'));
  sqlite.prepare(`INSERT INTO orders(id,customer_name,email,phone,country,street1,city,postal_code,
    quantity,book_price_cents,shipping_price_cents,total_price_cents,currency,order_status)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('order-1', 'Secret Customer', 'secret@example.test', '5551234567',
    'US', 'Secret Street', 'New York', '10001', 1, 6500, 1810, 8310, 'usd', 'PAYMENT_PENDING');
  sqlite.prepare(`INSERT INTO error_logs(id,order_id,service,error_type,error_message) VALUES(?,?,?,?,?)`)
    .run('stripe-log-1', 'order-1', 'stripe_client',
      'confirm_payment|type=invalid_request_error|code=client_secret_invalid|param=client_secret|req=unknown',
      'Private buyer@example.test');
  const env = {
    REPORTS_ENABLED: 'true', REPORT_ALLOWED_IPS: '192.0.2.1', REPORT_ACCESS_TOKEN: 'test-token',
    DB: { prepare: (sql) => ({ all: async () => ({ results: sqlite.prepare(sql).all() }) }) },
  };
  const request = (ip, token = 'test-token') => new Request('https://example.test/api/internal/report-snapshot', {
    headers: { 'cf-connecting-ip': ip, authorization: `Bearer ${token}` },
  });
  assert.equal((await reportSnapshot(request('198.51.100.2'), env)).status, 403);
  assert.equal((await reportSnapshot(request('192.0.2.1', 'wrong-token'), env)).status, 403);
  const response = await reportSnapshot(request('192.0.2.1'), env);
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.equal(body.includes('secret@example.test'), false);
  assert.equal(body.includes('Secret Customer'), false);
  assert.equal(body.includes('Secret Street'), false);
  assert.equal(body.includes('10001'), false);
  assert.equal(JSON.parse(body).tables.orders[0].total_price_cents, 8310);
  assert.match(JSON.parse(body).tables.error_logs[0].error_type, /code=client_secret_invalid/);
  assert.equal(Object.hasOwn(JSON.parse(body).tables.error_logs[0], 'error_message'), false);
  assert.equal(Object.hasOwn(JSON.parse(body).tables.analytics_events[0] || {}, 'order_id'), false);
  sqlite.close();
});

test('report snapshot includes order linkage only for schema-2 clients', async () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../../backend/src/db/schema.sql', import.meta.url), 'utf8'));
  sqlite.prepare(`INSERT INTO analytics_events(id,session_id,event_name,page,order_id,created_at)
    VALUES(?,?,?,?,?,?)`).run('event-1', 'session-1', 'checkout_form_error', '/checkout.html', 'order-1', new Date().toISOString());
  const env = {
    REPORTS_ENABLED: 'true', REPORT_ALLOWED_IPS: '192.0.2.1', REPORT_ACCESS_TOKEN: 'test-token',
    DB: { prepare: (sql) => ({ all: async () => ({ results: sqlite.prepare(sql).all() }) }) },
  };
  const request = (schema2) => new Request('https://example.test/api/internal/report-snapshot', {
    headers: { 'cf-connecting-ip': '192.0.2.1', authorization: 'Bearer test-token',
      ...(schema2 ? { 'x-rm-report-schema': '2' } : {}) },
  });
  const oldEvent = (await (await reportSnapshot(request(false), env)).json()).tables.analytics_events[0];
  const newEvent = (await (await reportSnapshot(request(true), env)).json()).tables.analytics_events[0];
  assert.equal(Object.hasOwn(oldEvent, 'order_id'), false);
  assert.equal(newEvent.order_id, 'order-1');
  sqlite.close();
});
