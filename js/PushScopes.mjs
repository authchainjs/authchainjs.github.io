/**
 * @file PushScopes.mjs
 * @description Service Worker scope management for Web Push. One registration per contact, at /push/<contactId>/.
 *              Knows nothing about contacts or messages: it only registers, looks up, unsubscribes and removes scopes.
 * @license The MIT License (MIT) - [https://github.com/authchainjs/authchainjs.github.io/blob/master/LICENSE]
 * @copyright Copyright (c) 2026 Lauro Moraes - [https://github.com/subversivo58]
 * @version 0.1.0 [development stage]
 */

/** Service Worker script, at the site root so that scopes under /push/ are allowed without extra headers. */
const SW_SCRIPT_URL = new URL('../sw.mjs', import.meta.url)

/** Site root, used to build each scope path. */
const SITE_ROOT_URL = new URL('../', import.meta.url)

/** Peer key in the canonical x.y form (two base64url P-256 coordinates). */
const PEER_KEY_RE = /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/

/**
 * Check that the environment can use Service Workers and Push.
 * @return {boolean}
 */
export function isSupported() {
    return typeof navigator !== 'undefined' &&
        'serviceWorker' in navigator &&
        typeof window !== 'undefined' &&
        'PushManager' in window &&
        typeof Notification !== 'undefined'
}

/**
 * Validate a contact ID and return it trimmed.
 * @private
 * @param {string} contactId
 * @return {string}
 * @throws {TypeError} If the ID is not a valid peer key.
 */
function requireContactId(contactId) {
    const id = typeof contactId === 'string' ? contactId.trim() : ''
    if (!PEER_KEY_RE.test(id)) throw new TypeError('contactId must be a peer key in the form x.y.')
    return id
}

/**
 * Build the scope URL for a contact.
 * @param {string} contactId
 * @return {string} Absolute scope URL ending with a slash.
 */
export function scopeUrlFor(contactId) {
    const id = requireContactId(contactId)
    return new URL(`push/${id}/`, SITE_ROOT_URL).href
}

/**
 * Register the Service Worker for a contact's scope. Registering an existing scope returns the same registration.
 * @param {string} contactId
 * @return {Promise<ServiceWorkerRegistration>}
 * @throws {Error} If Service Workers are not supported.
 */
export async function registerScope(contactId) {
    if (!isSupported()) throw new Error('Service Workers or Push are not supported in this browser.')
    const scope = scopeUrlFor(contactId)
    return navigator.serviceWorker.register(SW_SCRIPT_URL.href, {
        type: 'module',
        scope: new URL(scope).pathname,
        updateViaCache: 'none'
    })
}

/**
 * Return the registration for a contact's scope, or null when there is none.
 * @param {string} contactId
 * @return {Promise<ServiceWorkerRegistration|null>}
 */
export async function getScope(contactId) {
    if (!isSupported()) return null
    const registration = await navigator.serviceWorker.getRegistration(scopeUrlFor(contactId))
    return registration && registration.scope === scopeUrlFor(contactId) ? registration : null
}

/**
 * Return the current PushSubscription of a contact's scope, or null.
 * @param {string} contactId
 * @return {Promise<PushSubscription|null>}
 */
export async function getSubscription(contactId) {
    const registration = await getScope(contactId)
    return registration ? registration.pushManager.getSubscription() : null
}

/**
 * Subscribe a contact's scope to push, using that contact's VAPID public key.
 * @param {string} contactId
 * @param {string} vapidPublicKey - Base64url, 65 bytes, uncompressed P-256 point.
 * @return {Promise<PushSubscription>}
 * @throws {Error} If the scope is not registered or the subscription fails.
 */
export async function subscribeScope(contactId, vapidPublicKey) {
    const registration = await getScope(contactId)
    if (!registration) throw new Error('No Service Worker scope for this contact. Call registerScope first.')
    return registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: base64UrlToUint8Array(vapidPublicKey)
    })
}

/**
 * Cancel the PushSubscription of a contact's scope. The scope stays registered.
 * @param {string} contactId
 * @return {Promise<boolean>} True when a subscription was cancelled.
 */
export async function cancelSubscription(contactId) {
    const subscription = await getSubscription(contactId)
    if (!subscription) return false
    return subscription.unsubscribe()
}

/**
 * Cancel the subscription and unregister the scope of a contact.
 * @param {string} contactId
 * @return {Promise<boolean>} True when the scope was unregistered.
 */
export async function removeScope(contactId) {
    await cancelSubscription(contactId)
    const registration = await getScope(contactId)
    if (!registration) return false
    return registration.unregister()
}

/**
 * List the contact IDs that currently have a scope registered.
 * @return {Promise<string[]>}
 */
export async function listScopes() {
    if (!isSupported()) return []
    const registrations = await navigator.serviceWorker.getRegistrations()
    const prefix = new URL('push/', SITE_ROOT_URL).pathname
    return registrations
        .map(registration => new URL(registration.scope).pathname)
        .filter(path => path.startsWith(prefix))
        .map(path => path.slice(prefix.length).replace(/\/$/, ''))
        .filter(id => PEER_KEY_RE.test(id))
}

/**
 * Convert a base64url string to bytes.
 * @private
 * @param {string} value
 * @return {Uint8Array}
 */
function base64UrlToUint8Array(value) {
    const base64 = String(value).replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=')
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return bytes
}

const PushScopes = {
    isSupported,
    scopeUrlFor,
    registerScope,
    getScope,
    getSubscription,
    subscribeScope,
    cancelSubscription,
    removeScope,
    listScopes
}

export default PushScopes
