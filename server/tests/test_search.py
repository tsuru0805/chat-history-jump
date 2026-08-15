from __future__ import annotations

import pytest

from chat_history_jump import HistoryService, MessageStore, ValidationError, default_visible_text
from chat_history_jump.service import json_encoded_fragment, like_escape, like_pattern_for

from conftest import put


# ------------------------------------------------------------------ encoding helpers
@pytest.mark.parametrize(
    "q, frag",
    [
        ('say "hi"', 'say \\"hi\\"'),
        ("C:\\Users", "C:\\\\Users"),
        ("a\nb", "a\\nb"),
        ("tab\there", "tab\\there"),
        ("plain", "plain"),
        ("日本語", "日本語"),  # ensure_ascii=False keeps it readable
    ],
)
def test_json_encoded_fragment(q, frag):
    assert json_encoded_fragment(q) == frag


def test_like_escape_after_json_encoding():
    # backslash from JSON is escaped again for LIKE; % and _ escaped once
    assert like_escape(json_encoded_fragment("C:\\x")) == "C:\\\\\\\\x"
    assert like_pattern_for("100%") == "%100\\%%"
    assert like_pattern_for("snake_case") == "%snake\\_case%"


# ------------------------------------------------------------------ special characters
@pytest.mark.parametrize(
    "text, q",
    [
        ('she said "lighthouse" twice', '"lighthouse"'),
        ("path C:\\Users\\demo\\notes", "C:\\Users"),
        ("it was 100% my fault", "100%"),
        ("snake_case wins", "snake_case"),
        ("line one\nlighthouse on line two", "one\nlighthouse"),
        ("🎉🎉 party at the lighthouse 🌊", "lighthouse 🌊"),
        ("emoji 🎉 in the middle", "🎉"),
    ],
)
def test_search_special_characters_hit(store: MessageStore, service: HistoryService, text, q):
    put(store, 1, text)
    put(store, 2, "unrelated filler", blocks=True)
    res = service.search("c1", q)
    assert [h.seq for h in res.hits] == [1]
    h = res.hits[0]
    assert h.snippet_match.lower() == q.lower()
    assert h.snippet_before + h.snippet_match + h.snippet_after in text


def test_underscore_and_percent_are_literal(store: MessageStore, service: HistoryService):
    put(store, 1, "snakeXcase")  # would match LIKE 'snake_case' if _ were a wildcard
    put(store, 2, "100 percent")  # would match LIKE '100%' if % were a wildcard
    assert service.search("c1", "snake_case").hits == []
    assert service.search("c1", "100%").hits == []


def test_ascii_case_insensitive_only(store: MessageStore, service: HistoryService):
    put(store, 1, "The Lighthouse")
    put(store, 2, "STRASSE")
    assert [h.seq for h in service.search("c1", "lighthouse").hits] == [1]
    # non-ASCII case folding is deliberately NOT applied (same rule as SQLite LIKE)
    assert service.search("c1", "ß").hits == []


# ------------------------------------------------------------------ snippet contract
def test_snippet_three_parts_around_emoji(store: MessageStore, service: HistoryService):
    text = "🎉" * 40 + "MATCH" + "🌊" * 40
    put(store, 1, text)
    h = service.search("c1", "match").hits[0]
    assert h.snippet_match == "MATCH"
    assert h.snippet_before == "🎉" * 30
    assert h.snippet_after == "🌊" * 30
    # no offsets in the payload — clients must not compute any
    assert not hasattr(h, "match_start")


def test_snippet_at_string_edges(store: MessageStore, service: HistoryService):
    put(store, 1, "lighthouse")
    h = service.search("c1", "lighthouse").hits[0]
    assert (h.snippet_before, h.snippet_match, h.snippet_after) == ("", "lighthouse", "")


# ------------------------------------------------------------------ hidden content
def test_match_only_in_json_key_or_hidden_block_is_not_a_hit(store: MessageStore, service: HistoryService):
    # "text" appears in every block as a JSON key; a tool block carries the keyword in raw JSON
    store.insert("c1", 1, "assistant", [{"type": "tool_use", "name": "search_web", "input": {"q": "lighthouse"}}], 1.0)
    store.insert("c1", 2, "assistant", [{"type": "text", "text": "nothing here"}], 2.0)
    assert service.search("c1", "lighthouse").hits == []
    assert service.search("c1", "text").hits == []


