"""Cozy Commons Click CLI (`cozy`)."""
from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys
from typing import Any
import webbrowser

import click

from . import __version__
from .api import ApiError, SMART_HOME_ACCOUNT, SMART_HOME_ENV_VARS, home_request
from .keystore import delete_secret, get_api_url, get_secret, save_config, set_secret
from .layout import (
    ALLOWED_ROTATIONS,
    DEFAULT_LAYOUT,
    FURNITURE_DEFAULTS,
    LayoutError,
    apply_operations,
    describe_schema,
    diff_layouts,
    normalize_device_pins,
    normalize_layout,
)


def _read_layout_file(path: Path) -> tuple[dict[str, Any], dict[str, dict[str, float]]]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise click.ClickException(f"Could not read {path}: {error}") from error
    if not isinstance(raw, dict):
        raise click.ClickException("Layout file must contain a JSON object.")
    layout_part = {k: v for k, v in raw.items() if k in ("version", "rooms", "furniture")}
    try:
        layout = normalize_layout(layout_part)
        pins = normalize_device_pins(raw["device_pins"]) if raw.get("device_pins") is not None else {}
    except LayoutError as error:
        raise click.ClickException(str(error)) from error
    return layout, pins


def _write_layout_file(path: Path, layout: dict[str, Any], pins: dict[str, dict[str, float]]) -> None:
    payload: dict[str, Any] = {"version": 2, "rooms": layout["rooms"]}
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


def _emit_layout_human(layout: dict[str, Any], pins: dict[str, dict[str, float]]) -> None:
    rooms = layout.get("rooms") or []
    furn = layout.get("furniture") or []
    click.secho(f"Rooms ({len(rooms)})", bold=True)
    for room in rooms:
        win = ",".join(room.get("windows") or []) or "none"
        click.echo(f"  {room['id']:<14} {room['name']:<16} x={room['x']} y={room['y']} w={room['w']} h={room['h']}  windows={win}")

    click.secho(f"\nFurniture ({len(furn)})", bold=True)
    for piece in furn:
        extra = []
        if piece.get("room"):
            extra.append(f"room={piece['room']}")
        if piece.get("label"):
            extra.append(f"label={piece['label']}")
        suffix = f"  {' '.join(extra)}" if extra else ""
        click.echo(
            f"  {piece['id']:<16} [{piece['type']:<15}] x={piece['x']} y={piece['y']} w={piece['w']} h={piece['h']} rot={piece.get('rotation', 0)}{suffix}"
        )

    click.secho(f"\nDevice pins ({len(pins)})", bold=True)
    for entity_id, coords in sorted(pins.items()):
        click.echo(f"  {entity_id:<36} ({coords['x_pct']}, {coords['y_pct']})")


def _apply_ops(file_path: Path | None, ops: list[dict[str, Any]], *, as_json: bool) -> None:
    if file_path is not None:
        layout, pins = _read_layout_file(file_path)
        try:
            next_layout, next_pins = apply_operations(layout, pins, ops)
        except LayoutError as error:
            raise click.ClickException(str(error)) from error
        _write_layout_file(file_path, next_layout, next_pins)
        summary = {
            "target": str(file_path),
            "applied_operations": len(ops),
            "rooms": len(next_layout["rooms"]),
            "furniture": len(next_layout.get("furniture") or []),
            "device_pins": len(next_pins),
        }
    else:
        try:
            res = home_request("POST", "/profile/ops", {"operations": ops})
        except ApiError as error:
            raise click.ClickException(str(error)) from error
        profile = res.get("profile") or {}
        layout = profile.get("layout") or {}
        pins = profile.get("device_pins") or {}
        summary = {
            "target": "remote",
            "applied_operations": len(ops),
            "rooms": len(layout.get("rooms") or []),
            "furniture": len(layout.get("furniture") or []),
            "device_pins": len(pins),
        }

    if as_json:
        click.echo(json.dumps(summary, indent=2))
    else:
        click.secho(
            f"Updated {summary['target']} ({summary['rooms']} rooms, {summary['furniture']} furniture, {summary['device_pins']} pins)",
            fg="green",
        )


