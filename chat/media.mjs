/**
 * @file chat/media.mjs
 * @description Audio waveform player, image lightbox viewer, pre-send media preview, fullscreen video, video worker compression, and recording.
 * @license The MIT License (MIT) - [https://github.com/authchainjs/authchainjs.github.io/blob/master/LICENSE]
 * @copyright Copyright (c) 2026 Lauro Moraes - [https://github.com/subversivo58]
 */

import { WalletStore } from '../wallet-store.mjs'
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
    setDynamicCssRule,
    setSvgContent,
    setToast,
    state,
    syncComposerActionButtons
} from './state.mjs';

/**
 * Derive a stable numeric seed from a string for deterministic audio waveform rendering.
 * @param {*} str - str value.
 */
function audioWaveSeed(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return h >>> 0;
}

let audioWaveStylesReady = false;

/**
 * Register the fixed audio waveform height classes once.
 * @returns {void}
 */
function ensureAudioWaveStyles() {
    if (audioWaveStylesReady) return;
    audioWaveStylesReady = true;
    const rules = Array.from({ length: 18 }, (_, i) => `.wa-audio-bar.wa-wave-h-${i + 4} { height: ${i + 4}px; }`).join('\n');
    setDynamicCssRule('audio-wave-bars', rules);
}

/**
 * Create an inline audio player for a message attachment and bind its playback controls.
 * @param {string} url - Object or data URL for the audio clip.
 * @param {object|null} peerContact - Contact record for incoming messages, or null for outgoing.
 * @param {HTMLElement} metaEl - Metadata container element alongside the player.
 * @param {string} seedId - Deterministic seed ID used for waveform bar heights.
 * @returns {HTMLElement} Rendered audio player card element.
 */
export function buildAudioPlayer(url, peerContact, metaEl, seedId) {
    ensureAudioWaveStyles();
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
    setSvgContent(mic, MIC_ICON_SVG);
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
        bar.className = `wa-audio-bar wa-wave-h-${4 + ((seed >>> 16) % 18)}`;
        wave.appendChild(bar);
        bars.push(bar);
    }

    const audio = document.createElement('audio');
    audio.preload = 'auto';
    audio.src = url;
    audio.className = 'wa-hidden';

    const durationEl = document.createElement('span');
    durationEl.className = 'wa-audio-duration';
    durationEl.textContent = '0:00';

    if (metaEl) {
        metaEl.classList.add('wa-bubble-meta-audio');
        metaEl.insertBefore(durationEl, metaEl.firstChild);
    }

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
    card.appendChild(audio);

    /**
     * Check whether the audio element has a finite, positive duration.

     */
const hasDuration = () => Number.isFinite(audio.duration) && audio.duration > 0;
    /**
     * Update the audio player's progress display from a normalized playback ratio.
     * @param {*} ratio - ratio value.
     */
const setProgress = (ratio) => {
        const r = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
        bars.forEach((b, i) => b.classList.toggle('played', (i + 0.5) / BARS <= r));
    };
    /**
     * Display the remaining playback time for the audio element.

     */
const showRemaining = () => {
        const remaining = hasDuration() ? Math.max(0, audio.duration - audio.currentTime) : 0;
        durationEl.textContent = formatAudioTime(remaining);
    };

    audio.addEventListener('loadedmetadata', showRemaining);
    audio.addEventListener('durationchange', showRemaining);
    audio.addEventListener('loadeddata', showRemaining);

    audio.addEventListener('timeupdate', () => {
        if (!audio.paused) {
            showRemaining();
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
        showRemaining();
    });
    audio.addEventListener('ended', () => {
        audio.currentTime = 0;
        btn.textContent = '▶';
        btn.setAttribute('aria-label', 'Play');
        setProgress(0);
        showRemaining();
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
        showRemaining();
    });

    return card;
}

/**
 * Enter fullscreen playback for the supplied video element when the browser supports it.
 * @param {*} video - video value.
 */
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

/**
 * Open the full-screen image viewer for the supplied image source.
 * @param {*} src - src value.
 * @param {*} title - title value.
 */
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
    setSvgContent(dlBtn, '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>');

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wa-lightbox-btn';
    closeBtn.title = 'Close';
    closeBtn.setAttribute('aria-label', 'Close image viewer');
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', closeImageViewer);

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

