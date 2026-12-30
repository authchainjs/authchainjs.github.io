/**
 * @file chat/calls.mjs
 * @description Authenticated WebRTC voice/video calling, ICE recovery, mid-call upgrades, ringtones, device switching, and mini-bar.
 * @license The MIT License (MIT) - [https://github.com/authchainjs/authchainjs.github.io/blob/master/LICENSE]
 * @copyright Copyright (c) 2026 Lauro Moraes - [https://github.com/subversivo58]
 */

import { WalletStore } from '../wallet-store.mjs'
import {
    actions,
    computeSafetyCode,
    findContact,
    generateMsgId,
    resolvePeerPublicKey,
    setAvatarContent,
    setToast,
    state,
    syncCallButtons
} from './state.mjs';
import { saveVoiceCallHistory } from './storage.mjs';

const VOICE_CALL_TONES = {
    incoming: new URL('../assets/audio/incoming-call.mp3', import.meta.url).href,
    outgoing: new URL('../assets/audio/outgoing-call.mp3', import.meta.url).href,
    rejected: new URL('../assets/audio/call-rejected.mp3', import.meta.url).href,
    ended: new URL('../assets/audio/call-ended.mp3', import.meta.url).href
};
const voiceRingtoneAudio = new Audio();
voiceRingtoneAudio.preload = 'auto';
const voiceEndAudio = new Audio(VOICE_CALL_TONES.ended);
voiceEndAudio.preload = 'auto';
const voiceRejectedAudio = new Audio(VOICE_CALL_TONES.rejected);
voiceRejectedAudio.preload = 'auto';

let synthToneCtx = null;
let synthRingInterval = null;
let vibrateInterval = null;
let activeCallWakeLock = null;
let activeIncomingNotification = null;

/**
 * Create or resume the Web Audio context used to synthesize fallback call tones.

 */
function getSynthAudioContext() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!synthToneCtx || synthToneCtx.state === 'closed') {
        synthToneCtx = new Ctx();
    }
    if (synthToneCtx.state === 'suspended') {
        synthToneCtx.resume().catch(() => {});
    }
    return synthToneCtx;
}

/**
 * Play a short sequence of synthesized oscillator notes at the requested peak gain.
 * @param {*} notes - notes value.
 * @param {*} gainPeak - gainPeak value.
 */
function playSynthBurst(notes, gainPeak = 0.06) {
    const ctx = getSynthAudioContext();
    if (!ctx) return;
    const baseTime = ctx.currentTime;
    for (const note of notes) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = note.type || 'sine';
        osc.frequency.setValueAtTime(note.freq, baseTime + note.offset);
        gain.gain.setValueAtTime(0.0001, baseTime + note.offset);
        gain.gain.exponentialRampToValueAtTime(gainPeak, baseTime + note.offset + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, baseTime + note.offset + note.duration);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(baseTime + note.offset);
        osc.stop(baseTime + note.offset + note.duration + 0.02);
    }
}

/**
 * Start the synthesized incoming or outgoing ringtone loop.
 * @param {*} type - type value.
 */
function startSynthRingtone(type) {
    stopSynthRingtone();
    /**
     * Play one synthesized ringtone phrase for the active call direction.

     */
const playOnce = () => {
        if (type === 'incoming') {
            playSynthBurst([
                { freq: 523.25, offset: 0, duration: 0.22 },
                { freq: 659.25, offset: 0.24, duration: 0.34 }
            ]);
        } else {
            playSynthBurst([
                { freq: 440, offset: 0, duration: 0.45 },
                { freq: 480, offset: 0, duration: 0.45 }
            ], 0.035);
        }
    };
    playOnce();
    synthRingInterval = setInterval(playOnce, type === 'incoming' ? 2100 : 2800);
}

/**
 * Stop the active synthesized ringtone interval.

 */
function stopSynthRingtone() {
    if (synthRingInterval) {
        clearInterval(synthRingInterval);
        synthRingInterval = null;
    }
}

/**
 * Start the repeating vibration pattern for an incoming call when supported.

 */
function startIncomingVibration() {
    stopIncomingVibration();
    if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return;
    try {
        navigator.vibrate([260, 140, 260]);
        vibrateInterval = setInterval(() => {
            try { navigator.vibrate([260, 140, 260]); } catch (_) {}
        }, 2000);
    } catch (_) {}
}

/**
 * Stop the incoming-call vibration pattern and clear its interval.

 */
function stopIncomingVibration() {
    if (vibrateInterval) {
        clearInterval(vibrateInterval);
        vibrateInterval = null;
    }
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        try { navigator.vibrate(0); } catch (_) {}
    }
}

/**
 * Close and clear the active incoming-call notification.

 */
function closeIncomingNotification() {
    if (activeIncomingNotification) {
        try { activeIncomingNotification.close(); } catch (_) {}
        activeIncomingNotification = null;
    }
}

/**
 * Show a system notification for an incoming voice or video call when permitted.
 * @param {*} contact - contact value.
 * @param {*} isVideo - isVideo value.
 * @param {*} callId - callId value.
 */
function showIncomingNotification(contact, isVideo, callId) {
    closeIncomingNotification();
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted' || !document.hidden) return;
    try {
        const label = isVideo ? 'Incoming video call' : 'Incoming voice call';
        activeIncomingNotification = new Notification(contact.nickname || 'AuthChainJS Messenger', {
            body: label,
            tag: `voice_${callId}`,
            renotify: true
        });
        activeIncomingNotification.addEventListener('click', () => {
            try { window.focus(); } catch (_) {}
            closeIncomingNotification();
        });
    } catch (_) {}
}

/**
 * Request a screen wake lock while a call is active, when the browser supports it.

 */
