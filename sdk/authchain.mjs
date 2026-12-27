/**
 * @file sdk/authchain.mjs
 * @description Browser SDK for identity cryptography, node authentication, signaling, WebRTC transport, and host-site integration.
 * @license The MIT License (MIT) - [https://github.com/authchainjs/authchainjs.github.io/blob/master/LICENSE]
 * @copyright Copyright (c) 2026 Lauro Moraes - [https://github.com/subversivo58]
 */
/** Portal wallet store used to read cached TURN credentials. Host sites leave it unset. */
let turnCredentialStore = null

/**
 * Register the portal wallet store that caches TURN credentials.
 * Only the AuthChainJS portal pages call this. Host sites never do, so they use the in-memory cache.
 * @param {object|null} store - Object exposing loadTurnCredentials(identityId), or null to unregister.
 */
export function setTurnCredentialStore(store) {
    turnCredentialStore = store || null
}

const exported = (function () {
    /**
     * Return the Web Crypto implementation required by the SDK.
     */
    function getCrypto() {
        if (typeof globalThis !== 'undefined' && globalThis.crypto && globalThis.crypto.subtle) {
            return globalThis.crypto
        }
        throw new Error('WebCrypto API (crypto.subtle) is not available in this context')
    }

    /**
     * Encode binary data as an unpadded Base64URL string.
     */
    function arrayBufferToBase64Url(buffer) {
        const bytes = new Uint8Array(buffer)
        let binary = ''
        const chunk = 0x8000
        for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
        }
        return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    }

    /**
     * Decode a Base64URL string into bytes.
     */
    function base64UrlToUint8Array(str) {
        const normalized = String(str).replace(/-/g, '+').replace(/_/g, '/')
        const padLen = (4 - (normalized.length % 4)) % 4
        const binary = atob(normalized + '='.repeat(padLen))
        const out = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i++) {
            out[i] = binary.charCodeAt(i)
        }
        return out
    }

    /**
     * Convert binary data into a lowercase hexadecimal string.
     */
    function bufferToHex(buffer) {
        const bytes = new Uint8Array(buffer)
        let hex = ''
        for (let i = 0; i < bytes.length; i++) {
            hex += bytes[i].toString(16).padStart(2, '0')
        }
        return hex
    }

    /** Minimum passphrase length, in characters. */
    const PASSPHRASE_MIN_LENGTH = 6
    /** Maximum passphrase length, in characters. */
    const PASSPHRASE_MAX_LENGTH = 256
    /** Minimum PBKDF2-SHA256 iteration count accepted for generation and unlocking. */
    const PBKDF2_MIN_ITERATIONS = 300000
    /** Version of the encrypted private-key record format written by this SDK. */
    const ENCRYPTED_KEY_VERSION = 1

    /**
     * Throw unless the passphrase is a string of 6 to 256 characters.
     * Passphrases have no composition rules and may contain spaces.
     * @param {*} passphrase - Value to validate.
     * @throws {Error} If the value is not a string within the allowed length.
     */
    function assertValidPassphrase(passphrase) {
        const length = typeof passphrase === 'string' ? Array.from(passphrase).length : 0
        if (length < PASSPHRASE_MIN_LENGTH || length > PASSPHRASE_MAX_LENGTH) {
            throw new Error(`The passphrase must contain ${PASSPHRASE_MIN_LENGTH} to ${PASSPHRASE_MAX_LENGTH} characters.`)
        }
    }

    /**
     * Throw unless the encrypted private-key record has a supported version and a valid iteration count.
     * @param {object} encryptedPrivateKey - Encrypted private-key record.
     * @throws {Error} If the record is missing, has an unsupported version, or uses too few iterations.
     */
    function assertSupportedRecord(encryptedPrivateKey) {
        if (!encryptedPrivateKey || encryptedPrivateKey.version !== ENCRYPTED_KEY_VERSION) {
            throw new Error('Unsupported encrypted private-key record version.')
        }
        const iterations = encryptedPrivateKey.iterations
        if (!Number.isInteger(iterations) || iterations < PBKDF2_MIN_ITERATIONS) {
            throw new Error(`The PBKDF2 iteration count must be at least ${PBKDF2_MIN_ITERATIONS}.`)
        }
    }

    /** Keys already adopted per root, so repeated renders do not add duplicate sheets. */
    const adoptedStyleKeys = new WeakMap()

    /**
     * Apply CSS to a document or shadow root with a Constructable Stylesheet, without inserting a <style> element.
     * @param {Document|ShadowRoot|Element} root - Target root that receives the stylesheet.
     * @param {string} key - Unique key for this stylesheet within the root.
     * @param {string} cssText - CSS rules to adopt.
     */
    function adoptStyles(root, key, cssText) {
        let keys = adoptedStyleKeys.get(root)
        if (!keys) {
            keys = new Set()
            adoptedStyleKeys.set(root, keys)
        }
        let sheet
        if (typeof keys === 'object') {
            sheet = new CSSStyleSheet()
            sheet.replaceSync(cssText)
            root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet]
            keys.add(key)
        }
        return sheet
    }

    /** Dynamic Constructable Stylesheets keyed per (root, key) for runtime positioning without inline styles or <style> tags. */
    const dynamicAdoptedSheets = new WeakMap()

    /**
     * Update or attach a reusable Constructable Stylesheet on a document or shadow root.
     * @param {Document|ShadowRoot} root - Target root.
     * @param {string} key - Unique key for this stylesheet.
     * @param {string} cssText - CSS rules to replace into the sheet.
     */
    function updateAdoptedStyles(root, key, cssText) {
        if (!root || !('adoptedStyleSheets' in root) || typeof CSSStyleSheet === 'undefined') return
        let map = dynamicAdoptedSheets.get(root)
        if (!map) {
            map = new Map()
            dynamicAdoptedSheets.set(root, map)
        }
        let sheet = map.get(key)
        if (!sheet) {
            sheet = new CSSStyleSheet()
            root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet]
            map.set(key, sheet)
        }
        sheet.replaceSync(cssText)
    }

    const CANONICAL_COORD_RE = /^[A-Za-z0-9_-]{43}$/

    /**
     * Extract and validate canonical P-256 base64url coordinates (x, y) from an identity input.
     * Accepts explicit { x, y } or a canonical `x.y` id string.
     * @param {object} [input={}] - Identity descriptor.
     * @returns {{ id: string, x: string, y: string }|null} Canonical coordinates or null when invalid.
     */
    function extractCanonicalCoords(input = {}) {
        if (!input || typeof input !== 'object') return null
        let x = typeof input.x === 'string' ? input.x.trim() : ''
        let y = typeof input.y === 'string' ? input.y.trim() : ''
        const id = typeof input.id === 'string' ? input.id.trim() : ''
        if ((!x || !y) && id.includes('.')) {
            const parts = id.split('.')
            if (parts.length === 2) {
                if (!x) x = parts[0]
                if (!y) y = parts[1]
            }
        }
        if (!CANONICAL_COORD_RE.test(x) || !CANONICAL_COORD_RE.test(y)) {
            return null
        }
        return { id: `${x}.${y}`, x, y }
    }

    /**
     * Derive an AES-256-GCM key from a passphrase using PBKDF2 and SHA-256.
     */
    async function deriveProtectionKey(passphrase, saltBytes, iterations = PBKDF2_MIN_ITERATIONS) {
        const crypto = getCrypto()
        const baseKey = await crypto.subtle.importKey(
            'raw',
            new TextEncoder().encode(passphrase),
            { name: 'PBKDF2' },
            false,
            ['deriveKey']
        )
        return crypto.subtle.deriveKey(
            {
                name: 'PBKDF2',
                salt: saltBytes,
                iterations,
                hash: 'SHA-256'
            },
            baseKey,
            { name: 'AES-GCM', length: 256 },
            false,
            ['encrypt', 'decrypt']
        )
    }

    /**
     * Validate and return an HTTP(S) URL without embedded credentials, or an empty string.
     * @param {*} rawUrl - Candidate URL string.
     * @param {number} [maxLen=512] - Maximum accepted URL length.
     * @returns {string} Safe normalized URL or empty string.
     */
    function sanitizeSafeHttpUrl(rawUrl, maxLen = 512) {
        if (typeof rawUrl !== 'string') return ''
        const trimmed = rawUrl.trim()
        if (!trimmed || trimmed.length > maxLen) return ''
        try {
            const parsed = new URL(trimmed)
            if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return ''
            if (parsed.username || parsed.password) return ''
            return parsed.href
        } catch (_) {
            return ''
        }
    }

    /**
     * Validate an avatar URL (HTTP(S) or base64 raster data URI).
     * @param {*} rawUrl - Candidate avatar URL.
     * @returns {string} Safe avatar URL or empty string.
     */
    function sanitizeSafeAvatarUrl(rawUrl) {
        if (typeof rawUrl !== 'string') return ''
        const trimmed = rawUrl.trim()
        if (!trimmed || trimmed.length > 2_000_000) return ''
        if (/^data:image\/(?:png|jpeg|jpg|webp|gif|avif|bmp);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
            return trimmed
        }
        return sanitizeSafeHttpUrl(trimmed, 1024)
    }

    const verifyKeyCache = new Map()
    const ecdhAesKeyCache = new WeakMap()
    const BINARY_MAGIC_0 = 0x41 // 'A'
    const BINARY_MAGIC_1 = 0x43 // 'C'
    const BINARY_MAGIC_2 = 0x42 // 'B'
    const BINARY_MAGIC_3 = 0x4B // 'K'
    const TURN_EXPIRY_BUFFER_MS = 60 * 1000

    /**
 * Build the cache key used to look up a verified peer public key.
 * @param {*} publicKeyXY - publicKeyXY value.
 */
function getVerifyCacheKey(publicKeyXY) {
        return `${publicKeyXY.x}:${publicKeyXY.y}`
    }

    /**
 * Retrieve a previously imported verification key from the in-memory verification cache.
 * @param {*} publicKeyXY - publicKeyXY value.
 */
async function getCachedVerifyKey(publicKeyXY) {
        const key = getVerifyCacheKey(publicKeyXY)
        let promise = verifyKeyCache.get(key)
        if (!promise) {
            const crypto = getCrypto()
            promise = crypto.subtle.importKey(
                'jwk',
                { kty: 'EC', crv: 'P-256', key_ops: ['verify'], x: publicKeyXY.x, y: publicKeyXY.y },
                { name: 'ECDSA', namedCurve: 'P-256' },
                false,
                ['verify']
            ).catch((err) => {
                verifyKeyCache.delete(key)
                throw err
            })
            if (verifyKeyCache.size >= 200) {
                const firstKey = verifyKeyCache.keys().next().value
                verifyKeyCache.delete(firstKey)
            }
            verifyKeyCache.set(key, promise)
        }
        return promise
    }

    /**
 * Concatenate two Uint8Array values into a new byte array.
 * @param {*} a - a value.
 * @param {*} b - b value.
 */
function concatUint8Arrays(a, b) {
        const out = new Uint8Array(a.byteLength + b.byteLength)
        out.set(a, 0)
        out.set(b, a.byteLength)
        return out
    }

    /**
 * Wait until a data channel's buffered amount is low enough for another send operation.
 * @param {*} channel - channel value.
 * @param {*} maxBuffered - maxBuffered value.
 */
