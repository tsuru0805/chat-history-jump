import React, { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { Scope } from '../historyStore';
import { colors, radius } from '../theme';
import type { DayConversation, DayInfo, GlobalDayInfo } from '../types';

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const WEEKDAYS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

interface Props {
  visible: boolean;
  scope: Scope;
  /** scope === 'conversation' */
  days: DayInfo[];
  /** scope === 'all' */
  globalDays: GlobalDayInfo[];
  loading: boolean;
  /**
   * The failure of *this* box (docs §2 "When a request fails"): shown here, with a retry,
   * so a calendar that could not load never reads as "this conversation has no days".
   */
  error?: string | null;
  onRetry?: () => void;
  onClose: () => void;
  /** conversation scope: jumpTo(cid, day.first_seq, 'top') */
  onPickDay: (day: DayInfo) => void;
  /** global scope: jumpTo(c.conversation_id, c.first_seq, 'top') */
  onPickConversationDay: (day: GlobalDayInfo, conv: DayConversation) => void;
  /** The "This chat / All chats" segmented control, rendered in the header. */
  scopeSwitch?: React.ReactNode;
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
 * no client-side day arithmetic on created_at. Marked days are the ones in GET /days.
 *
 * Two shapes, one grid (docs §8):
 *  * "This chat" — tapping a day hands back its `first_seq` for jumpTo(cid, first_seq, 'top');
 *  * "All chats" — tapping a day opens the list of conversations active that day, each with
 *    its own `first_seq`; tapping one is jumpTo(conversation_id, first_seq, 'top').
 */
export function CalendarModal({
  visible,
  scope,
  days,
  globalDays,
  loading,
  error,
  onRetry,
  onClose,
  onPickDay,
  onPickConversationDay,
  scopeSwitch,
}: Props) {
  const global = scope === 'all';
  // One index for both shapes: day string -> { count, per-conversation payload }
  const marked = useMemo(() => {
    const m = new Map<string, { count: number; day: DayInfo | null; gday: GlobalDayInfo | null }>();
    if (global) for (const d of globalDays) m.set(d.day, { count: d.count, day: null, gday: d });
    else for (const d of days) m.set(d.day, { count: d.count, day: d, gday: null });
    return m;
  }, [global, days, globalDays]);
  const dayKeys = useMemo(() => [...marked.keys()].sort(), [marked]);

  const [ym, setYm] = useState<YM | null>(null);
  const [openDay, setOpenDay] = useState<GlobalDayInfo | null>(null);

  // Default to the month of the most recent day with messages, once known.
  useEffect(() => {
    if (!visible) return;
    if (dayKeys.length) setYm((cur) => cur ?? ymOf(dayKeys[dayKeys.length - 1]));
    else setYm((cur) => cur ?? todayYM());
  }, [visible, dayKeys]);
  useEffect(() => {
    if (!visible) {
      setYm(null); // re-derive next time it opens
      setOpenDay(null);
    }
  }, [visible]);
  useEffect(() => {
    setOpenDay(null); // the day list belongs to a scope
  }, [scope]);

  const cur = ym ?? todayYM();
  const firstWeekday = new Date(Date.UTC(cur.y, cur.m - 1, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(cur.y, cur.m, 0)).getUTCDate();
  const cells: (number | null)[] = [];
  for (let i = 0; i < firstWeekday; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(d);
  while (cells.length % 7 !== 0) cells.push(null);

  const monthHasAny = dayKeys.some((d) => d.startsWith(`${cur.y}-${pad2(cur.m)}`));
  const first = dayKeys[0];
  const last = dayKeys[dayKeys.length - 1];

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose} testID="calendar-backdrop">
        <Pressable style={styles.card} onPress={() => {}} testID="calendar">
          {scopeSwitch}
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
              const info = marked.get(key);
              const selected = openDay?.day === key;
              return (
                <Pressable
                  key={key}
                  style={styles.cell}
                  disabled={!info}
                  onPress={() => {
                    if (!info) return;
                    if (info.gday) setOpenDay(info.gday);
                    else if (info.day) onPickDay(info.day);
                  }}
                  testID={`cal-day-${key}`}
                >
                  <View
                    style={[
                      styles.dayCircle,
                      info && styles.dayCircleMarked,
                      selected && styles.dayCircleSelected,
                    ]}
                  >
                    <Text style={[styles.dayNum, info ? styles.dayNumMarked : styles.dayNumMuted]}>
                      {d}
                    </Text>
                  </View>
                  <Text style={styles.count}>{info ? info.count : ' '}</Text>
                </Pressable>
              );
            })}
          </View>

          {global && openDay && (
            <View style={styles.dayPanel} testID="cal-day-conversations">
              <Text style={styles.dayPanelTitle}>{openDay.day} · {openDay.count} messages</Text>
              <ScrollView style={styles.dayPanelList}>
                {openDay.conversations.map((c) => (
                  <Pressable
                    key={c.conversation_id}
                    onPress={() => onPickConversationDay(openDay, c)}
                    style={({ pressed }) => [styles.convRow, pressed && styles.convRowPressed]}
                    testID={`cal-conv-${openDay.day}-${c.conversation_id}`}
                  >
                    <Text style={styles.convName} numberOfLines={1}>
                      {c.conversation_id}
                    </Text>
                    <Text style={styles.convMeta}>
                      {c.count} · #{c.first_seq}
                    </Text>
                  </Pressable>
                ))}
              </ScrollView>
            </View>
          )}

          {error && (
            <View style={styles.errorRow} testID="cal-error">
              <Text style={styles.errorText} numberOfLines={2}>
                {error}
              </Text>
              {onRetry && (
                <Pressable onPress={onRetry} hitSlop={8} testID="cal-retry">
                  {/* retry is the user's job — never an automatic loop (docs §2) */}
                  <Text style={styles.retryText}>Retry</Text>
                </Pressable>
              )}
            </View>
          )}

          <View style={styles.footer}>
            {loading ? (
              <ActivityIndicator size="small" color={colors.muted} />
            ) : error && dayKeys.length === 0 ? (
              <Text style={styles.footText}>Could not load the calendar</Text>
            ) : dayKeys.length === 0 ? (
              <Text style={styles.footText}>No days with messages</Text>
            ) : (
              <Text style={styles.footText}>
                {monthHasAny
                  ? global
                    ? 'Tap a day, then a conversation'
                    : 'Tap a marked day'
                  : 'No messages this month'}{' '}
                · {first} → {last}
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
    maxHeight: '90%',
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
  dayCircleSelected: { borderWidth: 1, borderColor: colors.accent },
  dayNum: { fontSize: 14 },
  dayNumMarked: { color: colors.accent, fontWeight: '600' },
  dayNumMuted: { color: colors.faint },
  count: { fontSize: 9, color: colors.muted, height: 12 },
  dayPanel: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    paddingTop: 6,
    gap: 2,
  },
  dayPanelTitle: { fontSize: 12, color: colors.muted, paddingHorizontal: 8 },
  dayPanelList: { maxHeight: 150, flexGrow: 0 },
  convRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 8,
    paddingVertical: 8,
    borderRadius: radius - 4,
  },
  convRowPressed: { backgroundColor: colors.accentSoft },
  convName: { fontSize: 14, color: colors.text, flexShrink: 1 },
  convMeta: { fontSize: 11, color: colors.muted },
  footer: { alignItems: 'center', paddingTop: 4, minHeight: 20 },
  footText: { color: colors.muted, fontSize: 12 },
  errorRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    backgroundColor: colors.dangerSoft,
    borderRadius: radius - 4,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  errorText: { color: colors.danger, fontSize: 12, flexShrink: 1 },
  retryText: { color: colors.accent, fontSize: 13, fontWeight: '600' },
});
