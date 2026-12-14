"""Cozy Coach tools on the shared Commons MCP server (/mcp).

Supports the credential-free agentic upload workflow:
1. Agent inspects local demos via `projects/coach-client/` (no credentials on disk).
2. Agent calls `coach_begin_replay_upload` to mint a single-use 5-minute presigned PUT URL.
3. Agent passes that ephemeral URL to `coach-client upload` (zero credentials stored).
4. Agent calls `coach_finalize_replay` to verify SHA-256, enforce ephemeral retention, and queue analysis.

Verified Commons admins can also publish private per-map packs from
`cozycommons/arcade-games` via `coach_publish_map_github`.
"""
from __future__ import annotations

import gzip
import json
import tarfile
from typing import Annotated, Any

from fastapi import HTTPException
from fastmcp.exceptions import ToolError
import httpx
from pydantic import Field, StringConstraints
from starlette.concurrency import run_in_threadpool

from arcade import github_releases
from cc_mcp.server import EDIT_SCOPE, READ_SCOPE, ToolProvider
from commons_roles import user_role

from .assets import shared_asset_store
from .constants import (
    DEFAULT_GAME,
    DIGEST_RE,
    GAME_ID_RE,
    MAP_ID_RE,
    MATCH_ID_RE,
    MAX_REPLAY_BYTES,
    UPLOAD_ID_RE,
)
from .replays import CoachReplayStore
from .store import CoachStore
from . import study

GameId = Annotated[str, StringConstraints(pattern=GAME_ID_RE.pattern)]
MapId = Annotated[str, StringConstraints(pattern=MAP_ID_RE.pattern)]
MatchId = Annotated[str, StringConstraints(pattern=MATCH_ID_RE.pattern)]
Digest = Annotated[str, StringConstraints(pattern=DIGEST_RE.pattern)]
UploadId = Annotated[str, StringConstraints(pattern=UPLOAD_ID_RE.pattern)]
GitHubRepo = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")]
GitHubTag = Annotated[str, StringConstraints(pattern=r"^coach-[a-z0-9][a-z0-9._-]{1,120}$")]
GitHubAsset = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9._-]{1,200}$")]

ADMIN_ONLY = "Only a verified Commons admin can publish Cozy Coach map packages."


def store_for(client) -> CoachStore:
    return CoachStore(client)


def replays_for(client) -> CoachReplayStore:
    return CoachReplayStore(client)


def assets_for(client):
    return shared_asset_store(client)


def is_admin(client, user) -> bool:
    if not getattr(user, "email_confirmed_at", None):
        return False
    try:
        return user_role(client, user.id) == "admin"
    except HTTPException as error:
        raise ToolError(f"{error.detail} Retry in a moment.") from error


def require_admin(client, user) -> None:
    if not is_admin(client, user):
        raise ToolError(ADMIN_ONLY)


def status(client, user):
    matches = store_for(client).list_matches(str(user.id), DEFAULT_GAME, limit=1)
    return {
        "in_use": bool(matches),
        "next_step": "Call coach_list_matches or coach_begin_replay_upload to sync a local demo.",
    }


def list_maps(client, _user, game_id: str | None = None):
    try:
        return {"maps": assets_for(client).list_maps(game_id=game_id, active_only=True)}
    except ValueError as err:
        raise ToolError(str(err)) from None


def publish_map_github(
    client,
    user,
    tag: str,
    asset_name: str,
    sha256: str,
    repo: str = "cozycommons/arcade-games",
    dry_run: bool = True,
):
    require_admin(client, user)
    assets = assets_for(client)
    try:
        if dry_run:
            return {
                "dry_run": True,
                **assets.check_github(repo, tag, sha256=sha256, asset_name=asset_name),
                "next_step": "Call coach_publish_map_github again with dry_run false to activate this map pack.",
            }
        return {
            "dry_run": False,
            **assets.publish_github(repo, tag, str(user.id), sha256=sha256, asset_name=asset_name),
        }
    except github_releases.MissingAssetError as err:
        raise ToolError(f"{err} Nothing was published.") from None
    except httpx.HTTPError as err:
        raise ToolError(f"GitHub release fetch failed ({type(err).__name__}). Nothing was published.") from None
    except (ValueError, tarfile.TarError, KeyError, TypeError) as err:
        raise ToolError(f"{err}. Nothing was published.") from None


