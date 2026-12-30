/**
 * @file js/auth.mjs
 * @description AuthChainJS wallet authorization popup for identity creation, scoped login, signed actions, and plugin authorization.
 * @license The MIT License (MIT) - [https://github.com/authchainjs/authchainjs.github.io/blob/master/LICENSE]
 * @copyright Copyright (c) 2026 Lauro Moraes - [https://github.com/subversivo58]
 */
import { AuthChainClient, setTurnCredentialStore } from '../sdk/authchain.mjs'
import { WalletStore } from '../wallet-store.mjs'

setTurnCredentialStore(WalletStore)

/**
 * @fileoverview AuthChainJS wallet authorization popup for identity creation,
 * scoped login, signed actions, and plugin authorization.
 * @module AuthorizationPopup
 */
const SCOPE_LABELS = {
    nickname: 'Nickname',
    avatar: 'Avatar Image',
    bio: 'Bio',
    publicEmail: 'Public Email',
    links: 'Social Links & Website',
    plugins: 'Share Selected Plugins'
};

const PLUGGEDING_SDK_URL = 'https://pluggeding.github.io/assets/js/sdk/pluggeding-sdk.mjs';
let installedPlugins = [];
let selectedPluginPayload = [];

/**
 * Parse and validate the requesting website origin. Only HTTP(S) origins without credentials are accepted.
 */
function parseStrictTargetOrigin(rawOrigin) {
    if (typeof rawOrigin !== 'string') return null;
    const trimmed = rawOrigin.trim();
    if (!trimmed || trimmed === '*' || trimmed === 'null' || trimmed.length > 512) return null;
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
        if (parsed.username || parsed.password) return null;
        if (!parsed.origin || parsed.origin === 'null') return null;
        return parsed.origin;
    } catch (_) {
        return null;
    }
}

const params = new URLSearchParams(window.location.search);
const rawMode = params.get('mode') || 'login';
const mode = (rawMode === 'login' || rawMode === 'plugins' || rawMode === 'sign' || rawMode === 'plugin' || rawMode === 'preference' || rawMode === 'check') ? rawMode : 'login';
const action = params.get('action') || '';
const requestedChatInvitePermission = params.get('enabled') === '1';
const validatedTargetOrigin = parseStrictTargetOrigin(params.get('origin') || '');
const safeNodeParam = WalletStore.sanitizeNodeUrl(params.get('node') || '');
const requestedScopes = Array.from(new Set(
    (params.get('scopes') || 'nickname,avatar,publicEmail,links,plugins')
        .split(',')
        .map(s => s.trim())
        .filter(s => Object.prototype.hasOwnProperty.call(SCOPE_LABELS, s))
));
const excludedPluginKeys = Array.from(new Set((params.get('excluded') || '').split(',').filter(key => /^[A-Za-z0-9._:@/-]{1,160}$/.test(key))));
const reasonParam = WalletStore.cleanText(params.get('reason') || 'Sign Cryptographic Action', 200);

document.getElementById('originBadge').textContent = validatedTargetOrigin || 'Invalid origin';
const noticeEl = document.getElementById('popupNotice');
/**
 * Display a status or error message in the authorization popup.
 */
function showMsg(msg, kind = 'info') {
    noticeEl.textContent = msg;
    noticeEl.className = `notice ${kind === 'ok' ? 'ok' : (kind === 'error' ? 'error' : '')}`;
    noticeEl.classList.remove('hidden');
}

let pendingSignPayload = null;
let pendingPluginObj = null;
let activeSigningBundle = null;
let selectedScopes = [...requestedScopes];
let previousHostAuthorization = null;
let selectedPluginKeys = [];
let resolvedAuthorizationNode = '';

/**
 * Require a current authorization for operations using an existing host session.
 */
function requireActiveHostAuthorization() {
    const record = WalletStore.getHostAuthorizationRecord(
        WalletStore.loadWallet(),
        validatedTargetOrigin
    );
    if (!record || record.status !== 'active') {
        const error = new Error(record && record.status === 'revoked'
            ? 'This host authorization has been revoked. Sign in again to request new permissions.'
            : 'This host has not been authorized by this wallet.');
        error.code = record && record.status === 'revoked'
            ? 'HOST_REVOKED'
            : 'HOST_NOT_AUTHORIZED';
        throw error;
    }
    return record;
}

/**
 * Send a structured authorization error to the requesting SDK.
 */
