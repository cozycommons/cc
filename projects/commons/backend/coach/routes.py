"""FastAPI routes for Cozy Coach (/coach/*).

Owner routes require a signed-in Commons user (`Depends(current_user)`).
Read-only share routes (`/coach/shared/{share_token}/*`) validate a
192-bit token scoped strictly to one match and that match's map assets.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path
import gzip
import json
import tarfile
import threading
from typing import Annotated, Any, Literal
from urllib.parse import quote

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse
import httpx
from pydantic import AliasChoices, BaseModel, ConfigDict, Field, FiniteFloat, StringConstraints
from starlette.concurrency import run_in_threadpool

from arcade import github_releases
from commons_account.routes import current_user, current_user_live, require_live_user
from commons_roles import user_role

from .assets import CoachMapAssetStore, MapPackageBusyError, shared_asset_store
from . import flash_service, insights, map_cover, study
from .constants import (
    DEFAULT_GAME,
    DIGEST_RE,
    GAME_ID_RE,
    MAP_ID_RE,
    MATCH_ID_RE,
    MAX_REPLAY_BYTES,
    SUPPORTED_GAMES,
    UPLOAD_ID_RE,
    validate_game_id,
)
from .devices import Device, current_coach_device, router as devices_router
from .replays import CoachReplayStore
from .store import CoachStore

router = APIRouter()
router.include_router(devices_router)
_SHARED_SIM_SEMAPHORE = threading.BoundedSemaphore(2)

GameId = Annotated[str, StringConstraints(pattern=GAME_ID_RE.pattern)]
MapId = Annotated[str, StringConstraints(pattern=MAP_ID_RE.pattern)]
MatchId = Annotated[str, StringConstraints(pattern=MATCH_ID_RE.pattern)]
Digest = Annotated[str, StringConstraints(pattern=DIGEST_RE.pattern)]
UploadId = Annotated[str, StringConstraints(pattern=UPLOAD_ID_RE.pattern)]
GitHubRepo = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")]
GitHubTag = Annotated[str, StringConstraints(pattern=r"^coach-[a-z0-9][a-z0-9._-]{1,120}$")]
GitHubAsset = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9._-]{1,200}$")]


def _supabase(request: Request):
    existing = getattr(request.app.state, "coach_supabase", None)
    return existing if existing is not None else request.app.state.mcp_supabase


def _store(request: Request) -> CoachStore:
    return CoachStore(_supabase(request))


def _replays(request: Request) -> CoachReplayStore:
    return CoachReplayStore(_supabase(request))


def _assets(request: Request) -> CoachMapAssetStore:
    existing = getattr(request.app.state, "coach_assets", None)
    if existing is not None:
        return existing
    return shared_asset_store(_supabase(request))


def _require_verified_admin(request: Request, user) -> None:
    require_live_user(user)
    if not getattr(user, "email_confirmed_at", None):
        raise HTTPException(403, "Only a verified Commons admin can manage Coach map packages")
    if user_role(_supabase(request), user.id) != "admin":
        raise HTTPException(403, "Only a verified Commons admin can manage Coach map packages")


class ProfileAccount(BaseModel):
    model_config = ConfigDict(extra="forbid")
    handle: str = Field(min_length=1, max_length=80)
    label: str = Field(default="", max_length=24)


class ProfileUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    game_id: GameId = DEFAULT_GAME
    handle: str = Field(default="", max_length=80)
    accounts: list[ProfileAccount] | None = Field(default=None, max_length=12)
    region: str = Field(default="", max_length=32)
    primary_role: str = Field(default="", max_length=40)
    primary_agents: list[str] = Field(default_factory=list, max_length=16)
    cue_settings: dict[str, Any] = Field(default_factory=dict)


class BeginUploadRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    game_id: GameId = DEFAULT_GAME
    match_id: MatchId
    expected_sha256: Digest
    expected_bytes: int = Field(ge=1, le=MAX_REPLAY_BYTES)


class FinalizeUploadRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    map_id: str | None = Field(default=None, max_length=64)
    mode: str | None = Field(default=None, max_length=64)
    agent: str | None = Field(default=None, max_length=64)


class PinReplayRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    game_id: GameId = DEFAULT_GAME
    pinned: bool


class ShareReplayRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    game_id: GameId = DEFAULT_GAME
    rotate: bool = False


class MatchVisibilityRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    game_id: GameId = DEFAULT_GAME
    public: bool


class PlaybookUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    game_id: GameId = DEFAULT_GAME
    plan_json: dict[str, Any] = Field(default_factory=dict)
    saved_throws_json: list[dict[str, Any]] = Field(default_factory=list, max_length=64)


class CuesUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    game_id: GameId = DEFAULT_GAME
    active_cues: list[dict[str, Any]] | None = Field(default=None, max_length=32)
    readiness_log: list[dict[str, Any]] | None = Field(default=None, max_length=120)
    receipts: list[dict[str, Any]] | None = Field(default=None, max_length=120)


class PracticeRunCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    game_id: GameId = DEFAULT_GAME
    source: Literal["coach_native", "deathmatch", "custom", "external_import"] = "coach_native"
    drill_type: str = Field(min_length=1, max_length=64)
    score_json: dict[str, Any] = Field(default_factory=dict)
    played_at: str | None = Field(default=None, max_length=64)


class PublishMapGitHubRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    repo: GitHubRepo = "cozycommons/arcade-games"
    tag: GitHubTag
    asset_name: GitHubAsset
    sha256: Digest
    dry_run: bool = True


Position = tuple[FiniteFloat, FiniteFloat, FiniteFloat]
Speed = Annotated[FiniteFloat, Field(ge=-30, le=30)]


class FlashActor(BaseModel):
    id: str | int = ""
    label: str = ""
    agent: str = ""
    eye_cm: Position = Field(validation_alias=AliasChoices("eye_cm", "pos_cm", "eye"))
    yaw_deg: FiniteFloat | None = Field(default=None, validation_alias=AliasChoices("yaw_deg", "yaw"))
    pitch_deg: FiniteFloat = 0.0


class FlashSmoke(BaseModel):
    x: FiniteFloat
    y: FiniteFloat
    z: FiniteFloat
    radius: FiniteFloat = 450.0


class RecordedAim(BaseModel):
    kind: Literal["underhand", "overhand"]
    yaw_deg: FiniteFloat
    pitch_deg: FiniteFloat


FlightSample = tuple[Annotated[FiniteFloat, Field(ge=0, le=10)], FiniteFloat, FiniteFloat, FiniteFloat]


class FlashSimulateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    game_id: GameId = DEFAULT_GAME
    map_id: MapId
    version_sha256: Digest | None = None
    origin_cm: Position
    yaw_deg: float = Field(ge=-720.0, le=720.0)
    pitch_deg: float = Field(ge=-89.9, le=89.9)
    kind: Literal["overhand", "underhand"] = "overhand"
    enemies: list[FlashActor] = Field(default_factory=list, max_length=16)
    mates: list[FlashActor] = Field(default_factory=list, max_length=10)
    smokes: list[FlashSmoke] = Field(default_factory=list, max_length=16)
    recorded_aim: RecordedAim | None = None
    recorded_path: list[FlightSample] | None = Field(default=None, max_length=160)
    recorded_pop: FlightSample | None = None
    thrower_velocity_m: tuple[Speed, Speed, Speed] | None = None


class FlashHoldRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    game_id: GameId = DEFAULT_GAME
    map_id: MapId
    version_sha256: Digest | None = None
    observer_cm: Position
    player_cm: Position
    player_samples: list[list[FiniteFloat]] = Field(default_factory=list, max_length=64)
    smokes: list[FlashSmoke] = Field(default_factory=list, max_length=16)
    flash_path: list[FlightSample] | None = Field(default=None, max_length=160)
    flash_pop: FlightSample | None = None


class MatchNoteCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    game_id: GameId = DEFAULT_GAME
    round_num: int = Field(ge=0, le=99)
    t_sec: FiniteFloat = Field(ge=0.0, le=600.0)
    mode: Literal["round", "study", "lab"] = "round"
    tag: Literal["note", "timing", "utility", "callout", "good"] = "note"
    text: str = Field(min_length=1, max_length=500)


class FlashImproveRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    game_id: GameId = DEFAULT_GAME
    map_id: MapId
    version_sha256: Digest | None = None
    match_id: MatchId | None = None
    grade_id: str | None = Field(default=None, max_length=64)
    origin_cm: Position | None = None
    thrower_yaw: float | None = Field(default=None, ge=-360.0, le=360.0)
    enemies: list[FlashActor] = Field(default_factory=list, max_length=10)
    mates: list[FlashActor] = Field(default_factory=list, max_length=10)
    smokes: list[FlashSmoke] = Field(default_factory=list, max_length=16)
    force_refresh: bool = False


@router.get("/health")
def coach_health(request: Request, user=Depends(current_user)):
    maps = _assets(request).list_maps(active_only=True)
    return {
        "ok": True,
        "user_id": str(user.id),
        "supported_games": sorted(SUPPORTED_GAMES),
        "installed_maps": len(maps),
    }


@router.get("/bootstrap")
async def coach_bootstrap(
    request: Request,
    game_id: str = Query(DEFAULT_GAME),
    user=Depends(current_user),
):
    """Single-auth, parallel initial payload (profile, maps, matches, cues) for fast first paint."""
    try:
        norm_game = validate_game_id(game_id)
    except ValueError as err:
        raise HTTPException(400, str(err)) from None

    uid = str(user.id)
    store = _store(request)
    assets = _assets(request)

    def _load():
        with ThreadPoolExecutor(max_workers=4) as pool:
            f_profile = pool.submit(store.get_profile, uid, norm_game)
            f_maps = pool.submit(assets.list_maps, game_id=norm_game, active_only=True)
            f_matches = pool.submit(store.list_matches, uid, norm_game, limit=25)
            f_cues = pool.submit(store.get_cues, uid, norm_game)
            return {
                "game_id": norm_game,
                "profile": f_profile.result(),
                "maps": f_maps.result(),
                "matches": f_matches.result(),
                "cues": f_cues.result(),
            }

    return await run_in_threadpool(_load)


@router.get("/profile")
def get_profile(
    request: Request,
    game_id: str = Query(DEFAULT_GAME),
    user=Depends(current_user),
):
    try:
        return _store(request).get_profile(str(user.id), game_id)
    except ValueError as err:
        raise HTTPException(400, str(err)) from None


@router.put("/profile")
def put_profile(request: Request, payload: ProfileUpdate, user=Depends(current_user)):
    try:
        return _store(request).upsert_profile(
            str(user.id),
            payload.game_id,
            handle=payload.handle,
            accounts=[a.model_dump() for a in payload.accounts] if payload.accounts is not None else None,
            region=payload.region,
            primary_role=payload.primary_role,
            primary_agents=payload.primary_agents,
            cue_settings=payload.cue_settings,
        )
    except ValueError as err:
        raise HTTPException(400, str(err)) from None


@router.get("/maps")
def list_maps(
    request: Request,
    game_id: str | None = Query(None),
    user=Depends(current_user),
):
    try:
        if game_id is not None:
            game_id = validate_game_id(game_id)
        return {"maps": _assets(request).list_maps(game_id=game_id, active_only=True)}
    except ValueError as err:
        raise HTTPException(400, str(err)) from None


@lru_cache(maxsize=2)
def _bind_viewer_metadata(path: Path) -> bytes:
    metadata = json.loads(path.read_bytes())
    if not metadata.get("cover"):
        metadata["cover"] = map_cover.cover(path.parent, "Bind")
    return json.dumps(metadata, separators=(",", ":")).encode()


def _map_response(request: Request, game_id: str, path: Path, content_type: str, headers: dict[str, str]) -> Response:
    if game_id == "valorant" and path.name == "Bind.json" and request.query_params.get("viewer") == "1":
        return Response(_bind_viewer_metadata(path), media_type="application/json", headers=headers)
    return FileResponse(path, media_type=content_type, headers=headers)


@router.get("/assets/v/{version_sha256}/{game_id}/{map_id}/{filename}")
def get_map_asset_file(
    version_sha256: str,
    game_id: str,
    map_id: str,
    filename: str,
    request: Request,
    user=Depends(current_user),
):
    """Stream one verified file from a private versioned map pack to a signed-in user."""
    try:
        path, content_type, content_encoding = _assets(request).resolve_map_file(
            game_id,
            map_id,
            version_sha256,
            filename,
        )
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    except LookupError as err:
        raise HTTPException(404, str(err)) from None
    except (MapPackageBusyError, github_releases.MissingAssetError, httpx.HTTPError):
        raise HTTPException(503, "Map asset package is temporarily unavailable", headers={"Retry-After": "5"}) from None

    headers = {"Cache-Control": "private, max-age=31536000, immutable"}
    if content_encoding:
        headers["Content-Encoding"] = content_encoding
    return _map_response(request, game_id, path, content_type, headers)


@router.get("/matches")
def list_matches(
    request: Request,
    game_id: str = Query(DEFAULT_GAME),
    limit: int = Query(25, ge=1, le=100),
    has_replay_only: bool = Query(False),
    user=Depends(current_user),
):
    try:
        return {
            "matches": _store(request).list_matches(
                str(user.id),
                game_id,
                limit=limit,
                has_replay_only=has_replay_only,
            )
        }
    except ValueError as err:
        raise HTTPException(400, str(err)) from None


@router.get("/matches/{match_id}")
def get_match(
    match_id: str,
    request: Request,
    game_id: str = Query(DEFAULT_GAME),
    user=Depends(current_user),
):
    try:
        found = _store(request).get_match(str(user.id), game_id, match_id)
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    if found is None:
        raise HTTPException(404, "Match not found")
    return found


@router.get("/matches/{match_id}/replay")
def get_match_replay(
    match_id: str,
    request: Request,
    game_id: str = Query(DEFAULT_GAME),
    user=Depends(current_user),
):
    """Stream the signed-in user's own stored replay JSON (gzip-encoded) to the 3D viewer."""
    try:
        raw_gz = _replays(request).download_replay(str(user.id), game_id, match_id)
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    except LookupError as err:
        raise HTTPException(404, str(err)) from None
    return Response(
        content=raw_gz,
        media_type="application/json",
        headers={
            "Content-Encoding": "gzip",
            "Cache-Control": "private, no-store",
        },
    )


