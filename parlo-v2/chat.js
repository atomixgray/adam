'use strict';

const CHAT_HISTORY_KEY = 'parlo_v2_chat_history';
const MAX_SAVED_CHATS  = 10;
const MISTAKES_KEY       = 'parlo_v2_mistakes';
const MAX_SAVED_MISTAKES = 50;

let chatScenarios = [];
let chatCurrentScenario = null;
let chatHistory = [];
let chatState = 'idle'; // 'idle' | 'listening' | 'processing' | 'reviewing'
let chatRecognition = null;
let chatRecognitionSupported = false;
let chatRecognitionTimeout = null;
let chatAutoSendTimer = null;
let chatInited = false;

const CHAT_MAX_LISTEN_MS = 60000; // safety cap — you stop the mic yourself
const CHAT_AUTOSEND_MS   = 1500;  // grace period to fix a bad transcript before it sends
const CHAT_HINT_LABEL    = '💡 Not sure what to say?';

// ── Repeat & Translate state ──────────────────────────────────────────────
let rtMode = false;
let rtCurrentPhrase = '';
let rtMicListening = false;
let rtEnMicListening = false;

const SCENARIO_EMOJI = {
    caffe: '☕', mercato: '🛒', direzioni: '🗺️', ristorante: '🍝',
    meeting: '👋', collega: '💼', medico: '🏥', hotel: '🏨',
    treno: '🚆', farmacia: '💊', banca: '🏦', sport: '⚽',
    opinioni: '🗣️', ipotesi: '💭', speranze: '🤞',
};

function initChat() {
    if (chatInited) return;
    chatInited = true;

    setupChatSpeech();

    fetch('scenarios.json')
        .then(r => r.json())
        .then(data => { chatScenarios = data; renderChips(); renderHistory(); renderMistakes(); })
        .catch(e => console.error('Failed to load scenarios', e));

    document.getElementById('chatEndBtn').addEventListener('click', chatEnd);
    document.getElementById('chatClearHistoryBtn').addEventListener('click', () => {
        localStorage.removeItem(CHAT_HISTORY_KEY);
        renderHistory();
    });
    document.getElementById('chatClearMistakesBtn').addEventListener('click', () => {
        localStorage.removeItem(MISTAKES_KEY);
        renderMistakes();
    });
    document.getElementById('chatRestartBtn').addEventListener('click', chatRestart);
    document.getElementById('chatContinueBtn').addEventListener('click', () => {
        chatSetState('idle');
        chatSetMicStatus('Tap to speak');
    });
    document.getElementById('chatMicBtn').addEventListener('click', chatOnMic);
    document.getElementById('chatSendBtn').addEventListener('click', chatOnSend);
    const chatInput = document.getElementById('chatInput');
    chatInput.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); chatOnSend(); }
    });
    // Touching the transcript means "let me fix it" — hold the auto-send
    ['focus', 'input', 'pointerdown'].forEach(ev =>
        chatInput.addEventListener(ev, () => {
            if (chatCancelAutoSend()) chatSetMicStatus('Edit, then send');
        }));
    document.getElementById('chatHintBtn').addEventListener('click', chatOnHint);

    // Custom scenario modal
    document.getElementById('customScenarioCancelBtn').addEventListener('click', closeCustomScenarioModal);
    document.getElementById('customScenarioOverlay').addEventListener('click', closeCustomScenarioModal);
    document.getElementById('customScenarioStartBtn').addEventListener('click', customScenarioStart);

    // RT controls
    document.getElementById('rtSendBtn').addEventListener('click', rtOnSend);
    document.getElementById('rtMicBtn').addEventListener('click', rtOnMic);
    document.getElementById('rtEnMicBtn').addEventListener('click', rtOnEnMic);
    document.getElementById('rtEnglishInput').addEventListener('keydown', e => {
        if (e.key === 'Enter') rtOnSend();
    });
    document.getElementById('rtItalianInput').addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); rtOnSend(); }
    });
}

// ── Scenario chips ────────────────────────────────────────────────────────

const FREE_CHAT = {
    id: 'free',
    title: 'Free Chat',
    level: null,
    opening: 'Ciao! Di che cosa vuoi parlare oggi?',
    ai_role: 'Italian friend',
    user_role: 'friend',
    context: null,
};

const REPEAT_TRANSLATE = {
    id: 'repeat',
    title: 'Repeat & Translate',
    level: 'A1',
    opening: null,
    ai_role: null,
    user_role: null,
    context: null,
};

// Builds a <span> with plain text — safe for AI-generated or stored strings
function textSpan(className, text) {
    const span = document.createElement('span');
    span.className = className;
    span.textContent = text ?? '';
    return span;
}