async function requestCallWakeLock() {
    if (activeCallWakeLock || typeof navigator === 'undefined' || !navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') return;
    try {
        activeCallWakeLock = await navigator.wakeLock.request('screen');
        activeCallWakeLock.addEventListener('release', () => {
            activeCallWakeLock = null;
        });
    } catch (_) {}
}

/**
 * Release the screen wake lock held for the active call.

 */
function releaseCallWakeLock() {
    if (!activeCallWakeLock) return;
    const lock = activeCallWakeLock;
    activeCallWakeLock = null;
    try { lock.release().catch(() => {}); } catch (_) {}
}

/**
 * Stop all call ringtone, vibration, and incoming-notification activity.

 */
function stopVoiceRingtone() {
    stopSynthRingtone();
    stopIncomingVibration();
    closeIncomingNotification();
    voiceRingtoneAudio.pause();
    voiceRingtoneAudio.loop = false;
    voiceRingtoneAudio.currentTime = 0;
    voiceRingtoneAudio.removeAttribute('src');
    voiceRingtoneAudio.load();
}

/**
 * Play the configured incoming or outgoing call ringtone, with synthesized fallback audio.
 * @param {*} type - type value.
 */
function playVoiceRingtone(type) {
    stopVoiceRingtone();
    voiceRingtoneAudio.src = VOICE_CALL_TONES[type];
    voiceRingtoneAudio.playbackRate = 1;
    voiceRingtoneAudio.loop = true;
    voiceRingtoneAudio.play().catch(() => {
        if (state.voiceCall) startSynthRingtone(type);
    });
    if (type === 'incoming') {
        startIncomingVibration();
    }
}

/**
 * Play the call-ended tone, falling back to a synthesized tone if playback fails.

 */
function playVoiceCallEndTone() {
    stopVoiceRingtone();
    voiceEndAudio.currentTime = 0;
    voiceEndAudio.play().catch(() => {
        playSynthBurst([
            { freq: 440, offset: 0, duration: 0.14 },
            { freq: 329.63, offset: 0.15, duration: 0.22 }
        ]);
    });
}

/**
 * Play the call-rejected tone and resolve when playback finishes or fallback playback completes.

 */
function playVoiceCallRejectedTone() {
    stopVoiceRingtone();
    voiceRejectedAudio.pause();
    voiceRejectedAudio.currentTime = 0;
    return new Promise(resolve => {
        let settled = false;
        let fallbackTimer = null;
        let safetyTimer = null;

        /**
         * Resolve the rejected-tone playback promise once and release listeners/timers.
         * @returns {void}
         */
        const finish = () => {
            if (settled) return;
            settled = true;
            if (fallbackTimer) {
                clearTimeout(fallbackTimer);
                fallbackTimer = null;
            }
            if (safetyTimer) {
                clearTimeout(safetyTimer);
                safetyTimer = null;
            }
            voiceRejectedAudio.removeEventListener('ended', finish);
            voiceRejectedAudio.removeEventListener('error', onAudioError);
            resolve();
        };

        /**
         * Play the synthesized fallback burst if audio element playback fails.
         * @returns {void}
         */
        const onAudioError = () => {
            if (settled || fallbackTimer) return;
            playSynthBurst([
                { freq: 360, offset: 0, duration: 0.16 },
                { freq: 280, offset: 0.2, duration: 0.24 }
            ]);
            fallbackTimer = setTimeout(finish, 460);
        };

        safetyTimer = setTimeout(finish, 2500);
        voiceRejectedAudio.addEventListener('ended', finish, { once: true });
        voiceRejectedAudio.addEventListener('error', onAudioError, { once: true });
        try {
            const playback = voiceRejectedAudio.play();
            if (playback && typeof playback.catch === 'function') {
                playback.catch(onAudioError);
            }
        } catch (_) {
            onAudioError();
        }
    });
}

/**
 * Retrieve a peer's contact record or create a minimal display fallback.
 * @param {*} peerId - peerId value.
 */
function getVoiceContact(peerId) {
    const contact = findContact(peerId);
    return contact || { id: peerId, nickname: `Contact ${peerId.slice(0, 6)}`, avatar: '' };
}

/**
 * Close the call device and safety-code popovers.

 */
export function closeVoicePopovers() {
    document.getElementById('voiceDevicesPanel')?.classList.add('hidden');
    document.getElementById('voiceSafetyPanel')?.classList.add('hidden');
}

/**
 * Synchronize the minimized-call bar with the current call and audio mute state.

 */
function syncMiniBar() {
    const miniBar = document.getElementById('voiceMiniBar');
    if (!miniBar) return;
    if (!state.voiceCall || !state.voiceMinimized) {
        miniBar.classList.add('hidden');
        return;
    }
    const contact = getVoiceContact(state.voiceCall.peerId);
    const durationEl = document.getElementById('voiceCallDuration');
    const statusEl = document.getElementById('voiceCallStatus');
    const timeText = (durationEl && durationEl.textContent) || (statusEl && statusEl.textContent) || 'Active call';
    const kindLabel = state.voiceCall.mediaType === 'video' ? 'Video' : 'Voice';
    document.getElementById('voiceMiniText').textContent = `${contact.nickname || 'Contact'} · ${kindLabel} · ${timeText}`;
    const tracks = state.voiceCall.localStream ? state.voiceCall.localStream.getAudioTracks() : [];
    const audioMuted = tracks.length > 0 && tracks.every(t => !t.enabled);
    document.getElementById('btnVoiceMiniMute').classList.toggle('muted', audioMuted);
    miniBar.classList.remove('hidden');
}

/**
 * Minimize or restore the active call overlay and update the mini call bar.
 * @param {*} minimized - minimized value.
 */
export function setVoiceMinimized(minimized) {
    if (!state.voiceCall) minimized = false;
    state.voiceMinimized = Boolean(minimized);
    if (state.voiceMinimized) closeVoicePopovers();
    const overlay = document.getElementById('voiceCallOverlay');
    if (state.voiceCall) {
        overlay.classList.toggle('hidden', state.voiceMinimized);
    }
    syncMiniBar();
}

/**
 * Send the local audio and video mute state to the connected call peer.

 */
function sendMediaStateSignal() {
    if (!state.voiceCall || !state.client || !state.client.isPeerOpen(state.voiceCall.peerId)) return;
    const stream = state.voiceCall.localStream;
    const audioTracks = stream ? stream.getAudioTracks() : [];
    const videoTracks = stream ? stream.getVideoTracks() : [];
    const audioMuted = audioTracks.length > 0 ? audioTracks.every(t => !t.enabled) : false;
    const videoMuted = videoTracks.length === 0 || videoTracks.every(t => !t.enabled || t.readyState === 'ended');
    try {
        state.client.sendData(state.voiceCall.peerId, {
            type: 'voice-call',
            action: 'media-state',
            callId: state.voiceCall.callId,
            audioMuted,
            videoMuted
        });
    } catch (_) {}
}

/**
 * Render the call overlay for the current call status, direction, and media state.
 * @param {*} status - status value.
 * @param {*} incoming - incoming value.
 * @param {*} active - active value.
 */
function updateVoiceCallUI(status, { incoming = false, active = false } = {}) {
    if (!state.voiceCall) return;
    const contact = getVoiceContact(state.voiceCall.peerId);
    const displayName = contact.nickname || 'Contact';
    const isVideo = state.voiceCall.mediaType === 'video';
    const localVideoTrack = state.voiceCall.localStream &&
        state.voiceCall.localStream.getVideoTracks().find(t => t.readyState !== 'ended');
    const localCamOn = Boolean(localVideoTrack && localVideoTrack.enabled);
    const hasPreviewStream = Boolean(localVideoTrack || state.voiceCall.cameraStream);

    const remoteVideoElement = document.getElementById('voiceRemoteVideo');
    const remoteStream = remoteVideoElement && remoteVideoElement.srcObject;
    const hasRemoteVideo = remoteStream instanceof MediaStream &&
        remoteStream.getVideoTracks().some(t => t.readyState !== 'ended');
    const showRemoteVideo = isVideo && hasRemoteVideo && !state.voiceCall.remoteVideoMuted;
    const showStage = isVideo && (hasRemoteVideo || hasPreviewStream || active);

    document.getElementById('voiceCallName').textContent = displayName;
    setAvatarContent(document.getElementById('voiceCallAvatar'), contact.avatar || '', displayName);
    setAvatarContent(document.getElementById('voiceRemoteOffAvatar'), contact.avatar || '', displayName);
    document.getElementById('voiceRemoteOffLabel').textContent = state.voiceCall.remoteVideoMuted
        ? `${displayName}'s camera is off`
        : (active ? 'Camera off' : 'Connecting video…');
    document.getElementById('voiceCallStatus').textContent = status;
    document.getElementById('voiceCallHint').textContent = isVideo
        ? (localCamOn ? 'Encrypted peer-to-peer video and audio' : 'Video call · Your camera is off')
        : 'Encrypted peer-to-peer audio';

    const isAudioMuted = Boolean(
        state.voiceCall.localStream &&
        state.voiceCall.localStream.getAudioTracks().length &&
        state.voiceCall.localStream.getAudioTracks().every(t => !t.enabled)
    );
    const muteBtn = document.getElementById('btnVoiceMute');
    muteBtn.classList.toggle('muted', isAudioMuted);
    muteBtn.setAttribute('aria-label', isAudioMuted ? 'Unmute microphone' : 'Mute microphone');
    muteBtn.title = isAudioMuted ? 'Unmute microphone' : 'Mute microphone';

    const camBtn = document.getElementById('btnVoiceCamera');
    camBtn.classList.toggle('muted', !localCamOn);
    camBtn.classList.toggle('active-cam', localCamOn && !isVideo);
    camBtn.setAttribute('aria-label', localCamOn ? 'Turn camera off' : 'Turn camera on');
    camBtn.title = localCamOn ? 'Turn camera off' : (isVideo ? 'Turn camera on' : 'Switch to video call');

    document.getElementById('btnVoiceAccept').classList.toggle('hidden', !incoming);
    document.getElementById('btnVoiceReject').classList.toggle('hidden', !incoming);
    muteBtn.classList.toggle('hidden', !active);
    camBtn.classList.toggle('hidden', !active);
    document.getElementById('btnVoiceSwitchCamera').classList.toggle('hidden', !active || !localVideoTrack);
    document.getElementById('btnVoiceMinimize').classList.toggle('hidden', incoming);
    document.getElementById('btnVoiceEnd').classList.toggle('hidden', incoming);

    const choiceBtn = document.getElementById('btnVoiceCameraChoice');
    choiceBtn.textContent = state.voiceCall.cameraStream ? 'Join without camera' : 'Join with camera';
    choiceBtn.classList.toggle('selected', Boolean(state.voiceCall.cameraStream));
    choiceBtn.setAttribute('aria-pressed', String(Boolean(state.voiceCall.cameraStream)));
    document.getElementById('voiceCameraChoice').classList.toggle('hidden', !incoming || !isVideo);

    document.getElementById('voiceRemoteMutedBadge').classList.toggle('hidden', !active || !state.voiceCall.remoteAudioMuted);

    if (remoteVideoElement) {
        remoteVideoElement.classList.toggle('hidden', !showRemoteVideo);
    }
    const remoteOffOverlay = document.getElementById('voiceRemoteOffOverlay');
    if (remoteOffOverlay) {
        remoteOffOverlay.classList.toggle('hidden', !showStage || showRemoteVideo);
    }

    const localPip = document.getElementById('voiceLocalPip');
    const localVideo = document.getElementById('voiceLocalVideo');
    const localPlaceholder = document.getElementById('voiceLocalPipPlaceholder');
    const showPip = showStage && (hasPreviewStream || active);
    if (localPip) localPip.classList.toggle('hidden', !showPip);
    if (localVideo) localVideo.classList.toggle('hidden', !hasPreviewStream || (localVideoTrack && !localVideoTrack.enabled));
    if (localPlaceholder) localPlaceholder.classList.toggle('hidden', Boolean(localCamOn || (incoming && state.voiceCall.cameraStream)));

    const videoStage = document.getElementById('voiceVideoStage');
    videoStage.classList.toggle('hidden', !showStage);
    videoStage.classList.toggle('swapped', Boolean(state.voiceSwappedPip));

    document.getElementById('voiceCallAvatar').classList.toggle('hidden', showStage);
    const overlay = document.getElementById('voiceCallOverlay');
    overlay.classList.toggle('is-video-active', showStage);
    overlay.classList.toggle('hidden', Boolean(state.voiceMinimized));

    syncMiniBar();
    syncCallButtons();
}

/**
 * Reset the call overlay, media elements, controls, and call-related visual state.

 */
function stopVoiceCallUI() {
    stopVoiceRingtone();
    releaseCallWakeLock();
    closeVoicePopovers();
    if (state.voiceCallTimer) clearInterval(state.voiceCallTimer);
    state.voiceCallTimer = null;
    state.voiceCallStartedAt = 0;
    state.voiceMinimized = false;
    state.voiceSwappedPip = false;

    const audio = document.getElementById('voiceRemoteAudio');
    const remoteVideo = document.getElementById('voiceRemoteVideo');
    const localVideo = document.getElementById('voiceLocalVideo');
    audio.pause();
    audio.srcObject = null;
    if (remoteVideo) { remoteVideo.pause(); remoteVideo.srcObject = null; remoteVideo.classList.add('hidden'); }
    if (localVideo) { localVideo.pause(); localVideo.srcObject = null; localVideo.classList.remove('hidden'); }
    document.getElementById('voiceRemoteOffOverlay').classList.add('hidden');
    document.getElementById('voiceLocalPip').classList.add('hidden');
    document.getElementById('voiceLocalPipPlaceholder').classList.add('hidden');
    document.getElementById('voiceRemoteMutedBadge').classList.add('hidden');
    document.getElementById('voiceUpgradeBanner').classList.add('hidden');
    document.getElementById('voiceVideoStage').classList.add('hidden');
    document.getElementById('voiceVideoStage').classList.remove('swapped');
    document.getElementById('voiceCallAvatar').classList.remove('hidden');
    document.getElementById('voiceCameraChoice').classList.add('hidden');
    document.getElementById('voiceMiniBar').classList.add('hidden');
    document.getElementById('voiceCallOverlay').classList.remove('is-video-active');
    document.getElementById('voiceCallOverlay').classList.add('hidden');
    document.getElementById('voiceCallDuration').textContent = '';
    document.getElementById('btnVoiceMinimize').classList.add('hidden');
    document.getElementById('btnVoiceMute').classList.remove('muted');
    document.getElementById('btnVoiceMiniMute').classList.remove('muted');
    document.getElementById('btnVoiceCamera').classList.remove('muted', 'active-cam');
    document.getElementById('btnVoiceCameraChoice').classList.remove('selected');
    syncCallButtons();
}

/**
 * Cleanly release senders and reset media transceivers on a shared peer connection between calls.
 */
function releasePeerMediaSenders(pc) {
    if (!pc) return;
    pc.getSenders().forEach(sender => {
        if (sender.track && (sender.track.kind === 'audio' || sender.track.kind === 'video')) {
            try { pc.removeTrack(sender); } catch (_) {}
        }
    });
    if (typeof pc.getTransceivers === 'function') {
        pc.getTransceivers().forEach(transceiver => {
            if (transceiver.stopped) return;
            const kind = (transceiver.receiver && transceiver.receiver.track && transceiver.receiver.track.kind) ||
                (transceiver.sender && transceiver.sender.track && transceiver.sender.track.kind) ||
                '';
            if (kind === 'audio' || kind === 'video' || !kind) {
                try {
                    if (transceiver.direction !== 'inactive') {
                        transceiver.direction = 'inactive';
                    }
                } catch (_) {}
            }
        });
    }
}

/**
 * Terminate the active call, persist its history, release media resources, and notify the peer when requested.

 */
export async function finishVoiceCall({
    notify = true,
    message = 'Call ended',
    tone = 'auto',
    signalAction = 'end',
    historyStatus = '',
    historyDetails = null
} = {}) {
    if (!state.voiceCall) return;
    const call = state.voiceCall;
    const wasEstablished = call.status === 'connecting' || call.status === 'active' || call.status === 'reconnecting';
    const remote = historyDetails && typeof historyDetails === 'object' ? historyDetails : {};
    const connectedAt = Number.isFinite(remote.connectedAt) && remote.connectedAt > 0
        ? remote.connectedAt
        : (call.connectedAt || 0);
    const endedAt = Number.isFinite(remote.endedAt) && remote.endedAt > 0
        ? remote.endedAt
        : Date.now();
    const durationSeconds = Number.isFinite(remote.durationSeconds)
        ? Math.max(0, Math.floor(remote.durationSeconds))
        : (connectedAt ? Math.max(0, Math.floor((endedAt - connectedAt) / 1000)) : 0);
    const finalStatus = historyStatus ||
        (signalAction === 'reject' ? 'rejected' : (signalAction === 'end' && connectedAt ? 'completed' : (connectedAt ? 'completed' : 'cancelled')));
    if (tone === 'auto') tone = connectedAt || wasEstablished ? 'ended' : 'none';
    stopVoiceRingtone();
    state.voiceCall = null;
    if (call.timeout) clearTimeout(call.timeout);
    if (call.iceRestartTimer) clearTimeout(call.iceRestartTimer);

    const historyPayload = {
        callId: call.callId || '',
        mediaType: call.mediaType === 'video' ? 'video' : 'audio',
        historyStatus: finalStatus,
        startedAt: call.startedAt || 0,
        connectedAt,
        endedAt,
        durationSeconds
    };
    if (notify && state.client && state.client.isPeerOpen(call.peerId)) {
        try {
            state.client.sendData(call.peerId, { type: 'voice-call', action: signalAction, ...historyPayload });
        } catch (_) {}
    }
    if (call.callId) {
        await saveVoiceCallHistory(
            call.peerId,
            call.callId,
            call.role === 'caller' ? 'out' : 'in',
            finalStatus,
            historyPayload
        ).catch(() => {});
    }
    if (call.localStream) call.localStream.getTracks().forEach(track => track.stop());
    if (call.cameraStream) call.cameraStream.getTracks().forEach(track => track.stop());
    const pc = state.client && state.client.peers.get(call.peerId);
    releasePeerMediaSenders(pc);
    if (tone === 'rejected') {
        await playVoiceCallRejectedTone();
    } else if (tone === 'ended') {
        playVoiceCallEndTone();
    }
    stopVoiceCallUI();
    if (message) setToast(message);
    if (message) setTimeout(() => setToast(''), 2200);
}

/**
 * Wait until the peer data channel is open or reject when signaling cannot establish the connection.
 * @param {*} peerId - peerId value.
 */
async function waitForVoiceDataChannel(peerId) {
    if (state.client && state.client.isPeerOpen(peerId)) return;
    if (!state.client || !state.client.isConnected()) throw new Error('Signaling is not connected.');
    await actions.maybeConnectToPeer(peerId);
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
        if (!state.client || !state.client.isConnected()) throw new Error('Signaling connection was lost.');
        if (state.client.isPeerOpen(peerId)) return;
        await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error('The peer data channel is not available.');
}

/**
 * Start the periodic call-duration display update for an established call.

 */
function startCallDurationTicker() {
    if (!state.voiceCall || state.voiceCallTimer) return;
    state.voiceCallStartedAt = state.voiceCall.connectedAt || Date.now();
    /**
     * Refresh the visible call duration from the call's connection start timestamp.

     */
const updateTime = () => {
        if (!state.voiceCallStartedAt) return;
        const seconds = Math.floor((Date.now() - state.voiceCallStartedAt) / 1000);
        document.getElementById('voiceCallDuration').textContent =
            String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
        if (state.voiceMinimized) syncMiniBar();
    };
    updateTime();
    state.voiceCallTimer = setInterval(updateTime, 1000);
}

const attachedVoicePcs = new WeakSet();
const attachedVoiceTracks = new WeakSet();

/**
 * Attach peer-connection and media-track handlers for the active voice or video call.
 * @param {string} peerId - Canonical peer identity ID.
 */
function attachVoicePeerHandlers(peerId) {
    const pc = state.client && state.client.peers.get(peerId);
    if (!pc) throw new Error('Peer connection is not available.');
    if (attachedVoicePcs.has(pc)) return;
    attachedVoicePcs.add(pc);
    pc.addEventListener('track', (event) => {
        if (!state.voiceCall || state.voiceCall.peerId !== peerId) return;
        if (!event.track || event.track.readyState === 'ended') return;

        const audio = document.getElementById('voiceRemoteAudio');
        const video = document.getElementById('voiceRemoteVideo');
        let stream = audio.srcObject instanceof MediaStream ? audio.srcObject : null;
        if (!stream) {
            stream = new MediaStream();
        }
        const existingOfSameKind = stream.getTracks().filter(t => t.kind === event.track.kind && t.id !== event.track.id);
        existingOfSameKind.forEach(oldTrack => stream.removeTrack(oldTrack));
        if (!stream.getTracks().some(t => t.id === event.track.id)) {
            stream.addTrack(event.track);
        }

        if (audio.srcObject !== stream) {
            audio.srcObject = stream;
        }
        if (audio.paused) {
            audio.play().catch(() => {});
        }

        if (event.track.kind === 'video') {
            if (state.voiceCall.mediaType !== 'video') {
                state.voiceCall.mediaType = 'video';
            }
            if (video.srcObject !== stream) {
                video.srcObject = stream;
            }
            if (video.paused) {
                video.play().catch(() => {});
            }
            if (!attachedVoiceTracks.has(event.track)) {
                attachedVoiceTracks.add(event.track);
                event.track.addEventListener('mute', () => {
                    if (state.voiceCall && state.voiceCall.peerId === peerId) {
                        updateVoiceCallUI(state.voiceCall.status === 'reconnecting' ? 'Reconnecting…' : 'Connected', { active: true });
                    }
                });
                event.track.addEventListener('unmute', () => {
                    if (state.voiceCall && state.voiceCall.peerId === peerId) {
                        updateVoiceCallUI(state.voiceCall.status === 'reconnecting' ? 'Reconnecting…' : 'Connected', { active: true });
                    }
                });
            }
        }

        stopVoiceRingtone();
        requestCallWakeLock();
        const becameActive = state.voiceCall.status !== 'active';
        if (!state.voiceCall.connectedAt) {
            state.voiceCall.connectedAt = Date.now();
            try {
                state.client.sendData(peerId, {
                    type: 'voice-call',
                    action: 'connected',
                    callId: state.voiceCall.callId || '',
                    connectedAt: state.voiceCall.connectedAt
                });
            } catch (_) {}
        }
        state.voiceCall.status = 'active';
        if (becameActive) {
            saveVoiceCallHistory(peerId, state.voiceCall.callId, state.voiceCall.role === 'caller' ? 'out' : 'in', 'active', {
                mediaType: state.voiceCall.mediaType,
                startedAt: state.voiceCall.startedAt,
                connectedAt: state.voiceCall.connectedAt
            }).catch(() => {});
        }
        startCallDurationTicker();
        updateVoiceCallUI('Connected', { active: true });
        sendMediaStateSignal();
    });
}

/**
 * Attach the local audio and available video tracks to the peer connection.
 * @param {*} peerId - peerId value.
 */
async function addVoiceTracks(peerId) {
    const pc = state.client && state.client.peers.get(peerId);
    if (!pc || !state.voiceCall || !state.voiceCall.localStream) throw new Error('Voice session is not ready.');
    attachVoicePeerHandlers(peerId);

    const transceivers = typeof pc.getTransceivers === 'function' ? pc.getTransceivers() : [];
    const reusedSenders = new Set();

    for (const track of state.voiceCall.localStream.getTracks()) {
        const existingSender = pc.getSenders().find(s => s.track && s.track.id === track.id);
        if (existingSender) {
            const match = transceivers.find(t => t.sender === existingSender);
            if (match && !match.stopped) {
                try { match.direction = 'sendrecv'; } catch (_) {}
            }
            reusedSenders.add(existingSender);
            continue;
        }
        // Reuse an existing non-stopped transceiver of the same kind from a prior call on this peer connection
        const reusable = transceivers.find(t =>
            !t.stopped &&
            t.sender &&
            !reusedSenders.has(t.sender) &&
            ((t.receiver && t.receiver.track && t.receiver.track.kind === track.kind) ||
                (t.sender.track && t.sender.track.kind === track.kind))
        );
        if (reusable && typeof reusable.sender.replaceTrack === 'function') {
            await reusable.sender.replaceTrack(track);
            try {
                reusable.direction = 'sendrecv';
            } catch (_) {}
            reusedSenders.add(reusable.sender);
        } else {
            const added = pc.addTrack(track, state.voiceCall.localStream);
            reusedSenders.add(added);
        }
    }

    // Keep any leftover video transceiver inactive on audio-only calls
    if (state.voiceCall.mediaType !== 'video') {
        for (const t of transceivers) {
            if (t.stopped) continue;
            const kind = (t.receiver && t.receiver.track && t.receiver.track.kind) || '';
            if (kind === 'video') {
                try {
                    if (t.sender && !reusedSenders.has(t.sender)) await t.sender.replaceTrack(null);
                    t.direction = 'inactive';
                } catch (_) {}
            }
        }
    } else {
        // Allow incoming remote video even if callee joined with camera off
        for (const t of transceivers) {
            if (t.stopped) continue;
            const kind = (t.receiver && t.receiver.track && t.receiver.track.kind) || '';
            if (kind === 'video' && t.direction === 'inactive' && !reusedSenders.has(t.sender)) {
                try { t.direction = 'recvonly'; } catch (_) {}
            }
        }
    }

    if (state.voiceCall.localStream.getVideoTracks().length) {
        const localVideo = document.getElementById('voiceLocalVideo');
        localVideo.srcObject = state.voiceCall.localStream;
        localVideo.play().catch(() => {});
    }
    return pc;
}

/**
 * Renegotiate the active call connection, optionally requesting an ICE restart.
 * @param {*} peerId - peerId value.
 * @param {*} iceRestart - iceRestart value.
 * @param {*} statusText - statusText value.
 */
async function renegotiateVoiceCall(peerId, { iceRestart = false, statusText = '' } = {}) {
    if (!state.voiceCall || state.voiceCall.peerId !== peerId || !state.client) return;
    const pc = await addVoiceTracks(peerId);
    if (pc.signalingState !== 'stable') {
        await new Promise(resolve => setTimeout(resolve, 250));
        if (!state.voiceCall || state.voiceCall.peerId !== peerId) return;
    }
    if (iceRestart && state.client && typeof state.client.refreshIceConfiguration === 'function') {
        await state.client.refreshIceConfiguration(peerId).catch(() => {});
        if (!state.voiceCall || state.voiceCall.peerId !== peerId || pc.signalingState === 'closed') return;
    }
    state.voiceCall.renegotiating = true;
    const offerOptions = state.voiceCall.mediaType === 'video'
        ? { offerToReceiveAudio: true, offerToReceiveVideo: true, iceRestart }
        : { offerToReceiveAudio: true, iceRestart };
    const offer = await pc.createOffer(offerOptions);
    await pc.setLocalDescription(offer);
    const nonceBytes = new Uint8Array(32);
    crypto.getRandomValues(nonceBytes);
    const nonce = Array.from(nonceBytes, byte => byte.toString(16).padStart(2, '0')).join('');
    state.voiceCall.negotiationNonce = nonce;
    state.voiceCall.signedOffer = await state.client.signPeerDescription(peerId, 'voice-offer', pc.localDescription, {
        callId: state.voiceCall.callId,
        nonce
    });
    state.client.sendData(peerId, {
        type: 'voice-call',
        action: 'offer',
        callId: state.voiceCall.callId,
        mediaType: state.voiceCall.mediaType,
        signedDescription: state.voiceCall.signedOffer
    });
    if (statusText) {
        const isActive = state.voiceCall.status === 'active' || state.voiceCall.status === 'reconnecting';
        updateVoiceCallUI(statusText, { active: isActive });
    }
}

/**
 * Create and send the initial authenticated call offer to the specified peer.
 * @param {*} peerId - peerId value.
 */
async function beginVoiceOffer(peerId) {
    await renegotiateVoiceCall(peerId, { statusText: 'Connecting…' });
}

/**
 * Handle peer-connection state changes and update call recovery or termination behavior.
 * @param {*} peerId - peerId value.
 * @param {*} info - info value.
 */
export function handleVoicePeerConnectionState(peerId, info = {}) {
    if (!state.voiceCall || state.voiceCall.peerId !== peerId) return;
    const call = state.voiceCall;
    const conn = info.connectionState || '';
    const ice = info.iceConnectionState || '';

    if (conn === 'connected' || ice === 'connected' || ice === 'completed') {
        if (call.iceRestartTimer) {
            clearTimeout(call.iceRestartTimer);
            call.iceRestartTimer = null;
        }
        call.iceRestartAttempt = 0;
        if (call.status === 'reconnecting') {
            call.status = 'active';
            updateVoiceCallUI('Connected', { active: true });
        }
        return;
    }

    if (conn === 'disconnected' || ice === 'disconnected') {
        if (call.status === 'active' || call.status === 'connecting') {
            call.status = 'reconnecting';
            updateVoiceCallUI('Reconnecting…', { active: call.connectedAt > 0 });
        }
    }

    if ((info.needsIceRestart || conn === 'failed' || ice === 'failed') &&
        (call.status === 'active' || call.status === 'connecting' || call.status === 'reconnecting')) {
        if ((call.iceRestartAttempt || 0) >= 2) {
            if (conn === 'failed' || ice === 'failed') {
                finishVoiceCall({
                    notify: true,
                    message: 'Call connection lost',
                    tone: 'ended',
                    signalAction: 'end',
                    historyStatus: call.connectedAt ? 'completed' : 'cancelled'
                });
            }
            return;
        }
        call.iceRestartAttempt = (call.iceRestartAttempt || 0) + 1;
        call.status = 'reconnecting';
        updateVoiceCallUI('Reconnecting…', { active: call.connectedAt > 0 });
        const isInitiator = call.role === 'caller';
        if (call.iceRestartTimer) clearTimeout(call.iceRestartTimer);
        call.iceRestartTimer = setTimeout(() => {
            call.iceRestartTimer = null;
            if (!state.voiceCall || state.voiceCall.callId !== call.callId) return;
            if (state.client && state.client.isPeerOpen(peerId)) {
                renegotiateVoiceCall(peerId, { iceRestart: true, statusText: 'Reconnecting…' }).catch(() => {});
            }
        }, isInitiator ? 120 : 1400);
    }
}

/**
 * Validate and process an incoming voice-call signaling message from a peer.
 * @param {*} peerId - peerId value.
 * @param {*} message - message value.
 */
export async function handleVoiceSignal(peerId, message) {
    const action = message.action;
    if (action === 'invite') {
        const callId = typeof message.callId === 'string' && message.callId.length > 0 && message.callId.length <= 128
            ? message.callId
            : generateMsgId();
        const startedAt = Number.isFinite(message.startedAt) && message.startedAt > 0
            ? message.startedAt
            : Date.now();
        const mediaType = message.mediaType === 'video' ? 'video' : 'audio';
        if (state.voiceCall) {
            await saveVoiceCallHistory(peerId, callId, 'in', 'rejected', { startedAt, mediaType });
            try {
                state.client.sendData(peerId, {
                    type: 'voice-call',
                    action: 'reject',
                    callId,
                    mediaType,
                    historyStatus: 'rejected',
                    startedAt
                });
            } catch (_) {}
            return;
        }
        state.voiceCall = {
            peerId,
            role: 'callee',
            status: 'incoming',
            mediaType,
            localStream: null,
            cameraStream: null,
            callId,
            startedAt,
            connectedAt: 0,
            remoteAudioMuted: false,
            remoteVideoMuted: false,
            pendingUpgradeRequest: false,
            renegotiating: false,
            iceRestartAttempt: 0,
            iceRestartTimer: null,
            selectedMicId: '',
            selectedCamId: '',
            selectedSpeakerId: ''
        };
        state.voiceMinimized = false;
        state.voiceSwappedPip = false;
        try {
            state.client.sendData(peerId, { type: 'voice-call', action: 'ringing', callId });
        } catch (_) {}
        await saveVoiceCallHistory(peerId, callId, 'in', 'incoming', { startedAt, mediaType });
        updateVoiceCallUI(mediaType === 'video' ? 'Incoming video call' : 'Incoming voice call', { incoming: true });
        playVoiceRingtone('incoming');
        showIncomingNotification(getVoiceContact(peerId), mediaType === 'video', callId);
        state.voiceCall.timeout = setTimeout(() => finishVoiceCall({
            notify: true,
            message: '',
            tone: 'none',
            signalAction: 'cancel',
            historyStatus: 'no-answer'
        }), 45000);
        return;
    }

    if (!state.voiceCall || state.voiceCall.peerId !== peerId) return;
    if (state.voiceCall.callId && message.callId && state.voiceCall.callId !== message.callId) return;

    if (action === 'ringing' && state.voiceCall.role === 'caller') {
        if (state.voiceCall.status === 'preparing' || state.voiceCall.status === 'calling') {
            state.voiceCall.status = 'ringing';
            updateVoiceCallUI('Ringing…');
        }
        return;
    }

    if (action === 'accept' && state.voiceCall.role === 'caller') {
        stopVoiceRingtone();
        requestCallWakeLock();
        if (state.voiceCall.timeout) clearTimeout(state.voiceCall.timeout);
        state.voiceCall.status = 'connecting';
        await saveVoiceCallHistory(peerId, state.voiceCall.callId, 'out', 'connecting', {
            mediaType: state.voiceCall.mediaType,
            startedAt: state.voiceCall.startedAt
        });
        await beginVoiceOffer(peerId);
        return;
    }

    if (action === 'connected') {
        if (!state.voiceCall.connectedAt) {
            state.voiceCall.connectedAt = Number.isFinite(message.connectedAt) && message.connectedAt > 0
                ? message.connectedAt
                : Date.now();
        }
        state.voiceCall.status = 'active';
        stopVoiceRingtone();
        requestCallWakeLock();
        startCallDurationTicker();
        await saveVoiceCallHistory(
            peerId,
            state.voiceCall.callId,
            state.voiceCall.role === 'caller' ? 'out' : 'in',
            'active',
            {
                mediaType: state.voiceCall.mediaType,
                startedAt: state.voiceCall.startedAt,
                connectedAt: state.voiceCall.connectedAt
            }
        );
        updateVoiceCallUI('Connected', { active: true });
        return;
    }

    if (action === 'media-state') {
        state.voiceCall.remoteAudioMuted = Boolean(message.audioMuted);
        state.voiceCall.remoteVideoMuted = Boolean(message.videoMuted);
        const isActive = state.voiceCall.status === 'active' || state.voiceCall.status === 'reconnecting';
        if (isActive) {
            updateVoiceCallUI(state.voiceCall.status === 'reconnecting' ? 'Reconnecting…' : 'Connected', { active: true });
        }
        return;
    }

    if (action === 'upgrade-video-request') {
        state.voiceCall.pendingUpgradeRequest = true;
        const contact = getVoiceContact(peerId);
        document.getElementById('voiceUpgradeText').textContent = `${contact.nickname || 'Contact'} wants to switch to video`;
        document.getElementById('voiceUpgradeBanner').classList.remove('hidden');
        if (state.voiceMinimized) setVoiceMinimized(false);
        return;
    }

    if (action === 'upgrade-video-accept') {
        state.voiceCall.mediaType = 'video';
        await saveVoiceCallHistory(peerId, state.voiceCall.callId, state.voiceCall.role === 'caller' ? 'out' : 'in', state.voiceCall.status, {
            mediaType: 'video',
            startedAt: state.voiceCall.startedAt,
            connectedAt: state.voiceCall.connectedAt
        }).catch(() => {});
        updateVoiceCallUI('Switching to video…', { active: true });
        await renegotiateVoiceCall(peerId, { statusText: 'Connected' });
        sendMediaStateSignal();
        return;
    }

    if (action === 'upgrade-video-decline') {
        if (state.voiceCall.mediaType === 'audio' && state.voiceCall.localStream) {
            const pc = state.client && state.client.peers.get(peerId);
            state.voiceCall.localStream.getVideoTracks().forEach(track => {
                if (pc) {
                    const sender = pc.getSenders().find(s => s.track && s.track.id === track.id);
                    if (sender) {
                        try { sender.replaceTrack(null).catch(() => {}); } catch (_) {}
                    }
                }
                state.voiceCall.localStream.removeTrack(track);
                track.stop();
            });
            document.getElementById('voiceLocalVideo').srcObject = null;
        }
        updateVoiceCallUI('Connected', { active: true });
        sendMediaStateSignal();
        setToast('Video switch declined');
        setTimeout(() => setToast(''), 2200);
        return;
    }

    if (action === 'reject') {
        await finishVoiceCall({
            notify: false,
            message: state.voiceCall.role === 'caller' ? 'Call declined' : '',
            tone: state.voiceCall.role === 'caller' ? 'rejected' : 'none',
            historyStatus: 'rejected',
            historyDetails: message
        });
        return;
    }

    if (action === 'offer') {
        const pc = state.client.peers.get(peerId);
        if (!pc) throw new Error('Peer connection was closed.');
        if (!message.signedDescription || message.callId !== state.voiceCall.callId) {
            throw new Error('The voice offer is missing its authenticated negotiation data.');
        }
        const nonce = message.signedDescription.context && message.signedDescription.context.nonce;
        const offerContext = { callId: state.voiceCall.callId, nonce };
        const cachedPeerPub = await resolvePeerPublicKey(peerId).catch(() => null);
        const verifiedOffer = await state.client.verifyPeerDescription(
            peerId,
            'voice-offer',
            message.signedDescription,
            offerContext,
            cachedPeerPub
        );

        if (message.mediaType === 'video' && state.voiceCall.mediaType !== 'video') {
            state.voiceCall.mediaType = 'video';
            saveVoiceCallHistory(peerId, state.voiceCall.callId, state.voiceCall.role === 'caller' ? 'out' : 'in', state.voiceCall.status, {
                mediaType: 'video',
                startedAt: state.voiceCall.startedAt,
                connectedAt: state.voiceCall.connectedAt
            }).catch(() => {});
        }

        const myId = (state.wallet && state.wallet.identity && state.wallet.identity.id) || '';
        const isPolite = myId < peerId;
        if (pc.signalingState !== 'stable') {
            if (!isPolite) return;
            try { await pc.setLocalDescription({ type: 'rollback' }); } catch (_) {}
        }

        attachVoicePeerHandlers(peerId);
        await state.client.setPeerRemoteDescription(peerId, verifiedOffer);
        await addVoiceTracks(peerId);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        const answerContext = {
            callId: state.voiceCall.callId,
            nonce,
            offerHash: await state.client.hashPeerDescription(message.signedDescription)
        };
        const signedAnswer = await state.client.signPeerDescription(peerId, 'voice-answer', pc.localDescription, answerContext);
        state.client.sendData(peerId, {
            type: 'voice-call',
            action: 'answer',
            callId: state.voiceCall.callId,
            signedDescription: signedAnswer
        });
        const isActive = state.voiceCall.status === 'active' || state.voiceCall.status === 'reconnecting';
        updateVoiceCallUI(isActive ? (state.voiceCall.status === 'reconnecting' ? 'Reconnecting…' : 'Connected') : 'Connecting…', { active: isActive });
        return;
    }

    if (action === 'answer') {
        const pc = state.client.peers.get(peerId);
        if (!pc) throw new Error('Peer connection was closed.');
        if (!message.signedDescription || message.callId !== state.voiceCall.callId || !state.voiceCall.signedOffer) {
            throw new Error('The voice answer is missing its authenticated negotiation data.');
        }
        const expectedContext = {
            callId: state.voiceCall.callId,
            nonce: state.voiceCall.negotiationNonce,
            offerHash: await state.client.hashPeerDescription(state.voiceCall.signedOffer)
        };
        const cachedPeerPub = await resolvePeerPublicKey(peerId).catch(() => null);
        const verifiedAnswer = await state.client.verifyPeerDescription(
            peerId,
            'voice-answer',
            message.signedDescription,
            expectedContext,
            cachedPeerPub
        );
        if (pc.signalingState === 'have-local-offer') {
            await state.client.setPeerRemoteDescription(peerId, verifiedAnswer);
        }
        state.voiceCall.renegotiating = false;
        const isActive = state.voiceCall.status === 'active' || state.voiceCall.status === 'reconnecting';
        updateVoiceCallUI(isActive ? (state.voiceCall.status === 'reconnecting' ? 'Reconnecting…' : 'Connected') : 'Connecting…', { active: isActive });
        return;
    }

    if (action === 'cancel') {
        await finishVoiceCall({
            notify: false,
            message: '',
            tone: 'none',
            historyStatus: message.historyStatus === 'no-answer' ? 'no-answer' : 'cancelled',
            historyDetails: message
        });
        return;
    }

    if (action === 'end') {
        const endedStatus = message.historyStatus ||
            ((message.connectedAt || state.voiceCall.connectedAt) ? 'completed' : 'cancelled');
        await finishVoiceCall({
            notify: false,
            message: 'Call ended',
            tone: 'ended',
            historyStatus: endedStatus,
            historyDetails: message
        });
    }
}

/**
 * Start an outgoing voice or video call to the selected peer.
 * @param {*} peerIdOverride - peerIdOverride value.
 * @param {*} mediaType - mediaType value.
 */
export async function startVoiceCall(peerIdOverride = '', mediaType = 'audio') {
    const peerId = WalletStore.isValidPeerKey(peerIdOverride)
        ? peerIdOverride
        : state.activePeerId;
    if (!peerId || !state.client || state.voiceCall) return;
    const callButton = document.getElementById('btnVoiceCall');
    const contact = findContact(peerId);
    if (!contact || contact.status !== 'accepted') {
        setToast(mediaType === 'video'
            ? 'Video calls are available for accepted contacts.'
            : 'Voice calls are available for accepted contacts.');
        setTimeout(() => setToast(''), 2500);
        return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setToast('Microphone access is not available in this browser.');
        setTimeout(() => setToast(''), 2500);
        return;
    }

    callButton.disabled = true;
    const callId = generateMsgId();
    const startedAt = Date.now();
    const normalizedMediaType = mediaType === 'video' ? 'video' : 'audio';
    state.voiceCall = {
        peerId,
        role: 'caller',
        status: 'preparing',
        mediaType: normalizedMediaType,
        localStream: null,
        cameraStream: null,
        callId,
        startedAt,
        connectedAt: 0,
        remoteAudioMuted: false,
        remoteVideoMuted: false,
        pendingUpgradeRequest: false,
        renegotiating: false,
        iceRestartAttempt: 0,
        iceRestartTimer: null,
        selectedMicId: '',
        selectedCamId: '',
        selectedSpeakerId: ''
    };
    state.voiceMinimized = false;
    state.voiceSwappedPip = false;
    syncCallButtons();
    await saveVoiceCallHistory(peerId, callId, 'out', 'initiated', { startedAt, mediaType: normalizedMediaType });
    updateVoiceCallUI('Preparing call…');
    state.voiceCall.timeout = setTimeout(() => finishVoiceCall({
        notify: true,
        message: 'No answer',
        tone: 'none',
        signalAction: 'cancel',
        historyStatus: 'no-answer'
    }), 45000);

    try {
        const acquiredStream = await navigator.mediaDevices.getUserMedia({
            audio: true,
            video: normalizedMediaType === 'video' ? { facingMode: 'user' } : false
        });
        if (!state.voiceCall || state.voiceCall.callId !== callId) {
            acquiredStream.getTracks().forEach(t => t.stop());
            return;
        }
        state.voiceCall.localStream = acquiredStream;
        if (normalizedMediaType === 'video') {
            document.getElementById('voiceLocalVideo').srcObject = acquiredStream;
            document.getElementById('voiceLocalVideo').play().catch(() => {});
        }
        updateVoiceCallUI('Calling…');
        await waitForVoiceDataChannel(peerId);
        if (!state.voiceCall || state.voiceCall.callId !== callId) return;
        attachVoicePeerHandlers(peerId);
        state.client.sendData(peerId, {
            type: 'voice-call',
            action: 'invite',
            callId: state.voiceCall.callId,
            mediaType: state.voiceCall.mediaType,
            startedAt: state.voiceCall.startedAt
        });
        state.voiceCall.status = 'calling';
        playVoiceRingtone('outgoing');
    } catch (error) {
        if (state.voiceCall && state.voiceCall.callId === callId) {
            finishVoiceCall({
                notify: false,
                message: error && error.message ? error.message : 'Could not start the voice call.'
            });
        }
    }
}

/**
 * Accept the currently pending incoming call and establish its media connection.

 */
async function acceptVoiceCall() {
    if (!state.voiceCall || state.voiceCall.role !== 'callee') return;
    const callId = state.voiceCall.callId;
    const peerId = state.voiceCall.peerId;
    stopVoiceRingtone();
    try {
        if (state.voiceCall.timeout) clearTimeout(state.voiceCall.timeout);
        const audioStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        if (!state.voiceCall || state.voiceCall.callId !== callId) {
            audioStream.getTracks().forEach(t => t.stop());
            return;
        }
        const tracks = audioStream.getAudioTracks();
        if (state.voiceCall.cameraStream) tracks.push(...state.voiceCall.cameraStream.getVideoTracks());
        state.voiceCall.localStream = new MediaStream(tracks);
        if (state.voiceCall.cameraStream) {
            state.voiceCall.cameraStream = null;
            document.getElementById('voiceLocalVideo').srcObject = state.voiceCall.localStream;
            document.getElementById('voiceLocalVideo').play().catch(() => {});
        }
        requestCallWakeLock();
        attachVoicePeerHandlers(peerId);
        state.client.sendData(peerId, {
            type: 'voice-call',
            action: 'accept',
            callId,
            cameraEnabled: state.voiceCall.localStream.getVideoTracks().length > 0
        });
        state.voiceCall.status = 'connecting';
        await saveVoiceCallHistory(peerId, callId, 'in', 'connecting', {
            mediaType: state.voiceCall.mediaType,
            startedAt: state.voiceCall.startedAt
        });
        updateVoiceCallUI('Connecting…');
    } catch (error) {
        if (state.voiceCall && state.voiceCall.callId === callId) {
            finishVoiceCall({
                notify: true,
                message: error && error.message ? error.message : 'Microphone access was denied',
                signalAction: 'cancel',
                historyStatus: 'cancelled'
            });
        }
    }
}

/**
 * Toggle whether the user intends to join an incoming video call with the camera enabled.

 */
async function toggleIncomingCameraChoice() {
    if (!state.voiceCall || state.voiceCall.role !== 'callee' || state.voiceCall.mediaType !== 'video' || state.voiceCall.status !== 'incoming') return;
    const callId = state.voiceCall.callId;
    if (state.voiceCall.cameraStream) {
        state.voiceCall.cameraStream.getTracks().forEach(track => track.stop());
        state.voiceCall.cameraStream = null;
        document.getElementById('voiceLocalVideo').srcObject = null;
        updateVoiceCallUI('Incoming video call', { incoming: true });
        return;
    }
    try {
        const camStream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: 'user' } });
        if (!state.voiceCall || state.voiceCall.callId !== callId || state.voiceCall.status !== 'incoming') {
            camStream.getTracks().forEach(t => t.stop());
            return;
        }
        state.voiceCall.cameraStream = camStream;
        document.getElementById('voiceLocalVideo').srcObject = camStream;
        document.getElementById('voiceLocalVideo').play().catch(() => {});
        updateVoiceCallUI('Incoming video call', { incoming: true });
    } catch (error) {
        setToast(error && error.message ? error.message : 'Camera access was denied.');
        setTimeout(() => setToast(''), 3000);
    }
}

