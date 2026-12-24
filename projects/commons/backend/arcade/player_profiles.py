"""Player passport aggregation, server-side combat record parsers, and peer directory.

Reads only safe summaries from per-user saves (never raw blobs, tokens, ROM hashes,
emails, or private Commons account fields).
"""
from __future__ import annotations

import base64
import json
import math
import re
import struct
import unicodedata
from pathlib import PurePosixPath
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from . import wire
from .external_services import character_url
from .mc_beta import MC_USERNAME_RE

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
GAMES_TOTAL = 6
MAX_MAP_BESTS = 10
MAX_RIVALS = 8
MAX_HANDHELD_GAMES = 12

PLATFORM_LABELS = {
    "gba": "Game Boy Advance",
    "gbc": "Game Boy Color",
    "gb": "Game Boy",
}
_ROM_EXTENSIONS = frozenset({".gba", ".gbc", ".gb", ".zip", ".7z", ".sav", ".srm", ".rom", ".bin"})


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
    avatar: str | None = Field(default=None, pattern=r"^([1-9]\d{0,2}\.gif)?$")

    @field_validator("bio")
    @classmethod
    def clean_bio(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if any(not ch.isprintable() and ch not in " \t\r\n" for ch in value):
            raise ValueError("Bio must contain printable characters only")
        normalized = " ".join(unicodedata.normalize("NFKC", value).split())
        if any(not ch.isprintable() for ch in normalized):
            raise ValueError("Bio must contain printable characters only")
        if len(normalized) > 120:
            raise ValueError("Bio must be at most 120 characters")
        return normalized


def arcade_name_key(name: str | None) -> str:
    """Match SQL `arcade_name_key`: lowercase NFKC with whitespace and punctuation stripped."""
    if not name:
        return ""
    norm = unicodedata.normalize("NFKC", str(name)).lower()
    return "".join(
        ch for ch in norm
        if not ch.isspace() and not unicodedata.category(ch).startswith("P")
    )


def read_profile_card(settings: dict[str, Any] | None) -> dict[str, str]:
    raw = settings.get("profile") if isinstance(settings, dict) else None
    if not isinstance(raw, dict):
        raw = {}
    raw_bio = raw.get("bio")
    bio = ""
    if isinstance(raw_bio, str) and not any(not ch.isprintable() and ch not in " \t\r\n" for ch in raw_bio):
        candidate = " ".join(unicodedata.normalize("NFKC", raw_bio).split())[:120]
        if all(ch.isprintable() for ch in candidate):
            bio = candidate
    banner = raw.get("banner") if raw.get("banner") in BANNERS else DEFAULT_BANNER
    showcase = raw.get("showcase") if raw.get("showcase") in SHOWCASES else DEFAULT_SHOWCASE
    return {"bio": bio, "banner": banner, "showcase": showcase}


def update_profile_card(state, user_id: str, update: ProfileCardUpdate) -> dict[str, Any]:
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
    effective_avatar = (update.avatar or None) if update.avatar is not None else profile.get("avatar")
    return {"card": card, "avatar": effective_avatar or wire.DEFAULT_AVATAR}


# ---------------------------------------------------------------------------
# Black Ops MP binary progress parser (exact port of `bo1_web/progress.mjs`)
# ---------------------------------------------------------------------------

BO1_PROGRESS_FILE = "save/progress.bin"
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
    for point in BO1_POINTS_ON_GUN:
        idx = _bo1_field(data, class_index, f"{side}_{point}")
        if 1 <= idx <= len(gun["fits"]):
            att_id = gun["fits"][idx - 1]
            if att_id in BO1_ATTACHMENTS:
                fitted.append(BO1_ATTACHMENTS[att_id])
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
    if not isinstance(raw_b64, str) or not raw_b64:
        return None
    try:
        data = base64.b64decode(raw_b64)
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

    prestige = _bo1_get(data, BO1_PRESTIGE, 32)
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
    if not isinstance(raw_b64, str) or not raw_b64:
        return None
    try:
        saved = json.loads(base64.b64decode(raw_b64).decode("utf-8"))
    except Exception:
        return None
    if not isinstance(saved, dict) or saved.get("version") != 1:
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


def _handhelds_summary(vault, target_user_id: str) -> dict[str, Any]:
    empty = {"total_play_ms": 0, "games": []}
    if vault is None or getattr(vault, "client", None) is None:
        return empty
    try:
        raw_games = vault.games(target_user_id) or []
    except Exception:
        return empty
    if not raw_games:
        return empty

    total_play_ms = sum(max(0, int(g.get("play_ms") or 0)) for g in raw_games)
    ordered = sorted(
        raw_games,
        key=lambda g: (
            str(g.get("last_played_at") or ""),
            int(g.get("play_ms") or 0),
        ),
        reverse=True,
    )[:MAX_HANDHELD_GAMES]

    head_ids = [g["head_save_id"] for g in ordered if g.get("head_save_id") is not None]
    saves_by_id: dict[Any, dict[str, Any]] = {}
    if head_ids:
        try:
            save_rows = (
                vault.client.table("arcade_vault_saves")
                .select("id,save_count,info")
                .eq("user_id", target_user_id)
                .in_("id", head_ids)
                .execute()
                .data
                or []
            )
            saves_by_id = {row["id"]: row for row in save_rows if "id" in row}
        except Exception:
            saves_by_id = {}

    games: list[dict[str, Any]] = []
    for row in ordered:
        slug = str(row.get("platform") or "").lower()
        head = saves_by_id.get(row.get("head_save_id")) or {}
        info = head.get("info") if isinstance(head.get("info"), dict) else {}
        raw_trainer = info.get("trainer")
        trainer = raw_trainer.strip() if isinstance(raw_trainer, str) and raw_trainer.strip() else None
        raw_play_sec = info.get("play_seconds")
        save_play_seconds = (
            int(raw_play_sec)
            if isinstance(raw_play_sec, (int, float)) and not isinstance(raw_play_sec, bool)
            else None
        )
        raw_count = head.get("save_count")
        save_count = int(raw_count) if isinstance(raw_count, int) and not isinstance(raw_count, bool) else None
        games.append({
            "name": _clean_rom_name(str(row.get("file_name") or "")),
            "platform": PLATFORM_LABELS.get(slug, slug.upper() or "Handheld"),
            "play_ms": max(0, int(row.get("play_ms") or 0)),
            "last_played_at": row.get("last_played_at"),
            "trainer": trainer,
            "save_play_seconds": save_play_seconds,
            "save_count": save_count,
        })
    return {"total_play_ms": total_play_ms, "games": games}


def _fmt_ms(ms: int) -> str:
    total_sec = ms / 1000.0
    minutes = int(total_sec // 60)
    rem = total_sec - minutes * 60
    return f"{minutes}:{rem:05.2f}" if minutes else f"{rem:.2f}s"


def _compute_medals(
    games_by_id: dict[str, dict[str, Any]],
    career: dict[str, Any],
    standings: dict[str, dict[str, Any]],
    rivals: list[dict[str, Any]],
    handhelds: dict[str, Any],
    worlds: dict[str, Any],
) -> list[dict[str, str]]:
    medals: list[dict[str, str]] = []

    sprint = standings.get("sprint") or {}
    sprint_ms = sprint.get("best_time_ms")
    if isinstance(sprint_ms, int) and sprint_ms > 0:
        medals.append({
            "id": "sprint-finisher",
            "label": "Sprint Finisher",
            "detail": f"Best 40L in {_fmt_ms(sprint_ms)}",
            "game": "rstris",
            "tier": "bronze",
        })
        if sprint_ms < 60_000:
            medals.append({
                "id": "sub-60-sprinter",
                "label": "Sub-60 Sprinter",
                "detail": f"Cleared 40 lines in {_fmt_ms(sprint_ms)}",
                "game": "rstris",
                "tier": "gold",
            })

    marathon = standings.get("marathon") or {}
    m_score = marathon.get("best_score") or 0
    m_level = marathon.get("best_level") or 0
    if m_score >= 100_000 or m_level >= 10:
        detail = f"Best score {m_score:,}" if m_score else f"Reached Level {m_level}"
        medals.append({
            "id": "marathon-master",
            "label": "Marathon Master",
            "detail": detail,
            "game": "rstris",
            "tier": "gold" if m_score >= 250_000 else "silver",
        })

    battle = standings.get("battle") or {}
    b_rank = battle.get("rank") or 0
    b_runs = battle.get("runs_recorded") or 0
    if b_rank >= 5 or b_runs >= 5:
        detail = f"Battle 2P Rank {b_rank}" if b_rank else f"{b_runs} Battle matches"
        medals.append({
            "id": "battle-contender",
            "label": "Battle Contender",
            "detail": detail,
            "game": "rstris",
            "tier": "gold" if b_rank >= 15 else "silver",
        })

    zm = games_by_id.get("bo1-zm") or {}
    zm_round = (zm.get("bests") or {}).get("round") or 0
    if zm_round >= 10:
        medals.append({
            "id": "zombie-survivor",
            "label": "Zombie Survivor",
            "detail": f"Survived to Round {int(zm_round)}",
            "game": "bo1-zm",
            "tier": "gold" if zm_round >= 20 else "silver",
        })
    zm_kills = zm.get("kills") or 0
    if zm_kills >= 250:
        medals.append({
            "id": "zombie-slayer",
            "label": "Zombie Slayer",
            "detail": f"{zm_kills:,} zombies eliminated",
            "game": "bo1-zm",
            "tier": "gold" if zm_kills >= 1000 else "silver",
        })

    bo1 = games_by_id.get("bo1") or {}
    bo1_rec = bo1.get("combat_record") or {}
    if (bo1_rec.get("prestige") or 0) >= 1:
        medals.append({
            "id": "prestige-operator",
            "label": "Prestige Operator",
            "detail": f"Prestige {bo1_rec['prestige']} in Black Ops",
            "game": "bo1",
            "tier": "gold",
        })
    if (bo1_rec.get("level") or 0) >= 10 or (bo1.get("matches") or 0) >= 5:
        detail = f"Level {bo1_rec['level']} in Black Ops" if (bo1_rec.get("level") or 0) >= 10 else f"{bo1['matches']} MP matches"
        medals.append({
            "id": "bo1-veteran",
            "label": "Black Ops Veteran",
            "detail": detail,
            "game": "bo1",
            "tier": "silver",
        })

    mw2 = games_by_id.get("mw2") or {}
    mw3_rec = mw2.get("combat_record") or {}
    if (mw3_rec.get("level") or 0) >= 8 or (mw2.get("matches") or 0) >= 5:
        detail = (
            "Full MW3 weapon arsenal unlocked"
            if (mw3_rec.get("level") or 0) >= 8
            else f"{mw2['matches']} MW3 matches"
        )
        medals.append({
            "id": "mw3-arsenal",
            "label": "MW3 Arsenal",
            "detail": detail,
            "game": "mw2",
            "tier": "gold" if (mw3_rec.get("level") or 0) >= 8 else "silver",
        })

    halo = games_by_id.get("halo-ce") or {}
    if (halo.get("matches") or 0) >= 3 or (halo.get("kills") or 0) >= 50:
        detail = f"{halo['kills']:,} Halo kills" if (halo.get("kills") or 0) >= 50 else f"{halo['matches']} Halo matches"
        medals.append({
            "id": "halo-spartan",
            "label": "Halo Spartan",
            "detail": detail,
            "game": "halo-ce",
            "tier": "silver",
        })

    openbf = games_by_id.get("openbf") or {}
    if (openbf.get("matches") or 0) >= 3 or (openbf.get("won") or 0) >= 1:
        detail = f"{openbf['won']} Battlefront victories" if (openbf.get("won") or 0) >= 1 else f"{openbf['matches']} Battlefront battles"
        medals.append({
            "id": "battlefront-commander",
            "label": "Battlefront Commander",
            "detail": detail,
            "game": "openbf",
            "tier": "silver",
        })

    if career["total_kills"] >= 100:
        medals.append({
            "id": "sharpshooter",
            "label": "Sharpshooter",
            "detail": f"{career['total_kills']:,} career eliminations",
            "game": "arcade",
            "tier": "gold" if career["total_kills"] >= 1000 else "silver",
        })

    if career["games_played"] >= 3:
        medals.append({
            "id": "multi-game-regular",
            "label": "Multi-Game Regular",
            "detail": f"Active across {career['games_played']} Arcade titles",
            "game": "arcade",
            "tier": "gold" if career["games_played"] >= 5 else "silver",
        })

    trainers = [g["trainer"] for g in handhelds["games"] if g.get("trainer")]
    if trainers or handhelds["total_play_ms"] >= 30 * 60 * 1000:
        detail = f"Trainer {trainers[0]}" if trainers else f"{handhelds['total_play_ms'] // 60_000}m on handhelds"
        medals.append({
            "id": "handheld-trainer",
            "label": "Handheld Trainer",
            "detail": detail,
            "game": "handhelds",
            "tier": "bronze",
        })

    mc = worlds.get("minecraft") or {}
    if mc.get("linked"):
        medals.append({
            "id": "beta-pioneer",
            "label": "Beta Pioneer",
            "detail": f"Allowlisted as {mc['username']}",
            "game": "minecraft",
            "tier": "bronze",
        })

    rival_wins = sum(int(r.get("wins") or 0) for r in rivals)
    if rival_wins >= 1:
        medals.append({
            "id": "rival-victor",
            "label": "Rival Victor",
            "detail": f"{rival_wins} head-to-head {'win' if rival_wins == 1 else 'wins'}",
            "game": "rstris",
            "tier": "gold" if rival_wins >= 10 else "silver",
        })

    return medals


def _career_level(xp: int) -> int:
    return min(99, (1 + math.isqrt(1 + 4 * (max(0, xp) // 250))) // 2)


def _safe_web_profile(web_profiles, user_id: str, game: str) -> dict[str, Any] | None:
    if web_profiles is None:
        return None
    try:
        return web_profiles.get(user_id, game)
    except Exception:
        return None


def build_player_passport(
    state,
    web_profiles,
    vault,
    target_user_id: str,
    *,
    viewer_user_id: str | None = None,
    include_private_fallback: bool = False,
) -> dict[str, Any]:
    """Build the complete Arcade Player Passport for `target_user_id`."""
    from . import matches as m

    target_id = str(target_user_id)
    is_me = viewer_user_id is None or str(viewer_user_id) == target_id

    if is_me or not hasattr(state, "profile_readonly"):
        profile = state.profile(target_id)
    else:
        profile = state.profile_readonly(target_id)
    settings = profile.get("settings") if isinstance(profile.get("settings"), dict) else {}

    cp = None
    if hasattr(state, "commons_profile"):
        try:
            cp = state.commons_profile(target_id)
        except Exception:
            cp = None
    real_name = str(cp.get("display_name") or "").strip() or None if isinstance(cp, dict) else None
    username = str(cp.get("username") or "").strip() or None if isinstance(cp, dict) else None
    nickname = str(settings.get("nickname") or profile.get("nickname") or "").strip()

    try:
        display_name = state.display_name(target_id)
    except Exception:
        display_name = None
    name = display_name or nickname or real_name or username or "Player"

    avatar = profile.get("avatar") or wire.DEFAULT_AVATAR
    char_url = character_url(target_id)
    card = read_profile_card(settings)

    totals = state.match_totals(target_id, m.BEST_EXTRAS) or []
    runs = state.runs(target_id, finished_only=True) or []
    standings = state.standings(target_id) or {}

    bo1_doc = _safe_web_profile(web_profiles, target_id, "bo1")
    mw3_doc = _safe_web_profile(web_profiles, target_id, "mw2")
    bo1_record = parse_bo1_progress(bo1_doc.get("files") if isinstance(bo1_doc, dict) else None)
    mw3_record = parse_mw3_progress(mw3_doc.get("files") if isinstance(mw3_doc, dict) else None)

    bests_by_game: dict[str, list[dict[str, Any]]] = {}
    for game_id in m.GAMES:
        try:
            bests_by_game[game_id] = state.match_bests(target_id, game_id) or []
        except Exception:
            bests_by_game[game_id] = []

    games: list[dict[str, Any]] = []
    for title in m.TITLES:
        base = m.summarize(title, totals)

        modes_rows = [
            {
                "mode": row["mode"],
                "label": title.modes.get(row["mode"]) or m.pretty(row["mode"]),
                "matches": int(row.get("matches") or 0),
                "won": int(row.get("won") or 0),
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

        games.append({
            **base,
            "modes": modes_rows,
            "map_bests": map_bests,
            "combat_record": combat_record,
        })

    recent = [
        m.labelled(row)
        for row in (state.matches(target_id, None, m.RECENT_SHOWN) or [])
        if row.get("game") in m.GAMES
    ]

    tetris_ranks: dict[str, int | None] = {}
    for mode in ("sprint", "marathon", "battle"):
        place = None
        if hasattr(state, "leaderboard"):
            try:
                rows = state.leaderboard(mode, target_id, False, 0) or []
                hit = next((r for r in rows if r.get("me")), None)
                if hit is None and len(rows) == 1 and rows[0].get("place") is not None:
                    hit = rows[0]
                if hit is not None and hit.get("place") is not None:
                    place = int(hit["place"])
            except Exception:
                place = None
        tetris_ranks[mode] = place

    rivals_out: list[dict[str, Any]] = []
    if hasattr(state, "rivals"):
        try:
            raw_rivals = state.rivals(target_id, MAX_RIVALS) or []
            for row in raw_rivals:
                copied = dict(row)
                rival_uid = copied.pop("user_id", None)
                copied["avatar"] = copied.get("avatar") or wire.DEFAULT_AVATAR
                copied["character_url"] = character_url(str(rival_uid)) if rival_uid else None
                rivals_out.append(copied)
        except Exception:
            rivals_out = []

    standings_runs = sum(
        int(s.get("runs_recorded") or 0) for s in standings.values() if isinstance(s, dict)
    )
    total_lines = 0
    total_four_clears = 0
    max_combo: int | None = None
    for run in runs:
        metrics = run.get("metrics") if isinstance(run.get("metrics"), dict) else {}
        lines = metrics.get("lines")
        if isinstance(lines, int):
            total_lines += lines
        fours = metrics.get("four_line_clears")
        if isinstance(fours, int):
            total_four_clears += fours
        combo = metrics.get("max_combo")
        if isinstance(combo, int):
            max_combo = combo if max_combo is None else max(max_combo, combo)

    tetris_totals = {
        "runs": standings_runs or len(runs),
        "lines": total_lines,
        "four_line_clears": total_four_clears,
        "max_combo": max_combo,
    }

    handhelds = _handhelds_summary(vault, target_id)

    mc_raw = str(settings.get("minecraft_username") or "").strip()
    mc_linked = bool(mc_raw and MC_USERNAME_RE.fullmatch(mc_raw))
    raw_mc_linked_at = settings.get("minecraft_linked_at")
    mc_linked_at = int(raw_mc_linked_at) if mc_linked and isinstance(raw_mc_linked_at, (int, float)) and raw_mc_linked_at else None
    worlds = {
        "minecraft": {
            "linked": mc_linked,
            "username": mc_raw if mc_linked else None,
            "verified": bool(settings.get("minecraft_verified", False)) if mc_linked else False,
            "linked_at": mc_linked_at,
        },
        "has_character_service": char_url is not None,
    }

    games_by_id = {g["id"]: g for g in games}
    shooter_matches = 0
    shooter_wins = 0
    shooter_kills = 0
    shooter_deaths = 0
    shooter_seconds = 0
    games_played = 0
    career_xp = 0

    for g in games:
        rec = g.get("combat_record")
        g_matches = g["matches"]
        g_wins = g["won"]
        g_kills = g["kills"] or 0
        g_deaths = g["deaths"] or 0
        if g["id"] == "bo1" and rec:
            rec_matches = rec["wins"] + rec["losses"] + rec["ties"]
            g_matches = max(g_matches, rec_matches)
            g_wins = max(g_wins, rec["wins"])
            g_kills = max(g_kills, rec["kills"])
            g_deaths = max(g_deaths, rec["deaths"])
            career_xp += rec["xp"]
        elif g["id"] == "mw2" and rec:
            career_xp += rec["xp"]
        elif g["rank"] is not None:
            career_xp += int(g["rank"].get("xp") or 0)

        shooter_matches += g_matches
        shooter_wins += g_wins
        shooter_kills += g_kills
        shooter_deaths += g_deaths
        shooter_seconds += g["seconds"]
        if g_matches > 0 or rec is not None:
            games_played += 1

    tetris_played = bool(standings) or bool(runs)
    if tetris_played:
        games_played += 1
        career_xp += tetris_totals["runs"] * 50

    career = {
        "arcade_level": _career_level(career_xp),
        "total_matches": shooter_matches + tetris_totals["runs"],
        "total_wins": shooter_wins,
        "total_kills": shooter_kills,
        "total_deaths": shooter_deaths,
        "total_seconds": shooter_seconds,
        "games_played": games_played,
        "games_total": GAMES_TOTAL,
    }

    medals = _compute_medals(games_by_id, career, standings, rivals_out, handhelds, worlds)

    vs_me = None
    if not is_me and viewer_user_id:
        h2h = None
        if hasattr(state, "head_to_head_between"):
            try:
                h2h = state.head_to_head_between(str(viewer_user_id), target_id)
            except Exception:
                h2h = None
        vs_me = {"tetris_h2h": h2h}

    return {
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
        "handhelds": handhelds,
        "worlds": worlds,
        "medals": medals,
        "vs_me": vs_me,
    }


def _safe_table_rows(client, table: str, columns: str) -> list[dict[str, Any]]:
    if client is None:
        return []
    try:
        return client.table(table).select(columns).execute().data or []
    except Exception:
        return []


def list_arcade_players(state, viewer_user_id: str) -> list[dict[str, Any]]:
    """Build the directory of Cozy Commons members for Arcade peer discovery."""
    from . import matches as m

    viewer_id = str(viewer_user_id)
    try:
        members = state.members() or []
    except Exception:
        members = []

    client = getattr(state, "client", None)
    commons_rows = _safe_table_rows(client, "commons_profiles", "user_id,display_name,username")
    profile_rows = _safe_table_rows(client, "arcade_profiles", "user_id,avatar,nickname,settings")
    standing_rows = _safe_table_rows(
        client,
        "arcade_standings",
        "user_id,game,runs_recorded,best_time_ms,best_score,rank,half_stars",
    )
    match_rows = _safe_table_rows(client, "arcade_match_results", "user_id,game,mode,result,kills")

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

    players: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for member in members:
        uid = str(member.get("sub") or "")
        if not uid or uid in seen_ids:
            continue
        seen_ids.add(uid)
        cp = commons_by_id.get(uid) or {}
        ap = profiles_by_id.get(uid) or {}
        ap_settings = ap.get("settings") if isinstance(ap.get("settings"), dict) else {}

        nickname = str(ap.get("nickname") or ap_settings.get("nickname") or "").strip()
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

        user_matches = matches_by_id.get(uid, [])
        user_standings = standings_by_id.get(uid, [])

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
            if isinstance(row.get("kills"), int):
                total_kills += row["kills"]

        tetris_runs = 0
        sprint_best_ms = None
        battle_rank = None
        for row in user_standings:
            tetris_runs += int(row.get("runs_recorded") or 0)
            if row.get("game") == "sprint" and row.get("best_time_ms") is not None:
                sprint_best_ms = int(row["best_time_ms"])
            elif row.get("game") == "battle" and row.get("rank") is not None:
                battle_rank = int(row["rank"])
        if user_standings:
            titles_played.add("rstris")

        mc_raw = str(ap_settings.get("minecraft_username") or "").strip()
        mc_username = mc_raw if (mc_raw and MC_USERNAME_RE.fullmatch(mc_raw)) else None

        players.append({
            "handle": handle,
            "username": username,
            "name": name,
            "nickname": nickname,
            "real_name": real_name,
            "is_me": uid == viewer_id,
            "avatar": ap.get("avatar") or wire.DEFAULT_AVATAR,
            "character_url": character_url(uid),
            "card": read_profile_card(ap_settings),
            "games_played": len(titles_played),
            "games_total": GAMES_TOTAL,
            "total_matches": len(user_matches) + tetris_runs,
            "total_wins": total_wins,
            "total_kills": total_kills,
            "minecraft_username": mc_username,
            "sprint_best_ms": sprint_best_ms,
            "battle_rank": battle_rank,
        })

    players.sort(key=lambda p: (not p["is_me"], -p["games_played"], -p["total_matches"], (p["name"] or "").lower()))
    return players


def resolve_player_handle(state, handle: str) -> str | None:
    """Resolve a Commons username, arcade handle, or normalized nickname to a `user_id`."""
    raw = str(handle or "").strip().lstrip("@").strip()
    if not raw or len(raw) > 64:
        return None
    raw_lower = raw.lower()
    raw_key = arcade_name_key(raw)

    client = getattr(state, "client", None)
    commons_rows = _safe_table_rows(client, "commons_profiles", "user_id,username")
    for row in commons_rows:
        uname = str(row.get("username") or "").strip()
        if uname and uname.lower() == raw_lower and row.get("user_id"):
            return str(row["user_id"])

    try:
        members = state.members() or []
    except Exception:
        members = []
    for member in members:
        mhandle = str(member.get("handle") or "").strip()
        if mhandle and mhandle.lower() == raw_lower and member.get("sub"):
            return str(member["sub"])

    if raw_key:
        profile_rows = _safe_table_rows(client, "arcade_profiles", "user_id,nickname")
        for row in profile_rows:
            nick = str(row.get("nickname") or "").strip()
            if nick and arcade_name_key(nick) == raw_key and row.get("user_id"):
                return str(row["user_id"])

        for member in members:
            mhandle = str(member.get("handle") or "").strip()
            if mhandle and arcade_name_key(mhandle) == raw_key and member.get("sub"):
                return str(member["sub"])

    return None
