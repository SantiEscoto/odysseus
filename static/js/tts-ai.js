// static/js/tts-ai.js
// AI Text-to-Speech Module — supports server TTS and browser Web Speech API

import Storage from './storage.js';
import uiModule from './ui.js';
import { t } from './i18n.js';
import { resolveSpeechLang } from './tts-lang.js';
import { resolveBrowserVoice, waitForBrowserVoices } from './browser-tts-voice.js';

/**
 * Turn chat "voice mode" (auto-read each assistant reply) on or off.
 * Syncs overflow menu button + persisted toggle state.
 */
export function setChatVoiceMode(enabled, { persist = true, notify = false, toastKey = '' } = {}) {
    const on = !!enabled;
    const mgr = window.aiTTSManager;
    if (mgr) {
        mgr.autoPlay = on;
        if (!on) mgr.stop();
    }
    const overflowBtn = document.getElementById('overflow-tts-btn');
    if (overflowBtn) {
        overflowBtn.classList.toggle('active', on);
        if (on && mgr && !mgr.available) {
            overflowBtn.classList.remove('active');
            if (mgr) mgr.autoPlay = false;
        }
    }
    if (persist) {
        const s = Storage.loadToggleState();
        s.ttsMode = on && mgr && mgr.available;
        Storage.saveToggleState(s);
    }
    if (notify) {
        const msg = toastKey ? t(toastKey) : (on ? t('tts.toast.voiceModeOn') : t('tts.toast.voiceModeOff'));
        if (msg) uiModule.showToast(msg);
    }
    try {
        document.dispatchEvent(new CustomEvent('overflow-state-change'));
    } catch (_) {}
}

class AITTSManager {
    constructor() {
        this.currentAudio = null;
        this.isPlaying = false;
        this.available = false;
        this.useBrowserTTS = false;
        this.browserVoice = '';
        this.playbackSpeed = 1;
        this._provider = 'disabled';
        this.autoPlay = false;
        this.cache = new Map(); // Client-side audio cache

        // Queue for sequential auto-play
        this._queue = [];       // Array of { text, button, resetFn }
        this._processing = false;

        // Streaming sentence-by-sentence TTS state
        this._streamSentencesSent = 0;  // chars of plain text already queued
        this._streamActive = false;
        this._streamButton = null;
        this._streamResetFn = null;
        this._streamDebounceTimer = null;

        // In-flight manual listen playback (browser TTS promise + active button)
        this._browserPlayDone = null;
        this._currentPlayback = null;

        // Chrome loads speechSynthesis voices after first voiceschanged
        if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
            waitForBrowserVoices(1200).catch(() => {});
        }