/**
 * Acquire the local camera stream and attach its video track to the active call.
 * @param {*} call - call value.
 */
async function acquireAndAttachLocalCamera(call) {
    const constraints = call.selectedCamId
        ? { audio: false, video: { deviceId: { exact: call.selectedCamId } } }
        : { audio: false, video: { facingMode: 'user' } };
    const camStream = await navigator.mediaDevices.getUserMedia(constraints);
    const track = camStream.getVideoTracks()[0];
    if (!state.voiceCall || state.voiceCall.callId !== call.callId || !state.voiceCall.localStream) {
        camStream.getTracks().forEach(t => t.stop());
        return null;
    }
    state.voiceCall.localStream.addTrack(track);
    document.getElementById('voiceLocalVideo').srcObject = state.voiceCall.localStream;
    document.getElementById('voiceLocalVideo').play().catch(() => {});
    return track;
}

/**
 * Respond to a peer's request to upgrade an active voice call to video.
 * @param {*} mode - mode value.
 */
async function respondToVideoUpgrade(mode) {
    if (!state.voiceCall) return;
    const call = state.voiceCall;
    call.pendingUpgradeRequest = false;
    document.getElementById('voiceUpgradeBanner').classList.add('hidden');
    if (mode === 'decline') {
        try {
            state.client.sendData(call.peerId, { type: 'voice-call', action: 'upgrade-video-decline', callId: call.callId });
        } catch (_) {}
        return;
    }
    let cameraEnabled = false;
    if (mode === 'accept-cam') {
        try {
            const track = await acquireAndAttachLocalCamera(call);
            cameraEnabled = Boolean(track);
        } catch (error) {
            setToast(error && error.message ? error.message : 'Camera access was denied.');
            setTimeout(() => setToast(''), 2500);
        }
    }
    if (!state.voiceCall || state.voiceCall.callId !== call.callId) return;
    call.mediaType = 'video';
    await saveVoiceCallHistory(call.peerId, call.callId, call.role === 'caller' ? 'out' : 'in', call.status, {
        mediaType: 'video',
        startedAt: call.startedAt,
        connectedAt: call.connectedAt
    }).catch(() => {});
    try {
        state.client.sendData(call.peerId, {
            type: 'voice-call',
            action: 'upgrade-video-accept',
            callId: call.callId,
            cameraEnabled
        });
    } catch (_) {}
    updateVoiceCallUI('Connecting video…', { active: true });
}

