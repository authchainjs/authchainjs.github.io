/**
 * @file chat/modals.mjs
 * @description New conversation / QR scanner modal, contact info modal with calls & safety number & lazy files, contact sharing, and message menus.
 * @license The MIT License (MIT) - [https://github.com/authchainjs/authchainjs.github.io/blob/master/LICENSE]
 * @copyright Copyright (c) 2026 Lauro Moraes - [https://github.com/subversivo58]
 */

import { WalletStore } from '../wallet-store.mjs'
import { openAudioViewer, openImageViewer, openVideoViewer } from './media.mjs';
import {
    SHARE_ICON_SVG,
    actions,
    closeOverlay,
    computeSafetyCode,
    copyText,
    ensureContactInWallet,
    findContact,
    isSelfConversation,
    formatFileSize,
    formatShortTime,
    initialTargetId,
    openConfirmDialog,
    openOverlay,
    resolvePeerPublicKey,
    setSvgContent,
    setToast,
    state
} from './state.mjs';
import {
    clearConversation,
    decryptMessageFromStorage,
    deleteMessagesLocal,
    deleteContactLocal,
    restoreMessageFromStorage
} from './storage.mjs';
import { renderContactsSidebar, renderThread, selectPeer } from './ui.mjs';
import { setPushBlocked, removePushForContact } from './PushMessenger.mjs';

/**
 * Parse a user-entered peer identifier or invitation value into a normalized peer reference.
 * @param {*} raw - raw value.
 */
export function parsePeerInput(raw) {
    const clean = String(raw || '').trim();
    if (!clean) return '';
    if (WalletStore.isValidPeerKey(clean)) return clean;
    try {
        const parsed = new URL(clean, window.location.href);
        const toParam = (parsed.searchParams.get('to') || '').trim();
        if (WalletStore.isValidPeerKey(toParam)) return toParam;
    } catch (_) {}
    const match = clean.match(/(?:[?&#]to=|^)([A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43})(?:[&#\s]|$)/);
    if (match && WalletStore.isValidPeerKey(match[1])) {
        return match[1];
    }
    return '';
}

/**
 * Build the local identity's shareable conversation invitation URL.

 */
function buildOwnInviteLink() {
    if (!state.wallet || !state.wallet.identity || !WalletStore.isValidPeerKey(state.wallet.identity.id)) return '';
    const target = new URL('./chat.html', window.location.href);
    target.search = `?to=${encodeURIComponent(state.wallet.identity.id)}`;
    return target.href;
}

let jsQrLoadPromise = null;
/**
 * Load the bundled QR decoding fallback when the native detector is unavailable.

 */
function loadJsQrFallback() {
    if (jsQrLoadPromise) return jsQrLoadPromise;
    jsQrLoadPromise = import('../jsqr.mjs')
        .then((mod) => mod.default)
        .catch((error) => {
            jsQrLoadPromise = null;
            throw new Error('Could not load QR decoder.', { cause: error });
        });
    return jsQrLoadPromise;
}

let nativeBarcodeDetectorPromise = null;
/**
 * Create or retrieve the browser's native QR code detector when supported.

 */
async function getNativeQrDetector() {
    if (nativeBarcodeDetectorPromise) return nativeBarcodeDetectorPromise;
    nativeBarcodeDetectorPromise = (async () => {
        if (typeof window.BarcodeDetector !== 'function') return null;
        try {
            if (typeof window.BarcodeDetector.getSupportedFormats === 'function') {
                const formats = await window.BarcodeDetector.getSupportedFormats();
                if (!Array.isArray(formats) || !formats.includes('qr_code')) return null;
            }
            return new window.BarcodeDetector({ formats: ['qr_code'] });
        } catch (_) {
            return null;
        }
    })();
    return nativeBarcodeDetectorPromise;
}

/**
 * Open the new-conversation dialog in the requested initial mode.
 * @param {*} initialMode - initialMode value.
 */
export function openNewConversationModal(initialMode = 'choice') {
    const card = document.createElement('div');
    card.className = 'wa-newchat-modal';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-labelledby', 'waNewChatTitle');

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'wa-modal-close';
    close.textContent = '✕';
    close.setAttribute('aria-label', 'Close');
    close.addEventListener('click', closeOverlay);
    card.appendChild(close);

    const head = document.createElement('div');
    head.className = 'wa-newchat-head';
    const headText = document.createElement('div');
    const titleEl = document.createElement('h3');
    titleEl.id = 'waNewChatTitle';
    titleEl.className = 'wa-newchat-title';
    titleEl.textContent = 'New conversation';
    const subEl = document.createElement('p');
    subEl.className = 'wa-newchat-sub';
    subEl.textContent = 'Add a contact manually or scan their QR code.';
    headText.appendChild(titleEl);
    headText.appendChild(subEl);
    head.appendChild(headText);
    card.appendChild(head);

    if (state.wallet && state.wallet.identity && WalletStore.isValidPeerKey(state.wallet.identity.id)) {
        const shareBox = document.createElement('div');
        shareBox.className = 'wa-share-box';
        const shareLabel = document.createElement('div');
        shareLabel.className = 'wa-share-label';
        shareLabel.textContent = 'Your contact';
        const shareBtns = document.createElement('div');
        shareBtns.className = 'wa-share-btns';

        const shareFeedback = document.createElement('div');
        shareFeedback.className = 'wa-newchat-status ok';
        shareFeedback.style.minHeight = '0';
        let shareTimer = null;
        /**
         * Display temporary feedback for the outcome of a conversation invitation share action.
         * @param {*} ok - ok value.
         * @param {*} msg - msg value.
         */
const flashShare = (ok, msg) => {
            shareFeedback.className = ok ? 'wa-newchat-status ok' : 'wa-newchat-status error';
            shareFeedback.textContent = msg;
            clearTimeout(shareTimer);
            shareTimer = setTimeout(() => { shareFeedback.textContent = ''; }, 2000);
        };

        const copyLinkBtn = document.createElement('button');
        copyLinkBtn.type = 'button';
        copyLinkBtn.className = 'wa-share-btn';
        copyLinkBtn.textContent = 'Copy my link';
        copyLinkBtn.addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(buildOwnInviteLink());
                flashShare(true, 'Invite link copied');
            } catch (_) {
                flashShare(false, 'Could not copy link.');
            }
        });

        const copyIdBtn = document.createElement('button');
        copyIdBtn.type = 'button';
        copyIdBtn.className = 'wa-share-btn';
        copyIdBtn.textContent = 'Copy my ID';
        copyIdBtn.addEventListener('click', async () => {
            try {
                await navigator.clipboard.writeText(state.wallet.identity.id);
                flashShare(true, 'ID copied');
            } catch (_) {
                flashShare(false, 'Could not copy ID.');
            }
        });

        shareBtns.appendChild(copyLinkBtn);
        shareBtns.appendChild(copyIdBtn);
        shareBox.appendChild(shareLabel);
        shareBox.appendChild(shareBtns);
        shareBox.appendChild(shareFeedback);
        card.appendChild(shareBox);
    }

    const bodySlot = document.createElement('div');
    bodySlot.className = 'wa-newchat-panel';
    card.appendChild(bodySlot);

    let activeStream = null;
    let scanTimer = null;
    let scanStopped = false;
    let scanCanvas = null;
    let scanCtx = null;

    /**
     * Stop the active QR-scanning camera stream and release its media tracks.

     */
function stopCamera() {
        scanStopped = true;
        if (scanTimer) {
            clearTimeout(scanTimer);
            scanTimer = null;
        }
        if (activeStream) {
            try {
                activeStream.getTracks().forEach((t) => {
                    try { t.stop(); } catch (_) {}
                });
            } catch (_) {}
            activeStream = null;
        }
    }

    /**
     * Resolve a parsed conversation input and update the dialog with its validation status.
     * @param {*} rawValue - rawValue value.
     * @param {*} statusEl - statusEl value.
     */
async function handleResolvedInput(rawValue, statusEl) {
        const targetId = parsePeerInput(rawValue);
        if (!targetId) {
            statusEl.className = 'wa-newchat-status error';
            statusEl.textContent = 'Invalid link or contact ID.';
            return false;
        }
        if (state.wallet.identity && targetId === state.wallet.identity.id) {
            statusEl.className = 'wa-newchat-status error';
            statusEl.textContent = "That's your own ID. Use another user's link or ID.";
            return false;
        }
        statusEl.className = 'wa-newchat-status ok';
        statusEl.textContent = 'Connecting to contact...';
        try {
            const pub = await resolvePeerPublicKey(targetId);
            ensureContactInWallet(targetId, pub);
            closeOverlay();
            selectPeer(targetId);
            await actions.maybeConnectToPeer(targetId, { force: true }).catch(() => {});
            return true;
        } catch (err) {
            statusEl.className = 'wa-newchat-status error';
            statusEl.textContent = (err && err.message) || 'Contact not found.';
            return false;
        }
    }

    /**
     * Render the initial choice screen in the new-conversation dialog.

     */
function renderChoiceView() {
        stopCamera();
        bodySlot.textContent = '';

        const grid = document.createElement('div');
        grid.className = 'wa-choice-grid';

        const manualBtn = document.createElement('button');
        manualBtn.type = 'button';
        manualBtn.className = 'wa-choice-btn';
        const manualIcon = document.createElement('span');
        manualIcon.className = 'wa-choice-icon';
        manualIcon.setAttribute('aria-hidden', 'true');
        setSvgContent(manualIcon, '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>');
        const manualLabel = document.createElement('span');
        manualLabel.className = 'wa-choice-label';
        manualLabel.textContent = 'Link or ID';
        const manualDesc = document.createElement('span');
        manualDesc.className = 'wa-choice-desc';
        manualDesc.textContent = 'Paste invite link or ID manually';
        manualBtn.append(manualIcon, manualLabel, manualDesc);
        manualBtn.addEventListener('click', () => renderManualView());

        const qrBtn = document.createElement('button');
        qrBtn.type = 'button';
        qrBtn.className = 'wa-choice-btn';
        const qrIcon = document.createElement('span');
        qrIcon.className = 'wa-choice-icon';
        qrIcon.setAttribute('aria-hidden', 'true');
        setSvgContent(qrIcon, '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7"></rect><rect x="14" y="3" width="7" height="7"></rect><rect x="3" y="14" width="7" height="7"></rect><path d="M14 14h3v3h-3zM17 17h4v4h-4zM14 20h1M20 14h1"></path></svg>');
        const qrLabel = document.createElement('span');
        qrLabel.className = 'wa-choice-label';
        qrLabel.textContent = 'Scan QR Code';
        const qrDesc = document.createElement('span');
        qrDesc.className = 'wa-choice-desc';
        qrDesc.textContent = 'Use camera to scan wallet card';
        qrBtn.append(qrIcon, qrLabel, qrDesc);
        qrBtn.addEventListener('click', () => renderQrView());

        grid.appendChild(manualBtn);
        grid.appendChild(qrBtn);
        bodySlot.appendChild(grid);
    }

    /**
     * Render the manual peer-identifier entry screen.

     */
function renderManualView() {
        stopCamera();
        bodySlot.textContent = '';

        const backBtn = document.createElement('button');
        backBtn.type = 'button';
        backBtn.className = 'wa-newchat-back';
        backBtn.textContent = '← Back';
        backBtn.addEventListener('click', renderChoiceView);
        bodySlot.appendChild(backBtn);

        const form = document.createElement('form');
        form.className = 'wa-newchat-panel';

        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'wa-newchat-input';
        input.placeholder = 'Paste invite link or 64-character ID';
        input.setAttribute('aria-label', 'Invite link or contact ID');
        input.autocomplete = 'off';
        input.spellcheck = false;
        if (initialTargetId && (!state.activePeerId || state.activePeerId !== initialTargetId)) {
            input.value = initialTargetId;
        }

        const statusEl = document.createElement('div');
        statusEl.className = 'wa-newchat-status';
        statusEl.setAttribute('role', 'status');

        const submitBtn = document.createElement('button');
        submitBtn.type = 'submit';
        submitBtn.className = 'btn btn-primary';
        submitBtn.style.background = 'var(--wa-accent-dark)';
        submitBtn.style.borderColor = 'var(--wa-accent-dark)';
        submitBtn.textContent = 'Open conversation';

        form.addEventListener('submit', async (ev) => {
            ev.preventDefault();
            submitBtn.disabled = true;
            try {
                await handleResolvedInput(input.value, statusEl);
            } finally {
                if (document.body.contains(submitBtn)) submitBtn.disabled = false;
            }
        });

        form.appendChild(input);
        form.appendChild(statusEl);
        form.appendChild(submitBtn);
        bodySlot.appendChild(form);
        setTimeout(() => input.focus(), 20);
    }

    /**
     * Render the QR invitation scanner and initialize camera detection when available.

     */
async function renderQrView() {
        stopCamera();
        scanStopped = false;
        bodySlot.textContent = '';

        const backBtn = document.createElement('button');
        backBtn.type = 'button';
        backBtn.className = 'wa-newchat-back';
        backBtn.textContent = '← Back';
        backBtn.addEventListener('click', renderChoiceView);
        bodySlot.appendChild(backBtn);

        const scannerBox = document.createElement('div');
        scannerBox.className = 'wa-qr-scanner-box';
        const video = document.createElement('video');
        video.className = 'wa-qr-video';
        video.setAttribute('playsinline', '');
        video.muted = true;
        video.autoplay = true;
        const reticle = document.createElement('div');
        reticle.className = 'wa-qr-reticle';
        scannerBox.appendChild(video);
        scannerBox.appendChild(reticle);
        bodySlot.appendChild(scannerBox);

        const statusEl = document.createElement('div');
        statusEl.className = 'wa-newchat-status';
        statusEl.setAttribute('role', 'status');
        statusEl.textContent = 'Starting camera...';
        bodySlot.appendChild(statusEl);

        const imageInput = document.createElement('input');
        imageInput.type = 'file';
        imageInput.accept = 'image/*';
        imageInput.className = 'hidden';

        const uploadBtn = document.createElement('button');
        uploadBtn.type = 'button';
        uploadBtn.className = 'wa-modal-btn';
        uploadBtn.textContent = 'Or select a QR image';
        uploadBtn.addEventListener('click', () => imageInput.click());
        bodySlot.appendChild(imageInput);
        bodySlot.appendChild(uploadBtn);

        let nativeDetector = await getNativeQrDetector();

        /**
         * Decode a QR code from a video frame using the available native and fallback decoders.
         * @param {*} source - source value.
         * @param {*} width - width value.
         * @param {*} height - height value.
         * @param {*} attemptBoth - attemptBoth value.
         */
async function decodeFrameWithFallback(source, width, height, attemptBoth = false) {
            if (nativeDetector) {
                try {
                    const results = await nativeDetector.detect(source);
                    if (results && results.length && results[0].rawValue) {
                        return results[0].rawValue;
                    }
                    return '';
                } catch (_) {
                    nativeDetector = null;
                }
            }
            const jsQrFn = await loadJsQrFallback();
            if (!scanCanvas) {
                scanCanvas = document.createElement('canvas');
                scanCtx = scanCanvas.getContext('2d', { willReadFrequently: true });
            }
            const maxDim = 640;
            const scale = Math.min(maxDim / Math.max(1, width), maxDim / Math.max(1, height), 1);
            const targetW = Math.max(1, Math.round(width * scale));
            const targetH = Math.max(1, Math.round(height * scale));
            scanCanvas.width = targetW;
            scanCanvas.height = targetH;
            scanCtx.drawImage(source, 0, 0, targetW, targetH);
            const imgData = scanCtx.getImageData(0, 0, targetW, targetH);
            const decoded = jsQrFn(imgData.data, targetW, targetH, {
                inversionAttempts: attemptBoth ? 'attemptBoth' : 'dontInvert'
            });
            return decoded && decoded.data ? decoded.data : '';
        }

        imageInput.addEventListener('change', async (ev) => {
            const file = ev.target.files && ev.target.files[0];
            ev.target.value = '';
            if (!file) return;
            statusEl.className = 'wa-newchat-status';
            statusEl.textContent = 'Reading QR image...';
            const objUrl = URL.createObjectURL(file);
            try {
                const img = await new Promise((resolve, reject) => {
                    const el = new Image();
                    el.addEventListener('load', () => resolve(el), { once: true });
                    el.addEventListener('error', () => reject(new Error('Invalid image file.')), { once: true });
                    el.src = objUrl;
                });
                const raw = await decodeFrameWithFallback(img, img.naturalWidth || img.width, img.naturalHeight || img.height, true);
                if (!raw) {
                    statusEl.className = 'wa-newchat-status error';
                    statusEl.textContent = 'No QR code found in this image.';
                    return;
                }
                const ok = await handleResolvedInput(raw, statusEl);
                if (ok) stopCamera();
            } catch (err) {
                statusEl.className = 'wa-newchat-status error';
                statusEl.textContent = (err && err.message) || 'Could not read QR image.';
            } finally {
                URL.revokeObjectURL(objUrl);
            }
        });

        if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
            scannerBox.classList.add('hidden');
            statusEl.className = 'wa-newchat-status error';
            statusEl.textContent = 'Camera unavailable in this browser. Choose a QR image below or enter the link manually.';
            return;
        }

        try {
            const stream = await navigator.mediaDevices.getUserMedia({
                video: { facingMode: { ideal: 'environment' } },
                audio: false
            });
            if (scanStopped) {
                stream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
                return;
            }
            activeStream = stream;
            video.srcObject = stream;
            await video.play().catch(() => {});

            if (!nativeDetector) {
                await loadJsQrFallback().catch(() => {});
            }
            if (scanStopped) return;

            statusEl.className = 'wa-newchat-status';
            statusEl.textContent = 'Point the camera at a wallet QR code...';

            let lastInvalidAt = 0;
            /**
             * Run one QR-scanning iteration and schedule the next frame while scanning remains active.

             */
const scanLoop = async () => {
                if (scanStopped || !activeStream) return;
                try {
                    if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
                        const raw = await decodeFrameWithFallback(video, video.videoWidth, video.videoHeight, false);
                        if (raw) {
                            const candidateId = parsePeerInput(raw);
                            if (candidateId) {
                                stopCamera();
                                const ok = await handleResolvedInput(raw, statusEl);
                                if (!ok && document.body.contains(card)) {
                                    scanStopped = false;
                                    renderQrView();
                                }
                                return;
                            }
                            const now = Date.now();
                            if (now - lastInvalidAt > 2000) {
                                lastInvalidAt = now;
                                statusEl.className = 'wa-newchat-status error';
                                statusEl.textContent = 'QR code is not an AuthChainJS chat invite.';
                            }
                        }
                    }
                } catch (_) {}
                if (!scanStopped) {
                    scanTimer = setTimeout(scanLoop, 140);
                }
            };
            scanTimer = setTimeout(scanLoop, 180);
        } catch (_) {
            if (scanStopped) return;
            scannerBox.classList.add('hidden');
            statusEl.className = 'wa-newchat-status error';
            statusEl.textContent = 'Could not access the camera. Select a QR image below or paste the link manually.';
        }
    }

    if (initialMode === 'manual') {
        renderManualView();
    } else if (initialMode === 'qr') {
        renderQrView();
    } else {
        renderChoiceView();
    }

    openOverlay(card, { onClose: stopCamera });
}

