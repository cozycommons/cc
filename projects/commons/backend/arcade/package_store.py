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
import logging
import re
import shutil
import tarfile
import tempfile
import threading
import time
from collections import OrderedDict
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath

from .controls import GAME_ID
from .package import Package

BUCKET = "arcade-packages"
MAX_UPLOAD = 100 * 1024 * 1024
MAX_UNPACKED = 260 * 1024 * 1024
FRAME_RATES = {0, 60, 100, 144, 240}
GAME_KINDS = {"rstris", "flash", "wasm"}
ASPECT_RATIO = re.compile(r"^[1-9]\d{0,3}/[1-9]\d{0,3}$")
OPTIONAL_GAME_META = ("kind", "description", "aspect", "coop", "group", "controls_hint")
DIGEST = re.compile(r"^[0-9a-f]{64}$")
HOSTNAME = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+")
# Unpacked versions kept on local disk at once; older ones are fetched again when needed.
CACHED_VERSIONS = 3
# Agents upload an archive to a signed Storage URL, then publish it by id. Uploads
# live under the publisher's own prefix and are swept after the URL can no longer be used.
UPLOADS = "uploads"
UPLOAD_ID = re.compile(r"^[0-9a-f]{32}$")
UPLOAD_LIFETIME = 3 * 60 * 60
# The vendored player is most of a launch's bytes (Ruffle's wasm is 14 MB, 5 MB gzipped).
COMPRESSED_PLAYER = (".wasm", ".js")
logger = logging.getLogger(__name__)


def precompress(bundle: Package) -> None:
    """Write a .gz beside each runtime file so routes can send it compressed."""
    for path in (bundle.root / "player").iterdir():
        if path.suffix in COMPRESSED_PLAYER and path.is_file():
            with path.open("rb") as source, gzip.GzipFile(path.with_name(path.name + ".gz"), "wb",
                                                         compresslevel=6, mtime=0) as target:
                shutil.copyfileobj(source, target)


def check_games(bundle: Package) -> None:
    games = bundle.games
    if not isinstance(games, dict) or not 1 <= len(games) <= 32:
        raise ValueError("A game package lists between 1 and 32 games")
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
        if "coop" in game and not isinstance(game["coop"], bool):
            raise ValueError("Invalid game coop flag")
        for text_key in ("description", "group", "controls_hint"):
            if text_key in game and (not isinstance(game[text_key], str) or len(game[text_key]) > 200):
                raise ValueError(f"Invalid game {text_key}")


