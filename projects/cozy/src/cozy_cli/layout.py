"""Standalone Smart Home v2 layout validator, atomic operations, and diff helper.

Kept dependency-free so `cozy-cli` installs cleanly from Git on any machine without
needing the backend virtualenv or monorepo checkout. Mirrors the exact validation
rules in `projects/commons/backend/smart_home/logic.py` and `agent_operations.py`.
"""
from __future__ import annotations

from copy import deepcopy
import math
from typing import Any

MAX_ROOMS = 20
MAX_FURNITURE = 60
MAX_DEVICES = 120
MAX_OPERATIONS = 100

ALLOWED_WINDOW_EDGES = ("east", "north", "south", "west")
ALLOWED_ROTATIONS = (0, 90, 180, 270)

FURNITURE_DEFAULTS: dict[str, tuple[float, float]] = {
    "sofa": (22.0, 11.0),
    "coffee_table": (13.0, 8.0),
    "desk": (9.0, 19.0),
    "chair": (6.0, 6.0),
    "bed": (20.0, 28.0),
    "nightstand": (6.0, 7.0),
    "kitchen_counter": (8.0, 18.0),
    "island": (12.0, 8.0),
    "fridge": (8.0, 9.0),
    "dining_table": (14.0, 10.0),
    "vanity": (14.0, 7.0),
    "tub": (14.0, 19.0),
    "console": (7.0, 9.0),
    "plant": (5.0, 5.0),
    "rug": (24.0, 20.0),
}

DEFAULT_LAYOUT: dict[str, Any] = {
    "version": 2,
    "rooms": [
        {"id": "living_room", "name": "Living / Office", "x": 0.0, "y": 0.0, "w": 60.0, "h": 56.0, "windows": ["north"]},
        {"id": "kitchen", "name": "Kitchen", "x": 0.0, "y": 56.0, "w": 35.0, "h": 44.0, "windows": []},
        {"id": "entry", "name": "Entry", "x": 35.0, "y": 56.0, "w": 25.0, "h": 44.0, "windows": []},
        {"id": "bathroom", "name": "Bathroom", "x": 60.0, "y": 56.0, "w": 40.0, "h": 44.0, "windows": []},
        {"id": "bedroom", "name": "Bedroom", "x": 60.0, "y": 0.0, "w": 40.0, "h": 56.0, "windows": ["north"]},
    ],
    "furniture": [],
}


class LayoutError(ValueError):
    """Raised when a layout payload or edit operation fails validation."""


def normalize_layout(raw_layout: Any) -> dict[str, Any]:
    if not isinstance(raw_layout, dict):
        raise LayoutError("Layout must be a JSON object.")
    rooms = raw_layout.get("rooms")
    if not isinstance(rooms, list) or not (1 <= len(rooms) <= MAX_ROOMS):
        raise LayoutError(f"layout.rooms must contain 1 to {MAX_ROOMS} rooms.")

    cleaned_rooms: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for room in rooms:
        if not isinstance(room, dict):
            raise LayoutError("Each room must be an object.")
        rid = str(room.get("id") or "").strip()[:48]
        name = str(room.get("name") or "").strip()[:60]
        if not rid or not name or rid in seen_ids:
            raise LayoutError("Each room requires a unique nonblank id and name.")
        seen_ids.add(rid)
        vals: dict[str, float] = {}
        for key in ("x", "y", "w", "h"):
            val = room.get(key)
            if not isinstance(val, (int, float)) or isinstance(val, bool) or not math.isfinite(val):
                raise LayoutError(f"room.{key} must be a finite number.")
            vals[key] = round(float(val), 2)
        if not (0 <= vals["x"] < 100 and 0 <= vals["y"] < 100 and 4 <= vals["w"] <= 100 and 4 <= vals["h"] <= 100):
            raise LayoutError(f"Room {rid!r} dimensions are out of range (0..100).")
        item: dict[str, Any] = {"id": rid, "name": name, **vals}
        if "windows" in room and room["windows"] is not None:
            raw_windows = room["windows"]
            if not isinstance(raw_windows, list) or len(raw_windows) > 4:
                raise LayoutError("room.windows must be a list of window edges.")
            edges: list[str] = []
            for edge in raw_windows:
                if not isinstance(edge, str) or edge not in ALLOWED_WINDOW_EDGES:
                    raise LayoutError(f"Invalid window edge: {edge!r}.")
                if edge not in edges:
                    edges.append(edge)
            item["windows"] = edges
        cleaned_rooms.append(item)

    result: dict[str, Any] = {"version": 2, "rooms": cleaned_rooms}
    if "furniture" in raw_layout and raw_layout["furniture"] is not None:
        raw_furniture = raw_layout["furniture"]
        if not isinstance(raw_furniture, list) or len(raw_furniture) > MAX_FURNITURE:
            raise LayoutError(f"layout.furniture must be a list of up to {MAX_FURNITURE} items.")
        cleaned_furniture: list[dict[str, Any]] = []
        seen_furn: set[str] = set()
        for piece in raw_furniture:
            if not isinstance(piece, dict):
                raise LayoutError("Each furniture item must be an object.")
            fid = str(piece.get("id") or "").strip()[:48]
            ftype = str(piece.get("type") or "").strip()
            if not fid or fid in seen_furn or ftype not in FURNITURE_DEFAULTS:
                raise LayoutError(f"Invalid furniture id or type: {fid!r} / {ftype!r}.")
            seen_furn.add(fid)
            coords: dict[str, float] = {}
            for key in ("x", "y", "w", "h"):
                val = piece.get(key)
                if not isinstance(val, (int, float)) or isinstance(val, bool) or not math.isfinite(val):
                    raise LayoutError(f"furniture.{key} must be a finite number.")
                coords[key] = round(float(val), 2)
            if not (0 <= coords["x"] < 100 and 0 <= coords["y"] < 100 and 1 <= coords["w"] <= 100 and 1 <= coords["h"] <= 100):
                raise LayoutError(f"Furniture {fid!r} dimensions are out of range (0..100).")
            rot = piece.get("rotation", 0)
            if isinstance(rot, bool) or not isinstance(rot, (int, float)) or int(rot) not in ALLOWED_ROTATIONS:
                raise LayoutError("furniture.rotation must be 0, 90, 180, or 270.")
            entry: dict[str, Any] = {"id": fid, "type": ftype, **coords, "rotation": int(rot)}
            if isinstance(piece.get("room"), str) and piece["room"].strip():
                entry["room"] = piece["room"].strip()[:48]
            if isinstance(piece.get("label"), str) and piece["label"].strip():
                entry["label"] = piece["label"].strip()[:40]
            cleaned_furniture.append(entry)
        result["furniture"] = cleaned_furniture

    return result


