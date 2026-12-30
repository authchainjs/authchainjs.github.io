/**
 * @file chat/network.mjs
 * @description Outbox flushing, E2EE binary/block encryption, signaling connection, ICE state routing, and inbound message handling.
 * @license The MIT License (MIT) - [https://github.com/authchainjs/authchainjs.github.io/blob/master/LICENSE]
 * @copyright Copyright (c) 2026 Lauro Moraes - [https://github.com/subversivo58]
 */

import { WalletStore } from '../wallet-store.mjs'
import { AuthChainClient, AuthChain } from '../sdk/authchain.mjs'
import { finishVoiceCall, handleVoicePeerConnectionState, handleVoiceSignal } from './calls.mjs';
import {
    MAX_MEDIA_BYTES,
    MAX_TRANSFER_BYTES,
    MEDIA_CRYPTO_BLOCK_BYTES,
    actions,
    applyPeerProfile,
    broadcastSyncEvent,
    buildOwnProfilePayload,
    clearReplyTo,
    ensureContactInWallet,
    ephemeralEncryptedMedia,
    finalizingInboundMedia,
    findContact,
    recordPeerActivity,
    flushingPeers,
    generateMsgId,
    isConversationActivelyViewed,
    isExplicitEmbed,
    lastCallAttemptAt,
    notifyHostUnreadCount,
    peerPresence,
    peerTypingState,
    pinnedMessagesByPeer,
    pendingDialTimers,
    prefetchContactPublicKeys,
    processedInboundIds,
    resolvePeerPublicKey,
    sanitizeProfileLinks,
    setAvatarContent,
    setToast,
    state,
    syncActivePeerMetaUI,
    syncCallButtons,
    syncPresenceButton,
    syncSelfStatusUI,
    unreadCountByPeer,
    isSelfConversation,
    initialTargetId
} from './state.mjs';
import {
    applyOutgoingReadReceipts,
    decryptMessageFromStorage,
    flushPendingReadReceipts,
    getPeerMessages,
    hydrateMessageCaches,
    recordMessageInCache,
    restoreMessageFromStorage,
    saveMessageToStorage,
    saveMessageAndQueueToStorage,
    setPeerTyping,
    notifyLocalTypingActivity,
    stopLocalTyping
} from './storage.mjs';
import { renderContactsSidebar, renderThread, selectPeer, updateJumpButton } from './ui.mjs';
import {
    sendPushForMessage, markPushSent, updateComposerPushHint,
    sendPushSetup, sendPendingPushAcks, handlePushSetupMessage
} from './PushMessenger.mjs';

/**
 * Normalize an untrusted reply-to object into the safe message payload shape.
 * @param {*} rawReply - rawReply value.
 */
function sanitizeReplyToPayload(rawReply) {
    if (!rawReply || typeof rawReply !== 'object') return null;
    const msgId = typeof rawReply.msgId === 'string' && rawReply.msgId.length > 0 && rawReply.msgId.length <= 160
        ? rawReply.msgId
        : '';
    if (!msgId) return null;
    return {
        msgId,
        senderName: WalletStore.cleanText(rawReply.senderName || 'Message', 80) || 'Message',
        kind: typeof rawReply.kind === 'string' ? rawReply.kind.slice(0, 24) : 'text',
        previewText: WalletStore.cleanText(rawReply.previewText || '', 220)
    };
}

/**
 * Encrypt the metadata envelope associated with an outgoing media message.
 * @param {*} peerPubKey - peerPubKey value.
 * @param {*} text - text value.
 * @param {*} replyTo - replyTo value.
 * @param {*} forwarded - forwarded value.
 * @param {*} mediaBinding - mediaBinding value.
 */
async function buildEncryptedMediaMetaEnvelope(peerPubKey, text, replyTo, forwarded = false, mediaBinding = null) {
    const safeText = typeof text === 'string' ? WalletStore.cleanText(text, 1000) : '';
    const safeReply = sanitizeReplyToPayload(replyTo);
    if (!safeText && !safeReply && !forwarded && !mediaBinding) return null;
    return AuthChainClient.encryptE2EE({
        myPrivateKeyJwk: state.keyBundle.privateKeyJwk,
        mySigningKey: state.keyBundle.signingKey,
        peerPublicKey: peerPubKey,
        data: {
            text: safeText,
            replyTo: safeReply,
            forwarded: Boolean(forwarded),
            ...(mediaBinding ? { mediaBinding } : {})
        }
    });
}

/**
 * Build the authenticated header fields that bind a media transfer to its message metadata.
 * @param {*} msgId - msgId value.
 * @param {*} kind - kind value.
 * @param {*} mimeType - mimeType value.
 * @param {*} fileName - fileName value.
 * @param {*} createdAt - createdAt value.
 */
function buildMediaHeaderBinding(msgId, kind, mimeType, fileName, createdAt) {
    return {
        version: 1,
        msgId: String(msgId || ''),
        kind: String(kind || ''),
        mimeType: String(mimeType || ''),
        fileName: String(fileName || ''),
        createdAt: Number.isFinite(createdAt) ? createdAt : 0
    };
}

/**
 * Create a cryptographic binding for the encrypted bytes and their media metadata.
 * @param {*} msgId - msgId value.
 * @param {*} kind - kind value.
 * @param {*} mimeType - mimeType value.
 * @param {*} fileName - fileName value.
 * @param {*} createdAt - createdAt value.
 * @param {*} cipherBytes - cipherBytes value.
 */
async function buildMediaBinding(msgId, kind, mimeType, fileName, createdAt, cipherBytes) {
    const header = buildMediaHeaderBinding(msgId, kind, mimeType, fileName, createdAt);
    const bytes = cipherBytes instanceof Uint8Array ? cipherBytes : new Uint8Array(cipherBytes);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const cipherHash = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
    return { ...header, cipherHash };
}

/**
 * Check that a received media header binding matches the associated message record.
 * @param {*} binding - binding value.
 * @param {*} msg - msg value.
 */
function verifyMediaHeaderBinding(binding, msg) {
    if (!binding || typeof binding !== 'object' || binding.version !== 1) return false;
    const expected = buildMediaHeaderBinding(msg.msgId, msg.kind, msg.mimeType, msg.fileName, msg.createdAt);
    return binding.msgId === expected.msgId &&
        binding.kind === expected.kind &&
        binding.mimeType === expected.mimeType &&
        binding.fileName === expected.fileName &&
        binding.createdAt === expected.createdAt;
}

/**
 * Verify the cryptographic binding between a received media message and its encrypted content.
 * @param {*} binding - binding value.
 * @param {*} msg - msg value.
 */
async function verifyMediaBinding(binding, msg) {
    if (!verifyMediaHeaderBinding(binding, msg) || typeof binding.cipherHash !== 'string') return false;
    const expected = await buildMediaBinding(
        msg.msgId,
        msg.kind,
        msg.mimeType,
        msg.fileName,
        msg.createdAt,
        msg.cipherBytes
    );
    return binding.cipherHash === expected.cipherHash;
}

/**
 * Decrypt and validate the metadata envelope received with a media message.
 * @param {*} peerPubKey - peerPubKey value.
 * @param {*} metaEnvelope - metaEnvelope value.
 */
async function decryptMediaMetaEnvelope(peerPubKey, metaEnvelope) {
    if (!metaEnvelope || typeof metaEnvelope !== 'object') return { text: '', replyTo: null, forwarded: false };
    try {
        const plain = await AuthChainClient.decryptE2EE({
            myPrivateKeyJwk: state.keyBundle.privateKeyJwk,
            peerPublicKey: peerPubKey,
            envelope: metaEnvelope
        });
        const parsed = JSON.parse(plain);
        return {
            text: parsed && typeof parsed.text === 'string' ? WalletStore.cleanText(parsed.text, 1000) : '',
            replyTo: sanitizeReplyToPayload(parsed && parsed.replyTo),
            forwarded: Boolean(parsed && parsed.forwarded),
            mediaBinding: parsed && parsed.mediaBinding && typeof parsed.mediaBinding === 'object'
                ? parsed.mediaBinding
                : null,
            invalid: false
        };
    } catch (_) {
        return { text: '', replyTo: null, forwarded: false, mediaBinding: null, invalid: true };
    }
}

