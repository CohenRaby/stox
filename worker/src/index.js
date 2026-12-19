/**
 * Stox API — Cloudflare Worker (no npm dependencies)
 *
 * Routes
 *   GET  /health                      -> { ok, services: {...} }
 *   GET  /quotes?symbols=AAPL,MSFT    -> { quotes: { AAPL: {c,d,dp,h,l,o,pc,t} }, errors: { SYM: reason }, ttl }
 *   POST /ask   { question, context } -> { answer, sources: [string], engine }
 *   POST /stripe-webhook              -> Stripe events (signature verified), stored in KV
 *   GET  /verify?session_id=cs_...    -> { found, active, status, plan, currentPeriodEnd, cancelAtPeriodEnd }
 *   GET  /verify?ref=<device ref>     -> same, looked up by the Payment Link client_reference_id
 *
 * Secrets (wrangler secret put ...): FINNHUB_API_KEY, GEMINI_API_KEY (optional), STRIPE_WEBHOOK_SECRET
 * AI: /ask uses Gemini when GEMINI_API_KEY is set, otherwise Cloudflare Workers AI (binding AI).
 * Vars (wrangler.toml [vars]):       ALLOWED_ORIGIN, GEMINI_MODEL, QUOTE_TTL_SECONDS, MAX_SYMBOLS, ASK_PER_MINUTE
 * Test-only overrides (local mocks): FINNHUB_BASE_URL, GEMINI_BASE_URL, ALLOW_NO_ORIGIN=true
 * Bindings:                          AI (Workers AI), STOX_KV (KV namespace), ASK_LIMITER + FINNHUB_LIMITER (optional rate limiters)
 * Vars (optional):                   WORKERS_AI_MODEL (default @cf/meta/llama-3.3-70b-instruct-fp8-fast)
 */

const DEFAULT_MODEL = 'gemini-4-hydrogen';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';
const FINNHUB_QUOTE = 'https://finnhub.io/api/v1/quote';

/* App tickers that differ from the exchange symbol Finnhub uses. */
const SYMBOL_MAP = { BRKB: 'BRK.B', SQ: 'XYZ' };

/* ---------- per-isolate memory (best effort; isolates are recycled) ---------- */
const memQuotes = new Map();          // sym -> { at, data }
const memAsk = new Map();             // ip  -> [timestamps]
const memFinnhub = [];                // timestamps of upstream calls

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin, env);

    if (request.method === 'OPTIONS') {
      if (!cors) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: cors });
    }

    try {
      if (path === '/stripe-webhook' && request.method === 'POST') {
        return await stripeWebhook(request, env);  // server-to-server, no CORS
      }
      if (path === '/health' || path === '/') {
        return json({
          ok: true,
          services: {
            quotes: !!env.FINNHUB_API_KEY,
            ai: !!env.GEMINI_API_KEY || workersAiReady(env),
            stripeWebhook: !!env.STRIPE_WEBHOOK_SECRET,
            kv: !!env.STOX_KV
          },
          model: env.GEMINI_API_KEY ? (env.GEMINI_MODEL || DEFAULT_MODEL) : (workersAiReady(env) ? workersAiModel(env) : null),
          aiEngine: env.GEMINI_API_KEY ? 'gemini' : (workersAiReady(env) ? 'cloudflare' : null)
        }, 200, cors);
      }

      /* Browser routes: a page on another site must not be able to use our quota. */
      if (origin && !cors) return json({ error: 'origin_not_allowed' }, 403);
      if (!origin && env.ALLOW_NO_ORIGIN !== 'true') return json({ error: 'origin_required' }, 403);

      if (path === '/quotes' && request.method === 'GET') return await quotes(url, env, ctx, cors);
      if (path === '/ask' && request.method === 'POST') return await ask(request, env, cors);
      if (path === '/verify' && request.method === 'GET') return await verify(url, env, cors);
      return json({ error: 'not_found' }, 404, cors);
    } catch (err) {
      console.error('unhandled', err && err.stack || err);
      return json({ error: 'server_error' }, 500, cors);
    }
  }
};

