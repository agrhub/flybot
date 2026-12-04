const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
require('./isolation');
const { grabFrame, readOneFrame, ffmpegArgs } = require('../src/services/ezvizStreamFrame');
const { jpegSize } = require('../src/services/imageQuality');

/** A minimal baseline JPEG header: SOI, APP0, SOF0 with the given size, EOI. */
function fakeJpeg(width, height) {
    const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
    const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03,
        0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
    return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])]);
}

/** A spawn stand-in: writes `stdout` and exits with `code` (or never exits when code is null). */
function fakeSpawn({ stdout = Buffer.alloc(0), code = 0, stderr = '' } = {}, calls = []) {
    return (cmd, args) => {
        calls.push({ cmd, args });
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => { child.killed = true; };
        setImmediate(() => {
            if (stdout.length) child.stdout.emit('data', stdout);
            if (stderr) child.stderr.emit('data', Buffer.from(stderr));
            if (code !== null) child.emit('close', code);
        });
        return child;
    };
}

test('the fake frame is a JPEG of the given size', () => {
    assert.deepEqual(jpegSize(fakeJpeg(2304, 1296)), { width: 2304, height: 1296 });
    assert.equal(jpegSize(Buffer.from('not a jpeg')), null);
    assert.equal(jpegSize(null), null);
});

test('ffmpeg reads one frame of the stream as a JPEG on stdout', () => {
    const args = ffmpegArgs('https://example.test/live.m3u8', 25000);
    assert.ok(args.includes('https://example.test/live.m3u8'));
    assert.deepEqual(args.slice(args.indexOf('-frames:v'), args.indexOf('-frames:v') + 2), ['-frames:v', '1']);
    assert.equal(args.at(-1), 'pipe:1');
    assert.equal(args[args.indexOf('-rw_timeout') + 1], '25000000');
});

test('grabFrame asks for the H.265 main stream and returns the frame and its size', async () => {
    const asked = [];
    const calls = [];
    const frame = await grabFrame('BE1', {
        liveAddress: async (opts) => { asked.push(opts); return { responseData: { code: '200', data: { url: 'https://x.test/a.m3u8' } } }; },
        spawnFn: fakeSpawn({ stdout: fakeJpeg(2304, 1296) }, calls),
        ffmpegPath: '/usr/bin/ffmpeg', timeoutMs: 5000
    });
    assert.equal(asked[0].protocol, 2);
    assert.equal(asked[0].quality, 1);
    assert.equal(asked[0].supportH265, 1, 'without H.265 the cloud transcodes the stream to 512 x 288');
    assert.equal(calls[0].cmd, '/usr/bin/ffmpeg');
    assert.equal(frame.width, 2304);
    assert.equal(frame.height, 1296);
    assert.equal(frame.source, 'stream');
});

test('grabFrame fails on a refused live address, an ffmpeg error or no image', async () => {
    await assert.rejects(grabFrame('BE1', { liveAddress: async () => ({ responseData: { code: '20007', msg: 'offline' } }) }), /20007/);
    const ok = async () => ({ responseData: { code: '200', data: { url: 'https://x.test/a.m3u8' } } });
    await assert.rejects(grabFrame('BE1', { liveAddress: ok, spawnFn: fakeSpawn({ code: 1, stderr: 'Decoder not found' }) }), /Decoder not found/);
    await assert.rejects(grabFrame('BE1', { liveAddress: ok, spawnFn: fakeSpawn({ code: 0 }) }), /no image/);
});

test('readOneFrame gives up when ffmpeg hangs', async () => {
    await assert.rejects(readOneFrame('https://x.test/a.m3u8', { timeoutMs: 10, spawnFn: fakeSpawn({ code: null }) }), /no frame/);
});
