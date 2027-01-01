"""Match results saved by game pages, and the player profile built from them.

A result is what the player's own browser reported unless `reported_by` is `server`. The account always
comes from the session or token, never from the body.
"""
from __future__ import annotations

import gzip
import json
import math
import re
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator
from starlette.concurrency import run_in_threadpool

from commons_account.routes import bearer, current_user
from . import bo1_rooms, halo_rooms, mw3_rooms, openbf_rooms
from .player_profiles import (
    PlayerInactive,
    ProfileCardUpdate,
    build_player_passport,
    invalidate_players_cache,
    list_arcade_players,
    resolve_player_handle,
    update_profile_card,
)
from .save_vault import SaveVault
from .shares import SHARE_CODE_RE, shared_web_shares
from .store import MatchLimit, MatchRefused, Store
from .web_profiles import WebProfileStore, shared_web_profiles, verify_launch_ticket, verify_profile_token

MAX_BODY_BYTES = 8 * 1024
MAX_EXTRAS = 16
MAX_EXTRA_TEXT = 64
MAX_EXTRA_NUMBER = 10**12
MAX_EXTRAS_BYTES = 4096
MAX_AGE = timedelta(days=30)
MAX_DURATION = timedelta(days=1)
DAILY_LIMIT = 300
RECENT_SHOWN = 20
BEST_EXTRAS = ("round", "streak", "headshots", "assists", "revives", "points", "captures")
EXTRA_KEY_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
ID_PATTERN = r"^[a-z0-9][a-z0-9_-]{0,39}$"
HEADERS = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
PAGE_FILES = {
    name: Path(__file__).with_name("game_web") / name
    for name in (
        "cozy-match.mjs",
        "cozy-after-match.mjs",
        "cozy-cs-sens.mjs",
        "cozy-quality.mjs",
        "cozy-pointer-lock.mjs",
        "cozy-perf.mjs",
        "cozy-frame-drops.mjs",
        "cozy-perf-report.mjs",
        "cozy-perf-auto.mjs",
        "cozy-load.js",
        "cozy-toy.mjs",
        "cozy-relay.mjs",
        "cozy-sha256.mjs",
        "cozy-range-stream.mjs",
        "cozy-session.mjs",
    )
}

HALO_MISSIONS = {
    "a10": "The Pillar of Autumn", "a30": "Halo", "a50": "The Truth and Reconciliation",
    "b30": "The Silent Cartographer", "b40": "Assault on the Control Room", "c10": "343 Guilty Spark",
    "c20": "The Library", "c40": "Two Betrayals", "d20": "Keyes", "d40": "The Maw",
}
# Battlefront's story has two space battles that no room can play.
OPENBF_MISSIONS = {"bf2_spa2": "Space Coruscant", "bf2_spa4": "Space Mustafar"}


@dataclass(frozen=True)
class Title:
    """One card on the profile. Black Ops is two games to a player, so modes can split a game id."""
    id: str
    game: str
    name: str
    maps: dict[str, str]
    modes: dict[str, str]
    only_modes: frozenset[str] | None = None
    # The game keeps its own rank in its save. The page reads it there, so none is derived here.
    own_rank: bool = False


ZOMBIES = frozenset({"zclassic", "zdoa"})
BO1_MAPS = {key: entry.label for key, entry in bo1_rooms.MAPS.items()}
TITLES = (
    Title("bo1-zm", "bo1", "Black Ops Zombies", BO1_MAPS, bo1_rooms.GAMETYPES, only_modes=ZOMBIES),
    Title("bo1", "bo1", "Black Ops Multiplayer", BO1_MAPS, bo1_rooms.GAMETYPES, own_rank=True),
    Title("mw2", "mw2", "Modern Warfare 3", mw3_rooms.MAPS, mw3_rooms.MODES, own_rank=True),
    Title("halo-ce", "halo-ce", "Halo: Combat Evolved", {**halo_rooms.ALLOWED_MAPS, **HALO_MISSIONS},
          {**halo_rooms.ALLOWED_GAMETYPES, "campaign": "Campaign"}),
    Title("openbf", "openbf", "Star Wars: Battlefront",
          {**{key: entry.label for key, entry in openbf_rooms.MAPS.items()}, **OPENBF_MISSIONS},
          {**openbf_rooms.MODES, "galactic": "Galactic Conquest", "campaign": "Campaign", "xl": "XL"}),
)
GAMES = frozenset(title.game for title in TITLES)
ROOM_HUBS = {"bo1": bo1_rooms.bo1_hub, "mw2": mw3_rooms.mw3_hub, "halo-ce": halo_rooms.halo_hub,
             "openbf": openbf_rooms.openbf_hub}


