"""Serve Arcade web-bundle map assets on demand from the signed-in owner's Cozy Fridge library.

When a member launches a web_bundle game (such as Halo CE or openbf) through ``/arcade/w/{ticket}/``,
the launch ticket carries their verified Commons ``user_id`` and ``game`` id. If a map file
is not present in the local ephemeral cache, Arcade checks the member's own (or shared)
``app='arcade'`` Fridge libraries whose label matches the game id (``<game>`` or ``<game>-*``),
reserves and thaws the requested game-allowed member (such as ``.map`` / ``loading.tga`` for
Halo CE, or ``paks.json`` / ``catalog.json`` / ``.pak`` chunks for openbf) into Fridge's
bounded VPS hot cache, and streams it with Range support.
"""
from __future__ import annotations

import logging
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Generic, TypeVar

import httpx
from fastapi import Request, Response
from fastapi.responses import JSONResponse, StreamingResponse
from postgrest.exceptions import APIError

from fridge import cache as fridge_cache
from fridge import routes as fridge_routes
from fridge.store import Store as FridgeStore
from fridge.store import StoreRefusal

from . import controls
from .ephemeral_cache import is_allowed_asset_name

logger = logging.getLogger(__name__)

ARCADE_APP_SLUG = "arcade"
MAX_FRIDGE_MEMBERS_PER_LIBRARY = 2000
MAX_WARM_MAPS = 64
LISTING_TTL_SECONDS = 30.0
MAX_LISTINGS = 64
STORE_ERRORS = (httpx.HTTPError, APIError)
_EPOCH_MIN = datetime.min.replace(tzinfo=timezone.utc)


@dataclass(frozen=True)
class FridgeMapAsset:
    library_id: str
    library_label: str
    member_path: str
    name: str
    size: int
    sha256: str
    state: str
    bytes_ready: int
    library_owner_id: str = ""


K = TypeVar("K")
V = TypeVar("V")


@dataclass
class TTLCacheSlot(Generic[V]):
    lock: threading.Lock = field(default_factory=threading.Lock)
    expires_at: float = float("-inf")
    value: V | None = None


class BoundedTTLCache(Generic[K, V]):
    """Thread-safe bounded LRU mapping of keys to per-key locked TTL slots."""

    def __init__(self, max_entries: int = MAX_LISTINGS) -> None:
        self._max_entries = max(1, int(max_entries))
        self._lock = threading.Lock()
        self._slots: dict[K, TTLCacheSlot[V]] = {}

    def of(self, key: K) -> TTLCacheSlot[V]:
        with self._lock:
            slot = self._slots.pop(key, None) or TTLCacheSlot()
            while len(self._slots) >= self._max_entries:
                self._slots.pop(next(iter(self._slots)))
            self._slots[key] = slot
            return slot


_state_caches_guard = threading.Lock()


def state_ttl_cache(request: Request, attr_name: str, *, max_entries: int = MAX_LISTINGS) -> BoundedTTLCache[Any, Any]:
    state = request.app.state
    with _state_caches_guard:
        cache = getattr(state, attr_name, None)
        if cache is None:
            cache = BoundedTTLCache(max_entries=max_entries)
            setattr(state, attr_name, cache)
        return cache


def _listing_for(request: Request, owner_user_id: str, game_id: str) -> TTLCacheSlot[list[FridgeMapAsset]]:
    return state_ttl_cache(request, "arcade_fridge_listings", max_entries=MAX_LISTINGS).of((owner_user_id, game_id))


def _fridge_store(request: Request | None) -> FridgeStore | None:
    if request is None:
        return None
    injected = getattr(request.app.state, "fridge_store", None)
    if injected is not None:
        return injected
    supabase = getattr(request.app.state, "fridge_supabase", None)
    if supabase is None:
        return None
    return FridgeStore(supabase)


_MW2_X360_EXACT_LABELS = frozenset({"mw2-web", "mw2-game", "mw2-tu6", "mw2-360", "mw2mp"})
_MW2_X360_PREFIX_LABELS = tuple(f"{prefix}-" for prefix in _MW2_X360_EXACT_LABELS)


