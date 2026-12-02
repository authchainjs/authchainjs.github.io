import { WalletStore, AuthChainClient } from './wallet-store.js';

const SCOPE_LABELS = {
    nickname: 'Apelido (Nickname)',
    avatar: 'Imagem de Avatar',
    publicEmail: 'E-mail público',
    links: 'Links sociais e site',
    plugins: 'Lista de plugins vinculados (plugins[])'
};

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
const mode = (rawMode === 'login' || rawMode === 'sign' || rawMode === 'plugin') ? rawMode : 'login';
const validatedTargetOrigin = parseStrictTargetOrigin(params.get('origin') || '');
const safeNodeParam = WalletStore.sanitizeNodeUrl(params.get('node') || '');
const requestedScopes = Array.from(new Set(
    (params.get('scopes') || 'nickname,avatar,publicEmail,links')
        .split(',')
        .map(s => s.trim())
        .filter(s => Object.prototype.hasOwnProperty.call(SCOPE_LABELS, s))
));
const reasonParam = WalletStore.cleanText(params.get('reason') || 'Assinar ação criptográfica', 200);

document.getElementById('originBadge').textContent = validatedTargetOrigin || 'Origem inválida';
const noticeEl = document.getElementById('popupNotice');
function showMsg(msg, kind = 'info') {
    noticeEl.textContent = msg;
    noticeEl.className = `notice ${kind === 'ok' ? 'ok' : (kind === 'error' ? 'error' : '')}`;
    noticeEl.classList.remove('hidden');
}

let pendingSignPayload = null;
let pendingPluginObj = null;
let activeSigningBundle = null;
let selectedScopes = [...requestedScopes];

function hasTrustedOpener() {
    return Boolean(validatedTargetOrigin && window.opener && window.opener !== window);
}

function replyToOpener(payload) {
    if (!hasTrustedOpener()) return false;
    window.opener.postMessage(payload, validatedTargetOrigin);
    return true;
}

function failClosedIfUntrustedOrigin() {
    if (hasTrustedOpener()) return false;
    showMsg('Origem da janela solicitante ausente ou inválida. Feche esta janela e tente novamente pelo site de origem.', 'error');
    ['btnOnboardCreate', 'btnApproveLogin', 'btnApproveSign', 'btnApprovePlugin'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.disabled = true;
    });
    return true;
}

async function showModeView() {
    const w = WalletStore.loadWallet();
    const hasWallet = Boolean(w.identity && w.identity.id && w.encryptedPrivateKey);

    document.getElementById('viewOnboard').classList.add('hidden');
    document.getElementById('viewLogin').classList.add('hidden');
    document.getElementById('viewSign').classList.add('hidden');
    document.getElementById('viewPlugin').classList.add('hidden');

    if (!validatedTargetOrigin) {
        return;
    }

    if (!hasWallet) {
        const fallbackNode = safeNodeParam || WalletStore.sanitizeNodeUrl(w.nodes[0] || window.location.origin);
        document.getElementById('obNode').value = fallbackNode;
        document.getElementById('viewOnboard').classList.remove('hidden');
        return;
    }

    if (mode === 'login') {
        document.getElementById('loginTargetSite').textContent = validatedTargetOrigin;
        document.getElementById('loginNickView').textContent = w.profile.nickname || w.identity.id.slice(0, 10);
        document.getElementById('loginBlockMeta').textContent = `Bloco #${w.identity.block}`;
        const listEl = document.getElementById('scopesChecklist');
        listEl.textContent = '';
        const scopesToRender = requestedScopes.length ? requestedScopes : ['nickname'];
        scopesToRender.forEach(sc => {
            const label = document.createElement('label');
            label.className = 'scope-item';
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.value = sc;
            cb.checked = true;
            const span = document.createElement('span');
            span.textContent = SCOPE_LABELS[sc] || sc;
            label.appendChild(cb);
            label.appendChild(span);
            listEl.appendChild(label);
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
            : 'Aguardando dados do site...';
        document.getElementById('viewSign').classList.remove('hidden');
    } else if (mode === 'plugin') {
        document.getElementById('pluginPreviewBox').textContent = pendingPluginObj
            ? JSON.stringify(pendingPluginObj, null, 2)
            : 'Aguardando manifesto do plugin...';
        document.getElementById('viewPlugin').classList.remove('hidden');
    }
}

let pendingObAvatar = '';
const obAvatarFileInput = document.getElementById('obAvatarFileInput');
document.getElementById('btnPickObAvatar').onclick = () => obAvatarFileInput.click();
document.getElementById('obNickname').addEventListener('input', (e) => {
    const clean = WalletStore.cleanText(e.target.value, 80);
    document.getElementById('obBannerTitle').textContent = clean || 'Nova Identidade';
});
obAvatarFileInput.onchange = async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
        const resized = await WalletStore.resizeImageToDataUrl(file, 128);
        const safe = WalletStore.sanitizeAvatarUrl(resized);
        if (!safe) throw new Error('Imagem de avatar inválida.');
        pendingObAvatar = safe;
        const box = document.getElementById('obAvatarBox');
        box.textContent = '';
        const img = document.createElement('img');
        img.src = safe;
        img.alt = 'Avatar';
        img.referrerPolicy = 'no-referrer';
        box.appendChild(img);
    } catch (err) {
        showMsg(err.message || 'Erro ao carregar avatar', 'error');
    } finally {
        e.target.value = '';
    }
};

