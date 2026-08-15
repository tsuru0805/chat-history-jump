import type {
  Api,
  ContextResponse,
  DaysResponse,
  GlobalDaysResponse,
  GlobalSearchResponse,
  Message,
  SearchHit,
  SearchResponse,
} from '../src/types';

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function msg(seq: number, extra: Partial<Message> = {}): Message {
  return {
    id: seq + 1000,
    seq,
    role: seq % 2 ? 'user' : 'assistant',
    created_at: 1786000000 + seq * 60,
    archived: false,
    text: `message ${seq}`,
    ...extra,
  };
}

export function msgs(from: number, to: number): Message[] {
  const out: Message[] = [];
  for (let s = from; s <= to; s++) out.push(msg(s));
  return out;
}

export function ctx(messages: Message[], anchor: number, before = true, after = false): ContextResponse {
  return {
    anchor_seq: anchor,
    requested_anchor_seq: anchor,
    messages,
    has_more_before: before,
    has_more_after: after,
  };
}

export function hit(seq: number, conversationId = 'demo'): SearchHit {
  return {
    conversation_id: conversationId,
    seq,
    id: seq + 1000,
    role: 'user',
    created_at: 1786000000 + seq * 60,
    archived: false,
    snippet_before: 'meet at the ',
    snippet_match: 'lighthouse 🌊',
    snippet_after: ' at six',
  };
}

export interface FakeApi extends Api {
  contextCalls: { cid: string; params: { anchor_seq?: number; before: number; after: number } }[];
  searchCalls: { cid: string; q: string; limit: number; beforeSeq?: number | null }[];
  daysCalls: string[];
  searchAllCalls: { q: string; limit: number; cursor?: string | null }[];
  daysAllCalls: number;
  /** Deferreds in call order; resolve/reject them from the test. */
  contextD: Deferred<ContextResponse>[];
  searchD: Deferred<SearchResponse>[];
  daysD: Deferred<DaysResponse>[];
  searchAllD: Deferred<GlobalSearchResponse>[];
  daysAllD: Deferred<GlobalDaysResponse>[];
}

export function fakeApi(): FakeApi {
  const api: FakeApi = {
    contextCalls: [],
    searchCalls: [],
    daysCalls: [],
    searchAllCalls: [],
    daysAllCalls: 0,
    contextD: [],
    searchD: [],
    daysD: [],
    searchAllD: [],
    daysAllD: [],
    context(cid, params) {
      api.contextCalls.push({ cid, params });
      const d = deferred<ContextResponse>();
      api.contextD.push(d);
      return d.promise;
    },
    search(cid, q, limit, beforeSeq) {
      api.searchCalls.push({ cid, q, limit, beforeSeq });
      const d = deferred<SearchResponse>();
      api.searchD.push(d);
      return d.promise;
    },
    days(cid) {
      api.daysCalls.push(cid);
      const d = deferred<DaysResponse>();
      api.daysD.push(d);
      return d.promise;
    },
    searchAll(q, limit, cursor) {
      api.searchAllCalls.push({ q, limit, cursor });
      const d = deferred<GlobalSearchResponse>();
      api.searchAllD.push(d);
      return d.promise;
    },
    daysAll() {
      api.daysAllCalls += 1;
      const d = deferred<GlobalDaysResponse>();
      api.daysAllD.push(d);
      return d.promise;
    },
    conversations: () =>
      Promise.resolve({
        conversations: [
          { conversation_id: 'demo', count: 1, first_at: 0, last_at: 1 },
          { conversation_id: 'trip-planning', count: 4, first_at: 0, last_at: 2 },
        ],
      }),
    health: () => Promise.resolve({ ok: true, tz: 'Asia/Tokyo', day_start_hour: 4 }),
  };
  return api;
}

/** Let pending microtasks (resolved promises) run. */
export async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}
