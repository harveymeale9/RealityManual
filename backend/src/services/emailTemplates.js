const faceRevealEmailHtml = require('./faceRevealEmail.generated');

const BRAND = Object.freeze({
  ink: '#0e0b07',
  surface: '#17120c',
  ivory: '#f0e7d8',
  soft: '#b9aa92',
  gold: '#c9a24d',
  border: '#3b3020',
});

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function firstName(fullName) {
  return String(fullName || 'there').trim().split(/\s+/)[0] || 'there';
}

function formatMoney(cents, currency = 'usd') {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: String(currency).toUpperCase(),
  }).format(Number(cents || 0) / 100);
}

function addressLines(order) {
  return [
    order.customer_name,
    order.street1,
    order.street2,
    [order.city, order.state, order.postal_code].filter(Boolean).join(', '),
    order.country_name || order.country,
  ].filter(Boolean).map(String);
}

function positiveDeliveryDays(value) {
  const days = Number(value);
  return Number.isInteger(days) && days > 0 ? days : null;
}

function deliveryEstimate(order, shipment) {
  const minDays = positiveDeliveryDays(
    shipment.minDeliveryDays ?? shipment.min_delivery_days ?? order.shipping_min_delivery_days,
  );
  const maxDays = positiveDeliveryDays(
    shipment.maxDeliveryDays ?? shipment.max_delivery_days ?? order.shipping_max_delivery_days,
  );

  if (minDays && maxDays && minDays !== maxDays) {
    return `${minDays} to ${maxDays} working days after dispatch`;
  }
  if (minDays || maxDays) {
    return `approximately ${minDays || maxDays} working days after dispatch`;
  }
  return null;
}

function dispatchDate(shipment) {
  const value = shipment.dispatchedAt || shipment.dispatched_at;
  if (!value) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  }).format(date);
}

function detailsTable(rows) {
  return `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:28px 0;border-top:1px solid ${BRAND.border};">
      ${rows.map(([label, value]) => `
        <tr>
          <td valign="top" style="padding:13px 12px 13px 0;border-bottom:1px solid ${BRAND.border};color:${BRAND.gold};font-family:Arial,sans-serif;font-size:10px;line-height:16px;letter-spacing:1.6px;text-transform:uppercase;width:34%;">${escapeHtml(label)}</td>
          <td valign="top" style="padding:13px 0;border-bottom:1px solid ${BRAND.border};color:${BRAND.ivory};font-family:Georgia,'Times New Roman',serif;font-size:15px;line-height:22px;text-align:right;">${value}</td>
        </tr>`).join('')}
    </table>`;
}

