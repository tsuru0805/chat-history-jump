import type {
  Api,
  ContextResponse,
  ConversationsResponse,
  DaysResponse,
  GlobalDaysResponse,
  GlobalSearchResponse,
  HealthResponse,
  SearchResponse,
} from './types';

export const DEFAULT_API_BASE = 'http://127.0.0.1:8890';

/** Base URL: `EXPO_PUBLIC_API_BASE` at build time, else the demo server. */
export function apiBaseFromEnv(): string {
  const v = process.env.EXPO_PUBLIC_API_BASE;
  return (v && v.trim()) || DEFAULT_API_BASE;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly url: string,
    body: string,
  ) {
    super(`HTTP ${status} ${url}${body ? `: ${body.slice(0, 200)}` : ''}`);
    this.name = 'ApiError';
  }
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) {
    let body = '';
    try {
      body = await res.text();
    } catch {
      /* ignore */
    }
    throw new ApiError(res.status, url, body);
  }
  return (await res.json()) as T;
}

function qs(params: Record<string, string | number | null | undefined>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

/** Thin fetch client over the seven endpoints in docs/api.md. */
export function createApi(base: string): Api {
  const root = base.replace(/\/+$/, '');
  const conv = (cid: string) => `${root}/conversations/${encodeURIComponent(cid)}`;
  return {
    context(cid, { anchor_seq, before, after }) {
      return getJson<ContextResponse>(`${conv(cid)}/context${qs({ anchor_seq, before, after })}`);
    },
    search(cid, q, limit, beforeSeq) {
      return getJson<SearchResponse>(
        `${conv(cid)}/search${qs({ q, limit, before_seq: beforeSeq ?? undefined })}`,
      );
    },
    days(cid) {
      return getJson<DaysResponse>(`${conv(cid)}/days`);
    },
    // Across conversations. The cursor is opaque: pass `next_cursor` back verbatim, never a seq.
    searchAll(q, limit, cursor) {
      return getJson<GlobalSearchResponse>(`${root}/search${qs({ q, limit, cursor: cursor ?? undefined })}`);
    },
    daysAll() {
      return getJson<GlobalDaysResponse>(`${root}/days`);
    },
    conversations() {
      return getJson<ConversationsResponse>(`${root}/conversations`);
    },
    health() {
      return getJson<HealthResponse>(`${root}/health`);
    },
  };
}
