/**
 * @file chat/storage.mjs
 * @description Encrypted IndexedDB message persistence, cache hydration, typing/read receipts, and call history.
 * @license The MIT License (MIT) - [https://github.com/authchainjs/authchainjs.github.io/blob/master/LICENSE]
 * @copyright Copyright (c) 2026 Lauro Moraes - [https://github.com/subversivo58]
 */

import { WalletStore } from '../wallet-store.mjs'
import { AuthChainClient } from '../sdk/authchain.mjs'
import {
    MAX_TRANSFER_BYTES,
    MEDIA_CRYPTO_BLOCK_BYTES,
    THREAD_PAGE_SIZE,
    actions,
    broadcastSyncEvent,
    ephemeralEncryptedMedia,
    estimateDataUrlSize,
    finalizingInboundMedia,
    flushingPeers,
    findContact,
    isConversationActivelyViewed,
    lastMsgByPeer,
    lastCallAttemptAt,
    loadingOlderPeers,
    notifyHostUnreadCount,
    openConfirmDialog,
    peerTypingState,
    peerPresence,
    pendingDialTimers,
    pendingReadReceipts,
    processedInboundIds,
    pinnedMessagesByPeer,
    renderedBubbles,
    resolvePeerPublicKey,
    recordPeerActivity,
    revokeObjectUrlForMessage,
    setTickState,
    state,
    tempTrustedKeys,
    syncActivePeerMetaUI,
    threadHasMoreByPeer,
    threadMessagesCache,
    toSummaryMsg,
    unreadCountByPeer
} from './state.mjs';

/**
 * Encrypt message content at rest with the same ECDH AES-GCM key used by this conversation.
 * IndexedDB keeps only routing/status metadata in clear; content and attachments are ciphertext.
 */
export async function encryptMessageForStorage(message) {
    if (!message || message.kind === 'call' || message.storageVersion === 1) return message;
    if (!state.keyBundle || !state.keyBundle.privateKeyJwk) {
        throw new Error('Unlock the wallet before storing encrypted conversation history.');
    }

    const payload = {};
    const record = { ...message };
    const contentFields = [
        'text', 'dataUrl', 'fileName', 'mimeType',
        'contactId', 'contactName', 'contactAvatar', 'replyTo', 'blob',
        'forwarded', 'reactions', 'pinnedAt', 'pinnedBy', 'wireMsgId'
    ];
    for (const field of contentFields) {
        if (Object.prototype.hasOwnProperty.call(record, field)) {
            payload[field] = record[field];
            delete record[field];
        }
    }
    if (!Object.keys(payload).length) return record;

    const blob = payload.blob instanceof Blob ? payload.blob : null;
    delete payload.blob;
    if (blob && blob.size > MAX_TRANSFER_BYTES) {
        throw new Error('Attachment exceeds the supported local storage size.');
    }
    const totalChunks = blob ? Math.max(1, Math.ceil(blob.size / MEDIA_CRYPTO_BLOCK_BYTES)) : 0;
    payload.hasBlob = Boolean(blob);
    payload.blobType = blob ? (blob.type || payload.mimeType || '') : '';
    payload.mimeType = payload.mimeType || payload.blobType || '';
    payload.blobSize = blob ? blob.size : 0;
    payload.blobChunkCount = totalChunks;

    const peerPublicKey = await resolvePeerPublicKey(message.peerId);
    const aesKey = await AuthChainClient.deriveSharedAesKey(state.keyBundle.privateKeyJwk, peerPublicKey);
    const baseAad = [
        message.msgId, message.peerId, message.direction, message.kind, message.createdAt
    ];
    const headerIv = crypto.getRandomValues(new Uint8Array(12));
    const headerAad = new TextEncoder().encode(JSON.stringify([...baseAad, 'header']));
    const headerBytes = new TextEncoder().encode(JSON.stringify(payload));
    const headerCiphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: headerIv, additionalData: headerAad },
        aesKey,
        headerBytes
    );

    const storageBlobChunks = [];
    for (let index = 0; index < totalChunks; index++) {
        const start = index * MEDIA_CRYPTO_BLOCK_BYTES;
        const end = Math.min(blob.size, start + MEDIA_CRYPTO_BLOCK_BYTES);
        const plainBytes = new Uint8Array(await blob.slice(start, end).arrayBuffer());
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const aad = new TextEncoder().encode(JSON.stringify([...baseAad, 'blob', index, totalChunks]));
        const ciphertext = await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv, additionalData: aad },
            aesKey,
            plainBytes
        );
        storageBlobChunks.push({ iv, ciphertext });
    }

    return {
        ...record,
        storageVersion: 1,
        storageIv: headerIv,
        storageCiphertext: headerCiphertext,
        storageBlobChunks
    };
}

