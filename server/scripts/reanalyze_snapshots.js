/**
 * Re-run the vision Lambda on stored photos and replace their counts with the new result.
 *
 *   node scripts/reanalyze_snapshots.js --cameras BE4089629,BE4111159 --from 2026-09-26 [--to 2026-12-03]
 *        [--model-version 2026-12-02] [--concurrency 6] [--limit N] [--backup <file.jsonl>] [--yes]
 *
 * Dry run (counts only) unless --yes. For each photo of the cameras in the range it:
 *   - skips simulated photos and photos a person reviewed (review.status set): their counts stay;
 *   - skips photos the given model version already analyzed (so a stopped run resumes);
 *   - appends the previous result (pestCount, aiProvider, aiResults, lambda.model/counts) to the backup file
 *     (JSON lines), then runs services/visionLambda.analyzeSnapshot(id, { reanalysis: true }), which stores the
 *     new result and refreshes the daily stats, and creates no proposal, alert or webhook.
 * Needs the app's environment (MONGO_URI, S3_*, VISION_LAMBDA_NAME, AWS credentials for the Lambda call).
 */
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name, fallback) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : fallback;
};

async function main() {
    const cameras = String(option('cameras', '')).split(',').map(s => s.trim()).filter(Boolean);
    if (!cameras.length) throw new Error('--cameras <serial>[,<serial>...] is required');
    const from = new Date(`${option('from', '2026-09-26')}T00:00:00+07:00`);
    const to = new Date(`${option('to', new Date(Date.now() + 86400000).toISOString().slice(0, 10))}T00:00:00+07:00`);
    const modelVersion = option('model-version', '');
    const concurrency = Math.min(Math.max(parseInt(option('concurrency', '6'), 10) || 6, 1), 8);
    const limit = parseInt(option('limit', '0'), 10) || 0;
    const backup = path.resolve(option('backup', 'reanalysis-backup.jsonl'));
    const dryRun = !flag('yes');
    if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set');

    await mongoose.connect(process.env.MONGO_URI);
    const Snapshot = require('../src/models/Snapshot');
    const visionLambda = require('../src/services/visionLambda');
    if (!dryRun && !visionLambda.isConfigured?.() && !process.env.VISION_LAMBDA_NAME) throw new Error('VISION_LAMBDA_NAME is not set');

    const base = { deviceSerial: { $in: cameras }, createdAt: { $gte: from, $lt: to }, s3Key: { $exists: true, $ne: '' } };
    const total = await Snapshot.countDocuments(base);
    const simulated = await Snapshot.countDocuments({ ...base, simulated: true });
    const reviewed = await Snapshot.countDocuments({ ...base, simulated: { $ne: true }, 'review.status': { $exists: true, $nin: [null, ''] } });
    const query = { ...base, simulated: { $ne: true }, $or: [{ 'review.status': { $exists: false } }, { 'review.status': null }, { 'review.status': '' }] };
    if (modelVersion) query['lambda.model.version'] = { $ne: modelVersion };
    const todo = await Snapshot.countDocuments(query);
    console.log(JSON.stringify({ cameras, from, to, total, simulated, reviewedKept: reviewed, toAnalyze: todo, modelVersion: modelVersion || null, dryRun }));
    if (dryRun) {
        console.log('Dry run: nothing was written. Add --yes to analyze.');
        await mongoose.disconnect();
        return 0;
    }

    const cursor = Snapshot.find(query).sort({ createdAt: 1 }).select('_id deviceSerial createdAt pestCount aiProvider aiResults lambda.model lambda.counts').lean().cursor();
    const out = fs.createWriteStream(backup, { flags: 'a' });
    let done = 0, failed = 0, started = 0;
    const t0 = Date.now();
    const running = new Set();
    const launch = async (snap) => {
        out.write(`${JSON.stringify({ id: String(snap._id), deviceSerial: snap.deviceSerial, createdAt: snap.createdAt, pestCount: snap.pestCount, aiProvider: snap.aiProvider, aiResults: snap.aiResults, lambda: snap.lambda })}\n`);
        const r = await visionLambda.analyzeSnapshot(snap._id, { reanalysis: true });
        if (r.ok) done++; else { failed++; console.error(`failed ${snap._id}: ${r.error?.code} ${r.error?.message}`); }
        if ((done + failed) % 50 === 0) console.log(`${done + failed}/${limit || todo} done, ${failed} failed, ${Math.round((Date.now() - t0) / 1000)} s`);
    };
    for await (const snap of cursor) {
        if (limit && started >= limit) break;
        started++;
        const p = launch(snap).catch(err => { failed++; console.error(`crash ${snap._id}: ${err.message}`); }).finally(() => running.delete(p));
        running.add(p);
        if (running.size >= concurrency) await Promise.race(running);
    }
    await Promise.all(running);
    out.end();
    console.log(JSON.stringify({ analyzed: done, failed, seconds: Math.round((Date.now() - t0) / 1000), backup }));
    await mongoose.disconnect();
    return failed ? 1 : 0;
}

main().then(code => process.exit(code), err => { console.error(err.message); process.exit(2); });
