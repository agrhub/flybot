const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');

const { startDb, stopDb, clearDb, createUser, createCamera, request, json, models } = require('./dbHelpers');
const env = require('../src/config/env');
const client = require('../src/services/camosServerClient');
const service = require('../src/services/camosServerService');
const { translateMessage } = require('../src/middlewares/localizeMessages');

const { Camera, Snapshot } = models;
const SECRET = 'whsec_test';
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 9), Buffer.from([0xff, 0xd9])]);

/** A stand-in for the CamOS Open API: activation, a device read, and the photos behind image URLs. */
const camos = { beforeActivate: null, events: [], eventCalls: [], activate: null, activateCalls: [], deactivated: [], imageHits: 0, imageFails: false, online: true };
let server;
const reply = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
};

before(async () => {
    await startDb();
    server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', async () => {
            const url = new URL(req.url, 'http://x');
            const body = raw ? JSON.parse(raw) : undefined;
            if (url.pathname.startsWith('/img/')) {
                camos.imageHits += 1;
                if (camos.imageFails) { res.writeHead(500); return res.end(); }
                res.writeHead(200, { 'Content-Type': 'image/jpeg' });
                return res.end(JPEG);
            }
            if (url.pathname === '/openapi/v1/token') return reply(res, 200, { data: { accessToken: 'at_1', expiresAt: Date.now() + 86400000 } });
            if (url.pathname === '/openapi/v1/devices/activate') {
                camos.activateCalls.push(body);
                if (camos.beforeActivate) await camos.beforeActivate();
                if (camos.activate) return reply(res, camos.activate.status, { error: camos.activate.error });
                return reply(res, 200, { data: { serial: body.serial, status: 'activated', online: false } });
            }
            if (url.pathname === '/openapi/v1/events') {
                camos.eventCalls.push(Object.fromEntries(url.searchParams));
                const after = Number(url.searchParams.get('cursor') || 0);
                const items = camos.events.slice(after, after + 2);
                return reply(res, 200, { data: { items, next: after + 2 < camos.events.length ? String(after + 2) : null } });
            }
            const dev = url.pathname.match(/^\/openapi\/v1\/devices\/([^/]+)(\/deactivate)?$/);
            if (dev && dev[2]) { camos.deactivated.push(dev[1]); return reply(res, 200, { data: { status: 'in_stock' } }); }
            if (dev) return reply(res, 200, { data: { serial: dev[1], online: camos.online } });
            reply(res, 404, { error: { code: 'NOT_FOUND', message: 'no route' } });
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    env.CAMOS_API_URL = `http://127.0.0.1:${server.address().port}/openapi/v1`;
    env.CAMOS_APP_ID = 'app_test';
    env.CAMOS_SECRET_KEY = 'sk_test';
    env.CAMOS_WEBHOOK_SECRET = SECRET;
});
after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await stopDb();
});
beforeEach(async () => {
    await clearDb();
    client.reset();
    Object.assign(camos, { beforeActivate: null, events: [], eventCalls: [], activate: null, activateCalls: [], deactivated: [], imageHits: 0, imageFails: false, online: true });
});

const imageUrl = (name = 'a.jpg') => `http://127.0.0.1:${server.address().port}/img/${name}`;

/** A signed delivery as CamOS sends it. */
function delivery(evt, { secret = SECRET, timestamp = Math.floor(Date.now() / 1000), tamper } = {}) {
    const body = Buffer.from(JSON.stringify(evt));
    const signature = `sha256=${crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex')}`;
    return {
        body: tamper ? Buffer.concat([body, Buffer.from(' ')]) : body,
        headers: { 'Content-Type': 'application/json', 'X-CamOS-Event': evt.event, 'X-CamOS-Timestamp': String(timestamp), 'X-CamOS-Signature': signature }
    };
}
const post = (d) => request('/api/camos-server/webhook', { method: 'POST', body: d.body, headers: d.headers }).then(json);

async function trap(serial = 'AIC1', extra = {}) {
    const owner = await createUser({ email: `owner-${serial}@example.test` });
    return createCamera(owner, { deviceSerial: serial, platform: 'camosServer', status: 0, ...extra });
}
const photoEvent = (over = {}) => ({ id: '01JA2Z8Q4M7Y3V6N8K2D5F1H9C', event: 'app_detection', ts: Date.now(), serial: 'AIC1', data: { n: 3, image: { url: imageUrl(), expiresAt: Date.now() + 3600000 } }, ...over });

