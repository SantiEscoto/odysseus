// static/js/tts-lang.js — Read-aloud language (Appearance), separate from UI i18n
import { getLocale, onLocaleChange, applySelectOptions } from './i18n.js';

export const TTS_LANG_STORAGE_KEY = 'odysseus-tts-lang';
export const TTS_LANG_PREF_KEY = 'tts_lang';

/** @typedef {'ui'|'en-US'|'es-MX'|'auto'} TtsLangMode */
export const TTS_LANG_MODES = ['ui', 'en-US', 'es-MX', 'auto'];
export const DEFAULT_TTS_LANG_MODE = 'ui';

/** @type {TtsLangMode} */
let currentMode = DEFAULT_TTS_LANG_MODE;
const listeners = new Set();

const UI_LOCALE_TO_BCP47 = { en: 'en-US', es: 'es-MX' };

/**
 * Lightweight Spanish vs English hint for browser TTS (not full NLP).
 * @param {string} text
 * @returns {'en-US'|'es-MX'}
 */
export function detectSpeechLangFromText(text) {
    const sample = (text || '').slice(0, 4000);
    if (!sample.trim()) return 'en-US';

    const esMarks = (sample.match(/[ñáéíóúü¿¡]/gi) || []).length;
    const esWords = (sample.match(
        /\b(el|la|los|las|que|de|en|un|una|es|por|para|con|no|se|su|al|lo|como|más|pero|sus|le|ya|o|este|esta|esto|estos|estas|hay|también|muy|qué|cómo|cuando|donde|porque|usted|ustedes|gracias|hola|buenos|buenas)\b/gi,
    ) || []).length;

    if (esMarks >= 2 || esWords >= 4) return 'es-MX';
    return 'en-US';
}

/** @param {string} raw */
function normalizeMode(raw) {
    if (raw === 'ui' || raw === 'auto') return raw;
    if (raw === 'en' || raw === 'en-US') return 'en-US';
    if (raw === 'es' || raw === 'es-MX') return 'es-MX';
    return DEFAULT_TTS_LANG_MODE;
}

export function getTtsLangMode() {
    return currentMode;
}

/**
 * BCP 47 tag for SpeechSynthesisUtterance.lang (and voice filtering).
 * @param {string} [messageText] Plain or HTML-ish message body
 */
export function resolveSpeechLang(messageText) {
    if (currentMode === 'en-US' || currentMode === 'es-MX') return currentMode;
    if (currentMode === 'auto') {
        const plain = messageText || '';
        return detectSpeechLangFromText(plain);
    }
    const ui = getLocale();
    return UI_LOCALE_TO_BCP47[ui] || 'en-US';
}

export function onTtsLangChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

async function persistTtsLang(mode) {
    try {
        await fetch(`/api/prefs/${TTS_LANG_PREF_KEY}`, {
            method: 'PUT',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ value: mode }),
        });
    } catch (_) {
        /* localStorage fallback */
    }
}

function syncTtsLangSelector() {
    const sel = document.getElementById('tts-lang-select');
    if (!sel) return;
    if (sel.value !== currentMode) sel.value = currentMode;
}

/**
 * @param {TtsLangMode} mode
 */
export async function setTtsLangMode(mode) {
    const next = normalizeMode(mode);
    if (next === currentMode) {
        syncTtsLangSelector();
        return;
    }
    currentMode = next;
    try { localStorage.setItem(TTS_LANG_STORAGE_KEY, currentMode); } catch (_) {}
    syncTtsLangSelector();
    listeners.forEach((fn) => {
        try { fn(currentMode); } catch (_) {}
    });
    await persistTtsLang(currentMode);
}

export async function initTtsLang() {
    try {
        const saved = localStorage.getItem(TTS_LANG_STORAGE_KEY);
        if (saved) currentMode = normalizeMode(saved);
    } catch (_) {}

    try {
        const res = await fetch(`/api/prefs/${TTS_LANG_PREF_KEY}`, { credentials: 'same-origin' });
        if (res.ok) {
            const data = await res.json();
            if (data?.value) {
                currentMode = normalizeMode(data.value);
                try { localStorage.setItem(TTS_LANG_STORAGE_KEY, currentMode); } catch (_) {}
            }
        }
    } catch (_) {}

    const sel = document.getElementById('tts-lang-select');
    if (sel && sel.dataset.ttsLangBound !== '1') {
        sel.dataset.ttsLangBound = '1';
        syncTtsLangSelector();
        applySelectOptions(sel.closest('.settings-language-card') || document);
        sel.addEventListener('change', () => {
            void setTtsLangMode(sel.value);
        });
        onLocaleChange(() => {
            applySelectOptions(sel.closest('.settings-language-card') || document);
        });
    } else {
        syncTtsLangSelector();
    }
}

export default {
    initTtsLang,
    setTtsLangMode,
    getTtsLangMode,
    resolveSpeechLang,
    detectSpeechLangFromText,
    onTtsLangChange,
};

window.resolveSpeechLang = resolveSpeechLang;