function replyAuthorizationError(error) {
    const code = error && error.code ? error.code : 'AUTHORIZATION_ERROR';
    const message = error && error.message ? error.message : 'The host authorization could not be verified.';
    replyToOpener({ type: 'AUTHCHAIN_ERROR', code, error: message });
    showMsg(message, 'error');
}

/**
 * Return whether this request has a valid same-origin parent frame or popup opener.
 */
function hasTrustedOpener() {
    if (!validatedTargetOrigin) return false;
    if (action === 'chat-popout') {
        if (!window.opener || window.opener === window) return false;
        try {
            const referrer = new URL(document.referrer);
            if (referrer.origin === validatedTargetOrigin) return true;

            if (referrer.origin !== window.location.origin) return false;
            const openerUrl = new URL(window.opener.location.href);
            if (openerUrl.origin !== window.location.origin) return false;
            if (openerUrl.pathname !== new URL('./chat.html', window.location.href).pathname) return false;
            if (openerUrl.searchParams.get('embed') !== '1') return false;
            return parseStrictTargetOrigin(openerUrl.searchParams.get('hostOrigin') || '') === validatedTargetOrigin;
        } catch (_) {
            return false;
        }
    }
    return Boolean(window.opener && window.opener !== window);
}

/**
 * Send a response to the requesting SDK window using the validated host origin.
 */
function replyToOpener(payload) {
    if (!hasTrustedOpener()) return false;
    window.opener.postMessage(payload, validatedTargetOrigin);
    return true;
}

/**
 * Disable privileged actions and display an error when the popup cannot verify its opener.
 */
function failClosedIfUntrustedOrigin() {
    if (hasTrustedOpener()) return false;
    showMsg('The requesting window origin is missing or invalid. Close this window and try again from the originating website.', 'error');
    ['btnOnboardCreate', 'btnApproveLogin', 'btnApproveSign', 'btnApprovePlugin', 'btnApprovePreference'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.disabled = true;
    });
    return true;
}

/**
 * Load the locally installed plugin catalog from the Pluggeding SDK and cache the result.
 */
async function loadInstalledPlugins() {
    if (installedPlugins.length) return installedPlugins;
    const module = await import(PLUGGEDING_SDK_URL);
    if (typeof module.getInstalledPlugins !== 'function') {
        throw new Error('Could not load installed plugins.');
    }
    installedPlugins = await module.getInstalledPlugins();
    return installedPlugins;
}

/**
 * Resolve a plugin icon relative to the source declared by its manifest.
 * Icons must remain inside the plugin source directory and use HTTPS.
 */
