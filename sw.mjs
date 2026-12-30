/**
 * @file sw.mjs
 * @description Web Push Service Worker, registered once per contact scope (/push/<contactId>/).
 *              Receives an encrypted envelope, stores the ciphertext in the inbox and shows a notification.
 *              It never decrypts and never sends anything back.
 * @license The MIT License (MIT) - [https://github.com/authchainjs/authchainjs.github.io/blob/master/LICENSE]
 * @copyright Copyright (c) 2026 Lauro Moraes - [https://github.com/subversivo58]
 * @version 0.1.0 [development stage]
 */
import MISH from './js/AwesomeIndexedDB.mjs'

const SW_VERSION = 1
const DB_NAME = 'authchain_messenger_db'
const DB_VERSION = 1
const PEER_KEY_RE = /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/
const MAX_ENVELOPE_CHARS = 3500
const MSG_ID_RE = /^[A-Za-z0-9_-]{1,160}$/
const GENERIC_BODY = 'New message'
const GENERIC_ICON = './assets/push-icon-192.png'
const GENERIC_BADGE = './assets/push-badge-96.png'

/** Library connection to the messenger database, opened only with the store this worker uses. */
let sessionDb = null
let sessionDbPromise = null

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))

/**
 * Read the contact ID from the scope path (/.../push/<contactId>/).
 * @return {string|null} The contact ID, or null when the scope is not a valid contact scope.
 */
function contactIdFromScope() {
    const match = /\/push\/([^/]+)\/$/.exec(new URL(self.registration.scope).pathname)
    if (!match || !PEER_KEY_RE.test(match[1])) return null
    return match[1]
}

/**
 * Check that the messenger database already exists. The worker never creates it, so it cannot
 * leave the database with an incomplete schema.
 * @return {Promise<boolean>}
 */
async function messengerDbExists() {
    const handler = MISH(DB_NAME, DB_VERSION)
    return handler.exists()
}

/**
 * Return the connection to the messenger database, opening it once.
 * @return {Promise<object>}
 */
function getSessionDb() {
    if (sessionDb && sessionDb.opened) return Promise.resolve(sessionDb)
    if (!sessionDbPromise) {
        const handler = MISH(DB_NAME, DB_VERSION)
        sessionDbPromise = handler.open([{ tbn: 'session', keyPath: 'id' }])
            .then(connection => { sessionDb = connection; return connection })
            .finally(() => { sessionDbPromise = null })
    }
    return sessionDbPromise
}

/**
 * Parse the push body: { v: 1, msgId, createdAt, envelope }, where envelope is the E2EE envelope that the
 * P2P channel already uses (encrypted with the conversation key). Returns null when malformed.
 * @param {string} text
 * @return {{msgId: string, createdAt: number, envelope: object}|null}
 */
function parseEnvelope(text) {
    if (typeof text !== 'string' || text.length > MAX_ENVELOPE_CHARS) return null
    let body
    try { body = JSON.parse(text) } catch (_) { return null }
    if (!body || typeof body !== 'object' || body.v !== 1) return null
    if (typeof body.msgId !== 'string' || !MSG_ID_RE.test(body.msgId)) return null
    if (!body.envelope || typeof body.envelope !== 'object' || Array.isArray(body.envelope)) return null
    const createdAt = Number.isFinite(body.createdAt) ? body.createdAt : Date.now()
    return { msgId: body.msgId, createdAt, envelope: body.envelope }
}

/**
 * Read the push record of a contact, if it exists.
 * @param {string} contactId
 * @return {Promise<object|null>}
 */
async function readPushRecord(contactId) {
    const db = await getSessionDb()
    const record = await db.read({ tbn: 'session', method: 'one', tbk: `push:${contactId}` })
    return record || null
}

/**
 * Store one inbox entry with the ciphertext. Only the ciphertext is kept; nothing is decrypted.
 * @param {string} contactId
 * @param {object} envelope
 * @return {Promise<void>}
 */
async function writeInboxEntry(contactId, envelope) {
    const db = await getSessionDb()
    const record = {
        id: `inbox:${envelope.msgId}`,
        _type: 'push_inbox',
        contactId,
        msgId: envelope.msgId,
        createdAt: envelope.createdAt,
        receivedAt: Date.now(),
        envelope: envelope.envelope
    }
    await db.update([{ tbn: 'session', tbk: record.id, tbv: record }], 'put')
}

/**
 * Tell the open chat tabs that the inbox changed, so they drain it without a reload.
 * @param {string} contactId
 * @return {Promise<void>}
 */
async function notifyOpenClients(contactId) {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    for (const client of windows) client.postMessage({ type: 'push-inbox-updated', contactId })
}

