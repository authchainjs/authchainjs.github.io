/**
 * @file PushMessenger.mjs
 * @description Web Push integration for the messenger. Step 3: drains the push inbox into the message history.
 *              Entries stay in the inbox until the session is unlocked and the message is stored.
 * @license The MIT License (MIT) - [https://github.com/authchainjs/authchainjs.github.io/blob/master/LICENSE]
 * @copyright Copyright (c) 2026 Lauro Moraes - [https://github.com/subversivo58]
 * @version 0.1.0 [development stage]
 */
import { WalletStore } from '../wallet-store.mjs'
import { AuthChainClient } from '../sdk/authchain.mjs'
import {
    state,
    resolvePeerPublicKey,
    isConversationActivelyViewed,
    unreadCountByPeer,
    notifyHostUnreadCount
} from './state.mjs'
import {
    saveMessageToStorage,
    getPeerMessages,
    recordMessageInCache
} from './storage.mjs'
import { generateVAPIDKeys, WebPush } from '../js/WebPush.mjs'
import { base64UrlToBytes, bytesToBase64Url } from '../js/Base64.mjs'
import PushScopes from '../js/PushScopes.mjs'

const INBOX_LOCK = 'authchain_inbox_drain'
const MAX_TEXT_LENGTH = 1000

/**
 * Whether the wallet key is available, which is needed to decrypt inbox entries.
 * @return {boolean}
 */
function isSessionUnlocked() {
    return Boolean(state.keyBundle && state.keyBundle.privateKeyJwk)
}

/**
 * Process one inbox entry.
 * @private
 * @param {object} item - Inbox record: { id, contactId, msgId, createdAt, envelope }.
 * @return {Promise<'done'|'drop'|'retry'>}
 *   'done'  stored in the history (or already there): remove from the inbox.
 *   'drop'  malformed or not text: remove from the inbox without storing. The P2P channel still delivers it.
 *   'retry' could not be resolved now (e.g. contact key unavailable): keep it in the inbox.
 */
async function processInboxItem(item) {
    const contactId = item.contactId
    if (!WalletStore.isValidPeerKey(contactId)) return 'drop'

    const scopedMsgId = `in_${contactId}_${item.msgId}`
    const existing = await WalletStore.messages.get(scopedMsgId)
    if (existing) return 'done'

    const peerPublicKey = await resolvePeerPublicKey(contactId)
    if (!peerPublicKey) return 'retry'

    let clear
    try {
        const plainText = await AuthChainClient.decryptE2EE({
            myPrivateKeyJwk: state.keyBundle.privateKeyJwk,
            peerPublicKey,
            envelope: item.envelope
        })
        clear = JSON.parse(plainText)
    } catch (_) {
        return 'drop'
    }
    if (!clear || typeof clear !== 'object' || clear.kind !== 'text') return 'drop'

    const isVisibleNow = isConversationActivelyViewed(contactId)
    const inboundRecord = {
        msgId: scopedMsgId,
        wireMsgId: item.msgId,
        peerId: contactId,
        direction: 'in',
        kind: 'text',
        text: WalletStore.cleanText(clear.text || '', MAX_TEXT_LENGTH),
        replyTo: null,
        forwarded: Boolean(clear.forwarded),
        createdAt: Number.isFinite(item.createdAt) ? item.createdAt : Date.now(),
        acked: true,
        read: isVisibleNow,
        viaPush: true,
        ackPending: true
    }
    await getPeerMessages(contactId).catch(() => {})
    await saveMessageToStorage(inboundRecord)
    recordMessageInCache(inboundRecord)
    if (!isVisibleNow) {
        unreadCountByPeer.set(contactId, (unreadCountByPeer.get(contactId) || 0) + 1)
        notifyHostUnreadCount()
    }
    return 'done'
}

/**
 * Drain the push inbox into the history, in batches. Does nothing while the session is locked.
 * Runs under an exclusive Web Lock, so only one tab or the Service Worker drains at a time.
 * @return {Promise<number>} Number of messages moved to the history.
 */
async function runDrain() {
    if (!isSessionUnlocked()) return 0
    const attempted = new Set()
    let stored = 0
    while (true) {
        const batch = await WalletStore.pushInbox.listPending(100, attempted)
        if (!batch.length) break
        for (const item of batch) {
            attempted.add(item.id)
            let outcome = 'retry'
            try {
                outcome = await processInboxItem(item)
            } catch (_) {
                outcome = 'retry'
            }
            if (outcome === 'done' || outcome === 'drop') {
                await WalletStore.pushInbox.remove([item.id])
            }
            if (outcome === 'done') stored++
        }
    }
    return stored
}

