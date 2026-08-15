"""Build a deterministic demo database so every reference client shows the same thing.

    python -m chat_history_jump seed --db demo.db

The demo log is a month of chat between `user` and `assistant`. It deliberately contains
every shape that broke us once (see docs/pitfalls.md), so you can point a client at it and
verify the whole path:

  * an emoji-heavy line   -> highlight offsets (we don't ship offsets; the client must
                             render the 3-part snippet as-is)
  * quotes / backslashes / % / _ / newlines in text -> JSON-encoded LIKE + ESCAPE
  * a hidden marker `[mood: ...]` and `[secret: pineapple]` -> visible_text hook demo
  * a `superseded` row containing "unicorn" -> must never be searchable
  * an archive boundary at "3 days ago" (archived_at set) -> context must be continuous
  * seq gaps (deleted rows) -> paging by seq must tolerate holes
  * messages at 01:30 local -> day_start_hour demo (`seed --tz X`, then `serve --tz X --day-start-hour 4`)
  * three small topic threads (`trip-planning`, `recipes`, `side-notes`) -> cross-conversation
    search / calendar for apps that keep one conversation per topic

Deterministic: fixed base instant (DEMO_NOW) + seeded RNG → identical bytes on every run.
"""

from __future__ import annotations

import random
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from .store import MessageStore

DEMO_CONVERSATION = "demo"

USER_LINES = [
    "morning. slept badly, the upstairs neighbours again",
    "can you remind me what we decided about the lighthouse trip?",
    "ok so I looked at the trains, the 08:12 gets there before noon",
    "I keep forgetting the name of that bakery near the station",
    "long day. tell me something small and good",
    "what was the book you mentioned last week, the one about tides?",
    "found the receipt, it was 100% my fault, I misread the date",
    "the file is at C:\\Users\\demo\\notes\\trip.md if you need it",
    "she said \"lighthouse\" twice and then changed the subject",
    "line one is boring\nlighthouse on line two though",
    "🎉🎉 party planning: let's meet at the lighthouse 🌊 at six",
    "snake_case or camelCase for the new project?",
    "rain all afternoon. good for the plants I suppose",
    "can we go over the packing list one more time",
    "I think the ferry timetable changed, can you check",
    "not today. maybe tomorrow",
    "remember the pineapple thing? still can't believe it",
    "ok ok you were right about the umbrella",
    "the cat sat on the keyboard and typed ,,,,,,,,,,,",
    "night. talk tomorrow",
]

ASSISTANT_LINES = [
    "Sorry about the neighbours. Do you want me to move the morning call?",
    "We decided: lighthouse on Saturday, ferry back Sunday, no early trains.",
    "The 08:12 arrives 11:47 — that leaves twenty minutes for coffee.",
    "The bakery is called Two Ovens. You liked the rye.",
    "Small and good: the plants you repotted last week have new leaves.",
    "The book was *The Tide Tables* — you stopped at chapter four.",
    "It happens. The date on those receipts is printed sideways, honestly.",
    "Got it, I'll read trip.md and pull the dates from there.",
    "Twice is a pattern. Want me to keep an eye on lighthouse mentions?",
    "Line two noted. The lighthouse keeps coming back.",
    "Six at the lighthouse. I'll set a reminder for five.",
    "snake_case for Python, camelCase if it's the JS side.",
    "The plants agree with you.",
    "Packing list: jacket, charger, the tide book, sunscreen you will forget.",
    "The ferry now leaves 16:20 instead of 16:40 on Sundays.",
    "Tomorrow is fine.",
    "[mood: amused] The pineapple thing. I have not forgotten either.",
    "I was. Take the umbrella tomorrow too.",
    "The cat has opinions about the codebase.",
    "Goodnight. I'll be here.",
]

MARKER_LINES = [
    "[mood: calm] The lighthouse light turns every twelve seconds, if you were wondering.",
    "[secret: pineapple] Something only the log knows about.",
]


DEMO_NOW = datetime(2026, 8, 15, 12, 0, tzinfo=timezone.utc)  # fixed: the demo is byte-identical on every run

TOPIC_THREADS = {
    # ChatGPT-style apps: one conversation per topic. Same shapes, different ids, spread
    # over the month so cross-conversation search / calendar have something to show.
    "trip-planning": [
        "ok so for the lighthouse trip, ferry or train?",
        "Ferry out, train back — the evening ferry is the pretty one.",
        "and the bakery, is it open sundays",
        "Two Ovens is open Sunday until two.",
    ],
    "recipes": [
        "that lemon thing you made up, what was in it",
        "Lemon, honey, a pinch of salt, and a lot of patience.",
        "100% making it tonight",
        "Send a photo when it's done.",
    ],
    "side-notes": [
        "note to self: buy stamps",
        "Stamps are on the list.",
        "and call the dentist",
        "Dentist added for Thursday.",
        "lighthouse postcard for grandma",
        "Postcard noted — the one with the lighthouse at sunset.",
    ],
}