        // Check if TTS service is available
        this.checkAvailability();
    }

    async checkAvailability() {
        try {
            // Check user setting first — if TTS is disabled in settings, don't show buttons
            try {
                const settingsRes = await fetch('/api/auth/settings', { credentials: 'same-origin' });
                const settings = await settingsRes.json();
                if (settings.tts_enabled === false) {
                    this.available = false;
                    this._provider = 'disabled';
                    if (this.autoPlay) {
                        setChatVoiceMode(false, { notify: true, toastKey: 'tts.toast.autoDisabledSettings' });
                    }
                    return;
                }
            } catch {}

            const response = await fetch('/api/tts/stats');
            const stats = await response.json();
            this.available = stats.available && stats.ready;
            this.playbackSpeed = stats.speed || 1;
            this._provider = stats.provider || 'disabled';

            if (stats.provider === 'browser') {
                this.useBrowserTTS = true;
                this.browserVoice = stats.voice || '';
                this.available = 'speechSynthesis' in window;
                if (!this.available) {
                    console.warn('TTS: browser mode selected but speechSynthesis not supported');
                }
            } else if (this.available) {
                this.useBrowserTTS = false;
            } else {
                console.warn('TTS: not available');
            }

            if (!this.available && this.autoPlay) {
                setChatVoiceMode(false, { notify: true, toastKey: 'tts.toast.autoDisabledUnavailable' });
            }
        } catch (error) {
            console.error('Failed to check TTS availability:', error);
            this.available = false;
            if (this.autoPlay) {
                setChatVoiceMode(false, { notify: true, toastKey: 'tts.toast.autoDisabledUnavailable' });
            }
        }
    }

    extractPlainText(content) {
        // Strip <think>/<thinking> blocks (model reasoning)
        let cleaned = content.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '');

        // Create a temporary div to parse HTML/markdown
        const temp = document.createElement('div');
        temp.innerHTML = cleaned;

        // Remove code blocks
        temp.querySelectorAll('pre, code').forEach(el => el.remove());

        // Get text content
        let text = temp.textContent || temp.innerText || '';

        // Clean up markdown syntax
        text = text
            .replace(/#{1,6}\s/g, '') // Remove headers
            .replace(/\*\*(.+?)\*\*/g, '$1') // Remove bold
            .replace(/\*(.+?)\*/g, '$1') // Remove italic
            .replace(/\[(.+?)\]\(.+?\)/g, '$1') // Remove links
            .replace(/`(.+?)`/g, '$1') // Remove inline code
            .replace(/\n{3,}/g, '\n\n') // Normalize line breaks
            .trim();

        return text;
    }

    getCacheKey(text) {
        // Simple hash function for cache key
        let hash = 0;
        for (let i = 0; i < text.length; i++) {
            const char = text.charCodeAt(i);
            hash = ((hash << 5) - hash) + char;
            hash = hash & hash;
        }
        return hash.toString(36);
    }

    /** True if we can read a message aloud (configured TTS or browser speech). */
    canUseBrowserOnly() {
        return typeof window !== 'undefined' && 'speechSynthesis' in window;
    }

    async synthesize(text, onProgress = null) {
        if (!this.available) {
            if (this.canUseBrowserOnly()) {
                return '__browser_tts__';
            }
            throw new Error('AI TTS service not available');
        }

        const plainText = this.extractPlainText(text);

        if (!plainText) {
            throw new Error('No text to synthesize');
        }

        // Browser TTS doesn't use synthesize — handled directly in play()
        if (this.useBrowserTTS) {
            return '__browser_tts__';
        }

        const cacheKey = this.getCacheKey(plainText);

        // Check cache first
        if (this.cache.has(cacheKey)) {
            return this.cache.get(cacheKey);
        }

        try {
            if (onProgress) onProgress('synthesizing');

            const response = await fetch('/api/tts/synthesize', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    text: plainText,
                    format: 'audio'
                })
            });

            if (!response.ok) {
                const error = await response.json();
                throw new Error(error.detail?.message || 'Synthesis failed');
            }

            const audioBlob = await response.blob();
            const audioUrl = URL.createObjectURL(audioBlob);

            // Cache the result
            this.cache.set(cacheKey, audioUrl);

            if (onProgress) onProgress('complete');

            return audioUrl;

        } catch (error) {
            if (onProgress) onProgress('error');
            throw error;
        }
    }

    async _findBrowserVoice(speechLang) {
        return resolveBrowserVoice(speechLang, this.browserVoice || '');
    }

    async play(text) {
        // Stop current audio if playing
        this.stop();

        const plainText = this.extractPlainText(text);
        if (!plainText) return;

        if (this.useBrowserTTS) {
            return this._playBrowser(plainText);
        }

        try {
            const audioUrl = await this.synthesize(text);

            this.currentAudio = new Audio(audioUrl);
            await this.currentAudio.play();
            this.isPlaying = true;
            // Note: onended should be set by the caller (addAITTSButton)
            // to reset button state when audio finishes

        } catch (error) {
            console.error('Failed to play audio:', error);
            throw error;
        }
    }

    _playBrowser(plainText) {
        return new Promise((resolve, reject) => {
            let settled = false;
            const finish = () => {
                if (settled) return;
                settled = true;
                this._browserPlayDone = null;
                this.isPlaying = false;
                resolve();
            };
            this._browserPlayDone = finish;

            const speechLang = resolveSpeechLang(plainText);
            const utterance = new SpeechSynthesisUtterance(plainText);
            utterance.lang = speechLang;
            utterance.rate = this.playbackSpeed;

            utterance.onend = () => finish();
            utterance.onerror = (e) => {
                if (settled) return;
                settled = true;
                this._browserPlayDone = null;
                this.isPlaying = false;
                const err = e?.error || '';
                if (err === 'interrupted' || err === 'canceled') {
                    resolve();
                    return;
                }
                reject(new Error('Browser TTS error: ' + err));
            };

            this._findBrowserVoice(speechLang)
                .then((voice) => {
                    if (settled) return;
                    if (voice) utterance.voice = voice;
                    window.speechSynthesis.speak(utterance);
                    this.isPlaying = true;
                })
                .catch((err) => {
                    if (!settled) reject(err);
                });
        });
    }

    stop() {
        // Cancel streaming TTS
        this._streamActive = false;
        if (this._streamDebounceTimer) {
            clearTimeout(this._streamDebounceTimer);
            this._streamDebounceTimer = null;
        }
        this._streamSentencesSent = 0;

        // Clear the entire queue and reset all queued buttons
        for (const item of this._queue) {
            if (item.resetFn) item.resetFn();
            else if (item.button) resetListenButtonUi(item.button);
        }
        this._queue = [];
        this._processing = false;

        const active = this._currentPlayback;
        if (active) {
            if (active.resetFn) active.resetFn();
            else if (active.button) resetListenButtonUi(active.button);
            this._currentPlayback = null;
        }

        if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
            window.speechSynthesis.cancel();
        }
        if (this._browserPlayDone) {
            this._browserPlayDone();
            this._browserPlayDone = null;
        }

        if (this.currentAudio) {
            const audio = this.currentAudio;
            this.currentAudio = null;
            audio.pause();
            audio.currentTime = 0;
        }
        this.isPlaying = false;
    }

    /**
     * Enqueue a message for auto-play. Plays sequentially — each message
     * finishes before the next starts. Stopping any message clears the queue.
     */
    enqueue(text, button, resetFn) {
        this._queue.push({ text, button, resetFn });
        if (!this._processing) {
            this._processQueue();
        }
    }

    async _processQueue() {
        if (this._processing) return;
        this._processing = true;

        const wasAutoPlay = this.autoPlay;

        while (this._queue.length > 0) {
            const item = this._queue[0];
            try {
                await this._playQueueItem(item);
            } catch (err) {
                console.error('TTS queue item error:', err);
                if (wasAutoPlay) {
                    setChatVoiceMode(false, { notify: true, toastKey: 'tts.toast.autoDisabledError' });
                    break;
                }
            }
            if (this._queue.length > 0 && this._queue[0] === item) {
                this._queue.shift();
            }
            if (!this._processing) return;
        }

        this._processing = false;
    }

    async _playQueueItem(item) {
        const { text, button, resetFn } = item;
        const ICON_LOADING = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="9" stroke-dasharray="42" stroke-dashoffset="12" stroke-linecap="round"><animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="0.8s" repeatCount="indefinite"/></circle></svg>';

        const plainText = this.extractPlainText(text);
        const browserOnly = !this.available && this.canUseBrowserOnly();
        const idle = () => {
            if (resetFn) resetFn();
            else resetListenButtonUi(button);
        };

        this._currentPlayback = item;

        button.innerHTML = ICON_LOADING;
        button.classList.add('loading');
        button.style.removeProperty('color');
        button.title = t('chat.action.listen');

        try {
            if (!this._processing) return;

            if (browserOnly) {
                button.innerHTML = _ICON_STOP;
                button.classList.remove('loading');
                button.classList.add('playing');
                button.style.removeProperty('color');
                button.title = t('chat.stop');
                await this._playBrowser(plainText);
                return;
            }

            const audioUrl = await this.synthesize(text);

            if (!this._processing) return;

            button.innerHTML = _ICON_STOP;
            button.classList.remove('loading');
            button.classList.add('playing');
            button.style.removeProperty('color');
            button.title = t('chat.stop');

            if (this.useBrowserTTS) {
                await this._playBrowser(plainText);
            } else {
                if (this.currentAudio) {
                    this.currentAudio.pause();
                    this.currentAudio = null;
                }

                await new Promise((resolve, reject) => {
                    const audio = new Audio(audioUrl);
                    if (this._provider === 'local' && this.playbackSpeed !== 1) {
                        audio.playbackRate = this.playbackSpeed;
                    }
                    this.currentAudio = audio;
                    audio.onended = () => {
                        this.isPlaying = false;
                        if (this.currentAudio === audio) this.currentAudio = null;
                        resolve();
                    };
                    audio.onerror = () => {
                        this.isPlaying = false;
                        if (this.currentAudio === audio) this.currentAudio = null;
                        reject(new Error('Audio playback error'));
                    };
                    audio.onpause = () => {
                        if (this.currentAudio !== audio) resolve();
                    };
                    audio.play().then(() => {
                        this.isPlaying = true;
                    }).catch(reject);
                });
            }
        } finally {
            if (this._currentPlayback === item) this._currentPlayback = null;
            idle();
        }
    }

    // ── Streaming TTS (sentence-by-sentence) ──

    streamingStart() {
        this._streamSentencesSent = 0;
        this._streamActive = true;
        this._streamButton = null;
        this._streamResetFn = null;
    }

    streamingUpdate(accumulatedText) {
        if (!this._streamActive || !this.available || !this.autoPlay) return;
        if (this._streamDebounceTimer) return;
        this._streamDebounceTimer = setTimeout(() => {
            this._streamDebounceTimer = null;
            this._processStreamingSentences(accumulatedText);
        }, 150);
    }

    _processStreamingSentences(accumulatedText) {
        if (!this._streamActive) return;

        var text = accumulatedText
            .replace(/```[\s\S]*?```/g, '')
            .replace(/```[\s\S]*$/g, '');

        var plainText = this.extractPlainText(text);
        if (!plainText || plainText.length <= this._streamSentencesSent) return;

        var newRegion = plainText.substring(this._streamSentencesSent);

        var sentences = [];
        var current = '';
        for (var i = 0; i < newRegion.length; i++) {
            current += newRegion[i];
            var ch = newRegion[i];
            var next = newRegion[i + 1];
            if ((ch === '.' || ch === '!' || ch === '?') && next && /\s/.test(next)) {
                var lastWord = current.trim().split(/\s/).pop() || '';
                if (/^\d+\.$/.test(lastWord)) continue;
                if (/^[A-Z][a-z]?\.$/.test(lastWord)) continue;
                sentences.push(current.trim());
                current = '';
            }
        }

        if (sentences.length === 0) return;

        var advancedChars = 0;
        for (var j = 0; j < sentences.length; j++) {
            var sentence = sentences[j];
            if (sentence.length < 15) {
                advancedChars += sentence.length + 1;
                continue;
            }
            var btn = this._streamButton || this._createPlaceholderButton();
            var resetFn = this._streamResetFn || function() {};
            this.enqueue(sentence, btn, resetFn);
            advancedChars += sentence.length + 1;
        }

        this._streamSentencesSent += advancedChars;
    }

    _createPlaceholderButton() {
        var btn = document.createElement('button');
        btn.style.display = 'none';
        btn.className = 'ai-tts-button streaming-placeholder';
        return btn;
    }

    streamingAttachButton(button, resetFn) {
        this._streamButton = button;
        this._streamResetFn = resetFn;
        for (var i = 0; i < this._queue.length; i++) {
            if (this._queue[i].button && this._queue[i].button.classList.contains('streaming-placeholder')) {
                this._queue[i].button = button;
                this._queue[i].resetFn = resetFn;
            }
        }
    }

    streamingEnd(finalText) {
        if (!this._streamActive) return;
        this._streamActive = false;
        if (this._streamDebounceTimer) {
            clearTimeout(this._streamDebounceTimer);
            this._streamDebounceTimer = null;
        }

        var text = finalText
            .replace(/```[\s\S]*?```/g, '')
            .replace(/```[\s\S]*$/g, '');

        var plainText = this.extractPlainText(text);
        if (!plainText) return;

        var remaining = plainText.substring(this._streamSentencesSent).trim();
        if (remaining.length >= 15) {
            var btn = this._streamButton || this._createPlaceholderButton();
            var resetFn = this._streamResetFn || function() {};
            this.enqueue(remaining, btn, resetFn);
        }
        this._streamSentencesSent = 0;
    }

    clearCache() {
        for (const url of this.cache.values()) {
            URL.revokeObjectURL(url);
        }
        this.cache.clear();
    }
}

