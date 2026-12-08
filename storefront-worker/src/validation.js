// Keep the Worker checkout contract aligned with backend/src/lib/validation.js.
const limits = { customer_name: 200, email: 120, phone: 35, street1: 200, street2: 250, city: 99, state: 200, postal_code: 99 };

export function normalizeQuantity(value) {
  if (value === undefined || value === null || value === '') return 1;
  const count = Number(value);
  return Number.isInteger(count) && count >= 1 && count <= 20 ? count : null;
}

// BookVault's /Countries format for Canada includes a mandatory space.
// /Dispatch will quote a six-character value, but /Order rejects it.
export function normalizePostalCode(country, value) {
  if (typeof value !== 'string') return null;
  const postal = value.trim();
  const code = String(country).trim().toUpperCase();
  if (code === 'FR') return /^\d{5}$/.test(postal) ? postal : null;
  // Greek addresses display five digits as three, a space, then two.
  // /Dispatch may quote an unspaced code while /Order rejects it.
  if (code === 'GR') {
    const parts = /^(\d{3}) ?(\d{2})$/.exec(postal);
    return parts ? `${parts[1]} ${parts[2]}` : null;
  }
  if (code === 'NL') {
    const parts = /^([1-9]\d{3}) ?([A-Z]{2})$/.exec(postal.toUpperCase());
    return parts ? `${parts[1]} ${parts[2]}` : null;
  }
  // Greenland uses 39xx postcodes, but is a separate carrier destination
  // from Denmark. A Danish quote can succeed for 3900 and fail after print.
  if (code === 'DK' && /^39\d{2}$/.test(postal)) return null;
  if (code !== 'CA') return postal || null;
  const compact = postal.toUpperCase().replace(/[\s-]/g, '');
  return /^[A-Z][0-9][A-Z][0-9][A-Z][0-9]$/.test(compact)
    ? `${compact.slice(0, 3)} ${compact.slice(3)}` : null;
}

export function validateCheckoutInput(body = {}) {
  const errors = {};
  for (const [name, max] of Object.entries(limits)) {
    const value = body[name];
    if (name === 'street2' || name === 'state') {
      if (value != null && typeof value !== 'string') errors[name] = `${name} must be text.`;
    } else if (typeof value !== 'string' || !value.trim()) {
      errors[name] = `${name} is required.`;
    }
    if (typeof value === 'string' && value.trim().length > max) errors[name] = `${name} must be ${max} characters or fewer.`;
  }
  if (typeof body.email === 'string' && body.email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email.trim())) errors.email = 'A valid email address is required.';
  if (typeof body.phone === 'string' && body.phone.trim() && !/^\+?[\d\s\-.()/]{6,35}$/.test(body.phone.trim())) errors.phone = 'A valid phone number is required.';
  if (typeof body.country_code !== 'string' || !/^[A-Z]{2}$/.test(body.country_code.trim())) errors.country_code = 'Please select a valid country.';
  if (!errors.postal_code && typeof body.country_code === 'string' && body.country_code.trim().toUpperCase() === 'CA' &&
      !normalizePostalCode('CA', body.postal_code)) {
    errors.postal_code = 'Enter a Canadian postal code in the format A1A 1A1.';
  }
  if (!errors.postal_code && typeof body.country_code === 'string' && body.country_code.trim().toUpperCase() === 'FR' &&
      !normalizePostalCode('FR', body.postal_code)) {
    errors.postal_code = 'Enter a French postal code with five digits.';
  }
  if (!errors.postal_code && typeof body.country_code === 'string' && body.country_code.trim().toUpperCase() === 'GR' &&
      !normalizePostalCode('GR', body.postal_code)) {
    errors.postal_code = 'Enter a Greek postcode with five digits, such as 123 45.';
  }
  if (!errors.postal_code && typeof body.country_code === 'string' && body.country_code.trim().toUpperCase() === 'NL' &&
      !normalizePostalCode('NL', body.postal_code)) {
    errors.postal_code = 'Enter a Dutch postcode in the format 1234 AB.';
  }
  if (!errors.postal_code && typeof body.country_code === 'string' && body.country_code.trim().toUpperCase() === 'DK' &&
      /^39\d{2}$/.test(body.postal_code.trim())) {
    errors.postal_code = 'This postcode is in Greenland. Select Greenland as the delivery country.';
  }
  if (normalizeQuantity(body.quantity) === null) errors.quantity = 'Quantity must be a whole number between 1 and 20.';
  if (body.review_request_opt_in !== undefined && typeof body.review_request_opt_in !== 'boolean') errors.review_request_opt_in = 'Review email preference must be true or false.';
  if (body.review_request_opt_out !== undefined && typeof body.review_request_opt_out !== 'boolean') errors.review_request_opt_out = 'Review email preference must be true or false.';
  if (body.review_request_opt_in !== undefined && body.review_request_opt_out !== undefined) errors.review_request_opt_out = 'Choose only one review email preference.';
  return errors;
}

export function normalizeOrderAttribution(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const clean = (value, max = 120) => String(value == null ? '' : value).replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, max);
  const touch = (value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    let referrerHost = '';
    try {
      const url = new URL(value.referrer);
      if (['http:', 'https:'].includes(url.protocol)) referrerHost = clean(url.hostname.toLowerCase(), 180);
    } catch { /* No referrer. */ }
    const captured = Date.parse(value.captured_at);
    return {
      source: clean(value.utm_source), medium: clean(value.utm_medium),
      campaign: clean(value.utm_campaign), content: clean(value.utm_content),
      referrer_host: referrerHost,
      captured_at: Number.isFinite(captured) ? new Date(captured).toISOString() : null,
    };
  };
  const first = touch(input.first);
  const lastTagged = touch(input.last_tagged);
  return first || lastTagged ? JSON.stringify({ first, last_tagged: lastTagged?.source ? lastTagged : null }) : null;
}
