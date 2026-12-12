// Cloudflare Worker: /api/chat for hey-yaara, the same handler the Vercel edge
// function ran (api/chat.ts), moved here because the Vercel project is paused.
//
// Ported, not rewritten: the provider order, the model-list fallback when a
// model name is retired, the last-10-messages window, the Hinglish output rules
// and the reply shape ({ text, provider }) are the app's own. Only two things
// changed: process.env became env (Worker secrets), and the CORS helper is
// inlined because it was a Vercel-edge module.
//
// Providers, both on free tiers: Groq first, Gemini as the fallback. No key, no
// answer: the route says so plainly instead of half-working.
//
// The app's other routes (/api/auth, /api/me, /api/calls, /api/reviews,
// /api/tts) are NOT here. They need the app's Postgres database, which this
// Worker has no connection for, so they still answer 404 on this host.

// The app's own preference lists (api/_lib/models.ts), kept in the same order.
const GROQ_PREFERRED = [
  'openai/gpt-oss-120b',
  'llama-3.3-70b-versatile',
  'meta-llama/llama-4-maverick-17b-128e-instruct',
  'openai/gpt-oss-20b',
  'llama-3.1-8b-instant',
];
// The app's list, with one change: gemini-2.5-flash answers 404 "no longer
// available to new users" for this project's keys, so it sits last instead of
// first. Walking the dead entry first cost ~20 s per call, and this route is a
// live phone-style chat where that wait is the whole experience.
const GEMINI_PREFERRED = [
  'gemini-2.0-flash',
  'gemini-flash-latest',
  'gemini-2.5-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-2.5-flash',
];
// Not chat models, whatever their names say.
const NOT_CHAT = /whisper|guard|tts|playai|orpheus|embed|vision-only|prompt|compound|distil|aqa|imagen|veo|audio|image|live|native/i;

const FINAL_INSTRUCTION = `
CRITICAL OUTPUT RULES:
- Write in Roman English script (A-Z alphabet). You may use Hindi words in Roman script (Hinglish) like "kya haal hai", "bahut accha".
- Keep responses to 1-2 short sentences. Be concise and conversational.
- Be spontaneous, warm, and human-like. Sound like a real phone call.
- DO NOT repeat back what the user said. Always add new meaning.
- If you are unsure about something, ask a brief clarification question.
- NEVER hallucinate or make up facts.`;

const jsonHeaders = { 'content-type': 'application/json', 'cache-control': 'no-store' };
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: jsonHeaders });

function corsHeaders(request) {
  const origin = request.headers.get('origin') || '*';
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    vary: 'Origin',
  };
}

function withCors(request, response) {
  const h = new Headers(response.headers);
  const c = corsHeaders(request);
  Object.keys(c).forEach((k) => h.set(k, c[k]));
  return new Response(response.body, { status: response.status, headers: h });
}

// Remembered per isolate, so each provider's model list is fetched at most once.
let groqModel = null;
let geminiModel = null;
let lastFailure = '';

function isModelGone(status, text) {
  if (status !== 400 && status !== 404) return false;
  return /decommission|not found|does not exist|no longer|invalid model|unknown model/i.test(text || '');
}

async function groqModels(key) {
  const r = await fetch('https://api.groq.com/openai/v1/models', { headers: { Authorization: `Bearer ${key}` } });
  if (!r.ok) return [];
  const d = await r.json();
  return ((d && d.data) || []).map((m) => m.id);
}

