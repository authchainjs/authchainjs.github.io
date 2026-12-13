/**
 * @file chat/state.js
 * @description Shared messenger state, constants, formatting helpers, and peer/contact utilities.
 * @license The MIT License (MIT) - https://github.com/authchainjs/authchainjs.github.io/blob/master/LICENSE
 * @copyright Copyright (c) 2026 Lauro Moraes - https://github.com/subversivo58
 */

window.name = 'authchain_messenger';

export const urlParams = new URLSearchParams(window.location.search);
const rawTarget = (urlParams.get('to') || '').trim();
export const initialTargetId = WalletStore.isValidHexId(rawTarget) ? rawTarget.toLowerCase() : '';

/**
 * Parse and validate the origin allowed to communicate with the embedded messenger.
 */
export function parseStrictOrigin(raw) {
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

export const isExplicitEmbed = urlParams.get('embed') === '1';
export const isBackgroundMode = isExplicitEmbed && urlParams.get('background') === '1';
export const isEmbedded = isExplicitEmbed || (typeof window !== 'undefined' && window.self !== window.top);
export const validatedHostOrigin = parseStrictOrigin(urlParams.get('hostOrigin') || document.referrer || '');

export const MAX_MEDIA_BYTES = 12 * 1024 * 1024;
export const MAX_TRANSFER_BYTES = 1024 * 1024 * 1024;
export const MEDIA_CRYPTO_BLOCK_BYTES = 256 * 1024;
export const MAX_RAW_IMAGE_BYTES = 30 * 1024 * 1024;
export const THREAD_PAGE_SIZE = 50;
export const JUMP_THRESHOLD_PX = 80;

export const CLOCK_ICON_SVG = '<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 18a8 8 0 1 1 0-16 8 8 0 0 1 0 16zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z"/></svg>';
export const SHARE_ICON_SVG = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M18 16.08c-.76 0-1.44.3-1.96.77L8.91 12.7c.05-.23.09-.46.09-.7s-.04-.47-.09-.7l7.05-4.11c.54.5 1.25.81 2.04.81 1.66 0 3-1.34 3-3s-1.34-3-3-3-3 1.34-3 3c0 .24.04.47.09.7L8.04 9.81C7.5 9.31 6.79 9 6 9c-1.66 0-3 1.34-3 3s1.34 3 3 3c.79 0 1.5-.31 2.04-.81l7.12 4.16c-.05.21-.08.43-.08.65 0 1.61 1.31 2.92 2.92 2.92s2.92-1.31 2.92-2.92-1.31-2.92-2.92-2.92z"/></svg>';
export const MIC_ICON_SVG = '<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path fill="#53bdeb" d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2z"/></svg>';

export const TAB_ID = `tab_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
export const syncChannel = typeof BroadcastChannel !== 'undefined'
  ? new BroadcastChannel('authchain_messenger_sync')
  : null;

export const state = {
  wallet: WalletStore.loadWallet(),
  keyBundle: null,
  client: null,
  activeNodeUrl: '',
  activePeerId: initialTargetId || '',
  voiceCall: null,
  voiceCallTimer: null,
  voiceCallStartedAt: 0,
  localTypingPeerId: '',
  localTypingLastSentAt: 0,
  localTypingIdleTimer: null,
  outboxPeerIds: new Set(),
  cachesHydrated: false,
  pendingIncomingCall: null,
  mediaRecorder: null,
  recordedChunks: [],
  filterQuery: '',
  isManuallyLocked: false,
  isReconnecting: false,
  reconnectAttempt: 0,
  reconnectTimer: null,
  presenceIntervalId: null,
  sessionSupersededByOtherTab: false,
  isWidgetHostVisible: !isBackgroundMode,
  lastReportedUnreadCount: -1,
  activeOverlayCleanup: null,
  renderedPeerId: null,
  unreadBelow: 0,
  activeEmojiCat: 'smileys',
  replyTo: null,
  recordingCancelled: false,
  recordTimerInterval: null,
  recordingStartedAt: 0,
  voiceMinimized: false,
  voiceSwappedPip: false
};

export const peerPresence = new Map();
export const tempTrustedKeys = new Map();
export const processedInboundIds = new Set();
export const finalizingInboundMedia = new Set();
export const lastCallAttemptAt = new Map();
export const pendingDialTimers = new Map();
export const flushingPeers = new Set();
export const lastMsgByPeer = new Map();
export const unreadCountByPeer = new Map();
export const threadMessagesCache = new Map();
export const pinnedMessagesByPeer = new Map();
export const threadHasMoreByPeer = new Map();
export const loadingOlderPeers = new Set();
export const activeObjectUrls = new Map();
export const ephemeralEncryptedMedia = new Map();
export const peerTypingState = new Map();
export const pendingReadReceipts = new Map();
export const renderedBubbles = new Map();

/**
 * Cross-module action registry populated by main.js to avoid circular ES module imports.
 */
export const actions = {
  renderContactsSidebar: async () => {},
  renderThread: async () => {},
  selectPeer: () => {},
  maybeConnectToPeer: async () => {},
  scheduleReconnect: () => {},
  reclaimSessionInThisTab: async () => {},
  startVoiceCall: async () => {},
  openContactInfo: () => {},
  openSharedContact: () => {},
  openNewConversationModal: () => {},
  setEmojiPopupOpen: () => {},
  flushOutboxForPeer: async () => {},
  enterMessengerWithBundle: async () => {},
  queueAndSendMessage: async () => {},
  setMessageReaction: async () => {},
  setMessagePinned: async () => {},
  handleVoiceSignal: async () => {},
  finishVoiceCall: async () => {}
};

export function getActiveLocalStorage() {
  if (typeof WalletStore.getStorageBackend === 'function') {
    const backend = WalletStore.getStorageBackend();
    if (backend && backend.localStorage) return backend.localStorage;
  }
  return typeof localStorage !== 'undefined' ? localStorage : null;
}

export function generateMsgId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `m_${crypto.randomUUID()}`;
  }
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `m_${Date.now()}_${hex}`;
}

export function formatShortTime(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function formatAudioTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const s = Math.floor(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function formatCallDuration(totalSeconds) {
  const safe = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0
    ? String(hours).padStart(2, '0') + ':' + mm + ':' + ss
    : mm + ':' + ss;
}

export function formatVideoFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  return (bytes / 1048576).toLocaleString('en-US', {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1
  }) + ' MB';
}

export function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

export function estimateDataUrlSize(dataUrl) {
  if (typeof dataUrl !== 'string') return 0;
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return 0;
  const header = dataUrl.slice(0, comma);
  const payload = dataUrl.slice(comma + 1);
  if (/;base64/i.test(header)) {
    const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
    return Math.max(0, Math.floor(payload.length * 3 / 4) - padding);
  }
  try {
    return new TextEncoder().encode(decodeURIComponent(payload)).length;
  } catch (_) {
    return 0;
  }
}

export function showUnlockNotice(msg, kind = 'info') {
  const el = document.getElementById('unlockNotice');
  el.textContent = msg;
  el.className = `notice ${kind === 'ok' ? 'ok' : (kind === 'error' ? 'error' : '')}`;
  el.classList.remove('hidden');
}

export function setToast(msg) {
  const el = document.getElementById('transferStatus');
  if (!msg) {
    el.textContent = '';
    el.classList.add('hidden');
  } else {
    el.textContent = msg;
    el.classList.remove('hidden');
  }
}

export function setAvatarContent(boxEl, avatarUrl, fallbackText) {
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

export function findContact(id) {
  return (state.wallet.contacts || []).find(c => c.id === id) || null;
}

export function recordPeerActivity(peerId, activityAt = Date.now()) {
  const normalizedId = String(peerId || '').toLowerCase();
  const contact = findContact(normalizedId);
  const timestamp = Number.isFinite(activityAt) && activityAt > 0 ? activityAt : Date.now();
  if (!contact || contact.status === 'blocked' || timestamp <= (Number(contact.lastActivityAt) || 0)) return;
  contact.lastActivityAt = timestamp;
  WalletStore.saveWallet(state.wallet);
}

export function isSelfConversation(peerId = state.activePeerId) {
  const ownId = String(state.wallet && state.wallet.identity && state.wallet.identity.id || '').toLowerCase();
  return Boolean(ownId && WalletStore.isValidHexId(peerId) && String(peerId).toLowerCase() === ownId);
}

export function ensureContactInWallet(peerId, extra = {}) {
  if (!WalletStore.isValidHexId(peerId)) return;
  const normId = peerId.toLowerCase();
  state.wallet = WalletStore.loadWallet();
  const idx = state.wallet.contacts.findIndex(c => c.id === normId);
  if (idx === -1) {
    const rawLinks = extra.links && typeof extra.links === 'object' ? extra.links : {};
    state.wallet.contacts.push({
      id: normId,
      x: extra.x || '',
      y: extra.y || '',
      nickname: WalletStore.cleanText(extra.nickname || '', 80) || `Contact ${normId.slice(0, 6)}`,
      avatar: WalletStore.sanitizeAvatarUrl(extra.avatar || ''),
      bio: WalletStore.cleanText(extra.bio || '', 300),
      publicEmail: WalletStore.cleanText(extra.publicEmail || '', 120),
      links: {
        website: WalletStore.sanitizeHttpUrl(rawLinks.website || '', 256),
        github: WalletStore.sanitizeHttpUrl(rawLinks.github || '', 256),
        social: WalletStore.sanitizeHttpUrl(rawLinks.social || '', 256)
      },
      pinned: false,
      pinnedAt: 0,
      notes: '',
      status: 'accepted',
      addedAt: new Date().toISOString()
    });
    WalletStore.saveWallet(state.wallet);
  } else if (extra.x && extra.y && (!state.wallet.contacts[idx].x || !state.wallet.contacts[idx].y)) {
    state.wallet.contacts[idx].x = extra.x;
    state.wallet.contacts[idx].y = extra.y;
    WalletStore.saveWallet(state.wallet);
  }
}

export async function resolvePeerPublicKey(peerId) {
  if (!WalletStore.isValidHexId(peerId)) {
    throw new Error('Invalid contact identifier.');
  }
  const normalizedId = peerId.toLowerCase();
  if (isSelfConversation(normalizedId)) {
    const identity = state.wallet && state.wallet.identity;
    if (identity && typeof identity.x === 'string' && typeof identity.y === 'string') {
      return { x: identity.x, y: identity.y };
    }
    throw new Error('The local identity public key is unavailable.');
  }
  const contact = findContact(normalizedId);
  if (contact && contact.x && contact.y) {
    return { x: contact.x, y: contact.y };
  }
  const temp = tempTrustedKeys.get(normalizedId);
  if (temp && temp.x && temp.y) {
    return { x: temp.x, y: temp.y };
  }
  if (!state.activeNodeUrl) {
    state.activeNodeUrl = await WalletStore.resolveNodeUrl();
  }
  const res = await fetch(`${state.activeNodeUrl}/api/keys/${encodeURIComponent(normalizedId)}`);
  if (!res.ok) throw new Error('Contact not found on the network.');
  const data = await res.json();
  if (!data || !data.publicKey || typeof data.publicKey.x !== 'string' || typeof data.publicKey.y !== 'string') {
    throw new Error('The server returned an invalid public key.');
  }
  if (String(data.id || '').toLowerCase() !== normalizedId) {
    throw new Error('The identity returned by the server does not match the contact.');
  }
  const pub = { x: data.publicKey.x, y: data.publicKey.y };
  tempTrustedKeys.set(normalizedId, pub);
  if (contact && (!contact.x || !contact.y)) {
    contact.x = pub.x;
    contact.y = pub.y;
    WalletStore.saveWallet(state.wallet);
  }
  return pub;
}

export function prefetchContactPublicKeys() {
  const missing = (state.wallet.contacts || []).filter(c => c.status !== 'blocked' && (!c.x || !c.y));
  if (!missing.length) return;
  Promise.allSettled(missing.map(c => resolvePeerPublicKey(c.id))).catch(() => {});
}

export async function buildOwnProfilePayload() {
  try {
    state.wallet = WalletStore.loadWallet();
    const pkg = await WalletStore.buildSignedProfilePackage(
      state.keyBundle.signingKey,
      state.wallet,
      ['nickname', 'avatar', 'bio', 'publicEmail', 'links'],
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

export async function applyPeerProfile(peerId, payload) {
  if (!payload || !payload.profileText || !payload.profileSignature) return null;
  if (!WalletStore.isValidHexId(peerId)) return null;
  const normId = peerId.toLowerCase();
  const peerPub = await resolvePeerPublicKey(normId);
  const ok = await AuthChainClient.verifyPayload(peerPub, payload.profileText, payload.profileSignature);
  if (!ok) return null;
  const parsed = JSON.parse(payload.profileText);
  if (!parsed || !parsed.profile || (parsed.id && String(parsed.id).toLowerCase() !== normId)) return null;
  const rawProf = parsed.profile;
  const nickname = WalletStore.cleanText(rawProf.nickname || '', 80);
  const avatar = WalletStore.sanitizeAvatarUrl(rawProf.avatar || '');
  const hasBio = Object.prototype.hasOwnProperty.call(rawProf, 'bio');
  const bio = hasBio ? WalletStore.cleanText(rawProf.bio || '', 300) : undefined;
  const hasEmail = Object.prototype.hasOwnProperty.call(rawProf, 'publicEmail');
  const publicEmail = hasEmail ? WalletStore.cleanText(rawProf.publicEmail || '', 120) : undefined;
  const hasLinks = Boolean(rawProf.links && typeof rawProf.links === 'object' && !Array.isArray(rawProf.links));
  const links = hasLinks
    ? {
        website: WalletStore.sanitizeHttpUrl(rawProf.links.website || '', 256),
        github: WalletStore.sanitizeHttpUrl(rawProf.links.github || '', 256),
        social: WalletStore.sanitizeHttpUrl(rawProf.links.social || '', 256)
      }
    : undefined;

  state.wallet = WalletStore.loadWallet();
  const idx = state.wallet.contacts.findIndex(c => c.id === normId);
  if (idx >= 0) {
    if (nickname) state.wallet.contacts[idx].nickname = nickname;
    if (avatar) state.wallet.contacts[idx].avatar = avatar;
    if (hasBio) state.wallet.contacts[idx].bio = bio;
    if (hasEmail) state.wallet.contacts[idx].publicEmail = publicEmail;
    if (hasLinks) state.wallet.contacts[idx].links = links;
    WalletStore.saveWallet(state.wallet);
  }
  return { nickname, avatar, bio, publicEmail, links };
}

export function syncCallButtons() {
  const contact = state.activePeerId ? findContact(state.activePeerId) : null;
  const disabled = isSelfConversation() || !contact || contact.status !== 'accepted' || Boolean(state.voiceCall);
  document.getElementById('btnVoiceCall').disabled = disabled;
  document.getElementById('btnVideoCall').disabled = disabled;
}

export function syncComposerActionButtons() {
  const hasTarget = Boolean(state.activePeerId);
  const hasText = document.getElementById('msgInput').value.trim().length > 0;
  const isRecording = Boolean(state.mediaRecorder && state.mediaRecorder.state === 'recording');
  const showSend = hasText && !isRecording;
  const sendButton = document.getElementById('btnSendText');
  const recordButton = document.getElementById('btnRecordAudio');
  sendButton.disabled = !hasTarget || !hasText || isRecording;
  sendButton.hidden = !showSend;
  recordButton.disabled = !hasTarget;
  recordButton.hidden = showSend;
  document.getElementById('btnEmojiPicker').disabled = !hasTarget;
  document.getElementById('attachBtnLabel').classList.toggle('disabled', !hasTarget);
  const cameraButton = document.getElementById('btnOpenCamera');
  const cameraInput = document.getElementById('cameraFileInput');
  if (cameraButton) cameraButton.disabled = !hasTarget;
  if (cameraInput) cameraInput.disabled = !hasTarget;
}

export function syncSelfStatusUI() {
  const el = document.getElementById('selfStatusLine');
  if (!el) return;
  if (state.sessionSupersededByOtherTab) {
    el.textContent = 'Active in another tab';
    el.classList.remove('online');
    el.style.cursor = 'pointer';
    el.title = 'Click to resume the connection in this tab';
    return;
  }
  el.style.cursor = '';
  el.title = '';
  const visible = Boolean(state.wallet.settings && state.wallet.settings.announcePresence);
  const connected = Boolean(state.client && typeof state.client.isConnected === 'function' && state.client.isConnected());
  if (!connected) {
    el.textContent = state.isReconnecting ? 'Reconnecting...' : 'Connecting...';
    el.classList.remove('online');
  } else if (visible) {
    el.textContent = 'Online';
    el.classList.add('online');
  } else {
    el.textContent = 'Stealth mode';
    el.classList.remove('online');
  }
}

export function syncPresenceButton() {
  const active = Boolean(state.wallet.settings && state.wallet.settings.announcePresence);
  const btn = document.getElementById('btnPresenceToggle');
  btn.classList.toggle('active', active);
  btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  btn.title = active ? 'Visible to contacts (online)' : 'Stealth mode (invisible)';
  syncSelfStatusUI();
}

export function syncActivePeerMetaUI() {
  const metaEl = document.getElementById('activePeerMeta');
  if (!metaEl) return;
  if (!state.activePeerId) {
    metaEl.textContent = 'Choose or start a conversation';
    metaEl.classList.remove('typing');
    return;
  }
  if (isSelfConversation()) {
    metaEl.textContent = 'Only visible to you';
    metaEl.classList.remove('typing');
    return;
  }
  const isOpen = state.client && state.client.isPeerOpen(state.activePeerId);
  const isOnline = peerPresence.get(state.activePeerId);
  const typingInfo = peerTypingState.get(state.activePeerId);
  if (isOpen && typingInfo && typingInfo.active) {
    metaEl.textContent = 'typing...';
    metaEl.classList.add('typing');
    return;
  }
  metaEl.classList.remove('typing');
  const cached = threadMessagesCache.get(state.activePeerId) || [];
  const hasPendingOut = outboxPeerIds_has(state.activePeerId) || cached.some(m => m.direction === 'out' && !m.acked);
  if (isOpen) {
    metaEl.textContent = 'connected';
  } else if (isOnline) {
    metaEl.textContent = hasPendingOut ? 'online · connecting...' : 'online';
  } else {
    metaEl.textContent = hasPendingOut ? 'offline · waiting for contact to come online' : 'offline';
  }
}

function outboxPeerIds_has(peerId) {
  return state.outboxPeerIds.has(peerId);
}

export function setTickState(tickEl, acked, read = false) {
  if (!acked) {
    tickEl.className = 'wa-tick pending';
    tickEl.innerHTML = CLOCK_ICON_SVG;
    tickEl.title = 'Sending...';
  } else if (read) {
    tickEl.className = 'wa-tick read';
    tickEl.textContent = '✓✓';
    tickEl.title = 'Read';
  } else {
    tickEl.className = 'wa-tick delivered';
    tickEl.textContent = '✓✓';
    tickEl.title = 'Delivered';
  }
}

export function previewTextForMessage(msg) {
  if (!msg) return 'Tap to chat';
  if (msg.kind === 'audio') return msg.text ? `Audio · ${msg.text}` : 'Audio';
  if (msg.kind === 'video') return msg.text ? `Video · ${msg.text}` : 'Video';
  if (msg.kind === 'file') {
    const label = msg.fileName ? 'File: ' + msg.fileName : 'File';
    return msg.text ? `${label} · ${msg.text}` : label;
  }
  if (msg.kind === 'call') {
    const isVideo = msg.callMediaType === 'video';
    const label = isVideo ? 'Video call' : 'Voice call';
    if (msg.callStatus === 'rejected') return isVideo ? 'Video call declined' : 'Call declined';
    if (msg.callStatus === 'completed') return label + ' · ' + formatCallDuration(msg.durationSeconds);
    if (msg.callStatus === 'no-answer' && msg.direction === 'in') return isVideo ? 'Missed video call' : 'Missed call';
    return msg.direction === 'out' ? `Outgoing ${label.toLowerCase()}` : `Incoming ${label.toLowerCase()}`;
  }
  if (msg.kind === 'contact') return 'Contact shared: ' + (msg.contactName || 'Contact');
  return msg.text || '';
}

export async function computeSafetyCode(peerId) {
  try {
    if (!state.wallet || !state.wallet.identity || !WalletStore.isValidHexId(peerId)) return '';
    const myId = String(state.wallet.identity.id || '').toLowerCase();
    const normPeer = peerId.toLowerCase();
    const myPub = state.keyBundle && state.keyBundle.privateKeyJwk
      ? `${state.keyBundle.privateKeyJwk.x || ''}:${state.keyBundle.privateKeyJwk.y || ''}`
      : `${state.wallet.identity.x || ''}:${state.wallet.identity.y || ''}`;
    const peerPubObj = await resolvePeerPublicKey(normPeer).catch(() => null);
    const peerPub = peerPubObj ? `${peerPubObj.x || ''}:${peerPubObj.y || ''}` : '';
    const pair = [
      `${myId}|${myPub}`,
      `${normPeer}|${peerPub}`
    ].sort();
    const bytes = new TextEncoder().encode(`authchain-safety-v1|${pair[0]}|${pair[1]}`);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const groups = [];
    for (let i = 0; i < 24; i += 2) {
      const val = ((digest[i] << 8) | digest[i + 1]) % 100000;
      groups.push(String(val).padStart(5, '0'));
    }
    return groups.join(' ');
  } catch (_) {
    return '';
  }
}

export function setReplyTo(replyObj) {
  state.replyTo = replyObj && replyObj.msgId ? {
    msgId: String(replyObj.msgId),
    senderName: String(replyObj.senderName || 'Contact').slice(0, 80),
    kind: String(replyObj.kind || 'text'),
    previewText: String(replyObj.previewText || '').slice(0, 220),
    previewMediaUrl: typeof replyObj.previewMediaUrl === 'string' ? replyObj.previewMediaUrl : ''
  } : null;
  const bar = document.getElementById('replyPreviewBar');
  const senderEl = document.getElementById('replyPreviewSender');
  const textEl = document.getElementById('replyPreviewText');
  const closeBtn = document.getElementById('btnCancelReply');
  if (!bar || !senderEl || !textEl || !closeBtn) return;
  const previousTile = bar.querySelector('.wa-reply-media-thumb');
  if (previousTile) previousTile.remove();
  bar.appendChild(closeBtn);
  if (!state.replyTo) {
    senderEl.textContent = '';
    textEl.textContent = '';
    bar.classList.remove('has-media');
    bar.classList.add('hidden');
    return;
  }
  senderEl.textContent = state.replyTo.senderName;
  textEl.textContent = '';
  const mediaKind = state.replyTo.kind === 'video' ? 'video'
    : (state.replyTo.kind === 'file' && state.replyTo.previewMediaUrl ? 'image' : '');
  if (mediaKind) {
    const icon = document.createElement('span');
    icon.className = 'wa-reply-media-label-icon';
    icon.textContent = mediaKind === 'image' ? '▧' : '▶';
    icon.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.textContent = mediaKind === 'image' ? 'Photo' : 'Video';
    textEl.appendChild(icon);
    textEl.appendChild(label);
    const tile = document.createElement('div');
    tile.className = 'wa-reply-media-thumb' + (mediaKind === 'video' ? ' is-video' : ' is-image');
    if (mediaKind === 'image') {
      const image = document.createElement('img');
      image.src = state.replyTo.previewMediaUrl;
      image.alt = 'Quoted photo';
      tile.appendChild(image);
    } else {
      const play = document.createElement('span');
      play.className = 'wa-reply-video-icon';
      play.textContent = '▶';
      tile.appendChild(play);
    }
    tile.appendChild(closeBtn);
    bar.appendChild(tile);
    bar.classList.add('has-media');
  } else {
    textEl.textContent = state.replyTo.previewText;
    bar.insertBefore(closeBtn, bar.querySelector('.wa-reply-bar-content').nextSibling);
    bar.classList.remove('has-media');
  }
  bar.classList.remove('hidden');
  const input = document.getElementById('msgInput');
  if (input && !input.disabled) input.focus();
}

export function clearReplyTo() {
  setReplyTo(null);
}

export function appendBlockedMediaNotice(container, label) {
  const warn = document.createElement('div');
  warn.style.fontSize = '12px';
  warn.style.color = '#64748b';
  warn.textContent = `${label} (media blocked for security)`;
  container.appendChild(warn);
}

export function closeOverlay() {
  if (typeof state.activeOverlayCleanup === 'function') {
    const cleanup = state.activeOverlayCleanup;
    state.activeOverlayCleanup = null;
    try { cleanup(); } catch (_) {}
  }
  const old = document.getElementById('waOverlay');
  if (old) old.remove();
}

export function openOverlay(card, { onClose = null } = {}) {
  closeOverlay();
  state.activeOverlayCleanup = typeof onClose === 'function' ? onClose : null;
  const overlay = document.createElement('div');
  overlay.id = 'waOverlay';
  overlay.className = 'wa-modal-overlay';
  if (card.classList.contains('wa-capture-modal')) overlay.classList.add('wa-capture-overlay');
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeOverlay();
  });
  card.classList.add('wa-modal');
  overlay.appendChild(card);
  document.body.appendChild(overlay);
}

export function closeImageViewer() {
  const box = document.getElementById('waImageLightbox');
  if (box) box.remove();
}

export async function copyText(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text);
    setToast(okMsg || 'Copied');
  } catch (_) {
    setToast('Could not copy.');
  }
  setTimeout(() => setToast(''), 2000);
}

export function broadcastSyncEvent(payload) {
  if (!syncChannel) return;
  try {
    syncChannel.postMessage({ ...payload, tabId: TAB_ID });
  } catch (_) {}
}

export function revokeObjectUrlForMessage(msgId) {
  const url = activeObjectUrls.get(msgId);
  if (url) {
    try { URL.revokeObjectURL(url); } catch (_) {}
    activeObjectUrls.delete(msgId);
  }
}

export function revokeAllObjectUrls() {
  closeImageViewer();
  for (const url of activeObjectUrls.values()) {
    try { URL.revokeObjectURL(url); } catch (_) {}
  }
  activeObjectUrls.clear();
}

export function getMessageMediaUrl(msg, expectedKind) {
  if (msg.blob instanceof Blob) {
    const safeMime = WalletStore.resolveSafeMediaMime(
      msg.mimeType || msg.blob.type || '',
      msg.fileName || '',
      expectedKind,
      msg.dataUrl || ''
    );
    if (!safeMime) return '';
    let url = activeObjectUrls.get(msg.msgId);
    if (!url) {
      const typedBlob = msg.blob.type === safeMime ? msg.blob : new Blob([msg.blob], { type: safeMime });
      url = URL.createObjectURL(typedBlob);
      activeObjectUrls.set(msg.msgId, url);
    }
    return url;
  }
  if (msg.dataUrl) {
    return WalletStore.sanitizeMediaDataUrl(msg.dataUrl, expectedKind);
  }
  return '';
}

export function toSummaryMsg(msg) {
  return {
    msgId: msg.msgId,
    peerId: msg.peerId,
    direction: msg.direction,
    kind: msg.kind,
    text: msg.text || '',
    fileName: msg.fileName || '',
    createdAt: msg.createdAt || 0,
    acked: Boolean(msg.acked),
    read: Boolean(msg.read),
    callStatus: msg.callStatus || '',
    callMediaType: msg.callMediaType === 'video' ? 'video' : 'audio',
    durationSeconds: Number.isFinite(msg.durationSeconds) ? msg.durationSeconds : 0,
    callStartedAt: Number.isFinite(msg.callStartedAt) ? msg.callStartedAt : 0,
    connectedAt: Number.isFinite(msg.connectedAt) ? msg.connectedAt : 0,
    replyTo: msg.replyTo || null,
    contactId: msg.contactId || '',
    contactName: msg.contactName || '',
    contactAvatar: msg.contactAvatar || ''
  };
}

export function isConversationActivelyViewed(peerId) {
  return Boolean(
    peerId &&
    state.activePeerId === peerId &&
    document.visibilityState === 'visible' &&
    (!isExplicitEmbed || state.isWidgetHostVisible)
  );
}

export function getTotalUnreadCount() {
  let total = 0;
  for (const count of unreadCountByPeer.values()) {
    const n = Number(count);
    if (Number.isFinite(n) && n > 0) {
      total += Math.floor(n);
    }
  }
  return total;
}

export function notifyHostUnreadCount({ force = false } = {}) {
  if (!validatedHostOrigin) return;
  const unreadCount = getTotalUnreadCount();
  if (!force && unreadCount === state.lastReportedUnreadCount) return;
  state.lastReportedUnreadCount = unreadCount;
  const payload = {
    type: 'AUTHCHAIN_CHAT_UNREAD',
    unreadCount,
    hasUnread: unreadCount > 0
  };
  if (isExplicitEmbed && window.parent && window.parent !== window) {
    try {
      window.parent.postMessage(payload, validatedHostOrigin);
    } catch (_) {}
  }
  if (window.opener && !window.opener.closed && window.opener !== window) {
    try {
      window.opener.postMessage(payload, validatedHostOrigin);
    } catch (_) {}
  }
}

export function notifyBackgroundUnavailable() {
  if (!isBackgroundMode || !validatedHostOrigin) return;
  if (window.parent && window.parent !== window) {
    try {
      window.parent.postMessage({ type: 'AUTHCHAIN_CHAT_BACKGROUND_UNAVAILABLE' }, validatedHostOrigin);
    } catch (_) {}
  }
}
