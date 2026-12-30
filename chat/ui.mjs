/**
 * @file chat/ui.mjs
 * @description Contact sidebar rendering, message bubble rendering (quotes, captions, standardized call cards), scroll/jump controls, and peer selection.
 * @license The MIT License (MIT) - [https://github.com/authchainjs/authchainjs.github.io/blob/master/LICENSE]
 * @copyright Copyright (c) 2026 Lauro Moraes - [https://github.com/subversivo58]
 */

import { WalletStore } from '../wallet-store.mjs'
import { setEmojiPopupOpen } from './emoji-picker.mjs';
import { buildAudioPlayer, enterVideoFullscreen, openImageViewer, stopActiveRecording } from './media.mjs';
import {
    JUMP_THRESHOLD_PX,
    actions,
    appendBlockedMediaNotice,
    clearReplyTo,
    setReplyTo,
    estimateDataUrlSize,
    findContact,
    formatCallDuration,
    formatFileSize,
    formatShortTime,
    formatVideoFileSize,
    getMessageMediaUrl,
    lastMsgByPeer,
    loadingOlderPeers,
    notifyHostUnreadCount,
    openConfirmDialog,
    peerPresence,
    peerTypingState,
    previewTextForMessage,
    renderedBubbles,
    revokeAllObjectUrls,
    revokeObjectUrlForMessage,
    setAvatarContent,
    setDynamicCssRule,
    setSvgContent,
    setTickState,
    state,
    syncActivePeerMetaUI,
    syncCallButtons,
    syncComposerActionButtons,
    threadHasMoreByPeer,
    unreadCountByPeer,
    isSelfConversation,
    validatedHostOrigin
} from './state.mjs';
import {
    decryptMessageFromStorage,
    getPeerMessages,
    getPinnedMessages,
    hydrateMessageCaches,
    loadOlderMessages,
    markThreadAsRead,
    stopLocalTyping,
    deleteMessagesLocal
} from './storage.mjs';

const AUDIO_CALL_ICON_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.8 19.8 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.12 4.2 2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.12.9.33 1.78.62 2.62a2 2 0 0 1-.45 2.11L8 9.73a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.84.29 1.72.5 2.62.62A2 2 0 0 1 22 16.92z"></path></svg>';
const VIDEO_CALL_ICON_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6" width="13" height="12" rx="2"></rect><path d="m16 10 5-3v10l-5-3z"></path></svg>';

let threadRenderRunId = 0;

/**
 * Append safely rendered message text to the supplied message container.
 * @param {*} container - container value.
 * @param {*} value - value value.
 */
function appendMessageText(container, value) {
    const text = String(value || '');
    const urlPattern = /https?:\/\/[^\s<>"']+|www\.[^\s<>"']+/gi;
    let lastIndex = 0;
    let match;

    while ((match = urlPattern.exec(text)) !== null) {
        let rawUrl = match[0];
        let trailing = '';
        while (/[.,!?;:]$/.test(rawUrl)) {
            trailing = rawUrl.slice(-1) + trailing;
            rawUrl = rawUrl.slice(0, -1);
        }

        if (!rawUrl) continue;
        container.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));

        const href = /^https?:\/\//i.test(rawUrl) ? rawUrl : 'https://' + rawUrl;
        try {
            const parsed = new URL(href);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
                container.appendChild(document.createTextNode(rawUrl + trailing));
            } else {
                const link = document.createElement('a');
                link.className = 'wa-message-link';
                link.href = parsed.href;
                link.target = '_blank';
                link.rel = 'noopener noreferrer';
                link.textContent = rawUrl;
                link.addEventListener('pointerdown', event => event.stopPropagation());
                link.addEventListener('click', event => event.stopPropagation());
                container.appendChild(link);
                if (trailing) container.appendChild(document.createTextNode(trailing));
            }
        } catch (_) {
            container.appendChild(document.createTextNode(rawUrl + trailing));
        }
        lastIndex = match.index + match[0].length;
    }

    container.appendChild(document.createTextNode(text.slice(lastIndex)));
}

/**
 * Render the contacts sidebar, including contact previews and unread indicators.

 */
export async function renderContactsSidebar() {
    if (!state.cachesHydrated) {
        await hydrateMessageCaches();
    }
    const el = document.getElementById('contactsSidebar');
    el.textContent = '';

    const query = state.filterQuery.trim().toLowerCase();
    const ownId = String(state.wallet && state.wallet.identity && state.wallet.identity.id || '');
    const ownProfile = state.wallet && state.wallet.profile ? state.wallet.profile : {};
    const ownName = ownProfile.nickname || 'Your messages';
    const ownMatch = !query || 'your messages'.includes(query) ||
        ownName.toLowerCase().includes(query) || ownId.toLowerCase().includes(query);
    if (ownId && ownMatch) {
        const selfBtn = document.createElement('button');
        selfBtn.type = 'button';
        selfBtn.className = `wa-chat-item ${state.activePeerId === ownId ? 'active' : ''}`.trim();
        const selfAvatar = document.createElement('div');
        selfAvatar.className = 'wa-avatar';
        setAvatarContent(selfAvatar, ownProfile.avatar, ownName);
        const selfBody = document.createElement('div');
        selfBody.className = 'wa-chat-item-body';
        const selfTop = document.createElement('div');
        selfTop.className = 'wa-chat-item-top';
        const selfTitle = document.createElement('span');
        selfTitle.className = 'wa-chat-title';
        selfTitle.textContent = ownName;
        const selfLast = lastMsgByPeer.get(ownId);
        const selfTime = document.createElement('span');
        selfTime.className = 'wa-chat-time';
        selfTime.textContent = selfLast ? formatShortTime(selfLast.createdAt) : '';
        selfTop.appendChild(selfTitle);
        selfTop.appendChild(selfTime);
        const selfBottom = document.createElement('div');
        selfBottom.className = 'wa-chat-item-bottom';
        const selfPreview = document.createElement('div');
        selfPreview.className = 'wa-chat-preview';
        selfPreview.textContent = selfLast ? previewTextForMessage(selfLast) : 'Personal space';
        selfBottom.appendChild(selfPreview);
        selfBody.appendChild(selfTop);
        selfBody.appendChild(selfBottom);
        selfBtn.appendChild(selfAvatar);
        selfBtn.appendChild(selfBody);
        selfBtn.addEventListener('click', () => selectPeer(ownId));
        el.appendChild(selfBtn);
    }
    const contacts = (state.wallet.contacts || [])
        .filter(c => c.id !== ownId)
        .filter(c => !query || (c.nickname || '').toLowerCase().includes(query) || c.id.toLowerCase().includes(query))
        .map((contact, index) => ({ contact, index }))
        .sort((a, b) => {
            const ap = a.contact.pinned === true ? 1 : 0;
            const bp = b.contact.pinned === true ? 1 : 0;
            if (ap !== bp) return bp - ap;
            if (ap) {
                const pinOrder = (b.contact.pinnedAt || 0) - (a.contact.pinnedAt || 0);
                return pinOrder || a.index - b.index;
            }
            const activityA = Number(a.contact.lastActivityAt) ||
                ((lastMsgByPeer.get(a.contact.id) && lastMsgByPeer.get(a.contact.id).createdAt) || 0);
            const activityB = Number(b.contact.lastActivityAt) ||
                ((lastMsgByPeer.get(b.contact.id) && lastMsgByPeer.get(b.contact.id).createdAt) || 0);
            return activityB - activityA || a.index - b.index;
        })
        .map(item => item.contact);

    if (!contacts.length) {
        if (ownId && ownMatch) {
            notifyHostUnreadCount();
            return;
        }
        const empty = document.createElement('div');
        empty.className = 'wa-sidebar-empty';
        empty.textContent = query
            ? 'No conversations found.'
            : 'No conversations yet. Tap the new conversation icon above to get started.';
        el.appendChild(empty);
        notifyHostUnreadCount();
        return;
    }

    contacts.forEach(c => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `wa-chat-item ${state.activePeerId === c.id ? 'active' : ''} ${c.pinned ? 'pinned' : ''}`.trim();

        const displayName = c.nickname || `Contact ${c.id.slice(0, 6)}`;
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

        const lastMsg = lastMsgByPeer.get(c.id);
        const time = document.createElement('span');
        time.className = 'wa-chat-time';
        time.textContent = lastMsg ? formatShortTime(lastMsg.createdAt) : '';

        top.appendChild(title);
        top.appendChild(time);

        const bottom = document.createElement('div');
        bottom.className = 'wa-chat-item-bottom';

        const preview = document.createElement('div');
        preview.className = 'wa-chat-preview';
        const isOpen = state.client && state.client.isPeerOpen(c.id);
        const isOnline = peerPresence.get(c.id);
        const typingInfo = peerTypingState.get(c.id);
        if (c.status === 'blocked') {
            preview.textContent = 'Contact blocked';
        } else if (isOpen && typingInfo && typingInfo.active) {
            preview.classList.add('typing');
            preview.textContent = 'typing...';
        } else {
            preview.textContent = lastMsg
                ? previewTextForMessage(lastMsg)
                : (isOpen || isOnline ? 'Online' : 'Offline');
        }
        bottom.appendChild(preview);

        const unread = unreadCountByPeer.get(c.id) || 0;
        const showUnread = unread > 0 && c.id !== state.activePeerId;
        if (c.pinned || showUnread) {
            const metaBadges = document.createElement('span');
            metaBadges.className = 'wa-chat-badges';
            if (c.pinned) {
                const pinEl = document.createElement('span');
                pinEl.className = 'wa-chat-pin';
                pinEl.title = 'Pinned conversation';
                pinEl.setAttribute('aria-label', 'Pinned conversation');
                setSvgContent(pinEl, '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M16 12V4h1V2H7v2h1v8l-2 2v2h5.2v6h1.6v-6H18v-2l-2-2z"/></svg>');
                metaBadges.appendChild(pinEl);
            }
            if (showUnread) {
                const badge = document.createElement('span');
                badge.className = 'wa-unread-badge';
                badge.textContent = unread > 99 ? '99+' : String(unread);
                metaBadges.appendChild(badge);
            }
            bottom.appendChild(metaBadges);
        }

        body.appendChild(top);
        body.appendChild(bottom);
        btn.appendChild(avatar);
        btn.appendChild(body);
        btn.addEventListener('click', () => selectPeer(c.id));
        el.appendChild(btn);
    });
    notifyHostUnreadCount();
}