function resolvePluginIconUrl(manifest) {
    const source = manifest && manifest.source;
    if (!source || typeof source !== 'object') return '';

    const protocol = String(source.protocol || '').trim().toLowerCase().replace(/:$/, '');
    const host = String(source.host || '').trim();
    const sourcePath = String(source.path || '').trim();
    const iconPath = String(manifest.icon || '').trim();

    if (
        protocol !== 'https' ||
        !host ||
        !sourcePath.startsWith('/') ||
        sourcePath.startsWith('//') ||
        sourcePath.includes('\\') ||
        /[?#]/.test(sourcePath) ||
        !iconPath ||
        iconPath.startsWith('/') ||
        iconPath.startsWith('\\') ||
        /^[a-z][a-z0-9+.-]*:/i.test(iconPath) ||
        /[?#]/.test(iconPath) ||
        iconPath.includes('\\')
    ) {
        return '';
    }

    try {
        const hostUrl = new URL('https://' + host + '/');
        if (
            hostUrl.protocol !== 'https:' ||
            hostUrl.username ||
            hostUrl.password ||
            hostUrl.pathname !== '/' ||
            hostUrl.search ||
            hostUrl.hash
        ) {
            return '';
        }

        const baseUrl = new URL(sourcePath.endsWith('/') ? sourcePath : sourcePath + '/', hostUrl.origin);
        if (baseUrl.origin !== hostUrl.origin || !baseUrl.pathname.startsWith('/')) return '';

        const resolvedUrl = new URL(iconPath, baseUrl);
        if (
            resolvedUrl.protocol !== 'https:' ||
            resolvedUrl.origin !== baseUrl.origin ||
            !resolvedUrl.pathname.startsWith(baseUrl.pathname)
        ) {
            return '';
        }

        return WalletStore.sanitizeHttpUrl(resolvedUrl.href, 1024);
    } catch (_) {
        return '';
    }
}

/**
 * Render the installed plugin choices, reflecting existing grants and incremental authorization exclusions.
 */
function renderInstalledPlugins(savedKeys = []) {
    const listEl = document.getElementById('pluginsChecklist');
    listEl.textContent = '';
    const availablePlugins = mode === 'plugins'
        ? installedPlugins.filter(item => !savedKeys.includes(item.key) || excludedPluginKeys.includes(item.key))
        : installedPlugins;
    if (!availablePlugins.length) {
        const empty = document.createElement('p');
        empty.className = 'meta-line';
        empty.textContent = mode === 'plugins'
            ? 'All installed plugins are already authorized for this website.'
            : 'No plugins are installed in this wallet.';
        listEl.appendChild(empty);
        return;
    }

    availablePlugins.forEach(item => {
        const manifest = item.manifest || {};
        const label = document.createElement('label');
        label.className = 'plugin-choice-card';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.value = item.key;
        checkbox.checked = mode === 'plugins' ? false : savedKeys.includes(item.key);
        checkbox.className = 'shared-plugin-checkbox';
        checkbox.addEventListener('change', () => {
            label.classList.toggle('is-selected', checkbox.checked);
        });
        label.classList.toggle('is-selected', checkbox.checked);

        const content = document.createElement('span');
        content.className = 'plugin-choice-content';

        const iconUrl = resolvePluginIconUrl(manifest);
        if (iconUrl) {
            const icon = document.createElement('img');
            icon.src = iconUrl;
            icon.alt = '';
            icon.width = 48;
            icon.height = 48;
            icon.loading = 'lazy';
            icon.referrerPolicy = 'no-referrer';
            icon.className = 'plugin-choice-icon';
            content.appendChild(icon);
        }

        const details = document.createElement('span');
        details.className = 'plugin-choice-details';
        const name = document.createElement('strong');
        name.textContent = WalletStore.cleanText(String(manifest.name || item.key), 100);
        const description = document.createElement('small');
        description.className = 'meta-line';
        description.textContent = WalletStore.cleanText(String(manifest.description || ''), 180);
        details.appendChild(name);
        if (description.textContent) details.appendChild(description);
        content.appendChild(details);
        label.appendChild(content);
        label.appendChild(checkbox);
        listEl.appendChild(label);
    });
}

/**
 * Enable or disable plugin checkboxes according to the selected plugins scope and current authorization mode.
 */
function updatePluginSelectionState() {
    const scopeCheckbox = document.querySelector('#scopesChecklist input[value="plugins"]');
    const enabled = mode === 'plugins' || Boolean(scopeCheckbox && scopeCheckbox.checked);
    document.getElementById('pluginsChecklist').classList.toggle('is-disabled', !enabled);
    document.querySelectorAll('.shared-plugin-checkbox').forEach(checkbox => {
        checkbox.disabled = !enabled;
    });
}

/**
 * Initialize and display the popup view required by the requested login, signing, plugin-linking, or plugin-management mode.
 */
async function showModeView() {
    const w = WalletStore.loadWallet();
    const hasWallet = Boolean(w.identity && w.identity.id && w.encryptedPrivateKey);

    document.getElementById('viewOnboard').classList.add('hidden');
    document.getElementById('viewLogin').classList.add('hidden');
    document.getElementById('viewSign').classList.add('hidden');
    document.getElementById('viewPlugin').classList.add('hidden');
    document.getElementById('viewPreference').classList.add('hidden');

    if (!validatedTargetOrigin) {
        return;
    }

    if (!hasWallet) {
        const fallbackNode = safeNodeParam || WalletStore.DEFAULT_BACKBONE_URL;
        document.getElementById('obNode').value = fallbackNode;
        document.getElementById('viewOnboard').classList.remove('hidden');
        return;
    }

    if (mode === 'login' || mode === 'plugins') {
        if (mode === 'plugins') {
            try {
                requireActiveHostAuthorization();
            } catch (error) {
                replyAuthorizationError(error);
                return;
            }
        }
        document.getElementById('loginTargetSite').textContent = validatedTargetOrigin;
        document.getElementById('loginNickView').textContent = w.profile.nickname || w.identity.id.slice(0, 10);
        document.getElementById('loginBlockMeta').textContent = `Block #${w.identity.block}`;
        const listEl = document.getElementById('scopesChecklist');
        listEl.textContent = '';
        const storedAuthorization = WalletStore.getHostAuthorizationRecord(w, validatedTargetOrigin);
        previousHostAuthorization = storedAuthorization && storedAuthorization.status === 'active'
            ? storedAuthorization
            : null;
        const previousAuthorization = previousHostAuthorization;
        listEl.parentElement.classList.toggle('hidden', mode === 'plugins');
        const scopesToRender = requestedScopes.length ? requestedScopes : ['nickname'];
        scopesToRender.forEach(sc => {
            const label = document.createElement('label');
            label.className = 'scope-item';
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.value = sc;
            cb.checked = previousAuthorization
                ? previousAuthorization.scopes.includes(sc)
                : true;
            cb.className = 'scope-checkbox';
            const span = document.createElement('span');
            span.textContent = SCOPE_LABELS[sc] || sc;
            label.appendChild(cb);
            label.appendChild(span);
            listEl.appendChild(label);
        });
        const pluginShareField = document.getElementById('pluginShareField');
        pluginShareField.classList.toggle('hidden', !requestedScopes.includes('plugins'));
        if (requestedScopes.includes('plugins')) {
            try {
                await loadInstalledPlugins();
                renderInstalledPlugins(previousAuthorization ? previousAuthorization.plugins : []);
            } catch (error) {
                document.getElementById('pluginsChecklist').textContent = '';
                const message = document.createElement('p');
                message.className = 'meta-line';
                message.textContent = 'Could not load installed plugins. Refresh the page and try again.';
                document.getElementById('pluginsChecklist').appendChild(message);
                showMsg(error.message || 'Failed to retrieve installed plugins.', 'error');
            }
        }
        updatePluginSelectionState();
        document.querySelectorAll('#scopesChecklist input[type="checkbox"]').forEach(checkbox => {
            checkbox.addEventListener('change', updatePluginSelectionState);
        });
        const cached = typeof WalletStore.loadSessionKeys === 'function'
            ? await WalletStore.loadSessionKeys(w.identity.id).catch(() => null)
            : null;
        if (cached && cached.signingKey) {
            activeSigningBundle = cached;
        }
        const loginPassField = document.getElementById('loginPassField');
        const loginHint = document.getElementById('loginUnlockedHint');
        if (loginPassField && loginHint) {
            loginPassField.classList.toggle('hidden', Boolean(activeSigningBundle));
            loginHint.classList.toggle('hidden', !activeSigningBundle);
        }
        document.getElementById('viewLogin').classList.remove('hidden');
    } else if (mode === 'sign') {
        const cached = typeof WalletStore.loadSessionKeys === 'function'
            ? await WalletStore.loadSessionKeys(w.identity.id).catch(() => null)
            : null;
        if (cached && cached.signingKey) {
            activeSigningBundle = cached;
        }
        const signPassField = document.getElementById('signPassField');
        const signHint = document.getElementById('signUnlockedHint');
        if (signPassField && signHint) {
            signPassField.classList.toggle('hidden', Boolean(activeSigningBundle));
            signHint.classList.toggle('hidden', !activeSigningBundle);
        }
        document.getElementById('signReasonText').textContent = `${validatedTargetOrigin} — ${reasonParam}`;
        document.getElementById('signPayloadPreview').textContent = pendingSignPayload
            ? (typeof pendingSignPayload === 'string' ? pendingSignPayload : JSON.stringify(pendingSignPayload, null, 2))
            : 'Waiting for website data...';
        document.getElementById('viewSign').classList.remove('hidden');
    } else if (mode === 'plugin') {
        document.getElementById('pluginPreviewBox').textContent = pendingPluginObj
            ? JSON.stringify(pendingPluginObj, null, 2)
            : 'Waiting for plugin manifest...';
        document.getElementById('viewPlugin').classList.remove('hidden');
    } else if (mode === 'preference') {
        try {
            requireActiveHostAuthorization();
        } catch (error) {
            replyAuthorizationError(error);
            return;
        }
        document.getElementById('chatInvitePreferenceText').textContent = requestedChatInvitePermission
            ? 'Allow this website to add a chat invitation link using your AuthChainJS identity?'
            : 'Do not allow this website to add a chat invitation link using your AuthChainJS identity?';
        document.getElementById('viewPreference').classList.remove('hidden');
    }
}

let pendingObAvatar = '';
const obAvatarFileInput = document.getElementById('obAvatarFileInput');
document.getElementById('btnPickObAvatar').addEventListener('click', () => obAvatarFileInput.click());
document.getElementById('obNickname').addEventListener('input', (e) => {
    const clean = WalletStore.cleanText(e.target.value, 80);
    document.getElementById('obBannerTitle').textContent = clean || 'New Identity';
});
obAvatarFileInput.addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
        const resized = await WalletStore.resizeImageToDataUrl(file, 128);
        const safe = WalletStore.sanitizeAvatarUrl(resized);
        if (!safe) throw new Error('Invalid avatar image.');
        pendingObAvatar = safe;
        const box = document.getElementById('obAvatarBox');
        box.textContent = '';
        const img = document.createElement('img');
        img.src = safe;
        img.alt = 'Avatar';
        img.referrerPolicy = 'no-referrer';
        box.appendChild(img);
    } catch (err) {
        showMsg(err.message || 'Failed to load avatar', 'error');
    } finally {
        e.target.value = '';
    }
});

