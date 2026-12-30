/**
 * @file js/index.mjs
 * @description Portal index page: wallet interface, network status, and plugin catalog.
 * @license The MIT License (MIT) - [https://github.com/authchainjs/authchainjs.github.io/blob/master/LICENSE]
 * @copyright Copyright (c) 2026 Lauro Moraes - [https://github.com/subversivo58]
 */
import { WalletStore } from '../wallet-store.mjs'

import { AuthChainClient, setTurnCredentialStore } from '../sdk/authchain.mjs'

import {
    initSdk,
    authorizePlugins,
    getInstalledPlugins,
    openPlugin,
    uninstallPlugin,
    eraseAll,
    editPluginPermissions,
    onPluginsChanged
} from 'https://pluggeding.github.io/assets/js/sdk/pluggeding-sdk.mjs';

setTurnCredentialStore(WalletStore)

/**
 * @fileoverview AuthChainJS wallet interface: identity profile, account settings,
 * network status, plugin management, and portal navigation.
 * @module WalletPage
 */
    const sidebar = document.getElementById('walletSidebar');
    const backdrop = document.getElementById('sidebarBackdrop');
    const menuBtn = document.getElementById('btnToggleSidebar');
    const noticeEl = document.getElementById('globalNotice');
    const createAliasInput = document.getElementById('createWalletAliasInput');
    const avatarFileInput = document.getElementById('walletAvatarFileInput');
    let pendingAvatarDataUrl = '';

    /**
     * Determine whether the wallet viewport is within the mobile breakpoint.

     */
    const isMobile = () => window.matchMedia('(max-width: 900px)').matches;

    /**
     * Display a wallet-level notice with the requested visual status.
     */

    window.showGlobalNotice = function (msg, kind = 'info') {
        clearTimeout(window.globalNoticeTimer);
        noticeEl.textContent = msg;
        noticeEl.className = `notice ${kind === 'ok' ? 'ok' : (kind === 'error' ? 'error' : '')}`;
        noticeEl.hidden = false;
        window.globalNoticeTimer = setTimeout(() => {
            noticeEl.hidden = true;
            noticeEl.textContent = '';
            window.globalNoticeTimer = null;
        }, 3000);
    };

    /**
     * Display a wallet notice using the shared global notice component.
     * @param {*} msg - msg value.
     * @param {*} kind - kind value.
     */
    function showNotice(msg, kind = 'info') {
        window.showGlobalNotice(msg, kind);
    }

    const hostsListEl = document.getElementById('hostsList');
    const hostsEmptyEl = document.getElementById('hostsEmpty');

    /**
     * Render active host authorizations; revoked records remain stored but hidden.
     */
    function renderHosts() {
        const wallet = WalletStore.loadWallet();
        const activeHosts = (wallet.hostAuthorizations || [])
            .filter(host => host && host.status !== 'revoked')
            .sort((a, b) => String(a.origin).localeCompare(String(b.origin)));

        hostsListEl.replaceChildren();
        hostsEmptyEl.hidden = activeHosts.length > 0;

        activeHosts.forEach(host => {
            const item = document.createElement('details');
            item.className = 'host-entry';

            const summary = document.createElement('summary');
            summary.className = 'host-entry-origin';
            summary.textContent = host.origin;

            const details = document.createElement('div');
            details.className = 'host-entry-details';

            const fields = [
                ['Node', host.nodeUrl || 'Not recorded'],
                ['Granted scopes', Array.isArray(host.scopes) && host.scopes.length ? host.scopes.join(', ') : 'None'],
                ['Authorized plugins', Array.isArray(host.plugins) && host.plugins.length ? host.plugins.join(', ') : 'None']
            ];
            fields.forEach(([labelText, valueText]) => {
                const row = document.createElement('div');
                row.className = 'host-entry-field';
                const label = document.createElement('strong');
                label.textContent = labelText;
                const value = document.createElement('span');
                value.textContent = valueText;
                row.append(label, value);
                details.appendChild(row);
            });

            const updatedRow = document.createElement('div');
            updatedRow.className = 'host-entry-field';
            const updatedLabel = document.createElement('strong');
            updatedLabel.textContent = 'Last update';
            const updatedValue = document.createElement('span');
            const updatedDate = new Date(host.updatedAt);
            updatedValue.textContent = Number.isNaN(updatedDate.getTime()) ? 'Unknown' : updatedDate.toLocaleString();
            updatedRow.append(updatedLabel, updatedValue);
            details.appendChild(updatedRow);

            const actions = document.createElement('div');
            actions.className = 'host-entry-actions';
            const revokeButton = document.createElement('button');
            revokeButton.type = 'button';
            revokeButton.className = 'host-revoke-button';
            revokeButton.textContent = 'Revoke';
            revokeButton.addEventListener('click', () => openHostRevokeDialog(host.origin));
            actions.appendChild(revokeButton);
            details.appendChild(actions);

            item.append(summary, details);
            hostsListEl.appendChild(item);
        });
    }

    /**

     * Temporarily show feedback text in the supplied interface element.

     */

    function flash(el, text) {
        el.textContent = text;
        clearTimeout(el._timer);
        el._timer = setTimeout(() => { el.textContent = ''; }, 2000);
    }

    /**

     * Open or close the wallet navigation drawer.

     */

    function setDrawer(open) {
        sidebar.classList.toggle('is-open', open);
        backdrop.hidden = !open;
        menuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    }

    menuBtn.addEventListener('click', () => setDrawer(!sidebar.classList.contains('is-open')));
    backdrop.addEventListener('click', () => setDrawer(false));

    /**
     * Validate the active wallet session against the current wallet identity.
     * The wallet record alone is not proof that the session is unlocked.
     */
    async function walletSessionIsActive() {
        const current = WalletStore.loadWallet();
        if (!current.identity || !current.identity.id || !current.encryptedPrivateKey) return false;
        const identityId = String(current.identity.id).trim();
        let bundle = null;
        try {
            bundle = await WalletStore.loadSessionKeys(identityId);
        } catch (_) {}
        const latest = WalletStore.loadWallet();
        const latestId = String((latest.identity && latest.identity.id) || '').trim();
        return latestId === identityId
            && Boolean(bundle && bundle.signingKey && bundle.privateKeyJwk);
    }

    /**
     * Require an unlocked wallet session before allowing access to protected wallet sections.
     * @param {*} allowNoWallet - allowNoWallet value.
     */
    async function requireWalletSession(allowNoWallet = false) {
        const current = WalletStore.loadWallet();
        const hasWallet = Boolean(
            current.identity && current.identity.id && current.encryptedPrivateKey
        );
        if (!hasWallet) return allowNoWallet;
        if (await walletSessionIsActive()) return true;
        if (profileSaveTimer !== null) {
            clearTimeout(profileSaveTimer);
            profileSaveTimer = null;
        }
        renderWalletView();
        return false;
    }

    /**

     * Switch the wallet's main content to the requested section.

     */

    async function showSection(name) {
        if (name === 'profile') {
            const w = WalletStore.loadWallet();
            if (!w.identity || !w.identity.id || !w.encryptedPrivateKey) return;
            if (!await requireWalletSession()) return;
        }
        if (name === 'settings') {
            const w = WalletStore.loadWallet();
            if (w.identity && w.identity.id && w.encryptedPrivateKey
                    && !await requireWalletSession()) return;
            renderSettings();
        }
        if (name === 'plugins') {
            renderHosts();
        }
        document.querySelectorAll('[data-panel]').forEach((p) => { p.hidden = p.dataset.panel !== name; });
        document.querySelectorAll('[data-section]').forEach((b) => {
            const on = b.dataset.section === name;
            b.classList.toggle('is-active', on);
            if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
        });
        if (isMobile()) setDrawer(false);
    }
    document.querySelectorAll('[data-section]').forEach((b) => {
        b.addEventListener('click', () => {
            showSection(b.dataset.section);
        });
    });

    /**

     * Connect a password visibility toggle to its input and button.

     */

    function wirePasswordEye(inputEl, btnEl) {
        const eyeOpen = btnEl.querySelector('.icon-eye-open');
        const eyeOff = btnEl.querySelector('.icon-eye-off');

        /**
         * Toggle passphrase input visibility and synchronize the eye button state.
         * @param {boolean} visible - Whether the passphrase text should be visible.
         * @returns {void}
         */
        function setVisibility(visible) {
            inputEl.type = visible ? 'text' : 'password';
            btnEl.setAttribute('aria-pressed', String(visible));
            btnEl.setAttribute('aria-label', visible ? 'Hide passphrase' : 'Show passphrase');
            eyeOpen.hidden = visible;
            eyeOff.hidden = !visible;
            eyeOpen.style.setProperty('display', visible ? 'none' : 'block', 'important');
            eyeOff.style.setProperty('display', visible ? 'block' : 'none', 'important');
        }

        btnEl.addEventListener('click', () => {
            setVisibility(inputEl.type === 'password');
        });

        return () => setVisibility(false);
    }
    const resetPassphraseVisibility = wirePasswordEye(
        document.getElementById('newPassphrase'),
        document.getElementById('btnTogglePass')
    );

    /**
     * Format an identity identifier for compact display in the wallet interface.
     * @param {string} id - Canonical identity ID.
     * @returns {string} Compact display identifier.
     */
    function formatCardId(id) {
        const clean = String(id || '');
        if (clean.length < 12) return clean || '—';
        const head = clean.slice(0, 12).match(/.{1,4}/g).join(' ');
        return `${head}  ••••  ${clean.slice(-4)}`;
    }

    /**

     * Render a profile avatar or a text-based fallback in the target element.

     */

    function renderAvatar(boxEl, avatarUrl, label) {
        boxEl.textContent = '';
        const img = document.createElement('img');
        img.alt = label || 'Avatar';
        img.referrerPolicy = 'no-referrer';
        img.src = WalletStore.sanitizeAvatarUrl(avatarUrl || '') || './assets/wallet-avatar.svg';
        boxEl.appendChild(img);
    }

    /**

     * Load an image URL and resolve with the resulting HTMLImageElement.

     */

    function loadImage(src) {
        return new Promise((resolve, reject) => {
            const img = new Image();
            img.addEventListener('load', () => resolve(img), { once: true });
            img.addEventListener('error', () => reject(new Error('Invalid image.')), { once: true });
            img.src = src;
        });
    }

    // Accept only JPEG, PNG, and WebP, validate the file's actual signature,
    // and generate a centered 128 px square WebP avatar.
    /**
     * Read and process a selected avatar image for wallet profile storage.
     */
    async function processAvatarFile(file) {
        if (!file) throw new Error('No image was selected.');
        const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
        /**
         * Read an ASCII string from the parsed binary header between the supplied byte offsets.
         * @param {*} a - a value.
         * @param {*} b - b value.
         */
        const ascii = (a, b) => String.fromCharCode(...head.slice(a, b));
        const isJpeg = head[0] === 0xFF && head[1] === 0xD8 && head[2] === 0xFF;
        const isPng = head[0] === 0x89 && ascii(1, 4) === 'PNG';
        const isWebp = ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP';
        if (!isJpeg && !isPng && !isWebp) {
            throw new Error('Unsupported image. Choose a JPEG, PNG, or WebP file.');
        }
        const url = URL.createObjectURL(file);
        let img;
        try {
            img = await loadImage(url);
        } finally {
            URL.revokeObjectURL(url);
        }
        const side = Math.min(img.naturalWidth, img.naturalHeight);
        if (!side) throw new Error('The selected image has invalid dimensions.');
        const canvas = document.createElement('canvas');
        canvas.width = 128;
        canvas.height = 128;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('This browser could not prepare the avatar image.');
        context.drawImage(
            img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, 128, 128
        );
        let out = canvas.toDataURL('image/webp', 0.75);
        if (!out.startsWith('data:image/webp')) {
            context.fillStyle = '#ffffff';
            context.fillRect(0, 0, 128, 128);
            context.drawImage(
                img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, 128, 128
            );
            out = canvas.toDataURL('image/jpeg', 0.82);
        }
        const safe = WalletStore.sanitizeAvatarUrl(out);
        if (!safe) throw new Error('The processed avatar could not be validated.');
        return safe;
    }

    avatarFileInput.addEventListener('change', async (e) => {
        const input = e.currentTarget;
        const file = input.files && input.files[0];
        if (!file) {
            input.value = '';
            return;
        }
        const walletAtSelection = WalletStore.loadWallet();
        const hadWalletAtSelection = Boolean(
            walletAtSelection.identity && walletAtSelection.identity.id && walletAtSelection.encryptedPrivateKey
        );
        if (hadWalletAtSelection && !await requireWalletSession()) {
            input.value = '';
            return;
        }
        showNotice('Preparing avatar image...', 'info');
        try {
            // Keep the selected File intact until reading and canvas processing finish.
            // Some mobile browsers may invalidate it when the input is cleared too early.
            const safe = await processAvatarFile(file);
            let w = WalletStore.loadWallet();
            if (w.identity && w.encryptedPrivateKey) {
                if (!await requireWalletSession()) return;
                w = WalletStore.loadWallet();
                if (!w.identity || !w.encryptedPrivateKey) return;
                w.profile.avatar = safe;
                WalletStore.saveWallet(w);
                renderWalletView();
                showNotice('Avatar updated.', 'ok');
            } else {
                pendingAvatarDataUrl = safe;
                renderAvatar(document.getElementById('createAvatarBox'), safe, createAliasInput.value || 'Avatar');
                showNotice('Avatar selected.', 'ok');
            }
        } catch (err) {
            showNotice(err.message || 'Could not load the image.', 'error');
        } finally {
            input.value = '';
        }
    });

    const cardFeedbackEl = document.getElementById('cardFeedback');
    /**
     * Show a temporary notification on the wallet identity card.
     */
    function flashCard(text) {
        cardFeedbackEl.textContent = text;
        cardFeedbackEl.classList.add('is-visible');
        clearTimeout(cardFeedbackEl._timer);
        cardFeedbackEl._timer = setTimeout(() => {
            cardFeedbackEl.classList.remove('is-visible');
        }, 1800);
    }

    const aliasInput = document.getElementById('walletAliasInput');
    aliasInput.addEventListener('blur', async () => {
        if (!await requireWalletSession()) return;
        const w = WalletStore.loadWallet();
        if (!w.identity || !w.encryptedPrivateKey) return;
        const nickname = WalletStore.cleanText(aliasInput.value, 80);
        if (nickname === (w.profile.nickname || '')) return;
        w.profile.nickname = nickname;
        WalletStore.saveWallet(w);
        renderWalletView();
        flashCard('Alias saved');
    });
    aliasInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') aliasInput.blur();
    });

    const walletProfileForm = document.getElementById('walletProfileForm');
    const bioInput = document.getElementById('walletBioInput');
    const publicEmailInput = document.getElementById('walletPublicEmailInput');
    const websiteInput = document.getElementById('walletLinkWebsite');
    const githubInput = document.getElementById('walletLinkGithub');
    const socialFieldsEl = document.getElementById('profileSocialFields');
    const profileFeedbackEl = document.getElementById('profileFeedback');

    /**
     * Return the currently rendered social-profile URL input elements.

     */
    function getSocialInputs() {
        return Array.from(socialFieldsEl.querySelectorAll('input'));
    }

    /**
     * Create and append an additional social-profile URL input initialized with the supplied value.
     * @param {*} value - value value.
     */
    function addSocialField(value = '') {
        const row = document.createElement('div');
        row.className = 'profile-social-row';
        const input = document.createElement('input');
        input.type = 'url';
        input.maxLength = 256;
        input.placeholder = 'https://social.example/@username';
        input.setAttribute('aria-label', 'Social network URL');
        input.value = value;
        row.appendChild(input);
        socialFieldsEl.appendChild(row);
        input.addEventListener('input', () => scheduleProfileSave());
        input.addEventListener('change', () => scheduleProfileSave(true));
        input.addEventListener('blur', () => scheduleProfileSave(true));
        return input;
    }

    document.getElementById('btnAddProfileSocial').addEventListener('click', () => addSocialField().focus());

    /**
     * Validate and normalize a profile link according to its expected destination type.
     * @param {*} rawVal - rawVal value.
     * @param {*} label - label value.
     */
    function normalizeProfileLinkInput(rawVal, label) {
        const trimmed = String(rawVal || '').trim();
        if (!trimmed) return '';
        const candidate = (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) && !/\s/.test(trimmed) && trimmed.includes('.'))
            ? `https://${trimmed}`
            : trimmed;
        const safe = WalletStore.sanitizeHttpUrl(candidate, 256);
        if (!safe) {
            throw new Error(`Invalid ${label} link. Use an http:// or https:// URL.`);
        }
        return safe;
    }

    let profileSaveTimer = null;

    /**
     * Validate the profile form and persist the updated public profile to the wallet.

     */
    async function saveProfileAutomatically() {
        if (!await requireWalletSession()) return;
        const w = WalletStore.loadWallet();
        if (!w.identity || !w.identity.id || !w.encryptedPrivateKey) return;

        const links = { ...(w.profile.links || {}) };
        const invalidLinks = [];
        const bio = WalletStore.cleanText(bioInput.value, 300);
        const publicEmail = WalletStore.cleanText(publicEmailInput.value, 120);

        try { links.website = normalizeProfileLinkInput(websiteInput.value, 'Website'); }
        catch (_) { invalidLinks.push('Website'); }

        const username = String(githubInput.value || '').trim().replace(/^\/+|\/+$/g, '');
        try {
            links.github = username ? normalizeProfileLinkInput('https://github.com/' + username, 'GitHub') : '';
        } catch (_) { invalidLinks.push('GitHub'); }

        const socialLinks = [];
        getSocialInputs().forEach((input, index) => {
            try {
                const url = normalizeProfileLinkInput(input.value, 'Social network');
                if (url) socialLinks.push(url);
            } catch (_) { invalidLinks.push('Social network ' + (index + 1)); }
        });
        links.social = socialLinks[0] || '';
        links.socials = socialLinks.slice(1);

        w.profile.bio = bio;
        w.profile.publicEmail = publicEmail;
        w.profile.links = links;
        WalletStore.saveWallet(w);

        profileFeedbackEl.classList.toggle('is-error', invalidLinks.length > 0);
        profileFeedbackEl.textContent = invalidLinks.length
            ? `Finish entering a valid URL for: ${invalidLinks.join(', ')}`
            : 'Saved automatically';
    }

    /**
     * Schedule a debounced profile save or save immediately when requested.
     * @param {*} immediate - immediate value.
     */
    function scheduleProfileSave(immediate = false) {
        clearTimeout(profileSaveTimer);
        profileFeedbackEl.classList.remove('is-error');
        profileFeedbackEl.textContent = 'Saving...';
        if (immediate) {
            saveProfileAutomatically();
            return;
        }
        profileSaveTimer = setTimeout(() => {
            saveProfileAutomatically();
        }, 650);
    }

    [bioInput, publicEmailInput, websiteInput, githubInput, getSocialInputs()[0]].forEach((input) => {
        input.addEventListener('input', () => scheduleProfileSave());
        input.addEventListener('change', () => scheduleProfileSave(true));
        input.addEventListener('blur', () => scheduleProfileSave(true));
    });

    walletProfileForm.addEventListener('submit', (ev) => {
        ev.preventDefault();
        scheduleProfileSave(true);
    });

    /**

     * Retrieve and display the identity creation timestamp when the node provides it.

     */

    async function loadCreatedAt(w) {
        const el = document.getElementById('walletCreatedAt');
        el.textContent = 'Checking date...';
        try {
            const nodeUrl = await WalletStore.resolveNodeUrl();
            const res = await fetch(`${nodeUrl}/api/chain`);
            if (!res.ok) throw new Error('chain');
            const data = await res.json();
            const block = (data.blocks || []).find((b) => Number(b.index) === Number(w.identity.block));
            if (!block || !block.publicKey
                    || block.publicKey.x !== w.identity.x || block.publicKey.y !== w.identity.y) {
                throw new Error('block');
            }
            let ms = typeof block.timestamp === 'number'
                ? (block.timestamp < 1e11 ? block.timestamp * 1000 : block.timestamp)
                : Date.parse(block.timestamp);
            if (!Number.isFinite(ms)) throw new Error('timestamp');
            const d = new Date(ms);
            el.textContent = `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getFullYear()).slice(-2)}`;
        } catch (_) {
            el.textContent = 'Date unavailable';
        }
    }

    const btnCardQr = document.getElementById('btnCardQr');
    const cardQrImage = document.getElementById('cardQrImage');
    const qrFullscreenDialog = document.getElementById('qrFullscreenDialog');
    const qrFullscreenImg = document.getElementById('qrFullscreenImg');
    const qrFullscreenTitle = document.getElementById('qrFullscreenTitle');
    const qrFullscreenAvatar = document.getElementById('qrFullscreenAvatar');
    const qrFullscreenId = document.getElementById('qrFullscreenId');
    const qrFullscreenFeedback = document.getElementById('qrFullscreenFeedback');
    let activeQrRecord = null;
    let qrRenderNonce = 0;

    /**
     * Build the direct P2P chat invitation URL for an identity ID.
     */
    function buildChatInviteUrl(identityId) {
        const cleanId = String(identityId || '').trim();
        const target = new URL('./chat.html', window.location.href);
        target.search = cleanId ? `?to=${encodeURIComponent(cleanId)}` : '';
        return target.href;
    }

    /**
     * Clear any displayed QR code state from the card UI.
     */
    function resetCardQrDisplay() {
        qrRenderNonce++;
        activeQrRecord = null;
        if (cardQrImage) cardQrImage.removeAttribute('src');
        if (btnCardQr) btnCardQr.hidden = true;
        if (qrFullscreenDialog && qrFullscreenDialog.open) {
            qrFullscreenDialog.close();
        }
    }

    /**
     * Load the cached QR code from IndexedDB or silently generate and cache it on first use.
     */
    async function ensureCardQrCode(w) {
        if (!w || !w.identity || !WalletStore.isValidPeerKey(w.identity.id)) {
            resetCardQrDisplay();
            return;
        }
        const normId = w.identity.id;
        const inviteUrl = buildChatInviteUrl(normId);
        if (activeQrRecord && activeQrRecord.identityId === normId && activeQrRecord.url === inviteUrl && cardQrImage.getAttribute('src')) {
            btnCardQr.hidden = false;
            return;
        }
        const nonce = ++qrRenderNonce;
        try {
            const rec = await WalletStore.getOrCreateWalletQrCode(normId, inviteUrl);
            if (nonce !== qrRenderNonce) return;
            activeQrRecord = rec;
            cardQrImage.src = rec.dataUrl;
            btnCardQr.hidden = false;
        } catch (_) {
            if (nonce === qrRenderNonce) {
                btnCardQr.hidden = true;
            }
        }
    }

    let cardPayloadRenderNonce = 0;

    /**
     * Render the signed identity payload on the back of the physical identity card.
     */
    function renderIdentityCardBack(record) {
        const qrImage = document.getElementById('cardBackQrImage');
        const payload = record && record.payload;

        if (!payload || !record.dataUrl) {
            qrImage.hidden = true;
            qrImage.removeAttribute('src');
            return;
        }

        qrImage.src = record.dataUrl;
        qrImage.hidden = false;
    }

    /**
     * Hash the exact bytes of the avatar currently stored in the wallet profile.
     */
    async function hashStoredAvatar(avatarUrl) {
        const source = WalletStore.sanitizeAvatarUrl(avatarUrl);
        if (!source) return '';

        const response = await fetch(source, {
            credentials: 'omit',
            cache: 'force-cache'
        });
        if (!response.ok) {
            throw new Error('The stored avatar could not be read to calculate its hash.');
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (!bytes.length) {
            throw new Error('The stored avatar is empty.');
        }
        return AuthChainClient.sha256Hex(bytes);
    }

    /**
     * Reuse the existing signed card payload, or create it once when it does not exist.
     * Profile changes are intentionally not synchronized here; that is a later step.
     */
    async function ensureIdentityCardBackPayload(w) {
        const identityId = String(w && w.identity && w.identity.id || '').trim();
        if (!WalletStore.isValidPeerKey(identityId)) return null;

        const nonce = ++cardPayloadRenderNonce;
        try {
            const cached = await WalletStore.getCardPayload();
            if (nonce !== cardPayloadRenderNonce) return null;
            if (cached && cached.payload && cached.payload.identityId === identityId
                    && typeof cached.signature === 'string'
                    && typeof cached.svg === 'string'
                    && typeof cached.dataUrl === 'string'
                    && cached.dataUrl.startsWith('data:image/svg+xml')) {
                renderIdentityCardBack(cached);
                return cached;
            }

            const keyBundle = await WalletStore.loadSessionKeys(identityId);
            if (!keyBundle || !keyBundle.signingKey) {
                throw new Error('The wallet signing session is locked or expired. Unlock the wallet to create the signed card payload.');
            }

            const payload = { identityId };
            const alias = WalletStore.cleanText(w.profile && w.profile.nickname, 80);
            if (alias) payload.alias = alias;

            const avatarUrl = WalletStore.sanitizeAvatarUrl(w.profile && w.profile.avatar);
            if (avatarUrl) {
                payload.avatarHash = await hashStoredAvatar(avatarUrl);
            }
            payload.issuedAt = new Date().toISOString();

            const signedPayload = JSON.stringify(payload);
            const signature = await AuthChainClient.signPayload(keyBundle.signingKey, signedPayload);
            const qrText = JSON.stringify({ payload, signature });
            const qr = WalletStore.generateQrSvg(qrText, 4);

            if (nonce !== cardPayloadRenderNonce) return null;
            const currentWallet = WalletStore.loadWallet();
            const currentIdentityId = String(currentWallet.identity && currentWallet.identity.id || '').trim();
            if (currentIdentityId !== identityId) return null;

            const savedRecord = await WalletStore.saveCardPayload({
                payload,
                signature,
                svg: qr.svg,
                dataUrl: qr.dataUrl,
                moduleCount: qr.moduleCount,
                version: qr.version,
                createdAt: Date.now()
            });
            renderIdentityCardBack(savedRecord);
            return savedRecord;
        } catch (error) {
            if (nonce === cardPayloadRenderNonce) {
                console.warn('[AuthChainJS] Could not initialize the signed identity-card payload:', error);
                renderIdentityCardBack(null);
            }
            return null;
        }
    }

    /**
     * Open the fullscreen QR code scanner dialog for the current identity.
     */
    function openQrFullscreen() {
        const w = WalletStore.loadWallet();
        if (!w.identity || !w.identity.id || !activeQrRecord || !activeQrRecord.dataUrl) return;
        const alias = (w.profile && w.profile.nickname) || 'AuthChainJS Chat';
        qrFullscreenTitle.textContent = alias;
        renderAvatar(qrFullscreenAvatar, w.profile && w.profile.avatar, alias);
        qrFullscreenImg.src = activeQrRecord.dataUrl;
        qrFullscreenId.textContent = formatCardId(w.identity.id);
        qrFullscreenFeedback.textContent = '';
        if (typeof qrFullscreenDialog.showModal === 'function') {
            if (!qrFullscreenDialog.open) qrFullscreenDialog.showModal();
        } else {
            qrFullscreenDialog.setAttribute('open', '');
        }
    }

    /**
     * Close the fullscreen QR code dialog.
     */
    function closeQrFullscreen() {
        if (typeof qrFullscreenDialog.close === 'function') {
            if (qrFullscreenDialog.open) qrFullscreenDialog.close();
        } else {
            qrFullscreenDialog.removeAttribute('open');
        }
    }

    btnCardQr.addEventListener('click', (e) => {
        e.stopPropagation();
        openQrFullscreen();
    });
    document.getElementById('qrFullscreenCloseBtn').addEventListener('click', closeQrFullscreen);
    document.getElementById('qrFullscreenDoneBtn').addEventListener('click', closeQrFullscreen);
    qrFullscreenDialog.addEventListener('click', (e) => {
        if (e.target === qrFullscreenDialog) closeQrFullscreen();
    });
    document.getElementById('qrFullscreenCopyBtn').addEventListener('click', async () => {
        if (!activeQrRecord || !activeQrRecord.url) return;
        try {
            await navigator.clipboard.writeText(activeQrRecord.url);
            flash(qrFullscreenFeedback, 'Invite link copied');
        } catch (_) {
            flash(qrFullscreenFeedback, 'Could not copy link');
        }
    });

    let walletViewRenderNonce = 0;

    /**
     * Render the wallet page according to the current identity, session, and profile state.
     */
    function renderWalletView() {
        const nonce = ++walletViewRenderNonce;
        const w = WalletStore.loadWallet();
        const hasWallet = Boolean(w.identity && w.identity.id && w.encryptedPrivateKey);
        const unlockGate = document.getElementById('walletUnlockGate');
        const activeWalletView = document.getElementById('activeWalletView');
        const createWalletView = document.getElementById('createWalletView');

        createWalletView.hidden = hasWallet;
        activeWalletView.hidden = true;
        unlockGate.hidden = true;
        const walletApp = document.getElementById('walletApp');
        if (hasWallet) {
            if (!document.getElementById('sectionProfile').hidden
                    || !document.getElementById('sectionSettings').hidden) {
                showSection('wallet');
            }
            walletApp.classList.add('wallet-is-locked');
        } else {
            walletApp.classList.remove('wallet-is-locked');
        }
        document.getElementById('navProfile').hidden = !hasWallet;
        if (!hasWallet && document.getElementById('sectionProfile').hidden === false) {
            showSection('wallet');
        }

        if (!hasWallet) {
            document.getElementById('headerIdentityMeta').textContent = 'No identity';
            renderAvatar(document.getElementById('createAvatarBox'), pendingAvatarDataUrl, createAliasInput.value || 'Avatar');
            resetCardQrDisplay();
            cardPayloadRenderNonce++;
            renderIdentityCardBack(null);
            return;
        }

        const identityId = String(w.identity.id || '').trim();
        const name = w.profile.nickname || '';
        document.getElementById('headerIdentityMeta').textContent = `Block #${w.identity.block} · ${w.identity.id.slice(0, 12)}...`;

        /**
         * Display the wallet unlock gate and hide protected wallet content.

         */
        const showUnlockGate = () => {
            if (nonce !== walletViewRenderNonce) return;
            if (profileSaveTimer !== null) {
                clearTimeout(profileSaveTimer);
                profileSaveTimer = null;
            }
            document.getElementById('walletAliasInput').value = '';
            document.getElementById('walletBioInput').value = '';
            document.getElementById('walletPublicEmailInput').value = '';
            document.getElementById('walletLinkWebsite').value = '';
            document.getElementById('walletLinkGithub').value = '';
            document.getElementById('profileSocialFields').textContent = '';
            document.getElementById('profileFeedback').textContent = '';
            document.querySelectorAll('dialog[open]').forEach((dialog) => dialog.close());
            activeWalletView.hidden = true;
            document.getElementById('walletApp').classList.add('wallet-is-locked');
            unlockGate.hidden = false;
            walletUnlockButton.disabled = false;
            document.getElementById('walletUnlockIdentityName').textContent = name || 'Your identity';
            renderAvatar(document.getElementById('walletUnlockAvatar'), w.profile.avatar, name || 'Avatar');
            document.getElementById('walletUnlockPassphrase').value = '';
            setWalletUnlockNotice('', '');
            resetWalletPassphraseVisibility();
            cardPayloadRenderNonce++;
            renderIdentityCardBack(null);
        };

        Promise.resolve(
            typeof WalletStore.loadSessionKeys === 'function'
                ? WalletStore.loadSessionKeys(identityId).catch(() => null)
                : null
        ).then((bundle) => {
            if (nonce !== walletViewRenderNonce) return;
            const sessionUnlocked = Boolean(bundle && bundle.signingKey && bundle.privateKeyJwk);
            if (!sessionUnlocked) {
                showUnlockGate();
                return;
            }

            unlockGate.hidden = true;
            document.getElementById('walletApp').classList.remove('wallet-is-locked');
            activeWalletView.hidden = false;
            const links = w.profile.links || {};
            document.getElementById('walletIdDisplay').textContent = formatCardId(w.identity.id);
            if (document.activeElement !== aliasInput) aliasInput.value = name;
            if (document.activeElement !== bioInput) bioInput.value = w.profile.bio || '';
            if (document.activeElement !== publicEmailInput) publicEmailInput.value = w.profile.publicEmail || '';
            if (document.activeElement !== websiteInput) websiteInput.value = links.website || '';
            if (document.activeElement !== githubInput) githubInput.value = String(links.github || '').replace(/^https?:\/\/github\.com\//i, '').replace(/\/$/, '');
            if (!socialFieldsEl.contains(document.activeElement)) {
                socialFieldsEl.textContent = '';
                const values = [links.social || '', ...(Array.isArray(links.socials) ? links.socials : [])];
                (values.length ? values : ['']).forEach(value => addSocialField(value));
            }
            renderAvatar(document.getElementById('walletAvatarBox'), w.profile.avatar, name || 'Avatar');
            loadCreatedAt(w);
            ensureCardQrCode(w);
            ensureIdentityCardBackPayload(w);
        });
    }

    const walletSessionSyncChannel = typeof BroadcastChannel !== 'undefined'
        ? new BroadcastChannel('authchain_messenger_sync')
        : null;

    if (walletSessionSyncChannel) {
        walletSessionSyncChannel.addEventListener('message', (event) => {
            const data = event && event.data;
            if (!data || (data.type !== 'session-locked' && data.type !== 'session-unlocked')) return;
            const wallet = WalletStore.loadWallet();
            const identityId = String(wallet.identity && wallet.identity.id || '').trim();
            if (identityId && data.identityId !== identityId) return;
            if (!identityId && data.type !== 'session-locked') return;
            renderWalletView();
        });
    }

    window.addEventListener('pageshow', () => {
        renderWalletView();
    });

    window.addEventListener('focus', () => {
        renderWalletView();
    });

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            renderWalletView();
        }
    });

    const walletUnlockPassphrase = document.getElementById('walletUnlockPassphrase');
    const walletUnlockButton = document.getElementById('btnUnlockWallet');

    /**
     * Display a status message within the wallet unlock interface.
     * @param {*} message - message value.
     * @param {*} kind - kind value.
     */
    function setWalletUnlockNotice(message, kind) {
        const notice = document.getElementById('walletUnlockNotice');
        notice.textContent = message;
        notice.className = `wallet-session-notice${kind ? ` is-${kind}` : ''}`;
        notice.hidden = !message;
    }

    const resetWalletPassphraseVisibility = wirePasswordEye(
        walletUnlockPassphrase,
        document.getElementById('btnToggleWalletPass')
    );

    walletUnlockButton.disabled = false;

    document.getElementById('walletUnlockForm').addEventListener('submit', async (event) => {
        event.preventDefault();
        const passphrase = walletUnlockPassphrase.value;
        if (!WalletStore.isValidPassphrase(passphrase)) {
            setWalletUnlockNotice('Use between 6 and 256 characters.', 'error');
            walletUnlockPassphrase.focus();
            return;
        }

        const wallet = WalletStore.loadWallet();
        if (!wallet.identity || !wallet.identity.id || !wallet.encryptedPrivateKey) {
            setWalletUnlockNotice('No wallet is available to unlock.', 'error');
            return;
        }

        walletUnlockButton.disabled = true;
        setWalletUnlockNotice('', '');
        try {
            const bundle = await AuthChainClient.unlockKeyBundle(wallet.encryptedPrivateKey, passphrase);
            WalletStore.resetPassphraseFailures(wallet.identity.id);
            const saved = typeof WalletStore.saveSessionKeys === 'function'
                ? await WalletStore.saveSessionKeys(wallet.identity.id, bundle)
                : false;
            if (saved !== true) {
                throw new Error('The wallet session could not be saved. Please try again.');
            }

            walletUnlockPassphrase.value = '';
            resetWalletPassphraseVisibility();
            setWalletUnlockNotice('', '');
            renderWalletView();
        } catch (error) {
            setWalletUnlockNotice(
                error && error.message === 'The wallet session could not be saved. Please try again.'
                    ? error.message
                    : 'Incorrect passphrase or connection error.',
                'error'
            );
            walletUnlockButton.disabled = false;
            walletUnlockPassphrase.focus();
        }
    });

    // The active identity card flips when tapped, except when an interactive control is used.
    const activeCard = document.getElementById('activeCard');
    /**
     * Toggle the active identity card between its front and back faces.

     */
    const flipActiveCard = () => {
        const flipped = activeCard.classList.toggle('is-flipped');
        activeCard.setAttribute('aria-pressed', String(flipped));
    };

    activeCard.addEventListener('click', (e) => {
        if (e.target.closest('button, a, input, textarea, select, label, [contenteditable="true"]')) return;
        flipActiveCard();
    });

    activeCard.addEventListener('keydown', (e) => {
        if (e.target !== activeCard || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        flipActiveCard();
    });

    /**
     * Open a print-ready A4 document containing the vertical front and back
     * of the active identity card at its exact physical dimensions.
     */
    document.getElementById('btnPrintIdentityCard').addEventListener('click', async () => {
        const printWindow = window.open('', '_blank');
        if (!printWindow) {
            showNotice('Allow pop-ups to print the identity card.', 'error');
            return;
        }

        try {
            const wallet = WalletStore.loadWallet();
            const identityId = String(wallet.identity && wallet.identity.id || '').trim();
            if (!WalletStore.isValidPeerKey(identityId)) {
                printWindow.close();
                showNotice('No active identity is available to print.', 'error');
                return;
            }

            const inviteUrl = buildChatInviteUrl(identityId);
            const inviteQrRecord = await WalletStore.getOrCreateWalletQrCode(identityId, inviteUrl);
            if (!inviteQrRecord || typeof inviteQrRecord.dataUrl !== 'string' || !inviteQrRecord.dataUrl) {
                throw new Error('The chat invitation QR code is not available. Unlock the wallet and try again.');
            }

            let cardPayload = await WalletStore.getCardPayload();
            if (!cardPayload || !cardPayload.payload || cardPayload.payload.identityId !== identityId
                    || typeof cardPayload.dataUrl !== 'string') {
                await ensureIdentityCardBackPayload(wallet);
                cardPayload = await WalletStore.getCardPayload();
            }
            if (!cardPayload || !cardPayload.payload || cardPayload.payload.identityId !== identityId
                    || typeof cardPayload.dataUrl !== 'string') {
                throw new Error('The signed identity QR code is not available. Unlock the wallet and try again.');
            }

            const alias = WalletStore.cleanText(wallet.profile && wallet.profile.nickname, 80) || 'Sovereign identity';
            const avatar = WalletStore.sanitizeAvatarUrl(wallet.profile && wallet.profile.avatar || '');
            const avatarUrl = new URL(avatar || './assets/wallet-avatar.svg', window.location.href).href;
            const logoUrl = new URL('./assets/authchainjs.webp', window.location.href).href;
            const createdAt = document.getElementById('walletCreatedAt').textContent.trim();
            const formattedId = formatCardId(identityId);
            /**
             * Escape HTML-sensitive characters before inserting untrusted text into an HTML string.
             * @param {*} value - value value.
             */
            const escapeHtml = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (char) => ({
                '&': '&amp;',
                '<': '&lt;',
                '>': '&gt;',
                '"': '&quot;',
                "'": '&#39;'
            })[char]);

            if (!avatar) {
                showNotice('This card has no avatar. You can add one to personalize the printed card.', 'error');
            }

            const printCssUrl = new URL('css/print.css', window.location.href).href;
            const documentHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AuthChainJS identity card</title>
<base href="${escapeHtml(window.location.href)}">
<link rel="stylesheet" href="${escapeHtml(printCssUrl)}">
</head>
<body>
<div class="screen-note">Print the single A4 sheet at 100% scale. Cut out both sides and place them back-to-back.</div>
<section class="print-page">
    <div class="cut-layout">
        <div class="cut-area">
            <article class="card front">
                <div class="front-head"><span>Your Sovereign Identity</span><img src="${escapeHtml(logoUrl)}" alt="AuthChainJS"></div>
                <img class="avatar" src="${escapeHtml(avatarUrl)}" alt="Identity avatar">
                <div class="alias">${escapeHtml(alias)}</div>
                <img class="front-invite-qr" src="${escapeHtml(inviteQrRecord.dataUrl)}" alt="Chat invitation QR code">
                <div class="front-foot">
                    <div class="created">${escapeHtml(createdAt || 'Date unavailable')}</div>
                    <div class="identity-id">${escapeHtml(formattedId)}</div>
                </div>
            </article>
        </div>
        <div class="cut-area">
            <article class="card back">
                <div class="back-head">
                    <span class="back-eyebrow">AUTHCHAINJS</span>
                    <span class="back-title">Sovereign identity</span>
                </div>
                <img class="back-qr" src="${escapeHtml(cardPayload.dataUrl)}" alt="Signed identity QR code">
                <div class="back-foot">Digitally signed identity payload</div>
            </article>
        </div>
    </div>
</section>
</body>
</html>`;

            printWindow.document.open();
            printWindow.document.write(documentHtml);
            printWindow.document.close();

            await Promise.all(Array.from(printWindow.document.images).map((image) => {
                if (typeof image.decode === 'function') return image.decode().catch(() => {});
                if (image.complete) return Promise.resolve();
                return new Promise((resolve) => {
                    image.addEventListener('load', resolve, { once: true });
                    image.addEventListener('error', resolve, { once: true });
                });
            }));
            const printStylesheet = printWindow.document.querySelector('link[rel="stylesheet"]');
            await new Promise((resolve, reject) => {
                if (!printStylesheet || printStylesheet.sheet) {
                    resolve();
                    return;
                }
                printStylesheet.addEventListener('load', resolve, { once: true });
                printStylesheet.addEventListener('error', () => reject(new Error('The print stylesheet could not be loaded.')), { once: true });
            });
            printWindow.focus();
            window.setTimeout(() => printWindow.print(), 250);
        } catch (error) {
            printWindow.close();
            showNotice(error && error.message ? error.message : 'Could not prepare the identity card for printing.', 'error');
        }
    });

    const createPassInput = document.getElementById('newPassphrase');
    const createPassHint = document.getElementById('newPassphraseHint');
    createPassInput.addEventListener('input', () => {
        const value = createPassInput.value;
        createPassHint.dataset.state = !value
            ? 'neutral'
            : (WalletStore.isValidPassphrase(value) ? 'valid' : 'invalid');
    });

    document.getElementById('createWalletForm').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const btn = document.getElementById('btnCreateWallet');
        const nickname = WalletStore.cleanText(createAliasInput.value, 80);
        const passInput = document.getElementById('newPassphrase');
        const passphrase = passInput.value;

        if (!WalletStore.isValidPassphrase(passphrase)) {
            showNotice('Use between 6 and 256 characters.', 'error');
            passInput.focus();
            return;
        }

        btn.disabled = true;
        showNotice('Creating your wallet...', 'info');
        try {
            const activeNode = await WalletStore.resolveNodeUrl();
            const gen = await AuthChainClient.generateKeyPair({ passphrase });
            const client = new AuthChainClient({ serverUrl: activeNode });

            showNotice('Registering your identity on the network...', 'info');
            const reg = await client.registerPublicKey({
                x: gen.x,
                y: gen.y,
                privateKey: gen.keyPair.privateKey
            });

            const wallet = WalletStore.loadWallet();
            const canonicalId = `${reg.x}.${reg.y}`;
            wallet.identity = { id: canonicalId, block: reg.block, x: reg.x, y: reg.y };
            wallet.encryptedPrivateKey = gen.encryptedPrivateKey;
            wallet.profile.nickname = nickname;
            if (pendingAvatarDataUrl) {
                wallet.profile.avatar = WalletStore.sanitizeAvatarUrl(pendingAvatarDataUrl);
            }
            WalletStore.saveWallet(wallet);
            if (typeof WalletStore.saveSessionKeys === 'function') {
                await WalletStore.saveSessionKeys(canonicalId, {
                    signingKey: gen.keyPair.privateKey,
                    privateKeyJwk: gen.privateKeyJwk,
                    x: gen.x,
                    y: gen.y
                }).catch(() => {});
            }
            if (typeof WalletStore.getOrCreateWalletQrCode === 'function') {
                await WalletStore.getOrCreateWalletQrCode(canonicalId, buildChatInviteUrl(canonicalId)).catch(() => {});
            }

            passInput.value = '';
            resetPassphraseVisibility();
            pendingAvatarDataUrl = '';
            showNotice('Wallet created and activated successfully.', 'ok');
            renderWalletView();
            refreshNetworkInfo();
        } catch (err) {
            showNotice(err.message || 'Could not create the wallet at this time.', 'error');
        } finally {
            btn.disabled = false;
        }
    });

    // ----- Settings -----
    const sessionDurationRange = document.getElementById('sessionDurationRange');
    const sessionDurationValue = document.getElementById('sessionDurationValue');
    const changePasswordForm = document.getElementById('changePasswordForm');
    const currentWalletPassphrase = document.getElementById('currentWalletPassphrase');
    const currentWalletPassphraseError = document.getElementById('currentWalletPassphraseError');
    const newWalletPassphraseFields = document.getElementById('newWalletPassphraseFields');
    const newWalletPassphrase = document.getElementById('newWalletPassphrase');
    const confirmWalletPassphrase = document.getElementById('confirmWalletPassphrase');
    const newWalletPassphraseError = document.getElementById('newWalletPassphraseError');
    const confirmWalletPassphraseError = document.getElementById('confirmWalletPassphraseError');
    const verifyCurrentWalletPassphraseButton = document.getElementById('btnVerifyCurrentWalletPassphrase');
    const changeWalletPassphraseButton = document.getElementById('btnChangeWalletPassphrase');
    let currentPassphraseVerified = false;

    /**
     * Render the wallet settings view using the current persisted session and security settings.

     */
    function renderSettings() {
        const wallet = WalletStore.loadWallet();
        const hours = [6, 12, 48].includes(Number(wallet.settings.sessionDurationHours))
            ? Number(wallet.settings.sessionDurationHours)
            : 12;
        sessionDurationRange.value = hours === 6 ? '0' : (hours === 12 ? '1' : '7');
        sessionDurationValue.textContent = `${hours} hours`;
        const hasWallet = Boolean(wallet.identity && wallet.identity.id && wallet.encryptedPrivateKey);
        sessionDurationRange.disabled = !hasWallet;
        verifyCurrentWalletPassphraseButton.disabled = !hasWallet;
        document.getElementById('btnExportBackup').disabled = !hasWallet;
        resetChangePasswordForm();
        renderLastWalletExport(wallet.settings.lastExport);
    }

    /**
     * Clear the password-change form and reset its validation and verification state.

     */
    function resetChangePasswordForm() {
        currentPassphraseVerified = false;
        currentWalletPassphrase.disabled = false;
        currentWalletPassphrase.value = '';
        newWalletPassphrase.value = '';
        confirmWalletPassphrase.value = '';
        newWalletPassphraseFields.hidden = true;
        verifyCurrentWalletPassphraseButton.hidden = false;
        currentWalletPassphraseError.hidden = true;
        currentWalletPassphraseError.textContent = '';
        newWalletPassphraseError.hidden = true;
        newWalletPassphraseError.textContent = '';
        confirmWalletPassphraseError.hidden = true;
        confirmWalletPassphraseError.textContent = '';
        resetCurrentWalletPassVisibility();
        resetNewWalletPassVisibility();
        resetConfirmWalletPassVisibility();
    }

    /**
     * Set or clear the validation error displayed for a wallet settings field.
     * @param {*} element - element value.
     * @param {*} message - message value.
     */
    function setSettingsFieldError(element, message) {
        element.textContent = message;
        element.hidden = !message;
    }

    /**
     * Render the metadata for the most recent wallet export, or the empty state when absent.
     * @param {*} record - record value.
     */
    function renderLastWalletExport(record) {
        const value = document.getElementById('lastWalletExportValue');
        const file = document.getElementById('lastWalletExportFile');
        if (!record || !record.exportedAt || !record.fileName) {
            value.textContent = 'No export recorded on this browser.';
            file.hidden = true;
            file.textContent = '';
            return;
        }
        const date = new Date(record.exportedAt);
        value.textContent = Number.isNaN(date.getTime())
            ? 'Export date unavailable.'
            : date.toLocaleString();
        file.textContent = record.fileName;
        file.hidden = false;
    }

    /**
     * Return the session duration selected by the wallet settings control.

     */
    function selectedSessionDuration() {
        const raw = Number(sessionDurationRange.value);
        const selectedIndex = [0, 1, 7].reduce((closest, candidate) =>
            Math.abs(candidate - raw) < Math.abs(closest - raw) ? candidate : closest, 0);
        sessionDurationRange.value = String(selectedIndex);
        return {
            index: selectedIndex,
            hours: selectedIndex === 0 ? 6 : (selectedIndex === 1 ? 12 : 48)
        };
    }

    sessionDurationRange.addEventListener('input', () => {
        const selected = selectedSessionDuration();
        sessionDurationValue.textContent = `${selected.hours} hours`;
    });

    sessionDurationRange.addEventListener('change', async () => {
        if (!await requireWalletSession()) return;
        const selected = selectedSessionDuration();
        const wallet = WalletStore.loadWallet();
        wallet.settings.sessionDurationHours = selected.hours;
        WalletStore.saveWallet(wallet);
        if (wallet.identity && wallet.identity.id) {
            await WalletStore.renewSessionExpiry(wallet.identity.id, selected.hours).catch(() => {});
        }
        sessionDurationValue.textContent = `${selected.hours} hours`;
    });

    const resetCurrentWalletPassVisibility = wirePasswordEye(
        currentWalletPassphrase,
        document.getElementById('btnToggleCurrentWalletPass')
    );
    const resetNewWalletPassVisibility = wirePasswordEye(
        newWalletPassphrase,
        document.getElementById('btnToggleNewWalletPass')
    );
    const resetConfirmWalletPassVisibility = wirePasswordEye(
        confirmWalletPassphrase,
        document.getElementById('btnToggleConfirmWalletPass')
    );

    verifyCurrentWalletPassphraseButton.addEventListener('click', async () => {
        if (!await requireWalletSession()) return;
        const passphrase = currentWalletPassphrase.value;
        if (!WalletStore.isValidPassphrase(passphrase)) {
            setSettingsFieldError(currentWalletPassphraseError, 'Use between 6 and 256 characters. After 3 incorrect attempts, the session will be locked.');
            currentWalletPassphrase.focus();
            return;
        }
        const wallet = WalletStore.loadWallet();
        verifyCurrentWalletPassphraseButton.disabled = true;
        try {
            await AuthChainClient.unlockKeyBundle(wallet.encryptedPrivateKey, passphrase);
            WalletStore.resetPassphraseFailures(wallet.identity.id);
            currentPassphraseVerified = true;
            currentWalletPassphrase.disabled = true;
            setSettingsFieldError(currentWalletPassphraseError, '');
            verifyCurrentWalletPassphraseButton.hidden = true;
            newWalletPassphraseFields.hidden = false;
            newWalletPassphrase.focus();
        } catch (_) {
            const attempts = WalletStore.recordPassphraseFailure(wallet.identity.id);
            const remaining = Math.max(0, 3 - attempts);
            if (attempts >= 3) {
                setSettingsFieldError(currentWalletPassphraseError, 'Three incorrect attempts. The wallet session is being locked.');
                await WalletStore.clearSessionKeys();
                WalletStore.resetPassphraseFailures(wallet.identity.id);
                renderWalletView();
                return;
            }
            setSettingsFieldError(
                currentWalletPassphraseError,
                `Incorrect password. ${remaining} ${remaining === 1 ? 'attempt' : 'attempts'} remaining before the session is locked.`
            );
            currentWalletPassphrase.focus();
        } finally {
            verifyCurrentWalletPassphraseButton.disabled = false;
        }
    });

    changePasswordForm.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (!currentPassphraseVerified || !await requireWalletSession()) return;
        const newPass = newWalletPassphrase.value;
        const confirmPass = confirmWalletPassphrase.value;
        if (!newPass) {
            setSettingsFieldError(newWalletPassphraseError, '');
            setSettingsFieldError(confirmWalletPassphraseError, 'Enter the new password above first.');
            newWalletPassphrase.focus();
            return;
        }
        if (!WalletStore.isValidPassphrase(newPass)) {
            setSettingsFieldError(newWalletPassphraseError, 'Use between 6 and 256 characters.');
            newWalletPassphrase.focus();
            return;
        }
        setSettingsFieldError(newWalletPassphraseError, '');
        if (!confirmPass || confirmPass !== newPass) {
            setSettingsFieldError(confirmWalletPassphraseError, confirmPass
                ? 'The passwords do not match.'
                : 'Confirm the new password.');
            confirmWalletPassphrase.focus();
            return;
        }
        if (!WalletStore.isValidPassphrase(confirmPass)) {
            setSettingsFieldError(confirmWalletPassphraseError, 'Use between 6 and 256 characters.');
            confirmWalletPassphrase.focus();
            return;
        }
        setSettingsFieldError(confirmWalletPassphraseError, '');
        changeWalletPassphraseButton.disabled = true;
        try {
            const wallet = WalletStore.loadWallet();
            const encryptedPrivateKey = await AuthChainClient.reencryptPrivateKey(
                wallet.encryptedPrivateKey,
                currentWalletPassphrase.value,
                newPass
            );
            wallet.encryptedPrivateKey = encryptedPrivateKey;
            WalletStore.saveWallet(wallet);
            resetChangePasswordForm();
            showNotice('Wallet password updated successfully.', 'ok');
        } catch (error) {
            showNotice(error.message || 'Could not change the wallet password.', 'error');
        } finally {
            changeWalletPassphraseButton.disabled = false;
        }
    });

    document.getElementById('btnExportBackup').addEventListener('click', async () => {
        if (!await requireWalletSession()) return;
        const wallet = WalletStore.loadWallet();
        if (!wallet.identity || !wallet.encryptedPrivateKey) return;
        const alias = WalletStore.cleanText(wallet.profile && wallet.profile.nickname, 80) || 'anonymous';
        const safeAlias = WalletStore.sanitizeFileName(alias, 'anonymous');
        const fileName = `authchain-wallet-${safeAlias}-${wallet.identity.id.slice(0, 8)}.json`;
        const blob = new Blob([JSON.stringify(wallet, null, 2)], { type: 'application/json' });
        const anchor = document.createElement('a');
        const blobUrl = URL.createObjectURL(blob);
        anchor.href = blobUrl;
        anchor.download = fileName;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
        wallet.settings.lastExport = {
            fileName,
            exportedAt: new Date().toISOString()
        };
        WalletStore.saveWallet(wallet);
        renderLastWalletExport(wallet.settings.lastExport);
        showNotice('Backup export was initiated by the browser. Keep the file and your password in a safe place.', 'ok');
    });

    const importInput = document.getElementById('walletImportInput');
    const importButton = document.getElementById('btnImportWallet');
    const importPassphraseDialog = document.getElementById('importWalletPassphraseDialog');
    const importPassphraseForm = document.getElementById('importWalletPassphraseForm');
    const importPassphraseInput = document.getElementById('importWalletPassphrase');
    const importPassphraseError = document.getElementById('importWalletPassphraseError');

    /**
     * Ask for the backup passphrase before changing any locally stored wallet data.
     * @returns {Promise<string|null>} Passphrase, or null when the dialog is cancelled.
     */
    function requestImportPassphrase() {
        return new Promise((resolve) => {
            importPassphraseInput.value = '';
            importPassphraseDialog.returnValue = '';
            importPassphraseError.hidden = true;
            importPassphraseError.textContent = '';

            const onClose = () => {
                const passphrase = importPassphraseDialog.returnValue === 'verify'
                    ? importPassphraseInput.value
                    : null;
                importPassphraseInput.value = '';
                resolve(passphrase);
            };

            importPassphraseDialog.addEventListener('close', onClose, { once: true });
            importPassphraseDialog.showModal();
            importPassphraseInput.focus();
        });
    }

    importPassphraseForm.addEventListener('submit', (event) => {
        event.preventDefault();
        if (!WalletStore.isValidPassphrase(importPassphraseInput.value)) {
            importPassphraseError.textContent = 'Use between 6 and 256 characters.';
            importPassphraseError.hidden = false;
            importPassphraseInput.focus();
            return;
        }
        importPassphraseDialog.close('verify');
    });

    document.getElementById('btnCloseImportWalletPassphrase').addEventListener('click', () => {
        importPassphraseDialog.close('cancel');
    });
    document.getElementById('btnCancelImportWalletPassphrase').addEventListener('click', () => {
        importPassphraseDialog.close('cancel');
    });

    importButton.addEventListener('click', async () => {
        if (!await requireWalletSession(true)) return;
        importInput.click();
    });

    importInput.addEventListener('change', async (event) => {
        const file = event.target.files && event.target.files[0];
        event.target.value = '';
        if (!file) return;

        try {
            if (!await requireWalletSession(true)) return;
            const fileText = await file.text();
            if (!await requireWalletSession(true)) return;

            const parsed = JSON.parse(fileText);
            const normalized = WalletStore.normalizeWallet(parsed);
            if (!normalized || !normalized.identity || !normalized.encryptedPrivateKey) {
                throw new Error('Invalid backup file.');
            }

            const passphrase = await requestImportPassphrase();
            if (passphrase === null) return;

            importButton.disabled = true;
            showNotice('Verifying wallet...', 'info');

            try {
                const bundle = await AuthChainClient.unlockKeyBundle(
                    normalized.encryptedPrivateKey,
                    passphrase
                );

                if (bundle.x !== normalized.identity.x || bundle.y !== normalized.identity.y) {
                    throw new Error('Wallet key does not match the backup identity.');
                }

                const activeNodeUrl = WalletStore.sanitizeNodeUrl(
                    WalletStore.getActiveNodeUrl() ||
                    document.getElementById('netNodeText').textContent ||
                    WalletStore.DEFAULT_BACKBONE_URL
                );
                const storedBackbones = typeof WalletStore.backbones?.list === 'function'
                    ? await WalletStore.backbones.list().catch(() => [])
                    : [];
                const candidates = [];
                const addCandidate = (rawUrl) => {
                    const url = WalletStore.sanitizeNodeUrl(rawUrl);
                    if (url && !candidates.includes(url)) candidates.push(url);
                };

                addCandidate(activeNodeUrl || WalletStore.DEFAULT_BACKBONE_URL);
                storedBackbones.forEach((backbone) => addCandidate(backbone && backbone.url));

                let authenticated = false;
                for (const serverUrl of candidates) {
                    try {
                        const client = new AuthChainClient({ serverUrl });
                        const result = await client.loginWithBlockchain({
                            id: normalized.identity.id,
                            block: normalized.identity.block,
                            x: normalized.identity.x,
                            y: normalized.identity.y,
                            privateKey: bundle.signingKey
                        });

                        const matchesBackup = result
                            && result.authenticated === true
                            && Number(result.block) === Number(normalized.identity.block)
                            && result.publicKey
                            && result.publicKey.x === normalized.identity.x
                            && result.publicKey.y === normalized.identity.y;

                        if (matchesBackup) {
                            authenticated = true;
                            break;
                        }
                    } catch (_) {
                        // Try the next saved backbone when this node cannot complete authentication.
                    }
                }

                if (!authenticated) {
                    throw new Error('Falha ao verificar a carteira.');
                }

                if (!await requireWalletSession(true)) return;

                if (typeof WalletStore.clearWalletQrCode === 'function') {
                    await WalletStore.clearWalletQrCode().catch(() => {});
                }
                if (typeof WalletStore.clearSessionKeys === 'function') {
                    await WalletStore.clearSessionKeys().catch(() => {});
                }

                normalized.settings.lastExport = null;
                WalletStore.resetPassphraseFailures(normalized.identity.id);
                WalletStore.saveWallet(normalized);

                if (typeof WalletStore.saveSessionKeys === 'function') {
                    await WalletStore.saveSessionKeys(normalized.identity.id, bundle).catch(() => false);
                }

                pendingAvatarDataUrl = '';
                resetCardQrDisplay();
                renderWalletView();
                showNotice('Wallet imported successfully.', 'ok');
            } catch (_) {
                showNotice('Falha ao verificar a carteira.', 'error');
            } finally {
                importButton.disabled = false;
            }
        } catch (error) {
            showNotice(error.message || 'Could not import the file.', 'error');
        }
    });

    const clearWalletDialog = document.getElementById('clearWalletDialog');
    const clearWalletDialogError = document.getElementById('clearWalletDialogError');
    const confirmClearWalletButton = document.getElementById('btnConfirmClearWallet');

    document.getElementById('btnWipeWallet').addEventListener('click', async () => {
        if (!await requireWalletSession()) return;
        clearWalletDialogError.hidden = true;
        clearWalletDialogError.textContent = '';
        clearWalletDialog.showModal();
    });
    document.getElementById('btnCloseClearWalletDialog').addEventListener('click', () => clearWalletDialog.close());
    document.getElementById('btnCancelClearWallet').addEventListener('click', () => clearWalletDialog.close());

    confirmClearWalletButton.addEventListener('click', async () => {
        if (!await requireWalletSession()) {
            clearWalletDialog.close();
            return;
        }
        confirmClearWalletButton.disabled = true;
        clearWalletDialogError.hidden = true;
        clearWalletDialogError.textContent = '';
        try {
            await WalletStore.clearStorage();
            clearWalletDialog.close();
            showNotice('Wallet removed from this browser.', 'info');
            renderWalletView();
        } catch (error) {
            clearWalletDialogError.textContent = error.message || 'Could not clear wallet storage.';
            clearWalletDialogError.hidden = false;
        } finally {
            confirmClearWalletButton.disabled = false;
        }
    });

    const hostRevokeDialog = document.getElementById('hostRevokeDialog');
    const hostRevokeOrigin = document.getElementById('hostRevokeOrigin');
    const hostRevokeDialogError = document.getElementById('hostRevokeDialogError');
    const confirmHostRevokeButton = document.getElementById('btnConfirmHostRevoke');
    let pendingHostRevocationOrigin = '';

    /**
     * Open the confirmation dialog for revoking a host's wallet authorization.
     * @param {*} origin - origin value.
     */
    async function openHostRevokeDialog(origin) {
        if (!await requireWalletSession()) return;
        pendingHostRevocationOrigin = origin;
        hostRevokeOrigin.textContent = origin;
        hostRevokeDialogError.hidden = true;
        hostRevokeDialogError.textContent = '';
        hostRevokeDialog.showModal();
    }

    /**
     * Close the host-authorization revocation confirmation dialog.

     */
    function closeHostRevokeDialog() {
        if (hostRevokeDialog.open) hostRevokeDialog.close();
        pendingHostRevocationOrigin = '';
    }

    document.getElementById('btnCloseHostRevokeDialog').addEventListener('click', closeHostRevokeDialog);
    document.getElementById('btnCancelHostRevoke').addEventListener('click', closeHostRevokeDialog);
    hostRevokeDialog.addEventListener('cancel', event => {
        event.preventDefault();
        closeHostRevokeDialog();
    });
    hostRevokeDialog.addEventListener('click', event => {
        if (event.target === hostRevokeDialog) closeHostRevokeDialog();
    });

    confirmHostRevokeButton.addEventListener('click', async () => {
        if (!pendingHostRevocationOrigin) return;
        if (!await requireWalletSession()) {
            closeHostRevokeDialog();
            return;
        }
        confirmHostRevokeButton.disabled = true;
        hostRevokeDialogError.hidden = true;
        hostRevokeDialogError.textContent = '';
        try {
            WalletStore.revokeHostAuthorization(WalletStore.loadWallet(), pendingHostRevocationOrigin);
            closeHostRevokeDialog();
            renderHosts();
            showNotice('Host authorization revoked successfully.', 'ok');
        } catch (error) {
            hostRevokeDialogError.textContent = error.message || 'Could not revoke this host authorization.';
            hostRevokeDialogError.hidden = false;
        } finally {
            confirmHostRevokeButton.disabled = false;
        }
    });

    // ----- Network -----
    let networkSwitchInProgress = false;
    let networkRefreshSeq = 0;
    let activeSignalingVerifier = null;
    let activeSignalingSocket = null;

    /**
     * Close any in-progress signaling verification or authenticated verifier.
     * @returns {void}
     */
    function closeActiveSignalingVerifier() {
        if (activeSignalingSocket) {
            const socket = activeSignalingSocket;
            activeSignalingSocket = null;
            try {
                socket.close();
            } catch (_) {}
        }
        if (!activeSignalingVerifier) return;
        try {
            activeSignalingVerifier.disconnect();
        } catch (_) {}
        activeSignalingVerifier = null;
    }

    /**
     * Verify that a node accepts a WebSocket connection, then close the probe socket.
     * @param {string} wsUrl - Signaling WebSocket URL.
     * @returns {Promise<void>} Resolves after the WebSocket opens.
     */
    function verifySignalingWebSocket(wsUrl) {
        return new Promise((resolve, reject) => {
            if (typeof WebSocket !== 'function') {
                resolve();
                return;
            }
            let settled = false;
            let ws = null;
            const onOpen = () => finish();
            const onError = () => finish(new Error('Signaling WebSocket connection failed.'));
            const onClose = () => finish(new Error('Signaling WebSocket closed before opening.'));
            const finish = (err) => {
                if (settled) return;
                settled = true;
                if (ws) {
                    if (activeSignalingSocket === ws) {
                        activeSignalingSocket = null;
                    }
                    ws.removeEventListener('open', onOpen);
                    ws.removeEventListener('error', onError);
                    ws.removeEventListener('close', onClose);
                    try {
                        if (ws.readyState === WebSocket.OPEN) {
                            ws.close(1000);
                        } else if (ws.readyState === WebSocket.CONNECTING) {
                            ws.close();
                        }
                    } catch (_) {}
                }
                if (err) reject(err);
                else resolve();
            };
            try {
                ws = new WebSocket(wsUrl);
                activeSignalingSocket = ws;
            } catch (_) {
                finish(new Error('Signaling WebSocket connection failed.'));
                return;
            }
            ws.addEventListener('open', onOpen);
            ws.addEventListener('error', onError);
            ws.addEventListener('close', onClose);
        });
    }

    /**
     * Fetch the chain status from a node after signaling connectivity is verified.
     * @param {string} nodeUrl - Normalized node base URL.
     * @returns {Promise<object>} Chain status response.
     */
    async function fetchChainStatus(nodeUrl) {
        const res = await fetch(`${nodeUrl}/api/chain`);
        if (!res.ok) throw new Error('Node unavailable');
        return res.json();
    }

    /**
     * Verify signaling connectivity and retrieve chain status for one candidate node.
     * @param {string} nodeUrl - Candidate node base URL.
     * @param {number} [expectedSeq] - Refresh sequence used to reject stale checks.
     * @returns {Promise<object>} Chain status response.
     */
    async function verifyNetworkNode(nodeUrl, expectedSeq) {
        if (typeof expectedSeq === 'number' && expectedSeq !== networkRefreshSeq) {
            throw new Error('Network check superseded.');
        }
        const cleanUrl = WalletStore.sanitizeNodeUrl(nodeUrl);
        if (!cleanUrl) {
            throw new Error('The selected AuthChainJS node URL is invalid.');
        }
        closeActiveSignalingVerifier();
        const verifier = new AuthChainClient({ serverUrl: cleanUrl, onError: () => {} });
        activeSignalingVerifier = verifier;
        try {
            await verifySignalingWebSocket(verifier.wsUrl);
        } finally {
            if (activeSignalingVerifier === verifier) {
                activeSignalingVerifier = null;
            }
        }
        if (typeof expectedSeq === 'number' && expectedSeq !== networkRefreshSeq) {
            throw new Error('Network check superseded.');
        }
        const chainStatus = await fetchChainStatus(cleanUrl);
        if (typeof expectedSeq === 'number' && expectedSeq !== networkRefreshSeq) {
            throw new Error('Network check superseded.');
        }
        return chainStatus;
    }

    /**
     * Switch to a user-selected node after signaling connectivity or wallet authentication succeeds.
     * @param {string} url - Selected node base URL.
     * @returns {Promise<void>} Resolves after the selected node is refreshed.
     */
    async function connectToBackbone(url) {
        if (networkSwitchInProgress) return;

        const statusEl = document.getElementById('netStatusText');
        const nodeEl = document.getElementById('netNodeText');
        const lenEl = document.getElementById('netChainLength');
        const lastEl = document.getElementById('netLastBlock');
        const peersListEl = document.getElementById('netPeersList');

        const targetUrl = WalletStore.sanitizeNodeUrl(url);
        if (!targetUrl) {
            statusEl.textContent = 'Connection failed: The selected AuthChainJS node URL is invalid.';
            return;
        }

        const currentActive = WalletStore.getActiveNodeUrl();
        if (currentActive && currentActive === targetUrl && statusEl.textContent === 'Network online') {
            return;
        }

        networkSwitchInProgress = true;
        const switchSeq = ++networkRefreshSeq;
        closeActiveSignalingVerifier();

        statusEl.textContent = 'Connecting to selected node...';
        nodeEl.textContent = '—';
        peersListEl.querySelectorAll('li').forEach(li => li.classList.add('is-busy'));

        try {
            let selectedChainStatus = null;
            const selected = await WalletStore.connectNode(targetUrl, async selectedUrl => {
                const wallet = WalletStore.loadWallet();
                const identityId = String(wallet && wallet.identity && wallet.identity.id || '').trim();
                const keyBundle = identityId && typeof WalletStore.loadSessionKeys === 'function'
                    ? await WalletStore.loadSessionKeys(identityId).catch(() => null)
                    : null;

                const verifier = new AuthChainClient({ serverUrl: selectedUrl, onError: () => {} });
                activeSignalingVerifier = verifier;
                if (identityId && wallet.identity && wallet.identity.x && wallet.identity.y && keyBundle && keyBundle.signingKey) {
                    try {
                        await verifier.connect({
                            x: wallet.identity.x,
                            y: wallet.identity.y,
                            privateKey: keyBundle.signingKey,
                            announcePresence: false
                        });
                    } finally {
                        if (activeSignalingVerifier === verifier) {
                            activeSignalingVerifier = null;
                        }
                        verifier.disconnect();
                    }
                } else {
                    try {
                        await verifySignalingWebSocket(verifier.wsUrl);
                    } finally {
                        if (activeSignalingVerifier === verifier) {
                            activeSignalingVerifier = null;
                        }
                    }
                }

                if (switchSeq !== networkRefreshSeq) {
                    throw new Error('Network check superseded.');
                }
                selectedChainStatus = await fetchChainStatus(selectedUrl);
                if (switchSeq !== networkRefreshSeq) {
                    throw new Error('Network check superseded.');
                }
            });

            if (switchSeq !== networkRefreshSeq) return;
            statusEl.textContent = 'Network online';
            nodeEl.textContent = selected;
            lenEl.textContent = String(typeof selectedChainStatus?.length === 'number' ? selectedChainStatus.length : 0);
            lastEl.textContent = selectedChainStatus?.lastBlockHash
                ? `${String(selectedChainStatus.lastBlockHash).slice(0, 16)}...`
                : '—';

            const updatedBackbones = await WalletStore.backbones.list().catch(() => []);
            if (switchSeq !== networkRefreshSeq) return;
            renderBackboneList(selected, updatedBackbones);
        } catch (error) {
            const failure = error && error.message
                ? error.message
                : 'The selected node could not be reached.';
            const previousNode = WalletStore.getActiveNodeUrl();
            if (previousNode && previousNode !== targetUrl) {
                await refreshNetworkInfo({ nodeUrl: previousNode });
                statusEl.textContent = 'Connection failed: ' + failure + ' Previous backend selection was retained.';
                nodeEl.textContent = previousNode;
            } else {
                statusEl.textContent = 'Connection failed: ' + failure;
                nodeEl.textContent = '—';
                lenEl.textContent = '—';
                lastEl.textContent = '—';
                try {
                    renderBackboneList('', await WalletStore.backbones.list());
                } catch (_) {
                    peersListEl.querySelectorAll('li').forEach(li => {
                        li.classList.remove('is-busy', 'is-connected');
                        const peerStatus = li.querySelector('[data-node-status]');
                        if (peerStatus) peerStatus.textContent = 'Disconnected';
                    });
                }
            }
        } finally {
            peersListEl.querySelectorAll('li').forEach(li => li.classList.remove('is-busy'));
            networkSwitchInProgress = false;
        }
    }

    /**
     * Render the known federation backbone nodes and highlight the currently connected node.
     * @param {string} nodeUrl - Currently active node base URL.
     * @param {Array<object>} backboneRecords - Known federation backbone records.
     * @returns {void}
     */
    function renderBackboneList(nodeUrl, backboneRecords) {
        const countEl = document.getElementById('netPeersCount');
        const peersListEl = document.getElementById('netPeersList');
        const activeUrl = WalletStore.sanitizeNodeUrl(nodeUrl || '');
        const peers = Array.isArray(backboneRecords) ? backboneRecords.slice() : [];

        peers.sort((a, b) => {
            const aUrl = WalletStore.sanitizeNodeUrl(a && a.url);
            const bUrl = WalletStore.sanitizeNodeUrl(b && b.url);
            const aConnected = Boolean(activeUrl && aUrl === activeUrl);
            const bConnected = Boolean(activeUrl && bUrl === activeUrl);
            return Number(bConnected) - Number(aConnected);
        });

        countEl.textContent = String(peers.length);
        peersListEl.textContent = '';
        if (!peers.length) {
            const li = document.createElement('li');
            li.textContent = 'No known federation backbones';
            peersListEl.appendChild(li);
            return;
        }

        peers.forEach(peer => {
            const peerUrl = WalletStore.sanitizeNodeUrl(peer && peer.url);
            const connected = Boolean(activeUrl && peerUrl && peerUrl === activeUrl);
            const li = document.createElement('li');
            li.className = 'mono net-peer-item';
            if (peerUrl) li.classList.add('is-selectable');
            if (connected) li.classList.add('is-connected');

            if (peerUrl) {
                li.setAttribute('role', 'button');
                li.tabIndex = 0;
                li.setAttribute('aria-label', 'Connect to ' + peerUrl);
                const selectPeer = () => connectToBackbone(peerUrl);
                li.addEventListener('click', selectPeer);
                li.addEventListener('keydown', event => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        selectPeer();
                    }
                });
            }

            const address = document.createElement('span');
            address.className = 'net-peer-address';
            address.textContent = String(peerUrl || (peer && peer.nodeId) || 'Federation backbone');

            const state = document.createElement('span');
            state.className = 'net-peer-status';
            state.dataset.nodeStatus = 'true';
            state.textContent = connected ? 'Connected' : 'Disconnected';

            li.append(address, state);
            peersListEl.appendChild(li);
        });
    }

    /**
     * Verify a node through signaling, update the active backbone, and render its chain status.
     * @param {object} [options={}] - Network refresh options.
     * @param {string} [options.nodeUrl] - Optional explicit node URL.
     * @returns {Promise<void>} Resolves when the network status display is refreshed.
     */
    async function refreshNetworkInfo(options = {}) {
        const statusEl = document.getElementById('netStatusText');
        const nodeEl = document.getElementById('netNodeText');
        const lenEl = document.getElementById('netChainLength');
        const lastEl = document.getElementById('netLastBlock');
        const seq = ++networkRefreshSeq;
        closeActiveSignalingVerifier();
        const explicitUrl = options && typeof options.nodeUrl === 'string'
            ? WalletStore.sanitizeNodeUrl(options.nodeUrl)
            : '';

        statusEl.textContent = 'Checking network...';
        try {
            const cachedBackbones = await WalletStore.backbones.list().catch(() => []);
            if (seq !== networkRefreshSeq) return;
            renderBackboneList('', cachedBackbones);

            let nodeUrl = explicitUrl;
            let chainData;
            if (explicitUrl) {
                chainData = await verifyNetworkNode(explicitUrl, seq);
                if (seq !== networkRefreshSeq) return;
                await WalletStore.confirmConnectedBackbone(explicitUrl).catch(() => {});
            } else {
                const connected = await WalletStore.connectWithFallback(candidateUrl => verifyNetworkNode(candidateUrl, seq));
                if (seq !== networkRefreshSeq) return;
                nodeUrl = connected.url;
                chainData = connected.result;
            }

            statusEl.textContent = 'Network online';
            nodeEl.textContent = nodeUrl;
            lenEl.textContent = String(typeof chainData?.length === 'number' ? chainData.length : 0);
            lastEl.textContent = chainData?.lastBlockHash ? `${String(chainData.lastBlockHash).slice(0, 16)}...` : '—';

            const updatedBackbones = await WalletStore.backbones.list().catch(() => cachedBackbones);
            if (seq !== networkRefreshSeq) return;
            renderBackboneList(nodeUrl, updatedBackbones);
        } catch (_) {
            if (seq !== networkRefreshSeq) return;
            statusEl.textContent = 'Network unavailable';
            nodeEl.textContent = '—';
            lenEl.textContent = '—';
            lastEl.textContent = '—';
            try {
                renderBackboneList('', await WalletStore.backbones.list());
            } catch (_) {}
        }
    }
    document.getElementById('btnRefreshNet').addEventListener('click', () => refreshNetworkInfo());

    if (typeof WalletStore.onActiveNodeChange === 'function') {
        WalletStore.onActiveNodeChange(({ url, source }) => {
            if (source !== 'remote' || networkSwitchInProgress) return;
            if (url) {
                refreshNetworkInfo({ nodeUrl: url });
            } else {
                refreshNetworkInfo();
            }
        });
    }

    /**
     * Sign the current wallet identity payload and request TURN credentials directly from the Worker.
     * This diagnostic does not create an RTCPeerConnection or perform any WebRTC negotiation.
     */
    async function testTurnCredentials() {
        const button = document.getElementById('btnTestTurn');
        const statusEl = document.getElementById('turnTestStatus');
        button.disabled = true;
        button.textContent = 'Testing...';
        statusEl.hidden = false;
        statusEl.className = 'meta-line';
        statusEl.textContent = 'Obtaining wallet identity and signing key...';

        try {
            const wallet = WalletStore.loadWallet();
            const identityId = String(wallet.identity && wallet.identity.id || '').trim();
            if (!identityId || !wallet.encryptedPrivateKey) {
                throw new Error('No registered wallet identity was found in this browser.');
            }

            const keyBundle = await WalletStore.loadSessionKeys(identityId);
            if (!keyBundle || !keyBundle.signingKey) {
                throw new Error('The wallet signing session is locked or expired. Unlock the wallet and try again.');
            }

            const nodeUrl = await WalletStore.resolveNodeUrl();
            const payload = {
                identity_id: identityId,
                node_url: nodeUrl,
                issued_at: Math.floor(Date.now() / 1000)
            };
            const signedPayload = JSON.stringify(payload);
            const signature = await AuthChainClient.signPayload(keyBundle.signingKey, signedPayload);

            statusEl.textContent = 'Sending signed request to the TURN Worker...';
            const response = await fetch('https://worker-turn.dib.workers.dev/credentials', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                cache: 'no-store',
                body: JSON.stringify({
                    ...payload,
                    signed_payload: signedPayload,
                    signature
                })
            });

            const responseText = await response.text();
            let responseData;
            try {
                responseData = responseText ? JSON.parse(responseText) : null;
            } catch (_) {
                responseData = { raw: responseText };
            }

            const credentialsValid = Boolean(
                responseData &&
                Array.isArray(responseData.iceServers) &&
                responseData.iceServers.length > 0 &&
                Number.isFinite(responseData.expiresAt) &&
                responseData.expiresAt > Date.now()
            );
            const success = response.ok && credentialsValid;
            const credentialsSaved = success && await WalletStore.saveTurnCredentials(identityId, {
                identityId,
                expiresAt: responseData.expiresAt,
                iceServers: responseData.iceServers
            });
            statusEl.className = credentialsSaved ? 'notice ok' : 'notice error';
            statusEl.textContent = credentialsSaved
                ? 'HTTP ' + response.status + ' — TURN credentials issued and saved successfully.'
                : success
                    ? 'HTTP ' + response.status + ' — TURN credentials were issued, but could not be saved in this browser.'
                    : 'HTTP ' + response.status + ' — ' + String(
                            (responseData && responseData.error) ||
                            (response.ok ? 'The Worker response does not contain valid TURN credentials.' : response.statusText || 'Request failed')
                        );

        } catch (error) {
            statusEl.className = 'notice error';
            statusEl.textContent = error && error.message ? error.message : 'TURN credential test failed.';
        } finally {
            button.disabled = false;
            button.textContent = 'Test';
        }
    }

    document.getElementById('btnTestTurn').addEventListener('click', testTurnCredentials);

    // ----- Initialization -----
    setDrawer(false);
    renderWalletView();
    refreshNetworkInfo();

const pluginsNav = document.getElementById('navPlugins');
    const pluginsLoading = document.getElementById('pluginsLoading');
    const pluginsEmpty = document.getElementById('pluginsEmpty');
    const pluginsInstalled = document.getElementById('pluginsInstalled');
    const pluginsList = document.getElementById('pluginsList');
    let installedPlugins = [];
    let pluginsLoaded = false;
    let authorizationPending = false;

    /**

     * Display status feedback in the wallet's plugin management section.

     */

    function setPluginsNotice(message, kind = 'info') {
        window.showGlobalNotice(message, kind);
    }

    /**

     * Resolve a safe icon URL from a plugin manifest.

     */

    function pluginIconUrl(manifest) {
        const icon = typeof manifest?.icon === 'string' ? manifest.icon.trim() : '';
        if (!icon) return '';

        try {
            const source = manifest.source || {};
            const base = source.host
                ? `${source.protocol || 'https'}://${source.host}${source.path || '/'}`
                : window.location.href;
            const url = new URL(icon, base);
            return ['https:', 'http:'].includes(url.protocol) ? url.href : '';
        } catch (_) {
            return '';
        }
    }

    const pluginEraseDialog = document.getElementById('pluginEraseDialog');
    const pluginEraseCancel = document.getElementById('pluginEraseCancel');
    const pluginEraseConfirm = document.getElementById('pluginEraseConfirm');
    const btnErasePluginStorage = document.getElementById('btnErasePluginStorage');

    /**
     * Resolve the pending plugin-storage confirmation and close its dialog.
     * @param {boolean} confirmed - Whether the user approved the deletion.
     * @returns {void}
     */
    function finishPluginStorageErasure(confirmed) {
        if (!pluginEraseDialog.open) return;
        pluginEraseDialog.close();
        const resolve = resolvePluginStorageErasure;
        resolvePluginStorageErasure = null;
        resolve?.(confirmed);
    }

    let resolvePluginStorageErasure = null;

    /**
     * Display the plugin-storage confirmation dialog.
     * @returns {Promise<boolean>} The user's confirmation decision.
     */
    function confirmPluginStorageErasure() {
        pluginEraseDialog.showModal();
        return new Promise(resolve => {
            resolvePluginStorageErasure = resolve;
        });
    }

    pluginEraseCancel.addEventListener('click', () => finishPluginStorageErasure(false));
    pluginEraseConfirm.addEventListener('click', () => finishPluginStorageErasure(true));
    pluginEraseDialog.addEventListener('cancel', event => {
        event.preventDefault();
        finishPluginStorageErasure(false);
    });
    pluginEraseDialog.addEventListener('click', event => {
        if (event.target === pluginEraseDialog) finishPluginStorageErasure(false);
    });

    btnErasePluginStorage.addEventListener('click', async () => {
        const confirmed = await confirmPluginStorageErasure();
        if (!confirmed) return;

        btnErasePluginStorage.disabled = true;
        pluginEraseConfirm.disabled = true;
        try {
            await eraseAll();
            await refreshInstalledPlugins();
            setPluginsNotice('Pluggeding storage was cleared.', 'ok');
        } catch (error) {
            setPluginsNotice(error.message || 'Could not clear Pluggeding storage.', 'error');
        } finally {
            btnErasePluginStorage.disabled = false;
            pluginEraseConfirm.disabled = false;
        }
    });

    const pluginRemoveDialog = document.getElementById('pluginRemoveDialog');
    const pluginRemoveName = document.getElementById('pluginRemoveName');
    const pluginRemoveCancel = document.getElementById('pluginRemoveCancel');
    const pluginRemoveConfirm = document.getElementById('pluginRemoveConfirm');
    let resolvePluginRemoval = null;

    /**

     * Open the wallet's custom confirmation dialog before removing a plugin locally.

     */

    function confirmPluginRemoval(pluginName) {
        pluginRemoveName.textContent = pluginName;
        pluginRemoveDialog.showModal();

        return new Promise(resolve => {
            resolvePluginRemoval = resolve;
        });
    }

    /**

     * Resolve the pending plugin-removal dialog with the user's decision.

     */

    function finishPluginRemoval(confirmed) {
        if (!pluginRemoveDialog.open) return;
        pluginRemoveDialog.close();
        const resolve = resolvePluginRemoval;
        resolvePluginRemoval = null;
        resolve?.(confirmed);
    }

    pluginRemoveCancel.addEventListener('click', () => finishPluginRemoval(false));
    pluginRemoveConfirm.addEventListener('click', () => finishPluginRemoval(true));
    pluginRemoveDialog.addEventListener('cancel', event => {
        event.preventDefault();
        finishPluginRemoval(false);
    });
    pluginRemoveDialog.addEventListener('click', event => {
        if (event.target === pluginRemoveDialog) finishPluginRemoval(false);
    });

    /**

     * Render plugin entries and their available wallet actions.

     */

    function renderPlugins() {
        pluginsLoading.hidden = true;
        pluginsEmpty.hidden = installedPlugins.length > 0;
        pluginsInstalled.hidden = installedPlugins.length === 0;
        document.getElementById('pluginsCount').textContent = `Installed plugins (${installedPlugins.length})`;
        pluginsList.replaceChildren();

        installedPlugins.forEach(plugin => {
            const item = document.createElement('article');
            item.className = 'plugin-item';

            const info = document.createElement('div');
            info.className = 'plugin-item-info';

            const icon = document.createElement('div');
            icon.className = 'plugin-item-icon';
            const iconUrl = pluginIconUrl(plugin.manifest);
            if (iconUrl) {
                const image = document.createElement('img');
                image.src = iconUrl;
                image.alt = '';
                image.loading = 'lazy';
                image.addEventListener('error', () => {
                    image.remove();
                    icon.textContent = '▧';
                }, { once: true });
                icon.appendChild(image);
            } else {
                icon.textContent = '▧';
            }

            const text = document.createElement('div');
            text.className = 'plugin-item-text';

            const name = document.createElement('strong');
            name.textContent = plugin.manifest.name || plugin.key;

            const description = document.createElement('p');
            description.textContent = plugin.manifest.description || 'Installed plugin';

            text.append(name, description);
            info.append(icon, text);

            const actions = document.createElement('div');
            actions.className = 'plugin-item-actions';

            const open = document.createElement('button');
            open.type = 'button';
            open.className = 'btn btn-primary plugin-action-btn';
            open.textContent = 'Open';
            open.addEventListener('click', () => {
                openPlugin({
                    key: plugin.key,
                    manifest: plugin.manifest,
                    granted: plugin.granted
                });
            });

            const permissions = document.createElement('button');
            permissions.type = 'button';
            permissions.className = 'plugin-permissions-btn';
            permissions.title = 'Edit permissions';
            permissions.setAttribute('aria-label', `Edit permissions for ${plugin.manifest.name || plugin.key}`);
            permissions.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.25"></circle><path d="M12 10.5v6"></path><path d="M12 7.5h.01"></path></svg>';
            permissions.addEventListener('click', async () => {
                permissions.disabled = true;
                try {
                    const updated = await editPluginPermissions(plugin.key);
                    if (updated !== null) {
                        setPluginsNotice('Permissions updated.', 'ok');
                    }
                } catch (error) {
                    setPluginsNotice(error.message || 'Could not update permissions.', 'error');
                } finally {
                    permissions.disabled = false;
                }
            });

            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'btn btn-danger plugin-action-btn';
            remove.textContent = 'Remove';
            remove.addEventListener('click', async () => {
                const pluginName = plugin.manifest.name || plugin.key;
                const confirmed = await confirmPluginRemoval(pluginName);
                if (!confirmed) return;

                remove.disabled = true;
                open.disabled = true;
                try {
                    await uninstallPlugin(plugin.key);
                    setPluginsNotice(`"${pluginName}" was removed from this wallet.`, 'ok');
                } catch (error) {
                    remove.disabled = false;
                    open.disabled = false;
                    setPluginsNotice(error.message || 'Could not remove the plugin.', 'error');
                }
            });

            actions.append(open, permissions, remove);
            item.append(info, actions);
            pluginsList.appendChild(item);
        });
    }

    /**

     * Refresh the plugin catalog and synchronize the installed plugin view.

     */

    async function refreshInstalledPlugins() {
        installedPlugins = await getInstalledPlugins();
        pluginsLoaded = true;
        renderPlugins();
        return installedPlugins;
    }

    /**

     * Open the AuthChainJS authorization flow for the current wallet.

     */

    function openAuthorization() {
        if (authorizationPending) return;
        if (!pluginsLoaded) {
            setPluginsNotice('Wait until the installed plugins have finished loading.', 'info');
            return;
        }
        authorizationPending = true;

        // Pass the exact installation list currently displayed by the wallet.
        // This snapshot is sent to Pluggeding before it reconciles saved host authorizations.
        const installedPluginKeys = installedPlugins.map(plugin => plugin.key);
        const authorization = authorizePlugins(installedPluginKeys);
        pluginsEmpty.hidden = true;
        pluginsInstalled.hidden = true;
        pluginsLoading.hidden = false;
        pluginsLoading.textContent = 'Waiting for authorization in the Pluggeding portal...';

        authorization.then(() => {
            setPluginsNotice(
                installedPlugins.length
                    ? 'Installations updated successfully.'
                    : 'No plugins were selected.',
                'ok'
            );
        }).catch(error => {
            renderPlugins();
            setPluginsNotice(error.message || 'Could not open the authorization portal.', 'error');
        }).finally(() => {
            authorizationPending = false;
        });
    }

    document.getElementById('btnAddPlugins').addEventListener('click', openAuthorization);
    document.getElementById('btnAddPluginsEmpty').addEventListener('click', openAuthorization);

    pluginsNav.addEventListener('click', () => {
        if (!pluginsLoaded) {
            pluginsLoading.hidden = false;
            pluginsLoading.textContent = 'Loading installed plugins...';
            pluginsEmpty.hidden = true;
            pluginsInstalled.hidden = true;
            return;
        }

        renderPlugins();
    });

    initSdk();
    onPluginsChanged(async () => {
        await refreshInstalledPlugins();
    });
    refreshInstalledPlugins().catch(error => {
        pluginsLoaded = true;
        pluginsLoading.hidden = false;
        pluginsLoading.textContent = error.message || 'Could not load the installed plugins.';
        pluginsEmpty.hidden = true;
        pluginsInstalled.hidden = true;
    });
