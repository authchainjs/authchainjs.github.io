/**
 * @file WebPush.mjs
 * @description Web Push in the browser: aes128gcm payload encryption (RFC 8291) and VAPID (RFC 8292) with WebCrypto.
 *              Requires a proxy because push services do not accept direct browser requests.
 * @see  Push API - W3C                       - [https://w3c.github.io/push-api/]
 * @see  RFC 8291 - Message Encryption        - [https://datatracker.ietf.org/doc/html/rfc8291]
 * @see  RFC 8292 - VAPID                     - [https://datatracker.ietf.org/doc/html/rfc8292]
 * @license The MIT License (MIT) - [https://github.com/subversivo58/subversivo58.github.io/blob/master/LICENSE]
 * @copyright Copyright (c) 2010-2026 Lauro Moraes - [https://github.com/subversivo58]
 * @version 0.2.0 [development stage]
 */
import {
    bytesToBase64Url,
    base64UrlToBytes
} from './Base64.mjs';

const DEFAULT_TTL = 2419200;                       // 28 days
const DEFAULT_EXPIRATION_SECONDS = 12 * 60 * 60;   // 12 hours
const MAX_EXPIRATION_SECONDS = 24 * 60 * 60;       // RFC 8292 limit
const RECORD_SIZE = 4096;                          // rs written in the aes128gcm header
const TAG_LENGTH = 16;                             // AES-GCM tag
const DELIMITER_LENGTH = 1;                        // 0x02, last-record padding delimiter
const URGENCY_VALUES = ['very-low', 'low', 'normal', 'high'];

/** Largest payload (bytes, before encryption) that fits in a single record. */
export const MAX_PAYLOAD_BYTES = RECORD_SIZE - TAG_LENGTH - DELIMITER_LENGTH;

// ---------- helpers ----------

/**
 * Concatenate multiple Uint8Array segments into a single buffer.
 * @private
 * @param {...Uint8Array} arrays - Byte slices to concatenate.
 * @return {Uint8Array} Combined byte array.
 */
function concatBytes(...arrays) {
    const total = arrays.reduce((n, a) => n + a.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const a of arrays) { out.set(a, off); off += a.length; }
    return out;
}

/**
 * Encode a UTF-8 string into bytes.
 * @private
 * @param {string} str - Input string.
 * @return {Uint8Array} UTF-8 encoded bytes.
 */
function utf8(str) { return new TextEncoder().encode(str); }

/**
 * Normalize a push payload to a string or null.
 * @private
 * @param {string|Object|null|undefined} payload - Raw push payload.
 * @return {string|null} Serialized string payload or null when empty.
 */
function normalizePayload(payload) {
    if (payload == null) return null;
    if (typeof payload === 'string') return payload;
    if (typeof payload === 'object') return JSON.stringify(payload);
    throw new Error('payload must be a string, object, or null.');
}

/**
 * Validates an uncompressed P-256 public key (65 bytes, leading 0x04).
 * @private
 * @param {string} publicKeyB64u
 * @return {Uint8Array}
 */
function decodeVapidPublicKey(publicKeyB64u) {
    if (!publicKeyB64u || typeof publicKeyB64u !== 'string') throw new Error('publicKey must be string.');
    const bytes = base64UrlToBytes(publicKeyB64u);
    if (bytes.length !== 65 || bytes[0] !== 0x04) throw new Error('publicKey must be 65 bytes, uncompressed (0x04 prefix).');
    return bytes;
}

// ---------- VAPID keys ----------

/**
 * Generates a VAPID key pair (ECDSA P-256).
 * The private key is returned as a value so it can be encrypted and stored. Keep it encrypted at rest,
 * and import it with `importVapidPrivateKey` (non-extractable) for signing.
 * @return {Promise<{publicKey: string, privateKey: string}>} Keys in Base64URL format.
 */
export async function generateVAPIDKeys() {
    const kp = await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' },
        true,
        ['sign', 'verify']
    );
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
    return { publicKey: bytesToBase64Url(raw), privateKey: jwk.d };
}

/**
 * Imports a VAPID private key as a non-extractable CryptoKey usable only for signing.
 * The public key is needed because JWK import requires the x and y coordinates.
 * @param {string} privateKeyB64u - Private scalar `d`, Base64URL, 32 bytes.
 * @param {string} publicKeyB64u  - Public key, Base64URL, 65 bytes.
 * @return {Promise<CryptoKey>}
 */
