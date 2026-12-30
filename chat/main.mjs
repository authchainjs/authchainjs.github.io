/**
 * @file chat/main.mjs
 * @description Messenger entrypoint: registers module actions, Storage Access bootstrap, tab sync, and event wiring.
 * @license The MIT License (MIT) - [https://github.com/authchainjs/authchainjs.github.io/blob/master/LICENSE]
 * @copyright Copyright (c) 2026 Lauro Moraes - [https://github.com/subversivo58]
 */

import { WalletStore } from '../wallet-store.mjs'
import { wirePushComposerHint, setPushBlocked, pushBootstrap, drainPushInbox } from './PushMessenger.mjs';

import { AuthChainClient, setTurnCredentialStore } from '../sdk/authchain.mjs'

import { closeVoicePopovers, finishVoiceCall, handleVoiceSignal, startVoiceCall, wireCallControls } from './calls.mjs';
import {
  autoSizeComposer,
  renderEmojiPopup,
  setEmojiPopupOpen
} from './emoji-picker.mjs';
import { closeImageViewer, stopActiveRecording, wireMediaAndRecorderHandlers } from './media.mjs';
import {
  openContactInfo,
  openForwardMessagePicker,
  openNewConversationModal,
  openSharedContact
} from './modals.mjs';
import {
  enterMessengerWithBundle,
  flushOutboxForPeer,
  maybeConnectToPeer,
  queueAndSendMessage,
  setMessageReaction,
  setMessagePinned,
  reclaimSessionInThisTab,
  scheduleReconnect,
  switchActiveNode,
  syncContactsPresence
} from './network.mjs';
import {
  TAB_ID,
  actions,
  buildOwnProfilePayload,
  clearReplyTo,
  closeOverlay,
  ephemeralEncryptedMedia,
  initialTargetId,
  isBackgroundMode,
  isEmbedded,
  isExplicitEmbed,
  lastMsgByPeer,
  notifyBackgroundUnavailable,
  notifyHostUnreadCount,
  peerTypingState,
  pinnedMessagesByPeer,
  pendingDialTimers,
  pendingReadReceipts,
  revokeAllObjectUrls,
  setAvatarContent,
  setToast,
  showUnlockNotice,
  state,
  syncActivePeerMetaUI,
  syncChannel,
  syncComposerActionButtons,
  syncPresenceButton,
  syncSelfStatusUI,
  threadMessagesCache,
  unreadCountByPeer,
  validatedHostOrigin
} from './state.mjs';
import {
  encryptMessageForStorage,
  markThreadAsRead,
  notifyLocalTypingActivity,
  resolveDecryptedLastMsg,
  stopLocalTyping
} from './storage.mjs';
import {
  leaveActiveConversation,
  renderContactsSidebar,
  renderThread,
  searchConversationMessages,
  cancelMessageSearch,
  moveMessageSearch,
  selectPeer
} from './ui.mjs';

setTurnCredentialStore(WalletStore)

if (typeof WalletStore !== 'undefined' && typeof WalletStore.onActiveNodeChange === 'function') {
  WalletStore.onActiveNodeChange(({ url, source }) => {
    if (source !== 'remote') return;
    if (!url) {
      switchActiveNode('').catch(() => {});
      return;
    }
    if (!state.keyBundle || state.isManuallyLocked || state.sessionSupersededByOtherTab) {
      state.activeNodeUrl = url;
      return;
    }
    if (state.activeNodeUrl === url && state.client && state.client.isConnected()) return;
    switchActiveNode(url).catch(error => {
      setToast(error && error.message ? error.message : 'Could not switch the messenger to the selected node.');
    });
  });
}

// Register cross-module actions cleanly
Object.assign(actions, {
  renderContactsSidebar,
  renderThread,
  selectPeer,
  maybeConnectToPeer,
  scheduleReconnect,
  reclaimSessionInThisTab,
  startVoiceCall,
  openContactInfo,
  openForwardMessagePicker,
  openSharedContact,
  openNewConversationModal,
  setEmojiPopupOpen,
  flushOutboxForPeer,
  enterMessengerWithBundle,
  queueAndSendMessage,
  setMessageReaction,
  setMessagePinned,
  handleVoiceSignal,
  finishVoiceCall,
  encryptMessageForStorage
});

if (!isExplicitEmbed) {
  const noWalletLink = document.getElementById('noWalletLink');
  const walletLink = document.getElementById('btnOpenWalletLink');
  if (noWalletLink) noWalletLink.target = '_self';
  if (walletLink) walletLink.target = '_self';
}