/**
 * Decrypt a locally stored message using the conversation's existing ECDH key.
 * When `metadataOnly` is true, only the header ciphertext is decrypted and Blob chunks are not loaded.
 */
export async function decryptMessageFromStorage(message, peerId = '', { metadataOnly = false } = {}) {
    if (!message || message.storageVersion !== 1) {
        if (metadataOnly && message) {
            const copy = { ...message };
            const rawBlobType = (copy.blob instanceof Blob ? copy.blob.type : '') || copy.blobType || '';
            if (!copy.mimeType && rawBlobType) {
                copy.mimeType = rawBlobType;
            }
            copy.hasBlob = Boolean(copy.hasBlob || copy.blob instanceof Blob);
            if (!Number.isFinite(copy.fileSize) || copy.fileSize <= 0) {
                copy.fileSize = Number.isFinite(copy.blobSize) && copy.blobSize > 0
                    ? copy.blobSize
                    : (copy.blob instanceof Blob ? copy.blob.size : estimateDataUrlSize(copy.dataUrl || ''));
            }
            return copy;
        }
        return message;
    }
    if (!state.keyBundle || !state.keyBundle.privateKeyJwk) {
        throw new Error('Unlock the wallet to read encrypted conversation history.');
    }

    const targetPeerId = peerId || message.peerId;
    const peerPublicKey = await resolvePeerPublicKey(targetPeerId);
    const aesKey = await AuthChainClient.deriveSharedAesKey(state.keyBundle.privateKeyJwk, peerPublicKey);
    const baseAad = [
        message.msgId, message.peerId, message.direction, message.kind, message.createdAt
    ];
    const headerAad = new TextEncoder().encode(JSON.stringify([...baseAad, 'header']));
    const headerBuffer = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: message.storageIv, additionalData: headerAad },
        aesKey,
        message.storageCiphertext
    );
    const payload = JSON.parse(new TextDecoder().decode(headerBuffer));
    const result = { ...message, ...payload };
    if (!result.mimeType && payload.blobType) {
        result.mimeType = payload.blobType;
    }

    if (metadataOnly) {
        result.hasBlob = Boolean(payload.hasBlob || message.hasBlob);
        result.blobSize = Number.isFinite(payload.blobSize) ? payload.blobSize : 0;
        result.fileSize = result.hasBlob
            ? result.blobSize
            : estimateDataUrlSize(payload.dataUrl || '');
    } else if (payload.hasBlob) {
        const encryptedChunks = Array.isArray(message.storageBlobChunks) ? message.storageBlobChunks : [];
        const totalChunks = payload.blobChunkCount;
        if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > 4096 || encryptedChunks.length !== totalChunks) {
            throw new Error('Invalid encrypted attachment record.');
        }
        const plainParts = [];
        let plainSize = 0;
        for (let index = 0; index < totalChunks; index++) {
            const chunk = encryptedChunks[index];
            if (!chunk || !chunk.iv || !chunk.ciphertext) {
                throw new Error('Incomplete encrypted attachment block.');
            }
            const aad = new TextEncoder().encode(JSON.stringify([...baseAad, 'blob', index, totalChunks]));
            const plainBuffer = await crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: chunk.iv, additionalData: aad },
                aesKey,
                chunk.ciphertext
            );
            const plainBytes = new Uint8Array(plainBuffer);
            plainSize += plainBytes.byteLength;
            plainParts.push(plainBytes);
        }
        if (plainSize !== payload.blobSize) {
            throw new Error('Encrypted attachment size mismatch.');
        }
        result.blob = new Blob(plainParts, { type: payload.blobType || payload.mimeType || '' });
    }

    if (!metadataOnly) {
        delete result.hasBlob;
        delete result.blobSize;
    }
    delete result.blobType;
    delete result.blobChunkCount;
    delete result.storageVersion;
    delete result.storageIv;
    delete result.storageCiphertext;
    delete result.storageBlobChunks;
    return result;
}

