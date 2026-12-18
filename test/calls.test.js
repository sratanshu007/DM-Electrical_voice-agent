// Whole calls against a real PostgreSQL. Needs TEST_DATABASE_URL (the database is wiped).
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { createStore } from '../src/store.js';
import { createBrain } from '../src/brain.js';
import { createTts } from '../src/tts.js';
import { createOutbox } from '../src/outbox.js';
import { createApp } from '../src/app.js';
import { createJobs } from '../src/jobs.js';
import { createDues } from '../src/dues.js';
import { plivoSignature } from '../src/security.js';
import { ist } from '../src/time.js';
import { mockVendors, FakePlivo, turn, tone } from './mocks.js';

const db = process.env.TEST_DATABASE_URL;
const opts = { skip: db ? false : 'TEST_DATABASE_URL not set' };
const BULB = { name: 'LED बल्ब', qty: 10, unit: 'पीस' }, WIRE = { name: 'तार', qty: 2, unit: 'बंडल' };
const FROM = '919876543210', STAFF = '919811111111', OWNER = '919822222222';
let m, base, sys, seq = 0, env, clock = new Date('2026-12-18T11:00:00+05:30'); // a Friday, inside reminder hours

async function boot(extra = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'agent-'));
  env = {
    PUBLIC_URL: 'http://127.0.0.1:1', DATABASE_URL: db, STREAM_SECRET: 's'.repeat(32), DATA_DIR: dataDir, GEMINI_API_KEY: 'g', SARVAM_API_KEY: 's', PLIVO_AUTH_TOKEN: 'tok', PLIVO_NUMBER: '918012345678',
    GEMINI_BASE_URL: m.url, SARVAM_BASE_URL: m.url, WHATSAPP_BASE_URL: m.url, SHEET_WEBHOOK_URL: `${m.url}/sheet`, SHEET_WEBHOOK_SECRET: 'z',
    WHATSAPP_TOKEN: 'w', WHATSAPP_PHONE_NUMBER_ID: '55', WHATSAPP_APP_SECRET: 'app', WHATSAPP_VERIFY_TOKEN: 'verify', OWNER_WHATSAPP: OWNER, STAFF_NUMBER: STAFF, SHOP_NUMBERS: '05122345678',
    SHOP_LOGIN_PASSWORD: 'shop-password', OPS_LOGIN_PASSWORD: 'ops-password', BRAIN_TIMEOUT_MS: '400', BRAIN_PRIORITY_TIMEOUT_MS: '400', BRAIN_FALLBACK_TIMEOUT_MS: '800', TTS_FIRST_BYTE_MS: '300', ...extra,
  };
  const cfg = loadConfig(env);
  const store = createStore(cfg), brain = createBrain(cfg), tts = createTts(cfg), outbox = createOutbox({ cfg, store, brain });
  store.dues = createDues({ cfg, store, clock: () => clock });
  await store.migrate();
  await tts.buildLines();
  const a = createApp({ cfg, store, brain, tts, outbox });
  await new Promise((r) => a.server.listen(0, '127.0.0.1', r));
  cfg.publicUrl = base = `http://127.0.0.1:${a.server.address().port}`;
  m.calls = [];
  return { cfg, store, brain, tts, outbox, ...a, jobs: createJobs({ cfg, store, tts, sessions: a.sessions }) };
}
async function shut() { if (!sys) return; await sys.drain(0); sys.server.closeAllConnections(); await sys.store.pool.end(); sys = null; }
async function restart(extra) { await shut(); sys = await boot(extra); }

const plivo = async (p, params) => {
  const url = base + p, nonce = String(++seq);
  const r = await fetch(url, { method: 'POST', body: new URLSearchParams(params), headers: { 'x-plivo-signature-v3-nonce': nonce, 'x-plivo-signature-v3': plivoSignature({ token: 'tok', url, params, nonce }) } });
  return { status: r.status, text: await r.text() };
};
const wsOf = (xml) => /<Stream[^>]*>([^<]+)</.exec(xml)?.[1];
async function ring({ from = FROM, ...o } = {}) {
  const id = `call-${++seq}`;
  const a = await plivo('/plivo/answer', { CallUUID: id, From: from, To: '918012345678' });
  const p = new FakePlivo(wsOf(a.text), o);
  p.id = id;
  await p.start();
  await p.until(() => p.marks >= 1 || o.holdPlayback && p.heard.length);
  await new Promise((r) => setTimeout(r, 40)); // let the greeting finish
  return p;
}
const saved = async () => { await new Promise((r) => setTimeout(r, 50)); await Promise.allSettled([...sys.saving]); };
const one = async (sql, p) => (await sys.store.q(sql, p)).rows[0];
const order = (id) => one('SELECT * FROM orders WHERE call_id=$1', [id]);
const call = (id) => one('SELECT * FROM calls WHERE id=$1', [id]);
const wa = (name) => m.waSent.filter((x) => x.template.name === name);

