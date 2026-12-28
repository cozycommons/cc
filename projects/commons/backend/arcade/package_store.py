"""Private package versions in Commons Storage; only the playback cache is local.

Publishing validates the complete archive, stores its bytes under their digest,
records an immutable version row, then activates it. Any failure before the
last step leaves the previous active version playing. Publishing the same bytes
again creates no new version. Sessions pin the version they launched with, so
activating a new one never changes a game already running.
"""
import gzip
import hashlib
import io
import json
import logging
import os
import re
import shutil
import tarfile
import tempfile
import threading
import time
from collections import OrderedDict
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import BinaryIO

from compression import SIDECARS, open_compressed

from . import github_releases, practice
from .controls import GAME_ID
from .package import Package

BUCKET = "arcade-packages"
MAX_UPLOAD = 250 * 1024 * 1024
SINGLE_OBJECT_LIMIT = 36 * 1024 * 1024
CHUNK_SIZE = 24 * 1024 * 1024
MAX_UPLOAD_PARTS = 12
PARTS_PREFIX = "parts"
CHUNK_FORMAT = "cozy-chunked-v1"
GITHUB_FORMAT = "cozy-github-v1"
AUTO_PRUNE_KEEP = 3
MAX_UNPACKED = 600 * 1024 * 1024
FRAME_RATES = {0, 60, 100, 144, 240}
GAME_KINDS = {"rstris", "flash", "wasm", "web_bundle"}
ASPECT_RATIO = re.compile(r"^[1-9]\d{0,3}/[1-9]\d{0,3}$")
OPTIONAL_GAME_META = ("kind", "description", "aspect", "coop", "group", "controls_hint", "thumb", "web_root", "age_band")
AGE_BANDS = ("toddler", "older")
COMPRESSED_WEB_TYPES = frozenset({
    "application/wasm",
    "text/javascript",
    "text/javascript; charset=utf-8",
    "application/javascript",
    "text/css",
    "text/css; charset=utf-8",
    "application/json",
    "image/svg+xml",
})
THUMB_CONTENT_TYPES = frozenset({"image/png", "image/jpeg", "image/webp", "image/gif"})
DIGEST = re.compile(r"^[0-9a-f]{64}$")
HOSTNAME = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+")
# Unpacked versions kept on local disk at once; older ones are fetched again when needed.
CACHED_VERSIONS = 3
# Aggregate byte ceiling for unpacked versions + precompressed sidecars on disk (0 disables).
DEFAULT_CACHE_MAX_BYTES = 1024 * 1024 * 1024
# Agents upload an archive to a signed Storage URL, then publish it by id. Uploads
# live under the publisher's own prefix and are swept after the URL can no longer be used.
UPLOADS = "uploads"
UPLOAD_ID = re.compile(r"^[0-9a-f]{32}$")
UPLOAD_LIFETIME = 3 * 60 * 60
# The vendored player is most of a launch's bytes (Ruffle's wasm is 14 MB, 5 MB gzipped).
COMPRESSED_PLAYER = (".wasm", ".js")
COMPARE_BLOCK = 1 << 20
logger = logging.getLogger(__name__)


def _same_bytes(first: BinaryIO, second: BinaryIO) -> bool:
    while True:
        block = first.read(COMPARE_BLOCK)
        if block != second.read(len(block) or 1):
            return False
        if not block:
            return True


def _is_copy_of(sidecar: Path, source: Path) -> bool:
    """Reads no further than the first difference, so a small file cannot expand without end."""
    try:
        with source.open("rb") as plain, open_compressed(sidecar) as copy:
            return _same_bytes(plain, copy)
    except Exception:
        return False


def drop_false_sidecars(root: Path) -> None:
    """A browser gets the compressed copy in place of the file, so one that says anything else must go."""
    for folder in ("files", "player"):
        for path in (root / folder).rglob("*"):
            if path.suffix in SIDECARS and path.is_file() and not _is_copy_of(path, path.with_suffix("")):
                logger.warning("Dropped a compressed copy that does not match its file in a game package")
                path.unlink()


def _write_sidecars(source_path: Path) -> None:
    gz_path = source_path.with_name(source_path.name + ".gz")
    if not gz_path.exists():
        with source_path.open("rb") as source, gzip.GzipFile(gz_path, "wb", compresslevel=9, mtime=0) as target:
            shutil.copyfileobj(source, target)
    from compression import LARGE_STATIC_BYTES, compress_brotli, compress_zstd, has_brotli, has_zstd
    zst_path = source_path.with_name(source_path.name + ".zst")
    br_path = source_path.with_name(source_path.name + ".br")
    need_zst = has_zstd() and not zst_path.exists()
    need_br = has_brotli() and not br_path.exists()
    if not need_zst and not need_br:
        return
    raw = source_path.read_bytes()
    if need_zst:
        zst_bytes = compress_zstd(raw, level=15)
        if zst_bytes is not None:
            zst_path.write_bytes(zst_bytes)
    if need_br:
        br_bytes = compress_brotli(raw, quality=9 if len(raw) <= LARGE_STATIC_BYTES else 6)
        if br_bytes is not None:
            br_path.write_bytes(br_bytes)


def precompress(bundle: Package) -> None:
    """Write .gz (and .zst/.br when available) beside runtime files and compressible web-bundle blobs."""
    for path in (bundle.root / "player").iterdir():
        if path.suffix in COMPRESSED_PLAYER and path.is_file():
            _write_sidecars(path)
    seen_blobs: set[str] = set()
    for key, entry in bundle.manifest.get("assets", {}).items():
        if not isinstance(key, str) or not key.startswith("web/") or not isinstance(entry, dict):
            continue
        if entry.get("content_type") not in COMPRESSED_WEB_TYPES:
            continue
        digest = entry.get("file", "")
        if not digest or digest in seen_blobs:
            continue
        seen_blobs.add(digest)
        blob = bundle.root / "files" / digest
        if blob.is_file():
            _write_sidecars(blob)


