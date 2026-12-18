"""Serve Arcade web-bundle map assets on demand from the signed-in owner's Cozy Fridge library.

When a member launches a web_bundle game (such as Halo CE) through ``/arcade/w/{ticket}/``,
the launch ticket carries their verified Commons ``user_id`` and ``game`` id. If a map file
is not present in the local ephemeral cache, Arcade checks the member's own ``app='arcade'``
Fridge libraries whose label matches the game id (``<game>`` or ``<game>-*``), reserves and
thaws the requested ``.map`` / ``loading.tga`` member into Fridge's bounded VPS hot cache,
and streams it with Range support.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass

from fastapi import Request, Response
from fastapi.responses import JSONResponse, StreamingResponse

from fridge import cache as fridge_cache
from fridge import routes as fridge_routes
from fridge.store import Store as FridgeStore
from fridge.store import StoreRefusal

from .ephemeral_cache import is_allowed_asset_name

logger = logging.getLogger(__name__)

ARCADE_APP_SLUG = "arcade"
MAX_FRIDGE_MEMBERS_PER_LIBRARY = 2000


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


def list_fridge_maps(request: Request | None, owner_user_id: str | None, game_id: str) -> dict[str, FridgeMapAsset]:
    """Return allowed map files from the owner's app-scoped Fridge libraries matching ``game_id``."""
    if not owner_user_id:
        return {}
    fridge = _fridge_store(request)
    if fridge is None:
        return {}
    try:
        entries = fridge.library(owner_user_id, ARCADE_APP_SLUG)
    except Exception:
        logger.warning("arcade fridge library lookup failed for game %s", game_id, exc_info=True)
        return {}
    matching = [entry for entry in entries if _matches_game_label(entry.get("label", ""), game_id)]
    if not matching:
        return {}
    matching.sort(key=lambda row: str(row.get("published_at") or ""), reverse=True)

    found: dict[str, FridgeMapAsset] = {}
    for entry in matching:
        library_id = str(entry["id"])
        cursor: str | None = None
        seen = 0
        while seen < MAX_FRIDGE_MEMBERS_PER_LIBRARY:
            page = fridge.members(library_id, cursor, fridge_routes.MEMBER_PAGE)
            if not page:
                break
            seen += len(page)
            cache_rows = {
                row["path"]: row
                for row in fridge.items_between(library_id, page[0]["path"], page[-1]["path"])
            }
            for member in page:
                member_path = member["path"]
                name = _member_basename(member_path)
                if not is_allowed_asset_name(name) or name in found:
                    continue
                cached = cache_rows.get(member_path)
                found[name] = FridgeMapAsset(
                    library_id=library_id,
                    library_label=str(entry.get("label") or ""),
                    member_path=member_path,
                    name=name,
                    size=int(member["size"]),
                    sha256=str(member["sha256"]),
                    state=str(cached["state"]) if cached else "cold",
                    bytes_ready=int(cached["bytes_ready"]) if cached else 0,
                )
            if len(page) < fridge_routes.MEMBER_PAGE:
                break
            cursor = page[-1]["path"]
    return found


def serve_fridge_map(
    request: Request,
    owner_user_id: str,
    game_id: str,
    filename: str,
    base_headers: dict[str, str],
) -> Response | None:
    """Serve a map file from the owner's Fridge library, thawing into the VPS hot cache on demand."""
    if not is_allowed_asset_name(filename):
        return None
    fridge = _fridge_store(request)
    if fridge is None:
        return None
    assets = list_fridge_maps(request, owner_user_id, game_id)
    asset = assets.get(filename)
    if asset is None:
        return None

    config = fridge_routes.cache_config(request)
    fridge_routes.maybe_sweep(fridge, config)
    try:
        fridge_routes.open_members(
            fridge,
            config,
            owner_user_id,
            asset.library_id,
            [asset.member_path],
            endpoint="arcade_map",
            app=ARCADE_APP_SLUG,
            library_label=asset.library_label,
        )
    except StoreRefusal as refusal:
        status = fridge_routes.REFUSALS.get(refusal.code, 503)
        headers: dict[str, str] = {**base_headers}
        if status == 503:
            headers["Retry-After"] = "5"
        return JSONResponse({"error": {"code": refusal.code}}, status_code=status, headers=headers)

    size = asset.size
    wanted = fridge_cache.byte_range(request.headers.get("range"), size)
    if wanted is False:
        return JSONResponse(
            {"error": {"code": "invalid_request"}},
            status_code=416,
            headers={**base_headers, "Content-Range": f"bytes */{size}"},
        )

    headers = {
        **base_headers,
        "X-Content-Type-Options": "nosniff",
        "Accept-Ranges": "bytes",
        "ETag": f'"{asset.sha256}"',
        "Content-Type": "application/octet-stream",
    }
    if size == 0:
        return Response(b"", status_code=200, headers=headers)

    start, end = wanted or (0, size - 1)
    try:
        row = fridge_routes.wait_for(fridge, fridge_cache.item_id(asset.library_id, asset.member_path), start)
    except fridge_routes.FridgeError as error:
        return JSONResponse(
            {"error": {"code": error.code}},
            status_code=error.status,
            headers={**base_headers, **error.headers},
        )

    served_bytes = end - start + 1
    fridge_routes.record_usage(
        fridge,
        owner_user_id,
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