def list_matches(client, user, game_id: str = DEFAULT_GAME, limit: int = 25, has_replay_only: bool = False):
    try:
        return {
            "matches": store_for(client).list_matches(
                str(user.id),
                game_id,
                limit=limit,
                has_replay_only=has_replay_only,
            )
        }
    except ValueError as err:
        raise ToolError(str(err)) from None


def begin_replay_upload(client, user, match_id: str, expected_sha256: str, expected_bytes: int, game_id: str = DEFAULT_GAME):
    try:
        result = replays_for(client).begin_upload(
            str(user.id),
            game_id,
            match_id,
            expected_sha256=expected_sha256,
            expected_bytes=expected_bytes,
        )
        return {
            **result,
            "next_step": (
                "Run `coach-client upload --file <parsed.json.gz> --put-url <upload_url>`, "
                "then call coach_finalize_replay with this upload_id."
            ),
        }
    except ValueError as err:
        raise ToolError(str(err)) from None


def finalize_replay(
    client,
    user,
    upload_id: str,
    map_id: str | None = None,
    mode: str | None = None,
    agent: str | None = None,
):
    try:
        return replays_for(client).finalize_upload(
            str(user.id),
            upload_id,
            map_id=map_id,
            mode=mode,
            agent=agent,
        )
    except (LookupError, ValueError) as err:
        raise ToolError(str(err)) from None


def pin_replay(client, user, match_id: str, pinned: bool = True, game_id: str = DEFAULT_GAME):
    try:
        return replays_for(client).pin_replay(str(user.id), game_id, match_id, pinned=pinned)
    except (LookupError, ValueError) as err:
        raise ToolError(str(err)) from None


def set_profile(
    client,
    user,
    handle: str = "",
    game_id: str = DEFAULT_GAME,
):
    try:
        return store_for(client).upsert_profile(
            str(user.id),
            game_id,
            handle=handle,
        )
    except ValueError as err:
        raise ToolError(str(err)) from None


def analyze_match(client, user, match_id: str, game_id: str = DEFAULT_GAME):
    uid = str(user.id)
    try:
        raw_gz = replays_for(client).download_replay(uid, game_id, match_id)
        doc = json.loads(gzip.decompress(raw_gz).decode("utf-8"))
        store = store_for(client)
        profile = store.get_profile(uid, game_id)
        handles = [a["handle"] for a in (profile.get("accounts") or []) if a.get("handle")]
        result = study.analyze_replay_document(
            doc,
            focus_handle=str(profile.get("handle") or ""),
            focus_handles=handles,
        )
        return store.save_match_analysis(
            uid,
            game_id,
            match_id,
            summary=result["summary"],
            fights=result["fights"],
            utility_grades=result["utility_grades"],
        )
    except (LookupError, ValueError, OSError) as err:
        raise ToolError(str(err)) from None


def get_playbook(client, user, game_id: str = DEFAULT_GAME, map_id: str | None = None):
    try:
        return {"playbooks": store_for(client).list_playbooks(str(user.id), game_id, map_id=map_id)}
    except ValueError as err:
        raise ToolError(str(err)) from None


def update_cues(
    client,
    user,
    game_id: str = DEFAULT_GAME,
    active_cues: list[dict[str, Any]] | None = None,
    dry_run: bool = True,
):
    if dry_run:
        current = store_for(client).get_cues(str(user.id), game_id)
        return {
            "dry_run": True,
            "game_id": game_id,
            "current_cues": current.get("active_cues_json", []),
            "proposed_cues": current.get("active_cues_json", []) if active_cues is None else active_cues,
            "next_step": "Call coach_update_cues with dry_run false to save these cues.",
        }
    try:
        saved = store_for(client).upsert_cues(str(user.id), game_id, active_cues=active_cues)
        return {"dry_run": False, "game_id": saved["game_id"], "active_cues": saved["active_cues_json"]}
    except ValueError as err:
        raise ToolError(str(err)) from None


