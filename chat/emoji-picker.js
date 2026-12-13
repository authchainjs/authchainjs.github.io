/**
 * @file chat/emoji-picker.js
 * @description Searchable emoji picker, skin-tone selector, and composer insertion helpers.
 * @license The MIT License (MIT) - https://github.com/authchainjs/authchainjs.github.io/blob/master/LICENSE
 * @copyright Copyright (c) 2026 Lauro Moraes - https://github.com/subversivo58
 */

import {
  getActiveLocalStorage,
  setToast,
  state,
  syncComposerActionButtons
} from './state.js';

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

const stripVS = (str) => str.replace(/\uFE0F/g, '');
const SKIN_VARIANT_OF = new Map();
const SKIN_VARIANTS_BY_BASE = new Map();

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

function pairInfo(key) {
  const p = PAIR_PEOPLE[key];
  if (!p) return null;
  return {
    template: `${p[0]}{0}${p[2]}${p[1]}{1}`,
    slots: 2,
    sameTemplate: `${key}{0}`
  };
}

function toneChar(t) {
  return Number.isInteger(t) && t >= 0 && t <= 4 ? SKIN_TONE_MODS[t] : '';
}

function fillTemplate(tpl, tones) {
  return tpl.replace(/\{(\d)\}/g, (_, k) => toneChar(tones[Number(k)] ?? -1));
}

function valueFor(info, tones) {
  if (info.sameTemplate && tones.length === 2 && tones[0] !== -1 && tones[0] === tones[1]) {
    return fillTemplate(info.sameTemplate, [tones[0]]);
  }
  return fillTemplate(info.template, tones);
}

let emojiDataReady = null;
let SUPPORTED_EMOJI = new Set();

export function ensureEmojiData() {
  if (!emojiDataReady) {
    emojiDataReady = import('../emojis-data.js').then((mod) => {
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

function loadSkinTones() {
  try {
    const ls = getActiveLocalStorage();
    const raw = ls ? JSON.parse(ls.getItem(SKIN_TONES_KEY) || '[]') : [];
    return Array.isArray(raw) ? raw : [];
  } catch (_) {
    return [];
  }
}

function saveSkinTones(tones) {
  try {
    const ls = getActiveLocalStorage();
    if (ls) ls.setItem(SKIN_TONES_KEY, JSON.stringify(tones));
  } catch (_) {}
}

function slotBase(tpl, k) {
  const idx = tpl.indexOf(`{${k}}`);
  const before = tpl.slice(0, idx).replace(/\{\d\}/g, '');
  return before.split('\u200D').pop();
}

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

export function closeSkinTonePopup() {
  const o = document.getElementById('waSkinOverlay');
  if (o) o.remove();
  const b = document.getElementById('waSkinBar');
  if (b) b.remove();
}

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

  const commit = (value) => {
    saveSkinTones(tones.slice());
    closeSkinTonePopup();
    insertEmojiIntoComposer(value);
    renderEmojiPopup();
  };

  const render = () => {
    rows.forEach((row, k) => {
      row.innerHTML = '';
      const base = slotBase(info.template, k);
      for (let t = 0; t < 5; t++) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'wa-skin-tone' + (tones[k] === t ? ' selected' : '');
        b.textContent = base + SKIN_TONE_MODS[t];
        b.setAttribute('aria-label', `Tone ${t + 1}`);
        b.onclick = (e) => {
          e.stopPropagation();
          tones[k] = t;
          render();
        };
        row.appendChild(b);
      }
    });

    const complete = tones.every(t => t !== -1) && SUPPORTED_EMOJI.has(valueFor(info, tones));
    const defaultValue = info.sameTemplate ? baseCh : fillTemplate(info.template, tones.map(() => -1));
    padBtn.textContent = defaultValue;
    padBtn.onclick = (e) => {
      e.stopPropagation();
      commit(defaultValue);
    };

    montBtn.innerHTML = '';
    if (complete) {
      const value = valueFor(info, tones);
      montBtn.textContent = value;
      montBtn.onclick = (e) => {
        e.stopPropagation();
        commit(value);
      };
    } else {
      for (let k = 0; k < info.slots; k++) {
        const span = document.createElement('span');
        span.textContent = slotBase(info.template, k) + toneChar(tones[k]);
        if (tones[k] === -1) span.className = 'wa-skin-ghost';
        montBtn.appendChild(span);
      }
      montBtn.onclick = null;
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
  bar.style.left = `${left}px`;
  bar.style.top = `${top}px`;
}

function loadRecentEmojis() {
  try {
    const ls = getActiveLocalStorage();
    const raw = ls ? ls.getItem(RECENT_EMOJIS_KEY) : null;
    const arr = raw ? JSON.parse(raw) : null;
    if (Array.isArray(arr) && arr.length) return arr.slice(0, 24);
  } catch (_) {}
  return ['😀', '😂', '❤️', '👍', '🙏', '🔥', '😍', '🎉', '😊', '😎', '✅', '🚀'];
}

function recordRecentEmoji(ch) {
  const list = loadRecentEmojis().filter(item => item !== ch);
  list.unshift(ch);
  try {
    const ls = getActiveLocalStorage();
    if (ls) ls.setItem(RECENT_EMOJIS_KEY, JSON.stringify(list.slice(0, 24)));
  } catch (_) {}
}

export function renderEmojiPopup() {
  const tabsEl = document.getElementById('emojiCategoryTabs');
  const bodyEl = document.getElementById('emojiGridContainer');
  const query = (document.getElementById('emojiSearchInput').value || '').trim().toLowerCase();

  tabsEl.textContent = '';
  EMOJI_CATEGORIES.forEach(cat => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `wa-emoji-tab ${state.activeEmojiCat === cat.id && !query ? 'active' : ''}`;
    btn.textContent = cat.icon;
    btn.title = cat.label;
    btn.setAttribute('aria-label', cat.label);
    btn.onclick = (e) => {
      if (e) e.stopPropagation();
      document.getElementById('emojiSearchInput').value = '';
      state.activeEmojiCat = cat.id;
      renderEmojiPopup();
    };
    tabsEl.appendChild(btn);
  });

  bodyEl.textContent = '';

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
      cell.onclick = (e) => {
        if (longPressed) {
          longPressed = false;
          if (e) e.preventDefault();
          return;
        }
        insertEmojiIntoComposer(shown);
      };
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
      none.style.padding = '24px 8px';
      none.style.textAlign = 'center';
      none.style.fontSize = '13px';
      none.style.color = '#667781';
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

export function autoSizeComposer() {
  const textarea = document.getElementById('msgInput');
  textarea.style.height = 'auto';
  textarea.style.height = `${Math.min(textarea.scrollHeight, 116)}px`;
}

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
