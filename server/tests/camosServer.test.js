const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

const { startDb, stopDb, clearDb, createUser, createCamera } = require('./dbHelpers');
const env = require('../src/config/env');
const client = require('../src/services/camosServerClient');
const camosServer = require('../src/platforms/camosServer');
const platforms = require('../src/platforms');
const { Camera } = require('../src/models');

/**
 * A stand-in for the CamOS Open API (camos-ai-camera protocol/open-api.md): the routes FlyBot calls, answering in
 * the documented shapes. `state` lets a test change what it answers.
 */
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7), Buffer.from([0xff, 0xd9])]);
const state = { tokens: 0, calls: [], rejectToken: null, rateLimit: false, offline: false, deviceError: false };
let server;

function reply(res, status, body, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
}

before(async () => {
    await startDb();
    server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            const url = new URL(req.url, 'http://x');
            const body = raw ? JSON.parse(raw) : undefined;
            state.calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, auth: req.headers.authorization });
            if (url.pathname === '/redirect-same') { res.writeHead(302, { Location: '/img/photo.jpg' }); return res.end(); }
            if (url.pathname === '/redirect-other') { res.writeHead(302, { Location: `http://localhost:${server.address().port}/img/photo.jpg` }); return res.end(); }
            if (url.pathname === '/img/photo.jpg') {
                res.writeHead(200, { 'Content-Type': 'image/jpeg' });
                return res.end(JPEG);
            }
            if (url.pathname === '/openapi/v1/token') {
                if (!body || body.appId !== 'app_test' || body.secretKey !== 'sk_test') return reply(res, 401, { error: { code: 'UNAUTHORIZED', message: 'bad key' } });
                state.tokens += 1;
                return reply(res, 200, { data: { accessToken: `at_${state.tokens}`, expiresAt: Date.now() + 7 * 86400000 } });
            }
            if (state.rejectToken && req.headers.authorization === `Bearer ${state.rejectToken}`) return reply(res, 401, { error: { code: 'UNAUTHORIZED', message: 'expired' } });
            if (state.rateLimit) return reply(res, 429, { error: { code: 'RATE_LIMITED', message: 'slow down' } }, { 'Retry-After': '12' });
            const path = url.pathname.replace('/openapi/v1', '');
            const m = path.match(/^\/devices\/([^/]+)(\/.*)?$/);
            if (m && m[1] === 'OTHER') return reply(res, 403, { error: { code: 'FORBIDDEN', message: 'not yours' } });
            if (m && m[2] === '/capture') {
                if (state.offline) return reply(res, 409, { error: { code: 'DEVICE_OFFLINE', message: 'offline' } });
                if (state.deviceError) return reply(res, 502, { error: { code: 'DEVICE_ERROR', message: 'camera error', deviceCode: 17 } });
                return reply(res, 200, { data: { imageUrl: `${env.CAMOS_API_URL.replace('/openapi/v1', '')}/img/photo.jpg`, expiresAt: Date.now() + 3600000 } });
            }
            if (m && m[2] === '/live') {
                return reply(res, 200, { data: { streamId: `s_${m[1]}`, playToken: 'pt_abc', webrtc: { websocketUrl: 'wss://ams.example/CamOS/websocket', streamId: `s_${m[1]}` }, hls: { url: 'https://ams.example/CamOS/streams/s.m3u8' }, expiresAt: 1790000000000 } });
            }
            if (m && m[2] === '/sd-records') return reply(res, 200, { data: { segments: [{ start: 1, end: 2, sizeMB: 3, events: [] }] } });
            if (m && !m[2]) return reply(res, 200, { data: { serial: m[1], status: 'activated', online: true } });
            reply(res, 404, { error: { code: 'NOT_FOUND', message: 'no such route' } });
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    env.CAMOS_API_URL = `http://127.0.0.1:${server.address().port}/openapi/v1`;
    env.CAMOS_APP_ID = 'app_test';
    env.CAMOS_SECRET_KEY = 'sk_test';
});
after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await stopDb();
});
beforeEach(async () => {
    await clearDb();
    client.reset();
    Object.assign(state, { tokens: 0, calls: [], rejectToken: null, rateLimit: false, offline: false, deviceError: false });
});

test('the platform is registered with the common interface', () => {
    assert.ok(platforms.PLATFORMS.includes('camosServer'));
    assert.equal(platforms.get('camosServer'), camosServer);
    assert.equal(platforms.platformOf({ platform: 'camosServer' }), 'camosServer');
    for (const fn of platforms.INTERFACE) assert.equal(typeof camosServer[fn], 'function', fn);
});