/**
 * Resolve a media item's safe MIME type and broad media kind.
 * @param {*} item - item value.
 */
function resolveItemMimeAndKind(item) {
    const kind = item && ['audio', 'video', 'file'].includes(item.kind) ? item.kind : 'file';
    const fileName = WalletStore.sanitizeFileName(
        (item && item.fileName) || '',
        kind === 'audio' ? 'audio' : (kind === 'video' ? 'video' : 'file')
    );
    const rawMime = (item && (item.mimeType || (item.blob instanceof Blob ? item.blob.type : ''))) || '';
    const safeMime = WalletStore.resolveSafeMediaMime(rawMime, fileName, kind, (item && item.dataUrl) || '');
    return { kind, fileName, safeMime };
}

/**
 * Classify a stored media item into the conversation gallery category.
 * @param {*} item - item value.
 * @param {*} safeMime - safeMime value.
 */
function classifyMediaCategory(item, safeMime) {
    if (!item) return 'documents';
    if (item.kind === 'video' || (safeMime && safeMime.startsWith('video/'))) return 'videos';
    if (item.kind === 'audio' || (safeMime && safeMime.startsWith('audio/'))) return 'audio';
    if (
        (safeMime && safeMime.startsWith('image/')) ||
        (typeof item.dataUrl === 'string' && /^data:image\//i.test(item.dataUrl))
    ) {
        return 'images';
    }
    return 'documents';
}

/**
 * Resolve a displayable media URL for an item in the specified conversation.
 * @param {*} peerId - peerId value.
 * @param {*} item - item value.
 */
async function resolveConversationMediaHref(peerId, item) {
    const rawRec = await WalletStore.messages.get(item.msgId);
    if (!rawRec) throw new Error('File record no longer exists.');
    const restored = await restoreMessageFromStorage(rawRec, peerId);
    const { kind, fileName, safeMime } = resolveItemMimeAndKind({
        ...item,
        ...restored,
        fileName: restored.fileName || item.fileName || '',
        mimeType: restored.mimeType || item.mimeType || ''
    });

    let href = '';
    let isTempObjectUrl = false;
    if (restored.blob instanceof Blob) {
        const finalMime = WalletStore.resolveSafeMediaMime(
            restored.mimeType || restored.blob.type || safeMime || '',
            fileName,
            kind,
            restored.dataUrl || ''
        );
        if (!finalMime) throw new Error('Blocked unsafe file type.');
        const typedBlob = restored.blob.type === finalMime ? restored.blob : new Blob([restored.blob], { type: finalMime });
        href = URL.createObjectURL(typedBlob);
        isTempObjectUrl = true;
    } else if (restored.dataUrl) {
        href = WalletStore.sanitizeMediaDataUrl(restored.dataUrl, kind);
    }
    if (!href) throw new Error('File content is unavailable.');
    return { href, fileName, kind, safeMime, isTempObjectUrl };
}

/**
 * Load a conversation attachment on demand and trigger its download.
 * @param {*} peerId - peerId value.
 * @param {*} item - item value.
 * @param {*} downloadBtn - downloadBtn value.
 */
async function downloadConversationFileLazy(peerId, item, downloadBtn) {
    downloadBtn.disabled = true;
    try {
        const { href, fileName, isTempObjectUrl } = await resolveConversationMediaHref(peerId, item);
        const link = document.createElement('a');
        link.href = href;
        link.download = fileName;
        link.rel = 'noopener noreferrer';
        link.style.display = 'none';
        document.body.appendChild(link);
        link.click();
        link.remove();

        if (isTempObjectUrl) {
            setTimeout(() => {
                try { URL.revokeObjectURL(href); } catch (_) {}
            }, 60000);
        }
    } catch (err) {
        setToast((err && err.message) || 'Could not download file.');
        setTimeout(() => setToast(''), 2500);
    } finally {
        if (downloadBtn.isConnected) {
            downloadBtn.disabled = false;
        }
    }
}

/**
 * Format a media timestamp as a compact date label for gallery tiles.
 * @param {*} ts - ts value.
 */
function formatMediaDateShort(ts) {
    if (!ts) return '';
    try {
        return new Date(ts).toLocaleDateString([], { day: '2-digit', month: '2-digit', year: '2-digit' });
    } catch (_) {
        return formatShortTime(ts);
    }
}

/**
 * Format a media timestamp as a detailed date and time label.
 * @param {*} ts - ts value.
 */
function formatMediaDateFull(ts) {
    if (!ts) return '';
    try {
        return new Date(ts).toLocaleString([], {
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
        });
    } catch (_) {
        return formatShortTime(ts);
    }
}

/**
 * Determine the short file-type badge shown for a media attachment.
 * @param {*} fileName - fileName value.
 * @param {*} safeMime - safeMime value.
 */
function getFileExtensionBadge(fileName, safeMime) {
    const clean = String(fileName || '').trim();
    const dot = clean.lastIndexOf('.');
    if (dot > 0 && dot < clean.length - 1) {
        const ext = clean.slice(dot + 1, dot + 6).toUpperCase();
        if (/^[A-Z0-9]+$/.test(ext)) return ext;
    }
    if (safeMime === 'application/pdf') return 'PDF';
    if (safeMime.startsWith('text/')) return 'TXT';
    if (safeMime.includes('zip')) return 'ZIP';
    if (safeMime.includes('json')) return 'JSON';
    if (safeMime.includes('word')) return 'DOC';
    if (safeMime.includes('sheet') || safeMime.includes('excel')) return 'XLS';
    return 'DOC';
}

/**
 * Extract candidate HTTP or HTTPS links from message text while rejecting unsafe schemes.
 * @param {*} rawText - rawText value.
 */
function extractSafeUrlsFromText(rawText) {
    if (typeof rawText !== 'string' || !rawText) return [];
    const matches = rawText.match(/(?:https?:\/\/|www\.)[^\s<>"'`]+/gi);
    if (!matches || !matches.length) return [];
    const seen = new Set();
    const urls = [];
    for (let raw of matches) {
        raw = raw.replace(/[.,;!?:'"]+$/, '');
        while (raw.endsWith(')') && (raw.match(/\(/g) || []).length < (raw.match(/\)/g) || []).length) {
            raw = raw.slice(0, -1);
        }
        const candidate = /^www\./i.test(raw) ? `https://${raw}` : raw;
        const safeUrl = WalletStore.sanitizeHttpUrl(candidate, 1024);
        if (safeUrl && !seen.has(safeUrl)) {
            seen.add(safeUrl);
            urls.push(safeUrl);
        }
    }
    return urls;
}

/**
 * Retrieve and sanitize Open Graph metadata for a link preview.
 * @param {*} rawUrl - rawUrl value.
 */
async function fetchOpenGraphPreview(rawUrl) {
    const safeUrl = WalletStore.sanitizeHttpUrl(rawUrl, 1024);
    if (!safeUrl || typeof fetch !== 'function' || typeof DOMParser === 'undefined') return null;

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), 7000) : null;
    try {
        const response = await fetch(safeUrl, {
            method: 'GET',
            mode: 'cors',
            credentials: 'omit',
            redirect: 'follow',
            signal: controller ? controller.signal : undefined,
            headers: { Accept: 'text/html,application/xhtml+xml' }
        });
        if (!response.ok) return null;
        const contentType = (response.headers.get('content-type') || '').toLowerCase();
        if (contentType && !contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) return null;
        const html = await response.text();
        if (!html || html.length > 2 * 1024 * 1024) return null;

        const doc = new DOMParser().parseFromString(html, 'text/html');
        /**
         * Read a metadata value from the parsed link-preview document.
         * @param {*} property - property value.
         */
const readMeta = (property) => {
            const node = doc.querySelector(
                `meta[property="${property}"], meta[name="${property}"]`
            );
            return node ? String(node.getAttribute('content') || '').trim() : '';
        };
        const baseUrl = response.url || safeUrl;
        const title = readMeta('og:title');
        const description = readMeta('og:description');
        const rawImage = readMeta('og:image');
        const rawCanonical = readMeta('og:url');
        /**
         * Resolve and validate a URL found in untrusted link-preview metadata.
         * @param {*} value - value value.
         */
const resolveSafeUrl = (value) => {
            if (!value) return '';
            try {
                const resolved = new URL(value, baseUrl);
                return /^https?:$/.test(resolved.protocol)
                    ? WalletStore.sanitizeHttpUrl(resolved.href, 2048)
                    : '';
            } catch (_) {
                return '';
            }
        };
        const image = resolveSafeUrl(rawImage);
        const canonicalUrl = resolveSafeUrl(rawCanonical) || safeUrl;
        if (!title && !description && !image) return null;
        return { title, description, image, canonicalUrl };
    } catch (_) {
        return null;
    } finally {
        if (timeoutId) clearTimeout(timeoutId);
    }
}

/**
 * Open the media gallery for a peer conversation and render its available attachments.
 * @param {*} peerId - peerId value.
 * @param {*} contactName - contactName value.
 */
export function openConversationMediaModal(peerId, contactName = '') {
    if (!peerId) return;
    const contact = findContact(peerId);
    const displayName = contactName || (contact && contact.nickname) || `Contact ${peerId.slice(0, 6)}`;

    let isClosed = false;
    let userPickedTab = false;
    let activeTab = 'images';
    let selectionMode = false;
    const selectedKeys = new Set();
    const galleryAudioEl = new Audio();
    galleryAudioEl.preload = 'auto';
    const SILENT_AUDIO_PRIMER = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
    const AUDIO_PLAY_ICON_SVG = '<svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="7 4 20 12 7 20 7 4"></polygon></svg>';
    const AUDIO_PAUSE_ICON_SVG = '<svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"></rect><rect x="14" y="4" width="4" height="16" rx="1"></rect></svg>';
    let activeAudioKey = '';
    let activeAudioEntry = null;
    let audioPlaySeq = 0;
    let isSeekingAudio = false;
    let activeSheetCleanup = null;
    const cachedHrefs = new Map();
    const linkPreviewCache = new Map();
    const inflightLoads = new Map();
    let observer = null;

    const categories = [
        { id: 'images', label: 'Images', empty: 'No images shared in this conversation.' },
        { id: 'videos', label: 'Videos', empty: 'No videos shared in this conversation.' },
        { id: 'audio', label: 'Audio', empty: 'No audio shared in this conversation.' },
        { id: 'documents', label: 'Documents', empty: 'No documents shared in this conversation.' },
        { id: 'links', label: 'Links', empty: 'No links shared in this conversation.' }
    ];
    const buckets = { images: [], videos: [], audio: [], documents: [], links: [] };

    const card = document.createElement('div');
    card.className = 'wa-media-gallery-modal';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-label', `Media, links, and documents from ${displayName}`);

    const header = document.createElement('header');
    header.className = 'wa-mg-header';

    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'wa-mg-icon-btn';
    backBtn.setAttribute('aria-label', 'Back to contact profile');
    backBtn.title = 'Back';
    setSvgContent(backBtn, '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"></polyline></svg>');
    backBtn.addEventListener('click', () => openContactInfo());

    const headerText = document.createElement('div');
    headerText.className = 'wa-mg-header-text';
    const titleEl = document.createElement('h3');
    titleEl.className = 'wa-mg-title';
    titleEl.textContent = displayName;
    const subtitleEl = document.createElement('div');
    subtitleEl.className = 'wa-mg-subtitle';
    subtitleEl.textContent = 'Media, links, and documents · loading…';
    headerText.appendChild(titleEl);
    headerText.appendChild(subtitleEl);

    const selectToggleBtn = document.createElement('button');
    selectToggleBtn.type = 'button';
    selectToggleBtn.className = 'wa-mg-header-text-btn hidden';
    selectToggleBtn.textContent = 'Select';
    selectToggleBtn.addEventListener('click', () => {
        enterSelectionMode();
    });

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wa-mg-icon-btn';
    closeBtn.setAttribute('aria-label', 'Close gallery');
    closeBtn.title = 'Close';
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', closeOverlay);

    // Selection-mode contextual bar controls
    const exitSelectBtn = document.createElement('button');
    exitSelectBtn.type = 'button';
    exitSelectBtn.className = 'wa-mg-icon-btn hidden';
    exitSelectBtn.setAttribute('aria-label', 'Exit selection');
    exitSelectBtn.title = 'Cancel selection';
    exitSelectBtn.textContent = '✕';
    exitSelectBtn.addEventListener('click', () => exitSelectionMode());

    const selectCountEl = document.createElement('div');
    selectCountEl.className = 'wa-mg-select-count hidden';
    selectCountEl.textContent = '0 selected';

    const selectAllBtn = document.createElement('button');
    selectAllBtn.type = 'button';
    selectAllBtn.className = 'wa-mg-header-text-btn hidden';
    selectAllBtn.textContent = 'Select all';
    selectAllBtn.addEventListener('click', () => {
        const list = buckets[activeTab] || [];
        if (!list.length) return;
        const allSelected = list.every(entry => selectedKeys.has(entry.key));
        if (allSelected) {
            list.forEach(entry => selectedKeys.delete(entry.key));
        } else {
            list.forEach(entry => selectedKeys.add(entry.key));
        }
        syncHeaderSelectionUI();
        syncVisibleSelectionCheckmarks();
    });

    const deleteSelectedBtn = document.createElement('button');
    deleteSelectedBtn.type = 'button';
    deleteSelectedBtn.className = 'wa-mg-header-text-btn danger hidden';
    deleteSelectedBtn.textContent = 'Delete';
    deleteSelectedBtn.addEventListener('click', () => {
        const entries = getSelectedEntries();
        if (!entries.length) return;
        openDeleteConfirmSheet(entries);
    });

    header.appendChild(backBtn);
    header.appendChild(headerText);
    header.appendChild(selectToggleBtn);
    header.appendChild(closeBtn);
    header.appendChild(exitSelectBtn);
    header.appendChild(selectCountEl);
    header.appendChild(selectAllBtn);
    header.appendChild(deleteSelectedBtn);
    card.appendChild(header);

    const tabBar = document.createElement('div');
    tabBar.className = 'wa-mg-tabs';
    tabBar.setAttribute('role', 'tablist');
    tabBar.setAttribute('aria-label', 'Media categories');

    const tabButtons = new Map();
    categories.forEach(cat => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'wa-mg-tab';
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-selected', cat.id === activeTab ? 'true' : 'false');
        btn.dataset.tab = cat.id;
        btn.textContent = cat.label;
        btn.addEventListener('click', () => {
            userPickedTab = true;
            if (activeTab !== cat.id) {
                activeTab = cat.id;
                syncTabsUI();
                syncHeaderSelectionUI();
                renderActiveTab();
            }
        });
        tabButtons.set(cat.id, btn);
        tabBar.appendChild(btn);
    });
    card.appendChild(tabBar);

    const body = document.createElement('div');
    body.className = 'wa-mg-body';
    body.setAttribute('role', 'tabpanel');
    const loadingState = document.createElement('div');
    loadingState.className = 'wa-mg-state';
    loadingState.textContent = 'Loading encrypted media…';
    body.appendChild(loadingState);
    card.appendChild(body);

    const audioBar = document.createElement('div');
    audioBar.className = 'wa-mg-audio-bar hidden';
    audioBar.setAttribute('aria-label', 'Audio player');

    const audioBarPlayBtn = document.createElement('button');
    audioBarPlayBtn.type = 'button';
    audioBarPlayBtn.className = 'wa-mg-audio-bar-btn';
    audioBarPlayBtn.setAttribute('aria-label', 'Play or pause audio');
    setSvgContent(audioBarPlayBtn, AUDIO_PLAY_ICON_SVG);

    const audioBarMain = document.createElement('div');
    audioBarMain.className = 'wa-mg-audio-bar-main';

    const audioBarTitle = document.createElement('div');
    audioBarTitle.className = 'wa-mg-audio-bar-title';
    audioBarTitle.textContent = 'Audio';

    const audioBarTrack = document.createElement('div');
    audioBarTrack.className = 'wa-mg-audio-bar-track';

    const audioBarRange = document.createElement('input');
    audioBarRange.type = 'range';
    audioBarRange.className = 'wa-mg-audio-bar-range';
    audioBarRange.min = '0';
    audioBarRange.max = '1000';
    audioBarRange.value = '0';
    audioBarRange.setAttribute('aria-label', 'Playback progress');

    const audioBarTime = document.createElement('span');
    audioBarTime.className = 'wa-mg-audio-bar-time';
    audioBarTime.textContent = '0:00';

    audioBarTrack.appendChild(audioBarRange);
    audioBarTrack.appendChild(audioBarTime);
    audioBarMain.appendChild(audioBarTitle);
    audioBarMain.appendChild(audioBarTrack);

    const audioBarCloseBtn = document.createElement('button');
    audioBarCloseBtn.type = 'button';
    audioBarCloseBtn.className = 'wa-mg-audio-bar-close';
    audioBarCloseBtn.setAttribute('aria-label', 'Close audio player');
    audioBarCloseBtn.textContent = '✕';

    audioBar.appendChild(audioBarPlayBtn);
    audioBar.appendChild(audioBarMain);
    audioBar.appendChild(audioBarCloseBtn);
    card.appendChild(audioBar);

    /**
     * Close the currently displayed media-gallery action sheet.

     */
function closeActionSheet() {
        if (typeof activeSheetCleanup === 'function') {
            const fn = activeSheetCleanup;
            activeSheetCleanup = null;
            fn();
        }
    }

    /**
     * Check whether the active audio element has a usable source and media metadata.

     */
function isRealAudioLoaded() {
        return Boolean(
            galleryAudioEl.src &&
            galleryAudioEl.src !== SILENT_AUDIO_PRIMER &&
            galleryAudioEl.readyState >= 2
        );
    }

    /**
     * Wait for the selected audio item to become ready, ignoring stale playback requests.
     * @param {*} seq - seq value.
     */
function waitForAudioReady(seq) {
        if (galleryAudioEl.readyState >= 2) return Promise.resolve();
        return new Promise((resolve, reject) => {
            let timer = null;
            /**
             * Remove temporary audio event listeners and release resources for the pending load.

             */
const cleanup = () => {
                galleryAudioEl.removeEventListener('canplay', onReady);
                galleryAudioEl.removeEventListener('error', onError);
                if (timer) clearTimeout(timer);
            };
            /**
             * Handle successful audio readiness for the current gallery playback request.

             */
const onReady = () => {
                cleanup();
                if (isClosed || audioPlaySeq !== seq) {
                    reject(new Error('Audio playback was cancelled.'));
                    return;
                }
                resolve();
            };
            /**
             * Handle an audio loading or decoding error for the current playback request.

             */
const onError = () => {
                cleanup();
                reject(new Error('Audio could not be loaded.'));
            };
            galleryAudioEl.addEventListener('canplay', onReady);
            galleryAudioEl.addEventListener('error', onError);
            timer = setTimeout(() => {
                cleanup();
                reject(new Error('Audio loading timed out.'));
            }, 15000);
            if (galleryAudioEl.readyState >= 2) onReady();
        });
    }

    /**
     * Synchronize the gallery's audio controls with the current playback state.

     */
function syncAudioUiState() {
        const hasTrack = Boolean(activeAudioKey && activeAudioEntry);
        audioBar.classList.toggle('hidden', !hasTrack);
        if (hasTrack) {
            audioBarTitle.textContent = activeAudioEntry.fileName || 'Audio';
            const playing = isRealAudioLoaded() && !galleryAudioEl.paused && !galleryAudioEl.ended;
            setSvgContent(audioBarPlayBtn, playing ? AUDIO_PAUSE_ICON_SVG : AUDIO_PLAY_ICON_SVG);
            audioBarPlayBtn.setAttribute('aria-label', playing ? 'Pause audio' : 'Play audio');
            const dur = Number.isFinite(galleryAudioEl.duration) && galleryAudioEl.duration > 0 ? galleryAudioEl.duration : 0;
            const cur = Number.isFinite(galleryAudioEl.currentTime) ? galleryAudioEl.currentTime : 0;
            if (!isSeekingAudio) {
                audioBarRange.value = dur > 0 ? String(Math.round((cur / dur) * 1000)) : '0';
            }
            audioBarTime.textContent = dur > 0
                ? `${formatAudioTime(cur)} / ${formatAudioTime(dur)}`
                : formatAudioTime(cur);
        }
        body.querySelectorAll('.wa-mg-square-tile.is-audio').forEach((tile) => {
            const key = tile.getAttribute('data-entry-key');
            const isActive = hasTrack && key === activeAudioKey;
            const isPlaying = isActive && isRealAudioLoaded() && !galleryAudioEl.paused && !galleryAudioEl.ended;
            tile.classList.toggle('playing', isPlaying);
            tile.classList.toggle('active-audio', isActive);
            const iconBox = tile.querySelector('.wa-mg-audio-tile-icon');
            if (iconBox) {
                setSvgContent(iconBox, isPlaying ? AUDIO_PAUSE_ICON_SVG : AUDIO_PLAY_ICON_SVG);
            }
            const corner = tile.querySelector('.wa-mg-square-corner.audio');
            if (corner) {
                if (isActive && isRealAudioLoaded()) {
                    const cur = Number.isFinite(galleryAudioEl.currentTime) ? galleryAudioEl.currentTime : 0;
                    corner.textContent = formatAudioTime(cur);
                } else {
                    const defText = tile.getAttribute('data-default-corner') || '';
                    if (defText) corner.textContent = defText;
                }
            }
        });
    }

    /**
     * Stop the active gallery audio playback and reset its associated UI state.

     */
function stopActiveAudio() {
        audioPlaySeq += 1;
        try { galleryAudioEl.pause(); } catch (_) {}
        galleryAudioEl.removeAttribute('src');
        try { galleryAudioEl.load(); } catch (_) {}
        activeAudioKey = '';
        activeAudioEntry = null;
        isSeekingAudio = false;
        syncAudioUiState();
    }

    galleryAudioEl.addEventListener('loadedmetadata', () => {
        if (!isRealAudioLoaded() || isClosed) return;
        syncAudioUiState();
    });
    galleryAudioEl.addEventListener('timeupdate', () => {
        if (!isRealAudioLoaded() || isClosed) return;
        syncAudioUiState();
    });
    galleryAudioEl.addEventListener('play', () => {
        if (!isRealAudioLoaded() || isClosed) return;
        syncAudioUiState();
    });
    galleryAudioEl.addEventListener('pause', () => {
        if (!isRealAudioLoaded() || isClosed) return;
        syncAudioUiState();
    });
    galleryAudioEl.addEventListener('ended', () => {
        if (!isRealAudioLoaded() || isClosed) return;
        galleryAudioEl.currentTime = 0;
        syncAudioUiState();
    });
    galleryAudioEl.addEventListener('error', () => {
        if (!galleryAudioEl.src || galleryAudioEl.src === SILENT_AUDIO_PRIMER || isClosed) return;
        stopActiveAudio();
        setToast('Could not play this audio.');
        setTimeout(() => setToast(''), 2400);
    });

    audioBarPlayBtn.addEventListener('click', () => {
        if (!activeAudioKey || !activeAudioEntry) return;
        if (!isRealAudioLoaded()) {
            playAudioEntry(activeAudioEntry);
            return;
        }
        if (galleryAudioEl.paused) {
            const p = galleryAudioEl.play();
            if (p && typeof p.catch === 'function') {
                p.catch(() => {
                    setToast('Could not play this audio.');
                    setTimeout(() => setToast(''), 2400);
                });
            }
        } else {
            galleryAudioEl.pause();
        }
        syncAudioUiState();
    });

    audioBarRange.addEventListener('pointerdown', () => { isSeekingAudio = true; });
    audioBarRange.addEventListener('pointerup', () => { isSeekingAudio = false; });
    audioBarRange.addEventListener('input', () => {
        if (!isRealAudioLoaded()) return;
        const dur = Number.isFinite(galleryAudioEl.duration) && galleryAudioEl.duration > 0 ? galleryAudioEl.duration : 0;
        if (dur > 0) {
            const nextTime = (Number(audioBarRange.value) / 1000) * dur;
            galleryAudioEl.currentTime = nextTime;
            audioBarTime.textContent = `${formatAudioTime(nextTime)} / ${formatAudioTime(dur)}`;
        }
    });
    audioBarRange.addEventListener('change', () => { isSeekingAudio = false; });
    audioBarCloseBtn.addEventListener('click', stopActiveAudio);

    /**
     * Load and play the selected audio attachment from the conversation gallery.
     * @param {*} entry - entry value.
     */
async function playAudioEntry(entry) {
        if (!entry || !entry.hasMedia || isClosed) return;
        if (activeAudioKey === entry.key && isRealAudioLoaded()) {
            if (galleryAudioEl.paused) {
                const resumeP = galleryAudioEl.play();
                if (resumeP && typeof resumeP.catch === 'function') {
                    resumeP.catch(() => {
                        setToast('Could not resume this audio.');
                        setTimeout(() => setToast(''), 2400);
                    });
                }
            } else {
                galleryAudioEl.pause();
            }
            syncAudioUiState();
            return;
        }

        const seq = ++audioPlaySeq;
        activeAudioKey = entry.key;
        activeAudioEntry = entry;
        syncAudioUiState();

        const cached = cachedHrefs.get(entry.item.msgId);
        if (cached && cached.href) {
            try {
                galleryAudioEl.pause();
                galleryAudioEl.src = cached.href;
                galleryAudioEl.currentTime = 0;
                galleryAudioEl.load();
                await waitForAudioReady(seq);
                if (isClosed || audioPlaySeq !== seq || activeAudioKey !== entry.key) return;
                await galleryAudioEl.play();
                if (isClosed || audioPlaySeq !== seq) return;
                syncAudioUiState();
            } catch (_) {
                if (audioPlaySeq === seq && !isClosed) {
                    stopActiveAudio();
                    setToast('Could not play this audio.');
                    setTimeout(() => setToast(''), 2400);
                }
            }
            return;
        }

        try {
            galleryAudioEl.pause();
            galleryAudioEl.src = SILENT_AUDIO_PRIMER;
            const unlockPromise = galleryAudioEl.play();
            if (unlockPromise && typeof unlockPromise.catch === 'function') {
                unlockPromise.catch(() => {});
            }
        } catch (_) {}

        try {
            const res = await getCachedMediaUrl(entry.item);
            if (isClosed || audioPlaySeq !== seq || activeAudioKey !== entry.key) return;
            if (!res || !res.href) {
                stopActiveAudio();
                setToast('Audio unavailable.');
                setTimeout(() => setToast(''), 2200);
                return;
            }
            galleryAudioEl.pause();
            galleryAudioEl.src = res.href;
            galleryAudioEl.currentTime = 0;
            galleryAudioEl.load();
            await waitForAudioReady(seq);
            if (isClosed || audioPlaySeq !== seq || activeAudioKey !== entry.key) return;
            await galleryAudioEl.play();
            if (isClosed || audioPlaySeq !== seq) return;
            syncAudioUiState();
        } catch (_) {
            if (audioPlaySeq === seq && !isClosed) {
                stopActiveAudio();
                setToast('Could not play this audio.');
                setTimeout(() => setToast(''), 2400);
            }
        }
    }

    /**
     * Retrieve a cached object URL for a media item when one is available.
     * @param {*} item - item value.
     */
function getCachedMediaUrl(item) {
        if (cachedHrefs.has(item.msgId)) {
            return Promise.resolve(cachedHrefs.get(item.msgId));
        }
        if (inflightLoads.has(item.msgId)) {
            return inflightLoads.get(item.msgId);
        }
        const p = resolveConversationMediaHref(peerId, item)
            .then((res) => {
                if (isClosed) {
                    if (res.isTempObjectUrl) {
                        try { URL.revokeObjectURL(res.href); } catch (_) {}
                    }
                    return null;
                }
                cachedHrefs.set(item.msgId, res);
                return res;
            })
            .finally(() => {
                inflightLoads.delete(item.msgId);
            });
        inflightLoads.set(item.msgId, p);
        return p;
    }

    /**
     * Return the number of media entries across all gallery categories.

     */
function totalAllItemsCount() {
        return categories.reduce((sum, cat) => sum + buckets[cat.id].length, 0);
    }

    /**
     * Update the gallery header subtitle to reflect its current category and item count.

     */
function updateHeaderSubtitle() {
        const totalCount = totalAllItemsCount();
        subtitleEl.textContent = totalCount === 1
            ? 'Media, links, and documents · 1 item'
            : `Media, links, and documents · ${totalCount} items`;
        selectToggleBtn.classList.toggle('hidden', selectionMode || (buckets[activeTab] || []).length === 0);
    }

    /**
     * Return the media gallery entries currently selected for bulk actions.

     */
function getSelectedEntries() {
        const found = [];
        for (const cat of categories) {
            for (const entry of buckets[cat.id]) {
                if (selectedKeys.has(entry.key)) found.push(entry);
            }
        }
        return found;
    }

    /**
     * Update the gallery header controls for the current selection mode.

     */
function syncHeaderSelectionUI() {
        header.classList.toggle('selecting', selectionMode);
        backBtn.classList.toggle('hidden', selectionMode);
        headerText.classList.toggle('hidden', selectionMode);
        closeBtn.classList.toggle('hidden', selectionMode);
        selectToggleBtn.classList.toggle('hidden', selectionMode || (buckets[activeTab] || []).length === 0);

        exitSelectBtn.classList.toggle('hidden', !selectionMode);
        selectCountEl.classList.toggle('hidden', !selectionMode);
        selectAllBtn.classList.toggle('hidden', !selectionMode);
        deleteSelectedBtn.classList.toggle('hidden', !selectionMode);

        if (selectionMode) {
            const count = selectedKeys.size;
            selectCountEl.textContent = `${count} selected`;
            deleteSelectedBtn.disabled = count === 0;
            const list = buckets[activeTab] || [];
            const allSelected = list.length > 0 && list.every(e => selectedKeys.has(e.key));
            selectAllBtn.textContent = allSelected ? 'Deselect all' : 'Select all';
        }
    }

    /**
     * Refresh selection checkmarks on all currently rendered gallery tiles.

     */
function syncVisibleSelectionCheckmarks() {
        body.querySelectorAll('[data-entry-key]').forEach((el) => {
            const key = el.getAttribute('data-entry-key');
            const checked = selectionMode && selectedKeys.has(key);
            el.classList.toggle('selected', checked);
            el.classList.toggle('selecting-mode', selectionMode);
            const box = el.querySelector('.wa-mg-check');
            if (box) box.textContent = checked ? '✓' : '';
        });
    }

    /**
     * Enter bulk-selection mode and optionally select the supplied initial entry.
     * @param {*} initialEntry - initialEntry value.
     */
function enterSelectionMode(initialEntry = null) {
        stopActiveAudio();
        selectionMode = true;
        if (initialEntry) selectedKeys.add(initialEntry.key);
        syncHeaderSelectionUI();
        syncVisibleSelectionCheckmarks();
    }

    /**
     * Exit bulk-selection mode and clear the current gallery selection.

     */
function exitSelectionMode() {
        selectionMode = false;
        selectedKeys.clear();
        syncHeaderSelectionUI();
        syncVisibleSelectionCheckmarks();
    }

    /**
     * Toggle a gallery entry's selected state and update selection controls.
     * @param {*} entry - entry value.
     */
function toggleSelection(entry) {
        if (selectedKeys.has(entry.key)) selectedKeys.delete(entry.key);
        else selectedKeys.add(entry.key);
        syncHeaderSelectionUI();
        syncVisibleSelectionCheckmarks();
    }

    /**
     * Synchronize gallery category tabs with the currently active category.

     */
function syncTabsUI() {
        categories.forEach(cat => {
            const btn = tabButtons.get(cat.id);
            if (!btn) return;
            const count = buckets[cat.id].length;
            const selected = cat.id === activeTab;
            btn.classList.toggle('active', selected);
            btn.setAttribute('aria-selected', selected ? 'true' : 'false');
            btn.textContent = count > 0 ? `${cat.label} (${count})` : cat.label;
        });
    }

    /**
     * Disconnect the gallery's active intersection observer, if any.

     */
function disconnectObserver() {
        if (observer) {
            observer.disconnect();
            observer = null;
        }
    }

    /**
     * Delete the selected gallery entries and refresh the affected conversation media view.
     * @param {*} entries - entries value.
     */
async function executeDeleteEntries(entries) {
        const uniqueMsgIds = Array.from(new Set(entries.map(e => e.msgId).filter(Boolean)));
        if (!uniqueMsgIds.length) return;
        const msgIdSet = new Set(uniqueMsgIds);

        stopActiveAudio();
        await deleteMessagesLocal(uniqueMsgIds, peerId);
        if (isClosed) return;

        for (const id of uniqueMsgIds) {
            const cached = cachedHrefs.get(id);
            if (cached && cached.isTempObjectUrl && cached.href) {
                try { URL.revokeObjectURL(cached.href); } catch (_) {}
            }
            cachedHrefs.delete(id);
        }

        for (const cat of categories) {
            buckets[cat.id] = buckets[cat.id].filter(entry => !msgIdSet.has(entry.msgId));
        }
        selectedKeys.clear();
        selectionMode = false;
        updateHeaderSubtitle();
        syncTabsUI();
        syncHeaderSelectionUI();
        renderActiveTab();
        setToast(uniqueMsgIds.length === 1 ? 'Item deleted' : `${uniqueMsgIds.length} items deleted`);
        setTimeout(() => setToast(''), 2200);
    }

    /**
     * Open the shared bottom action sheet and render its supplied content.
     * @param {*} renderFn - renderFn value.
     */
function openSheet(renderFn) {
        closeActionSheet();
        const backdrop = document.createElement('div');
        backdrop.className = 'wa-mg-sheet-backdrop';
        const sheet = document.createElement('div');
        sheet.className = 'wa-mg-sheet';
        sheet.setAttribute('role', 'dialog');
        sheet.setAttribute('aria-modal', 'true');
        backdrop.appendChild(sheet);

        /**
         * Dismiss the currently open action sheet and release its temporary state.

         */
const dismiss = () => {
            if (backdrop.parentNode) backdrop.remove();
            if (activeSheetCleanup === dismiss) activeSheetCleanup = null;
        };
        activeSheetCleanup = dismiss;
        backdrop.addEventListener('click', (ev) => {
            if (ev.target === backdrop) dismiss();
        });
        renderFn(sheet, dismiss);
        card.appendChild(backdrop);
    }

    /**
     * Open a confirmation sheet for deleting the supplied media entries.
     * @param {*} entries - entries value.
     */
function openDeleteConfirmSheet(entries) {
        const uniqueCount = new Set(entries.map(e => e.msgId)).size;
        const hasLinkOrCaption = entries.some(e => e.category === 'links');
        openSheet((sheet, dismiss) => {
            const title = document.createElement('div');
            title.className = 'wa-mg-sheet-title';
            title.textContent = uniqueCount === 1
                ? 'Delete this item from this device?'
                : `Delete ${uniqueCount} items from this device?`;

            const desc = document.createElement('p');
            desc.className = 'wa-mg-sheet-desc';
            desc.textContent = hasLinkOrCaption
                ? 'The corresponding message will be removed from your local history.'
                : 'The selected files will be removed from your local history.';

            const actionsRow = document.createElement('div');
            actionsRow.className = 'wa-mg-sheet-confirm-actions';

            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'wa-mg-sheet-btn';
            cancelBtn.textContent = 'Cancel';
            cancelBtn.addEventListener('click', dismiss);

            const confirmBtn = document.createElement('button');
            confirmBtn.type = 'button';
            confirmBtn.className = 'wa-mg-sheet-btn danger-solid';
            confirmBtn.textContent = 'Delete';
            confirmBtn.addEventListener('click', async () => {
                confirmBtn.disabled = true;
                confirmBtn.textContent = 'Deleting…';
                try {
                    await executeDeleteEntries(entries);
                    dismiss();
                } catch (_) {
                    confirmBtn.disabled = false;
                    confirmBtn.textContent = 'Delete';
                    setToast('Could not delete the selected items.');
                    setTimeout(() => setToast(''), 2200);
                }
            });

            actionsRow.appendChild(cancelBtn);
            actionsRow.appendChild(confirmBtn);
            sheet.appendChild(title);
            sheet.appendChild(desc);
            sheet.appendChild(actionsRow);
        });
    }

    /**
     * Open a details sheet showing metadata for the selected media entry.
     * @param {*} entry - entry value.
     */
function openInfoSheet(entry) {
        openSheet((sheet, dismiss) => {
            const title = document.createElement('div');
            title.className = 'wa-mg-sheet-title';
            title.textContent = 'Information';

            const infoList = document.createElement('div');
            infoList.className = 'wa-mg-info-rows';
            /**
             * Append a labeled metadata row to the media information sheet.
             * @param {*} label - label value.
             * @param {*} value - value value.
             */
const addInfoRow = (label, value) => {
                if (!value) return;
                const row = document.createElement('div');
                row.className = 'wa-mg-info-item';
                const lEl = document.createElement('span');
                lEl.className = 'wa-mg-info-k';
                lEl.textContent = label;
                const vEl = document.createElement('span');
                vEl.className = 'wa-mg-info-v';
                vEl.textContent = value;
                row.appendChild(lEl);
                row.appendChild(vEl);
                infoList.appendChild(row);
            };

            const catNames = {
                images: 'Image',
                videos: 'Video',
                audio: 'Audio',
                documents: 'Document',
                links: 'Shared link'
            };
            addInfoRow(entry.category === 'links' ? 'URL' : 'File', entry.category === 'links' ? entry.url : entry.fileName);
            addInfoRow('Category', catNames[entry.category] || 'File');
            if (entry.category !== 'links') {
                addInfoRow('MIME type', entry.safeMime || 'Unknown');
                addInfoRow('Size', entry.sizeText || '—');
            }
            addInfoRow(
                'Source',
                entry.item.direction === 'out' ? 'Sent by you' : `Received from ${displayName}`
            );
            addInfoRow('Date and time', formatMediaDateFull(entry.item.createdAt));
            if (entry.item.text && entry.item.text.trim()) {
                addInfoRow(entry.category === 'links' ? 'Message' : 'Caption', entry.item.text.trim());
            }

            const closeInfoBtn = document.createElement('button');
            closeInfoBtn.type = 'button';
            closeInfoBtn.className = 'wa-mg-sheet-btn';
            closeInfoBtn.textContent = 'Close';
            closeInfoBtn.addEventListener('click', dismiss);

            sheet.appendChild(title);
            sheet.appendChild(infoList);
            sheet.appendChild(closeInfoBtn);
        });
    }

    /**
     * Open the context menu for a media gallery entry.
     * @param {*} entry - entry value.
     */
function openItemContextMenu(entry) {
        openSheet((sheet, dismiss) => {
            const head = document.createElement('div');
            head.className = 'wa-mg-sheet-head';
            const title = document.createElement('div');
            title.className = 'wa-mg-sheet-title';
            title.textContent = entry.category === 'links' ? (entry.host || entry.url) : entry.fileName;
            const sub = document.createElement('div');
            sub.className = 'wa-mg-sheet-sub';
            sub.textContent = entry.metaText;
            head.appendChild(title);
            head.appendChild(sub);
            sheet.appendChild(head);

            /**
             * Create and append an action button to the current media context menu.
             * @param {*} label - label value.
             * @param {*} onClick - onClick value.
             * @param {*} extraClass - extraClass value.
             */
const addBtn = (label, onClick, extraClass = '') => {
                const b = document.createElement('button');
                b.type = 'button';
                b.className = `wa-mg-sheet-item ${extraClass}`.trim();
                b.textContent = label;
                b.addEventListener('click', () => onClick(b));
                sheet.appendChild(b);
                return b;
            };

            addBtn('View information', () => {
                openInfoSheet(entry);
            });

            if (entry.category === 'links') {
                addBtn('Copy link', () => {
                    dismiss();
                    copyText(entry.url, 'Link copied');
                });
            } else if (entry.hasMedia) {
                addBtn('Download file', (btn) => {
                    downloadConversationFileLazy(peerId, entry.item, btn).then(dismiss);
                });
            }

            addBtn('Select', () => {
                dismiss();
                enterSelectionMode(entry);
            });

            addBtn('Delete', () => {
                openDeleteConfirmSheet([entry]);
            }, 'danger');

            addBtn('Cancel', dismiss, 'cancel');
        });
    }

    /**
     * Bind tap, long-press, and context-menu gestures to a media gallery tile.
     * @param {*} el - el value.
     * @param {*} entry - entry value.
     * @param {*} onShortTap - onShortTap value.
     */
function bindTileGestures(el, entry, onShortTap) {
        let pressTimer = null;
        let longPressed = false;
        let startX = 0;
        let startY = 0;

        /**
         * Clear the pending long-press timer for the current gallery tile.

         */
const clearTimer = () => {
            if (pressTimer) {
                clearTimeout(pressTimer);
                pressTimer = null;
            }
        };

        el.addEventListener('pointerdown', (e) => {
            if (e.button && e.button !== 0) return;
            longPressed = false;
            startX = e.clientX;
            startY = e.clientY;
            clearTimer();
            pressTimer = setTimeout(() => {
                pressTimer = null;
                longPressed = true;
                if (selectionMode) {
                    toggleSelection(entry);
                } else {
                    openItemContextMenu(entry);
                }
            }, 450);
        });

        el.addEventListener('pointermove', (e) => {
            if (!pressTimer) return;
            if (Math.abs(e.clientX - startX) > 10 || Math.abs(e.clientY - startY) > 10) {
                clearTimer();
            }
        });

        el.addEventListener('pointerup', clearTimer);
        el.addEventListener('pointercancel', clearTimer);
        el.addEventListener('pointerleave', clearTimer);

        el.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            clearTimer();
            if (selectionMode) toggleSelection(entry);
            else openItemContextMenu(entry);
        });

        el.addEventListener('click', (e) => {
            if (longPressed) {
                longPressed = false;
                e.preventDefault();
                e.stopPropagation();
                return;
            }
            if (selectionMode) {
                e.preventDefault();
                e.stopPropagation();
                toggleSelection(entry);
                return;
            }
            if (typeof onShortTap === 'function') {
                onShortTap(e);
            }
        });
    }

    /**
     * Create the visual badge used to indicate a selected gallery item.

     */
function createSelectionBadge() {
        const check = document.createElement('span');
        check.className = 'wa-mg-check';
        check.setAttribute('aria-hidden', 'true');
        return check;
    }

    /**
     * Render the currently selected media gallery category and its visible entries.

     */
function renderActiveTab() {
        disconnectObserver();
        stopActiveAudio();
        body.textContent = '';

        const catMeta = categories.find(c => c.id === activeTab) || categories[0];
        const list = buckets[activeTab] || [];

        if (!list.length) {
            const emptyEl = document.createElement('div');
            emptyEl.className = 'wa-mg-state';
            emptyEl.textContent = catMeta.empty;
            body.appendChild(emptyEl);
            return;
        }

        if (activeTab === 'images' || activeTab === 'videos' || activeTab === 'audio') {
            const grid = document.createElement('div');
            grid.className = 'wa-mg-square-grid';

            if (typeof IntersectionObserver !== 'undefined') {
                observer = new IntersectionObserver((entries) => {
                    entries.forEach((ioEntry) => {
                        if (!ioEntry.isIntersecting) return;
                        const target = ioEntry.target;
                        observer.unobserve(target);
                        if (typeof target._loadThumb === 'function') {
                            target._loadThumb();
                        }
                    });
                }, { root: body, rootMargin: '180px' });
            }

            list.forEach((entry) => {
                const tile = document.createElement('button');
                tile.type = 'button';
                tile.className = `wa-mg-square-tile is-${activeTab}`;
                tile.setAttribute('data-entry-key', entry.key);

                if (activeTab === 'images') {
                    tile.setAttribute('aria-label', `Image ${entry.fileName}`);
                    const img = document.createElement('img');
                    img.className = 'wa-mg-square-thumb hidden';
                    img.alt = entry.fileName;
                    img.referrerPolicy = 'no-referrer';

                    const fallback = document.createElement('div');
                    fallback.className = 'wa-mg-square-fallback';
                    fallback.textContent = entry.hasMedia ? '' : 'Unavailable';

                    tile.appendChild(img);
                    tile.appendChild(fallback);
                    tile.appendChild(createSelectionBadge());

                    tile._loadThumb = async () => {
                        if (!entry.hasMedia || isClosed) return;
                        try {
                            const res = await getCachedMediaUrl(entry.item);
                            if (!res || isClosed || !img.isConnected) return;
                            img.addEventListener('load', () => {
                                if (!img.isConnected) return;
                                img.classList.remove('hidden');
                                fallback.classList.add('hidden');
                            }, { once: true });
                            img.addEventListener('error', () => {
                                if (fallback.isConnected) fallback.textContent = 'Unavailable';
                            }, { once: true });
                            img.src = res.href;
                        } catch (_) {
                            if (fallback.isConnected) fallback.textContent = 'Unavailable';
                        }
                    };

                    bindTileGestures(tile, entry, async () => {
                        if (!entry.hasMedia) return;
                        const res = await getCachedMediaUrl(entry.item).catch(() => null);
                        if (res && res.href && !isClosed) {
                            openImageViewer(res.href, entry.fileName);
                        } else {
                            setToast('Could not open the image.');
                            setTimeout(() => setToast(''), 2200);
                        }
                    });
                } else if (activeTab === 'videos') {
                    tile.setAttribute('aria-label', `Video ${entry.fileName}`);
                    const videoThumb = document.createElement('video');
                    videoThumb.className = 'wa-mg-square-thumb hidden';
                    videoThumb.muted = true;
                    videoThumb.playsInline = true;
                    videoThumb.preload = 'metadata';

                    const fallback = document.createElement('div');
                    fallback.className = 'wa-mg-square-fallback wa-mg-square-video-bg';

                    const playBadge = document.createElement('span');
                    playBadge.className = 'wa-mg-square-play';
                    playBadge.setAttribute('aria-hidden', 'true');
                    setSvgContent(playBadge, '<svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>');

                    const corner = document.createElement('div');
                    corner.className = 'wa-mg-square-corner';
                    corner.textContent = entry.sizeText || formatMediaDateShort(entry.item.createdAt);

                    tile.appendChild(videoThumb);
                    tile.appendChild(fallback);
                    tile.appendChild(playBadge);
                    tile.appendChild(corner);
                    tile.appendChild(createSelectionBadge());

                    tile._loadThumb = async () => {
                        if (!entry.hasMedia || isClosed) return;
                        try {
                            const res = await getCachedMediaUrl(entry.item);
                            if (!res || isClosed || !videoThumb.isConnected) return;
                            videoThumb.addEventListener('loadeddata', () => {
                                if (!videoThumb.isConnected) return;
                                videoThumb.classList.remove('hidden');
                                fallback.classList.add('hidden');
                                if (Number.isFinite(videoThumb.duration) && videoThumb.duration > 0.25) {
                                    try { videoThumb.currentTime = 0.15; } catch (_) {}
                                }
                            }, { once: true });
                            videoThumb.src = res.href;
                        } catch (_) {}
                    };

                    bindTileGestures(tile, entry, async () => {
                        if (!entry.hasMedia) return;
                        const res = await getCachedMediaUrl(entry.item).catch(() => null);
                        if (res && res.href && !isClosed) {
                            openVideoViewer(res.href, entry.fileName);
                        } else {
                            setToast('Could not play this video.');
                            setTimeout(() => setToast(''), 2200);
                        }
                    });
                } else {
                    // Compact square audio tile
                    tile.setAttribute('aria-label', `Audio ${entry.fileName}`);
                    const defaultCornerText = entry.sizeText || formatMediaDateShort(entry.item.createdAt);
                    tile.setAttribute('data-default-corner', defaultCornerText);

                    const centerIcon = document.createElement('div');
                    centerIcon.className = 'wa-mg-audio-tile-icon';
                    centerIcon.setAttribute('aria-hidden', 'true');
                    setSvgContent(centerIcon, AUDIO_PLAY_ICON_SVG);

                    const audioLabel = document.createElement('div');
                    audioLabel.className = 'wa-mg-audio-tile-name';
                    audioLabel.textContent = entry.fileName;

                    const corner = document.createElement('div');
                    corner.className = 'wa-mg-square-corner audio';
                    corner.textContent = defaultCornerText;

                    tile.appendChild(centerIcon);
                    tile.appendChild(audioLabel);
                    tile.appendChild(corner);
                    tile.appendChild(createSelectionBadge());

                    tile._loadThumb = () => {
                        if (!entry.hasMedia || isClosed) return;
                        getCachedMediaUrl(entry.item).catch(() => null);
                    };

                    bindTileGestures(tile, entry, () => {
                        if (!entry.hasMedia || isClosed) {
                            setToast('Audio unavailable.');
                            setTimeout(() => setToast(''), 2000);
                            return;
                        }
                        openAudioViewer(async () => {
                            const res = await getCachedMediaUrl(entry.item);
                            if (!res || !res.href || isClosed) {
                                throw new Error('Audio unavailable.');
                            }
                            return res;
                        }, entry.fileName);
                    });
                }

                grid.appendChild(tile);
                if (observer && typeof tile._loadThumb === 'function') observer.observe(tile);
                else if (typeof tile._loadThumb === 'function') tile._loadThumb();
            });

            body.appendChild(grid);
            syncVisibleSelectionCheckmarks();
            return;
        }

        // Documents and links use clean lists without extra buttons on each row
        const listEl = document.createElement('div');
        listEl.className = 'wa-mg-clean-list';

        list.forEach((entry) => {
            if (activeTab === 'links') {
                const row = document.createElement('a');
                row.className = 'wa-mg-clean-row is-link';
                row.href = entry.url;
                row.target = '_blank';
                row.rel = 'noopener noreferrer';
                row.setAttribute('data-entry-key', entry.key);
                listEl.appendChild(row);

                const previewTask = linkPreviewCache.get(entry.url) ||
                    fetchOpenGraphPreview(entry.url).then(preview => preview || null);
                linkPreviewCache.set(entry.url, previewTask);

                previewTask.then(preview => {
                    if (isClosed || !row.isConnected) return;
                    row.appendChild(createSelectionBadge());

                    if (preview) {
                        row.classList.add('has-link-preview');
                        if (preview.image) {
                            const image = document.createElement('img');
                            image.className = 'wa-mg-link-preview-image';
                            image.alt = '';
                            image.referrerPolicy = 'no-referrer';
                            image.src = preview.image;
                            row.appendChild(image);
                        }
                    } else {
                        const iconBox = document.createElement('div');
                        iconBox.className = 'wa-mg-doc-ext is-link wa-mg-link-fallback';
                        iconBox.setAttribute('aria-hidden', 'true');
                        setSvgContent(iconBox, '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>');
                        row.appendChild(iconBox);
                    }

                    const infoCol = document.createElement('div');
                    infoCol.className = preview
                        ? 'wa-mg-row-main wa-mg-link-info'
                        : 'wa-mg-row-main';

                    const title = document.createElement('div');
                    title.className = 'wa-mg-item-name';
                    title.textContent = (preview && preview.title) || entry.host || entry.url;
                    infoCol.appendChild(title);

                    if (preview && preview.description) {
                        const description = document.createElement('div');
                        description.className = 'wa-mg-link-description';
                        description.textContent = preview.description;
                        infoCol.appendChild(description);
                    }

                    const urlLine = document.createElement('div');
                    urlLine.className = 'wa-mg-link-url';
                    urlLine.textContent = (preview && preview.canonicalUrl) || entry.url;

                    const meta = document.createElement('div');
                    meta.className = 'wa-mg-item-meta';
                    meta.textContent = entry.metaText;

                    infoCol.appendChild(urlLine);
                    infoCol.appendChild(meta);
                    row.appendChild(infoCol);
                    bindTileGestures(row, entry, null);
                    syncVisibleSelectionCheckmarks();
                });
                return;
            }

            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'wa-mg-clean-row';
            row.setAttribute('data-entry-key', entry.key);

            const extBox = document.createElement('div');
            extBox.className = 'wa-mg-doc-ext';
            extBox.setAttribute('aria-hidden', 'true');
            extBox.textContent = getFileExtensionBadge(entry.fileName, entry.safeMime);

            const infoCol = document.createElement('div');
            infoCol.className = 'wa-mg-row-main';
            const title = document.createElement('div');
            title.className = 'wa-mg-item-name';
            title.textContent = entry.fileName;
            const meta = document.createElement('div');
            meta.className = 'wa-mg-item-meta';
            meta.textContent = entry.hasMedia ? entry.metaText : `${entry.metaText} · Unavailable`;

            infoCol.appendChild(title);
            infoCol.appendChild(meta);

            row.appendChild(createSelectionBadge());
            row.appendChild(extBox);
            row.appendChild(infoCol);

            bindTileGestures(row, entry, () => {
                if (!entry.hasMedia) {
                    setToast('File unavailable.');
                    setTimeout(() => setToast(''), 2000);
                    return;
                }
                downloadConversationFileLazy(peerId, entry.item, row);
            });
            listEl.appendChild(row);
        });

        body.appendChild(listEl);
        syncVisibleSelectionCheckmarks();
    }

    /**
     * Handle keyboard navigation and dismissal while the media gallery is open.
     * @param {*} ev - ev value.
     */
const onKeyDown = (ev) => {
        if (ev.key === 'Escape') {
            if (document.getElementById('waImageLightbox')) {
                ev.stopPropagation();
                return;
            }
            if (activeSheetCleanup) {
                ev.stopPropagation();
                closeActionSheet();
                return;
            }
            if (selectionMode) {
                ev.stopPropagation();
                exitSelectionMode();
                return;
            }
            closeOverlay();
        }
    };
    document.addEventListener('keydown', onKeyDown);

    openOverlay(card, {
        onClose: () => {
            isClosed = true;
            closeActionSheet();
            document.removeEventListener('keydown', onKeyDown);
            disconnectObserver();
            stopActiveAudio();
            for (const res of cachedHrefs.values()) {
                if (res && res.isTempObjectUrl && res.href) {
                    try { URL.revokeObjectURL(res.href); } catch (_) {}
                }
            }
            cachedHrefs.clear();
            inflightLoads.clear();
        }
    });

    (async () => {
        try {
            const metadataList = await WalletStore.messages.listMediaMetadataByPeer(peerId, { includeText: true });
            for (const metaRec of metadataList) {
                if (isClosed) return;
                try {
                    const decryptedMeta = await decryptMessageFromStorage(metaRec, peerId, { metadataOnly: true });
                    const dateText = formatMediaDateShort(decryptedMeta.createdAt || Date.now());

                    if (decryptedMeta.kind !== 'text') {
                        const { kind, fileName, safeMime } = resolveItemMimeAndKind(decryptedMeta);
                        const hasMedia = Boolean(safeMime && (decryptedMeta.hasBlob || decryptedMeta.dataUrl));
                        const category = classifyMediaCategory(decryptedMeta, safeMime);
                        const typeLabel = safeMime || (kind === 'audio' ? 'Audio' : (kind === 'video' ? 'Video' : 'Document'));
                        const sizeText = decryptedMeta.fileSize > 0 ? formatFileSize(decryptedMeta.fileSize) : '';
                        const metaText = [typeLabel, sizeText, dateText].filter(Boolean).join(' · ');

                        buckets[category].push({
                            key: decryptedMeta.msgId,
                            msgId: decryptedMeta.msgId,
                            category,
                            item: decryptedMeta,
                            kind,
                            fileName,
                            safeMime,
                            hasMedia,
                            sizeText,
                            metaText
                        });
                    }

                    if (typeof decryptedMeta.text === 'string' && decryptedMeta.text.trim()) {
                        const urls = extractSafeUrlsFromText(decryptedMeta.text);
                        urls.forEach((url, idx) => {
                            let host = url;
                            try {
                                host = new URL(url).hostname.replace(/^www\./i, '');
                            } catch (_) {}
                            const snippet = decryptedMeta.text.trim();
                            const metaText = [
                                decryptedMeta.direction === 'out' ? 'You' : displayName,
                                dateText
                            ].filter(Boolean).join(' · ');
                            buckets.links.push({
                                key: `${decryptedMeta.msgId}::link_${idx}`,
                                msgId: decryptedMeta.msgId,
                                category: 'links',
                                item: decryptedMeta,
                                url,
                                host,
                                snippet,
                                fileName: host,
                                safeMime: 'text/uri-list',
                                hasMedia: true,
                                sizeText: '',
                                metaText
                            });
                        });
                    }
                } catch (_) {}
            }

            if (isClosed) return;
            updateHeaderSubtitle();

            if (!userPickedTab && buckets[activeTab].length === 0) {
                const firstNonEmpty = categories.find(c => buckets[c.id].length > 0);
                if (firstNonEmpty) activeTab = firstNonEmpty.id;
            }

            syncTabsUI();
            syncHeaderSelectionUI();
            renderActiveTab();
        } catch (_) {
            if (isClosed) return;
            subtitleEl.textContent = 'Media, links, and documents';
            body.textContent = '';
            const errEl = document.createElement('div');
            errEl.className = 'wa-mg-state';
            errEl.textContent = 'Could not load media from this conversation.';
            body.appendChild(errEl);
        }
    })();
}

