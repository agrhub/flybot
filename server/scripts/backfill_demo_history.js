/**
 * Simulated daily statistics for the owner's demo cameras on the days that have no real photos.
 *
 *   node scripts/backfill_demo_history.js --cameras BE4089629,BE4111159 [--from 2026-01-01] [--to 2026-09-25]
 *        [--out summary.json] [--yes]          write (default: dry run, prints the summary only)
 *   node scripts/backfill_demo_history.js --cameras ... --remove [--yes]   delete the simulated rows of those cameras
 *
 * One DailyStat row per camera and local day, flagged `simulated: true` (the daily statistics' own marker; reports,
 * data exports, treatment and surge checks skip simulated rows). It never touches a day that has a real row, and
 * writes no photo: the numbers are a made-up seasonal model (fruit flies low and rising through the rainy season,
 * plus the other insect classes of the YOLO26 v6 model), seeded by camera and day so a rerun gives the same rows.
 * The levels meet the measured counts of October 2026 (about 0.02-0.06 flies per scan), so the curve joins the
 * real data. They are NOT measurements.
 */
const fs = require('fs');
require('../src/config/env'); // loads .env
const mongoose = require('mongoose');

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name, fallback) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : fallback;
};

const SCANS_PER_DAY = 48; // a photo every 30 minutes, like the real cameras

// mean count per scan = base + sum of bumps; bump = height * exp(-((doy - peak) / width)^2)
const CLASSES = {
    fruit_fly: { base: 0.04, bumps: [[170, 45, 1.8], [75, 20, 0.5]], cap: 0.06, end: 268 },
    other_insect: { base: 0.35, bumps: [[200, 80, 0.3]] },
    aphid: { base: 0.05, bumps: [[40, 30, 0.9]] },
    bee: { base: 0.04, bumps: [[55, 25, 0.35]] },
    butterfly: { base: 0.04, bumps: [[105, 30, 0.3]] },
    caterpillar: { base: 0.02, bumps: [[190, 35, 0.45]] },
    ladybug: { base: 0.02, bumps: [[115, 25, 0.2]] },
    grasshopper: { base: 0.01, bumps: [[245, 25, 0.12]] },
    stink_bug: { base: 0.01, bumps: [[205, 25, 0.12]] },
    weevil: { base: 0.005, bumps: [[100, 20, 0.06]] }
};
const CAMERA_SCALE = { BE4089629: { scale: 1.0, shift: 0 }, BE4111159: { scale: 0.8, shift: 12 } };

function rng(seed) { // mulberry32
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const hash = (s) => [...s].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261);
function poisson(r, lambda) {
    if (lambda <= 0) return 0;
    if (lambda > 30) return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * (r() + r() + r() + r() - 2) * 1.7));
    const L = Math.exp(-lambda);
    let k = 0, p = 1;
    do { k++; p *= r(); } while (p > L);
    return k - 1;
}
const diurnal = (scan) => 0.55 + 0.9 * Math.exp(-((((scan / 2) - 9) / 4) ** 2)); // more activity in the morning
const doyOf = (day) => Math.round((Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10)) - Date.UTC(+day.slice(0, 4), 0, 0)) / 86400000);

function rate(spec, doy, cam) {
    let v = spec.base;
    for (const [peak, width, height] of spec.bumps) v += height * Math.exp(-(((doy - (cam.shift || 0) - peak) / width) ** 2));
    // The fly level fades to the October measurement by the end of the simulated range
    if (spec.cap !== undefined && doy > spec.end - 30) v = Math.min(v, spec.cap + (spec.base * 6) * Math.max(0, (spec.end - doy)) / 30);
    return v * cam.scale;
}

function dayRow(serial, day) {
    const cam = CAMERA_SCALE[serial] || { scale: 0.9, shift: 7 };
    const r = rng(hash(`${serial}|${day}`));
    const doy = doyOf(day);
    const species = Object.fromEntries(Object.keys(CLASSES).map(c => [c, { peak: 0, total: 0 }]));
    let total = 0, peak = 0, min = Infinity;
    for (let s = 0; s < SCANS_PER_DAY; s++) {
        let scanTotal = 0;
        for (const [name, spec] of Object.entries(CLASSES)) {
            const n = poisson(r, rate(spec, doy, cam) * diurnal(s));
            const sp = species[name];
            sp.total += n; sp.peak = Math.max(sp.peak, n); scanTotal += n;
        }
        total += scanTotal; peak = Math.max(peak, scanTotal); min = Math.min(min, scanTotal);
    }
    return {
        simulated: true, deviceSerial: serial, day, scans: SCANS_PER_DAY, total, peak, min: Number.isFinite(min) ? min : 0,
        species: Object.entries(species).filter(([, v]) => v.total > 0).map(([name, v]) => ({ name, peak: v.peak, total: v.total })),
        updatedAt: new Date()
    };
}

function* daysBetween(from, to) {
    for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86400000) yield new Date(t).toISOString().slice(0, 10);
}

async function main() {
    const cameras = String(option('cameras', '')).split(',').map(s => s.trim()).filter(Boolean);
    if (!cameras.length) throw new Error('--cameras <serial>[,<serial>...] is required');
    const from = option('from', '2026-01-01');
    const to = option('to', '2026-09-25');
    const dryRun = !flag('yes');
    if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set');
    await mongoose.connect(process.env.MONGO_URI);
    const DailyStat = require('../src/models/DailyStat');

    if (flag('remove')) {
        const filter = { deviceSerial: { $in: cameras }, simulated: true };
        const n = await DailyStat.countDocuments(filter);
        console.log(JSON.stringify({ command: 'remove', rows: n, dryRun }));
        if (!dryRun) await DailyStat.deleteMany(filter);
        await mongoose.disconnect();
        return 0;
    }

    const summary = { note: 'SIMULATED daily statistics, not measurements (scripts/backfill_demo_history.js)', from, to, dryRun, cameras: {} };
    for (const serial of cameras) {
        const real = new Set((await DailyStat.find({ deviceSerial: serial, simulated: { $ne: true }, day: { $gte: from, $lte: to } }).select('day').lean()).map(d => d.day));
        const rows = [...daysBetween(from, to)].filter(d => !real.has(d)).map(d => dayRow(serial, d));
        const sum = { days: rows.length, skippedRealDays: real.size, total: 0, byClass: {}, byMonth: {} };
        for (const row of rows) {
            sum.total += row.total;
            for (const s of row.species) sum.byClass[s.name] = (sum.byClass[s.name] || 0) + s.total;
            const m = row.day.slice(0, 7);
            sum.byMonth[m] = (sum.byMonth[m] || 0) + row.total;
        }
        summary.cameras[serial] = sum;
        if (!dryRun && rows.length) {
            await DailyStat.bulkWrite(rows.map(doc => ({ updateOne: { filter: { deviceSerial: serial, day: doc.day, simulated: { $ne: false } }, update: { $setOnInsert: doc }, upsert: true } })), { ordered: false });
        }
    }
    console.log(JSON.stringify(summary, null, 1));
    if (option('out')) fs.writeFileSync(option('out'), `${JSON.stringify(summary, null, 2)}\n`);
    await mongoose.disconnect();
    return 0;
}

main().then(code => process.exit(code), err => { console.error(err.message); process.exit(2); });