// First-time wallet creation right inside popup
document.getElementById('btnOnboardCreate').addEventListener('click', async () => {
    if (!hasTrustedOpener()) return;
    const btn = document.getElementById('btnOnboardCreate');
    const nickname = WalletStore.cleanText(document.getElementById('obNickname').value, 80);
    const passEl = document.getElementById('obPassphrase');
    const passphrase = passEl.value;
    const rawNodeUrl = document.getElementById('obNode').value.trim();
    const nodeUrl = WalletStore.sanitizeNodeUrl(rawNodeUrl);

    if (rawNodeUrl && !nodeUrl) {
        return showMsg('Invalid node URL. Enter a valid HTTP(S) address.', 'error');
    }
    if (!WalletStore.isValidPassphrase(passphrase)) {
        return showMsg('Use between 6 and 256 characters.', 'error');
    }
    btn.disabled = true;
    try {
        const w = WalletStore.loadWallet();
        if (nodeUrl && !w.nodes.includes(nodeUrl)) w.nodes.unshift(nodeUrl);
        WalletStore.saveWallet(w);
        showMsg('Creating local identity...', 'info');
        const gen = await AuthChainClient.generateKeyPair({ passphrase });
        const registration = await WalletStore.connectWithFallback(async (candidateUrl) => {
            const client = new AuthChainClient({ serverUrl: candidateUrl });
            return client.registerPublicKey({
                x: gen.x,
                y: gen.y,
                privateKey: gen.keyPair.privateKey,
                onChallenge: () => showMsg('Registering public key on the network...', 'info')
            });
        }, { preferredUrl: nodeUrl });
        const reg = registration.result;
        const canonicalId = `${reg.x}.${reg.y}`;
        w.identity = { id: canonicalId, block: reg.block, x: reg.x, y: reg.y };
        w.encryptedPrivateKey = gen.encryptedPrivateKey;
        if (nickname) w.profile.nickname = nickname;
        if (pendingObAvatar) w.profile.avatar = pendingObAvatar;
        WalletStore.saveWallet(w);
        passEl.value = '';
        pendingObAvatar = '';

        activeSigningBundle = {
            signingKey: gen.keyPair.privateKey,
            privateKeyJwk: gen.privateKeyJwk,
            x: gen.x,
            y: gen.y
        };
        if (typeof WalletStore.saveSessionKeys === 'function') {
            await WalletStore.saveSessionKeys(canonicalId, activeSigningBundle).catch(() => {});
        }
        showMsg(`Identity created in Block #${reg.block}! Review the data and plugins you want to share.`, 'ok');
        await showModeView();
    } catch (err) {
        showMsg(err.message || 'Wallet creation failed', 'error');
    } finally {
        btn.disabled = false;
    }
});

