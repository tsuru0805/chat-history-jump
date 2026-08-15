// Turn the sorted message list into FlatList rows: a day divider whenever the local day
// changes between two consecutive rows (docs §7), then the message. Keys are seq-based,
// never index-based (pitfalls #14).

import { dayKey, dayLabel } from './dayKey';
import type { Message } from './types';

export type Row =
  | { kind: 'day'; key: string; day: string; label: string }
  | { kind: 'msg'; key: string; msg: Message; day: string };

export interface RowIndex {
  rows: Row[];
  /** message seq -> index of its 'msg' row */
  indexOfSeq: Map<number, number>;
}

export function buildRows(messages: Message[], tz: string, dayStartHour: number): RowIndex {
  const rows: Row[] = [];
  const indexOfSeq = new Map<number, number>();
  let prevDay: string | null = null;
  for (const m of messages) {
    const day = dayKey(m.created_at, tz, dayStartHour);
    if (day !== prevDay) {
      // suffix with the seq so a (theoretical) non-monotonic clock can't produce duplicate keys
      rows.push({ kind: 'day', key: `day-${day}-${m.seq}`, day, label: dayLabel(day) });
      prevDay = day;
    }
    indexOfSeq.set(m.seq, rows.length);
    rows.push({ kind: 'msg', key: `m-${m.seq}`, msg: m, day });
  }
  return { rows, indexOfSeq };
}
