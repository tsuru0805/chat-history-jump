// docs/client-algorithm.md §8 — apps with more than one conversation.
// Four independent boxes: search.conv / search.all / days.conv / days.all.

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

/** scope='all' with a query that returned two hits from two other conversations. */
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

describe('§8 scope: two boxes, nothing shared', () => {
  test('switching scope only changes which box is displayed', async () => {
    const { api, store } = await openedStore();
    store.setQuery('lighthouse');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    api.searchD[0].resolve({ hits: [hit(643)], has_more: true, next_before_seq: 643 });
    await flush();
    const conv = store.getState().search.conv;
    expect(conv.hits.length).toBe(1);
    expect(conv.beforeSeq).toBe(643);
    const convGen = conv.gen;

    store.setScope('all');
    const s = store.getState();
    expect(s.scope).toBe('all');
    // the per-conversation box is untouched — no reset, no generation bump, no copying
    expect(s.search.conv.hits.length).toBe(1);
    expect(s.search.conv.beforeSeq).toBe(643);
    expect(s.search.conv.gen).toBe(convGen);
    // the global box has its own (empty) query and cursor
    expect(s.search.all.hits).toEqual([]);
    expect(s.search.all.cursor).toBeNull();
    expect(activeSearch(s).query).toBe('');
    // switching scope issues no request by itself
    expect(api.searchAllCalls.length).toBe(0);
    expect(api.searchCalls.length).toBe(1);
  });

  test('the two boxes hold their own query and cursor at the same time', async () => {
    const { api, store } = await globalHits();
    expect(store.getState().search.all.query).toBe('lighthouse');
    expect(store.getState().search.conv.query).toBe('');
    store.setScope('conversation');
    store.setQuery('ferry');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    api.searchD[0].resolve({ hits: [hit(377)], has_more: true, next_before_seq: 377 });
    await flush();
    const s = store.getState();
    expect(s.search.conv.query).toBe('ferry');
    expect(s.search.conv.beforeSeq).toBe(377);
    expect(s.search.all.query).toBe('lighthouse'); // still there, untouched
    expect(s.search.all.cursor).toBe('1786435200.0:660');
    expect(typeof s.search.all.cursor).toBe('string');
    expect(typeof s.search.conv.beforeSeq).toBe('number');
  });

  test('the global cursor is passed back verbatim and pages append in server order', async () => {
    const { api, store } = await globalHits();
    expect(api.searchAllCalls[0]).toEqual({ q: 'lighthouse', limit: SEARCH_LIMIT, cursor: undefined });
    void store.searchLoadMore();
    void store.searchLoadMore(); // re-entrancy guard
    expect(api.searchAllCalls.length).toBe(2);
    expect(api.searchAllCalls[1].cursor).toBe('1786435200.0:660'); // opaque, never a seq
    expect(api.searchCalls.length).toBe(0); // the per-conversation endpoint is never used here

    // A page whose rows share a created_at: the server's (created_at, id) order must survive
    // verbatim — a client-side sort by created_at alone would shuffle these two (§8 rule 1).
    const sameSecondA = { ...hit(9, 'demo'), created_at: 1786435200, id: 900 };
    const sameSecondB = { ...hit(4, 'recipes'), created_at: 1786435200, id: 41 };
    api.searchAllD[1].resolve({
      hits: [sameSecondA, sameSecondB],
      has_more: false,
      next_cursor: null,
    });
    await flush();
    const hits = store.getState().search.all.hits;
    expect(hits.map((h) => `${h.conversation_id}#${h.seq}`)).toEqual([
      'trip-planning#1',
      'side-notes#6',
      'demo#9',
      'recipes#4',
    ]);
    expect(hits.map((h) => h.id).slice(2)).toEqual([900, 41]); // not re-sorted by id either
    expect(store.getState().search.all.hasMore).toBe(false);
    void store.searchLoadMore(); // cursor is null now
    expect(api.searchAllCalls.length).toBe(2);
  });

  test('a stale global response never flashes into the hit list, and leaves loading alone', async () => {
    const { api, store } = await openedStore();
    store.setScope('all');
    store.setQuery('light');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    store.setQuery('lighthouse'); // typed while the first request is in flight
    jest.advanceTimersByTime(DEBOUNCE_MS);
    expect(api.searchAllCalls.length).toBe(2);
    api.searchAllD[0].resolve({ hits: [hit(1, 'side-notes')], has_more: false, next_cursor: null });
    await flush();
    expect(store.getState().search.all.hits).toEqual([]);
    expect(store.getState().search.all.loading).toBe(true); // §8 rule 5
    api.searchAllD[1].resolve({ hits: [hit(377, 'demo')], has_more: false, next_cursor: null });
    await flush();
    expect(store.getState().search.all.hits.map((h) => h.seq)).toEqual([377]);
    expect(store.getState().search.all.loading).toBe(false);
  });

  test('a global query change resets hits + cursor so loadMore cannot reuse the old cursor', async () => {
    const { api, store } = await globalHits();
    store.setQuery('ferry');
    const s = store.getState().search.all;
    expect(s.hits).toEqual([]);
    expect(s.cursor).toBeNull();
    expect(s.hasMore).toBe(false);
    void store.searchLoadMore();
    expect(api.searchAllCalls.length).toBe(1); // nothing to page
  });

  test('a global loadMore page that lands after a new query is dropped', async () => {
    const { api, store } = await globalHits();
    void store.searchLoadMore();
    store.setQuery('ferry'); // bumps search.all.gen
    api.searchAllD[1].resolve({ hits: [hit(99, 'demo')], has_more: false, next_cursor: null });
    await flush();
    expect(store.getState().search.all.hits).toEqual([]);
  });
});

