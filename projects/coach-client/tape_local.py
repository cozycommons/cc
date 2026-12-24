#!/usr/bin/env python3
"""Zero-dependency Local / Tailnet asset & replay server for Tape (CS:GO & CS2).

Serves locally exported BSP maps (.glb), rigged player/weapon GLBs, multi-level
Source radars, and viewer-rounds JSON directly to Tape (https://cozycommons.dev/tape
or local Vite dev server) without ever uploading copyrighted game assets to the VPS.

Usage:
    # Local machine only (default: %LOCALAPPDATA%\\kayo-lab\\data on Windows)
    python projects/coach-client/tape_local.py

    # Serve across your Tailnet
    python projects/coach-client/tape_local.py --host 0.0.0.0 --allow-host node.example.ts.net
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Iterable
from urllib.parse import parse_qs, urlsplit

VIEWER = Path(__file__).resolve().parent / "app" / "web" / "viewer"
VIEWER_TYPES = {".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8"}
SAFE_ID_RE = re.compile(r"^[A-Za-z0-9_-]+$")
ROUND_ROUTE_RE = re.compile(r"^/api/viewer-rounds/(?!manifest$)([A-Za-z0-9_-]+)$")
MAP_OR_PLACE_RE = re.compile(r"^/api/(csgo-maps|cs2-maps|csgo-places)/([A-Za-z0-9_-]+)$")
RADAR_ROUTE_RE = re.compile(r"^/api/csgo-radar/([A-Za-z0-9_-]+)(?:/([A-Za-z0-9_-]+))?$")
MODEL_FILE_RE = re.compile(r"[A-Za-z0-9_-]+[.](?:glb|json)")

LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "[::1]"}
HOST_RE = re.compile(r"([a-zA-Z0-9.-]+|\[::1\])(?::[0-9]{1,5})?")


MIME_BY_SUFFIX = {
    ".json": "application/json; charset=utf-8",
    ".glb": "model/gltf-binary",
    ".webp": "image/webp",
    ".png": "image/png",
}


def default_data_dir() -> Path:
    if data := os.environ.get("TAPE_CLIENT_DATA"):
        return Path(data)
    if os.name == "nt":
        local_app = os.environ.get("LOCALAPPDATA")
        if local_app:
            return Path(local_app) / "kayo-lab" / "data"
    xdg = os.environ.get("XDG_DATA_HOME")
    if xdg:
        return Path(xdg) / "tape" / "data"
    return Path.home() / ".local" / "share" / "tape" / "data"


def is_allowed_origin(origin: str, extra_origins: Iterable[str] = ()) -> bool:
    if not origin or "\r" in origin or "\n" in origin:
        return False
    if origin == "https://cozycommons.dev" or origin in extra_origins:
        return True
    scheme, _, authority = origin.partition("://")
    host = HOST_RE.fullmatch(authority)
    return scheme in {"http", "https"} and host is not None and host[1].lower() in LOOPBACK_HOSTS


def _read_json(path: Path, fallback):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return fallback


def list_viewer_rounds(data_dir: Path) -> dict:
    root = data_dir / "viewer-rounds"
    if not root.is_dir():
        return {"rounds": []}
    manifest = _read_json(root / "manifest.json", {})
    indexed = {
        r["id"]: r
        for r in manifest.get("rounds", [])
        if isinstance(r, dict) and r.get("id")
    }
    rounds = []
    for path in sorted(root.glob("*.json")):
        rid = path.stem
        if rid == "manifest" or rid.endswith(".batch") or not SAFE_ID_RE.fullmatch(rid):
            continue
        if rid in indexed:
            rounds.append(indexed[rid])
            continue
        rec = _read_json(path, {})
        if not isinstance(rec, dict) or not rec.get("map") or not isinstance(rec.get("round"), int):
            continue
        rounds.append(
            {
                "id": rid,
                "game": rec.get("game") or "csgo",
                "map": rec["map"],
                "round": rec["round"],
                "title": rec.get("title") or f"{rec['map']} round {rec['round'] + 1}",
                "scoreBefore": (rec.get("roundInfo") or {}).get("scoreBefore"),
                "kills": len(rec.get("kills") or []),
            }
        )
    return {"rounds": rounds}


def _list_map_names(folder: Path) -> list[str]:
    if not folder.is_dir():
        return []
    return sorted(
        p.stem
        for p in folder.glob("*.glb")
        if SAFE_ID_RE.fullmatch(p.stem)
    )


def build_health_payload(data_dir: Path) -> dict:
    rounds = list_viewer_rounds(data_dir).get("rounds", [])
    csgo_maps = _list_map_names(data_dir / "geometry" / "csgo")
    cs2_maps = _list_map_names(data_dir / "geometry" / "cs2")
    has_models = (data_dir / "geometry" / "csgo" / "models" / "manifest.json").is_file()
    return {
        "ok": True,
        "service": "tape-local-node",
        "rounds_count": len(rounds),
        "maps": {"csgo": csgo_maps, "cs2": cs2_maps},
        "has_csgo_models": has_models,
    }


def safe_child(root: Path, *parts: str) -> Path | None:
    if not parts:
        return None
    try:
        base = os.path.realpath(root)
        names = []
        for part in parts:
            if not isinstance(part, str):
                return None
            name = os.path.basename(part)
            if not name or name != part or name.endswith((".", " ")) or any(c in name for c in "/\\:\x00"):
                return None
            names.append(name)
        target = os.path.realpath(os.path.join(base, *names))
        if not target.startswith(os.path.join(base, "")):
            return None
        return Path(target)
    except (OSError, ValueError):
        return None


def viewer_file(root: Path, route: str) -> tuple[Path, str] | None:
    if route in ("/watch3d", "/replay3d.html"):
        target = safe_child(root, "index.html")
        mime = "text/html; charset=utf-8"
    elif route.startswith("/viewer/assets/"):
        name = route.removeprefix("/viewer/assets/")
        parts = name.split("/")
        if not all(re.fullmatch(r"[A-Za-z0-9_.-]+", part) for part in parts):
            return None
        mime = VIEWER_TYPES.get(Path(name).suffix)
        if not mime:
            return None
        target = safe_child(root / "assets", *parts)
    else:
        return None
    return (target, mime) if target and target.is_file() else None


def resolve_asset_request(data_dir: Path, path: str, query: dict[str, list[str]]) -> tuple[int, str, Path | dict]:
    if asset := viewer_file(VIEWER, path):
        target, mime = asset
        return 200, mime, target
    if path == "/api/health":
        return 200, "application/json; charset=utf-8", build_health_payload(data_dir)
    if path == "/api/viewer-rounds":
        return 200, "application/json; charset=utf-8", list_viewer_rounds(data_dir)

    return source_asset(data_dir, path, zones_only=query.get("zones") == ["1"])


def source_asset(data_dir: Path, path: str, *, zones_only: bool = False) -> tuple[int, str, Path | dict]:
    m_round = ROUND_ROUTE_RE.fullmatch(path)
    if m_round:
        if m_round.group(1) == "manifest":
            return 404, "application/json; charset=utf-8", {"error": "Round not found"}
        target = safe_child(data_dir / "viewer-rounds", f"{m_round.group(1)}.json")
        if not target or not target.is_file():
            return 404, "application/json; charset=utf-8", {"error": "Round not found"}
        return 200, MIME_BY_SUFFIX[".json"], target

    if path.startswith("/api/csgo-models/"):
        parts = path.removeprefix("/api/csgo-models/").split("/")
        if not MODEL_FILE_RE.fullmatch(parts[-1]) or not all(SAFE_ID_RE.fullmatch(p) for p in parts[:-1]):
            return 404, MIME_BY_SUFFIX[".json"], {"error": "Model asset not found"}
        target = safe_child(data_dir / "geometry" / "csgo" / "models", *parts)
        if not target or not target.is_file():
            return 404, "application/json; charset=utf-8", {"error": "Model asset not found"}
        return 200, MIME_BY_SUFFIX[target.suffix], target

    m_radar = RADAR_ROUTE_RE.fullmatch(path)
    if m_radar:
        map_name, level = m_radar.groups()
        radar_root = data_dir / "geometry" / "csgo" / "radar"
        if level:
            target = safe_child(radar_root, f"{map_name}_{level}.webp")
            if not target or not target.is_file():
                target = safe_child(radar_root, f"{map_name}_{level}.png")
        else:
            target = safe_child(radar_root, f"{map_name}.radar.json")
        if not target or not target.is_file():
            return 404, "application/json; charset=utf-8", {"error": "Radar asset not found"}
        return 200, MIME_BY_SUFFIX[target.suffix], target

    m_asset = MAP_OR_PLACE_RE.fullmatch(path)
    if m_asset:
        kind, name = m_asset.groups()
        if kind == "csgo-places":
            root = data_dir / "geometry" / "csgo"
            target = safe_child(root, f"{name}.places.json")
            if zones_only:
                zones = safe_child(root, f"{name}.zones.json")
                if zones and zones.is_file():
                    return 200, MIME_BY_SUFFIX[".json"], zones
                data = _read_json(target, {}) if target else {}
                return 200, MIME_BY_SUFFIX[".json"], {"places": [], "zones": data.get("zones", [])}
            if not target or not target.is_file():
                return 404, "application/json; charset=utf-8", {"error": "Places file not found"}
            return 200, MIME_BY_SUFFIX[".json"], target
        game_dir = "cs2" if kind == "cs2-maps" else "csgo"
        target = safe_child(data_dir / "geometry" / game_dir, f"{name}.glb")
        if not target or not target.is_file():
            return 404, "application/json; charset=utf-8", {"error": "Map geometry not found"}
        return 200, MIME_BY_SUFFIX[".glb"], target

    return 404, "application/json; charset=utf-8", {"error": "Unknown Tape node route"}


class TapeLocalServer(ThreadingHTTPServer):
    request_queue_size = 32


def make_handler(
    data_dir: Path,
    extra_origins: tuple[str, ...] = (),
    extra_hosts: tuple[str, ...] = (),
    *,
    include_loopback: bool = True,
) -> type[BaseHTTPRequestHandler]:
    base_hosts = LOOPBACK_HOSTS if include_loopback else set()
    allowed_hosts = base_hosts | {name.lower() for name in extra_hosts}

    class TapeLocalHandler(BaseHTTPRequestHandler):
        def setup(self) -> None:
            self.request.settimeout(30.0)
            super().setup()

        def parse_request(self) -> bool:
            if not super().parse_request():
                return False
            hosts = self.headers.get_all("Host", [])
            host = HOST_RE.fullmatch(hosts[0]) if len(hosts) == 1 else None
            if not host or host[1].lower() not in allowed_hosts:
                self.send_error(403, "Host not allowed")
                return False
            origins = self.headers.get_all("Origin", [])
            if origins and (len(origins) != 1 or not is_allowed_origin(origins[0], extra_origins)):
                self.send_error(403, "Origin not allowed")
                return False
            return True

        def _send_cors(self) -> None:
            if origin := self.headers.get("Origin"):
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
                self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
                self.send_header("Access-Control-Allow-Headers", "Content-Type")
                self.send_header("Access-Control-Allow-Private-Network", "true")

        def do_OPTIONS(self):
            self.send_response(204)
            self._send_cors()
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self):
            parsed = urlsplit(self.path)
            query = parse_qs(parsed.query)
            status, mime, payload = resolve_asset_request(data_dir, parsed.path, query)
            if isinstance(payload, Path):
                try:
                    stream = payload.open("rb")
                except OSError:
                    status = 404
                    mime = "application/json; charset=utf-8"
                    payload = {"error": "Asset unreadable"}
                else:
                    with stream:
                        self._headers(status, mime, os.fstat(stream.fileno()).st_size)
                        try:
                            shutil.copyfileobj(stream, self.wfile, length=256 * 1024)
                        except (ConnectionError, TimeoutError):
                            return
                    return
            body = json.dumps(payload).encode("utf-8")
            self._headers(status, mime, len(body))
            self.wfile.write(body)

        def _headers(self, status: int, mime: str, size: int) -> None:
            self.send_response(status)
            self._send_cors()
            self.send_header("Content-Type", mime)
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Content-Length", str(size))
            self.end_headers()

        def log_message(self, format, *args):  # noqa: A002
            return

    return TapeLocalHandler


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Serve local CS:GO / CS2 maps, rigged models, radars, and rounds to Tape.",
    )
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (use 0.0.0.0 for Tailnet)")
    parser.add_argument("--allow-host", action="append", default=[], help="Additional node hostname or IP (repeatable)")
    parser.add_argument("--port", type=int, default=8765, help="Bind port (default: 8765)")
    parser.add_argument("--data-dir", type=Path, default=default_data_dir(), help="Local data directory")
    parser.add_argument(
        "--allow-origin",
        action="append",
        default=[],
        help="Additional allowed CORS origin (may be repeated)",
    )
    args = parser.parse_args(argv)

    data_dir = args.data_dir.expanduser().resolve()
    health = build_health_payload(data_dir)
    bind_host = args.host.strip().lower()
    is_loopback_bind = bind_host in {"127.0.0.1", "localhost", "::1", "[::1]"}
    extra_hosts = tuple(args.allow_host)
    if not is_loopback_bind and not extra_hosts and bind_host not in {"0.0.0.0", "::"}:
        extra_hosts = (f"[{bind_host}]" if ":" in bind_host and not bind_host.startswith("[") else bind_host,)
    server = TapeLocalServer(
        (args.host, args.port),
        make_handler(
            data_dir,
            tuple(args.allow_origin),
            extra_hosts,
            include_loopback=is_loopback_bind,
        ),
    )
    print(f"Tape Local Node listening on http://{args.host}:{args.port}")
    print(f"  Data dir : {data_dir}")
    print(
        f"  Indexed  : {health['rounds_count']} rounds | "
        f"CS:GO maps: {len(health['maps']['csgo'])} | "
        f"CS2 maps: {len(health['maps']['cs2'])} | "
        f"Models: {'ready' if health['has_csgo_models'] else 'missing'}"
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
