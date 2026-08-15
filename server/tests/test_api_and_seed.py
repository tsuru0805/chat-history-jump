from __future__ import annotations

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from chat_history_jump import MessageStore, create_app
from chat_history_jump.seed_demo import DEMO_CONVERSATION, TOPIC_THREADS, build, seed_file

from conftest import put


@pytest.fixture
def client(store: MessageStore):
    return TestClient(create_app(store, tz="UTC", day_start_hour=0, cors_origins=["http://localhost:5173"]))


def test_health_and_conversations(store: MessageStore, client: TestClient):
    put(store, 1, "hi", cid="a", created_at=10.0)
    put(store, 1, "hi", cid="b", created_at=20.0)
    assert client.get("/health").json()["ok"] is True
    convs = client.get("/conversations").json()["conversations"]
    assert [c["conversation_id"] for c in convs] == ["b", "a"]
    assert convs[0]["count"] == 1


def test_search_endpoint_shape_and_400(store: MessageStore, client: TestClient):
    put(store, 1, "the lighthouse", created_at=1.0)
    r = client.get("/conversations/c1/search", params={"q": "lighthouse"})
    assert r.status_code == 200
    body = r.json()
    assert set(body) == {"hits", "has_more", "next_before_seq"}
    assert set(body["hits"][0]) == {
        "conversation_id", "seq", "id", "role", "created_at", "archived",
        "snippet_before", "snippet_match", "snippet_after",
    }
    assert client.get("/conversations/c1/search", params={"q": ""}).status_code == 400
    assert client.get("/conversations/c1/search").status_code == 400
    assert client.get("/conversations/c1/search", params={"q": "x" * 101}).status_code == 400
    assert client.get("/conversations/c1/search", params={"q": "lighthouse", "limit": "abc"}).status_code == 422


def test_days_and_context_endpoints(store: MessageStore, client: TestClient):
    for seq in range(1, 6):
        put(store, seq, f"m{seq}", created_at=1_700_000_000.0 + seq)
    days = client.get("/conversations/c1/days").json()["days"]
    assert days == [{"day": "2023-11-14", "count": 5, "first_seq": 1}]
    ctx = client.get("/conversations/c1/context", params={"anchor_seq": 3, "before": 1, "after": 1}).json()
    assert [m["seq"] for m in ctx["messages"]] == [2, 3, 4]
    assert ctx["anchor_seq"] == 3 and ctx["requested_anchor_seq"] == 3
    latest = client.get("/conversations/c1/context", params={"before": 1, "after": 1}).json()
    assert latest["anchor_seq"] == 5 and latest["requested_anchor_seq"] is None
    assert client.get("/conversations/nope/context").status_code == 404


def test_cors_only_for_configured_origins(store: MessageStore, client: TestClient):
    r = client.get("/health", headers={"Origin": "http://localhost:5173"})
    assert r.headers.get("access-control-allow-origin") == "http://localhost:5173"
    r = client.get("/health", headers={"Origin": "http://evil.example"})
    assert r.headers.get("access-control-allow-origin") is None


def test_cors_off_by_default(store: MessageStore):
    c = TestClient(create_app(store))
    r = c.get("/health", headers={"Origin": "http://localhost:5173"})
    assert r.headers.get("access-control-allow-origin") is None


def test_out_of_range_ints_are_400_not_500(store: MessageStore, client: TestClient):
    put(store, 1, "lighthouse", created_at=1.0)
    huge = str(10**30)
    assert client.get("/conversations/c1/search", params={"q": "lighthouse", "before_seq": huge}).status_code == 400
    assert client.get("/conversations/c1/context", params={"anchor_seq": huge}).status_code == 400
    assert client.get("/search", params={"q": "lighthouse", "cursor": f"1.0:{huge}"}).status_code == 400
    assert client.get("/search", params={"q": "lighthouse", "cursor": "garbage"}).status_code == 400
    assert client.get("/search", params={"q": "lighthouse", "cursor": "nan:1"}).status_code == 400