function layout({ preview = false, previewLabel = 'Sample Preview: Not a Real Order', preheader, eyebrow, title, body, details, callout, button, afterButton }) {
  const previewBanner = preview
    ? `<tr><td style="background:${BRAND.gold};color:${BRAND.ink};padding:9px 24px;text-align:center;font-family:Arial,sans-serif;font-size:10px;font-weight:bold;letter-spacing:1.7px;text-transform:uppercase;">${escapeHtml(previewLabel)}</td></tr>`
    : '';
  const buttonMarkup = button
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:28px auto 8px;"><tr><td style="border:1px solid ${BRAND.gold};"><a href="${escapeHtml(button.href)}" style="display:inline-block;padding:14px 28px;color:${BRAND.ivory};font-family:Arial,sans-serif;font-size:11px;font-weight:bold;letter-spacing:1.8px;text-decoration:none;text-transform:uppercase;">${escapeHtml(button.label)}</a></td></tr></table>`
    : '';

  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:0;background:${BRAND.ink};color:${BRAND.ivory};">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escapeHtml(preheader)}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;background:${BRAND.ink};">
    <tr><td align="center" style="padding:24px 12px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;max-width:620px;background:${BRAND.surface};border:1px solid ${BRAND.border};">
        ${previewBanner}
        <tr><td style="padding:38px 34px 30px;border-bottom:1px solid ${BRAND.border};text-align:center;">
          <div style="color:${BRAND.ivory};font-family:Arial,sans-serif;font-size:14px;letter-spacing:5px;text-transform:uppercase;">The Reality Manual</div>
          <div style="width:54px;height:1px;margin:20px auto 0;background:${BRAND.gold};font-size:0;line-height:0;">&nbsp;</div>
        </td></tr>
        <tr><td style="padding:42px 34px 38px;">
          <div style="margin-bottom:14px;color:${BRAND.gold};font-family:Arial,sans-serif;font-size:10px;font-weight:bold;letter-spacing:2.2px;text-transform:uppercase;">${escapeHtml(eyebrow)}</div>
          <h1 style="margin:0 0 24px;color:${BRAND.ivory};font-family:Georgia,'Times New Roman',serif;font-size:34px;font-weight:normal;line-height:41px;">${escapeHtml(title)}</h1>
          <div style="color:${BRAND.soft};font-family:Georgia,'Times New Roman',serif;font-size:17px;line-height:28px;">${body}</div>
          ${details || ''}
          ${callout ? `<div style="margin:30px 0 4px;padding:24px;border-left:2px solid ${BRAND.gold};background:${BRAND.ink};color:${BRAND.ivory};font-family:Georgia,'Times New Roman',serif;font-size:16px;line-height:26px;">${callout}</div>` : ''}
          ${buttonMarkup}
          ${afterButton || ''}
        </td></tr>
        <tr><td style="padding:26px 34px;border-top:1px solid ${BRAND.border};color:${BRAND.soft};font-family:Arial,sans-serif;font-size:11px;line-height:18px;text-align:center;">
          Questions about your order? Reply to this email.<br>
          <a href="https://realitymanual.com" style="color:${BRAND.gold};text-decoration:none;">realitymanual.com</a>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

function orderConfirmedEmail(order, { preview = false } = {}) {
  const orderNumber = order.display_order_id || order.id;
  const address = addressLines(order);
  const subject = 'We’ve Received Your Reality Manual Order';
  const details = detailsTable([
    ['Order', escapeHtml(orderNumber)],
    ['Edition', 'Hardcover, Limited First Edition'],
    ['Quantity', escapeHtml(order.quantity || 1)],
    ['Total', escapeHtml(`${formatMoney(order.total_price_cents, order.currency)} ${String(order.currency || 'usd').toUpperCase()}`)],
    ['Delivering to', address.map(escapeHtml).join('<br>')],
  ]);
  const body = `
    <p style="margin:0 0 18px;">Thank you, ${escapeHtml(firstName(order.customer_name))}. We have received your payment and accepted your order for <em>The Reality Manual</em>.</p>
    <p style="margin:0 0 18px;"><em>The Reality Manual</em> is not a mass-produced paperback. Each hardcover copy is individually printed and bound to order by a specialist book manufacturer in England.</p>
    <p style="margin:0;">No more than 350 copies of this first edition will be sold. Orders may close sooner when the revised second edition is ready. This first edition will not return.</p>`;
  const callout = `We are arranging production with our book manufacturer in England. If that takes longer than expected, you do not need to pay again or take any action. We aim to resolve any printer issue within 60 hours and will issue a full refund if we cannot fulfill your order. Once in production, please allow up to <strong style="color:${BRAND.gold};">15 working days</strong> before dispatch. We’ll email you when your copy ships.`;
  const text = [
    preview ? 'SAMPLE PREVIEW: NOT A REAL ORDER' : '',
    'THE REALITY MANUAL',
    '',
    'WE’VE RECEIVED YOUR REALITY MANUAL ORDER',
    '',
    `Thank you, ${firstName(order.customer_name)}. We have received your payment and accepted your order for The Reality Manual.`,
    '',
    'The Reality Manual is not a mass-produced paperback. Each hardcover copy is individually printed and bound to order by a specialist book manufacturer in England.',
    'No more than 350 copies of this first edition will be sold. Orders may close sooner when the revised second edition is ready. This first edition will not return.',
    '',
    'We are arranging production with our book manufacturer in England. If that takes longer than expected, you do not need to pay again or take any action. We aim to resolve any printer issue within 60 hours and will issue a full refund if we cannot fulfill your order. Once in production, please allow up to 15 working days before dispatch. We will email you when your copy ships.',
    '',
    `Order: ${orderNumber}`,
    'Edition: Hardcover, Limited First Edition',
    `Quantity: ${order.quantity || 1}`,
    `Total: ${formatMoney(order.total_price_cents, order.currency)} ${String(order.currency || 'usd').toUpperCase()}`,
    'Delivering to:',
    ...address,
    '',
    'Questions about your order? Reply to this email.',
    'https://realitymanual.com',
  ].filter((line, index, all) => line || index > 0 || all[0]).join('\n');

  return {
    subject,
    html: layout({ preview, preheader: 'We received your payment and are arranging production.', eyebrow: 'Order received', title: 'We’ve Received Your Reality Manual Order', body, details, callout }),
    text,
  };
}

function orderAddressCorrectionEmail(order) {
  const shortId = String(order.id || '').slice(0, 8);
  const subject = `Please confirm your delivery address for order ${shortId}`;
  const body = `<p style="margin:0 0 18px;">Hi ${escapeHtml(firstName(order.customer_name))}, we have received your payment and accepted your order for <em>The Reality Manual</em>.</p>
    <p style="margin:0 0 18px;">Our printer could not verify the ZIP or postal code against the city and state or province on your delivery address, so production is paused while we confirm it.</p>
    <p style="margin:0;">Please reply with the correct street address, city, state or province, and ZIP or postal code. You do not need to place another order or pay again.</p>`;
  const text = `Hi ${firstName(order.customer_name)},\n\nWe have received your payment and accepted your Reality Manual order ${shortId}. Our printer could not verify the ZIP or postal code against the city and state or province on your delivery address, so production is paused while we confirm it.\n\nPlease reply with the correct street address, city, state or province, and ZIP or postal code. You do not need to place another order or pay again.\n\nThe Reality Manual`;
  return { subject, html: layout({ preheader: 'Please confirm your delivery address so we can arrange production.', eyebrow: 'Address confirmation', title: 'Please Confirm Your Delivery Address', body }), text };
}

function orderShippedEmail(order, shipment = {}, { preview = false } = {}) {
  const orderNumber = order.display_order_id || order.id;
  const address = addressLines(order);
  const trackingUrl = shipment.trackingUrl || shipment.tracking_url || '';
  const carrier = shipment.carrierName || shipment.carrier_name || 'Your delivery carrier';
  const trackingNumber = shipment.trackingNumber || shipment.tracking_number || '';
  const estimate = deliveryEstimate(order, shipment);
  const dispatched = dispatchDate(shipment);
  const rows = [
    ['Order', escapeHtml(orderNumber)],
    ['Carrier', escapeHtml(carrier)],
  ];
  if (dispatched) rows.push(['Dispatched', escapeHtml(dispatched)]);
  if (trackingNumber) rows.push(['Tracking', escapeHtml(trackingNumber)]);
  if (estimate) rows.push(['Estimated delivery', escapeHtml(estimate)]);
  rows.push(['Delivering to', address.map(escapeHtml).join('<br>')]);

  const subject = `${preview ? '[PREVIEW] ' : ''}Your Copy of The Reality Manual Is on Its Way`;
  const body = `
    <p style="margin:0 0 18px;">Wonderful news, ${escapeHtml(firstName(order.customer_name))}. Your copy of <em>The Reality Manual</em> is complete and on its way to you.</p>
    <p style="margin:0;">Thank you for your patience while your hardcover copy was printed and bound to order by our specialist book manufacturer in England. We hope you love it${trackingUrl ? '. You can follow its journey below' : ''}.</p>`;
  const text = [
    preview ? 'SAMPLE PREVIEW: NOT A REAL ORDER' : '',
    'THE REALITY MANUAL',
    '',
    'YOUR COPY OF THE REALITY MANUAL IS ON ITS WAY',
    '',
    `Wonderful news, ${firstName(order.customer_name)}. Your copy of The Reality Manual is complete and on its way to you.`,
    '',
    'Thank you for your patience while your hardcover copy was printed and bound to order by our specialist book manufacturer in England. We hope you love it.',
    '',
    `Order: ${orderNumber}`,
    `Carrier: ${carrier}`,
    dispatched ? `Dispatched: ${dispatched}` : '',
    trackingNumber ? `Tracking: ${trackingNumber}` : '',
    estimate ? `Estimated delivery: ${estimate}` : '',
    trackingUrl ? `Track your shipment: ${trackingUrl}` : '',
    trackingUrl ? 'Our printer is in England, so dates on the tracking page may use day/month/year format.' : '',
    'Delivering to:',
    ...address,
    '',
    'IF YOUR BOOK ARRIVES DAMAGED',
    'From time to time, a copy may have a printing defect or be damaged in transit. If this happens to yours, please take photos of the damage or printing errors and reply to this email with them. We’ll get another copy on the way immediately.',
    '',
    'Questions about your order? Reply to this email.',
    'https://realitymanual.com',
  ].filter(Boolean).join('\n');

  return {
    subject,
    html: layout({
      preview,
      preheader: 'Your finished copy has left the printer.',
      eyebrow: 'Dispatched',
      title: 'Your Copy of The Reality Manual Is on Its Way',
      body,
      details: detailsTable(rows),
      callout: estimate
        ? `Your estimated delivery time is <strong style="color:${BRAND.gold};">${escapeHtml(estimate)}</strong>. Delivery times are estimates and may vary slightly by destination or during busy periods.`
        : 'Your book is finally on its way. We cannot wait for it to reach you.',
      button: trackingUrl ? { label: 'Track your shipment', href: trackingUrl } : null,
      afterButton: `${trackingUrl ? `<p style="margin:12px 0 0;color:${BRAND.soft};font-family:Arial,sans-serif;font-size:12px;line-height:20px;text-align:center;">Our printer is in England, so dates on the tracking page may use day/month/year format.</p>` : ''}<div style="margin:30px 0 0;padding:22px 24px;border:1px solid ${BRAND.border};background:${BRAND.ink};">
        <div style="margin:0 0 10px;color:${BRAND.gold};font-family:Arial,sans-serif;font-size:11px;font-weight:bold;letter-spacing:1.5px;text-transform:uppercase;">If your book arrives damaged</div>
        <div style="color:${BRAND.soft};font-family:Georgia,'Times New Roman',serif;font-size:15px;line-height:24px;">From time to time, a copy may have a printing defect or be damaged in transit. If this happens to yours, please take photos of the damage or printing errors and reply to this email with them. We’ll get another copy on the way immediately.</div>
      </div>`,
    }),
    text,
  };
}

function orderRefundedEmail(order, { preview = false } = {}) {
  const orderNumber = order.display_order_id || order.id;
  const total = `${formatMoney(order.total_price_cents, order.currency)} ${String(order.currency || 'usd').toUpperCase()}`;
  const subject = `${preview ? '[PREVIEW] ' : ''}We Couldn’t Complete Your Order`;
  const body = `
    <p style="margin:0 0 18px;">We’re sorry, ${escapeHtml(firstName(order.customer_name))}, but our printer was unable to accept your order after several attempts.</p>
    <p style="margin:0;">Rather than leave you waiting, we have issued a full refund to your original payment method. Please do not place another order yet. We’ll let you know when ordering is available again.</p>`;
  const callout = 'The refund has left our system, although your bank may take several working days to display it. If you have questions, please reply to this email.';
  const text = [
    preview ? 'SAMPLE PREVIEW: NOT A REAL ORDER' : '',
    'THE REALITY MANUAL',
    '',
    'WE COULDN’T COMPLETE YOUR ORDER',
    '',
    `We’re sorry, ${firstName(order.customer_name)}, but our printer was unable to accept your order after several attempts.`,
    'Rather than leave you waiting, we have issued a full refund to your original payment method. Please do not place another order yet. We’ll let you know when ordering is available again.',
    '',
    `Order: ${orderNumber}`,
    `Refund: ${total}`,
    '',
    'The refund has left our system, although your bank may take several working days to display it. If you have questions, please reply to this email.',
    '',
    'Questions about your order? Reply to this email.',
    'https://realitymanual.com',
  ].filter(Boolean).join('\n');

  return {
    subject,
    html: layout({
      preview,
      preheader: 'Your Reality Manual order has been refunded.',
      eyebrow: 'Order update',
      title: 'We Couldn’t Complete Your Order',
      body,
      details: detailsTable([
        ['Order', escapeHtml(orderNumber)],
        ['Refund', escapeHtml(total)],
      ]),
      callout,
    }),
    text,
  };
}

function isTypoCohortContact(contact) {
  const property = contact?.properties?.typo;
  return String(property?.value ?? property ?? '').trim().toLowerCase() === 'yes';
}

function reviewRequestEmail(order, { preview = false, postalAddress = '', typoCohort = true } = {}) {
  const subject = `${preview ? '[PREVIEW] ' : ''}Face Reveal!`;
  const unsubscribeUrl = `https://api.realitymanual.com/api/review/unsubscribe?order=${encodeURIComponent(order.id || 'preview')}`;
  const readerUrl = `https://realitymanual.com/${typoCohort ? 'iloveyou' : 'weloveyou'}/`;
  const text = [
    preview ? 'PREVIEW ONLY: NOT A CUSTOMER EMAIL' : '',
    'A message from the author',
    '',
    'I have something important to discuss with you...',
    'Please watch this video ASAP!',
    '',
    `Watch the video: ${readerUrl}`,
    '',
    'Signed, The Reality Manual Author',
    '',
    'Promotional message from The Reality Manual.',
    'Unsubscribe from review emails:',
    unsubscribeUrl,
    postalAddress,
  ].filter(Boolean).join('\n');

  return {
    subject,
    html: faceRevealEmailHtml.replaceAll('{{READER_URL}}', readerUrl)
      .replace('{{UNSUBSCRIBE_URL}}', escapeHtml(unsubscribeUrl))
      .replace('{{POSTAL_ADDRESS}}', escapeHtml(postalAddress)),
    text,
    headers: {
      'List-Unsubscribe': `<${unsubscribeUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  };
}

module.exports = {
  escapeHtml,
  orderConfirmedEmail,
  orderAddressCorrectionEmail,
  orderShippedEmail,
  orderRefundedEmail,
  reviewRequestEmail,
  isTypoCohortContact,
};
