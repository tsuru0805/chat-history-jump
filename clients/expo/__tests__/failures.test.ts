// docs/client-algorithm.md §2 "When a request fails".
//
// The rule is the mirror image of the stale-response rule: a failure is handled by its owner
// and nobody else. Three consequences, each of which only ever shows up on a bad network, so
// each gets tests here rather than a simulator run:
//   1. a stale failure must not clear a live request's flag;
//   2. a failed loadOlder must reset loadingOlder, or the stream is silently frozen;
//   3. errors are per box — a failed search must not blank the stream, and a failed `days`
//      load must not read as "this conversation has nothing".

import { DEBOUNCE_MS, HistoryStore, PAGE } from '../src/historyStore';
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

describe('open()', () => {
  test('a failure surfaces on the stream and can be retried', async () => {
    const api = fakeApi();
    const store = new HistoryStore({ api });
    void store.open('demo');
    api.contextD[0].reject(new Error('connection refused'));
    await flush();
    let s = store.getState();
    expect(s.error).toMatch(/connection refused/);
    expect(s.loading).toBe(false); // the request that set it clears it
    expect(s.messages).toEqual([]);
    expect(s.pendingAnchor).toBeNull(); // nothing to land on

    void store.open('demo'); // retry: same conversation, so no reset of the other boxes
    expect(store.getState().error).toBeNull();
    api.contextD[1].resolve(ctx(msgs(600, 640), 640));
    await flush();
    s = store.getState();
    expect(s.messages.length).toBe(41);
    expect(s.error).toBeNull();
    expect(s.pendingAnchor).toEqual({ seq: 640, gen: s.gen, mode: 'bottom' });
  });

  test('a stale failure never touches the live generation', async () => {
    const api = fakeApi();
    const store = new HistoryStore({ api });
    void store.open('a');
    void store.open('b'); // the user moved on; gen 2 owns `loading` now
    api.contextD[0].reject(new Error('a died')); // gen 1's failure, late
    await flush();
    expect(store.getState().error).toBeNull(); // ignored completely
    expect(store.getState().loading).toBe(true); // gen 2 is still loading
    expect(store.getState().cid).toBe('b');
    api.contextD[1].resolve(ctx(msgs(1, 4), 4, false, false));
    await flush();
    expect(store.getState().loading).toBe(false);
    expect(store.getState().messages.length).toBe(4);
  });
});

describe('jumpTo()', () => {
  test('a failed jump inside the conversation leaves the loaded window alone', async () => {
    const { api, store } = await openedStore();
    void store.jumpTo('demo', 306, 'center');
    api.contextD[1].reject(new Error('anchor rejected'));
    await flush();
    const s = store.getState();
    expect(s.error).toMatch(/anchor rejected/);
    expect(s.loading).toBe(false);
    expect(s.messages.length).toBe(41); // a failed jump must not empty the stream
    expect(s.pendingAnchor).toBeNull();
  });

  test('a stale jump failure leaves the live jump loading', async () => {
    const { api, store } = await openedStore();
    void store.jumpTo('demo', 306, 'center'); // gen 2
    void store.jumpTo('demo', 400, 'center'); // gen 3 — the live one
    api.contextD[1].reject(new Error('too late'));
    await flush();
    expect(store.getState().error).toBeNull();
    expect(store.getState().loading).toBe(true);
    api.contextD[2].resolve(ctx(msgs(380, 420), 400, true, true));
    await flush();
    expect(store.getState().loading).toBe(false);
    expect(store.getState().error).toBeNull();
  });
});