@router.post("/matches/{match_id}/share")
def create_match_share(
    match_id: str,
    request: Request,
    payload: ShareReplayRequest | None = None,
    user=Depends(current_user),
):
    body = payload or ShareReplayRequest()
    try:
        return _store(request).create_or_get_share(
            str(user.id),
            body.game_id,
            match_id,
            rotate=body.rotate,
        )
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    except LookupError as err:
        raise HTTPException(404, str(err)) from None


@router.delete("/matches/{match_id}/share")
def delete_match_share(
    match_id: str,
    request: Request,
    game_id: str = Query(DEFAULT_GAME),
    user=Depends(current_user),
):
    try:
        return _store(request).revoke_share(str(user.id), game_id, match_id)
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    except LookupError as err:
        raise HTTPException(404, str(err)) from None


@router.post("/matches/{match_id}/visibility")
def set_match_visibility(
    match_id: str,
    payload: MatchVisibilityRequest,
    request: Request,
    user=Depends(current_user),
):
    try:
        return _store(request).set_match_visibility(
            str(user.id),
            payload.game_id,
            match_id,
            public=payload.public,
        )
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    except LookupError as err:
        raise HTTPException(404, str(err)) from None


@router.get("/shared/{share_token}")
def get_shared_match(share_token: str, request: Request):
    resolved = _store(request).resolve_shared_match(share_token)
    if resolved is None:
        raise HTTPException(404, "Replay link unavailable")
    _owner_uid, match = resolved
    game_id = str(match.get("game_id") or DEFAULT_GAME)
    map_id = str(match.get("map_id") or "").strip().lower()
    maps = _assets(request).list_maps(game_id=game_id, active_only=True)
    map_meta = next((m for m in maps if str(m.get("map_id") or "").lower() == map_id), None)
    shared_map = None
    if map_meta:
        encoded_token = quote(share_token, safe="._-:")
        version_sha = str(map_meta["version_sha256"])
        shared_map = {
            **map_meta,
            "asset_root": f"/coach/shared/{encoded_token}/assets/v/{version_sha}",
        }
    return {
        "game_id": game_id,
        "match": match,
        "map": shared_map,
    }


