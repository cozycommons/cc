"""Cozy Commons Halo Waiting Room & Dedicated Server orchestrator.

Keeps lobby roster, ready state, map/gametype/bot settings, and match lifecycle
inside Cozy Commons so players never have to touch Halo's 2001 Xbox networking
menus. When the host clicks Start Match, this router configures the headless
`halo --server` container via its HTTP control API and hands every signed-in
player a personal `/arcade/w/{ticket}/?play=1&join=<64-hex>#profile=wp.<jwt>`
launch URL for simultaneous direct-into-match launch and join-in-progress.
"""
from __future__ import annotations

from dataclasses import dataclass, field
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
from .origin import player_origin
from .package_store import PackageStore
from .store import Store
from .web_profiles import issue_launch_ticket, issue_profile_token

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

ALLOWED_GAMETYPES = {
    "slayer": "Slayer",
    "team_slayer": "Team Slayer",
    "ctf": "Capture the Flag",
    "oddball": "Oddball",
    "king": "King of the Hill",
}

GAMETYPE_SERVER_ENTRY = {
    "slayer": "slayer",
    "team_slayer": "slayer+teams=1",
    "ctf": "ctf",
    "oddball": "oddball",
    "king": "king",
}

ALLOWED_BOT_SKILLS = ("recruit", "easy", "normal", "heroic", "veteran", "legendary")
ALLOWED_BOT_TEAMS = ("even", "against")

MAX_ROOMS = 40
MAX_MEMBERS_PER_ROOM = 16
MAX_SERVER_BOTS = 12
ROOM_IDLE_TTL_SECONDS = 30 * 60
MEMBER_STALE_SECONDS = 45

router = APIRouter(prefix="/halo", tags=["arcade-halo"])


@dataclass
class HaloMember:
    user_id: str
    name: str
    avatar_url: str | None = None
    ready: bool = False
    joined_at: float = field(default_factory=time.time)
    last_seen_at: float = field(default_factory=time.time)


@dataclass
class HaloRoom:
    code: str
    host_user_id: str
    map_name: str = "bloodgulch"
    gametype: str = "slayer"
    bots_count: int = 6
    bots_skill: str = "normal"
    bots_teams: str = "even"
    status: str = "waiting"  # waiting | in_progress
    match_seq: int = 0
    server_invite: str | None = None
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

    @property
    def configured(self) -> bool:
        return bool(self.base_url and self.password)

    def _client(self) -> httpx.Client:
        # Talk directly to the local/internal container without outbound egress proxy interference.
        return httpx.Client(base_url=self.base_url, timeout=self.timeout, trust_env=False)

    def _wake_container(self) -> None:
        if not self.wake_url:
            return
        with httpx.Client(timeout=15.0, trust_env=False) as wake_client:
            resp = wake_client.post(self.wake_url, headers={"X-Wake-Token": self.password})
            resp.raise_for_status()

    def _ensure_awake(self, max_wait_s: float = 18.0) -> None:
        """If the dedicated server is scaled to zero, wake it and wait until its invite is ready."""
        if not self.wake_url:
            return
        st = self.status()
        if st.get("online") and st.get("invite"):
            return
        self._wake_container()
        deadline = time.monotonic() + max_wait_s
        while time.monotonic() < deadline:
            time.sleep(0.8)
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

    def status(self) -> dict[str, Any]:
        if not self.configured:
            return {"configured": False, "online": False}
        try:
            with self._client() as client:
                self._login(client)
                resp = client.get("/api/status")
                resp.raise_for_status()
                data = resp.json()
                invite_raw = (data.get("listing") or {}).get("invite") or ""
                m = INVITE_HEX_RE.search(invite_raw)
                return {
                    "configured": True,
                    "online": bool(data.get("ok")),
                    "state": data.get("state"),
                    "map": data.get("map") or "",
                    "gametype": data.get("gametype") or "",
                    "players": int(data.get("players") or 0),
                    "max_players": int(data.get("max_players") or 16),
                    "tick_ms_avg": round(float(data.get("tick_ms_avg") or 0.0), 2),
                    "invite": m.group(1).lower() if m else None,
                }
        except (httpx.HTTPError, RuntimeError, ValueError):
            return {"configured": True, "online": False, "standby": bool(self.wake_url)}

    def start_match(self, *, map_name: str, gametype: str, bots_count: int, bots_skill: str, bots_teams: str) -> dict[str, Any]:
        if not self.configured:
            raise HTTPException(503, "Halo dedicated server is not configured on this environment yet.")
        entry = f"{map_name}:{GAMETYPE_SERVER_ENTRY[gametype]}"
        effective_bots = bots_count if gametype in {"slayer", "team_slayer"} else 0
        try:
            self._ensure_awake()
            with self._client() as client:
                csrf = self._login(client)
                headers = {"Origin": self.base_url}
                if csrf:
                    headers["X-CSRF-Token"] = csrf
                for cmd in (
                    f"sv_set bots.count {effective_bots}",
                    f"sv_set bots.skill {bots_skill}",
                    f"sv_set bots.teams {bots_teams}",
                    f"sv_map {entry}",
                ):
                    r = client.post("/api/command", json={"line": cmd}, headers=headers)
                    # Older stock servers ignore unknown bots.* settings cleanly; sv_map must succeed.
                    if cmd.startswith("sv_map") and r.status_code >= 400:
                        raise RuntimeError("Failed to select map on Halo dedicated server")
                st_resp = client.get("/api/status")
                st_resp.raise_for_status()
                st = st_resp.json()
                invite_raw = (st.get("listing") or {}).get("invite") or ""
                m = INVITE_HEX_RE.search(invite_raw)
                if not m:
                    raise RuntimeError("Dedicated server did not expose an active join invite yet")
                return {
                    "invite": m.group(1).lower(),
                    "state": st.get("state"),
                    "tick_ms_avg": round(float(st.get("tick_ms_avg") or 0.0), 2),
                    "players": int(st.get("players") or 0),
                }
        except HTTPException:
            raise
        except (httpx.HTTPError, RuntimeError, ValueError) as exc:
            raise HTTPException(502, f"Halo dedicated server could not start the match: {exc}") from None


