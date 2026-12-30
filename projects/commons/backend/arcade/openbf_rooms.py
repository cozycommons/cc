from __future__ import annotations

import math
import re
import time
from dataclasses import dataclass, field, replace
from typing import Any, Callable, Protocol

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.requests import HTTPConnection
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from commons_account.routes import current_user
from .origin import public_websocket_origin
from .room_base import (
    HOST_GRACE_SECONDS,
    LOADING_GRACE_SECONDS,
    MEMBER_STALE_SECONDS,
    RELAY_TICKET_TTL_SECONDS,
    ROOM_CODE_RE,
    BaseRoomHub,
    KickRequest,
    ReadyRequest,
    RelayTicketSigner,
    checked_code,
    display_name,
    env_int,
    room_store,
    wt_relay_descriptor,
    wt_relay_known_peers,
    wt_relay_look,
    wt_relay_notify_start,
    wt_relay_ready,
)
from .store import Store
from .web_profiles import verify_launch_ticket

GAME_ID = "openbf"
PROTOCOL = 13
MAX_DATAGRAM_BYTES = 1200
HOST_PEER_ID = 0
MAX_PEER_ID = 0xFFFF
MAX_BOTS = 32
KICK_COOLDOWN_SECONDS = 60.0
ENGINE_ASSET = "web/openbf/pkg/game_bg.wasm"
# A package whose page can play over the Go relay has this file.
WT_RELAY_ASSET = "web/openbf/wt-relay.json"
RELAY_TICKET_PREFIX = "or."

BUILD_ID_RE = re.compile(r"^[A-Za-z0-9._+-]{1,64}$")
_TICKET_SIGNER = RelayTicketSigner(
    prefix=RELAY_TICKET_PREFIX,
    key_domain="cozy-arcade-openbf-relay-v1",
    ttl_seconds=RELAY_TICKET_TTL_SECONDS,
)
RELAY_TICKET_RE = _TICKET_SIGNER.pattern

@dataclass(frozen=True)
class OpenbfMap:
    label: str
    game: str
    mode_eras: dict[str, tuple[str, ...]]

    @property
    def eras(self) -> tuple[str, ...]:
        return tuple(era for era in ("gcw", "cw") if any(era in eras for eras in self.mode_eras.values()))