/**
 * Enable or disable the local camera during an active call.

 */
async function toggleVoiceCamera() {
    if (!state.voiceCall || !state.voiceCall.localStream) return;
    const call = state.voiceCall;
    if (call.pendingUpgradeRequest) {
        await respondToVideoUpgrade('accept-cam');
        return;
    }

    const track = call.localStream.getVideoTracks().find(t => t.readyState !== 'ended');
    if (track) {
        track.enabled = !track.enabled;
        updateVoiceCallUI(call.status === 'reconnecting' ? 'Reconnecting…' : 'Connected', { active: true });
        sendMediaStateSignal();
        return;
    }

    try {
        const newTrack = await acquireAndAttachLocalCamera(call);
        if (!newTrack) return;
        if (call.mediaType === 'audio') {
            await addVoiceTracks(call.peerId);
            state.client.sendData(call.peerId, {
                type: 'voice-call',
                action: 'upgrade-video-request',
                callId: call.callId
            });
            setToast('Requested switch to video…');
            setTimeout(() => setToast(''), 2400);
        } else {
            await renegotiateVoiceCall(call.peerId, { statusText: 'Connected' });
        }
        updateVoiceCallUI(call.status === 'reconnecting' ? 'Reconnecting…' : 'Connected', { active: true });
        sendMediaStateSignal();
    } catch (error) {
        setToast(error && error.message ? error.message : 'Camera access was denied.');
        setTimeout(() => setToast(''), 2800);
    }
}