def unpack(content: bytes, destination: Path) -> Package:
    if len(content) > MAX_UPLOAD:
        raise ValueError("Game package exceeds size limit")
    total = 0
    with tarfile.open(fileobj=io.BytesIO(content), mode="r|gz") as archive:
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
    bundle = Package(destination, hashlib.sha256(content).hexdigest())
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
    if not isinstance(manifest.get("wire_key"), str) or not 4 <= len(manifest["wire_key"].encode()) <= 56:
        raise ValueError("Invalid game compatibility key")
    if not (destination / "player/ruffle.js").is_file():
        raise ValueError("Missing browser player")
    for key, entry in manifest["assets"].items():
        if not isinstance(entry, dict):
            raise ValueError("Invalid asset entry")
        digest = entry.get("file", "")
        if not DIGEST.fullmatch(digest):
            raise ValueError("Invalid asset digest")
        found = bundle.file(key)
        if not found or hashlib.sha256(found[0].read_bytes()).hexdigest() != digest:
            raise ValueError("Game asset is missing or damaged")
    _ = bundle.shell
    return bundle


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
    def __init__(self, client):
        self.client = client
        self.cache = tempfile.TemporaryDirectory(prefix="cozy-arcade-")
        self.lock = threading.RLock()
        self.active = None
        self.checked_at = 0.0
        self.loaded: OrderedDict[str, Package] = OrderedDict()
        # Evicted directories wait one more eviction before deletion, so a request
        # still streaming from one finishes instead of failing mid-game.
        self.retired: list[Path] = []
        self.loading: dict[str, tuple[threading.Lock, int]] = {}

    def installed(self) -> bool:
        return self.active_digest() is not None

    def active_digest(self) -> str | None:
        with self.lock:
            if time.monotonic() - self.checked_at > 5:
                rows = self.client.table("arcade_package").select("digest").eq("singleton", True).limit(1).execute().data
                self.active = rows[0]["digest"] if rows else None
                self.checked_at = time.monotonic()
            return self.active

    def current(self) -> Package | None:
        digest = self.active_digest()
        return self.version(digest) if digest else None

    def version(self, digest: str) -> Package | None:
        """A published version by digest, whether or not it is still active."""
        if not DIGEST.fullmatch(digest or ""):
            return None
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
                content = self.client.storage.from_(BUCKET).download(digest + ".tar.gz")
                if hashlib.sha256(content).hexdigest() != digest:
                    raise ValueError("Stored game package is damaged")
                bundle = self.prepare(content)
                with self.lock:
                    if digest in self.loaded:
                        # Publishing may have cached this version during the download.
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

    def keep(self, bundle: Package) -> Package:
        self.loaded[bundle.digest] = bundle
        self.loaded.move_to_end(bundle.digest)
        while len(self.loaded) > CACHED_VERSIONS:
            _, old = self.loaded.popitem(last=False)
            self.retired.append(old.root)
            while len(self.retired) > CACHED_VERSIONS:
                shutil.rmtree(self.retired.pop(0), ignore_errors=True)
        return bundle

    def prepare(self, content: bytes) -> Package:
        directory = Path(tempfile.mkdtemp(dir=self.cache.name))
        try:
            bundle = unpack(content, directory)
            precompress(bundle)
            return bundle
        except (ValueError, OSError, tarfile.TarError, KeyError, TypeError):
            shutil.rmtree(directory)
            raise

    def warm(self) -> None:
        """Load the active version before the first player asks for it (run once at startup)."""
        try:
            self.current()
        except Exception:  # Startup must not fail on Storage; the first launch retries.
            logger.exception("Arcade package warm-up failed")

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
            if not existing:
                self.client.storage.from_(BUCKET).upload(digest + ".tar.gz", content, file_options={
                    "content-type": "application/gzip", "upsert": "true",
                })
                now = datetime.now(timezone.utc).isoformat()
                self.client.table("arcade_package_versions").upsert({
                    "digest": digest, "games": summary(bundle), "size": len(content),
                    "manifest_version": int(bundle.manifest.get("version", 2)),
                    "published_by": user_id, "published_at": now,
                }, on_conflict="digest", ignore_duplicates=True).execute()
            # Activation is the only step that changes what new launches get.
            self.client.table("arcade_package").upsert({
                "singleton": True, "digest": digest, "installed_by": user_id,
                "installed_at": datetime.now(timezone.utc).isoformat(),
            }).execute()
            self.keep(bundle)
            self.active, self.checked_at = digest, time.monotonic()
            return {"version": digest, "games": summary(bundle), "created": not existing}

    def check(self, content: bytes) -> dict:
        """Validate an archive exactly as publishing would, without storing or activating it."""
        digest = hashlib.sha256(content).hexdigest()
        with self.lock:
            bundle = self.loaded.get(digest)
        if bundle is None:
            bundle = self.prepare(content)
            shutil.rmtree(bundle.root, ignore_errors=True)
        existing = self.client.table("arcade_package_versions").select("digest")             .eq("digest", digest).limit(1).execute().data
        return {"version": digest, "games": summary(bundle), "created": not existing,
                "active": digest == self.active_digest()}

    def versions(self) -> list[dict]:
        rows = self.client.table("arcade_package_versions").select("digest,games,size,published_at")             .order("published_at", desc=True).limit(20).execute().data or []
        active = self.active_digest()
        return [{**row, "active": row["digest"] == active} for row in rows]

    def activate(self, digest: str, user_id: str) -> dict:
        """Make an already published version the one new launches get (rollback)."""
        bundle = self.version(digest)
        if bundle is None:
            raise ValueError("No published version has that digest")
        with self.lock:
            self.client.table("arcade_package").upsert({
                "singleton": True, "digest": digest, "installed_by": user_id,
                "installed_at": datetime.now(timezone.utc).isoformat(),
            }).execute()
            self.active, self.checked_at = digest, time.monotonic()
        return {"version": digest, "games": summary(bundle)}

    def begin_upload(self, user_id: str, upload_id: str) -> str:
        """A signed URL that accepts one archive PUT for this publisher; sweeps their stale uploads."""
        bucket = self.client.storage.from_(BUCKET)
        prefix = f"{UPLOADS}/{user_id}"
        cutoff = time.time() - UPLOAD_LIFETIME
        stale = [f"{prefix}/{row['name']}" for row in bucket.list(prefix) or []
                 if row.get("created_at") and datetime.fromisoformat(row["created_at"].replace("Z", "+00:00"))
                 .timestamp() < cutoff]
        if stale:
            bucket.remove(stale)
        return bucket.create_signed_upload_url(f"{prefix}/{upload_id}.tar.gz")["signed_url"]

    def staged(self, user_id: str, upload_id: str) -> bytes | None:
        if not UPLOAD_ID.fullmatch(upload_id or ""):
            return None
        try:
            return self.client.storage.from_(BUCKET).download(f"{UPLOADS}/{user_id}/{upload_id}.tar.gz")
        except Exception:  # Missing, expired or never uploaded: the caller names the fix.
            return None

    def discard(self, user_id: str, upload_id: str) -> None:
        if UPLOAD_ID.fullmatch(upload_id or ""):
            self.client.storage.from_(BUCKET).remove([f"{UPLOADS}/{user_id}/{upload_id}.tar.gz"])
