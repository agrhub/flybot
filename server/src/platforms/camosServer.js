const { Camera, Snapshot } = require('../models');
const { CAPTURE_INTERVALS } = require('../services/captureSchedule');
const client = require('../services/camosServerClient');

/**
 * CameraPlatform "camosServer": cameras managed by a CamOS server (Ant Media Server) that FlyBot reaches through the
 * CamOS Open API as one of its tenants (services/camosServerClient.js; camos-ai-camera protocol/open-api.md). Not the
 * "camos" platform, where FlyBot itself talks to the cameras over AWS IoT Core.
 *
 *  - FlyBot -> CamOS: REST calls (photo now, live view, SD records, settings). The camera's `deviceSerial` is its serial.
 *  - CamOS -> FlyBot: webhooks (routes/camosServerRoutes.js): photos, online/offline, firmware results.
 *  - Photos: FlyBot polls like EZVIZ (cron/captureJob.js, Camera.captureIntervalMinutes) and also stores the photos that a
 *    `capture` or `app_detection` webhook carries. The camera's own schedule is left as the CamOS admin set it.
 *  - Live view: `liveSession` hands the browser a per-stream play token (WebRTC and HLS). CamOS does not tie it to a
 *    workspace: the route checks that the viewer may watch this camera before this is called.
 */
const PLATFORM = 'camosServer';
// A camera that said nothing for this long is shown offline, the same as the camos platform
const OFFLINE_AFTER_MS = 2 * 60 * 60 * 1000;

// Captures FlyBot asked for: CamOS may send the photo's webhook before the answer of POST /capture, so before the photo is
// stored (services/camosServerService.js asks isOwnCapture). In memory: the Snapshot lookup there covers the other cases
const ownCaptures = new Map();
const OWN_CAPTURE_GRACE_MS = 2 * 60 * 1000;
const ownCaptureStarted = (serial, now = Date.now()) => ownCaptures.set(serial, { from: now, until: null });
const ownCaptureEnded = (serial, now = Date.now()) => {
    const entry = ownCaptures.get(serial);
    if (entry) entry.until = now + OWN_CAPTURE_GRACE_MS;
};
/** Was an event at `ts` (ms) the photo of a capture FlyBot asked for, in flight or just done? */
function isOwnCapture(serial, ts, now = Date.now()) {
    const entry = ownCaptures.get(serial);
    if (!entry) return false;
    if (entry.until !== null && entry.until < now) {
        ownCaptures.delete(serial);
        return false;
    }
    return ts >= entry.from - 5000 && (entry.until === null || ts <= entry.until);
}

function listCameras(filter = {}) {
    return Camera.find({ ...filter, platform: PLATFORM });
}

/**
 * Take a photo now. Returns { buffer, picUrl } like EZVIZ, or null when the camera is offline or gave no image
 * (CamOS answers DEVICE_OFFLINE / DEVICE_BUSY / DEVICE_ERROR: those are not errors of FlyBot).
 */
async function snapshot(deviceSerial) {
    let shot;
    ownCaptureStarted(deviceSerial);
    try {
        shot = await client.capture(deviceSerial);
    } catch (err) {
        ownCaptureEnded(deviceSerial);
        // Offline, busy or failing is the camera's state; FORBIDDEN or NOT_FOUND is a camera CamOS no longer gives us (handed
        // to another tenant, reset): a log line each tick, not an error
        if (['FORBIDDEN', 'NOT_FOUND'].includes(err.code)) {
            console.log(`Device ${deviceSerial} is not ours at the CamOS server any more: ${err.code}`);
            await Camera.updateOne({ deviceSerial, platform: PLATFORM, 'device.deactivatedAt': { $exists: false } }, { $set: { status: 0, 'device.deactivatedAt': new Date() } });
            return null;
        }
        if (['DEVICE_OFFLINE', 'DEVICE_BUSY', 'DEVICE_ERROR'].includes(err.code)) {
            console.log(`Can't get image from device ${deviceSerial}: ${err.code}`);
            return null;
        }
        throw err;
    }
    ownCaptureEnded(deviceSerial);
    if (!shot?.imageUrl) return null;
    return { buffer: await client.downloadImage(shot.imageUrl), picUrl: shot.imageUrl };
}

/**
 * A live view for a browser: the play token and the WebRTC and HLS addresses of CamOS. A stream lasts at most
 * about 10 minutes (CamOS LIVE_MAX_S); the player asks again before `expiresAt`, and a request while one runs
 * reuses it.
 */
async function liveSession(deviceSerial, { user, quality = 'auto' } = {}) {
    const live = await client.live(deviceSerial, { quality, externalUserId: user?.id ? String(user.id) : undefined });
    return {
        platform: PLATFORM,
        streamId: live?.streamId,
        playToken: live?.playToken,
        webrtc: live?.webrtc || null,
        hls: live?.hls || null,
        expiresAt: live?.expiresAt ? new Date(Number(live.expiresAt)).toISOString() : null
    };
}

const msOf = (v) => {
    if (v === undefined || v === null || v === '') return undefined;
    const n = Number(v);
    if (Number.isFinite(n)) return n;
    const t = Date.parse(String(v));
    return Number.isNaN(t) ? undefined : t;
};

/** Recorded video on the camera's SD card between `from` and `to` (ms or a date): the segments and their events. */
async function playback(deviceSerial, { from, to } = {}) {
    const records = await client.sdRecords(deviceSerial, { from: msOf(from), to: msOf(to) });
    return { platform: PLATFORM, kind: 'video', records: records?.segments || [], raw: records };
}

/** The capture schedule lives in FlyBot (cron/captureJob.js polls the camera), as for EZVIZ cameras. */
async function setCaptureSchedule(deviceSerial, minutes) {
    if (!CAPTURE_INTERVALS.includes(minutes)) throw new Error(`minutes must be one of ${CAPTURE_INTERVALS.join(', ')}`);
    await Camera.updateMany({ deviceSerial }, { $set: { captureIntervalMinutes: minutes } });
    return { platform: PLATFORM, minutes, applied: 'flybot' };
}

/** What FlyBot last learnt about the camera (webhooks, photos); no call to CamOS. */
async function getStatus(deviceSerial, now = new Date()) {
    const camera = await Camera.findOne({ deviceSerial }).select('status captureIntervalMinutes lastSync lastCaptureAt device').lean();
    if (!camera) return null;
    const d = camera.device || {};
    const latest = d.lastSeenAt ? null : await Snapshot.findOne({ deviceSerial }).sort({ createdAt: -1 }).select('createdAt').lean();
    const lastSeenAt = d.lastSeenAt || camera.lastCaptureAt || latest?.createdAt || camera.lastSync || null;
    const stale = lastSeenAt ? now.getTime() - new Date(lastSeenAt).getTime() > OFFLINE_AFTER_MS : false;
    return {
        platform: PLATFORM,
        online: Number(camera.status) === 1 && !stale,
        power: { mode: d.power?.mode || 'powered' },
        sleeping: false,
        wakeAt: null,
        lastSeenAt,
        battery: d.battery || null,
        net: d.net || null,
        rssi: d.rssi ?? null,
        location: d.location || null,
        fw: d.fw || null
    };
}

module.exports = {
    PLATFORM,
    OFFLINE_AFTER_MS,
    ownCaptureStarted,
    ownCaptureEnded,
    isOwnCapture,
    listCameras,
    snapshot,
    liveSession,
    playback,
    setCaptureSchedule,
    getStatus
};
