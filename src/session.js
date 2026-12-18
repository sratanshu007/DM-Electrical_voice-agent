// One phone call. Receives the caller's audio, decides what to say next, and plays it back.
import { TurnDetector, FRAME, BYTES_PER_MS } from './audio.js';
import { Usage } from './usage.js';
import { isIndianMobile } from './config.js';
import { log } from './log.js';

const PRICE = /(₹|\brs\.?\b|rupee|rupaye|रुपय|रुपए|रुपये|रूपय)/i;
const listKey = (items) => JSON.stringify(items.map((i) => [i.name, i.qty, i.unit]));
export const spokenItems = (items) => items.map((i) => `${i.qty ?? ''} ${i.unit || ''} ${i.name}`.replace(/\s+/g, ' ').trim()).join(', ');

export class CallSession {
  /**
   * @param o.send(msg)      sends one JSON message to Plivo
   * @param o.finish(result) called exactly once: { next: 'hangup'|'transfer', call }
   * @param o.progress(call) called after each turn so a crash cannot lose the order
   */
  constructor({ cfg, brain, tts, callId, from, mode = 'ai', send, finish, progress = () => {} }) {
    Object.assign(this, { cfg, brain, tts, callId, from, mode, send, onFinish: finish, onProgress: progress });
    this.streamId = null;
    this.started = Date.now();
    this.usage = new Usage();
    this.vad = new TurnDetector({ endSilenceMs: cfg.call.endSilenceMs });
    const callerOk = isIndianMobile(from) && !cfg.shop.numbers.includes(from) && from !== cfg.plivo.number;
    this.needPhone = !callerOk;
    this.state = { items: [], name: '', phone: '', history: [], awaitingConfirm: null };
    this.flags = new Set();
    this.outcome = null;
    this.turns = 0; this.unclear = 0; this.idleFrames = 0; this.nudges = 0; this.askedName = 0; this.askedPhone = 0;
    this.talking = false; this.canInterrupt = true; this.thinking = null; this.heldAudio = null;
    this.speech = null; this.mark = 0; this.waiting = new Map(); this.rest = Buffer.alloc(0); this.voicemail = null; this.over = false;
  }

  // ---------- messages from Plivo ----------
  onMessage(m) {
    if (this.over) return;
    if (m.event === 'start') {
      this.streamId = m.start?.streamId;
      this.maxTimer = setTimeout(() => this.timeUp(), this.cfg.call.maxSeconds * 1000);
      (this.mode === 'voicemail' ? this.startVoicemail() : this.open()).catch((e) => this.crash(e));
    } else if (m.event === 'media' && (m.media?.track ?? 'inbound') === 'inbound') {
      this.onAudio(Buffer.from(m.media.payload, 'base64'));
    } else if (m.event === 'playedStream') {
      this.waiting.get(m.name)?.();
    }
  }

  onAudio(buf) {
    let b = this.rest.length ? Buffer.concat([this.rest, buf]) : buf;
    while (b.length >= FRAME) { this.onFrame(b.subarray(0, FRAME)); b = b.subarray(FRAME); if (this.over) return; }
    this.rest = Buffer.from(b);
  }

  onFrame(frame) {
    if (this.voicemail) return this.voicemailFrame(frame);
    if (this.talking && !this.canInterrupt) return;
    const ev = this.vad.push(Buffer.from(frame), this.talking);
    if (ev?.type === 'start') {
      this.idleFrames = 0;
      if (this.talking) this.stopTalking();
      // Caller went on speaking before we answered: drop that answer and treat both pieces as one sentence.
      if (this.thinking) { this.heldAudio = this.thinking.audio; this.thinking.ctl.abort(new Error('caller continued')); this.thinking = null; }
    } else if (ev?.type === 'end') {
      const held = this.heldAudio; this.heldAudio = null;
      const audio = held && ev.audio ? Buffer.concat([held, ev.audio]) : ev.audio || held;
      if (audio) this.onTurn(audio).catch((e) => this.crash(e));
    } else if (!this.vad.speaking && !this.talking && !this.thinking) {
      if (++this.idleFrames === 400) { this.idleFrames = 0; this.onSilence().catch((e) => this.crash(e)); } // 8 seconds
    }
  }