/**
 * Switch the active local video track to another available camera device.

 */
async function switchVoiceCamera() {
    if (!state.voiceCall || !state.voiceCall.localStream || !state.client) return;
    const callId = state.voiceCall.callId;
    const currentTrack = state.voiceCall.localStream.getVideoTracks()[0];
    if (!currentTrack) return;
    const nextFacing = currentTrack.getSettings().facingMode === 'environment' ? 'user' : 'environment';
    let replacementStream;
    try {
        replacementStream = await navigator.mediaDevices.getUserMedia({
            audio: false, video: { facingMode: { exact: nextFacing } }
        });
        if (!state.voiceCall || state.voiceCall.callId !== callId) {
            replacementStream.getTracks().forEach(t => t.stop());
            replacementStream = null;
            return;
        }
        const replacementTrack = replacementStream.getVideoTracks()[0];
        replacementTrack.enabled = currentTrack.enabled;
        const pc = state.client.peers.get(state.voiceCall.peerId);
        const sender = pc && pc.getSenders().find(item => item.track && item.track.kind === 'video');
        if (!sender) throw new Error('Video sender is not available.');
        await sender.replaceTrack(replacementTrack);
        state.voiceCall.localStream.removeTrack(currentTrack);
        state.voiceCall.localStream.addTrack(replacementTrack);
        currentTrack.stop();
        document.getElementById('voiceLocalVideo').srcObject = state.voiceCall.localStream;
        document.getElementById('voiceLocalVideo').play().catch(() => {});
        replacementStream = null;
    } catch (error) {
        setToast(error && error.message ? error.message : 'Could not switch camera.');
        setTimeout(() => setToast(''), 3000);
    } finally {
        if (replacementStream) replacementStream.getTracks().forEach(track => track.stop());
    }
}

