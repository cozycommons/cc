"""Per-user Postgres CRUD store for Cozy Coach profiles, matches, playbooks, practice, and cues."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import hmac
import re
import secrets
from typing import Any
from uuid import uuid4

SHARE_SECRET_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
MAX_SHARE_TOKEN_LEN = 200

_PUBLIC_SHARED_MATCH_FIELDS = (
    "match_id",
    "game_id",
    "map_id",
    "mode",
    "played_at",
    "agent",
    "has_replay",
    "replay_sha256",
    "analysis_status",
    "study_summary_json",
    "updated_at",
)


def _sanitize_match_row(row: dict[str, Any], *, include_owner: bool = True) -> dict[str, Any]:
    if not include_owner:
        return {k: row.get(k) for k in _PUBLIC_SHARED_MATCH_FIELDS if k in row}
    out = dict(row)
    stats = dict(out.get("stats_json") or {})
    has_share = bool(stats.pop("share_secret", None))
    share_created_at = stats.pop("share_created_at", None)
    out["stats_json"] = stats
    out["share_enabled"] = has_share
    if share_created_at:
        out["share_created_at"] = share_created_at
    return out

from .constants import (
    DEFAULT_GAME,
    VALID_PRACTICE_SOURCES,
    VALID_SIDES,
    validate_game_id,
    validate_map_id,
    validate_match_id,
)


class CoachStore:
    """Thin user-scoped repository over the Commons service-role Supabase client."""

    def __init__(self, supabase) -> None:
        self.supabase = supabase

    def get_profile(self, user_id: str, game_id: str = DEFAULT_GAME) -> dict[str, Any]:
        game_id = validate_game_id(game_id)
        rows = (
            self.supabase.table("coach_profiles")
            .select("*")
            .eq("user_id", user_id)
            .eq("game_id", game_id)
            .limit(1)
            .execute()
            .data
            or []
        )
        if rows:
            return rows[0]
        return {
            "user_id": user_id,
            "game_id": game_id,
            "handle": "",
            "region": "",
            "primary_role": "",
            "primary_agents": [],
            "cue_settings": {},
        }

    def upsert_profile(
        self,
        user_id: str,
        game_id: str,
        *,
        handle: str = "",
        region: str = "",
        primary_role: str = "",
        primary_agents: list[str] | None = None,
        cue_settings: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        game_id = validate_game_id(game_id)
        row = {
            "user_id": user_id,
            "game_id": game_id,
            "handle": handle.strip()[:80],
            "region": region.strip()[:32],
            "primary_role": primary_role.strip()[:40],
            "primary_agents": list(primary_agents or []),
            "cue_settings": dict(cue_settings or {}),
            "updated_at": datetime.now(timezone.utc).isoformat(),
        }
        (
            self.supabase.table("coach_profiles")
            .upsert(row, on_conflict="user_id,game_id")
            .execute()
        )
        return row

    def list_matches(
        self,
        user_id: str,
        game_id: str = DEFAULT_GAME,
        *,
        limit: int = 25,
        has_replay_only: bool = False,
    ) -> list[dict[str, Any]]:
        game_id = validate_game_id(game_id)
        limit = max(1, min(100, int(limit)))
        query = (
            self.supabase.table("coach_matches")
            .select(
                "match_id,game_id,map_id,mode,played_at,agent,stats_json,has_replay,"
                "replay_sha256,replay_bytes,replay_pinned,replay_uploaded_at,analysis_status,study_summary_json,updated_at"
            )
            .eq("user_id", user_id)
            .eq("game_id", game_id)
        )
        if has_replay_only:
            query = query.eq("has_replay", True)
        rows = (
            query.order("played_at", desc=True, nullsfirst=False)
            .order("updated_at", desc=True)
            .limit(limit)
            .execute()
            .data
            or []
        )
        return [_sanitize_match_row(r) for r in rows]

    def get_match(self, user_id: str, game_id: str, match_id: str) -> dict[str, Any] | None:
        game_id = validate_game_id(game_id)
        match_id = validate_match_id(match_id)
        rows = (
            self.supabase.table("coach_matches")
            .select("*")
            .eq("user_id", user_id)
            .eq("game_id", game_id)
            .eq("match_id", match_id)
            .limit(1)
            .execute()
            .data
            or []
        )
        if not rows:
            return None
        match = rows[0]

        def _get_fights():
            return (
                self.supabase.table("coach_fights")
                .select("fight_id,round_num,t_ms,category,metrics_json,reel_tags")
                .eq("user_id", user_id)
                .eq("game_id", game_id)
                .eq("match_id", match_id)
                .order("round_num")
                .execute()
                .data
                or []
            )

        def _get_grades():
            return (
                self.supabase.table("coach_utility_grades")
                .select("grade_id,round_num,ability,grade,better_throw_json,lesson_steps_json")
                .eq("user_id", user_id)
                .eq("game_id", game_id)
                .eq("match_id", match_id)
                .order("round_num")
                .execute()
                .data
                or []
            )

        with ThreadPoolExecutor(max_workers=2) as pool:
            f_fut = pool.submit(_get_fights)
            g_fut = pool.submit(_get_grades)
            fights = f_fut.result()
            grades = g_fut.result()
        return {**_sanitize_match_row(match), "fights": fights, "utility_grades": grades}

    def create_or_get_share(
        self,
        user_id: str,
        game_id: str,
        match_id: str,
        *,
        rotate: bool = False,
    ) -> dict[str, Any]:
        """Enable (or rotate) an unlisted read-only share token for one match with a replay."""
        game_id = validate_game_id(game_id)
        match_id = validate_match_id(match_id)
        rows = (
            self.supabase.table("coach_matches")
            .select("match_id,game_id,has_replay,stats_json")
            .eq("user_id", user_id)
            .eq("game_id", game_id)
            .eq("match_id", match_id)
            .limit(1)
            .execute()
            .data
            or []
        )
        if not rows:
            raise LookupError("Match not found")
        row = rows[0]
        if not row.get("has_replay"):
            raise ValueError("Only matches with an uploaded 3D replay can be shared")

        stats = dict(row.get("stats_json") or {})
        secret = str(stats.get("share_secret") or "")
        created_at = str(stats.get("share_created_at") or "")
        if rotate or not SHARE_SECRET_RE.fullmatch(secret):
            secret = secrets.token_urlsafe(24)
            created_at = datetime.now(timezone.utc).isoformat()
            stats["share_secret"] = secret
            stats["share_created_at"] = created_at
            (
                self.supabase.table("coach_matches")
                .update({"stats_json": stats, "updated_at": created_at})
                .eq("user_id", user_id)
                .eq("game_id", game_id)
                .eq("match_id", match_id)
                .execute()
            )
        token = f"{match_id}.{secret}"
        return {
            "match_id": match_id,
            "game_id": game_id,
            "share_token": token,
            "share_path": f"/coach/share/{token}",
            "share_created_at": created_at,
            "enabled": True,
        }

    def revoke_share(self, user_id: str, game_id: str, match_id: str) -> dict[str, Any]:
        """Immediately revoke any unlisted share link for this match."""
        game_id = validate_game_id(game_id)
        match_id = validate_match_id(match_id)
        rows = (
            self.supabase.table("coach_matches")
            .select("match_id,game_id,stats_json")
            .eq("user_id", user_id)
            .eq("game_id", game_id)
            .eq("match_id", match_id)
            .limit(1)
            .execute()
            .data
            or []
        )
        if not rows:
            raise LookupError("Match not found")
        stats = dict(rows[0].get("stats_json") or {})
        stats.pop("share_secret", None)
        stats.pop("share_created_at", None)
        now_iso = datetime.now(timezone.utc).isoformat()
        (
            self.supabase.table("coach_matches")
            .update({"stats_json": stats, "updated_at": now_iso})
            .eq("user_id", user_id)
            .eq("game_id", game_id)
            .eq("match_id", match_id)
            .execute()
        )
        return {"match_id": match_id, "game_id": game_id, "enabled": False}

    def resolve_shared_match(
        self,
        share_token: str,
        *,
        include_details: bool = True,
    ) -> tuple[str, dict[str, Any]] | None:
        """Resolve an unlisted `<match_id>.<secret>` token in constant time; returns (owner_uid, sanitized_match)."""
        if not share_token or "." not in share_token or len(share_token) > MAX_SHARE_TOKEN_LEN:
            return None
        match_id_raw, _sep, secret = share_token.rpartition(".")
        if not SHARE_SECRET_RE.fullmatch(secret):
            return None
        try:
            match_id = validate_match_id(match_id_raw)
        except ValueError:
            return None

        rows = (
            self.supabase.table("coach_matches")
            .select("*")
            .eq("match_id", match_id)
            .execute()
            .data
            or []
        )
        matched = None
        for row in rows:
            stored = str((row.get("stats_json") or {}).get("share_secret") or "")
            if stored and hmac.compare_digest(stored, secret):
                matched = row
                break
        if matched is None or not matched.get("has_replay"):
            return None

        owner_uid = str(matched["user_id"])
        game_id = str(matched.get("game_id") or DEFAULT_GAME)
        sanitized = _sanitize_match_row(matched, include_owner=False)
        return owner_uid, self._hydrate_public_match(owner_uid, game_id, match_id, sanitized, include_details)

    def _hydrate_public_match(
        self,
        owner_uid: str,
        game_id: str,
        match_id: str,
        sanitized: dict[str, Any],
        include_details: bool,
    ) -> dict[str, Any]:
        if not include_details:
            return sanitized

        def _get_fights():
            return (
                self.supabase.table("coach_fights")
                .select("fight_id,round_num,t_ms,category,metrics_json,reel_tags")
                .eq("user_id", owner_uid)
                .eq("game_id", game_id)
                .eq("match_id", match_id)
                .order("round_num")
                .execute()
                .data
                or []
            )

        def _get_grades():
            return (
                self.supabase.table("coach_utility_grades")
                .select("grade_id,round_num,ability,grade,better_throw_json,lesson_steps_json")
                .eq("user_id", owner_uid)
                .eq("game_id", game_id)
                .eq("match_id", match_id)
                .order("round_num")
                .execute()
                .data
                or []
            )

        with ThreadPoolExecutor(max_workers=2) as pool:
            f_fut = pool.submit(_get_fights)
            g_fut = pool.submit(_get_grades)
            fights = f_fut.result()
            grades = g_fut.result()

        return {**sanitized, "fights": fights, "utility_grades": grades}

    def list_public_matches(
        self,
        game_id: str = DEFAULT_GAME,
        *,
        limit: int = 30,
        player_handle: str | None = None,
    ) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
        """List recent playable replays across Cozy Coach for open-book browsing (optionally filtered by player handle)."""
        game_id = validate_game_id(game_id)
        limit = max(1, min(100, int(limit)))
        clean_handle = str(player_handle or "").strip()
        filter_uids: set[str] | None = None
        matched_profile: dict[str, Any] | None = None

        if clean_handle:
            target_lower = clean_handle.lower()
            prof_rows = (
                self.supabase.table("coach_profiles")
                .select("user_id,handle,region,primary_role,primary_agents")
                .eq("game_id", game_id)
                .execute()
                .data
                or []
            )
            filter_uids = set()
            for p in prof_rows:
                h = str(p.get("handle") or "").strip()
                if h and h.lower() == target_lower:
                    uid = str(p.get("user_id") or "")
                    if uid:
                        filter_uids.add(uid)
                        if matched_profile is None:
                            matched_profile = {
                                "handle": h,
                                "region": str(p.get("region") or ""),
                                "primary_role": str(p.get("primary_role") or ""),
                                "primary_agents": list(p.get("primary_agents") or []),
                            }
            if not filter_uids:
                return [], None

        query = (
            self.supabase.table("coach_matches")
            .select(
                "user_id,match_id,game_id,map_id,mode,played_at,agent,has_replay,"
                "replay_sha256,analysis_status,study_summary_json,updated_at"
            )
            .eq("game_id", game_id)
            .eq("has_replay", True)
        )
        if filter_uids is not None:
            query = query.in_("user_id", sorted(filter_uids))
        rows = (
            query.order("played_at", desc=True, nullsfirst=False)
            .order("updated_at", desc=True)
            .limit(limit)
            .execute()
            .data
            or []
        )
        owner_ids = sorted({str(r.get("user_id") or "") for r in rows if r.get("user_id")})
        handles_by_uid: dict[str, str] = {}
        if owner_ids:
            try:
                prof_rows = (
                    self.supabase.table("coach_profiles")
                    .select("user_id,handle")
                    .eq("game_id", game_id)
                    .in_("user_id", owner_ids)
                    .execute()
                    .data
                    or []
                )
                for p in prof_rows:
                    uid = str(p.get("user_id") or "")
                    h = str(p.get("handle") or "").strip()
                    if uid and h:
                        handles_by_uid[uid] = h
            except Exception:
                # Profiles lookup is optional metadata; never break public listing.
                handles_by_uid = {}

        out: list[dict[str, Any]] = []
        for r in rows:
            sanitized = _sanitize_match_row(r, include_owner=False)
            handle = handles_by_uid.get(str(r.get("user_id") or ""))
            if handle:
                sanitized["player_handle"] = handle
            out.append(sanitized)
        return out, matched_profile

    def resolve_public_match(
        self,
        game_id: str,
        match_id: str,
        *,
        include_details: bool = True,
    ) -> tuple[str, dict[str, Any]] | None:
        """Resolve any playable match directly by match_id for open-book viewing."""
        game_id = validate_game_id(game_id)
        match_id = validate_match_id(match_id)
        rows = (
            self.supabase.table("coach_matches")
            .select(
                "user_id,match_id,game_id,map_id,mode,played_at,agent,has_replay,"
                "replay_sha256,analysis_status,study_summary_json,updated_at"
            )
            .eq("game_id", game_id)
            .eq("match_id", match_id)
            .eq("has_replay", True)
            .order("updated_at", desc=True)
            .limit(1)
            .execute()
            .data
            or []
        )
        if not rows:
            return None
        row = rows[0]
        owner_uid = str(row["user_id"])
        sanitized = _sanitize_match_row(row, include_owner=False)
        return owner_uid, self._hydrate_public_match(owner_uid, game_id, match_id, sanitized, include_details)

    def save_match_analysis(
        self,
        user_id: str,
        game_id: str,
        match_id: str,
        *,
        summary: dict[str, Any],
        fights: list[dict[str, Any]],
        utility_grades: list[dict[str, Any]],
    ) -> dict[str, Any]:
        """Persist extracted Fight Study clips, utility grades, and summary for one match."""
        game_id = validate_game_id(game_id)
        match_id = validate_match_id(match_id)
        now_iso = datetime.now(timezone.utc).isoformat()

        # Replace previous extracted clips/grades cleanly for idempotent re-analysis.
        (
            self.supabase.table("coach_fights")
            .delete()
            .eq("user_id", user_id)
            .eq("game_id", game_id)
            .eq("match_id", match_id)
            .execute()
        )
        for fight in fights:
            self.supabase.table("coach_fights").insert({
                "user_id": user_id,
                "game_id": game_id,
                "match_id": match_id,
                "fight_id": str(fight["fight_id"])[:64],
                "round_num": int(fight["round_num"]),
                "t_ms": int(fight["t_ms"]),
                "category": str(fight["category"])[:32],
                "metrics_json": dict(fight.get("metrics_json") or {}),
                "reel_tags": list(fight.get("reel_tags") or []),
            }).execute()

        (
            self.supabase.table("coach_utility_grades")
            .delete()
            .eq("user_id", user_id)
            .eq("game_id", game_id)
            .eq("match_id", match_id)
            .execute()
        )
        for grade in utility_grades:
            self.supabase.table("coach_utility_grades").insert({
                "user_id": user_id,
                "game_id": game_id,
                "match_id": match_id,
                "grade_id": str(grade["grade_id"])[:64],
                "round_num": int(grade["round_num"]),
                "ability": str(grade["ability"])[:64],
                "grade": str(grade["grade"])[:16],
                "better_throw_json": dict(grade.get("better_throw_json") or {}),
                "lesson_steps_json": list(grade.get("lesson_steps_json") or []),
            }).execute()

        patch: dict[str, Any] = {
            "analysis_status": "ready",
            "study_summary_json": dict(summary),
            "updated_at": now_iso,
        }
        if summary.get("map_id"):
            patch["map_id"] = str(summary["map_id"])[:64]
        if summary.get("focus_agent"):
            patch["agent"] = str(summary["focus_agent"])[:64]
        (
            self.supabase.table("coach_matches")
            .update(patch)
            .eq("user_id", user_id)
            .eq("game_id", game_id)
            .eq("match_id", match_id)
            .execute()
        )
        return {
            "game_id": game_id,
            "match_id": match_id,
            "analysis_status": "ready",
            "summary": summary,
            "fights_count": len(fights),
            "utility_grades_count": len(utility_grades),
        }

    def get_utility_grade(self, user_id: str, game_id: str, match_id: str, grade_id: str) -> dict[str, Any] | None:
        game_id = validate_game_id(game_id)
        match_id = validate_match_id(match_id)
        rows = (
            self.supabase.table("coach_utility_grades")
            .select("*")
            .eq("user_id", user_id)
            .eq("game_id", game_id)
            .eq("match_id", match_id)
            .eq("grade_id", grade_id)
            .limit(1)
            .execute()
            .data
            or []
        )
        return rows[0] if rows else None

    def cache_grade_alternative(
        self,
        user_id: str,
        game_id: str,
        match_id: str,
        grade_id: str,
        better_throw_json: dict[str, Any],
    ) -> None:
        game_id = validate_game_id(game_id)
        match_id = validate_match_id(match_id)
        (
            self.supabase.table("coach_utility_grades")
            .update({"better_throw_json": dict(better_throw_json)})
            .eq("user_id", user_id)
            .eq("game_id", game_id)
            .eq("match_id", match_id)
            .eq("grade_id", grade_id)
            .execute()
        )

    def list_playbooks(self, user_id: str, game_id: str = DEFAULT_GAME, *, map_id: str | None = None) -> list[dict[str, Any]]:
        game_id = validate_game_id(game_id)
        query = (
            self.supabase.table("coach_playbooks")
            .select("game_id,map_id,side,plan_json,saved_throws_json,updated_at")
            .eq("user_id", user_id)
            .eq("game_id", game_id)
        )
        if map_id is not None:
            query = query.eq("map_id", validate_map_id(map_id))
        return query.order("map_id").execute().data or []

    def upsert_playbook(
        self,
        user_id: str,
        game_id: str,
        map_id: str,
        side: str,
        *,
        plan_json: dict[str, Any],
        saved_throws_json: list[dict[str, Any]],
    ) -> dict[str, Any]:
        game_id = validate_game_id(game_id)
        map_id = validate_map_id(map_id)
        if side not in VALID_SIDES:
            raise ValueError(f"side must be one of {sorted(VALID_SIDES)}")
        row = {
            "user_id": user_id,
            "game_id": game_id,
            "map_id": map_id,
            "side": side,
            "plan_json": dict(plan_json),
            "saved_throws_json": list(saved_throws_json),
            "updated_at": datetime.now(timezone.utc).isoformat(),
        }
        (
            self.supabase.table("coach_playbooks")
            .upsert(row, on_conflict="user_id,game_id,map_id,side")
            .execute()
        )
        return row

    def get_cues(self, user_id: str, game_id: str = DEFAULT_GAME) -> dict[str, Any]:
        game_id = validate_game_id(game_id)
        rows = (
            self.supabase.table("coach_cues")
            .select("game_id,active_cues_json,readiness_log_json,receipts_json,updated_at")
            .eq("user_id", user_id)
            .eq("game_id", game_id)
            .limit(1)
            .execute()
            .data
            or []
        )
        if rows:
            return rows[0]
        return {
            "game_id": game_id,
            "active_cues_json": [],
            "readiness_log_json": [],
            "receipts_json": [],
        }

    def upsert_cues(
        self,
        user_id: str,
        game_id: str,
        *,
        active_cues: list[dict[str, Any]] | None = None,
        readiness_log: list[dict[str, Any]] | None = None,
        receipts: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        game_id = validate_game_id(game_id)
        existing = self.get_cues(user_id, game_id)
        row = {
            "user_id": user_id,
            "game_id": game_id,
            "active_cues_json": existing.get("active_cues_json", []) if active_cues is None else list(active_cues),
            "readiness_log_json": existing.get("readiness_log_json", []) if readiness_log is None else list(readiness_log),
            "receipts_json": existing.get("receipts_json", []) if receipts is None else list(receipts),
            "updated_at": datetime.now(timezone.utc).isoformat(),
        }
        (
            self.supabase.table("coach_cues")
            .upsert(row, on_conflict="user_id,game_id")
            .execute()
        )
        return row

    def list_practice_runs(self, user_id: str, game_id: str = DEFAULT_GAME, *, limit: int = 30) -> list[dict[str, Any]]:
        game_id = validate_game_id(game_id)
        limit = max(1, min(100, int(limit)))
        return (
            self.supabase.table("coach_practice_runs")
            .select("id,game_id,source,drill_type,score_json,played_at,created_at")
            .eq("user_id", user_id)
            .eq("game_id", game_id)
            .order("played_at", desc=True)
            .limit(limit)
            .execute()
            .data
            or []
        )

    def add_practice_run(
        self,
        user_id: str,
        game_id: str,
        *,
        source: str,
        drill_type: str,
        score_json: dict[str, Any],
        played_at: str | None = None,
    ) -> dict[str, Any]:
        game_id = validate_game_id(game_id)
        if source not in VALID_PRACTICE_SOURCES:
            raise ValueError(f"source must be one of {sorted(VALID_PRACTICE_SOURCES)}")
        cleaned_drill = (drill_type or "").strip()[:64]
        if not cleaned_drill:
            raise ValueError("drill_type is required")
        now_iso = datetime.now(timezone.utc).isoformat()
        row = {
            "id": str(uuid4()),
            "user_id": user_id,
            "game_id": game_id,
            "source": source,
            "drill_type": cleaned_drill,
            "score_json": dict(score_json),
            "played_at": played_at or now_iso,
            "created_at": now_iso,
        }
        self.supabase.table("coach_practice_runs").insert(row).execute()
        return row
