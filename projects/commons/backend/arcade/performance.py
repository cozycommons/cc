"""Performance reports from game pages: why frames were slow, for the admin query page.

Reports are what a player's own browser measured. They sit in analytics_events under the app `arcade`, which the
public /track/events route refuses, so only a page holding a profile token for its game can write one.
"""
from __future__ import annotations

import logging
import re
from collections import deque
from datetime import datetime, timedelta, timezone
from threading import Lock
from time import monotonic
from typing import Annotated, Any, Literal
from uuid import UUID, uuid5

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator
from starlette.concurrency import run_in_threadpool

from .matches import HEADERS, ID_PATTERN, share_player, share_store, ticket_player, token_user
from .web_profiles import verify_launch_ticket

logger = logging.getLogger(__name__)

APP = "arcade"
EVENT_NAME = "arcade.performance"
MAX_REPORT_BYTES = 16 * 1024
KEEP = timedelta(days=30)
PURGE_EVERY_SECONDS = 3600
REPORTS_PER_MINUTE = 10
REPORTS_PER_DAY = 200
MAX_PLAYERS_COUNTED = 10_000
NAME = r"^[A-Za-z][A-Za-z0-9_]{0,31}$"
VERSION = r"^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$"
HARDWARE = r"^[A-Za-z0-9 ()\[\],.:;/_+@#&-]{1,160}$"

Name = Annotated[str, Field(pattern=NAME)]
Number = Annotated[float, Field(ge=-1e12, le=1e12, allow_inf_nan=False)]
Count = Annotated[int, Field(ge=0, le=10**9)]
# A link holds the launch ticket, and a long run of letters and digits may be a room code or a token.
PRIVATE_TEXT = re.compile(r"\S*(?:://|\?|=|@|[A-Za-z0-9_-]{24,})\S*")


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Cause(Strict):
    cause: Name
    frames: Count
    lostMs: Number
    startLostMs: Number = 0


class Moment(Strict):
    atSeconds: Number
    ms: Number
    medianMs: Number | None = None
    cause: Name
    slowFrame: Annotated[int, Field(ge=0, le=100)]
    frames: list[list[Number | None]] = Field(max_length=8)


class Script(Strict):
    name: Annotated[str, Field(pattern=r"^[A-Za-z0-9_.$ ():-]{1,100}$")]
    ms: Count
    count: Count


class Report(Strict):
    game: str
    map: str | None = Field(default=None, pattern=ID_PATTERN)
    mode: str | None = Field(default=None, pattern=ID_PATTERN)
    ended: Literal["match", "closed"]
    versions: dict[Name, Annotated[str, Field(pattern=VERSION)]] = Field(default_factory=dict, max_length=4)
    summary: dict[Name, Number | None] = Field(max_length=24)
    causes: list[Cause] = Field(default_factory=list, max_length=32)
    columns: list[Name] = Field(default_factory=list, max_length=96)
    moments: list[Moment] = Field(default_factory=list, max_length=6)
    scripts: list[Script] = Field(default_factory=list, max_length=5)
    load: dict[Name, Number | None] = Field(default_factory=dict, max_length=16)
    settings: dict[Name, bool | Number | Annotated[str, Field(pattern=VERSION)]] = Field(default_factory=dict, max_length=24)
    screen: dict[Literal["width", "height", "refreshHz"], Number | None] = Field(default_factory=dict)
    browser: str | None = Field(default=None, pattern=HARDWARE)
    gpu: str | None = Field(default=None, pattern=HARDWARE)
    errors: list[Annotated[str, Field(max_length=400)]] = Field(default_factory=list, max_length=5)

    @field_validator("errors")
    @classmethod
    def plain_errors(cls, value: list[str]) -> list[str]:
        return ["".join(c if c.isprintable() else " " for c in PRIVATE_TEXT.sub("…", text))[:160] for text in value]

    @model_validator(mode="after")
    def rows_match_columns(self) -> Report:
        if any(len(row) != len(self.columns) for moment in self.moments for row in moment.frames):
            raise ValueError("A frame has another number of columns")
        return self


