window.els = {
    themeToggle: document.getElementById('theme-toggle'),
    lightIcon: document.getElementById('theme-icon-light'),
    darkIcon: document.getElementById('theme-icon-dark'),

    controlsCard: document.getElementById('controls-card'),
    btnFile: document.getElementById('btn-file'),
    fileInput: document.getElementById('file-input'),

    mediaPlayer: document.getElementById('media-player'),
    visualizerContainer: document.getElementById('visualizer-container'),
    audioVisualizer: document.getElementById('audio-visualizer'),
    visualizerPanWrapper: document.getElementById('visualizer-pan-wrapper'),
    visualizerPan: document.getElementById('visualizer-pan'),
    btnZoomIn: document.getElementById('btn-zoom-in'),
    btnZoomOut: document.getElementById('btn-zoom-out'),
    btnZoomReset: document.getElementById('btn-zoom-reset'),
    btnMediaLoop: document.getElementById('btn-media-loop'),

    startTimeInput: document.getElementById('start-time'),
    btnJumpStart: document.getElementById('btn-jump-start'),
    btnSetStart: document.getElementById('btn-set-start'),
    endTimeInput: document.getElementById('end-time'),
    btnJumpEnd: document.getElementById('btn-jump-end'),
    btnSetEnd: document.getElementById('btn-set-end'),

    sampleRateSelect: document.getElementById('sample-rate'),
    bitrateSelect: document.getElementById('bitrate'),
    fadeInInput: document.getElementById('fade-in'),
    fadeOutInput: document.getElementById('fade-out'),

    progressContainer: document.getElementById('progress-container'),
    progressBar: document.getElementById('progress-bar'),
    progressText: document.getElementById('progress-text'),
    progressPercent: document.getElementById('progress-percent'),

    btnExtract: document.getElementById('btn-extract'),

    outputContainer: document.getElementById('output-container'),
    outputPlayer: document.getElementById('output-player'),
    btnDownload: document.getElementById('btn-download')
};

window.currentMediaFile = null;
window.mediaDuration = 0;
window.extractionWorker = null;
window.isProcessing = false;
window.outputBlobUrl = null;

// App-specific persistent settings (prefixed with audioextractor_)
const STORAGE_KEY = 'audioextractor_settings';
const DEFAULT_SETTINGS = {
    loop: false,
    sampleRate: 'auto',
    bitrate: 'vbr',
    fadeIn: 0,
    fadeOut: 0,
    mediaVolume: 1,
    mediaMuted: false,
    outVolume: 1,
    outMuted: false
};

const loadSettings = () => {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) { return { ...DEFAULT_SETTINGS }; }
        return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
    } catch {
        return { ...DEFAULT_SETTINGS };
    }
};

const saveSettings = (partial) => {
    window.appSettings = { ...window.appSettings, ...partial };
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(window.appSettings));
    } catch (err) {
        console.warn("Unable to save settings:", err);
    }
};

window.appSettings = loadSettings();

window.showNotification = (msg, type = 'error') => {
    const container = document.getElementById('toast-container');
    const toast = document.createElement('div');
    const isError = type === 'error';
    toast.className = `toast px-4 py-3 rounded-lg shadow-lg text-sm font-medium flex justify-between items-center ${isError ? 'bg-red-100 text-red-700 border border-red-200 dark:bg-red-900/50 dark:text-red-200 dark:border-red-800' : 'bg-green-100 text-green-700 border border-green-200 dark:bg-green-900/50 dark:text-green-200 dark:border-green-800'}`;
    toast.innerHTML = `<span>${msg}</span><button class="ml-4 opacity-70 hover:opacity-100 text-lg leading-none">&times;</button>`;
    toast.querySelector('button').onclick = () => toast.remove();
    container.appendChild(toast);
    setTimeout(() => { if(toast.parentElement) { toast.remove(); } }, 4000);
};

window.setUILocked = (locked) => {
    window.els.btnFile.disabled = locked;
    window.els.startTimeInput.disabled = locked;
    window.els.endTimeInput.disabled = locked;
    window.els.btnSetStart.disabled = locked;
    window.els.btnSetEnd.disabled = locked;
    window.els.btnJumpStart.disabled = locked;
    window.els.btnJumpEnd.disabled = locked;
    window.els.sampleRateSelect.disabled = locked;
    window.els.bitrateSelect.disabled = locked;
    window.els.fadeInInput.disabled = locked;
    window.els.fadeOutInput.disabled = locked;
    if (locked) { window.els.controlsCard.classList.add('opacity-80'); }
    else { window.els.controlsCard.classList.remove('opacity-80'); }    
};

window.setProgress = (percent, text = '') => {
    window.els.progressContainer.classList.remove('hidden');
    let clamped = Math.max(0, Math.min(100, percent));
    window.els.progressBar.style.width = clamped + '%';
    window.els.progressPercent.innerText = Math.round(clamped) + '%';
    if (text) { window.els.progressText.innerText = text; }
};

window.formatFileSize = (bytes) => {
    if (!bytes || bytes < 0) { return "0 B"; }
    if (bytes < 1024) { return `${bytes} B`; }
    const units = ['KB', 'MB', 'GB'];
    let val = bytes / 1024;
    let unitIdx = 0;
    while (val >= 1024 && unitIdx < units.length - 1) {
        val /= 1024;
        unitIdx++;
    }
    return `${val.toFixed(val >= 100 ? 0 : val >= 10 ? 1 : 2)} ${units[unitIdx]}`;
};

// Web Audio Graph for live audible Fade In / Fade Out during preview (works on desktop & mobile/iOS)
let previewAudioCtx = null;
let previewSource = null;
let previewGainNode = null;

