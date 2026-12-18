import test from 'node:test';
import assert from 'node:assert/strict';
import { normalisePhone, isIndianMobile, loadConfig } from '../src/config.js';
import { TurnDetector, encodeSample, mulawToPcm, mulawToWav, stripWavHeader } from '../src/audio.js';
import { Breaker, firstWorking } from '../src/reliability.js';
import { cleanTurn, parseJson } from '../src/brain.js';
import { plivoSignature, streamPath, readStreamPath, metaOk, basicAuth } from '../src/security.js';
import { waText, itemSummary } from '../src/store.js';
import { ist } from '../src/time.js';
import { aiCost, phoneCost } from '../src/usage.js';
import { tone, SILENCE, turn } from './mocks.js';
import { createHmac } from 'node:crypto';

test('phone numbers', () => {
  for (const v of ['9876543210', '09876543210', '+91 98765-43210', '00919876543210']) assert.equal(normalisePhone(v), '919876543210');
  assert.equal(normalisePhone('anonymous'), '');
  assert.equal(isIndianMobile('915122345678'), false);
});
test('bad settings are reported together', () => {
  assert.throws(() => loadConfig({}), (e) => /PUBLIC_URL/.test(e.message) && /STREAM_SECRET/.test(e.message) && /OWNER_WHATSAPP/.test(e.message));
});
test('staff number equal to the shop line is refused (would loop)', () => {
  const env = { PUBLIC_URL: 'https://a', DATABASE_URL: 'x', STREAM_SECRET: 'x'.repeat(30), GEMINI_API_KEY: 'a', SARVAM_API_KEY: 'a', PLIVO_AUTH_TOKEN: 'a', WHATSAPP_ENABLED: 'false', STAFF_NUMBER: '9876543210', PLIVO_NUMBER: '918012345678', SHOP_NUMBERS: '9876543210' };
  assert.throws(() => loadConfig(env), /loop/);
});
test('mu-law round trip and WAV', () => {
  for (const v of [0, 100, -100, 5000, -5000, 30000, -30000]) {
    const back = mulawToPcm(Buffer.from([encodeSample(v)])).readInt16LE(0);
    assert.ok(Math.abs(back - v) <= Math.max(16, Math.abs(v) * 0.04), `${v} -> ${back}`);
  }
  const wav = mulawToWav(tone(100));
  assert.equal(wav.length, 44 + 1600);
  assert.deepEqual(stripWavHeader(wav), wav.subarray(44));
});
const feed = (d, buf, bot = false) => { const ev = []; for (let i = 0; i + 160 <= buf.length; i += 160) { const e = d.push(buf.subarray(i, i + 160), bot); if (e) ev.push(e); } return ev; };
const quiet = (ms) => Buffer.alloc(ms * 8, 0xff);
test('turn detection: a sentence, a pause inside it, and a click', () => {
  const d = new TurnDetector();
  const ev = feed(d, Buffer.concat([quiet(300), tone(500), quiet(400), tone(500), quiet(900)]));
  assert.deepEqual(ev.map((e) => e.type), ['start', 'end']);
  assert.ok(ev[1].audio.length > 1400 * 8);
  const click = feed(new TurnDetector(), Buffer.concat([quiet(200), tone(80), quiet(900)]));
  assert.equal(click.at(-1)?.audio ?? null, null);
});
test('quiet echo does not interrupt the bot, real speech does', () => {
  assert.equal(feed(new TurnDetector(), Buffer.concat([quiet(200), tone(1000, 900)]), true).length, 0);
  assert.equal(feed(new TurnDetector(), Buffer.concat([quiet(200), tone(400, 8000)]), true)[0].type, 'start');
  assert.equal(SILENCE.length, 160);
});
test('breaker skips a failing service and lets it back later', () => {
  let t = 0; const b = new Breaker('x', { now: () => t });
  b.fail(); b.fail(); assert.equal(b.open, false); b.fail(); assert.equal(b.open, true);
  t = 300_001; assert.equal(b.open, false);
});
test('failover order, and a caller interrupting is not a failure', async () => {
  const b = new Breaker('a');
  const r = await firstWorking([{ name: 'a', breaker: b, ms: 50, run: () => Promise.reject(new Error('503')) }, { name: 'b', ms: 50, run: async () => 7 }]);
  assert.deepEqual(r, { value: 7, via: 'b' }); assert.equal(b.hits.length, 1);
  const c = new AbortController();
  const p = firstWorking([{ name: 'a', breaker: b, ms: 500, run: (s) => new Promise((_, rej) => s.addEventListener('abort', () => rej(s.reason))) }], c.signal);
  c.abort(new Error('spoke')); await assert.rejects(p, /spoke/); assert.equal(b.hits.length, 1);
});
test('model output is cleaned', () => {
  const r = cleanTurn(turn({ items: [{ name: ' LED \n बल्ब ', qty: '10', unit: 'पीस' }, { name: '', qty: 1, unit: '' }, { name: 'तार', qty: -5, unit: 7 }], phone: '98765 43210', line: 'RUN_CODE' }));
  assert.deepEqual(r.items, [{ name: 'LED बल्ब', qty: 10, unit: 'पीस' }, { name: 'तार', qty: null, unit: '' }]);
  assert.equal(r.phone, '919876543210'); assert.equal(r.line, 'NONE');
  assert.throws(() => cleanTurn({ action: 'pay' })); assert.throws(() => parseJson('sorry'));
  assert.deepEqual(parseJson('```json\n{"a":1}\n```'), { a: 1 });
});
test('Plivo signature matches values produced by the official Plivo SDK', () => {
  // Made with plivo@4.79.0 validateV3Signature.
  const p = { token: 'tok123', nonce: 'n-1' };
  const sdk = VECTORS;
  assert.equal(plivoSignature({ ...p, url: 'https://call.example.com/plivo/answer', params: { CallUUID: 'abc', From: '919876543210', To: '9180' } }), sdk[0]);
  assert.equal(plivoSignature({ ...p, url: 'https://call.example.com/plivo/after-dial?why=first', params: { CallUUID: 'abc', DialStatus: 'no-answer' } }), sdk[1]);
  assert.equal(plivoSignature({ ...p, url: 'https://call.example.com/x?b=2&a=1', method: 'GET' }), sdk[2]);
});
const VECTORS = ['M3U275e+EvVunJvlokn3gkAhl/QmHTUdtqW97eGYer4=', 'AuRRfk2UxBD3Q/xBMWmd39ZE0G5v2Znxqawx91+fyxs=', 'NvLQoLFf6uSBYIUDPTUBMWdwEwkqJsvaoCDwovC2Fao='];
test('stream tickets expire and cannot be edited', () => {
  const cfg = { streamSecret: 's'.repeat(30) }, now = 1e12;
  const p = streamPath(cfg, { mode: 'ai', callId: 'a-b', from: '919876543210' }, now);
  assert.deepEqual(readStreamPath(cfg, p, now), { mode: 'ai', callId: 'a-b', from: '919876543210' });
  assert.equal(readStreamPath(cfg, p, now + 400_000), null);
  assert.equal(readStreamPath(cfg, p.replace('919876543210', '919999999999'), now), null);
});
test('webhook and login checks', () => {
  const raw = Buffer.from('{}'), sig = 'sha256=' + createHmac('sha256', 'k').update(raw).digest('hex');
  assert.ok(metaOk('k', raw, sig)); assert.ok(!metaOk('k', raw, sig.replace(/.$/, 'z'))); assert.ok(!metaOk('', raw, sig)); assert.ok(!metaOk('k', {}, sig));
  const h = 'Basic ' + Buffer.from('shop:pa:ss').toString('base64');
  assert.ok(basicAuth(h, 'shop', 'pa:ss')); assert.ok(!basicAuth(h, 'shop', '')); assert.ok(!basicAuth(undefined, 'shop', 'x'));
});
test('WhatsApp values never break template rules', () => {
  assert.equal(waText('a\n\tb     c'), 'a b c'); assert.equal(waText(''), '-');
  const long = itemSummary(Array.from({ length: 60 }, (_, i) => ({ name: `Havells MCB 32 amp ${i}`, qty: 1, unit: 'पीस' })));
  assert.ok(long.length < 600); assert.match(long, /अन्य आइटम$/);
});
test('Indian day changes at Indian midnight', () => {
  assert.equal(ist(new Date('2026-12-17T18:29:00Z')).day, '2026-12-17');
  assert.deepEqual(ist(new Date('2026-12-17T18:30:00Z')), { day: '2026-12-18', month: '2026-12', time: '00:00' });
});
test('cost maths', () => {
  const r = { usdInr: 100, geminiAudioIn: 0.5, geminiTextIn: 0.25, geminiOut: 1.5, geminiTtsOut: 12, sarvamTtsPer10k: 20, sarvamSttPerHour: 30, plivoPerMin: 0.4 };
  assert.ok(Math.abs(aiCost({ geminiAudioIn: 1e6, sarvamTtsChars: 10_000, sarvamSttSec: 3600 }, r) - 100) < 1e-9);
  assert.equal(phoneCost(61, r), 0.6000000000000001);
});