/* ============================== helpers ============================== */
function json(body, status, cors, extra) {
  const h = Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, cors || {}, extra || {});
  return new Response(JSON.stringify(body), { status: status || 200, headers: h });
}
function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGIN || '').split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);
}
function corsHeaders(origin, env) {
  if (!origin) return {};
  const list = allowedOrigins(env);
  if (!list.includes(origin) && !list.includes('*')) return null;
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}
function clientIp(request) {
  return request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown';
}
function slidingWindow(arr, max, windowMs) {
  const now = Date.now();
  while (arr.length && now - arr[0] > windowMs) arr.shift();
  if (arr.length >= max) return false;
  arr.push(now);
  return true;
}
async function limiterOk(binding, key, fallbackArr, max) {
  if (binding && typeof binding.limit === 'function') {
    try { const r = await binding.limit({ key }); return !!r.success; } catch (e) { /* fall through */ }
  }
  return slidingWindow(fallbackArr, max, 60000);
}

/* ============================== /quotes ============================== */
async function quotes(url, env, ctx, cors) {
  if (!env.FINNHUB_API_KEY) return json({ error: 'quotes_not_configured' }, 503, cors);
  const max = clampInt(env.MAX_SYMBOLS, 15, 1, 50);
  const ttl = clampInt(env.QUOTE_TTL_SECONDS, 45, 10, 600);
  const raw = String(url.searchParams.get('symbols') || '').toUpperCase().split(',');
  const symbols = [];
  for (const s of raw) {
    const t = s.trim();
    if (/^[A-Z][A-Z0-9.\-]{0,9}$/.test(t) && !symbols.includes(t)) symbols.push(t);
    if (symbols.length >= max) break;
  }
  if (!symbols.length) return json({ error: 'no_symbols', max }, 400, cors);

  const out = {}, errors = {};
  const cache = (typeof caches !== 'undefined' && caches.default) ? caches.default : null;

  await Promise.all(symbols.map(async (sym) => {
    /* 1. isolate memory */
    const m = memQuotes.get(sym);
    if (m && Date.now() - m.at < ttl * 1000) { out[sym] = m.data; return; }
    /* 2. edge cache (works on custom domains; a no-op on *.workers.dev) */
    const key = new Request('https://stox-cache.internal/quote/' + encodeURIComponent(sym));
    if (cache) {
      try {
        const hit = await cache.match(key);
        if (hit) { const d = await hit.json(); out[sym] = d; memQuotes.set(sym, { at: Date.now(), data: d }); return; }
      } catch (e) { /* ignore */ }
    }
    /* 3. upstream, guarded so the whole Worker stays under Finnhub's 60 calls/min */
    const ok = await limiterOk(env.FINNHUB_LIMITER, 'finnhub', memFinnhub, 50);
    if (!ok) { errors[sym] = 'busy'; return; }
    try {
      const fsym = SYMBOL_MAP[sym] || sym;
      const r = await fetch((env.FINNHUB_BASE_URL || FINNHUB_QUOTE) + '?symbol=' + encodeURIComponent(fsym), {
        headers: { 'X-Finnhub-Token': env.FINNHUB_API_KEY },
        cf: { cacheTtl: ttl, cacheEverything: true }
      });
      if (r.status === 429) { errors[sym] = 'upstream_rate_limited'; return; }
      if (!r.ok) { errors[sym] = 'upstream_' + r.status; return; }
      const q = await r.json();
      /* Finnhub answers unknown symbols with all zeros */
      if (!q || !(Number(q.c) > 0)) { errors[sym] = 'not_found'; return; }
      const d = {
        c: num(q.c), d: num(q.d), dp: num(q.dp), h: num(q.h), l: num(q.l), o: num(q.o), pc: num(q.pc),
        t: Number(q.t) || 0
      };
      out[sym] = d;
      memQuotes.set(sym, { at: Date.now(), data: d });
      if (memQuotes.size > 600) memQuotes.delete(memQuotes.keys().next().value);
      if (cache) {
        ctx.waitUntil(cache.put(key, new Response(JSON.stringify(d), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=' + ttl }
        })).catch(() => {}));
      }
    } catch (e) {
      errors[sym] = 'upstream_error';
    }
  }));

  return json({ quotes: out, errors, ttl, max, source: 'finnhub' }, 200, cors, { 'Cache-Control': 'public, max-age=15' });
}
function num(v) { const n = Number(v); return isFinite(n) ? Math.round(n * 10000) / 10000 : null; }
function clampInt(v, dflt, lo, hi) {
  const n = parseInt(v, 10);
  if (!isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
}

/* ============================== /ask ============================== */
const SYSTEM_PROMPT = [
  'You are Stox AI, the research assistant inside the Stox stock research app.',
  'You are NOT a financial adviser and nothing you say is financial advice. Never tell the user to buy or sell;',
  'explain the data, the reasoning, the risks and what would change the picture. Many users are beginners, possibly teenagers: keep language plain.',
  'You receive a JSON context block from the app with prices, momentum, RSI, volatility, the app\'s own Stox score,',
  'forecast ranges, scenario targets, trade-plan levels, market breadth, the user\'s watchlist and the leaderboard.',
  'Ground your answer in those numbers and cite them. The Stox score, outlooks, forecasts and scenarios are the app\'s',
  'model estimates, not facts; say so when you use them. If the context says prices are simulated, say the figures are illustrative.',
  'If the question is about something not in the context, answer from general knowledge and say your knowledge may be out of date.',
  'Keep answers under about 220 words, use short paragraphs or a few bullet points, and end with one line reminding the user this is not financial advice.',
  'Formatting: plain text only. You may use **bold** for a few key numbers and lines starting with "- " for bullets.',
  'Do not use headings (#), tables, code blocks, links or other markdown.'
].join(' ');

function workersAiReady(env) { return !!(env.AI && typeof env.AI.run === 'function'); }
function workersAiModel(env) { return env.WORKERS_AI_MODEL || CF_AI_MODEL; }

function askSources(body, label) {
  const sources = [label, 'Stox app data'];
  const ctx = (body && body.context) || {};
  if (ctx.namedStocks && ctx.namedStocks.length) {
    sources.push(ctx.namedStocks.map(s => s && s.ticker).filter(Boolean).slice(0, 4).join(', ') + ' metrics');
  }
  return sources;
}

async function ask(request, env, cors) {
  const useGemini = !!env.GEMINI_API_KEY;
  if (!useGemini && !workersAiReady(env)) return json({ error: 'ai_not_configured' }, 503, cors);

  const ip = clientIp(request);
  const perMin = clampInt(env.ASK_PER_MINUTE, 6, 1, 60);
  let bucket = memAsk.get(ip);
  if (!bucket) { bucket = []; memAsk.set(ip, bucket); if (memAsk.size > 5000) memAsk.delete(memAsk.keys().next().value); }
  const ok = await limiterOk(env.ASK_LIMITER, 'ask:' + ip, bucket, perMin);
  if (!ok) return json({ error: 'rate_limited', retryAfterSeconds: 60 }, 429, cors, { 'Retry-After': '60' });

  let body;
  try { body = await request.json(); } catch (e) { return json({ error: 'bad_json' }, 400, cors); }
  const question = String((body && body.question) || '').trim().slice(0, 1200);
  if (!question) return json({ error: 'empty_question' }, 400, cors);
  let context = '';
  try { context = JSON.stringify(body.context || {}); } catch (e) { context = '{}'; }
  if (context.length > 24000) context = context.slice(0, 24000) + '…(truncated)';

  const prompt = 'App context (JSON):\n' + context + '\n\nUser question:\n' + question;
  if (!useGemini) return await askWorkersAi(env, cors, body, prompt);
  const model = env.GEMINI_MODEL || DEFAULT_MODEL;
  const payload = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.4, maxOutputTokens: 1024, thinkingConfig: { thinkingLevel: 'low' } }
  };

  let r = await callGemini(model, payload, env);
  if (r.status === 400) {
    /* older/other models may not accept thinkingLevel; retry once without it */
    delete payload.generationConfig.thinkingConfig;
    r = await callGemini(model, payload, env);
  }
  if (r.status === 429) return json({ error: 'ai_busy' }, 503, cors);
  if (!r.ok) {
    console.error('gemini', r.status, (await r.text()).slice(0, 500));
    return json({ error: 'ai_upstream_' + r.status }, 502, cors);
  }
  const d = await r.json();
  const cand = d && d.candidates && d.candidates[0];
  const parts = (cand && cand.content && cand.content.parts) || [];
  const answer = parts.filter(p => p && typeof p.text === 'string' && !p.thought).map(p => p.text).join('').trim();
  if (!answer) return json({ error: 'ai_empty', finishReason: cand && cand.finishReason }, 502, cors);

  return json({ answer, sources: askSources(body, 'Google Gemini (' + model + ')'), engine: 'gemini' }, 200, cors);
}