def _matches_game_label(label: str, game_id: str) -> bool:
    normalized = (label or "").strip().lower()
    target = (game_id or "").strip().lower()
    if not normalized or not target:
        return False
    if target == "mw2" and (normalized in _MW2_X360_EXACT_LABELS or normalized.startswith(_MW2_X360_PREFIX_LABELS)):
        return False
    return normalized == target or normalized.startswith(f"{target}-")


def _member_basename(path: str) -> str:
    return path.rsplit("/", 1)[-1]


def _published_sort_key(row: dict) -> tuple[datetime, str]:
    raw = str(row.get("published_at") or "").strip()
    parsed = _EPOCH_MIN
    if raw:
        try:
            dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
            parsed = dt.astimezone(timezone.utc) if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
        except ValueError:
            parsed = _EPOCH_MIN
    return parsed, str(row.get("id") or "")


def _refusal_response(refusal: StoreRefusal, base_headers: dict[str, str]) -> JSONResponse:
    status = fridge_routes.REFUSALS.get(refusal.code, 503)
    headers: dict[str, str] = {**base_headers, "X-Content-Type-Options": "nosniff"}
    if status == 503:
        headers["Retry-After"] = "5"
    return JSONResponse({"error": {"code": refusal.code}}, status_code=status, headers=headers)


def list_fridge_files(
    request: Request | None, owner_user_id: str | None, game_id: str, *, strict: bool = False,
) -> list[FridgeMapAsset]:
    """Return every allowed file, with its library path, from the owner's app-scoped Fridge libraries matching ``game_id``."""
    if not owner_user_id or not controls.GAME_ID.fullmatch(game_id):
        return []
    fridge = _fridge_store(request)
    if fridge is None:
        return []
    try:
        entries = _matching_libraries(fridge, owner_user_id, game_id)
    except Exception:
        logger.warning("arcade fridge library lookup failed for game %s", game_id, exc_info=True)
        if strict:
            raise
        return []
    found: list[FridgeMapAsset] = []
    for entry in entries:
        try:
            found.extend(_library_files(fridge, entry, owner_user_id, game_id))
        except Exception:
            logger.warning("arcade fridge member lookup failed for library %s", entry["id"], exc_info=True)
            if strict:
                raise
    return found


def _matching_libraries(
    fridge: FridgeStore, owner_user_id: str, game_id: str, *, include_shared: bool = True,
) -> list[dict]:
    tested = None
    if not include_shared and hasattr(fridge, "owned_library"):
        tested = fridge.test_account_owner(owner_user_id)
        entries = fridge.library(owner_user_id, ARCADE_APP_SLUG) if tested else fridge.owned_library(owner_user_id, ARCADE_APP_SLUG)
    else:
        entries = fridge.library(owner_user_id, ARCADE_APP_SLUG)
    matching = [
        entry for entry in entries
        if entry.get("id")
        and (include_shared or not entry.get("shared") or (tested and entry.get("owner_user_id") == tested))
        and _matches_game_label(entry.get("label", ""), game_id)
    ]
    matching.sort(key=lambda entry: (not entry.get("shared"), _published_sort_key(entry)), reverse=True)
    return matching


