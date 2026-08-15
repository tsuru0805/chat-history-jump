import React, { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { colors, radius } from '../theme';
import type { DayInfo } from '../types';

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const WEEKDAYS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

interface Props {
  visible: boolean;
  days: DayInfo[];
  loading: boolean;
  onClose: () => void;
  onPickDay: (day: DayInfo) => void;
}

interface YM {
  y: number;
  m: number; // 1..12
}

function ymOf(day: string): YM {
  return { y: Number(day.slice(0, 4)), m: Number(day.slice(5, 7)) };
}
function pad2(n: number) {
  return n < 10 ? `0${n}` : String(n);
}
function shiftMonth({ y, m }: YM, delta: number): YM {
  const idx = y * 12 + (m - 1) + delta;
  return { y: Math.floor(idx / 12), m: (idx % 12) + 1 };
}
function todayYM(): YM {
  const d = new Date();
  return { y: d.getFullYear(), m: d.getMonth() + 1 };
}

/**
 * Month grid built purely from the `YYYY-MM-DD` strings the server produced (pitfalls #5):
 * no client-side day arithmetic on created_at. Marked days are the ones in GET /days;
 * tapping one hands its `first_seq` back for `jumpTo(first_seq, 'top')`.
 */
export function CalendarModal({ visible, days, loading, onClose, onPickDay }: Props) {
  const byDay = useMemo(() => {
    const m = new Map<string, DayInfo>();
    for (const d of days) m.set(d.day, d);
    return m;
  }, [days]);

  const [ym, setYm] = useState<YM | null>(null);
  // Default to the month of the most recent day with messages, once known.
  useEffect(() => {
    if (!visible) return;
    if (days.length) setYm((cur) => cur ?? ymOf(days[days.length - 1].day));
    else setYm((cur) => cur ?? todayYM());
  }, [visible, days]);
  useEffect(() => {
    if (!visible) setYm(null); // re-derive next time it opens
  }, [visible]);

  const cur = ym ?? todayYM();
  const firstWeekday = new Date(Date.UTC(cur.y, cur.m - 1, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(cur.y, cur.m, 0)).getUTCDate();
  const cells: (number | null)[] = [];
  for (let i = 0; i < firstWeekday; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(d);
  while (cells.length % 7 !== 0) cells.push(null);

  const monthHasAny = days.some((d) => d.day.startsWith(`${cur.y}-${pad2(cur.m)}`));
  const first = days[0]?.day;
  const last = days[days.length - 1]?.day;

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose} testID="calendar-backdrop">
        <Pressable style={styles.card} onPress={() => {}} testID="calendar">
          <View style={styles.header}>
            <Pressable onPress={() => setYm(shiftMonth(cur, -1))} hitSlop={10} testID="cal-prev">
              <Text style={styles.nav}>‹</Text>
            </Pressable>
            <Text style={styles.title}>
              {MONTHS[cur.m - 1]} {cur.y}
            </Text>
            <Pressable onPress={() => setYm(shiftMonth(cur, +1))} hitSlop={10} testID="cal-next">
              <Text style={styles.nav}>›</Text>
            </Pressable>
          </View>
          <View style={styles.weekRow}>
            {WEEKDAYS.map((w, i) => (
              <Text key={i} style={styles.weekday}>
                {w}
              </Text>
            ))}
          </View>
          <View style={styles.grid}>
            {cells.map((d, i) => {
              if (d == null) return <View key={`e${i}`} style={styles.cell} />;
              const key = `${cur.y}-${pad2(cur.m)}-${pad2(d)}`;
              const info = byDay.get(key);
              return (
                <Pressable
                  key={key}
                  style={styles.cell}
                  disabled={!info}
                  onPress={() => info && onPickDay(info)}
                  testID={`cal-day-${key}`}
                >
                  <View style={[styles.dayCircle, info && styles.dayCircleMarked]}>
                    <Text style={[styles.dayNum, info ? styles.dayNumMarked : styles.dayNumMuted]}>
                      {d}
                    </Text>
                  </View>
                  <Text style={styles.count}>{info ? info.count : ' '}</Text>
                </Pressable>
              );
            })}
          </View>
          <View style={styles.footer}>
            {loading ? (
              <ActivityIndicator size="small" color={colors.muted} />
            ) : days.length === 0 ? (
              <Text style={styles.footText}>No days with messages</Text>
            ) : (
              <Text style={styles.footText}>
                {monthHasAny ? 'Tap a marked day' : 'No messages this month'} · {first} → {last}
              </Text>
            )}
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

const CELL = 44;

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.35)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  card: {
    width: CELL * 7 + 24,
    backgroundColor: colors.surface,
    borderRadius: radius + 4,
    padding: 12,
    gap: 6,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 6,
    paddingVertical: 4,
  },
  nav: { fontSize: 26, color: colors.accent, paddingHorizontal: 10, lineHeight: 30 },
  title: { fontSize: 16, fontWeight: '600', color: colors.text },
  weekRow: { flexDirection: 'row' },
  weekday: { width: CELL, textAlign: 'center', color: colors.faint, fontSize: 12 },
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  cell: { width: CELL, height: CELL + 6, alignItems: 'center', justifyContent: 'flex-start' },
  dayCircle: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dayCircleMarked: { backgroundColor: colors.accentSoft },
  dayNum: { fontSize: 14 },
  dayNumMarked: { color: colors.accent, fontWeight: '600' },
  dayNumMuted: { color: colors.faint },
  count: { fontSize: 9, color: colors.muted, height: 12 },
  footer: { alignItems: 'center', paddingTop: 4, minHeight: 20 },
  footText: { color: colors.muted, fontSize: 12 },
});