  // ---------- speaking ----------
  play(buf) {
    for (let i = 0; i < buf.length; i += 8000) {
      this.send({ event: 'playAudio', media: { contentType: 'audio/x-mulaw', sampleRate: 8000, payload: buf.subarray(i, i + 8000).toString('base64') } });
    }
  }
  releaseWaiting() { for (const done of [...this.waiting.values()]) done(); }
  stopTalking() {
    this.speech?.abort(new Error('interrupted'));
    this.send({ event: 'clearAudio', streamId: this.streamId });
    this.releaseWaiting();
  }

  /**
   * parts: [{ text, cacheable }] or [{ line: 'CODE' }]. Resolves when the caller has heard it all or interrupted.
   * Returns { ok, interrupted }. ok=false means a part could not be spoken at all.
   */
  async speak(parts, { interrupt = true } = {}) {
    if (this.over) return { ok: false, interrupted: false };
    this.speech?.abort(new Error('replaced'));
    const ctl = new AbortController();
    this.speech = ctl;
    this.canInterrupt = interrupt;
    this.talking = true;
    const t0 = Date.now();
    let bytes = 0, ok = true;
    const out = (b) => { bytes += b.length; this.play(b); };
    for (const p of parts) {
      if (ctl.signal.aborted || this.over) break;
      try {
        const saved = p.line ? await this.tts.line(p.line) : null;
        if (saved) { if (!ctl.signal.aborted) out(saved); } else {
          const text = p.line ? this.tts.texts[p.line] : p.text;
          for await (const c of this.tts.speak(text, { signal: ctl.signal, usage: this.usage, cacheable: p.line ? true : p.cacheable !== false })) {
            if (ctl.signal.aborted) break;
            out(c);
          }
        }
      } catch (err) {
        if (ctl.signal.aborted) break;
        ok = false; this.flags.add('voice_failed');
        log.error('speak_failed', { call: this.callId, err });
      }
    }
    if (!ctl.signal.aborted && bytes && !this.over) {
      const id = ++this.mark;
      const left = Math.max(0, bytes / BYTES_PER_MS - (Date.now() - t0));
      this.send({ event: 'checkpoint', streamId: this.streamId, name: `m${id}` });
      await new Promise((res) => {
        const timer = setTimeout(res, left + 3000); // if the "played" message never comes, do not hang
        this.waiting.set(`m${id}`, () => { clearTimeout(timer); res(); });
      });
      this.waiting.delete(`m${id}`);
    }
    const interrupted = ctl.signal.aborted;
    if (this.speech === ctl) { this.speech = null; this.talking = false; this.canInterrupt = true; this.idleFrames = 0; }
    return { ok, interrupted };
  }
  note(who, text) { if (text) this.state.history.push({ who, text }); }
  async say(parts, o) {
    this.note('bot', parts.map((p) => (p.line ? this.tts.texts[p.line] : p.text)).join(' '));
    return this.speak(parts, o);
  }

  // ---------- conversation ----------
  open() { return this.say([{ line: 'GREETING' }]); }

  async onSilence() {
    if (++this.nudges <= 2) return void (await this.say([{ line: 'STILL_THERE' }]));
    if (this.state.items.length) this.flags.add('not_confirmed');
    await this.end(this.state.items.length ? 'incomplete' : 'no_order', 'CLOSE_NO_ORDER');
  }

  async onTurn(audio) {
    const job = { audio, ctl: new AbortController() };
    this.thinking = job;
    this.nudges = 0;
    const filler = setTimeout(() => { if (this.thinking === job) this.speak([{ line: 'FILLER' }]).catch(() => {}); }, this.cfg.call.fillerAfterMs);
    let r;
    try {
      r = await this.brain.turn({ audio, state: this.state, signal: job.ctl.signal, usage: this.usage, task: this.task });
    } catch (err) {
      if (job.ctl.signal.aborted || this.over || this.ending) return;
      log.error('brain_down', { call: this.callId, err });
      this.thinking = null;
      this.flags.add('ai_down');
      return this.brainFailed(audio);
    } finally { clearTimeout(filler); }
    if (this.thinking !== job || this.over || this.ending) return;
    this.thinking = null;
    this.turns++;
    this.note('caller', r.heard);
    const plan = this.decide(r);
    this.onProgress(this.snapshot());
    if (plan.end) return this.end(plan.end, plan.endLine, plan.next);
    const res = await this.say(plan.parts);
    // The list could not be read out, so nobody can confirm it. Keep the order and let staff check it.
    if (plan.readback && !res.ok) { this.flags.add('not_confirmed'); return this.end('incomplete', 'CALL_BACK'); }
  }

