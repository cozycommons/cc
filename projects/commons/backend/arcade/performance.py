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

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, Security
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator
from starlette.concurrency import run_in_threadpool

from commons_account.routes import current_user, current_user_live, require_live_user
from cli_auth.auth import CliIdentity
from commons_roles import user_role
from cozy_perf import ticket as perf_ticket
from cozy_perf.schema import BUILD_PATTERN, TRACE_PATTERN, decode_photo_code
from .matches import HEADERS, ID_PATTERN, share_player, share_store, ticket_player, token_user
from .web_profiles import verify_launch_ticket

logger = logging.getLogger(__name__)

APP = "arcade"
EVENT_NAME = "arcade.performance"
LOAD_EVENT_NAME = "arcade.load"
LOAD_SLO_P99_MS = 10_000
MAX_REPORT_BYTES = 16 * 1024
MAX_LOAD_REPORT_BYTES = 4 * 1024
KEEP = timedelta(days=30)
PURGE_EVERY_SECONDS = 3600
REPORTS_PER_MINUTE = 10
REPORTS_PER_DAY = 200
LOAD_REPORTS_PER_MINUTE = 30
LOAD_REPORTS_PER_DAY = 1000
MAX_PLAYERS_COUNTED = 10_000
NAME = r"^[A-Za-z][A-Za-z0-9_]{0,31}$"
VERSION = r"^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$"
HARDWARE = r"^[A-Za-z0-9 ()\[\],.:;/_+@#&-]{1,160}$"
DIGEST_PATTERN = r"^[0-9a-f]{64}$"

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


LOAD_GAME_PATTERN = r"^(?:_shelf|[a-z0-9][a-z0-9_-]{0,39})$"


class LoadReport(Strict):
    launch_id: UUID
    game: str = Field(pattern=LOAD_GAME_PATTERN)
    surface: Literal["kids", "arcade"] = "kids"
    entry_source: Literal["meadow", "train", "balloon", "retry", "shelf", "direct", "unknown"] = "unknown"
    group: Literal["kids", "handheld", "classic", "shooter", "other", "unknown"] = "unknown"
    outcome: Literal[
        "ready", "painted", "loaded", "stuck", "unsure",
        "session_error", "session_timeout", "shelf_error", "aborted", "reloaded", "killed",
    ]
    session_ms: Annotated[float, Field(ge=0, le=300_000, allow_inf_nan=False)] | None = None
    html_ms: Annotated[float, Field(ge=0, le=300_000, allow_inf_nan=False)] | None = None
    ready_ms: Annotated[float, Field(ge=0, le=300_000, allow_inf_nan=False)] | None = None
    first_frame_ms: Annotated[float, Field(ge=0, le=300_000, allow_inf_nan=False)] | None = None
    abandoned_ms: Annotated[float, Field(ge=0, le=300_000, allow_inf_nan=False)] | None = None
    retries: Annotated[int, Field(ge=0, le=20)] = 0
    reloads: Annotated[int, Field(ge=0, le=50)] = 0
    nav_type: Literal["navigate", "reload", "back_forward", "prerender", "restored", "unknown"] = "unknown"
    page_age_s: Annotated[int, Field(ge=0, le=2_592_000)] | None = None
    # Whether the API and the game's page answered plain requests while the screen was still waiting.
    probe: Literal["both", "api_only", "game_only", "neither"] | None = None
    api_probe_ms: Annotated[float, Field(ge=0, le=300_000, allow_inf_nan=False)] | None = None
    game_probe_ms: Annotated[float, Field(ge=0, le=300_000, allow_inf_nan=False)] | None = None
    game_status: Annotated[int, Field(ge=100, le=599)] | None = None
    cover: Literal["shown", "missing", "drawn"] | None = None
    cache: Literal["hit", "partial", "miss", "unknown"] = "unknown"
    transfer_bytes: Annotated[int, Field(ge=0, le=500_000_000)] | None = None
    request_count: Annotated[int, Field(ge=0, le=2000)] | None = None
    cached_count: Annotated[int, Field(ge=0, le=2000)] | None = None
    connection: Literal["4g", "3g", "2g", "slow-2g", "unknown"] = "unknown"
    browser: str | None = Field(default=None, pattern=HARDWARE)
    package: str | None = Field(default=None, pattern=DIGEST_PATTERN)
    request_id: str | None = Field(default=None, pattern=r"^[A-Za-z0-9._-]{4,64}$")
    trace: str | None = Field(default=None, pattern=TRACE_PATTERN)
    photo_code: str | None = None
    build: str | None = Field(default=None, pattern=BUILD_PATTERN)
    error: str | None = Field(default=None, max_length=200)

    @field_validator("photo_code")
    @classmethod
    def real_code(cls, value: str | None) -> str | None:
        if value is not None and decode_photo_code(value) is None:
            raise ValueError("Not a photo code")
        return value

    @field_validator("error")
    @classmethod
    def plain_error(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return "".join(c if c.isprintable() else " " for c in PRIVATE_TEXT.sub("…", value))[:160]


class Limits:
    """In this worker's memory, like the arcade's other limits."""

    def __init__(self, per_minute: int = REPORTS_PER_MINUTE, per_day: int = REPORTS_PER_DAY) -> None:
        self.lock = Lock()
        self.players: dict[str, deque[float]] = {}
        self.per_minute = per_minute
        self.per_day = per_day

    def admit(self, user_id: str, now: float) -> None:
        with self.lock:
            if user_id not in self.players and len(self.players) >= MAX_PLAYERS_COUNTED:
                self.players = {user: times for user, times in self.players.items() if now - times[-1] < 86400}
                if len(self.players) >= MAX_PLAYERS_COUNTED:
                    raise HTTPException(429, "Too many performance reports")
            times = self.players.setdefault(user_id, deque())
            while times and now - times[0] >= 86400:
                times.popleft()
            if len(times) >= self.per_day or sum(now - at < 60 for at in times) >= self.per_minute:
                raise HTTPException(429, "Too many performance reports")
            times.append(now)


limits = Limits()
load_limits = Limits(per_minute=LOAD_REPORTS_PER_MINUTE, per_day=LOAD_REPORTS_PER_DAY)
_purge_lock = Lock()
_purged_at: float | None = None


def purge(client: Any) -> None:
    before = (datetime.now(timezone.utc) - KEEP).isoformat()
    (client.table("analytics_events").delete(returning="minimal").eq("app", APP).in_("event_name", [EVENT_NAME, LOAD_EVENT_NAME])
     .lt("created_at", before).execute())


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
    }, on_conflict="event_id", returning="minimal").execute()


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