describe('paging', () => {
  test('a failed loadOlder resets loadingOlder — the stream must never freeze', async () => {
    const { api, store } = await openedStore();
    void store.loadOlder();
    expect(store.getState().loadingOlder).toBe(true);
    api.contextD[1].reject(new Error('page died'));
    await flush();
    expect(store.getState().loadingOlder).toBe(false); // consequence 2
    expect(store.getState().error).toMatch(/page died/);
    expect(store.getState().messages.length).toBe(41); // and the rows we had are still here

    void store.loadOlder(); // the user scrolls up again: it must actually try again
    expect(api.contextCalls.length).toBe(3);
    expect(api.contextCalls[2].params).toEqual({ anchor_seq: 600, before: PAGE, after: 0 });
    api.contextD[2].resolve(ctx(msgs(560, 600), 600));
    await flush();
    expect(store.getState().messages.map((m) => m.seq)[0]).toBe(560);
    expect(store.getState().loadingOlder).toBe(false);
  });

  test('a failed loadNewer resets loadingNewer and keeps the rows', async () => {
    const api = fakeApi();
    const store = new HistoryStore({ api });
    void store.open('demo');
    api.contextD[0].resolve(ctx(msgs(600, 640), 640, true, true));
    await flush();
    void store.loadNewer();
    expect(store.getState().loadingNewer).toBe(true);
    api.contextD[1].reject(new Error('page died'));
    await flush();
    expect(store.getState().loadingNewer).toBe(false);
    expect(store.getState().messages.length).toBe(41);
  });

  test('a stale page failure must not unlock the live generation flag', async () => {
    const { api, store } = await openedStore();
    void store.loadOlder(); // gen 1's page — contextD[1]
    void store.jumpTo('demo', 306, 'center'); // gen 2 resets the paging flags and owns them
    void store.loadOlder(); // gen 2's page — contextD[3]
    expect(api.contextCalls.length).toBe(4);
    expect(store.getState().loadingOlder).toBe(true); // set by gen 2

    api.contextD[1].reject(new Error('gen 1 page died')); // the dead generation's failure
    await flush();
    // The classic form of this bug is a `finally` clearing `loading` unconditionally, which
    // silently unlocks whichever request is running now — two pages on the same cursor.
    expect(store.getState().error).toBeNull();
    expect(store.getState().loadingOlder).toBe(true); // still gen 2's flag

    api.contextD[3].resolve(ctx(msgs(560, 600), 600));
    await flush();
    expect(store.getState().loadingOlder).toBe(false); // cleared by its owner
    expect(store.getState().messages.map((m) => m.seq)[0]).toBe(560);
  });
});

describe('search failures are the search box own', () => {
  test('a failed query shows on the box and never blanks the stream', async () => {
    const { api, store } = await openedStore();
    store.setQuery('lighthouse');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    api.searchD[0].reject(new Error('search 500'));
    await flush();
    const s = store.getState();
    expect(s.search.conv.error).toMatch(/search 500/);
    expect(s.search.conv.loading).toBe(false);
    expect(s.error).toBeNull(); // consequence 3: per box
    expect(s.messages.length).toBe(41); // the stream is untouched
  });

  test('a failed loadMore keeps the hits already on screen', async () => {
    const { api, store } = await openedStore();
    store.setQuery('lighthouse');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    api.searchD[0].resolve({ hits: [hit(643), hit(602)], has_more: true, next_before_seq: 602 });
    await flush();
    void store.searchLoadMore();
    api.searchD[1].reject(new Error('page 2 died'));
    await flush();
    const s = store.getState().search.conv;
    expect(s.hits.map((h) => h.seq)).toEqual([643, 602]); // leave loaded data alone
    expect(s.loading).toBe(false); // …and the box can be paged again
    expect(s.error).toMatch(/page 2 died/);
    expect(s.beforeSeq).toBe(602);
    void store.searchLoadMore();
    expect(api.searchCalls.length).toBe(3);
  });

  test('a stale search failure leaves the live request loading', async () => {
    const { api, store } = await openedStore();
    store.setQuery('light');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    store.setQuery('lighthouse'); // bumps search.conv.gen while the first is in flight
    jest.advanceTimersByTime(DEBOUNCE_MS);
    api.searchD[0].reject(new Error('first query died'));
    await flush();
    expect(store.getState().search.conv.error).toBeNull(); // not ours to report
    expect(store.getState().search.conv.loading).toBe(true); // nor ours to clear
    api.searchD[1].resolve({ hits: [hit(643)], has_more: false, next_before_seq: null });
    await flush();
    expect(store.getState().search.conv.loading).toBe(false);
    expect(store.getState().search.conv.hits.length).toBe(1);
  });

  test('the global box fails on its own, and a stream failure does not touch it', async () => {
    const { api, store } = await openedStore();
    store.setScope('all');
    store.setQuery('bakery');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    api.searchAllD[0].resolve({ hits: [hit(1, 'trip-planning')], has_more: true, next_cursor: 'c1' });
    await flush();
    void store.searchLoadMore();
    api.searchAllD[1].reject(new Error('global page died'));
    await flush();
    let s = store.getState();
    expect(s.search.all.hits.length).toBe(1); // kept
    expect(s.search.all.cursor).toBe('c1'); // still pageable after a retry
    expect(s.search.all.error).toMatch(/global page died/);
    expect(s.search.all.loading).toBe(false);
    expect(s.search.conv.error).toBeNull();
    expect(s.error).toBeNull();

    void store.jumpTo('trip-planning', 1, 'center'); // now the *stream* fails
    api.contextD[1].reject(new Error('context died'));
    await flush();
    s = store.getState();
    expect(s.error).toMatch(/context died/);
    expect(s.search.all.hits.length).toBe(1); // the hit list outlives it (§8 rule 4)
    expect(s.search.all.error).toMatch(/global page died/); // its own error, untouched
  });

  test('a stale global failure leaves the live request loading', async () => {
    const { api, store } = await openedStore();
    store.setScope('all');
    store.setQuery('bake');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    store.setQuery('bakery');
    jest.advanceTimersByTime(DEBOUNCE_MS);
    api.searchAllD[0].reject(new Error('first global query died'));
    await flush();
    expect(store.getState().search.all.error).toBeNull();
    expect(store.getState().search.all.loading).toBe(true);
  });
});