def _library_files(
    fridge: FridgeStore, entry: dict, owner_user_id: str, game_id: str,
    allowed: Callable[[str, str], bool] = is_allowed_asset_name,
) -> list[FridgeMapAsset]:
    library_id = str(entry["id"])
    found: list[FridgeMapAsset] = []
    cursor: str | None = None
    seen = 0
    while seen < MAX_FRIDGE_MEMBERS_PER_LIBRARY:
        page_limit = min(fridge_routes.MEMBER_PAGE, MAX_FRIDGE_MEMBERS_PER_LIBRARY - seen)
        page = fridge.members(library_id, cursor, page_limit)
        if not page:
            break
        seen += len(page)
        paths = [member["path"] for member in page]
        cache_rows = {row["path"]: row for row in fridge.items_between(library_id, min(paths), max(paths))}
        for member in page:
            member_path = member["path"]
            name = _member_basename(member_path)
            if not allowed(name, game_id):
                continue
            cached = cache_rows.get(member_path)
            found.append(FridgeMapAsset(
                library_id=library_id,
                library_label=str(entry.get("label") or ""),
                member_path=member_path,
                name=name,
                size=int(member["size"]),
                sha256=str(member["sha256"]),
                state=str(cached["state"]) if cached else "cold",
                bytes_ready=int(cached["bytes_ready"]) if cached else 0,
                library_owner_id=str(entry.get("owner_user_id") or owner_user_id),
            ))
        if len(page) < page_limit:
            break
        next_cursor = page[-1]["path"]
        if next_cursor == cursor:
            break
        cursor = next_cursor
    return found


def _find_fridge_file(
    request: Request,
    fridge: FridgeStore,
    owner_user_id: str,
    game_id: str,
    matches: Callable[[FridgeMapAsset], bool],
) -> FridgeMapAsset | None:
    listing = _listing_for(request, owner_user_id, game_id)
    with listing.lock:
        if time.monotonic() < listing.expires_at and listing.value is not None:
            asset = next(filter(matches, listing.value), None)
            if asset is not None:
                return asset
        _refresh(listing, fridge, owner_user_id, game_id)
        return next(filter(matches, listing.value or ()), None)


def _refresh(listing: TTLCacheSlot[list[FridgeMapAsset]], fridge: FridgeStore, owner_user_id: str, game_id: str) -> None:
    listing.value = [
        asset
        for entry in _matching_libraries(fridge, owner_user_id, game_id)
        for asset in _library_files(fridge, entry, owner_user_id, game_id)
    ]
    listing.expires_at = time.monotonic() + LISTING_TTL_SECONDS


def recent_fridge_names(request: Request, owner_user_id: str, game_id: str) -> set[str]:
    """Return the lower-case names of the owner's files, at most ``LISTING_TTL_SECONDS`` old, for pages that poll."""
    fridge = _fridge_store(request)
    if fridge is None:
        return set()
    listing = _listing_for(request, owner_user_id, game_id)
    with listing.lock:
        if time.monotonic() >= listing.expires_at:
            try:
                _refresh(listing, fridge, owner_user_id, game_id)
            except STORE_ERRORS:
                logger.warning("arcade fridge listing failed for game %s", game_id, exc_info=True)
        return {asset.name.lower() for asset in (listing.value or ())}


def list_fridge_maps(request: Request | None, owner_user_id: str | None, game_id: str) -> dict[str, FridgeMapAsset]:
    """Return allowed map files by file name, preferring shared then newest libraries."""
    found: dict[str, FridgeMapAsset] = {}
    seen_lower: set[str] = set()
    for asset in list_fridge_files(request, owner_user_id, game_id):
        lower = asset.name.lower()
        if lower in seen_lower:
            continue
        seen_lower.add(lower)
        found[asset.name] = asset
    return found


def own_fridge_files(
    request: Request, owner_user_id: str, label: str, allowed: Callable[[str, str], bool],
) -> list[FridgeMapAsset]:
    """Return the owner's files from their own libraries, at most ``LISTING_TTL_SECONDS`` old. Never ones shared with them,
    except that a test account stands in for the admin who made it."""
    fridge = _fridge_store(request)
    if fridge is None:
        return []
    listing = _listing_for(request, owner_user_id, f"own:{label}")
    with listing.lock:
        if time.monotonic() >= listing.expires_at:
            listing.files = [
                asset
                for entry in _matching_libraries(fridge, owner_user_id, label, include_shared=False)
                for asset in _library_files(fridge, entry, owner_user_id, label, allowed)
            ]
            listing.expires_at = time.monotonic() + LISTING_TTL_SECONDS
        return list(listing.files)


