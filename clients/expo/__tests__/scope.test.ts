// docs/client-algorithm.md §8 — apps with more than one conversation.

import { DEBOUNCE_MS, HistoryStore, SEARCH_LIMIT, activeSearch } from '../src/historyStore';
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

/** scope='all' with a query that already returned two hits from two other conversations. */
async function globalHits() {
  const { api, store } = await openedStore();
  store.setScope('all');
  store.setQuery('lighthouse');
  jest.advanceTimersByTime(DEBOUNCE_MS);
  api.searchAllD[0].resolve({
    hits: [hit(1, 'trip-planning'), hit(6, 'side-notes')],
    has_more: true,
    next_cursor: '1786435200.0:660',
  });
  await flush();
  return { api, store };
}

describe('§8 scope', () => {
  test('switching scope resets hits + cursor + generation, and re-runs the query globally', async () => {
    const { api, store } = await openedStore();
    store.setQuery('lighthouse');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    expect(api.searchCalls.length).toBe(1);
    api.searchD[0].resolve({ hits: [hit(643)], has_more: true, next_before_seq: 643 });
    await flush();
    expect(store.getState().search.hits.length).toBe(1);
    expect(store.getState().search.cursor).toBe(643);

    store.setScope('all');
    const s = store.getState();
    expect(s.scope).toBe('all');
    expect(s.search.hits).toEqual([]); // hits reset on both slices
    expect(s.search.cursor).toBeNull(); // cursor reset on both slices
    expect(s.globalSearch.hits).toEqual([]);
    expect(s.globalSearch.cursor).toBeNull();
    expect(activeSearch(s).query).toBe('lighthouse'); // the typed text survives

    // the query is re-issued against the *global* endpoint, still debounced
    expect(api.searchAllCalls.length).toBe(0);
    jest.advanceTimersByTime(DEBOUNCE_MS);
    expect(api.searchAllCalls).toEqual([
      { q: 'lighthouse', limit: SEARCH_LIMIT, cursor: undefined },
    ]);
    expect(api.searchCalls.length).toBe(1); // no second per-conversation request
  });

  test('a per-conversation response that lands after the scope switch is dropped', async () => {
    const { api, store } = await openedStore();
    store.setQuery('lighthouse');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    store.setScope('all'); // bumps both search generations
    api.searchD[0].resolve({ hits: [hit(643)], has_more: true, next_before_seq: 643 }); // stale
    await flush();
    expect(store.getState().search.hits).toEqual([]);
    expect(activeSearch(store.getState()).hits).toEqual([]);
  });

  test('the cursor type follows the scope: opaque string out, opaque string back', async () => {
    const { api, store } = await globalHits();
    const g = store.getState().globalSearch;
    expect(g.hits.map((h) => h.conversation_id)).toEqual(['trip-planning', 'side-notes']);
    expect(g.cursor).toBe('1786435200.0:660');
    expect(typeof g.cursor).toBe('string');

    void store.searchLoadMore();
    void store.searchLoadMore(); // re-entrancy guard
    expect(api.searchAllCalls.length).toBe(2);
    expect(api.searchAllCalls[1].cursor).toBe('1786435200.0:660'); // verbatim, never a seq
    expect(api.searchCalls.length).toBe(0); // the per-conversation endpoint is never used here

    api.searchAllD[1].resolve({
      hits: [hit(382, 'demo')],
      has_more: false,
      next_cursor: null,
    });
    await flush();
    expect(store.getState().globalSearch.hits.map((h) => h.seq)).toEqual([1, 6, 382]);
    expect(store.getState().globalSearch.hasMore).toBe(false);
    void store.searchLoadMore(); // nothing more
    expect(api.searchAllCalls.length).toBe(2);
  });

  test('switching back never sends a string cursor to the per-conversation search', async () => {
    const { api, store } = await globalHits();
    store.setScope('conversation');
    expect(store.getState().search.cursor).toBeNull();
    expect(store.getState().globalSearch.hits).toEqual([]);
    jest.advanceTimersByTime(DEBOUNCE_MS);
    const last = api.searchCalls[api.searchCalls.length - 1];
    expect(last).toEqual({ cid: 'demo', q: 'lighthouse', limit: SEARCH_LIMIT, beforeSeq: undefined });
    expect(api.searchAllCalls.length).toBe(1); // no extra global request
  });

  test('a stale global response never flashes into the hit list', async () => {
    const { api, store } = await openedStore();
    store.setScope('all');
    store.setQuery('light');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    store.setQuery('lighthouse'); // typed while the first request is in flight
    jest.advanceTimersByTime(DEBOUNCE_MS);
    expect(api.searchAllCalls.length).toBe(2);
    api.searchAllD[0].resolve({ hits: [hit(1, 'side-notes')], has_more: false, next_cursor: null });
    await flush();
    expect(store.getState().globalSearch.hits).toEqual([]);
    api.searchAllD[1].resolve({ hits: [hit(377, 'demo')], has_more: false, next_cursor: null });
    await flush();
    expect(store.getState().globalSearch.hits.map((h) => h.seq)).toEqual([377]);
  });

  test('a global loadMore page that lands after a scope switch is dropped', async () => {
    const { api, store } = await globalHits();
    void store.searchLoadMore();
    store.setScope('conversation'); // bumps globalSearch.gen
    api.searchAllD[1].resolve({ hits: [hit(99, 'demo')], has_more: false, next_cursor: null });
    await flush();
    expect(store.getState().globalSearch.hits).toEqual([]);
  });
});