function waitForBufferedAmountLow(channel, maxBuffered = 512 * 1024) {
        if (channel.bufferedAmount <= maxBuffered) {
            return Promise.resolve()
        }
        return new Promise((resolve, reject) => {
            if (channel.readyState !== 'open') {
                reject(new Error('DataChannel closed during transfer.'))
                return
            }
            let settled = false
            /**
 * Resolve the pending buffered-amount wait and remove its event listeners.

 */
const done = () => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                channel.removeEventListener('bufferedamountlow', onLow)
                channel.removeEventListener('close', onClose)
                resolve()
            }
            /**
 * Handle the data channel's buffered-amount-low event.

 */
const onLow = () => {
                if (channel.bufferedAmount <= maxBuffered) done()
            }
            /**
 * Reject the pending buffered-amount wait when the data channel closes.

 */
const onClose = () => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                channel.removeEventListener('bufferedamountlow', onLow)
                channel.removeEventListener('close', onClose)
                reject(new Error('DataChannel closed during transfer.'))
            }
            const timer = setTimeout(() => {
                if (channel.readyState !== 'open') onClose()
                else done()
            }, 40)
            channel.addEventListener('bufferedamountlow', onLow)
            channel.addEventListener('close', onClose)
        })
    }

    /**
     * Low-level client for AuthChainJS cryptography, node HTTP APIs, and signaling/WebRTC transport.
     *
     * @class
     * @param {object} [options] - Client configuration and lifecycle callbacks.
     * @param {string} [options.serverUrl] - AuthChainJS node base URL.
     * @param {string} [options.wsUrl] - Signaling WebSocket URL; derived from serverUrl when omitted.
     * @param {RTCIceServer[]} [options.iceServers] - ICE servers used by peer connections.
     */
    class AuthChainClient {
        /**
     * Create a client configured for the AuthChainJS signaling and blockchain services.
     */
    constructor(options = {}) {
            const httpBase = (options.serverUrl || (typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000')).replace(/\/+$/, '')
            const defaultWs = httpBase.replace(/^http/i, 'ws') + '/signaling'

            this.serverUrl = httpBase
            this.wsUrl = options.wsUrl || defaultWs
            this.signingKey = options.signingKey || null
            this.pendingNegotiations = new Map()
            this.seenPeerNegotiations = new Set()
            this.baseIceServers = options.iceServers || [
                { urls: 'stun:stun.l.google.com:19302' },
                { urls: 'stun:stun1.l.google.com:19302' },
                { urls: 'stun:stun.cloudflare.com:3478' }
            ]
            this.iceServers = this.baseIceServers
            this.turnCredentialsUrl = options.turnCredentialsUrl || 'https://worker-turn.dib.workers.dev/credentials'
            this.turnCredentialsPromise = null
            this.turnCredentialsExpiresAt = 0
            this._turnCredentialsIdentityId = ''
            this._memoryTurnCredentials = new Map()

            this.ws = null
            this.identity = null
            this.token = null
            this.socketId = null
            this.broadcasterId = null
            this.pool = null
            this.backbones = []

            this.peers = new Map()
            this.dataChannels = new Map()
            this.pendingCandidates = new Map()
            this.peerConnectTimers = new Map()
            this.iceDisconnectTimers = new Map()
            this.peerCreationLocks = new Map()
            this.remoteRooms = new Map()
            this.incomingChunks = new Map()
            this._manualDisconnect = false

            this.onRoomDiscovered = options.onRoomDiscovered || (() => {})
            this.onPeerLeft = options.onPeerLeft || (() => {})
            this.onDataChannelOpen = options.onDataChannelOpen || (() => {})
            this.onDataChannelClose = options.onDataChannelClose || (() => {})
            this.onPeerConnectionState = options.onPeerConnectionState || (() => {})
            this.onDataMessage = options.onDataMessage || (() => {})
            this.onCallRequest = options.onCallRequest || (() => {})
            this.onCallAccept = options.onCallAccept || (() => {})
            this.onCallReject = options.onCallReject || (() => {})
            this.onPresenceUpdate = options.onPresenceUpdate || (() => {})
            this.onPresenceSnapshot = options.onPresenceSnapshot || (() => {})
            this.onDisconnect = options.onDisconnect || (() => {})
            this.onError = options.onError || ((err) => console.error('[AuthChainClient]', err))
        }

        /**
     * Return whether the signaling WebSocket is currently open.
     */
    isConnected() {
            return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN)
        }

        /**
     * Calculate the SHA-256 digest of text or binary input and return hexadecimal output.
          * @param {string|Uint8Array|ArrayBuffer} input - Value to hash.
     * @returns {Promise<string>} Lowercase hexadecimal SHA-256 digest.
*/
    static async sha256Hex(input) {
            const crypto = getCrypto()
            const bytes = input instanceof Uint8Array
                ? input
                : (input instanceof ArrayBuffer ? new Uint8Array(input) : new TextEncoder().encode(String(input)))
            const digest = await crypto.subtle.digest('SHA-256', bytes)
            return bufferToHex(digest)
        }

        /**
         * Generate an ECDSA P-256 identity key pair and encrypt its private JWK with a passphrase.
         * A passphrase is always required; the returned encrypted record is the only form intended for persistence.
         * @param {object} options - Key generation settings.
         * @param {string} options.passphrase - Passphrase of 6 to 256 characters.
         * @param {number} [options.iterations=300000] - PBKDF2 iteration count; must be at least 300000.
         * @returns {Promise<object>} Key pair, JWK values, public coordinates, and the versioned encrypted private-key record.
         * @throws {Error} If the passphrase or the iteration count is invalid.
         */
        static async generateKeyPair({ passphrase, iterations = PBKDF2_MIN_ITERATIONS } = {}) {
            assertValidPassphrase(passphrase)
            if (!Number.isInteger(iterations) || iterations < PBKDF2_MIN_ITERATIONS) {
                throw new Error(`The PBKDF2 iteration count must be at least ${PBKDF2_MIN_ITERATIONS}.`)
            }
            const crypto = getCrypto()
            const keyPair = await crypto.subtle.generateKey(
                { name: 'ECDSA', namedCurve: 'P-256' },
                true,
                ['sign', 'verify']
            )
            const publicKeyJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey)
            const privateKeyJwk = await crypto.subtle.exportKey('jwk', keyPair.privateKey)

            const salt = crypto.getRandomValues(new Uint8Array(16))
            const iv = crypto.getRandomValues(new Uint8Array(12))
            const aesKey = await deriveProtectionKey(passphrase, salt, iterations)
            const plaintext = new TextEncoder().encode(JSON.stringify(privateKeyJwk))
            const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, plaintext)

            const encryptedPrivateKey = {
                version: ENCRYPTED_KEY_VERSION,
                kdf: 'PBKDF2',
                hash: 'SHA-256',
                iterations,
                salt: arrayBufferToBase64Url(salt),
                iv: arrayBufferToBase64Url(iv),
                ciphertext: arrayBufferToBase64Url(ciphertext)
            }

            return {
                keyPair,
                publicKeyJwk,
                privateKeyJwk,
                encryptedPrivateKey,
                x: publicKeyJwk.x,
                y: publicKeyJwk.y
            }
        }

        /**
         * Decrypt an encrypted private-key record and import its ECDSA signing key.
         * @param {object} encryptedPrivateKey - Versioned PBKDF2/AES-GCM encrypted private-key record.
         * @param {string} passphrase - Wallet passphrase of 6 to 256 characters.
         * @returns {Promise<object>} Imported signing key, private JWK, and public coordinates.
         * @throws {Error} If the passphrase is invalid, the record version or iteration count is unsupported, or decryption fails.
         */
        static async unlockKeyBundle(encryptedPrivateKey, passphrase) {
            assertValidPassphrase(passphrase)
            assertSupportedRecord(encryptedPrivateKey)
            const crypto = getCrypto()
            const salt = base64UrlToUint8Array(encryptedPrivateKey.salt)
            const iv = base64UrlToUint8Array(encryptedPrivateKey.iv)
            const ciphertext = base64UrlToUint8Array(encryptedPrivateKey.ciphertext)

            const aesKey = await deriveProtectionKey(passphrase, salt, encryptedPrivateKey.iterations)
            const decrypted = await crypto.subtle.decrypt(
                { name: 'AES-GCM', iv },
                aesKey,
                ciphertext
            )
            const privateKeyJwk = JSON.parse(new TextDecoder().decode(decrypted))
            const signingKey = await crypto.subtle.importKey(
                'jwk',
                privateKeyJwk,
                { name: 'ECDSA', namedCurve: 'P-256' },
                true,
                ['sign']
            )
            return {
                signingKey,
                privateKeyJwk,
                x: privateKeyJwk.x,
                y: privateKeyJwk.y
            }
        }

        /**
         * Unlock an encrypted private key and return only the CryptoKey used for signing.
         * @param {object} encryptedPrivateKey - Versioned encrypted private-key record.
         * @param {string} passphrase - Wallet passphrase of 6 to 256 characters.
         * @returns {Promise<CryptoKey>} Imported ECDSA signing key.
         * @throws {Error} If unlocking fails for any reason described in unlockKeyBundle.
         */
        static async unlockPrivateKey(encryptedPrivateKey, passphrase) {
            const bundle = await AuthChainClient.unlockKeyBundle(encryptedPrivateKey, passphrase)
            return bundle.signingKey
        }

        /**
         * Re-encrypt the same private identity key with a new wallet passphrase.
         * The identity key pair remains unchanged; the PBKDF2 salt and AES-GCM IV are renewed and the record version is kept.
         * @param {object} encryptedPrivateKey - Versioned encrypted private-key record.
         * @param {string} currentPassphrase - Current wallet passphrase, which must unlock the record.
         * @param {string} newPassphrase - New passphrase of 6 to 256 characters.
         * @returns {Promise<object>} New versioned encrypted private-key record.
         * @throws {Error} If the new passphrase is invalid or the current passphrase cannot unlock the record.
         */
        static async reencryptPrivateKey(encryptedPrivateKey, currentPassphrase, newPassphrase) {
            assertValidPassphrase(newPassphrase)
            const bundle = await AuthChainClient.unlockKeyBundle(encryptedPrivateKey, currentPassphrase)
            const crypto = getCrypto()
            const iterations = encryptedPrivateKey.iterations
            const salt = crypto.getRandomValues(new Uint8Array(16))
            const iv = crypto.getRandomValues(new Uint8Array(12))
            const aesKey = await deriveProtectionKey(newPassphrase, salt, iterations)
            const plaintext = new TextEncoder().encode(JSON.stringify(bundle.privateKeyJwk))
            const ciphertext = await crypto.subtle.encrypt(
                { name: 'AES-GCM', iv },
                aesKey,
                plaintext
            )
            return {
                version: ENCRYPTED_KEY_VERSION,
                kdf: 'PBKDF2',
                hash: 'SHA-256',
                iterations,
                salt: arrayBufferToBase64Url(salt),
                iv: arrayBufferToBase64Url(iv),
                ciphertext: arrayBufferToBase64Url(ciphertext)
            }
        }

        /**
     * Import public and private ECDSA P-256 keys from JWK values.
          * @param {object} keys - JWK key material.
     * @param {JsonWebKey} [keys.publicKeyJwk] - Public P-256 key.
     * @param {JsonWebKey} [keys.privateKeyJwk] - Private P-256 key.
     * @returns {Promise<{publicKey: CryptoKey|null, privateKey: CryptoKey|null}>} Imported keys.
*/
    static async importKeyPair({ publicKeyJwk, privateKeyJwk }) {
            const crypto = getCrypto()
            const publicKey = publicKeyJwk
                ? await crypto.subtle.importKey('jwk', publicKeyJwk, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify'])
                : null
            const privateKey = privateKeyJwk
                ? await crypto.subtle.importKey('jwk', privateKeyJwk, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign'])
                : null
            return { publicKey, privateKey }
        }

        /**
     * Sign a challenge string with ECDSA P-256 and SHA-256.
          * @param {CryptoKey} privateKey - ECDSA P-256 private signing key.
     * @param {string} challengeText - Exact challenge text to sign.
     * @returns {Promise<string>} Base64URL-encoded ECDSA signature.
*/
    static async signChallenge(privateKey, challengeText) {
            const crypto = getCrypto()
            const encoded = new TextEncoder().encode(String(challengeText))
            const signature = await crypto.subtle.sign(
                { name: 'ECDSA', hash: { name: 'SHA-256' } },
                privateKey,
                encoded
            )
            return arrayBufferToBase64Url(signature)
        }

        /**
     * Serialize a payload when necessary and sign its exact text representation.
          * @param {CryptoKey} privateKey - ECDSA P-256 private signing key.
     * @param {*} payload - String or JSON-serializable payload.
     * @returns {Promise<string>} Base64URL-encoded signature over the serialized payload.
*/
    static async signPayload(privateKey, payload) {
            const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
            return AuthChainClient.signChallenge(privateKey, text)
        }

        /**
     * Verify a signed payload using a public P-256 key represented by its x and y coordinates.
          * @param {{x: string, y: string}} publicKeyXY - Public P-256 coordinates in Base64URL form.
     * @param {*} payload - String or JSON-serializable payload.
     * @param {string} signatureB64u - Base64URL-encoded signature.
     * @returns {Promise<boolean>} True only when the signature verifies.
*/
    static async verifyPayload(publicKeyXY, payload, signatureB64u) {
            if (!publicKeyXY || !publicKeyXY.x || !publicKeyXY.y || !signatureB64u) {
                return false
            }
            try {
                const crypto = getCrypto()
                const pubKey = await getCachedVerifyKey(publicKeyXY)
                const bytes = payload instanceof Uint8Array
                    ? payload
                    : (payload instanceof ArrayBuffer
                        ? new Uint8Array(payload)
                        : new TextEncoder().encode(typeof payload === 'string' ? payload : JSON.stringify(payload)))
                const sigBytes = base64UrlToUint8Array(signatureB64u)
                return crypto.subtle.verify(
                    { name: 'ECDSA', hash: { name: 'SHA-256' } },
                    pubKey,
                    sigBytes,
                    bytes
                )
            } catch (_) {
                return false
            }
        }

        /**
         * Derive a shared AES-256-GCM key using ECDH P-256 and the peer's public coordinates, caching per session key.
         */
        static async deriveSharedAesKey(myPrivateKeyJwk, peerPublicXY) {
            let peerMap = null
            const peerCacheKey = `${peerPublicXY.x}:${peerPublicXY.y}`
            if (myPrivateKeyJwk && typeof myPrivateKeyJwk === 'object') {
                peerMap = ecdhAesKeyCache.get(myPrivateKeyJwk)
                if (!peerMap) {
                    peerMap = new Map()
                    ecdhAesKeyCache.set(myPrivateKeyJwk, peerMap)
                } else {
                    const cached = peerMap.get(peerCacheKey)
                    if (cached) return cached
                }
            }

            /**
 * Derive and cache the shared peer encryption key using the current identity key material.

 */
const promise = (async () => {
                const crypto = getCrypto()
                const cleanPrivateJwk = {
                    kty: 'EC',
                    crv: 'P-256',
                    x: myPrivateKeyJwk.x,
                    y: myPrivateKeyJwk.y,
                    d: myPrivateKeyJwk.d
                }
                const cleanPeerJwk = {
                    kty: 'EC',
                    crv: 'P-256',
                    x: peerPublicXY.x,
                    y: peerPublicXY.y
                }
                const [myEcdhPriv, peerEcdhPub] = await Promise.all([
                    crypto.subtle.importKey(
                        'jwk',
                        cleanPrivateJwk,
                        { name: 'ECDH', namedCurve: 'P-256' },
                        false,
                        ['deriveKey']
                    ),
                    crypto.subtle.importKey(
                        'jwk',
                        cleanPeerJwk,
                        { name: 'ECDH', namedCurve: 'P-256' },
                        false,
                        []
                    )
                ])
                return crypto.subtle.deriveKey(
                    { name: 'ECDH', public: peerEcdhPub },
                    myEcdhPriv,
                    { name: 'AES-GCM', length: 256 },
                    false,
                    ['encrypt', 'decrypt']
                )
            })().catch((err) => {
                if (peerMap) peerMap.delete(peerCacheKey)
                throw err
            })

            if (peerMap) {
                if (peerMap.size >= 200) {
                    const firstKey = peerMap.keys().next().value
                    peerMap.delete(firstKey)
                }
                peerMap.set(peerCacheKey, promise)
            }
            return promise
        }

        /**
     * Encrypt a message for a peer with ECDH-derived AES-GCM and authenticate the envelope with ECDSA.
          * @param {object} options - Encryption inputs.
     * @param {JsonWebKey} options.myPrivateKeyJwk - Local private key material used for ECDH.
     * @param {CryptoKey} options.mySigningKey - Local ECDSA key used to authenticate the envelope.
     * @param {{x: string, y: string}} options.peerPublicKey - Recipient public P-256 coordinates.
     * @param {string|object|Uint8Array|ArrayBuffer} options.data - Plaintext to encrypt.
     * @returns {Promise<object>} Envelope containing algorithm, IV, ciphertext, and signature.
*/
    static async encryptE2EE({ myPrivateKeyJwk, mySigningKey, peerPublicKey, data }) {
            const crypto = getCrypto()
            const aesKey = await AuthChainClient.deriveSharedAesKey(myPrivateKeyJwk, peerPublicKey)
            const iv = crypto.getRandomValues(new Uint8Array(12))
            const plainBytes = data instanceof Uint8Array
                ? data
                : (data instanceof ArrayBuffer ? new Uint8Array(data) : new TextEncoder().encode(typeof data === 'string' ? data : JSON.stringify(data)))
            const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, plainBytes)
            const ivB64 = arrayBufferToBase64Url(iv)
            const cipherB64 = arrayBufferToBase64Url(cipherBuf)
            const signature = await AuthChainClient.signChallenge(mySigningKey, `${ivB64}.${cipherB64}`)
            return {
                alg: 'ECDH-P256-AES256GCM+ECDSA',
                iv: ivB64,
                ciphertext: cipherB64,
                signature
            }
        }

        /**
         * Encrypt raw binary bytes with ECDH-derived AES-256-GCM and ECDSA-sign the raw IV + ciphertext.
         */
        static async encryptE2EEBinary({ myPrivateKeyJwk, mySigningKey, peerPublicKey, data }) {
            const crypto = getCrypto()
            const aesKey = await AuthChainClient.deriveSharedAesKey(myPrivateKeyJwk, peerPublicKey)
            const ivBytes = crypto.getRandomValues(new Uint8Array(12))
            const plainBytes = data instanceof Uint8Array
                ? data
                : (data instanceof ArrayBuffer ? new Uint8Array(data) : new TextEncoder().encode(typeof data === 'string' ? data : JSON.stringify(data)))
            const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: ivBytes }, aesKey, plainBytes)
            const cipherBytes = new Uint8Array(cipherBuf)
            const signedPayload = concatUint8Arrays(ivBytes, cipherBytes)
            const sigBuf = await crypto.subtle.sign(
                { name: 'ECDSA', hash: { name: 'SHA-256' } },
                mySigningKey,
                signedPayload
            )
            return {
                alg: 'ECDH-P256-AES256GCM+ECDSA-BIN',
                iv: arrayBufferToBase64Url(ivBytes),
                cipherBytes,
                signature: arrayBufferToBase64Url(sigBuf)
            }
        }

        static async decryptE2EEBinary({ myPrivateKeyJwk, peerPublicKey, iv, cipherBytes, signature }) {
            if (!iv || !cipherBytes || !signature) {
                throw new Error('Incomplete binary E2EE envelope.')
            }
            const ivBytes = iv instanceof Uint8Array ? iv : base64UrlToUint8Array(iv)
            const rawCipher = cipherBytes instanceof Uint8Array ? cipherBytes : new Uint8Array(cipherBytes)
            const signedPayload = concatUint8Arrays(ivBytes, rawCipher)
            const authentic = await AuthChainClient.verifyPayload(peerPublicKey, signedPayload, signature)
            if (!authentic) {
                throw new Error('Invalid E2EE signature — sender could not be verified.')
            }
            const crypto = getCrypto()
            const aesKey = await AuthChainClient.deriveSharedAesKey(myPrivateKeyJwk, peerPublicKey)
            const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ivBytes }, aesKey, rawCipher)
            return new Uint8Array(plainBuf)
        }

        /**
         * Build canonical additional authenticated data for an E2EE binary transfer block.
         */
        static buildBinaryBlockAad({ index, total, msgId = '', kind = '', mimeType = '', fileName = '' }) {
            const coordinates = new Uint8Array(8)
            const view = new DataView(coordinates.buffer)
            view.setUint32(0, index, false)
            view.setUint32(4, total, false)
            if (typeof msgId === 'string' && msgId.length > 0) {
                const metaBytes = new TextEncoder().encode(JSON.stringify([
                    msgId,
                    typeof kind === 'string' ? kind : '',
                    typeof mimeType === 'string' ? mimeType : '',
                    typeof fileName === 'string' ? fileName : ''
                ]))
                return concatUint8Arrays(coordinates, metaBytes)
            }
            return coordinates
        }

        /**
         * Encrypt one independently authenticated binary block for large-file transfers.
         * Block coordinates and transfer metadata are authenticated by AES-GCM and the ECDSA signing key.
         */
        static async encryptE2EEBinaryBlock({ myPrivateKeyJwk, mySigningKey, peerPublicKey, data, index, total, msgId, kind, mimeType, fileName }) {
            if (!Number.isInteger(index) || index < 0 || !Number.isInteger(total) || total < 1 || index >= total) {
                throw new Error('Invalid binary block coordinates.')
            }
            const crypto = getCrypto()
            const aesKey = await AuthChainClient.deriveSharedAesKey(myPrivateKeyJwk, peerPublicKey)
            const ivBytes = crypto.getRandomValues(new Uint8Array(12))
            const plainBytes = data instanceof Uint8Array ? data : new Uint8Array(data)
            const aad = AuthChainClient.buildBinaryBlockAad({ index, total, msgId, kind, mimeType, fileName })
            const cipherBuf = await crypto.subtle.encrypt(
                { name: 'AES-GCM', iv: ivBytes, additionalData: aad },
                aesKey,
                plainBytes
            )
            const cipherBytes = new Uint8Array(cipherBuf)
            const signedPayload = concatUint8Arrays(aad, ivBytes, cipherBytes)
            const signature = await crypto.subtle.sign(
                { name: 'ECDSA', hash: { name: 'SHA-256' } },
                mySigningKey,
                signedPayload
            )
            return {
                alg: 'ECDH-P256-AES256GCM+ECDSA-BLOCK',
                index,
                total,
                iv: arrayBufferToBase64Url(ivBytes),
                cipherBytes,
                signature: arrayBufferToBase64Url(signature)
            }
        }

        /**
         * Verify and decrypt one independently authenticated large-file binary block.
         */
        static async decryptE2EEBinaryBlock({ myPrivateKeyJwk, peerPublicKey, index, total, iv, cipherBytes, signature, msgId, kind, mimeType, fileName }) {
            if (!Number.isInteger(index) || index < 0 || !Number.isInteger(total) || total < 1 || index >= total || !iv || !cipherBytes || !signature) {
                throw new Error('Incomplete or invalid binary block envelope.')
            }
            const ivBytes = iv instanceof Uint8Array ? iv : base64UrlToUint8Array(iv)
            const rawCipher = cipherBytes instanceof Uint8Array ? cipherBytes : new Uint8Array(cipherBytes)
            const aad = AuthChainClient.buildBinaryBlockAad({ index, total, msgId, kind, mimeType, fileName })
            const signedPayload = concatUint8Arrays(aad, ivBytes, rawCipher)
            const authentic = await AuthChainClient.verifyPayload(peerPublicKey, signedPayload, signature)
            if (!authentic) {
                throw new Error('Invalid E2EE block signature — sender could not be verified.')
            }
            const crypto = getCrypto()
            const aesKey = await AuthChainClient.deriveSharedAesKey(myPrivateKeyJwk, peerPublicKey)
            const plainBuf = await crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: ivBytes, additionalData: aad },
                aesKey,
                rawCipher
            )
            return new Uint8Array(plainBuf)
        }

        /**
     * Verify and decrypt an E2EE envelope, returning UTF-8 text or raw bytes.
          * @param {object} options - Decryption inputs.
     * @param {JsonWebKey} options.myPrivateKeyJwk - Local private key material used for ECDH.
     * @param {{x: string, y: string}} options.peerPublicKey - Sender public P-256 coordinates.
     * @param {object} options.envelope - Signed E2EE envelope.
     * @param {boolean} [options.asBytes=false] - Return a Uint8Array instead of decoded UTF-8 text.
     * @returns {Promise<string|Uint8Array>} Decrypted plaintext.
     * @throws {Error} If the envelope is incomplete, the signature is invalid, or decryption fails.
*/
    static async decryptE2EE({ myPrivateKeyJwk, peerPublicKey, envelope, asBytes = false }) {
            if (!envelope || !envelope.iv || !envelope.ciphertext || !envelope.signature) {
                throw new Error('Incomplete E2EE envelope.')
            }
            const authentic = await AuthChainClient.verifyPayload(
                peerPublicKey,
                `${envelope.iv}.${envelope.ciphertext}`,
                envelope.signature
            )
            if (!authentic) {
                throw new Error('Invalid E2EE signature — sender could not be verified.')
            }
            const crypto = getCrypto()
            const aesKey = await AuthChainClient.deriveSharedAesKey(myPrivateKeyJwk, peerPublicKey)
            const iv = base64UrlToUint8Array(envelope.iv)
            const cipherBytes = base64UrlToUint8Array(envelope.ciphertext)
            const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, cipherBytes)
            const plainBytes = new Uint8Array(plainBuf)
            return asBytes ? plainBytes : new TextDecoder().decode(plainBytes)
        }

        /**
     * Solve the registration proof-of-work challenge and sign the resulting proof payload.
          * @param {object} options - Registration challenge values.
     * @param {string} options.salt - Server-issued challenge salt.
     * @param {number} [options.difficulty=4] - Required leading-zero hexadecimal hash length.
     * @param {string} options.x - Public key x coordinate.
     * @param {string} options.y - Public key y coordinate.
     * @param {CryptoKey} options.privateKey - Private key used to sign the proof.
     * @returns {Promise<{nonce: number, hash: string, attempts: number, signature: string}>} Proof-of-work result and proof-of-possession signature.
*/
    static async solveRegistrationProof({ salt, difficulty = 4, x, y, privateKey }) {
            const crypto = getCrypto()
            const encoder = new TextEncoder()
            const requiredPrefix = '0'.repeat(Math.max(0, difficulty))
            let nonce = 0
            let hash = ''

            while (true) {
                const candidatePayload = `${salt}:${x}:${y}:${nonce}`
                const digest = await crypto.subtle.digest('SHA-256', encoder.encode(candidatePayload))
                hash = bufferToHex(digest)
                if (difficulty === 0 || hash.startsWith(requiredPrefix)) {
                    break
                }
                nonce += 1
            }

            const proofPayload = `${salt}:${x}:${y}:${nonce}`
            const signature = await AuthChainClient.signChallenge(privateKey, proofPayload)

            return {
                nonce,
                hash,
                attempts: nonce + 1,
                signature
            }
        }

        /**
     * Register the identity's public-key coordinates with the node after solving its challenge and proof of possession.
          * @param {object|string} arg1 - Preferred options object, or the x coordinate in the legacy positional form.
     * @param {string} [arg2] - y coordinate in the legacy positional form.
     * @param {CryptoKey} [arg3] - Private key in the legacy positional form.
     * @returns {Promise<object>} Node registration response augmented with proof-of-work metadata.
     * @throws {Error} If the node challenge or public-key registration request fails.
*/
    async registerPublicKey(arg1, arg2, arg3) {
            const opts = (arg1 && typeof arg1 === 'object')
                ? arg1
                : { x: arg1, y: arg2, privateKey: arg3 }

            const { x, y, privateKey, onChallenge } = opts
            if (!privateKey) {
                throw new Error('registerPublicKey requires privateKey to sign the proof of possession and solve the anti-spam proof of work.')
            }

            const challengeRes = await fetch(`${this.serverUrl}/api/keys/challenge`)
            const regChallenge = await challengeRes.json()
            if (!challengeRes.ok) {
                throw new Error(regChallenge.error || 'Failed to retrieve the registration challenge and salt.')
            }

            if (typeof onChallenge === 'function') {
                onChallenge(regChallenge)
            }

            const proof = await AuthChainClient.solveRegistrationProof({
                salt: regChallenge.salt,
                difficulty: regChallenge.difficulty,
                x,
                y,
                privateKey
            })

            const res = await fetch(`${this.serverUrl}/api/keys`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    x,
                    y,
                    challengeId: regChallenge.challengeId,
                    nonce: proof.nonce,
                    signature: proof.signature
                })
            })
            const data = await res.json()
            if (!res.ok) {
                throw new Error(data.error || 'Failed to register the public key on the blockchain.')
            }
            this.identity = { id: data.id, block: data.block, x: data.x, y: data.y }
            return {
                ...data,
                powAttempts: proof.attempts,
                powDifficulty: regChallenge.difficulty
            }
        }

        /**
         * Authenticate an identity against the node by signing and submitting its one-time challenge.
         * @param {object} identity - Identity metadata and private signing key.
         * @param {string} [identity.id] - Canonical `x.y` identity ID.
         * @param {string} identity.x - Public key x coordinate.
         * @param {string} identity.y - Public key y coordinate.
         * @param {CryptoKey} identity.privateKey - Private key used to sign the node challenge.
         * @returns {Promise<object>} Authenticated identity and node-issued session token.
         */
        async loginWithBlockchain({ id, x, y, privateKey }) {
            const coords = extractCanonicalCoords({ id, x, y })
            if (!coords) {
                throw new Error('Canonical P-256 public key coordinates (x, y) are required for authentication.')
            }
            const challengeRes = await fetch(`${this.serverUrl}/api/auth/challenge`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ x: coords.x, y: coords.y })
            })
            const challengeData = await challengeRes.json()
            if (!challengeRes.ok) {
                throw new Error(challengeData.error || 'Failed to retrieve the cryptographic challenge.')
            }

            const signature = await AuthChainClient.signChallenge(privateKey, challengeData.challenge)

            const verifyRes = await fetch(`${this.serverUrl}/api/auth/verify`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    challengeId: challengeData.challengeId,
                    signature
                })
            })
            const verifyData = await verifyRes.json()
            if (!verifyRes.ok || !verifyData.authenticated) {
                throw new Error(verifyData.error || 'Invalid signature.')
            }

            const verifiedX = verifyData.publicKey && verifyData.publicKey.x ? verifyData.publicKey.x : coords.x
            const verifiedY = verifyData.publicKey && verifyData.publicKey.y ? verifyData.publicKey.y : coords.y
            this.identity = {
                id: `${verifiedX}.${verifiedY}`,
                block: verifyData.block,
                x: verifiedX,
                y: verifiedY
            }
            this.token = verifyData.token
            return verifyData
        }

        /**
         * Detach tracked WebSocket event listeners without using property handlers.
         * @param {WebSocket|null} ws - Target WebSocket instance.
         */
        _detachWsListeners(ws) {
            if (!ws || !this._wsListeners) return
            const entry = this._wsListeners.get(ws)
            if (!entry) return
            ws.removeEventListener('open', entry.onOpen)
            ws.removeEventListener('message', entry.onMessage)
            ws.removeEventListener('error', entry.onError)
            ws.removeEventListener('close', entry.onClose)
            this._wsListeners.delete(ws)
        }

        /**
         * Open the signaling WebSocket and initialize the authenticated real-time session.
         */
        connect(authOptions = {}) {
            this._manualDisconnect = false
            if (!this._wsListeners) {
                this._wsListeners = new WeakMap()
            }
            if (this.ws) {
                const prev = this.ws
                this.ws = null
                this._detachWsListeners(prev)
                try { prev.close() } catch (_) {}
            }
            return new Promise((resolve, reject) => {
                const ws = new WebSocket(this.wsUrl)
                this.ws = ws
                let settled = false

                /**
                 * Handle a connection setup failure and reject the pending connection operation.
                 * @param {*} err - err value.
                 */
                const fail = (err) => {
                    if (!settled) {
                        settled = true
                        reject(err)
                    }
                    this.onError(err)
                }

                const onOpen = () => {
                    if (authOptions.privateKey) {
                        const coords = extractCanonicalCoords(authOptions)
                        if (!coords) {
                            this._detachWsListeners(ws)
                            try { ws.close() } catch (_) {}
                            fail(new Error('Canonical P-256 public key coordinates (x, y) are required for signaling authentication.'))
                            return
                        }
                        ws.send(JSON.stringify({
                            action: 'challenge',
                            x: coords.x,
                            y: coords.y
                        }))
                    } else {
                        ws.send(JSON.stringify({
                            setupconn: true,
                            targetpool: authOptions.targetpool || null
                        }))
                    }
                }

                const onMessage = async (event) => {
                    let msg
                    try {
                        msg = JSON.parse(event.data)
                    } catch (_) {
                        return
                    }

                    if (msg.action === 'challengeIssued') {
                        try {
                            const signature = await AuthChainClient.signChallenge(authOptions.privateKey, msg.challenge)
                            ws.send(JSON.stringify({
                                action: 'verify',
                                challengeId: msg.challengeId,
                                signature,
                                announcePresence: Boolean(authOptions.announcePresence)
                            }))
                        } catch (err) {
                            fail(err)
                        }
                        return
                    }

                    if (msg.action === 'challengeError') {
                        fail(new Error(msg.error || 'Identity not found.'))
                        return
                    }

                    if (msg.action === 'authError') {
                        if (this.ws === ws) this.ws = null
                        this._detachWsListeners(ws)
                        try { ws.close() } catch (_) {}
                        fail(new Error(msg.error || 'Signaling authentication failed.'))
                        return
                    }

                    if (msg.action === 'verifyResult') {
                        if (!msg.authenticated) {
                            fail(new Error(msg.error || 'Cryptographic verification failed.'))
                            return
                        }
                        const verifiedX = msg.publicKey && msg.publicKey.x ? msg.publicKey.x : authOptions.x
                        const verifiedY = msg.publicKey && msg.publicKey.y ? msg.publicKey.y : authOptions.y
                        const canonicalId = (verifiedX && verifiedY) ? `${verifiedX}.${verifiedY}` : msg.id
                        this.identity = {
                            id: canonicalId,
                            block: msg.block,
                            x: verifiedX,
                            y: verifiedY
                        }
                        this.token = msg.token
                        this.socketId = msg.socketId || this.socketId
                        this.broadcasterId = canonicalId
                        if (!settled) {
                            settled = true
                            resolve({ authenticated: true, id: canonicalId, block: msg.block, socketId: this.socketId, token: msg.token })
                        }
                        return
                    }

                    if (msg.action === 'presenceUpdate') {
                        this.onPresenceUpdate({ id: msg.id, online: Boolean(msg.online) })
                        return
                    }

                    if (msg.action === 'presenceSnapshot') {
                        this.onPresenceSnapshot(msg.presence || {})
                        return
                    }

                    if (msg.auth && msg.pool) {
                        this.pool = msg.pool
                        this.backbones = msg.list || []
                        this.socketId = msg.socketId || this.socketId
                        ws.send(JSON.stringify({ open: true, auth: msg.auth }))
                        if (!settled) {
                            settled = true
                            resolve({ authenticated: true, pool: msg.pool, backbones: this.backbones, socketId: this.socketId })
                        }
                        return
                    }

                    if (msg.callRequest && msg.from) {
                        this.onCallRequest({ from: msg.from, ...msg.callRequest })
                        return
                    }

                    if (msg.callAccept && msg.from) {
                        this.onCallAccept({ from: msg.from, ...msg.callAccept })
                        return
                    }

                    if (msg.callReject && msg.from) {
                        this.onCallReject({ from: msg.from, ...msg.callReject })
                        return
                    }

                    if (msg.createOffer && msg.broadcaster) {
                        this.remoteRooms.set(msg.broadcaster, msg)
                        this.onRoomDiscovered(msg)
                        return
                    }

                    if (msg.userLeft) {
                        this.remoteRooms.delete(msg.userLeft)
                        this._cleanupPeer(msg.userLeft)
                        this.onPeerLeft(msg.userLeft)
                        return
                    }

                    if (msg.sdpOffer && msg.sdpAuth && msg.from) {
                        try {
                            await this._handleIncomingOffer(msg.from, msg.sdpOffer, msg.sdpAuth)
                        } catch (error) {
                            this.onError(error)
                            this._cleanupPeer(msg.from)
                        }
                        return
                    }

                    if (msg.answerSdp && msg.sdpAuth && msg.from) {
                        const remoteId = this._normalizePeerId(msg.from)
                        const pc = this.peers.get(remoteId)
                        const pending = this.pendingNegotiations.get(remoteId)
                        if (pc && pending && pc.signalingState === 'have-local-offer') {
                            try {
                                const expectedContext = {
                                    nonce: pending.nonce,
                                    offerHash: await this.hashPeerDescription(pending.signedOffer)
                                }
                                const verifiedDescription = await this.verifyPeerDescription(remoteId, 'data-answer', msg.sdpAuth, expectedContext)
                                if (verifiedDescription.type !== msg.answerSdp.type || verifiedDescription.sdp !== msg.answerSdp.sdp) {
                                    throw new Error('The signaling SDP differs from the signed answer.')
                                }
                                await pc.setRemoteDescription(new RTCSessionDescription(verifiedDescription))
                                this.pendingNegotiations.delete(remoteId)
                                await this._drainPendingCandidates(remoteId, pc)
                            } catch (error) {
                                this.onError(error)
                                this._cleanupPeer(remoteId)
                            }
                        }
                        return
                    }

                    if (msg.candidate && msg.from) {
                        await this._queueOrAddCandidate(msg.from, msg.candidate)
                    }
                }

                const onError = () => fail(new Error('WebSocket connection error.'))
                const onClose = (event) => {
                    if (!settled) {
                        fail(new Error('WebSocket closed before authentication completed.'))
                        return
                    }
                    if (this.ws === ws) {
                        this.ws = null
                        if (!this._manualDisconnect) {
                            this.onDisconnect(event)
                        }
                    }
                }

                this._wsListeners.set(ws, { onOpen, onMessage, onError, onClose })
                ws.addEventListener('open', onOpen)
                ws.addEventListener('message', onMessage)
                ws.addEventListener('error', onError)
                ws.addEventListener('close', onClose)
            })
        }

        /**
     * Publish the client's presence visibility state to the signaling server.
          * @param {boolean} announce - True to announce presence; false to hide it.
*/
    setPresence(announce) {
            if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
                return
            }
            this.ws.send(JSON.stringify({ action: 'setPresence', announce: Boolean(announce) }))
        }

        /**
     * Request presence information for a list of identity IDs.
          * @param {string[]} ids - Identity IDs whose presence should be queried.
*/
    checkPresence(ids) {
            if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
                return
            }
            this.ws.send(JSON.stringify({ action: 'checkPresence', ids: Array.isArray(ids) ? ids : [] }))
        }

        /**
     * Send a peer-to-peer call invitation through the signaling server.
          * @param {string} targetId - Target peer identity ID.
     * @param {object} [payload={}] - Optional call metadata.
*/
    sendCallRequest(targetId, payload = {}) {
            if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
                throw new Error('WebSocket is not connected.')
            }
            this.ws.send(JSON.stringify({
                data: {
                    target: targetId,
                    from: this._getSelfSignalId(),
                    callRequest: { ...payload, at: Date.now() }
                }
            }))
        }

        /**
     * Accept an incoming call invitation from a peer.
          * @param {string} targetId - Peer identity ID whose call is accepted.
     * @param {object} [payload={}] - Optional acceptance metadata.
*/
    acceptCall(targetId, payload = {}) {
            if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
                throw new Error('WebSocket is not connected.')
            }
            this.ws.send(JSON.stringify({
                data: {
                    target: targetId,
                    from: this._getSelfSignalId(),
                    callAccept: { ...payload, at: Date.now() }
                }
            }))
        }

        /**
     * Reject an incoming call invitation and provide a reason.
          * @param {string} targetId - Peer identity ID whose call is rejected.
     * @param {string} [reason='rejected'] - Rejection reason sent through signaling.
*/
    rejectCall(targetId, reason = 'rejected') {
            if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
                return
            }
            this.ws.send(JSON.stringify({
                data: {
                    target: targetId,
                    from: this._getSelfSignalId(),
                    callReject: { reason, at: Date.now() }
                }
            }))
        }

        /**
     * Announce or join a signaling room using its token and optional broadcaster credentials.
     */
    announceRoom({ roomToken = 'default-room', broadcaster = null, credential = null } = {}) {
            if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
                throw new Error('WebSocket is not connected.')
            }
            const id = broadcaster || (this.identity && this.identity.id) || this.socketId
            this.broadcasterId = id
            this.ws.send(JSON.stringify({
                data: {
                    createOffer: true,
                    roomToken,
                    broadcaster: id,
                    credential: credential || this.identity || { id }
                }
            }))
            return id
        }

        /**
         * Build a signed, identity-bound WebRTC description.
         * The complete SDP, including DTLS fingerprints, is covered by ECDSA.
         */
        async signPeerDescription(targetId, scope, description, context = {}) {
            const from = String(this._getSelfSignalId() || '')
            const to = String(targetId || '')
            if (!this.signingKey || !from || !to || !description || typeof description.sdp !== 'string') {
                throw new Error('WebRTC identity signing is not configured.')
            }
            if (!/^a=fingerprint:/im.test(description.sdp)) {
                throw new Error('The WebRTC description has no DTLS fingerprint.')
            }
            const envelope = {
                version: 1,
                scope: String(scope),
                from,
                to,
                context,
                description: { type: description.type, sdp: description.sdp }
            }
            envelope.signature = await AuthChainClient.signPayload(this.signingKey, JSON.stringify([
                envelope.version, envelope.scope, envelope.from, envelope.to,
                envelope.context, envelope.description.type, envelope.description.sdp
            ]))
            return envelope
        }

        /**
         * Verify the remote identity signature and exact SDP/fingerprint binding.
         */
        async verifyPeerDescription(peerId, scope, envelope, expectedContext = null, cachedPeerPublicKey = null) {
            const from = String(peerId || '')
            const to = String(this._getSelfSignalId() || '')
            if (!envelope || envelope.version !== 1 || envelope.scope !== scope ||
                String(envelope.from || '') !== from ||
                String(envelope.to || '') !== to ||
                !envelope.description || typeof envelope.description.sdp !== 'string' ||
                (scope.endsWith('-offer') && envelope.description.type !== 'offer') ||
                (scope.endsWith('-answer') && envelope.description.type !== 'answer') ||
                !/^a=fingerprint:/im.test(envelope.description.sdp) ||
                !envelope.signature) {
                throw new Error('Invalid or incomplete signed WebRTC description.')
            }
            if (!envelope.context || typeof envelope.context !== 'object' ||
                !/^[0-9a-f]{64}$/.test(String(envelope.context.nonce || ''))) {
                throw new Error('The WebRTC negotiation nonce is invalid.')
            }
            if (scope.endsWith('-answer') && !/^[0-9a-f]{64}$/.test(String(envelope.context.offerHash || ''))) {
                throw new Error('The signed offer binding is invalid.')
            }
            if (expectedContext && JSON.stringify(envelope.context) !== JSON.stringify(expectedContext)) {
                throw new Error('The WebRTC negotiation context does not match.')
            }
            const replayKey = scope.endsWith('-offer')
                ? `${scope}:${from}:${envelope.context.nonce}`
                : null
            if (replayKey && this.seenPeerNegotiations.has(replayKey)) {
                throw new Error('The WebRTC offer nonce has already been used.')
            }
            let peerPublicKey = null
            if (cachedPeerPublicKey && typeof cachedPeerPublicKey.x === 'string' && typeof cachedPeerPublicKey.y === 'string') {
                peerPublicKey = { x: cachedPeerPublicKey.x, y: cachedPeerPublicKey.y }
            } else {
                const response = await fetch(`${this.serverUrl}/api/keys/${encodeURIComponent(from)}`)
                if (!response.ok) throw new Error('The peer public key could not be resolved from the blockchain.')
                const data = await response.json()
                if (!data || !data.publicKey || `${data.publicKey.x}.${data.publicKey.y}` !== from ||
                    typeof data.publicKey.x !== 'string' || typeof data.publicKey.y !== 'string') {
                    throw new Error('The blockchain returned an invalid peer identity.')
                }
                peerPublicKey = data.publicKey
            }
            const payload = JSON.stringify([
                envelope.version, envelope.scope, envelope.from, envelope.to,
                envelope.context, envelope.description.type, envelope.description.sdp
            ])
            if (!await AuthChainClient.verifyPayload(peerPublicKey, payload, envelope.signature)) {
                throw new Error('The WebRTC SDP signature is invalid.')
            }
            if (replayKey) {
                this.seenPeerNegotiations.add(replayKey)
                if (this.seenPeerNegotiations.size > 2048) {
                    this.seenPeerNegotiations.delete(this.seenPeerNegotiations.values().next().value)
                }
            }
            return envelope.description
        }

        /**
 * Calculate a stable cryptographic hash for an authenticated peer-description envelope.
 * @param {*} envelope - envelope value.
 */
