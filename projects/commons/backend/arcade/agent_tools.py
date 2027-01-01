"""Arcade package publishing on the shared connector, for verified Commons admins.

An archive is about 30 MB, too large for a tool argument, so publishing takes
three calls: `arcade_begin_upload` returns a signed URL for one PUT of the
.tar.gz, `arcade_publish` with `dry_run` validates it exactly as the admin
upload control does, and `arcade_publish` without it stores and activates it.
`arcade_activate` switches back to any published version.
"""
import hashlib
import tarfile
from typing import Annotated, Literal
from uuid import UUID, uuid4

import httpx
from fastapi import HTTPException
from fastmcp.exceptions import ToolError
from pydantic import Field, StringConstraints
from starlette.concurrency import run_in_threadpool

from cc_mcp.server import EDIT_SCOPE, READ_SCOPE, ToolProvider
from commons_roles import user_role
from . import controls, github_releases, performance_summary
from .ephemeral_cache import shared_ephemeral_cache
from .matches import ID_PATTERN
from .origin import player_origin
from .package_store import MAX_UPLOAD, MAX_UPLOAD_PARTS, SINGLE_OBJECT_LIMIT, UPLOAD_LIFETIME, shared_store
from .shares import (
    DEFAULT_TTL_HOURS,
    MAX_TTL_HOURS,
    MIN_TTL_HOURS,
    SHARE_ID_RE,
    shared_web_shares,
)

Digest = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]
UploadId = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{32}$")]
GitHubRepo = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")]
GitHubTag = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9._/@+-]{1,128}$")]
GitHubAsset = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9._-]{1,200}$")]
LoadGameId = Annotated[str, StringConstraints(pattern=r"^(?:_shelf|[a-z0-9][a-z0-9_-]{0,39})$")]
GameId = Annotated[str, StringConstraints(pattern=controls.GAME_ID.pattern)]
ShareId = Annotated[str, StringConstraints(pattern=SHARE_ID_RE.pattern)]
MapId = Annotated[str, StringConstraints(pattern=ID_PATTERN)]
ShareLabel = Annotated[str, StringConstraints(max_length=80)]
ADMIN_ONLY = "Only a verified Commons admin can publish Arcade packages."


def store_for(client):
    return shared_store(client)


def shares_for(client):
    return shared_web_shares(client)


def is_admin(client, user) -> bool:
    if not getattr(user, "email_confirmed_at", None):
        return False
    try:
        return user_role(client, user.id) == "admin"
    except HTTPException as error:
        raise ToolError(f"{error.detail} Retry in a moment.") from error


def status(client, user):
    admin = is_admin(client, user)
    return {"in_use": admin, "next_step": "Call arcade_versions." if admin else ADMIN_ONLY}


def require_admin(client, user):
    if not is_admin(client, user):
        raise ToolError(ADMIN_ONLY)


def versions(client, user):
    require_admin(client, user)
    store = store_for(client)
    return {"active": store.active_digest(), "versions": store.versions()}


def performance(client, user, game: str | None = None, map_id: str | None = None, days: int = 7,
                only_mine: bool = False, report_id: UUID | None = None):
    require_admin(client, user)
    if report_id is not None:
        report = performance_summary.one_report(client, str(report_id))
        if report is None:
            raise ToolError("No performance report has that id. Reports are kept for 30 days.")
        return report
    return performance_summary.summarize(performance_summary.reports(
        client, game=game, map_id=map_id, user_id=str(user.id) if only_mine else None, days=days))


def load_performance(client, user, game: str | None = None, surface: str | None = None, days: int = 7,
                     only_mine: bool = False):
    require_admin(client, user)
    return performance_summary.summarize_loads(performance_summary.load_reports(
        client, game=game, surface=surface, user_id=str(user.id) if only_mine else None, days=days))


def begin_upload(client, user, parts: int = 1):
    require_admin(client, user)
    upload_id = uuid4().hex
    try:
        urls = store_for(client).begin_upload(str(user.id), upload_id, parts=parts)
    except ValueError as error:
        raise ToolError(str(error)) from None
    base = {
        "upload_id": upload_id, "method": "PUT",
        "headers": {"Content-Type": "application/gzip"},
        "max_bytes": MAX_UPLOAD, "max_part_bytes": SINGLE_OBJECT_LIMIT,
        "expires_in_seconds": UPLOAD_LIFETIME - 60 * 60,
    }
    if parts == 1:
        return {**base, "upload_url": urls,
                "next_step": "PUT the .tar.gz to upload_url, then call arcade_publish with its sha256 and dry_run true."}
    return {**base, "parts": [{"part": idx, "upload_url": url} for idx, url in enumerate(urls)],
            "next_step": f"PUT each ordered <=36 MB slice to its upload_url, then call arcade_publish with parts={parts}, the full archive sha256, and dry_run true."}