@router.get("/shared/{share_token}/replay")
def get_shared_match_replay(share_token: str, request: Request):
    resolved = _store(request).resolve_shared_match(share_token, include_details=False)
    if resolved is None:
        raise HTTPException(404, "Replay link unavailable")
    owner_uid, match = resolved
    game_id = str(match.get("game_id") or DEFAULT_GAME)
    match_id = str(match["match_id"])
    try:
        raw_gz = _replays(request).download_replay(owner_uid, game_id, match_id)
    except (ValueError, LookupError):
        raise HTTPException(404, "Shared replay not available") from None
    return Response(
        content=raw_gz,
        media_type="application/json",
        headers={
            "Content-Encoding": "gzip",
            "Cache-Control": "private, no-store",
        },
    )


@router.get("/shared/{share_token}/assets/v/{version_sha256}/{filename}")
def get_shared_map_asset(share_token: str, version_sha256: str, filename: str, request: Request):
    """Stream one verified versioned map asset file strictly scoped to the shared match's map."""
    resolved = _store(request).resolve_shared_match(share_token, include_details=False)
    if resolved is None:
        raise HTTPException(404, "Replay link unavailable")
    _owner_uid, match = resolved
    game_id = str(match.get("game_id") or DEFAULT_GAME)
    map_id = str(match.get("map_id") or "").strip().lower()
    try:
        path, content_type, content_encoding = _assets(request).resolve_map_file(
            game_id,
            map_id,
            version_sha256,
            filename,
            active_only=True,
        )
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    except LookupError as err:
        raise HTTPException(404, str(err)) from None
    except (MapPackageBusyError, github_releases.MissingAssetError, httpx.HTTPError):
        raise HTTPException(503, "Map asset package is temporarily unavailable", headers={"Retry-After": "5"}) from None

    headers = {"Cache-Control": "private, max-age=31536000, immutable"}
    if content_encoding:
        headers["Content-Encoding"] = content_encoding
    return _map_response(request, game_id, path, content_type, headers)