function renderChips() {
    const container = document.getElementById('chatChips');
    container.innerHTML = '';

    // Free chat chip
    const freeChip = document.createElement('button');
    freeChip.className = 'chat-chip chat-chip--free';
    freeChip.innerHTML = `<span class="chip-emoji">💬</span><span class="chip-title">Free Chat</span><span class="chip-level">any level</span>`;
    freeChip.addEventListener('click', () => chatStart(FREE_CHAT));
    container.appendChild(freeChip);

    // Repeat & Translate chip
    const rtChip = document.createElement('button');
    rtChip.className = 'chat-chip chat-chip--repeat';
    rtChip.innerHTML = `<span class="chip-emoji">🔁</span><span class="chip-title">Repeat & Translate</span><span class="chip-level">A1–A2 drill</span>`;
    rtChip.addEventListener('click', () => chatStart(REPEAT_TRANSLATE));
    container.appendChild(rtChip);

    // Custom scenario chip
    const customChip = document.createElement('button');
    customChip.className = 'chat-chip chat-chip--custom';
    customChip.innerHTML = `<span class="chip-emoji">✏️</span><span class="chip-title">Custom Scenario</span><span class="chip-level">describe it</span>`;
    customChip.addEventListener('click', openCustomScenarioModal);
    container.appendChild(customChip);

    chatScenarios.forEach(s => {
        const chip = document.createElement('button');
        chip.className = `chat-chip chat-chip--${s.level.toLowerCase()}`;
        const emoji = SCENARIO_EMOJI[s.id] || '💬';
        chip.append(textSpan('chip-emoji', emoji), textSpan('chip-title', s.title), textSpan('chip-level', s.level));
        chip.addEventListener('click', () => chatStart(s));
        container.appendChild(chip);
    });
}

// ── Custom scenario ──────────────────────────────────────────────────────

function openCustomScenarioModal() {
    document.getElementById('customScenarioInput').value = '';
    document.getElementById('customScenarioModal').classList.remove('hidden');
    setTimeout(() => document.getElementById('customScenarioInput').focus(), 50);
}

function closeCustomScenarioModal() {
    document.getElementById('customScenarioModal').classList.add('hidden');
}

async function customScenarioStart() {
    const desc = document.getElementById('customScenarioInput').value.trim();
    if (!desc) return;

    const startBtn = document.getElementById('customScenarioStartBtn');
    startBtn.disabled = true;
    startBtn.textContent = 'Building…';

    try {
        const data = await parlo.callClaude('scenario', [{ role: 'user', content: desc }]);
        const parsed = parlo.parseJSON(data.content?.[0]?.text || '{}');

        if (!parsed?.opening || !parsed?.context) {
            alert('Could not build that scenario — try rephrasing.');
            return;
        }

        const scenario = {
            id: 'custom-' + Date.now(),
            title: parsed.title || 'Custom Scenario',
            level: parsed.level || null,
            opening: parsed.opening,
            ai_role: parsed.ai_role || '',
            user_role: parsed.user_role || 'student',
            context: parsed.context,
        };

        closeCustomScenarioModal();
        chatStart(scenario);

    } catch (e) {
        alert('Could not connect — check your connection and try again.');
    }

    startBtn.disabled = false;
    startBtn.textContent = 'Start';
}

// ── Conversation history ──────────────────────────────────────────────────

function loadSavedChats() {
    try { return JSON.parse(localStorage.getItem(CHAT_HISTORY_KEY) || '[]'); } catch { return []; }
}

function saveChat(scenario, messages) {
    if (messages.filter(m => m.role === 'user').length === 0) return;
    const saved = loadSavedChats();
    saved.unshift({
        id: Date.now(),
        title: scenario.title || 'Free Chat',
        scenarioId: scenario.id,
        date: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
        messages,
    });
    localStorage.setItem(CHAT_HISTORY_KEY, JSON.stringify(saved.slice(0, MAX_SAVED_CHATS)));
}

function renderHistory() {
    const saved = loadSavedChats();
    const section = document.getElementById('chatHistorySection');
    const list    = document.getElementById('chatHistoryList');
    if (!saved.length) { section.classList.add('hidden'); return; }

    section.classList.remove('hidden');
    list.innerHTML = '';
    saved.forEach(chat => {
        const item = document.createElement('div');
        item.className = 'chat-history-item';
        const userTurns = chat.messages.filter(m => m.role === 'user').length;

        const main = document.createElement('button');
        main.className = 'chat-history-main';
        main.append(
            textSpan('history-title', chat.title),
            textSpan('history-meta', `${chat.date} · ${userTurns} turn${userTurns !== 1 ? 's' : ''}`),
        );
        main.addEventListener('click', () => chatViewHistory(chat));

        const del = document.createElement('button');
        del.className = 'chat-history-delete';
        del.textContent = '×';
        del.title = 'Delete';
        del.addEventListener('click', () => {
            const chats = loadSavedChats().filter(c => c.id !== chat.id);
            localStorage.setItem(CHAT_HISTORY_KEY, JSON.stringify(chats));
            renderHistory();
        });

        item.appendChild(main);
        item.appendChild(del);
        list.appendChild(item);
    });
}