/**
 * Open the contact information view for the currently selected conversation.

 */
export function openContactInfo() {
    if (!state.activePeerId) return;
    const peerId = state.activePeerId;
    state.wallet = WalletStore.loadWallet();
    const selfProfile = isSelfConversation(peerId);
    if (selfProfile) {
        const profile = state.wallet.profile || {};
        const name = WalletStore.cleanText(profile.nickname || '', 80) || 'Your messages';

        const card = document.createElement('div');
        card.className = 'wa-contact-info-modal';

        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'wa-modal-close';
        close.setAttribute('aria-label', 'Close');
        close.textContent = '✕';
        close.addEventListener('click', closeOverlay);
        card.appendChild(close);

        const avatar = document.createElement('div');
        avatar.className = 'wa-info-avatar';
        const avatarSrc = WalletStore.sanitizeAvatarUrl(profile.avatar || '');
        if (avatarSrc) {
            const img = document.createElement('img');
            img.src = avatarSrc;
            img.alt = name + ' avatar';
            img.title = 'Open full-size avatar';
            img.style.cursor = 'zoom-in';
            avatar.style.cursor = 'zoom-in';
            avatar.setAttribute('role', 'button');
            avatar.setAttribute('tabindex', '0');
            avatar.setAttribute('aria-label', 'Open full-size avatar');
            /**
             * Open the local profile avatar in the full-screen image viewer.

             */
const openAvatar = () => openImageViewer(avatarSrc, WalletStore.sanitizeFileName(name, 'profile') + '-avatar.jpg');
            avatar.addEventListener('click', openAvatar);
            avatar.addEventListener('keydown', event => {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    openAvatar();
                }
            });
            avatar.appendChild(img);
        } else {
            avatar.textContent = name.trim().charAt(0).toUpperCase() || '?';
        }
        card.appendChild(avatar);

        const nameEl = document.createElement('h3');
        nameEl.className = 'wa-info-name';
        nameEl.textContent = name;
        card.appendChild(nameEl);

        const ownLabel = document.createElement('div');
        ownLabel.className = 'wa-info-label';
        ownLabel.textContent = 'Your profile';
        card.appendChild(ownLabel);

        const mediaBtn = document.createElement('button');
        mediaBtn.type = 'button';
        mediaBtn.className = 'wa-modal-btn wa-info-media-btn';
        const mediaBtnLabel = document.createElement('span');
        mediaBtnLabel.textContent = 'Media, links, and documents';
        const mediaBtnArrow = document.createElement('span');
        mediaBtnArrow.setAttribute('aria-hidden', 'true');
        mediaBtnArrow.textContent = '›';
        mediaBtn.appendChild(mediaBtnLabel);
        mediaBtn.appendChild(mediaBtnArrow);
        mediaBtn.addEventListener('click', () => openConversationMediaModal(peerId, name));
        card.appendChild(mediaBtn);

        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'wa-modal-btn danger';
        clearBtn.textContent = 'Clear conversation';
        clearBtn.addEventListener('click', async () => {
            closeOverlay();
            await clearConversation(peerId);
        });
        card.appendChild(clearBtn);

        openOverlay(card);
        return;
    }

    const contact = findContact(peerId);
    const name = (contact && contact.nickname) || `Contact ${peerId.slice(0, 6)}`;
    const blocked = Boolean(contact && contact.status === 'blocked');
    const bio = WalletStore.cleanText((contact && contact.bio) || '', 300);
    const publicEmail = WalletStore.cleanText((contact && contact.publicEmail) || '', 120);
    const rawLinks = (contact && contact.links && typeof contact.links === 'object') ? contact.links : {};
    const profileLinks = [
        { label: 'Website', url: WalletStore.sanitizeHttpUrl(rawLinks.website || '', 256) },
        { label: 'GitHub', url: WalletStore.sanitizeHttpUrl(rawLinks.github || '', 256) }
    ];
    const socialUrls = [];
    /**
     * Validate and append a unique HTTP(S) social profile link.
     * @param {string} rawUrl - Candidate social link URL.
     */
    const pushSocial = (rawUrl) => {
        const safeUrl = WalletStore.sanitizeHttpUrl(rawUrl || '', 256);
        if (safeUrl && !socialUrls.includes(safeUrl)) socialUrls.push(safeUrl);
    };
    pushSocial(rawLinks.social);
    if (Array.isArray(rawLinks.socials)) {
        rawLinks.socials.slice(0, 20).forEach(pushSocial);
    }
    socialUrls.forEach((url, index) => {
        profileLinks.push({ label: socialUrls.length === 1 ? 'Social' : `Social ${index + 1}`, url });
    });
    const validProfileLinks = profileLinks.filter(item => Boolean(item.url));

    const card = document.createElement('div');
    card.className = 'wa-contact-info-modal';

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'wa-modal-close';
    close.setAttribute('aria-label', 'Close');
    close.textContent = '✕';
    close.addEventListener('click', closeOverlay);
    card.appendChild(close);

    const avatar = document.createElement('div');
    avatar.className = 'wa-info-avatar';
    const avatarSrc = WalletStore.sanitizeAvatarUrl((contact && contact.avatar) || '');
    if (avatarSrc) {
        const img = document.createElement('img');
        img.src = avatarSrc;
        img.alt = name + ' avatar';
        img.title = 'Open full-size avatar';
        img.style.cursor = 'zoom-in';
        avatar.style.cursor = 'zoom-in';
        avatar.setAttribute('role', 'button');
        avatar.setAttribute('tabindex', '0');
        avatar.setAttribute('aria-label', 'Open full-size avatar');
        /**
         * Open the contact avatar in the full-screen image viewer.

         */
const openAvatar = () => openImageViewer(avatarSrc, WalletStore.sanitizeFileName(name, 'contact') + '-avatar.jpg');
        avatar.addEventListener('click', openAvatar);
        avatar.addEventListener('keydown', event => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                openAvatar();
            }
        });
        avatar.appendChild(img);
    }
    card.appendChild(avatar);

    const nameEl = document.createElement('h3');
    nameEl.className = 'wa-info-name';
    nameEl.textContent = name;
    card.appendChild(nameEl);

    if (bio) {
        const bioEl = document.createElement('p');
        bioEl.className = 'wa-info-bio';
        bioEl.textContent = bio;
        card.appendChild(bioEl);
    }

    const iconRow = document.createElement('div');
    iconRow.className = 'wa-info-actions';
    const callsDisabled = blocked || !contact || contact.status !== 'accepted' || Boolean(state.voiceCall);

    const audioBtn = document.createElement('button');
    audioBtn.type = 'button';
    audioBtn.className = 'wa-icon-btn';
    audioBtn.title = 'Voice call';
    audioBtn.setAttribute('aria-label', 'Start voice call');
    audioBtn.disabled = callsDisabled;
    setSvgContent(audioBtn, '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.8 19.8 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.12 4.2 2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.12.9.33 1.78.62 2.62a2 2 0 0 1-.45 2.11L8 9.73a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.84.29 1.72.5 2.62.62A2 2 0 0 1 22 16.92z"></path></svg>');
    audioBtn.addEventListener('click', () => {
        closeOverlay();
        actions.startVoiceCall(peerId, 'audio').catch(() => {});
    });

    const videoBtn = document.createElement('button');
    videoBtn.type = 'button';
    videoBtn.className = 'wa-icon-btn';
    videoBtn.title = 'Video call';
    videoBtn.setAttribute('aria-label', 'Start video call');
    videoBtn.disabled = callsDisabled;
    setSvgContent(videoBtn, '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="6" width="13" height="12" rx="2"></rect><path d="m16 10 5-3v10l-5-3z"></path></svg>');
    videoBtn.addEventListener('click', () => {
        closeOverlay();
        actions.startVoiceCall(peerId, 'video').catch(() => {});
    });

    const shareBtn = document.createElement('button');
    shareBtn.type = 'button';
    shareBtn.className = 'wa-icon-btn';
    shareBtn.title = 'Share contact';
    shareBtn.setAttribute('aria-label', 'Share contact');
    setSvgContent(shareBtn, SHARE_ICON_SVG);
    shareBtn.addEventListener('click', () => {
        if (navigator.share) {
            navigator.share({ title: name, text: `${name}\n${peerId}` }).catch(() => {});
        } else {
            copyText(peerId, 'Copied ID');
        }
    });
    iconRow.appendChild(audioBtn);
    iconRow.appendChild(videoBtn);
    iconRow.appendChild(shareBtn);
    card.appendChild(iconRow);

    if (publicEmail || validProfileLinks.length > 0) {
        const publicLabel = document.createElement('div');
        publicLabel.className = 'wa-info-label';
        publicLabel.textContent = 'Public profile';
        card.appendChild(publicLabel);

        const publicCard = document.createElement('div');
        publicCard.className = 'wa-info-public-card';

        if (publicEmail) {
            const emailBtn = document.createElement('button');
            emailBtn.type = 'button';
            emailBtn.className = 'wa-info-public-row is-copy';
            emailBtn.setAttribute('aria-label', `Copy public email ${publicEmail}`);
            const emailTag = document.createElement('span');
            emailTag.className = 'wa-info-public-k';
            emailTag.textContent = 'E-mail';
            const emailVal = document.createElement('span');
            emailVal.className = 'wa-info-public-v';
            emailVal.textContent = publicEmail;
            emailBtn.appendChild(emailTag);
            emailBtn.appendChild(emailVal);
            emailBtn.addEventListener('click', () => copyText(publicEmail, 'Email copied'));
            publicCard.appendChild(emailBtn);
        }

        validProfileLinks.forEach((item) => {
            const linkRow = document.createElement('a');
            linkRow.className = 'wa-info-public-row is-link';
            linkRow.href = item.url;
            linkRow.target = '_blank';
            linkRow.rel = 'noopener noreferrer';
            const linkTag = document.createElement('span');
            linkTag.className = 'wa-info-public-k';
            linkTag.textContent = item.label;
            const linkVal = document.createElement('span');
            linkVal.className = 'wa-info-public-v';
            linkVal.textContent = item.url.replace(/^https?:\/\//i, '');
            linkRow.appendChild(linkTag);
            linkRow.appendChild(linkVal);
            publicCard.appendChild(linkRow);
        });

        card.appendChild(publicCard);
    }

    const idLabel = document.createElement('div');
    idLabel.className = 'wa-info-label';
    idLabel.textContent = 'Blockchain ID (tap to copy)';
    card.appendChild(idLabel);

    const idEl = document.createElement('div');
    idEl.className = 'wa-info-id';
    idEl.textContent = peerId;
    idEl.addEventListener('click', () => copyText(peerId, 'Copied ID'));
    card.appendChild(idEl);

    const safetyLabel = document.createElement('div');
    safetyLabel.className = 'wa-info-label';
    safetyLabel.textContent = 'Encryption safety number (tap to copy)';
    card.appendChild(safetyLabel);

    const safetyEl = document.createElement('div');
    safetyEl.className = 'wa-info-id';
    safetyEl.textContent = 'Computing…';
    card.appendChild(safetyEl);
    computeSafetyCode(peerId).then(code => {
        if (!safetyEl.isConnected) return;
        safetyEl.textContent = code || 'Unavailable';
        if (code) safetyEl.addEventListener('click', () => copyText(code, 'Safety number copied'));
    });

    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = 'wa-modal-btn wa-info-pin-btn';
    const pinLabelSpan = document.createElement('span');
    const pinBadgeIcon = document.createElement('span');
    pinBadgeIcon.setAttribute('aria-hidden', 'true');
    setSvgContent(pinBadgeIcon, '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"></path><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"></path></svg>');
    let isPinned = Boolean(contact && contact.pinned);
    /**
     * Synchronize the contact conversation's pin control with its current pinned state.

     */
const syncPinBtn = () => {
        pinBtn.classList.toggle('is-pinned', isPinned);
        pinLabelSpan.textContent = isPinned ? 'Unpin conversation' : 'Pin conversation to top';
    };
    syncPinBtn();
    pinBtn.appendChild(pinBadgeIcon);
    pinBtn.appendChild(pinLabelSpan);
    pinBtn.addEventListener('click', () => {
        ensureContactInWallet(peerId);
        state.wallet = WalletStore.loadWallet();
        const target = state.wallet.contacts.find(c => c.id === peerId);
        if (!target) return;
        isPinned = !Boolean(target.pinned);
        target.pinned = isPinned;
        target.pinnedAt = isPinned ? Date.now() : 0;
        WalletStore.saveWallet(state.wallet);
        syncPinBtn();
        renderContactsSidebar();
        setToast(isPinned ? 'Conversation pinned to top' : 'Conversation unpinned');
        setTimeout(() => setToast(''), 2000);
    });
    card.appendChild(pinBtn);

    const notesLabel = document.createElement('label');
    notesLabel.className = 'wa-info-label';
    notesLabel.textContent = 'Private notes (saved on this device only)';

    const notesBox = document.createElement('div');
    notesBox.className = 'wa-info-notes-box';

    const notesInput = document.createElement('textarea');
    notesInput.className = 'wa-info-notes-input';
    notesInput.rows = 3;
    notesInput.maxLength = 1000;
    notesInput.placeholder = 'Add private notes about this contact…';
    notesInput.value = WalletStore.cleanText((contact && contact.notes) || '', 1000);
    notesLabel.htmlFor = '';
    notesInput.setAttribute('aria-label', 'Private notes about this contact');

    const notesFoot = document.createElement('div');
    notesFoot.className = 'wa-info-notes-foot';
    const notesStatus = document.createElement('span');
    notesStatus.className = 'wa-info-notes-status';
    notesStatus.setAttribute('aria-live', 'polite');

    let lastSavedNote = notesInput.value;
    let contactDeleted = false;
    let noteSaveTimer = null;
    let noteFeedbackTimer = null;
    /**
     * Persist the edited private contact note to the local wallet record.

     */
const persistPrivateNote = () => {
        clearTimeout(noteSaveTimer);
        if (contactDeleted) return;
        const cleaned = WalletStore.cleanText(notesInput.value, 1000);
        if (cleaned === lastSavedNote) return;
        ensureContactInWallet(peerId);
        state.wallet = WalletStore.loadWallet();
        const target = state.wallet.contacts.find(c => c.id === peerId);
        if (!target) return;
        target.notes = cleaned;
        WalletStore.saveWallet(state.wallet);
        lastSavedNote = cleaned;
        notesStatus.textContent = 'Saved automatically on this device';
        clearTimeout(noteFeedbackTimer);
        noteFeedbackTimer = setTimeout(() => {
            if (notesStatus.isConnected) notesStatus.textContent = '';
        }, 2200);
    };
    notesInput.addEventListener('input', () => {
        notesStatus.textContent = 'Saving…';
        clearTimeout(noteSaveTimer);
        noteSaveTimer = setTimeout(persistPrivateNote, 600);
    });
    notesInput.addEventListener('blur', persistPrivateNote);

    notesFoot.appendChild(notesStatus);
    notesBox.appendChild(notesInput);
    notesBox.appendChild(notesFoot);
    card.appendChild(notesLabel);
    card.appendChild(notesBox);

    const mediaBtn = document.createElement('button');
    mediaBtn.type = 'button';
    mediaBtn.className = 'wa-modal-btn wa-info-media-btn';
    const mediaBtnLabel = document.createElement('span');
    mediaBtnLabel.textContent = 'Media, links, and documents';
    const mediaBtnArrow = document.createElement('span');
    mediaBtnArrow.setAttribute('aria-hidden', 'true');
    mediaBtnArrow.textContent = '›';
    mediaBtn.appendChild(mediaBtnLabel);
    mediaBtn.appendChild(mediaBtnArrow);
    mediaBtn.addEventListener('click', () => openConversationMediaModal(peerId, name));
    card.appendChild(mediaBtn);

    const shareChatBtn = document.createElement('button');
    shareChatBtn.type = 'button';
    shareChatBtn.className = 'wa-modal-btn';
    shareChatBtn.textContent = 'Share contact in conversation';
    shareChatBtn.addEventListener('click', () => {
        closeOverlay();
        openShareContactPicker(peerId);
    });
    card.appendChild(shareChatBtn);

    const contactDangerActions = document.createElement('div');
    contactDangerActions.className = 'wa-info-danger-actions';

    const blockBtn = document.createElement('button');
    blockBtn.type = 'button';
    blockBtn.className = 'wa-modal-btn danger';
    blockBtn.textContent = blocked ? 'Unblock' : 'Block';
    blockBtn.addEventListener('click', () => {
        setContactBlocked(peerId, !blocked);
        closeOverlay();
    });
    contactDangerActions.appendChild(blockBtn);

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'wa-modal-btn danger';
    deleteBtn.textContent = 'Delete';
    deleteBtn.addEventListener('click', async () => {
        const confirmed = await openConfirmDialog({
            title: 'Delete contact?',
            message: 'Delete this contact and permanently remove its conversation, messages, call history, and related local data from this device?',
            confirmLabel: 'Delete',
            cancelLabel: 'Cancel',
            danger: true
        });
        if (!confirmed) return;
        deleteBtn.disabled = true;
        try {
            await deleteContactLocal(peerId);
            await removePushForContact(peerId).catch(() => {});
            contactDeleted = true;
            clearTimeout(noteSaveTimer);
            closeOverlay();
            setToast('Contact deleted');
            setTimeout(() => setToast(''), 2200);
        } catch (error) {
            deleteBtn.disabled = false;
            setToast(error && error.message ? error.message : 'Could not delete this contact.');
            setTimeout(() => setToast(''), 3000);
        }
    });
    contactDangerActions.appendChild(deleteBtn);
    card.appendChild(contactDangerActions);

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'wa-modal-btn danger';
    clearBtn.textContent = 'Clear conversation';
    clearBtn.addEventListener('click', async () => {
        closeOverlay();
        await clearConversation(peerId);
    });
    card.appendChild(clearBtn);

    openOverlay(card, {
        onClose: () => {
            clearTimeout(noteSaveTimer);
            clearTimeout(noteFeedbackTimer);
            persistPrivateNote();
        }
    });
}