const ensurePreviewAudioGraph = async () => {
    try {
        if (navigator.audioSession && navigator.audioSession.type !== 'playback') {
            try { navigator.audioSession.type = 'playback'; } catch {}
        }
        if (!previewAudioCtx) {
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (!AudioCtx) { return; }
            try {
                previewAudioCtx = new AudioCtx({ latencyHint: 'playback' });
            } catch {
                previewAudioCtx = new AudioCtx();
            }
            previewSource = previewAudioCtx.createMediaElementSource(window.els.mediaPlayer);
            previewGainNode = previewAudioCtx.createGain();
            previewSource.connect(previewGainNode);
            previewGainNode.connect(previewAudioCtx.destination);
        }
        if (previewAudioCtx.state === 'suspended') {
            await previewAudioCtx.resume();
        }
    } catch (err) {
        console.warn("Preview audio graph fallback:", err);
    }
};

const getFadeGainAtTime = (t) => {
    const start = window.parseTime(window.els.startTimeInput.value);
    const end = window.parseTime(window.els.endTimeInput.value);
    const fadeIn = Math.max(0, parseFloat(window.appSettings.fadeIn) || 0);
    const fadeOut = Math.max(0, parseFloat(window.appSettings.fadeOut) || 0);

    if (end <= start || t < start || t > end) { return 1; }

    const inGain = fadeIn > 0 ? Math.min(1, Math.max(0, (t - start) / fadeIn)) : 1;
    const outGain = fadeOut > 0 ? Math.min(1, Math.max(0, (end - t) / fadeOut)) : 1;
    return inGain * outGain;
};

const applyPreviewFade = (instant = false) => {
    if (!previewGainNode || !previewAudioCtx) { return; }
    const gain = getFadeGainAtTime(window.els.mediaPlayer.currentTime);
    const now = previewAudioCtx.currentTime;
    if (instant) {
        previewGainNode.gain.cancelScheduledValues(now);
        previewGainNode.gain.setValueAtTime(gain, now);
    } else {
        previewGainNode.gain.setTargetAtTime(gain, now, 0.012);
    }
};

// Waveform Visualizer & Drag state for mediaPlayer
let isDraggingSeek = false;
let isDraggingWaveform = false;
let isPinchingWaveform = false;
let waveformPeaks = null; // null = loading/none, [] = fallback baseline, Float32Array = high-res peaks
let waveformDecodeToken = 0;

// Zoom & Pan state
let zoomLevel = 1;
let viewStart = 0;
let wasPlayheadInView = true;
const activePointers = new Map();
let lastPinchDist = 0;
let lastPinchMidX = 0;

const getMaxZoom = () => {
    if (!window.mediaDuration) { return 1; }
    return Math.min(64, Math.max(1, window.mediaDuration / 0.5));
};

const getVisibleDuration = () => {
    if (!window.mediaDuration) { return 0; }
    return window.mediaDuration / zoomLevel;
};

const syncZoomUI = () => {
    const isZoomed = zoomLevel > 1.001;
    window.els.btnZoomReset.innerText = `${zoomLevel.toFixed(1)}x`;
    const hasVisualizer = !window.els.visualizerContainer.classList.contains('hidden');
    window.els.visualizerPanWrapper.classList.toggle('hidden', !hasVisualizer || !isZoomed);

    if (isZoomed && window.mediaDuration > 0) {
        const maxPan = Math.max(0, window.mediaDuration - getVisibleDuration());
        window.els.visualizerPan.max = maxPan;
        window.els.visualizerPan.value = viewStart;
    } else {
        window.els.visualizerPan.max = 0;
        window.els.visualizerPan.value = 0;
    }
};

const setZoom = (nextZoom, anchorRatio = 0.5) => {
    if (!window.mediaDuration) { return; }
    const clampedZoom = Math.min(getMaxZoom(), Math.max(1, nextZoom));
    const oldVisible = getVisibleDuration();
    const anchorTime = viewStart + anchorRatio * oldVisible;

    zoomLevel = clampedZoom;
    const newVisible = getVisibleDuration();
    const maxStart = Math.max(0, window.mediaDuration - newVisible);
    viewStart = Math.min(maxStart, Math.max(0, anchorTime - anchorRatio * newVisible));

    const cur = window.els.mediaPlayer.currentTime || 0;
    wasPlayheadInView = cur >= viewStart && cur <= viewStart + newVisible;
    syncZoomUI();
    drawWaveform();
};

const setPan = (nextStart) => {
    if (!window.mediaDuration) { return; }
    const visible = getVisibleDuration();
    const maxStart = Math.max(0, window.mediaDuration - visible);
    viewStart = Math.min(maxStart, Math.max(0, nextStart));
    const cur = window.els.mediaPlayer.currentTime || 0;
    wasPlayheadInView = cur >= viewStart && cur <= viewStart + visible;
    syncZoomUI();
    drawWaveform();
};

const resetZoom = () => {
    zoomLevel = 1;
    viewStart = 0;
    wasPlayheadInView = true;
    syncZoomUI();
    drawWaveform();
};

const getButtonAnchorRatio = () => {
    const visible = getVisibleDuration();
    const cur = window.els.mediaPlayer.currentTime || 0;
    if (visible > 0 && cur >= viewStart && cur <= viewStart + visible) {
        return (cur - viewStart) / visible;
    }
    return 0.5;
};