// Eye toggle on unlock passphrase
(function wireEye() {
  const inputEl = document.getElementById('chatPassphrase');
  const btnEl = document.getElementById('btnToggleChatPass');
  btnEl.addEventListener('click', () => {
    const show = inputEl.type === 'password';
    inputEl.type = show ? 'text' : 'password';
    btnEl.setAttribute('aria-pressed', show ? 'true' : 'false');
    btnEl.setAttribute('aria-label', show ? 'Hide passphrase' : 'Show passphrase');
    btnEl.querySelector('.icon-eye-open').classList.toggle('hidden', show);
    btnEl.querySelector('.icon-eye-off').classList.toggle('hidden', !show);
  });
})();

/**
 * Display temporary storage diagnostics in the standalone or embedded messenger.
 * @returns {{ log: Function, refreshDatabase: Function, snapshot: Function }}
 */
function createStorageDiagnostics() {
  const entries = [];
  let panel = null;
  let output = null;

  function render() {
    if (output) output.value = entries.map(entry => {
      return `[${entry.time}] ${entry.label}\n${entry.details}`;
    }).join('\n\n');
  }

  function log(label, details) {
    entries.push({
      time: new Date().toLocaleTimeString(),
      label,
      details: typeof details === 'string' ? details : JSON.stringify(details, null, 2)
    });
    render();
  }

  function snapshot() {
    return entries.map(entry => `[${entry.time}] ${entry.label}\n${entry.details}`).join('\n\n');
  }

  async function refreshConversationState() {
    try {
      const messages = await WalletStore.messages.listAll();
      const peerCounts = {};
      messages.forEach(message => {
        const peerId = message && typeof message.peerId === 'string' ? message.peerId : '';
        if (peerId) peerCounts[peerId] = (peerCounts[peerId] || 0) + 1;
      });

      const activePeerId = String(state.activePeerId || '');
      const activeMessages = activePeerId
        ? messages.filter(message => message && message.peerId === activePeerId)
        : [];
      const renderedMessageIds = Array.from(document.querySelectorAll('#messagesList .wa-message-row[data-msg-id]'))
        .map(element => element.dataset.msgId)
        .filter(Boolean);

      log('05 — Active conversation state', {
        identityId: String(state.wallet && state.wallet.identity && state.wallet.identity.id || ''),
        activePeerId,
        renderedPeerId: String(state.renderedPeerId || ''),
        recordsByPeerId: Object.fromEntries(Object.entries(peerCounts).sort(([a], [b]) => a.localeCompare(b))),
        activePeerRecordsFound: activeMessages.length,
        activePeerMessageIds: activeMessages.map(message => message.msgId).filter(Boolean).sort(),
        renderedMessageCount: renderedMessageIds.length,
        renderedMessageIds
      });
    } catch (error) {
      log('05 — Active conversation state', {
        error: error && error.message ? error.message : String(error)
      });
    }
  }

  async function refreshDatabase() {
    try {
      const messages = await WalletStore.messages.listAll();
      const messageIds = messages
        .map(message => message && message.msgId)
        .filter(messageId => typeof messageId === 'string' && messageId.length > 0)
        .sort();
      const digestInput = new TextEncoder().encode(messageIds.join('\\n'));
      const digest = await globalThis.crypto.subtle.digest('SHA-256', digestInput);
      const fingerprint = Array.from(new Uint8Array(digest))
        .map(byte => byte.toString(16).padStart(2, '0'))
        .join('');

      log('04 — IndexedDB message store fingerprint', {
        databaseName: 'authchain_messenger_db',
        databaseVersion: 1,
        recordsFound: messages.length,
        recordsWithMessageId: messageIds.length,
        fingerprintAlgorithm: 'SHA-256(msgId list sorted lexicographically)',
        fingerprint
      });
    } catch (error) {
      log('04 — IndexedDB message store fingerprint', {
        opened: false,
        error: error && error.message ? error.message : String(error)
      });
    }
  }

  if (!isBackgroundMode && document.body) {
    panel = document.createElement('details');
    panel.open = true;
    panel.style.cssText = 'position:fixed;right:8px;bottom:8px;z-index:2147483647;width:min(420px,calc(100vw - 16px));max-height:55vh;background:#101820;color:#e8f0f2;border:1px solid #607d8b;border-radius:8px;padding:8px;font:12px/1.4 monospace;box-shadow:0 4px 20px #0008;';
    const heading = document.createElement('summary');
    heading.textContent = 'AuthChainJS · Storage diagnostics';
    heading.style.cssText = 'cursor:pointer;font-weight:700;padding:4px;';
    output = document.createElement('textarea');
    output.readOnly = true;
    output.setAttribute('aria-label', 'Storage diagnostic results');
    output.style.cssText = 'display:block;box-sizing:border-box;width:100%;height:190px;margin-top:8px;background:#17232d;color:#d8f3dc;border:1px solid #526777;border-radius:4px;padding:8px;font:11px/1.4 monospace;white-space:pre;overflow:auto;';
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.textContent = 'Copy diagnostics';
    copy.style.cssText = 'margin-top:8px;padding:7px 10px;border:0;border-radius:4px;background:#c9e4de;color:#102a2a;font-weight:700;';
    copy.addEventListener('click', async () => {
      const diagnosticText = snapshot();
      output.value = diagnosticText;
      output.focus();
      output.select();
      output.setSelectionRange(0, diagnosticText.length);

      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(diagnosticText);
          copy.textContent = 'Copied';
          return;
        }
      } catch (_) {
        // Continue with the selection-based fallback.
      }

      try {
        const copied = document.execCommand('copy');
        if (copied) {
          copy.textContent = 'Copied';
          return;
        }
      } catch (_) {
        // Keep the diagnostic text selected for manual copying.
      }

      copy.textContent = 'Text selected — long-press to copy';
    });
    panel.append(heading, output, copy);
    document.body.appendChild(panel);
  }

  return { log, refreshDatabase, refreshConversationState, snapshot };
}