def _encode_chunk_manifest(digest: str, size: int, parts: list[dict]) -> bytes:
    payload = json.dumps(
        {"format": CHUNK_FORMAT, "digest": digest, "size": size, "parts": parts},
        sort_keys=True, separators=(",", ":"),
    ).encode("utf-8")
    return gzip.compress(payload, compresslevel=6, mtime=0)


def _parse_chunk_manifest(raw: bytes, expected_digest: str) -> dict | None:
    if len(raw) > 64 * 1024:
        return None
    try:
        doc = json.loads(gzip.decompress(raw).decode("utf-8"))
    except (OSError, EOFError, UnicodeDecodeError, json.JSONDecodeError):
        return None
    if not isinstance(doc, dict) or doc.get("format") != CHUNK_FORMAT:
        return None
    if doc.get("digest") != expected_digest:
        return None
    parts = doc.get("parts")
    if not isinstance(parts, list) or not 1 <= len(parts) <= MAX_UPLOAD_PARTS:
        return None
    total = 0
    for part in parts:
        if not isinstance(part, dict):
            return None
        sha = part.get("sha256")
        size = part.get("size")
        if not isinstance(sha, str) or not DIGEST.fullmatch(sha):
            return None
        if not isinstance(size, int) or isinstance(size, bool) or not 0 < size <= SINGLE_OBJECT_LIMIT:
            return None
        total += size
    if total > MAX_UPLOAD or doc.get("size") != total:
        return None
    return doc


def _encode_github_manifest(digest: str, size: int, *, repo: str, asset_id: int, tag: str, asset_name: str) -> bytes:
    payload = json.dumps(
        {
            "format": GITHUB_FORMAT,
            "digest": digest,
            "size": size,
            "repo": repo,
            "asset_id": asset_id,
            "tag": tag,
            "asset_name": asset_name,
        },
        sort_keys=True, separators=(",", ":"),
    ).encode("utf-8")
    return gzip.compress(payload, compresslevel=6, mtime=0)


def _parse_github_manifest(raw: bytes, expected_digest: str) -> dict | None:
    if len(raw) > 16 * 1024:
        return None
    try:
        doc = json.loads(gzip.decompress(raw).decode("utf-8"))
    except (OSError, EOFError, UnicodeDecodeError, json.JSONDecodeError):
        return None
    if not isinstance(doc, dict) or doc.get("format") != GITHUB_FORMAT:
        return None
    if doc.get("digest") != expected_digest:
        return None
    size = doc.get("size")
    repo = doc.get("repo")
    asset_id = doc.get("asset_id")
    tag = doc.get("tag")
    asset_name = doc.get("asset_name")
    if not isinstance(size, int) or isinstance(size, bool) or not 0 < size <= MAX_UPLOAD:
        return None
    if not isinstance(repo, str) or not github_releases.REPO_RE.fullmatch(repo):
        return None
    if not isinstance(asset_id, int) or isinstance(asset_id, bool) or asset_id <= 0:
        return None
    if not isinstance(tag, str) or not github_releases.TAG_RE.fullmatch(tag):
        return None
    if not isinstance(asset_name, str) or not github_releases.ASSET_NAME_RE.fullmatch(asset_name):
        return None
    return doc


def _is_missing_blob_error(exc: Exception) -> bool:
    if isinstance(exc, KeyError):
        return True
    if isinstance(exc, OSError):
        return False
    status = getattr(exc, "status_code", None) or getattr(exc, "statusCode", None)
    if str(status) == "404":
        return True
    text = str(exc).lower()
    return "not found" in text or "not_found" in text or "404" in text


def _list_bucket(bucket, prefix: str = "") -> list[dict]:
    try:
        rows = bucket.list(prefix, {"limit": 1000})
    except TypeError:
        rows = bucket.list(prefix)
    return rows or []


def _entry_size(row: dict) -> int:
    meta = row.get("metadata")
    if isinstance(meta, dict) and isinstance(meta.get("size"), int):
        return meta["size"]
    return 0


def check_games(bundle: Package) -> None:
    games = bundle.games
    if not isinstance(games, dict) or not 1 <= len(games) <= 64:
        raise ValueError("A game package lists between 1 and 64 games")
    for game_id, game in games.items():
        if not isinstance(game_id, str) or not GAME_ID.match(game_id) or not isinstance(game, dict):
            raise ValueError("Invalid game entry")
        title = game.get("title")
        if not isinstance(title, str) or not 1 <= len(title) <= 80:
            raise ValueError("Each game needs a title")
        if game.get("entry") not in bundle.manifest["assets"]:
            raise ValueError("Missing game entry")
        rates = game.get("frame_rates")
        if not isinstance(rates, list) or 0 not in rates or not set(rates) <= FRAME_RATES:
            raise ValueError("Invalid game frame rates")
        callbacks = game.get("callbacks")
        if not isinstance(callbacks, dict) or any(
                not isinstance(name, str) or not re.fullmatch(r"js_[A-Za-z0-9_]{1,120}", name)
                or kind not in {"result", "error", "ignore"} for name, kind in callbacks.items()):
            raise ValueError("Invalid game callbacks")
        if "kind" in game and game["kind"] not in GAME_KINDS:
            raise ValueError("Invalid game kind")
        if "aspect" in game and (not isinstance(game["aspect"], str) or not ASPECT_RATIO.fullmatch(game["aspect"])):
            raise ValueError("Invalid game aspect ratio")
        if "age_band" in game and game["age_band"] not in AGE_BANDS:
            raise ValueError("Invalid game age band")
        if "coop" in game and not isinstance(game["coop"], bool):
            raise ValueError("Invalid game coop flag")
        for text_key in ("description", "group", "controls_hint"):
            if text_key in game and (not isinstance(game[text_key], str) or len(game[text_key]) > 200):
                raise ValueError(f"Invalid game {text_key}")
        if "thumb" in game:
            thumb_key = game["thumb"]
            thumb_asset = bundle.manifest["assets"].get(thumb_key) if isinstance(thumb_key, str) else None
            if not isinstance(thumb_asset, dict) or thumb_asset.get("content_type") not in THUMB_CONTENT_TYPES:
                raise ValueError("Invalid game thumbnail asset")
        if game.get("kind") == "web_bundle" or "web_root" in game:
            if game.get("kind") != "web_bundle":
                raise ValueError("web_root is only valid for web_bundle games")
            expected_root = f"web/{game_id}/"
            web_root = game.get("web_root")
            if not isinstance(web_root, str) or web_root != expected_root:
                raise ValueError("Invalid web_bundle root")
            entry_key = game.get("entry")
            if entry_key != expected_root + "index.html":
                raise ValueError("web_bundle entry must be <web_root>index.html")
            entry_asset = bundle.manifest["assets"].get(entry_key)
            if not isinstance(entry_asset, dict) or not str(entry_asset.get("content_type", "")).startswith("text/html"):
                raise ValueError("web_bundle entry must be an HTML asset")
            for asset_key in bundle.manifest["assets"]:
                if isinstance(asset_key, str) and asset_key.startswith(expected_root):
                    rel = PurePosixPath(asset_key[len(expected_root):])
                    if rel.is_absolute() or ".." in rel.parts or not rel.parts:
                        raise ValueError("Invalid web_bundle asset path")