BOTH = ("gcw", "cw")
GCW = ("gcw",)
CW = ("cw",)
MAPS: dict[str, OpenbfMap] = {
    "tat1": OpenbfMap("Tatooine: Dune Sea", "bf1", {"con": BOTH, "hunt": GCW}),
    "bf1_tat2": OpenbfMap("Tatooine: Mos Eisley", "bf1", {"con": BOTH, "hunt": GCW}),
    "bf1_bes1": OpenbfMap("Bespin: Platforms", "bf1", {"con": BOTH}),
    "bf1_bes2": OpenbfMap("Bespin: Cloud City", "bf1", {"con": BOTH}),
    "bf1_end1": OpenbfMap("Endor: Bunker", "bf1", {"con": GCW, "hunt": GCW}),
    "bf1_geo1": OpenbfMap("Geonosis: Spire", "bf1", {"con": CW, "hunt": CW}),
    "bf1_hot1": OpenbfMap("Hoth: Echo Base", "bf1", {"con": GCW}),
    "bf1_kam1": OpenbfMap("Kamino: Tipoca City", "bf1", {"con": CW}),
    "bf1_kas1": OpenbfMap("Kashyyyk: Islands", "bf1", {"con": BOTH, "hunt": CW}),
    "bf1_kas2": OpenbfMap("Kashyyyk: Docks", "bf1", {"con": BOTH, "hunt": CW}),
    "bf1_nab1": OpenbfMap("Naboo: Plains", "bf1", {"con": BOTH, "hunt": CW}),
    "bf1_nab2": OpenbfMap("Naboo: Theed", "bf1", {"con": BOTH, "hunt": CW}),
    "bf1_rhn1": OpenbfMap("Rhen Var: Harbor", "bf1", {"con": BOTH}),
    "bf1_rhn2": OpenbfMap("Rhen Var: Citadel", "bf1", {"con": BOTH}),
    "bf1_yav1": OpenbfMap("Yavin 4: Temple", "bf1", {"con": BOTH}),
    "bf1_yav2": OpenbfMap("Yavin 4: Arena", "bf1", {"con": BOTH}),
    "tat2": OpenbfMap("Tatooine: Mos Eisley", "bf2", {"con": BOTH, "ctf": BOTH, "hunt": GCW}),
    "bf2_cor1": OpenbfMap("Coruscant: Jedi Temple", "bf2", {"con": BOTH, "ctf": BOTH}),
    "bf2_dag1": OpenbfMap("Dagobah: Swamp", "bf2", {"con": BOTH, "ctf": BOTH}),
    "bf2_dea1": OpenbfMap("Death Star: Interior", "bf2", {"con": BOTH, "1flag": BOTH}),
    "bf2_end1": OpenbfMap("Endor: Bunker", "bf2", {"con": GCW, "1flag": GCW, "hunt": GCW}),
    "bf2_fel1": OpenbfMap("Felucia: Marshland", "bf2", {"con": BOTH, "1flag": BOTH}),
    "bf2_geo1": OpenbfMap("Geonosis: Dust Plains", "bf2", {"con": CW, "ctf": CW, "hunt": CW}),
    "bf2_hot1": OpenbfMap("Hoth: Echo Base", "bf2", {"con": GCW, "1flag": GCW, "hunt": GCW}),
    "bf2_kam1": OpenbfMap("Kamino: Tipoca City", "bf2", {"con": BOTH, "1flag": BOTH}),
    "bf2_kas2": OpenbfMap("Kashyyyk: Docks", "bf2", {"con": BOTH, "ctf": BOTH, "hunt": CW}),
    "bf2_mus1": OpenbfMap("Mustafar: Refinery", "bf2", {"con": BOTH, "ctf": BOTH}),
    "bf2_myg1": OpenbfMap("Mygeeto: War-Torn City", "bf2", {"con": BOTH, "ctf": BOTH}),
    "bf2_nab2": OpenbfMap("Naboo: Theed", "bf2", {"con": BOTH, "ctf": BOTH, "hunt": CW}),
    "bf2_pol1": OpenbfMap("Polis Massa: Medical Facility", "bf2", {"con": BOTH, "ctf": BOTH}),
    "bf2_tan1": OpenbfMap("Tantive IV: Interior", "bf2", {"con": BOTH, "1flag": BOTH}),
    "bf2_tat3": OpenbfMap("Tatooine: Jabba's Palace", "bf2", {"con": BOTH, "1flag": BOTH}),
    "bf2_uta1": OpenbfMap("Utapau: Sinkhole", "bf2", {"con": BOTH, "1flag": BOTH}),
    "bf2_yav1": OpenbfMap("Yavin 4: Temple", "bf2", {"con": BOTH, "1flag": BOTH}),
    "bf2_spa1": OpenbfMap("Space Yavin", "bf2", {"ass": GCW, "1flag": GCW}),
    "bf2_spa3": OpenbfMap("Space Kashyyyk", "bf2", {"ass": CW, "1flag": CW}),
    "bf2_spa6": OpenbfMap("Space Mygeeto", "bf2", {"ass": CW, "1flag": CW}),
    "bf2_spa7": OpenbfMap("Space Felucia", "bf2", {"ass": CW, "1flag": CW}),
    "bf2_spa8": OpenbfMap("Space Hoth", "bf2", {"ass": GCW, "1flag": GCW}),
    "bf2_spa9": OpenbfMap("Space Tatooine", "bf2", {"ass": GCW, "1flag": GCW}),
}
# Heroes fight on any ground map, always in the Galactic Civil War. Survival is waves of enemies on the same maps.
for _map in MAPS.values():
    if "con" in _map.mode_eras:
        _map.mode_eras["eli"] = GCW
        _map.mode_eras["survival"] = _map.mode_eras["con"]