class HaloRoomHub:
    def __init__(self, *, idle_ttl_s: float = ROOM_IDLE_TTL_SECONDS):
        self._lock = threading.Lock()
        self._rooms: dict[str, HaloRoom] = {}
        self.idle_ttl_s = idle_ttl_s

    def _sweep_locked(self, now: float) -> None:
        cutoff = now - self.idle_ttl_s
        for code in [c for c, r in self._rooms.items() if r.touched_at < cutoff]:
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
                "map_label": ALLOWED_MAPS.get(room.map_name, room.map_name),
                "gametype": room.gametype,
                "gametype_label": ALLOWED_GAMETYPES.get(room.gametype, room.gametype),
                "bots_count": room.bots_count,
                "bots_skill": room.bots_skill,
                "bots_teams": room.bots_teams,
            },
            "member_count": len(members),
            "members": [
                {
                    "user_id": m.user_id,
                    "name": m.name,
                    "avatar_url": m.avatar_url,
                    "ready": m.ready,
                    "is_host": m.user_id == room.host_user_id,
                }
                for m in members
            ],
            "has_invite": bool(room.server_invite),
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
        bots_count: int = 6,
        bots_skill: str = "normal",
        bots_teams: str = "even",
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
                bots_count=bots_count,
                bots_skill=bots_skill,
                bots_teams=bots_teams,
                created_at=now,
                touched_at=now,
            )
            room.members[user_id] = HaloMember(
                user_id=user_id,
                name=name or "Spartan",
                avatar_url=avatar_url,
                ready=True,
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
        bots_count: int | None = None,
        bots_skill: str | None = None,
        bots_teams: str | None = None,
    ) -> dict[str, Any]:
        now = time.time()
        with self._lock:
            self._sweep_locked(now)
            room = self._rooms.get(code)
            if room is None:
                raise HTTPException(404, "Halo room not found.")
            if room.host_user_id != user_id:
                raise HTTPException(403, "Only the room host can change match settings.")
            if map_name is not None:
                room.map_name = map_name
            if gametype is not None:
                room.gametype = gametype
            if bots_count is not None:
                room.bots_count = bots_count
            if bots_skill is not None:
                room.bots_skill = bots_skill
            if bots_teams is not None:
                room.bots_teams = bots_teams
            room.touched_at = now
            return self._serialize_room(room, viewer_user_id=user_id)

    def set_ready(self, code: str, *, user_id: str, ready: bool) -> dict[str, Any]:
        now = time.time()
        with self._lock:
            self._sweep_locked(now)
            room = self._rooms.get(code)
            if room is None:
                raise HTTPException(404, "Halo room not found.")
            member = room.members.get(user_id)
            if member is None:
                raise HTTPException(403, "Join the room first.")
            member.ready = ready
            member.last_seen_at = now
            room.touched_at = now
            return self._serialize_room(room, viewer_user_id=user_id)

    def get_for_start(self, code: str, *, user_id: str) -> dict[str, Any]:
        now = time.time()
        with self._lock:
            self._sweep_locked(now)
            room = self._rooms.get(code)
            if room is None:
                raise HTTPException(404, "Halo room not found.")
            if room.host_user_id != user_id:
                raise HTTPException(403, "Only the room host can start the match.")
            return {
                "map_name": room.map_name,
                "gametype": room.gametype,
                "bots_count": room.bots_count,
                "bots_skill": room.bots_skill,
                "bots_teams": room.bots_teams,
            }

    def mark_started(self, code: str, *, user_id: str, invite: str) -> dict[str, Any]:
        now = time.time()
        with self._lock:
            room = self._rooms.get(code)
            if room is None:
                raise HTTPException(404, "Halo room not found.")
            room.status = "in_progress"
            room.server_invite = invite
            room.match_seq += 1
            room.started_at = now
            room.touched_at = now
            return self._serialize_room(room, viewer_user_id=user_id)

    def mark_waiting(self, code: str, *, user_id: str) -> dict[str, Any]:
        now = time.time()
        with self._lock:
            room = self._rooms.get(code)
            if room is None:
                raise HTTPException(404, "Halo room not found.")
            if room.host_user_id != user_id:
                raise HTTPException(403, "Only the room host can return the room to waiting.")
            room.status = "waiting"
            room.touched_at = now
            return self._serialize_room(room, viewer_user_id=user_id)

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


