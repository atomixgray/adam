# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Static personal portfolio site for Adam Larkin (adamlarkin.com), hosted on GitHub Pages. No build system — all vanilla HTML/CSS/JS deployed via git push. Two backend components, both Cloudflare Workers deployed separately:
- `secops-daily/worker.js` → `rss-proxy.adamlarkin.workers.dev` (RSS proxy)
- `parlo-v2/worker.js` → `parlo-proxy.adamlarkin.workers.dev` (Claude API proxy + progress sync)

## Deployment

- **Static site**: push to `main` → auto-deploys via GitHub Pages
- **Cloudflare Workers**: `secops-daily/worker.js` and `parlo-v2/worker.js` are deployed separately (Adam usually pastes them into the Cloudflare dashboard) — changes to either are **not** deployed by git push. Keep client changes backward-compatible with the old worker so the push and the worker deploy can happen in either order.

## Architecture

### Apps

| Directory | Status | Description |
|-----------|--------|-------------|
| `index.html` | Active | Portfolio landing page |
| `parlo-v2/` | Active | Italian learning app — SRS flashcards, AI chat with "Marco", EN↔IT translate |
| `secops-daily/` | Active | Security news aggregator with Cloudflare Worker RSS proxy |
| `parlo/` | Legacy | v1 Italian flashcards (superseded by parlo-v2) |
| `ciao/` | Legacy | Older flashcard app |
| `fd.html` | Active | Firewall Defender — educational security game |

### secops-daily Data Flow

1. `script.js` fetches from `rss-proxy.adamlarkin.workers.dev`
2. `worker.js` (Cloudflare Worker) fetches approved RSS feeds and applies SSRF/geo/referer protections (the AI trend-analysis feature was built and then removed in commit `21b8996` — no Gemini or other LLM call remains in this worker)
3. Parsed XML → article objects → filtered/searched client-side

### parlo-v2 Structure

Single-page app with three tabs — **Chat**, **Cards**, **Translate** (there is no Immerse/reading tab).

| File | Role |
|------|------|
| `app.js` | Shell, passphrase auth, tabs, streak, cross-device sync, shared `window.parlo` API (`callClaude`, `callRepeat`, `speakItalian`, `stopSpeaking`, `parseJSON`, `localDateStr`) |
| `chat.js` | Scenario chips, Free Chat, Custom Scenario, Repeat & Translate drill, coaching hints, inline corrections, Mistakes list, saved chat history. Mic: continuous listening until tapped stop, then auto-send after a 1.5s grace period |
| `vocab.js` | SM-2 SRS flashcards for two decks — **Phrases** (`phrases.json`, shuffled) and **Top 1000** (`top1000.json`, frequency order). Quick placement sweep (Top 1000), "Fill in" cloze mode (Top 1000's Type mode), flags, activity heatmap, export/import |
| `translate.js` | EN↔IT translation + verb conjugation |
| `worker.js` | Cloudflare Worker: Claude API proxy with server-side system prompts, plus KV-backed sync |
| `particles.js` | Background effect |

Data files:
- `phrases.json` — 377 phrases (italian, english, pronunciation, difficulty, tense)
- `top1000.json` — 1000 words (rank, word, english, example, example_en, cov, optional article/note, `cloze` = the exact form of the word used in `example`; missing for `nonno`/`collo`, which fall back to plain typing). If you edit an example, update its `cloze` too
- `scenarios.json` — 11 role-play scenarios

`localStorage` keys are all prefixed `parlo_v2_` (e.g. `_srs`, `_srs_words`, `_custom`, `_mistakes`, `_chat_history`, `_activity`, `_flags`). Chat responses are JSON from Claude: `{italian, english, correction, corrected, corrected_english}`.

## Security

### DOM XSS — the primary ongoing risk

`secops-daily` renders untrusted external content (RSS feed titles, descriptions, URLs from 20+ third-party sources) into the DOM. This is the highest XSS risk in the codebase. Always:
- Use `element.textContent` (not `innerHTML`) for any RSS-derived text
- Build article card elements via `createElement`/`appendChild`, never by concatenating HTML strings with feed data
- Sanitize or reject any feed data used as a URL before setting `href` attributes

The XSS fixes in commit `036b9b2` addressed exactly this pattern — don't regress it.

### Content Security Policy

`secops-daily/index.html` enforces a strict CSP:
```
default-src 'self'; script-src 'self'; style-src 'self';
connect-src https://rss-proxy.adamlarkin.workers.dev;
img-src 'none'; object-src 'none'; form-action 'none';
```

- No inline `style=` attributes, `onclick=` handlers, or `eval()` — use CSS classes and `addEventListener`
- If a new `fetch()` target is added to `script.js`, its origin must also be added to `connect-src`
- This has caused multiple bugs — check the CSP whenever something silently fails in `secops-daily`

### Cloudflare Worker defenses

**secops-daily** `worker.js` enforces five layers: geo-fence (US/CA/IT only), referer whitelist, HTTPS-only URLs, SSRF block (private IP ranges), and domain whitelist. When adding a new RSS feed:
1. Add its domain to `ALLOWED_DOMAINS` in `worker.js`
2. Add the feed URL to `NEWS_FEEDS` or `INTEL_FEEDS` in `script.js`
3. Deploy the worker change separately before or alongside the JS change

**parlo-v2** `worker.js`: origin/referer allowlist, geo-fence (US/CA/IT), passphrase (`X-Parlo-Auth`) with escalating IP lockout (KV `PARLO_SECURITY`, optional Resend alert email), rate limiting (`RATE_LIMITER`, 30 req/min), and request caps (`MAX_MESSAGES` 20, `MAX_MESSAGE_CHARS` 1000, `max_tokens` ≤ 2048). System prompts live server-side; the client only sends an `action` and messages. Model: `claude-haiku-4-5`.

### Secrets and keys

- The user's ElevenLabs key (`parlo_v2_el_key`) and the Parlo passphrase (`parlo_v2_auth`) are stored in `localStorage`. Don't log these, include them in error messages, or expose them in any observable way.
- Worker secrets — `CLAUDE_API_KEY`, `PARLO_PASSPHRASE`, `RESEND_API_KEY`, `ALERT_EMAIL` — are Cloudflare environment secrets. Never hardcode them in `worker.js`.
- Parlo renders AI-generated and stored text: use `textContent` / `createElement`, not `innerHTML`, for anything that isn't a static string.

## Cache-Busting

JS and CSS files use `?v=X` version strings in `<script>` and `<link>` tags. When modifying a JS or CSS file in `secops-daily/` or `parlo-v2/`, bump the version string in the corresponding HTML file. Parlo's JSON decks are versioned too — bump the `?v=` in `DECKS` in `vocab.js` when editing `phrases.json` or `top1000.json`.


## External Dependencies

- **Claude API** — via `parlo-v2/worker.js` proxy (actions: chat, hint, scenario, repeat, translate, conjugate; plus syncPull/syncPush/ping, which don't call Claude)
- **ElevenLabs API** — client-side Italian TTS in `parlo-v2/app.js`, falls back to Web Speech API
- **Web Speech API** — Italian pronunciation fallback + speech recognition (dictation) in `parlo-v2/chat.js`
- No npm packages, no bundler, no transpilation
