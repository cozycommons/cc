"""Bounded atomic layout edits shared by Smart Home MCP tools and CLI."""
from __future__ import annotations

from copy import deepcopy
from typing import Any

from . import logic
from .logic import HomeError

MAX_OPERATIONS = 100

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


def describe_layout_schema() -> dict[str, Any]:
    """Return machine-readable v2 layout schema and atomic edit operation specs."""
    return {
        "version": 2,
        "coordinates": (
            "Unified 0..100 x 0..100 grid with origin (0, 0) at top-left. "
            "Rooms, furniture, and device_pins share the same coordinate space. "
            "Orient primary exterior windows along north (top) or west (left) for the isometric cutaway."
        ),
        "limits": {
            "max_rooms": logic.MAX_ROOMS,
            "max_furniture": logic.MAX_FURNITURE,
            "max_devices": logic.MAX_DEVICES,
            "max_operations_per_call": MAX_OPERATIONS,
        },
        "window_edges": sorted(logic.ALLOWED_WINDOW_EDGES),
        "furniture_types": {
            kind: {"default_w": w, "default_h": h}
            for kind, (w, h) in FURNITURE_DEFAULTS.items()
        },
        "rotations": sorted(logic.ALLOWED_ROTATIONS),
        "operations": {
            "upsert_room": {
                "room": {
                    "id": "unique string <=48 chars",
                    "name": "display label <=60 chars",
                    "x": "0..99",
                    "y": "0..99",
                    "w": "4..100",
                    "h": "4..100",
                    "windows": "optional list of north|west|east|south",
                }
            },
            "remove_room": {"id": "room id (at least 1 room must remain)"},
            "upsert_furniture": {
                "furniture": {
                    "id": "unique string <=48 chars",
                    "type": "one of furniture_types",
                    "x": "0..99",
                    "y": "0..99",
                    "w": "1..100 (optional if updating existing or using type default)",
                    "h": "1..100 (optional if updating existing or using type default)",
                    "rotation": "0|90|180|270 (default 0)",
                    "room": "optional room id",
                    "label": "optional display label <=40 chars",
                }
            },
            "remove_furniture": {"id": "furniture id"},
            "set_pin": {"entity_id": "Home Assistant entity_id", "x_pct": "0..100", "y_pct": "0..100"},
            "remove_pin": {"entity_id": "Home Assistant entity_id"},
        },
        "example_operations": [
            {
                "op": "upsert_room",
                "room": {"id": "living_room", "name": "Living Room", "x": 33, "y": 0, "w": 36, "h": 68, "windows": ["north"]},
            },
            {
                "op": "upsert_furniture",
                "furniture": {"id": "kitchen-island", "type": "island", "room": "kitchen", "x": 46, "y": 72, "w": 14, "h": 6.5, "rotation": 0},
            },
            {"op": "set_pin", "entity_id": "switch.office_light", "x_pct": 38, "y_pct": 42},
        ],
    }


def apply_layout_operations(
    layout: dict[str, Any],
    device_pins: dict[str, dict[str, float]] | None,
    operations: list[dict[str, Any]],
) -> tuple[dict[str, Any], dict[str, dict[str, float]]]:
    """Apply 1-100 atomic room/furniture/pin edits without mutating inputs."""
    if not isinstance(operations, list) or not (1 <= len(operations) <= MAX_OPERATIONS):
        raise HomeError(f"Provide between 1 and {MAX_OPERATIONS} operations.")

    next_layout = deepcopy(layout) if isinstance(layout, dict) else deepcopy(logic.DEFAULT_LAYOUT)
    rooms: list[dict[str, Any]] = list(next_layout.get("rooms") or [])
    furniture: list[dict[str, Any]] = list(next_layout.get("furniture") or [])
    had_furniture = "furniture" in next_layout and next_layout["furniture"] is not None
    pins: dict[str, dict[str, float]] = deepcopy(device_pins) if isinstance(device_pins, dict) else {}

    for idx, raw_op in enumerate(operations):
        if not isinstance(raw_op, dict):
            raise HomeError(f"Operation {idx} must be an object.")
        op = raw_op.get("op")

        if op == "upsert_room":
            room = raw_op.get("room")
            if not isinstance(room, dict) or not str(room.get("id") or "").strip():
                raise HomeError(f"Operation {idx} upsert_room requires a room object with an id.")
            rid = str(room["id"]).strip()
            existing_idx = next((i for i, r in enumerate(rooms) if r.get("id") == rid), None)
            if existing_idx is not None:
                rooms[existing_idx] = {**rooms[existing_idx], **deepcopy(room), "id": rid}
            else:
                rooms.append({**deepcopy(room), "id": rid})

        elif op == "remove_room":
            rid = str(raw_op.get("id") or "").strip()
            if not rid:
                raise HomeError(f"Operation {idx} remove_room requires id.")
            before = len(rooms)
            rooms = [r for r in rooms if r.get("id") != rid]
            if len(rooms) == before:
                raise HomeError(f"Room {rid!r} does not exist.")
            if not rooms:
                raise HomeError("Cannot remove the last room.")

        elif op == "upsert_furniture":
            piece = raw_op.get("furniture")
            if not isinstance(piece, dict) or not str(piece.get("id") or "").strip():
                raise HomeError(f"Operation {idx} upsert_furniture requires a furniture object with an id.")
            fid = str(piece["id"]).strip()
            had_furniture = True
            existing_idx = next((i for i, f in enumerate(furniture) if f.get("id") == fid), None)
            if existing_idx is not None:
                merged = {**furniture[existing_idx], **deepcopy(piece), "id": fid}
                furniture[existing_idx] = merged
            else:
                ftype = str(piece.get("type") or "").strip()
                default_w, default_h = FURNITURE_DEFAULTS.get(ftype, (10.0, 10.0))
                merged = {
                    "rotation": 0,
                    "w": default_w,
                    "h": default_h,
                    **deepcopy(piece),
                    "id": fid,
                }
                furniture.append(merged)

        elif op == "remove_furniture":
            fid = str(raw_op.get("id") or "").strip()
            if not fid:
                raise HomeError(f"Operation {idx} remove_furniture requires id.")
            had_furniture = True
            before = len(furniture)
            furniture = [f for f in furniture if f.get("id") != fid]
            if len(furniture) == before:
                raise HomeError(f"Furniture item {fid!r} does not exist.")

        elif op == "set_pin":
            entity_id = str(raw_op.get("entity_id") or "").strip()
            if not entity_id:
                raise HomeError(f"Operation {idx} set_pin requires entity_id.")
            pins[entity_id] = {"x_pct": raw_op.get("x_pct"), "y_pct": raw_op.get("y_pct")}

        elif op == "remove_pin":
            entity_id = str(raw_op.get("entity_id") or "").strip()
            if not entity_id:
                raise HomeError(f"Operation {idx} remove_pin requires entity_id.")
            pins.pop(entity_id, None)

        else:
            raise HomeError(f"Unsupported operation {op!r}.")

    assembled: dict[str, Any] = {"version": 2, "rooms": rooms}
    if had_furniture:
        assembled["furniture"] = furniture

    normalized_layout = logic.normalize_layout(assembled)
    normalized_pins = logic.normalize_device_pins(pins)
    return normalized_layout, normalized_pins