def warm_fridge_file(request: Request, owner_user_id: str, asset: FridgeMapAsset) -> None:
    fridge = _fridge_store(request)
    if fridge is None or asset.state != "cold":
        return
    try:
        fridge_routes.open_members(
            fridge, fridge_routes.cache_config(request), asset.library_owner_id or owner_user_id, asset.library_id, [asset.member_path],
        )
    except (StoreRefusal, *STORE_ERRORS):
        logger.warning("arcade fridge warm failed for library %s", asset.library_id, exc_info=True)


def stream_fridge_file(
    request: Request, owner_user_id: str, asset: FridgeMapAsset, base_headers: dict[str, str],
    content_type: str = "application/octet-stream",
) -> fridge_routes.Reply:
    fridge = _fridge_store(request)
    if fridge is None:
        return _refusal_response(StoreRefusal("unavailable"), base_headers)
    if asset.library_owner_id not in ("", owner_user_id):
        try:
            if not fridge.accessible_library(owner_user_id, asset.library_id):
                return _refusal_response(StoreRefusal("not_found"), base_headers)
        except STORE_ERRORS:
            return _refusal_response(StoreRefusal("unavailable"), base_headers)
    return _stream_asset(request, fridge, owner_user_id, asset, base_headers, content_type)


def fridge_files_listing(request: Request, owner_user_id: str, game_id: str, base_headers: dict[str, str]) -> JSONResponse:
    """List the owner's Fridge files for a web_bundle game with their library paths."""
    try:
        assets = list_fridge_files(request, owner_user_id, game_id, strict=True)
    except Exception:
        return _refusal_response(StoreRefusal("unavailable"), base_headers)
    seen: set[str] = set()
    files = []
    for asset in assets:
        key = asset.member_path.lower()
        if key in seen:
            continue
        seen.add(key)
        files.append({
            "path": asset.member_path,
            "size": asset.size,
            "sha256": asset.sha256,
            "state": asset.state,
            "bytes_ready": asset.bytes_ready,
        })
    return JSONResponse(
        {"game": game_id, "files": files},
        headers={**base_headers, "X-Content-Type-Options": "nosniff"},
    )


def serve_fridge_file(
    request: Request,
    owner_user_id: str,
    game_id: str,
    member_path: str,
    base_headers: dict[str, str],
) -> fridge_routes.Reply | None:
    """Serve one Fridge file by its library path, thawing into the VPS hot cache on demand."""
    if not owner_user_id or not controls.GAME_ID.fullmatch(game_id):
        return None
    fridge = _fridge_store(request)
    if fridge is None or not is_allowed_asset_name(_member_basename(member_path), game_id):
        return None
    wanted = member_path.lower()
    return _serve_matching(request, fridge, owner_user_id, game_id, lambda item: item.member_path.lower() == wanted, base_headers)


def serve_fridge_map(
    request: Request,
    owner_user_id: str,
    game_id: str,
    filename: str,
    base_headers: dict[str, str],
) -> fridge_routes.Reply | None:
    """Serve a map file from the owner's Fridge library, thawing into the VPS hot cache on demand."""
    if not owner_user_id or not controls.GAME_ID.fullmatch(game_id) or not is_allowed_asset_name(filename, game_id):
        return None
    fridge = _fridge_store(request)
    if fridge is None:
        return None
    wanted = filename.lower()
    return _serve_matching(request, fridge, owner_user_id, game_id, lambda item: item.name.lower() == wanted, base_headers)


def _serve_matching(
    request: Request,
    fridge: FridgeStore,
    owner_user_id: str,
    game_id: str,
    matches: Callable[[FridgeMapAsset], bool],
    base_headers: dict[str, str],
) -> fridge_routes.Reply | None:
    def unavailable() -> Response:
        safe_game = game_id.replace("\r", "").replace("\n", "")
        logger.warning("arcade fridge file lookup failed for game %s", safe_game, exc_info=True)
        return _refusal_response(StoreRefusal("unavailable"), base_headers)

    try:
        asset = _find_fridge_file(request, fridge, owner_user_id, game_id, matches)
        reply = None if asset is None else _stream_asset(request, fridge, owner_user_id, asset, base_headers)
    except STORE_ERRORS:
        return unavailable()
    if reply is None or isinstance(reply, Response):
        return reply

    async def answer_when_thawed() -> Response:
        try:
            return await reply()
        except STORE_ERRORS:
            return unavailable()

    return answer_when_thawed


