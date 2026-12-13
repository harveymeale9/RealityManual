'use strict';

// Owner-approved preview copy only. Rendering this template never sends mail.
// Supply Resend's first_name at send time; do not infer a name from an email.
const SUBJECT = 'An Unfortunate Typo';
const IMAGE_CID = 'page-three-missing-word';

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
}

function greeting(firstName) {
  const candidate = String(firstName || '').trim().split(/\s+/)[0];
  const valid = /^[\p{L}\p{M}][\p{L}\p{M}.'’-]*$/u.test(candidate);
  return valid ? `Hey ${candidate},` : 'Hey,';
}

function render(firstName, audience = 'received') {
  const hello = greeting(firstName);
  const upcoming = audience === 'upcoming';
  if (!upcoming && audience !== 'received') throw new Error('Unknown apology audience');
  const paragraphs = [
    hello,
    upcoming
      ? "I've recently discovered that a small number of early copies of The Reality Manual contain an unfortunate misprint on page three. I'm reaching out before your copy arrives because it may be one of the affected copies."
      : "I've recently discovered that a small number of early copies of The Reality Manual contain an unfortunate misprint on page three, and I'm reaching out to you personally as you received one of the affected copies.",
    'Despite the countless hours spent writing, editing and proofreading the book, a rather important word somehow managed to escape the final manuscript. This was entirely my oversight.',
    upcoming
      ? 'If you find that misprint when your copy arrives, the missing word is, somewhat ironically, "importance."'
      : 'So if that paragraph left you hanging, the missing word is, somewhat ironically, "importance."',
    '[Image: the missing word highlighted on page three]',
    upcoming
      ? "I'm genuinely quite devastated that this slipped through, particularly so early in the book. I can completely understand if finding an oversight of this nature, just three pages in, makes you question the quality of the rest of the book."
      : "I'm genuinely quite devastated that this slipped through, particularly so early in the book. I can completely understand how an oversight of this nature, just three pages in, might leave you questioning the quality of the rest of the book.",
    upcoming ? 'Please accept my sincerest apologies.' : 'The error has since been corrected, but please accept my sincerest apologies.',
    "I want to make things right, and as a token of my appreciation for your early support, I'll be reaching back out to you personally in early 2027 with a personalized gift.",
    upcoming
      ? "Thank you again for placing your trust in me and for being among the first people to order The Reality Manual. Your support is something I don't take for granted."
      : "Thank you again for placing your trust in me and for being among the very first readers of The Reality Manual. Your support is something I don't take for granted.",
    'The Author,\nHarvey'
  ];
  const textBody = paragraphs.join('\n\n');
  const body = paragraphs.map(paragraph => paragraph.startsWith('[Image:')
    ? `<img src="cid:${IMAGE_CID}" alt="Page three with the missing word importance highlighted" width="550" style="display:block;width:100%;max-width:550px;height:auto;margin:8px 0 26px;border:0;border-radius:8px">`
    : `<p style="margin:0 0 21px;color:#b9aa92;font-family:Georgia,'Times New Roman',serif;font-size:17px;line-height:28px">${escapeHtml(paragraph).replace(/\n/g, '<br>')}</p>`
  ).join('');
  const htmlBody = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>An Unfortunate Typo</title></head>' +
    '<body style="margin:0;padding:0;background:#0e0b07;color:#f0e7d8">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;background:#0e0b07"><tr><td align="center" style="padding:24px 12px">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;max-width:620px;background:#17120c;border:1px solid #3b3020">' +
    '<tr><td style="padding:38px 34px 30px;border-bottom:1px solid #3b3020;text-align:center"><div style="color:#f0e7d8;font-family:Arial,sans-serif;font-size:14px;letter-spacing:5px;text-transform:uppercase">The Reality Manual</div><div style="width:54px;height:1px;margin:20px auto 0;background:#c9a24d;font-size:0;line-height:0">&nbsp;</div></td></tr>' +
    `<tr><td style="padding:42px 34px 38px"><h1 style="margin:0 0 27px;color:#f0e7d8;font-family:Georgia,'Times New Roman',serif;font-size:34px;font-weight:normal;line-height:41px">${SUBJECT}</h1>${body}</td></tr>` +
    '</table></td></tr></table></body></html>';
  return { subject: SUBJECT, textBody, htmlBody, imageCid: IMAGE_CID };
}

function renderUpcoming(firstName) { return render(firstName, 'upcoming'); }

module.exports = { render, renderUpcoming };