/**
 * Determine whether a scroll container is close enough to its bottom edge to follow new messages.
 * @param {*} el - el value.
 */
function isNearBottom(el) {
    return el.scrollHeight - el.scrollTop - el.clientHeight <= JUMP_THRESHOLD_PX;
}

/**
 * Ensure the conversation jump-to-latest control exists and is connected to its handler.

 */
export function ensureJumpButton() {
    let btn = document.getElementById('waJumpBtn');
    if (btn) return btn;
    const listEl = document.getElementById('messagesList');
    btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'waJumpBtn';
    btn.className = 'wa-jump-btn';
    btn.setAttribute('aria-label', 'Jump to latest messages');
    const arrowSpan = document.createElement('span');
    arrowSpan.setAttribute('aria-hidden', 'true');
    arrowSpan.textContent = '\u2193';
    const countSpan = document.createElement('span');
    countSpan.className = 'wa-jump-count';
    btn.append(arrowSpan, countSpan);
    btn.addEventListener('click', () => {
        const l = document.getElementById('messagesList');
        l.scrollTop = l.scrollHeight;
        state.unreadBelow = 0;
        updateJumpButton();
    });
    listEl.addEventListener('scroll', () => {
        updateJumpButton();
        if (state.activePeerId && listEl.scrollTop <= 48 && threadHasMoreByPeer.get(state.activePeerId) && !loadingOlderPeers.has(state.activePeerId)) {
            loadOlderMessages(state.activePeerId).catch(() => {});
        }
    });
    listEl.parentElement.appendChild(btn);
    return btn;
}

/**
 * Update the jump-to-latest control according to the current conversation scroll position.

 */
export function updateJumpButton() {
    const btn = ensureJumpButton();
    const listEl = document.getElementById('messagesList');
    const near = isNearBottom(listEl);
    if (near) state.unreadBelow = 0;
    btn.classList.toggle('is-visible', !near);
    const count = btn.querySelector('.wa-jump-count');
    count.classList.toggle('is-visible', state.unreadBelow > 0);
    count.textContent = state.unreadBelow > 99 ? '99+' : String(state.unreadBelow);
    const thread = listEl.parentElement;
    setDynamicCssRule(
        'jump-btn-bottom',
        `#waJumpBtn { bottom: ${thread.offsetHeight - listEl.offsetTop - listEl.offsetHeight + 12}px; }`
    );
}


const selectedMessages = new Map();
let selectionPeerId = '';

/**
 * Refresh the message-selection toolbar and its selected-item count.

 */
function updateSelectionToolbar() {
    const bar = document.getElementById('waMessageSelectionBar');
    const peerInfo = document.querySelector('.wa-peer-info');
    if (!bar || !peerInfo) return;
    const count = selectedMessages.size;
    bar.classList.toggle('hidden', count === 0);
    peerInfo.classList.toggle('wa-selection-hidden', count > 0);
    if (!count) return;
    document.getElementById('waSelectionCount').textContent =
        count + (count === 1 ? ' message selected' : ' messages selected');
    const only = selectedMessages.values().next().value;
    ['waSelectionForward', 'waSelectionPin', 'waSelectionReact'].forEach(id => {
        const button = document.getElementById(id);
        if (button) button.classList.toggle('hidden', count !== 1 || (only && only.kind === 'call'));
    });
}

/**
 * Toggle the selection state of a message row and synchronize selection controls.
 * @param {*} message - message value.
 * @param {*} row - row value.
 */
function toggleMessageSelection(message, row) {
    if (selectionPeerId && selectionPeerId !== state.activePeerId) selectedMessages.clear();
    selectionPeerId = state.activePeerId;
    if (selectedMessages.has(message.msgId)) selectedMessages.delete(message.msgId);
    else selectedMessages.set(message.msgId, message);
    row.classList.toggle('wa-message-selected', selectedMessages.has(message.msgId));
    updateSelectionToolbar();
}

/**
 * Clear all selected messages and exit the current selection state.

 */
function clearMessageSelection() {
    selectedMessages.clear();
    selectionPeerId = '';
    document.querySelectorAll('.wa-message-selected').forEach(row => row.classList.remove('wa-message-selected'));
    const picker = document.getElementById('waSelectionEmojiPicker');
    if (picker) picker.classList.add('hidden');
    updateSelectionToolbar();
}