class Limits:
    """In this worker's memory, like the arcade's other limits."""

    def __init__(self) -> None:
        self.lock = Lock()
        self.players: dict[str, deque[float]] = {}

    def admit(self, user_id: str, now: float) -> None:
        with self.lock:
            if user_id not in self.players and len(self.players) >= MAX_PLAYERS_COUNTED:
                self.players = {user: times for user, times in self.players.items() if now - times[-1] < 86400}
                if len(self.players) >= MAX_PLAYERS_COUNTED:
                    raise HTTPException(429, "Too many performance reports")
            times = self.players.setdefault(user_id, deque())
            while times and now - times[0] >= 86400:
                times.popleft()
            if len(times) >= REPORTS_PER_DAY or sum(now - at < 60 for at in times) >= REPORTS_PER_MINUTE:
                raise HTTPException(429, "Too many performance reports")
            times.append(now)


limits = Limits()
_purge_lock = Lock()
_purged_at: float | None = None


def purge(client: Any) -> None:
    before = (datetime.now(timezone.utc) - KEEP).isoformat()
    client.table("analytics_events").delete().eq("app", APP).eq("event_name", EVENT_NAME).lt("created_at", before).execute()


def purge_sometimes(client: Any) -> None:
    global _purged_at
    now = monotonic()
    with _purge_lock:
        if _purged_at is not None and now - _purged_at < PURGE_EVERY_SECONDS:
            return
        _purged_at = now
    try:
        purge(client)
    except Exception as error:
        logger.warning("Old performance reports were not deleted: %s", type(error).__name__)


def store(client: Any, user_id: str, report_id: UUID, report: Report, package: str | None) -> None:
    purge_sometimes(client)
    client.table("analytics_events").upsert({
        # A match's later report replaces its earlier one, and no player can name another's.
        "event_id": str(uuid5(UUID(user_id), str(report_id))),
        "schema_version": 1, "app": APP, "event_type": "activity", "event_name": EVENT_NAME, "label": report.game,
        "path": "/arcade", "user_id": user_id, "identity_status": "verified",
        "metadata": {**report.model_dump(exclude_none=True), "package": package},
    }, on_conflict="event_id").execute()


async def read_report(request: Request, game: str) -> Report:
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAX_REPORT_BYTES:
            raise HTTPException(413, "Performance report exceeds size limit")
        body.extend(chunk)
    try:
        report = Report.model_validate_json(bytes(body))
    except ValidationError as error:
        problem = error.errors(include_url=False, include_context=False, include_input=False)[0]
        raise HTTPException(422, f"Invalid performance report: {problem['loc'][0] if problem['loc'] else 'body'}") from None
    if report.game != game:
        raise HTTPException(422, "Invalid performance report: game")
    return report


async def save(request: Request, user_id: str, game: str, report_id: UUID, package: str | None) -> Response:
    limits.admit(user_id, monotonic())
    report = await read_report(request, game)
    try:
        await run_in_threadpool(store, request.app.state.analytics_supabase, user_id, report_id, report, package)
    except Exception as error:
        logger.warning("Performance report was not saved: %s", type(error).__name__)
        raise HTTPException(503, "Performance reports are unavailable") from None
    return Response(status_code=204, headers=HEADERS)


def share_sender(request: Request, code: str) -> tuple[str, str, str | None]:
    user_id, game = share_player(request, code)
    return user_id, game, (share_store(request).resolve(code) or {}).get("digest")


router = APIRouter()


@router.put("/performance/{report_id}", status_code=204)
async def save_from_black_ops(report_id: UUID, request: Request) -> Response:
    """Its page has a profile token for its own game and no launch ticket, so the report names no package."""
    return await save(request, token_user(request, "bo1"), "bo1", report_id, None)


@router.put("/w/{ticket}/performance/{report_id}", status_code=204)
async def save_from_launch(ticket: str, report_id: UUID, request: Request) -> Response:
    user_id, game = ticket_player(request, ticket)
    return await save(request, user_id, game, report_id, verify_launch_ticket(ticket)["digest"])


@router.put("/s/{code}/performance/{report_id}", status_code=204)
async def save_from_share(code: str, report_id: UUID, request: Request) -> Response:
    user_id, game, package = await run_in_threadpool(share_sender, request, code)
    return await save(request, user_id, game, report_id, package)
