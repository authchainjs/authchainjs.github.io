/**
 * @file chat/emoji-picker.mjs
 * @description Searchable emoji picker, skin-tone selector, and composer insertion helpers.
 * @license The MIT License (MIT) - [https://github.com/authchainjs/authchainjs.github.io/blob/master/LICENSE]
 * @copyright Copyright (c) 2026 Lauro Moraes - [https://github.com/subversivo58]
 */

import {
    getActiveLocalStorage,
    setDynamicCssRule,
    setToast,
    state,
    syncComposerActionButtons
} from './state.mjs';

const RECENT_EMOJIS_KEY = 'authchain_recent_emojis_v1';
const SKIN_TONE_MODS = ['\u{1F3FB}', '\u{1F3FC}', '\u{1F3FD}', '\u{1F3FE}', '\u{1F3FF}'];
const SKIN_TONES_KEY = 'authchain_skin_tones_v2';

export const EMOJI_CATEGORIES = [
    { id: 'recent', icon: '🕒', label: 'Recents', items: [] },
    { id: 'smileys', icon: '😀', label: 'Smileys & gestures', items: [] },
    { id: 'nature', icon: '🐻', label: 'Animals & nature', items: [] },
    { id: 'food', icon: '🍔', label: 'Food & drink', items: [] },
    { id: 'activities', icon: '⚽', label: 'Activities & events', items: [] },
    { id: 'travel', icon: '🚗', label: 'Travel & places', items: [] },
    { id: 'objects', icon: '💡', label: 'Objects & work', items: [] },
    { id: 'symbols', icon: '❤️', label: 'Hearts & symbols', items: [] },
    { id: 'flags', icon: '🇧🇷', label: 'Flags', items: [] }
];

/**
 * Remove Unicode variation selector-16 characters from an emoji string.
 * @param {string} str - Emoji or text to normalize.
 * @returns {string} The string without variation selector-16 characters.
 */
const stripVS = (str) => str.replace(/\uFE0F/g, '');
const SKIN_VARIANT_OF = new Map();
const SKIN_VARIANTS_BY_BASE = new Map();

/**
 * Build lookup maps connecting supported skin-tone variants to their base emoji templates.
 * @returns {void}
 */
function buildSkinToneIndex() {
    for (const cat of EMOJI_CATEGORIES) {
        if (cat.id === 'recent') continue;
        for (const [ch] of cat.items) {
            const chars = [...ch];
            const modCount = chars.filter(c => SKIN_TONE_MODS.includes(c)).length;
            if (modCount === 0) continue;
            const key = stripVS(chars.filter(c => !SKIN_TONE_MODS.includes(c)).join(''));
            if (!key) continue;
            let k = 0;
            const template = chars.map(c => (SKIN_TONE_MODS.includes(c) ? `{${k++}}` : c)).join('');
            SKIN_VARIANT_OF.set(ch, key);
            if (!SKIN_VARIANTS_BY_BASE.has(key)) {
                SKIN_VARIANTS_BY_BASE.set(key, { template, slots: modCount });
            }
        }
    }
}

const PAIR_PEOPLE = {
    '👬': ['👨', '👨', '\u200D🤝\u200D'],
    '👭': ['👩', '👩', '\u200D🤝\u200D'],
    '👫': ['👩', '👨', '\u200D🤝\u200D'],
    '💑': ['🧑', '🧑', '\u200D❤\u200D'],
    '💏': ['🧑', '🧑', '\u200D❤\u200D💋\u200D']
};

/**
 * Create skin-tone template metadata for a supported two-person emoji.
 * @param {string} key - Base pair emoji.
 * @returns {{template: string, slots: number, sameTemplate: string}|null} Pair metadata, or null when the emoji is not a configured pair.
 */
function pairInfo(key) {
    const p = PAIR_PEOPLE[key];
    if (!p) return null;
    return {
        template: `${p[0]}{0}${p[2]}${p[1]}{1}`,
        slots: 2,
        sameTemplate: `${key}{0}`
    };
}