@click.group(context_settings={"help_option_names": ["-h", "--help"]})
@click.version_option(__version__, prog_name="cozy")
def main() -> None:
    """Cozy Commons CLI."""


@main.command("update")
def cmd_update() -> None:
    """Update the installed `cozy` CLI with zero publishing ceremony."""
    pkg_dir = Path(__file__).resolve().parents[2]
    repo_root = pkg_dir.parent.parent
    if (repo_root / ".git").exists():
        click.echo(f"Editable checkout detected at {repo_root}. Running `git pull --ff-only`...")
        proc = subprocess.run(["git", "-C", str(repo_root), "pull", "--ff-only"], check=False)
        if proc.returncode != 0:
            raise click.ClickException("git pull failed; resolve local changes and retry.")
        click.secho("cozy is up to date.", fg="green")
        return

    click.echo("Upgrading cozy-cli via uv...")
    proc = subprocess.run(
        ["uv", "tool", "install", "--force", "--from", "git+https://github.com/cozycommons/cc.git#subdirectory=projects/cozy", "cozy-cli"],
        check=False,
    )
    if proc.returncode != 0:
        raise click.ClickException("uv tool install failed.")
    click.secho("cozy upgraded from main.", fg="green")


@main.group("home")
def home() -> None:
    """Inspect and edit your Cozy Smart Home layout, furniture, and smart device pins."""


@home.command("login")
@click.option("--api-url", default=None, help="Override API URL (default: https://api.cozycommons.dev).")
@click.option("--with-token", is_flag=True, help="Read a revocable cch_... key from stdin (for headless boxes).")
@click.option("--no-browser", is_flag=True, help="Do not open the browser automatically.")
def home_login(api_url: str | None, with_token: bool, no_browser: bool) -> None:
    """Sign in by saving a revocable cch_... Cozy Home key to your OS Keychain."""
    if api_url:
        save_config({"api_url": api_url.rstrip("/")})
    target_api = get_api_url()

    if with_token:
        token = sys.stdin.read().strip()
    else:
        connect_url = "https://cozycommons.dev/smart-home?mode=live"
        click.echo(f"Create or copy a revocable Cozy Home key at: {connect_url}")
        if not no_browser:
            webbrowser.open(connect_url)
        token = click.prompt("Paste Cozy Home key (input hidden)", hide_input=True).strip()

    if not token.startswith("cch_"):
        raise click.ClickException("Expected a Cozy Home key starting with `cch_`.")

    try:
        state = home_request("GET", "/state", token=token, api_url=target_api)
    except ApiError as error:
        raise click.ClickException(f"Key verification failed ({error}). Nothing was saved.") from error

    backend = set_secret(SMART_HOME_ACCOUNT, token)
    home_name = (state.get("profile") or {}).get("name") or "My Home"
    click.secho(f"Authenticated for {home_name!r} (stored in {backend}).", fg="green")


@home.command("logout")
def home_logout() -> None:
    """Remove the stored Cozy Home key from your OS Keychain / config."""
    if delete_secret(SMART_HOME_ACCOUNT):
        click.secho("Removed stored Cozy Home key.", fg="green")
    else:
        click.echo("No stored Cozy Home key found.")


@home.command("auth")
@click.option("--json", "as_json", is_flag=True, help="Emit JSON output.")
def home_auth(as_json: bool) -> None:
    """Check stored authentication and verify API connectivity without printing secrets."""
    token, source = get_secret(SMART_HOME_ACCOUNT, SMART_HOME_ENV_VARS)
    api_url = get_api_url()
    info: dict[str, Any] = {
        "authenticated": bool(token),
        "source": source,
        "api_url": api_url,
        "home_name": None,
        "reachable": False,
    }
    if token:
        try:
            state = home_request("GET", "/state", token=token, api_url=api_url)
            info["reachable"] = True
            info["home_name"] = (state.get("profile") or {}).get("name") or "My Home"
        except ApiError as error:
            info["error"] = str(error)

    if as_json:
        click.echo(json.dumps(info, indent=2))
        return
    if not token:
        click.echo(f"Not logged in ({api_url}). Run `cozy home login`.")
        return
    status_label = f"connected to {info['home_name']!r}" if info["reachable"] else f"unreachable ({info.get('error', 'error')})"
    click.echo(f"Auth: {source}  API: {api_url}  Status: {status_label}")


