"""CLI:

    python -m chat_history_jump seed  --db demo.db [--force] [--tz Asia/Tokyo]
    python -m chat_history_jump serve --db demo.db [--host 127.0.0.1] [--port 8890]
                                      [--tz Asia/Tokyo] [--day-start-hour 4]
                                      [--visible-text mypkg.mod:func]
                                      [--prefilter like|none]
                                      [--cors-origin http://localhost:5173 ...]   (CORS off unless given)
"""

from __future__ import annotations

import argparse
import importlib
import sys

from .app import create_app
from .seed_demo import seed_file
from .store import MessageStore


def _load_callable(spec: str):
    mod_name, _, attr = spec.partition(":")
    if not mod_name or not attr:
        raise SystemExit(f"--visible-text expects 'module:function', got {spec!r}")
    mod = importlib.import_module(mod_name)
    fn = getattr(mod, attr, None)
    if fn is None or not callable(fn):
        raise SystemExit(f"{spec!r} is not a callable")
    return fn


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="chat_history_jump")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_seed = sub.add_parser("seed", help="write the demo database")
    p_seed.add_argument("--db", required=True)
    p_seed.add_argument("--force", action="store_true")
    p_seed.add_argument("--tz", default="UTC", help="zone the demo's night-owl 01:30 sessions are written in (serve with the same --tz to see the day_start_hour effect)")

    p_serve = sub.add_parser("serve", help="run the read API")
    p_serve.add_argument("--db", required=True)
    p_serve.add_argument("--host", default="127.0.0.1")
    p_serve.add_argument("--port", type=int, default=8890)
    p_serve.add_argument("--tz", default="UTC", help="IANA zone for the calendar")
    p_serve.add_argument("--day-start-hour", type=int, default=0, help="hour (0-23) a 'day' starts")
    p_serve.add_argument("--visible-text", default=None,
                         help="module:function overriding default_visible_text (imported and executed as trusted code, "
                              "resolved on sys.path — run from the directory that contains it, e.g. server/)")
    p_serve.add_argument("--prefilter", choices=["like", "none"], default="like",
                         help="'like' = SQL LIKE pre-filter (default); 'none' = full scan, use when your hook rewrites text")
    p_serve.add_argument("--cors-origin", action="append", default=None,
                         help="repeatable; CORS is OFF unless given (the web client needs http://localhost:5173)")

    args = parser.parse_args(argv)

    if args.cmd == "seed":
        try:
            summary = seed_file(args.db, force=args.force, tz=args.tz)
        except FileExistsError as e:
            print(e, file=sys.stderr)
            return 1
        print(f"seeded {args.db}: {summary['conversations']}")
        return 0

    if args.cmd == "serve":
        import uvicorn

        store = MessageStore(args.db)
        vt = _load_callable(args.visible_text) if args.visible_text else None
        app = create_app(
            store,
            visible_text=vt,
            tz=args.tz,
            day_start_hour=args.day_start_hour,
            prefilter=args.prefilter,
            cors_origins=tuple(args.cors_origin) if args.cors_origin else (),
        )
        uvicorn.run(app, host=args.host, port=args.port, log_level="info")
        return 0

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