/**
 * Bind the message-selection toolbar actions to their corresponding handlers.

 */
function bindSelectionToolbar() {
    const bar = document.getElementById('waMessageSelectionBar');
    if (!bar || bar.dataset.bound === 'true') return;
    bar.dataset.bound = 'true';
    document.getElementById('waSelectionCancel').addEventListener('click', clearMessageSelection);
    document.getElementById('waSelectionForward').addEventListener('click', () => {
        const message = selectedMessages.values().next().value;
        if (!message) return;
        clearMessageSelection();
        actions.openForwardMessagePicker(message);
    });
    document.getElementById('waSelectionPin').addEventListener('click', async () => {
        const message = selectedMessages.values().next().value;
        if (!message) return;
        await actions.setMessagePinned(message, !message.pinnedAt);
        clearMessageSelection();
    });
    document.getElementById('waSelectionDelete').addEventListener('click', async () => {
        const ids = Array.from(selectedMessages.keys());
        const targetPeerId = state.activePeerId;
        if (!ids.length || !targetPeerId) return;
        const confirmed = await openConfirmDialog({
            title: ids.length === 1 ? 'Delete message?' : 'Delete messages?',
            message: ids.length === 1
                ? 'Delete this message from this device?'
                : 'Delete these ' + ids.length + ' messages from this device?',
            confirmLabel: 'Delete',
            cancelLabel: 'Cancel',
            danger: true
        });
        if (!confirmed) return;
        await deleteMessagesLocal(ids, targetPeerId);
        clearMessageSelection();
    });
    document.getElementById('waSelectionReact').addEventListener('click', () => {
        const message = selectedMessages.values().next().value;
        const picker = document.getElementById('waSelectionEmojiPicker');
        if (!message || !picker) return;
        picker.classList.toggle('hidden');
        picker.dataset.msgId = message.msgId;
        const row = Array.from(document.querySelectorAll('.wa-message-row[data-msg-id]')).find(item => item.dataset.msgId === message.msgId);
        if (row) {
            const rect = row.getBoundingClientRect();
            picker.classList.add('is-floating');
            setDynamicCssRule(
                'selection-emoji-pos',
                `#waSelectionEmojiPicker.is-floating { top: ${Math.max(8, rect.top - 54)}px; left: ${Math.max(8, Math.min(window.innerWidth - 258, rect.left + 12))}px; }`
            );
        }
    });
    const picker = document.getElementById('waSelectionEmojiPicker');
    if (picker && picker.dataset.bound !== 'true') {
        picker.dataset.bound = 'true';
        picker.querySelectorAll('button[data-emoji]').forEach(button => button.addEventListener('click', async () => {
            const message = selectedMessages.get(picker.dataset.msgId);
            if (message) await actions.setMessageReaction(message, button.dataset.emoji);
            clearMessageSelection();
        }));
    }
}

let messageSearchResults = [];
let messageSearchIndex = -1;
let messageSearchPeerId = '';
let messageSearchRunId = 0;

/**
 * Update the message-search status display for the current search result.
 * @param {*} message - message value.
 */
function updateMessageSearchStatus(message) {
    const status = document.getElementById('messageSearchStatus');
    if (status) status.textContent = message;
}

/**
 * Search the active conversation for messages matching the supplied query.
 * @param {*} query - query value.
 */
export async function searchConversationMessages(query) {
    const runId = ++messageSearchRunId;
    const peerId = state.activePeerId;
    const term = String(query || '').trim().toLocaleLowerCase();
    if (!peerId || !term) {
        messageSearchResults = [];
        messageSearchIndex = -1;
        updateMessageSearchStatus('Enter a word or phrase');
        return;
    }

    messageSearchPeerId = peerId;
    messageSearchResults = [];
    messageSearchIndex = -1;
    updateMessageSearchStatus('Searching conversation history...');

    try {
        const rawMessages = await WalletStore.messages.listHeadersByPeer(peerId);
        for (let index = 0; index < rawMessages.length; index++) {
            if (state.activePeerId !== peerId || runId !== messageSearchRunId) return;
            const message = await decryptMessageFromStorage(rawMessages[index], peerId, { metadataOnly: true });
            const searchable = [message && message.text, message && message.fileName, message && message.contactName,
                message && message.contactId, message && message.replyTo && message.replyTo.previewText]
                .filter(value => typeof value === 'string').join(' ').toLocaleLowerCase();
            if (searchable.includes(term)) messageSearchResults.push(message.msgId);
            if (index % 100 === 0) updateMessageSearchStatus('Searching history... ' + (index + 1) + ' of ' + rawMessages.length);
        }

        if (state.activePeerId !== peerId || runId !== messageSearchRunId) return;

        if (!messageSearchResults.length) {
            updateMessageSearchStatus('No messages found');
            return;
        }

        messageSearchIndex = 0;
        updateMessageSearchStatus('1 of ' + messageSearchResults.length);
        moveMessageSearch(0);
    } catch (error) {
        updateMessageSearchStatus('Search failed');
    }
}

/**
 * Cancel the active conversation search and clear its temporary navigation state.

 */
export function cancelMessageSearch() {
    messageSearchRunId++;
    messageSearchResults = [];
    messageSearchIndex = -1;
    messageSearchPeerId = '';
}

/**
 * Move the active message-search selection in the requested direction.
 * @param {*} direction - direction value.
 */
export function moveMessageSearch(direction) {
    if (!messageSearchResults.length || messageSearchPeerId !== state.activePeerId) return;
    messageSearchIndex = (messageSearchIndex + direction + messageSearchResults.length) % messageSearchResults.length;
    updateMessageSearchStatus((messageSearchIndex + 1) + ' of ' + messageSearchResults.length);
    scrollToQuotedMessage(document.getElementById('messagesList'), messageSearchResults[messageSearchIndex]).catch(() => {});
}

/**
 * Locate and scroll to a message referenced by a reply or quote.
 * @param {*} listEl - listEl value.
 * @param {*} targetMsgId - targetMsgId value.
 */
async function scrollToQuotedMessage(listEl, targetMsgId) {
    const wantedId = String(targetMsgId || '').trim();
    if (!listEl || !wantedId) return;
    const peerId = state.activePeerId;
    if (!peerId) return;

    /**
     * Find the target message element within the current message list.

     */
const findTarget = () => {
        const rows = listEl.querySelectorAll('.wa-message-row[data-msg-id]');
        for (const row of rows) {
            const localId = String(row.dataset.msgId || '');
            const wireId = String(row.dataset.wireMsgId || '');
            if (localId === wantedId || wireId === wantedId) return row;
        }
        return null;
    };

    let target = findTarget();
    while (!target && state.activePeerId === peerId && threadHasMoreByPeer.get(peerId)) {
        if (loadingOlderPeers.has(peerId)) {
            await new Promise(resolve => setTimeout(resolve, 50));
            if (state.activePeerId !== peerId) return;
            target = findTarget();
            continue;
        }

        const previousCount = (await getPeerMessages(peerId)).length;
        await loadOlderMessages(peerId);
        if (state.activePeerId !== peerId) return;

        target = findTarget();
        const currentCount = (await getPeerMessages(peerId)).length;
        if (!target && currentCount <= previousCount && !loadingOlderPeers.has(peerId)) break;
    }

    if (!target || state.activePeerId !== peerId) return;

    const listRect = listEl.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const targetTop = listEl.scrollTop + targetRect.top - listRect.top -
        Math.max(0, (listEl.clientHeight - target.offsetHeight) / 2);
    listEl.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });

    const bubble = target.querySelector('.wa-bubble');
    if (bubble) {
        bubble.classList.remove('wa-highlight-flash');
        void bubble.offsetWidth;
        bubble.classList.add('wa-highlight-flash');
        setTimeout(() => bubble.classList.remove('wa-highlight-flash'), 2600);
    }
}

