// Detection history export: one row per camera and hour, day, week or month instead of every record.

export const EXPORT_LEVELS = ['record', 'hour', 'day', 'week', 'month'];
export const EXPORT_STATS = ['max', 'min', 'avg'];

const pad = (n) => String(n).padStart(2, '0');
const dayOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** The period a time falls in, in the viewer's local time: sorts as text. Weeks start on Monday. */
export function bucketKey(date, level) {
  const d = new Date(date);
  if (level === 'hour') return `${dayOf(d)} ${pad(d.getHours())}:00`;
  if (level === 'week') {
    const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7));
    return dayOf(monday);
  }
  if (level === 'month') return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  return dayOf(d);
}

const round1 = (v) => Math.round(v * 10) / 10;

/**
 * Grouped rows from the daily statistics (one row per camera and local day, api.getDailyStats), for day, week and
 * month levels: they cover days without photos in the list (simulated days, photos kept elsewhere). The photo of
 * a row is taken from `photoRows` (aggregateHistory of the records) when it has one for that camera and period.
 */
export function aggregateDaily(daily, photoRows, { level = 'day', stat = 'max', note = () => '' } = {}) {
  const photoOf = new Map((photoRows || []).map(r => [`${r.deviceSerial}|${r.aggregate.key}`, r]));
  const groups = new Map();
  for (const d of daily) {
    const key = bucketKey(new Date(`${d.day}T12:00:00`), level);
    const id = `${d.deviceSerial}|${key}`;
    if (!groups.has(id)) groups.set(id, { id, key, serial: d.deviceSerial, name: d.deviceName, days: [] });
    groups.get(id).days.push(d);
  }
  const rows = [];
  for (const g of groups.values()) {
    const days = g.days.filter(d => d.scans > 0);
    if (!days.length) continue;
    const scans = days.reduce((a, d) => a + d.scans, 0);
    const total = days.reduce((a, d) => a + d.total, 0);
    const value = stat === 'min' ? Math.min(...days.map(d => d.min)) : stat === 'avg' ? round1(total / scans) : Math.max(...days.map(d => d.peak));
    // Species of the period: the highest in one photo (max), or the mean per photo (avg)
    const sp = new Map();
    for (const d of days) {
      for (const s of d.species || []) sp.set(s.name, stat === 'avg' ? (sp.get(s.name) || 0) + s.total : Math.max(sp.get(s.name) || 0, s.peak));
    }
    const summary = {};
    if (stat !== 'min') for (const [name, v] of sp) { const n = stat === 'avg' ? round1(v / scans) : v; if (n > 0) summary[name] = n; }
    const simulated = days.every(d => d.simulated);
    const photo = photoOf.get(g.id);
    const aggregate = { key: g.key, level, stat, scans };
    rows.push(photo
      ? { ...photo, pestCount: value, aggregate, aiResults: { ...(photo.aiResults || {}), summary, raw_description: note(level, stat, scans) } }
      : {
        _id: `daily-${g.id}`, deviceSerial: g.serial, deviceName: g.name, createdAt: new Date(`${days[0].day}T12:00:00`).toISOString(),
        pestCount: value, aggregate, simulated, noPhoto: true, aiResults: { summary, raw_description: note(level, stat, scans) },
      });
  }
  return rows.sort((a, b) => (a.aggregate.key < b.aggregate.key ? 1 : a.aggregate.key > b.aggregate.key ? -1 : 0));
}

/**
 * Reduce `items` (history records, newest first) to one row per camera and period.
 *   level 'record': the items as they are
 *   stat  'max' | 'min' | 'avg': the count shown for the period is the highest, the lowest or the mean count per photo
 * The row keeps the photo of the record that gives the value (for 'avg': the record closest to the mean), the
 * period's photo count in `aggregate.scans`, and says what it is in the AI description.
 * `note(level, stat, scans)` returns that description (the caller's translation).
 */
export function aggregateHistory(items, { level = 'record', stat = 'max', note = () => '' } = {}) {
  if (!EXPORT_LEVELS.includes(level) || level === 'record') return items;
  const groups = new Map();
  for (const item of items) {
    const key = `${bucketKey(item.createdAt, level)}|${item.deviceSerial}`;
    if (!groups.has(key)) groups.set(key, { key: bucketKey(item.createdAt, level), items: [] });
    groups.get(key).items.push(item);
  }
  const count = (item) => Number(item.pestCount) || 0;
  const rows = [...groups.values()].map(({ key, items: list }) => {
    const counts = list.map(count);
    const mean = counts.reduce((a, b) => a + b, 0) / counts.length;
    let rep = list[0];
    let value;
    if (stat === 'min') {
      value = Math.min(...counts);
      rep = list.find(i => count(i) === value);
    } else if (stat === 'avg') {
      value = round1(mean);
      rep = list.reduce((best, i) => (Math.abs(count(i) - mean) < Math.abs(count(best) - mean) ? i : best), list[0]);
    } else {
      value = Math.max(...counts);
      rep = list.find(i => count(i) === value);
    }
    return {
      ...rep,
      pestCount: value,
      aiResults: { ...(rep.aiResults || {}), raw_description: note(level, stat, list.length) },
      aggregate: { key, level, stat, scans: list.length },
    };
  });
  // Newest period first, cameras in the order they first appear
  return rows.sort((a, b) => (a.aggregate.key < b.aggregate.key ? 1 : a.aggregate.key > b.aggregate.key ? -1 : 0));
}
