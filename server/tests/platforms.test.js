const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

process.env.IOT_ENDPOINT = 'a38gtest-ats.iot.ap-southeast-2.amazonaws.com';
process.env.KVS_VIEWER_ROLE_ARN = 'arn:aws:iam::123456789012:role/flybot-kvs-viewer';

const { models, startDb, stopDb, clearDb, createUser, createCamera, request } = require('./dbHelpers');
const env = require('../src/config/env');
const platforms = require('../src/platforms');
const aws = require('../src/platforms/aws');
const camos = require('../src/platforms/camos');
const kinesis = require('../src/platforms/kinesis');
const ezviz = require('../src/platforms/ezviz');
const ezvizService = require('../src/services/ezvizService');
const { captureAndSaveSnapshot, autoCaptureDueCameras } = require('../src/cron/captureJob');

before(startDb);
after(stopDb);
beforeEach(clearDb);

/** A fake AWS client: records every command and answers from `answers` by command name. */
function fakeClient(answers = {}) {
    const calls = [];
    return {
        calls,
        async send(command) {
            const name = aws.commandName(command);
            calls.push({ name, input: command.input });
            const answer = answers[name];
            if (answer instanceof Error) throw answer;
            return typeof answer === 'function' ? answer(command.input) : (answer ?? {});
        }
    };
}
const shadowPayload = (state) => ({ payload: Buffer.from(JSON.stringify({ state })) });
/** Wait until the fake client has seen at least n commands. */
async function untilCalls(client, n, ms = 3000) {
    const until = Date.now() + ms;
    while (client.calls.length < n && Date.now() < until) await new Promise(r => setTimeout(r, 10));
}

test('every platform implements the same interface, and cameras default to ezviz', () => {
    for (const name of platforms.PLATFORMS) {
        const adapter = platforms.get(name);
        for (const fn of platforms.INTERFACE) assert.equal(typeof adapter[fn], 'function', `${name}.${fn}`);
        assert.equal(adapter.PLATFORM, name);
    }
    assert.equal(platforms.platformOf({}), 'ezviz');
    assert.equal(platforms.platformOf({ platform: 'camos' }), 'camos');
    assert.equal(platforms.platformOf({ platform: 'nope' }), 'ezviz');
    assert.throws(() => platforms.get('nope'), /Unknown camera platform/);
});

test('ezviz: the adapter wraps the EZVIZ service as before (no image = null, schedule in FlyBot)', async () => {
    const owner = await createUser({ role: 'manager' });
    await createCamera(owner, { deviceSerial: 'EZ1', status: 1 });
    assert.equal(await (await platforms.forSerial('EZ1')).PLATFORM, 'ezviz');
    assert.equal(await (await platforms.forSerial('UNKNOWN')).PLATFORM, 'ezviz', 'an unknown serial still goes to EZVIZ');
    // dbHelpers stubs captureDevice as "device offline"
    assert.equal(await ezviz.snapshot('EZ1'), null);
    assert.equal(await captureAndSaveSnapshot('EZ1'), null);
    const original = ezvizService.captureDevice;
    ezvizService.captureDevice = async () => ({ code: '200', data: { picUrl: 'http://127.0.0.1:9/pic.jpg' } });
    try {
        // The download is attempted from the pic link (refused here: nothing listens on port 9)
        await assert.rejects(ezviz.snapshot('EZ1'));
    } finally {
        ezvizService.captureDevice = original;
    }
    const schedule = await ezviz.setCaptureSchedule('EZ1', 60);
    assert.deepEqual(schedule, { platform: 'ezviz', minutes: 60, applied: 'flybot' });
    assert.equal((await models.Camera.findOne({ deviceSerial: 'EZ1' })).captureIntervalMinutes, 60);
    await assert.rejects(ezviz.setCaptureSchedule('EZ1', 7), /one of/);
    const status = await ezviz.getStatus('EZ1');
    assert.equal(status.online, true);
    assert.equal(status.power.mode, 'powered');
});

test('ezviz: EZVIZ_CAPTURE_SOURCE=stream takes a main-stream frame, and the capture API when it fails', async () => {
    const owner = await createUser({ role: 'manager' });
    await createCamera(owner, { deviceSerial: 'EZ2', status: 1, validateCode: 'ABCDEF' });
    const streamFrame = require('../src/services/ezvizStreamFrame');
    const saved = { source: env.EZVIZ_CAPTURE_SOURCE, grab: streamFrame.grabFrame, capture: ezvizService.captureDevice };
    const asked = [];
    let captureCalls = 0;
    ezvizService.captureDevice = async () => { captureCalls++; return { code: '20007', msg: 'offline' }; };
    try {
        env.EZVIZ_CAPTURE_SOURCE = 'stream';
        streamFrame.grabFrame = async (serial, opts) => {
            asked.push({ serial, code: opts.code });
            return { buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), width: 2304, height: 1296, source: 'stream' };
        };
        const shot = await ezviz.snapshot('EZ2');
        assert.equal(shot.source, 'stream');
        assert.equal(shot.width, 2304);
        assert.equal(shot.picUrl, null);
        assert.deepEqual(asked, [{ serial: 'EZ2', code: 'ABCDEF' }], 'the camera verification code reaches the live address');
        assert.equal(captureCalls, 0);

        streamFrame.grabFrame = async () => { throw new Error('ffmpeg: no frame'); };
        assert.equal(await ezviz.snapshot('EZ2'), null, 'the capture API answered "offline"');
        assert.equal(captureCalls, 1, 'a failed stream frame falls back to the capture API');

        env.EZVIZ_CAPTURE_SOURCE = 'capture';
        streamFrame.grabFrame = async () => { throw new Error('must not be called'); };
        assert.equal(await ezviz.snapshot('EZ2'), null);
        assert.equal(captureCalls, 2, 'the default stays the capture API');
    } finally {
        env.EZVIZ_CAPTURE_SOURCE = saved.source;
        streamFrame.grabFrame = saved.grab;
        ezvizService.captureDevice = saved.capture;
    }
});