/**
 * Transfer a large encrypted media message to a peer in ordered data-channel blocks.
 * @param {*} peerId - peerId value.
 * @param {*} msgRec - msgRec value.
 * @param {*} onProgress - onProgress value.
 */
export async function sendLargeMediaBlocks(peerId, msgRec, onProgress) {
    const blob = msgRec && msgRec.blob;
    if (!(blob instanceof Blob) || blob.size <= MAX_MEDIA_BYTES || blob.size > MAX_TRANSFER_BYTES) {
        throw new Error('Invalid large media payload.');
    }
    const peerPubKey = await resolvePeerPublicKey(peerId);
    const total = Math.ceil(blob.size / MEDIA_CRYPTO_BLOCK_BYTES);
    const fileName = msgRec.fileName || '';
    const mimeType = msgRec.mimeType || blob.type || '';
    const createdAt = msgRec.createdAt || Date.now();
    const mediaBinding = buildMediaHeaderBinding(msgRec.msgId, msgRec.kind, mimeType, fileName, createdAt);
    const metaEnvelope = await buildEncryptedMediaMetaEnvelope(peerPubKey, msgRec.text, msgRec.replyTo, msgRec.forwarded, mediaBinding);
    for (let index = 0; index < total; index++) {
        if (!state.client || !state.client.isPeerOpen(peerId)) {
            throw new Error('DataChannel closed during large media transfer.');
        }
        const start = index * MEDIA_CRYPTO_BLOCK_BYTES;
        const end = Math.min(blob.size, start + MEDIA_CRYPTO_BLOCK_BYTES);
        const plainBytes = new Uint8Array(await blob.slice(start, end).arrayBuffer());
        const encrypted = await AuthChainClient.encryptE2EEBinaryBlock({
            myPrivateKeyJwk: state.keyBundle.privateKeyJwk,
            mySigningKey: state.keyBundle.signingKey,
            peerPublicKey: peerPubKey,
            data: plainBytes,
            index,
            total,
            msgId: msgRec.msgId,
            kind: msgRec.kind,
            mimeType,
            fileName
        });
        const meta = {
            type: 'e2ee-media-block',
            msgId: msgRec.msgId,
            from: state.wallet.identity.id,
            kind: msgRec.kind,
            fileName,
            mimeType,
            createdAt,
            index,
            total,
            iv: encrypted.iv,
            signature: encrypted.signature,
            ...(index === 0 && metaEnvelope ? { metaEnvelope } : {})
        };
        await state.client.sendBinaryEnvelope(peerId, meta, encrypted.cipherBytes);
        if (onProgress) onProgress((index + 1) / total);
    }
}

/**
 * Retry queued outgoing messages for a peer whose data channel is available.
 * @param {*} peerId - peerId value.
 */
export async function flushOutboxForPeer(peerId) {
    if (!state.client || !state.client.isPeerOpen(peerId) || flushingPeers.has(peerId)) return;
    flushingPeers.add(peerId);
    try {
        const items = (await WalletStore.outbox.listByPeer(peerId))
            .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

        for (const item of items) {
            try {
                /**
                 * Update the outgoing transfer progress for the currently queued media item.
                 * @param {*} ratio - ratio value.
                 */
const onProgress = (ratio) => {
                    if (ratio < 1) setToast(`Sending media... ${Math.round(ratio * 100)}%`);
                };
                if (item.isBinary && item.meta && item.cipherBytes) {
                    await state.client.sendBinaryEnvelope(peerId, item.meta, item.cipherBytes, onProgress);
                } else if (item.isBinaryRef && state.keyBundle) {
                    let prepared = ephemeralEncryptedMedia.get(item.msgId);
                    if (!prepared) {
                        const rawMsgRec = await WalletStore.messages.get(item.msgId);
                        const msgRec = await decryptMessageFromStorage(rawMsgRec, peerId);
                        if (!msgRec || !(msgRec.blob instanceof Blob)) {
                            await WalletStore.outbox.remove(item.msgId).catch(() => {});
                            continue;
                        }
                        if (msgRec.blob.size > MAX_MEDIA_BYTES) {
                            await sendLargeMediaBlocks(peerId, msgRec, onProgress);
                            ephemeralEncryptedMedia.delete(item.msgId);
                            continue;
                        }
                        const peerPubKey = await resolvePeerPublicKey(peerId);
                        const plainBytes = new Uint8Array(await msgRec.blob.arrayBuffer());
                        const mimeType = msgRec.mimeType || msgRec.blob.type || '';
                        const fileName = msgRec.fileName || '';
                        const createdAt = msgRec.createdAt || item.createdAt;
                        const encrypted = await AuthChainClient.encryptE2EEBinary({
                            myPrivateKeyJwk: state.keyBundle.privateKeyJwk,
                            mySigningKey: state.keyBundle.signingKey,
                            peerPublicKey: peerPubKey,
                            data: plainBytes
                        });
                        const mediaBinding = await buildMediaBinding(item.msgId, msgRec.kind, mimeType, fileName, createdAt, encrypted.cipherBytes);
                        const metaEnvelope = await buildEncryptedMediaMetaEnvelope(peerPubKey, msgRec.text, msgRec.replyTo, msgRec.forwarded, mediaBinding);
                        prepared = {
                            meta: {
                                type: 'e2ee-media',
                                msgId: item.msgId,
                                from: state.wallet.identity.id,
                                kind: msgRec.kind,
                                fileName,
                                mimeType,
                                createdAt,
                                iv: encrypted.iv,
                                signature: encrypted.signature,
                                ...(metaEnvelope ? { metaEnvelope } : {})
                            },
                            cipherBytes: encrypted.cipherBytes
                        };
                    }
                    await state.client.sendBinaryEnvelope(peerId, prepared.meta, prepared.cipherBytes, onProgress);
                    ephemeralEncryptedMedia.delete(item.msgId);
                } else if (item.isMessageUpdate && item.envelope) {
                    await state.client.sendChunkedEnvelope(peerId, {
                        type: 'message-update',
                        msgId: item.msgId,
                        from: state.wallet.identity.id,
                        envelope: item.envelope
                    }, onProgress);
                } else if (item.envelope) {
                    await state.client.sendChunkedEnvelope(peerId, {
                        type: 'e2ee-msg',
                        msgId: item.msgId,
                        from: state.wallet.identity.id,
                        envelope: item.envelope
                    }, onProgress);
                }
            } catch (error) {
                if (item.isMessageUpdate) throw error;
                break;
            }
        }
    } finally {
        flushingPeers.delete(peerId);
        setToast('');
    }
}

/**
 * Create, persist, queue, and transmit an outgoing message with the supplied payload.
 * @param {*} kind - kind value.
 * @param {*} payloadFields - payloadFields value.
 */
