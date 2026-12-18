// Failover tools: a service that keeps failing is skipped for a while instead of making callers wait.
import { log } from './log.js';

export class Breaker {
  constructor(name, { failures = 3, windowMs = 60_000, openMs = 300_000, now = Date.now } = {}) {
    Object.assign(this, { name, failures, windowMs, openMs, now, hits: [], openUntil: 0 });
  }
  get open() { return this.now() < this.openUntil; }
  ok() { this.hits = []; this.openUntil = 0; }
  fail() {
    const t = this.now();
    this.hits = this.hits.filter((h) => t - h < this.windowMs);
    this.hits.push(t);
    if (this.hits.length >= this.failures && !this.open) {
      this.openUntil = t + this.openMs;
      log.warn('service_skipped', { service: this.name, forSeconds: this.openMs / 1000 });
    }
  }
}

/** Runs fn with a deadline and the caller's cancel signal. */
export async function withDeadline(fn, ms, signal) {
  const t = AbortSignal.timeout(ms);
  return fn(signal ? AbortSignal.any([signal, t]) : t);
}

/**
 * Tries each step in order until one works. `steps`: [{ name, breaker, ms, run(signal) }].
 * A caller cancelling (they spoke again) is not a service failure.
 */
export async function firstWorking(steps, signal) {
  const errors = [];
  for (const s of steps) {
    if (signal?.aborted) throw signal.reason;
    if (s.breaker?.open) { errors.push(`${s.name}: skipped`); continue; }
    try {
      const value = await withDeadline(s.run, s.ms, signal);
      s.breaker?.ok();
      return { value, via: s.name };
    } catch (err) {
      if (signal?.aborted) throw err;
      s.breaker?.fail();
      errors.push(`${s.name}: ${err.message}`);
      log.warn('service_failed', { service: s.name, err });
    }
  }
  throw new Error(`Every option failed (${errors.join('; ')})`);
}

export class HttpError extends Error {
  constructor(service, status, body) {
    super(`${service} HTTP ${status}: ${String(body).slice(0, 200)}`);
    this.status = status;
  }
}
export async function postJson(service, url, { headers, body, signal }) {
  const r = await fetch(url, {
    method: 'POST', signal, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  if (!r.ok) throw new HttpError(service, r.status, await r.text().catch(() => ''));
  return r.json();
}