test('a bad, late or missing signature is refused; a good one is acknowledged', async () => {
    await trap();
    const evt = { id: 'evt0001', event: 'device.online', ts: Date.now(), serial: 'AIC1' };
    assert.equal((await post(delivery(evt, { tamper: true }))).status, 400);
    assert.equal((await post(delivery(evt, { secret: 'other' }))).status, 400);
    assert.equal((await post(delivery(evt, { timestamp: Math.floor(Date.now() / 1000) - 3600 }))).status, 400);
    const none = await request('/api/camos-server/webhook', { method: 'POST', body: Buffer.from('{}'), headers: { 'Content-Type': 'application/json' } }).then(json);
    assert.equal(none.status, 400);
    const ok = await post(delivery(evt));
    assert.equal(ok.status, 200);
    assert.equal(ok.body.result, 'applied');
    env.CAMOS_WEBHOOK_SECRET = '';
    assert.equal((await post(delivery(evt))).status, 503);
    env.CAMOS_WEBHOOK_SECRET = SECRET;
});

test('a photo event stores the picture once; CamOS sending it again stores nothing more', async () => {
    const camera = await trap();
    const first = await post(delivery(photoEvent()));
    assert.equal(first.body.result, 'stored');
    assert.equal(await Snapshot.countDocuments({ deviceSerial: 'AIC1' }), 1);
    const again = await post(delivery(photoEvent()));
    assert.equal(again.status, 200);
    assert.equal(await Snapshot.countDocuments({ deviceSerial: 'AIC1' }), 1);
    const fresh = await Camera.findById(camera._id).lean();
    assert.equal(fresh.status, 1);
    assert.ok(fresh.device?.lastSeenAt);
});

test('a photo CamOS sends late keeps the time the camera took it', async () => {
    await trap();
    const tookAt = Date.now() - 3 * 3600 * 1000;
    await post(delivery(photoEvent({ ts: tookAt })));
    const snap = await Snapshot.findOne({ deviceSerial: 'AIC1' }).lean();
    assert.ok(snap);
    assert.ok(Math.abs(new Date(snap.createdAt).getTime() - tookAt) < 5000, 'filed at its own time');
});

test('the photo of a capture FlyBot asked for itself is not stored a second time', async () => {
    await trap();
    const { storeSnapshot } = require('../src/cron/captureJob');
    await storeSnapshot('AIC1', JPEG, { trigger: 'schedule' });
    const out = await post(delivery(photoEvent({ id: 'evt-capture-1', event: 'capture' })));
    assert.equal(out.body.result, 'skipped');
    assert.equal((await service.handleEvent(photoEvent({ id: 'evt-capture-2', event: 'capture' }))).reason, 'own_capture');
    assert.equal(await Snapshot.countDocuments({ deviceSerial: 'AIC1' }), 1);
    assert.equal(camos.imageHits, 0);
});

test('an image that cannot be fetched is answered 500 so CamOS sends it again', async () => {
    await trap();
    camos.imageFails = true;
    assert.equal((await post(delivery(photoEvent()))).status, 500);
    camos.imageFails = false;
    assert.equal((await post(delivery(photoEvent()))).body.result, 'stored');
});

test('online and offline events set the status; an old notice does not undo a newer one', async () => {
    const camera = await trap('AIC1');
    assert.equal((await post(delivery({ id: 'evt-on-1', event: 'device.online', ts: Date.now(), serial: 'AIC1' }))).body.result, 'applied');
    assert.equal((await Camera.findById(camera._id).lean()).status, 1);
    assert.equal((await post(delivery({ id: 'evt-off-1', event: 'device.offline', ts: Date.now() - 3600 * 1000, serial: 'AIC1' }))).body.result, 'stale');
    assert.equal((await Camera.findById(camera._id).lean()).status, 1);
    assert.equal((await post(delivery({ id: 'evt-off-2', event: 'device.offline', ts: Date.now() + 1000, serial: 'AIC1' }))).body.result, 'applied');
    assert.equal((await Camera.findById(camera._id).lean()).status, 0);
});

