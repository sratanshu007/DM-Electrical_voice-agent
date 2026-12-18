// Speaks text. Order: saved recording -> Sarvam -> Gemini. Output is always 8 kHz mu-law.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { Breaker, HttpError, postJson } from './reliability.js';
import { stripWavHeader } from './audio.js';
import { fixedLines } from './lines.js';
import { log } from './log.js';

export function createTts(cfg) {
  const t = cfg.tts;
  const texts = fixedLines(cfg);
  const lineDir = path.join(cfg.dataDir, 'lines');
  const cacheDir = path.join(cfg.dataDir, 'tts-cache');
  const voice = `${t.model}|${t.speaker}|${t.pace}`;
  const hash = (s) => createHash('sha256').update(`${voice}|${s}`).digest('hex').slice(0, 32);
  const lineFile = (code) => path.join(lineDir, `${code}-${hash(texts[code]).slice(0, 8)}.ulaw`);
  const memory = new Map();
  const breakers = { sarvam: new Breaker('sarvam-tts'), gemini: new Breaker('gemini-tts') };

  async function save(file, buf) {
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile(tmp, buf);
    await rename(tmp, file); // a crash can never leave a half-written recording behind
  }

  /** Streams from Sarvam. Throws if the first sound is not here within firstByteMs. */
  async function* sarvam(text, { signal, usage, firstByteMs = t.firstByteMs }) {
    const ctl = new AbortController();
    const sig = signal ? AbortSignal.any([signal, ctl.signal]) : ctl.signal;
    let timer = setTimeout(() => ctl.abort(new Error('Sarvam was too slow')), firstByteMs);
    const bump = (ms) => { clearTimeout(timer); timer = setTimeout(() => ctl.abort(new Error('Sarvam stalled')), ms); };
    try {
      const r = await fetch(`${t.sarvamBase}/text-to-speech/stream`, {
        method: 'POST', signal: sig,
        headers: { 'content-type': 'application/json', 'api-subscription-key': t.sarvamKey },
        body: JSON.stringify({
          text, language_code: 'hi-IN', model: t.model, speaker: t.speaker, pace: t.pace,
          speech_sample_rate: 8000, output_audio_codec: 'mulaw', enable_preprocessing: true,
        }),
      });
      if (!r.ok) throw new HttpError('sarvam-tts', r.status, await r.text().catch(() => ''));
      usage?.add({ sarvamTtsChars: [...text].length });
      let first = true, any = false;
      for await (const chunk of r.body) {
        bump(2500);
        const buf = first ? stripWavHeader(Buffer.from(chunk)) : Buffer.from(chunk);
        first = false;
        if (buf.length) { any = true; yield buf; }
      }
      if (!any) throw new Error('Sarvam returned no audio');
    } finally { clearTimeout(timer); ctl.abort(); }
  }

  async function gemini(text, { signal, usage }) {
    const dl = AbortSignal.timeout(t.geminiTimeoutMs);
    const r = await postJson('gemini-tts', `${cfg.brain.geminiBase}/v1beta/interactions`, {
      headers: { 'x-goog-api-key': cfg.brain.geminiKey }, signal: signal ? AbortSignal.any([signal, dl]) : dl,
      body: {
        model: t.geminiModel, store: false,
        input: [{ type: 'user_input', content: [{ type: 'text', text }] }],
        response_format: { type: 'audio', mime_type: 'audio/mulaw', sample_rate: 8000 },
        generation_config: { speech_config: [{ voice: t.geminiVoice }] },
      },
    });
    const data = (r.steps || []).filter((s) => s.type === 'model_output').flatMap((s) => s.content || [])
      .find((c) => c.type === 'audio')?.data || r.output_audio?.data;
    if (!data) throw new Error('Gemini TTS returned no audio');
    usage?.add({ geminiTtsOut: r.usage?.total_output_tokens || 0 });
    return stripWavHeader(Buffer.from(data, 'base64'));
  }

  async function* live(text, o) {
    if (!breakers.sarvam.open) {
      let started = false;
      try {
        for await (const c of sarvam(text, o)) { started = true; yield c; }
        breakers.sarvam.ok();
        return;
      } catch (err) {
        if (o.signal?.aborted) throw err;
        breakers.sarvam.fail();
        log.warn('service_failed', { service: 'sarvam-tts', started, err });
        if (started) throw err; // half the sentence was already heard: do not start it again in another voice
      }
    }
    if (breakers.gemini.open) throw new Error('No voice service available');
    try { const b = await gemini(text, o); breakers.gemini.ok(); yield b; }
    catch (err) { if (!o.signal?.aborted) breakers.gemini.fail(); throw err; }
  }

  const api = {
    breakers, texts,
    /** Yields audio for text. Set cacheable=false for anything with a customer's name or number in it. */
    async *speak(text, { signal, usage, cacheable = true } = {}) {
      const file = path.join(cacheDir, `${hash(text)}.ulaw`);
      if (cacheable) {
        const hit = await readFile(file).catch(() => null);
        if (hit?.length) { yield hit; return; }
      }
      const parts = [];
      for await (const c of live(text, { signal, usage })) { parts.push(c); yield c; }
      if (cacheable && text.length <= 120) save(file, Buffer.concat(parts)).catch((err) => log.warn('cache_write_failed', { err }));
    },
    /** Audio of a fixed line, or null if it was never built. */
    async line(code) {
      if (memory.has(code)) return memory.get(code);
      const buf = await readFile(lineFile(code)).catch(() => null);
      if (buf?.length) { memory.set(code, buf); return buf; }
      return null;
    },
    async missingLines() {
      const out = [];
      for (const code of Object.keys(texts)) if (!(await api.line(code))) out.push(code);
      return out;
    },
    /** Builds missing fixed lines. Uses Sarvam only, so every recording has the same voice. */
    async buildLines({ force = false } = {}) {
      const built = [];
      for (const code of Object.keys(texts)) {
        if (!force && (await api.line(code))) continue;
        const parts = [];
        for await (const c of sarvam(texts[code], { firstByteMs: 20_000 })) parts.push(c);
        const buf = Buffer.concat(parts);
        await save(lineFile(code), buf);
        memory.set(code, buf);
        built.push(code);
      }
      return built;
    },
    lineFile,
    async pruneCache(max = 5000) {
      const names = await readdir(cacheDir).catch(() => []);
      if (names.length <= max) return 0;
      const all = await Promise.all(names.map(async (n) => ({ n, m: (await stat(path.join(cacheDir, n))).mtimeMs })));
      const old = all.sort((a, b) => a.m - b.m).slice(0, names.length - max);
      await Promise.all(old.map((f) => unlink(path.join(cacheDir, f.n)).catch(() => {})));
      return old.length;
    },
  };
  return api;
}