if (db) {
  before(async () => { m = await mockVendors(); });
  after(async () => { await shut(); await m.close(); });
  beforeEach(async () => {
    m.reset();
    clock = new Date('2026-12-18T11:00:00+05:30');
    await restart();
    await sys.store.q('TRUNCATE dues, due_entries, due_contacts, calls, orders, voicemails, outbox, inbound_messages RESTART IDENTITY CASCADE');
  });
}

test('normal order: list, name, read back, confirm, save, WhatsApp, sheet', opts, async () => {
  m.brainReplies = [
    turn({ heard: '10 LED बल्ब चाहिए', items: [BULB], say: '10 LED बल्ब, ठीक है।', line: 'ANYTHING_ELSE' }),
    turn({ heard: 'दो बंडल तार भी', items: [BULB, WIRE], say: '2 बंडल तार भी लिख लिया।', line: 'ANYTHING_ELSE' }),
    turn({ heard: 'बस इतना ही', action: 'finished', items: [BULB, WIRE] }),
    turn({ heard: 'रमेश', items: [BULB, WIRE], customer_name: 'रमेश' }),
    turn({ heard: 'हाँ सही है', action: 'confirmed', items: [BULB, WIRE], customer_name: 'रमेश' }),
  ];
  const p = await ring();
  for (let i = 0; i < 5; i++) await p.sayAndWait();
  await p.done; await saved();
  const o = await order(p.id), c = await call(p.id);
  assert.deepEqual(o.items, [BULB, WIRE]); assert.equal(o.customer_name, 'रमेश'); assert.equal(o.phone, FROM); assert.equal(o.confirmed, true);
  assert.equal(c.outcome, 'order'); assert.equal(c.turns, 5);
  assert.match(c.transcript.map((t) => t.text).join('|'), /रमेश जी, आपने लिखवाया है: 10 पीस LED बल्ब, 2 बंडल तार।/);
  await sys.outbox.drain();
  assert.equal(wa('order_confirmation')[0].to, FROM); assert.match(wa('order_confirmation')[0].template.components[0].parameters[2].text, /LED बल्ब - 10 पीस, तार - 2 बंडल/);
  assert.equal(wa('owner_new_order')[0].to, OWNER); assert.equal(m.sheet[0].phone, FROM); assert.equal(m.sheet[0].secret, 'z');
  assert.equal((await plivo('/plivo/after-stream', { CallUUID: p.id, From: FROM })).text.includes('<Hangup/>'), true);
  // Cost rule: only the newest sentence is sent as sound; the past goes as text.
  const g = m.calls.filter((x) => x.name === 'gemini');
  assert.ok(g.every((x) => x.body.input[0].content.filter((y) => y.type === 'audio').length === 1 && x.body.store === false));
  assert.match(g[1].body.input[0].content[0].text, /LED बल्ब: 10 पीस/);
});
test('fixed lines come from disk: only new words are sent to the voice service', opts, async () => {
  m.brainReplies = [turn({ items: [BULB], say: '10 LED बल्ब, ठीक है।', line: 'ANYTHING_ELSE' })];
  const p = await ring(); await p.sayAndWait();
  assert.deepEqual(m.calls.filter((c) => c.name === 'sarvam-tts').map((c) => c.body.text), ['10 LED बल्ब, ठीक है।']);
  assert.equal(m.calls.find((c) => c.name === 'sarvam-tts').body.output_audio_codec, 'mulaw');
  p.ws.close(); await p.done;
});
test('the bot never speaks a price even if the model tries to', opts, async () => {
  m.brainReplies = [turn({ items: [BULB], say: 'एक बल्ब 90 रुपये का है', line: 'NONE' })];
  const p = await ring(); await p.sayAndWait(); p.ws.close(); await p.done; await saved();
  const said = (await call(p.id)).transcript.map((t) => t.text).join(' ');
  assert.doesNotMatch(said, /रुपये/); assert.match(said, /कोटेशन में भेज देगा/);
});
test('"confirmed" without a read-back does not close the order', opts, async () => {
  m.brainReplies = [turn({ action: 'confirmed', items: [BULB], customer_name: 'रमेश' })];
  const p = await ring(); await p.sayAndWait(); assert.equal(p.closed, false); p.ws.close(); await p.done;
});
test('changing the list after the read-back asks again', opts, async () => {
  const n = { customer_name: 'रमेश' };
  m.brainReplies = [turn({ action: 'finished', items: [BULB], ...n }), turn({ action: 'confirmed', items: [BULB, WIRE], ...n }), turn({ action: 'confirmed', items: [BULB, WIRE], ...n })];
  const p = await ring(); await p.sayAndWait(); await p.sayAndWait(); assert.equal(p.closed, false); await p.sayAndWait(); await p.done; await saved();
  assert.equal((await order(p.id)).items.length, 2);
});
test('caller hangs up halfway: order kept for follow-up', opts, async () => {
  m.brainReplies = [turn({ items: [BULB] })];
  const p = await ring(); await p.sayAndWait(); p.ws.close(); await p.done; await saved();
  const o = await order(p.id); assert.equal(o.confirmed, false);
  await sys.outbox.drain(); assert.match(wa('owner_new_order')[0].template.components[0].parameters[4].text, /फॉलो-अप/);
});
test('hidden number: asks for a phone number and uses it', opts, async () => {
  m.brainReplies = [turn({ action: 'finished', items: [BULB], customer_name: 'रमेश' }), turn({ items: [BULB], phone: '9812345678' }), turn({ action: 'confirmed', items: [BULB] })];
  const p = await ring({ from: 'anonymous' }); for (let i = 0; i < 3; i++) await p.sayAndWait(); await p.done; await saved();
  assert.equal((await order(p.id)).phone, '919812345678');
});
test('Gemini 503: Priority answers, then Sarvam if that fails too', opts, async () => {
  m.down.add('gemini'); m.brainReplies = [turn({ items: [BULB] }), turn({ items: [BULB, WIRE] })];
  const p = await ring(); await p.sayAndWait(); assert.equal(m.count('gemini-priority'), 1); assert.equal(m.calls.find((c) => c.name === 'gemini-priority').body.service_tier, 'priority');
  m.down.add('gemini-priority'); await p.sayAndWait(); assert.equal(m.count('sarvam-chat'), 1); assert.equal(m.count('sarvam-stt'), 1);
  p.ws.close(); await p.done; await saved(); assert.equal((await order(p.id)).items.length, 2);
});
test('slow Gemini counts as failed, caller is not left waiting', opts, async () => {
  m.slow.set('gemini', 3000); m.brainReplies = [turn({ items: [BULB] })];
  const p = await ring(); const t = Date.now(); await p.sayAndWait(); assert.ok(Date.now() - t < 2500); assert.equal(m.count('gemini-priority'), 1); p.ws.close(); await p.done;
});
test('Sarvam voice down: Gemini voice speaks the same line', opts, async () => {
  m.down.add('sarvam-tts'); m.brainReplies = [turn({ items: [BULB], say: 'दस बल्ब लिखे।', line: 'NONE' })];
  const p = await ring(); await p.sayAndWait(); const g = m.calls.find((c) => c.name === 'gemini-tts');
  assert.equal(g.body.input[0].content[0].text, 'दस बल्ब लिखे।'); assert.equal(g.body.response_format.mime_type, 'audio/mulaw'); p.ws.close(); await p.done;
});
test('both voices down at read-back: order still saved, marked for follow-up', opts, async () => {
  m.down.add('sarvam-tts').add('gemini-tts'); m.brainReplies = [turn({ action: 'finished', items: [BULB], customer_name: 'रमेश' })];
  const p = await ring(); p.speak(); await p.done; await saved(); assert.equal((await order(p.id)).confirmed, false);
});
test('every AI down: caller leaves a recording, order is read from it later', opts, async () => {
  for (const s of ['gemini', 'gemini-priority', 'sarvam-chat', 'sarvam-stt', 'sarvam-tts', 'gemini-tts']) m.down.add(s);
  const p = await ring(); p.speak(); await p.until(() => p.marks >= 2); await new Promise((r) => setTimeout(r, 50));
  p.audio(tone(1500)); p.quiet(5000); await p.done; await saved();
  assert.equal((await call(p.id)).outcome, 'voicemail'); assert.ok((await one('SELECT length(audio) n FROM voicemails WHERE call_id=$1', [p.id])).n > 1500 * 8);
  await sys.outbox.drain(); assert.equal((await one(`SELECT status FROM outbox WHERE kind='voicemail'`)).status, 'pending');
  m.down.clear(); for (const b of Object.values(sys.brain.breakers)) b.ok(); m.brainReplies = [turn({ heard: 'दस बल्ब', items: [BULB], customer_name: 'रमेश' })];
  await sys.store.q('UPDATE outbox SET next_attempt_at=now()'); await sys.outbox.drain();
  assert.deepEqual((await order(p.id)).items, [BULB]); assert.equal(wa('owner_new_order').length, 1);
});
test('caller asks for a person: call goes to staff; if nobody answers, takes a message', opts, async () => {
  m.brainReplies = [turn({ action: 'talk_to_human' })];
  const p = await ring(); p.speak(); await p.done; await saved();
  assert.match((await plivo('/plivo/after-stream', { CallUUID: p.id, From: FROM })).text, new RegExp(`<Dial.*<Number>${STAFF}</Number>`));
  const x = await plivo('/plivo/after-dial?why=transfer', { CallUUID: p.id, From: FROM, DialStatus: 'no-answer' }); assert.match(x.text, /stream\/voicemail/);
  const v = new FakePlivo(wsOf(x.text)); await v.start(); await v.until(() => v.marks >= 1); await new Promise((r) => setTimeout(r, 50)); v.audio(tone(1000)); v.quiet(5000); await v.done; await saved();
  m.brainReplies = [turn({ heard: 'पुराना ऑर्डर कब आएगा' })]; await sys.outbox.drain();
  assert.match(wa('owner_system_alert')[0].template.components[0].parameters[0].text, /पुराना ऑर्डर कब आएगा/);
});
test('transfer not answered and no message left: owner is told to call back', opts, async () => {
  m.brainReplies = [turn({ action: 'talk_to_human' })];
  const p = await ring(); p.speak(); await p.done; await saved();
  const x = await plivo('/plivo/after-dial?why=transfer', { CallUUID: p.id, From: FROM, DialStatus: 'busy' });
  const v = new FakePlivo(wsOf(x.text)); await v.start(); await v.until(() => v.marks >= 1); v.ws.close(); await v.done; await saved(); await sys.outbox.drain();
  assert.match(wa('owner_system_alert')[0].template.components[0].parameters[0].text, /कॉल करें/);
});
test('interrupting the bot clears its audio at once', opts, async () => {
  const p = await ring({ holdPlayback: true }); p.quiet(100); p.audio(tone(500, 9000)); await p.until(() => p.cleared === 1); p.ws.close(); await p.done;
});
test('caller continues after a short pause: both parts are understood together', opts, async () => {
  m.slow.set('gemini', 250); m.brainReplies = [turn({ items: [BULB] }), turn({ items: [BULB, WIRE] })];
  const p = await ring(); p.speak(600); await p.until(() => m.count('gemini') === 1); p.audio(tone(600)); p.quiet(800); await p.until(() => p.marks >= 2); p.ws.close(); await p.done;
  const g = m.calls.filter((c) => c.name === 'gemini').map((c) => c.body.input[0].content[1].data.length); assert.equal(g.length, 2); assert.ok(g[1] > g[0] * 1.7);
});
test('silence: two reminders, then a polite goodbye', opts, async () => {
  const p = await ring(); for (let i = 0; i < 3; i++) { p.quiet(8200); await p.until(() => p.closed || p.marks >= i + 2); await new Promise((r) => setTimeout(r, 40)); }
  await p.done; await saved(); assert.equal((await call(p.id)).outcome, 'no_order');
});
test('time limit ends a long call and keeps the list', opts, async () => {
  await restart({ MAX_CALL_SECONDS: '1' }); m.brainReplies = [turn({ items: [BULB] })];
  const p = await ring(); await p.sayAndWait(); await p.done; await saved(); const o = await order(p.id); assert.equal(o.confirmed, false); assert.equal((await call(p.id)).outcome, 'incomplete');
});
test('staff first: AI picks up only when staff do not', opts, async () => {
  await restart({ ANSWER_MODE: 'staff_first' });
  assert.match((await plivo('/plivo/answer', { CallUUID: 's1', From: FROM })).text, /<Dial/);
  assert.match((await plivo('/plivo/after-dial?why=first', { CallUUID: 's1', From: FROM, DialStatus: 'no-answer' })).text, /stream\/ai/);
  await plivo('/plivo/answer', { CallUUID: 's2', From: FROM }); assert.match((await plivo('/plivo/after-dial?why=first', { CallUUID: 's2', From: FROM, DialStatus: 'completed' })).text, /Hangup/);
  await plivo('/plivo/hangup', { CallUUID: 's2', From: FROM, Duration: '65' }); await new Promise((r) => setTimeout(r, 80));
  const c = await call('s2'); assert.equal(c.status, 'done'); assert.equal(c.answered_by, 'staff'); assert.equal(c.seconds, 65);
});
test('transcribe mode sends text only to Gemini', opts, async () => {
  await restart({ BRAIN_MODE: 'transcribe' }); m.brainReplies = [turn({ items: [BULB] })]; const p = await ring(); await p.sayAndWait();
  assert.equal(m.count('sarvam-stt'), 1); assert.equal(m.calls.find((c) => c.name === 'gemini').body.input[0].content.length, 1); p.ws.close(); await p.done;
});
test('database down during a call: call works, order is saved when it returns', opts, async () => {
  m.brainReplies = [turn({ action: 'finished', items: [BULB], customer_name: 'रमेश' }), turn({ action: 'confirmed', items: [BULB] })];
  const real = sys.store.pool.connect, rq = sys.store.pool.query; const p = await ring();
  sys.store.pool.connect = async () => { throw new Error('db down'); }; sys.store.pool.query = async () => { throw new Error('db down'); };
  await p.sayAndWait(); p.speak(); await p.done; await saved();
  sys.store.pool.connect = real; sys.store.pool.query = rq; assert.equal((await readdir(path.join(env.DATA_DIR, 'unsaved-calls'))).length, 1);
  await sys.store.loadUnsaved(); assert.equal((await order(p.id)).confirmed, true); assert.equal((await readdir(path.join(env.DATA_DIR, 'unsaved-calls'))).length, 0);
});
test('server restarted mid-call: collected items are recovered', opts, async () => {
  m.brainReplies = [turn({ items: [BULB] })]; const p = await ring(); await p.sayAndWait(); await new Promise((r) => setTimeout(r, 50));
  await sys.store.q(`UPDATE calls SET started_at=now()-interval '20 minutes' WHERE id=$1`, [p.id]); await sys.store.recoverCalls(); assert.deepEqual((await order(p.id)).items, [BULB]);
  p.ws.close(); await p.done; await saved(); assert.equal((await one('SELECT count(*)::int n FROM orders')).n, 1);
});
test('WhatsApp outage: retried, sent once, never doubled', opts, async () => {
  m.brainReplies = [turn({ items: [BULB] })]; const p = await ring(); await p.sayAndWait(); p.ws.close(); await p.done; await saved();
  m.waStatus = 500; await sys.outbox.drain(); assert.equal(m.waSent.length, 0); m.waStatus = 200; await sys.store.q('UPDATE outbox SET next_attempt_at=now()');
  await Promise.all([sys.outbox.drain(), sys.outbox.drain()]); assert.equal(m.waSent.length, 2);
});
test('undeliverable customer message: owner is told to call', opts, async () => {
  m.brainReplies = [turn({ items: [BULB] })]; const p = await ring(); await p.sayAndWait(); p.ws.close(); await p.done; await saved(); await sys.outbox.drain();
  const id = (await one(`SELECT provider_id FROM outbox WHERE dedupe_key LIKE '%customer'`)).provider_id;
  const hook = (d, good = true) => { const raw = JSON.stringify(d); return fetch(`${base}/whatsapp/webhook`, { method: 'POST', body: raw, headers: { 'x-hub-signature-256': 'sha256=' + createHmac('sha256', good ? 'app' : 'bad').update(raw).digest('hex') } }); };
  const st = { entry: [{ changes: [{ value: { metadata: { phone_number_id: '55' }, statuses: [{ id, status: 'failed', errors: [{ title: 'Undeliverable' }] }] } }] }] };
  assert.equal((await hook(st, false)).status, 403); assert.equal((await hook(st)).status, 200); await hook(st); await sys.outbox.drain(); assert.equal(wa('owner_system_alert').length, 1);
  const msg = { entry: [{ changes: [{ value: { metadata: { phone_number_id: '55' }, messages: [{ id: 'w1', from: FROM, type: 'text', text: { body: '<b>5 और बल्ब</b>' } }] } }] }] };
  await hook(msg); await hook(msg); await sys.outbox.drain(); assert.equal(wa('owner_system_alert').length, 2);
  const html = await (await fetch(`${base}/shop`, { headers: { authorization: 'Basic ' + btoa('shop:shop-password') } })).text(); assert.match(html, /&lt;b&gt;5 और बल्ब/);
});
test('daily report once a day, limits warn at 80% and 100%', opts, async () => {
  m.brainReplies = [turn({ items: [BULB] })]; const p = await ring(); await p.sayAndWait(); p.ws.close(); await p.done; await saved();
  const at = (t) => new Date(`${ist().day}T${t}:00+05:30`); await sys.jobs.tick(at('20:59')); assert.equal((await one(`SELECT count(*)::int n FROM outbox WHERE dedupe_key LIKE 'daily:%'`)).n, 0);
  await sys.jobs.tick(at('21:00')); await sys.jobs.tick(at('21:01')); await sys.outbox.drain(); assert.equal(wa('owner_daily_report').length, 1); assert.deepEqual(wa('owner_daily_report')[0].template.components[0].parameters.slice(1, 5).map((x) => x.text), ['1', '1', '1', '1']);
  await sys.store.q('UPDATE calls SET seconds=$1', [2400 * 60]); await sys.store.checkLimits(); await sys.store.checkLimits(); await sys.store.q('UPDATE calls SET seconds=$1', [3000 * 60]); await sys.store.checkLimits();
  assert.deepEqual((await sys.store.q(`SELECT dedupe_key k FROM outbox WHERE dedupe_key LIKE 'alert:limit%' OR dedupe_key LIKE 'limit:%' ORDER BY id`)).rows.map((r) => r.k.split(':').slice(1, 3).join()), ['minutes,80', 'minutes,100']);
});
test('doors are locked', opts, async () => {
  assert.equal((await fetch(`${base}/plivo/answer`, { method: 'POST', body: new URLSearchParams({ CallUUID: 'x', From: FROM }) })).status, 403);
  await assert.rejects(new FakePlivo(`${base.replace('http', 'ws')}/stream/ai/x/0/9999999999/${'0'.repeat(40)}`).opened);
  const auth = (s) => ({ headers: { authorization: 'Basic ' + btoa(s) } });
  assert.equal((await fetch(`${base}/shop`)).status, 401); assert.equal((await fetch(`${base}/ops`, auth('shop:shop-password'))).status, 401); assert.equal((await fetch(`${base}/ops`, auth('ops:ops-password'))).status, 200);
});
test('shutdown: running call finishes, new calls go to staff', opts, async () => {
  m.brainReplies = [turn({ action: 'finished', items: [BULB], customer_name: 'रमेश' }), turn({ action: 'confirmed', items: [BULB] })]; const p = await ring(); await p.sayAndWait();
  const d = sys.drain(5000); assert.match((await plivo('/plivo/answer', { CallUUID: 'late', From: FROM })).text, /<Dial/); p.speak(); await p.done; await d; assert.equal((await order(p.id)).confirmed, true);
});
test('ten calls at once; the eleventh goes to staff', opts, async () => {
  const ps = await Promise.all(Array.from({ length: 10 }, () => ring())); assert.match((await plivo('/plivo/answer', { CallUUID: 'n11', From: FROM })).text, /<Dial/);
  m.brainReplies = Array.from({ length: 10 }, () => turn({ items: [BULB] })); await Promise.all(ps.map((p) => p.sayAndWait())); ps.forEach((p) => p.ws.close()); await Promise.all(ps.map((p) => p.done)); await saved(); assert.equal((await one('SELECT count(*)::int n FROM orders')).n, 10);
});