document.getElementById('obImportFile').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
        const parsed = JSON.parse(await file.text());
        const normalized = WalletStore.normalizeWallet(parsed);
        if (!normalized.identity || !normalized.encryptedPrivateKey) {
            throw new Error('Invalid or incompatible JSON backup.');
        }
        WalletStore.saveWallet(normalized);
        showMsg('Wallet imported! Enter your passphrase to continue.', 'ok');
        showModeView();
    } catch (err) {
        showMsg(err.message, 'error');
    } finally {
        e.target.value = '';
    }
});

/**
 * Unlock the wallet if needed, persist the selected grants, and send the identity and node details to the host for challenge verification.
 */
async function startLoginHandshake(passOverride) {
    if (!hasTrustedOpener()) {
        throw new Error('Invalid requesting window.');
    }
    const w = WalletStore.loadWallet();
    const passEl = document.getElementById('loginPassphrase');
    const pass = passOverride !== undefined ? passOverride : passEl.value;
    if (!activeSigningBundle) {
        const bundle = await AuthChainClient.unlockKeyBundle(w.encryptedPrivateKey, pass);
        activeSigningBundle = bundle;
        if (typeof WalletStore.saveSessionKeys === 'function') {
            await WalletStore.saveSessionKeys(w.identity.id, bundle).catch(() => {});
        }
    }
    passEl.value = '';
    const checked = Array.from(document.querySelectorAll('#scopesChecklist input[type="checkbox"]:checked'))
        .map(c => c.value)
        .filter(sc => Object.prototype.hasOwnProperty.call(SCOPE_LABELS, sc));
    const selectedNewKeys = mode === 'plugins'
        ? Array.from(document.querySelectorAll('.shared-plugin-checkbox:checked')).map(checkbox => checkbox.value)
        : [];
    if (mode === 'plugins') {
        selectedScopes = Array.from(new Set([...(previousHostAuthorization?.scopes || []), 'plugins']));
    } else {
        selectedScopes = checked;
    }
    const selectedKeys = mode === 'plugins'
        ? Array.from(new Set([...(previousHostAuthorization?.plugins || []), ...selectedNewKeys]))
        : (selectedScopes.includes('plugins')
            ? Array.from(document.querySelectorAll('.shared-plugin-checkbox:checked')).map(checkbox => checkbox.value)
            : []);
    selectedPluginKeys = selectedKeys;
    selectedPluginPayload = installedPlugins
        .filter(item => selectedKeys.includes(item.key))
        .map(item => ({
            key: item.key,
            manifest: item.manifest,
            granted: Array.isArray(item.granted) ? item.granted : []
        }));
    resolvedAuthorizationNode = await WalletStore.resolveNodeUrl(safeNodeParam);
    replyToOpener({
        type: 'AUTHCHAIN_IDENTITY_READY',
        id: w.identity.id,
        x: w.identity.x,
        y: w.identity.y,
        nodeUrl: resolvedAuthorizationNode
    });
}

