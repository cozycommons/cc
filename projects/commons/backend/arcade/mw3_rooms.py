from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.requests import HTTPConnection
from pydantic import BaseModel, ConfigDict, Field

from commons_account.routes import current_user
from .fridge_maps import MAX_WARM_MAPS, FridgeMapAsset, list_fridge_maps, recent_fridge_names, warm_fridge_maps
from .openbf_rooms import OpenbfRoom, OpenbfRoomHub, add_member_routes, checked_code, display_name, env_int, room_store
from .store import Store

CODE_PREFIX = "mw3-"
MW2_MAPS = {
    "mp_afghan": "Afghan", "mp_derail": "Derail", "mp_estate": "Estate", "mp_favela": "Favela",
    "mp_highrise": "Highrise", "mp_invasion": "Invasion", "mp_checkpoint": "Karachi", "mp_quarry": "Quarry",
    "mp_rundown": "Rundown", "mp_rust": "Rust", "mp_boneyard": "Scrapyard", "mp_nightshift": "Skidrow",
    "mp_subbase": "Sub Base", "mp_terminal": "Terminal", "mp_underpass": "Underpass", "mp_brecourt": "Wasteland",
}
MAPS = {"mp_dome": "Dome", "mp_seatown": "Seatown", "mp_hardhat": "Hardhat", **MW2_MAPS}
MW2_ARCHIVE = "iw_mw2_"
MODES = {"dm": "Free-for-all", "war": "Team Deathmatch"}
BOT_SKILLS = {"easy": "Easy", "normal": "Normal", "hard": "Hard"}
MAX_BOTS = 10
MAX_WARM_BYTES = 2 * 1024**3


@dataclass
class Mw3Settings:
    map: str = "mp_dome"
    mode: str = "war"
    bots: int = 6
    bot_skill: str = "normal"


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
        if settings.bot_skill not in BOT_SKILLS:
            raise HTTPException(400, "Unknown Modern Warfare 3 bot difficulty.")

    def code_prefix(self, settings: Mw3Settings) -> str:
        return CODE_PREFIX + settings.map.removeprefix("mp_")

    def describe(self, s: Mw3Settings) -> dict[str, Any]:
        return {
            "map": s.map, "map_label": MAPS[s.map], "mode": s.mode, "mode_label": MODES[s.mode],
            "bots": s.bots, "bot_skill": s.bot_skill, "bot_skill_label": BOT_SKILLS[s.bot_skill],
        }

    def compatible(self, room: OpenbfRoom) -> bool:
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
    bot_skill: str = "normal"


class UpdateMw3RoomRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    map: str | None = None
    mode: str | None = None
    bots: int | None = Field(default=None, ge=0, le=MAX_BOTS)
    bot_skill: str | None = None


class WarmMw3Request(BaseModel):
    model_config = ConfigDict(extra="forbid")
    map: str


def files_for_map(files: dict[str, FridgeMapAsset], map_name: str) -> list[str]:
    zones, archives = [], []
    for name in files:
        lower = name.lower()
        if lower.endswith(".iwd"):
            if not lower.startswith(MW2_ARCHIVE) or lower == f"{MW2_ARCHIVE}{map_name}.iwd":
                archives.append(name)
        elif lower.endswith(".ff"):
            zone = lower.removesuffix(".ff").removeprefix("patch_")
            if not zone.startswith("mp_") or zone.removesuffix("_load") == map_name:
                zones.append(name)
    wanted = zones + archives
    if len(wanted) > MAX_WARM_MAPS or sum(files[name].size for name in wanted) > MAX_WARM_BYTES:
        return []
    return wanted


router = APIRouter(prefix="/mw3", tags=["arcade-mw3"])


@router.post("/warm")
def warm_mw3_map(payload: WarmMw3Request, request: Request, user=Depends(current_user)):
    if payload.map not in MAPS:
        raise HTTPException(400, "Unknown Modern Warfare 3 map.")
    files = list_fridge_maps(request, str(user.id), Mw3RoomHub.game_id)
    wanted = files_for_map(files, payload.map)
    if not wanted:
        return {"items": [], "missing": []}
    return warm_fridge_maps(
        request, str(user.id), Mw3RoomHub.game_id, wanted, {"Cache-Control": "private, no-store"}, assets=files,
    )


@router.get("/meta")
def mw3_meta(request: Request, user=Depends(current_user), hub: Mw3RoomHub = Depends(mw3_hub)):
    owned = recent_fridge_names(request, str(user.id), Mw3RoomHub.game_id)
    return {
        "maps": [
            {"id": key, "label": label, **({"note": "Modern Warfare 2"} if key in MW2_MAPS else {})}
            for key, label in MAPS.items() if key not in MW2_MAPS or f"{key}.ff" in owned
        ],
        "modes": [{"id": key, "label": label} for key, label in MODES.items()],
        "bot_skills": [{"id": key, "label": label} for key, label in BOT_SKILLS.items()],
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
