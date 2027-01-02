import { releaseCancelledReservation } from './orderStore.js';
import { stripeClient } from './stripeClient.js';

// A failed or abandoned checkout must not hold the first-edition allocation
// forever. Cancel the old Stripe intent *before* releasing its D1 reservation;
// a still-payable, processing, or paid intent always keeps its copy reserved.
export async function releaseStaleCheckoutReservations(env, { client = stripeClient, limit = 40 } = {}) {
  if (env.CHECKOUT_ENABLED !== 'true') return 0;
  const rows = await env.DB.prepare(`SELECT id, order_status, stripe_payment_status,
      stripe_payment_intent_id, total_price_cents, currency, created_at
    FROM orders WHERE order_status IN ('FAILED','PAYMENT_PENDING')
      AND stripe_payment_intent_id IS NOT NULL
      AND (stripe_payment_status IS NULL OR stripe_payment_status = 'requires_payment_method')
      AND created_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-24 hours')
    ORDER BY created_at ASC LIMIT ?`).bind(limit).all();
  const stripe = client(env.STRIPE_SECRET_KEY);
  let released = 0;
  for (const order of rows.results || []) {
    try {
      let intent = await stripe.paymentIntents.retrieve(order.stripe_payment_intent_id);
      if (intent.metadata?.order_id !== order.id ||
          Number(intent.amount) !== Number(order.total_price_cents) ||
          String(intent.currency).toLowerCase() !== String(order.currency).toLowerCase() ||
          Number(intent.amount_received) !== 0) continue;
      if (intent.status === 'requires_payment_method') {
        intent = await stripe.paymentIntents.cancel(intent.id, { cancellation_reason: 'abandoned' });
      }
      if (intent.status === 'canceled' && await releaseCancelledReservation(env.DB, order)) released++;
    } catch (error) {
      // Leave the reservation in place on any provider or D1 uncertainty.
      console.error('Stale checkout reservation cleanup failed:', order.id, error);
    }
  }
  return released;
}