/**
 * Open the contact picker used to share a contact with the specified peer.
 * @param {*} sharedPeerId - sharedPeerId value.
 */
export function openShareContactPicker(sharedPeerId) {
    if (!WalletStore.isValidPeerKey(sharedPeerId)) return;
    const sharedContact = findContact(sharedPeerId);
    const sharedName = (sharedContact && sharedContact.nickname) ||
        ('Contact ' + sharedPeerId.slice(0, 6));
    const sharedAvatar = WalletStore.sanitizeAvatarUrl((sharedContact && sharedContact.avatar) || '');
    const recipients = (state.wallet.contacts || []).filter(contact =>
        contact.id !== sharedPeerId && contact.status === 'accepted'
    );

    const card = document.createElement('div');
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'wa-modal-close';
    close.setAttribute('aria-label', 'Close');
    close.textContent = '✕';
    close.addEventListener('click', closeOverlay);
    card.appendChild(close);

    const title = document.createElement('h3');
    title.className = 'wa-info-name';
    title.textContent = 'Share contact with';
    card.appendChild(title);

    if (!recipients.length) {
        const empty = document.createElement('div');
        empty.className = 'wa-info-label';
        empty.textContent = 'There are no other accepted contacts to share with.';
        card.appendChild(empty);
    }

    recipients.forEach(recipient => {
        const recipientName = recipient.nickname || ('Contact ' + recipient.id.slice(0, 6));
        const recipientAvatar = WalletStore.sanitizeAvatarUrl(recipient.avatar || '');

        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'wa-modal-btn wa-share-recipient';

        const avatar = document.createElement('div');
        avatar.className = 'wa-avatar wa-share-recipient-avatar';
        avatar.setAttribute('aria-hidden', 'true');
        if (recipientAvatar) {
            const image = document.createElement('img');
            image.src = recipientAvatar;
            image.alt = '';
            image.referrerPolicy = 'no-referrer';
            image.addEventListener('error', () => {
                image.remove();
                avatar.textContent = recipientName.trim().charAt(0).toUpperCase() || '?';
            }, { once: true });
            avatar.appendChild(image);
        } else {
            avatar.textContent = recipientName.trim().charAt(0).toUpperCase() || '?';
        }

        const name = document.createElement('span');
        name.className = 'wa-share-recipient-name';
        name.textContent = recipientName;

        button.appendChild(avatar);
        button.appendChild(name);
        button.addEventListener('click', async () => {
            closeOverlay();
            selectPeer(recipient.id);
            await actions.queueAndSendMessage('contact', {
                contactId: sharedPeerId,
                contactName: sharedName,
                contactAvatar: sharedAvatar
            });
        });
        card.appendChild(button);
    });

    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'wa-modal-btn';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', closeOverlay);
    card.appendChild(cancel);
    openOverlay(card);
}

