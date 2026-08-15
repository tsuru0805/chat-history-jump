import { useSyncExternalStore } from 'react';
import type { HistoryState, HistoryStore } from './historyStore';

/** Thin React binding: re-render on any store change; the store owns all logic. */
export function useHistoryStore(store: HistoryStore): HistoryState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