def normalize_device_pins(raw_pins: Any) -> dict[str, dict[str, float]]:
    if not isinstance(raw_pins, dict) or len(raw_pins) > MAX_DEVICES:
        raise LayoutError("device_pins must map entity_id to {x_pct, y_pct}.")
    cleaned: dict[str, dict[str, float]] = {}
    for entity_id, coords in raw_pins.items():
        if not isinstance(entity_id, str) or not entity_id.strip() or len(entity_id) > 120:
            raise LayoutError("Invalid entity_id in device_pins.")
        if not isinstance(coords, dict):
            raise LayoutError(f"Pin value for {entity_id!r} must be an object.")
        x = coords.get("x_pct")
        y = coords.get("y_pct")
        if (
            not isinstance(x, (int, float))
            or isinstance(x, bool)
            or not isinstance(y, (int, float))
            or isinstance(y, bool)
            or not math.isfinite(x)
            or not math.isfinite(y)
        ):
            raise LayoutError(f"Pin coordinates for {entity_id!r} must be numeric.")
        cleaned[entity_id.strip()] = {
            "x_pct": round(max(0.0, min(100.0, float(x))), 2),
            "y_pct": round(max(0.0, min(100.0, float(y))), 2),
        }
    return cleaned


def apply_operations(
    layout: dict[str, Any],
    device_pins: dict[str, dict[str, float]] | None,
    operations: list[dict[str, Any]],
) -> tuple[dict[str, Any], dict[str, dict[str, float]]]:
    if not isinstance(operations, list) or not (1 <= len(operations) <= MAX_OPERATIONS):
        raise LayoutError(f"Provide between 1 and {MAX_OPERATIONS} operations.")

    next_layout = deepcopy(layout) if isinstance(layout, dict) else deepcopy(DEFAULT_LAYOUT)
    rooms: list[dict[str, Any]] = list(next_layout.get("rooms") or [])
    furniture: list[dict[str, Any]] = list(next_layout.get("furniture") or [])
    had_furniture = "furniture" in next_layout and next_layout["furniture"] is not None
    pins: dict[str, dict[str, float]] = deepcopy(device_pins) if isinstance(device_pins, dict) else {}

    for idx, raw_op in enumerate(operations):
        if not isinstance(raw_op, dict):
            raise LayoutError(f"Operation {idx} must be an object.")
        op = raw_op.get("op")

        if op == "upsert_room":
            room = raw_op.get("room")
            if not isinstance(room, dict) or not str(room.get("id") or "").strip():
                raise LayoutError(f"Operation {idx} upsert_room requires a room object with an id.")
            rid = str(room["id"]).strip()
            existing = next((i for i, r in enumerate(rooms) if r.get("id") == rid), None)
            if existing is not None:
                rooms[existing] = {**rooms[existing], **deepcopy(room), "id": rid}
            else:
                rooms.append({**deepcopy(room), "id": rid})
        elif op == "remove_room":
            rid = str(raw_op.get("id") or "").strip()
            before = len(rooms)
            rooms = [r for r in rooms if r.get("id") != rid]
            if len(rooms) == before:
                raise LayoutError(f"Room {rid!r} does not exist.")
            if not rooms:
                raise LayoutError("Cannot remove the last room.")
        elif op == "upsert_furniture":
            piece = raw_op.get("furniture")
            if not isinstance(piece, dict) or not str(piece.get("id") or "").strip():
                raise LayoutError(f"Operation {idx} upsert_furniture requires a furniture object with an id.")
            fid = str(piece["id"]).strip()
            had_furniture = True
            existing = next((i for i, f in enumerate(furniture) if f.get("id") == fid), None)
            if existing is not None:
                furniture[existing] = {**furniture[existing], **deepcopy(piece), "id": fid}
            else:
                ftype = str(piece.get("type") or "").strip()
                default_w, default_h = FURNITURE_DEFAULTS.get(ftype, (10.0, 10.0))
                furniture.append({"rotation": 0, "w": default_w, "h": default_h, **deepcopy(piece), "id": fid})
        elif op == "remove_furniture":
            fid = str(raw_op.get("id") or "").strip()
            had_furniture = True
            before = len(furniture)
            furniture = [f for f in furniture if f.get("id") != fid]
            if len(furniture) == before:
                raise LayoutError(f"Furniture item {fid!r} does not exist.")
        elif op == "set_pin":
            entity_id = str(raw_op.get("entity_id") or "").strip()
            if not entity_id:
                raise LayoutError(f"Operation {idx} set_pin requires entity_id.")
            pins[entity_id] = {"x_pct": raw_op.get("x_pct"), "y_pct": raw_op.get("y_pct")}
        elif op == "remove_pin":
            entity_id = str(raw_op.get("entity_id") or "").strip()
            if not entity_id:
                raise LayoutError(f"Operation {idx} remove_pin requires entity_id.")
            pins.pop(entity_id, None)
        else:
            raise LayoutError(f"Unsupported operation {op!r}.")

    assembled: dict[str, Any] = {"version": 2, "rooms": rooms}
    if had_furniture:
        assembled["furniture"] = furniture
    return normalize_layout(assembled), normalize_device_pins(pins)


