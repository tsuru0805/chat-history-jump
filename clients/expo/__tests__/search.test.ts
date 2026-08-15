import { DEBOUNCE_MS, HistoryStore, SEARCH_LIMIT } from '../src/historyStore';
import { ctx, fakeApi, flush, hit, msgs } from './helpers';

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

async function openedStore() {
  const api = fakeApi();
  const store = new HistoryStore({ api });
  void store.open('demo');
  api.contextD[0].resolve(ctx(msgs(600, 640), 640));
  await flush();
  return { api, store };
}

describe('search', () => {
  test('debounces the request, not the input', async () => {
    const { api, store } = await openedStore();
    store.setQuery('l');
    store.setQuery('li');
    store.setQuery('lig');
    jest.advanceTimersByTime(DEBOUNCE_MS - 1);
    expect(api.searchCalls.length).toBe(0);
    jest.advanceTimersByTime(1);
    expect(api.searchCalls).toEqual([{ cid: 'demo', q: 'lig', limit: SEARCH_LIMIT, beforeSeq: undefined }]);
    expect(store.getState().search.loading).toBe(true);
    api.searchD[0].resolve({ hits: [hit(643), hit(602)], has_more: true, next_before_seq: 602 });
    await flush();
    const s = store.getState().search;
    expect(s.hits.map((h) => h.seq)).toEqual([643, 602]);
    expect(s.hasMore).toBe(true);
    expect(s.cursor).toBe(602);
    expect(s.loading).toBe(false);
    expect(s.query).toBe('lig');
  });

  test('a response for a superseded query never flashes into the hit list', async () => {
    const { api, store } = await openedStore();
    store.setQuery('lighthouse');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    expect(api.searchCalls.length).toBe(1);
    store.setQuery('lighthouse 🌊'); // typed while the first request is in flight
    jest.advanceTimersByTime(DEBOUNCE_MS);
    expect(api.searchCalls.length).toBe(2);
    api.searchD[0].resolve({ hits: [hit(1)], has_more: false, next_before_seq: null }); // stale
    await flush();
    expect(store.getState().search.hits).toEqual([]);
    api.searchD[1].resolve({ hits: [hit(643)], has_more: false, next_before_seq: null });
    await flush();
    expect(store.getState().search.hits.map((h) => h.seq)).toEqual([643]);
    expect(store.getState().search.loading).toBe(false);
  });

  test('clearing the query cancels the pending debounce and empties hits', async () => {
    const { api, store } = await openedStore();
    store.setQuery('x');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    api.searchD[0].resolve({ hits: [hit(10)], has_more: false, next_before_seq: null });
    await flush();
    expect(store.getState().search.hits.length).toBe(1);
    store.setQuery('xy');
    store.setQuery('   '); // whitespace-only == empty (server would 400)
    jest.advanceTimersByTime(DEBOUNCE_MS * 2);
    expect(api.searchCalls.length).toBe(1);
    expect(store.getState().search.hits).toEqual([]);
    expect(store.getState().search.hasMore).toBe(false);
  });

  test('loadMore pages with the cursor and appends; stale pages are dropped', async () => {
    const { api, store } = await openedStore();
    store.setQuery('q');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    api.searchD[0].resolve({ hits: [hit(643), hit(602)], has_more: true, next_before_seq: 602 });
    await flush();
    void store.searchLoadMore();
    void store.searchLoadMore(); // guarded by loading
    expect(api.searchCalls.length).toBe(2);
    expect(api.searchCalls[1].beforeSeq).toBe(602);
    api.searchD[1].resolve({ hits: [hit(561)], has_more: false, next_before_seq: null });
    await flush();
    expect(store.getState().search.hits.map((h) => h.seq)).toEqual([643, 602, 561]);
    expect(store.getState().search.hasMore).toBe(false);
    void store.searchLoadMore(); // nothing more
    expect(api.searchCalls.length).toBe(2);

    // stale page: query changes while loadMore in flight
    store.setQuery('q2');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    api.searchD[2].resolve({ hits: [hit(9)], has_more: true, next_before_seq: 9 });
    await flush();
    void store.searchLoadMore();
    store.setQuery('q3');
    api.searchD[3].resolve({ hits: [hit(8)], has_more: false, next_before_seq: null });
    await flush();
    // q3 has not run yet (debounce); q2's first page stays visible per docs §2, but the
    // in-flight q2 *loadMore* page (hit 8) is dropped, not appended.
    expect(store.getState().search.hits.map((h) => h.seq)).toEqual([9]);
    jest.advanceTimersByTime(DEBOUNCE_MS);
    api.searchD[4].resolve({ hits: [hit(7)], has_more: false, next_before_seq: null });
    await flush();
    expect(store.getState().search.hits.map((h) => h.seq)).toEqual([7]);
  });

  test('switching conversation drops in-flight hits and re-runs the query there', async () => {
    const { api, store } = await openedStore();
    store.setQuery('q');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    expect(api.searchCalls[0].cid).toBe('demo');
    void store.open('other');
    api.searchD[0].resolve({ hits: [hit(643)], has_more: false, next_before_seq: null }); // for demo
    await flush();
    expect(store.getState().search.hits).toEqual([]);
    jest.advanceTimersByTime(DEBOUNCE_MS);
    expect(api.searchCalls[1]).toMatchObject({ cid: 'other', q: 'q' });
    expect(store.getState().search.query).toBe('q');
  });
});

describe('days', () => {
  test('loadDays is generation-guarded across a conversation switch', async () => {
    const { api, store } = await openedStore();
    void store.loadDays();
    void store.open('other');
    api.daysD[0].resolve({ days: [{ day: '2026-07-15', count: 1, first_seq: 1 }] });
    await flush();
    expect(store.getState().days.list).toEqual([]);
    void store.loadDays();
    api.daysD[1].resolve({ days: [{ day: '2026-08-01', count: 2, first_seq: 7 }] });
    await flush();
    expect(store.getState().days.list.map((d) => d.day)).toEqual(['2026-08-01']);
    expect(api.daysCalls).toEqual(['demo', 'other']);
  });
});