def check_covers(bundle: Package) -> None:
    covers = bundle.manifest.get("covers", {})
    if not isinstance(covers, dict) or len(covers) > 32:
        raise ValueError("Invalid game covers")
    for game_id, key in covers.items():
        asset = bundle.manifest["assets"].get(key) if isinstance(key, str) else None
        if not GAME_ID.match(game_id) or not isinstance(asset, dict) or asset.get("content_type") not in THUMB_CONTENT_TYPES:
            raise ValueError("Invalid game cover asset")


def _dir_bytes(root: Path) -> int:
    total = 0
    try:
        for dirpath, _dirnames, filenames in os.walk(root):
            for name in filenames:
                try:
                    total += os.lstat(os.path.join(dirpath, name)).st_size
                except OSError:
                    continue
    except OSError:
        return total
    return total


def _parse_cache_max_bytes(override: int | None) -> int:
    if override is not None:
        return max(0, int(override))
    raw = os.environ.get("ARCADE_CACHE_MAX_BYTES", "").strip()
    if not raw:
        return DEFAULT_CACHE_MAX_BYTES
    try:
        return max(0, int(raw))
    except ValueError:
        return DEFAULT_CACHE_MAX_BYTES


def _unpack_stream(stream: BinaryIO, digest: str, destination: Path) -> Package:
    total = 0
    with tarfile.open(fileobj=stream, mode="r|gz") as archive:
        for count, member in enumerate(archive):
            if count > 10000:
                raise ValueError("Too many package files")
            name = PurePosixPath(member.name)
            if name.is_absolute() or ".." in name.parts:
                raise ValueError("Invalid package path")
            if member.isdir():
                continue
            if not member.isfile() or not name.parts or name.parts[0] not in {"manifest.json", "files", "player"}:
                raise ValueError("Unexpected package entry")
            if (name.parts[0] == "manifest.json" and len(name.parts) != 1) or (name.parts[0] != "manifest.json" and len(name.parts) < 2):
                raise ValueError("Invalid package layout")
            total += member.size
            if total > MAX_UNPACKED:
                raise ValueError("Expanded game package exceeds size limit")
            target = destination.joinpath(*name.parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            with archive.extractfile(member) as source, target.open("wb") as output:
                shutil.copyfileobj(source, output)
    if not (destination / "manifest.json").is_file():
        raise ValueError("Missing package manifest")
    bundle = Package(destination, digest)
    manifest = bundle.manifest
    if not isinstance(manifest, dict) or manifest.get("version", 2) not in (2, 3):
        raise ValueError("Invalid package manifest")
    if not isinstance(manifest.get("origins"), dict):
        raise ValueError("Missing compatibility configuration")
    hosts = manifest.get("api_hosts", [])
    if not isinstance(hosts, list) or len(hosts) > 16 or any(
            not isinstance(host, str) or not HOSTNAME.fullmatch(host) for host in hosts):
        raise ValueError("Invalid game API hosts")
    if not isinstance(manifest.get("assets"), dict):
        raise ValueError("Missing game assets")
    check_games(bundle)
    check_covers(bundle)
    if not isinstance(manifest.get("wire_key"), str) or not 4 <= len(manifest["wire_key"].encode()) <= 56:
        raise ValueError("Invalid game compatibility key")
    if not (destination / "player/ruffle.js").is_file():
        raise ValueError("Missing browser player")
    for key, entry in manifest["assets"].items():
        if not isinstance(entry, dict):
            raise ValueError("Invalid asset entry")
        asset_digest = entry.get("file", "")
        if not DIGEST.fullmatch(asset_digest):
            raise ValueError("Invalid asset digest")
        found = bundle.file(key)
        if not found or hashlib.sha256(found[0].read_bytes()).hexdigest() != asset_digest:
            raise ValueError("Game asset is missing or damaged")
    drop_false_sidecars(destination)
    _ = bundle.shell
    return bundle


def unpack_archive(archive_path: Path, digest: str, destination: Path) -> Package:
    if archive_path.stat().st_size > MAX_UPLOAD:
        raise ValueError("Game package exceeds size limit")
    with archive_path.open("rb") as stream:
        return _unpack_stream(stream, digest, destination)


def unpack(content: bytes, destination: Path) -> Package:
    if len(content) > MAX_UPLOAD:
        raise ValueError("Game package exceeds size limit")
    return _unpack_stream(io.BytesIO(content), hashlib.sha256(content).hexdigest(), destination)


def summary(bundle: Package) -> list[dict]:
    """Catalog entries: what a page needs to list and launch each game."""
    entries = []
    for game_id, game in bundle.games.items():
        row = {"id": game_id, "title": game["title"], "frame_rates": game["frame_rates"]}
        for key in OPTIONAL_GAME_META:
            if key in game:
                row[key] = game[key]
        entries.append(row)
    return entries


_shared: dict[int, "PackageStore"] = {}


def shared_store(client) -> "PackageStore":
    """The one store per Supabase client, so the API routes and agent tools share a cache."""
    return _shared.setdefault(id(client), PackageStore(client))


class PackageStore:
    def __init__(self, client, *, cache_dir: str | Path | None = None, max_cache_bytes: int | None = None):
        self.client = client
        self.max_cache_bytes = _parse_cache_max_bytes(max_cache_bytes)
        configured = cache_dir if cache_dir is not None else os.environ.get("ARCADE_CACHE_DIR")
        if configured:
            self._persistent_cache = Path(configured).resolve()
            self._persistent_cache.mkdir(parents=True, exist_ok=True)
            self.cache = None
            self._cache_root = self._persistent_cache
            self._sweep_disk_cache()
        else:
            self._persistent_cache = None
            self.cache = tempfile.TemporaryDirectory(prefix="cozy-arcade-")
            self._cache_root = Path(self.cache.name)
        self.lock = threading.RLock()
        self._digest_lock = threading.Lock()
        self._active_epoch = 0
        self._refreshing_active = False
        self.active = None
        self.checked_at = 0.0
        self.loaded: OrderedDict[str, Package] = OrderedDict()
        # Evicted directories wait one more eviction before deletion, so a request
        # still streaming from one finishes instead of failing mid-game.
        self.retired: list[Path] = []
        self.loading: dict[str, tuple[threading.Lock, int]] = {}

    def _sweep_disk_cache(self) -> None:
        """Bound persistent disk cache by CACHED_VERSIONS count and max_cache_bytes."""
        if not self._persistent_cache:
            return
        dirs = []
        for entry in self._persistent_cache.iterdir():
            if not entry.is_dir():
                continue
            if entry.name.startswith("tmp-"):
                # Another process may still be unpacking into a recent one.
                try:
                    abandoned = entry.stat().st_mtime < time.time() - 3600
                except OSError:
                    continue
                if abandoned:
                    shutil.rmtree(entry, ignore_errors=True)
            elif entry.name.startswith("v-") and DIGEST.fullmatch(entry.name[2:]):
                try:
                    mtime = entry.stat().st_mtime
                except OSError:
                    mtime = 0.0
                dirs.append((mtime, entry))
        dirs.sort(key=lambda item: item[0], reverse=True)
        kept = dirs[:CACHED_VERSIONS]
        for _, stale in dirs[CACHED_VERSIONS:]:
            shutil.rmtree(stale, ignore_errors=True)
        if self.max_cache_bytes > 0 and len(kept) > 1:
            used = 0
            for idx, (_, entry) in enumerate(kept):
                size = _dir_bytes(entry)
                if idx == 0 or used + size <= self.max_cache_bytes:
                    used += size
                else:
                    shutil.rmtree(entry, ignore_errors=True)

    def _cache_version_dir(self, digest: str) -> Path:
        if self._persistent_cache is None:
            raise ValueError("Persistent package cache is disabled")
        base = os.path.realpath(self._persistent_cache)
        candidate = os.path.normpath(os.path.join(base, f"v-{digest}"))
        if not candidate.startswith(base + os.sep):
            raise ValueError("Invalid package digest")
        return Path(candidate)

    def _load_from_disk_cache(self, digest: str) -> Package | None:
        if not self._persistent_cache or not isinstance(digest, str) or not DIGEST.fullmatch(digest):
            return None
        digest = bytes.fromhex(digest).hex()
        target = self._cache_version_dir(digest)
        if not (target / "manifest.json").is_file() or not (target / "player/ruffle.js").is_file():
            return None
        try:
            bundle = Package(target, digest)
            _ = bundle.shell
            return bundle
        except Exception:
            shutil.rmtree(target, ignore_errors=True)
            return None

    def installed(self) -> bool:
        return self.active_digest() is not None

    def _refresh_active_digest(self) -> str | None:
        with self._digest_lock:
            now = time.monotonic()
            with self.lock:
                if now - self.checked_at <= 5:
                    return self.active
                previous = self.active
                epoch = self._active_epoch
            try:
                rows = self.client.table("arcade_package").select("digest").eq("singleton", True).limit(1).execute().data
            except Exception:
                if previous is not None:
                    logger.warning("Arcade active package refresh failed; serving last known digest", exc_info=True)
                    with self.lock:
                        if self._active_epoch == epoch:
                            self.checked_at = time.monotonic()
                        return self.active
                raise
            digest = rows[0]["digest"] if rows else None
            with self.lock:
                if self._active_epoch == epoch:
                    self.active = digest
                    self.checked_at = time.monotonic()
                current = self.active
            return current

    def live_digest(self) -> str | None:
        """Read the authoritative pointer. Destructive operations must fail on a database error."""
        rows = self.client.table("arcade_package").select("digest").eq("singleton", True).limit(1).execute().data
        if rows == []:
            return None
        return rows[0]["digest"]

    def confirm_active(self, digest: str) -> bool:
        return self.live_digest() == digest

    def _refresh_active_in_background(self) -> None:
        try:
            digest = self._refresh_active_digest()
            if digest:
                with self.lock:
                    already_loaded = digest in self.loaded
                if not already_loaded:
                    self.version(digest)
        except Exception:
            logger.warning("Background arcade active package refresh failed", exc_info=True)
        finally:
            with self.lock:
                self._refreshing_active = False

    def active_digest(self) -> str | None:
        now = time.monotonic()
        with self.lock:
            if now - self.checked_at <= 5:
                return self.active
            if self.active is not None:
                if not self._refreshing_active:
                    self._refreshing_active = True
                    threading.Thread(
                        target=self._refresh_active_in_background,
                        name="arcade-active-refresh",
                        daemon=True,
                    ).start()
                return self.active
        return self._refresh_active_digest()

    def current(self) -> Package | None:
        digest = self.active_digest()
        return self.version(digest) if digest else None

    def version(self, digest: str) -> Package | None:
        """A published version by digest, whether or not it is still active."""
        if not isinstance(digest, str) or not DIGEST.fullmatch(digest):
            return None
        digest = bytes.fromhex(digest).hex()
        with self.lock:
            if digest in self.loaded:
                self.loaded.move_to_end(digest)
                return self.loaded[digest]
            # Count users before waiting so a failed load cannot split the lane
            # for this digest while an existing caller is still queued.
            if digest in self.loading:
                loading, users = self.loading[digest]
            else:
                loading, users = threading.Lock(), 0
            self.loading[digest] = loading, users + 1
        try:
            with loading:
                with self.lock:
                    if digest in self.loaded:
                        self.loaded.move_to_end(digest)
                        return self.loaded[digest]
                known = digest == self.active or self.client.table("arcade_package_versions").select("digest") \
                    .eq("digest", digest).limit(1).execute().data
                if not known:
                    return None
                bundle = self._load_from_disk_cache(digest)
                if bundle is None:
                    fd, tmp_archive = tempfile.mkstemp(prefix="tmp-dl-", suffix=".tar.gz", dir=str(self._cache_root))
                    os.close(fd)
                    archive_path = Path(tmp_archive)
                    try:
                        if not self._download_archive_to_file(digest, archive_path):
                            return None
                        bundle = self.prepare_file(archive_path, digest)
                    finally:
                        try:
                            archive_path.unlink(missing_ok=True)
                        except OSError:
                            pass
                with self.lock:
                    if digest in self.loaded:
                        # Publishing may have cached this version during the download.
                        if bundle.root != self.loaded[digest].root:
                            shutil.rmtree(bundle.root, ignore_errors=True)
                        return self.loaded[digest]
                    return self.keep(bundle)
        finally:
            with self.lock:
                _, users = self.loading[digest]
                if users == 1:
                    del self.loading[digest]
                else:
                    self.loading[digest] = loading, users - 1

    def _retire_dir(self, root: Path) -> None:
        self.retired.append(root)
        while len(self.retired) > CACHED_VERSIONS:
            shutil.rmtree(self.retired.pop(0), ignore_errors=True)

    def _evict_oldest_loaded(self, keep_digest: str) -> bool:
        for candidate in list(self.loaded.keys()):
            if candidate == keep_digest or candidate == self.active:
                continue
            old = self.loaded.pop(candidate)
            self._retire_dir(old.root)
            return True
        return False

    def keep(self, bundle: Package) -> Package:
        self.loaded[bundle.digest] = bundle
        self.loaded.move_to_end(bundle.digest)
        while len(self.loaded) > CACHED_VERSIONS:
            if not self._evict_oldest_loaded(bundle.digest):
                _, old = self.loaded.popitem(last=False)
                self._retire_dir(old.root)
        if self.max_cache_bytes > 0 and len(self.loaded) > 1:
            sizes = {d: _dir_bytes(pkg.root) for d, pkg in self.loaded.items()}
            total = sum(sizes.values())
            while total > self.max_cache_bytes and len(self.loaded) > 1:
                evicted_digest = next(
                    (d for d in self.loaded.keys() if d != bundle.digest and d != self.active),
                    None,
                )
                if evicted_digest is None:
                    break
                old = self.loaded.pop(evicted_digest)
                total -= sizes.pop(evicted_digest, 0)
                self._retire_dir(old.root)
            # Reclaim retired directories immediately once total disk usage exceeds the cap,
            # keeping the most recently retired dir for any in-flight stream when possible.
            while len(self.retired) > 1 and total + sum(_dir_bytes(p) for p in self.retired) > self.max_cache_bytes:
                shutil.rmtree(self.retired.pop(0), ignore_errors=True)
        return bundle

    def _finalize_prepared(self, bundle: Package, directory: Path) -> Package:
        precompress(bundle)
        if self._persistent_cache:
            target = self._cache_version_dir(bundle.digest)
            if target.exists():
                shutil.rmtree(directory, ignore_errors=True)
                return Package(target, bundle.digest)
            directory.rename(target)
            return Package(target, bundle.digest)
        return bundle

    def prepare_file(self, archive_path: Path, digest: str) -> Package:
        prefix = "tmp-" if self._persistent_cache else ""
        directory = Path(tempfile.mkdtemp(prefix=prefix, dir=str(self._cache_root)))
        try:
            bundle = unpack_archive(archive_path, digest, directory)
            return self._finalize_prepared(bundle, directory)
        except (ValueError, OSError, tarfile.TarError, KeyError, TypeError):
            shutil.rmtree(directory, ignore_errors=True)
            raise

    def prepare(self, content: bytes) -> Package:
        prefix = "tmp-" if self._persistent_cache else ""
        directory = Path(tempfile.mkdtemp(prefix=prefix, dir=str(self._cache_root)))
        try:
            bundle = unpack(content, directory)
            return self._finalize_prepared(bundle, directory)
        except (ValueError, OSError, tarfile.TarError, KeyError, TypeError):
            shutil.rmtree(directory, ignore_errors=True)
            raise

    def warm(self) -> None:
        """Load the active version before the first player asks for it (run once at startup)."""
        try:
            self.current()
        except Exception:  # Startup must not fail on Storage; the first launch retries.
            logger.exception("Arcade package warm-up failed")

    def _store_archive(self, digest: str, content: bytes) -> dict:
        bucket = self.client.storage.from_(BUCKET)
        opts = {"content-type": "application/gzip", "upsert": "true"}
        if len(content) <= SINGLE_OBJECT_LIMIT:
            bucket.upload(digest + ".tar.gz", content, file_options=opts)
            return {"chunked": False, "parts": 1}
        parts: list[dict] = []
        for offset in range(0, len(content), CHUNK_SIZE):
            chunk = content[offset:offset + CHUNK_SIZE]
            part_sha = hashlib.sha256(chunk).hexdigest()
            bucket.upload(f"{PARTS_PREFIX}/{part_sha}.tar.gz", chunk, file_options=opts)
            parts.append({"sha256": part_sha, "size": len(chunk)})
        manifest_bytes = _encode_chunk_manifest(digest, len(content), parts)
        bucket.upload(digest + ".tar.gz", manifest_bytes, file_options=opts)
        return {"chunked": True, "parts": len(parts)}

    def _download_archive_to_file(self, digest: str, destination: Path) -> bool:
        bucket = self.client.storage.from_(BUCKET)
        try:
            raw = bucket.download(digest + ".tar.gz")
        except Exception as exc:
            if _is_missing_blob_error(exc):
                return False
            raise
        if hashlib.sha256(raw).hexdigest() == digest:
            destination.write_bytes(raw)
            return True
        gh_meta = _parse_github_manifest(raw, digest)
        if gh_meta is not None:
            try:
                content = github_releases.download_release_asset(
                    gh_meta["repo"], gh_meta["asset_id"],
                    expected_size=gh_meta["size"], max_bytes=MAX_UPLOAD,
                )
            except github_releases.MissingAssetError:
                return False
            if hashlib.sha256(content).hexdigest() != digest:
                raise ValueError("GitHub release package digest mismatch")
            destination.write_bytes(content)
            return True
        meta = _parse_chunk_manifest(raw, digest)
        if meta is None:
            raise ValueError("Stored game package is damaged")
        hasher = hashlib.sha256()
        total = 0
        with destination.open("wb") as out:
            for part in meta["parts"]:
                try:
                    chunk = bucket.download(f"{PARTS_PREFIX}/{part['sha256']}.tar.gz")
                except Exception as exc:
                    if _is_missing_blob_error(exc):
                        return False
                    raise
                if len(chunk) != part["size"] or hashlib.sha256(chunk).hexdigest() != part["sha256"]:
                    raise ValueError("Stored game package part is damaged")
                total += len(chunk)
                if total > MAX_UPLOAD:
                    raise ValueError("Stored game package exceeds size limit")
                hasher.update(chunk)
                out.write(chunk)
        if hasher.hexdigest() != digest:
            raise ValueError("Stored game package is damaged")
        return True

    def _download_archive(self, digest: str) -> bytes | None:
        fd, tmp_archive = tempfile.mkstemp(prefix="tmp-dl-", suffix=".tar.gz", dir=str(self._cache_root))
        os.close(fd)
        archive_path = Path(tmp_archive)
        try:
            if not self._download_archive_to_file(digest, archive_path):
                return None
            return archive_path.read_bytes()
        finally:
            try:
                archive_path.unlink(missing_ok=True)
            except OSError:
                pass

    def _blob_exists(self, digest: str) -> bool:
        try:
            names = {row.get("name") for row in _list_bucket(self.client.storage.from_(BUCKET), "")}
        except Exception:
            return False
        return f"{digest}.tar.gz" in names

    def publish(self, content: bytes, user_id: str) -> dict:
        """Validate, store, record and activate one package archive.

        The caller is the authenticated publisher; nothing in the archive decides
        who published it or who may play it.
        """
        with self.lock:
            digest = hashlib.sha256(content).hexdigest()
            bundle = self.loaded.get(digest) or self.prepare(content)
            existing = self.client.table("arcade_package_versions").select("digest") \
                .eq("digest", digest).limit(1).execute().data
            store_info = {"chunked": len(content) > SINGLE_OBJECT_LIMIT, "parts": 1}
            if not existing or not self._blob_exists(digest):
                store_info = self._store_archive(digest, content)
            if not existing:
                now = datetime.now(timezone.utc).isoformat()
                self.client.table("arcade_package_versions").upsert({
                    "digest": digest, "games": summary(bundle), "size": len(content),
                    "manifest_version": int(bundle.manifest.get("version", 2)),
                    "published_by": user_id, "published_at": now,
                }, on_conflict="digest", ignore_duplicates=True).execute()
            # Activation is the only step that changes what new launches get.
            previous = self.live_digest()
            self.client.table("arcade_package").upsert({
                "singleton": True, "digest": digest, "installed_by": user_id,
                "installed_at": datetime.now(timezone.utc).isoformat(),
            }).execute()
            self.keep(bundle)
            self._active_epoch += 1
            self.active, self.checked_at = digest, time.monotonic()
            try:
                self.prune(keep_recent=AUTO_PRUNE_KEEP, dry_run=False, rollback=previous)
            except Exception:
                logger.warning("Best-effort arcade storage prune after publish failed", exc_info=True)
            result = {"version": digest, "games": summary(bundle), "created": not existing}
            if store_info.get("chunked"):
                result["chunked"] = True
                result["parts"] = store_info["parts"]
            return result

    def _fetch_github_bundle(self, repo: str, tag: str, *, sha256: str, asset_name: str | None,
                             activate: bool, allow_prerelease: bool):
        if not DIGEST.fullmatch(sha256 or ""):
            raise ValueError("Invalid expected sha256 digest")
        asset = github_releases.resolve_release_asset(repo, tag=tag, asset_name=asset_name, max_bytes=MAX_UPLOAD)
        if activate and asset.prerelease and not allow_prerelease:
            raise ValueError("Activating a GitHub prerelease requires allow_prerelease")
        content = github_releases.download_release_asset(
            asset.repo, asset.asset_id, expected_size=asset.size, max_bytes=MAX_UPLOAD,
        )
        actual = hashlib.sha256(content).hexdigest()
        if actual != sha256:
            raise ValueError(f"GitHub release asset has sha256 {actual}, not {sha256}")
        return asset, content

    def check_github(self, repo: str, tag: str, *, sha256: str, asset_name: str | None = None,
                     activate: bool = True, allow_prerelease: bool = False) -> dict:
        """Fetch and validate a GitHub Release archive without storing or activating it."""
        asset, content = self._fetch_github_bundle(
            repo, tag, sha256=sha256, asset_name=asset_name, activate=activate, allow_prerelease=allow_prerelease,
        )
        info = self.check(content)
        return {
            **info, "digest": info["version"],
            "source": "github",
            "repo": asset.repo,
            "tag": asset.tag,
            "asset_id": asset.asset_id,
            "asset_name": asset.asset_name,
            "size": asset.size,
        }

    def publish_github(self, repo: str, tag: str, user_id: str, *, sha256: str, asset_name: str | None = None,
                       activate: bool = True, allow_prerelease: bool = False) -> dict:
        """Validate a GitHub Release archive, store only a tiny pointer in Storage, and optionally activate it."""
        asset, content = self._fetch_github_bundle(
            repo, tag, sha256=sha256, asset_name=asset_name, activate=activate, allow_prerelease=allow_prerelease,
        )
        with self.lock:
            digest = hashlib.sha256(content).hexdigest()
            bundle = self.loaded.get(digest) or self.prepare(content)
            existing = self.client.table("arcade_package_versions").select("digest") \
                .eq("digest", digest).limit(1).execute().data
            pointer = _encode_github_manifest(
                digest, asset.size, repo=asset.repo, asset_id=asset.asset_id,
                tag=asset.tag, asset_name=asset.asset_name,
            )
            # Staging an existing digest must never replace the backing object of a live build.
            if activate or not self._blob_exists(digest):
                self.client.storage.from_(BUCKET).upload(digest + ".tar.gz", pointer, file_options={
                    "content-type": "application/gzip", "upsert": "true" if activate else "false",
                })
            if not existing:
                now = datetime.now(timezone.utc).isoformat()
                self.client.table("arcade_package_versions").upsert({
                    "digest": digest, "games": summary(bundle), "size": asset.size,
                    "manifest_version": int(bundle.manifest.get("version", 2)),
                    "published_by": user_id, "published_at": now,
                }, on_conflict="digest", ignore_duplicates=True).execute()
            self.keep(bundle)
            if activate:
                previous = self.live_digest()
                self.client.table("arcade_package").upsert({
                    "singleton": True, "digest": digest, "installed_by": user_id,
                    "installed_at": datetime.now(timezone.utc).isoformat(),
                }).execute()
                self._active_epoch += 1
                self.active, self.checked_at = digest, time.monotonic()
                try:
                    self.prune(keep_recent=AUTO_PRUNE_KEEP, dry_run=False, rollback=previous)
                except Exception:
                    logger.warning("Best-effort arcade storage prune after github publish failed", exc_info=True)
            return {
                "version": digest, "digest": digest, "active": activate, "staged": not activate,
                "games": summary(bundle),
                "created": not existing,
                "source": "github",
                "repo": asset.repo,
                "tag": asset.tag,
                "asset_id": asset.asset_id,
                "asset_name": asset.asset_name,
                "size": asset.size,
                "pointer_bytes": len(pointer),
            }

    def _protected_recipe_digests(self) -> set[str]:
        now_s = int(time.time())
        digests: set[str] = set()
        try:
            rows = self.client.table("arcade_recipes").select("package_digest,channel,expires_at") \
                .execute().data or []
        except Exception:
            return digests
        for row in rows:
            digest = row.get("package_digest")
            if not isinstance(digest, str) or not DIGEST.fullmatch(digest):
                continue
            expires_at = row.get("expires_at")
            if row.get("channel") == "stable" or expires_at is None or int(expires_at) > now_s:
                digests.add(digest)
        return digests

    def prune(self, *, keep_recent: int = 2, dry_run: bool = True, sweep_uploads: bool = True,
              rollback: str | None = None) -> dict:
        """Delete stale archive blobs and unreferenced chunks from Storage.

        Always preserves the active version, the standalone Practice version,
        any digest pinned by a live recipe, and up to `keep_recent` newest
        stored versions for rollback. Immutable version rows remain in SQL.
        """
        if not isinstance(keep_recent, int) or isinstance(keep_recent, bool) or not 0 <= keep_recent <= 20:
            raise ValueError("keep_recent must be an integer between 0 and 20")
        bucket = self.client.storage.from_(BUCKET)
        root_rows = _list_bucket(bucket, "")
        stored_digests: dict[str, int] = {}
        for row in root_rows:
            name = row.get("name") or ""
            if name.endswith(".tar.gz") and DIGEST.fullmatch(name[:-7]):
                stored_digests[name[:-7]] = _entry_size(row)

        protected: set[str] = {practice.STANDALONE_VERSION}
        active = self.live_digest()
        if active:
            protected.add(active)
        if rollback:
            protected.add(rollback)
        protected |= self._protected_recipe_digests()
        try:
            from .shares import shared_web_shares
            protected |= shared_web_shares(self.client).active_digests()
        except Exception:
            pass

        recent_rows = self.client.table("arcade_package_versions").select("digest,published_at") \
            .order("published_at", desc=True).limit(100).execute().data or []
        kept_recent = 0
        for row in recent_rows:
            if kept_recent >= keep_recent:
                break
            d = row.get("digest")
            if d in stored_digests:
                protected.add(d)
                kept_recent += 1

        kept_digests = sorted(d for d in stored_digests if d in protected)
        delete_digests = sorted(d for d in stored_digests if d not in protected)

        part_rows = _list_bucket(bucket, PARTS_PREFIX)
        stored_parts: dict[str, int] = {}
        for row in part_rows:
            name = row.get("name") or ""
            if name.endswith(".tar.gz") and DIGEST.fullmatch(name[:-7]):
                stored_parts[name[:-7]] = _entry_size(row)

        referenced_parts: set[str] = set()
        parts_safe = True
        if stored_parts:
            for d in kept_digests:
                size = stored_digests[d]
                if size and size > 64 * 1024:
                    continue
                try:
                    raw = bucket.download(d + ".tar.gz")
                except Exception:
                    parts_safe = False
                    break
                meta = _parse_chunk_manifest(raw, d)
                if meta:
                    for part in meta["parts"]:
                        referenced_parts.add(part["sha256"])

        delete_parts = sorted(sha for sha in stored_parts if sha not in referenced_parts) if parts_safe else []

        delete_uploads: list[str] = []
        upload_bytes = 0
        if sweep_uploads:
            cutoff = time.time() - UPLOAD_LIFETIME
            for user_row in _list_bucket(bucket, UPLOADS):
                user_name = user_row.get("name") or ""
                if not user_name or "/" in user_name:
                    continue
                prefix = f"{UPLOADS}/{user_name}"
                for obj in _list_bucket(bucket, prefix):
                    obj_name = obj.get("name") or ""
                    created = obj.get("created_at")
                    if obj_name and created:
                        try:
                            ts = datetime.fromisoformat(created.replace("Z", "+00:00")).timestamp()
                        except ValueError:
                            continue
                        if ts < cutoff:
                            delete_uploads.append(f"{prefix}/{obj_name}")
                            upload_bytes += _entry_size(obj)

        reclaimed_bytes = (
            sum(stored_digests[d] for d in delete_digests)
            + sum(stored_parts[p] for p in delete_parts)
            + upload_bytes
        )
        keys = (
            [f"{d}.tar.gz" for d in delete_digests]
            + [f"{PARTS_PREFIX}/{p}.tar.gz" for p in delete_parts]
            + delete_uploads
        )
        if not dry_run and keys:
            with self.lock:
                for i in range(0, len(keys), 100):
                    if self.live_digest() != active:
                        raise ValueError("The live package changed during pruning. Retry with a fresh plan.")
                    bucket.remove(keys[i:i + 100])
                if self.active in delete_digests:
                    self._active_epoch += 1
                    self.active, self.checked_at = active, time.monotonic()
                for d in delete_digests:
                    if d in self.loaded:
                        old = self.loaded.pop(d)
                        self.retired.append(old.root)
                        while len(self.retired) > CACHED_VERSIONS:
                            shutil.rmtree(self.retired.pop(0), ignore_errors=True)

        return {
            "dry_run": dry_run,
            "keep_recent": keep_recent,
            "kept_versions": kept_digests,
            "pruned_versions": delete_digests,
            "pruned_parts": delete_parts,
            "pruned_uploads": len(delete_uploads),
            "reclaimed_bytes": reclaimed_bytes,
        }

    def check(self, content: bytes) -> dict:
        """Validate an archive exactly as publishing would, without storing or activating it."""
        digest = hashlib.sha256(content).hexdigest()
        with self.lock:
            bundle = self.loaded.get(digest)
        if bundle is None:
            with tempfile.TemporaryDirectory(prefix="cozy-arcade-check-") as scratch:
                bundle = unpack(content, Path(scratch))
                games = summary(bundle)
        else:
            games = summary(bundle)
        existing = self.client.table("arcade_package_versions").select("digest")             .eq("digest", digest).limit(1).execute().data
        return {"version": digest, "games": games, "created": not existing,
                "active": digest == self.active_digest()}

    def versions(self) -> list[dict]:
        stored = {row["name"] for row in _list_bucket(self.client.storage.from_(BUCKET)) if row.get("name")}
        rows = (self.client.table("arcade_package_versions").select("digest,games,size,published_at")
                .order("published_at", desc=True).execute().data or [])
        active = self.live_digest()
        return [{**row, "active": row["digest"] == active} for row in rows
                if row["digest"] + ".tar.gz" in stored]

    def stored_version(self, digest: str) -> Package | None:
        """Pruning leaves SQL history and may leave running players with a cached copy."""
        if not DIGEST.fullmatch(digest) or not self._blob_exists(digest):
            return None
        return self.version(digest)

    def activate(self, digest: str, user_id: str) -> dict:
        """Make an already published version the one new launches get (rollback)."""
        bundle = self.stored_version(digest)
        if bundle is None:
            raise ValueError("No published version has that digest")
        with self.lock:
            self.client.table("arcade_package").upsert({
                "singleton": True, "digest": digest, "installed_by": user_id,
                "installed_at": datetime.now(timezone.utc).isoformat(),
            }).execute()
            self._active_epoch += 1
            self.active, self.checked_at = digest, time.monotonic()
        return {"version": digest, "games": summary(bundle)}

    def begin_upload(self, user_id: str, upload_id: str, parts: int = 1) -> str | list[str]:
        """Signed URL(s) for one archive PUT (or multi-part chunked PUTs); sweeps stale uploads."""
        if not isinstance(parts, int) or isinstance(parts, bool) or not 1 <= parts <= MAX_UPLOAD_PARTS:
            raise ValueError(f"parts must be between 1 and {MAX_UPLOAD_PARTS}")
        bucket = self.client.storage.from_(BUCKET)
        prefix = f"{UPLOADS}/{user_id}"
        cutoff = time.time() - UPLOAD_LIFETIME
        stale = [f"{prefix}/{row['name']}" for row in _list_bucket(bucket, prefix)
                 if row.get("created_at") and datetime.fromisoformat(row["created_at"].replace("Z", "+00:00"))
                 .timestamp() < cutoff]
        if stale:
            bucket.remove(stale)
        if parts == 1:
            return bucket.create_signed_upload_url(f"{prefix}/{upload_id}.tar.gz")["signed_url"]
        return [bucket.create_signed_upload_url(f"{prefix}/{upload_id}.part{i:03d}.tar.gz")["signed_url"]
                for i in range(parts)]

    def staged(self, user_id: str, upload_id: str, parts: int = 1) -> bytes | None:
        if not UPLOAD_ID.fullmatch(upload_id or ""):
            return None
        if not isinstance(parts, int) or isinstance(parts, bool) or not 1 <= parts <= MAX_UPLOAD_PARTS:
            return None
        bucket = self.client.storage.from_(BUCKET)
        if parts == 1:
            try:
                return bucket.download(f"{UPLOADS}/{user_id}/{upload_id}.tar.gz")
            except Exception:  # Missing, expired or never uploaded: the caller names the fix.
                return None
        assembled = bytearray()
        for i in range(parts):
            try:
                chunk = bucket.download(f"{UPLOADS}/{user_id}/{upload_id}.part{i:03d}.tar.gz")
            except Exception:
                return None
            assembled.extend(chunk)
            if len(assembled) > MAX_UPLOAD:
                return bytes(assembled)
        return bytes(assembled)

    def discard(self, user_id: str, upload_id: str, parts: int = 1) -> None:
        if not UPLOAD_ID.fullmatch(upload_id or ""):
            return
        if parts == 1:
            keys = [f"{UPLOADS}/{user_id}/{upload_id}.tar.gz"]
        elif 1 < parts <= MAX_UPLOAD_PARTS:
            keys = [f"{UPLOADS}/{user_id}/{upload_id}.part{i:03d}.tar.gz" for i in range(parts)]
        else:
            return
        self.client.storage.from_(BUCKET).remove(keys)
