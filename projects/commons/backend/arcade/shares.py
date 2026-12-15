"""Secret shareable short links for unlisted WebGL / WASM web bundles.

Links carry an unguessable 16-character URL-safe capability code (96 bits of
OS entropy) embedded in `/arcade/s/{code}/` on the credential-free player
origin. Only SHA-256 hashes of codes are persisted at rest in the private
`arcade-packages` Storage bucket (`shares/web-shares.json`), so listing shares
never exposes live secret URLs.
"""
from __future__ import annotations

import gzip
import hashlib
import hmac
import json
import logging
import re
import secrets
import threading
import time
from typing import Any

from .controls import GAME_ID
from .package_store import BUCKET, DIGEST, _is_missing_blob_error

# The private `arcade-packages` Storage bucket restricts MIME types to gzip archives,
# so we gzip-encode the share index just like chunk/GitHub pointers in package_store.py.
SHARE_STORAGE_KEY = "shares/web-shares.json.gz"
SHARE_CODE_RE = re.compile(r"^[A-Za-z0-9_-]{8,32}$")
SHARE_ID_RE = re.compile(r"^[0-9a-f]{12}$")
DEFAULT_TTL_HOURS = 168  # 7 days
MIN_TTL_HOURS = 1
MAX_TTL_HOURS = 24 * 365
MAX_ACTIVE_SHARES = 100
RETENTION_SECONDS = 30 * 24 * 3600
CACHE_TTL_SECONDS = 5.0

logger = logging.getLogger(__name__)


def hash_code(code: str) -> str:
    return hashlib.sha256(code.encode("utf-8")).hexdigest()


def _is_active(record: dict[str, Any], now: int) -> bool:
    if record.get("revoked_at") is not None:
        return False
    return int(record.get("expires_at", 0)) > now


def _public_record(record: dict[str, Any], now: int) -> dict[str, Any]:
    return {
        "id": record["id"],
        "game": record["game"],
        "version": record["digest"],
        "label": record.get("label"),
        "created_by": record.get("created_by"),
        "created_at": int(record["created_at"]),
        "expires_at": int(record["expires_at"]),
        "revoked_at": record.get("revoked_at"),
        "active": _is_active(record, now),
    }


