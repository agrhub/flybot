const { spawn } = require('child_process');
const ezvizService = require('./ezvizService');
const { jpegSize } = require('./imageQuality');

/**
 * A full-resolution photo of an EZVIZ camera, taken from its live stream instead of the cloud
 * capture API.
 *
 * Why: /api/lapp/device/capture answers with the camera's small picture (768 x 432 on the EB8 lure
 * traps since 5 Oct 2026, whatever `quality` is asked; 2-4 are refused), and the HLS stream is
 * transcoded to 512 x 288 H.264 unless H.265 is accepted. With supportH265=1 the HLS stream is the
 * camera's own main stream (2304 x 1296 on the EB8), the size the EZVIZ app's own snapshot has.
 * At 768 x 432 a fruit fly is a speck of 8-15 px and the detectors miss it.
 *
 * One frame is read from the HLS address with ffmpeg (H.265 decode) and written as a JPEG.
 * Settings (config/env.js):
 *   EZVIZ_CAPTURE_SOURCE  capture (default: the cloud capture API, as before) | stream (this,
 *                         the capture API when the stream gives no frame)
 *   FFMPEG_PATH           ffmpeg binary (default "ffmpeg")
 *   EZVIZ_STREAM_TIMEOUT_MS  how long one frame may take (default 25000)
 */

/** ffmpeg arguments that read one frame of `url` and write it as a JPEG to stdout. */
function ffmpegArgs(url, timeoutMs) {
    return [
        '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-rw_timeout', String(Math.max(1, Math.round(timeoutMs * 1000))),
        '-i', url,
        '-frames:v', '1', '-q:v', '2', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1'
    ];
}

/** Run ffmpeg on `url`; resolves with the JPEG buffer. `spawnFn` is replaceable for tests. */
function readOneFrame(url, { ffmpegPath = 'ffmpeg', timeoutMs = 25000, spawnFn = spawn } = {}) {
    return new Promise((resolve, reject) => {
        let child;
        try {
            child = spawnFn(ffmpegPath, ffmpegArgs(url, timeoutMs), { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        } catch (err) {
            reject(err);
            return;
        }
        const out = [];
        let err = '';
        let done = false;
        const finish = (fn, value) => { if (!done) { done = true; clearTimeout(timer); fn(value); } };
        const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch { /* already gone */ }
            finish(reject, new Error(`ffmpeg: no frame in ${timeoutMs} ms`));
        }, timeoutMs + 2000);
        child.stdout.on('data', chunk => out.push(chunk));
        child.stderr.on('data', chunk => { if (err.length < 2000) err += chunk.toString(); });
        child.on('error', e => finish(reject, e));
        child.on('close', code => {
            const buffer = Buffer.concat(out);
            if (code === 0 && jpegSize(buffer)) finish(resolve, buffer);
            else finish(reject, new Error(`ffmpeg exited ${code}: ${err.trim().split('\n').pop() || 'no image'}`.slice(0, 300)));
        });
    });
}

/**
 * One JPEG frame of the camera's main stream: { buffer, width, height, source: 'stream' }.
 * Throws when the live address or the frame cannot be had (the caller falls back).
 */
async function grabFrame(deviceSerial, { code = '', ffmpegPath, timeoutMs, spawnFn, liveAddress = ezvizService.getLiveAddress } = {}) {
    const { responseData } = await liveAddress({ deviceSerial, code, protocol: 2, quality: 1, supportH265: 1 });
    const url = responseData?.data?.url;
    if (String(responseData?.code) !== '200' || !url) {
        throw new Error(`EZVIZ live address: ${responseData?.code} ${responseData?.msg || ''}`.trim());
    }
    const buffer = await readOneFrame(url, { ffmpegPath, timeoutMs, spawnFn });
    return { buffer, ...jpegSize(buffer), source: 'stream' };
}

module.exports = { grabFrame, readOneFrame, ffmpegArgs };
