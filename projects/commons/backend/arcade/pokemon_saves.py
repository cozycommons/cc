"""The save vault for the Pokémon web game. Each game it plays, and Explore, has one slot, and a slot holds the page's own JSON."""
from __future__ import annotations

import hashlib
import json

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from starlette.concurrency import run_in_threadpool

from . import handheld
from .handheld import HEADERS, current_save, launch_of, renewed_launch, shown
from .save_vault import G1R, SaveVault, VaultMissing
from .vault_routes import MAX_ID, POKEMON, answer, checked, read_capped, reply, vault

MAX_BYTES = 4 * 1024 * 1024
MAX_PLAY_SECONDS = 10_000_000
FORMAT = 2
SLOTS = {"red": "Pokémon Red.json", "blue": "Pokémon Blue.json", "yellow": "Pokémon Yellow.json",
         "firered": "Pokémon FireRed.json", "explore": "Pokémon Explore.json"}
SLOT_BY_SHA = {hashlib.sha256(f"{POKEMON}:{slot}".encode()).hexdigest(): slot for slot in SLOTS}

router = APIRouter(prefix=f"/w/{{ticket}}/arcade/{POKEMON}/vault")


def launch(ticket: str, request: Request) -> dict:
    return launch_of(POKEMON, ticket, request)


def slot_game(state: SaveVault, user_id: str, game_id: int) -> dict:
    game = state.any_game(user_id, game_id)
    if game["platform"] != G1R or game["rom_sha256"] not in SLOT_BY_SHA:
        raise VaultMissing
    return game


def about(slot: str, data: bytes) -> dict:
    """What the page says about a save. Refuses anything that is not this slot's own format."""
    refused = HTTPException(422, "That is not a save from this game", headers=HEADERS)
    try:
        save = json.loads(data)
    except (ValueError, RecursionError):
        raise refused from None
    if not isinstance(save, dict) or save.get("cozyG1R") != FORMAT or save.get("game") != slot:
        raise refused
    said = save.get("about") if isinstance(save.get("about"), dict) else {}
    trainer, seconds = said.get("trainer"), said.get("play_seconds")
    info = {}
    if isinstance(trainer, str) and trainer.isprintable() and 0 < len(trainer.strip()) <= 16:
        info["trainer"] = trainer.strip()
    if type(seconds) is int and 0 <= seconds <= MAX_PLAY_SECONDS:
        info["play_seconds"] = seconds
    return info


@router.get("/games")
def pokemon_games(request: Request, claims: dict = Depends(launch)):
    state, user_id = vault(request), claims["user_id"]
    names = {sha: SLOTS[slot] for sha, slot in SLOT_BY_SHA.items()}
    games = [game for game in state.add_pokemon(user_id, names) if game["rom_sha256"] in SLOT_BY_SHA]
    heads = state.heads(user_id, games)
    return reply({"games": [{"id": game["id"], "slot": SLOT_BY_SHA[game["rom_sha256"]],
                             "save": shown(heads[game["id"]]) if game["id"] in heads else None} for game in games]})


@router.get("/games/{game_id}/save")
def pokemon_save(game_id: int, request: Request, claims: dict = Depends(launch)):
    state, user_id = vault(request), claims["user_id"]
    return current_save(state, user_id, lambda: slot_game(state, user_id, checked(game_id)), "json")


@router.put("/games/{game_id}/save")
async def pokemon_push(game_id: int, request: Request, based_on: int = Query(ge=0, le=MAX_ID), chosen: bool = False,
                       claims: dict = Depends(launch)):
    state, user_id = vault(request), claims["user_id"]
    handheld.pushes.admit(user_id)
    game = await run_in_threadpool(answer, slot_game, state, user_id, checked(game_id))
    data = await read_capped(request, MAX_BYTES)

    def push() -> dict:
        info = about(SLOT_BY_SHA[game["rom_sha256"]], data)
        return state.push(user_id, game["id"], "save", game["file_name"], data, "play", info=info,
                          based_on=based_on, chosen=chosen, launched_at=claims["started_at"])

    result = await run_in_threadpool(answer, push)
    return reply({"save": shown(result["save"]), "current": result["current"]})


@router.post("/renew")
def pokemon_renew(request: Request, claims: dict = Depends(launch)):
    return renewed_launch(request, claims)
