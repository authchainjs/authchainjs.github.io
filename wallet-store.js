/**
 * AuthChainJS Portal Wallet Storage, Profile Signing & IndexedDB Messenger Outbox
 * Used across portal/index.html, portal/auth.html, and portal/chat.html
 * @license The MIT License (MIT)
 */
(function (root) {
    // Endereço hardcoded do primeiro backnode da rede AuthChainJS
    const DEFAULT_BACKBONE_URL = 'https://signaling-um.onrender.com'
    const WALLET_KEY = 'authchain_wallet_v1'
    const DB_NAME = 'authchain_messenger_db'
    const DB_VERSION = 2
    const SESSION_KEY_ID = 'active_session'
    const SESSION_TTL_MS = 12 * 60 * 60 * 1000
    let customLocalStorage = null
    let customIndexedDB = null

    function getLocalStorageApi() {
        return customLocalStorage || (typeof localStorage !== 'undefined' ? localStorage : null)
    }

    function getIndexedDbApi() {
        return customIndexedDB || (typeof indexedDB !== 'undefined' ? indexedDB : null)
    }

    function setStorageBackend(backends = {}) {
        if (backends && backends.localStorage) {
            customLocalStorage = backends.localStorage
        }
        if (backends && backends.indexedDB) {
            customIndexedDB = backends.indexedDB
        }
    }

    function getStorageBackend() {
        return {
            localStorage: getLocalStorageApi(),
            indexedDB: getIndexedDbApi()
        }
    }

    const HEX_ID_RE = /^[0-9a-f]{64}$/i
    const B64U_COORD_RE = /^[A-Za-z0-9_-]{42,46}$/
    const B64U_TOKEN_RE = /^[A-Za-z0-9_-]{12,16384}$/
    const PLUGIN_ID_RE = /^[A-Za-z0-9._-]{1,80}$/
    const ALLOWED_SCOPES = new Set(['nickname', 'avatar', 'publicEmail', 'links', 'bio', 'plugins'])

    const RASTER_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i
    const AUDIO_DATA_URL_RE = /^data:audio\/(?:webm|ogg|mpeg|mp3|wav|mp4|aac|flac)(?:;\s*codecs=[A-Za-z0-9.,_-]+)?;base64,[A-Za-z0-9+/=]+$/i
    const VIDEO_DATA_URL_RE = /^data:video\/(?:webm|mp4|ogg)(?:;\s*codecs=[A-Za-z0-9.,_-]+)?;base64,[A-Za-z0-9+/=]+$/i
    const SAFE_FILE_DATA_URL_RE = /^data:(?:image\/(?:png|jpeg|jpg|webp|gif)|application\/(?:pdf|octet-stream)|text\/plain);base64,[A-Za-z0-9+/=]+$/i

    function isSafeString(val, maxLen = 512) {
        return typeof val === 'string' && val.length <= maxLen
    }

    function cleanText(val, maxLen = 256) {
        if (typeof val !== 'string') return ''
        return val.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, maxLen)
    }

    function isValidHexId(id) {
        return typeof id === 'string' && HEX_ID_RE.test(id.trim())
    }

    function isLoopbackHost(hostname) {
        const h = String(hostname || '').toLowerCase()
        return h === 'localhost' || h === '127.0.0.1' || h === '[::1]'
    }

    function sanitizeNodeUrl(rawUrl) {
        if (typeof rawUrl !== 'string') return ''
        const trimmed = rawUrl.trim()
        if (!trimmed || trimmed.length > 512) return ''
        try {
            const parsed = new URL(trimmed)
            if (parsed.username || parsed.password) return ''
            if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return ''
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

    function sanitizeAvatarUrl(rawUrl) {
        if (typeof rawUrl !== 'string') return ''
        const trimmed = rawUrl.trim()
        if (!trimmed || trimmed.length > 262144) return ''
        if (RASTER_DATA_URL_RE.test(trimmed)) {
            return trimmed
        }
        return sanitizeHttpUrl(trimmed, 1024)
    }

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

    function sanitizeFileName(name, fallback = 'arquivo') {
        const base = String(name || '').split(/[/\\]/).pop() || ''
        const cleaned = cleanText(base, 120)
            .replace(/[:*?"<>|]/g, '_')
            .replace(/^\.+/, '')
        return cleaned || fallback
    }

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
                    social: ''
                },
                bio: ''
            },
            settings: {
                announcePresence: true,
                hidePresence: false
            },
            contacts: [],
            plugins: [],
            hostAuthorizations: []
        }
    }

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
            out.push({
                origin,
                scopes,
                plugins,
                updatedAt: isSafeString(item.updatedAt, 64) ? item.updatedAt : new Date().toISOString()
            })
            if (out.length >= 100) break
        }
        return out
    }

    function normalizeIdentity(rawId) {
        if (!rawId || typeof rawId !== 'object' || Array.isArray(rawId)) return null
        const id = typeof rawId.id === 'string' ? rawId.id.trim().toLowerCase() : ''
        const block = Number(rawId.block)
        const x = typeof rawId.x === 'string' ? rawId.x.trim() : ''
        const y = typeof rawId.y === 'string' ? rawId.y.trim() : ''
        if (!HEX_ID_RE.test(id)) return null
        if (!Number.isInteger(block) || block < 0) return null
        if (!B64U_COORD_RE.test(x) || !B64U_COORD_RE.test(y)) return null
        return { id, block, x, y }
    }

    function normalizeEncryptedKey(rawKey) {
        if (!rawKey || typeof rawKey !== 'object' || Array.isArray(rawKey)) return null
        const iterations = Number(rawKey.iterations)
        if (rawKey.kdf !== 'PBKDF2' || rawKey.hash !== 'SHA-256') return null
        if (!Number.isInteger(iterations) || iterations < 1000 || iterations > 5000000) return null
        if (!B64U_TOKEN_RE.test(String(rawKey.salt || '')) ||
            !B64U_TOKEN_RE.test(String(rawKey.iv || '')) ||
            !B64U_TOKEN_RE.test(String(rawKey.ciphertext || ''))) {
            return null
        }
        return {
            kdf: 'PBKDF2',
            hash: 'SHA-256',
            iterations,
            salt: String(rawKey.salt),
            iv: String(rawKey.iv),
            ciphertext: String(rawKey.ciphertext)
        }
    }

    function normalizeContacts(rawContacts) {
        if (!Array.isArray(rawContacts)) return []
        const seen = new Set()
        const out = []
        for (const item of rawContacts) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) continue
            const id = typeof item.id === 'string' ? item.id.trim().toLowerCase() : ''
            if (!HEX_ID_RE.test(id) || seen.has(id)) continue
            seen.add(id)
            const x = B64U_COORD_RE.test(String(item.x || '')) ? String(item.x) : ''
            const y = B64U_COORD_RE.test(String(item.y || '')) ? String(item.y) : ''
            const status = item.status === 'blocked' ? 'blocked' : 'accepted'
            out.push({
                id,
                x,
                y,
                nickname: cleanText(item.nickname || '', 80),
                avatar: sanitizeAvatarUrl(item.avatar || ''),
                status,
                addedAt: isSafeString(item.addedAt, 64) ? item.addedAt : new Date().toISOString()
            })
            if (out.length >= 250) break
        }
        return out
    }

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
                    social: sanitizeHttpUrl(rawLinks.social || '', 256)
                },
                bio: cleanText(rawProfile.bio || '', 300)
            },
            settings: {
                announcePresence,
                hidePresence
            },
            contacts: normalizeContacts(raw.contacts),
            plugins: normalizePlugins(raw.plugins),
            hostAuthorizations: normalizeHostAuthorizations(raw.hostAuthorizations)
        }
    }

    function getHostAuthorization(wallet, rawOrigin) {
        const origin = sanitizeNodeUrl(rawOrigin || '')
        if (!origin) return null
        const normalized = normalizeWallet(wallet)
        return normalized.hostAuthorizations.find(item => item.origin === origin) || null
    }

    function saveHostAuthorization(wallet, rawOrigin, scopes, pluginKeys) {
        const origin = sanitizeNodeUrl(rawOrigin || '')
        if (!origin) throw new Error('Origem do anfitrião inválida.')
        const normalized = normalizeWallet(wallet)
        const authorization = {
            origin,
            scopes: Array.isArray(scopes)
                ? Array.from(new Set(scopes.filter(scope => ALLOWED_SCOPES.has(scope))))
                : [],
            plugins: Array.isArray(pluginKeys)
                ? Array.from(new Set(pluginKeys.filter(key => typeof key === 'string' && /^[A-Za-z0-9._:@/-]{1,160}$/.test(key))))
                : [],
            updatedAt: new Date().toISOString()
        }
        const hostAuthorizations = normalized.hostAuthorizations.filter(item => item.origin !== origin)
        hostAuthorizations.push(authorization)
        return saveWallet({ ...normalized, hostAuthorizations })
    }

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

    function saveWallet(wallet) {
        const normalized = normalizeWallet(wallet)
        const store = getLocalStorageApi()
        if (store) {
            store.setItem(WALLET_KEY, JSON.stringify(normalized))
        }
        return normalized
    }

    async function resolveNodeUrl(preferredUrl = '') {
        const wallet = loadWallet()
        const candidates = []
        const addCandidate = (raw) => {
            const clean = sanitizeNodeUrl(raw)
            if (clean && !candidates.includes(clean)) {
                candidates.push(clean)
            }
        }

        if (preferredUrl) addCandidate(preferredUrl)
        for (const n of wallet.nodes) addCandidate(n)
        if (typeof window !== 'undefined' && window.location && !window.location.hostname.endsWith('github.io')) {
            addCandidate(window.location.origin)
        }
        addCandidate(DEFAULT_BACKBONE_URL)

        for (const base of candidates) {
            try {
                const res = await fetch(`${base}/health`)
                if (res.ok) {
                    const data = await res.json()
                    if (data && data.ready) {
                        return base
                    }
                }
            } catch (_) {}
        }
        if (candidates.length > 0) {
            return candidates[0]
        }
        throw new Error('Nenhum servidor AuthChainJS disponível no momento.')
    }

    function filterProfileByScopes(wallet, scopes = []) {
        const allowAll = !Array.isArray(scopes)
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
                social: sanitizeHttpUrl(links.social || '', 256)
            }
        }
        if (has('bio') || allowAll) out.bio = cleanText(p.bio || '', 300)

        const enabledPlugins = has('plugins')
            ? (wallet.plugins || []).filter(pl => pl && pl.enabled !== false)
            : []

        return { filteredProfile: out, plugins: enabledPlugins }
    }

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
            profile: filteredProfile
        }
        if (Array.isArray(scopes) && scopes.includes('plugins')) {
            pkg.plugins = plugins
        }
        const profileText = JSON.stringify(pkg)
        const profileSignature = await root.AuthChainClient.signPayload(signingKey, profileText)
        return {
            profileText,
            profileSignature,
            filteredProfile,
            plugins: Array.isArray(scopes) && scopes.includes('plugins') ? plugins : []
        }
    }

    function resizeImageToDataUrl(file, maxSize = 128) {
        return new Promise((resolve, reject) => {
            if (!file || typeof file.type !== 'string' || !file.type.startsWith('image/') || file.type === 'image/svg+xml') {
                reject(new Error('Formato de imagem não suportado.'))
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
                img.onerror = () => reject(new Error('Arquivo de imagem inválido'))
                img.src = reader.result
            }
            reader.onerror = () => reject(new Error('Erro ao ler imagem'))
            reader.readAsDataURL(file)
        })
    }

    // IndexedDB helpers for offline Outbox Queue & Chat Messages
    function openDb() {
        return new Promise((resolve, reject) => {
            const idb = getIndexedDbApi()
            if (!idb) {
                reject(new Error('IndexedDB indisponível'))
                return
            }
            const req = idb.open(DB_NAME, DB_VERSION)
            req.onupgradeneeded = (ev) => {
                const db = ev.target.result
                if (!db.objectStoreNames.contains('outbox')) {
                    const outbox = db.createObjectStore('outbox', { keyPath: 'msgId' })
                    outbox.createIndex('toId', 'toId', { unique: false })
                }
                if (!db.objectStoreNames.contains('messages')) {
                    const msgs = db.createObjectStore('messages', { keyPath: 'msgId' })
                    msgs.createIndex('peerId', 'peerId', { unique: false })
                }
                if (!db.objectStoreNames.contains('session')) {
                    db.createObjectStore('session', { keyPath: 'id' })
                }
            }
            req.onsuccess = () => resolve(req.result)
            req.onerror = () => reject(req.error)
        })
    }

    async function dbPut(storeName, value) {
        const db = await openDb()
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readwrite')
            tx.objectStore(storeName).put(value)
            tx.oncomplete = () => resolve(value)
            tx.onerror = () => reject(tx.error)
        })
    }

    async function dbDelete(storeName, key) {
        const db = await openDb()
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readwrite')
            tx.objectStore(storeName).delete(key)
            tx.oncomplete = () => resolve()
            tx.onerror = () => reject(tx.error)
        })
    }

    async function dbGetAll(storeName) {
        const db = await openDb()
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readonly')
            const req = tx.objectStore(storeName).getAll()
            req.onsuccess = () => resolve(req.result || [])
            req.onerror = () => reject(req.error)
        })
    }

    async function dbGet(storeName, key) {
        const db = await openDb()
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readonly')
            const req = tx.objectStore(storeName).get(key)
            req.onsuccess = () => resolve(req.result || null)
            req.onerror = () => reject(req.error)
        })
    }

    async function saveSessionKeys(identityId, keyBundle) {
        if (!isValidHexId(identityId) || !keyBundle || !keyBundle.privateKeyJwk) {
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
        await dbPut('session', {
            id: SESSION_KEY_ID,
            identityId: identityId.trim().toLowerCase(),
            wrappingKey,
            iv,
            ciphertext,
            expiresAt: Date.now() + SESSION_TTL_MS
        })
        return true
    }

    async function loadSessionKeys(expectedIdentityId) {
        if (!isValidHexId(expectedIdentityId)) return null
        if (!getIndexedDbApi() || typeof globalThis.crypto === 'undefined' || !globalThis.crypto.subtle) {
            return null
        }
        try {
            const rec = await dbGet('session', SESSION_KEY_ID)
            if (!rec || rec.identityId !== expectedIdentityId.trim().toLowerCase()) {
                return null
            }
            if (!rec.expiresAt || Date.now() > rec.expiresAt || !rec.wrappingKey || !rec.iv || !rec.ciphertext) {
                await dbDelete('session', SESSION_KEY_ID).catch(() => {})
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
            await dbDelete('session', SESSION_KEY_ID).catch(() => {})
            return null
        }
    }

    async function clearSessionKeys() {
        if (!getIndexedDbApi()) return
        await dbDelete('session', SESSION_KEY_ID).catch(() => {})
    }

    const exported = {
        DEFAULT_BACKBONE_URL,
        loadWallet,
        saveWallet,
        createEmptyWallet,
        normalizeWallet,
        getHostAuthorization,
        saveHostAuthorization,
        resolveNodeUrl,
        filterProfileByScopes,
        buildSignedProfilePackage,
        resizeImageToDataUrl,
        isValidHexId,
        sanitizeNodeUrl,
        sanitizeHttpUrl,
        sanitizeAvatarUrl,
        sanitizeMediaDataUrl,
        sanitizeFileName,
        cleanText,
        saveSessionKeys,
        loadSessionKeys,
        clearSessionKeys,
        setStorageBackend,
        getStorageBackend,
        outbox: {
            add: (item) => dbPut('outbox', item),
            remove: (msgId) => dbDelete('outbox', msgId),
            list: () => dbGetAll('outbox')
        },
        messages: {
            save: (msg) => dbPut('messages', msg),
            listAll: () => dbGetAll('messages'),
            remove: (msgId) => dbDelete('messages', msgId),
            clearPeer: async (peerId) => {
                const all = await dbGetAll('messages')
                for (const m of all) {
                    if (m.peerId === peerId) await dbDelete('messages', m.msgId)
                }
            }
        }
    }

    root.WalletStore = exported
    if (typeof module === 'object' && module.exports) {
        module.exports = exported
    }
}(typeof window !== 'undefined' ? window : globalThis))
