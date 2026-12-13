'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { render, renderUpcoming } = require('../scripts/typoApologyEmail');

test('personalizes first name and keeps the corrected image after the missing word', () => {
  const email = render('Harvey Example');
  assert.equal(email.subject, 'An Unfortunate Typo');
  assert.match(email.textBody, /^Hey Harvey,/);
  assert.doesNotMatch(email.textBody, /Hey Harvey Example/);
  assert.match(email.textBody, /I've recently discovered that a small number of early copies of The Reality Manual contain an unfortunate misprint on page three, and I'm reaching out to you personally as you received one of the affected copies\./);
  assert.doesNotMatch(email.textBody, /every copy/i);
  assert.match(email.htmlBody, /background:#0e0b07/);
  assert.ok(email.htmlBody.indexOf('cid:page-three-missing-word') > email.htmlBody.indexOf('importance.'));
  assert.doesNotMatch(email.htmlBody, /realitymanual\.com|preheader|PREVIEW ONLY/);
  assert.match(email.textBody, /The Author,\nHarvey$/);
});

test('uses plain Hey when first name is missing or unusable', () => {
  for (const name of ['', null, 'reader@example.com', '<script>']) {
    const email = render(name);
    assert.match(email.textBody, /^Hey,\n/);
    assert.match(email.htmlBody, />Hey,</);
  }
});

test('upcoming-copy version does not imply receipt or corrected print-ready files', () => {
  const email = renderUpcoming('Alex');
  assert.match(email.textBody, /^Hey Alex,/);
  assert.match(email.textBody, /before your copy arrives/);
  assert.match(email.textBody, /If you find that misprint when your copy arrives/);
  assert.doesNotMatch(email.textBody, /as you received|left you hanging|since been corrected|first readers/i);
  assert.match(email.textBody, /The Author,\nHarvey$/);
  assert.ok(email.htmlBody.indexOf('cid:page-three-missing-word') > email.htmlBody.indexOf('importance.'));
  assert.equal(email.subject, 'An Unfortunate Typo');
});