function chatViewHistory(saved) {
    chatCurrentScenario = chatScenarios.find(s => s.id === saved.scenarioId) || { ...FREE_CHAT, title: saved.title };
    chatHistory = [...saved.messages];

    document.getElementById('chatTitle').textContent = saved.title;
    document.getElementById('chatWindow').innerHTML  = '';
    document.getElementById('chatRestartBtn').classList.remove('hidden');
    document.getElementById('chatScenarioView').classList.add('hidden');
    document.getElementById('chatConvView').classList.remove('hidden');

    saved.messages.forEach(m => {
        if (m.role === 'assistant') chatAppendAI(m.content, null, null);
        else chatAppendUser(m.content);
    });

    chatSetState('reviewing');
}

// ── Mistakes ──────────────────────────────────────────────────────────────

function loadMistakes() {
    try { return JSON.parse(localStorage.getItem(MISTAKES_KEY) || '[]'); } catch { return []; }
}

// italian = what you actually said; corrected = the fixed version (what's worth drilling)
function saveMistake(italian, correction, scenarioTitle, corrected = null, correctedEnglish = null) {
    if (!italian || !correction) return;
    const saved = loadMistakes();
    saved.unshift({
        id: Date.now(),
        italian,
        correction,
        corrected,
        correctedEnglish,
        scenario: scenarioTitle || 'Chat',
        date: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
    });
    localStorage.setItem(MISTAKES_KEY, JSON.stringify(saved.slice(0, MAX_SAVED_MISTAKES)));
    renderMistakes();
}

function renderMistakes() {
    const saved = loadMistakes();
    const section = document.getElementById('chatMistakesSection');
    const list    = document.getElementById('chatMistakesList');
    if (!saved.length) { section.classList.add('hidden'); return; }

    section.classList.remove('hidden');
    list.innerHTML = '';
    saved.forEach(m => {
        const item = document.createElement('div');
        item.className = 'mistake-item';

        const main = document.createElement('div');
        main.className = 'mistake-main';
        const itEl = document.createElement('div');
        itEl.className = 'mistake-italian';
        itEl.textContent = m.corrected || m.italian;
        main.appendChild(itEl);
        if (m.corrected) {
            const wrongEl = document.createElement('div');
            wrongEl.className = 'mistake-wrong';
            wrongEl.textContent = m.italian;
            main.appendChild(wrongEl);
        }
        const corrEl = document.createElement('div');
        corrEl.className = 'mistake-correction';
        corrEl.textContent = '💡 ' + m.correction;
        main.appendChild(corrEl);

        item.appendChild(main);

        // Only offer a card when we have the corrected sentence — never drill the mistake itself
        if (m.corrected) {
            const addBtn = document.createElement('button');
            addBtn.className = 'mistake-add-btn';
            addBtn.textContent = '+ Cards';
            addBtn.addEventListener('click', () => addMistakeToCards(m, addBtn));
            item.appendChild(addBtn);
        }

        const del = document.createElement('button');
        del.className = 'mistake-delete';
        del.textContent = '×';
        del.title = 'Delete';
        del.addEventListener('click', () => {
            const mistakes = loadMistakes().filter(x => x.id !== m.id);
            localStorage.setItem(MISTAKES_KEY, JSON.stringify(mistakes));
            renderMistakes();
        });

        item.appendChild(del);
        list.appendChild(item);
    });
}

function addMistakeToCards(mistake, btn) {
    let cards = [];
    try { cards = JSON.parse(localStorage.getItem('parlo_v2_custom') || '[]'); } catch {}

    if (!mistake.corrected) return;
    if (cards.some(c => c.italian === mistake.corrected)) {
        btn.textContent = 'Already in Cards';
        btn.disabled = true;
        return;
    }

    cards.push({ italian: mistake.corrected, english: mistake.correctedEnglish || mistake.correction, pronunciation: '' });
    localStorage.setItem('parlo_v2_custom', JSON.stringify(cards));
    btn.textContent = '✓ Added';
    btn.disabled = true;
}

// ── Conversation ──────────────────────────────────────────────────────────

function chatStart(scenario) {
    chatCurrentScenario = scenario;
    chatHistory = [];

    document.getElementById('chatTitle').textContent = scenario.title;
    document.getElementById('chatWindow').innerHTML  = '';

    document.getElementById('chatScenarioView').classList.add('hidden');
    document.getElementById('chatConvView').classList.remove('hidden');

    if (scenario.id === 'repeat') {
        rtMode = true;
        rtCurrentPhrase = '';
        document.getElementById('chatNormalInput').classList.add('hidden');
        document.getElementById('chatRTArea').classList.remove('hidden');
        if (!chatRecognitionSupported) {
            document.getElementById('rtMicBtn').classList.add('hidden');
            document.getElementById('rtEnMicBtn').classList.add('hidden');
        }
        rtStartRound(null, null, null);
        return;
    }

    chatAppendAI(scenario.opening, null, null);
    chatHistory.push({ role: 'assistant', content: scenario.opening });
    parlo.speakItalian(scenario.opening);
    chatSetState('idle');
}