const storageDiagnostics = createStorageDiagnostics();

/**
 * Resolve a usable browser storage handle for the embedded messenger context.

 */
async function tryGetStorageHandle() {
  if (typeof document.requestStorageAccess !== 'function') {
    return null;
  }
  try {
    const handle = await document.requestStorageAccess({
      cookies: true,
      localStorage: true,
      indexedDB: true
    });
    storageDiagnostics.log('02 — Storage Access API request', {
      request: 'cookies, localStorage, indexedDB',
      returnedHandle: Boolean(handle),
      localStorageReceived: Boolean(handle && handle.localStorage),
      indexedDBReceived: Boolean(handle && handle.indexedDB)
    });
    if (handle && handle.localStorage && handle.indexedDB) {
      return handle;
    }
  } catch (err) {
    storageDiagnostics.log('02 — Storage Access API request', {
      request: 'cookies, localStorage, indexedDB',
      errorName: err && err.name,
      error: err && err.message
    });
    if (err && err.name === 'NotAllowedError') {
      return { denied: true };
    }
  }
  try {
    const handle = await document.requestStorageAccess({ all: true });
    storageDiagnostics.log('02 — Storage Access API fallback', {
      returnedHandle: Boolean(handle),
      localStorageReceived: Boolean(handle && handle.localStorage),
      indexedDBReceived: Boolean(handle && handle.indexedDB)
    });
    if (handle && handle.localStorage && handle.indexedDB) {
      return handle;
    }
  } catch (err) {
    storageDiagnostics.log('02 — Storage Access API fallback', {
      errorName: err && err.name,
      error: err && err.message
    });
    if (err && err.name === 'NotAllowedError') {
      return { denied: true };
    }
  }
  return null;
}

/**
 * Determine whether the messenger is running inside a cross-origin frame.

 */
function isCrossOriginEmbedded() {
  if (!isEmbedded) return false;
  try {
    return window.top.location.origin !== window.location.origin;
  } catch (_) {
    return true;
  }
}

/**
 * Open the messenger in a separate browsing context when embedded operation is unavailable.

 */
function triggerPopoutMessenger() {
  if (!validatedHostOrigin) return null;

  const target = state.activePeerId || initialTargetId || '';
  const query = new URLSearchParams({
    action: 'chat-popout',
    origin: validatedHostOrigin,
    hostOrigin: validatedHostOrigin
  });
  if (WalletStore.isValidPeerKey(target)) {
    query.set('to', target);
  }

  const authUrl = new URL(`../auth.html?${query.toString()}`, import.meta.url).href;
  return window.open(authUrl, 'authchain_messenger_popout');
}

/**
 * Display the embedded-host access prompt and its available authorization action.
 * @param {*} canRequestAccess - canRequestAccess value.
 */
function showEmbedAccessPrompt(canRequestAccess) {
  document.getElementById('unlockGate').classList.remove('hidden');
  document.getElementById('unlockForm').classList.add('hidden');
  document.getElementById('noWalletMsg').classList.add('hidden');
  const gate = document.getElementById('embedAccessGate');
  const desc = document.getElementById('embedAccessDesc');
  const grantBtn = document.getElementById('btnGrantStorageAccess');
  gate.classList.remove('hidden');
  if (canRequestAccess) {
    desc.textContent = 'Tap below to connect your AuthChainJS wallet and securely load your conversations on this website.';
    grantBtn.classList.remove('hidden');
    grantBtn.disabled = false;
  } else {
    desc.textContent = 'This browser blocks wallet access from within other websites. Open the messenger in its own tab to use your wallet and conversations.';
    grantBtn.classList.add('hidden');
  }
}