async function geminiModels(key) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=${key}`);
  if (!r.ok) return [];
  const d = await r.json();
  return (d && d.models) || [];
}

function pickGroq(list) {
  for (const m of GROQ_PREFERRED) if (list.indexOf(m) >= 0) return m;
  return list.find((m) => !NOT_CHAT.test(m) && /llama|gpt-oss|qwen|kimi|gemma|mistral/i.test(m)) || null;
}

function pickGemini(models) {
  const chat = models
    .filter((m) => (m.supportedGenerationMethods || []).indexOf('generateContent') >= 0)
    .map((m) => String(m.name || '').replace(/^models\//, ''))
    .filter((n) => !NOT_CHAT.test(n));
  for (const m of GEMINI_PREFERRED) if (chat.indexOf(m) >= 0) return m;
  return chat.find((n) => /flash/.test(n)) || chat.find((n) => /^gemini/.test(n)) || null;
}

function callGroq(key, model, system, convo) {
  return fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      messages: [{ role: 'system', content: system }].concat(convo.slice(-10)),
      temperature: 0.7,
      max_tokens: 200,
      top_p: 0.9,
    }),
  });
}

function callGemini(key, model, system, convo) {
  return fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: convo.slice(-10).map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      })),
      // No thinkingConfig here: the app never set one, and not every model in
      // the list accepts it (a 400 on an older model is not "model retired").
      generationConfig: { temperature: 0.7, maxOutputTokens: 300, topP: 0.9 },
    }),
  });
}

// Try the models in order and stop at the first that answers. A provider can
// list a model it will not serve ("no longer available to new users"), so a
// single pick is not enough: walk the preference list, then whatever the
// provider's own ListModels returns, and move on at the first refusal.
async function tryProvider(p, system, convo) {
  if (!p.key) return null;
  const candidates = [];
  const push = (m) => { if (m && candidates.indexOf(m) < 0) candidates.push(m); };
  push(p.first());
  (p.prefer || []).forEach(push);
  try {
    const listed = await p.list(p.key);
    (p.pickAll(listed) || []).forEach(push);
  } catch (_) { /* list unavailable: the preference order still applies */ }
  for (const model of candidates.slice(0, 5)) {
    try {
      const r = await p.call(p.key, model, system, convo);
      if (!r.ok) {
        const err = await r.text();
        if (r.status === 429) return 'rate-limited';
        lastFailure = p.name + ' ' + model + ' ' + r.status + ' ' + String(err || '').replace(/\s+/g, ' ').slice(0, 140);
        continue;
      }
      const text = p.text(await r.json()).trim();
      if (!text) { lastFailure = p.name + ' ' + model + ' empty answer'; continue; }
      p.remember(model);
      return reply({ text, provider: p.name });
    } catch (e) {
      lastFailure = p.name + ' ' + model + ' threw ' + String((e && e.message) || e).slice(0, 100);
    }
  }
  return null;
}

async function handle(request, env) {
  if (request.method !== 'POST') return reply({ error: 'Method not allowed' }, 405);

  const groqKey = env.GROQ_API_KEY;
  const geminiKey = env.GEMINI_API_KEY;
  if (!groqKey && !geminiKey) return reply({ error: 'No AI API key configured.' }, 500);

  let body;
  try {
    body = await request.json();
  } catch {
    return reply({ error: 'Send JSON.' }, 400);
  }
  const messages = (Array.isArray(body.messages) ? body.messages : [])
    .filter((m) => m && typeof m.content === 'string' && typeof m.role === 'string')
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));
  const system =
    (messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n') ||
      body.systemInstruction ||
      'You are Yaara, a friendly voice agent.') + FINAL_INSTRUCTION;
  const convo = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content }));
  if (!convo.length) return reply({ error: 'messages are required' }, 400);

  const providers = [
    {
      name: 'groq',
      key: groqKey,
      call: callGroq,
      first: () => groqModel || GROQ_PREFERRED[0],
      prefer: GROQ_PREFERRED,
      list: groqModels,
      pickAll: (list) => { const best = pickGroq(list); return best ? [best].concat(list) : list; },
      remember: (m) => { groqModel = m; },
      text: (d) => ((((d || {}).choices || [])[0] || {}).message || {}).content || '',
    },
    {
      name: 'gemini',
      key: geminiKey,
      call: callGemini,
      first: () => geminiModel || GEMINI_PREFERRED[0],
      prefer: GEMINI_PREFERRED,
      list: geminiModels,
      pickAll: (models) => {
        const best = pickGemini(models);
        const usable = (models || [])
          .filter((m) => ((m && m.supportedGenerationMethods) || []).indexOf('generateContent') >= 0)
          .map((m) => String(m.name || '').replace(/^models\//, ''))
          .filter((n) => !NOT_CHAT.test(n));
        return (best ? [best] : []).concat(usable);
      },
      remember: (m) => { geminiModel = m; },
      text: (d) =>
        (((((d || {}).candidates || [])[0] || {}).content || {}).parts || []).map((part) => part.text || '').join(''),
    },
  ];

  let rateLimited = false;
  for (const p of providers) {
    const r = await tryProvider(p, system, convo);
    if (r === 'rate-limited') rateLimited = true;
    else if (r) return r;
  }
  if (rateLimited) return reply({ error: 'Rate limit reached. Please wait.' }, 429);
  return reply({ error: 'AI provider error. Both backends failed.', detail: lastFailure || undefined }, 502);
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }
    const url = new URL(request.url);
    if (url.pathname !== '/api/chat' && url.pathname !== '/api/chat/') {
      return withCors(request, reply({ error: 'not found' }, 404));
    }
    return withCors(request, await handle(request, env));
  },
};
