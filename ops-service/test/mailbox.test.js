'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const Database = require('better-sqlite3');
const fs = require('fs');
const os = require('os');
const path = require('path');
const mailboxService = require('../src/mailboxService');

test('mailbox persists incoming mail, management state, drafts and attachments before provider connection', async function (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-mailbox-'));
  const db = new Database(':memory:');
  const service = mailboxService.setup(db, { dataDir: dir });
  const inbound = service.ingest({
    providerId: 'provider-1',
    fromName: 'A Reader',
    fromEmail: 'reader@example.com',
    to: ['info@realitymanual.com'],
    subject: 'Question about my order',
    textBody: 'Could you tell me when it will arrive?',
    attachments: [{ fileName: 'order-photo.jpg', mimeType: 'image/jpeg', content: Buffer.from('photo'), inline: false }],
    receivedAt: '2026-09-22T09:00:00.000Z'
  });
  assert.equal(service.ingest({ providerId: 'provider-1' }).id, inbound.id, 'provider ids deduplicate syncs');

  const app = express();
  app.use(express.json());
  app.use('/api/mailbox', service.router);
  const server = app.listen(0);
  t.after(function () { server.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + server.address().port + '/api/mailbox';
  async function request(route, options, expectedStatus) {
    const response = await fetch(base + route, options);
    const body = await response.json();
    assert.equal(response.status, expectedStatus || 200, JSON.stringify(body));
    return body;
  }

  let status = await request('/status');
  assert.equal(status.configured, false);
  assert.equal(status.unread, 1);
  const inbox = await request('/threads?folder=inbox');
  assert.equal(inbox.threads.length, 1);
  assert.equal(inbox.threads[0].unreadCount, 1);

  const opened = await request('/threads/' + inbound.threadId);
  assert.equal(opened.messages[0].textBody, 'Could you tell me when it will arrive?');
  assert.equal(opened.messages[0].attachments[0].fileName, 'order-photo.jpg');
  status = await request('/status');
  assert.equal(status.unread, 0, 'opening marks inbound mail read');

  await request('/threads/' + inbound.threadId, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ starred: true, read: false })
  });
  assert.equal((await request('/threads?folder=starred')).threads.length, 1);
  assert.equal((await request('/status')).unread, 1);

  const form = new FormData();
  form.append('threadId', inbound.threadId);
  form.append('to', JSON.stringify(['reader@example.com']));
  form.append('cc', '[]');
  form.append('subject', 'Re: Question about my order');
  form.append('textBody', 'Thanks for writing.');
  form.append('htmlBody', '<p>Thanks for writing.</p><img src="cid:receipt-image">');
  form.append('attachmentMeta', JSON.stringify([{ inline: true, contentId: 'receipt-image' }]));
  form.append('attachments', new Blob(['image bytes'], { type: 'image/png' }), 'answer.png');
  const draft = await request('/drafts', { method: 'POST', body: form }, 201);
  assert.equal(draft.draft.status, 'draft');
  assert.equal(draft.draft.attachments[0].inline, true);
  assert.equal((await request('/threads?folder=drafts')).threads.length, 1);

  const send = new FormData();
  send.append('draftId', draft.draft.id);
  send.append('threadId', inbound.threadId);
  send.append('to', JSON.stringify(['reader@example.com']));
  send.append('cc', '[]');
  send.append('subject', 'Re: Question about my order');
  send.append('textBody', 'Thanks for writing.');
  send.append('htmlBody', '<p>Thanks for writing.</p><img src="cid:receipt-image">');
  send.append('attachmentMeta', '[]');
  const unsent = await request('/send', { method: 'POST', body: send }, 503);
  assert.equal(unsent.error, 'mailbox_not_connected');
  assert.equal(unsent.draft.id, draft.draft.id);
  assert.equal((await request('/status')).drafts, 1);
});

