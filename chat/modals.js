/**
 * @file chat/modals.js
 * @description New conversation / QR scanner modal, contact info modal with calls & safety number & lazy files, contact sharing, and message menus.
 */

import { openImageViewer } from './media.js';
import {
  SHARE_ICON_SVG,
  actions,
  closeOverlay,
  computeSafetyCode,
  copyText,
  ensureContactInWallet,
  findContact,
  formatFileSize,
  formatShortTime,
  initialTargetId,
  openOverlay,
  previewTextForMessage,
  resolvePeerPublicKey,
  setReplyTo,
  setToast,
  state
} from './state.js';
import {
  clearConversation,
  decryptMessageFromStorage,
  deleteMessageLocal,
  restoreMessageFromStorage
} from './storage.js';
import { renderContactsSidebar, renderThread, selectPeer } from './ui.js';

export function parsePeerInput(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return '';
  if (WalletStore.isValidHexId(clean)) return clean.toLowerCase();
  try {
    const parsed = new URL(clean, window.location.href);
    const toParam = (parsed.searchParams.get('to') || '').trim();
    if (WalletStore.isValidHexId(toParam)) return toParam.toLowerCase();
  } catch (_) {}
  const match = clean.match(/(?:[?&#]to=|^)([0-9a-f]{64})(?:[&#\s]|$)/i);
  if (match && WalletStore.isValidHexId(match[1])) {
    return match[1].toLowerCase();
  }
  return '';
}

function buildOwnInviteLink() {
  if (!state.wallet || !state.wallet.identity || !WalletStore.isValidHexId(state.wallet.identity.id)) return '';
  const target = new URL('./chat.html', window.location.href);
  target.search = `?to=${encodeURIComponent(state.wallet.identity.id.toLowerCase())}`;
  return target.href;
}

let jsQrLoadPromise = null;
function loadJsQrFallback() {
  if (typeof window.jsQR === 'function') return Promise.resolve(window.jsQR);
  if (jsQrLoadPromise) return jsQrLoadPromise;
  jsQrLoadPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = './jsqr.js';
    script.async = true;
    script.onload = () => {
      if (typeof window.jsQR === 'function') resolve(window.jsQR);
      else reject(new Error('QR decoder unavailable.'));
    };
    script.onerror = () => {
      jsQrLoadPromise = null;
      reject(new Error('Could not load QR decoder.'));
    };
    document.head.appendChild(script);
  });
  return jsQrLoadPromise;
}

let nativeBarcodeDetectorPromise = null;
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
  close.onclick = closeOverlay;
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

  if (state.wallet && state.wallet.identity && WalletStore.isValidHexId(state.wallet.identity.id)) {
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
    copyLinkBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(buildOwnInviteLink());
        flashShare(true, 'Invite link copied');
      } catch (_) {
        flashShare(false, 'Could not copy link.');
      }
    };

    const copyIdBtn = document.createElement('button');
    copyIdBtn.type = 'button';
    copyIdBtn.className = 'wa-share-btn';
    copyIdBtn.textContent = 'Copy my ID';
    copyIdBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(state.wallet.identity.id);
        flashShare(true, 'ID copied');
      } catch (_) {
        flashShare(false, 'Could not copy ID.');
      }
    };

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

  function renderChoiceView() {
    stopCamera();
    bodySlot.textContent = '';

    const grid = document.createElement('div');
    grid.className = 'wa-choice-grid';

    const manualBtn = document.createElement('button');
    manualBtn.type = 'button';
    manualBtn.className = 'wa-choice-btn';
    manualBtn.innerHTML = `
      <span class="wa-choice-icon" aria-hidden="true">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>
      </span>
      <span class="wa-choice-label">Link or ID</span>
      <span class="wa-choice-desc">Paste invite link or ID manually</span>
    `;
    manualBtn.onclick = () => renderManualView();

    const qrBtn = document.createElement('button');
    qrBtn.type = 'button';
    qrBtn.className = 'wa-choice-btn';
    qrBtn.innerHTML = `
      <span class="wa-choice-icon" aria-hidden="true">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7"></rect><rect x="14" y="3" width="7" height="7"></rect><rect x="3" y="14" width="7" height="7"></rect><path d="M14 14h3v3h-3zM17 17h4v4h-4zM14 20h1M20 14h1"></path></svg>
      </span>
      <span class="wa-choice-label">Scan QR Code</span>
      <span class="wa-choice-desc">Use camera to scan wallet card</span>
    `;
    qrBtn.onclick = () => renderQrView();

    grid.appendChild(manualBtn);
    grid.appendChild(qrBtn);
    bodySlot.appendChild(grid);
  }

  function renderManualView() {
    stopCamera();
    bodySlot.textContent = '';

    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'wa-newchat-back';
    backBtn.textContent = '← Back';
    backBtn.onclick = renderChoiceView;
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

  async function renderQrView() {
    stopCamera();
    scanStopped = false;
    bodySlot.textContent = '';

    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'wa-newchat-back';
    backBtn.textContent = '← Back';
    backBtn.onclick = renderChoiceView;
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
    uploadBtn.onclick = () => imageInput.click();
    bodySlot.appendChild(imageInput);
    bodySlot.appendChild(uploadBtn);

    let nativeDetector = await getNativeQrDetector();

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
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error('Invalid image file.'));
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

async function downloadConversationFileLazy(peerId, item, downloadBtn) {
  downloadBtn.disabled = true;
  try {
    const rawRec = await WalletStore.messages.get(item.msgId);
    if (!rawRec) throw new Error('File record no longer exists.');
    const restored = await restoreMessageFromStorage(rawRec, peerId);
    const kind = restored.kind;
    const fileName = WalletStore.sanitizeFileName(
      restored.fileName || item.fileName,
      kind === 'audio' ? 'audio' : (kind === 'video' ? 'video' : 'file')
    );

    let href = '';
    let isTempObjectUrl = false;
    if (restored.blob instanceof Blob) {
      const safeMime = WalletStore.sanitizeMediaMime(restored.mimeType || restored.blob.type || '', kind);
      if (!safeMime) throw new Error('Blocked unsafe file type.');
      const typedBlob = restored.blob.type === safeMime ? restored.blob : new Blob([restored.blob], { type: safeMime });
      href = URL.createObjectURL(typedBlob);
      isTempObjectUrl = true;
    } else if (restored.dataUrl) {
      href = WalletStore.sanitizeMediaDataUrl(restored.dataUrl, kind);
    }
    if (!href) throw new Error('File content is unavailable.');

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

export function openContactInfo() {
  if (!state.activePeerId) return;
  const peerId = state.activePeerId;
  const contact = findContact(peerId);
  const name = (contact && contact.nickname) || `Contact ${peerId.slice(0, 6)}`;
  const blocked = Boolean(contact && contact.status === 'blocked');

  const card = document.createElement('div');
  card.className = 'wa-contact-info-modal';

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'wa-modal-close';
  close.setAttribute('aria-label', 'Close');
  close.textContent = '✕';
  close.onclick = closeOverlay;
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

  const iconRow = document.createElement('div');
  iconRow.className = 'wa-info-actions';
  const callsDisabled = blocked || !contact || contact.status !== 'accepted' || Boolean(state.voiceCall);

  const audioBtn = document.createElement('button');
  audioBtn.type = 'button';
  audioBtn.className = 'wa-icon-btn';
  audioBtn.title = 'Voice call';
  audioBtn.setAttribute('aria-label', 'Start voice call');
  audioBtn.disabled = callsDisabled;
  audioBtn.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.8 19.8 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.12 4.2 2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.12.9.33 1.78.62 2.62a2 2 0 0 1-.45 2.11L8 9.73a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.84.29 1.72.5 2.62.62A2 2 0 0 1 22 16.92z"></path></svg>';
  audioBtn.onclick = () => {
    closeOverlay();
    actions.startVoiceCall(peerId, 'audio').catch(() => {});
  };

  const videoBtn = document.createElement('button');
  videoBtn.type = 'button';
  videoBtn.className = 'wa-icon-btn';
  videoBtn.title = 'Video call';
  videoBtn.setAttribute('aria-label', 'Start video call');
  videoBtn.disabled = callsDisabled;
  videoBtn.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="6" width="13" height="12" rx="2"></rect><path d="m16 10 5-3v10l-5-3z"></path></svg>';
  videoBtn.onclick = () => {
    closeOverlay();
    actions.startVoiceCall(peerId, 'video').catch(() => {});
  };

  const shareBtn = document.createElement('button');
  shareBtn.type = 'button';
  shareBtn.className = 'wa-icon-btn';
  shareBtn.title = 'Share contact';
  shareBtn.setAttribute('aria-label', 'Share contact');
  shareBtn.innerHTML = SHARE_ICON_SVG;
  shareBtn.onclick = () => {
    if (navigator.share) {
      navigator.share({ title: name, text: `${name}\n${peerId}` }).catch(() => {});
    } else {
      copyText(peerId, 'Copied ID');
    }
  };
  iconRow.appendChild(audioBtn);
  iconRow.appendChild(videoBtn);
  iconRow.appendChild(shareBtn);
  card.appendChild(iconRow);

  const idLabel = document.createElement('div');
  idLabel.className = 'wa-info-label';
  idLabel.textContent = 'Blockchain ID (tap to copy)';
  card.appendChild(idLabel);

  const idEl = document.createElement('div');
  idEl.className = 'wa-info-id';
  idEl.textContent = peerId;
  idEl.onclick = () => copyText(peerId, 'Copied ID');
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
    if (code) safetyEl.onclick = () => copyText(code, 'Safety number copied');
  });

  const filesSection = document.createElement('section');
  filesSection.className = 'wa-info-files';
  const filesTitle = document.createElement('h4');
  filesTitle.className = 'wa-info-files-title';
  filesTitle.textContent = 'Conversation files';
  const filesList = document.createElement('div');
  filesList.className = 'wa-info-files-list';
  const filesLoading = document.createElement('div');
  filesLoading.className = 'wa-info-label';
  filesLoading.textContent = 'Loading files…';
  filesList.appendChild(filesLoading);
  filesSection.appendChild(filesTitle);
  filesSection.appendChild(filesList);
  card.appendChild(filesSection);

  (async () => {
    try {
      const metadataList = await WalletStore.messages.listMediaMetadataByPeer(peerId);
      const sharedFiles = [];
      for (const metaRec of metadataList) {
        if (!filesList.isConnected) return;
        try {
          const decryptedMeta = await decryptMessageFromStorage(metaRec, peerId, { metadataOnly: true });
          sharedFiles.push(decryptedMeta);
        } catch (_) {}
      }
      if (!filesList.isConnected) return;
      filesList.textContent = '';

      if (!sharedFiles.length) {
        const emptyFiles = document.createElement('div');
        emptyFiles.className = 'wa-info-label';
        emptyFiles.textContent = 'No files shared in this conversation.';
        filesList.appendChild(emptyFiles);
        return;
      }

      sharedFiles.forEach(item => {
        const kind = item.kind;
        const safeMime = WalletStore.sanitizeMediaMime(item.mimeType || '', kind);
        const hasMedia = Boolean(safeMime && (item.hasBlob || item.dataUrl));
        const fileName = WalletStore.sanitizeFileName(
          item.fileName,
          kind === 'audio' ? 'audio' : (kind === 'video' ? 'video' : 'file')
        );
        const row = document.createElement('div');
        row.className = 'wa-info-file-row';

        const details = document.createElement('div');
        details.className = 'wa-info-file-details';
        const fileLabel = document.createElement('div');
        fileLabel.className = 'wa-info-file-name';
        fileLabel.textContent = fileName;
        const fileMeta = document.createElement('div');
        fileMeta.className = 'wa-info-label';
        const typeLabel = kind === 'audio' ? 'Audio' : (kind === 'video' ? 'Video' : (item.mimeType || 'Document / image'));
        const sizeText = item.fileSize > 0 ? ' · ' + formatFileSize(item.fileSize) : '';
        fileMeta.textContent = typeLabel + sizeText + ' · ' + formatShortTime(item.createdAt || Date.now());
        details.appendChild(fileLabel);
        details.appendChild(fileMeta);

        if (hasMedia) {
          const downloadBtn = document.createElement('button');
          downloadBtn.type = 'button';
          downloadBtn.className = 'wa-info-file-download';
          downloadBtn.setAttribute('aria-label', 'Download ' + fileName);
          downloadBtn.title = 'Download file';
          downloadBtn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>';
          downloadBtn.onclick = () => downloadConversationFileLazy(peerId, item, downloadBtn);
          row.appendChild(details);
          row.appendChild(downloadBtn);
        } else {
          row.appendChild(details);
          const unavailable = document.createElement('span');
          unavailable.className = 'wa-info-label';
          unavailable.textContent = 'Unavailable';
          row.appendChild(unavailable);
        }
        filesList.appendChild(row);
      });
    } catch (_) {
      if (!filesList.isConnected) return;
      filesList.textContent = '';
      const error = document.createElement('div');
      error.className = 'wa-info-label';
      error.textContent = 'Unable to load conversation files.';
      filesList.appendChild(error);
    }
  })();

  const shareChatBtn = document.createElement('button');
  shareChatBtn.type = 'button';
  shareChatBtn.className = 'wa-modal-btn';
  shareChatBtn.textContent = 'Share contact in conversation';
  shareChatBtn.onclick = () => {
    closeOverlay();
    openShareContactPicker(peerId);
  };
  card.appendChild(shareChatBtn);

  const blockBtn = document.createElement('button');
  blockBtn.type = 'button';
  blockBtn.className = 'wa-modal-btn danger';
  blockBtn.textContent = blocked ? 'Unblock contact' : 'Block contact';
  blockBtn.onclick = () => {
    setContactBlocked(peerId, !blocked);
    closeOverlay();
  };
  card.appendChild(blockBtn);

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'wa-modal-btn danger';
  clearBtn.textContent = 'Clear conversation';
  clearBtn.onclick = async () => {
    closeOverlay();
    await clearConversation(peerId);
  };
  card.appendChild(clearBtn);

  openOverlay(card);
}

export function openShareContactPicker(sharedPeerId) {
  if (!WalletStore.isValidHexId(sharedPeerId)) return;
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
  close.onclick = closeOverlay;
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
      image.onerror = () => {
        image.remove();
        avatar.textContent = recipientName.trim().charAt(0).toUpperCase() || '?';
      };
      avatar.appendChild(image);
    } else {
      avatar.textContent = recipientName.trim().charAt(0).toUpperCase() || '?';
    }

    const name = document.createElement('span');
    name.className = 'wa-share-recipient-name';
    name.textContent = recipientName;

    button.appendChild(avatar);
    button.appendChild(name);
    button.onclick = async () => {
      closeOverlay();
      selectPeer(recipient.id);
      await actions.queueAndSendMessage('contact', {
        contactId: sharedPeerId,
        contactName: sharedName,
        contactAvatar: sharedAvatar
      });
    };
    card.appendChild(button);
  });

  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'wa-modal-btn';
  cancel.textContent = 'Cancel';
  cancel.onclick = closeOverlay;
  card.appendChild(cancel);
  openOverlay(card);
}