def publish(client, user, upload_id, sha256, dry_run, parts: int = 1):
    require_admin(client, user)
    store = store_for(client)
    content = store.staged(str(user.id), upload_id, parts=parts)
    if content is None:
        raise ToolError(f"No uploaded archive for upload {upload_id}. Call arcade_begin_upload and PUT the archive "
                        "to its URL first; an upload is yours alone and expires after two hours.")
    if len(content) > MAX_UPLOAD:
        store.discard(str(user.id), upload_id, parts=parts)
        raise ToolError(f"The archive exceeds {MAX_UPLOAD // (1024 * 1024)} MB; nothing was published.")
    actual = hashlib.sha256(content).hexdigest()
    if actual != sha256:
        raise ToolError(f"The uploaded archive has sha256 {actual}, not {sha256}. Upload it again or pass its digest.")
    try:
        if dry_run:
            return {"dry_run": True, **store.check(content),
                    "next_step": "Call arcade_publish again with dry_run false to store and activate it."}
        published = store.publish(content, str(user.id))
    except (ValueError, tarfile.TarError, KeyError, TypeError) as error:
        store.discard(str(user.id), upload_id, parts=parts)
        detail = str(error) if type(error) is ValueError else "Invalid or damaged game package"
        raise ToolError(f"{detail}. Nothing was published; the active version is unchanged.") from None
    store.discard(str(user.id), upload_id, parts=parts)
    return {"dry_run": False, "active": True, **published}


def prune(client, user, keep_recent: int = 2, dry_run: bool = True):
    require_admin(client, user)
    try:
        result = store_for(client).prune(keep_recent=keep_recent, dry_run=dry_run)
    except ValueError as error:
        raise ToolError(str(error)) from None
    if dry_run:
        result["next_step"] = "Call arcade_prune with dry_run false to delete these unreferenced storage blobs."
    return result


def publish_github(client, user, tag: str, sha256: str, asset_name: str | None = None,
                   repo: str = "cozycommons/arcade-games", dry_run: bool = True):
    require_admin(client, user)
    store = store_for(client)
    try:
        if dry_run:
            return {
                "dry_run": True,
                **store.check_github(repo, tag, sha256=sha256, asset_name=asset_name),
                "next_step": "Call arcade_publish_github again with dry_run false to activate this GitHub release.",
            }
        published = store.publish_github(repo, tag, str(user.id), sha256=sha256, asset_name=asset_name)
    except github_releases.MissingAssetError as error:
        raise ToolError(f"{error} Nothing was published; the active version is unchanged.") from None
    except httpx.HTTPError as error:
        raise ToolError(f"GitHub release fetch failed ({type(error).__name__}). Nothing was published.") from None
    except (ValueError, tarfile.TarError, KeyError, TypeError) as error:
        detail = str(error) if type(error) is ValueError else "Invalid or damaged game package"
        raise ToolError(f"{detail}. Nothing was published; the active version is unchanged.") from None
    return {"dry_run": False, "active": True, **published}


def activate(client, user, digest, dry_run):
    require_admin(client, user)
    store = store_for(client)
    known = {row["digest"]: row for row in store.versions()}
    if digest not in known:
        raise ToolError("No published version has that digest. Call arcade_versions for the list.")
    if dry_run:
        return {"dry_run": True, "active": store.active_digest(), "would_activate": digest,
                "games": known[digest]["games"]}
    try:
        return {"dry_run": False, **store.activate(digest, str(user.id))}
    except ValueError as error:
        raise ToolError(f"{error}. The active version is unchanged.") from None


def create_web_share(client, user, game: str, ttl_hours: int = DEFAULT_TTL_HOURS,
                     version: str | None = None, label: str | None = None):
    require_admin(client, user)
    store = store_for(client)
    bundle = store.version(version) if version else store.current()
    if bundle is None:
        raise ToolError("No installed Arcade package version matches. Call arcade_versions first.")
    entry = bundle.game(game)
    if entry is None:
        raise ToolError(f"Game {game!r} is not in package version {bundle.digest}.")
    if entry.get("kind") != "web_bundle":
        raise ToolError(f"Game {game!r} is not a web_bundle; secret short links are for web_bundle games only.")
    try:
        created = shares_for(client).create(
            game=game, digest=bundle.digest, created_by=str(user.id),
            ttl_hours=ttl_hours, label=label,
        )
    except ValueError as error:
        raise ToolError(str(error)) from None
    base = player_origin() or "https://api.cozycommons.dev"
    return {
        **created,
        "title": entry["title"],
        "share_url": f"https://cozycommons.dev/arcade/s/{created['code']}",
        "url": f"{base}/arcade/s/{created['code']}/",
    }