document.getElementById('btnApproveLogin').addEventListener('click', async () => {
    const btn = document.getElementById('btnApproveLogin');
    btn.disabled = true;
    try {
        await startLoginHandshake();
    } catch (_) {
        btn.disabled = false;
        showMsg('Incorrect passphrase or failed to unlock key.', 'error');
    }
});

document.getElementById('btnCancelLogin').addEventListener('click', () => replyToOpener({ type: 'AUTHCHAIN_CANCELLED', error: 'Sign-in declined by user' }));
document.getElementById('btnCancelSign').addEventListener('click', () => replyToOpener({ type: 'AUTHCHAIN_CANCELLED', error: 'Signing cancelled' }));
document.getElementById('btnCancelPlugin').addEventListener('click', () => replyToOpener({ type: 'AUTHCHAIN_CANCELLED', error: 'Plugin declined' }));

document.getElementById('btnCancelPreference').addEventListener('click', () => {
    replyToOpener({ type: 'AUTHCHAIN_PREFERENCE_RESULT', enabled: null });
    try { window.close(); } catch (_) {}
});

document.getElementById('btnApprovePreference').addEventListener('click', () => {
    if (!hasTrustedOpener()) return;
    const btn = document.getElementById('btnApprovePreference');
    btn.disabled = true;
    try {
        const w = WalletStore.loadWallet();
        if (!w.identity || !w.identity.id || !w.encryptedPrivateKey) {
            throw new Error('No authenticated wallet is available.');
        }
        requireActiveHostAuthorization();
        w.settings = { ...(w.settings || {}), allowHostChatInvite: requestedChatInvitePermission };
        WalletStore.saveWallet(w);
        replyToOpener({ type: 'AUTHCHAIN_PREFERENCE_RESULT', enabled: requestedChatInvitePermission });
        try { window.close(); } catch (_) {}
    } catch (error) {
        btn.disabled = false;
        if (error && error.code) replyAuthorizationError(error);
        else showMsg(error.message || 'Could not save the wallet preference.', 'error');
    }
});

