"""Player passport aggregation, server-side combat record parsers, and peer directory.

Reads only safe summaries from per-user saves (never raw blobs, tokens, ROM hashes,
emails, or private Commons account fields).
"""
from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
import json
import logging
import math
import re
import struct
import threading
import time
import unicodedata
import weakref
from pathlib import PurePosixPath
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from . import wire
from .external_services import character_url
from .mc_beta import MC_USERNAME_RE
from .store import register_mutation_listener

logger = logging.getLogger(__name__)


class PlayerInactive(Exception):
    """Raised when another member has no recorded Arcade matches or Tetris runs."""


# Characters that count as letters or marks but show nothing.
INVISIBLE_LETTERS = re.compile("[\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\ufe00-\ufe0f\U000e0100-\U000e01ef]")

BANNERS = (
    "starfall",
    "crimson-ops",
    "covenant-cyan",
    "galactic-gold",
    "tactical-moss",
    "pixel-violet",
)
SHOWCASES = ("", "bo1", "bo1-zm", "mw2", "halo-ce", "openbf", "rstris")
DEFAULT_BANNER = "starfall"
DEFAULT_SHOWCASE = ""
GAMES_TOTAL = 5
MAX_MAP_BESTS = 10
MAX_RIVALS = 8
MAX_HANDHELD_GAMES = 12
ACTIVITY_WINDOW_DAYS = 30
ACTIVITY_QUERY_LIMIT = 1000
PLAYERS_CACHE_TTL_SECONDS = 30.0
PLAYERS_PAGE_SIZE = 1000

PLATFORM_LABELS = {
    "gba": "Game Boy Advance",
    "gbc": "Game Boy Color",
    "gb": "Game Boy",
    "nds": "Nintendo DS",
}
_ROM_EXTENSIONS = frozenset({".gba", ".gbc", ".gb", ".nds", ".zip", ".7z", ".sav", ".srm", ".rom", ".bin"})

# Exact engine mission order from `openbfStory.js` (index 0 is optional Geonosis training).
OPENBF_STORY_MISSIONS: tuple[str, ...] = (
    "bf2_geo1",
    "bf2_myg1",
    "bf2_spa2",
    "bf2_fel1",
    "bf2_spa3",
    "bf2_kas2",
    "bf2_uta1",
    "bf2_cor1",
    "bf2_nab2",
    "bf2_spa4",
    "bf2_mus1",
    "bf2_kam1",
    "bf2_dea1",
    "bf2_pol1",
    "bf2_tan1",
    "bf2_spa1",
    "bf2_yav1",
    "bf2_hot1",
)
_OPENBF_STORY_SET = frozenset(OPENBF_STORY_MISSIONS)

HALO_CAMPAIGN_MISSIONS: tuple[str, ...] = (
    "a10",
    "a30",
    "a50",
    "b30",
    "b40",
    "c10",
    "c20",
    "c40",
    "d20",
    "d40",
)
_HALO_CAMPAIGN_SET = frozenset(HALO_CAMPAIGN_MISSIONS)


def _safe_nonneg_int(value: Any, default: int = 0) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return default
    if not math.isfinite(value) or value < 0:
        return default
    return int(value)