const drawWaveform = () => {
    const container = window.els.visualizerContainer;
    const canvas = window.els.audioVisualizer;
    if (!canvas || !container || container.classList.contains('hidden')) { return; }

    const rect = container.getBoundingClientRect();
    if (!rect.width || !rect.height) { return; }

    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.round(rect.width * dpr);
    const targetH = Math.round(rect.height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    ctx.save();
    ctx.scale(dpr, dpr);

    const w = rect.width;
    const h = rect.height;
    const isDark = document.documentElement.classList.contains('dark');
    const duration = window.mediaDuration || 0;
    const visible = duration > 0 ? getVisibleDuration() : 0;
    const vStart = viewStart;
    const vEnd = vStart + visible;

    const start = window.parseTime(window.els.startTimeInput.value);
    const end = window.parseTime(window.els.endTimeInput.value);
    const cur = window.els.mediaPlayer.currentTime || 0;

    const timeToX = (t) => visible > 0 ? ((t - vStart) / visible) * w : 0;

    const startX = timeToX(start);
    const endX = visible > 0 ? timeToX(end) : w;
    const curX = timeToX(cur);

    // Background
    ctx.fillStyle = isDark ? '#0f172a' : '#f8fafc';
    ctx.fillRect(0, 0, w, h);

    // Selected range highlight
    const selLeft = Math.max(0, startX);
    const selRight = Math.min(w, endX);
    if (selRight > selLeft) {
        ctx.fillStyle = isDark ? 'rgba(59, 130, 246, 0.14)' : 'rgba(37, 99, 235, 0.10)';
        ctx.fillRect(selLeft, 0, selRight - selLeft, h);
    }

    // Center baseline
    ctx.strokeStyle = isDark ? 'rgba(148, 163, 184, 0.25)' : 'rgba(100, 116, 139, 0.25)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();

    // Waveform bars mapped to visible zoom window
    if (waveformPeaks && waveformPeaks.length > 0 && duration > 0) {
        const totalPeaks = waveformPeaks.length;
        const barCount = Math.min(320, Math.max(60, Math.floor(w / 2.5)));
        const step = w / barCount;
        const barW = Math.max(1, step * 0.72);
        const maxBarH = h * 0.82;

        for (let i = 0; i < barCount; i++) {
            const x = i * step;
            const centerX = x + barW * 0.5;
            const t0 = vStart + (i / barCount) * visible;
            const t1 = vStart + ((i + 1) / barCount) * visible;
            const idx0 = Math.max(0, Math.min(totalPeaks - 1, Math.floor((t0 / duration) * totalPeaks)));
            const idx1 = Math.max(idx0 + 1, Math.min(totalPeaks, Math.ceil((t1 / duration) * totalPeaks)));

            let amp = 0;
            for (let j = idx0; j < idx1; j++) {
                if (waveformPeaks[j] > amp) { amp = waveformPeaks[j]; }
            }

            const barH = Math.max(2, amp * maxBarH);
            const y = (h - barH) / 2;

            const inSelection = centerX >= startX && centerX <= endX;
            if (inSelection) {
                ctx.fillStyle = centerX <= curX
                    ? (isDark ? '#60a5fa' : '#1d4ed8')
                    : (isDark ? '#3b82f6' : '#3b82f6');
            } else {
                ctx.fillStyle = isDark ? '#475569' : '#cbd5e1';
            }
            ctx.fillRect(x, y, barW, barH);
        }
    } else if (waveformPeaks === null) {
        ctx.fillStyle = isDark ? '#94a3b8' : '#64748b';
        ctx.font = '12px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('Loading waveform...', w / 2, h / 2 - 12);
    }

    // Fade In / Fade Out visual overlays inside selected range
    if (visible > 0 && end > start) {
        const fadeIn = Math.min(Math.max(0, parseFloat(window.appSettings.fadeIn) || 0), end - start);
        const fadeOut = Math.min(Math.max(0, parseFloat(window.appSettings.fadeOut) || 0), end - start);

        if (fadeIn > 0) {
            const fadeInEndX = timeToX(start + fadeIn);
            ctx.fillStyle = isDark ? 'rgba(251, 191, 36, 0.16)' : 'rgba(245, 158, 11, 0.18)';
            ctx.beginPath();
            ctx.moveTo(startX, 0);
            ctx.lineTo(fadeInEndX, 0);
            ctx.lineTo(startX, h);
            ctx.closePath();
            ctx.fill();

            ctx.strokeStyle = isDark ? 'rgba(251, 191, 36, 0.8)' : 'rgba(217, 119, 6, 0.8)';
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.moveTo(startX, h);
            ctx.lineTo(fadeInEndX, 0);
            ctx.stroke();
        }

        if (fadeOut > 0) {
            const fadeOutStartX = timeToX(end - fadeOut);
            ctx.fillStyle = isDark ? 'rgba(251, 191, 36, 0.16)' : 'rgba(245, 158, 11, 0.18)';
            ctx.beginPath();
            ctx.moveTo(fadeOutStartX, 0);
            ctx.lineTo(endX, 0);
            ctx.lineTo(endX, h);
            ctx.closePath();
            ctx.fill();

            ctx.strokeStyle = isDark ? 'rgba(251, 191, 36, 0.8)' : 'rgba(217, 119, 6, 0.8)';
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.moveTo(fadeOutStartX, 0);
            ctx.lineTo(endX, h);
            ctx.stroke();
        }
    }

    // Start & End boundary lines
    ctx.lineWidth = 2;
    if (startX >= -2 && startX <= w + 2) {
        ctx.strokeStyle = '#22c55e';
        ctx.beginPath();
        ctx.moveTo(startX, 0);
        ctx.lineTo(startX, h);
        ctx.stroke();
    }

    if (endX >= -2 && endX <= w + 2) {
        ctx.strokeStyle = '#f59e0b';
        ctx.beginPath();
        ctx.moveTo(endX, 0);
        ctx.lineTo(endX, h);
        ctx.stroke();
    }

    // Playhead line + handle
    if (curX >= -2 && curX <= w + 2) {
        ctx.strokeStyle = '#ef4444';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(curX, 0);
        ctx.lineTo(curX, h);
        ctx.stroke();

        ctx.fillStyle = '#ef4444';
        ctx.beginPath();
        ctx.moveTo(curX - 5, 0);
        ctx.lineTo(curX + 5, 0);
        ctx.lineTo(curX, 7);
        ctx.closePath();
        ctx.fill();
    }

    // Subtle viewport range timestamps when zoomed in
    if (zoomLevel > 1.001 && duration > 0) {
        ctx.font = '10px monospace';
        ctx.textBaseline = 'bottom';
        ctx.fillStyle = isDark ? 'rgba(203, 213, 225, 0.75)' : 'rgba(51, 65, 85, 0.75)';
        ctx.textAlign = 'left';
        ctx.fillText(window.formatTime(vStart), 6, h - 4);
        ctx.textAlign = 'right';
        ctx.fillText(window.formatTime(Math.min(duration, vEnd)), w - 6, h - 4);
    }

    ctx.restore();
};

const decodeWaveform = async (file) => {
    const token = ++waveformDecodeToken;
    waveformPeaks = null;
    drawWaveform();

    let decodeCtx = null;
    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) { throw new Error("Web Audio unavailable"); }
        const buffer = await file.arrayBuffer();
        if (token !== waveformDecodeToken) { return; }

        decodeCtx = new AudioCtx();
        const audioBuffer = await decodeCtx.decodeAudioData(buffer);
        if (token !== waveformDecodeToken) { return; }

        const bucketCount = 4800;
        const peaks = new Float32Array(bucketCount);
        const channels = [];
        for (let c = 0; c < Math.min(2, audioBuffer.numberOfChannels); c++) {
            channels.push(audioBuffer.getChannelData(c));
        }

        const totalSamples = audioBuffer.length;
        const samplesPerBucket = Math.max(1, Math.floor(totalSamples / bucketCount));
        const step = Math.max(1, Math.floor(samplesPerBucket / 32));
        let maxPeak = 0;

        for (let i = 0; i < bucketCount; i++) {
            const startIdx = i * samplesPerBucket;
            const endIdx = Math.min(totalSamples, startIdx + samplesPerBucket);
            let peak = 0;
            for (let s = startIdx; s < endIdx; s += step) {
                for (let c = 0; c < channels.length; c++) {
                    const v = Math.abs(channels[c][s]);
                    if (v > peak) { peak = v; }
                }
            }
            peaks[i] = peak;
            if (peak > maxPeak) { maxPeak = peak; }
        }

        if (maxPeak > 0) {
            for (let i = 0; i < bucketCount; i++) { peaks[i] /= maxPeak; }
        }

        waveformPeaks = peaks;
        drawWaveform();
    } catch (err) {
        if (token === waveformDecodeToken) {
            console.warn("Waveform decode fallback:", err);
            waveformPeaks = [];
            drawWaveform();
        }
    } finally {
        if (decodeCtx) { decodeCtx.close().catch(() => {}); }
    }
};

