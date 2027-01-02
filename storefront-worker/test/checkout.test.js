import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { checkoutRoute } from '../src/checkout.js';
import { stripeWebhook } from '../src/webhook.js';
import { processPendingOrders } from '../src/fulfillment.js';
import { issueVoucher } from '../src/vouchers.js';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../../backend/src/db/schema.sql', import.meta.url), 'utf8'));
  const db = {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      return {
        first: async () => statement.get(),
        run: async () => ({ meta: { changes: statement.run().changes } }),
        bind(...args) {
          return {
            first: async () => statement.get(...args) || null,
            run: async () => ({ meta: { changes: statement.run(...args).changes } }),
          };
        },
      };
    },
  };
  const env = {
    DB: db, CHECKOUT_ENABLED: 'true', CORS_ORIGIN: 'https://realitymanual.com',
    STRIPE_SECRET_KEY: 'sk_test_mock', STRIPE_PUBLISHABLE_KEY: 'pk_test_mock',
  };
  return { sqlite, db, env };
}

const body = {
  customer_name: 'Test Customer', email: 'test@example.test', phone: '+1 555 555 5555',
  country_code: 'US', street1: '1 Test Road', city: 'New York', state: 'NY',
  postal_code: '10001', quantity: 1, quoted_total_price_cents: 8310,
  review_request_opt_in: false,
  attribution: { first: { utm_source: 'youtube', utm_medium: 'long-form', utm_content: 'video185', referrer: 'https://youtube.com/watch?v=secret' } },
};
const totals = {
  bookPriceCents: 6500, bookSubtotalCents: 6500, shippingPriceCents: 1810,
  totalPriceCents: 8310, currency: 'usd', quantity: 1, serviceName: 'USPS Consolidator',
  serviceId: 99, minDeliveryDays: 7, maxDeliveryDays: 14, shippingUpgraded: false,
};
const makeRequest = (path, data) => new Request(`https://example.test${path}`, {
  method: 'POST', headers: { origin: 'https://realitymanual.com', 'content-type': 'application/json' },
  body: JSON.stringify(data),
});

test('checkout saves one D1 order and returns the existing browser contract', async () => {
  const { sqlite, env } = fixture();
  const calls = [];
  const response = await checkoutRoute(makeRequest('/api/checkout/create-payment-intent', body), env,
    '/api/checkout/create-payment-intent', {
      quote: async () => totals,
      payments: () => ({ paymentIntents: { create: async (...args) => {
        calls.push(args);
        return { id: 'pi_test_one', client_secret: 'pi_test_one_secret' };
      } } }),
    });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.client_secret, 'pi_test_one_secret');
  assert.equal(result.total_price_cents, 8310);
  const order = sqlite.prepare('SELECT * FROM orders').get();
  assert.equal(order.id, result.order_id);
  assert.equal(order.stripe_payment_intent_id, 'pi_test_one');
  assert.equal(order.order_status, 'PAYMENT_PENDING');
  assert.equal(order.review_request_opt_in, 0);
  assert.equal(JSON.parse(order.attribution_json).first.referrer_host, 'youtube.com');
  assert.equal(calls[0][1].idempotencyKey, `rm-order-${order.id}`);
  sqlite.close();
});

