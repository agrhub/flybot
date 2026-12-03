import { describe, it, expect } from 'vitest';
import { aggregateHistory, bucketKey } from '@/utils/historyAggregate';

const at = (y, m, d, h, min = 0) => new Date(y, m - 1, d, h, min).toISOString();
const rec = (serial, when, count, id = `${serial}-${when}`) => ({ _id: id, deviceSerial: serial, createdAt: when, pestCount: count, aiResults: { raw_description: 'x' } });

describe('bucketKey', () => {
  it('names the hour, day, ISO-style week (Monday) and month in local time', () => {
    const d = at(2026, 12, 3, 7, 15); // a Thursday
    expect(bucketKey(d, 'hour')).toBe('2026-12-03 07:00');
    expect(bucketKey(d, 'day')).toBe('2026-12-03');
    expect(bucketKey(d, 'week')).toBe('2026-11-30');
    expect(bucketKey(d, 'month')).toBe('2026-12');
    expect(bucketKey(at(2026, 12, 6, 23), 'week')).toBe('2026-11-30'); // Sunday belongs to the week before
  });
});

describe('aggregateHistory', () => {
  const items = [
    rec('A', at(2026, 12, 3, 9), 10),
    rec('A', at(2026, 12, 3, 8), 2),
    rec('A', at(2026, 12, 3, 7), 6),
    rec('B', at(2026, 12, 3, 9), 4),
    rec('A', at(2026, 12, 2, 9), 0),
  ];
  const note = (level, stat, scans) => `${level}/${stat}/${scans}`;

  it('keeps every record at level "record"', () => {
    expect(aggregateHistory(items, { level: 'record' })).toBe(items);
  });

  it('gives one row per camera and day with the highest, lowest or average count', () => {
    const max = aggregateHistory(items, { level: 'day', stat: 'max', note });
    expect(max.map(r => [r.deviceSerial, r.aggregate.key, r.pestCount, r.aggregate.scans])).toEqual([
      ['A', '2026-12-03', 10, 3], ['B', '2026-12-03', 4, 1], ['A', '2026-12-02', 0, 1],
    ]);
    const min = aggregateHistory(items, { level: 'day', stat: 'min', note });
    expect(min.find(r => r.deviceSerial === 'A' && r.aggregate.key === '2026-12-03').pestCount).toBe(2);
    const avg = aggregateHistory(items, { level: 'day', stat: 'avg', note });
    const a = avg.find(r => r.deviceSerial === 'A' && r.aggregate.key === '2026-12-03');
    expect(a.pestCount).toBe(6); // (10 + 2 + 6) / 3
    expect(a._id).toBe(`A-${at(2026, 12, 3, 7)}`); // the photo closest to the average
    expect(a.aiResults.raw_description).toBe('day/avg/3');
  });

  it('groups by month and by hour', () => {
    expect(aggregateHistory(items, { level: 'month', stat: 'max', note }).map(r => [r.deviceSerial, r.pestCount])).toEqual([['A', 10], ['B', 4]]);
    expect(aggregateHistory(items, { level: 'hour', stat: 'max', note })).toHaveLength(5);
  });
});