function chatEnd() {
    parlo.stopSpeaking();
    chatCancelAutoSend();
    clearChatRecognitionTimeout();
    if (chatState === 'listening') {
        try { chatRecognition.stop(); } catch (e) {}
    }
    if (rtMicListening || rtEnMicListening) {
        rtMicListening = false;
        rtEnMicListening = false;
        try { chatRecognition.stop(); } catch (e) {}
    }
    if (chatState !== 'reviewing') saveChat(chatCurrentScenario, chatHistory);

    chatSetState('idle');
    chatHistory = [];
    chatCurrentScenario = null;

    // Reset RT mode
    rtMode = false;
    rtCurrentPhrase = '';
    rtMicListening = false;
    rtEnMicListening = false;
    document.getElementById('chatNormalInput').classList.remove('hidden');
    document.getElementById('chatRTArea').classList.add('hidden');
    document.getElementById('rtMicBtn').classList.remove('hidden');
    document.getElementById('rtEnMicBtn').classList.remove('hidden');

    document.getElementById('chatRestartBtn').classList.add('hidden');
    document.getElementById('chatContinueBtn').classList.add('hidden');
    document.getElementById('chatConvView').classList.add('hidden');
    document.getElementById('chatScenarioView').classList.remove('hidden');
    renderHistory();
    renderMistakes();
}

function chatRestart() {
    const scenario = chatCurrentScenario;
    chatEnd();
    if (scenario) chatStart(scenario);
}

// ── Turn submission ───────────────────────────────────────────────────────

// ── Request options ───────────────────────────────────────────────────────

const CHAT_VOCAB_LIMIT = 30;

// Top 1000 words currently being learned (introduced but not yet mastered),
// most recently introduced first — Marco works these into the conversation.
async function chatLearningWords() {
    try {
        const srs = JSON.parse(localStorage.getItem(WORDS_SRS_KEY)) || {};
        const words = await fetchDeck('words');
        return Object.keys(srs)
            .map(Number)
            .filter(i => words[i] && srs[i].nextReview && srs[i].interval < 21)
            .sort((a, b) => b - a)
            .slice(0, CHAT_VOCAB_LIMIT)
            .map(i => words[i].bare);
    } catch {
        return [];
    }
}

async function chatRequestOptions() {
    const options = {};
    if (chatCurrentScenario.context) {
        options.scenario = {
            context:   chatCurrentScenario.context,
            ai_role:   chatCurrentScenario.ai_role,
            user_role: chatCurrentScenario.user_role,
        };
    }
    const vocab = await chatLearningWords();
    if (vocab.length) options.vocab = vocab;
    return options;
}

// The worker rejects requests with more than 20 messages, so long chats would start
// failing after ~10 turns. Send Marco's opening line (it sets the scene) plus the
// most recent turns, starting on a user message so roles still alternate.
const CHAT_MAX_SENT = 18;

function chatWindowedHistory() {
    if (chatHistory.length <= CHAT_MAX_SENT) return chatHistory;
    const opening = chatHistory[0];
    const tail = chatHistory.slice(-(CHAT_MAX_SENT - 1));
    while (tail.length && tail[0].role !== 'user') tail.shift();
    return opening.role === 'assistant' ? [opening, ...tail] : tail;
}

function chatOnSend() {
    chatCancelAutoSend();
    const text = document.getElementById('chatInput').value.trim();
    if (!text || chatState !== 'idle') return;
    parlo.stopSpeaking();
    document.getElementById('chatInput').value = '';
    chatSubmit(text);
}

async function chatSubmit(text) {
    chatSetState('processing');
    const userEl = chatAppendUser(text);
    chatHistory.push({ role: 'user', content: text });

    const thinking = chatAppendThinking();

    try {
        const options = await chatRequestOptions();
        const data = await parlo.callClaude('chat', chatWindowedHistory(), options);

        thinking.remove();

        const raw    = data.content?.[0]?.text || '';
        const parsed = parlo.parseJSON(raw);
        const italian          = parsed ? (parsed.italian || '') : (raw || 'Scusa, qualcosa è andato storto.');
        const english          = parsed?.english           || '';
        const correction       = parsed?.correction        || null;
        const corrected        = parsed?.corrected         || null;
        const correctedEnglish = parsed?.corrected_english || null;

        chatHistory.push({ role: 'assistant', content: italian });
        if (correction) {
            saveMistake(text, correction, chatCurrentScenario?.title, corrected, correctedEnglish);
            chatAttachCorrection(userEl, corrected, correction);
        }
        chatAppendAI(italian, english, null);
        parlo.speakItalian(italian);

    } catch (e) {
        thinking.remove();
        chatAppendError('Could not connect — check your connection and try again.');
    }

    chatSetState('idle');
}