def halo_hub(request: Request) -> HaloRoomHub:
    existing = getattr(request.app.state, "arcade_halo_rooms", None)
    return existing if existing is not None else _SHARED_HUB


def halo_server_client(request: Request) -> DedicatedServerClient:
    existing = getattr(request.app.state, "arcade_halo_server", None)
    return existing if existing is not None else DedicatedServerClient()


def _store(request: Request) -> Store:
    return Store(request.app.state.mcp_supabase)


def _packages(request: Request) -> PackageStore:
    return request.app.state.arcade_packages


def _member_launch_url(
    request: Request,
    user_id: str,
    display_name: str,
    invite: str | None,
    lobby_code: str | None = None,
) -> str | None:
    if not invite:
        return None
    bundle = _packages(request).current()
    if bundle is None or (bundle.game("halo-ce") or {}).get("kind") != "web_bundle":
        return None
    ticket = issue_launch_ticket(user_id, "halo-ce", bundle.digest)
    profile_tok = issue_profile_token(user_id, "halo-ce", display_name=display_name)
    base = player_origin() or str(request.base_url).rstrip("/")
    lobby_qs = f"&lobby={lobby_code}" if lobby_code and ROOM_CODE_RE.fullmatch(lobby_code) else ""
    return f"{base}/arcade/w/{ticket['ticket']}/?play=1&join={invite}{lobby_qs}#profile={profile_tok['token']}"


class CreateHaloRoomRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    map: str = Field(default="bloodgulch")
    gametype: str = Field(default="slayer")
    bots_count: int = Field(default=6, ge=0, le=MAX_SERVER_BOTS)
    bots_skill: Literal["recruit", "easy", "normal", "heroic", "veteran", "legendary"] = "normal"
    bots_teams: Literal["even", "against"] = "even"


class UpdateHaloRoomRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    map: str | None = None
    gametype: str | None = None
    bots_count: int | None = Field(default=None, ge=0, le=MAX_SERVER_BOTS)
    bots_skill: Literal["recruit", "easy", "normal", "heroic", "veteran", "legendary"] | None = None
    bots_teams: Literal["even", "against"] | None = None


class ReadyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ready: bool