@router.post("/shared/{share_token}/flash/simulate")
async def simulate_shared_flash_throw(
    share_token: str,
    payload: FlashSimulateRequest,
    request: Request,
):
    """Allow bounded read-only Flash Lab single-throw simulation strictly on the shared match's map."""
    store = _store(request)
    assets_store = _assets(request)
    def _run():
        resolved = store.resolve_shared_match(share_token, include_details=False)
        if resolved is None:
            raise HTTPException(404, "Replay link unavailable")
        _owner_uid, match = resolved
        game_id = str(match.get("game_id") or DEFAULT_GAME)
        map_id = str(match.get("map_id") or "").strip().lower()
        if payload.map_id.strip().lower() != map_id or payload.game_id != game_id:
            raise HTTPException(403, "Flash simulation is restricted to the shared match's map")
        if not _SHARED_SIM_SEMAPHORE.acquire(blocking=False):
            raise HTTPException(429, "Shared flash simulator is busy; please retry in a moment")
        try:
            return flash_service.simulate_throw(
                assets_store,
                **payload.model_dump(exclude={"version_sha256"}),
            )
        finally:
            _SHARED_SIM_SEMAPHORE.release()

    try:
        return await run_in_threadpool(_run)
    except HTTPException:
        raise
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    except LookupError as err:
        raise HTTPException(404, str(err)) from None
    except (MapPackageBusyError, github_releases.MissingAssetError, httpx.HTTPError):
        raise HTTPException(503, "Map collision package is temporarily unavailable", headers={"Retry-After": "5"}) from None


@router.get("/shared/{share_token}/notes")
def get_shared_match_notes(
    share_token: str,
    request: Request,
):
    """List timestamped film-review notes for a shared replay link (read-only)."""
    store = _store(request)
    resolved = store.resolve_shared_match(share_token, include_details=False)
    if resolved is None:
        raise HTTPException(404, "Replay link unavailable")
    _owner_uid, match = resolved
    notes = store.list_match_notes(
        str(match.get("game_id") or DEFAULT_GAME),
        str(match.get("public_id") or match["match_id"]),
        allow_private=True,
    )
    return {"notes": notes or []}


@router.post("/shared/{share_token}/flash/hold")
async def check_shared_flash_hold(
    share_token: str,
    payload: FlashHoldRequest,
    request: Request,
):
    """Evaluate tucked cover sightlines strictly on the shared match's map."""
    store = _store(request)
    assets_store = _assets(request)
    def _run():
        resolved = store.resolve_shared_match(share_token, include_details=False)
        if resolved is None:
            raise HTTPException(404, "Replay link unavailable")
        _owner_uid, match = resolved
        game_id = str(match.get("game_id") or DEFAULT_GAME)
        map_id = str(match.get("map_id") or "").strip().lower()
        if payload.map_id.strip().lower() != map_id or payload.game_id != game_id:
            raise HTTPException(403, "Hold check is restricted to the shared match's map")
        if not _SHARED_SIM_SEMAPHORE.acquire(blocking=False):
            raise HTTPException(429, "Shared flash simulator is busy; please retry in a moment")
        try:
            return flash_service.check_hold_los(
                assets_store,
                **payload.model_dump(exclude={"version_sha256"}),
            )
        finally:
            _SHARED_SIM_SEMAPHORE.release()

    try:
        return await run_in_threadpool(_run)
    except HTTPException:
        raise
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    except LookupError as err:
        raise HTTPException(404, str(err)) from None
    except (MapPackageBusyError, github_releases.MissingAssetError, httpx.HTTPError):
        raise HTTPException(503, "Map collision package is temporarily unavailable", headers={"Retry-After": "5"}) from None