@home.command("status")
@click.option("--json", "as_json", is_flag=True, help="Emit raw state JSON.")
def home_status(as_json: bool) -> None:
    """Show live apartment status from your Cozy Commons account."""
    try:
        state = home_request("GET", "/state")
    except ApiError as error:
        raise click.ClickException(str(error)) from error

    if as_json:
        click.echo(json.dumps(state, indent=2))
        return

    profile = state.get("profile") or {}
    snap = state.get("snapshot")
    click.secho(profile.get("name") or "My Home", bold=True)
    if not snap:
        click.echo("Awaiting first telemetry snapshot from Home Assistant.")
        return

    summary = snap.get("summary") or {}
    meta = [f"source={snap.get('source_mode', 'unknown')}"]
    if summary.get("home_mode"):
        meta.append(f"mode={summary['home_mode']}")
    if snap.get("received_at"):
        meta.append(f"updated={snap['received_at']}")
    click.echo("  ".join(meta))

    rooms = state.get("room_summary") or {}
    for room_id, stats in sorted(rooms.items()):
        parts = [f"{stats.get('lights_on', 0)} lights on"]
        if stats.get("temp_f") is not None:
            parts.append(f"{round(stats['temp_f'])}°F")
        if stats.get("active_leaks"):
            parts.append(f"{stats['active_leaks']} LEAK")
        line = f"  {room_id:<14} {', '.join(parts)}"
        click.secho(line, fg="red" if stats.get("active_leaks") else None)


@home.group("layout")
def home_layout() -> None:
    """Show, validate, diff, edit, pull, and push v2 apartment layouts."""


@home_layout.command("schema")
def layout_schema() -> None:
    """Print the machine-readable v2 layout schema."""
    click.echo(json.dumps(describe_schema(), indent=2))


@home_layout.command("init")
@click.argument("file", type=click.Path(path_type=Path))
@click.option("--force", is_flag=True, help="Overwrite if file exists.")
def layout_init(file: Path, force: bool) -> None:
    """Create a starter v2 layout JSON file."""
    if file.exists() and not force:
        raise click.ClickException(f"{file} already exists (pass --force to overwrite).")
    _write_layout_file(file, DEFAULT_LAYOUT, {})
    click.secho(f"Initialized v2 layout at {file}", fg="green")


