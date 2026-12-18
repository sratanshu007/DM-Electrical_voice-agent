import http from 'node:http';
import express from 'express';
import { WebSocketServer } from 'ws';
import { CallSession } from './session.js';
import { plivoOk, streamPath, readStreamPath, metaOk, basicAuth, same } from './security.js';
import { normalisePhone } from './config.js';
import { mulawToWav } from './audio.js';
import { ist } from './time.js';
import { shopPage, opsPage, duesPage } from './pages.js';
import { ReminderSession } from './reminder.js';
import { InputError } from './dues.js';
import { log } from './log.js';

const x = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

export function createApp({ cfg, store, brain, tts, outbox }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  const sessions = new Map();   // callId -> CallSession
  const results = new Map();    // callId -> what to do after the stream closes
  const saving = new Set();
  const reminders = new Map();  // callId -> { due, contactId } for reminder calls that were just answered
  let draining = false;

  // ---------- Plivo XML ----------
  const xml = (res, body) => res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n<Response>${body}</Response>`);
  const url = (p) => x(cfg.publicUrl + p);
  const stream = (call, mode = 'ai', after = '/plivo/after-stream') => {
    const ws = cfg.publicUrl.replace(/^http/, 'ws') + streamPath(cfg, { mode, ...call });
    const rec = cfg.call.record && mode !== 'voicemail' ? `<Record recordSession="true" redirect="false" maxLength="3600" fileFormat="mp3" callbackUrl="${url('/plivo/recording')}" callbackMethod="POST"/>` : '';
    return `${rec}<Stream bidirectional="true" keepCallAlive="true" contentType="audio/x-mulaw;rate=8000" streamTimeout="600">${x(ws)}</Stream><Redirect method="POST">${url(after)}</Redirect>`;
  };
  const dial = (why, seconds) => `<Dial timeout="${seconds}" callerId="${x(cfg.plivo.number)}" action="${url(`/plivo/after-dial?why=${why}`)}" method="POST"><Number>${x(cfg.shop.staffNumber)}</Number></Dial>`;

  app.use('/plivo', express.urlencoded({ extended: false, limit: '50kb' }), (req, res, next) => {
    const params = req.body || {};
    if (!plivoOk(cfg, { url: cfg.publicUrl + req.originalUrl, method: req.method, params, headers: req.headers })) {
      log.warn('plivo_signature_rejected', { path: req.path });
      return res.sendStatus(403);
    }
    if (!params.CallUUID && req.method === 'POST') return res.sendStatus(400);
    req.call = { callId: String(params.CallUUID).slice(0, 100), from: normalisePhone(params.From) };
    next();
  });

  app.post('/plivo/answer', async (req, res) => {
    const c = req.call;
    log.info('call_in', { call: c.callId, from: c.from });
    // Answering matters more than logging: a database problem must not stop the call.
    await store.startCall(c.callId, c.from).catch((err) => log.error('call_row_failed', { err }));
    const busy = draining || sessions.size >= cfg.call.maxConcurrent;
    if (cfg.shop.staffNumber && (busy || cfg.call.answerMode === 'staff_first')) return xml(res, dial(busy ? 'busy' : 'first', cfg.call.staffRingSeconds));
    xml(res, stream(c));
  });
  app.post('/plivo/after-stream', (req, res) => {
    const c = req.call, r = results.get(c.callId);
    results.delete(c.callId);
    if (r?.next === 'hangup') return xml(res, '<Hangup/>');
    // Either the caller should be transferred, or the stream never worked. Staff take both.
    if (cfg.shop.staffNumber) return xml(res, dial('transfer', 30));
    xml(res, '<Hangup/>');
  });
  app.post('/plivo/after-dial', async (req, res) => {
    const c = req.call, ok = req.body.DialStatus === 'completed';
    await store.staffResult(c.callId, ok).catch((err) => log.warn('staff_result_failed', { err }));
    if (ok) return xml(res, '<Hangup/>');
    if (req.query.why === 'first' && !draining) {
      await store.q(`UPDATE calls SET answered_by='ai' WHERE id=$1`, [c.callId]).catch(() => {});
      return xml(res, stream(c));
    }
    if (draining) return xml(res, '<Hangup/>');
    xml(res, stream({ ...c, callId: c.callId }, 'voicemail')); // staff did not pick up: take a message
  });
  app.post('/plivo/hangup', async (req, res) => {
    const id = req.call.callId;
    res.sendStatus(200);
    sessions.get(id)?.close();
    await Promise.allSettled([...saving]);
    await store.hangup(id, Math.max(0, parseInt(req.body.Duration, 10) || 0)).catch((err) => log.warn('hangup_failed', { err }));
    await store.checkLimits().catch(() => {});
  });
  app.post('/plivo/recording', async (req, res) => {
    res.sendStatus(200);
    const link = req.body.RecordUrl || req.body.RecordFile;
    if (/^https:\/\//.test(link || '')) await store.q('UPDATE calls SET recording_url=$2 WHERE id=$1', [req.call.callId, link]).catch(() => {});
  });

  // ---------- payment reminder calls (we call the customer) ----------
  const contact = (req) => (/^\d{1,15}$/.test(req.query.c || '') ? req.query.c : null);
  app.post('/plivo/due/answer', async (req, res) => {
    const c = contact(req), phone = normalisePhone(req.body.To), callId = req.call.callId;
    const due = c && !draining && await store.dues.answered(c, callId, phone).catch((err) => { log.error('due_answer', { err }); return null; });
    if (!due) return xml(res, '<Hangup/>'); // paid while the phone was ringing
    reminders.set(callId, { due, contactId: c });
    setTimeout(() => reminders.delete(callId), 300_000).unref();
    xml(res, stream({ callId, from: phone }, 'reminder', `/plivo/due/after-stream?c=${c}`));
  });
  app.post('/plivo/due/after-stream', (req, res) => {
    const r = results.get(req.call.callId); results.delete(req.call.callId);
    if (r?.next === 'transfer' && cfg.shop.staffNumber) {
      return xml(res, `<Dial timeout="30" callerId="${x(cfg.plivo.number)}" action="${url(`/plivo/due/after-dial?c=${contact(req)}`)}" method="POST"><Number>${x(cfg.shop.staffNumber)}</Number></Dial>`);
    }
    xml(res, '<Hangup/>');
  });
  app.post('/plivo/due/after-dial', async (req, res) => {
    if (req.body.DialStatus !== 'completed' && contact(req)) await store.dues.staffMissed(contact(req)).catch((err) => log.warn('staff_missed', { err }));
    xml(res, '<Hangup/>');
  });
  app.post('/plivo/due/hangup', async (req, res) => {
    res.sendStatus(200);
    sessions.get(req.call.callId)?.close();
    await Promise.allSettled([...saving]);
    if (contact(req)) await store.dues.hungUp(contact(req), Math.max(0, parseInt(req.body.Duration, 10) || 0)).catch((err) => log.warn('due_hangup', { err }));
  });

  // ---------- WhatsApp: receipts and customer replies ----------
  app.get('/whatsapp/webhook', (req, res) => {
    const ok = req.query['hub.mode'] === 'subscribe' && cfg.whatsapp.verifyToken && same(req.query['hub.verify_token'], cfg.whatsapp.verifyToken);
    return ok ? res.type('text/plain').send(String(req.query['hub.challenge'])) : res.sendStatus(403);
  });
  app.post('/whatsapp/webhook', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
    if (!metaOk(cfg.whatsapp.appSecret, req.body, req.headers['x-hub-signature-256'])) return res.sendStatus(403);
    let d; try { d = JSON.parse(req.body); } catch { return res.sendStatus(400); }
    try {
      for (const v of (d.entry || []).flatMap((e) => e.changes || []).map((c) => c.value || {})) {
        if (v.metadata?.phone_number_id && v.metadata.phone_number_id !== cfg.whatsapp.phoneNumberId) continue;
        for (const s of v.statuses || []) await outbox.receipt(s.id, s.status, s.errors?.[0]?.title);
        for (const m of v.messages || []) {
          const body = (m.text?.body || m.button?.text || `[${m.type}]`).slice(0, 2000), from = normalisePhone(m.from);
          const isNew = (await store.q('INSERT INTO inbound_messages (id, from_number, body) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [m.id, from, body])).rowCount;
          if (isNew && /^\s*(stop|बंद|बंद करो|बंद करें|रिमाइंडर बंद( करो| करें)?)\s*[.!।]*\s*$/i.test(body) && await store.dues.stopByPhone(from)) log.info('reminders_stopped', { from });
          if (isNew && cfg.whatsapp.forwardReplies && !cfg.shop.ownerWhatsapp.includes(from)) {
            // At most one alert per customer per hour; every message is on the dashboard.
            await store.alertOwner(`reply:${from}:${ist().day}:${ist().time.slice(0, 2)}`, `ग्राहक +${from} का WhatsApp जवाब: ${body.slice(0, 300)}`);
          }
        }
      }
      res.sendStatus(200);
    } catch (err) { log.error('whatsapp_webhook', { err }); res.sendStatus(500); } // Meta sends it again
  });

  // ---------- pages ----------
  const guard = (who) => (req, res, next) => {
    res.set({ 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; media-src 'self'; form-action 'self'" });
    const h = req.headers.authorization, a = cfg.auth;
    if (basicAuth(h, a.opsUser, a.opsPass) || (who === 'shop' && basicAuth(h, a.shopUser, a.shopPass))) return next();
    setTimeout(() => res.set('www-authenticate', 'Basic realm="dashboard", charset="UTF-8"').sendStatus(401), 300);
  };
  app.get('/shop', guard('shop'), async (req, res) => {
    const day = /^\d{4}-\d\d-\d\d$/.test(req.query.day || '') ? req.query.day : ist().day;
    res.send(await shopPage(cfg, store, day));
  });
  if (cfg.dues.enabled) {
    app.get('/shop/dues', guard('shop'), async (req, res) => res.send(await duesPage(cfg, store, { id: /^\d+$/.test(req.query.id || '') ? req.query.id : null, done: req.query.done })));
    // Browsers attach the saved login to any site's form, so changes are accepted only from our own page.
    const ours = (req, res, next) => (req.headers.origin === cfg.publicUrl ? next() : res.sendStatus(403));
    app.post('/shop/dues/:act', guard('shop'), ours, express.urlencoded({ extended: false, limit: '2mb' }), async (req, res) => {
      const b = req.body || {}, d = store.dues, id = /^\d+$/.test(b.id || '') ? b.id : '0', ref = /^[\w-]{10,60}$/.test(b.ref || '') ? b.ref : null;
      try {
        let done;
        if (req.params.act === 'add') { await d.add({ name: b.name, phone: b.phone, amount: b.amount, dueDate: b.due_date, ref }); done = 'बकाया जोड़ दिया'; }
        else if (req.params.act === 'pay') { await d.pay({ id, amount: b.amount, ref }); done = (await d.get(id)).balance > 0 ? 'भुगतान लिख लिया' : 'हिसाब ज़ीरो हो गया, रिमाइंडर बंद कर दिए'; }
        else if (req.params.act === 'status') { await d.setStatus(id, b.status); done = 'बदल दिया'; }
        else if (req.params.act === 'import') {
          const r = await d.importList(b.rows, { clearOthers: b.clear === 'yes' });
          if (r.errors.length) return res.status(400).send(await duesPage(cfg, store, { errors: r.errors, rows: b.rows }));
          done = `${r.total} ग्राहक पढ़े, ${r.changed} के हिसाब बदले${b.clear === 'yes' ? `, ${r.cleared} ज़ीरो किए` : ''}`;
        } else return res.sendStatus(404);
        res.redirect(303, `/shop/dues?done=${encodeURIComponent(done)}`);
      } catch (e) {
        if (!(e instanceof InputError)) throw e;
        res.status(400).send(await duesPage(cfg, store, { errors: [e.message] }));
      }
    });
  }
  app.get('/shop/voicemail/:id', guard('shop'), async (req, res) => {
    const v = (await store.q('SELECT audio FROM voicemails WHERE call_id=$1', [req.params.id])).rows[0];
    return v ? res.type('audio/wav').send(mulawToWav(v.audio)) : res.sendStatus(404);
  });
  app.get('/ops', guard('ops'), async (req, res) => {
    const month = /^\d{4}-\d\d$/.test(req.query.month || '') ? req.query.month : ist().month;
    res.send(await opsPage(cfg, store, await health(), month));
  });

  async function health() {
    const db = await store.q('SELECT 1').then(() => 'ok', () => 'DOWN');
    const open = [...Object.values(brain.breakers), ...Object.values(tts.breakers)].filter((b) => b.open).map((b) => b.name);
    return { database: db, active_calls: sessions.size, services_being_skipped: open, recordings_missing: await tts.missingLines(), shutting_down: draining };
  }
  app.get('/health', async (_q, res) => {
    const h = await health();
    res.status(h.database === 'ok' && !draining ? 200 : 503).json({ ok: h.database === 'ok' && !draining });
  });
  app.use((err, _req, res, _next) => {
    if (!(err.status < 500)) log.error('http_error', { err });
    if (!res.headersSent) res.sendStatus(err.status || 500);
  });

  // ---------- live audio ----------
  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const call = readStreamPath(cfg, new URL(req.url, 'http://x').pathname);
    if (!call || sessions.has(call.callId)) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
    wss.handleUpgrade(req, socket, head, (ws) => accept(ws, call));
  });
  function accept(ws, call) {
    const known = reminders.get(call.callId);
    if (call.mode === 'reminder' && !known) return ws.close(1000);
    const s = new (known ? ReminderSession : CallSession)({
      ...known, cfg, brain, tts, ...call,
      send: (m) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m)); },
      progress: (c) => store.saveDraft(c).catch((err) => log.warn('draft_failed', { err })),
      finish: ({ next, call: c }) => {
        sessions.delete(c.callId);
        results.set(c.callId, { next });
        setTimeout(() => results.delete(c.callId), 600_000).unref();
        const p = store.finishCallSafely(c).finally(() => saving.delete(p));
        saving.add(p);
        log.info('call_done', { call: c.callId, outcome: c.outcome, items: c.items.length, turns: c.turns, seconds: c.seconds, flags: c.flags });
        ws.close(1000);
      },
    });
    sessions.set(call.callId, s);
    ws.on('message', (d) => { let m; try { m = JSON.parse(d); } catch { return; } try { s.onMessage(m); } catch (err) { s.crash(err); } });
    ws.on('close', () => s.close());
    ws.on('error', (err) => { log.warn('stream_error', { err }); s.close(); });
  }

  return {
    app, server, sessions, saving,
    /** New calls go to staff while running calls get time to finish. */
    async drain(ms = 60_000) {
      draining = true;
      const until = Date.now() + ms;
      while (sessions.size && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
      for (const s of sessions.values()) s.close();
      await Promise.allSettled([...saving]);
      server.close(); server.closeIdleConnections();
    },
  };
}
