import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HistoryStore, PAGE, QUIET_MS, DEBOUNCE_MS, type Platform } from './historyStore'
import type {
  Api,
  ContextResponse,
  Day,
  GlobalDay,
  GlobalSearchResponse,
  Message,
  SearchResponse,
} from './types'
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
  kind: 'context' | 'search' | 'searchAll' | 'days' | 'daysAll'
  cid: string
  params: Record<string, unknown>
  d: { resolve: (v: never) => void; reject: (e: unknown) => void }
}

/** Manual API: every call returns a deferred the test resolves explicitly (or auto-answers). */
function fakeApi(corpus = makeCorpus()) {
  const calls: Call[] = []
  const push = <T>(kind: Call['kind'], cid: string, params: Record<string, unknown>) => {
    const d = deferred<T>()
    calls.push({ kind, cid, params, d: d as never })
    return d.promise
  }
  const api: Api = {
    health: async () => ({ ok: true, tz: 'Asia/Tokyo', day_start_hour: 4, prefilter: 'like' }),
    conversations: async () => [
      { conversation_id: 'a', count: corpus.length, first_at: 0, last_at: 1 },
      { conversation_id: 'b', count: 6, first_at: 0, last_at: 1 },
    ],
    context: (cid, params) => push<ContextResponse>('context', cid, params),
    search: (cid, params) => push<SearchResponse>('search', cid, params),
    searchAll: (params) => push<GlobalSearchResponse>('searchAll', '*', params),
    days: (cid) => push<Day[]>('days', cid, {}),
    daysAll: () => push<GlobalDay[]>('daysAll', '*', {}),
  }
  const last = (kind?: Call['kind']) => {
    const list = kind ? calls.filter((c) => c.kind === kind) : calls
    return list[list.length - 1]
  }
  const of = (kind: Call['kind']) => calls.filter((c) => c.kind === kind)
  /** Answer the i-th call (default: last) from the corpus. */
  const answer = async (call: Call = last()) => {
    if (call.kind === 'context') {
      call.d.resolve(contextOf(corpus, call.params as never) as never)
    } else if (call.kind === 'days' || call.kind === 'daysAll') {
      call.d.resolve([] as never)
    }
    await flush()
  }
  return { api, calls, last, of, answer, corpus }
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

/** A search hit, per docs/api.md (both endpoints carry conversation_id). */
const hit = (seq: number, cid = 'a', match = 'ab') => ({
  conversation_id: cid,
  seq,
  id: seq,
  role: 'user',
  created_at: 1_786_000_000 + seq,
  archived: false,
  snippet_before: 'x ',
  snippet_match: match,
  snippet_after: ' y',
})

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
    const j = store.jumpHere(50, 'center') // 50 is a hole → server snaps to 49 (older wins ties)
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
    void store.jumpHere(9, 'top')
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

  it('paging releases the pending anchor at entry; a stale-gen page is dropped, jumpTo owns the flag', async () => {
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
    const j = store.jumpHere(100, 'center')
    expect(store.getState().loadingOlder).toBe(false) // the new generation resets its own flags
    await f.answer(f.last())
    await j
    const afterJump = seqs(store)
    await f.answer(call) // stale page arrives
    await lo
    expect(seqs(store)).toEqual(afterJump) // not merged
    expect(store.getState().loadingOlder).toBe(false)
  })

  it('§8 rule 5: a stale page must not clear the live generation\'s loadingOlder', async () => {
    const f = fakeApi()
    const store = new HistoryStore(f.api, fakePlatform().platform)
    const o = store.open('a')
    await f.answer()
    await o
    const staleCall = (void store.loadOlder(), f.last()) // gen 1 page in flight
    expect(store.getState().loadingOlder).toBe(true)
    const j = store.jumpHere(120, 'center') // gen 2 resets the flag
    await f.answer(f.last())
    await j
    void store.loadOlder() // gen 2 page in flight — this one owns the flag now
    const liveCall = f.last()
    expect(store.getState().loadingOlder).toBe(true)
    await f.answer(staleCall) // the dead request answers…
    expect(store.getState().loadingOlder).toBe(true) // …and must not unlock the live one
    const n = f.calls.length
    void store.loadOlder() // still guarded: no second page on the same cursor
    expect(f.calls.length).toBe(n)
    await f.answer(liveCall)
    expect(store.getState().loadingOlder).toBe(false) // only the owner clears it
  })

  it('loadNewer merges at the end (symmetric)', async () => {
    const f = fakeApi()
    const store = new HistoryStore(f.api, fakePlatform().platform)
    const o = store.open('a')
    await f.answer()
    await o
    const j = store.jumpHere(100, 'center')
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
    const j = store.jumpHere(120, 'center')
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
    const ja = store.jumpHere(80, 'center')
    await f.answer()
    await ja
    store.onLayoutChanged() // A's timer armed (gen 2)
    expect(store.armedSettleGen).toBe(2)
    vi.advanceTimersByTime(QUIET_MS - 5)
    const jb = store.jumpHere(150, 'top') // cancels A's timer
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
    const j = store.jumpHere(80, 'center')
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

  it('search: every query change resets hits + cursor + hasMore (no paging the new query with the old cursor)', async () => {
    const f = fakeApi()
    const store = new HistoryStore(f.api, fakePlatform().platform)
    const o = store.open('a')
    await f.answer()
    await o
    store.setQuery('ab')
    vi.advanceTimersByTime(DEBOUNCE_MS)
    f.last('search').d.resolve({ hits: [hit(9), hit(7)], has_more: true, next_before_seq: 7 } as never)
    await flush()
    expect(store.getState().search.beforeSeq).toBe(7)

    store.setQuery('abc') // the old page belongs to another query
    const s = store.getState().search
    expect(s.hits).toEqual([])
    expect(s.beforeSeq).toBeNull()
    expect(s.hasMore).toBe(false)
    const n = f.calls.length
    void store.loadMoreHits() // nothing to page: hasMore/cursor were reset
    expect(f.calls.length).toBe(n)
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
    f.last().d.resolve({ hits: [hit(9), hit(7)], has_more: true, next_before_seq: 7 } as never)
    await flush()
    const lm = store.loadMoreHits()
    expect(f.last().params).toEqual({ q: 'q', limit: 20, before_seq: 7 })
    void store.loadMoreHits() // guarded while loading
    expect(f.of('search').length).toBe(2)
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

// ---- §8 across conversations -----------------------------------------------------------

describe('HistoryStore §8 (more than one conversation)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  async function opened() {
    const f = fakeApi()
    const p = fakePlatform()
    const store = new HistoryStore(f.api, p.platform)
    const o = store.open('a')
    await f.answer()
    await o
    return { f, p, store }
  }

  it('scope switch is display-only (§8 rule 2): no refetch, no clearing, no generation bump', async () => {
    const { f, store } = await opened()
    store.setQuery('ab')
    vi.advanceTimersByTime(DEBOUNCE_MS)
    f.last('search').d.resolve({ hits: [hit(9)], has_more: true, next_before_seq: 9 } as never)
    await flush()
    const before = store.getState()
    expect(before.search.beforeSeq).toBe(9) // int cursor lives in search.conv
    const calls = f.calls.length

    store.setScope('all')
    const s = store.getState()
    expect(s.scope).toBe('all')
    expect(f.calls.length).toBe(calls) // the box being entered is NOT refetched
    expect(s.search).toBe(before.search) // the box being left is not cleared (same object)
    expect(s.searchAll).toBe(before.searchAll) // nor is the one being entered
    expect(s.search.gen).toBe(before.search.gen) // no generation bump either way — bumping the
    expect(s.searchAll.gen).toBe(before.searchAll.gen) // leaving box would strand its `loading`
    expect(s.searchAll.query).toBe('') // the query text is not copied across
    expect(s.search.beforeSeq).toBe(9) // and the int cursor stays in its own box

    store.setScope('conversation') // switching back shows the hits exactly as they were left
    expect(f.calls.length).toBe(calls)
    expect(store.getState().search.hits.map((h) => h.seq)).toEqual([9])
    expect(store.getState().search.query).toBe('ab')
  })

  it('a request in the box being left keeps owning its loading flag across a scope switch (rule 5)', async () => {
    const { f, store } = await opened()
    store.setQuery('ab')
    vi.advanceTimersByTime(DEBOUNCE_MS)
    const convCall = f.last('search')
    expect(store.getState().search.loading).toBe(true)
    store.setScope('all') // the user is looking at the other box now
    expect(store.getState().search.loading).toBe(true) // still this request's own flag
    convCall.d.resolve({ hits: [hit(7)], has_more: false, next_before_seq: null } as never)
    await flush()
    const s = store.getState()
    expect(s.search.loading).toBe(false) // cleared by its owner — never stranded at true
    expect(s.search.hits.map((h) => h.seq)).toEqual([7]) // waiting for the switch back
    expect(s.searchAll.hits).toEqual([]) // and it can never reach the other box
  })

  it('setQuery mutates only the box the scope names — including its own debounce timer', async () => {
    const { f, store } = await opened()
    store.setQuery('ab') // conversation box
    const convBefore = store.getState().search
    const allBefore = store.getState().searchAll
    expect(convBefore.query).toBe('ab')

    store.setScope('all')
    store.setQuery('cake') // global box only
    const s = store.getState()
    expect(s.searchAll.query).toBe('cake')
    expect(s.searchAll.gen).toBe(allBefore.gen + 1)
    expect(s.search.query).toBe('ab') // the other box keeps its own query…
    expect(s.search.gen).toBe(convBefore.gen) // …and its generation: it was not touched
    expect(s.search.loading).toBe(convBefore.loading)

    // the conversation box's debounce timer is its own — typing in the other box did not
    // cancel it, so both fire, each on its own endpoint with its own query
    vi.advanceTimersByTime(DEBOUNCE_MS)
    expect(f.of('search').length).toBe(1)
    expect(f.of('search')[0].params).toEqual({ q: 'ab', limit: 20 })
    expect(f.of('searchAll').length).toBe(1)
    expect(f.of('searchAll')[0].params).toEqual({ q: 'cake', limit: 20 })
  })

  it('the cursor type follows the scope: global paging sends the opaque cursor, never before_seq', async () => {
    const { f, store } = await opened()
    store.setScope('all')
    store.setQuery('ab')
    vi.advanceTimersByTime(DEBOUNCE_MS)
    const first = f.last()
    expect(first.kind).toBe('searchAll')
    first.d.resolve({
      hits: [hit(5, 'demo'), hit(1, 'recipes')],
      has_more: true,
      next_cursor: 'c1',
    } as never)
    await flush()
    const lm = store.loadMoreHits()
    const second = f.last()
    expect(second.kind).toBe('searchAll')
    expect(second.params).toEqual({ q: 'ab', limit: 20, cursor: 'c1' })
    expect(second.params.before_seq).toBeUndefined()
    void store.loadMoreHits() // guarded while loading
    expect(f.of('searchAll').length).toBe(2)
    // §8 rule 1: page 2 is appended exactly as the server ordered it — same created_at,
    // ids in the server's (created_at, id) tie-break order. A client-side sort would shuffle it.
    const same = (seq: number, cid: string, id: number) => ({ ...hit(seq, cid), id, created_at: 1_786_000_000 })
    second.d.resolve({
      hits: [same(3, 'side-notes', 30), same(9, 'demo', 12), same(2, 'recipes', 41)],
      has_more: false,
      next_cursor: null,
    } as never)
    await lm
    expect(store.getState().searchAll.hits.map((h) => h.id)).toEqual([5, 1, 30, 12, 41])
    expect(store.getState().searchAll.hits.map((h) => h.conversation_id)).toEqual([
      'demo', 'recipes', 'side-notes', 'demo', 'recipes',
    ])
    expect(store.getState().searchAll.hasMore).toBe(false)
    expect(f.of('search').length).toBe(0) // the per-conversation endpoint was never touched
  })

  it('a global answer landing while the other box is shown is not stale — it waits in its box', async () => {
    const { f, store } = await opened()
    store.setScope('all')
    store.setQuery('ab')
    vi.advanceTimersByTime(DEBOUNCE_MS)
    const globalCall = f.last('searchAll')
    store.setScope('conversation') // shows the other box; nothing is refetched or cancelled
    const n = f.calls.length
    store.setScope('all') // …and back: still nothing refetched
    expect(f.calls.length).toBe(n)
    globalCall.d.resolve({ hits: [hit(99, 'demo')], has_more: true, next_cursor: 'zz' } as never)
    await flush()
    const s = store.getState()
    // "stale" is per box, never across boxes: the answer lands in the box that asked for it
    expect(s.searchAll.hits.map((h) => h.seq)).toEqual([99])
    expect(s.searchAll.cursor).toBe('zz')
    expect(s.searchAll.loading).toBe(false) // cleared by its owner
    expect(s.search.hits).toEqual([]) // the per-conversation box was never touched
    expect(s.search.query).toBe('') // …and never received the global box's query
  })

  it('a per-conversation answer that lands while "all chats" is shown goes to its own box only', async () => {
    const { f, store } = await opened()
    store.setQuery('ab')
    vi.advanceTimersByTime(DEBOUNCE_MS)
    const convCall = f.last('search')
    store.setScope('all')
    store.setQuery('cake') // the global box has its own query
    vi.advanceTimersByTime(DEBOUNCE_MS)
    const globalCall = f.last('searchAll')
    convCall.d.resolve({ hits: [hit(7)], has_more: true, next_before_seq: 7 } as never)
    await flush()
    // it belongs to search.conv (not displayed) and can never reach the global box
    expect(store.getState().searchAll.hits).toEqual([])
    expect(store.getState().searchAll.cursor).toBeNull()
    globalCall.d.resolve({ hits: [hit(7, 'demo')], has_more: false, next_cursor: null } as never)
    await flush()
    expect(store.getState().searchAll.hits.map((h) => h.conversation_id)).toEqual(['demo'])
    expect(store.getState().search.hits.map((h) => h.seq)).toEqual([7]) // each in its own box
  })

  it('jumpTo another conversation: switches cid, bumps gen, drops only days.conv (hit lists stay)', async () => {
    const { f, store } = await opened()
    store.setQuery('ab') // a per-conversation hit list the user is walking
    vi.advanceTimersByTime(DEBOUNCE_MS)
    f.last('search').d.resolve({ hits: [hit(9)], has_more: true, next_before_seq: 9 } as never)
    await flush()
    const convHits = store.getState().search.hits
    const d = store.loadDays()
    const daysCall = f.last('days')
    expect(daysCall.cid).toBe('a')
    daysCall.d.resolve([{ day: '2026-07-15', count: 8, first_seq: 1 }] as never)
    await d
    expect(store.getState().days.list.length).toBe(1)
    const genBefore = store.getState().gen

    const j = store.jumpTo('b', 3, 'center')
    const s1 = store.getState()
    expect(s1.cid).toBe('b')
    expect(s1.gen).toBe(genBefore + 1) // one bump covers switch + jump
    expect(s1.days.list).toEqual([]) // the calendar belonged to 'a' (rule 3)
    expect(s1.days.cid).toBe('b')
    expect(s1.search.hits).toBe(convHits) // rule 4: a jump never touches a hit list
    expect(s1.search.beforeSeq).toBe(9)
    expect(s1.messages).toEqual([]) // no rows from 'a' under 'b'
    const ctx = f.last('context')
    expect(ctx.cid).toBe('b')
    expect(ctx.params).toEqual({ anchor_seq: 3, before: PAGE / 2, after: PAGE / 2 })
    await f.answer(ctx)
    await j
    expect(store.getState().pendingAnchor?.gen).toBe(genBefore + 1)
    expect(store.getState().pendingAnchor?.mode).toBe('center')
  })

  it('an in-flight /conversations/A/days answer never paints dots over conversation B', async () => {
    const { f, store } = await opened()
    const d = store.loadDays()
    const callA = f.last('days')
    const j = store.jumpTo('b', 3, 'top') // conversation switch bumps days.gen
    await f.answer(f.last('context'))
    await j
    callA.d.resolve([{ day: '2026-07-15', count: 8, first_seq: 1 }] as never)
    await d
    expect(store.getState().days.list).toEqual([])
    expect(store.getState().days.loading).toBe(false)
  })

  it('§8 rule 4 / #23: the surviving hit list refuses to page against another conversation', async () => {
    const { f, store } = await opened()
    store.setQuery('ab')
    vi.advanceTimersByTime(DEBOUNCE_MS)
    f.last('search').d.resolve({
      hits: [hit(9), hit(7)],
      has_more: true,
      next_before_seq: 7,
    } as never)
    await flush()
    expect(store.getState().search.cid).toBe('a') // tagged with the conversation it came from

    // the user taps a hit that lives elsewhere (or a global-calendar entry): the list survives
    const j = store.jumpTo('b', 3, 'center')
    await f.answer(f.last('context'))
    await j
    const s = store.getState()
    expect(s.cid).toBe('b')
    expect(s.search.hits.length).toBe(2) // still displayed (rule 4)…
    expect(s.search.cid).toBe('a') // …but its beforeSeq is one of a's seqs
    expect(s.search.hasMore).toBe(true)
    const n = f.calls.length
    void store.loadMoreHits() // would page a's before_seq against b — blocked
    expect(f.calls.length).toBe(n)

    // re-running the query is the way out: it re-tags the box, and paging works again
    store.rerunSearch()
    const call = f.last('search')
    expect(call.cid).toBe('b')
    expect(call.params).toEqual({ q: 'ab', limit: 20 }) // no cursor from the old conversation
    call.d.resolve({ hits: [hit(4, 'b')], has_more: true, next_before_seq: 4 } as never)
    await flush()
    expect(store.getState().search.cid).toBe('b')
    const lm = store.loadMoreHits()
    expect(f.last('search').params).toEqual({ q: 'ab', limit: 20, before_seq: 4 })
    f.last('search').d.resolve({
      hits: [hit(2, 'b')],
      has_more: false,
      next_before_seq: null,
    } as never)
    await lm
    expect(store.getState().search.hits.map((h) => h.seq)).toEqual([4, 2])
  })

  it('open() re-tags the per-conversation box, so its hits can never page the new conversation', async () => {
    const { f, store } = await opened()
    store.setQuery('ab')
    vi.advanceTimersByTime(DEBOUNCE_MS)
    f.last('search').d.resolve({ hits: [hit(9)], has_more: true, next_before_seq: 9 } as never)
    await flush()
    const o = store.open('b') // an explicit switch from the chat list: the box is re-run
    expect(store.getState().search.hits).toEqual([]) // §2: A's hits were A's
    expect(store.getState().search.cid).toBeNull() // and the tag goes with them
    const n = f.calls.length
    void store.loadMoreHits()
    expect(f.calls.length).toBe(n) // nothing to page, and nothing to page it against
    await f.answer(f.last('context'))
    await o
    const s = f.last('search')
    expect(s.cid).toBe('b')
    s.d.resolve({ hits: [hit(3, 'b')], has_more: false, next_before_seq: null } as never)
    await flush()
    expect(store.getState().search.cid).toBe('b')
  })

  it('the global hit list survives a jump into another conversation', async () => {
    const { f, store } = await opened()
    store.setScope('all')
    store.setQuery('lighthouse')
    vi.advanceTimersByTime(DEBOUNCE_MS)
    f.last('searchAll').d.resolve({
      hits: [hit(382, 'demo', 'lighthouse'), hit(1, 'trip-planning', 'lighthouse')],
      has_more: true,
      next_cursor: 'c9',
    } as never)
    await flush()
    const before = store.getState().searchAll.hits

    // tap the second hit — conversation_id read at tap time (rule 4)
    const target = before[1]
    const j = store.jumpTo(target.conversation_id, target.seq, 'center')
    await f.answer(f.last('context'))
    await j
    const s = store.getState()
    expect(s.cid).toBe('trip-planning')
    expect(s.searchAll.hits).toBe(before) // same array: never cleared, never merged into the stream
    expect(s.searchAll.cursor).toBe('c9')
    expect(s.searchAll.hasMore).toBe(true)
  })

  it('the global calendar is loaded from /days and is not dropped by a conversation switch', async () => {
    const { f, store } = await opened()
    store.setScope('all')
    const d = store.loadDays()
    const call = f.last()
    expect(call.kind).toBe('daysAll') // no cid in the request
    const payload: GlobalDay[] = [
      {
        day: '2026-08-10',
        count: 14,
        conversations: [
          { conversation_id: 'demo', count: 10, first_seq: 590 },
          { conversation_id: 'trip-planning', count: 4, first_seq: 1 },
        ],
      },
    ]
    call.d.resolve(payload as never)
    await d
    expect(store.getState().daysAll.list).toEqual(payload)

    // tapping a conversation inside a day = jumpTo(cid, first_seq, 'top')
    const c = payload[0].conversations[1]
    const j = store.jumpTo(c.conversation_id, c.first_seq, 'top')
    expect(f.last('context').params).toEqual({ anchor_seq: 1, before: 0, after: PAGE })
    await f.answer(f.last('context'))
    await j
    expect(store.getState().cid).toBe('trip-planning')
    expect(store.getState().daysAll.list).toEqual(payload) // conversation-independent, kept
  })

  it('days: a failed first load is the box\'s own error, not "no days" and not the stream\'s', async () => {
    const { f, store } = await opened()
    const rows = seqs(store)
    const d = store.loadDays()
    expect(store.getState().days.loading).toBe(true)
    f.last('days').d.reject(new Error('boom'))
    await d
    const s = store.getState()
    expect(s.days.error).toMatch(/^days: .*boom/) // the calendar can say what went wrong…
    expect(s.days.loading).toBe(false) // …the owner cleared its own flag…
    expect(s.days.list).toEqual([]) // …and an empty list alone never means "no days"
    expect(s.error).toBeNull() // the stream banner is not the calendar's error (§2)
    expect(seqs(store)).toEqual(rows) // and the stream itself is untouched
  })

  it('days: a failed reload keeps the days already loaded, and a success clears the error', async () => {
    const { f, store } = await opened()
    const d1 = store.loadDays()
    f.last('days').d.resolve([{ day: '2026-07-15', count: 8, first_seq: 1 }] as never)
    await d1

    const d2 = store.loadDays() // e.g. the calendar was reopened
    f.last('days').d.reject(new Error('offline'))
    await d2
    expect(store.getState().days.error).toMatch(/offline/)
    expect(store.getState().days.list.map((x) => x.day)).toEqual(['2026-07-15']) // kept

    const d3 = store.loadDays()
    expect(store.getState().days.error).toBeNull() // the new request owns the box again
    f.last('days').d.resolve([{ day: '2026-07-16', count: 2, first_seq: 5 }] as never)
    await d3
    const s = store.getState()
    expect(s.days.error).toBeNull()
    expect(s.days.list.map((x) => x.day)).toEqual(['2026-07-16'])
  })

  it('days.all: own error, and a stale failure never clears a live request\'s loading', async () => {
    const { f, store } = await opened()
    store.setScope('all')
    const d1 = store.loadDays()
    const call1 = f.last('daysAll')
    const d2 = store.loadDays() // supersedes it; this one owns the flag now
    const call2 = f.last('daysAll')
    expect(store.getState().daysAll.loading).toBe(true)

    call1.d.reject(new Error('dead request')) // the stale one fails…
    await d1
    expect(store.getState().daysAll.loading).toBe(true) // …and must not unlock the live one
    expect(store.getState().daysAll.error).toBeNull() // nor paint an error over it

    call2.d.reject(new Error('still offline'))
    await d2
    const s = store.getState()
    expect(s.daysAll.loading).toBe(false) // only the owner clears it
    expect(s.daysAll.error).toMatch(/still offline/)
    expect(s.error).toBeNull() // per box, never the stream (§2)
  })

  it('a stale /days (global) response is dropped after a scope switch back and forth', async () => {
    const { f, store } = await opened()
    store.setScope('all')
    const d1 = store.loadDays()
    const call1 = f.last('daysAll')
    const d2 = store.loadDays() // e.g. the calendar was reopened
    const call2 = f.last('daysAll')
    call2.d.resolve([{ day: '2026-08-15', count: 10, conversations: [] }] as never)
    await d2
    call1.d.resolve([{ day: '2026-01-01', count: 1, conversations: [] }] as never)
    await d1
    expect(store.getState().daysAll.list.map((x) => x.day)).toEqual(['2026-08-15'])
    expect(store.getState().daysAll.loading).toBe(false)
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

  it('converts to the zone FIRST: a DST day (23 h long) does not shift the day key', () => {
    // America/New_York springs forward 2026-03-08 02:00 EST → 03:00 EDT, so that day is 23 h.
    // 04:30 EDT on 2026-03-08 = 08:30Z. Wall-clock arithmetic: 04:30 ≥ 04:00 → still 03-08.
    // Epoch arithmetic (08:30Z − 4 h = 04:30Z, still EST → 2026-03-07 23:30) would say 03-07.
    const t = Date.UTC(2026, 2, 8, 8, 30) / 1000
    expect(dayKey(t, 'America/New_York', 4)).toBe('2026-03-08')
    expect(dayKey(t, 'America/New_York', 0)).toBe('2026-03-08')
    // 01:30 EST the same morning is still the previous day at day-start 4
    expect(dayKey(Date.UTC(2026, 2, 8, 6, 30) / 1000, 'America/New_York', 4)).toBe('2026-03-07')
    // and the fall-back day (25 h) keeps its own boundary too: 03:30 EST on 2026-11-01 = 08:30Z
    expect(dayKey(Date.UTC(2026, 10, 1, 8, 30) / 1000, 'America/New_York', 4)).toBe('2026-10-31')
    expect(dayKey(Date.UTC(2026, 10, 1, 9, 30) / 1000, 'America/New_York', 4)).toBe('2026-11-01')
  })

  it('rolls over month and year boundaries', () => {
    // 2026-01-01 02:00 JST = 2025-12-31T17:00Z → day-start 4 puts it on 2025-12-31
    expect(dayKey(Date.UTC(2025, 11, 31, 17, 0) / 1000, 'Asia/Tokyo', 4)).toBe('2025-12-31')
    // 2026-03-01 01:00 JST → 2026-02-28
    expect(dayKey(Date.UTC(2026, 1, 28, 16, 0) / 1000, 'Asia/Tokyo', 4)).toBe('2026-02-28')
  })
})
