// Sends queued WhatsApp messages, emails and sheet rows. Failures are retried with growing gaps.
import nodemailer from 'nodemailer';
import { postJson, HttpError } from './reliability.js';
import { Usage } from './usage.js';
import { log } from './log.js';

const WAIT = [10, 60, 300, 1800, 7200, 21600]; // seconds before each new attempt
export class Permanent extends Error {}

export function createOutbox({ cfg, store, brain, fetchJson = postJson }) {
  const mail = cfg.smtp.url ? nodemailer.createTransport(cfg.smtp.url) : null;
  const send = {
    async whatsapp(p) {
      let r;
      try {
        r = await fetchJson('whatsapp', `${cfg.whatsapp.base}/${cfg.whatsapp.phoneNumberId}/messages`, {
          headers: { authorization: `Bearer ${cfg.whatsapp.token}` }, signal: AbortSignal.timeout(15_000),
          body: {
            messaging_product: 'whatsapp', to: p.to, type: 'template',
            template: { name: p.template, language: { code: cfg.whatsapp.lang }, components: [{ type: 'body', parameters: p.params.map((text) => ({ type: 'text', text })) }] },
          },
        });
      } catch (e) {
        // 401/403 = token problem: worth retrying after someone fixes it. Other 4xx = this message can never work.
        if (e instanceof HttpError && e.status >= 400 && e.status < 500 && ![401, 403, 408, 429].includes(e.status) && !/"code":\s*(4|80007|130429|131048|131056)\b/.test(e.message)) throw new Permanent(e.message);
        throw e;
      }
      return r.messages?.[0]?.id || null;
    },
    /** Payment reminder. Not sent at all if the balance became 0 in the meantime. */
    async due_whatsapp(p) {
      const m = await store.dues.message(p.dueId);
      const id = m && await send.whatsapp(m);
      await store.dues.messageSent(p.contactId, Boolean(m));
      return id;
    },
    async email(p) {
      if (!mail) throw new Permanent('SMTP_URL is not set');
      await mail.sendMail({ from: cfg.smtp.from, to: p.to, subject: p.subject, text: p.text });
    },
    async sheet(p) {
      const r = await fetchJson('sheet', cfg.sheet.url, { body: { secret: cfg.sheet.secret, ...p }, signal: AbortSignal.timeout(30_000) });
      if (!r.ok) throw new Error(`Sheet said: ${r.error || 'unknown error'}`);
    },
    async voicemail(p) {
      const v = (await store.q('SELECT audio, processed FROM voicemails WHERE call_id=$1', [p.callId])).rows[0];
      if (!v || v.processed) return;
      const usage = new Usage();
      const r = await brain.turn({ audio: v.audio, usage, slow: true, state: { items: p.items || [], name: p.name || '', phone: '', history: [{ who: 'bot', text: 'कृपया अपना नाम और पूरा ऑर्डर बोल दीजिए।' }], awaitingConfirm: null } });
      await store.finishVoicemail(p, r);
    },
  };

  async function runOne() {
    const { rows: [job] } = await store.q(
      `UPDATE outbox SET attempts=attempts+1, next_attempt_at=now()+interval '3 minutes'
       WHERE id=(SELECT id FROM outbox WHERE status='pending' AND next_attempt_at<=now() ORDER BY next_attempt_at, id FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`);
    if (!job) return false;
    try {
      const providerId = await send[job.kind](job.payload);
      await store.q(`UPDATE outbox SET status='sent', sent_at=now(), provider_id=$2, last_error=NULL WHERE id=$1`, [job.id, providerId || null]);
    } catch (err) {
      const over = err instanceof Permanent || job.attempts > WAIT.length;
      log.warn('send_failed', { kind: job.kind, id: job.id, attempt: job.attempts, over, err });
      await store.q(`UPDATE outbox SET status=$2, last_error=$3, next_attempt_at=now()+make_interval(secs=>$4) WHERE id=$1`,
        [job.id, over ? 'failed' : 'pending', String(err.message).slice(0, 500), WAIT[Math.min(job.attempts, WAIT.length) - 1]]);
      if (over) await onGivenUp({ ...job, last_error: err.message });
      else if (job.attempts === 3) {
        await store.alertAgency(`retrying:${job.kind}:${new Date().toISOString().slice(0, 10)}`, `${cfg.shop.name}: ${job.kind} is failing, still retrying`, err.message);
      }
    }
    return true;
  }

  /** Someone has to know when a message will never arrive. */
  async function onGivenUp(job) {
    await store.alertAgency(`outbox:${job.id}`, `${cfg.shop.name}: ${job.kind} message failed`, `Outbox #${job.id} (${job.dedupe_key})\n${job.last_error}`);
    if (/^order:\d+:customer$/.test(job.dedupe_key)) {
      await store.alertOwner(`undelivered:${job.id}`, `ग्राहक +${job.payload.to} को WhatsApp नहीं पहुँचा। इंक्वायरी ${job.dedupe_key.split(':')[1]} के लिए उन्हें कॉल करें`);
    }
    if (job.kind === 'due_whatsapp') await store.dues.messageFailed(job.payload.contactId);
    if (job.kind === 'voicemail') await store.alertOwner(`voicemail:${job.id}`, `ग्राहक +${job.payload.phone || ''} का रिकॉर्ड किया ऑर्डर डैशबोर्ड पर सुनें`);
  }

  let timer, busy = false, stopped = false;
  return {
    runOne,
    async drain() { while (await runOne()); },
    start() {
      const tick = async () => {
        if (busy || stopped) return;
        busy = true;
        try { while (!stopped && (await runOne())); } catch (err) { log.warn('outbox_error', { err }); }
        busy = false;
      };
      timer = setInterval(tick, 2000);
    },
    stop() { stopped = true; clearInterval(timer); },
    /** Delivery receipts from WhatsApp. */
    async receipt(providerId, status, error) {
      if (status === 'failed') {
        const { rows: [job] } = await store.q(`UPDATE outbox SET status='failed', last_error=$2 WHERE provider_id=$1 AND status<>'failed' RETURNING *`, [providerId, error || 'WhatsApp could not deliver it']);
        if (job) await onGivenUp(job);
      } else if (['delivered', 'read'].includes(status)) {
        await store.q(`UPDATE outbox SET status='delivered' WHERE provider_id=$1 AND status='sent'`, [providerId]);
      }
    },
  };
}
