import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HistoryStore, PAGE, QUIET_MS, DEBOUNCE_MS, type Platform } from './historyStore'
import type { Api, ContextResponse, Day, Message, SearchResponse } from './types'
import { dayKey } from './time'

// ---- fakes ---------------------------------------------------------------------------

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** A conversation of seqs 1..N with a hole at 50 (gaps allowed), served like the real endpoint. */
function makeCorpus(n = 200): Message[] {
  const out: Message[] = []
  for (let seq = 1; seq <= n; seq++) {
    if (seq === 50) continue
    out.push({
      id: 1000 + seq,
      seq,
      role: seq % 2 ? 'user' : 'assistant',
      created_at: 1_786_000_000 + seq * 600,
      archived: seq < 100,
      text: `message ${seq}`,
    })
  }
  return out
}

function contextOf(
  corpus: Message[],
  p: { anchor_seq?: number; before: number; after: number },
): ContextResponse {
  let idx: number
  if (p.anchor_seq === undefined) idx = corpus.length - 1
  else {
    // nearest by distance, ties → older
    let best = 0
    for (let i = 0; i < corpus.length; i++) {
      const d = Math.abs(corpus[i].seq - p.anchor_seq)
      const bd = Math.abs(corpus[best].seq - p.anchor_seq)
      if (d < bd || (d === bd && corpus[i].seq < corpus[best].seq)) best = i
    }
    idx = best
  }
  const from = Math.max(0, idx - p.before)
  const to = Math.min(corpus.length, idx + p.after + 1)
  return {
    anchor_seq: corpus[idx].seq,
    requested_anchor_seq: p.anchor_seq ?? null,
    messages: corpus.slice(from, to),
    has_more_before: from > 0,
    has_more_after: to < corpus.length,
  }
}

interface Call {
  kind: 'context' | 'search' | 'days'
  cid: string
  params: Record<string, unknown>
  d: { resolve: (v: never) => void; reject: (e: unknown) => void }
}

/** Manual API: every call returns a deferred the test resolves explicitly (or auto-answers). */
function fakeApi(corpus = makeCorpus()) {
  const calls: Call[] = []
  const api: Api = {
    health: async () => ({ ok: true, tz: 'Asia/Tokyo', day_start_hour: 4 }),
    conversations: async () => [
      { conversation_id: 'a', count: corpus.length, first_at: 0, last_at: 1 },
      { conversation_id: 'b', count: 6, first_at: 0, last_at: 1 },
    ],
    context: (cid, params) => {
      const d = deferred<ContextResponse>()
      calls.push({ kind: 'context', cid, params, d: d as never })
      return d.promise
    },
    search: (cid, params) => {
      const d = deferred<SearchResponse>()
      calls.push({ kind: 'search', cid, params, d: d as never })
      return d.promise
    },
    days: (cid) => {
      const d = deferred<Day[]>()
      calls.push({ kind: 'days', cid, params: {}, d: d as never })
      return d.promise
    },
  }
  const last = (kind?: Call['kind']) => {
    const list = kind ? calls.filter((c) => c.kind === kind) : calls
    return list[list.length - 1]
  }
  /** Answer the i-th call (default: last) from the corpus. */
  const answer = async (call: Call = last()) => {
    if (call.kind === 'context') {
      call.d.resolve(contextOf(corpus, call.params as never) as never)
    } else if (call.kind === 'days') {
      call.d.resolve([] as never)
    }
    await flush()
  }
  return { api, calls, last, answer, corpus }
}

function fakePlatform() {
  const scrolls: Array<{ seq: number; mode: string }> = []
  let keptViewport = 0
  const platform: Platform = {
    scrollTo: (seq, mode) => scrolls.push({ seq, mode }),
    keepViewport: (apply) => {
      keptViewport += 1
      apply()
    },
  }
  return { platform, scrolls, get keptViewport() { return keptViewport } }
}

