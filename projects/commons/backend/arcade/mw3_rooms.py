from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from fastapi.requests import HTTPConnection
from pydantic import BaseModel, ConfigDict, Field

from commons_account.routes import current_user
from .openbf_rooms import OpenbfRoomHub, add_member_routes, checked_code, display_name, env_int, room_store
from .store import Store

CODE_PREFIX = "mw3-"
MAPS = {"mp_dome": "Dome", "mp_seatown": "Seatown", "mp_hardhat": "Hardhat"}
MODES = {"dm": "Free-for-all", "war": "Team Deathmatch"}
MAX_BOTS = 10


@dataclass
class Mw3Settings:
    map: str = "mp_dome"
    mode: str = "war"
    bots: int = 6


class Mw3RoomHub(OpenbfRoomHub):
    game_id = "mw2"
    label = "Modern Warfare 3"

    def __init__(self, **options: Any):
        super().__init__(**{
            "max_rooms": env_int("MW3_MAX_ROOMS", 8, 1, 64),
            "max_players": env_int("MW3_MAX_PLAYERS", 8, 2, 16),
            **options,
        })

    def validate(self, settings: Mw3Settings) -> None:
        if settings.map not in MAPS:
            raise HTTPException(400, "Unknown Modern Warfare 3 map.")
        if settings.mode not in MODES:
            raise HTTPException(400, "Unknown Modern Warfare 3 mode.")

    def code_prefix(self, settings: Mw3Settings) -> str:
        return CODE_PREFIX + settings.map.removeprefix("mp_")

    def describe(self, s: Mw3Settings) -> dict[str, Any]:
        return {"map": s.map, "map_label": MAPS[s.map], "mode": s.mode, "mode_label": MODES[s.mode], "bots": s.bots}

    def compatible(self, settings: Mw3Settings) -> bool:
        return True


_SHARED_HUB = Mw3RoomHub()


def mw3_hub(conn: HTTPConnection) -> Mw3RoomHub:
    existing = getattr(conn.app.state, "arcade_mw3_rooms", None)
    return existing if existing is not None else _SHARED_HUB


class CreateMw3RoomRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    map: str = "mp_dome"
    mode: str = "war"
    bots: int = Field(default=6, ge=0, le=MAX_BOTS)


class UpdateMw3RoomRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    map: str | None = None
    mode: str | None = None
    bots: int | None = Field(default=None, ge=0, le=MAX_BOTS)


router = APIRouter(prefix="/mw3", tags=["arcade-mw3"])


@router.get("/meta")
async def mw3_meta(_user=Depends(current_user), hub: Mw3RoomHub = Depends(mw3_hub)):
    return {
        "maps": [{"id": key, "label": label} for key, label in MAPS.items()],
        "modes": [{"id": key, "label": label} for key, label in MODES.items()],
        "max_bots": MAX_BOTS,
        "max_players": hub.max_players,
    }


@router.post("/rooms")
async def create_mw3_room(
    payload: CreateMw3RoomRequest | None = None,
    user=Depends(current_user),
    state: Store = Depends(room_store),
    hub: Mw3RoomHub = Depends(mw3_hub),
):
    name = await display_name(state, str(user.id), "Soldier")
    settings = Mw3Settings(**(payload or CreateMw3RoomRequest()).model_dump())
    return hub.create(user_id=str(user.id), name=name, settings=settings)


@router.patch("/rooms/{code}")
async def update_mw3_room(
    code: str,
    payload: UpdateMw3RoomRequest,
    user=Depends(current_user),
    hub: Mw3RoomHub = Depends(mw3_hub),
):
    return hub.update_settings(
        checked_code(code, hub.label), user_id=str(user.id), changes=payload.model_dump(exclude_none=True),
    )


add_member_routes(router, mw3_hub, fallback_name="Soldier")
