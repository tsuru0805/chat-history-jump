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

describe('search (per conversation)', () => {
  test('debounces the request, not the input', async () => {
    const { api, store } = await openedStore();
    store.setQuery('l');
    store.setQuery('li');
    store.setQuery('lig');
    jest.advanceTimersByTime(DEBOUNCE_MS - 1);
    expect(api.searchCalls.length).toBe(0);
    jest.advanceTimersByTime(1);
    expect(api.searchCalls).toEqual([
      { cid: 'demo', q: 'lig', limit: SEARCH_LIMIT, beforeSeq: undefined },
    ]);
    expect(store.getState().search.conv.loading).toBe(true);
    api.searchD[0].resolve({ hits: [hit(643), hit(602)], has_more: true, next_before_seq: 602 });
    await flush();
    const s = store.getState().search.conv;
    expect(s.hits.map((h) => h.seq)).toEqual([643, 602]); // server order, untouched
    expect(s.hasMore).toBe(true);
    expect(s.beforeSeq).toBe(602);
    expect(s.loading).toBe(false);
    expect(s.query).toBe('lig');
  });

  test('every query change resets hits + cursor + hasMore', async () => {
    const { api, store } = await openedStore();
    store.setQuery('x');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    api.searchD[0].resolve({ hits: [hit(10)], has_more: true, next_before_seq: 10 });
    await flush();
    expect(store.getState().search.conv.hits.length).toBe(1);
    store.setQuery('xy'); // must not leave the old query's hits or cursor behind
    const s = store.getState().search.conv;
    expect(s.hits).toEqual([]);
    expect(s.beforeSeq).toBeNull();
    expect(s.hasMore).toBe(false);
    // ... so a loadMore now cannot page the new query with the old cursor
    void store.searchLoadMore();
    expect(api.searchCalls.length).toBe(1);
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
    expect(store.getState().search.conv.hits).toEqual([]);
    // §8 rule 5: the stale response must not clear the live request's loading flag
    expect(store.getState().search.conv.loading).toBe(true);
    api.searchD[1].resolve({ hits: [hit(643)], has_more: false, next_before_seq: null });
    await flush();
    expect(store.getState().search.conv.hits.map((h) => h.seq)).toEqual([643]);
    expect(store.getState().search.conv.loading).toBe(false);
  });

  test('clearing the query cancels the pending debounce and empties hits', async () => {
    const { api, store } = await openedStore();
    store.setQuery('x');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    api.searchD[0].resolve({ hits: [hit(10)], has_more: false, next_before_seq: null });
    await flush();
    expect(store.getState().search.conv.hits.length).toBe(1);
    store.setQuery('xy');
    store.setQuery('   '); // whitespace-only == empty (server would 400)
    jest.advanceTimersByTime(DEBOUNCE_MS * 2);
    expect(api.searchCalls.length).toBe(1);
    expect(store.getState().search.conv.hits).toEqual([]);
    expect(store.getState().search.conv.hasMore).toBe(false);
    expect(store.getState().search.conv.loading).toBe(false);
  });

  test('loadMore pages with the cursor and appends in server order', async () => {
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
    expect(store.getState().search.conv.hits.map((h) => h.seq)).toEqual([643, 602, 561]);
    expect(store.getState().search.conv.hasMore).toBe(false);
    void store.searchLoadMore(); // nothing more
    expect(api.searchCalls.length).toBe(2);
  });

  test('a loadMore page for a superseded query is dropped and leaves loading alone', async () => {
    const { api, store } = await openedStore();
    store.setQuery('q2');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    api.searchD[0].resolve({ hits: [hit(9)], has_more: true, next_before_seq: 9 });
    await flush();
    void store.searchLoadMore(); // in flight for q2
    store.setQuery('q3'); // resets hits/cursor; q2's page is now stale
    expect(store.getState().search.conv.hits).toEqual([]);
    api.searchD[1].resolve({ hits: [hit(8)], has_more: false, next_before_seq: null });
    await flush();
    expect(store.getState().search.conv.hits).toEqual([]); // not appended
    jest.advanceTimersByTime(DEBOUNCE_MS);
    api.searchD[2].resolve({ hits: [hit(7)], has_more: false, next_before_seq: null });
    await flush();
    expect(store.getState().search.conv.hits.map((h) => h.seq)).toEqual([7]);
  });

  test('hits survive a conversation switch, but their cursor is never sent to the new one', async () => {
    const { api, store } = await openedStore();
    store.setQuery('q');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    expect(api.searchCalls[0].cid).toBe('demo');
    api.searchD[0].resolve({ hits: [hit(643)], has_more: true, next_before_seq: 643 });
    await flush();
    expect(store.getState().search.conv.cid).toBe('demo');

    void store.open('other'); // §8: only days.conv is dropped; the hit list stays
    expect(store.getState().search.conv.hits.map((h) => h.seq)).toEqual([643]);
    expect(store.getState().search.conv.hits[0].conversation_id).toBe('demo');
    void store.searchLoadMore(); // would otherwise send demo's before_seq to `other`
    expect(api.searchCalls.length).toBe(1);
  });

  test('a per-conversation response that arrives after a switch is dropped', async () => {
    const { api, store } = await openedStore();
    store.setQuery('q');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    void store.open('other');
    api.searchD[0].resolve({ hits: [hit(643)], has_more: false, next_before_seq: null });
    await flush();
    expect(store.getState().search.conv.hits).toEqual([]);
  });
});

describe('days (per conversation)', () => {
  test('loadDays is generation-guarded across a conversation switch', async () => {
    const { api, store } = await openedStore();
    void store.loadDays();
    void store.open('other');
    api.daysD[0].resolve({ days: [{ day: '2026-07-15', count: 1, first_seq: 1 }] });
    await flush();
    expect(store.getState().days.conv.list).toEqual([]);
    void store.loadDays();
    api.daysD[1].resolve({ days: [{ day: '2026-08-01', count: 2, first_seq: 7 }] });
    await flush();
    expect(store.getState().days.conv.list.map((d) => d.day)).toEqual(['2026-08-01']);
    expect(store.getState().days.conv.cid).toBe('other');
    expect(api.daysCalls).toEqual(['demo', 'other']);
  });
});
