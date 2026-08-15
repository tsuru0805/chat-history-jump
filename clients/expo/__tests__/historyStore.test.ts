import { HistoryStore, PAGE, QUIET_MS, mergeMessages } from '../src/historyStore';
import { ctx, fakeApi, flush, msg, msgs } from './helpers';

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

describe('open()', () => {
  test('loads the newest page and pends a bottom anchor', async () => {
    const api = fakeApi();
    const store = new HistoryStore({ api });
    void store.open('demo');
    expect(api.contextCalls[0]).toEqual({ cid: 'demo', params: { before: PAGE, after: 0 } });
    api.contextD[0].resolve(ctx(msgs(600, 640), 640, true, false));
    await flush();
    const s = store.getState();
    expect(s.messages.map((m) => m.seq)).toEqual(msgs(600, 640).map((m) => m.seq));
    expect(s.hasMoreBefore).toBe(true);
    expect(s.pendingAnchor).toEqual({ seq: 640, gen: 1, mode: 'bottom' });
    expect(s.loading).toBe(false);
  });
});

describe('§3 generations', () => {
  test('a stale open() response is dropped when the conversation switched', async () => {
    const api = fakeApi();
    const store = new HistoryStore({ api });
    void store.open('a');
    void store.open('b');
    // resolve the *old* one first
    api.contextD[0].resolve(ctx(msgs(1, 5), 5));
    await flush();
    expect(store.getState().messages).toEqual([]); // dropped on the floor
    expect(store.getState().pendingAnchor).toBeNull();
    api.contextD[1].resolve(ctx(msgs(100, 105), 105));
    await flush();
    expect(store.getState().messages.map((m) => m.seq)).toEqual([100, 101, 102, 103, 104, 105]);
    expect(store.getState().pendingAnchor?.gen).toBe(2);
    expect(store.getState().cid).toBe('b');
  });

  test('a stale jumpTo() response never sets an anchor for the newer generation', async () => {
    const api = fakeApi();
    const store = new HistoryStore({ api });
    void store.open('demo');
    api.contextD[0].resolve(ctx(msgs(600, 640), 640));
    await flush();
    void store.jumpTo('demo', 300, 'center'); // gen 2
    void store.jumpTo('demo', 100, 'top'); // gen 3
    api.contextD[1].resolve(ctx(msgs(280, 320), 300, true, true)); // stale
    await flush();
    expect(store.getState().messages.map((m) => m.seq)).toEqual(msgs(600, 640).map((m) => m.seq));
    expect(store.getState().pendingAnchor).toBeNull();
    api.contextD[2].resolve(ctx(msgs(100, 140), 100, true, true));
    await flush();
    expect(store.getState().messages[0].seq).toBe(100);
    expect(store.getState().pendingAnchor).toEqual({ seq: 100, gen: 3, mode: 'top' });
  });

  test('a stale loadOlder() response is dropped; the new generation owns the guard', async () => {
    const api = fakeApi();
    const store = new HistoryStore({ api });
    void store.open('demo');
    api.contextD[0].resolve(ctx(msgs(600, 640), 640));
    await flush();
    void store.loadOlder();
    expect(store.getState().loadingOlder).toBe(true);
    void store.jumpTo('demo', 100, 'center'); // bumps gen and resets the paging flags
    expect(store.getState().loadingOlder).toBe(false);
    api.contextD[2].resolve(ctx(msgs(80, 120), 100, true, true));
    await flush();
    api.contextD[1].resolve(ctx(msgs(560, 600), 600)); // stale page
    await flush();
    expect(store.getState().messages.map((m) => m.seq)).toEqual(msgs(80, 120).map((m) => m.seq));
    expect(store.getState().loadingOlder).toBe(false);
  });

  test('a stale page never unlocks a live one (§8 rule 5)', async () => {
    const api = fakeApi();
    const store = new HistoryStore({ api });
    void store.open('demo');
    api.contextD[0].resolve(ctx(msgs(600, 640), 640));
    await flush();
    void store.loadOlder(); // gen-1 page -> contextD[1]
    void store.jumpTo('demo', 100, 'center'); // gen 2 -> contextD[2]; flags reset
    api.contextD[2].resolve(ctx(msgs(80, 120), 100, true, true));
    await flush();
    void store.loadOlder(); // gen-2 page -> contextD[3], loadingOlder = true
    expect(api.contextCalls.length).toBe(4);
    expect(store.getState().loadingOlder).toBe(true);

    api.contextD[1].resolve(ctx(msgs(560, 600), 600)); // the gen-1 page lands late
    await flush();
    expect(store.getState().loadingOlder).toBe(true); // still owned by the live request
    void store.loadOlder(); // so it stays guarded: no second page on the same cursor
    expect(api.contextCalls.length).toBe(4);
    expect(store.getState().messages.map((m) => m.seq)).toEqual(msgs(80, 120).map((m) => m.seq));

    api.contextD[3].resolve(ctx(msgs(40, 80), 80, true, true));
    await flush();
    expect(store.getState().loadingOlder).toBe(false);
    expect(store.getState().messages[0].seq).toBe(40);
  });

  test('open() resets the paging flags for its own generation', async () => {
    const api = fakeApi();
    const store = new HistoryStore({ api });
    void store.open('demo');
    api.contextD[0].resolve(ctx(msgs(600, 640), 640, true, true));
    await flush();
    void store.loadOlder();
    void store.loadNewer();
    expect(store.getState().loadingOlder).toBe(true);
    expect(store.getState().loadingNewer).toBe(true);
    void store.open('other');
    expect(store.getState().loadingOlder).toBe(false);
    expect(store.getState().loadingNewer).toBe(false);
  });
});