/**
 * Move every pending push message into the history. Call with `await` before opening the P2P connections,
 * so the acknowledgements to the senders are only sent after the messages are stored.
 * @return {Promise<number>} Number of messages moved to the history.
 */
export async function drainPushInbox() {
    if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
        return navigator.locks.request(INBOX_LOCK, runDrain)
    }
    return runDrain()
}


/* ------------------------------------------------------------------------------------------------
 * Step 4: automatic setup of the push scopes, one VAPID pair per contact and direction.
 *
 * Record push:<contactId> (session store):
 *   ownScope  - scope I created for the contact (they push to me): { sent, publicKey, privateSealed, subscription }
 *   peerScope - scope the contact created for me (I push to them): { endpoint, keys, vapidPublicKey,
 *               vapidPrivateSealed, subject }
 * The VAPID private keys are stored sealed with a key derived from the unlocked session key.
 * The record is complete for sending when peerScope is present.
 * ------------------------------------------------------------------------------------------------ */


const PUSH_SUBJECT = 'https://authchainjs.github.io'
/** Proxy base URL. The push endpoint is appended after a slash, as the WebPush library expects. */
const PUSH_PROXY_URL = 'https://webpush-proxy.dib.workers.dev'
/** Limits for text sent by push (see the composer hint). */
const MAX_PUSH_TEXT_LENGTH = 1000
const MAX_PUSH_BODY_CHARS = 3500
const LOCAL_SEAL_INFO = new TextEncoder().encode('authchain-push-local-v1')

/**
 * Derive the AES key that seals local push secrets from the unlocked identity key.
 * @private
 * @return {Promise<CryptoKey|null>} Null while the session is locked.
 */
async function localSealKey() {
    if (!isSessionUnlocked()) return null
    const ikm = base64UrlToBytes(state.keyBundle.privateKeyJwk.d)
    const base = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey'])
    return crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: LOCAL_SEAL_INFO },
        base,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
    )
}

/**
 * Seal a secret for local storage.
 * @private
 * @param {string} plain
 * @return {Promise<{iv: string, ciphertext: string}>}
 */
async function sealLocal(plain) {
    const key = await localSealKey()
    if (!key) throw new Error('Session is locked.')
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain)))
    return { iv: bytesToBase64Url(iv), ciphertext: bytesToBase64Url(ciphertext) }
}

/**
 * Open a secret sealed with sealLocal.
 * @private
 * @param {{iv: string, ciphertext: string}} sealed
 * @return {Promise<string>}
 */
async function openLocal(sealed) {
    const key = await localSealKey()
    if (!key) throw new Error('Session is locked.')
    const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: base64UrlToBytes(sealed.iv) },
        key,
        base64UrlToBytes(sealed.ciphertext)
    )
    return new TextDecoder().decode(plain)
}

/**
 * Find a contact in the loaded wallet.
 * @private
 * @param {string} contactId
 * @return {object|null}
 */
function findContact(contactId) {
    const contacts = (state.wallet && state.wallet.contacts) || []
    return contacts.find(contact => contact.id === contactId) || null
}

/**
 * Load the push record of a contact, or a new empty one.
 * @private
 */
async function loadRecord(contactId) {
    const existing = await WalletStore.pushScope.get(contactId)
    return existing || { id: `push:${contactId}`, _type: 'push_scope', contactId, blocked: false, ownScope: null, peerScope: null }
}

/**
 * Create my scope for a contact if it does not exist yet: one VAPID pair and one subscription.
 * @private
 * @param {string} contactId
 * @param {object} record
 * @return {Promise<object>} The updated record.
 */
async function ensureOwnScope(contactId, record) {
    if (record.ownScope) return record
    const keys = await generateVAPIDKeys()
    await PushScopes.registerScope(contactId)
    const subscription = await PushScopes.subscribeScope(contactId, keys.publicKey)
    return {
        ...record,
        ownScope: {
            sent: false,
            publicKey: keys.publicKey,
            privateSealed: await sealLocal(keys.privateKey),
            subscription: subscription.toJSON()
        }
    }
}

/**
 * Configure the push scopes for an accepted contact, when the session is unlocked.
 * Creates my scope if needed and saves the record. Does not send anything.
 * @param {string} contactId
 * @return {Promise<object|null>} The record, or null when nothing can be configured now.
 */