/**
 * Forward a message to another peer while preserving its supported content metadata.
 * @param {*} message - message value.
 * @param {*} targetPeerId - targetPeerId value.
 */
async function forwardMessageToPeer(message, targetPeerId) {
    const payload = {
        text: typeof message.text === 'string' ? message.text : '',
        forwarded: true
    };
    if (message.kind === 'contact') {
        payload.contactId = message.contactId || '';
        payload.contactName = message.contactName || '';
        payload.contactAvatar = message.contactAvatar || '';
    }
    if (['audio', 'video', 'file'].includes(message.kind)) {
        let source = message;
        if (!(source.blob instanceof Blob) && !source.dataUrl) {
            const raw = await WalletStore.messages.get(message.msgId);
            if (raw) source = await restoreMessageFromStorage(raw, message.peerId);
        }
        if (source.blob instanceof Blob) {
            payload.blob = source.blob;
            payload.mimeType = source.mimeType || source.blob.type || '';
        } else if (source.dataUrl) {
            payload.dataUrl = source.dataUrl;
            payload.mimeType = source.mimeType || '';
        } else {
            throw new Error('The original media is unavailable on this device.');
        }
        payload.fileName = source.fileName || '';
    }
    closeOverlay();
    selectPeer(targetPeerId);
    await actions.queueAndSendMessage(message.kind, payload);
}