def test_global_search_and_days_endpoints(store: MessageStore, client: TestClient):
    put(store, 1, "lighthouse in a", cid="a", created_at=100.0)
    put(store, 2, "nothing", cid="a", created_at=200.0)
    put(store, 1, "lighthouse in b", cid="b", created_at=150.0)
    put(store, 2, "lighthouse in b again", cid="b", created_at=150.0)  # same second as seq 1
    r = client.get("/search", params={"q": "lighthouse", "limit": 2}).json()
    assert [(h["conversation_id"], h["seq"]) for h in r["hits"]] == [("b", 2), ("b", 1)]
    assert r["has_more"] is True and isinstance(r["next_cursor"], str)
    r2 = client.get("/search", params={"q": "lighthouse", "limit": 2, "cursor": r["next_cursor"]}).json()
    assert [(h["conversation_id"], h["seq"]) for h in r2["hits"]] == [("a", 1)]
    assert r2["has_more"] is False and r2["next_cursor"] is None
    d = client.get("/days").json()["days"]
    assert d == [{"day": "1970-01-01", "count": 4, "conversations": [
        {"conversation_id": "a", "count": 2, "first_seq": 1},
        {"conversation_id": "b", "count": 2, "first_seq": 1},
    ]}]


# ------------------------------------------------------------------ seed
def test_seed_build_contains_every_pitfall_shape(store: MessageStore):
    summary = build(store)
    from chat_history_jump import HistoryService

    svc = HistoryService(store)
    assert summary["conversations"][DEMO_CONVERSATION] > 300
    assert summary["conversations"]["side-notes"] == 6
    assert set(TOPIC_THREADS) <= set(summary["conversations"])
    # superseded draft never surfaces
    assert svc.search(DEMO_CONVERSATION, "unicorn").hits == []
    assert svc.search(DEMO_CONVERSATION, "horse walks").hits
    # special characters searchable
    for q in ('"lighthouse"', "C:\\Users", "100%", "snake_case", "boring\nlighthouse", "lighthouse 🌊"):
        assert svc.search(DEMO_CONVERSATION, q).hits, q
    # marker demo: default sees the secret, hook (examples/strip_markers.py) hides it
    assert svc.search(DEMO_CONVERSATION, "secret: pineapple").hits
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from examples.strip_markers import visible_text

    hooked = HistoryService(store, visible_text=visible_text)
    assert hooked.search(DEMO_CONVERSATION, "secret").hits == []
    assert hooked.search(DEMO_CONVERSATION, "pineapple thing").hits
    # archive boundary exists and context crosses it
    ctx = svc.context(DEMO_CONVERSATION, anchor_seq=None, before=400, after=0)
    flags = [m.archived for m in ctx.messages]
    assert True in flags and False in flags
    assert flags == sorted(flags, reverse=True)  # archived rows first, then active, no interleave
    # seq holes exist
    seqs = [m.seq for m in ctx.messages]
    assert any(b - a > 1 for a, b in zip(seqs, seqs[1:]))
    # calendar has many days
    assert len(svc.days(DEMO_CONVERSATION)) > 20
    # cross-conversation search sees the topic threads too
    convs = {h.conversation_id for h in svc.search_all("lighthouse", limit=100).hits}
    assert {"demo", "trip-planning", "side-notes"} <= convs
    days_all = svc.days_all()
    assert any(len(d.conversations) >= 2 for d in days_all)


def test_seed_is_deterministic(tmp_path: Path):
    a = MessageStore(":memory:"); b = MessageStore(":memory:")
    build(a); build(b)
    dump = lambda s: list(s._conn.execute("SELECT conversation_id, seq, role, content_json, created_at, archived_at, status FROM messages ORDER BY id"))
    assert dump(a) == dump(b)
    assert a.count() > 0


def test_seed_night_sessions_are_0130_local_in_given_tz():
    from datetime import datetime
    from zoneinfo import ZoneInfo

    s = MessageStore(":memory:")
    build(s, tz="Asia/Tokyo")
    z = ZoneInfo("Asia/Tokyo")
    firsts = [r[0] for r in s._conn.execute("SELECT created_at FROM messages WHERE conversation_id='demo' ORDER BY seq")]
    local_times = {datetime.fromtimestamp(t, z).strftime("%H:%M") for t in firsts}
    assert "01:30" in local_times


def test_seed_file_refuses_overwrite_without_force(tmp_path: Path):
    p = tmp_path / "demo.db"
    seed_file(p)
    with pytest.raises(FileExistsError):
        seed_file(p)
    summary = seed_file(p, force=True)
    assert summary["conversations"][DEMO_CONVERSATION] > 300


def test_cli_seed_and_visible_text_loader(tmp_path: Path):
    from chat_history_jump.__main__ import _load_callable, main

    p = tmp_path / "demo.db"
    assert main(["seed", "--db", str(p)]) == 0
    assert main(["seed", "--db", str(p)]) == 1  # exists, no --force
    assert main(["seed", "--db", str(p), "--force"]) == 0
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    assert callable(_load_callable("examples.strip_markers:visible_text"))
    with pytest.raises(SystemExit):
        _load_callable("nonsense")
