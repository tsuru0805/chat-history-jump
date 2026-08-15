import { useSyncExternalStore } from 'react'
import type { HistoryStore, HistoryState } from './historyStore'

/** Thin React binding: the store is the source of truth, React only renders snapshots. */
export function useHistoryStore(store: HistoryStore): HistoryState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState)
}
