import { createHmac, timingSafeEqual, createHash } from 'node:crypto';
export const same = (a, b) => {
  const h = (x) => createHash('sha256').update(String(x)).digest();
  return timingSafeEqual(h(a), h(b));
};

/** Plivo V3 signature, same steps as Plivo's own SDK: url, sorted query, sorted form fields, nonce. */
export function plivoSignature({ token, url, method = 'POST', params = {}, nonce }) {
  const u = new URL(url);
  const pairs = (entries, join) => {
    const m = new Map();
    for (const [k, v] of entries) m.set(k, [...(m.get(k) || []), ...(Array.isArray(v) ? v : [v]).map(String)]);
    return [...m.keys()].sort().flatMap((k) => m.get(k).sort().map((v) => k + join + v));
  };
  const post = method === 'POST' && Object.keys(params).length > 0;
  let base = u.origin + u.pathname;
  const query = pairs([...u.searchParams, ...(method === 'GET' ? Object.entries(params) : [])], '=').join('&');
  if (query || post) base += '?' + query;
  if (query && post) base += '.';
  if (post) base += pairs(Object.entries(params), '').join('');
  return createHmac('sha256', token).update(`${base}.${nonce}`).digest('base64');
}
export function plivoOk(cfg, { url, method, params, headers }) {
  if (!cfg.plivo.verify) return true;
  const nonce = headers['x-plivo-signature-v3-nonce'];
  const given = [headers['x-plivo-signature-v3'], headers['x-plivo-signature-ma-v3']].filter(Boolean).join(',').split(',');
  if (!nonce || !given[0]) return false;
  const want = plivoSignature({ token: cfg.plivo.authToken, url, method, params, nonce });
  return given.some((g) => same(g.trim(), want));
}

/** A short-lived ticket in the stream address, so only calls we answered can open a stream. */
const sign = (cfg, s) => createHmac('sha256', cfg.streamSecret).update(s).digest('hex').slice(0, 40);
export function streamPath(cfg, { mode, callId, from }, now = Date.now()) {
  const exp = Math.floor(now / 1000) + 300;
  const id = encodeURIComponent(callId);
  return `/stream/${mode}/${id}/${from || '0'}/${exp}/${sign(cfg, `${mode}|${callId}|${from || '0'}|${exp}`)}`;
}
export function readStreamPath(cfg, pathname, now = Date.now()) {
  const m = /^\/stream\/(ai|voicemail|reminder)\/([^/]+)\/(\d+)\/(\d+)\/([0-9a-f]{40})$/.exec(pathname);
  if (!m) return null;
  const [, mode, id, from, exp, sig] = m;
  let callId; try { callId = decodeURIComponent(id); } catch { return null; }
  if (Number(exp) * 1000 < now || !same(sig, sign(cfg, `${mode}|${callId}|${from}|${exp}`))) return null;
  return { mode, callId, from: from === '0' ? '' : from };
}
export function metaOk(secret, raw, header) {
  return Boolean(secret && Buffer.isBuffer(raw) && header) && same(header, 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex'));
}
export function basicAuth(header, user, pass) {
  if (!pass || !header?.startsWith('Basic ')) return false;
  const [u, ...p] = Buffer.from(header.slice(6), 'base64').toString().split(':');
  return same(u, user) && same(p.join(':'), pass);
}