/**
 * Resolve a skin-tone index to its Unicode modifier.
 * @param {number} t - Skin-tone index from 0 through 4.
 * @returns {string} The corresponding modifier, or an empty string for an invalid index.
 */
function toneChar(t) {
    return Number.isInteger(t) && t >= 0 && t <= 4 ? SKIN_TONE_MODS[t] : '';
}

/**
 * Replace skin-tone placeholders in an emoji template with the selected modifiers.
 * @param {string} tpl - Emoji template containing numbered placeholders.
 * @param {number[]} tones - Skin-tone indexes for the template slots.
 * @returns {string} The completed emoji string.
 */
function fillTemplate(tpl, tones) {
    return tpl.replace(/\{(\d)\}/g, (_, k) => toneChar(tones[Number(k)] ?? -1));
}

/**
 * Build the emoji represented by skin-tone metadata and the selected modifiers.
 * @param {{template: string, slots: number, sameTemplate?: string}} info - Emoji template metadata.
 * @param {number[]} tones - Skin-tone indexes for each slot.
 * @returns {string} The resulting emoji sequence.
 */
function valueFor(info, tones) {
    if (info.sameTemplate && tones.length === 2 && tones[0] !== -1 && tones[0] === tones[1]) {
        return fillTemplate(info.sameTemplate, [tones[0]]);
    }
    return fillTemplate(info.template, tones);
}

let emojiDataReady = null;
let SUPPORTED_EMOJI = new Set();

/**
 * Load the emoji dataset once, populate category entries, and build skin-tone indexes.
 * @returns {Promise<void>} A promise fulfilled when the emoji data is ready.
 * @throws {Error} Re-throws an error if the emoji dataset cannot be loaded.
 */
export function ensureEmojiData() {
    if (!emojiDataReady) {
        emojiDataReady = import('../emojis-data.mjs').then((mod) => {
            for (const cat of EMOJI_CATEGORIES) {
                if (cat.id === 'recent') continue;
                cat.items = mod.EMOJI_ITEMS[cat.id] || [];
            }
            SUPPORTED_EMOJI = new Set();
            for (const cat of EMOJI_CATEGORIES) {
                for (const [ch] of cat.items) SUPPORTED_EMOJI.add(ch);
            }
            buildSkinToneIndex();
        }).catch((err) => {
            emojiDataReady = null;
            throw err;
        });
    }
    return emojiDataReady;
}

/**
 * Read the user's saved skin-tone selections from the active storage backend.
 * @returns {number[]} Saved skin-tone indexes, or an empty array when unavailable.
 */
function loadSkinTones() {
    try {
        const ls = getActiveLocalStorage();
        const raw = ls ? JSON.parse(ls.getItem(SKIN_TONES_KEY) || '[]') : [];
        return Array.isArray(raw) ? raw : [];
    } catch (_) {
        return [];
    }
}

/**
 * Persist the selected skin-tone indexes in the active storage backend.
 * @param {number[]} tones - Skin-tone indexes to save.
 * @returns {void}
 */
function saveSkinTones(tones) {
    try {
        const ls = getActiveLocalStorage();
        if (ls) ls.setItem(SKIN_TONES_KEY, JSON.stringify(tones));
    } catch (_) {}
}

/**
 * Extract the base emoji character immediately preceding a template slot.
 * @param {string} tpl - Emoji template containing numbered placeholders.
 * @param {number} k - Slot index to inspect.
 * @returns {string} The base character associated with the slot.
 */
function slotBase(tpl, k) {
    const idx = tpl.indexOf(`{${k}}`);
    const before = tpl.slice(0, idx).replace(/\{\d\}/g, '');
    return before.split('\u200D').pop();
}

/**
 * Apply the user's saved skin tones to an emoji when the resulting variant is supported.
 * @param {string} ch - Base emoji character or sequence.
 * @returns {string} The personalized supported variant, or the original emoji.
 */
