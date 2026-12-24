"""Credential-free presigned replay upload and ephemeral per-user retention store.

Flow:
1. A signed-in user (via browser or agent on Cozy Commons MCP) calls
   `begin_upload(...)` and receives a short-lived presigned Storage PUT URL
   (5-minute finalize deadline; Supabase signed upload URLs themselves expire
   after ~2 hours, so staged objects are swept for rows of any status once
   `created_at` is over 3 hours old).
2. The credential-free `projects/coach-client/` binary on the gaming PC parses the
   local demo into a compact `.json.gz` (~4-5 MB) and executes one HTTPS PUT to that
   signed URL with zero stored credentials.
3. The caller invokes `finalize_upload(upload_id)` which verifies SHA-256 + gzipped
   JSON structure, promotes to a per-upload key
   `replays/<user_id>/<game_id>/<match_id>/<upload_id>.json.gz`, upserts
   `coach_matches`, cleans up any superseded key and staged object, and enforces
   the per-user ephemeral retention cap (15 unpinned or 30 days + up to 5 pinned).
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import gzip
import hashlib
import io
import json
import logging
from collections.abc import Callable
from pathlib import Path
from typing import Any
from uuid import uuid4
import zlib

from . import mechanics, study
from .flash_service import replay_prep_slot
from .store import CoachStore, is_match_public
from .constants import (
    MAX_PENDING_UPLOADS,
    MAX_PINNED_REPLAYS,
    MAX_REPLAY_BYTES,
    MAX_REPLAY_UNCOMPRESSED_BYTES,
    MAX_UNPINNED_REPLAYS,
    REPLAY_BUCKET,
    REPLAY_TTL_DAYS,
    STAGED_OBJECT_SWEEP_SECONDS,
    UPLOAD_TTL_SECONDS,
    validate_digest,
    validate_game_id,
    validate_match_id,
    validate_upload_id,
)

logger = logging.getLogger(__name__)


def _extract_signed_url(resp: Any) -> str:
    if isinstance(resp, str):
        return resp
    if isinstance(resp, dict):
        for key in ("signed_url", "signedURL", "signedUrl", "url"):
            val = resp.get(key)
            if isinstance(val, str) and val:
                return val
    raise ValueError("Storage backend did not return a signed upload URL")


def _parse_iso(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        dt = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def _normalize_played_at(value: Any) -> str | None:
    """Normalize ISO strings or epoch timestamps (seconds or ms) into UTC ISO-8601, or None."""
    if value is None or isinstance(value, bool):
        return None
    min_dt = datetime(2000, 1, 1, tzinfo=timezone.utc)
    max_dt = datetime.now(timezone.utc) + timedelta(hours=24)
    if isinstance(value, str):
        parsed = _parse_iso(value)
        if parsed is None:
            return None
        parsed_utc = parsed.astimezone(timezone.utc)
        return parsed_utc.isoformat() if min_dt <= parsed_utc <= max_dt else None
    if isinstance(value, (int, float)):
        ts = float(value)
        if ts > 1e11:
            ts /= 1000.0
        if min_dt.timestamp() <= ts <= max_dt.timestamp():
            return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat()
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
        with gzip.GzipFile(filename="", mode="rb", fileobj=io.BytesIO(raw_gz)) as gz:
            decompressed = gz.read(MAX_REPLAY_UNCOMPRESSED_BYTES + 1)
    except (OSError, EOFError, zlib.error) as err:
        raise ValueError(f"Uploaded replay is not valid gzip data: {err}") from None

    if len(decompressed) > MAX_REPLAY_UNCOMPRESSED_BYTES:
        raise ValueError("Decompressed replay exceeds safety cap")

    try:
        doc = json.loads(decompressed.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as err:
        raise ValueError(f"Uploaded replay does not contain valid UTF-8 JSON: {err}") from None

    if not isinstance(doc, dict):
        raise ValueError("Replay JSON root must be an object")

    rounds_val = doc.get("rounds")
    rounds_count: int | None
    if isinstance(rounds_val, list):
        rounds_count = len(rounds_val)
    elif isinstance(doc.get("round"), int) and not isinstance(doc.get("round"), bool):
        rounds_count = 1
    else:
        rounds_count = None

    return {
        "sha256": actual_sha,
        "bytes": len(raw_gz),
        "map_id": str(doc.get("map_id") or doc.get("map") or "").strip().lower()[:64],
        "mode": str(doc.get("mode") or "").strip()[:64],
        "agent": str(doc.get("agent") or "").strip()[:64],
        "played_at": _normalize_played_at(doc.get("played_at") or doc.get("started_at") or doc.get("date")),
        "rounds_count": rounds_count,
    }


class CoachReplayStore:
    """Manages presigned uploads and bounded ephemeral per-user replays."""

    def __init__(
        self,
        supabase,
        *,
        max_unpinned: int = MAX_UNPINNED_REPLAYS,
        max_pinned: int = MAX_PINNED_REPLAYS,
        max_pending_uploads: int = MAX_PENDING_UPLOADS,
        ttl_days: int = REPLAY_TTL_DAYS,
    ) -> None:
        self.supabase = supabase
        self.max_unpinned = max(1, max_unpinned)
        self.max_pinned = max(0, max_pinned)
        self.max_pending_uploads = max(1, max_pending_uploads)
        self.ttl_days = max(1, ttl_days)

    def _bucket(self):
        return self.supabase.storage.from_(REPLAY_BUCKET)

    def _remove_objects(self, keys: list[str]) -> None:
        cleaned = [k for k in keys if k]
        if cleaned:
            self._bucket().remove(cleaned)

    def sweep_expired_uploads(self, user_id: str, *, now: datetime | None = None) -> int:
        """Expire overdue pending rows and sweep staged Storage objects once URLs are dead (>3h)."""
        now = now or datetime.now(timezone.utc)
        url_dead_cutoff = now - timedelta(seconds=STAGED_OBJECT_SWEEP_SECONDS)

        rows = (
            self.supabase.table("coach_replay_uploads")
            .select("upload_id,object_key,expires_at,created_at,status")
            .eq("user_id", user_id)
            .execute()
            .data
            or []
        )
        expired_count = 0
        for row in rows:
            uid = str(row["upload_id"])
            status = str(row.get("status") or "")
            exp = _parse_iso(row.get("expires_at"))
            created = _parse_iso(row.get("created_at"))

            # First mark overdue pending uploads expired so they can no longer be finalized.
            if status == "pending" and exp is not None and exp <= now:
                (
                    self.supabase.table("coach_replay_uploads")
                    .update({"status": "expired"})
                    .eq("upload_id", uid)
                    .eq("user_id", user_id)
                    .eq("status", "pending")
                    .execute()
                )
                expired_count += 1

            # Once the 2-hour Supabase signed upload URL is guaranteed dead (>3h), remove any
            # late-arriving staged object and only delete the tracking row after removal succeeds.
            if created is not None and created <= url_dead_cutoff:
                obj_key = str(row.get("object_key") or "")
                try:
                    self._remove_objects([obj_key])
                except Exception:
                    logger.warning("Failed sweeping staged coach replay object %s; will retry", obj_key)
                    continue
                (
                    self.supabase.table("coach_replay_uploads")
                    .delete()
                    .eq("upload_id", uid)
                    .eq("user_id", user_id)
                    .execute()
                )
        return expired_count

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
        """Mint a short-lived presigned PUT URL for a credential-free client."""
        game_id = validate_game_id(game_id)
        match_id = validate_match_id(match_id)
        expected_sha256 = validate_digest(expected_sha256)
        if not isinstance(expected_bytes, int) or isinstance(expected_bytes, bool) or not 0 < expected_bytes <= MAX_REPLAY_BYTES:
            raise ValueError(f"expected_bytes must be between 1 and {MAX_REPLAY_BYTES}")

        now = now or datetime.now(timezone.utc)
        self.sweep_expired_uploads(user_id, now=now)

        active_pending = (
            self.supabase.table("coach_replay_uploads")
            .select("upload_id")
            .eq("user_id", user_id)
            .eq("status", "pending")
            .execute()
            .data
            or []
        )
        if len(active_pending) >= self.max_pending_uploads:
            raise ValueError(
                f"Too many pending replay uploads ({self.max_pending_uploads} max); "
                "finalize or wait for pending uploads to expire."
            )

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

    @replay_prep_slot()
    def analyze_match(
        self,
        uid: str,
        game_id: str,
        match_id: str,
        collision_for: Callable[[str], Path | None] | None = None,
    ) -> dict[str, Any]:
        raw_gz = self.download_replay(uid, game_id, match_id)
        doc = json.loads(gzip.decompress(raw_gz).decode("utf-8"))
        store = CoachStore(self.supabase)
        profile = store.get_profile(uid, game_id)
        handles = [a["handle"] for a in (profile.get("accounts") or []) if a.get("handle")]
        result = study.analyze_replay_document(
            doc,
            focus_handle=str(profile.get("handle") or ""),
            focus_handles=handles,
        )
        summary = result["summary"]
        focus = str(summary.get("focus_puuid") or "")
        collision = collision_for(str(summary.get("map_id") or "")) if collision_for and focus else None
        if collision is not None:
            duels = mechanics.run_isolated(doc, collision, focus)
            if duels is not None:
                mechanics.tag_off_head_height(result["fights"], duels.pop("sightings"))
                summary["mechanics"] = duels
        return store.save_match_analysis(
            uid,
            game_id,
            match_id,
            summary=result["summary"],
            fights=result["fights"],
            utility_grades=result["utility_grades"],
        )

    @replay_prep_slot()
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
        """Verify staged replay, promote to per-upload key, upsert match, then clean up staged bytes."""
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
                logger.warning("Failed deleting invalid staged object %s", staged_key)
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
        # Per-upload key ensures a late retention sweep can never delete newer bytes.
        final_key = f"replays/{user_id}/{game_id}/{match_id}/{upload_id}.json.gz"

        # Preserve existing pin flag, visibility & note any superseded replay object key before upsert.
        existing_rows = (
            self.supabase.table("coach_matches")
            .select("replay_object_key,played_at,stats_json")
            .eq("user_id", user_id)
            .eq("game_id", game_id)
            .eq("match_id", match_id)
            .limit(1)
            .execute()
            .data
            or []
        )
        existing = existing_rows[0] if existing_rows else None
        previous_key = existing.get("replay_object_key") if existing else None

        # 1. Promote to canonical per-upload key.
        self._bucket().upload(
            final_key,
            bytes(raw_gz),
            {"content-type": "application/gzip", "upsert": "true"},
        )

        # 2. Update/insert match row BEFORE marking finalized or deleting staged bytes.
        # Never overwrite stats_json (holds share_secret) or replay_pinned on re-upload.
        replay_patch = {
            "map_id": (map_id or parsed["map_id"] or "")[:64],
            "mode": (mode or parsed["mode"] or "")[:64],
            "agent": (agent or parsed["agent"] or "")[:64],
            "played_at": parsed["played_at"] or (existing.get("played_at") if existing else None),
            "has_replay": True,
            "replay_object_key": final_key,
            "replay_sha256": parsed["sha256"],
            "replay_bytes": parsed["bytes"],
            "replay_uploaded_at": now.isoformat(),
            "analysis_status": "queued",
            "updated_at": now.isoformat(),
        }
        if existing is not None:
            (
                self.supabase.table("coach_matches")
                .update(replay_patch)
                .eq("user_id", user_id)
                .eq("game_id", game_id)
                .eq("match_id", match_id)
                .execute()
            )
        else:
            match_row = {
                "user_id": user_id,
                "game_id": game_id,
                "match_id": match_id,
                "replay_pinned": False,
                "study_summary_json": {},
                "stats_json": {"visibility": "private"},
                **replay_patch,
            }
            (
                self.supabase.table("coach_matches")
                .upsert(match_row, on_conflict="user_id,game_id,match_id")
                .execute()
            )

        # 3. Mark upload finalized, then delete staged object and any superseded replay object.
        (
            self.supabase.table("coach_replay_uploads")
            .update({"status": "finalized"})
            .eq("upload_id", upload_id)
            .eq("user_id", user_id)
            .execute()
        )
        to_cleanup = [staged_key]
        if previous_key and previous_key != final_key:
            to_cleanup.append(str(previous_key))
        try:
            self._remove_objects(to_cleanup)
        except Exception:
            logger.warning("Post-finalize cleanup failed for %s; 3h sweep will retry", to_cleanup)

        evicted = self.enforce_retention(user_id, game_id, now=now)
        return {
            "game_id": game_id,
            "match_id": match_id,
            "map_id": replay_patch["map_id"],
            "replay_sha256": parsed["sha256"],
            "replay_bytes": parsed["bytes"],
            "analysis_status": "queued",
            "is_public": is_match_public(existing) if existing is not None else False,
            "evicted_match_ids": evicted,
        }

    def enforce_retention(self, user_id: str, game_id: str, *, now: datetime | None = None) -> list[str]:
        """Claim expired/overflow unpinned rows first, then delete Storage objects safely."""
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

        evicted_ids: list[str] = []
        for row in to_evict:
            mid = str(row["match_id"])
            obj_key = str(row.get("replay_object_key") or "")
            uploaded_stamp = row.get("replay_uploaded_at")

            # Conditionally claim the row so a concurrent pin or re-upload cannot lose its bytes.
            claimed = (
                self.supabase.table("coach_matches")
                .update({
                    "has_replay": False,
                    "replay_object_key": None,
                    "updated_at": now.isoformat(),
                })
                .eq("user_id", user_id)
                .eq("game_id", game_id)
                .eq("match_id", mid)
                .eq("has_replay", True)
                .eq("replay_pinned", False)
                .eq("replay_uploaded_at", uploaded_stamp)
                .execute()
                .data
                or []
            )
            if not claimed:
                continue
            if obj_key:
                try:
                    self._remove_objects([obj_key])
                except Exception:
                    logger.warning("Failed removing evicted replay object %s", obj_key)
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

    def download_replay(
        self, user_id: str, game_id: str, match_id: str, *, public_id: str | None = None
    ) -> bytes:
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
        key = str(rows[0]["replay_object_key"])
        if public_id and not key.endswith(f"/{public_id.partition('~')[2]}.json.gz"):
            raise LookupError("Replay upload has changed")
        return bytes(self._bucket().download(key))
