// Read-only dashboards: /shop for store owners, /ops for system health and usage metrics.
import { ist, showDay } from './time.js';
import { spokenItems } from './session.js';
import { reasons } from './store.js';
import { aiCost, phoneCost } from './usage.js';
import { rupees } from './reminder.js';
import { randomUUID } from 'node:crypto';

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const page = (title, body) => `<!doctype html><html lang="hi"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)}</title><style>
body{font:16px/1.6 system-ui,"Noto Sans Devanagari",sans-serif;margin:0;background:#f6f6f7;color:#1a1f2b}
header{background:#e11d2a;color:#fff;padding:14px 16px}h1{font-size:20px;margin:0}h2{font-size:17px;margin:24px 0 8px}
main{max-width:860px;margin:auto;padding:16px}.s{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px}
.s div,.c{background:#fff;border:1px solid #dfe1e6;border-radius:8px;padding:12px}.s b{display:block;font-size:24px}
.c{margin-bottom:10px}.w{color:#a3141e;font-weight:600}small{color:#5b6270}table{width:100%;border-collapse:collapse;background:#fff}
td,th{border:1px solid #dfe1e6;padding:8px;text-align:left;vertical-align:top}.x{overflow-x:auto}a{color:#b3121d}audio{width:100%}
input,button,select,textarea{font:inherit;padding:6px 8px;box-sizing:border-box}textarea{width:100%;min-height:110px}.f{display:flex;flex-wrap:wrap;gap:8px;align-items:end}.f label{display:block;font-size:14px}.ok{background:#e7f5ec;border-color:#9fd3b2}.e{background:#fdeceb;border-color:#eaa6a1}summary{cursor:pointer}
</style><header><h1>${esc(title)}</h1></header><main>${body}</main></html>`;
const stat = (n, l) => `<div><b>${esc(n)}</b><small>${esc(l)}</small></div>`;
const tel = (p) => (p ? `<a href="tel:+${esc(p)}">+${esc(p)}</a>` : 'नंबर नहीं मिला');