/**
 * Toggle the local microphone tracks and notify the peer of the updated media state.

 */
function toggleMicrophoneMute() {
    if (!state.voiceCall || !state.voiceCall.localStream) return;
    const tracks = state.voiceCall.localStream.getAudioTracks();
    if (!tracks.length) return;
    const enabled = !tracks[0].enabled;
    tracks.forEach(track => { track.enabled = enabled; });
    const isActive = state.voiceCall.status === 'active' || state.voiceCall.status === 'reconnecting';
    updateVoiceCallUI(document.getElementById('voiceCallStatus').textContent || 'Connected', {
        incoming: state.voiceCall.status === 'incoming',
        active: isActive
    });
    sendMediaStateSignal();
}

/**
 * Open the call device selector and enumerate available audio and video devices.

 */
async function openDevicesPopover() {
    const panel = document.getElementById('voiceDevicesPanel');
    const safety = document.getElementById('voiceSafetyPanel');
    if (safety) safety.classList.add('hidden');
    if (!panel.classList.contains('hidden')) {
        panel.classList.add('hidden');
        return;
    }
    panel.classList.remove('hidden');
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== 'function') return;

    const micSelect = document.getElementById('voiceMicSelect');
    const camSelect = document.getElementById('voiceCamSelect');
    const camField = document.getElementById('voiceCamField');
    const speakerSelect = document.getElementById('voiceSpeakerSelect');
    const speakerField = document.getElementById('voiceSpeakerField');
    const audioEl = document.getElementById('voiceRemoteAudio');

    micSelect.textContent = '';
    camSelect.textContent = '';
    speakerSelect.textContent = '';

    const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
    const mics = devices.filter(d => d.kind === 'audioinput');
    const cams = devices.filter(d => d.kind === 'videoinput');
    const speakers = devices.filter(d => d.kind === 'audiooutput');

    const curMicId = state.voiceCall && state.voiceCall.localStream?.getAudioTracks()[0]?.getSettings().deviceId;
    const curCamId = state.voiceCall && state.voiceCall.localStream?.getVideoTracks()[0]?.getSettings().deviceId;

    mics.forEach((d, idx) => {
        const opt = document.createElement('option');
        opt.value = d.deviceId;
        opt.textContent = d.label || `Microphone ${idx + 1}`;
        if (d.deviceId === (state.voiceCall?.selectedMicId || curMicId)) opt.selected = true;
        micSelect.appendChild(opt);
    });

    camField.classList.toggle('hidden', cams.length === 0);
    cams.forEach((d, idx) => {
        const opt = document.createElement('option');
        opt.value = d.deviceId;
        opt.textContent = d.label || `Camera ${idx + 1}`;
        if (d.deviceId === (state.voiceCall?.selectedCamId || curCamId)) opt.selected = true;
        camSelect.appendChild(opt);
    });

    const canSelectSpeaker = typeof audioEl.setSinkId === 'function' && speakers.length > 0;
    speakerField.classList.toggle('hidden', !canSelectSpeaker);
    if (canSelectSpeaker) {
        speakers.forEach((d, idx) => {
            const opt = document.createElement('option');
            opt.value = d.deviceId;
            opt.textContent = d.label || `Speaker ${idx + 1}`;
            if (d.deviceId === (state.voiceCall?.selectedSpeakerId || audioEl.sinkId)) opt.selected = true;
            speakerSelect.appendChild(opt);
        });
    }
}