export async function queueAndSendMessage(kind, payloadFields) {
    if (!state.activePeerId || !state.keyBundle) return;
    if (isSelfConversation()) {
        const selfId = String(state.wallet.identity.id);
        const msgId = generateMsgId();
        const createdAt = Date.now();
        const activeReply = sanitizeReplyToPayload(payloadFields.replyTo || state.replyTo);
        const safeText = typeof payloadFields.text === 'string'
            ? (kind === 'text' ? payloadFields.text : WalletStore.cleanText(payloadFields.text, 1000))
            : '';
        clearReplyTo();
        const localRecord = {
            msgId,
            wireMsgId: msgId,
            peerId: selfId,
            direction: 'out',
            kind,
            text: safeText,
            replyTo: activeReply,
            dataUrl: payloadFields.dataUrl || '',
            blob: payloadFields.blob instanceof Blob ? payloadFields.blob : undefined,
            mimeType: payloadFields.mimeType || (payloadFields.blob instanceof Blob ? payloadFields.blob.type : '') || '',
            fileName: payloadFields.fileName || '',
            contactId: payloadFields.contactId || '',
            contactName: payloadFields.contactName || '',
            contactAvatar: payloadFields.contactAvatar || '',
            forwarded: Boolean(payloadFields.forwarded),
            createdAt,
            acked: true,
            read: true
        };
        try {
            await saveMessageToStorage(localRecord);
            await getPeerMessages(selfId);
            recordMessageInCache(localRecord);
            broadcastSyncEvent({ type: 'storage-sync', peerId: selfId });
            await renderContactsSidebar();
            await renderThread();
            const list = document.getElementById('messagesList');
            if (list) {
                list.scrollTop = list.scrollHeight;
                updateJumpButton();
            }
        } catch (err) {
            const isQuota = err && (err.name === 'QuotaExceededError' || /quota/i.test(String(err.message || '')));
            setToast(isQuota
                ? 'Local storage is full. Clear older personal messages to save new files.'
                : 'Could not save the personal message locally.');
            setTimeout(() => setToast(''), 3500);
        }
        return;
    }
    if (state.sessionSupersededByOtherTab) {
        await reclaimSessionInThisTab();
    }
    const targetContact = findContact(state.activePeerId);
    if (targetContact && targetContact.status === 'blocked') {
        setToast('Contact blocked. Unblock them to send messages.');
        setTimeout(() => setToast(''), 2500);
        return;
    }
    ensureContactInWallet(state.activePeerId);
    const peerPubKey = await resolvePeerPublicKey(state.activePeerId);
    const msgId = generateMsgId();
    const createdAt = Date.now();
    const activeReply = sanitizeReplyToPayload(payloadFields.replyTo || state.replyTo);
    const safeText = typeof payloadFields.text === 'string'
        ? (kind === 'text' ? payloadFields.text : WalletStore.cleanText(payloadFields.text, 1000))
        : '';
    clearReplyTo();

    let msgRecord;
    let outboxRecord;

    if (kind !== 'text' && payloadFields.blob instanceof Blob) {
        msgRecord = {
            msgId,
            wireMsgId: msgId,
            peerId: state.activePeerId,
            direction: 'out',
            kind,
            text: safeText,
            replyTo: activeReply,
            blob: payloadFields.blob,
            mimeType: payloadFields.mimeType || payloadFields.blob.type || '',
            fileName: payloadFields.fileName || '',
            forwarded: Boolean(payloadFields.forwarded),
            createdAt,
            acked: false,
            read: false
        };
        outboxRecord = {
            msgId,
            toId: state.activePeerId,
            kind,
            createdAt,
            isBinaryRef: true
        };
        if (state.client && state.client.isPeerOpen(state.activePeerId) && payloadFields.blob.size <= MAX_MEDIA_BYTES) {
            const plainBytes = new Uint8Array(await payloadFields.blob.arrayBuffer());
            const encrypted = await AuthChainClient.encryptE2EEBinary({
                myPrivateKeyJwk: state.keyBundle.privateKeyJwk,
                mySigningKey: state.keyBundle.signingKey,
                peerPublicKey: peerPubKey,
                data: plainBytes
            });
            const mediaBinding = await buildMediaBinding(msgId, kind, msgRecord.mimeType, msgRecord.fileName, createdAt, encrypted.cipherBytes);
            const metaEnvelope = await buildEncryptedMediaMetaEnvelope(peerPubKey, safeText, activeReply, Boolean(payloadFields.forwarded), mediaBinding);
            ephemeralEncryptedMedia.set(msgId, {
                meta: {
                    type: 'e2ee-media',
                    msgId,
                    from: state.wallet.identity.id,
                    kind,
                    fileName: msgRecord.fileName,
                    mimeType: msgRecord.mimeType,
                    createdAt,
                    iv: encrypted.iv,
                    signature: encrypted.signature,
                    ...(metaEnvelope ? { metaEnvelope } : {})
                },
                cipherBytes: encrypted.cipherBytes
            });
        }
    } else {
        const clearPayload = {
            kind,
            createdAt,
            ...payloadFields,
            text: safeText,
            ...(activeReply ? { replyTo: activeReply } : {}),
            ...(payloadFields.forwarded ? { forwarded: true } : {})
        };
        const envelope = await AuthChainClient.encryptE2EE({
            myPrivateKeyJwk: state.keyBundle.privateKeyJwk,
            mySigningKey: state.keyBundle.signingKey,
            peerPublicKey: peerPubKey,
            data: clearPayload
        });
        msgRecord = {
            msgId,
            wireMsgId: msgId,
            peerId: state.activePeerId,
            direction: 'out',
            kind,
            text: safeText,
            replyTo: activeReply,
            dataUrl: payloadFields.dataUrl || '',
            fileName: payloadFields.fileName || '',
            contactId: payloadFields.contactId || '',
            contactName: payloadFields.contactName || '',
            contactAvatar: payloadFields.contactAvatar || '',
            forwarded: Boolean(payloadFields.forwarded),
            createdAt,
            acked: false,
            read: false
        };
        outboxRecord = {
            msgId,
            toId: state.activePeerId,
            kind,
            createdAt,
            envelope
        };
    }

    try {
        await saveMessageAndQueueToStorage(msgRecord, outboxRecord);
    } catch (err) {
        ephemeralEncryptedMedia.delete(msgId);
        const isQuota = err && (err.name === 'QuotaExceededError' || /quota/i.test(String(err.message || '')));
        setToast(isQuota
            ? 'Local storage is full. Clear older conversations to send new files.'
            : 'Could not save the message locally.');
        setTimeout(() => setToast(''), 3500);
        return;
    }

    await getPeerMessages(state.activePeerId).catch(() => {});
    recordMessageInCache(msgRecord);
    state.outboxPeerIds.add(state.activePeerId);
    broadcastSyncEvent({ type: 'storage-sync', peerId: state.activePeerId });

    await renderContactsSidebar();
    await renderThread();

    const ownList = document.getElementById('messagesList');
    if (ownList) {
        ownList.scrollTop = ownList.scrollHeight;
        state.unreadBelow = 0;
        updateJumpButton();
    }

    if (kind !== 'text') updateComposerPushHint('media');
    // Contact not connected over P2P: try a text push. The outbox keeps the message until the ACK.
    if (outboxRecord && kind === 'text' && !(state.client && state.client.isPeerOpen(state.activePeerId))) {
        sendPushForMessage(state.activePeerId, { msgId, createdAt, kind, text: safeText, envelope: outboxRecord.envelope })
            .then(result => (result && result.sent ? markPushSent(msgRecord).then(() => renderThread()) : null))
            .catch(() => {});
    }

    if (state.client && state.client.isPeerOpen(state.activePeerId)) {
        await flushOutboxForPeer(state.activePeerId);
    } else if (state.client && state.client.isConnected()) {
        state.client.checkPresence([state.activePeerId]);
        await maybeConnectToPeer(state.activePeerId, { force: true }).catch(() => {});
    } else {
        scheduleReconnect(true);
    }
}

/**
 * Acknowledge receipt of an inbound message to its originating peer.
 * @param {*} peerId - peerId value.
 * @param {*} msgId - msgId value.
 */
function acknowledgeInbound(peerId, msgId) {
    if (state.client && state.client.isPeerOpen(peerId)) state.client.sendData(peerId, { type: 'ack', msgId });
}

/**
 * Record an inbound message identifier to prevent duplicate processing.
 * @param {*} scopedMsgId - scopedMsgId value.
 */
function rememberProcessedInbound(scopedMsgId) {
    processedInboundIds.add(scopedMsgId);
    if (processedInboundIds.size > 5000) {
        const oldest = processedInboundIds.values().next().value;
        if (oldest) processedInboundIds.delete(oldest);
    }
}

/**
 * Determine whether an inbound message has already been processed or acknowledged.
 * @param {*} peerId - peerId value.
 * @param {*} scopedMsgId - scopedMsgId value.
 * @param {*} wireMsgId - wireMsgId value.
 */
async function isDuplicateInbound(peerId, scopedMsgId, wireMsgId) {
    if (processedInboundIds.has(scopedMsgId)) {
        acknowledgeInbound(peerId, wireMsgId);
        return true;
    }
    const stored = await WalletStore.messages.get(scopedMsgId);
    if (!stored) return false;
    rememberProcessedInbound(scopedMsgId);
    acknowledgeInbound(peerId, wireMsgId);
    return true;
}

/**
 * Validate and apply a message update received from a peer.
 * @param {*} peerId - peerId value.
 * @param {*} update - update value.
 */
