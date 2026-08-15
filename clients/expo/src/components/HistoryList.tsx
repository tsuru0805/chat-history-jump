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
import {
  MOMENTUM_GRACE_MS,
  ScrollGate,
  type EdgeMetrics,
  type PageIntent,
  type PagingCaps,
} from '../scrollGate';
import { colors, radius } from '../theme';
import type { Message } from '../types';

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

  // §4 "The scroll-provenance gate": one boolean, in a pure module (src/scrollGate.ts), that
  // says whether the scrolling happening right now was started by a finger. Paging reads it;
  // nothing else may.
  const gate = useRef(new ScrollGate());
  const grace = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearGrace = useCallback(() => {
    if (grace.current) clearTimeout(grace.current);
    grace.current = null;
  }, []);
  // Every programmatic scroll closes the gate *before* it starts (§4). Both callers below —
  // the store's scroller and a fresh generation (open/jumpTo) — go through here.
  const goProgrammatic = useCallback(() => {
    clearGrace();
    gate.current.programmatic();
  }, [clearGrace]);
  useEffect(() => clearGrace, [clearGrace]);

  // §4 / §6: the one platform-specific call. 'bottom' -> scrollToEnd; 'top'/'center' ->
  // scrollToIndex with viewPosition. Idempotent; the store calls it as often as it likes.
  useEffect(() => {
    store.setScroller((seq, mode) => {
      const list = listRef.current;
      if (!list) return;
      goProgrammatic();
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
  }, [store, goProgrammatic]);

  // A new generation is an open()/jumpTo(): whatever gesture was in flight belongs to the
  // list we just threw away, and the landing scroll that follows is ours (§4).
  useEffect(() => {
    goProgrammatic();
  }, [state.gen, goProgrammatic]);

  const onLayoutChanged = useCallback(() => store.onLayoutChanged(), [store]);

  // Unmounted rows have no layout yet: scroll near the estimated offset so they mount, then
  // let the store re-attempt (bounded so a bad index can never spin).
  const onScrollToIndexFailed = useCallback(
    (info: { index: number; highestMeasuredFrameIndex: number; averageItemLength: number }) => {
      const gen = store.getState().gen;
      if (retries.current.gen !== gen) retries.current = { gen, n: 0 };
      if (retries.current.n >= MAX_SCROLL_TO_INDEX_RETRIES) return;
      retries.current.n += 1;
      goProgrammatic(); // still our own scrolling, even though it is a recovery step
      listRef.current?.scrollToOffset({
        offset: Math.max(0, info.averageItemLength * info.index),
        animated: false,
      });
      setTimeout(() => {
        if (store.getState().pendingAnchor) store.onLayoutChanged();
      }, 60);
    },
    [store, goProgrammatic],
  );

  // Paging is driven by a *user gesture* only — the decision itself lives in ScrollGate, the
  // view just feeds it callbacks and executes what it returns.
  const caps = useCallback((): PagingCaps => {
    const s = store.getState();
    return {
      hasMoreBefore: s.hasMoreBefore,
      hasMoreAfter: s.hasMoreAfter,
      loadingOlder: s.loadingOlder,
      loadingNewer: s.loadingNewer,
    };
  }, [store]);
  const page = useCallback(
    (intent: PageIntent) => {
      if (intent.older) void store.loadOlder();
      if (intent.newer) void store.loadNewer();
    },
    [store],
  );
  const onScrollBeginDrag = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      clearGrace();
      page(gate.current.dragBegin(metricsOf(e.nativeEvent), caps()));
    },
    [caps, clearGrace, page],
  );
  const onScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      page(gate.current.scroll(metricsOf(e.nativeEvent), caps()));
    },
    [caps, page],
  );
  const onScrollEndDrag = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      // The finger left the glass. A drag that stops dead ends the gesture here (the bug this
      // replaced: the flag was only ever cleared by momentum, so a slow drag left it `true`
      // and the next programmatic scroll paged). A flick keeps provenance for its own coast.
      clearGrace();
      page(gate.current.dragEnd(metricsOf(e.nativeEvent), caps(), e.nativeEvent.velocity));
      if (gate.current.awaitingMomentum) {
        grace.current = setTimeout(() => {
          grace.current = null;
          gate.current.momentumGraceExpired(); // the coast never came: close the gate anyway
        }, MOMENTUM_GRACE_MS);
      }
    },
    [caps, clearGrace, page],
  );
  const onMomentumScrollBegin = useCallback(() => {
    clearGrace();
    gate.current.momentumBegin(); // confirms a coast; cannot open the gate on its own
  }, [clearGrace]);
  const onMomentumScrollEnd = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      clearGrace();
      page(gate.current.momentumEnd(metricsOf(e.nativeEvent), caps()));
    },
    [caps, clearGrace, page],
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
        onMomentumScrollBegin={onMomentumScrollBegin}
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

const metricsOf = (e: NativeScrollEvent): EdgeMetrics => ({
  offsetY: e.contentOffset.y,
  contentHeight: e.contentSize.height,
  viewportHeight: e.layoutMeasurement.height,
});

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