test('a location, a firmware result and a tamper notice are kept on the camera; unknown serials and events are acknowledged', async () => {
    const camera = await trap();
    await post(delivery({ id: 'evt-loc-1', event: 'location_changed', ts: Date.now(), serial: 'AIC1', data: { lat: 10.25, lng: 105.97 } }));
    await post(delivery({ id: 'evt-ota-1', event: 'ota_result', ts: Date.now(), serial: 'AIC1', data: { ok: true, version: '0.4.0' } }));
    const fresh = await Camera.findById(camera._id).lean();
    assert.equal(fresh.device.location.lat, 10.25);
    assert.equal(fresh.device.lastEvent.type, 'ota_result');
    assert.equal(fresh.device.lastEvent.data.version, '0.4.0');
    assert.equal((await post(delivery({ id: 'evt-x', event: 'device.online', ts: Date.now(), serial: 'NOBODY' }))).body.result, 'unknown_camera');
    assert.equal((await post(delivery({ id: 'evt-y', event: 'something.new', ts: Date.now(), serial: 'AIC1' }))).body.result, 'ignored');
    // A camera of another platform with the same serial is not touched by this server
    const ezviz = await createCamera(await createUser({ email: 'z@example.test' }), { deviceSerial: 'EZ1' });
    assert.equal((await post(delivery({ id: 'evt-z', event: 'device.online', ts: Date.now(), serial: 'EZ1' }))).body.result, 'unknown_camera');
    assert.equal((await Camera.findById(ezviz._id).lean()).device?.lastSeenAt, undefined);
});

test('an event without a picture (image null, or no image key) stores nothing and is acknowledged', async () => {
    await trap();
    const noImage = await post(delivery(photoEvent({ data: { n: 2, image: null } })));
    assert.equal(noImage.status, 200);
    assert.equal(noImage.body.result, 'skipped');
    assert.equal((await post(delivery(photoEvent({ id: 'evt-noimg-2', data: { n: 2 } })))).body.result, 'skipped');
    assert.equal(await Snapshot.countDocuments({ deviceSerial: 'AIC1' }), 0);
    assert.equal(camos.imageHits, 0);
});

test('a tamper or SD card notice warns the people who see the camera once, however often CamOS sends it', async () => {
    const camera = await trap();
    const tamper = { id: 'evt-tamper-1', event: 'tamper', ts: Date.now(), serial: 'AIC1', data: { reason: 'moved' } };
    assert.equal((await post(delivery(tamper))).body.result, 'notified');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await post(delivery(tamper))).body.result, 'recorded');
    await new Promise((r) => setTimeout(r, 300));
    const notices = await models.Notification.find({ type: 'camera_fault' }).lean();
    assert.equal(notices.length, 1);
    assert.equal(notices[0].params.fault, 'tamper');
    assert.equal(String(notices[0].userId), String(camera.userId));
    assert.equal(notices[0].deviceSerial, 'AIC1');
    const fresh = await Camera.findById(camera._id).lean();
    assert.equal(fresh.device.lastEvent.type, 'tamper');
    assert.deepEqual(fresh.device.eventIds, ['evt-tamper-1']);
});

test('a photo whose image link has expired is skipped without fetching it', async () => {
    await trap();
    const out = await post(delivery(photoEvent({ data: { image: { url: imageUrl(), expiresAt: Date.now() - 1000 } } })));
    assert.equal(out.body.result, 'skipped');
    assert.equal(camos.imageHits, 0);
    assert.equal(await Snapshot.countDocuments({ deviceSerial: 'AIC1' }), 0);
});