/**
 * Report the current host authorization state to the embedding integration.
 * @param {*} wallet - wallet value.
 */
function reportEmbeddedHostAuthorization(wallet = null) {
  if (!isExplicitEmbed || isBackgroundMode || !validatedHostOrigin || window.parent === window) {
    return;
  }

  let result = {
    type: 'AUTHCHAIN_CHAT_AUTHORIZATION_RESULT',
    active: false,
    code: 'AUTHCHAIN_CHECK_UNAVAILABLE',
    error: 'The wallet authorization could not be verified because wallet storage is unavailable.'
  };

  try {
    const currentWallet = wallet || WalletStore.loadWallet();
    if (currentWallet && currentWallet.identity && currentWallet.encryptedPrivateKey) {
      const record = WalletStore.getHostAuthorizationRecord(currentWallet, validatedHostOrigin);
      if (record && record.status === 'active') {
        result = {
          type: 'AUTHCHAIN_CHAT_AUTHORIZATION_RESULT',
          active: true
        };
      } else {
        const revoked = Boolean(record && record.status === 'revoked');
        result = {
          type: 'AUTHCHAIN_CHAT_AUTHORIZATION_RESULT',
          active: false,
          code: revoked ? 'HOST_REVOKED' : 'HOST_NOT_AUTHORIZED',
          error: revoked
            ? 'This host authorization has been revoked. Sign in again to request new permissions.'
            : 'This host has not been authorized by this wallet.'
        };
      }
    }
  } catch (_) {}

  try {
    window.parent.postMessage(result, validatedHostOrigin);
  } catch (_) {}
}

/**
 * Initialize the messenger application, including its session and embedded-host checks.
 * @param {*} skipEmbedCheck - skipEmbedCheck value.
 */