def ephemeral_cache_status(client, user):
    require_admin(client, user)
    return shared_ephemeral_cache().status()


def ephemeral_cache_sweep(client, user, dry_run: bool = True, evict_game: str | None = None):
    require_admin(client, user)
    try:
        report = shared_ephemeral_cache().sweep(force=True, dry_run=dry_run, evict_game=evict_game)
    except ValueError as error:
        raise ToolError(str(error)) from None
    if dry_run:
        report["next_step"] = "Call arcade_ephemeral_cache_sweep with dry_run false to apply these evictions."
    return report


def list_web_shares(client, user, include_inactive: bool = False):
    require_admin(client, user)
    return {"shares": shares_for(client).list(include_inactive=include_inactive)}


def revoke_web_share(client, user, share_id: str):
    require_admin(client, user)
    revoked = shares_for(client).revoke(share_id)
    if revoked is None:
        raise ToolError(f"No web share has id {share_id!r}. Call arcade_list_web_shares for active ids.")
    return revoked


def register_tools(mcp, context):
    async def invoke(scope, operation, *args):
        access = context.need_scope(scope)
        user = await context.signed_in_user(access)
        return await run_in_threadpool(operation, context.service_client, user, *args)

    @mcp.tool(annotations={"readOnlyHint": True, "openWorldHint": False})
    async def arcade_versions() -> dict:
        """List the 20 newest published Arcade package versions and which one new launches get."""
        return await invoke(READ_SCOPE, versions)

    @mcp.tool(annotations={"readOnlyHint": True, "openWorldHint": False})
    async def arcade_performance(game: GameId | None = None, map_id: MapId | None = None,
                                 days: Annotated[int, Field(ge=1, le=performance_summary.MAX_DAYS)] = 7,
                                 only_mine: Annotated[bool, Field(strict=True)] = False,
                                 report_id: UUID | None = None) -> dict:
        """Find why arcade games were slow, from reports that signed-in players' browsers send while they play.

        Returns per game: frame rate, time lost to slow frames, its causes ranked, maps, graphics cards, and whether the newest
        package is slower than the one before it. Pass a `report_id` from `newest` or `worst` for that visit's slowest
        moments, frame by frame. Use `only_mine` when the caller says a game felt slow to them.
        """
        return await invoke(READ_SCOPE, performance, game, map_id, days, only_mine, report_id)

    @mcp.tool(annotations={"readOnlyHint": True, "openWorldHint": False})
    async def arcade_load_performance(
        game: LoadGameId | None = None,
        surface: Literal["kids", "arcade"] | None = None,
        days: Annotated[int, Field(ge=1, le=performance_summary.MAX_DAYS)] = 7,
        only_mine: Annotated[bool, Field(strict=True)] = False,
    ) -> dict:
        """Inspect Arcade/Kids load-time telemetry: p50/p95/p99 latency, 10s SLO status, cache hit rate, retries, browser reloads/aborts, and slowest launches."""
        return await invoke(READ_SCOPE, load_performance, game, surface, days, only_mine)

    @mcp.tool(annotations={"readOnlyHint": False, "destructiveHint": False, "openWorldHint": False})
    async def arcade_begin_upload(parts: Annotated[int, Field(ge=1, le=MAX_UPLOAD_PARTS)] = 1) -> dict:
        """Get signed URL(s) for one PUT (or multi-part <=36 MB slices) of a package .tar.gz (up to 100 MB total)."""
        return await invoke(EDIT_SCOPE, begin_upload, parts)

    @mcp.tool(annotations={"readOnlyHint": False, "destructiveHint": False, "openWorldHint": False})
    async def arcade_publish(upload_id: UploadId, sha256: Digest,
                             dry_run: Annotated[bool, Field(strict=True)] = True,
                             parts: Annotated[int, Field(ge=1, le=MAX_UPLOAD_PARTS)] = 1) -> dict:
        """Validate an uploaded package (dry run), or store it and make it the active version.

        Pass `parts` matching `arcade_begin_upload` for multi-part uploads.
        Publishing the same bytes again records no new version and only reactivates them.
        A game already running keeps the version it launched with.
        """
        return await invoke(EDIT_SCOPE, publish, upload_id, sha256, dry_run, parts)

    @mcp.tool(annotations={"readOnlyHint": False, "destructiveHint": False, "openWorldHint": False})
    async def arcade_activate(digest: Digest, dry_run: Annotated[bool, Field(strict=True)] = True) -> dict:
        """Preview or switch the active version to an already published one, for example to roll back."""
        return await invoke(EDIT_SCOPE, activate, digest, dry_run)

    @mcp.tool(annotations={"readOnlyHint": False, "destructiveHint": True, "openWorldHint": False})
    async def arcade_prune(keep_recent: Annotated[int, Field(ge=0, le=20)] = 2,
                           dry_run: Annotated[bool, Field(strict=True)] = True) -> dict:
        """Preview or delete stale package blobs and unreferenced chunks from Arcade Storage.

        Always preserves the active version, the standalone Practice version, live recipes,
        and up to `keep_recent` newest stored versions for rollback.
        """
        return await invoke(EDIT_SCOPE, prune, keep_recent, dry_run)

    @mcp.tool(annotations={"readOnlyHint": False, "destructiveHint": False, "openWorldHint": True})
    async def arcade_publish_github(tag: GitHubTag, sha256: Digest,
                                    asset_name: GitHubAsset | None = None,
                                    repo: GitHubRepo = "cozycommons/arcade-games",
                                    dry_run: Annotated[bool, Field(strict=True)] = True) -> dict:
        """Validate and activate an Arcade package directly from a GitHub Release (zero binary bytes in Supabase).

        Fetches the release asset on demand, verifies its exact sha256 and archive layout, and
        stores only a ~250-byte pointer in Storage so future restarts re-fetch from GitHub.
        """
        return await invoke(EDIT_SCOPE, publish_github, tag, sha256, asset_name, repo, dry_run)

    @mcp.tool(annotations={"readOnlyHint": False, "destructiveHint": False, "openWorldHint": False})
    async def arcade_create_web_share(game: GameId,
                                      ttl_hours: Annotated[int, Field(ge=MIN_TTL_HOURS, le=MAX_TTL_HOURS)] = DEFAULT_TTL_HOURS,
                                      version: Digest | None = None,
                                      label: ShareLabel | None = None) -> dict:
        """Mint an unlisted secret shareable short link (/arcade/s/{code}/) for a web_bundle game (e.g. halo-ce).

        Anyone with the link can load the bundle in their browser with COOP/COEP isolation until it expires or is revoked.
        The raw secret code is returned once here and stored only as a SHA-256 hash.
        """
        return await invoke(EDIT_SCOPE, create_web_share, game, ttl_hours, version, label)

    @mcp.tool(annotations={"readOnlyHint": True, "openWorldHint": False})
    async def arcade_list_web_shares(include_inactive: Annotated[bool, Field(strict=True)] = False) -> dict:
        """List secret web-bundle share links (metadata only; raw secret codes are never returned)."""
        return await invoke(READ_SCOPE, list_web_shares, include_inactive)

    @mcp.tool(annotations={"readOnlyHint": False, "destructiveHint": True, "openWorldHint": False})
    async def arcade_revoke_web_share(share_id: ShareId) -> dict:
        """Immediately revoke a secret web-bundle share link by its share_id."""
        return await invoke(EDIT_SCOPE, revoke_web_share, share_id)

    @mcp.tool(annotations={"readOnlyHint": True, "openWorldHint": False})
    async def arcade_ephemeral_cache_status() -> dict:
        """Inspect the ephemeral VPS game asset cache (bytes used, cap, sliding TTL, per-game packs, and LRU queue)."""
        return await invoke(READ_SCOPE, ephemeral_cache_status)

    @mcp.tool(annotations={"readOnlyHint": False, "destructiveHint": True, "openWorldHint": False})
    async def arcade_ephemeral_cache_sweep(
        dry_run: Annotated[bool, Field(strict=True)] = True,
        evict_game: GameId | None = None,
    ) -> dict:
        """Reconcile newly rclone-staged assets and apply sliding TTL + LRU size-cap eviction (or evict one game)."""
        return await invoke(EDIT_SCOPE, ephemeral_cache_sweep, dry_run, evict_game)


provider = ToolProvider(
    "arcade", register_tools,
    {"arcade_versions": "read", "arcade_performance": "read", "arcade_load_performance": "read",
     "arcade_begin_upload": "edit", "arcade_publish": "edit",
     "arcade_activate": "edit", "arcade_prune": "edit", "arcade_publish_github": "edit",
     "arcade_create_web_share": "edit", "arcade_list_web_shares": "read", "arcade_revoke_web_share": "edit",
     "arcade_ephemeral_cache_status": "read", "arcade_ephemeral_cache_sweep": "edit"},
    title="Cozy Arcade", description="Publish, roll back, prune, share, and manage ephemeral cache for Arcade packages (verified admins only).",
    url="https://cozycommons.dev/arcade", status=status)