GAMES = {"bf2": "Battlefront II", "bf1": "Battlefront I"}
ERAS = {"cw": "Clone Wars", "gcw": "Galactic Civil War"}
MODES = {
    "con": "Conquest",
    "ctf": "Capture the Flag",
    "1flag": "One Flag CTF",
    "hunt": "Hunt",
    "ass": "Assault",
    "eli": "Hero Assault",
    "survival": "Survival",
}
# What a room plays: one battle with the settings below, the galaxy planet by planet, or the story's missions.
KINDS = ("battle", "galactic", "story")
CONQUEST_SIDES = ("all", "imp", "rep", "cis")
# Rise of the Empire's 18 missions, then the 16 battles of the first game's story.
MISSION_COUNT = 34
REFUSED_MODES = {
    "campaign": "The story is a kind of room, not a game mode.",
    "xl": "XL is available in single-player Instant Action only.",
}
DIFFICULTIES = ("easy", "normal", "hard", "elite")


def max_players_per_room() -> int:
    return env_int("OPENBF_MAX_PLAYERS", 8, 2, 16)


def max_active_rooms() -> int:
    return env_int("OPENBF_MAX_ROOMS", 4, 1, 64)


def issue_relay_ticket(code: str, user_id: str, *, ttl_seconds: int = RELAY_TICKET_TTL_SECONDS) -> dict[str, Any]:
    return _TICKET_SIGNER.issue(code, user_id, ttl_seconds=ttl_seconds)


def verify_relay_ticket(ticket: Any) -> dict[str, Any] | None:
    return _TICKET_SIGNER.verify(ticket)


class RelayListener(Protocol):
    def room_closed(self, code: str, reason: str) -> None: ...

    def member_removed(self, code: str, peer_id: int, reason: str) -> None: ...

    def match_started(self, code: str, message: dict[str, Any]) -> None: ...


@dataclass
class OpenbfSettings:
    kind: str = "battle"
    scenario: str = "all"
    mission: int = 0
    map_name: str = "tat2"
    era: str = "gcw"
    mode: str = "con"
    bots: int = 16
    difficulty: str = "normal"
    cheats: bool = False
    awards: bool = True
    build_id: str | None = None
    protocol: int = PROTOCOL


@dataclass
class OpenbfMember:
    user_id: str
    name: str
    peer_id: int
    membership_seq: int = 1
    ready: bool = False
    relay_connected: bool = False
    joined_at: float = field(default_factory=time.time)
    last_seen_at: float = field(default_factory=time.time)
    loading_until: float = 0.0
    wt_missed: bool = False


@dataclass
class OpenbfRoom:
    code: str
    host_user_id: str
    settings: Any
    status: str = "waiting"
    match_seq: int = 0
    next_peer_id: int = HOST_PEER_ID + 1
    next_membership_seq: int = 2
    banned: set[str] = field(default_factory=set)
    kicked: dict[str, float] = field(default_factory=dict)
    engine: str | None = None
    # Every player of a room is on one relay, picked when the room is made: the Go one, or the one in this process.
    wt_relay: bool = False
    members: dict[str, OpenbfMember] = field(default_factory=dict)
    created_at: float = field(default_factory=time.time)


@dataclass(frozen=True)
class RelaySeat:
    peer_id: int
    is_host: bool
    name: str