/* Cloudflare Workers AI. Returns the same { answer, sources, engine } shape as Gemini. */
const CF_AI_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const CF_AI_BACKUP_MODEL = '@cf/meta/llama-3.1-8b-instruct-fp8';

function cfAnswerText(out) {
  if (!out) return '';
  if (typeof out === 'string') return out.trim();
  if (typeof out.response === 'string') return out.response.trim();
  const choice = out.choices && out.choices[0];
  if (choice && choice.message && typeof choice.message.content === 'string') return choice.message.content.trim();
  return '';
}

async function runWorkersAi(env, model, prompt) {
  return await env.AI.run(model, {
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: prompt }
    ],
    temperature: 0.4,
    max_tokens: 700
  });
}

async function askWorkersAi(env, cors, body, prompt) {
  const primary = workersAiModel(env);
  let model = primary;
  let out;
  try {
    out = await runWorkersAi(env, primary, prompt);
  } catch (e) {
    const msg = String((e && e.message) || e);
    console.error('workers-ai', primary, msg.slice(0, 300));
    if (/neuron|allocation|quota|429|4006|3036/i.test(msg)) return json({ error: 'ai_busy' }, 503, cors);
    /* primary model unavailable: try the smaller backup once */
    if (primary !== CF_AI_BACKUP_MODEL) {
      try { model = CF_AI_BACKUP_MODEL; out = await runWorkersAi(env, model, prompt); }
      catch (e2) {
        const m2 = String((e2 && e2.message) || e2);
        console.error('workers-ai', model, m2.slice(0, 300));
        if (/neuron|allocation|quota|429|4006|3036/i.test(m2)) return json({ error: 'ai_busy' }, 503, cors);
        return json({ error: 'ai_upstream_error' }, 502, cors);
      }
    } else {
      return json({ error: 'ai_upstream_error' }, 502, cors);
    }
  }
  const answer = cfAnswerText(out);
  if (!answer) return json({ error: 'ai_empty' }, 502, cors);
  return json({ answer, sources: askSources(body, 'Cloudflare Workers AI'), engine: 'cloudflare', model }, 200, cors);
}
function callGemini(model, payload, env) {
  return fetch((env.GEMINI_BASE_URL || GEMINI_BASE) + encodeURIComponent(model) + ':generateContent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
    body: JSON.stringify(payload)
  });
}