/**
 * Open the full-screen video viewer for the supplied video source.
 * @param {*} src - src value.
 * @param {*} title - title value.
 */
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
    /**
     * Close the current media viewer and release its playback resources.

     */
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
    setSvgContent(dlBtn, '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>');

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wa-lightbox-btn';
    closeBtn.title = 'Close';
    closeBtn.setAttribute('aria-label', 'Close video player');
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', closePlayer);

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

/**
 * Open the full-screen audio viewer and load the requested audio source.
 * @param {*} loadAudio - loadAudio value.
 * @param {*} title - title value.
 */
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
    setSvgContent(downloadBtn, '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>');

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wa-lightbox-btn';
    closeBtn.title = 'Close';
    closeBtn.setAttribute('aria-label', 'Close audio player');
    closeBtn.textContent = '✕';

    /**
     * Close the audio viewer and release its playback resources.
     * @returns {void}
     */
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
    stage.className = 'wa-lightbox-stage wa-lightbox-stage--audio';
    stage.addEventListener('click', (event) => {
        if (event.target === stage) closePlayer();
    });

    const artwork = document.createElement('div');
    artwork.className = 'wa-audio-artwork';
    artwork.setAttribute('aria-hidden', 'true');
    setSvgContent(artwork, '<svg width="76" height="76" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg>');

    const status = document.createElement('div');
    status.className = 'wa-lightbox-title wa-lightbox-status';
    status.textContent = 'Decrypting audio…';

    const spinner = document.createElement('div');
    spinner.className = 'wa-audio-spinner';
    spinner.setAttribute('role', 'status');
    spinner.setAttribute('aria-label', 'Loading audio');

    const audio = document.createElement('audio');
    audio.className = 'wa-audio-player';
    audio.controls = true;
    audio.preload = 'auto';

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
            audio.classList.add('is-ready');
            downloadBtn.href = src;
            downloadBtn.hidden = false;
            spinner.remove();
            status.textContent = 'Playing audio…';
            audio.addEventListener('playing', () => { status.textContent = ''; }, { once: true });
            audio.addEventListener('error', () => {
                if (overlay.isConnected) status.textContent = 'Could not load this audio.';
            }, { once: true });
            audio.load();
            const playPromise = audio.play();
            if (playPromise && typeof playPromise.catch === 'function') {
                playPromise.catch(() => {
                    if (overlay.isConnected) status.textContent = 'Tap Play to start the audio.';
                });
            }
        })
        .catch((error) => {
            if (!overlay.isConnected) return;
            spinner.remove();
            status.textContent = (error && error.message) || 'Could not load this audio.';
        });
}


/**
 * Open the camera capture interface and initialize its capture controls.

 */
function openCameraCaptureModal() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setToast('Camera unavailable in this browser.');
        setTimeout(() => setToast(''), 2500);
        return;
    }
    const card = document.createElement('div');
    card.className = 'wa-capture-modal';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wa-capture-close';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', 'Close camera');
    const stage = document.createElement('div');
    stage.className = 'wa-capture-stage';
    const video = document.createElement('video');
    video.autoplay = true;
    video.muted = true;
    video.playsInline = true;
    stage.appendChild(video);
    const timer = document.createElement('div');
    timer.className = 'wa-capture-timer hidden';
    timer.textContent = '● 00:00';
    const rotateBtn = document.createElement('button');
    rotateBtn.type = 'button';
    rotateBtn.className = 'wa-capture-rotate';
    setSvgContent(rotateBtn, '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 7h-5V2M4 17h5v5"/><path d="M4.9 9A8 8 0 0 1 18.4 5.6L20 7M4 17l1.6 1.4A8 8 0 0 0 19.1 15"/></svg>');
    rotateBtn.setAttribute('aria-label', 'Switch camera');
    const modeBar = document.createElement('div');
    modeBar.className = 'wa-capture-modes';
    const galleryBtn = document.createElement('button');
    galleryBtn.type = 'button';
    setSvgContent(galleryBtn, '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>');
    galleryBtn.setAttribute('aria-label', 'Choose from gallery');
    const photoBtn = document.createElement('button');
    photoBtn.type = 'button';
    setSvgContent(photoBtn, '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h-4L8 7H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3z"/><circle cx="12" cy="13" r="3"/></svg>');
    photoBtn.setAttribute('aria-label', 'Photo mode');
    photoBtn.className = 'active';
    const videoBtn = document.createElement('button');
    videoBtn.type = 'button';
    setSvgContent(videoBtn, '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6" width="13" height="12" rx="2"/><path d="m16 10 5-3v10l-5-3z"/></svg>');
    videoBtn.setAttribute('aria-label', 'Video mode');
    modeBar.append(galleryBtn, photoBtn, videoBtn);
    const captureBtn = document.createElement('button');
    captureBtn.type = 'button';
    captureBtn.className = 'wa-capture-shutter';
    captureBtn.setAttribute('aria-label', 'Take photo');
    const galleryInput = document.createElement('input');
    galleryInput.type = 'file';
    galleryInput.accept = 'image/*';
    galleryInput.hidden = true;
    card.append(closeBtn, timer, rotateBtn, stage, modeBar, captureBtn, galleryInput);
    let stream = null;
    let recorder = null;
    let chunks = [];
    let facingMode = 'environment';
    let mode = 'photo';
    let startedAt = 0;
    let timerId = null;
    let busy = false;
    let discardRecording = false;
    /**
     * Stop all tracks in the currently active camera stream.

     */