export async function ensurePushSetup(contactId) {
    if (!WalletStore.isValidPeerKey(contactId)) return null
    if (!isSessionUnlocked() || !PushScopes.isSupported()) return null
    const contact = findContact(contactId)
    if (!contact || contact.status !== 'accepted') return null

    let record = await loadRecord(contactId)
    record.displayName = (contact.nickname || '').trim() || `Contact ${contactId.slice(0, 6)}`
    record.blocked = false
    record = await ensureOwnScope(contactId, record)
    await WalletStore.pushScope.put(record)
    return record
}

/**
 * Send my scope to the contact over the open P2P channel, E2EE. Called when the channel is connected.
 * @param {string} contactId
 * @return {Promise<boolean>} True when the setup message was sent.
 */
export async function sendPushSetup(contactId) {
    const record = await ensurePushSetup(contactId)
    if (!record || !record.ownScope || record.ownScope.sent) return false
    const privateKey = await openLocal(record.ownScope.privateSealed)
    const envelope = await AuthChainClient.encryptE2EE({
        myPrivateKeyJwk: state.keyBundle.privateKeyJwk,
        mySigningKey: state.keyBundle.signingKey,
        peerPublicKey: await resolvePeerPublicKey(contactId),
        data: {
            kind: 'push-setup',
            endpoint: record.ownScope.subscription.endpoint,
            keys: record.ownScope.subscription.keys,
            vapidPublicKey: record.ownScope.publicKey,
            vapidPrivateKey: privateKey,
            subject: PUSH_SUBJECT
        }
    })
    state.client.sendData(contactId, { type: 'push-setup', envelope })
    return true
}

/**
 * Handle an incoming push-setup message from the contact: store their scope and confirm.
 * @private
 */
async function receivePushSetup(contactId, envelope) {
    const peerPublicKey = await resolvePeerPublicKey(contactId)
    const clear = JSON.parse(await AuthChainClient.decryptE2EE({
        myPrivateKeyJwk: state.keyBundle.privateKeyJwk,
        peerPublicKey,
        envelope
    }))
    if (!clear || typeof clear.endpoint !== 'string' || !clear.endpoint.startsWith('https://')) return false
    if (typeof clear.vapidPublicKey !== 'string' || typeof clear.vapidPrivateKey !== 'string') return false
    if (!clear.keys || typeof clear.keys.p256dh !== 'string' || typeof clear.keys.auth !== 'string') return false

    const record = await loadRecord(contactId)
    record.peerScope = {
        endpoint: clear.endpoint,
        keys: { p256dh: clear.keys.p256dh, auth: clear.keys.auth },
        vapidPublicKey: clear.vapidPublicKey,
        vapidPrivateSealed: await sealLocal(clear.vapidPrivateKey),
        subject: typeof clear.subject === 'string' ? clear.subject : PUSH_SUBJECT
    }
    await WalletStore.pushScope.put(record)

    const ack = await AuthChainClient.encryptE2EE({
        myPrivateKeyJwk: state.keyBundle.privateKeyJwk,
        mySigningKey: state.keyBundle.signingKey,
        peerPublicKey,
        data: { kind: 'push-setup-ack' }
    })
    state.client.sendData(contactId, { type: 'push-setup-ack', envelope: ack })
    return true
}

/**
 * Handle an incoming push-setup-ack: the contact stored my scope, so I can be pushed to.
 * @private
 */
async function receivePushSetupAck(contactId, envelope) {
    const peerPublicKey = await resolvePeerPublicKey(contactId)
    const clear = JSON.parse(await AuthChainClient.decryptE2EE({
        myPrivateKeyJwk: state.keyBundle.privateKeyJwk,
        peerPublicKey,
        envelope
    }))
    if (!clear || clear.kind !== 'push-setup-ack') return false
    const record = await loadRecord(contactId)
    if (!record.ownScope) return false
    record.ownScope = { ...record.ownScope, sent: true }
    await WalletStore.pushScope.put(record)
    return true
}

/**
 * Route a P2P message of the push setup protocol. Returns true when the message was handled.
 * Network code calls this for the types 'push-setup' and 'push-setup-ack'.
 * @param {string} contactId - Peer that sent the message.
 * @param {object} msg - Wire message with type and envelope.
 * @return {Promise<boolean>}
 */
export async function handlePushSetupMessage(contactId, msg) {
    if (!msg || !msg.envelope || !isSessionUnlocked()) return false
    try {
        if (msg.type === 'push-setup') return await receivePushSetup(contactId, msg.envelope)
        if (msg.type === 'push-setup-ack') return await receivePushSetupAck(contactId, msg.envelope)
    } catch (_) {
        return false
    }
    return false
}

