import math
import re
import threading
import unicodedata
from datetime import datetime, timedelta, timezone

from . import logic
from .logic import HomeError

TABLE = "smart_home_commands"
ENTITY = re.compile(r"[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*")
NUMERIC = ("brightness_pct", "temp_f", "humidity_pct", "watts", "battery_pct", "co2_ppm")
SETUP = "Open Smart Home to pair a bridge. For a simulator run python3 projects/home-bridge/bridge.py mock"
OFFLINE = "Home is offline. Readings are last-known. Restart the existing bridge, then call get_home()."
_ENQUEUE_LOCKS = [threading.Lock() for _ in range(64)]


def now():
    return datetime.now(timezone.utc)


def age_seconds(value, current):
    try:
        stamp = datetime.fromisoformat(value)
        age = (current - stamp).total_seconds()
    except (TypeError, ValueError, OverflowError):
        return None
    return age if age >= 0 else None


def validate(entity_ids, desired, brightness_pct, key):
    if not isinstance(entity_ids, list) or not 1 <= len(entity_ids) <= 10:
        raise HomeError("Choose 1 to 10 devices.")
    for entity in entity_ids:
        if (not isinstance(entity, str) or len(entity) > 120 or not ENTITY.fullmatch(entity)
                or not entity.startswith(("light.", "switch."))):
            raise HomeError("Use exact light or switch entity IDs.")
    if len(set(entity_ids)) != len(entity_ids):
        raise HomeError("Choose each device only once.")
    if desired not in ("on", "off"):
        raise HomeError("State must be on or off.")
    if brightness_pct is not None and (
        type(brightness_pct) is not int or not 1 <= brightness_pct <= 100
        or desired != "on" or not all(e.startswith("light.") for e in entity_ids)
    ):
        raise HomeError("Brightness requires an integer from 1 to 100 and only lights turning on.")
    if not isinstance(key, str) or not 1 <= len(key) <= 200 or "\0" in key:
        raise HomeError("Use an idempotency_key of 1 to 200 characters.")


def control(device):
    attrs = device.get("attributes")
    value = attrs.get("control") if isinstance(attrs, dict) else None
    return value if value in ("off", "on_off") else "none"


def simulated(snapshot, devices):
    return snapshot.get("source_mode") == "simulated" or (
        bool(devices) and all(d.get("hardware_status") == "simulated" for d in devices)
    )


def latest(db, home_id):
    rows = (db.table("smart_home_snapshots").select("source_mode,received_at,devices")
            .eq("home_id", home_id).execute().data)
    return rows[0] if rows else None


def safe_label(value):
    if not isinstance(value, str) or re.search(r"(?i)://|www\.|(?:data|javascript|mailto):|cch_|[0-9a-f]{64}", value):
        return ""
    cleaned = "".join(" " if unicodedata.category(ch) in {"Cc", "Cf", "Zl", "Zp"} else ch for ch in value)
    return " ".join(cleaned.split())[:120]


def sanitize_home_view(home, snapshot):
    next_step = SETUP if snapshot is None else OFFLINE
    snapshot = snapshot or {}
    age = age_seconds(snapshot.get("received_at"), now())
    online = age is not None and age <= 90
    devices = []
    raw = snapshot.get("devices") or []
    for item in raw:
        entity = item.get("entity_id")
        if not entity or safe_label(entity) != entity or not ENTITY.fullmatch(entity):
            continue
        device = {k: safe_label(item.get(k)) for k in ("name", "room", "category", "state")}
        device["entity_id"] = entity
        device["control"] = control(item)
        attrs = item.get("attributes")
        if isinstance(attrs, dict):
            for k in NUMERIC:
                value = attrs.get(k)
                if type(value) is int or (type(value) is float and math.isfinite(value)):
                    device[k] = value
        devices.append(device)
    return {
        "home": safe_label((home or {}).get("name")) or None,
        "simulated": simulated(snapshot, raw), "online": online,
        "age_seconds": int(age) if age is not None else None, "devices": devices,
        "next_step": "Confirm the requested change before calling set_home_devices." if online else next_step,
    }