/**
 * Open the peer picker for forwarding the supplied message.
 * @param {*} message - message value.
 */
export function openForwardMessagePicker(message) {
    const card = document.createElement('div');
    const title = document.createElement('div');
    title.className = 'wa-info-label';
    title.textContent = 'Forward message to';
    card.appendChild(title);

    const contacts = (state.wallet.contacts || [])
        .filter(contact => contact && contact.status === 'accepted' && WalletStore.isValidPeerKey(contact.id))
        .sort((a, b) => (a.nickname || '').localeCompare(b.nickname || ''));

    if (!contacts.length) {
        const empty = document.createElement('p');
        empty.textContent = 'No accepted contacts available.';
        card.appendChild(empty);
    }

    contacts.forEach(contact => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'wa-modal-btn';
        button.textContent = contact.nickname || ('Contact ' + contact.id.slice(0, 6));
        button.addEventListener('click', async () => {
            button.disabled = true;
            try {
                await forwardMessageToPeer(message, contact.id);
            } catch (error) {
                button.disabled = false;
                setToast(error && error.message ? error.message : 'Could not forward this message.');
                setTimeout(() => setToast(''), 3000);
            }
        });
        card.appendChild(button);
    });

    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'wa-modal-btn';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', closeOverlay);
    card.appendChild(cancel);
    openOverlay(card);
}

