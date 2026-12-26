"""Token hashing, self-contained layout helpers, and snapshot validation for Cozy Home."""
from __future__ import annotations

from collections import deque
from datetime import datetime, timezone
import hashlib
import hmac
import math
import re
import secrets
import threading
import time
from typing import Any


TOKEN_PREFIX = "cch_"
ALLOWED_SOURCE_MODES = {"simulated", "hybrid", "live"}
ALLOWED_WINDOW_EDGES = {"north", "south", "east", "west"}
ALLOWED_FURNITURE_TYPES = {
    "sofa",
    "coffee_table",
    "desk",
    "chair",
    "bed",
    "nightstand",
    "kitchen_counter",
    "island",
    "fridge",
    "vanity",
    "tub",
    "console",
    "rug",
    "plant",
    "dining_table",
}
ALLOWED_ROTATIONS = {0, 90, 180, 270}
MAX_DEVICES = 120
MAX_ROOMS = 20
MAX_FURNITURE = 60
MAX_HISTORY = 240
MAX_EVENTS = 100
INGEST_RATE_LIMIT_MAX = 120
INGEST_RATE_LIMIT_WINDOW_SECONDS = 60.0
_PRIVATE_IP_RE = re.compile(r"\b(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3})\b")
_rate_lock = threading.Lock()
_ingest_timestamps: dict[str, deque[float]] = {}

DEFAULT_LAYOUT: dict[str, Any] = {
    "rooms": [
        {"id": "living_room", "name": "Living / Office", "x": 0, "y": 0, "w": 60, "h": 56},
        {"id": "kitchen", "name": "Kitchen", "x": 0, "y": 56, "w": 35, "h": 44},
        {"id": "entry", "name": "Entry", "x": 35, "y": 56, "w": 25, "h": 44},
        {"id": "bathroom", "name": "Bathroom", "x": 60, "y": 56, "w": 40, "h": 44},
        {"id": "bedroom", "name": "Bedroom", "x": 60, "y": 0, "w": 40, "h": 56},
    ]
}


class HomeError(Exception):
    pass


class HomeAuthError(HomeError):
    pass


def hash_token(token: str) -> str:
    # 256-bit random bearer token (secrets.token_urlsafe); same pattern as maple/espn.
    return hashlib.sha256(token.encode("utf-8")).hexdigest()  # codeql[py/weak-sensitive-data-hashing]


def mint_ingest_token() -> str:
    return TOKEN_PREFIX + secrets.token_urlsafe(32)


def get_or_create_profile(supabase, owner_user_id: str) -> dict[str, Any]:
    res = (
        supabase.table("smart_home_profiles")
        .select("id,owner_user_id,name,layout,device_pins,ingest_token_prefix,created_at,updated_at")
        .eq("owner_user_id", str(owner_user_id))
        .execute()
    )
    rows = res.data or []
    if rows:
        row = rows[0]
        if not isinstance(row.get("layout"), dict) or not row["layout"].get("rooms"):
            row["layout"] = DEFAULT_LAYOUT
        if not isinstance(row.get("device_pins"), dict):
            row["device_pins"] = {}
        return row
    created = (
        supabase.table("smart_home_profiles")
        .insert(
            {
                "owner_user_id": str(owner_user_id),
                "name": "My Home",
                "layout": DEFAULT_LAYOUT,
                "device_pins": {},
            }
        )
        .execute()
    )
    data = created.data or []
    if not data:
        raise HomeError("could not create home profile")
    row = data[0]
    if not isinstance(row.get("layout"), dict) or not row["layout"].get("rooms"):
        row["layout"] = DEFAULT_LAYOUT
    row.setdefault("device_pins", {})
    return row