def validate_settings(settings: OpenbfSettings) -> None:
    if settings.kind not in KINDS:
        raise HTTPException(400, "Unknown kind of openbf room.")
    if settings.scenario not in CONQUEST_SIDES:
        raise HTTPException(400, "Unknown side for Galactic Conquest.")
    if not 0 <= settings.mission < MISSION_COUNT:
        raise HTTPException(400, "Unknown story mission.")
    if settings.mode in REFUSED_MODES:
        raise HTTPException(400, REFUSED_MODES[settings.mode])
    if settings.mode not in MODES:
        raise HTTPException(400, "Unknown openbf game mode.")
    if settings.era not in ERAS:
        raise HTTPException(400, "Unknown openbf era.")
    if settings.map_name not in MAPS:
        raise HTTPException(400, "Unknown openbf map.")
    entry = MAPS[settings.map_name]
    if settings.mode not in entry.mode_eras:
        raise HTTPException(400, f"{entry.label} ({GAMES[entry.game]}) has no {MODES[settings.mode]} mode.")
    if settings.era not in entry.mode_eras[settings.mode]:
        raise HTTPException(
            400, f"{entry.label} ({GAMES[entry.game]}) has no {ERAS[settings.era]} {MODES[settings.mode]} battle.",
        )
    if settings.difficulty not in DIFFICULTIES:
        raise HTTPException(400, "Unknown difficulty.")
    if not 0 <= settings.bots <= MAX_BOTS:
        raise HTTPException(400, f"Bots must be between 0 and {MAX_BOTS}.")
    if settings.build_id is not None and not BUILD_ID_RE.fullmatch(settings.build_id):
        raise HTTPException(400, "Invalid build id.")
    if not 1 <= settings.protocol <= 0xFFFF:
        raise HTTPException(400, "Invalid protocol version.")


