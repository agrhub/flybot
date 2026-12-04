const crypto = require('crypto');
const env = require('../config/env');
const { Camera, Snapshot } = require('../models');
const client = require('./camosServerClient');

/**
 * Webhooks of a CamOS server (camos-ai-camera protocol/open-api.md section 4), the way its cameras reach FlyBot.
 *
 *   X-CamOS-Event, X-CamOS-Timestamp (Unix seconds), X-CamOS-Signature = "sha256=" + hex HMAC-SHA256(secret, timestamp + "." + raw body)
 *   body { id, event, ts (when the camera saw it, ms), serial, externalRef, data }
 *
 * CamOS retries on a network error, 429 or 5xx (10 s ... 6 h) and drops 4xx: a verified delivery is answered 200 even
 * when FlyBot has nothing to do with it, and only a failure worth retrying (an image that could not be fetched or
 * stored) throws. A photo has its event id as capture id, so a retry stores nothing twice.
 */
class WebhookSignatureError extends Error {
    constructor(message) {
        super(message);
        this.name = 'WebhookSignatureError';
    }
}

// A photo from a `capture` event that FlyBot's own request for one (platforms/camosServer.js snapshot) made too is the
// same photo: skipped when FlyBot stored one this close to it
const OWN_CAPTURE_WINDOW_BEFORE_MS = 30 * 1000;
const OWN_CAPTURE_WINDOW_AFTER_MS = 120 * 1000;
// An event older than this is a backlog the camera sent when it came back
const LATE_MS = 60 * 1000;
const FAULTS = ['tamper', 'sd_error'];
const EVENTS = ['capture', 'app_detection', 'device.online', 'device.offline', 'device.activated', 'device.deactivated',
    'device.settings_applied', 'location_changed', 'ota_result', 'tamper', 'sd_error', 'record.ready'];

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : undefined);
// What an event carries, when it is small enough to keep on the camera
const smallData = (data) => (data && typeof data === 'object' && JSON.stringify(data).length <= 2000 ? data : {});
const dateOf = (ms) => (Number.isFinite(Number(ms)) && Number(ms) > 0 ? new Date(Number(ms)) : undefined);

/** Checks the signature over the exact bytes received. Throws WebhookSignatureError. */
function verify(raw, headers = {}, { secret = env.CAMOS_WEBHOOK_SECRET, now = Date.now(), tolerance = env.CAMOS_WEBHOOK_TOLERANCE } = {}) {
    if (!secret) throw new WebhookSignatureError('CAMOS_WEBHOOK_SECRET is not set');
    const given = String(headers['x-camos-signature'] || '');
    const timestamp = String(headers['x-camos-timestamp'] || '');
    if (!/^sha256=[0-9a-f]{64}$/.test(given) || !/^\d{1,12}$/.test(timestamp)) throw new WebhookSignatureError('Malformed signature headers');
    if (Math.abs(now / 1000 - Number(timestamp)) > tolerance) throw new WebhookSignatureError('Timestamp outside the tolerance');
    const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(raw).digest('hex');
    const a = Buffer.from(given.slice('sha256='.length));
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new WebhookSignatureError('Signature does not match');
}

