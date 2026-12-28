"""Server-owned Arcade state in the Commons database, created by release migrations."""
from collections.abc import Callable
import hashlib
import secrets
import threading
import time
from typing import Any
from uuid import uuid4
import weakref

from postgrest.exceptions import APIError
from supabase import Client

from commons_account.profile import own_profile
from .controls import DEFAULT_PAD, SPRINT

# `controls` holds bindings per game id; a game without one uses controls.default_binding().
KIDS_DEFAULTS = {"hidden_ids": [], "hold_to_exit": True, "muted": False, "preset": "all"}
DEFAULTS = {"das_ms": 200, "arr_ms": 35, "controls": {},
            "sound": True, "opponent_level": 0, "frame_rate": 60, "nickname": "",
            "kids": dict(KIDS_DEFAULTS)}
DEFAULT_XML = "<UserSettings><CurDas>9001</CurDas><CurArr>9007</CurArr></UserSettings>"

def upgrade(settings: dict) -> dict:
    """Profiles saved before per-game controls kept Sprint's extra keys in `keys`."""
    keys = settings.pop("keys", None)
    if keys is not None and SPRINT not in settings["controls"]:
        settings["controls"] = {**settings["controls"], SPRINT: {"keys": keys, "pad": dict(DEFAULT_PAD)}}
    kids = settings.get("kids")
    settings["kids"] = {**KIDS_DEFAULTS, **(kids if isinstance(kids, dict) else {})}
    return settings

class NameTaken(Exception):
    pass


class MatchLimit(Exception):
    pass


class MatchRefused(Exception):
    pass


MATCH_FIELDS = "id,game,mode,map,started_at,ended_at,result,score,kills,deaths,extras,room,room_players,reported_by"

_USER_LOCKS_GUARD = threading.Lock()
_CLIENT_USER_LOCKS: weakref.WeakKeyDictionary[Any, dict[str, threading.RLock]] = weakref.WeakKeyDictionary()
_FALLBACK_USER_LOCKS: dict[tuple[int, str], threading.RLock] = {}
_MUTATION_LISTENERS: list[Callable[[Any], None]] = []


def register_mutation_listener(listener: Callable[[Any], None]) -> None:
    if listener not in _MUTATION_LISTENERS:
        _MUTATION_LISTENERS.append(listener)


def _notify_mutated(store_obj: Any) -> None:
    for listener in _MUTATION_LISTENERS:
        try:
            listener(store_obj)
        except Exception:
            pass


