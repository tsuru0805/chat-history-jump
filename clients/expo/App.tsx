import { StatusBar } from 'expo-status-bar';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Keyboard, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { apiBaseFromEnv, createApi } from './src/api';
import { CalendarModal } from './src/components/CalendarModal';
import { ConversationPicker } from './src/components/ConversationPicker';
import { HistoryList } from './src/components/HistoryList';
import { ScopeSwitch, SearchBar, SearchResults } from './src/components/SearchPanel';
import { HistoryStore } from './src/historyStore';
import { colors } from './src/theme';
import type { DayConversation, DayInfo, GlobalDayInfo, SearchHit } from './src/types';
import { useHistoryStore } from './src/useHistoryStore';

const API_BASE = apiBaseFromEnv();

export default function App() {
  return (
    <SafeAreaProvider>
      <Screen />
    </SafeAreaProvider>
  );
}

function Screen() {
  const store = useMemo(() => new HistoryStore({ api: createApi(API_BASE) }), []);
  useEffect(() => () => store.dispose(), [store]);
  const state = useHistoryStore(store);

  const [searchOpen, setSearchOpen] = useState(false);
  const [resultsVisible, setResultsVisible] = useState(false);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);

  // Bootstrap: health (tz / day start for the dividers), conversation list, open the newest.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      await store.loadHealth();
      await store.loadConversations();
      if (cancelled) return;
      const first = store.getState().conversations[0];
      if (first) void store.open(first.conversation_id);
    })();
    return () => {
      cancelled = true;
    };
  }, [store]);

  const openSearch = useCallback(() => {
    setSearchOpen(true);
    setResultsVisible(true);
  }, []);
  const cancelSearch = useCallback(() => {
    Keyboard.dismiss();
    store.setQuery('');
    setResultsVisible(false);
    setSearchOpen(false);
  }, [store]);
  // §8 rule 4: the hit's conversation_id is read *here*, at tap time — never captured when
  // the list rendered. The hit list itself survives the jump (we only hide the overlay).
  const onPickHit = useCallback(
    (hit: SearchHit) => {
      Keyboard.dismiss();
      setResultsVisible(false);
      void store.jumpTo(hit.conversation_id, hit.seq, 'center');
    },
    [store],
  );

  const openCalendar = useCallback(() => {
    Keyboard.dismiss();
    setCalendarOpen(true);
  }, []);
  // The calendar follows the scope: (re)load whenever it opens or the scope flips under it.
  useEffect(() => {
    if (calendarOpen) void store.loadDays();
  }, [calendarOpen, state.scope, store]);
  const onPickDay = useCallback(
    (d: DayInfo) => {
      const cid = store.getState().cid;
      if (!cid) return;
      setCalendarOpen(false);
      setResultsVisible(false);
      void store.jumpTo(cid, d.first_seq, 'top');
    },
    [store],
  );
  const onPickConversationDay = useCallback(
    (_day: GlobalDayInfo, c: DayConversation) => {
      setCalendarOpen(false);
      setResultsVisible(false);
      void store.jumpTo(c.conversation_id, c.first_seq, 'top');
    },
    [store],
  );

  const onPickConversation = useCallback(
    (cid: string) => {
      setPickerOpen(false);
      setResultsVisible(false);
      void store.open(cid);
    },
    [store],
  );

  const showResults = searchOpen && resultsVisible;

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'left', 'right']}>
      <StatusBar style="dark" />
      <View style={styles.topBar}>
        <Pressable
          onPress={() => setPickerOpen(true)}
          style={styles.titleBtn}
          hitSlop={6}
          testID="conversation-button"
        >
          <Text style={styles.title} numberOfLines={1}>
            {state.cid ?? 'Conversation'}
          </Text>
          <Text style={styles.chevron}>▾</Text>
        </Pressable>
        <View style={styles.actions}>
          <Pressable
            onPress={searchOpen ? cancelSearch : openSearch}
            style={[styles.actionBtn, searchOpen && styles.actionActive]}
            hitSlop={6}
            testID="search-toggle"
          >
            <Text style={[styles.actionText, searchOpen && styles.actionTextActive]}>Search</Text>
          </Pressable>
          <Pressable
            onPress={openCalendar}
            style={styles.actionBtn}
            hitSlop={6}
            testID="calendar-toggle"
          >
            <Text style={styles.actionText}>Calendar</Text>
          </Pressable>
        </View>
      </View>

      {searchOpen && (
        <SearchBar
          store={store}
          state={state}
          onFocus={() => setResultsVisible(true)}
          onCancel={cancelSearch}
        />
      )}

      {state.error && (
        <View style={styles.errorBar}>
          <Text style={styles.errorText} numberOfLines={2}>
            {state.error}
          </Text>
        </View>
      )}

      <View style={styles.body}>
        <HistoryList store={store} state={state} />
        {showResults && (
          <View style={styles.resultsOverlay}>
            <SearchResults store={store} state={state} onPick={onPickHit} />
          </View>
        )}
      </View>

      <CalendarModal
        visible={calendarOpen}
        scope={state.scope}
        days={state.days.conv.list}
        globalDays={state.days.all.list}
        loading={state.scope === 'all' ? state.days.all.loading : state.days.conv.loading}
        // §2: errors are per box — a failed calendar is shown (and retried) on the calendar
        error={state.scope === 'all' ? state.days.all.error : state.days.conv.error}
        onRetry={() => void store.loadDays()}
        onClose={() => setCalendarOpen(false)}
        onPickDay={onPickDay}
        onPickConversationDay={onPickConversationDay}
        scopeSwitch={<ScopeSwitch store={store} state={state} />}
      />
      <ConversationPicker
        visible={pickerOpen}
        conversations={state.conversations}
        current={state.cid}
        onClose={() => setPickerOpen(false)}
        onPick={onPickConversation}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.surface },
  topBar: {
    height: 48,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
    backgroundColor: colors.surface,
  },
  titleBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 1 },
  title: { fontSize: 17, fontWeight: '600', color: colors.text, flexShrink: 1 },
  chevron: { fontSize: 13, color: colors.muted },
  actions: { flexDirection: 'row', gap: 6 },
  actionBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
  },
  actionActive: { backgroundColor: colors.accentSoft },
  actionText: { color: colors.accent, fontSize: 15 },
  actionTextActive: { fontWeight: '600' },
  errorBar: { backgroundColor: colors.dangerSoft, paddingHorizontal: 12, paddingVertical: 6 },
  errorText: { color: colors.danger, fontSize: 12 },
  body: { flex: 1 },
  // Opaque: the hit list covers the stream while it is up, so the two never read as one list.
  resultsOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: colors.surface,
  },
});