test('first-edition cap reserves copies before creating a Stripe payment', async () => {
  const { sqlite, env } = fixture();
  sqlite.prepare(`INSERT INTO orders(id,customer_name,email,phone,country,street1,city,postal_code,
    quantity,book_price_cents,shipping_price_cents,total_price_cents,order_status)
    VALUES('existing','Earlier customer','earlier@example.test','555','US','1 Road','City','10001',
    349,6500,1000,7500,'SHIPPED')`).run();
  let paymentCalls = 0;
  const services = { quote: async (_env, _country, _postcode, quantity) => ({
    ...totals, quantity, bookSubtotalCents: 6500 * quantity, totalPriceCents: 6500 * quantity + 1810,
  }), payments: () => ({ paymentIntents: { create: async () => {
    paymentCalls++;
    return { id: 'pi_last_copy', client_secret: 'pi_last_copy_secret' };
  } } }) };
  const tooMany = await checkoutRoute(makeRequest('/api/checkout/create-payment-intent',
    { ...body, quantity: 2, quoted_total_price_cents: 14810 }), env, '/api/checkout/create-payment-intent', services);
  assert.equal(tooMany.status, 409);
  assert.equal((await tooMany.json()).error, 'first_edition_sold_out');
  assert.equal(paymentCalls, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 1);

  sqlite.prepare(`INSERT INTO orders(id,stripe_payment_intent_id,customer_name,email,phone,country,street1,city,postal_code,
    quantity,book_price_cents,shipping_price_cents,total_price_cents,order_status)
    VALUES('recoverable','pi_recoverable','Earlier customer','recoverable@example.test','555','US','1 Road','City','10001',
    1,6500,1000,7500,'FAILED')`).run();
  const recoverableFailure = await checkoutRoute(makeRequest('/api/checkout/create-payment-intent', body), env,
    '/api/checkout/create-payment-intent', services);
  assert.equal(recoverableFailure.status, 409);
  assert.equal(paymentCalls, 0);
  sqlite.prepare("UPDATE orders SET stripe_payment_intent_id=NULL WHERE id='recoverable'").run();

  sqlite.prepare(`INSERT INTO orders(id,stripe_payment_intent_id,stripe_payment_status,customer_name,email,phone,country,street1,city,postal_code,
    quantity,book_price_cents,shipping_price_cents,total_price_cents,order_status)
    VALUES('canceled','pi_canceled','canceled','Earlier customer','canceled@example.test','555','US','1 Road','City','10001',
    1,6500,1000,7500,'FAILED')`).run();

  const lastCopy = await checkoutRoute(makeRequest('/api/checkout/create-payment-intent', body), env,
    '/api/checkout/create-payment-intent', services);
  assert.equal(lastCopy.status, 200);
  assert.equal(paymentCalls, 1);
  const availability = await checkoutRoute(new Request('https://example.test/api/checkout/availability'), env,
    '/api/checkout/availability');
  assert.deepEqual(await availability.json(), { available: false, reason: 'first_edition_sold_out' });
  sqlite.close();
});

test('new checkout asks no preference, while cached explicit opt-out remains recorded', async () => {
  const { sqlite, db } = fixture();
  const { createOrder } = await import('../src/orderStore.js');
  const allowed = await createOrder(db, { ...body, review_request_opt_in: undefined, review_request_opt_out: false }, totals, null);
  const declined = await createOrder(db, { ...body, review_request_opt_in: undefined, review_request_opt_out: true }, totals, null);
  const legacy = await createOrder(db, { ...body, review_request_opt_in: false, review_request_opt_out: undefined }, totals, null);
  const noPreference = await createOrder(db, { ...body, review_request_opt_in: undefined, review_request_opt_out: undefined }, totals, null);
  assert.equal(allowed.review_request_opt_in, 1);
  assert.equal(declined.review_request_opt_in, 0);
  assert.ok(declined.review_request_opt_out_at);
  assert.equal(legacy.review_request_opt_in, 0);
  assert.equal(noPreference.review_request_opt_in, 0);
  sqlite.close();
});

test('changed quote and invalid input do not create a D1 order or Stripe PaymentIntent', async () => {
  const { sqlite, env } = fixture();
  const deps = { quote: async () => ({ ...totals, totalPriceCents: 8400 }), payments: () => { throw new Error('Stripe must not be called.'); } };
  const changed = await checkoutRoute(makeRequest('/api/checkout/create-payment-intent', body), env,
    '/api/checkout/create-payment-intent', deps);
  assert.equal(changed.status, 409);
  assert.equal((await changed.json()).error, 'shipping_quote_changed');
  const invalid = await checkoutRoute(makeRequest('/api/checkout/create-payment-intent', { ...body, email: 'bad' }), env,
    '/api/checkout/create-payment-intent', deps);
  assert.equal(invalid.status, 400);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 0);
  sqlite.close();
});

