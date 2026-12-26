#!/usr/bin/env python3
"""CLI for agentic and local editing of Cozy Smart Home v2 apartment layouts.

Works offline on local JSON files (such as a private apartment-layout.json) and
optionally syncs with a signed-in Cozy Commons profile over HTTPS using
COZY_COMMONS_TOKEN (never pass bearer tokens on the command line).
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys
import urllib.error
import urllib.request
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
BACKEND_DIR = REPO_ROOT / "projects" / "commons" / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from smart_home import logic  # noqa: E402
from smart_home.agent_operations import apply_layout_operations, describe_layout_schema  # noqa: E402
from smart_home.logic import HomeError  # noqa: E402


def _read_layout_file(path: Path) -> tuple[dict[str, Any], dict[str, dict[str, float]]]:
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise HomeError("Layout file must contain a JSON object.")
    layout_part = {k: v for k, v in raw.items() if k in ("version", "rooms", "furniture")}
    layout = logic.normalize_layout(layout_part)
    raw_pins = raw.get("device_pins")
    pins = logic.normalize_device_pins(raw_pins) if raw_pins is not None else {}
    return layout, pins


def _write_layout_file(path: Path, layout: dict[str, Any], pins: dict[str, dict[str, float]]) -> None:
    payload: dict[str, Any] = {
        "version": 2,
        "rooms": layout["rooms"],
    }
    if layout.get("furniture") is not None:
        payload["furniture"] = layout["furniture"]
    if pins:
        payload["device_pins"] = pins
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def _parse_windows(raw: str | None) -> list[str] | None:
    if raw is None:
        return None
    stripped = raw.strip()
    if not stripped or stripped.lower() == "none":
        return []
    return [part.strip().lower() for part in stripped.split(",") if part.strip()]


def _cmd_schema(_args: argparse.Namespace) -> int:
    print(json.dumps(describe_layout_schema(), indent=2))
    return 0


def _cmd_validate(args: argparse.Namespace) -> int:
    layout, pins = _read_layout_file(Path(args.file))
    print(
        json.dumps(
            {
                "valid": True,
                "version": layout.get("version", 2),
                "rooms": len(layout["rooms"]),
                "furniture": len(layout.get("furniture") or []),
                "device_pins": len(pins),
            }
        )
    )
    return 0


def _cmd_show(args: argparse.Namespace) -> int:
    layout, pins = _read_layout_file(Path(args.file))
    if args.json:
        out: dict[str, Any] = {"version": layout.get("version", 2), "rooms": layout["rooms"]}
        if layout.get("furniture") is not None:
            out["furniture"] = layout["furniture"]
        if pins:
            out["device_pins"] = pins
        print(json.dumps(out, indent=2))
        return 0

    print(f"Rooms ({len(layout['rooms'])}):")
    for room in layout["rooms"]:
        win = ",".join(room.get("windows") or []) or "none"
        print(f"  - {room['id']} ({room['name']}): x={room['x']} y={room['y']} w={room['w']} h={room['h']} windows={win}")
    furn = layout.get("furniture") or []
    print(f"Furniture ({len(furn)}):")
    for piece in furn:
        label = f" label={piece['label']}" if piece.get("label") else ""
        room = f" room={piece['room']}" if piece.get("room") else ""
        print(
            f"  - {piece['id']} [{piece['type']}]: x={piece['x']} y={piece['y']} w={piece['w']} h={piece['h']} rot={piece.get('rotation', 0)}{room}{label}"
        )
    print(f"Device pins ({len(pins)}):")
    for entity_id, coords in sorted(pins.items()):
        print(f"  - {entity_id}: ({coords['x_pct']}, {coords['y_pct']})")
    return 0


def _apply_and_write(file_path: Path, ops: list[dict[str, Any]], *, as_json: bool = False) -> int:
    layout, pins = _read_layout_file(file_path)
    next_layout, next_pins = apply_layout_operations(layout, pins, ops)
    _write_layout_file(file_path, next_layout, next_pins)
    summary = {
        "updated": str(file_path),
        "applied_operations": len(ops),
        "rooms": len(next_layout["rooms"]),
        "furniture": len(next_layout.get("furniture") or []),
        "device_pins": len(next_pins),
    }
    if as_json:
        print(json.dumps(summary, indent=2))
    else:
        print(
            f"Updated {file_path}: {summary['rooms']} rooms, "
            f"{summary['furniture']} furniture, {summary['device_pins']} pins"
        )
    return 0


def _cmd_set_room(args: argparse.Namespace) -> int:
    room: dict[str, Any] = {"id": args.id}
    if args.name is not None:
        room["name"] = args.name
    for field in ("x", "y", "w", "h"):
        val = getattr(args, field)
        if val is not None:
            room[field] = val
    windows = _parse_windows(args.windows)
    if windows is not None:
        room["windows"] = windows
    return _apply_and_write(Path(args.file), [{"op": "upsert_room", "room": room}], as_json=args.json)


def _cmd_remove_room(args: argparse.Namespace) -> int:
    return _apply_and_write(Path(args.file), [{"op": "remove_room", "id": args.id}], as_json=args.json)


def _cmd_set_furniture(args: argparse.Namespace) -> int:
    piece: dict[str, Any] = {"id": args.id}
    if args.type is not None:
        piece["type"] = args.type
    if args.room is not None:
        piece["room"] = args.room
    if args.label is not None:
        piece["label"] = args.label
    for field in ("x", "y", "w", "h"):
        val = getattr(args, field)
        if val is not None:
            piece[field] = val
    if args.rotation is not None:
        piece["rotation"] = args.rotation
    return _apply_and_write(Path(args.file), [{"op": "upsert_furniture", "furniture": piece}], as_json=args.json)


def _cmd_remove_furniture(args: argparse.Namespace) -> int:
    return _apply_and_write(Path(args.file), [{"op": "remove_furniture", "id": args.id}], as_json=args.json)


def _cmd_set_pin(args: argparse.Namespace) -> int:
    return _apply_and_write(
        Path(args.file),
        [{"op": "set_pin", "entity_id": args.entity_id, "x_pct": args.x, "y_pct": args.y}],
        as_json=args.json,
    )


def _cmd_remove_pin(args: argparse.Namespace) -> int:
    return _apply_and_write(
        Path(args.file),
        [{"op": "remove_pin", "entity_id": args.entity_id}],
        as_json=args.json,
    )


def _cmd_apply_ops(args: argparse.Namespace) -> int:
    if args.ops is not None:
        raw = args.ops
    elif args.ops_file == "-":
        raw = sys.stdin.read()
    elif args.ops_file:
        raw = Path(args.ops_file).read_text(encoding="utf-8")
    else:
        raise HomeError("Provide --ops '<json>' or --ops-file <path|->.")
    parsed = json.loads(raw)
    ops = parsed["operations"] if isinstance(parsed, dict) and "operations" in parsed else parsed
    return _apply_and_write(Path(args.file), ops, as_json=args.json)


def _api_request(method: str, path: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
    token = os.environ.get("COZY_COMMONS_TOKEN", "").strip()
    if not token:
        raise HomeError("Set COZY_COMMONS_TOKEN in your environment to sync with the Cozy Commons API.")
    base_url = os.environ.get("COZY_COMMONS_API_URL", "https://api.cozycommons.dev").rstrip("/")
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(
        f"{base_url}/smart-home{path}",
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace")
        raise HomeError(f"API returned HTTP {error.code}: {detail[:200]}") from error
    except urllib.error.URLError as error:
        raise HomeError(f"Could not reach {base_url}: {error.reason}") from error


def _cmd_pull(args: argparse.Namespace) -> int:
    state = _api_request("GET", "/state")
    profile = state.get("profile") or {}
    layout = logic.normalize_layout(profile.get("layout") or logic.DEFAULT_LAYOUT)
    pins = logic.normalize_device_pins(profile.get("device_pins") or {})
    if args.out:
        out_path = Path(args.out)
        _write_layout_file(out_path, layout, pins)
        print(f"Saved live profile layout to {out_path}")
    else:
        payload: dict[str, Any] = {"version": 2, "rooms": layout["rooms"]}
        if layout.get("furniture") is not None:
            payload["furniture"] = layout["furniture"]
        if pins:
            payload["device_pins"] = pins
        print(json.dumps(payload, indent=2))
    return 0


def _cmd_push(args: argparse.Namespace) -> int:
    layout, pins = _read_layout_file(Path(args.file))
    body: dict[str, Any] = {"layout": layout}
    if pins:
        body["device_pins"] = pins
    if args.name:
        body["name"] = args.name
    res = _api_request("PUT", "/profile", body)
    profile = res.get("profile") or {}
    print(
        json.dumps(
            {
                "synced": True,
                "name": profile.get("name"),
                "rooms": len((profile.get("layout") or {}).get("rooms") or []),
                "furniture": len((profile.get("layout") or {}).get("furniture") or []),
                "device_pins": len(profile.get("device_pins") or {}),
            }
        )
    )
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="smart-home-cli.py",
        description="Inspect, validate, atomically edit, and sync Cozy Smart Home v2 layouts.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_schema = sub.add_parser("schema", help="Print the v2 layout schema and atomic edit operation specs.")
    p_schema.set_defaults(func=_cmd_schema)

    p_val = sub.add_parser("validate", help="Validate a layout JSON file against backend rules.")
    p_val.add_argument("file", help="Path to layout JSON file.")
    p_val.set_defaults(func=_cmd_validate)

    p_show = sub.add_parser("show", help="Summarize rooms, furniture, and device pins in a layout JSON file.")
    p_show.add_argument("file", help="Path to layout JSON file.")
    p_show.add_argument("--json", action="store_true", help="Print normalized JSON.")
    p_show.set_defaults(func=_cmd_show)

    p_room = sub.add_parser("set-room", help="Add or update a room in a layout JSON file.")
    p_room.add_argument("file")
    p_room.add_argument("--id", required=True)
    p_room.add_argument("--name")
    p_room.add_argument("--x", type=float)
    p_room.add_argument("--y", type=float)
    p_room.add_argument("--w", type=float)
    p_room.add_argument("--h", type=float)
    p_room.add_argument("--windows", help="Comma-separated edges (north,west,east,south) or 'none'.")
    p_room.add_argument("--json", action="store_true")
    p_room.set_defaults(func=_cmd_set_room)

    p_rm_room = sub.add_parser("remove-room", help="Remove a room by id.")
    p_rm_room.add_argument("file")
    p_rm_room.add_argument("id")
    p_rm_room.add_argument("--json", action="store_true")
    p_rm_room.set_defaults(func=_cmd_remove_room)

    p_furn = sub.add_parser("set-furniture", help="Add, move, resize, or rotate a furniture piece.")
    p_furn.add_argument("file")
    p_furn.add_argument("--id", required=True)
    p_furn.add_argument("--type", choices=sorted(logic.ALLOWED_FURNITURE_TYPES))
    p_furn.add_argument("--room")
    p_furn.add_argument("--label")
    p_furn.add_argument("--x", type=float)
    p_furn.add_argument("--y", type=float)
    p_furn.add_argument("--w", type=float)
    p_furn.add_argument("--h", type=float)
    p_furn.add_argument("--rotation", type=int, choices=sorted(logic.ALLOWED_ROTATIONS))
    p_furn.add_argument("--json", action="store_true")
    p_furn.set_defaults(func=_cmd_set_furniture)

    p_rm_furn = sub.add_parser("remove-furniture", help="Remove a furniture item by id.")
    p_rm_furn.add_argument("file")
    p_rm_furn.add_argument("id")
    p_rm_furn.add_argument("--json", action="store_true")
    p_rm_furn.set_defaults(func=_cmd_remove_furniture)

    p_pin = sub.add_parser("set-pin", help="Place or move a smart device pin on the 0..100 grid.")
    p_pin.add_argument("file")
    p_pin.add_argument("entity_id")
    p_pin.add_argument("--x", type=float, required=True)
    p_pin.add_argument("--y", type=float, required=True)
    p_pin.add_argument("--json", action="store_true")
    p_pin.set_defaults(func=_cmd_set_pin)

    p_rm_pin = sub.add_parser("remove-pin", help="Remove a device pin override.")
    p_rm_pin.add_argument("file")
    p_rm_pin.add_argument("entity_id")
    p_rm_pin.add_argument("--json", action="store_true")
    p_rm_pin.set_defaults(func=_cmd_remove_pin)

    p_ops = sub.add_parser("apply-ops", help="Apply a JSON list of atomic edit operations to a file.")
    p_ops.add_argument("file")
    p_ops.add_argument("--ops", help="Inline JSON array of operations.")
    p_ops.add_argument("--ops-file", help="Path to JSON operations file, or '-' for stdin.")
    p_ops.add_argument("--json", action="store_true")
    p_ops.set_defaults(func=_cmd_apply_ops)

    p_pull = sub.add_parser("pull", help="Pull your live layout from Cozy Commons (uses COZY_COMMONS_TOKEN).")
    p_pull.add_argument("--out", help="Optional output file path; prints JSON to stdout if omitted.")
    p_pull.set_defaults(func=_cmd_pull)

    p_push = sub.add_parser("push", help="Validate and push a local layout JSON file to your Cozy Commons account.")
    p_push.add_argument("file")
    p_push.add_argument("--name", help="Optional home display name.")
    p_push.set_defaults(func=_cmd_push)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except (HomeError, json.JSONDecodeError, OSError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