export async function importVapidPrivateKey(privateKeyB64u, publicKeyB64u) {
    if (!privateKeyB64u || typeof privateKeyB64u !== 'string') throw new Error('privateKey must be string.');
    if (base64UrlToBytes(privateKeyB64u).length !== 32) throw new Error('privateKey must be 32 bytes.');
    const pub = decodeVapidPublicKey(publicKeyB64u);
    return crypto.subtle.importKey(
        'jwk',
        {
            kty: 'EC',
            crv: 'P-256',
            d: privateKeyB64u,
            x: bytesToBase64Url(pub.subarray(1, 33)),
            y: bytesToBase64Url(pub.subarray(33, 65))
        },
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['sign']
    );
}

/**
 * Accepts either a CryptoKey (preferred) or a Base64URL private key string and returns a signing CryptoKey.
 * @private
 * @param {CryptoKey|string} privateKey
 * @param {string} publicKeyB64u
 * @return {Promise<CryptoKey>}
 */
async function resolveVapidKey(privateKey, publicKeyB64u) {
    if (typeof CryptoKey !== 'undefined' && privateKey instanceof CryptoKey) {
        if (privateKey.type !== 'private'
            || privateKey.algorithm.name !== 'ECDSA'
            || privateKey.algorithm.namedCurve !== 'P-256'
            || !privateKey.usages.includes('sign')) {
            throw new Error('privateKey must be an ECDSA P-256 private CryptoKey with sign usage.');
        }
        return privateKey;
    }
    if (typeof privateKey === 'string') return importVapidPrivateKey(privateKey, publicKeyB64u);
    throw new Error('privateKey must be a CryptoKey or a Base64URL string.');
}

// ---------- VAPID JWT (ES256) ----------

/**
 * Extract the origin (`protocol//host`) used as the VAPID JWT audience from a push endpoint URL.
 * @private
 * @param {string} endpoint - Push subscription endpoint URL.
 * @return {string} Origin string.
 */
function audienceFromEndpoint(endpoint) {
    const u = new URL(endpoint);
    return u.protocol + '//' + u.host;
}

/**
 * Builds the VAPID JWT used to authenticate with the push service.
 * @private
 * @param {string} audience      - Origin of the push service.
 * @param {string} subject       - Contact URI, such as mailto: or https:.
 * @param {string} publicKeyB64u
 * @param {CryptoKey|string} privateKey
 * @param {number} [expiration]  - Unix time in seconds. Must be within 24 hours.
 * @return {Promise<string>}
 */
async function buildVapidJwt(audience, subject, publicKeyB64u, privateKey, expiration) {
    if (!audience) throw new Error('No audience for VAPID.');
    if (!subject || typeof subject !== 'string') throw new Error('No subject set.');
    decodeVapidPublicKey(publicKeyB64u);

    const now = Math.floor(Date.now() / 1000);
    if (expiration == null) {
        expiration = now + DEFAULT_EXPIRATION_SECONDS;
    } else {
        if (!Number.isInteger(expiration) || expiration < 0) throw new Error('Invalid expiration.');
        if (expiration > now + MAX_EXPIRATION_SECONDS) throw new Error('Expiration > 24h.');
    }

    const header = { typ: 'JWT', alg: 'ES256' };
    const payload = { aud: audience, exp: expiration, sub: subject };
    const signingInput = bytesToBase64Url(utf8(JSON.stringify(header))) + '.' +
        bytesToBase64Url(utf8(JSON.stringify(payload)));

    const key = await resolveVapidKey(privateKey, publicKeyB64u);
    // WebCrypto returns the raw r||s signature, which is the format JWT ES256 requires.
    const sig = new Uint8Array(await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' }, key, utf8(signingInput)
    ));
    return signingInput + '.' + bytesToBase64Url(sig);
}

// ---------- Payload encryption (RFC 8291 / aes128gcm) ----------

/**
 * Derives a key with HKDF (SHA-256).
 * @private
 */
async function hkdf(salt, ikm, info, length) {
    const baseKey = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
        { name: 'HKDF', hash: 'SHA-256', salt, info }, baseKey, length * 8
    );
    return new Uint8Array(bits);
}

/**
 * Encrypts a payload for a subscription using aes128gcm (RFC 8291), single record.
 * @private
 * @param {Object} subscription - Subscription with endpoint and keys (p256dh and auth).
 * @param {string} payloadString
 * @return {Promise<Uint8Array>} Body bytes (header followed by ciphertext).
 * @throws {RangeError} If the payload is larger than MAX_PAYLOAD_BYTES.
 */