@home_layout.command("validate")
@click.argument("file", type=click.Path(exists=True, path_type=Path))
def layout_validate(file: Path) -> None:
    """Validate a local layout JSON file against backend rules."""
    layout, pins = _read_layout_file(file)
    click.echo(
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


@home_layout.command("show")
@click.option("--file", "file_path", type=click.Path(exists=True, path_type=Path), default=None, help="Inspect a local JSON file instead of live account.")
@click.option("--json", "as_json", is_flag=True, help="Emit normalized JSON.")
def layout_show(file_path: Path | None, as_json: bool) -> None:
    """Show rooms, furniture, and device pins (live account or local --file)."""
    if file_path is not None:
        layout, pins = _read_layout_file(file_path)
    else:
        try:
            state = home_request("GET", "/state")
        except ApiError as error:
            raise click.ClickException(str(error)) from error
        profile = state.get("profile") or {}
        layout = normalize_layout(profile.get("layout") or DEFAULT_LAYOUT)
        pins = normalize_device_pins(profile.get("device_pins") or {})

    if as_json:
        payload: dict[str, Any] = {"version": 2, "rooms": layout["rooms"]}
        if layout.get("furniture") is not None:
            payload["furniture"] = layout["furniture"]
        if pins:
            payload["device_pins"] = pins
        click.echo(json.dumps(payload, indent=2))
        return
    _emit_layout_human(layout, pins)


@home_layout.command("pull")
@click.argument("file", type=click.Path(path_type=Path), required=False)
def layout_pull(file: Path | None) -> None:
    """Pull your live layout from Cozy Commons to a file or stdout."""
    try:
        state = home_request("GET", "/state")
    except ApiError as error:
        raise click.ClickException(str(error)) from error
    profile = state.get("profile") or {}
    layout = normalize_layout(profile.get("layout") or DEFAULT_LAYOUT)
    pins = normalize_device_pins(profile.get("device_pins") or {})
    if file is not None:
        _write_layout_file(file, layout, pins)
        click.secho(f"Saved live layout to {file}", fg="green")
    else:
        payload: dict[str, Any] = {"version": 2, "rooms": layout["rooms"]}
        if layout.get("furniture") is not None:
            payload["furniture"] = layout["furniture"]
        if pins:
            payload["device_pins"] = pins
        click.echo(json.dumps(payload, indent=2))


@home_layout.command("push")
@click.argument("file", type=click.Path(exists=True, path_type=Path))
@click.option("--name", default=None, help="Optional home display name.")
@click.option("--json", "as_json", is_flag=True, help="Emit JSON output.")
def layout_push(file: Path, name: str | None, as_json: bool) -> None:
    """Validate and push a local layout JSON file to your Cozy Commons account."""
    layout, pins = _read_layout_file(file)
    body: dict[str, Any] = {"layout": layout}
    if pins:
        body["device_pins"] = pins
    if name:
        body["name"] = name
    try:
        res = home_request("PUT", "/profile", body)
    except ApiError as error:
        raise click.ClickException(str(error)) from error
    profile = res.get("profile") or {}
    summary = {
        "synced": True,
        "name": profile.get("name"),
        "rooms": len((profile.get("layout") or {}).get("rooms") or []),
        "furniture": len((profile.get("layout") or {}).get("furniture") or []),
        "device_pins": len(profile.get("device_pins") or {}),
    }
    if as_json:
        click.echo(json.dumps(summary, indent=2))
    else:
        click.secho(
            f"Pushed {file} -> {summary['name']!r} ({summary['rooms']} rooms, {summary['furniture']} furniture, {summary['device_pins']} pins)",
            fg="green",
        )


@home_layout.command("diff")
@click.argument("file", type=click.Path(exists=True, path_type=Path))
@click.option("--json", "as_json", is_flag=True, help="Emit JSON diff.")
def layout_diff(file: Path, as_json: bool) -> None:
    """Compare a local layout JSON file against your live Cozy Commons account."""
    local_layout, local_pins = _read_layout_file(file)
    try:
        state = home_request("GET", "/state")
    except ApiError as error:
        raise click.ClickException(str(error)) from error
    profile = state.get("profile") or {}
    remote_layout = normalize_layout(profile.get("layout") or DEFAULT_LAYOUT)
    remote_pins = normalize_device_pins(profile.get("device_pins") or {})

    delta = diff_layouts(remote_layout, remote_pins, local_layout, local_pins)
    if as_json:
        click.echo(json.dumps(delta, indent=2))
        return
    if not delta["has_changes"]:
        click.echo("No differences between local file and live account.")
        return
    for section in ("rooms", "furniture", "device_pins"):
        bucket = delta[section]
        if not any(bucket.values()):
            continue
        click.secho(section, bold=True)
        for item in bucket["added"]:
            click.secho(f"  + {item}", fg="green")
        for item in bucket["changed"]:
            click.secho(f"  ~ {item}", fg="yellow")
        for item in bucket["removed"]:
            click.secho(f"  - {item}", fg="red")


@home_layout.command("edit")
def layout_edit() -> None:
    """Open your live apartment layout in $EDITOR, validate on save, and push."""
    try:
        state = home_request("GET", "/state")
    except ApiError as error:
        raise click.ClickException(str(error)) from error
    profile = state.get("profile") or {}
    layout = normalize_layout(profile.get("layout") or DEFAULT_LAYOUT)
    pins = normalize_device_pins(profile.get("device_pins") or {})
    initial: dict[str, Any] = {"version": 2, "rooms": layout["rooms"]}
    if layout.get("furniture") is not None:
        initial["furniture"] = layout["furniture"]
    if pins:
        initial["device_pins"] = pins

    edited = click.edit(json.dumps(initial, indent=2) + "\n", extension=".json")
    if edited is None:
        click.echo("Edit cancelled; nothing changed.")
        return
    try:
        parsed = json.loads(edited)
        next_layout = normalize_layout({k: v for k, v in parsed.items() if k in ("version", "rooms", "furniture")})
        next_pins = normalize_device_pins(parsed.get("device_pins") or {})
    except (json.JSONDecodeError, LayoutError) as error:
        raise click.ClickException(f"Invalid layout JSON: {error}") from error

    body: dict[str, Any] = {"layout": next_layout, "device_pins": next_pins}
    try:
        home_request("PUT", "/profile", body)
    except ApiError as error:
        raise click.ClickException(str(error)) from error
    click.secho("Saved updated layout to your Cozy Commons account.", fg="green")


@home.group("room")
def home_room() -> None:
    """Add, update, or remove rooms."""


@home_room.command("set")
@click.argument("room_id")
@click.option("--name", default=None)
@click.option("--x", type=float, default=None)
@click.option("--y", type=float, default=None)
@click.option("--w", type=float, default=None)
@click.option("--h", type=float, default=None)
@click.option("--windows", default=None, help="Comma-separated edges (north,west,east,south) or 'none'.")
@click.option("--file", "file_path", type=click.Path(exists=True, path_type=Path), default=None)
@click.option("--json", "as_json", is_flag=True)
def room_set(
    room_id: str,
    name: str | None,
    x: float | None,
    y: float | None,
    w: float | None,
    h: float | None,
    windows: str | None,
    file_path: Path | None,
    as_json: bool,
) -> None:
    """Add or update a room (live account by default, or local --file)."""
    room: dict[str, Any] = {"id": room_id}
    if name is not None:
        room["name"] = name
    for key, val in (("x", x), ("y", y), ("w", w), ("h", h)):
        if val is not None:
            room[key] = val
    parsed_win = _parse_windows(windows)
    if parsed_win is not None:
        room["windows"] = parsed_win
    _apply_ops(file_path, [{"op": "upsert_room", "room": room}], as_json=as_json)


@home_room.command("rm")
@click.argument("room_id")
@click.option("--file", "file_path", type=click.Path(exists=True, path_type=Path), default=None)
@click.option("--json", "as_json", is_flag=True)
def room_rm(room_id: str, file_path: Path | None, as_json: bool) -> None:
    """Remove a room by id."""
    _apply_ops(file_path, [{"op": "remove_room", "id": room_id}], as_json=as_json)


@home.group("furniture")
def home_furniture() -> None:
    """Add, move, rotate, resize, or remove furniture."""


@home_furniture.command("add")
@click.argument("kind", type=click.Choice(sorted(FURNITURE_DEFAULTS)))
@click.argument("furniture_id")
@click.option("--x", type=float, required=True)
@click.option("--y", type=float, required=True)
@click.option("--w", type=float, default=None)
@click.option("--h", type=float, default=None)
@click.option("--rot", "--rotation", "rotation", type=click.Choice([str(r) for r in ALLOWED_ROTATIONS]), default="0")
@click.option("--room", default=None)
@click.option("--label", default=None)
@click.option("--file", "file_path", type=click.Path(exists=True, path_type=Path), default=None)
@click.option("--json", "as_json", is_flag=True)
def furniture_add(
    kind: str,
    furniture_id: str,
    x: float,
    y: float,
    w: float | None,
    h: float | None,
    rotation: str,
    room: str | None,
    label: str | None,
    file_path: Path | None,
    as_json: bool,
) -> None:
    """Add a new furniture piece."""
    piece: dict[str, Any] = {"id": furniture_id, "type": kind, "x": x, "y": y, "rotation": int(rotation)}
    if w is not None:
        piece["w"] = w
    if h is not None:
        piece["h"] = h
    if room is not None:
        piece["room"] = room
    if label is not None:
        piece["label"] = label
    _apply_ops(file_path, [{"op": "upsert_furniture", "furniture": piece}], as_json=as_json)


@home_furniture.command("move")
@click.argument("furniture_id")
@click.argument("x", type=float)
@click.argument("y", type=float)
@click.option("--rot", "--rotation", "rotation", type=click.Choice([str(r) for r in ALLOWED_ROTATIONS]), default=None)
@click.option("--w", type=float, default=None)
@click.option("--h", type=float, default=None)
@click.option("--room", default=None)
@click.option("--file", "file_path", type=click.Path(exists=True, path_type=Path), default=None)
@click.option("--json", "as_json", is_flag=True)
def furniture_move(
    furniture_id: str,
    x: float,
    y: float,
    rotation: str | None,
    w: float | None,
    h: float | None,
    room: str | None,
    file_path: Path | None,
    as_json: bool,
) -> None:
    """Move, resize, or rotate an existing furniture piece."""
    piece: dict[str, Any] = {"id": furniture_id, "x": x, "y": y}
    if rotation is not None:
        piece["rotation"] = int(rotation)
    if w is not None:
        piece["w"] = w
    if h is not None:
        piece["h"] = h
    if room is not None:
        piece["room"] = room
    _apply_ops(file_path, [{"op": "upsert_furniture", "furniture": piece}], as_json=as_json)


@home_furniture.command("rm")
@click.argument("furniture_id")
@click.option("--file", "file_path", type=click.Path(exists=True, path_type=Path), default=None)
@click.option("--json", "as_json", is_flag=True)
def furniture_rm(furniture_id: str, file_path: Path | None, as_json: bool) -> None:
    """Remove a furniture item by id."""
    _apply_ops(file_path, [{"op": "remove_furniture", "id": furniture_id}], as_json=as_json)


@home.group("pin")
def home_pin() -> None:
    """Place, move, or remove smart device pins on the 0..100 floor plan."""


@home_pin.command("set")
@click.argument("entity_id")
@click.argument("x", type=float)
@click.argument("y", type=float)
@click.option("--file", "file_path", type=click.Path(exists=True, path_type=Path), default=None)
@click.option("--json", "as_json", is_flag=True)
def pin_set(entity_id: str, x: float, y: float, file_path: Path | None, as_json: bool) -> None:
    """Set a smart device pin coordinate."""
    _apply_ops(file_path, [{"op": "set_pin", "entity_id": entity_id, "x_pct": x, "y_pct": y}], as_json=as_json)


@home_pin.command("rm")
@click.argument("entity_id")
@click.option("--file", "file_path", type=click.Path(exists=True, path_type=Path), default=None)
@click.option("--json", "as_json", is_flag=True)
def pin_rm(entity_id: str, file_path: Path | None, as_json: bool) -> None:
    """Remove a smart device pin override."""
    _apply_ops(file_path, [{"op": "remove_pin", "entity_id": entity_id}], as_json=as_json)


@home.command("apply")
@click.argument("source", default="-")
@click.option("--file", "file_path", type=click.Path(exists=True, path_type=Path), default=None)
@click.option("--json", "as_json", is_flag=True)
def home_apply(source: str, file_path: Path | None, as_json: bool) -> None:
    """Apply a JSON batch of atomic edit operations from stdin (`-`) or a file path."""
    raw = sys.stdin.read() if source == "-" else Path(source).read_text(encoding="utf-8")
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as error:
        raise click.ClickException(f"Invalid JSON operations: {error}") from error
    ops = parsed["operations"] if isinstance(parsed, dict) and "operations" in parsed else parsed
    _apply_ops(file_path, ops, as_json=as_json)


if __name__ == "__main__":
    main()
