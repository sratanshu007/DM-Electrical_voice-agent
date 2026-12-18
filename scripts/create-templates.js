// Submits the WhatsApp templates to Meta for approval. Run once, and again after turning DUES_ENABLED on (existing ones just report an error).
import { readFile } from 'node:fs/promises';
import { loadConfig } from '../src/config.js';
const cfg = loadConfig(), w = cfg.whatsapp;
if (!w.wabaId) { console.error('Set WHATSAPP_WABA_ID in .env'); process.exit(1); }
for (const t of JSON.parse(await readFile(new URL('./templates.json', import.meta.url)))) {
  if (t.key === 'due' && !cfg.dues.enabled) continue;
  const r = await fetch(`${w.base}/${w.wabaId}/message_templates`, {
    method: 'POST', headers: { authorization: `Bearer ${w.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: w.templates[t.key], language: w.lang, category: 'UTILITY', components: [{ type: 'BODY', text: t.text, example: { body_text: [t.example] } }] }),
  });
  const j = await r.json().catch(() => ({}));
  console.log(`${w.templates[t.key]}: ${r.ok ? j.status : 'ERROR ' + (j.error?.error_user_msg || j.error?.message || r.status)}`);
}