/**
 * Show a silent notification that is closed at once. Used for contacts that are blocked, so that the
 * browser still sees a visible notification for the push (Chrome requires one) without showing anything to the user.
 * @return {Promise<void>}
 */
async function showSilentPlaceholder() {
    await self.registration.showNotification('', { silent: true, tag: 'authchain-silent', renotify: false })
    const placeholders = await self.registration.getNotifications({ tag: 'authchain-silent' })
    placeholders.forEach(notification => notification.close())
}

/**
 * Show the notification for a stored message. Title is the display name of the contact, the body is generic,
 * and the tag groups notifications by contact.
 * @param {string} contactId
 * @param {string} title
 * @param {string} msgId
 * @return {Promise<void>}
 */
function showMessageNotification(contactId, title, msgId) {
    return self.registration.showNotification(title, {
        body: GENERIC_BODY,
        icon: GENERIC_ICON,
        badge: GENERIC_BADGE,
        tag: `contact:${contactId}`,
        renotify: false,
        data: { msgId, contactId }
    })
}

/**
 * Handle one push: check the block flag, store the ciphertext and show the notification.
 * Every push ends with a visible notification, as the browser requires.
 * @param {PushEvent} event
 * @return {Promise<void>}
 */
async function handlePush(event) {
    const contactId = contactIdFromScope()
    if (!contactId) {
        await showMessageNotification('', GENERIC_BODY, '')
        return
    }

    let envelope = null
    try {
        envelope = event.data ? parseEnvelope(await event.data.text()) : null
    } catch (_) {
        envelope = null
    }

    let record = null
    let canStore = false
    try {
        canStore = await messengerDbExists()
        if (canStore) record = await readPushRecord(contactId)
    } catch (_) {
        canStore = false
    }

    if (record && record.blocked === true) {
        await showSilentPlaceholder()
        return
    }

    if (!envelope || !canStore) {
        await showMessageNotification(contactId, displayNameOf(record, contactId), envelope ? envelope.msgId : '')
        return
    }

    try {
        await writeInboxEntry(contactId, envelope)
    } catch (_) {
        // The notification is still shown; the message stays on the sender's outbox until it is acknowledged.
    }
    await showMessageNotification(contactId, displayNameOf(record, contactId), envelope.msgId)
    await notifyOpenClients(contactId)
}

/**
 * Display name for a contact. Uses the name saved in the push record, or the same fallback the app uses.
 * @param {object|null} record
 * @param {string} contactId
 * @return {string}
 */
function displayNameOf(record, contactId) {
    if (record && typeof record.displayName === 'string' && record.displayName.trim()) {
        return record.displayName.trim().slice(0, 80)
    }
    return `Contact ${contactId.slice(0, 6)}`
}

self.addEventListener('push', event => {
    event.waitUntil(handlePush(event))
})

/** The browser replaced this subscription. Subscribe again with the same VAPID key and keep the scope. */
self.addEventListener('pushsubscriptionchange', event => {
    event.waitUntil(handleSubscriptionChange())
})

/**
 * Renew the subscription of this scope and store the new endpoint, with sent set to false so the app
 * sends the new endpoint to the contact when they are online. Blocked contacts are left alone.
 * @return {Promise<void>}
 */
async function handleSubscriptionChange() {
    const contactId = contactIdFromScope()
    if (!contactId || !(await messengerDbExists())) return
    const record = await readPushRecord(contactId)
    if (!record || !record.ownScope || record.blocked === true) return
    const subscription = await self.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: base64UrlToBytes(record.ownScope.publicKey)
    })
    const db = await getSessionDb()
    const updated = { ...record, ownScope: { ...record.ownScope, subscription: subscription.toJSON(), sent: false } }
    await db.update([{ tbn: 'session', tbk: updated.id, tbv: updated }], 'put')
}

/**
 * Decode a base64url string into bytes (used for the applicationServerKey).
 * @param {string} value
 * @return {Uint8Array}
 */
function base64UrlToBytes(value) {
    const base64 = String(value).replace(/-/g, '+').replace(/_/g, '/')
    const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='))
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return bytes
}

self.addEventListener('notificationclick', event => {
    event.notification.close()
    const { contactId } = event.notification.data || {}
    const target = new URL('chat.html', self.registration.scope.replace(/push\/[^/]+\/$/, ''))
    if (PEER_KEY_RE.test(contactId || '')) target.searchParams.set('to', contactId)
    event.waitUntil((async () => {
        const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
        const existing = windows.find(client => client.url.startsWith(target.origin + target.pathname))
        if (existing) {
            await existing.focus()
            existing.postMessage({ type: 'push-open-contact', contactId: contactId || '' })
            return
        }
        await self.clients.openWindow(target.href)
    })())
})

export { SW_VERSION }
