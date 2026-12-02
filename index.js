import { WalletStore, AuthChainClient } from './wallet-store.js';

const appShell = document.getElementById('appShell');
const toggleSidebarBtn = document.getElementById('btnToggleSidebar');
const closeSidebarBtn = document.getElementById('btnCloseSidebar');
const sidebarBackdrop = document.getElementById('sidebarBackdrop');
const noticeEl = document.getElementById('globalNotice');

function showNotice(msg, kind = 'info') {
    noticeEl.textContent = msg;
    noticeEl.className = `notice ${kind === 'ok' ? 'ok' : (kind === 'error' ? 'error' : '')}`;
    noticeEl.classList.remove('hidden');
}

function setSidebarOpen(open) {
    appShell.classList.toggle('sidebar-collapsed', !open);
    toggleSidebarBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
}

if (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(max-width: 900px)').matches) {
    setSidebarOpen(false);
}

toggleSidebarBtn.addEventListener('click', () => {
    const isCollapsed = appShell.classList.contains('sidebar-collapsed');
    setSidebarOpen(isCollapsed);
});
closeSidebarBtn.addEventListener('click', () => setSidebarOpen(false));
sidebarBackdrop.addEventListener('click', () => setSidebarOpen(false));

function wirePasswordEye(inputEl, btnEl) {
    const resetEye = () => {
        inputEl.type = 'password';
        btnEl.setAttribute('aria-pressed', 'false');
        btnEl.setAttribute('aria-label', 'Mostrar passphrase');
        btnEl.querySelector('.icon-eye-open').classList.remove('hidden');
        btnEl.querySelector('.icon-eye-off').classList.add('hidden');
    };
    btnEl.addEventListener('click', () => {
        const show = inputEl.type === 'password';
        inputEl.type = show ? 'text' : 'password';
        btnEl.setAttribute('aria-pressed', show ? 'true' : 'false');
        btnEl.setAttribute('aria-label', show ? 'Ocultar passphrase' : 'Mostrar passphrase');
        btnEl.querySelector('.icon-eye-open').classList.toggle('hidden', show);
        btnEl.querySelector('.icon-eye-off').classList.toggle('hidden', !show);
    });
    return resetEye;
}

const resetCreatePassEye = wirePasswordEye(
    document.getElementById('newPassphrase'),
    document.getElementById('btnTogglePass')
);
const resetVerifyPassEye = wirePasswordEye(
    document.getElementById('verifyPassphrase'),
    document.getElementById('btnToggleVerifyPass')
);

function renderAvatar(boxEl, avatarUrl, fallbackText) {
    boxEl.textContent = '';
    const safeAvatar = WalletStore.sanitizeAvatarUrl(avatarUrl || '');
    if (safeAvatar) {
        const img = document.createElement('img');
        img.src = safeAvatar;
        img.alt = fallbackText || 'Avatar';
        img.referrerPolicy = 'no-referrer';
        img.onerror = () => {
            boxEl.textContent = (fallbackText || 'AC').slice(0, 2).toUpperCase();
        };
        boxEl.appendChild(img);
    } else {
        const img = document.createElement('img');
        img.src = './assets/wallet-avatar.svg';
        img.alt = fallbackText || 'Avatar';
        img.referrerPolicy = 'no-referrer';
        img.onerror = () => {
            boxEl.textContent = (fallbackText || 'AC').slice(0, 2).toUpperCase();
        };
        boxEl.appendChild(img);
    }
}

let pendingAvatarDataUrl = '';
const avatarFileInput = document.getElementById('walletAvatarFileInput');
const displayNameInput = document.getElementById('walletDisplayName');

function openAvatarPicker() {
    avatarFileInput.click();
}

document.getElementById('btnPickCreateAvatar').addEventListener('click', openAvatarPicker);
document.getElementById('btnPickActiveAvatar').addEventListener('click', openAvatarPicker);

displayNameInput.addEventListener('input', () => {
    const clean = WalletStore.cleanText(displayNameInput.value, 80);
    document.getElementById('bannerTitle').textContent = clean || 'AuthChainJS';
    const slug = clean
        ? '@' + clean.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
        : '@identidade-soberana';
    document.getElementById('bannerAliasPreview').textContent = slug === '@' ? '@identidade-soberana' : slug;
});

