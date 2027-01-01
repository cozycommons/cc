"""Cozy Fridge chunk-aware Range streaming for Black Ops 1 (WebGPU + Native).

Zero copyrighted assets are stored in Git or shared across members. Each player
freezes their own extracted Xbox 360 Black Ops 1 tree (`bo1-fridge-index.json` +
8 MiB chunked members) into their own Cozy Fridge library (`app='arcade'`,
label `bo1-360` / `bo1` / `bo1-*`).

When launching either:
  - Browser WebGPU (`bo1zm.wasm` / `bo1mp.wasm` via `HttpRangeDevice`), or
  - Local Native (`cozy_bo1.py` thin client syncing `game/` + `update/`),

this module maps logical file paths (`game/images.pak`, `game/zombie_theater.ff`,
`update/default.xexp`, `bin/web/bo1zm.wasm`) + HTTP `Range` offsets onto ONLY the
exact 8 MiB Fridge chunk(s) covering the requested byte window.
"""
from __future__ import annotations

import base64
from collections.abc import AsyncIterator, Callable
from functools import wraps
import hashlib
import hmac
import json
import logging
import os
from pathlib import Path
import re
import secrets
import threading
import time
from typing import Any, Literal

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, StreamingResponse
from postgrest.exceptions import APIError
from pydantic import BaseModel, ConfigDict, Field

from commons_account.routes import bearer, current_user, current_user_live_arcade, require_live_user
from cozy_perf.limiter import in_fridge_thread
from fridge import cache as fridge_cache
from fridge import routes as fridge_routes
from fridge.store import Store as FridgeStore
from fridge.store import StoreRefusal

from .fridge_maps import (
    ARCADE_APP_SLUG,
    _fridge_store,
    _published_sort_key,
    _refusal_response,
    hot_cache_row,
    state_ttl_cache,
)
from .origin import frame_parents

logger = logging.getLogger(__name__)

BO1_FRIDGE_TOKEN_PREFIX = "bo1f."
BO1_FRIDGE_TOKEN_PURPOSE = "bo1-fridge-thaw"
# The game loads parts of a map during play, so this has to outlast a long match, like the room ticket.
BO1_FRIDGE_TOKEN_MAX_TTL_SECONDS = 6 * 3600
BO1_FRIDGE_TOKEN_TTL_SECONDS = BO1_FRIDGE_TOKEN_MAX_TTL_SECONDS
BO1_FRIDGE_TOKEN_RE = re.compile(r"^bo1f\.[A-Za-z0-9_-]{24,400}\.[A-Za-z0-9_-]{22}$")
WRONG_PURPOSE_PREFIXES = ("br.", "or.", "mw2f.", "mw2t.", "wl.", "wp.")

ALLOWED_AREAS = frozenset({"game", "update", "content", "bin"})
INDEX_MEMBER_PATH = "bo1-fridge-index.json"
MAX_WARM_CHUNKS = fridge_routes.MAX_WARM
DEFAULT_FRIDGE_CHUNK_BYTES = 8 << 20
AREA_SOURCE_TTL_SECONDS = 30.0
MAX_AREA_SOURCES = 64
STORE_ERRORS = (httpx.HTTPError, APIError)

BO1_WEB_DIR = Path(__file__).with_name("bo1_web")
BO1_WEB_SHELL = BO1_WEB_DIR / "cozy_bo1_shell.html"
BO1_WEB_KEEP = BO1_WEB_DIR / "keep.html"
BO1_FILE_PLAN_PATH = BO1_WEB_DIR / "file_plan.json"
BO1_FILE_PLAN: dict[str, Any] = json.loads(BO1_FILE_PLAN_PATH.read_text(encoding="utf-8"))
BO1_WEB_ASSETS: dict[str, Path] = {
    name: BO1_WEB_DIR / name
    for name in (
        "after.mjs", "after-look.mjs", "board.mjs", "file_plan.json", "guest.mjs", "keep.mjs", "match.mjs", "pad-menu.mjs", "parts.mjs",
        "perf.mjs", "progress.mjs", "zombies.mjs", "zombies-options.mjs", "controls.mjs",
        "archivo-narrow.woff2", "quantico.woff2",
    )
}
BO1_WEB_HEADERS: dict[str, str] = {
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
}

