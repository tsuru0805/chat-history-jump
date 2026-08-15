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
