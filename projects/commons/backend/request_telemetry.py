from __future__ import annotations

import json
import logging
import re
from collections.abc import Mapping
from time import perf_counter

from starlette.datastructures import Headers
from starlette.types import ASGIApp, Message, Receive, Scope, Send


_OPERATION_ID = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")


def dice_live_request_tags(path: str, headers: Mapping[str, str]) -> dict[str, str]:
    if "/dice/live/games/" not in path or not path.endswith("/commands"):
        return {}
    attempt = headers.get("x-dice-live-attempt", "")
    operation_id = headers.get("x-dice-live-operation", "")
    tags: dict[str, str] = {}
    if attempt in {"original", "hedge", "retry"}:
        tags["dice_live_attempt"] = attempt
    if _OPERATION_ID.fullmatch(operation_id):
        tags["dice_live_operation_id"] = operation_id
    return tags


class DiceLiveCommandLog:
    """Log how long each tagged Dice live command took to answer."""

    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        tags = dice_live_request_tags(scope["path"], Headers(scope=scope)) if scope["type"] == "http" else {}
        if not tags:
            await self.app(scope, receive, send)
            return
        started = perf_counter()
        answered = False

        def log(status: int) -> None:
            logging.getLogger("uvicorn.error").info(json.dumps({
                "event": "dice_live_command", "status_code": status,
                "duration_ms": round((perf_counter() - started) * 1000, 2), **tags,
            }))

        async def logged_send(message: Message) -> None:
            nonlocal answered
            if message["type"] == "http.response.start" and not answered:
                answered = True
                log(message["status"])
            await send(message)

        try:
            await self.app(scope, receive, logged_send)
        finally:
            if not answered:
                log(500)