async function applyIncomingMessageUpdate(peerId, update) {
    if (!['reaction', 'reaction-remove', 'pin'].includes(update.action) ||
            typeof update.targetMsgId !== 'string' || !update.targetMsgId || update.targetMsgId.length > 160) return false;
    const normalizedPeerId = String(peerId || '');
    const targetMsgId = update.targetMsgId;
    /**
     * Check whether a stored message update targets the supplied message record.

     */
const matchesTarget = item => item &&
        (item.msgId === targetMsgId || item.wireMsgId === targetMsgId);
    const list = await getPeerMessages(normalizedPeerId);
    let target = list.find(matchesTarget);
    if (!target) {
        const rawMessages = await WalletStore.messages.listHeadersByPeer(normalizedPeerId);
        for (const raw of rawMessages) {
            const metadata = await decryptMessageFromStorage(raw, normalizedPeerId, { metadataOnly: true });
            if (matchesTarget(metadata)) {
                target = await restoreMessageFromStorage(raw, normalizedPeerId);
                break;
            }
        }
    }
    if (!target || String(target.peerId || '') !== normalizedPeerId || target.kind === 'call') return false;
    if (update.action === 'reaction' || update.action === 'reaction-remove') {
        const reactions = Array.isArray(target.reactions) ? target.reactions.slice() : [];
        const index = reactions.findIndex(item => item && String(item.peerId || '') === normalizedPeerId);
        if (index >= 0) reactions.splice(index, 1);
        if (update.action === 'reaction' && ['👍','❤️','😂','😮','😢','🙏','🔥','🎉','👏','😡'].includes(update.emoji)) {
            reactions.push({ peerId: normalizedPeerId, emoji: update.emoji });
        }
        target.reactions = reactions;
    } else {
        target.pinnedAt = Number.isFinite(update.pinnedAt) && update.pinnedAt > 0 ? update.pinnedAt : 0;
        target.pinnedBy = target.pinnedAt ? normalizedPeerId : '';
    }
    if (update.action === 'pin') pinnedMessagesByPeer.delete(normalizedPeerId);
    await saveMessageToStorage(target);
    recordMessageInCache(target, { activity: false });
    if ((update.action === 'reaction' || update.action === 'reaction-remove') && !target.pinnedAt) {
        recordPeerActivity(normalizedPeerId, Date.now());
        await actions.renderContactsSidebar();
    }
    if (state.activePeerId === normalizedPeerId) await renderThread();
    return true;
}

/**
 * Send an authenticated message update to the specified peer.
 * @param {*} peerId - peerId value.
 * @param {*} update - update value.
 */
async function sendMessageUpdate(peerId, update) {
    if (!peerId || isSelfConversation(peerId) || !state.keyBundle) return;
    const peerPubKey = await resolvePeerPublicKey(peerId);
    const envelope = await AuthChainClient.encryptE2EE({
        myPrivateKeyJwk: state.keyBundle.privateKeyJwk,
        mySigningKey: state.keyBundle.signingKey,
        peerPublicKey: peerPubKey,
        data: update
    });
    const msgId = generateMsgId();
    await WalletStore.outbox.add({ msgId, toId: peerId, kind: 'message-update', createdAt: Date.now(), isMessageUpdate: true, envelope });
    state.outboxPeerIds.add(peerId);
    if (state.client && state.client.isPeerOpen(peerId)) await flushOutboxForPeer(peerId);
    else if (state.client && state.client.isConnected()) {
        state.client.checkPresence([peerId]);
        await maybeConnectToPeer(peerId, { force: true }).catch(() => {});
    } else scheduleReconnect(true);
}

/**
 * Add or remove the local user's reaction to a message and synchronize the change.
 * @param {*} message - message value.
 * @param {*} emoji - emoji value.
 */
export async function setMessageReaction(message, emoji) {
    if (!message || !message.msgId || message.kind === 'call') return;
    const peerId = message.peerId;
    const ownId = String(state.wallet.identity.id || '');
    if (!['👍','❤️','😂','😮','😢','🙏','🔥','🎉','👏','😡'].includes(emoji)) return;
    const list = await getPeerMessages(peerId);
    const target = list.find(item => item.msgId === message.msgId);
    if (!target) return;
    const reactions = Array.isArray(target.reactions) ? target.reactions.slice() : [];
    const index = reactions.findIndex(item => item && item.peerId === ownId);
    const remove = index >= 0 && reactions[index].emoji === emoji;
    if (index >= 0) reactions.splice(index, 1);
    if (!remove) reactions.push({ peerId: ownId, emoji });
    target.reactions = reactions;
    await saveMessageToStorage(target);
    recordMessageInCache(target, { activity: false });
    if (!target.pinnedAt) {
        recordPeerActivity(peerId, Date.now());
        await actions.renderContactsSidebar();
    }
    if (state.activePeerId === peerId) await renderThread();
    if (!isSelfConversation(peerId)) {
        try {
            await sendMessageUpdate(peerId, {
                action: remove ? 'reaction-remove' : 'reaction',
                targetMsgId: target.wireMsgId || target.msgId,
                emoji
            });
        } catch (error) {
            setToast('Reaction saved here, but could not be sent to the other device.');
            setTimeout(() => setToast(''), 3500);
            throw error;
        }
    }
}

/**
 * Pin or unpin a message locally and synchronize the updated state with the peer.
 * @param {*} message - message value.
 * @param {*} pinned - pinned value.
 */
export async function setMessagePinned(message, pinned) {
    if (!message || !message.msgId || message.kind === 'call') return;
    const peerId = message.peerId;
    const ownId = String(state.wallet.identity.id || '');
    const pinnedAt = pinned ? Date.now() : 0;
    const list = await getPeerMessages(peerId);
    const target = list.find(item => item.msgId === message.msgId);
    if (!target) return;
    target.pinnedAt = pinnedAt;
    target.pinnedBy = pinned ? ownId : '';
    pinnedMessagesByPeer.delete(peerId);
    await saveMessageToStorage(target);
    recordMessageInCache(target, { activity: false });
    if (state.activePeerId === peerId) await renderThread();
    if (!isSelfConversation(peerId)) await sendMessageUpdate(peerId, {
        action: 'pin', targetMsgId: target.wireMsgId || target.msgId, pinnedAt
    }).catch(() => {});
}

/**
 * Start a call request to the specified peer using the messenger call interface.
 * @param {*} targetId - targetId value.
 */
async function initiateCallToPeer(targetId) {
    const ownProfile = await buildOwnProfilePayload();
    state.client.sendCallRequest(targetId, ownProfile);
}

/**
 * Clear the pending outgoing call marker for a normalized peer identity ID.
 * @param {*} normId - normId value.
 */
export function clearPendingDial(normId) {
    const t = pendingDialTimers.get(normId);
    if (t) {
        clearTimeout(t);
        pendingDialTimers.delete(normId);
    }
}

/**
 * Ensure a peer connection is established, optionally bypassing existing connection checks.
 * @param {*} targetId - targetId value.
 * @param {*} force - force value.
 */
export async function maybeConnectToPeer(targetId, { force = false } = {}) {
    if (!targetId || !WalletStore.isValidPeerKey(targetId)) return;
    const normId = targetId;
    const contact = findContact(normId);
    if (contact && contact.status === 'blocked') return;
    if (!state.wallet.identity || normId === state.wallet.identity.id) return;
    if (!state.client || !state.client.isConnected() || !state.keyBundle) return;
    if (state.client.isPeerOpen(normId)) return;

    const existingPc = state.client.peers.get(normId);
    if (!force && existingPc && (existingPc.connectionState === 'connecting' || existingPc.iceConnectionState === 'checking')) {
        return;
    }

    const lastTry = lastCallAttemptAt.get(normId) || 0;
    if (!force && (Date.now() - lastTry) < 1500) {
        return;
    }

    if (contact && contact.status === 'accepted') {
        const shouldInitiateNow = force || (state.wallet.identity.id < normId);
        if (shouldInitiateNow) {
            clearPendingDial(normId);
            lastCallAttemptAt.set(normId, Date.now());
            await state.client.connectToPeer(normId);
        } else if (!pendingDialTimers.has(normId)) {
            const timer = setTimeout(() => {
                pendingDialTimers.delete(normId);
                if (!state.client || !state.client.isConnected() || state.client.isPeerOpen(normId)) return;
                const pc = state.client.peers.get(normId);
                if (pc && (pc.connectionState === 'connecting' || pc.iceConnectionState === 'checking')) return;
                lastCallAttemptAt.set(normId, Date.now());
                state.client.connectToPeer(normId).catch(() => {});
            }, 900);
            pendingDialTimers.set(normId, timer);
        }
        return;
    }

    lastCallAttemptAt.set(normId, Date.now());
    await initiateCallToPeer(normId);
}