test('the catch-up reads back the events GET /events lists, page by page, and applying them twice changes nothing more', async () => {
    const camera = await trap('AIC1', { status: 1, device: { lastSeenAt: new Date(Date.now() - 3 * 3600 * 1000) } });
    const now = Date.now();
    camos.events = [
        { id: 'item-photo-1', type: 'app_detection', serial: 'AIC1', ts: now - 600000, image: { url: imageUrl('p1.jpg'), expiresAt: now + 3600000 } },
        { id: 'item-off-1', type: 'device.offline', serial: 'AIC1', ts: now - 300000 },
        { id: 'item-tamper-1', type: 'tamper', serial: 'AIC1', ts: now - 200000 },
        { id: 'item-x-1', type: 'device.online', serial: 'NOBODY', ts: now - 100000 }
    ];
    const first = await service.catchUp({ hours: 24 });
    assert.equal(first.events, 4);
    assert.equal(first.failed, 0);
    assert.equal(camos.eventCalls.length, 2, 'two pages');

    assert.ok(Number(camos.eventCalls[0].since) <= Date.now() - 23 * 3600 * 1000);
    assert.match(camos.eventCalls[0].types, /app_detection/);
    assert.equal(await Snapshot.countDocuments({ deviceSerial: 'AIC1' }), 1);
    assert.equal((await Camera.findById(camera._id).lean()).status, 0);
    await new Promise((r) => setTimeout(r, 300));
    await service.catchUp({ hours: 24 });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await Snapshot.countDocuments({ deviceSerial: 'AIC1' }), 1, 'the photo is not stored again');
    assert.equal(await models.Notification.countDocuments({ type: 'camera_fault' }), 1, 'the notice is not sent again');
    // Not set up: nothing is asked
    const saved = env.CAMOS_API_URL;
    env.CAMOS_API_URL = '';
    camos.eventCalls = [];
    assert.equal((await service.catchUp()).notConfigured, true);
    assert.equal(camos.eventCalls.length, 0);
    env.CAMOS_API_URL = saved;
});

test('a listed event becomes the delivery envelope, with the image beside or inside data', () => {
    const a = service.fromListItem({ id: 'e1', type: 'capture', serial: 'S', ts: 5, externalRef: 'r', image: { url: 'u' }, data: { n: 2 } });
    assert.deepEqual(a, { id: 'e1', event: 'capture', ts: 5, serial: 'S', externalRef: 'r', data: { n: 2, image: { url: 'u' } } });
    const b = service.fromListItem({ id: 'e2', type: 'tamper', serial: 'S', ts: 6, data: { image: { url: 'v' } } });
    assert.equal(b.data.image.url, 'v');
    assert.equal(service.fromListItem({ id: 'e3', type: 'device.online', serial: 'S', ts: 7 }).data.image, undefined);
});

test('a capture webhook that comes while FlyBot asked for a photo itself is not stored; one from before it is', async () => {
    await trap();
    const platform = require('../src/platforms/camosServer');
    platform.ownCaptureStarted('AIC1');
    const mine = await post(delivery(photoEvent({ id: 'evt-own-1', event: 'capture' })));
    assert.equal(mine.body.result, 'skipped');
    assert.equal(camos.imageHits, 0);
    platform.ownCaptureEnded('AIC1');
    assert.equal((await post(delivery(photoEvent({ id: 'evt-own-2', event: 'capture' })))).body.result, 'skipped', 'just after: still its photo');
    const earlier = await post(delivery(photoEvent({ id: 'evt-own-3', event: 'capture', ts: Date.now() - 3600 * 1000 })));
    assert.equal(earlier.body.result, 'stored', 'an hour earlier is another photo');
    assert.equal(platform.isOwnCapture('AIC1', Date.now(), Date.now() + 10 * 60 * 1000), false, 'forgotten after the grace time');
});

test('a photo already stored for that event id is not fetched again', async () => {
    await trap();
    await post(delivery(photoEvent()));
    const hits = camos.imageHits;
    assert.equal((await post(delivery(photoEvent()))).body.result, 'skipped');
    assert.equal(camos.imageHits, hits);
});

test('the event id becomes a capture id the device pipeline accepts, or nothing', () => {
    assert.equal(service.captureIdOf('01JA2Z8Q4M7Y3V6N8K2D5F1H9C'), '01JA2Z8Q4M7Y3V6N8K2D5F1H9C');
    assert.equal(service.captureIdOf('ab'), undefined);
    assert.equal(service.captureIdOf('x'.repeat(80)).length, 40);
});

// ---------- Adding a camera ----------

const add = (user, body) => request('/api/user/add-camera', { method: 'POST', as: user, body: { platform: 'camosServer', ...body } }).then(json);

