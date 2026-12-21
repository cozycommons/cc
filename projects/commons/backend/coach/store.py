"""Per-user Postgres CRUD store for Cozy Coach profiles, matches, playbooks, practice, and cues."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import hmac
import re
import secrets
from collections.abc import Callable
from typing import Any, TypeVar
from uuid import uuid4

from commons_account import profile as commons_profile

SHARE_SECRET_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
MAX_SHARE_TOKEN_LEN = 200
MAX_ACCOUNTS_PER_GAME = 12
MAX_NOTES_PER_MATCH = 80
STATS_WRITE_ATTEMPTS = 5
T = TypeVar("T")
VALID_NOTE_TAGS = frozenset({"note", "timing", "utility", "callout", "good"})
VALID_NOTE_MODES = frozenset({"round", "study", "lab"})


def _sanitize_review_note(
    raw: dict[str, Any],
    *,
    viewer_uid: str | None = None,
    owner_uid: str | None = None,
) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    note_id = str(raw.get("id") or "").strip()
    text = str(raw.get("text") or "").strip()
    if not note_id or not text:
        return None
    author_id = str(raw.get("author_id") or "")
    can_delete = bool(viewer_uid and (viewer_uid == author_id or (owner_uid and viewer_uid == owner_uid)))
    return {
        "id": note_id,
        "round_num": max(0, int(raw.get("round_num") or 0)),
        "t_sec": round(max(0.0, float(raw.get("t_sec") or 0.0)), 2),
        "mode": str(raw.get("mode") or "round") if str(raw.get("mode") or "round") in VALID_NOTE_MODES else "round",
        "tag": str(raw.get("tag") or "note") if str(raw.get("tag") or "note") in VALID_NOTE_TAGS else "note",
        "text": text[:500],
        "author_name": str(raw.get("author_name") or "Player")[:80],
        "author_username": str(raw.get("author_username") or "")[:40],
        "created_at": str(raw.get("created_at") or ""),
        "can_delete": can_delete,
    }


def _normalize_accounts(handle: str = "", raw_accounts: Any = None) -> list[dict[str, str]]:
    """Normalize a person's linked game accounts (deduplicated case-insensitively, capped to 12)."""
    out: list[dict[str, str]] = []
    seen: set[str] = set()

    def _add(raw_h: Any, raw_label: Any = "") -> None:
        h = str(raw_h or "").strip()[:80]
        if not h:
            return
        key = h.lower()
        if key in seen or len(out) >= MAX_ACCOUNTS_PER_GAME:
            return
        seen.add(key)
        lbl = str(raw_label or "").strip()[:24]
        out.append({"handle": h, "label": lbl})

    if isinstance(raw_accounts, list):
        for item in raw_accounts:
            if isinstance(item, str):
                _add(item, "")
            elif isinstance(item, dict):
                _add(item.get("handle"), item.get("label"))
        # Preserve legacy handle if caller updated only `handle` without listing it
        if handle and str(handle).strip().lower() not in seen:
            h = str(handle).strip()[:80]
            out.insert(0, {"handle": h, "label": "Main"})
            out = out[:MAX_ACCOUNTS_PER_GAME]
        return out

    if handle:
        _add(handle, "Main")
    return out


def _load_commons_identities(supabase, user_ids: list[str]) -> dict[str, dict[str, Any]]:
    """Fetch public Cozy Commons display names & avatars safely (no private emails/user_ids exposed)."""
    clean_ids = [str(uid) for uid in user_ids if uid]
    if not clean_ids:
        return {}
    try:
        return commons_profile.public_profiles(supabase, clean_ids) or {}
    except Exception:
        return {}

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


def is_match_public(row: dict[str, Any] | None) -> bool:
    """Return True unless the match is explicitly marked private in stats_json."""
    if not isinstance(row, dict):
        return False
    stats = row.get("stats_json") if isinstance(row.get("stats_json"), dict) else {}
    return str(stats.get("visibility") or "public").strip().lower() != "private"


