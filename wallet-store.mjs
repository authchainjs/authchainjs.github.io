/**
 * @file wallet-store.mjs
 * @description Wallet data normalization, profile authorization, local persistence, and messenger IndexedDB storage.
 * @license The MIT License (MIT) - [https://github.com/authchainjs/authchainjs.github.io/blob/master/LICENSE]
 * @copyright Copyright (c) 2026 Lauro Moraes - [https://github.com/subversivo58]
 */
import { AuthChainClient } from './sdk/authchain.mjs'
import MISH from './js/AwesomeIndexedDB.mjs'
const WalletStore = (function () {
    // Default bootstrap node for the AuthChainJS network.
    const DEFAULT_BACKBONE_URL = 'https://97s4dzv5yo59-production-t3m1ce63.us-central1.suga.run'
    const WALLET_KEY = 'authchain_wallet_v1'
    const TURN_CREDENTIALS_PREFIX = 'authchain_turn_credentials_v1:'
    const TURN_EXPIRY_BUFFER_MS = 60 * 1000
    const PEER_COORD_RE = /^[A-Za-z0-9_-]{43}$/
    const DB_NAME = 'authchain_messenger_db'
    const DB_VERSION = 1
    const SESSION_KEY_ID = 'active_session'
    const SESSION_TTL_MS = 12 * 60 * 60 * 1000
    // Passphrase and key-record rules. These must match the constants in sdk/authchain.js.
    const PASSPHRASE_MIN_LENGTH = 6
    const PASSPHRASE_MAX_LENGTH = 256
    const PBKDF2_MIN_ITERATIONS = 300000
    const ENCRYPTED_KEY_VERSION = 1
    const PASS_FAILURE_PREFIX = 'authchain_wallet_passphrase_failures_v1:'
    const SESSION_SYNC_CHANNEL = typeof BroadcastChannel !== 'undefined'
        ? new BroadcastChannel('authchain_messenger_sync')
        : null
    const SESSION_SYNC_TAB_ID = `wallet_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`

    /**
 * Broadcast a wallet session-state change to other active contexts.
 * @param {*} type - type value.
 * @param {*} identityId - identityId value.
 */
function broadcastSessionState(type, identityId) {
        if (!SESSION_SYNC_CHANNEL || !identityId) return
        try {
            SESSION_SYNC_CHANNEL.postMessage({
                type,
                identityId: String(identityId).trim(),
                tabId: SESSION_SYNC_TAB_ID
            })
        } catch (_) {}
    }
    let customLocalStorage = null
    let customIndexedDB = null
    let messengerDb = null
    let messengerConnection = null
    let messengerConnecting = null
    let messengerConnectionRevision = 0
    let activeNodeUrl = ''
    let lastNodeEventTs = 0
    let lastNodeEventTabId = ''
    let pendingNodeResolution = null
    let backboneWriteQueue = Promise.resolve()
    const pendingBackboneSyncs = new Map()
    const nodeChangeListeners = new Set()
    const NODE_CHANGE_CHANNEL = typeof BroadcastChannel !== 'undefined'
        ? new BroadcastChannel('authchain_wallet_backend_v1')
        : null

    /**
     * Determine whether an incoming node-selection BroadcastChannel event supersedes the latest tracked event.
     * @param {number} ts - Event timestamp in milliseconds.
     * @param {string} tabId - Originating tab identifier.
     * @returns {boolean} True when the event is newer than the last applied event.
     */
    function isNewerNodeEvent(ts, tabId) {
        if (!Number.isFinite(ts) || ts <= 0) return true
        if (ts !== lastNodeEventTs) return ts > lastNodeEventTs
        return String(tabId || '') >= lastNodeEventTabId
    }

    /**
     * Notify registered listeners of an active node URL change.
     * @param {string} url - Normalized active node URL, or empty string when cleared.
     * @param {string} [source='local'] - Origin of the update (`local` or `remote`).
     * @returns {void}
     */
    function notifyActiveNodeChange(url, source = 'local') {
        nodeChangeListeners.forEach(listener => {
            try { listener({ url: url || '', source }) } catch (_) {}
        })
    }

    /**
     * Update the in-memory active node URL, notify local listeners, and optionally broadcast to sibling tabs.
     * @param {string} rawUrl - Candidate node URL, or empty string to clear.
     * @param {object} [options] - Application and broadcast options.
     * @returns {string} Resulting active node URL.
     */
    function applyActiveNode(rawUrl, { broadcast = false, forceBroadcast = false, source = 'local', ts = 0, tabId = '' } = {}) {
        const cleanUrl = rawUrl ? sanitizeNodeUrl(rawUrl) : ''
        if (rawUrl && !cleanUrl) return activeNodeUrl

        if (source === 'remote') {
            if (!isNewerNodeEvent(ts, tabId)) return activeNodeUrl
            if (Number.isFinite(ts) && ts > 0) {
                lastNodeEventTs = ts
                lastNodeEventTabId = String(tabId || '')
            }
        } else {
            const now = Date.now()
            lastNodeEventTs = now > lastNodeEventTs ? now : lastNodeEventTs + 1
            lastNodeEventTabId = SESSION_SYNC_TAB_ID
        }

        const changed = activeNodeUrl !== cleanUrl
        activeNodeUrl = cleanUrl

        if (broadcast && (changed || forceBroadcast) && NODE_CHANGE_CHANNEL) {
            try {
                NODE_CHANGE_CHANNEL.postMessage({
                    type: 'active-node-changed',
                    url: cleanUrl,
                    ts: lastNodeEventTs,
                    tabId: lastNodeEventTabId
                })
            } catch (_) {}
        }

        if (changed || (forceBroadcast && cleanUrl === '')) {
            notifyActiveNodeChange(cleanUrl, source)
        }
        return cleanUrl
    }

    if (NODE_CHANGE_CHANNEL) {
        NODE_CHANGE_CHANNEL.addEventListener('message', event => {
            const data = event && event.data
            if (!data || typeof data !== 'object') return
            if (data.type && data.type !== 'active-node-changed') return
            if (data.tabId && data.tabId === SESSION_SYNC_TAB_ID) return
            applyActiveNode(data.url || '', {
                broadcast: false,
                forceBroadcast: !data.url,
                source: 'remote',
                ts: Number(data.ts) || 0,
                tabId: String(data.tabId || '')
            })
        })
    }

    /**
     * Subscribe to in-memory or cross-tab active backend URL changes.
     * @param {(event: {url: string, source: 'local'|'remote'}) => void} listener - Callback invoked when the active node changes.
     * @returns {() => void} Unsubscribe callback.
     */
    function onActiveNodeChange(listener) {
        if (typeof listener !== 'function') return () => {}
        nodeChangeListeners.add(listener)
        return () => nodeChangeListeners.delete(listener)
    }

    /**
     * Return the currently configured localStorage implementation, if available.
     */
    function getLocalStorageApi() {
        return customLocalStorage || (typeof localStorage !== 'undefined' ? localStorage : null)
    }

    /**
     * Return the currently configured IndexedDB implementation, if available.
     */
    function getIndexedDbApi() {
        return customIndexedDB || (typeof indexedDB !== 'undefined' ? indexedDB : null)
    }

    /**
     * Override the browser storage APIs used by WalletStore, allowing the host to provide compatible backends.
          * @param {object} [backends] - Optional browser-compatible storage implementations.
     * @param {Storage} [backends.localStorage] - Storage object used for wallet records.
     * @param {IDBFactory} [backends.indexedDB] - IndexedDB factory used by messenger persistence.
*/
    function setStorageBackend(backends = {}) {
        if (backends && backends.localStorage) {
            customLocalStorage = backends.localStorage
        }
        if (backends && backends.indexedDB && backends.indexedDB !== customIndexedDB) {
            customIndexedDB = backends.indexedDB
            closeMessengerDb('storage-backend-changed')
            messengerDb = null
        }
    }

    /**
     * Return the active storage backend references.
          * @returns {{localStorage: Storage|null, indexedDB: IDBFactory|null}} Active storage APIs.
*/
    function getStorageBackend() {
        return {
            localStorage: getLocalStorageApi(),
            indexedDB: getIndexedDbApi()
        }
    }

    /**
     * Remove AuthChainJS wallet and messenger keys from the configured localStorage backend and delete the IndexedDB database.
     * Unrelated keys belonging to other apps on the same origin are preserved.
     * @returns {Promise<void>} Resolves after the wallet database has been deleted.
     */
    async function clearStorage() {
        const storage = getLocalStorageApi()
        if (storage && typeof storage.removeItem === 'function') {
            const fixedKeys = [WALLET_KEY, 'authchain_recent_emojis_v1', 'authchain_skin_tones_v2']
            const prefixes = [TURN_CREDENTIALS_PREFIX, PASS_FAILURE_PREFIX]
            const keysToRemove = new Set(fixedKeys)
            try {
                if (typeof storage.key === 'function' && Number.isFinite(storage.length)) {
                    for (let i = 0; i < storage.length; i++) {
                        const key = storage.key(i)
                        if (typeof key === 'string' && prefixes.some(prefix => key.startsWith(prefix))) {
                            keysToRemove.add(key)
                        }
                    }
                }
            } catch (_) {}
            for (const key of keysToRemove) {
                try { storage.removeItem(key) } catch (_) {}
            }
        }
        applyActiveNode('', { broadcast: true, forceBroadcast: true, source: 'local' })

        const idb = getIndexedDbApi()
        if (!idb) return

        closeMessengerDb('clear-storage')
        await getMessengerDb().erase()
    }

    const HEX_ID_RE = /^[0-9a-f]{64}$/i
    const B64U_COORD_RE = /^[A-Za-z0-9_-]{42,46}$/
    const B64U_TOKEN_RE = /^[A-Za-z0-9_-]{12,16384}$/
    const PLUGIN_ID_RE = /^[A-Za-z0-9._-]{1,80}$/
    const ALLOWED_SCOPES = new Set(['nickname', 'avatar', 'publicEmail', 'links', 'bio', 'plugins'])

    const RASTER_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif|avif|bmp);base64,[A-Za-z0-9+/=]+$/i
    const AUDIO_DATA_URL_RE = /^data:audio\/(?:webm|ogg|mpeg|mp3|wav|x-wav|wave|mp4|m4a|x-m4a|aac|flac|x-flac|opus|3gpp|amr)(?:;\s*codecs=[A-Za-z0-9.,_"\s-]+)?;base64,[A-Za-z0-9+/=]+$/i
    const VIDEO_DATA_URL_RE = /^data:video\/(?:webm|mp4|ogg|quicktime|x-matroska|3gpp)(?:;\s*codecs=[A-Za-z0-9.,_"\s-]+)?;base64,[A-Za-z0-9+/=]+$/i
    const SAFE_FILE_DATA_URL_RE = /^data:(?:image\/(?:png|jpeg|jpg|webp|gif|avif|bmp)|application\/(?:pdf|octet-stream|zip|x-zip-compressed|json|rtf|msword|vnd\.ms-excel|vnd\.ms-powerpoint|vnd\.openxmlformats-officedocument\.[a-z0-9.-]+|vnd\.oasis\.opendocument\.[a-z0-9.-]+)|text\/(?:plain|csv|markdown)(?:\s*;\s*charset=[A-Za-z0-9._-]+)?);base64,[A-Za-z0-9+/=]+$/i

    /**
     * Check whether a value is a string within the supplied length limit.
     */
    function isSafeString(val, maxLen = 512) {
        return typeof val === 'string' && val.length <= maxLen
    }

    /**
     * Normalize untrusted text for storage and display by removing unsupported control characters and limiting its length.
          * @param {*} val - Input value to normalize.
     * @param {number} [maxLen=256] - Maximum output length.
     * @returns {string} Sanitized plain text.
*/
    function cleanText(val, maxLen = 256) {
        if (typeof val !== 'string') return ''
        return val.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, maxLen)
    }

    /**
     * Validate an AuthChain identity identifier in hexadecimal form.
          * @param {*} id - Candidate identity identifier.
     * @returns {boolean} True when the value matches the supported hexadecimal identity format.
*/
    function isValidHexId(id) {
        return typeof id === 'string' && HEX_ID_RE.test(id.trim())
    }

    /**
     * Check a peer key in the canonical `x.y` form, where x and y are P-256 coordinates in base64url.
     * The check is case-sensitive: base64url must never be lowercased.
     * @param {string} key - Candidate peer key.
     * @returns {boolean} True when the value is two 43-character base64url coordinates joined by a dot.
     */
    function isValidPeerKey(key) {
        if (typeof key !== 'string') return false
        const parts = key.split('.')
        return parts.length === 2 && PEER_COORD_RE.test(parts[0]) && PEER_COORD_RE.test(parts[1])
    }

    /**
     * Check the wallet passphrase rule shared by the portal and messenger.
     * A passphrase must be a string of 6 to 256 characters. There are no composition rules, and spaces are allowed.
     * Length is counted in Unicode code points, so an emoji counts as one character.
     * @param {*} passphrase - Value to check.
     * @returns {boolean} True when the value satisfies the passphrase rule.
     */
    function isValidPassphrase(passphrase) {
        if (typeof passphrase !== 'string') return false
        const length = Array.from(passphrase).length
        return length >= PASSPHRASE_MIN_LENGTH && length <= PASSPHRASE_MAX_LENGTH
    }

    /**
     * Count incorrect current-passphrase checks for one wallet identity.
     */
    function recordPassphraseFailure(identityId) {
        if (!isValidPeerKey(identityId)) return 0
        const storage = getLocalStorageApi()
        if (!storage) return 0
        const key = PASS_FAILURE_PREFIX + identityId.trim()
        let count = 0
        try {
            count = Math.max(0, Number.parseInt(storage.getItem(key) || '0', 10) || 0) + 1
            storage.setItem(key, String(count))
        } catch (_) {}
        return count
    }

    /**
     * Reset incorrect current-passphrase checks after a successful verification.
     */
    function resetPassphraseFailures(identityId) {
        if (!isValidPeerKey(identityId)) return
        const storage = getLocalStorageApi()
        if (!storage) return
        try {
            storage.removeItem(PASS_FAILURE_PREFIX + identityId.trim())
        } catch (_) {}
    }


    /**
     * Determine whether a hostname refers to a loopback address.
     */
    function isLoopbackHost(hostname) {
        const h = String(hostname || '').toLowerCase()
        return h === 'localhost' || h === '127.0.0.1' || h === '[::1]'
    }

    /**
     * Validate and normalize an HTTP(S) AuthChain node URL.
          * @param {*} rawUrl - Candidate node URL.
     * @returns {string} Normalized HTTP(S) URL, or an empty string when invalid.
*/
    function sanitizeNodeUrl(rawUrl) {
        if (typeof rawUrl !== 'string') return ''
        const trimmed = rawUrl.trim()
        if (!trimmed || trimmed.length > 512) return ''
        try {
            const parsed = new URL(trimmed)
            if (parsed.username || parsed.password) return ''

            if (parsed.protocol === 'ws:') {
                parsed.protocol = 'http:'
            } else if (parsed.protocol === 'wss:') {
                parsed.protocol = 'https:'
            } else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
                return ''
            }

            if (typeof window !== 'undefined' && window.location && window.location.protocol === 'https:') {
                if (parsed.protocol !== 'https:' && !isLoopbackHost(parsed.hostname)) {
                    return ''
                }
            }
            return parsed.origin
        } catch (_) {
            return ''
        }
    }

    /**
     * Validate and normalize an HTTP(S) URL within a maximum length.
          * @param {*} rawUrl - Candidate URL.
     * @param {number} [maxLen=512] - Maximum accepted URL length.
     * @returns {string} Normalized HTTP(S) URL, or an empty string when invalid.
*/
    function sanitizeHttpUrl(rawUrl, maxLen = 512) {
        if (typeof rawUrl !== 'string') return ''
        const trimmed = rawUrl.trim()
        if (!trimmed || trimmed.length > maxLen) return ''
        try {
            const parsed = new URL(trimmed)
            if (parsed.username || parsed.password) return ''
            if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return ''
            return parsed.href
        } catch (_) {
            return ''
        }
    }

    /**
     * Allow only supported remote or raster data URLs for profile avatars.
          * @param {*} rawUrl - Candidate remote or data URL.
     * @returns {string} Safe avatar URL, or an empty string when rejected.
*/
    function sanitizeAvatarUrl(rawUrl) {
        if (typeof rawUrl !== 'string') return ''
        const trimmed = rawUrl.trim()
        if (!trimmed || trimmed.length > 262144) return ''
        if (RASTER_DATA_URL_RE.test(trimmed)) {
            return trimmed
        }
        return sanitizeHttpUrl(trimmed, 1024)
    }

    /**
     * Validate a data URL against the allowed media type for the requested attachment kind.
          * @param {*} rawUrl - Candidate media data URL.
     * @param {'audio'|'video'|'file'} [kind='file'] - Expected media category.
     * @returns {string} Validated data URL, or an empty string.
*/
    function sanitizeMediaDataUrl(rawUrl, kind = 'file') {
        if (typeof rawUrl !== 'string') return ''
        const trimmed = rawUrl.trim()
        if (!trimmed || trimmed.length > 16 * 1024 * 1024) return ''
        if (kind === 'audio') {
            return AUDIO_DATA_URL_RE.test(trimmed) ? trimmed : ''
        }
        if (kind === 'video') {
            return VIDEO_DATA_URL_RE.test(trimmed) ? trimmed : ''
        }
        return (RASTER_DATA_URL_RE.test(trimmed) || AUDIO_DATA_URL_RE.test(trimmed) || VIDEO_DATA_URL_RE.test(trimmed) || SAFE_FILE_DATA_URL_RE.test(trimmed))
            ? trimmed
            : ''
    }

    const SAFE_IMAGE_MIME_RE = /^image\/(?:png|jpeg|jpg|webp|gif|avif|bmp)$/i
    const SAFE_AUDIO_MIME_RE = /^audio\/(?:webm|ogg|mpeg|mp3|wav|x-wav|wave|mp4|m4a|x-m4a|aac|flac|x-flac|opus|3gpp|amr)(?:\s*;\s*codecs=[A-Za-z0-9.,_"\s-]+)?$/i
    const SAFE_VIDEO_MIME_RE = /^video\/(?:webm|mp4|ogg|quicktime|x-matroska|3gpp)(?:\s*;\s*codecs=[A-Za-z0-9.,_"\s-]+)?$/i
    const SAFE_DOC_MIME_RE = /^(?:application\/(?:pdf|octet-stream|zip|x-zip-compressed|json|rtf|msword|vnd\.ms-excel|vnd\.ms-powerpoint|vnd\.openxmlformats-officedocument\.[a-z0-9.-]+|vnd\.oasis\.opendocument\.[a-z0-9.-]+)|text\/(?:plain|csv|markdown)(?:\s*;\s*charset=[A-Za-z0-9._-]+)?)$/i
    const EXT_TO_SAFE_MIME = {
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        webp: 'image/webp',
        gif: 'image/gif',
        avif: 'image/avif',
        bmp: 'image/bmp',
        mp3: 'audio/mpeg',
        wav: 'audio/wav',
        ogg: 'audio/ogg',
        oga: 'audio/ogg',
        opus: 'audio/opus',
        m4a: 'audio/mp4',
        aac: 'audio/aac',
        flac: 'audio/flac',
        weba: 'audio/webm',
        mp4: 'video/mp4',
        m4v: 'video/mp4',
        mov: 'video/quicktime',
        mkv: 'video/x-matroska',
        webm: 'video/webm',
        ogv: 'video/ogg',
        '3gp': 'video/3gpp',
        pdf: 'application/pdf',
        txt: 'text/plain',
        log: 'text/plain',
        md: 'text/markdown',
        csv: 'text/csv',
        json: 'application/json',
        rtf: 'application/rtf',
        zip: 'application/zip',
        doc: 'application/msword',
        docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        xls: 'application/vnd.ms-excel',
        xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        ppt: 'application/vnd.ms-powerpoint',
        pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        odt: 'application/vnd.oasis.opendocument.text',
        ods: 'application/vnd.oasis.opendocument.spreadsheet',
        odp: 'application/vnd.oasis.opendocument.presentation'
    }
    const UNSAFE_FILE_EXT_RE = /\.(?:html?|xhtml|svg|xml|js|mjs|cjs|ts|jsx|tsx|exe|msi|bat|cmd|sh|ps1|vbs|vbe|scr|com|pif|jar|apk|dll)$/i

    /**
     * Validate a media MIME type against safe non-executable types for Blob storage and rendering.
     * @param {*} rawMime - Candidate MIME type string.
     * @param {'audio'|'video'|'file'} [kind='file'] - Expected attachment kind.
     * @returns {string} Normalized safe MIME type, or an empty string when rejected.
     */
    function sanitizeMediaMime(rawMime, kind = 'file') {
        if (typeof rawMime !== 'string') return ''
        const trimmed = rawMime.trim().toLowerCase()
        if (!trimmed || trimmed.length > 160) return ''
        if (kind === 'audio') {
            return SAFE_AUDIO_MIME_RE.test(trimmed) ? trimmed : ''
        }
        if (kind === 'video') {
            return SAFE_VIDEO_MIME_RE.test(trimmed) ? trimmed : ''
        }
        if (SAFE_IMAGE_MIME_RE.test(trimmed) || SAFE_AUDIO_MIME_RE.test(trimmed) || SAFE_VIDEO_MIME_RE.test(trimmed) || SAFE_DOC_MIME_RE.test(trimmed)) {
            return trimmed
        }
        return ''
    }

    /**
     * Infer a safe MIME type from a filename extension or data URL when the raw MIME is missing or generic.
     */
    function inferMediaMimeFromMeta(fileName = '', kind = 'file', dataUrl = '') {
        if (typeof dataUrl === 'string' && dataUrl.startsWith('data:')) {
            const comma = dataUrl.indexOf(',')
            if (comma > 5) {
                const header = dataUrl.slice(5, comma).replace(/;base64$/i, '').trim()
                const fromData = sanitizeMediaMime(header, kind)
                if (fromData) return fromData
            }
        }
        const cleanName = String(fileName || '').trim().toLowerCase()
        const dotIdx = cleanName.lastIndexOf('.')
        if (dotIdx > 0 && dotIdx < cleanName.length - 1) {
            const ext = cleanName.slice(dotIdx + 1)
            const mapped = EXT_TO_SAFE_MIME[ext]
            if (mapped) {
                const checked = sanitizeMediaMime(mapped, kind)
                if (checked) return checked
            }
        }
        if (kind === 'audio') return 'audio/webm'
        if (kind === 'video') return 'video/mp4'
        if (kind === 'file' && !UNSAFE_FILE_EXT_RE.test(cleanName)) {
            return 'application/octet-stream'
        }
        return ''
    }

    /**
     * Resolve a safe MIME type from explicit MIME metadata, falling back to data URL or filename extension.
     */
    function resolveSafeMediaMime(rawMime = '', fileName = '', kind = 'file', dataUrl = '') {
        const direct = sanitizeMediaMime(rawMime, kind)
        if (direct) {
            if (direct === 'application/octet-stream' && fileName) {
                const inferred = inferMediaMimeFromMeta(fileName, kind, dataUrl)
                if (inferred && inferred !== 'application/octet-stream') return inferred
            }
            return direct
        }
        return inferMediaMimeFromMeta(fileName, kind, dataUrl)
    }

    /**
     * Normalize an uploaded file name and provide a safe fallback when it is empty.
          * @param {*} name - Original file name.
     * @param {string} [fallback='file'] - Name used when the input is empty or invalid.
     * @returns {string} Sanitized file name.
*/
    function sanitizeFileName(name, fallback = 'file') {
        const base = String(name || '').split(/[/\\]/).pop() || ''
        const cleaned = cleanText(base, 120)
            .replace(/[:*?"<>|]/g, '_')
            .replace(/^\.+/, '')
        return cleaned || fallback
    }

    /**
     * Build the initial list of node URLs from the current origin and configured default node.
     */
    function defaultNodes() {
        const list = []
        if (typeof window !== 'undefined' && window.location && window.location.protocol.startsWith('http')) {
            if (!window.location.hostname.endsWith('github.io')) {
                const origin = sanitizeNodeUrl(window.location.origin)
                if (origin) list.push(origin)
            }
        }
        const hardcoded = sanitizeNodeUrl(DEFAULT_BACKBONE_URL)
        if (hardcoded && !list.includes(hardcoded)) {
            list.push(hardcoded)
        }
        return list
    }

    /**
     * Create the canonical empty wallet record.
     *
     * @returns {WalletRecord} A versioned wallet with empty profile, identity, contacts, plugins, and host grants.
     */
    function createEmptyWallet() {
        return {
            version: 1,
            nodes: defaultNodes(),
            identity: null,
            encryptedPrivateKey: null,
            profile: {
                nickname: '',
                avatar: '',
                publicEmail: '',
                links: {
                    website: '',
                    github: '',
                    social: '',
                    socials: []
                },
                bio: ''
            },
            settings: {
                announcePresence: true,
                hidePresence: false,
                allowHostChatInvite: false,
                sessionDurationHours: 12,
                lastExport: null
            },
            contacts: [],
            plugins: [],
            hostAuthorizations: []
        }
    }

    /**
     * Validate and normalize per-origin scope and plugin authorization records.
     */
    function normalizeHostAuthorizations(rawAuthorizations) {
        if (!Array.isArray(rawAuthorizations)) return []
        const seen = new Set()
        const out = []
        for (const item of rawAuthorizations) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) continue
            const origin = sanitizeNodeUrl(item.origin || '')
            if (!origin || seen.has(origin)) continue
            seen.add(origin)
            const scopes = Array.isArray(item.scopes)
                ? Array.from(new Set(item.scopes.map(s => cleanText(String(s || ''), 40)).filter(s => ALLOWED_SCOPES.has(s))))
                : []
            const plugins = Array.isArray(item.plugins)
                ? Array.from(new Set(item.plugins.map(key => cleanText(String(key || ''), 160)).filter(key => /^[A-Za-z0-9._:@/-]{1,160}$/.test(key))))
                : []
            const nodeUrl = sanitizeNodeUrl(item.nodeUrl || '')
            out.push({
                origin,
                ...(nodeUrl ? { nodeUrl } : {}),
                scopes,
                plugins,
                status: item.status === 'revoked' ? 'revoked' : 'active',
                updatedAt: isSafeString(item.updatedAt, 64) ? item.updatedAt : new Date().toISOString()
            })
            if (out.length >= 100) break
        }
        return out
    }

    /**
     * Validate and normalize the public identity fields stored in a wallet.
     */
    function normalizeIdentity(rawId) {
        if (!rawId || typeof rawId !== 'object' || Array.isArray(rawId)) return null
        const x = typeof rawId.x === 'string' ? rawId.x.trim() : ''
        const y = typeof rawId.y === 'string' ? rawId.y.trim() : ''
        const block = Number(rawId.block)
        if (!PEER_COORD_RE.test(x) || !PEER_COORD_RE.test(y)) return null
        if (!Number.isInteger(block) || block < 0) return null
        const canonicalId = `${x}.${y}`
        const id = typeof rawId.id === 'string' ? rawId.id.trim() : ''
        if (!isValidPeerKey(canonicalId)) return null
        if (id && id !== canonicalId) return null
        return { id: canonicalId, block, x, y }
    }

    /**
     * Validate the structure and encoding of an encrypted private-key record.
     */
    function normalizeEncryptedKey(rawKey) {
        if (!rawKey || typeof rawKey !== 'object' || Array.isArray(rawKey)) return null
        if (rawKey.version !== ENCRYPTED_KEY_VERSION) return null
        const iterations = Number(rawKey.iterations)
        if (rawKey.kdf !== 'PBKDF2' || rawKey.hash !== 'SHA-256') return null
        if (!Number.isInteger(iterations) || iterations < PBKDF2_MIN_ITERATIONS || iterations > 5000000) return null
        if (!B64U_TOKEN_RE.test(String(rawKey.salt || '')) ||
            !B64U_TOKEN_RE.test(String(rawKey.iv || '')) ||
            !B64U_TOKEN_RE.test(String(rawKey.ciphertext || ''))) {
            return null
        }
        return {
            version: ENCRYPTED_KEY_VERSION,
            kdf: 'PBKDF2',
            hash: 'SHA-256',
            iterations,
            salt: String(rawKey.salt),
            iv: String(rawKey.iv),
            ciphertext: String(rawKey.ciphertext)
        }
    }

    /**
     * Validate, deduplicate, and normalize the wallet's contact records.
     */
    function normalizeContacts(rawContacts) {
        if (!Array.isArray(rawContacts)) return []
        const seen = new Set()
        const out = []
        for (const item of rawContacts) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) continue
            const id = typeof item.id === 'string' ? item.id.trim() : ''
            if (!isValidPeerKey(id) || seen.has(id)) continue
            seen.add(id)
            const [coordX, coordY] = id.split('.')
            const rawX = typeof item.x === 'string' ? item.x.trim() : ''
            const rawY = typeof item.y === 'string' ? item.y.trim() : ''
            const x = PEER_COORD_RE.test(rawX) && rawX === coordX ? rawX : coordX
            const y = PEER_COORD_RE.test(rawY) && rawY === coordY ? rawY : coordY
            const status = item.status === 'blocked' ? 'blocked' : 'accepted'
            const rawLinks = item.links && typeof item.links === 'object' && !Array.isArray(item.links) ? item.links : {}
            const pinned = item.pinned === true
            const rawPinnedAt = Number(item.pinnedAt)
            const pinnedAt = pinned && Number.isFinite(rawPinnedAt) && rawPinnedAt > 0 ? Math.floor(rawPinnedAt) : 0
            out.push({
                id,
                x,
                y,
                nickname: cleanText(item.nickname || '', 80),
                avatar: sanitizeAvatarUrl(item.avatar || ''),
                bio: cleanText(item.bio || '', 300),
                publicEmail: cleanText(item.publicEmail || '', 120),
                links: {
                    website: sanitizeHttpUrl(rawLinks.website || '', 256),
                    github: sanitizeHttpUrl(rawLinks.github || '', 256),
                    social: sanitizeHttpUrl(rawLinks.social || '', 256),
                    socials: Array.isArray(rawLinks.socials) ? rawLinks.socials.slice(0, 20).map(url => sanitizeHttpUrl(url || '', 256)).filter(Boolean) : []
                },
                pinned,
                pinnedAt,
                notes: cleanText(item.notes || '', 1000),
                status,
                addedAt: isSafeString(item.addedAt, 64) ? item.addedAt : new Date().toISOString()
            })
            if (out.length >= 250) break
        }
        return out
    }

    /**
     * Validate and normalize locally installed plugin metadata stored in the wallet.
     */
    function normalizePlugins(rawPlugins) {
        if (!Array.isArray(rawPlugins)) return []
        const seen = new Set()
        const out = []
        for (const item of rawPlugins) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) continue
            const id = cleanText(item.id || '', 80)
            if (!PLUGIN_ID_RE.test(id) || seen.has(id)) continue
            seen.add(id)
            const origin = sanitizeNodeUrl(item.origin || '')
            const scopes = Array.isArray(item.scopes)
                ? Array.from(new Set(item.scopes.map(s => cleanText(String(s || ''), 40)).filter(s => ALLOWED_SCOPES.has(s))))
                : ['nickname', 'avatar']
            out.push({
                id,
                name: cleanText(item.name || id, 80),
                origin,
                entryUrl: sanitizeHttpUrl(item.entryUrl || '', 512),
                scopes,
                enabled: item.enabled !== false,
                addedAt: isSafeString(item.addedAt, 64) ? item.addedAt : new Date().toISOString(),
                data: {}
            })
            if (out.length >= 100) break
        }
        return out
    }

    /**
     * @typedef {object} WalletRecord
     * @property {number} version - Wallet schema version.
     * @property {string[]} nodes - Configured AuthChainJS node base URLs.
     * @property {object|null} identity - Public identity ID, block number, and P-256 coordinates.
     * @property {object|null} encryptedPrivateKey - PBKDF2/AES-GCM encrypted private-key record.
     * @property {object} profile - Public nickname, avatar, email, links, and bio.
     * @property {object} settings - Presence and host chat-invitation preferences.
     * @property {object[]} contacts - Normalized peer contact records.
     * @property {object[]} plugins - Locally stored plugin descriptors.
     * @property {object[]} hostAuthorizations - Per-origin granted scopes and plugin keys.
     */
    /**
     * Convert untrusted input into the canonical WalletRecord shape.
     *
     * @param {*} raw - Parsed wallet data, typically from localStorage or a JSON backup.
     * @returns {WalletRecord} A normalized wallet; invalid fields are discarded or replaced with defaults.
     */
    function normalizeWallet(raw) {
        const base = createEmptyWallet()
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            return base
        }

        const rawNodes = Array.isArray(raw.nodes) ? raw.nodes : base.nodes
        const nodes = []
        for (const candidate of rawNodes) {
            const clean = sanitizeNodeUrl(candidate)
            if (clean && !nodes.includes(clean)) {
                nodes.push(clean)
            }
            if (nodes.length >= 20) break
        }

        const rawProfile = (raw.profile && typeof raw.profile === 'object' && !Array.isArray(raw.profile)) ? raw.profile : {}
        const rawLinks = (rawProfile.links && typeof rawProfile.links === 'object' && !Array.isArray(rawProfile.links)) ? rawProfile.links : {}
        const rawSettings = (raw.settings && typeof raw.settings === 'object' && !Array.isArray(raw.settings)) ? raw.settings : {}

        const hasExplicitHidePref = typeof rawSettings.hidePresence === 'boolean'
        const hidePresence = hasExplicitHidePref ? rawSettings.hidePresence : false
        const announcePresence = hasExplicitHidePref
            ? (rawSettings.announcePresence !== undefined ? Boolean(rawSettings.announcePresence) : !hidePresence)
            : true

        return {
            version: 1,
            nodes: nodes.length ? nodes : base.nodes,
            identity: normalizeIdentity(raw.identity),
            encryptedPrivateKey: normalizeEncryptedKey(raw.encryptedPrivateKey),
            profile: {
                nickname: cleanText(rawProfile.nickname || '', 80),
                avatar: sanitizeAvatarUrl(rawProfile.avatar || ''),
                publicEmail: cleanText(rawProfile.publicEmail || '', 120),
                links: {
                    website: sanitizeHttpUrl(rawLinks.website || '', 256),
                    github: sanitizeHttpUrl(rawLinks.github || '', 256),
                    social: sanitizeHttpUrl(rawLinks.social || '', 256),
                    socials: Array.isArray(rawLinks.socials) ? rawLinks.socials.slice(0, 20).map(url => sanitizeHttpUrl(url || '', 256)).filter(Boolean) : []
                },
                bio: cleanText(rawProfile.bio || '', 300)
            },
            settings: {
                announcePresence,
                hidePresence,
                allowHostChatInvite: rawSettings.allowHostChatInvite === true,
                sessionDurationHours: [6, 12, 48].includes(Number(rawSettings.sessionDurationHours))
                    ? Number(rawSettings.sessionDurationHours)
                    : 12,
                lastExport: rawSettings.lastExport && typeof rawSettings.lastExport === 'object'
                    && !Array.isArray(rawSettings.lastExport)
                    && isSafeString(rawSettings.lastExport.fileName, 180)
                    && isSafeString(rawSettings.lastExport.exportedAt, 64)
                    ? {
                        fileName: cleanText(rawSettings.lastExport.fileName, 180),
                        exportedAt: rawSettings.lastExport.exportedAt
                    }
                    : null
            },
            contacts: normalizeContacts(raw.contacts),
            plugins: normalizePlugins(raw.plugins),
            hostAuthorizations: normalizeHostAuthorizations(raw.hostAuthorizations)
        }
    }

    /**
     * Find the saved authorization record for a normalized host origin, including revoked records.
     */
    function getHostAuthorizationRecord(wallet, rawOrigin) {
        const origin = sanitizeNodeUrl(rawOrigin || '')
        if (!origin) return null
        const normalized = normalizeWallet(wallet)
        return normalized.hostAuthorizations.find(item => item.origin === origin) || null
    }

    /**
     * Return a host authorization only while its status is active.
     */
    function getActiveHostAuthorization(wallet, rawOrigin) {
        const record = getHostAuthorizationRecord(wallet, rawOrigin)
        return record && record.status === 'active' ? record : null
    }

    /**
     * Keep the existing lookup API as a record lookup for compatibility.
     */
    function getHostAuthorization(wallet, rawOrigin) {
        return getHostAuthorizationRecord(wallet, rawOrigin)
    }

    /**
     * Persist selected grants and the resolved node for a host origin.
     * The origin is the unique key; a new approval reactivates the existing record.
     */
    function saveHostAuthorization(wallet, rawOrigin, rawNodeUrl, scopes, pluginKeys) {
        if (Array.isArray(rawNodeUrl)) {
            pluginKeys = scopes
            scopes = rawNodeUrl
            rawNodeUrl = ''
        }
        const origin = sanitizeNodeUrl(rawOrigin || '')
        if (!origin) throw new Error('Invalid host origin.')
        const normalized = normalizeWallet(wallet)
        const nodeUrl = sanitizeNodeUrl(rawNodeUrl || normalized.nodes[0] || '')
        if (!nodeUrl) throw new Error('Invalid host node URL.')
        const authorization = {
            origin,
            nodeUrl,
            scopes: Array.isArray(scopes)
                ? Array.from(new Set(scopes.filter(scope => ALLOWED_SCOPES.has(scope))))
                : [],
            plugins: Array.isArray(pluginKeys)
                ? Array.from(new Set(pluginKeys.filter(key => typeof key === 'string' && /^[A-Za-z0-9._:@/-]{1,160}$/.test(key))))
                : [],
            status: 'active',
            updatedAt: new Date().toISOString()
        }
        const hostAuthorizations = normalized.hostAuthorizations.filter(item => item.origin !== origin)
        hostAuthorizations.push(authorization)
        return saveWallet({ ...normalized, hostAuthorizations })
    }

    /**
     * Revoke a host without deleting its origin record.
     */
    function revokeHostAuthorization(wallet, rawOrigin) {
        const origin = sanitizeNodeUrl(rawOrigin || '')
        if (!origin) throw new Error('Invalid host origin.')
        const normalized = normalizeWallet(wallet)
        let found = false
        const hostAuthorizations = normalized.hostAuthorizations.map(item => {
            if (item.origin !== origin) return item
            found = true
            const revokedRecord = { ...item }
            delete revokedRecord.nodeUrl
            return {
                ...revokedRecord,
                scopes: [],
                plugins: [],
                status: 'revoked',
                updatedAt: new Date().toISOString()
            }
        })
        if (!found) throw new Error('Host authorization record was not found.')
        return saveWallet({ ...normalized, hostAuthorizations })
    }

    /**
     * Load and normalize the wallet from the configured local storage backend.
          * @returns {WalletRecord} Normalized wallet loaded from the configured storage backend.
*/
    function loadWallet() {
        try {
            const store = getLocalStorageApi()
            const raw = store ? store.getItem(WALLET_KEY) : null
            if (!raw) return createEmptyWallet()
            return normalizeWallet(JSON.parse(raw))
        } catch (_) {
            return createEmptyWallet()
        }
    }

    /**
     * Normalize and persist a wallet, returning the normalized value.
          * @param {object} wallet - Wallet data to normalize and persist.
     * @returns {WalletRecord} The normalized wallet record.
*/
    function saveWallet(wallet) {
        const normalized = normalizeWallet(wallet)
        const store = getLocalStorageApi()
        if (store) {
            store.setItem(WALLET_KEY, JSON.stringify(normalized))
        }
        return normalized
    }

    /**
     * Load unexpired Cloudflare TURN credentials for the specified wallet identity.
     * Stored in the existing IndexedDB session store under a dedicated key prefix so no schema upgrade is required.
     * @param {string} identityId - Hex wallet identity ID.
     * @returns {Promise<object|null>} Cached TURN credential record, or null when absent, invalid, or within the expiry buffer.
     */
    async function loadTurnCredentials(identityId) {
        if (!isValidPeerKey(identityId) || !getIndexedDbApi()) return null
        const id = identityId.trim()
        const key = TURN_CREDENTIALS_PREFIX + id
        try {
            const record = await dbGet('session', key)
            if (!record) return null
            if (record.identityId !== id
                || !Number.isFinite(record.expiresAt)
                || record.expiresAt <= Date.now() + TURN_EXPIRY_BUFFER_MS
                || !Array.isArray(record.iceServers)
                || record.iceServers.length === 0) {
                await dbDelete('session', key).catch(() => {})
                return null
            }
            return {
                identityId: record.identityId,
                expiresAt: record.expiresAt,
                iceServers: record.iceServers
            }
        } catch (_) {
            try { await dbDelete('session', key) } catch (_) {}
            return null
        }
    }

    /**
     * Save temporary TURN credentials in the existing IndexedDB session store separately from wallet backups.
     * @param {string} identityId - Hex wallet identity ID.
     * @param {object} record - Credential payload containing expiresAt and iceServers.
     * @returns {Promise<boolean>} True when persisted successfully, false otherwise.
     */
    async function saveTurnCredentials(identityId, record) {
        if (!isValidPeerKey(identityId)
            || !record
            || !Number.isFinite(record.expiresAt)
            || record.expiresAt <= Date.now()
            || !Array.isArray(record.iceServers)
            || record.iceServers.length === 0) {
            return false
        }
        if (!getIndexedDbApi()) return false
        const id = identityId.trim()
        try {
            await dbPut('session', {
                id: TURN_CREDENTIALS_PREFIX + id,
                _type: 'turn_credentials',
                identityId: id,
                expiresAt: record.expiresAt,
                iceServers: record.iceServers
            })
            return true
        } catch (_) {
            return false
        }
    }

    /**
     * Check whether a backbone identifier is a real node ID rather than a fallback URL.
     * @param {*} value - Candidate node ID value.
     * @returns {boolean} True when non-empty and not an HTTP/WebSocket URL.
     */
    function isRealNodeId(value) {
        if (typeof value !== 'string') return false
        const trimmed = value.trim()
        return Boolean(trimmed && !/^(?:https?|wss?):\/\//i.test(trimmed))
    }

    /**
     * Return a shallow Fisher-Yates shuffled copy of an array.
     * @template T
     * @param {T[]} items - Input array.
     * @returns {T[]} Shuffled copy.
     */
    function shuffleArray(items) {
        const copy = items.slice()
        for (let i = copy.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1))
            ;[copy[i], copy[j]] = [copy[j], copy[i]]
        }
        return copy
    }

    /**
     * List saved federation backbones with normalized HTTP(S) URLs, deduplicated by URL.
     * @returns {Promise<object[]>} Normalized, deduplicated backbone records.
     */
    async function listBackbones() {
        const records = await dbGetAll('backbones')
        const byUrl = new Map()
        for (const record of records) {
            const url = sanitizeNodeUrl(record && record.url)
            if (!url) continue
            const normalized = {
                ...record,
                nodeId: String((record && record.nodeId) || url).trim() || url,
                url
            }
            const prev = byUrl.get(url)
            if (!prev) {
                byUrl.set(url, normalized)
                continue
            }
            const prevReal = isRealNodeId(prev.nodeId)
            const nextReal = isRealNodeId(normalized.nodeId)
            if (
                (nextReal && !prevReal) ||
                (nextReal === prevReal && (Number(normalized.lastSeenAt) || 0) >= (Number(prev.lastSeenAt) || 0))
            ) {
                byUrl.set(url, normalized)
            }
        }
        return Array.from(byUrl.values())
    }

    /**
     * Save or update a federation backbone in IndexedDB, normalizing its URL and removing URL-keyed duplicates.
     * @param {object} record - Backbone record containing at least a valid `url`.
     * @returns {Promise<object>} Stored normalized backbone record.
     */
    function saveBackbone(record) {
        if (!record || typeof record !== 'object' || Array.isArray(record)) {
            return Promise.reject(new Error('Invalid AuthChainJS backbone record.'))
        }
        const url = sanitizeNodeUrl(record.url)
        if (!url) {
            return Promise.reject(new Error('Invalid AuthChainJS backbone URL.'))
        }

        const run = async () => {
            const existingRecords = await dbGetAll('backbones')
            const incomingId = String(record.nodeId || record.id || '').trim()
            const matches = existingRecords.filter(item =>
                item && (sanitizeNodeUrl(item.url) === url || (isRealNodeId(incomingId) && item.nodeId === incomingId))
            )
            const primaryExisting = matches.find(item => isRealNodeId(item.nodeId)) || matches[0] || null
            const existingId = primaryExisting ? String(primaryExisting.nodeId || '').trim() : ''
            const finalNodeId = isRealNodeId(incomingId)
                ? incomingId
                : (isRealNodeId(existingId) ? existingId : url)

            for (const match of matches) {
                if (match.nodeId && match.nodeId !== finalNodeId) {
                    await dbDelete('backbones', match.nodeId).catch(() => {})
                }
            }

            const merged = {
                ...(primaryExisting || {}),
                ...record,
                nodeId: finalNodeId,
                url
            }
            return dbPut('backbones', merged)
        }

        const next = backboneWriteQueue.then(run, run)
        backboneWriteQueue = next.catch(() => {})
        return next
    }

    /**
     * Persist the connected backbone and fetch `/api/peers` to add any newly discovered federation backbones.
     * Existing URLs are preserved without duplication; concurrent calls for the same URL share one request.
     * @param {string} rawNodeUrl - Connected backbone base URL.
     * @param {object} [options] - Optional discovery parameters.
     * @param {object|null} [options.health] - Optional `/health` payload from the connected node.
     * @param {number} [options.timeoutMs=8000] - Request timeout for `/api/peers`.
     * @returns {Promise<{sourceUrl: string, added: number, total: number}>} Sync summary.
     */
    function syncBackbonesFromNode(rawNodeUrl, { health = null, timeoutMs = 8000 } = {}) {
        const sourceUrl = sanitizeNodeUrl(rawNodeUrl)
        if (!sourceUrl) {
            return Promise.reject(new Error('Invalid AuthChainJS backbone URL.'))
        }
        const existingSync = pendingBackboneSyncs.get(sourceUrl)
        if (existingSync) {
            return existingSync
        }

        const syncPromise = (async () => {
            if (health && health.ready) {
                await saveBackbone({
                    nodeId: String(health.nodeId || sourceUrl),
                    url: sourceUrl,
                    lastSeenAt: Date.now()
                })
            }

            const controller = timeoutMs > 0 && typeof AbortController !== 'undefined'
                ? new AbortController()
                : null
            const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null
            let response
            try {
                response = await fetch(
                    `${sourceUrl}/api/peers`,
                    controller ? { signal: controller.signal } : undefined
                )
            } finally {
                if (timer) clearTimeout(timer)
            }

            if (!response.ok) {
                throw new Error(`Could not retrieve the peer list (HTTP ${response.status}).`)
            }

            const data = await response.json()
            const discovered = Array.isArray(data && data.knownBackbones) ? data.knownBackbones : []
            const knownRecords = await listBackbones()
            const knownUrls = new Set(knownRecords.map(item => item.url))
            let added = 0

            for (const peer of discovered) {
                const record = typeof peer === 'string'
                    ? { url: peer }
                    : (peer && typeof peer === 'object' && !Array.isArray(peer) ? peer : null)
                if (!record) continue
                const peerUrl = sanitizeNodeUrl(record.url)
                if (!peerUrl || knownUrls.has(peerUrl)) continue

                await saveBackbone({
                    ...record,
                    nodeId: String(record.nodeId || record.id || peerUrl),
                    url: peerUrl,
                    lastSeenAt: Date.now()
                })
                knownUrls.add(peerUrl)
                added += 1
            }

            return { sourceUrl, added, total: knownUrls.size }
        })()

        pendingBackboneSyncs.set(sourceUrl, syncPromise)
        const clearPendingSync = () => {
            if (pendingBackboneSyncs.get(sourceUrl) === syncPromise) {
                pendingBackboneSyncs.delete(sourceUrl)
            }
        }
        syncPromise.then(clearPendingSync, clearPendingSync)
        return syncPromise
    }

    /**
     * Build ordered backbone candidates without probing health endpoints.
     * @param {string|object} [preferredOrOptions=''] - Optional preferred URL and exclusion options.
     * @returns {Promise<string[]>} Ordered candidate backbone URLs.
     */
    async function getBackboneCandidates(preferredOrOptions = '') {
        const options = (preferredOrOptions && typeof preferredOrOptions === 'object')
            ? preferredOrOptions
            : { preferredUrl: preferredOrOptions };
        const cleanPreferred = options.preferredUrl ? sanitizeNodeUrl(options.preferredUrl) : '';
        const cleanExclude = options.excludeUrl ? sanitizeNodeUrl(options.excludeUrl) : '';
        const defaultUrl = sanitizeNodeUrl(DEFAULT_BACKBONE_URL);
        const storedBackbones = await listBackbones().catch(() => []);
        const storedUrls = storedBackbones.map(record => record.url).filter(Boolean);
        const candidates = [];
        const addCandidate = (url) => {
            const clean = sanitizeNodeUrl(url);
            if (clean && !candidates.includes(clean)) candidates.push(clean);
        };

        if (cleanPreferred && cleanPreferred !== cleanExclude) addCandidate(cleanPreferred);

        if (storedUrls.length === 0) {
            if (defaultUrl && defaultUrl !== cleanExclude) addCandidate(defaultUrl);
        } else if (storedUrls.length === 1) {
            if (storedUrls[0] !== cleanExclude) addCandidate(storedUrls[0]);
            if (defaultUrl && defaultUrl !== cleanExclude) addCandidate(defaultUrl);
        } else {
            for (const url of shuffleArray(storedUrls)) {
                if (url !== cleanExclude) addCandidate(url);
            }
            if (defaultUrl && defaultUrl !== cleanExclude) addCandidate(defaultUrl);
        }

        if (cleanExclude) addCandidate(cleanExclude);
        return candidates;
    }

    /**
     * Confirm a successfully connected backbone and synchronize its federation peers.
     * @param {string} rawNodeUrl - Successfully connected node URL.
     * @param {object} [options] - Confirmation options.
     * @param {string} [options.nodeId] - Optional node identifier.
     * @param {boolean} [options.broadcast=true] - Whether to notify other tabs.
     * @returns {Promise<string>} Normalized connected node URL.
     */
    async function confirmConnectedBackbone(rawNodeUrl, { nodeId = '', broadcast = true } = {}) {
        const cleanUrl = sanitizeNodeUrl(rawNodeUrl);
        if (!cleanUrl) throw new Error('The selected AuthChainJS node URL is invalid.');

        applyActiveNode(cleanUrl, { broadcast, source: 'local' });
        await saveBackbone({
            nodeId: String(nodeId || cleanUrl).trim() || cleanUrl,
            url: cleanUrl,
            lastSeenAt: Date.now()
        }).catch(() => {});
        syncBackbonesFromNode(cleanUrl).catch(() => {});
        return cleanUrl;
    }

    /**
     * Attempt a real connection against ordered backbones, confirming only the successful node.
     * @param {(nodeUrl: string) => Promise<*>} attemptConnection - Direct connection callback.
     * @param {string|object} [preferredOrOptions=''] - Candidate selection options.
     * @returns {Promise<{url: string, result: *}>} Connected URL and callback result.
     */
    async function connectWithFallback(attemptConnection, preferredOrOptions = '') {
        if (typeof attemptConnection !== 'function') {
            throw new TypeError('A connection callback is required.');
        }
        const options = (preferredOrOptions && typeof preferredOrOptions === 'object')
            ? preferredOrOptions
            : { preferredUrl: preferredOrOptions };
        const cleanPreferred = options.preferredUrl ? sanitizeNodeUrl(options.preferredUrl) : '';
        const cleanExclude = options.excludeUrl ? sanitizeNodeUrl(options.excludeUrl) : '';
        const candidates = await getBackboneCandidates({
            preferredUrl: cleanPreferred,
            excludeUrl: cleanExclude
        });

        if (!options.forceRotate && !cleanPreferred && activeNodeUrl && activeNodeUrl !== cleanExclude) {
            const index = candidates.indexOf(activeNodeUrl);
            if (index > 0) candidates.splice(index, 1);
            if (index !== 0) candidates.unshift(activeNodeUrl);
        }
        if (!candidates.length) {
            applyActiveNode('', { broadcast: false, source: 'local' });
            throw new Error('No AuthChainJS backbone is currently available.');
        }

        let lastError = null;
        for (const candidate of candidates) {
            try {
                const result = await attemptConnection(candidate);
                await confirmConnectedBackbone(candidate);
                return { url: candidate, result };
            } catch (error) {
                lastError = error;
            }
        }
        applyActiveNode('', { broadcast: false, source: 'local' });
        throw lastError || new Error('No AuthChainJS backbone is currently available.');
    }

    /**
     * Trigger a background synchronization of federation backbones from a verified node URL.
     * @param {string} nodeUrl - Normalized node base URL.
     * @param {object|null} [health=null] - Optional pre-fetched `/health` payload.
     * @returns {void}
     */
    function scheduleBackboneSync(nodeUrl, health = null) {
        syncBackbonesFromNode(nodeUrl, { health }).catch(() => {})
    }

    /**
     * Probe one node health endpoint and return both its base URL and health payload.
     * @param {string} base - Normalized node base URL.
     * @param {number} [timeoutMs=8000] - Timeout in milliseconds; zero disables it.
     * @returns {Promise<{url: string, health: object}>} Verified URL and health payload.
     */
    async function probeNodeHealthInfo(base, timeoutMs = 8000) {
        const controller = timeoutMs > 0 && typeof AbortController !== 'undefined'
            ? new AbortController()
            : null
        const timer = controller
            ? setTimeout(() => controller.abort(), timeoutMs)
            : null
        try {
            const res = await fetch(
                `${base}/health`,
                controller ? { signal: controller.signal } : undefined
            )
            if (!res.ok) throw new Error(`health_http_${res.status}`)
            const data = await res.json()
            if (data && data.ready) return { url: base, health: data }
            throw new Error('not_ready')
        } finally {
            if (timer) clearTimeout(timer)
        }
    }

    /**
     * Probe one node health endpoint.
     * @param {string} base - Node base URL.
     * @param {number} [timeoutMs=8000] - Optional timeout in milliseconds; zero disables it.
     * @returns {Promise<string>} Verified node base URL.
     */
    async function probeNodeHealth(base, timeoutMs = 8000) {
        const info = await probeNodeHealthInfo(base, timeoutMs)
        return info.url
    }

    /**
     * Resolve a healthy AuthChainJS backbone without persisting selection in localStorage.
     * On a fresh load, shuffles backbones stored in IndexedDB (falling back to the default
     * bootstrap node when empty or unreachable), probes each sequentially until one is ready,
     * syncs its federation peers into IndexedDB, and broadcasts the active URL to other tabs.
     * @param {string|object} [preferredOrOptions=''] - Optional preferred URL string or options object.
     * @param {string} [preferredOrOptions.preferredUrl] - Preferred node URL to probe first.
     * @param {string} [preferredOrOptions.excludeUrl] - Unhealthy node URL to skip before falling back.
     * @param {boolean} [preferredOrOptions.verifyActive=false] - Re-verify the current in-memory node before returning it.
     * @param {boolean} [preferredOrOptions.forceRotate=false] - Ignore the current in-memory node and draw a new one.
     * @returns {Promise<string>} Active healthy node base URL.
     */
    async function resolveNodeUrl(preferredOrOptions = '') {
        const options = (preferredOrOptions && typeof preferredOrOptions === 'object')
            ? preferredOrOptions
            : { preferredUrl: preferredOrOptions };
        const cleanPreferred = options.preferredUrl ? sanitizeNodeUrl(options.preferredUrl) : '';
        const cleanExclude = options.excludeUrl ? sanitizeNodeUrl(options.excludeUrl) : '';
        const forceRotate = Boolean(options.forceRotate);

        if (!forceRotate && !cleanPreferred && activeNodeUrl && activeNodeUrl !== cleanExclude) {
            return activeNodeUrl;
        }

        const useSharedResolution = !forceRotate && !cleanPreferred && !cleanExclude;
        if (useSharedResolution && pendingNodeResolution) return pendingNodeResolution;

        const resolutionPromise = (async () => {
            const startTs = lastNodeEventTs;
            const candidates = await getBackboneCandidates({
                preferredUrl: cleanPreferred,
                excludeUrl: cleanExclude
            });
            if (!candidates.length) {
                applyActiveNode('', { broadcast: false, source: 'local' });
                throw new Error('No AuthChainJS backbone is currently available.');
            }
            if (!cleanPreferred && !forceRotate && activeNodeUrl && activeNodeUrl !== cleanExclude && lastNodeEventTs > startTs) {
                return activeNodeUrl;
            }
            const selected = candidates[0];
            applyActiveNode(selected, { broadcast: true, source: 'local' });
            return selected;
        })();

        if (useSharedResolution) {
            pendingNodeResolution = resolutionPromise;
            try {
                return await resolutionPromise;
            } finally {
                if (pendingNodeResolution === resolutionPromise) pendingNodeResolution = null;
            }
        }
        return resolutionPromise;
    }

    /**
     * Switch the active in-memory backend to the exact node selected by the user.
     * Health and optional signaling verification run before updating memory or notifying other tabs.
     * @param {string} rawUrl - Selected node URL.
     * @param {Function|null} [verifyConnection=null] - Optional signaling verification callback.
     * @returns {Promise<string>} The selected node URL after successful verification.
     */
    async function connectNode(rawUrl, verifyConnection = null) {
        const candidate = sanitizeNodeUrl(rawUrl);
        if (!candidate) throw new Error('The selected AuthChainJS node URL is invalid.');
        if (typeof verifyConnection === 'function') await verifyConnection(candidate);
        return confirmConnectedBackbone(candidate);
    }

    /**
     * Return the currently selected in-memory backend URL.
     * @returns {string} Active node URL, or an empty string when disconnected.
     */
    function getActiveNodeUrl() {
        return activeNodeUrl
    }

    /**
     * Build the profile fields and enabled plugin list allowed by the requested authorization scopes.
          * @param {WalletRecord} wallet - Source wallet.
     * @param {string[]} [scopes=[]] - Allowed profile scopes; a non-array value allows all profile fields.
     * @returns {{filteredProfile: object, plugins: object[]}} Profile projection and enabled plugins permitted by the scopes.
*/
    function filterProfileByScopes(wallet, scopes = []) {
        const allowAll = !Array.isArray(scopes)
        /**
 * Check whether the requested profile scope is granted by the current authorization.
 * @param {*} name - name value.
 */
const has = (name) => allowAll || scopes.includes(name)
        const p = wallet.profile || {}
        const out = {}
        if (has('nickname')) out.nickname = cleanText(p.nickname || '', 80)
        if (has('avatar')) out.avatar = sanitizeAvatarUrl(p.avatar || '')
        if (has('publicEmail')) out.publicEmail = cleanText(p.publicEmail || '', 120)
        if (has('links')) {
            const links = p.links || {}
            out.links = {
                website: sanitizeHttpUrl(links.website || '', 256),
                github: sanitizeHttpUrl(links.github || '', 256),
                social: sanitizeHttpUrl(links.social || '', 256),
                socials: Array.isArray(links.socials) ? links.socials.slice(0, 20).map(url => sanitizeHttpUrl(url || '', 256)).filter(Boolean) : []
            }
        }
        if (has('bio') || allowAll) out.bio = cleanText(p.bio || '', 300)

        const enabledPlugins = has('plugins')
            ? (wallet.plugins || []).filter(pl => pl && pl.enabled !== false)
            : []

        return { filteredProfile: out, plugins: enabledPlugins }
    }

    /**
     * Create and ECDSA-sign a profile package scoped to a host origin, optionally including selected plugin manifests.
          * @param {CryptoKey} signingKey - ECDSA private key used to sign the package.
     * @param {WalletRecord} wallet - Wallet whose profile is shared.
     * @param {string[]} scopes - Granted profile scopes.
     * @param {string} audienceOrigin - Exact host origin receiving the package.
     * @param {object[]} [sharedPlugins=[]] - Selected plugin records to include when the plugins scope is granted.
     * @returns {Promise<object>} Serialized profile, signature, filtered profile, and permitted plugin records.
*/
    async function buildSignedProfilePackage(signingKey, wallet, scopes, audienceOrigin, sharedPlugins = []) {
        const { filteredProfile } = filterProfileByScopes(wallet, scopes)
        const plugins = Array.isArray(sharedPlugins)
            ? sharedPlugins.filter(item => item && typeof item === 'object' && !Array.isArray(item) &&
                typeof item.key === 'string' && /^[A-Za-z0-9._:@/-]{1,160}$/.test(item.key) &&
                item.manifest && typeof item.manifest === 'object' && !Array.isArray(item.manifest))
                .map(item => ({
                    key: item.key,
                    manifest: JSON.parse(JSON.stringify(item.manifest)),
                    granted: Array.isArray(item.granted)
                        ? Array.from(new Set(item.granted.filter(permission => typeof permission === 'string').slice(0, 100)))
                        : []
                }))
            : []
        const pkg = {
            id: wallet.identity ? wallet.identity.id : '',
            origin: audienceOrigin || '',
            issuedAt: new Date().toISOString(),
            profile: filteredProfile,
            allowHostChatInvite: Boolean(wallet.settings && wallet.settings.allowHostChatInvite === true)
        }
        if (Array.isArray(scopes) && scopes.includes('plugins')) {
            pkg.plugins = plugins
        }
        const profileText = JSON.stringify(pkg)
        const profileSignature = await AuthChainClient.signPayload(signingKey, profileText)
        return {
            profileText,
            profileSignature,
            filteredProfile,
            plugins: Array.isArray(scopes) && scopes.includes('plugins') ? plugins : []
        }
    }

    /**
     * Read an image file, scale it to the maximum dimensions, and encode it as WebP or JPEG data URL.
          * @param {File} file - Raster image file selected by the user.
     * @param {number} [maxSize=128] - Maximum output width or height in pixels.
     * @returns {Promise<string>} Resized WebP data URL, with JPEG fallback.
     * @throws {Error} When the file is not a supported image or cannot be decoded.
*/
    function resizeImageToDataUrl(file, maxSize = 128) {
        return new Promise((resolve, reject) => {
            if (!file || typeof file.type !== 'string' || !file.type.startsWith('image/') || file.type === 'image/svg+xml') {
                reject(new Error('Unsupported image format.'))
                return
            }
            const reader = new FileReader()
            reader.onload = () => {
                const img = new Image()
                img.onload = () => {
                    const canvas = document.createElement('canvas')
                    const scale = Math.min(maxSize / img.width, maxSize / img.height, 1)
                    const w = Math.max(1, Math.round(img.width * scale))
                    const h = Math.max(1, Math.round(img.height * scale))
                    canvas.width = w
                    canvas.height = h
                    const ctx = canvas.getContext('2d')
                    ctx.drawImage(img, 0, 0, w, h)
                    let out = canvas.toDataURL('image/webp', 0.82)
                    if (!out.startsWith('data:image/webp')) {
                        out = canvas.toDataURL('image/jpeg', 0.82)
                    }
                    resolve(out)
                }
                img.onerror = () => reject(new Error('Invalid image file'))
                img.src = reader.result
            }
            reader.onerror = () => reject(new Error('Failed to read image'))
            reader.readAsDataURL(file)
        })
    }

    /**
     * Resize and compress a raster image File/Blob into a WebP or JPEG Blob without Base64 inflation.
     * Animated GIFs are returned unchanged to preserve animation frames.
     * @param {Blob} file - Source image file or blob.
     * @param {object} [opts] - Compression options.
     * @param {number} [opts.maxDimension=1600] - Maximum width or height in pixels.
     * @param {number} [opts.quality=0.82] - Lossy encoder quality between 0 and 1.
     * @returns {Promise<{blob: Blob, mimeType: string, fileName: string, compressed: boolean, originalSize: number, finalSize: number}>}
     */
    async function compressImageBlob(file, { maxDimension = 1600, quality = 0.82 } = {}) {
        if (!file || !(file instanceof Blob)) {
            throw new Error('Invalid image file.')
        }
        const safeMime = resolveSafeMediaMime(file.type || '', file.name || '', 'file')
        if (!safeMime || !safeMime.startsWith('image/')) {
            throw new Error('Unsupported image format.')
        }
        const baseName = sanitizeFileName(file.name || 'image', 'image')
        if (safeMime === 'image/gif') {
            return {
                blob: file,
                mimeType: 'image/gif',
                fileName: baseName,
                compressed: false,
                originalSize: file.size,
                finalSize: file.size
            }
        }

        let bitmap = null
        let objectUrl = ''
        let imgEl = null
        try {
            let srcWidth = 0
            let srcHeight = 0
            if (typeof createImageBitmap === 'function') {
                bitmap = await createImageBitmap(file)
                srcWidth = bitmap.width
                srcHeight = bitmap.height
            } else {
                objectUrl = URL.createObjectURL(file)
                imgEl = await new Promise((resolve, reject) => {
                    const img = new Image()
                    img.onload = () => resolve(img)
                    img.onerror = () => reject(new Error('Invalid image file'))
                    img.src = objectUrl
                })
                srcWidth = imgEl.naturalWidth || imgEl.width
                srcHeight = imgEl.naturalHeight || imgEl.height
            }

            const scale = Math.min(maxDimension / Math.max(1, srcWidth), maxDimension / Math.max(1, srcHeight), 1)
            const targetW = Math.max(1, Math.round(srcWidth * scale))
            const targetH = Math.max(1, Math.round(srcHeight * scale))
            const resized = targetW < srcWidth || targetH < srcHeight

            const canvas = document.createElement('canvas')
            canvas.width = targetW
            canvas.height = targetH
            const ctx = canvas.getContext('2d')
            if (!ctx) {
                throw new Error('Canvas unavailable.')
            }
            ctx.drawImage(bitmap || imgEl, 0, 0, targetW, targetH)

            /**
 * Encode the resized canvas as a data URL using the requested MIME type.
 * @param {*} mime - mime value.
 */
const encodeCanvas = (mime) => new Promise((resolve) => {
                if (typeof canvas.toBlob === 'function') {
                    canvas.toBlob((b) => resolve(b), mime, quality)
                } else {
                    resolve(null)
                }
            })

            let outBlob = await encodeCanvas('image/webp')
            if (!outBlob || (outBlob.type !== 'image/webp' && safeMime !== 'image/png')) {
                const jpegBlob = await encodeCanvas('image/jpeg')
                if (jpegBlob && (!outBlob || jpegBlob.size < outBlob.size)) {
                    outBlob = jpegBlob
                }
            }

            if (!outBlob || (!resized && outBlob.size >= file.size)) {
                return {
                    blob: file,
                    mimeType: safeMime,
                    fileName: baseName,
                    compressed: false,
                    originalSize: file.size,
                    finalSize: file.size
                }
            }

            const outMime = sanitizeMediaMime(outBlob.type || 'image/webp', 'file') || 'image/webp'
            const ext = outMime === 'image/jpeg' ? 'jpg' : 'webp'
            const stripped = baseName.replace(/\.[^.]+$/, '') || 'image'
            return {
                blob: outBlob,
                mimeType: outMime,
                fileName: `${stripped}.${ext}`,
                compressed: outBlob.size < file.size || resized,
                originalSize: file.size,
                finalSize: outBlob.size
            }
        } finally {
            if (bitmap && typeof bitmap.close === 'function') {
                try { bitmap.close() } catch (_) {}
            }
            if (objectUrl) {
                try { URL.revokeObjectURL(objectUrl) } catch (_) {}
            }
        }
    }

    // IndexedDB helpers for offline Outbox Queue & Chat Messages
    /**
     * Schema of the messenger database. Defined here, opened once through the AwesomeIndexedDB library.
     */
    const MESSENGER_SCHEMA = [
        { tbn: 'outbox', keyPath: 'msgId', indexes: [{ name: 'toId', keyPath: 'toId' }] },
        { tbn: 'messages', keyPath: 'msgId', indexes: [
            { name: 'peerId', keyPath: 'peerId' },
            { name: 'peerCreated', keyPath: ['peerId', 'createdAt'] }
        ] },
        { tbn: 'session', keyPath: 'id' },
        { tbn: 'wallet_qr', keyPath: 'identityId' },
        { tbn: 'media_chunks', keyPath: 'chunkId', indexes: [
            { name: 'transferId', keyPath: 'transferId' },
            { name: 'peerId', keyPath: 'peerId' }
        ] },
        { tbn: 'backbones', keyPath: 'nodeId' }
    ]

    /** Primary key field of each store, used to build the key of a record. */
    const STORE_KEY_PATHS = {
        outbox: 'msgId',
        messages: 'msgId',
        session: 'id',
        wallet_qr: 'identityId',
        media_chunks: 'chunkId',
        backbones: 'nodeId'
    }

    /**
     * Return the library instance for the messenger database (created once).
     */
    function getMessengerDb() {
        const indexedDbApi = getIndexedDbApi()
        if (!indexedDbApi) throw new Error('IndexedDB is unavailable.')
        if (!messengerDb) {
            messengerDb = MISH(DB_NAME, DB_VERSION, undefined, indexedDbApi)
        }
        return messengerDb
    }

    /**
     * Open the messenger database through the library and return its connection.
     * Reopens automatically if the connection was closed (version change, storage backend change, erase).
     */
    async function openDb() {
        if (messengerConnection && messengerConnection.opened) return messengerConnection
        if (!messengerConnecting) {
            const revision = messengerConnectionRevision
            const dbInstance = getMessengerDb()
            const pending = dbInstance.open(MESSENGER_SCHEMA)
                .then(connection => {
                    if (revision !== messengerConnectionRevision || dbInstance !== messengerDb) {
                        dbInstance.close('stale-storage-backend')
                        return openDb()
                    }
                    messengerConnection = connection
                    return connection
                })
                .finally(() => {
                    if (messengerConnecting === pending) messengerConnecting = null
                })
            messengerConnecting = pending
        }
        return messengerConnecting
    }

    /**
     * Close and discard the messenger database instance, invalidating pending opens.
     */
    function closeMessengerDb(reason = 'manual') {
        const dbInstance = messengerDb
        messengerConnectionRevision++
        messengerConnection = null
        messengerConnecting = null
        messengerDb = null
        if (dbInstance) dbInstance.close(reason)
    }

    /**
     * Return the key value of a record for a store, using the store's primary key field.
     */
    function storeKeyOf(storeName, value) {
        const field = STORE_KEY_PATHS[storeName]
        return value && field ? value[field] : undefined
    }

    /**
     * Insert or replace a record in the selected IndexedDB object store.
     */
    async function dbPut(storeName, value) {
        const db = await openDb()
        await db.update([{ tbn: storeName, tbk: storeKeyOf(storeName, value), tbv: value }], 'put')
        return value
    }

    /**
     * Persist an encrypted message and its outbox entry in one IndexedDB transaction.
     */
    async function dbSaveMessageAndOutbox(message, outboxItem) {
        const db = await openDb()
        await db.update([
            { tbn: 'messages', tbk: storeKeyOf('messages', message), tbv: message },
            { tbn: 'outbox', tbk: storeKeyOf('outbox', outboxItem), tbv: outboxItem }
        ], 'put')
        return message
    }

    /**
     * Delete a record from the selected IndexedDB object store.
     */
    async function dbDelete(storeName, key) {
        const db = await openDb()
        await db.delete({ tbn: storeName, tbk: key })
    }

    /**
     * Retrieve all records from the selected IndexedDB object store.
     */
    async function dbGetAll(storeName) {
        const db = await openDb()
        return (await db.read({ tbn: storeName, method: 'getAll' })) || []
    }

    /**
     * Retrieve records matching an indexed value from an IndexedDB object store.
     */
    async function dbGetByIndex(storeName, indexName, key) {
        const db = await openDb()
        return (await db.read({ tbn: storeName, method: 'index', tbi: indexName, tbk: key })) || []
    }

    /**
     * Count records matching an indexed value without loading their stored Blobs.
     */
    async function dbCountByIndex(storeName, indexName, key) {
        const db = await openDb()
        return (await db.read({ tbn: storeName, method: 'indexCount', tbi: indexName, tbk: key })) || 0
    }

    /**
     * Delete all records matching an indexed value from an IndexedDB object store.
     */
    async function dbDeleteByIndex(storeName, indexName, key) {
        const db = await openDb()
        await db.deleteRange({ tbn: storeName, tbi: indexName, tbk: key })
    }

    /**
     * List pending push inbox records (session store, keys inbox:<msgId>), skipping the keys in `exclude`.
     */
    async function dbListPushInbox(limit = 100, exclude = null) {
        const db = await openDb()
        const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100))
        const skip = exclude instanceof Set ? exclude : null
        const keys = (await db.read({ tbn: 'session', method: 'keys', tbk: 'inbox:' }))
            .filter(key => !skip || !skip.has(key))
            .slice(0, safeLimit)
        if (!keys.length) return []
        const values = await db.read({ tbn: 'session', method: 'many', tbk: keys })
        return values.filter(value => value && value._type === 'push_inbox')
    }

    /**
     * Delete every pending push inbox record of one contact.
     */
    async function dbDeleteInboxForContact(contactId) {
        const db = await openDb()
        const keys = await db.read({ tbn: 'session', method: 'keys', tbk: 'inbox:' })
        if (!keys.length) return
        const values = await db.read({ tbn: 'session', method: 'many', tbk: keys })
        const doomed = keys.filter((key, index) => values[index] && values[index].contactId === contactId)
        if (doomed.length) await db.delete(doomed.map(key => ({ tbn: 'session', tbk: key })))
    }

    /**
     * Delete records of a store by key, in one transaction.
     */
    async function dbDeleteKeys(storeName, keys) {
        const list = (Array.isArray(keys) ? keys : [keys]).filter(key => typeof key === 'string')
        if (!list.length) return
        const db = await openDb()
        await db.delete(list.map(key => ({ tbn: storeName, tbk: key })))
    }

    /**
     * Retrieve one record by key from the selected IndexedDB object store.
     */
    async function dbGet(storeName, key) {
        const db = await openDb()
        return (await db.read({ tbn: storeName, method: 'one', tbk: key })) || null
    }

    /**
     * Strip heavy binary/dataUrl fields when building a sidebar message preview.
     */
    function projectMessageSummary(msg) {
        if (!msg) return null
        return {
            msgId: msg.msgId,
            peerId: msg.peerId,
            direction: msg.direction,
            kind: msg.kind,
            text: msg.text || '',
            fileName: msg.fileName || '',
            createdAt: Number.isFinite(msg.createdAt) ? msg.createdAt : 0,
            acked: Boolean(msg.acked),
            read: Boolean(msg.read),
            callStatus: msg.callStatus || '',
            durationSeconds: Number.isFinite(msg.durationSeconds) ? msg.durationSeconds : 0,
            callStartedAt: Number.isFinite(msg.callStartedAt) ? msg.callStartedAt : 0,
            connectedAt: Number.isFinite(msg.connectedAt) ? msg.connectedAt : 0,
            contactId: msg.contactId || '',
            contactName: msg.contactName || '',
            contactAvatar: msg.contactAvatar || '',
            storageVersion: msg.storageVersion || 0,
            storageIv: msg.storageIv || null,
            storageCiphertext: msg.storageCiphertext || null
        }
    }

    /**
     * Retrieve a page of the most recent messages for a peer using the compound [peerId, createdAt] index.
     */
    async function dbListRecentMessages(peerId, limit = 50, beforeCreatedAt = null, excludeIds = null) {
        const db = await openDb()
        const safeLimit = Math.max(1, Math.min(250, Number(limit) || 50))
        const skipSet = excludeIds instanceof Set ? excludeIds : (Array.isArray(excludeIds) ? new Set(excludeIds) : null)
        const hasBefore = beforeCreatedAt !== null && Number.isFinite(beforeCreatedAt)
        const upper = hasBefore ? beforeCreatedAt : Number.MAX_SAFE_INTEGER
        const upperOpen = hasBefore && !skipSet
        const collected = []
        let hasMore = false
        await db.read({
            tbn: 'messages',
            method: 'cursor',
            tbi: 'peerCreated',
            direction: 'prev',
            range: { lower: [peerId, 0], upper: [peerId, upper], lowerOpen: false, upperOpen },
            skip: skipSet || undefined,
            visit: (val) => {
                if (collected.length < safeLimit) { collected.push(val); return true }
                hasMore = true
                return false
            }
        })
        return { items: collected.reverse(), hasMore }
    }

    /**
     * Read only the latest message summary and unread inbound count for one peer without retaining Blobs in memory.
     */
    async function dbGetPeerSummary(peerId) {
        const db = await openDb()
        let lastMsg = null
        let unreadCount = 0
        let steps = 0
        await db.read({
            tbn: 'messages',
            method: 'cursor',
            tbi: 'peerCreated',
            direction: 'prev',
            range: { lower: [peerId, 0], upper: [peerId, Number.MAX_SAFE_INTEGER] },
            visit: (val) => {
                if (steps >= 200) return false
                steps++
                if (!lastMsg) lastMsg = projectMessageSummary(val)
                if (val && val.direction === 'in') {
                    if (val.read) return false
                    unreadCount++
                }
                return true
            }
        })
        return { lastMsg, unreadCount }
    }

    /**
     * Project a message record into lightweight media (and optional text) metadata without retaining Blobs or encrypted chunks.
     */
    function projectMediaMetadata(msg, includeText = false) {
        if (!msg) return null
        if (msg.kind === 'text') {
            if (!includeText) return null
            return {
                msgId: msg.msgId,
                peerId: msg.peerId,
                direction: msg.direction,
                kind: 'text',
                text: typeof msg.text === 'string' ? msg.text : '',
                createdAt: Number.isFinite(msg.createdAt) ? msg.createdAt : 0,
                hasBlob: false,
                blobSize: 0,
                storageVersion: msg.storageVersion || 0,
                storageIv: msg.storageIv || null,
                storageCiphertext: msg.storageCiphertext || null
            }
        }
        if (!['audio', 'video', 'file'].includes(msg.kind)) return null
        const hasEncryptedBlob = Array.isArray(msg.storageBlobChunks) && msg.storageBlobChunks.length > 0
        const rawBlobSize = (typeof Blob !== 'undefined' && msg.blob instanceof Blob) ? msg.blob.size : 0
        const rawBlobType = (typeof Blob !== 'undefined' && msg.blob instanceof Blob) ? msg.blob.type : ''
        const resolvedMime = msg.mimeType || rawBlobType || inferMediaMimeFromMeta(msg.fileName || '', msg.kind, msg.dataUrl || '')
        return {
            msgId: msg.msgId,
            peerId: msg.peerId,
            direction: msg.direction,
            kind: msg.kind,
            text: typeof msg.text === 'string' ? msg.text : '',
            fileName: msg.fileName || '',
            mimeType: resolvedMime,
            dataUrl: msg.dataUrl || '',
            createdAt: Number.isFinite(msg.createdAt) ? msg.createdAt : 0,
            hasBlob: Boolean(rawBlobSize > 0 || hasEncryptedBlob),
            blobSize: rawBlobSize,
            storageVersion: msg.storageVersion || 0,
            storageIv: msg.storageIv || null,
            storageCiphertext: msg.storageCiphertext || null
        }
    }

    /**
     * List lightweight media (and optional text) metadata entries for one peer in reverse chronological order without loading Blob chunks.
     */
    async function dbListMediaMetadataByPeer(peerId, { includeText = false } = {}) {
        const db = await openDb()
        const items = []
        await db.read({
            tbn: 'messages',
            method: 'cursor',
            tbi: 'peerCreated',
            direction: 'prev',
            range: { lower: [peerId, 0], upper: [peerId, Number.MAX_SAFE_INTEGER] },
            visit: (val) => {
                const meta = projectMediaMetadata(val, includeText)
                if (meta) items.push(meta)
                return true
            }
        })
        return items
    }

    /**
     * Read message headers without loading attachment payloads.
     */
    async function dbListPeerMessageHeaders(peerId) {
        const db = await openDb()
        const items = []
        await db.read({
            tbn: 'messages',
            method: 'cursor',
            tbi: 'peerCreated',
            range: { lower: [peerId, 0], upper: [peerId, Number.MAX_SAFE_INTEGER] },
            visit: (val) => {
                const header = { ...val }
                delete header.storageBlobChunks
                delete header.blob
                delete header.dataUrl
                items.push(header)
                return true
            }
        })
        return items
    }

    /**
     * Mark unread inbound messages for a peer as read and return the raw wire message IDs that transitioned.
     */
    async function dbMarkPeerInboundRead(peerId) {
        const db = await openDb()
        const prefix = `in_${peerId}_`
        const markedRawIds = []
        await db.read({
            tbn: 'messages',
            method: 'cursor',
            write: true,
            tbi: 'peerCreated',
            direction: 'prev',
            range: { lower: [peerId, 0], upper: [peerId, Number.MAX_SAFE_INTEGER] },
            visit: (val) => {
                if (val && val.direction === 'in' && !val.read) {
                    const rawId = typeof val.msgId === 'string' && val.msgId.startsWith(prefix)
                        ? val.msgId.slice(prefix.length)
                        : val.msgId
                    if (rawId) markedRawIds.push(rawId)
                    return { update: { ...val, read: true } }
                }
                return true
            }
        })
        return markedRawIds
    }

    /**
     * Encrypt and cache the unlocked identity private JWK in IndexedDB for the current session lifetime.
          * @param {string} identityId - Identity ID associated with the unlocked key.
     * @param {object} keyBundle - Key bundle containing privateKeyJwk.
     * @returns {Promise<boolean>} True when the short-lived session key record is saved; otherwise false.
*/
    async function saveSessionKeys(identityId, keyBundle) {
        if (!isValidPeerKey(identityId) || !keyBundle || !keyBundle.privateKeyJwk) {
            return false
        }
        if (!getIndexedDbApi() || typeof globalThis.crypto === 'undefined' || !globalThis.crypto.subtle) {
            return false
        }
        const subtle = globalThis.crypto.subtle
        const wrappingKey = await subtle.generateKey(
            { name: 'AES-GCM', length: 256 },
            false,
            ['encrypt', 'decrypt']
        )
        const iv = globalThis.crypto.getRandomValues(new Uint8Array(12))
        const encoded = new TextEncoder().encode(JSON.stringify(keyBundle.privateKeyJwk))
        const ciphertext = await subtle.encrypt({ name: 'AES-GCM', iv }, wrappingKey, encoded)
        const normalizedIdentityId = identityId.trim()
        const walletSettings = loadWallet().settings || {}
        const sessionHours = [6, 12, 48].includes(Number(walletSettings.sessionDurationHours))
            ? Number(walletSettings.sessionDurationHours)
            : SESSION_TTL_MS / (60 * 60 * 1000)
        await dbPut('session', {
            id: SESSION_KEY_ID,
            identityId: normalizedIdentityId,
            wrappingKey,
            iv,
            ciphertext,
            expiresAt: Date.now() + sessionHours * 60 * 60 * 1000
        })
        broadcastSessionState('session-unlocked', normalizedIdentityId)
        return true
    }

    /**
     * Restore a cached signing-key bundle for the expected identity when its session record is valid and unexpired.
          * @param {string} expectedIdentityId - Identity ID that must match the cached record.
     * @returns {Promise<object|null>} Restored signing-key bundle, or null when absent, expired, invalid, or undecryptable.
*/
    async function loadSessionKeys(expectedIdentityId) {
        if (!isValidPeerKey(expectedIdentityId)) return null
        if (!getIndexedDbApi() || typeof globalThis.crypto === 'undefined' || !globalThis.crypto.subtle) {
            return null
        }
        try {
            const rec = await dbGet('session', SESSION_KEY_ID)
            if (!rec || rec.identityId !== expectedIdentityId.trim()) {
                return null
            }
            if (!rec.expiresAt || Date.now() > rec.expiresAt || !rec.wrappingKey || !rec.iv || !rec.ciphertext) {
                await clearSessionKeys()
                return null
            }
            const subtle = globalThis.crypto.subtle
            const decrypted = await subtle.decrypt(
                { name: 'AES-GCM', iv: rec.iv },
                rec.wrappingKey,
                rec.ciphertext
            )
            const privateKeyJwk = JSON.parse(new TextDecoder().decode(decrypted))
            const signingKey = await subtle.importKey(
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
        } catch (_) {
            await clearSessionKeys()
            return null
        }
    }

    /**
     * Remove the cached unlocked signing-key session record.
          * @returns {Promise<void>} Resolves after attempting to remove the active cached session key.
*/
    async function clearSessionKeys() {
        if (!getIndexedDbApi()) return
        let identityId = ''
        try {
            const current = await dbGet('session', SESSION_KEY_ID)
            identityId = current && current.identityId ? current.identityId : ''
        } catch (_) {}
        await dbDelete('session', SESSION_KEY_ID).catch(() => {})
        if (!identityId) {
            const wallet = loadWallet()
            identityId = wallet && wallet.identity ? wallet.identity.id : ''
        }
        broadcastSessionState('session-locked', identityId)
    }

    /**
     * Restart the active cached session from now with the given duration, if it has not already expired.
     * The wrapped key material is left unchanged; only the expiry timestamp is written.
     * Used when the user changes the session duration setting, so the new value applies immediately.
     * @param {string} identityId - Identity that owns the active session.
     * @param {number} durationHours - Session duration in hours: 6, 12, or 48. Other values fall back to the default.
     * @returns {Promise<boolean>} True when the expiry timestamp was renewed.
     */
    async function renewSessionExpiry(identityId, durationHours) {
        if (!isValidPeerKey(identityId) || !getIndexedDbApi()) return false
        const rec = await dbGet('session', SESSION_KEY_ID).catch(() => null)
        if (!rec || rec.identityId !== identityId.trim()) return false
        if (!rec.expiresAt || Date.now() > rec.expiresAt) return false
        const hours = [6, 12, 48].includes(Number(durationHours))
            ? Number(durationHours)
            : SESSION_TTL_MS / (60 * 60 * 1000)
        await dbPut('session', { ...rec, expiresAt: Date.now() + hours * 60 * 60 * 1000 })
        return true
    }

    /**
     * Remove the cached session record when it has expired or has no expiry time.
     * Runs when the module loads, so expired key material does not stay in IndexedDB until it is read.
     * @returns {Promise<boolean>} True when an expired or invalid record was removed.
     */
    async function purgeExpiredSessions() {
        if (!getIndexedDbApi()) return false
        const rec = await dbGet('session', SESSION_KEY_ID).catch(() => null)
        if (!rec || (rec.expiresAt && Date.now() <= rec.expiresAt)) return false
        await clearSessionKeys()
        return true
    }

    // ---- Self-contained ISO/IEC 18004 QR Code Generator (Byte mode, ECC Level M, Versions 1..15) ----
    const QR_GF_EXP = new Uint8Array(512)
    const QR_GF_LOG = new Uint8Array(256)
    ;(function initQrGalois() {
        let v = 1
        for (let i = 0; i < 255; i++) {
            QR_GF_EXP[i] = v
            QR_GF_EXP[i + 255] = v
            QR_GF_LOG[v] = i
            v <<= 1
            if (v & 0x100) v ^= 0x11d
        }
    }())

    const QR_M_SPECS = [
        null,
        { ecPerBlock: 10, blocks: [[1, 16]] },
        { ecPerBlock: 16, blocks: [[1, 28]] },
        { ecPerBlock: 26, blocks: [[1, 44]] },
        { ecPerBlock: 18, blocks: [[2, 32]] },
        { ecPerBlock: 24, blocks: [[2, 43]] },
        { ecPerBlock: 16, blocks: [[4, 27]] },
        { ecPerBlock: 18, blocks: [[4, 31]] },
        { ecPerBlock: 22, blocks: [[2, 38], [2, 39]] },
        { ecPerBlock: 22, blocks: [[3, 36], [2, 37]] },
        { ecPerBlock: 26, blocks: [[4, 43], [1, 44]] },
        { ecPerBlock: 30, blocks: [[1, 50], [4, 51]] },
        { ecPerBlock: 22, blocks: [[6, 36], [2, 37]] },
        { ecPerBlock: 22, blocks: [[8, 37], [1, 38]] },
        { ecPerBlock: 24, blocks: [[4, 40], [5, 41]] },
        { ecPerBlock: 24, blocks: [[5, 41], [5, 42]] }
    ]

    const QR_ALIGN_COORDS = [
        null,
        [],
        [6, 18],
        [6, 22],
        [6, 26],
        [6, 30],
        [6, 34],
        [6, 22, 38],
        [6, 24, 42],
        [6, 26, 46],
        [6, 28, 50],
        [6, 30, 54],
        [6, 32, 58],
        [6, 34, 62],
        [6, 26, 46, 66],
        [6, 26, 48, 70]
    ]

    const QR_REMAINDER_BITS = [0, 0, 7, 7, 7, 7, 7, 0, 0, 0, 0, 0, 0, 0, 3, 3]

    /**
 * Generate the Reed-Solomon error-correction generator polynomial for the requested degree.
 * @param {*} ecLen - ecLen value.
 */
function qrRsGeneratorPoly(ecLen) {
        let poly = [1]
        for (let i = 0; i < ecLen; i++) {
            const next = new Array(poly.length + 1).fill(0)
            const factor = QR_GF_EXP[i]
            for (let j = 0; j < poly.length; j++) {
                next[j] ^= poly[j]
                if (poly[j] !== 0) {
                    next[j + 1] ^= QR_GF_EXP[QR_GF_LOG[poly[j]] + QR_GF_LOG[factor]]
                }
            }
            poly = next
        }
        return poly
    }

    /**
 * Calculate the Reed-Solomon remainder bytes for a QR data block.
 * @param {*} dataBytes - dataBytes value.
 * @param {*} ecLen - ecLen value.
 */
function qrRsRemainder(dataBytes, ecLen) {
        const gen = qrRsGeneratorPoly(ecLen)
        const buf = new Uint8Array(dataBytes.length + ecLen)
        buf.set(dataBytes, 0)
        for (let i = 0; i < dataBytes.length; i++) {
            const coef = buf[i]
            if (coef !== 0) {
                const logCoef = QR_GF_LOG[coef]
                for (let j = 0; j < gen.length; j++) {
                    if (gen[j] !== 0) {
                        buf[i + j] ^= QR_GF_EXP[logCoef + QR_GF_LOG[gen[j]]]
                    }
                }
            }
        }
        return buf.slice(dataBytes.length)
    }

    /**
 * Calculate the bit length used by the QR BCH format and version calculations.
 * @param {*} val - val value.
 */
function qrBchDigit(val) {
        let digit = 0
        while (val !== 0) {
            digit++
            val >>>= 1
        }
        return digit
    }

    /**
 * Generate the masked QR format-information bit sequence for the selected mask pattern.
 * @param {*} mask - mask value.
 */
function qrFormatInfoBits(mask) {
        // ECC Level M = 0b00
        const data = mask & 7
        let d = data << 10
        const poly = 0x537
        while (qrBchDigit(d) - qrBchDigit(poly) >= 0) {
            d ^= poly << (qrBchDigit(d) - qrBchDigit(poly))
        }
        return ((data << 10) | d) ^ 0x5412
    }

    /**
 * Generate the BCH-protected QR version-information bit sequence.
 * @param {*} version - version value.
 */
function qrVersionInfoBits(version) {
        let d = version << 12
        const poly = 0x1f25
        while (qrBchDigit(d) - qrBchDigit(poly) >= 0) {
            d ^= poly << (qrBchDigit(d) - qrBchDigit(poly))
        }
        return (version << 12) | d
    }

    /**
 * Evaluate the QR data-mask condition for the specified mask and module coordinates.
 * @param {*} mask - mask value.
 * @param {*} r - r value.
 * @param {*} c - c value.
 */
function qrMaskCondition(mask, r, c) {
        switch (mask) {
            case 0: return ((r + c) & 1) === 0
            case 1: return (r & 1) === 0
            case 2: return (c % 3) === 0
            case 3: return ((r + c) % 3) === 0
            case 4: return (((r >> 1) + Math.floor(c / 3)) & 1) === 0
            case 5: return (((r * c) & 1) + ((r * c) % 3)) === 0
            case 6: return ((((r * c) & 1) + ((r * c) % 3)) & 1) === 0
            default: return ((((r + c) & 1) + ((r * c) % 3)) & 1) === 0
        }
    }

    /**
 * Calculate the QR mask penalty score for a completed module matrix.
 * @param {*} grid - grid value.
 * @param {*} size - size value.
 */
function qrPenaltyScore(grid, size) {
        let penalty = 0
        let darkCount = 0

        for (let r = 0; r < size; r++) {
            let runColor = grid[r][0]
            let runLen = 1
            if (runColor) darkCount++
            for (let c = 1; c < size; c++) {
                const v = grid[r][c]
                if (v) darkCount++
                if (v === runColor) {
                    runLen++
                } else {
                    if (runLen >= 5) penalty += 3 + (runLen - 5)
                    runColor = v
                    runLen = 1
                }
            }
            if (runLen >= 5) penalty += 3 + (runLen - 5)
        }

        for (let c = 0; c < size; c++) {
            let runColor = grid[0][c]
            let runLen = 1
            for (let r = 1; r < size; r++) {
                const v = grid[r][c]
                if (v === runColor) {
                    runLen++
                } else {
                    if (runLen >= 5) penalty += 3 + (runLen - 5)
                    runColor = v
                    runLen = 1
                }
            }
            if (runLen >= 5) penalty += 3 + (runLen - 5)
        }

        for (let r = 0; r < size - 1; r++) {
            for (let c = 0; c < size - 1; c++) {
                const v = grid[r][c]
                if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) {
                    penalty += 3
                }
            }
        }

        /**
 * Count finder-like patterns in a QR matrix row or column for mask penalty scoring.
 * @param {*} getAt - getAt value.
 * @param {*} len - len value.
 */
const matchesFinder = (getAt, len) => {
            let hits = 0
            for (let i = 0; i <= len - 11; i++) {
                if (
                    getAt(i) && !getAt(i + 1) && getAt(i + 2) && getAt(i + 3) && getAt(i + 4) &&
                    !getAt(i + 5) && getAt(i + 6) && !getAt(i + 7) && !getAt(i + 8) && !getAt(i + 9) && !getAt(i + 10)
                ) hits++
                if (
                    !getAt(i) && !getAt(i + 1) && !getAt(i + 2) && !getAt(i + 3) && getAt(i + 4) &&
                    !getAt(i + 5) && getAt(i + 6) && getAt(i + 7) && getAt(i + 8) && !getAt(i + 9) && getAt(i + 10)
                ) hits++
            }
            return hits * 40
        }
        for (let r = 0; r < size; r++) {
            penalty += matchesFinder((c) => grid[r][c], size)
        }
        for (let c = 0; c < size; c++) {
            penalty += matchesFinder((r) => grid[r][c], size)
        }

        const total = size * size
        const pct = Math.abs((darkCount * 100) / total - 50)
        penalty += Math.floor(pct / 5) * 10
        return penalty
    }

    /**
     * Encode a UTF-8 string into an ISO/IEC 18004 QR module matrix (Byte mode, ECC Level M).
     * @param {string} text - Payload text or URL to encode.
     * @returns {{version: number, size: number, modules: Uint8Array[]}} Encoded QR matrix.
     */
    function generateQrMatrix(text) {
        const bytes = new TextEncoder().encode(String(text || ''))
        let version = 0
        for (let v = 1; v < QR_M_SPECS.length; v++) {
            const spec = QR_M_SPECS[v]
            const dataCapBytes = spec.blocks.reduce((sum, [cnt, cap]) => sum + cnt * cap, 0)
            const countBits = v < 10 ? 8 : 16
            const neededBits = 4 + countBits + bytes.length * 8
            if (neededBits <= dataCapBytes * 8) {
                version = v
                break
            }
        }
        if (!version) {
            throw new Error('QR payload exceeds supported length.')
        }

        const spec = QR_M_SPECS[version]
        const dataCapBytes = spec.blocks.reduce((sum, [cnt, cap]) => sum + cnt * cap, 0)
        const bitBuf = []
        /**
 * Append the requested number of most-significant bits from a value to the QR bit buffer.
 * @param {*} val - val value.
 * @param {*} len - len value.
 */
const pushBits = (val, len) => {
            for (let i = len - 1; i >= 0; i--) {
                bitBuf.push((val >>> i) & 1)
            }
        }
        pushBits(0b0100, 4) // Byte mode
        pushBits(bytes.length, version < 10 ? 8 : 16)
        for (let i = 0; i < bytes.length; i++) {
            pushBits(bytes[i], 8)
        }
        const totalDataBits = dataCapBytes * 8
        const termLen = Math.min(4, totalDataBits - bitBuf.length)
        pushBits(0, termLen)
        while (bitBuf.length % 8 !== 0) bitBuf.push(0)
        let padToggle = 0
        while (bitBuf.length < totalDataBits) {
            pushBits(padToggle ? 0x11 : 0xec, 8)
            padToggle ^= 1
        }

        const dataCodewords = new Uint8Array(dataCapBytes)
        for (let i = 0; i < dataCapBytes; i++) {
            let b = 0
            for (let bit = 0; bit < 8; bit++) {
                b = (b << 1) | bitBuf[i * 8 + bit]
            }
            dataCodewords[i] = b
        }

        const dataBlocks = []
        const ecBlocks = []
        let offset = 0
        for (const [count, len] of spec.blocks) {
            for (let b = 0; b < count; b++) {
                const slice = dataCodewords.slice(offset, offset + len)
                offset += len
                dataBlocks.push(slice)
                ecBlocks.push(qrRsRemainder(slice, spec.ecPerBlock))
            }
        }

        const finalBits = []
        const maxDataLen = Math.max(...dataBlocks.map(b => b.length))
        for (let i = 0; i < maxDataLen; i++) {
            for (const blk of dataBlocks) {
                if (i < blk.length) {
                    for (let bit = 7; bit >= 0; bit--) finalBits.push((blk[i] >>> bit) & 1)
                }
            }
        }
        for (let i = 0; i < spec.ecPerBlock; i++) {
            for (const blk of ecBlocks) {
                for (let bit = 7; bit >= 0; bit--) finalBits.push((blk[i] >>> bit) & 1)
            }
        }
        for (let i = 0; i < QR_REMAINDER_BITS[version]; i++) finalBits.push(0)

        const size = version * 4 + 17
        const base = Array.from({ length: size }, () => new Int8Array(size).fill(-1))
        const isFunc = Array.from({ length: size }, () => new Uint8Array(size))

        /**
 * Set a QR function module and mark its matrix position as reserved.
 * @param {*} r - r value.
 * @param {*} c - c value.
 * @param {*} dark - dark value.
 */
const setFunc = (r, c, dark) => {
            if (r < 0 || c < 0 || r >= size || c >= size) return
            base[r][c] = dark ? 1 : 0
            isFunc[r][c] = 1
        }

        /**
 * Draw a QR finder pattern and its separator at the specified matrix origin.
 * @param {*} r0 - r0 value.
 * @param {*} c0 - c0 value.
 */
const drawFinder = (r0, c0) => {
            for (let dr = -1; dr <= 7; dr++) {
                for (let dc = -1; dc <= 7; dc++) {
                    const r = r0 + dr
                    const c = c0 + dc
                    if (r < 0 || c < 0 || r >= size || c >= size) continue
                    const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
                    const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4
                    const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6
                    setFunc(r, c, inOuter && (onBorder || inCore))
                }
            }
        }
        drawFinder(0, 0)
        drawFinder(0, size - 7)
        drawFinder(size - 7, 0)

        const align = QR_ALIGN_COORDS[version]
        for (const r0 of align) {
            for (const c0 of align) {
                if (
                    (r0 <= 8 && c0 <= 8) ||
                    (r0 <= 8 && c0 >= size - 9) ||
                    (r0 >= size - 9 && c0 <= 8)
                ) continue
                for (let dr = -2; dr <= 2; dr++) {
                    for (let dc = -2; dc <= 2; dc++) {
                        const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1
                        setFunc(r0 + dr, c0 + dc, dark)
                    }
                }
            }
        }

        for (let i = 8; i < size - 8; i++) {
            if (!isFunc[6][i]) setFunc(6, i, (i & 1) === 0)
            if (!isFunc[i][6]) setFunc(i, 6, (i & 1) === 0)
        }

        // Reserve format info cells (values filled per mask evaluation)
        for (let i = 0; i <= 8; i++) {
            if (i !== 6) {
                setFunc(8, i, false)
                setFunc(i, 8, false)
            }
        }
        for (let i = size - 8; i < size; i++) {
            setFunc(8, i, false)
            setFunc(i, 8, false)
        }
        setFunc(size - 8, 8, true)

        if (version >= 7) {
            const vBits = qrVersionInfoBits(version)
            for (let i = 0; i < 18; i++) {
                const bit = (vBits >>> i) & 1
                const r = Math.floor(i / 3)
                const c = size - 11 + (i % 3)
                setFunc(r, c, bit === 1)
                setFunc(c, r, bit === 1)
            }
        }

        // Place data bits in zigzag order
        let bitIdx = 0
        let dir = -1
        for (let col = size - 1; col >= 1; col -= 2) {
            if (col === 6) col--
            for (let step = 0; step < size; step++) {
                const r = dir === -1 ? (size - 1 - step) : step
                for (let dx = 0; dx < 2; dx++) {
                    const c = col - dx
                    if (!isFunc[r][c]) {
                        base[r][c] = bitIdx < finalBits.length ? finalBits[bitIdx++] : 0
                    }
                }
            }
            dir = -dir
        }

        let bestMask = 0
        let bestPenalty = Infinity
        let bestGrid = null

        for (let mask = 0; mask < 8; mask++) {
            const grid = base.map(row => new Uint8Array(row))
            for (let r = 0; r < size; r++) {
                for (let c = 0; c < size; c++) {
                    if (!isFunc[r][c] && qrMaskCondition(mask, r, c)) {
                        grid[r][c] ^= 1
                    }
                }
            }
            const fmt = qrFormatInfoBits(mask)
            for (let i = 0; i < 15; i++) {
                const bit = (fmt >>> i) & 1
                if (i < 6) grid[i][8] = bit
                else if (i < 8) grid[i + 1][8] = bit
                else grid[size - 15 + i][8] = bit

                if (i < 8) grid[8][size - i - 1] = bit
                else if (i < 9) grid[8][15 - i] = bit
                else grid[8][14 - i] = bit
            }
            grid[size - 8][8] = 1

            const score = qrPenaltyScore(grid, size)
            if (score < bestPenalty) {
                bestPenalty = score
                bestMask = mask
                bestGrid = grid
            }
        }

        return { version, size, mask: bestMask, modules: bestGrid }
    }

    /**
     * Render a crisp SVG QR code and UTF-8 SVG data URL for any text or invite link.
     * @param {string} text - Text or URL to encode.
     * @param {number} [quietZone=4] - Quiet-zone border width in modules.
     * @returns {{svg: string, dataUrl: string, moduleCount: number, version: number}} Generated QR graphics.
     */
    function generateQrSvg(text, quietZone = 4) {
        const margin = Math.max(2, Math.min(8, Number(quietZone) || 4))
        const { version, size, modules } = generateQrMatrix(text)
        const total = size + margin * 2
        const parts = []
        for (let r = 0; r < size; r++) {
            const row = modules[r]
            let c = 0
            while (c < size) {
                if (row[c]) {
                    const start = c
                    while (c < size && row[c]) c++
                    parts.push(`M${start + margin},${r + margin}h${c - start}v1h-${c - start}z`)
                } else {
                    c++
                }
            }
        }
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="${total}" height="${total}" fill="#ffffff"/><path fill="#0f172a" d="${parts.join('')}"/></svg>`
        const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
        return {
            svg,
            dataUrl,
            moduleCount: size,
            version
        }
    }

    /**
     * Retrieve a cached QR code record from IndexedDB for an identity.
     * @param {string} identityId - Identity ID associated with the QR code.
     * @returns {Promise<object|null>} Cached QR code record or null when absent.
     */
    async function getWalletQrCode(identityId) {
        if (!isValidPeerKey(identityId) || !getIndexedDbApi()) return null
        try {
            return await dbGet('wallet_qr', identityId.trim())
        } catch (_) {
            return null
        }
    }

    /**
     * Return a cached QR code from IndexedDB when available and matching the invite URL,
     * otherwise generate it silently, store it in IndexedDB, and return it.
     * Never writes QR data into the wallet JSON or localStorage backup.
     * @param {string} identityId - Active wallet identity ID.
     * @param {string} inviteUrl - Full chat invitation URL for this identity.
     * @returns {Promise<{identityId: string, url: string, svg: string, dataUrl: string, moduleCount: number, version: number, createdAt: number}>}
     */
    async function getOrCreateWalletQrCode(identityId, inviteUrl) {
        if (!isValidPeerKey(identityId)) {
            throw new Error('Valid identity ID required for QR code.')
        }
        const normId = identityId.trim()
        const cleanUrl = String(inviteUrl || '').trim()
        if (!cleanUrl) {
            throw new Error('Invite URL is required for QR code.')
        }

        if (getIndexedDbApi()) {
            try {
                const cached = await dbGet('wallet_qr', normId)
                if (cached
                    && cached.url === cleanUrl
                    && typeof cached.dataUrl === 'string'
                    && cached.dataUrl.startsWith('data:image/svg+xml')) {
                    return cached
                }
            } catch (_) {}
        }

        const rendered = generateQrSvg(cleanUrl, 4)
        const record = {
            identityId: normId,
            url: cleanUrl,
            svg: rendered.svg,
            dataUrl: rendered.dataUrl,
            moduleCount: rendered.moduleCount,
            version: rendered.version,
            createdAt: Date.now()
        }

        if (getIndexedDbApi()) {
            try {
                await dbPut('wallet_qr', record)
            } catch (_) {}
        }
        return record
    }

    /**
     * Remove cached QR code record(s) from IndexedDB.
     * @param {string} [identityId] - Specific identity ID to delete, or omit to clear all cached QR records.
     * @returns {Promise<void>}
     */
    async function clearWalletQrCode(identityId = '') {
        if (!getIndexedDbApi()) return
        try {
            if (isValidPeerKey(identityId)) {
                await dbDelete('wallet_qr', identityId.trim())
                return
            }
            const db = await openDb()
            await db.deleteRange({ tbn: 'wallet_qr' })
        } catch (_) {}
    }

    /**
     * Retrieve the signed identity-card payload cached in the wallet_qr store.
     * The fixed key keeps this record separate from per-identity chat invitation QR codes.
     * @returns {Promise<object|null>} Cached card payload record.
     */
    async function getCardPayload() {
        if (!getIndexedDbApi()) return null
        try {
            return await dbGet('wallet_qr', 'card_payload')
        } catch (_) {
            return null
        }
    }

    /**
     * Save the signed identity-card payload using its fixed wallet_qr key.
     * @param {object} record - Signed payload and its QR graphics.
     * @returns {Promise<object>} Persisted card payload record.
     */
    async function saveCardPayload(record) {
        if (!record || typeof record !== 'object'
            || !record.payload || typeof record.payload !== 'object'
            || typeof record.signature !== 'string'
            || typeof record.svg !== 'string'
            || typeof record.dataUrl !== 'string') {
            throw new Error('Invalid identity-card payload record.')
        }
        return dbPut('wallet_qr', {
            ...record,
            identityId: 'card_payload'
        })
    }

    /**
     * Public WalletStore API shared by the wallet, authorization popup, and messenger pages.
     *
     * @namespace WalletStore
     */
    const exported = {
        DEFAULT_BACKBONE_URL,
        loadWallet,
        saveWallet,
        loadTurnCredentials,
        saveTurnCredentials,
        createEmptyWallet,
        normalizeWallet,
        getHostAuthorization,
        getHostAuthorizationRecord,
        getActiveHostAuthorization,
        saveHostAuthorization,
        revokeHostAuthorization,
        resolveNodeUrl,
        getBackboneCandidates,
        connectWithFallback,
        confirmConnectedBackbone,
        connectNode,
        getActiveNodeUrl,
        onActiveNodeChange,
        filterProfileByScopes,
        buildSignedProfilePackage,
        resizeImageToDataUrl,
        compressImageBlob,
        isValidHexId,
        isValidPeerKey,
        sanitizeNodeUrl,
        sanitizeHttpUrl,
        sanitizeAvatarUrl,
        sanitizeMediaDataUrl,
        sanitizeMediaMime,
        inferMediaMimeFromMeta,
        resolveSafeMediaMime,
        sanitizeFileName,
        cleanText,
        isValidPassphrase,
        recordPassphraseFailure,
        resetPassphraseFailures,
        saveSessionKeys,
        loadSessionKeys,
        clearSessionKeys,
        renewSessionExpiry,
        purgeExpiredSessions,
        generateQrSvg,
        getWalletQrCode,
        getOrCreateWalletQrCode,
        getCardPayload,
        saveCardPayload,
        clearWalletQrCode,
        setStorageBackend,
        getStorageBackend,
        clearStorage,
        /**
         * @namespace WalletStore.backbones
         * @property {() => Promise<object[]>} list - List saved federation backbones with normalized, deduplicated URLs.
         * @property {(record: object) => Promise<object>} save - Save or update a federation backbone.
         * @property {(nodeUrl: string, options?: object) => Promise<{sourceUrl: string, added: number, total: number}>} syncFromNode - Save a healthy node and add newly discovered federation peers from `/api/peers`.
         */
        backbones: {
            list: listBackbones,
            save: saveBackbone,
            syncFromNode: syncBackbonesFromNode
        },
        /**
         * @namespace WalletStore.outbox
         * @property {(item: object) => Promise<object>} add - Persist an outgoing message for later delivery.
         * @property {(msgId: string) => Promise<void>} remove - Remove a queued message by ID.
         * @property {() => Promise<object[]>} list - Retrieve all queued outgoing messages.
         * @property {(toId: string) => Promise<object[]>} listByPeer - Retrieve queued outgoing messages for one peer.
         */
        outbox: {
            add: (item) => dbPut('outbox', item),
            remove: (msgId) => dbDelete('outbox', msgId),
            list: () => dbGetAll('outbox'),
            listByPeer: (toId) => dbGetByIndex('outbox', 'toId', toId)
        },
        /**
         * @namespace WalletStore.mediaChunks
         * @property {(record: object) => Promise<object>} save - Persist a received binary attachment chunk.
         * @property {() => Promise<object[]>} listAll - Retrieve all stored media chunk records.
         * @property {(transferId: string) => Promise<number>} count - Count stored chunks for a transfer.
         * @property {(transferId: string) => Promise<object[]>} list - Retrieve ordered chunks for a transfer.
         * @property {(transferId: string) => Promise<void>} clear - Delete all chunks belonging to a transfer.
         */
        mediaChunks: {
            save: (record) => dbPut('media_chunks', record),
            listAll: () => dbGetAll('media_chunks'),
            count: (transferId) => dbCountByIndex('media_chunks', 'transferId', transferId),
            list: async (transferId) => (await dbGetByIndex('media_chunks', 'transferId', transferId)).sort((a, b) => a.index - b.index),
            clear: (transferId) => dbDeleteByIndex('media_chunks', 'transferId', transferId)
        },
        /**
         * @namespace WalletStore.pushScope
         * @property {(contactId: string) => Promise<object|null>} get - Load the push record for a contact.
         * @property {(record: object) => Promise<object>} put - Persist a contact push record.
         * @property {(contactId: string) => Promise<void>} remove - Remove a contact push record.
         */
        pushScope: {
            get: (contactId) => dbGet('session', 'push:' + contactId),
            put: (record) => dbPut('session', record),
            remove: (contactId) => dbDeleteKeys('session', 'push:' + contactId)
        },
        /**
         * @namespace WalletStore.pushInbox
         * @property {(limit?: number, exclude?: Set<string>|null) => Promise<object[]>} listPending - List pending encrypted push inbox entries.
         * @property {(ids: string[]) => Promise<void>} remove - Delete processed or dropped inbox records by key.
         * @property {(contactId: string) => Promise<void>} removeForContact - Delete all pending push inbox records from a contact.
         */
        pushInbox: {
            listPending: (limit = 100, exclude = null) => dbListPushInbox(limit, exclude),
            remove: (ids) => dbDeleteKeys('session', ids),
            removeForContact: (contactId) => dbDeleteInboxForContact(contactId)
        },
        /**
         * @namespace WalletStore.messages
         * @property {(message: object) => Promise<object>} save - Persist a message record.
         * @property {(message: object, outboxItem: object) => Promise<object>} saveAndQueue - Persist a message and its outbox entry atomically.
         * @property {(msgId: string) => Promise<object|null>} get - Retrieve a single message record by ID.
         * @property {() => Promise<object[]>} listAll - Retrieve all stored message records.
         * @property {(peerId: string) => Promise<object[]>} listByPeer - Retrieve stored message records for one peer.
         * @property {(peerId: string) => Promise<object[]>} listHeadersByPeer - Retrieve message metadata headers for one peer without blobs.
         * @property {(peerId: string, limit?: number, beforeCreatedAt?: number|null, excludeIds?: Set<string>|null) => Promise<{items: object[], hasMore: boolean}>} listRecentByPeer - Retrieve a chronological page of recent messages for one peer.
         * @property {(peerId: string, opts?: object) => Promise<object[]>} listMediaMetadataByPeer - Retrieve media attachment metadata for one peer.
         * @property {(peerId: string) => Promise<{lastMsg: object|null, unreadCount: number}>} getPeerSummary - Retrieve the latest message preview and unread count for a peer.
         * @property {(peerId: string) => Promise<string[]>} markInboundRead - Mark unread inbound messages as read and return their wire IDs.
         * @property {(msgId: string) => Promise<void>} remove - Delete a message by ID.
         * @property {(peerId: string) => Promise<void>} clearPeer - Delete every stored message belonging to a peer.
         */
        messages: {
            save: (msg) => dbPut('messages', msg),
            saveAndQueue: (msg, outboxItem) => dbSaveMessageAndOutbox(msg, outboxItem),
            get: (msgId) => dbGet('messages', msgId),
            listAll: () => dbGetAll('messages'),
            listByPeer: (peerId) => dbGetByIndex('messages', 'peerId', peerId),
            listHeadersByPeer: (peerId) => dbListPeerMessageHeaders(peerId),
            listRecentByPeer: (peerId, limit = 50, beforeCreatedAt = null, excludeIds = null) => dbListRecentMessages(peerId, limit, beforeCreatedAt, excludeIds),
            listMediaMetadataByPeer: (peerId, opts) => dbListMediaMetadataByPeer(peerId, opts),
            getPeerSummary: (peerId) => dbGetPeerSummary(peerId),
            markInboundRead: (peerId) => dbMarkPeerInboundRead(peerId),
            remove: (msgId) => dbDelete('messages', msgId),
            clearPeer: (peerId) => dbDeleteByIndex('messages', 'peerId', peerId)
        }
    }

    purgeExpiredSessions().catch(() => {})
    return exported
})()

export { WalletStore }