class OpenbfRoomHub(BaseRoomHub):
    game_id = GAME_ID
    label = "Battlefront"

    def __init__(
        self,
        *,
        max_rooms: int | None = None,
        max_players: int | None = None,
        host_grace_s: float = HOST_GRACE_SECONDS,
        member_stale_s: float = MEMBER_STALE_SECONDS,
        clock: Callable[[], float] = time.time,
    ):
        super().__init__(
            max_rooms=max_rooms if max_rooms is not None else max_active_rooms(),
            host_grace_s=host_grace_s,
            member_stale_s=member_stale_s,
            clock=clock,
        )
        self.max_players = max_players if max_players is not None else max_players_per_room()
        self.rooms: dict[str, OpenbfRoom] = {}
        self.relay: RelayListener | None = None
        self.active_engine: str | None = None
        self.engine_has_wt = False

    def on_wt_relay(self, room: OpenbfRoom) -> bool:
        return room.wt_relay

    def wt_looked(self, room: OpenbfRoom, live: set[str], now: float) -> None:
        # Nobody may have looked for an hour, and everyone drops for a moment when the relay restarts: the time
        # a missing player has to come back starts at the first look that misses them.
        super().wt_looked(room, live, now)
        for member in room.members.values():
            missed = member.user_id not in live
            if missed and not member.wt_missed:
                member.last_seen_at = now
            member.wt_missed = missed

    def wt_joined(self, member: OpenbfMember) -> None:
        super().wt_joined(member)
        member.wt_missed = False

    def wt_rooms(self) -> list[str]:
        return [code for code, room in self.rooms.items() if room.wt_relay]

    def _relay_member_key(self, member: OpenbfMember) -> int:
        return member.peer_id

    def validate(self, settings: Any) -> None:
        validate_settings(settings)

    def code_prefix(self, settings: Any) -> str:
        return {"galactic": "conquest", "story": "story"}.get(settings.kind, settings.map_name.replace("_", "-"))

    def describe(self, s: Any) -> dict[str, Any]:
        return {
            "kind": s.kind,
            "scenario": s.scenario,
            "mission": s.mission,
            "map": s.map_name,
            "map_label": MAPS[s.map_name].label,
            "game": MAPS[s.map_name].game,
            "era": s.era,
            "era_label": ERAS[s.era],
            "mode": s.mode,
            "mode_label": MODES[s.mode],
            "bots": s.bots,
            "difficulty": s.difficulty,
            "cheats": s.cheats,
            "awards": s.awards,
            "build_id": s.build_id,
            "protocol": s.protocol,
        }

    def compatible(self, room: OpenbfRoom) -> bool:
        return room.settings.protocol == PROTOCOL and room.engine in (None, self.active_engine)

    def serialize(self, room: OpenbfRoom, *, viewer_user_id: str | None = None) -> dict[str, Any]:
        members = sorted(room.members.values(), key=lambda m: m.peer_id)
        wt_peers = wt_relay_known_peers(room.code) if room.wt_relay else set()
        return {
            "code": room.code,
            "game": self.game_id,
            "host_user_id": room.host_user_id,
            "is_host": viewer_user_id == room.host_user_id,
            "status": room.status,
            "match_seq": room.match_seq,
            "max_players": self.max_players,
            "member_count": len(members),
            "settings": self.describe(room.settings),
            "compatible": self.compatible(room),
            "members": [
                {
                    "user_id": m.user_id,
                    "name": m.name,
                    "peer_id": m.peer_id,
                    "ready": m.ready,
                    "is_host": m.user_id == room.host_user_id,
                    "connected": m.relay_connected or m.user_id in wt_peers,
                }
                for m in members
            ],
        }

    def list_rooms(self, *, viewer_user_id: str) -> list[dict[str, Any]]:
        self.sweep()
        rooms = sorted(self.rooms.values(), key=lambda r: r.created_at, reverse=True)
        return [self.serialize(room, viewer_user_id=viewer_user_id) for room in rooms]

    def create(self, *, user_id: str, name: str, settings: Any, wt_relay: bool = False) -> dict[str, Any]:
        self.validate(settings)
        self._check_create_capacity(user_id)
        now = self.clock()
        code = self._allocate_code(self.code_prefix(settings))
        room = OpenbfRoom(code=code, host_user_id=user_id, settings=settings, wt_relay=wt_relay, created_at=now)
        room.members[user_id] = OpenbfMember(
            user_id=user_id, name=name, peer_id=HOST_PEER_ID, ready=True, joined_at=now, last_seen_at=now,
        )
        self.rooms[code] = room
        return self.serialize(room, viewer_user_id=user_id)

    def join(self, code: str, *, user_id: str, name: str, rejoin: bool = False) -> dict[str, Any]:
        room = self._room(code)
        now = self.clock()
        if user_id in room.banned:
            raise HTTPException(403, "The host removed you from this room.")
        if user_id in room.kicked:
            if not rejoin:
                raise HTTPException(403, detail={
                    "code": "arcade_room.kicked",
                    "message": "The host removed you from this room. You can join again after a short wait.",
                })
            wait = math.ceil(room.kicked[user_id] - now)
            if wait > 0:
                raise HTTPException(429, f"The host removed you a moment ago. Try again in {wait} s.")
        member = room.members.get(user_id)
        if member is None:
            if len(room.members) >= self.max_players:
                raise HTTPException(409, f"This {self.label} room is full.")
            if room.next_peer_id > MAX_PEER_ID:
                raise HTTPException(409, f"This {self.label} room cannot take more players.")
            seq = room.next_membership_seq
            room.next_membership_seq += 1
            member = OpenbfMember(
                user_id=user_id, name=name, peer_id=room.next_peer_id, membership_seq=seq, joined_at=now,
            )
            room.next_peer_id += 1
            room.members[user_id] = member
            room.kicked.pop(user_id, None)
        member.name = name or member.name
        member.last_seen_at = now
        return self.serialize(room, viewer_user_id=user_id)

    def update_settings(self, code: str, *, user_id: str, changes: dict[str, Any]) -> dict[str, Any]:
        room = self._hosted_room(code, user_id)
        merged = replace(room.settings, **changes)
        self.validate(merged)
        room.settings = merged
        return self.serialize(room, viewer_user_id=user_id)

    def launch(self, code: str, *, user_id: str) -> dict[str, Any]:
        room = self._room(code)
        if user_id == room.host_user_id:
            room.engine = self.active_engine
        return super().launch(code, user_id=user_id)

    def kick(self, code: str, *, user_id: str, target_user_id: str, ban: bool) -> dict[str, Any]:
        room = self._hosted_room(code, user_id)
        payload = super().kick(code, user_id=user_id, target_user_id=target_user_id, ban=ban)
        if not ban:
            room.kicked[target_user_id] = self.clock() + KICK_COOLDOWN_SECONDS
        return payload

    def start(self, code: str, *, user_id: str) -> dict[str, Any]:
        room = self._hosted_room(code, user_id)
        room.status = "in_progress"
        room.match_seq += 1
        payload = self.serialize(room, viewer_user_id=user_id)
        start_msg = {"t": "start", "match_seq": room.match_seq, "settings": payload["settings"]}
        if self.relay is not None:
            self.relay.match_started(code, start_msg)
        wt_relay_notify_start(code, start_msg)
        return payload

    def relay_attach(self, code: str, user_id: str) -> RelaySeat | None:
        self.sweep()
        room = self.rooms.get(code)
        member = room.members.get(user_id) if room is not None else None
        if room is None or member is None or user_id in room.banned:
            return None
        member.relay_connected = True
        member.loading_until = 0.0
        member.last_seen_at = self.clock()
        return RelaySeat(peer_id=member.peer_id, is_host=user_id == room.host_user_id, name=member.name)

    def relay_detach(self, code: str, user_id: str) -> None:
        room = self.rooms.get(code)
        member = room.members.get(user_id) if room is not None else None
        if member is not None:
            member.relay_connected = False
            member.last_seen_at = self.clock()

    def peers(self, code: str) -> list[RelaySeat]:
        room = self.rooms.get(code)
        if room is None:
            return []
        return [
            RelaySeat(peer_id=m.peer_id, is_host=m.user_id == room.host_user_id, name=m.name)
            for m in sorted(room.members.values(), key=lambda m: m.peer_id)
            if m.relay_connected
        ]


