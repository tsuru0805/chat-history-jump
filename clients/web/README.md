# Web reference client (Vite + React + TypeScript, PWA)

[`docs/client-algorithm.md`](../../docs/client-algorithm.md) typed out for the browser:
search → jump, calendar → jump, paging that keeps the viewport still, and the
cross-conversation ("all chats") variants of search and calendar.

```bash
npm install
npm run dev          # http://localhost:5173
```

The server must allow this origin — CORS is off by default:

```bash
python -m chat_history_jump serve --db demo.db --tz Asia/Tokyo --day-start-hour 4 \
    --cors-origin http://localhost:5173
```

The API base defaults to `http://127.0.0.1:8890`; override it with `VITE_API_BASE`
(e.g. `VITE_API_BASE=http://192.168.1.10:8890 npm run dev`).

| script | what it does |
|---|---|
| `npm run dev` | dev server on 5173 |
| `npm run build` | `tsc -b` + production bundle (PWA assets included) |
| `npm test` | vitest — the state machine, headless, no server needed |
| `npm run lint` | oxlint |
| `npm run icons` | regenerates `public/icons/*.png` from the SVG |

## Files

| file | role |
|---|---|
| `src/historyStore.ts` | **the whole state machine** — framework-free, no React import. Sections §1–§8 of the algorithm doc are mapped in the header comment |
| `src/historyStore.test.ts` | 29 tests: generations, settle timer, replace-on-jump / merge-on-page, re-entrancy, scope rules, day keys |
| `src/useHistoryStore.ts` | `useSyncExternalStore` binding; React only renders snapshots |
| `src/api.ts` | fetch wrappers, one per endpoint (per-conversation + global) |
| `src/types.ts` | wire types, mirroring `docs/api.md`; nothing derived client-side |
| `src/time.ts` | `dayKey` (§7 — tz first, then the wall-clock day start), day/time labels |
| `src/App.tsx` | the page: stream, search panel, scope control, `ResizeObserver`, viewport keeping |
| `src/Calendar.tsx` | month grid; in "all chats" mode a day expands into the conversations active that day |

The two platform-specific pieces live in `App.tsx` and are injected into the store as
`Platform`:

* `scrollTo(seq, mode)` → `element.scrollIntoView({ block })`, or `scrollTop = scrollHeight`
  for `'bottom'`;
* `keepViewport(apply)` → read `scrollHeight` before the prepend, then
  `scrollTop += (newScrollHeight - oldScrollHeight)` in a layout effect. The scroll
  container also sets `overflow-anchor: none` so the browser's own anchoring does not fight it.

`onLayoutChanged` is a `ResizeObserver` on the content element plus every `messages` commit —
the store scrolls to the pending anchor on each one and settles after `QUIET_MS` of quiet.

## Scope: "This chat" / "All chats"

The segmented control in the top bar switches **search and calendar** between the
per-conversation endpoints and the global ones (§8). It is hidden when the backend has only
one conversation. The two searches are separate state with different cursor types
(`before_seq: int` vs an opaque `cursor` string) and separate generations, so a scope switch
can never page one with the other's cursor. Global hits carry a conversation badge; tapping
one switches the stream to that conversation (its own `conversation_id`, read at tap time)
and the hit list stays on screen so you can try the next hit.

## Notes

* The search input is **uncontrolled** (`defaultValue` + `onInput`) so IME composition is not
  broken; the *request* is debounced, not the field ([pitfalls #13](../../docs/pitfalls.md)).
* Row keys are `seq`, never indexes ([pitfalls #14](../../docs/pitfalls.md)).
* Day dividers are derived with the server's `tz` / `day_start_hour` from `/health`; which
  days exist and where they start always comes from `/days`.
* The archive boundary is drawn as a thin divider and changes nothing about paging.
* In dev builds the store is exposed as `window.__historyStore` for poking at state from the
  console (stripped from production builds).

## PWA

`vite-plugin-pwa` precaches the app shell only — API calls always go to the network, so the
installed app shows a normal error when the server is unreachable rather than stale history.
`npm run build` emits the manifest, the service worker and the icons; installing works from
any served build (`npm run build && npm run preview`), not from the dev server.
