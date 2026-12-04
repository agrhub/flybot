/**
 * Simulated trap photos of the owner's demo cameras, analysed by the real vision Lambda, and the simulated daily
 * statistics built from them (four scans a day).
 *
 *   node scripts/backfill_demo_photos.js --manifest <flybot-aws>/data/synth/demo-history/manifest.json
 *        [--concurrency 6] [--limit N] [--yes]          upload, analyse, rebuild the simulated daily rows (default: dry run)
 *   node scripts/backfill_demo_photos.js --manifest ... --remove [--yes]   delete these photos, their files and the simulated daily rows
 *
 * The manifest comes from flybot-aws `eval/synth/demo_history.py` (real empty-trap photos with insects pasted in).
 * Each photo becomes a Snapshot flagged `simulated: true` and `simulation.backfill: true`, dated with its capture time,
 * stored under `simulated-history/<serial>/` in the app's bucket and analysed through services/visionLambda (no proposal,
 * no retry). Simulated history photos never count in the real daily statistics, in a later photo's previous-photo or
 * history context, or in the retention cleanup. The simulated DailyStat rows (flagged `simulated: true`) are then
 * rebuilt from the analysed photos, replacing the older one-row-a-day estimate on the same days. The pasted truth is kept
 * in Snapshot.simulation.truth and is never shown as a detection. Resumable: a photo already stored is not uploaded
 * again, one already analysed is not analysed again.
 */
const fs = require('fs');
const path = require('path');
require('../src/config/env'); // loads .env
const mongoose = require('mongoose');

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name, fallback) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : fallback;
};

// Under snapshots/<serial>/ like every photo: that is the only place the image route (controllers/s3Controller.js) serves
const keyOf = (row) => `snapshots/${row.camera}/SIMHIST_${path.basename(row.file)}`;
const OLD_PREFIX = 'simulated-history/';