// Seek by clicking/dragging/touching on waveform visualizer (supports zoom & 2-finger pinch)
const seekFromVisualizerPointer = (clientX) => {
    const rect = window.els.audioVisualizer.getBoundingClientRect();
    if (!rect.width || !window.mediaDuration) { return; }
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    const newTime = Math.min(window.mediaDuration, Math.max(0, viewStart + ratio * getVisibleDuration()));
    window.els.mediaPlayer.currentTime = newTime;
    document.getElementById('media-seek').value = newTime;
    document.getElementById('media-time-cur').innerText = window.formatTime(newTime);
    wasPlayheadInView = true;
    applyPreviewFade(true);
    drawWaveform();
};

const getPinchMetrics = () => {
    const pts = Array.from(activePointers.values());
    const dx = pts[0].clientX - pts[1].clientX;
    const dy = pts[0].clientY - pts[1].clientY;
    return {
        dist: Math.hypot(dx, dy),
        midX: (pts[0].clientX + pts[1].clientX) * 0.5
    };
};

window.els.audioVisualizer.addEventListener('pointerdown', (e) => {
    if (!window.mediaDuration) { return; }
    e.preventDefault();
    activePointers.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY });
    window.els.audioVisualizer.setPointerCapture(e.pointerId);

    if (activePointers.size === 1 && !isPinchingWaveform) {
        isDraggingWaveform = true;
        seekFromVisualizerPointer(e.clientX);
        document.getElementById('media-seek').focus();
    } else if (activePointers.size === 2) {
        isDraggingWaveform = false;
        isPinchingWaveform = true;
        const { dist, midX } = getPinchMetrics();
        lastPinchDist = dist;
        lastPinchMidX = midX;
    }
});

window.els.audioVisualizer.addEventListener('pointermove', (e) => {
    if (!activePointers.has(e.pointerId)) { return; }
    activePointers.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY });

    if (isPinchingWaveform && activePointers.size >= 2) {
        const rect = window.els.audioVisualizer.getBoundingClientRect();
        if (!rect.width) { return; }
        const { dist, midX } = getPinchMetrics();

        if (lastPinchDist > 5 && dist > 5) {
            const factor = dist / lastPinchDist;
            const anchorRatio = Math.min(1, Math.max(0, (midX - rect.left) / rect.width));
            setZoom(zoomLevel * factor, anchorRatio);
        }

        const panDeltaPx = lastPinchMidX - midX;
        if (Math.abs(panDeltaPx) > 0.1) {
            setPan(viewStart + (panDeltaPx / rect.width) * getVisibleDuration());
        }

        lastPinchDist = dist;
        lastPinchMidX = midX;
    } else if (isDraggingWaveform && activePointers.size === 1) {
        seekFromVisualizerPointer(e.clientX);
    }
});