/**
 * Persist a message record through the wallet storage message API.
 * @param {*} message - message value.
 */
export async function saveMessageToStorage(message) {
    const encrypted = await encryptMessageForStorage(message);
    const result = await WalletStore.messages.save(encrypted);
    if (result && encrypted && encrypted.peerId) {
        broadcastSyncEvent({ type: 'storage-sync', peerId: encrypted.peerId });
    }
    return result;
}

/**
 * Persist a message and its outgoing queue entry as one storage operation.
 * @param {*} message - message value.
 * @param {*} outboxItem - outboxItem value.
 */
export async function saveMessageAndQueueToStorage(message, outboxItem) {
    const encrypted = await encryptMessageForStorage(message);
    const result = await WalletStore.messages.saveAndQueue(encrypted, outboxItem);
    if (result && encrypted && encrypted.peerId) {
        broadcastSyncEvent({ type: 'storage-sync', peerId: encrypted.peerId });
    }
    return result;
}

/**
 * Restore a stored message and decrypt its content for the specified conversation when required.
 * @param {*} message - message value.
 * @param {*} peerId - peerId value.
 */
export async function restoreMessageFromStorage(message, peerId = '') {
    const restored = await decryptMessageFromStorage(message, peerId);
    if (message && message.storageVersion !== 1 && message.kind !== 'call' && state.keyBundle) {
        await saveMessageToStorage(restored);
    }
    return restored;
}

/**
 * Decrypt a `getPeerSummary()` latest-message record safely before storing it in `lastMsgByPeer`.
 */
export async function resolveDecryptedLastMsg(summary, peerId) {
    if (!summary || !summary.lastMsg) return null;
    const decrypted = await decryptMessageFromStorage(summary.lastMsg, peerId, { metadataOnly: true });
    return toSummaryMsg(decrypted);
}

/**
 * Populate the in-memory message and conversation caches from persisted storage.

 */
export async function hydrateMessageCaches() {
    const outboxItems = await WalletStore.outbox.list();
    state.outboxPeerIds = new Set(outboxItems.map(item => item.toId).filter(Boolean));

    const knownPeerIds = new Set();
    const ownId = String(state.wallet && state.wallet.identity && state.wallet.identity.id || '');
    if (WalletStore.isValidPeerKey(ownId)) knownPeerIds.add(ownId);
    (state.wallet.contacts || []).forEach(c => {
        if (c && c.status !== 'blocked' && WalletStore.isValidPeerKey(c.id)) {
            knownPeerIds.add(c.id);
        }
    });
    state.outboxPeerIds.forEach(pid => {
        if (WalletStore.isValidPeerKey(pid)) knownPeerIds.add(pid);
    });
    if (state.activePeerId && WalletStore.isValidPeerKey(state.activePeerId)) {
        knownPeerIds.add(state.activePeerId);
    }

    lastMsgByPeer.clear();
    unreadCountByPeer.clear();
    await Promise.all(Array.from(knownPeerIds).map(async (pid) => {
        try {
            const summary = await WalletStore.messages.getPeerSummary(pid);
            const lastMsg = await resolveDecryptedLastMsg(summary, pid);
            if (lastMsg) {
                lastMsgByPeer.set(pid, lastMsg);
            }
            if (summary && summary.unreadCount > 0) {
                unreadCountByPeer.set(pid, summary.unreadCount);
            }
        } catch (_) {}
    }));
    state.cachesHydrated = true;
}

/**
 * Retrieve the stored messages associated with a peer and restore their displayable content.
 * @param {*} peerId - peerId value.
 */
export async function getPeerMessages(peerId) {
    if (threadMessagesCache.has(peerId)) {
        return threadMessagesCache.get(peerId);
    }
    const res = await WalletStore.messages.listRecentByPeer(peerId, THREAD_PAGE_SIZE);
    const rawList = (res && Array.isArray(res.items) ? res.items : []);
    const list = await Promise.all(rawList.map(message => restoreMessageFromStorage(message, peerId)));
    list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    threadMessagesCache.set(peerId, list);
    threadHasMoreByPeer.set(peerId, Boolean(res && res.hasMore));
    if (list.length) {
        lastMsgByPeer.set(peerId, toSummaryMsg(list[list.length - 1]));
    }
    return list;
}