function displayEmoji(ch) {
    const key = stripVS(ch);
    const info = SKIN_VARIANTS_BY_BASE.has(key) ? (pairInfo(key) || SKIN_VARIANTS_BY_BASE.get(key)) : null;
    if (!info) return ch;
    const saved = loadSkinTones();
    const tones = Array.from({ length: info.slots }, (_, k) => (Number.isInteger(saved[k]) ? saved[k] : -1));
    if (tones.some(t => t === -1)) return ch;
    const v = valueFor(info, tones);
    return SUPPORTED_EMOJI.has(v) ? v : ch;
}

/**
 * Remove the skin-tone picker overlay and its selection bar from the document.
 * @returns {void}
 */
export function closeSkinTonePopup() {
    const o = document.getElementById('waSkinOverlay');
    if (o) o.remove();
    const b = document.getElementById('waSkinBar');
    if (b) b.remove();
}

/**
 * Open and position the skin-tone selector for an emoji next to its trigger element.
 * @param {string} baseCh - Base emoji whose skin-tone variants are being edited.
 * @param {HTMLElement} anchorEl - Element used to position the selector.
 * @returns {void}
 */
function openSkinTonePopup(baseCh, anchorEl) {
    const key = stripVS(baseCh);
    const info = SKIN_VARIANTS_BY_BASE.has(key) ? (pairInfo(key) || SKIN_VARIANTS_BY_BASE.get(key)) : null;
    if (!info) return;
    closeSkinTonePopup();

    const tones = Array.from({ length: info.slots }, () => -1);

    const overlay = document.createElement('div');
    overlay.id = 'waSkinOverlay';
    overlay.className = 'wa-skin-overlay';
    overlay.addEventListener('click', closeSkinTonePopup);

    const bar = document.createElement('div');
    bar.id = 'waSkinBar';
    bar.className = 'wa-skin-bar';
    bar.addEventListener('click', (e) => e.stopPropagation());

    const rows = [];
    for (let k = 0; k < info.slots; k++) {
        const row = document.createElement('div');
        row.className = 'wa-skin-row';
        bar.appendChild(row);
        rows.push(row);
    }

    const sep = document.createElement('div');
    sep.className = 'wa-skin-sep';
    bar.appendChild(sep);

    const bottom = document.createElement('div');
    bottom.className = 'wa-skin-bottom';
    const padBtn = document.createElement('button');
    padBtn.type = 'button';
    padBtn.className = 'wa-skin-main';
    const montBtn = document.createElement('button');
    montBtn.type = 'button';
    montBtn.className = 'wa-skin-main';
    bottom.appendChild(padBtn);
    bottom.appendChild(montBtn);
    bar.appendChild(bottom);

    /**
     * Save the current skin-tone choices and insert the selected emoji into the composer.
     * @param {string} value - Emoji sequence to insert.
     * @returns {void}
     */
    const commit = (value) => {
        saveSkinTones(tones.slice());
        closeSkinTonePopup();
        insertEmojiIntoComposer(value);
        renderEmojiPopup();
    };

    let currentMontValue = '';
    padBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const defaultValue = info.sameTemplate ? baseCh : fillTemplate(info.template, tones.map(() => -1));
        commit(defaultValue);
    });
    montBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!montBtn.disabled && currentMontValue) {
            commit(currentMontValue);
        }
    });

    /**
     * Render the available skin-tone choices and update the selector's preview buttons.
     * @returns {void}
     */
    const render = () => {
        rows.forEach((row, k) => {
            row.textContent = '';
            const base = slotBase(info.template, k);
            for (let t = 0; t < 5; t++) {
                const b = document.createElement('button');
                b.type = 'button';
                b.className = 'wa-skin-tone' + (tones[k] === t ? ' selected' : '');
                b.textContent = base + SKIN_TONE_MODS[t];
                b.setAttribute('aria-label', `Tone ${t + 1}`);
                b.addEventListener('click', (e) => {
                    e.stopPropagation();
                    tones[k] = t;
                    render();
                });
                row.appendChild(b);
            }
        });

        const complete = tones.every(t => t !== -1) && SUPPORTED_EMOJI.has(valueFor(info, tones));
        const defaultValue = info.sameTemplate ? baseCh : fillTemplate(info.template, tones.map(() => -1));
        padBtn.textContent = defaultValue;

        montBtn.textContent = '';
        if (complete) {
            const value = valueFor(info, tones);
            currentMontValue = value;
            montBtn.textContent = value;
        } else {
            currentMontValue = '';
            for (let k = 0; k < info.slots; k++) {
                const span = document.createElement('span');
                span.textContent = slotBase(info.template, k) + toneChar(tones[k]);
                if (tones[k] === -1) span.className = 'wa-skin-ghost';
                montBtn.appendChild(span);
            }
        }
        montBtn.disabled = !complete;
    };

    document.body.appendChild(overlay);
    document.body.appendChild(bar);
    render();

    const rect = anchorEl.getBoundingClientRect();
    const w = bar.offsetWidth;
    const h = bar.offsetHeight;
    const left = Math.max(8, Math.min(window.innerWidth - w - 8, rect.left + rect.width / 2 - w / 2));
    let top = rect.top - h - 8;
    if (top < 8) top = rect.bottom + 8;
    setDynamicCssRule('skin-bar-pos', `#waSkinBar { left: ${left}px; top: ${top}px; }`);
}

