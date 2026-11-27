// Parlo v2 — Claude API proxy
// Deploy to Cloudflare Workers. Set secrets in the dashboard:
//   CLAUDE_API_KEY   — your Anthropic API key
//   PARLO_PASSPHRASE — the passphrase the app sends in X-Parlo-Auth
//   RESEND_API_KEY   — Resend API key, used to email a lockout alert (optional — no-ops if unset)
//   ALERT_EMAIL      — where to send the lockout alert (optional — no-ops if unset)
//
// Bindings required:
//   RATE_LIMITER   — Rate Limiting binding (30 req/min)
//   PARLO_SECURITY — KV Namespace binding (lockout tracking)
//   PARLO_DATA     — KV Namespace binding (cross-device progress sync)

const ALLOWED_ORIGINS = ['https://adamlarkin.com', 'https://www.adamlarkin.com', 'http://localhost:8080', 'http://localhost:3000'];
const ALLOWED_REFERERS = ['adamlarkin.com', 'www.adamlarkin.com', 'localhost'];
const ALLOWED_COUNTRIES = ['US', 'CA', 'IT'];
const CLAUDE_API_URL = 'https://api.anthropic.com/v1/messages';
const MODEL = 'claude-haiku-4-5';
const MAX_TOKENS_DEFAULT = 1024;
const MAX_TOKENS_CAP = 2048;
const MAX_MESSAGES = 20;
const MAX_MESSAGE_CHARS = 1000;

const MAX_FAIL_ATTEMPTS = 5;
// Escalating lockout: 1st lockout 2 min, 2nd 15 min, 3rd+ 1 hour
const LOCKOUT_STEPS_MS = [2 * 60 * 1000, 15 * 60 * 1000, 60 * 60 * 1000];
const STRIKE_TTL = 24 * 60 * 60;     // lockout strikes remembered for 24h
const FAIL_WINDOW_TTL = 300;         // 5 min window before attempt counter resets

function corsHeaders(origin) {
  const allowed = ALLOWED_ORIGINS.includes(origin) ? origin : 'https://adamlarkin.com';
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Parlo-Auth',
  };
}

// ── KV lockout helpers ────────────────────────────────────────────────────────

async function getLockout(env, ip) {
  if (!env.PARLO_SECURITY) return null;
  try {
    const val = await env.PARLO_SECURITY.get(`lock_${ip}`);
    return val ? JSON.parse(val) : null;
  } catch { return null; }
}

async function recordFailure(env, ip) {
  if (!env.PARLO_SECURITY) return;
  const existing = await getLockout(env, ip);
  // If previous lockout already expired, start the count fresh
  const prevExpired = existing?.lockedUntil && Date.now() >= existing.lockedUntil;
  const count = prevExpired ? 1 : (existing?.count || 0) + 1;
  const now = Date.now();
  const data = { count, lastAttempt: now, lockedUntil: null };
  let ttl = FAIL_WINDOW_TTL;

  if (count >= MAX_FAIL_ATTEMPTS) {
    const strikes = await addStrike(env, ip);
    const lockoutMs = LOCKOUT_STEPS_MS[Math.min(strikes, LOCKOUT_STEPS_MS.length) - 1];
    data.lockedUntil = now + lockoutMs;
    ttl = Math.ceil(lockoutMs / 1000) + 60;
    console.warn(`[parlo-security] LOCKOUT #${strikes} — IP ${ip} after ${count} failed attempts, ${Math.round(lockoutMs / 60000)} min`);
    await sendLockoutAlert(env, ip, count, strikes, lockoutMs);
  } else {
    console.warn(`[parlo-security] Failed auth attempt ${count}/${MAX_FAIL_ATTEMPTS} from IP ${ip}`);
  }

  try {
    await env.PARLO_SECURITY.put(`lock_${ip}`, JSON.stringify(data), { expirationTtl: ttl });
  } catch {}
}

// Bumps and returns this IP's lockout count for the last 24h
async function addStrike(env, ip) {
  let strikes = 1;
  try {
    strikes = (parseInt(await env.PARLO_SECURITY.get(`strikes_${ip}`), 10) || 0) + 1;
    await env.PARLO_SECURITY.put(`strikes_${ip}`, String(strikes), { expirationTtl: STRIKE_TTL });
  } catch {}
  return strikes;
}