avatarFileInput.addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
        const resized = await WalletStore.resizeImageToDataUrl(file, 128);
        const safeAvatar = WalletStore.sanitizeAvatarUrl(resized);
        if (!safeAvatar) throw new Error('Imagem de avatar inválida.');

        const w = WalletStore.loadWallet();
        if (w.identity && w.encryptedPrivateKey) {
            w.profile.avatar = safeAvatar;
            WalletStore.saveWallet(w);
            renderWalletView();
            showNotice('Avatar atualizado na sua carteira.', 'ok');
        } else {
            pendingAvatarDataUrl = safeAvatar;
            renderAvatar(document.getElementById('createAvatarBox'), safeAvatar, displayNameInput.value || 'AC');
        }
    } catch (err) {
        showNotice(err.message || 'Não foi possível carregar a imagem.', 'error');
    } finally {
        e.target.value = '';
    }
});

function renderWalletView() {
    const w = WalletStore.loadWallet();
    const hasWallet = Boolean(w.identity && w.identity.id && w.encryptedPrivateKey);

    document.getElementById('createWalletView').classList.toggle('hidden', hasWallet);
    document.getElementById('activeWalletView').classList.toggle('hidden', !hasWallet);

    if (hasWallet) {
        const displayName = w.profile.nickname || 'Minha Carteira';
        document.getElementById('headerIdentityMeta').textContent = `Bloco #${w.identity.block} · ${w.identity.id.slice(0, 12)}...`;
        document.getElementById('walletBlockMeta').textContent = `Bloco #${w.identity.block} · ${w.identity.id.slice(0, 12)}...`;
        document.getElementById('walletNameView').textContent = displayName;
        document.getElementById('editDisplayName').value = w.profile.nickname || '';
        document.getElementById('walletIdFull').value = w.identity.id;
        document.getElementById('walletCoordsBox').textContent = JSON.stringify({ x: w.identity.x, y: w.identity.y }, null, 2);
        renderAvatar(document.getElementById('walletAvatarBox'), w.profile.avatar, displayName);
    } else {
        document.getElementById('headerIdentityMeta').textContent = 'Sem identidade';
        renderAvatar(document.getElementById('createAvatarBox'), pendingAvatarDataUrl, displayNameInput.value || 'AC');
    }
}

async function refreshNetworkInfo() {
    const statusEl = document.getElementById('netStatusText');
    const nodeEl = document.getElementById('netNodeText');
    const lenEl = document.getElementById('netChainLength');
    const lastEl = document.getElementById('netLastBlock');
    const countEl = document.getElementById('netPeersCount');
    const peersListEl = document.getElementById('netPeersList');

    statusEl.textContent = 'Consultando rede...';
    try {
        const nodeUrl = await WalletStore.resolveNodeUrl();
        const [healthRes, peersRes, chainRes] = await Promise.all([
            fetch(`${nodeUrl}/health`),
            fetch(`${nodeUrl}/api/peers`),
            fetch(`${nodeUrl}/api/chain`)
        ]);
        if (!healthRes.ok) throw new Error('Nó indisponível');
        const health = await healthRes.json();
        const peersData = peersRes.ok ? await peersRes.json() : { peers: [] };
        const chainData = chainRes.ok ? await chainRes.json() : { length: 0, lastBlockHash: '' };

        statusEl.textContent = health && health.ready ? 'Rede online' : 'Inicializando';
        nodeEl.textContent = nodeUrl;
        lenEl.textContent = String(typeof chainData.length === 'number' ? chainData.length : 0);
        lastEl.textContent = chainData.lastBlockHash ? `${String(chainData.lastBlockHash).slice(0, 16)}...` : '—';

        const peers = Array.isArray(peersData.peers) ? peersData.peers : [];
        countEl.textContent = String(peers.length);
        peersListEl.textContent = '';

        if (!peers.length) {
            const li = document.createElement('li');
            li.textContent = 'Operando em nó único';
            peersListEl.appendChild(li);
        } else {
            peers.forEach(p => {
                const li = document.createElement('li');
                li.className = 'mono';
                const label = (p && (p.url || p.nodeId)) ? String(p.url || p.nodeId) : 'Peer conectado';
                li.textContent = label;
                peersListEl.appendChild(li);
            });
        }
    } catch (_) {
        statusEl.textContent = 'Rede indisponível';
        nodeEl.textContent = '—';
        lenEl.textContent = '—';
        lastEl.textContent = '—';
        countEl.textContent = '0';
        peersListEl.textContent = '';
    }
}

