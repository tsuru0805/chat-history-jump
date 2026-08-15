"""FastAPI layer. Deliberately thin: parse → service → JSON.

No auth: put it behind whatever already guards your chat backend. CORS is OFF unless you
pass origins — this API serves private chat history, and a wildcard on a localhost
server would let any web page you visit read it. The reference web client needs
`cors_origins=["http://localhost:5173"]` (CLI: `--cors-origin http://localhost:5173`).
"""

from __future__ import annotations

from typing import Optional, Sequence

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware

from .service import HistoryService, NotFound, ValidationError
from .store import MessageStore, VisibleTextFn


def create_app(
    store: MessageStore,
    visible_text: Optional[VisibleTextFn] = None,
    tz: str = "UTC",
    day_start_hour: int = 0,
    prefilter: str = "like",
    cors_origins: Sequence[str] = (),
) -> FastAPI:
    service = HistoryService(
        store, visible_text=visible_text, tz=tz, day_start_hour=day_start_hour, prefilter=prefilter
    )
    app = FastAPI(title="chat-history-jump", version="0.1.0")
    app.state.service = service
    if cors_origins:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=list(cors_origins),
            allow_methods=["GET"],
            allow_headers=["*"],
        )

    def _400(e: Exception) -> HTTPException:
        return HTTPException(status_code=400, detail=str(e))

    @app.get("/health")
    def health():
        return {"ok": True, "tz": tz, "day_start_hour": day_start_hour, "prefilter": prefilter}

    @app.get("/conversations")
    def conversations():
        return {"conversations": store.list_conversations()}

    # ------------------------------------------------------------ one conversation
    @app.get("/conversations/{cid}/search")
    def search(
        cid: str,
        q: str = Query(""),
        limit: int = Query(20),
        before_seq: Optional[int] = Query(None),
    ):
        try:
            return service.search(cid, q, limit=limit, before_seq=before_seq).to_dict()
        except ValidationError as e:
            raise _400(e)

    @app.get("/conversations/{cid}/days")
    def days(cid: str):
        return {"days": [d.__dict__ for d in service.days(cid)]}

    @app.get("/conversations/{cid}/context")
    def context(
        cid: str,
        anchor_seq: Optional[int] = Query(None),
        before: int = Query(30),
        after: int = Query(30),
    ):
        try:
            return service.context(cid, anchor_seq=anchor_seq, before=before, after=after).to_dict()
        except ValidationError as e:
            raise _400(e)
        except NotFound as e:
            raise HTTPException(status_code=404, detail=str(e))

    # ------------------------------------------------------ across conversations
    @app.get("/search")
    def search_all(
        q: str = Query(""),
        limit: int = Query(20),
        cursor: Optional[str] = Query(None),
    ):
        try:
            return service.search_all(q, limit=limit, cursor=cursor).to_dict()
        except ValidationError as e:
            raise _400(e)

    @app.get("/days")
    def days_all():
        return {"days": [d.to_dict() for d in service.days_all()]}

    return app