/**
 * Load the recently used emoji list, falling back to the default suggestions.
 * @returns {string[]} Recently used emoji characters.
 */
function loadRecentEmojis() {
    try {
        const ls = getActiveLocalStorage();
        const raw = ls ? ls.getItem(RECENT_EMOJIS_KEY) : null;
        const arr = raw ? JSON.parse(raw) : null;
        if (Array.isArray(arr) && arr.length) return arr.slice(0, 24);
    } catch (_) {}
    return ['😀', '😂', '❤️', '👍', '🙏', '🔥', '😍', '🎉', '😊', '😎', '✅', '🚀'];
}

/**
 * Move an emoji to the beginning of the recent-use list and persist the capped list.
 * @param {string} ch - Emoji character or sequence to record.
 * @returns {void}
 */
function recordRecentEmoji(ch) {
    const list = loadRecentEmojis().filter(item => item !== ch);
    list.unshift(ch);
    try {
        const ls = getActiveLocalStorage();
        if (ls) ls.setItem(RECENT_EMOJIS_KEY, JSON.stringify(list.slice(0, 24)));
    } catch (_) {}
}

/**
 * Render the emoji category tabs and the current category or search results.
 * @returns {void}
 */
export function renderEmojiPopup() {
    const tabsEl = document.getElementById('emojiCategoryTabs');
    const bodyEl = document.getElementById('emojiGridContainer');
    const query = (document.getElementById('emojiSearchInput').value || '').trim();

    tabsEl.textContent = '';
    EMOJI_CATEGORIES.forEach(cat => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `wa-emoji-tab ${state.activeEmojiCat === cat.id && !query ? 'active' : ''}`;
        btn.textContent = cat.icon;
        btn.title = cat.label;
        btn.setAttribute('aria-label', cat.label);
        btn.addEventListener('click', (e) => {
            if (e) e.stopPropagation();
            document.getElementById('emojiSearchInput').value = '';
            state.activeEmojiCat = cat.id;
            renderEmojiPopup();
        });
        tabsEl.appendChild(btn);
    });

    bodyEl.textContent = '';

    /**
     * Append a titled emoji grid to the picker when the supplied list is not empty.
     * @param {string} titleText - Heading displayed above the grid.
     * @param {string[]} emojiChars - Emoji characters to render.
     * @returns {void}
     */
    const appendSection = (titleText, emojiChars) => {
        if (!emojiChars.length) return;
        const title = document.createElement('div');
        title.className = 'wa-emoji-cat-title';
        title.textContent = titleText;
        bodyEl.appendChild(title);

        const grid = document.createElement('div');
        grid.className = 'wa-emoji-grid';
        emojiChars.forEach(ch => {
            const shown = displayEmoji(ch);
            const cell = document.createElement('button');
            cell.type = 'button';
            cell.className = 'wa-emoji-cell';
            cell.textContent = shown;
            cell.setAttribute('aria-label', shown);
            let pressTimer = null;
            let longPressed = false;
            if (SKIN_VARIANTS_BY_BASE.has(stripVS(ch))) {
                cell.addEventListener('pointerdown', () => {
                    longPressed = false;
                    clearTimeout(pressTimer);
                    pressTimer = setTimeout(() => {
                        pressTimer = null;
                        longPressed = true;
                        openSkinTonePopup(ch, cell);
                    }, 500);
                });
                ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => {
                    cell.addEventListener(ev, () => { clearTimeout(pressTimer); pressTimer = null; });
                });
            }
            cell.addEventListener('click', (e) => {
                if (longPressed) {
                    longPressed = false;
                    if (e) e.preventDefault();
                    return;
                }
                insertEmojiIntoComposer(shown);
            });
            grid.appendChild(cell);
        });
        bodyEl.appendChild(grid);
    };

    if (query) {
        const matches = [];
        for (const cat of EMOJI_CATEGORIES) {
            if (cat.id === 'recent') continue;
            for (const [ch, keywords] of cat.items) {
                if (keywords.includes(query) || ch === query) {
                    if (!SKIN_VARIANT_OF.has(ch)) matches.push(ch);
                }
            }
        }
        if (matches.length) {
            appendSection('Search results', matches);
        } else {
            const none = document.createElement('div');
            none.className = 'wa-emoji-empty';
            none.textContent = 'No emoji found.';
            bodyEl.appendChild(none);
        }
        return;
    }

    if (state.activeEmojiCat === 'recent') {
        appendSection('Recently used', loadRecentEmojis());
        return;
    }

    const selectedCat = EMOJI_CATEGORIES.find(c => c.id === state.activeEmojiCat) || EMOJI_CATEGORIES[1];
    appendSection(selectedCat.label, selectedCat.items.map(item => item[0]).filter(ch => !SKIN_VARIANT_OF.has(ch)));
}

