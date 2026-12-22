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
from dataclasses import dataclass
from datetime import datetime, timezone

from fastapi import Request, Response
from fastapi.responses import JSONResponse, StreamingResponse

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


def _matches_game_label(label: str, game_id: str) -> bool:
    normalized = (label or "").strip().lower()
    target = (game_id or "").strip().lower()
    if not normalized or not target:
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


def list_fridge_files(request: Request | None, owner_user_id: str | None, game_id: str) -> list[FridgeMapAsset]:
    """Return every allowed file, with its library path, from the owner's app-scoped Fridge libraries matching ``game_id``."""
    if not owner_user_id or not controls.GAME_ID.fullmatch(game_id):
        return []
    fridge = _fridge_store(request)
    if fridge is None:
        return []
    try:
        entries = fridge.library(owner_user_id, ARCADE_APP_SLUG)
    except Exception:
        logger.warning("arcade fridge library lookup failed for game %s", game_id, exc_info=True)
        return []
    matching = [entry for entry in entries if _matches_game_label(entry.get("label", ""), game_id)]
    matching.sort(key=lambda entry: (not entry.get("shared"), _published_sort_key(entry)), reverse=True)

    found: list[FridgeMapAsset] = []
    for entry in matching:
        library_id = str(entry.get("id") or "")
        if not library_id:
            continue
        library_owner_id = str(entry.get("owner_user_id") or owner_user_id)
        library_label = str(entry.get("label") or "")
        cursor: str | None = None
        seen = 0
        try:
            while seen < MAX_FRIDGE_MEMBERS_PER_LIBRARY:
                page_limit = min(fridge_routes.MEMBER_PAGE, MAX_FRIDGE_MEMBERS_PER_LIBRARY - seen)
                page = fridge.members(library_id, cursor, page_limit)
                if not page:
                    break
                seen += len(page)
                paths = [member["path"] for member in page]
                cache_rows = {
                    row["path"]: row
                    for row in fridge.items_between(library_id, min(paths), max(paths))
                }
                for member in page:
                    member_path = member["path"]
                    name = _member_basename(member_path)
                    if not is_allowed_asset_name(name, game_id):
                        continue
                    cached = cache_rows.get(member_path)
                    found.append(FridgeMapAsset(
                        library_id=library_id,
                        library_label=library_label,
                        member_path=member_path,
                        name=name,
                        size=int(member["size"]),
                        sha256=str(member["sha256"]),
                        state=str(cached["state"]) if cached else "cold",
                        bytes_ready=int(cached["bytes_ready"]) if cached else 0,
                        library_owner_id=library_owner_id,
                    ))
                if len(page) < page_limit:
                    break
                next_cursor = page[-1]["path"]
                if next_cursor == cursor:
                    break
                cursor = next_cursor
        except Exception:
            logger.warning("arcade fridge member lookup failed for library %s", library_id, exc_info=True)
            continue
    return found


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


def fridge_files_listing(request: Request, owner_user_id: str, game_id: str, base_headers: dict[str, str]) -> JSONResponse:
    """List the owner's Fridge files for a web_bundle game with their library paths."""
    seen: set[str] = set()
    files = []
    for asset in list_fridge_files(request, owner_user_id, game_id):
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
) -> Response | None:
    """Serve one Fridge file by its library path, thawing into the VPS hot cache on demand."""
    if not owner_user_id or not controls.GAME_ID.fullmatch(game_id):
        return None
    fridge = _fridge_store(request)
    if fridge is None or not is_allowed_asset_name(_member_basename(member_path), game_id):
        return None
    wanted = member_path.lower()
    asset = next((item for item in list_fridge_files(request, owner_user_id, game_id) if item.member_path.lower() == wanted), None)
    if asset is None:
        return None
    return _stream_asset(request, fridge, owner_user_id, asset, base_headers)


def serve_fridge_map(
    request: Request,
    owner_user_id: str,
    game_id: str,
    filename: str,
    base_headers: dict[str, str],
) -> Response | None:
    """Serve a map file from the owner's Fridge library, thawing into the VPS hot cache on demand."""
    if not owner_user_id or not controls.GAME_ID.fullmatch(game_id) or not is_allowed_asset_name(filename, game_id):
        return None
    fridge = _fridge_store(request)
    if fridge is None:
        return None
    asset = list_fridge_maps(request, owner_user_id, game_id).get(filename)
    if asset is None:
        return None
    return _stream_asset(request, fridge, owner_user_id, asset, base_headers)


def _stream_asset(
    request: Request,
    fridge: FridgeStore,
    owner_user_id: str,
    asset: FridgeMapAsset,
    base_headers: dict[str, str],
) -> Response:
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
    fridge_routes.maybe_sweep(fridge, config)
    try:
        fridge_routes.open_members(
            fridge,
            config,
            asset_owner_id,
            asset.library_id,
            [asset.member_path],
            endpoint="arcade_map",
            app=ARCADE_APP_SLUG,
            library_label=asset.library_label,
        )
    except StoreRefusal as refusal:
        return _refusal_response(refusal, base_headers)

    headers = {
        **base_headers,
        "X-Content-Type-Options": "nosniff",
        "Accept-Ranges": "bytes",
        "ETag": f'"{asset.sha256}"',
        "Content-Type": "application/octet-stream",
    }
    if size == 0:
        headers["Content-Length"] = "0"
        return Response(b"", status_code=200, headers=headers)

    start, end = wanted or (0, size - 1)
    try:
        row = fridge_routes.wait_for(fridge, fridge_cache.item_id(asset.library_id, asset.member_path), start)
    except fridge_routes.FridgeError as error:
        return JSONResponse(
            {"error": {"code": error.code}},
            status_code=error.status,
            headers={**base_headers, "X-Content-Type-Options": "nosniff", **error.headers},
        )

    if not config.item_path(row["item_id"]).is_file():
        return JSONResponse(
            {"error": {"code": "thawing"}},
            status_code=503,
            headers={**base_headers, "X-Content-Type-Options": "nosniff", "Retry-After": "5"},
        )

    served_bytes = end - start + 1
    fridge_routes.record_usage(
        fridge,
        asset_owner_id,
        ARCADE_APP_SLUG,
        "arcade_map",
        asset.library_label,
        bytes_served=served_bytes,
    )
    headers["Content-Length"] = str(served_bytes)
    if wanted:
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"
    return StreamingResponse(
        fridge_routes.stream(fridge, config, row, start, end),
        status_code=206 if wanted else 200,
        headers=headers,
    )


def warm_fridge_maps(
    request: Request,
    owner_user_id: str,
    game_id: str,
    filenames: list[str],
    base_headers: dict[str, str],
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
    assets = list_fridge_maps(request, owner_user_id, game_id)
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
