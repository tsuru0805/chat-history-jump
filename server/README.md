# chat-history-jump — server

Reference backend for [chat-history-jump](https://github.com/tsuru0805/chat-history-jump):
search → jump-to-message, calendar → jump-to-day, and a continuous history stream over a
SQLite chat log, per conversation and across conversations.

```bash
pip install -e ".[dev]"
python -m chat_history_jump seed  --db demo.db --tz Asia/Tokyo
python -m chat_history_jump serve --db demo.db --tz Asia/Tokyo --day-start-hour 4 \
    --cors-origin http://localhost:5173
python -m pytest -q
```

Full documentation (contract, client algorithm, pitfalls) lives in the repository root
`README.md` / `docs/`.
