/**
 * @file chat/media.js
 * @description Audio waveform player, image lightbox viewer, pre-send media preview, fullscreen video, video worker compression, and recording.
 */

import {
  MAX_MEDIA_BYTES,
  MAX_RAW_IMAGE_BYTES,
  MAX_TRANSFER_BYTES,
  MIC_ICON_SVG,
  actions,
  closeImageViewer,
  closeOverlay,
  formatAudioTime,
  formatFileSize,
  openOverlay,
  setToast,
  state,
  syncComposerActionButtons
} from './state.js';

function audioWaveSeed(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function buildAudioPlayer(url, peerContact, metaEl, seedId) {
  const isMine = !peerContact;
  const card = document.createElement('div');
  card.className = 'wa-audio-card';

  const avatarSrc = WalletStore.sanitizeAvatarUrl(
    (isMine ? (state.wallet.profile && state.wallet.profile.avatar) : peerContact.avatar) || ''
  );
  const avatarWrap = document.createElement('div');
  avatarWrap.className = 'wa-audio-avatar-wrap';
  const av = document.createElement('div');
  av.className = 'wa-audio-avatar';
  if (avatarSrc) {
    const img = document.createElement('img');
    img.src = avatarSrc;
    img.alt = '';
    av.appendChild(img);
  }
  avatarWrap.appendChild(av);
  const mic = document.createElement('span');
  mic.className = 'wa-audio-mic';
  mic.innerHTML = MIC_ICON_SVG;
  avatarWrap.appendChild(mic);

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'wa-audio-btn';
  btn.setAttribute('aria-label', 'Play');
  btn.textContent = '▶';

  const BARS = 36;
  let seed = audioWaveSeed(seedId || url.slice(-64));
  const wave = document.createElement('div');
  wave.className = 'wa-audio-wave';
  const bars = [];
  for (let i = 0; i < BARS; i++) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    const bar = document.createElement('span');
    bar.className = 'wa-audio-bar';
    bar.style.height = `${4 + ((seed >>> 16) % 18)}px`;
    wave.appendChild(bar);
    bars.push(bar);
  }

  const audio = document.createElement('audio');
  audio.preload = 'auto';
  audio.src = url;
  audio.style.display = 'none';

  const timeEl = document.createElement('span');
  timeEl.className = 'wa-audio-time';
  timeEl.textContent = '0:00';

  const durationEl = document.createElement('span');
  durationEl.className = 'wa-audio-duration';
  durationEl.textContent = '0:00';

  if (metaEl) {
    metaEl.classList.add('wa-bubble-meta-audio');
    metaEl.insertBefore(durationEl, metaEl.firstChild);
  }

  const footer = document.createElement('div');
  footer.className = 'wa-audio-foot';
  footer.appendChild(timeEl);

  const top = document.createElement('div');
  top.className = 'wa-audio-top';
  if (isMine) {
    top.appendChild(avatarWrap);
    top.appendChild(btn);
    top.appendChild(wave);
  } else {
    top.appendChild(btn);
    top.appendChild(wave);
    top.appendChild(avatarWrap);
  }

  card.appendChild(top);
  card.appendChild(footer);
  card.appendChild(audio);

  const hasDuration = () => Number.isFinite(audio.duration) && audio.duration > 0;
  const setProgress = (ratio) => {
    const r = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
    bars.forEach((b, i) => b.classList.toggle('played', (i + 0.5) / BARS <= r));
  };
  const showTotal = () => {
    const total = formatAudioTime(hasDuration() ? audio.duration : 0);
    timeEl.textContent = total;
    durationEl.textContent = total;
  };

  audio.addEventListener('loadedmetadata', showTotal);
  audio.addEventListener('durationchange', showTotal);
  audio.addEventListener('loadeddata', showTotal);

  audio.addEventListener('timeupdate', () => {
    if (!audio.paused) {
      timeEl.textContent = formatAudioTime(audio.currentTime);
      if (hasDuration()) setProgress(audio.currentTime / audio.duration);
    }
  });

  audio.addEventListener('play', () => {
    btn.textContent = '❚❚';
    btn.setAttribute('aria-label', 'Pause');
  });
  audio.addEventListener('pause', () => {
    btn.textContent = '▶';
    btn.setAttribute('aria-label', 'Play');
    if (hasDuration()) timeEl.textContent = formatAudioTime(audio.currentTime);
  });
  audio.addEventListener('ended', () => {
    audio.currentTime = 0;
    btn.textContent = '▶';
    btn.setAttribute('aria-label', 'Play');
    setProgress(0);
    showTotal();
  });

  btn.addEventListener('click', () => {
    if (audio.paused) {
      audio.play().catch(() => {});
    } else {
      audio.pause();
    }
  });

  wave.addEventListener('click', (e) => {
    if (!hasDuration()) return;
    const rect = wave.getBoundingClientRect();
    const ratio = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0;
    const clamped = Math.max(0, Math.min(1, ratio));
    audio.currentTime = clamped * audio.duration;
    setProgress(clamped);
    timeEl.textContent = formatAudioTime(audio.currentTime);
  });

  return card;
}