def normalize_layout(raw_layout: Any) -> dict[str, Any]:
    if not isinstance(raw_layout, dict):
        raise HomeError("layout must be an object")
    rooms = raw_layout.get("rooms")
    if not isinstance(rooms, list) or not (1 <= len(rooms) <= MAX_ROOMS):
        raise HomeError("layout.rooms must contain 1 to 20 rooms")
    cleaned = []
    seen_ids: set[str] = set()
    for room in rooms:
        if not isinstance(room, dict):
            raise HomeError("room must be an object")
        rid = str(room.get("id") or "").strip()[:48]
        name = str(room.get("name") or "").strip()[:60]
        if not rid or not name or rid in seen_ids:
            raise HomeError("each room requires a unique id and name")
        seen_ids.add(rid)
        vals = {}
        for k in ("x", "y", "w", "h"):
            v = room.get(k)
            if not isinstance(v, (int, float)) or isinstance(v, bool):
                raise HomeError(f"room.{k} must be numeric")
            vals[k] = round(float(v), 2)
        if not (0 <= vals["x"] < 100 and 0 <= vals["y"] < 100 and 4 <= vals["w"] <= 100 and 4 <= vals["h"] <= 100):
            raise HomeError("room dimensions out of range")
        item: dict[str, Any] = {"id": rid, "name": name, **vals}
        if "windows" in room and room["windows"] is not None:
            raw_windows = room["windows"]
            if not isinstance(raw_windows, list) or len(raw_windows) > 4:
                raise HomeError("room.windows must be a list of edges")
            edges: list[str] = []
            for edge in raw_windows:
                if not isinstance(edge, str) or edge not in ALLOWED_WINDOW_EDGES:
                    raise HomeError(f"invalid window edge: {edge}")
                if edge not in edges:
                    edges.append(edge)
            item["windows"] = edges
        cleaned.append(item)

    result: dict[str, Any] = {"rooms": cleaned}

    if raw_layout.get("version") in (1, 2):
        result["version"] = int(raw_layout["version"])

    if "furniture" in raw_layout and raw_layout["furniture"] is not None:
        raw_furniture = raw_layout["furniture"]
        if not isinstance(raw_furniture, list) or len(raw_furniture) > MAX_FURNITURE:
            raise HomeError("layout.furniture must be a list of up to 60 items")
        cleaned_furniture: list[dict[str, Any]] = []
        seen_furn: set[str] = set()
        for piece in raw_furniture:
            if not isinstance(piece, dict):
                raise HomeError("furniture item must be an object")
            fid = str(piece.get("id") or "").strip()[:48]
            ftype = str(piece.get("type") or "").strip()
            if not fid or fid in seen_furn or ftype not in ALLOWED_FURNITURE_TYPES:
                raise HomeError("invalid furniture id or type")
            seen_furn.add(fid)
            coords: dict[str, float] = {}
            for k in ("x", "y", "w", "h"):
                v = piece.get(k)
                if not isinstance(v, (int, float)) or isinstance(v, bool) or not math.isfinite(v):
                    raise HomeError(f"furniture.{k} must be numeric")
                coords[k] = round(float(v), 2)
            if not (0 <= coords["x"] < 100 and 0 <= coords["y"] < 100 and 1 <= coords["w"] <= 100 and 1 <= coords["h"] <= 100):
                raise HomeError("furniture dimensions out of range")
            rot = piece.get("rotation", 0)
            if isinstance(rot, bool) or not isinstance(rot, (int, float)) or int(rot) not in ALLOWED_ROTATIONS:
                raise HomeError("furniture.rotation must be 0, 90, 180, or 270")
            entry: dict[str, Any] = {
                "id": fid,
                "type": ftype,
                **coords,
                "rotation": int(rot),
            }
            if isinstance(piece.get("room"), str) and piece["room"].strip():
                entry["room"] = piece["room"].strip()[:48]
            if isinstance(piece.get("label"), str) and piece["label"].strip():
                entry["label"] = piece["label"].strip()[:40]
            cleaned_furniture.append(entry)
        result["furniture"] = cleaned_furniture

    return result


def normalize_device_pins(raw_pins: Any) -> dict[str, dict[str, float]]:
    if not isinstance(raw_pins, dict) or len(raw_pins) > MAX_DEVICES:
        raise HomeError("pins must be an object mapping entity_id to {x_pct, y_pct}")
    cleaned: dict[str, dict[str, float]] = {}
    for entity_id, coords in raw_pins.items():
        if not isinstance(entity_id, str) or not entity_id.strip() or len(entity_id) > 120:
            raise HomeError("invalid entity_id in pins")
        if not isinstance(coords, dict):
            raise HomeError("pin value must be an object")
        x = coords.get("x_pct")
        y = coords.get("y_pct")
        if not isinstance(x, (int, float)) or isinstance(x, bool) or not isinstance(y, (int, float)) or isinstance(y, bool):
            raise HomeError("pin coordinates must be numeric")
        cleaned[entity_id.strip()] = {
            "x_pct": round(max(0.0, min(100.0, float(x))), 2),
            "y_pct": round(max(0.0, min(100.0, float(y))), 2),
        }
    return cleaned


def apply_pin_overrides(snapshot: dict[str, Any] | None, pins: dict[str, dict[str, float]]) -> dict[str, Any] | None:
    if not snapshot or not pins:
        return snapshot
    devices = []
    for dev in snapshot.get("devices") or []:
        override = pins.get(dev.get("entity_id"))
        if override:
            devices.append({**dev, "x_pct": override["x_pct"], "y_pct": override["y_pct"]})
        else:
            devices.append(dev)
    return {**snapshot, "devices": devices}


