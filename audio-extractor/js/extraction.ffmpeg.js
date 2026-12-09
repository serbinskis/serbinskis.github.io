import { FFmpeg } from 'https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.10/dist/esm/index.js';
import { toBlobURL } from 'https://cdn.jsdelivr.net/npm/@ffmpeg/util@0.12.1/dist/esm/index.js';
import { EventEmitter } from './extraction.emitter.js';

export class FfmpegAdapter extends EventEmitter {
    static FFMPEG_BASE = 'https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.10/dist/esm';
    static CORE_BASE = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/esm';
    ffmpeg = new FFmpeg();

    /** @type {File} */
    mediaData = null;

    constructor(mediaData) {
        super();
        this.mediaData = mediaData;
    }

    async initFfmpeg() {
        if (!this.mediaData.name) { this.mediaData = new File([this.mediaData], "input_media.webm"); }

        if (!this.ffmpeg.loaded) {
            try {
                await this.ffmpeg.load({
                    coreURL: await toBlobURL(`${FfmpegAdapter.CORE_BASE}/ffmpeg-core.js`, 'text/javascript'),
                    wasmURL: await toBlobURL(`${FfmpegAdapter.CORE_BASE}/ffmpeg-core.wasm`, 'application/wasm'),
                    classWorkerURL: await FfmpegAdapter.getFFmpegWorkerBlob()
                });
            } catch (err) {
                console.error(err);
            }
        }
    }

    /**
     * Extracts audio from the media file.
     * @param {number} start - Start time in seconds.
     * @param {number} end - End time in seconds.
     * @param {Object} options - Export options ({ sampleRate, bitrate, fadeIn, fadeOut }).
     * @param {Function} progressCallback - Callback for extraction progress (0-100).
     * @returns {Promise<Uint8Array>} Extracted audio as MP3 bytes.
     */
    async extractAudio(start, end, options = {}, progressCallback = async () => {}) {
        if (!this.ffmpeg.loaded) { await this.initFfmpeg(); }
        await this.ffmpeg.createDir('/mnt');
        await this.ffmpeg.mount('WORKERFS', { files: [this.mediaData] }, '/mnt');

        const inputPath = `/mnt/${this.mediaData.name}`;
        const outName = `output.mp3`;
        const duration = Math.max(0.01, end - start);

        const onProgress = ({ progress, time }) => {
            const currentSecs = time / 1000000;
            let percent = (currentSecs / duration) * 100;
            if (percent < 0 || isNaN(percent)) { percent = progress * 100; }
            progressCallback(Math.min(Math.max(percent, 0), 100));
        };

        // Listen to FFmpeg's internal chunk processing progress
        this.ffmpeg.on('progress', onProgress);

        const args = [
            '-ss', start.toString(),
            '-t', duration.toString(),
            '-i', inputPath,
            '-vn',              // Drop video stream
            '-acodec', 'libmp3lame'
        ];

        // Optional sample rate (Hz)
        if (options.sampleRate && options.sampleRate !== 'auto') {
            args.push('-ar', String(options.sampleRate));
        }

        // Bitrate (kbps) or high quality VBR
        if (options.bitrate && options.bitrate !== 'vbr') {
            args.push('-b:a', `${options.bitrate}k`);
        } else {
            args.push('-q:a', '1');
        }

        // Optional Fade In / Fade Out audio filters
        const fadeIn = Math.min(Math.max(0, parseFloat(options.fadeIn) || 0), duration);
        const fadeOut = Math.min(Math.max(0, parseFloat(options.fadeOut) || 0), duration);
        const filters = [];

        if (fadeIn > 0) {
            filters.push(`afade=t=in:st=0:d=${fadeIn}`);
        }
        if (fadeOut > 0) {
            const fadeOutStart = Math.max(0, duration - fadeOut);
            filters.push(`afade=t=out:st=${fadeOutStart}:d=${fadeOut}`);
        }
        if (filters.length > 0) {
            args.push('-af', filters.join(','));
        }

        args.push(outName);

        await this.ffmpeg.exec(args);

        const rawData = await this.ffmpeg.readFile(outName);
        await this.ffmpeg.deleteFile(outName);
        await this.ffmpeg.unmount('/mnt');

        // Remove listener to prevent memory leaks in multiple runs
        this.ffmpeg.off('progress', onProgress);

        return rawData;
    }

    static async getFFmpegWorkerBlob() {
        const res = await fetch(`${FfmpegAdapter.FFMPEG_BASE}/worker.js`);
        let code = await res.text();
        code = code.replace(/from\s+["']\.\/(.*?)["']/g, `from "${FfmpegAdapter.FFMPEG_BASE}/$1"`);
        return URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    }
}