/**
 * Render the active conversation thread and optionally preserve scroll position when prepending older messages.
 * @param {*} preserveScrollOnPrepend - preserveScrollOnPrepend value.
 */
export async function renderThread({ preserveScrollOnPrepend = false } = {}) {
    const renderRunId = ++threadRenderRunId;
    const renderPeerSnapshot = state.activePeerId;
    const titleEl = document.getElementById('activePeerTitle');
    const metaEl = document.getElementById('activePeerMeta');
    const avatarEl = document.getElementById('activePeerAvatar');
    const listEl = document.getElementById('messagesList');
    const msgInput = document.getElementById('msgInput');
    const hasTarget = Boolean(state.activePeerId);
    bindSelectionToolbar();
    if (selectionPeerId && selectionPeerId !== state.activePeerId) clearMessageSelection();
    const backBtn = document.getElementById('btnBackToList');
    if (backBtn) backBtn.hidden = !hasTarget;

    msgInput.disabled = !hasTarget;
    const searchButton = document.getElementById('btnSearchMessages');
    if (searchButton) searchButton.disabled = !hasTarget;
    msgInput.placeholder = hasTarget
        ? 'Type a message'
        : 'Select or start a conversation to type...';
    document.getElementById('mediaFileInput').disabled = !hasTarget;
    syncComposerActionButtons();

    if (!hasTarget) {
        const pinnedBar = document.getElementById('pinnedMessageBar');
        if (pinnedBar) { pinnedBar.textContent = ''; pinnedBar.classList.add('hidden'); }
        revokeAllObjectUrls();
        titleEl.textContent = 'Your messages';
        metaEl.textContent = 'Choose or start a conversation';
        metaEl.classList.remove('typing');
        setAvatarContent(avatarEl, '', 'AC');
        avatarEl.classList.remove('wa-avatar-clickable');
        avatarEl.classList.add('wa-avatar-static');
        listEl.textContent = '';
        state.renderedPeerId = null;
        renderedBubbles.clear();

        const empty = document.createElement('div');
        empty.className = 'wa-empty-state';
        const h3 = document.createElement('h3');
        h3.className = 'wa-empty-title';
        h3.textContent = 'No conversation open';
        const p = document.createElement('p');
        p.className = 'wa-empty-thread-copy';
        p.textContent = 'Select a conversation from the list, including Your messages, or paste a contact ID to start chatting.';
        const startBtn = document.createElement('button');
        startBtn.type = 'button';
        startBtn.className = 'btn btn-sm btn-primary wa-btn-accent';
        startBtn.textContent = 'New conversation';
        startBtn.addEventListener('click', () => {
            document.getElementById('chatWorkspace').setAttribute('data-mobile-view', 'list');
            actions.openNewConversationModal();
        });
        empty.appendChild(h3);
        empty.appendChild(p);
        empty.appendChild(startBtn);
        listEl.appendChild(empty);
        return;
    }

    const selfConversation = isSelfConversation();
    const contact = selfConversation ? null : findContact(state.activePeerId);
    const ownProfile = selfConversation && state.wallet ? (state.wallet.profile || {}) : null;
    const displayName = selfConversation
        ? (ownProfile.nickname || 'Your messages')
        : ((contact && contact.nickname) || `Contact ${state.activePeerId.slice(0, 6)}`);
    const threadMsgs = await getPeerMessages(renderPeerSnapshot);
    if (renderRunId !== threadRenderRunId || state.activePeerId !== renderPeerSnapshot) return;

    const pinnedBar = document.getElementById('pinnedMessageBar');
    if (pinnedBar) {
        pinnedBar.textContent = '';
        const pinnedMessages = await getPinnedMessages(renderPeerSnapshot);
        if (renderRunId !== threadRenderRunId || state.activePeerId !== renderPeerSnapshot) return;
        if (pinnedMessages.length) {
            const pinned = pinnedMessages[0];
            const pinnedButton = document.createElement('button');
            pinnedButton.type = 'button';
            pinnedButton.className = 'wa-pinned-message-button';
            pinnedButton.textContent = '📌 ' + previewTextForMessage(pinned);
            pinnedButton.title = 'Go to pinned message';
            pinnedButton.addEventListener('click', () => {
                scrollToQuotedMessage(listEl, pinned.msgId).catch(() => {});
            });
            pinnedBar.appendChild(pinnedButton);
            pinnedBar.classList.remove('hidden');
        } else {
            pinnedBar.classList.add('hidden');
        }
    }

    titleEl.textContent = displayName;
    syncActivePeerMetaUI();
    setAvatarContent(avatarEl, selfConversation ? ownProfile.avatar : (contact && contact.avatar), displayName);
    avatarEl.classList.remove('wa-avatar-static');
    avatarEl.classList.add('wa-avatar-clickable');
    if (avatarEl.dataset.bound !== 'true') {
        avatarEl.dataset.bound = 'true';
        avatarEl.addEventListener('click', () => {
            if (avatarEl.classList.contains('wa-avatar-clickable')) {
                actions.openContactInfo();
            }
        });
    }
    syncCallButtons();

    if (!threadMsgs.length) {
        revokeAllObjectUrls();
        listEl.textContent = '';
        state.renderedPeerId = null;
        renderedBubbles.clear();
        const empty = document.createElement('div');
        empty.className = 'wa-empty-state';
        empty.textContent = 'No messages yet. Type your message in the field below to send it.';
        listEl.appendChild(empty);
        return;
    }

    /**
     * Build the message bubble DOM for a message record and its associated metadata.
     * @param {*} m - m value.
     */
const buildBubble = (m) => {
        const messageRow = document.createElement('div');
        messageRow.className = `wa-message-row ${m.direction === 'out' ? 'mine' : 'theirs'}`;
        messageRow.dataset.msgId = m.msgId;
        messageRow.dataset.wireMsgId = m.wireMsgId || m.msgId;
        if (selectedMessages.has(m.msgId)) messageRow.classList.add('wa-message-selected');
        const bubble = document.createElement('div');
        bubble.className = `wa-bubble ${m.direction === 'out' ? 'mine' : ''}`;
        if (m.forwarded) {
            const forwardedLabel = document.createElement('div');
            forwardedLabel.className = 'wa-forwarded-label';
            forwardedLabel.textContent = '↪ Forwarded';
            bubble.appendChild(forwardedLabel);
        }
        const safeName = WalletStore.sanitizeFileName(m.fileName, m.kind === 'audio' ? 'audio' : 'file');

        const meta = document.createElement('div');
        meta.className = 'wa-bubble-meta';
        const timeSpan = document.createElement('span');
        timeSpan.textContent = formatShortTime(m.createdAt || Date.now());
        meta.appendChild(timeSpan);

        if (m.direction === 'out' && m.kind !== 'call') {
            const tick = document.createElement('span');
            setTickState(tick, !!m.acked, !!m.read);
            meta.appendChild(tick);
        }

        let pressTimer = null;
        let startX = 0;
        let startY = 0;
        let longPressed = false;
        let swiping = false;
        let didSwipe = false;
        /**
         * Cancel the pending long-press timer used by message interaction controls.

         */
const cancelPress = () => { clearTimeout(pressTimer); pressTimer = null; };
        messageRow.addEventListener('pointerdown', event => {
            if (event.pointerType === 'mouse') return;
            longPressed = false;
            swiping = false;
            startX = event.clientX;
            startY = event.clientY;
            cancelPress();
            pressTimer = setTimeout(() => {
                pressTimer = null;
                longPressed = true;
                toggleMessageSelection(m, messageRow);
            }, 500);
        });
        messageRow.addEventListener('pointermove', event => {
            if (!pressTimer) return;
            const dx = event.clientX - startX;
            const dy = event.clientY - startY;
            if (Math.abs(dy) > 12) cancelPress();
            else if (dx > 18) {
                cancelPress();
                swiping = true;
                setDynamicCssRule(
                    'swipe-row',
                    `#messagesList .wa-message-row[data-swipe-active="true"] { transform: translateX(${Math.min(dx, 88)}px); }`
                );
                messageRow.dataset.swipeActive = 'true';
            } else if (Math.abs(dx) > 12) cancelPress();
        });
        messageRow.addEventListener('pointerup', event => {
            cancelPress();
            if (swiping) {
                const dx = event.clientX - startX;
                delete messageRow.dataset.swipeActive;
                didSwipe = true;
                if (dx >= 56 && m.kind !== 'call') {
                    const senderName = m.direction === 'out' ? 'You' : ((contact && contact.nickname) || ('Contact ' + String(m.peerId || '').slice(0, 6)));
                    let previewMediaUrl = '';
                    if (m.kind === 'video') {
                        previewMediaUrl = getMessageMediaUrl(m, 'video') || '';
                    } else if (m.kind === 'file') {
                        const previewMime = WalletStore.resolveSafeMediaMime(
                            m.mimeType || (m.blob && m.blob.type) || '',
                            m.fileName || '',
                            'file',
                            m.dataUrl || ''
                        ).toLowerCase();
                        const isPreviewImage = /^image\/(?:png|jpeg|jpg|webp|gif|avif|bmp)$/i.test(previewMime) ||
                            (typeof m.dataUrl === 'string' && /^data:image\/(?:png|jpeg|jpg|webp|gif|avif|bmp);base64,/i.test(m.dataUrl));
                        if (isPreviewImage) previewMediaUrl = getMessageMediaUrl(m, 'file') || '';
                    }
                    setReplyTo({
                        msgId: m.wireMsgId || m.msgId,
                        senderName,
                        kind: m.kind,
                        previewText: previewTextForMessage(m),
                        previewMediaUrl
                    });
                }
                swiping = false;
            }
        });
        messageRow.addEventListener('pointerleave', () => { cancelPress(); if (swiping) delete messageRow.dataset.swipeActive; });
        messageRow.addEventListener('pointercancel', () => { cancelPress(); delete messageRow.dataset.swipeActive; swiping = false; });
        messageRow.addEventListener('contextmenu', event => event.preventDefault());
        messageRow.addEventListener('click', event => {
            if (longPressed || didSwipe) {
                longPressed = false;
                didSwipe = false;
                event.preventDefault();
                event.stopPropagation();
                return;
            }
            if (selectedMessages.size) {
                event.preventDefault();
                event.stopPropagation();
                toggleMessageSelection(m, messageRow);
            }
        }, true);

        if (m.kind !== 'call' && m.replyTo && m.replyTo.msgId) {
            const quoteBtn = document.createElement('button');
            quoteBtn.type = 'button';
            quoteBtn.className = 'wa-quote-block';
            const quotedMessage = threadMsgs.find(item =>
                item.msgId === m.replyTo.msgId || item.wireMsgId === m.replyTo.msgId
            );
            const quoteContent = document.createElement('span');
            quoteContent.className = 'wa-quote-content';
            const quoteSender = document.createElement('span');
            quoteSender.className = 'wa-quote-sender';
            quoteSender.textContent = m.replyTo.senderName || 'Message';
            const quotePrev = document.createElement('span');
            quotePrev.className = 'wa-quote-preview';
            quotePrev.textContent = m.replyTo.previewText || 'Quoted message';

            let quoteImageUrl = '';
            const quoteIsVideo = !!(quotedMessage && quotedMessage.kind === 'video');
            if (quoteIsVideo) {
                quoteImageUrl = getMessageMediaUrl(quotedMessage, 'video') || '';
            } else if (quotedMessage && quotedMessage.kind === 'file') {
                const quotedMime = WalletStore.resolveSafeMediaMime(
                    quotedMessage.mimeType || (quotedMessage.blob && quotedMessage.blob.type) || '',
                    quotedMessage.fileName || '',
                    'file',
                    quotedMessage.dataUrl || ''
                ).toLowerCase();
                if (/^image\/(?:png|jpeg|jpg|webp|gif|avif|bmp)$/i.test(quotedMime)) {
                    quoteImageUrl = getMessageMediaUrl(quotedMessage, 'file');
                }
            }
            if (quoteImageUrl) {
                const quoteImage = document.createElement(quoteIsVideo ? 'video' : 'img');
                quoteImage.className = 'wa-quote-image';
                quoteImage.src = quoteImageUrl;
                if (quoteIsVideo) {
                    quoteImage.muted = true;
                    quoteImage.playsInline = true;
                    quoteImage.preload = 'metadata';
                    quoteImage.controls = false;
                    quoteImage.setAttribute('aria-label', 'Quoted video preview');
                    quoteImage.addEventListener('loadedmetadata', () => {
                        if (Number.isFinite(quoteImage.duration) && quoteImage.duration > 0) {
                            try { quoteImage.currentTime = Math.min(0.1, quoteImage.duration / 2); } catch (_) {}
                        }
                    }, { once: true });
                } else {
                    quoteImage.alt = 'Quoted image';
                }
                quoteBtn.appendChild(quoteImage);
                quoteBtn.classList.add('has-image');
                if (quoteIsVideo) quoteBtn.classList.add('has-video');
            }
            quoteContent.appendChild(quoteSender);
            quoteContent.appendChild(quotePrev);
            quoteBtn.appendChild(quoteContent);
            quoteBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                scrollToQuotedMessage(listEl, m.replyTo.msgId).catch(() => {});
            });
            bubble.appendChild(quoteBtn);
        }

        if (m.kind === 'audio') {
            const safeAudioUrl = getMessageMediaUrl(m, 'audio');
            if (safeAudioUrl) {
                bubble.classList.add('wa-bubble-audio');
                bubble.appendChild(buildAudioPlayer(safeAudioUrl, m.direction === 'in' ? contact : null, meta, m.msgId));
            } else {
                appendBlockedMediaNotice(bubble, safeName);
            }
            if (typeof m.text === 'string' && m.text.trim()) {
                const cap = document.createElement('div');
                cap.className = 'wa-bubble-caption';
                appendMessageText(cap, m.text.trim());
                bubble.appendChild(cap);
            }
        } else if (m.kind === 'video') {
            bubble.classList.add('wa-bubble-video');
            const safeVideoUrl = getMessageMediaUrl(m, 'video');
            if (safeVideoUrl) {
                const videoWrap = document.createElement('div');
                videoWrap.className = 'wa-video-wrap';

                const video = document.createElement('video');
                video.className = 'wa-video-msg';
                video.controls = false;
                video.src = safeVideoUrl;
                video.setAttribute('aria-label', 'Open video in fullscreen');

                const playOverlay = document.createElement('span');
                playOverlay.className = 'wa-video-play-overlay';
                playOverlay.setAttribute('aria-hidden', 'true');
                setSvgContent(playOverlay, '<svg viewBox="0 0 64 64" focusable="false"><circle cx="32" cy="32" r="29"></circle><path d="M26 19.5 45 32 26 44.5z"></path></svg>');
                videoWrap.appendChild(playOverlay);

                video.addEventListener('click', async event => {
                    event.preventDefault();
                    event.stopPropagation();
                    video.controls = true;
                    /**
                     * Synchronize message media controls after the document's fullscreen state changes.

                     */
const onFullscreenChange = () => {
                        if (document.fullscreenElement === video) return;
                        video.controls = false;
                        document.removeEventListener('fullscreenchange', onFullscreenChange);
                    };
                    document.addEventListener('fullscreenchange', onFullscreenChange);
                    video.addEventListener('webkitendfullscreen', () => {
                        video.controls = false;
                    }, { once: true });
                    const playPromise = video.play();
                    if (playPromise && typeof playPromise.catch === 'function') {
                        playPromise.catch(() => {});
                    }
                    const opened = await enterVideoFullscreen(video);
                    if (!opened) {
                        video.pause();
                        video.controls = false;
                        document.removeEventListener('fullscreenchange', onFullscreenChange);
                    }
                });

                const sizeLabel = document.createElement('span');
                sizeLabel.className = 'wa-video-size';
                sizeLabel.textContent = formatVideoFileSize(
                    m.blob instanceof Blob ? m.blob.size : estimateDataUrlSize(m.dataUrl)
                );
                meta.classList.add('wa-bubble-meta-video');
                meta.insertBefore(sizeLabel, meta.firstChild);

                if (!(m.blob instanceof Blob) && !m.dataUrl) {
                    fetch(safeVideoUrl).then(response => {
                        if (!response.ok) throw new Error('Video size unavailable');
                        return response.blob();
                    }).then(blob => {
                        sizeLabel.textContent = formatVideoFileSize(blob.size);
                    }).catch(() => {});
                }

                videoWrap.appendChild(video);
                videoWrap.appendChild(meta);
                bubble.appendChild(videoWrap);
            } else {
                appendBlockedMediaNotice(bubble, safeName);
            }
            if (typeof m.text === 'string' && m.text.trim()) {
                const cap = document.createElement('div');
                cap.className = 'wa-bubble-caption';
                appendMessageText(cap, m.text.trim());
                bubble.appendChild(cap);
            }
        } else if (m.kind === 'call') {
            bubble.classList.add('wa-bubble-call');
            const isVideoCall = m.callMediaType === 'video';
            const isMissed = m.callStatus === 'no-answer' && m.direction === 'in';
            const isDeclined = m.callStatus === 'rejected';
            const isWarning = isMissed || isDeclined;

            const card = document.createElement('div');
            card.className = 'wa-call-history-card';
            const icon = document.createElement('span');
            icon.className = `wa-call-history-icon ${isWarning ? 'missed' : ''}`;
            setSvgContent(icon, isVideoCall ? VIDEO_CALL_ICON_SVG : AUDIO_CALL_ICON_SVG);

            const content = document.createElement('div');
            content.className = 'wa-call-history-content';
            const title = document.createElement('div');
            title.className = `wa-call-history-title ${isWarning ? 'missed' : ''}`;
            title.textContent = m.direction === 'out'
                ? (isVideoCall ? 'Outgoing video call' : 'Outgoing voice call')
                : (isVideoCall ? 'Incoming video call' : 'Incoming voice call');
            content.appendChild(title);

            if (m.callStatus === 'rejected') {
                const detail = document.createElement('div');
                detail.className = 'wa-call-history-detail';
                detail.textContent = isVideoCall ? 'Video call declined' : 'Call declined';
                content.appendChild(detail);
            } else if (m.callStatus === 'completed') {
                const detail = document.createElement('div');
                detail.className = 'wa-call-history-detail';
                detail.textContent = 'Duration ' + formatCallDuration(m.durationSeconds);
                content.appendChild(detail);
            } else if (m.callStatus === 'no-answer' && m.direction === 'in') {
                const detail = document.createElement('div');
                detail.className = 'wa-call-history-detail';
                detail.textContent = isVideoCall ? 'Missed video call' : 'Missed voice call';
                content.appendChild(detail);
            } else if (m.callStatus === 'no-answer' || m.callStatus === 'cancelled') {
                const detail = document.createElement('div');
                detail.className = 'wa-call-history-detail';
                detail.textContent = m.callStatus === 'no-answer' ? 'No answer' : 'Cancelled';
                content.appendChild(detail);
            }

            const callsDisabled = selfConversation || !contact || contact.status !== 'accepted' || Boolean(state.voiceCall);
            const callbackBtn = document.createElement('button');
            callbackBtn.type = 'button';
            callbackBtn.className = 'wa-call-callback-btn';
            callbackBtn.title = isVideoCall ? 'Call back with video' : 'Call back';
            callbackBtn.setAttribute('aria-label', callbackBtn.title);
            callbackBtn.disabled = callsDisabled;
            setSvgContent(callbackBtn, isVideoCall ? VIDEO_CALL_ICON_SVG : AUDIO_CALL_ICON_SVG);
            callbackBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                if (callbackBtn.disabled) return;
                actions.startVoiceCall(renderPeerSnapshot, isVideoCall ? 'video' : 'audio').catch(() => {});
            });

            card.appendChild(icon);
            card.appendChild(content);
            card.appendChild(callbackBtn);
            bubble.appendChild(card);
        } else if (m.kind === 'contact') {
            bubble.classList.add('wa-bubble-contact');
            const contactCard = document.createElement('div');
            contactCard.className = 'wa-shared-contact-card';

            const profile = document.createElement('div');
            profile.className = 'wa-shared-contact-profile';
            const avatar = document.createElement('div');
            avatar.className = 'wa-shared-contact-avatar';
            const sharedAvatar = WalletStore.sanitizeAvatarUrl(m.contactAvatar || '');
            if (sharedAvatar) {
                const image = document.createElement('img');
                image.src = sharedAvatar;
                image.alt = '';
                image.loading = 'lazy';
                avatar.appendChild(image);
            } else {
                avatar.textContent = (m.contactName || 'C').trim().charAt(0).toUpperCase();
            }

            const name = document.createElement('div');
            name.className = 'wa-shared-contact-name';
            name.textContent = WalletStore.cleanText(m.contactName || '', 80) || 'Contact';
            profile.appendChild(avatar);
            profile.appendChild(name);
            contactCard.appendChild(profile);

            const divider = document.createElement('div');
            divider.className = 'wa-shared-contact-divider';
            contactCard.appendChild(divider);

            const actionsEl = document.createElement('div');
            actionsEl.className = 'wa-shared-contact-actions';
            const chatAction = document.createElement('button');
            chatAction.type = 'button';
            chatAction.textContent = 'Chat';
            chatAction.addEventListener('click', event => {
                event.stopPropagation();
                actions.openSharedContact(m.contactId, m.contactName, m.contactAvatar, false);
            });
            const callAction = document.createElement('button');
            callAction.type = 'button';
            callAction.textContent = 'Call';
            callAction.addEventListener('click', event => {
                event.stopPropagation();
                actions.openSharedContact(m.contactId, m.contactName, m.contactAvatar, true);
            });
            actionsEl.appendChild(chatAction);
            actionsEl.appendChild(callAction);
            contactCard.appendChild(actionsEl);
            bubble.appendChild(contactCard);
        } else if (m.kind === 'file') {
            const safeFileUrl = getMessageMediaUrl(m, 'file');
            const mime = WalletStore.resolveSafeMediaMime(
                m.mimeType || (m.blob && m.blob.type) || '',
                m.fileName || '',
                'file',
                m.dataUrl || ''
            ).toLowerCase();
            const isRasterImage = /^image\/(?:png|jpeg|jpg|webp|gif|avif|bmp)$/i.test(mime) ||
                (typeof m.dataUrl === 'string' && /^data:image\/(?:png|jpeg|jpg|webp|gif|avif|bmp);base64,/i.test(m.dataUrl));
            if (safeFileUrl && isRasterImage) {
                bubble.classList.add('wa-bubble-image');
                const imageWrap = document.createElement('div');
                imageWrap.className = 'wa-image-wrap';
                const img = document.createElement('img');
                img.src = safeFileUrl;
                img.alt = safeName;
                img.className = 'wa-media-img';
                img.title = 'Click to expand';
                img.addEventListener('click', (e) => {
                    if (longPressed) {
                        longPressed = false;
                        return;
                    }
                    e.stopPropagation();
                    openImageViewer(safeFileUrl, safeName);
                });
                imageWrap.appendChild(img);
                imageWrap.appendChild(meta);
                bubble.appendChild(imageWrap);
            } else if (safeFileUrl) {
                const extensionMatch = safeName.match(/\.([a-z0-9]{1,8})$/i);
                const extension = extensionMatch ? extensionMatch[1].toUpperCase() : 'FILE';
                const mimeLabels = {
                    'application/pdf': 'PDF document',
                    'application/msword': 'Word document',
                    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'Word document',
                    'application/vnd.ms-excel': 'Excel spreadsheet',
                    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'Excel spreadsheet',
                    'application/vnd.ms-powerpoint': 'PowerPoint presentation',
                    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'PowerPoint presentation',
                    'application/zip': 'ZIP archive',
                    'application/json': 'JSON file',
                    'text/plain': 'Text document',
                    'text/csv': 'CSV spreadsheet',
                    'text/markdown': 'Markdown document',
                    'application/rtf': 'Rich text document'
                };
                const fileSize = m.blob instanceof Blob
                    ? m.blob.size
                    : estimateDataUrlSize(m.dataUrl || '');
                const fileType = mimeLabels[mime] || (mime.startsWith('text/') ? 'Text document' : 'File');
                const fileCard = document.createElement('a');
                fileCard.className = 'wa-document-card';
                fileCard.href = safeFileUrl;
                fileCard.download = safeName;
                fileCard.rel = 'noopener noreferrer';
                fileCard.setAttribute('aria-label', 'Download ' + safeName);

                const fileIcon = document.createElement('span');
                fileIcon.className = 'wa-document-icon';
                fileIcon.dataset.extension = extension;
                fileIcon.textContent = extension.length > 5 ? extension.slice(0, 5) : extension;

                const fileInfo = document.createElement('span');
                fileInfo.className = 'wa-document-info';
                const fileName = document.createElement('span');
                fileName.className = 'wa-document-name';
                fileName.textContent = safeName;
                const fileDetails = document.createElement('span');
                fileDetails.className = 'wa-document-details';
                fileDetails.textContent = fileType + (fileSize ? ' · ' + formatFileSize(fileSize) : '');

                const downloadIcon = document.createElement('span');
                downloadIcon.className = 'wa-document-download';
                downloadIcon.setAttribute('aria-hidden', 'true');
                setSvgContent(downloadIcon, '<svg viewBox="0 0 24 24" focusable="false"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><path d="m7 10 5 5 5-5M12 15V3"></path></svg>');

                fileInfo.append(fileName, fileDetails);
                fileCard.append(fileIcon, fileInfo, downloadIcon);
                bubble.appendChild(fileCard);
            } else {
                appendBlockedMediaNotice(bubble, safeName);
            }
            if (typeof m.text === 'string' && m.text.trim()) {
                const cap = document.createElement('div');
                cap.className = 'wa-bubble-caption';
                appendMessageText(cap, m.text.trim());
                bubble.appendChild(cap);
            }
        } else {
            const textDiv = document.createElement('div');
            appendMessageText(textDiv, typeof m.text === 'string' ? m.text : '');
            bubble.appendChild(textDiv);
        }

        if (!meta.parentNode) bubble.appendChild(meta);
        messageRow.appendChild(bubble);

        if (Array.isArray(m.reactions) && m.reactions.length) {
            const groups = new Map();
            const ownId = String(state.wallet && state.wallet.identity && state.wallet.identity.id || '');
            m.reactions.forEach(reaction => {
                if (!reaction || typeof reaction.emoji !== 'string' || typeof reaction.peerId !== 'string') return;
                const group = groups.get(reaction.emoji) || { count: 0, own: false };
                group.count++;
                if (reaction.peerId === ownId) group.own = true;
                groups.set(reaction.emoji, group);
            });
            if (groups.size) {
                const reactionBar = document.createElement('div');
                reactionBar.className = 'wa-message-reactions';
                groups.forEach((group, emoji) => {
                    const reactionButton = document.createElement('button');
                    reactionButton.type = 'button';
                    reactionButton.className = 'wa-message-reaction' + (group.own ? ' active' : '');
                    reactionButton.textContent = emoji + (group.count > 1 ? ' ' + group.count : '');
                    reactionButton.title = 'React with ' + emoji;
                    reactionButton.addEventListener('click', event => {
                        event.stopPropagation();
                        actions.setMessageReaction(m, emoji).catch(() => {});
                    });
                    reactionBar.appendChild(reactionButton);
                });
                messageRow.appendChild(reactionBar);
            }
        }
        return messageRow;
    };

    const openingThread = state.renderedPeerId !== state.activePeerId;
    const prevBottomOffset = preserveScrollOnPrepend ? (listEl.scrollHeight - listEl.scrollTop) : 0;
    if (openingThread) {
        revokeAllObjectUrls();
        listEl.textContent = '';
        renderedBubbles.clear();
        state.renderedPeerId = state.activePeerId;
    }

    const hasMore = Boolean(threadHasMoreByPeer.get(state.activePeerId));
    let loadMoreWrap = document.getElementById('waLoadMoreWrap');
    if (hasMore) {
        if (!loadMoreWrap || loadMoreWrap.parentElement !== listEl) {
            loadMoreWrap = document.createElement('div');
            loadMoreWrap.id = 'waLoadMoreWrap';
            loadMoreWrap.className = 'wa-load-more-wrap';
            const loadMoreBtn = document.createElement('button');
            loadMoreBtn.type = 'button';
            loadMoreBtn.className = 'wa-load-more-btn';
            loadMoreBtn.textContent = 'Load earlier messages';
            loadMoreBtn.addEventListener('click', async () => {
                loadMoreBtn.disabled = true;
                loadMoreBtn.textContent = 'Loading...';
                await loadOlderMessages(state.activePeerId);
            });
            loadMoreWrap.appendChild(loadMoreBtn);
            listEl.prepend(loadMoreWrap);
        } else {
            const btn = loadMoreWrap.querySelector('.wa-load-more-btn');
            if (btn) {
                btn.disabled = loadingOlderPeers.has(state.activePeerId);
                btn.textContent = loadingOlderPeers.has(state.activePeerId) ? 'Loading...' : 'Load earlier messages';
            }
        }
    } else if (loadMoreWrap) {
        loadMoreWrap.remove();
        loadMoreWrap = null;
    }

    const wasNearBottom = isNearBottom(listEl);
    let addedBottomCount = 0;
    let prependedCount = 0;
    const wantedIds = new Set(threadMsgs.map(m => m.msgId));
    for (const [id, entry] of renderedBubbles) {
        if (!wantedIds.has(id)) {
            revokeObjectUrlForMessage(id);
            entry.el.remove();
            renderedBubbles.delete(id);
        }
    }

    const firstRenderedEl = listEl.querySelector('.wa-message-row[data-msg-id]');
    const firstRenderedEntry = firstRenderedEl
        ? renderedBubbles.get(firstRenderedEl.dataset.msgId)
        : null;
    const firstRenderedCreatedAt = firstRenderedEntry
        ? firstRenderedEntry.createdAt
        : Infinity;

    const prependFrag = document.createDocumentFragment();
    const appendFrag = document.createDocumentFragment();

    threadMsgs.forEach(m => {
        const existing = renderedBubbles.get(m.msgId);
        if (existing) {
            const normalizedMediaType = m.callMediaType === 'video' ? 'video' : 'audio';
            const reactionsKey = JSON.stringify(m.reactions || []);
            if (existing.reactionsKey !== reactionsKey || existing.forwarded !== !!m.forwarded) {
                const updatedEl = buildBubble(m);
                existing.el.replaceWith(updatedEl);
                renderedBubbles.set(m.msgId, { ...existing, el: updatedEl, reactionsKey, forwarded: !!m.forwarded });
                return;
            }
            if (m.kind === 'call' && (
                existing.callStatus !== (m.callStatus || '') ||
                existing.callMediaType !== normalizedMediaType ||
                existing.durationSeconds !== (Number.isFinite(m.durationSeconds) ? m.durationSeconds : 0)
            )) {
                const updatedEl = buildBubble(m);
                existing.el.replaceWith(updatedEl);
                renderedBubbles.set(m.msgId, {
                    ...existing,
                    el: updatedEl,
                    callStatus: m.callStatus || '',
                    callMediaType: normalizedMediaType,
                    durationSeconds: Number.isFinite(m.durationSeconds) ? m.durationSeconds : 0
                });
            }
            if (m.direction === 'out' && m.kind !== 'call' && (existing.acked !== !!m.acked || existing.read !== !!m.read)) {
                const tick = existing.el.querySelector('.wa-tick');
                if (tick) setTickState(tick, !!m.acked, !!m.read);
                existing.acked = !!m.acked;
                existing.read = !!m.read;
            }
            return;
        }
        const el = buildBubble(m);
        const created = Number.isFinite(m.createdAt) ? m.createdAt : 0;
        renderedBubbles.set(m.msgId, {
            el,
            acked: !!m.acked,
            read: !!m.read,
            createdAt: created,
            callStatus: m.callStatus || '',
            callMediaType: m.callMediaType === 'video' ? 'video' : 'audio',
            durationSeconds: Number.isFinite(m.durationSeconds) ? m.durationSeconds : 0,
            reactionsKey: JSON.stringify(m.reactions || []),
            forwarded: !!m.forwarded
        });
        if (!openingThread && firstRenderedEl && created <= firstRenderedCreatedAt) {
            prependFrag.appendChild(el);
            prependedCount++;
        } else {
            appendFrag.appendChild(el);
            addedBottomCount++;
        }
    });

    if (prependedCount > 0 && firstRenderedEl) {
        listEl.insertBefore(prependFrag, firstRenderedEl);
    }
    if (addedBottomCount > 0) {
        listEl.appendChild(appendFrag);
    }
    syncCallButtons();

    if (openingThread) {
        listEl.scrollTop = listEl.scrollHeight;
        state.unreadBelow = 0;
        requestAnimationFrame(() => {
            if (renderRunId !== threadRenderRunId || state.activePeerId !== renderPeerSnapshot) return;
            listEl.scrollTop = listEl.scrollHeight;
            state.unreadBelow = 0;
            updateJumpButton();
        });
    } else if (preserveScrollOnPrepend && prependedCount > 0) {
        listEl.scrollTop = Math.max(0, listEl.scrollHeight - prevBottomOffset);
    } else if (addedBottomCount > 0) {
        if (wasNearBottom) {
            listEl.scrollTop = listEl.scrollHeight;
            state.unreadBelow = 0;
        } else {
            state.unreadBelow += addedBottomCount;
        }
    }
    updateJumpButton();
    markThreadAsRead(renderPeerSnapshot);
}