def store_load(client: Any, user_id: str, report: LoadReport) -> None:
    purge_sometimes(client)
    meta = report.model_dump(exclude_none=True, exclude={"launch_id"})
    client.table("analytics_events").upsert({
        "event_id": str(uuid5(UUID(user_id), f"load:{report.launch_id}")),
        "schema_version": 1, "app": APP, "event_type": "activity", "event_name": LOAD_EVENT_NAME,
        "label": report.game, "path": "/arcade/kids" if report.surface == "kids" else "/arcade",
        "user_id": user_id, "identity_status": "verified",
        "metadata": meta,
    }, on_conflict="event_id", returning="minimal").execute()


@router.post("/telemetry/load", status_code=204)
async def record_load_telemetry(request: Request, user=Depends(current_user)) -> Response:
    """Record per-launch load-time telemetry (stage latencies, cache hits, retries, failures)."""
    user_id = str(user.id)
    load_limits.admit(user_id, monotonic())
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAX_LOAD_REPORT_BYTES:
            raise HTTPException(413, "Load telemetry exceeds size limit")
        body.extend(chunk)
    try:
        report = LoadReport.model_validate_json(bytes(body))
    except ValidationError as error:
        problem = error.errors(include_url=False, include_context=False, include_input=False)[0]
        raise HTTPException(422, f"Invalid load telemetry: {problem['loc'][0] if problem['loc'] else 'body'}") from None
    try:
        await run_in_threadpool(store_load, request.app.state.analytics_supabase, user_id, report)
    except Exception as error:
        logger.warning("Load telemetry was not saved: %s", type(error).__name__)
        raise HTTPException(503, "Load telemetry is unavailable") from None
    return Response(status_code=204, headers=HEADERS)


@router.get("/telemetry/load")
async def get_load_telemetry(
    request: Request,
    game: str | None = None,
    surface: Literal["kids", "arcade"] | None = None,
    days: int = 7,
    trace: Annotated[str | None, Query(pattern=r"^[0-9a-f]{7,16}$")] = None,
    build: Annotated[str | None, Query(pattern=BUILD_PATTERN)] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 8,
    user=Security(current_user_live, scopes=["perf:read"]),
):
    """Admin-only p50/p95/p99 load-time SLO summary across Arcade/Kids launches."""
    if not isinstance(user, CliIdentity):
        require_live_user(user)
        if not getattr(user, "email_confirmed_at", None) or user_role(request.app.state.mcp_supabase, user.id) != "admin":
            raise HTTPException(403, "Only a Commons admin can view load telemetry")
    if game is not None and not re.fullmatch(LOAD_GAME_PATTERN, game):
        raise HTTPException(400, "Invalid game")
    clamped_days = max(1, min(KEEP.days, days))
    from . import performance_summary
    rows = await run_in_threadpool(
        performance_summary.load_reports,
        request.app.state.analytics_supabase,
        game=game, surface=surface, user_id=None, days=clamped_days, trace=trace, build=build,
    )
    # The filters are said back, so a caller can tell a real answer from an older server that ignored them.
    return {**performance_summary.summarize_loads(rows, shown=limit), "filters": {"game": game, "trace": trace, "build": build}}


@router.post("/perf-ticket")
def issue_perf_ticket(user=Depends(current_user)) -> dict:
    """A 24-hour pass for sending perf events. It holds a hash of the user id and nothing else about them."""
    try:
        return perf_ticket.mint_ticket(str(user.id))
    except perf_ticket.TicketsUnavailable:
        raise HTTPException(503, "Perf tickets are not configured") from None


@router.put("/s/{code}/performance/{report_id}", status_code=204)
async def save_from_share(code: str, report_id: UUID, request: Request) -> Response:
    user_id, game, package = await run_in_threadpool(share_sender, request, code)
    return await save(request, user_id, game, report_id, package)