test('the token is fetched once and sent as a Bearer on every call', async () => {
    await client.getDevice('AIC1');
    await client.getDevice('AIC2');
    assert.equal(state.tokens, 1);
    const calls = state.calls.filter((c) => c.path.startsWith('/openapi/v1/devices'));
    assert.deepEqual(calls.map((c) => c.auth), ['Bearer at_1', 'Bearer at_1']);
});

test('a 401 gets a new token and the call is made again, once', async () => {
    await client.getDevice('AIC1');
    state.rejectToken = 'at_1';
    const device = await client.getDevice('AIC1');
    assert.equal(device.serial, 'AIC1');
    assert.equal(state.tokens, 2);
    assert.equal(state.calls.at(-1).auth, 'Bearer at_2');
});

test('API errors keep their code, status, Retry-After and device code', async () => {
    await assert.rejects(client.getDevice('OTHER'), (err) => err.status === 403 && err.code === 'FORBIDDEN');
    state.rateLimit = true;
    await assert.rejects(client.getDevice('AIC1'), (err) => err.status === 429 && err.retryAfter === 12);
    state.rateLimit = false;
    state.deviceError = true;
    await assert.rejects(client.capture('AIC1'), (err) => err.code === 'DEVICE_ERROR' && err.deviceCode === 17);
});

test('wrong keys and a missing configuration are told apart from network trouble', async () => {
    env.CAMOS_SECRET_KEY = 'wrong';
    client.reset();
    await assert.rejects(client.getDevice('AIC1'), (err) => err.code === 'UNAUTHORIZED');
    env.CAMOS_SECRET_KEY = 'sk_test';
    const url = env.CAMOS_API_URL;
    env.CAMOS_API_URL = 'http://127.0.0.1:1/openapi/v1';
    client.reset();
    await assert.rejects(client.getDevice('AIC1'), (err) => err.code === 'NETWORK');
    env.CAMOS_API_URL = '';
    assert.equal(client.configured(), false);
    await assert.rejects(client.getDevice('AIC1'), (err) => err.code === 'NOT_CONFIGURED');
    env.CAMOS_API_URL = url;
});

test('snapshot downloads the photo CamOS made; an offline or failing camera gives null', async () => {
    const shot = await camosServer.snapshot('AIC1');
    assert.ok(Buffer.isBuffer(shot.buffer) && shot.buffer.equals(JPEG));
    assert.match(shot.picUrl, /\/img\/photo\.jpg$/);
    state.offline = true;
    assert.equal(await camosServer.snapshot('AIC1'), null);
    state.offline = false;
    state.deviceError = true;
    assert.equal(await camosServer.snapshot('AIC1'), null);
    // A camera CamOS no longer gives us is not an error either; a network failure still is
    assert.equal(await camosServer.snapshot('OTHER'), null);
    const url = env.CAMOS_API_URL;
    env.CAMOS_API_URL = 'http://127.0.0.1:1/openapi/v1';
    client.reset();
    await assert.rejects(camosServer.snapshot('AIC1'), (err) => err.code === 'NETWORK');
    env.CAMOS_API_URL = url;
});

test('an image link may redirect on its own host, not to another one', async () => {
    const base = env.CAMOS_API_URL.replace('/openapi/v1', '');
    assert.ok((await client.downloadImage(`${base}/redirect-same`)).equals(JPEG));
    await assert.rejects(client.downloadImage(`${base}/redirect-other`), /redirects to another host/);
});

test('liveSession hands the browser the play token and the stream addresses, not the API token', async () => {
    const user = await createUser({ email: 'viewer@example.com' });
    const session = await camosServer.liveSession('AIC1', { user });
    assert.equal(session.platform, 'camosServer');
    assert.equal(session.playToken, 'pt_abc');
    assert.equal(session.hls.url, 'https://ams.example/CamOS/streams/s.m3u8');
    assert.equal(session.webrtc.streamId, 's_AIC1');
    assert.equal(session.expiresAt, new Date(1790000000000).toISOString());
    assert.ok(!JSON.stringify(session).includes('at_1'));
    const call = state.calls.find((c) => c.path.endsWith('/live'));
    assert.equal(call.body.externalUserId, String(user._id));
});