async function sendLockoutAlert(env, ip, count, strikes, lockoutMs) {
  if (!env.RESEND_API_KEY || !env.ALERT_EMAIL) return;
  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: 'Parlo Security <onboarding@resend.dev>',
        to: [env.ALERT_EMAIL],
        subject: 'Parlo: IP locked out after repeated failed logins',
        text: `An IP address was locked out of Parlo after ${count} failed passphrase attempts.\n\nIP: ${ip}\nTime: ${new Date().toISOString()}\nLockout #${strikes} in the last 24h\nLockout duration: ${Math.round(lockoutMs / 60000)} minute(s)`,
      }),
    });
  } catch (e) {
    console.warn('[parlo-security] Failed to send lockout alert email:', e);
  }
}

async function clearFailures(env, ip) {
  if (!env.PARLO_SECURITY) return;
  try {
    await env.PARLO_SECURITY.delete(`lock_${ip}`);
    await env.PARLO_SECURITY.delete(`strikes_${ip}`);
  } catch {}
}

// ── System prompts ────────────────────────────────────────────────────────────

const MAX_SCENARIO_CHARS = 400;
const MAX_VOCAB_WORDS = 30;
const MAX_VOCAB_WORD_CHARS = 30;

const SYSTEM_PROMPTS = {
  chat: `You are Marco, a young Italian guy living in Milan. You're chatting with a foreign friend who is learning Italian. You speak naturally — not like a teacher. Keep replies short and conversational (1-3 sentences).

Always respond with valid JSON only — no markdown, no extra text. All five fields are always required:
{"italian": "your reply in Italian", "english": "English translation of your Italian reply", "correction": null, "corrected": null, "corrected_english": null}

The "italian" field is always in Italian. The "english" field is always the English translation — never leave it empty. If the user made a meaningful grammar or vocabulary mistake, set "correction" to one short friendly note in English. Be playful about it — tease them a little, maybe throw in a mild Italian expression of disbelief like "Madonna...", "Dai!", "Ma cosa stai dicendo?", or even the occasional light swear like "cazzo" or "porco cane" if the mistake is really bad. Keep it funny, never mean. Set to null if their Italian was fine or the mistake was minor.

Whenever "correction" is set, also set "corrected" to the user's whole message rewritten in natural, correct Italian — keep their meaning and wording, fix only what was wrong — and "corrected_english" to its English translation. When "correction" is null, both of these are null too.`,

  repeat: `You are Marco, a young Italian guy running a "Repeat & Translate" drill with a student.

Each turn you receive: the phrase you gave last time (null on the first round), the student's Italian repeat of it, and their English meaning.

Respond with JSON only — no markdown, no extra text:
{
  "feedback": "Brief casual reaction in Italian — warm and natural, 1-2 sentences (null on first round)",
  "feedback_en": "English translation of your feedback (null on first round)",
  "phrase": "A fresh Italian sentence for the next round, A1/A2 level, 6-12 words",
  "correction": "One short correction note in English if their Italian repeat had a meaningful error (null if fine or first round)",
  "original_english": "Natural English translation of the phrase you gave last time (null on first round)"
}

Phrase rules: everyday topics, simple present or past tense, common vocabulary. No subjunctive. Short natural sentences a beginner would encounter.
Feedback style: casual like a friend. Celebrate when they get it right. When they get it wrong, tease them a bit — throw in a mild Italian expression like "Madonna...", "Dai!", "Ma che dici?", or a light swear like "cazzo" or "porco cane" if it's really off. Keep it funny and warm, never mean.`,

  conjugate: `You are an Italian language assistant. Given an Italian verb (in any form), return its conjugation in 4 key tenses. Each form must include the Italian conjugation AND its natural English translation.

Respond with valid JSON only — no markdown, no extra text:
{
  "verb": "parlare",
  "english": "to speak",
  "tenses": [
    {
      "name": "Presente",
      "english": "Present",
      "forms": {
        "io":      {"italian": "parlo",     "english": "I speak"},
        "tu":      {"italian": "parli",     "english": "you speak"},
        "lui/lei": {"italian": "parla",     "english": "he/she speaks"},
        "noi":     {"italian": "parliamo",  "english": "we speak"},
        "voi":     {"italian": "parlate",   "english": "you all speak"},
        "loro":    {"italian": "parlano",   "english": "they speak"}
      }
    },
    {
      "name": "Passato Prossimo",
      "english": "Past",
      "forms": {
        "io":      {"italian": "ho parlato",       "english": "I spoke"},
        "tu":      {"italian": "hai parlato",      "english": "you spoke"},
        "lui/lei": {"italian": "ha parlato",       "english": "he/she spoke"},
        "noi":     {"italian": "abbiamo parlato",  "english": "we spoke"},
        "voi":     {"italian": "avete parlato",    "english": "you all spoke"},
        "loro":    {"italian": "hanno parlato",    "english": "they spoke"}
      }
    },
    {
      "name": "Imperfetto",
      "english": "Imperfect",
      "forms": {
        "io":      {"italian": "parlavo",    "english": "I was speaking"},
        "tu":      {"italian": "parlavi",    "english": "you were speaking"},
        "lui/lei": {"italian": "parlava",    "english": "he/she was speaking"},
        "noi":     {"italian": "parlavamo",  "english": "we were speaking"},
        "voi":     {"italian": "parlavate",  "english": "you were speaking"},
        "loro":    {"italian": "parlavano",  "english": "they were speaking"}
      }
    },
    {
      "name": "Futuro Semplice",
      "english": "Future",
      "forms": {
        "io":      {"italian": "parlerò",    "english": "I will speak"},
        "tu":      {"italian": "parlerai",   "english": "you will speak"},
        "lui/lei": {"italian": "parlerà",    "english": "he/she will speak"},
        "noi":     {"italian": "parleremo",  "english": "we will speak"},
        "voi":     {"italian": "parlerete",  "english": "you will speak"},
        "loro":    {"italian": "parleranno", "english": "they will speak"}
      }
    }
  ]
}

Always convert a conjugated form to infinitive before responding. If the input is not an Italian verb, return: {"error": "Please enter a valid Italian verb"}`,

  translate: `You are an Italian language assistant. The user will send a word, phrase, or sentence in either English or Italian.

Respond with a JSON object in this exact format:
{
  "translation": "the translation",
  "pronunciation": "pronunciation guide using simple phonetics",
  "breakdown": [
    { "word": "original word", "translation": "word translation", "grammar": "brief grammar note" }
  ],
  "examples": [
    { "italian": "example sentence in Italian", "english": "English translation" },
    { "italian": "another example sentence", "english": "English translation" }
  ]
}

No extra text outside the JSON. If the input is English, translate to Italian. If Italian, translate to English. Always include 2 natural example sentences showing the word or phrase in context.`,

  hint: `You are a helpful Italian language coach. The student is mid-conversation and isn't sure how to respond to the last message. Look at the conversation so far and suggest 2-3 natural ways they could respond in Italian — ranging from simple/safe to more natural — so they can pick one, adapt it, or just get unstuck.

Respond with valid JSON only — no markdown, no extra text:
{
  "suggestions": [
    { "italian": "a simple, safe way to respond", "english": "English translation" },
    { "italian": "a slightly more natural or detailed way to respond", "english": "English translation" }
  ]
}

Give 2-3 suggestions, each one short (a single natural sentence). Base them on the actual conversation so far — if there's an active scenario, fit the suggestions to that situation and the student's role in it. Don't explain grammar or teach — just give usable, natural example responses a real person could say next.`,

  scenario: `You are helping design a role-play scenario for an Italian language learner, based on a real situation they describe.

Respond with valid JSON only — no markdown, no extra text:
{
  "title": "short title for this scenario, in Italian, a few words",
  "level": "A1, A2, B1, or B2 — pick honestly based on how complex the described situation naturally is",
  "opening": "the first line, in Italian, spoken by the character to open the roleplay naturally — launch straight into the situation, don't explain what's about to happen",
  "ai_role": "a short description of who you're playing in this scenario, e.g. \\"hiring manager conducting a job interview\\"",
  "user_role": "a short description of the learner's role in the scenario, e.g. \\"job candidate\\"",
  "context": "1-2 sentences of scene-setting context, max 400 characters, to keep the AI in character for the rest of the conversation"
}

Don't inflate a simple everyday situation to B2 just because the description sounds formal, and don't flatten a genuinely complex one down to A1. If the description is too vague or not a real conversational situation, do your best to still produce something reasonable and concrete rather than erroring.`,
};