// ── Coaching hints ────────────────────────────────────────────────────────

async function chatOnHint() {
    if (chatState !== 'idle' || !chatHistory.length) return;

    const btn = document.getElementById('chatHintBtn');
    btn.disabled = true;
    btn.textContent = 'Thinking…';

    const thinking = chatAppendThinking();

    try {
        const options = await chatRequestOptions();
        const data = await parlo.callClaude('hint', chatWindowedHistory(), options);
        thinking.remove();

        const parsed = parlo.parseJSON(data.content?.[0]?.text || '{}');
        const suggestions = Array.isArray(parsed?.suggestions) ? parsed.suggestions.filter(s => s?.italian) : [];

        if (suggestions.length) chatAppendCoach(suggestions);
        else chatAppendError('Could not come up with suggestions — try again.');

    } catch (e) {
        thinking.remove();
        chatAppendError('Could not connect — check your connection and try again.');
    }

    btn.disabled = false;
    btn.textContent = CHAT_HINT_LABEL;
}

function chatAppendCoach(suggestions) {
    const el = document.createElement('div');
    el.className = 'chat-msg chat-msg--coach';

    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble coach-bubble';

    const label = document.createElement('div');
    label.className = 'coach-label';
    label.textContent = '💡 Coach';
    bubble.appendChild(label);

    suggestions.forEach(s => {
        const row = document.createElement('button');
        row.className = 'coach-suggestion';

        const itEl = document.createElement('div');
        itEl.className = 'coach-suggestion-italian';
        itEl.textContent = s.italian;

        const enEl = document.createElement('div');
        enEl.className = 'coach-suggestion-english';
        enEl.textContent = s.english || '';

        row.appendChild(itEl);
        row.appendChild(enEl);
        row.addEventListener('click', () => {
            const input = document.getElementById('chatInput');
            input.value = s.italian;
            input.focus();
        });

        bubble.appendChild(row);
    });

    el.appendChild(bubble);
    document.getElementById('chatWindow').appendChild(el);
    chatScrollBottom();
}

// ── Repeat & Translate ────────────────────────────────────────────────────

async function rtStartRound(original, userItalian, userEnglish, userEl = null) {
    chatSetState('processing');
    const thinking = chatAppendThinking();

    try {
        const data = await parlo.callRepeat(original, userItalian, userEnglish);
        thinking.remove();

        const parsed = parlo.parseJSON(data.content?.[0]?.text || '');
        const feedback   = parsed?.feedback    || null;
        const feedbackEn = parsed?.feedback_en || null;
        const phrase     = parsed ? (parsed.phrase || '') : 'Scusa, qualcosa è andato storto.';
        const correction = parsed?.correction  || null;
        const originalEn = parsed?.original_english || null;

        // In this drill the "corrected" version is simply the phrase they were asked to repeat
        if (correction && userItalian) {
            saveMistake(userItalian, correction, 'Repeat & Translate', original || null, originalEn);
            if (userEl) chatAttachCorrection(userEl, original || null, correction);
        }

        // Show Marco's feedback, wait for it to finish before showing the phrase
        if (feedback) {
            chatAppendAI(feedback, feedbackEn, null, true);
            await parlo.speakItalian(feedback);
            // Small gap so back-to-back ElevenLabs calls don't trip its burst/rate limit
            await new Promise(resolve => setTimeout(resolve, 600));
        }

        // Show and speak the phrase to repeat
        if (phrase) {
            rtCurrentPhrase = phrase;
            rtAppendPhrase(phrase);
            await parlo.speakItalian(phrase);
        }

        document.getElementById('rtItalianInput').value = '';
        document.getElementById('rtEnglishInput').value = '';
        document.getElementById('rtItalianInput').focus();

    } catch (e) {
        thinking.remove();
        chatAppendError('Could not connect — check your connection and try again.');
    }

    chatSetState('idle');
}

function rtOnSend() {
    if (chatState !== 'idle') return;
    const italian = document.getElementById('rtItalianInput').value.trim();
    const english = document.getElementById('rtEnglishInput').value.trim();
    if (!italian && !english) return;

    const prevPhrase = rtCurrentPhrase;
    const userEl = rtAppendUserAnswer(italian || '(skipped)', english || '(skipped)');
    document.getElementById('rtItalianInput').value = '';
    document.getElementById('rtEnglishInput').value = '';
    rtStartRound(prevPhrase, italian || null, english || null, userEl);
}

