import React, { memo, useCallback, useEffect, useMemo, useRef } from 'react';
import {
  ActivityIndicator,
  FlatList,
  NativeScrollEvent,
  NativeSyntheticEvent,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { timeLabel } from '../dayKey';
import type { HistoryState, HistoryStore } from '../historyStore';
import { buildRows, type Row, type RowIndex } from '../rows';
import { colors, radius } from '../theme';
import type { Message } from '../types';

// How close (in viewports) to an edge the user must scroll before we page.
const EDGE_THRESHOLD_VIEWPORTS = 0.75;
// Fixed heights so the loading rows appearing/disappearing never shift content.
const EDGE_ROW_HEIGHT = 36;
const MAX_SCROLL_TO_INDEX_RETRIES = 6;

interface Props {
  store: HistoryStore;
  state: HistoryState;
}

export function HistoryList({ store, state }: Props) {
  const listRef = useRef<FlatList<Row>>(null);
  const { messages, tz, dayStartHour, pendingAnchor, flash } = state;

  const rowIndex: RowIndex = useMemo(
    () => buildRows(messages, tz, dayStartHour),
    [messages, tz, dayStartHour],
  );
  const rowIndexRef = useRef(rowIndex);
  rowIndexRef.current = rowIndex;

  const retries = useRef({ gen: -1, n: 0 });

  // §4 / §6: the one platform-specific call. 'bottom' -> scrollToEnd; 'top'/'center' ->
  // scrollToIndex with viewPosition. Idempotent; the store calls it as often as it likes.
  useEffect(() => {
    store.setScroller((seq, mode) => {
      const list = listRef.current;
      if (!list) return;
      if (mode === 'bottom') {
        list.scrollToEnd({ animated: false });
        return;
      }
      const { rows, indexOfSeq } = rowIndexRef.current;
      let index = indexOfSeq.get(seq);
      if (index == null) return; // not in the loaded window (stale call); nothing to do
      // For a day jump, show the divider above the day's first message too.
      if (mode === 'top' && index > 0 && rows[index - 1].kind === 'day') index -= 1;
      list.scrollToIndex({ index, viewPosition: mode === 'center' ? 0.5 : 0, animated: false });
    });
    return () => store.setScroller(null);
  }, [store]);

  const onLayoutChanged = useCallback(() => store.onLayoutChanged(), [store]);

  // Unmounted rows have no layout yet: scroll near the estimated offset so they mount, then
  // let the store re-attempt (bounded so a bad index can never spin).
  const onScrollToIndexFailed = useCallback(
    (info: { index: number; highestMeasuredFrameIndex: number; averageItemLength: number }) => {
      const gen = store.getState().gen;
      if (retries.current.gen !== gen) retries.current = { gen, n: 0 };
      if (retries.current.n >= MAX_SCROLL_TO_INDEX_RETRIES) return;
      retries.current.n += 1;
      listRef.current?.scrollToOffset({
        offset: Math.max(0, info.averageItemLength * info.index),
        animated: false,
      });
      setTimeout(() => {
        if (store.getState().pendingAnchor) store.onLayoutChanged();
      }, 60);
    },
    [store],
  );

  // Paging is driven by a *user gesture* only.
  //
  // The gate is `onScrollBeginDrag` — a real finger on the list — and nothing else. On iOS a
  // programmatic `scrollToEnd` / `scrollToIndex` emits onMomentumScrollBegin/End just like a
  // flick does, so treating momentum as "the user scrolled" makes the landing loop page
  // itself: the first scroll of a fresh open fires momentum-end at offset 0, loadOlder
  // releases the pending anchor (docs §4 rule 3), 40 older rows are prepended and the stream
  // opens in the middle of the archive instead of at the newest row.
  const userDragging = useRef(false);
  const checkEdges = useCallback(
    (e: NativeScrollEvent) => {
      const { contentOffset, contentSize, layoutMeasurement } = e;
      const threshold = layoutMeasurement.height * EDGE_THRESHOLD_VIEWPORTS;
      if (contentOffset.y <= threshold) void store.loadOlder();
      const fromEnd = contentSize.height - layoutMeasurement.height - contentOffset.y;
      if (fromEnd <= threshold) void store.loadNewer();
    },
    [store],
  );
  const onScrollBeginDrag = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      userDragging.current = true;
      checkEdges(e.nativeEvent);
    },
    [checkEdges],
  );
  const onScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (userDragging.current) checkEdges(e.nativeEvent);
    },
    [checkEdges],
  );
  const onScrollEndDrag = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      // the finger left the glass; momentum (if any) still belongs to this gesture
      checkEdges(e.nativeEvent);
    },
    [checkEdges],
  );
  const onMomentumScrollEnd = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (!userDragging.current) return; // programmatic scroll: not a page request
      userDragging.current = false;
      checkEdges(e.nativeEvent);
    },
    [checkEdges],
  );

  const flashSeq = flash?.seq ?? null;
  const renderItem = useCallback(
    ({ item }: { item: Row }) => {
      if (item.kind === 'day') return <DayDivider label={item.label} />;
      return <MessageRow msg={item.msg} tz={tz} flashed={item.msg.seq === flashSeq} />;
    },
    [tz, flashSeq],
  );

  const header = (
    <EdgeRow
      loading={state.loadingOlder}
      text={state.hasMoreBefore ? '' : messages.length ? 'Beginning of conversation' : ''}
    />
  );
  const footer = (
    <EdgeRow loading={state.loadingNewer} text={state.hasMoreAfter ? '' : ''} />
  );

  const landing = pendingAnchor != null;

  return (
    <View style={styles.container}>
      <FlatList
        ref={listRef}
        data={rowIndex.rows}
        keyExtractor={keyExtractor}
        renderItem={renderItem}
        // §6: prepending older rows must not move what the user is looking at.
        maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
        // §4: every layout change is a chance to land the pending anchor.
        onContentSizeChange={onLayoutChanged}
        onLayout={onLayoutChanged}
        onScrollToIndexFailed={onScrollToIndexFailed}
        onScrollBeginDrag={onScrollBeginDrag}
        onScrollEndDrag={onScrollEndDrag}
        onMomentumScrollEnd={onMomentumScrollEnd}
        onScroll={onScroll}
        scrollEventThrottle={32}
        ListHeaderComponent={header}
        ListFooterComponent={footer}
        contentContainerStyle={styles.content}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        // no getItemLayout: rows have variable heights (docs §6)
        style={landing ? styles.hidden : undefined}
        testID="history-list"
      />
      {(state.loading || landing) && (
        <View pointerEvents="none" style={styles.overlay}>
          <ActivityIndicator color={colors.muted} />
        </View>
      )}
      {!state.loading && !landing && messages.length === 0 && (
        <View pointerEvents="none" style={styles.overlay}>
          <Text style={styles.emptyText}>{state.cid ? 'No messages' : 'Pick a conversation'}</Text>
        </View>
      )}
    </View>
  );
}