def _sanitize_match_row(row: dict[str, Any], *, include_owner: bool = True) -> dict[str, Any]:
    out = dict(row) if include_owner else {k: row[k] for k in _PUBLIC_SHARED_MATCH_FIELDS if k in row}
    key = str(row.get("replay_object_key") or "")
    out.pop("replay_object_key", None)
    if upload := re.search(r"/([0-9a-f]{32})\.json\.gz$", key):
        out["public_id"] = f"{row['match_id']}~{upload[1]}"
    raw_stats = row.get("stats_json") if isinstance(row.get("stats_json"), dict) else {}
    raw_notes = raw_stats.get("review_notes") if isinstance(raw_stats.get("review_notes"), list) else []
    out["notes_count"] = len(raw_notes)
    if not include_owner:
        return out
    out["is_public"] = is_match_public(row)
    stats = dict(raw_stats)
    has_share = bool(stats.pop("share_secret", None))
    share_created_at = stats.pop("share_created_at", None)
    stats.pop("review_notes", None)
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
    validate_upload_id,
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
        commons_map = _load_commons_identities(self.supabase, [user_id])
        commons_info = commons_map.get(str(user_id)) or {}
        if rows:
            row = dict(rows[0])
            cue_settings = dict(row.get("cue_settings") or {})
            accounts = _normalize_accounts(str(row.get("handle") or ""), cue_settings.get("accounts"))
            row["accounts"] = accounts
            row["handle"] = accounts[0]["handle"] if accounts else str(row.get("handle") or "")
            if commons_info.get("display_name"):
                row["display_name"] = commons_info["display_name"]
            if commons_info.get("username"):
                row["username"] = commons_info["username"]
            if commons_info.get("avatar_url"):
                row["avatar_url"] = commons_info["avatar_url"]
            return row
        return {
            "user_id": user_id,
            "game_id": game_id,
            "handle": "",
            "accounts": [],
            "display_name": commons_info.get("display_name") or "",
            "username": commons_info.get("username") or "",
            "avatar_url": commons_info.get("avatar_url"),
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
        accounts: list[dict[str, Any]] | None = None,
        region: str = "",
        primary_role: str = "",
        primary_agents: list[str] | None = None,
        cue_settings: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        game_id = validate_game_id(game_id)
        merged_settings = dict(cue_settings or {})
        if accounts is not None:
            norm_accounts = _normalize_accounts("", accounts)
        else:
            # Preserve any existing linked accounts if caller only passed handle + cue_settings without accounts
            existing_raw = merged_settings.get("accounts")
            norm_accounts = _normalize_accounts(handle, existing_raw if isinstance(existing_raw, list) else None)
        merged_settings["accounts"] = norm_accounts
        primary_handle = norm_accounts[0]["handle"] if norm_accounts else handle.strip()[:80]
        row = {
            "user_id": user_id,
            "game_id": game_id,
            "handle": primary_handle,
            "region": region.strip()[:32],
            "primary_role": primary_role.strip()[:40],
            "primary_agents": list(primary_agents or []),
            "cue_settings": merged_settings,
            "updated_at": datetime.now(timezone.utc).isoformat(),
        }
        (
            self.supabase.table("coach_profiles")
            .upsert(row, on_conflict="user_id,game_id")
            .execute()
        )
        commons_info = _load_commons_identities(self.supabase, [user_id]).get(str(user_id)) or {}
        return {
            **row,
            "accounts": norm_accounts,
            "display_name": commons_info.get("display_name") or "",
            "username": commons_info.get("username") or "",
            "avatar_url": commons_info.get("avatar_url"),
        }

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
                "replay_object_key,replay_sha256,replay_bytes,replay_pinned,replay_uploaded_at,analysis_status,study_summary_json,updated_at"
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


        def share(stats: dict[str, Any]) -> tuple[str, str]:
            secret = str(stats.get("share_secret") or "")
            if rotate or not SHARE_SECRET_RE.fullmatch(secret):
                stats["share_secret"] = secrets.token_urlsafe(24)
                stats["share_created_at"] = datetime.now(timezone.utc).isoformat()
            return str(stats["share_secret"]), str(stats.get("share_created_at") or "")

        secret, created_at = self._change_stats(user_id, game_id, match_id, share)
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
        game_id = validate_game_id(game_id)
        match_id = validate_match_id(match_id)

        def revoke(stats: dict[str, Any]) -> None:
            stats.pop("share_secret", None)
            stats.pop("share_created_at", None)

        self._change_stats(user_id, game_id, match_id, revoke)
        return {"match_id": match_id, "game_id": game_id, "enabled": False}

    def set_match_visibility(
        self,
        user_id: str,
        game_id: str,
        match_id: str,
        *,
        public: bool,
    ) -> dict[str, Any]:
        game_id = validate_game_id(game_id)
        match_id = validate_match_id(match_id)
        self._change_stats(
            user_id, game_id, match_id, lambda stats: stats.update(visibility="public" if public else "private")
        )
        return {"match_id": match_id, "game_id": game_id, "is_public": bool(public)}

    def _change_stats(
        self, user_id: str, game_id: str, match_id: str, change: Callable[[dict[str, Any]], T]
    ) -> T:
        for _ in range(STATS_WRITE_ATTEMPTS):
            rows = (
                self.supabase.table("coach_matches")
                .select("stats_json,updated_at")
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
            before = dict(rows[0].get("stats_json") or {})
            stats = dict(before)
            result = change(stats)
            if stats == before:
                return result
            written = (
                self.supabase.table("coach_matches")
                .update({"stats_json": stats, "updated_at": datetime.now(timezone.utc).isoformat()})
                .eq("user_id", user_id)
                .eq("game_id", game_id)
                .eq("match_id", match_id)
                .eq("updated_at", rows[0]["updated_at"])
                .execute()
                .data
            )
            if written:
                return result
        raise RuntimeError("Match changed while saving")

    def resolve_shared_match(
        self,
        share_token: str,
        *,
        include_details: bool = True,
    ) -> tuple[str, dict[str, Any]] | None:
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
            fights = [
                {
                    "fight_id": f.get("fight_id"),
                    "round_num": f.get("round_num"),
                    "t_ms": f.get("t_ms"),
                    "category": f.get("category"),
                    "metrics_json": f.get("metrics_json") or {},
                    "reel_tags": f.get("reel_tags") or [],
                }
                for f in f_fut.result()
            ]
            grades = [
                {
                    "grade_id": g.get("grade_id"),
                    "round_num": g.get("round_num"),
                    "ability": g.get("ability"),
                    "grade": g.get("grade"),
                    "better_throw_json": g.get("better_throw_json") or {},
                    "lesson_steps_json": g.get("lesson_steps_json") or [],
                }
                for g in g_fut.result()
            ]

        return {**sanitized, "fights": fights, "utility_grades": grades}

    def list_public_matches(
        self,
        game_id: str = DEFAULT_GAME,
        *,
        limit: int = 30,
        player_handle: str | None = None,
    ) -> tuple[list[dict[str, Any]], dict[str, Any] | None, list[dict[str, Any]]]:
        """List recent playable replays and Cozy Commons people directory (optionally filtered by person name or any linked account)."""
        game_id = validate_game_id(game_id)
        limit = max(1, min(100, int(limit)))
        clean_query = str(player_handle or "").strip()

        query = (
            self.supabase.table("coach_matches")
            .select(
                "user_id,match_id,game_id,map_id,mode,played_at,agent,has_replay,"
                "replay_object_key,replay_sha256,analysis_status,study_summary_json,stats_json,updated_at"
            )
            .eq("game_id", game_id)
            .eq("has_replay", True)
        )
        if hasattr(query, "or_"):
            query = query.or_("stats_json->>visibility.is.null,stats_json->>visibility.neq.private")
        all_rows = (
            query.order("played_at", desc=True, nullsfirst=False)
            .order("updated_at", desc=True)
            .limit(max(limit, 100))
            .execute()
            .data
            or []
        )

        all_rows = [r for r in all_rows if is_match_public(r)]

        owner_ids = sorted({str(r.get("user_id") or "") for r in all_rows if r.get("user_id")})
        coach_by_uid: dict[str, dict[str, Any]] = {}
        if owner_ids:
            try:
                prof_rows = (
                    self.supabase.table("coach_profiles")
                    .select("user_id,handle,region,primary_role,primary_agents,cue_settings")
                    .eq("game_id", game_id)
                    .in_("user_id", owner_ids)
                    .execute()
                    .data
                    or []
                )
                for p in prof_rows:
                    uid = str(p.get("user_id") or "")
                    if uid:
                        coach_by_uid[uid] = p
            except Exception:
                coach_by_uid = {}

        commons_by_uid = _load_commons_identities(self.supabase, owner_ids)

        # Build public person profiles keyed by internal uid (never emitted in responses)
        person_by_uid: dict[str, dict[str, Any]] = {}
        counts_by_uid: dict[str, int] = {}
        latest_by_uid: dict[str, str] = {}
        for r in all_rows:
            uid = str(r.get("user_id") or "")
            if not uid:
                continue
            counts_by_uid[uid] = counts_by_uid.get(uid, 0) + 1
            if uid not in latest_by_uid:
                latest_by_uid[uid] = str(r.get("played_at") or r.get("updated_at") or "")

        for uid in owner_ids:
            cp = coach_by_uid.get(uid) or {}
            cm = commons_by_uid.get(uid) or {}
            cue_s = cp.get("cue_settings") if isinstance(cp.get("cue_settings"), dict) else {}
            accounts = _normalize_accounts(str(cp.get("handle") or ""), cue_s.get("accounts"))
            primary_handle = accounts[0]["handle"] if accounts else str(cp.get("handle") or "").strip()
            display_name = str(cm.get("display_name") or "").strip() or primary_handle or "Player"
            username = str(cm.get("username") or "").strip().lower()
            person_by_uid[uid] = {
                "display_name": display_name,
                "username": username,
                "avatar_url": cm.get("avatar_url"),
                "handle": primary_handle,
                "accounts": accounts,
                "region": str(cp.get("region") or ""),
                "primary_role": str(cp.get("primary_role") or ""),
                "primary_agents": list(cp.get("primary_agents") or []),
                "matches_count": counts_by_uid.get(uid, 0),
                "latest_played_at": latest_by_uid.get(uid) or None,
            }

        people = sorted(
            person_by_uid.values(),
            key=lambda p: (p.get("latest_played_at") or "", p.get("matches_count") or 0),
            reverse=True,
        )

        matched_uids: set[str] | None = None
        matched_profile: dict[str, Any] | None = None
        if clean_query:
            target = clean_query.lower()
            matched_uids = set()
            for uid, person in person_by_uid.items():
                if target.startswith("@"):
                    matches = bool(person["username"]) and person["username"] == target[1:]
                else:
                    matches = any(account["handle"].lower() == target for account in person["accounts"])
                if matches:
                    matched_uids.add(uid)
                    if matched_profile is None:
                        matched_profile = person
            if not matched_uids:
                return [], None, people

        out: list[dict[str, Any]] = []
        for r in all_rows:
            uid = str(r.get("user_id") or "")
            if matched_uids is not None and uid not in matched_uids:
                continue
            sanitized = _sanitize_match_row(r, include_owner=False)
            person = person_by_uid.get(uid)
            summary = sanitized.get("study_summary_json") if isinstance(sanitized.get("study_summary_json"), dict) else {}
            focus_name = str(summary.get("focus_name") or "").strip()
            if person:
                sanitized["player_name"] = person["display_name"]
                if person.get("username"):
                    sanitized["player_username"] = person["username"]
                if person.get("avatar_url"):
                    sanitized["player_avatar_url"] = person["avatar_url"]
                sanitized["player_handle"] = person["handle"]
            elif focus_name:
                sanitized["player_handle"] = focus_name
            out.append(sanitized)
            if len(out) >= limit:
                break
        return out, matched_profile, people

    def resolve_public_match(
        self,
        game_id: str,
        match_id: str,
        *,
        include_details: bool = True,
    ) -> tuple[str, dict[str, Any]] | None:
        """Resolve any playable match directly by match_id for open-book viewing."""
        game_id = validate_game_id(game_id)
        raw_id, separator, upload_id = match_id.partition("~")
        match_id = validate_match_id(raw_id)
        query = (
            self.supabase.table("coach_matches")
            .select(
                "user_id,match_id,game_id,map_id,mode,played_at,agent,has_replay,"
                "replay_object_key,replay_sha256,analysis_status,study_summary_json,stats_json,updated_at"
            )
            .eq("game_id", game_id)
            .eq("match_id", match_id)
        )
        if separator:
            query = query.like("replay_object_key", f"%/{validate_upload_id(upload_id)}.json.gz")
        rows = query.limit(2 if separator else 10).execute().data or []
        public_rows = [r for r in rows if r.get("has_replay") and is_match_public(r)]
        if len(public_rows) != 1:
            return None
        row = public_rows[0]
        owner_uid = str(row["user_id"])
        sanitized = _sanitize_match_row(row, include_owner=False)
        return owner_uid, self._hydrate_public_match(owner_uid, game_id, match_id, sanitized, include_details)

    def _resolve_match_row_for_notes(
        self,
        game_id: str,
        match_id: str,
        *,
        allow_private_for_uid: str | None = None,
        allow_private: bool = False,
    ) -> dict[str, Any] | None:
        game_id = validate_game_id(game_id)
        raw_id, separator, upload_id = match_id.partition("~")
        clean_match_id = validate_match_id(raw_id)
        query = (
            self.supabase.table("coach_matches")
            .select("user_id,match_id,game_id,has_replay,replay_object_key,stats_json")
            .eq("game_id", game_id)
            .eq("match_id", clean_match_id)
        )
        if separator:
            query = query.like("replay_object_key", f"%/{validate_upload_id(upload_id)}.json.gz")
        rows = query.limit(2 if separator else 10).execute().data or []
        visible = [
            r
            for r in rows
            if r.get("has_replay")
            and (
                allow_private
                or is_match_public(r)
                or (allow_private_for_uid is not None and str(r.get("user_id") or "") == str(allow_private_for_uid))
            )
        ]
        if len(visible) == 1:
            return visible[0]
        if len(visible) > 1 and not separator and allow_private_for_uid is not None:
            own = [r for r in visible if str(r.get("user_id") or "") == str(allow_private_for_uid)]
            if len(own) == 1:
                return own[0]
        return None

    def list_match_notes(
        self,
        game_id: str,
        match_id: str,
        *,
        viewer_uid: str | None = None,
        allow_private: bool = False,
    ) -> list[dict[str, Any]] | None:
        row = self._resolve_match_row_for_notes(
            game_id, match_id, allow_private_for_uid=viewer_uid, allow_private=allow_private
        )
        if row is None:
            return None
        owner_uid = str(row["user_id"])
        stats = row.get("stats_json") if isinstance(row.get("stats_json"), dict) else {}
        raw_notes = stats.get("review_notes") if isinstance(stats.get("review_notes"), list) else []
        notes = [
            n
            for item in raw_notes
            if (n := _sanitize_review_note(item, viewer_uid=viewer_uid, owner_uid=owner_uid)) is not None
        ]
        notes.sort(key=lambda n: (n["round_num"], n["t_sec"], n["created_at"]))
        return notes

    def add_match_note(
        self,
        game_id: str,
        match_id: str,
        author_uid: str,
        *,
        round_num: int,
        t_sec: float,
        mode: str = "round",
        tag: str = "note",
        text: str,
    ) -> tuple[dict[str, Any], list[dict[str, Any]]] | None:
        clean_text = str(text or "").strip()[:500]
        if not clean_text:
            raise ValueError("Note text is required")
        clean_tag = str(tag or "note").strip().lower()
        if clean_tag not in VALID_NOTE_TAGS:
            clean_tag = "note"
        clean_mode = str(mode or "round").strip().lower()
        if clean_mode not in VALID_NOTE_MODES:
            clean_mode = "round"
        row = self._resolve_match_row_for_notes(game_id, match_id, allow_private_for_uid=author_uid)
        if row is None:
            return None
        owner_uid = str(row["user_id"])
        real_match_id = str(row["match_id"])
        identities = _load_commons_identities(self.supabase, [author_uid])
        me = identities.get(str(author_uid)) or {}
        author_username = str(me.get("username") or "").strip().lower()[:40]
        author_name = str(me.get("display_name") or (f"@{author_username}" if author_username else "Player")).strip()[:80]

        now_iso = datetime.now(timezone.utc).isoformat()
        record = {
            "id": f"note-{uuid4().hex[:12]}",
            "round_num": max(0, int(round_num)),
            "t_sec": round(max(0.0, float(t_sec)), 2),
            "mode": clean_mode,
            "tag": clean_tag,
            "text": clean_text,
            "author_id": str(author_uid),
            "author_name": author_name,
            "author_username": author_username,
            "created_at": now_iso,
        }

        def append(stats: dict[str, Any]) -> list[Any]:
            notes = list(stats.get("review_notes") or [])
            if len(notes) >= MAX_NOTES_PER_MATCH:
                raise ValueError(f"Match already has the maximum of {MAX_NOTES_PER_MATCH} review notes")
            stats["review_notes"] = [*notes, record]
            return stats["review_notes"]

        raw_notes = self._change_stats(owner_uid, validate_game_id(game_id), real_match_id, append)
        sanitized = _sanitize_review_note(record, viewer_uid=author_uid, owner_uid=owner_uid)
        all_notes = [
            n
            for item in raw_notes
            if (n := _sanitize_review_note(item, viewer_uid=author_uid, owner_uid=owner_uid)) is not None
        ]
        all_notes.sort(key=lambda n: (n["round_num"], n["t_sec"], n["created_at"]))
        return sanitized, all_notes

    def delete_match_note(
        self,
        game_id: str,
        match_id: str,
        note_id: str,
        requester_uid: str,
    ) -> list[dict[str, Any]] | None:
        row = self._resolve_match_row_for_notes(game_id, match_id, allow_private_for_uid=requester_uid)
        if row is None:
            return None
        owner_uid = str(row["user_id"])
        real_match_id = str(row["match_id"])

        def remove(stats: dict[str, Any]) -> list[Any]:
            raw_notes = list(stats.get("review_notes") or [])
            target = next((n for n in raw_notes if isinstance(n, dict) and str(n.get("id") or "") == note_id), None)
            if target is None:
                raise LookupError("Review note not found")
            if str(requester_uid) != owner_uid and str(requester_uid) != str(target.get("author_id") or ""):
                raise PermissionError("Only the note author or replay owner can delete this note")
            stats["review_notes"] = [
                n for n in raw_notes if not (isinstance(n, dict) and str(n.get("id") or "") == note_id)
            ]
            return stats["review_notes"]

        remaining = self._change_stats(owner_uid, validate_game_id(game_id), real_match_id, remove)
        all_notes = [
            n
            for item in remaining
            if (n := _sanitize_review_note(item, viewer_uid=requester_uid, owner_uid=owner_uid)) is not None
        ]
        all_notes.sort(key=lambda n: (n["round_num"], n["t_sec"], n["created_at"]))
        return all_notes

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