export async function enterVideoFullscreen(video) {
  if (!video) return false;
  try {
    if (typeof video.requestFullscreen === 'function') {
      await video.requestFullscreen();
      return true;
    }
    if (typeof video.webkitEnterFullscreen === 'function') {
      video.webkitEnterFullscreen();
      return true;
    }
    setToast('Fullscreen is not available in this browser.');
    setTimeout(() => setToast(''), 2500);
  } catch (_) {
    setToast('Could not open video in fullscreen.');
    setTimeout(() => setToast(''), 2500);
  }
  return false;
}

export { closeImageViewer };

export function openImageViewer(src, title = 'Image') {
  if (!src) return;
  closeImageViewer();

  const overlay = document.createElement('div');
  overlay.id = 'waImageLightbox';
  overlay.className = 'wa-lightbox-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', title || 'Image viewer');

  const bar = document.createElement('div');
  bar.className = 'wa-lightbox-bar';

  const titleEl = document.createElement('div');
  titleEl.className = 'wa-lightbox-title';
  titleEl.textContent = title || 'Image';

  const actionsEl = document.createElement('div');
  actionsEl.className = 'wa-lightbox-actions';

  const dlBtn = document.createElement('a');
  dlBtn.className = 'wa-lightbox-btn';
  dlBtn.href = src;
  dlBtn.download = WalletStore.sanitizeFileName(title || 'image', 'image');
  dlBtn.rel = 'noopener noreferrer';
  dlBtn.title = 'Download image';
  dlBtn.setAttribute('aria-label', 'Download image');
  dlBtn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'wa-lightbox-btn';
  closeBtn.title = 'Close';
  closeBtn.setAttribute('aria-label', 'Close image viewer');
  closeBtn.textContent = '✕';
  closeBtn.onclick = closeImageViewer;

  actionsEl.appendChild(dlBtn);
  actionsEl.appendChild(closeBtn);
  bar.appendChild(titleEl);
  bar.appendChild(actionsEl);

  const stage = document.createElement('div');
  stage.className = 'wa-lightbox-stage';
  stage.addEventListener('click', (e) => {
    if (e.target === stage) closeImageViewer();
  });

  const img = document.createElement('img');
  img.className = 'wa-lightbox-img';
  img.src = src;
  img.alt = title || 'Image';
  img.addEventListener('click', (e) => {
    e.stopPropagation();
    img.classList.toggle('zoomed');
  });

  stage.appendChild(img);
  overlay.appendChild(bar);
  overlay.appendChild(stage);
  document.body.appendChild(overlay);
  closeBtn.focus();
}