test('selected tracked option is re-quoted before payment and its exact service is saved', async () => {
  const { sqlite, env } = fixture();
  const seen = [];
  const quote = async (_env, _country, _postcode, _quantity, choice) => {
    seen.push(choice);
    return { ...totals, shippingPriceCents: choice === 'tracked' ? 3000 : 1810,
      totalPriceCents: choice === 'tracked' ? 9500 : 8310,
      serviceId: choice === 'tracked' ? 122 : 125,
      serviceName: 'World Post', shippingOption: choice === 'tracked' ? 'tracked' : 'untracked',
      shippingOptions: [{ option: 'untracked', priceCents: 1810 }, { option: 'tracked', priceCents: 3000 }] };
  };
  const shipping = await checkoutRoute(makeRequest('/api/shipping/calculate',
    { country_code: 'CA', postal_code: 'M5V 2T6', quantity: 1, shipping_option: 'tracked' }), env,
  '/api/shipping/calculate', { quote });
  assert.equal((await shipping.json()).shipping_price_cents, 3000);
  const attempt = await checkoutRoute(makeRequest('/api/checkout/create-payment-intent',
    { ...body, country_code: 'CA', postal_code: 'M5V 2T6', shipping_option: 'tracked', quoted_total_price_cents: 8310 }), env,
  '/api/checkout/create-payment-intent', { quote, payments: () => { throw new Error('Must not create payment'); } });
  assert.equal(attempt.status, 409);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 0);
  const accepted = await checkoutRoute(makeRequest('/api/checkout/create-payment-intent',
    { ...body, country_code: 'CA', postal_code: 'M5V 2T6', shipping_option: 'tracked', quoted_total_price_cents: 9500 }), env,
  '/api/checkout/create-payment-intent', { quote, payments: () => ({ paymentIntents: { create: async () =>
    ({ id: 'pi_tracked', client_secret: 'pi_tracked_secret' }) } }) });
  assert.equal(accepted.status, 200);
  assert.deepEqual(seen, ['tracked', 'tracked', 'tracked']);
  const saved = sqlite.prepare('SELECT shipping_service_id,shipping_price_cents FROM orders').get();
  assert.equal(saved.shipping_service_id, 122);
  assert.equal(saved.shipping_price_cents, 3000);
  sqlite.close();
});