const stopWaveformDrag = (e) => {
    activePointers.delete(e.pointerId);
    if (window.els.audioVisualizer.hasPointerCapture(e.pointerId)) {
        window.els.audioVisualizer.releasePointerCapture(e.pointerId);
    }
    if (activePointers.size < 2) {
        lastPinchDist = 0;
    }
    if (activePointers.size === 0) {
        isDraggingWaveform = false;
        isPinchingWaveform = false;
    }
};
window.els.audioVisualizer.addEventListener('pointerup', stopWaveformDrag);
window.els.audioVisualizer.addEventListener('pointercancel', stopWaveformDrag);

// Desktop wheel zoom & horizontal pan on visualizer
window.els.visualizerContainer.addEventListener('wheel', (e) => {
    if (!window.mediaDuration) { return; }
    e.preventDefault();
    const rect = window.els.audioVisualizer.getBoundingClientRect();
    if (!rect.width) { return; }

    if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        const panShift = (delta / rect.width) * getVisibleDuration() * 0.5;
        setPan(viewStart + panShift);
    } else {
        const factor = e.deltaY < 0 ? 1.25 : 0.8;
        const anchorRatio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
        setZoom(zoomLevel * factor, anchorRatio);
    }
}, { passive: false });

// Zoom overlay buttons & Pan slider
[window.els.btnZoomIn, window.els.btnZoomOut, window.els.btnZoomReset].forEach((btn) => {
    btn.addEventListener('pointerdown', (e) => e.stopPropagation());
});

window.els.btnZoomIn.addEventListener('click', (e) => {
    e.stopPropagation();
    setZoom(zoomLevel * 1.5, getButtonAnchorRatio());
});

window.els.btnZoomOut.addEventListener('click', (e) => {
    e.stopPropagation();
    setZoom(zoomLevel / 1.5, getButtonAnchorRatio());
});

window.els.btnZoomReset.addEventListener('click', (e) => {
    e.stopPropagation();
    resetZoom();
});

window.els.visualizerPan.addEventListener('input', () => {
    setPan(parseFloat(window.els.visualizerPan.value) || 0);
});

if (window.ResizeObserver) {
    new ResizeObserver(() => drawWaveform()).observe(window.els.visualizerContainer);
}

// Reusable helper to bind custom UI controls to any video/audio element
window.bindCustomPlayer = (media, btnPlay, iconPlay, iconPause, seek, timeCur, timeTot, isPreview = false) => {
    if (!media || !btnPlay || !seek) { return; }
    let isDragging = false;

    const checkLoop = () => {
        if (!isPreview || !window.appSettings.loop) { return false; }
        if (media.paused || media.seeking || isDragging || isDraggingSeek || isDraggingWaveform) { return false; }
        const start = window.parseTime(window.els.startTimeInput.value);
        const end = window.parseTime(window.els.endTimeInput.value);
        if (end > start && (media.currentTime >= end || media.ended)) {
            media.currentTime = start;
            applyPreviewFade(true);
            return true;
        }
        return false;
    };

    const togglePlay = async () => {
        try {
            if (isPreview) { await ensurePreviewAudioGraph(); }
            if (media.paused || media.ended) {
                if (isPreview && window.appSettings.loop) {
                    const start = window.parseTime(window.els.startTimeInput.value);
                    const end = window.parseTime(window.els.endTimeInput.value);
                    if (end > start && (media.ended || media.currentTime >= end - 0.02)) {
                        media.currentTime = start;
                    }
                } else if (media.ended) {
                    media.currentTime = 0;
                }
                if (isPreview) { applyPreviewFade(true); }
                await media.play();
            } else {
                media.pause();
            }
        } catch (err) {
            console.error("Playback error:", err);
        }
    };

    btnPlay.addEventListener('click', () => { togglePlay(); });
    media.addEventListener('click', () => { btnPlay.click(); seek.focus(); }); // Clicking the video toggles play/pause and focuses the seek bar
    media.style.cursor = 'pointer'; // Shows a hand cursor when hovering the video

    let animId = null;

    const syncTime = () => {
        if (!isDragging && !(isPreview && isDraggingWaveform)) {
            checkLoop();
            if (isPreview) {
                if (zoomLevel > 1.001 && window.mediaDuration > 0) {
                    const visible = getVisibleDuration();
                    const cur = media.currentTime;
                    if (wasPlayheadInView && (cur < viewStart || cur > viewStart + visible)) {
                        setPan(cur - visible * 0.15);
                    }
                    wasPlayheadInView = cur >= viewStart && cur <= viewStart + visible;
                }
                applyPreviewFade();
                drawWaveform();
            }
            timeCur.innerText = window.formatTime(seek.value = media.currentTime);
        }
        if (!media.paused && !media.ended) { animId = requestAnimationFrame(syncTime); }
    };

    media.addEventListener('play', () => {
        if (isPreview) { ensurePreviewAudioGraph(); }
        iconPlay.classList.add('hidden');
        iconPause.classList.remove('hidden');
        animId = requestAnimationFrame(syncTime);
    });

    media.addEventListener('pause', () => {
        iconPlay.classList.remove('hidden');
        iconPause.classList.add('hidden');
        cancelAnimationFrame(animId);
        if (isPreview) { drawWaveform(); }
    });

    media.addEventListener('ended', () => {
        if (isPreview && window.appSettings.loop) {
            const start = window.parseTime(window.els.startTimeInput.value);
            const end = window.parseTime(window.els.endTimeInput.value);
            if (end > start) {
                media.currentTime = start;
                applyPreviewFade(true);
                media.play().catch(() => {});
                return;
            }
        }
        iconPlay.classList.remove('hidden');
        iconPause.classList.add('hidden');
        cancelAnimationFrame(animId);
        if (isPreview) { drawWaveform(); }
    });

    // Still sync once on manual seek, pause, or background tab updates
    media.addEventListener('timeupdate', () => {
        if (isPreview) {
            checkLoop();
            applyPreviewFade();
        }
        if (media.paused && !isDragging && !(isPreview && isDraggingWaveform)) {
            seek.value = media.currentTime;
            timeCur.innerText = window.formatTime(media.currentTime);
            if (isPreview) { drawWaveform(); }
        }
    });

    media.addEventListener('loadedmetadata', () => {
        seek.max = media.duration || 0;
        timeTot.innerText = window.formatTime(media.duration || 0);
    });

    seek.addEventListener('keydown', (e) => {
        if (e.code === 'Space' || e.key === ' ') {
            e.preventDefault();
            togglePlay();
        }
    });

    seek.addEventListener('input', () => {
        isDragging = true;
        if (isPreview) { isDraggingSeek = true; }
        timeCur.innerText = window.formatTime(seek.value);
        if (isPreview) {
            const val = parseFloat(seek.value);
            media.currentTime = val;
            applyPreviewFade(true);
            drawWaveform();
        }
    });

    seek.addEventListener('change', () => {
        const val = parseFloat(seek.value);
        media.currentTime = val;
        isDragging = false;
        if (isPreview) {
            isDraggingSeek = false;
            applyPreviewFade(true);
            drawWaveform();
        }
    });
}

