"""Cozy Commons Halo Waiting Room & Dedicated Server orchestrator.

Keeps lobby roster, ready state, map/gametype/bot settings, and match lifecycle
inside Cozy Commons so players never have to touch Halo's 2001 Xbox networking
menus. When the host clicks Start Match, this router configures a free headless
`halo --server` container (one match each) via its HTTP control API and hands every signed-in
player a personal `/arcade/w/{ticket}/?play=1&join=<64-hex>#profile=wp.<jwt>`
launch URL for simultaneous direct-into-match launch and join-in-progress.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from itertools import zip_longest
import logging
import os
import re
import secrets
import threading
import time
from typing import Any, Literal

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from commons_account.routes import current_user
from .ephemeral_cache import EphemeralAssetCache, shared_ephemeral_cache
from .origin import public_origin
from .package_store import PackageStore
from .store import Store
from .web_profiles import issue_launch_ticket, issue_profile_token

log = logging.getLogger(__name__)

ROOM_CODE_RE = re.compile(r"^[a-z0-9][a-z0-9-]{3,31}$")
INVITE_HEX_RE = re.compile(r"([0-9a-f]{64})\s*$", re.IGNORECASE)

ALLOWED_MAPS = {
    "bloodgulch": "Blood Gulch",
    "hangemhigh": "Hang 'Em High",
    "sidewinder": "Sidewinder",
    "beavercreek": "Battle Creek",
    "chillout": "Chill Out",
    "damnation": "Damnation",
    "prisoner": "Prisoner",
    "wizard": "Wizard",
    "longest": "Longest",
    "ratrace": "Rat Race",
    "boardingaction": "Boarding Action",
    "carousel": "Derelict",
    "putput": "Chiron TL-34",
}

CAMPAIGN_MISSIONS = {
    "a10": "The Pillar of Autumn",
    "a30": "Halo",
    "a50": "The Truth and Reconciliation",
    "b30": "The Silent Cartographer",
    "b40": "Assault on the Control Room",
    "c10": "343 Guilty Spark",
    "c20": "The Library",
    "c40": "Two Betrayals",
    "d20": "Keyes",
    "d40": "The Maw",
}

ALLOWED_GAMETYPES = {
    "slayer": "Slayer",
    "team_slayer": "Team Slayer",
    "ctf": "Capture the Flag",
    "oddball": "Oddball",
    "king": "King of the Hill",
}

COOP_GAMETYPE = "coop"
COOP_GAMETYPE_LABEL = "Campaign Co-op"

COOP_DIFFICULTIES = {
    "easy": "Easy",
    "normal": "Normal",
    "heroic": "Heroic",
    "legendary": "Legendary",
}

GAMETYPE_SERVER_ENTRY = {
    "slayer": "slayer",
    "team_slayer": "slayer+teams=1",
    "ctf": "ctf",
    "oddball": "oddball",
    "king": "king",
    "coop": "coop",
}


def _map_label(map_name: str) -> str:
    return ALLOWED_MAPS.get(map_name) or CAMPAIGN_MISSIONS.get(map_name) or map_name


def _gametype_label(gametype: str) -> str:
    return COOP_GAMETYPE_LABEL if gametype == COOP_GAMETYPE else ALLOWED_GAMETYPES.get(gametype, gametype)


def _difficulty_label(difficulty: str) -> str:
    return COOP_DIFFICULTIES.get(difficulty, difficulty)

ALLOWED_BOT_SKILLS = ("recruit", "easy", "normal", "heroic", "veteran", "legendary")
ALLOWED_BOT_TEAMS = ("even", "against")

MAX_ROOMS = 40
MAX_MEMBERS_PER_ROOM = 16
MAX_SERVER_BOTS = 24
FIRST_BOT_MACHINE = 97
ROOM_IDLE_TTL_SECONDS = 30 * 60
ROOM_IN_PROGRESS_TTL_SECONDS = 4 * 3600
MEMBER_STALE_SECONDS = 180
STATUS_CACHE_TTL_SECONDS = 2.5
MIN_HUMAN_SLOTS_RESERVED = 4
LOBBY_SECONDS = 3
POSTGAME_SECONDS = 10
EMPTY_MATCH_GRACE_SECONDS = 180
EMPTY_MATCH_RELEASE_SECONDS = 60
START_HOLD_SECONDS = 45

router = APIRouter(prefix="/halo", tags=["arcade-halo"])


@dataclass
class HaloMember:
    user_id: str
    name: str
    avatar_url: str | None = None
    ready: bool = False
    local_players: int = 1
    joined_at: float = field(default_factory=time.time)
    last_seen_at: float = field(default_factory=time.time)


@dataclass
class HaloRoom:
    code: str
    host_user_id: str
    map_name: str = "bloodgulch"
    gametype: str = "slayer"
    difficulty: str = "normal"
    bots_count: int = 6
    bots_skill: str = "normal"
    bots_teams: str = "even"
    phone_aim_help: bool = True
    status: str = "waiting"  # waiting | in_progress
    match_seq: int = 0
    server: int = 0
    server_invite: str | None = None
    starting_until: float = 0.0
    empty_since: float | None = None
    started_at: float | None = None
    created_at: float = field(default_factory=time.time)
    touched_at: float = field(default_factory=time.time)
    members: dict[str, HaloMember] = field(default_factory=dict)


class DedicatedServerClient:
    """HTTP control client for the internal headless `halo --server` container."""

    def __init__(
        self,
        base_url: str | None = None,
        password: str | None = None,
        wake_url: str | None = None,
        timeout: float = 6.0,
    ):
        self.base_url = (base_url if base_url is not None else os.environ.get("HALO_DEDICATED_URL", "")).strip().rstrip("/")
        self.password = password if password is not None else os.environ.get("HALO_DEDICATED_PASSWORD", "").strip()
        self.wake_url = (wake_url if wake_url is not None else os.environ.get("HALO_DEDICATED_WAKE_URL", "")).strip()
        self.timeout = timeout
        self.status_cache_ttl = STATUS_CACHE_TTL_SECONDS
        self._lock = threading.Lock()
        self._session: httpx.Client | None = None
        self._csrf: str = ""
        self._status_cache: tuple[float, dict[str, Any]] | None = None
        self._last_prewarm_at: float = 0.0

    @property
    def configured(self) -> bool:
        return bool(self.base_url and self.password)

    def _client(self) -> httpx.Client:
        # Talk directly to the local/internal container without outbound egress proxy interference.
        return httpx.Client(base_url=self.base_url, timeout=self.timeout, trust_env=False)

    def _reset_session_locked(self) -> None:
        if self._session is not None:
            try:
                self._session.close()
            except Exception:
                pass
            self._session = None
        self._csrf = ""

    def _ensure_session_locked(self) -> tuple[httpx.Client, str]:
        if self._session is None:
            self._session = self._client()
            self._csrf = ""
        if not self._csrf:
            self._csrf = self._login(self._session)
        return self._session, self._csrf

    def _wake_container(self) -> None:
        if not self.wake_url:
            return
        with httpx.Client(timeout=15.0, trust_env=False) as wake_client:
            resp = wake_client.post(self.wake_url, headers={"X-Wake-Token": self.password})
            resp.raise_for_status()

    def prewarm_async(self, *, debounce_s: float = 20.0) -> bool:
        """Fire-and-forget wake when a player opens a Halo lobby so Start Match feels instant."""
        if not self.configured or not self.wake_url:
            return False
        now = time.monotonic()
        with self._lock:
            if self._status_cache is not None:
                cached_at, cached_payload = self._status_cache
                if now - cached_at < self.status_cache_ttl and cached_payload.get("online"):
                    return False
            if now - self._last_prewarm_at < debounce_s:
                return False
            self._last_prewarm_at = now

        def _bg() -> None:
            try:
                st = self.status()
                if not st.get("online"):
                    self._wake_container()
                    with self._lock:
                        self._status_cache = None
            except Exception:
                pass

        threading.Thread(target=_bg, name="halo-prewarm", daemon=True).start()
        return True

    def _ensure_awake(self, max_wait_s: float = 18.0) -> None:
        """If the dedicated server is scaled to zero, wake it and wait until its invite is ready."""
        if not self.wake_url:
            return
        with self._lock:
            self._status_cache = None
        st = self.status()
        if st.get("online") and st.get("invite"):
            try:
                self._wake_container()
            except httpx.HTTPError as exc:
                log.warning("Halo match server may stop while players load: %s", exc)
            return
        self._wake_container()
        deadline = time.monotonic() + max_wait_s
        while time.monotonic() < deadline:
            time.sleep(0.8)
            with self._lock:
                self._status_cache = None
            st = self.status()
            if st.get("online") and st.get("invite"):
                return
        raise RuntimeError("Halo dedicated server woke up but did not become ready in time")

    def _login(self, client: httpx.Client) -> str:
        resp = client.post("/api/login", json={"password": self.password}, headers={"Origin": self.base_url})
        resp.raise_for_status()
        data = resp.json()
        if not data.get("ok"):
            raise RuntimeError(data.get("error", {}).get("message") or "Dedicated server login failed")
        return str(data.get("csrf") or "")

    def _request_with_reauth_locked(self, method: str, path: str, **kwargs: Any) -> httpx.Response:
        extra_headers = kwargs.pop("headers", None) or {}
        for attempt in range(2):
            client, csrf = self._ensure_session_locked()
            headers = dict(extra_headers)
            if method != "GET":
                headers.setdefault("Origin", self.base_url)
                if csrf:
                    headers.setdefault("X-CSRF-Token", csrf)
            try:
                resp = client.request(method, path, headers=headers, **kwargs)
            except httpx.HTTPError:
                self._reset_session_locked()
                if attempt == 1:
                    raise
                continue
            if resp.status_code in (401, 403) and attempt == 0:
                self._reset_session_locked()
                continue
            return resp
        raise RuntimeError("Halo dedicated server session failed")

    def status(self, *, force: bool = False) -> dict[str, Any]:
        if not self.configured:
            return {"configured": False, "online": False}
        now = time.monotonic()
        with self._lock:
            if not force and self._status_cache is not None:
                cached_at, cached_payload = self._status_cache
                if now - cached_at < self.status_cache_ttl:
                    return dict(cached_payload)
            try:
                resp = self._request_with_reauth_locked("GET", "/api/status")
                resp.raise_for_status()
                data = resp.json()
                invite_raw = (data.get("listing") or {}).get("invite") or ""
                m = INVITE_HEX_RE.search(invite_raw)
                payload = {
                    "configured": True,
                    "online": bool(data.get("ok")),
                    "state": data.get("state"),
                    "map": data.get("map") or "",
                    "gametype": data.get("gametype") or "",
                    "players": int(data.get("players") or 0),
                    "machines": data.get("machines"),
                    "max_players": int(data.get("max_players") or 16),
                    "tick_ms_avg": round(float(data.get("tick_ms_avg") or 0.0), 2),
                    "invite": m.group(1).lower() if m else None,
                }
            except (httpx.HTTPError, RuntimeError, ValueError):
                self._reset_session_locked()
                payload = {"configured": True, "online": False, "standby": bool(self.wake_url)}
            self._status_cache = (time.monotonic(), payload)
            return dict(payload)

    def start_match(
        self,
        *,
        map_name: str,
        gametype: str,
        bots_count: int,
        bots_skill: str,
        bots_teams: str,
        difficulty: str = "normal",
        max_players: int = 16,
        clear_players: bool = False,
    ) -> dict[str, Any]:
        if not self.configured:
            raise HTTPException(503, "Halo dedicated server is not configured on this environment yet.")
        is_coop = gametype == COOP_GAMETYPE
        entry = f"{map_name}:{GAMETYPE_SERVER_ENTRY[gametype]}"
        effective_bots = 0 if is_coop else max(0, min(MAX_SERVER_BOTS, int(bots_count)))
        target_max_players = max(16, min(32, int(max_players)))
        try:
            self._ensure_awake()
            with self._lock:
                if clear_players:
                    self._clear_players_locked()
                if is_coop:
                    cmds = [
                        "sv_set server.min_players 1",
                        f"sv_set server.lobby_seconds {LOBBY_SECONDS}",
                        f"sv_set server.postgame_seconds {POSTGAME_SECONDS}",
                        f"sv_rotation_set {entry}",
                        f"sv_set server.coop_difficulty {difficulty}",
                        "sv_set bots.count 0",
                    ]
                else:
                    cmds = [
                        "sv_set server.min_players 1",
                        f"sv_set server.lobby_seconds {LOBBY_SECONDS}",
                        f"sv_set server.postgame_seconds {POSTGAME_SECONDS}",
                        f"sv_rotation_set {entry}",
                        f"sv_set bots.count {effective_bots}",
                        f"sv_set bots.skill {bots_skill}",
                        f"sv_set bots.teams {bots_teams}",
                    ]
                    if target_max_players > 16:
                        cmds.append(f"sv_set server.max_players {target_max_players}")
                cmds.append(f"sv_map {entry}")
                for cmd in cmds:
                    r = self._request_with_reauth_locked("POST", "/api/command", json={"line": cmd})
                    # Older stock servers ignore unknown bots.* settings cleanly; sv_map must succeed.
                    if cmd.startswith("sv_map") and r.status_code >= 400:
                        raise RuntimeError("Failed to select map on Halo dedicated server")
                st_resp = self._request_with_reauth_locked("GET", "/api/status")
                st_resp.raise_for_status()
                st = st_resp.json()
                invite_raw = (st.get("listing") or {}).get("invite") or ""
                m = INVITE_HEX_RE.search(invite_raw)
                if not m:
                    raise RuntimeError("Dedicated server did not expose an active join invite yet")
                invite_hex = m.group(1).lower()
                cached = {
                    "configured": True,
                    "online": True,
                    "state": st.get("state"),
                    "map": st.get("map") or map_name,
                    "gametype": st.get("gametype") or gametype,
                    "players": int(st.get("players") or 0),
                    "max_players": int(st.get("max_players") or 16),
                    "tick_ms_avg": round(float(st.get("tick_ms_avg") or 0.0), 2),
                    "invite": invite_hex,
                }
                self._status_cache = (time.monotonic(), cached)
                return {
                    "invite": invite_hex,
                    "state": st.get("state"),
                    "tick_ms_avg": cached["tick_ms_avg"],
                    "players": cached["players"],
                }
        except HTTPException:
            raise
        except (httpx.HTTPError, RuntimeError, ValueError) as exc:
            with self._lock:
                self._reset_session_locked()
                self._status_cache = None
            raise HTTPException(502, f"Halo dedicated server could not start the match: {exc}") from None


    def _clear_players_locked(self) -> None:
        resp = self._request_with_reauth_locked("GET", "/api/players")
        resp.raise_for_status()
        for player in resp.json().get("players") or []:
            if player["machine"] < FIRST_BOT_MACHINE:
                self._request_with_reauth_locked("POST", "/api/command", json={"line": f"sv_kick {int(player['slot'])}"})

    def end_match(self) -> None:
        """Show the scores and start no further round until the next start_match."""
        with self._lock:
            for line in ("sv_set server.min_players 16", "sv_end_game"):
                self._request_with_reauth_locked("POST", "/api/command", json={"line": line})


def dedicated_servers() -> list[DedicatedServerClient]:
    """One client per comma-separated HALO_DEDICATED_URL, woken by the HALO_DEDICATED_WAKE_URL in the same place."""
    urls, wake_urls = (
        [url.strip() for url in os.environ.get(name, "").split(",")] for name in ("HALO_DEDICATED_URL", "HALO_DEDICATED_WAKE_URL")
    )
    return [DedicatedServerClient(url, wake_url=wake) for url, wake in zip_longest(urls, wake_urls[: len(urls)], fillvalue="")]


class HaloRoomHub:
    def __init__(self, *, idle_ttl_s: float = ROOM_IDLE_TTL_SECONDS, in_progress_ttl_s: float = ROOM_IN_PROGRESS_TTL_SECONDS):
        self._lock = threading.Lock()
        self._rooms: dict[str, HaloRoom] = {}
        self._last_room_on: dict[int, str] = {}
        self.starts: dict[str, asyncio.Task[dict[str, Any]]] = {}
        self.server_count = 1
        self.idle_ttl_s = idle_ttl_s
        self.in_progress_ttl_s = in_progress_ttl_s

    def _sweep_locked(self, now: float) -> None:
        for code in list(self._rooms):
            room = self._rooms[code]
            ttl = self.in_progress_ttl_s if room.status == "in_progress" else self.idle_ttl_s
            if room.touched_at < now - ttl:
                del self._rooms[code]
        member_cutoff = now - MEMBER_STALE_SECONDS
        for room in self._rooms.values():
            if room.status == "waiting":
                stale_ids = [uid for uid, m in room.members.items() if m.last_seen_at < member_cutoff]
                for uid in stale_ids:
                    if len(room.members) > 1:
                        del room.members[uid]
                if room.host_user_id not in room.members and room.members:
                    room.host_user_id = next(iter(room.members))

    def _rooms_by_server_locked(self, now: float, *, exclude_code: str) -> dict[int, HaloRoom]:
        return {
            room.server: room
            for room in self._rooms.values()
            if room.code != exclude_code and (room.status == "in_progress" or room.starting_until > now)
        }

    def _busy_room_locked(self, *, exclude_code: str) -> HaloRoom | None:
        taken = self._rooms_by_server_locked(time.time(), exclude_code=exclude_code)
        return next(iter(taken.values())) if len(taken) >= self.server_count else None

    @staticmethod
    def _release_locked(room: HaloRoom) -> None:
        room.status = "waiting"
        room.empty_since = None

    def sync_server_liveness(self, statuses: list[dict[str, Any]], *, viewed_code: str = "") -> None:
        """Keep matches with players in them alive, and free the server of a match everyone has left.

        A server that sleeps or has restarted has nobody in it. The room being viewed keeps its match for a
        moment even then, so a guest who comes back can still start it again.
        """
        now = time.time()
        with self._lock:
            self._sweep_locked(now)
            for room in self._rooms.values():
                status = statuses[room.server] if room.server < len(statuses) else {}
                restarted = bool(status.get("online") and status.get("invite") and status["invite"] != room.server_invite)
                played = bool(status.get("online") and not restarted and status.get("machines") != 0)
                if room.status != "in_progress":
                    if played and room.server_invite and self._last_room_on.get(room.server) == room.code:
                        if room.server not in self._rooms_by_server_locked(now, exclude_code=room.code):
                            room.status = "in_progress"
                    continue
                if played:
                    room.empty_since = None
                    room.touched_at = now
                elif now - (room.started_at or now) > EMPTY_MATCH_GRACE_SECONDS:
                    room.empty_since = room.empty_since or now
                    if (restarted and room.code != viewed_code) or now - room.empty_since >= EMPTY_MATCH_RELEASE_SECONDS:
                        self._release_locked(room)

    def _serialize_room(self, room: HaloRoom, *, viewer_user_id: str | None = None) -> dict[str, Any]:
        members = sorted(room.members.values(), key=lambda m: (m.user_id != room.host_user_id, m.joined_at))
        return {
            "code": room.code,
            "host_user_id": room.host_user_id,
            "is_host": viewer_user_id == room.host_user_id,
            "status": room.status,
            "match_seq": room.match_seq,
            "started_at": room.started_at,
            "settings": {
                "map": room.map_name,
                "map_label": _map_label(room.map_name),
                "gametype": room.gametype,
                "gametype_label": _gametype_label(room.gametype),
                "difficulty": room.difficulty,
                "difficulty_label": _difficulty_label(room.difficulty),
                "bots_count": 0 if room.gametype == COOP_GAMETYPE else room.bots_count,
                "bots_skill": room.bots_skill,
                "bots_teams": room.bots_teams,
                "phone_aim_help": room.phone_aim_help,
            },
            "member_count": len(members),
            "total_human_players": sum(max(1, min(4, m.local_players)) for m in members),
            "members": [
                {
                    "user_id": m.user_id,
                    "name": m.name,
                    "avatar_url": m.avatar_url,
                    "ready": m.ready,
                    "local_players": max(1, min(4, m.local_players)),
                    "is_host": m.user_id == room.host_user_id,
                }
                for m in members
            ],
            "has_invite": bool(room.server_invite),
            "server_busy_room": (
                other.code if (other := self._busy_room_locked(exclude_code=room.code)) is not None else None
            ),
        }

    def list_rooms(self, *, viewer_user_id: str | None = None) -> list[dict[str, Any]]:
        now = time.time()
        with self._lock:
            self._sweep_locked(now)
            rooms = sorted(self._rooms.values(), key=lambda r: r.touched_at, reverse=True)
            return [self._serialize_room(r, viewer_user_id=viewer_user_id) for r in rooms]

    def create_room(
        self,
        *,
        user_id: str,
        name: str,
        avatar_url: str | None = None,
        map_name: str = "bloodgulch",
        gametype: str = "slayer",
        difficulty: str = "normal",
        bots_count: int = 6,
        bots_skill: str = "normal",
        bots_teams: str = "even",
        phone_aim_help: bool = True,
        local_players: int = 1,
    ) -> dict[str, Any]:
        now = time.time()
        with self._lock:
            self._sweep_locked(now)
            if len(self._rooms) >= MAX_ROOMS:
                raise HTTPException(429, "Too many active Halo rooms right now.")
            prefix = map_name[:5]
            code = f"{prefix}-{secrets.token_hex(3)}"
            room = HaloRoom(
                code=code,
                host_user_id=user_id,
                map_name=map_name,
                gametype=gametype,
                difficulty=difficulty,
                bots_count=bots_count,
                bots_skill=bots_skill,
                bots_teams=bots_teams,
                phone_aim_help=phone_aim_help,
                created_at=now,
                touched_at=now,
            )
            room.members[user_id] = HaloMember(
                user_id=user_id,
                name=name or "Spartan",
                avatar_url=avatar_url,
                ready=True,
                local_players=max(1, min(4, int(local_players))),
                joined_at=now,
                last_seen_at=now,
            )
            self._rooms[code] = room
            return self._serialize_room(room, viewer_user_id=user_id)

    def join_or_heartbeat(self, code: str, *, user_id: str, name: str, avatar_url: str | None = None) -> tuple[dict[str, Any], str | None]:
        now = time.time()
        with self._lock:
            self._sweep_locked(now)
            room = self._rooms.get(code)
            if room is None:
                raise HTTPException(404, "Halo room not found or expired.")
            member = room.members.get(user_id)
            if member is None:
                if len(room.members) >= MAX_MEMBERS_PER_ROOM:
                    raise HTTPException(409, "This Halo room is full.")
                room.members[user_id] = HaloMember(
                    user_id=user_id,
                    name=name or "Spartan",
                    avatar_url=avatar_url,
                    ready=False,
                    joined_at=now,
                    last_seen_at=now,
                )
            else:
                member.name = name or member.name
                if avatar_url:
                    member.avatar_url = avatar_url
                member.last_seen_at = now
            room.touched_at = now
            return self._serialize_room(room, viewer_user_id=user_id), room.server_invite

    def update_settings(
        self,
        code: str,
        *,
        user_id: str,
        map_name: str | None = None,
        gametype: str | None = None,
        difficulty: str | None = None,
        bots_count: int | None = None,
        bots_skill: str | None = None,
        bots_teams: str | None = None,
        phone_aim_help: bool | None = None,
    ) -> dict[str, Any]:
        now = time.time()
        with self._lock:
            self._sweep_locked(now)
            room = self._rooms.get(code)
            if room is None:
                raise HTTPException(404, "Halo room not found.")
            if room.host_user_id != user_id:
                raise HTTPException(403, "Only the room host can change match settings.")
            next_gametype = gametype if gametype is not None else room.gametype
            if map_name is None:
                if next_gametype == COOP_GAMETYPE and room.map_name not in CAMPAIGN_MISSIONS:
                    next_map = "a10"
                elif next_gametype != COOP_GAMETYPE and room.map_name not in ALLOWED_MAPS:
                    next_map = "bloodgulch"
                else:
                    next_map = room.map_name
            else:
                next_map = map_name
            next_difficulty = difficulty if difficulty is not None else room.difficulty
            _validate_room_settings(next_map, next_gametype, next_difficulty)
            room.map_name = next_map
            room.gametype = next_gametype
            room.difficulty = next_difficulty
            if bots_count is not None:
                room.bots_count = bots_count
            if bots_skill is not None:
                room.bots_skill = bots_skill
            if bots_teams is not None:
                room.bots_teams = bots_teams
            if phone_aim_help is not None:
                room.phone_aim_help = phone_aim_help
            room.touched_at = now
            return self._serialize_room(room, viewer_user_id=user_id)

    def set_ready(
        self,
        code: str,
        *,
        user_id: str,
        ready: bool | None = None,
        local_players: int | None = None,
    ) -> dict[str, Any]:
        now = time.time()
        with self._lock:
            self._sweep_locked(now)
            room = self._rooms.get(code)
            if room is None:
                raise HTTPException(404, "Halo room not found.")
            member = room.members.get(user_id)
            if member is None:
                raise HTTPException(403, "Join the room first.")
            if ready is not None:
                member.ready = ready
            if local_players is not None:
                member.local_players = max(1, min(4, int(local_players)))
            member.last_seen_at = now
            room.touched_at = now
            return self._serialize_room(room, viewer_user_id=user_id)

    def _room_to_start_locked(self, code: str, *, user_id: str, allow_any_member: bool) -> HaloRoom:
        room = self._rooms.get(code)
        if room is None:
            raise HTTPException(404, "Halo room not found.")
        if not allow_any_member and room.host_user_id != user_id:
            raise HTTPException(403, "Only the room host can start the match.")
        if allow_any_member and user_id not in room.members:
            raise HTTPException(403, "Join the room first.")
        return room

    def view_for_start(self, code: str, *, user_id: str, allow_any_member: bool = False) -> dict[str, Any]:
        with self._lock:
            room = self._room_to_start_locked(code, user_id=user_id, allow_any_member=allow_any_member)
            return self._serialize_room(room, viewer_user_id=user_id)

    def get_for_start(
        self,
        code: str,
        *,
        user_id: str,
        statuses: list[dict[str, Any]],
        allow_any_member: bool = False,
    ) -> dict[str, Any]:
        now = time.time()
        with self._lock:
            self._sweep_locked(now)
            room = self._room_to_start_locked(code, user_id=user_id, allow_any_member=allow_any_member)
            taken = self._rooms_by_server_locked(now, exclude_code=code)
            if len(taken) >= len(statuses):
                for index, other in taken.items():
                    status = statuses[index] if index < len(statuses) else {}
                    gone = not status.get("online") or (status.get("invite") and status["invite"] != other.server_invite)
                    if other.status == "in_progress" and gone:
                        self._release_locked(other)
                taken = self._rooms_by_server_locked(now, exclude_code=code)
            free = [index for index in range(len(statuses)) if index not in taken]
            if not free:
                other = next(iter(taken.values()))
                other_map = _map_label(other.map_name)
                raise HTTPException(
                    409,
                    f"Every Halo match server is busy. Room {other.code} is playing {other_map}. Join it or wait for a match to finish.",
                )
            if room.status != "in_progress" or room.server not in free:
                room.server = next((index for index in free if statuses[index].get("online")), free[0])
            room.starting_until = now + START_HOLD_SECONDS
            if room.gametype == COOP_GAMETYPE:
                return {
                    "map_name": room.map_name,
                    "gametype": room.gametype,
                    "difficulty": room.difficulty,
                    "bots_count": 0,
                    "bots_skill": room.bots_skill,
                    "bots_teams": room.bots_teams,
                    "server": room.server,
                    "clear_players": self._last_room_on.get(room.server) != room.code,
                }
            total_humans = sum(max(1, min(4, m.local_players)) for m in room.members.values())
            reserved_humans = max(MIN_HUMAN_SLOTS_RESERVED, total_humans + 2)
            base_cap = int(statuses[room.server].get("max_players") or 16)
            desired_cap = max(base_cap, min(32, room.bots_count + reserved_humans)) if (room.bots_count > 12 or total_humans > 12) else base_cap
            max_bots_for_room = max(0, min(MAX_SERVER_BOTS, desired_cap - reserved_humans))
            effective_bots = min(room.bots_count, max_bots_for_room)
            cfg = {
                "map_name": room.map_name,
                "gametype": room.gametype,
                "bots_count": effective_bots,
                "bots_skill": room.bots_skill,
                "bots_teams": room.bots_teams,
                "server": room.server,
                "clear_players": self._last_room_on.get(room.server) != room.code,
            }
            if desired_cap > 16:
                cfg["max_players"] = desired_cap
            return cfg

    def start_failed(self, code: str) -> None:
        with self._lock:
            if room := self._rooms.get(code):
                room.starting_until = 0.0

    def mark_started(self, code: str, *, user_id: str, invite: str, bump_seq: bool = True) -> dict[str, Any]:
        now = time.time()
        with self._lock:
            room = self._rooms.get(code)
            if room is None:
                raise HTTPException(404, "Halo room not found.")
            room.status = "in_progress"
            room.server_invite = invite
            room.starting_until = 0.0
            room.empty_since = None
            self._last_room_on[room.server] = room.code
            if bump_seq:
                room.match_seq += 1
            room.started_at = now
            room.touched_at = now
            return self._serialize_room(room, viewer_user_id=user_id)

    def _room_to_end_locked(self, code: str, *, user_id: str) -> HaloRoom:
        room = self._rooms.get(code)
        if room is None:
            raise HTTPException(404, "Halo room not found.")
        if room.host_user_id != user_id:
            raise HTTPException(403, "Only the room host can return the room to waiting.")
        return room

    def view_for_end(self, code: str, *, user_id: str) -> None:
        with self._lock:
            self._room_to_end_locked(code, user_id=user_id)

    def mark_waiting(self, code: str, *, user_id: str) -> dict[str, Any]:
        now = time.time()
        with self._lock:
            room = self._room_to_end_locked(code, user_id=user_id)
            self._release_locked(room)
            room.server_invite = None
            room.touched_at = now
            return self._serialize_room(room, viewer_user_id=user_id)

    def playing(self) -> bool:
        with self._lock:
            return any(room.status == "in_progress" for room in self._rooms.values())

    def next_server(self, code: str) -> int:
        """The server of the room's match, or the one its next match would take."""
        with self._lock:
            room = self._rooms.get(code)
            if room is not None and room.status == "in_progress":
                return min(room.server, self.server_count - 1)
            taken = self._rooms_by_server_locked(time.time(), exclude_code=code)
            return next((index for index in range(self.server_count) if index not in taken), 0)

    def server_to_end(self, code: str, *, user_id: str) -> int | None:
        with self._lock:
            room = self._rooms.get(code)
            return room.server if room is not None and room.status == "in_progress" and room.host_user_id == user_id else None

    def leave(self, code: str, *, user_id: str) -> dict[str, Any]:
        now = time.time()
        with self._lock:
            room = self._rooms.get(code)
            if room is None:
                return {"left": True, "closed": True}
            room.members.pop(user_id, None)
            if not room.members:
                del self._rooms[code]
                return {"left": True, "closed": True}
            if room.host_user_id == user_id:
                room.host_user_id = next(iter(room.members))
            room.touched_at = now
            return {"left": True, "closed": False}