// Create global AI TTS manager instance
window.aiTTSManager = new AITTSManager();

export function canListenAloud() {
    const mgr = window.aiTTSManager;
    if (!mgr) return typeof window !== 'undefined' && 'speechSynthesis' in window;
    return mgr.canUseBrowserOnly() || (mgr.available && mgr._provider !== 'disabled');
}

export function speechTextFromMessage(messageElement, textOverride) {
    if (textOverride) return textOverride;
    if (!messageElement) return '';
    return messageElement.dataset.raw
        || messageElement.querySelector('.body')?.textContent
        || '';
}

const _ICON_PLAY = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="none"><polygon points="6 3 20 12 6 21 6 3"/></svg>';
const _ICON_STOP = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="none"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>';

/** Restore listen button to idle (gray) state — clears loading inline styles too. */
export function resetListenButtonUi(button) {
    if (!button) return;
    button.innerHTML = _ICON_PLAY;
    button.classList.remove('playing', 'loading');
    button.style.removeProperty('color');
    button.title = t('chat.action.listen');
}

/**
 * Pin a listen (speaker) button on the message footer — always first in .msg-actions.
 * @param {HTMLElement} messageElement
 * @param {string} [textOverride]
 * @param {HTMLElement} [actionsEl] Footer actions node (pass when footer is not yet on messageElement)
 */