_FALLBACK_FRIDGE_TOKEN_KEY = secrets.token_bytes(32)
_INDEX_CACHE_LOCK = threading.Lock()
_INDEX_CACHE: dict[tuple[str, str], dict[str, Any]] = {}


def _fridge_token_key() -> bytes:
    material = os.environ.get("ARCADE_PROFILE_TOKEN_SECRET") or os.environ.get("SUPABASE_SERVICE_KEY") or ""
    if material:
        return hashlib.sha256(f"cozy-arcade-bo1-fridge-v1:{material}".encode("utf-8")).digest()
    return _FALLBACK_FRIDGE_TOKEN_KEY


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _b64url_decode(raw: str) -> bytes:
    return base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4))


def _hmac_sig16(key: bytes, payload: str) -> str:
    return _b64url_encode(hmac.new(key, payload.encode("ascii"), hashlib.sha256).digest()[:16])


def issue_bo1_fridge_token(user_id: str, *, ttl_seconds: int = BO1_FRIDGE_TOKEN_TTL_SECONDS) -> dict[str, Any]:
    uid = str(user_id or "")[:64]
    if not uid:
        raise ValueError("Invalid user id")
    ttl = max(60, min(BO1_FRIDGE_TOKEN_MAX_TTL_SECONDS, int(ttl_seconds)))
    exp = int(time.time()) + ttl
    raw = json.dumps(
        {"p": BO1_FRIDGE_TOKEN_PURPOSE, "u": uid, "e": exp, "n": secrets.token_hex(6)},
        separators=(",", ":"),
    ).encode("utf-8")
    payload = _b64url_encode(raw)
    sig = _hmac_sig16(_fridge_token_key(), payload)
    return {
        "token": f"{BO1_FRIDGE_TOKEN_PREFIX}{payload}.{sig}",
        "expires_at": exp,
        "purpose": BO1_FRIDGE_TOKEN_PURPOSE,
    }


