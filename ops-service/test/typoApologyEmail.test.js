'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { render } = require('../scripts/typoApologyEmail');

test('personalizes first name and keeps the corrected image after the missing word', () => {
  const email = render('Harvey Example');
  assert.equal(email.subject, 'An Unfortunate Typo');
  assert.match(email.textBody, /^Hey Harvey,/);
  assert.doesNotMatch(email.textBody, /Hey Harvey Example/);
  assert.match(email.textBody, /every copy of The Reality Manual sent out so far/);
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