_SHARED_HUB = OpenbfRoomHub()


def openbf_hub(conn: HTTPConnection) -> OpenbfRoomHub:
    existing = getattr(conn.app.state, "arcade_openbf_rooms", None)
    return existing if existing is not None else _SHARED_HUB


async def note_active_engine(conn: HTTPConnection, hub: OpenbfRoomHub = Depends(openbf_hub)) -> None:
    # Only a package this process already holds: PackageStore.current() can lock, query or download, and rooms must
    # not wait for that. POST /arcade/sessions loads the active one just before each /launch.
    packages = getattr(conn.app.state, "arcade_packages", None)
    bundle = packages.loaded.get(packages.active) if packages else None
    if bundle:
        assets = bundle.manifest["assets"]
        hub.active_engine = assets.get(ENGINE_ASSET, {}).get("file")
        hub.engine_has_wt = WT_RELAY_ASSET in assets


def relay_url(conn: HTTPConnection, code: str) -> str:
    return f"{public_websocket_origin(conn)}/arcade/relay/{code}"


class CreateOpenbfRoomRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: str = "battle"
    scenario: str = "all"
    mission: int = Field(default=0, ge=0, lt=MISSION_COUNT)
    map: str = "tat2"
    era: str = "gcw"
    mode: str = "con"
    bots: int = Field(default=16, ge=0, le=MAX_BOTS)
    difficulty: str = "normal"
    cheats: bool = False
    awards: bool = True
    build_id: str | None = Field(default=None, max_length=64)
    protocol: int = Field(default=PROTOCOL, ge=1, le=0xFFFF)

    def settings(self) -> OpenbfSettings:
        return OpenbfSettings(
            kind=self.kind, scenario=self.scenario, mission=self.mission, map_name=self.map, era=self.era, mode=self.mode, bots=self.bots, difficulty=self.difficulty,
            cheats=self.cheats, awards=self.awards, build_id=self.build_id, protocol=self.protocol,
        )


class UpdateOpenbfRoomRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: str | None = None
    scenario: str | None = None
    mission: int | None = Field(default=None, ge=0, lt=MISSION_COUNT)
    map: str | None = None
    era: str | None = None
    mode: str | None = None
    bots: int | None = Field(default=None, ge=0, le=MAX_BOTS)
    difficulty: str | None = None
    cheats: bool | None = None
    awards: bool | None = None
    build_id: str | None = Field(default=None, max_length=64)
    protocol: int | None = Field(default=None, ge=1, le=0xFFFF)

    def changes(self) -> dict[str, Any]:
        raw = self.model_dump(exclude_none=True)
        if "map" in raw:
            raw["map_name"] = raw.pop("map")
        return raw


class RefreshWtTicketRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    room: str = Field(min_length=4, max_length=32)


_openbf_router = APIRouter(prefix="/openbf", tags=["arcade-openbf"], dependencies=[Depends(note_active_engine)])