/**
 * Load the pinned messages for a peer conversation.
 * @param {*} peerId - peerId value.
 */
export async function getPinnedMessages(peerId) {
    if (pinnedMessagesByPeer.has(peerId)) return pinnedMessagesByPeer.get(peerId);
    const rawMessages = await WalletStore.messages.listByPeer(peerId);
    const restored = await Promise.all(rawMessages
        .filter(message => message && message.kind !== 'call')
        .map(message => decryptMessageFromStorage(message, peerId, { metadataOnly: true }).catch(() => null)));
    const pinned = restored
        .filter(message => message && Number(message.pinnedAt) > 0)
        .sort((a, b) => b.pinnedAt - a.pinnedAt);
    pinnedMessagesByPeer.set(peerId, pinned);
    return pinned;
}

/**
 * Load an earlier page of messages for the currently active conversation.
 * @param {*} peerId - peerId value.
 */
export async function loadOlderMessages(peerId) {
    if (!peerId || loadingOlderPeers.has(peerId) || !threadHasMoreByPeer.get(peerId)) return;
    loadingOlderPeers.add(peerId);
    try {
        const current = await getPeerMessages(peerId);
        if (!current.length) {
            threadHasMoreByPeer.set(peerId, false);
            return;
        }
        const oldestCreatedAt = current[0].createdAt || 0;
        const excludeIds = new Set(current.map(m => m.msgId));
        const res = await WalletStore.messages.listRecentByPeer(peerId, THREAD_PAGE_SIZE, oldestCreatedAt, excludeIds);
        const olderRaw = (res && Array.isArray(res.items) ? res.items : [])
            .filter(m => !excludeIds.has(m.msgId));
        const older = await Promise.all(olderRaw.map(message => restoreMessageFromStorage(message, peerId)));
        threadHasMoreByPeer.set(peerId, Boolean(res && res.hasMore));
        if (older.length) {
            const merged = [...older, ...current].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
            threadMessagesCache.set(peerId, merged);
        }
        if (state.activePeerId === peerId) {
            await actions.renderThread({ preserveScrollOnPrepend: true });
        }
    } finally {
        loadingOlderPeers.delete(peerId);
    }
}

/**
 * Update the in-memory conversation cache with a message and optionally record peer activity.
 * @param {*} msg - msg value.
 * @param {*} activity - activity value.
 * @param {*} activityAt - activityAt value.
 */
export function recordMessageInCache(msg, { activity = true, activityAt = Date.now() } = {}) {
    if (threadMessagesCache.has(msg.peerId)) {
        const list = threadMessagesCache.get(msg.peerId);
        const idx = list.findIndex(item => item.msgId === msg.msgId);
        if (idx >= 0) list[idx] = msg;
        else list.push(msg);
        list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        threadMessagesCache.set(msg.peerId, list);
    }
    const prev = lastMsgByPeer.get(msg.peerId);
    if (!prev || (msg.createdAt || 0) >= (prev.createdAt || 0) || prev.msgId === msg.msgId) {
        lastMsgByPeer.set(msg.peerId, toSummaryMsg(msg));
    }
    if (activity) recordPeerActivity(msg.peerId, activityAt);
}

/**
 * Persist a voice or video call history record for the specified peer.
 * @param {*} peerId - peerId value.
 * @param {*} callId - callId value.
 * @param {*} direction - direction value.
 * @param {*} status - status value.
 * @param {*} details - details value.
 */