export function openVideoViewer(src, title = 'Video') {
  if (!src) return;
  closeImageViewer();

  const overlay = document.createElement('div');
  overlay.id = 'waImageLightbox';
  overlay.className = 'wa-lightbox-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', title || 'Video player');

  const video = document.createElement('video');
  const closePlayer = () => {
    try { video.pause(); } catch (_) {}
    closeImageViewer();
  };

  const bar = document.createElement('div');
  bar.className = 'wa-lightbox-bar';

  const titleEl = document.createElement('div');
  titleEl.className = 'wa-lightbox-title';
  titleEl.textContent = title || 'Video';

  const actionsEl = document.createElement('div');
  actionsEl.className = 'wa-lightbox-actions';

  const dlBtn = document.createElement('a');
  dlBtn.className = 'wa-lightbox-btn';
  dlBtn.href = src;
  dlBtn.download = WalletStore.sanitizeFileName(title || 'video', 'video');
  dlBtn.rel = 'noopener noreferrer';
  dlBtn.title = 'Download video';
  dlBtn.setAttribute('aria-label', 'Download video');
  dlBtn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'wa-lightbox-btn';
  closeBtn.title = 'Close';
  closeBtn.setAttribute('aria-label', 'Close video player');
  closeBtn.textContent = '✕';
  closeBtn.onclick = closePlayer;

  actionsEl.appendChild(dlBtn);
  actionsEl.appendChild(closeBtn);
  bar.appendChild(titleEl);
  bar.appendChild(actionsEl);

  const stage = document.createElement('div');
  stage.className = 'wa-lightbox-stage';
  stage.addEventListener('click', (e) => {
    if (e.target === stage) closePlayer();
  });

  video.className = 'wa-lightbox-img';
  video.src = src;
  video.controls = true;
  video.playsInline = true;
  video.autoplay = true;
  video.addEventListener('click', (e) => e.stopPropagation());

  stage.appendChild(video);
  overlay.appendChild(bar);
  overlay.appendChild(stage);
  document.body.appendChild(overlay);
  closeBtn.focus();
}

