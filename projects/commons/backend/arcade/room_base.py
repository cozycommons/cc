"""Shared room hub primitives and HMAC relay ticket signing for Arcade WebSocket lobbies."""
from __future__ import annotations

import base64
import hashlib
import hmac
import ipaddress
import json
import logging
import os
import re
import secrets
import threading
import time
from typing import Any, Callable
from urllib.parse import urlsplit
from urllib.request import Request as UrlRequest, urlopen

from fastapi import HTTPException
from fastapi.requests import HTTPConnection
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from .store import Store

HOST_GRACE_SECONDS = 180.0
MEMBER_STALE_SECONDS = 180.0
LOADING_GRACE_SECONDS = 900.0
RELAY_TICKET_TTL_SECONDS = 6 * 3600

ROOM_CODE_RE = re.compile(r"^[a-z0-9][a-z0-9-]{3,31}$")
WT_RELAY_HOST_RE = re.compile(r"^[A-Za-z0-9.-]+(:[0-9]{1,5})?$")
WT_INTERNAL_SERVICE_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")
WT_TICKET_PREFIX = "wt2."
WT_TICKET_KEY_DOMAIN = "cozy-arcade-wt-relay-v2"
WT_TICKET_TTL_SECONDS = 90
WT_TICKET_MAX_TTL_SECONDS = 300
WT_PROFILES = frozenset({"peer16", "ipv4_12"})
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_WT_PEERS_CACHE_TTL_S = 30.0
_WT_PEERS_JOIN_TTL_S = 3.0
_WT_PEERS_BACKOFF_S = 10.0
_WT_PEERS_UNREACHABLE_HOLD_S = 150.0
_WT_PEERS_FAIL_GAP_RESET_S = 60.0
_WT_PEERS_MIN_UNANSWERED_CHECKS = 3
_WT_PEERS_LOOK_TTL_S = 5.0
_WT_PEERS_LAST_KNOWN_S = 90.0
_WT_HEALTH_TTL_S = 10.0

logger = logging.getLogger(__name__)
_wt_peers_lock = threading.Lock()
_wt_peers_cache: dict[str, tuple[float, set[str]]] = {}
_wt_peers_inflight: set[str] = set()
_wt_peers_backoff_until: dict[str, float] = {}
_wt_peers_failures: dict[str, tuple[float, float, int]] = {}
_wt_health: tuple[float, bool] | None = None


def _is_private_admin_host(hostname: str | None) -> bool:
    if not hostname:
        return False
    host = hostname.lower().strip("[]")
    if host in _LOOPBACK_HOSTS:
        return True
    try:
        addr = ipaddress.ip_address(host)
        return addr.is_private or addr.is_loopback or addr.is_link_local
    except ValueError:
        # Allow single-label private Docker/Coolify service names (e.g. "cozy-arcade-relay"), never dotted public domains.
        return bool(WT_INTERNAL_SERVICE_RE.fullmatch(host))


def truncate_utf8(text: str, max_bytes: int = 64) -> str:
    """Truncate text to at most max_bytes valid UTF-8 bytes (matching Go len(name) <= 64)."""
    raw = str(text).encode("utf-8")
    if len(raw) <= max_bytes:
        return str(text)
    return raw[:max_bytes].decode("utf-8", errors="ignore")


def wt_relay_base_url() -> str | None:
    """Return validated https://<host> base URL when the Go WebTransport relay sidecar is configured."""
    raw = os.environ.get("ARCADE_WT_RELAY_URL", "").strip().rstrip("/")
    if not raw:
        return None
    parts = urlsplit(raw)
    if parts.scheme != "https" or not parts.netloc or not WT_RELAY_HOST_RE.fullmatch(parts.netloc):
        return None
    return raw


def wt_relay_admin_config() -> tuple[str, str] | None:
    """Return (private_admin_url, bearer_secret) when the Go relay admin bridge is configured.

    Accepts loopback, RFC1918/private IPs, or single-label Docker service hostnames over http(s);
    rejects public internet hostnames.
    """
    raw = os.environ.get("ARCADE_RELAY_ADMIN_URL", "").strip().rstrip("/")
    secret = os.environ.get("ARCADE_RELAY_ADMIN_SECRET", "").strip()
    if not raw or len(secret) < 16:
        return None
    parts = urlsplit(raw)
    if parts.scheme not in ("http", "https") or not _is_private_admin_host(parts.hostname):
        return None
    return raw, secret