export async function shopPage(cfg, store, day) {
  const r = await store.dayReport(day), u = await store.monthUsage(day.slice(0, 7));
  const byCall = Object.fromEntries(r.orders.map((o) => [o.call_id, o]));
  const inbox = (await store.q('SELECT * FROM inbound_messages ORDER BY received_at DESC LIMIT 20')).rows;
  const vm = new Set((await store.q('SELECT call_id FROM voicemails WHERE call_id = ANY($1)', [r.calls.map((c) => c.id)])).rows.map((x) => x.call_id));
  const talk = (c) => (c.transcript.length ? `<details><summary>बातचीत देखें</summary>${c.transcript.map((t) => `<div><small>${t.who === 'bot' ? 'AI' : 'ग्राहक'}:</small> ${esc(t.text)}</div>`).join('')}</details>` : '');
  const audio = (c) => (vm.has(c.id) ? `<audio controls preload="none" src="/shop/voicemail/${encodeURIComponent(c.id)}"></audio>` : '')
    + (c.recording_url ? `<div><a href="${esc(c.recording_url)}" rel="noreferrer">कॉल रिकॉर्डिंग</a></div>` : '');
  const cards = r.calls.slice().reverse().map((c) => {
    const o = byCall[c.id];
    return `<div class="c"><b>${o ? `#${esc(o.id)} ${esc(o.customer_name || 'नाम नहीं बताया')}` : 'कोई ऑर्डर नहीं'}</b> <small>${ist(c.started_at).time}</small><br>${tel(o?.phone || c.from_number)}
${o ? `<div>${esc(spokenItems(o.items))}</div>${o.confirmed ? '' : `<div class="w">फॉलो-अप करें: ${esc(reasons(o.flags) || 'लिस्ट पक्की नहीं हुई')}</div>`}` : ''}${audio(c)}${talk(c)}</div>`;
  }).join('') || '<p>इस दिन कोई कॉल नहीं आई।</p>';
  return page(`${cfg.shop.name} - ${showDay(day)}`, `<form><label>तारीख <input type="date" name="day" value="${esc(day)}" max="${ist().day}"></label> <button>देखें</button></form><br>
<div class="s">${stat(r.total, 'कुल कॉल')}${stat(r.attended, 'अटेंड हुई')}${stat(r.orders.length, 'इंक्वायरी')}${stat(r.followUps, 'फॉलो-अप बाकी')}</div>
<p><small>इस महीने: ${u.minutes} / ${cfg.limits.minutes} मिनट, ${u.messages} / ${cfg.limits.messages} WhatsApp मैसेज</small></p>${cfg.dues.enabled ? '<p><a href="/shop/dues">बकाया और रिमाइंडर देखें</a></p>' : ''}<h2>कॉल और ऑर्डर</h2>${cards}
<h2>ग्राहकों के WhatsApp जवाब</h2>${inbox.map((m) => `<div class="c">${tel(m.from_number)} <small>${showDay(ist(m.received_at).day)} ${ist(m.received_at).time}</small><div>${esc(m.body)}</div></div>`).join('') || '<p>कोई जवाब नहीं आया।</p>'}`);
}

export async function opsPage(cfg, store, health, month) {
  const u = await store.monthUsage(month), k = cfg.rates;
  const rows = (await store.q(`SELECT seconds, usage, outcome, turns FROM calls WHERE to_char(started_at AT TIME ZONE 'Asia/Kolkata','YYYY-MM')=$1`, [month])).rows;
  const ai = rows.reduce((t, c) => t + aiCost(c.usage, k), 0), phone = rows.reduce((t, c) => t + phoneCost(c.seconds, k), 0), wa = u.messages * k.waPerMsg;
  const total = ai + phone + wa + k.fixedMonthly, rs = (n) => '₹' + n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
  const failed = (await store.q(`SELECT id, kind, dedupe_key, status, attempts, last_error, created_at FROM outbox WHERE status='failed' OR (status='pending' AND attempts>0) ORDER BY id DESC LIMIT 50`)).rows;
  const outcomes = Object.entries(rows.reduce((m, c) => ({ ...m, [c.outcome || 'open']: (m[c.outcome || 'open'] || 0) + 1 }), {}));
  return page(`${cfg.shop.name} - operations ${month}`, `<form><label>Month <input type="month" name="month" value="${esc(month)}"></label> <button>Show</button></form><br>
<div class="s">${stat(u.minutes, 'minutes used')}${stat(rows.length, 'calls')}${stat(u.messages, 'WhatsApp messages')}${stat(rs(total), 'estimated cost so far')}${k.clientMonthly > 0 ? stat(((1 - total / k.clientMonthly) * 100).toFixed(1) + '%', 'margin so far') : ''}${stat(rs(u.minutes ? (ai / u.minutes) : 0), 'AI cost per minute')}</div>
<p><small>Estimate from your configured rates, before GST: AI ${rs(ai)}, phone ${rs(phone)}, WhatsApp ${rs(wa)}, number and server ${rs(k.fixedMonthly)}. Check against vendor bills.</small></p>
<h2>Call results</h2><p>${outcomes.map(([a, n]) => `${esc(a)}: ${n}`).join(' · ') || 'No calls'}</p>
<h2>Service health</h2><div class="x"><table>${Object.entries(health).map(([a, v]) => `<tr><th>${esc(a)}</th><td>${esc(typeof v === 'object' ? JSON.stringify(v) : v)}</td></tr>`).join('')}</table></div>
<h2>Messages that failed or are retrying</h2><div class="x"><table><tr><th>#</th><th>Type</th><th>For</th><th>Status</th><th>Error</th></tr>${failed.map((f) => `<tr><td>${f.id}</td><td>${esc(f.kind)}</td><td>${esc(f.dedupe_key)}</td><td>${esc(f.status)} (${f.attempts})</td><td>${esc(f.last_error)}</td></tr>`).join('') || '<tr><td colspan="5">None</td></tr>'}</table></div>`);
}

const OUTCOME = {
  queued: 'मैसेज जा रहा है', sent: 'मैसेज भेजा', cancelled: 'नहीं भेजा, बकाया नहीं था', undelivered: 'मैसेज नहीं पहुँचा', failed: 'कॉल नहीं लगी', no_answer: 'फ़ोन नहीं उठाया', no_reply: 'उठाया, पर बात नहीं हुई',
  reminded: 'याद दिलाया', will_pay: 'भुगतान की तारीख दी', already_paid: 'कहा: भुगतान कर दिया', dispute: 'कहा: हिसाब गलत है', wrong_number: 'गलत नंबर', not_available: 'बाद में बात करने को कहा', stop_reminders: 'रिमाइंडर बंद करने को कहा', talk_to_human: 'स्टाफ से बात माँगी',
};
export async function duesPage(cfg, store, { id, done, errors = [], rows = '' } = {}) {
  const s = await store.dues.summary(), list = await store.dues.list(), d = (v) => (v ? showDay(v) : '-');
  const form = (act, inner) => `<form method="post" action="/shop/dues/${act}" class="f">${inner}</form>`;
  const ref = () => `<input type="hidden" name="ref" value="${randomUUID()}">`;
  const card = (x) => {
    const owes = x.balance > 0, hid = `<input type="hidden" name="id" value="${x.id}">`;
    const state = !owes ? 'हिसाब ज़ीरो, रिमाइंडर बंद' : x.status === 'active' ? `अगला मैसेज: ${d(x.next_msg_on)}${cfg.dues.calls ? `, अगली कॉल: ${d(x.next_call_on)}` : ''}` : '';
    const btn = (status, label) => form('status', `${hid}<input type="hidden" name="status" value="${status}"><button>${label}</button>`);
    return `<div class="c"><b>${esc(x.name)}</b> ${tel(x.phone)}<div><b style="font-size:20px">₹${rupees(x.balance)}</b> <small>${x.due_date ? `तारीख ${d(x.due_date)}` : ''}</small></div>
${owes && x.status !== 'active' ? `<div class="w">${x.status === 'stopped' ? 'रिमाइंडर बंद' : 'रिमाइंडर रुके हैं'}: ${esc(x.reason)}</div>` : ''}${owes && x.promised_on ? `<div>भुगतान का वादा: ${d(x.promised_on)}</div>` : ''}
<small>${state}${x.last_day ? `<br>आखिरी संपर्क ${d(x.last_day)}: ${x.last_channel === 'call' ? 'कॉल' : 'WhatsApp'}, ${esc(OUTCOME[x.last_outcome] || 'चल रही है')}` : ''}</small>
${owes ? `${form('pay', `${hid}${ref()}<label>भुगतान मिला (₹)<br><input name="amount" inputmode="decimal" required size="10"></label><button>लिखें</button>`)}<div class="f" style="margin-top:8px">${x.status === 'active' ? btn('paused', 'रिमाइंडर रोकें') : btn('active', 'रिमाइंडर फिर चालू करें')}</div>` : ''}
<small><a href="/shop/dues?id=${x.id}">पूरा हिसाब देखें</a></small></div>`;
  };
  const one = id && list.find((x) => String(x.id) === String(id));
  const book = one ? `<h2>${esc(one.name)} का हिसाब</h2><div class="x"><table><tr><th>तारीख</th><th>विवरण</th><th>रकम</th><th>बाकी</th></tr>${(await store.dues.entries(id)).map((e) => `<tr><td>${showDay(ist(e.created_at).day)}</td><td>${{ due: 'बकाया जोड़ा', payment: 'भुगतान मिला', import: 'लिस्ट से बदला' }[e.kind]}</td><td>₹${rupees(Math.abs(e.amount))}${e.amount < 0 ? ' घटा' : ' बढ़ा'}</td><td>₹${rupees(e.balance)}</td></tr>`).join('')}</table></div>` : '';
  return page(`${cfg.shop.name} - बकाया`, `<p><a href="/shop">कॉल और ऑर्डर पर जाएँ</a></p>
${done ? `<div class="c ok" role="status">${esc(done)}</div>` : ''}${errors.length ? `<div class="c e" role="alert"><b>कुछ भी सेव नहीं हुआ। इन्हें ठीक करें:</b>${errors.slice(0, 30).map((e) => `<div>${esc(e)}</div>`).join('')}</div>` : ''}
<div class="s">${stat(`₹${rupees(s.total)}`, 'कुल बकाया')}${stat(s.people, 'ग्राहक')}${stat(`₹${rupees(s.received)}`, 'आज मिला')}${stat(s.to_check, 'हिसाब जाँचना है')}</div>
<p><small>आज के रिमाइंडर: ${s.messages} मैसेज, ${s.calls} कॉल। ${cfg.dues.calls ? '' : 'रिमाइंडर कॉल अभी बंद हैं, सिर्फ़ WhatsApp जाते हैं।'}</small></p>${book}
<h2>नया बकाया जोड़ें</h2><div class="c">${form('add', `${ref()}<label>नाम<br><input name="name" required maxlength="80"></label><label>मोबाइल<br><input name="phone" inputmode="tel" required></label><label>रकम (₹)<br><input name="amount" inputmode="decimal" required size="10"></label><label>भुगतान की तारीख<br><input type="date" name="due_date"></label><button>जोड़ें</button>`)}<small>वही मोबाइल पहले से हो, तो रकम उसके बकाया में जुड़ेगी। रिमाइंडर भुगतान की तारीख से शुरू होंगे।</small></div>
<details class="c"${rows ? ' open' : ''}><summary>Excel या Tally से पूरी लिस्ट डालें</summary>${form('import', `<label style="width:100%">हर लाइन में: नाम, मोबाइल, बकाया रकम, तारीख (तारीख ज़रूरी नहीं)<textarea name="rows" required placeholder="रमेश कुमार, 9876543210, 4500, 25-12-2026">${esc(rows)}</textarea></label><label><input type="checkbox" name="clear" value="yes"> जो ग्राहक इस लिस्ट में नहीं हैं, उनका हिसाब ज़ीरो कर दें</label><button>लिस्ट डालें</button>`)}<small>लिस्ट की रकम पुराने बकाया की जगह लेगी, उसमें जुड़ेगी नहीं।</small></details>
<h2>ग्राहक</h2>${list.map(card).join('') || '<p>अभी कोई बकाया नहीं जोड़ा गया।</p>'}`);
}