async function bootMessenger({ skipEmbedCheck = false } = {}) {
  if (!skipEmbedCheck && isExplicitEmbed && isCrossOriginEmbedded()) {
    let silentGranted = false;
    let shouldTrySilentAccess = false;

    if (typeof document.hasStorageAccess === 'function') {
      try {
        shouldTrySilentAccess = await document.hasStorageAccess();
        storageDiagnostics.log('01 — Initial storage access', {
          hasStorageAccess: shouldTrySilentAccess
        });
      } catch (error) {
        storageDiagnostics.log('01 — Initial storage access', {
          error: error && error.message ? error.message : String(error)
        });
      }
    } else {
      storageDiagnostics.log('01 — Initial storage access', {
        hasStorageAccessApi: false
      });
    }

    if (!shouldTrySilentAccess && navigator.permissions && typeof navigator.permissions.query === 'function') {
      try {
        const perm = await navigator.permissions.query({ name: 'storage-access' });
        shouldTrySilentAccess = Boolean(perm && perm.state === 'granted');
      } catch (_) {
        // Some browsers do not expose the storage-access permission query.
        // A silent request is safe to try: without a previous grant it is rejected.
        shouldTrySilentAccess = true;
      }
    } else if (!shouldTrySilentAccess && (!navigator.permissions || typeof navigator.permissions.query !== 'function')) {
      // Fall back to the request itself when the Permissions API is unavailable.
      shouldTrySilentAccess = true;
    }

    if (shouldTrySilentAccess) {
      const handle = await tryGetStorageHandle();
      if (handle && handle.localStorage && handle.indexedDB) {
        WalletStore.setStorageBackend({ localStorage: handle.localStorage, indexedDB: handle.indexedDB });
        const configuredBackend = WalletStore.getStorageBackend();
        storageDiagnostics.log('03 — IndexedDB factory configuration', {
          factoryReceived: Boolean(handle.indexedDB),
          factoryConfigured: Boolean(configuredBackend.indexedDB),
          sameReference: configuredBackend.indexedDB === handle.indexedDB
        });
        silentGranted = true;
      }
    }

    if (!silentGranted) {
      if (isBackgroundMode) {
        notifyBackgroundUnavailable();
        return;
      }
      const canReq = typeof document.requestStorageAccess === 'function';
      showEmbedAccessPrompt(canReq);
      return;
    }
  }

  state.wallet = WalletStore.loadWallet();
  const activeBackend = WalletStore.getStorageBackend();
  storageDiagnostics.log('03 — Messenger storage context', {
    origin: window.location.origin,
    embedded: isEmbedded,
    explicitEmbed: isExplicitEmbed,
    backgroundMode: isBackgroundMode,
    indexedDBAvailable: Boolean(activeBackend.indexedDB),
    localStorageAvailable: Boolean(activeBackend.localStorage)
  });
  await storageDiagnostics.refreshDatabase();
  reportEmbeddedHostAuthorization(state.wallet);
  if (!state.wallet.identity || !state.wallet.encryptedPrivateKey) {
    if (isBackgroundMode) {
      notifyBackgroundUnavailable();
      return;
    }
    document.getElementById('unlockGate').classList.remove('hidden');
    document.getElementById('noWalletMsg').classList.remove('hidden');
    document.getElementById('unlockForm').classList.add('hidden');
    document.getElementById('embedAccessGate').classList.add('hidden');
    return;
  }
  document.getElementById('embedAccessGate').classList.add('hidden');
  document.getElementById('noWalletMsg').classList.add('hidden');
  document.getElementById('unlockForm').classList.remove('hidden');

  const nick = (state.wallet.profile && state.wallet.profile.nickname) || 'Your account is ready';
  document.getElementById('unlockIdentityName').textContent = nick;
  setAvatarContent(document.getElementById('unlockAvatarBox'), state.wallet.profile && state.wallet.profile.avatar, nick);
  syncPresenceButton();

  let cachedBundle = null;
  let checkedSessionRevision = -1;
  do {
    checkedSessionRevision = sessionSyncRevision;
    cachedBundle = typeof WalletStore.loadSessionKeys === 'function'
      ? await WalletStore.loadSessionKeys(state.wallet.identity.id).catch(() => null)
      : null;
  } while (checkedSessionRevision !== sessionSyncRevision);

  if (cachedBundle && cachedBundle.signingKey && cachedBundle.privateKeyJwk) {
    try {
      await enterMessengerWithBundle(cachedBundle);
      await storageDiagnostics.refreshConversationState();
      return;
    } catch (_) {
      if (isBackgroundMode) {
        notifyBackgroundUnavailable();
        return;
      }
    }
  } else if (isBackgroundMode) {
    notifyBackgroundUnavailable();
    return;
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
      const configuredBackend = WalletStore.getStorageBackend();
      storageDiagnostics.log('03 — IndexedDB factory configuration', {
        factoryReceived: Boolean(handle.indexedDB),
        factoryConfigured: Boolean(configuredBackend.indexedDB),
        sameReference: configuredBackend.indexedDB === handle.indexedDB
      });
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
    if (event.origin !== validatedHostOrigin || (event.source !== window.parent && event.source !== window.opener)) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'AUTHCHAIN_VERIFY_HOST_AUTHORIZATION') {
      reportEmbeddedHostAuthorization();
      return;
    }
    if (msg.type === 'AUTHCHAIN_SELECT_PEER' && WalletStore.isValidPeerKey(msg.peerId)) {
      const targetId = msg.peerId;
      state.activePeerId = targetId;
      if (state.wallet && state.wallet.identity && state.keyBundle) {
        selectPeer(targetId);
      }
    } else if (msg.type === 'AUTHCHAIN_WIDGET_VISIBILITY') {
      const nextVisible = msg.visible === true;
      const becameVisible = nextVisible && !state.isWidgetHostVisible;
      state.isWidgetHostVisible = nextVisible;
      if (becameVisible && state.keyBundle && !state.isManuallyLocked) {
        if (state.activePeerId) {
          markThreadAsRead(state.activePeerId);
          renderContactsSidebar();
          renderThread();
        } else {
          renderThread();
          renderContactsSidebar();
        }
        notifyHostUnreadCount({ force: true });
      }
    }
  });
}

document.getElementById('unlockForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const btn = document.getElementById('btnUnlockChat');
  const passEl = document.getElementById('chatPassphrase');
  const pass = passEl.value;
  if (!WalletStore.isValidPassphrase(pass)) {
    showUnlockNotice('Use between 6 and 256 characters.', 'error');
    return;
  }

  btn.disabled = true;
  showUnlockNotice('Connecting...', 'info');
  try {
    const bundle = await AuthChainClient.unlockKeyBundle(state.wallet.encryptedPrivateKey, pass);
    WalletStore.resetPassphraseFailures(state.wallet.identity.id);
    passEl.value = '';
    if (typeof WalletStore.saveSessionKeys === 'function') {
      await WalletStore.saveSessionKeys(state.wallet.identity.id, bundle).catch(() => {});
    }
    await enterMessengerWithBundle(bundle);
    await storageDiagnostics.refreshConversationState();
  } catch (_) {
    btn.disabled = false;
    showUnlockNotice('Incorrect passphrase or connection error.', 'error');
  }
});

