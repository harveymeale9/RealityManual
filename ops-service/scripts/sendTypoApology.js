#!/usr/bin/env node
'use strict';

// One-off owner-approved apology. The original dispatched cohort remains frozen;
// --capture-rest records the subsequently authorized paid, not-yet-dispatched
// orders separately. --send is resumable, and --reconcile checks delivery.
const fs = require('fs');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { render, renderUpcoming } = require('./typoApologyEmail');

const mode = process.argv[2];
if (!['--capture-rest', '--send', '--reconcile', '--status'].includes(mode)) throw new Error('Use --capture-rest, --send, --reconcile, or --status');
const db = new Database(process.env.OPS_DB_PATH || '/root/ops-service-data/db.sqlite');
db.pragma('journal_mode = WAL');
db.exec(`CREATE TABLE IF NOT EXISTS typo_apology_delivery (
  email TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL, resend_email_id TEXT UNIQUE,
  provider_event TEXT, accepted_at TEXT, delivered_at TEXT,
  tagged_at TEXT, updated_at TEXT NOT NULL
)`);
db.exec(`CREATE TABLE IF NOT EXISTS typo_apology_remaining_orders (
  order_id TEXT PRIMARY KEY, bookvault_order_id TEXT NOT NULL,
  email TEXT NOT NULL, quantity INTEGER NOT NULL, captured_at TEXT NOT NULL
)`);
const rows = db.prepare(`SELECT DISTINCT email FROM (
  SELECT email FROM early_copy_typo_cohort
  UNION SELECT email FROM typo_apology_remaining_orders
) ORDER BY email`).all();
const getRow = db.prepare('SELECT * FROM typo_apology_delivery WHERE email=?');
const insert = db.prepare(`INSERT OR IGNORE INTO typo_apology_delivery
  (email,idempotency_key,status,updated_at) VALUES (?,?,'pending',?)`);
const saveAccepted = db.prepare(`UPDATE typo_apology_delivery SET status='accepted',resend_email_id=?,
  accepted_at=?,updated_at=? WHERE email=? AND status='pending'`);
const saveEvent = db.prepare(`UPDATE typo_apology_delivery SET status=?,provider_event=?,updated_at=? WHERE email=?`);
const saveDelivered = db.prepare(`UPDATE typo_apology_delivery SET status='delivered',provider_event=?,
  delivered_at=COALESCE(delivered_at,?),tagged_at=?,updated_at=? WHERE email=?`);