def test_visible_text_hook_hides_markers(store: MessageStore):
    import re

    def strip(msg):
        return re.sub(r"\[secret:[^\]]*\]\s*", "", default_visible_text(msg))

    put(store, 1, "[secret: pineapple] plain part", blocks=True)
    put(store, 2, "the pineapple thing", blocks=True)
    default = HistoryService(store)
    hooked = HistoryService(store, visible_text=strip)
    assert [h.seq for h in default.search("c1", "pineapple").hits] == [2, 1]
    assert [h.seq for h in hooked.search("c1", "pineapple").hits] == [2]
    assert hooked.search("c1", "secret").hits == []
    # the context stream uses the same path
    ctx = hooked.context("c1", anchor_seq=1, before=0, after=0)
    assert ctx.messages[0].text == "plain part"


def test_superseded_rows_never_searchable(store: MessageStore, service: HistoryService):
    put(store, 1, "a unicorn walks in", status="superseded")
    put(store, 2, "a horse walks in")
    assert service.search("c1", "unicorn").hits == []
    assert [h.seq for h in service.search("c1", "walks").hits] == [2]


# ------------------------------------------------------------------ paging
def test_false_positive_batch_does_not_end_page_early(store: MessageStore, service: HistoryService):
    # 300 rows whose RAW JSON matches (tool payloads) but visible text does not, newer than
    # the 3 true hits: a naive implementation returns an empty first page with has_more=False.
    for seq in range(1, 4):
        put(store, seq, f"true hit {seq} lighthouse", created_at=float(seq))
    for seq in range(4, 304):
        store.insert("c1", seq, "assistant", [{"type": "tool_use", "input": {"q": "lighthouse"}}], float(seq))
    res = service.search("c1", "lighthouse", limit=2)
    assert [h.seq for h in res.hits] == [3, 2]
    assert res.has_more is True
    assert res.next_before_seq == 2
    page2 = service.search("c1", "lighthouse", limit=2, before_seq=res.next_before_seq)
    assert [h.seq for h in page2.hits] == [1]
    assert page2.has_more is False
    assert page2.next_before_seq is None


def test_paging_no_duplicates_no_gaps(store: MessageStore, service: HistoryService):
    hits_expected = []
    for seq in range(1, 101):
        if seq % 3 == 0:
            put(store, seq, f"lighthouse number {seq}")
            hits_expected.append(seq)
        else:
            put(store, seq, f"filler {seq}")
    seen = []
    cursor = None
    while True:
        res = service.search("c1", "lighthouse", limit=7, before_seq=cursor)
        seen.extend(h.seq for h in res.hits)
        if not res.has_more:
            break
        cursor = res.next_before_seq
    assert seen == sorted(hits_expected, reverse=True)


def test_has_more_false_exactly_at_limit(store: MessageStore, service: HistoryService):
    for seq in range(1, 6):
        put(store, seq, "lighthouse")
    res = service.search("c1", "lighthouse", limit=5)
    assert len(res.hits) == 5 and res.has_more is False and res.next_before_seq is None


def test_limit_clamped(store: MessageStore, service: HistoryService):
    for seq in range(1, 150):
        put(store, seq, "lighthouse")
    assert len(service.search("c1", "lighthouse", limit=1000).hits) == 100
    assert len(service.search("c1", "lighthouse", limit=0).hits) == 1


# ------------------------------------------------------------------ validation
@pytest.mark.parametrize("q", ["", "   ", "\n\t", "x" * 101])
def test_query_validation(service: HistoryService, q):
    with pytest.raises(ValidationError):
        service.search("c1", q)


def test_search_scoped_to_conversation(store: MessageStore, service: HistoryService):
    put(store, 1, "lighthouse", cid="c1")
    put(store, 1, "lighthouse", cid="c2")
    assert [h.seq for h in service.search("c1", "lighthouse").hits] == [1]
    assert len(service.search("c2", "lighthouse").hits) == 1
    assert service.search("nope", "lighthouse").hits == []


def test_query_spanning_two_blocks_documented_limit_and_full_scan_mode(store: MessageStore):
    # visible text joins blocks with "\n"; the LIKE pre-filter cannot see across the block
    # boundary. Default mode: documented miss. prefilter="none": complete.
    store.insert("c1", 1, "assistant", [{"type": "text", "text": "foo"}, {"type": "text", "text": "bar"}], 1.0)
    assert HistoryService(store).search("c1", "foo\nbar").hits == []
    assert [h.seq for h in HistoryService(store, prefilter="none").search("c1", "foo\nbar").hits] == [1]


def test_prefilter_none_pages_identically(store: MessageStore):
    for seq in range(1, 61):
        put(store, seq, "lighthouse" if seq % 2 else "filler")
    a = HistoryService(store); b = HistoryService(store, prefilter="none")
    def all_hits(svc):
        out, cur = [], None
        while True:
            r = svc.search("c1", "lighthouse", limit=7, before_seq=cur)
            out += [h.seq for h in r.hits]
            if not r.has_more:
                return out
            cur = r.next_before_seq
    assert all_hits(a) == all_hits(b) == list(range(59, 0, -2))


