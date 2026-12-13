"""FastAPI routes for Cozy Coach (/coach/*).

All routes require a signed-in Commons user (`Depends(current_user)`).
Private map assets (scenes, textures, meshes) are served strictly under
immutable SHA-256-versioned paths with `Cache-Control: private, max-age=21600, immutable`;
all other routes carry `Cache-Control: private, no-store`.
"""
from __future__ import annotations

import gzip
import json
import tarfile
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse
import httpx
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from starlette.concurrency import run_in_threadpool

from arcade import github_releases
from commons_account.routes import current_user
from commons_roles import user_role

from .assets import CoachMapAssetStore, shared_asset_store
from . import flash_service, study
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
from .replays import CoachReplayStore
from .store import CoachStore

router = APIRouter()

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
    if not getattr(user, "email_confirmed_at", None):
        raise HTTPException(403, "Only a verified Commons admin can manage Coach map packages")
    if user_role(_supabase(request), user.id) != "admin":
        raise HTTPException(403, "Only a verified Commons admin can manage Coach map packages")


class ProfileUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    game_id: GameId = DEFAULT_GAME
    handle: str = Field(default="", max_length=80)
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


class FlashSimulateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    game_id: GameId = DEFAULT_GAME
    map_id: MapId
    version_sha256: Digest | None = None
    origin_cm: tuple[float, float, float]
    yaw_deg: float = Field(ge=-360.0, le=360.0)
    pitch_deg: float = Field(ge=-89.9, le=89.9)
    kind: Literal["overhand", "underhand"] = "overhand"
    enemies: list[dict[str, Any]] = Field(default_factory=list, max_length=10)
    smokes: list[dict[str, Any]] = Field(default_factory=list, max_length=16)


@router.get("/health")
def coach_health(request: Request, user=Depends(current_user)):
    maps = _assets(request).list_maps(active_only=True)
    return {
        "ok": True,
        "user_id": str(user.id),
        "supported_games": sorted(SUPPORTED_GAMES),
        "installed_maps": len(maps),
    }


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
    except (github_releases.MissingAssetError, httpx.HTTPError):
        raise HTTPException(503, "Map asset package is temporarily unavailable") from None

    headers = {"Cache-Control": "private, max-age=21600, immutable"}
    if content_encoding:
        headers["Content-Encoding"] = content_encoding
    return FileResponse(path, media_type=content_type, headers=headers)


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


@router.post("/matches/{match_id}/analyze")
async def analyze_match_endpoint(
    match_id: str,
    request: Request,
    game_id: str = Query(DEFAULT_GAME),
    user=Depends(current_user),
):
    """Extract Fight Study clips, gunfight metrics, and flash grades for a stored replay."""
    store = _store(request)
    replays_store = _replays(request)
    uid = str(user.id)

    def _run():
        raw_gz = replays_store.download_replay(uid, game_id, match_id)
        doc = json.loads(gzip.decompress(raw_gz).decode("utf-8"))
        profile = store.get_profile(uid, game_id)
        result = study.analyze_replay_document(doc, focus_handle=str(profile.get("handle") or ""))
        return store.save_match_analysis(
            uid,
            game_id,
            match_id,
            summary=result["summary"],
            fights=result["fights"],
            utility_grades=result["utility_grades"],
        )

    try:
        return await run_in_threadpool(_run)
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
            game_id=payload.game_id,
            map_id=payload.map_id,
            origin_cm=payload.origin_cm,
            yaw_deg=payload.yaw_deg,
            pitch_deg=payload.pitch_deg,
            kind=payload.kind,
            version_sha256=payload.version_sha256,
            enemies=payload.enemies,
            smokes=payload.smokes,
        )
    except ValueError as err:
        raise HTTPException(400, str(err)) from None
    except LookupError as err:
        raise HTTPException(404, str(err)) from None
    except (github_releases.MissingAssetError, httpx.HTTPError):
        raise HTTPException(503, "Map collision package is temporarily unavailable") from None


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
    try:
        return _replays(request).begin_upload(
            str(user.id),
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
    try:
        return _replays(request).finalize_upload(
            str(user.id),
            upload_id,
            map_id=payload.map_id,
            mode=payload.mode,
            agent=payload.agent,
        )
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
    user=Depends(current_user),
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
        return {
            "dry_run": False,
            **assets.publish_github(
                payload.repo,
                payload.tag,
                str(user.id),
                sha256=payload.sha256,
                asset_name=payload.asset_name,
            ),
        }
    except github_releases.MissingAssetError as err:
        raise HTTPException(404, str(err)) from None
    except httpx.HTTPError as err:
        raise HTTPException(502, f"GitHub release fetch failed ({type(err).__name__})") from None
    except (ValueError, tarfile.TarError, KeyError, TypeError) as err:
        raise HTTPException(400, str(err)) from None
