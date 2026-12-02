import { WalletStore, AuthChainClient } from './wallet-store.js';

window.name = 'authchain_messenger';
const urlParams = new URLSearchParams(window.location.search);
const rawTarget = (urlParams.get('to') || '').trim();
const initialTargetId = WalletStore.isValidHexId(rawTarget) ? rawTarget.toLowerCase() : '';

function parseStrictOrigin(raw) {
    if (!raw || raw === 'null' || raw === '*') return null;
    try {
        const u = new URL(raw);
        if (u.username || u.password) return null;
        if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
        return u.origin;
    } catch (_) {
        return null;
    }
}

const isEmbedded = urlParams.get('embed') === '1' || (typeof window !== 'undefined' && window.self !== window.top);
const validatedHostOrigin = parseStrictOrigin(urlParams.get('hostOrigin') || document.referrer || '');

let wallet = WalletStore.loadWallet();
let keyBundle = null;
let client = null;
let activeNodeUrl = '';
let activePeerId = initialTargetId || '';
const peerPresence = new Map();
const tempTrustedKeys = new Map();
const processedInboundIds = new Set();
const lastCallAttemptAt = new Map();
const flushingPeers = new Set();
let pendingIncomingCall = null;
let mediaRecorder = null;
let recordedChunks = [];
let filterQuery = '';
let isManuallyLocked = false;
let isReconnecting = false;
let reconnectAttempt = 0;
let reconnectTimer = null;
let presenceIntervalId = null;

// Standard Unicode.org Emoji Catalog (WhatsApp-style categories + search tags)
const RECENT_EMOJIS_KEY = 'authchain_recent_emojis_v1';
const EMOJI_CATEGORIES = [
    {
        id: "recent",
        icon: "🕒",
        label: "Recentes",
        items: []
    },
    {
        id: "smileys",
        icon: "😀",
        label: "Rostos e gestos",
        items: []
    },
    {
        id: "nature",
        icon: "🐻",
        label: "Animais e natureza",
        items: []
    },
    {
        id: "food",
        icon: "🍔",
        label: "Comidas e bebidas",
        items: []
    },
    {
        id: "activities",
        icon: "⚽",
        label: "Atividades e festa",
        items: []
    },
    {
        id: "travel",
        icon: "🚗",
        label: "Viagens e lugares",
        items: []
    },
    {
        id: "objects",
        icon: "💡",
        label: "Objetos e trabalho",
        items: []
    },
    {
        id: "symbols",
        icon: "❤️",
        label: "Corações e símbolos",
        items: []
    },
    {
        id: "flags",
        icon: "🇧🇷",
        label: "Bandeiras",
        items: []
    },
];

const SKIN_TONE_MODS = ['\u{1F3FB}', '\u{1F3FC}', '\u{1F3FD}', '\u{1F3FE}', '\u{1F3FF}'];
const SKIN_TONES_KEY = 'authchain_skin_tones_v2';
const stripVS = (str) => str.replace(/\uFE0F/g, '');
const SKIN_VARIANT_OF = new Map();        // item com tom -> chave (emoji sem tom)
const SKIN_VARIANTS_BY_BASE = new Map();  // chave -> { template, slots }

function buildSkinToneIndex() {
    for (const cat of EMOJI_CATEGORIES) {
        if (cat.id === 'recent') continue;
        for (const [ch] of cat.items) {
            const chars = [...ch];
            const modCount = chars.filter(c => SKIN_TONE_MODS.includes(c)).length;
            if (modCount === 0) continue;
            const key = stripVS(chars.filter(c => !SKIN_TONE_MODS.includes(c)).join(''));
            if (!key) continue; // swatch isolado continua visível
            let k = 0;
            const template = chars.map(c => (SKIN_TONE_MODS.includes(c) ? `{${k++}}` : c)).join('');
            SKIN_VARIANT_OF.set(ch, key);
            if (!SKIN_VARIANTS_BY_BASE.has(key)) {
                SKIN_VARIANTS_BY_BASE.set(key, { template, slots: modCount });
            }
        }
    }
}

// Casais 👬 👭 👫: o catálogo oficial só tem tons iguais. Para tons diferentes,
// usamos a forma com aperto de mão entre as duas pessoas.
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

// Valor final: tons iguais usam a forma 👬 com um tom; tons diferentes usam o template
function valueFor(info, tones) {
    if (info.sameTemplate && tones.length === 2 && tones[0] !== -1 && tones[0] === tones[1]) {
        return fillTemplate(info.sameTemplate, [tones[0]]);
    }
    return fillTemplate(info.template, tones);
}