/**
 * Synchronize presence information for the saved contacts.

 */
export async function syncContactsPresence() {
    if (!state.client || !state.client.isConnected() || !state.wallet.identity) return;
    const acceptedIds = (state.wallet.contacts || [])
        .filter(c => c.status !== 'blocked')
        .map(c => c.id);
    const ids = Array.from(new Set([
        ...acceptedIds,
        ...state.outboxPeerIds,
        ...(state.activePeerId ? [state.activePeerId] : [])
    ])).filter(id => WalletStore.isValidPeerKey(id) && id !== state.wallet.identity.id);

    if (ids.length) {
        state.client.checkPresence(ids);
    }
}

/**
 * Authenticate the messenger signaling client using the wallet's canonical public-key coordinates.
 * Confirm the selected backbone only after the signaling authentication succeeds.
 * @returns {Promise<boolean>} True when the signaling session is authenticated.
 */
export async function connectSignalingClient() {
    if (!state.client || !state.keyBundle || !state.wallet.identity || state.isManuallyLocked || state.sessionSupersededByOtherTab) return false;
    await state.client.connect({
        x: state.wallet.identity.x,
        y: state.wallet.identity.y,
        privateKey: state.keyBundle.signingKey,
        announcePresence: Boolean(state.wallet.settings && state.wallet.settings.announcePresence)
    });
    await WalletStore.confirmConnectedBackbone(state.activeNodeUrl);
    state.reconnectAttempt = 0;
    state.isReconnecting = false;
    syncSelfStatusUI();
    await syncContactsPresence();
    return true;
}

let nodeSwitchSeq = 0;

/**
 * Clear pending reconnect/dial timers and reset transient peer presence and typing state.
 * @returns {void}
 */
function clearTransientSignalingState() {
    if (state.reconnectTimer) {
        clearTimeout(state.reconnectTimer);
        state.reconnectTimer = null;
    }
    for (const timer of pendingDialTimers.values()) {
        clearTimeout(timer);
    }
    pendingDialTimers.clear();
    peerPresence.clear();
    peerTypingState.clear();
    state.reconnectAttempt = 0;
    state.isReconnecting = false;
}

/**
 * Reclaim the active messenger session for the current browser tab.
 */
export async function reclaimSessionInThisTab() {
    if (!state.keyBundle || state.isManuallyLocked || !state.wallet.identity) return;
    state.sessionSupersededByOtherTab = false;
    broadcastSyncEvent({ type: 'tab-active', identityId: state.wallet.identity.id });
    syncSelfStatusUI();
    const desiredUrl = (typeof WalletStore.getActiveNodeUrl === 'function' && WalletStore.getActiveNodeUrl()) || state.activeNodeUrl;
    if (desiredUrl && (!state.client || state.client.serverUrl !== desiredUrl)) {
        await switchActiveNode(desiredUrl).catch(() => {});
        return;
    }
    if (!state.client || !state.client.isConnected()) {
        await connectSignalingClient().catch(() => scheduleReconnect(false));
    }
}

/**
 * Retry the current signaling connection, then rotate through stored backbones after a real failure.
 * @param {boolean} [immediate=false] - Whether to retry immediately without exponential backoff.
 */
export function scheduleReconnect(immediate = false) {
    if (state.isManuallyLocked || !state.keyBundle || !state.client || state.sessionSupersededByOtherTab) return;
    if (state.client.isConnected()) return;
    if (state.reconnectTimer) {
        if (!immediate) return;
        clearTimeout(state.reconnectTimer);
        state.reconnectTimer = null;
    }
    state.isReconnecting = true;
    syncSelfStatusUI();
    const delay = immediate ? 150 : Math.min(15000, 1200 * Math.pow(2, state.reconnectAttempt));
    const seq = nodeSwitchSeq;
    state.reconnectTimer = setTimeout(async () => {
        state.reconnectTimer = null;
        if (seq !== nodeSwitchSeq || state.isManuallyLocked || !state.keyBundle || !state.client || state.client.isConnected() || state.sessionSupersededByOtherTab) {
            state.isReconnecting = false;
            syncSelfStatusUI();
            return;
        }
        try {
            await connectSignalingClient();
        } catch (_) {
            if (seq !== nodeSwitchSeq || state.isManuallyLocked || !state.keyBundle || state.sessionSupersededByOtherTab) return;
            state.reconnectAttempt = Math.min(state.reconnectAttempt + 1, 4);
            try {
                const candidates = await WalletStore.getBackboneCandidates({
                    excludeUrl: state.activeNodeUrl
                });
                for (const nextUrl of candidates) {
                    if (seq !== nodeSwitchSeq || state.isManuallyLocked || !state.keyBundle || state.sessionSupersededByOtherTab) return;
                    if (!nextUrl) continue;
                    try {
                        await switchActiveNode(nextUrl);
                        return;
                    } catch (_) {}
                }
            } catch (_) {}
            scheduleReconnect(false);
        }
    }, delay);
}

/**
 * Switch the messenger to the requested backbone, then try the remaining candidates after a real connection failure.
 * @param {string} rawNodeUrl - Preferred backend base URL, or empty string to disconnect.
 * @returns {Promise<void>} Resolves after a signaling connection succeeds.
 */
export async function switchActiveNode(rawNodeUrl) {
    const seq = ++nodeSwitchSeq;
    const targetUrl = rawNodeUrl ? WalletStore.sanitizeNodeUrl(rawNodeUrl) : '';
    if (rawNodeUrl && !targetUrl) throw new Error('The selected AuthChainJS node URL is invalid.');

    if (!state.keyBundle || state.isManuallyLocked || state.sessionSupersededByOtherTab) {
        state.activeNodeUrl = targetUrl;
        return;
    }

    clearTransientSignalingState();
    if (state.client) {
        try { state.client.disconnect(); } catch (_) {}
        state.client = null;
    }
    if (!targetUrl) {
        state.activeNodeUrl = '';
        syncSelfStatusUI();
        syncCallButtons();
        renderContactsSidebar();
        syncActivePeerMetaUI();
        return;
    }

    const candidates = await WalletStore.getBackboneCandidates({ preferredUrl: targetUrl });
    let lastError = null;
    for (const candidateUrl of candidates) {
        if (seq !== nodeSwitchSeq || state.isManuallyLocked || !state.keyBundle || state.sessionSupersededByOtherTab) return;
        if (!candidateUrl) continue;
        if (state.client) {
            try { state.client.disconnect(); } catch (_) {}
            state.client = null;
        }
        state.activeNodeUrl = candidateUrl;
        state.client = createSignalingClient(candidateUrl);
        syncSelfStatusUI();
        syncCallButtons();
        renderContactsSidebar();
        syncActivePeerMetaUI();
        try {
            await connectSignalingClient();
            return;
        } catch (error) {
            lastError = error;
        }
    }

    if (seq === nodeSwitchSeq && state.client) scheduleReconnect(false);
    throw lastError || new Error('No AuthChainJS backbone is currently available.');
}

/**
 * Enter the messenger using the authenticated identity bundle supplied by the wallet.
 * @param {*} bundle - Authenticated signing-key bundle.
 */