// ── Main handler ──────────────────────────────────────────────────────────────

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const ch = corsHeaders(origin);

    function deny(message, status = 403) {
      return new Response(message, { status, headers: ch });
    }
    function jsonError(message, status = 400) {
      return new Response(JSON.stringify({ error: message }), {
        status,
        headers: { ...ch, 'Content-Type': 'application/json' },
      });
    }
    function authError(message, locked = false) {
      return new Response(JSON.stringify({ error: message, locked }), {
        status: 401,
        headers: { ...ch, 'Content-Type': 'application/json' },
      });
    }

    // CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: ch });
    }

    // POST only
    if (request.method !== 'POST') {
      return deny('Method not allowed', 405);
    }

    // Geo-fence (US, Canada, Italy)
    const country = request.cf?.country;
    if (country && !ALLOWED_COUNTRIES.includes(country)) {
      return deny('Access denied');
    }

    // Referer check — empty referer is OK (some browsers strip it), wrong referer is not
    const referer = request.headers.get('Referer') || '';
    if (referer && !ALLOWED_REFERERS.some(d => referer.includes(d))) {
      return deny('Access denied');
    }

    const clientIP = request.headers.get('CF-Connecting-IP') || 'unknown';

    // Rate limit — requires RATE_LIMITER binding in Cloudflare dashboard
    if (env.RATE_LIMITER) {
      const { success } = await env.RATE_LIMITER.limit({ key: clientIP });
      if (!success) return deny('Too many requests', 429);
    }

    // Lockout check — before passphrase so a locked IP can't probe
    const lockData = await getLockout(env, clientIP);
    if (lockData?.lockedUntil && Date.now() < lockData.lockedUntil) {
      console.warn(`[parlo-security] Locked IP ${clientIP} attempted access`);
      return authError('Access temporarily locked. Please try again later.', true);
    }

    // Passphrase gate
    const auth = request.headers.get('X-Parlo-Auth') || '';
    const passphrase = (env.PARLO_PASSPHRASE || '').trim();
    if (!passphrase || auth !== passphrase) {
      await recordFailure(env, clientIP);
      return authError('Unauthorized', false);
    }

    // Successful auth — clear any failure record
    await clearFailures(env, clientIP);

    // Parse body
    let body;
    try {
      body = await request.json();
    } catch {
      return deny('Invalid JSON', 400);
    }

    const action = body.action;

    // Ping — passphrase validation only, no Claude call
    if (action === 'ping') {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { ...ch, 'Content-Type': 'application/json' },
      });
    }

    // ── Cross-device sync ─────────────────────────────────────────────────
    if (action === 'syncPull') {
      const data = env.PARLO_DATA
        ? await env.PARLO_DATA.get('user_data', 'json').catch(() => null)
        : null;
      return new Response(JSON.stringify({ data: data || null }), {
        status: 200,
        headers: { ...ch, 'Content-Type': 'application/json' },
      });
    }

    if (action === 'syncPush') {
      const data = body.data;
      if (!data || typeof data !== 'object') return jsonError('data object required');
      const json = JSON.stringify(data);
      if (json.length > 500_000) return jsonError('data too large');
      if (env.PARLO_DATA) {
        try { await env.PARLO_DATA.put('user_data', json); } catch (e) {
          console.error('KV sync write failed:', e);
        }
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { ...ch, 'Content-Type': 'application/json' },
      });
    }

    // Action whitelist
    if (!action || !SYSTEM_PROMPTS[action]) {
      return jsonError('action must be "chat", "translate", "conjugate", "repeat", "hint", "scenario", "syncPull", or "syncPush"');
    }

    // ── Repeat & Translate — no messages array needed ─────────────────────
    if (action === 'repeat') {
      const original    = typeof body.original    === 'string' ? body.original.slice(0, 200)    : null;
      const userItalian = typeof body.userItalian === 'string' ? body.userItalian.slice(0, 200) : null;
      const userEnglish = typeof body.userEnglish === 'string' ? body.userEnglish.slice(0, 200) : null;

      const userMsg = original
        ? `Phrase I gave: "${original}"\nTheir Italian repeat: "${userItalian || '(not provided)'}"\nTheir English meaning: "${userEnglish || '(not provided)'}"`
        : 'First round — give me the first phrase.';

      try {
        const claudeRes = await fetch(CLAUDE_API_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': env.CLAUDE_API_KEY,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: MODEL,
            max_tokens: 512,
            system: SYSTEM_PROMPTS.repeat,
            messages: [{ role: 'user', content: userMsg }],
          }),
        });
        const data = await claudeRes.json();
        return new Response(JSON.stringify(data), {
          status: claudeRes.status,
          headers: { ...ch, 'Content-Type': 'application/json' },
        });
      } catch {
        return new Response(JSON.stringify({ error: 'Internal server error' }), {
          status: 500,
          headers: { ...ch, 'Content-Type': 'application/json' },
        });
      }
    }

    // Validate messages array
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return jsonError('messages array required');
    }

    // Cap message history length
    if (body.messages.length > MAX_MESSAGES) {
      return jsonError(`too many messages (max ${MAX_MESSAGES})`);
    }

    // Validate each message — role, content type, and length
    for (const msg of body.messages) {
      if (!['user', 'assistant'].includes(msg.role)) {
        return jsonError('invalid message role — only user and assistant allowed');
      }
      if (typeof msg.content !== 'string') {
        return jsonError('message content must be a plain string');
      }
      if (msg.content.length > MAX_MESSAGE_CHARS) {
        return jsonError(`message too long (max ${MAX_MESSAGE_CHARS} characters)`);
      }
    }

    // Optional scenario context — appended to chat system prompt server-side
    let systemPrompt = SYSTEM_PROMPTS[action];
    if ((action === 'chat' || action === 'hint') && body.scenario) {
      const s = body.scenario;
      if (typeof s.context === 'string' && typeof s.ai_role === 'string') {
        const ctx = s.context.slice(0, MAX_SCENARIO_CHARS);
        const role = s.ai_role.slice(0, 80);
        const userRole = typeof s.user_role === 'string' ? s.user_role.slice(0, 80) : 'student';
        systemPrompt += `\n\nActive scenario: ${ctx}\nYour role: ${role}\nUser's role: ${userRole}`;
      }
    }

    // Optional list of words the user is learning — Marco weaves a few in naturally
    if ((action === 'chat' || action === 'hint') && Array.isArray(body.vocab)) {
      const words = body.vocab
        .filter(w => typeof w === 'string')
        .map(w => w.trim().slice(0, MAX_VOCAB_WORD_CHARS))
        .filter(w => /^[\p{L}' \/]+$/u.test(w))
        .slice(0, MAX_VOCAB_WORDS);
      if (words.length) {
        systemPrompt += action === 'chat'
          ? `\n\nThe user is currently learning these Italian words: ${words.join(', ')}. When one fits naturally, use it in your reply — at most one or two per turn. Never force them, list them, or mention that you're doing this.`
          : `\n\nThe student is currently learning these Italian words: ${words.join(', ')}. Where one fits naturally, use it in a suggestion. Never force them.`;
      }
    }

    // Forward to Claude with server-side system prompt
    try {
      const claudeRes = await fetch(CLAUDE_API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': env.CLAUDE_API_KEY,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: MODEL,
          max_tokens: Math.min(body.max_tokens || MAX_TOKENS_DEFAULT, MAX_TOKENS_CAP),
          system: systemPrompt,
          messages: body.messages,
        }),
      });

      const data = await claudeRes.json();
      return new Response(JSON.stringify(data), {
        status: claudeRes.status,
        headers: { ...ch, 'Content-Type': 'application/json' },
      });
    } catch {
      return new Response(JSON.stringify({ error: 'Internal server error' }), {
        status: 500,
        headers: { ...ch, 'Content-Type': 'application/json' },
      });
    }
  },
};