def describe_schema() -> dict[str, Any]:
    return {
        "version": 2,
        "coordinates": (
            "Unified 0..100 x 0..100 grid with origin (0, 0) at top-left. "
            "Rooms, furniture, and device_pins share the same coordinate space."
        ),
        "window_edges": list(ALLOWED_WINDOW_EDGES),
        "rotations": list(ALLOWED_ROTATIONS),
        "furniture_types": {k: {"default_w": w, "default_h": h} for k, (w, h) in FURNITURE_DEFAULTS.items()},
        "operations": [
            "upsert_room",
            "remove_room",
            "upsert_furniture",
            "remove_furniture",
            "set_pin",
            "remove_pin",
        ],
    }


def diff_layouts(
    remote_layout: dict[str, Any],
    remote_pins: dict[str, dict[str, float]],
    local_layout: dict[str, Any],
    local_pins: dict[str, dict[str, float]],
) -> dict[str, Any]:
    """Compute a structured summary diff between remote (live) and local layout+pins."""
    def _diff_by_id(before_list: list[dict[str, Any]], after_list: list[dict[str, Any]]) -> dict[str, list[str]]:
        before = {item["id"]: item for item in before_list}
        after = {item["id"]: item for item in after_list}
        added = sorted(k for k in after if k not in before)
        removed = sorted(k for k in before if k not in after)
        changed = sorted(k for k in after if k in before and after[k] != before[k])
        return {"added": added, "removed": removed, "changed": changed}

    rooms = _diff_by_id(remote_layout.get("rooms") or [], local_layout.get("rooms") or [])
    furniture = _diff_by_id(remote_layout.get("furniture") or [], local_layout.get("furniture") or [])

    pin_added = sorted(k for k in local_pins if k not in remote_pins)
    pin_removed = sorted(k for k in remote_pins if k not in local_pins)
    pin_changed = sorted(k for k in local_pins if k in remote_pins and local_pins[k] != remote_pins[k])
    pins = {"added": pin_added, "removed": pin_removed, "changed": pin_changed}

    has_changes = any(
        section[bucket]
        for section in (rooms, furniture, pins)
        for bucket in ("added", "removed", "changed")
    )
    return {"has_changes": has_changes, "rooms": rooms, "furniture": furniture, "device_pins": pins}