test('feedback voucher halves one book only, keeps shipping, and cannot be reused after payment', async () => {
  const { sqlite, env } = fixture();
  const code = 'RM50-ABCD1234EFG';
  const submission = crypto.randomUUID();
  const issue = new Request('https://example.test/api/internal/feedback-voucher', { method: 'POST',
    body: JSON.stringify({ submission_id: submission, email: body.email, code }) });
  assert.equal((await issueVoucher(issue, env)).status, 200);
  const legacy = new Request('https://example.test/api/internal/feedback-voucher', { method: 'POST',
    body: JSON.stringify({ submission_id: crypto.randomUUID(), email: body.email, code: 'RM50-ABCD1234-EFGH5678' }) });
  assert.equal((await issueVoucher(legacy, env)).status, 200);
  const quoted = await checkoutRoute(makeRequest('/api/shipping/calculate', { country_code: 'US', postal_code: '10001', quantity: 1,
    email: body.email, voucher_code: code }), env, '/api/shipping/calculate', { quote: async () => totals });
  const priced = await quoted.json();
  assert.equal(priced.voucher_discount_cents, 3250);
  assert.equal(priced.shipping_price_cents, 1810);
  assert.equal(priced.total_price_cents, 5060);
  const multi = await checkoutRoute(makeRequest('/api/shipping/calculate', { country_code: 'US', postal_code: '10001', quantity: 3,
    email: body.email, voucher_code: code }), env, '/api/shipping/calculate', {
    quote: async () => ({ ...totals, quantity: 3, bookSubtotalCents: 19500, totalPriceCents: 21310 }),
  });
  const multiPrice = await multi.json();
  assert.equal(multiPrice.voucher_discount_cents, 3250);
  assert.equal(multiPrice.total_price_cents, 18060);
  const wrongEmail = await checkoutRoute(makeRequest('/api/shipping/calculate', { country_code: 'US', postal_code: '10001', quantity: 1,
    email: 'other@example.test', voucher_code: code }), env, '/api/shipping/calculate', { quote: async () => totals });
  assert.equal(wrongEmail.status, 200);
  assert.deepEqual(await wrongEmail.json(), {
    book_price_cents: 6500, book_subtotal_cents: 6500, voucher_discount_cents: 0,
    shipping_price_cents: 1810, total_price_cents: 8310,
    currency: 'usd', quantity: 1, shipping_upgraded: false, shipping_options: [], voucher_invalid: true,
  });
  const badCode = await checkoutRoute(makeRequest('/api/shipping/calculate', { country_code: 'US', postal_code: '10001', quantity: 1,
    email: body.email, voucher_code: 'ACCIDENTAL' }), env, '/api/shipping/calculate', { quote: async () => totals });
  assert.equal(badCode.status, 200);
  assert.equal((await badCode.json()).total_price_cents, 8310);
  const noEmail = await checkoutRoute(makeRequest('/api/shipping/calculate', { country_code: 'US', postal_code: '10001', quantity: 1,
    voucher_code: 'ACCIDENTAL' }), env, '/api/shipping/calculate', { quote: async () => totals });
  assert.equal(noEmail.status, 200);
  assert.equal((await noEmail.json()).voucher_invalid, true);
  const rejectedPayment = await checkoutRoute(makeRequest('/api/checkout/create-payment-intent', { ...body,
    voucher_code: 'ACCIDENTAL', quoted_total_price_cents: 8310 }), env, '/api/checkout/create-payment-intent', {
    quote: async () => totals, payments: () => { throw new Error('Stripe must not be called.'); },
  });
  assert.equal(rejectedPayment.status, 400);
  assert.equal((await rejectedPayment.json()).error, 'invalid_voucher');
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 0);
  const paid = await checkoutRoute(makeRequest('/api/checkout/create-payment-intent', { ...body,
    voucher_code: code, quoted_total_price_cents: 5060 }), env, '/api/checkout/create-payment-intent', {
    quote: async () => totals,
    payments: () => ({ paymentIntents: { create: async () => ({ id: 'pi_voucher', client_secret: 'secret' }) } }),
  });
  assert.equal(paid.status, 200);
  assert.equal(sqlite.prepare('SELECT voucher_discount_cents,total_price_cents FROM orders').get().voucher_discount_cents, 3250);
  const orderId = (await paid.json()).order_id;
  const event = { type: 'payment_intent.succeeded', livemode: true, data: { object: {
    id: 'pi_voucher', status: 'succeeded', amount: 5060, amount_received: 5060, currency: 'usd', metadata: { order_id: orderId },
  } } };
  assert.equal((await stripeWebhook(makeRequest('/api/webhooks/stripe', {}), env,
    { client: () => ({}), verify: async () => event })).status, 200);
  assert.equal(sqlite.prepare('SELECT redeemed_order_id FROM feedback_vouchers').get().redeemed_order_id, orderId);
  const reused = await checkoutRoute(makeRequest('/api/shipping/calculate', { country_code: 'US', postal_code: '10001', quantity: 1,
    email: body.email, voucher_code: code }), env, '/api/shipping/calculate', { quote: async () => totals });
  assert.equal(reused.status, 200);
  assert.equal((await reused.json()).voucher_invalid, true);
  sqlite.close();
});

test('Canadian postcodes are canonical before quote, payment, and saved BookVault address', async () => {
  const { sqlite, env } = fixture();
  const canadian = { ...body, country_code: 'CA', postal_code: 'k1a0b1' };
  const quoted = [];
  const deps = {
    quote: async (_env, country, postal) => { quoted.push([country, postal]); return totals; },
    payments: () => ({ paymentIntents: { create: async () => ({ id: 'pi_ca', client_secret: 'secret' }) } }),
  };
  const shipping = await checkoutRoute(makeRequest('/api/shipping/calculate', canadian), env,
    '/api/shipping/calculate', deps);
  assert.equal(shipping.status, 200);
  const payment = await checkoutRoute(makeRequest('/api/checkout/create-payment-intent', canadian), env,
    '/api/checkout/create-payment-intent', deps);
  assert.equal(payment.status, 200);
  assert.deepEqual(quoted, [['CA', 'K1A 0B1'], ['CA', 'K1A 0B1']]);
  assert.equal(sqlite.prepare('SELECT postal_code FROM orders').get().postal_code, 'K1A 0B1');
  const invalid = await checkoutRoute(makeRequest('/api/checkout/create-payment-intent',
    { ...canadian, postal_code: 'not-a-postcode' }), env, '/api/checkout/create-payment-intent', deps);
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).fields.postal_code, 'Enter a Canadian postal code in the format A1A 1A1.');
  const malformedCountry = await checkoutRoute(makeRequest('/api/checkout/create-payment-intent',
    { ...canadian, country_code: 123 }), env, '/api/checkout/create-payment-intent', deps);
  assert.equal(malformedCountry.status, 400);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 1);
  sqlite.close();
});