/**
 * Switch the active call's microphone input to the selected device.
 * @param {*} deviceId - deviceId value.
 */
async function applySelectedAudioInput(deviceId) {
    if (!state.voiceCall || !state.voiceCall.localStream || !deviceId) return;
    const callId = state.voiceCall.callId;
    state.voiceCall.selectedMicId = deviceId;
    try {
        const nextStream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: deviceId } }, video: false });
        if (!state.voiceCall || state.voiceCall.callId !== callId) {
            nextStream.getTracks().forEach(t => t.stop());
            return;
        }
        const newTrack = nextStream.getAudioTracks()[0];
        const oldTrack = state.voiceCall.localStream.getAudioTracks()[0];
        if (oldTrack) newTrack.enabled = oldTrack.enabled;
        const pc = state.client && state.client.peers.get(state.voiceCall.peerId);
        const sender = pc && pc.getSenders().find(s => s.track && s.track.kind === 'audio');
        if (sender) await sender.replaceTrack(newTrack);
        if (oldTrack) {
            state.voiceCall.localStream.removeTrack(oldTrack);
            oldTrack.stop();
        }
        state.voiceCall.localStream.addTrack(newTrack);
    } catch (err) {
        setToast((err && err.message) || 'Could not change microphone.');
        setTimeout(() => setToast(''), 2500);
    }
}