async hashPeerDescription(envelope) {
            if (!envelope || !envelope.signature || !envelope.description) {
                throw new Error('Cannot hash an incomplete signed WebRTC description.')
            }
            const payload = JSON.stringify([
                envelope.version, envelope.scope, envelope.from, envelope.to,
                envelope.context, envelope.description.type, envelope.description.sdp,
                envelope.signature
            ])
            const digest = await getCrypto().subtle.digest('SHA-256', new TextEncoder().encode(payload))
            return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
        }

        /**
         * Normalize a peer identifier to a trimmed lowercase string for consistent map lookups.
         * @param {string} id - Raw peer identifier.
         * @returns {string} Normalized peer identifier.
         */
        _normalizePeerId(id) {
            return String(id || '').trim()
        }

        /**
         * Serialize asynchronous peer-connection creation and offer handling for a single peer ID.
         * @param {string} remoteId - Peer identifier to lock on.
         * @param {() => Promise<*>} task - Async negotiation callback.
         * @returns {Promise<*>} Result of the serialized callback.
         */
        async _withPeerLock(remoteId, task) {
            const peerId = this._normalizePeerId(remoteId)
            if (!peerId) {
                return task()
            }
            const previous = this.peerCreationLocks.get(peerId) || Promise.resolve()
            let releaseCurrent
            const current = new Promise((resolve) => {
                releaseCurrent = resolve
            })
            const queued = previous.then(() => current)
            this.peerCreationLocks.set(peerId, queued)
            try {
                await previous
                return await task()
            } finally {
                releaseCurrent()
                if (this.peerCreationLocks.get(peerId) === queued) {
                    this.peerCreationLocks.delete(peerId)
                }
            }
        }

        /**
         * Establish a WebRTC data-channel connection to a peer identity.
         */
    async connectToPeer(targetId, { channelLabel = 'authchain-data' } = {}) {
            const peerId = this._normalizePeerId(targetId)
            return this._withPeerLock(peerId, async () => {
                if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
                    throw new Error('WebSocket is not connected.')
                }
                const existingChannel = this.dataChannels.get(peerId)
                if (existingChannel && existingChannel.readyState === 'open') {
                    return existingChannel
                }
                const existingPc = this.peers.get(peerId)
                if (existingPc && (existingPc.connectionState === 'connecting' || existingPc.iceConnectionState === 'checking')) {
                    if (existingChannel && existingChannel.readyState === 'connecting') {
                        return existingChannel
                    }
                    if (!existingChannel
                        && existingPc.signalingState === 'stable'
                        && existingPc.localDescription
                        && existingPc.localDescription.type === 'answer') {
                        return null
                    }
                }
                if (existingPc
                    && existingPc.connectionState === 'new'
                    && !existingChannel
                    && existingPc.signalingState === 'stable'
                    && existingPc.localDescription
                    && existingPc.localDescription.type === 'answer') {
                    return null
                }
                if (existingPc
                    && existingPc.signalingState === 'have-local-offer'
                    && existingChannel
                    && existingChannel.readyState === 'connecting') {
                    return existingChannel
                }
                this.pendingCandidates.delete(peerId)
                const pc = await this._createPeerConnection(peerId)
                try {
                    const channel = pc.createDataChannel(channelLabel)
                    this._wireDataChannel(peerId, channel)

                    const offer = await pc.createOffer()
                    await pc.setLocalDescription(offer)
                    const nonceBytes = new Uint8Array(32)
                    getCrypto().getRandomValues(nonceBytes)
                    const nonce = Array.from(nonceBytes, byte => byte.toString(16).padStart(2, '0')).join('')
                    const signedOffer = await this.signPeerDescription(peerId, 'data-offer', pc.localDescription || offer, { nonce })
                    if (this.peers.get(peerId) !== pc || pc.signalingState === 'closed') {
                        throw new Error('Peer connection was closed during negotiation.')
                    }
                    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
                        throw new Error('Signaling connection closed before the signed offer could be sent.')
                    }
                    this.pendingNegotiations.set(peerId, { nonce, signedOffer })

                    this.ws.send(JSON.stringify({
                        data: {
                            target: peerId,
                            from: this._getSelfSignalId(),
                            sdpOffer: pc.localDescription || offer,
                            sdpAuth: signedOffer
                        }
                    }))
                    return channel
                } catch (error) {
                    if (this.peers.get(peerId) === pc) {
                        this._cleanupPeer(peerId)
                    }
                    throw error
                }
            })
        }

        /**
     * Return whether an open data channel exists for the specified peer.
     */
    isPeerOpen(targetId) {
            const channel = this.dataChannels.get(this._normalizePeerId(targetId))
            return Boolean(channel && channel.readyState === 'open')
        }

        /**
         * Apply a remote SDP description to an existing peer connection and flush queued ICE candidates.
         * This is used for in-band WebRTC renegotiation without replacing the existing DataChannel.
         */
        async setPeerRemoteDescription(targetId, description) {
            const peerId = this._normalizePeerId(targetId)
            const pc = this.peers.get(peerId)
            if (!pc) {
                throw new Error(`Peer connection for ${peerId} is not available.`)
            }
            await pc.setRemoteDescription(new RTCSessionDescription(description))
            await this._drainPendingCandidates(peerId, pc)
            return pc
        }

        /**
     * Close and remove the WebRTC connection associated with a peer.
     */
    disconnectPeer(targetId) {
            this._cleanupPeer(this._normalizePeerId(targetId))
        }

        /**
     * Send a payload through an established peer data channel.
          * @param {string} targetId - Connected peer identity ID.
     * @param {string|object|ArrayBuffer|Blob} payload - Data-channel payload.
*/
    sendData(targetId, payload) {
            const peerId = this._normalizePeerId(targetId)
            const channel = this.dataChannels.get(peerId)
            if (!channel || channel.readyState !== 'open') {
                throw new Error(`DataChannel for ${peerId} is not open.`)
            }
            const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload)
            if (serialized.length <= 24000) {
                channel.send(serialized)
                return
            }
            // Auto-chunk large JSON/text payloads (e.g. encrypted audio/video envelopes)
            const transferId = `tx_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
            const chunkSize = 20000
            const totalChunks = Math.ceil(serialized.length / chunkSize)
            for (let i = 0; i < totalChunks; i++) {
                const slice = serialized.slice(i * chunkSize, (i + 1) * chunkSize)
                channel.send(JSON.stringify({
                    __authchainChunk: true,
                    transferId,
                    index: i,
                    total: totalChunks,
                    data: slice
                }))
            }
        }

        /**
     * Transmit a large encrypted envelope in chunks and optionally report transfer progress.
          * @param {string} targetId - Connected peer identity ID.
     * @param {object} envelopeObj - Encrypted envelope to serialize and transfer.
     * @param {(progress: number) => void} [onProgress] - Optional transfer progress callback.
     * @returns {Promise<void>} Resolves when all chunks have been sent.
*/
    async sendChunkedEnvelope(targetId, envelopeObj, onProgress) {
            const peerId = this._normalizePeerId(targetId)
            const channel = this.dataChannels.get(peerId)
            if (!channel || channel.readyState !== 'open') {
                throw new Error(`DataChannel for ${peerId} is not open.`)
            }
            const serialized = JSON.stringify(envelopeObj)
            const chunkSize = 24000
            if (serialized.length <= chunkSize) {
                channel.send(serialized)
                if (onProgress) onProgress(1)
                return
            }
            const transferId = `tx_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
            const totalChunks = Math.ceil(serialized.length / chunkSize)
            for (let i = 0; i < totalChunks; i++) {
                await waitForBufferedAmountLow(channel)
                if (channel.readyState !== 'open') {
                    throw new Error(`DataChannel for ${targetId} closed during transfer.`)
                }
                const slice = serialized.slice(i * chunkSize, (i + 1) * chunkSize)
                channel.send(JSON.stringify({
                    __authchainChunk: true,
                    transferId,
                    index: i,
                    total: totalChunks,
                    data: slice
                }))
                if (onProgress) {
                    onProgress((i + 1) / totalChunks)
                }
            }
        }

        /**
         * Transmit a binary encrypted payload directly over the DataChannel without Base64 encoding.
         */
        async sendBinaryEnvelope(targetId, metaHeader, binaryPayload, onProgress) {
            const peerId = this._normalizePeerId(targetId)
            const channel = this.dataChannels.get(peerId)
            if (!channel || channel.readyState !== 'open') {
                throw new Error(`DataChannel for ${peerId} is not open.`)
            }
            const bytes = binaryPayload instanceof Uint8Array ? binaryPayload : new Uint8Array(binaryPayload)
            const metaBytes = new TextEncoder().encode(JSON.stringify(metaHeader || {}))
            const transferId = getCrypto().getRandomValues(new Uint8Array(8))
            const payloadChunkSize = 32768
            const firstCap = Math.max(4096, payloadChunkSize - metaBytes.byteLength)
            const remaining = Math.max(0, bytes.byteLength - firstCap)
            const totalChunks = 1 + Math.ceil(remaining / payloadChunkSize)

            let offset = 0
            for (let i = 0; i < totalChunks; i++) {
                await waitForBufferedAmountLow(channel)
                if (channel.readyState !== 'open') {
                    throw new Error(`DataChannel for ${targetId} closed during binary transfer.`)
                }
                const sliceLen = i === 0 ? Math.min(firstCap, bytes.byteLength) : Math.min(payloadChunkSize, bytes.byteLength - offset)
                const mBytes = i === 0 ? metaBytes : new Uint8Array(0)
                const frame = new Uint8Array(24 + mBytes.byteLength + sliceLen)
                frame[0] = BINARY_MAGIC_0
                frame[1] = BINARY_MAGIC_1
                frame[2] = BINARY_MAGIC_2
                frame[3] = BINARY_MAGIC_3
                frame.set(transferId, 4)
                const view = new DataView(frame.buffer)
                view.setUint32(12, i, true)
                view.setUint32(16, totalChunks, true)
                view.setUint32(20, mBytes.byteLength, true)
                if (mBytes.byteLength > 0) {
                    frame.set(mBytes, 24)
                }
                if (sliceLen > 0) {
                    frame.set(bytes.subarray(offset, offset + sliceLen), 24 + mBytes.byteLength)
                }
                offset += sliceLen
                channel.send(frame)
                if (onProgress) {
                    onProgress((i + 1) / totalChunks)
                }
            }
            return true
        }

        /**
     * Resolve the signaling identifier associated with the current authenticated session.
     */
    _getSelfSignalId() {
            return this.broadcasterId || (this.identity && this.identity.id) || this.socketId
        }

        /**
         * Load valid cached TURN credentials or request fresh credentials from the AuthChainJS TURN Worker.
         * This runs only when a peer connection is about to be created and an identity is authenticated.
         */
        async _resolveIceServers() {
            const identityId = String((this.identity && this.identity.id) || '').trim()
            if (!identityId || !this.signingKey || !this.serverUrl) {
                return this.baseIceServers
            }

            const cacheKey = `authchain_turn_credentials_v1:${identityId}`
            /**
 * Merge the configured ICE server entries with the TURN servers returned by the credential service.
 * @param {*} turnServers - turnServers value.
 */
const mergeIceServers = (turnServers) => {
                const merged = []
                const seen = new Set()
                for (const server of [...this.baseIceServers, ...turnServers]) {
                    if (!server || typeof server !== 'object') continue
                    const key = JSON.stringify(server)
                    if (seen.has(key)) continue
                    seen.add(key)
                    merged.push(server)
                }
                return merged
            }

            let cached = null
            const walletStore = turnCredentialStore
            if (walletStore && typeof walletStore.loadTurnCredentials === 'function') {
                try {
                    cached = await walletStore.loadTurnCredentials(identityId)
                } catch (_) {}
            } else {
                const memRecord = this._memoryTurnCredentials.get(cacheKey) || null
                if (memRecord && Number.isFinite(memRecord.expiresAt) && memRecord.expiresAt > Date.now() + TURN_EXPIRY_BUFFER_MS) {
                    cached = memRecord
                } else if (memRecord) {
                    this._memoryTurnCredentials.delete(cacheKey)
                }
            }
            if (cached
                && cached.identityId === identityId
                && Number.isFinite(cached.expiresAt)
                && cached.expiresAt > Date.now() + TURN_EXPIRY_BUFFER_MS
                && Array.isArray(cached.iceServers)
                && cached.iceServers.length > 0) {
                this.turnCredentialsExpiresAt = cached.expiresAt
                this._turnCredentialsIdentityId = identityId
                this.iceServers = mergeIceServers(cached.iceServers)
                return this.iceServers
            }

            if (this.turnCredentialsPromise) {
                return this.turnCredentialsPromise
            }

            this.turnCredentialsPromise = (async () => {
                const payload = {
                    identity_id: identityId,
                    node_url: this.serverUrl,
                    issued_at: Math.floor(Date.now() / 1000)
                }
                const signedPayload = JSON.stringify(payload)
                const signature = await AuthChainClient.signPayload(this.signingKey, signedPayload)
                const response = await fetch(this.turnCredentialsUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    cache: 'no-store',
                    body: JSON.stringify({
                        ...payload,
                        signed_payload: signedPayload,
                        signature
                    })
                })
                if (!response.ok) {
                    throw new Error(`TURN credential request failed (HTTP ${response.status}).`)
                }

                const data = await response.json()
                if (!data || !Array.isArray(data.iceServers) || data.iceServers.length === 0 ||
                    !Number.isFinite(data.expiresAt) || data.expiresAt <= Date.now()) {
                    throw new Error('The TURN Worker returned invalid or expired credentials.')
                }

                const credentialRecord = {
                    identityId,
                    expiresAt: data.expiresAt,
                    iceServers: data.iceServers
                }
                if (walletStore && typeof walletStore.saveTurnCredentials === 'function') {
                    try {
                        await walletStore.saveTurnCredentials(identityId, credentialRecord)
                    } catch (_) {}
                } else {
                    this._memoryTurnCredentials.set(cacheKey, credentialRecord)
                }

                this.turnCredentialsExpiresAt = data.expiresAt
                this._turnCredentialsIdentityId = identityId
                this.iceServers = mergeIceServers(data.iceServers)
                return this.iceServers
            })().catch(error => {
                try {
                    this.onError(error)
                } catch (_) {}
                return this.baseIceServers
            }).finally(() => {
                this.turnCredentialsPromise = null
            })

            return this.turnCredentialsPromise
        }

        /**
         * Refresh ICE server configuration on an active peer connection only when TURN credentials have expired.
         * @param {string} remoteId - Peer identity ID whose connection should be updated.
         * @returns {Promise<boolean>} True if updated ICE servers were applied, false if still valid or skipped.
         */
        async refreshIceConfiguration(remoteId) {
            const identityId = String((this.identity && this.identity.id) || '').trim()
            if (this._turnCredentialsIdentityId === identityId
                && this.turnCredentialsExpiresAt > Date.now() + TURN_EXPIRY_BUFFER_MS) {
                return false
            }
            const peerId = this._normalizePeerId(remoteId)
            const pc = this.peers.get(peerId)
            if (!pc || pc.signalingState === 'closed' || typeof pc.setConfiguration !== 'function') {
                return false
            }
            const iceServers = await this._resolveIceServers()
            if (this.peers.get(peerId) !== pc || pc.signalingState === 'closed') {
                return false
            }
            const currentIdentityId = String((this.identity && this.identity.id) || '').trim()
            if (this._turnCredentialsIdentityId !== currentIdentityId
                || this.turnCredentialsExpiresAt <= Date.now() + TURN_EXPIRY_BUFFER_MS) {
                return false
            }
            try {
                const currentConfig = typeof pc.getConfiguration === 'function' ? pc.getConfiguration() : {}
                pc.setConfiguration({ ...currentConfig, iceServers })
                return true
            } catch (error) {
                try {
                    this.onError(error)
                } catch (_) {}
                return false
            }
        }

        /**
         * Create and configure the RTCPeerConnection used for a remote peer.
         */
        async _createPeerConnection(remoteId, { keepPendingCandidates = false } = {}) {
            remoteId = this._normalizePeerId(remoteId)
            const iceServers = await this._resolveIceServers()
            if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
                throw new Error('WebSocket is not connected.')
            }
            this._cleanupPeer(remoteId, { clearCandidates: !keepPendingCandidates })
            const pc = new RTCPeerConnection({
                iceServers,
                iceTransportPolicy: 'all',
                iceCandidatePoolSize: 2
            })
            this.peers.set(remoteId, pc)

            const stallTimer = setTimeout(() => {
                if (this.peers.get(remoteId) !== pc) return
                const ch = this.dataChannels.get(remoteId)
                if (!ch || ch.readyState !== 'open') {
                    this._cleanupPeer(remoteId)
                    this.onDataChannelClose(remoteId)
                }
            }, 12000)
            this.peerConnectTimers.set(remoteId, stallTimer)

            pc.addEventListener('icecandidate', (event) => {
                if (event.candidate && this.ws && this.ws.readyState === WebSocket.OPEN) {
                    this.ws.send(JSON.stringify({
                        data: {
                            target: remoteId,
                            from: this._getSelfSignalId(),
                            candidate: event.candidate
                        }
                    }))
                }
            })

            pc.addEventListener('datachannel', (event) => {
                this._wireDataChannel(remoteId, event.channel)
            })

            /**
             * Clear the peer-disconnection grace timer for the current connection.
             */
            const clearDisconnectTimer = () => {
                const dt = this.iceDisconnectTimers.get(remoteId)
                if (dt) {
                    clearTimeout(dt)
                    this.iceDisconnectTimers.delete(remoteId)
                }
            }

            /**
             * Schedule delayed peer cleanup to allow transient connection interruptions to recover.
             */
            const scheduleDisconnectGrace = () => {
                if (this.iceDisconnectTimers.has(remoteId)) return
                const timer = setTimeout(() => {
                    this.iceDisconnectTimers.delete(remoteId)
                    if (this.peers.get(remoteId) !== pc) return
                    const conn = pc.connectionState
                    const ice = pc.iceConnectionState
                    if (conn === 'disconnected' || ice === 'disconnected') {
                        this.onPeerConnectionState(remoteId, {
                            connectionState: conn,
                            iceConnectionState: ice,
                            needsIceRestart: true
                        })
                    }
                }, 3500)
                this.iceDisconnectTimers.set(remoteId, timer)
            }

            pc.addEventListener('connectionstatechange', () => {
                if (this.peers.get(remoteId) !== pc) return
                const conn = pc.connectionState
                const ice = pc.iceConnectionState
                if (conn === 'connected') {
                    const t = this.peerConnectTimers.get(remoteId)
                    if (t) { clearTimeout(t); this.peerConnectTimers.delete(remoteId) }
                    clearDisconnectTimer()
                    this.onPeerConnectionState(remoteId, { connectionState: conn, iceConnectionState: ice })
                } else if (conn === 'disconnected') {
                    this.onPeerConnectionState(remoteId, { connectionState: conn, iceConnectionState: ice })
                    scheduleDisconnectGrace()
                } else if (conn === 'failed') {
                    clearDisconnectTimer()
                    this.onPeerConnectionState(remoteId, {
                        connectionState: conn,
                        iceConnectionState: ice,
                        needsIceRestart: true
                    })
                    const ch = this.dataChannels.get(remoteId)
                    if (ch && ch.readyState === 'open') {
                        const fallback = setTimeout(() => {
                            this.iceDisconnectTimers.delete(remoteId)
                            if (this.peers.get(remoteId) === pc && pc.connectionState === 'failed') {
                                this._cleanupPeer(remoteId)
                                this.onDataChannelClose(remoteId)
                            }
                        }, 4500)
                        this.iceDisconnectTimers.set(remoteId, fallback)
                    } else {
                        this._cleanupPeer(remoteId)
                        this.onDataChannelClose(remoteId)
                    }
                } else if (conn === 'closed') {
                    clearDisconnectTimer()
                    this.onPeerConnectionState(remoteId, { connectionState: conn, iceConnectionState: ice })
                    this._cleanupPeer(remoteId)
                    this.onDataChannelClose(remoteId)
                }
            })

            pc.addEventListener('iceconnectionstatechange', () => {
                if (this.peers.get(remoteId) !== pc) return
                const conn = pc.connectionState
                const ice = pc.iceConnectionState
                if (ice === 'connected' || ice === 'completed') {
                    clearDisconnectTimer()
                    this.onPeerConnectionState(remoteId, { connectionState: conn, iceConnectionState: ice })
                } else if (ice === 'disconnected') {
                    this.onPeerConnectionState(remoteId, { connectionState: conn, iceConnectionState: ice })
                    scheduleDisconnectGrace()
                } else if (ice === 'failed') {
                    clearDisconnectTimer()
                    this.onPeerConnectionState(remoteId, {
                        connectionState: conn,
                        iceConnectionState: ice,
                        needsIceRestart: true
                    })
                    const ch = this.dataChannels.get(remoteId)
                    if (ch && ch.readyState === 'open') {
                        const fallback = setTimeout(() => {
                            this.iceDisconnectTimers.delete(remoteId)
                            if (this.peers.get(remoteId) === pc && pc.iceConnectionState === 'failed') {
                                this._cleanupPeer(remoteId)
                                this.onDataChannelClose(remoteId)
                            }
                        }, 4500)
                        this.iceDisconnectTimers.set(remoteId, fallback)
                    } else {
                        this._cleanupPeer(remoteId)
                        this.onDataChannelClose(remoteId)
                    }
                }
            })

            return pc
        }

        /**
         * Attach lifecycle and message handlers to a peer data channel.
         */
        _wireDataChannel(remoteId, channel) {
            remoteId = this._normalizePeerId(remoteId)
            channel.binaryType = 'arraybuffer'
            try { channel.bufferedAmountLowThreshold = 256 * 1024 } catch (_) {}
            this.dataChannels.set(remoteId, channel)
            channel.addEventListener('open', () => {
                if (this.dataChannels.get(remoteId) !== channel) return
                const t = this.peerConnectTimers.get(remoteId)
                if (t) { clearTimeout(t); this.peerConnectTimers.delete(remoteId) }
                this.onDataChannelOpen(remoteId, channel)
            })
            channel.addEventListener('message', async (event) => {
                if (typeof event.data !== 'string') {
                    let rawBytes = null
                    if (event.data instanceof ArrayBuffer) {
                        rawBytes = new Uint8Array(event.data)
                    } else if (ArrayBuffer.isView(event.data)) {
                        rawBytes = new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength)
                    } else if (typeof Blob !== 'undefined' && event.data instanceof Blob) {
                        rawBytes = new Uint8Array(await event.data.arrayBuffer())
                    }
                    if (rawBytes && rawBytes.byteLength >= 24 &&
                        rawBytes[0] === BINARY_MAGIC_0 && rawBytes[1] === BINARY_MAGIC_1 &&
                        rawBytes[2] === BINARY_MAGIC_2 && rawBytes[3] === BINARY_MAGIC_3) {
                        const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
                        const txKey = bufferToHex(rawBytes.subarray(4, 12))
                        const index = view.getUint32(12, true)
                        const total = view.getUint32(16, true)
                        const metaLen = view.getUint32(20, true)
                        if (!total || index >= total || 24 + metaLen > rawBytes.byteLength) return

                        let entry = this.incomingChunks.get(txKey)
                        if (!entry) {
                            this._pruneIncomingChunks()
                            entry = { remoteId, total, parts: new Array(total), received: 0, meta: null, totalBytes: 0, updatedAt: Date.now() }
                            this.incomingChunks.set(txKey, entry)
                        } else {
                            entry.updatedAt = Date.now()
                        }
                        if (index === 0 && metaLen > 0) {
                            try {
                                entry.meta = JSON.parse(new TextDecoder().decode(rawBytes.subarray(24, 24 + metaLen)))
                            } catch (_) {
                                this.incomingChunks.delete(txKey)
                                return
                            }
                        }
                        if (!entry.parts[index]) {
                            const slice = rawBytes.slice(24 + metaLen)
                            entry.parts[index] = slice
                            entry.received += 1
                            entry.totalBytes += slice.byteLength
                        }
                        if (entry.received >= entry.total) {
                            this.incomingChunks.delete(txKey)
                            const combined = new Uint8Array(entry.totalBytes)
                            let pos = 0
                            for (let k = 0; k < entry.parts.length; k++) {
                                const part = entry.parts[k]
                                if (!part) return
                                combined.set(part, pos)
                                pos += part.byteLength
                            }
                            const meta = entry.meta || {}
                            this.onDataMessage(remoteId, { ...meta, cipherBytes: combined }, combined)
                        }
                    }
                    return
                }

                let parsed = event.data
                try {
                    parsed = JSON.parse(event.data)
                } catch (_) {
                    // keep plain string
                }
                if (parsed && parsed.__authchainChunk && parsed.transferId) {
                    let entry = this.incomingChunks.get(parsed.transferId)
                    if (!entry) {
                        this._pruneIncomingChunks()
                        entry = { remoteId, total: parsed.total, parts: new Array(parsed.total), received: 0, updatedAt: Date.now() }
                        this.incomingChunks.set(parsed.transferId, entry)
                    } else {
                        entry.updatedAt = Date.now()
                    }
                    if (!entry.parts[parsed.index]) {
                        entry.parts[parsed.index] = parsed.data
                        entry.received += 1
                    }
                    if (entry.received >= entry.total) {
                        this.incomingChunks.delete(parsed.transferId)
                        const fullText = entry.parts.join('')
                        let finalParsed = fullText
                        try {
                            finalParsed = JSON.parse(fullText)
                        } catch (_) {}
                        this.onDataMessage(remoteId, finalParsed, fullText)
                    }
                    return
                }
                this.onDataMessage(remoteId, parsed, event.data)
            })
            channel.addEventListener('close', () => {
                if (this.dataChannels.get(remoteId) === channel) {
                    this.dataChannels.delete(remoteId)
                    this.onDataChannelClose(remoteId)
                }
            })
        }

        /**
     * Add an ICE candidate immediately or queue it until the remote description is ready.
     */
    async _queueOrAddCandidate(remoteId, candidateInit) {
            remoteId = this._normalizePeerId(remoteId)
            const pc = this.peers.get(remoteId)
            if (!pc || !pc.remoteDescription || !pc.remoteDescription.type) {
                const list = this.pendingCandidates.get(remoteId) || []
                list.push(candidateInit)
                this.pendingCandidates.set(remoteId, list)
                return
            }
            try {
                await pc.addIceCandidate(new RTCIceCandidate(candidateInit))
            } catch (_) {}
        }

        /**
     * Apply queued ICE candidates after the remote description has been installed.
     */
    async _drainPendingCandidates(remoteId, pc) {
            remoteId = this._normalizePeerId(remoteId)
            const queued = this.pendingCandidates.get(remoteId)
            if (!queued || !queued.length) return
            this.pendingCandidates.delete(remoteId)
            for (const cand of queued) {
                if (this.peers.get(remoteId) !== pc || !pc.remoteDescription) break
                try {
                    await pc.addIceCandidate(new RTCIceCandidate(cand))
                } catch (_) {}
            }
        }

        /**
     * Handle an incoming WebRTC offer and return the local negotiation response.
     */
    async _handleIncomingOffer(remoteId, sdpOffer, sdpAuth) {
            const peerId = this._normalizePeerId(remoteId)
            return this._withPeerLock(peerId, async () => {
                const verifiedOffer = await this.verifyPeerDescription(peerId, 'data-offer', sdpAuth)
                if (verifiedOffer.type !== sdpOffer.type || verifiedOffer.sdp !== sdpOffer.sdp) {
                    throw new Error('The signaling SDP differs from the signed offer.')
                }
                const existingPc = this.peers.get(peerId)
                if (existingPc && existingPc.signalingState === 'have-local-offer') {
                    const selfId = this._normalizePeerId(this._getSelfSignalId())
                    const isPolite = selfId < peerId
                    if (!isPolite) {
                        return
                    }
                }
                const pc = await this._createPeerConnection(peerId, { keepPendingCandidates: true })
                try {
                    await pc.setRemoteDescription(new RTCSessionDescription(verifiedOffer))
                    await this._drainPendingCandidates(peerId, pc)
                    const answer = await pc.createAnswer()
                    await pc.setLocalDescription(answer)
                    const answerContext = {
                        nonce: sdpAuth.context.nonce,
                        offerHash: await this.hashPeerDescription(sdpAuth)
                    }
                    const signedAnswer = await this.signPeerDescription(peerId, 'data-answer', pc.localDescription || answer, answerContext)
                    if (this.peers.get(peerId) !== pc || pc.signalingState === 'closed') {
                        throw new Error('Peer connection was closed during negotiation.')
                    }
                    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                        this.ws.send(JSON.stringify({
                            data: {
                                target: peerId,
                                from: this._getSelfSignalId(),
                                answerSdp: pc.localDescription || answer,
                                sdpAuth: signedAnswer
                            }
                        }))
                    } else {
                        throw new Error('Signaling connection closed before the signed answer could be sent.')
                    }
                } catch (error) {
                    if (this.peers.get(peerId) === pc) {
                        this._cleanupPeer(peerId)
                    }
                    throw error
                }
            })
        }

    /**
 * Remove expired or excess incoming chunk-transfer buffers, optionally scoped to one peer.
 * @param {*} remoteId - remoteId value.
 */