class Store:
    def __init__(self, client: Client):
        self.client = client

    def user_lock(self, user_id: str) -> threading.RLock:
        """Per-(client, user_id) reentrant lock serializing profile read-modify-write."""
        uid = str(user_id)
        with _USER_LOCKS_GUARD:
            if self.client is not None:
                try:
                    by_user = _CLIENT_USER_LOCKS.get(self.client)
                    if by_user is None:
                        by_user = {}
                        _CLIENT_USER_LOCKS[self.client] = by_user
                    lock = by_user.get(uid)
                    if lock is None:
                        lock = threading.RLock()
                        by_user[uid] = lock
                    return lock
                except TypeError:
                    pass
            key = (id(self.client), uid)
            lock = _FALLBACK_USER_LOCKS.get(key)
            if lock is None:
                lock = threading.RLock()
                _FALLBACK_USER_LOCKS[key] = lock
            return lock

    def profile(self, user_id: str) -> dict:
        def read():
            return (self.client.table("arcade_profiles").select("settings,legacy_settings,avatar,nickname,legacy_launch_name")
                    .eq("user_id", user_id).limit(1).execute().data)
        rows = read()
        if not rows:
            try:
                self.client.table("arcade_profiles").insert({"user_id": user_id}).execute()
            except APIError as error:
                if error.code != "23505":
                    raise
            rows = read()
        row = rows[0]
        # `avatar` is the movie's tile (NULL until the player picks one).
        nickname = row["nickname"] or ""
        settings = upgrade({**DEFAULTS, **row["settings"], "nickname": nickname})
        return {"settings": settings, "legacy_settings": row["legacy_settings"], "avatar": row["avatar"],
                "nickname": nickname, "legacy_launch_name": row["legacy_launch_name"]}

    def profile_readonly(self, user_id: str) -> dict:
        """Read `arcade_profiles` without inserting a row when the user has never opened Arcade."""
        rows = (self.client.table("arcade_profiles")
                .select("settings,legacy_settings,avatar,nickname,legacy_launch_name")
                .eq("user_id", user_id).limit(1).execute().data)
        if not rows:
            settings = upgrade({**DEFAULTS, "nickname": ""})
            return {"settings": settings, "legacy_settings": DEFAULT_XML, "avatar": None,
                    "nickname": "", "legacy_launch_name": None}
        row = rows[0]
        raw_settings = row.get("settings") if isinstance(row.get("settings"), dict) else {}
        nickname = row.get("nickname") or ""
        settings = upgrade({**DEFAULTS, **raw_settings, "nickname": nickname})
        return {"settings": settings, "legacy_settings": row.get("legacy_settings"),
                "avatar": row.get("avatar"), "nickname": nickname,
                "legacy_launch_name": row.get("legacy_launch_name")}

    def commons_profile(self, user_id: str) -> dict | None:
        """Read only public member identity columns from `commons_profiles`."""
        rows = (self.client.table("commons_profiles")
                .select("user_id,display_name,username")
                .eq("user_id", user_id).limit(1).execute().data)
        if not rows:
            return None
        row = rows[0]
        return {
            "user_id": row.get("user_id"),
            "display_name": row.get("display_name"),
            "username": row.get("username"),
        }

    def head_to_head_between(self, user_id: str, opponent_id: str) -> dict | None:
        """Read the pairwise Tetris Battle head-to-head record from `user_id`'s perspective."""
        if not user_id or not opponent_id or user_id == opponent_id:
            return None
        rows = (self.client.table("arcade_head_to_head")
                .select("wins,losses,draws,last_played_at")
                .eq("user_id", user_id).eq("opponent_id", opponent_id)
                .limit(1).execute().data)
        if not rows:
            return None
        row = rows[0]
        return {
            "wins": int(row.get("wins") or 0),
            "losses": int(row.get("losses") or 0),
            "draws": int(row.get("draws") or 0),
            "last_played_at": row.get("last_played_at"),
        }

    def display_name(self, user_id: str) -> str | None:
        """The name other players see: the nickname, or the real name when it is not shared with anyone."""
        return self.client.rpc("arcade_own_name", {"p_user_id": user_id}).execute().data

    def set_nickname(self, user_id: str, nickname: str) -> str:
        with self.user_lock(user_id):
            try:
                result = self.client.rpc("arcade_set_nickname", {
                    "p_user_id": user_id, "p_nickname": nickname,
                }).execute().data or ""
            except APIError as error:
                if error.code == "P0001":
                    raise NameTaken from None
                raise
        _notify_mutated(self)
        return result

    def member(self, user) -> dict:
        """How a hosted game server should know this person, with a Commons profile made on first use."""
        own_profile(self.client, user)
        return self.members(str(user.id))[0]

    def members(self, user_id: str | None = None) -> list[dict]:
        return self.client.rpc("arcade_members", {"p_user_id": user_id}).execute().data

    def save_profile(self, user_id: str, settings: dict, legacy_settings: str | None = None,
                     avatar: str | None = None, nickname: str | None = None):
        # Only set_nickname changes the name. The copy in settings is for a rollback to the release before 0116.
        with self.user_lock(user_id):
            effective_nickname = self.profile(user_id)["settings"]["nickname"] if nickname is None else nickname
            changes = {"settings": {**settings, "nickname": effective_nickname}}
            if legacy_settings is not None:
                changes["legacy_settings"] = legacy_settings
            if avatar is not None:
                changes["avatar"] = avatar or None
            self.client.table("arcade_profiles").update(changes).eq("user_id", user_id).execute()
        _notify_mutated(self)

    def merge_profile_settings(
        self,
        user_id: str,
        patch: dict[str, Any] | Callable[[dict[str, Any]], dict[str, Any]],
        *,
        avatar: str | None = None,
    ) -> dict[str, Any]:
        """Atomically read-modify-write `arcade_profiles.settings` under the per-user lock."""
        with self.user_lock(user_id):
            profile = self.profile(user_id)
            saved = dict(profile["settings"])
            nickname = saved.get("nickname", "")
            updates = patch(saved) if callable(patch) else dict(patch)
            merged = {**saved, **updates, "nickname": nickname}
            self.save_profile(user_id, merged, avatar=avatar, nickname=nickname)
            effective_avatar = profile.get("avatar") if avatar is None else (avatar or None)
            return {**profile, "settings": merged, "avatar": effective_avatar}

    def player_state(self, user_id: str) -> dict:
        self.profile(user_id)
        rows = (self.client.table("arcade_profiles").select("player_state,state_updated_at")
                .eq("user_id", user_id).limit(1).execute().data)
        row = rows[0] if rows else {}
        doc = row.get("player_state")
        return {"state": doc if isinstance(doc, dict) and doc else None,
                "updated_at": int(row.get("state_updated_at") or 0)}

    def save_player_state(self, user_id: str, player_state: dict, updated_at: int) -> int:
        self.profile(user_id)
        stamp = max(0, int(updated_at))
        (self.client.table("arcade_profiles")
         .update({"player_state": player_state, "state_updated_at": stamp})
         .eq("user_id", user_id).execute())
        return stamp

    def launch(self, user_id: str, game: str = "sprint", package_digest: str | None = None) -> dict:
        """A six-hour capability for one game, pinned to the package version it launched with."""
        token = secrets.token_urlsafe(32)
        session_id = str(uuid4())
        self.client.table("arcade_sessions").insert({
            "id": session_id, "user_id": user_id, "token_hash": hashlib.sha256(token.encode()).hexdigest(),
            "expires_at": int(time.time()) + 6 * 3600, "game": game, "package_digest": package_digest,
        }).execute()
        return {"id": session_id, "token": token}

    def session(self, token: str) -> dict | None:
        rows = (self.client.table("arcade_sessions").select("id,user_id,current_run,game,package_digest")
                .eq("token_hash", hashlib.sha256(token.encode()).hexdigest())
                .gt("expires_at", int(time.time())).limit(1).execute().data)
        return rows[0] if rows else None

    def start_run(self, session: dict) -> str:
        try:
            return self.client.rpc("arcade_start_run", {
                "p_session_id": session["id"], "p_user_id": session["user_id"],
            }).execute().data
        except APIError as error:
            if error.code == "P0001":
                raise ValueError("Game session unavailable") from None
            raise

    def save_run(self, session: dict, metrics: dict, record: str | None = None):
        try:
            self.client.rpc("arcade_save_run", {
                "p_session_id": session["id"], "p_user_id": session["user_id"],
                "p_metrics": metrics, "p_record": record,
            }).execute()
        except APIError as error:
            if error.code == "P0001":
                raise ValueError("Game run unavailable") from None
            raise
        _notify_mutated(self)

    def start_shell_run(self, session: dict, game: str) -> str:
        try:
            return self.client.rpc("arcade_start_shell_run", {
                "p_session_id": session["id"], "p_user_id": session["user_id"], "p_game": game,
            }).execute().data
        except APIError as error:
            if error.code == "P0001":
                raise ValueError("Game session unavailable") from None
            raise

    def save_shell_record(self, session: dict, run_id: str, game: str, metrics: dict, record: str) -> bool:
        try:
            saved = self.client.rpc("arcade_save_shell_record", {
                "p_session_id": session["id"], "p_user_id": session["user_id"],
                "p_run_id": run_id, "p_game": game, "p_metrics": metrics, "p_record": record,
            }).execute().data
        except APIError as error:
            if error.code == "P0001":
                raise ValueError("Game run unavailable") from None
            raise
        _notify_mutated(self)
        return saved

    def runs(self, user_id: str, game: str | None = None, *, finished_only: bool = False) -> list[dict]:
        # has_record is generated from record, so the replay XML never leaves the database here.
        query = self.client.table("arcade_runs").select("id,game,started_at,metrics,has_record")
        if game:
            query = query.eq("game", game)
        if finished_only:
            query = query.eq("has_record", True)
        rows = (query.eq("user_id", user_id).order("started_at", desc=True).order("id", desc=True)
                .limit(30).execute().data)
        # Replay XML stays on the server; history only needs whether a record exists.
        return [{"id": row["id"], "game": row["game"], "started_at": row["started_at"], "metrics": row["metrics"],
                 "complete": row["has_record"]} for row in rows]

    def standing(self, user_id: str, game: str) -> dict | None:
        """The player's standing in one game, kept current by arcade_save_run; None before any record."""
        rows = (self.client.table("arcade_standings")
                .select("runs_recorded,best_time_ms,best_score,best_level,rank,half_stars")
                .eq("user_id", user_id).eq("game", game).limit(1).execute().data)
        return rows[0] if rows else None

    def record_match(self, user_id: str, opponent_id: str, outcome: str):
        self.client.rpc("arcade_record_match", {
            "p_user_id": user_id, "p_opponent_id": opponent_id, "p_outcome": outcome,
        }).execute()

    def record_room_match(self, match_id: str, first: str, second: str, outcome: str) -> bool:
        """Counts a live-room match, unless this match id was counted before. True when this call did."""
        return bool(self.client.rpc("arcade_record_room_match", {
            "p_match_id": match_id, "p_first_user": first, "p_second_user": second, "p_outcome": outcome,
        }).execute().data)

    def leaderboard(self, game: str, user_id: str, friends: bool, limit: int) -> list[dict]:
        return self.client.rpc("arcade_leaderboard", {
            "p_game": game, "p_user_id": user_id, "p_friends": friends, "p_limit": limit,
        }).execute().data

    def rivals(self, user_id: str, limit: int) -> list[dict]:
        return self.client.rpc("arcade_rivals", {"p_user_id": user_id, "p_limit": limit}).execute().data

    def player_directory(self) -> list[dict]:
        """Active Arcade players (with at least one saved match or Tetris run), aggregated in Postgres."""
        return self.client.rpc("arcade_player_directory", {}).execute().data or []

    def tetris_totals(self, user_id: str) -> dict:
        """All-time Tetris run totals and total rival wins across every rival, aggregated in Postgres."""
        return self.client.rpc("arcade_tetris_totals", {"p_user_id": user_id}).execute().data or {}

    def standings(self, user_id: str) -> dict[str, dict]:
        rows = (self.client.table("arcade_standings")
                .select("game,runs_recorded,best_time_ms,best_score,best_level,rank,half_stars")
                .eq("user_id", user_id).execute().data)
        return {row.pop("game"): row for row in rows}

    def save_match(self, user_id: str, match_id: str, match: dict, daily_limit: int) -> dict:
        try:
            saved = self.client.rpc("arcade_save_match", {
                "p_user_id": user_id, "p_id": match_id, "p_match": match, "p_daily_limit": daily_limit,
            }).execute().data
        except APIError as error:
            # A refused row's error text holds the row, so it must not reach the logs.
            if str(error.code)[:2] in ("22", "23"):
                raise MatchRefused from None
            if error.code != "P0001":
                raise
            if "limit" in (error.message or ""):
                raise MatchLimit from None
            raise ValueError("Match belongs to another game") from None
        _notify_mutated(self)
        return saved

    def matches(self, user_id: str, game: str | None, limit: int) -> list[dict]:
        query = self.client.table("arcade_match_results").select(MATCH_FIELDS).eq("user_id", user_id)
        if game:
            query = query.eq("game", game)
        return query.order("ended_at", desc=True).order("id").limit(limit).execute().data

    def daily_scores(self, game: str, day: int, since: str) -> list[dict]:
        """Finished battles of that day's battle, most points first."""
        return (self.client.table("arcade_match_results").select("user_id,score,kills,result")
                .eq("game", game).eq("extras->>daily", str(day)).gte("ended_at", since)
                .not_.is_("result", "null").not_.is_("score", "null")
                .order("score", desc=True).order("ended_at").limit(1000).execute().data)

    def player_name(self, user_id: str) -> str:
        return self.client.rpc("arcade_player_name", {"p_user_id": user_id}).execute().data

    def match_bests(self, user_id: str, game: str) -> list[dict]:
        return (self.client.rpc("arcade_match_bests", {"p_user_id": user_id, "p_game": game})
                .select(MATCH_FIELDS).execute().data)

    def match_totals(self, user_id: str, best_of: tuple[str, ...] = ()) -> list[dict]:
        return self.client.rpc("arcade_match_totals", {"p_user_id": user_id, "p_best_of": list(best_of)}).execute().data