// ---------- payment reminders ----------
const DUES = { DUES_ENABLED: 'true', DUES_CALLS_ENABLED: 'true', DUES_PAY_INFO: 'UPI: shop@upi', PLIVO_AUTH_ID: 'MA1', PLIVO_API_BASE: '' };
const duesOn = (o = {}) => restart({ ...DUES, PLIVO_API_BASE: m.url, ...o });
const addDue = (o = {}) => sys.store.dues.add({ name: 'रमेश', phone: '9876543210', amount: '4,500', ...o });
const due = (phone = FROM) => one('SELECT *, balance::float8 b, next_msg_on::text msg, next_call_on::text cal, promised_on::text prom FROM dues WHERE phone=$1', [phone]);
const day = (d, t = '11:00') => { clock = new Date(`2026-12-${d}T${t}:00+05:30`); };
const tick = () => sys.store.dues.tick();
const reply = (action, o = {}) => ({ heard: 'x', action, pay_date: '', ...o });
async function reminderCall({ to = FROM, ...o } = {}) {
  await tick(); const job = m.calls.filter((c) => c.name === 'plivo-call').at(-1); assert.ok(job, 'no call was placed');
  const u = new URL(job.body.answer_url), id = `out-${++seq}`, path = u.pathname + u.search;
  const a = await plivo(path, { CallUUID: id, From: '918012345678', To: to, Direction: 'outbound' }); if (!wsOf(a.text)) return { text: a.text };
  const p = new FakePlivo(wsOf(a.text), o); p.id = id; p.c = u.search; await p.start(); await p.until(() => p.marks >= 1); await new Promise((r) => setTimeout(r, 40)); return p;
}
const said = async (id) => (await call(id)).transcript.map((t) => t.text).join(' ');