/** Let pending promise callbacks run (fake timers do not touch microtasks). */
async function flush() {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

const seqs = (s: HistoryStore) => s.getState().messages.map((m) => m.seq)

// ---- tests ---------------------------------------------------------------------------

describe('HistoryStore', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('open: loads the newest page and pends a bottom anchor; layout → scroll; quiet period → settled', async () => {
    const f = fakeApi()
    const p = fakePlatform()
    const store = new HistoryStore(f.api, p.platform)
    const opening = store.open('a')
    expect(f.last().params).toEqual({ before: PAGE, after: 0 })
    await f.answer()
    await opening
    const s = store.getState()
    expect(s.messages.length).toBe(PAGE + 1)
    expect(s.hasMoreBefore).toBe(true)
    expect(s.hasMoreAfter).toBe(false)
    expect(s.pendingAnchor).toEqual({ seq: 200, gen: 1, mode: 'bottom' })

    store.onLayoutChanged()
    expect(p.scrolls).toEqual([{ seq: 200, mode: 'bottom' }])
    vi.advanceTimersByTime(QUIET_MS - 1)
    expect(store.getState().pendingAnchor).not.toBeNull()
    vi.advanceTimersByTime(1)
    expect(store.getState().pendingAnchor).toBeNull()
    expect(p.scrolls.length).toBe(2) // final correction
  })

  it('generation guard: a stale open() response is dropped on the floor', async () => {
    const f = fakeApi()
    const p = fakePlatform()
    const store = new HistoryStore(f.api, p.platform)
    const openA = store.open('a')
    const callA = f.last()
    const openB = store.open('b')
    const callB = f.last()
    expect(callA.cid).toBe('a')
    expect(callB.cid).toBe('b')
    // B answers first with a tiny page, then A's big page arrives late.
    callB.d.resolve({
      anchor_seq: 6,
      requested_anchor_seq: null,
      messages: [{ id: 6, seq: 6, role: 'user', created_at: 1, archived: false, text: 'b' }],
      has_more_before: false,
      has_more_after: false,
    } as never)
    await flush()
    await f.answer(callA)
    await Promise.all([openA, openB])
    const s = store.getState()
    expect(s.cid).toBe('b')
    expect(seqs(store)).toEqual([6])
    expect(s.pendingAnchor).toEqual({ seq: 6, gen: 2, mode: 'bottom' })
  })

  it('jumpTo replaces the list (no merge, no hole) and pends the (possibly snapped) anchor + flash', async () => {
    const f = fakeApi()
    const p = fakePlatform()
    const store = new HistoryStore(f.api, p.platform)
    const o = store.open('a')
    await f.answer()
    await o
    const j = store.jumpTo(50, 'center') // 50 is a hole → server snaps to 49 (older wins ties)
    expect(f.last().params).toEqual({ anchor_seq: 50, before: PAGE / 2, after: PAGE / 2 })
    await f.answer()
    await j
    const s = store.getState()
    expect(s.pendingAnchor).toEqual({ seq: 49, gen: 2, mode: 'center' })
    expect(s.flash?.seq).toBe(49)
    const got = seqs(store)
    expect(got[0]).toBe(29)
    expect(got[got.length - 1]).toBe(70)
    expect(got.length).toBe(PAGE + 1)
    // strictly increasing, no leftovers from the old window (160..200)
    for (let i = 1; i < got.length; i++) expect(got[i]).toBeGreaterThan(got[i - 1])
    expect(got.includes(200)).toBe(false)
    expect(s.hasMoreBefore).toBe(true)
    expect(s.hasMoreAfter).toBe(true)
  })

  it('jumpTo(top) asks before=0/after=PAGE', async () => {
    const f = fakeApi()
    const store = new HistoryStore(f.api, fakePlatform().platform)
    const o = store.open('a')
    await f.answer()
    await o
    void store.jumpTo(9, 'top')
    expect(f.last().params).toEqual({ anchor_seq: 9, before: 0, after: PAGE })
  })

  it('loadOlder merges at the front: drops the anchor row, no dupes, no gaps, keeps viewport', async () => {
    const f = fakeApi()
    const p = fakePlatform()
    const store = new HistoryStore(f.api, p.platform)
    const o = store.open('a')
    await f.answer()
    await o
    const firstBefore = seqs(store)[0]
    const lo = store.loadOlder()
    expect(f.last().params).toEqual({ anchor_seq: firstBefore, before: PAGE, after: 0 })
    expect(store.getState().loadingOlder).toBe(true)
    await f.answer()
    await lo
    const got = seqs(store)
    expect(got.length).toBe(2 * PAGE + 1)
    expect(new Set(got).size).toBe(got.length) // no duplicates
    for (let i = 1; i < got.length; i++) expect(got[i]).toBeGreaterThan(got[i - 1])
    // no gap other than the corpus's own hole at 50: contiguous slice of the corpus
    const idx = f.corpus.findIndex((m) => m.seq === got[0])
    expect(f.corpus.slice(idx, idx + got.length).map((m) => m.seq)).toEqual(got)
    expect(p.keptViewport).toBe(1)
    expect(store.getState().loadingOlder).toBe(false)
  })

  it('loadOlder: re-entrancy guard — a second call while in flight is a no-op', async () => {
    const f = fakeApi()
    const store = new HistoryStore(f.api, fakePlatform().platform)
    const o = store.open('a')
    await f.answer()
    await o
    const n = f.calls.length
    void store.loadOlder()
    void store.loadOlder()
    void store.loadOlder()
    expect(f.calls.length).toBe(n + 1)
    await f.answer()
    await flush()
    // and it stops when there is nothing more before
    const store2 = store
    while (store2.getState().hasMoreBefore) {
      const l = store2.loadOlder()
      await f.answer()
      await l
    }
    const m = f.calls.length
    void store2.loadOlder()
    expect(f.calls.length).toBe(m)
    expect(seqs(store2)[0]).toBe(1)
  })

  it('paging releases the pending anchor at entry, and a stale-gen page is dropped but the flag resets', async () => {
    const f = fakeApi()
    const p = fakePlatform()
    const store = new HistoryStore(f.api, p.platform)
    const o = store.open('a')
    await f.answer()
    await o
    store.onLayoutChanged() // arms the settle timer
    expect(store.getState().pendingAnchor).not.toBeNull()
    const lo = store.loadOlder()
    expect(store.getState().pendingAnchor).toBeNull() // released at entry, before any response
    const call = f.last()
    // timer firing now must not scroll (anchor gone)
    const before = p.scrolls.length
    vi.advanceTimersByTime(QUIET_MS + 10)
    expect(p.scrolls.length).toBe(before)
    // user jumps elsewhere while the page is still in flight
    const j = store.jumpTo(100, 'center')
    await f.answer(f.last())
    await j
    const afterJump = seqs(store)
    await f.answer(call) // stale page arrives
    await lo
    expect(seqs(store)).toEqual(afterJump) // not merged
    expect(store.getState().loadingOlder).toBe(false) // guard reset even though dropped
  })

  it('loadNewer merges at the end (symmetric)', async () => {
    const f = fakeApi()
    const store = new HistoryStore(f.api, fakePlatform().platform)
    const o = store.open('a')
    await f.answer()
    await o
    const j = store.jumpTo(100, 'center')
    await f.answer()
    await j
    const lastBefore = seqs(store)[seqs(store).length - 1]
    const ln = store.loadNewer()
    expect(f.last().params).toEqual({ anchor_seq: lastBefore, before: 0, after: PAGE })
    await f.answer()
    await ln
    const got = seqs(store)
    expect(got.length).toBe(2 * PAGE + 1)
    expect(new Set(got).size).toBe(got.length)
    expect(got[got.length - 1]).toBe(lastBefore + PAGE)
  })

  it('settle timer: every layout change re-scrolls and restarts the quiet period', async () => {
    const f = fakeApi()
    const p = fakePlatform()
    const store = new HistoryStore(f.api, p.platform)
    const o = store.open('a')
    await f.answer()
    await o
    const j = store.jumpTo(120, 'center')
    await f.answer()
    await j
    for (let i = 0; i < 5; i++) {
      store.onLayoutChanged()
      vi.advanceTimersByTime(QUIET_MS - 20) // never quiet long enough
      expect(store.getState().pendingAnchor?.seq).toBe(120)
    }
    expect(p.scrolls.filter((s) => s.seq === 120 && s.mode === 'center').length).toBe(5)
    vi.advanceTimersByTime(20)
    expect(store.getState().pendingAnchor).toBeNull()
    expect(p.scrolls.filter((s) => s.seq === 120).length).toBe(6)
  })

  it('a new jump cancels the previous settle timer: A\'s timer never clears B\'s anchor', async () => {
    const f = fakeApi()
    const p = fakePlatform()
    const store = new HistoryStore(f.api, p.platform)
    const o = store.open('a')
    await f.answer()
    await o
    const ja = store.jumpTo(80, 'center')
    await f.answer()
    await ja
    store.onLayoutChanged() // A's timer armed (gen 2)
    expect(store.armedSettleGen).toBe(2)
    vi.advanceTimersByTime(QUIET_MS - 5)
    const jb = store.jumpTo(150, 'top') // cancels A's timer
    expect(store.armedSettleGen).toBe(-1)
    await f.answer()
    await jb
    expect(store.getState().pendingAnchor).toEqual({ seq: 150, gen: 3, mode: 'top' })
    vi.advanceTimersByTime(10) // A's timer would have fired here
    expect(store.getState().pendingAnchor?.seq).toBe(150) // still pending: B has not been laid out
    store.onLayoutChanged()
    expect(p.scrolls[p.scrolls.length - 1]).toEqual({ seq: 150, mode: 'top' })
    vi.advanceTimersByTime(QUIET_MS)
    expect(store.getState().pendingAnchor).toBeNull()
  })

  it('a stale jump response never sets an anchor on the new stream (conversation switch)', async () => {
    const f = fakeApi()
    const p = fakePlatform()
    const store = new HistoryStore(f.api, p.platform)
    const o = store.open('a')
    await f.answer()
    await o
    const j = store.jumpTo(80, 'center')
    const jumpCall = f.last()
    const o2 = store.open('b')
    const openCall = f.last()
    await f.answer(jumpCall) // old jump lands late
    await j
    expect(store.getState().pendingAnchor).toBeNull()
    expect(store.getState().messages).toEqual([])
    await f.answer(openCall)
    await o2
    expect(store.getState().pendingAnchor?.gen).toBe(3)
    store.onLayoutChanged()
    expect(p.scrolls[p.scrolls.length - 1].mode).toBe('bottom')
    expect(p.scrolls.some((s) => s.seq === 80)).toBe(false)
  })

  it('search: debounced — quick successive edits issue one request with the final query', async () => {
    const f = fakeApi()
    const store = new HistoryStore(f.api, fakePlatform().platform)
    const o = store.open('a')
    await f.answer()
    await o
    const n = f.calls.length
    store.setQuery('l')
    vi.advanceTimersByTime(100)
    store.setQuery('li')
    vi.advanceTimersByTime(100)
    store.setQuery('light')
    vi.advanceTimersByTime(DEBOUNCE_MS - 1)
    expect(f.calls.length).toBe(n)
    vi.advanceTimersByTime(1)
    expect(f.calls.length).toBe(n + 1)
    expect(f.last().kind).toBe('search')
    expect(f.last().params).toEqual({ q: 'light', limit: 20 })
    expect(store.getState().search.loading).toBe(true)
  })

  it('search: a response for a superseded query is dropped; the newer one lands', async () => {
    const f = fakeApi()
    const store = new HistoryStore(f.api, fakePlatform().platform)
    const o = store.open('a')
    await f.answer()
    await o
    store.setQuery('ab')
    vi.advanceTimersByTime(DEBOUNCE_MS)
    const c1 = f.last()
    store.setQuery('abc')
    vi.advanceTimersByTime(DEBOUNCE_MS)
    const c2 = f.last()
    expect(c1).not.toBe(c2)
    const hit = (seq: number) => ({
      seq, id: seq, role: 'user', created_at: 1, archived: false,
      snippet_before: 'x ', snippet_match: 'ab', snippet_after: ' y',
    })
    c2.d.resolve({ hits: [hit(3)], has_more: false, next_before_seq: null } as never)
    await flush()
    expect(store.getState().search.hits.map((h) => h.seq)).toEqual([3])
    c1.d.resolve({ hits: [hit(1), hit(2)], has_more: true, next_before_seq: 2 } as never)
    await flush()
    expect(store.getState().search.hits.map((h) => h.seq)).toEqual([3]) // stale flash never shown
    expect(store.getState().search.hasMore).toBe(false)
    expect(store.getState().search.loading).toBe(false)
  })

  it('search: empty query clears hits without a request; loadMore pages with before_seq', async () => {
    const f = fakeApi()
    const store = new HistoryStore(f.api, fakePlatform().platform)
    const o = store.open('a')
    await f.answer()
    await o
    store.setQuery('q')
    vi.advanceTimersByTime(DEBOUNCE_MS)
    const hit = (seq: number) => ({
      seq, id: seq, role: 'user', created_at: 1, archived: false,
      snippet_before: '', snippet_match: 'q', snippet_after: '',
    })
    f.last().d.resolve({ hits: [hit(9), hit(7)], has_more: true, next_before_seq: 7 } as never)
    await flush()
    const lm = store.loadMoreHits()
    expect(f.last().params).toEqual({ q: 'q', limit: 20, before_seq: 7 })
    void store.loadMoreHits() // guarded while loading
    expect(f.calls.filter((c) => c.kind === 'search').length).toBe(2)
    f.last().d.resolve({ hits: [hit(5)], has_more: false, next_before_seq: null } as never)
    await lm
    expect(store.getState().search.hits.map((h) => h.seq)).toEqual([9, 7, 5])
    expect(store.getState().search.hasMore).toBe(false)
    const n = f.calls.length
    store.setQuery('   ')
    vi.advanceTimersByTime(DEBOUNCE_MS * 2)
    expect(f.calls.length).toBe(n)
    expect(store.getState().search.hits).toEqual([])
  })

  it('days: generation — a /days response from the previous conversation is dropped', async () => {
    const f = fakeApi()
    const store = new HistoryStore(f.api, fakePlatform().platform)
    const o = store.open('a')
    await f.answer()
    await o
    const d1 = store.loadDays()
    const call1 = f.last('days')
    const o2 = store.open('b') // bumps days.gen
    await f.answer(f.last('context'))
    await o2
    const d2 = store.loadDays()
    const call2 = f.last('days')
    call2.d.resolve([{ day: '2026-08-08', count: 6, first_seq: 1 }] as never)
    await d2
    call1.d.resolve([{ day: '2026-07-15', count: 8, first_seq: 1 }] as never)
    await d1
    expect(store.getState().days.list.map((d) => d.day)).toEqual(['2026-08-08'])
    expect(store.getState().days.loading).toBe(false)
  })
})

describe('dayKey (§7)', () => {
  it('uses tz + dayStartHour like the server: 01:30 JST belongs to the previous day when day starts at 04', () => {
    // 2026-07-16 01:30 JST = 2026-07-15T16:30:00Z
    const t = Date.UTC(2026, 6, 15, 16, 30) / 1000
    expect(dayKey(t, 'Asia/Tokyo', 4)).toBe('2026-07-15')
    expect(dayKey(t, 'Asia/Tokyo', 0)).toBe('2026-07-16')
    // 04:00 JST exactly is the new day
    const t2 = Date.UTC(2026, 6, 15, 19, 0) / 1000
    expect(dayKey(t2, 'Asia/Tokyo', 4)).toBe('2026-07-16')
    expect(dayKey(t2 - 1, 'Asia/Tokyo', 4)).toBe('2026-07-15')
  })
})