export function openAudioViewer(loadAudio, title = 'Audio') {
  if (typeof loadAudio !== 'function') return;
  closeImageViewer();

  const overlay = document.createElement('div');
  overlay.id = 'waImageLightbox';
  overlay.className = 'wa-lightbox-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', title || 'Audio player');

  const bar = document.createElement('div');
  bar.className = 'wa-lightbox-bar';

  const titleEl = document.createElement('div');
  titleEl.className = 'wa-lightbox-title';
  titleEl.textContent = title || 'Audio';

  const actionsEl = document.createElement('div');
  actionsEl.className = 'wa-lightbox-actions';

  const downloadBtn = document.createElement('a');
  downloadBtn.className = 'wa-lightbox-btn';
  downloadBtn.hidden = true;
  downloadBtn.download = WalletStore.sanitizeFileName(title || 'audio', 'audio');
  downloadBtn.rel = 'noopener noreferrer';
  downloadBtn.title = 'Download audio';
  downloadBtn.setAttribute('aria-label', 'Download audio');
  downloadBtn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'wa-lightbox-btn';
  closeBtn.title = 'Close';
  closeBtn.setAttribute('aria-label', 'Close audio player');
  closeBtn.textContent = '✕';

  const closePlayer = () => {
    try { audio.pause(); } catch (_) {}
    closeImageViewer();
  };
  closeBtn.addEventListener('click', closePlayer);
  actionsEl.appendChild(downloadBtn);
  actionsEl.appendChild(closeBtn);
  bar.appendChild(titleEl);
  bar.appendChild(actionsEl);

  const stage = document.createElement('div');
  stage.className = 'wa-lightbox-stage';
  stage.style.flexDirection = 'column';
  stage.style.justifyContent = 'center';
  stage.style.gap = '22px';
  stage.addEventListener('click', (event) => {
    if (event.target === stage) closePlayer();
  });

  const artwork = document.createElement('div');
  artwork.setAttribute('aria-hidden', 'true');
  artwork.style.width = 'min(58vw, 220px)';
  artwork.style.height = 'min(58vw, 220px)';
  artwork.style.borderRadius = '50%';
  artwork.style.display = 'grid';
  artwork.style.placeItems = 'center';
  artwork.style.background = 'var(--wa-surface, rgba(255,255,255,.08))';
  artwork.style.color = 'var(--wa-accent, #38bdf8)';
  artwork.innerHTML = '<svg width="76" height="76" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg>';

  const status = document.createElement('div');
  status.className = 'wa-lightbox-title';
  status.textContent = 'Descriptografando áudio…';
  status.style.textAlign = 'center';

  const spinner = document.createElement('div');
  spinner.setAttribute('role', 'status');
  spinner.setAttribute('aria-label', 'Loading audio');
  spinner.style.width = '34px';
  spinner.style.height = '34px';
  spinner.style.border = '3px solid rgba(148,163,184,.28)';
  spinner.style.borderTopColor = 'var(--wa-accent, #38bdf8)';
  spinner.style.borderRadius = '50%';
  spinner.style.animation = 'waAudioViewerSpin .8s linear infinite';
  const spinnerStyle = document.createElement('style');
  spinnerStyle.textContent = '@keyframes waAudioViewerSpin{to{transform:rotate(360deg)}}';
  overlay.appendChild(spinnerStyle);

  const audio = document.createElement('audio');
  audio.controls = true;
  audio.preload = 'auto';
  audio.style.width = 'min( min(88vw, 560px), 100%)';
  audio.style.display = 'none';

  stage.appendChild(artwork);
  stage.appendChild(spinner);
  stage.appendChild(status);
  stage.appendChild(audio);
  overlay.appendChild(bar);
  overlay.appendChild(stage);
  document.body.appendChild(overlay);
  closeBtn.focus();

  Promise.resolve()
    .then(() => loadAudio())
    .then((result) => {
      if (!overlay.isConnected) return;
      const src = typeof result === 'string' ? result : (result && result.href);
      if (!src) throw new Error('Audio content is unavailable.');
      audio.src = src;
      audio.style.display = 'block';
      downloadBtn.href = src;
      downloadBtn.hidden = false;
      spinner.remove();
      status.textContent = 'Reproduzindo áudio…';
      audio.addEventListener('playing', () => { status.textContent = ''; }, { once: true });
      audio.addEventListener('error', () => {
        if (overlay.isConnected) status.textContent = 'Não foi possível carregar este áudio.';
      }, { once: true });
      audio.load();
      const playPromise = audio.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {
          if (overlay.isConnected) status.textContent = 'Toque em reproduzir para iniciar o áudio.';
        });
      }
    })
    .catch((error) => {
      if (!overlay.isConnected) return;
      spinner.remove();
      status.textContent = (error && error.message) || 'Não foi possível carregar este áudio.';
    });
}

