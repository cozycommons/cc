"""Server-side validation and summary helpers for Black Ops 1 MP progress saves.

Applies to both Combat Training (`bo1`) and Ranked (`bo1-ranked`) profile slots
so corrupt, truncated, out-of-bounds, or regressed `save/progress.bin` blobs are
rejected before overwriting a player's cloud save.
"""
from __future__ import annotations

import base64
import struct
from typing import Any

BO1_PROGRESS_FILE = "save/progress.bin"
BO1_PROFILE_GAMES = frozenset({"bo1", "bo1-ranked"})
BO1_SIZE = 39272
BO1_VERSION = 104
BO1_DATA_BIT = 320
BO1_MAX_PRESTIGE = 15

# Bit offsets matching bo1_web/progress.mjs and player_profiles.py.
BO1_POINTS = 288072
BO1_SPENT = 288328
BO1_DEATHS = 288360
BO1_KILLS = 290824
BO1_LOSSES = 292264
BO1_COMPLETED = 292520
BO1_PRESTIGE = 296360
BO1_XP = 296424
BO1_TIES = 296872
BO1_WINS = 297384

BO1_XP_PER_LEVEL = (
    300, 900, 1500, 2100, 2700, 3400, 4100, 4800, 5500, 6200,
    7100, 8000, 8900, 9800, 10700, 11800, 12900, 14000, 15100, 16200,
    17400, 18600, 19800, 21000, 22200, 23500, 24800, 26100, 27400, 28700,
    30100, 31500, 32900, 34300, 35700, 37200, 38700, 40200, 41700, 43200,
    44800, 46400, 48000, 49600, 51200, 52900, 54600, 56300, 58000,
)
BO1_MAX_LEVEL = len(BO1_XP_PER_LEVEL) + 1
BO1_LEVEL_50_XP = sum(BO1_XP_PER_LEVEL)  # 1,202,800

# Upper plausibility caps rejecting overflowed or tampered uint32 counters.
BO1_MAX_XP = 50_000_000
BO1_MAX_POINTS = 50_000_000
BO1_MAX_STAT = 10_000_000


def _get_bits(data: bytes, bit: int, width: int) -> int:
    value = 0
    for i in range(width):
        at = BO1_DATA_BIT + bit + i
        if (data[at >> 3] >> (at & 7)) & 1:
            value |= 1 << i
    return value


def _level_for_xp(xp: int) -> int:
    level = 1
    floor = 0
    while level < BO1_MAX_LEVEL and xp >= floor + BO1_XP_PER_LEVEL[level - 1]:
        floor += BO1_XP_PER_LEVEL[level - 1]
        level += 1
    return level


def _decode_progress_bytes(files: dict[str, Any] | None) -> bytes | None:
    if not isinstance(files, dict):
        return None
    raw = files.get(BO1_PROGRESS_FILE)
    if not isinstance(raw, str) or not raw:
        return None
    try:
        return base64.b64decode(raw.encode("ascii"), validate=True)
    except Exception:
        return None


def _parse_stats(data: bytes) -> dict[str, int]:
    xp = _get_bits(data, BO1_XP, 32)
    prestige = _get_bits(data, BO1_PRESTIGE, 32)
    return {
        "xp": xp,
        "level": _level_for_xp(xp),
        "prestige": prestige,
        "points": _get_bits(data, BO1_POINTS, 32),
        "spent": _get_bits(data, BO1_SPENT, 32),
        "kills": _get_bits(data, BO1_KILLS, 32),
        "deaths": _get_bits(data, BO1_DEATHS, 32),
        "wins": _get_bits(data, BO1_WINS, 32),
        "losses": _get_bits(data, BO1_LOSSES, 32),
        "ties": _get_bits(data, BO1_TIES, 32),
        "completed": _get_bits(data, BO1_COMPLETED, 32),
    }


def _try_parse_valid_stats(files: dict[str, Any] | None) -> dict[str, int] | None:
    data = _decode_progress_bytes(files)
    if data is None or len(data) != BO1_SIZE:
        return None
    if struct.unpack_from(">I", data, 4)[0] != BO1_VERSION:
        return None
    return _parse_stats(data)


def summarize_bo1_progress(files: dict[str, Any] | None) -> dict[str, int] | None:
    """Return a concise rank summary for backup slot listings, or None if unreadable."""
    stats = _try_parse_valid_stats(files)
    if stats is None:
        return None
    return {
        "level": stats["level"],
        "prestige": min(BO1_MAX_PRESTIGE, stats["prestige"]),
        "xp": stats["xp"],
        "points": stats["points"],
    }


def validate_bo1_progress(
    new_files: dict[str, str],
    existing_files: dict[str, Any] | None = None,
    *,
    allow_regression: bool = False,
) -> None:
    """Validate BO1 `save/progress.bin` size, version 104, bounds, and progression."""
    if BO1_PROGRESS_FILE not in new_files:
        return
    data = _decode_progress_bytes(new_files)
    if data is None or len(data) != BO1_SIZE:
        raise ValueError(f"BO1 progress save must be exactly {BO1_SIZE} bytes")
    version = struct.unpack_from(">I", data, 4)[0]
    if version != BO1_VERSION:
        raise ValueError(f"BO1 progress save version must be {BO1_VERSION}")

    stats = _parse_stats(data)
    if stats["prestige"] > BO1_MAX_PRESTIGE:
        raise ValueError(f"BO1 prestige exceeds maximum ({BO1_MAX_PRESTIGE})")
    if stats["xp"] > BO1_MAX_XP:
        raise ValueError("BO1 XP exceeds plausible maximum")
    if stats["points"] > BO1_MAX_POINTS or stats["spent"] > BO1_MAX_POINTS:
        raise ValueError("BO1 CoD Points exceed plausible maximum")
    for field in ("kills", "deaths", "wins", "losses", "ties", "completed"):
        if stats[field] > BO1_MAX_STAT:
            raise ValueError(f"BO1 {field} exceeds plausible maximum")

    if allow_regression:
        return
    prev = _try_parse_valid_stats(existing_files)
    if prev is None:
        return

    for field in ("wins", "ties", "completed"):
        if stats[field] < prev[field]:
            raise ValueError(f"BO1 save cannot regress {field}")
    # The game counts a loss at match start and removes it upon win or draw.
    if stats["losses"] < prev["losses"] - 1:
        raise ValueError("BO1 save cannot regress losses")

    prestige_delta = stats["prestige"] - prev["prestige"]
    if prestige_delta < 0 or prestige_delta > 1:
        raise ValueError("BO1 save has an implausible prestige transition")
    if prestige_delta == 0:
        if stats["xp"] < prev["xp"]:
            raise ValueError("BO1 save cannot regress XP")
    else:
        if prev["level"] < BO1_MAX_LEVEL or stats["xp"] != 0:
            raise ValueError("BO1 prestige transition requires level 50 and resets XP to 0")