export async function saveVoiceCallHistory(peerId, callId, direction, status, details = {}) {
    if (!WalletStore.isValidPeerKey(peerId) || typeof callId !== 'string' || !callId || callId.length > 128) return null;
    await getPeerMessages(peerId).catch(() => {});
    const msgId = 'call_' + callId;
    const existing = await WalletStore.messages.get(msgId).catch(() => null);
    const startedAt = Number.isFinite(details.startedAt) && details.startedAt > 0
        ? details.startedAt
        : (existing && existing.callStartedAt) || Date.now();
    const connectedAt = Number.isFinite(details.connectedAt) && details.connectedAt > 0
        ? details.connectedAt
        : (existing && existing.connectedAt) || 0;
    const endedAt = Number.isFinite(details.endedAt) && details.endedAt > 0
        ? details.endedAt
        : (existing && existing.endedAt) || 0;
    const durationSeconds = Number.isFinite(details.durationSeconds)
        ? Math.max(0, Math.floor(details.durationSeconds))
        : (connectedAt && endedAt
            ? Math.max(0, Math.floor((endedAt - connectedAt) / 1000))
            : (existing && existing.durationSeconds) || 0);
    const terminalStatuses = ['rejected', 'completed', 'no-answer', 'cancelled'];
    const requestedStatus = status || (existing && existing.callStatus) || 'initiated';
    const resolvedStatus = existing && terminalStatuses.includes(existing.callStatus) &&
        !terminalStatuses.includes(requestedStatus)
        ? existing.callStatus
        : requestedStatus;
    const resolvedMediaType = details.mediaType === 'video'
        ? 'video'
        : (existing && existing.callMediaType === 'video' ? 'video' : 'audio');
    const record = {
        ...(existing || {}),
        msgId,
        peerId,
        direction: (existing && existing.direction) || direction,
        kind: 'call',
        text: '',
        callId,
        callStatus: resolvedStatus,
        callMediaType: resolvedMediaType,
        callStartedAt: startedAt,
        connectedAt,
        endedAt,
        durationSeconds,
        createdAt: (existing && existing.createdAt) || startedAt,
        acked: true,
        read: true
    };
    await saveMessageToStorage(record);
    recordMessageInCache(record, { activity: !existing });
    broadcastSyncEvent({ type: 'storage-sync', peerId });
    await actions.renderContactsSidebar().catch(() => {});
    if (state.activePeerId === peerId) await actions.renderThread().catch(() => {});
    return record;
}

/**
 * Update the local typing indicator state for a peer.
 * @param {*} peerId - peerId value.
 * @param {*} active - active value.
 */
export function setPeerTyping(peerId, active) {
    if (!peerId) return;
    const prev = peerTypingState.get(peerId);
    if (prev && prev.timer) clearTimeout(prev.timer);
    if (active) {
        const timer = setTimeout(() => {
            peerTypingState.delete(peerId);
            if (state.activePeerId === peerId) syncActivePeerMetaUI();
            actions.renderContactsSidebar();
        }, 4500);
        peerTypingState.set(peerId, { active: true, timer });
    } else {
        peerTypingState.delete(peerId);
    }
    if (state.activePeerId === peerId) syncActivePeerMetaUI();
    actions.renderContactsSidebar();
}

/**
 * Send the local typing state to the specified peer when the connection is available.
 * @param {*} peerId - peerId value.
 * @param {*} active - active value.
 */
export function sendTypingSignal(peerId, active) {
    if (!peerId || !state.client || !state.client.isPeerOpen(peerId)) return;
    const contact = findContact(peerId);
    if (!contact || contact.status !== 'accepted') return;
    try {
        state.client.sendData(peerId, { type: 'typing', active: Boolean(active) });
    } catch (_) {}
}

/**
 * Stop the local typing indicator and clear its pending signal for the target peer.
 * @param {*} targetPeerId - targetPeerId value.
 */
export function stopLocalTyping(targetPeerId = state.localTypingPeerId) {
    if (state.localTypingIdleTimer) {
        clearTimeout(state.localTypingIdleTimer);
        state.localTypingIdleTimer = null;
    }
    if (state.localTypingPeerId && (!targetPeerId || state.localTypingPeerId === targetPeerId)) {
        const prevPeer = state.localTypingPeerId;
        state.localTypingPeerId = '';
        state.localTypingLastSentAt = 0;
        sendTypingSignal(prevPeer, false);
    }
}

/**
 * Record local composer activity and schedule the corresponding typing-state signal.

 */
export function notifyLocalTypingActivity() {
    if (!state.activePeerId || !state.client || !state.client.isPeerOpen(state.activePeerId)) return;
    const input = document.getElementById('msgInput');
    if (!input || !input.value.trim()) {
        stopLocalTyping(state.activePeerId);
        return;
    }
    const now = Date.now();
    if (state.localTypingPeerId && state.localTypingPeerId !== state.activePeerId) {
        stopLocalTyping(state.localTypingPeerId);
    }
    if (state.localTypingPeerId !== state.activePeerId || (now - state.localTypingLastSentAt) >= 2000) {
        state.localTypingPeerId = state.activePeerId;
        state.localTypingLastSentAt = now;
        sendTypingSignal(state.activePeerId, true);
    }
    if (state.localTypingIdleTimer) clearTimeout(state.localTypingIdleTimer);
    const targetPeer = state.activePeerId;
    state.localTypingIdleTimer = setTimeout(() => {
        stopLocalTyping(targetPeer);
    }, 3200);
}

