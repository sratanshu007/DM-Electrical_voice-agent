// All settings come from environment variables (.env). Nothing secret lives in code.
const bool = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));
const num = (v, d) => {
  if (v === undefined || v === '') return d;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Expected a number, got "${v}"`);
  return n;
};

/** 98765 43210 / 098765.. / +9198765.. -> 919876543210. Empty string when it is not a phone number. */
export function normalisePhone(v) {
  let d = String(v ?? '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  if (d.length === 10) d = '91' + d;
  return d.length >= 11 && d.length <= 15 ? d : '';
}
/** Only Indian mobiles (6-9 start) can be assumed to have WhatsApp. */
export const isIndianMobile = (v) => /^91[6-9]\d{9}$/.test(v);

export function loadConfig(env = process.env) {
  const c = {
    port: num(env.PORT, 3000),
    publicUrl: (env.PUBLIC_URL || '').replace(/\/+$/, ''),
    dataDir: env.DATA_DIR || './data',
    databaseUrl: env.DATABASE_URL || '',
    production: env.NODE_ENV === 'production',
    streamSecret: env.STREAM_SECRET || '',

    shop: {
      name: env.SHOP_NAME || 'DM Electricals',
      spokenName: env.SHOP_SPOKEN_NAME || env.SHOP_NAME || 'DM Electricals',
      numbers: (env.SHOP_NUMBERS || '').split(',').map(normalisePhone).filter(Boolean),
      staffNumber: normalisePhone(env.STAFF_NUMBER),
      ownerWhatsapp: (env.OWNER_WHATSAPP || '').split(',').map(normalisePhone).filter(Boolean),
      ownerEmail: (env.OWNER_EMAIL || '').split(',').map((s) => s.trim()).filter(Boolean),
      extraTerms: env.SHOP_TERMS || '',
    },

    call: {
      answerMode: env.ANSWER_MODE || 'all',
      staffRingSeconds: num(env.STAFF_RING_SECONDS, 20),
      maxSeconds: num(env.MAX_CALL_SECONDS, 180),
      maxConcurrent: num(env.MAX_CONCURRENT_CALLS, 10),
      record: bool(env.RECORD_CALLS, false),
      endSilenceMs: num(env.END_SILENCE_MS, 700),
      fillerAfterMs: num(env.FILLER_AFTER_MS, 1500),
    },

    plivo: {
      authId: env.PLIVO_AUTH_ID || '',
      authToken: env.PLIVO_AUTH_TOKEN || '',
      apiBase: env.PLIVO_API_BASE || 'https://api.plivo.com/v1',
      number: normalisePhone(env.PLIVO_NUMBER),
      verify: bool(env.PLIVO_VERIFY_SIGNATURE, true),
    },

    brain: {
      mode: env.BRAIN_MODE || 'direct',
      geminiKey: env.GEMINI_API_KEY || '',
      geminiBase: env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com',
      model: env.GEMINI_MODEL || 'gemini-3.1-flash-lite',
      thinking: env.GEMINI_THINKING_LEVEL || 'minimal',
      timeoutMs: num(env.BRAIN_TIMEOUT_MS, 3000),
      priorityTimeoutMs: num(env.BRAIN_PRIORITY_TIMEOUT_MS, 3500),
      fallbackTimeoutMs: num(env.BRAIN_FALLBACK_TIMEOUT_MS, 6000),
      fallbackModel: env.SARVAM_CHAT_MODEL || 'sarvam-105b-conversations',
      sttModel: env.SARVAM_STT_MODEL || 'saaras:v4',
    },

    tts: {
      sarvamKey: env.SARVAM_API_KEY || '',
      sarvamBase: env.SARVAM_BASE_URL || 'https://api.sarvam.ai',
      model: env.SARVAM_TTS_MODEL || 'bulbul:v4-flash',
      speaker: env.SARVAM_SPEAKER || 'ishita_enhi_customer',
      pace: num(env.SARVAM_PACE, 1),
      firstByteMs: num(env.TTS_FIRST_BYTE_MS, 800),
      geminiModel: env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-lite-tts',
      geminiVoice: env.GEMINI_TTS_VOICE || 'Kore',
      geminiTimeoutMs: num(env.GEMINI_TTS_TIMEOUT_MS, 4000),
    },

    whatsapp: {
      enabled: bool(env.WHATSAPP_ENABLED, true),
      token: env.WHATSAPP_TOKEN || '',
      phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID || '',
      wabaId: env.WHATSAPP_WABA_ID || '',
      appSecret: env.WHATSAPP_APP_SECRET || '',
      verifyToken: env.WHATSAPP_VERIFY_TOKEN || '',
      base: env.WHATSAPP_BASE_URL || 'https://graph.facebook.com/v26.0',
      lang: env.WHATSAPP_TEMPLATE_LANG || 'hi',
      forwardReplies: bool(env.FORWARD_CUSTOMER_REPLIES, true),
      templates: {
        customer: env.WA_TEMPLATE_CUSTOMER || 'order_confirmation',
        owner: env.WA_TEMPLATE_OWNER || 'owner_new_order',
        daily: env.WA_TEMPLATE_DAILY || 'owner_daily_report',
        alert: env.WA_TEMPLATE_ALERT || 'owner_system_alert',
        due: env.WA_TEMPLATE_DUE || 'payment_reminder',
      },
    },

    dues: {
      enabled: bool(env.DUES_ENABLED, false),
      calls: bool(env.DUES_CALLS_ENABLED, false),
      payInfo: env.DUES_PAY_INFO || '',
      msgEvery: num(env.DUES_MESSAGE_EVERY_DAYS, 3),
      callEvery: num(env.DUES_CALL_EVERY_DAYS, 7),
      callRetry: num(env.DUES_CALL_RETRY_DAYS, 2),
      from: env.DUES_START_TIME || '10:00',
      to: env.DUES_END_TIME || '18:30',
      skipSunday: bool(env.DUES_SKIP_SUNDAY, true),
      maxCallsPerDay: num(env.DUES_MAX_CALLS_PER_DAY, 40),
      maxCallSeconds: num(env.DUES_MAX_CALL_SECONDS, 90),
    },

    sheet: { url: env.SHEET_WEBHOOK_URL || '', secret: env.SHEET_WEBHOOK_SECRET || '' },
    smtp: { url: env.SMTP_URL || '', from: env.SMTP_FROM || '' },
    agencyEmail: env.AGENCY_EMAIL || '',

    reportTime: env.DAILY_REPORT_TIME || '21:00',
    retentionDays: num(env.RETENTION_DAYS, 90),
    limits: { minutes: num(env.MONTHLY_MINUTES, 3000), messages: num(env.MONTHLY_MESSAGES, 3100) },

    auth: {
      shopUser: env.SHOP_LOGIN_USER || 'shop',
      shopPass: env.SHOP_LOGIN_PASSWORD || '',
      opsUser: env.OPS_LOGIN_USER || 'ops',
      opsPass: env.OPS_LOGIN_PASSWORD || '',
    },

    // Rates used only for the cost page. Update them when a vendor changes prices.
    rates: {
      usdInr: num(env.RATE_USD_INR, 92.5),
      plivoPerMin: num(env.RATE_PLIVO_PER_MIN, 0.38),
      geminiAudioIn: num(env.RATE_GEMINI_AUDIO_IN_USD, 0.5),
      geminiTextIn: num(env.RATE_GEMINI_TEXT_IN_USD, 0.25),
      geminiOut: num(env.RATE_GEMINI_OUT_USD, 1.5),
      geminiTtsOut: num(env.RATE_GEMINI_TTS_OUT_USD, 12),
      sarvamTtsPer10k: num(env.RATE_SARVAM_TTS_PER_10K, 20),
      sarvamSttPerHour: num(env.RATE_SARVAM_STT_PER_HOUR, 29.4),
      waPerMsg: num(env.RATE_WHATSAPP_PER_MSG, 0.115),
      fixedMonthly: num(env.RATE_FIXED_MONTHLY, 0),
      clientMonthly: num(env.CLIENT_MONTHLY_PRICE, 0),
    },
  };
  validate(c);
  return c;
}

function validate(c) {
  const e = [];
  const need = (v, name) => { if (!v) e.push(`${name} is missing`); };
  need(c.publicUrl, 'PUBLIC_URL');
  need(c.databaseUrl, 'DATABASE_URL');
  if (c.streamSecret.length < 24) e.push('STREAM_SECRET must be at least 24 characters');
  need(c.brain.geminiKey, 'GEMINI_API_KEY');
  need(c.tts.sarvamKey, 'SARVAM_API_KEY');
  if (c.plivo.verify) need(c.plivo.authToken, 'PLIVO_AUTH_TOKEN');
  if (!['all', 'staff_first'].includes(c.call.answerMode)) e.push('ANSWER_MODE must be all or staff_first');
  if (!['direct', 'transcribe'].includes(c.brain.mode)) e.push('BRAIN_MODE must be direct or transcribe');
  if (c.shop.staffNumber) need(c.plivo.number, 'PLIVO_NUMBER (shown to staff on transferred calls)');
  if (c.call.answerMode === 'staff_first') need(c.shop.staffNumber, 'STAFF_NUMBER (needed for staff_first)');
  if (c.shop.staffNumber && [...c.shop.numbers, c.plivo.number].includes(c.shop.staffNumber)) {
    e.push('STAFF_NUMBER must differ from PLIVO_NUMBER and SHOP_NUMBERS, or transferred calls will loop');
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(c.reportTime)) e.push('DAILY_REPORT_TIME must look like 21:00');
  if (c.dues.enabled) {
    if (!c.whatsapp.enabled) e.push('DUES_ENABLED needs WHATSAPP_ENABLED=true');
    need(c.dues.payInfo, 'DUES_PAY_INFO (how customers can pay, for example a UPI ID)');
    for (const [k, v] of [['DUES_START_TIME', c.dues.from], ['DUES_END_TIME', c.dues.to]]) {
      if (!/^\d\d:\d\d$/.test(v) || v < '08:00' || v > '19:00') e.push(`${k} must be between 08:00 and 19:00`);
    }
    if (c.dues.from >= c.dues.to) e.push('DUES_START_TIME must be before DUES_END_TIME');
    for (const [k, v] of [['DUES_MESSAGE_EVERY_DAYS', c.dues.msgEvery], ['DUES_CALL_EVERY_DAYS', c.dues.callEvery], ['DUES_CALL_RETRY_DAYS', c.dues.callRetry]]) {
      if (!Number.isInteger(v) || v < 1) e.push(`${k} must be a whole number, 1 or more`);
    }
    if (c.dues.calls) { need(c.plivo.authId, 'PLIVO_AUTH_ID (needed for DUES_CALLS_ENABLED)'); need(c.plivo.authToken, 'PLIVO_AUTH_TOKEN'); need(c.plivo.number, 'PLIVO_NUMBER'); }
  } else if (c.dues.calls) e.push('DUES_CALLS_ENABLED needs DUES_ENABLED=true');
  if (c.whatsapp.enabled) {
    need(c.whatsapp.token, 'WHATSAPP_TOKEN');
    need(c.whatsapp.phoneNumberId, 'WHATSAPP_PHONE_NUMBER_ID');
    need(c.whatsapp.appSecret, 'WHATSAPP_APP_SECRET');
    need(c.whatsapp.verifyToken, 'WHATSAPP_VERIFY_TOKEN');
    if (!c.shop.ownerWhatsapp.length) e.push('OWNER_WHATSAPP is missing');
  }
  if (c.production) {
    if (!c.publicUrl.startsWith('https://')) e.push('PUBLIC_URL must start with https:// in production');
    if (!c.plivo.verify) e.push('PLIVO_VERIFY_SIGNATURE cannot be off in production');
    if (c.auth.shopPass.length < 10 || c.auth.opsPass.length < 10) e.push('SHOP_LOGIN_PASSWORD and OPS_LOGIN_PASSWORD need 10+ characters');
  }
  if (e.length) throw new Error('Fix these settings in .env:\n - ' + e.join('\n - '));
}