document.getElementById('createWalletForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = document.getElementById('btnCreateWallet');
    const nickname = WalletStore.cleanText(displayNameInput.value, 80);
    const passInput = document.getElementById('newPassphrase');
    const passphrase = passInput.value;

    if (!nickname) {
        showNotice('Escolha um nome de usuário para a sua carteira.', 'error');
        displayNameInput.focus();
        return;
    }

    if (!passphrase || passphrase.length < 4) {
        showNotice('Defina uma passphrase com pelo menos 4 caracteres para proteger sua carteira.', 'error');
        passInput.focus();
        return;
    }

    btn.disabled = true;
    showNotice('Criando sua carteira...', 'info');
    try {
        const activeNode = await WalletStore.resolveNodeUrl();
        const gen = await AuthChainClient.generateKeyPair({ passphrase });
        const client = new AuthChainClient({ serverUrl: activeNode });

        showNotice('Registrando sua identidade na rede...', 'info');
        const reg = await client.registerPublicKey({
            x: gen.x,
            y: gen.y,
            privateKey: gen.keyPair.privateKey
        });

        const wallet = WalletStore.loadWallet();
        wallet.identity = { id: reg.id, block: reg.block, x: reg.x, y: reg.y };
        wallet.encryptedPrivateKey = gen.encryptedPrivateKey;
        wallet.profile.nickname = nickname;
        if (pendingAvatarDataUrl) {
            wallet.profile.avatar = WalletStore.sanitizeAvatarUrl(pendingAvatarDataUrl);
        }
        WalletStore.saveWallet(wallet);
        if (typeof WalletStore.saveSessionKeys === 'function') {
            await WalletStore.saveSessionKeys(reg.id, {
                signingKey: gen.keyPair.privateKey,
                privateKeyJwk: gen.privateKeyJwk,
                x: gen.x,
                y: gen.y
            }).catch(() => {});
        }

        passInput.value = '';
        pendingAvatarDataUrl = '';
        resetCreatePassEye();
        showNotice('Carteira criada e ativada com sucesso.', 'ok');
        renderWalletView();
        refreshNetworkInfo();
    } catch (err) {
        showNotice(err.message || 'Não foi possível criar a carteira neste momento.', 'error');
    } finally {
        btn.disabled = false;
    }
});

document.getElementById('profileNameForm').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const input = document.getElementById('editDisplayName');
    const nickname = WalletStore.cleanText(input.value, 80);
    if (!nickname) {
        showNotice('Informe um nome de usuário válido.', 'error');
        input.focus();
        return;
    }
    const w = WalletStore.loadWallet();
    if (!w.identity) return;
    w.profile.nickname = nickname;
    WalletStore.saveWallet(w);
    renderWalletView();
    showNotice('Nome de usuário atualizado.', 'ok');
});

document.getElementById('verifyPassForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const input = document.getElementById('verifyPassphrase');
    const pass = input.value;
    const w = WalletStore.loadWallet();
    if (!pass || !w.encryptedPrivateKey) return;
    try {
        const bundle = await AuthChainClient.unlockKeyBundle(w.encryptedPrivateKey, pass);
        if (w.identity && w.identity.id && typeof WalletStore.saveSessionKeys === 'function') {
            await WalletStore.saveSessionKeys(w.identity.id, bundle).catch(() => {});
        }
        input.value = '';
        resetVerifyPassEye();
        showNotice('Passphrase confirmada com sucesso.', 'ok');
    } catch (_) {
        showNotice('Passphrase incorreta.', 'error');
    }
});

document.getElementById('btnCopyId').addEventListener('click', async () => {
    const id = document.getElementById('walletIdFull').value;
    if (id && navigator.clipboard) {
        await navigator.clipboard.writeText(id);
        showNotice('Identificador copiado.', 'ok');
    }
});

document.getElementById('btnExportBackup').addEventListener('click', () => {
    const w = WalletStore.loadWallet();
    const blob = new Blob([JSON.stringify(w, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    const blobUrl = URL.createObjectURL(blob);
    a.href = blobUrl;
    a.download = `authchain-wallet-${(w.identity && w.identity.id.slice(0, 8)) || 'backup'}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
    showNotice('Backup exportado. Guarde o arquivo e sua passphrase em segurança.', 'ok');
});

let wipeArmed = false;
document.getElementById('btnWipeWallet').addEventListener('click', () => {
    const btn = document.getElementById('btnWipeWallet');
    if (!wipeArmed) {
        wipeArmed = true;
        btn.textContent = 'Confirmar remoção?';
        setTimeout(() => {
            wipeArmed = false;
            btn.textContent = 'Remover deste Navegador';
        }, 4000);
        return;
    }
    localStorage.removeItem('authchain_wallet_v1');
    if (typeof WalletStore.clearSessionKeys === 'function') {
        WalletStore.clearSessionKeys().catch(() => {});
    }
    wipeArmed = false;
    btn.textContent = 'Remover deste Navegador';
    showNotice('Carteira removida deste navegador.', 'info');
    renderWalletView();
});

document.getElementById('btnRefreshNet').addEventListener('click', refreshNetworkInfo);

renderWalletView();
refreshNetworkInfo();