test('a four-digit French postcode is rejected before a quote or payment intent', async () => {
  const { sqlite, env } = fixture();
  let quoteCalls = 0;
  let paymentCalls = 0;
  const deps = {
    quote: async () => { quoteCalls++; return totals; },
    payments: () => ({ paymentIntents: { create: async () => { paymentCalls++; return { id: 'pi_fr', client_secret: 'secret' }; } } }),
  };
  const french = { ...body, country_code: 'FR', postal_code: '6930' };
  const quote = await checkoutRoute(makeRequest('/api/shipping/calculate', french), env,
    '/api/shipping/calculate', deps);
  assert.equal(quote.status, 400);
  assert.equal((await quote.json()).error, 'invalid_postal_code');
  const payment = await checkoutRoute(makeRequest('/api/checkout/create-payment-intent', french), env,
    '/api/checkout/create-payment-intent', deps);
  assert.equal(payment.status, 400);
  assert.equal((await payment.json()).fields.postal_code, 'Enter a French postal code with five digits.');
  assert.equal(quoteCalls, 0);
  assert.equal(paymentCalls, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 0);
  const valid = await checkoutRoute(makeRequest('/api/shipping/calculate', { ...french, postal_code: '06930' }), env,
    '/api/shipping/calculate', deps);
  assert.equal(valid.status, 200);
  assert.equal(quoteCalls, 1);
  sqlite.close();
});

test('a Dutch postcode requires four digits and two letters before quote or payment', async () => {
  const { sqlite, env } = fixture();
  let quoteCalls = 0;
  let paymentCalls = 0;
  const deps = {
    quote: async (_env, _country, postcode) => { quoteCalls++; assert.equal(postcode, '1234 AB'); return totals; },
    payments: () => ({ paymentIntents: { create: async () => { paymentCalls++; return { id: 'pi_nl', client_secret: 'secret' }; } } }),
  };
  const dutch = { ...body, country_code: 'NL', postal_code: '1234' };
  const quote = await checkoutRoute(makeRequest('/api/shipping/calculate', dutch), env,
    '/api/shipping/calculate', deps);
  assert.equal(quote.status, 400);
  assert.equal((await quote.json()).error, 'invalid_postal_code');
  const payment = await checkoutRoute(makeRequest('/api/checkout/create-payment-intent', dutch), env,
    '/api/checkout/create-payment-intent', deps);
  assert.equal(payment.status, 400);
  assert.equal((await payment.json()).fields.postal_code, 'Enter a Dutch postcode in the format 1234 AB.');
  assert.equal(quoteCalls, 0);
  assert.equal(paymentCalls, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 0);
  const valid = await checkoutRoute(makeRequest('/api/shipping/calculate', { ...dutch, postal_code: '1234ab' }), env,
    '/api/shipping/calculate', deps);
  assert.equal(valid.status, 200);
  assert.equal(quoteCalls, 1);
  sqlite.close();
});

test('Greenland postcode cannot be priced as Denmark or reach payment', async () => {
  const { sqlite, env } = fixture();
  let quoteCalls = 0;
  let paymentCalls = 0;
  const deps = {
    quote: async (_env, country, postcode) => {
      quoteCalls++;
      assert.equal(country, 'GL');
      assert.equal(postcode, '3900');
      return totals;
    },
    payments: () => ({ paymentIntents: { create: async () => { paymentCalls++; return { id: 'pi_gl', client_secret: 'secret' }; } } }),
  };
  const wrongCountry = { ...body, country_code: 'DK', city: 'Nuuk', postal_code: '3900' };
  const quote = await checkoutRoute(makeRequest('/api/shipping/calculate', wrongCountry), env,
    '/api/shipping/calculate', deps);
  assert.equal(quote.status, 400);
  assert.match((await quote.json()).message, /select Greenland/i);
  const payment = await checkoutRoute(makeRequest('/api/checkout/create-payment-intent', wrongCountry), env,
    '/api/checkout/create-payment-intent', deps);
  assert.equal(payment.status, 400);
  assert.match((await payment.json()).fields.postal_code, /select Greenland/i);
  assert.equal(quoteCalls, 0);
  assert.equal(paymentCalls, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 0);
  const correctCountry = await checkoutRoute(makeRequest('/api/shipping/calculate',
    { ...wrongCountry, country_code: 'GL' }), env, '/api/shipping/calculate', deps);
  assert.equal(correctCountry.status, 200);
  assert.equal(quoteCalls, 1);
  sqlite.close();
});