test('dues: message first, call two days later, then both repeat', opts, async () => {
  await duesOn(); await addDue(); await tick(); await tick(); await sys.outbox.drain();
  assert.equal(wa('payment_reminder').length, 1); assert.deepEqual(wa('payment_reminder')[0].template.components[0].parameters.map((x) => x.text), ['रमेश', 'DM Electricals', '4,500', '18-12-2026', 'UPI: shop@upi']);
  assert.equal(m.count('plivo-call'), 0); day(19); await tick(); assert.equal(m.count('plivo-call'), 0);
  day(20); await tick(); assert.equal(m.count('plivo-call'), 0, 'Sunday'); day(21); await tick(); await tick(); assert.equal(m.count('plivo-call'), 1); await sys.outbox.drain(); assert.equal(wa('payment_reminder').length, 2);
  const c = m.calls.find((x) => x.name === 'plivo-call'); assert.equal(c.body.to, FROM); assert.equal(c.headers.authorization, 'Basic ' + btoa('MA1:tok'));
});
test('dues: balance 0 stops messages and calls, even ones already queued or ringing', opts, async () => {
  await duesOn(); await addDue(); await tick(); const id = (await due()).id;
  await sys.store.dues.pay({ id, amount: '4500' }); await sys.outbox.drain(); assert.equal(wa('payment_reminder').length, 0);
  assert.deepEqual([(await due()).msg, (await due()).cal], [null, null]); for (const d of [21, 22, 28, 30]) { day(d); await tick(); } await sys.outbox.drain(); assert.equal(m.waSent.length + m.count('plivo-call'), 0);
  // paid while the phone is ringing
  day(18); await addDue({ amount: 100 }); day(21); await tick(); assert.equal(m.count('plivo-call'), 1); await sys.store.dues.pay({ id, amount: 100 });
  const u = new URL(m.calls.find((x) => x.name === 'plivo-call').body.answer_url); const a = await plivo(u.pathname + u.search, { CallUUID: 'z', From: '9180', To: FROM }); assert.match(a.text, /<Hangup\/>/); assert.doesNotMatch(a.text, /Stream/);
});
test('dues: part payment keeps reminders going with the new amount; double click counts once', opts, async () => {
  await duesOn(); await addDue(); const { id } = await due(); const ref = 'a'.repeat(20);
  await Promise.all([sys.store.dues.pay({ id, amount: 500, ref }), sys.store.dues.pay({ id, amount: 500, ref })]); assert.equal((await due()).b, 4000); await tick(); await sys.outbox.drain(); assert.equal(wa('payment_reminder')[0].template.components[0].parameters[2].text, '4,000');
  await assert.rejects(sys.store.dues.pay({ id, amount: 4001 }), /ज़्यादा/);
});
test('dues: nothing before the due date, outside hours, or when switched off', opts, async () => {
  await duesOn(); await addDue({ dueDate: '25-12-2026' }); await tick(); day(24); await tick(); day(25, '09:59'); await tick(); day(25, '18:30'); await tick(); assert.equal((await one('SELECT count(*)::int n FROM due_contacts')).n, 0); day(25); await tick(); assert.equal((await one('SELECT count(*)::int n FROM due_contacts')).n, 1);
  await duesOn({ DUES_CALLS_ENABLED: 'false' }); day(30); await tick(); assert.equal(m.count('plivo-call'), 0);
});
test('reminder call: amount only after identity; a promised date pauses reminders', opts, async () => {
  await duesOn(); await addDue(); day(21); const pay = new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10);
  m.brainReplies = [reply('right_person'), reply('will_pay', { pay_date: pay })]; const p = await reminderCall(); assert.doesNotMatch(JSON.stringify(m.calls.filter((c) => c.name === 'sarvam-tts').map((c) => c.body.text)), /4,500/);
  await p.sayAndWait(); assert.match(JSON.stringify(m.calls.filter((c) => c.name === 'sarvam-tts').map((c) => c.body.text)), /4,500 रुपये का भुगतान बाकी/); p.speak(); await p.done; await saved();
  assert.equal((await due()).prom, pay); assert.equal((await one(`SELECT outcome FROM due_contacts WHERE channel='call'`)).outcome, 'will_pay'); assert.equal((await call(p.id)).direction, 'out');
  assert.match((await plivo('/plivo/due/after-stream' + p.c, { CallUUID: p.id, To: FROM })).text, /Hangup/); await plivo('/plivo/due/hangup' + p.c, { CallUUID: p.id, To: FROM, Duration: '40' }); await new Promise((r) => setTimeout(r, 60));
  assert.equal((await one(`SELECT outcome FROM due_contacts WHERE channel='call'`)).outcome, 'will_pay'); assert.equal((await sys.store.monthUsage('2026-12')).minutes, 0, 'outgoing calls do not use the incoming limit'); assert.equal((await sys.store.dayReport(ist().day)).total, 0);
});
test('reminder call: wrong number, already paid, dispute and stop all end reminders and tell the owner', opts, async () => {
  for (const [action, status] of [['wrong_number', 'paused'], ['already_paid', 'paused'], ['dispute', 'paused'], ['stop_reminders', 'stopped']]) {
    m.reset(); await duesOn(); await sys.store.q('TRUNCATE dues, due_entries, due_contacts, outbox RESTART IDENTITY CASCADE'); day(18); await addDue(); day(21); m.brainReplies = [reply(action)];
    const p = await reminderCall(); p.speak(); await p.done; await saved(); assert.equal((await due()).status, status, action); assert.doesNotMatch(await said(p.id), /4,500/); await sys.outbox.drain(); assert.equal(wa('owner_system_alert').length, 1);
    const n = m.waSent.length; day(30); await tick(); await sys.outbox.drain(); assert.equal(m.waSent.length, n); assert.equal(m.count('plivo-call'), 1);
  }
});
test('reminder call: no answer tries again later; all AI down never reveals the amount; staff transfer works', opts, async () => {
  await duesOn(); await addDue(); day(21); await tick(); const u = new URL(m.calls.find((x) => x.name === 'plivo-call').body.hangup_url); await plivo(u.pathname + u.search, { CallUUID: 'na', To: FROM, Duration: '0' }); await new Promise((r) => setTimeout(r, 60));
  assert.equal((await one(`SELECT outcome FROM due_contacts WHERE channel='call'`)).outcome, 'no_answer'); assert.equal((await due()).cal, '2026-12-23');
  day(23); for (const x of ['gemini', 'gemini-priority', 'sarvam-chat', 'sarvam-stt']) m.down.add(x); let p = await reminderCall(); p.speak(); await p.done; await saved(); assert.doesNotMatch(await said(p.id), /4,500/);
  m.down.clear(); for (const b of Object.values(sys.brain.breakers)) b.ok(); day(25); m.brainReplies = [reply('talk_to_human')]; p = await reminderCall(); p.speak(); await p.done; await saved();
  assert.match((await plivo('/plivo/due/after-stream' + p.c, { CallUUID: p.id, To: FROM })).text, new RegExp(STAFF)); await plivo('/plivo/due/after-dial' + p.c, { CallUUID: p.id, To: FROM, DialStatus: 'no-answer' }); await sys.outbox.drain(); assert.match(wa('owner_system_alert')[0].template.components[0].parameters[0].text, /बात करना चाहते हैं/);
});
test('dues: failed dialling is not repeated the same day, and the agency is told', opts, async () => {
  await duesOn({ AGENCY_EMAIL: 'a@b.c', SMTP_URL: 'smtp://127.0.0.1:1' }); await addDue(); day(21); m.down.add('plivo-call'); await tick(); await tick(); assert.equal(m.count('plivo-call'), 1); assert.equal((await one(`SELECT count(*)::int n FROM outbox WHERE kind='email'`)).n, 1);
});
test('dues: pasted list replaces balances, clears missing customers, and a bad line changes nothing', opts, async () => {
  await duesOn(); await addDue(); await addDue({ name: 'सीता', phone: '9812345678', amount: 900 }); const D = sys.store.dues;
  const bad = await D.importList('नाम,मोबाइल,बकाया\nरमेश,9876543210,"2,000.50"\nमोहन,12345,10\nगीता,9876543210,5'); assert.equal(bad.errors.length, 2); assert.equal((await due()).b, 4500);
  const r = await D.importList('नाम\tमोबाइल\tबकाया\tतारीख\nरमेश\t9876543210\t2,000.50\t20/12/2026\nमोहन\t98111 22222\t0', { clearOthers: true }); assert.deepEqual(r, { errors: [], total: 2, changed: 1, cleared: 1 });
  assert.equal((await due()).b, 2000.5); assert.equal((await due('919812345678')).b, 0); await assert.rejects(addDue({ dueDate: '31-02-2026' }), /तारीख/);
});
test('dues page: needs login and our own form; STOP on WhatsApp ends reminders', opts, async () => {
  await duesOn(); const auth = 'Basic ' + btoa('shop:shop-password'), post = (p, b, origin = base) => fetch(`${base}/shop/dues/${p}`, { method: 'POST', redirect: 'manual', headers: { authorization: auth, origin }, body: new URLSearchParams(b) });
  const f = { name: '<i>रमेश</i>', phone: '9876543210', amount: '4500', ref: 'r'.repeat(20) }; assert.equal((await post('add', f, 'https://evil.example')).status, 403); assert.equal((await fetch(`${base}/shop/dues`)).status, 401); assert.equal((await post('add', f)).status, 303); await post('add', f); assert.equal((await due()).b, 4500);
  assert.equal((await post('add', { ...f, amount: '-5' })).status, 400); const html = await (await fetch(`${base}/shop/dues?id=1`, { headers: { authorization: auth } })).text(); assert.match(html, /&lt;i&gt;रमेश/); assert.match(html, /₹4,500/);
  const raw = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ id: 'st', from: FROM, type: 'text', text: { body: 'Stop' } }] } }] }] }); await fetch(`${base}/whatsapp/webhook`, { method: 'POST', body: raw, headers: { 'x-hub-signature-256': 'sha256=' + createHmac('sha256', 'app').update(raw).digest('hex') } });
  assert.equal((await due()).status, 'stopped'); const res = await post('pay', { id: '1', amount: '4500', ref: 'p'.repeat(20) }); assert.match(decodeURIComponent(res.headers.get('location')), /ज़ीरो/);
});
