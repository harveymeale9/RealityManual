import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { releaseStaleCheckoutReservations } from '../src/reservationCleanup.js';
import { applyPaymentEvent, firstEditionCopiesRemaining } from '../src/orderStore.js';

function fixture(status = 'requires_payment_method', received = 0) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../../backend/src/db/schema.sql', import.meta.url), 'utf8'));
  sqlite.prepare(`INSERT INTO orders(id,stripe_payment_intent_id,customer_name,email,phone,country,street1,city,postal_code,
    quantity,book_price_cents,shipping_price_cents,total_price_cents,currency,order_status,created_at)
    VALUES('old-order','pi_old','A','a@example.test','555','US','1 Road','City','10001',
    1,6500,1000,7500,'usd','PAYMENT_PENDING','2026-11-01T00:00:00.000Z')`).run();
  const db = { prepare(sql) { const stmt = sqlite.prepare(sql); return {
    first: async () => stmt.get(),
    bind(...args) { return { first: async () => stmt.get(...args) || null,
      all: async () => ({ results: stmt.all(...args) }),
      run: async () => ({ meta: { changes: stmt.run(...args).changes } }) }; },
  }; } };
  const calls = [];
  const intent = { id: 'pi_old', status, amount_received: received, amount: 7500,
    currency: 'usd', metadata: { order_id: 'old-order' } };
  const client = () => ({ paymentIntents: {
    retrieve: async () => intent,
    cancel: async (_id, options) => { calls.push(options); return { ...intent, status: 'canceled' }; },
  } });
  return { sqlite, env: { DB: db, CHECKOUT_ENABLED: 'true', STRIPE_SECRET_KEY: 'sk_test' }, client, calls };
}

test('cancels old unpaid intent before releasing its copy', async () => {
  const { sqlite, env, client, calls } = fixture();
  assert.equal(await firstEditionCopiesRemaining(env.DB), 349);
  assert.equal(await releaseStaleCheckoutReservations(env, { client }), 1);
  assert.equal(calls.length, 1);
  assert.equal(sqlite.prepare("SELECT order_status FROM orders WHERE id='old-order'").get().order_status, 'FAILED');
  assert.equal(sqlite.prepare("SELECT stripe_payment_status FROM orders WHERE id='old-order'").get().stripe_payment_status, 'canceled');
  assert.equal(await firstEditionCopiesRemaining(env.DB), 350);
  const delayed = await applyPaymentEvent(env.DB, 'pi_old', 'FAILED', 'requires_payment_method', true);
  assert.equal(delayed.changed, false);
  assert.equal(await firstEditionCopiesRemaining(env.DB), 350);
  assert.equal(await releaseStaleCheckoutReservations(env, { client }), 0);
  sqlite.close();
});

for (const [status, received] of [['processing', 0], ['succeeded', 7500], ['requires_payment_method', 100]]) {
  test(`does not release ${status} intent with ${received} received`, async () => {
    const { sqlite, env, client, calls } = fixture(status, received);
    assert.equal(await releaseStaleCheckoutReservations(env, { client }), 0);
    assert.equal(calls.length, 0);
    assert.equal(await firstEditionCopiesRemaining(env.DB), 349);
    sqlite.close();
  });
}
