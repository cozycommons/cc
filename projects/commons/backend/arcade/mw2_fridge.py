"""Cozy Fridge chunk-aware Range streaming for Modern Warfare 2 Xbox 360 TU6 (WebGPU + Native).

Zero copyrighted assets are stored in Git or shared across members. Each player
freezes their own extracted Xbox 360 MW2 TU6 tree (`mw2-fridge-index.json` or
`bo1-fridge-index.json` + chunked members) into their own Cozy Fridge library
(`app='arcade'`, labels `mw2-web`, `mw2-game`, `mw2-tu6`, `mw2-360`, `mw2-mods`).
Libraries that define the same area are overlaid, newest first.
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
from typing import Any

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

logger = logging.getLogger(__name__)

MW2_FRIDGE_TOKEN_PREFIX = "mw2f."
MW2_FRIDGE_TOKEN_PURPOSE = "mw2-fridge-thaw"
MW2_FRIDGE_TOKEN_MAX_TTL_SECONDS = 6 * 3600
MW2_FRIDGE_TOKEN_TTL_SECONDS = MW2_FRIDGE_TOKEN_MAX_TTL_SECONDS
MW2_FRIDGE_TOKEN_RE = re.compile(r"^mw2f\.[A-Za-z0-9_-]{24,400}\.[A-Za-z0-9_-]{22}$")
WRONG_PURPOSE_PREFIXES = ("bo1f.", "br.", "or.", "mw2t.", "wl.", "wp.")

EXPECTED_MW2_LABELS = ("mw2-web", "mw2-game", "mw2-tu6", "mw2-360", "mw2-mods")
_EXACT_MW2_LABELS = frozenset({*EXPECTED_MW2_LABELS, "mw2mp"})
_PREFIX_MW2_LABELS = tuple(f"{label}-" for label in (*EXPECTED_MW2_LABELS, "mw2mp"))

ALLOWED_AREAS = frozenset({"game", "update", "content", "bin"})
INDEX_MEMBER_PATHS = ("bo1-fridge-index.json", "mw2-fridge-index.json")
MAX_WARM_CHUNKS = fridge_routes.MAX_WARM
DEFAULT_FRIDGE_CHUNK_BYTES = 16 << 20
AREA_SOURCE_TTL_SECONDS = 30.0
MAX_AREA_SOURCES = 64
RETRYABLE_STATUSES = frozenset({429, 503})
BOT_WARFARE_ROOT = "mods/bot_warfare/"
STORE_ERRORS = (httpx.HTTPError, APIError)

MW2_WEB_DIR = Path(__file__).with_name("mw2_web")
MW2_WEB_SHELL = MW2_WEB_DIR / "cozy_mw2_shell.html"
MW2_WEB_PRELOAD = MW2_WEB_DIR / "cozy_mw2_preload.html"
MW2_FILE_PLAN_PATH = MW2_WEB_DIR / "file_plan.json"
MW2_FILE_PLAN: dict[str, Any] = json.loads(MW2_FILE_PLAN_PATH.read_text(encoding="utf-8"))
MW2_WEB_ASSETS: dict[str, Path] = {
    "file_plan.json": MW2_FILE_PLAN_PATH,
}
MW2_WEB_CSP = (
    "default-src 'self'; "
    "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; "
    "worker-src 'self' blob:; "
    "connect-src 'self' ws: wss: blob:; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob:; "
    "base-uri 'none'; "
    "form-action 'none'; "
    "frame-ancestors 'none'; "
    "object-src 'none'"
)
MW2_WEB_HEADERS: dict[str, str] = {
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
}

# The Commons lobby embeds this page from another origin of the same site. It cannot run the game, so unlike the
# shell it may be framed, but only by these pages.
MW2_PRELOAD_PARENTS = (
    "https://cozycommons.dev",
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:8080",
    "http://127.0.0.1:8080",
)
MW2_PRELOAD_PARENT_RE = re.compile(
    r"https://[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?|http://(localhost|127\.0\.0\.1)(:[0-9]{1,5})?"
)
MW2_PRELOAD_HEADERS: dict[str, str] = {
    "Cross-Origin-Resource-Policy": "same-site",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
}

_FALLBACK_FRIDGE_TOKEN_KEY = secrets.token_bytes(32)
_INDEX_CACHE_LOCK = threading.Lock()
_INDEX_CACHE: dict[tuple[str, str, str], dict[str, Any]] = {}


def _preload_csp() -> str:
    extra = (raw.strip().rstrip("/").lower() for raw in os.environ.get("CORS_EXTRA_ORIGINS", "").split(","))
    parents = dict.fromkeys([*MW2_PRELOAD_PARENTS, *(o for o in extra if MW2_PRELOAD_PARENT_RE.fullmatch(o))])
    return (
        "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; "
        f"object-src 'none'; frame-ancestors 'self' {' '.join(parents)}"
    )


def _fridge_token_key() -> bytes:
    material = os.environ.get("ARCADE_PROFILE_TOKEN_SECRET") or os.environ.get("SUPABASE_SERVICE_KEY") or ""
    if material:
        return hashlib.sha256(f"cozy-arcade-mw2-fridge-v1:{material}".encode("utf-8")).digest()
    return _FALLBACK_FRIDGE_TOKEN_KEY


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _b64url_decode(raw: str) -> bytes:
    return base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4))


def _hmac_sig16(key: bytes, payload: str) -> str:
    return _b64url_encode(hmac.new(key, payload.encode("ascii"), hashlib.sha256).digest()[:16])


def issue_mw2_fridge_token(user_id: str, *, ttl_seconds: int = MW2_FRIDGE_TOKEN_TTL_SECONDS) -> dict[str, Any]:
    uid = str(user_id or "")[:64]
    if not uid:
        raise ValueError("Invalid user id")
    ttl = max(60, min(MW2_FRIDGE_TOKEN_MAX_TTL_SECONDS, int(ttl_seconds)))
    exp = int(time.time()) + ttl
    raw = json.dumps(
        {"p": MW2_FRIDGE_TOKEN_PURPOSE, "u": uid, "e": exp, "n": secrets.token_hex(6)},
        separators=(",", ":"),
    ).encode("utf-8")
    payload = _b64url_encode(raw)
    sig = _hmac_sig16(_fridge_token_key(), payload)
    return {
        "token": f"{MW2_FRIDGE_TOKEN_PREFIX}{payload}.{sig}",
        "expires_at": exp,
        "purpose": MW2_FRIDGE_TOKEN_PURPOSE,
    }


def verify_mw2_fridge_token(token: Any) -> dict[str, Any] | None:
    if not isinstance(token, str):
        return None
    if token.startswith(WRONG_PURPOSE_PREFIXES) or not MW2_FRIDGE_TOKEN_RE.fullmatch(token):
        return None
    payload, _, sig = token.removeprefix(MW2_FRIDGE_TOKEN_PREFIX).partition(".")
    if not hmac.compare_digest(sig, _hmac_sig16(_fridge_token_key(), payload)):
        return None
    try:
        claims = json.loads(_b64url_decode(payload).decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None
    if not isinstance(claims, dict):
        return None
    if claims.get("p") != MW2_FRIDGE_TOKEN_PURPOSE:
        return None
    uid, exp = claims.get("u"), claims.get("e")
    if (
        not isinstance(uid, str)
        or not uid
        or not isinstance(exp, int)
        or isinstance(exp, bool)
        or exp < int(time.time())
    ):
        return None
    return {"user_id": uid, "expires_at": exp}


class IndexThawing(Exception):
    """Leaves the worker thread and lock while waiting for a library index to thaw."""

    def __init__(self, fridge: FridgeStore, item_id: str, user_id: str) -> None:
        super().__init__(item_id)
        self.fridge, self.item_id, self.user_id = fridge, item_id, user_id


def _retry_when_store_fails(endpoint: Callable[..., Any]) -> Callable[..., Any]:
    @wraps(endpoint)
    async def guarded(*args: Any, request: Request, **kwargs: Any) -> Any:
        request.state.mw2_index_refusals = {}
        try:
            while True:
                try:
                    return await fridge_routes.finished(await in_fridge_thread(endpoint, *args, request=request, **kwargs))
                except IndexThawing as cold:
                    try:
                        await fridge_routes.wait_for(cold.fridge, cold.item_id, 0, cold.user_id)
                    except fridge_routes.FridgeError as refusal:
                        request.state.mw2_index_refusals[cold.item_id] = refusal
        except STORE_ERRORS:
            logger.warning("mw2 fridge store call failed", exc_info=True)
            return _refusal_response(StoreRefusal("unavailable"), _base_headers())

    return guarded


def _matches_mw2_label(label: str) -> bool:
    norm = (label or "").strip().lower()
    return norm in _EXACT_MW2_LABELS or norm.startswith(_PREFIX_MW2_LABELS)


def _library_owner(lib: dict[str, Any], user_id: str) -> str:
    return str(lib.get("owner_user_id") or user_id)


def _mw2_libraries(fridge: FridgeStore, user_id: str) -> list[dict[str, Any]]:
    """The player's own Xbox 360 MW2 libraries, newest first. A test account also gets its owner's."""
    entries = [e for e in fridge.library(user_id, ARCADE_APP_SLUG) if _matches_mw2_label(e.get("label", ""))]
    allowed = {user_id}
    if any(_library_owner(entry, user_id) != user_id for entry in entries):
        allowed.add(fridge.test_account_owner(user_id) or user_id)
    readable = [entry for entry in entries if _library_owner(entry, user_id) in allowed]
    readable.sort(key=_published_sort_key, reverse=True)
    return readable


def _base_headers() -> dict[str, str]:
    return {
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Embedder-Policy": "require-corp",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Accept-Ranges": "bytes",
    }


def _is_safe_rel_path(rel_path: str) -> bool:
    if not rel_path or "\x00" in rel_path or "\\" in rel_path or rel_path.startswith("/"):
        return False
    parts = rel_path.split("/")
    return all(part not in ("", ".", "..") for part in parts)


def _resolve_area_sources(
    request: Request,
    fridge: FridgeStore,
    user_id: str,
    area: str,
    base_headers: dict[str, str],
) -> tuple[list[tuple[dict[str, Any], dict[str, Any]]], Response | None, int | None]:
    """Every readable ``(library, index)`` that defines ``area``, newest first.

    When a library has a retryable error, returns ``(sources, err, err_pos)`` where ``err_pos`` is the number of
    newer readable sources before the first failed library so callers never serve an older copy past a failed newer one.
    """
    source = state_ttl_cache(request, "mw2_area_sources", max_entries=MAX_AREA_SOURCES).of((user_id, area))
    with source.lock:
        if time.monotonic() < source.expires_at and source.value is not None:
            return source.value, None, None
        sources, error, err_pos = _look_up_area_sources(request, fridge, user_id, area, base_headers)
        if error is None:
            source.value = sources
            source.expires_at = time.monotonic() + AREA_SOURCE_TTL_SECONDS
        return sources, error, err_pos


def _look_up_area_sources(
    request: Request,
    fridge: FridgeStore,
    user_id: str,
    area: str,
    base_headers: dict[str, str],
) -> tuple[list[tuple[dict[str, Any], dict[str, Any]]], Response | None, int | None]:
    sources: list[tuple[dict[str, Any], dict[str, Any]]] = []
    retryable_err: Response | None = None
    retryable_pos: int | None = None
    last_err: Response | None = None
    for lib in _mw2_libraries(fridge, user_id):
        index, _index_path, err = _load_mw2_index(request, fridge, user_id, lib, base_headers)
        if err is not None:
            last_err = err
            if err.status_code in RETRYABLE_STATUSES and retryable_err is None:
                retryable_err = err
                retryable_pos = len(sources)
            continue
        if index is not None and isinstance((index.get("areas") or {}).get(area), dict):
            sources.append((lib, index))
    if retryable_err is not None:
        return sources, retryable_err, retryable_pos
    if sources:
        return sources, None, None
    return [], last_err or JSONResponse({"error": {"code": "not_found"}}, status_code=404, headers=base_headers), 0


def _path_key(path: Any) -> str:
    return str(path or "").replace("\\", "/").lstrip("/").lower()


def _load_mw2_index(
    request: Request,
    fridge: FridgeStore,
    user_id: str,
    lib: dict[str, Any],
    base_headers: dict[str, str],
) -> tuple[dict[str, Any] | None, str | None, Response | None]:
    library_id = str(lib.get("id") or "")
    library_label = str(lib.get("label") or "mw2-360")
    config = fridge_routes.cache_config(request)
    fridge_routes.maybe_sweep(fridge, config)

    owner_user_id = _library_owner(lib, user_id)
    last_refusal: StoreRefusal | None = None
    for index_member_path in INDEX_MEMBER_PATHS:
        try:
            opened = fridge_routes.open_members(
                fridge,
                config,
                owner_user_id,
                library_id,
                [index_member_path],
                endpoint="arcade_map",
                app=ARCADE_APP_SLUG,
                library_label=library_label,
            )
        except StoreRefusal as refusal:
            last_refusal = refusal
            if refusal.code == "not_found":
                continue
            return None, None, _refusal_response(refusal, base_headers)

        item_key = fridge_cache.item_id(library_id, index_member_path)
        sha = str(opened[0].get("sha256") or "") if opened else ""
        if sha:
            with _INDEX_CACHE_LOCK:
                cached = _INDEX_CACHE.get((library_id, index_member_path, sha))
                if cached is not None:
                    return cached, index_member_path, None

        err = request.state.mw2_index_refusals.get(item_key)
        if err is not None:
            return None, None, JSONResponse(
                {"error": {"code": err.code}},
                status_code=err.status,
                headers={**base_headers, **err.headers},
            )

        row = fridge.item(item_key)
        if row is None or (row["state"] != "hot" and not row["bytes_ready"]):
            raise IndexThawing(fridge, item_key, owner_user_id)

        path = config.item_path(row["item_id"])
        if not path.is_file() or (row.get("size", 0) > 0 and path.stat().st_size < row["size"]):
            return None, None, JSONResponse(
                {"error": {"code": "thawing"}},
                status_code=503,
                headers={**base_headers, "Retry-After": "3"},
            )

        try:
            parsed = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None, None, JSONResponse({"error": {"code": "invalid_index"}}, status_code=500, headers=base_headers)

        if sha:
            with _INDEX_CACHE_LOCK:
                if len(_INDEX_CACHE) > 32:
                    _INDEX_CACHE.clear()
                _INDEX_CACHE[(library_id, index_member_path, sha)] = parsed
        return parsed, index_member_path, None

    if last_refusal is not None:
        return None, None, _refusal_response(last_refusal, base_headers)
    return None, None, JSONResponse({"error": {"code": "not_found"}}, status_code=404, headers=base_headers)


def _content_type_for(rel_path: str) -> str:
    lower = rel_path.lower()
    if lower.endswith(".wasm"):
        return "application/wasm"
    if lower.endswith((".js", ".mjs")):
        return "text/javascript; charset=utf-8"
    if lower.endswith(".json"):
        return "application/json"
    return "application/octet-stream"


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


def _warm_members_for_map(index: dict[str, Any], map_name: str | None, *, index_member_path: str = INDEX_MEMBER_PATHS[0]) -> list[str]:
    members: list[str] = [index_member_path]
    seen: set[str] = {index_member_path}

    def add_entry(entry: dict[str, Any], only: tuple[int, ...] | None = None) -> None:
        if "member" in entry:
            m = str(entry["member"])
            if m not in seen and _is_safe_rel_path(m):
                seen.add(m)
                members.append(m)
        else:
            chunks = entry.get("chunks") or []
            for idx in range(len(chunks)) if only is None else only:
                if idx < 0 or idx >= len(chunks):
                    continue
                m = str(chunks[idx]["path"])
                if m not in seen and _is_safe_rel_path(m):
                    seen.add(m)
                    members.append(m)

    # Always warm update/ (TU6 patch_mp.ff, dlc1_ui_mp.ff, dlc2_ui_mp.ff)
    for entry in ((index.get("areas") or {}).get("update") or {}).get("files") or []:
        add_entry(entry)

    # Always warm web WASM64 binary + JS loader when present in bin/
    for entry in ((index.get("areas") or {}).get("bin") or {}).get("files") or []:
        rel = str(entry.get("path") or "").lstrip("/").replace("\\", "/").lower()
        if rel in ("web/mw2mp.js", "web/mw2mp.wasm", "bin/web/mw2mp.js", "bin/web/mw2mp.wasm"):
            add_entry(entry)

    game_files = {
        str(entry.get("path") or "").rsplit("/", 1)[-1].lower(): entry
        for entry in ((index.get("areas") or {}).get("game") or {}).get("files") or []
    }

    core_game = ["default_mp.xex", "code_post_gfx_mp.ff", "common_mp.ff", "ui_mp.ff"]
    if map_name:
        map_info = (MW2_FILE_PLAN.get("maps") or {}).get(map_name)
        if isinstance(map_info, dict) and isinstance(map_info.get("files"), list):
            core_game.extend(str(f).lower() for f in map_info["files"])
        else:
            core_game.extend([f"{map_name.lower()}.ff", f"{map_name.lower()}_load.ff"])

    for leaf in core_game:
        if leaf in game_files:
            add_entry(game_files[leaf])

    bot_files = {f"{BOT_WARFARE_ROOT}scriptdata/botnames.txt"}
    if map_name:
        bot_files.add(f"{BOT_WARFARE_ROOT}scriptdata/waypoints/{map_name.lower()}_wp.csv")
    for entry in ((index.get("areas") or {}).get("game") or {}).get("files") or []:
        key = _path_key(entry.get("path"))
        if key in bot_files or key.startswith((f"{BOT_WARFARE_ROOT}maps/", f"{BOT_WARFARE_ROOT}scripts/")):
            add_entry(entry)

    default_chunks: dict[str, list[int] | None] = MW2_FILE_PLAN.get("default_warm_chunks") or {}
    for leaf, only in default_chunks.items():
        if leaf in game_files:
            add_entry(game_files[leaf], None if only is None else tuple(int(i) for i in only))

    return members[:MAX_WARM_CHUNKS]


async def _fridge_user_id(request: Request) -> str:
    token = (request.headers.get("x-cozy-fridge-token") or "").strip()
    if token:
        claims = verify_mw2_fridge_token(token)
        if claims is None:
            raise HTTPException(401, "Invalid or expired MW2 Fridge token.")
        return claims["user_id"]
    user = await run_in_threadpool(current_user, request, await bearer(request))
    uid = str(getattr(user, "id", "") or "")
    if not uid:
        raise HTTPException(401, "Sign in with Cozy Commons to access your MW2 Fridge library.")
    return uid


class Mw2FridgeTokenRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ttl_seconds: int = Field(default=MW2_FRIDGE_TOKEN_TTL_SECONDS, ge=60, le=MW2_FRIDGE_TOKEN_MAX_TTL_SECONDS)


class Mw2FridgeWarmRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    map: str | None = Field(default=None, max_length=64)


router = APIRouter(prefix="/mw2", tags=["arcade-mw2-fridge"])
fridge_router = APIRouter(prefix="/fridge", tags=["arcade-mw2-fridge"])
web_router = APIRouter(prefix="/web", tags=["arcade-mw2-web"])


@web_router.get("")
def mw2_web_redirect(request: Request) -> RedirectResponse:
    query = f"?{request.url.query}" if request.url.query else ""
    return RedirectResponse(url=f"/arcade/mw2/web/{query}", status_code=307, headers=MW2_WEB_HEADERS)


@web_router.get("/")
def mw2_web_shell() -> Response:
    if not MW2_WEB_SHELL.is_file():
        return JSONResponse({"error": {"code": "not_found"}}, status_code=404, headers=MW2_WEB_HEADERS)
    return FileResponse(
        MW2_WEB_SHELL,
        media_type="text/html; charset=utf-8",
        headers={**MW2_WEB_HEADERS, "Content-Security-Policy": MW2_WEB_CSP},
    )


@web_router.get("/preload")
def mw2_web_preload() -> Response:
    """The page the lobby embeds hidden, to put the game's files in the game page's own browser cache."""
    return FileResponse(
        MW2_WEB_PRELOAD,
        media_type="text/html; charset=utf-8",
        headers={**MW2_PRELOAD_HEADERS, "Content-Security-Policy": _preload_csp()},
    )


@web_router.get("/{asset}")
def mw2_web_asset(asset: str) -> Response:
    path = MW2_WEB_ASSETS.get(asset)
    if path is None or not path.is_file():
        return JSONResponse({"error": {"code": "not_found"}}, status_code=404, headers=MW2_WEB_HEADERS)
    media_type = "application/json; charset=utf-8" if path.suffix == ".json" else "text/javascript; charset=utf-8"
    return FileResponse(path, media_type=media_type, headers=MW2_WEB_HEADERS)


@fridge_router.post("/token")
async def mw2_fridge_mint_token(
    response: Response,
    body: Mw2FridgeTokenRequest | None = None,
    user: Any = Depends(current_user_live_arcade),
) -> dict[str, Any]:
    require_live_user(user, allow_test_accounts=True)
    response.headers["Cache-Control"] = "private, no-store"
    ttl = body.ttl_seconds if body is not None else MW2_FRIDGE_TOKEN_TTL_SECONDS
    return issue_mw2_fridge_token(str(user.id), ttl_seconds=ttl)


@fridge_router.get("/status")
@_retry_when_store_fails
def mw2_fridge_status(
    request: Request,
    response: Response,
    user_id: str = Depends(_fridge_user_id),
) -> dict[str, Any]:
    response.headers["Cache-Control"] = "private, no-store"
    fridge = _fridge_store(request)
    if fridge is None:
        return {"ready": False, "reason": "fridge_unavailable"}
    libs = _mw2_libraries(fridge, user_id)
    if not libs:
        return {"ready": False, "reason": "no_mw2_library", "expected_labels": list(EXPECTED_MW2_LABELS)}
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
def mw2_fridge_warm(
    request: Request,
    body: Mw2FridgeWarmRequest | None = None,
    user_id: str = Depends(_fridge_user_id),
) -> Response:
    base_headers = _base_headers()
    fridge = _fridge_store(request)
    if fridge is None:
        return JSONResponse({"error": {"code": "unavailable"}}, status_code=503, headers={**base_headers, "Retry-After": "5"})
    libs = _mw2_libraries(fridge, user_id)
    if not libs:
        return JSONResponse({"error": {"code": "not_found"}}, status_code=404, headers=base_headers)
    req = body or Mw2FridgeWarmRequest()
    config = fridge_routes.cache_config(request)
    all_states: dict[str, str] = {}
    queued_total = 0
    seen_files: set[tuple[str, str]] = set()
    last_err: Response | None = None
    for lib in libs:
        index, index_member_path, err = _load_mw2_index(request, fridge, user_id, lib, base_headers)
        if err is not None:
            last_err = err
            continue
        # Files a newer library already provides are never streamed from this one.
        visible_areas: dict[str, dict[str, Any]] = {}
        for area, info in ((index or {}).get("areas") or {}).items():
            if not isinstance(info, dict):
                continue
            files = [e for e in info.get("files") or [] if (area, _path_key(e.get("path"))) not in seen_files]
            seen_files.update((area, _path_key(e.get("path"))) for e in files)
            visible_areas[area] = {**info, "files": files}
        index_path = index_member_path or INDEX_MEMBER_PATHS[0]
        members = _warm_members_for_map({**(index or {}), "areas": visible_areas}, req.map, index_member_path=index_path)
        if members == [index_path]:
            continue
        try:
            opened = fridge_routes.open_members(
                fridge,
                config,
                _library_owner(lib, user_id),
                str(lib["id"]),
                members,
                endpoint="fridge_warm",
                app=ARCADE_APP_SLUG,
                library_label=str(lib.get("label") or "mw2-360"),
            )
        except StoreRefusal as refusal:
            last_err = _refusal_response(refusal, base_headers)
            continue
        queued_total += len(members)
        for item in opened:
            all_states[str(item["path"])] = str(item["state"])
    if last_err is not None and not all_states:
        return last_err
    return JSONResponse(
        {
            "library_label": str(libs[0].get("label") or ""),
            "map": req.map,
            "queued_members": queued_total,
            "states": all_states,
        },
        status_code=200,
        headers=base_headers,
    )


@fridge_router.get("/{area}/manifest.json")
@_retry_when_store_fails
def mw2_fridge_manifest(
    area: str,
    request: Request,
    user_id: str = Depends(_fridge_user_id),
) -> Response:
    base_headers = _base_headers()
    if area not in ALLOWED_AREAS:
        return JSONResponse({"error": {"code": "not_found"}}, status_code=404, headers=base_headers)
    fridge = _fridge_store(request)
    if fridge is None:
        return JSONResponse({"error": {"code": "unavailable"}}, status_code=503, headers={**base_headers, "Retry-After": "5"})
    sources, err, _err_pos = _resolve_area_sources(request, fridge, user_id, area, base_headers)
    if err is not None:
        return err
    files: dict[str, dict[str, Any]] = {}
    for _lib, index in sources:
        for f in index["areas"][area].get("files") or []:
            files.setdefault(
                _path_key(f["path"]),
                {"path": f["path"], "size": int(f["size"]), "sha256": str(f.get("sha256") or "")},
            )
    return JSONResponse({"files": list(files.values())}, status_code=200, headers=base_headers)


@fridge_router.api_route("/{area}/{rel_path:path}", methods=["GET", "HEAD"])
@_retry_when_store_fails
def mw2_fridge_stream_file(
    area: str,
    rel_path: str,
    request: Request,
    user_id: str = Depends(_fridge_user_id),
) -> Response:
    base_headers = _base_headers()
    if area not in ALLOWED_AREAS or not _is_safe_rel_path(rel_path):
        return JSONResponse({"error": {"code": "not_found"}}, status_code=404, headers=base_headers)
    fridge = _fridge_store(request)
    if fridge is None:
        return JSONResponse({"error": {"code": "unavailable"}}, status_code=503, headers={**base_headers, "Retry-After": "5"})
    sources, err, err_pos = _resolve_area_sources(request, fridge, user_id, area, base_headers)
    for pos, (lib, index) in enumerate(sources):
        if err is not None and err_pos is not None and pos >= err_pos:
            return err
        entry = _find_entry(index, area, rel_path)
        if entry is not None:
            break
    else:
        return err or JSONResponse({"error": {"code": "not_found"}}, status_code=404, headers=base_headers)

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
    if entry.get("sha256") and wanted is None and _is_web_program(area, rel_path):
        headers["Cache-Control"] = "private, no-cache"
        if fridge_cache.etag_matches(request.headers.get("if-none-match", ""), headers["ETag"]):
            headers.pop("Content-Type")
            return Response(status_code=304, headers=headers)
    if size == 0:
        headers["Content-Length"] = "0"
        return Response(b"", status_code=200, headers=headers)

    start, end = wanted or (0, size - 1)
    headers["Content-Length"] = str(end - start + 1)
    if wanted:
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"

    if request.method == "HEAD":
        return Response(b"", status_code=206 if wanted else 200, headers=headers)

    library_id = str(lib["id"])
    owner_user_id = _library_owner(lib, user_id)
    library_label = str(lib.get("label") or "mw2-360")
    config = fridge_routes.cache_config(request)

    slices: list[tuple[str, int, int]] = []
    if "member" in entry:
        member_path = str(entry["member"])
        if not _is_safe_rel_path(member_path):
            return JSONResponse({"error": {"code": "invalid_index"}}, status_code=500, headers=base_headers)
        slices.append((member_path, start, end))
    else:
        chunk_bytes = int(entry.get("chunk_bytes") or index.get("chunk_bytes") or DEFAULT_FRIDGE_CHUNK_BYTES)
        chunks = entry.get("chunks") or []
        first_idx = start // chunk_bytes
        last_idx = end // chunk_bytes
        if first_idx < 0 or last_idx >= len(chunks):
            return JSONResponse({"error": {"code": "invalid_index"}}, status_code=500, headers=base_headers)
        for idx in range(first_idx, last_idx + 1):
            ch = chunks[idx]
            ch_path = str(ch["path"])
            if not _is_safe_rel_path(ch_path):
                return JSONResponse({"error": {"code": "invalid_index"}}, status_code=500, headers=base_headers)
            ch_base = idx * chunk_bytes
            ch_start = max(0, start - ch_base)
            ch_end = min(int(ch["size"]) - 1, end - ch_base)
            slices.append((ch_path, ch_start, ch_end))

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