// Consequence 3 by name: "a failed `days` load must not look like 'this conversation has no
// messages'". The calendar box owns the error and renders it (CalendarModal `cal-error`).
describe('days failures are the calendar box own', () => {
  test('a failed load keeps the days it had, and never touches the stream', async () => {
    const { api, store } = await openedStore();
    void store.loadDays();
    api.daysD[0].resolve({ days: [{ day: '2026-08-10', count: 22, first_seq: 306 }] });
    await flush();

    void store.loadDays(); // reopened; this one dies
    api.daysD[1].reject(new Error('network down'));
    await flush();

    const s = store.getState();
    expect(s.days.conv.error).toMatch(/network down/);
    expect(s.days.conv.loading).toBe(false); // the request that set it clears it
    expect(s.days.conv.list.map((d) => d.day)).toEqual(['2026-08-10']); // data survives
    expect(s.error).toBeNull(); // not a stream error
    expect(s.messages.length).toBe(41); // and the stream is untouched
    expect(s.days.all.error).toBeNull(); // the other calendar box, untouched

    void store.loadDays(); // retry (the user's job — we never auto-retry)
    expect(store.getState().days.conv.error).toBeNull(); // cleared by its own request
    api.daysD[2].resolve({ days: [{ day: '2026-08-11', count: 3, first_seq: 400 }] });
    await flush();
    expect(store.getState().days.conv.list.map((d) => d.day)).toEqual(['2026-08-11']);
    expect(store.getState().days.conv.error).toBeNull();
  });

  test('a stale failure leaves the live request alone', async () => {
    const { api, store } = await openedStore();
    void store.loadDays(); // dg 1
    void store.loadDays(); // dg 2 — the live one, and the owner of `loading`
    api.daysD[0].reject(new Error('too late'));
    await flush();
    expect(store.getState().days.conv.loading).toBe(true); // still the live request's flag
    expect(store.getState().days.conv.error).toBeNull(); // and no error for a dead request
    api.daysD[1].resolve({ days: [{ day: '2026-08-10', count: 22, first_seq: 306 }] });
    await flush();
    expect(store.getState().days.conv.loading).toBe(false);
    expect(store.getState().days.conv.list.length).toBe(1);
  });

  test('a stale failure after a conversation switch is ignored completely', async () => {
    const { api, store } = await openedStore();
    void store.loadDays(); // for demo
    void store.open('other'); // bumps days.conv.gen (§8 rule 3)
    api.daysD[0].reject(new Error('demo days died'));
    await flush();
    expect(store.getState().days.conv.error).toBeNull();
    expect(store.getState().days.conv.cid).toBe('other');
    expect(store.getState().error).toBeNull();
  });

  test('the global calendar has its own error', async () => {
    const { api, store } = await openedStore();
    store.setScope('all');
    void store.loadDays();
    api.daysAllD[0].reject(new Error('global boom'));
    await flush();
    const s = store.getState();
    expect(s.days.all.error).toMatch(/global boom/);
    expect(s.days.all.loading).toBe(false);
    expect(s.days.conv.error).toBeNull();
    expect(s.error).toBeNull();
  });

  test('a failed calendar is distinguishable from an empty one', async () => {
    const { api, store } = await openedStore();
    void store.loadDays();
    api.daysD[0].reject(new Error('down'));
    await flush();
    const d = store.getState().days.conv;
    // What the modal renders on: empty list *plus* an error is "could not load", never
    // "no days with messages".
    expect(d.list).toEqual([]);
    expect(d.error).not.toBeNull();
  });

  test('health and conversations still report on the stream (they have no box)', async () => {
    const api = fakeApi();
    api.health = () => Promise.reject(new Error('health down'));
    const store = new HistoryStore({ api });
    await store.loadHealth();
    expect(store.getState().error).toMatch(/health down/);
    expect(store.getState().tz).toBe('UTC'); // defaults kept
  });
});