document.getElementById('btnApproveSign').addEventListener('click', async () => {
    if (!hasTrustedOpener()) return;
    const btn = document.getElementById('btnApproveSign');
    const passEl = document.getElementById('signPassphrase');
    const pass = passEl.value;
    const w = WalletStore.loadWallet();
    btn.disabled = true;
    try {
        const hostAuthorization = requireActiveHostAuthorization();
        const bundle = activeSigningBundle && activeSigningBundle.signingKey
            ? activeSigningBundle
            : await AuthChainClient.unlockKeyBundle(w.encryptedPrivateKey, pass);
        if (typeof WalletStore.saveSessionKeys === 'function') {
            await WalletStore.saveSessionKeys(w.identity.id, bundle).catch(() => {});
        }
        passEl.value = '';
        const payloadText = typeof pendingSignPayload === 'string' ? pendingSignPayload : JSON.stringify(pendingSignPayload);
        const signature = await AuthChainClient.signPayload(bundle.signingKey, payloadText);
        const profPkg = await WalletStore.buildSignedProfilePackage(
            bundle.signingKey,
            w,
            hostAuthorization.scopes,
            validatedTargetOrigin
        );
        replyToOpener({
            type: 'AUTHCHAIN_ACTION_SIGNED',
            result: {
                id: w.identity.id,
                block: w.identity.block,
                publicKey: { kty: 'EC', crv: 'P-256', x: w.identity.x, y: w.identity.y },
                payloadText,
                signature,
                profileText: profPkg.profileText,
                profileSignature: profPkg.profileSignature
            }
        });
    } catch (error) {
        btn.disabled = false;
        if (error && error.code) replyAuthorizationError(error);
        else showMsg('Incorrect passphrase or signing failed.', 'error');
    }
});

document.getElementById('btnApprovePlugin').addEventListener('click', () => {
    if (!hasTrustedOpener()) return;
    try {
        requireActiveHostAuthorization();
    } catch (error) {
        replyAuthorizationError(error);
        return;
    }
    if (!pendingPluginObj || typeof pendingPluginObj !== 'object' || !pendingPluginObj.id) {
        return showMsg('Invalid plugin manifest.', 'error');
    }
    const cleanId = WalletStore.cleanText(String(pendingPluginObj.id), 80);
    const pluginOrigin = WalletStore.sanitizeNodeUrl(String(pendingPluginObj.origin || validatedTargetOrigin));
    const pluginEntryUrl = WalletStore.sanitizeHttpUrl(String(pendingPluginObj.entryUrl || ''), 512);
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(cleanId) || !pluginOrigin) {
        return showMsg('Invalid origin data or plugin ID.', 'error');
    }
    const w = WalletStore.loadWallet();
    const idx = w.plugins.findIndex(p => p.id === cleanId);
    const allowedPluginScopes = Array.isArray(pendingPluginObj.scopes)
        ? pendingPluginObj.scopes.filter(sc => Object.prototype.hasOwnProperty.call(SCOPE_LABELS, sc))
        : ['nickname', 'avatar'];

    const entry = {
        id: cleanId,
        name: WalletStore.cleanText(String(pendingPluginObj.name || cleanId), 80),
        origin: pluginOrigin,
        entryUrl: pluginEntryUrl,
        scopes: allowedPluginScopes.length ? allowedPluginScopes : ['nickname'],
        enabled: true,
        addedAt: new Date().toISOString(),
        data: {}
    };
    if (idx >= 0) w.plugins[idx] = entry;
    else w.plugins.push(entry);
    WalletStore.saveWallet(w);
    replyToOpener({ type: 'AUTHCHAIN_PLUGIN_RESULT', result: { installed: true, plugin: entry } });
});