test('camos: shadow and RPC go through the IoT data plane; snapshot waits for the device upload', async () => {
    const owner = await createUser({ role: 'manager' });
    await createCamera(owner, { deviceSerial: 'ESP1', platform: 'camos', status: 1, device: { lastSeenAt: new Date(), tokenHash: 'x' } });
    const iot = fakeClient({
        GetThingShadowCommand: shadowPayload({ reported: { capture: { intervalMin: 30 }, power: { mode: 'battery' } } }),
        UpdateThingShadowCommand: (input) => shadowPayload(JSON.parse(input.payload.toString()).state)
    });
    aws.setClient('iotData', iot);
    try {
        const shadow = await camos.getShadow('ESP1');
        assert.equal(shadow.reported.power.mode, 'battery');
        assert.equal(iot.calls[0].input.thingName, 'ESP1');

        const schedule = await camos.setCaptureSchedule('ESP1', 60);
        assert.equal(schedule.applied, 'shadow');
        const update = iot.calls.find(c => c.name === 'UpdateThingShadowCommand');
        assert.deepEqual(JSON.parse(update.input.payload.toString()), { state: { desired: { capture: { intervalMin: 60 } } } });
        const cam = await models.Camera.findOne({ deviceSerial: 'ESP1' }).lean();
        assert.equal(cam.captureIntervalMinutes, 60);
        assert.deepEqual(cam.device.shadow.desired, { capture: { intervalMin: 60 } });
        // The firmware reads camos/<serial>/shadow/desired: the whole desired document, retained, with a version
        const toCamera = iot.calls.find(c => c.name === 'PublishCommand' && c.input.topic === 'camos/ESP1/shadow/desired');
        assert.equal(toCamera.input.retain, true);
        const desiredDoc = JSON.parse(toCamera.input.payload.toString());
        assert.deepEqual(desiredDoc.capture, { intervalMin: 60 });
        assert.ok(Number.isInteger(desiredDoc.version));

        // RPC without waiting: published on camos/<serial>/rpc/req
        const sent = await camos.rpc('ESP1', 'reboot');
        assert.equal(sent.sent, true);
        const publish = iot.calls.find(c => c.name === 'PublishCommand' && c.input.topic.endsWith('/rpc/req'));
        assert.equal(publish.input.topic, 'camos/ESP1/rpc/req');
        const body = JSON.parse(publish.input.payload.toString());
        assert.equal(body.method, 'reboot');
        assert.equal(body.v, 1);

        // RPC with waiting: the answer on rpc/res resolves it
        const waiting = camos.rpc('ESP1', 'gps.fix', {}, { wait: true, timeoutMs: 2000 });
        const req = JSON.parse(iot.calls.at(-1).input.payload.toString());
        await camos.handleMessage('camos/ESP1/rpc/res', { v: 1, id: req.id, ok: true, result: { lat: 10.9 } });
        assert.deepEqual(await waiting, { ok: true, result: { lat: 10.9 }, error: null });
        await assert.rejects(camos.rpc('ESP1', 'reboot', {}, { wait: true, timeoutMs: 30 }), /did not answer/);

        // snapshot: snapshot.now is published, then the device API's upload resolves it
        const published = iot.calls.length;
        const shot = camos.snapshot('ESP1', { timeoutMs: 2000 });
        await untilCalls(iot, published + 1);
        const last = JSON.parse(iot.calls.at(-1).input.payload.toString());
        assert.equal(last.method, 'snapshot.now');
        const doc = { _id: 'fake', deviceSerial: 'ESP1' };
        assert.equal(camos.snapshotArrived('ESP1', doc), true);
        assert.deepEqual(await shot, { snapshot: doc });
        assert.equal(camos.snapshotArrived('ESP1', doc), false, 'nobody waiting');
        // Through the capture pipeline the stored snapshot is returned as is
        const n2 = iot.calls.length;
        const shot2 = captureAndSaveSnapshot('ESP1');
        await untilCalls(iot, n2 + 1);
        camos.snapshotArrived('ESP1', doc);
        assert.equal(await shot2, doc);

        // A sleeping camera: nothing published, the request is left in the shadow
        await models.Camera.updateOne({ deviceSerial: 'ESP1' }, { $set: { 'device.sleeping': true, 'device.wakeAt': new Date(Date.now() + 3600 * 1000) } });
        const before = iot.calls.length;
        assert.equal(await camos.snapshot('ESP1', { timeoutMs: 50 }), null);
        const desired = JSON.parse(iot.calls.filter(c => c.name === 'UpdateThingShadowCommand').at(-1).input.payload.toString()).state.desired;
        assert.ok(desired.capture.requestNow > 0);
        assert.equal(iot.calls.slice(before).some(c => c.name === 'PublishCommand' && c.input.topic.endsWith('/rpc/req')), false, 'no RPC to a sleeping camera');
        const status = await camos.getStatus('ESP1');
        assert.equal(status.online, false);
        assert.equal(status.sleeping, true);
        assert.ok(status.nextWakeAt instanceof Date);
    } finally {
        aws.setClient('iotData', null);
    }
});

