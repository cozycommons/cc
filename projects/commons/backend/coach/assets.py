"""Private per-map asset store backed by GitHub Releases and local disk LRU cache.

Mirrors `arcade/package_store.py` + `arcade/github_releases.py`:
- Map scenes, textures, and collision geometry live strictly in private GitHub
  Releases on allowlisted repos (`ARCADE_GITHUB_REPOS`, default `cozycommons/arcade-games`).
- Postgres (`coach_map_packages`) stores only verified metadata + release pointers.
- Archives are fetched on demand, verified against their exact SHA-256 digest and
  per-file manifest hashes, unpacked into a bounded local LRU cache, and streamed
  privately to signed-in Cozy Coach users.
"""
from __future__ import annotations

from collections import OrderedDict
from datetime import datetime, timezone
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import tarfile
import tempfile
import threading
import time
from typing import Any

from arcade import github_releases

from .constants import (
    CACHED_MAPS,
    DISPLAY_NAME_RE,
    MAP_PACKAGE_KIND,
    MAP_SCHEMA_VERSION,
    MAX_MAP_ARCHIVE_BYTES,
    MAX_MAP_UNPACKED_BYTES,
    REQUIRED_MAP_ROLES,
    validate_coach_tag,
    validate_digest,
    validate_filename,
    validate_game_id,
    validate_map_id,
)


_UNPACK_SLOT = threading.Lock()


class MapPackageBusyError(RuntimeError):
    pass


def _is_safe_tar_member(name: str) -> bool:
    if not name or name.startswith("/") or name.startswith("\\"):
        return False
    parts = PurePosixPath(name).parts
    return not any(part in ("..", "") for part in parts)


def validate_map_archive_bytes(raw: bytes, *, expected_sha256: str | None = None) -> dict[str, Any]:
    """Validate a coach-map-v1 .tar.gz archive in memory and return parsed metadata."""
    if not raw:
        raise ValueError("Map archive is empty")
    if len(raw) > MAX_MAP_ARCHIVE_BYTES:
        raise ValueError(f"Map archive exceeds {MAX_MAP_ARCHIVE_BYTES // (1024 * 1024)} MiB limit")

    actual_sha = hashlib.sha256(raw).hexdigest()
    if expected_sha256 is not None:
        wanted = validate_digest(expected_sha256)
        if actual_sha != wanted:
            raise ValueError(f"Archive sha256 {actual_sha} does not match expected {wanted}")

    seen_files: dict[str, tuple[int, str]] = {}
    manifest: dict[str, Any] | None = None
    total_unpacked = 0

    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as tar:
        for member in tar.getmembers():
            if not _is_safe_tar_member(member.name):
                raise ValueError(f"Unsafe archive path: {member.name!r}")
            if not member.isfile():
                raise ValueError(f"Only regular files are allowed in map archives: {member.name!r}")
            if member.size < 0:
                raise ValueError(f"Invalid member size: {member.name!r}")
            total_unpacked += member.size
            if total_unpacked > MAX_MAP_UNPACKED_BYTES:
                raise ValueError(f"Expanded map archive exceeds {MAX_MAP_UNPACKED_BYTES // (1024 * 1024)} MiB limit")
            if member.name in seen_files or (member.name == "manifest.json" and manifest is not None):
                raise ValueError(f"Duplicate archive member: {member.name!r}")

            extracted = tar.extractfile(member)
            if extracted is None:
                raise ValueError(f"Unreadable archive member: {member.name!r}")

            if member.name == "manifest.json":
                manifest = json.loads(extracted.read().decode("utf-8"))
                continue

            if not member.name.startswith("files/"):
                raise ValueError(f"Unexpected member outside files/: {member.name!r}")

            digest = hashlib.sha256()
            size = 0
            for chunk in iter(lambda: extracted.read(1024 * 1024), b""):
                digest.update(chunk)
                size += len(chunk)
            seen_files[member.name] = (size, digest.hexdigest())

    if not isinstance(manifest, dict):
        raise ValueError("Map archive is missing manifest.json")
    if manifest.get("schema_version") != MAP_SCHEMA_VERSION or manifest.get("kind") != MAP_PACKAGE_KIND:
        raise ValueError("Unsupported map archive manifest header")

    game_id = validate_game_id(str(manifest.get("game_id") or ""))
    map_id = validate_map_id(str(manifest.get("map_id") or ""))
    display_name = str(manifest.get("display_name") or "").strip()
    if not DISPLAY_NAME_RE.fullmatch(display_name):
        raise ValueError(f"Invalid map display_name: {display_name!r}")

    files = manifest.get("files")
    if not isinstance(files, dict) or not files:
        raise ValueError("Map manifest files table must be non-empty")

    expected_paths: set[str] = set()
    present_roles: set[str] = set()
    for fname, meta in files.items():
        validate_filename(fname)
        if not isinstance(meta, dict):
            raise ValueError(f"Invalid file metadata for {fname!r}")
        arc_path = str(meta.get("path") or "")
        if arc_path != f"files/{fname}":
            raise ValueError(f"Manifest path mismatch for {fname!r}")
        expected_paths.add(arc_path)
        actual = seen_files.get(arc_path)
        if actual is None:
            raise ValueError(f"Manifest references missing file {arc_path!r}")
        actual_size, actual_file_sha = actual
        if actual_size != meta.get("size") or actual_file_sha != meta.get("sha256"):
            raise ValueError(f"Integrity mismatch for {arc_path!r}")
        present_roles.add(str(meta.get("role") or ""))

    extra = sorted(set(seen_files) - expected_paths)
    if extra:
        raise ValueError(f"Unlisted file(s) in map archive: {', '.join(extra)}")

    missing_roles = sorted(REQUIRED_MAP_ROLES[game_id] - present_roles)
    if missing_roles:
        raise ValueError(f"Map archive missing required {game_id} role(s): {', '.join(missing_roles)}")

    return {
        "game_id": game_id,
        "map_id": map_id,
        "display_name": display_name,
        "version_sha256": actual_sha,
        "archive_size": len(raw),
        "manifest": manifest,
        "files": sorted(files.keys()),
    }