def _public_map_descriptor(map_meta: dict[str, Any], game_id: str) -> dict[str, Any]:
    version_sha = str(map_meta["version_sha256"])
    map_id = str(map_meta["map_id"])
    return {
        **map_meta,
        "asset_root": f"/coach/public/assets/v/{version_sha}/{game_id}/{map_id}",
    }


@router.get("/public/bootstrap")
async def coach_public_bootstrap(
    request: Request,
    game_id: str = Query(DEFAULT_GAME),
    player: str | None = Query(None, max_length=80),
    limit: int = Query(30, ge=1, le=60),
):
    """Open-book public bootstrap: active 3D maps + recent playable replays (optionally scoped to one player handle)."""
    try:
        norm_game = validate_game_id(game_id)
    except ValueError as err:
        raise HTTPException(400, str(err)) from None

    store = _store(request)
    assets = _assets(request)

    def _load():
        with ThreadPoolExecutor(max_workers=2) as pool:
            f_maps = pool.submit(assets.list_maps, game_id=norm_game, active_only=True)
            f_matches = pool.submit(store.list_public_matches, norm_game, limit=limit, player_handle=player)
            raw_maps = f_maps.result()
            public_matches, player_profile, people = f_matches.result()
            return {
                "game_id": norm_game,
                "player_profile": player_profile,
                "people": people,
                "maps": [_public_map_descriptor(m, norm_game) for m in raw_maps],
                "matches": public_matches,
            }

    return await run_in_threadpool(_load)


@router.get("/public/matches/{match_id}")
def get_public_match(
    match_id: str,
    request: Request,
    game_id: str = Query(DEFAULT_GAME),
):
    """Open-book read-only match details, fight clips, utility grades, and map descriptor."""
    try:
        norm_game = validate_game_id(game_id)
        resolved = _store(request).resolve_public_match(norm_game, match_id, include_details=True)
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    if resolved is None:
        raise HTTPException(404, "Replay not found")
    _owner_uid, match = resolved
    map_id = str(match.get("map_id") or "").strip().lower()
    maps = _assets(request).list_maps(game_id=norm_game, active_only=True)
    map_meta = next((m for m in maps if str(m.get("map_id") or "").lower() == map_id), None)
    return {
        "game_id": norm_game,
        "match": match,
        "map": _public_map_descriptor(map_meta, norm_game) if map_meta else None,
    }


@router.get("/public/matches/{match_id}/notes")
def list_public_match_notes(
    match_id: str,
    request: Request,
    game_id: str = Query(DEFAULT_GAME),
):
    """List timestamped collaborative review notes for any playable public replay."""
    try:
        notes = _store(request).list_match_notes(game_id, match_id)
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    if notes is None:
        raise HTTPException(404, "Replay not found")
    return {"notes": notes}


@router.get("/matches/{match_id}/notes")
def list_authed_match_notes(
    match_id: str,
    request: Request,
    game_id: str = Query(DEFAULT_GAME),
    user=Depends(current_user),
):
    """List review notes with per-user delete permissions for any playable replay."""
    try:
        notes = _store(request).list_match_notes(game_id, match_id, viewer_uid=str(user.id))
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    if notes is None:
        raise HTTPException(404, "Replay not found")
    return {"notes": notes}


@router.post("/public/matches/{match_id}/notes")
def add_public_match_note(
    match_id: str,
    payload: MatchNoteCreateRequest,
    request: Request,
    user=Depends(current_user),
):
    """Add a timestamped film-review note on any playable replay as the signed-in Commons user."""
    try:
        added = _store(request).add_match_note(
            payload.game_id,
            match_id,
            str(user.id),
            round_num=payload.round_num,
            t_sec=payload.t_sec,
            mode=payload.mode,
            tag=payload.tag,
            text=payload.text,
        )
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    if added is None:
        raise HTTPException(404, "Replay not found")
    note, notes = added
    return {"note": note, "notes": notes}


@router.delete("/public/matches/{match_id}/notes/{note_id}")
def delete_public_match_note(
    match_id: str,
    note_id: str,
    request: Request,
    game_id: str = Query(DEFAULT_GAME),
    user=Depends(current_user),
):
    """Delete a timestamped film-review note (allowed for the note author or replay owner)."""
    try:
        notes = _store(request).delete_match_note(game_id, match_id, note_id, str(user.id))
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    except LookupError as err:
        raise HTTPException(404, str(err)) from None
    except PermissionError as err:
        raise HTTPException(403, str(err)) from None
    if notes is None:
        raise HTTPException(404, "Replay not found")
    return {"notes": notes}


@router.get("/public/matches/{match_id}/replay")
def get_public_match_replay(
    match_id: str,
    request: Request,
    game_id: str = Query(DEFAULT_GAME),
):
    """Stream the gzipped parsed replay JSON for any playable open-book match."""
    try:
        norm_game = validate_game_id(game_id)
        resolved = _store(request).resolve_public_match(norm_game, match_id, include_details=False)
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    if resolved is None:
        raise HTTPException(404, "Replay not found")
    owner_uid, match = resolved
    try:
        raw_gz = _replays(request).download_replay(
            owner_uid, norm_game, str(match["match_id"]), public_id=match.get("public_id")
        )
    except (ValueError, LookupError):
        raise HTTPException(404, "Replay not available") from None
    return Response(
        content=raw_gz,
        media_type="application/json",
        headers={
            "Content-Encoding": "gzip",
            "Cache-Control": "public, max-age=300",
        },
    )