/**
 * Lock the current messenger session and optionally clear its persisted session data.
 * @param {*} clearStoredSession - clearStoredSession value.
 */
async function lockMessengerSession({ clearStoredSession = false } = {}) {
  if (state.isManuallyLocked && !state.keyBundle && !state.client) return;
  state.isManuallyLocked = true;
  state.sessionSupersededByOtherTab = false;
  stopActiveRecording({ discard: true });
  clearReplyTo();
  if (state.voiceCall) {
    await finishVoiceCall({ notify: true, message: '', tone: 'none' }).catch(() => {});
  }
  stopLocalTyping();
  peerTypingState.clear();
  for (const timer of pendingDialTimers.values()) clearTimeout(timer);
  pendingDialTimers.clear();
  ephemeralEncryptedMedia.clear();
  pendingReadReceipts.clear();
  revokeAllObjectUrls();
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  if (state.presenceIntervalId) {
    clearInterval(state.presenceIntervalId);
    state.presenceIntervalId = null;
  }
  if (clearStoredSession && typeof WalletStore.clearSessionKeys === 'function') {
    await WalletStore.clearSessionKeys().catch(() => {});
  }
  if (state.client) {
    try { state.client.disconnect(); } catch (_) {}
    state.client = null;
  }
  state.keyBundle = null;
  setEmojiPopupOpen(false);
  document.getElementById('chatWorkspace').classList.add('hidden');
  document.getElementById('unlockNotice').classList.add('hidden');
  document.getElementById('btnUnlockChat').disabled = false;
  document.getElementById('unlockGate').classList.remove('hidden');
}

document.getElementById('btnLockChat').addEventListener('click', async () => {
  await lockMessengerSession({ clearStoredSession: true });
});

document.getElementById('selfStatusLine').addEventListener('click', () => {
  if (state.sessionSupersededByOtherTab) {
    reclaimSessionInThisTab().catch(() => {});
  }
});

let sessionSyncReady = false;
let sessionSyncRevision = 0;
let sessionReconcilePromise = null;

/**
 * Reconcile the active messenger session with the wallet and authentication state.

 */
async function reconcileMessengerSession() {
  pushBootstrap().catch(() => {});
  if (!sessionSyncReady) return;
  if (sessionReconcilePromise) return sessionReconcilePromise;

  sessionReconcilePromise = (async () => {
    state.wallet = WalletStore.loadWallet();
    const identityId = String(state.wallet.identity && state.wallet.identity.id || '').trim();
    if (!identityId || !state.wallet.encryptedPrivateKey) {
      if (state.keyBundle || state.client) {
        await lockMessengerSession();
      }
      return;
    }

    const bundle = typeof WalletStore.loadSessionKeys === 'function'
      ? await WalletStore.loadSessionKeys(identityId).catch(() => null)
      : null;
    if (!bundle || !bundle.signingKey || !bundle.privateKeyJwk) {
      if (state.keyBundle || state.client || !state.isManuallyLocked) {
        await lockMessengerSession();
      }
      return;
    }

    if (!state.keyBundle || state.isManuallyLocked || state.sessionSupersededByOtherTab) {
      await enterMessengerWithBundle(bundle);
      await storageDiagnostics.refreshConversationState();
      return;
    }

    handleReturnToForeground();
  })().finally(() => {
    sessionReconcilePromise = null;
  });

  return sessionReconcilePromise;
}

if (syncChannel) {
  syncChannel.addEventListener('message', async (ev) => {
    const data = ev && ev.data;
    if (!data || data.tabId === TAB_ID) return;

    const currentIdentityId = String(state.wallet && state.wallet.identity && state.wallet.identity.id || '').trim();
    if (data.type === 'session-locked'
        && ((!currentIdentityId && (state.keyBundle || state.client)) || data.identityId === currentIdentityId)) {
      sessionSyncRevision++;
      await lockMessengerSession();
      return;
    }
    if (data.type === 'session-unlocked' && currentIdentityId && data.identityId === currentIdentityId) {
      sessionSyncRevision++;
      await reconcileMessengerSession();
      return;
    }

    if (data.type === 'tab-active' && state.wallet && state.wallet.identity && data.identityId === state.wallet.identity.id) {
      if (!state.sessionSupersededByOtherTab && state.keyBundle && !state.isManuallyLocked) {
        state.sessionSupersededByOtherTab = true;
        stopLocalTyping();
        peerTypingState.clear();
        if (state.reconnectTimer) { clearTimeout(state.reconnectTimer); state.reconnectTimer = null; }
        if (state.client) { try { state.client.disconnect(); } catch (_) {} }
        syncSelfStatusUI();
        renderContactsSidebar();
        syncActivePeerMetaUI();
      }
    } else if (data.type === 'storage-sync' && state.keyBundle) {
      const changedPeer = data.peerId;
      if (changedPeer) {
        threadMessagesCache.delete(changedPeer);
        pinnedMessagesByPeer.delete(changedPeer);
        try {
          const summary = await WalletStore.messages.getPeerSummary(changedPeer);
          const lastMsg = await resolveDecryptedLastMsg(summary, changedPeer);
          if (lastMsg) lastMsgByPeer.set(changedPeer, lastMsg);
          else lastMsgByPeer.delete(changedPeer);
          if (summary && summary.unreadCount > 0) unreadCountByPeer.set(changedPeer, summary.unreadCount);
          else unreadCountByPeer.delete(changedPeer);
        } catch (_) {}
      }
      await renderContactsSidebar();
      if (state.activePeerId && (!changedPeer || state.activePeerId === changedPeer)) {
        await renderThread();
      }
    }
  });
}