/**
 * Send any queued read receipts for the specified peer when possible.
 * @param {*} peerId - peerId value.
 */
export function flushPendingReadReceipts(peerId) {
    if (!peerId || !state.client || !state.client.isPeerOpen(peerId)) return;
    const queued = pendingReadReceipts.get(peerId);
    if (!queued || !queued.size) return;
    const msgIds = Array.from(queued);
    pendingReadReceipts.delete(peerId);
    try {
        state.client.sendData(peerId, { type: 'read', msgIds });
    } catch (_) {
        pendingReadReceipts.set(peerId, new Set(msgIds));
    }
}

/**
 * Mark the peer conversation's inbound messages as read and send read receipts.
 * @param {*} peerId - peerId value.
 */
export async function markThreadAsRead(peerId) {
    if (!isConversationActivelyViewed(peerId)) return;
    unreadCountByPeer.delete(peerId);
    notifyHostUnreadCount();
    if (threadMessagesCache.has(peerId)) {
        const list = threadMessagesCache.get(peerId);
        list.forEach(m => {
            if (m.direction === 'in' && !m.read) m.read = true;
        });
    }
    const last = lastMsgByPeer.get(peerId);
    if (last && last.direction === 'in' && !last.read) {
        last.read = true;
    }
    try {
        const markedRawIds = await WalletStore.messages.markInboundRead(peerId);
        if (markedRawIds.length) {
            broadcastSyncEvent({ type: 'storage-sync', peerId });
            if (state.client && state.client.isPeerOpen(peerId)) {
                state.client.sendData(peerId, { type: 'read', msgIds: markedRawIds });
            } else {
                const set = pendingReadReceipts.get(peerId) || new Set();
                markedRawIds.forEach(id => set.add(id));
                pendingReadReceipts.set(peerId, set);
            }
            actions.renderContactsSidebar();
        }
    } catch (_) {}
}

/**
 * Apply read receipts received from a peer to the matching outgoing messages.
 * @param {*} peerId - peerId value.
 * @param {*} rawMsgIds - rawMsgIds value.
 */
export async function applyOutgoingReadReceipts(peerId, rawMsgIds) {
    if (!Array.isArray(rawMsgIds) || !rawMsgIds.length) return;
    const idSet = new Set(rawMsgIds.filter(id => typeof id === 'string' && id.length > 0 && id.length <= 128));
    if (!idSet.size) return;

    const list = await getPeerMessages(peerId);
    let changed = false;
    for (const m of list) {
        if (m.direction === 'out' && idSet.has(m.msgId) && (!m.acked || !m.read)) {
            m.acked = true;
            m.read = true;
            changed = true;
            ephemeralEncryptedMedia.delete(m.msgId);
            await WalletStore.outbox.remove(m.msgId).catch(() => {});
            await saveMessageToStorage(m).catch(() => {});
            recordMessageInCache(m, { activity: false });
            if (state.activePeerId === peerId) {
                const existing = renderedBubbles.get(m.msgId);
                if (existing) {
                    const tick = existing.el.querySelector('.wa-tick');
                    if (tick) setTickState(tick, true, true);
                    existing.acked = true;
                    existing.read = true;
                }
            }
        }
    }
    if (changed) {
        const remainingOut = await WalletStore.outbox.listByPeer(peerId);
        if (!remainingOut.length) state.outboxPeerIds.delete(peerId);
        actions.renderContactsSidebar();
    }
}

/**
 * Delete the local conversation history and related cached state for a peer.
 * @param {*} peerId - peerId value.
 */
