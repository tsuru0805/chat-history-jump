"""SQLite storage: the minimal message schema the read endpoints need.

Schema (one table):

    messages(
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT    NOT NULL,
        seq             INTEGER NOT NULL,   -- monotonic *within a conversation*, gaps allowed
        role            TEXT    NOT NULL,   -- 'user' / 'assistant' / anything you like
        content_json    TEXT    NOT NULL,   -- JSON: a plain string, or a list of content blocks
        created_at      REAL    NOT NULL,   -- unix epoch seconds (UTC)
        archived_at     REAL,               -- NULL = active window, non-NULL = archived
        status          TEXT    NOT NULL DEFAULT 'completed',  -- only 'completed' rows are read
        UNIQUE(conversation_id, seq)
    )

Why `seq` and not `id`/`created_at` as the cursor: `id` is global across conversations and
`created_at` is not monotonic in practice (clock adjustments, same-second writes). A
per-conversation sequence is the only cursor that gives stable paging and stable anchors.

Why `content_json` and not plain text: most AI-chat backends already store the model
message as JSON (content blocks, tool calls, ...). Storing it as JSON is what makes the
"search must encode the query as JSON first" pitfall real — see docs/pitfalls.md #1.
If your content is plain text, store it as a JSON string (`json.dumps(text)`) and everything
still works.
"""

from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Iterable, Iterator, Optional, Sequence

SCHEMA = """
CREATE TABLE IF NOT EXISTS messages (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT    NOT NULL,
    seq             INTEGER NOT NULL,
    role            TEXT    NOT NULL,
    content_json    TEXT    NOT NULL,
    created_at      REAL    NOT NULL,
    archived_at     REAL,
    status          TEXT    NOT NULL DEFAULT 'completed',
    UNIQUE(conversation_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_messages_conv_seq ON messages(conversation_id, seq);
CREATE INDEX IF NOT EXISTS idx_messages_conv_created ON messages(conversation_id, created_at);
-- cross-conversation search pages by (created_at, id) DESC; without this index every
-- batch is a full scan plus a temp sort.
CREATE INDEX IF NOT EXISTS idx_messages_global ON messages(status, created_at DESC, id DESC);
"""


@dataclass(frozen=True)
class Message:
    id: int
    conversation_id: str
    seq: int
    role: str
    content_json: str
    created_at: float
    archived_at: Optional[float]
    status: str

    @property
    def archived(self) -> bool:
        return self.archived_at is not None

    def content(self):
        """Parsed `content_json` (a str, or a list of block dicts, or whatever you stored)."""
        return json.loads(self.content_json)


VisibleTextFn = Callable[[Message], str]


def default_visible_text(msg: Message) -> str:
    """Turn a stored message into the text a human sees in the chat window.

    Default rules:
      * JSON string            -> the string itself
      * list of content blocks -> the `text` of every block with `type == "text"`, joined by "\\n"
      * dict with "text"       -> that text
      * anything else          -> "" (not searchable, not shown)

    Search matches, snippets and the `text` field of every message all come from THIS
    function and nothing else. If your log contains things the reader must never see or
    find (hidden markers, tool payloads, private annotations), plug in your own function
    that strips them — the endpoints then cannot leak them, because there is no other
    text path. See README "visible_text hook".
    """
    try:
        data = msg.content()
    except (json.JSONDecodeError, TypeError):
        return ""
    if isinstance(data, str):
        return data
    if isinstance(data, dict):
        t = data.get("text")
        return t if isinstance(t, str) else ""
    if isinstance(data, list):
        parts = []
        for block in data:
            if isinstance(block, dict) and block.get("type") == "text":
                t = block.get("text")
                if isinstance(t, str):
                    parts.append(t)
            elif isinstance(block, str):
                parts.append(block)
        return "\n".join(parts)
    return ""