def test_search_all_orders_by_time_then_id_and_pages(store: MessageStore, service: HistoryService):
    put(store, 1, "lighthouse a1", cid="a", created_at=100.0)
    put(store, 2, "lighthouse a2", cid="a", created_at=300.0)
    put(store, 1, "lighthouse b1", cid="b", created_at=200.0)
    put(store, 2, "lighthouse b2", cid="b", created_at=300.0)  # same time as a2 -> id decides
    seen, cur = [], None
    while True:
        r = service.search_all("lighthouse", limit=1, cursor=cur)
        seen += [(h.conversation_id, h.seq) for h in r.hits]
        if not r.has_more:
            break
        cur = r.next_cursor
    assert seen == [("b", 2), ("a", 2), ("b", 1), ("a", 1)]


def test_search_all_false_positive_batches_and_hidden_content(store: MessageStore, service: HistoryService):
    put(store, 1, "true lighthouse", cid="a", created_at=1.0)
    for i in range(2, 200):
        store.insert("b", i, "assistant", [{"type": "tool_use", "input": {"q": "lighthouse"}}], float(i))
    r = service.search_all("lighthouse", limit=5)
    assert [(h.conversation_id, h.seq) for h in r.hits] == [("a", 1)] and r.has_more is False


def test_hit_carries_archived_flag_and_role(store: MessageStore, service: HistoryService):
    put(store, 1, "old lighthouse", archived=True, role="assistant")
    put(store, 2, "new lighthouse")
    hits = {h.seq: h for h in service.search("c1", "lighthouse").hits}
    assert hits[1].archived is True and hits[1].role == "assistant"
    assert hits[2].archived is False


# ------------------------------------------------------- global cursor hardening
@pytest.mark.parametrize(
    "bad",
    ["garbage", "nan:1", "inf:1", "-inf:1", "1.0:0", "1.0:-1", "1.0:", ":5", "1.0:abc",
     "1.0:" + str(2**63), "1e400:1", "", None],
)
def test_global_cursor_rejects_junk(store: MessageStore, service: HistoryService, bad):
    from chat_history_jump.service import parse_global_cursor

    if bad in ("", None):
        assert parse_global_cursor(bad) is None
        return
    with pytest.raises(ValidationError):
        parse_global_cursor(bad)


@pytest.mark.parametrize("cursor", ["1.0:1", "-0.0:3", "0.0:2", "1786757400.5:99"])
def test_global_cursor_accepts_valid(cursor):
    from chat_history_jump.service import parse_global_cursor

    assert parse_global_cursor(cursor) is not None


def test_global_cursor_roundtrips_exactly(store: MessageStore, service: HistoryService):
    from chat_history_jump.service import format_global_cursor, parse_global_cursor

    ts = 1786757400.123456789
    assert parse_global_cursor(format_global_cursor(ts, 7)) == (ts, 7)


def test_search_all_many_rows_same_timestamp_page_cleanly(store: MessageStore, service: HistoryService):
    for i in range(1, 41):
        put(store, i, f"lighthouse {i}", cid="a", created_at=500.0)  # ALL identical timestamps
    seen, cur = [], None
    while True:
        r = service.search_all("lighthouse", limit=6, cursor=cur)
        seen += [h.id for h in r.hits]
        if not r.has_more:
            break
        cur = r.next_cursor
    assert seen == sorted(seen, reverse=True)
    assert len(seen) == len(set(seen)) == 40


def test_global_search_uses_index(store: MessageStore, service: HistoryService):
    put(store, 1, "lighthouse", created_at=1.0)
    plan = "\n".join(
        r["detail"] for r in store._conn.execute(
            "EXPLAIN QUERY PLAN SELECT * FROM messages WHERE status='completed'"
            " AND (created_at, id) < (?, ?) ORDER BY created_at DESC, id DESC LIMIT ?",
            (1.0, 1, 5),
        )
    )
    assert "idx_messages_global" in plan and "TEMP B-TREE" not in plan.upper(), plan
    # and the un-cursored first page too
    plan0 = "\n".join(
        r["detail"] for r in store._conn.execute(
            "EXPLAIN QUERY PLAN SELECT * FROM messages WHERE status='completed'"
            " ORDER BY created_at DESC, id DESC LIMIT 5"
        )
    )
    assert "idx_messages_global" in plan0 and "TEMP B-TREE" not in plan0.upper(), plan0


def test_days_reads_stream_not_materialised(store: MessageStore, service: HistoryService):
    import collections.abc

    put(store, 1, "a")
    assert isinstance(store.seq_created_pairs("c1"), collections.abc.Iterator)
    assert isinstance(store.all_seq_created(), collections.abc.Iterator)
    assert len(service.days("c1")) == 1 and len(service.days_all()) == 1