const keyExtractor = (row: Row) => row.key;

const DayDivider = memo(function DayDivider({ label }: { label: string }) {
  return (
    <View style={styles.dayRow}>
      <View style={styles.dayLine} />
      <Text style={styles.dayText}>{label}</Text>
      <View style={styles.dayLine} />
    </View>
  );
});

const MessageRow = memo(function MessageRow({
  msg,
  tz,
  flashed,
}: {
  msg: Message;
  tz: string;
  flashed: boolean;
}) {
  const isUser = msg.role === 'user';
  const isAssistant = msg.role === 'assistant';
  const align = isUser ? 'flex-end' : isAssistant ? 'flex-start' : 'center';
  const bubbleStyle = isUser
    ? styles.userBubble
    : isAssistant
      ? styles.assistantBubble
      : styles.systemBubble;
  return (
    <View style={[styles.msgRow, { alignItems: align }, flashed && styles.flashRow]}>
      <View style={[styles.bubble, bubbleStyle]}>
        {msg.text ? (
          <Text style={styles.msgText}>{msg.text}</Text>
        ) : (
          <Text style={styles.emptyMsgText}>(no visible text)</Text>
        )}
      </View>
      <View style={styles.metaRow}>
        <Text style={styles.metaText}>
          {isUser || isAssistant ? '' : `${msg.role} · `}
          {timeLabel(msg.created_at, tz)} · #{msg.seq}
        </Text>
        {msg.archived && <Text style={styles.archived}>archived</Text>}
      </View>
    </View>
  );
});

function EdgeRow({ loading, text }: { loading: boolean; text: string }) {
  return (
    <View style={styles.edgeRow}>
      {loading ? (
        <ActivityIndicator size="small" color={colors.muted} />
      ) : text ? (
        <Text style={styles.edgeText}>{text}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg },
  hidden: { opacity: 0 },
  content: { paddingHorizontal: 12, paddingBottom: 8 },
  overlay: {
    position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyText: { color: colors.muted, fontSize: 15 },
  edgeRow: {
    height: EDGE_ROW_HEIGHT,
    alignItems: 'center',
    justifyContent: 'center',
  },
  edgeText: { color: colors.faint, fontSize: 12 },
  dayRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    gap: 8,
  },
  dayLine: { flex: 1, height: StyleSheet.hairlineWidth, backgroundColor: colors.border },
  dayText: { color: colors.muted, fontSize: 12, fontVariant: ['tabular-nums'] },
  msgRow: {
    paddingVertical: 4,
    paddingHorizontal: 4,
    borderRadius: radius,
  },
  flashRow: { backgroundColor: colors.flash },
  bubble: {
    maxWidth: '84%',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: radius,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  userBubble: { backgroundColor: colors.userBubble },
  assistantBubble: { backgroundColor: colors.assistantBubble },
  systemBubble: { backgroundColor: colors.systemBubble },
  msgText: { color: colors.text, fontSize: 15, lineHeight: 20 },
  emptyMsgText: { color: colors.faint, fontSize: 14, fontStyle: 'italic' },
  metaRow: { flexDirection: 'row', gap: 6, marginTop: 2, paddingHorizontal: 4 },
  metaText: { color: colors.faint, fontSize: 11 },
  archived: {
    color: colors.faint,
    fontSize: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.faint,
    borderRadius: 4,
    paddingHorizontal: 4,
  },
});