describe('§8 cross-conversation jumpTo', () => {
  test('switches cid, bumps gen, drops only days.conv', async () => {
    const { api, store } = await globalHits();
    store.setScope('conversation');
    void store.loadDays();
    api.daysD[0].resolve({ days: [{ day: '2026-08-10', count: 22, first_seq: 306 }] });
    await flush();
    store.setScope('all');
    void store.loadDays();
    api.daysAllD[0].resolve({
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
    const daysGen = store.getState().days.conv.gen;
    const gen = store.getState().gen;

    void store.jumpTo('trip-planning', 1, 'center');
    const s = store.getState();
    expect(s.cid).toBe('trip-planning');
    expect(s.gen).toBe(gen + 1); // one bump covers switch + jump
    expect(s.days.conv.list).toEqual([]); // rule 3
    expect(s.days.conv.gen).toBe(daysGen + 1);
    expect(s.days.conv.cid).toBe('trip-planning');
    expect(s.days.all.list.length).toBe(1); // conversation-independent: survives
    expect(s.search.all.hits.length).toBe(2); // rule 4: the hit list outlives the stream
    expect(api.contextCalls[api.contextCalls.length - 1].cid).toBe('trip-planning');

    api.contextD[api.contextD.length - 1].resolve(ctx(msgs(1, 4), 1, false, true));
    await flush();
    expect(store.getState().messages.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(store.getState().pendingAnchor).toEqual({ seq: 1, gen: gen + 1, mode: 'center' });
    expect(store.getState().flash).toEqual({ seq: 1, gen: gen + 1 });
  });

  test('the hit list survives the jump and can launch another one (rule 4)', async () => {
    const { api, store } = await globalHits();
    const before = store.getState().search.all.hits;
    void store.jumpTo(before[0].conversation_id, before[0].seq, 'center');
    api.contextD[1].resolve(ctx(msgs(1, 4), 1, false, false));
    await flush();
    expect(store.getState().search.all.hits).toBe(before); // same array, untouched
    expect(store.getState().search.all.cursor).toBe('1786435200.0:660');
    // the second hit lives in yet another conversation; its own field is what we jump with
    void store.jumpTo(before[1].conversation_id, before[1].seq, 'center');
    expect(store.getState().cid).toBe('side-notes');
    expect(store.getState().search.all.hits.length).toBe(2);
  });

  test('a slow /conversations/A/days cannot paint A dots on B', async () => {
    const { api, store } = await openedStore();
    void store.loadDays(); // for demo
    void store.jumpTo('trip-planning', 1, 'top');
    api.daysD[0].resolve({ days: [{ day: '2026-08-10', count: 22, first_seq: 306 }] });
    await flush();
    expect(store.getState().days.conv.list).toEqual([]);
    expect(api.contextCalls[1].params).toEqual({ anchor_seq: 1, before: 0, after: 40 });
  });

  test('jumping inside the same conversation keeps the day list', async () => {
    const { api, store } = await openedStore();
    void store.loadDays();
    api.daysD[0].resolve({ days: [{ day: '2026-08-10', count: 22, first_seq: 306 }] });
    await flush();
    const daysGen = store.getState().days.conv.gen;
    void store.jumpTo('demo', 306, 'top');
    expect(store.getState().days.conv.list.length).toBe(1); // untouched
    expect(store.getState().days.conv.gen).toBe(daysGen);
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
    expect(store.getState().cid).toBe('trip-planning');
  });
});

describe('§8 global calendar', () => {
  test('loadDays routes by scope and is generation-guarded', async () => {
    const { api, store } = await openedStore();
    store.setScope('all');
    void store.loadDays();
    expect(api.daysAllCalls).toBe(1);
    expect(api.daysCalls).toEqual([]); // not the per-conversation endpoint
    void store.loadDays(); // second open bumps days.all.gen
    api.daysAllD[0].resolve({ days: [{ day: '2026-08-02', count: 14, conversations: [] }] }); // stale
    await flush();
    expect(store.getState().days.all.list).toEqual([]);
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
    const list = store.getState().days.all.list;
    expect(list.map((d) => d.day)).toEqual(['2026-08-10']);
    expect(list[0].conversations.map((c) => c.conversation_id)).toEqual(['demo', 'trip-planning']);
    expect(store.getState().days.conv.list).toEqual([]); // the other box, untouched
  });

  test('a conversation switch keeps days.all and both hit lists', async () => {
    const { api, store } = await globalHits();
    void store.loadDays();
    api.daysAllD[0].resolve({
      days: [
        {
          day: '2026-08-10',
          count: 26,
          conversations: [{ conversation_id: 'demo', count: 22, first_seq: 306 }],
        },
      ],
    });
    await flush();
    void store.open('trip-planning'); // via the conversation picker
    api.contextD[1].resolve(ctx(msgs(1, 4), 4, false, false));
    await flush();
    expect(store.getState().days.all.list.length).toBe(1);
    expect(store.getState().search.all.hits.length).toBe(2);
    expect(store.getState().days.conv.list).toEqual([]); // cid-dependent: dropped
    expect(store.getState().days.conv.cid).toBe('trip-planning');
  });
});