def build(
    store: MessageStore,
    seed: int = 7,
    days: int = 31,
    now: datetime | None = None,
    tz: str = "UTC",
) -> dict:
    """Populate `store`. Deterministic: same seed + same `now` → identical rows.

    `tz` is the zone the demo's night-owl sessions are written in (01:30 *local*), so
    serving with the same `--tz` and `--day-start-hour 4` shows them on the previous day.
    """
    rng = random.Random(seed)
    zone = ZoneInfo(tz)
    now = now or DEMO_NOW
    start = now - timedelta(days=days)
    archive_cutoff = (now - timedelta(days=3)).timestamp()

    rows: list[tuple] = []
    seq = 0
    t = start
    li = 0
    while t < now:
        # a "session" of 4-16 turns
        turns = rng.randint(2, 8)
        for _ in range(turns):
            u = USER_LINES[li % len(USER_LINES)]
            a = ASSISTANT_LINES[li % len(ASSISTANT_LINES)]
            li += 1
            for role, text in (("user", u), ("assistant", a)):
                seq += 1
                if seq % 37 == 0:
                    seq += 1  # leave a hole in the sequence on purpose
                created = t.timestamp()
                archived = created if created < archive_cutoff else None
                content = text if role == "user" else [{"type": "text", "text": text}]
                rows.append((DEMO_CONVERSATION, seq, role, content, created, archived, "completed"))
                t += timedelta(minutes=rng.randint(1, 9))
        # occasionally a marker line from the assistant
        if rng.random() < 0.15:
            seq += 1
            created = t.timestamp()
            archived = created if created < archive_cutoff else None
            text = MARKER_LINES[seq % len(MARKER_LINES)]
            rows.append((DEMO_CONVERSATION, seq, "assistant", [{"type": "text", "text": text}], created, archived, "completed"))
            t += timedelta(minutes=3)
        # jump to next session: sometimes same evening, sometimes next day, sometimes 01:30
        gap = rng.choice([timedelta(hours=3), timedelta(hours=9), timedelta(hours=14), timedelta(hours=26)])
        t = t + gap
        if rng.random() < 0.2:
            # a night-owl session at 01:30 LOCAL time (day_start_hour demo)
            local = (t.astimezone(zone) + timedelta(days=1)).replace(hour=1, minute=30, second=0, microsecond=0)
            t = local.astimezone(timezone.utc)  # always later than t: the timeline stays monotonic

    # one superseded draft — must never show up anywhere
    seq += 1
    rows.append((DEMO_CONVERSATION, seq, "assistant", [{"type": "text", "text": "draft: a unicorn walks in"}], now.timestamp() - 600, None, "superseded"))
    # and a completed replacement for it
    seq += 1
    rows.append((DEMO_CONVERSATION, seq, "assistant", [{"type": "text", "text": "final: a horse walks in"}], now.timestamp() - 590, None, "completed"))

    # topic threads (one conversation per topic), each on its own day, so the
    # cross-conversation search / calendar have several conversations to show
    for k, (cid, lines) in enumerate(TOPIC_THREADS.items()):
        t2 = now - timedelta(days=5 + 4 * k, hours=2)
        for i, text in enumerate(lines):
            role = "user" if i % 2 == 0 else "assistant"
            content = text if role == "user" else [{"type": "text", "text": text}]
            created = (t2 + timedelta(minutes=i * 5)).timestamp()
            archived = created if created < archive_cutoff else None
            rows.append((cid, i + 1, role, content, created, archived, "completed"))

    store.insert_many(rows)
    counts = {cid: store.count(cid) for cid in [DEMO_CONVERSATION, *TOPIC_THREADS]}
    return {"conversations": counts, "archive_cutoff": archive_cutoff, "days": days, "now": now.isoformat()}


def seed_file(path: str | Path, force: bool = False, tz: str = "UTC") -> dict:
    p = Path(path)
    if p.exists():
        if not force:
            raise FileExistsError(f"{p} exists; pass --force to overwrite")
        p.unlink()
        for suffix in ("-wal", "-shm"):
            side = Path(str(p) + suffix)
            if side.exists():
                side.unlink()
    store = MessageStore(p)
    try:
        return build(store, tz=tz)
    finally:
        store.close()
