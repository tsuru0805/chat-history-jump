from __future__ import annotations

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from chat_history_jump import MessageStore, create_app
from chat_history_jump.seed_demo import DEMO_CONVERSATION, SECOND_CONVERSATION, build, seed_file

from conftest import put


@pytest.fixture
def client(store: MessageStore):
    return TestClient(create_app(store, tz="UTC", day_start_hour=0))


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
        "seq", "id", "role", "created_at", "archived", "snippet_before", "snippet_match", "snippet_after",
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


def test_cors_header_present(store: MessageStore, client: TestClient):
    r = client.get("/health", headers={"Origin": "http://localhost:5173"})
    assert r.headers.get("access-control-allow-origin") == "*"


# ------------------------------------------------------------------ seed
def test_seed_build_contains_every_pitfall_shape(store: MessageStore):
    summary = build(store)
    from chat_history_jump import HistoryService

    svc = HistoryService(store)
    assert summary["conversations"][DEMO_CONVERSATION] > 300
    assert summary["conversations"][SECOND_CONVERSATION] == 6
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
