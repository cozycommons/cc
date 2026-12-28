"""Ephemeral VPS asset cache with sliding TTL + LRU size-cap eviction.

Stores strictly temporary, unbacked-up game data (for example, Halo Xbox .map
packs uploaded via rclone over SFTP) under ``ARCADE_EPHEMERAL_DATA_DIR``.

Eviction policy:
1. Sliding TTL: each file has a ``last_accessed_at`` timestamp refreshed when
   served. Files idle longer than ``ttl_seconds`` are removed first.
2. LRU size cap: while total cached bytes exceed ``max_bytes``, the least
   recently accessed files are deleted until usage is within the cap.

Metadata is stored in ``<root>/.cache-index.json`` rather than relying on
filesystem ``atime`` (Linux servers typically mount disks with ``noatime``).
"""
from __future__ import annotations

import json
import os
import re
import tempfile
import threading
import time
from pathlib import Path

from . import controls

DEFAULT_CACHE_ROOT = "/tmp/cozy-arcade-ephemeral"
DEFAULT_MAX_BYTES = 4 * 1024 * 1024 * 1024  # 4 GiB cap on VPS temp disk
DEFAULT_TTL_SECONDS = 30 * 24 * 60 * 60     # 30-day sliding TTL
DEFAULT_SWEEP_INTERVAL_SECONDS = 300        # Lazy sweep at most once per 5 min
TOUCH_FLUSH_INTERVAL_SECONDS = 30           # Batch access-timestamp disk writes

SAFE_FILENAME_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
ALLOWED_EXTENSIONS = (".map",)
ALLOWED_EXACT_NAMES = frozenset({"loading.tga"})
GAME_ALLOWED_EXTENSIONS: dict[str, tuple[str, ...]] = {
    "openbf": (".pak", ".ogg"),
    "mw2": (".ff", ".iwd", ".cfg"),
    "pokemon-gen1": (".gb", ".gbc", ".gba", ".pack"),
    "handheld": (".gb", ".gbc", ".gba", ".nds"),
}
GAME_ALLOWED_EXACT_NAMES: dict[str, frozenset[str]] = {
    "openbf": frozenset({"paks.json", "catalog.json"}),
}
INDEX_FILENAME = ".cache-index.json"


