"""The three read operations, framework-free (FastAPI is only a thin layer on top).

    search(cid, q, limit, before_seq)   -> hits with 3-part snippets, cursor paging
    days(cid)                           -> [{day, count, first_seq}] for the calendar
    context(cid, anchor_seq, before, after) -> a window of messages around an anchor,
                                               continuous across the archive boundary

Every design decision here comes from a bug we hit in production; the numbered notes
refer to docs/pitfalls.md.
"""

from __future__ import annotations

import json
import re
from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Optional
from zoneinfo import ZoneInfo

from .store import Message, MessageStore, VisibleTextFn, default_visible_text

MAX_QUERY_CHARS = 100
MAX_SEARCH_LIMIT = 100
MAX_CONTEXT_SIDE = 200
SNIPPET_CONTEXT_CHARS = 30  # unit: Unicode code points (a grapheme cluster may be cut at the edges)
SQLITE_INT_MIN = -(2**63)
SQLITE_INT_MAX = 2**63 - 1


class ValidationError(ValueError):
    """Bad client input (maps to HTTP 400)."""


class NotFound(LookupError):
    """Conversation empty / anchor cannot be resolved (maps to HTTP 404)."""


# --------------------------------------------------------------------------- results
@dataclass
class SearchHit:
    conversation_id: str
    seq: int
    id: int
    role: str
    created_at: float
    archived: bool
    snippet_before: str
    snippet_match: str
    snippet_after: str


@dataclass
class SearchResult:
    hits: list[SearchHit]
    has_more: bool
    next_before_seq: Optional[int]

    def to_dict(self) -> dict:
        return {
            "hits": [asdict(h) for h in self.hits],
            "has_more": self.has_more,
            "next_before_seq": self.next_before_seq,
        }


@dataclass
class GlobalSearchResult:
    hits: list[SearchHit]
    has_more: bool
    next_cursor: Optional[str]

    def to_dict(self) -> dict:
        return {
            "hits": [asdict(h) for h in self.hits],
            "has_more": self.has_more,
            "next_cursor": self.next_cursor,
        }


@dataclass
class DayInfo:
    day: str  # "YYYY-MM-DD" in the configured local day (see day_start_hour / tz)
    count: int
    first_seq: int


@dataclass
class DayConversation:
    conversation_id: str
    count: int
    first_seq: int


@dataclass
class GlobalDayInfo:
    day: str
    count: int
    conversations: list[DayConversation] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "day": self.day,
            "count": self.count,
            "conversations": [asdict(c) for c in self.conversations],
        }


@dataclass
class ContextMessage:
    id: int
    seq: int
    role: str
    created_at: float
    archived: bool
    text: str


@dataclass
class ContextResult:
    anchor_seq: int
    requested_anchor_seq: Optional[int]
    messages: list[ContextMessage] = field(default_factory=list)
    has_more_before: bool = False
    has_more_after: bool = False

    def to_dict(self) -> dict:
        return {
            "anchor_seq": self.anchor_seq,
            "requested_anchor_seq": self.requested_anchor_seq,
            "messages": [asdict(m) for m in self.messages],
            "has_more_before": self.has_more_before,
            "has_more_after": self.has_more_after,
        }


# --------------------------------------------------------------------------- helpers
def json_encoded_fragment(q: str) -> str:
    """How `q` looks *inside* the stored JSON text.

    Pitfall #1: the column holds JSON, so a query containing `"`, `\\` or a newline must be
    searched in its escaped form (`\\"`, `\\\\`, `\\n`) or the SQL pre-filter silently misses
    every such row. `ensure_ascii=False` must match how the rows were written (we write
    with ensure_ascii=False; if your writer used the default ensure_ascii=True, non-ASCII
    text is stored as \\uXXXX and you must encode the query the same way).
    """
    return json.dumps(q, ensure_ascii=False)[1:-1]


def like_escape(fragment: str) -> str:
    """Escape LIKE metacharacters. Applied AFTER json encoding, so backslashes that JSON
    produced are escaped again (`\\\\` -> `\\\\\\\\`) — the order matters."""
    return fragment.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def like_pattern_for(q: str) -> str:
    return "%" + like_escape(json_encoded_fragment(q)) + "%"