export async function enterMessengerWithBundle(bundle) {
    state.isManuallyLocked = false;
    state.sessionSupersededByOtherTab = false;
    state.keyBundle = bundle;
    if (state.wallet.identity && state.wallet.identity.id) {
        broadcastSyncEvent({ type: 'tab-active', identityId: state.wallet.identity.id });
    }

    const selfName = (state.wallet.profile && state.wallet.profile.nickname) || 'My account';
    document.getElementById('selfHeaderInfo').textContent = selfName;
    setAvatarContent(document.getElementById('selfAvatarBox'), state.wallet.profile && state.wallet.profile.avatar, selfName);
    document.getElementById('unlockGate').classList.add('hidden');
    document.getElementById('chatWorkspace').classList.remove('hidden');
    syncPresenceButton();

    await hydrateMessageCaches();
    await renderContactsSidebar();
    if (state.activePeerId) selectPeer(state.activePeerId);
    else await renderThread();
    window.history.replaceState(window.history.state, '', window.location.pathname);
    notifyHostUnreadCount({ force: true });

    const enterSeq = ++nodeSwitchSeq;
    clearTransientSignalingState();
    if (state.client) {
        try { state.client.disconnect(); } catch (_) {}
        state.client = null;
    }

    let candidates = [];
    try {
        const preferredUrl = (typeof WalletStore.getActiveNodeUrl === 'function' && WalletStore.getActiveNodeUrl()) || '';
        candidates = await WalletStore.getBackboneCandidates({ preferredUrl });
    } catch (_) {}
    if (!candidates.length) candidates = [WalletStore.DEFAULT_BACKBONE_URL];

    if (enterSeq === nodeSwitchSeq && state.keyBundle && !state.isManuallyLocked && !state.sessionSupersededByOtherTab) {
        prefetchContactPublicKeys();
        let connected = false;
        for (const candidateUrl of candidates) {
            if (enterSeq !== nodeSwitchSeq || !state.keyBundle || state.isManuallyLocked || state.sessionSupersededByOtherTab) break;
            if (state.client) {
                try { state.client.disconnect(); } catch (_) {}
                state.client = null;
            }
            state.activeNodeUrl = candidateUrl;
            state.client = createSignalingClient(candidateUrl);
            syncSelfStatusUI();
            syncCallButtons();
            try {
                await connectSignalingClient();
                connected = true;
                break;
            } catch (_) {}
        }
        if (!connected && enterSeq === nodeSwitchSeq && state.keyBundle && !state.isManuallyLocked && !state.sessionSupersededByOtherTab) {
            scheduleReconnect(false);
        }
    }

    if (state.presenceIntervalId) clearInterval(state.presenceIntervalId);
    state.presenceIntervalId = setInterval(() => {
        if (document.visibilityState === 'visible' && state.keyBundle && !state.isManuallyLocked && !state.sessionSupersededByOtherTab) {
            if (!state.client || !state.client.isConnected()) {
                scheduleReconnect(true);
            } else {
                syncContactsPresence();
                if (state.activePeerId && peerPresence.get(state.activePeerId) && !state.client.isPeerOpen(state.activePeerId)) {
                    maybeConnectToPeer(state.activePeerId).catch(() => {});
                }
            }
        }
    }, 5000);
}

/**
 * Instantiate and configure an AuthChainClient signaling instance for a backbone node URL.
 * @param {string} nodeUrl - Normalized HTTP(S) base URL of the signaling backbone node.
 * @returns {AuthChainClient} Configured signaling client instance.
 */