test('adding a camera activates it at CamOS with FlyBot\'s camera id, and keeps no verification code', async () => {
    const user = await createUser({ email: 'adder@example.test', plan: 'pro' });
    const res = await add(user, { deviceSerial: 'AIC0001A2B3', validateCode: 'K7P4QX', deviceName: 'Lô A' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.camera.platform, 'camosServer');
    const camera = await Camera.findOne({ deviceSerial: 'AIC0001A2B3' }).lean();
    assert.equal(camera.platform, 'camosServer');
    assert.equal(camera.validateCode, '');
    assert.equal(camos.activateCalls.length, 1);
    assert.deepEqual(camos.activateCalls[0], { serial: 'AIC0001A2B3', verifyCode: 'K7P4QX', name: 'Lô A', externalRef: String(camera._id) });
    // The same owner adding it again renames it and does not call CamOS again
    const again = await add(user, { deviceSerial: 'AIC0001A2B3', validateCode: 'K7P4QX', deviceName: 'Lô B' });
    assert.equal(again.status, 200);
    assert.equal(camos.activateCalls.length, 1);
    assert.equal((await Camera.findOne({ deviceSerial: 'AIC0001A2B3' }).lean()).deviceName, 'Lô B');
});

test('CamOS refusals are answered with their meaning and leave no camera behind', async () => {
    const user = await createUser({ email: 'adder2@example.test', plan: 'pro' });
    const cases = [
        [{ status: 400, error: { code: 'VERIFY_CODE_INVALID', message: 'bad' } }, 400, 'VERIFY_CODE_INVALID'],
        [{ status: 404, error: { code: 'NOT_FOUND', message: 'none' } }, 404, 'NOT_FOUND'],
        [{ status: 409, error: { code: 'ALREADY_ACTIVATED', message: 'taken' } }, 409, 'ALREADY_ACTIVATED'],
        [{ status: 429, error: { code: 'TOO_MANY_ATTEMPTS', message: 'locked' } }, 429, 'TOO_MANY_ATTEMPTS']
    ];
    for (const [answer, status, code] of cases) {
        camos.activate = answer;
        const res = await add(user, { deviceSerial: 'AIC0009', validateCode: 'WRONG1' });
        assert.equal(res.status, status);
        assert.equal(res.body.code, code);
        assert.equal(await Camera.countDocuments({ deviceSerial: 'AIC0009' }), 0);
    }
    // Not set up here: 503 before any call
    const saved = env.CAMOS_API_URL;
    env.CAMOS_API_URL = '';
    const off = await add(user, { deviceSerial: 'AIC0010', validateCode: 'K7P4QX' });
    assert.equal(off.status, 503);
    assert.equal(off.body.code, 'CAMOS_SERVER_NOT_CONFIGURED');
    env.CAMOS_API_URL = saved;
});

test('when another account wins a simultaneous add, the camera is not given back at CamOS', async () => {
    const user = await createUser({ email: 'racer@example.test', plan: 'pro' });
    const winner = await createUser({ email: 'winner@example.test', plan: 'pro' });
    camos.beforeActivate = async () => { await createCamera(winner, { deviceSerial: 'AIC8', platform: 'camosServer' }); };
    const res = await add(user, { deviceSerial: 'AIC8', validateCode: 'K7P4QX' });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.code, 'CAMERA_TAKEN');
    assert.deepEqual(camos.deactivated, []);
    assert.equal(await Camera.countDocuments({ deviceSerial: 'AIC8' }), 1);
});

test('a serial that belongs to another account is not activated again', async () => {
    const other = await createUser({ email: 'first@example.test', plan: 'pro' });
    await createCamera(other, { deviceSerial: 'AIC7', platform: 'camosServer' });
    const user = await createUser({ email: 'second@example.test', plan: 'pro' });
    const res = await add(user, { deviceSerial: 'AIC7', validateCode: 'K7P4QX' });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'CAMERA_TAKEN');
    assert.equal(camos.activateCalls.length, 0);
});

test('the new messages have a Vietnamese version', () => {
    for (const text of [
        'The CamOS server is not set up on this FlyBot.',
        'The CamOS server is not reachable. Try again later.',
        'The CamOS server does not know this serial.',
        'The CamOS server did not accept the serial or the verification code.',
        'This camera belongs to another CamOS account.',
        'The CamOS server has no room left for this camera.',
        'The CamOS server could not add this camera.',
        'This serial is registered as another kind of camera.',
        'The CamOS webhook is not set up.',
        "platform must be 'ezviz', 'camos' or 'camosServer'."
    ]) assert.notEqual(translateMessage(text, 'vi'), text, text);
});
