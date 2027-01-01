"""Shared constants and strict input validation helpers for Cozy Coach."""
from __future__ import annotations

import re

SUPPORTED_GAMES = frozenset({"valorant", "cs2", "csgo"})
DEFAULT_GAME = "valorant"

GAME_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")
MAP_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
DISPLAY_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$")
MATCH_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
DIGEST_RE = re.compile(r"^[0-9a-f]{64}$")
UPLOAD_ID_RE = re.compile(r"^[0-9a-f]{32}$")
COACH_TAG_RE = re.compile(r"^coach-[a-z0-9][a-z0-9._-]{1,120}$")
FILENAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")

VALID_SIDES = frozenset({"attack", "defense", "both"})
VALID_PRACTICE_SOURCES = frozenset({"coach_native", "deathmatch", "custom", "external_import"})

# Private Storage bucket & ephemeral per-user replay quotas.
REPLAY_BUCKET = "coach-replays"
MAX_REPLAY_BYTES = 25 * 1024 * 1024  # 25 MiB compressed (~5 MB typical VALORANT match)
MAX_REPLAY_UNCOMPRESSED_BYTES = 128 * 1024 * 1024
UPLOAD_TTL_SECONDS = 5 * 60  # finalize deadline for presigned upload
STAGED_OBJECT_SWEEP_SECONDS = 3 * 60 * 60  # Supabase signed upload URLs live ~2h; sweep staged objects after 3h
MAX_PENDING_UPLOADS = 10
MAX_UNPINNED_REPLAYS = 15  # ~75-85 MB/user rolling window
MAX_PINNED_REPLAYS = 5
REPLAY_TTL_DAYS = 30

# Private map package bounds (per-map GitHub Release assets in cozycommons/arcade-games).
MAP_SCHEMA_VERSION = 1
MAP_PACKAGE_KIND = "coach-map"
MAX_MAP_ARCHIVE_BYTES = 200 * 1024 * 1024  # 200 MiB (VALORANT maps are ~30-65 MiB)
MAX_MAP_UNPACKED_BYTES = 300 * 1024 * 1024
CACHED_MAPS = 12

REQUIRED_MAP_ROLES: dict[str, frozenset[str]] = {
    "valorant": frozenset({"metadata", "scene_manifest", "scene_chunk", "textures", "collision", "mesh"}),
    "cs2": frozenset({"scene_glb"}),
    "csgo": frozenset({"scene_glb"}),
}


def validate_game_id(game_id: str) -> str:
    cleaned = (game_id or "").strip().lower()
    if cleaned not in SUPPORTED_GAMES or not GAME_ID_RE.fullmatch(cleaned):
        supported = ", ".join(sorted(SUPPORTED_GAMES))
        raise ValueError(f"Unsupported game_id {game_id!r}; expected one of: {supported}")
    return cleaned


def validate_map_id(map_id: str) -> str:
    cleaned = (map_id or "").strip().lower()
    if not MAP_ID_RE.fullmatch(cleaned):
        raise ValueError(f"Invalid map_id: {map_id!r}")
    return cleaned


def validate_match_id(match_id: str) -> str:
    cleaned = (match_id or "").strip()
    if not MATCH_ID_RE.fullmatch(cleaned) or ".." in cleaned:
        raise ValueError(f"Invalid match_id: {match_id!r}")
    return cleaned


def validate_digest(sha256: str) -> str:
    cleaned = (sha256 or "").strip().lower()
    if not DIGEST_RE.fullmatch(cleaned):
        raise ValueError("Expected a 64-character lowercase hex SHA-256 digest")
    return cleaned


def validate_upload_id(upload_id: str) -> str:
    cleaned = (upload_id or "").strip().lower()
    if not UPLOAD_ID_RE.fullmatch(cleaned):
        raise ValueError("Invalid upload_id")
    return cleaned


def validate_coach_tag(tag: str) -> str:
    cleaned = (tag or "").strip()
    if not COACH_TAG_RE.fullmatch(cleaned) or ".." in cleaned:
        raise ValueError("Cozy Coach release tags must start with 'coach-'")
    return cleaned


def validate_filename(filename: str) -> str:
    cleaned = (filename or "").strip()
    if not FILENAME_RE.fullmatch(cleaned) or ".." in cleaned or "/" in cleaned or "\\" in cleaned:
        raise ValueError(f"Invalid asset filename: {filename!r}")
    return cleaned
