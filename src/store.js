import pg from 'pg';
import { readdir, readFile, writeFile, mkdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from './log.js';
import { ist, showDay } from './time.js';
import { spokenItems } from './session.js';
import { isIndianMobile } from './config.js';

const DAY = `(started_at AT TIME ZONE 'Asia/Kolkata')`;
/** WhatsApp refuses template values with line breaks, tabs or empty text. */
export const waText = (v, max = 600) => {
  const t = String(v ?? '').replace(/\s+/g, ' ').trim() || '-';
  return t.length <= max ? t : t.slice(0, max - 1) + '…';
};
export function itemSummary(items, max = 550) {
  const all = items.map((i) => `${i.name} - ${i.qty ?? 'मात्रा पूछनी है'}${i.unit ? ' ' + i.unit : ''}`);
  const out = [];
  let len = 0;
  for (const a of all) {
    if (len + a.length > max) return `${out.join(', ')} और ${all.length - out.length} अन्य आइटम`;
    out.push(a); len += a.length + 2;
  }
  return out.join(', ');
}
const REASON = {
  not_confirmed: 'ग्राहक ने लिस्ट पक्की नहीं की', caller_hung_up: 'कॉल बीच में कटी', time_up: 'समय सीमा पूरी हुई',
  hard_to_hear: 'आवाज़ साफ़ नहीं थी', wants_call_back: 'ग्राहक बात करना चाहता है',
};
export const reasons = (flags) => flags.map((f) => REASON[f]).filter(Boolean).join(', ');

export function createStore(cfg) {
  const pool = new pg.Pool({ connectionString: cfg.databaseUrl, max: 10, connectionTimeoutMillis: 3000, statement_timeout: 10_000 });
  pool.on('error', (err) => log.error('db_pool', { err }));
  const spool = path.join(cfg.dataDir, 'unsaved-calls');
  const q = (sql, p) => pool.query(sql, p);
  const tx = async (fn) => {
    const c = await pool.connect();
    try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
    catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
    finally { c.release(); }
  };
  const put = (c, kind, key, payload) => c.query(
    'INSERT INTO outbox (kind, dedupe_key, payload) VALUES ($1,$2,$3) ON CONFLICT (dedupe_key) DO NOTHING', [kind, key, JSON.stringify(payload)]);
  const wa = (c, key, to, template, params) => (cfg.whatsapp.enabled ? put(c, 'whatsapp', key, { to, template, params: params.map((x) => waText(x)) }) : null);
  const owners = async (c, key, template, params) => { for (const to of cfg.shop.ownerWhatsapp) await wa(c, `${key}:${to}`, to, template, params); };
  const T = cfg.whatsapp.templates;

  async function writeOrder(c, call) {
    const ins = await c.query(
      `INSERT INTO orders (call_id, customer_name, phone, items, confirmed) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (call_id) DO NOTHING RETURNING id, created_at`,
      [call.callId, call.name, call.phone, JSON.stringify(call.items), call.outcome === 'order']);
    if (!ins.rowCount) return false;
    const { id, created_at } = ins.rows[0];
    const list = itemSummary(call.items);
    const note = call.outcome === 'order' ? 'ग्राहक ने लिस्ट पक्की की है' : `फॉलो-अप करें: ${reasons(call.flags) || 'जानकारी अधूरी है'}`;
    if (isIndianMobile(call.phone)) await wa(c, `order:${id}:customer`, call.phone, T.customer, [call.name || 'ग्राहक', cfg.shop.name, list]);
    await owners(c, `order:${id}:owner`, T.owner, [String(id), call.name || 'नाम नहीं बताया', call.phone ? '+' + call.phone : 'नहीं मिला', list, note]);
    if (cfg.sheet.url) await put(c, 'sheet', `order:${id}:sheet`, {
      order_id: id, date: ist(created_at).day, time: ist(created_at).time, name: call.name, phone: call.phone, items: spokenItems(call.items), note,
    });
    return true;
  }

  async function saveVoicemail(c, call) {
    const audio = Buffer.isBuffer(call.voicemail) ? call.voicemail : Buffer.from(call.voicemail, 'base64');
    await c.query('INSERT INTO voicemails (call_id, audio) VALUES ($1,$2) ON CONFLICT DO NOTHING', [call.callId, audio]);
    await put(c, 'voicemail', `voicemail:${call.callId}`, { callId: call.callId, name: call.name, phone: call.phone, items: call.items });
  }
  const callBack = (c, call, why) => owners(c, `callback:${call.callId}`, T.alert, [`ग्राहक ${call.phone ? '+' + call.phone : '(नंबर नहीं मिला)'} को कॉल करें। कारण: ${why}`]);

  const api = {
    pool, q, tx, owners, putIn: put, put: (kind, key, payload) => put(pool, kind, key, payload),
    alertOwner: (key, text) => owners(pool, `alert:${key}`, T.alert, [text]),
    async alertAgency(key, subject, text) {
      log.error('agency_alert', { subject });
      if (cfg.agencyEmail && cfg.smtp.url) await put(pool, 'email', `agency:${key}`, { to: [cfg.agencyEmail], subject, text });
    },

    async migrate() {
      const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'db');
      await q('CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY, at timestamptz DEFAULT now())');
      for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) {
        await tx(async (c) => {
          await c.query('SELECT pg_advisory_xact_lock(727001)');
          if ((await c.query('SELECT 1 FROM migrations WHERE name=$1', [f])).rowCount) return;
          await c.query(await readFile(path.join(dir, f), 'utf8'));
          await c.query('INSERT INTO migrations (name) VALUES ($1)', [f]);
        });
      }
    },

    startCall: (id, from) => q('INSERT INTO calls (id, from_number) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING', [id, from]),
    saveDraft: (call) => q(`UPDATE calls SET draft=$2, turns=$3 WHERE id=$1 AND status='in_progress'`,
      [call.callId, JSON.stringify({ ...call, voicemail: undefined }), call.turns]),

    /** Saves the finished call, the order and every message to send, all together or not at all. Safe to repeat. */
    async finishCall(call) {
      if (call.mode === 'reminder') return api.dues.finish(call);
      await tx(async (c) => {
        await c.query('INSERT INTO calls (id, from_number) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING', [call.callId, call.from]);
        const was = (await c.query('SELECT status FROM calls WHERE id=$1 FOR UPDATE', [call.callId])).rows[0];
        if (was.status === 'done') {
          // The same call came back for a message because staff did not pick up the transfer.
          if (call.mode !== 'voicemail') return;
          if (call.voicemail) await saveVoicemail(c, call);
          else await callBack(c, call, 'स्टाफ ने ट्रांसफर कॉल नहीं उठाई');
          return;
        }
        await c.query(
          `UPDATE calls SET status='done', ended_at=now(), seconds=GREATEST(seconds,$2), outcome=$3, turns=$4, flags=$5, transcript=$6, usage=$7, draft=NULL WHERE id=$1`,
          [call.callId, call.seconds, call.outcome, call.turns, JSON.stringify(call.flags), JSON.stringify(call.transcript), JSON.stringify(call.usage)]);
        if (call.voicemail) {
          await saveVoicemail(c, call);
        } else if (call.items.length) await writeOrder(c, call);
        else if (call.outcome === 'call_back') {
          await callBack(c, call, reasons(call.flags) || 'बात पूरी नहीं हुई');
        }
      });
      await api.checkLimits().catch((err) => log.warn('limit_check_failed', { err }));
    },
    /** If the database is down the call is written to disk and loaded later. */
    async finishCallSafely(call) {
      try { await api.finishCall(call); } catch (err) {
        log.error('call_not_saved_yet', { call: call.callId, err });
        await mkdir(spool, { recursive: true });
        const body = { ...call, voicemail: call.voicemail ? call.voicemail.toString('base64') : null };
        await writeFile(path.join(spool, `${call.callId.replace(/[^\w-]/g, '_')}.json`), JSON.stringify(body));
      }
    },
    async loadUnsaved() {
      for (const f of await readdir(spool).catch(() => [])) {
        const file = path.join(spool, f);
        try { await api.finishCall(JSON.parse(await readFile(file, 'utf8'))); await unlink(file); log.info('unsaved_call_loaded', { file: f }); }
        catch (err) { log.warn('unsaved_call_waiting', { file: f, err }); }
      }
    },
    /** Calls that were cut off by a server restart: keep whatever had been collected. */
    async recoverCalls(activeIds = []) {
      const { rows } = await q(`SELECT id, from_number, draft FROM calls WHERE status='in_progress' AND started_at < now() - interval '15 minutes' AND NOT (id = ANY($1))`, [activeIds]);
      for (const r of rows) {
        const d = r.draft;
        if (d?.mode === 'reminder') await api.dues.finish({ ...d, outcome: d.outcome || 'no_reply' });
        else if (d) await api.finishCall({ ...d, voicemail: null, outcome: d.items.length ? 'incomplete' : 'call_back', flags: [...new Set([...d.flags, 'not_confirmed', 'caller_hung_up'])] });
        else await q(`UPDATE calls SET status='done', ended_at=now(), outcome=COALESCE(outcome,'no_order') WHERE id=$1`, [r.id]);
      }
      return rows.length;
    },
    finishVoicemail: (job, r) => tx(async (c) => {
      const items = r.items.length ? r.items : job.items;
      await c.query('UPDATE voicemails SET processed=true WHERE call_id=$1', [job.callId]);
      await c.query(`UPDATE calls SET transcript = transcript || $2::jsonb WHERE id=$1`, [job.callId, JSON.stringify([{ who: 'caller', text: r.heard }])]);
      const phone = isIndianMobile(r.phone) ? r.phone : job.phone;
      const isNew = items.length > 0 && await writeOrder(c, { callId: job.callId, name: r.name || job.name, phone, items, outcome: 'voicemail', flags: ['not_confirmed'] });
      if (!isNew) await owners(c, `callback:${job.callId}`, T.alert, [`ग्राहक ${phone ? '+' + phone : ''} का रिकॉर्ड किया संदेश डैशबोर्ड पर सुनें और कॉल करें${r.heard ? `। उन्होंने कहा: ${r.heard.slice(0, 250)}` : ''}`]);
    }),

    staffResult: (id, answered) => q(`UPDATE calls SET answered_by=$2 WHERE id=$1`, [id, answered ? 'staff' : 'none']),
    async hangup(id, seconds) {
      await q(`UPDATE calls SET seconds=GREATEST(seconds,$2), ended_at=COALESCE(ended_at,now()) WHERE id=$1`, [id, seconds]);
      // Staff-answered calls never reach the AI, so they are closed here.
      await q(`UPDATE calls SET status='done' WHERE id=$1 AND status='in_progress' AND draft IS NULL AND answered_by <> 'ai'`, [id]);
    },

    async monthUsage(month = ist().month) {
      const a = (await q(`SELECT COALESCE(SUM(seconds),0)::int s, COUNT(*)::int n FROM calls WHERE direction='in' AND to_char(${DAY},'YYYY-MM')=$1`, [month])).rows[0];
      const b = (await q(`SELECT COUNT(*)::int n FROM outbox WHERE kind IN ('whatsapp','due_whatsapp') AND provider_id IS NOT NULL AND to_char(sent_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM')=$1`, [month])).rows[0];
      return { minutes: Math.ceil(a.s / 60), calls: a.n, messages: b.n };
    },
    async checkLimits() {
      const month = ist().month, u = await api.monthUsage(month);
      for (const [what, used, max, word] of [['minutes', u.minutes, cfg.limits.minutes, 'मिनट'], ['messages', u.messages, cfg.limits.messages, 'मैसेज']]) {
        const pct = used >= max ? 100 : used >= max * 0.8 ? 80 : 0;
        if (!pct) continue;
        const key = `limit:${what}:${pct}:${month}`;
        await owners(pool, key, T.alert, [`इस महीने के ${max} में से ${used} ${word} इस्तेमाल हो चुके हैं (${pct}%)`]);
        if (cfg.agencyEmail && cfg.smtp.url) await put(pool, 'email', `${key}:agency`, {
          to: [cfg.agencyEmail], subject: `${cfg.shop.name}: ${pct}% of monthly ${what} used`, text: `${used} of ${max} ${what} used in ${month}.` });
      }
    },

    async dayReport(day) {
      const calls = (await q(`SELECT * FROM calls WHERE direction='in' AND to_char(${DAY},'YYYY-MM-DD')=$1 ORDER BY started_at`, [day])).rows;
      const orders = (await q(`SELECT o.* , c.flags FROM orders o JOIN calls c ON c.id=o.call_id WHERE to_char(c.started_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD')=$1 ORDER BY o.id`, [day])).rows;
      const attended = calls.filter((c) => c.answered_by === 'staff' || c.turns > 0 || ['voicemail', 'order', 'incomplete'].includes(c.outcome)).length;
      const callbacks = calls.filter((c) => c.outcome === 'call_back' || (c.outcome === 'transferred' && c.answered_by === 'none'));
      return { day, calls, orders, total: calls.length, attended, followUps: orders.filter((o) => !o.confirmed).length + callbacks.length, callbacks };
    },
    async queueDailyReport(day) {
      const r = await api.dayReport(day), u = await api.monthUsage(day.slice(0, 7));
      await owners(pool, `daily:${day}`, T.daily, [showDay(day), String(r.total), String(r.attended), String(r.orders.length), String(r.followUps), String(u.minutes)]);
      if (cfg.shop.ownerEmail.length && cfg.smtp.url) {
        const b = cfg.dues.enabled ? await api.dues.summary(day) : null;
        const text = [
          `${cfg.shop.name} - ${showDay(day)} की रिपोर्ट`, '', `कुल कॉल: ${r.total}`, `अटेंड हुई: ${r.attended}`, `ऑर्डर/इंक्वायरी: ${r.orders.length}`, `फॉलो-अप बाकी: ${r.followUps}`, `इस महीने: ${u.minutes} मिनट, ${u.messages} WhatsApp मैसेज`, '',
          ...(b ? [`कुल बकाया: ₹${b.total.toLocaleString('en-IN')} (${b.people} ग्राहक)`, `आज मिला भुगतान: ₹${b.received.toLocaleString('en-IN')}`, `आज के रिमाइंडर: ${b.messages} मैसेज, ${b.calls} कॉल`, `हिसाब जाँचना है: ${b.to_check} ग्राहक`, ''] : []),
          'ऑर्डर/इंक्वायरी', ...r.orders.map((o) => `#${o.id}  ${o.customer_name || 'नाम नहीं'}  ${o.phone ? '+' + o.phone : ''}  ${o.confirmed ? '' : `[फॉलो-अप: ${reasons(o.flags) || 'अधूरा'}]`}\n    ${spokenItems(o.items)}`),
          ...(r.callbacks.length ? ['', 'वापस कॉल करें', ...r.callbacks.map((c) => `+${c.from_number}`)] : []), '',
          'पूरी बातचीत', ...r.calls.filter((c) => c.transcript.length).map((c) => `--- ${ist(c.started_at).time}  +${c.from_number}\n${c.transcript.map((t) => `${t.who === 'bot' ? 'AI' : 'ग्राहक'}: ${t.text}`).join('\n')}`),
        ].join('\n');
        await put(pool, 'email', `daily:${day}:email`, { to: cfg.shop.ownerEmail, subject: `${cfg.shop.name}: ${showDay(day)} की रिपोर्ट`, text });
      }
    },
    async purge() {
      await q(`DELETE FROM calls WHERE started_at < now() - make_interval(days => $1)`, [cfg.retentionDays]);
      await q(`DELETE FROM outbox WHERE status <> 'pending' AND created_at < now() - make_interval(days => $1)`, [cfg.retentionDays]);
      await q(`DELETE FROM inbound_messages WHERE received_at < now() - make_interval(days => $1)`, [cfg.retentionDays]);
    },
  };
  return api;
}
