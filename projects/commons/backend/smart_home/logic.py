"""Token hashing, self-contained layout helpers, and snapshot validation for Cozy Home."""
from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import hmac
import re
import secrets
from typing import Any


TOKEN_PREFIX = "cch_"
ALLOWED_SOURCE_MODES = {"simulated", "hybrid", "live"}
MAX_DEVICES = 120
MAX_ROOMS = 20
MAX_HISTORY = 240
MAX_EVENTS = 100
_PRIVATE_IP_RE = re.compile(r"\b(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3})\b")

DEFAULT_LAYOUT: dict[str, Any] = {
    "rooms": [
        {"id": "living_room", "name": "Living / Office", "x": 4, "y": 6, "w": 42, "h": 88},
        {"id": "kitchen", "name": "Kitchen", "x": 46, "y": 6, "w": 22, "h": 42},
        {"id": "entry", "name": "Entry", "x": 46, "y": 48, "w": 14, "h": 46},
        {"id": "bathroom", "name": "Bathroom", "x": 60, "y": 48, "w": 16, "h": 46},
        {"id": "bedroom", "name": "Bedroom", "x": 68, "y": 6, "w": 28, "h": 88},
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
        cleaned.append({"id": rid, "name": name, **vals})
    return {"rooms": cleaned}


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

    Callers must pass an uncached Supabase client (`app.state.home_supabase`)
    so revoked tokens stop working immediately (docs/security.md).
    """
    if not token or not token.startswith(TOKEN_PREFIX) or len(token) < 20 or len(token) > 128:
        raise HomeAuthError("invalid ingest token")
    wanted = hash_token(token)
    res = (
        supabase.table("smart_home_profiles")
        .select("id,owner_user_id,name,ingest_token_hash")
        .execute()
    )
    for row in res.data or []:
        stored = row.get("ingest_token_hash")
        if stored and hmac.compare_digest(str(stored), wanted):
            return {"id": row["id"], "owner_user_id": row["owner_user_id"], "name": row.get("name")}
    raise HomeAuthError("unknown ingest token")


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
        if not isinstance(x_pct, (int, float)) or not isinstance(y_pct, (int, float)):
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