  brainFailed(audio) { return this.startVoicemail([audio]); }

  /** The model understands the words; these fixed rules decide what may happen next. */
  decide(r) {
    const s = this.state;
    if (r.name) s.name = r.name;
    if (r.phone && isIndianMobile(r.phone)) s.phone = r.phone;
    // An empty list from the model is kept only when the caller was correcting something.
    if (r.items.length || r.action === 'correction') s.items = r.items;
    if (s.awaitingConfirm && s.awaitingConfirm !== listKey(s.items)) s.awaitingConfirm = null;

    if (r.action === 'talk_to_human') {
      return this.cfg.shop.staffNumber
        ? { end: 'transferred', endLine: 'TRANSFER', next: 'transfer' }
        : (this.flags.add('wants_call_back'), { end: s.items.length ? 'incomplete' : 'call_back', endLine: 'CALL_BACK' });
    }
    if (r.action === 'no_order' && !s.items.length) return { end: 'no_order', endLine: 'CLOSE_NO_ORDER' };
    if (r.action === 'unclear') {
      if (++this.unclear >= 3) {
        this.flags.add('hard_to_hear');
        return this.cfg.shop.staffNumber
          ? { end: 'transferred', endLine: 'TRANSFER', next: 'transfer' }
          : { end: s.items.length ? 'incomplete' : 'call_back', endLine: 'CALL_BACK' };
      }
      return { parts: [{ line: 'REPEAT' }] };
    }
    this.unclear = 0;
    if (r.action === 'confirmed' && s.awaitingConfirm) return { end: 'order', endLine: 'CLOSING' };

    const waitingForDetails = s.items.length && (this.askedName || this.askedPhone) && r.action === 'collect' && this.finishing;
    if (['finished', 'confirmed', 'no_order'].includes(r.action) || waitingForDetails) {
      if (!s.items.length) return { parts: [{ line: 'ASK_ITEM' }] };
      this.finishing = true;
      const noQty = s.items.find((i) => i.qty === null);
      if (noQty && !this.askedQty) { this.askedQty = true; return { parts: [{ text: `${noQty.name},` }, { line: 'ASK_QTY' }] }; }
      if (!s.name && this.askedName < 2) { this.askedName++; return { parts: [{ line: 'ASK_NAME' }] }; }
      if (this.needPhone && !s.phone && this.askedPhone < 2) { this.askedPhone++; return { parts: [{ line: 'ASK_PHONE' }] }; }
      return this.readback();
    }
    if (r.action === 'correction' && s.items.length && r.line === 'NONE') return this.readback();

    let { say, line } = r;
    if (PRICE.test(say)) { say = ''; line = 'NO_PRICE'; } // the shop never quotes prices by phone
    const parts = [];
    if (say) parts.push({ text: say, cacheable: !(s.name && say.includes(s.name)) && !/\d{6,}/.test(say) });
    if (line === 'NO_PRICE') parts.push({ line }, { line: s.items.length ? 'ANYTHING_ELSE' : 'ASK_ITEM' });
    else if (line === 'ANYTHING_ELSE') parts.push({ line: this.turns % 2 ? line : 'ANYTHING_ELSE_2' });
    else if (line !== 'NONE') parts.push({ line });
    if (!parts.length || (line === 'NONE' && !/[?？]/.test(say))) parts.push({ line: s.items.length ? 'ANYTHING_ELSE' : 'ASK_ITEM' });
    return { parts };
  }

