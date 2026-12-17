(function () {
  const API_BASE_URL = window.RM_CONFIG.API_BASE_URL;
  const BOOK_PRICE_CENTS = 6500;

  function timeoutSignal(ms) {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      return AbortSignal.timeout(ms);
    }
    // Older browsers support AbortController but not AbortSignal.timeout.
    // Without this fallback, checkout setup fails synchronously before a
    // single request is made and Pay remains disabled.
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  }

  const form = document.getElementById('checkout-form');
  const submitButton = document.getElementById('submit-button');
  const madeToOrderNote = document.getElementById('made-to-order-note');
  const errorBanner = document.getElementById('form-error-banner');
  const countrySelect = document.getElementById('country_code');
  const postalInput = document.getElementById('postal_code');
  const quantityInput = document.getElementById('quantity');
  const voucherInput = document.getElementById('voucher_code');
  const voucherDiscountRow = document.getElementById('voucher-discount-row');
  const summaryVoucherDiscount = document.getElementById('summary-voucher-discount');
  const qtyDecreaseButton = document.getElementById('qty-decrease');
  const qtyIncreaseButton = document.getElementById('qty-increase');
  const summaryBookPrice = document.getElementById('summary-book-price');
  const summaryShipping = document.getElementById('summary-shipping');
  const shippingOptions = document.getElementById('shipping-options');
  const shippingUntrackedRow = document.getElementById('shipping-untracked-row');
  const shippingTrackedRow = document.getElementById('shipping-tracked-row');
  const shippingTrackingNote = document.getElementById('shipping-tracking-note');
  const shippingOriginNote = document.getElementById('shipping-origin-note');
  const summaryTotal = document.getElementById('summary-total');
  const summaryHint = document.getElementById('summary-hint');
  const quantityWarningBanner = document.getElementById('quantity-warning-banner');
  const qtyBooks = document.getElementById('qty-books');
  const QTY_ICON_MAX = 5; // beyond this many copies, show a "+N" badge instead of one icon per copy

  const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  form.email.addEventListener('input', () => {
    // Email only affects pricing when a voucher is present. Without one,
    // changing/autofilling email must not invalidate a valid shipping quote.
    if (voucherInput.value.trim()) { lastQuote = null; updateMadeToOrderNote(); clearTimeout(postalDebounceTimer); postalDebounceTimer = setTimeout(updateShipping, 500); }
  });
  const PHONE_REGEX = /^\+?[\d\s\-.()/]{6,35}$/;
  function canadianPostalCode(value) {
    const compact = String(value || '').toUpperCase().replace(/[\s-]/g, '');
    return /^[A-Z][0-9][A-Z][0-9][A-Z][0-9]$/.test(compact)
      ? `${compact.slice(0, 3)} ${compact.slice(3)}` : null;
  }
  // Field limits mirror BookVault's OrderAddress schema - see
  // backend/src/lib/validation.js and CLAUDE.md §64 for the source.
  const NAME_MAX = 200;
  const STREET1_MAX = 200;
  const STREET2_MAX = 250;
  const CITY_MAX = 99;
  const STATE_MAX = 200;
  const POSTAL_MAX = 99;
  const PHONE_MAX = 35;
  // Not a BookVault limit - a sane cap, matching backend/src/lib/validation.js.
  const QUANTITY_MIN = 1;
  const QUANTITY_MAX = 20;
  const SHIPPING_ORIGIN_NOTE_THRESHOLD_CENTS = 1200;

  let currentTotalCents = BOOK_PRICE_CENTS;
  let lastQuote = null;
  let shippingRequestSeq = 0;
  let postalDebounceTimer = null;
  let checkoutStartedTracked = false;
  let stripe = null;
  let elements = null;
  let stripeSetupInProgress = false;
  let stripeSetupGeneration = 0;
  let checkoutPaused = false;
  let lastShippingError = false;
  let shippingOption = 'auto';
  let recoverablePayment = null;

  const ctaSource = new URLSearchParams(window.location.search).get('cta_source') || '';
  const checkoutArrivalEvent = {
    header: 'checkout_arrival_header',
    primary_offer: 'checkout_arrival_primary',
    final_cta: 'checkout_arrival_final'
  }[ctaSource];
  RMAnalytics.track('checkout_view');
  if (checkoutArrivalEvent) RMAnalytics.track(checkoutArrivalEvent);
  if (window.RMMarketing) {
    const marketingCheckout = {
      value: BOOK_PRICE_CENTS / 100,
      currency: 'USD',
      content_ids: ['reality-manual-hardcover'],
      content_type: 'product'
    };
    if (checkoutArrivalEvent) marketingCheckout.cta_source = ctaSource;
    RMMarketing.track('InitiateCheckout', marketingCheckout);
  }
  // Fired once, on the first time the shopper actually touches the form -
  // distinct from checkout_view (just landing on the page) per CLAUDE.md §31.
  form.addEventListener('input', function trackCheckoutStarted() {
    if (checkoutStartedTracked) return;
    checkoutStartedTracked = true;
    RMAnalytics.track('checkout_started');
  }, { once: true });

  populateCountrySelect();
  for (const field of [form.street1, form.city, countrySelect, postalInput]) {
    field.addEventListener('input', updateMadeToOrderNote);
    field.addEventListener('change', updateMadeToOrderNote);
  }
  initializeStripe();

  function updateMadeToOrderNote() {
    madeToOrderNote.hidden = !(
      lastQuote &&
      lastQuote.countryCode === countrySelect.value &&
      lastQuote.postalCode === postalInput.value.trim() &&
      lastQuote.quantity === getQuantity() &&
      lastQuote.shippingOption === shippingOption &&
      lastQuote.voucherCode === voucherInput.value.trim().toUpperCase() &&
      (!lastQuote.voucherCode || lastQuote.email === form.email.value.trim()) &&
      form.street1.value.trim() && form.city.value.trim()
    );
  }

  function ensureStripeSdk() {
    if (typeof window.Stripe === 'function') return Promise.resolve();
    // The static script above can fail on a transient connection. Retry its
    // official URL once before asking the shopper to intervene.
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      let finished = false;
      const finish = (error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (error) { script.remove(); reject(error); } else resolve();
      };
      const timer = setTimeout(() => finish(new Error('stripe_sdk_timeout')), 8000);
      script.src = 'https://js.stripe.com/v3/';
      script.async = true;
      script.onload = () => finish(typeof window.Stripe === 'function' ? null : new Error('stripe_sdk_missing'));
      script.onerror = () => finish(new Error('stripe_sdk_load_failed'));
      document.head.appendChild(script);
    });
  }

  async function initializeStripe() {
    if (stripeSetupInProgress) return;
    stripeSetupInProgress = true;
    const generation = ++stripeSetupGeneration;
    submitButton.disabled = true;
    clearFormError();
    let setupStage = 'availability_request';
    try {
      const availability = await fetch(`${API_BASE_URL}/api/checkout/availability`, {
        cache: 'no-store', signal: timeoutSignal(10000),
      });
      setupStage = 'availability_response';
      if (!availability.ok) throw new Error('checkout_availability_unavailable');
      const availabilityState = await availability.json();
      checkoutPaused = !availabilityState.available;
      if (checkoutPaused) {
        showFormError(availabilityState.reason === 'first_edition_sold_out'
          ? 'The limited first edition is sold out. No payment has been taken.'
          : 'Orders are temporarily unavailable while we resolve a printer issue. No payment has been taken. Please check back later.', 'checkout_unavailable');
        submitButton.disabled = true;
        return;
      }
      setupStage = 'config_request';
      const response = await fetch(`${API_BASE_URL}/api/config/stripe`, {
        signal: timeoutSignal(10000),
      });
      setupStage = 'config_response';
      if (!response.ok) throw new Error('stripe_config_unavailable');
      const { publishable_key: publishableKey } = await response.json();
      if (!publishableKey || !publishableKey.startsWith('pk_')) throw new Error('stripe_config_invalid');

      setupStage = 'stripe_sdk_unavailable';
      await ensureStripeSdk();
      setupStage = 'stripe_setup';
      stripe = window.Stripe(publishableKey);
      elements = stripe.elements({
        mode: 'payment',
        amount: BOOK_PRICE_CENTS,
        currency: 'usd',
        // Matches the server's payment_method_types. `card` gives customers
        // ordinary cards plus eligible Apple Pay / Google Pay wallets; `link`
        // adds Link and its eligible Instant Bank Payments funding source.
        // We intentionally do not expose the rest of the Dashboard catalogue.
        paymentMethodTypes: ['card', 'link'],
        appearance: {
          theme: 'night',
          variables: {
            colorPrimary: '#c9a24d',
            colorBackground: '#14100b',
            colorText: '#ece4d5',
            colorTextSecondary: '#a2957e',
            colorDanger: '#e2685f',
            fontFamily: 'Archivo, system-ui, sans-serif',
            borderRadius: '0px',
          },
          rules: {
            '.Input': { border: '1px solid #2a2318', boxShadow: 'none' },
            '.Input:focus': { border: '1px solid #c9a24d', boxShadow: 'none' },
          },
        },
      });
      const paymentElement = elements.create('payment');
      setupStage = 'element_mount';
      paymentElement.mount('#payment-element');
      paymentElement.on('ready', () => {
        if (generation === stripeSetupGeneration) submitButton.disabled = checkoutPaused;
      });
    } catch (err) {
      showFormError('Secure payment options could not be loaded. Try again below; if it still fails, refresh the page.', `payment_config_error:${setupStage}`);
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'btn';
      retry.textContent = 'Retry secure payment';
      retry.style.marginTop = '0.75rem';
      retry.addEventListener('click', () => {
        document.getElementById('payment-element').replaceChildren();
        stripe = null;
        elements = null;
        initializeStripe();
      });
      errorBanner.appendChild(retry);
    } finally {
      stripeSetupInProgress = false;
    }
  }

  function populateCountrySelect() {
    const priorityGroup = document.createElement('optgroup');
    priorityGroup.label = 'Popular destinations';
    window.RM_PRIORITY_COUNTRIES.forEach(([code, name]) => {
      priorityGroup.appendChild(new Option(name, code));
    });

    const otherGroup = document.createElement('optgroup');
    otherGroup.label = 'Other destinations (shipping calculated at checkout)';
    [...window.RM_OTHER_COUNTRIES].sort((a, b) => a[1].localeCompare(b[1])).forEach(([code, name]) => {
      otherGroup.appendChild(new Option(name, code));
    });

    countrySelect.appendChild(new Option('Select a country', '', true, true));
    countrySelect.options[0].disabled = true;
    countrySelect.appendChild(priorityGroup);
    countrySelect.appendChild(otherGroup);

    countrySelect.addEventListener('change', () => { shippingOption = 'auto'; shippingOptions.hidden = true; updateShipping(); });
    shippingOptions.addEventListener('change', (event) => {
      if (!event.target.matches('input[name="shipping_option"]')) return;
      shippingOption = event.target.value;
      updateShipping();
    });

    // Shipping is quoted live against BookVault for the exact country +
    // postcode + quantity (see backend/src/services/bookvaultService.js -
    // quantity matters here because BookVault's quote is weight-based), so
    // a postcode edit needs to re-trigger it too, not just a country
    // change. Debounced so we're not firing a request per keystroke.
    postalInput.addEventListener('input', () => {
      lastQuote = null;
      updateMadeToOrderNote();
      shippingOriginNote.hidden = true;
      clearTimeout(postalDebounceTimer);
      postalDebounceTimer = setTimeout(updateShipping, 500);
    });
    postalInput.addEventListener('change', () => {
      // Some mobile autofill paths emit change/blur but not input.
      if (lastQuote?.postalCode === postalInput.value.trim() &&
          lastQuote.countryCode === countrySelect.value) return;
      clearTimeout(postalDebounceTimer);
      updateShipping();
    });
    postalInput.addEventListener('blur', () => {
      if (countrySelect.value !== 'CA') return;
      const formatted = canadianPostalCode(postalInput.value);
      if (formatted && postalInput.value !== formatted) {
        postalInput.value = formatted;
        updateShipping();
      }
    });

    qtyDecreaseButton.addEventListener('click', () => setQuantity(getQuantity() - 1));
    qtyIncreaseButton.addEventListener('click', () => setQuantity(getQuantity() + 1));
    quantityInput.addEventListener('change', () => setQuantity(getQuantity()));
    voucherInput.addEventListener('change', updateShipping);
    voucherInput.addEventListener('input', () => {
      lastQuote = null;
      updateMadeToOrderNote();
      clearTimeout(postalDebounceTimer);
      postalDebounceTimer = setTimeout(updateShipping, 500);
    });

    renderQtyBooks(getQuantity());
  }

  // One small book icon per copy, up to QTY_ICON_MAX - beyond that a "+N"
  // badge instead of letting the row grow without bound.
  function renderQtyBooks(quantity) {
    qtyBooks.innerHTML = '';
    const iconCount = Math.min(quantity, QTY_ICON_MAX);

    for (let i = 0; i < iconCount; i += 1) {
      const icon = document.createElement('img');
      icon.className = 'qty-book-icon';
      icon.src = 'img/placeholder/reality-manual-edition-thumbnail.svg';
      icon.alt = '';
      icon.setAttribute('aria-hidden', 'true');
      qtyBooks.appendChild(icon);
    }

    if (quantity > QTY_ICON_MAX) {
      const more = document.createElement('span');
      more.className = 'qty-book-more';
      more.textContent = `+${quantity - QTY_ICON_MAX}`;
      qtyBooks.appendChild(more);
    }
  }

  function getQuantity() {
    const n = Math.round(Number(quantityInput.value));
    if (!Number.isFinite(n)) return QUANTITY_MIN;
    return Math.min(QUANTITY_MAX, Math.max(QUANTITY_MIN, n));
  }

  function setQuantity(n) {
    const clamped = Math.min(QUANTITY_MAX, Math.max(QUANTITY_MIN, Math.round(n) || QUANTITY_MIN));
    quantityInput.value = clamped;
    shippingOption = 'auto';
    shippingOptions.hidden = true;
    lastQuote = null;
    updateMadeToOrderNote();
    voucherDiscountRow.hidden = true;
    // Immediate client-side estimate - updateShipping() below then confirms
    // the real (server-authoritative) number once BookVault responds,
    // including whether this quantity triggers the upgraded-shipping
    // warning below.
    summaryBookPrice.textContent = formatCents(BOOK_PRICE_CENTS * clamped);
    quantityWarningBanner.hidden = true;
    renderQtyBooks(clamped);
    updateShipping();
  }

  function trackQuoteState(code) {
    RMAnalytics.track('checkout_quote_state', {
      country: /^[A-Z]{2}$/.test(countrySelect.value) ? countrySelect.value : '',
      error_code: code,
    });
  }

  async function updateShipping() {
    const requestId = ++shippingRequestSeq;
    lastQuote = null;
    updateMadeToOrderNote();
    lastShippingError = false;
    shippingOriginNote.hidden = true;
    voucherDiscountRow.hidden = true;
    const countryCode = countrySelect.value;
    const postalCode = postalInput.value.trim();
    const quantity = getQuantity();
    const email = form.email.value.trim();
    const voucherCode = voucherInput.value.trim().toUpperCase();
    const selectedShippingOption = shippingOption;
    const inputsChanged = () => countryCode !== countrySelect.value ||
      postalCode !== postalInput.value.trim() || quantity !== getQuantity() ||
      selectedShippingOption !== shippingOption ||
      (voucherCode && email !== form.email.value.trim()) ||
      voucherCode !== voucherInput.value.trim().toUpperCase();
    const retryChangedQuote = () => {
      // Mobile autofill may change fields without dispatching `input`.
      trackQuoteState('stale_retry');
      summaryShipping.textContent = 'Updating…';
      clearTimeout(postalDebounceTimer);
      postalDebounceTimer = setTimeout(updateShipping, 300);
    };
    if (!countryCode || !postalCode) {
      shippingOptions.hidden = true;
      summaryShipping.textContent = 'Enter address';
      summaryTotal.textContent = '-';
      trackQuoteState('needs_postcode');
      return;
    }
    if (countryCode === 'DK' && /^39\d{2}$/.test(postalCode)) {
      shippingOptions.hidden = true;
      summaryShipping.textContent = 'Select Greenland';
      summaryTotal.textContent = '-';
      showFormError('This postcode is in Greenland. Select Greenland as the delivery country.');
      trackQuoteState('needs_country_correction');
      return;
    }
    if (countryCode === 'NL' && !/^[1-9]\d{3} ?[A-Za-z]{2}$/.test(postalCode)) {
      shippingOptions.hidden = true;
      summaryShipping.textContent = 'Check postcode';
      summaryTotal.textContent = '-';
      trackQuoteState('needs_postcode');
      return;
    }
    summaryShipping.textContent = 'Calculating…';
    summaryTotal.textContent = '-';
    trackQuoteState('requested');

    let quoteStatus = null;
    try {
      const res = await fetch(`${API_BASE_URL}/api/shipping/calculate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: timeoutSignal(20000),
        body: JSON.stringify({ country_code: countryCode, postal_code: postalCode, quantity,
          shipping_option: selectedShippingOption,
          email, voucher_code: voucherCode }),
      });
      quoteStatus = res.status;
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || 'We could not calculate shipping for that address.');

      // A slower request that resolves after a newer one has already
      // landed would otherwise clobber it with stale numbers.
      if (requestId !== shippingRequestSeq) return;
      if (inputsChanged()) return retryChangedQuote();
      applyQuote(data, { countryCode, postalCode, quantity, email, voucherCode, shippingOption: selectedShippingOption });
      trackQuoteState('applied');
      clearFormError();
    } catch (err) {
      if (requestId !== shippingRequestSeq) return;
      if (inputsChanged()) return retryChangedQuote();
      lastShippingError = true;
      trackQuoteState('failed');
      summaryShipping.textContent = 'Unavailable';
      summaryTotal.textContent = '-';
      quantityWarningBanner.hidden = true;
      voucherDiscountRow.hidden = true;
      const quoteErrorCode = quoteStatus && quoteStatus < 500 ? 'shipping_quote_rejected' :
        quoteStatus ? 'shipping_quote_failed:server' :
        (err.name === 'TimeoutError' || err.name === 'AbortError') ? 'shipping_quote_failed:timeout' :
        'shipping_quote_failed:network';
      showFormError(err.message || 'We could not calculate shipping for that address. Please check the country and postal code.', quoteErrorCode);
      if (quoteErrorCode !== 'shipping_quote_rejected') {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'btn';
        retry.textContent = 'Retry shipping price';
        retry.style.marginTop = '0.75rem';
        retry.addEventListener('click', updateShipping);
        errorBanner.appendChild(retry);
      }
    }
  }

  function applyQuote(data, address) {
    currentTotalCents = data.total_price_cents;
    // A supplier tariff change can make a prior untracked selection more
    // expensive than tracked. Keep the form state aligned with the safe
    // service returned by the server before the customer pays.
    if (address.shippingOption === 'untracked' && data.shipping_option === 'tracked') {
      shippingOption = 'tracked';
      address.shippingOption = 'tracked';
    }
    lastQuote = { ...address, totalPriceCents: data.total_price_cents, voucherInvalid: Boolean(data.voucher_invalid) };
    updateMadeToOrderNote();
    const voucherField = form.querySelector('[data-field="voucher_code"]');
    if (voucherField) {
      voucherField.classList.remove('has-error');
      voucherField.querySelector('.field-error').textContent = '';
    }
    if (data.voucher_invalid) {
      setFieldError('voucher_code', 'This code was not applied. You can correct it or continue at the full price shown below.');
    }
    summaryBookPrice.textContent = formatCents(data.book_subtotal_cents);
    voucherDiscountRow.hidden = !data.voucher_discount_cents;
    summaryVoucherDiscount.textContent = '−' + formatCents(data.voucher_discount_cents || 0);
    summaryShipping.textContent = formatCents(data.shipping_price_cents);
    const options = Array.isArray(data.shipping_options) ? data.shipping_options : [];
    const untracked = options.find((option) => option.option === 'untracked');
    const tracked = options.find((option) => option.option === 'tracked');
    shippingUntrackedRow.hidden = !untracked;
    shippingTrackedRow.hidden = !tracked;
    if (untracked) document.getElementById('shipping-untracked-price').textContent = formatCents(untracked.priceCents);
    if (tracked) document.getElementById('shipping-tracked-price').textContent = formatCents(tracked.priceCents);
    const selected = shippingOptions.querySelector(`input[value="${data.shipping_option}"]`);
    if (selected) selected.checked = true;
    shippingTrackingNote.textContent = data.shipping_option === 'untracked'
      ? 'Untracked shipping has no tracking updates or delivery confirmation. Select tracked shipping above if you prefer to follow your parcel.'
      : 'Tracked shipping lets you follow the parcel after dispatch.';
    shippingOptions.hidden = !options.length;
    shippingOriginNote.hidden = data.shipping_price_cents <= SHIPPING_ORIGIN_NOTE_THRESHOLD_CENTS;
    summaryTotal.textContent = formatCents(data.total_price_cents);
    summaryHint.style.display = 'none';
    if (data.shipping_upgraded) {
      quantityWarningBanner.textContent = `Ordering ${address.quantity} copies no longer qualifies for the cheapest shipping service. A pricier, faster courier is used instead, which is why shipping costs more per copy than a smaller order.`;
      quantityWarningBanner.hidden = false;
    } else {
      quantityWarningBanner.hidden = true;
    }
    submitButton.textContent = `Pay ${formatCents(data.total_price_cents)}`;
    if (elements) elements.update({ amount: currentTotalCents });
  }

  function quoteMatches(values) {
    return lastQuote && lastQuote.countryCode === values.country_code &&
      lastQuote.postalCode === values.postal_code.trim() &&
      lastQuote.quantity === values.quantity &&
      lastQuote.shippingOption === values.shipping_option &&
      (!values.voucher_code || lastQuote.email === values.email.trim()) &&
      lastQuote.voucherCode === values.voucher_code;
  }

  function formatCents(cents) {
    return `$${(cents / 100).toFixed(2)}`;
  }

  function safeStripeDiagnostic(error) {
    const diagnostic = {};
    if (['api_error', 'api_connection_error', 'invalid_request_error', 'idempotency_error'].includes(error?.type)) {
      diagnostic.stripe_error_type = error.type;
    }
    // Only machine-readable Stripe identifiers and parameter names may leave
    // the browser. Never send Stripe's free-text message or payment details.
    if (/^[a-z][a-z0-9_]{0,63}$/.test(error?.code || '')) diagnostic.stripe_error_code = error.code;
    if (/^(?:amount|currency|client_secret|return_url|payment_method(?:_data|_options|_types)?|mandate_data|setup_future_usage|confirm)(?:\[[a-z_]{1,32}\]){0,4}$/.test(error?.param || '')) {
      diagnostic.stripe_error_param = error.param;
    }
    const requestId = error?.request_id || error?.requestId;
    if (/^req_[A-Za-z0-9]{8,64}$/.test(requestId || '')) diagnostic.stripe_request_id = requestId;
    return diagnostic;
  }

  function showFormError(message, code, orderId = null, diagnostic = null) {
    errorBanner.textContent = message;
    errorBanner.classList.add('visible');
    // Never send names, emails, phone numbers, addresses, postcodes, voucher
    // codes, or provider-supplied error text to form telemetry.
    if (code) {
      const event = {
        country: /^[A-Z]{2}$/.test(countrySelect.value) ? countrySelect.value : '',
        error_code: code,
      };
      if (code.startsWith('payment_uncertain:') && orderId) event.order_id = orderId;
      if (diagnostic && (code.startsWith('payment_uncertain:confirm_non_card_error_') ||
          code === 'payment_element_error:integration')) Object.assign(event, diagnostic);
      RMAnalytics.track('checkout_form_error', event);
    }
  }

  function showPaymentUncertain(confirmationUrl, orderId, reason, diagnostic = null) {
    showFormError('We cannot confirm your payment yet. Please do not pay again. Check your order status here, and watch your email for an update.', `payment_uncertain:${reason}`, orderId, diagnostic);
    const link = document.createElement('a');
    link.href = confirmationUrl;
    link.textContent = 'Check order status';
    link.style.cssText = 'display:block;margin-top:0.5rem;text-decoration:underline';
    errorBanner.appendChild(link);
    submitButton.disabled = true;
    submitButton.textContent = 'Check order status above';
  }

  async function reconcilePaymentBeforeWarning(confirmationUrl, orderResponse, reason, valuesFingerprint, quotedTotalCents, diagnostic = null) {
    // Stripe may time out in this browser after its webhook has already
    // confirmed payment. Check our own order record before telling a paid
    // customer that their payment is uncertain.
    const orderId = orderResponse.order_id;
    submitButton.textContent = 'Checking payment status…';
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await fetch(`${API_BASE_URL}/api/orders/${encodeURIComponent(orderId)}/status`, {
          cache: 'no-store', signal: timeoutSignal(8000),
        });
        if (response.ok) {
          const order = await response.json();
          if (['PAYMENT_RECEIVED', 'FULFILLMENT_RETRY', 'BOOKVAULT_ACCEPTED', 'SHIPPED'].includes(order.order_status)) {
            window.location.assign(confirmationUrl);
            return;
          }
        }
      } catch { /* A failed status check must never authorize another charge. */ }
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    // The webhook may still be late. Stripe's own read-only status can
    // distinguish an unstarted attempt from a payment that might complete.
    // Reuse the same PaymentIntent on retry; never create another order here.
    try {
      const result = await withTimeout(stripe.retrievePaymentIntent(orderResponse.client_secret), 8000);
      const intent = result && result.paymentIntent;
      if (intent?.status === 'succeeded') {
        window.location.assign(confirmationUrl);
        return;
      }
      if (intent?.status === 'requires_payment_method' && Number(intent.amount_received || 0) === 0) {
        recoverablePayment = { orderResponse, valuesFingerprint, quotedTotalCents };
        showFormError('Your payment did not complete. You can try again securely with this same order; no second order will be created.',
          `payment_uncertain:${reason}`, orderId, diagnostic);
        submitButton.disabled = false;
        submitButton.textContent = 'Try secure payment again';
        return;
      }
    } catch { /* If Stripe cannot confirm its state, keep payment locked. */ }
    recoverablePayment = null;
    showPaymentUncertain(confirmationUrl, orderId, reason, diagnostic);
  }

  function withTimeout(promise, milliseconds) {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('payment_step_timeout')), milliseconds); }),
    ]).finally(() => clearTimeout(timer));
  }

  function clearFormError() {
    errorBanner.textContent = '';
    errorBanner.classList.remove('visible');
  }

  function clearFieldErrors() {
    document.querySelectorAll('.field').forEach((el) => {
      el.classList.remove('has-error');
      const errEl = el.querySelector('.field-error');
      if (errEl) errEl.textContent = '';
    });
  }

  function setFieldError(fieldName, message) {
    const el = form.querySelector(`[data-field="${fieldName}"]`);
    if (!el) return;
    el.classList.add('has-error');
    el.querySelector('.field-error').textContent = message;
  }

  function validateClientSide(values) {
    const errors = {};

    if (!values.customer_name.trim()) errors.customer_name = 'Full name is required.';
    else if (values.customer_name.length > NAME_MAX) errors.customer_name = `Must be ${NAME_MAX} characters or fewer.`;

    if (!EMAIL_REGEX.test(values.email.trim())) errors.email = 'A valid email address is required.';

    if (!PHONE_REGEX.test(values.phone.trim()) || values.phone.trim().length > PHONE_MAX) {
      errors.phone = 'A valid phone number is required.';
    }

    if (!values.country_code) errors.country_code = 'Please select a country.';

    if (!values.street1.trim()) errors.street1 = 'Street address is required.';
    else if (values.street1.length > STREET1_MAX) errors.street1 = `Must be ${STREET1_MAX} characters or fewer.`;

    if (values.street2 && values.street2.length > STREET2_MAX) errors.street2 = `Must be ${STREET2_MAX} characters or fewer.`;

    if (!values.city.trim()) errors.city = 'City is required.';
    else if (values.city.length > CITY_MAX) errors.city = `Must be ${CITY_MAX} characters or fewer.`;

    if (values.state && values.state.length > STATE_MAX) errors.state = `Must be ${STATE_MAX} characters or fewer.`;

    if (!values.postal_code.trim()) errors.postal_code = 'Postal/ZIP code is required.';
    else if (values.postal_code.length > POSTAL_MAX) errors.postal_code = `Must be ${POSTAL_MAX} characters or fewer.`;
    else if (values.country_code === 'CA' && !canadianPostalCode(values.postal_code)) {
      errors.postal_code = 'Enter a Canadian postal code in the format A1A 1A1.';
    } else if (values.country_code === 'FR' && !/^\d{5}$/.test(values.postal_code.trim())) {
      errors.postal_code = 'Enter a French postal code with five digits.';
    } else if (values.country_code === 'GR' && !/^\d{3} ?\d{2}$/.test(values.postal_code.trim())) {
      errors.postal_code = 'Enter a Greek postcode with five digits, such as 123 45.';
    } else if (values.country_code === 'NL' && !/^[1-9]\d{3} ?[A-Za-z]{2}$/.test(values.postal_code.trim())) {
      errors.postal_code = 'Enter a Dutch postcode in the format 1234 AB.';
    }

    return errors;
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (checkoutPaused) return;
    clearFormError();
    clearFieldErrors();

    if (countrySelect.value === 'CA') {
      const formatted = canadianPostalCode(postalInput.value);
      if (formatted) postalInput.value = formatted;
    }

    const values = {
      customer_name: form.customer_name.value,
      email: form.email.value,
      phone: form.phone.value,
      country_code: form.country_code.value,
      street1: form.street1.value,
      street2: form.street2.value,
      city: form.city.value,
      state: form.state.value,
      postal_code: form.postal_code.value,
      quantity: getQuantity(),
      shipping_option: shippingOption,
      voucher_code: voucherInput.value.trim().toUpperCase(),
    };

    const clientErrors = validateClientSide(values);
    if (Object.keys(clientErrors).length > 0) {
      Object.entries(clientErrors).forEach(([field, message]) => setFieldError(field, message));
      showFormError('Please correct the highlighted fields.', 'field_validation');
      return;
    }

    if (!quoteMatches(values)) await updateShipping();
    if (!quoteMatches(values)) {
      if (!lastShippingError) showFormError('We could not confirm the current shipping price. Please try again.', 'shipping_quote_missing');
      return;
    }
    if (lastQuote.voucherInvalid) {
      setFieldError('voucher_code', 'This code was not applied. You can correct it or continue at the full price shown below.');
    }
    const valuesFingerprint = JSON.stringify(values);
    if (recoverablePayment && (recoverablePayment.valuesFingerprint !== valuesFingerprint ||
        recoverablePayment.quotedTotalCents !== currentTotalCents)) {
      showFormError('Your order details changed after the payment interruption. Please restore the previous details to retry this order, or contact support before starting a new one.',
        'checkout_quote_changed');
      return;
    }

    submitButton.disabled = true;
    submitButton.textContent = 'Processing…';

    let submitError;
    try {
      ({ error: submitError } = await withTimeout(elements.submit(), 30000));
    } catch {
      showFormError('Secure payment did not respond. No payment has been started. Please refresh this page and try again.', 'payment_element_timeout');
      submitButton.disabled = false;
      submitButton.textContent = `Pay ${formatCents(currentTotalCents)}`;
      return;
    }
    if (submitError) {
      // Record only Stripe's fixed error class, never its message or card data.
      // This distinguishes a form validation problem from a provider or
      // integration failure without exposing the shopper's payment details.
      const errorClass = {
        validation_error: 'validation',
        card_error: 'card',
        api_error: 'provider',
        invalid_request_error: 'integration',
      }[submitError.type];
      showFormError(submitError.message || 'Please check your payment details.',
        errorClass ? `payment_element_error:${errorClass}` : 'payment_element_error',
        null, errorClass === 'integration' ? safeStripeDiagnostic(submitError) : null);
      submitButton.disabled = false;
      submitButton.textContent = `Pay ${formatCents(currentTotalCents)}`;
      return;
    }

    let orderResponse = recoverablePayment?.orderResponse;
    if (!orderResponse) try {
      const res = await fetch(`${API_BASE_URL}/api/checkout/create-payment-intent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: timeoutSignal(20000),
        body: JSON.stringify({ ...values, voucher_code: lastQuote.voucherInvalid ? '' : values.voucher_code,
          quoted_total_price_cents: lastQuote.totalPriceCents,
          attribution: RMAnalytics.getCheckoutAttribution() }),
      });
      orderResponse = await res.json();

      if (!res.ok) {
        if (res.status === 409 && orderResponse.error === 'shipping_quote_changed') {
          if (values.country_code === countrySelect.value &&
              values.postal_code.trim() === postalInput.value.trim() &&
              values.quantity === getQuantity() && values.shipping_option === shippingOption) {
            applyQuote({ ...orderResponse, voucher_invalid: lastQuote.voucherInvalid }, {
              countryCode: values.country_code,
              postalCode: values.postal_code.trim(),
              quantity: values.quantity,
              email: values.email.trim(), voucherCode: values.voucher_code,
              shippingOption: values.shipping_option,
            });
          } else {
            await updateShipping();
          }
        }
        if (orderResponse.fields) {
          Object.entries(orderResponse.fields).forEach(([field, message]) => setFieldError(field, message));
        }
        showFormError(orderResponse.message || 'We could not process your order. Please review your details.',
          res.status === 409 ? 'checkout_quote_changed' : res.status >= 500 ? 'checkout_server_error' : 'checkout_rejected');
        submitButton.disabled = orderResponse.error === 'first_edition_sold_out';
        submitButton.textContent = `Pay ${formatCents(currentTotalCents)}`;
        return;
      }
      if (orderResponse.total_price_cents !== currentTotalCents || !quoteMatches(values)) {
        showFormError('Your shipping details changed during checkout. Please review the total and try again.', 'checkout_quote_changed');
        submitButton.disabled = false;
        submitButton.textContent = `Pay ${formatCents(currentTotalCents)}`;
        return;
      }
    } catch (err) {
      showFormError('We could not reach the server. Please check your connection and try again.', 'checkout_server_error');
      submitButton.disabled = false;
      submitButton.textContent = `Pay ${formatCents(currentTotalCents)}`;
      return;
    }

    const confirmationUrl = new URL(
      `confirmation.html?order=${orderResponse.order_id}`,
      window.location.href
    ).toString();

    RMAnalytics.track('payment_submitted', { order_id: orderResponse.order_id });

    let confirmError;
    try {
      ({ error: confirmError } = await withTimeout(stripe.confirmPayment({
        elements,
        clientSecret: orderResponse.client_secret,
        confirmParams: { return_url: confirmationUrl },
      }), 35000));
    } catch (error) {
      await reconcilePaymentBeforeWarning(confirmationUrl, orderResponse,
        error?.message === 'payment_step_timeout' ? 'confirm_timeout' : 'confirm_exception',
        valuesFingerprint, currentTotalCents);
      return;
    }

    if (confirmError) {
      if (!['card_error', 'validation_error'].includes(confirmError.type)) {
        const safeClass = ({ api_error: 'provider', api_connection_error: 'provider',
          invalid_request_error: 'integration' })[confirmError.type] || 'other';
        await reconcilePaymentBeforeWarning(confirmationUrl, orderResponse, `confirm_non_card_error_${safeClass}`,
          valuesFingerprint, currentTotalCents, safeStripeDiagnostic(confirmError));
        return;
      }
      recoverablePayment = null;
      showFormError(confirmError.message || 'Your payment could not be completed. Please try again.', 'payment_declined');
      submitButton.disabled = false;
      submitButton.textContent = `Pay ${formatCents(currentTotalCents)}`;
    }
    // On success, Stripe redirects the browser to confirmationUrl itself.
  });
})();