def _unpack_verified_archive(raw: bytes, dest_dir: Path) -> Path:
    dest_dir.parent.mkdir(parents=True, exist_ok=True)
    if (dest_dir / "manifest.json").is_file():
        return dest_dir
    tmp_dir = Path(tempfile.mkdtemp(prefix=f".tmp-{dest_dir.name}-", dir=str(dest_dir.parent)))
    try:
        with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as tar:
            for member in tar.getmembers():
                if not _is_safe_tar_member(member.name) or not member.isfile():
                    raise ValueError(f"Unsafe member during unpack: {member.name!r}")
                target = tmp_dir / member.name
                target.parent.mkdir(parents=True, exist_ok=True)
                extracted = tar.extractfile(member)
                if extracted is None:
                    raise ValueError(f"Unreadable member during unpack: {member.name!r}")
                with target.open("wb") as fh:
                    shutil.copyfileobj(extracted, fh)
        if dest_dir.exists():
            # Never delete a live directory another request may be streaming from.
            shutil.rmtree(tmp_dir, ignore_errors=True)
            return dest_dir
        try:
            tmp_dir.replace(dest_dir)
        except OSError:
            if (dest_dir / "manifest.json").is_file():
                shutil.rmtree(tmp_dir, ignore_errors=True)
                return dest_dir
            raise
        return dest_dir
    except Exception:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise


