import { applyPaymentEvent, getOrderById } from './orderStore.js';
import { cancelUnpaidDraft, getOrder, isAwaitingBookVaultPayment, submitOrder } from './bookvault.js';
import { orderAddressCorrectionEmail, orderConfirmedEmail, orderRefundedEmail, orderShippedEmail, quantityBand, sendEmail } from './mail.js';
import { refundPayment, stripeClient } from './stripeClient.js';
import { captureBookVaultCost } from './bookvaultCost.js';
import { syncPurchaserContact } from './resendContacts.js';

const RETRY_MINUTES = [1, 5, 20, 60, 60];
const STATUS_POLL_MINUTES = 15;
const FULFILLMENT_WINDOW_MS = 60 * 60 * 60 * 1000;
const nowIso = () => new Date().toISOString();
const later = (minutes) => new Date(Date.now() + minutes * 60000).toISOString();
export const deadlineAt = (order) => Date.parse(order.payment_received_at || order.created_at) + FULFILLMENT_WINDOW_MS;
export function dispatchedAt(progress) {
  if (progress?.IsDispatched !== true && progress?.Status !== 'Dispatched') return null;
  const time = Date.parse(progress?.Dispatched);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

// BookVault's /Order validation is the definitive post-payment address check.
// /Dispatch can quote an address that /Order later rejects, so do not pretend
// a successful shipping quote proves the ZIP/state combination is deliverable.
export function isAddressRejection(message) {
  const value = String(message || '');
  return /not recogni[sz]ed from the specified state/i.test(value) ||
    /(?:valid|invalid|incorrect|unrecognized|unrecognised|does not match|not supplied).{0,70}(?:post(?:al)?\s*code|zip)|(?:post(?:al)?\s*code|zip).{0,70}(?:valid|invalid|incorrect|unrecognized|unrecognised|does not match|not supplied)/i.test(value);
}

async function log(db, orderId, service, type, error, attempt = 1) {
  try {
    await db.prepare(`INSERT INTO error_logs(id,order_id,service,error_type,error_message,attempt_number)
      VALUES(?,?,?,?,?,?)`).bind(crypto.randomUUID(), orderId, service, type, String(error).slice(0, 2000), attempt).run();
  } catch { /* Keep retrying the original operation. */ }
}

async function update(db, orderId, sql, ...values) {
  await db.prepare(`${sql}, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`)
    .bind(...values, orderId).run();
}

async function next(db, order, minutes = STATUS_POLL_MINUTES) {
  await update(db, order.id, 'UPDATE orders SET fulfillment_next_attempt_at = ?', later(minutes));
}

async function syncPurchaser(env, order) {
  if (order.resend_contact_synced_at) return true;
  try {
    const summary = await env.DB.prepare(`SELECT COUNT(*) AS purchase_order_count,
      COALESCE(SUM(quantity),0) AS lifetime_book_quantity,
      COALESCE(MAX(quantity),0) AS largest_order_quantity,
      MIN(created_at) AS first_purchase_at, MAX(created_at) AS latest_purchase_at
      FROM orders WHERE LOWER(email) = LOWER(?)
      AND order_status IN ('BOOKVAULT_ACCEPTED','SHIPPED')`).bind(order.email).first();
    await syncPurchaserContact(env, order, summary);
    await update(env.DB, order.id, 'UPDATE orders SET resend_contact_synced_at = ?', nowIso());
    return true;
  } catch (error) {
    await log(env.DB, order.id, 'resend', 'purchaser_contact_sync_failed', error.message);
    await next(env.DB, order);
    return false;
  }
}

async function sendTemplate(env, order, kind, template, suffix) {
  if (order[`${kind}_email_sent_at`]) return;
  await sendEmail(env, {
    to: order.email, ...template, idempotencyKey: `${order.id}-${suffix}`,
    tags: [
      { name: 'email_type', value: `${kind}_email` },
      { name: 'customer_status', value: kind === 'refund' ? 'refunded' : 'purchaser' },
      { name: 'product', value: 'reality_manual_hardcover' },
      { name: 'quantity_band', value: quantityBand(order.quantity) },
    ],
  });
  await update(env.DB, order.id, `UPDATE orders SET ${kind}_email_sent_at = ?`, nowIso());
}

async function ownerAlert(env, order, message, deadline = false, addressContact = null) {
  const column = deadline ? 'fulfillment_deadline_alert_sent_at' : 'fulfillment_alert_sent_at';
  if (order[column]) return;
  const shortId = order.id.slice(0, 8);
  const subject = deadline
    ? `URGENT: paid order ${shortId} needs manual refund review`
    : addressContact === 'sent' ? `Address correction requested for paid order ${shortId}`
    : addressContact === 'failed' ? `Action needed: address email failed for paid order ${shortId}`
    : `Action needed: paid order ${shortId} awaiting BookVault`;
  const safeMessage = String(message).replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  await sendEmail(env, {
    to: env.ORDER_ALERT_EMAIL || 'harveymeale9@gmail.com', subject,
    html: `<p>Paid order ${shortId} needs BookVault attention.</p><p>${safeMessage}</p><p>60-hour deadline: ${new Date(deadlineAt(order)).toISOString()}</p>`,
    text: `Paid order ${shortId} needs BookVault attention. ${message}\n60-hour deadline: ${new Date(deadlineAt(order)).toISOString()}`,
    idempotencyKey: `${order.id}-${deadline ? 'fulfillment-deadline-alert' : 'fulfillment-alert'}`,
  });
  await update(env.DB, order.id, `UPDATE orders SET ${column} = ?`, nowIso());
}

async function requestAddressCorrection(env, order) {
  if (order.address_correction_email_sent_at) return;
  await sendEmail(env, {
    to: order.email, ...orderAddressCorrectionEmail(order),
    idempotencyKey: `${order.id}-address-correction-request`,
    tags: [{ name: 'email_type', value: 'address_correction_request' },
      { name: 'customer_status', value: 'purchaser' },
      { name: 'product', value: 'reality_manual_hardcover' }],
  });
  await update(env.DB, order.id, 'UPDATE orders SET address_correction_email_sent_at = ?', nowIso());
}

async function retry(env, order, error) {
  if (error.podRef && !order.bookvault_order_id) {
    await update(env.DB, order.id, 'UPDATE orders SET bookvault_order_id = ?', String(error.podRef));
    order = await getOrderById(env.DB, order.id);
  }
  const pending = error.pendingPayment === true;
  const attempts = Number(order.fulfillment_attempts || 0) + (pending ? 0 : 1);
  if (!pending) {
    await log(env.DB, order.id, 'bookvault', 'order_submission_failed', error.message, attempts);
    let addressContact = null;
    let alertMessage = error.message;
    if (isAddressRejection(error.message) && Date.now() < deadlineAt(order)) {
      try {
        await requestAddressCorrection(env, order);
        addressContact = 'sent';
        alertMessage = `Payment accepted. BookVault rejected the delivery address. I emailed the customer to confirm it. ${error.message}`;
      } catch (contactError) {
        addressContact = 'failed';
        alertMessage = `Payment accepted. BookVault rejected the delivery address, but the customer email failed; manual contact is needed. ${error.message}`;
        await log(env.DB, order.id, 'resend', 'address_correction_email_failed', contactError.message);
      }
    }
    // The ops report monitor opens a private agent investigation for paid
    // retries. Email the owner only if customer contact itself failed, when
    // manual intervention may be unavoidable; preserve the deadline alert.
    if (addressContact === 'failed') {
      try { await ownerAlert(env, order, alertMessage, false, addressContact); }
      catch (alertError) { await log(env.DB, order.id, 'resend', 'fulfillment_alert_failed', alertError.message); }
    }
  }
  const deadline = deadlineAt(order);
  if (Number.isFinite(deadline) && Date.now() >= deadline) {
    try {
      // Refuse to refund an active print order or one whose cancellation
      // cannot be verified. The owner's manual-review alert is the fallback.
      await cancelUnpaidDraft(env, order.id, order.bookvault_order_id);
      await refundPayment(stripeClient(env.STRIPE_SECRET_KEY), order.stripe_payment_intent_id, order.id);
      await update(env.DB, order.id, "UPDATE orders SET order_status = 'REFUNDED', fulfillment_last_error = ?, fulfillment_next_attempt_at = ?", error.message, later(1));
      return;
    } catch (refundError) {
      await log(env.DB, order.id, 'worker', 'fulfillment_refund_needs_review', refundError.message);
      try { await ownerAlert(env, order, refundError.message, true); }
      catch (alertError) { await log(env.DB, order.id, 'resend', 'fulfillment_deadline_alert_failed', alertError.message); }
    }
  }
  const minutes = pending ? STATUS_POLL_MINUTES : RETRY_MINUTES[Math.min(Math.max(0, attempts - 1), RETRY_MINUTES.length - 1)];
  const dueAt = Number.isFinite(deadline) && deadline > Date.now() ? Math.min(Date.now() + minutes * 60000, deadline) : Date.now() + STATUS_POLL_MINUTES * 60000;
  await update(env.DB, order.id,
    "UPDATE orders SET order_status = 'FULFILLMENT_RETRY', fulfillment_attempts = ?, fulfillment_last_error = ?, fulfillment_next_attempt_at = ?",
    attempts, pending ? 'BookVault: unpaid draft awaiting payment.' : String(error.message).slice(0, 2000), new Date(dueAt).toISOString());
}

async function checkProgress(env, order) {
  try {
    const current = await getOrder(env, order.bookvault_order_id);
    if (String(current?.Status).toLowerCase() !== 'active') {
      const error = new Error(`BookVault reference is not active (${current?.Status || 'unknown'}).`);
      error.podRef = current?.PodRef;
      error.pendingPayment = isAwaitingBookVaultPayment(current);
      await retry(env, order, error);
      return;
    }
    try { await captureBookVaultCost(env.DB, order, current); }
    catch (error) { await log(env.DB, order.id, 'bookvault', 'order_cost_capture_failed', error.message); }
    const actualDispatch = dispatchedAt(current?.Progress);
    if (actualDispatch) {
      const shipment = {
        dispatchedAt: actualDispatch,
        carrierName: current?.Tracking?.ServName || order.shipping_service_name,
        trackingNumber: current?.Tracking?.TrackingNumber,
        trackingUrl: current?.Tracking?.CombinedURL,
      };
      // Late reconciliation must not send an obsolete "on its way" notice.
      if (Date.now() - Date.parse(actualDispatch) <= 7 * 86400000) {
        await sendTemplate(env, order, 'shipping', orderShippedEmail(order, shipment), 'shipped');
      }
      await update(env.DB, order.id, "UPDATE orders SET order_status = 'SHIPPED', bookvault_dispatched_at = ?, fulfillment_next_attempt_at = NULL", actualDispatch);
      return;
    }
    await next(env.DB, order);
  } catch (error) {
    await log(env.DB, order.id, 'bookvault', 'order_status_poll_failed', error.message);
    await next(env.DB, order);
  }
}

async function processOrder(env, order) {
  if (order.order_status === 'SHIPPED') {
    await syncPurchaser(env, order);
    return;
  }
  if (order.order_status === 'REFUNDED') {
    if (!order.refund_email_sent_at) await sendTemplate(env, order, 'refund', orderRefundedEmail(order), 'refund');
    await update(env.DB, order.id, 'UPDATE orders SET fulfillment_next_attempt_at = NULL');
    return;
  }
  if (!order.confirmation_email_sent_at) {
    try { await sendTemplate(env, order, 'confirmation', orderConfirmedEmail(order), 'confirmed'); }
    catch (error) { await log(env.DB, order.id, 'resend', 'confirmation_email_failed', error.message); }
  }
  if (order.order_status === 'BOOKVAULT_ACCEPTED') {
    await syncPurchaser(env, order);
    await checkProgress(env, order);
    return;
  }
  try {
    const accepted = await submitOrder(env, order);
    await update(env.DB, order.id,
      "UPDATE orders SET bookvault_order_id = ?, order_status = 'BOOKVAULT_ACCEPTED', fulfillment_last_error = NULL, fulfillment_next_attempt_at = ?",
      String(accepted.PodRef), later(STATUS_POLL_MINUTES));
    const current = await getOrderById(env.DB, order.id);
    try { await captureBookVaultCost(env.DB, current, accepted); }
    catch (error) { await log(env.DB, order.id, 'bookvault', 'order_cost_capture_failed', error.message); }
  } catch (error) { await retry(env, order, error); }
}

export async function claimNext(db) {
  return db.prepare(`UPDATE orders SET fulfillment_next_attempt_at = strftime('%Y-%m-%dT%H:%M:%fZ','now','+5 minutes')
    WHERE id = (
      SELECT id FROM orders WHERE stripe_livemode = 1
        AND (order_status IN ('PAYMENT_RECEIVED','FULFILLMENT_RETRY','BOOKVAULT_ACCEPTED')
          OR (order_status = 'REFUNDED' AND refund_email_sent_at IS NULL)
          OR (order_status = 'SHIPPED' AND resend_contact_synced_at IS NULL))
        AND (fulfillment_next_attempt_at IS NULL OR fulfillment_next_attempt_at <= strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      ORDER BY CASE order_status
        WHEN 'PAYMENT_RECEIVED' THEN 0
        WHEN 'FULFILLMENT_RETRY' THEN 1
        WHEN 'REFUNDED' THEN 2
        WHEN 'BOOKVAULT_ACCEPTED' THEN 3
        ELSE 4 END, fulfillment_next_attempt_at, created_at LIMIT 1
    ) RETURNING *`).first();
}

// Cron runs every five minutes. Forty slots cover 120 accepted orders within
// their 15-minute polling interval while leaving headroom for new payments.
export async function processPendingOrders(env, limit = 40) {
  if (env.FULFILLMENT_ENABLED !== 'true') return 0;
  let count = 0;
  while (count < limit) {
    const order = await claimNext(env.DB);
    if (!order) break;
    count++;
    try { await processOrder(env, order); }
    catch (error) {
      await log(env.DB, order.id, 'worker', 'fulfillment_order_processing_failed', error.message);
      await next(env.DB, order, 1);
    }
  }
  return count;
}

export async function reconcilePendingPayments(env, limit = 40) {
  if (env.FULFILLMENT_ENABLED !== 'true') return 0;
  const result = await env.DB.prepare(`SELECT * FROM orders WHERE stripe_payment_intent_id IS NOT NULL
    AND order_status IN ('PAYMENT_PENDING','PAYMENT_PROCESSING')
    AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-24 hours')
    ORDER BY created_at DESC LIMIT ?`).bind(limit).all();
  const stripe = stripeClient(env.STRIPE_SECRET_KEY);
  let reconciled = 0;
  for (const order of result.results || []) {
    try {
      const payment = await stripe.paymentIntents.retrieve(order.stripe_payment_intent_id);
      if (payment.status !== 'succeeded' || payment.amount_received !== order.total_price_cents ||
          String(payment.currency).toLowerCase() !== String(order.currency).toLowerCase() ||
          payment.metadata?.order_id !== order.id) continue;
      const applied = await applyPaymentEvent(env.DB, payment.id, 'PAYMENT_RECEIVED', payment.status, payment.livemode);
      if (applied.changed) reconciled++;
    } catch (error) { await log(env.DB, order.id, 'stripe', 'payment_reconcile_failed', error.message); }
  }
  return reconciled;
}
