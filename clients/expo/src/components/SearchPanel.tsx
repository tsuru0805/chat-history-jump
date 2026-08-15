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
import type { HistoryState, HistoryStore } from '../historyStore';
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
    <View style={styles.bar}>
      <TextInput
        ref={inputRef}
        style={styles.input}
        defaultValue={state.search.query}
        onChangeText={onChangeText}
        onFocus={onFocus}
        placeholder="Search this conversation"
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
  );
}

interface ResultsProps {
  store: HistoryStore;
  state: HistoryState;
  onPick: (seq: number) => void;
}

export function SearchResults({ store, state, onPick }: ResultsProps) {
  const { search, tz } = state;
  const onEndReached = useCallback(() => void store.searchLoadMore(), [store]);
  const renderItem = useCallback(
    ({ item }: { item: SearchHit }) => <HitRow hit={item} tz={tz} onPress={onPick} />,
    [tz, onPick],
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

const hitKey = (h: SearchHit) => String(h.seq);
const Separator = () => <View style={styles.sep} />;

/** Newlines are preserved in snippets; collapse them for the one-line preview. */
function oneLine(s: string): string {
  return s.replace(/\s*\n\s*/g, ' ');
}

const HitRow = memo(function HitRow({
  hit,
  tz,
  onPress,
}: {
  hit: SearchHit;
  tz: string;
  onPress: (seq: number) => void;
}) {
  return (
    <Pressable
      onPress={() => onPress(hit.seq)}
      style={({ pressed }) => [styles.hit, pressed && styles.hitPressed]}
      testID={`hit-${hit.seq}`}
    >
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