/** The event id as a capture id the device pipeline takes (6-40 of A-Z a-z 0-9 _ -), or undefined. */
const captureIdOf = (id) => {
    const clean = String(id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
    return clean.length >= 6 ? clean : undefined;
};

/** True the first time an event id is seen for this camera (the last 50 ids are kept). */
async function claimEvent(camera, id) {
    const key = String(id || '').slice(0, 80);
    if (!key) return true;
    const res = await Camera.updateOne({ _id: camera._id, 'device.eventIds': { $ne: key } }, { $push: { 'device.eventIds': { $each: [key], $slice: -50 } } });
    return res.modifiedCount === 1;
}

/** Store the photo of a `capture` or `app_detection` event through the same pipeline as every device photo. */
async function storePhoto(camera, evt, now) {
    const url = evt.data?.image?.url;
    if (!url) return { stored: false, reason: 'no_image' };
    const at = dateOf(evt.ts) || now;
    // CamOS image links last an hour: an older one cannot be fetched any more
    const expires = dateOf(evt.data?.image?.expiresAt);
    if (expires && expires < now) return { stored: false, reason: 'expired' };
    if (evt.event === 'capture' && require('../platforms/camosServer').isOwnCapture(camera.deviceSerial, at.getTime(), now.getTime())) {
        return { stored: false, reason: 'own_capture' };
    }
    // Seen before (a redelivery, the catch-up): not worth fetching the picture again
    const captureId = captureIdOf(evt.id);
    if (captureId && await Snapshot.exists({ deviceSerial: camera.deviceSerial, 'meta.captureId': captureId })) return { stored: false, reason: 'duplicate' };
    if (evt.event === 'capture' && now.getTime() - at.getTime() < OWN_CAPTURE_WINDOW_AFTER_MS) {
        const near = await Snapshot.exists({
            deviceSerial: camera.deviceSerial,
            createdAt: { $gte: new Date(at.getTime() - OWN_CAPTURE_WINDOW_BEFORE_MS), $lte: new Date(at.getTime() + OWN_CAPTURE_WINDOW_AFTER_MS) }
        });
        if (near) return { stored: false, reason: 'own_capture' };
    }
    const image = await client.downloadImage(url);
    const late = now.getTime() - at.getTime() > LATE_MS;
    const meta = {
        v: 1,
        serial: camera.deviceSerial,
        capturedAt: at.toISOString(),
        trigger: evt.event === 'capture' ? 'rpc' : 'schedule',
        captureId,
        ...(late ? { queued: true } : {})
    };
    const result = await require('./deviceService').storeDeviceSnapshot(camera, { image, imageType: 'image/jpeg', meta: JSON.stringify(meta) }, now);
    // 400/413/415 are about this photo and a retry would not change them; the rest of the pipeline answers 200
    return { stored: result.status === 200, status: result.status, ...(result.body?.snapshotId ? { snapshotId: result.body.snapshotId } : {}) };
}

async function setOnline(camera, online, now, at) {
    const seen = at || now;
    const set = { status: online ? 1 : 0, lastSync: now, 'device.statusAt': seen, ...(online ? { 'device.lastSeenAt': seen, 'device.sleeping': false } : {}) };
    // Read the old status and write the new one in one step: two events at once alert only once
    const before = await Camera.findOneAndUpdate({ _id: camera._id }, { $set: set }, { new: false, projection: { status: 1 } }).lean();
    if (before && Number(before.status) !== (online ? 1 : 0)) {
        require('./notificationService').cameraStatusChanged(camera.deviceSerial, online ? 1 : 0)
            .catch(err => console.error(`⚠️ Status alert failed (${camera.deviceSerial}):`, err.message));
    }
}

/** One verified delivery. Returns { result, ... }; throws only when CamOS should send it again. */
async function handleEvent(evt, { now = new Date() } = {}) {
    if (!evt || typeof evt !== 'object' || typeof evt.event !== 'string') return { result: 'ignored' };
    const serial = String(evt.serial || '');
    const camera = serial ? await Camera.findOne({ deviceSerial: serial, platform: 'camosServer' }) : null;
    if (!camera) return { result: 'unknown_camera' };
    const at = dateOf(evt.ts);
    switch (evt.event) {
        case 'capture':
        case 'app_detection': {
            const out = await storePhoto(camera, evt, now);
            return { result: out.stored ? 'stored' : 'skipped', ...out };
        }
        case 'device.online':
        case 'device.offline': {
            // A late notice must not undo a newer one (a redelivery, the catch-up reading the oldest first)
            const known = camera.device?.statusAt;
            if (at && known && at < new Date(known)) return { result: 'stale' };
            await setOnline(camera, evt.event === 'device.online', now, at && at <= now ? at : now);
            return { result: 'applied' };
        }
        case 'device.activated':
            await Camera.updateOne({ _id: camera._id }, { $unset: { 'device.deactivatedAt': 1 } });
            await setOnline(camera, false, now);
            return { result: 'applied' };
        case 'device.deactivated':
            // Handed to another tenant, or reset: no longer ours to reach
            await Camera.updateOne({ _id: camera._id }, { $set: { status: 0, lastSync: now, 'device.deactivatedAt': now, 'device.lastEvent': { type: 'deactivated', at: now, reason: String(evt.data?.reason || '').slice(0, 40) } } });
            return { result: 'applied' };
        case 'location_changed': {
            const lat = num(evt.data?.lat ?? evt.data?.latitude);
            const lng = num(evt.data?.lng ?? evt.data?.lon ?? evt.data?.longitude);
            if (lat === undefined || lng === undefined) return { result: 'ignored' };
            const fixAt = dateOf(evt.data?.ts) || at || now;
            await Camera.updateOne({ _id: camera._id }, { $set: { 'device.location': { lat, lng, fixAt, source: 'gps' }, 'device.lastSeenAt': now } });
            return { result: 'applied' };
        }
        case 'device.settings_applied':
        case 'ota_result':
        case 'tamper':
        case 'sd_error':
        case 'record.ready':
            // Kept as the camera's last event; a tamper or SD card notice also warns the people who see the camera, once
            await Camera.updateOne({ _id: camera._id }, { $set: { 'device.lastEvent': { type: evt.event, at: at || now, data: smallData(evt.data) } } });
            if (FAULTS.includes(evt.event) && await claimEvent(camera, evt.id)) {
                require('./notificationService').notifyCameraOwners(camera.deviceSerial, 'camera_fault', (cam) => ({
                    camera: cam.deviceName || cam.deviceSerial,
                    fault: evt.event
                })).catch(err => console.warn(`⚠️ Camera fault notice ${camera.deviceSerial}: ${err.message}`));
                return { result: 'notified' };
            }
            return { result: 'recorded' };
        default:
            return { result: 'ignored' };
    }
}

/**
 * An item of GET /events as the webhook envelope handleEvent reads. The list is flat: {id, serial, type, ts} and the event's
 * own fields at the top level (image {url, expiresAt, w, h} or null, clip, detectionId, n, ...), with no `data` and no
 * externalRef, so the camera is found by its serial.
 */
function fromListItem(item) {
    const { id, serial, type, ts, ...data } = item || {};
    return { id, event: type, ts, serial, data };
}

const CATCHUP_TYPES = ['capture', 'app_detection', 'device.online', 'device.offline', 'device.deactivated', 'location_changed', 'tamper', 'sd_error', 'ota_result'];

/**
 * Read back what the webhook missed (FlyBot down, a longer outage than CamOS retries for): the events of the last
 * `hours` hours through GET /events, handled like deliveries. Everything is safe to see twice: a photo has its event id
 * as capture id, a notice is claimed once, a status change is checked against the camera's last sign of life.
 */
async function catchUp({ hours = env.CAMOS_CATCHUP_HOURS, now = new Date(), maxPages = 20 } = {}) {
    if (!client.configured()) return { events: 0, applied: 0, failed: 0, notConfigured: true };
    const since = now.getTime() - hours * 3600 * 1000;
    const out = { events: 0, applied: 0, failed: 0 };
    let cursor;
    for (let page = 0; page < maxPages; page++) {
        const res = await client.events({ since, types: CATCHUP_TYPES, limit: 500, cursor });
        for (const item of res?.items || []) {
            out.events++;
            try {
                const done = await handleEvent(fromListItem(item), { now });
                if (['stored', 'applied', 'notified'].includes(done.result)) out.applied++;
            } catch (err) {
                out.failed++;
                console.warn(`⚠️ CamOS catch-up event ${item?.id}: ${err.message}`);
            }
        }
        cursor = res?.next;
        if (!cursor) break;
    }
    return out;
}

/** A raw delivery: verify, parse, handle. */
async function handleWebhook(raw, headers, { now = new Date() } = {}) {
    verify(raw, headers, { now: now.getTime() });
    let evt;
    try {
        evt = JSON.parse(raw.toString('utf8'));
    } catch {
        return { result: 'ignored' };
    }
    return handleEvent(evt, { now });
}

module.exports = {
    WebhookSignatureError,
    EVENTS,
    verify,
    captureIdOf,
    handleEvent,
    handleWebhook,
    fromListItem,
    catchUp
};
