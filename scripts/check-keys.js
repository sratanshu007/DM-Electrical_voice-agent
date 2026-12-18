// Makes one small real request to each service, so a wrong key is found now and not on a customer's call.
import { loadConfig } from '../src/config.js';
import { createStore } from '../src/store.js';
import { createBrain } from '../src/brain.js';
import { createTts } from '../src/tts.js';
import { Usage } from '../src/usage.js';
const cfg = loadConfig();
const blank = { items: [], name: '', phone: '', history: [], awaitingConfirm: null };
let bad = 0;
const test = async (name, fn) => {
  const t = Date.now();
  try { console.log(`OK    ${name}  ${await fn() || ''}  (${Date.now() - t} ms)`); } catch (e) { bad++; console.log(`FAIL  ${name}  ${e.message}`); }
};
const voice = async (tts) => { const p = []; for await (const c of tts.speak('दस LED बल्ब और दो बंडल तार चाहिए, मेरा नाम रमेश है', { cacheable: false })) p.push(c); return Buffer.concat(p); };
let audio;
await test('Database', async () => { const s = createStore(cfg); await s.q('SELECT 1'); await s.pool.end(); });
await test('Sarvam voice', async () => { const t = createTts({ ...cfg, tts: { ...cfg.tts, firstByteMs: 10_000 } }); t.breakers.gemini.openUntil = Infinity; audio = await voice(t); return `${(audio.length / 8000).toFixed(1)} s of audio`; });
await test('Gemini voice (backup)', async () => { const t = createTts({ ...cfg, tts: { ...cfg.tts, geminiTimeoutMs: 20_000 } }); t.breakers.sarvam.openUntil = Infinity; const a = await voice(t); audio ??= a; return `${(a.length / 8000).toFixed(1)} s of audio`; });
const think = (skip) => async () => {
  if (!audio) throw new Error('skipped, no voice service worked');
  const b = createBrain(cfg); for (const k of skip) b.breakers[k].openUntil = Infinity;
  const r = await b.turn({ audio, state: blank, usage: new Usage(), slow: true });
  return `heard "${r.heard}" -> ${r.items.map((i) => `${i.qty} ${i.unit} ${i.name}`).join(', ')}`;
};
await test('Gemini understanding', think(['priority', 'sarvam']));
await test('Gemini Priority (backup)', think(['gemini', 'sarvam']));
await test('Sarvam understanding (backup)', think(['gemini', 'priority']));
if (cfg.whatsapp.enabled) await test('WhatsApp', async () => {
  const r = await fetch(`${cfg.whatsapp.base}/${cfg.whatsapp.phoneNumberId}?fields=display_phone_number,verified_name`, { headers: { authorization: `Bearer ${cfg.whatsapp.token}` } });
  const j = await r.json(); if (!r.ok) throw new Error(j.error?.message); return `${j.verified_name} ${j.display_phone_number}`;
});
process.exit(bad ? 1 : 0);
