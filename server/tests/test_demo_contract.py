"""Pin the exact values printed in docs/api.md.

The examples in the contract are real responses from the demo database. They drifted once
(the seed changed, the docs did not), so every value a reader might copy is asserted here.
If you change `seed_demo.py`, these fail and you update `docs/api.md` in the same commit.

The demo is served exactly as the README documents it:

    python -m chat_history_jump serve --db demo.db --tz Asia/Tokyo --day-start-hour 4 \
        --visible-text examples.strip_markers:visible_text

so the `[mood: ...]` / `[secret: ...]` markers are stripped — which is why the `context`
example's text starts at "The lighthouse light...".
"""

from __future__ import annotations

import pytest

import sys
from pathlib import Path

from chat_history_jump import HistoryService, MessageStore
from chat_history_jump.seed_demo import build

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from examples.strip_markers import visible_text  # noqa: E402


@pytest.fixture(scope="module")
def demo() -> HistoryService:
    store = MessageStore(":memory:")
    build(store, tz="Asia/Tokyo")
    return HistoryService(store, visible_text=visible_text, tz="Asia/Tokyo", day_start_hour=4)


def test_health_example(demo: HistoryService):
    """docs/api.md prints GET /health's payload; pin every field of it."""
    from chat_history_jump import create_app
    from fastapi.testclient import TestClient

    app = create_app(demo.store, visible_text=visible_text, tz="Asia/Tokyo", day_start_hour=4)
    assert TestClient(app).get("/health").json() == {
        "ok": True, "tz": "Asia/Tokyo", "day_start_hour": 4, "prefilter": "like",
    }


def test_conversations_example(demo: HistoryService):
    convs = {c["conversation_id"]: c for c in demo.store.list_conversations()}
    assert convs["demo"]["count"] == 373
    assert convs["demo"]["first_at"] == 1784116800.0
    assert convs["demo"]["last_at"] == 1786794610.0
    assert convs["trip-planning"]["count"] == 4
    assert convs["trip-planning"]["first_at"] == 1786356000.0
    assert convs["trip-planning"]["last_at"] == 1786356900.0


def test_search_example(demo: HistoryService):
    res = demo.search("demo", "lighthouse 🌊", limit=2)
    a, b = res.hits
    assert (a.seq, a.id, a.role, a.created_at, a.archived) == (351, 342, "user", 1786555080.0, False)
    assert (b.seq, b.id, b.role, b.created_at, b.archived) == (310, 302, "user", 1786308840.0, True)
    for h in (a, b):
        assert h.conversation_id == "demo"
        assert h.snippet_before == "y planning: let's meet at the "
        assert h.snippet_match == "lighthouse 🌊"
        assert h.snippet_after == " at six"
    assert res.has_more is True and res.next_before_seq == 310


def test_context_example(demo: HistoryService):
    ctx = demo.context("demo", anchor_seq=None, before=1, after=0)
    assert (ctx.anchor_seq, ctx.requested_anchor_seq) == (384, None)
    older, newest = ctx.messages
    assert (older.id, older.seq, older.role, older.created_at, older.archived) == (
        372, 382, "assistant", 1786740780.0, False,
    )
    assert older.text == "The lighthouse light turns every twelve seconds, if you were wondering."
    assert (newest.id, newest.seq, newest.role, newest.created_at, newest.archived) == (
        374, 384, "assistant", 1786794610.0, False,
    )
    assert newest.text == "final: a horse walks in"
    assert ctx.has_more_before is True and ctx.has_more_after is False


def test_days_example(demo: HistoryService):
    days = demo.days("demo")
    assert [(d.day, d.count, d.first_seq) for d in days[:2]] == [
        ("2026-07-15", 8, 1),
        ("2026-07-16", 10, 9),
    ]


def test_global_search_example(demo: HistoryService):
    res = demo.search_all("bakery", limit=2)
    a, b = res.hits
    # every field docs/api.md prints for BOTH hits, `archived` included
    assert (a.conversation_id, a.seq, a.id, a.role, a.created_at, a.archived) == (
        "demo", 381, 371, "assistant", 1786740300.0, False,
    )
    assert (a.snippet_before, a.snippet_match, a.snippet_after) == ("The ", "bakery", " is called Two Ovens. You like")
    assert (b.conversation_id, b.seq, b.id, b.role, b.created_at, b.archived) == (
        "demo", 380, 370, "user", 1786739940.0, False,
    )
    assert (b.snippet_before, b.snippet_match, b.snippet_after) == (
        "p forgetting the name of that ", "bakery", " near the station",
    )
    assert res.has_more is True and res.next_cursor == "1786739940.0:370"


def test_global_days_example(demo: HistoryService):
    day = next(d for d in demo.days_all() if d.day == "2026-08-10")
    assert day.count == 26
    assert [(c.conversation_id, c.count, c.first_seq) for c in day.conversations] == [
        ("demo", 22, 306),
        ("trip-planning", 4, 1),
    ]


def test_checklist_queries_still_behave_as_documented(demo: HistoryService):
    """docs/client-algorithm.md §9 tells the reader what to expect from two queries."""
    # "lighthouse": many `demo` hits before the first other conversation (that is why §9
    # tells you to search `bakery` instead when checking the cross-conversation case)
    hits = demo.search_all("lighthouse", limit=20).hits
    lead = 0
    for h in hits:
        if h.conversation_id != "demo":
            break
        lead += 1
    assert lead >= 10, lead
    # "bakery": another conversation appears within the first page
    bakery = demo.search_all("bakery", limit=8).hits
    assert any(h.conversation_id != "demo" for h in bakery)