class MessageStore:
    """Thin SQLite wrapper. Read paths are what the service uses; `insert` exists for
    seeding, tests and for people who want to try the kit against their own data."""

    def __init__(self, path: str | Path = ":memory:") -> None:
        self.path = str(path)
        self._conn = sqlite3.connect(self.path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        if self.path != ":memory:":
            self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.executescript(SCHEMA)

    # ------------------------------------------------------------------ writes
    def insert(
        self,
        conversation_id: str,
        seq: int,
        role: str,
        content,
        created_at: float,
        archived_at: Optional[float] = None,
        status: str = "completed",
    ) -> int:
        """Insert one message. `content` is any JSON-serialisable value (str or block list)."""
        cur = self._conn.execute(
            "INSERT INTO messages(conversation_id, seq, role, content_json, created_at, archived_at, status)"
            " VALUES (?,?,?,?,?,?,?)",
            (
                conversation_id,
                seq,
                role,
                json.dumps(content, ensure_ascii=False),
                created_at,
                archived_at,
                status,
            ),
        )
        self._conn.commit()
        return int(cur.lastrowid)

    def insert_many(self, rows: Iterable[tuple]) -> None:
        """rows: (conversation_id, seq, role, content, created_at, archived_at, status)."""
        self._conn.executemany(
            "INSERT INTO messages(conversation_id, seq, role, content_json, created_at, archived_at, status)"
            " VALUES (?,?,?,?,?,?,?)",
            [
                (cid, seq, role, json.dumps(content, ensure_ascii=False), created, archived, status)
                for (cid, seq, role, content, created, archived, status) in rows
            ],
        )
        self._conn.commit()

    def close(self) -> None:
        self._conn.close()

    # ------------------------------------------------------------------- reads
    @staticmethod
    def _row(r: sqlite3.Row) -> Message:
        return Message(
            id=r["id"],
            conversation_id=r["conversation_id"],
            seq=r["seq"],
            role=r["role"],
            content_json=r["content_json"],
            created_at=r["created_at"],
            archived_at=r["archived_at"],
            status=r["status"],
        )

    def list_conversations(self) -> list[dict]:
        rows = self._conn.execute(
            "SELECT conversation_id, COUNT(*) AS n, MIN(created_at) AS first_at, MAX(created_at) AS last_at"
            " FROM messages WHERE status='completed' GROUP BY conversation_id"
            " ORDER BY last_at DESC, conversation_id ASC"
        ).fetchall()
        return [
            {"conversation_id": r["conversation_id"], "count": r["n"], "first_at": r["first_at"], "last_at": r["last_at"]}
            for r in rows
        ]

    def like_prefilter(
        self, conversation_id: str, like_pattern: str, before_seq: Optional[int], batch: int
    ) -> list[Message]:
        """Coarse SQL pre-filter: rows whose raw JSON contains `like_pattern` (already
        JSON-encoded and LIKE-escaped by the caller), newest first, strictly below `before_seq`."""
        sql = (
            "SELECT * FROM messages WHERE conversation_id=? AND status='completed'"
            " AND content_json LIKE ? ESCAPE '\\'"
        )
        params: list = [conversation_id, like_pattern]
        if before_seq is not None:
            sql += " AND seq < ?"
            params.append(before_seq)
        sql += " ORDER BY seq DESC LIMIT ?"
        params.append(batch)
        return [self._row(r) for r in self._conn.execute(sql, params).fetchall()]

    def scan_desc(self, conversation_id: str, before_seq: Optional[int], batch: int) -> list[Message]:
        """All completed rows newest first, strictly below `before_seq` — the no-prefilter
        search path (HistoryService(prefilter="none"))."""
        sql = "SELECT * FROM messages WHERE conversation_id=? AND status='completed'"
        params: list = [conversation_id]
        if before_seq is not None:
            sql += " AND seq < ?"
            params.append(before_seq)
        sql += " ORDER BY seq DESC LIMIT ?"
        params.append(batch)
        return [self._row(r) for r in self._conn.execute(sql, params).fetchall()]

    def scan_all_desc(
        self, like_pattern: Optional[str], cursor: Optional[tuple[float, int]], batch: int
    ) -> list[Message]:
        """Cross-conversation scan, newest first by (created_at, id), keyset-paged by the
        same pair. `like_pattern` None = no pre-filter."""
        sql = "SELECT * FROM messages WHERE status='completed'"
        params: list = []
        if like_pattern is not None:
            sql += " AND content_json LIKE ? ESCAPE '\\'"
            params.append(like_pattern)
        if cursor is not None:
            c, i = cursor
            # row-value comparison: uses idx_messages_global directly
            sql += " AND (created_at, id) < (?, ?)"
            params.extend([c, i])
        sql += " ORDER BY created_at DESC, id DESC LIMIT ?"
        params.append(batch)
        return [self._row(r) for r in self._conn.execute(sql, params).fetchall()]

    def all_seq_created(self) -> Iterator[tuple[str, int, float]]:
        """(conversation_id, seq, created_at) of every completed row — input for global /days.

        Streams: a calendar over a million-row history must not materialise a million
        tuples first."""
        cur = self._conn.execute(
            "SELECT conversation_id, seq, created_at FROM messages WHERE status='completed'"
            " ORDER BY conversation_id, seq"
        )
        for r in cur:
            yield (r["conversation_id"], r["seq"], r["created_at"])

    def seq_created_pairs(self, conversation_id: str) -> Iterator[tuple[int, float]]:
        """(seq, created_at) of every completed row, ordered by seq — input for /days. Streams."""
        cur = self._conn.execute(
            "SELECT seq, created_at FROM messages WHERE conversation_id=? AND status='completed' ORDER BY seq",
            (conversation_id,),
        )
        for r in cur:
            yield (r["seq"], r["created_at"])

    def latest_seq(self, conversation_id: str) -> Optional[int]:
        r = self._conn.execute(
            "SELECT MAX(seq) AS s FROM messages WHERE conversation_id=? AND status='completed'",
            (conversation_id,),
        ).fetchone()
        return r["s"] if r and r["s"] is not None else None

    def get_by_seq(self, conversation_id: str, seq: int) -> Optional[Message]:
        r = self._conn.execute(
            "SELECT * FROM messages WHERE conversation_id=? AND seq=? AND status='completed'",
            (conversation_id, seq),
        ).fetchone()
        return self._row(r) if r else None

    def nearest_seq(self, conversation_id: str, seq: int) -> Optional[int]:
        """Closest completed seq to `seq` by true distance; ties go to the OLDER (smaller) seq."""
        older = self._conn.execute(
            "SELECT seq FROM messages WHERE conversation_id=? AND status='completed' AND seq<=? ORDER BY seq DESC LIMIT 1",
            (conversation_id, seq),
        ).fetchone()
        newer = self._conn.execute(
            "SELECT seq FROM messages WHERE conversation_id=? AND status='completed' AND seq>? ORDER BY seq ASC LIMIT 1",
            (conversation_id, seq),
        ).fetchone()
        if older is None and newer is None:
            return None
        if older is None:
            return newer["seq"]
        if newer is None:
            return older["seq"]
        d_old = seq - older["seq"]
        d_new = newer["seq"] - seq
        return older["seq"] if d_old <= d_new else newer["seq"]

    def window_before(self, conversation_id: str, seq: int, n: int) -> list[Message]:
        """Up to n completed rows with seq < `seq`, newest first (caller reverses)."""
        rows = self._conn.execute(
            "SELECT * FROM messages WHERE conversation_id=? AND status='completed' AND seq<? ORDER BY seq DESC LIMIT ?",
            (conversation_id, seq, n),
        ).fetchall()
        return [self._row(r) for r in rows]

    def window_after(self, conversation_id: str, seq: int, n: int) -> list[Message]:
        rows = self._conn.execute(
            "SELECT * FROM messages WHERE conversation_id=? AND status='completed' AND seq>? ORDER BY seq ASC LIMIT ?",
            (conversation_id, seq, n),
        ).fetchall()
        return [self._row(r) for r in rows]

    def count(self, conversation_id: Optional[str] = None) -> int:
        if conversation_id is None:
            return int(self._conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0])
        return int(
            self._conn.execute(
                "SELECT COUNT(*) FROM messages WHERE conversation_id=?", (conversation_id,)
            ).fetchone()[0]
        )