_SHARED_HUB = HaloRoomHub()
_SHARED_SERVERS = dedicated_servers()


def halo_servers(request: Request) -> list[DedicatedServerClient]:
    existing = getattr(request.app.state, "arcade_halo_servers", None)
    return existing if existing is not None else _SHARED_SERVERS


def halo_hub(request: Request) -> HaloRoomHub:
    existing = getattr(request.app.state, "arcade_halo_rooms", None)
    hub = existing if existing is not None else _SHARED_HUB
    hub.server_count = len(halo_servers(request))
    return hub


def _statuses(servers: list[DedicatedServerClient]) -> list[dict[str, Any]]:
    return [server.status() for server in servers]


async def _start_on_server(
    request: Request, hub: HaloRoomHub, servers: list[DedicatedServerClient], code: str, cfg: dict[str, Any]
) -> dict[str, Any]:
    cache: EphemeralAssetCache | None = getattr(request.app.state, "arcade_ephemeral_cache", None)
    if cache is None:
        cache = shared_ephemeral_cache()
    cache.touch("halo-ce", f"{cfg['map_name']}.map")
    server = servers[cfg.pop("server")]
    try:
        return await run_in_threadpool(server.start_match, **cfg)
    except BaseException:
        hub.start_failed(code)
        raise


async def _start_room(
    request: Request,
    hub: HaloRoomHub,
    servers: list[DedicatedServerClient],
    code: str,
    *,
    user_id: str,
    statuses: list[dict[str, Any]],
    rejoin: bool = False,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Start the room's match, or wait for the start that is already under way: a server takes up to 18 s to wake,
    and a second start in that time would restart the match under the first player."""
    hub.view_for_start(code, user_id=user_id, allow_any_member=rejoin)
    task = hub.starts.get(code)
    if task is None:
        cfg = hub.get_for_start(code, user_id=user_id, statuses=statuses, allow_any_member=rejoin)

        async def start() -> dict[str, Any]:
            started = await _start_on_server(request, hub, servers, code, dict(cfg))
            hub.mark_started(code, user_id=user_id, invite=started["invite"], bump_seq=not rejoin)
            return {
                **started,
                "map_name": cfg["map_name"],
                "gametype": cfg["gametype"],
                "difficulty": cfg.get("difficulty", "normal"),
            }

        task = hub.starts[code] = asyncio.create_task(start())
        task.add_done_callback(lambda _: hub.starts.pop(code, None))
    started = await asyncio.shield(task)
    return hub.view_for_start(code, user_id=user_id, allow_any_member=True), started


def _store(request: Request) -> Store:
    return Store(request.app.state.mcp_supabase)


def _packages(request: Request) -> PackageStore:
    return request.app.state.arcade_packages


def _couch_players(room: dict[str, Any], user_id: str) -> int:
    return next((m["local_players"] for m in room["members"] if m["user_id"] == user_id), 1)


def _member_launch_url(
    request: Request,
    user_id: str,
    display_name: str,
    invite: str | None,
    lobby_code: str | None = None,
    map_name: str | None = None,
    couch_players: int = 1,
    phone_aim_help: bool = True,
    gametype: str = "slayer",
    difficulty: str = "normal",
) -> str | None:
    if not invite:
        return None
    bundle = _packages(request).current()
    if bundle is None or (bundle.game("halo-ce") or {}).get("kind") != "web_bundle":
        return None
    ticket = issue_launch_ticket(user_id, "halo-ce", bundle.digest)
    profile_tok = issue_profile_token(user_id, "halo-ce", display_name=display_name)
    base = public_origin(request)
    lobby_qs = f"&lobby={lobby_code}" if lobby_code and ROOM_CODE_RE.fullmatch(lobby_code) else ""
    if gametype == COOP_GAMETYPE:
        mission_qs = f"&mission={map_name}" if map_name and map_name in CAMPAIGN_MISSIONS else ""
        diff_qs = f"&difficulty={difficulty}" if difficulty in COOP_DIFFICULTIES else ""
        map_qs = f"&mode=campaign{mission_qs}{diff_qs}"
    else:
        map_qs = f"&map={map_name}" if map_name and map_name in ALLOWED_MAPS else ""
    couch_qs = f"&couch={couch_players}" if couch_players > 1 else ""
    aim_qs = "" if phone_aim_help else "&aimhelp=off"
    return f"{base}/arcade/w/{ticket['ticket']}/?play=1&join={invite}{lobby_qs}{map_qs}{couch_qs}{aim_qs}#profile={profile_tok['token']}"


class CreateHaloRoomRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    map: str | None = Field(default=None)
    gametype: str = Field(default="slayer")
    difficulty: str = Field(default="normal")
    bots_count: int = Field(default=6, ge=0, le=MAX_SERVER_BOTS)
    bots_skill: Literal["recruit", "easy", "normal", "heroic", "veteran", "legendary"] = "normal"
    bots_teams: Literal["even", "against"] = "even"
    phone_aim_help: bool = True
    local_players: int = Field(default=1, ge=1, le=4)


class UpdateHaloRoomRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    map: str | None = None
    gametype: str | None = None
    difficulty: str | None = None
    bots_count: int | None = Field(default=None, ge=0, le=MAX_SERVER_BOTS)
    bots_skill: Literal["recruit", "easy", "normal", "heroic", "veteran", "legendary"] | None = None
    bots_teams: Literal["even", "against"] | None = None
    phone_aim_help: bool | None = None


class ReadyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ready: bool | None = None
    local_players: int | None = Field(default=None, ge=1, le=4)


def _validate_room_settings(map_name: str | None, gametype: str | None, difficulty: str | None = None) -> None:
    if gametype is not None and gametype != COOP_GAMETYPE and gametype not in ALLOWED_GAMETYPES:
        raise HTTPException(400, "Unknown Halo gametype.")
    if difficulty is not None and difficulty not in COOP_DIFFICULTIES:
        raise HTTPException(400, "Unknown Halo campaign difficulty.")
    if map_name is not None:
        if gametype == COOP_GAMETYPE:
            if map_name not in CAMPAIGN_MISSIONS:
                raise HTTPException(400, "Unknown Halo campaign mission.")
        elif map_name not in ALLOWED_MAPS:
            raise HTTPException(400, "Unknown Halo multiplayer map.")


@router.get("/meta")
async def halo_meta(
    request: Request,
    _user=Depends(current_user),
    servers: list[DedicatedServerClient] = Depends(halo_servers),
):
    srv = await run_in_threadpool(servers[0].status)
    return {
        "maps": [{"id": k, "label": v} for k, v in ALLOWED_MAPS.items()],
        "missions": [{"id": k, "label": v} for k, v in CAMPAIGN_MISSIONS.items()],
        "gametypes": [{"id": k, "label": v} for k, v in ALLOWED_GAMETYPES.items()],
        "coop_difficulties": [{"id": k, "label": v} for k, v in COOP_DIFFICULTIES.items()],
        "bot_skills": list(ALLOWED_BOT_SKILLS),
        "bot_teams": list(ALLOWED_BOT_TEAMS),
        "max_bots": MAX_SERVER_BOTS,
        "server": {k: v for k, v in srv.items() if k != "invite"},
    }


@router.get("/rooms")
def list_halo_rooms(
    request: Request,
    user=Depends(current_user),
    hub: HaloRoomHub = Depends(halo_hub),
    servers: list[DedicatedServerClient] = Depends(halo_servers),
):
    if hub.playing():
        hub.sync_server_liveness(_statuses(servers))
    return {"rooms": hub.list_rooms(viewer_user_id=str(user.id))}


@router.post("/rooms")
def create_halo_room(
    payload: CreateHaloRoomRequest | None = None,
    user=Depends(current_user),
    state: Store = Depends(_store),
    hub: HaloRoomHub = Depends(halo_hub),
    servers: list[DedicatedServerClient] = Depends(halo_servers),
):
    req = payload or CreateHaloRoomRequest()
    resolved_map = req.map if req.map is not None else ("a10" if req.gametype == COOP_GAMETYPE else "bloodgulch")
    _validate_room_settings(resolved_map, req.gametype, req.difficulty)
    display_name = state.display_name(str(user.id)) or "Spartan"
    room = hub.create_room(
        user_id=str(user.id),
        name=display_name,
        map_name=resolved_map,
        gametype=req.gametype,
        difficulty=req.difficulty,
        bots_count=req.bots_count,
        bots_skill=req.bots_skill,
        bots_teams=req.bots_teams,
        phone_aim_help=req.phone_aim_help,
        local_players=req.local_players,
    )
    servers[hub.next_server(room["code"])].prewarm_async()
    return room


@router.get("/rooms/{code}")
async def get_halo_room(
    code: str,
    request: Request,
    user=Depends(current_user),
    state: Store = Depends(_store),
    hub: HaloRoomHub = Depends(halo_hub),
    servers: list[DedicatedServerClient] = Depends(halo_servers),
):
    if not ROOM_CODE_RE.fullmatch(code):
        raise HTTPException(404, "Halo room not found.")
    display_name = await run_in_threadpool(state.display_name, str(user.id))
    statuses = await run_in_threadpool(_statuses, servers)
    hub.sync_server_liveness(statuses, viewed_code=code)
    index = hub.next_server(code)
    srv = statuses[index]
    if not srv.get("online"):
        await run_in_threadpool(servers[index].prewarm_async)
    room, invite = hub.join_or_heartbeat(code, user_id=str(user.id), name=display_name or "Spartan")
    srv_invite = srv.get("invite")
    invite_live = bool(invite and srv.get("online") and (not srv_invite or srv_invite == invite))
    launch_url = None
    if room["status"] == "in_progress" and invite_live:
        launch_url = _member_launch_url(
            request,
            str(user.id),
            display_name or "Spartan",
            invite,
            lobby_code=code,
            map_name=room["settings"]["map"],
            couch_players=_couch_players(room, str(user.id)),
            phone_aim_help=room["settings"]["phone_aim_help"],
            gametype=room["settings"]["gametype"],
            difficulty=room["settings"]["difficulty"],
        )
    return {
        **room,
        "launch_url": launch_url,
        "needs_relaunch": bool(room["status"] == "in_progress" and not invite_live),
        "server": {k: v for k, v in srv.items() if k != "invite"},
    }


@router.patch("/rooms/{code}")
def update_halo_room(
    code: str,
    payload: UpdateHaloRoomRequest,
    user=Depends(current_user),
    hub: HaloRoomHub = Depends(halo_hub),
):
    if not ROOM_CODE_RE.fullmatch(code):
        raise HTTPException(404, "Halo room not found.")
    return hub.update_settings(
        code,
        user_id=str(user.id),
        map_name=payload.map,
        gametype=payload.gametype,
        difficulty=payload.difficulty,
        bots_count=payload.bots_count,
        bots_skill=payload.bots_skill,
        bots_teams=payload.bots_teams,
        phone_aim_help=payload.phone_aim_help,
    )


@router.post("/rooms/{code}/ready")
def ready_halo_room(
    code: str,
    payload: ReadyRequest,
    user=Depends(current_user),
    hub: HaloRoomHub = Depends(halo_hub),
):
    if not ROOM_CODE_RE.fullmatch(code):
        raise HTTPException(404, "Halo room not found.")
    return hub.set_ready(code, user_id=str(user.id), ready=payload.ready, local_players=payload.local_players)


@router.post("/rooms/{code}/start")
async def start_halo_match(
    code: str,
    request: Request,
    user=Depends(current_user),
    state: Store = Depends(_store),
    hub: HaloRoomHub = Depends(halo_hub),
    servers: list[DedicatedServerClient] = Depends(halo_servers),
):
    if not ROOM_CODE_RE.fullmatch(code):
        raise HTTPException(404, "Halo room not found.")
    statuses = await run_in_threadpool(_statuses, servers)
    hub.sync_server_liveness(statuses)
    room, started = await _start_room(request, hub, servers, code, user_id=str(user.id), statuses=statuses)
    display_name = await run_in_threadpool(state.display_name, str(user.id))
    launch_url = _member_launch_url(
        request,
        str(user.id),
        display_name or "Spartan",
        started["invite"],
        lobby_code=code,
        map_name=started["map_name"],
        couch_players=_couch_players(room, str(user.id)),
        phone_aim_help=room["settings"]["phone_aim_help"],
        gametype=started["gametype"],
        difficulty=started["difficulty"],
    )
    return {
        **room,
        "launch_url": launch_url,
        "needs_relaunch": False,
        "server": {k: v for k, v in started.items() if k not in ("invite", "map_name", "gametype", "difficulty")},
    }


@router.post("/rooms/{code}/join")
async def join_halo_match(
    code: str,
    request: Request,
    user=Depends(current_user),
    state: Store = Depends(_store),
    hub: HaloRoomHub = Depends(halo_hub),
    servers: list[DedicatedServerClient] = Depends(halo_servers),
):
    """Ensure the room's match is live (waking/restarting if idled out) and return a personal launch URL."""
    if not ROOM_CODE_RE.fullmatch(code):
        raise HTTPException(404, "Halo room not found.")
    display_name = await run_in_threadpool(state.display_name, str(user.id))
    room, invite = hub.join_or_heartbeat(code, user_id=str(user.id), name=display_name or "Spartan")
    if room["status"] != "in_progress":
        raise HTTPException(409, "This Halo room has not started a match yet.")
    statuses = await run_in_threadpool(_statuses, servers)
    srv = statuses[hub.next_server(code)]
    srv_invite = srv.get("invite")
    if srv.get("online") and invite and (not srv_invite or srv_invite == invite):
        launch_url = _member_launch_url(
            request,
            str(user.id),
            display_name or "Spartan",
            invite,
            lobby_code=code,
            map_name=room["settings"]["map"],
            couch_players=_couch_players(room, str(user.id)),
            phone_aim_help=room["settings"]["phone_aim_help"],
            gametype=room["settings"]["gametype"],
            difficulty=room["settings"]["difficulty"],
        )
        return {
            **room,
            "launch_url": launch_url,
            "needs_relaunch": False,
            "server": {k: v for k, v in srv.items() if k != "invite"},
        }
    updated, started = await _start_room(
        request, hub, servers, code, user_id=str(user.id), statuses=statuses, rejoin=True
    )
    launch_url = _member_launch_url(
        request,
        str(user.id),
        display_name or "Spartan",
        started["invite"],
        lobby_code=code,
        map_name=started["map_name"],
        couch_players=_couch_players(updated, str(user.id)),
        phone_aim_help=updated["settings"]["phone_aim_help"],
        gametype=started["gametype"],
        difficulty=started["difficulty"],
    )
    return {
        **updated,
        "launch_url": launch_url,
        "needs_relaunch": False,
        "server": {k: v for k, v in started.items() if k not in ("invite", "map_name", "gametype", "difficulty")},
    }


@router.post("/rooms/{code}/end")
async def end_halo_match(
    code: str,
    user=Depends(current_user),
    hub: HaloRoomHub = Depends(halo_hub),
    servers: list[DedicatedServerClient] = Depends(halo_servers),
):
    if not ROOM_CODE_RE.fullmatch(code):
        raise HTTPException(404, "Halo room not found.")
    hub.view_for_end(code, user_id=str(user.id))
    if (starting := hub.starts.get(code)) is not None:
        await asyncio.wait([starting])
    in_use = hub.server_to_end(code, user_id=str(user.id))
    if in_use is not None:
        try:
            await run_in_threadpool(servers[in_use].end_match)
        except (httpx.HTTPError, RuntimeError, ValueError) as exc:
            log.warning("Halo match server %d did not end the match of %s: %s", in_use, code, exc)
    return hub.mark_waiting(code, user_id=str(user.id))


@router.post("/rooms/{code}/leave")
def leave_halo_room(
    code: str,
    user=Depends(current_user),
    hub: HaloRoomHub = Depends(halo_hub),
):
    if not ROOM_CODE_RE.fullmatch(code):
        raise HTTPException(404, "Halo room not found.")
    return hub.leave(code, user_id=str(user.id))
