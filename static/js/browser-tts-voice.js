// static/js/browser-tts-voice.js — Pick high-quality system voices for Web Speech API

/** Preferred voice names (substring match), best first — macOS / common browsers */
const PREFERRED_BY_LANG = {
    'en': [
        'samantha', 'aaron', 'nicky', 'allison', 'ava', 'zoe',
        'alex', 'victoria', 'karen', 'daniel', 'moira', 'tessa', 'serena',
        'google us english', 'microsoft aria', 'microsoft guy',
    ],
    'es': [
        'paulina', 'monica', 'mónica', 'jorge', 'luciana', 'diego', 'esperanza',
        'google español', 'google espanol', 'microsoft sabina', 'microsoft pablo',
    ],
};

const LOW_QUALITY_HINTS = [
    'compact', 'cellos', 'super-compact', 'supercompact',
    'bad news', 'bahh', 'bells', 'boing', 'bubbles', 'deranged',
    'good news', 'jester', 'organ', 'superstar', 'trinoids', 'whisper', 'zarvox',
    'fred', 'ralph', 'junior', 'agnes', 'kathy', 'bruce', 'princess',
];

/**
 * @param {SpeechSynthesisVoice} voice
 * @param {string} speechLang BCP-47 e.g. en-US
 */
function scoreVoice(voice, speechLang) {
    const name = (voice.name || '').toLowerCase();
    const vlang = (voice.lang || '').toLowerCase();
    const target = (speechLang || 'en-US').toLowerCase();
    const prefix = target.split('-')[0];

    if (!vlang.startsWith(prefix)) return -1000;

    let score = 0;

    if (vlang === target) score += 40;
    else if (vlang.startsWith(prefix)) score += 15;

    if (voice.localService) score += 55;

    const prefs = PREFERRED_BY_LANG[prefix] || PREFERRED_BY_LANG.en;
    for (let i = 0; i < prefs.length; i++) {
        if (name.includes(prefs[i])) {
            score += 120 - i * 4;
            break;
        }
    }

    for (const bad of LOW_QUALITY_HINTS) {
        if (name.includes(bad)) score -= 80;
    }

    // Slightly prefer default flag when scores tie
    if (voice.default) score += 5;

    return score;
}

/**
 * @param {SpeechSynthesisVoice[]} voices
 * @param {string} speechLang
 * @param {string} [explicitName] User setting from tts_voice
 * @returns {SpeechSynthesisVoice|null}
 */
export function pickBestBrowserVoice(voices, speechLang, explicitName = '') {
    if (!voices?.length) return null;

    const explicit = (explicitName || '').trim();
    if (explicit) {
        const target = explicit.toLowerCase();
        return voices.find(v => v.name.toLowerCase() === target)
            || voices.find(v => v.name.toLowerCase().includes(target))
            || null;
    }

    const lang = speechLang || 'en-US';
    let best = null;
    let bestScore = -Infinity;

    for (const voice of voices) {
        const s = scoreVoice(voice, lang);
        if (s > bestScore) {
            bestScore = s;
            best = voice;
        }
    }

    return bestScore > -500 ? best : null;
}

/**
 * Chrome loads voices asynchronously; wait briefly before picking.
 * @returns {Promise<SpeechSynthesisVoice[]>}
 */
export function waitForBrowserVoices(timeoutMs = 800) {
    return new Promise((resolve) => {
        if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
            resolve([]);
            return;
        }
        const synth = window.speechSynthesis;
        const existing = synth.getVoices();
        if (existing.length) {
            resolve(existing);
            return;
        }

        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            synth.removeEventListener('voiceschanged', onChange);
            clearTimeout(timer);
            resolve(synth.getVoices());
        };
        const onChange = () => {
            if (synth.getVoices().length) finish();
        };
        synth.addEventListener('voiceschanged', onChange);
        const timer = setTimeout(finish, timeoutMs);
        synth.getVoices();
    });
}

/**
 * @param {string} speechLang
 * @param {string} [explicitName]
 * @returns {Promise<SpeechSynthesisVoice|null>}
 */
export async function resolveBrowserVoice(speechLang, explicitName = '') {
    const voices = await waitForBrowserVoices();
    return pickBestBrowserVoice(voices, speechLang, explicitName);
}

export default { pickBestBrowserVoice, waitForBrowserVoices, resolveBrowserVoice };
