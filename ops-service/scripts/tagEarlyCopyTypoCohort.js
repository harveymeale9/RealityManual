#!/usr/bin/env node
'use strict';

// One-off, idempotent owner-authorized cohort capture. No email is sent.
// The storefront report contains no PII, so each candidate is independently
// matched to its BookVault dispatch record before its email is used.
const fs = require('fs');
const Database = require('better-sqlite3');

const apply = process.argv.includes('--apply');
// Freeze this one-off early-copy audience; later corrected-book dispatches
// must never be swept in by an accidental rerun.
const cohortCutoff = Date.parse('2026-12-13T17:50:44.738Z');
const dataDir = process.env.OPS_DATA_DIR || '/root/ops-service-data';
const opsEnvPath = process.env.OPS_ENV_PATH || '/root/realitymanual-repo/ops-service/.env';
const backendEnvPath = process.env.BACKEND_ENV_PATH || '/root/realitymanual-repo/backend/.env';
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function readEnv(file) {
  const result = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 1) continue;
    result[line.slice(0, i)] = line.slice(i + 1).trim().replace(/^(["'])(.*)\1$/, '$2');
  }
  return result;
}

const ops = readEnv(opsEnvPath);
const backend = readEnv(backendEnvPath);
const pacing = new Map();

async function pace(host) {
  const previous = pacing.get(host) || Promise.resolve();
  const next = previous.then(async () => {
    const last = pace.lastAt?.get(host) || 0;
    const interval = host === 'api.bookvault.app' ? 1100 : host === 'api.resend.com' ? 350 : 0;
    const delay = Math.max(0, last + interval - Date.now());
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    if (!pace.lastAt) pace.lastAt = new Map();
    pace.lastAt.set(host, Date.now());
  });
  pacing.set(host, next.catch(() => {}));
  await next;
}

async function api(url, options = {}) {
  const host = new URL(url).hostname;
  for (let attempt = 0; attempt < 6; attempt++) {
    await pace(host);
    const response = await fetch(url, { ...options, signal: AbortSignal.timeout(12000) });
    if ([429, 500, 502, 503, 504].includes(response.status) && attempt < 5) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(15000, 1000 * 2 ** attempt)));
      continue;
    }
    let body = null;
    try { body = await response.json(); } catch { /* status still checked */ }
    if (!response.ok) {
      const error = new Error(`${host} returned HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return body;
  }
  throw new Error('External API retry limit exceeded');
}

async function mapLimit(items, limit, task) {
  let cursor = 0;
  const output = new Array(items.length);
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      output[index] = await task(items[index]);
    }
  }));
  return output;
}

async function bookvault(order) {
  const url = `https://api.bookvault.app/v3/Order?PodRef=${encodeURIComponent(order.bookvault_order_id)}`;
  const row = await api(url, { headers: {
    authorization: `basic ${backend.BOOKVAULT_API_KEY}`, accept: 'application/json'
  } });
  if (String(row?.DocRef) !== String(order.id) || String(row?.PodRef) !== String(order.bookvault_order_id)) {
    throw new Error('BookVault order identity mismatch');
  }
  if (!row.Progress?.IsDispatched || !row.Progress.Dispatched ||
      Date.parse(row.Progress.Dispatched) > cohortCutoff) return null;
  const email = String(row.Address?.Email || '').trim().toLowerCase();
  if (!emailPattern.test(email)) throw new Error('Dispatched order lacks a usable email');
  return { orderId: order.id, podRef: String(row.PodRef), email,
    dispatchedAt: row.Progress.Dispatched, orderStatus: order.order_status };
}

async function resend(path, method = 'GET', body) {
  return api(`https://api.resend.com${path}`, {
    method,
    headers: { authorization: `Bearer ${backend.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

async function main() {
  for (const key of ['STOREFRONT_REPORT_URL', 'STOREFRONT_REPORT_TOKEN']) if (!ops[key]) throw new Error(`Missing ${key}`);
  for (const key of ['BOOKVAULT_API_KEY', 'RESEND_API_KEY']) if (!backend[key]) throw new Error(`Missing ${key}`);
  const report = await api(ops.STOREFRONT_REPORT_URL, { headers: {
    authorization: `Bearer ${ops.STOREFRONT_REPORT_TOKEN}`, 'x-rm-report-schema': '2'
  } });
  if (Date.now() - Date.parse(report.generated_at) > 120000) throw new Error('Storefront report is stale');
  const candidates = (report.tables?.orders || []).filter((order) =>
    Number(order.stripe_livemode) === 1 && order.bookvault_order_id && order.stripe_payment_status === 'succeeded' &&
    ['SHIPPED', 'REFUNDED'].includes(order.order_status));
  let inspected = 0;
  const matched = (await mapLimit(candidates, 2, async (order) => {
    const result = await bookvault(order);
    inspected++;
    if (inspected % 25 === 0) console.error(`Verified dispatch records: ${inspected}/${candidates.length}`);
    return result;
  })).filter(Boolean);
  const byEmail = new Map();
  for (const item of matched) {
    if (!byEmail.has(item.email)) byEmail.set(item.email, []);
    byEmail.get(item.email).push(item);
  }
  const propertyList = await resend('/contact-properties?limit=100');
  const property = (propertyList.data || []).find((item) => item.key === 'typo');
  if (property && property.type !== 'string') throw new Error('Resend typo property has incompatible type');
  const entries = [...byEmail.entries()];
  const contacts = await mapLimit(entries, 3, async ([email, orders]) => {
    try { return { email, orders, contact: await resend(`/contacts/${encodeURIComponent(email)}`) }; }
    catch (error) {
      if (error.status === 404) return { email, orders, contact: null };
      throw error;
    }
  });
  const summary = { mode: apply ? 'apply' : 'dry-run', reportAt: report.generated_at,
    candidateOrders: candidates.length, dispatchedOrders: matched.length,
    uniqueCustomers: contacts.length, missingResendContacts: contacts.filter((x) => !x.contact).length,
    alreadyTagged: contacts.filter((x) => x.contact?.properties?.typo?.value === 'yes').length };
  if (!apply) { console.log(JSON.stringify(summary)); return; }

  // Make the one-off cohort durable locally as well as filterable in Resend.
  // This does not edit the Worker/D1 order rows or affect fulfillment.
  const db = new Database(`${dataDir}/db.sqlite`);
  db.pragma('journal_mode = WAL');
  db.exec(`CREATE TABLE IF NOT EXISTS early_copy_typo_cohort (
    order_id TEXT PRIMARY KEY, bookvault_order_id TEXT NOT NULL,
    email TEXT NOT NULL, dispatched_at TEXT NOT NULL,
    tag TEXT NOT NULL CHECK(tag = 'typo'), tagged_at TEXT NOT NULL
  )`);
  const save = db.prepare(`INSERT INTO early_copy_typo_cohort
    (order_id,bookvault_order_id,email,dispatched_at,tag,tagged_at)
    VALUES (?,?,?,?, 'typo', ?)
    ON CONFLICT(order_id) DO UPDATE SET
      bookvault_order_id=excluded.bookvault_order_id,email=excluded.email,
      dispatched_at=excluded.dispatched_at,tag='typo',tagged_at=excluded.tagged_at`);
  if (!property) await resend('/contact-properties', 'POST', { key: 'typo', type: 'string' });
  const segments = await resend('/segments?limit=100');
  const segment = (segments.data || []).find((item) => item.name === 'Customers | The Reality Manual');
  if (!segment?.id) throw new Error('Purchaser segment missing');
  let changed = 0;
  let created = 0;
  try {
    for (const item of contacts) {
      const path = `/contacts/${encodeURIComponent(item.email)}`;
      if (!item.contact) {
        await resend('/contacts', 'POST', {
          email: item.email, properties: { typo: 'yes' },
          segments: [{ id: segment.id }]
        });
        created++;
      } else if (item.contact.properties?.typo?.value !== 'yes') {
        // Partial property PATCH preserves all existing fields and unsubscribe.
        await resend(path, 'PATCH', { properties: { typo: 'yes' } });
        changed++;
      }
      const verified = await resend(path);
      if (verified.properties?.typo?.value !== 'yes') throw new Error('Resend did not retain typo property');
      const stamp = new Date().toISOString();
      for (const order of item.orders) save.run(order.orderId, order.podRef, item.email, order.dispatchedAt, stamp);
    }
    const localCount = db.prepare("SELECT count(*) AS n FROM early_copy_typo_cohort WHERE tag='typo'").get().n;
    console.log(JSON.stringify({ ...summary, changed, created, verifiedCustomers: contacts.length, localOrders: localCount }));
  } finally { db.close(); }
}

main().catch((error) => { console.error(`Cohort capture stopped: ${error.message}`); process.exitCode = 1; });
