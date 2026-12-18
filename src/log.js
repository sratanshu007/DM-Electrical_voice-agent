// One JSON line per event. Phone numbers are masked so logs stay safe to share.
const mask = (s) => String(s).replace(/(\d{2,3})\d{5}(\d{4})(?!\d)/g, '$1*****$2');
const out = (level, msg, extra = {}) => {
  if (process.env.LOG_LEVEL === 'silent') return;
  const e = { ...extra };
  if (e.err instanceof Error) e.err = e.err.message;
  console[level === 'error' ? 'error' : 'log'](mask(JSON.stringify({ t: new Date().toISOString(), level, msg, ...e })));
};
export const log = {
  info: (m, e) => out('info', m, e),
  warn: (m, e) => out('warn', m, e),
  error: (m, e) => out('error', m, e),
};