function openMediaPreviewModal({ kind, blob, fileName, mimeType }) {
  const objectUrl = URL.createObjectURL(blob);
  const cleanupUrl = () => {
    try { URL.revokeObjectURL(objectUrl); } catch (_) {}
  };

  const card = document.createElement('div');
  card.className = 'wa-media-preview-modal';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-label', 'Preview attachment');

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'wa-modal-close';
  closeBtn.setAttribute('aria-label', 'Cancel');
  closeBtn.textContent = '✕';
  closeBtn.onclick = closeOverlay;
  card.appendChild(closeBtn);

  const heading = document.createElement('h3');
  heading.className = 'wa-info-name';
  heading.style.margin = '0';
  heading.textContent = kind === 'video'
    ? 'Send video'
    : (kind === 'audio' ? 'Send audio' : (mimeType.startsWith('image/') ? 'Send photo' : 'Send file'));
  card.appendChild(heading);

  const stage = document.createElement('div');
  stage.className = 'wa-media-preview-stage';
  if (kind === 'file' && /^image\/(?:png|jpeg|jpg|webp|gif|avif|bmp)$/i.test(mimeType)) {
    const img = document.createElement('img');
    img.src = objectUrl;
    img.alt = fileName;
    stage.appendChild(img);
  } else if (kind === 'video') {
    const vid = document.createElement('video');
    vid.src = objectUrl;
    vid.controls = true;
    vid.playsInline = true;
    vid.preload = 'metadata';
    stage.appendChild(vid);
  } else {
    const fileBox = document.createElement('div');
    fileBox.className = 'wa-media-preview-file';
    const nameEl = document.createElement('strong');
    nameEl.textContent = fileName;
    const sizeEl = document.createElement('span');
    sizeEl.className = 'wa-info-label';
    sizeEl.textContent = `${mimeType || 'File'} · ${formatFileSize(blob.size)}`;
    fileBox.appendChild(nameEl);
    fileBox.appendChild(sizeEl);
    if (kind === 'audio') {
      const audioEl = document.createElement('audio');
      audioEl.src = objectUrl;
      audioEl.controls = true;
      audioEl.style.width = '100%';
      audioEl.style.marginTop = '8px';
      fileBox.appendChild(audioEl);
    }
    stage.appendChild(fileBox);
  }
  card.appendChild(stage);

  const captionInput = document.createElement('input');
  captionInput.type = 'text';
  captionInput.className = 'wa-media-preview-caption';
  captionInput.maxLength = 1000;
  captionInput.placeholder = 'Add a caption (optional)';
  captionInput.setAttribute('aria-label', 'Optional caption');
  card.appendChild(captionInput);

  const actionsRow = document.createElement('div');
  actionsRow.className = 'wa-media-preview-actions';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'wa-modal-btn';
  cancelBtn.style.marginTop = '0';
  cancelBtn.style.width = 'auto';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.onclick = closeOverlay;

  const sendBtn = document.createElement('button');
  sendBtn.type = 'button';
  sendBtn.className = 'btn btn-primary';
  sendBtn.style.background = 'var(--wa-accent-dark)';
  sendBtn.style.borderColor = 'var(--wa-accent-dark)';
  sendBtn.textContent = 'Send';

  const submitSend = async () => {
    if (sendBtn.disabled) return;
    sendBtn.disabled = true;
    const caption = captionInput.value.trim();
    closeOverlay();
    await actions.queueAndSendMessage(kind, {
      blob,
      fileName,
      mimeType,
      text: caption
    });
  };
  sendBtn.onclick = submitSend;
  captionInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      submitSend();
    }
  });

  actionsRow.appendChild(cancelBtn);
  actionsRow.appendChild(sendBtn);
  card.appendChild(actionsRow);

  openOverlay(card, { onClose: cleanupUrl });
  setTimeout(() => captionInput.focus(), 20);
}

/**
 * Re-encode supported MP4/H.264 videos in a dedicated worker.
 * Any unsupported input or processing error returns the original file.
 */