test('configured transport sends a stored message and exposes it in Sent', async function (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-mailbox-send-'));
  const db = new Database(':memory:');
  const sent = [];
  const service = mailboxService.setup(db, {
    dataDir: dir,
    transport: { name: 'Test mail', send: async function (payload) { sent.push(payload); return { id: 'sent-' + sent.length }; } }
  });
  const app = express();
  app.use(express.json());
  app.use('/api/mailbox', service.router);
  const server = app.listen(0);
  t.after(function () { server.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const incoming = service.ingest({ providerId: 'customer-original', internetMessageId: '<customer-original@example.com>',
    fromEmail: 'customer@example.com', subject: 'Your Reality Manual', textBody: 'A question for Harvey' });
  const form = new FormData();
  form.append('threadId', incoming.threadId);
  form.append('inReplyTo', incoming.id);
  form.append('to', JSON.stringify(['customer@example.com']));
  form.append('cc', '[]');
  form.append('subject', 'Your Reality Manual');
  form.append('textBody', 'Hello');
  form.append('htmlBody', '<p>Hello</p>');
  form.append('attachmentMeta', '[]');
  form.append('ownerComposed', 'true');
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/mailbox/send', { method: 'POST', body: form });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.message.status, 'sent');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].message.from.name, 'Reality Manual Support');
  assert.equal(db.prepare('SELECT 1 FROM mail_owner_handled_threads WHERE thread_id=?').get(body.message.threadId)['1'], 1);
  assert.equal(db.prepare('SELECT 1 FROM mail_owner_handled_senders WHERE email=?').get('customer@example.com')['1'], 1);
  await assert.rejects(service.sendAutomated({ threadId: body.message.threadId,
    inReplyTo: body.message.id, to: ['customer@example.com'], subject: 'Re: Your Reality Manual',
    textBody: 'Automated follow-up' }), /owner_handled_thread/);
  await assert.rejects(service.sendAutomated({ to: ['customer@example.com'],
    subject: 'New subject', textBody: 'Unthreaded automated follow-up' }), /owner_handled_thread/);
  const referencedReply = service.ingest({ providerId: 'owner-references-only',
    internetMessageId: '<reader-reply@example.com>', references: [body.message.internetMessageId],
    fromEmail: 'customer@example.com', subject: 'Re: Your Reality Manual', textBody: 'Thanks!' });
  assert.equal(referencedReply.threadId, body.message.threadId);
  const blockedForm = new FormData();
  blockedForm.append('threadId', body.message.threadId);
  blockedForm.append('to', JSON.stringify(['customer@example.com']));
  blockedForm.append('subject', 'Re: Your Reality Manual');
  blockedForm.append('textBody', 'Automated follow-up');
  const blocked = await fetch('http://127.0.0.1:' + server.address().port + '/api/mailbox/send',
    { method: 'POST', body: blockedForm });
  assert.equal(blocked.status, 409);
  const replyForm = new FormData();
  replyForm.append('inReplyTo', referencedReply.id);
  replyForm.append('to', JSON.stringify(['customer@example.com']));
  replyForm.append('subject', 'Re: Your Reality Manual');
  replyForm.append('textBody', 'Another automated follow-up');
  const blockedReply = await fetch('http://127.0.0.1:' + server.address().port + '/api/mailbox/send',
    { method: 'POST', body: replyForm });
  assert.equal(blockedReply.status, 409);
  assert.equal(sent.length, 1);
  const automated = await service.sendAutomated({
    to: ['harvey@example.com'], cc: [], subject: 'Weekly report',
    textBody: 'Report text', htmlBody: '<p>Report text</p>'
  });
  assert.equal(automated.status, 'sent');
  assert.equal(automated.from.name, 'Reality Manual Support');
  assert.equal(sent.length, 2);
  const fresh = new FormData();
  fresh.append('to', JSON.stringify(['new@example.com']));
  fresh.append('subject', 'A new message');
  fresh.append('textBody', 'Hello');
  fresh.append('ownerComposed', 'true');
  const freshResponse = await fetch('http://127.0.0.1:' + server.address().port + '/api/mailbox/send',
    { method: 'POST', body: fresh });
  assert.equal(freshResponse.status, 200);
  assert.equal(db.prepare('SELECT 1 FROM mail_owner_handled_senders WHERE email=?').get('new@example.com'), undefined);
  const sentResponse = await fetch('http://127.0.0.1:' + server.address().port + '/api/mailbox/threads?folder=sent');
  assert.equal((await sentResponse.json()).threads.length, 3);
});

test('mailbox sync imports provider messages and reports connection health', async function (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-mailbox-sync-'));
  const db = new Database(':memory:');
  let syncCalls = 0;
  const service = mailboxService.setup(db, {
    dataDir: dir,
    autoSync: false,
    transport: {
      name: 'Namecheap Private Email', displayName: 'Reality Manual Support',
      send: async function () { return { id: 'unused' }; },
      sync: async function (state) {
        syncCalls++;
        assert.equal(state.lastUid, 0);
        return { uidValidity: '44', lastUid: 9, messages: [{
          providerId: 'namecheap:44:9', internetMessageId: '<nine@example.com>',
          fromName: 'Reader', fromEmail: 'reader@example.com', to: ['info@realitymanual.com'],
          subject: 'Hello', textBody: 'A synced message', receivedAt: '2026-09-23T10:00:00Z'
        }] };
      }
    }
  });
  const app = express(); app.use(express.json()); app.use('/api/mailbox', service.router);
  const server = app.listen(0);
  t.after(function () { service.close(); server.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = 'http://127.0.0.1:' + server.address().port + '/api/mailbox';
  let response = await fetch(base + '/sync', { method: 'POST' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).imported, 1);
  response = await fetch(base + '/status');
  const status = await response.json();
  assert.equal(status.connected, true);
  assert.equal(status.provider, 'Namecheap Private Email');
  assert.equal(status.displayName, 'Reality Manual Support');
  assert.equal(status.unread, 1);
  assert.equal(syncCalls, 1);
});