def compile_query(q: str) -> "re.Pattern[str]":
    """Precise matcher over *visible* text. Case-insensitive for ASCII letters only, exact
    for everything else — deliberately the same rule SQLite's LIKE uses, so the pre-filter
    and the precise filter never disagree on what counts as a match."""
    return re.compile(re.escape(q), re.IGNORECASE | re.ASCII)


def validate_query(q: str) -> str:
    if q is None or q.strip() == "":
        raise ValidationError("q must not be empty")
    if len(q) > MAX_QUERY_CHARS:
        raise ValidationError(f"q longer than {MAX_QUERY_CHARS} characters")
    return q


def clamp(n: Optional[int], lo: int, hi: int, default: int) -> int:
    if n is None:
        return default
    return max(lo, min(hi, int(n)))


def format_global_cursor(created_at: float, row_id: int) -> str:
    # repr(float) round-trips exactly, so the equality half of the keyset predicate
    # (created_at = ? AND id < ?) is safe.
    return f"{float(created_at)!r}:{int(row_id)}"


def parse_global_cursor(cursor: Optional[str]) -> Optional[tuple[float, int]]:
    if cursor is None or cursor == "":
        return None
    created, sep, rid = cursor.rpartition(":")
    if not sep:
        raise ValidationError("cursor malformed")
    try:
        c = float(created)
        i = int(rid)
    except ValueError:
        raise ValidationError("cursor malformed")
    if c != c or c in (float("inf"), float("-inf")):
        raise ValidationError("cursor malformed")
    # row ids start at 1; 0 / negative would silently skip every row sharing the timestamp
    if not 1 <= i <= SQLITE_INT_MAX:
        raise ValidationError("cursor malformed")
    return (c, i)


def validate_seq(n: Optional[int], name: str) -> Optional[int]:
    """Cursors/anchors must fit SQLite's signed 64-bit INTEGER, or the driver raises
    OverflowError deep inside a query (a 500 instead of a 400)."""
    if n is None:
        return None
    n = int(n)
    if not SQLITE_INT_MIN <= n <= SQLITE_INT_MAX:
        raise ValidationError(f"{name} out of range")
    return n


