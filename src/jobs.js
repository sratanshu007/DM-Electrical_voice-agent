import { ist } from './time.js';
import { log } from './log.js';

/** Runs every 30 seconds. Each job is safe to repeat, so a restart never loses or doubles a report. */
export function createJobs({ cfg, store, tts, sessions }) {
  let nextDues = 0;
  let lastDaily = '';
  async function tick(now = new Date()) {
    const t = ist(now);
    await store.loadUnsaved();
    await store.recoverCalls([...sessions.keys()]);
    const yesterday = ist(new Date(now.getTime() - 86_400_000)).day;
    // Server was off at report time yesterday: send it now, if there were calls.
    if (!(await store.q('SELECT 1 FROM outbox WHERE dedupe_key LIKE $1 LIMIT 1', [`daily:${yesterday}%`])).rowCount
      && (await store.dayReport(yesterday)).total) await store.queueDailyReport(yesterday);
    if (t.time >= cfg.reportTime) await store.queueDailyReport(t.day);
    if (Date.now() >= nextDues) {
      // A dues problem must never hold up orders or the daily report.
      await store.dues.tick({ now, room: sessions.size < Math.ceil(cfg.call.maxConcurrent / 2) }).catch((err) => { nextDues = Date.now() + 120_000; log.error('dues_failed', { err }); });
    }
    if (lastDaily !== t.day) { lastDaily = t.day; await store.purge(); await tts.pruneCache(); }
  }
  let timer, busy = false;
  return {
    tick,
    start() {
      timer = setInterval(async () => {
        if (busy) return; busy = true;
        try { await tick(); } catch (err) { log.warn('job_failed', { err }); }
        busy = false;
      }, 30_000);
    },
    stop: () => clearInterval(timer),
  };
}