@router.get("/public/assets/v/{version_sha256}/{game_id}/{map_id}/{filename}")
def get_public_map_asset(
    version_sha256: str,
    game_id: str,
    map_id: str,
    filename: str,
    request: Request,
):
    """Stream one verified versioned 3D map asset file publicly with immutable CDN caching."""
    try:
        path, content_type, content_encoding = _assets(request).resolve_map_file(
            game_id,
            map_id,
            version_sha256,
            filename,
            active_only=True,
        )
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    except LookupError as err:
        raise HTTPException(404, str(err)) from None
    except (MapPackageBusyError, github_releases.MissingAssetError, httpx.HTTPError):
        raise HTTPException(503, "Map asset package is temporarily unavailable", headers={"Retry-After": "5"}) from None

    headers = {"Cache-Control": "public, max-age=31536000, immutable"}
    if content_encoding:
        headers["Content-Encoding"] = content_encoding
    return _map_response(request, game_id, path, content_type, headers)


@router.post("/public/flash/simulate")
async def simulate_public_flash_throw(
    payload: FlashSimulateRequest,
    request: Request,
):
    """Allow bounded public read-only Flash Lab simulation on any active 3D map."""
    assets_store = _assets(request)
    if not _SHARED_SIM_SEMAPHORE.acquire(blocking=False):
        raise HTTPException(429, "Flash simulator is busy; please retry in a moment")

    def _run():
        return flash_service.simulate_throw(
            assets_store,
            **payload.model_dump(exclude={"version_sha256"}),
        )

    try:
        return await run_in_threadpool(_run)
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    except LookupError as err:
        raise HTTPException(404, str(err)) from None
    except (MapPackageBusyError, github_releases.MissingAssetError, httpx.HTTPError):
        raise HTTPException(503, "Map collision package is temporarily unavailable", headers={"Retry-After": "5"}) from None
    finally:
        _SHARED_SIM_SEMAPHORE.release()


@router.post("/public/flash/hold")
async def check_public_flash_hold(
    payload: FlashHoldRequest,
    request: Request,
):
    """Evaluate tucked cover sightlines on any active public 3D map."""
    assets_store = _assets(request)
    if not _SHARED_SIM_SEMAPHORE.acquire(blocking=False):
        raise HTTPException(429, "Flash simulator is busy; please retry in a moment")

    def _run():
        return flash_service.check_hold_los(
            assets_store,
            **payload.model_dump(exclude={"version_sha256"}),
        )

    try:
        return await run_in_threadpool(_run)
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    except LookupError as err:
        raise HTTPException(404, str(err)) from None
    except (MapPackageBusyError, github_releases.MissingAssetError, httpx.HTTPError):
        raise HTTPException(503, "Map collision package is temporarily unavailable", headers={"Retry-After": "5"}) from None
    finally:
        _SHARED_SIM_SEMAPHORE.release()


@router.post("/matches/{match_id}/analyze")
async def analyze_match_endpoint(
    match_id: str,
    request: Request,
    game_id: str = Query(DEFAULT_GAME),
    user=Depends(current_user),
):
    """Extract Fight Study clips, gunfight metrics, and flash grades for a stored replay."""
    try:
        assets = _assets(request)
        return await run_in_threadpool(
            _replays(request).analyze_match,
            str(user.id),
            game_id,
            match_id,
            lambda map_id: flash_service.collision_path(assets, game_id, map_id) if map_id else None,
        )
    except flash_service.FlashSearchBusyError as err:
        raise HTTPException(429, str(err), headers={"Retry-After": "5"}) from None
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    except LookupError as err:
        raise HTTPException(404, str(err)) from None


@router.post("/flash/simulate")
async def simulate_flash_throw(
    payload: FlashSimulateRequest,
    request: Request,
    user=Depends(current_user),
):
    """Simulate a single flash throw in a worker thread against the map's private collision BVH."""
    try:
        return await run_in_threadpool(
            flash_service.simulate_throw,
            _assets(request),
            **payload.model_dump(),
        )
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    except LookupError as err:
        raise HTTPException(404, str(err)) from None
    except (MapPackageBusyError, github_releases.MissingAssetError, httpx.HTTPError):
        raise HTTPException(503, "Map collision package is temporarily unavailable", headers={"Retry-After": "5"}) from None


@router.post("/flash/hold")
async def check_flash_hold(
    payload: FlashHoldRequest,
    request: Request,
    user=Depends(current_user),
):
    """Evaluate tucked cover sightlines in a worker thread against the map's collision BVH."""
    try:
        return await run_in_threadpool(
            flash_service.check_hold_los,
            _assets(request),
            **payload.model_dump(),
        )
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    except LookupError as err:
        raise HTTPException(404, str(err)) from None
    except (MapPackageBusyError, github_releases.MissingAssetError, httpx.HTTPError):
        raise HTTPException(503, "Map collision package is temporarily unavailable", headers={"Retry-After": "5"}) from None