describe('§5 replace on jump, merge on page', () => {
  test('jumpTo replaces the list instead of merging', async () => {
    const api = fakeApi();
    const store = new HistoryStore({ api });
    void store.open('demo');
    api.contextD[0].resolve(ctx(msgs(600, 640), 640));
    await flush();
    void store.jumpTo('demo', 300, 'center');
    expect(api.contextCalls[1].params).toEqual({ anchor_seq: 300, before: PAGE / 2, after: PAGE / 2 });
    api.contextD[1].resolve(ctx(msgs(280, 320), 300, true, true));
    await flush();
    const s = store.getState();
    expect(s.messages[0].seq).toBe(280);
    expect(s.messages[s.messages.length - 1].seq).toBe(320);
    expect(s.messages.length).toBe(41); // no hole, no leftovers from 600..640
    expect(s.hasMoreAfter).toBe(true);
    expect(s.flash).toEqual({ seq: 300, gen: 2 });
  });

  test('server-snapped anchor is what we land on', async () => {
    const api = fakeApi();
    const store = new HistoryStore({ api });
    void store.open('demo');
    api.contextD[0].resolve(ctx(msgs(600, 640), 640));
    await flush();
    void store.jumpTo('demo', 300, 'top');
    expect(api.contextCalls[1].params).toEqual({ anchor_seq: 300, before: 0, after: PAGE });
    api.contextD[1].resolve({ ...ctx(msgs(299, 339), 299, true, true), requested_anchor_seq: 300 });
    await flush();
    expect(store.getState().pendingAnchor).toEqual({ seq: 299, gen: 2, mode: 'top' });
  });

  test('loadOlder prepends with the anchor row deduped: no gaps, no duplicates', async () => {
    const api = fakeApi();
    const store = new HistoryStore({ api });
    void store.open('demo');
    api.contextD[0].resolve(ctx(msgs(600, 640), 640));
    await flush();
    void store.loadOlder();
    expect(api.contextCalls[1].params).toEqual({ anchor_seq: 600, before: PAGE, after: 0 });
    // the server returns the anchor row (600) again plus 40 older
    api.contextD[1].resolve(ctx(msgs(560, 600), 600, true));
    await flush();
    const seqs = store.getState().messages.map((m) => m.seq);
    expect(seqs).toEqual(msgs(560, 640).map((m) => m.seq));
    expect(new Set(seqs).size).toBe(seqs.length);
    for (let i = 1; i < seqs.length; i++) expect(seqs[i] - seqs[i - 1]).toBe(1);
    expect(store.getState().loadingOlder).toBe(false);
  });

  test('loadNewer appends symmetrically', async () => {
    const api = fakeApi();
    const store = new HistoryStore({ api });
    void store.open('demo');
    api.contextD[0].resolve(ctx(msgs(280, 320), 320, true, true));
    await flush();
    void store.loadNewer();
    expect(api.contextCalls[1].params).toEqual({ anchor_seq: 320, before: 0, after: PAGE });
    api.contextD[1].resolve(ctx(msgs(320, 360), 320, true, false));
    await flush();
    const seqs = store.getState().messages.map((m) => m.seq);
    expect(seqs[0]).toBe(280);
    expect(seqs[seqs.length - 1]).toBe(360);
    expect(seqs.length).toBe(81);
    expect(store.getState().hasMoreAfter).toBe(false);
  });

  test('re-entrancy: a second loadOlder while one is in flight is a no-op', async () => {
    const api = fakeApi();
    const store = new HistoryStore({ api });
    void store.open('demo');
    api.contextD[0].resolve(ctx(msgs(600, 640), 640));
    await flush();
    void store.loadOlder();
    void store.loadOlder();
    void store.loadOlder();
    expect(api.contextCalls.length).toBe(2); // open + one page
    api.contextD[1].resolve(ctx(msgs(560, 600), 600, false));
    await flush();
    void store.loadOlder(); // hasMoreBefore is now false
    expect(api.contextCalls.length).toBe(2);
  });

  test('mergeMessages tolerates out-of-order and duplicate input', () => {
    const merged = mergeMessages([msg(5), msg(6)], [msg(6), msg(3), msg(4)]);
    expect(merged.map((m) => m.seq)).toEqual([3, 4, 5, 6]);
    expect(mergeMessages([msg(1)], [])).toEqual([msg(1)]);
  });
});

