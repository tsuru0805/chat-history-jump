import React, { memo, useCallback, useRef } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { timeLabel } from '../dayKey';
import { activeSearch, type HistoryState, type HistoryStore, type Scope } from '../historyStore';
import { colors, radius } from '../theme';
import type { SearchHit } from '../types';

interface BarProps {
  store: HistoryStore;
  state: HistoryState;
  onFocus: () => void;
  onCancel: () => void;
}

/**
 * Uncontrolled input (pitfalls #13): `defaultValue` + `onChangeText`; we never write the
 * value back, so IME composition (CJK) is not interrupted. The *request* is debounced in
 * the store, not the input.
 */
export function SearchBar({ store, state, onFocus, onCancel }: BarProps) {
  const inputRef = useRef<TextInput>(null);
  const onChangeText = useCallback((t: string) => store.setQuery(t), [store]);
  return (
    <View>
      <View style={styles.bar}>
        <TextInput
          ref={inputRef}
          // `key`: the two scopes are two independent search boxes with their own query
          // (docs §8), so switching scope remounts the field with that box's text. The field
          // is still uncontrolled — its value is never written back on change (pitfalls #13).
          key={state.scope}
          style={styles.input}
          defaultValue={activeSearch(state).query}
          onChangeText={onChangeText}
          onFocus={onFocus}
          placeholder={state.scope === 'all' ? 'Search all chats' : 'Search this conversation'}
          placeholderTextColor={colors.faint}
          autoFocus
          autoCorrect={false}
          autoCapitalize="none"
          returnKeyType="search"
          clearButtonMode="while-editing"
          testID="search-input"
        />
        <Pressable onPress={onCancel} hitSlop={8} testID="search-cancel">
          <Text style={styles.cancel}>Cancel</Text>
        </Pressable>
      </View>
      <ScopeSwitch store={store} state={state} />
    </View>
  );
}

interface ScopeProps {
  store: HistoryStore;
  state: HistoryState;
}

/**
 * docs §8: a segmented control, hidden when the backend only has one conversation.
 * It drives the search *and* the calendar — both are "per conversation" or both "global".
 */