/**
 * Show or hide the emoji picker and refresh its content when it is opened.
 * @param {boolean} open - Whether the picker should be visible.
 * @returns {void}
 */
export function setEmojiPopupOpen(open) {
    const popup = document.getElementById('emojiPickerPopup');
    const btn = document.getElementById('btnEmojiPicker');
    popup.classList.toggle('hidden', !open);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.classList.toggle('active', open);
    if (open) {
        renderEmojiPopup();
        ensureEmojiData()
            .then(() => renderEmojiPopup())
            .catch(() => setToast('Could not load emojis. Try again.'));
    }
}

/**
 * Adjust the message composer height to fit its content within the configured limit.
 * @returns {void}
 */
export function autoSizeComposer() {
    const textarea = document.getElementById('msgInput');
    setDynamicCssRule('composer-height', '#msgInput { height: auto; }');
    const nextHeight = Math.min(textarea.scrollHeight, 116);
    setDynamicCssRule('composer-height', `#msgInput { height: ${nextHeight}px; }`);
}

/**
 * Insert an emoji at the current composer selection and update related UI state.
 * @param {string} emoji - Emoji character or sequence to insert.
 * @returns {void}
 */
export function insertEmojiIntoComposer(emoji) {
    const input = document.getElementById('msgInput');
    if (input.disabled) {
        setToast('Open or select a conversation before typing.');
        setTimeout(() => setToast(''), 2200);
        return;
    }
    const start = Number.isInteger(input.selectionStart) ? input.selectionStart : input.value.length;
    const end = Number.isInteger(input.selectionEnd) ? input.selectionEnd : input.value.length;
    const before = input.value.slice(0, start);
    const after = input.value.slice(end);
    input.value = `${before}${emoji}${after}`;
    const caret = start + emoji.length;
    input.focus();
    input.setSelectionRange(caret, caret);
    recordRecentEmoji(emoji);
    autoSizeComposer();
    syncComposerActionButtons();
}