describe('§4 anchor landing / settle timer', () => {
  function withScroller(store: HistoryStore) {
    const calls: { seq: number; mode: string }[] = [];
    store.setScroller((seq, mode) => calls.push({ seq, mode }));
    return calls;
  }

  test('scrolls on every layout change and clears after a quiet period', async () => {
    const api = fakeApi();
    const store = new HistoryStore({ api });
    const calls = withScroller(store);
    void store.open('demo');
    api.contextD[0].resolve(ctx(msgs(600, 640), 640));
    await flush();
    store.onLayoutChanged();
    store.onLayoutChanged();
    expect(calls).toEqual([
      { seq: 640, mode: 'bottom' },
      { seq: 640, mode: 'bottom' },
    ]);
    jest.advanceTimersByTime(QUIET_MS - 10);
    store.onLayoutChanged(); // layout still moving: timer restarts
    jest.advanceTimersByTime(QUIET_MS - 10);
    expect(store.getState().pendingAnchor).not.toBeNull();
    jest.advanceTimersByTime(20); // quiet for QUIET_MS since the last change
    expect(store.getState().pendingAnchor).toBeNull();
    expect(calls.length).toBe(4); // 3 layout scrolls + final correction
    store.onLayoutChanged(); // nothing pending -> no scroll
    expect(calls.length).toBe(4);
  });

  test('terminates even when no layout change is ever reported', async () => {
    const api = fakeApi();
    const store = new HistoryStore({ api });
    const calls = withScroller(store);
    void store.open('demo');
    api.contextD[0].resolve(ctx([msg(1)], 1, false, false));
    await flush();
    expect(store.getState().pendingAnchor).not.toBeNull();
    jest.advanceTimersByTime(QUIET_MS);
    expect(store.getState().pendingAnchor).toBeNull();
    expect(calls).toEqual([{ seq: 1, mode: 'bottom' }]);
  });

  test('a new jump cancels the previous settle timer (rule 4)', async () => {
    const api = fakeApi();
    const store = new HistoryStore({ api });
    const calls = withScroller(store);
    void store.open('demo');
    api.contextD[0].resolve(ctx(msgs(600, 640), 640));
    await flush();
    store.onLayoutChanged(); // timer armed for gen 1
    jest.advanceTimersByTime(QUIET_MS - 5);
    void store.jumpTo('demo', 300, 'center'); // gen 2, cancels gen-1 timer
    jest.advanceTimersByTime(50); // gen-1 timer would have fired here
    api.contextD[1].resolve(ctx(msgs(280, 320), 300, true, true));
    await flush();
    expect(store.getState().pendingAnchor).toEqual({ seq: 300, gen: 2, mode: 'center' });
    calls.length = 0;
    store.onLayoutChanged();
    expect(calls).toEqual([{ seq: 300, mode: 'center' }]);
    jest.advanceTimersByTime(QUIET_MS);
    expect(store.getState().pendingAnchor).toBeNull();
    // the stale gen-1 anchor never scrolled again
    expect(calls.every((c) => c.seq === 300)).toBe(true);
  });

  test('paging releases the anchor at entry, not on response (rule 3)', async () => {
    const api = fakeApi();
    const store = new HistoryStore({ api });
    const calls = withScroller(store);
    void store.open('demo');
    api.contextD[0].resolve(ctx(msgs(600, 640), 640));
    await flush();
    store.onLayoutChanged();
    expect(store.getState().pendingAnchor).not.toBeNull();
    void store.loadOlder(); // entry: anchor released, timer cancelled
    expect(store.getState().pendingAnchor).toBeNull();
    const before = calls.length;
    store.onLayoutChanged(); // must not scroll to a released anchor
    jest.advanceTimersByTime(QUIET_MS * 2);
    expect(calls.length).toBe(before);
    api.contextD[1].resolve(ctx(msgs(560, 600), 600));
    await flush();
    expect(store.getState().pendingAnchor).toBeNull();
    expect(calls.length).toBe(before);
  });

  test('a stale-generation anchor is ignored by onLayoutChanged', async () => {
    const api = fakeApi();
    const store = new HistoryStore({ api });
    const calls = withScroller(store);
    void store.open('demo');
    api.contextD[0].resolve(ctx(msgs(600, 640), 640));
    await flush();
    void store.jumpTo('demo', 300, 'center'); // gen bumped; pendingAnchor cleared at entry
    store.onLayoutChanged();
    expect(calls).toEqual([]);
  });

  test('conversation switch: the old anchor never yanks the new stream', async () => {
    const api = fakeApi();
    const store = new HistoryStore({ api });
    const calls = withScroller(store);
    void store.open('a');
    api.contextD[0].resolve(ctx(msgs(600, 640), 640));
    await flush();
    store.onLayoutChanged(); // gen-1 timer running
    void store.open('b'); // gen 2
    jest.advanceTimersByTime(QUIET_MS * 2); // gen-1 timer must be dead
    expect(calls.length).toBe(1);
    api.contextD[1].resolve(ctx(msgs(1, 6), 6, false, false));
    await flush();
    store.onLayoutChanged();
    expect(calls[calls.length - 1]).toEqual({ seq: 6, mode: 'bottom' });
    jest.advanceTimersByTime(QUIET_MS);
    expect(store.getState().pendingAnchor).toBeNull();
    expect(calls.filter((c) => c.seq === 640).length).toBe(1);
  });
});