/**
 * Leave the currently selected conversation and reset its active view state.

 */
export function leaveActiveConversation() {
    setEmojiPopupOpen(false);
    stopActiveRecording({ discard: true });
    clearReplyTo();
    if (state.localTypingPeerId) {
        stopLocalTyping(state.localTypingPeerId);
    }
    state.activePeerId = '';
    document.getElementById('chatWorkspace').setAttribute('data-mobile-view', 'list');
    renderContactsSidebar();
    renderThread();
}

/**
 * Select a peer conversation and update the messenger's active conversation state.
 * @param {*} id - id value.
 */
export function selectPeer(id) {
    if (!WalletStore.isValidPeerKey(id)) return;
    const nextPeerId = id;
    if (state.activePeerId && state.activePeerId !== nextPeerId) {
        stopActiveRecording({ discard: true });
        clearReplyTo();
    }
    if (state.voiceCall && state.voiceCall.peerId !== nextPeerId) {
        syncCallButtons();
    }
    if (state.localTypingPeerId && state.localTypingPeerId !== nextPeerId) {
        stopLocalTyping(state.localTypingPeerId);
    }
    state.activePeerId = nextPeerId;
    state.renderedPeerId = null;
    if (window.parent !== window && validatedHostOrigin) {
        window.parent.postMessage({
            type: 'AUTHCHAIN_CHAT_ACTIVE_PEER',
            peerId: nextPeerId
        }, validatedHostOrigin);
    }
    syncCallButtons();
    document.getElementById('chatWorkspace').setAttribute('data-mobile-view', 'thread');
    renderContactsSidebar();
    renderThread();
    if (!isSelfConversation() && state.client && state.client.isConnected()) {
        state.client.checkPresence([state.activePeerId]);
        if (!state.client.isPeerOpen(state.activePeerId) && peerPresence.get(state.activePeerId)) {
            actions.maybeConnectToPeer(state.activePeerId).catch(() => {});
        }
    }
}