test('camos: a slow charge and the power level (0.9.2) are kept; unknown values are not', () => {
    const f = camos.deviceFieldsOf({ battery: { mv: 3790, pct: 47, charging: true, charge: 'slow', solarMv: 3900 }, power: { mode: 'auto', level: 'eco' } });
    assert.deepEqual(f['device.battery'], { mv: 3790, pct: 47, charging: true, charge: 'slow', solarMv: 3900 });
    assert.deepEqual(f['device.power'], { mode: 'auto', level: 'eco' });
    const odd = camos.deviceFieldsOf({ battery: { pct: 50, charge: 'fast' }, power: { mode: 'battery', level: 'turbo' } });
    assert.deepEqual(odd['device.battery'], { pct: 50 });
    assert.deepEqual(odd['device.power'], { mode: 'battery' });
});

test('camos: the position in a gps.fix answer nobody waits for becomes the camera location', async () => {
    const owner = await createUser({ role: 'manager' });
    await createCamera(owner, { deviceSerial: 'ESP3', platform: 'camos', status: 1, device: { thingName: 'ESP3' } });
    await camos.handleMessage('camos/ESP3/rpc/res', { v: 1, id: 'late-answer', ok: true, result: { location: { lat: 10.5, lng: 106.5, fixAt: '2026-10-24T05:40:00Z', source: 'cell', accuracyM: 550 }, sats: 0 } });
    const cam = await models.Camera.findOne({ deviceSerial: 'ESP3' }).lean();
    assert.deepEqual(cam.device.location, { lat: 10.5, lng: 106.5, fixAt: new Date('2026-10-24T05:40:00Z'), source: 'cell', accuracyM: 550 });
    await camos.handleMessage('camos/ESP3/rpc/res', { v: 1, id: 'failed', ok: false, error: { code: 'TIMEOUT' } });
    assert.equal((await models.Camera.findOne({ deviceSerial: 'ESP3' }).lean()).device.location.lat, 10.5);
});

test('camos: a disconnect during a GPS fix (4G radio off) is not an outage; the fix answer ends it', async () => {
    const owner = await createUser({ role: 'manager' });
    const until = new Date(Date.now() + 6 * 60 * 1000);
    await createCamera(owner, { deviceSerial: 'ESP4', platform: 'camos', status: 1, device: { thingName: 'ESP4', lastSeenAt: new Date(), locatingUntil: until, locatingRpcId: 'fix-1' } });
    const r = await camos.handleMessage('$aws/events/presence/disconnected/ESP4', { clientId: 'ESP4', disconnectReason: 'MQTT_KEEP_ALIVE_TIMEOUT' });
    assert.equal(r.locating, true);
    let cam = await models.Camera.findOne({ deviceSerial: 'ESP4' }).lean();
    assert.equal(cam.status, 1, 'still online while it takes the fix');
    assert.equal((await camos.getStatus('ESP4')).locating, true);
    assert.equal(await models.Notification.countDocuments({ type: 'camera_offline' }), 0);
    // Back, and the answer without a position (no fix): locating ends
    await camos.handleMessage('camos/ESP4/rpc/res', { v: 1, id: 'fix-1', ok: false, error: { code: 'TIMEOUT' } });
    cam = await models.Camera.findOne({ deviceSerial: 'ESP4' }).lean();
    assert.equal(cam.device.locatingUntil, undefined);
    assert.equal((await camos.getStatus('ESP4')).locating, false);
    // A disconnect now is an outage again
    await camos.handleMessage('$aws/events/presence/disconnected/ESP4', { clientId: 'ESP4', disconnectReason: 'CONNECTION_LOST' });
    assert.equal((await models.Camera.findOne({ deviceSerial: 'ESP4' }).lean()).status, 0);

    // A fix the camera starts itself announces the window; its end clears it
    await camos.handleMessage('camos/ESP4/event', { v: 1, type: 'gps_fix', state: 'started', seconds: 300 });
    cam = await models.Camera.findOne({ deviceSerial: 'ESP4' }).lean();
    assert.ok(new Date(cam.device.locatingUntil) > new Date(Date.now() + 380 * 1000));
    await camos.handleMessage('camos/ESP4/event', { v: 1, type: 'gps_fix', state: 'done' });
    assert.equal((await models.Camera.findOne({ deviceSerial: 'ESP4' }).lean()).device.locatingUntil, undefined);
});

test('camos: a critical cell with no charge warns who sees the camera, and shows until the camera charges', async () => {
    const owner = await createUser({ role: 'manager' });
    await createCamera(owner, { deviceSerial: 'ESP5', deviceName: 'Vĩnh Long', platform: 'camos', status: 1, device: { thingName: 'ESP5', lastSeenAt: new Date() } });
    const waitFor = async (check) => { for (let i = 0; i < 60 && !(await check()); i++) await new Promise(r => setTimeout(r, 50)); };
    // Low but not critical, or critical while charging: kept, nobody is warned
    await camos.handleMessage('camos/ESP5/event', { v: 1, type: 'low_power', voltage: 3.45, percent: 12, charging: false, critical: false });
    await camos.handleMessage('camos/ESP5/event', { v: 1, type: 'low_power', voltage: 3.2, percent: 0, charging: true, critical: true });
    assert.equal((await camos.getStatus('ESP5')).lowPower, null);
    // Critical, no charge, about to sleep an hour at a time: the owner is told once
    await camos.handleMessage('camos/ESP5/event', { v: 1, type: 'low_power', voltage: 2.104, percent: 0, charging: false, critical: true, sleepS: 3600 });
    await waitFor(() => models.Notification.exists({ type: 'battery_critical' }));
    const notice = await models.Notification.findOne({ type: 'battery_critical' }).lean();
    assert.equal(String(notice.userId), String(owner._id));
    assert.equal(notice.severity, 'critical');
    assert.deepEqual(notice.params, { camera: 'Vĩnh Long', voltage: '2.10', percent: 0, hours: 1 });
    await camos.handleMessage('camos/ESP5/event', { v: 1, type: 'low_power', voltage: 2.1, percent: 0, charging: false, critical: true, sleepS: 3600 });
    await new Promise(r => setTimeout(r, 200));
    assert.equal(await models.Notification.countDocuments({ type: 'battery_critical' }), 1, 'once in 6 hours');
    const lowPower = (await camos.getStatus('ESP5')).lowPower;
    assert.equal(lowPower.voltage, 2.1, "the latest report");
    assert.equal(lowPower.sleepS, 3600);
    // Charging again: the warning goes
    await camos.handleMessage('camos/ESP5/state', { v: 1, online: true, battery: { mv: 3600, pct: 5, charging: true } });
    assert.equal((await camos.getStatus('ESP5')).lowPower, null);
});

