const express = require('express');
const shippingService = require('../services/shippingService');
const errorLogService = require('../services/errorLogService');
const { normalizeQuantity, QUANTITY_MIN, QUANTITY_MAX } = require('../lib/validation');

const router = express.Router();

router.post('/calculate', async (req, res) => {
  if (String(req.body?.voucher_code || '').trim()) return res.status(503).json({
    error: 'voucher_unavailable', message: 'Voucher checkout is temporarily unavailable. Please do not pay full price; try again shortly.'
  });
  const countryCode = String(req.body?.country_code || '').trim().toUpperCase();
  const postalCode = String(req.body?.postal_code || '').trim();
  const quantity = normalizeQuantity(req.body?.quantity);
  const shippingOption = req.body?.shipping_option == null ? 'auto' : req.body.shipping_option;
  if (!['auto', 'tracked', 'untracked'].includes(shippingOption)) return res.status(400).json({ error: 'invalid_shipping_option', message: 'Please select a valid shipping option.' });

  if (!/^[A-Z]{2}$/.test(countryCode)) {
    return res.status(400).json({ error: 'invalid_country_code', message: 'Please select a valid country.' });
  }

  if (!postalCode || (countryCode === 'FR' && !/^\d{5}$/.test(postalCode)) || (countryCode === 'DK' && /^39\d{2}$/.test(postalCode))) {
    return res.status(400).json({ error: 'invalid_postal_code', message: countryCode === 'DK' && /^39\d{2}$/.test(postalCode) ? 'This postcode is in Greenland. Select Greenland as the delivery country.' : countryCode === 'FR' ? 'Enter a French postal code with five digits.' : 'Please enter a postal/ZIP code.' });
  }

  if (quantity === null) {
    return res.status(400).json({
      error: 'invalid_quantity',
      message: `Quantity must be a whole number between ${QUANTITY_MIN} and ${QUANTITY_MAX}.`,
    });
  }

  try {
    const totals = await shippingService.calculateTotal(countryCode, postalCode, quantity, shippingOption);
    res.json({
      book_price_cents: totals.bookPriceCents,
      book_subtotal_cents: totals.bookSubtotalCents,
      shipping_price_cents: totals.shippingPriceCents,
      total_price_cents: totals.totalPriceCents,
      currency: totals.currency,
      quantity: totals.quantity,
      shipping_upgraded: totals.shippingUpgraded,
      shipping_option: totals.shippingOption,
      shipping_options: totals.shippingOptions,
    });
  } catch (err) {
    errorLogService.logError({
      service: 'backend',
      errorType: 'shipping_calculation_failed',
      errorMessage: err.message,
    });
    res.status(500).json({ error: 'shipping_unavailable', message: 'Unable to calculate shipping right now.' });
  }
});

module.exports = router;