def register_tools(mcp, context):
    async def invoke(scope, operation, *args):
        access = context.need_scope(scope)
        user = await context.signed_in_user(access)
        return await run_in_threadpool(operation, context.service_client, user, *args)

    @mcp.tool()
    async def coach_list_maps(game_id: GameId | None = None) -> dict:
        """List installed Cozy Coach 3D map packages (versioned scenes, textures, and collision)."""
        return await invoke(READ_SCOPE, list_maps, game_id)

    @mcp.tool()
    async def coach_publish_map_github(
        tag: GitHubTag,
        asset_name: GitHubAsset,
        sha256: Digest,
        repo: GitHubRepo = "cozycommons/arcade-games",
        dry_run: bool = True,
    ) -> dict:
        """Validate (dry_run=True) or activate (dry_run=False) a private Coach map release. Verified admins only."""
        return await invoke(EDIT_SCOPE, publish_map_github, tag, asset_name, sha256, repo, dry_run)

    @mcp.tool()
    async def coach_list_matches(
        game_id: GameId = DEFAULT_GAME,
        limit: Annotated[int, Field(ge=1, le=100)] = 25,
        has_replay_only: bool = False,
    ) -> dict:
        """List the signed-in user's Cozy Coach matches and their replay/analysis status."""
        return await invoke(READ_SCOPE, list_matches, game_id, limit, has_replay_only)

    @mcp.tool()
    async def coach_begin_replay_upload(
        match_id: MatchId,
        expected_sha256: Digest,
        expected_bytes: Annotated[int, Field(ge=1, le=MAX_REPLAY_BYTES)],
        game_id: GameId = DEFAULT_GAME,
    ) -> dict:
        """Mint a short-lived presigned Storage PUT URL so credential-free coach-client can upload a parsed replay."""
        return await invoke(EDIT_SCOPE, begin_replay_upload, match_id, expected_sha256, expected_bytes, game_id)

    @mcp.tool()
    async def coach_finalize_replay(
        upload_id: UploadId,
        map_id: MapId | None = None,
        mode: Annotated[str, Field(max_length=64)] | None = None,
        agent: Annotated[str, Field(max_length=64)] | None = None,
    ) -> dict:
        """Verify an uploaded replay's SHA-256, enforce ephemeral per-user retention, and queue analysis."""
        return await invoke(EDIT_SCOPE, finalize_replay, upload_id, map_id, mode, agent)

    @mcp.tool()
    async def coach_pin_replay(
        match_id: MatchId,
        pinned: bool = True,
        game_id: GameId = DEFAULT_GAME,
    ) -> dict:
        """Pin or unpin one of your stored replays so it survives the ephemeral retention sweep."""
        return await invoke(EDIT_SCOPE, pin_replay, match_id, pinned, game_id)

    @mcp.tool()
    async def coach_set_profile(
        handle: Annotated[str, Field(max_length=120)],
        game_id: GameId = DEFAULT_GAME,
    ) -> dict:
        """Set the signed-in user's in-game handle (e.g. 'name#tag') used to focus Fight Study analysis."""
        return await invoke(EDIT_SCOPE, set_profile, handle, game_id)

    @mcp.tool()
    async def coach_analyze_match(
        match_id: MatchId,
        game_id: GameId = DEFAULT_GAME,
    ) -> dict:
        """Run Fight Study and flash-grade analysis on one of the signed-in user's stored replays."""
        return await invoke(EDIT_SCOPE, analyze_match, match_id, game_id)

    @mcp.tool()
    async def coach_get_playbook(
        game_id: GameId = DEFAULT_GAME,
        map_id: MapId | None = None,
    ) -> dict:
        """Read the signed-in user's saved per-map Attack/Defense playbooks and utility throws."""
        return await invoke(READ_SCOPE, get_playbook, game_id, map_id)

    @mcp.tool()
    async def coach_update_cues(
        active_cues: list[dict[str, Any]] = Field(default_factory=list, max_length=32),
        game_id: GameId = DEFAULT_GAME,
        dry_run: bool = True,
    ) -> dict:
        """Preview (dry_run=True) or save (dry_run=False) the signed-in user's active coaching cues."""
        return await invoke(EDIT_SCOPE, update_cues, game_id, active_cues, dry_run)


provider = ToolProvider(
    "coach",
    register_tools,
    {
        "coach_list_maps": "read",
        "coach_publish_map_github": "edit",
        "coach_list_matches": "read",
        "coach_begin_replay_upload": "edit",
        "coach_finalize_replay": "edit",
        "coach_pin_replay": "edit",
        "coach_set_profile": "edit",
        "coach_analyze_match": "edit",
        "coach_get_playbook": "read",
        "coach_update_cues": "edit",
    },
    title="Cozy Coach",
    status=status,
)