test('camos: messages from the camera update its status, power, battery and sleep (MQTT or IoT rule)', async () => {
    const owner = await createUser({ role: 'manager' });
    await createCamera(owner, { deviceSerial: 'ESP2', platform: 'camos', status: 0, device: { thingName: 'ESP2' } });
    const r1 = await camos.handleMessage('camos/ESP2/state', Buffer.from(JSON.stringify({ v: 1, online: true, fw: '0.1.0', net: { type: '4g', rssi: -70 }, gps: { lat: 10.97, lon: 106.49, fix: true }, battery: { mv: 3900, pct: 72, charging: true }, power: { mode: 'battery' } })));
    assert.equal(r1.online, true);
    let cam = await models.Camera.findOne({ deviceSerial: 'ESP2' }).lean();
    assert.equal(cam.status, 1);
    assert.equal(cam.device.fw, '0.1.0');
    assert.equal(cam.device.net, '4g');
    assert.equal(cam.device.rssi, -70);
    assert.deepEqual(cam.device.location, { lat: 10.97, lng: 106.49 });
    assert.deepEqual(cam.device.battery, { mv: 3900, pct: 72, charging: true });
    assert.equal(cam.device.power.mode, 'battery');
    assert.equal((await camos.getStatus('ESP2')).online, true);

    const wakeAt = Date.now() + 30 * 60 * 1000;
    const r2 = await camos.handleMessage('camos/ESP2/event', { v: 1, type: 'goodbye', sleeping: true, wakeAt });
    assert.equal(r2.type, 'goodbye');
    const status = await camos.getStatus('ESP2');
    assert.equal(status.sleeping, true);
    assert.equal(status.online, false);
    assert.equal(new Date(status.wakeAt).getTime(), wakeAt);
    assert.equal(new Date(status.nextWakeAt).getTime(), wakeAt);

    // Lifecycle events and the reported shadow
    await camos.handleMessage('$aws/events/presence/connected/ESP2', { clientId: 'ESP2' });
    cam = await models.Camera.findOne({ deviceSerial: 'ESP2' }).lean();
    assert.equal(cam.status, 1);
    assert.equal(cam.device.sleeping, false);
    const r3 = await camos.handleMessage('$aws/things/ESP2/shadow/update/accepted', { state: { reported: { capture: { intervalMin: 120 }, power: { mode: 'powered' }, live: { requested: false }, kvs: { channelName: 'cam-ESP2' } } } });
    assert.equal(r3.kind, 'shadow');
    cam = await models.Camera.findOne({ deviceSerial: 'ESP2' }).lean();
    assert.equal(cam.captureIntervalMinutes, 120);
    assert.equal(cam.device.power.mode, 'powered');
    assert.equal(cam.device.liveRequested, false);
    assert.equal(cam.device.shadow.reported.kvs.channelName, 'cam-ESP2');
    await camos.handleMessage('$aws/events/presence/disconnected/ESP2', {});
    assert.equal((await models.Camera.findOne({ deviceSerial: 'ESP2' }).lean()).status, 0);

    assert.equal(await camos.handleMessage('other/topic', {}), null);
    assert.equal((await camos.handleMessage('camos/NOPE/state', 'not json')).ignored, 'bad payload');
    assert.equal((await camos.handleMessage('$aws/events/presence/connected/UNKNOWN', {})).ignored, 'unknown camera');
    // EZVIZ cameras are never touched by IoT messages
    await createCamera(owner, { deviceSerial: 'EZ9', status: 1 });
    await camos.handleMessage('camos/EZ9/state', { online: false });
    assert.equal((await models.Camera.findOne({ deviceSerial: 'EZ9' }).lean()).status, 1);
});

test('camos: the snapshot timeline is its playback, and the capture cron leaves CamOS cameras alone', async () => {
    const owner = await createUser({ role: 'manager' });
    await createCamera(owner, { deviceSerial: 'ESP3', platform: 'camos', status: 1, lastCaptureAt: null });
    await createCamera(owner, { deviceSerial: 'EZ3', status: 1, lastCaptureAt: null });
    await models.Snapshot.create({ deviceSerial: 'ESP3', imageUrl: 'x', s3Key: 'snapshots/ESP3/a.jpg', aiProcessed: true, aiResults: { summary: { fruit_fly: 4 } }, trigger: 'schedule' });
    const timeline = await camos.playback('ESP3', {});
    assert.equal(timeline.kind, 'snapshots');
    assert.equal(timeline.items.length, 1);
    assert.equal(timeline.items[0].count, 4);
    assert.equal(timeline.items[0].imageKey, 'snapshots/ESP3/a.jpg');

    const run = await autoCaptureDueCameras();
    assert.equal(run.cameras, 1, 'only the EZVIZ camera was due');
    assert.equal((await models.Camera.findOne({ deviceSerial: 'ESP3' }).lean()).lastCaptureAt, null);
    assert.ok((await models.Camera.findOne({ deviceSerial: 'EZ3' }).lean()).lastCaptureAt);
});

