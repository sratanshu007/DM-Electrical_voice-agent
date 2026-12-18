// Counts what each call consumed and turns it into rupees for the cost page.
export class Usage {
  constructor(start = {}) { this.v = { ...start }; }
  add(o) { for (const [k, n] of Object.entries(o)) if (n) this.v[k] = (this.v[k] || 0) + n; }
}
export function aiCost(v, r) {
  const usd = ((v.geminiAudioIn || 0) * r.geminiAudioIn + (v.geminiTextIn || 0) * r.geminiTextIn
    + (v.geminiOut || 0) * r.geminiOut + (v.geminiTtsOut || 0) * r.geminiTtsOut) / 1e6;
  return usd * r.usdInr + ((v.sarvamTtsChars || 0) / 10_000) * r.sarvamTtsPer10k
    + ((v.sarvamSttSec || 0) / 3600) * r.sarvamSttPerHour;
}
/** Plivo bills in 30-second steps. */
export const phoneCost = (seconds, r) => (Math.ceil(Math.max(0, seconds) / 30) / 2) * r.plivoPerMin;