function rtOnMic() {
    if (!chatRecognitionSupported || rtEnMicListening) return;
    if (rtMicListening) {
        rtMicListening = false;
        try { chatRecognition.stop(); } catch (e) {}
        updateRTMicBtn(false);
    } else if (chatState === 'idle') {
        document.getElementById('rtItalianInput').value = '';
        try {
            parlo.stopSpeaking();
            chatRecognition.lang = 'it-IT';
            chatRecognition.continuous = false;
            chatRecognition.start();
            rtMicListening = true;
            updateRTMicBtn(true);
        } catch (e) {}
    }
}

function rtOnEnMic() {
    if (!chatRecognitionSupported || rtMicListening) return;
    if (rtEnMicListening) {
        rtEnMicListening = false;
        try { chatRecognition.stop(); } catch (e) {}
        updateRTEnMicBtn(false);
    } else if (chatState === 'idle') {
        document.getElementById('rtEnglishInput').value = '';
        try {
            parlo.stopSpeaking();
            chatRecognition.lang = 'en-US';
            chatRecognition.continuous = false;
            chatRecognition.start();
            rtEnMicListening = true;
            updateRTEnMicBtn(true);
        } catch (e) {}
    }
}

function updateRTMicBtn(active) {
    const btn = document.getElementById('rtMicBtn');
    if (btn) btn.classList.toggle('rt-mic-btn--active', active);
}

function updateRTEnMicBtn(active) {
    const btn = document.getElementById('rtEnMicBtn');
    if (btn) btn.classList.toggle('rt-mic-btn--active', active);
}

function rtAppendPhrase(phrase) {
    const el     = document.createElement('div');
    el.className = 'chat-msg chat-msg--ai';

    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble rt-phrase-bubble';

    const label = document.createElement('div');
    label.className = 'rt-phrase-label';
    label.textContent = 'Repeat this:';

    const row = document.createElement('div');
    row.className = 'chat-italian-row';

    const text = document.createElement('div');
    text.className = 'chat-italian rt-phrase-text';
    text.textContent = phrase;

    const replayBtn = document.createElement('button');
    replayBtn.className = 'chat-replay-btn';
    replayBtn.title = 'Replay';
    replayBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>';
    replayBtn.addEventListener('click', () => parlo.speakItalian(phrase));

    row.appendChild(text);
    row.appendChild(replayBtn);
    bubble.appendChild(label);
    bubble.appendChild(row);
    el.appendChild(bubble);

    document.getElementById('chatWindow').appendChild(el);
    chatScrollBottom();
}

function rtAppendUserAnswer(italian, english) {
    const el     = document.createElement('div');
    el.className = 'chat-msg chat-msg--user';

    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble';

    const itLine = document.createElement('div');
    itLine.className = 'rt-answer-italian';
    itLine.textContent = italian;

    const enLine = document.createElement('div');
    enLine.className = 'rt-answer-english';
    enLine.textContent = `"${english}"`;

    bubble.appendChild(itLine);
    bubble.appendChild(enLine);
    el.appendChild(bubble);

    document.getElementById('chatWindow').appendChild(el);
    chatScrollBottom();
    return el;
}

// ── DOM helpers ───────────────────────────────────────────────────────────

function chatAppendAI(italian, english, correction, autoShowEnglish = false) {
    const el     = document.createElement('div');
    el.className = 'chat-msg chat-msg--ai';

    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble';

    const italianRow = document.createElement('div');
    italianRow.className = 'chat-italian-row';

    const italianEl = document.createElement('div');
    italianEl.className = 'chat-italian';
    italianEl.textContent = italian;

    const replayBtn = document.createElement('button');
    replayBtn.className = 'chat-replay-btn';
    replayBtn.title = 'Replay';
    replayBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>';
    replayBtn.addEventListener('click', () => parlo.speakItalian(italian));

    italianRow.appendChild(italianEl);
    italianRow.appendChild(replayBtn);
    bubble.appendChild(italianRow);

    if (english) {
        if (autoShowEnglish) {
            const engEl = document.createElement('div');
            engEl.className = 'chat-translation';
            engEl.style.display = 'block';
            engEl.textContent = english;
            bubble.appendChild(engEl);
        } else {
            const revealBtn = document.createElement('button');
            revealBtn.className = 'chat-reveal-btn';
            revealBtn.textContent = 'show translation';

            const engEl = document.createElement('div');
            engEl.className = 'chat-translation';
            engEl.style.display = 'none';
            engEl.textContent = english;

            revealBtn.addEventListener('click', () => {
                const visible = engEl.style.display !== 'none';
                engEl.style.display = visible ? 'none' : 'block';
                revealBtn.textContent = visible ? 'show translation' : 'hide';
            });

            bubble.appendChild(revealBtn);
            bubble.appendChild(engEl);
        }
    }

    el.appendChild(bubble);

    if (correction) {
        const corrEl = document.createElement('div');
        corrEl.className = 'chat-correction-note';
        corrEl.textContent = '💡 ' + correction;
        el.appendChild(corrEl);
    }

    document.getElementById('chatWindow').appendChild(el);
    chatScrollBottom();
    return el;
}