let emojiDataReady = null;
function ensureEmojiData() {
    if (!emojiDataReady) {
        emojiDataReady = import('./emojis-data.js').then((mod) => {
            for (const cat of EMOJI_CATEGORIES) {
                if (cat.id === 'recent') continue;
                cat.items = mod.EMOJI_ITEMS[cat.id] || [];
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

function toneChar(t) {
    return Number.isInteger(t) && t >= 0 && t <= 4 ? SKIN_TONE_MODS[t] : '';
}

function fillTemplate(tpl, tones) {
    return tpl.replace(/\{(\d)\}/g, (_, k) => toneChar(tones[Number(k)] ?? -1));
}

// Emoji da pessoa (ou mão) em cada posição do template, sem o tom
function slotBase(tpl, k) {
    const idx = tpl.indexOf(`{${k}}`);
    const before = tpl.slice(0, idx).replace(/\{\d\}/g, '');
    return before.split('\u200D').pop();
}

// Emoji mostrado na grade: usa os tons memorizados, se houver
function displayEmoji(ch) {
    const key = stripVS(ch);
    const info = pairInfo(key) || SKIN_VARIANTS_BY_BASE.get(key);
    if (!info) return ch;
    const saved = loadSkinTones();
    const tones = Array.from({ length: info.slots }, (_, k) => (Number.isInteger(saved[k]) ? saved[k] : -1));
    if (tones.some(t => t === -1)) return ch;
    return valueFor(info, tones);
}

function closeSkinTonePopup() {
    const o = document.getElementById('waSkinOverlay');
    if (o) o.remove();
    const b = document.getElementById('waSkinBar');
    if (b) b.remove();
}

// Balão aberto ao segurar o emoji: uma fileira de tons por pessoa, barra, padrão e montado. Sem texto.
function openSkinTonePopup(baseCh, anchorEl) {
    const key = stripVS(baseCh);
    const info = pairInfo(key) || SKIN_VARIANTS_BY_BASE.get(key);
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
                b.setAttribute('aria-label', `Tom ${t + 1}`);
                b.onclick = (e) => {
                    e.stopPropagation();
                    tones[k] = t;
                    render();
                };
                row.appendChild(b);
            }
        });

        const complete = tones.every(t => t !== -1);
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

let activeEmojiCat = 'smileys';

function getActiveLocalStorage() {
    if (typeof WalletStore.getStorageBackend === 'function') {
        const backend = WalletStore.getStorageBackend();
        if (backend && backend.localStorage) return backend.localStorage;
    }
    return typeof localStorage !== 'undefined' ? localStorage : null;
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

function renderEmojiPopup() {
    const tabsEl = document.getElementById('emojiCategoryTabs');
    const bodyEl = document.getElementById('emojiGridContainer');
    const query = (document.getElementById('emojiSearchInput').value || '').trim().toLowerCase();

    tabsEl.textContent = '';
    EMOJI_CATEGORIES.forEach(cat => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `wa-emoji-tab ${activeEmojiCat === cat.id && !query ? 'active' : ''}`;
        btn.textContent = cat.icon;
        btn.title = cat.label;
        btn.setAttribute('aria-label', cat.label);
        btn.onclick = (e) => {
            if (e) e.stopPropagation();
            document.getElementById('emojiSearchInput').value = '';
            activeEmojiCat = cat.id;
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
            appendSection('Resultados da busca', matches);
        } else {
            const none = document.createElement('div');
            none.className = 'wa-emoji-empty';
            none.textContent = 'Nenhum emoji encontrado.';
            bodyEl.appendChild(none);
        }
        return;
    }

    if (activeEmojiCat === 'recent') {
        appendSection('Usados recentemente', loadRecentEmojis());
        return;
    }

    const selectedCat = EMOJI_CATEGORIES.find(c => c.id === activeEmojiCat) || EMOJI_CATEGORIES[1];
    appendSection(selectedCat.label, selectedCat.items.map(item => item[0]).filter(ch => !SKIN_VARIANT_OF.has(ch)));
}

function setEmojiPopupOpen(open) {
    const popup = document.getElementById('emojiPickerPopup');
    const btn = document.getElementById('btnEmojiPicker');
    popup.classList.toggle('hidden', !open);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.classList.toggle('active', open);
    if (open) {
        renderEmojiPopup();
        ensureEmojiData()
            .then(() => renderEmojiPopup())
            .catch(() => setToast('Não foi possível carregar os emojis. Tente de novo.'));
    }
}

function autoSizeComposer() {
    const textarea = document.getElementById('msgInput');
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(textarea.scrollHeight, 116)}px`;
}

function insertEmojiIntoComposer(emoji) {
    const input = document.getElementById('msgInput');
    if (input.disabled) {
        setToast('Abra ou selecione uma conversa antes de escrever.');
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

function generateMsgId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return `m_${crypto.randomUUID()}`;
    }
    const bytes = crypto.getRandomValues(new Uint8Array(12));
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    return `m_${Date.now()}_${hex}`;
}

function showUnlockNotice(msg, kind = 'info') {
    const el = document.getElementById('unlockNotice');
    el.textContent = msg;
    el.className = `notice ${kind === 'ok' ? 'ok' : (kind === 'error' ? 'error' : '')}`;
    el.classList.remove('hidden');
}

function setToast(msg) {
    const el = document.getElementById('transferStatus');
    if (!msg) {
        el.textContent = '';
        el.classList.add('hidden');
    } else {
        el.textContent = msg;
        el.classList.remove('hidden');
    }
}

function setAvatarContent(boxEl, avatarUrl, fallbackText) {
    boxEl.textContent = '';
    const safe = WalletStore.sanitizeAvatarUrl(avatarUrl || '');
    if (safe) {
        const img = document.createElement('img');
        img.src = safe;
        img.alt = fallbackText || 'Avatar';
        img.referrerPolicy = 'no-referrer';
        img.onerror = () => {
            boxEl.textContent = (fallbackText || 'AC').slice(0, 2).toUpperCase();
        };
        boxEl.appendChild(img);
    } else {
        boxEl.textContent = (fallbackText || 'AC').slice(0, 2).toUpperCase();
    }
}

function syncComposerActionButtons() {
    const hasTarget = Boolean(activePeerId);
    const hasText = document.getElementById('msgInput').value.trim().length > 0;
    const isRecording = Boolean(mediaRecorder && mediaRecorder.state === 'recording');
    document.getElementById('btnSendText').disabled = !hasTarget || !hasText || isRecording;
    document.getElementById('btnRecordAudio').disabled = !hasTarget;
    document.getElementById('btnEmojiPicker').disabled = !hasTarget;
    document.getElementById('attachBtnLabel').classList.toggle('disabled', !hasTarget);
}

function syncSelfStatusUI() {
    const el = document.getElementById('selfStatusLine');
    if (!el) return;
    const visible = Boolean(wallet.settings && wallet.settings.announcePresence);
    const connected = Boolean(client && typeof client.isConnected === 'function' && client.isConnected());
    if (!connected) {
        el.textContent = isReconnecting ? 'Reconectando...' : 'Conectando...';
        el.classList.remove('online');
    } else if (visible) {
        el.textContent = 'Online';
        el.classList.add('online');
    } else {
        el.textContent = 'Modo discreto';
        el.classList.remove('online');
    }
}

function syncPresenceButton() {
    const active = Boolean(wallet.settings && wallet.settings.announcePresence);
    const btn = document.getElementById('btnPresenceToggle');
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    btn.title = active ? 'Visível para contatos (online)' : 'Modo discreto (invisível)';
    syncSelfStatusUI();
}

// Eye toggle on unlock passphrase
(function wireEye() {
    const inputEl = document.getElementById('chatPassphrase');
    const btnEl = document.getElementById('btnToggleChatPass');
    btnEl.addEventListener('click', () => {
        const show = inputEl.type === 'password';
        inputEl.type = show ? 'text' : 'password';
        btnEl.setAttribute('aria-pressed', show ? 'true' : 'false');
        btnEl.setAttribute('aria-label', show ? 'Ocultar passphrase' : 'Mostrar passphrase');
        btnEl.querySelector('.icon-eye-open').classList.toggle('hidden', show);
        btnEl.querySelector('.icon-eye-off').classList.toggle('hidden', !show);
    });
})();

function findContact(id) {
    return (wallet.contacts || []).find(c => c.id === id) || null;
}

function ensureContactInWallet(peerId, extra = {}) {
    if (!WalletStore.isValidHexId(peerId)) return;
    const normId = peerId.toLowerCase();
    wallet = WalletStore.loadWallet();
    const idx = wallet.contacts.findIndex(c => c.id === normId);
    if (idx === -1) {
        wallet.contacts.push({
            id: normId,
            x: extra.x || '',
            y: extra.y || '',
            nickname: WalletStore.cleanText(extra.nickname || '', 80) || `Contato ${normId.slice(0, 6)}`,
            avatar: WalletStore.sanitizeAvatarUrl(extra.avatar || ''),
            status: 'accepted',
            addedAt: new Date().toISOString()
        });
        WalletStore.saveWallet(wallet);
    }
}

async function resolvePeerPublicKey(peerId) {
    if (!WalletStore.isValidHexId(peerId)) {
        throw new Error('Identificador de contato inválido.');
    }
    const normalizedId = peerId.toLowerCase();
    const contact = findContact(normalizedId);
    if (contact && contact.x && contact.y) {
        return { x: contact.x, y: contact.y };
    }
    const temp = tempTrustedKeys.get(normalizedId);
    if (temp && temp.x && temp.y) {
        return { x: temp.x, y: temp.y };
    }
    const res = await fetch(`${activeNodeUrl}/api/keys/${encodeURIComponent(normalizedId)}`);
    if (!res.ok) throw new Error('Contato não encontrado na rede.');
    const data = await res.json();
    if (!data || !data.publicKey || typeof data.publicKey.x !== 'string' || typeof data.publicKey.y !== 'string') {
        throw new Error('Chave pública inválida recebida do servidor.');
    }
    if (String(data.id || '').toLowerCase() !== normalizedId) {
        throw new Error('Identidade retornada pelo servidor não corresponde ao contato.');
    }
    tempTrustedKeys.set(normalizedId, { x: data.publicKey.x, y: data.publicKey.y });
    return data.publicKey;
}

async function buildOwnProfilePayload() {
    try {
        const pkg = await WalletStore.buildSignedProfilePackage(
            keyBundle.signingKey,
            wallet,
            ['nickname', 'avatar'],
            'authchain-p2p'
        );
        return {
            profile: pkg.filteredProfile,
            profileText: pkg.profileText,
            profileSignature: pkg.profileSignature
        };
    } catch (_) {
        return {};
    }
}

// Verifica a assinatura do perfil enviado pelo peer e atualiza nome/avatar do contato.
async function applyPeerProfile(peerId, payload) {
    if (!payload || !payload.profileText || !payload.profileSignature) return null;
    if (!WalletStore.isValidHexId(peerId)) return null;
    const normId = peerId.toLowerCase();
    const peerPub = await resolvePeerPublicKey(normId);
    const ok = await AuthChainClient.verifyPayload(peerPub, payload.profileText, payload.profileSignature);
    if (!ok) return null;
    const parsed = JSON.parse(payload.profileText);
    if (!parsed || !parsed.profile || (parsed.id && String(parsed.id).toLowerCase() !== normId)) return null;
    const nickname = WalletStore.cleanText(parsed.profile.nickname || '', 80);
    const avatar = WalletStore.sanitizeAvatarUrl(parsed.profile.avatar || '');
    wallet = WalletStore.loadWallet();
    const idx = wallet.contacts.findIndex(c => c.id === normId);
    if (idx >= 0) {
        if (nickname) wallet.contacts[idx].nickname = nickname;
        if (avatar) wallet.contacts[idx].avatar = avatar;
        WalletStore.saveWallet(wallet);
    }
    return { nickname, avatar };
}

function formatAudioTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '0:00';
    const s = Math.floor(sec);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

const CLOCK_ICON_SVG = '<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 18a8 8 0 1 1 0-16 8 8 0 0 1 0 16zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z"/></svg>';
const SHARE_ICON_SVG = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M18 16.08c-.76 0-1.44.3-1.96.77L8.91 12.7c.05-.23.09-.46.09-.7s-.04-.47-.09-.7l7.05-4.11c.54.5 1.25.81 2.04.81 1.66 0 3-1.34 3-3s-1.34-3-3-3-3 1.34-3 3c0 .24.04.47.09.7L8.04 9.81C7.5 9.31 6.79 9 6 9c-1.66 0-3 1.34-3 3s1.34 3 3 3c.79 0 1.5-.31 2.04-.81l7.12 4.16c-.05.21-.08.43-.08.65 0 1.61 1.31 2.92 2.92 2.92s2.92-1.31 2.92-2.92-1.31-2.92-2.92-2.92z"/></svg>';

function setTickState(tickEl, acked) {
    tickEl.className = `wa-tick ${acked ? 'delivered' : 'pending'}`;
    if (acked) {
        tickEl.textContent = '✓✓';
    } else {
        tickEl.innerHTML = CLOCK_ICON_SVG;
    }
}

const MIC_ICON_SVG = '<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path fill="#53bdeb" d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2z"/></svg>';

function audioWaveSeed(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return h >>> 0;
}

// Player estilo WhatsApp: foto do remetente dentro do balão (oposta ao botão),
// play, forma de onda clicável, microfone na foto e rodapé com duração + hora/ticks.
function buildAudioPlayer(url, peerContact, metaEl, seedId) {
    const isMine = !peerContact;
    const card = document.createElement('div');
    card.className = 'wa-audio-card';

    const avatarSrc = WalletStore.sanitizeAvatarUrl(
        (isMine ? (wallet.profile && wallet.profile.avatar) : peerContact.avatar) || ''
    );
    const avatarWrap = document.createElement('div');
    avatarWrap.className = 'wa-audio-avatar-wrap';
    const av = document.createElement('div');
    av.className = 'wa-audio-avatar';
    if (avatarSrc) {
        const img = document.createElement('img');
        img.src = avatarSrc;
        img.alt = '';
        av.appendChild(img);
    }
    avatarWrap.appendChild(av);
    const mic = document.createElement('span');
    mic.className = 'wa-audio-mic';
    mic.innerHTML = MIC_ICON_SVG;
    avatarWrap.appendChild(mic);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'wa-audio-btn';
    btn.setAttribute('aria-label', 'Reproduzir');
    btn.textContent = '▶';

    // Forma de onda determinística (mesmo áudio sempre gera as mesmas barras)
    const BARS = 36;
    let seed = audioWaveSeed(seedId || url.slice(-64));
    const wave = document.createElement('div');
    wave.className = 'wa-audio-wave';
    const bars = [];
    for (let i = 0; i < BARS; i++) {
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        const bar = document.createElement('span');
        bar.className = 'wa-audio-bar';
        bar.style.height = `${4 + ((seed >>> 16) % 18)}px`;
        wave.appendChild(bar);
        bars.push(bar);
    }

    const audio = document.createElement('audio');
    audio.preload = 'metadata';
    audio.src = url;
    audio.className = 'wa-audio-element';

    const timeEl = document.createElement('span');
    timeEl.className = 'wa-audio-time';
    timeEl.textContent = '0:00';

    const footer = document.createElement('div');
    footer.className = 'wa-audio-foot';
    footer.appendChild(timeEl);
    if (metaEl) footer.appendChild(metaEl);

    const top = document.createElement('div');
    top.className = 'wa-audio-top';
    if (isMine) {
        top.appendChild(avatarWrap);
        top.appendChild(btn);
        top.appendChild(wave);
    } else {
        top.appendChild(btn);
        top.appendChild(wave);
        top.appendChild(avatarWrap);
    }

    card.appendChild(top);
    card.appendChild(footer);
    card.appendChild(audio);

    const hasDuration = () => Number.isFinite(audio.duration) && audio.duration > 0;
    const setProgress = (ratio) => {
        const r = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
        bars.forEach((b, i) => b.classList.toggle('played', (i + 0.5) / BARS <= r));
    };
    const showTotal = () => {
        timeEl.textContent = formatAudioTime(hasDuration() ? audio.duration : 0);
    };

    // WebM gravado pelo MediaRecorder costuma não ter duração no cabeçalho (Infinity).
    // A busca para o fim acontece no máximo UMA vez por balão, sem loop.
    let durationFixDone = false;
    let durationFixRunning = false;
    const readDurationOnce = () => {
        if (durationFixDone) return;
        durationFixDone = true;
        durationFixRunning = false;
        audio.currentTime = 0;
        showTotal();
        setProgress(0);
    };

    audio.addEventListener('loadedmetadata', () => {
        if (hasDuration()) {
            durationFixDone = true;
            showTotal();
            return;
        }
        if (durationFixDone || durationFixRunning) return;
        durationFixRunning = true;
        audio.currentTime = 1e101;
    });

    // Conclui a busca em qualquer evento que traga a duração real. Com o áudio pausado,
    // o navegador pode não disparar timeupdate, então não dependemos só dele.
    const tryFinishDurationFix = () => {
        if (durationFixRunning && hasDuration()) readDurationOnce();
    };
    audio.addEventListener('durationchange', tryFinishDurationFix);
    audio.addEventListener('seeked', tryFinishDurationFix);

    audio.addEventListener('timeupdate', () => {
        if (durationFixRunning) {
            tryFinishDurationFix();
            return;
        }
        if (!audio.paused) {
            timeEl.textContent = formatAudioTime(audio.currentTime);
            if (hasDuration()) setProgress(audio.currentTime / audio.duration);
        }
    });

    audio.addEventListener('play', () => {
        btn.textContent = '❚❚';
        btn.setAttribute('aria-label', 'Pausar');
    });
    audio.addEventListener('pause', () => {
        btn.textContent = '▶';
        btn.setAttribute('aria-label', 'Reproduzir');
        if (hasDuration()) timeEl.textContent = formatAudioTime(audio.currentTime);
    });
    audio.addEventListener('ended', () => {
        btn.textContent = '▶';
        btn.setAttribute('aria-label', 'Reproduzir');
        setProgress(0);
        showTotal();
    });

    btn.addEventListener('click', () => {
        if (audio.paused) {
            audio.play().catch(() => {});
        } else {
            audio.pause();
        }
    });

    wave.addEventListener('click', (e) => {
        if (!hasDuration()) return;
        const rect = wave.getBoundingClientRect();
        const ratio = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0;
        const clamped = Math.max(0, Math.min(1, ratio));
        audio.currentTime = clamped * audio.duration;
        setProgress(clamped);
        timeEl.textContent = formatAudioTime(audio.currentTime);
    });

    return card;
}

function closeOverlay() {
    const old = document.getElementById('waOverlay');
    if (old) old.remove();
}

function openOverlay(card) {
    closeOverlay();
    const overlay = document.createElement('div');
    overlay.id = 'waOverlay';
    overlay.className = 'wa-modal-overlay';
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay) closeOverlay();
    });
    card.classList.add('wa-modal');
    overlay.appendChild(card);
    document.body.appendChild(overlay);
}

async function copyText(text, okMsg) {
    try {
        await navigator.clipboard.writeText(text);
        setToast(okMsg || 'Copiado');
    } catch (_) {
        setToast('Não foi possível copiar.');
    }
    setTimeout(() => setToast(''), 2000);
}

function setContactBlocked(peerId, blocked) {
    ensureContactInWallet(peerId);
    wallet = WalletStore.loadWallet();
    const c = wallet.contacts.find(x => x.id === peerId);
    if (!c) return;
    c.status = blocked ? 'blocked' : 'accepted';
    WalletStore.saveWallet(wallet);
    if (blocked && client) client.disconnectPeer(peerId);
    renderContactsSidebar();
    renderThread();
}

async function clearConversation(peerId) {
    if (!window.confirm('Apagar todas as mensagens desta conversa neste aparelho?')) return;
    await WalletStore.messages.clearPeer(peerId);
    const items = (await WalletStore.outbox.list()).filter(i => i.toId === peerId);
    for (const item of items) {
        await WalletStore.outbox.remove(item.msgId);
    }
    renderedPeerId = null;
    renderedBubbles.clear();
    await renderContactsSidebar();
    await renderThread();
}

function openContactInfo() {
    if (!activePeerId) return;
    const peerId = activePeerId;
    const contact = findContact(peerId);
    const name = (contact && contact.nickname) || `Contato ${peerId.slice(0, 6)}`;
    const blocked = Boolean(contact && contact.status === 'blocked');

    const card = document.createElement('div');

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'wa-modal-close';
    close.setAttribute('aria-label', 'Fechar');
    close.textContent = '✕';
    close.onclick = closeOverlay;
    card.appendChild(close);

    const avatar = document.createElement('div');
    avatar.className = 'wa-info-avatar';
    const avatarSrc = WalletStore.sanitizeAvatarUrl((contact && contact.avatar) || '');
    if (avatarSrc) {
        const img = document.createElement('img');
        img.src = avatarSrc;
        img.alt = '';
        avatar.appendChild(img);
    }
    card.appendChild(avatar);

    const nameEl = document.createElement('h3');
    nameEl.className = 'wa-info-name';
    nameEl.textContent = name;
    card.appendChild(nameEl);

    const idLabel = document.createElement('div');
    idLabel.className = 'wa-info-label';
    idLabel.textContent = 'ID na blockchain (toque para copiar)';
    card.appendChild(idLabel);

    const idEl = document.createElement('div');
    idEl.className = 'wa-info-id';
    idEl.textContent = peerId;
    idEl.onclick = () => copyText(peerId, 'ID copiado');
    card.appendChild(idEl);

    const iconRow = document.createElement('div');
    iconRow.className = 'wa-info-actions';
    const shareBtn = document.createElement('button');
    shareBtn.type = 'button';
    shareBtn.className = 'wa-icon-btn';
    shareBtn.setAttribute('aria-label', 'Compartilhar contato');
    shareBtn.innerHTML = SHARE_ICON_SVG;
    shareBtn.onclick = () => {
        if (navigator.share) {
            navigator.share({ title: name, text: `${name}\n${peerId}` }).catch(() => {});
        } else {
            copyText(peerId, 'ID copiado');
        }
    };
    iconRow.appendChild(shareBtn);
    card.appendChild(iconRow);

    const blockBtn = document.createElement('button');
    blockBtn.type = 'button';
    blockBtn.className = 'wa-modal-btn danger';
    blockBtn.textContent = blocked ? 'Desbloquear contato' : 'Bloquear contato';
    blockBtn.onclick = () => {
        setContactBlocked(peerId, !blocked);
        closeOverlay();
    };
    card.appendChild(blockBtn);

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'wa-modal-btn danger';
    clearBtn.textContent = 'Limpar conversa';
    clearBtn.onclick = async () => {
        closeOverlay();
        await clearConversation(peerId);
    };
    card.appendChild(clearBtn);

    openOverlay(card);
}

function openMessageMenu(m) {
    const card = document.createElement('div');

    const title = document.createElement('div');
    title.className = 'wa-info-label';
    title.textContent = 'Mensagem selecionada';
    card.appendChild(title);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'wa-modal-btn danger';
    delBtn.textContent = 'Apagar mensagem';
    delBtn.onclick = async () => {
        closeOverlay();
        await deleteMessageLocal(m.msgId);
    };
    card.appendChild(delBtn);

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'wa-modal-btn';
    cancelBtn.textContent = 'Cancelar';
    cancelBtn.onclick = closeOverlay;
    card.appendChild(cancelBtn);

    openOverlay(card);
}

async function deleteMessageLocal(msgId) {
    await WalletStore.messages.remove(msgId);
    await WalletStore.outbox.remove(msgId).catch(() => {});
    await renderContactsSidebar();
    await renderThread();
}

function formatShortTime(ts) {
    if (!ts) return '';
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function previewTextForMessage(msg) {
    if (!msg) return 'Toque para conversar';
    if (msg.kind === 'audio') return 'Áudio';
    if (msg.kind === 'video') return 'Vídeo';
    if (msg.kind === 'file') return msg.fileName ? `Arquivo: ${msg.fileName}` : 'Arquivo';
    return msg.text || '';
}

async function renderContactsSidebar() {
    wallet = WalletStore.loadWallet();
    const el = document.getElementById('contactsSidebar');
    el.textContent = '';

    const allMsgs = await WalletStore.messages.listAll();
    const lastByPeer = new Map();
    for (const m of allMsgs) {
        const prev = lastByPeer.get(m.peerId);
        if (!prev || (m.createdAt || 0) > (prev.createdAt || 0)) {
            lastByPeer.set(m.peerId, m);
        }
    }

    const query = filterQuery.trim().toLowerCase();
    const contacts = (wallet.contacts || [])
        .filter(c => c.status !== 'blocked')
        .filter(c => !query || (c.nickname || '').toLowerCase().includes(query) || c.id.includes(query))
        .sort((a, b) => {
            const ta = (lastByPeer.get(a.id) && lastByPeer.get(a.id).createdAt) || 0;
            const tb = (lastByPeer.get(b.id) && lastByPeer.get(b.id).createdAt) || 0;
            return tb - ta;
        });

    if (!contacts.length) {
        const empty = document.createElement('div');
        empty.className = 'wa-sidebar-empty';
        empty.textContent = query
            ? 'Nenhuma conversa encontrada.'
            : 'Nenhuma conversa ainda. Toque no ícone de nova conversa acima para começar.';
        el.appendChild(empty);
        return;
    }

    contacts.forEach(c => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `wa-chat-item ${activePeerId === c.id ? 'active' : ''}`;

        const displayName = c.nickname || `Contato ${c.id.slice(0, 6)}`;
        const avatar = document.createElement('div');
        avatar.className = 'wa-avatar';
        setAvatarContent(avatar, c.avatar, displayName);

        const body = document.createElement('div');
        body.className = 'wa-chat-item-body';

        const top = document.createElement('div');
        top.className = 'wa-chat-item-top';

        const title = document.createElement('span');
        title.className = 'wa-chat-title';
        title.textContent = displayName;

        const lastMsg = lastByPeer.get(c.id);
        const time = document.createElement('span');
        time.className = 'wa-chat-time';
        time.textContent = lastMsg ? formatShortTime(lastMsg.createdAt) : '';

        top.appendChild(title);
        top.appendChild(time);

        const preview = document.createElement('div');
        preview.className = 'wa-chat-preview';
        const isOpen = client && client.isPeerOpen(c.id);
        const isOnline = peerPresence.get(c.id);
        preview.textContent = lastMsg
            ? previewTextForMessage(lastMsg)
            : (isOpen || isOnline ? 'Online' : 'Offline');

        body.appendChild(top);
        body.appendChild(preview);
        btn.appendChild(avatar);
        btn.appendChild(body);
        btn.onclick = () => selectPeer(c.id);
        el.appendChild(btn);
    });
}

function appendBlockedMediaNotice(container, label) {
    const warn = document.createElement('div');
    warn.className = 'wa-blocked-media';
    warn.textContent = `${label} (mídia bloqueada por segurança)`;
    container.appendChild(warn);
}

let renderedPeerId = null;
const renderedBubbles = new Map();
const JUMP_THRESHOLD_PX = 80;
let unreadBelow = 0;

function isNearBottom(el) {
    return el.scrollHeight - el.scrollTop - el.clientHeight <= JUMP_THRESHOLD_PX;
}

// Botão "descer" fixo sobre a área de mensagens. Nunca rola sozinho.
function ensureJumpButton() {
    let btn = document.getElementById('waJumpBtn');
    if (btn) return btn;
    const listEl = document.getElementById('messagesList');
    btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'waJumpBtn';
    btn.className = 'wa-jump-btn hidden';
    btn.setAttribute('aria-label', 'Ir para as mensagens novas');
    btn.innerHTML = '<span aria-hidden="true">&#8595;</span><span class="wa-jump-count"></span>';
    btn.addEventListener('click', () => {
        const l = document.getElementById('messagesList');
        l.scrollTop = l.scrollHeight;
        unreadBelow = 0;
        updateJumpButton();
    });
    listEl.addEventListener('scroll', updateJumpButton);
    listEl.parentElement.appendChild(btn);
    return btn;
}

function updateJumpButton() {
    const btn = ensureJumpButton();
    const listEl = document.getElementById('messagesList');
    const near = isNearBottom(listEl);
    if (near) unreadBelow = 0;
    btn.classList.toggle('hidden', near);
    const count = btn.querySelector('.wa-jump-count');
    count.classList.toggle('hidden', unreadBelow <= 0);
    count.textContent = unreadBelow > 99 ? '99+' : String(unreadBelow);
    // Posiciona logo acima do campo de texto
    const thread = listEl.parentElement;
    btn.style.bottom = `${thread.offsetHeight - listEl.offsetTop - listEl.offsetHeight + 12}px`;
}

async function renderThread() {
    const titleEl = document.getElementById('activePeerTitle');
    const metaEl = document.getElementById('activePeerMeta');
    const avatarEl = document.getElementById('activePeerAvatar');
    const listEl = document.getElementById('messagesList');
    const msgInput = document.getElementById('msgInput');
    const hasTarget = Boolean(activePeerId);

    msgInput.disabled = !hasTarget;
    msgInput.placeholder = hasTarget
        ? 'Digite uma mensagem'
        : 'Selecione ou inicie uma conversa para digitar...';
    document.getElementById('mediaFileInput').disabled = !hasTarget;
    syncComposerActionButtons();

    if (!hasTarget) {
        titleEl.textContent = 'Suas mensagens';
        metaEl.textContent = 'Escolha ou inicie uma conversa';
        setAvatarContent(avatarEl, '', 'AC');
        avatarEl.onclick = null;
        avatarEl.classList.remove('is-clickable');
        listEl.textContent = '';
        renderedPeerId = null;
        renderedBubbles.clear();

        const empty = document.createElement('div');
        empty.className = 'wa-empty-state';
        const h3 = document.createElement('h3');
        h3.className = 'wa-empty-title';
        h3.textContent = 'Nenhuma conversa aberta';
        const p = document.createElement('p');
        p.className = 'wa-empty-desc';
        p.textContent = 'Selecione uma conversa na lista ou cole o ID do contato para começar a conversar.';
        const startBtn = document.createElement('button');
        startBtn.type = 'button';
        startBtn.className = 'btn btn-sm btn-primary wa-btn-accent';
        startBtn.textContent = 'Nova conversa';
        startBtn.onclick = () => {
            document.getElementById('chatWorkspace').setAttribute('data-mobile-view', 'list');
            document.getElementById('newChatForm').classList.remove('hidden');
            document.getElementById('quickPeerId').focus();
        };
        empty.appendChild(h3);
        empty.appendChild(p);
        empty.appendChild(startBtn);
        listEl.appendChild(empty);
        return;
    }

    const contact = findContact(activePeerId);
    const displayName = (contact && contact.nickname) || `Contato ${activePeerId.slice(0, 6)}`;
    const isOpen = client && client.isPeerOpen(activePeerId);
    const isOnline = peerPresence.get(activePeerId);

    const allMsgs = await WalletStore.messages.listAll();
    const threadMsgs = allMsgs
        .filter(m => m.peerId === activePeerId)
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const hasPendingOut = threadMsgs.some(m => m.direction === 'out' && !m.acked);

    titleEl.textContent = displayName;
    if (isOpen) {
        metaEl.textContent = 'conectado';
    } else if (isOnline) {
        metaEl.textContent = hasPendingOut ? 'online · conectando...' : 'online';
    } else {
        metaEl.textContent = hasPendingOut ? 'offline · aguardando contato ficar online' : 'offline';
    }
    setAvatarContent(avatarEl, contact && contact.avatar, displayName);
    avatarEl.classList.add('is-clickable');
    avatarEl.onclick = () => openContactInfo();

    if (!threadMsgs.length) {
        listEl.textContent = '';
        renderedPeerId = null;
        renderedBubbles.clear();
        const empty = document.createElement('div');
        empty.className = 'wa-empty-state';
        empty.textContent = 'Nenhuma mensagem ainda. Digite sua mensagem no campo abaixo para enviar.';
        listEl.appendChild(empty);
        return;
    }

    const buildBubble = (m) => {
        const bubble = document.createElement('div');
        bubble.className = `wa-bubble ${m.direction === 'out' ? 'mine' : ''}`;
        const safeName = WalletStore.sanitizeFileName(m.fileName, m.kind === 'audio' ? 'audio' : 'arquivo');

        const meta = document.createElement('div');
        meta.className = 'wa-bubble-meta';
        const timeSpan = document.createElement('span');
        timeSpan.textContent = formatShortTime(m.createdAt || Date.now());
        meta.appendChild(timeSpan);

        if (m.direction === 'out') {
            const tick = document.createElement('span');
            setTickState(tick, !!m.acked);
            meta.appendChild(tick);
        }

        if (m.kind === 'audio') {
            const safeAudioUrl = WalletStore.sanitizeMediaDataUrl(m.dataUrl, 'audio');
            if (safeAudioUrl) {
                bubble.classList.add('wa-bubble-audio');
                bubble.appendChild(buildAudioPlayer(safeAudioUrl, m.direction === 'in' ? contact : null, meta, m.msgId));
            } else {
                appendBlockedMediaNotice(bubble, safeName);
            }
        } else if (m.kind === 'video') {
            const safeVideoUrl = WalletStore.sanitizeMediaDataUrl(m.dataUrl, 'video');
            if (safeVideoUrl) {
                const video = document.createElement('video');
                video.controls = true;
                video.src = safeVideoUrl;
                video.className = 'wa-media-video';
                bubble.appendChild(video);
            } else {
                appendBlockedMediaNotice(bubble, safeName);
            }
        } else if (m.kind === 'file') {
            const safeFileUrl = WalletStore.sanitizeMediaDataUrl(m.dataUrl, 'file');
            if (safeFileUrl && /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,/i.test(safeFileUrl)) {
                const img = document.createElement('img');
                img.src = safeFileUrl;
                img.alt = safeName;
                img.className = 'wa-media-img';
                bubble.appendChild(img);
            } else if (safeFileUrl) {
                const link = document.createElement('a');
                link.href = safeFileUrl;
                link.download = safeName;
                link.rel = 'noopener noreferrer';
                link.textContent = safeName;
                bubble.appendChild(link);
            } else {
                appendBlockedMediaNotice(bubble, safeName);
            }
        } else {
            const textDiv = document.createElement('div');
            textDiv.textContent = typeof m.text === 'string' ? m.text : '';
            bubble.appendChild(textDiv);
        }

        if (!meta.parentNode) bubble.appendChild(meta);

        // Segurar o balão abre o menu de exclusão
        let pressTimer = null;
        const cancelPress = () => { clearTimeout(pressTimer); pressTimer = null; };
        bubble.addEventListener('pointerdown', () => {
            cancelPress();
            pressTimer = setTimeout(() => { pressTimer = null; openMessageMenu(m); }, 500);
        });
        bubble.addEventListener('pointerup', cancelPress);
        bubble.addEventListener('pointerleave', cancelPress);
        bubble.addEventListener('pointercancel', cancelPress);
        bubble.addEventListener('contextmenu', (e) => e.preventDefault());
        return bubble;
    };

    // Conversa aberta: só adiciona balões novos ao fim e atualiza o "✓" dos já existentes.
    // Assim o áudio que está tocando não é removido da tela.
    const openingThread = renderedPeerId !== activePeerId;
    if (openingThread) {
        listEl.textContent = '';
        renderedBubbles.clear();
        renderedPeerId = activePeerId;
    }
    const wasNearBottom = isNearBottom(listEl);
    let addedCount = 0;
    const wantedIds = new Set(threadMsgs.map(m => m.msgId));
    for (const [id, entry] of renderedBubbles) {
        if (!wantedIds.has(id)) {
            entry.el.remove();
            renderedBubbles.delete(id);
        }
    }
    threadMsgs.forEach(m => {
        const existing = renderedBubbles.get(m.msgId);
        if (existing) {
            if (m.direction === 'out' && existing.acked !== !!m.acked) {
                const tick = existing.el.querySelector('.wa-tick');
                if (tick) setTickState(tick, !!m.acked);
                existing.acked = !!m.acked;
            }
            return;
        }
        const el = buildBubble(m);
        listEl.appendChild(el);
        renderedBubbles.set(m.msgId, { el, acked: !!m.acked });
        addedCount++;
    });

    if (openingThread) {
        listEl.scrollTop = listEl.scrollHeight;
        unreadBelow = 0;
    } else if (addedCount > 0) {
        if (wasNearBottom) {
            // Já estava no fim: acompanha a mensagem nova
            listEl.scrollTop = listEl.scrollHeight;
            unreadBelow = 0;
        } else {
            // Está mais acima: não rola, só conta para o botão
            unreadBelow += addedCount;
        }
    }
    updateJumpButton();
}

function selectPeer(id) {
    if (!WalletStore.isValidHexId(id)) return;
    activePeerId = id.toLowerCase();
    document.getElementById('chatWorkspace').setAttribute('data-mobile-view', 'thread');
    renderContactsSidebar();
    renderThread();
    if (client && client.isConnected()) {
        client.checkPresence([activePeerId]);
        if (!client.isPeerOpen(activePeerId) && peerPresence.get(activePeerId)) {
            maybeConnectToPeer(activePeerId).catch(() => {});
        }
    }
}

async function flushOutboxForPeer(peerId) {
    if (!client || !client.isPeerOpen(peerId) || flushingPeers.has(peerId)) return;
    flushingPeers.add(peerId);
    try {
        const items = (await WalletStore.outbox.list())
            .filter(item => item.toId === peerId)
            .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

        for (const item of items) {
            try {
                await client.sendChunkedEnvelope(peerId, {
                    type: 'e2ee-msg',
                    msgId: item.msgId,
                    from: wallet.identity.id,
                    envelope: item.envelope
                }, (ratio) => {
                    if (ratio < 1) setToast(`Enviando mídia... ${Math.round(ratio * 100)}%`);
                });
            } catch (_) {
                break;
            }
        }
    } finally {
        flushingPeers.delete(peerId);
        setToast('');
    }
}

async function queueAndSendMessage(kind, payloadFields) {
    if (!activePeerId || !keyBundle) return;
    const targetContact = findContact(activePeerId);
    if (targetContact && targetContact.status === 'blocked') {
        setToast('Contato bloqueado. Desbloqueie para enviar.');
        setTimeout(() => setToast(''), 2500);
        return;
    }
    ensureContactInWallet(activePeerId);
    const peerPubKey = await resolvePeerPublicKey(activePeerId);
    const msgId = generateMsgId();
    const createdAt = Date.now();

    const clearPayload = { kind, createdAt, ...payloadFields };
    const envelope = await AuthChainClient.encryptE2EE({
        myPrivateKeyJwk: keyBundle.privateKeyJwk,
        mySigningKey: keyBundle.signingKey,
        peerPublicKey: peerPubKey,
        data: clearPayload
    });

    await WalletStore.messages.save({
        msgId,
        peerId: activePeerId,
        direction: 'out',
        kind,
        text: payloadFields.text || '',
        dataUrl: payloadFields.dataUrl || '',
        fileName: payloadFields.fileName || '',
        createdAt,
        acked: false
    });

    await WalletStore.outbox.add({
        msgId,
        toId: activePeerId,
        kind,
        createdAt,
        envelope
    });

    await renderContactsSidebar();
    await renderThread();

    // Envio feito por você: desce até a mensagem enviada, mesmo se estava lendo o histórico
    const ownList = document.getElementById('messagesList');
    if (ownList) {
        ownList.scrollTop = ownList.scrollHeight;
        unreadBelow = 0;
        updateJumpButton();
    }

    if (client && client.isPeerOpen(activePeerId)) {
        await flushOutboxForPeer(activePeerId);
    } else if (client && client.isConnected()) {
        client.checkPresence([activePeerId]);
        await maybeConnectToPeer(activePeerId, { force: true }).catch(() => {});
    } else {
        scheduleReconnect(true);
    }
}

async function initiateCallToPeer(targetId) {
    const profPkg = await WalletStore.buildSignedProfilePackage(
        keyBundle.signingKey,
        wallet,
        ['nickname', 'avatar'],
        'authchain-p2p'
    );
    client.sendCallRequest(targetId, {
        profile: profPkg.filteredProfile,
        profileText: profPkg.profileText,
        profileSignature: profPkg.profileSignature
    });
}

async function maybeConnectToPeer(targetId, { force = false } = {}) {
    if (!targetId || !WalletStore.isValidHexId(targetId)) return;
    const normId = targetId.toLowerCase();
    const blockedContact = findContact(normId);
    if (blockedContact && blockedContact.status === 'blocked') return;
    if (!wallet.identity || normId === wallet.identity.id) return;
    if (!client || !client.isConnected() || !keyBundle) return;
    if (client.isPeerOpen(normId)) return;

    const lastTry = lastCallAttemptAt.get(normId) || 0;
    if (!force && (Date.now() - lastTry) < 3500) {
        return;
    }
    lastCallAttemptAt.set(normId, Date.now());
    await initiateCallToPeer(normId);
}

async function syncContactsPresence() {
    if (!client || !client.isConnected() || !wallet.identity) return;
    const acceptedIds = (wallet.contacts || [])
        .filter(c => c.status !== 'blocked')
        .map(c => c.id);
    const outboxItems = await WalletStore.outbox.list().catch(() => []);
    const outboxIds = outboxItems.map(item => item.toId);
    const ids = Array.from(new Set([
        ...acceptedIds,
        ...outboxIds,
        ...(activePeerId ? [activePeerId] : [])
    ])).filter(id => WalletStore.isValidHexId(id) && id !== wallet.identity.id);

    if (ids.length) {
        client.checkPresence(ids);
    }
}

async function connectSignalingClient() {
    if (!client || !keyBundle || !wallet.identity || isManuallyLocked) return false;
    await client.connect({
        id: wallet.identity.id,
        privateKey: keyBundle.signingKey,
        announcePresence: Boolean(wallet.settings && wallet.settings.announcePresence)
    });
    reconnectAttempt = 0;
    isReconnecting = false;
    syncSelfStatusUI();
    await syncContactsPresence();
    return true;
}

function scheduleReconnect(immediate = false) {
    if (isManuallyLocked || !keyBundle || !client) return;
    if (client.isConnected()) return;
    if (reconnectTimer) {
        if (!immediate) return;
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    isReconnecting = true;
    syncSelfStatusUI();
    const delay = immediate ? 150 : Math.min(15000, 1200 * Math.pow(2, reconnectAttempt));
    reconnectTimer = setTimeout(async () => {
        reconnectTimer = null;
        if (isManuallyLocked || !keyBundle || !client || client.isConnected()) {
            isReconnecting = false;
            syncSelfStatusUI();
            return;
        }
        try {
            await connectSignalingClient();
        } catch (_) {
            reconnectAttempt = Math.min(reconnectAttempt + 1, 4);
            scheduleReconnect(false);
        }
    }, delay);
}

async function enterMessengerWithBundle(bundle) {
    isManuallyLocked = false;
    keyBundle = bundle;
    activeNodeUrl = await WalletStore.resolveNodeUrl();
    const wsUrl = activeNodeUrl.replace(/^http/i, 'ws') + '/signaling';

    if (client) {
        try { client.disconnect(); } catch (_) {}
    }

    client = new AuthChainClient({
        serverUrl: activeNodeUrl,
        wsUrl,
        onPresenceUpdate: async ({ id, online }) => {
            if (!WalletStore.isValidHexId(id)) return;
            const normId = id.toLowerCase();
            peerPresence.set(normId, Boolean(online));
            renderContactsSidebar();
            if (activePeerId === normId) renderThread();
            const contact = findContact(normId);
            if (online && (!contact || contact.status !== 'blocked')) {
                const items = await WalletStore.outbox.list().catch(() => []);
                const shouldConnect = activePeerId === normId || items.some(o => o.toId === normId);
                if (shouldConnect && !client.isPeerOpen(normId)) {
                    maybeConnectToPeer(normId).catch(() => {});
                }
            }
        },
        onPresenceSnapshot: async (snap) => {
            const onlineIds = [];
            Object.entries(snap || {}).forEach(([id, on]) => {
                if (WalletStore.isValidHexId(id)) {
                    const normId = id.toLowerCase();
                    const isOn = Boolean(on);
                    peerPresence.set(normId, isOn);
                    if (isOn) onlineIds.push(normId);
                }
            });
            renderContactsSidebar();
            renderThread();

            const items = await WalletStore.outbox.list().catch(() => []);
            for (const normId of onlineIds) {
                const contact = findContact(normId);
                if (contact && contact.status === 'blocked') continue;
                const shouldConnect = normId === activePeerId || items.some(o => o.toId === normId);
                if (shouldConnect && !client.isPeerOpen(normId)) {
                    maybeConnectToPeer(normId).catch(() => {});
                }
            }
        },
        onCallRequest: async (req) => {
            if (!req || !WalletStore.isValidHexId(req.from)) return;
            const fromId = req.from.toLowerCase();
            const existing = findContact(fromId);
            if (existing && existing.status === 'blocked') {
                client.rejectCall(fromId, 'blocked');
                return;
            }
            peerPresence.set(fromId, true);
            try {
                const peerPub = await resolvePeerPublicKey(fromId);
                let verifiedNick = (existing && existing.nickname) || `Contato ${fromId.slice(0, 6)}`;
                let verifiedAvatar = (existing && existing.avatar) || '';
                if (req.profileText && req.profileSignature) {
                    const ok = await AuthChainClient.verifyPayload(peerPub, req.profileText, req.profileSignature);
                    if (ok) {
                        const parsed = JSON.parse(req.profileText);
                        if (parsed && parsed.profile && (!parsed.id || String(parsed.id).toLowerCase() === fromId)) {
                            verifiedNick = WalletStore.cleanText(parsed.profile.nickname || '', 80) || verifiedNick;
                            verifiedAvatar = WalletStore.sanitizeAvatarUrl(parsed.profile.avatar || '') || verifiedAvatar;
                        }
                    }
                }
                if (existing && existing.status === 'accepted') {
                    await applyPeerProfile(fromId, req).catch(() => {});
                    client.acceptCall(fromId, await buildOwnProfilePayload());
                    renderContactsSidebar();
                    if (activePeerId === fromId) renderThread();
                    return;
                }
                pendingIncomingCall = {
                    id: fromId,
                    x: peerPub.x,
                    y: peerPub.y,
                    nickname: verifiedNick,
                    avatar: verifiedAvatar
                };
                document.getElementById('incomingCallText').textContent = `${verifiedNick} quer conversar com você.`;
                document.getElementById('incomingCallBanner').classList.remove('hidden');
            } catch (_) {}
        },
        onCallAccept: async (payload) => {
            const from = payload && payload.from;
            if (!WalletStore.isValidHexId(from)) return;
            const fromId = from.toLowerCase();
            peerPresence.set(fromId, true);
            try {
                await applyPeerProfile(fromId, payload);
            } catch (_) {}
            renderContactsSidebar();
            if (activePeerId === fromId) renderThread();
            try {
                await client.connectToPeer(fromId);
            } catch (_) {}
        },
        onDataChannelOpen: async (peerId) => {
            peerPresence.set(peerId.toLowerCase(), true);
            renderContactsSidebar();
            renderThread();
            try {
                const ownProfile = await buildOwnProfilePayload();
                if (ownProfile.profileText) {
                    await client.sendChunkedEnvelope(peerId, { type: 'profile', ...ownProfile });
                }
            } catch (_) {}
            await flushOutboxForPeer(peerId);
        },
        onDataChannelClose: () => {
            renderContactsSidebar();
            renderThread();
        },
        onDisconnect: () => {
            syncSelfStatusUI();
            renderContactsSidebar();
            renderThread();
            scheduleReconnect(false);
        },
        onDataMessage: async (peerId, msg) => {
            if (!msg || typeof msg !== 'object' || !WalletStore.isValidHexId(peerId)) return;
            const normPeer = peerId.toLowerCase();
            const existingContact = findContact(normPeer);
            if (existingContact && existingContact.status === 'blocked') return;

            if (msg.type === 'ack' && typeof msg.msgId === 'string' && msg.msgId.length <= 128) {
                const all = await WalletStore.messages.listAll();
                const found = all.find(m => m.msgId === msg.msgId && m.peerId === normPeer && m.direction === 'out');
                if (found) {
                    await WalletStore.outbox.remove(msg.msgId);
                    found.acked = true;
                    await WalletStore.messages.save(found);
                    if (activePeerId === normPeer) renderThread();
                }
                return;
            }

            if (msg.type === 'profile') {
                try {
                    const applied = await applyPeerProfile(normPeer, msg);
                    if (applied) {
                        await renderContactsSidebar();
                        if (activePeerId === normPeer) renderThread();
                    }
                } catch (_) {}
                return;
            }

            if (msg.type === 'e2ee-msg' && msg.envelope && typeof msg.msgId === 'string' && msg.msgId.length > 0 && msg.msgId.length <= 128) {
                const scopedMsgId = `in_${normPeer}_${msg.msgId}`;
                if (processedInboundIds.has(scopedMsgId)) return;
                try {
                    const peerPub = await resolvePeerPublicKey(normPeer);
                    const plainText = await AuthChainClient.decryptE2EE({
                        myPrivateKeyJwk: keyBundle.privateKeyJwk,
                        peerPublicKey: peerPub,
                        envelope: msg.envelope
                    });
                    const clear = JSON.parse(plainText);
                    if (!clear || typeof clear !== 'object') return;

                    const allowedKinds = new Set(['text', 'audio', 'video', 'file']);
                    const kind = allowedKinds.has(clear.kind) ? clear.kind : 'text';
                    const safeDataUrl = kind === 'text' ? '' : WalletStore.sanitizeMediaDataUrl(clear.dataUrl || '', kind);
                    const safeFileName = WalletStore.sanitizeFileName(clear.fileName || '', 'arquivo');

                    processedInboundIds.add(scopedMsgId);
                    ensureContactInWallet(normPeer, { x: peerPub.x, y: peerPub.y });
                    await WalletStore.messages.save({
                        msgId: scopedMsgId,
                        peerId: normPeer,
                        direction: 'in',
                        kind,
                        text: typeof clear.text === 'string' ? clear.text.slice(0, 16000) : '',
                        dataUrl: safeDataUrl,
                        fileName: safeFileName,
                        createdAt: Number.isFinite(clear.createdAt) ? clear.createdAt : Date.now(),
                        acked: true
                    });
                    if (client.isPeerOpen(normPeer)) {
                        client.sendData(normPeer, { type: 'ack', msgId: msg.msgId });
                    }
                    await renderContactsSidebar();
                    if (!activePeerId) selectPeer(normPeer);
                    else if (activePeerId === normPeer) renderThread();
                } catch (_) {
                    setToast('Não foi possível ler uma mensagem recebida.');
                    setTimeout(() => setToast(''), 3000);
                }
            }
        }
    });

    const selfName = (wallet.profile && wallet.profile.nickname) || 'Minha conta';
    document.getElementById('selfHeaderInfo').textContent = selfName;
    setAvatarContent(document.getElementById('selfAvatarBox'), wallet.profile && wallet.profile.avatar, selfName);
    document.getElementById('unlockGate').classList.add('hidden');
    document.getElementById('chatWorkspace').classList.remove('hidden');
    syncPresenceButton();

    const acceptedContacts = (wallet.contacts || []).filter(c => c.status !== 'blocked');
    await renderContactsSidebar();
    if (activePeerId) {
        selectPeer(activePeerId);
    } else if (acceptedContacts.length && !(window.matchMedia && window.matchMedia('(max-width: 820px)').matches)) {
        selectPeer(acceptedContacts[0].id);
    } else {
        await renderThread();
    }

    try {
        await connectSignalingClient();
    } catch (_) {
        scheduleReconnect(false);
    }

    if (presenceIntervalId) clearInterval(presenceIntervalId);
    presenceIntervalId = setInterval(() => {
        if (document.visibilityState === 'visible' && keyBundle && !isManuallyLocked) {
            if (!client || !client.isConnected()) {
                scheduleReconnect(true);
            } else {
                syncContactsPresence();
            }
        }
    }, 12000);
}

async function tryGetStorageHandle() {
    if (typeof document.requestStorageAccess !== 'function') {
        return null;
    }
    try {
        const handle = await document.requestStorageAccess({ localStorage: true, indexedDB: true });
        if (handle && handle.localStorage && handle.indexedDB) {
            return handle;
        }
    } catch (err) {
        if (err && err.name === 'NotAllowedError') {
            return { denied: true };
        }
    }
    try {
        const handle = await document.requestStorageAccess({ all: true });
        if (handle && handle.localStorage && handle.indexedDB) {
            return handle;
        }
    } catch (err) {
        if (err && err.name === 'NotAllowedError') {
            return { denied: true };
        }
    }
    return null;
}

function isCrossOriginEmbedded() {
    if (!isEmbedded) return false;
    try {
        return window.top.location.origin !== window.location.origin;
    } catch (_) {
        return true;
    }
}

function triggerPopoutMessenger() {
    const target = activePeerId || initialTargetId || '';
    if (validatedHostOrigin && window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'AUTHCHAIN_CHAT_POPOUT', targetId: target }, validatedHostOrigin);
        return;
    }
    const q = target ? `?to=${encodeURIComponent(target)}` : '';
    window.open(`./chat.html${q}`, 'authchain_messenger');
}

function showEmbedAccessPrompt(canRequestAccess) {
    document.getElementById('unlockGate').classList.remove('hidden');
    document.getElementById('unlockForm').classList.add('hidden');
    document.getElementById('noWalletMsg').classList.add('hidden');
    const gate = document.getElementById('embedAccessGate');
    const desc = document.getElementById('embedAccessDesc');
    const grantBtn = document.getElementById('btnGrantStorageAccess');
    gate.classList.remove('hidden');
    if (canRequestAccess) {
        desc.textContent = 'Toque abaixo para conectar sua carteira AuthChainJS e carregar suas conversas neste site com segurança.';
        grantBtn.classList.remove('hidden');
        grantBtn.disabled = false;
    } else {
        desc.textContent = 'Este navegador bloqueia o acesso à carteira dentro de outros sites. Abra o mensageiro em aba própria para usar sua carteira e conversas.';
        grantBtn.classList.add('hidden');
    }
}

async function bootMessenger({ skipEmbedCheck = false } = {}) {
    if (!skipEmbedCheck && isCrossOriginEmbedded()) {
        let silentGranted = false;
        if (navigator.permissions && typeof navigator.permissions.query === 'function') {
            try {
                const perm = await navigator.permissions.query({ name: 'storage-access' });
                if (perm && perm.state === 'granted') {
                    const handle = await tryGetStorageHandle();
                    if (handle && handle.localStorage && handle.indexedDB) {
                        WalletStore.setStorageBackend({ localStorage: handle.localStorage, indexedDB: handle.indexedDB });
                        silentGranted = true;
                    }
                }
            } catch (_) {}
        }
        if (!silentGranted) {
            const canReq = typeof document.requestStorageAccess === 'function';
            const currentWallet = WalletStore.loadWallet();
            if (canReq || !currentWallet.identity) {
                showEmbedAccessPrompt(canReq);
                return;
            }
        }
    }

    wallet = WalletStore.loadWallet();
    if (!wallet.identity || !wallet.encryptedPrivateKey) {
        document.getElementById('unlockGate').classList.remove('hidden');
        document.getElementById('noWalletMsg').classList.remove('hidden');
        document.getElementById('unlockForm').classList.add('hidden');
        document.getElementById('embedAccessGate').classList.add('hidden');
        return;
    }
    document.getElementById('embedAccessGate').classList.add('hidden');
    document.getElementById('noWalletMsg').classList.add('hidden');
    document.getElementById('unlockForm').classList.remove('hidden');

    const nick = (wallet.profile && wallet.profile.nickname) || 'Sua conta está pronta';
    document.getElementById('unlockIdentityName').textContent = nick;
    setAvatarContent(document.getElementById('unlockAvatarBox'), wallet.profile && wallet.profile.avatar, nick);
    syncPresenceButton();
    if (initialTargetId) {
        document.getElementById('quickPeerId').value = initialTargetId;
    }

    // Auto-enter if already unlocked/logged in during this browser session
    const cachedBundle = typeof WalletStore.loadSessionKeys === 'function'
        ? await WalletStore.loadSessionKeys(wallet.identity.id).catch(() => null)
        : null;
    if (cachedBundle && cachedBundle.signingKey && cachedBundle.privateKeyJwk) {
        try {
            await enterMessengerWithBundle(cachedBundle);
            return;
        } catch (_) {
            // Fall back to passphrase screen if connection failed
        }
    }

    document.getElementById('unlockGate').classList.remove('hidden');
}

document.getElementById('btnGrantStorageAccess').addEventListener('click', async () => {
    const btn = document.getElementById('btnGrantStorageAccess');
    btn.disabled = true;
    const handle = await tryGetStorageHandle();
    if (handle && handle.localStorage && handle.indexedDB) {
        if (typeof WalletStore.setStorageBackend === 'function') {
            WalletStore.setStorageBackend({ localStorage: handle.localStorage, indexedDB: handle.indexedDB });
        }
        await bootMessenger({ skipEmbedCheck: true });
        return;
    }
    showEmbedAccessPrompt(false);
});

document.getElementById('btnPopoutMessenger').addEventListener('click', () => {
    triggerPopoutMessenger();
});

if (validatedHostOrigin) {
    window.addEventListener('message', (event) => {
        if (event.origin !== validatedHostOrigin || event.source !== window.parent) return;
        const msg = event.data;
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'AUTHCHAIN_SELECT_PEER' && WalletStore.isValidHexId(msg.peerId)) {
            const targetId = msg.peerId.toLowerCase();
            activePeerId = targetId;
            if (wallet && wallet.identity && keyBundle) {
                selectPeer(targetId);
            }
        }
    });
}

bootMessenger();

document.getElementById('unlockForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = document.getElementById('btnUnlockChat');
    const passEl = document.getElementById('chatPassphrase');
    const pass = passEl.value;
    if (!pass) {
        showUnlockNotice('Digite sua passphrase para entrar.', 'error');
        return;
    }

    btn.disabled = true;
    showUnlockNotice('Conectando...', 'info');
    try {
        const bundle = await AuthChainClient.unlockKeyBundle(wallet.encryptedPrivateKey, pass);
        passEl.value = '';
        if (typeof WalletStore.saveSessionKeys === 'function') {
            await WalletStore.saveSessionKeys(wallet.identity.id, bundle).catch(() => {});
        }
        await enterMessengerWithBundle(bundle);
    } catch (_) {
        btn.disabled = false;
        showUnlockNotice('Passphrase incorreta ou erro ao conectar.', 'error');
    }
});

document.getElementById('btnLockChat').onclick = async () => {
    isManuallyLocked = true;
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    if (presenceIntervalId) {
        clearInterval(presenceIntervalId);
        presenceIntervalId = null;
    }
    if (typeof WalletStore.clearSessionKeys === 'function') {
        await WalletStore.clearSessionKeys().catch(() => {});
    }
    if (client) {
        try { client.disconnect(); } catch (_) {}
        client = null;
    }
    keyBundle = null;
    setEmojiPopupOpen(false);
    document.getElementById('chatWorkspace').classList.add('hidden');
    document.getElementById('unlockNotice').classList.add('hidden');
    document.getElementById('btnUnlockChat').disabled = false;
    document.getElementById('unlockGate').classList.remove('hidden');
};

document.getElementById('btnPresenceToggle').onclick = () => {
    const nextVisible = !(wallet.settings && wallet.settings.announcePresence);
    wallet.settings.announcePresence = nextVisible;
    wallet.settings.hidePresence = !nextVisible;
    WalletStore.saveWallet(wallet);
    syncPresenceButton();
    if (client && client.isConnected()) {
        client.setPresence(nextVisible);
    }
    setToast(nextVisible ? 'Status online visível' : 'Modo discreto (invisível)');
    setTimeout(() => setToast(''), 2000);
};

function handleReturnToForeground() {
    if (!keyBundle || isManuallyLocked) return;
    if (!client || !client.isConnected()) {
        scheduleReconnect(true);
        return;
    }
    client.setPresence(Boolean(wallet.settings && wallet.settings.announcePresence));
    syncSelfStatusUI();
    syncContactsPresence();
}

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
        handleReturnToForeground();
    }
});
window.addEventListener('focus', handleReturnToForeground);
window.addEventListener('online', handleReturnToForeground);

document.getElementById('btnToggleNewChat').onclick = () => {
    const form = document.getElementById('newChatForm');
    form.classList.toggle('hidden');
    if (!form.classList.contains('hidden')) {
        document.getElementById('quickPeerId').focus();
    }
};

document.getElementById('contactFilterInput').addEventListener('input', (e) => {
    filterQuery = e.target.value || '';
    renderContactsSidebar();
});

document.getElementById('btnBackToList').onclick = () => {
    setEmojiPopupOpen(false);
    document.getElementById('chatWorkspace').setAttribute('data-mobile-view', 'list');
};

document.getElementById('newChatForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const targetId = document.getElementById('quickPeerId').value.trim().toLowerCase();
    if (!WalletStore.isValidHexId(targetId)) {
        setToast('Cole um identificador válido para iniciar a conversa.');
        setTimeout(() => setToast(''), 2500);
        return;
    }
    if (wallet.identity && targetId === wallet.identity.id) {
        setToast('Esse é o seu próprio ID. Cole o ID do outro usuário.');
        setTimeout(() => setToast(''), 2800);
        return;
    }
    try {
        const pub = await resolvePeerPublicKey(targetId);
        ensureContactInWallet(targetId, pub);
        document.getElementById('quickPeerId').value = '';
        document.getElementById('newChatForm').classList.add('hidden');
        selectPeer(targetId);
        await maybeConnectToPeer(targetId, { force: true }).catch(() => {});
    } catch (err) {
        setToast(err.message || 'Contato não encontrado.');
        setTimeout(() => setToast(''), 2500);
    }
});

document.getElementById('btnAcceptAdd').onclick = async () => {
    if (!pendingIncomingCall) return;
    const c = pendingIncomingCall;
    const idx = wallet.contacts.findIndex(x => x.id === c.id);
    const entry = { ...c, status: 'accepted', addedAt: new Date().toISOString() };
    if (idx >= 0) wallet.contacts[idx] = { ...wallet.contacts[idx], ...entry };
    else wallet.contacts.push(entry);
    WalletStore.saveWallet(wallet);
    document.getElementById('incomingCallBanner').classList.add('hidden');
    if (client && client.isConnected()) {
        client.acceptCall(c.id, await buildOwnProfilePayload());
    } else {
        scheduleReconnect(true);
    }
    selectPeer(c.id);
    pendingIncomingCall = null;
};

document.getElementById('btnRejectBlock').onclick = () => {
    if (!pendingIncomingCall) return;
    const c = pendingIncomingCall;
    const idx = wallet.contacts.findIndex(x => x.id === c.id);
    const entry = { ...c, status: 'blocked', addedAt: new Date().toISOString() };
    if (idx >= 0) wallet.contacts[idx] = { ...wallet.contacts[idx], ...entry };
    else wallet.contacts.push(entry);
    WalletStore.saveWallet(wallet);
    document.getElementById('incomingCallBanner').classList.add('hidden');
    client.rejectCall(c.id, 'blocked');
    pendingIncomingCall = null;
    renderContactsSidebar();
};

// Emoji picker popup wiring
document.getElementById('emojiPickerPopup').addEventListener('click', (e) => {
    e.stopPropagation();
});

document.getElementById('btnEmojiPicker').addEventListener('click', (e) => {
    e.stopPropagation();
    const popup = document.getElementById('emojiPickerPopup');
    setEmojiPopupOpen(popup.classList.contains('hidden'));
});

document.getElementById('emojiSearchInput').addEventListener('input', () => {
    renderEmojiPopup();
});

document.addEventListener('click', (e) => {
    const popup = document.getElementById('emojiPickerPopup');
    const btn = document.getElementById('btnEmojiPicker');
    if (!popup.classList.contains('hidden') && !popup.contains(e.target) && !btn.contains(e.target)) {
        setEmojiPopupOpen(false);
    }
});

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        setEmojiPopupOpen(false);
    }
});

document.getElementById('msgInput').addEventListener('input', () => {
    autoSizeComposer();
    syncComposerActionButtons();
});

document.getElementById('btnSendText').onclick = async () => {
    const input = document.getElementById('msgInput');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    autoSizeComposer();
    syncComposerActionButtons();
    setEmojiPopupOpen(false);
    await queueAndSendMessage('text', { text });
};

document.getElementById('msgInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (!document.getElementById('btnSendText').disabled) {
            document.getElementById('btnSendText').click();
        }
    }
});

document.getElementById('mediaFileInput').onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const kind = file.type.startsWith('audio/') ? 'audio' : (file.type.startsWith('video/') ? 'video' : 'file');
    const dataUrl = await new Promise((res, rej) => {
        const r = new FileReader();
        r.onload = () => res(r.result);
        r.onerror = rej;
        r.readAsDataURL(file);
    });
    if (!WalletStore.sanitizeMediaDataUrl(dataUrl, kind)) {
        setToast('Formato de arquivo não suportado.');
        setTimeout(() => setToast(''), 2500);
        e.target.value = '';
        return;
    }
    await queueAndSendMessage(kind, {
        dataUrl,
        fileName: WalletStore.sanitizeFileName(file.name, 'arquivo'),
        mimeType: file.type
    });
    e.target.value = '';
};

document.getElementById('btnRecordAudio').onclick = async () => {
    const btn = document.getElementById('btnRecordAudio');
    if (mediaRecorder && mediaRecorder.state === 'recording') {
        mediaRecorder.stop();
        btn.classList.remove('recording');
        btn.title = 'Gravar áudio';
        setToast('');
        syncComposerActionButtons();
        return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setToast('Microfone indisponível neste navegador.');
        setTimeout(() => setToast(''), 2500);
        return;
    }
    try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
        recordedChunks = [];
        const recOptions = { audioBitsPerSecond: 24000 };
        if (window.MediaRecorder && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported('audio/webm;codecs=opus')) {
            recOptions.mimeType = 'audio/webm;codecs=opus';
        }
        mediaRecorder = new MediaRecorder(stream, recOptions);
        mediaRecorder.ondataavailable = (ev) => {
            if (ev.data.size > 0) recordedChunks.push(ev.data);
        };
        mediaRecorder.onstop = async () => {
            stream.getTracks().forEach(t => t.stop());
            const blob = new Blob(recordedChunks, { type: (mediaRecorder && mediaRecorder.mimeType) || 'audio/webm' });
            const dataUrl = await new Promise((res) => {
                const r = new FileReader();
                r.onload = () => res(r.result);
                r.readAsDataURL(blob);
            });
            await queueAndSendMessage('audio', { dataUrl, fileName: `audio-${Date.now()}.webm`, mimeType: blob.type });
            syncComposerActionButtons();
        };
        mediaRecorder.start();
        btn.classList.add('recording');
        btn.title = 'Parar e enviar áudio';
        setToast('Gravando áudio... toque novamente para enviar.');
        syncComposerActionButtons();
    } catch (_) {
        setToast('Não foi possível acessar o microfone.');
        setTimeout(() => setToast(''), 2500);
    }
};