/**
 * Whether the contact's record is complete for sending pushes to them.
 * @param {object|null} record
 * @return {boolean}
 */
export function isPushReady(record) {
    return Boolean(record && record.peerScope && record.peerScope.endpoint && !record.peerScope.invalid)
}

/* ------------------------------------------------------------------------------------------------
 * Step 5: sending a text message by push when the contact is not connected over P2P.
 * The push body is the same E2EE envelope already queued in the outbox, so nothing is re-encrypted.
 * ------------------------------------------------------------------------------------------------ */

let pushClient = null

/** One WebPush client for the app, bound to the proxy. */
function getPushClient() {
    if (!pushClient) pushClient = new WebPush(PUSH_PROXY_URL)
    return pushClient
}

/**
 * Try to send a text message by push. The message stays in the outbox in every case: it leaves it only
 * when the contact acknowledges it over P2P.
 * @param {string} peerId
 * @param {object} message - { msgId, createdAt, kind, text, envelope }.
 * @return {Promise<{sent: boolean, reason: string, status?: number}>}
 */
export async function sendPushForMessage(peerId, message) {
    if (message.kind !== 'text' || typeof message.text !== 'string') return { sent: false, reason: 'not-text' }
    if (message.text.length > MAX_PUSH_TEXT_LENGTH) return { sent: false, reason: 'text-too-long' }
    if (!isSessionUnlocked()) return { sent: false, reason: 'session-locked' }

    const record = await WalletStore.pushScope.get(peerId)
    if (!isPushReady(record)) return { sent: false, reason: 'not-ready' }

    const body = JSON.stringify({ v: 1, msgId: message.msgId, createdAt: message.createdAt, envelope: message.envelope })
    if (body.length > MAX_PUSH_BODY_CHARS) return { sent: false, reason: 'body-too-large' }

    try {
        const privateKey = await openLocal(record.peerScope.vapidPrivateSealed)
        const response = await getPushClient().sendNotification(
            { endpoint: record.peerScope.endpoint, keys: record.peerScope.keys },
            body,
            {
                vapidDetails: {
                    subject: record.peerScope.subject || PUSH_SUBJECT,
                    publicKey: record.peerScope.vapidPublicKey,
                    privateKey
                }
            }
        )
        return { sent: true, reason: 'accepted', status: response.statusCode }
    } catch (error) {
        const status = error && error.statusCode ? error.statusCode : 0
        if (status === 404 || status === 410) {
            // The contact's scope is gone: stop trying until a new setup arrives. The message stays in the outbox.
            await WalletStore.pushScope.put({ ...record, peerScope: { ...record.peerScope, invalid: true } })
            return { sent: false, reason: 'scope-gone', status }
        }
        return { sent: false, reason: 'failed', status }
    }
}

/**
 * Mark a message as sent by push, so the thread shows the pending clock until the acknowledgement arrives.
 * @param {object} msgRecord - The message record saved in the history.
 * @return {Promise<void>}
 */
export async function markPushSent(msgRecord) {
    await saveMessageToStorage({ ...msgRecord, pushSent: true })
}


/* ------------------------------------------------------------------------------------------------
 * Step 5 (interface): offline hint above the composer, character limit for pushed text.
 * ------------------------------------------------------------------------------------------------ */

/**
 * Update the small hint above the composer for the active conversation.
 * Shown only when the contact is not connected over P2P.
 * @param {'text'|'media'} kind - What is being composed or sent.
 * @return {Promise<void>}
 */
export async function updateComposerPushHint(kind = 'text') {
    const hint = document.getElementById('pushComposerHint')
    const input = document.getElementById('msgInput')
    if (!hint || !input) return
    const peerId = state.activePeerId
    const isSelf = Boolean(peerId && state.wallet && state.wallet.identity && state.wallet.identity.id === peerId)
    const isOnline = Boolean(state.client && peerId && state.client.isPeerOpen(peerId))
    const contact = peerId ? findContact(peerId) : null
    const hidden = !peerId || isSelf || isOnline || !contact || contact.status !== 'accepted'
    if (hidden) {
        hint.classList.add('hidden')
        input.removeAttribute('maxlength')
        return
    }
    if (kind !== 'text') {
        input.removeAttribute('maxlength')
        hint.textContent = 'Offline · file pending until they are online'
        hint.classList.remove('hidden')
        return
    }
    const record = await WalletStore.pushScope.get(peerId)
    if (isPushReady(record)) {
        input.maxLength = MAX_PUSH_TEXT_LENGTH
        hint.textContent = `Offline · sent as notification · ${input.value.length}/${MAX_PUSH_TEXT_LENGTH}`
    } else {
        input.removeAttribute('maxlength')
        hint.textContent = 'Offline · pending until they are online'
    }
    hint.classList.remove('hidden')
}

