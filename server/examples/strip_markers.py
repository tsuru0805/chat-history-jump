"""Example `visible_text` hook: hide bracketed markers like `[mood: calm]` or
`[secret: ...]` from search, snippets and the context stream.

    python -m chat_history_jump serve --db demo.db --visible-text examples.strip_markers:visible_text

With the demo database: searching "pineapple" finds the user's line about "the pineapple
thing" but NOT the assistant's `[secret: pineapple]` marker; searching "secret" or "mood"
finds nothing — the marker text simply does not exist on the only text path.
"""

from __future__ import annotations

import re

from chat_history_jump import Message, default_visible_text

_MARKER = re.compile(r"\[(?:mood|secret)\s*:[^\]]*\]\s*")


def visible_text(msg: Message) -> str:
    return _MARKER.sub("", default_visible_text(msg)).strip()
