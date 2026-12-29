import { normalizePostalCode } from './validation.js';
import { gbpUsdRate } from './shipping.js';

// BookVault has no sandbox or idempotency key. Every POST is preceded by a
// DocRef lookup, and an ambiguous response is never followed by a blind POST.
async function request(env, method, path, body, fetcher = fetch) {
  if (!env.BOOKVAULT_API_KEY) throw new Error('BOOKVAULT_API_KEY is not configured.');
  const response = await fetcher(`${env.BOOKVAULT_API_BASE_URL || 'https://api.bookvault.app/v3'}${path}`, {
    method,
    headers: { authorization: `basic ${env.BOOKVAULT_API_KEY}`, 'content-type': 'application/json', accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = raw; }
  if (!response.ok) {
    const error = new Error(data?.Message || (typeof data === 'string' ? data : null) || `BookVault ${method} ${path} returned ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return data;
}

export function declaredBookValueGbp(order, rate) {
  const quantity = Number(order.quantity);
  const unitCents = Number(order.book_price_cents);
  const discountCents = Number(order.voucher_discount_cents || 0);
  const shippingCents = Number(order.shipping_price_cents);
  const totalCents = Number(order.total_price_cents);
  if (String(order.currency || '').toLowerCase() !== 'usd' ||
      !Number.isSafeInteger(quantity) || quantity < 1 ||
      !Number.isSafeInteger(unitCents) || unitCents <= 0 ||
      !Number.isSafeInteger(discountCents) || discountCents < 0 ||
      !Number.isSafeInteger(shippingCents) || shippingCents < 0 ||
      !Number.isSafeInteger(totalCents) ||
      !Number.isFinite(rate) || rate <= 0) {
    throw new Error('Cannot determine the paid book value for customs.');
  }
  const bookCents = unitCents * quantity - discountCents;
  if (!Number.isSafeInteger(bookCents) || bookCents <= 0 ||
      totalCents - shippingCents !== bookCents) {
    throw new Error('Paid book value does not match order total for customs.');
  }
  // The UK print partner declares in GBP. Exclude shipping, and convert the
  // actual USD goods price (net of any voucher) to GBP at fulfillment time.
  const declaredValue = Math.round(bookCents / rate) / 100;
  if (!Number.isFinite(declaredValue) || declaredValue <= 0) {
    throw new Error('Converted book value is invalid for customs.');
  }
  return declaredValue;
}

export function orderPayload(order, isbn, rate) {
  if (!isbn) throw new Error('BOOKVAULT_TITLE_ISBN is not configured.');
  const postalCode = normalizePostalCode(order.country, order.postal_code);
  if (!postalCode) throw new Error('Order postal code is invalid for its country.');
  const payload = {
    Status: 'Active', DocRef: order.id, CustRef: order.id, PartnerID: 1,
    ProductionLevel: 'Standard',
    DispatchRequest: order.shipping_service_id
      ? { RequestedService: 'Specified', RequestedServID: [Number(order.shipping_service_id)] }
      : { RequestedService: 'CheapestTracked' },
    Notifications: { NotifyCustomer: false },
    Address: {
      Addressee: order.customer_name, Address1: order.street1, Address2: order.street2 || '',
      Town: order.city, County: order.state || order.city, Postcode: postalCode,
      Country: { ISO_Code: order.country }, TelNumber: order.phone, Email: order.email,
    },
    OrderLines: [{ LineNumber: 1, ISBN: isbn, Quantity: Number(order.quantity) }],
  };
  if (String(order.country).toUpperCase() !== 'GB') {
    payload.CustomsDeclaration = {
      UseOrderValue: false, DeclaredValue: declaredBookValueGbp(order, rate),
      HSCode: '49019900', UseIOSS: false, IncoTerms: 'DDU',
    };
  }
  return payload;
}

export async function getOrder(env, podRef, fetcher = fetch) {
  return request(env, 'GET', `/Order?PodRef=${encodeURIComponent(podRef)}`, undefined, fetcher);
}

export async function findOrderByDocRef(env, docRef, fetcher = fetch) {
  try { return await request(env, 'GET', `/Order?DocRef=${encodeURIComponent(docRef)}`, undefined, fetcher); }
  catch (error) {
    if (error.status === 404 || /not found/i.test(error.message)) return null;
    throw error;
  }
}

export function isScheduledPaymentPending(order) {
  return String(order?.Status || '').toLowerCase() === 'batchpayment' &&
    String(order?.Progress?.Status || '').toLowerCase() === 'created';
}

// A saved-card payment attempt can also leave an existing PodRef in Draft.
// It is not in production, but it can become Active on a later payment run.
// Keep polling that same reference without treating each order as a new
// submission failure. Do not use this broader predicate to authorize a refund
// cancellation: only a verified BatchPayment/Created order is safe to delete.
export function isAwaitingBookVaultPayment(order) {
  return isScheduledPaymentPending(order) || (Boolean(order?.PodRef) &&
    String(order.Status || '').toLowerCase() === 'draft' && !order.CriticalError);
}

export function assertActive(order) {
  if (order?.PodRef && String(order.Status || '').toLowerCase() === 'active') return order;
  const error = new Error(`BookVault order is not active (status: ${order?.Status || 'unknown'}).`);
  if (order?.PodRef) error.podRef = order.PodRef;
  error.pendingPayment = isAwaitingBookVaultPayment(order);
  throw error;
}

export async function submitOrder(env, order, fetcher = fetch) {
  const existing = order.bookvault_order_id
    ? await getOrder(env, order.bookvault_order_id, fetcher)
    : await findOrderByDocRef(env, order.id, fetcher);
  if (existing?.PodRef) return assertActive(existing);
  const rate = String(order.country).toUpperCase() === 'GB' ? null : await gbpUsdRate(fetcher, Date.now());
  const created = await request(env, 'POST', '/Order?payMethod=Saved', orderPayload(order, env.BOOKVAULT_TITLE_ISBN, rate), fetcher);
  if (!created?.PodRef || created.CriticalError ||
      !['active', 'batchpayment'].includes(String(created.Status || '').toLowerCase())) {
    const error = new Error('BookVault did not accept the order.');
    if (created?.PodRef) error.podRef = created.PodRef;
    throw error;
  }
  try { return assertActive(await getOrder(env, created.PodRef, fetcher)); }
  catch (error) {
    error.podRef = created.PodRef;
    if (error.status === 404 && isScheduledPaymentPending(created)) error.pendingPayment = true;
    throw error;
  }
}

export async function cancelUnpaidDraft(env, docRef, podRef, fetcher = fetch) {
  let order = null;
  if (podRef) {
    try { order = await getOrder(env, podRef, fetcher); }
    catch (error) { if (error.status !== 404) throw error; }
  }
  if (!order) order = await findOrderByDocRef(env, docRef, fetcher);
  if (!order || String(order.Status).toLowerCase() === 'deleted') return true;
  if (order.DocRef && order.DocRef !== docRef) throw new Error('BookVault reference mismatch; refund requires manual review.');
  if (!isScheduledPaymentPending(order)) throw new Error('BookVault order is not a verified unpaid draft; refund requires manual review.');
  await request(env, 'DELETE', `/Order?PodRef=${encodeURIComponent(order.PodRef)}`, undefined, fetcher);
  try {
    const after = await getOrder(env, order.PodRef, fetcher);
    if (String(after?.Status).toLowerCase() !== 'deleted') throw new Error('BookVault draft still exists after cancellation.');
  } catch (error) { if (error.status !== 404) throw error; }
  const byReference = await findOrderByDocRef(env, docRef, fetcher);
  if (byReference && String(byReference.Status).toLowerCase() !== 'deleted') throw new Error('BookVault draft still exists after cancellation.');
  return true;
}