class CoachMapAssetStore:
    """Manages versioned private map packs in Postgres + local disk LRU cache."""

    def __init__(self, supabase, *, cache_dir: Path | None = None, max_cached: int = CACHED_MAPS):
        self.supabase = supabase
        self.cache_dir = cache_dir or Path(
            os.environ.get("COACH_ASSETS_CACHE_DIR") or Path(tempfile.gettempdir()) / "cozy-coach-maps"
        )
        self.max_cached = max(1, max_cached)
        self._lock = threading.RLock()
        self._lru: OrderedDict[tuple[str, str, str], Path] = OrderedDict()
        self._pkg_cache: dict[tuple[str, str, str], dict[str, Any]] = {}
        self._active_maps_cache: dict[str | None, tuple[float, list[dict[str, Any]]]] = {}
        self._retired: list[Path] = []
        self._sweep_disk_cache()

    def _sweep_disk_cache(self) -> None:
        """Clean leftover temp/retiring directories and re-index verified cached map packs."""
        if not self.cache_dir.is_dir():
            return
        found: list[tuple[float, tuple[str, str, str], Path]] = []
        for entry in list(self.cache_dir.rglob("*")):
            if not entry.is_dir():
                continue
            name = entry.name
            if name.startswith(".tmp-") or name.startswith(".retiring-"):
                shutil.rmtree(entry, ignore_errors=True)
        for manifest_path in self.cache_dir.glob("*/*/*/manifest.json"):
            pkg_dir = manifest_path.parent
            try:
                rel = pkg_dir.relative_to(self.cache_dir)
                if len(rel.parts) != 3:
                    continue
                game_id, map_id, digest = rel.parts
                validate_game_id(game_id)
                validate_map_id(map_id)
                validate_digest(digest)
                found.append((manifest_path.stat().st_mtime, (game_id, map_id, digest), pkg_dir))
            except (ValueError, OSError):
                continue
        found.sort(key=lambda item: item[0])
        for _, key, pkg_dir in found:
            self._lru[key] = pkg_dir
        while len(self._lru) > self.max_cached:
            _, evicted = self._lru.popitem(last=False)
            shutil.rmtree(evicted, ignore_errors=True)

    def _drain_retired(self, *, keep: int = 1) -> None:
        """Delay deleting evicted cache directories so in-flight FileResponses finish streaming."""
        while len(self._retired) > keep:
            stale = self._retired.pop(0)
            shutil.rmtree(stale, ignore_errors=True)

    def _fetch_github_bytes(self, repo: str, tag: str, *, asset_name: str, expected_sha256: str) -> tuple[Any, bytes]:
        validate_coach_tag(tag)
        asset = github_releases.resolve_release_asset(
            repo,
            tag=tag,
            asset_name=asset_name,
            max_bytes=MAX_MAP_ARCHIVE_BYTES,
        )
        raw = github_releases.download_release_asset(
            asset.repo,
            asset.asset_id,
            expected_size=asset.size,
            max_bytes=MAX_MAP_ARCHIVE_BYTES,
        )
        return asset, raw

    def check_github(self, repo: str, tag: str, *, sha256: str, asset_name: str) -> dict[str, Any]:
        """Dry-run validate a private GitHub Release map archive without writing DB state."""
        wanted = validate_digest(sha256)
        asset, raw = self._fetch_github_bytes(repo, tag, asset_name=asset_name, expected_sha256=wanted)
        checked = validate_map_archive_bytes(raw, expected_sha256=wanted)
        return {
            "repo": asset.repo,
            "tag": asset.tag,
            "asset_name": asset.asset_name,
            **checked,
        }

    def publish_github(
        self,
        repo: str,
        tag: str,
        installed_by: str,
        *,
        sha256: str,
        asset_name: str,
    ) -> dict[str, Any]:
        """Validate, atomically record, and activate a private GitHub Release map archive."""
        checked = self.check_github(repo, tag, sha256=sha256, asset_name=asset_name)
        game_id = checked["game_id"]
        map_id = checked["map_id"]
        version_sha = checked["version_sha256"]

        self.supabase.rpc(
            "coach_activate_map_package",
            {
                "p_game_id": game_id,
                "p_map_id": map_id,
                "p_version_sha256": version_sha,
                "p_display_name": checked["display_name"],
                "p_github_repo": checked["repo"],
                "p_release_tag": checked["tag"],
                "p_asset_name": checked["asset_name"],
                "p_archive_size": checked["archive_size"],
                "p_manifest_json": checked["manifest"],
                "p_installed_by": installed_by,
            },
        ).execute()
        with self._lock:
            self._active_maps_cache.clear()
        return {
            "game_id": game_id,
            "map_id": map_id,
            "display_name": checked["display_name"],
            "version_sha256": version_sha,
            "archive_size": checked["archive_size"],
            "release_tag": checked["tag"],
            "asset_name": checked["asset_name"],
            "files": checked["files"],
            "active": True,
        }

    def list_maps(self, *, game_id: str | None = None, active_only: bool = True) -> list[dict[str, Any]]:
        norm_game = validate_game_id(game_id) if game_id is not None else None
        now_m = time.monotonic()
        if active_only:
            with self._lock:
                cached = self._active_maps_cache.get(norm_game)
                if cached is not None and (now_m - cached[0]) < 60.0:
                    return [dict(item) for item in cached[1]]

        query = self.supabase.table("coach_map_packages").select(
            "game_id,map_id,version_sha256,display_name,github_repo,release_tag,asset_name,archive_size,active,installed_at,manifest_json"
        )
        if norm_game is not None:
            query = query.eq("game_id", norm_game)
        if active_only:
            query = query.eq("active", True)
        rows = query.order("map_id").execute().data or []
        out = []
        for row in rows:
            manifest = row.get("manifest_json") or {}
            out.append({
                "game_id": row["game_id"],
                "map_id": row["map_id"],
                "display_name": row["display_name"],
                "version_sha256": row["version_sha256"],
                "archive_size": row["archive_size"],
                "release_tag": row["release_tag"],
                "asset_name": row["asset_name"],
                "active": bool(row.get("active")),
                "installed_at": row.get("installed_at"),
                "files": sorted((manifest.get("files") or {}).keys()),
                "asset_root": f"/coach/assets/v/{row['version_sha256']}/{row['game_id']}/{row['map_id']}",
            })
        if active_only:
            with self._lock:
                self._active_maps_cache[norm_game] = (now_m, [dict(item) for item in out])
        return out

    def get_package_row(self, game_id: str, map_id: str, *, version_sha256: str | None = None) -> dict[str, Any] | None:
        game_id = validate_game_id(game_id)
        map_id = validate_map_id(map_id)
        validated_sha = validate_digest(version_sha256) if version_sha256 is not None else None
        if validated_sha is not None:
            cache_key = (game_id, map_id, validated_sha)
            with self._lock:
                cached = self._pkg_cache.get(cache_key)
                if cached is not None:
                    return cached

        query = (
            self.supabase.table("coach_map_packages")
            .select("*")
            .eq("game_id", game_id)
            .eq("map_id", map_id)
        )
        if validated_sha is not None:
            query = query.eq("version_sha256", validated_sha)
        else:
            query = query.eq("active", True)
        rows = query.limit(1).execute().data or []
        row = rows[0] if rows else None
        if row is not None and row.get("version_sha256"):
            with self._lock:
                self._pkg_cache[(game_id, map_id, str(row["version_sha256"]))] = row
        return row

    def ensure_unpacked(self, game_id: str, map_id: str, *, version_sha256: str | None = None) -> tuple[Path, dict[str, Any]]:
        """Ensure the requested map package is unpacked in the local disk LRU cache."""
        row = self.get_package_row(game_id, map_id, version_sha256=version_sha256)
        if row is None:
            raise LookupError(f"No installed map package for {game_id}/{map_id}")

        return self._unpack(row), row

    def _unpack(self, row: dict[str, Any]) -> Path:
        digest = str(row["version_sha256"])
        key = (row["game_id"], row["map_id"], digest)
        dest_dir = self.cache_dir / row["game_id"] / row["map_id"] / digest

        with self._lock:
            if key in self._lru and (self._lru[key] / "manifest.json").is_file():
                self._lru.move_to_end(key)
                return self._lru[key]

        if not _UNPACK_SLOT.acquire(blocking=False):
            raise MapPackageBusyError
        try:
            with self._lock:
                if key in self._lru and (self._lru[key] / "manifest.json").is_file():
                    self._lru.move_to_end(key)
                    return self._lru[key]

            if not (dest_dir / "manifest.json").is_file():
                _, raw = self._fetch_github_bytes(
                    row["github_repo"],
                    row["release_tag"],
                    asset_name=row["asset_name"],
                    expected_sha256=digest,
                )
                validate_map_archive_bytes(raw, expected_sha256=digest)
                _unpack_verified_archive(raw, dest_dir)

            with self._lock:
                if dest_dir in self._retired:
                    self._retired.remove(dest_dir)
                self._lru[key] = dest_dir
                self._lru.move_to_end(key)
                while len(self._lru) > self.max_cached:
                    _, evicted = self._lru.popitem(last=False)
                    if evicted not in self._retired:
                        self._retired.append(evicted)
                self._drain_retired(keep=1)
                return dest_dir
        finally:
            _UNPACK_SLOT.release()

    def resolve_map_file(
        self,
        game_id: str,
        map_id: str,
        version_sha256: str,
        filename: str,
        *,
        active_only: bool = False,
    ) -> tuple[Path, str, str | None]:
        """Resolve one verified file from a versioned map bundle for private streaming."""
        filename = validate_filename(filename)
        digest = validate_digest(version_sha256)
        row = self.get_package_row(game_id, map_id, version_sha256=None if active_only else digest)
        if row is None or row["version_sha256"] != digest:
            raise LookupError(f"No installed map package for {game_id}/{map_id}")
        manifest = row.get("manifest_json") or {}
        files = manifest.get("files") or {}
        # Resolve the filename from the DB-verified manifest keys rather than raw request text.
        matched_name = next((k for k in files if k == filename), None)
        if matched_name is None:
            raise LookupError(f"Asset {filename!r} is not part of {game_id}/{map_id}@{version_sha256[:12]}")
        meta = files[matched_name]
        if not isinstance(meta, dict):
            raise LookupError(f"Asset {filename!r} is not part of {game_id}/{map_id}@{version_sha256[:12]}")

        root = self._unpack(row)
        base_dir = os.path.realpath(str(root / "files"))
        resolved = os.path.realpath(os.path.join(base_dir, matched_name))
        if not resolved.startswith(base_dir + os.sep):
            raise ValueError(f"Invalid asset path: {filename!r}")
        file_path = Path(resolved)
        if not file_path.is_file():
            raise LookupError(f"Unpacked asset missing: {filename!r}")

        content_type = str(meta.get("content_type") or "application/octet-stream")
        content_encoding = meta.get("content_encoding")
        return file_path, content_type, str(content_encoding) if content_encoding else None


_SHARED_LOCK = threading.Lock()
_SHARED_STORES: dict[int, CoachMapAssetStore] = {}


def shared_asset_store(supabase) -> CoachMapAssetStore:
    key = id(supabase)
    with _SHARED_LOCK:
        store = _SHARED_STORES.get(key)
        if store is None:
            store = CoachMapAssetStore(supabase)
            _SHARED_STORES[key] = store
        return store