/**
 * Update the local blocked state for a contact and synchronize its visible controls.
 * @param {*} peerId - peerId value.
 * @param {*} blocked - blocked value.
 */
export function setContactBlocked(peerId, blocked) {
    const normId = String(peerId || '').trim();
    if (!normId) return;
    ensureContactInWallet(normId);
    state.wallet = WalletStore.loadWallet();
    const c = state.wallet.contacts.find(x => x.id === normId);
    if (!c) return;
    c.status = blocked ? 'blocked' : 'accepted';
    WalletStore.saveWallet(state.wallet);
    if (blocked && state.client) state.client.disconnectPeer(normId);
    setPushBlocked(normId, blocked).catch(() => {});
    renderContactsSidebar();
    renderThread();
}

/**
 * Open a shared contact card and expose the available conversation or call actions.
 * @param {*} contactId - contactId value.
 * @param {*} contactName - contactName value.
 * @param {*} contactAvatar - contactAvatar value.
 * @param {*} shouldCall - shouldCall value.
 */
export function openSharedContact(contactId, contactName, contactAvatar, shouldCall) {
    if (!WalletStore.isValidPeerKey(contactId)) {
        setToast('Invalid shared contact.');
        setTimeout(() => setToast(''), 2500);
        return;
    }
    const normId = contactId;
    const existing = findContact(normId);
    if (existing && existing.status === 'blocked') {
        setToast('This contact is blocked. Unblock it before continuing.');
        setTimeout(() => setToast(''), 3000);
        return;
    }
    const safeName = WalletStore.cleanText(contactName || '', 80);
    const safeAvatar = WalletStore.sanitizeAvatarUrl(contactAvatar || '');
    ensureContactInWallet(normId, { nickname: safeName, avatar: safeAvatar });
    state.wallet = WalletStore.loadWallet();
    const savedContact = state.wallet.contacts.find(contact => contact.id === normId);
    if (savedContact) {
        if (!savedContact.nickname && safeName) savedContact.nickname = safeName;
        if (!savedContact.avatar && safeAvatar) savedContact.avatar = safeAvatar;
        WalletStore.saveWallet(state.wallet);
    }
    selectPeer(normId);
    if (shouldCall) actions.startVoiceCall(normId).catch(() => {});
}