def _parse_int_env(name: str, default: int, *, minimum: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        val = int(raw)
    except ValueError:
        return default
    return max(minimum, val)


def is_allowed_asset_name(name: str, game_id: str | None = None) -> bool:
    if not SAFE_FILENAME_RE.fullmatch(name) or name.startswith(".") or ".." in name:
        return False
    lower = name.lower()
    if game_id is not None:
        normalized = game_id.strip().lower()
        exts = GAME_ALLOWED_EXTENSIONS.get(normalized, ALLOWED_EXTENSIONS)
        exact = GAME_ALLOWED_EXACT_NAMES.get(normalized, ALLOWED_EXACT_NAMES)
        return lower.endswith(exts) or lower in exact
    return lower.endswith(ALLOWED_EXTENSIONS) or lower in ALLOWED_EXACT_NAMES


class EphemeralAssetCache:
    """Thread-safe TTL + LRU manager over ``<root>/<game_id>/maps/<file>``."""

    def __init__(
        self,
        root: Path | str | None = None,
        *,
        max_bytes: int | None = None,
        ttl_seconds: int | None = None,
        sweep_interval_seconds: int | None = None,
    ):
        raw_root = str(root) if root is not None else os.environ.get("ARCADE_EPHEMERAL_DATA_DIR", DEFAULT_CACHE_ROOT)
        self.root = Path(raw_root).resolve()
        self.max_bytes = (
            max(0, int(max_bytes))
            if max_bytes is not None
            else _parse_int_env("ARCADE_EPHEMERAL_MAX_BYTES", DEFAULT_MAX_BYTES, minimum=1024 * 1024)
        )
        self.ttl_seconds = (
            max(1, int(ttl_seconds))
            if ttl_seconds is not None
            else _parse_int_env("ARCADE_EPHEMERAL_TTL_SECONDS", DEFAULT_TTL_SECONDS, minimum=60)
        )
        self.sweep_interval_seconds = (
            max(0, int(sweep_interval_seconds))
            if sweep_interval_seconds is not None
            else _parse_int_env("ARCADE_EPHEMERAL_SWEEP_INTERVAL_SECONDS", DEFAULT_SWEEP_INTERVAL_SECONDS, minimum=0)
        )
        self._lock = threading.Lock()
        self._index: dict[str, dict] | None = None
        self._dirty = False
        self._last_flush = 0.0
        self._last_sweep = 0.0

    def _index_path(self) -> Path:
        return self.root / INDEX_FILENAME

    def _load_index_locked(self) -> dict[str, dict]:
        if self._index is not None:
            return self._index
        path = self._index_path()
        entries: dict[str, dict] = {}
        try:
            if path.is_file() and not path.is_symlink():
                raw = json.loads(path.read_text(encoding="utf-8"))
                if isinstance(raw, dict) and isinstance(raw.get("entries"), dict):
                    for key, item in raw["entries"].items():
                        if isinstance(key, str) and isinstance(item, dict):
                            entries[key] = {
                                "game": str(item.get("game", "")),
                                "name": str(item.get("name", "")),
                                "size": int(item.get("size", 0)),
                                "first_seen_at": float(item.get("first_seen_at", 0.0)),
                                "last_accessed_at": float(item.get("last_accessed_at", 0.0)),
                                "hits": int(item.get("hits", 0)),
                            }
        except (OSError, ValueError, TypeError):
            entries = {}
        self._index = entries
        return entries

    def _flush_index_locked(self, now: float, *, force: bool = False) -> None:
        if not self._dirty and not force:
            return
        if not force and (now - self._last_flush) < TOUCH_FLUSH_INTERVAL_SECONDS:
            return
        if not self.root.is_dir():
            return
        payload = json.dumps(
            {
                "version": 1,
                "updated_at": now,
                "max_bytes": self.max_bytes,
                "ttl_seconds": self.ttl_seconds,
                "entries": self._index or {},
            },
            sort_keys=True,
        )
        try:
            fd, tmp_name = tempfile.mkstemp(prefix=".cache-index-", suffix=".tmp", dir=str(self.root))
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as handle:
                    handle.write(payload)
                os.replace(tmp_name, self._index_path())
            except OSError:
                try:
                    os.unlink(tmp_name)
                except OSError:
                    pass
                return
            self._dirty = False
            self._last_flush = now
        except OSError:
            pass

    def _discover_game_files_locked(self, game_id: str) -> dict[str, tuple[str, str, Path, os.stat_result]]:
        """Walk only ``<root>/<game_id>/maps/`` without following symlinks."""
        found: dict[str, tuple[str, str, Path, os.stat_result]] = {}
        if not self.root.is_dir() or not controls.GAME_ID.fullmatch(game_id):
            return found
        game_dir = self.root / game_id
        if game_dir.is_symlink() or not game_dir.is_dir():
            return found
        maps_dir = game_dir / "maps"
        if maps_dir.is_symlink() or not maps_dir.is_dir():
            return found
        try:
            resolved_maps = maps_dir.resolve()
        except OSError:
            return found
        if not resolved_maps.is_relative_to(self.root):
            return found
        try:
            entries = sorted(resolved_maps.iterdir(), key=lambda p: p.name.lower())
        except OSError:
            return found
        for entry in entries:
            if entry.is_symlink() or not entry.is_file():
                continue
            name = entry.name
            if not is_allowed_asset_name(name, game_id):
                continue
            try:
                st = entry.stat()
            except OSError:
                continue
            key = f"{game_id}/{name}"
            found[key] = (game_id, name, entry, st)
        return found

    def _discover_files_locked(self) -> dict[str, tuple[str, str, Path, os.stat_result]]:
        """Walk ``<root>/<game_id>/maps/`` without following symlinks."""
        found: dict[str, tuple[str, str, Path, os.stat_result]] = {}
        if not self.root.is_dir():
            return found
        try:
            game_dirs = sorted(self.root.iterdir(), key=lambda p: p.name.lower())
        except OSError:
            return found
        for game_dir in game_dirs:
            if game_dir.is_symlink() or not game_dir.is_dir():
                continue
            game_id = game_dir.name
            if not controls.GAME_ID.fullmatch(game_id):
                continue
            found.update(self._discover_game_files_locked(game_id))
        return found

    def _reconcile_game_locked(self, game_id: str, now: float) -> dict[str, tuple[str, str, Path, os.stat_result]]:
        index = self._load_index_locked()
        disk = self._discover_game_files_locked(game_id)
        prefix = f"{game_id}/"
        for key in list(index.keys()):
            if key.startswith(prefix) and key not in disk:
                del index[key]
                self._dirty = True
        for key, (gid, name, _path, st) in disk.items():
            existing = index.get(key)
            if existing is None:
                seeded = min(now, st.st_mtime) if st.st_mtime > 0 else now
                index[key] = {
                    "game": gid,
                    "name": name,
                    "size": st.st_size,
                    "first_seen_at": seeded,
                    "last_accessed_at": seeded,
                    "hits": 0,
                }
                self._dirty = True
            elif existing["size"] != st.st_size:
                existing["size"] = st.st_size
                existing["last_accessed_at"] = max(existing["last_accessed_at"], min(now, st.st_mtime))
                self._dirty = True
        return disk

    def _reconcile_locked(self, now: float) -> dict[str, tuple[str, str, Path, os.stat_result]]:
        index = self._load_index_locked()
        disk = self._discover_files_locked()
        for key in list(index.keys()):
            if key not in disk:
                del index[key]
                self._dirty = True
        for key, (game_id, name, _path, st) in disk.items():
            existing = index.get(key)
            if existing is None:
                # Newly staged file (e.g. via rclone): seed access time from mtime capped at now.
                seeded = min(now, st.st_mtime) if st.st_mtime > 0 else now
                index[key] = {
                    "game": game_id,
                    "name": name,
                    "size": st.st_size,
                    "first_seen_at": seeded,
                    "last_accessed_at": seeded,
                    "hits": 0,
                }
                self._dirty = True
            elif existing["size"] != st.st_size:
                existing["size"] = st.st_size
                existing["last_accessed_at"] = max(existing["last_accessed_at"], min(now, st.st_mtime))
                self._dirty = True
        return disk

    def _delete_entry_locked(
        self,
        key: str,
        disk: dict[str, tuple[str, str, Path, os.stat_result]],
        *,
        dry_run: bool,
    ) -> dict | None:
        item = disk.get(key)
        index = self._load_index_locked()
        meta = index.get(key)
        if item is None or meta is None:
            return None
        game_id, name, path, st = item
        record = {
            "game": game_id,
            "name": name,
            "size": st.st_size,
            "last_accessed_at": meta["last_accessed_at"],
            "hits": meta["hits"],
        }
        if not dry_run:
            try:
                path.unlink(missing_ok=True)
            except OSError:
                return None
            index.pop(key, None)
            disk.pop(key, None)
            self._dirty = True
        return record

    def sweep(
        self,
        *,
        force: bool = True,
        dry_run: bool = False,
        evict_game: str | None = None,
        now: float | None = None,
    ) -> dict:
        """Reconcile disk with index, then apply optional game eviction, TTL, and LRU cap."""
        ts = time.time() if now is None else float(now)
        with self._lock:
            if not force and (ts - self._last_sweep) < self.sweep_interval_seconds:
                return self._build_status_locked(ts, self._discover_files_locked(), [], [], [], dry_run=dry_run)
            disk = self._reconcile_locked(ts)
            index = self._load_index_locked()
            evicted_game: list[dict] = []
            evicted_ttl: list[dict] = []
            evicted_lru: list[dict] = []
            marked: set[str] = set()

            if evict_game is not None:
                if not controls.GAME_ID.fullmatch(evict_game):
                    raise ValueError("Invalid game id")
                for key in sorted(list(disk.keys())):
                    if disk[key][0] == evict_game:
                        rec = self._delete_entry_locked(key, disk, dry_run=dry_run)
                        if rec is not None:
                            evicted_game.append(rec)
                            marked.add(key)

            # Pass 1: Sliding TTL eviction.
            cutoff = ts - self.ttl_seconds
            for key in sorted(list(disk.keys())):
                if key in marked:
                    continue
                meta = index.get(key)
                if meta is not None and meta["last_accessed_at"] < cutoff:
                    rec = self._delete_entry_locked(key, disk, dry_run=dry_run)
                    if rec is not None:
                        evicted_ttl.append(rec)
                        marked.add(key)

            # Pass 2: LRU size-cap eviction.
            remaining_keys = [k for k in disk.keys() if k not in marked]
            total_bytes = sum(disk[k][3].st_size for k in remaining_keys)
            if total_bytes > self.max_bytes:
                lru_order = sorted(
                    remaining_keys,
                    key=lambda k: (
                        index[k]["last_accessed_at"],
                        index[k]["first_seen_at"],
                        -disk[k][3].st_size,
                        k,
                    ),
                )
                for key in lru_order:
                    if total_bytes <= self.max_bytes:
                        break
                    size = disk[key][3].st_size
                    rec = self._delete_entry_locked(key, disk, dry_run=dry_run)
                    if rec is not None:
                        evicted_lru.append(rec)
                        marked.add(key)
                        total_bytes -= size

            if not dry_run:
                self._last_sweep = ts
                self._flush_index_locked(ts, force=True)

            return self._build_status_locked(
                ts,
                {k: v for k, v in disk.items() if k not in marked},
                evicted_game,
                evicted_ttl,
                evicted_lru,
                dry_run=dry_run,
            )

    def _build_status_locked(
        self,
        now: float,
        active_disk: dict[str, tuple[str, str, Path, os.stat_result]],
        evicted_game: list[dict],
        evicted_ttl: list[dict],
        evicted_lru: list[dict],
        *,
        dry_run: bool,
    ) -> dict:
        index = self._load_index_locked()
        games: dict[str, dict] = {}
        total_bytes = 0
        lru_candidates: list[dict] = []
        for key, (game_id, name, _path, st) in active_disk.items():
            meta = index.get(key) or {"last_accessed_at": st.st_mtime, "first_seen_at": st.st_mtime, "hits": 0}
            size = st.st_size
            total_bytes += size
            age = max(0.0, now - meta["last_accessed_at"])
            ttl_remaining = max(0, int(self.ttl_seconds - age))
            g = games.setdefault(
                game_id,
                {"game": game_id, "file_count": 0, "bytes": 0, "hits": 0, "oldest_access_at": meta["last_accessed_at"], "newest_access_at": meta["last_accessed_at"]},
            )
            g["file_count"] += 1
            g["bytes"] += size
            g["hits"] += int(meta.get("hits", 0))
            g["oldest_access_at"] = min(g["oldest_access_at"], meta["last_accessed_at"])
            g["newest_access_at"] = max(g["newest_access_at"], meta["last_accessed_at"])
            lru_candidates.append(
                {
                    "game": game_id,
                    "name": name,
                    "size": size,
                    "hits": int(meta.get("hits", 0)),
                    "last_accessed_at": round(meta["last_accessed_at"], 1),
                    "ttl_remaining_seconds": ttl_remaining,
                }
            )
        lru_candidates.sort(key=lambda item: (item["last_accessed_at"], item["name"]))
        return {
            "dry_run": dry_run,
            "root": str(self.root),
            "exists": self.root.is_dir(),
            "total_bytes": total_bytes,
            "max_bytes": self.max_bytes,
            "utilization_pct": round((total_bytes / self.max_bytes) * 100.0, 2) if self.max_bytes > 0 else 0.0,
            "ttl_seconds": self.ttl_seconds,
            "file_count": len(active_disk),
            "games": list(games.values()),
            "next_lru_evictions": lru_candidates[:5],
            "evicted": {
                "game": evicted_game,
                "ttl": evicted_ttl,
                "lru": evicted_lru,
            },
        }

    def status(self, *, now: float | None = None) -> dict:
        ts = time.time() if now is None else float(now)
        with self._lock:
            disk = self._reconcile_locked(ts)
            self._flush_index_locked(ts, force=False)
            return self._build_status_locked(ts, disk, [], [], [], dry_run=True)

    def game_maps(self, game_id: str, *, now: float | None = None) -> dict[str, Path]:
        """Return safe map paths for ``game_id``, running a lazy TTL+LRU sweep if due."""
        if not controls.GAME_ID.fullmatch(game_id):
            return {}
        ts = time.time() if now is None else float(now)
        with self._lock:
            if (ts - self._last_sweep) >= self.sweep_interval_seconds:
                # Release-free internal sweep path.
                disk = self._reconcile_locked(ts)
                index = self._load_index_locked()
                cutoff = ts - self.ttl_seconds
                for key in list(disk.keys()):
                    meta = index.get(key)
                    if meta is not None and meta["last_accessed_at"] < cutoff:
                        self._delete_entry_locked(key, disk, dry_run=False)
                total_bytes = sum(v[3].st_size for v in disk.values())
                if total_bytes > self.max_bytes:
                    lru_order = sorted(
                        disk.keys(),
                        key=lambda k: (index[k]["last_accessed_at"], index[k]["first_seen_at"], -disk[k][3].st_size, k),
                    )
                    for key in lru_order:
                        if total_bytes <= self.max_bytes:
                            break
                        size = disk[key][3].st_size
                        if self._delete_entry_locked(key, disk, dry_run=False) is not None:
                            total_bytes -= size
                self._last_sweep = ts
                self._flush_index_locked(ts, force=self._dirty)
            else:
                disk = self._reconcile_game_locked(game_id, ts)
                self._flush_index_locked(ts, force=False)
            return {
                name: path
                for _key, (gid, name, path, _st) in sorted(disk.items(), key=lambda kv: kv[1][1].lower())
                if gid == game_id
            }

    def touch(self, game_id: str, filename: str, *, now: float | None = None) -> None:
        """Record a read hit to refresh sliding TTL and LRU recency."""
        if not controls.GAME_ID.fullmatch(game_id) or not is_allowed_asset_name(filename, game_id):
            return
        ts = time.time() if now is None else float(now)
        key = f"{game_id}/{filename}"
        with self._lock:
            index = self._load_index_locked()
            entry = index.get(key)
            if entry is not None:
                entry["last_accessed_at"] = ts
                entry["hits"] = int(entry.get("hits", 0)) + 1
                self._dirty = True
                self._flush_index_locked(ts, force=False)


_CACHE_LOCK = threading.Lock()
_SHARED_CACHE: EphemeralAssetCache | None = None


def shared_ephemeral_cache() -> EphemeralAssetCache:
    """Return the process-wide cache instance, recreating if env root/limits changed."""
    global _SHARED_CACHE
    raw_root = os.environ.get("ARCADE_EPHEMERAL_DATA_DIR", DEFAULT_CACHE_ROOT)
    root = Path(raw_root).resolve()
    max_bytes = _parse_int_env("ARCADE_EPHEMERAL_MAX_BYTES", DEFAULT_MAX_BYTES, minimum=1024 * 1024)
    ttl_seconds = _parse_int_env("ARCADE_EPHEMERAL_TTL_SECONDS", DEFAULT_TTL_SECONDS, minimum=60)
    with _CACHE_LOCK:
        if (
            _SHARED_CACHE is None
            or _SHARED_CACHE.root != root
            or _SHARED_CACHE.max_bytes != max_bytes
            or _SHARED_CACHE.ttl_seconds != ttl_seconds
        ):
            _SHARED_CACHE = EphemeralAssetCache(root, max_bytes=max_bytes, ttl_seconds=ttl_seconds)
        return _SHARED_CACHE