// Formats seconds into HH:MM:SS.ms
window.formatTime = (seconds) => {
    if (isNaN(seconds) || seconds < 0) { return "00:00:00.000"; }
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    const ms = Math.floor((seconds % 1) * 1000);
    return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}.${ms.toString().padStart(3, '0')}`;
};

// Parses HH:MM:SS.ms, MM:SS, or raw seconds back into a float
window.parseTime = (timeStr) => {
    const parts = timeStr.toString().trim().split(':');
    let seconds = 0;
    if (parts.length === 3) { seconds = parseInt(parts[0]) * 3600 + parseInt(parts[1]) * 60 + parseFloat(parts[2]); }
    else if (parts.length === 2) { seconds = parseInt(parts[0]) * 60 + parseFloat(parts[1]); }
    else { seconds = parseFloat(parts[0]); }
    return isNaN(seconds) ? 0 : seconds;
};

// Prevent typing anything other than numbers, colons, and dots
const restrictTimeTyping = (e) => {
    if (['Backspace', 'Tab', 'ArrowLeft', 'ArrowRight', 'Delete', 'Enter'].includes(e.key) || e.ctrlKey || e.metaKey) return;
    if (!/^[0-9:\.]$/.test(e.key)) { e.preventDefault(); }
};

const cleanTimeInput = (e) => {
    e.target.value = e.target.value.replace(/[^0-9:\.]/g, '');
};

window.els.startTimeInput.addEventListener('keydown', restrictTimeTyping);
window.els.endTimeInput.addEventListener('keydown', restrictTimeTyping);
window.els.startTimeInput.addEventListener('input', cleanTimeInput);
window.els.endTimeInput.addEventListener('input', cleanTimeInput);

// Bind Media Preview Player
window.bindCustomPlayer(
    window.els.mediaPlayer,
    document.getElementById('btn-media-play'),
    document.getElementById('icon-media-play'),
    document.getElementById('icon-media-pause'),
    document.getElementById('media-seek'),
    document.getElementById('media-time-cur'),
    document.getElementById('media-time-tot'),
    true
);

// Bind Output Extracted Audio Player
window.bindCustomPlayer(
    window.els.outputPlayer,
    document.getElementById('btn-out-play'),
    document.getElementById('icon-out-play'),
    document.getElementById('icon-out-pause'),
    document.getElementById('out-seek'),
    document.getElementById('out-time-cur'),
    document.getElementById('out-time-tot'),
    false
);

// Audio volume & mute setup (persisted with audioextractor_ prefix)
window.setupVolume = (media, sliderId, btnId, iconVolId, iconMutedId, volKey, muteKey) => {
    const slider = document.getElementById(sliderId);
    const btn = document.getElementById(btnId);
    const iconVol = document.getElementById(iconVolId);
    const iconMuted = document.getElementById(iconMutedId);

    if (!slider || !btn || !media) { return; }
    let savedVol = Math.min(1, Math.max(0, parseFloat(window.appSettings[volKey]) ?? 1));
    media.volume = savedVol;
    media.muted = Boolean(window.appSettings[muteKey]);

    const updateIcons = () => {
        if (media.muted || media.volume === 0) {
            iconVol.classList.add('hidden');
            iconMuted.classList.remove('hidden');
            slider.value = 0;
        } else {
            iconVol.classList.remove('hidden');
            iconMuted.classList.add('hidden');
            slider.value = media.volume;
        }
    };

    slider.addEventListener('input', () => {
        const val = parseFloat(slider.value);
        media.volume = val;
        if (val === 0) {
            media.muted = true;
        } else {
            media.muted = false;
            savedVol = val;
        }
        saveSettings({ [volKey]: savedVol, [muteKey]: media.muted });
        updateIcons();
    });

    btn.addEventListener('click', () => {
        if (media.muted || media.volume === 0) {
            media.muted = false;
            media.volume = savedVol > 0 ? savedVol : 1;
        } else {
            savedVol = media.volume > 0 ? media.volume : 1;
            media.muted = true;
        }
        saveSettings({ [volKey]: savedVol, [muteKey]: media.muted });
        updateIcons();
    });

    updateIcons();
}

window.setupVolume(window.els.mediaPlayer, 'media-vol', 'btn-media-mute', 'icon-media-vol', 'icon-media-muted', 'mediaVolume', 'mediaMuted');
window.setupVolume(window.els.outputPlayer, 'out-vol', 'btn-out-mute', 'icon-out-vol', 'icon-out-muted', 'outVolume', 'outMuted');

// Loop Toggle Setup & Restoration
const applyLoopUI = (isLoop) => {
    const btn = window.els.btnMediaLoop;
    btn.setAttribute('aria-pressed', String(isLoop));
    btn.classList.toggle('bg-blue-100', isLoop);
    btn.classList.toggle('text-blue-600', isLoop);
    btn.classList.toggle('dark:bg-blue-900/50', isLoop);
    btn.classList.toggle('dark:text-blue-400', isLoop);
    btn.classList.toggle('text-gray-500', !isLoop);
    btn.classList.toggle('dark:text-gray-400', !isLoop);
};

applyLoopUI(Boolean(window.appSettings.loop));
window.els.btnMediaLoop.addEventListener('click', () => {
    const nextLoop = !window.appSettings.loop;
    saveSettings({ loop: nextLoop });
    applyLoopUI(nextLoop);
});

// Export & Fade Options Setup & Restoration
window.els.sampleRateSelect.value = window.appSettings.sampleRate || 'auto';
if (!window.els.sampleRateSelect.value) { window.els.sampleRateSelect.value = 'auto'; }

window.els.bitrateSelect.value = window.appSettings.bitrate || 'vbr';
if (!window.els.bitrateSelect.value) { window.els.bitrateSelect.value = 'vbr'; }

window.els.fadeInInput.value = Math.max(0, parseFloat(window.appSettings.fadeIn) || 0);
window.els.fadeOutInput.value = Math.max(0, parseFloat(window.appSettings.fadeOut) || 0);

window.els.sampleRateSelect.addEventListener('change', (e) => {
    saveSettings({ sampleRate: e.target.value });
});

window.els.bitrateSelect.addEventListener('change', (e) => {
    saveSettings({ bitrate: e.target.value });
});

const handleFadeChange = (key, inputEl, sanitize = false) => {
    let val = parseFloat(inputEl.value);
    if (isNaN(val) || val < 0) { val = 0; }
    if (sanitize) { inputEl.value = val; }
    saveSettings({ [key]: val });
    applyPreviewFade(true);
    drawWaveform();
};

window.els.fadeInInput.addEventListener('input', () => handleFadeChange('fadeIn', window.els.fadeInInput, false));
window.els.fadeInInput.addEventListener('change', () => handleFadeChange('fadeIn', window.els.fadeInInput, true));
window.els.fadeOutInput.addEventListener('input', () => handleFadeChange('fadeOut', window.els.fadeOutInput, false));
window.els.fadeOutInput.addEventListener('change', () => handleFadeChange('fadeOut', window.els.fadeOutInput, true));

// Shared Theme Toggle (keeps localStorage.theme shared across site apps)
window.applyTheme = (isDark) => {
    document.documentElement.classList.toggle('dark', isDark);
    window.els.lightIcon.classList.toggle('hidden', isDark);
    window.els.darkIcon.classList.toggle('hidden', !isDark);
    localStorage.theme = isDark ? 'dark' : 'light';
    drawWaveform();
}
window.applyTheme(localStorage.theme === 'dark');
window.els.themeToggle.addEventListener('click', () => window.applyTheme(localStorage.theme !== 'dark'));

// File Input Handling
const loadMediaFile = (file) => {
    if (!file) { return; }

    if (window.isProcessing) {
        return window.showNotification("Cannot load a new file while processing.", "error");
    }

    const isValidType = file.type.startsWith('audio/') || file.type.startsWith('video/') || 
                        /\.(mp3|wav|ogg|aac|flac|m4a|mp4|mkv|webm|mov|avi|wmv)$/i.test(file.name);

    if (!isValidType) {
        return window.showNotification("Please select a valid audio or video file.", "error");
    }

    window.currentMediaFile = file;
    waveformPeaks = null;
    waveformDecodeToken++;
    resetZoom();

    if (window.els.mediaPlayer.src && window.els.mediaPlayer.src.startsWith('blob:')) {
        URL.revokeObjectURL(window.els.mediaPlayer.src);
    }

    const objectUrl = URL.createObjectURL(file);
    window.els.mediaPlayer.src = objectUrl;

    document.getElementById('media-wrapper').classList.remove('hidden');
    window.els.btnExtract.disabled = false;
};

// Click to Upload
window.els.btnFile.addEventListener('click', () => {
    window.els.fileInput.click();
});

window.els.fileInput.addEventListener('change', (e) => {
    const file = e.target.files[0];
    loadMediaFile(file);
    e.target.value = '';
});

// Drag & Drop Handling
const dropZone = window.els.btnFile;

['dragenter', 'dragover', 'dragleave', 'drop'].forEach((eventName) => {
    window.addEventListener(eventName, (e) => e.preventDefault(), false);
});

const highlightClasses = ['border-blue-500', 'bg-blue-50', 'dark:bg-blue-900/30'];
const addHighlight = () => dropZone.classList.add(...highlightClasses);
const removeHighlight = () => dropZone.classList.remove(...highlightClasses);

dropZone.addEventListener('dragenter', (e) => {
    e.preventDefault();
    if (!window.isProcessing) { addHighlight(); }
});

dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = window.isProcessing ? 'none' : 'copy';
});

dropZone.addEventListener('dragleave', (e) => {
    e.preventDefault();
    if (!dropZone.contains(e.relatedTarget)) { removeHighlight(); }
});

dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    removeHighlight();

    if (window.isProcessing) { return; }
    const files = e.dataTransfer.files;
    if (files && files.length > 0) { loadMediaFile(files[0]); }
});

window.els.mediaPlayer.addEventListener('loadedmetadata', () => {
    window.mediaDuration = window.els.mediaPlayer.duration;
    window.els.startTimeInput.value = window.formatTime(0);
    window.els.endTimeInput.value = window.formatTime(window.mediaDuration);
    applyPreviewFade(true);

    // If there is no video stream, hide <video> and show the interactive audio waveform visualizer
    const hasVideoTrack = window.els.mediaPlayer.videoWidth > 0 && window.els.mediaPlayer.videoHeight > 0;
    window.els.mediaPlayer.classList.toggle('hidden', !hasVideoTrack);
    window.els.visualizerContainer.classList.toggle('hidden', hasVideoTrack);
    resetZoom();

    if (!hasVideoTrack && window.currentMediaFile) {
        decodeWaveform(window.currentMediaFile);
    }
});

// Timestamp Validation & UI Logic
window.validateTimestamps = (changed = 'start') => {
    let start = window.parseTime(window.els.startTimeInput.value);
    let end = window.parseTime(window.els.endTimeInput.value);

    if (start < 0) { start = 0; }
    if (end > window.mediaDuration) { end = window.mediaDuration; }

    if (start >= end) {
        if (changed === 'start') {
            end = Math.min(window.mediaDuration, start + 1);
            if (start >= end) { start = Math.max(0, end - 0.1); }
        } else {
            start = Math.max(0, end - 0.1);
        }
    }

    window.els.startTimeInput.value = window.formatTime(start);
    window.els.endTimeInput.value = window.formatTime(end);
    applyPreviewFade(true);
    drawWaveform();
};

window.els.startTimeInput.addEventListener('change', () => {
    window.validateTimestamps('start');
});

window.els.endTimeInput.addEventListener('change', () => {
    window.validateTimestamps('end');
});

window.els.btnSetStart.addEventListener('click', () => {
    window.els.startTimeInput.value = window.formatTime(window.els.mediaPlayer.currentTime);
    window.validateTimestamps('start');
});

window.els.btnSetEnd.addEventListener('click', () => {
    window.els.endTimeInput.value = window.formatTime(window.els.mediaPlayer.currentTime);
    window.validateTimestamps('end');
});

window.els.btnJumpStart.addEventListener('click', () => {
    const t = window.parseTime(window.els.startTimeInput.value);
    window.els.mediaPlayer.currentTime = t;
    document.getElementById('media-seek').value = t;
    document.getElementById('media-time-cur').innerText = window.formatTime(t);
    applyPreviewFade(true);
    drawWaveform();
});

window.els.btnJumpEnd.addEventListener('click', () => {
    const t = window.parseTime(window.els.endTimeInput.value);
    window.els.mediaPlayer.currentTime = t;
    document.getElementById('media-seek').value = t;
    document.getElementById('media-time-cur').innerText = window.formatTime(t);
    applyPreviewFade(true);
    drawWaveform();
});

// Extraction Process
window.els.btnExtract.addEventListener('click', () => {
    if (window.isProcessing) {
        window.stopExtraction();
        window.isProcessing = false;
        window.setUILocked(false);
        window.els.btnExtract.innerText = "Extract Audio";
        window.els.btnExtract.classList.remove('bg-red-600', 'hover:bg-red-700');
        window.els.btnExtract.classList.add('bg-blue-600', 'hover:bg-blue-700');
        setTimeout(() => window.els.progressContainer.classList.add('hidden'), 250);
    } else {
        window.isProcessing = true;
        window.setUILocked(true);
        window.els.outputContainer.classList.add('hidden');
        window.els.btnExtract.innerText = "Stop / Cancel";
        window.els.btnExtract.classList.remove('bg-blue-600', 'hover:bg-blue-700');
        window.els.btnExtract.classList.add('bg-red-600', 'hover:bg-red-700');
        window.startExtraction();
    }
});

window.startExtraction = () => {
    const file = window.currentMediaFile;
    if (!file) { return; }

    if (window.extractionWorker) { window.extractionWorker.terminate(); }
    window.extractionWorker = new Worker('js/extraction.worker.js', { type: 'module' });

    window.extractionWorker.onmessage = (e) => {
        const { type, buffer, msg, progress } = e.data;

        if (type === 'bar') {
            window.setProgress(progress, msg);
        } else if (type === 'error') {
            window.showNotification(msg, "error");
            window.els.btnExtract.click(); 
        } else if (type === 'done') {
            if (window.outputBlobUrl) { URL.revokeObjectURL(window.outputBlobUrl); }

            const blob = new Blob([buffer], { type: 'audio/mp3' });
            window.outputBlobUrl = URL.createObjectURL(blob);

            window.els.outputPlayer.src = window.outputBlobUrl;
            window.els.btnDownload.innerText = `💾 Download MP3 (${window.formatFileSize(blob.size)})`;
            window.els.outputContainer.classList.remove('hidden');
            window.showNotification("Audio Extracted Successfully!", "success");
            window.els.btnExtract.click();
        }
    };

    window.extractionWorker.postMessage({
        mediaData: file,
        startTime: window.parseTime(window.els.startTimeInput.value),
        endTime: window.parseTime(window.els.endTimeInput.value),
        options: {
            sampleRate: window.els.sampleRateSelect.value,
            bitrate: window.els.bitrateSelect.value,
            fadeIn: Math.max(0, parseFloat(window.els.fadeInInput.value) || 0),
            fadeOut: Math.max(0, parseFloat(window.els.fadeOutInput.value) || 0)
        }
    });
}

window.stopExtraction = () => {
    if (!window.extractionWorker) { return; }
    window.extractionWorker.terminate(); 
    window.extractionWorker = null;
    console.log("Worker terminated.");
}

// Download Button
window.els.btnDownload.addEventListener('click', () => {
    if (!window.outputBlobUrl) { return; }

    let originalName = window.currentMediaFile?.name || `extracted_audio_${Date.now()}`;
    let dotIndex = originalName.lastIndexOf('.');
    let baseName = dotIndex !== -1 ? originalName.substring(0, dotIndex) : originalName;
    let finalFileName = `${baseName}.mp3`;

    const a = document.createElement('a');
    a.href = window.outputBlobUrl;
    a.download = finalFileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
});