@_openbf_router.get("/meta")
async def openbf_meta(_user=Depends(current_user), hub: OpenbfRoomHub = Depends(openbf_hub)):
    return {
        "game": GAME_ID,
        "protocol": PROTOCOL,
        "games": [{"id": key, "label": label} for key, label in GAMES.items()],
        "maps": [
            {
                "id": key,
                "label": entry.label,
                "game": entry.game,
                "eras": sorted(entry.eras),
                "modes": list(entry.mode_eras),
                "mode_eras": {mode: list(eras) for mode, eras in entry.mode_eras.items()},
            }
            for key, entry in MAPS.items()
        ],
        "eras": [{"id": key, "label": label} for key, label in ERAS.items()],
        "modes": [{"id": key, "label": label} for key, label in MODES.items()],
        "difficulties": list(DIFFICULTIES),
        "max_bots": MAX_BOTS,
        "max_players": hub.max_players,
        "max_rooms": hub.max_rooms,
        "max_datagram_bytes": MAX_DATAGRAM_BYTES,
    }


@_openbf_router.post("/rooms")
async def create_openbf_room(
    payload: CreateOpenbfRoomRequest | None = None,
    user=Depends(current_user),
    state: Store = Depends(room_store),
    hub: OpenbfRoomHub = Depends(openbf_hub),
):
    name = await display_name(state, str(user.id))
    wt_relay = hub.engine_has_wt and await run_in_threadpool(wt_relay_ready)
    return hub.create(user_id=str(user.id), name=name, settings=(payload or CreateOpenbfRoomRequest()).settings(), wt_relay=wt_relay)


@_openbf_router.patch("/rooms/{code}")
async def update_openbf_room(
    code: str,
    payload: UpdateOpenbfRoomRequest,
    user=Depends(current_user),
    hub: OpenbfRoomHub = Depends(openbf_hub),
):
    return hub.update_settings(checked_code(code), user_id=str(user.id), changes=payload.changes())


async def look_at(codes: list[str]) -> None:
    if codes:
        await run_in_threadpool(wt_relay_look, codes)


def add_member_routes(router: APIRouter, hub_of: Callable[..., OpenbfRoomHub], *, fallback_name: str) -> None:
    @router.get("/rooms")
    async def list_rooms(user=Depends(current_user), hub: OpenbfRoomHub = Depends(hub_of)):
        await look_at(hub.wt_rooms())
        return {"rooms": hub.list_rooms(viewer_user_id=str(user.id))}

    @router.get("/rooms/{code}")
    async def get_room(
        code: str,
        request: Request,
        user=Depends(current_user),
        state: Store = Depends(room_store),
        hub: OpenbfRoomHub = Depends(hub_of),
    ):
        checked_code(code, hub.label)
        name = await display_name(state, str(user.id), fallback_name)
        await look_at([code] if code in hub.wt_rooms() else [])
        room = hub.join(code, user_id=str(user.id), name=name)
        me = next(m for m in room["members"] if m["user_id"] == str(user.id))
        ticket = issue_relay_ticket(code, str(user.id))
        relay_info: dict[str, Any] = {
            "url": relay_url(request, code),
            "ticket": ticket["ticket"],
            "expires_at": ticket["expires_at"],
            "peer_id": me["peer_id"],
        }
        room_obj = hub.rooms.get(code)
        member_obj = room_obj.members.get(str(user.id)) if room_obj is not None else None
        wt_info = wt_relay_descriptor(
            code=code,
            user_id=str(user.id),
            profile="peer16",
            seat_id=int(me["peer_id"]),
            is_host=bool(me.get("is_host")),
            name=name,
            max_players=int(room.get("max_players") or 16),
            membership_seq=member_obj.membership_seq if member_obj is not None else 0,
        ) if room_obj is not None and room_obj.wt_relay else None
        if wt_info is not None:
            relay_info["wt"] = wt_info
        return {
            **room,
            "relay": relay_info,
        }

    @router.post("/rooms/{code}/join")
    async def rejoin_room(
        code: str,
        user=Depends(current_user),
        state: Store = Depends(room_store),
        hub: OpenbfRoomHub = Depends(hub_of),
    ):
        checked_code(code, hub.label)
        name = await display_name(state, str(user.id), fallback_name)
        return hub.join(code, user_id=str(user.id), name=name, rejoin=True)

    @router.post("/rooms/{code}/ready")
    async def ready_room(
        code: str,
        payload: ReadyRequest,
        user=Depends(current_user),
        hub: OpenbfRoomHub = Depends(hub_of),
    ):
        return hub.set_ready(checked_code(code, hub.label), user_id=str(user.id), ready=payload.ready)

    @router.post("/rooms/{code}/launch")
    async def launch_room(code: str, user=Depends(current_user), hub: OpenbfRoomHub = Depends(hub_of)):
        return hub.launch(checked_code(code, hub.label), user_id=str(user.id))

    @router.post("/rooms/{code}/kick")
    async def kick_member(
        code: str,
        payload: KickRequest,
        user=Depends(current_user),
        hub: OpenbfRoomHub = Depends(hub_of),
    ):
        return hub.kick(
            checked_code(code, hub.label), user_id=str(user.id), target_user_id=payload.user_id, ban=payload.ban,
        )

    @router.post("/rooms/{code}/start")
    async def start_room(code: str, user=Depends(current_user), hub: OpenbfRoomHub = Depends(hub_of)):
        return hub.start(checked_code(code, hub.label), user_id=str(user.id))

    @router.post("/rooms/{code}/leave")
    async def leave_room(code: str, user=Depends(current_user), hub: OpenbfRoomHub = Depends(hub_of)):
        return hub.leave(checked_code(code, hub.label), user_id=str(user.id))

    @router.post("/rooms/{code}/close")
    async def close_room(code: str, user=Depends(current_user), hub: OpenbfRoomHub = Depends(hub_of)):
        return hub.close(checked_code(code, hub.label), user_id=str(user.id))