test('a signed-style paid webhook changes only the matching fully paid order', async () => {
  const { sqlite, env } = fixture();
  const create = await checkoutRoute(makeRequest('/api/checkout/create-payment-intent', body), env,
    '/api/checkout/create-payment-intent', {
      quote: async () => totals,
      payments: () => ({ paymentIntents: { create: async () => ({ id: 'pi_test_paid', client_secret: 'secret' }) } }),
    });
  const { order_id: orderId } = await create.json();
  const event = { type: 'payment_intent.succeeded', livemode: true, data: { object: {
    id: 'pi_test_paid', status: 'succeeded', amount: 8310, amount_received: 8310, currency: 'usd', metadata: { order_id: orderId },
  } } };
  const deps = { client: () => ({}), verify: async () => event };
  const first = await stripeWebhook(makeRequest('/api/webhooks/stripe', {}), env, deps);
  assert.equal(first.status, 200);
  assert.equal(sqlite.prepare('SELECT order_status FROM orders').get().order_status, 'PAYMENT_RECEIVED');
  const duplicate = await stripeWebhook(makeRequest('/api/webhooks/stripe', {}), env, deps);
  assert.equal(duplicate.status, 200);
  assert.equal(sqlite.prepare('SELECT order_status FROM orders').get().order_status, 'PAYMENT_RECEIVED');
  const forgedAmount = structuredClone(event);
  forgedAmount.data.object.amount_received = 1;
  const rejected = await stripeWebhook(makeRequest('/api/webhooks/stripe', {}), env,
    { client: () => ({}), verify: async () => forgedAmount });
  assert.equal(rejected.status, 500);
  assert.equal(sqlite.prepare('SELECT order_status FROM orders').get().order_status, 'PAYMENT_RECEIVED');
  sqlite.close();
});

test('a paid order receives one receipt and one BookVault DocRef submission', async () => {
  const { sqlite, env } = fixture();
  const create = await checkoutRoute(makeRequest('/api/checkout/create-payment-intent', body), env,
    '/api/checkout/create-payment-intent', {
      quote: async () => totals,
      payments: () => ({ paymentIntents: { create: async () => ({ id: 'pi_fulfill', client_secret: 'secret' }) } }),
    });
  const { order_id: orderId } = await create.json();
  sqlite.prepare(`UPDATE orders SET order_status='PAYMENT_RECEIVED', stripe_livemode=1,
    payment_received_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`).run(orderId);
  env.FULFILLMENT_ENABLED = 'true';
  env.BOOKVAULT_API_KEY = 'test-bookvault';
  env.BOOKVAULT_TITLE_ISBN = '9658364000016';
  env.RESEND_API_KEY = 'test-resend';
  env.RESEND_FROM_EMAIL = 'orders@example.test';
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push([String(url), options.method]);
    if (String(url).includes('frankfurter.dev')) return new Response(JSON.stringify({ base: 'GBP', quote: 'USD',
      rate: 1.3, date: new Date().toISOString().slice(0, 10) }));
    if (String(url).includes('/emails')) return new Response(JSON.stringify({ id: 'email-one' }));
    if (String(url).includes('DocRef=')) return new Response(JSON.stringify({ Message: 'Not found' }), { status: 404 });
    if (options.method === 'POST') return new Response(JSON.stringify({ PodRef: 12345, Status: 'Active' }));
    return new Response(JSON.stringify({ PodRef: 12345, DocRef: orderId, Status: 'Active', Progress: { Status: 'Created' } }));
  };
  try {
    assert.equal(await processPendingOrders(env), 1);
    const order = sqlite.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
    assert.equal(order.order_status, 'BOOKVAULT_ACCEPTED');
    assert.equal(order.bookvault_order_id, '12345');
    assert.ok(order.confirmation_email_sent_at);
    assert.equal(calls.filter(([, method]) => method === 'POST').length, 2);
    assert.equal(await processPendingOrders(env), 0);
  } finally {
    globalThis.fetch = originalFetch;
    sqlite.close();
  }
});