test('kinesis: one channel per camera, viewer config with 15-minute credentials from the viewer role', async () => {
    const owner = await createUser({ role: 'manager' });
    await createCamera(owner, { deviceSerial: 'ESP4', platform: 'camos', status: 1, device: { lastSeenAt: new Date(), power: { mode: 'powered' } } });
    const notFound = Object.assign(new Error('no such channel'), { name: 'ResourceNotFoundException' });
    const kv = fakeClient({
        DescribeSignalingChannelCommand: notFound,
        CreateSignalingChannelCommand: { ChannelARN: 'arn:aws:kinesisvideo:ap-southeast-2:123:channel/cam-ESP4/1' },
        GetSignalingChannelEndpointCommand: { ResourceEndpointList: [{ Protocol: 'WSS', ResourceEndpoint: 'wss://v-abc.kinesisvideo.ap-southeast-2.amazonaws.com' }, { Protocol: 'HTTPS', ResourceEndpoint: 'https://r-abc.kinesisvideo.ap-southeast-2.amazonaws.com' }] }
    });
    const sts = fakeClient({
        AssumeRoleCommand: { Credentials: { AccessKeyId: 'ASIAXYZ', SecretAccessKey: 'secret', SessionToken: 'tok', Expiration: new Date(Date.now() + 900 * 1000) } }
    });
    const iot = fakeClient({ UpdateThingShadowCommand: shadowPayload({ desired: {} }) });
    aws.setClient('kinesisVideo', kv);
    aws.setClient('sts', sts);
    aws.setClient('iotData', iot);
    try {
        const channel = await kinesis.ensureChannel('ESP4');
        assert.deepEqual(channel, { channelName: 'cam-ESP4', channelArn: 'arn:aws:kinesisvideo:ap-southeast-2:123:channel/cam-ESP4/1', created: true });
        assert.equal(kv.calls.map(c => c.name).join(','), 'DescribeSignalingChannelCommand,CreateSignalingChannelCommand');
        // Stored on the camera: the next call does not ask KVS again
        assert.equal((await kinesis.ensureChannel('ESP4')).created, false);
        assert.equal(kv.calls.length, 2);

        const session = await camos.liveSession('ESP4', { user: { id: String(owner._id) }, minutes: 5 });
        assert.equal(session.platform, 'kinesis');
        assert.equal(session.channelName, 'cam-ESP4');
        assert.equal(session.region, env.AWS_REGION);
        assert.equal(session.signalingEndpoints.WSS, 'wss://v-abc.kinesisvideo.ap-southeast-2.amazonaws.com');
        assert.match(session.iceServers[0].urls, /^stun:stun\.kinesisvideo\./);
        assert.match(session.clientId, /^viewer-/);
        assert.equal(session.credentials.accessKeyId, 'ASIAXYZ');
        assert.ok(session.expiresAt);
        const assume = sts.calls.find(c => c.name === 'AssumeRoleCommand');
        assert.equal(assume.input.DurationSeconds, 900);
        assert.match(assume.input.Policy, /cam-ESP4/);
        // The camera is awake and powered: live.start was sent and live.requested written to the shadow
        assert.equal(session.live.sent, true);
        assert.equal(JSON.parse(iot.calls.find(c => c.name === 'PublishCommand' && c.input.topic.endsWith('/rpc/req')).input.payload.toString()).method, 'live.start');
        assert.deepEqual(JSON.parse(iot.calls.find(c => c.name === 'UpdateThingShadowCommand').input.payload.toString()).state.desired.live, { requested: true, minutes: 5 });
        assert.equal((await models.Camera.findOne({ deviceSerial: 'ESP4' }).lean()).device.liveRequested, true);

        // Without the viewer role nothing is handed out
        const role = env.KVS_VIEWER_ROLE_ARN;
        env.KVS_VIEWER_ROLE_ARN = '';
        await assert.rejects(kinesis.liveSession('ESP4', {}), (err) => err.code === 'LIVE_NOT_CONFIGURED' && err.status === 503);
        env.KVS_VIEWER_ROLE_ARN = role;
    } finally {
        aws.setClient('kinesisVideo', null);
        aws.setClient('sts', null);
        aws.setClient('iotData', null);
    }
});

test('camos: a camera that reports no cloud live view gets no viewer session, and its local page when it has one', async () => {
    const owner = await createUser({ role: 'manager' });
    await createCamera(owner, {
        deviceSerial: 'ESPF85B1000001', platform: 'camos', status: 1,
        device: { lastSeenAt: new Date(), fw: '0.4.2', power: { mode: 'powered' }, shadow: { reported: { live: { supported: false, requested: false } } } }
    });
    const kv = fakeClient({});
    const iot = fakeClient({});
    aws.setClient('kinesisVideo', kv);
    aws.setClient('iotData', iot);
    try {
        const session = await camos.liveSession('ESPF85B1000001', { user: { id: String(owner._id) }, minutes: 5 });
        assert.equal(session.supported, false);
        assert.equal(session.localUrl, 'http://flybot-000001.local/');
        assert.equal(session.credentials, undefined, 'no viewer credentials');
        assert.equal(kv.calls.length, 0, 'KVS not asked');
        assert.equal(iot.calls.length, 0, 'no live request to the camera');
        assert.equal((await camos.getStatus('ESPF85B1000001')).liveSupported, false);
    } finally {
        aws.setClient('kinesisVideo', null);
        aws.setClient('iotData', null);
    }

    // Cameras that never report live.supported keep live view (AMB82), and only ESP firmware 0.4.1+ has a local name
    await createCamera(owner, { deviceSerial: 'AIC54F2000001', platform: 'camos', status: 1, device: { fw: '1.2.0' } });
    assert.equal((await camos.getStatus('AIC54F2000001')).liveSupported, true);
    assert.equal(camos.localConsoleUrl('AIC54F2000001', '1.2.0'), null);
    assert.equal(camos.localConsoleUrl('ESP32S3-0A1B2C', '0.4.0'), null);
    assert.equal(camos.localConsoleUrl('ESP32S3-0A1B2C', '0.4.1'), 'http://flybot-0a1b2c.local/');
    assert.equal(camos.localConsoleUrl('ESP32S3-0A1B2C', '0.10.0'), 'http://flybot-0a1b2c.local/');
    assert.equal(camos.localConsoleUrl('ESP32S3-0A1B2C', null), null);
});