def rotate_ingest_token(supabase, owner_user_id: str) -> dict[str, Any]:
    profile = get_or_create_profile(supabase, owner_user_id)
    token = mint_ingest_token()
    now_iso = datetime.now(timezone.utc).isoformat()
    supabase.table("smart_home_profiles").update(
        {
            "ingest_token_hash": hash_token(token),
            "ingest_token_prefix": token[:12],
            "updated_at": now_iso,
        }
    ).eq("id", profile["id"]).eq("owner_user_id", str(owner_user_id)).execute()
    return {"token": token, "token_prefix": token[:12]}


def revoke_ingest_token(supabase, owner_user_id: str) -> dict[str, Any]:
    profile = get_or_create_profile(supabase, owner_user_id)
    now_iso = datetime.now(timezone.utc).isoformat()
    supabase.table("smart_home_profiles").update(
        {
            "ingest_token_hash": None,
            "ingest_token_prefix": None,
            "updated_at": now_iso,
        }
    ).eq("id", profile["id"]).eq("owner_user_id", str(owner_user_id)).execute()
    return {"revoked": True}


def resolve_home_by_token(supabase, token: str) -> dict[str, Any]:
    """Resolve an outbound ingest bearer token via constant-time hash match.

    Callers must pass an uncached Supabase client (`app.state.smart_home_supabase`)
    so revoked tokens stop working immediately (docs/security.md).
    """
    if not token or not token.startswith(TOKEN_PREFIX) or len(token) < 20 or len(token) > 128:
        raise HomeAuthError("invalid ingest token")
    wanted = hash_token(token)
    res = (
        supabase.table("smart_home_profiles")
        .select("id,owner_user_id,name,ingest_token_hash")
        .eq("ingest_token_hash", wanted)
        .execute()
    )
    for row in res.data or []:
        stored = row.get("ingest_token_hash")
        if stored and hmac.compare_digest(str(stored), wanted):
            return {"id": row["id"], "owner_user_id": row["owner_user_id"], "name": row.get("name")}
    raise HomeAuthError("unknown ingest token")


def check_ingest_rate_limit(
    home_id: str,
    *,
    now: float | None = None,
    limit: int = INGEST_RATE_LIMIT_MAX,
    window_seconds: float = INGEST_RATE_LIMIT_WINDOW_SECONDS,
) -> tuple[bool, int]:
    """Enforce a per-home sliding-window ingest rate limit.

    Returns `(allowed, retry_after_seconds)`.
    """
    ts = time.monotonic() if now is None else now
    cutoff = ts - window_seconds
    key = str(home_id)
    with _rate_lock:
        if len(_ingest_timestamps) > 1000:
            stale = [k for k, dq in _ingest_timestamps.items() if not dq or dq[-1] <= cutoff]
            for k in stale:
                del _ingest_timestamps[k]
        bucket = _ingest_timestamps.get(key)
        if bucket is None:
            bucket = deque()
            _ingest_timestamps[key] = bucket
        while bucket and bucket[0] <= cutoff:
            bucket.popleft()
        if len(bucket) >= limit:
            retry_after = max(1, math.ceil(bucket[0] + window_seconds - ts))
            return False, retry_after
        bucket.append(ts)
        return True, 0


def reset_rate_limits() -> None:
    with _rate_lock:
        _ingest_timestamps.clear()


def compute_state_etag(profile: dict[str, Any], snapshot: dict[str, Any] | None) -> str:
    parts = (
        str(profile.get("id") or ""),
        str(profile.get("updated_at") or ""),
        str((snapshot or {}).get("received_at") or ""),
        str((snapshot or {}).get("captured_at") or ""),
    )
    digest = hashlib.sha256("|".join(parts).encode("utf-8")).hexdigest()[:32]
    return f'W/"{digest}"'


def etag_matches(if_none_match: str | None, etag: str) -> bool:
    if not if_none_match:
        return False
    target = etag.removeprefix("W/")
    for raw in if_none_match.split(","):
        candidate = raw.strip()
        if not candidate:
            continue
        if candidate == "*" or candidate.removeprefix("W/") == target:
            return True
    return False


def _extract_numeric(attrs: dict[str, Any], *keys: str) -> float | None:
    for key in keys:
        val = attrs.get(key)
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            return float(val)
    return None