export async function clearConversation(peerId) {
    const normalizedPeerId = String(peerId || '').trim();
    if (!normalizedPeerId) return;
    const confirmed = await openConfirmDialog({
        title: 'Clear conversation?',
        message: 'Delete all messages in this conversation from this device?',
        confirmLabel: 'Clear',
        cancelLabel: 'Cancel',
        danger: true
    });
    if (!confirmed) return;
    const existing = threadMessagesCache.get(normalizedPeerId) || [];
    for (const m of existing) {
        revokeObjectUrlForMessage(m.msgId);
        ephemeralEncryptedMedia.delete(m.msgId);
    }
    threadMessagesCache.delete(normalizedPeerId);
    pinnedMessagesByPeer.delete(normalizedPeerId);
    threadHasMoreByPeer.delete(normalizedPeerId);
    loadingOlderPeers.delete(normalizedPeerId);
    lastMsgByPeer.delete(normalizedPeerId);
    unreadCountByPeer.delete(normalizedPeerId);
    state.outboxPeerIds.delete(normalizedPeerId);
    pendingReadReceipts.delete(normalizedPeerId);
    await WalletStore.messages.clearPeer(normalizedPeerId);
    const items = await WalletStore.outbox.listByPeer(normalizedPeerId);
    for (const item of items) {
        await WalletStore.outbox.remove(item.msgId);
    }
    if (WalletStore.mediaChunks && typeof WalletStore.mediaChunks.listAll === 'function') {
        const mediaChunks = await WalletStore.mediaChunks.listAll();
        const transferPrefix = normalizedPeerId + '_';
        const relatedTransfers = new Set(
            mediaChunks
                .filter(chunk => chunk && typeof chunk.transferId === 'string' && chunk.transferId.startsWith(transferPrefix))
                .map(chunk => chunk.transferId)
        );
        await Promise.all(Array.from(relatedTransfers, transferId => WalletStore.mediaChunks.clear(transferId)));
    }
    state.renderedPeerId = null;
    renderedBubbles.clear();
    broadcastSyncEvent({ type: 'storage-sync', peerId: normalizedPeerId });
    await actions.renderContactsSidebar();
    await actions.renderThread();
}

/**
 * Remove a contact and its associated local conversation data.
 * @param {*} peerId - peerId value.
 */
export async function deleteContactLocal(peerId) {
    const normalizedPeerId = String(peerId || '').trim();
    if (!WalletStore.isValidPeerKey(normalizedPeerId) || normalizedPeerId === String(state.wallet && state.wallet.identity && state.wallet.identity.id || '')) {
        throw new Error('Invalid contact identifier.');
    }

    if (state.voiceCall && state.voiceCall.peerId === normalizedPeerId) {
        const wasConnected = Boolean(state.voiceCall.connectedAt);
        await actions.finishVoiceCall({
            notify: true,
            message: '',
            tone: 'none',
            signalAction: wasConnected ? 'end' : 'cancel',
            historyStatus: wasConnected ? 'completed' : 'cancelled'
        });
    }

    const cachedMessages = threadMessagesCache.get(normalizedPeerId) || [];
    const storedMessages = await WalletStore.messages.listByPeer(normalizedPeerId);
    const messageIds = new Set([
        ...cachedMessages.map(message => message && message.msgId),
        ...storedMessages.map(message => message && message.msgId)
    ].filter(Boolean));

    messageIds.forEach(msgId => {
        revokeObjectUrlForMessage(msgId);
        ephemeralEncryptedMedia.delete(msgId);
        renderedBubbles.delete(msgId);
    });

    const typingInfo = peerTypingState.get(normalizedPeerId);
    if (typingInfo && typingInfo.timer) clearTimeout(typingInfo.timer);

    const dialTimer = pendingDialTimers.get(normalizedPeerId);
    if (dialTimer) clearTimeout(dialTimer);
    pendingDialTimers.delete(normalizedPeerId);

    if (state.client) {
        try { state.client.disconnectPeer(normalizedPeerId); } catch (_) {}
    }

    const pendingOutbox = await WalletStore.outbox.listByPeer(normalizedPeerId);
    await Promise.all(pendingOutbox.map(item => WalletStore.outbox.remove(item.msgId)));
    await WalletStore.messages.clearPeer(normalizedPeerId);

    const mediaChunks = await WalletStore.mediaChunks.listAll();
    const transferPrefix = normalizedPeerId + '_';
    const relatedTransfers = new Set(
        mediaChunks
            .filter(chunk => chunk && typeof chunk.transferId === 'string' && chunk.transferId.startsWith(transferPrefix))
            .map(chunk => chunk.transferId)
    );
    await Promise.all(Array.from(relatedTransfers, transferId => WalletStore.mediaChunks.clear(transferId)));

    state.wallet = WalletStore.loadWallet();
    state.wallet.contacts = (state.wallet.contacts || []).filter(
        contact => String(contact && contact.id || '') !== normalizedPeerId
    );
    WalletStore.saveWallet(state.wallet);

    threadMessagesCache.delete(normalizedPeerId);
    pinnedMessagesByPeer.delete(normalizedPeerId);
    threadHasMoreByPeer.delete(normalizedPeerId);
    loadingOlderPeers.delete(normalizedPeerId);
    lastMsgByPeer.delete(normalizedPeerId);
    unreadCountByPeer.delete(normalizedPeerId);
    state.outboxPeerIds.delete(normalizedPeerId);
    pendingReadReceipts.delete(normalizedPeerId);
    peerPresence.delete(normalizedPeerId);
    tempTrustedKeys.delete(normalizedPeerId);
    lastCallAttemptAt.delete(normalizedPeerId);
    flushingPeers.delete(normalizedPeerId);
    peerTypingState.delete(normalizedPeerId);

    const inboundPrefix = 'in_' + normalizedPeerId + '_';
    for (const id of Array.from(processedInboundIds)) {
        if (String(id).startsWith(inboundPrefix)) processedInboundIds.delete(id);
    }
    for (const id of Array.from(finalizingInboundMedia)) {
        if (String(id).startsWith(inboundPrefix)) finalizingInboundMedia.delete(id);
    }

    if (state.activePeerId === normalizedPeerId) {
        state.activePeerId = '';
        state.replyTo = null;
        state.renderedPeerId = null;
        state.unreadBelow = 0;
        renderedBubbles.clear();
    }

    broadcastSyncEvent({ type: 'storage-sync', peerId: normalizedPeerId });
    await actions.renderContactsSidebar();
    await actions.renderThread();
}