async function main() {
    const manifestPath = path.resolve(option('manifest', ''));
    if (!option('manifest')) throw new Error('--manifest <manifest.json> is required');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (manifest.simulated !== true) throw new Error('not a simulated manifest');
    const dir = path.dirname(manifestPath);
    const concurrency = Math.min(Math.max(parseInt(option('concurrency', '6'), 10) || 6, 1), 8);
    const limit = parseInt(option('limit', '0'), 10) || 0;
    const dryRun = !flag('yes');
    if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set');
    await mongoose.connect(process.env.MONGO_URI);
    const { Snapshot, DailyStat, Camera } = require('../src/models');
    const s3 = require('../src/services/s3Service');
    const dailyStats = require('../src/services/dailyStats');
    const visionLambda = require('../src/services/visionLambda');

    const serials = [...new Set(manifest.rows.map(r => r.camera))];
    const cameras = new Set((await Camera.find({ deviceSerial: { $in: serials } }).select('deviceSerial').lean()).map(c => c.deviceSerial));
    const missing = serials.filter(s => !cameras.has(s));
    if (missing.length) throw new Error(`camera not found: ${missing.join(', ')}`);
    const mine = { 'simulation.backfill': true, deviceSerial: { $in: serials } };

    if (flag('remove')) {
        const docs = await Snapshot.find(mine).select('s3Key').lean();
        const rows = await DailyStat.countDocuments({ deviceSerial: { $in: serials }, simulated: true });
        console.log(JSON.stringify({ command: 'remove', photos: docs.length, dailyRows: rows, dryRun }));
        if (!dryRun) {
            for (const d of docs) await s3.deleteS3Object(d.s3Key).catch(err => console.error(`file ${d.s3Key}: ${err.message}`));
            await Snapshot.deleteMany(mine);
            await DailyStat.deleteMany({ deviceSerial: { $in: serials }, simulated: true });
        }
        await mongoose.disconnect();
        return 0;
    }

    // Photos first stored under the old key prefix move to the served one (no new analysis)
    if (!dryRun) {
        const { CopyObjectCommand } = require('@aws-sdk/client-s3');
        const { s3Client } = require('../src/config/s3');
        const { S3_BUCKET } = require('../src/config/env');
        const old = await Snapshot.find({ ...mine, s3Key: { $regex: `^${OLD_PREFIX}` } }).select('s3Key deviceSerial').lean();
        for (const d of old) {
            const key = `snapshots/${d.deviceSerial}/SIMHIST_${path.basename(d.s3Key)}`;
            await s3Client.send(new CopyObjectCommand({ Bucket: S3_BUCKET, CopySource: encodeURIComponent(`${S3_BUCKET}/${d.s3Key}`), Key: key }));
            await Snapshot.updateOne({ _id: d._id }, { $set: { s3Key: key, imageUrl: `${process.env.S3_PUBLIC_URL || ''}/${key}` } });
            await s3.deleteS3Object(d.s3Key).catch(() => {});
        }
        if (old.length) console.log(JSON.stringify({ rekeyed: old.length }));
    }
    // Never on a day that has real data: those days keep their real photos and statistics
    const realDays = new Set((await DailyStat.find({ deviceSerial: { $in: serials }, simulated: { $ne: true } }).select('deviceSerial day').lean()).map(d => `${d.deviceSerial}|${d.day}`));
    const onRealDay = (serial, day) => realDays.has(`${serial}|${day}`);
    const stale = (await Snapshot.find(mine).select('s3Key deviceSerial createdAt').lean()).filter(d => onRealDay(d.deviceSerial, dailyStats.dayKeyOf(d.createdAt)));
    if (stale.length) {
        console.log(JSON.stringify({ photosOnRealDays: stale.length, removing: !dryRun }));
        if (!dryRun) {
            for (const d of stale) await s3.deleteS3Object(d.s3Key).catch(err => console.error(`file ${d.s3Key}: ${err.message}`));
            await Snapshot.deleteMany({ _id: { $in: stale.map(d => d._id) } });
        }
    }
    const all = manifest.rows.filter(r => !onRealDay(r.camera, r.day));
    const rows = limit ? all.slice(0, limit) : all;
    const have = new Map((await Snapshot.find({ ...mine, s3Key: { $in: rows.map(keyOf) } }).select('s3Key aiProcessed').lean()).map(d => [d.s3Key, d]));
    const todo = rows.filter(r => !have.get(keyOf(r))?.aiProcessed);
    console.log(JSON.stringify({ photos: rows.length, stored: have.size, toAnalyze: todo.length, cameras: serials, dryRun }));
    if (dryRun) {
        console.log('Dry run: nothing was written. Add --yes to upload and analyse.');
        await mongoose.disconnect();
        return 0;
    }
    if (!visionLambda.isConfigured?.() && !process.env.VISION_LAMBDA_NAME) throw new Error('VISION_LAMBDA_NAME is not set');

    let done = 0, failed = 0;
    const t0 = Date.now();
    const one = async (row) => {
        const key = keyOf(row);
        let doc = have.get(key);
        let id = doc?._id;
        if (!id) {
            await s3.uploadSnapshot(key, fs.readFileSync(path.join(dir, row.file)), 'image/jpeg');
            const created = await Snapshot.create({
                simulated: true,
                simulation: { backfill: true, truth: row.truth, photoId: path.basename(row.file, '.jpg') },
                deviceSerial: row.camera,
                imageUrl: `${process.env.S3_PUBLIC_URL || ''}/${key}`,
                s3Key: key,
                createdAt: new Date(row.capturedAt),
                aiProcessed: false
            });
            id = created._id;
        }
        const r = await visionLambda.analyzeSnapshot(id, { reanalysis: true });
        if (r.ok) done++; else { failed++; console.error(`failed ${key}: ${r.error?.code} ${r.error?.message}`); }
        if ((done + failed) % 50 === 0) console.log(`${done + failed}/${todo.length} done, ${failed} failed, ${Math.round((Date.now() - t0) / 1000)} s`);
    };
    const running = new Set();
    for (const row of todo) {
        const p = one(row).catch(err => { failed++; console.error(`crash ${row.file}: ${err.message}`); }).finally(() => running.delete(p));
        running.add(p);
        if (running.size >= concurrency) await Promise.race(running);
    }
    await Promise.all(running);
    console.log(JSON.stringify({ analyzed: done, failed, seconds: Math.round((Date.now() - t0) / 1000) }));

    // Simulated daily rows from the analysed photos (replacing the older estimate on those days)
    const days = [...new Set(rows.map(r => r.day))].sort();
    const from = new Date(`${days[0]}T00:00:00+07:00`);
    const to = new Date(`${days[days.length - 1]}T23:59:59+07:00`);
    let written = 0;
    for (const serial of serials) {
        const docs = (await dailyStats.computeDays(serial, from, new Date(to.getTime() + 1000), { backfill: true }))
            .filter(d => d.day >= days[0] && d.day <= days[days.length - 1]);
        const real = new Set((await DailyStat.find({ deviceSerial: serial, simulated: { $ne: true }, day: { $in: docs.map(d => d.day) } }).select('day').lean()).map(d => d.day));
        const fresh = docs.filter(d => !real.has(d.day));
        await DailyStat.deleteMany({ deviceSerial: serial, simulated: true, day: { $in: fresh.map(d => d.day) } });
        if (fresh.length) await DailyStat.insertMany(fresh.map(d => ({ ...d, simulated: true, updatedAt: new Date() })), { ordered: false });
        written += fresh.length;
    }
    console.log(JSON.stringify({ simulatedDailyRows: written }));
    await mongoose.disconnect();
    return failed ? 1 : 0;
}

main().then(code => process.exit(code), err => { console.error(err.message); process.exit(2); });