document.getElementById('btnPresenceToggle').addEventListener('click', () => {
  const nextVisible = !(state.wallet.settings && state.wallet.settings.announcePresence);
  state.wallet.settings.announcePresence = nextVisible;
  state.wallet.settings.hidePresence = !nextVisible;
  WalletStore.saveWallet(state.wallet);
  syncPresenceButton();
  if (state.client && state.client.isConnected()) {
    state.client.setPresence(nextVisible);
  }
  setToast(nextVisible ? 'Online status visible' : 'Stealth mode (invisible)');
  setTimeout(() => setToast(''), 2000);
});

/**
 * Refresh messenger state when the document returns to the foreground.

 */
function handleReturnToForeground() {
  if (!state.keyBundle || state.isManuallyLocked) return;
  if (state.activePeerId) {
    markThreadAsRead(state.activePeerId);
  }
  if (state.sessionSupersededByOtherTab) return;
  if (!state.client || !state.client.isConnected()) {
    scheduleReconnect(true);
    return;
  }
  state.client.setPresence(Boolean(state.wallet.settings && state.wallet.settings.announcePresence));
  syncSelfStatusUI();
  syncContactsPresence();
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    reconcileMessengerSession().catch(() => {});
  } else {
    stopLocalTyping();
  }
});
window.addEventListener('pageshow', () => {
  reconcileMessengerSession().catch(() => {});
});
window.addEventListener('focus', () => {
  reconcileMessengerSession().catch(() => {});
});
window.addEventListener('online', () => {
  reconcileMessengerSession().catch(() => {});
});

window.addEventListener('storage', async (ev) => {
  if (ev.key && ev.key !== 'authchain_wallet_v1') return;
  state.wallet = WalletStore.loadWallet();
  if (!state.keyBundle || state.isManuallyLocked || !state.wallet.identity) return;
  const selfName = (state.wallet.profile && state.wallet.profile.nickname) || 'My account';
  const headerEl = document.getElementById('selfHeaderInfo');
  if (headerEl) headerEl.textContent = selfName;
  const avatarBox = document.getElementById('selfAvatarBox');
  if (avatarBox) {
    const safe = WalletStore.sanitizeAvatarUrl((state.wallet.profile && state.wallet.profile.avatar) || '');
    avatarBox.textContent = '';
    if (safe) {
      const img = document.createElement('img');
      img.src = safe;
      img.alt = selfName;
      img.referrerPolicy = 'no-referrer';
      avatarBox.appendChild(img);
    } else {
      avatarBox.textContent = selfName.slice(0, 2).toUpperCase();
    }
  }
  await renderContactsSidebar();
  if (state.client) {
    try {
      const ownProfile = await buildOwnProfilePayload();
      if (ownProfile && ownProfile.profileText) {
        const targets = (state.wallet.contacts || [])
          .filter(c => c.status === 'accepted' && state.client.isPeerOpen(c.id))
          .map(c => c.id);
        for (const pid of targets) {
          state.client.sendChunkedEnvelope(pid, { type: 'profile', ...ownProfile }).catch(() => {});
        }
      }
    } catch (_) {}
  }
});

wireCallControls();
wireMediaAndRecorderHandlers();

document.getElementById('btnToggleNewChat').addEventListener('click', () => {
  openNewConversationModal();
});

document.getElementById('btnCancelReply').addEventListener('click', () => {
  clearReplyTo();
});

document.getElementById('contactFilterInput').addEventListener('input', (e) => {
  state.filterQuery = e.target.value || '';
  renderContactsSidebar();
});