export async function compressVideoForTransfer(file) {
  if (!(file instanceof Blob) || !/^video\/mp4(?:;|$)/i.test(file.type)) {
    return file;
  }
  if (typeof Worker === 'undefined') {
    return file;
  }
  const targetHeight = file.size > MAX_MEDIA_BYTES ? 480 : 720;
  const id = `video_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  let worker = null;
  try {
    worker = new Worker('./media/video-compressor.worker.js?v=20261211');
    const result = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Video processing timed out.')), 15 * 60 * 1000);
      worker.onmessage = (event) => {
        const data = event.data || {};
        if (data.id !== id) return;
        if (typeof data.progress === 'number') {
          setToast(`Optimizing video... ${Math.round(data.progress)}%`);
          return;
        }
        clearTimeout(timeout);
        if (data.ok && data.blob instanceof Blob) resolve(data.blob);
        else reject(new Error(data.error || 'Video compression failed.'));
      };
      worker.onerror = (event) => {
        clearTimeout(timeout);
        reject(new Error(event.message || 'Video worker failed.'));
      };
      worker.postMessage({ id, file, targetHeight });
    });
    if (result.size > 0 && result.size < file.size) {
      return result;
    }
    return file;
  } catch (_) {
    return file;
  } finally {
    if (worker) worker.terminate();
  }
}

function resetRecorderUi() {
  if (state.recordTimerInterval) {
    clearInterval(state.recordTimerInterval);
    state.recordTimerInterval = null;
  }
  state.recordingStartedAt = 0;
  document.getElementById('recordStatusBar')?.classList.add('hidden');
  document.getElementById('composerEditorBox')?.classList.remove('hidden');
  const timerEl = document.getElementById('recordTimerLabel');
  if (timerEl) timerEl.textContent = '0:00';
  const btn = document.getElementById('btnRecordAudio');
  if (btn) {
    btn.classList.remove('recording');
    btn.title = 'Record audio';
  }
  syncComposerActionButtons();
}

export function stopActiveRecording({ discard = false } = {}) {
  if (!state.mediaRecorder || state.mediaRecorder.state !== 'recording') {
    resetRecorderUi();
    return;
  }
  state.recordingCancelled = Boolean(discard);
  try {
    state.mediaRecorder.stop();
  } catch (_) {
    resetRecorderUi();
  }
}

export function wireMediaAndRecorderHandlers() {
  document.getElementById('mediaFileInput').onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const hintedMime = WalletStore.resolveSafeMediaMime(file.type, file.name, 'file');
    const effectiveMime = hintedMime || String(file.type || '').toLowerCase();
    const kind = effectiveMime.startsWith('audio/') ? 'audio' : (effectiveMime.startsWith('video/') ? 'video' : 'file');
    const safeMime = WalletStore.resolveSafeMediaMime(effectiveMime, file.name, kind);
    if (!safeMime) {
      setToast('Unsupported file format.');
      setTimeout(() => setToast(''), 2500);
      return;
    }

    if (kind === 'video' && file.size > MAX_TRANSFER_BYTES) {
      setToast('Video is too large (max 1 GB).');
      setTimeout(() => setToast(''), 2500);
      return;
    }

    let finalBlob = file;
    let finalMime = safeMime;
    let finalName = WalletStore.sanitizeFileName(file.name, 'file');

    if (kind === 'video') {
      setToast('Preparing video...');
      const compressed = await compressVideoForTransfer(file);
      if (compressed !== file) {
        finalBlob = compressed;
        finalMime = 'video/mp4';
        finalName = finalName.replace(/\.[^.]+$/, '') + '.mp4';
        const pct = Math.round((1 - compressed.size / file.size) * 100);
        setToast(`Video optimized (-${pct}%)`);
        setTimeout(() => setToast(''), 2500);
      } else {
        setToast('');
      }
    }

    if (kind === 'file' && safeMime.startsWith('image/') && safeMime !== 'image/gif') {
      if (file.size > MAX_RAW_IMAGE_BYTES) {
        setToast('Image is too large (max 30 MB before optimization).');
        setTimeout(() => setToast(''), 2500);
        return;
      }
      setToast('Optimizing image...');
      try {
        const opt = await WalletStore.compressImageBlob(file, { maxDimension: 1600, quality: 0.82 });
        finalBlob = opt.blob;
        finalMime = opt.mimeType;
        finalName = opt.fileName;
        if (opt.compressed && opt.originalSize > opt.finalSize) {
          const pct = Math.round((1 - opt.finalSize / opt.originalSize) * 100);
          if (pct >= 10) {
            setToast(`Image optimized (-${pct}%)`);
            setTimeout(() => setToast(''), 2000);
          } else {
            setToast('');
          }
        } else {
          setToast('');
        }
      } catch (_) {
        setToast('Could not process the image.');
        setTimeout(() => setToast(''), 2500);
        return;
      }
    }

    const maxAllowedBytes = kind === 'video' ? MAX_TRANSFER_BYTES : MAX_MEDIA_BYTES;
    if (finalBlob.size > maxAllowedBytes) {
      setToast(kind === 'video' ? 'Video is too large (max 1 GB).' : 'File is too large (max 12 MB).');
      setTimeout(() => setToast(''), 2500);
      return;
    }

    openMediaPreviewModal({
      kind,
      blob: finalBlob,
      fileName: finalName,
      mimeType: finalMime
    });
  };

  document.getElementById('btnCancelRecord').onclick = () => {
    if (!state.mediaRecorder || state.mediaRecorder.state !== 'recording') return;
    stopActiveRecording({ discard: true });
    setToast('Recording discarded');
    setTimeout(() => setToast(''), 1800);
  };

  document.getElementById('btnRecordAudio').onclick = async () => {
    const btn = document.getElementById('btnRecordAudio');
    if (state.mediaRecorder && state.mediaRecorder.state === 'recording') {
      stopActiveRecording({ discard: false });
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setToast('Microphone unavailable in this browser.');
      setTimeout(() => setToast(''), 2500);
      return;
    }
    const isFirefox = /Firefox|FxiOS/i.test(navigator.userAgent);
    const audioMimeType = isFirefox ? 'audio/ogg;codecs=opus' : 'audio/webm;codecs=opus';
    if (!window.MediaRecorder || !MediaRecorder.isTypeSupported || !MediaRecorder.isTypeSupported(audioMimeType)) {
      setToast(isFirefox
        ? 'Firefox does not support OGG audio with Opus.'
        : 'This browser does not support WebM audio with Opus.');
      setTimeout(() => setToast(''), 3500);
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
      state.recordedChunks = [];
      state.recordingCancelled = false;
      const recOptions = { mimeType: audioMimeType, audioBitsPerSecond: 24000 };
      const recorder = new MediaRecorder(stream, recOptions);
      state.mediaRecorder = recorder;
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) state.recordedChunks.push(ev.data);
      };
      recorder.onstop = async () => {
        stream.getTracks().forEach(t => t.stop());
        const wasDiscarded = state.recordingCancelled;
        state.recordingCancelled = false;
        const chunks = state.recordedChunks.slice();
        state.recordedChunks = [];
        state.mediaRecorder = null;
        resetRecorderUi();
        if (wasDiscarded) return;
        const rawMime = recorder.mimeType || audioMimeType;
        const safeMime = WalletStore.sanitizeMediaMime(rawMime, 'audio') || 'audio/webm';
        const blob = new Blob(chunks, { type: safeMime });
        if (blob.size > MAX_MEDIA_BYTES) {
          setToast('Audio recording is too large (max 12 MB).');
          setTimeout(() => setToast(''), 2500);
          return;
        }
        const audioExtension = safeMime.includes('ogg') ? 'ogg' : 'webm';
        await actions.queueAndSendMessage('audio', {
          blob,
          fileName: `audio-${Date.now()}.${audioExtension}`,
          mimeType: safeMime
        });
      };
      recorder.start();
      state.recordingStartedAt = Date.now();
      document.getElementById('composerEditorBox').classList.add('hidden');
      document.getElementById('recordStatusBar').classList.remove('hidden');
      document.getElementById('recordTimerLabel').textContent = '0:00';
      state.recordTimerInterval = setInterval(() => {
        const timerEl = document.getElementById('recordTimerLabel');
        if (timerEl && state.recordingStartedAt) {
          timerEl.textContent = formatAudioTime((Date.now() - state.recordingStartedAt) / 1000);
        }
      }, 250);
      btn.classList.add('recording');
      btn.title = 'Stop and send audio';
      syncComposerActionButtons();
    } catch (_) {
      resetRecorderUi();
      setToast('Could not access the microphone.');
      setTimeout(() => setToast(''), 2500);
    }
  };
}