def _stream_asset(
    request: Request,
    fridge: FridgeStore,
    owner_user_id: str,
    asset: FridgeMapAsset,
    base_headers: dict[str, str],
    content_type: str = "application/octet-stream",
) -> fridge_routes.Reply:
    size = asset.size
    wanted = fridge_cache.byte_range(request.headers.get("range"), size)
    if wanted is False:
        return JSONResponse(
            {"error": {"code": "invalid_request"}},
            status_code=416,
            headers={
                **base_headers,
                "X-Content-Type-Options": "nosniff",
                "Accept-Ranges": "bytes",
                "Content-Range": f"bytes */{size}",
            },
        )

    asset_owner_id = asset.library_owner_id or owner_user_id
    config = fridge_routes.cache_config(request)
    item_id = fridge_cache.item_id(asset.library_id, asset.member_path)
    library = {"label": asset.library_label, "shared": asset_owner_id != owner_user_id}
    member = {"size": size, "sha256": asset.sha256}
    usage: dict[str, int] = {}
    row = _hot_row(fridge, config, owner_user_id, asset, item_id)
    if row is not None:
        usage["hot_hits"] = 1
    else:
        fridge_routes.maybe_sweep(fridge, config)
        try:
            fridge_routes.open_members(
                fridge,
                config,
                asset_owner_id,
                asset.library_id,
                [asset.member_path],
                defer_metrics=usage,
            )
        except StoreRefusal as refusal:
            return _refusal_response(refusal, base_headers)

    def record(bytes_sent: int = 0) -> None:
        counters = {**usage, **({"bytes_served": bytes_sent} if bytes_sent else {})}
        if any(counters.values()):
            fridge_routes.record_usage(
                fridge, asset_owner_id, ARCADE_APP_SLUG, "arcade_map", asset.library_label, **counters,
            )

    headers = {
        **base_headers,
        "X-Content-Type-Options": "nosniff",
        "Accept-Ranges": "bytes",
        "ETag": f'"{asset.sha256}"',
        "Content-Type": content_type,
    }
    if size == 0:
        record()
        headers["Content-Length"] = "0"
        return Response(b"", status_code=200, headers=headers)

    start, end = wanted or (0, size - 1)
    headers["Content-Length"] = str(end - start + 1)
    if wanted:
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"

    def answer(row: dict[str, Any]) -> Response:
        return StreamingResponse(
            fridge_routes.stream(fridge, config, row, start, end, owner_user_id, on_done=record),
            status_code=206 if wanted else 200,
            headers=headers,
        )

    if row is not None:
        return answer(row)

    async def answer_when_thawed() -> Response:
        try:
            row = await fridge_routes.wait_for_range(fridge, item_id, start, end, owner_user_id)
        except fridge_routes.FridgeError as error:
            record()
            return JSONResponse(
                {"error": {"code": error.code}},
                status_code=error.status,
                headers={**base_headers, "X-Content-Type-Options": "nosniff", **error.headers},
            )
        if not config.item_path(item_id).is_file():
            record()
            return JSONResponse(
                {"error": {"code": "thawing"}},
                status_code=503,
                headers={**base_headers, "X-Content-Type-Options": "nosniff", "Retry-After": "5"},
            )
        if row["state"] == "hot":
            fridge_routes._hot_cache_put(
                fridge, owner_user_id, asset.library_id, asset.member_path, library, member, item_id,
            )
        return answer(row)

    return answer_when_thawed


