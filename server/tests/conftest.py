from __future__ import annotations

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from chat_history_jump import HistoryService, MessageStore  # noqa: E402


@pytest.fixture
def store() -> MessageStore:
    s = MessageStore(":memory:")
    yield s
    s.close()


@pytest.fixture
def service(store: MessageStore) -> HistoryService:
    return HistoryService(store)


def put(store: MessageStore, seq: int, text, role: str = "user", created_at: float = 1_700_000_000.0,
        archived: bool = False, status: str = "completed", cid: str = "c1", blocks: bool = False) -> int:
    content = [{"type": "text", "text": text}] if blocks else text
    return store.insert(cid, seq, role, content, created_at, created_at if archived else None, status)