/* ============================== Stripe ============================== */
async function stripeWebhook(request, env) {
  if (!env.STRIPE_WEBHOOK_SECRET || !env.STOX_KV) return json({ error: 'webhook_not_configured' }, 503);
  const sig = request.headers.get('Stripe-Signature') || '';
  const raw = await request.text();
  const valid = await verifyStripeSignature(raw, sig, env.STRIPE_WEBHOOK_SECRET, 300);
  if (!valid) return json({ error: 'bad_signature' }, 400);

  let event;
  try { event = JSON.parse(raw); } catch (e) { return json({ error: 'bad_json' }, 400); }
  const obj = event && event.data && event.data.object || {};

  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded' ||
      event.type === 'checkout.session.async_payment_failed') {
    const ref = String(obj.client_reference_id || '');
    const rec = {
      sessionId: obj.id,
      ref,
      plan: planFromRef(ref) || planFromAmount(obj.amount_total),
      customer: obj.customer || '',
      subscription: obj.subscription || '',
      mode: obj.mode || '',
      status: obj.status || '',
      paymentStatus: obj.payment_status || '',
      livemode: !!event.livemode,
      updatedAt: Date.now()
    };
    await env.STOX_KV.put('sess:' + obj.id, JSON.stringify(rec));
    const dev = deviceFromRef(ref);
    if (dev) await env.STOX_KV.put('ref:' + dev, obj.id);
  } else if (event.type === 'customer.subscription.created' || event.type === 'customer.subscription.updated' ||
             event.type === 'customer.subscription.deleted') {
    const item = obj.items && obj.items.data && obj.items.data[0] || {};
    const interval = item.price && item.price.recurring && item.price.recurring.interval;
    const periodEnd = obj.current_period_end || item.current_period_end || 0;  // moved to items in newer API versions
    const rec = {
      subscription: obj.id,
      status: event.type === 'customer.subscription.deleted' ? 'canceled' : (obj.status || ''),
      plan: interval === 'year' ? 'annual' : interval === 'month' ? 'monthly' : '',
      currentPeriodEnd: periodEnd ? periodEnd * 1000 : 0,
      cancelAtPeriodEnd: !!obj.cancel_at_period_end,
      updatedAt: Date.now()
    };
    await env.STOX_KV.put('sub:' + obj.id, JSON.stringify(rec));
  }
  return json({ received: true });
}