async function encryptPayload(subscription, payloadString) {
    if (!subscription || !subscription.endpoint) throw new Error('subscription.endpoint required.');
    if (!subscription.keys || !subscription.keys.p256dh || !subscription.keys.auth) {
        throw new Error('subscription.keys.p256dh and .auth required.');
    }

    const plaintext = concatBytes(utf8(payloadString), new Uint8Array([0x02]));
    if (plaintext.length + TAG_LENGTH > RECORD_SIZE) {
        throw new RangeError('Payload exceeds ' + MAX_PAYLOAD_BYTES + ' bytes.');
    }

    const uaPublic = base64UrlToBytes(subscription.keys.p256dh);
    if (uaPublic.length !== 65) throw new Error('p256dh must be 65 bytes.');
    const authSecret = base64UrlToBytes(subscription.keys.auth);
    if (authSecret.length < 16) throw new Error('auth must be >= 16 bytes.');

    const asKeyPair = await crypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']
    );
    const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', asKeyPair.publicKey));
    const uaPublicKey = await crypto.subtle.importKey(
        'raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []
    );
    const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits(
        { name: 'ECDH', public: uaPublicKey }, asKeyPair.privateKey, 256
    ));

    const salt = crypto.getRandomValues(new Uint8Array(16));

    const prkKey = await crypto.subtle.importKey('raw', ecdhSecret, 'HKDF', false, ['deriveBits']);
    const ikm = new Uint8Array(await crypto.subtle.deriveBits(
        { name: 'HKDF', hash: 'SHA-256', salt: authSecret,
            info: concatBytes(utf8('WebPush: info\0'), uaPublic, asPublic) },
        prkKey, 256
    ));

    const cek = await hkdf(salt, ikm, utf8('Content-Encoding: aes128gcm\0'), 16);
    const nonce = await hkdf(salt, ikm, utf8('Content-Encoding: nonce\0'), 12);

    const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce, tagLength: TAG_LENGTH * 8 }, aesKey, plaintext
    ));

    // Header: salt (16) | rs (4, record size) | idlen (1) | keyid = sender public key (65)
    const rs = new Uint8Array(4);
    new DataView(rs.buffer).setUint32(0, RECORD_SIZE, false);
    const idlen = new Uint8Array([asPublic.length]);
    return concatBytes(salt, rs, idlen, asPublic, ciphertext);
}

// ---------- WebPushError ----------

/**
 * Error thrown when the push proxy or push service responds with a non-2xx HTTP status code.
 */
export class WebPushError extends Error {
    /**
     * @param {string} message
     * @param {number} statusCode - HTTP status code.
     * @param {Object} headers
     * @param {*} body
     * @param {string} endpoint
     */
    constructor(message, statusCode, headers, body, endpoint) {
        super(message);
        this.name = 'WebPushError';
        this.statusCode = statusCode;
        this.headers = headers;
        this.body = body;
        this.endpoint = endpoint;
    }
}

// ---------- WebPush ----------

/**
 * Browser Web Push client implementing RFC 8291 payload encryption and RFC 8292 VAPID signing.
 */
export class WebPush {
    /**
     * @param {string} proxy - Proxy base URL.
     * @param {Object} [options]
     * @param {Object} [options.analytics] - Optional object with trackError(category, error).
     * @throws {Error} If the proxy URL is not a non-empty string.
     * @description The proxy is required because push services do not accept requests made directly from the browser.
     */
    constructor(proxy, { analytics = null } = {}) {
        if (typeof proxy !== 'string' || proxy.length === 0) {
            throw new Error('WebPush constructor requires a proxy URL string.');
        }
        this._proxy = proxy.replace(/\/$/, '');
        this._vapidDetails = null;
        this._analytics = analytics || null;
    }

    /**
     * Sets the VAPID details used to sign requests. Asynchronous because a Base64URL private key is imported here.
     * Pass a CryptoKey to keep the private key non-extractable.
     * @param {string|null} subject - Contact URI. Pass null as the only argument to remove the details.
     * @param {string} publicKey    - Base64URL, 65 bytes.
     * @param {CryptoKey|string} privateKey
     * @return {Promise<void>}
     * @throws {Error} If a value is invalid.
     */
    async setVapidDetails(subject, publicKey, privateKey) {
        if (arguments.length === 1 && subject === null) { this._vapidDetails = null; return; }
        if (!subject || typeof subject !== 'string') throw new Error('subject must be string.');
        decodeVapidPublicKey(publicKey);
        const key = await resolveVapidKey(privateKey, publicKey);
        this._vapidDetails = { subject, publicKey, key };
    }

    /**
     * Encrypts a payload for a subscription.
     * @param {Object} subscription
     * @param {string|Object} payload
     * @return {Promise<Uint8Array>}
     */
    async encrypt(subscription, payload) {
        return encryptPayload(subscription, normalizePayload(payload));
    }