def verify_bo1_fridge_token(token: Any) -> dict[str, Any] | None:
    if not isinstance(token, str):
        return None
    if token.startswith(WRONG_PURPOSE_PREFIXES) or not BO1_FRIDGE_TOKEN_RE.fullmatch(token):
        return None
    payload, _, sig = token.removeprefix(BO1_FRIDGE_TOKEN_PREFIX).partition(".")
    if not hmac.compare_digest(sig, _hmac_sig16(_fridge_token_key(), payload)):
        return None
    try:
        claims = json.loads(_b64url_decode(payload).decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None
    if not isinstance(claims, dict):
        return None
    if claims.get("p") != BO1_FRIDGE_TOKEN_PURPOSE:
        return None
    uid, exp = claims.get("u"), claims.get("e")
    if not isinstance(uid, str) or not uid or not isinstance(exp, int) or exp < int(time.time()):
        return None
    return {"user_id": uid, "expires_at": exp}


class IndexThawing(Exception):
    """Leaves the worker thread, and the lock it holds, so the wait for a library's index holds neither."""

    def __init__(self, fridge: FridgeStore, item_id: str, user_id: str) -> None:
        super().__init__(item_id)
        self.fridge, self.item_id, self.user_id = fridge, item_id, user_id


def _retry_when_store_fails(endpoint: Callable[..., Any]) -> Callable[..., Any]:
    @wraps(endpoint)
    async def guarded(*args: Any, request: Request, **kwargs: Any) -> Any:
        # The indexes whose wait ended in a refusal, for the endpoint to answer with or look past.
        request.state.bo1_index_refusals = {}
        try:
            while True:
                try:
                    return await fridge_routes.finished(await in_fridge_thread(endpoint, *args, request=request, **kwargs))
                except IndexThawing as cold:
                    try:
                        await fridge_routes.wait_for(cold.fridge, cold.item_id, 0, cold.user_id)
                    except fridge_routes.FridgeError as refusal:
                        request.state.bo1_index_refusals[cold.item_id] = refusal
        except STORE_ERRORS:
            logger.warning("bo1 fridge store call failed", exc_info=True)
            return _refusal_response(StoreRefusal("unavailable"), _base_cors_headers())

    return guarded


def _matches_bo1_label(label: str) -> bool:
    norm = (label or "").strip().lower()
    return norm == "bo1" or norm.startswith("bo1-")


def _library_owner(lib: dict[str, Any], user_id: str) -> str:
    return str(lib.get("owner_user_id") or user_id)


def _bo1_libraries(fridge: FridgeStore, user_id: str) -> list[dict[str, Any]]:
    """The player's own `bo1` / `bo1-*` libraries, newest first. A test account also gets its owner's, nobody else's."""
    entries = [e for e in fridge.library(user_id, ARCADE_APP_SLUG) if _matches_bo1_label(e.get("label", ""))]
    allowed = {user_id}
    if any(_library_owner(entry, user_id) != user_id for entry in entries):
        allowed.add(fridge.test_account_owner(user_id) or user_id)
    readable = [entry for entry in entries if _library_owner(entry, user_id) in allowed]
    readable.sort(key=_published_sort_key, reverse=True)
    return readable


def _resolve_area_library(
    request: Request,
    fridge: FridgeStore,
    user_id: str,
    area: str,
    base_headers: dict[str, str],
) -> tuple[dict[str, Any] | None, dict[str, Any] | None, Response | None]:
    source = state_ttl_cache(request, "bo1_area_sources", max_entries=MAX_AREA_SOURCES).of((user_id, area))
    with source.lock:
        if time.monotonic() < source.expires_at and source.value is not None:
            library, index = source.value
            return library, index, None
        library, index, error = _look_up_area_library(request, fridge, user_id, area, base_headers)
        if error is None and library is not None and index is not None:
            source.value = (library, index)
            source.expires_at = time.monotonic() + AREA_SOURCE_TTL_SECONDS
        return library, index, error


def _look_up_area_library(
    request: Request,
    fridge: FridgeStore,
    user_id: str,
    area: str,
    base_headers: dict[str, str],
) -> tuple[dict[str, Any] | None, dict[str, Any] | None, Response | None]:
    """Find the newest BO1 library containing `area` (supports combined `bo1-360` or split `bo1-game` + `bo1-tu11`)."""
    libs = _bo1_libraries(fridge, user_id)
    if not libs:
        return None, None, JSONResponse({"error": {"code": "not_found"}}, status_code=404, headers=base_headers)
    last_err: Response | None = None
    for lib in libs:
        index, err = _load_bo1_index(request, fridge, user_id, lib, base_headers)
        if err is not None:
            last_err = err
            continue
        if isinstance(((index or {}).get("areas") or {}).get(area), dict):
            return lib, index, None
    if last_err is not None:
        return None, None, last_err
    return None, None, JSONResponse({"error": {"code": "not_found"}}, status_code=404, headers=base_headers)


def _load_bo1_index(
    request: Request,
    fridge: FridgeStore,
    user_id: str,
    lib: dict[str, Any],
    base_headers: dict[str, str],
) -> tuple[dict[str, Any] | None, Response | None]:
    library_id = str(lib.get("id") or "")
    library_label = str(lib.get("label") or "bo1-360")
    config = fridge_routes.cache_config(request)
    fridge_routes.maybe_sweep(fridge, config)

    owner_user_id = _library_owner(lib, user_id)
    try:
        opened = fridge_routes.open_members(
            fridge,
            config,
            owner_user_id,
            library_id,
            [INDEX_MEMBER_PATH],
            endpoint="arcade_map",
            app=ARCADE_APP_SLUG,
            library_label=library_label,
        )
    except StoreRefusal as refusal:
        return None, _refusal_response(refusal, base_headers)

    item_key = fridge_cache.item_id(library_id, INDEX_MEMBER_PATH)
    sha = str(opened[0].get("sha256") or "") if opened else ""
    if sha:
        with _INDEX_CACHE_LOCK:
            cached = _INDEX_CACHE.get((library_id, sha))
            if cached is not None:
                return cached, None

    err = request.state.bo1_index_refusals.get(item_key)
    if err is not None:
        return None, JSONResponse(
            {"error": {"code": err.code}},
            status_code=err.status,
            headers={**base_headers, "X-Content-Type-Options": "nosniff", **err.headers},
        )

    row = fridge.item(item_key)
    if row is None or (row["state"] != "hot" and not row["bytes_ready"]):
        raise IndexThawing(fridge, item_key, owner_user_id)

    path = config.item_path(row["item_id"])
    if not path.is_file() or (row.get("size", 0) > 0 and path.stat().st_size < row["size"]):
        return None, JSONResponse(
            {"error": {"code": "thawing"}},
            status_code=503,
            headers={**base_headers, "Retry-After": "3"},
        )

    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None, JSONResponse({"error": {"code": "invalid_index"}}, status_code=500, headers=base_headers)

    if sha:
        with _INDEX_CACHE_LOCK:
            if len(_INDEX_CACHE) > 32:
                _INDEX_CACHE.clear()
            _INDEX_CACHE[(library_id, sha)] = parsed
    return parsed, None


def _content_type_for(rel_path: str) -> str:
    lower = rel_path.lower()
    if lower.endswith(".wasm"):
        return "application/wasm"
    if lower.endswith((".js", ".mjs")):
        return "text/javascript; charset=utf-8"
    if lower.endswith(".json"):
        return "application/json"
    return "application/octet-stream"


def _base_cors_headers() -> dict[str, str]:
    return {
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "cross-origin",
        "Accept-Ranges": "bytes",
    }


def _is_web_program(area: str, rel_path: str) -> bool:
    lower = rel_path.lower()
    return area == "bin" and lower.startswith("web/") and lower.endswith((".js", ".wasm"))


def _find_entry(index: dict[str, Any], area: str, rel_path: str) -> dict[str, Any] | None:
    area_info = (index.get("areas") or {}).get(area)
    if not isinstance(area_info, dict):
        return None
    norm = rel_path.lstrip("/").replace("\\", "/")
    for entry in area_info.get("files") or []:
        if entry.get("path") == norm:
            return entry
    lower = norm.lower()
    for entry in area_info.get("files") or []:
        if str(entry.get("path") or "").lower() == lower:
            return entry
    return None


def _expand_part_ranges(ranges: str) -> list[int]:
    out: list[int] = []
    for token in ranges.split():
        if "-" in token:
            first, last = token.split("-", 1)
            out.extend(range(int(first), int(last) + 1))
        else:
            out.append(int(token))
    return out


def _part_ranges_to_chunks(ranges: str, chunk_bytes: int, part_bytes: int) -> tuple[int, ...]:
    step = max(1, int(chunk_bytes or DEFAULT_FRIDGE_CHUNK_BYTES))
    seen: set[int] = set()
    out: list[int] = []
    for part_idx in _expand_part_ranges(ranges):
        start_byte = part_idx * part_bytes
        end_byte = start_byte + part_bytes - 1
        for chunk_idx in range(start_byte // step, end_byte // step + 1):
            if chunk_idx not in seen:
                seen.add(chunk_idx)
                out.append(chunk_idx)
    return tuple(out)


def _warm_members_for_map(index: dict[str, Any], mode: str, map_name: str | None) -> list[str]:
    members: list[str] = [INDEX_MEMBER_PATH]
    seen: set[str] = {INDEX_MEMBER_PATH}
    part_bytes = int(BO1_FILE_PLAN.get("part_bytes") or (1 << 20))
    index_chunk_bytes = int(index.get("chunk_bytes") or DEFAULT_FRIDGE_CHUNK_BYTES)

    def add_entry(entry: dict[str, Any], only: tuple[int, ...] | None = None) -> None:
        if "member" in entry:
            m = str(entry["member"])
            if m not in seen:
                seen.add(m)
                members.append(m)
        else:
            chunks = entry.get("chunks") or []
            for index_in_file in range(len(chunks)) if only is None else only:
                if index_in_file >= len(chunks):
                    continue
                m = str(chunks[index_in_file]["path"])
                if m not in seen:
                    seen.add(m)
                    members.append(m)

    # Always warm update/ (TU11 default.xexp + patch*.ff)
    for entry in ((index.get("areas") or {}).get("update") or {}).get("files") or []:
        add_entry(entry)

    core_order = (
        [
            "default.xex",
            "code_post_gfx.ff",
            *([] if map_name == "zombietron" else ["common_zombie.ff"]),
            *([f"{map_name}.ff", f"{map_name}_load.bik"] if map_name else []),
            "snd_dev.english.pak",
            "snd_dev.all.pak",
            "treyarch.bik",
            "frontend.ff",
        ]
        if mode == "zm"
        else [
            "default_mp.xex",
            "code_post_gfx_mp.ff",
            "snd_dev.english.pak",
            "snd_dev.all.pak",
            "common_mp.ff",
            "ui_mp.ff",
            "ui_viewer_mp.ff",
            *([f"{map_name}.ff", f"{map_name}_load.bik"] if map_name else []),
        ]
    )

    game_files = {
        str(entry.get("path") or "").rsplit("/", 1)[-1].lower(): entry
        for entry in ((index.get("areas") or {}).get("game") or {}).get("files") or []
    }
    for leaf in core_order:
        if leaf in game_files:
            add_entry(game_files[leaf])

    big_files: list[str] = list(BO1_FILE_PLAN.get("big_files") or ())
    map_plans: dict[str, list[str]] = BO1_FILE_PLAN.get("maps") or {}
    if map_name and map_name in map_plans:
        ranges_list = map_plans[map_name]
        for leaf, ranges in zip(big_files, ranges_list):
            if leaf in game_files:
                entry = game_files[leaf]
                chunk_bytes = int(entry.get("chunk_bytes") or index_chunk_bytes)
                add_entry(entry, _part_ranges_to_chunks(ranges, chunk_bytes, part_bytes))
    elif mode == "zm":
        fallback = (BO1_FILE_PLAN.get("fallback_warm_chunks") or {}).get("zm") or {}
        for leaf, only in fallback.items():
            if leaf in game_files:
                add_entry(game_files[leaf], None if only is None else tuple(int(i) for i in only))
    else:
        default_ranges: list[str] = list(BO1_FILE_PLAN.get("default_parts") or ())
        for leaf, ranges in zip(big_files, default_ranges):
            if leaf in game_files:
                entry = game_files[leaf]
                chunk_bytes = int(entry.get("chunk_bytes") or index_chunk_bytes)
                add_entry(entry, _part_ranges_to_chunks(ranges, chunk_bytes, part_bytes))

    return members[:MAX_WARM_CHUNKS]


async def _fridge_user_id(request: Request) -> str:
    token = (request.headers.get("x-cozy-fridge-token") or "").strip()
    if token:
        claims = verify_bo1_fridge_token(token)
        if claims is None:
            raise HTTPException(401, "Invalid or expired BO1 Fridge token.")
        return claims["user_id"]
    user = await run_in_threadpool(current_user, request, await bearer(request))
    uid = str(getattr(user, "id", "") or "")
    if not uid:
        raise HTTPException(401, "Sign in with Cozy Commons to access your BO1 Fridge library.")
    return uid


class Bo1FridgeTokenRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ttl_seconds: int = Field(default=BO1_FRIDGE_TOKEN_TTL_SECONDS, ge=60, le=BO1_FRIDGE_TOKEN_MAX_TTL_SECONDS)


class Bo1FridgeWarmRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    mode: Literal["zm", "mp"] = "zm"
    map: str | None = Field(default=None, max_length=64)


router = APIRouter(prefix="/bo1", tags=["arcade-bo1-fridge"])
fridge_router = APIRouter(prefix="/fridge", tags=["arcade-bo1-fridge"])
web_router = APIRouter(prefix="/web", tags=["arcade-bo1-web"])


@web_router.get("")
def bo1_web_redirect(request: Request) -> RedirectResponse:
    query = f"?{request.url.query}" if request.url.query else ""
    return RedirectResponse(url=f"/arcade/bo1/web/{query}", status_code=307, headers=BO1_WEB_HEADERS)


@web_router.get("/")
def bo1_web_shell() -> Response:
    if not BO1_WEB_SHELL.is_file():
        return JSONResponse({"error": {"code": "not_found"}}, status_code=404, headers=BO1_WEB_HEADERS)
    return FileResponse(BO1_WEB_SHELL, media_type="text/html; charset=utf-8", headers=BO1_WEB_HEADERS)


@web_router.get("/keep")
def bo1_web_keep(request: Request) -> Response:
    """The page the lobby embeds hidden, to put the game's files in the game's own browser store."""
    policy = (
        "default-src 'none'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; "
        "frame-ancestors " + " ".join(frame_parents(request))
    )
    return FileResponse(
        BO1_WEB_KEEP,
        media_type="text/html; charset=utf-8",
        headers={**BO1_WEB_HEADERS, "Content-Security-Policy": policy},
    )


@web_router.get("/{asset}")
def bo1_web_asset(asset: str) -> Response:
    path = BO1_WEB_ASSETS.get(asset)
    if path is None or not path.is_file():
        return JSONResponse({"error": {"code": "not_found"}}, status_code=404, headers=BO1_WEB_HEADERS)
    if path.suffix == ".woff2":
        media_type = "font/woff2"
    elif path.suffix == ".json":
        media_type = "application/json; charset=utf-8"
    else:
        media_type = "text/javascript; charset=utf-8"
    return FileResponse(path, media_type=media_type, headers=BO1_WEB_HEADERS)


@fridge_router.post("/token")
async def bo1_fridge_mint_token(
    response: Response,
    body: Bo1FridgeTokenRequest | None = None,
    user: Any = Depends(current_user_live_arcade),
) -> dict[str, Any]:
    require_live_user(user, allow_test_accounts=True)
    response.headers["Cache-Control"] = "private, no-store"
    ttl = body.ttl_seconds if body is not None else BO1_FRIDGE_TOKEN_TTL_SECONDS
    return issue_bo1_fridge_token(str(user.id), ttl_seconds=ttl)


@fridge_router.get("/status")
@_retry_when_store_fails
def bo1_fridge_status(
    request: Request,
    response: Response,
    user_id: str = Depends(_fridge_user_id),
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "private, no-store"
    fridge = _fridge_store(request)
    if fridge is None:
        return {"ready": False, "reason": "fridge_unavailable"}
    libs = _bo1_libraries(fridge, user_id)
    if not libs:
        return {"ready": False, "reason": "no_bo1_library", "expected_labels": ["bo1-game", "bo1-tu11", "bo1-360"]}
    return {
        "ready": True,
        "library_id": str(libs[0].get("id") or ""),
        "library_label": str(libs[0].get("label") or ""),
        "libraries": [
            {"id": str(lib.get("id") or ""), "label": str(lib.get("label") or ""), "published_at": lib.get("published_at")}
            for lib in libs
        ],
    }


@fridge_router.post("/warm")
@_retry_when_store_fails
def bo1_fridge_warm(
    request: Request,
    body: Bo1FridgeWarmRequest | None = None,
    user_id: str = Depends(_fridge_user_id),
) -> Response:
    base_headers = _base_cors_headers()
    fridge = _fridge_store(request)
    if fridge is None:
        return JSONResponse({"error": {"code": "unavailable"}}, status_code=503, headers={**base_headers, "Retry-After": "5"})
    libs = _bo1_libraries(fridge, user_id)
    if not libs:
        return JSONResponse({"error": {"code": "not_found"}}, status_code=404, headers=base_headers)
    req = body or Bo1FridgeWarmRequest()
    config = fridge_routes.cache_config(request)
    all_states: dict[str, str] = {}
    queued_total = 0
    seen_areas: set[str] = set()
    last_err: Response | None = None
    for lib in libs:
        index, err = _load_bo1_index(request, fridge, user_id, lib, base_headers)
        if err is not None:
            last_err = err
            continue
        # Warm only areas owned by this library that a newer library hasn't already covered
        filtered_areas = {
            area: info
            for area, info in ((index or {}).get("areas") or {}).items()
            if area not in seen_areas
        }
        if not filtered_areas:
            continue
        seen_areas.update(filtered_areas.keys())
        members = _warm_members_for_map({**(index or {}), "areas": filtered_areas}, req.mode, req.map)
        try:
            opened = fridge_routes.open_members(
                fridge,
                config,
                _library_owner(lib, user_id),
                str(lib["id"]),
                members,
                endpoint="fridge_warm",
                app=ARCADE_APP_SLUG,
                library_label=str(lib.get("label") or "bo1-360"),
            )
        except StoreRefusal as refusal:
            return _refusal_response(refusal, base_headers)
        queued_total += len(members)
        for item in opened:
            all_states[str(item["path"])] = str(item["state"])
    if last_err is not None and not all_states:
        return last_err
    return JSONResponse(
        {
            "library_label": str(libs[0].get("label") or ""),
            "mode": req.mode,
            "map": req.map,
            "queued_members": queued_total,
            "states": all_states,
        },
        status_code=200,
        headers=base_headers,
    )


@fridge_router.get("/{area}/manifest.json")
@_retry_when_store_fails
def bo1_fridge_manifest(
    area: str,
    request: Request,
    user_id: str = Depends(_fridge_user_id),
) -> Response:
    base_headers = _base_cors_headers()
    if area not in ALLOWED_AREAS:
        return JSONResponse({"error": {"code": "not_found"}}, status_code=404, headers=base_headers)
    fridge = _fridge_store(request)
    if fridge is None:
        return JSONResponse({"error": {"code": "unavailable"}}, status_code=503, headers={**base_headers, "Retry-After": "5"})
    _lib, index, err = _resolve_area_library(request, fridge, user_id, area, base_headers)
    if err is not None:
        return err
    area_info = ((index or {}).get("areas") or {}).get(area)
    if not isinstance(area_info, dict):
        return JSONResponse({"error": {"code": "not_found"}}, status_code=404, headers=base_headers)
    files = [
        {"path": f["path"], "size": int(f["size"]), "sha256": str(f.get("sha256") or "")}
        for f in (area_info.get("files") or [])
    ]
    return JSONResponse({"files": files}, status_code=200, headers=base_headers)


@fridge_router.api_route("/{area}/{rel_path:path}", methods=["GET", "HEAD"])
@_retry_when_store_fails
def bo1_fridge_stream_file(
    area: str,
    rel_path: str,
    request: Request,
    user_id: str = Depends(_fridge_user_id),
) -> Response:
    base_headers = _base_cors_headers()
    if area not in ALLOWED_AREAS or not rel_path or ".." in rel_path.split("/"):
        return JSONResponse({"error": {"code": "not_found"}}, status_code=404, headers=base_headers)
    fridge = _fridge_store(request)
    if fridge is None:
        return JSONResponse({"error": {"code": "unavailable"}}, status_code=503, headers={**base_headers, "Retry-After": "5"})
    lib, index, err = _resolve_area_library(request, fridge, user_id, area, base_headers)
    if err is not None or lib is None:
        return err or JSONResponse({"error": {"code": "not_found"}}, status_code=404, headers=base_headers)

    entry = _find_entry(index or {}, area, rel_path)
    if entry is None:
        return JSONResponse({"error": {"code": "not_found"}}, status_code=404, headers=base_headers)

    size = int(entry["size"])
    wanted = fridge_cache.byte_range(request.headers.get("range"), size)
    if wanted is False:
        return JSONResponse(
            {"error": {"code": "invalid_request"}},
            status_code=416,
            headers={**base_headers, "Content-Range": f"bytes */{size}"},
        )

    headers = {
        **base_headers,
        "ETag": f'"{entry.get("sha256", "")}"',
        "Content-Type": _content_type_for(rel_path),
    }
    # Builds replace each other at one address, so the browser may keep the program but asks before each use.
    if entry.get("sha256") and wanted is None and _is_web_program(area, rel_path):
        headers["Cache-Control"] = "private, no-cache"
        if fridge_cache.etag_matches(request.headers.get("if-none-match", ""), headers["ETag"]):
            headers.pop("Content-Type")
            return Response(status_code=304, headers=headers)
    if size == 0:
        headers["Content-Length"] = "0"
        return Response(b"", status_code=200, headers=headers)

    start, end = wanted or (0, size - 1)
    served_bytes = end - start + 1
    headers["Content-Length"] = str(served_bytes)
    if wanted:
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"

    if request.method == "HEAD":
        return Response(b"", status_code=206 if wanted else 200, headers=headers)

    library_id = str(lib["id"])
    owner_user_id = _library_owner(lib, user_id)
    library_label = str(lib.get("label") or "bo1-360")
    config = fridge_routes.cache_config(request)

    # Plan which Fridge member slice(s) cover [start, end]
    slices: list[tuple[str, int, int]] = []
    if "member" in entry:
        slices.append((str(entry["member"]), start, end))
    else:
        chunk_bytes = int(entry["chunk_bytes"])
        chunks = entry.get("chunks") or []
        first_idx = start // chunk_bytes
        last_idx = end // chunk_bytes
        if first_idx < 0 or last_idx >= len(chunks):
            return JSONResponse({"error": {"code": "invalid_index"}}, status_code=500, headers=base_headers)
        for idx in range(first_idx, last_idx + 1):
            ch = chunks[idx]
            ch_base = idx * chunk_bytes
            ch_start = max(0, start - ch_base)
            ch_end = min(int(ch["size"]) - 1, end - ch_base)
            slices.append((str(ch["path"]), ch_start, ch_end))

    usage: dict[str, int] = {}
    rows = {path: hot_cache_row(fridge, config, owner_user_id, library_id, path) for path, _, _ in slices}
    cold = [path for path, row in rows.items() if row is None]
    if len(cold) < len(rows):
        usage["hot_hits"] = len(rows) - len(cold)
    if cold:
        try:
            fridge_routes.open_members(fridge, config, owner_user_id, library_id, cold, defer_metrics=usage)
        except StoreRefusal as refusal:
            return _refusal_response(refusal, base_headers)

    def record(bytes_sent: int = 0) -> None:
        counters = {**usage, **({"bytes_served": bytes_sent} if bytes_sent else {})}
        if any(counters.values()):
            fridge_routes.record_usage(
                fridge, owner_user_id, ARCADE_APP_SLUG, "arcade_map", library_label, **counters,
            )

    async def _resolve_slice(member_path: str, s_start: int, s_end: int) -> dict[str, Any] | None:
        row = rows[member_path]
        if row is not None:
            return row
        item_id = fridge_cache.item_id(library_id, member_path)
        row = await fridge_routes.wait_for_range(fridge, item_id, s_start, s_end, owner_user_id)
        if not await in_fridge_thread(config.item_path(item_id).is_file):
            return None
        if row["state"] == "hot":
            fridge_routes._hot_cache_put(
                fridge, owner_user_id, library_id, member_path, {"label": library_label}, {"size": row["size"]}, item_id,
            )
        rows[member_path] = row
        return row

    async def _stream_chunks(first_row: dict[str, Any], first_start: int, first_end: int) -> AsyncIterator[bytes]:
        sent = 0
        try:
            async for block in fridge_routes.stream(fridge, config, first_row, first_start, first_end, owner_user_id):
                sent += len(block)
                yield block
            for member_path, s_start, s_end in slices[1:]:
                try:
                    row = await _resolve_slice(member_path, s_start, s_end)
                except fridge_routes.FridgeError:
                    return
                if row is None:
                    return
                async for block in fridge_routes.stream(fridge, config, row, s_start, s_end, owner_user_id):
                    sent += len(block)
                    yield block
        finally:
            record(sent)

    async def answer() -> Response:
        # Prepare only the leading slice before starting the response so already-ready
        # leading slices stream immediately while subsequent slices thaw in parallel.
        first_path, first_start, first_end = slices[0]
        try:
            first_row = await _resolve_slice(first_path, first_start, first_end)
        except fridge_routes.FridgeError as error:
            record()
            return JSONResponse(
                {"error": {"code": error.code}},
                status_code=error.status,
                headers={**base_headers, **error.headers},
            )
        if first_row is None:
            record()
            return JSONResponse(
                {"error": {"code": "thawing"}},
                status_code=503,
                headers={**base_headers, "Retry-After": "3"},
            )
        return StreamingResponse(
            _stream_chunks(first_row, first_start, first_end),
            status_code=206 if wanted else 200,
            headers=headers,
        )

    return answer


router.include_router(web_router)
router.include_router(fridge_router)