function planFromRef(ref) {
  const m = /^stox_(monthly|annual)_/.exec(ref || '');
  return m ? m[1] : '';
}
function deviceFromRef(ref) {
  const m = /^stox_(?:monthly|annual)_([A-Za-z0-9]{12,64})$/.exec(ref || '');
  return m ? m[1] : '';
}
function planFromAmount(cents) {
  if (cents === 11999) return 'annual';
  if (cents === 1499) return 'monthly';
  return '';
}

/* Stripe-Signature: t=timestamp,v1=hexsig[,v1=...]; signed payload = `${t}.${rawBody}` (HMAC-SHA256). */
export async function verifyStripeSignature(payload, header, secret, toleranceSec) {
  const parts = String(header || '').split(',');
  let t = '';
  const sigs = [];
  for (const p of parts) {
    const i = p.indexOf('=');
    if (i < 0) continue;
    const k = p.slice(0, i).trim(), v = p.slice(i + 1).trim();
    if (k === 't') t = v;
    else if (k === 'v1') sigs.push(v);
  }
  if (!t || !sigs.length) return false;
  const ts = parseInt(t, 10);
  if (!isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > (toleranceSec || 300)) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(t + '.' + payload));
  const expected = [...new Uint8Array(mac)].map(b => b.toString(16).padStart(2, '0')).join('');
  return sigs.some(s => timingSafeEqual(s, expected));
}
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

/* ============================== /verify ============================== */
async function verify(url, env, cors) {
  if (!env.STOX_KV) return json({ error: 'kv_not_configured' }, 503, cors);
  let sessionId = String(url.searchParams.get('session_id') || '');
  const ref = String(url.searchParams.get('ref') || '');
  if (sessionId && !/^cs_[A-Za-z0-9_]{8,255}$/.test(sessionId)) return json({ error: 'bad_session_id' }, 400, cors);
  if (!sessionId && ref) {
    if (!/^[A-Za-z0-9]{12,64}$/.test(ref)) return json({ error: 'bad_ref' }, 400, cors);
    sessionId = (await env.STOX_KV.get('ref:' + ref)) || '';
  }
  if (!sessionId) return json({ found: false, active: false }, 200, cors);

  const sess = await env.STOX_KV.get('sess:' + sessionId, 'json');
  if (!sess) return json({ found: false, active: false }, 200, cors);
  const sub = sess.subscription ? await env.STOX_KV.get('sub:' + sess.subscription, 'json') : null;

  const paid = sess.status === 'complete' && (sess.paymentStatus === 'paid' || sess.paymentStatus === 'no_payment_required');
  let status = paid ? 'paid' : (sess.paymentStatus || sess.status || 'unknown');
  let active = paid;
  if (sub) {
    status = sub.status;
    active = sub.status === 'active' || sub.status === 'trialing' || sub.status === 'past_due';
  }
  return json({
    found: true,
    active,
    status,
    plan: (sub && sub.plan) || sess.plan || '',
    sessionId: sess.sessionId,
    currentPeriodEnd: sub ? sub.currentPeriodEnd : 0,
    cancelAtPeriodEnd: sub ? sub.cancelAtPeriodEnd : false,
    livemode: !!sess.livemode
  }, 200, cors);
}
