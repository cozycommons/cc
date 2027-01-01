"""Live rooms on the cc-arcade-rooms Worker (projects/arcade-rooms), which outlives a deploy of this API.

Off unless both ARCADE_ROOMS_WORKER_URL and ARCADE_ROOMS_SECRET are set; rooms.py and coop.py then serve rooms
from this process as before. The Worker trusts only tickets signed here, and this API trusts only match results
signed there. The package's wire key stays here: the frame trades the movie's encrypted capability for a ticket.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import os
import re
import time
from collections import OrderedDict
from dataclasses import dataclass
from functools import lru_cache
from typing import Literal
from urllib.parse import urlencode, urlsplit
from uuid import uuid4

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.security import HTTPAuthorizationCredentials
from postgrest.exceptions import APIError
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from starlette.concurrency import run_in_threadpool

from commons_account.routes import bearer, current_user

from . import guest
from .controls import GAME_ID
from .ice import get_ice_servers
from .package_store import DIGEST
from .store import Store

router = APIRouter()
logger = logging.getLogger(__name__)

LOOPBACK = {"localhost", "127.0.0.1", "::1"}
MIN_SECRET = 32
# The frame asks for a new ticket every ten minutes, so an API that is away for twenty costs nobody their room.
TICKET_SECONDS = 30 * 60
MAX_SKEW_S = 300
MAX_RESULT_BYTES = 4096
MAX_MATCH_IDS = 4096
HELD_TIMEOUT_S = 2.0
SIGNATURE_HEADER = "X-Arcade-Rooms-Signature"
SIGNATURE = re.compile(r"t=(\d{1,12}),v1=([0-9a-f]{64})")
JOIN_CODE = re.compile(r"[A-Za-z0-9_-]{1,64}\.[A-Za-z0-9_-]{1,64}")
USER_ID = r"^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$"


def worker_url(value: str | None = None) -> str | None:
    """The Worker's origin, or None. Invalid configuration fails loudly."""
    value = (os.environ.get("ARCADE_ROOMS_WORKER_URL", "") if value is None else value).strip()
    if not value:
        return None
    parts = urlsplit(value)
    if (parts.scheme not in {"https", "http"} or (parts.scheme == "http" and parts.hostname not in LOOPBACK)
            or not parts.hostname or parts.username is not None or parts.password is not None
            or parts.path.strip("/") or parts.query or parts.fragment or re.search(r"[\s;,'\"]", value)):
        raise RuntimeError("ARCADE_ROOMS_WORKER_URL must be an HTTPS origin (HTTP only on loopback) with no path")
    return f"{parts.scheme}://{parts.netloc.lower()}"


def rooms_secret(value: str | None = None) -> str | None:
    """The secret shared with the Worker, or None. A short one fails loudly, since the Worker would refuse it."""
    value = (os.environ.get("ARCADE_ROOMS_SECRET", "") if value is None else value).strip()
    if not value:
        return None
    if len(value) < MIN_SECRET:
        raise RuntimeError(f"ARCADE_ROOMS_SECRET must have at least {MIN_SECRET} characters")
    return value


@dataclass(frozen=True)
class Worker:
    url: str
    secret: str

    @property
    def stream_url(self) -> str:
        return "ws" + self.url.removeprefix("http") + "/v1/rooms/stream"

    @property
    def socket_url(self) -> str:
        return "ws" + self.url.removeprefix("http") + "/v1/rooms/socket"

    @property
    def coop_url(self) -> str:
        return self.url + "/v1/coop/rooms"


@lru_cache(maxsize=1)
def warn_no_secret() -> None:
    """Once for each process, because worker() runs on every launch."""
    logger.warning("ARCADE_ROOMS_WORKER_URL is set but ARCADE_ROOMS_SECRET is not, so the rooms Worker is not used "
                   "and live rooms stay in this process")


def worker() -> Worker | None:
    url, secret = worker_url(), rooms_secret()
    if url and not secret:
        warn_no_secret()
    return Worker(url, secret) if url and secret else None