/**
 * Delete the specified local messages and update their conversation caches.
 * @param {*} msgIds - msgIds value.
 * @param {*} peerIdHint - peerIdHint value.
 */
export async function deleteMessagesLocal(msgIds, peerIdHint = '') {
    const uniqueIds = Array.from(new Set((Array.isArray(msgIds) ? msgIds : []).filter(id => typeof id === 'string' && id.length > 0)));
    if (!uniqueIds.length) return;
    const idSet = new Set(uniqueIds);
    const affectedPeers = new Set();
    if (peerIdHint) affectedPeers.add(peerIdHint);

    for (const msgId of uniqueIds) {
        revokeObjectUrlForMessage(msgId);
        ephemeralEncryptedMedia.delete(msgId);
    }

    for (const [pid, list] of threadMessagesCache.entries()) {
        const prevLen = list.length;
        const filtered = list.filter(item => !idSet.has(item.msgId));
        if (filtered.length !== prevLen) {
            affectedPeers.add(pid);
            threadMessagesCache.set(pid, filtered);
            if (filtered.length) lastMsgByPeer.set(pid, toSummaryMsg(filtered[filtered.length - 1]));
            else lastMsgByPeer.delete(pid);
        }
    }

    await Promise.all(uniqueIds.map(async (msgId) => {
        await WalletStore.messages.remove(msgId).catch(() => {});
        await WalletStore.outbox.remove(msgId).catch(() => {});
    }));

    for (const pid of affectedPeers) {
        pinnedMessagesByPeer.delete(pid);
        if (!lastMsgByPeer.has(pid)) {
            try {
                const summary = await WalletStore.messages.getPeerSummary(pid);
                const lastMsg = await resolveDecryptedLastMsg(summary, pid);
                if (lastMsg) lastMsgByPeer.set(pid, lastMsg);
            } catch (_) {}
        }
        const remainingOut = await WalletStore.outbox.listByPeer(pid).catch(() => []);
        if (!remainingOut.length) state.outboxPeerIds.delete(pid);
        broadcastSyncEvent({ type: 'storage-sync', peerId: pid });
    }

    await actions.renderContactsSidebar();
    await actions.renderThread();
}

/**
 * Delete one locally stored message and update the corresponding conversation state.
 * @param {*} msgId - msgId value.
 */
export async function deleteMessageLocal(msgId) {
    return deleteMessagesLocal([msgId]);
}