def successful(row, outcomes):
    return all(outcomes.get(e) == row["desired"] for e in row["entity_ids"])


def status(row, current):
    state = row["state"]
    if state == "done":
        return "done" if successful(row, row.get("outcomes") or {}) else "failed"
    if state == "failed":
        return "failed"
    if state == "queued":
        return "expired" if datetime.fromisoformat(row["expires_at"]) <= current else "pending"
    age = age_seconds(row.get("claimed_at"), current)
    return "unconfirmed" if age is None or age > 15 else "pending"


def lookup(db, home_id, key):
    rows = (db.table(TABLE).select("id,entity_ids,desired,brightness_pct,source_mode,state,"
                                   "created_at,expires_at,claimed_at,outcomes")
            .eq("home_id", home_id).eq("idempotency_key", key).execute().data)
    return rows[0] if rows else None


def _replay(row, entity_ids, desired, brightness_pct):
    if (row["entity_ids"], row["desired"], row.get("brightness_pct")) != (entity_ids, desired, brightness_pct):
        raise HomeError("Idempotency conflict. This key was already used with different arguments.")
    if datetime.fromisoformat(row["created_at"]) < now() - timedelta(minutes=10):
        raise HomeError("This request is over 10 minutes old. Use a fresh idempotency_key.")
    return row, True


def _source(snapshot, entity_ids, desired, current):
    if snapshot is None:
        raise HomeError(SETUP)
    age = age_seconds(snapshot.get("received_at"), current)
    if age is None or age > 90:
        raise HomeError(OFFLINE)
    devices = snapshot.get("devices") or []
    matches = [d for d in devices if d["entity_id"] in entity_ids]
    if {d["entity_id"] for d in matches} != set(entity_ids):
        raise HomeError("One or more devices are not in your home.")
    if len(matches) != len(entity_ids):
        raise HomeError("Duplicate device IDs in snapshot. Check your bridge.")
    for device in matches:
        policy = control(device)
        if policy == "none":
            raise HomeError("Device is read-only. Check your local bridge allowlist.")
        if policy == "off" and desired == "on":
            raise HomeError("Your local bridge allows turning this device off only.")
    return "simulated" if simulated(snapshot, matches) else "live"


def enqueue(db, home_id, entity_ids, desired, key, brightness_pct=None, client_id=None):
    validate(entity_ids, desired, brightness_pct, key)
    with _ENQUEUE_LOCKS[hash(home_id) % len(_ENQUEUE_LOCKS)]:
        existing = lookup(db, home_id, key)
        if existing:
            return _replay(existing, entity_ids, desired, brightness_pct)
        allowed, retry = logic.check_ingest_rate_limit(f"cmd:{home_id}", limit=6)
        if not allowed:
            raise HomeError(f"Command rate limit exceeded. Retry in {retry} seconds.")
        current = now()
        (db.table(TABLE).delete().eq("home_id", home_id)
         .lt("created_at", (current - timedelta(days=30)).isoformat()).execute())
        mode = _source(latest(db, home_id), entity_ids, desired, current)
        pending = (db.table(TABLE).select("id").eq("home_id", home_id).eq("state", "queued")
                   .gt("expires_at", current.isoformat()).limit(5).execute().data)
        if len(pending) >= 5:
            raise HomeError("Five commands are pending. Wait for your bridge.")
        rows = db.table(TABLE).upsert({
            "home_id": home_id, "idempotency_key": key, "source_mode": mode,
            "entity_ids": entity_ids, "desired": desired, "brightness_pct": brightness_pct,
            "client_id": client_id,
        }, on_conflict="home_id,idempotency_key", ignore_duplicates=True).execute().data
        if rows:
            return rows[0], False
        return _replay(lookup(db, home_id, key), entity_ids, desired, brightness_pct)