// First-time wallet creation right inside popup
document.getElementById('btnOnboardCreate').onclick = async () => {
    if (!hasTrustedOpener()) return;
    const btn = document.getElementById('btnOnboardCreate');
    const nickname = WalletStore.cleanText(document.getElementById('obNickname').value, 80);
    const passEl = document.getElementById('obPassphrase');
    const passphrase = passEl.value;
    const rawNodeUrl = document.getElementById('obNode').value.trim();
    const nodeUrl = WalletStore.sanitizeNodeUrl(rawNodeUrl);

    if (rawNodeUrl && !nodeUrl) {
        return showMsg('URL do nó inválida. Informe um endereço http(s) válido.', 'error');
    }
    if (!passphrase || passphrase.length < 4) {
        return showMsg('Defina uma senha com pelo menos 4 caracteres.', 'error');
    }
    btn.disabled = true;
    try {
        const w = WalletStore.loadWallet();
        if (nodeUrl && !w.nodes.includes(nodeUrl)) w.nodes.unshift(nodeUrl);
        WalletStore.saveWallet(w);
        const resolvedNode = await WalletStore.resolveNodeUrl(nodeUrl);
        showMsg('Criando identidade local...', 'info');
        const gen = await AuthChainClient.generateKeyPair({ passphrase });
        const client = new AuthChainClient({ serverUrl: resolvedNode });
        const reg = await client.registerPublicKey({
            x: gen.x,
            y: gen.y,
            privateKey: gen.keyPair.privateKey,
            onChallenge: () => showMsg('Registrando chave pública na rede...', 'info')
        });
        w.identity = { id: reg.id, block: reg.block, x: reg.x, y: reg.y };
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
            await WalletStore.saveSessionKeys(reg.id, activeSigningBundle).catch(() => {});
        }
        showMsg(`Identidade criada no Bloco #${reg.block}! Finalizando autorização...`, 'ok');
        if (mode === 'login') {
            await startLoginHandshake(passphrase);
        } else {
            await showModeView();
        }
    } catch (err) {
        showMsg(err.message || 'Erro ao criar carteira', 'error');
    } finally {
        btn.disabled = false;
    }
};

document.getElementById('obImportFile').onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
        const parsed = JSON.parse(await file.text());
        const normalized = WalletStore.normalizeWallet(parsed);
        if (!normalized.identity || !normalized.encryptedPrivateKey) {
            throw new Error('Backup JSON inválido ou incompatível.');
        }
        WalletStore.saveWallet(normalized);
        showMsg('Carteira importada! Digite sua senha para continuar.', 'ok');
        showModeView();
    } catch (err) {
        showMsg(err.message, 'error');
    } finally {
        e.target.value = '';
    }
};