def _validate_map_and_mode(map_name: str | None, gametype: str | None) -> None:
    if map_name is not None and map_name not in ALLOWED_MAPS:
        raise HTTPException(400, "Unknown Halo multiplayer map.")
    if gametype is not None and gametype not in ALLOWED_GAMETYPES:
        raise HTTPException(400, "Unknown Halo gametype.")


@router.get("/meta")
async def halo_meta(
    request: Request,
    _user=Depends(current_user),
    server: DedicatedServerClient = Depends(halo_server_client),
):
    srv = await run_in_threadpool(server.status)
    return {
        "maps": [{"id": k, "label": v} for k, v in ALLOWED_MAPS.items()],
        "gametypes": [{"id": k, "label": v} for k, v in ALLOWED_GAMETYPES.items()],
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
):
    return {"rooms": hub.list_rooms(viewer_user_id=str(user.id))}


@router.post("/rooms")
def create_halo_room(
    payload: CreateHaloRoomRequest | None = None,
    user=Depends(current_user),
    state: Store = Depends(_store),
    hub: HaloRoomHub = Depends(halo_hub),
):
    req = payload or CreateHaloRoomRequest()
    _validate_map_and_mode(req.map, req.gametype)
    display_name = state.display_name(str(user.id)) or "Spartan"
    return hub.create_room(
        user_id=str(user.id),
        name=display_name,
        map_name=req.map,
        gametype=req.gametype,
        bots_count=req.bots_count,
        bots_skill=req.bots_skill,
        bots_teams=req.bots_teams,
    )


@router.get("/rooms/{code}")
async def get_halo_room(
    code: str,
    request: Request,
    user=Depends(current_user),
    state: Store = Depends(_store),
    hub: HaloRoomHub = Depends(halo_hub),
    server: DedicatedServerClient = Depends(halo_server_client),
):
    if not ROOM_CODE_RE.fullmatch(code):
        raise HTTPException(404, "Halo room not found.")
    display_name = await run_in_threadpool(state.display_name, str(user.id))
    room, invite = hub.join_or_heartbeat(code, user_id=str(user.id), name=display_name or "Spartan")
    launch_url = None
    if room["status"] == "in_progress" and invite:
        launch_url = _member_launch_url(request, str(user.id), display_name or "Spartan", invite, lobby_code=code)
    srv = await run_in_threadpool(server.status)
    return {
        **room,
        "launch_url": launch_url,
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
    _validate_map_and_mode(payload.map, payload.gametype)
    return hub.update_settings(
        code,
        user_id=str(user.id),
        map_name=payload.map,
        gametype=payload.gametype,
        bots_count=payload.bots_count,
        bots_skill=payload.bots_skill,
        bots_teams=payload.bots_teams,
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
    return hub.set_ready(code, user_id=str(user.id), ready=payload.ready)


@router.post("/rooms/{code}/start")
async def start_halo_match(
    code: str,
    request: Request,
    user=Depends(current_user),
    state: Store = Depends(_store),
    hub: HaloRoomHub = Depends(halo_hub),
    server: DedicatedServerClient = Depends(halo_server_client),
):
    if not ROOM_CODE_RE.fullmatch(code):
        raise HTTPException(404, "Halo room not found.")
    cfg = hub.get_for_start(code, user_id=str(user.id))
    cache: EphemeralAssetCache | None = getattr(request.app.state, "arcade_ephemeral_cache", None)
    if cache is None:
        cache = shared_ephemeral_cache()
    cache.touch("halo-ce", f"{cfg['map_name']}.map")
    started = await run_in_threadpool(server.start_match, **cfg)
    room = hub.mark_started(code, user_id=str(user.id), invite=started["invite"])
    display_name = await run_in_threadpool(state.display_name, str(user.id))
    launch_url = _member_launch_url(
        request, str(user.id), display_name or "Spartan", started["invite"], lobby_code=code
    )
    return {
        **room,
        "launch_url": launch_url,
        "server": {k: v for k, v in started.items() if k != "invite"},
    }


@router.post("/rooms/{code}/end")
def end_halo_match(
    code: str,
    user=Depends(current_user),
    hub: HaloRoomHub = Depends(halo_hub),
):
    if not ROOM_CODE_RE.fullmatch(code):
        raise HTTPException(404, "Halo room not found.")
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