document.getElementById('btnSearchMessages').addEventListener('click', () => {
  const panel = document.getElementById('messageSearchPanel');
  const input = document.getElementById('messageSearchInput');
  const opening = panel.classList.contains('hidden');
  panel.classList.toggle('hidden', !opening);
  if (opening) {
    input.focus();
  } else {
    cancelMessageSearch();
    input.value = '';
    document.getElementById('messageSearchStatus').textContent = '';
  }
});

document.getElementById('btnRunMessageSearch').addEventListener('click', () => {
  searchConversationMessages(document.getElementById('messageSearchInput').value);
});

document.getElementById('messageSearchInput').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    searchConversationMessages(event.target.value);
  }
});

document.getElementById('btnPrevMessageSearch').addEventListener('click', () => moveMessageSearch(-1));
document.getElementById('btnNextMessageSearch').addEventListener('click', () => moveMessageSearch(1));

document.getElementById('btnCloseMessageSearch').addEventListener('click', () => {
  cancelMessageSearch();
  document.getElementById('messageSearchPanel').classList.add('hidden');
  document.getElementById('messageSearchInput').value = '';
  document.getElementById('messageSearchStatus').textContent = '';
});

document.getElementById('btnBackToList').addEventListener('click', () => {
  leaveActiveConversation();
});

document.getElementById('btnAcceptAdd').addEventListener('click', async () => {
  if (!state.pendingIncomingCall) return;
  const c = state.pendingIncomingCall;
  state.pendingIncomingCall = null;
  document.getElementById('incomingCallBanner').classList.add('hidden');
  state.wallet = WalletStore.loadWallet();
  const idx = state.wallet.contacts.findIndex(x => x.id === c.id);
  const entry = { ...c, status: 'accepted', addedAt: new Date().toISOString() };
  if (idx >= 0) state.wallet.contacts[idx] = { ...state.wallet.contacts[idx], ...entry };
  else state.wallet.contacts.push(entry);
  WalletStore.saveWallet(state.wallet);
  if (state.client && state.client.isConnected()) {
    state.client.acceptCall(c.id, await buildOwnProfilePayload());
  } else {
    scheduleReconnect(true);
  }
  selectPeer(c.id);
});

document.getElementById('btnRejectBlock').addEventListener('click', () => {
  if (!state.pendingIncomingCall) return;
  const c = state.pendingIncomingCall;
  state.pendingIncomingCall = null;
  document.getElementById('incomingCallBanner').classList.add('hidden');
  state.wallet = WalletStore.loadWallet();
  const idx = state.wallet.contacts.findIndex(x => x.id === c.id);
  const entry = { ...c, status: 'blocked', addedAt: new Date().toISOString() };
  if (idx >= 0) state.wallet.contacts[idx] = { ...state.wallet.contacts[idx], ...entry };
  else state.wallet.contacts.push(entry);
  WalletStore.saveWallet(state.wallet);
  setPushBlocked(c.id, true).catch(() => {});
  if (state.client && state.client.isConnected()) {
    state.client.rejectCall(c.id, 'blocked');
  }
  renderContactsSidebar();
});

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
    closeImageViewer();
    closeOverlay();
    closeVoicePopovers();
    setEmojiPopupOpen(false);
  }
});

document.getElementById('msgInput').addEventListener('input', () => {
  autoSizeComposer();
  syncComposerActionButtons();
  notifyLocalTypingActivity();
});

document.getElementById('msgInput').addEventListener('blur', () => {
  stopLocalTyping();
});

document.getElementById('btnSendText').addEventListener('click', async () => {
  const input = document.getElementById('msgInput');
  const text = input.value.trim();
  if (!text) return;
  stopLocalTyping();
  input.value = '';
  autoSizeComposer();
  syncComposerActionButtons();
  setEmojiPopupOpen(false);
  await queueAndSendMessage('text', { text });
});

wirePushComposerHint();

// Messages from the Service Worker: new inbox entries to drain, and a notification click that opens a contact.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (event) => {
    const data = event.data || {};
    if (data.type === 'push-inbox-updated') {
      drainPushInbox().then((count) => {
        if (!count) return;
        renderContactsSidebar();
        if (state.activePeerId) renderThread();
      }).catch(() => {});
    } else if (data.type === 'push-open-contact' && WalletStore.isValidPeerKey(data.contactId)) {
      selectPeer(data.contactId);
    }
  });
}

document.getElementById('msgInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    if (!document.getElementById('btnSendText').disabled) {
      document.getElementById('btnSendText').click();
    }
  }
});

bootMessenger().finally(() => {
  sessionSyncReady = true;
});