describe('§8 cross-conversation jumpTo', () => {
  test('switches cid, bumps gen, drops the per-conversation day list', async () => {
    const { api, store } = await globalHits();
    // a per-conversation calendar for `demo` is loaded and visible
    store.setScope('conversation');
    void store.loadDays();
    api.daysD[0].resolve({ days: [{ day: '2026-08-10', count: 22, first_seq: 306 }] });
    await flush();
    expect(store.getState().days.list.length).toBe(1);
    const daysGen = store.getState().days.gen;
    const gen = store.getState().gen;

    void store.jumpTo('trip-planning', 1, 'center');
    const s = store.getState();
    expect(s.cid).toBe('trip-planning');
    expect(s.gen).toBe(gen + 1); // one bump covers switch + jump
    expect(s.days.list).toEqual([]); // rule 3
    expect(s.days.gen).toBe(daysGen + 1);
    expect(api.contextCalls[api.contextCalls.length - 1].cid).toBe('trip-planning');

    api.contextD[api.contextD.length - 1].resolve(ctx(msgs(1, 4), 1, false, true));
    await flush();
    expect(store.getState().messages.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(store.getState().pendingAnchor).toEqual({ seq: 1, gen: gen + 1, mode: 'center' });
    expect(store.getState().flash).toEqual({ seq: 1, gen: gen + 1 });
  });

  test('the hit list survives the jump (rule 4)', async () => {
    const { api, store } = await globalHits();
    const before = store.getState().globalSearch.hits;
    void store.jumpTo('trip-planning', 1, 'center');
    api.contextD[1].resolve(ctx(msgs(1, 4), 1, false, false));
    await flush();
    expect(store.getState().globalSearch.hits).toBe(before); // same array, untouched
    expect(store.getState().globalSearch.cursor).toBe('1786435200.0:660');
    // and it can be used again, into yet another conversation
    void store.jumpTo('side-notes', 6, 'center');
    expect(store.getState().cid).toBe('side-notes');
    expect(store.getState().globalSearch.hits.length).toBe(2);
  });

  test('a slow per-conversation days response cannot paint over the new conversation', async () => {
    const { api, store } = await openedStore();
    void store.loadDays(); // for demo
    void store.jumpTo('trip-planning', 1, 'top');
    api.daysD[0].resolve({ days: [{ day: '2026-08-10', count: 22, first_seq: 306 }] });
    await flush();
    expect(store.getState().days.list).toEqual([]);
    expect(api.contextCalls[1].params).toEqual({ anchor_seq: 1, before: 0, after: 40 });
  });

  test('jumping inside the same conversation keeps the day list and the loaded window semantics', async () => {
    const { api, store } = await openedStore();
    void store.loadDays();
    api.daysD[0].resolve({ days: [{ day: '2026-08-10', count: 22, first_seq: 306 }] });
    await flush();
    const daysGen = store.getState().days.gen;
    void store.jumpTo('demo', 306, 'top');
    expect(store.getState().days.list.length).toBe(1); // untouched
    expect(store.getState().days.gen).toBe(daysGen);
    expect(store.getState().messages.length).toBe(41); // old window still shown while loading
    api.contextD[1].resolve(ctx(msgs(306, 346), 306, true, true));
    await flush();
    expect(store.getState().messages.map((m) => m.seq)[0]).toBe(306);
  });

  test('a stale context page from the old conversation is dropped', async () => {
    const { api, store } = await openedStore();
    void store.loadOlder(); // for demo, gen 1
    void store.jumpTo('trip-planning', 1, 'center'); // gen 2
    api.contextD[2].resolve(ctx(msgs(1, 4), 1, false, false));
    await flush();
    api.contextD[1].resolve(ctx(msgs(560, 600), 600)); // demo's page, late
    await flush();
    expect(store.getState().messages.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(store.getState().loadingOlder).toBe(false);
  });
});

describe('§8 global calendar', () => {
  test('loadDays routes by scope and is generation-guarded', async () => {
    const { api, store } = await openedStore();
    store.setScope('all');
    void store.loadDays();
    expect(api.daysAllCalls).toBe(1);
    expect(api.daysCalls).toEqual([]); // not the per-conversation endpoint
    void store.loadDays(); // second open bumps globalDays.gen
    api.daysAllD[0].resolve({
      days: [{ day: '2026-08-02', count: 14, conversations: [] }],
    }); // stale
    await flush();
    expect(store.getState().globalDays.list).toEqual([]);
    api.daysAllD[1].resolve({
      days: [
        {
          day: '2026-08-10',
          count: 26,
          conversations: [
            { conversation_id: 'demo', count: 22, first_seq: 306 },
            { conversation_id: 'trip-planning', count: 4, first_seq: 1 },
          ],
        },
      ],
    });
    await flush();
    const list = store.getState().globalDays.list;
    expect(list.map((d) => d.day)).toEqual(['2026-08-10']);
    expect(list[0].conversations.map((c) => c.conversation_id)).toEqual(['demo', 'trip-planning']);
    expect(store.getState().days.list).toEqual([]); // per-conversation slice untouched
  });

  test('a conversation switch does not discard the global calendar or the global hits', async () => {
    const { api, store } = await globalHits();
    void store.loadDays();
    api.daysAllD[0].resolve({
      days: [{ day: '2026-08-10', count: 26, conversations: [{ conversation_id: 'demo', count: 22, first_seq: 306 }] }],
    });
    await flush();
    void store.open('trip-planning'); // via the conversation picker
    api.contextD[1].resolve(ctx(msgs(1, 4), 4, false, false));
    await flush();
    expect(store.getState().globalDays.list.length).toBe(1); // cid-independent
    expect(store.getState().globalSearch.hits.length).toBe(2);
    expect(store.getState().days.list).toEqual([]); // cid-dependent: dropped
  });
});