const CHAT_REPLAY_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>';

// Shows "Better: <fixed sentence>" + Marco's note right under the message you sent
function chatAttachCorrection(userEl, corrected, note) {
    if (!userEl) return;
    const box = document.createElement('div');
    box.className = 'chat-fix';

    if (corrected) {
        const better = document.createElement('div');
        better.className = 'chat-fix__better';
        const textEl = document.createElement('span');
        textEl.className = 'chat-fix__better-text';
        textEl.append(textSpan('chat-fix__label', 'Better'), document.createTextNode(corrected));
        const replayBtn = document.createElement('button');
        replayBtn.className = 'chat-replay-btn';
        replayBtn.title = 'Hear it';
        replayBtn.innerHTML = CHAT_REPLAY_SVG;
        replayBtn.addEventListener('click', () => { parlo.stopSpeaking(); parlo.speakItalian(corrected); });
        better.append(textEl, replayBtn);
        box.appendChild(better);
    }
    if (note) {
        const noteEl = document.createElement('div');
        noteEl.className = 'chat-fix__note';
        noteEl.textContent = '💡 ' + note;
        box.appendChild(noteEl);
    }
    userEl.appendChild(box);
    chatScrollBottom();
}

function chatAppendUser(text) {
    const el     = document.createElement('div');
    el.className = 'chat-msg chat-msg--user';
    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble';
    bubble.textContent = text;
    el.appendChild(bubble);
    document.getElementById('chatWindow').appendChild(el);
    chatScrollBottom();
    return el;
}

function chatAppendThinking() {
    const el     = document.createElement('div');
    el.className = 'chat-msg chat-msg--ai';
    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble chat-bubble--thinking';
    bubble.innerHTML = '<span></span><span></span><span></span>';
    el.appendChild(bubble);
    document.getElementById('chatWindow').appendChild(el);
    chatScrollBottom();
    return el;
}

function chatAppendError(msg) {
    const el     = document.createElement('div');
    el.className = 'chat-error';
    el.textContent = msg;
    document.getElementById('chatWindow').appendChild(el);
    chatScrollBottom();
}

function chatScrollBottom() {
    const w = document.getElementById('chatWindow');
    w.scrollTop = w.scrollHeight;
}

// ── Speech recognition ────────────────────────────────────────────────────
//
// Chat mic flow: tap → talk as long as you like (pauses are fine) → tap stop →
// the transcript sends itself after a short grace period. Touch the textbox
// during that window to fix the transcript instead.

// Builds the transcript from recognition results. Some Android Chrome builds
// repeat earlier text cumulatively in continuous mode, so collapse those repeats.
function chatTranscript(results) {
    const parts = [];
    for (const r of results) {
        const t = r[0].transcript.trim();
        if (!t) continue;
        const prev = parts[parts.length - 1];
        if (prev && t.startsWith(prev)) parts[parts.length - 1] = t;
        else parts.push(t);
    }
    return parts.join(' ');
}

function setupChatSpeech() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { chatRecognitionSupported = false; return; }

    chatRecognitionSupported = true;
    chatRecognition = new SR();
    chatRecognition.lang = 'it-IT';
    chatRecognition.continuous = false;
    chatRecognition.interimResults = true;

    chatRecognition.onresult = e => {
        const t = chatTranscript(e.results);
        if (rtEnMicListening) {
            document.getElementById('rtEnglishInput').value = t;
        } else if (rtMicListening) {
            document.getElementById('rtItalianInput').value = t;
        } else {
            document.getElementById('chatInput').value = t;
        }
    };

    chatRecognition.onend = () => {
        clearChatRecognitionTimeout();
        if (rtEnMicListening) {
            rtEnMicListening = false;
            updateRTEnMicBtn(false);
            return;
        }
        if (rtMicListening) {
            rtMicListening = false;
            updateRTMicBtn(false);
            return;
        }
        if (chatState !== 'listening') return;
        const text = document.getElementById('chatInput').value.trim();
        chatSetState('idle');
        if (text) chatScheduleAutoSend();
        else chatSetMicStatus('Nothing heard — tap to try again');
    };

    chatRecognition.onerror = e => {
        clearChatRecognitionTimeout();
        if (rtEnMicListening) {
            rtEnMicListening = false;
            updateRTEnMicBtn(false);
            return;
        }
        if (rtMicListening) {
            rtMicListening = false;
            updateRTMicBtn(false);
            return;
        }
        if (chatState !== 'listening') return;
        // 'no-speech' / 'aborted' still fire onend, which handles any partial transcript
        if (e.error !== 'aborted' && e.error !== 'no-speech') {
            chatSetState('idle');
            chatSetMicStatus(`Mic error: ${e.error} — tap to try again`);
        }
    };
}