test('camos: a camera without live credentials gets the credential provider and role alias once, through the shadow', async () => {
    const owner = await createUser({ role: 'manager' });
    await createCamera(owner, { deviceSerial: 'ESPLIVE00001', platform: 'camos', status: 1, device: { thingName: 'ESPLIVE00001', kvsChannelName: 'cam-ESPLIVE00001' } });
    const iot = fakeClient({ UpdateThingShadowCommand: shadowPayload({ desired: {} }) });
    aws.setClient('iotData', iot);
    const saved = { host: env.IOT_CREDENTIALS_ENDPOINT, alias: env.IOT_ROLE_ALIAS };
    try {
        env.IOT_CREDENTIALS_ENDPOINT = '';
        env.IOT_ROLE_ALIAS = '';
        await camos.handleMessage('camos/ESPLIVE00001/shadow/reported', { live: { supported: false } });
        assert.equal(iot.calls.filter(c => c.name === 'UpdateThingShadowCommand').length, 0, 'nothing to offer without them');
        assert.equal(camos.liveCredentials(), null);

        env.IOT_CREDENTIALS_ENDPOINT = 'abc.credentials.iot.ap-southeast-2.amazonaws.com';
        env.IOT_ROLE_ALIAS = 'flybot-camera-kvs-test';
        assert.deepEqual(camos.liveCredentials(), { credentialsEndpoint: 'abc.credentials.iot.ap-southeast-2.amazonaws.com', roleAlias: 'flybot-camera-kvs-test' });
        await camos.handleMessage('camos/ESPLIVE00001/shadow/reported', { live: { supported: false } });
        const updates = iot.calls.filter(c => c.name === 'UpdateThingShadowCommand');
        assert.equal(updates.length, 1);
        assert.deepEqual(JSON.parse(updates[0].input.payload.toString()).state.desired.kvs, {
            region: env.AWS_REGION, channelName: 'cam-ESPLIVE00001',
            credentialsEndpoint: 'abc.credentials.iot.ap-southeast-2.amazonaws.com', roleAlias: 'flybot-camera-kvs-test'
        });
        // Once per alias, and never to a camera that already streams
        await camos.handleMessage('camos/ESPLIVE00001/shadow/reported', { live: { supported: false } });
        await camos.handleMessage('$aws/things/ESPLIVE00001/shadow/update/accepted', { state: { reported: { live: { supported: true } } } });
        assert.equal(iot.calls.filter(c => c.name === 'UpdateThingShadowCommand').length, 1);
    } finally {
        env.IOT_CREDENTIALS_ENDPOINT = saved.host;
        env.IOT_ROLE_ALIAS = saved.alias;
        aws.setClient('iotData', null);
    }
});

test('camos: a live request is reset in the desired settings once the camera has taken it', async () => {
    const owner = await createUser({ role: 'manager' });
    await createCamera(owner, { deviceSerial: 'ESPLIVE00002', platform: 'camos', status: 1, device: { thingName: 'ESPLIVE00002', liveRequested: true, shadow: { desired: { live: { requested: true, minutes: 5 } } } } });
    const iot = fakeClient({ UpdateThingShadowCommand: shadowPayload({ desired: {} }) });
    aws.setClient('iotData', iot);
    try {
        await camos.handleMessage('camos/ESPLIVE00002/shadow/reported', { live: { supported: true, requested: false, active: false } });
        assert.equal(iot.calls.filter(c => c.name === 'UpdateThingShadowCommand').length, 0, 'not taken yet');
        // The camera applied the retained desired document at connect: it reports the request and starts the session
        await camos.handleMessage('camos/ESPLIVE00002/shadow/reported', { live: { supported: true, requested: true, active: false } });
        const updates = iot.calls.filter(c => c.name === 'UpdateThingShadowCommand');
        assert.equal(updates.length, 1);
        assert.deepEqual(JSON.parse(updates[0].input.payload.toString()).state.desired, { live: { requested: false } });
        const toCamera = iot.calls.filter(c => c.name === 'PublishCommand' && c.input.topic === 'camos/ESPLIVE00002/shadow/desired').at(-1);
        assert.equal(JSON.parse(toCamera.input.payload.toString()).live.requested, false, 'the retained document no longer asks');
        const cam = await models.Camera.findOne({ deviceSerial: 'ESPLIVE00002' }).lean();
        assert.equal(cam.device.liveRequested, false);
        await camos.handleMessage('camos/ESPLIVE00002/shadow/reported', { live: { supported: true, requested: false, active: true } });
        assert.equal(iot.calls.filter(c => c.name === 'UpdateThingShadowCommand').length, 1, 'once');
    } finally {
        aws.setClient('iotData', null);
    }
});