def title_for(game: str, mode: str) -> Title:
    return next(title for title in TITLES if title.game == game and (title.only_modes is None or mode in title.only_modes))


class MatchResult(BaseModel):
    model_config = ConfigDict(extra="forbid")
    game: str
    mode: str = Field(pattern=ID_PATTERN)
    map: str = Field(pattern=ID_PATTERN)
    started_at: AwareDatetime
    ended_at: AwareDatetime | None = None
    result: Literal["won", "lost", "draw"] | None = None
    score: int | None = Field(default=None, ge=-10**9, le=10**9)
    kills: int | None = Field(default=None, ge=0, le=10**6)
    deaths: int | None = Field(default=None, ge=0, le=10**6)
    room: str | None = Field(default=None, pattern=r"^[a-z0-9][a-z0-9-]{3,31}$")
    extras: dict[str, bool | int | float | str | None] = Field(default_factory=dict, max_length=MAX_EXTRAS)

    @field_validator("game")
    @classmethod
    def known_game(cls, value: str) -> str:
        if value not in GAMES:
            raise ValueError("Unknown arcade game")
        return value

    @field_validator("extras")
    @classmethod
    def small_extras(cls, value: dict[str, Any]) -> dict[str, Any]:
        for key, item in value.items():
            if not EXTRA_KEY_RE.fullmatch(key):
                raise ValueError("Extras need short lower-case names")
            if isinstance(item, str) and (len(item) > MAX_EXTRA_TEXT or not item.isprintable()):
                raise ValueError(f"Extra text is limited to {MAX_EXTRA_TEXT} printable characters")
            if isinstance(item, (int, float)) and (abs(item) > MAX_EXTRA_NUMBER or not math.isfinite(item)):
                raise ValueError("Extra number is out of range")
        kept = {key: round(item, 4) if isinstance(item, float) else item for key, item in value.items() if item is not None}
        if len(json.dumps(kept, ensure_ascii=False).encode()) > MAX_EXTRAS_BYTES:
            raise ValueError("Extras are too large")
        return kept

    @model_validator(mode="after")
    def known_mode(self) -> MatchResult:
        if not any(title.game == self.game and self.mode in title.modes for title in TITLES):
            raise ValueError("Unknown mode for this game")
        return self


def match_times(match: MatchResult, now: datetime) -> tuple[datetime, datetime]:
    """Start and end by the server's clock. A page whose clock runs fast keeps its duration."""
    try:
        started, ended = match.started_at.astimezone(timezone.utc), (match.ended_at or now).astimezone(timezone.utc)
    except OverflowError:
        raise HTTPException(422, "The match has an impossible date") from None
    if abs(ended - started) > MAX_DURATION:
        raise HTTPException(422, "The match is longer than a day")
    if ended > now:
        started, ended = started - (ended - now), now
    if ended < now - MAX_AGE:
        raise HTTPException(422, "The match is too old to save")
    # A clock that was corrected during the match can put the start after the end.
    return min(started, ended), ended


def room_players(request: Request, match: MatchResult, user_id: str) -> int | None:
    """How many people the room server has in this player's room, if it agrees on the room, map and mode."""
    if match.room is None:
        return None
    rooms = ROOM_HUBS[match.game](request).list_rooms(viewer_user_id=user_id)
    room = next((room for room in rooms if room["code"] == match.room), None)
    if room is None or not any(member["user_id"] == user_id for member in room["members"]):
        return None
    settings = room["settings"]
    if (settings["map"], settings.get("gametype") or settings["mode"]) != (match.map, match.mode):
        return None
    # Halo counts the people sharing one screen.
    return room.get("total_human_players", len(room["members"]))


