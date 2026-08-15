import type {
  Api,
  ContextResponse,
  Conversation,
  Day,
  GlobalDay,
  GlobalSearchResponse,
  Health,
  SearchResponse,
} from './types'

export const API_BASE: string =
  (import.meta.env.VITE_API_BASE as string | undefined)?.replace(/\/+$/, '') ??
  'http://127.0.0.1:8890'

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url)
  if (!res.ok) {
    let detail = ''
    try {
      detail = await res.text()
    } catch {
      /* ignore */
    }
    throw new Error(`HTTP ${res.status} ${url}${detail ? ` — ${detail.slice(0, 200)}` : ''}`)
  }
  return (await res.json()) as T
}

function qs(params: Record<string, string | number | undefined>): string {
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) sp.set(k, String(v))
  }
  const s = sp.toString()
  return s ? `?${s}` : ''
}

export function createApi(base: string = API_BASE): Api {
  const conv = (cid: string) => `${base}/conversations/${encodeURIComponent(cid)}`
  return {
    health: () => getJson<Health>(`${base}/health`),
    conversations: async () =>
      (await getJson<{ conversations: Conversation[] }>(`${base}/conversations`)).conversations,
    context: (cid, params) => getJson<ContextResponse>(`${conv(cid)}/context${qs(params)}`),
    search: (cid, params) => getJson<SearchResponse>(`${conv(cid)}/search${qs(params)}`),
    // Cross-conversation search: `cursor` is opaque, sent back exactly as received.
    searchAll: (params) => getJson<GlobalSearchResponse>(`${base}/search${qs(params)}`),
    days: async (cid) => (await getJson<{ days: Day[] }>(`${conv(cid)}/days`)).days,
    daysAll: async () => (await getJson<{ days: GlobalDay[] }>(`${base}/days`)).days,
  }
}