export function attachListenButton(messageElement, textOverride, actionsEl) {
    if (!canListenAloud()) return;
    if (!messageElement) return;
    if (messageElement.querySelector('.ai-tts-button, [data-action="listen"]')) return;

    const actions = actionsEl || messageElement.querySelector('.msg-actions');
    if (!actions) return;

    const speechText = speechTextFromMessage(messageElement, textOverride);
    if (!speechText.trim()) return;

    const playButton = document.createElement('button');
    playButton.className = 'ai-tts-button msg-action-btn';
    playButton.type = 'button';
    playButton.dataset.action = 'listen';
    playButton.title = t('chat.action.listen');
    playButton.setAttribute('aria-label', t('chat.action.listen'));
    playButton.innerHTML = _ICON_PLAY;

    const resetButton = () => resetListenButtonUi(playButton);

    playButton.addEventListener('click', async (e) => {
        e.stopPropagation();
        const mgr = window.aiTTSManager;
        if (!mgr) return;

        const isActive = mgr.isPlaying || mgr._processing
            || playButton.classList.contains('playing')
            || playButton.classList.contains('loading');
        if (isActive) {
            mgr.stop();
            return;
        }

        const fresh = speechTextFromMessage(messageElement, textOverride);
        mgr.enqueue(fresh, playButton, resetButton);
    });

    actions.insertBefore(playButton, actions.firstChild);
}