const stopStream = () => {
        if (timerId) clearInterval(timerId);
        if (recorder && recorder.state === 'recording') {
            discardRecording = true;
            try { recorder.stop(); } catch (_) {}
        }
        if (stream) stream.getTracks().forEach(track => track.stop());
        stream = null;
    };
    /**
     * Close the camera capture session and stop its active media stream.

     */
const closeCamera = () => stopStream();
    /**
     * Request camera access and attach the resulting stream to the capture preview.

     */
const startCamera = async () => {
        if (stream) stream.getTracks().forEach(track => track.stop());
        try {
            stream = await navigator.mediaDevices.getUserMedia({
                audio: mode === 'video',
                video: { facingMode, width: { ideal: 1920 }, height: { ideal: 1080 } }
            });
            video.srcObject = stream;
            await video.play().catch(() => {});
        } catch (_) {
            setToast('Could not access the camera. Check browser permission.');
            setTimeout(() => setToast(''), 3000);
            closeOverlay();
        }
    };
    /**
     * Switch the camera capture interface between its supported capture modes.
     * @param {*} nextMode - nextMode value.
     */
const setMode = async (nextMode) => {
        if (recorder && recorder.state === 'recording') return;
        mode = nextMode;
        photoBtn.classList.toggle('active', mode === 'photo');
        videoBtn.classList.toggle('active', mode === 'video');
        captureBtn.classList.toggle('is-video', mode === 'video');
        captureBtn.setAttribute('aria-label', mode === 'video' ? 'Start video recording' : 'Take photo');
        await startCamera();
    };
    closeBtn.addEventListener('click', closeOverlay);
    rotateBtn.addEventListener('click', async () => {
        if (recorder && recorder.state === 'recording') return;
        facingMode = facingMode === 'environment' ? 'user' : 'environment';
        await startCamera();
    });
    galleryBtn.addEventListener('click', () => galleryInput.click());
    galleryInput.addEventListener('change', async () => {
        const file = galleryInput.files && galleryInput.files[0];
        if (!file) return;
        closeOverlay();
        await processSelectedMediaFile(file);
    });
    photoBtn.addEventListener('click', () => setMode('photo'));
    videoBtn.addEventListener('click', () => setMode('video'));
    captureBtn.addEventListener('click', async () => {
        if (busy || !stream) return;
        if (mode === 'photo') {
            busy = true;
            const width = video.videoWidth || 1280;
            const height = video.videoHeight || 720;
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            canvas.getContext('2d').drawImage(video, 0, 0, width, height);
            const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.92));
            if (!blob) { busy = false; return; }
            closeOverlay();
            await processSelectedMediaFile(new File([blob], 'camera-photo.jpg', { type: 'image/jpeg' }));
            return;
        }
        if (recorder && recorder.state === 'recording') {
            recorder.stop();
            captureBtn.classList.remove('recording');
            timer.classList.add('hidden');
            if (timerId) clearInterval(timerId);
            return;
        }
        try {
            const mimeType = ['video/webm;codecs=vp9,opus','video/webm;codecs=vp8,opus','video/webm'].find(type => MediaRecorder.isTypeSupported(type)) || '';
            recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
            chunks = [];
            recorder.addEventListener('dataavailable', event => { if (event.data && event.data.size) chunks.push(event.data); });
            recorder.addEventListener('stop', async () => {
                const blob = new Blob(chunks, { type: recorder.mimeType || 'video/webm' });
                if (discardRecording) return;
                stopStream();
                if (blob.size) {
                    closeOverlay();
                    await processSelectedMediaFile(new File([blob], 'camera-video.webm', { type: blob.type }));
                }
            });
            recorder.start(1000);
            startedAt = Date.now();
            timer.classList.remove('hidden');
            /**
             * Refresh the elapsed recording-time display while a capture is in progress.

             */
const updateTimer = () => {
                const seconds = Math.floor((Date.now() - startedAt) / 1000);
                timer.textContent = '● ' + String(Math.floor(seconds / 60)).padStart(2,'0') + ':' + String(seconds % 60).padStart(2,'0');
            };
            updateTimer();
            timerId = setInterval(updateTimer, 500);
            captureBtn.classList.add('recording');
        } catch (_) {
            setToast('Video recording is not supported in this browser.');
            setTimeout(() => setToast(''), 2500);
        }
    });
    openOverlay(card, { onClose: closeCamera });
    setMode('photo');
}