def live_worker(app) -> Worker | None:
    """The Worker for live rooms. ARCADE_ROOMS=off turns rooms off wherever they run."""
    return worker() if getattr(app.state, "arcade_rooms", None) else None


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def mint_ticket(secret: str, *, kind: Literal["room", "coop"], user_id: str, session_id: str, game: str,
                name: str | None = None, is_guest: bool = False, now: float | None = None) -> tuple[str, int]:
    """A short-lived ticket for the Worker, and when it expires."""
    expires_at = int(time.time() if now is None else now) + TICKET_SECONDS
    claims = {"v": 1, "kind": kind, "sub": user_id, "sid": session_id, "game": game, "name": (name or "")[:64],
              "guest": is_guest, "exp": expires_at}
    signed = "rt1." + _b64url(json.dumps(claims, separators=(",", ":"), ensure_ascii=False).encode())
    return f"{signed}.{_b64url(hmac.new(secret.encode(), signed.encode(), hashlib.sha256).digest())}", expires_at


def _mac(secret: str, at: str, method: str, target: str, body: bytes) -> str:
    # The method and target are signed too, so a signature for one call cannot be used for another.
    head = f"arcade-rooms\n{at}\n{method}\n{target}\n".encode()
    return hmac.new(secret.encode(), head + body, hashlib.sha256).hexdigest()


def sign_request(secret: str, method: str, target: str, body: bytes = b"", now: float | None = None) -> str:
    """The signature header for a request to `target`, its path and query."""
    at = str(int(time.time() if now is None else now))
    return f"t={at},v1={_mac(secret, at, method, target, body)}"


def verify_signature(secret: str, header: str | None, method: str, target: str, body: bytes = b"",
                     now: float | None = None) -> bool:
    match = SIGNATURE.fullmatch(header or "")
    if not match or abs((time.time() if now is None else now) - int(match[1])) > MAX_SKEW_S:
        return False
    return hmac.compare_digest(_mac(secret, match[1], method, target, body), match[2])


def launch_fields(live: Worker, payload: dict, user_id: str) -> dict:
    """What the frame needs to reach the Worker's byte stream for this launch."""
    ticket, _ = mint_ticket(live.secret, kind="room", user_id=user_id, session_id=payload["id"], game=payload["game"],
                            name=payload["player"].get("name"), is_guest=user_id.startswith(guest.PREFIX))
    return {"roomsStreamUrl": live.stream_url, "roomsTicket": ticket}


async def held_seat(live: Worker, user_id: str) -> str | None:
    """The join code of the seat the Worker holds for this player. Not knowing is the same as none."""
    target = "/v1/rooms/held?" + urlencode({"user_id": user_id})
    try:
        async with httpx.AsyncClient(timeout=HELD_TIMEOUT_S) as client:
            response = await client.get(live.url + target, headers={SIGNATURE_HEADER: sign_request(live.secret, "GET", target)})
        response.raise_for_status()
        room = response.json()["room"]
    except (httpx.HTTPError, ValueError, KeyError, TypeError) as error:
        logger.warning("The rooms Worker did not say whether a seat is held: %s", type(error).__name__)
        return None
    return room if isinstance(room, str) and JOIN_CODE.fullmatch(room) else None


class TicketRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    # The launch capability, plain or as the movie holds it. Its length is checked below, where an error cannot repeat it.
    session: str | None = None
    # The package version the launch is pinned to. Its key opens the capability after another version is activated.
    version: str | None = Field(default=None, pattern=DIGEST.pattern)
    # The game of a co-op ticket. A launch already names its own.
    game: str | None = Field(default=None, pattern=GAME_ID.pattern)


def coop_user(request: Request, credentials: HTTPAuthorizationCredentials | None = Depends(bearer)):
    return current_user(request, credentials) if credentials else None


def _display_name(state: Store, user_id: str) -> str | None:
    try:
        return state.display_name(user_id)
    except Exception:
        return None