add_member_routes(_openbf_router, openbf_hub, fallback_name="Trooper")

router = APIRouter(tags=["arcade-openbf"])
router.include_router(_openbf_router)

_WT_REFRESH_HEADERS = {
    "Cache-Control": "private, no-store",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
}


def refresh_wt_ticket_for_hub(hub: OpenbfRoomHub, *, room_code: str, user_id: str) -> JSONResponse:
    code = checked_code(room_code, hub.label)
    asking = code in hub.rooms and hub.rooms[code].members.get(user_id)
    if asking:
        asking.last_seen_at = hub.clock()
    hub.sweep()
    room = hub.rooms.get(code)
    if room is None:
        raise HTTPException(404, f"{hub.label} room not found or closed.")
    if user_id in room.banned:
        raise HTTPException(403, "The host removed you from this room.")
    member = room.members.get(user_id)
    if member is None:
        raise HTTPException(403, "You are no longer in this room.")
    wt_info = wt_relay_descriptor(
        code=code,
        user_id=user_id,
        profile="peer16",
        seat_id=int(member.peer_id),
        is_host=(user_id == room.host_user_id),
        name=member.name,
        max_players=hub.max_players,
        membership_seq=member.membership_seq,
    ) if room.wt_relay else None
    if wt_info is None:
        raise HTTPException(404, "WebTransport relay is not configured.")
    return JSONResponse(wt_info, headers=_WT_REFRESH_HEADERS)


@router.post("/w/{launch_ticket}/relay-ticket", include_in_schema=False)
async def refresh_openbf_wt_ticket(
    launch_ticket: str,
    payload: RefreshWtTicketRequest,
    request: Request,
):
    claims = verify_launch_ticket(launch_ticket)
    if claims is None:
        raise HTTPException(404)
    game = claims["game"]
    if game == GAME_ID:
        hub = openbf_hub(request)
    else:
        from . import mw3_rooms
        if game == mw3_rooms.Mw3RoomHub.game_id:
            hub = mw3_rooms.mw3_hub(request)
        else:
            raise HTTPException(404)
    return refresh_wt_ticket_for_hub(hub, room_code=payload.room, user_id=claims["user_id"])