window.addEventListener('message', async (event) => {
    if (!validatedTargetOrigin || event.source !== window.opener || event.origin !== validatedTargetOrigin) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'AUTHCHAIN_SIGN_CHALLENGE' && activeSigningBundle) {
        if (typeof msg.challenge !== 'string' || !msg.challenge || msg.challenge.length > 1024 ||
                typeof msg.challengeId !== 'string' || !msg.challengeId || msg.challengeId.length > 256) {
            showMsg('Received an invalid authentication challenge from the website.', 'error');
            return;
        }
        try {
            const w = WalletStore.loadWallet();
            const signature = await AuthChainClient.signChallenge(activeSigningBundle.signingKey, msg.challenge);
            const profPkg = await WalletStore.buildSignedProfilePackage(
                activeSigningBundle.signingKey,
                w,
                selectedScopes,
                validatedTargetOrigin,
                selectedPluginPayload
            );
            if (!resolvedAuthorizationNode) {
                throw new Error('The authorization node was not resolved.');
            }
            WalletStore.saveHostAuthorization(
                w,
                validatedTargetOrigin,
                resolvedAuthorizationNode,
                selectedScopes,
                selectedPluginKeys
            );
            activeSigningBundle = null;
            replyToOpener({
                type: 'AUTHCHAIN_LOGIN_SIGNED',
                challengeId: msg.challengeId,
                signature,
                profileText: profPkg.profileText,
                profileSignature: profPkg.profileSignature,
                plugins: profPkg.plugins
            });
        } catch (err) {
            showMsg(err.message, 'error');
        }
    } else if (msg.type === 'AUTHCHAIN_SIGN_CONTEXT_REQUEST' && mode === 'sign') {
        try {
            const w = WalletStore.loadWallet();
            if (!w.identity || !w.identity.id || !w.identity.x || !w.identity.y) {
                throw new Error('No active wallet identity is available.');
            }
            const hostAuthorization = requireActiveHostAuthorization();
            const nodeUrl = await WalletStore.resolveNodeUrl(safeNodeParam);
            const allowedScopes = Array.isArray(hostAuthorization.scopes)
                ? hostAuthorization.scopes
                : [];
            const sharedProfile = {};
            ['nickname', 'avatar', 'publicEmail', 'links'].forEach(scope => {
                if (
                    allowedScopes.includes(scope) &&
                    w.profile &&
                    Object.prototype.hasOwnProperty.call(w.profile, scope)
                ) {
                    sharedProfile[scope] = w.profile[scope];
                }
            });
            replyToOpener({
                type: 'AUTHCHAIN_SIGN_CONTEXT',
                id: w.identity.id,
                block: w.identity.block,
                publicKey: { x: w.identity.x, y: w.identity.y },
                nodeUrl,
                profile: sharedProfile,
                allowHostChatInvite: w.settings?.allowHostChatInvite === true
            });
        } catch (err) {
            replyAuthorizationError(err);
        }
    } else if (msg.type === 'AUTHCHAIN_SIGN_REQUEST') {
        try {
            requireActiveHostAuthorization();
        } catch (error) {
            replyAuthorizationError(error);
            return;
        }
        pendingSignPayload = msg.payload;
        if (msg.reason) {
            document.getElementById('signReasonText').textContent = `${validatedTargetOrigin} — ${WalletStore.cleanText(String(msg.reason), 200)}`;
        }
        showModeView();
    } else if (msg.type === 'AUTHCHAIN_PLUGIN_REQUEST') {
        try {
            requireActiveHostAuthorization();
        } catch (error) {
            replyAuthorizationError(error);
            return;
        }
        pendingPluginObj = msg.plugin;
        showModeView();
    } else if (msg.type === 'AUTHCHAIN_ERROR') {
        showMsg(WalletStore.cleanText(String(msg.error || 'AuthChainJS server error'), 240), 'error');
        document.getElementById('btnApproveLogin').disabled = false;
    }
});

if (action === 'chat-popout') {
    if (failClosedIfUntrustedOrigin()) {
        // Keep the authorization page visible when the opener cannot be trusted.
    } else {
        try {
            requireActiveHostAuthorization();
            const destinationParams = new URLSearchParams(window.location.search);
            destinationParams.delete('action');
            window.location.replace(`./chat.html?${destinationParams.toString()}`);
        } catch (error) {
            replyAuthorizationError(error);
        }
    }
} else if (!failClosedIfUntrustedOrigin()) {
    if (mode === 'check') {
        try {
            requireActiveHostAuthorization();
            replyToOpener({ type: 'AUTHCHAIN_AUTHORIZATION_CHECK_RESULT', active: true });
        } catch (error) {
            replyAuthorizationError(error);
            if (error && error.code !== 'AUTHCHAIN_CHECK_UNAVAILABLE') {
                window.setTimeout(() => window.close(), 150);
            }
        }
    } else {
        showModeView();
        replyToOpener({ type: 'AUTHCHAIN_POPUP_READY' });
    }
}
