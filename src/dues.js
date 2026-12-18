// Outstanding payments: balances, the reminder timetable, and placing the calls.
// The one rule everything here follows: balance 0 means no more calls and no more messages.
import { ist, showDay } from './time.js';
import { normalisePhone, isIndianMobile } from './config.js';
import { waText } from './store.js';
import { postJson } from './reliability.js';
import { rupees } from './reminder.js';
import { log } from './log.js';

export class InputError extends Error {}
const money = (v, { zero = false } = {}) => {
  const t = String(v ?? '').replace(/[₹,\s]/g, '').replace(/^rs\.?/i, '');
  const n = Number(t);
  if (!/^\d+(\.\d{1,2})?$/.test(t) || n > 99_999_999 || (!zero && n === 0)) throw new InputError(`रकम सही नहीं है: ${String(v || '(खाली)').slice(0, 30)}`);
  return n;
};
const mobile = (v) => { const p = normalisePhone(v); if (!isIndianMobile(p)) throw new InputError(`मोबाइल नंबर सही नहीं है: ${String(v || '(खाली)').slice(0, 30)}`); return p; };
const person = (v) => { const n = String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 80); if (!n) throw new InputError('ग्राहक का नाम लिखें'); return n; };
function date(v) {
  const t = String(v ?? '').trim(); if (!t) return null;
  const m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(t);
  const iso = m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : t;
  if (!/^\d{4}-\d\d-\d\d$/.test(iso) || Number.isNaN(Date.parse(iso)) || new Date(iso).toISOString().slice(0, 10) !== iso) throw new InputError(`तारीख सही नहीं है: ${t.slice(0, 20)} (जैसे 25-12-2026)`);
  return iso;
}
/** Rows copied from Excel (tabs) or a CSV with quotes. */
export function parseRows(text) {
  const rows = [];
  for (const line of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const sep = line.includes('\t') ? '\t' : ',';
    const cells = []; let cur = '', quoted = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"') { if (quoted && line[i + 1] === '"') { cur += '"'; i++; } else quoted = !quoted; }
      else if (c === sep && !quoted) { cells.push(cur.trim()); cur = ''; } else cur += c;
    }
    cells.push(cur.trim()); rows.push(cells);
  }
  return rows;
}
export function parseImport(text) {
  const rows = parseRows(text), errors = [], out = [], seen = new Set();
  if (rows.length && !/\d/.test(rows[0].slice(1, 3).join(''))) rows.shift(); // heading row
  rows.forEach((r, i) => {
    try {
      if (r.length < 3) throw new InputError('नाम, मोबाइल और बकाया रकम, तीनों चाहिए');
      const x = { name: person(r[0]), phone: mobile(r[1]), balance: money(r[2], { zero: true }), dueDate: date(r[3]) };
      if (seen.has(x.phone)) throw new InputError(`मोबाइल नंबर दो बार है: ${r[1]}`);
      seen.add(x.phone); out.push(x);
    } catch (e) { if (!(e instanceof InputError)) throw e; errors.push(`लाइन ${i + 1}: ${e.message}`); }
  });
  if (!rows.length) errors.push('कोई लाइन नहीं मिली');
  if (rows.length > 5000) errors.push('एक बार में 5000 से ज़्यादा ग्राहक नहीं');
  return { rows: out, errors };
}

const COLS = `d.id, d.name, d.phone, d.balance::float8 balance, d.due_date::text due_date, d.status, d.reason, d.promised_on::text promised_on, d.next_msg_on::text next_msg_on, d.next_call_on::text next_call_on`;
const OWED = `status='active' AND balance>0 AND (due_date IS NULL OR due_date <= $1::date) AND (promised_on IS NULL OR promised_on < $1::date)`;