/** @deprecated use attachListenButton */
export function addAITTSButton(messageElement, text) {
    attachListenButton(messageElement, text);
}

/**
 * Ensure every assistant bubble in the chat log has a listen control.
 * Call after loading session history (old messages predate createMsgFooter hooks).
 */
export function refreshListenButtonsInChat(root) {
    const scope = root || document.getElementById('chat-history');
    if (!scope || !canListenAloud()) return 0;

    let added = 0;
    const bubbles = scope.querySelectorAll('.msg-ai');
    bubbles.forEach((el) => {
        const body = el.querySelector('.body');
        if (!body) return;

        const had = el.querySelector('.ai-tts-button, [data-action="listen"]');
        attachListenButton(el);
        if (!had && el.querySelector('.ai-tts-button, [data-action="listen"]')) added += 1;
    });
    return added;
}

window.refreshListenButtonsInChat = refreshListenButtonsInChat;

// Stop audio when navigating away
window.addEventListener('beforeunload', () => {
    if (window.aiTTSManager) {
        window.aiTTSManager.stop();
    }
});

export { AITTSManager };

window.setChatVoiceMode = setChatVoiceMode;

const ttsModule = {
    AITTSManager, addAITTSButton, attachListenButton, canListenAloud,
    setChatVoiceMode, refreshListenButtonsInChat, resetListenButtonUi,
};
export default ttsModule;