/**
 * Open the preview modal for a selected media file before it is sent.
 * @param {*} kind - kind value.
 * @param {*} blob - blob value.
 * @param {*} fileName - fileName value.
 * @param {*} mimeType - mimeType value.
 */
function openMediaPreviewModal({ kind, blob, fileName, mimeType }) {
    const isVisualMedia = kind === 'video' || (kind === 'file' && /^image\//i.test(mimeType));
    if (isVisualMedia) {
        const objectUrl = URL.createObjectURL(blob);
        const card = document.createElement('div');
        card.className = 'wa-capture-modal wa-capture-review';
        card.setAttribute('role', 'dialog');
        card.setAttribute('aria-modal', 'true');
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'wa-capture-close';
        closeBtn.setAttribute('aria-label', 'Close preview');
        closeBtn.textContent = '×';
        closeBtn.addEventListener('click', closeOverlay);
        card.appendChild(closeBtn);
        const stage = document.createElement('div');
        stage.className = 'wa-capture-stage';
        if (kind === 'video') {
            const media = document.createElement('video');
            media.src = objectUrl;
            media.controls = true;
            media.playsInline = true;
            media.autoplay = true;
            media.loop = true;
            stage.appendChild(media);
        } else {
            const media = document.createElement('img');
            media.src = objectUrl;
            media.alt = fileName;
            stage.appendChild(media);
        }
        card.appendChild(stage);
        const composer = document.createElement('div');
        composer.className = 'wa-capture-caption-row';
        const captionWrap = document.createElement('div');
        captionWrap.className = 'wa-capture-caption-pill';
        const emojiBtn = document.createElement('button');
        emojiBtn.type = 'button';
        emojiBtn.className = 'wa-capture-emoji';
        emojiBtn.setAttribute('aria-label', 'Insert emoji');
        emojiBtn.textContent = '☺';
        const caption = document.createElement('textarea');
        caption.className = 'wa-capture-caption';
        caption.rows = 1;
        caption.maxLength = 1000;
        caption.placeholder = 'Add a caption...';
        caption.setAttribute('aria-label', 'Optional caption');
        const emojiPanel = document.createElement('div');
        emojiPanel.className = 'wa-capture-emoji-panel hidden';
        ['😀','😂','🥰','😍','😮','😢','🙏','❤️','👍','🔥','🎉','👏'].forEach((emoji) => {
            const item = document.createElement('button');
            item.type = 'button';
            item.textContent = emoji;
            item.addEventListener('click', () => {
                const start = caption.selectionStart;
                const end = caption.selectionEnd;
                caption.value = caption.value.slice(0, start) + emoji + caption.value.slice(end);
                caption.focus();
                caption.setSelectionRange(start + emoji.length, start + emoji.length);
                emojiPanel.classList.add('hidden');
            });
            emojiPanel.appendChild(item);
        });
        emojiBtn.addEventListener('click', () => emojiPanel.classList.toggle('hidden'));
        captionWrap.append(emojiBtn, caption, emojiPanel);
        const sendBtn = document.createElement('button');
        sendBtn.type = 'button';
        sendBtn.className = 'wa-capture-send';
        sendBtn.setAttribute('aria-label', 'Send media');
        setSvgContent(sendBtn, '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M22 2 11 13M22 2 15 22l-4-9-9-4 20-7Z"/></svg>');
        sendBtn.addEventListener('click', async () => {
            if (sendBtn.disabled) return;
            sendBtn.disabled = true;
            const text = caption.value.trim();
            closeOverlay();
            try { await actions.queueAndSendMessage(kind, { blob, fileName, mimeType, text }); }
            finally { try { URL.revokeObjectURL(objectUrl); } catch (_) {} }
        });
        composer.append(captionWrap, sendBtn);
        card.appendChild(composer);
        openOverlay(card, { onClose: () => { try { URL.revokeObjectURL(objectUrl); } catch (_) {} } });
        return;
    }
    const objectUrl = URL.createObjectURL(blob);
    /**
     * Revoke the temporary object URL created for the media preview.

     */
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
    closeBtn.addEventListener('click', closeOverlay);
    card.appendChild(closeBtn);

    const heading = document.createElement('h3');
    heading.className = 'wa-info-name wa-preview-title';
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
            audioEl.className = 'wa-preview-audio';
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
    cancelBtn.className = 'wa-modal-btn wa-btn-compact';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', closeOverlay);

    const sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.className = 'btn btn-primary wa-btn-accent';
    sendBtn.textContent = 'Send';

    /**
     * Validate and send the media item currently displayed in the preview modal.

     */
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
    sendBtn.addEventListener('click', submitSend);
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
        worker = new Worker(new URL('../media/video-compressor.worker.mjs', import.meta.url), { type: 'module' });
        const result = await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('Video processing timed out.')), 15 * 60 * 1000);
            worker.addEventListener('message', (event) => {
                const data = event.data || {};
                if (data.id !== id) return;
                if (typeof data.progress === 'number') {
                    setToast(`Optimizing video... ${Math.round(data.progress)}%`);
                    return;
                }
                clearTimeout(timeout);
                if (data.ok && data.blob instanceof Blob) resolve(data.blob);
                else reject(new Error(data.error || 'Video compression failed.'));
            });
            worker.addEventListener('error', (event) => {
                clearTimeout(timeout);
                reject(new Error(event.message || 'Video worker failed.'));
            });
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