@router.post("/flash/improve")
async def improve_flash_throw(
    payload: FlashImproveRequest,
    request: Request,
    user=Depends(current_user),
):
    """Find a calibrated 0-team-flash alternative throw (<=400 ms budget, 1 concurrent search)."""
    uid = str(user.id)
    store = _store(request)
    replays_store = _replays(request)
    assets_store = _assets(request)

    def _run():
        effective_map_id = payload.map_id
        origin = payload.origin_cm
        thrower_yaw = payload.thrower_yaw
        enemies = [item.model_dump() for item in payload.enemies]
        mates = [item.model_dump() for item in payload.mates]
        smokes = [item.model_dump() for item in payload.smokes]
        cached_grade = None
        used_snapshot = False
        actual_path = None
        actual_pop = None
        actual_blinded_count = None

        if payload.match_id and payload.grade_id:
            match_row = store.get_match(uid, payload.game_id, payload.match_id)
            if match_row is None:
                raise LookupError(f"Match {payload.match_id} not found")
            match_map_id = str(match_row.get("map_id") or "").strip().lower()
            if match_map_id:
                if payload.map_id.strip().lower() != match_map_id:
                    raise ValueError(
                        f"Map mismatch: match {payload.match_id} is on '{match_map_id}', not '{payload.map_id}'"
                    )
                effective_map_id = match_map_id

            cached_grade = store.get_utility_grade(uid, payload.game_id, payload.match_id, payload.grade_id)
            if cached_grade is None:
                raise LookupError(f"Utility grade {payload.grade_id} not found for match {payload.match_id}")
            bt = cached_grade.get("better_throw_json") or {}
            used_snapshot = (
                payload.origin_cm is None
                and payload.thrower_yaw is None
                and not payload.enemies
                and not payload.mates
                and not payload.smokes
            )
            if used_snapshot and not payload.force_refresh and isinstance(bt.get("alternative"), dict):
                return {
                    "game_id": payload.game_id,
                    "map_id": effective_map_id,
                    "alternative": bt["alternative"],
                    "cached": True,
                }
            if origin is None and isinstance(bt.get("origin_cm"), list) and len(bt["origin_cm"]) == 3:
                origin = (float(bt["origin_cm"][0]), float(bt["origin_cm"][1]), float(bt["origin_cm"][2]))
            if thrower_yaw is None:
                thrower_yaw = float(bt.get("yaw_deg") or 0.0)
            actual_path = bt.get("path") if isinstance(bt.get("path"), list) else None
            actual_pop = bt.get("pop") if isinstance(bt.get("pop"), list) else None
            actual_blinded_count = int(bt.get("enemies_blinded") or 0)
            if not enemies:
                with flash_service.replay_prep_slot():
                    raw_gz = replays_store.download_replay(uid, payload.game_id, payload.match_id)
                    doc = json.loads(gzip.decompress(raw_gz).decode("utf-8"))
                focus_puuid = str((match_row.get("study_summary_json") or {}).get("focus_puuid") or "")
                snap = study.build_throw_snapshot(doc, focus_puuid=focus_puuid, t_ms=int(bt.get("t_ms") or 0))
                enemies = snap["enemies"]
                mates = snap["mates"]
                smokes = snap["smokes"]

        if origin is None or thrower_yaw is None:
            raise ValueError("Provide either (match_id + grade_id) or (origin_cm + thrower_yaw + enemies)")

        res = flash_service.improve_throw(
            assets_store,
            game_id=payload.game_id,
            map_id=effective_map_id,
            origin_cm=origin,
            thrower_yaw=thrower_yaw,
            enemies=enemies,
            mates=mates,
            smokes=smokes,
            actual_blinded_count=actual_blinded_count,
            actual_path=actual_path,
            actual_pop=actual_pop,
            version_sha256=payload.version_sha256,
        )
        if (
            cached_grade is not None
            and used_snapshot
            and not res.get("timed_out")
            and res.get("alternative") is not None
        ):
            merged = {**(cached_grade.get("better_throw_json") or {}), "alternative": res["alternative"]}
            store.cache_grade_alternative(uid, payload.game_id, payload.match_id, payload.grade_id, merged)
        return res

    try:
        return await run_in_threadpool(_run)
    except flash_service.FlashSearchBusyError as err:
        raise HTTPException(429, str(err)) from None
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    except LookupError as err:
        raise HTTPException(404, str(err)) from None
    except (MapPackageBusyError, github_releases.MissingAssetError, httpx.HTTPError):
        raise HTTPException(503, "Map collision package is temporarily unavailable", headers={"Retry-After": "5"}) from None


@router.get("/insights")
def get_coach_insights(
    request: Request,
    game_id: str = Query(DEFAULT_GAME),
    user=Depends(current_user),
):
    """Return Before-Queue brief, playable Learning Reels, and Solo Trends."""
    try:
        return insights.build_insights(_supabase(request), str(user.id), game_id)
    except ValueError as err:
        raise HTTPException(400, str(err)) from None


@router.post("/matches/{match_id}/pin")
def pin_match_replay(
    match_id: str,
    payload: PinReplayRequest,
    request: Request,
    user=Depends(current_user),
):
    try:
        return _replays(request).pin_replay(
            str(user.id),
            payload.game_id,
            match_id,
            pinned=payload.pinned,
        )
    except LookupError as err:
        raise HTTPException(404, str(err)) from None
    except ValueError as err:
        raise HTTPException(400, str(err)) from None


@router.post("/uploads/begin")
def begin_replay_upload(
    payload: BeginUploadRequest,
    request: Request,
    user=Depends(current_user),
):
    return _begin_upload(request, payload, str(user.id))


@router.post("/device/uploads/begin")
def begin_device_upload(payload: BeginUploadRequest, request: Request, device: Device = Depends(current_coach_device)):
    return _begin_upload(request, payload, device.user_id)