export function openMessageMenu(m) {
  const card = document.createElement('div');

  const title = document.createElement('div');
  title.className = 'wa-info-label';
  title.textContent = 'Message selected';
  card.appendChild(title);

  if (m.kind !== 'call') {
    const replyBtn = document.createElement('button');
    replyBtn.type = 'button';
    replyBtn.className = 'wa-modal-btn';
    replyBtn.textContent = 'Reply';
    replyBtn.onclick = () => {
      const contact = findContact(m.peerId);
      const senderName = m.direction === 'out'
        ? 'You'
        : ((contact && contact.nickname) || `Contact ${String(m.peerId || '').slice(0, 6)}`);
      setReplyTo({
        msgId: m.msgId,
        senderName,
        kind: m.kind,
        previewText: previewTextForMessage(m)
      });
      closeOverlay();
    };
    card.appendChild(replyBtn);
  }

  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'wa-modal-btn danger';
  delBtn.textContent = 'Delete message';
  delBtn.onclick = async () => {
    closeOverlay();
    await deleteMessageLocal(m.msgId);
  };
  card.appendChild(delBtn);

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'wa-modal-btn';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.onclick = closeOverlay;
  card.appendChild(cancelBtn);

  openOverlay(card);
}

export function setContactBlocked(peerId, blocked) {
  ensureContactInWallet(peerId);
  state.wallet = WalletStore.loadWallet();
  const c = state.wallet.contacts.find(x => x.id === peerId);
  if (!c) return;
  c.status = blocked ? 'blocked' : 'accepted';
  WalletStore.saveWallet(state.wallet);
  if (blocked && state.client) state.client.disconnectPeer(peerId);
  renderContactsSidebar();
  renderThread();
}

export function openSharedContact(contactId, contactName, contactAvatar, shouldCall) {
  if (!WalletStore.isValidHexId(contactId)) {
    setToast('Invalid shared contact.');
    setTimeout(() => setToast(''), 2500);
    return;
  }
  const normId = contactId.toLowerCase();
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
