"""Credential-free presigned replay upload and ephemeral per-user retention store.

Flow:
1. A signed-in user (via browser or agent on Cozy Commons MCP) calls
   `begin_upload(...)` and receives a single-use, 5-minute presigned Storage PUT URL.
2. The credential-free `projects/coach-client/` binary on the gaming PC parses the
   local demo into a compact `.json.gz` (~4-5 MB) and executes one HTTPS PUT to that
   signed URL with zero stored credentials.
3. The caller invokes `finalize_upload(upload_id)` which verifies SHA-256 + gzipped
   JSON structure, saves the replay under `replays/<user_id>/<game_id>/<match_id>.json.gz`,
   enforces the per-user ephemeral retention cap (15 unpinned or 30 days + up to 5 pinned),
   and marks the match ready for analysis.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import gzip
import hashlib
import json
from typing import Any
from uuid import uuid4

from .constants import (
    MAX_PINNED_REPLAYS,
    MAX_REPLAY_BYTES,
    MAX_REPLAY_UNCOMPRESSED_BYTES,
    MAX_UNPINNED_REPLAYS,
    REPLAY_BUCKET,
    REPLAY_TTL_DAYS,
    UPLOAD_TTL_SECONDS,
    validate_digest,
    validate_game_id,
    validate_match_id,
    validate_upload_id,
)


def _extract_signed_url(resp: Any) -> str:
    if isinstance(resp, str):
        return resp
    if isinstance(resp, dict):
        for key in ("signed_url", "signedURL", "signedUrl", "url"):
            val = resp.get(key)
            if isinstance(val, str) and val:
                return val
    raise ValueError("Storage backend did not return a signed upload URL")


def _parse_iso(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def validate_replay_payload(raw_gz: bytes, *, expected_sha256: str) -> dict[str, Any]:
    """Verify exact SHA-256, bounded gzip decompression, and basic replay JSON shape."""
    if not raw_gz:
        raise ValueError("Uploaded replay blob is empty")
    if len(raw_gz) > MAX_REPLAY_BYTES:
        raise ValueError(f"Replay exceeds {MAX_REPLAY_BYTES // (1024 * 1024)} MiB limit")

    actual_sha = hashlib.sha256(raw_gz).hexdigest()
    wanted = validate_digest(expected_sha256)
    if actual_sha != wanted:
        raise ValueError(f"Uploaded replay sha256 {actual_sha} does not match expected {wanted}")

    try:
        with gzip.GzipFile(filename="", mode="rb", fileobj=_BytesView(raw_gz)) as gz:
            decompressed = gz.read(MAX_REPLAY_UNCOMPRESSED_BYTES + 1)
    except OSError as err:
        raise ValueError(f"Uploaded replay is not valid gzip data: {err}") from None

    if len(decompressed) > MAX_REPLAY_UNCOMPRESSED_BYTES:
        raise ValueError("Decompressed replay exceeds safety cap")

    try:
        doc = json.loads(decompressed.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as err:
        raise ValueError(f"Uploaded replay does not contain valid UTF-8 JSON: {err}") from None

    if not isinstance(doc, dict):
        raise ValueError("Replay JSON root must be an object")

    return {
        "sha256": actual_sha,
        "bytes": len(raw_gz),
        "map_id": str(doc.get("map_id") or doc.get("map") or "").strip().lower()[:64],
        "mode": str(doc.get("mode") or "").strip()[:64],
        "agent": str(doc.get("agent") or "").strip()[:64],
        "played_at": doc.get("played_at"),
        "rounds_count": len(doc.get("rounds") or []) if isinstance(doc.get("rounds"), list) else None,
    }


class _BytesView:
    """Minimal read-only file-like wrapper over bytes (avoids importing io just for one helper)."""

    def __init__(self, data: bytes) -> None:
        self._data = data
        self._pos = 0

    def read(self, n: int = -1) -> bytes:
        if n < 0:
            chunk = self._data[self._pos:]
            self._pos = len(self._data)
            return chunk
        chunk = self._data[self._pos:self._pos + n]
        self._pos += len(chunk)
        return chunk


class CoachReplayStore:
    """Manages presigned uploads and bounded ephemeral per-user replays."""

    def __init__(
        self,
        supabase,
        *,
        max_unpinned: int = MAX_UNPINNED_REPLAYS,
        max_pinned: int = MAX_PINNED_REPLAYS,
        ttl_days: int = REPLAY_TTL_DAYS,
    ) -> None:
        self.supabase = supabase
        self.max_unpinned = max(1, max_unpinned)
        self.max_pinned = max(0, max_pinned)
        self.ttl_days = max(1, ttl_days)

    def _bucket(self):
        return self.supabase.storage.from_(REPLAY_BUCKET)

    def _remove_objects(self, keys: list[str]) -> None:
        cleaned = [k for k in keys if k]
        if cleaned:
            self._bucket().remove(cleaned)

    def sweep_expired_uploads(self, user_id: str, *, now: datetime | None = None) -> int:
        now = now or datetime.now(timezone.utc)
        rows = (
            self.supabase.table("coach_replay_uploads")
            .select("upload_id,object_key,expires_at,status")
            .eq("user_id", user_id)
            .eq("status", "pending")
            .execute()
            .data
            or []
        )
        expired_ids: list[str] = []
        expired_keys: list[str] = []
        for row in rows:
            exp = _parse_iso(row.get("expires_at"))
            if exp is not None and exp <= now:
                expired_ids.append(row["upload_id"])
                expired_keys.append(row["object_key"])
        if expired_keys:
            try:
                self._remove_objects(expired_keys)
            except Exception:
                pass
        for uid in expired_ids:
            (
                self.supabase.table("coach_replay_uploads")
                .update({"status": "expired"})
                .eq("upload_id", uid)
                .eq("user_id", user_id)
                .execute()
            )
        return len(expired_ids)

    def begin_upload(
        self,
        user_id: str,
        game_id: str,
        match_id: str,
        *,
        expected_sha256: str,
        expected_bytes: int,
        now: datetime | None = None,
    ) -> dict[str, Any]:
        """Mint a single-use, short-lived presigned PUT URL for a credential-free client."""
        game_id = validate_game_id(game_id)
        match_id = validate_match_id(match_id)
        expected_sha256 = validate_digest(expected_sha256)
        if not isinstance(expected_bytes, int) or isinstance(expected_bytes, bool) or not 0 < expected_bytes <= MAX_REPLAY_BYTES:
            raise ValueError(f"expected_bytes must be between 1 and {MAX_REPLAY_BYTES}")

        now = now or datetime.now(timezone.utc)
        self.sweep_expired_uploads(user_id, now=now)

        upload_id = uuid4().hex
        object_key = f"uploads/{user_id}/{upload_id}.json.gz"
        expires_at = now + timedelta(seconds=UPLOAD_TTL_SECONDS)

        signed = self._bucket().create_signed_upload_url(object_key)
        upload_url = _extract_signed_url(signed)

        (
            self.supabase.table("coach_replay_uploads")
            .insert({
                "upload_id": upload_id,
                "user_id": user_id,
                "game_id": game_id,
                "match_id": match_id,
                "object_key": object_key,
                "expected_sha256": expected_sha256,
                "expected_bytes": expected_bytes,
                "status": "pending",
                "expires_at": expires_at.isoformat(),
                "created_at": now.isoformat(),
            })
            .execute()
        )
        return {
            "upload_id": upload_id,
            "game_id": game_id,
            "match_id": match_id,
            "upload_url": upload_url,
            "method": "PUT",
            "headers": {"Content-Type": "application/gzip"},
            "max_bytes": MAX_REPLAY_BYTES,
            "expires_in_seconds": UPLOAD_TTL_SECONDS,
            "expires_at": expires_at.isoformat(),
        }

    def finalize_upload(
        self,
        user_id: str,
        upload_id: str,
        *,
        map_id: str | None = None,
        mode: str | None = None,
        agent: str | None = None,
        now: datetime | None = None,
    ) -> dict[str, Any]:
        """Verify staged replay, promote to user's private replay prefix, and sweep old demos."""
        upload_id = validate_upload_id(upload_id)
        now = now or datetime.now(timezone.utc)

        rows = (
            self.supabase.table("coach_replay_uploads")
            .select("*")
            .eq("upload_id", upload_id)
            .eq("user_id", user_id)
            .limit(1)
            .execute()
            .data
            or []
        )
        if not rows:
            raise LookupError(f"No pending replay upload {upload_id} for your account")
        upload = rows[0]
        if upload.get("status") != "pending":
            raise ValueError(f"Upload {upload_id} is already {upload.get('status')}")

        exp = _parse_iso(upload.get("expires_at"))
        if exp is not None and exp <= now:
            self.sweep_expired_uploads(user_id, now=now)
            raise ValueError(f"Upload {upload_id} has expired; call begin_upload again")

        staged_key = str(upload["object_key"])
        try:
            raw_gz = self._bucket().download(staged_key)
        except Exception:
            raise LookupError(
                f"No uploaded replay bytes found for upload {upload_id}. PUT the .json.gz to upload_url first."
            ) from None

        if not isinstance(raw_gz, (bytes, bytearray)):
            raise LookupError(f"No uploaded replay bytes found for upload {upload_id}")

        try:
            if len(raw_gz) != int(upload["expected_bytes"]):
                raise ValueError(
                    f"Uploaded size {len(raw_gz)} does not match expected {upload['expected_bytes']}"
                )
            parsed = validate_replay_payload(bytes(raw_gz), expected_sha256=str(upload["expected_sha256"]))
        except ValueError:
            try:
                self._remove_objects([staged_key])
            except Exception:
                pass
            (
                self.supabase.table("coach_replay_uploads")
                .update({"status": "discarded"})
                .eq("upload_id", upload_id)
                .eq("user_id", user_id)
                .execute()
            )
            raise

        game_id = str(upload["game_id"])
        match_id = str(upload["match_id"])
        final_key = f"replays/{user_id}/{game_id}/{match_id}.json.gz"

        # Promote from temporary upload slot to canonical per-user replay key.
        self._bucket().upload(
            final_key,
            bytes(raw_gz),
            {"content-type": "application/gzip", "upsert": "true"},
        )
        try:
            self._remove_objects([staged_key])
        except Exception:
            pass

        (
            self.supabase.table("coach_replay_uploads")
            .update({"status": "finalized"})
            .eq("upload_id", upload_id)
            .eq("user_id", user_id)
            .execute()
        )

        # Preserve existing pin flag if re-uploading the same match.
        existing_rows = (
            self.supabase.table("coach_matches")
            .select("replay_pinned,stats_json,study_summary_json,played_at")
            .eq("user_id", user_id)
            .eq("game_id", game_id)
            .eq("match_id", match_id)
            .limit(1)
            .execute()
            .data
            or []
        )
        existing = existing_rows[0] if existing_rows else {}

        match_row = {
            "user_id": user_id,
            "game_id": game_id,
            "match_id": match_id,
            "map_id": (map_id or parsed["map_id"] or "")[:64],
            "mode": (mode or parsed["mode"] or "")[:64],
            "agent": (agent or parsed["agent"] or "")[:64],
            "played_at": parsed["played_at"] or existing.get("played_at"),
            "stats_json": existing.get("stats_json") or {},
            "has_replay": True,
            "replay_object_key": final_key,
            "replay_sha256": parsed["sha256"],
            "replay_bytes": parsed["bytes"],
            "replay_pinned": bool(existing.get("replay_pinned", False)),
            "replay_uploaded_at": now.isoformat(),
            "analysis_status": "queued",
            "study_summary_json": existing.get("study_summary_json") or {},
            "updated_at": now.isoformat(),
        }
        (
            self.supabase.table("coach_matches")
            .upsert(match_row, on_conflict="user_id,game_id,match_id")
            .execute()
        )

        evicted = self.enforce_retention(user_id, game_id, now=now)
        return {
            "game_id": game_id,
            "match_id": match_id,
            "map_id": match_row["map_id"],
            "replay_sha256": parsed["sha256"],
            "replay_bytes": parsed["bytes"],
            "analysis_status": "queued",
            "evicted_match_ids": evicted,
        }

    def enforce_retention(self, user_id: str, game_id: str, *, now: datetime | None = None) -> list[str]:
        """Sweep expired or overflow unpinned replays while keeping Postgres match summaries intact."""
        game_id = validate_game_id(game_id)
        now = now or datetime.now(timezone.utc)
        cutoff = now - timedelta(days=self.ttl_days)

        rows = (
            self.supabase.table("coach_matches")
            .select("match_id,replay_object_key,replay_pinned,replay_uploaded_at")
            .eq("user_id", user_id)
            .eq("game_id", game_id)
            .eq("has_replay", True)
            .order("replay_uploaded_at", desc=True)
            .execute()
            .data
            or []
        )

        unpinned_kept = 0
        to_evict: list[dict[str, Any]] = []
        for row in rows:
            if row.get("replay_pinned"):
                continue
            uploaded_at = _parse_iso(row.get("replay_uploaded_at"))
            expired = uploaded_at is not None and uploaded_at < cutoff
            if expired or unpinned_kept >= self.max_unpinned:
                to_evict.append(row)
            else:
                unpinned_kept += 1

        if not to_evict:
            return []

        keys = [str(r.get("replay_object_key") or "") for r in to_evict]
        try:
            self._remove_objects(keys)
        except Exception:
            pass

        evicted_ids: list[str] = []
        for row in to_evict:
            mid = str(row["match_id"])
            (
                self.supabase.table("coach_matches")
                .update({
                    "has_replay": False,
                    "replay_object_key": None,
                    "updated_at": now.isoformat(),
                })
                .eq("user_id", user_id)
                .eq("game_id", game_id)
                .eq("match_id", mid)
                .execute()
            )
            evicted_ids.append(mid)
        return evicted_ids

    def pin_replay(self, user_id: str, game_id: str, match_id: str, *, pinned: bool) -> dict[str, Any]:
        """Pin or unpin a user's replay against the ephemeral retention sweep."""
        game_id = validate_game_id(game_id)
        match_id = validate_match_id(match_id)

        rows = (
            self.supabase.table("coach_matches")
            .select("match_id,has_replay,replay_pinned")
            .eq("user_id", user_id)
            .eq("game_id", game_id)
            .eq("match_id", match_id)
            .limit(1)
            .execute()
            .data
            or []
        )
        if not rows:
            raise LookupError(f"Match {match_id} not found for your account")
        target = rows[0]
        if pinned and not target.get("has_replay"):
            raise ValueError(f"Match {match_id} no longer has a stored replay to pin")

        if pinned and not target.get("replay_pinned"):
            pinned_rows = (
                self.supabase.table("coach_matches")
                .select("match_id")
                .eq("user_id", user_id)
                .eq("game_id", game_id)
                .eq("has_replay", True)
                .eq("replay_pinned", True)
                .execute()
                .data
                or []
            )
            if len(pinned_rows) >= self.max_pinned:
                raise ValueError(f"You can pin at most {self.max_pinned} replays per game; unpin one first")

        now_iso = datetime.now(timezone.utc).isoformat()
        (
            self.supabase.table("coach_matches")
            .update({"replay_pinned": bool(pinned), "updated_at": now_iso})
            .eq("user_id", user_id)
            .eq("game_id", game_id)
            .eq("match_id", match_id)
            .execute()
        )
        return {"game_id": game_id, "match_id": match_id, "replay_pinned": bool(pinned)}

    def download_replay(self, user_id: str, game_id: str, match_id: str) -> bytes:
        game_id = validate_game_id(game_id)
        match_id = validate_match_id(match_id)
        rows = (
            self.supabase.table("coach_matches")
            .select("has_replay,replay_object_key")
            .eq("user_id", user_id)
            .eq("game_id", game_id)
            .eq("match_id", match_id)
            .limit(1)
            .execute()
            .data
            or []
        )
        if not rows or not rows[0].get("has_replay") or not rows[0].get("replay_object_key"):
            raise LookupError(f"Replay for {match_id} is not stored (expired or never uploaded)")
        return bytes(self._bucket().download(str(rows[0]["replay_object_key"])))
