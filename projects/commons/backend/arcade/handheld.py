"""The save vault for the browser emulator. Its page has no Commons sign-in, so each request carries both parts of its launch:
the ticket in the address, and the profile token in a header, where it stays out of logs and copied links."""
from __future__ import annotations

import logging
import threading
import time
from collections import deque
from functools import partial

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from postgrest.exceptions import APIError
from starlette.concurrency import run_in_threadpool
from storage3.utils import StorageException

from fridge.routes import replies_after_thaw
from .fridge_maps import STORE_ERRORS, stream_fridge_file
from .save_vault import SaveVault, VaultMissing, file_sha256
from .vault_routes import (
    MAX_ID,
    added_rom,
    answer,
    attachment,
    available,
    checked,
    cover_id,
    covers,
    library_now,
    read_capped,
    reply,
    roms,
    save_limit,
    send_cover,
    title,
    vault,
)
from .vault_routes import HEADERS as VAULT_HEADERS
from .web_profiles import renew_launch_ticket, verify_launch_ticket, verify_profile_token

logger = logging.getLogger(__name__)

GAME = "handheld"
HEADERS = {**VAULT_HEADERS, "Cross-Origin-Resource-Policy": "same-origin", "Referrer-Policy": "no-referrer"}
BUSY = {**HEADERS, "Retry-After": "5"}
PUSHES_PER_MINUTE = 20
MAX_PLAYERS_COUNTED = 10_000
READ_TRIES = 3

router = APIRouter(prefix=f"/w/{{ticket}}/arcade/{GAME}/vault")


def signed_out() -> HTTPException:
    return HTTPException(401, "Open the game again from Cozy Arcade", headers=HEADERS)


def launch_of(game: str, ticket: str, request: Request) -> dict:
    claims = verify_launch_ticket(ticket)
    profile = verify_profile_token(request.headers.get("x-profile-token", ""), expected_game=game)
    if claims is None or claims["game"] != game or profile is None or profile["user_id"] != claims["user_id"]:
        raise signed_out()
    return {**claims, "profile_expires_at": profile["expires_at"]}


def launch(ticket: str, request: Request) -> dict:
    return launch_of(GAME, ticket, request)


class PushRate:
    """In this worker's memory. A replaced autosave leaves no row for the daily limit to count."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.players: dict[str, deque[float]] = {}

    def admit(self, user_id: str) -> None:
        now = time.monotonic()
        with self.lock:
            if user_id not in self.players and len(self.players) >= MAX_PLAYERS_COUNTED:
                self.players = {player: times for player, times in self.players.items() if now - times[-1] < 60}
            times = self.players.setdefault(user_id, deque(maxlen=PUSHES_PER_MINUTE))
            if len(times) == PUSHES_PER_MINUTE and now - times[0] < 60:
                raise HTTPException(429, "Saving too often. Try again in a minute.",
                                    headers={**HEADERS, "Retry-After": str(int(60 - (now - times[0])) + 1)})
            times.append(now)


pushes = PushRate()


def shown(save: dict) -> dict:
    return {"id": save["id"], "sha256": file_sha256(save), "created_at": save["created_at"]}


@router.get("/games")
def handheld_games(request: Request, claims: dict = Depends(launch)):
    user_id = claims["user_id"]
    games, found, fridge = library_now(request, user_id)
    heads = vault(request).heads(user_id, games)
    pictures = covers(request, user_id) if fridge else {}

    def size(game: dict) -> int | None:
        rom = found.get(game["rom_sha256"])
        return game["rom_bytes"] or (rom.size if rom else None)

    return reply({"fridge": fridge, "games": [{
        "id": game["id"], "name": title(game), "platform": game["platform"], "sha256": game["rom_sha256"], "bytes": size(game),
        "playable": available(game, found), "save": shown(heads[game["id"]]) if game["id"] in heads else None,
        "cover": cover_id(game, pictures),
    } for game in games if available(game, found) or game["head_save_id"]]})


@router.get("/games/{game_id}/rom")
@replies_after_thaw
def handheld_rom(game_id: int, request: Request, claims: dict = Depends(launch)):
    user_id = claims["user_id"]
    game = answer(vault(request).game, user_id, checked(game_id))
    if game["rom_blob"]:
        return added_rom(request, user_id, game, {**HEADERS, "Accept-Ranges": "none"})
    try:
        found = roms(request, user_id)
    except STORE_ERRORS:
        logger.warning("arcade save vault could not read Fridge", exc_info=True)
        raise HTTPException(503, "Cozy Fridge is not answering", headers=BUSY) from None
    if rom := found.get(game["rom_sha256"]):
        return stream_fridge_file(request, user_id, rom, HEADERS)
    raise HTTPException(404, "Add that game again on the Saves page", headers=HEADERS)


@router.get("/games/{game_id}/cover")
@replies_after_thaw
def handheld_cover(game_id: int, request: Request, claims: dict = Depends(launch)):
    return send_cover(request, claims["user_id"], game_id, HEADERS)


@router.get("/games/{game_id}/save")
def handheld_save(game_id: int, request: Request, claims: dict = Depends(launch)):
    state = vault(request)
    return current_save(state, claims["user_id"], partial(state.game, claims["user_id"], checked(game_id)), "sav")


def current_save(state: SaveVault, user_id: str, find, suffix: str):
    for _ in range(READ_TRIES):
        game = answer(find)
        if game["head_save_id"] is None:
            raise HTTPException(404, "No save yet", headers=HEADERS)
        try:
            # A newer autosave can remove this one between the two reads.
            data = state.read(user_id, state.save(user_id, game["head_save_id"], "save"))
        except (VaultMissing, StorageException, httpx.HTTPError):
            continue
        response = attachment(data, f"{title(game)}.{suffix}")
        response.headers.update({**HEADERS, "X-Cozy-Save": str(game["head_save_id"])})
        return response
    raise HTTPException(503, "That save is not available right now", headers=BUSY)


@router.put("/games/{game_id}/save")
async def handheld_push(game_id: int, request: Request, based_on: int = Query(ge=0, le=MAX_ID), chosen: bool = False,
                        claims: dict = Depends(launch)):
    state, user_id = vault(request), claims["user_id"]
    pushes.admit(user_id)
    game = await run_in_threadpool(answer, state.game, user_id, checked(game_id))
    data = await read_capped(request, save_limit(game["platform"]))
    if not data:
        raise HTTPException(422, "That save is empty", headers=HEADERS)

    def push() -> dict:
        return state.push(user_id, game["id"], "save", f"{title(game)}.sav"[-255:], data, "play",
                          based_on=based_on, chosen=chosen, launched_at=claims["started_at"])

    result = await run_in_threadpool(answer, push)
    return reply({"save": shown(result["save"]), "current": result["current"]})


@router.post("/renew")
def handheld_renew(request: Request, claims: dict = Depends(launch)):
    """A page left open for days asks for a new address before this one stops working."""
    return renewed_launch(request, claims)


def renewed_launch(request: Request, claims: dict):
    try:
        live = vault(request).account_live(claims["user_id"])
    except (APIError, httpx.HTTPError):
        raise HTTPException(503, "Your account could not be checked right now", headers=BUSY) from None
    renewed = renew_launch_ticket(claims, claims["profile_expires_at"]) if live else None
    if renewed is None:
        raise signed_out()
    base = f"/arcade/w/{renewed['ticket']}/arcade/{claims['game']}"
    return reply({"vault_api": f"{base}/vault", "fridge_api": f"{base}/fridge", "expires_at": renewed["expires_at"]})