/**
 * Switch the active call's camera input to the selected device.
 * @param {*} deviceId - deviceId value.
 */
async function applySelectedVideoInput(deviceId) {
    if (!state.voiceCall || !deviceId) return;
    const callId = state.voiceCall.callId;
    state.voiceCall.selectedCamId = deviceId;
    const oldTrack = state.voiceCall.localStream?.getVideoTracks()[0];
    if (!oldTrack) return;
    try {
        const nextStream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { deviceId: { exact: deviceId } } });
        if (!state.voiceCall || state.voiceCall.callId !== callId) {
            nextStream.getTracks().forEach(t => t.stop());
            return;
        }
        const newTrack = nextStream.getVideoTracks()[0];
        newTrack.enabled = oldTrack.enabled;
        const pc = state.client && state.client.peers.get(state.voiceCall.peerId);
        const sender = pc && pc.getSenders().find(s => s.track && s.track.kind === 'video');
        if (sender) await sender.replaceTrack(newTrack);
        state.voiceCall.localStream.removeTrack(oldTrack);
        state.voiceCall.localStream.addTrack(newTrack);
        oldTrack.stop();
        document.getElementById('voiceLocalVideo').srcObject = state.voiceCall.localStream;
        document.getElementById('voiceLocalVideo').play().catch(() => {});
    } catch (err) {
        setToast((err && err.message) || 'Could not change camera.');
        setTimeout(() => setToast(''), 2500);
    }
}

/**
 * Select the audio output device for the active call when supported.
 * @param {*} deviceId - deviceId value.
 */
async function applySelectedAudioOutput(deviceId) {
    if (!deviceId) return;
    const audioEl = document.getElementById('voiceRemoteAudio');
    if (typeof audioEl.setSinkId !== 'function') return;
    try {
        await audioEl.setSinkId(deviceId);
        if (state.voiceCall) state.voiceCall.selectedSpeakerId = deviceId;
    } catch (err) {
        setToast((err && err.message) || 'Could not change audio output.');
        setTimeout(() => setToast(''), 2500);
    }
}

/**
 * Toggle the call safety-code panel and refresh its displayed verification code.

 */
async function toggleSafetyPopover() {
    const panel = document.getElementById('voiceSafetyPanel');
    const devices = document.getElementById('voiceDevicesPanel');
    if (devices) devices.classList.add('hidden');
    if (!panel.classList.contains('hidden')) {
        panel.classList.add('hidden');
        return;
    }
    panel.classList.remove('hidden');
    const codeEl = document.getElementById('voiceSafetyCode');
    codeEl.textContent = 'Computing…';
    if (!state.voiceCall) return;
    const code = await computeSafetyCode(state.voiceCall.peerId);
    if (panel.isConnected) codeEl.textContent = code || 'Unavailable';
}

/**
 * Register the call interface buttons and their associated user interaction handlers.

 */
export function wireCallControls() {
    document.getElementById('btnVoiceCall').addEventListener('click', () => startVoiceCall('', 'audio'));
    document.getElementById('btnVideoCall').addEventListener('click', () => startVoiceCall('', 'video'));
    document.getElementById('btnVoiceAccept').addEventListener('click', acceptVoiceCall);
    document.getElementById('btnVoiceCameraChoice').addEventListener('click', toggleIncomingCameraChoice);
    document.getElementById('btnVoiceCamera').addEventListener('click', toggleVoiceCamera);
    document.getElementById('btnVoiceSwitchCamera').addEventListener('click', switchVoiceCamera);
    document.getElementById('btnVoiceReject').addEventListener('click', () => finishVoiceCall({
        notify: true,
        message: 'Call declined',
        tone: 'none',
        signalAction: 'reject',
        historyStatus: 'rejected'
    }));

    /**
     * Handle the call-end control and terminate the active call.

     */
const endHandler = () => {
        if (!state.voiceCall) return;
        const pending = state.voiceCall.status === 'preparing' ||
            state.voiceCall.status === 'calling' ||
            state.voiceCall.status === 'ringing' ||
            state.voiceCall.status === 'incoming' ||
            state.voiceCall.status === 'connecting';
        finishVoiceCall({
            notify: true,
            message: pending ? 'Call cancelled' : 'Call ended',
            tone: pending ? 'none' : 'ended',
            signalAction: pending ? 'cancel' : 'end',
            historyStatus: pending ? 'cancelled' : 'completed'
        });
    };

    document.getElementById('btnVoiceEnd').addEventListener('click', endHandler);
    document.getElementById('btnVoiceMiniEnd').addEventListener('click', endHandler);
    document.getElementById('btnVoiceMute').addEventListener('click', toggleMicrophoneMute);
    document.getElementById('btnVoiceMiniMute').addEventListener('click', toggleMicrophoneMute);
    document.getElementById('btnVoiceMinimize').addEventListener('click', () => setVoiceMinimized(true));
    document.getElementById('btnVoiceRestore').addEventListener('click', () => setVoiceMinimized(false));
    document.getElementById('voiceLocalPip').addEventListener('click', () => {
        if (!state.voiceCall) return;
        state.voiceSwappedPip = !state.voiceSwappedPip;
        document.getElementById('voiceVideoStage').classList.toggle('swapped', state.voiceSwappedPip);
    });
    document.getElementById('btnVoiceDevices').addEventListener('click', openDevicesPopover);
    document.getElementById('btnCloseDevices').addEventListener('click', () => document.getElementById('voiceDevicesPanel').classList.add('hidden'));
    document.getElementById('voiceMicSelect').addEventListener('change', e => applySelectedAudioInput(e.target.value));
    document.getElementById('voiceCamSelect').addEventListener('change', e => applySelectedVideoInput(e.target.value));
    document.getElementById('voiceSpeakerSelect').addEventListener('change', e => applySelectedAudioOutput(e.target.value));

    document.getElementById('btnVoiceSafety').addEventListener('click', toggleSafetyPopover);
    document.getElementById('btnCloseSafety').addEventListener('click', () => document.getElementById('voiceSafetyPanel').classList.add('hidden'));

    document.getElementById('btnUpgradeAcceptCam').addEventListener('click', () => respondToVideoUpgrade('accept-cam'));
    document.getElementById('btnUpgradeViewOnly').addEventListener('click', () => respondToVideoUpgrade('view-only'));
    document.getElementById('btnUpgradeDecline').addEventListener('click', () => respondToVideoUpgrade('decline'));
}