  /** Built from stored data, not by the model, so what the caller hears is exactly what the shop receives. */
  readback() {
    const s = this.state;
    s.awaitingConfirm = listKey(s.items);
    const who = s.name ? `${s.name} जी, ` : '';
    return { readback: true, parts: [{ text: `${who}आपने लिखवाया है: ${spokenItems(s.items)}।`, cacheable: false }, { line: 'CONFIRM' }] };
  }

  async timeUp() {
    if (this.over || this.ending || this.voicemail) return;
    this.thinking?.ctl.abort(new Error('time up')); this.thinking = null;
    this.flags.add('time_up'); this.flags.add('not_confirmed');
    await this.end(this.state.items.length ? 'incomplete' : 'call_back', 'TIME_UP').catch((e) => this.crash(e));
  }

  // ---------- safety net: plain recording when no AI is available ----------
  async startVoicemail(already = []) {
    this.vad.reset();
    const v = { chunks: already.length ? [...already] : [], frames: 0, quiet: 0, heard: already.length > 0, live: false, done: false };
    this.voicemail = v;
    clearTimeout(this.maxTimer);
    await this.speak([{ line: 'VOICEMAIL' }], { interrupt: false });
    v.live = true;
    this.vmTimer = setTimeout(() => this.endVoicemail().catch((e) => this.crash(e)), 75_000);
  }
  voicemailFrame(frame) {
    const v = this.voicemail;
    if (!v.live || v.done) return;
    v.chunks.push(Buffer.from(frame));
    const ev = this.vad.push(Buffer.from(frame), false);
    if (ev?.type === 'start') { v.heard = true; v.spoke = true; }
    v.quiet = this.vad.speaking ? 0 : v.quiet + 1;
    v.frames++;
    if (v.frames >= 3000 || (v.spoke && v.quiet >= 200) || (!v.spoke && v.frames >= 500)) this.endVoicemail().catch((e) => this.crash(e));
  }
  async endVoicemail() {
    if (this.voicemail.done) return;
    this.voicemail.done = true;
    clearTimeout(this.vmTimer);
    await this.end(this.voicemail.heard || this.state.items.length ? 'voicemail' : 'call_back', 'VOICEMAIL_THANKS');
  }

  // ---------- ending ----------
  /** line: a fixed line's code, or a ready list of parts. */
  async end(outcome, line, next = 'hangup') {
    if (this.ending) return;
    this.ending = true;
    this.outcome = outcome;
    if (line) await this.say(Array.isArray(line) ? line : [{ line }], { interrupt: false });
    this.close(next);
  }
  crash(err) {
    log.error('call_error', { call: this.callId, err });
    this.flags.add('system_error');
    this.close(this.cfg.shop.staffNumber && !this.outcome ? 'transfer' : 'hangup');
  }
  /** Also called when the caller hangs up, so whatever was collected is still saved. */
  close(next = 'hangup') {
    if (this.over) return;
    this.over = true;
    clearTimeout(this.maxTimer); clearTimeout(this.vmTimer);
    this.thinking?.ctl.abort(new Error('call over'));
    this.speech?.abort(new Error('call over'));
    this.releaseWaiting();
    this.outcome ??= this.outcomeWhenCut(next);
    this.onFinish({ next, call: this.snapshot() });
  }
  outcomeWhenCut(next) {
    if (this.voicemail?.heard) return 'voicemail';
    if (this.state.items.length) { this.flags.add('caller_hung_up'); this.flags.add('not_confirmed'); return 'incomplete'; }
    return next === 'transfer' ? 'transferred' : this.mode === 'voicemail' ? 'call_back' : 'no_order';
  }
  snapshot() {
    const v = this.voicemail;
    return {
      callId: this.callId, mode: this.mode, from: this.from, outcome: this.outcome, turns: this.turns, flags: [...this.flags],
      seconds: Math.round((Date.now() - this.started) / 1000), usage: this.usage.v,
      name: this.state.name, phone: this.state.phone || (this.needPhone ? '' : this.from),
      items: this.state.items, transcript: this.state.history,
      voicemail: this.over && v?.heard ? Buffer.concat(v.chunks) : null,
    };
  }
}