def _wt_admin_post_async(action: str, path: str, payload: dict[str, Any]) -> None:
    cfg = wt_relay_admin_config()
    if cfg is None:
        return
    base, secret = cfg
    body = json.dumps(payload, separators=(",", ":")).encode("utf-8")

    def _send() -> None:
        req = UrlRequest(
            f"{base}{path}",
            data=body,
            headers={"Authorization": f"Bearer {secret}", "Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urlopen(req, timeout=1.5):
                pass
        except Exception as exc:
            logger.warning("arcade wt relay admin %s failed (%s)", action, type(exc).__name__)

    threading.Thread(target=_send, daemon=True).start()


def wt_relay_notify_close(code: str, reason: str) -> None:
    if ROOM_CODE_RE.fullmatch(code):
        with _wt_peers_lock:
            _wt_peers_cache.pop(code, None)
            _wt_peers_backoff_until.pop(code, None)
            _wt_peers_failures.pop(code, None)
        _wt_admin_post_async("close", f"/internal/rooms/{code}/close", {"reason": reason})


def wt_relay_notify_kick(code: str, user_id: str, reason: str, *, membership_seq: int = 0) -> None:
    if ROOM_CODE_RE.fullmatch(code) and user_id:
        payload: dict[str, Any] = {"user_id": user_id, "reason": reason}
        if membership_seq > 0:
            payload["membership_seq"] = int(membership_seq)
        _wt_admin_post_async("kick", f"/internal/rooms/{code}/kick", payload)


def wt_relay_notify_start(code: str, payload: dict[str, Any]) -> None:
    if ROOM_CODE_RE.fullmatch(code):
        _wt_admin_post_async("start", f"/internal/rooms/{code}/start", payload)


def wt_relay_ready() -> bool:
    """Whether a new room can go to the Go relay: every setting is there, and it answered a few seconds ago at most.

    Blocks for up to 0.7 s, so call it off the event loop.
    """
    global _wt_health
    cfg = wt_relay_admin_config()
    if cfg is None or wt_relay_base_url() is None or _wt_ticket_secret() is None:
        return False
    known = _wt_health
    if known is not None and time.monotonic() - known[0] < _WT_HEALTH_TTL_S:
        return known[1]
    base, secret = cfg
    try:
        with urlopen(UrlRequest(f"{base}/internal/health", headers={"Authorization": f"Bearer {secret}"}), timeout=0.7):
            healthy = True
    except Exception as exc:
        logger.warning("arcade wt relay does not answer (%s), new rooms use the built-in one", type(exc).__name__)
        healthy = False
    _wt_health = (time.monotonic(), healthy)
    return healthy


def wt_relay_look(codes: list[str]) -> None:
    """Ask the Go relay who is in these rooms right now, for a list somebody is about to see.

    Blocks for up to 0.5 s when the relay does not answer, so call it off the event loop.
    """
    for code in codes:
        fetch = _wt_peers_fetch(code, _WT_PEERS_LOOK_TTL_S)
        if fetch is not None and not fetch():
            return


def wt_relay_refresh_peers_async(code: str) -> None:
    """Refresh active peer user_ids for a room off the event loop with per-room dedup and backoff."""
    fetch = _wt_peers_fetch(code, _WT_PEERS_CACHE_TTL_S)
    if fetch is not None:
        threading.Thread(target=fetch, daemon=True).start()


def _wt_peers_fetch(code: str, max_age_s: float) -> Callable[[], bool] | None:
    """The request for a room's snapshot, or None while one runs, after a failure, or with a recent one here."""
    cfg = wt_relay_admin_config()
    if cfg is None or not ROOM_CODE_RE.fullmatch(code):
        return None
    now = time.monotonic()
    with _wt_peers_lock:
        if code in _wt_peers_inflight:
            return None
        if _wt_peers_backoff_until.get(code, 0.0) > now:
            return None
        cached = _wt_peers_cache.get(code)
        if cached is not None and now - cached[0] < max_age_s:
            return None
        _wt_peers_inflight.add(code)

    base, secret = cfg

    def _fetch() -> bool:
        req = UrlRequest(
            f"{base}/internal/rooms/{code}/peers",
            headers={"Authorization": f"Bearer {secret}"},
            method="GET",
        )
        try:
            with urlopen(req, timeout=0.5) as resp:
                data = json.loads(resp.read(16384).decode("utf-8"))
            user_ids = data.get("user_ids")
            if isinstance(user_ids, list):
                peers = {str(uid) for uid in user_ids if isinstance(uid, str)}
                with _wt_peers_lock:
                    _wt_peers_cache[code] = (time.monotonic(), peers)
                    _wt_peers_backoff_until.pop(code, None)
                    _wt_peers_failures.pop(code, None)
            return True
        except Exception as exc:
            logger.warning("arcade wt relay admin peers failed (%s)", type(exc).__name__)
            with _wt_peers_lock:
                _wt_peers_backoff_until[code] = time.monotonic() + _WT_PEERS_BACKOFF_S
            return False
        finally:
            with _wt_peers_lock:
                _wt_peers_inflight.discard(code)

    return _fetch


def wt_relay_sweep_state(code: str, *, need_fresh: bool = True) -> tuple[set[str] | None, bool]:
    """Return (fresh_live_peers, hold_off) for non-blocking sweep() presence checks.

    When the admin bridge is configured and the peer snapshot is missing or stale, triggers an async
    refresh. When need_fresh is True (someone in the room would otherwise be closed/timed out),
    returns hold_off=True until a fresh answer arrives or at least _WT_PEERS_MIN_UNANSWERED_CHECKS
    continued unanswered checks span _WT_PEERS_UNREACHABLE_HOLD_S (resetting the failure clock after
    any quiet gap longer than _WT_PEERS_FAIL_GAP_RESET_S).
    """
    if wt_relay_admin_config() is None or not ROOM_CODE_RE.fullmatch(code):
        return None, False
    now = time.monotonic()
    hold_off = False
    with _wt_peers_lock:
        cached = _wt_peers_cache.get(code)
        if cached is not None and now - cached[0] < _WT_PEERS_CACHE_TTL_S:
            _wt_peers_failures.pop(code, None)
            return set(cached[1]), False
        if need_fresh:
            prev = _wt_peers_failures.get(code)
            if prev is None or (now - prev[1]) > _WT_PEERS_FAIL_GAP_RESET_S:
                first_mono, count = now, 1
            else:
                first_mono, count = prev[0], prev[2] + 1
            hold_off = (count < _WT_PEERS_MIN_UNANSWERED_CHECKS) or ((now - first_mono) < _WT_PEERS_UNREACHABLE_HOLD_S)
            if hold_off:
                _wt_peers_failures[code] = (first_mono, now, count)
            else:
                _wt_peers_failures.pop(code, None)
    wt_relay_refresh_peers_async(code)
    return None, hold_off


def wt_relay_note_join(code: str, user_id: str) -> None:
    """The relay is letting this player in: count them at once. The next look at the room asks it again."""
    with _wt_peers_lock:
        _, peers = _wt_peers_cache.get(code, (0.0, set()))
        _wt_peers_cache[code] = (time.monotonic() - _WT_PEERS_LOOK_TTL_S + _WT_PEERS_JOIN_TTL_S, peers | {user_id})


def wt_relay_known_peers(code: str) -> set[str]:
    """Who was in the room when the Go relay last said so, for display: an old answer beats an empty one."""
    with _wt_peers_lock:
        at, peers = _wt_peers_cache.get(code, (0.0, set()))
    return set(peers) if time.monotonic() - at < _WT_PEERS_LAST_KNOWN_S else set()


def wt_relay_cached_peers(code: str) -> set[str] | None:
    """Non-blocking cache read for active Go relay peers; triggers an async refresh if stale."""
    peers, _ = wt_relay_sweep_state(code)
    return peers


def wt_relay_csp_origins() -> list[str]:
    """Return ['https://<host>', 'wss://<host>'] when ARCADE_WT_RELAY_URL is configured, else []."""
    base = wt_relay_base_url()
    if not base:
        return []
    host = urlsplit(base).netloc
    return [f"https://{host}", f"wss://{host}"]


def _wt_ticket_secret() -> str | None:
    secret = os.environ.get("ARCADE_RELAY_TICKET_SECRET", "").strip()
    return secret if len(secret) >= 16 else None


def issue_wt_relay_ticket(
    *,
    code: str,
    user_id: str,
    profile: str,
    seat_id: int,
    is_host: bool,
    name: str,
    max_players: int,
    membership_seq: int = 0,
    ttl_seconds: int = WT_TICKET_TTL_SECONDS,
) -> dict[str, Any] | None:
    """Sign a short-lived stateless wt2 HMAC ticket for projects/arcade-relay/ when explicitly configured.

    Uses dedicated ARCADE_RELAY_TICKET_SECRET only (never SUPABASE_SERVICE_KEY or ARCADE_PROFILE_TOKEN_SECRET).
    """
    secret = _wt_ticket_secret()
    if secret is None or profile not in WT_PROFILES or not ROOM_CODE_RE.fullmatch(code):
        return None
    now_unix = int(time.time())
    exp = now_unix + max(30, min(WT_TICKET_MAX_TTL_SECONDS, int(ttl_seconds)))
    claims: dict[str, Any] = {
        "r": code,
        "u": str(user_id)[:64],
        "i": now_unix,
        "e": exp,
        "p": profile,
        "id": int(seat_id),
        "h": bool(is_host),
        "n": truncate_utf8(name, 64),
        "m": max(1, min(18, int(max_players))),
    }
    if membership_seq > 0:
        claims["s"] = int(membership_seq)
    raw = json.dumps(claims, separators=(",", ":")).encode("utf-8")
    payload = base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")
    key = hashlib.sha256(f"{WT_TICKET_KEY_DOMAIN}:{secret}".encode("utf-8")).digest()
    sig = base64.urlsafe_b64encode(
        hmac.new(key, payload.encode("ascii"), hashlib.sha256).digest()[:16]
    ).decode("ascii").rstrip("=")
    return {"ticket": f"{WT_TICKET_PREFIX}{payload}.{sig}", "expires_at": exp}


def wt_relay_descriptor(
    *,
    code: str,
    user_id: str,
    profile: str,
    seat_id: int,
    is_host: bool,
    name: str,
    max_players: int,
    membership_seq: int = 0,
) -> dict[str, Any] | None:
    """Return optional WebTransport + sidecar WebSocket endpoints & wt2 ticket when enabled.

    Without the admin bridge a kick or a closed room would never reach the relay, so there is no offer then.
    """
    base = wt_relay_base_url()
    if not base or wt_relay_admin_config() is None:
        return None
    issued = issue_wt_relay_ticket(
        code=code,
        user_id=user_id,
        profile=profile,
        seat_id=seat_id,
        is_host=is_host,
        name=name,
        max_players=max_players,
        membership_seq=membership_seq,
    )
    if issued is None:
        return None
    parts = urlsplit(base)
    ws_base = f"wss://{parts.netloc}{parts.path}"
    return {
        "profile": profile,
        "wt_url": f"{base}/wt/{profile}/{code}",
        "ws_url": f"{ws_base}/ws/{profile}/{code}",
        "ticket": issued["ticket"],
        "expires_at": issued["expires_at"],
    }


def env_int(name: str, default: int, low: int, high: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        return max(low, min(high, int(raw)))
    except ValueError:
        return default


def room_store(conn: HTTPConnection) -> Store:
    return Store(conn.app.state.mcp_supabase)


async def display_name(state: Store, user_id: str, fallback: str = "Trooper") -> str:
    return (await run_in_threadpool(state.display_name, user_id)) or fallback


def checked_code(code: str, label: str = "Battlefront") -> str:
    if not ROOM_CODE_RE.fullmatch(code):
        raise HTTPException(404, f"{label} room not found or closed.")
    return code


class RelayTicketSigner:
    """Domain-separated HMAC-SHA256 signer for short-lived room relay tickets."""

    def __init__(self, *, prefix: str, key_domain: str, ttl_seconds: int = RELAY_TICKET_TTL_SECONDS):
        self.prefix = prefix
        self.key_domain = key_domain
        self.ttl_seconds = ttl_seconds
        self.pattern = re.compile(rf"^{re.escape(prefix)}[A-Za-z0-9_-]{{16,400}}\.[A-Za-z0-9_-]{{22}}$")
        self._fallback_key = secrets.token_bytes(32)

    def _key(self) -> bytes:
        material = os.environ.get("ARCADE_PROFILE_TOKEN_SECRET") or os.environ.get("SUPABASE_SERVICE_KEY") or ""
        if material:
            return hashlib.sha256(f"{self.key_domain}:{material}".encode("utf-8")).digest()
        return self._fallback_key

    def _sign(self, payload: str) -> str:
        digest = hmac.new(self._key(), payload.encode("ascii"), hashlib.sha256).digest()[:16]
        return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")

    def issue(self, code: str, user_id: str, *, ttl_seconds: int | None = None) -> dict[str, Any]:
        if not ROOM_CODE_RE.fullmatch(code):
            raise ValueError("Invalid room code")
        ttl = self.ttl_seconds if ttl_seconds is None else ttl_seconds
        exp = int(time.time()) + max(60, int(ttl))
        raw = json.dumps({"r": code, "u": str(user_id)[:64], "e": exp}, separators=(",", ":")).encode("utf-8")
        payload = base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")
        return {"ticket": f"{self.prefix}{payload}.{self._sign(payload)}", "expires_at": exp}

    def verify(self, ticket: Any) -> dict[str, Any] | None:
        if not isinstance(ticket, str) or not self.pattern.fullmatch(ticket):
            return None
        payload, _, sig = ticket.removeprefix(self.prefix).partition(".")
        if not hmac.compare_digest(sig, self._sign(payload)):
            return None
        try:
            claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)).decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return None
        if not isinstance(claims, dict):
            return None
        code, user_id, exp = claims.get("r"), claims.get("u"), claims.get("e")
        if (
            not isinstance(code, str) or not ROOM_CODE_RE.fullmatch(code)
            or not isinstance(user_id, str) or not user_id
            or not isinstance(exp, int) or isinstance(exp, bool) or exp < int(time.time())
        ):
            return None
        return {"room": code, "user_id": user_id, "expires_at": exp}


class ReadyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ready: bool


class KickRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    user_id: str = Field(min_length=1, max_length=64)
    ban: bool = False


class BaseRoomHub:
    """Shared sweep, member ready/launch, kick/ban, leave, and close logic for relay-backed room hubs."""

    label = "Arcade"

    def __init__(
        self,
        *,
        max_rooms: int,
        host_grace_s: float = HOST_GRACE_SECONDS,
        member_stale_s: float = MEMBER_STALE_SECONDS,
        room_idle_ttl_s: float | None = None,
        clock: Callable[[], float] = time.time,
    ):
        self.max_rooms = max_rooms
        self.host_grace_s = host_grace_s
        self.member_stale_s = member_stale_s
        self.room_idle_ttl_s = room_idle_ttl_s
        self.clock = clock
        self.rooms: dict[str, Any] = {}
        self.relay: Any = None

    @staticmethod
    def _present(member: Any, now: float, grace: float) -> bool:
        return member.relay_connected or member.loading_until > now or member.last_seen_at >= now - grace

    @staticmethod
    def _touch(room: Any, now: float) -> None:
        if hasattr(room, "touched_at"):
            room.touched_at = now

    def on_wt_relay(self, room: Any) -> bool:
        """Whether the room's players may be on the Go relay. A game that ties each room to one relay says which."""
        return True

    def wt_joined(self, member: Any) -> None:
        """The Go relay lets this player in, so they are done loading."""
        member.loading_until = 0.0
        member.last_seen_at = self.clock()

    def wt_looked(self, room: Any, live: set[str], now: float) -> None:
        """The Go relay said who is connected."""
        for uid in live:
            member = room.members.get(uid)
            if member is not None:
                member.last_seen_at = now
        if live:
            self._touch(room, now)

    def _relay_member_key(self, member: Any) -> Any:
        return member.user_id

    def serialize(self, room: Any, *, viewer_user_id: str | None = None) -> dict[str, Any]:
        raise NotImplementedError

    def sweep(self) -> None:
        now = self.clock()
        for code in list(self.rooms):
            room = self.rooms[code]
            host = room.members.get(room.host_user_id)
            someone_absent = (
                host is None
                or not self._present(host, now, self.host_grace_s)
                or (
                    self.room_idle_ttl_s is not None
                    and hasattr(room, "touched_at")
                    and not any(m.relay_connected for m in room.members.values())
                    and room.touched_at < now - self.room_idle_ttl_s
                )
                or any(
                    m.user_id != room.host_user_id and not self._present(m, now, self.member_stale_s)
                    for m in room.members.values()
                )
            )
            live_wt, hold_off = wt_relay_sweep_state(code, need_fresh=someone_absent) if self.on_wt_relay(room) else (None, False)
            if live_wt is not None:
                self.wt_looked(room, live_wt, now)
            if hold_off:
                continue
            if host is None or not self._present(host, now, self.host_grace_s):
                self._close(room, "host_left")
                continue
            if self.room_idle_ttl_s is not None and hasattr(room, "touched_at"):
                connected = any(m.relay_connected for m in room.members.values())
                if not connected and room.touched_at < now - self.room_idle_ttl_s:
                    self._close(room, "expired")
                    continue
            for member in list(room.members.values()):
                if member.user_id != room.host_user_id and not self._present(member, now, self.member_stale_s):
                    self._remove(room, member, "timeout")

    def _room_not_found(self) -> HTTPException:
        return HTTPException(404, f"{self.label} room not found or closed.")

    def _room(self, code: str) -> Any:
        self.sweep()
        room = self.rooms.get(code)
        if room is None:
            raise self._room_not_found()
        return room

    def _hosted_room(self, code: str, user_id: str) -> Any:
        room = self._room(code)
        if room.host_user_id != user_id:
            raise HTTPException(403, "Only the room host can do that.")
        return room

    def _require_member(self, room: Any, user_id: str) -> Any:
        member = room.members.get(user_id)
        if member is None:
            raise HTTPException(403, "Join the room first.")
        return member

    def _check_create_capacity(self, user_id: str) -> None:
        self.sweep()
        if any(room.host_user_id == user_id for room in self.rooms.values()):
            raise HTTPException(409, f"You already host a {self.label} room. Close it first.")
        if len(self.rooms) >= self.max_rooms:
            raise HTTPException(429, f"All {self.label} rooms are busy right now. Try again soon.")

    def _allocate_code(self, prefix: str) -> str:
        code = f"{prefix}-{secrets.token_hex(3)}"
        while code in self.rooms:
            code = f"{prefix}-{secrets.token_hex(3)}"
        return code

    def set_ready(self, code: str, *, user_id: str, ready: bool) -> dict[str, Any]:
        room = self._room(code)
        member = self._require_member(room, user_id)
        now = self.clock()
        member.ready = ready
        member.last_seen_at = now
        self._touch(room, now)
        return self.serialize(room, viewer_user_id=user_id)

    def launch(self, code: str, *, user_id: str) -> dict[str, Any]:
        room = self._room(code)
        member = self._require_member(room, user_id)
        now = self.clock()
        member.loading_until = now + LOADING_GRACE_SECONDS
        self._touch(room, now)
        return self.serialize(room, viewer_user_id=user_id)

    def kick(self, code: str, *, user_id: str, target_user_id: str, ban: bool) -> dict[str, Any]:
        room = self._hosted_room(code, user_id)
        if target_user_id == user_id:
            raise HTTPException(400, "The host cannot remove themselves. Close the room instead.")
        target = room.members.get(target_user_id)
        if target is None:
            raise HTTPException(404, "That player is not in this room.")
        if ban:
            room.banned.add(target_user_id)
        self._remove(room, target, "banned" if ban else "kicked")
        self._touch(room, self.clock())
        return self.serialize(room, viewer_user_id=user_id)

    def leave(self, code: str, *, user_id: str) -> dict[str, Any]:
        self.sweep()
        room = self.rooms.get(code)
        if room is None:
            return {"left": True, "closed": True}
        if room.host_user_id == user_id:
            self._close(room, "host_left")
            return {"left": True, "closed": True}
        member = room.members.get(user_id)
        if member is not None:
            self._remove(room, member, "left")
            self._touch(room, self.clock())
        return {"left": True, "closed": False}

    def close(self, code: str, *, user_id: str) -> dict[str, Any]:
        room = self._hosted_room(code, user_id)
        self._close(room, "closed_by_host")
        return {"closed": True}

    def _remove(self, room: Any, member: Any, reason: str) -> None:
        room.members.pop(member.user_id, None)
        if self.relay is not None:
            self.relay.member_removed(room.code, self._relay_member_key(member), reason)
        wt_relay_notify_kick(
            room.code,
            member.user_id,
            reason,
            membership_seq=getattr(member, "membership_seq", 0),
        )

    def _close(self, room: Any, reason: str) -> None:
        self.rooms.pop(room.code, None)
        if self.relay is not None:
            self.relay.room_closed(room.code, reason)
        wt_relay_notify_close(room.code, reason)
