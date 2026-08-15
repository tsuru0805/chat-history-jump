import { dayKey, dayLabel } from '../src/dayKey';

// 2026-07-16 01:30 JST == 2026-07-15 16:30 UTC == 1784133000
const T_0130_JST = Date.UTC(2026, 6, 15, 16, 30) / 1000;

describe('dayKey (docs §7)', () => {
  test('a 01:30 message belongs to the previous day with day_start_hour 4', () => {
    expect(dayKey(T_0130_JST, 'Asia/Tokyo', 4)).toBe('2026-07-15');
    expect(dayKey(T_0130_JST, 'Asia/Tokyo', 0)).toBe('2026-07-16');
  });

  test('exactly at the boundary belongs to the new day', () => {
    const t0400 = Date.UTC(2026, 6, 15, 19, 0) / 1000; // 04:00 JST on 07-16
    expect(dayKey(t0400, 'Asia/Tokyo', 4)).toBe('2026-07-16');
    expect(dayKey(t0400 - 1, 'Asia/Tokyo', 4)).toBe('2026-07-15');
  });

  test('zone matters', () => {
    expect(dayKey(T_0130_JST, 'UTC', 0)).toBe('2026-07-15');
    expect(dayKey(T_0130_JST, 'America/Los_Angeles', 0)).toBe('2026-07-15');
  });

  test('label carries the weekday', () => {
    expect(dayLabel('2026-07-15')).toBe('2026-07-15 · Wed');
  });
});

// §7: convert to the zone FIRST, then shift the wall clock. Subtracting dayStartHour*3600
// from the epoch is off by an hour on the two days a year that are 23 / 25 hours long.
describe('dayKey across a DST transition', () => {
  const NY = 'America/New_York';

  test('spring forward: 04:30 local on the 23-hour day stays on that day', () => {
    // 2026-03-08 02:00 EST -> 03:00 EDT. 04:30 EDT == 08:30 UTC.
    const t = Date.UTC(2026, 2, 8, 8, 30) / 1000;
    expect(dayKey(t, NY, 4)).toBe('2026-03-08');
    // the epoch-subtraction version lands an hour early, on the previous day:
    const naive = new Date((t - 4 * 3600) * 1000);
    expect(
      new Intl.DateTimeFormat('en-CA', { timeZone: NY, year: 'numeric', month: '2-digit', day: '2-digit' })
        .format(naive),
    ).toBe('2026-03-07');
  });

  test('fall back: 03:30 local on the 25-hour day still belongs to the previous day', () => {
    // 2026-11-01 02:00 EDT -> 01:00 EST. 03:30 EST == 08:30 UTC.
    const t = Date.UTC(2026, 10, 1, 8, 30) / 1000;
    expect(dayKey(t, NY, 4)).toBe('2026-10-31');
    const naive = new Date((t - 4 * 3600) * 1000);
    expect(
      new Intl.DateTimeFormat('en-CA', { timeZone: NY, year: 'numeric', month: '2-digit', day: '2-digit' })
        .format(naive),
    ).toBe('2026-11-01'); // the wrong answer, kept here so the test fails if we regress
  });

  test('a normal day in the same zone is unaffected', () => {
    const t = Date.UTC(2026, 5, 10, 8, 30) / 1000; // 04:30 EDT
    expect(dayKey(t, NY, 4)).toBe('2026-06-10');
    expect(dayKey(t, NY, 0)).toBe('2026-06-10');
    const t0330 = Date.UTC(2026, 5, 10, 7, 30) / 1000; // 03:30 EDT
    expect(dayKey(t0330, NY, 4)).toBe('2026-06-09');
  });
});
