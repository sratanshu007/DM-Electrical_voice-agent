// Stand-ins for Gemini, Sarvam, WhatsApp and Plivo, so tests run free and offline.
import http from 'node:http';
import { WebSocket } from 'ws';
import { encodeSample } from '../src/audio.js';

export const SILENCE = Buffer.alloc(160, 0xff);
export function tone(ms, amp = 6000) {
  const b = Buffer.alloc(ms * 8);
  for (let i = 0; i < b.length; i++) b[i] = encodeSample(Math.round(amp * Math.sin((2 * Math.PI * 300 * i) / 8000)));
  return b;
}
export const turn = (o) => ({ heard: 'x', action: 'collect', items: [], customer_name: '', phone: '', say: '', line: 'NONE', ...o });

export async function mockVendors() {
  const m = {
    brainReplies: [], calls: [], down: new Set(), slow: new Map(), waStatus: 200, waSent: [], sheet: [],
    count: (n) => m.calls.filter((c) => c.name === n).length,
  };
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks); let body = {}; try { body = JSON.parse(raw); } catch { /* multipart */ }
    const p = new URL(req.url, 'http://x').pathname;
    const name = p.endsWith('/interactions') ? (/tts/.test(body.model) ? 'gemini-tts' : body.service_tier === 'priority' ? 'gemini-priority' : 'gemini')
      : p === '/text-to-speech/stream' ? 'sarvam-tts' : p === '/speech-to-text' ? 'sarvam-stt' : p === '/v2/chat/completions' ? 'sarvam-chat'
        : p.endsWith('/messages') ? 'whatsapp' : p === '/sheet' ? 'sheet' : p.endsWith('/Call/') ? 'plivo-call' : 'unknown';
    m.calls.push({ name, body, headers: req.headers });
    if (m.slow.has(name)) await new Promise((r) => setTimeout(r, m.slow.get(name)));
    const json = (s, o) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (m.down.has(name)) return json(503, { error: { code: 503, message: 'The model is overloaded', status: 'UNAVAILABLE' } });
    const usage = { total_input_tokens: 1000, total_output_tokens: 80, input_tokens_by_modality: [{ modality: 'audio', tokens: 50 }, { modality: 'text', tokens: 950 }] };
    const next = () => m.brainReplies.shift() || turn({ action: 'unclear', line: 'REPEAT' });
    if (name === 'gemini' || name === 'gemini-priority') return json(200, { id: 'i', status: 'completed', usage, steps: [{ type: 'thought' }, { type: 'model_output', content: [{ type: 'text', text: JSON.stringify(next()) }] }] });
    if (name === 'gemini-tts') return json(200, { id: 'i', status: 'completed', usage, steps: [{ type: 'model_output', content: [{ type: 'audio', data: tone(200, 2000).toString('base64') }] }] });
    if (name === 'sarvam-tts') { res.writeHead(200, { 'content-type': 'audio/mulaw' }); res.write(tone(200, 3000)); return setTimeout(() => res.end(tone(100, 3000)), 5); }
    if (name === 'sarvam-stt') return json(200, { transcript: 'दस बल्ब चाहिए', language_code: 'hi-IN' });
    if (name === 'sarvam-chat') return json(200, { choices: [{ message: { content: JSON.stringify(next()) } }] });
    if (name === 'whatsapp') {
      if (m.waStatus !== 200) return json(m.waStatus, { error: { code: m.waCode || 1, message: 'nope' } });
      m.waSent.push(body); return json(200, { messages: [{ id: `wamid.${m.waSent.length}` }] });
    }
    if (name === 'plivo-call') return json(201, { message: 'call fired', request_uuid: 'r1' });
    if (name === 'sheet') { m.sheet.push(body); return json(200, { ok: true }); }
    json(404, {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  m.url = `http://127.0.0.1:${server.address().port}`;
  m.close = () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); };
  m.reset = () => { m.brainReplies = []; m.calls = []; m.down.clear(); m.slow.clear(); m.waStatus = 200; m.waSent = []; m.sheet = []; };
  return m;
}

/** Plays the part of Plivo on one call. Confirms playback at once, so a test call takes milliseconds. */
export class FakePlivo {
  constructor(wsUrl, { holdPlayback = false } = {}) {
    this.heard = []; this.cleared = 0; this.holdPlayback = holdPlayback; this.waiters = []; this.closed = false;
    this.ws = new WebSocket(wsUrl);
    this.opened = new Promise((res, rej) => { this.ws.on('open', res); this.ws.on('error', rej); });
    this.done = new Promise((r) => this.ws.on('close', () => { this.closed = true; r(); this.wake(); }));
    this.ws.on('message', (d) => {
      const m = JSON.parse(d);
      if (m.event === 'playAudio') this.heard.push(Buffer.from(m.media.payload, 'base64'));
      if (m.event === 'clearAudio') { this.cleared++; }
      if (m.event === 'checkpoint') { this.lastMark = m.name; this.marks = (this.marks || 0) + 1; if (!this.holdPlayback) this.confirm(); }
      this.wake();
    });
  }
  confirm() { this.ws.send(JSON.stringify({ event: 'playedStream', streamId: 's1', name: this.lastMark })); }
  wake() { for (const w of this.waiters.splice(0)) w(); }
  async until(fn, ms = 8000) {
    const end = Date.now() + ms;
    while (!fn()) {
      if (Date.now() > end) throw new Error(`Timed out waiting for: ${fn}`);
      await new Promise((r) => { const t = setTimeout(r, 25); this.waiters.push(() => { clearTimeout(t); r(); }); });
    }
  }
  async start() { await this.opened; this.ws.send(JSON.stringify({ event: 'start', sequenceNumber: 0, start: { callId: 'c', streamId: 's1', mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000 } } })); }
  audio(buf) { for (let i = 0; i < buf.length; i += 160) this.ws.send(JSON.stringify({ event: 'media', streamId: 's1', media: { track: 'inbound', timestamp: '1', chunk: 1, payload: buf.subarray(i, i + 160).toString('base64') } })); }
  quiet(ms) { this.audio(Buffer.alloc(ms * 8, 0xff)); }
  speak(ms = 600) { this.quiet(100); this.audio(tone(ms)); this.quiet(800); }
  /** Speaks and waits until the bot has finished its answer (or the call ends). */
  async sayAndWait() { const n = this.marks || 0; this.speak(); await this.until(() => this.closed || (this.marks || 0) > n); await new Promise((r) => setTimeout(r, 30)); }
}