def _safe_optional_nonneg_int(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if not math.isfinite(value) or value < 0:
        return None
    return int(value)


def _safe_optional_pos_int(value: Any) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if not math.isfinite(value) or value <= 0:
        return None
    return int(value)


class ProfileCardUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    bio: str | None = Field(default=None, max_length=120)
    banner: Literal[
        "starfall",
        "crimson-ops",
        "covenant-cyan",
        "galactic-gold",
        "tactical-moss",
        "pixel-violet",
    ] | None = None
    showcase: Literal["", "bo1", "bo1-zm", "mw2", "halo-ce", "openbf", "rstris"] | None = None
    avatar: str | None = Field(default=None, pattern=r"^([1-9][0-9]{0,2}\.gif)?$")

    @field_validator("bio")
    @classmethod
    def clean_bio(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if any(not ch.isprintable() and ch not in " \t\r\n" for ch in value) or INVISIBLE_LETTERS.search(value):
            raise ValueError("Bio must contain printable characters only")
        normalized = " ".join(unicodedata.normalize("NFKC", value).split())
        if any(not ch.isprintable() for ch in normalized) or INVISIBLE_LETTERS.search(normalized):
            raise ValueError("Bio must contain printable characters only")
        if len(normalized) > 120:
            raise ValueError("Bio must be at most 120 characters")
        return normalized


def arcade_name_key(name: str | None) -> str:
    """Match SQL `arcade_name_key`: lowercase NFKC with whitespace, punctuation, and symbols stripped."""
    if not name:
        return ""
    norm = unicodedata.normalize("NFKC", str(name)).lower()
    return "".join(
        ch for ch in norm
        if not ch.isspace() and not unicodedata.category(ch).startswith(("P", "S"))
    )


def read_profile_card(settings: dict[str, Any] | None) -> dict[str, str]:
    raw = settings.get("profile") if isinstance(settings, dict) else None
    if not isinstance(raw, dict):
        raw = {}
    raw_bio = raw.get("bio")
    bio = ""
    if (
        isinstance(raw_bio, str)
        and not any(not ch.isprintable() and ch not in " \t\r\n" for ch in raw_bio)
        and not INVISIBLE_LETTERS.search(raw_bio)
    ):
        candidate = " ".join(unicodedata.normalize("NFKC", raw_bio).split())[:120]
        if all(ch.isprintable() for ch in candidate) and not INVISIBLE_LETTERS.search(candidate):
            bio = candidate
    banner = raw.get("banner") if raw.get("banner") in BANNERS else DEFAULT_BANNER
    showcase = raw.get("showcase") if raw.get("showcase") in SHOWCASES else DEFAULT_SHOWCASE
    return {"bio": bio, "banner": banner, "showcase": showcase}


def update_profile_card(state, user_id: str, update: ProfileCardUpdate) -> dict[str, Any]:
    if hasattr(state, "merge_profile_settings"):
        result_card: dict[str, str] = {}

        def _patch(saved: dict[str, Any]) -> dict[str, Any]:
            card = read_profile_card(saved)
            if update.bio is not None:
                card["bio"] = update.bio
            if update.banner is not None:
                card["banner"] = update.banner
            if update.showcase is not None:
                card["showcase"] = update.showcase
            result_card.clear()
            result_card.update(card)
            return {"profile": card}

        updated = state.merge_profile_settings(user_id, _patch, avatar=update.avatar)
        invalidate_players_cache(state)
        return {"card": dict(result_card), "avatar": updated.get("avatar") or wire.DEFAULT_AVATAR}

    profile = state.profile(user_id)
    settings = dict(profile["settings"])
    card = read_profile_card(settings)
    if update.bio is not None:
        card["bio"] = update.bio
    if update.banner is not None:
        card["banner"] = update.banner
    if update.showcase is not None:
        card["showcase"] = update.showcase
    settings["profile"] = card
    state.save_profile(user_id, settings, avatar=update.avatar)
    invalidate_players_cache(state)
    effective_avatar = (update.avatar or None) if update.avatar is not None else profile.get("avatar")
    return {"card": card, "avatar": effective_avatar or wire.DEFAULT_AVATAR}


# ---------------------------------------------------------------------------
# Black Ops MP binary progress parser (exact port of `bo1_web/progress.mjs`)
# ---------------------------------------------------------------------------

BO1_PROGRESS_FILE = "save/progress.bin"
BO1_MAX_B64_LEN = 65536
BO1_MAX_PRESTIGE = 15
BO1_SIZE = 39272
BO1_VERSION = 104
BO1_DATA = 320

BO1_CLASSES = 5708
BO1_CLASS_BITS = 280
BO1_STREAK_BITS = (BO1_CLASSES + 1409, BO1_CLASSES + 1417, BO1_CLASSES + 1425)
BO1_ITEMS = 70532
BO1_ITEM_BITS = 671
BO1_OWNED = 4
BO1_POINTS = 288072
BO1_SPENT = 288328
BO1_PRESTIGE = 296360
BO1_XP = 296424
BO1_KILLS = 290824
BO1_DEATHS = 288360
BO1_WINS = 297384
BO1_LOSSES = 292264
BO1_TIES = 296872

BO1_FIELDS = {
    "body": 0,
    "equipment": 16,
    "lethal": 112,
    "tactical": 248,
    "perk1": 256,
    "perk2": 264,
    "perk3": 272,
    "primary": 48,
    "primary_bottom": 64,
    "primary_muzzle": 72,
    "primary_top": 80,
    "primary_trigger": 88,
    "primary_camo": 96,
    "secondary": 152,
    "secondary_bottom": 168,
    "secondary_muzzle": 176,
    "secondary_top": 184,
    "secondary_trigger": 192,
}
BO1_POINTS_ON_GUN = ("top", "bottom", "muzzle", "trigger")

BO1_XP_PER_LEVEL = (
    300, 900, 1500, 2100, 2700, 3400, 4100, 4800, 5500, 6200,
    7100, 8000, 8900, 9800, 10700, 11800, 12900, 14000, 15100, 16200,
    17400, 18600, 19800, 21000, 22200, 23500, 24800, 26100, 27400, 28700,
    30100, 31500, 32900, 34300, 35700, 37200, 38700, 40200, 41700, 43200,
    44800, 46400, 48000, 49600, 51200, 52900, 54600, 56300, 58000,
)
BO1_MAX_LEVEL = len(BO1_XP_PER_LEVEL) + 1
BO1_CLASS_LEVEL = 4
BO1_STREAK_LEVEL = 10
BO1_CAMO_LEVEL = 22

_SCOPED = "extclip acog ir silencer vzoom"
_RIFLE = "extclip dualclip acog elbit reflex mk ft ir silencer gl"
_PISTOL = "upgradesight extclip dw silencer"
_CLASSIFIED = 0

BO1_GUNS: tuple[dict[str, Any], ...] = tuple(
    {"id": gid, "label": label, "group": group, "level": level, "cost": cost, "fits": fits.split() if fits else []}
    for gid, label, group, level, cost, fits in (
        (15, "MP5K", "Submachine guns", 1, 0, "extclip acog elbit reflex silencer rf"),
        (18, "Skorpion", "Submachine guns", 7, 2000, "extclip grip dw silencer rf"),
        (14, "MAC11", "Submachine guns", 11, 2000, "extclip elbit reflex grip dw silencer rf"),
        (12, "AK74u", "Submachine guns", 17, 2000, "extclip dualclip acog elbit reflex grip silencer gl rf"),
        (20, "Uzi", "Submachine guns", 23, 2000, "extclip acog elbit reflex grip silencer rf"),
        (17, "PM63", "Submachine guns", 29, 2000, "extclip grip dw rf"),
        (16, "MPL", "Submachine guns", 35, 2000, "dualclip acog elbit reflex grip silencer rf"),
        (19, "Spectre", "Submachine guns", 41, 2000, "extclip acog elbit reflex grip silencer rf"),
        (13, "Kiparis", "Submachine guns", _CLASSIFIED, 2000, "extclip acog elbit reflex grip dw silencer rf"),
        (35, "M16", "Assault rifles", 1, 0, _RIFLE),
        (29, "Enfield", "Assault rifles", 5, 2000, _RIFLE),
        (34, "M14", "Assault rifles", 9, 2000, "extclip acog elbit reflex grip mk ft ir silencer gl"),
        (30, "Famas", "Assault rifles", 14, 2000, _RIFLE),
        (33, "Galil", "Assault rifles", 20, 2000, _RIFLE),
        (27, "AUG", "Assault rifles", 26, 2000, _RIFLE),
        (31, "FN FAL", "Assault rifles", 32, 2000, _RIFLE),
        (26, "AK47", "Assault rifles", 38, 2000, _RIFLE),
        (28, "Commando", "Assault rifles", 44, 2000, _RIFLE),
        (32, "G11", "Assault rifles", _CLASSIFIED, 2000, "lps vzoom"),
        (49, "Olympia", "Shotguns", 1, 0, ""),
        (48, "Stakeout", "Shotguns", 8, 2000, "grip"),
        (50, "SPAS-12", "Shotguns", 24, 2000, "silencer"),
        (47, "HS10", "Shotguns", _CLASSIFIED, 2000, "dw"),
        (37, "HK21", "Light machine guns", 1, 0, "extclip acog elbit reflex ir"),
        (39, "RPK", "Light machine guns", 6, 2000, "extclip dualclip acog elbit reflex ir"),
        (38, "M60", "Light machine guns", 21, 2000, "extclip acog elbit reflex grip ir"),
        (40, "Stoner63", "Light machine guns", _CLASSIFIED, 2000, "acog elbit extclip ir reflex"),
        (42, "Dragunov", "Sniper rifles", 1, 0, _SCOPED),
        (45, "WA2000", "Sniper rifles", 10, 2000, _SCOPED),
        (43, "L96A1", "Sniper rifles", 27, 2000, _SCOPED),
        (44, "PSG1", "Sniper rifles", _CLASSIFIED, 2000, _SCOPED),
        (1, "ASP", "Pistols", 1, 0, "dw"),
        (3, "M1911", "Pistols", 1, 0, _PISTOL),
        (4, "Makarov", "Pistols", 1, 0, _PISTOL),
        (5, "Python", "Pistols", 18, 1500, "acog snub speed dw"),
        (2, "CZ75", "Pistols", _CLASSIFIED, 1500, f"{_PISTOL} auto"),
        (53, "M72 LAW", "Launchers", 1, 0, ""),
        (54, "RPG", "Launchers", 12, 2000, ""),
        (55, "Strela-3", "Launchers", 30, 2000, ""),
        (57, "China Lake", "Launchers", 48, 2000, ""),
        (62, "Ballistic Knife", "Special", 15, 1500, ""),
        (56, "Crossbow", "Special", 33, 2000, ""),
    )
)
_BO1_GUN_BY_ID = {gun["id"]: gun for gun in BO1_GUNS}

BO1_ATTACHMENTS = {
    "reflex": "Reflex Sight",
    "elbit": "Red Dot Sight",
    "acog": "ACOG Sight",
    "lps": "Low Power Scope",
    "vzoom": "Variable Zoom",
    "ir": "Infrared Scope",
    "gl": "Grenade Launcher",
    "mk": "Masterkey",
    "silencer": "Suppressor",
    "grip": "Grip",
    "extclip": "Extended Mag",
    "dualclip": "Dual Mag",
    "rf": "Rapid Fire",
    "ft": "Flamethrower",
    "auto": "Full Auto",
    "speed": "Speed Reloader",
    "upgradesight": "Upgraded Iron Sights",
    "snub": "Snub Nose",
    "dw": "Dual Wield",
}

BO1_CAMOS = (
    "Dusty", "Ice", "Red", "Olive", "Nevada", "Sahara", "ERDL",
    "Tiger", "Berlin", "Warsaw", "Siberia", "Yukon", "Woodland", "Flora",
)

BO1_GEAR: dict[str, dict[int, str]] = {
    "lethal": {63: "Frag", 64: "Semtex", 65: "Tomahawk"},
    "tactical": {67: "Willy Pete", 68: "Nova Gas", 69: "Flashbang", 70: "Concussion", 71: "Decoy"},
    "equipment": {
        0: "None", 77: "Camera Spike", 74: "C4", 76: "Tactical Insertion",
        75: "Jammer", 78: "Motion Sensor", 73: "Claymore",
    },
    "perk1": {150: "Lightweight", 152: "Scavenger", 154: "Ghost", 156: "Flak Jacket", 158: "Hardline"},
    "perk2": {164: "Hardened", 162: "Scout", 160: "Steady Aim", 166: "Sleight of Hand", 168: "Warlord"},
    "perk3": {178: "Tactical Mask", 170: "Marathon", 172: "Ninja", 174: "Second Chance", 176: "Hacker"},
}

BO1_STREAK_ITEMS: tuple[dict[str, Any], ...] = tuple(
    {"id": sid, "label": label, "kills": kills, "cost": cost}
    for sid, label, kills, cost in (
        (193, "Spy Plane", 3, 0),
        (195, "RC-XD", 3, 1200),
        (206, "Counter-Spy Plane", 4, 1600),
        (198, "SAM Turret", 4, 1600),
        (194, "Care Package", 5, 0),
        (201, "Napalm Strike", 5, 2400),
        (196, "Sentry Gun", 6, 3200),
        (200, "Mortar Team", 6, 3200),
        (203, "Attack Helicopter", 7, 0),
        (211, "Valkyrie Rockets", 7, 4000),
        (202, "Blackbird", 8, 4500),
        (207, "Rolling Thunder", 8, 4500),
        (205, "Chopper Gunner", 9, 5000),
        (209, "Attack Dogs", 11, 6000),
        (208, "Gunship", 11, 6000),
    )
)
_BO1_STREAK_BY_ID = {item["id"]: item for item in BO1_STREAK_ITEMS}

_BO1_UNLOCKS: tuple[dict[str, Any], ...] = (
    *({"label": g["label"], "level": g["level"]} for g in BO1_GUNS),
    {"label": "Create a Class", "level": BO1_CLASS_LEVEL},
    {"label": "killstreak choice", "level": BO1_STREAK_LEVEL},
    {"label": "camo", "level": BO1_CAMO_LEVEL},
)


def _bo1_get(data: bytes, bit: int, width: int) -> int:
    value = 0
    for i in range(width):
        at = BO1_DATA + bit + i
        if (data[at >> 3] >> (at & 7)) & 1:
            value |= 1 << i
    return value


def _bo1_field(data: bytes, class_index: int, name: str) -> int:
    base = BO1_CLASSES + class_index * BO1_CLASS_BITS
    return _bo1_get(data, base + BO1_FIELDS[name], 8)


def _bo1_owns(data: bytes, gun: dict[str, Any]) -> bool:
    if gun["cost"] == 0:
        return True
    return _bo1_get(data, BO1_ITEMS + gun["id"] * BO1_ITEM_BITS + BO1_OWNED, 1) == 1


def _bo1_fitted(data: bytes, class_index: int, side: str) -> list[str]:
    gun = _BO1_GUN_BY_ID.get(_bo1_field(data, class_index, side))
    if not gun:
        return []
    fitted: list[str] = []
    seen: set[str] = set()
    for point in BO1_POINTS_ON_GUN:
        idx = _bo1_field(data, class_index, f"{side}_{point}")
        if 1 <= idx <= len(gun["fits"]):
            att_id = gun["fits"][idx - 1]
            label = BO1_ATTACHMENTS.get(att_id)
            if label and label not in seen:
                seen.add(label)
                fitted.append(label)
    return fitted


def _bo1_perk_label(data: bytes, class_index: int, slot: str) -> str:
    val = _bo1_field(data, class_index, slot)
    table = BO1_GEAR[slot]
    if val in table:
        return table[val]
    if (val - 1) in table:
        return f"{table[val - 1]} Pro"
    return "None"


def parse_bo1_progress(files: dict[str, Any] | None) -> dict[str, Any] | None:
    """Parse Black Ops MP `save/progress.bin` into a safe combat-record summary."""
    if not isinstance(files, dict):
        return None
    raw_b64 = files.get(BO1_PROGRESS_FILE)
    if not isinstance(raw_b64, str) or not raw_b64 or len(raw_b64) > BO1_MAX_B64_LEN:
        return None
    try:
        data = base64.b64decode(raw_b64, validate=True)
    except Exception:
        return None
    if len(data) != BO1_SIZE:
        return None
    if struct.unpack_from(">I", data, 4)[0] != BO1_VERSION:
        return None

    xp = _bo1_get(data, BO1_XP, 32)
    level = 1
    floor = 0
    while level < BO1_MAX_LEVEL and xp >= floor + BO1_XP_PER_LEVEL[level - 1]:
        floor += BO1_XP_PER_LEVEL[level - 1]
        level += 1
    top = level == BO1_MAX_LEVEL
    left = 0 if top else floor + BO1_XP_PER_LEVEL[level - 1] - xp
    fraction = 1.0 if top else round((xp - floor) / BO1_XP_PER_LEVEL[level - 1], 4)

    prestige = max(0, min(BO1_MAX_PRESTIGE, _bo1_get(data, BO1_PRESTIGE, 32)))
    points = _bo1_get(data, BO1_POINTS, 32)
    spent = _bo1_get(data, BO1_SPENT, 32)
    kills = _bo1_get(data, BO1_KILLS, 32)
    deaths = _bo1_get(data, BO1_DEATHS, 32)
    wins = _bo1_get(data, BO1_WINS, 32)
    losses = _bo1_get(data, BO1_LOSSES, 32)
    ties = _bo1_get(data, BO1_TIES, 32)

    primary_gun = _BO1_GUN_BY_ID.get(_bo1_field(data, 0, "primary"))
    primary_label = primary_gun["label"] if primary_gun else "None"
    primary_atts = _bo1_fitted(data, 0, "primary")
    camo_id = _bo1_field(data, 0, "primary_camo")
    camo_label = BO1_CAMOS[camo_id - 1] if 1 <= camo_id <= len(BO1_CAMOS) else "None"

    secondary_gun = _BO1_GUN_BY_ID.get(_bo1_field(data, 0, "secondary"))
    secondary_label = secondary_gun["label"] if secondary_gun else "None"
    secondary_atts = _bo1_fitted(data, 0, "secondary")

    lethal_label = BO1_GEAR["lethal"].get(_bo1_field(data, 0, "lethal"), "None")
    tactical_label = BO1_GEAR["tactical"].get(_bo1_field(data, 0, "tactical"), "None")
    equipment_label = BO1_GEAR["equipment"].get(_bo1_field(data, 0, "equipment"), "None")
    perk1_label = _bo1_perk_label(data, 0, "perk1")
    perk2_label = _bo1_perk_label(data, 0, "perk2")
    perk3_label = _bo1_perk_label(data, 0, "perk3")

    slots: list[dict[str, str]] = [{"id": "primary", "label": "Primary", "value": primary_label}]
    if primary_gun and primary_gun["fits"]:
        slots.append({"id": "primary_attachments", "label": "Attachments", "value": " + ".join(primary_atts) or "None"})
    slots.append({"id": "primary_camo", "label": "Camo", "value": camo_label})
    slots.append({"id": "secondary", "label": "Secondary", "value": secondary_label})
    if secondary_gun and secondary_gun["fits"]:
        slots.append({
            "id": "secondary_attachments",
            "label": "Secondary attachment",
            "value": " + ".join(secondary_atts) or "None",
        })
    slots.extend([
        {"id": "lethal", "label": "Lethal", "value": lethal_label},
        {"id": "tactical", "label": "Tactical", "value": tactical_label},
        {"id": "equipment", "label": "Equipment", "value": equipment_label},
        {"id": "perk1", "label": "Perk 1", "value": perk1_label},
        {"id": "perk2", "label": "Perk 2", "value": perk2_label},
        {"id": "perk3", "label": "Perk 3", "value": perk3_label},
    ])

    killstreaks: list[dict[str, Any]] = []
    for bit in BO1_STREAK_BITS:
        sid = _bo1_get(data, bit, 8)
        item = _BO1_STREAK_BY_ID.get(sid)
        if item is not None:
            killstreaks.append({"id": item["id"], "label": item["label"], "kills": item["kills"]})

    guns_owned = sum(1 for gun in BO1_GUNS if _bo1_owns(data, gun))

    upcoming = [item for item in _BO1_UNLOCKS if item["level"] > level]
    next_unlock = None
    if upcoming:
        at = min(item["level"] for item in upcoming)
        next_unlock = {"level": at, "labels": [item["label"] for item in upcoming if item["level"] == at]}

    return {
        "game": "bo1",
        "level": level,
        "max_level": BO1_MAX_LEVEL,
        "prestige": prestige,
        "xp": xp,
        "left": left,
        "fraction": fraction,
        "points": points,
        "spent": spent,
        "kills": kills,
        "deaths": deaths,
        "wins": wins,
        "losses": losses,
        "ties": ties,
        "guns_owned": guns_owned,
        "guns_total": len(BO1_GUNS),
        "killstreaks": killstreaks,
        "loadout": {
            "name": "Custom 1",
            "primary": primary_label,
            "primary_attachments": primary_atts,
            "primary_camo": camo_label,
            "secondary": secondary_label,
            "secondary_attachments": secondary_atts,
            "lethal": lethal_label,
            "tactical": tactical_label,
            "equipment": equipment_label,
            "perk1": perk1_label,
            "perk2": perk2_label,
            "perk3": perk3_label,
            "slots": slots,
        },
        "next": next_unlock,
    }


# ---------------------------------------------------------------------------
# Modern Warfare 3 progress parser (exact port of `mw3Progress.js`)
# ---------------------------------------------------------------------------

MW3_PROFILE_FILE = "save/profile.json"
MW3_MAX_B64_LEN = 4096
MW3_MAX_XP = 10_000_000
MW3_MAX_LEVEL = 20
MW3_WEAPON_NAME_RE = re.compile(r"^[A-Za-z0-9_]{1,32}$")

MW3_WEAPONS: tuple[dict[str, Any], ...] = (
    {"id": "iw5_m4_mp", "label": "M4", "level": 1},
    {"id": "iw5_ak47_mp", "label": "AK47", "level": 2},
    {"id": "iw5_acr_mp", "label": "ACR", "level": 4},
    {"id": "iw5_scar_mp", "label": "SCAR", "level": 6},
    {"id": "iw5_mp5_mp", "label": "MP5", "level": 8},
)
MW3_STREAKS: tuple[dict[str, Any], ...] = (
    {"id": "uav", "label": "UAV", "level": 1, "kills": 3},
    {"id": "strike", "label": "Missile strike", "level": 3, "kills": 5},
    {"id": "sentry", "label": "Sentry gun", "level": 5, "kills": 7},
)


def mw3_xp_for_level(level: int) -> int:
    return 250 * (level - 1) * level


def mw3_level_for(xp: int) -> int:
    level = 1
    while level < MW3_MAX_LEVEL and xp >= mw3_xp_for_level(level + 1):
        level += 1
    return level


def parse_mw3_progress(files: dict[str, Any] | None) -> dict[str, Any] | None:
    """Parse Modern Warfare 3 `save/profile.json` into a safe combat-record summary."""
    if not isinstance(files, dict):
        return None
    raw_b64 = files.get(MW3_PROFILE_FILE)
    if not isinstance(raw_b64, str) or not raw_b64 or len(raw_b64) > MW3_MAX_B64_LEN:
        return None
    try:
        saved = json.loads(base64.b64decode(raw_b64, validate=True).decode("utf-8"))
    except Exception:
        return None
    if not isinstance(saved, dict) or type(saved.get("version")) is not int or saved.get("version") != 1:
        return None
    xp = saved.get("xp")
    if not isinstance(xp, int) or isinstance(xp, bool) or xp < 0 or xp > MW3_MAX_XP:
        return None
    raw_primary = saved.get("primary")
    primary = raw_primary if isinstance(raw_primary, str) and MW3_WEAPON_NAME_RE.fullmatch(raw_primary) else None

    level = mw3_level_for(xp)
    floor = mw3_xp_for_level(level)
    top = level == MW3_MAX_LEVEL
    left = 0 if top else mw3_xp_for_level(level + 1) - xp
    fraction = 1.0 if top else round((xp - floor) / (mw3_xp_for_level(level + 1) - floor), 4)

    held = next((w for w in MW3_WEAPONS if w["id"] == primary and w["level"] <= level), MW3_WEAPONS[0])
    weapons = [
        {**w, "unlocked": w["level"] <= level, "equipped": w["id"] == held["id"]}
        for w in MW3_WEAPONS
    ]
    streaks = [{**s, "unlocked": s["level"] <= level} for s in MW3_STREAKS]

    locked = sorted(
        [item for item in (*MW3_WEAPONS, *MW3_STREAKS) if item["level"] > level],
        key=lambda item: item["level"],
    )
    next_unlock = None
    if locked:
        at = locked[0]["level"]
        next_unlock = {"level": at, "labels": [item["label"] for item in locked if item["level"] == at]}

    return {
        "game": "mw2",
        "level": level,
        "max_level": MW3_MAX_LEVEL,
        "xp": xp,
        "left": left,
        "fraction": fraction,
        "held": {"id": held["id"], "label": held["label"], "level": held["level"]},
        "weapons": weapons,
        "streaks": streaks,
        "weapons_unlocked": sum(1 for w in weapons if w["unlocked"]),
        "weapons_total": len(weapons),
        "next": next_unlock,
    }


# ---------------------------------------------------------------------------
# Passport builder, handheld summary, medals, and players directory
# ---------------------------------------------------------------------------

def _clean_rom_name(file_name: str) -> str:
    base = PurePosixPath(str(file_name).replace("\\", "/")).name.strip()
    while True:
        suffix = PurePosixPath(base).suffix.lower()
        if suffix in _ROM_EXTENSIONS and len(base) > len(suffix):
            base = base[: -len(suffix)].strip()
        else:
            break
    return base or "Handheld Game"


def _handhelds_summary(vault, target_user_id: str, *, is_me: bool = False) -> dict[str, Any]:
    empty = {"total_play_ms": 0, "games": []}
    if vault is None or getattr(vault, "client", None) is None:
        return empty
    raw_games = vault.games(target_user_id) or []
    if not raw_games:
        return empty

    # Hide unplayed Fridge ROMs (no playtime and no synced save).
    active_games = [
        g for g in raw_games
        if _safe_nonneg_int(g.get("play_ms")) > 0 or g.get("head_save_id") is not None
    ]
    if not active_games:
        return empty

    total_play_ms = sum(_safe_nonneg_int(g.get("play_ms")) for g in active_games)
    ordered = sorted(
        active_games,
        key=lambda g: (
            max(str(g.get("last_played_at") or ""), str(g.get("head_at") or "")),
            _safe_nonneg_int(g.get("play_ms")),
        ),
        reverse=True,
    )[:MAX_HANDHELD_GAMES]

    head_ids = [g["head_save_id"] for g in ordered if g.get("head_save_id") is not None]
    saves_by_id: dict[Any, dict[str, Any]] = {}
    if head_ids:
        save_rows = (
            vault.client.table("arcade_vault_saves")
            .select("id,save_count,info,source")
            .eq("user_id", target_user_id)
            .in_("id", head_ids)
            .execute()
            .data
            or []
        )
        saves_by_id = {row["id"]: row for row in save_rows if "id" in row}

    games: list[dict[str, Any]] = []
    for row in ordered:
        slug = str(row.get("platform") or "").lower()
        head = saves_by_id.get(row.get("head_save_id")) or {}
        info = head.get("info") if isinstance(head.get("info"), dict) else {}
        if info.get("blank"):
            trainer = None
        else:
            raw_trainer = info.get("trainer")
            trainer = raw_trainer.strip() if isinstance(raw_trainer, str) and raw_trainer.strip() else None
        save_play_seconds = _safe_optional_nonneg_int(info.get("play_seconds"))
        save_count = _safe_optional_nonneg_int(head.get("save_count"))
        raw_source = head.get("source")
        save_source = raw_source.strip() if isinstance(raw_source, str) and raw_source.strip() else None

        entry: dict[str, Any] = {
            "name": _clean_rom_name(str(row.get("file_name") or "")),
            "platform": PLATFORM_LABELS.get(slug, slug.upper() or "Handheld"),
            "platform_slug": slug,
            "play_ms": _safe_nonneg_int(row.get("play_ms")),
            "last_played_at": row.get("last_played_at"),
            "saved_at": row.get("head_at"),
            "save_source": save_source,
            "trainer": trainer,
            "save_play_seconds": save_play_seconds,
            "save_count": save_count,
        }
        if is_me:
            has_rom = bool(row.get("rom_blob"))
            entry["id"] = _safe_optional_nonneg_int(row.get("id"))
            entry["uploaded"] = has_rom
            entry["playable"] = has_rom
        games.append(entry)
    return {"total_play_ms": total_play_ms, "games": games}


def _fmt_ms(ms: int) -> str:
    total_sec = ms / 1000.0
    minutes = int(total_sec // 60)
    rem = total_sec - minutes * 60
    return f"{minutes}:{rem:05.2f}" if minutes else f"{rem:.2f}s"


def _medal_ratio(current: float, target: float) -> float:
    if target <= 0:
        return 1.0 if current > 0 else 0.0
    return round(max(0.0, min(1.0, current / target)), 4)


def _compute_medal_progress(
    games_by_id: dict[str, dict[str, Any]],
    career: dict[str, Any],
    standings: dict[str, dict[str, Any]],
    rivals: list[dict[str, Any]],
    handhelds: dict[str, Any] | None,
    worlds: dict[str, Any],
    *,
    include_handhelds: bool = True,
    include_mw3: bool = True,
) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []

    def add(
        *,
        medal_id: str,
        label: str,
        game: str,
        earned: bool,
        tier: str | None,
        next_tier: str | None,
        current: int | float,
        target: int | float,
        unit: str,
        progress: float,
        detail: str,
        criteria: str,
    ) -> None:
        items.append({
            "id": medal_id,
            "label": label,
            "game": game,
            "earned": earned,
            "tier": tier if earned else None,
            "next_tier": next_tier,
            "current": current,
            "target": target,
            "unit": unit,
            "progress": round(max(0.0, min(1.0, float(progress))), 4),
            "detail": detail,
            "criteria": criteria,
        })

    # 1. Sprint Finisher
    sprint = standings.get("sprint") or {}
    sprint_ms = _safe_optional_pos_int(sprint.get("best_time_ms"))
    sf_earned = sprint_ms is not None
    add(
        medal_id="sprint-finisher",
        label="Sprint Finisher",
        game="rstris",
        earned=sf_earned,
        tier="bronze",
        next_tier=None if sf_earned else "bronze",
        current=1 if sf_earned else 0,
        target=1,
        unit="run",
        progress=1.0 if sf_earned else 0.0,
        detail=f"Best 40L in {_fmt_ms(sprint_ms)}" if sf_earned else "Complete a 40-line Sprint run",
        criteria="Complete a 40-line Sprint run",
    )

    # 2. Sub-60 Sprinter
    s60_earned = sprint_ms is not None and sprint_ms < 60_000
    if s60_earned:
        s60_progress = 1.0
        s60_detail = f"Cleared 40 lines in {_fmt_ms(sprint_ms)}"
    elif sprint_ms is not None:
        s60_progress = round(min(0.99, 60_000 / sprint_ms), 4)
        s60_detail = f"Best 40L: {_fmt_ms(sprint_ms)} (goal < 1:00.00)"
    else:
        s60_progress = 0.0
        s60_detail = "Clear 40 lines under 1:00.00"
    add(
        medal_id="sub-60-sprinter",
        label="Sub-60 Sprinter",
        game="rstris",
        earned=s60_earned,
        tier="gold",
        next_tier=None if s60_earned else "gold",
        current=sprint_ms or 0,
        target=60_000,
        unit="ms",
        progress=s60_progress,
        detail=s60_detail,
        criteria="Clear 40 lines under 60.00s",
    )

    # 3. Marathon Master
    marathon = standings.get("marathon") or {}
    m_score = _safe_nonneg_int(marathon.get("best_score"))
    m_level = _safe_nonneg_int(marathon.get("best_level"))
    mm_earned = m_score >= 100_000 or m_level >= 10
    mm_tier = "gold" if m_score >= 250_000 else ("silver" if mm_earned else None)
    mm_next = None if mm_tier == "gold" else ("gold" if mm_earned else "silver")
    if mm_tier == "gold":
        mm_cur, mm_tgt, mm_unit, mm_prog = m_score, 250_000, "pts", 1.0
    elif mm_earned:
        mm_cur, mm_tgt, mm_unit, mm_prog = m_score, 250_000, "pts", _medal_ratio(m_score, 250_000)
    elif m_level / 10.0 > m_score / 100_000.0:
        mm_cur, mm_tgt, mm_unit, mm_prog = m_level, 10, "level", _medal_ratio(m_level, 10)
    else:
        mm_cur, mm_tgt, mm_unit, mm_prog = m_score, 100_000, "pts", _medal_ratio(m_score, 100_000)
    mm_detail = (
        (f"Best score {m_score:,}" if m_score else f"Reached Level {m_level}")
        if mm_earned
        else "Score 100,000+ or reach Level 10 in Marathon"
    )
    add(
        medal_id="marathon-master",
        label="Marathon Master",
        game="rstris",
        earned=mm_earned,
        tier=mm_tier,
        next_tier=mm_next,
        current=mm_cur,
        target=mm_tgt,
        unit=mm_unit,
        progress=mm_prog,
        detail=mm_detail,
        criteria="Score 100,000+ (Gold: 250,000+) or reach Level 10 in Marathon",
    )

    # 4. Battle Contender
    battle = standings.get("battle") or {}
    b_rank = _safe_nonneg_int(battle.get("rank"))
    b_runs = _safe_nonneg_int(battle.get("runs_recorded"))
    bc_earned = b_rank >= 5 or b_runs >= 5
    bc_tier = "gold" if b_rank >= 15 else ("silver" if bc_earned else None)
    bc_next = None if bc_tier == "gold" else ("gold" if bc_earned else "silver")
    if bc_tier == "gold":
        bc_cur, bc_tgt, bc_unit, bc_prog = b_rank, 15, "rank", 1.0
    elif bc_earned:
        bc_cur, bc_tgt, bc_unit, bc_prog = b_rank, 15, "rank", _medal_ratio(b_rank, 15)
    elif b_runs >= b_rank:
        bc_cur, bc_tgt, bc_unit, bc_prog = b_runs, 5, "matches", _medal_ratio(b_runs, 5)
    else:
        bc_cur, bc_tgt, bc_unit, bc_prog = b_rank, 5, "rank", _medal_ratio(b_rank, 5)
    bc_detail = (
        (f"Battle 2P Rank {b_rank}" if b_rank else f"{b_runs} Battle matches")
        if bc_earned
        else "Reach Battle Rank 5 or play 5 Battle matches"
    )
    add(
        medal_id="battle-contender",
        label="Battle Contender",
        game="rstris",
        earned=bc_earned,
        tier=bc_tier,
        next_tier=bc_next,
        current=bc_cur,
        target=bc_tgt,
        unit=bc_unit,
        progress=bc_prog,
        detail=bc_detail,
        criteria="Reach Battle Rank 5 (Gold: Rank 15) or play 5 Battle matches",
    )

    # 5. Zombie Survivor
    zm = games_by_id.get("bo1-zm") or {}
    zm_round = _safe_nonneg_int((zm.get("bests") or {}).get("round"))
    zs_earned = zm_round >= 10
    zs_tier = "gold" if zm_round >= 20 else ("silver" if zs_earned else None)
    zs_next = None if zs_tier == "gold" else ("gold" if zs_earned else "silver")
    zs_tgt = 20 if zs_earned else 10
    add(
        medal_id="zombie-survivor",
        label="Zombie Survivor",
        game="bo1-zm",
        earned=zs_earned,
        tier=zs_tier,
        next_tier=zs_next,
        current=zm_round,
        target=zs_tgt,
        unit="round",
        progress=1.0 if zs_tier == "gold" else _medal_ratio(zm_round, zs_tgt),
        detail=f"Survived to Round {zm_round}" if zs_earned else "Survive to Round 10 in Zombies",
        criteria="Survive to Round 10 (Gold: Round 20) in Zombies",
    )

    # 6. Zombie Slayer
    zm_kills = _safe_nonneg_int(zm.get("kills"))
    zsl_earned = zm_kills >= 250
    zsl_tier = "gold" if zm_kills >= 1000 else ("silver" if zsl_earned else None)
    zsl_next = None if zsl_tier == "gold" else ("gold" if zsl_earned else "silver")
    zsl_tgt = 1000 if zsl_earned else 250
    add(
        medal_id="zombie-slayer",
        label="Zombie Slayer",
        game="bo1-zm",
        earned=zsl_earned,
        tier=zsl_tier,
        next_tier=zsl_next,
        current=zm_kills,
        target=zsl_tgt,
        unit="kills",
        progress=1.0 if zsl_tier == "gold" else _medal_ratio(zm_kills, zsl_tgt),
        detail=f"{zm_kills:,} zombies eliminated" if zsl_earned else "Eliminate 250 zombies",
        criteria="Eliminate 250 zombies (Gold: 1,000)",
    )

    # 7. Prestige Operator
    bo1 = games_by_id.get("bo1") or {}
    bo1_rec = bo1.get("combat_record") or {}
    bo1_prestige = _safe_nonneg_int(bo1_rec.get("prestige"))
    po_earned = bo1_prestige >= 1
    add(
        medal_id="prestige-operator",
        label="Prestige Operator",
        game="bo1",
        earned=po_earned,
        tier="gold",
        next_tier=None if po_earned else "gold",
        current=bo1_prestige,
        target=1,
        unit="prestige",
        progress=1.0 if po_earned else 0.0,
        detail=f"Prestige {bo1_prestige} in Black Ops" if po_earned else "Reach Prestige 1 in Black Ops Multiplayer",
        criteria="Reach Prestige 1 in Black Ops Multiplayer",
    )

    # 8. Black Ops Veteran
    bo1_level = _safe_nonneg_int(bo1_rec.get("level"))
    bo1_matches = _safe_nonneg_int(bo1.get("matches"))
    bv_earned = bo1_level >= 10 or bo1_matches >= 5
    if bo1_level >= 10 or (not bv_earned and bo1_level / 10.0 >= bo1_matches / 5.0):
        bv_cur, bv_tgt, bv_unit = bo1_level, 10, "level"
    else:
        bv_cur, bv_tgt, bv_unit = bo1_matches, 5, "matches"
    bv_detail = (
        (f"Level {bo1_level} in Black Ops" if bo1_level >= 10 else f"{bo1_matches} MP matches")
        if bv_earned
        else "Reach Level 10 or play 5 Black Ops MP matches"
    )
    add(
        medal_id="bo1-veteran",
        label="Black Ops Veteran",
        game="bo1",
        earned=bv_earned,
        tier="silver",
        next_tier=None if bv_earned else "silver",
        current=bv_cur,
        target=bv_tgt,
        unit=bv_unit,
        progress=1.0 if bv_earned else max(_medal_ratio(bo1_level, 10), _medal_ratio(bo1_matches, 5)),
        detail=bv_detail,
        criteria="Reach Level 10 or play 5 Black Ops Multiplayer matches",
    )

    # 9. MW3 Arsenal (hidden unless the player has existing MW2/MW3 results)
    if include_mw3:
        mw2 = games_by_id.get("mw2") or {}
        mw3_rec = mw2.get("combat_record") or {}
        mw3_level = _safe_nonneg_int(mw3_rec.get("level"))
        mw2_matches = _safe_nonneg_int(mw2.get("matches"))
        mw_earned = mw3_level >= 8 or mw2_matches >= 5
        mw_tier = "gold" if mw3_level >= 8 else ("silver" if mw_earned else None)
        mw_next = None if mw_tier == "gold" else ("gold" if mw_earned else "silver")
        if mw_tier == "gold":
            mw_cur, mw_tgt, mw_unit, mw_prog = mw3_level, 8, "level", 1.0
        elif mw_earned:
            mw_cur, mw_tgt, mw_unit, mw_prog = mw3_level, 8, "level", _medal_ratio(mw3_level, 8)
        elif mw3_level / 8.0 >= mw2_matches / 5.0:
            mw_cur, mw_tgt, mw_unit, mw_prog = mw3_level, 8, "level", _medal_ratio(mw3_level, 8)
        else:
            mw_cur, mw_tgt, mw_unit, mw_prog = mw2_matches, 5, "matches", _medal_ratio(mw2_matches, 5)
        mw_detail = (
            ("Full MW3 weapon arsenal unlocked" if mw3_level >= 8 else f"{mw2_matches} MW3 matches")
            if mw_earned
            else "Play 5 MW3 matches or reach Level 8"
        )
        add(
            medal_id="mw3-arsenal",
            label="MW3 Arsenal",
            game="mw2",
            earned=mw_earned,
            tier=mw_tier,
            next_tier=mw_next,
            current=mw_cur,
            target=mw_tgt,
            unit=mw_unit,
            progress=mw_prog,
            detail=mw_detail,
            criteria="Play 5 MW3 matches (Gold: unlock full arsenal at Level 8)",
        )

    # 10. Halo Spartan
    halo = games_by_id.get("halo-ce") or {}
    halo_matches = _safe_nonneg_int(halo.get("matches"))
    halo_kills = _safe_nonneg_int(halo.get("kills"))
    hs_earned = halo_matches >= 3 or halo_kills >= 50
    if halo_kills >= 50 or (not hs_earned and halo_kills / 50.0 > halo_matches / 3.0):
        hs_cur, hs_tgt, hs_unit = halo_kills, 50, "kills"
    else:
        hs_cur, hs_tgt, hs_unit = halo_matches, 3, "matches"
    hs_detail = (
        (f"{halo_kills:,} Halo kills" if halo_kills >= 50 else f"{halo_matches} Halo matches")
        if hs_earned
        else "Play 3 Halo matches or score 50 Halo kills"
    )
    add(
        medal_id="halo-spartan",
        label="Halo Spartan",
        game="halo-ce",
        earned=hs_earned,
        tier="silver",
        next_tier=None if hs_earned else "silver",
        current=hs_cur,
        target=hs_tgt,
        unit=hs_unit,
        progress=1.0 if hs_earned else max(_medal_ratio(halo_matches, 3), _medal_ratio(halo_kills, 50)),
        detail=hs_detail,
        criteria="Play 3 Halo matches or score 50 Halo kills",
    )

    # 11. Battlefront Commander
    openbf = games_by_id.get("openbf") or {}
    bf_matches = _safe_nonneg_int(openbf.get("matches"))
    bf_won = _safe_nonneg_int(openbf.get("won"))
    bf_earned = bf_matches >= 3 or bf_won >= 1
    if bf_won >= 1:
        bf_cur, bf_tgt, bf_unit = bf_won, 1, "wins"
    else:
        bf_cur, bf_tgt, bf_unit = bf_matches, 3, "matches"
    bf_detail = (
        (f"{bf_won} Battlefront victories" if bf_won >= 1 else f"{bf_matches} Battlefront battles")
        if bf_earned
        else "Win a Battlefront battle or play 3 matches"
    )
    add(
        medal_id="battlefront-commander",
        label="Battlefront Commander",
        game="openbf",
        earned=bf_earned,
        tier="silver",
        next_tier=None if bf_earned else "silver",
        current=bf_cur,
        target=bf_tgt,
        unit=bf_unit,
        progress=1.0 if bf_earned else max(_medal_ratio(bf_matches, 3), _medal_ratio(bf_won, 1)),
        detail=bf_detail,
        criteria="Win a Battlefront battle or play 3 matches",
    )

    # 12. Sharpshooter
    total_kills = _safe_nonneg_int(career.get("total_kills"))
    sh_earned = total_kills >= 100
    sh_tier = "gold" if total_kills >= 1000 else ("silver" if sh_earned else None)
    sh_next = None if sh_tier == "gold" else ("gold" if sh_earned else "silver")
    sh_tgt = 1000 if sh_earned else 100
    add(
        medal_id="sharpshooter",
        label="Sharpshooter",
        game="arcade",
        earned=sh_earned,
        tier=sh_tier,
        next_tier=sh_next,
        current=total_kills,
        target=sh_tgt,
        unit="kills",
        progress=1.0 if sh_tier == "gold" else _medal_ratio(total_kills, sh_tgt),
        detail=f"{total_kills:,} career eliminations" if sh_earned else "Score 100 career eliminations",
        criteria="Score 100 career eliminations (Gold: 1,000)",
    )

    # 13. Multi-Game Regular
    games_played = _safe_nonneg_int(career.get("games_played"))
    mg_earned = games_played >= 3
    mg_tier = "gold" if games_played >= 5 else ("silver" if mg_earned else None)
    mg_next = None if mg_tier == "gold" else ("gold" if mg_earned else "silver")
    mg_tgt = 5 if mg_earned else 3
    add(
        medal_id="multi-game-regular",
        label="Multi-Game Regular",
        game="arcade",
        earned=mg_earned,
        tier=mg_tier,
        next_tier=mg_next,
        current=games_played,
        target=mg_tgt,
        unit="games",
        progress=1.0 if mg_tier == "gold" else _medal_ratio(games_played, mg_tgt),
        detail=f"Active across {games_played} Arcade titles" if mg_earned else "Play 3 Arcade titles",
        criteria="Play 3 Arcade titles (Gold: 5 titles)",
    )

    # 14. Handheld Trainer (own profile only; omitted for peers or when handhelds are unavailable)
    if include_handhelds and isinstance(handhelds, dict):
        trainers = [g["trainer"] for g in handhelds.get("games", []) if g.get("trainer")]
        hh_play_ms = _safe_nonneg_int(handhelds.get("total_play_ms"))
        ht_earned = bool(trainers) or hh_play_ms >= 30 * 60 * 1000
        ht_detail = (
            (f"Trainer {trainers[0]}" if trainers else f"{hh_play_ms // 60_000}m on handhelds")
            if ht_earned
            else "Sync a trainer save or play 30m on handhelds"
        )
        add(
            medal_id="handheld-trainer",
            label="Handheld Trainer",
            game="handhelds",
            earned=ht_earned,
            tier="bronze",
            next_tier=None if ht_earned else "bronze",
            current=hh_play_ms // 60_000,
            target=30,
            unit="min",
            progress=1.0 if ht_earned else _medal_ratio(hh_play_ms, 30 * 60 * 1000),
            detail=ht_detail,
            criteria="Sync a trainer save or play 30m on handhelds",
        )

    # 15. Beta Pioneer
    mc = worlds.get("minecraft") or {}
    mc_linked = bool(mc.get("linked"))
    add(
        medal_id="beta-pioneer",
        label="Beta Pioneer",
        game="minecraft",
        earned=mc_linked,
        tier="bronze",
        next_tier=None if mc_linked else "bronze",
        current=1 if mc_linked else 0,
        target=1,
        unit="account",
        progress=1.0 if mc_linked else 0.0,
        detail=f"Allowlisted as {mc['username']}" if mc_linked else "Link your Minecraft account to Cozy Beta",
        criteria="Link your Minecraft account to Cozy Beta",
    )

    # 16. Rival Victor
    rival_wins = sum(_safe_nonneg_int(r.get("wins")) for r in rivals)
    rv_earned = rival_wins >= 1
    rv_tier = "gold" if rival_wins >= 10 else ("silver" if rv_earned else None)
    rv_next = None if rv_tier == "gold" else ("gold" if rv_earned else "silver")
    rv_tgt = 10 if rv_earned else 1
    add(
        medal_id="rival-victor",
        label="Rival Victor",
        game="rstris",
        earned=rv_earned,
        tier=rv_tier,
        next_tier=rv_next,
        current=rival_wins,
        target=rv_tgt,
        unit="wins",
        progress=1.0 if rv_tier == "gold" else _medal_ratio(rival_wins, rv_tgt),
        detail=(
            f"{rival_wins} head-to-head {'win' if rival_wins == 1 else 'wins'}"
            if rv_earned
            else "Win a head-to-head Battle match"
        ),
        criteria="Win a head-to-head Battle match (Gold: 10 wins)",
    )

    return items


def _compute_medals(
    games_by_id: dict[str, dict[str, Any]],
    career: dict[str, Any],
    standings: dict[str, dict[str, Any]],
    rivals: list[dict[str, Any]],
    handhelds: dict[str, Any] | None,
    worlds: dict[str, Any],
    *,
    include_handhelds: bool = True,
    include_mw3: bool = True,
) -> list[dict[str, str]]:
    progress = _compute_medal_progress(
        games_by_id,
        career,
        standings,
        rivals,
        handhelds,
        worlds,
        include_handhelds=include_handhelds,
        include_mw3=include_mw3,
    )
    return [
        {
            "id": item["id"],
            "label": item["label"],
            "detail": item["detail"],
            "game": item["game"],
            "tier": item["tier"],
        }
        for item in progress
        if item["earned"]
    ]


def _career_level(xp: int) -> int:
    return min(99, (1 + math.isqrt(1 + 4 * (max(0, xp) // 250))) // 2)


PARSED_PROGRESS_CACHE_TTL_SECONDS = 60.0
PARSED_PROGRESS_CACHE_MAX_ENTRIES = 256
_PARSED_PROGRESS_LOCK = threading.Lock()
_PARSED_PROGRESS_WEAK: weakref.WeakKeyDictionary[Any, dict[tuple[str, str, int], tuple[float, Any]]] = (
    weakref.WeakKeyDictionary()
)


def _safe_parsed_progress(web_profiles, user_id: str, game: str, parser) -> dict[str, Any] | None:
    """Fetch and parse a read-only combat record with a 60s `(user_id, game, rev)` cache.

    Storage errors propagate so callers can log and mark the section unavailable rather than zero.
    """
    if web_profiles is None:
        return None
    doc = web_profiles.get(user_id, game)
    if not isinstance(doc, dict):
        return None
    rev = _safe_optional_pos_int(doc.get("rev"))
    if rev is None:
        return parser(doc.get("files"))
    cache_key = (str(user_id), str(game), rev)
    now = time.monotonic()
    with _PARSED_PROGRESS_LOCK:
        try:
            store_cache = _PARSED_PROGRESS_WEAK.get(web_profiles)
        except TypeError:
            store_cache = None
        if store_cache is not None:
            cached = store_cache.get(cache_key)
            if cached is not None and cached[0] > now:
                return cached[1]
    parsed = parser(doc.get("files"))
    with _PARSED_PROGRESS_LOCK:
        try:
            store_cache = _PARSED_PROGRESS_WEAK.get(web_profiles)
            if store_cache is None:
                store_cache = {}
                _PARSED_PROGRESS_WEAK[web_profiles] = store_cache
            if len(store_cache) >= PARSED_PROGRESS_CACHE_MAX_ENTRIES:
                expired = [k for k, (exp, _) in store_cache.items() if exp <= now]
                for k in expired:
                    store_cache.pop(k, None)
                if len(store_cache) >= PARSED_PROGRESS_CACHE_MAX_ENTRIES:
                    oldest_key = min(store_cache.items(), key=lambda item: item[1][0])[0]
                    store_cache.pop(oldest_key, None)
            store_cache[cache_key] = (now + PARSED_PROGRESS_CACHE_TTL_SECONDS, parsed)
        except TypeError:
            pass
    return parsed


def _fetch_campaign_rows(client, user_id: str, games: list[str]) -> list[dict[str, Any]]:
    if client is None or not games:
        return []
    probe = (
        client.table("arcade_match_results")
        .select("game,map,result")
        .eq("user_id", user_id)
        .eq("mode", "campaign")
        .in_("game", games)
    )
    if not hasattr(probe, "range"):
        return probe.execute().data or []
    out: list[dict[str, Any]] = []
    offset = 0
    while True:
        q = (
            client.table("arcade_match_results")
            .select("game,map,result")
            .eq("user_id", user_id)
            .eq("mode", "campaign")
            .in_("game", games)
        )
        if hasattr(q, "order"):
            q = q.order("id")
        page = q.range(offset, offset + PLAYERS_PAGE_SIZE - 1).execute().data or []
        out.extend(page)
        if len(page) < PLAYERS_PAGE_SIZE:
            break
        offset += PLAYERS_PAGE_SIZE
    return out


def _openbf_campaign_progress(rows: list[dict[str, Any]]) -> dict[str, Any]:
    played_set: set[str] = set()
    completed_set: set[str] = set()
    for row in rows:
        if row.get("game") != "openbf":
            continue
        mode = row.get("mode", "campaign")
        if mode != "campaign":
            continue
        mid = row.get("map")
        if mid in _OPENBF_STORY_SET:
            played_set.add(mid)
            if row.get("result") == "won":
                completed_set.add(mid)

    completed = [mid for mid in OPENBF_STORY_MISSIONS if mid in completed_set]
    played = [mid for mid in OPENBF_STORY_MISSIONS if mid in played_set]

    training = OPENBF_STORY_MISSIONS[0]
    first_mission = OPENBF_STORY_MISSIONS[1]
    furthest = max((i for i, mid in enumerate(OPENBF_STORY_MISSIONS) if mid in completed_set), default=-1)
    if furthest < 0:
        next_id = first_mission if any(mid != training for mid in played_set) else training
    elif furthest + 1 < len(OPENBF_STORY_MISSIONS):
        next_id = OPENBF_STORY_MISSIONS[furthest + 1]
    else:
        next_id = next((mid for mid in OPENBF_STORY_MISSIONS[1:] if mid not in completed_set), None)

    return {
        "completed": completed,
        "played": played,
        "completed_count": len(completed),
        "total": len(OPENBF_STORY_MISSIONS),
        "next_id": next_id,
    }


def _halo_campaign_missions(rows: list[dict[str, Any]]) -> list[str]:
    done: set[str] = set()
    for row in rows:
        if row.get("game") != "halo-ce":
            continue
        mode = row.get("mode", "campaign")
        if mode != "campaign":
            continue
        mid = row.get("map")
        if mid in _HALO_CAMPAIGN_SET and row.get("result") != "lost":
            done.add(mid)
    return [mid for mid in HALO_CAMPAIGN_MISSIONS if mid in done]


def _parse_utc_date(value: Any) -> date | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        if not math.isfinite(value) or value <= 0:
            return None
        ts = value / 1000.0 if value > 10_000_000_000 else float(value)
        try:
            return datetime.fromtimestamp(ts, tz=timezone.utc).date()
        except (OverflowError, OSError, ValueError):
            return None
    if isinstance(value, str):
        raw = value.strip()
        if not raw:
            return None
        if raw.endswith("Z"):
            raw = raw[:-1] + "+00:00"
        try:
            dt = datetime.fromisoformat(raw)
        except ValueError:
            return None
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).date()
    return None


def _fetch_activity_matches(
    client,
    target_id: str,
    cutoff_iso: str,
    fallback_recent: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    if client is None:
        return fallback_recent
    query = (
        client.table("arcade_match_results")
        .select("game,mode,ended_at")
        .eq("user_id", target_id)
    )
    if not hasattr(query, "gte"):
        return fallback_recent
    return query.gte("ended_at", cutoff_iso).limit(ACTIVITY_QUERY_LIMIT).execute().data or []


def _fetch_activity_runs(
    client,
    target_id: str,
    cutoff_epoch: int,
    fallback_runs: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    if client is None:
        return fallback_runs
    query = (
        client.table("arcade_runs")
        .select("game,started_at")
        .eq("user_id", target_id)
        .eq("has_record", True)
    )
    if not hasattr(query, "gte"):
        return fallback_runs
    return query.gte("started_at", cutoff_epoch).limit(ACTIVITY_QUERY_LIMIT).execute().data or []


def _build_activity_summary(
    match_rows: list[dict[str, Any]],
    run_rows: list[dict[str, Any]],
    *,
    now: datetime | None = None,
) -> dict[str, Any]:
    from . import matches as m

    current = now or datetime.now(timezone.utc)
    today = current.astimezone(timezone.utc).date()
    start_day = today - timedelta(days=ACTIVITY_WINDOW_DAYS - 1)
    bucket_counts: dict[date, dict[str, int]] = {
        start_day + timedelta(days=offset): {}
        for offset in range(ACTIVITY_WINDOW_DAYS)
    }

    for row in match_rows:
        game = row.get("game")
        mode = row.get("mode")
        if game not in m.GAMES or not isinstance(mode, str):
            continue
        day = _parse_utc_date(row.get("ended_at"))
        if day is None or day not in bucket_counts:
            continue
        try:
            title_id = m.title_for(game, mode).id
        except StopIteration:
            continue
        per_game = bucket_counts[day]
        per_game[title_id] = per_game.get(title_id, 0) + 1

    for row in run_rows:
        day = _parse_utc_date(row.get("started_at"))
        if day is None or day not in bucket_counts:
            continue
        per_game = bucket_counts[day]
        per_game["rstris"] = per_game.get("rstris", 0) + 1

    days: list[dict[str, Any]] = []
    counts_seq: list[int] = []
    for offset in range(ACTIVITY_WINDOW_DAYS):
        day = start_day + timedelta(days=offset)
        per_game = bucket_counts[day]
        count = sum(per_game.values())
        counts_seq.append(count)
        entry: dict[str, Any] = {"date": day.isoformat(), "count": count}
        if count > 0:
            entry["top_game"] = min(per_game.items(), key=lambda kv: (-kv[1], kv[0]))[0]
        days.append(entry)

    total_sessions = sum(counts_seq)
    active_days = sum(1 for c in counts_seq if c > 0)

    longest_streak = 0
    running = 0
    for c in counts_seq:
        if c > 0:
            running += 1
            if running > longest_streak:
                longest_streak = running
        else:
            running = 0

    current_streak = 0
    idx = len(counts_seq) - 1
    if idx >= 0 and counts_seq[idx] == 0 and idx > 0 and counts_seq[idx - 1] > 0:
        idx -= 1
    while idx >= 0 and counts_seq[idx] > 0:
        current_streak += 1
        idx -= 1

    return {
        "window_days": ACTIVITY_WINDOW_DAYS,
        "total_sessions": total_sessions,
        "active_days": active_days,
        "current_streak_days": current_streak,
        "longest_streak_days": longest_streak,
        "days": days,
    }


def _compute_career_snapshot(
    games: list[dict[str, Any]],
    standings: dict[str, dict[str, Any]],
    tetris_runs_count: int,
    has_tetris_runs: bool,
) -> dict[str, Any]:
    shooter_matches = 0
    shooter_wins = 0
    shooter_kills = 0
    shooter_deaths = 0
    shooter_seconds = 0
    games_played = 0
    career_xp = 0

    for g in games:
        rec = g.get("combat_record")
        g_matches = _safe_nonneg_int(g.get("matches"))
        g_wins = _safe_nonneg_int(g.get("won"))
        g_kills = _safe_nonneg_int(g.get("kills"))
        g_deaths = _safe_nonneg_int(g.get("deaths"))
        if g["id"] == "bo1" and rec:
            rec_matches = rec["wins"] + rec["losses"] + rec["ties"]
            g_matches = max(g_matches, rec_matches)
            g_wins = max(g_wins, rec["wins"])
            g_kills = max(g_kills, rec["kills"])
            g_deaths = max(g_deaths, rec["deaths"])
            career_xp += rec["xp"]
        elif g["id"] == "mw2" and rec:
            career_xp += rec["xp"]
        elif g.get("rank") is not None:
            career_xp += _safe_nonneg_int(g["rank"].get("xp"))

        shooter_matches += g_matches
        shooter_wins += g_wins
        shooter_kills += g_kills
        shooter_deaths += g_deaths
        shooter_seconds += _safe_nonneg_int(g.get("seconds"))
        if g_matches > 0 or rec is not None:
            games_played += 1

    tetris_played = bool(standings) or has_tetris_runs
    if tetris_played:
        games_played += 1
        career_xp += tetris_runs_count * 50

    mw2_played = any(
        g["id"] == "mw2" and (_safe_nonneg_int(g.get("matches")) > 0 or g.get("combat_record") is not None)
        for g in games
    )

    return {
        "arcade_level": _career_level(career_xp),
        "total_matches": shooter_matches + tetris_runs_count,
        "total_wins": shooter_wins,
        "total_kills": shooter_kills,
        "total_deaths": shooter_deaths,
        "total_seconds": shooter_seconds,
        "games_played": games_played,
        "games_total": GAMES_TOTAL + (1 if mw2_played else 0),
    }


def _build_vs_me(
    *,
    h2h: dict[str, Any] | None,
    target_games_by_id: dict[str, dict[str, Any]],
    target_standings: dict[str, dict[str, Any]],
    target_tetris_played: bool,
    target_career: dict[str, Any],
    viewer_totals: list[dict[str, Any]],
    viewer_standings: dict[str, dict[str, Any]],
    viewer_bo1_record: dict[str, Any] | None,
    viewer_mw3_record: dict[str, Any] | None,
    viewer_campaign_rows: list[dict[str, Any]],
) -> dict[str, Any]:
    from . import matches as m

    viewer_games: list[dict[str, Any]] = []
    for title in m.TITLES:
        base = m.summarize(title, viewer_totals)
        combat_record = None
        if title.id == "bo1":
            combat_record = viewer_bo1_record
            if combat_record is not None and base["rank"] is None:
                base["rank"] = {
                    "level": combat_record["level"],
                    "prestige": combat_record["prestige"],
                    "xp": combat_record["xp"],
                    "kills": combat_record["kills"],
                    "deaths": combat_record["deaths"],
                }
        elif title.id == "mw2":
            combat_record = viewer_mw3_record
            if combat_record is not None and base["rank"] is None:
                base["rank"] = {
                    "level": combat_record["level"],
                    "prestige": 0,
                    "xp": combat_record["xp"],
                    "kills": base["kills"],
                    "deaths": base["deaths"],
                }
        entry: dict[str, Any] = {**base, "combat_record": combat_record}
        if title.id == "openbf":
            entry["campaign"] = _openbf_campaign_progress(viewer_campaign_rows)
        elif title.id == "halo-ce":
            entry["campaign_missions"] = _halo_campaign_missions(viewer_campaign_rows)
        viewer_games.append(entry)

    viewer_games_by_id = {g["id"]: g for g in viewer_games}
    viewer_tetris_runs = sum(
        _safe_nonneg_int(s.get("runs_recorded"))
        for s in viewer_standings.values()
        if isinstance(s, dict)
    )
    viewer_tetris_played = bool(viewer_standings)
    viewer_career = _compute_career_snapshot(
        viewer_games,
        viewer_standings,
        viewer_tetris_runs,
        viewer_tetris_played,
    )

    def _is_played(g: dict[str, Any]) -> bool:
        return _safe_nonneg_int(g.get("matches")) > 0 or g.get("combat_record") is not None

    shared_game_ids: set[str] = set()
    for title in m.TITLES:
        if _is_played(target_games_by_id[title.id]) and _is_played(viewer_games_by_id[title.id]):
            shared_game_ids.add(title.id)
    if target_tetris_played and viewer_tetris_played:
        shared_game_ids.add("rstris")

    metrics: list[dict[str, Any]] = []

    def add_metric(
        *,
        game: str,
        metric_id: str,
        label: str,
        my_val: int | float,
        their_val: int | float,
        my_display: str,
        their_display: str,
        unit: str,
        lower_is_better: bool = False,
    ) -> None:
        if my_val == their_val:
            leader = "tie"
        elif lower_is_better:
            leader = "me" if my_val < their_val else "them"
        else:
            leader = "me" if my_val > their_val else "them"
        metrics.append({
            "game": game,
            "id": metric_id,
            "label": label,
            "my_value": my_val,
            "their_value": their_val,
            "my_display": my_display,
            "their_display": their_display,
            "unit": unit,
            "lower_is_better": lower_is_better,
            "leader": leader,
        })

    # Zombies best round
    t_zm = target_games_by_id.get("bo1-zm") or {}
    v_zm = viewer_games_by_id.get("bo1-zm") or {}
    t_round = _safe_optional_pos_int((t_zm.get("bests") or {}).get("round"))
    v_round = _safe_optional_pos_int((v_zm.get("bests") or {}).get("round"))
    if t_round is not None and v_round is not None:
        add_metric(
            game="bo1-zm",
            metric_id="bo1-zm:round",
            label="Zombies Best Round",
            my_val=v_round,
            their_val=t_round,
            my_display=f"Round {v_round}",
            their_display=f"Round {t_round}",
            unit="round",
        )

    # BO1 MP level & K/D
    t_bo1 = target_games_by_id.get("bo1") or {}
    v_bo1 = viewer_games_by_id.get("bo1") or {}
    t_bo1_rec = t_bo1.get("combat_record") or t_bo1.get("rank")
    v_bo1_rec = v_bo1.get("combat_record") or v_bo1.get("rank")
    if isinstance(t_bo1_rec, dict) and isinstance(v_bo1_rec, dict):
        t_lv = _safe_optional_pos_int(t_bo1_rec.get("level"))
        v_lv = _safe_optional_pos_int(v_bo1_rec.get("level"))
        if t_lv is not None and v_lv is not None:
            t_p = _safe_nonneg_int(t_bo1_rec.get("prestige"))
            v_p = _safe_nonneg_int(v_bo1_rec.get("prestige"))
            add_metric(
                game="bo1",
                metric_id="bo1:level",
                label="Black Ops Level",
                my_val=v_p * BO1_MAX_LEVEL + v_lv,
                their_val=t_p * BO1_MAX_LEVEL + t_lv,
                my_display=f"P{v_p} · Lv {v_lv}" if v_p else f"Lv {v_lv}",
                their_display=f"P{t_p} · Lv {t_lv}" if t_p else f"Lv {t_lv}",
                unit="level",
            )

    def _bo1_kd(g: dict[str, Any]) -> float | None:
        rec = g.get("combat_record") or {}
        kills = max(_safe_nonneg_int(g.get("kills")), _safe_nonneg_int(rec.get("kills")))
        deaths = max(_safe_nonneg_int(g.get("deaths")), _safe_nonneg_int(rec.get("deaths")))
        if kills == 0 and deaths == 0:
            return None
        return round(kills / max(1, deaths), 2)

    t_kd = _bo1_kd(t_bo1)
    v_kd = _bo1_kd(v_bo1)
    if t_kd is not None and v_kd is not None:
        add_metric(
            game="bo1",
            metric_id="bo1:kd",
            label="Black Ops K/D",
            my_val=v_kd,
            their_val=t_kd,
            my_display=f"{v_kd:.2f}",
            their_display=f"{t_kd:.2f}",
            unit="kd",
        )

    # MW3 level
    t_mw2 = target_games_by_id.get("mw2") or {}
    v_mw2 = viewer_games_by_id.get("mw2") or {}
    t_mw_rec = t_mw2.get("combat_record") or t_mw2.get("rank")
    v_mw_rec = v_mw2.get("combat_record") or v_mw2.get("rank")
    if isinstance(t_mw_rec, dict) and isinstance(v_mw_rec, dict):
        t_mlv = _safe_optional_pos_int(t_mw_rec.get("level"))
        v_mlv = _safe_optional_pos_int(v_mw_rec.get("level"))
        if t_mlv is not None and v_mlv is not None:
            add_metric(
                game="mw2",
                metric_id="mw2:level",
                label="MW3 Level",
                my_val=v_mlv,
                their_val=t_mlv,
                my_display=f"Lv {v_mlv}",
                their_display=f"Lv {t_mlv}",
                unit="level",
            )

    def _win_rate(g: dict[str, Any]) -> float | None:
        won = _safe_nonneg_int(g.get("won"))
        lost = _safe_nonneg_int(g.get("lost"))
        drawn = _safe_nonneg_int(g.get("drawn"))
        total = won + lost + drawn
        if total <= 0:
            return None
        return round((won / total) * 100.0, 1)

    # Halo campaign & WR
    t_halo = target_games_by_id.get("halo-ce") or {}
    v_halo = viewer_games_by_id.get("halo-ce") or {}
    t_halo_camp = len(t_halo.get("campaign_missions") or [])
    v_halo_camp = len(v_halo.get("campaign_missions") or [])
    if t_halo_camp > 0 and v_halo_camp > 0:
        add_metric(
            game="halo-ce",
            metric_id="halo-ce:campaign",
            label="Halo Campaign",
            my_val=v_halo_camp,
            their_val=t_halo_camp,
            my_display=f"{v_halo_camp}/{len(HALO_CAMPAIGN_MISSIONS)}",
            their_display=f"{t_halo_camp}/{len(HALO_CAMPAIGN_MISSIONS)}",
            unit="missions",
        )
    t_halo_wr = _win_rate(t_halo)
    v_halo_wr = _win_rate(v_halo)
    if t_halo_wr is not None and v_halo_wr is not None:
        add_metric(
            game="halo-ce",
            metric_id="halo-ce:win_rate",
            label="Halo Win Rate",
            my_val=v_halo_wr,
            their_val=t_halo_wr,
            my_display=f"{round(v_halo_wr)}%",
            their_display=f"{round(t_halo_wr)}%",
            unit="pct",
        )

    # Battlefront story & WR
    t_bf = target_games_by_id.get("openbf") or {}
    v_bf = viewer_games_by_id.get("openbf") or {}
    t_bf_story = _safe_nonneg_int((t_bf.get("campaign") or {}).get("completed_count"))
    v_bf_story = _safe_nonneg_int((v_bf.get("campaign") or {}).get("completed_count"))
    if t_bf_story > 0 and v_bf_story > 0:
        add_metric(
            game="openbf",
            metric_id="openbf:story",
            label="Battlefront Story",
            my_val=v_bf_story,
            their_val=t_bf_story,
            my_display=f"{v_bf_story}/{len(OPENBF_STORY_MISSIONS)}",
            their_display=f"{t_bf_story}/{len(OPENBF_STORY_MISSIONS)}",
            unit="missions",
        )
    t_bf_wr = _win_rate(t_bf)
    v_bf_wr = _win_rate(v_bf)
    if t_bf_wr is not None and v_bf_wr is not None:
        add_metric(
            game="openbf",
            metric_id="openbf:win_rate",
            label="Battlefront Win Rate",
            my_val=v_bf_wr,
            their_val=t_bf_wr,
            my_display=f"{round(v_bf_wr)}%",
            their_display=f"{round(t_bf_wr)}%",
            unit="pct",
        )

    # Tetris Sprint / Marathon / Battle
    t_sprint = _safe_optional_pos_int((target_standings.get("sprint") or {}).get("best_time_ms"))
    v_sprint = _safe_optional_pos_int((viewer_standings.get("sprint") or {}).get("best_time_ms"))
    if t_sprint is not None and v_sprint is not None:
        add_metric(
            game="rstris",
            metric_id="rstris:sprint",
            label="Tetris Sprint 40L",
            my_val=v_sprint,
            their_val=t_sprint,
            my_display=_fmt_ms(v_sprint),
            their_display=_fmt_ms(t_sprint),
            unit="ms",
            lower_is_better=True,
        )

    t_marathon = _safe_optional_pos_int((target_standings.get("marathon") or {}).get("best_score"))
    v_marathon = _safe_optional_pos_int((viewer_standings.get("marathon") or {}).get("best_score"))
    if t_marathon is not None and v_marathon is not None:
        add_metric(
            game="rstris",
            metric_id="rstris:marathon",
            label="Tetris Marathon",
            my_val=v_marathon,
            their_val=t_marathon,
            my_display=f"{v_marathon:,}",
            their_display=f"{t_marathon:,}",
            unit="pts",
        )

    t_battle = _safe_optional_pos_int((target_standings.get("battle") or {}).get("rank"))
    v_battle = _safe_optional_pos_int((viewer_standings.get("battle") or {}).get("rank"))
    if t_battle is not None and v_battle is not None:
        add_metric(
            game="rstris",
            metric_id="rstris:battle",
            label="Tetris Battle Rank",
            my_val=v_battle,
            their_val=t_battle,
            my_display=f"Rank {v_battle}",
            their_display=f"Rank {t_battle}",
            unit="rank",
        )

    my_leads = sum(1 for item in metrics if item["leader"] == "me")
    their_leads = sum(1 for item in metrics if item["leader"] == "them")
    ties = sum(1 for item in metrics if item["leader"] == "tie")

    return {
        "tetris_h2h": h2h,
        "summary": {
            "shared_games": len(shared_game_ids),
            "my_leads": my_leads,
            "their_leads": their_leads,
            "ties": ties,
        },
        "career": {
            "my_level": viewer_career["arcade_level"],
            "their_level": target_career["arcade_level"],
            "my_matches": viewer_career["total_matches"],
            "their_matches": target_career["total_matches"],
            "my_games_played": viewer_career["games_played"],
            "their_games_played": target_career["games_played"],
        },
        "metrics": metrics,
    }


def build_player_passport(
    state,
    web_profiles,
    vault,
    target_user_id: str,
    *,
    viewer_user_id: str | None = None,
) -> dict[str, Any]:
    """Build the complete Arcade Player Passport for `target_user_id`.

    Main reads (profile, commons identity, match totals, standings, runs, recent matches)
    propagate errors so outages never render as an empty profile. Optional sections degrade
    gracefully, log the failure, and record their section key in `unavailable`.
    """
    from . import matches as m

    target_id = str(target_user_id)
    viewer_id = str(viewer_user_id) if viewer_user_id is not None else None
    is_me = viewer_id is None or viewer_id == target_id
    client = getattr(state, "client", None)
    unavailable: list[str] = []

    def _mark_unavailable(section: str, exc: Exception) -> None:
        logger.warning("Arcade passport optional read %s failed: %s", section, type(exc).__name__)
        if section not in unavailable:
            unavailable.append(section)

    def _optional(fut, section: str, default):
        if fut is None:
            return default
        try:
            return fut.result()
        except Exception as exc:
            _mark_unavailable(section, exc)
            return default

    # Main reads: let exceptions propagate so callers surface an error + retry.
    def _get_profile():
        if is_me or not hasattr(state, "profile_readonly"):
            return state.profile(target_id)
        return state.profile_readonly(target_id)

    def _get_commons():
        if not hasattr(state, "commons_profile"):
            return None
        return state.commons_profile(target_id)

    def _get_totals(uid: str):
        return state.match_totals(uid, m.BEST_EXTRAS) or []

    def _get_runs():
        return state.runs(target_id, finished_only=True) or []

    def _get_standings(uid: str):
        return state.standings(uid) or {}

    def _get_display_name():
        return state.display_name(target_id)

    def _get_recent():
        return state.matches(target_id, None, m.RECENT_SHOWN) or []

    # Optional reads: failures are logged and surfaced via `unavailable`.
    def _get_rivals():
        if not hasattr(state, "rivals"):
            return []
        return state.rivals(target_id, MAX_RIVALS) or []

    def _get_h2h():
        if not hasattr(state, "head_to_head_between") or viewer_id is None:
            return None
        return state.head_to_head_between(viewer_id, target_id)

    def _get_bests(game_id: str):
        return state.match_bests(target_id, game_id) or []

    def _get_rank_place(mode: str) -> int | None:
        if not hasattr(state, "leaderboard"):
            return None
        rows = state.leaderboard(mode, target_id, False, 0) or []
        hit = next((r for r in rows if r.get("me")), None)
        if hit is None and len(rows) == 1 and rows[0].get("place") is not None:
            hit = rows[0]
        if hit is not None and hit.get("place") is not None:
            return _safe_optional_pos_int(hit["place"])
        return None

    now_utc = datetime.now(timezone.utc)
    start_day = now_utc.date() - timedelta(days=ACTIVITY_WINDOW_DAYS - 1)
    cutoff_dt = datetime(start_day.year, start_day.month, start_day.day, tzinfo=timezone.utc)
    cutoff_iso = cutoff_dt.isoformat()
    cutoff_epoch = int(cutoff_dt.timestamp())

    with ThreadPoolExecutor(max_workers=6) as pool:
        # Wave 1: independent top-level reads
        f_profile = pool.submit(_get_profile)
        f_cp = pool.submit(_get_commons)
        f_totals = pool.submit(_get_totals, target_id)
        f_runs = pool.submit(_get_runs)
        f_standings = pool.submit(_get_standings, target_id)
        f_bo1 = pool.submit(_safe_parsed_progress, web_profiles, target_id, "bo1", parse_bo1_progress)
        f_mw3 = pool.submit(_safe_parsed_progress, web_profiles, target_id, "mw2", parse_mw3_progress)
        f_rivals = pool.submit(_get_rivals)
        f_handhelds = pool.submit(_handhelds_summary, vault, target_id, is_me=True) if is_me else None

        f_h2h = None
        f_viewer_totals = None
        f_viewer_standings = None
        if not is_me and viewer_id:
            f_h2h = pool.submit(_get_h2h)
            f_viewer_totals = pool.submit(_get_totals, viewer_id)
            f_viewer_standings = pool.submit(_get_standings, viewer_id)

        # Resolve main reads first so errors fail fast and never produce an empty passport.
        profile = f_profile.result()
        cp = f_cp.result()
        totals = f_totals.result()
        runs = f_runs.result()
        standings = f_standings.result()

        # Other members without any saved match or finished Tetris run are not listed or viewable.
        if not is_me and not totals and not standings and not runs:
            raise PlayerInactive("Arcade player not found")

        bo1_record = _optional(f_bo1, "bo1_progress", None)
        mw3_record = _optional(f_mw3, "mw3_progress", None)
        raw_rivals = _optional(f_rivals, "rivals", [])

        handhelds: dict[str, Any] | None = None
        if is_me:
            handhelds = _optional(f_handhelds, "handhelds", None)

        vs_me_core_failed = False
        h2h = None
        viewer_totals: list[dict[str, Any]] = []
        viewer_standings: dict[str, Any] = {}
        if not is_me and viewer_id:
            h2h = _optional(f_h2h, "vs_me", None)
            try:
                viewer_totals = f_viewer_totals.result() if f_viewer_totals is not None else []
                viewer_standings = f_viewer_standings.result() if f_viewer_standings is not None else {}
            except Exception as exc:
                _mark_unavailable("vs_me", exc)
                vs_me_core_failed = True

        settings = profile.get("settings") if isinstance(profile.get("settings"), dict) else {}
        authoritative_nickname = str(profile.get("nickname") or "").strip()
        nickname = authoritative_nickname or str(settings.get("nickname") or "").strip()

        played_shooter_games = {row.get("game") for row in totals if row.get("game") in m.GAMES}
        played_campaign_games = [g for g in ("openbf", "halo-ce") if g in played_shooter_games]
        bo1_mp_played = bo1_record is not None or any(
            row.get("game") == "bo1" and row.get("mode") not in m.ZOMBIES for row in totals
        )
        mw2_played = mw3_record is not None or "mw2" in played_shooter_games

        # Wave 2: gated reads based on Wave 1 results
        f_display_name = pool.submit(_get_display_name) if not authoritative_nickname else None
        f_bests = {game_id: pool.submit(_get_bests, game_id) for game_id in sorted(played_shooter_games)}
        f_recent = pool.submit(_get_recent) if totals else None
        f_campaign = (
            pool.submit(_fetch_campaign_rows, client, target_id, played_campaign_games)
            if played_campaign_games
            else None
        )
        f_ranks = {
            mode: pool.submit(_get_rank_place, mode)
            for mode in ("sprint", "marathon", "battle")
            if mode in standings
        }
        f_act_matches = (
            pool.submit(_fetch_activity_matches, client, target_id, cutoff_iso, [])
            if (is_me and totals and client is not None)
            else None
        )
        f_act_runs = (
            pool.submit(_fetch_activity_runs, client, target_id, cutoff_epoch, runs)
            if (is_me and (standings or runs))
            else None
        )

        # Peer comparison Wave 2: only fetch viewer snapshots for games target actually played
        f_viewer_bo1 = None
        f_viewer_mw3 = None
        f_viewer_campaign = None
        if not is_me and viewer_id and not vs_me_core_failed:
            if bo1_mp_played:
                f_viewer_bo1 = pool.submit(_safe_parsed_progress, web_profiles, viewer_id, "bo1", parse_bo1_progress)
            if mw2_played:
                f_viewer_mw3 = pool.submit(_safe_parsed_progress, web_profiles, viewer_id, "mw2", parse_mw3_progress)
            viewer_played_campaign = [
                g for g in played_campaign_games
                if any(row.get("game") == g for row in viewer_totals)
            ]
            if viewer_played_campaign:
                f_viewer_campaign = pool.submit(_fetch_campaign_rows, client, viewer_id, viewer_played_campaign)

        # Wave 2 main reads
        display_name = f_display_name.result() if f_display_name is not None else None
        raw_recent = f_recent.result() if f_recent is not None else []

        # Wave 2 optional reads
        bests_by_game: dict[str, list[dict[str, Any]]] = {game_id: [] for game_id in m.GAMES}
        for game_id, fut in f_bests.items():
            bests_by_game[game_id] = _optional(fut, "map_bests", [])
        campaign_rows = _optional(f_campaign, "campaign", [])
        tetris_ranks: dict[str, int | None] = {
            mode: (_optional(f_ranks[mode], "tetris_ranks", None) if mode in f_ranks else None)
            for mode in ("sprint", "marathon", "battle")
        }

        activity_failed = False
        act_matches: list[dict[str, Any]] | None = None
        act_runs: list[dict[str, Any]] = []
        if is_me:
            if f_act_matches is not None:
                try:
                    act_matches = f_act_matches.result()
                except Exception as exc:
                    _mark_unavailable("activity", exc)
                    activity_failed = True
            if f_act_runs is not None:
                try:
                    act_runs = f_act_runs.result()
                except Exception as exc:
                    _mark_unavailable("activity", exc)
                    activity_failed = True

        viewer_bo1_record = _optional(f_viewer_bo1, "vs_me", None)
        viewer_mw3_record = _optional(f_viewer_mw3, "vs_me", None)
        viewer_campaign_rows = _optional(f_viewer_campaign, "vs_me", [])

    real_name = str(cp.get("display_name") or "").strip() or None if isinstance(cp, dict) else None
    username = str(cp.get("username") or "").strip() or None if isinstance(cp, dict) else None
    name = display_name or nickname or real_name or username or "Player"

    avatar = profile.get("avatar") or wire.DEFAULT_AVATAR
    char_url = character_url(target_id)
    card = read_profile_card(settings)

    recent: list[dict[str, Any]] = []
    for row in raw_recent:
        if row.get("game") not in m.GAMES:
            continue
        item = m.labelled(row)
        if not is_me:
            item.pop("room", None)
        recent.append(item)

    # Merge campaign rows from DB query with bests_by_game + recent for graceful fallback when mocked
    combined_campaign_rows: list[dict[str, Any]] = [
        {"game": row.get("game"), "mode": "campaign", "map": row.get("map"), "result": row.get("result")}
        for row in campaign_rows
    ]
    for g_id in ("openbf", "halo-ce"):
        for row in bests_by_game.get(g_id, []):
            if row.get("mode") == "campaign":
                combined_campaign_rows.append(row)
    for row in recent:
        if row.get("game") in ("openbf", "halo-ce") and row.get("mode") == "campaign":
            combined_campaign_rows.append(row)

    games: list[dict[str, Any]] = []
    for title in m.TITLES:
        base = m.summarize(title, totals)

        modes_rows = [
            {
                "mode": row["mode"],
                "label": title.modes.get(row["mode"]) or m.pretty(row["mode"]),
                "matches": _safe_nonneg_int(row.get("matches")),
                "won": _safe_nonneg_int(row.get("won")),
                "kills": row.get("kills"),
            }
            for row in totals
            if row.get("game") == title.game and m.title_for(row["game"], row["mode"]) is title
        ]
        modes_rows.sort(key=lambda item: (-item["matches"], item["label"].lower()))

        raw_map_bests = []
        for row in bests_by_game.get(title.game, []):
            if row.get("game") != title.game:
                continue
            try:
                if m.title_for(row["game"], row["mode"]) is not title:
                    continue
            except StopIteration:
                continue
            extras = row.get("extras") if isinstance(row.get("extras"), dict) else {}
            raw_map_bests.append({
                "map": row["map"],
                "map_label": title.maps.get(row["map"]) or m.pretty(row["map"]),
                "mode": row["mode"],
                "mode_label": title.modes.get(row["mode"]) or m.pretty(row["mode"]),
                "round": extras.get("round"),
                "score": row.get("score"),
                "kills": row.get("kills"),
                "deaths": row.get("deaths"),
                "result": row.get("result"),
                "ended_at": row.get("ended_at"),
            })

        if title.id in ("openbf", "halo-ce"):
            map_bests = [entry for entry in raw_map_bests if entry["mode"] != "campaign"][:MAX_MAP_BESTS]
        else:
            map_bests = raw_map_bests[:MAX_MAP_BESTS]

        combat_record = None
        if title.id == "bo1":
            combat_record = bo1_record
            if combat_record is not None and base["rank"] is None:
                base["rank"] = {
                    "level": combat_record["level"],
                    "prestige": combat_record["prestige"],
                    "xp": combat_record["xp"],
                    "left": combat_record["left"],
                    "fraction": combat_record["fraction"],
                    "kills": combat_record["kills"],
                    "deaths": combat_record["deaths"],
                }
        elif title.id == "mw2":
            combat_record = mw3_record
            if combat_record is not None and base["rank"] is None:
                base["rank"] = {
                    "level": combat_record["level"],
                    "prestige": 0,
                    "xp": combat_record["xp"],
                    "left": combat_record["left"],
                    "fraction": combat_record["fraction"],
                    "kills": base["kills"],
                    "deaths": base["deaths"],
                }

        game_entry: dict[str, Any] = {
            **base,
            "modes": modes_rows,
            "map_bests": map_bests,
            "combat_record": combat_record,
        }
        if title.id == "openbf":
            game_entry["campaign"] = _openbf_campaign_progress(combined_campaign_rows)
        elif title.id == "halo-ce":
            game_entry["campaign_missions"] = _halo_campaign_missions(combined_campaign_rows)
        games.append(game_entry)

    rivals_out: list[dict[str, Any]] = []
    for row in raw_rivals:
        copied = dict(row)
        rival_uid = copied.pop("user_id", None)
        copied["avatar"] = copied.get("avatar") or wire.DEFAULT_AVATAR
        copied["character_url"] = character_url(str(rival_uid)) if rival_uid else None
        rivals_out.append(copied)

    standings_runs = sum(
        _safe_nonneg_int(s.get("runs_recorded")) for s in standings.values() if isinstance(s, dict)
    )
    total_lines = 0
    total_four_clears = 0
    max_combo: int | None = None
    for run in runs:
        metrics = run.get("metrics") if isinstance(run.get("metrics"), dict) else {}
        lines = _safe_optional_nonneg_int(metrics.get("lines"))
        if lines is not None:
            total_lines += lines
        fours = _safe_optional_nonneg_int(metrics.get("four_line_clears"))
        if fours is not None:
            total_four_clears += fours
        combo = _safe_optional_nonneg_int(metrics.get("max_combo"))
        if combo is not None:
            max_combo = combo if max_combo is None else max(max_combo, combo)

    tetris_totals = {
        "runs": standings_runs or len(runs),
        "lines": total_lines,
        "four_line_clears": total_four_clears,
        "max_combo": max_combo,
    }

    mc_raw = str(settings.get("minecraft_username") or "").strip()
    mc_linked = bool(mc_raw and MC_USERNAME_RE.fullmatch(mc_raw))
    mc_info: dict[str, Any] = {
        "linked": mc_linked,
        "username": mc_raw if mc_linked else None,
        "verified": bool(settings.get("minecraft_verified", False)) if mc_linked else False,
    }
    if is_me:
        mc_info["linked_at"] = _safe_optional_pos_int(settings.get("minecraft_linked_at")) if mc_linked else None
    worlds = {
        "minecraft": mc_info,
        "has_character_service": char_url is not None,
    }

    games_by_id = {g["id"]: g for g in games}
    tetris_played = bool(standings) or bool(runs)
    career = _compute_career_snapshot(games, standings, tetris_totals["runs"], tetris_played)

    medal_progress = _compute_medal_progress(
        games_by_id,
        career,
        standings,
        rivals_out,
        handhelds,
        worlds,
        include_handhelds=is_me and handhelds is not None,
        include_mw3=mw2_played,
    )
    medals = [
        {
            "id": item["id"],
            "label": item["label"],
            "detail": item["detail"],
            "game": item["game"],
            "tier": item["tier"],
        }
        for item in medal_progress
        if item["earned"]
    ]

    vs_me = None
    if not is_me and viewer_id and not vs_me_core_failed:
        vs_me = _build_vs_me(
            h2h=h2h,
            target_games_by_id=games_by_id,
            target_standings=standings,
            target_tetris_played=tetris_played,
            target_career=career,
            viewer_totals=viewer_totals,
            viewer_standings=viewer_standings,
            viewer_bo1_record=viewer_bo1_record,
            viewer_mw3_record=viewer_mw3_record,
            viewer_campaign_rows=viewer_campaign_rows,
        )

    passport: dict[str, Any] = {
        "name": name,
        "nickname": nickname,
        "real_name": real_name,
        "username": username,
        "is_me": is_me,
        "avatar": avatar,
        "character_url": char_url,
        "card": card,
        "career": career,
        "games": games,
        "recent": recent,
        "tetris": {
            "standings": standings,
            "runs": runs[:m.RECENT_SHOWN],
            "ranks": tetris_ranks,
            "rivals": rivals_out,
            "totals": tetris_totals,
        },
        "worlds": worlds,
        "medals": medals,
        "medal_progress": medal_progress,
        "vs_me": vs_me,
        "unavailable": unavailable,
    }
    if is_me:
        if handhelds is not None:
            passport["handhelds"] = handhelds
        if not activity_failed:
            activity_match_rows = act_matches if act_matches else (recent if totals else [])
            passport["activity"] = _build_activity_summary(activity_match_rows, act_runs, now=now_utc)
    return passport


def _table_rows(client, table: str, columns: str) -> list[dict[str, Any]]:
    if client is None:
        return []
    return client.table(table).select(columns).execute().data or []


def _table_rows_paginated(
    client,
    table: str,
    columns: str,
    *,
    page_size: int = PLAYERS_PAGE_SIZE,
) -> list[dict[str, Any]]:
    if client is None:
        return []
    probe = client.table(table).select(columns)
    if not hasattr(probe, "range"):
        return probe.execute().data or []
    out: list[dict[str, Any]] = []
    offset = 0
    while True:
        query = client.table(table).select(columns)
        if hasattr(query, "order"):
            query = query.order("id")
        page = query.range(offset, offset + page_size - 1).execute().data or []
        out.extend(page)
        if len(page) < page_size:
            break
        offset += page_size
    return out


_PLAYERS_CACHE_LOCK = threading.Lock()
_PLAYERS_CACHE_WEAK: weakref.WeakKeyDictionary[Any, tuple[float, list[tuple[str, dict[str, Any]]]]] = (
    weakref.WeakKeyDictionary()
)
_PLAYERS_CACHE_FALLBACK: dict[int, tuple[float, list[tuple[str, dict[str, Any]]]]] = {}


def _players_cache_anchor(state) -> Any:
    client = getattr(state, "client", None)
    return client if client is not None else state


def invalidate_players_cache(state) -> None:
    """Clear the short-lived `list_arcade_players` cache for `state` (and its backing client)."""
    with _PLAYERS_CACHE_LOCK:
        for obj in (state, getattr(state, "client", None)):
            if obj is None:
                continue
            try:
                _PLAYERS_CACHE_WEAK.pop(obj, None)
            except TypeError:
                pass
            _PLAYERS_CACHE_FALLBACK.pop(id(obj), None)


register_mutation_listener(invalidate_players_cache)


def _get_cached_players(anchor: Any) -> list[tuple[str, dict[str, Any]]] | None:
    now = time.monotonic()
    with _PLAYERS_CACHE_LOCK:
        entry = None
        try:
            entry = _PLAYERS_CACHE_WEAK.get(anchor)
        except TypeError:
            entry = _PLAYERS_CACHE_FALLBACK.get(id(anchor))
        if entry is not None and entry[0] > now:
            return entry[1]
    return None


def _set_cached_players(anchor: Any, items: list[tuple[str, dict[str, Any]]]) -> None:
    expires = time.monotonic() + PLAYERS_CACHE_TTL_SECONDS
    with _PLAYERS_CACHE_LOCK:
        try:
            _PLAYERS_CACHE_WEAK[anchor] = (expires, items)
        except TypeError:
            _PLAYERS_CACHE_FALLBACK[id(anchor)] = (expires, items)


def list_arcade_players(state, viewer_user_id: str) -> list[dict[str, Any]]:
    """Build the directory of active Arcade players (at least one saved match or Tetris run).

    Database errors propagate and are never cached.
    """
    from . import matches as m

    viewer_id = str(viewer_user_id)
    anchor = _players_cache_anchor(state)
    cached = _get_cached_players(anchor)

    if cached is None:
        if hasattr(state, "player_directory"):
            rows = state.player_directory() or []
            cached = []
            for row in rows:
                uid = str(row.get("user_id") or "")
                if not uid:
                    continue
                card_raw = row.get("card_raw") if isinstance(row.get("card_raw"), dict) else {}
                mc_raw = str(row.get("minecraft_username") or "").strip()
                mc_username = mc_raw if (mc_raw and MC_USERNAME_RE.fullmatch(mc_raw)) else None
                mw2_played = bool(row.get("mw2_played"))
                cached.append((
                    uid,
                    {
                        "handle": str(row.get("handle") or ""),
                        "username": str(row.get("username") or "").strip() or None,
                        "name": str(row.get("name") or "Player"),
                        "nickname": str(row.get("nickname") or "").strip(),
                        "real_name": str(row.get("real_name") or "").strip() or None,
                        "avatar": row.get("avatar") or wire.DEFAULT_AVATAR,
                        "character_url": character_url(uid),
                        "card": read_profile_card({"profile": card_raw}),
                        "games_played": _safe_nonneg_int(row.get("games_played")),
                        "games_total": GAMES_TOTAL + (1 if mw2_played else 0),
                        "total_matches": _safe_nonneg_int(row.get("total_matches")),
                        "total_wins": _safe_nonneg_int(row.get("total_wins")),
                        "total_kills": _safe_nonneg_int(row.get("total_kills")),
                        "minecraft_username": mc_username,
                        "sprint_best_ms": _safe_optional_pos_int(row.get("sprint_best_ms")),
                        "battle_rank": _safe_optional_pos_int(row.get("battle_rank")),
                    },
                ))
        else:
            client = getattr(state, "client", None)
            with ThreadPoolExecutor(max_workers=5) as pool:
                f_members = pool.submit(lambda: state.members() or [])
                f_commons = pool.submit(_table_rows, client, "commons_profiles", "user_id,display_name,username")
                f_profiles = pool.submit(_table_rows, client, "arcade_profiles", "user_id,avatar,nickname,settings")
                f_standings = pool.submit(
                    _table_rows,
                    client,
                    "arcade_standings",
                    "user_id,game,runs_recorded,best_time_ms,best_score,rank,half_stars",
                )
                f_matches = pool.submit(
                    _table_rows_paginated,
                    client,
                    "arcade_match_results",
                    "user_id,game,mode,result,kills",
                )

                members = f_members.result()
                commons_rows = f_commons.result()
                profile_rows = f_profiles.result()
                standing_rows = f_standings.result()
                match_rows = f_matches.result()

            commons_by_id = {str(r["user_id"]): r for r in commons_rows if r.get("user_id")}
            profiles_by_id = {str(r["user_id"]): r for r in profile_rows if r.get("user_id")}

            standings_by_id: dict[str, list[dict[str, Any]]] = {}
            for row in standing_rows:
                uid = str(row.get("user_id") or "")
                if uid:
                    standings_by_id.setdefault(uid, []).append(row)

            matches_by_id: dict[str, list[dict[str, Any]]] = {}
            for row in match_rows:
                uid = str(row.get("user_id") or "")
                if uid:
                    matches_by_id.setdefault(uid, []).append(row)

            real_name_counts: dict[str, int] = {}
            nick_keys: dict[str, set[str]] = {}
            for member in members:
                uid = str(member.get("sub") or "")
                if not uid:
                    continue
                cp = commons_by_id.get(uid) or {}
                rname = str(cp.get("display_name") or member.get("displayName") or "").strip()
                if rname:
                    k = arcade_name_key(rname)
                    if k:
                        real_name_counts[k] = real_name_counts.get(k, 0) + 1
                ap = profiles_by_id.get(uid) or {}
                nick = str(ap.get("nickname") or "").strip()
                if nick:
                    nk = arcade_name_key(nick)
                    if nk:
                        nick_keys.setdefault(nk, set()).add(uid)

            cached = []
            seen_ids: set[str] = set()
            for member in members:
                uid = str(member.get("sub") or "")
                if not uid or uid in seen_ids:
                    continue
                seen_ids.add(uid)
                user_matches = matches_by_id.get(uid, [])
                user_standings = standings_by_id.get(uid, [])
                if not user_matches and not user_standings:
                    continue

                cp = commons_by_id.get(uid) or {}
                ap = profiles_by_id.get(uid) or {}
                ap_settings = ap.get("settings") if isinstance(ap.get("settings"), dict) else {}

                nickname = str(ap.get("nickname") or "").strip()
                real_name = str(cp.get("display_name") or member.get("displayName") or "").strip() or None
                username = str(cp.get("username") or "").strip() or None
                handle = str(member.get("handle") or "").strip() or username or nickname or ""

                if nickname:
                    name = nickname
                elif real_name:
                    rk = arcade_name_key(real_name)
                    conflict = real_name_counts.get(rk, 0) > 1 or bool(nick_keys.get(rk, set()) - {uid})
                    name = (handle or real_name) if conflict else real_name
                else:
                    name = handle or "Player"

                titles_played: set[str] = set()
                total_wins = 0
                total_kills = 0
                for row in user_matches:
                    game = row.get("game")
                    mode = row.get("mode")
                    if game in m.GAMES:
                        try:
                            titles_played.add(m.title_for(game, mode).id)
                        except StopIteration:
                            pass
                    if row.get("result") == "won":
                        total_wins += 1
                    kills = _safe_optional_nonneg_int(row.get("kills"))
                    if kills is not None:
                        total_kills += kills

                tetris_runs = 0
                sprint_best_ms = None
                battle_rank = None
                for row in user_standings:
                    tetris_runs += _safe_nonneg_int(row.get("runs_recorded"))
                    if row.get("game") == "sprint":
                        val = _safe_optional_pos_int(row.get("best_time_ms"))
                        if val is not None:
                            sprint_best_ms = val
                    elif row.get("game") == "battle":
                        val = _safe_optional_pos_int(row.get("rank"))
                        if val is not None:
                            battle_rank = val
                if user_standings:
                    titles_played.add("rstris")

                mc_raw = str(ap_settings.get("minecraft_username") or "").strip()
                mc_username = mc_raw if (mc_raw and MC_USERNAME_RE.fullmatch(mc_raw)) else None

                cached.append((
                    uid,
                    {
                        "handle": handle,
                        "username": username,
                        "name": name,
                        "nickname": nickname,
                        "real_name": real_name,
                        "avatar": ap.get("avatar") or wire.DEFAULT_AVATAR,
                        "character_url": character_url(uid),
                        "card": read_profile_card(ap_settings),
                        "games_played": len(titles_played),
                        "games_total": GAMES_TOTAL + (1 if "mw2" in titles_played else 0),
                        "total_matches": len(user_matches) + tetris_runs,
                        "total_wins": total_wins,
                        "total_kills": total_kills,
                        "minecraft_username": mc_username,
                        "sprint_best_ms": sprint_best_ms,
                        "battle_rank": battle_rank,
                    },
                ))
        _set_cached_players(anchor, cached)

    players = [
        {**entry, "card": dict(entry["card"]), "is_me": uid == viewer_id}
        for uid, entry in cached
    ]
    players.sort(key=lambda p: (not p["is_me"], -p["games_played"], -p["total_matches"], (p["name"] or "").lower()))
    return players


def _fast_lookup_eq(client, table: str, select_cols: str, col: str, value: str) -> str | None:
    if client is None:
        return None
    rows = (
        client.table(table)
        .select(select_cols)
        .eq(col, value)
        .limit(1)
        .execute()
        .data
        or []
    )
    if rows and rows[0].get("user_id"):
        return str(rows[0]["user_id"])
    return None


def resolve_player_handle(state, handle: str) -> str | None:
    """Resolve a Commons username, arcade handle, or normalized nickname to a `user_id`."""
    raw = str(handle or "").strip().lstrip("@").strip()
    if not raw or len(raw) > 64:
        return None
    raw_lower = raw.lower()
    raw_key = arcade_name_key(raw)

    client = getattr(state, "client", None)

    # Fast-path indexed lookups before any full table scan or members RPC.
    hit = _fast_lookup_eq(client, "commons_profiles", "user_id,username", "username", raw_lower)
    if hit:
        return hit
    if raw != raw_lower:
        hit = _fast_lookup_eq(client, "commons_profiles", "user_id,username", "username", raw)
        if hit:
            return hit
    hit = _fast_lookup_eq(client, "arcade_profiles", "user_id,nickname", "nickname", raw)
    if hit:
        return hit

    commons_rows = _table_rows(client, "commons_profiles", "user_id,username")
    for row in commons_rows:
        uname = str(row.get("username") or "").strip()
        if uname and uname.lower() == raw_lower and row.get("user_id"):
            return str(row["user_id"])

    members = state.members() or []
    for member in members:
        mhandle = str(member.get("handle") or "").strip()
        if mhandle and mhandle.lower() == raw_lower and member.get("sub"):
            return str(member["sub"])

    if raw_key:
        profile_rows = _table_rows(client, "arcade_profiles", "user_id,nickname")
        for row in profile_rows:
            nick = str(row.get("nickname") or "").strip()
            if nick and arcade_name_key(nick) == raw_key and row.get("user_id"):
                return str(row["user_id"])

        for member in members:
            mhandle = str(member.get("handle") or "").strip()
            if mhandle and arcade_name_key(mhandle) == raw_key and member.get("sub"):
                return str(member["sub"])

    return None