/**
 * Reset the media recorder controls and visual state after a recording session.

 */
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

/**
 * Stop the active media recording and optionally discard the captured result.
 * @param {*} discard - discard value.
 */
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

/**
 * Validate and prepare a user-selected media file for sending.
 * @param {*} file - file value.
 */
async function processSelectedMediaFile(file) {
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
}

/**
 * Register the messenger's media selection, camera, and recording event handlers.

 */
export function wireMediaAndRecorderHandlers() {
    /**
     * Process a media file selected through the file input control.
     * @param {*} e - e value.
     */
const handleMediaInputChange = async (e) => {
        const file = e.target.files[0];
        e.target.value = '';
        await processSelectedMediaFile(file);
    };
    document.getElementById('mediaFileInput').addEventListener('change', handleMediaInputChange);
    document.getElementById('cameraFileInput').addEventListener('change', handleMediaInputChange);
    document.getElementById('btnOpenCamera').addEventListener('click', () => {
        openCameraCaptureModal();
    });

    document.getElementById('btnCancelRecord').addEventListener('click', () => {
        if (!state.mediaRecorder || state.mediaRecorder.state !== 'recording') return;
        stopActiveRecording({ discard: true });
        setToast('Recording discarded');
        setTimeout(() => setToast(''), 1800);
    });

    document.getElementById('btnRecordAudio').addEventListener('click', async () => {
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
            recorder.addEventListener('dataavailable', (ev) => {
                if (ev.data.size > 0) state.recordedChunks.push(ev.data);
            });
            recorder.addEventListener('stop', async () => {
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
            });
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
    });
}