class WebShareStore:
    """Thread-safe store for secret web-bundle short links.

    Backed by the private `arcade-packages` Storage bucket when a Supabase
    client is supplied, or purely in-memory when `client` is `None` (local
    development / unit tests).
    """

    def __init__(self, client=None):
        self.client = client
        self.lock = threading.RLock()
        self._records: list[dict[str, Any]] = []
        self._loaded_at: float = 0.0

    def _load(self, *, force: bool = False) -> list[dict[str, Any]]:
        if self.client is None:
            return self._records
        now_m = time.monotonic()
        if not force and self._loaded_at and (now_m - self._loaded_at) < CACHE_TTL_SECONDS:
            return self._records
        bucket = self.client.storage.from_(BUCKET)
        try:
            raw = bucket.download(SHARE_STORAGE_KEY)
        except Exception as exc:
            if _is_missing_blob_error(exc):
                self._records = []
                self._loaded_at = now_m
                return self._records
            raise
        try:
            decoded = gzip.decompress(raw) if raw[:2] == b"\x1f\x8b" else raw
            doc = json.loads(decoded.decode("utf-8"))
        except (OSError, EOFError, UnicodeDecodeError, json.JSONDecodeError):
            logger.warning("Corrupt web shares manifest in storage; treating as empty")
            self._records = []
            self._loaded_at = now_m
            return self._records
        items = doc.get("shares") if isinstance(doc, dict) else None
        if not isinstance(items, list):
            items = []
        self._records = [r for r in items if isinstance(r, dict) and isinstance(r.get("id"), str)]
        self._loaded_at = now_m
        return self._records

    def _save(self, records: list[dict[str, Any]]) -> None:
        now = int(time.time())
        cutoff = now - RETENTION_SECONDS
        kept = [
            r for r in records
            if _is_active(r, now) or int(r.get("revoked_at") or r.get("expires_at") or 0) >= cutoff
        ]
        self._records = kept
        self._loaded_at = time.monotonic()
        if self.client is None:
            return
        payload = gzip.compress(
            json.dumps({"v": 1, "shares": kept}, sort_keys=True, separators=(",", ":")).encode("utf-8"),
            compresslevel=6,
            mtime=0,
        )
        self.client.storage.from_(BUCKET).upload(
            SHARE_STORAGE_KEY,
            payload,
            file_options={"content-type": "application/gzip", "upsert": "true"},
        )

    def create(
        self,
        *,
        game: str,
        digest: str,
        created_by: str,
        ttl_hours: int = DEFAULT_TTL_HOURS,
        label: str | None = None,
    ) -> dict[str, Any]:
        if not isinstance(game, str) or not GAME_ID.match(game):
            raise ValueError("Invalid game id")
        if not isinstance(digest, str) or not DIGEST.fullmatch(digest):
            raise ValueError("Invalid package digest")
        if isinstance(ttl_hours, bool) or not isinstance(ttl_hours, int) or not MIN_TTL_HOURS <= ttl_hours <= MAX_TTL_HOURS:
            raise ValueError(f"ttl_hours must be an integer between {MIN_TTL_HOURS} and {MAX_TTL_HOURS}")
        clean_label: str | None = None
        if label is not None:
            clean_label = label.strip()
            if not clean_label:
                clean_label = None
            elif len(clean_label) > 80:
                raise ValueError("Share label must be 80 characters or fewer")

        with self.lock:
            records = list(self._load(force=True))
            now = int(time.time())
            active_count = sum(1 for r in records if _is_active(r, now))
            if active_count >= MAX_ACTIVE_SHARES:
                raise ValueError(f"At most {MAX_ACTIVE_SHARES} active web shares may exist at once")
            code = secrets.token_urlsafe(12)  # 16 URL-safe chars, 96 bits of entropy
            share_id = secrets.token_hex(6)
            record = {
                "id": share_id,
                "code_hash": hash_code(code),
                "game": game,
                "digest": digest,
                "label": clean_label,
                "created_by": created_by,
                "created_at": now,
                "expires_at": now + ttl_hours * 3600,
                "revoked_at": None,
            }
            records.append(record)
            self._save(records)
            return {**_public_record(record, now), "code": code}

    def list(self, *, include_inactive: bool = False) -> list[dict[str, Any]]:
        with self.lock:
            records = self._load(force=True)
            now = int(time.time())
            items = [_public_record(r, now) for r in records if include_inactive or _is_active(r, now)]
            items.sort(key=lambda item: item["created_at"], reverse=True)
            return items

    def revoke(self, share_id: str) -> dict[str, Any] | None:
        if not isinstance(share_id, str) or not SHARE_ID_RE.fullmatch(share_id):
            return None
        with self.lock:
            records = list(self._load(force=True))
            now = int(time.time())
            for record in records:
                if record.get("id") == share_id:
                    if record.get("revoked_at") is None:
                        record["revoked_at"] = now
                        self._save(records)
                    return _public_record(record, now)
            return None

    def resolve(self, code: str) -> dict[str, Any] | None:
        """Resolve a live secret code to its share metadata, or None if invalid/expired/revoked."""
        if not isinstance(code, str) or not SHARE_CODE_RE.fullmatch(code):
            return None
        candidate_hash = hash_code(code)
        with self.lock:
            records = self._load()
            now = int(time.time())
            matched: dict[str, Any] | None = None
            for record in records:
                stored_hash = record.get("code_hash")
                if isinstance(stored_hash, str) and hmac.compare_digest(stored_hash, candidate_hash):
                    matched = record
            if matched is None or not _is_active(matched, now):
                return None
            return {
                "id": matched["id"],
                "game": matched["game"],
                "digest": matched["digest"],
                "expires_at": int(matched["expires_at"]),
            }

    def active_digests(self) -> set[str]:
        """Return package digests currently referenced by active (unrevoked, unexpired) shares."""
        with self.lock:
            try:
                records = self._load(force=True)
            except Exception:
                return set()
            now = int(time.time())
            return {
                r["digest"] for r in records
                if _is_active(r, now) and isinstance(r.get("digest"), str) and DIGEST.fullmatch(r["digest"])
            }


_shared: dict[int, WebShareStore] = {}


def shared_web_shares(client) -> WebShareStore:
    """One share store per Supabase client so API routes and MCP tools stay in sync."""
    return _shared.setdefault(id(client), WebShareStore(client))
