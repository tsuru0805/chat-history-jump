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
from datetime import datetime, timezone
from typing import Optional
from zoneinfo import ZoneInfo

from .store import Message, MessageStore, VisibleTextFn, default_visible_text

MAX_QUERY_CHARS = 100
MAX_SEARCH_LIMIT = 100
MAX_CONTEXT_SIDE = 200
SNIPPET_CONTEXT_CHARS = 30


class ValidationError(ValueError):
    """Bad client input (maps to HTTP 400)."""


class NotFound(LookupError):
    """Conversation empty / anchor cannot be resolved (maps to HTTP 404)."""


# --------------------------------------------------------------------------- results
@dataclass
class SearchHit:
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
class DayInfo:
    day: str  # "YYYY-MM-DD" in the configured local day (see day_start_hour / tz)
    count: int
    first_seq: int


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


# --------------------------------------------------------------------------- service
class HistoryService:
    def __init__(
        self,
        store: MessageStore,
        visible_text: Optional[VisibleTextFn] = None,
        tz: str = "UTC",
        day_start_hour: int = 0,
    ) -> None:
        """
        visible_text  — see store.default_visible_text; the ONLY text path.
        tz            — IANA zone name for the calendar ("Asia/Tokyo", "Europe/Berlin", ...).
        day_start_hour— when a "day" starts, 0-23. Chat at 01:30 with day_start_hour=4 counts
                        as the previous evening (pitfall #5). 0 = plain calendar days.
        """
        self.store = store
        self.visible_text = visible_text or default_visible_text
        self.tz = ZoneInfo(tz)
        if not 0 <= int(day_start_hour) <= 23:
            raise ValueError("day_start_hour must be 0..23")
        self.day_start_hour = int(day_start_hour)

    # ------------------------------------------------------------------ search
    def search(
        self,
        conversation_id: str,
        q: str,
        limit: Optional[int] = 20,
        before_seq: Optional[int] = None,
    ) -> SearchResult:
        q = validate_query(q)
        limit = clamp(limit, 1, MAX_SEARCH_LIMIT, 20)
        pattern = compile_query(q)
        like = like_pattern_for(q)
        # Pre-filter batches are bigger than the page: a batch full of false positives
        # (matches in JSON keys, hidden markers, tool payloads) must not end the page early.
        batch = max(50, limit * 4)

        hits: list[SearchHit] = []
        cursor = before_seq
        exhausted = False
        while len(hits) < limit + 1 and not exhausted:
            rows = self.store.like_prefilter(conversation_id, like, cursor, batch)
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
                cursor = rows[-1].seq
        has_more = len(hits) > limit
        hits = hits[:limit]
        # Cursor = seq of the last TRUE hit; rows we discarded between hits get re-scanned
        # next page, which is correct (they will be discarded again) and never skips a hit.
        next_before_seq = hits[-1].seq if (has_more and hits) else None
        return SearchResult(hits=hits, has_more=has_more, next_before_seq=next_before_seq)

    @staticmethod
    def _hit(row: Message, text: str, start: int, end: int) -> SearchHit:
        # Pitfall #3: never ship offsets. Python counts code points, JS counts UTF-16
        # units, Swift counts grapheme clusters — one emoji before the match and every
        # client highlights the wrong slice. Ship the three pieces of the string instead.
        return SearchHit(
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
    def days(self, conversation_id: str) -> list[DayInfo]:
        """One entry per local day that has at least one message.

        `first_seq` is the smallest seq of that day — chosen by seq, NOT by created_at,
        because two rows written in the same second (or after a clock adjustment) can be
        in the "wrong" time order while their seq order is the conversation order the
        reader expects (pitfall #6).
        """
        out: dict[str, DayInfo] = {}
        shift = self.day_start_hour * 3600
        for seq, created_at in self.store.seq_created_pairs(conversation_id):
            local = datetime.fromtimestamp(created_at - shift, tz=timezone.utc).astimezone(self.tz)
            key = local.date().isoformat()
            info = out.get(key)
            if info is None:
                out[key] = DayInfo(day=key, count=1, first_seq=seq)
            else:
                info.count += 1
                if seq < info.first_seq:
                    info.first_seq = seq
        return [out[k] for k in sorted(out)]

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