export function ScopeSwitch({ store, state }: ScopeProps) {
  const onPick = useCallback((s: Scope) => store.setScope(s), [store]);
  if (state.conversations.length < 2) return null;
  return (
    <View style={styles.segment} testID="scope-switch">
      {(['conversation', 'all'] as Scope[]).map((s) => {
        const active = state.scope === s;
        return (
          <Pressable
            key={s}
            onPress={() => onPick(s)}
            style={[styles.segmentItem, active && styles.segmentItemActive]}
            testID={`scope-${s}`}
          >
            <Text style={[styles.segmentText, active && styles.segmentTextActive]}>
              {s === 'all' ? 'All chats' : 'This chat'}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

interface ResultsProps {
  store: HistoryStore;
  state: HistoryState;
  /** The whole hit: its `conversation_id` must be read at tap time (docs §8 rule 4). */
  onPick: (hit: SearchHit) => void;
}

export function SearchResults({ store, state, onPick }: ResultsProps) {
  const { tz, cid } = state;
  const search = activeSearch(state);
  const global = state.scope === 'all';
  const onEndReached = useCallback(() => void store.searchLoadMore(), [store]);
  const renderItem = useCallback(
    // Badge the conversation whenever a hit may not be the open one — in global scope
    // always, and in conversation scope after a jump moved the stream elsewhere.
    ({ item }: { item: SearchHit }) => (
      <HitRow
        hit={item}
        tz={tz}
        onPress={onPick}
        showConversation={global || item.conversation_id !== cid}
      />
    ),
    [tz, onPick, global, cid],
  );
  const q = search.query.trim();
  if (!q) {
    return (
      <View style={styles.center}>
        <Text style={styles.hint}>Type to search. Substring match; ASCII case-insensitive.</Text>
      </View>
    );
  }
  return (
    <FlatList
      data={search.hits}
      keyExtractor={hitKey}
      renderItem={renderItem}
      onEndReached={onEndReached}
      onEndReachedThreshold={0.5}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      ItemSeparatorComponent={Separator}
      ListEmptyComponent={
        <View style={styles.center}>
          {search.loading ? (
            <ActivityIndicator color={colors.muted} />
          ) : search.error ? (
            <Text style={styles.error}>{search.error}</Text>
          ) : (
            <Text style={styles.hint}>No results</Text>
          )}
        </View>
      }
      ListFooterComponent={
        <View style={styles.footer}>
          {search.hits.length > 0 && search.loading ? (
            <ActivityIndicator size="small" color={colors.muted} />
          ) : search.hits.length > 0 && !search.hasMore ? (
            <Text style={styles.hint}>End of results</Text>
          ) : null}
          {search.error && search.hits.length > 0 ? (
            <Text style={styles.error}>{search.error}</Text>
          ) : null}
        </View>
      }
      style={styles.list}
      testID="search-results"
    />
  );
}

// seq is unique *within* a conversation only — a global hit list needs both (docs §8 rule 1).
const hitKey = (h: SearchHit) => `${h.conversation_id}#${h.seq}`;
const Separator = () => <View style={styles.sep} />;

/** Newlines are preserved in snippets; collapse them for the one-line preview. */
function oneLine(s: string): string {
  return s.replace(/\s*\n\s*/g, ' ');
}

const HitRow = memo(function HitRow({
  hit,
  tz,
  onPress,
  showConversation,
}: {
  hit: SearchHit;
  tz: string;
  onPress: (hit: SearchHit) => void;
  showConversation: boolean;
}) {
  return (
    <Pressable
      onPress={() => onPress(hit)}
      style={({ pressed }) => [styles.hit, pressed && styles.hitPressed]}
      testID={`hit-${hit.conversation_id}-${hit.seq}`}
    >
      {showConversation && (
        <View style={styles.convRow}>
          <Text style={styles.convBadge} numberOfLines={1}>
            {hit.conversation_id}
          </Text>
        </View>
      )}
      <Text style={styles.hitMeta}>
        {hit.role} · {timeLabel(hit.created_at, tz)} · #{hit.seq}
        {hit.archived ? ' · archived' : ''}
      </Text>
      {/* Three runs, rendered as-is. No offsets, no client-side arithmetic (pitfalls #3). */}
      <Text style={styles.snippet} numberOfLines={2}>
        <Text>{oneLine(hit.snippet_before)}</Text>
        <Text style={styles.match}>{oneLine(hit.snippet_match)}</Text>
        <Text>{oneLine(hit.snippet_after)}</Text>
      </Text>
    </Pressable>
  );
});

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    backgroundColor: colors.surface,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  input: {
    flex: 1,
    height: 36,
    borderRadius: radius - 2,
    backgroundColor: colors.bg,
    paddingHorizontal: 12,
    fontSize: 15,
    color: colors.text,
  },
  cancel: { color: colors.accent, fontSize: 15 },
  segment: {
    flexDirection: 'row',
    alignSelf: 'flex-start',
    marginHorizontal: 12,
    marginBottom: 8,
    padding: 2,
    borderRadius: radius - 4,
    backgroundColor: colors.bg,
  },
  segmentDisabled: { opacity: 0.5 },
  segmentItem: { paddingHorizontal: 12, paddingVertical: 5, borderRadius: radius - 6 },
  segmentItemActive: { backgroundColor: colors.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  segmentText: { fontSize: 13, color: colors.muted },
  segmentTextActive: { color: colors.text, fontWeight: '600' },
  convRow: { flexDirection: 'row' },
  convBadge: {
    fontSize: 11,
    color: colors.accent,
    backgroundColor: colors.accentSoft,
    borderRadius: 4,
    paddingHorizontal: 5,
    paddingVertical: 1,
    overflow: 'hidden',
  },
  list: { flex: 1, backgroundColor: colors.surface },
  hit: { paddingHorizontal: 14, paddingVertical: 10, gap: 3 },
  hitPressed: { backgroundColor: colors.accentSoft },
  hitMeta: { color: colors.faint, fontSize: 11 },
  snippet: { color: colors.text, fontSize: 14, lineHeight: 19 },
  match: { backgroundColor: colors.match, fontWeight: '600' },
  sep: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border, marginLeft: 14 },
  center: { padding: 24, alignItems: 'center' },
  footer: { padding: 12, alignItems: 'center', gap: 6 },
  hint: { color: colors.muted, fontSize: 13 },
  error: { color: colors.danger, fontSize: 13 },
});