function createSignalingClient(nodeUrl) {
    const wsUrl = nodeUrl.replace(/^http/i, 'ws') + '/signaling';
    const client = new AuthChainClient({
        serverUrl: nodeUrl,
        wsUrl,
        signingKey: state.keyBundle.signingKey,
        onPresenceUpdate: async ({ id, online }) => {
            if (!WalletStore.isValidPeerKey(id)) return;
            const normId = id;
            peerPresence.set(normId, Boolean(online));
            if (!online) setPeerTyping(normId, false);
            renderContactsSidebar();
            if (state.activePeerId === normId) syncActivePeerMetaUI();
            const contact = findContact(normId);
            if (online && (!contact || contact.status !== 'blocked')) {
                const shouldConnect = state.activePeerId === normId || state.outboxPeerIds.has(normId);
                if (shouldConnect && !state.client.isPeerOpen(normId)) {
                    maybeConnectToPeer(normId).catch(() => {});
                }
            }
        },
        onPresenceSnapshot: async (snap) => {
            const onlineIds = [];
            Object.entries(snap || {}).forEach(([id, on]) => {
                if (WalletStore.isValidPeerKey(id)) {
                    const normId = id;
                    const isOn = Boolean(on);
                    peerPresence.set(normId, isOn);
                    if (isOn) onlineIds.push(normId);
                }
            });
            renderContactsSidebar();
            syncActivePeerMetaUI();

            for (const normId of onlineIds) {
                const contact = findContact(normId);
                if (contact && contact.status === 'blocked') continue;
                const shouldConnect = normId === state.activePeerId || state.outboxPeerIds.has(normId);
                if (shouldConnect && !state.client.isPeerOpen(normId)) {
                    maybeConnectToPeer(normId).catch(() => {});
                }
            }
        },
        onCallRequest: async (req) => {
            if (!req || !WalletStore.isValidPeerKey(req.from)) return;
            const fromId = req.from;
            const existing = findContact(fromId);
            if (existing && existing.status === 'blocked') {
                state.client.rejectCall(fromId, 'blocked');
                return;
            }
            peerPresence.set(fromId, true);
            try {
                const peerPub = await resolvePeerPublicKey(fromId);
                let verifiedNick = (existing && existing.nickname) || `Contact ${fromId.slice(0, 6)}`;
                let verifiedAvatar = (existing && existing.avatar) || '';
                let verifiedBio = (existing && existing.bio) || '';
                let verifiedEmail = (existing && existing.publicEmail) || '';
                let verifiedLinks = sanitizeProfileLinks(existing && existing.links);
                if (req.profileText && req.profileSignature) {
                    const ok = await AuthChainClient.verifyPayload(peerPub, req.profileText, req.profileSignature);
                    if (ok) {
                        const parsed = JSON.parse(req.profileText);
                        if (parsed && parsed.profile && (!parsed.id || String(parsed.id) === fromId)) {
                            const p = parsed.profile;
                            verifiedNick = WalletStore.cleanText(p.nickname || '', 80) || verifiedNick;
                            verifiedAvatar = WalletStore.sanitizeAvatarUrl(p.avatar || '') || verifiedAvatar;
                            if (Object.prototype.hasOwnProperty.call(p, 'bio')) {
                                verifiedBio = WalletStore.cleanText(p.bio || '', 300);
                            }
                            if (Object.prototype.hasOwnProperty.call(p, 'publicEmail')) {
                                verifiedEmail = WalletStore.cleanText(p.publicEmail || '', 120);
                            }
                            if (p.links && typeof p.links === 'object' && !Array.isArray(p.links)) {
                                verifiedLinks = sanitizeProfileLinks(p.links);
                            }
                        }
                    }
                }
                if (existing && existing.status === 'accepted') {
                    await applyPeerProfile(fromId, req).catch(() => {});
                    state.client.acceptCall(fromId, await buildOwnProfilePayload());
                    renderContactsSidebar();
                    if (state.activePeerId === fromId) syncActivePeerMetaUI();
                    return;
                }
                state.pendingIncomingCall = {
                    id: fromId,
                    x: peerPub.x,
                    y: peerPub.y,
                    nickname: verifiedNick,
                    avatar: verifiedAvatar,
                    bio: verifiedBio,
                    publicEmail: verifiedEmail,
                    links: verifiedLinks
                };
                document.getElementById('incomingCallText').textContent = `${verifiedNick} wants to chat with you.`;
                document.getElementById('incomingCallBanner').classList.remove('hidden');
            } catch (_) {}
        },
        onCallAccept: async (payload) => {
            const from = payload && payload.from;
            if (!WalletStore.isValidPeerKey(from)) return;
            const fromId = from;
            peerPresence.set(fromId, true);
            clearPendingDial(fromId);
            try {
                await applyPeerProfile(fromId, payload);
            } catch (_) {}
            renderContactsSidebar();
            if (state.activePeerId === fromId) syncActivePeerMetaUI();
            try {
                await state.client.connectToPeer(fromId);
            } catch (_) {}
        },
        onDataChannelOpen: async (peerId) => {
            const normPeer = peerId;
            clearPendingDial(normPeer);
            peerPresence.set(normPeer, true);
            renderContactsSidebar();
            if (state.activePeerId === normPeer) {
                stopLocalTyping(normPeer);
                syncActivePeerMetaUI();
                if (document.getElementById('msgInput').value.trim()) notifyLocalTypingActivity();
            }
            flushPendingReadReceipts(normPeer);
            flushOutboxForPeer(peerId).catch(() => {});
            sendPushSetup(normPeer).catch(() => {});
            sendPendingPushAcks(normPeer).catch(() => {});
            if (state.activePeerId === normPeer) updateComposerPushHint('text').catch(() => {});
            buildOwnProfilePayload()
                .then(ownProfile => {
                    if (ownProfile.profileText && state.client && state.client.isPeerOpen(peerId)) {
                        return state.client.sendChunkedEnvelope(peerId, { type: 'profile', ...ownProfile });
                    }
                })
                .catch(() => {});
        },
        onPeerConnectionState: (peerId, info) => {
            handleVoicePeerConnectionState(String(peerId || ''), info);
        },
        onDataChannelClose: (peerId) => {
            if (peerId) {
                stopLocalTyping(peerId);
                setPeerTyping(peerId, false);
            }
            if (state.voiceCall && state.voiceCall.peerId === String(peerId || '')) {
                finishVoiceCall({ notify: false, message: 'Connection closed' });
            }
            renderContactsSidebar();
            syncActivePeerMetaUI();
        },
        onDisconnect: () => {
            if (state.client !== client) return;
            peerTypingState.clear();
            syncSelfStatusUI();
            renderContactsSidebar();
            syncActivePeerMetaUI();
            if (!state.sessionSupersededByOtherTab) {
                scheduleReconnect(false);
            }
        },
        onDataMessage: async (peerId, msg) => {
            if (!msg || typeof msg !== 'object' || !WalletStore.isValidPeerKey(peerId)) return;
            const normPeer = peerId;
            const existingContact = findContact(normPeer);
            if (existingContact && existingContact.status === 'blocked') return;

            if (msg.type === 'voice-call') {
                try {
                    await handleVoiceSignal(normPeer, msg);
                } catch (error) {
                    finishVoiceCall({ notify: true, message: error && error.message ? error.message : 'Voice call failed' });
                }
                return;
            }

            if (msg.type === 'typing') {
                setPeerTyping(normPeer, Boolean(msg.active));
                return;
            }

            if (msg.type === 'message-update' && msg.envelope && typeof msg.msgId === 'string') {
                try {
                    const peerPub = await resolvePeerPublicKey(normPeer);
                    const plain = await AuthChainClient.decryptE2EE({ myPrivateKeyJwk: state.keyBundle.privateKeyJwk, peerPublicKey: peerPub, envelope: msg.envelope });
                    const update = JSON.parse(plain);
                    if (update && typeof update === 'object' && typeof update.targetMsgId === 'string') {
                        const applied = await applyIncomingMessageUpdate(normPeer, update);
                        if (applied) {
                            acknowledgeInbound(normPeer, msg.msgId);
                        } else {
                            console.warn('[AuthChain] Message update target was not found or was rejected.');
                        }
                    }
                } catch (error) {
                    console.warn('[AuthChain] Could not process an incoming message update:', error);
                }
                return;
            }

            if (msg.type === 'read' && Array.isArray(msg.msgIds)) {
                await applyOutgoingReadReceipts(normPeer, msg.msgIds);
                return;
            }

            if (msg.type === 'ack' && typeof msg.msgId === 'string' && msg.msgId.length <= 128) {
                const queued = await WalletStore.outbox.listByPeer(normPeer);
                const pending = queued.find(item => item.msgId === msg.msgId);
                if (!pending) return;
                const list = await getPeerMessages(normPeer);
                const found = list.find(m => m.msgId === msg.msgId && m.direction === 'out');
                await WalletStore.outbox.remove(msg.msgId);
                if (found) {
                    ephemeralEncryptedMedia.delete(msg.msgId);
                    found.acked = true;
                    await saveMessageToStorage(found);
                    recordMessageInCache(found, { activity: false });
                    if (state.activePeerId === normPeer) renderThread();
                }
                const remainingOut = await WalletStore.outbox.listByPeer(normPeer);
                if (!remainingOut.length) state.outboxPeerIds.delete(normPeer);
                return;
            }

            if (msg.type === 'profile') {
                try {
                    const applied = await applyPeerProfile(normPeer, msg);
                    if (applied) {
                        await renderContactsSidebar();
                        if (state.activePeerId === normPeer) renderThread();
                    }
                } catch (_) {}
                return;
            }

            if (msg.type === 'e2ee-media-block' && msg.cipherBytes && msg.iv && msg.signature
                && typeof msg.msgId === 'string' && msg.msgId.length > 0 && msg.msgId.length <= 128
                && Number.isInteger(msg.index) && Number.isInteger(msg.total)
                && msg.total > 0 && msg.total <= 4096 && msg.index >= 0 && msg.index < msg.total) {
                const scopedMsgId = `in_${normPeer}_${msg.msgId}`;
                if (await isDuplicateInbound(normPeer, scopedMsgId, msg.msgId)) return;
                try {
                    const peerPub = await resolvePeerPublicKey(normPeer);
                    const plainBytes = await AuthChainClient.decryptE2EEBinaryBlock({
                        myPrivateKeyJwk: state.keyBundle.privateKeyJwk,
                        peerPublicKey: peerPub,
                        index: msg.index,
                        total: msg.total,
                        iv: msg.iv,
                        cipherBytes: msg.cipherBytes,
                        signature: msg.signature,
                        msgId: msg.msgId,
                        kind: msg.kind || '',
                        mimeType: msg.mimeType || '',
                        fileName: msg.fileName || ''
                    });
                    const blockMeta = msg.index === 0 && msg.metaEnvelope
                        ? await decryptMediaMetaEnvelope(peerPub, msg.metaEnvelope)
                        : { text: '', replyTo: null, forwarded: false, mediaBinding: null, invalid: false };
                    if (blockMeta.invalid || (blockMeta.mediaBinding && !verifyMediaHeaderBinding(blockMeta.mediaBinding, msg))) {
                        throw new Error('Incoming media block metadata authentication failed.');
                    }
                    const transferId = `${normPeer}_${msg.msgId}`;
                    const chunkId = `${transferId}_${msg.index}`;
                    const chunkRecord = {
                        msgId: chunkId,
                        chunkId,
                        transferId,
                        peerId: normPeer,
                        direction: 'in',
                        kind: 'file',
                        text: blockMeta.text,
                        replyTo: blockMeta.replyTo,
                        forwarded: blockMeta.forwarded,
                        createdAt: Number.isFinite(msg.createdAt) ? msg.createdAt : Date.now(),
                        index: msg.index,
                        total: msg.total,
                        blob: new Blob([plainBytes])
                    };
                    await WalletStore.mediaChunks.save(await actions.encryptMessageForStorage(chunkRecord));
                    if (finalizingInboundMedia.has(scopedMsgId)) return;
                    finalizingInboundMedia.add(scopedMsgId);
                    try {
                        const chunkCount = await WalletStore.mediaChunks.count(transferId);
                        if (chunkCount !== msg.total) return;
                        const storedChunks = await WalletStore.mediaChunks.list(transferId);
                        const chunks = await Promise.all(storedChunks.map(chunk => restoreMessageFromStorage(chunk, normPeer)));
                        for (let i = 0; i < msg.total; i++) {
                            if (!chunks[i] || chunks[i].index !== i || chunks[i].total !== msg.total) return;
                        }
                        const allowedKinds = new Set(['audio', 'video', 'file']);
                        const kind = allowedKinds.has(msg.kind) ? msg.kind : 'file';
                        const safeFileName = WalletStore.sanitizeFileName(msg.fileName || '', 'file');
                        const safeMime = WalletStore.resolveSafeMediaMime(msg.mimeType || '', safeFileName, kind);
                        const blob = safeMime ? new Blob(chunks.map(chunk => chunk.blob), { type: safeMime }) : null;
                        if (!blob) throw new Error('Unsupported media type in completed transfer.');
                        const isVisibleNow = isConversationActivelyViewed(normPeer);
                        setPeerTyping(normPeer, false);
                        ensureContactInWallet(normPeer, { x: peerPub.x, y: peerPub.y });
                        const inboundRecord = {
                            msgId: scopedMsgId,
                            wireMsgId: msg.msgId,
                            peerId: normPeer,
                            direction: 'in',
                            kind,
                            text: chunks[0].text || '',
                            replyTo: sanitizeReplyToPayload(chunks[0].replyTo),
                            forwarded: Boolean(chunks[0].forwarded),
                            blob,
                            mimeType: safeMime,
                            fileName: safeFileName,
                            createdAt: Number.isFinite(msg.createdAt) ? msg.createdAt : Date.now(),
                            acked: true,
                            read: isVisibleNow
                        };
                        await getPeerMessages(normPeer).catch(() => {});
                        await saveMessageToStorage(inboundRecord);
                        await WalletStore.mediaChunks.clear(transferId);
                        rememberProcessedInbound(scopedMsgId);
                        recordMessageInCache(inboundRecord);
                        if (!isVisibleNow) {
                            unreadCountByPeer.set(normPeer, (unreadCountByPeer.get(normPeer) || 0) + 1);
                            notifyHostUnreadCount();
                        }
                        broadcastSyncEvent({ type: 'storage-sync', peerId: normPeer });
                        if (state.client.isPeerOpen(normPeer)) {
                            state.client.sendData(normPeer, { type: 'ack', msgId: msg.msgId });
                            if (isVisibleNow) state.client.sendData(normPeer, { type: 'read', msgIds: [msg.msgId] });
                        }
                        await renderContactsSidebar();
                        if (state.activePeerId === normPeer) renderThread();
                    } finally {
                        finalizingInboundMedia.delete(scopedMsgId);
                    }
                } catch (_) {
                    finalizingInboundMedia.delete(scopedMsgId);
                    setToast('Could not verify or store an incoming media block.');
                    setTimeout(() => setToast(''), 3000);
                }
                return;
            }

            if (msg.type === 'e2ee-media' && msg.cipherBytes && msg.iv && msg.signature && typeof msg.msgId === 'string' && msg.msgId.length > 0 && msg.msgId.length <= 128) {
                const scopedMsgId = `in_${normPeer}_${msg.msgId}`;
                if (await isDuplicateInbound(normPeer, scopedMsgId, msg.msgId)) return;
                try {
                    const peerPub = await resolvePeerPublicKey(normPeer);
                    const plainBytes = await AuthChainClient.decryptE2EEBinary({
                        myPrivateKeyJwk: state.keyBundle.privateKeyJwk,
                        peerPublicKey: peerPub,
                        iv: msg.iv,
                        cipherBytes: msg.cipherBytes,
                        signature: msg.signature
                    });
                    const mediaMeta = await decryptMediaMetaEnvelope(peerPub, msg.metaEnvelope);
                    if (mediaMeta.invalid || (mediaMeta.mediaBinding && !(await verifyMediaBinding(mediaMeta.mediaBinding, msg)))) {
                        throw new Error('Incoming media metadata authentication failed.');
                    }

                    const allowedKinds = new Set(['audio', 'video', 'file']);
                    const kind = allowedKinds.has(msg.kind) ? msg.kind : 'file';
                    const safeFileName = WalletStore.sanitizeFileName(msg.fileName || '', 'file');
                    const safeMime = WalletStore.resolveSafeMediaMime(msg.mimeType || '', safeFileName, kind);
                    const blob = safeMime ? new Blob([plainBytes], { type: safeMime }) : null;
                    const isVisibleNow = isConversationActivelyViewed(normPeer);

                    setPeerTyping(normPeer, false);
                    ensureContactInWallet(normPeer, { x: peerPub.x, y: peerPub.y });
                    const inboundRecord = {
                        msgId: scopedMsgId,
                        wireMsgId: msg.msgId,
                        peerId: normPeer,
                        direction: 'in',
                        kind,
                        text: mediaMeta.text,
                        replyTo: mediaMeta.replyTo,
                        forwarded: Boolean(mediaMeta.forwarded),
                        blob,
                        mimeType: safeMime,
                        fileName: safeFileName,
                        createdAt: Number.isFinite(msg.createdAt) ? msg.createdAt : Date.now(),
                        acked: true,
                        read: isVisibleNow
                    };
                    await getPeerMessages(normPeer).catch(() => {});
                    await saveMessageToStorage(inboundRecord);
                    rememberProcessedInbound(scopedMsgId);
                    recordMessageInCache(inboundRecord);
                    if (!isVisibleNow) {
                        unreadCountByPeer.set(normPeer, (unreadCountByPeer.get(normPeer) || 0) + 1);
                        notifyHostUnreadCount();
                    }
                    broadcastSyncEvent({ type: 'storage-sync', peerId: normPeer });
                    if (state.client.isPeerOpen(normPeer)) {
                        state.client.sendData(normPeer, { type: 'ack', msgId: msg.msgId });
                        if (isVisibleNow) {
                            state.client.sendData(normPeer, { type: 'read', msgIds: [msg.msgId] });
                        }
                    }
                    await renderContactsSidebar();
                    if (state.activePeerId === normPeer) renderThread();
                } catch (_) {
                    setToast('Could not read an incoming media message.');
                    setTimeout(() => setToast(''), 3000);
                }
                return;
            }

            if (msg.type === 'push-setup' || msg.type === 'push-setup-ack') {
                handlePushSetupMessage(normPeer, msg).catch(() => {});
                return;
            }
            if (msg.type === 'e2ee-msg' && msg.envelope && typeof msg.msgId === 'string' && msg.msgId.length > 0 && msg.msgId.length <= 128) {
                const scopedMsgId = `in_${normPeer}_${msg.msgId}`;
                if (await isDuplicateInbound(normPeer, scopedMsgId, msg.msgId)) return;
                try {
                    const peerPub = await resolvePeerPublicKey(normPeer);
                    const plainText = await AuthChainClient.decryptE2EE({
                        myPrivateKeyJwk: state.keyBundle.privateKeyJwk,
                        peerPublicKey: peerPub,
                        envelope: msg.envelope
                    });
                    const clear = JSON.parse(plainText);
                    if (!clear || typeof clear !== 'object') return;

                    const allowedKinds = new Set(['text', 'audio', 'video', 'file', 'contact']);
                    const kind = allowedKinds.has(clear.kind) ? clear.kind : 'text';
                    const safeDataUrl = kind === 'text' ? '' : WalletStore.sanitizeMediaDataUrl(clear.dataUrl || '', kind);
                    const safeFileName = WalletStore.sanitizeFileName(clear.fileName || '', 'file');
                    const sharedContactId = kind === 'contact' && WalletStore.isValidPeerKey(clear.contactId)
                        ? clear.contactId
                        : '';
                    if (kind === 'contact' && !sharedContactId) return;
                    const sharedContactName = kind === 'contact'
                        ? (WalletStore.cleanText(clear.contactName || '', 80) || ('Contact ' + sharedContactId.slice(0, 6)))
                        : '';
                    const sharedContactAvatar = kind === 'contact'
                        ? WalletStore.sanitizeAvatarUrl(clear.contactAvatar || '')
                        : '';
                    const isVisibleNow = isConversationActivelyViewed(normPeer);

                    setPeerTyping(normPeer, false);
                    ensureContactInWallet(normPeer, { x: peerPub.x, y: peerPub.y });
                    const inboundRecord = {
                        msgId: scopedMsgId,
                        wireMsgId: msg.msgId,
                        peerId: normPeer,
                        direction: 'in',
                        kind,
                        text: typeof clear.text === 'string' ? clear.text.slice(0, 16000) : '',
                        replyTo: sanitizeReplyToPayload(clear.replyTo),
                        forwarded: Boolean(clear.forwarded),
                        dataUrl: safeDataUrl,
                        fileName: safeFileName,
                        contactId: sharedContactId,
                        contactName: sharedContactName,
                        contactAvatar: sharedContactAvatar,
                        createdAt: Number.isFinite(clear.createdAt) ? clear.createdAt : Date.now(),
                        acked: true,
                        read: isVisibleNow
                    };
                    await getPeerMessages(normPeer).catch(() => {});
                    await saveMessageToStorage(inboundRecord);
                    rememberProcessedInbound(scopedMsgId);
                    recordMessageInCache(inboundRecord);
                    if (!isVisibleNow) {
                        unreadCountByPeer.set(normPeer, (unreadCountByPeer.get(normPeer) || 0) + 1);
                        notifyHostUnreadCount();
                    }
                    broadcastSyncEvent({ type: 'storage-sync', peerId: normPeer });
                    if (state.client.isPeerOpen(normPeer)) {
                        state.client.sendData(normPeer, { type: 'ack', msgId: msg.msgId });
                        if (isVisibleNow) {
                            state.client.sendData(normPeer, { type: 'read', msgIds: [msg.msgId] });
                        }
                    }
                    await renderContactsSidebar();
                    if (state.activePeerId === normPeer) renderThread();
                } catch (_) {
                    setToast('Could not read an incoming message.');
                    setTimeout(() => setToast(''), 3000);
                }
            }
        }
    });
    return client;
}
