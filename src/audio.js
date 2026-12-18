// Phone audio helpers. Plivo sends and accepts 8 kHz mono mu-law: 1 byte per sample, 160 bytes = 20 ms.
export const FRAME = 160;
export const BYTES_PER_MS = 8;

const DECODE = new Int16Array(256);
for (let i = 0; i < 256; i++) {
  const u = ~i & 0xff;
  const t = (((u & 0x0f) << 3) + 0x84) << ((u & 0x70) >> 4);
  DECODE[i] = u & 0x80 ? 0x84 - t : t - 0x84;
}
export function encodeSample(s) {
  const sign = s < 0 ? 0x80 : 0;
  let m = Math.min(Math.abs(s), 32635) + 0x84;
  let exp = 7;
  for (let mask = 0x4000; (m & mask) === 0 && exp > 0; exp--, mask >>= 1);
  return ~(sign | (exp << 4) | ((m >> (exp + 3)) & 0x0f)) & 0xff;
}
export function mulawToPcm(buf) {
  const out = Buffer.alloc(buf.length * 2);
  for (let i = 0; i < buf.length; i++) out.writeInt16LE(DECODE[buf[i]], i * 2);
  return out;
}
export function rms(buf) {
  let sum = 0;
  for (let i = 0; i < buf.length; i++) { const v = DECODE[buf[i]]; sum += v * v; }
  return buf.length ? Math.sqrt(sum / buf.length) : 0;
}
/** Mu-law in, 16-bit PCM WAV out (what the speech models accept). */
export function mulawToWav(buf) {
  const pcm = mulawToPcm(buf);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(8000, 24); h.writeUInt32LE(16000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
/** Vendors return raw mu-law, but if a WAV header ever appears, drop it so it is not played as a click. */
export function stripWavHeader(buf) {
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'RIFF') return buf;
  const i = buf.indexOf('data', 12, 'latin1');
  return i < 0 ? buf : buf.subarray(i + 8);
}

/**
 * Splits a caller's audio into spoken turns using loudness, measured in 20 ms frames.
 * It is frame-counted, not clock-based, so it behaves the same in tests and on live calls.
 */
export class TurnDetector {
  constructor({ endSilenceMs = 700, maxTurnMs = 20000 } = {}) {
    this.endFrames = Math.round(endSilenceMs / 20);
    this.maxFrames = Math.round(maxTurnMs / 20);
    this.floor = 100;
    this.reset();
  }
  reset() { this.speaking = false; this.frames = []; this.pre = []; this.hot = 0; this.quiet = 0; this.voiced = 0; }
  /** @returns {{type:'start'}|{type:'end',audio:Buffer}|null} */
  push(frame, botTalking) {
    const level = rms(frame);
    // While the bot talks, phone echo can look like speech: ask for a louder, longer sound before interrupting.
    const limit = botTalking ? Math.max(900, this.floor * 5) : Math.max(350, this.floor * 3);
    const loud = level > limit;
    if (!this.speaking) {
      if (!loud) this.floor = Math.min(1200, Math.max(30, this.floor * 0.95 + level * 0.05));
      this.pre.push(frame);
      if (this.pre.length > 20) this.pre.shift();
      this.hot = loud ? this.hot + 1 : Math.max(0, this.hot - 2);
      if (this.hot >= (botTalking ? 12 : 3)) {
        this.speaking = true; this.frames = this.pre; this.pre = [];
        this.voiced = this.hot; this.quiet = 0; this.hot = 0;
        return { type: 'start' };
      }
      return null;
    }
    this.frames.push(frame);
    if (loud) { this.voiced++; this.quiet = 0; } else this.quiet++;
    if (this.quiet >= this.endFrames || this.frames.length >= this.maxFrames) {
      const audio = Buffer.concat(this.frames);
      const real = this.voiced >= 8; // under 160 ms of sound is a cough or a click
      this.reset();
      return { type: 'end', audio: real ? audio : null };
    }
    return null;
  }
}