/**
 * Connect the composer to the hint: updates while typing and after sending.
 * Call once when the chat page starts.
 */
export function wirePushComposerHint() {
    const input = document.getElementById('msgInput')
    const sendButton = document.getElementById('btnSendText')
    if (input) input.addEventListener('input', () => { updateComposerPushHint('text') })
    if (sendButton) sendButton.addEventListener('click', () => { setTimeout(() => { updateComposerPushHint('text') }, 0) })
}


/* ------------------------------------------------------------------------------------------------
 * Step 6: lifecycle. Block cancels the subscription and keeps the scope. Unblock subscribes again with the
 * same VAPID key; the new endpoint is sent to the contact on the next setup. Delete removes the scope,
 * the push record and the pending inbox entries of the contact.
 * ------------------------------------------------------------------------------------------------ */

/**
 * Apply a block or unblock to the push scope of a contact. Does nothing when there is no push record.
 * @param {string} contactId
 * @param {boolean} blocked
 * @return {Promise<void>}
 */
export async function setPushBlocked(contactId, blocked) {
    if (!WalletStore.isValidPeerKey(contactId)) return
    const record = await WalletStore.pushScope.get(contactId)
    if (!record) return
    if (blocked) {
        await PushScopes.cancelSubscription(contactId).catch(() => {})
        record.blocked = true
    } else {
        record.blocked = false
        if (record.ownScope) {
            await PushScopes.registerScope(contactId)
            const subscription = await PushScopes.subscribeScope(contactId, record.ownScope.publicKey)
            record.ownScope = { ...record.ownScope, subscription: subscription.toJSON(), sent: false }
        }
    }
    await WalletStore.pushScope.put(record)
}

/**
 * Remove everything push-related for a deleted contact.
 * @param {string} contactId
 * @return {Promise<void>}
 */
export async function removePushForContact(contactId) {
    if (!WalletStore.isValidPeerKey(contactId)) return
    await PushScopes.removeScope(contactId).catch(() => {})
    await WalletStore.pushInbox.removeForContact(contactId).catch(() => {})
    await WalletStore.pushScope.remove(contactId).catch(() => {})
}

/* ------------------------------------------------------------------------------------------------
 * Step 7: integration helpers. Acknowledgements for messages drained from the push inbox, and the
 * bootstrap that configures every accepted contact and drains the inbox.
 * ------------------------------------------------------------------------------------------------ */

/**
 * Send the ACKs that are still pending for messages received by push. Called when the P2P channel opens,
 * after those messages were stored, so the sender only sees the acknowledgement once it is in the history.
 * @param {string} peerId
 * @return {Promise<number>} Number of acknowledgements sent.
 */
export async function sendPendingPushAcks(peerId) {
    if (!state.client || !state.client.isPeerOpen(peerId)) return 0
    const headers = await WalletStore.messages.listHeadersByPeer(peerId)
    let sent = 0
    for (const header of headers) {
        if (header.direction !== 'in' || header.ackPending !== true) continue
        const full = await WalletStore.messages.get(header.msgId)
        if (!full || full.ackPending !== true || !full.wireMsgId) continue
        state.client.sendData(peerId, { type: 'ack', msgId: full.wireMsgId })
        await saveMessageToStorage({ ...full, ackPending: false })
        sent++
    }
    return sent
}

/**
 * Bootstrap of the push layer: configure every accepted contact (no-op while the session is locked) and
 * move the pending inbox entries into the history.
 * @return {Promise<number>} Number of messages moved from the inbox.
 */
export async function pushBootstrap() {
    if (!isSessionUnlocked()) return 0
    const contacts = (state.wallet && state.wallet.contacts) || []
    for (const contact of contacts) {
        if (contact.status === 'accepted') await ensurePushSetup(contact.id).catch(() => {})
    }
    return drainPushInbox().catch(() => 0)
}

const PushMessenger = { drainPushInbox, ensurePushSetup, sendPushSetup, handlePushSetupMessage, isPushReady, sendPushForMessage, markPushSent, updateComposerPushHint, wirePushComposerHint, setPushBlocked, removePushForContact, sendPendingPushAcks, pushBootstrap }
export default PushMessenger