@router.post("/rooms/ticket")
def rooms_ticket(payload: TicketRequest, request: Request, response: Response, user=Depends(coop_user)):
    """Trades a launch capability for a rooms ticket, or a Commons session for a co-op ticket."""
    from .rooms import launch_keys, launch_session, pinned_keys  # rooms imports this module
    response.headers["Cache-Control"] = "private, no-store"
    if payload.session is not None:
        live = live_worker(request.app)
        if live is None:
            return {"mode": "local"}
        state = Store(request.app.state.mcp_supabase)
        session = None
        if len(payload.session) <= 256:
            session = (launch_session(state, launch_keys(request), payload.session)
                       or launch_session(state, pinned_keys(request, payload.version), payload.session))
        if not session:
            raise HTTPException(401, "Launch session required")
        kind, user_id, session_id, game = "room", str(session["user_id"]), str(session["id"]), session["game"]
    else:
        live = worker()
        if live is None:
            return {"mode": "local"}
        if user is None:
            raise HTTPException(401, "Sign in to play co-op")
        if payload.game is None:
            raise HTTPException(422, "A co-op ticket needs a game")
        state = Store(request.app.state.mcp_supabase)
        kind, user_id, session_id, game = "coop", str(user.id), str(uuid4()), payload.game
    ticket, expires_at = mint_ticket(live.secret, kind=kind, user_id=user_id, session_id=session_id, game=game,
                                     name=_display_name(state, user_id), is_guest=user_id.startswith(guest.PREFIX))
    body: dict = {"mode": "worker", "worker_url": live.url, "stream_url": live.stream_url, "socket_url": live.socket_url,
                  "coop_url": live.coop_url, "ticket": ticket, "expires_at": expires_at}
    if kind == "coop":
        body["ice_servers"] = get_ice_servers()
    return body


class MatchResult(BaseModel):
    model_config = ConfigDict(extra="forbid")
    v: Literal[1]
    match_id: str = Field(pattern=USER_ID)
    first_user: str = Field(pattern=USER_ID)
    second_user: str = Field(pattern=USER_ID)
    outcome: Literal["win", "lose", "draw"]


class MatchLedger:
    """The matches this process has recorded, oldest forgotten first, so that most repeats cost no query. The database
    has the last word, because it also knows those from before a restart. Only the event loop touches it."""

    def __init__(self, limit: int = MAX_MATCH_IDS):
        self.limit = limit
        self.done: OrderedDict[str, None] = OrderedDict()
        self.busy: set[str] = set()

    def finish(self, match_id: str) -> None:
        self.done[match_id] = None
        while len(self.done) > self.limit:
            self.done.popitem(last=False)


def match_ledger(request: Request) -> MatchLedger:
    ledger = getattr(request.app.state, "arcade_match_ledger", None)
    if ledger is None:
        ledger = request.app.state.arcade_match_ledger = MatchLedger()
    return ledger


@router.post("/rooms/internal/match-result")
async def match_result(request: Request):
    """A decided two-player match from the Worker, which sends it again until this answers 200 or refuses it for good."""
    secret = rooms_secret()
    if secret is None:
        raise HTTPException(503, "Rooms Worker is not set up")
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAX_RESULT_BYTES:
            raise HTTPException(413, "Too large")
        body.extend(chunk)
    if not verify_signature(secret, request.headers.get(SIGNATURE_HEADER), "POST", request.url.path, bytes(body)):
        raise HTTPException(401, "Signature required")
    try:
        result = MatchResult.model_validate_json(bytes(body))
    except ValidationError:
        raise HTTPException(422, "Invalid match result") from None
    first, second = result.first_user.lower(), result.second_user.lower()
    if first == second:
        raise HTTPException(422, "Invalid match result")
    match_id = result.match_id.lower()
    ledger = match_ledger(request)
    if match_id in ledger.done:
        return {"ok": True, "duplicate": True}
    if match_id in ledger.busy:
        # The first copy may still fail, so the Worker must keep the result until that one is settled.
        raise HTTPException(503, "Still recording this match", headers={"Retry-After": "5"})
    ledger.busy.add(match_id)
    try:
        recorded = await run_in_threadpool(Store(request.app.state.mcp_supabase).record_room_match, match_id, first, second, result.outcome)
    except APIError as error:
        logger.error("Arcade room match was not recorded: %s", error.code)
        # The row itself is wrong, such as an account that is gone. The same bytes will never work.
        if str(error.code)[:2] in ("22", "23") or error.code == "P0001":
            raise HTTPException(422, "Match refused") from None
        raise HTTPException(503, "Match not recorded", headers={"Retry-After": "5"}) from None
    except httpx.HTTPError as error:
        logger.error("Arcade room match was not recorded: %s", type(error).__name__)
        raise HTTPException(503, "Match not recorded", headers={"Retry-After": "5"}) from None
    finally:
        ledger.busy.discard(match_id)
    ledger.finish(match_id)
    return {"ok": True, "duplicate": not recorded}