def hot_cache_row(
    fridge: FridgeStore,
    config: fridge_cache.CacheConfig,
    owner_user_id: str,
    library_id: str,
    member_path: str,
    *,
    expected_size: int | None = None,
    expected_item_id: str | None = None,
) -> dict[str, Any] | None:
    hit = fridge_routes._hot_cache_get(fridge, owner_user_id, library_id, member_path)
    if hit is None:
        return None
    member_size = expected_size
    item_id = expected_item_id
    if isinstance(hit, tuple) and len(hit) == 3:
        _, member, hit_item_id = hit
        if item_id is None:
            item_id = hit_item_id
        if member_size is None:
            member_size = member["size"]
    if item_id is None or member_size is None:
        return None
    path = config.item_path(item_id)
    if not path.is_file() or path.stat().st_size != member_size:
        fridge_routes._hot_cache_drop_items([item_id])
        return None
    return {"item_id": item_id, "state": "hot", "size": member_size, "bytes_ready": member_size}


def _hot_row(
    fridge: FridgeStore,
    config: fridge_cache.CacheConfig,
    owner_user_id: str,
    asset: FridgeMapAsset,
    item_id: str,
) -> dict[str, Any] | None:
    return hot_cache_row(
        fridge,
        config,
        owner_user_id,
        asset.library_id,
        asset.member_path,
        expected_size=asset.size,
        expected_item_id=item_id,
    )


def warm_fridge_maps(
    request: Request,
    owner_user_id: str,
    game_id: str,
    filenames: list[str],
    base_headers: dict[str, str],
    *,
    assets: dict[str, FridgeMapAsset] | None = None,
) -> Response:
    """Pre-warm selected map files from the signed-in owner's Fridge libraries into the VPS hot cache."""
    response_headers = {**base_headers, "X-Content-Type-Options": "nosniff"}
    if (
        not owner_user_id
        or not controls.GAME_ID.fullmatch(game_id)
        or not isinstance(filenames, list)
        or not filenames
        or len(filenames) > MAX_WARM_MAPS
        or any(not isinstance(name, str) or not is_allowed_asset_name(name, game_id) for name in filenames)
    ):
        return JSONResponse({"error": {"code": "invalid_request"}}, status_code=422, headers=response_headers)

    fridge = _fridge_store(request)
    if fridge is None:
        return JSONResponse(
            {"error": {"code": "unavailable"}},
            status_code=503,
            headers={**response_headers, "Retry-After": "5"},
        )

    requested = list(dict.fromkeys(filenames))
    assets = list_fridge_maps(request, owner_user_id, game_id) if assets is None else assets
    grouped: dict[tuple[str, str, str], list[FridgeMapAsset]] = {}
    missing: list[str] = []
    for name in requested:
        asset = assets.get(name)
        if asset is None:
            missing.append(name)
            continue
        key = (asset.library_owner_id or owner_user_id, asset.library_id, asset.library_label)
        grouped.setdefault(key, []).append(asset)

    state_by_key: dict[tuple[str, str], str] = {}
    if grouped:
        config = fridge_routes.cache_config(request)
        fridge_routes.maybe_sweep(fridge, config)
        for (group_owner_id, library_id, library_label), group_assets in grouped.items():
            try:
                opened = fridge_routes.open_members(
                    fridge,
                    config,
                    group_owner_id,
                    library_id,
                    [asset.member_path for asset in group_assets],
                    endpoint="arcade_map",
                    app=ARCADE_APP_SLUG,
                    library_label=library_label,
                )
            except StoreRefusal as refusal:
                return _refusal_response(refusal, base_headers)
            for item in opened:
                state_by_key[(library_id, item["path"])] = str(item["state"])

    items = []
    for name in requested:
        asset = assets.get(name)
        if asset is None:
            continue
        items.append({
            "name": name,
            "state": state_by_key.get((asset.library_id, asset.member_path), asset.state),
            "size": asset.size,
            "source": "fridge",
        })
    return JSONResponse({"items": items, "missing": missing}, status_code=200, headers=response_headers)