def compute_room_summary(snapshot: dict[str, Any] | None) -> dict[str, dict[str, Any]]:
    if not snapshot:
        return {}
    devices = snapshot.get("devices") or []
    summary: dict[str, dict[str, Any]] = {}
    for dev in devices:
        if not isinstance(dev, dict):
            continue
        room = str(dev.get("room") or "living_room")
        entry = summary.get(room)
        if entry is None:
            entry = {
                "count": 0,
                "live_count": 0,
                "lights_on": 0,
                "active_leaks": 0,
            }
            summary[room] = entry

        entry["count"] += 1
        if dev.get("hardware_status") == "live":
            entry["live_count"] += 1

        category = dev.get("category")
        state = dev.get("state")
        attrs = dev.get("attributes") if isinstance(dev.get("attributes"), dict) else {}

        if category in ("light", "plug") and state == "on":
            entry["lights_on"] += 1
        elif category == "leak" and state == "wet":
            entry["active_leaks"] += 1
        elif category == "climate":
            temp = _extract_numeric(attrs, "temp_f", "current_temp_f", "current_temperature", "temperature")
            if temp is not None and "temp_f" not in entry:
                entry["temp_f"] = round(temp, 1)
        elif category == "air_quality":
            co2 = _extract_numeric(attrs, "co2_ppm", "co2")
            if co2 is not None and "co2_ppm" not in entry:
                entry["co2_ppm"] = round(co2, 1) if co2 % 1 else int(co2)
    return summary


def validate_ingest_payload(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise HomeError("payload must be an object")

    source_mode = str(payload.get("source_mode") or "simulated")
    if source_mode not in ALLOWED_SOURCE_MODES:
        raise HomeError("unsupported source_mode")

    captured_at = payload.get("captured_at") or datetime.now(timezone.utc).isoformat()
    if not isinstance(captured_at, str) or len(captured_at) > 64:
        raise HomeError("invalid captured_at")

    summary = payload.get("summary")
    devices = payload.get("devices")
    history = payload.get("history", [])
    events = payload.get("events", [])

    if not isinstance(summary, dict):
        raise HomeError("summary must be an object")
    if not isinstance(devices, list) or len(devices) > MAX_DEVICES:
        raise HomeError("devices must be a bounded list")
    if not isinstance(history, list) or len(history) > MAX_HISTORY:
        raise HomeError("history must be a bounded list")
    if not isinstance(events, list) or len(events) > MAX_EVENTS:
        raise HomeError("events must be a bounded list")

    # Reject accidental LAN IP leakage in outbound telemetry
    if _PRIVATE_IP_RE.search(str(payload)):
        raise HomeError("private LAN IP addresses are not permitted in outbound telemetry")

    sanitized_devices = []
    for item in devices:
        if not isinstance(item, dict) or not isinstance(item.get("entity_id"), str):
            raise HomeError("every device requires an entity_id")
        x_pct = item.get("x_pct", 50)
        y_pct = item.get("y_pct", 50)
        if (
            not isinstance(x_pct, (int, float))
            or isinstance(x_pct, bool)
            or not isinstance(y_pct, (int, float))
            or isinstance(y_pct, bool)
        ):
            raise HomeError("device pin coordinates must be numeric")
        sanitized_devices.append(
            {
                "entity_id": item["entity_id"][:120],
                "name": str(item.get("name") or item["entity_id"])[:80],
                "room": str(item.get("room") or "living_room")[:40],
                "category": str(item.get("category") or "sensor")[:32],
                "state": str(item.get("state") or "unknown")[:40],
                "hardware_status": "live" if item.get("hardware_status") == "live" else "simulated",
                "x_pct": max(0.0, min(100.0, float(x_pct))),
                "y_pct": max(0.0, min(100.0, float(y_pct))),
                "attributes": item.get("attributes") if isinstance(item.get("attributes"), dict) else {},
            }
        )

    return {
        "source_mode": source_mode,
        "captured_at": captured_at,
        "summary": summary,
        "devices": sanitized_devices,
        "history": history,
        "events": events,
    }


def save_snapshot(supabase, home_id: str, validated: dict[str, Any]) -> dict[str, Any]:
    now_iso = datetime.now(timezone.utc).isoformat()
    row = {
        "home_id": str(home_id),
        "source_mode": validated["source_mode"],
        "captured_at": validated["captured_at"],
        "summary": validated["summary"],
        "devices": validated["devices"],
        "history": validated["history"],
        "events": validated["events"],
        "received_at": now_iso,
    }
    supabase.table("smart_home_snapshots").upsert(row, on_conflict="home_id").execute()
    return {
        "ok": True,
        "home_id": str(home_id),
        "source_mode": validated["source_mode"],
        "devices": len(validated["devices"]),
        "received_at": now_iso,
    }


def get_latest_snapshot(supabase, home_id: str) -> dict[str, Any] | None:
    res = (
        supabase.table("smart_home_snapshots")
        .select("source_mode,captured_at,summary,devices,history,events,received_at")
        .eq("home_id", str(home_id))
        .execute()
    )
    rows = res.data or []
    return rows[0] if rows else None