_pruneIncomingChunks(remoteId = null) {
            const peerId = remoteId ? this._normalizePeerId(remoteId) : ''
            const cutoff = Date.now() - 120000
            for (const [key, entry] of this.incomingChunks.entries()) {
                if (!entry || (peerId && this._normalizePeerId(entry.remoteId) === peerId) || (entry.updatedAt && entry.updatedAt < cutoff)) {
                    this.incomingChunks.delete(key)
                }
            }
        }

        /**
     * Release peer connection resources and optionally discard queued ICE candidates.
     */
    _cleanupPeer(remoteId, { clearCandidates = true } = {}) {
            remoteId = this._normalizePeerId(remoteId)
            this.pendingNegotiations.delete(remoteId)
            this._pruneIncomingChunks(remoteId)
            const stallTimer = this.peerConnectTimers.get(remoteId)
            if (stallTimer) {
                clearTimeout(stallTimer)
                this.peerConnectTimers.delete(remoteId)
            }
            const disconnectTimer = this.iceDisconnectTimers.get(remoteId)
            if (disconnectTimer) {
                clearTimeout(disconnectTimer)
                this.iceDisconnectTimers.delete(remoteId)
            }
            if (clearCandidates) {
                this.pendingCandidates.delete(remoteId)
            }
            const ch = this.dataChannels.get(remoteId)
            if (ch) {
                try { ch.close() } catch (_) {}
                this.dataChannels.delete(remoteId)
            }
            const pc = this.peers.get(remoteId)
            if (pc) {
                try { pc.close() } catch (_) {}
                this.peers.delete(remoteId)
            }
        }

        /**
     * Close the signaling socket and all active peer connections.
          * @returns {void} Closes signaling and peer connections and prevents automatic reconnect behavior.
*/
    disconnect() {
            this._manualDisconnect = true
            this.pendingCandidates.clear()
            this.incomingChunks.clear()
            for (const timer of this.peerConnectTimers.values()) {
                clearTimeout(timer)
            }
            this.peerConnectTimers.clear()
            for (const timer of this.iceDisconnectTimers.values()) {
                clearTimeout(timer)
            }
            this.iceDisconnectTimers.clear()
            for (const remoteId of Array.from(this.peers.keys())) {
                this._cleanupPeer(remoteId)
            }
            if (this.ws) {
                this._detachWsListeners(this.ws)
                try { this.ws.close() } catch (_) {}
                this.ws = null
            }
        }
    }

    /**
     * Host integration facade for multi-page sites, blogs, and plugins.
     * Load this file with a script tag, then call AuthChain.init() before
     * using authentication, signing, plugin authorization, or messenger APIs.
     * The lower-level AuthChainClient class exposes cryptographic and signaling primitives.
     */
    const AuthChain = (() => {
        /**
         * Infer the wallet portal base URL from the loaded SDK script URL, falling back to the official portal.
         */
        function detectDefaultPortalUrl() {
            // The SDK lives at <portal>/sdk/authchain.mjs, so the portal root is one level up.
            return new URL('..', import.meta.url).href.replace(/\/+$/, '')
        }

        // Default bootstrap node for the AuthChainJS network.
        const DEFAULT_BACKBONE_URL = 'https://97s4dzv5yo59-production-t3m1ce63.us-central1.suga.run'

        const SDK_VERSION = '2026.12.01-d'
        const boundTargets = new WeakSet()
        let pluggedingSdkPromise = null
        let hostUninstalledPluginKeys = []

        const state = {
            portalUrl: detectDefaultPortalUrl(),
            nodes: [DEFAULT_BACKBONE_URL],
            activeNodeUrl: '',
            scopes: ['nickname', 'avatar', 'publicEmail', 'links', 'plugins'],
            storageKey: 'authchain_site_session_v1',
            session: null,
            targetEl: null,
            targetPicture: null,
            popoverHost: null,
            popoverOpen: false,
            chatWidgetHost: null,
            chatWidgetFrame: null,
            chatWidgetOpen: false,
            chatWidgetBackgroundOnly: false,
            chatPopupWindow: null,
            chatOpenPromise: null,
            chatWidgetTargetId: '',
            chatWidgetOrigin: '',
            chatMsgListener: null,
            autoConnectUnread: true,
            unreadCount: 0,
            pluginMode: 'embedded',
            listeners: new Set(),
            unreadListeners: new Set()
        }

        function normalizeSdkNodeUrl(rawUrl) {
            if (typeof rawUrl !== 'string') return ''
            const trimmed = rawUrl.trim()
            if (!trimmed || trimmed.length > 512) return ''
            try {
                const parsed = new URL(trimmed)
                if (parsed.username || parsed.password) return ''
                if (parsed.protocol === 'ws:') parsed.protocol = 'http:'
                else if (parsed.protocol === 'wss:') parsed.protocol = 'https:'
                else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return ''
                return parsed.origin
            } catch (_) {
                return ''
            }
        }

        let lastSdkNodeEventTs = 0
        let lastSdkNodeEventTabId = ''
        const sdkNodeChannel = typeof BroadcastChannel !== 'undefined'
            ? new BroadcastChannel('authchain_wallet_backend_v1')
            : null

        if (sdkNodeChannel) {
            sdkNodeChannel.addEventListener('message', (event) => {
                const data = event && event.data
                if (!data || typeof data !== 'object') return
                if (data.type && data.type !== 'active-node-changed') return
                const ts = Number(data.ts) || 0
                const tabId = String(data.tabId || '')
                if (Number.isFinite(ts) && ts > 0) {
                    if (ts < lastSdkNodeEventTs) return
                    if (ts === lastSdkNodeEventTs && tabId < lastSdkNodeEventTabId) return
                    lastSdkNodeEventTs = ts
                    lastSdkNodeEventTabId = tabId
                }
                const clean = data.url ? normalizeSdkNodeUrl(data.url) : ''
                if (data.url && !clean) return
                state.activeNodeUrl = clean
            })
        }

        /**
         * Restore the host authentication session from the configured localStorage key.
         */
        function loadSession() {
            if (typeof localStorage === 'undefined') {
                return null
            }
            try {
                const raw = localStorage.getItem(state.storageKey)
                if (!raw) return null
                const parsed = JSON.parse(raw)
                if (parsed && parsed.id) {
                    state.session = parsed
                    return parsed
                }
            } catch (_) {}
            return null
        }

        /**
         * Persist or clear the host session, synchronize the trigger element, and notify registered listeners.
         */
        function saveSession(session) {
            state.session = session
            if (typeof localStorage !== 'undefined') {
                if (session) {
                    localStorage.setItem(state.storageKey, JSON.stringify(session))
                } else {
                    localStorage.removeItem(state.storageKey)
                }
            }
            syncTargetState()
            for (const cb of state.listeners) {
                try { cb(session) } catch (_) {}
            }
            // Background messenger mounting is deferred until openChat() verifies wallet authorization.
        }

        /**
         * Format an integer unread count for compact badge display.
         */
        function formatUnreadBadge(count) {
            return count > 99 ? '99+' : String(count)
        }

        /**
         * Reflect the current authenticated state and unread count on the configured trigger element.
         */
        function syncTargetState() {
            const target = state.targetEl
            if (!target) return

            let picture = state.targetPicture
            if (state.session) {
                if (!picture || picture.parentElement !== target) {
                    picture = document.createElement('picture')
                    picture.className = 'authchain-wallet-picture'

                    const image = document.createElement('img')
                    image.src = 'https://authchainjs.github.io/assets/authchainjs.webp'
                    image.alt = 'AuthChainJS wallet'
                    image.width = 24
                    image.height = 24
                    image.style.width = '24px'
                    image.style.height = '24px'
                    image.style.objectFit = 'contain'
                    image.style.verticalAlign = 'middle'

                    picture.appendChild(image)
                    target.replaceChildren(picture)
                    state.targetPicture = picture
                }

                const image = picture.querySelector('img')
                if (image) image.style.filter = 'none'
            } else {
                // Leave an unauthenticated target untouched unless this SDK rendered its wallet icon.
                if (!picture || picture.parentElement !== target) return

                const image = picture.querySelector('img')
                if (image) image.style.filter = 'grayscale(1) opacity(0.55)'
            }

            target.dataset.authchainState = state.session ? 'authenticated' : 'guest'
            target.dataset.authchainUnread = String(state.unreadCount)
            target.dataset.authchainHasUnread = state.unreadCount > 0 ? 'true' : 'false'
        }

        /**
         * Update the live unread badge inside the identity popover when open.
         */
        function syncPopoverUnreadBadge() {
            if (!state.popoverHost || !state.popoverHost.shadowRoot) return
            const badge = state.popoverHost.shadowRoot.getElementById('chatUnreadBadge')
            if (!badge) return
            if (state.unreadCount > 0) {
                badge.textContent = formatUnreadBadge(state.unreadCount)
                badge.hidden = false
                badge.setAttribute('aria-label', `${state.unreadCount} unread messages`)
            } else {
                badge.textContent = ''
                badge.hidden = true
                badge.removeAttribute('aria-label')
            }
        }

        /**
         * Store the unread message count, update DOM state, and notify subscribers.
         */
        function setUnreadCount(nextCount) {
            const parsed = Number(nextCount)
            const normalized = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0
            if (normalized === state.unreadCount) {
                syncTargetState()
                syncPopoverUnreadBadge()
                return state.unreadCount
            }
            state.unreadCount = normalized
            syncTargetState()
            syncPopoverUnreadBadge()
            for (const cb of state.unreadListeners) {
                try { cb(state.unreadCount) } catch (_) {}
            }
            return state.unreadCount
        }

        /**
         * Return ordered AuthChainJS node candidates (preferred/active first, then shuffled configured nodes)
         * without `/health` pre-checks or artificial timeouts.
         */
        function getNodeCandidates(preferredNode) {
            const priority = []
            const fallback = []
            const pushUnique = (list, url) => {
                const clean = normalizeSdkNodeUrl(url)
                if (clean && !priority.includes(clean) && !fallback.includes(clean)) {
                    list.push(clean)
                }
            }

            if (preferredNode) pushUnique(priority, preferredNode)
            if (state.activeNodeUrl) pushUnique(priority, state.activeNodeUrl)
            for (const node of state.nodes) pushUnique(fallback, node)

            for (let i = fallback.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1))
                ;[fallback[i], fallback[j]] = [fallback[j], fallback[i]]
            }

            return [...priority, ...fallback]
        }

        /**
         * Select the preferred, active, or randomly ordered configured node without a `/health` pre-check.
         */
        async function resolveHealthyNode(preferredNode) {
            const candidates = getNodeCandidates(preferredNode)
            if (!candidates.length) {
                throw new Error('No configured AuthChainJS node is available.')
            }
            return candidates[0]
        }

        /**
         * Remove the SDK-owned identity popover and reset its open state.
         */
        function closePopover() {
            if (state.popoverHost) {
                state.popoverHost.remove()
                state.popoverHost = null
            }
            state.popoverOpen = false
        }

        /**
         * Load and initialize the Pluggeding SDK once, validating the plugin management methods required by the host popover.
         */
        async function getPluggedingSdk() {
            if (!pluggedingSdkPromise) {
                pluggedingSdkPromise = import('https://pluggeding.github.io/assets/js/sdk/pluggeding-sdk.mjs')
                    .then(sdk => {
                        if (typeof sdk.initSdk !== 'function' || typeof sdk.openPlugin !== 'function' ||
                            typeof sdk.uninstallPlugin !== 'function' ||
                            typeof sdk.getUninstalledPluginKeys !== 'function' ||
                            typeof sdk.restorePlugin !== 'function' ||
                            typeof sdk.eraseAll !== 'function' ||
                            typeof sdk.closePluginPanel !== 'function' ||
                            typeof sdk.editPluginPermissions !== 'function') {
                            throw new Error('The Pluggeding SDK does not expose the required functions.')
                        }
                        sdk.initSdk()
                        return sdk
                    })
                    .catch(error => {
                        pluggedingSdkPromise = null
                        throw error
                    })
            }
            return pluggedingSdkPromise
        }

        /**
         * Add the Wallet-owned removal control to the Pluggeding panel in headless mode.
         */
        function addHeadlessPluginControls(sdk, plugin) {
            const panel = document.getElementById('pluggeding-panel-host')
            const root = panel?.shadowRoot
            const header = root?.querySelector('.header')
            const closeButton = root?.getElementById('plugin-panel-close')
            if (!header || !closeButton) return

            adoptStyles(root, 'headless-plugin-controls', `
                .authchain-plugin-panel-controls {
                    display: flex;
                    align-items: center;
                    gap: 6px;
                    margin-left: auto;
                }
                .authchain-plugin-panel-btn {
                    flex: 0 0 auto;
                    min-height: 34px;
                    padding: 5px 9px;
                    border: 1px solid #e3e7ec;
                    border-radius: 8px;
                    background: #fff;
                    color: #202124;
                    font: 600 13px/1 system-ui, sans-serif;
                    cursor: pointer;
                }
                .authchain-plugin-panel-status {
                    max-width: 180px;
                    overflow: hidden;
                    text-overflow: ellipsis;
                    white-space: nowrap;
                    font: 11px system-ui, sans-serif;
                    color: #b91c1c;
                }
            `)

            root.getElementById('authchain-plugin-panel-controls')?.remove()
            const controls = document.createElement('span')
            controls.id = 'authchain-plugin-panel-controls'
            controls.className = 'authchain-plugin-panel-controls'

            /**
             * Create a plugin control button with the supplied visible label and accessible title.
             * @param {*} label - label value.
             * @param {*} title - title value.
             */
            const makeButton = (label, title) => {
                const button = document.createElement('button')
                button.type = 'button'
                button.className = 'authchain-plugin-panel-btn'
                button.textContent = label
                button.title = title
                button.setAttribute('aria-label', title)
                return button
            }

            const removeButton = makeButton('Remove', 'Remove plugin from this website')
            removeButton.addEventListener('click', async () => {
                const name = plugin.manifest?.name || plugin.key
                if (!await showPluginRemovalConfirm(name, root)) return
                removeButton.disabled = true
                removeButton.textContent = 'Removing…'
                try {
                    await sdk.uninstallPlugin(plugin.key)
                    const session = state.session || loadSession()
                    if (session) {
                        saveSession({
                            ...session,
                            plugins: (Array.isArray(session.plugins) ? session.plugins : [])
                                .filter(item => item?.key !== plugin.key)
                        })
                    }
                    sdk.closePluginPanel()
                } catch (error) {
                    removeButton.disabled = false
                    removeButton.textContent = 'Remove'
                    status.textContent = error?.message || 'Could not remove the plugin.'
                }
            })

            const status = document.createElement('span')
            status.setAttribute('role', 'status')
            status.className = 'authchain-plugin-panel-status'
            controls.append(removeButton, status)
            header.insertBefore(controls, closeButton)
        }

        /**
         * Open an authorized plugin by its session key, keeping Pluggeding private to the Wallet SDK.
         */
        async function openAuthorizedPlugin(pluginId) {
            if (typeof pluginId !== 'string' || !pluginId.trim()) {
                throw new TypeError('A valid plugin ID is required.')
            }
            const session = state.session || loadSession()
            if (!session) {
                const error = new Error('An active AuthChainJS session is required before opening a plugin.')
                error.code = 'AUTHCHAIN_SESSION_REQUIRED'
                throw error
            }
            const plugin = (Array.isArray(session.plugins) ? session.plugins : [])
                .find(item => item && item.key === pluginId)
            if (!plugin || !plugin.manifest || typeof plugin.manifest !== 'object' || Array.isArray(plugin.manifest)) {
                const error = new Error('The requested plugin is not authorized for this website.')
                error.code = 'AUTHCHAIN_PLUGIN_NOT_AUTHORIZED'
                throw error
            }
            const sdk = await getPluggedingSdk()
            const result = await sdk.openPlugin({
                key: plugin.key,
                manifest: plugin.manifest,
                granted: Array.isArray(plugin.granted) ? plugin.granted : []
            })
            if (state.pluginMode === 'headless') {
                addHeadlessPluginControls(sdk, plugin)
            }
            return result
        }

        /**
         * Display the Wallet SDK confirmation dialog in the supplied DOM or shadow root.
         */
        function showPluginRemovalConfirm(pluginName, container) {
            if (!container) return Promise.resolve(false)

            adoptStyles(container, 'plugin-confirm', `
                    .plugin-confirm-backdrop {
                        position: fixed;
                        inset: 0;
                        z-index: 2147483647;
                        display: flex;
                        align-items: center;
                        justify-content: center;
                        padding: 16px;
                        background: rgba(15, 23, 42, .48);
                        box-sizing: border-box;
                    }
                    .plugin-confirm {
                        width: min(100%, 290px);
                        padding: 18px;
                        border: 1px solid #e2e8f0;
                        border-radius: 12px;
                        background: #ffffff;
                        color: #0f172a;
                        box-shadow: 0 18px 48px rgba(15, 23, 42, .24);
                        font-family: system-ui, sans-serif;
                        box-sizing: border-box;
                    }
                    .plugin-confirm-title {
                        margin: 0 0 7px;
                        font-size: 14px;
                        font-weight: 700;
                    }
                    .plugin-confirm-message {
                        margin: 0;
                        color: #64748b;
                        font-size: 12px;
                        line-height: 1.5;
                    }
                    .plugin-confirm-actions {
                        display: flex;
                        justify-content: flex-end;
                        gap: 8px;
                        margin-top: 18px;
                    }
                    .plugin-confirm-actions button {
                        border: 1px solid #cbd5e1;
                        border-radius: 7px;
                        padding: 7px 11px;
                        background: #ffffff;
                        color: #334155;
                        font: 600 11px system-ui, sans-serif;
                        cursor: pointer;
                    }
                    .plugin-confirm-actions .plugin-confirm-delete {
                        border-color: #dc2626;
                        background: #dc2626;
                        color: #ffffff;
                    }
                `)

            return new Promise(resolve => {
                const overlay = document.createElement('div')
                overlay.className = 'plugin-confirm-backdrop'

                const dialog = document.createElement('section')
                dialog.className = 'plugin-confirm'
                dialog.setAttribute('role', 'dialog')
                dialog.setAttribute('aria-modal', 'true')
                dialog.setAttribute('aria-labelledby', 'pluginConfirmTitle')
                dialog.setAttribute('tabindex', '-1')

                const title = document.createElement('h2')
                title.className = 'plugin-confirm-title'
                title.id = 'pluginConfirmTitle'
                title.textContent = 'Uninstall plugin'

                const message = document.createElement('p')
                message.className = 'plugin-confirm-message'
                message.textContent = `Remove "${pluginName}" from this website?`

                const actions = document.createElement('div')
                actions.className = 'plugin-confirm-actions'

                const cancel = document.createElement('button')
                cancel.type = 'button'
                cancel.textContent = 'Cancel'

                const confirm = document.createElement('button')
                confirm.type = 'button'
                confirm.className = 'plugin-confirm-delete'
                confirm.textContent = 'Uninstall'

                /**
 * Complete the plugin-removal confirmation flow with the selected result.

 */
const finish = value => {
                    document.removeEventListener('keydown', onKeydown)
                    overlay.remove()
                    resolve(value)
                }
                /**
 * Handle keyboard actions within the plugin-removal confirmation dialog.

 */
const onKeydown = event => {
                    if (event.key === 'Escape') finish(false)
                }

                cancel.addEventListener('click', () => finish(false))
                confirm.addEventListener('click', () => finish(true))
                overlay.addEventListener('click', event => {
                    if (event.target === overlay) finish(false)
                })
                document.addEventListener('keydown', onKeydown)

                actions.append(cancel, confirm)
                dialog.append(title, message, actions)
                overlay.appendChild(dialog)
                container.append(overlay)
                cancel.focus()
            })
        }

        /**
         * Display the host plugin-storage confirmation dialog inside an isolated Shadow DOM.
         * @param {object} [options={}] - Confirmation dialog options.
         * @param {object} [options.translations] - Optional dialog translations.
         * @returns {Promise<boolean>} True when confirmed; false when cancelled.
         */
        function showPluginStorageClearConfirm(options = {}) {
            if (typeof document === 'undefined' || !document.body) {
                return Promise.reject(new Error('A browser document is required to clear plugin storage.'))
            }

            const defaults = {
                title: 'Clear plugin storage?',
                description: 'This will permanently delete all plugin data and remove all authorized plugins from this website.',
                cancel: 'Cancel',
                confirm: 'Clear storage'
            }
            const supplied = options && typeof options === 'object' &&
                options.translations && typeof options.translations === 'object' &&
                !Array.isArray(options.translations)
                ? options.translations
                : {}
            const translations = {}
            for (const key of Object.keys(defaults)) {
                const value = supplied[key]
                translations[key] = typeof value === 'string' && value.trim()
                    ? value.trim()
                    : defaults[key]
            }

            const host = document.createElement('div')
            host.setAttribute('data-authchain-plugin-storage-dialog', 'true')
            const shadow = host.attachShadow({ mode: 'open' })

            adoptStyles(shadow, 'plugin-storage-clear-confirm', `
                :host {
                    position: fixed;
                    inset: 0;
                    z-index: 2147483647;
                    color-scheme: light;
                    font-family: system-ui, sans-serif;
                }
                *, *::before, *::after {
                    box-sizing: border-box;
                }
                .backdrop {
                    position: fixed;
                    inset: 0;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    padding: 16px;
                    background: rgba(15, 23, 42, .48);
                    backdrop-filter: blur(2px);
                }
                .dialog {
                    width: min(440px, calc(100vw - 32px));
                    max-width: 440px;
                    padding: 26px;
                    border: 1px solid #e2e8f0;
                    border-radius: 18px;
                    background: #ffffff;
                    color: #0f172a;
                    box-shadow: 0 24px 70px rgba(15, 23, 42, .24);
                    outline: none;
                }
                .icon {
                    display: grid;
                    place-items: center;
                    width: 44px;
                    height: 44px;
                    margin-bottom: 16px;
                    border-radius: 13px;
                    background: #fff0ef;
                    color: #c94b45;
                }
                .icon svg {
                    width: 22px;
                    height: 22px;
                }
                h2 {
                    margin: 0 0 9px;
                    font-size: 19px;
                    font-weight: 650;
                    line-height: 1.3;
                }
                p {
                    margin: 0;
                    color: #64748b;
                    font-size: 14px;
                    line-height: 1.55;
                    overflow-wrap: anywhere;
                }
                .actions {
                    display: flex;
                    justify-content: flex-end;
                    gap: 10px;
                    margin-top: 24px;
                }
                button {
                    min-height: 36px;
                    padding: 7px 13px;
                    border: 1px solid #cbd5e1;
                    border-radius: 8px;
                    background: #ffffff;
                    color: #334155;
                    font: 600 13px system-ui, sans-serif;
                    cursor: pointer;
                }
                button:focus-visible {
                    outline: 2px solid #64748b;
                    outline-offset: 2px;
                }
                .confirm {
                    border-color: #f0c7c4;
                    background: #fff4f3;
                    color: #b83b35;
                }
                .confirm:hover {
                    border-color: #c94b45;
                    background: #fee9e7;
                }
                @media (max-width: 420px) {
                    .dialog {
                        padding: 22px;
                    }
                    .actions {
                        flex-direction: column-reverse;
                    }
                    .actions button {
                        width: 100%;
                    }
                }
            `)

            return new Promise(resolve => {
                const backdrop = document.createElement('div')
                backdrop.className = 'backdrop'

                const dialog = document.createElement('section')
                dialog.className = 'dialog'
                dialog.setAttribute('role', 'dialog')
                dialog.setAttribute('aria-modal', 'true')
                dialog.setAttribute('aria-labelledby', 'authchain-plugin-storage-title')
                dialog.setAttribute('tabindex', '-1')

                const icon = document.createElement('div')
                icon.className = 'icon'
                icon.setAttribute('aria-hidden', 'true')
                const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
                svg.setAttribute('viewBox', '0 0 24 24')
                svg.setAttribute('fill', 'none')
                svg.setAttribute('stroke', 'currentColor')
                svg.setAttribute('stroke-width', '1.8')
                svg.setAttribute('stroke-linecap', 'round')
                svg.setAttribute('stroke-linejoin', 'round')
                for (const pathData of [
                    'M3 6h18',
                    'M8 6V4h8v2',
                    'm19 6-1 14H6L5 6',
                    'M10 11v5M14 11v5'
                ]) {
                    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
                    path.setAttribute('d', pathData)
                    svg.appendChild(path)
                }
                icon.appendChild(svg)

                const title = document.createElement('h2')
                title.id = 'authchain-plugin-storage-title'
                title.textContent = translations.title

                const description = document.createElement('p')
                description.textContent = translations.description

                const actions = document.createElement('div')
                actions.className = 'actions'

                const cancel = document.createElement('button')
                cancel.type = 'button'
                cancel.textContent = translations.cancel

                const confirm = document.createElement('button')
                confirm.type = 'button'
                confirm.className = 'confirm'
                confirm.textContent = translations.confirm

                const finish = value => {
                    document.removeEventListener('keydown', onKeydown)
                    host.remove()
                    resolve(value)
                }
                const onKeydown = event => {
                    if (event.key === 'Escape') finish(false)
                }

                cancel.addEventListener('click', () => finish(false))
                confirm.addEventListener('click', () => finish(true))
                backdrop.addEventListener('click', event => {
                    if (event.target === backdrop) finish(false)
                })
                document.addEventListener('keydown', onKeydown)

                actions.append(cancel, confirm)
                dialog.append(icon, title, description, actions)
                backdrop.appendChild(dialog)
                shadow.appendChild(backdrop)
                document.body.appendChild(host)
                cancel.focus()
            })
        }

        /**
         * Refresh the host's plugin removal state before opening the incremental authorization flow.
         * Plugins uninstalled by the host are excluded from the current session and can be imported again.
         */
        async function refreshHostPluginState() {
            try {
                const pluginSdk = await getPluggedingSdk()
                hostUninstalledPluginKeys = await pluginSdk.getUninstalledPluginKeys()
                const visiblePlugins = (state.session?.plugins || []).filter(
                    plugin => !hostUninstalledPluginKeys.includes(plugin.key)
                )
                if (state.session && visiblePlugins.length !== (state.session.plugins || []).length) {
                    state.session = { ...state.session, plugins: visiblePlugins }
                    saveSession(state.session)
                }
            } catch (_) {
                hostUninstalledPluginKeys = []
            }
        }

        /**
         * Build and display the identity popover, including profile details and authorized plugin actions.
         */
        async function openPopover() {
            if (!state.targetEl || !state.session) return
            closePopover()
            await refreshHostPluginState()
            if (!state.session) return

            const rect = state.targetEl.getBoundingClientRect()
            const host = document.createElement('div')
            host.setAttribute('data-authchain-popover', 'true')
            const top = Math.max(12, Math.min(window.innerHeight - 320, rect.bottom + 8))
            const left = Math.max(12, Math.min(window.innerWidth - 332, rect.left))
            updateAdoptedStyles(document, 'authchain-popover-host', `
                [data-authchain-popover="true"] {
                    position: fixed;
                    z-index: 2147483640;
                    top: ${top}px;
                    left: ${left}px;
                }
            `)

            const shadow = host.attachShadow({ mode: 'open' })
            const s = state.session
            const profile = s.profile || {}
            const nickname = profile.nickname || `Identity ${s.id.slice(0, 8)}`
            const initials = nickname.slice(0, 2).toUpperCase()
            const links = (profile.links && typeof profile.links === 'object' && !Array.isArray(profile.links))
                ? profile.links
                : {}
            const linkEntries = []
            const seenLinkUrls = new Set()
            const pushLink = (label, rawUrl) => {
                const safeUrl = sanitizeSafeHttpUrl(rawUrl, 512)
                if (!safeUrl || seenLinkUrls.has(safeUrl)) return
                seenLinkUrls.add(safeUrl)
                linkEntries.push([label, safeUrl])
            }
            pushLink('Website', links.website)
            pushLink('GitHub', links.github)
            const socialUrls = []
            const pushSocialCandidate = (rawUrl) => {
                const safeUrl = sanitizeSafeHttpUrl(rawUrl, 512)
                if (safeUrl && !socialUrls.includes(safeUrl)) socialUrls.push(safeUrl)
            }
            pushSocialCandidate(links.social)
            if (Array.isArray(links.socials)) {
                links.socials.slice(0, 20).forEach(pushSocialCandidate)
            }
            socialUrls.forEach((url, index) => {
                pushLink(socialUrls.length === 1 ? 'Social' : `Social ${index + 1}`, url)
            })
            for (const [key, value] of Object.entries(links)) {
                if (key === 'website' || key === 'github' || key === 'social' || key === 'socials') continue
                if (typeof value === 'string') {
                    pushLink(key, value)
                }
            }
            const safeAvatar = sanitizeSafeAvatarUrl(profile.avatar)
            const plugins = Array.isArray(s.plugins)
                ? s.plugins.filter(plugin =>
                    plugin &&
                    typeof plugin.key === 'string' &&
                    plugin.manifest &&
                    typeof plugin.manifest === 'object' &&
                    !Array.isArray(plugin.manifest)
                )
                : []
            const chatInviteAllowed = s.allowHostChatInvite === true

            adoptStyles(shadow, 'popover', `
                :host { all: initial; font-family: 'Plus Jakarta Sans', system-ui, -apple-system, sans-serif; }
                .card {
                  width: 316px; max-height: calc(100vh - 24px); overflow-y: auto;
                  background: #ffffff; color: #0f172a;
                  border: 1px solid #e2e8f0; border-radius: 10px;
                  box-shadow: 0 12px 28px rgba(15, 23, 42, 0.14);
                  padding: 16px; box-sizing: border-box;
                }
                .top { display: flex; align-items: center; gap: 12px; padding-bottom: 12px; border-bottom: 1px solid #f1f5f9; }
                .avatar {
                  width: 44px; height: 44px; border-radius: 8px; flex-shrink: 0;
                  background: #0f172a; color: #ffffff; display: flex; align-items: center;
                  justify-content: center; font-weight: 700; font-size: 14px; overflow: hidden;
                }
                .avatar img { width: 100%; height: 100%; object-fit: cover; display: block; }
                .name { font-size: 15px; font-weight: 700; margin: 0 0 2px 0; color: #0f172a; }
                .meta { font-size: 12px; color: #64748b; font-family: ui-monospace, monospace; }
                .section { padding: 10px 0; border-bottom: 1px solid #f1f5f9; font-size: 13px; color: #334155; }
                .row { margin: 4px 0; word-break: break-word; }
                .links { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 6px; }
                .links a { color: #2563eb; text-decoration: none; font-size: 12px; font-weight: 600; }
                .links a:hover { text-decoration: underline; }
                .plugins-section { padding: 10px 0; border-bottom: 1px solid #f1f5f9; }
                .plugins-heading { display: flex; align-items: center; justify-content: space-between; margin-bottom: 7px; color: #334155; font-size: 13px; font-weight: 700; }
                .plugins-count { min-width: 20px; padding: 2px 6px; border-radius: 10px; background: #f1f5f9; color: #475569; text-align: center; font-size: 11px; }
                .plugin-list { display: grid; gap: 6px; max-height: 180px; overflow-y: auto; }
                .plugin-item {
                  width: 100%; display: flex; align-items: center; gap: 9px; padding: 8px;
                  border: 1px solid #e2e8f0; border-radius: 8px; background: #ffffff;
                  color: #0f172a; text-align: left; cursor: pointer; font: inherit;
                }
                .plugin-item:hover { background: #f8fafc; border-color: #cbd5e1; }
                .plugin-item:disabled { opacity: .55; cursor: wait; }
                .plugin-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 5px; align-items: stretch; }
                .plugin-remove, .plugin-manage { border: 1px solid #fecaca; border-radius: 7px; background: #fff; color: #b91c1c; padding: 5px 8px; font: inherit; font-size: 10px; font-weight: 600; cursor: pointer; }
                .plugin-remove:hover { background: #fef2f2; }
                .plugin-manage { border-color: #cbd5e1; color: #334155; }
                .plugin-manage:hover { background: #f1f5f9; }
                .plugin-storage-clear { display: block; width: 100%; margin-top: 10px; padding: 9px 0 0; border: 0; border-top: 1px solid #e2e8f0; background: transparent; color: #b91c1c; text-align: left; font: inherit; font-size: 11px; font-weight: 600; cursor: pointer; }
                .plugin-storage-clear:hover { color: #991b1b; }
                .plugin-storage-clear:disabled { opacity: .55; cursor: wait; }
                .plugin-empty { padding: 8px; color: #64748b; font-size: 11px; }
                .plugin-confirm-backdrop {
                  position: fixed; inset: 0; z-index: 2147483647; display: flex;
                  align-items: center; justify-content: center; padding: 16px;
                  background: rgba(15, 23, 42, .48); box-sizing: border-box;
                }
                .plugin-confirm {
                  width: min(100%, 290px); padding: 18px; border: 1px solid #e2e8f0;
                  border-radius: 12px; background: #ffffff; color: #0f172a;
                  box-shadow: 0 18px 48px rgba(15, 23, 42, .24);
                  font-family: inherit; box-sizing: border-box;
                }
                .plugin-confirm-title { margin: 0 0 7px; font-size: 14px; font-weight: 700; }
                .plugin-confirm-message { margin: 0; color: #64748b; font-size: 12px; line-height: 1.5; }
                .plugin-confirm-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; }
                .plugin-confirm-actions button {
                  border: 1px solid #cbd5e1; border-radius: 7px; padding: 7px 11px;
                  background: #ffffff; color: #334155; font: inherit; font-size: 11px;
                  font-weight: 600; cursor: pointer;
                }
                .plugin-confirm-actions .plugin-confirm-delete {
                  border-color: #dc2626; background: #dc2626; color: #ffffff;
                }
                .plugin-icon { width: 34px; height: 34px; flex: 0 0 34px; display: flex; align-items: center; justify-content: center; overflow: hidden; border-radius: 7px; background: #f1f5f9; color: #475569; }
                .plugin-icon img { width: 100%; height: 100%; object-fit: contain; }
                .plugin-icon-fallback { font-size: 20px; }
                .plugin-copy { min-width: 0; flex: 1; display: grid; gap: 2px; }
                .plugin-name { overflow: hidden; color: #0f172a; font-size: 12px; font-weight: 700; text-overflow: ellipsis; white-space: nowrap; }
                .plugin-description { overflow: hidden; color: #64748b; font-size: 10px; text-overflow: ellipsis; white-space: nowrap; }
                .plugin-open { color: #64748b; font-size: 20px; line-height: 1; }
                .plugin-feedback { margin-top: 5px; color: #b91c1c; font-size: 11px; }
                .preference-section { padding: 11px 0; border-bottom: 1px solid #f1f5f9; }
                .preference-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; cursor: pointer; }
                .preference-copy { min-width: 0; display: grid; gap: 3px; }
                .preference-title { color: #334155; font-size: 12px; font-weight: 700; }
                .preference-description { color: #64748b; font-size: 10px; line-height: 1.4; }
                .preference-row input { position: absolute; opacity: 0; width: 1px; height: 1px; }
                .preference-switch { width: 36px; height: 20px; flex: 0 0 36px; position: relative; border-radius: 20px; background: #cbd5e1; transition: background .15s ease; }
                .preference-switch::after { content: ''; position: absolute; width: 16px; height: 16px; left: 2px; top: 2px; border-radius: 50%; background: #fff; transition: transform .15s ease; box-shadow: 0 1px 2px rgba(15,23,42,.2); }
                .preference-row input:checked + .preference-switch { background: #0f766e; }
                .preference-row input:checked + .preference-switch::after { transform: translateX(16px); }
                .preference-row input:focus-visible + .preference-switch { outline: 2px solid #2563eb; outline-offset: 2px; }
                .preference-row input:disabled + .preference-switch { opacity: .55; cursor: wait; }
                .preference-feedback { margin-top: 5px; color: #b91c1c; font-size: 11px; }
                .actions { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; padding-top: 12px; }
                .actions button {
                  cursor: pointer; border-radius: 7px; font-size: 12px; font-weight: 600;
                  padding: 8px 10px; border: 1px solid #cbd5e1; background: #ffffff; color: #0f172a;
                  font-family: inherit;
                }
                .actions button:hover { background: #f8fafc; }
                .actions button.primary {
                  background: #0f172a; color: #ffffff; border-color: #0f172a; grid-column: span 2;
                  display: flex; align-items: center; justify-content: center; gap: 8px;
                }
                .actions button.primary:hover { background: #1e293b; }
                .chat-unread-badge {
                  display: inline-flex; align-items: center; justify-content: center;
                  min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px;
                  background: #25d366; color: #052e16; font-size: 11px; font-weight: 800;
                  line-height: 1; box-sizing: border-box;
                }
                .chat-unread-badge[hidden] { display: none; }
                .actions button.danger { color: #b91c1c; border-color: #fecaca; }
                .actions button.danger:hover { background: #fef2f2; }
                @media (max-width: 360px) {
                  .card { width: min(316px, calc(100vw - 24px)); }
                }
                .inl-ec923525 { min-width:0;flex:1; }
                .inl-04c9a60b { color:#475569; }
                .inl-93e6231c { color:#64748b; }
              `)

            const card = document.createElement('div')
            card.className = 'card'

            const topEl = document.createElement('div')
            topEl.className = 'top'

            const avatarSlot = document.createElement('div')
            avatarSlot.className = 'avatar'
            avatarSlot.id = 'avatarSlot'
            if (safeAvatar) {
                const avatarImg = document.createElement('img')
                avatarImg.src = safeAvatar
                avatarImg.referrerPolicy = 'no-referrer'
                avatarImg.alt = nickname
                avatarImg.addEventListener('error', () => {
                    avatarSlot.textContent = initials
                })
                avatarSlot.appendChild(avatarImg)
            } else {
                avatarSlot.textContent = initials
            }

            const identityWrap = document.createElement('div')
            identityWrap.className = 'inl-ec923525'
            const nameEl = document.createElement('p')
            nameEl.className = 'name'
            nameEl.textContent = nickname
            const metaEl = document.createElement('div')
            metaEl.className = 'meta'
            metaEl.textContent = `Block #${s.block} · ${String(s.id || '').slice(0, 12)}...`
            identityWrap.append(nameEl, metaEl)
            topEl.append(avatarSlot, identityWrap)

            const profileSection = document.createElement('div')
            profileSection.className = 'section'
            if (profile.publicEmail) {
                const emailRow = document.createElement('div')
                emailRow.className = 'row'
                emailRow.textContent = profile.publicEmail
                profileSection.appendChild(emailRow)
            }
            if (profile.bio) {
                const bioRow = document.createElement('div')
                bioRow.className = 'row inl-04c9a60b'
                bioRow.textContent = profile.bio
                profileSection.appendChild(bioRow)
            }
            if (linkEntries.length) {
                const linksEl = document.createElement('div')
                linksEl.className = 'links'
                for (const [k, v] of linkEntries) {
                    const anchor = document.createElement('a')
                    anchor.href = v
                    anchor.target = '_blank'
                    anchor.rel = 'noopener noreferrer'
                    anchor.textContent = k
                    linksEl.appendChild(anchor)
                }
                profileSection.appendChild(linksEl)
            } else {
                const verifiedRow = document.createElement('div')
                verifiedRow.className = 'row inl-93e6231c'
                verifiedRow.textContent = 'Identity verified on the blockchain'
                profileSection.appendChild(verifiedRow)
            }

            card.append(topEl, profileSection)

            let pluginFeedbackEl = null
            if (state.pluginMode === 'embedded') {
                const pluginsSection = document.createElement('div')
                pluginsSection.className = 'plugins-section'

                const pluginsHeading = document.createElement('div')
                pluginsHeading.className = 'plugins-heading'
                const headingTitle = document.createElement('span')
                headingTitle.textContent = 'Plugins '
                const countBadge = document.createElement('span')
                countBadge.className = 'plugins-count'
                countBadge.textContent = String(plugins.length)
                headingTitle.appendChild(countBadge)

                const manageBtn = document.createElement('button')
                manageBtn.type = 'button'
                manageBtn.className = 'plugin-manage'
                manageBtn.id = 'btnManagePlugins'
                manageBtn.textContent = 'Add'
                pluginsHeading.append(headingTitle, manageBtn)

                const pluginList = document.createElement('div')
                pluginList.className = 'plugin-list'

                pluginFeedbackEl = document.createElement('div')
                pluginFeedbackEl.className = 'plugin-feedback'
                pluginFeedbackEl.id = 'pluginFeedback'
                pluginFeedbackEl.setAttribute('role', 'status')
                pluginFeedbackEl.setAttribute('aria-live', 'polite')

                if (plugins.length) {
                    plugins.forEach((plugin) => {
                        const manifest = plugin.manifest
                        let iconUrl = ''
                        try {
                            const source = manifest.source || {}
                            const base = source.host === 'cdn.jsdelivr.net'
                                ? `https://cdn.jsdelivr.net${source.path || '/'}`
                                : ''
                            if (base) {
                                const parsedIcon = new URL(String(manifest.icon || ''), base)
                                if (parsedIcon.protocol === 'https:' && parsedIcon.hostname === 'cdn.jsdelivr.net') {
                                    iconUrl = parsedIcon.href
                                }
                            }
                        } catch (_) {}

                        const name = typeof manifest.name === 'string' && manifest.name.trim()
                            ? manifest.name.trim()
                            : plugin.key
                        const description = typeof manifest.description === 'string'
                            ? manifest.description.trim()
                            : ''

                        const row = document.createElement('div')
                        row.className = 'plugin-row'

                        const openBtn = document.createElement('button')
                        openBtn.type = 'button'
                        openBtn.className = 'plugin-item'

                        const iconSpan = document.createElement('span')
                        iconSpan.className = 'plugin-icon'
                        if (iconUrl) {
                            const iconImg = document.createElement('img')
                            iconImg.src = iconUrl
                            iconImg.alt = ''
                            iconImg.loading = 'lazy'
                            iconSpan.appendChild(iconImg)
                        } else {
                            const fallbackSpan = document.createElement('span')
                            fallbackSpan.className = 'plugin-icon-fallback'
                            fallbackSpan.textContent = '▦'
                            iconSpan.appendChild(fallbackSpan)
                        }

                        const copySpan = document.createElement('span')
                        copySpan.className = 'plugin-copy'
                        const pluginNameSpan = document.createElement('span')
                        pluginNameSpan.className = 'plugin-name'
                        pluginNameSpan.textContent = name
                        copySpan.appendChild(pluginNameSpan)
                        if (description) {
                            const pluginDescSpan = document.createElement('span')
                            pluginDescSpan.className = 'plugin-description'
                            pluginDescSpan.textContent = description
                            copySpan.appendChild(pluginDescSpan)
                        }

                        const openArrow = document.createElement('span')
                        openArrow.className = 'plugin-open'
                        openArrow.setAttribute('aria-hidden', 'true')
                        openArrow.textContent = '›'

                        openBtn.append(iconSpan, copySpan, openArrow)
                        openBtn.addEventListener('click', async () => {
                            openBtn.disabled = true
                            pluginFeedbackEl.textContent = 'Opening plugin...'
                            try {
                                await openAuthorizedPlugin(plugin.key)
                                closePopover()
                            } catch (error) {
                                pluginFeedbackEl.textContent = error?.message || 'Could not open the plugin.'
                                openBtn.disabled = false
                            }
                        })

                        const removeBtn = document.createElement('button')
                        removeBtn.type = 'button'
                        removeBtn.className = 'plugin-remove'
                        removeBtn.setAttribute('aria-label', `Uninstall ${name}`)
                        removeBtn.textContent = 'Remove'
                        removeBtn.addEventListener('click', async () => {
                            if (!await showPluginRemovalConfirm(name, shadow)) return
                            removeBtn.disabled = true
                            pluginFeedbackEl.textContent = 'Uninstalling plugin...'
                            try {
                                const sdk = await getPluggedingSdk()
                                await sdk.uninstallPlugin(plugin.key)
                                hostUninstalledPluginKeys = await sdk.getUninstalledPluginKeys()
                                state.session = {
                                    ...state.session,
                                    plugins: (state.session.plugins || []).filter(item => item.key !== plugin.key)
                                }
                                saveSession(state.session)
                                closePopover()
                                openPopover()
                            } catch (error) {
                                pluginFeedbackEl.textContent = error?.message || 'Could not uninstall the plugin.'
                                removeBtn.disabled = false
                            }
                        })

                        row.append(openBtn, removeBtn)
                        pluginList.appendChild(row)
                    })
                } else {
                    const emptyEl = document.createElement('div')
                    emptyEl.className = 'plugin-empty'
                    emptyEl.textContent = 'No plugins installed on this website.'
                    pluginList.appendChild(emptyEl)
                }

                manageBtn.addEventListener('click', async (event) => {
                    const button = event.currentTarget
                    button.disabled = true
                    pluginFeedbackEl.textContent = 'Opening wallet authorization...'
                    try {
                        await AuthChain.managePlugins()
                        closePopover()
                        openPopover()
                    } catch (error) {
                        pluginFeedbackEl.textContent = error?.message || 'Could not update authorized plugins.'
                        button.disabled = false
                    }
                })

                const clearStorageBtn = document.createElement('button')
                clearStorageBtn.type = 'button'
                clearStorageBtn.className = 'plugin-storage-clear'
                clearStorageBtn.textContent = 'Clear plugin storage'
                clearStorageBtn.addEventListener('click', async () => {
                    clearStorageBtn.disabled = true
                    pluginFeedbackEl.textContent = ''
                    try {
                        await AuthChain.clearPluginStorage()
                        clearStorageBtn.disabled = false
                    } catch (error) {
                        pluginFeedbackEl.textContent = error?.message || 'Could not clear plugin storage.'
                        clearStorageBtn.disabled = false
                    }
                })

                pluginsSection.append(pluginsHeading, pluginList, pluginFeedbackEl, clearStorageBtn)
                card.appendChild(pluginsSection)
            }

            const prefSection = document.createElement('div')
            prefSection.className = 'preference-section'
            const prefLabel = document.createElement('label')
            prefLabel.className = 'preference-row'
            prefLabel.htmlFor = 'allowHostChatInvite'
            const prefCopy = document.createElement('span')
            prefCopy.className = 'preference-copy'
            const prefTitle = document.createElement('span')
            prefTitle.className = 'preference-title'
            prefTitle.textContent = 'Chat invitation link'
            const prefDesc = document.createElement('span')
            prefDesc.className = 'preference-description'
            prefDesc.textContent = 'Allow this website to add a link for chat invitations.'
            prefCopy.append(prefTitle, prefDesc)

            const prefCheckbox = document.createElement('input')
            prefCheckbox.type = 'checkbox'
            prefCheckbox.id = 'allowHostChatInvite'
            prefCheckbox.setAttribute('role', 'switch')
            prefCheckbox.checked = chatInviteAllowed

            const prefSwitch = document.createElement('span')
            prefSwitch.className = 'preference-switch'
            prefSwitch.setAttribute('aria-hidden', 'true')
            prefLabel.append(prefCopy, prefCheckbox, prefSwitch)

            const prefFeedback = document.createElement('div')
            prefFeedback.className = 'preference-feedback'
            prefFeedback.id = 'preferenceFeedback'
            prefFeedback.setAttribute('role', 'status')
            prefFeedback.setAttribute('aria-live', 'polite')

            prefSection.append(prefLabel, prefFeedback)
            card.appendChild(prefSection)

            const actionsEl = document.createElement('div')
            actionsEl.className = 'actions'
            const btnOpenChat = document.createElement('button')
            btnOpenChat.type = 'button'
            btnOpenChat.className = 'primary'
            btnOpenChat.id = 'btnOpenChat'
            const chatLabel = document.createElement('span')
            chatLabel.textContent = 'Open P2P Messenger'
            const chatUnreadBadge = document.createElement('span')
            chatUnreadBadge.className = 'chat-unread-badge'
            chatUnreadBadge.id = 'chatUnreadBadge'
            if (state.unreadCount > 0) {
                chatUnreadBadge.setAttribute('aria-label', `${state.unreadCount} unread messages`)
                chatUnreadBadge.textContent = formatUnreadBadge(state.unreadCount)
            } else {
                chatUnreadBadge.hidden = true
            }
            btnOpenChat.append(chatLabel, chatUnreadBadge)

            const btnWallet = document.createElement('button')
            btnWallet.type = 'button'
            btnWallet.id = 'btnWallet'
            btnWallet.textContent = 'Wallet'

            const btnLogout = document.createElement('button')
            btnLogout.type = 'button'
            btnLogout.className = 'danger'
            btnLogout.id = 'btnLogout'
            btnLogout.textContent = 'Sign out'

            actionsEl.append(btnOpenChat, btnWallet, btnLogout)
            card.appendChild(actionsEl)
            shadow.appendChild(card)

            shadow.getElementById('allowHostChatInvite').addEventListener('change', async (event) => {
                const toggle = event.currentTarget
                const feedback = shadow.getElementById('preferenceFeedback')
                const previousValue = !toggle.checked
                toggle.disabled = true
                if (feedback) feedback.textContent = 'Confirming this preference in your wallet...'
                try {
                    const result = await AuthChain.setChatInvitePermission(toggle.checked)
                    state.session = {
                        ...state.session,
                        allowHostChatInvite: result.allowHostChatInvite === true
                    }
                    saveSession(state.session)
                    closePopover()
                    openPopover()
                } catch (error) {
                    toggle.checked = previousValue
                    toggle.disabled = false
                    if (feedback) feedback.textContent = error?.message || 'Could not save this preference.'
                }
            })

            shadow.getElementById('btnOpenChat').addEventListener('click', () => {
                closePopover()
                AuthChain.openChat().catch(() => {})
            })
            shadow.getElementById('btnWallet').addEventListener('click', () => {
                closePopover()
                window.open(`${state.portalUrl}/index.html`, 'authchain_wallet')
            })
            shadow.getElementById('btnLogout').addEventListener('click', () => {
                closePopover()
                AuthChain.logout()
            })

            document.body.appendChild(host)
            state.popoverHost = host
            state.popoverOpen = true
        }

        /**
         * Run the origin-validated popup protocol for login, incremental plugin authorization, signed actions, or plugin installation.
         */
        /**
 * Open the authorization popup and establish its message handshake with the requesting host.
 * @param {*} mode - mode value.
 * @param {*} scopes - scopes value.
 * @param {*} payload - payload value.
 * @param {*} reason - reason value.
 * @param {*} plugin - plugin value.
 * @param {*} excludedPlugins - excludedPlugins value.
 * @param {*} enabled - enabled value.
 */