test('playback lists the SD segments for a range given as dates or milliseconds', async () => {
    const result = await camosServer.playback('AIC1', { from: '2026-11-15T00:00:00Z', to: 1763254800000 });
    assert.equal(result.kind, 'video');
    assert.equal(result.records.length, 1);
    const call = state.calls.find((c) => c.path.endsWith('/sd-records'));
    assert.equal(call.query.from, String(Date.parse('2026-11-15T00:00:00Z')));
    assert.equal(call.query.to, '1763254800000');
});

test('the capture schedule is FlyBot\'s, and a status needs no call to CamOS', async () => {
    const owner = await createUser({ email: 'owner@example.com' });
    await createCamera(owner, { deviceSerial: 'AIC1', platform: 'camosServer', status: 1, device: { lastSeenAt: new Date(), fw: '0.4.0', net: 'wifi' } });
    const set = await camosServer.setCaptureSchedule('AIC1', 30);
    assert.deepEqual(set, { platform: 'camosServer', minutes: 30, applied: 'flybot' });
    assert.equal((await Camera.findOne({ deviceSerial: 'AIC1' })).captureIntervalMinutes, 30);
    await assert.rejects(camosServer.setCaptureSchedule('AIC1', 7), /minutes must be one of/);
    const before = state.calls.length;
    const status = await camosServer.getStatus('AIC1');
    assert.equal(status.online, true);
    assert.equal(status.fw, '0.4.0');
    assert.equal(state.calls.length, before);
    const later = new Date(Date.now() + camosServer.OFFLINE_AFTER_MS + 60000);
    assert.equal((await camosServer.getStatus('AIC1', later)).online, false);
    assert.equal(await camosServer.getStatus('NOPE'), null);
});

test('a camera CamOS no longer gives us is marked, and the capture job leaves it alone', async () => {
    const owner = await createUser({ email: 'gone@example.test' });
    await createCamera(owner, { deviceSerial: 'OTHER', platform: 'camosServer', captureIntervalMinutes: 30, status: 1 });
    assert.equal(await camosServer.snapshot('OTHER'), null);
    const marked = await Camera.findOne({ deviceSerial: 'OTHER' }).lean();
    assert.ok(marked.device.deactivatedAt);
    assert.equal(marked.status, 0);
    const { autoCaptureDueCameras } = require('../src/cron/captureJob');
    const before = state.calls.length;
    const result = await autoCaptureDueCameras();
    assert.equal(result.cameras, 0);
    assert.equal(state.calls.length, before);
});

test('the capture job polls cameras of a CamOS server too', async () => {
    const owner = await createUser({ email: 'owner2@example.com' });
    await createCamera(owner, { deviceSerial: 'AIC9', platform: 'camosServer', captureIntervalMinutes: 30 });
    const { autoCaptureDueCameras } = require('../src/cron/captureJob');
    // An EZVIZ camera due at the same time goes through the other pool
    await createCamera(owner, { deviceSerial: 'EZ9', captureIntervalMinutes: 30 });
    const result = await autoCaptureDueCameras();
    assert.equal(result.cameras, 2);
    assert.ok(state.calls.some((c) => c.path === '/openapi/v1/devices/AIC9/capture'));
});

test('GET /api/cameras/:serial/live hands a viewer the HLS address of a CamOS server camera, and maps CamOS errors', async () => {
    const { request, json, createUser, createCamera } = require('./dbHelpers');
    const owner = await createUser({ email: 'live-owner@example.test', plan: 'pro' });
    await createCamera(owner, { deviceSerial: 'AIC5', platform: 'camosServer', status: 1 });
    const live = await request('/api/cameras/AIC5/live', { as: owner }).then(json);
    assert.equal(live.status, 200, JSON.stringify(live.body));
    assert.equal(live.body.platform, 'camosServer');
    assert.equal(live.body.hls.url, 'https://ams.example/CamOS/streams/s.m3u8');
    assert.equal(live.body.playToken, 'pt_abc');
    // A stranger gets nothing, and never reaches CamOS
    const stranger = await createUser({ email: 'live-stranger@example.test' });
    const before = state.calls.length;
    assert.equal((await request('/api/cameras/AIC5/live', { as: stranger }).then(json)).status, 404);
    assert.equal(state.calls.length, before);
    // CamOS refusing the serial (another tenant's): 403 with our message, not a server error
    await createCamera(owner, { deviceSerial: 'OTHER', platform: 'camosServer', status: 1 });
    const refused = await request('/api/cameras/OTHER/live', { as: owner }).then(json);
    assert.equal(refused.status, 403);
    assert.equal(refused.body.code, 'FORBIDDEN');
});