# --------------------------------------------------------------------------- service
class HistoryService:
    def __init__(
        self,
        store: MessageStore,
        visible_text: Optional[VisibleTextFn] = None,
        tz: str = "UTC",
        day_start_hour: int = 0,
        prefilter: str = "like",
    ) -> None:
        """
        visible_text  — see store.default_visible_text; the ONLY text path.
        tz            — IANA zone name for the calendar ("Asia/Tokyo", "Europe/Berlin", ...).
        day_start_hour— when a "day" starts, 0-23. Chat at 01:30 with day_start_hour=4 counts
                        as the previous evening (pitfall #5). 0 = plain calendar days.
        prefilter     — "like" (default): SQL LIKE over the raw JSON narrows candidates before
                        the precise visible-text match. Complete ONLY if every string that can
                        match in the visible text also appears contiguously in content_json.
                        Removing text breaks that too: a hook turning "foo[hidden]bar" into
                        "foobar" creates the match "foobar", which is nowhere in the raw JSON.
                        The default extractor joins blocks with "\n", so a query spanning two
                        blocks is likewise a miss (see docs/api.md "Completeness").
                        "none": scan every completed row newest-first and match in Python —
                        always complete, O(rows) per page. Use it whenever your hook removes
                        or rewrites anything, and whenever completeness matters more than speed.
        """
        self.store = store
        self.visible_text = visible_text or default_visible_text
        self.tz = ZoneInfo(tz)
        if not 0 <= int(day_start_hour) <= 23:
            raise ValueError("day_start_hour must be 0..23")
        self.day_start_hour = int(day_start_hour)
        if prefilter not in ("like", "none"):
            raise ValueError("prefilter must be 'like' or 'none'")
        self.prefilter = prefilter

    # ------------------------------------------------------------------ search
    def search(
        self,
        conversation_id: str,
        q: str,
        limit: Optional[int] = 20,
        before_seq: Optional[int] = None,
    ) -> SearchResult:
        """Search ONE conversation. Cursor = seq (newest first)."""
        q = validate_query(q)
        limit = clamp(limit, 1, MAX_SEARCH_LIMIT, 20)
        before_seq = validate_seq(before_seq, "before_seq")
        like = like_pattern_for(q) if self.prefilter == "like" else None

        def fetch(cursor, batch):
            if like is not None:
                return self.store.like_prefilter(conversation_id, like, cursor, batch)
            return self.store.scan_desc(conversation_id, cursor, batch)

        hits, has_more = self._collect_hits(q, limit, before_seq, fetch, lambda row: row.seq)
        # Cursor = seq of the last TRUE hit; rows we discarded between hits get re-scanned
        # next page, which is correct (they will be discarded again) and never skips a hit.
        next_before_seq = hits[-1].seq if (has_more and hits) else None
        return SearchResult(hits=hits, has_more=has_more, next_before_seq=next_before_seq)

    def search_all(
        self,
        q: str,
        limit: Optional[int] = 20,
        cursor: Optional[str] = None,
    ) -> GlobalSearchResult:
        """Search ACROSS conversations (apps with one thread per topic, ChatGPT-style).

        Ordering is newest first by (created_at, id) — `seq` is per-conversation and cannot
        order rows from different conversations. The cursor is therefore an opaque string
        (`"<created_at>:<id>"`); clients pass it back verbatim. Every hit carries its
        `conversation_id`, so tapping one is `jumpTo(conversation_id, seq)`.
        """
        q = validate_query(q)
        limit = clamp(limit, 1, MAX_SEARCH_LIMIT, 20)
        cur = parse_global_cursor(cursor)
        like = like_pattern_for(q) if self.prefilter == "like" else None

        def fetch(c, batch):
            return self.store.scan_all_desc(like, c, batch)

        hits, has_more = self._collect_hits(q, limit, cur, fetch, lambda row: (row.created_at, row.id))
        next_cursor = format_global_cursor(hits[-1].created_at, hits[-1].id) if (has_more and hits) else None
        return GlobalSearchResult(hits=hits, has_more=has_more, next_cursor=next_cursor)

    def _collect_hits(self, q, limit, cursor, fetch, cursor_of):
        """Shared loop: fetch batches newest-first from `cursor`, keep rows whose VISIBLE
        text matches, stop at limit+1 true hits or when the source is exhausted.

        Batches are bigger than the page on purpose: a batch full of false positives
        (matches in JSON keys, hidden markers, tool payloads) must not end the page early
        (pitfall #4)."""
        pattern = compile_query(q)
        batch = max(50, limit * 4)
        hits: list[SearchHit] = []
        exhausted = False
        while len(hits) < limit + 1 and not exhausted:
            rows = fetch(cursor, batch)
            if len(rows) < batch:
                exhausted = True
            for row in rows:
                text = self.visible_text(row)
                m = pattern.search(text)
                if not m:
                    continue  # pitfall #2: matched only in hidden/raw content -> not a hit
                hits.append(self._hit(row, text, m.start(), m.end()))
                if len(hits) == limit + 1:
                    break
            if rows:
                cursor = cursor_of(rows[-1])
        has_more = len(hits) > limit
        return hits[:limit], has_more

    @staticmethod
    def _hit(row: Message, text: str, start: int, end: int) -> SearchHit:
        # Pitfall #3: never ship offsets. Python counts code points, JS counts UTF-16
        # units, Swift counts grapheme clusters — one emoji before the match and every
        # client highlights the wrong slice. Ship the three pieces of the string instead.
        return SearchHit(
            conversation_id=row.conversation_id,
            seq=row.seq,
            id=row.id,
            role=row.role,
            created_at=row.created_at,
            archived=row.archived,
            snippet_before=text[max(0, start - SNIPPET_CONTEXT_CHARS) : start],
            snippet_match=text[start:end],
            snippet_after=text[end : end + SNIPPET_CONTEXT_CHARS],
        )

    # -------------------------------------------------------------------- days
    def day_key(self, created_at: float) -> str:
        """Local day of a timestamp, honouring day_start_hour.

        Convert to the zone FIRST, then move the wall clock back by day_start_hour.
        Doing it the other way round (shift the epoch, then convert) is wrong across DST:
        New York 2026-03-08 04:00 with a 04:00 boundary would land on March 7.
        """
        local = datetime.fromtimestamp(created_at, tz=self.tz)
        return (local - timedelta(hours=self.day_start_hour)).date().isoformat()

    def days(self, conversation_id: str) -> list[DayInfo]:
        """One entry per local day that has at least one message.

        `first_seq` is the smallest seq of that day — chosen by seq, NOT by created_at,
        because two rows written in the same second (or after a clock adjustment) can be
        in the "wrong" time order while their seq order is the conversation order the
        reader expects (pitfall #6).
        """
        out: dict[str, DayInfo] = {}
        for seq, created_at in self.store.seq_created_pairs(conversation_id):
            key = self.day_key(created_at)
            info = out.get(key)
            if info is None:
                out[key] = DayInfo(day=key, count=1, first_seq=seq)
            else:
                info.count += 1
                if seq < info.first_seq:
                    info.first_seq = seq
        return [out[k] for k in sorted(out)]

    def days_all(self) -> list[GlobalDayInfo]:
        """Calendar ACROSS conversations: per local day, the total count and the list of
        conversations touched that day (each with its own first_seq, so tapping one is
        `jumpTo(conversation_id, first_seq, 'top')`). Conversations within a day are
        sorted by conversation_id (deterministic; clients may re-sort by whatever they
        show, e.g. a title)."""
        out: dict[str, dict[str, DayConversation]] = {}
        for cid, seq, created_at in self.store.all_seq_created():
            key = self.day_key(created_at)
            per_day = out.setdefault(key, {})
            info = per_day.get(cid)
            if info is None:
                per_day[cid] = DayConversation(conversation_id=cid, count=1, first_seq=seq)
            else:
                info.count += 1
                if seq < info.first_seq:
                    info.first_seq = seq
        result = []
        for day in sorted(out):
            convs = [out[day][c] for c in sorted(out[day])]
            result.append(GlobalDayInfo(day=day, count=sum(c.count for c in convs), conversations=convs))
        return result

    # ----------------------------------------------------------------- context
    def context(
        self,
        conversation_id: str,
        anchor_seq: Optional[int] = None,
        before: Optional[int] = 30,
        after: Optional[int] = 30,
    ) -> ContextResult:
        """Window around an anchor. Ignores archived_at entirely: the active window and the
        archive are one continuous stream to the reader (pitfall #7).

        anchor_seq None      -> newest message (open the history page at the bottom)
        anchor_seq missing / not completed -> snapped to the nearest completed seq
                                              (ties go to the older one)
        empty conversation   -> NotFound
        """
        before_n = clamp(before, 0, MAX_CONTEXT_SIDE, 30)
        after_n = clamp(after, 0, MAX_CONTEXT_SIDE, 30)
        anchor_seq = validate_seq(anchor_seq, "anchor_seq")
        requested = anchor_seq
        if anchor_seq is None:
            resolved = self.store.latest_seq(conversation_id)
        else:
            row = self.store.get_by_seq(conversation_id, anchor_seq)
            resolved = row.seq if row else self.store.nearest_seq(conversation_id, anchor_seq)
        if resolved is None:
            raise NotFound("conversation has no messages")

        anchor_row = self.store.get_by_seq(conversation_id, resolved)
        assert anchor_row is not None
        older = self.store.window_before(conversation_id, resolved, before_n + 1)
        newer = self.store.window_after(conversation_id, resolved, after_n + 1)
        has_more_before = len(older) > before_n
        has_more_after = len(newer) > after_n
        older = list(reversed(older[:before_n]))
        newer = newer[:after_n]
        msgs = [self._ctx(m) for m in older] + [self._ctx(anchor_row)] + [self._ctx(m) for m in newer]
        return ContextResult(
            anchor_seq=resolved,
            requested_anchor_seq=requested,
            messages=msgs,
            has_more_before=has_more_before,
            has_more_after=has_more_after,
        )

    def _ctx(self, row: Message) -> ContextMessage:
        return ContextMessage(
            id=row.id,
            seq=row.seq,
            role=row.role,
            created_at=row.created_at,
            archived=row.archived,
            text=self.visible_text(row),
        )
