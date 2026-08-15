"""chat-history-jump server — search / days / context read endpoints over a SQLite message log.

The three endpoints together give a chat client the "QQ-style chat history" experience:
search hits that jump to the original message with surrounding context, a calendar of
days that jumps to the first message of that day, and a continuous stream that pages in
both directions across the archive boundary. Search and calendar exist both per
conversation and across all conversations (for apps with one thread per topic).
"""

from .store import Message, MessageStore, default_visible_text
from .service import (
    ContextResult,
    DayConversation,
    DayInfo,
    GlobalDayInfo,
    GlobalSearchResult,
    HistoryService,
    NotFound,
    SearchHit,
    SearchResult,
    ValidationError,
)
from .app import create_app

__all__ = [
    "Message",
    "MessageStore",
    "default_visible_text",
    "ContextResult",
    "DayConversation",
    "DayInfo",
    "GlobalDayInfo",
    "GlobalSearchResult",
    "HistoryService",
    "NotFound",
    "SearchHit",
    "SearchResult",
    "ValidationError",
    "create_app",
]

__version__ = "0.1.0"