function chatOnMic() {
    if (!chatRecognitionSupported) return;
    if (chatState === 'listening') {
        clearChatRecognitionTimeout();
        chatSetMicStatus('Got it…');
        try { chatRecognition.stop(); } catch (e) {}
    } else if (chatState === 'idle') {
        chatCancelAutoSend();
        parlo.stopSpeaking(); // don't let the mic hear Marco
        document.getElementById('chatInput').value = '';
        try {
            chatRecognition.lang = 'it-IT';
            chatRecognition.continuous = true;
            chatRecognition.start();
            chatSetState('listening');
            chatRecognitionTimeout = setTimeout(() => {
                if (chatState !== 'listening') return;
                try { chatRecognition.stop(); } catch (e) {}
            }, CHAT_MAX_LISTEN_MS);
        } catch (e) {
            chatSetState('idle');
            chatSetMicStatus('Could not start mic — try again');
        }
    }
}

function chatScheduleAutoSend() {
    chatCancelAutoSend();
    chatSetMicStatus('Sending… tap the text to edit');
    chatAutoSendTimer = setTimeout(() => {
        chatAutoSendTimer = null;
        chatOnSend();
    }, CHAT_AUTOSEND_MS);
}

// Returns true if a pending auto-send was actually cancelled
function chatCancelAutoSend() {
    if (!chatAutoSendTimer) return false;
    clearTimeout(chatAutoSendTimer);
    chatAutoSendTimer = null;
    return true;
}

function clearChatRecognitionTimeout() {
    if (chatRecognitionTimeout) { clearTimeout(chatRecognitionTimeout); chatRecognitionTimeout = null; }
}

// ── UI state ──────────────────────────────────────────────────────────────

const CHAT_MIC_SVG  = `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg>`;
const CHAT_STOP_SVG = `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" stroke="none"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>`;

function chatSetState(newState) {
    chatState = newState;
    const mic   = document.getElementById('chatMicBtn');
    const send  = document.getElementById('chatSendBtn');
    const input = document.getElementById('chatInput');
    const hint  = document.getElementById('chatHintBtn');

    // RT button states
    const rtSend  = document.getElementById('rtSendBtn');
    const rtMic   = document.getElementById('rtMicBtn');
    const rtEnMic = document.getElementById('rtEnMicBtn');
    const rtIt    = document.getElementById('rtItalianInput');
    const rtEn    = document.getElementById('rtEnglishInput');
    const processing = newState === 'processing';
    if (rtSend)  rtSend.disabled  = processing;
    if (rtMic   && chatRecognitionSupported) rtMic.disabled   = processing;
    if (rtEnMic && chatRecognitionSupported) rtEnMic.disabled = processing;
    if (rtIt)   rtIt.disabled   = processing;
    if (rtEn)   rtEn.disabled   = processing;

    const continueBtn = document.getElementById('chatContinueBtn');
    if (newState === 'reviewing') {
        mic.disabled   = true;
        send.disabled  = true;
        input.disabled = true;
        hint.disabled  = true;
        mic.classList.remove('mic-btn-hero--active', 'mic-btn-hero--processing');
        continueBtn.classList.remove('hidden');
        chatSetMicStatus('Reviewing past conversation');
        return;
    }
    continueBtn.classList.add('hidden');

    if (newState === 'idle') {
        mic.innerHTML = CHAT_MIC_SVG;
        mic.classList.remove('mic-btn-hero--active', 'mic-btn-hero--processing');
        mic.disabled   = !chatRecognitionSupported;
        send.disabled  = false;
        input.disabled = false;
        hint.disabled  = false;
        chatSetMicStatus(chatRecognitionSupported ? 'Tap to speak' : 'Type below');
    } else if (newState === 'listening') {
        mic.innerHTML = CHAT_STOP_SVG;
        mic.classList.add('mic-btn-hero--active');
        mic.classList.remove('mic-btn-hero--processing');
        mic.disabled   = false;
        send.disabled  = true;
        input.disabled = false;
        hint.disabled  = true;
        chatSetMicStatus('Listening… tap ■ when you\'re done');
    } else {
        mic.innerHTML = CHAT_MIC_SVG;
        mic.classList.remove('mic-btn-hero--active');
        mic.classList.add('mic-btn-hero--processing');
        mic.disabled   = true;
        send.disabled  = true;
        input.disabled = true;
        hint.disabled  = true;
        chatSetMicStatus('…');
    }
}

function chatSetMicStatus(text) {
    const el = document.getElementById('chatMicStatus');
    el.textContent = text;
    el.classList.toggle('mic-status-hero--live', chatState === 'listening');
}