XP_PER_MATCH, XP_PER_WIN, XP_PER_KILL = 50, 150, 10
MAX_LEVEL = 50


def level_floor(level: int) -> int:
    return 250 * (level - 1) * level


def level_of(xp: int) -> int:
    return min(MAX_LEVEL, (1 + math.isqrt(1 + 4 * (max(0, xp) // 250))) // 2)


def rank_of(xp: int) -> dict[str, Any]:
    level = level_of(xp)
    if level == MAX_LEVEL:
        return {"xp": xp, "level": level, "fraction": 1, "left": 0}
    floor, ceiling = level_floor(level), level_floor(level + 1)
    return {"xp": xp, "level": level, "fraction": round((xp - floor) / (ceiling - floor), 4), "left": ceiling - xp}


def match_xp(matches: int, won: int, kills: int | None) -> int:
    return XP_PER_MATCH * matches + XP_PER_WIN * won + XP_PER_KILL * (kills or 0)


def best(*values: Any) -> Any:
    return max((value for value in values if value is not None), default=None)


def total(*values: int | None) -> int | None:
    known = [value for value in values if value is not None]
    return sum(known) if known else None


def summarize(title: Title, rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Fold the database's per-mode totals into one title."""
    mine = [row for row in rows if row["game"] == title.game and title_for(row["game"], row["mode"]) is title]
    def add(name: str) -> int | None:
        return total(*(row[name] for row in mine))
    bests: dict[str, Any] = {}
    for row in mine:
        for key, value in row["bests"].items():
            bests[key] = best(bests.get(key), value)
    matches, won, kills = add("matches") or 0, add("won") or 0, add("kills")
    return {
        "id": title.id, "game": title.game, "name": title.name, "matches": matches, "won": won, "lost": add("lost") or 0,
        "drawn": add("drawn") or 0, "kills": kills, "deaths": add("deaths"), "seconds": add("seconds") or 0,
        "best_score": best(*(row["best_score"] for row in mine)), "best_kills": best(*(row["best_kills"] for row in mine)),
        "bests": bests, "last_played_at": best(*(row["last_played_at"] for row in mine)),
        "rank": None if title.own_rank or not matches else rank_of(match_xp(matches, won, kills)),
    }


def pretty(value: str) -> str:
    return re.sub(r"^(mp|zombie|zm)_", "", value).replace("_", " ").replace("-", " ").title()


def labelled(row: dict[str, Any]) -> dict[str, Any]:
    title = title_for(row["game"], row["mode"])
    return {**row, "title": title.id, "name": title.name, "map_label": title.maps.get(row["map"]) or pretty(row["map"]),
            "mode_label": title.modes.get(row["mode"]) or pretty(row["mode"])}


def save_result(state: Store, user_id: str, match_id: UUID, match: MatchResult, *, players: int | None = None,
                reported_by: Literal["player", "server"] = "player") -> dict[str, Any]:
    """Save one player's match. Server code that knows the result itself passes `reported_by="server"`."""
    started, ended = match_times(match, datetime.now(timezone.utc))
    try:
        saved = state.save_match(user_id, str(match_id), {
            **match.model_dump(exclude={"started_at", "ended_at"}), "started_at": started.isoformat(),
            "ended_at": ended.isoformat(), "room_players": players, "reported_by": reported_by,
        }, DAILY_LIMIT)
    except MatchLimit:
        raise HTTPException(429, "Too many matches saved today") from None
    except MatchRefused:
        raise HTTPException(422, "Invalid match result") from None
    except ValueError:
        raise HTTPException(409, "That match id belongs to another game") from None
    title = title_for(saved["game"], saved["mode"])
    rank = summarize(title, state.match_totals(user_id))["rank"]
    if rank is not None:
        gained = match_xp(1, saved["result"] == "won", saved["kills"])
        rank = {**rank, "gained": gained, "level_before": level_of(rank["xp"] - gained)}
    invalidate_players_cache(state)
    return {"match": labelled(saved), "rank": rank}


async def read_match(request: Request) -> MatchResult:
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAX_BODY_BYTES:
            raise HTTPException(413, "Match result exceeds size limit")
        body.extend(chunk)
    try:
        return MatchResult.model_validate_json(bytes(body))
    except ValidationError as error:
        problem = error.errors(include_url=False, include_context=False, include_input=False)[0]
        where = str(problem["loc"][0]) if problem["loc"] else "mode" if problem["type"] == "value_error" else "body"
        raise HTTPException(422, f"Invalid match result: {where}") from None


def match_store(request: Request) -> Store:
    return Store(request.app.state.mcp_supabase)


def share_store(request: Request):
    existing = getattr(request.app.state, "arcade_web_shares", None)
    return existing if existing is not None else shared_web_shares(getattr(request.app.state, "mcp_supabase", None))


def web_profile_store(request: Request) -> WebProfileStore:
    existing = getattr(request.app.state, "arcade_web_profiles", None)
    return existing if existing is not None else shared_web_profiles(getattr(request.app.state, "mcp_supabase", None))


def save_vault_store(request: Request) -> SaveVault | None:
    existing = getattr(request.app.state, "arcade_save_vault", None)
    if existing is not None:
        return existing
    client = getattr(request.app.state, "mcp_supabase", None)
    return SaveVault(client) if client is not None else None


def token_user(request: Request, game: str) -> str:
    claims = verify_profile_token(request.headers.get("x-profile-token", ""), expected_game=game)
    if claims is None:
        raise HTTPException(401, "Missing or expired profile token")
    return claims["user_id"]


async def account_user(request: Request, game: str) -> str:
    """A Commons page sends its session. The Black Ops page holds only a profile token for its own game."""
    if request.headers.get("x-profile-token"):
        return token_user(request, game)
    user = await run_in_threadpool(current_user, request, await bearer(request))
    return str(user.id)


def ticket_player(request: Request, ticket: str) -> tuple[str, str]:
    claims = verify_launch_ticket(ticket)
    if claims is None:
        raise HTTPException(404)
    user_id = token_user(request, claims["game"])
    if user_id != claims["user_id"]:
        raise HTTPException(401, "The launch and the profile token belong to different accounts")
    return user_id, claims["game"]


def share_player(request: Request, code: str) -> tuple[str, str]:
    share = share_store(request).resolve(code) if SHARE_CODE_RE.fullmatch(code) else None
    if share is None:
        raise HTTPException(404)
    return token_user(request, share["game"]), share["game"]


async def save(request: Request, state: Store, user_id: str, match_id: UUID, match: MatchResult) -> JSONResponse:
    players = room_players(request, match, user_id)
    saved = await run_in_threadpool(save_result, state, user_id, match_id, match, players=players)
    return JSONResponse(saved, headers=HEADERS)


async def read_own_game(request: Request, game: str) -> MatchResult:
    match = await read_match(request)
    if match.game != game:
        raise HTTPException(422, "Invalid match result: game")
    return match


def history(state: Store, user_id: str, game: str) -> JSONResponse:
    if game not in GAMES:
        raise HTTPException(404, "Unknown arcade game")
    return JSONResponse({
        "recent": [labelled(row) for row in state.matches(user_id, game, RECENT_SHOWN)],
        "best_by_map": [labelled(row) for row in state.match_bests(user_id, game)],
    }, headers=HEADERS)


_PAGE_FILE_CACHE: dict[str, dict[str, bytes]] = {}


def page_file(name: str, accept_encoding: str = "") -> Response:
    from compression import negotiate_memory, precompress_memory
    cached = _PAGE_FILE_CACHE.get(name)
    if cached is None:
        cached = precompress_memory(PAGE_FILES[name].read_bytes())
        _PAGE_FILE_CACHE[name] = cached
    encoding, body = negotiate_memory(accept_encoding, cached)
    headers = {**HEADERS, "Cross-Origin-Resource-Policy": "same-origin", "Vary": "Accept-Encoding"}
    if encoding:
        headers["Content-Encoding"] = encoding
    return Response(body, media_type="text/javascript; charset=utf-8", headers=headers)


router = APIRouter()


@router.put("/matches/{match_id}")
async def save_match(match_id: UUID, request: Request, state: Store = Depends(match_store)):
    match = await read_match(request)
    return await save(request, state, await account_user(request, match.game), match_id, match)


@router.get("/matches")
async def get_matches(game: str, request: Request, state: Store = Depends(match_store)):
    return await run_in_threadpool(history, state, await account_user(request, game), game)


@router.get("/player")
def get_player(request: Request, user=Depends(current_user), state: Store = Depends(match_store)):
    user_id = str(user.id)
    passport = build_player_passport(
        state,
        web_profile_store(request),
        save_vault_store(request),
        user_id,
        viewer_user_id=user_id,
    )
    return JSONResponse(passport, headers=HEADERS)


@router.put("/profile/card")
def put_profile_card(payload: ProfileCardUpdate, user=Depends(current_user), state: Store = Depends(match_store)):
    return JSONResponse(update_profile_card(state, str(user.id), payload), headers=HEADERS)


@router.get("/players")
def get_players(user=Depends(current_user), state: Store = Depends(match_store)):
    return JSONResponse({"players": list_arcade_players(state, str(user.id))}, headers=HEADERS)


@router.get("/players/{handle}")
def get_player_by_handle(
    handle: str,
    request: Request,
    user=Depends(current_user),
    state: Store = Depends(match_store),
):
    target_id = resolve_player_handle(state, handle)
    if target_id is None:
        raise HTTPException(404, "Arcade player not found")
    try:
        passport = build_player_passport(
            state,
            web_profile_store(request),
            save_vault_store(request),
            target_id,
            viewer_user_id=str(user.id),
        )
    except PlayerInactive:
        raise HTTPException(404, "Arcade player not found") from None
    return JSONResponse(passport, headers=HEADERS)


@router.put("/w/{ticket}/matches/{match_id}")
async def save_match_from_launch(ticket: str, match_id: UUID, request: Request, state: Store = Depends(match_store)):
    user_id, game = ticket_player(request, ticket)
    return await save(request, state, user_id, match_id, await read_own_game(request, game))


@router.get("/w/{ticket}/matches")
def get_matches_from_launch(ticket: str, request: Request, state: Store = Depends(match_store)):
    return history(state, *ticket_player(request, ticket))


@router.put("/s/{code}/matches/{match_id}")
async def save_match_from_share(code: str, match_id: UUID, request: Request, state: Store = Depends(match_store)):
    user_id, game = await run_in_threadpool(share_player, request, code)
    return await save(request, state, user_id, match_id, await read_own_game(request, game))


@router.get("/s/{code}/matches")
def get_matches_from_share(code: str, request: Request, state: Store = Depends(match_store)):
    return history(state, *share_player(request, code))


def _page_file_route(name: str):
    async def on_api(request: Request):
        return page_file(name, request.headers.get("accept-encoding", ""))

    async def on_launch(ticket: str, request: Request):
        if verify_launch_ticket(ticket) is None:
            raise HTTPException(404)
        return page_file(name, request.headers.get("accept-encoding", ""))

    def on_share(code: str, request: Request):
        if not SHARE_CODE_RE.fullmatch(code) or share_store(request).resolve(code) is None:
            raise HTTPException(404)
        return page_file(name, request.headers.get("accept-encoding", ""))

    router.add_api_route(f"/{name}", on_api, methods=["GET"], include_in_schema=False)
    router.add_api_route(f"/w/{{ticket}}/{name}", on_launch, methods=["GET"], include_in_schema=False)
    router.add_api_route(f"/s/{{code}}/{name}", on_share, methods=["GET"], include_in_schema=False)


for _name in PAGE_FILES:
    _page_file_route(_name)