const envText = fs.readFileSync(process.env.BACKEND_ENV_PATH || '/root/realitymanual-repo/backend/.env','utf8');
const key = envText.match(/^RESEND_API_KEY=(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g,'');
if (!key) throw new Error('Missing RESEND_API_KEY');
const imagePath = '/root/ops-service-data/voice-attachments/6a7c28c587e65ba19dac343eb25af0e6/1.png';
const image = fs.readFileSync(imagePath);
if (crypto.createHash('sha256').update(image).digest('hex') !== 'ac5eb29028cf3e0b07174574731df888c6d2d9e261d12f7f0807f516f717d0d7') throw new Error('Corrected image hash mismatch');
const imageBase64 = image.toString('base64');
const delay = ms => new Promise(resolve => setTimeout(resolve,ms));

async function request(path, method='GET', body, idempotencyKey) {
  for (let attempt=0; attempt<5; attempt++) {
    let response;
    try {
      response = await fetch(`https://api.resend.com${path}`, {
        method, headers: { authorization:`Bearer ${key}`, 'content-type':'application/json',
          ...(idempotencyKey ? {'Idempotency-Key':idempotencyKey} : {}) },
        ...(body === undefined ? {} : {body:JSON.stringify(body)}), signal:AbortSignal.timeout(20000)
      });
    } catch (error) {
      if (attempt === 4) throw error;
      await delay(1000*2**attempt);
      continue;
    }
    let data;
    try { data=await response.json(); } catch { data={}; }
    if ([429,500,502,503,504].includes(response.status) && attempt<4) {
      await delay(Math.max(1000*2**attempt,Number(response.headers.get('retry-after')||0)*1000));
      continue;
    }
    if (!response.ok) {
      const error = new Error(`Resend HTTP ${response.status}: ${data.message || data.error || 'request rejected'}`);
      error.status=response.status;
      throw error;
    }
    return data;
  }
  throw new Error('Resend retry limit exceeded');
}

function summary() {
  return db.prepare(`SELECT status,count(*) AS count FROM typo_apology_delivery GROUP BY status ORDER BY status`).all();
}

function env(path) {
  const value = fs.readFileSync(path,'utf8');
  return Object.fromEntries(value.split(/\r?\n/).filter(line=>line && !line.startsWith('#') && line.includes('='))
    .map(line=>{const i=line.indexOf('=');return [line.slice(0,i),line.slice(i+1).trim().replace(/^["']|["']$/g,'')];}));
}

async function captureRest() {
  const ops=env(process.env.OPS_ENV_PATH || '/root/realitymanual-repo/ops-service/.env');
  const backend=env(process.env.BACKEND_ENV_PATH || '/root/realitymanual-repo/backend/.env');
  if (!ops.STOREFRONT_REPORT_URL || !ops.STOREFRONT_REPORT_TOKEN || !backend.BOOKVAULT_API_KEY) throw new Error('Missing report or BookVault configuration');
  const reportResponse=await fetch(ops.STOREFRONT_REPORT_URL,{
    headers:{authorization:`Bearer ${ops.STOREFRONT_REPORT_TOKEN}`,'x-rm-report-schema':'2'},
    signal:AbortSignal.timeout(20000)
  });
  if (!reportResponse.ok) throw new Error(`Storefront report HTTP ${reportResponse.status}`);
  const report=await reportResponse.json();
  if (Date.now()-Date.parse(report.generated_at)>120000) throw new Error('Storefront report is stale');
  const existingOrderIds=new Set(db.prepare('SELECT order_id FROM early_copy_typo_cohort').all().map(x=>x.order_id));
  const paid=(report.tables?.orders || []).filter(order=>
    Number(order.stripe_livemode)===1 && order.stripe_payment_status==='succeeded' &&
    order.order_status!=='REFUNDED' && order.bookvault_order_id);
  const remaining=paid.filter(order=>!existingOrderIds.has(order.id));
  const save=db.prepare(`INSERT INTO typo_apology_remaining_orders
    (order_id,bookvault_order_id,email,quantity,captured_at) VALUES (?,?,?,?,?)
    ON CONFLICT(order_id) DO UPDATE SET bookvault_order_id=excluded.bookvault_order_id,
    email=excluded.email,quantity=excluded.quantity,captured_at=excluded.captured_at`);
  let captured=0;
  for (const order of remaining) {
    let result;
    for (let attempt=0;attempt<5;attempt++) {
      try {
        const response=await fetch(`https://api.bookvault.app/v3/Order?PodRef=${encodeURIComponent(order.bookvault_order_id)}`,{
          headers:{authorization:`basic ${backend.BOOKVAULT_API_KEY}`,accept:'application/json'},
          signal:AbortSignal.timeout(15000)
        });
        if ([429,500,502,503,504].includes(response.status) && attempt<4) { await delay(1000*2**attempt); continue; }
        if (!response.ok) throw new Error(`BookVault HTTP ${response.status}`);
        result=await response.json();
        break;
      } catch (error) {
        if (attempt===4) throw error;
        await delay(1000*2**attempt);
      }
    }
    if (String(result.DocRef)!==String(order.id) || String(result.PodRef)!==String(order.bookvault_order_id)) throw new Error('BookVault order identity mismatch');
    const email=String(result.Address?.Email||'').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Order lacks a usable customer email');
    save.run(order.id,String(order.bookvault_order_id),email,Number(order.quantity),report.generated_at);
    captured++;
    if (captured%25===0) console.log(`Captured remaining orders: ${captured}/${remaining.length}`);
    await delay(1100);
  }
  const unique=db.prepare('SELECT count(DISTINCT email) AS n FROM typo_apology_remaining_orders').get().n;
  const alreadyMailed=db.prepare(`SELECT count(DISTINCT r.email) AS n FROM typo_apology_remaining_orders r
    JOIN typo_apology_delivery d ON d.email=r.email WHERE d.status='delivered'`).get().n;
  console.log(JSON.stringify({reportAt:report.generated_at,paidOrders:paid.length,
    remainingOrders:remaining.length,captured,uniqueRemainingCustomers:unique,alreadyMailed}));
}

async function send() {
  // Harvey stopped the expanded send mid-batch. Never resume implicitly.
  if (process.env.TYPO_APOLOGY_SEND_ENABLED !== '1') throw new Error('Send disabled after owner stop; do not resume without new explicit authorization');
  if (rows.length<98 || rows.length>250) throw new Error(`Unexpected recipient count: ${rows.length}`);
  const properties = await request('/contact-properties?limit=100');
  const existing = (properties.data || []).find(x=>x.key==='typo_email_sent');
  if (existing && existing.type!=='string') throw new Error('Incompatible delivery property');
  if (!existing) await request('/contact-properties','POST',{key:'typo_email_sent',type:'string'});
  for (let i=0;i<rows.length;i++) {
    const email=rows[i].email;
    const idempotencyKey=`typo-apology-2026-12-13/${crypto.createHash('sha256').update(email).digest('hex')}`;
    insert.run(email,idempotencyKey,new Date().toISOString());
    const prior=getRow.get(email);
    if (prior.status!=='pending') continue;
    const contact=await request(`/contacts/${encodeURIComponent(email)}`);
    const inOriginalCohort=!!db.prepare('SELECT 1 FROM early_copy_typo_cohort WHERE email=? LIMIT 1').get(email);
    if (contact.unsubscribed || (inOriginalCohort && contact.properties?.typo?.value!=='yes')) {
      saveEvent.run('skipped',contact.unsubscribed?'unsubscribed':'cohort tag missing',new Date().toISOString(),email);
      continue;
    }
    const firstName=contact.properties?.first_name?.value || contact.first_name || '';
    const message=inOriginalCohort ? render(firstName) : renderUpcoming(firstName);
    const result=await request('/emails','POST',{
      from:'Reality Manual Support <info@realitymanual.com>',
      to:[email],reply_to:'info@realitymanual.com',subject:message.subject,
      text:message.textBody,html:message.htmlBody,
      attachments:[{filename:'page-three-missing-word.png',content_type:'image/png',content:imageBase64,content_id:message.imageCid}],
      tags:[{name:'category',value:'page_three_apology'}]
    },idempotencyKey);
    if (!result.id) throw new Error('Resend accepted without an email ID');
    saveAccepted.run(result.id,new Date().toISOString(),new Date().toISOString(),email);
    if ((i+1)%10===0) console.log(`Send progress: ${i+1}/${rows.length}`);
    await delay(600);
  }
}

async function reconcile() {
  const accepted=db.prepare("SELECT * FROM typo_apology_delivery WHERE status IN ('accepted','delivered')").all();
  for (let i=0;i<accepted.length;i++) {
    const item=accepted[i];
    const remote=await request(`/emails/${encodeURIComponent(item.resend_email_id)}`);
    if (remote.id!==item.resend_email_id || remote.subject!=='An Unfortunate Typo' ||
      remote.to?.length!==1 || remote.to[0]?.toLowerCase()!==item.email.toLowerCase()) throw new Error('Resend identity mismatch');
    const event=remote.last_event || 'unknown';
    if (['delivered','opened','clicked'].includes(event)) {
      const contact=await request(`/contacts/${encodeURIComponent(item.email)}`);
      if (contact.properties?.typo_email_sent?.value!=='yes') {
        await request(`/contacts/${encodeURIComponent(item.email)}`,'PATCH',{properties:{typo_email_sent:'yes'}});
        const check=await request(`/contacts/${encodeURIComponent(item.email)}`);
        if (check.properties?.typo_email_sent?.value!=='yes') throw new Error('Delivery tag verification failed');
      }
      const now=new Date().toISOString();
      saveDelivered.run(event,now,now,now,item.email);
    } else if (['bounced','suppressed','complained','failed','canceled'].includes(event)) {
      saveEvent.run(event,event,new Date().toISOString(),item.email);
    } else {
      saveEvent.run('accepted',event,new Date().toISOString(),item.email);
    }
    if ((i+1)%20===0) console.log(`Reconcile progress: ${i+1}/${accepted.length}`);
    await delay(350);
  }
}

(async()=>{
  if (mode==='--capture-rest') await captureRest();
  if (mode==='--send') await send();
  if (mode==='--reconcile') await reconcile();
  console.log(JSON.stringify({cohort:rows.length,delivery:summary()}));
})().catch(error=>{console.error(error.message);process.exitCode=1;}).finally(()=>db.close());