export function createDues({ cfg, store, call = postJson, clock = () => new Date() }) {
  const { q, tx, owners, putIn: put } = store, D = cfg.dues, T = cfg.whatsapp.templates;

  /** Changes a balance under a row lock. A balance that reaches 0 ends the reminders at once. */
  async function change(c, id, kind, amount, next, ref, dueDate) {
    const ins = await c.query('INSERT INTO due_entries (due_id, kind, amount, balance, ref) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (ref) DO NOTHING', [id, kind, amount, next, ref || null]);
    if (!ins.rowCount) return false;
    await c.query(
      `UPDATE dues SET updated_at=now(),
         next_msg_on  = CASE WHEN $2::numeric <= 0 THEN NULL WHEN balance = 0 THEN GREATEST($4::date, COALESCE($3::date, $4::date)) ELSE next_msg_on END,
         next_call_on = CASE WHEN $2::numeric <= 0 THEN NULL WHEN balance = 0 THEN GREATEST($4::date, COALESCE($3::date, $4::date)) + 2 ELSE next_call_on END,
         promised_on  = CASE WHEN $2::numeric <= 0 OR balance = 0 THEN NULL ELSE promised_on END,
         status       = CASE WHEN status='paused' AND $2::numeric <= 0 THEN 'active' ELSE status END,
         reason       = CASE WHEN status='paused' AND $2::numeric <= 0 THEN '' ELSE reason END,
         due_date     = CASE WHEN $2::numeric <= 0 THEN NULL ELSE COALESCE($3::date, due_date) END,
         balance      = $2::numeric WHERE id=$1`, [id, next, dueDate || null, ist(clock()).day]);
    return true;
  }
  const lock = async (c, phone, name) => {
    await c.query('INSERT INTO dues (name, phone) VALUES ($1,$2) ON CONFLICT (phone) DO NOTHING', [name, phone]);
    return (await c.query('SELECT id, balance::float8 balance FROM dues WHERE phone=$1 FOR UPDATE', [phone])).rows[0];
  };
  const round = (n) => Math.round(n * 100) / 100;

  const api = {
    /** New credit given to a customer. Adds to what they already owe. */
    async add({ name, phone, amount, dueDate, ref }) {
      const n = person(name), p = mobile(phone), a = money(amount), dd = date(dueDate);
      return tx(async (c) => {
        const d = await lock(c, p, n);
        await c.query('UPDATE dues SET name=$2 WHERE id=$1', [d.id, n]);
        return change(c, d.id, 'due', a, round(d.balance + a), ref, dd);
      });
    },
    async pay({ id, amount, ref }) {
      const a = money(amount);
      return tx(async (c) => {
        const d = (await c.query('SELECT id, balance::float8 balance FROM dues WHERE id=$1 FOR UPDATE', [id])).rows[0];
        if (!d) throw new InputError('ग्राहक नहीं मिला');
        if (ref && (await c.query('SELECT 1 FROM due_entries WHERE ref=$1', [ref])).rowCount) return false;
        if (a > d.balance) throw new InputError(`बकाया ₹${rupees(d.balance)} है, इससे ज़्यादा भुगतान नहीं लिख सकते`);
        return change(c, d.id, 'payment', -a, round(d.balance - a), ref);
      });
    },
    /** The file holds today's outstanding list, so balances are replaced, not added. All rows or none. */
    async importList(text, { clearOthers = false } = {}) {
      const { rows, errors } = parseImport(text);
      if (errors.length) return { errors };
      return tx(async (c) => {
        let changed = 0, cleared = 0;
        for (const r of rows) {
          const d = await lock(c, r.phone, r.name);
          await c.query('UPDATE dues SET name=$2, due_date=COALESCE($3::date, due_date) WHERE id=$1', [d.id, r.name, r.dueDate]);
          if (d.balance !== r.balance) { await change(c, d.id, 'import', round(r.balance - d.balance), r.balance, null, r.dueDate); changed++; }
        }
        if (clearOthers) {
          const others = (await c.query('SELECT id, balance::float8 balance FROM dues WHERE balance>0 AND NOT (phone = ANY($1)) FOR UPDATE', [rows.map((r) => r.phone)])).rows;
          for (const d of others) { await change(c, d.id, 'import', -d.balance, 0, null); cleared++; }
        }
        return { errors: [], total: rows.length, changed, cleared };
      });
    },
    async setStatus(id, status) {
      if (!['active', 'paused', 'stopped'].includes(status)) throw new InputError('गलत विकल्प');
      const day = ist(clock()).day;
      await q(`UPDATE dues SET status=$2, reason=$3, updated_at=now(), promised_on=CASE WHEN $2='active' THEN NULL ELSE promised_on END,
        next_msg_on=CASE WHEN $2='active' AND balance>0 THEN GREATEST(COALESCE(next_msg_on,$4::date),$4::date) ELSE next_msg_on END,
        next_call_on=CASE WHEN $2='active' AND balance>0 THEN GREATEST(COALESCE(next_call_on,$4::date+2),$4::date) ELSE next_call_on END WHERE id=$1`,
      [id, status, status === 'active' ? '' : 'दुकान ने रोका', day]);
    },
    /** Customer wrote STOP on WhatsApp. */
    async stopByPhone(phone) {
      return (await q(`UPDATE dues SET status='stopped', reason='ग्राहक ने रिमाइंडर बंद करने को कहा', updated_at=now() WHERE phone=$1 AND status<>'stopped'`, [phone])).rowCount > 0;
    },
    get: async (id) => (await q(`SELECT ${COLS} FROM dues d WHERE d.id=$1`, [id])).rows[0],
    list: async () => (await q(`SELECT ${COLS}, l.channel last_channel, l.outcome last_outcome, l.day::text last_day FROM dues d
      LEFT JOIN LATERAL (SELECT * FROM due_contacts x WHERE x.due_id=d.id ORDER BY x.id DESC LIMIT 1) l ON true ORDER BY (d.balance>0) DESC, d.balance DESC, d.id LIMIT 1000`)).rows,
    entries: async (id) => (await q('SELECT kind, amount::float8 amount, balance::float8 balance, created_at FROM due_entries WHERE due_id=$1 ORDER BY id DESC LIMIT 50', [id])).rows,
    stillOwes: (d) => Boolean(d && d.status === 'active' && d.balance > 0),

    /** Sent by the outbox. The balance is read again here, so a payment made a minute ago is respected. */
    async message(dueId) {
      const d = await api.get(dueId);
      if (!api.stillOwes(d)) return null;
      // Held up by an outage until night: nobody gets a payment message then. It goes tomorrow.
      const { day, time } = ist(clock());
      if (time < D.from || time > '19:30') { await q('UPDATE dues SET next_msg_on=$2::date+1 WHERE id=$1', [dueId, day]); return null; }
      return { to: d.phone, template: T.due, params: [d.name, cfg.shop.name, rupees(d.balance), d.due_date ? showDay(d.due_date) : showDay(ist(clock()).day), D.payInfo].map((x) => waText(x, 300)) };
    },

    /** Runs every 30 seconds. `room` = may a reminder call use a line right now? */
    async tick({ now = clock(), room = true } = {}) {
      if (!D.enabled) return;
      const { day, time } = ist(now);
      if (time < D.from || time >= D.to) return;
      if (D.skipSunday && new Date(`${day}T00:00:00Z`).getUTCDay() === 0) return;
      const msgs = (await q(`SELECT id FROM dues WHERE ${OWED} AND next_msg_on <= $1::date ORDER BY next_msg_on, id LIMIT 200`, [day])).rows;
      for (const { id } of msgs) {
        await tx(async (c) => {
          const won = (await c.query(`INSERT INTO due_contacts (due_id, channel, day, outcome) VALUES ($1,'whatsapp',$2,'queued') ON CONFLICT DO NOTHING RETURNING id`, [id, day])).rows[0];
          await c.query('UPDATE dues SET next_msg_on=$2::date+$3::int WHERE id=$1', [id, day, D.msgEvery]);
          if (won) await put(c, 'due_whatsapp', `due:${id}:${day}`, { dueId: Number(id), contactId: Number(won.id) });
        });
      }
      if (D.calls && room) await api.callNext(day);
    },

    /** One reminder call at a time, so customers placing orders always find a free line. */
    async callNext(day) {
      const busy = (await q(`SELECT (SELECT count(*) FROM due_contacts WHERE channel='call' AND outcome IS NULL AND created_at > now()-interval '5 minutes')::int live,
        (SELECT count(*) FROM due_contacts WHERE channel='call' AND day=$1)::int today`, [day])).rows[0];
      if (busy.live || busy.today >= D.maxCallsPerDay) return null;
      // Written down before dialling: if anything goes wrong the customer is skipped today, never called twice.
      const job = await tx(async (c) => {
        const d = (await c.query(`SELECT id, phone FROM dues WHERE ${OWED} AND next_call_on <= $1::date
          AND NOT EXISTS (SELECT 1 FROM due_contacts x WHERE x.due_id=dues.id AND x.channel='call' AND x.day=$1::date)
          ORDER BY next_call_on, id LIMIT 1 FOR UPDATE SKIP LOCKED`, [day])).rows[0];
        if (!d) return null;
        await c.query('UPDATE dues SET next_call_on=$2::date+$3::int WHERE id=$1', [d.id, day, D.callRetry]);
        const ct = (await c.query(`INSERT INTO due_contacts (due_id, channel, day) VALUES ($1,'call',$2) RETURNING id`, [d.id, day])).rows[0];
        return { ...d, contactId: ct.id };
      });
      if (!job) return null;
      const url = (p) => `${cfg.publicUrl}/plivo/due/${p}?c=${job.contactId}`;
      try {
        await call('plivo-call', `${cfg.plivo.apiBase}/Account/${cfg.plivo.authId}/Call/`, {
          headers: { authorization: 'Basic ' + Buffer.from(`${cfg.plivo.authId}:${cfg.plivo.authToken}`).toString('base64') }, signal: AbortSignal.timeout(15_000),
          body: { from: cfg.plivo.number, to: job.phone, answer_url: url('answer'), answer_method: 'POST', hangup_url: url('hangup'), hangup_method: 'POST', ring_timeout: 30, time_limit: D.maxCallSeconds + 60 },
        });
        log.info('reminder_call', { contact: job.contactId });
      } catch (err) {
        await q(`UPDATE due_contacts SET outcome='failed' WHERE id=$1 AND outcome IS NULL`, [job.contactId]);
        await store.alertAgency(`due-call:${day}`, `${cfg.shop.name}: reminder calls are failing`, err.message);
      }
      return job.contactId;
    },
    /** The customer picked up. Returns who they are, or null if nothing is owed any more. */
    async answered(contactId, callId, phone) {
      const d = (await q(`SELECT ${COLS} FROM due_contacts x JOIN dues d ON d.id=x.due_id WHERE x.id=$1 AND x.channel='call' AND x.outcome IS NULL`, [contactId])).rows[0];
      if (!d || d.phone !== phone || !api.stillOwes(d)) { await q(`UPDATE due_contacts SET outcome='cancelled' WHERE id=$1 AND outcome IS NULL`, [contactId]); return null; }
      await q('UPDATE due_contacts SET call_id=$2 WHERE id=$1', [contactId, callId]);
      await q(`INSERT INTO calls (id, from_number, direction) VALUES ($1,$2,'out') ON CONFLICT DO NOTHING`, [callId, phone]);
      return d;
    },
    hungUp: async (contactId, seconds) => {
      await q(`UPDATE due_contacts SET outcome=$2 WHERE id=$1 AND outcome IS NULL`, [contactId, seconds > 0 ? 'no_reply' : 'no_answer']);
      await q(`UPDATE calls SET seconds=GREATEST(seconds,$2), status='done', ended_at=COALESCE(ended_at,now()) WHERE id=(SELECT call_id FROM due_contacts WHERE id=$1)`, [contactId, seconds]);
    },
    /** Saves how a reminder call went and decides when, or whether, to contact this person again. */
    async finish(call) {
      const day = ist(clock()).day, o = call.outcome || 'no_reply';
      const stop = { already_paid: 'ग्राहक ने कहा: भुगतान कर दिया है', dispute: 'ग्राहक ने कहा: हिसाब गलत है', wrong_number: 'गलत नंबर' }[o];
      await tx(async (c) => {
        await c.query(`INSERT INTO calls (id, from_number, direction) VALUES ($1,$2,'out') ON CONFLICT DO NOTHING`, [call.callId, call.from]);
        if ((await c.query('SELECT status FROM calls WHERE id=$1 FOR UPDATE', [call.callId])).rows[0].status === 'done' && !call.transcript.length) return;
        const first = (await c.query('UPDATE due_contacts SET outcome=$2, promised=$3 WHERE id=$1 AND (outcome IS NULL OR outcome=$4) RETURNING due_id', [call.contactId, o, call.promised, 'no_reply'])).rows[0];
        await c.query(`UPDATE calls SET status='done', ended_at=COALESCE(ended_at,now()), seconds=GREATEST(seconds,$2), outcome=$3, turns=$4, flags=$5, transcript=$6, usage=$7, draft=NULL WHERE id=$1`,
          [call.callId, call.seconds, `due_${o}`, call.turns, JSON.stringify(call.flags), JSON.stringify(call.transcript), JSON.stringify(call.usage)]);
        if (!first) return;
        if (stop) await c.query(`UPDATE dues SET status='paused', reason=$2, updated_at=now() WHERE id=$1 AND status='active' AND balance>0`, [first.due_id, stop]);
        else if (o === 'stop_reminders') await c.query(`UPDATE dues SET status='stopped', reason='ग्राहक ने रिमाइंडर बंद करने को कहा', updated_at=now() WHERE id=$1`, [first.due_id]);
        else if (o === 'talk_to_human') await c.query(`UPDATE dues SET next_call_on=$2::date+$3::int WHERE id=$1 AND balance>0`, [first.due_id, day, D.callEvery]);
        else if (o === 'will_pay') await c.query(`UPDATE dues SET promised_on=$2, next_msg_on=$2::date+1, next_call_on=$2::date+1, updated_at=now() WHERE id=$1 AND balance>0`, [first.due_id, call.promised]);
        else if (o === 'reminded') await c.query(`UPDATE dues SET next_call_on=$2::date+$3::int WHERE id=$1 AND balance>0`, [first.due_id, day, D.callEvery]);
        const tell = stop || (o === 'stop_reminders' ? 'रिमाइंडर बंद करने को कहा' : '');
        if (tell) await owners(c, `alert:due:${call.contactId}`, T.alert, [`बकाया वाले ग्राहक ${call.name} (+${call.from}): ${tell}। रिमाइंडर रोक दिए हैं, कृपया हिसाब जाँचें`]);
      });
    },
    staffMissed: (contactId) => q(`SELECT d.name, d.phone FROM due_contacts x JOIN dues d ON d.id=x.due_id WHERE x.id=$1`, [contactId])
      .then(({ rows: [d] }) => d && store.alertOwner(`due-human:${contactId}`, `बकाया वाले ग्राहक ${d.name} (+${d.phone}) आपसे बात करना चाहते हैं। कृपया कॉल करें`)),
    /** A customer's message never arrived: show it on the page. */
    messageFailed: (contactId) => q(`UPDATE due_contacts SET outcome='undelivered' WHERE id=$1`, [contactId]),
    messageSent: (contactId, sent) => q(`UPDATE due_contacts SET outcome=$2 WHERE id=$1`, [contactId, sent ? 'sent' : 'cancelled']),
    async summary(day = ist(clock()).day) {
      return (await q(`SELECT (SELECT COALESCE(sum(balance),0) FROM dues)::float8 total, (SELECT count(*) FROM dues WHERE balance>0)::int people,
        (SELECT COALESCE(-sum(amount),0) FROM due_entries WHERE kind='payment' AND to_char(created_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM-DD')=$1)::float8 received,
        (SELECT count(*) FROM due_contacts WHERE day=$1::date AND channel='call')::int calls, (SELECT count(*) FROM due_contacts WHERE day=$1::date AND channel='whatsapp')::int messages,
        (SELECT count(*) FROM dues WHERE balance>0 AND status='paused')::int to_check`, [day])).rows[0];
    },
  };
  return api;
}