    /**
     * Returns the VAPID Authorization header for a request.
     * @param {string} audience
     * @param {string} subject
     * @param {string} publicKey
     * @param {CryptoKey|string} privateKey
     * @param {number} [expiration]
     * @return {Promise<{Authorization: string}>}
     */
    async getVapidHeaders(audience, subject, publicKey, privateKey, expiration) {
        const jwt = await buildVapidJwt(audience, subject, publicKey, privateKey, expiration);
        return { Authorization: 'vapid t=' + jwt + ', k=' + publicKey };
    }

    /**
     * Builds the URL, headers and body of a push request.
     * @param {Object} subscription
     * @param {string|Object|null} payload
     * @param {Object} [options={}]
     * @param {Object} [options.vapidDetails] - Overrides the instance VAPID details ({ subject, publicKey, key } or { subject, publicKey, privateKey }).
     * @param {number} [options.TTL]          - Seconds the push service keeps the message (default 28 days).
     * @param {string} [options.urgency]      - 'very-low', 'low', 'normal' or 'high'.
     * @param {string} [options.topic]        - Up to 32 URL-safe Base64 characters; replaces pending messages with the same topic.
     * @param {number} [options.expiration]   - VAPID JWT expiration (Unix seconds, within 24 hours).
     * @param {Object} [options.headers]      - Extra headers.
     * @return {Promise<Object>}
     * @throws {Error} If the subscription has no endpoint or an option is invalid.
     */
    async generateRequestDetails(subscription, payload, options = {}) {
        if (!subscription || !subscription.endpoint) throw new Error('subscription.endpoint required.');
        const endpoint = subscription.endpoint;

        const ttl = options.TTL ?? DEFAULT_TTL;
        if (!Number.isInteger(ttl) || ttl < 0) throw new Error('TTL must be a non-negative integer.');

        const headers = { TTL: String(ttl), ...(options.headers || {}) };

        if (options.urgency != null) {
            if (!URGENCY_VALUES.includes(options.urgency)) throw new Error('urgency must be one of ' + URGENCY_VALUES.join(', ') + '.');
            headers.Urgency = options.urgency;
        }
        if (options.topic != null) {
            if (typeof options.topic !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(options.topic)) {
                throw new Error('topic must be 1 to 32 URL-safe Base64 characters.');
            }
            headers.Topic = options.topic;
        }

        let body = null;
        if (payload != null) {
            if (!subscription.keys || !subscription.keys.p256dh || !subscription.keys.auth) {
                throw new Error('subscription.keys required for payload.');
            }
            body = await encryptPayload(subscription, normalizePayload(payload));
            headers['Content-Encoding'] = 'aes128gcm';
            headers['Content-Type'] = 'application/octet-stream';
        }

        const vapid = options.vapidDetails || this._vapidDetails;
        if (vapid) {
            const key = vapid.key ?? await resolveVapidKey(vapid.privateKey, vapid.publicKey);
            const jwt = await buildVapidJwt(
                audienceFromEndpoint(endpoint), vapid.subject, vapid.publicKey, key, options.expiration
            );
            headers.Authorization = 'vapid t=' + jwt + ', k=' + vapid.publicKey;
        }

        // Proxy format: <proxy>/<push endpoint>. The proxy must accept this exact form.
        const finalEndpoint = this._proxy + '/' + endpoint;

        return { method: 'POST', endpoint: finalEndpoint, originalEndpoint: endpoint, headers, body };
    }

    /**
     * Sends a push notification through the proxy.
     * @param {Object} subscription
     * @param {string|Object|null} payload
     * @param {Object} [options={}] - See generateRequestDetails.
     * @return {Promise<{statusCode: number, body: string, headers: Object}>}
     * @throws {WebPushError} If the push service answers with a non-2xx status.
     */
    async sendNotification(subscription, payload, options = {}) {
        try {
            const details = await this.generateRequestDetails(subscription, payload, options);

            const resp = await fetch(details.endpoint, {
                method: details.method,
                headers: details.headers,
                body: details.body || undefined,
                mode: 'cors',
                credentials: 'omit',
            });

            const text = await resp.text().catch(() => '');
            if (resp.status < 200 || resp.status > 299) {
                throw new WebPushError(
                    'Unexpected response code',
                    resp.status,
                    Object.fromEntries(resp.headers.entries()),
                    text,
                    details.originalEndpoint
                );
            }
            return { statusCode: resp.status, body: text, headers: Object.fromEntries(resp.headers.entries()) };
        } catch (error) {
            this._analytics?.trackError?.('web-push', error)?.catch?.(() => {});
            throw error;
        }
    }
}

export default WebPush;
