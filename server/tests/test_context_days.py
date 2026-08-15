from __future__ import annotations

import pytest

from chat_history_jump import HistoryService, MessageStore
from chat_history_jump.service import NotFound

from conftest import put


# ------------------------------------------------------------------ context: anchor resolution
def test_context_default_anchor_is_latest(store: MessageStore, service: HistoryService):
    for seq in (1, 2, 5):
        put(store, seq, f"m{seq}")
    ctx = service.context("c1", anchor_seq=None, before=10, after=10)
    assert ctx.anchor_seq == 5 and ctx.requested_anchor_seq is None
    assert [m.seq for m in ctx.messages] == [1, 2, 5]
    assert ctx.has_more_before is False and ctx.has_more_after is False


def test_context_anchor_snaps_to_nearest_tie_goes_older(store: MessageStore, service: HistoryService):
    for seq in (10, 20):
        put(store, seq, f"m{seq}")
    assert service.context("c1", anchor_seq=15, before=0, after=0).anchor_seq == 10  # tie -> older
    assert service.context("c1", anchor_seq=16, before=0, after=0).anchor_seq == 20
    assert service.context("c1", anchor_seq=14, before=0, after=0).anchor_seq == 10
    assert service.context("c1", anchor_seq=999, before=0, after=0).anchor_seq == 20
    assert service.context("c1", anchor_seq=-5, before=0, after=0).anchor_seq == 10


def test_context_anchor_on_superseded_row_snaps_to_completed(store: MessageStore, service: HistoryService):
    put(store, 1, "a")
    put(store, 2, "draft", status="superseded")
    put(store, 3, "b")
    ctx = service.context("c1", anchor_seq=2, before=5, after=5)
    assert ctx.anchor_seq == 1  # equidistant -> older
    assert [m.seq for m in ctx.messages] == [1, 3]  # superseded row never appears


def test_context_empty_conversation_404(service: HistoryService):
    with pytest.raises(NotFound):
        service.context("empty", anchor_seq=None)
    with pytest.raises(NotFound):
        service.context("empty", anchor_seq=3)


# ------------------------------------------------------------------ context: window & flags
def test_context_window_flags_and_order(store: MessageStore, service: HistoryService):
    for seq in range(1, 21):
        put(store, seq, f"m{seq}")
    ctx = service.context("c1", anchor_seq=10, before=3, after=2)
    assert [m.seq for m in ctx.messages] == [7, 8, 9, 10, 11, 12]
    assert ctx.has_more_before is True and ctx.has_more_after is True
    edge = service.context("c1", anchor_seq=1, before=3, after=2)
    assert [m.seq for m in edge.messages] == [1, 2, 3]
    assert edge.has_more_before is False and edge.has_more_after is True
    tail = service.context("c1", anchor_seq=20, before=2, after=5)
    assert [m.seq for m in tail.messages] == [18, 19, 20]
    assert tail.has_more_after is False


def test_context_zero_sides_and_clamp(store: MessageStore, service: HistoryService):
    for seq in range(1, 500):
        put(store, seq, f"m{seq}")
    only = service.context("c1", anchor_seq=250, before=0, after=0)
    assert [m.seq for m in only.messages] == [250]
    assert only.has_more_before is True and only.has_more_after is True
    big = service.context("c1", anchor_seq=250, before=10_000, after=10_000)
    assert len(big.messages) == 200 + 1 + 200


def test_context_tolerates_seq_holes(store: MessageStore, service: HistoryService):
    for seq in (1, 2, 3, 7, 8, 30, 31):
        put(store, seq, f"m{seq}")
    ctx = service.context("c1", anchor_seq=7, before=2, after=2)
    assert [m.seq for m in ctx.messages] == [2, 3, 7, 8, 30]


def test_context_is_continuous_across_archive_boundary(store: MessageStore, service: HistoryService):
    for seq in range(1, 11):
        put(store, seq, f"m{seq}", archived=(seq <= 6))
    ctx = service.context("c1", anchor_seq=6, before=3, after=3)
    assert [m.seq for m in ctx.messages] == [3, 4, 5, 6, 7, 8, 9]
    assert [m.archived for m in ctx.messages] == [True, True, True, True, False, False, False]


def test_context_message_shape_uses_visible_text(store: MessageStore, service: HistoryService):
    store.insert("c1", 1, "assistant", [{"type": "tool_use", "input": {}}, {"type": "text", "text": "hello"}, {"type": "text", "text": "world"}], 5.0)
    ctx = service.context("c1", anchor_seq=1, before=0, after=0)
    m = ctx.messages[0]
    assert m.text == "hello\nworld" and m.role == "assistant" and m.created_at == 5.0
    assert set(ctx.to_dict()["messages"][0]) == {"id", "seq", "role", "created_at", "archived", "text"}