function openPopupHandshake({ mode, scopes, payload, reason, plugin, excludedPlugins, enabled }) {
            return new Promise(async (resolve, reject) => {
                const portalOrigin = new URL(state.portalUrl, window.location.href).origin
                const nodeHint = await resolveHealthyNode().catch(() => '')
                const query = new URLSearchParams({
                    mode,
                    origin: window.location.origin,
                    node: nodeHint
                })
                if (mode === 'preference') {
                    query.set('enabled', enabled === true ? '1' : '0')
                }
                if (scopes && scopes.length) {
                    query.set('scopes', scopes.join(','))
                }
                if (Array.isArray(excludedPlugins) && excludedPlugins.length) {
                    query.set('excluded', excludedPlugins.join(','))
                }
                if (reason) {
                    query.set('reason', reason)
                }

                const popup = window.open(
                    `${state.portalUrl}/auth.html?${query.toString()}`,
                    'authchain_auth_popup',
                    'width=460,height=680,resizable=yes,scrollbars=yes'
                )
                if (!popup) {
                    reject(new Error('The browser blocked the popup. Allow popups to continue.'))
                    return
                }

                let settled = false
                let pendingChallenge = null

                /**
 * Remove popup-handshake listeners and release temporary popup resources.

 */
const cleanup = () => {
                    window.removeEventListener('message', onMsg)
                    clearInterval(closeTimer)
                }

                const closeTimer = setInterval(() => {
                    if (popup.closed && !settled) {
                        settled = true
                        cleanup()
                        reject(new Error('Authentication cancelled by the user'))
                    }
                }, 300)

                /**
 * Validate and process messages received from the authorization popup.
 * @param {*} event - event value.
 */
const onMsg = async (event) => {
                    if (event.origin !== portalOrigin || event.source !== popup) {
                        return
                    }
                    const msg = event.data
                    if (!msg || typeof msg !== 'object') {
                        return
                    }

                    if (msg.type === 'AUTHCHAIN_POPUP_READY') {
                        if (mode === 'sign') {
                            popup.postMessage({ type: 'AUTHCHAIN_SIGN_CONTEXT_REQUEST' }, portalOrigin)
                        } else if (mode === 'plugin') {
                            popup.postMessage({ type: 'AUTHCHAIN_PLUGIN_REQUEST', plugin }, portalOrigin)
                        }
                        return
                    }

                    if (msg.type === 'AUTHCHAIN_SIGN_CONTEXT') {
                        if (mode !== 'sign' || settled) return
                        try {
                            if (
                                typeof msg.id !== 'string' ||
                                !msg.id ||
                                typeof msg.nodeUrl !== 'string' ||
                                !msg.nodeUrl ||
                                !msg.publicKey ||
                                typeof msg.publicKey.x !== 'string' ||
                                typeof msg.publicKey.y !== 'string'
                            ) {
                                throw new Error('The wallet returned an invalid identity context.')
                            }

                            const previous = state.session || {}
                            const identityChanged = previous.id !== msg.id
                            const session = {
                                ...previous,
                                id: msg.id,
                                block: msg.block,
                                publicKey: {
                                    kty: 'EC',
                                    crv: 'P-256',
                                    x: msg.publicKey.x,
                                    y: msg.publicKey.y
                                },
                                serverUrl: msg.nodeUrl.replace(/\/+$/, ''),
                                profile: msg.profile && typeof msg.profile === 'object' ? msg.profile : {},
                                allowHostChatInvite: msg.allowHostChatInvite === true,
                                ...(identityChanged ? {
                                    token: null,
                                    plugins: [],
                                    profileText: null,
                                    profileSignature: null
                                } : {})
                            }
                            saveSession(session)

                            const signingPayload = typeof payload === 'function'
                                ? await payload(session)
                                : payload

                            popup.postMessage({
                                type: 'AUTHCHAIN_SIGN_REQUEST',
                                payload: signingPayload,
                                reason
                            }, portalOrigin)
                        } catch (err) {
                            popup.postMessage({ type: 'AUTHCHAIN_ERROR', error: err.message }, portalOrigin)
                            if (!settled) {
                                settled = true
                                cleanup()
                                try { popup.close() } catch (_) {}
                                reject(err)
                            }
                        }
                        return
                    }

                    if (msg.type === 'AUTHCHAIN_ERROR') {
                        if (!settled) {
                            settled = true
                            cleanup()
                            try { popup.close() } catch (_) {}

                            if (msg.code === 'HOST_REVOKED') {
                                AuthChain.logout()
                            }

                            const error = new Error(
                                msg.error || msg.message || 'The wallet rejected this operation.'
                            )
                            if (typeof msg.code === 'string' && msg.code) {
                                error.code = msg.code
                            }
                            reject(error)
                        }
                        return
                    }

                    if (msg.type === 'AUTHCHAIN_IDENTITY_READY' && (mode === 'login' || mode === 'plugins')) {
                        try {
                            const coords = extractCanonicalCoords(msg)
                            if (!coords) {
                                throw new Error('Canonical P-256 public key coordinates (x, y) are required.')
                            }
                            const candidates = getNodeCandidates(msg.nodeUrl)
                            let chalData = null
                            let nodeUrl = ''
                            let lastError = null
                            for (const candidate of candidates) {
                                try {
                                    const chalRes = await fetch(`${candidate}/api/auth/challenge`, {
                                        method: 'POST',
                                        headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify({ x: coords.x, y: coords.y })
                                    })
                                    const parsedChal = await chalRes.json()
                                    if (!chalRes.ok) {
                                        throw new Error(parsedChal.error || 'Identity not found on the blockchain')
                                    }
                                    chalData = parsedChal
                                    nodeUrl = candidate
                                    break
                                } catch (err) {
                                    lastError = err
                                }
                            }
                            if (!chalData || !nodeUrl) {
                                throw lastError || new Error('Identity not found on the blockchain')
                            }
                            pendingChallenge = { ...chalData, nodeUrl }
                            popup.postMessage({
                                type: 'AUTHCHAIN_SIGN_CHALLENGE',
                                challengeId: chalData.challengeId,
                                challenge: chalData.challenge
                            }, portalOrigin)
                        } catch (err) {
                            popup.postMessage({ type: 'AUTHCHAIN_ERROR', error: err.message }, portalOrigin)
                            if (!settled) {
                                settled = true
                                cleanup()
                                reject(err)
                            }
                        }
                        return
                    }

                    if (msg.type === 'AUTHCHAIN_LOGIN_SIGNED' && (mode === 'login' || mode === 'plugins')) {
                        try {
                            if (!pendingChallenge) {
                                throw new Error('Challenge has not been initialized')
                            }
                            const verifyRes = await fetch(`${pendingChallenge.nodeUrl}/api/auth/verify`, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({
                                    challengeId: pendingChallenge.challengeId,
                                    signature: msg.signature
                                })
                            })
                            const verifyData = await verifyRes.json()
                            if (!verifyRes.ok || !verifyData.authenticated) {
                                throw new Error(verifyData.error || 'Cryptographic verification failed')
                            }

                            let verifiedProfile = {}
                            if (msg.profileText && msg.profileSignature) {
                                const validProfile = await AuthChainClient.verifyPayload(
                                    verifyData.publicKey,
                                    msg.profileText,
                                    msg.profileSignature
                                )
                                if (!validProfile) {
                                    throw new Error('Invalid profile signature')
                                }
                                const parsedProfile = JSON.parse(msg.profileText)
                                if (parsedProfile.origin !== window.location.origin || parsedProfile.id !== `${verifyData.publicKey.x}.${verifyData.publicKey.y}`) {
                                    throw new Error('The profile package does not match this host or identity.')
                                }
                                verifiedProfile = parsedProfile.profile || {}
                                var allowHostChatInvite = parsedProfile.allowHostChatInvite === true
                                var verifiedPlugins = Array.isArray(parsedProfile.plugins)
                                    ? parsedProfile.plugins.filter(plugin =>
                                        plugin && typeof plugin === 'object' &&
                                        typeof plugin.key === 'string' &&
                                        plugin.manifest && typeof plugin.manifest === 'object' &&
                                        !Array.isArray(plugin.manifest)
                                    ).map(plugin => {
                                        return {
                                            key: plugin.key,
                                            manifest: plugin.manifest,
                                            granted: Array.isArray(plugin.granted)
                                                ? plugin.granted.filter(permission => typeof permission === 'string')
                                                : []
                                        };
                                    })
                                    : []
                            } else {
                                var verifiedPlugins = []
                                var allowHostChatInvite = false
                            }

                            if (mode === 'plugins') {
                                const previousKeys = new Set((state.session?.plugins || []).map(item => item.key));
                                const newlySelected = verifiedPlugins.filter(item => !previousKeys.has(item.key));
                                if (newlySelected.length) {
                                    const pluginSdk = await getPluggedingSdk();
                                    await Promise.all(newlySelected.map(item => pluginSdk.restorePlugin(item.key)));
                                }
                            }
                            try {
                                const pluginSdk = await getPluggedingSdk();
                                hostUninstalledPluginKeys = await pluginSdk.getUninstalledPluginKeys();
                                verifiedPlugins = verifiedPlugins.filter(item => !hostUninstalledPluginKeys.includes(item.key));
                            } catch (_) {}

                            const session = {
                                id: `${verifyData.publicKey.x}.${verifyData.publicKey.y}`,
                                block: verifyData.block,
                                publicKey: verifyData.publicKey,
                                token: verifyData.token,
                                serverUrl: pendingChallenge.nodeUrl,
                                profile: verifiedProfile,
                                profileText: msg.profileText || null,
                                profileSignature: msg.profileSignature || null,
                                plugins: verifiedPlugins,
                                allowHostChatInvite: allowHostChatInvite === true,
                                authenticatedAt: Date.now()
                            }
                            saveSession(session)
                            settled = true
                            cleanup()
                            try { popup.close() } catch (_) {}
                            resolve(session)
                        } catch (err) {
                            if (!settled) {
                                settled = true
                                cleanup()
                                reject(err)
                            }
                        }
                        return
                    }

                    if (msg.type === 'AUTHCHAIN_ACTION_SIGNED' && mode === 'sign') {
                        settled = true
                        cleanup()
                        try { popup.close() } catch (_) {}
                        resolve(msg.result)
                        return
                    }

                    if (msg.type === 'AUTHCHAIN_PLUGIN_RESULT' && mode === 'plugin') {
                        settled = true
                        cleanup()
                        try { popup.close() } catch (_) {}
                        resolve(msg.result)
                        return
                    }

                    if (msg.type === 'AUTHCHAIN_PREFERENCE_RESULT' && mode === 'preference') {
                        settled = true
                        cleanup()
                        try { popup.close() } catch (_) {}
                        if (typeof msg.enabled === 'boolean') {
                            resolve({ allowHostChatInvite: msg.enabled })
                        } else {
                            reject(new Error('Preference change was cancelled.'))
                        }
                        return
                    }

                    if (msg.type === 'AUTHCHAIN_CANCELLED') {
                        if (!settled) {
                            settled = true
                            cleanup()
                            try { popup.close() } catch (_) {}
                            reject(new Error(msg.error || 'Operation cancelled'))
                        }
                    }
                }

                window.addEventListener('message', onMsg)
            })
        }

        /**
         * Remove the shared chat postMessage listener when neither widget iframe nor popup window remains active.
         */
        function cleanupChatMessageListenerIfIdle() {
            const hasActiveWidget = Boolean(state.chatWidgetFrame)
            let hasOpenPopup = false
            try {
                hasOpenPopup = Boolean(state.chatPopupWindow && !state.chatPopupWindow.closed)
            } catch (_) {}
            if (!hasActiveWidget && !hasOpenPopup && state.chatMsgListener && typeof window !== 'undefined') {
                window.removeEventListener('message', state.chatMsgListener)
                state.chatMsgListener = null
            }
        }

        /**
         * Register the origin-validated postMessage listener shared by embedded widget iframes and popup windows.
         */
        function ensureChatMessageListener(portalOrigin) {
            if (typeof window === 'undefined') return
            state.chatWidgetOrigin = portalOrigin
            if (state.chatMsgListener) return

            /**
 * Validate and route chat-widget messages received from the portal window.
 * @param {*} event - event value.
 */
const onChatMsg = (event) => {
                if (event.origin !== state.chatWidgetOrigin) {
                    return
                }
                const fromWidget = Boolean(state.chatWidgetFrame && event.source === state.chatWidgetFrame.contentWindow)
                const fromPopup = Boolean(state.chatPopupWindow && event.source === state.chatPopupWindow)
                if (!fromWidget && !fromPopup) {
                    return
                }
                const msg = event.data
                if (!msg || typeof msg !== 'object') return

                if (msg.type === 'AUTHCHAIN_CHAT_ACTIVE_PEER' && fromWidget) {
                    const peerId = typeof msg.peerId === 'string' ? msg.peerId.trim() : ''
                    state.chatWidgetTargetId = /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/.test(peerId)
                        ? peerId
                        : ''
                    return
                }
                if (msg.type === 'AUTHCHAIN_CHAT_UNREAD') {
                    setUnreadCount(msg.unreadCount)
                    return
                }
                if (msg.type === 'AUTHCHAIN_CHAT_AUTHORIZATION_RESULT') {
                    if (msg.active !== true && (msg.code === 'HOST_REVOKED' || msg.code === 'HOST_NOT_AUTHORIZED')) {
                        AuthChain.logout()
                    }
                    return
                }
                if (msg.type === 'AUTHCHAIN_CHAT_BACKGROUND_UNAVAILABLE') {
                    if (fromWidget && state.chatWidgetBackgroundOnly && !state.chatWidgetOpen) {
                        closeChatWidget({ destroy: true })
                    }
                    return
                }
                if (msg.type === 'AUTHCHAIN_CHAT_POPOUT' && fromWidget) {
                    const targetId = msg.targetId || state.chatWidgetTargetId
                    const popup = openChatPopoutWindow(targetId)
                    if (popup) closeChatWidget()
                } else if (msg.type === 'AUTHCHAIN_CHAT_CLOSE' && fromWidget) {
                    closeChatWidget()
                }
            }
            window.addEventListener('message', onChatMsg)
            state.chatMsgListener = onChatMsg
        }

        /**
         * Open the wallet authorization page for a standalone messenger window.
         * The wallet verifies the host and then redirects this same window to chat.html.
         */
        function openChatPopoutWindow(targetId = '') {
            if (typeof window === 'undefined' || !window.location || !window.location.origin) {
                return null
            }
            const cleanTarget = typeof targetId === 'string' && /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/.test(targetId.trim())
                ? targetId.trim()
                : ''
            const query = new URLSearchParams({
                action: 'chat-popout',
                origin: window.location.origin,
                hostOrigin: window.location.origin
            })
            if (cleanTarget) {
                query.set('to', cleanTarget)
            }
            const authUrl = `${state.portalUrl}/auth.html?${query.toString()}`
            const popup = window.open(authUrl, 'authchain_messenger_popout')
            if (popup) {
                state.chatPopupWindow = popup
                const portalOrigin = new URL(state.portalUrl, window.location.href).origin
                ensureChatMessageListener(portalOrigin)
            }
            return popup
        }

        /**
         * Hide the embedded messenger or fully remove its iframe, host element, and idle listener.
         */
        function closeChatWidget({ destroy = false } = {}) {
            if (destroy) {
                if (state.chatWidgetHost) {
                    state.chatWidgetHost.remove()
                    state.chatWidgetHost = null
                    state.chatWidgetFrame = null
                }
                state.chatWidgetTargetId = ''
                state.chatWidgetBackgroundOnly = false
                cleanupChatMessageListenerIfIdle()
            } else if (state.chatWidgetHost) {
                state.chatWidgetHost.hidden = true
                if (state.chatWidgetFrame && state.chatWidgetOrigin) {
                    try {
                        state.chatWidgetFrame.contentWindow.postMessage(
                            { type: 'AUTHCHAIN_WIDGET_VISIBILITY', visible: false },
                            state.chatWidgetOrigin
                        )
                    } catch (_) {}
                }
            }
            state.chatWidgetOpen = false
        }

        /**
         * Quietly mount a hidden embedded messenger on Blink when authenticated so unread counts stay live.
         */
        function maybeStartBackgroundUnreadMonitor() {
            if (!state.autoConnectUnread || !state.session) return
            if (typeof document === 'undefined') return
            if (!document.body) {
                document.addEventListener('DOMContentLoaded', () => {
                    maybeStartBackgroundUnreadMonitor()
                }, { once: true })
                return
            }
            if (state.chatWidgetHost || state.chatWidgetFrame) return
            try {
                if (state.chatPopupWindow && !state.chatPopupWindow.closed) return
            } catch (_) {}
            openChatWidget('', { background: true })
        }

        /**
         * Create or reveal the embedded messenger widget and synchronize its selected peer.
         */
        function openChatWidget(targetId = '', { background = false } = {}) {
            if (typeof document === 'undefined' || !document.body) {
                return background ? null : openChatPopoutWindow(targetId)
            }
            const cleanTarget = typeof targetId === 'string' && /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/.test(targetId.trim())
                ? targetId.trim()
                : ''
            const portalOrigin = new URL(state.portalUrl, window.location.href).origin

            adoptStyles(document, 'authchain-chat-widget-host', `
                [data-authchain-chat-widget="true"] { display: block; }
                [data-authchain-chat-widget="true"][hidden] { display: none; }
            `)

            if (state.chatWidgetHost && state.chatWidgetFrame && !background && state.chatWidgetBackgroundOnly) {
                closeChatWidget({ destroy: true })
            }

            if (state.chatWidgetHost && state.chatWidgetFrame) {
                if (background) {
                    return state.chatWidgetFrame
                }
                state.chatWidgetHost.hidden = false
                state.chatWidgetOpen = true
                state.chatWidgetBackgroundOnly = false
                ensureChatMessageListener(portalOrigin)
                try {
                    state.chatWidgetFrame.contentWindow.postMessage(
                        { type: 'AUTHCHAIN_WIDGET_VISIBILITY', visible: true },
                        portalOrigin
                    )
                    state.chatWidgetFrame.contentWindow.postMessage(
                        { type: 'AUTHCHAIN_VERIFY_HOST_AUTHORIZATION' },
                        portalOrigin
                    )
                } catch (_) {}
                if (cleanTarget && cleanTarget !== state.chatWidgetTargetId) {
                    state.chatWidgetTargetId = cleanTarget
                    try {
                        state.chatWidgetFrame.contentWindow.postMessage(
                            { type: 'AUTHCHAIN_SELECT_PEER', peerId: cleanTarget },
                            portalOrigin
                        )
                    } catch (_) {}
                }
                return state.chatWidgetFrame
            }

            const query = new URLSearchParams({
                embed: '1',
                hostOrigin: window.location.origin
            })
            if (background) {
                query.set('background', '1')
            }
            if (cleanTarget) {
                query.set('to', cleanTarget)
            }

            const host = document.createElement('div')
            host.setAttribute('data-authchain-chat-widget', 'true')
            host.hidden = Boolean(background)
            const shadow = host.attachShadow({ mode: 'open' })

            adoptStyles(shadow, 'chat-widget', `
                :host { all: initial; font-family: 'Plus Jakarta Sans', system-ui, -apple-system, sans-serif; }
                .shell {
                  position: fixed;
                  right: 20px;
                  bottom: 20px;
                  width: 410px;
                  max-width: calc(100vw - 24px);
                  height: min(620px, calc(100vh - 36px));
                  background: #ffffff;
                  border: 1px solid #cbd5e1;
                  border-radius: 14px;
                  box-shadow: 0 20px 50px rgba(15, 23, 42, 0.25);
                  display: flex;
                  flex-direction: column;
                  overflow: hidden;
                  z-index: 2147483645;
                }
                .bar {
                  height: 44px;
                  background: #008069;
                  color: #ffffff;
                  display: flex;
                  align-items: center;
                  justify-content: space-between;
                  padding: 0 10px 0 14px;
                  flex-shrink: 0;
                  user-select: none;
                }
                .title {
                  font-size: 14px;
                  font-weight: 700;
                  letter-spacing: -0.01em;
                }
                .actions {
                  display: flex;
                  align-items: center;
                  gap: 4px;
                }
                .icon-btn {
                  width: 32px;
                  height: 32px;
                  border: none;
                  border-radius: 8px;
                  background: transparent;
                  color: #ffffff;
                  cursor: pointer;
                  display: inline-flex;
                  align-items: center;
                  justify-content: center;
                  padding: 0;
                }
                .icon-btn:hover {
                  background: rgba(255, 255, 255, 0.16);
                }
                .frame {
                  flex: 1;
                  width: 100%;
                  border: none;
                  background: #efeae2;
                  display: block;
                }
                @media (max-width: 720px) {
                  .shell {
                    inset: 0;
                    right: 0;
                    bottom: 0;
                    width: 100%;
                    max-width: 100%;
                    height: 100dvh;
                    border-radius: 0;
                    border: none;
                  }
                }
            `)

            const shell = document.createElement('div')
            shell.className = 'shell'

            const bar = document.createElement('div')
            bar.className = 'bar'

            const title = document.createElement('span')
            title.className = 'title'
            title.textContent = 'Messages'

            const actions = document.createElement('div')
            actions.className = 'actions'

            const popoutBtn = document.createElement('button')
            popoutBtn.type = 'button'
            popoutBtn.className = 'icon-btn'
            popoutBtn.title = 'Open in a new tab'
            popoutBtn.setAttribute('aria-label', 'Open in a new tab')
            popoutBtn.textContent = '↗'
            popoutBtn.addEventListener('click', () => {
                const popup = openChatPopoutWindow(state.chatWidgetTargetId)
                if (popup) closeChatWidget()
            })

            const closeBtn = document.createElement('button')
            closeBtn.type = 'button'
            closeBtn.className = 'icon-btn'
            closeBtn.title = 'Close chat'
            closeBtn.setAttribute('aria-label', 'Close chat')
            closeBtn.textContent = '✕'
            closeBtn.addEventListener('click', () => closeChatWidget())

            actions.appendChild(popoutBtn)
            actions.appendChild(closeBtn)
            bar.appendChild(title)
            bar.appendChild(actions)

            const iframe = document.createElement('iframe')
            iframe.className = 'frame'
            iframe.title = 'AuthChainJS Messenger'
            iframe.setAttribute('allow', 'microphone; camera; storage-access')
            iframe.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin')
            iframe.src = `${state.portalUrl}/chat.html?${query.toString()}`

            shell.appendChild(bar)
            shell.appendChild(iframe)
            shadow.appendChild(shell)

            ensureChatMessageListener(portalOrigin)

            document.body.appendChild(host)
            state.chatWidgetHost = host
            state.chatWidgetFrame = iframe
            state.chatWidgetOpen = !background
            state.chatWidgetBackgroundOnly = Boolean(background)
            state.chatWidgetTargetId = cleanTarget
            return iframe
        }

        if (typeof document !== 'undefined') {
            document.addEventListener('click', (e) => {
                if (!state.popoverOpen) return
                const insidePopover = state.popoverHost && (e.target === state.popoverHost || state.popoverHost.contains(e.target))
                const insideTarget = state.targetEl && (e.target === state.targetEl || state.targetEl.contains(e.target))
                if (!insidePopover && !insideTarget) {
                    closePopover()
                }
            })
            document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape') {
                    if (state.popoverOpen) {
                        closePopover()
                    } else if (state.chatWidgetOpen) {
                        closeChatWidget()
                    }
                }
            })
        }

        return {
            version: SDK_VERSION,
            DEFAULT_BACKBONE_URL,

            /**
             * Initialize the SDK, configure the portal and node list, restore a saved session, and optionally bind an authentication trigger element.
             * 
             * @param {object} [options] - SDK initialization options.
             * @param {string} [options.portalUrl] - Base URL of the AuthChainJS portal.
             * @param {string[]} [options.nodes] - Preferred AuthChainJS node URLs.
             * @param {string} [options.serverUrl] - Legacy single-node option used when nodes is not supplied.
             * @param {string[]} [options.scopes] - Profile scopes requested during login.
             * @param {'embedded'|'headless'} [options.pluginMode='embedded'] - Whether the Wallet renders its plugin list or leaves plugin presentation to the host.
             * @param {string} [options.storageKey] - localStorage key used for the host session.
             * @param {string|Element} [options.target] - Selector or element that opens the identity popover.
             * @param {(session: object|null) => void} [options.onAuthChange] - Callback invoked with the current session.
             * @returns {object|null} The restored session, or null when no session exists.
             */
            init(options = {}) {
                state.pluginMode = options.pluginMode === 'headless' ? 'headless' : 'embedded'
                if (options.portalUrl) {
                    state.portalUrl = String(options.portalUrl).replace(/\/+$/, '')
                }
                const customNodes = Array.isArray(options.nodes)
                    ? options.nodes.filter(Boolean)
                    : (options.serverUrl ? [options.serverUrl] : [])
                state.nodes = Array.from(new Set([...customNodes, DEFAULT_BACKBONE_URL]))
                if (Array.isArray(options.scopes)) {
                    state.scopes = options.scopes.slice()
                }
                if (options.storageKey) {
                    state.storageKey = String(options.storageKey)
                }
                if (typeof options.onAuthChange === 'function') {
                    state.listeners.add(options.onAuthChange)
                }
                if (typeof options.onUnreadChange === 'function') {
                    state.unreadListeners.add(options.onUnreadChange)
                }
                if (typeof options.autoConnectUnread === 'boolean') {
                    state.autoConnectUnread = options.autoConnectUnread
                }

                loadSession()

                if (typeof document !== 'undefined' && options.target) {
                    const el = typeof options.target === 'string'
                        ? document.querySelector(options.target)
                        : options.target
                    // Ignore the target when the selector does not resolve to an event-capable element.
                    if (el && typeof el.addEventListener === 'function') {
                        state.targetEl = el
                        syncTargetState()
                        if (!boundTargets.has(el)) {
                            boundTargets.add(el)
                            el.addEventListener('click', (ev) => {
                                ev.preventDefault()
                                if (state.session) {
                                    if (state.popoverOpen) {
                                        closePopover()
                                    } else {
                                        openPopover()
                                    }
                                } else {
                                    AuthChain.login().catch(() => {})
                                }
                            })
                        }
                    }
                }

                if (typeof options.onAuthChange === 'function') {
                    options.onAuthChange(state.session)
                }
                if (typeof options.onUnreadChange === 'function') {
                    options.onUnreadChange(state.unreadCount)
                }
                return state.session
            },

            /**
             * Return the current in-memory session or load it from localStorage.
             * 
             * @returns {object|null} The authenticated session, or null.
             */
            getSession() {
                return state.session || loadSession()
            },

            /**
             * Open one of the plugins authorized in the current host session.
             *
             * @param {string} pluginId - The plugin key from getSession().plugins.
             * @returns {Promise<*>} Resolves with the Pluggeding SDK result.
             */
            openPlugin(pluginId) {
                return openAuthorizedPlugin(pluginId).then(result => {
                    closePopover()
                    return result
                })
            },

            /**
             * Return the total number of unread messages reported by the messenger.
             *
             * @returns {number} Non-negative count of unread messages.
             */
            getUnreadCount() {
                return state.unreadCount
            },

            /**
             * Subscribe to unread message count updates. Invoked immediately with the current count.
             *
             * @param {(count: number) => void} cb - Unread-count callback.
             * @returns {() => boolean} A function that removes this callback.
             */
            onUnreadChange(cb) {
                if (typeof cb === 'function') {
                    state.unreadListeners.add(cb)
                    cb(state.unreadCount)
                }
                return () => state.unreadListeners.delete(cb)
            },

            /**
             * Subscribe to authentication state changes. The callback is invoked immediately with the current session.
             * 
             * @param {(session: object|null) => void} cb - Session-change callback.
             * @returns {() => boolean} A function that removes this callback from the listener set.
             */
            onAuthChange(cb) {
                if (typeof cb === 'function') {
                    state.listeners.add(cb)
                    cb(AuthChain.getSession())
                }
                return () => state.listeners.delete(cb)
            },

            /**
             * Start the popup authentication flow and request the configured or supplied profile scopes.
             * 
             * @param {object} [opts] - Login options.
             * @param {string[]} [opts.scopes] - Profile scopes to request from the wallet.
             * @returns {Promise<object>} Resolves with the verified session after the wallet signs the challenge.
             */
            login(opts = {}) {
                const scopes = Array.isArray(opts.scopes) ? opts.scopes : state.scopes
                return openPopupHandshake({ mode: 'login', scopes })
            },

            /**
             * Confirm and permanently clear this website's Pluggeding storage and authorized plugin list.
             *
             * @param {object} [options={}] - Confirmation dialog options.
             * @param {object} [options.translations] - Optional title, description, cancel, and confirm translations.
             * @returns {Promise<boolean>} False when cancelled; true after deletion completes and reload is requested.
             * @throws {Error} If the Pluggeding SDK cannot be loaded or its database cannot be deleted.
             */
            async clearPluginStorage(options = {}) {
                const confirmed = await showPluginStorageClearConfirm(options)
                if (!confirmed) return false

                const pluginSdk = await getPluggedingSdk()
                closePopover()

                const session = state.session || loadSession()
                if (session) {
                    saveSession({
                        ...session,
                        plugins: []
                    })
                }
                hostUninstalledPluginKeys = []

                await pluginSdk.eraseAll()
                window.location.reload()
                return true
            },

            /**
             * Open the wallet's incremental plugin-authorization flow for this website.
             * 
             * @returns {Promise<object>} Resolves with the updated authenticated session and authorized plugin list.
             */
            async managePlugins() {
                await refreshHostPluginState()
                return openPopupHandshake({
                    mode: 'plugins',
                    scopes: ['plugins'],
                    excludedPlugins: hostUninstalledPluginKeys
                })
            },

            /**
             * Clear the host session, close the identity popover, and destroy the embedded messenger widget.
             */
            logout() {
                closePopover()
                state.chatPopupWindow = null
                closeChatWidget({ destroy: true })
                setUnreadCount(0)
                saveSession(null)
            },

            /**
             * Ask the wallet to sign an application-defined payload and return the signed result.
             * 
             * @param {*} payload - Data to serialize and sign, or a callback receiving the refreshed wallet session.
             * @param {object} [opts] - Signing options.
             * @param {string} [opts.reason] - Human-readable reason shown in the wallet confirmation view.
             * @returns {Promise<object>} Resolves with the identity, payload text, signature, and signed profile package.
             */
            signAction(payload, opts = {}) {
                return openPopupHandshake({
                    mode: 'sign',
                    payload,
                    reason: opts.reason || 'Sign cryptographic action'
                })
            },

            /**
             * Ask the wallet to approve and save a plugin descriptor in its local plugin list.
             * 
             * @param {object} pluginDescriptor - Plugin manifest and origin information presented for approval.
             * @returns {Promise<object>} Resolves with the plugin installation result.
             */
            requestPluginInstall(pluginDescriptor) {
                return openPopupHandshake({
                    mode: 'plugin',
                    plugin: pluginDescriptor
                })
            },

            /**
             * Ask the wallet to confirm and persist whether this host may add chat invitation links.
             *
             * @param {boolean} enabled - Whether the host may add chat invitation links.
             * @returns {Promise<{allowHostChatInvite: boolean}>} The saved wallet preference.
             */
            setChatInvitePermission(enabled) {
                return openPopupHandshake({ mode: 'preference', enabled: enabled === true })
            },

            /**
             * Open the P2P messenger as an embedded widget or a separate popup window.
             *
             * @param {string} [targetId] - Optional canonical `x.y` identity ID to open directly.
             * @param {object} [opts] - Messenger display options.
             * @param {boolean} [opts.popup=false] - Open a separate window instead of the embedded widget.
             * @returns {Promise<HTMLIFrameElement|Window>} Resolves when the messenger surface is opened. Embedded authorization is checked inside the messenger after storage access.
             */
            openChat(targetId = '', opts = {}) {
                if (state.chatOpenPromise) {
                    return state.chatOpenPromise
                }

                const isFirefox = typeof navigator !== 'undefined'
                    && /(?:Firefox|FxiOS)\//i.test(navigator.userAgent || '')
                if (isFirefox) {
                    const chatWindow = window.open(`${state.portalUrl}/chat.html`, '_blank')
                    if (!chatWindow) {
                        const error = new Error('The browser could not open the messenger tab.')
                        error.code = 'AUTHCHAIN_POPUP_BLOCKED'
                        return Promise.reject(error)
                    }
                    return Promise.resolve(chatWindow)
                }

                if (!state.session) {
                    loadSession()
                }
                if (!state.session) {
                    const error = new Error('An active AuthChainJS session is required before opening the messenger.')
                    error.code = 'AUTHCHAIN_SESSION_REQUIRED'
                    return Promise.reject(error)
                }

                const usePopup = Boolean(
                    (opts && opts.popup === true) ||
                    typeof document === 'undefined' ||
                    !document.body
                )
                let surface
                if (usePopup) {
                    surface = openChatPopoutWindow(targetId)
                    if (!surface) {
                        const error = new Error('The browser could not open the messenger window.')
                        error.code = 'AUTHCHAIN_POPUP_BLOCKED'
                        return Promise.reject(error)
                    }
                } else {
                    surface = openChatWidget(targetId)
                }

                state.chatOpenPromise = Promise.resolve(surface).finally(() => {
                    state.chatOpenPromise = null
                })
                return state.chatOpenPromise
            },

            /**
             * Hide the embedded messenger or destroy it and remove its event listener.
             * 
             * @param {object} [opts] - Widget teardown options.
             * @param {boolean} [opts.destroy=false] - When true, remove the widget and its message listener.
             */
            closeChat(opts = {}) {
                closeChatWidget(opts)
            },

            /**
             * Open the AuthChainJS wallet portal in a named browser window.
             * 
             * @returns {Window|null} The opened window, or null when blocked by the browser.
             */
            openWallet() {
                return window.open(`${state.portalUrl}/index.html`, 'authchain_wallet')
            },

            /**
             * Resolve an AuthChainJS node, preferring the supplied URL when available.
             * 
             * @param {string} [preferred] - Preferred node URL.
             * @returns {Promise<string>} The selected node base URL.
             */
            async resolveNode(preferred) {
                return resolveHealthyNode(preferred)
            },

            /**
             * Fetch an identity's public key from a node and verify a payload signature.
             * 
             * @param {string} [serverUrl] - Node base URL; a configured node is selected when omitted.
             * @param {object} data - Verification request.
             * @param {string} [data.id] - Canonical `x.y` AuthChain identity ID whose public key should be retrieved.
             * @param {string} [data.x] - Public key x coordinate.
             * @param {string} [data.y] - Public key y coordinate.
             * @param {*} data.payload - Original payload or exact text that was signed.
             * @param {string} data.signature - Base64URL-encoded ECDSA signature.
             * @returns {Promise<{valid: boolean, identity?: object, error?: string}>} Verification status and public identity data when found.
             */
            async verifySignedData(serverUrl, { id, x, y, payload, signature }) {
                const coords = extractCanonicalCoords({ id, x, y })
                if (!coords) {
                    return { valid: false, error: 'Canonical x.y identity ID is required' }
                }
                const base = (serverUrl || await resolveHealthyNode()).replace(/\/+$/, '')
                const res = await fetch(`${base}/api/keys/${encodeURIComponent(coords.id)}`)
                if (!res.ok) {
                    return { valid: false, error: 'Public key not found on the blockchain' }
                }
                const keyData = await res.json()
                const valid = await AuthChainClient.verifyPayload(keyData.publicKey, payload, signature)
                return { valid, identity: keyData }
            }
        }
    })()

    return { AuthChainClient, AuthChain }
})()

export const AuthChainClient = exported.AuthChainClient
export const AuthChain = exported.AuthChain