async function startLoginHandshake(passOverride) {
    if (!hasTrustedOpener()) {
        throw new Error('Janela solicitante inválida.');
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
    selectedScopes = checked.length ? checked : (requestedScopes.length ? requestedScopes : ['nickname']);
    const nodeUrl = await WalletStore.resolveNodeUrl(safeNodeParam);
    replyToOpener({ type: 'AUTHCHAIN_IDENTITY_READY', id: w.identity.id, nodeUrl });
}

document.getElementById('btnApproveLogin').onclick = async () => {
    const btn = document.getElementById('btnApproveLogin');
    btn.disabled = true;
    try {
        await startLoginHandshake();
    } catch (_) {
        btn.disabled = false;
        showMsg('Senha incorreta ou falha ao desbloquear chave.', 'error');
    }
};

document.getElementById('btnCancelLogin').onclick = () => replyToOpener({ type: 'AUTHCHAIN_CANCELLED', error: 'Login recusado pelo usuário' });
document.getElementById('btnCancelSign').onclick = () => replyToOpener({ type: 'AUTHCHAIN_CANCELLED', error: 'Assinatura cancelada' });
document.getElementById('btnCancelPlugin').onclick = () => replyToOpener({ type: 'AUTHCHAIN_CANCELLED', error: 'Plugin recusado' });

document.getElementById('btnApproveSign').onclick = async () => {
    if (!hasTrustedOpener()) return;
    const btn = document.getElementById('btnApproveSign');
    const passEl = document.getElementById('signPassphrase');
    const pass = passEl.value;
    const w = WalletStore.loadWallet();
    btn.disabled = true;
    try {
        const bundle = activeSigningBundle && activeSigningBundle.signingKey
            ? activeSigningBundle
            : await AuthChainClient.unlockKeyBundle(w.encryptedPrivateKey, pass);
        if (typeof WalletStore.saveSessionKeys === 'function') {
            await WalletStore.saveSessionKeys(w.identity.id, bundle).catch(() => {});
        }
        passEl.value = '';
        const payloadText = typeof pendingSignPayload === 'string' ? pendingSignPayload : JSON.stringify(pendingSignPayload);
        const signature = await AuthChainClient.signPayload(bundle.signingKey, payloadText);
        const profPkg = await WalletStore.buildSignedProfilePackage(bundle.signingKey, w, ['nickname', 'avatar', 'publicEmail', 'links'], validatedTargetOrigin);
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
    } catch (_) {
        btn.disabled = false;
        showMsg('Senha incorreta ou falha ao assinar.', 'error');
    }
};

document.getElementById('btnApprovePlugin').onclick = () => {
    if (!hasTrustedOpener()) return;
    if (!pendingPluginObj || typeof pendingPluginObj !== 'object' || !pendingPluginObj.id) {
        return showMsg('Manifesto de plugin inválido.', 'error');
    }
    const cleanId = WalletStore.cleanText(String(pendingPluginObj.id), 80);
    const pluginOrigin = WalletStore.sanitizeNodeUrl(String(pendingPluginObj.origin || validatedTargetOrigin));
    const pluginEntryUrl = WalletStore.sanitizeHttpUrl(String(pendingPluginObj.entryUrl || ''), 512);
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(cleanId) || !pluginOrigin) {
        return showMsg('Dados de origem ou ID do plugin inválidos.', 'error');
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
};

window.addEventListener('message', async (event) => {
    if (!validatedTargetOrigin || event.source !== window.opener || event.origin !== validatedTargetOrigin) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'AUTHCHAIN_SIGN_CHALLENGE' && activeSigningBundle) {
        if (typeof msg.challenge !== 'string' || !msg.challenge || msg.challenge.length > 1024 ||
                typeof msg.challengeId !== 'string' || !msg.challengeId || msg.challengeId.length > 256) {
            showMsg('Desafio de autenticação inválido recebido do site.', 'error');
            return;
        }
        try {
            const w = WalletStore.loadWallet();
            const signature = await AuthChainClient.signChallenge(activeSigningBundle.signingKey, msg.challenge);
            const profPkg = await WalletStore.buildSignedProfilePackage(activeSigningBundle.signingKey, w, selectedScopes, validatedTargetOrigin);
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
    } else if (msg.type === 'AUTHCHAIN_SIGN_REQUEST') {
        pendingSignPayload = msg.payload;
        if (msg.reason) {
            document.getElementById('signReasonText').textContent = `${validatedTargetOrigin} — ${WalletStore.cleanText(String(msg.reason), 200)}`;
        }
        showModeView();
    } else if (msg.type === 'AUTHCHAIN_PLUGIN_REQUEST') {
        pendingPluginObj = msg.plugin;
        showModeView();
    } else if (msg.type === 'AUTHCHAIN_ERROR') {
        showMsg(WalletStore.cleanText(String(msg.error || 'Erro no servidor AuthChainJS'), 240), 'error');
        document.getElementById('btnApproveLogin').disabled = false;
    }
});

if (!failClosedIfUntrustedOrigin()) {
    showModeView();
    replyToOpener({ type: 'AUTHCHAIN_POPUP_READY' });
}