# ------------------------------------------------------------------ days
def _ts(y, mo, d, h, mi=0, tz="UTC"):
    from datetime import datetime
    from zoneinfo import ZoneInfo

    return datetime(y, mo, d, h, mi, tzinfo=ZoneInfo(tz)).timestamp()


def test_days_plain_calendar(store: MessageStore, service: HistoryService):
    put(store, 1, "a", created_at=_ts(2026, 3, 1, 23, 59))
    put(store, 2, "b", created_at=_ts(2026, 3, 2, 0, 0))
    put(store, 3, "c", created_at=_ts(2026, 3, 2, 12, 0))
    days = service.days("c1")
    assert [(d.day, d.count, d.first_seq) for d in days] == [("2026-03-01", 1, 1), ("2026-03-02", 2, 2)]


def test_days_with_day_start_hour_boundary(store: MessageStore):
    svc = HistoryService(store, tz="Asia/Tokyo", day_start_hour=4)
    put(store, 1, "late night", created_at=_ts(2026, 3, 2, 3, 59, tz="Asia/Tokyo"))
    put(store, 2, "morning", created_at=_ts(2026, 3, 2, 4, 0, tz="Asia/Tokyo"))
    days = svc.days("c1")
    assert [(d.day, d.first_seq) for d in days] == [("2026-03-01", 1), ("2026-03-02", 2)]


def test_days_first_seq_by_seq_not_by_time(store: MessageStore, service: HistoryService):
    # clock went backwards: seq 2 has an EARLIER timestamp than seq 1, same day
    put(store, 1, "first written", created_at=_ts(2026, 3, 5, 10, 0))
    put(store, 2, "second written, clock rewound", created_at=_ts(2026, 3, 5, 9, 0))
    days = service.days("c1")
    assert days[0].first_seq == 1 and days[0].count == 2


def test_days_excludes_superseded_and_other_conversations(store: MessageStore, service: HistoryService):
    put(store, 1, "a", created_at=_ts(2026, 3, 5, 10, 0))
    put(store, 2, "draft", created_at=_ts(2026, 3, 6, 10, 0), status="superseded")
    put(store, 1, "other", created_at=_ts(2026, 3, 7, 10, 0), cid="c2")
    assert [d.day for d in service.days("c1")] == ["2026-03-05"]
    assert service.days("nope") == []


def test_days_tz_changes_the_date(store: MessageStore):
    ts = _ts(2026, 3, 1, 23, 30)  # 23:30 UTC = 08:30 next day in Tokyo
    put(store, 1, "a", created_at=ts)
    assert HistoryService(store, tz="UTC").days("c1")[0].day == "2026-03-01"
    assert HistoryService(store, tz="Asia/Tokyo").days("c1")[0].day == "2026-03-02"


def test_days_day_start_hour_across_dst(store: MessageStore):
    # New York springs forward 2026-03-08 02:00 -> 03:00. With a 04:00 day start,
    # 04:00 local on Mar 8 must be the FIRST minute of Mar 8, and 03:59 the last of Mar 7.
    svc = HistoryService(store, tz="America/New_York", day_start_hour=4)
    put(store, 1, "before boundary", created_at=_ts(2026, 3, 8, 3, 59, tz="America/New_York"))
    put(store, 2, "at boundary", created_at=_ts(2026, 3, 8, 4, 0, tz="America/New_York"))
    put(store, 3, "fall back night", created_at=_ts(2026, 11, 1, 3, 59, tz="America/New_York"))
    put(store, 4, "fall back morning", created_at=_ts(2026, 11, 1, 4, 0, tz="America/New_York"))
    days = {d.day: d.first_seq for d in svc.days("c1")}
    assert days == {"2026-03-07": 1, "2026-03-08": 2, "2026-10-31": 3, "2026-11-01": 4}


def test_days_all_groups_conversations(store: MessageStore, service: HistoryService):
    put(store, 1, "a1", cid="a", created_at=_ts(2026, 3, 5, 10, 0))
    put(store, 3, "a3", cid="a", created_at=_ts(2026, 3, 5, 11, 0))
    put(store, 1, "b1", cid="b", created_at=_ts(2026, 3, 5, 9, 0))
    put(store, 1, "c1", cid="c", created_at=_ts(2026, 3, 6, 9, 0))
    out = service.days_all()
    assert [(d.day, d.count, [(c.conversation_id, c.count, c.first_seq) for c in d.conversations]) for d in out] == [
        ("2026-03-05", 3, [("a", 2, 1), ("b", 1, 1)]),
        ("2026-03-06", 1, [("c", 1, 1)]),
    ]


def test_context_anchor_out_of_range_is_validation_error(store: MessageStore, service: HistoryService):
    from chat_history_jump import ValidationError

    put(store, 1, "a")
    with pytest.raises(ValidationError):
        service.context("c1", anchor_seq=10**30)


def test_bad_day_start_hour_rejected(store: MessageStore):
    with pytest.raises(ValueError):
        HistoryService(store, day_start_hour=24)