test('iotEvents: the WebSocket URL is SigV4-signed for iotdevicegateway, with the session token after the signature', async () => {
    const iotEvents = require('../src/platforms/iotEvents');
    const url = await iotEvents.presignUrl({
        endpoint: 'a38gtest-ats.iot.ap-southeast-2.amazonaws.com',
        region: 'ap-southeast-2',
        credentials: { accessKeyId: 'AKIATEST', secretAccessKey: 'secret', sessionToken: 'session-token' },
        now: new Date('2026-10-16T08:00:00Z')
    });
    const parsed = new URL(url);
    assert.equal(parsed.protocol, 'wss:');
    assert.equal(parsed.host, 'a38gtest-ats.iot.ap-southeast-2.amazonaws.com');
    assert.equal(parsed.pathname, '/mqtt');
    assert.equal(parsed.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
    assert.equal(parsed.searchParams.get('X-Amz-Credential'), 'AKIATEST/20261016/ap-southeast-2/iotdevicegateway/aws4_request');
    assert.equal(parsed.searchParams.get('X-Amz-SignedHeaders'), 'host');
    assert.match(parsed.searchParams.get('X-Amz-Signature'), /^[a-f0-9]{64}$/);
    assert.ok(url.endsWith('&X-Amz-Security-Token=session-token'), 'token appended last, unsigned');
    assert.equal(iotEvents.isEnabled(), true);
    const creds = { accessKeyId: 'AKIATEST', secretAccessKey: 'secret' };
    assert.equal(await iotEvents.start({ mqttModule: { connect: () => { throw new Error('not in tests'); } }, credentials: creds }).catch(e => e.message), 'not in tests', 'start connects once the URL is signed');
    iotEvents.stop();
});

test('iotEvents: subscribes in SUBSCRIBE packets of at most 8 topic filters (AWS IoT disconnects on more)', async () => {
    const iotEvents = require('../src/platforms/iotEvents');
    const { SUBSCRIPTIONS } = require('../src/platforms/camos');
    assert.deepEqual(iotEvents.subscribeBatches(['a', 'b', 'c'], 2), [['a', 'b'], ['c']]);
    const handlers = {};
    const packets = [];
    const fakeClient = {
        on: (event, fn) => { handlers[event] = fn; },
        subscribe: (topics, opts, cb) => { packets.push(topics); cb(null); },
        end: () => {}
    };
    const creds = { accessKeyId: 'AKIATEST', secretAccessKey: 'secret' };
    assert.equal(await iotEvents.start({ mqttModule: { connect: () => fakeClient }, credentials: creds }), true);
    try {
        handlers.connect();
        assert.ok(packets.length >= 2, 'the 9+ CamOS subscriptions need more than one packet');
        assert.ok(packets.every(p => p.length <= iotEvents.MAX_FILTERS_PER_SUBSCRIBE));
        assert.deepEqual(packets.flat(), SUBSCRIPTIONS, 'every topic once, in order');
    } finally {
        iotEvents.stop();
    }
});

test('camos presence: a disconnect of an older session does not set a reconnected camera offline', async () => {
    const owner = await createUser({ role: 'user', email: 'presence-order@example.test' });
    await createCamera(owner, { deviceSerial: 'ESPAB12CD34EF56', platform: 'camos', status: 0, device: { thingName: 'ESPAB12CD34EF56' } });
    const camos = require('../src/platforms/camos');
    const status = async () => (await models.Camera.findOne({ deviceSerial: 'ESPAB12CD34EF56' }).lean()).status;
    const t0 = Date.parse('2026-10-22T06:55:36Z');
    // A short power cut: the new session connects, then IoT Core drops the old one
    await camos.handleMessage('$aws/events/presence/connected/ESPAB12CD34EF56', { clientId: 'ESPAB12CD34EF56', timestamp: t0, sessionIdentifier: 'new' });
    assert.equal(await status(), 1);
    await camos.handleMessage('$aws/events/presence/disconnected/ESPAB12CD34EF56', { clientId: 'ESPAB12CD34EF56', timestamp: t0 + 1000, sessionIdentifier: 'old', disconnectReason: 'DUPLICATE_CLIENTID' });
    assert.equal(await status(), 1, 'DUPLICATE_CLIENTID: a newer session exists');
    await camos.handleMessage('$aws/events/presence/disconnected/ESPAB12CD34EF56', { clientId: 'ESPAB12CD34EF56', timestamp: t0 + 40000, sessionIdentifier: 'old', disconnectReason: 'MQTT_KEEP_ALIVE_TIMEOUT' });
    assert.equal(await status(), 1, 'the old session timing out later changes nothing');
    await camos.handleMessage('$aws/events/presence/disconnected/ESPAB12CD34EF56', { clientId: 'ESPAB12CD34EF56', timestamp: t0 + 90000, sessionIdentifier: 'new', disconnectReason: 'CONNECTION_LOST' });
    assert.equal(await status(), 0, 'the current session going away sets it offline');
});

test('camos location: a 4G cell estimate keeps its source and radius', async () => {
    const owner = await createUser({ role: 'user', email: 'cell-location@example.test' });
    await createCamera(owner, { deviceSerial: 'ESPAB12CD34EF58', platform: 'camos', status: 1, device: { thingName: 'ESPAB12CD34EF58' } });
    const location = async () => (await models.Camera.findOne({ deviceSerial: 'ESPAB12CD34EF58' }).lean()).device.location;
    await camos.handleMessage('camos/ESPAB12CD34EF58/shadow/reported', { location: { lat: 10.2, lng: 106.0, source: 'cell', accuracyM: 550.4 } });
    assert.deepEqual(await location(), { lat: 10.2, lng: 106.0, source: 'cell', accuracyM: 550 });
    await camos.handleMessage('camos/ESPAB12CD34EF58/shadow/reported', { location: { lat: 10.2, lng: 106.0, source: 'wifi', accuracyM: -1 } });
    assert.deepEqual(await location(), { lat: 10.2, lng: 106.0 }, 'unknown source and a bad radius are dropped');
});

test('camos desired: legacy keys the firmware rejects are removed, and no null reaches the camera', async () => {
    const owner = await createUser({ role: 'user', email: 'desired-legacy@example.test' });
    await createCamera(owner, { deviceSerial: 'ESPAB12CD34EF57', platform: 'camos', status: 1, device: { thingName: 'ESPAB12CD34EF57', shadow: { desired: { tz: { iana: 'Asia/Ho_Chi_Minh' }, timezone: 'Asia/Ho_Chi_Minh', video: { image: { brightness: -16, wdr: 2 } } } } } });
    const aws = require('../src/platforms/aws');
    const calls = [];
    aws.setClient('iotData', { async send(command) { calls.push({ name: aws.commandName(command), input: command.input }); return { payload: Buffer.from('{"version":7,"state":{}}') }; } });
    try {
        await require('../src/platforms/camos').updateDesired('ESPAB12CD34EF57', { motion: { sensitivity: 55 } });
        const shadow = JSON.parse(calls.find(c => c.name === 'UpdateThingShadowCommand').input.payload.toString()).state.desired;
        assert.equal(shadow.tz, null, 'AWS deletes the legacy keys');
        assert.equal(shadow.video.image.wdr, null);
        const toCamera = JSON.parse(calls.find(c => c.name === 'PublishCommand').input.payload.toString());
        assert.equal('tz' in toCamera, false, 'the camera never sees them');
        assert.equal('wdr' in toCamera.video.image, false);
        assert.equal(toCamera.video.image.brightness, -16);
        assert.equal(toCamera.motion.sensitivity, 55);
    } finally {
        aws.setClient('iotData', null);
    }
});

test('camos: a GPS fix moves the map point unless it was pinned by hand; a 4G cell estimate only fills an empty one', async () => {
    const owner = await createUser({ role: 'manager' });
    await createCamera(owner, { deviceSerial: 'ESP5', platform: 'camos', status: 1, device: { thingName: 'ESP5' } });
    const at = async () => { const c = await models.Camera.findOne({ deviceSerial: 'ESP5' }).lean(); return [c.latitude, c.longitude]; };
    await camos.handleMessage('camos/ESP5/state', { v: 1, online: true, location: { lat: 10.5, lng: 106.5, source: 'cell', accuracyM: 550 } });
    assert.deepEqual(await at(), [10.5, 106.5], 'a cell estimate fills an empty point');
    await camos.handleMessage('camos/ESP5/state', { v: 1, online: true, location: { lat: 10.6, lng: 106.6, source: 'cell', accuracyM: 900 } });
    assert.deepEqual(await at(), [10.5, 106.5], 'but does not move a placed one');
    await camos.handleMessage('camos/ESP5/rpc/res', { v: 1, id: 'x', ok: true, result: { location: { lat: 10.71, lng: 106.71, source: 'gps', accuracyM: 6 } } });
    assert.deepEqual(await at(), [10.71, 106.71], 'a GPS fix moves it');

    // Moved by hand: pinned, the next GPS fix leaves it; pinned: false hands it back to the GPS
    const moved = await request('/api/user/camera/location', { method: 'PUT', as: owner, body: { deviceSerial: 'ESP5', latitude: 10.8, longitude: 106.8 } });
    assert.equal(moved.status, 200);
    await camos.handleMessage('camos/ESP5/state', { v: 1, online: true, location: { lat: 10.72, lng: 106.72, source: 'gps', accuracyM: 5 } });
    assert.deepEqual(await at(), [10.8, 106.8]);
    assert.equal((await models.Camera.findOne({ deviceSerial: 'ESP5' }).lean()).locationPinned, true);
    await request('/api/user/camera/location', { method: 'PUT', as: owner, body: { deviceSerial: 'ESP5', latitude: 10.8, longitude: 106.8, locationAddress: 'Plot 2' } });
    assert.equal((await models.Camera.findOne({ deviceSerial: 'ESP5' }).lean()).locationAddress, 'Plot 2', 'an address edit alone changes nothing else');
    await request('/api/user/camera/location', { method: 'PUT', as: owner, body: { deviceSerial: 'ESP5', pinned: false } });
    assert.deepEqual(await at(), [10.72, 106.72], 'back to the last GPS fix');
    assert.equal((await models.Camera.findOne({ deviceSerial: 'ESP5' }).lean()).locationPinned, false);
});

test('ezviz: the cloud\'s 512 x 288 error picture (signalling timeout 405) is not a photo', () => {
    const jpeg = require('jpeg-js');
    const make = (width, height, fill) => {
        const data = Buffer.alloc(width * height * 4, 255);
        for (let y = 0; y < fill; y++) for (let x = 0; x < width; x++) { const i = (y * width + x) * 4; data[i] = data[i + 1] = data[i + 2] = 40; }
        return jpeg.encode({ data, width, height }, 90).data;
    };
    // mostly white with a little text-like black: the error picture
    assert.equal(ezviz.isErrorPlaceholder(make(512, 288, 20)), true);
    // the same size but a dark scene is a real photo, and so is a white-ish photo of another size
    assert.equal(ezviz.isErrorPlaceholder(make(512, 288, 250)), false);
    assert.equal(ezviz.isErrorPlaceholder(make(768, 432, 20)), false);
    assert.equal(ezviz.isErrorPlaceholder(Buffer.from('not a jpeg')), false);
});