def _begin_upload(request: Request, payload: BeginUploadRequest, user_id: str):
    try:
        return _replays(request).begin_upload(
            user_id,
            payload.game_id,
            payload.match_id,
            expected_sha256=payload.expected_sha256,
            expected_bytes=payload.expected_bytes,
        )
    except ValueError as err:
        raise HTTPException(400, str(err)) from None


@router.post("/uploads/{upload_id}/finalize")
def finalize_replay_upload(
    upload_id: str,
    payload: FinalizeUploadRequest,
    request: Request,
    user=Depends(current_user),
):
    return _finalize_upload(request, upload_id, payload, str(user.id))


@router.post("/device/uploads/{upload_id}/finalize")
def finalize_device_upload(
    upload_id: UploadId,
    payload: FinalizeUploadRequest,
    request: Request,
    tasks: BackgroundTasks,
    device: Device = Depends(current_coach_device),
):
    result = _finalize_upload(request, upload_id, payload, device.user_id)
    game = result["game_id"]
    assets = _assets(request)
    tasks.add_task(
        _replays(request).analyze_match, device.user_id, game, result["match_id"],
        lambda map_id: flash_service.collision_path(assets, game, map_id) if map_id else None,
    )
    return {"match_id": result["match_id"], "analysis_status": result["analysis_status"]}


def _finalize_upload(request: Request, upload_id: str, payload: FinalizeUploadRequest, user_id: str):
    try:
        return _replays(request).finalize_upload(
            user_id,
            upload_id,
            map_id=payload.map_id,
            mode=payload.mode,
            agent=payload.agent,
        )
    except flash_service.FlashSearchBusyError as err:
        raise HTTPException(429, str(err), headers={"Retry-After": "5"}) from None
    except LookupError as err:
        raise HTTPException(404, str(err)) from None
    except ValueError as err:
        raise HTTPException(400, str(err)) from None


@router.get("/playbooks")
def list_playbooks(
    request: Request,
    game_id: str = Query(DEFAULT_GAME),
    map_id: str | None = Query(None),
    user=Depends(current_user),
):
    try:
        return {"playbooks": _store(request).list_playbooks(str(user.id), game_id, map_id=map_id)}
    except ValueError as err:
        raise HTTPException(400, str(err)) from None


@router.put("/playbooks/{map_id}/{side}")
def put_playbook(
    map_id: str,
    side: str,
    payload: PlaybookUpdate,
    request: Request,
    user=Depends(current_user),
):
    try:
        return _store(request).upsert_playbook(
            str(user.id),
            payload.game_id,
            map_id,
            side,
            plan_json=payload.plan_json,
            saved_throws_json=payload.saved_throws_json,
        )
    except ValueError as err:
        raise HTTPException(400, str(err)) from None


@router.get("/cues")
def get_cues(
    request: Request,
    game_id: str = Query(DEFAULT_GAME),
    user=Depends(current_user),
):
    try:
        return _store(request).get_cues(str(user.id), game_id)
    except ValueError as err:
        raise HTTPException(400, str(err)) from None


@router.put("/cues")
def put_cues(request: Request, payload: CuesUpdate, user=Depends(current_user)):
    try:
        return _store(request).upsert_cues(
            str(user.id),
            payload.game_id,
            active_cues=payload.active_cues,
            readiness_log=payload.readiness_log,
            receipts=payload.receipts,
        )
    except ValueError as err:
        raise HTTPException(400, str(err)) from None


@router.get("/practice")
def list_practice(
    request: Request,
    game_id: str = Query(DEFAULT_GAME),
    limit: int = Query(30, ge=1, le=100),
    user=Depends(current_user),
):
    try:
        return {"runs": _store(request).list_practice_runs(str(user.id), game_id, limit=limit)}
    except ValueError as err:
        raise HTTPException(400, str(err)) from None


@router.post("/practice")
def create_practice(request: Request, payload: PracticeRunCreate, user=Depends(current_user)):
    try:
        return _store(request).add_practice_run(
            str(user.id),
            payload.game_id,
            source=payload.source,
            drill_type=payload.drill_type,
            score_json=payload.score_json,
            played_at=payload.played_at,
        )
    except ValueError as err:
        raise HTTPException(400, str(err)) from None


@router.post("/admin/maps/publish-github")
def admin_publish_map_github(
    payload: PublishMapGitHubRequest,
    request: Request,
    user=Depends(current_user_live),
):
    _require_verified_admin(request, user)
    assets = _assets(request)
    try:
        if payload.dry_run:
            return {
                "dry_run": True,
                **assets.check_github(
                    payload.repo,
                    payload.tag,
                    sha256=payload.sha256,
                    asset_name=payload.asset_name,
                ),
            }
        published = assets.publish_github(
            payload.repo,
            payload.tag,
            str(user.id),
            sha256=payload.sha256,
            asset_name=payload.asset_name,
        )
        try:
            flash_service.warm_collision_index(
                assets,
                published["game_id"],
                published["map_id"],
                version_sha256=published["version_sha256"],
            )
        except Exception:
            pass
        return {"dry_run": False, **published}
    except github_releases.MissingAssetError as err:
        raise HTTPException(404, str(err)) from None
    except httpx.HTTPError as err:
        raise HTTPException(502, f"GitHub release fetch failed ({type(err).__name__})") from None
    except (ValueError, tarfile.TarError, KeyError, TypeError) as err:
        raise HTTPException(400, str(err)) from None
