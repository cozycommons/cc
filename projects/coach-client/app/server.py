from __future__ import annotations

import ctypes
import gzip
import hashlib
import json
import logging
from logging.handlers import RotatingFileHandler
import math
import os
import re
import subprocess
import sys
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from datetime import date, datetime
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from collections.abc import Callable
from typing import Any

import glob
import gc
from functools import cache
import threading

import _shared
import aim
import coaching
import coaching_reference
import evidence as stats
import fights
import flash_grade
import flash_sim
import flash_coverage
import flash_pov
import intel
import map3d
import meta
import moments
import playbook
import personal_flashes
import practice
import reels
import report
import replay_ingest
import swing
import trends
from coach import attackers_by_round, coach
from map_cover import cover
from tape_device import NoRedirect, TapeDevice
from tape_uploads import TapeUploads, match_file
from tape_local import safe_child, source_asset, viewer_file
from replay_coach import replay_findings

ROOT = Path(__file__).resolve().parent
WEB = ROOT / "web"
VIEWER = WEB / "viewer"
DATA = Path(os.environ.get("TAPE_CLIENT_DATA", ROOT / "data"))
REF_POSES = ROOT / "geometry" / "highrise_ref_poses.json"
GEOMETRY = ROOT / "geometry"
HOME = Path.home()
WINDOWS = os.name == "nt"
if WINDOWS:
    _share = Path(os.environ["LOCALAPPDATA"]) / "cozy-coach"
    _default_cli, _default_dotnet = _share / "vrf-cli", _share / "dotnet" / "dotnet.exe"
    _default_demos = str(Path(os.environ["LOCALAPPDATA"]) / "VALORANT" / "Saved" / "Demos" / "*.vrf")
else:
    _default_cli, _default_dotnet = HOME / ".local/share/cozy-coach/vrf-cli", HOME / ".dotnet/dotnet"
    _default_demos = str(HOME / "VALORANT" / "Demos" / "*.vrf")
VRF_CLI = Path(os.environ.get("TAPE_VRF_CLI") or os.environ.get("COACH_VRF_CLI") or _default_cli)
if VRF_CLI.name.lower() in {"clireader.exe", "clireader.dll"}:
    VRF_CLI = VRF_CLI.parent
DOTNET = os.environ.get("TAPE_DOTNET") or os.environ.get("COACH_DOTNET") or str(_default_dotnet)
DEMOS_GLOB = os.environ.get("TAPE_DEMOS", _default_demos)
PARSER_SETUP = os.environ.get("TAPE_PARSER_SETUP") or None
REPORTS = Path(os.environ["TAPE_REPORTS_DIR"]) if os.environ.get("TAPE_REPORTS_DIR") else None
HENRIK = "https://api.henrikdev.xyz"
RANGE = practice.RangeSource(os.environ.get("TAPE_RANGE_URL") or None)
MAPS_URL = "https://valorant-api.com/v1/maps"
ABILITIES = ("knife", "flash", "molly", "ult")
SIDES = ("attack", "defense")
# Competitive and unrated both use 12-round halves; side detection relies on it.
MODES = ("competitive", "unrated", "premier")
MATCH_WRITE_LOCK = threading.Lock()

Json = dict[str, Any]


class ApiError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


# ---------- storage ----------


def local_path(root: Path, *parts: str) -> Path:
    path = safe_child(root, *parts)
    if path is None:
        raise ApiError(400, "Invalid local filename")
    return path


def read_json(path: Path, default: Any) -> Any:
    if not path.exists():
        return default
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(value, indent=1), encoding="utf-8")
    tmp.replace(path)


def api_key() -> str:
    key = os.environ.get("HENRIK_API_KEY") or ""
    key_file = DATA / "henrik_key.txt"
    if not key and key_file.exists():
        key = key_file.read_text(encoding="utf-8").strip()
    if not key:
        raise ApiError(400, f"No HenrikDev key. Set HENRIK_API_KEY or write it to {key_file}.")
    return key


def api_segment(value: str) -> str:
    if not isinstance(value, str) or value in {".", ".."} or not value.isprintable() or not re.fullmatch(r"[^/\\?#]+", value):
        raise ApiError(400, "Invalid account or match identifier")
    return urllib.parse.quote(value, safe="")


def http_json(url: str, retries_429: int = 0) -> Json:
    if url != MAPS_URL and not url.startswith(HENRIK + "/valorant/"):
        raise ApiError(400, "Unknown data service")
    req = urllib.request.Request(url, headers={"User-Agent": "tape-client"})
    if url != MAPS_URL:
        req.add_unredirected_header("Authorization", api_key())
    client = urllib.request.build_opener(NoRedirect())
    for attempt in range(retries_429 + 1):
        try:
            with client.open(req, timeout=60) as resp:
                return json.load(resp)
        except urllib.error.HTTPError as err:
            err.close()
            if err.code == 429 and attempt < retries_429:
                time.sleep(min(int(err.headers.get("x-ratelimit-reset") or 20), 60) + 1)
                continue
            raise ApiError(502, f"{req.host} returned HTTP {err.code}") from err
    raise AssertionError("unreachable")


def henrik(path: str, **query: Any) -> Json:
    qs = urllib.parse.urlencode({k: v for k, v in query.items() if v is not None})
    return http_json(f"{HENRIK}{path}{'?' + qs if qs else ''}", retries_429=4)


# ---------- maps ----------


def load_maps() -> dict[str, Json]:
    """Playable maps keyed by display name, with minimap transform and callouts."""
    cache = DATA / "maps.json"
    raw = read_json(cache, None)
    if raw is None or time.time() - cache.stat().st_mtime > 7 * 86400:
        raw = http_json(MAPS_URL)["data"]
        write_json(cache, raw)
    maps: dict[str, Json] = {}
    for m in raw:
        if not m.get("xMultiplier") or not m.get("displayIcon") or not m.get("callouts"):
            continue
        entry = {
            "name": m["displayName"],
            "image": m["displayIcon"],
            "xm": m["xMultiplier"],
            "ym": m["yMultiplier"],
            "xa": m["xScalarToAdd"],
            "ya": m["yScalarToAdd"],
        }
        entry["callouts"] = [
            {
                "name": meta.callout_name(c),
                "area": c["superRegionName"],
                **to_minimap(entry, c["location"]["x"], c["location"]["y"]),
            }
            for c in m["callouts"]
        ]
        maps[entry["name"]] = entry
    return maps


def to_minimap(m: Json, x: float, y: float) -> Json:
    """Game world (x, y) to minimap image fractions (u right, v down).

    valorant-api's transform swaps axes: image x comes from game y.
    """
    return {"u": round(y * m["xm"] + m["xa"], 4), "v": round(x * m["ym"] + m["ya"], 4)}


def nearest_callout(m: Json, point: Json) -> str:
    best = min(m["callouts"], key=lambda c: math.dist((c["u"], c["v"]), (point["u"], point["v"])))
    return best["name"]


# ---------- matches ----------


def sync_matches(name: str, tag: str, mode: str, pages: int) -> Json:
    if mode not in MODES:
        raise ApiError(400, f"mode must be one of {MODES}")
    account = henrik(f"/valorant/v2/account/{api_segment(name)}/{api_segment(tag)}")["data"]
    region = account["region"]
    accounts = [a for a in load_accounts() if a["puuid"] != account["puuid"]]
    accounts.append({"name": name, "tag": tag, "puuid": account["puuid"], "region": region})
    write_json(DATA / "accounts.json", accounts)
    result = sync_account_matches(name, tag, region, mode, pages)
    try:
        result["deathmatch"] = sync_account_matches(name, tag, region, "deathmatch", pages)
    except (ApiError, OSError) as err:
        # Practice sync failing must not hide the ranked games we already saved.
        result["deathmatch"] = {"error": str(err)}
        print(f"Deathmatch sync failed: {err}", flush=True)
    return result


def sync_account_matches(name: str, tag: str, region: str, mode: str, pages: int) -> Json:
    """Use an already registered account without looking it up or rewriting accounts.json."""
    deathmatch = mode == "deathmatch"
    folder = DATA / ("deathmatch" if deathmatch else "matches")
    new = seen = 0
    for page in range(pages):
        batch = henrik(
            f"/valorant/v4/matches/{api_segment(region)}/pc/{api_segment(name)}/{api_segment(tag)}",
            mode=mode,
            size=10,
            start=page * 10,
        )["data"]
        for match in batch:
            queue = practice.queue_id(match)
            if (deathmatch and queue != "deathmatch") or (not deathmatch and queue in ("deathmatch", "teamdeathmatch")):
                continue
            path = local_path(folder, f"{match['metadata']['match_id']}.json")
            seen += 1
            with MATCH_WRITE_LOCK:
                if not path.exists():
                    new += 1
                write_json(path, match)
        if len(batch) < 10:
            break
    return {"seen": seen, "new": new, "total": len(list(folder.glob("*.json")))}


REPLAY_REMIND_DAYS = 7
TOAST_APP_ID = r"{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe"


def sync_after_game() -> None:
    for account in load_accounts():
        for mode in ("deathmatch", "competitive"):
            try:
                sync_account_matches(account["name"], account["tag"], account["region"], mode, 1)
            except (ApiError, OSError) as err:
                print(f"Post-game {mode} sync failed: {err}", flush=True)
    remind_missing_replays(time.time())


def _started_epoch(match: Json) -> float | None:
    stamp = str((match.get("metadata") or {}).get("started_at") or "")
    try:
        return datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def missing_replays(now: float) -> list[Json]:
    demos = {Path(name).stem for name in glob.glob(DEMOS_GLOB)}
    replays = {p.name.split(".")[0] for p in (DATA / "replays").glob("*.json.gz")}
    out = []
    for match in load_matches():
        md = match.get("metadata") or {}
        started = _started_epoch(match)
        match_id = str(md.get("match_id") or "")
        if practice.queue_id(match) != "competitive" or started is None or now - started > REPLAY_REMIND_DAYS * 86400:
            continue
        if match_id in demos or match_id in replays:
            continue
        out.append({"match_id": match_id, "map": (md.get("map") or {}).get("name"), "started_at": md.get("started_at")})
    return sorted(out, key=lambda m: str(m["started_at"]), reverse=True)


def remind_missing_replays(now: float) -> list[Json]:
    path = DATA / "meta" / "replay_reminders.json"
    reminded = set(read_json(path, []))
    fresh = [m for m in missing_replays(now) if m["match_id"] not in reminded]
    if not fresh:
        return []
    maps = ", ".join(str(m["map"] or "?") for m in fresh)
    title = f"{len(fresh)} ranked game{'s' if len(fresh) > 1 else ''} without a replay"
    show_toast(title, f"{maps}. In VALORANT: Career, open the match, Download replay.")
    write_json(path, sorted(reminded | {m["match_id"] for m in fresh}))
    return fresh


def show_toast(title: str, body: str) -> bool:
    if not WINDOWS:
        print(f"{title}. {body}", flush=True)
        return True
    script = (
        "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null;"
        "$t = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent("
        "[Windows.UI.Notifications.ToastTemplateType]::ToastText02);"
        "$x = $t.GetElementsByTagName('text');"
        "$x.Item(0).AppendChild($t.CreateTextNode($env:TAPE_TOAST_TITLE)) > $null;"
        "$x.Item(1).AppendChild($t.CreateTextNode($env:TAPE_TOAST_BODY)) > $null;"
        "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($env:TAPE_TOAST_APP_ID)"
        ".Show([Windows.UI.Notifications.ToastNotification]::new($t))"
    )
    env = {
        **os.environ,
        "TAPE_TOAST_TITLE": str(title),
        "TAPE_TOAST_BODY": str(body),
        "TAPE_TOAST_APP_ID": TOAST_APP_ID,
    }
    try:
        done = subprocess.run(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
            env=env,
            capture_output=True, timeout=30, creationflags=WINDOWS_BACKGROUND,
        )
        return done.returncode == 0
    except (OSError, subprocess.TimeoutExpired) as err:
        print(f"Replay reminder failed: {err}", flush=True)
        return False


def location_of(kill: Json, puuid: str) -> Json | None:
    for pl in kill.get("player_locations") or []:
        if pl["player"]["puuid"] == puuid:
            return pl["location"]
    return None


def load_accounts() -> list[Json]:
    """Your Riot accounts; every synced match is analysed from whichever one played it."""
    return read_json(DATA / "accounts.json", [])


_CACHE_LOCK = threading.Lock()
_REPLAY_READ = threading.Lock()
_CACHE_IDLE_SECONDS = 90
_last_request = time.monotonic()
_active_requests = 0


def _put(cache: dict, key: Any, value: Any, limit: int) -> None:
    # Caller holds the cache lock. Replacements must not evict unrelated entries.
    if key not in cache and len(cache) >= limit:
        cache.pop(next(iter(cache)))
    cache[key] = value


_MATCH_CACHE: dict[Path, tuple[int, int, Json]] = {}
_REPLAY_CACHE: dict[Path, tuple[int, int, Json]] = {}
_DERIVED_CACHE: dict[str, tuple[object, Json]] = {}
_STATIC_GZIP_CACHE: dict[Path, tuple[int, int, bytes]] = {}
_COMPRESSIBLE_PREFIXES = ("text/", "application/json", "application/javascript", "image/svg", "model/gltf-binary")


def _file_stamp(path: Path) -> tuple[str, int, int]:
    try:
        st = path.stat()
        return (str(path), st.st_mtime_ns, st.st_size)
    except FileNotFoundError:
        return (str(path), 0, 0)


def _dir_stamp(folder: Path, pattern: str) -> tuple[tuple[str, int, int], ...]:
    if not folder.is_dir():
        return ()
    rows = []
    for path in sorted(folder.glob(pattern)):
        try:
            st = path.stat()
            rows.append((path.name, st.st_mtime_ns, st.st_size))
        except FileNotFoundError:
            continue
    return tuple(rows)


# Serialize full-library summaries. Keep their small JSON results across idle
# eviction so reopening the home page doesn't reparse every replay.
_BUILD_LOCK = threading.Lock()
_FLOOR_LOCK = threading.Lock()


@cache
def _analysis_version() -> str:
    digest = hashlib.blake2b(digest_size=12)
    for module in sorted(ROOT.glob("*.py")):
        if not module.name.startswith("test_"):
            digest.update(module.read_bytes())
    return digest.hexdigest()


def _snapshot(key: str, stamp: object, build: Callable[[], Json]) -> Json:
    signature = hashlib.sha256(repr((_analysis_version(), stamp)).encode()).hexdigest()
    path = DATA / "replay-views" / (hashlib.sha256(key.encode()).hexdigest() + ".json")
    # A dashboard rebuild must not delay the first frame of an unrelated replay.
    with _FLOOR_LOCK if key.startswith("map3d:") else _BUILD_LOCK:
        try:
            saved = read_json(path, {})
            if isinstance(saved, dict) and saved.get("signature") == signature:
                return saved["result"]
        except (OSError, ValueError, KeyError):
            pass
        result = build()
        try:
            # A post-import worker and a request can complete concurrently.
            path.parent.mkdir(exist_ok=True, parents=True)
            tmp = path.with_suffix(f".{os.getpid()}.tmp")
            tmp.write_text(json.dumps({"signature": signature, "result": result}), encoding="utf-8")
            tmp.replace(path)
        except OSError as err:
            print(f"Replay view cache unavailable: {err}", flush=True)
        return result


def _load_replay_doc(path: Path) -> Json:
    # A cold player, map and flash request may all need the same large document.
    with _REPLAY_READ:
        st = path.stat()
        key = (st.st_mtime_ns, st.st_size)
        with _CACHE_LOCK:
            cached = _REPLAY_CACHE.get(path)
            if cached and cached[:2] == key:
                return cached[2]
        with gzip.open(path, "rt", encoding="utf-8") as f:
            doc = json.load(f)
        with _CACHE_LOCK:
            _put(_REPLAY_CACHE, path, (*key, doc), 1)
        return doc


def _other_map(path: Path, name: str) -> bool:
    # replay_ingest writes match_id and map first. Older layouts fall back to
    # parsing the full document rather than trusting a nested "map" field.
    with gzip.open(path, "rb") as f:
        header = f.read(512)
    match = re.match(rb'\s*\{\s*"match_id"\s*:\s*"[a-zA-Z0-9-]+"\s*,\s*"map"\s*:\s*"([a-zA-Z0-9 ]+)"', header)
    return bool(match and match[1].decode() != name)


def _load_replays_cached(map_name: str | None = None) -> list[Json]:
    folder = DATA / "replays"
    if not folder.is_dir():
        return []
    docs = []
    for path in sorted(folder.glob("*.json.gz")):
        try:
            if map_name and _other_map(path, map_name):
                continue
            doc = _load_replay_doc(path)
        except (OSError, ValueError):
            continue
        if map_name and doc.get("map") != map_name:
            continue
        docs.append(doc)
    return docs


def load_matches(map_name: str | None = None) -> list[Json]:
    folder = DATA / "matches"
    if not folder.is_dir():
        return []
    out = []
    for path in sorted(folder.glob("*.json")):
        try:
            st = path.stat()
        except FileNotFoundError:
            continue
        with _CACHE_LOCK:
            cached = _MATCH_CACHE.get(path)
        if cached and cached[0] == st.st_mtime_ns and cached[1] == st.st_size:
            match = cached[2]
        else:
            match = read_json(path, {})
            with _CACHE_LOCK:
                _put(_MATCH_CACHE, path, (st.st_mtime_ns, st.st_size, match), 256)
        if map_name and match.get("metadata", {}).get("map", {}).get("name") != map_name:
            continue
        out.append(match)
    return out


def extract_events(match: Json, puuids: set[str]) -> list[Json]:
    """Your deaths and kills with both players' world positions."""
    me = next((p for p in match["players"] if p["puuid"] in puuids), None)
    if me is None:
        return []
    puuid = me["puuid"]
    agents = {p["puuid"]: p["agent"]["name"] for p in match["players"]}
    attackers = attackers_by_round(match)
    events = []
    for kill in match.get("kills") or []:
        killer, victim = kill["killer"]["puuid"], kill["victim"]["puuid"]
        if killer == victim or puuid not in (killer, victim):
            continue
        if victim == puuid:
            kind, other, mine, theirs = "death", killer, kill["location"], location_of(kill, killer)
        else:
            kind, other, mine, theirs = "kill", victim, location_of(kill, puuid), kill["location"]
        attacker = attackers.get(kill["round"])
        side = None if attacker is None else ("attack" if attacker == me["team_id"] else "defense")
        events.append(
            {
                "match_id": match["metadata"]["match_id"],
                "map": match["metadata"]["map"]["name"],
                "started_at": match["metadata"].get("started_at"),
                "round": kill["round"],
                "time_ms": kill.get("time_in_round_in_ms"),
                "side": side,
                "kind": kind,
                "agent": me["agent"]["name"],
                "other_agent": agents.get(other),
                "weapon": (kill.get("weapon") or {}).get("name"),
                "me": mine,
                "other": theirs,
            }
        )
    return events


def all_events(map_name: str) -> list[Json]:
    maps = load_maps()
    puuids = {a["puuid"] for a in load_accounts()}
    if not puuids or map_name not in maps:
        return []
    m = maps[map_name]
    out = []
    for match in load_matches(map_name):
        for ev in extract_events(match, puuids):
            for key in ("me", "other"):
                if ev[key] is not None:
                    ev[key] = to_minimap(m, ev[key]["x"], ev[key]["y"])
            out.append(ev)
    return out


def fetch_match(match_id: str) -> Json:
    """The HenrikDev match for a replay, cached with the synced matches (so it joins the heatmap too)."""
    path = match_file(DATA, match_id)
    if path.exists():
        return read_json(path, {})
    accounts = load_accounts()
    regions = list(dict.fromkeys([a["region"] for a in accounts if a.get("region")] + ["na", "eu", "ap", "kr", "latam", "br"]))
    for region in regions:
        try:
            match = henrik(f"/valorant/v4/match/{api_segment(region)}/{api_segment(match_id)}")["data"]
        except ApiError:
            continue
        folder = "deathmatch" if practice.queue_id(match) == "deathmatch" else "matches"
        with MATCH_WRITE_LOCK:
            write_json(local_path(DATA / folder, f"{match_id}.json"), match)
        return match
    raise ApiError(404, f"HenrikDev has no match {match_id}")


REPLAY_POLL_SECONDS = 15
POST_GAME_SETTLE_SECONDS = 30
PARSER_RETRY_SECONDS = 24 * 60 * 60
UNSUPPORTED_REPLAY = re.compile(r"Unsupported VALORANT replay version:.*?replay branch ['\"]([^'\"]+)['\"]", re.S)
WINDOWS_BACKGROUND = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0)


VALORANT_PROCESSES = {b"valorant.exe", b"valorant-win64-shipping.exe"}
GAME_PROCESSES = VALORANT_PROCESSES | {b"csgo.exe", b"cs2.exe"}


_TH32CS_SNAPPROCESS = 0x00000002


@cache
def _win32_toolhelp() -> tuple[Any, type[ctypes.Structure], int, int | None]:
    """Initialize Win32 Toolhelp ctypes definitions once to avoid per-call type leaks."""
    from ctypes import wintypes

    class ProcessEntry32W(ctypes.Structure):
        _fields_ = [
            ("dwSize", wintypes.DWORD),
            ("cntUsage", wintypes.DWORD),
            ("th32ProcessID", wintypes.DWORD),
            ("th32DefaultHeapID", ctypes.c_size_t),
            ("th32ModuleID", wintypes.DWORD),
            ("cntThreads", wintypes.DWORD),
            ("th32ParentProcessID", wintypes.DWORD),
            ("pcPriClassBase", wintypes.LONG),
            ("dwFlags", wintypes.DWORD),
            ("szExeFile", wintypes.WCHAR * 260),
        ]

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    entry_ptr = ctypes.POINTER(ProcessEntry32W)
    kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel32.Process32FirstW.argtypes = [wintypes.HANDLE, entry_ptr]
    kernel32.Process32FirstW.restype = wintypes.BOOL
    kernel32.Process32NextW.argtypes = [wintypes.HANDLE, entry_ptr]
    kernel32.Process32NextW.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    return kernel32, ProcessEntry32W, ctypes.sizeof(ProcessEntry32W), ctypes.c_void_p(-1).value


def _windows_process_names() -> set[bytes]:
    """Enumerate running process image names via Win32 Toolhelp without spawning tasklist.exe."""
    kernel32, entry_cls, entry_size, invalid_handle = _win32_toolhelp()
    snap = kernel32.CreateToolhelp32Snapshot(_TH32CS_SNAPPROCESS, 0)
    if snap in (None, 0, invalid_handle):
        raise ctypes.WinError(ctypes.get_last_error())
    names: set[bytes] = set()
    try:
        entry = entry_cls()
        entry.dwSize = entry_size
        if kernel32.Process32FirstW(snap, ctypes.byref(entry)):
            while True:
                names.add(entry.szExeFile.lower().encode("utf-8", "ignore"))
                if not kernel32.Process32NextW(snap, ctypes.byref(entry)):
                    break
    finally:
        kernel32.CloseHandle(snap)
    return names


def running_games() -> set[bytes] | None:
    if not WINDOWS:
        return set()
    try:
        names = _windows_process_names()
    except OSError as err:
        print(f"Replay watcher could not check running games: {err}", flush=True)
        return None
    return names & GAME_PROCESSES


def games_running() -> bool:
    running = running_games()
    return running is None or bool(running)


def rebuild_replay_parser() -> None:
    if PARSER_SETUP is None:
        raise RuntimeError("TAPE_PARSER_SETUP is not set")
    result = subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
         "-File", PARSER_SETUP],
        cwd=ROOT, capture_output=True, text=True, errors="replace", timeout=900, creationflags=WINDOWS_BACKGROUND,
    )
    if result.returncode:
        raise RuntimeError((result.stderr or result.stdout).strip()[-500:])


def unsupported_branch(error: str) -> str | None:
    match = UNSUPPORTED_REPLAY.search(error)
    return match[1] if match else None


class ReplayJobs:
    """One background worker that imports replays in order; parsing takes about a minute each."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.queue: list[tuple[Path, bool]] = []  # replay, sync accounts before import
        self.active: Path | None = None
        self.status = "idle"
        self.errors: dict[str, str] = {}
        self.worker: threading.Thread | None = None
        self.unsupported: dict[str, tuple[str, float]] = {}
        self.parser_attempts: dict[str, float] = {}
        self.aim_pending = threading.Event()
        self.waiting_for_match: dict[str, tuple[float, int]] = {}

    def restore_recovery(self) -> None:
        saved = read_json(DATA / "replay-recovery.json", {})
        self.unsupported = {mid: failure for mid, failure in saved.get("unsupported", {}).items()
                            if not local_path(DATA / "replays", f"{mid}.json.gz").is_file()}
        self.parser_attempts = saved.get("parser_attempts", {})
        self.errors.update({k: message[:300] for k, (message, _) in self.unsupported.items()})

    def save_recovery(self) -> None:
        write_json(DATA / "replay-recovery.json",
                   {"unsupported": self.unsupported, "parser_attempts": self.parser_attempts})

    def parser_retry_due(self, branch: str) -> bool:
        last = self.parser_attempts.get(branch)
        return last is None or time.time() - last >= PARSER_RETRY_SECONDS

    def note_unsupported(self, vrf: Path, err: RuntimeError) -> None:
        self.unsupported[vrf.stem] = (str(err), time.time())
        self.save_recovery()

    def submit(self, files: list[Path], *, sync: bool = False) -> None:
        with self.lock:
            queued = {p for p, _ in self.queue} | {self.active}
            for path in files:
                if path not in queued:
                    self.queue.append((path, sync))
                    self.errors.pop(path.stem, None)
                    queued.add(path)
            if self.queue and (self.worker is None or not self.worker.is_alive()):
                self.worker = threading.Thread(target=self.run, daemon=True)
                self.worker.start()

    def run(self) -> None:
        try:
            while True:
                with self.lock:
                    if not self.queue:
                        self.status = "idle"
                        return
                if games_running():
                    self.status = "waiting for VALORANT or Counter-Strike to close"
                    time.sleep(REPLAY_POLL_SECONDS)
                    continue
                with self.lock:
                    vrf, sync = self.queue.pop(0)
                    self.active = vrf
                try:
                    if sync:
                        self.status = "syncing recent competitive matches"
                        for a in load_accounts():
                            try:
                                sync_account_matches(a["name"], a["tag"], a["region"], "competitive", 1)
                            except (ApiError, OSError) as err:
                                # A cached match or the importer's match-by-id fallback may still work.
                                print(f"Replay match sync failed: {err}", flush=True)
                    if games_running():
                        self.defer_import(vrf)
                        continue
                    self.import_one(vrf)
                except ApiError as err:
                    if err.status == 404:
                        _, delay = self.waiting_for_match.get(vrf.stem, (0, 30))
                        due = time.monotonic() + delay if delay <= 240 else math.inf
                        self.waiting_for_match[vrf.stem] = (due, delay * 2)
                    self.errors[vrf.stem] = str(err)[:300]
                except Exception as err:
                    self.waiting_for_match.pop(vrf.stem, None)
                    self.errors[vrf.stem] = str(err)[:300]
                finally:
                    with self.lock:
                        self.active = None
        finally:
            with self.lock:
                self.active = None
                self.status = "idle"
                self.worker = None

    def defer_import(self, vrf: Path) -> None:
        with self.lock:
            self.queue.insert(0, (vrf, False))

    def import_one(self, vrf: Path) -> None:
        def log(msg: str) -> None:
            left = len(self.queue)
            self.status = f"{msg}; {left} more queued" if left else msg

        def ingest() -> None:
            if not (VRF_CLI / "CliReader.dll").is_file():
                raise RuntimeError(f"Replay parser not built (expects {VRF_CLI / 'CliReader.dll'}).")
            replay_ingest.ingest(vrf, DATA, [DOTNET, str(VRF_CLI / "CliReader.dll")], fetch_match, log)

        try:
            ingest()
        except RuntimeError as err:
            branch = unsupported_branch(str(err))
            if branch is None or not WINDOWS:
                raise
            if not self.parser_retry_due(branch):
                self.note_unsupported(vrf, err)
                raise
            if games_running():
                self.defer_import(vrf)
                return
            self.parser_attempts[branch] = time.time()
            self.note_unsupported(vrf, err)
            log(f"updating replay parser for {branch}")
            print(self.status, flush=True)
            try:
                rebuild_replay_parser()
            except (OSError, RuntimeError, subprocess.SubprocessError) as setup_err:
                print(f"Replay parser setup failed: {setup_err}", flush=True)
                raise err from setup_err
            if games_running():
                self.defer_import(vrf)
                return
            try:
                ingest()
            except RuntimeError as retry_err:
                if unsupported_branch(str(retry_err)) is not None:
                    self.note_unsupported(vrf, retry_err)
                raise
        if self.unsupported.pop(vrf.stem, None) is not None:
            self.save_recovery()
        self.waiting_for_match.pop(vrf.stem, None)
        self.errors.pop(vrf.stem, None)
        if WINDOWS:
            self.aim_pending.set()
        else:
            AIM.kick()
        print(f"Imported replay {vrf.stem}", flush=True)


JOBS = ReplayJobs()
TAPE = TapeDevice(DATA)
UPLOADS = TapeUploads(DATA, TAPE)
AIM = aim.Refresher(DATA, ROOT / "geometry" / "crosshair.py")


def aim_data(matches: list[Json], mine: set[str]) -> Json:
    """Crosshair at first sight per replayed game, and the maps that have caught spots (aim.py)."""
    docs = aim.load(DATA)
    games = {mid: g for mid, doc in docs.items() if (g := aim.game(doc, mine))}
    by_id = {m["metadata"]["match_id"]: m for m in matches}
    order = sorted(docs.values(), key=lambda d: (by_id.get(d["match_id"]) or {}).get("metadata", {}).get("started_at") or "", reverse=True)
    spots = caught_spots(docs, by_id, mine)
    maps = list(dict.fromkeys(d["map"] for d in order if spots.get(d["map"])))
    p, lower, higher = stats.games_test((g["you"], g["lobby"]) for g in games.values())
    n = lower + higher
    return {"games": games, "maps": maps, "near_m": aim.NEAR_M, "status": AIM.status,
            "evidence": stats.label(p if games else None, n, test=f"With your crosshair closer in {lower} games and farther off in {higher}")}


def spray_line(docs: list[Json], by_id: dict[str, Json], mine: set[str]) -> Json | None:
    """The home page's spray line and whether there's a spray to watch (aim.spray_report has the rest)."""
    r = aim.spray_report(docs, by_id, mine)
    return r and {"line": r["line"], "watch": bool(r["worst"])}


def spray_data() -> Json:
    stamp = (str(DATA), _dir_stamp(DATA / "matches", "*.json"), _dir_stamp(DATA / "replays", "*.json.gz"),
             _file_stamp(DATA / "accounts.json"))
    with _CACHE_LOCK:
        cached = _DERIVED_CACHE.get("spray")
        if cached and cached[0] == stamp:
            return cached[1]

    def build() -> Json:
        mine = {a["puuid"] for a in load_accounts()}
        by_id = {m["metadata"]["match_id"]: m for m in load_matches()}
        result = aim.spray_report(_load_replays_cached(), by_id, mine) or {"replays": 0, "groups": [], "line": None, "worst": None}
        return result

    result = _snapshot("spray", stamp, build)
    with _CACHE_LOCK:
        _DERIVED_CACHE["spray"] = (stamp, result)
    return result


def caught_spots(docs: dict[str, Json], by_id: dict[str, Json], mine: set[str]) -> dict[str, list[Json]]:
    callouts = meta.world_callouts(read_json(DATA / "maps.json", []))
    return aim.by_map(docs, by_id, mine, callouts)


def caught(map_name: str) -> Json:
    """Where you got caught on one map: 3D shots for the watch3d page."""
    mine = {a["puuid"] for a in load_accounts()}
    docs = {k: d for k, d in aim.load(DATA).items() if d["map"] == map_name}
    by_id = {m["metadata"]["match_id"]: m for m in load_matches(map_name)}
    spots = caught_spots(docs, by_id, mine).get(map_name, [])
    for s in spots:
        s["sentence"] = aim.sentence(s)
    return {"map": map_name, "spots": spots, "cost_s": aim.COST_S, "near_m": aim.NEAR_M}


SLEEP_LEVELS = ("rested", "okay", "tired")
SESSION_MODES = ("practice", "compete")


def readiness_data() -> Json:
    today = date.today().isoformat()
    raw = read_json(DATA / "readiness.json", {})
    entries = raw.get("entries") if isinstance(raw.get("entries"), list) else []
    current = next((e for e in reversed(entries) if isinstance(e, dict) and e.get("date") == today), None)
    if current is None:
        current = {"date": today, "sleep": None, "mode": "practice", "cue": None}
    return {"today": current, "history": entries[-14:]}


def save_readiness(body: Json) -> Json:
    today = date.today().isoformat()
    sleep = body.get("sleep")
    if sleep is not None and sleep not in SLEEP_LEVELS:
        raise ApiError(400, f"sleep must be one of {SLEEP_LEVELS}")
    mode = body.get("mode")
    if mode is not None and mode not in SESSION_MODES:
        raise ApiError(400, f"mode must be one of {SESSION_MODES}")
    cue = body.get("cue")
    if cue is not None:
        cue = str(cue).strip()[:80] or None
    path = DATA / "readiness.json"
    raw = read_json(path, {})
    entries = [e for e in (raw.get("entries") or []) if isinstance(e, dict)]
    existing = next((e for e in entries if e.get("date") == today), None)
    if existing is None:
        existing = {"date": today, "sleep": None, "mode": "practice", "cue": None}
        entries.append(existing)
    if "sleep" in body:
        existing["sleep"] = sleep
    if "mode" in body and mode is not None:
        existing["mode"] = mode
    if "cue" in body:
        existing["cue"] = cue
    existing["updated_at"] = round(time.time())
    entries = entries[-90:]
    write_json(path, {"entries": entries})
    return {"today": existing, "history": entries[-14:]}


def _games_today_count() -> int:
    today = date.today().isoformat()
    try:
        matches = load_matches()
    except OSError:
        return 0
    return sum(
        1 for m in matches
        if coaching.is_competitive(m)
        and len(m.get("rounds") or []) > 12
        and (m.get("metadata", {}).get("started_at") or "")[:10] == today
    )


def _reel_games() -> list[coaching.Game]:
    mine = {a["puuid"] for a in load_accounts()}
    matches = load_matches()
    by_id = {m["metadata"]["match_id"]: m for m in matches if len(m.get("rounds") or []) > 12}
    docs = _load_replays_cached()
    out: list[coaching.Game] = []
    for doc in docs:
        match = by_id.get(doc.get("match_id", ""))
        if not match:
            continue
        me = next((p for p in doc.get("players", {}) if p in mine), None)
        if me:
            out.append(coaching.Game(doc, match, me))
    return out


def reel_data(kind: str = "all") -> Json:
    k = kind if kind in reels.REEL_TITLES else "all"
    stamp = (
        str(DATA),
        _dir_stamp(DATA / "matches", "*.json"),
        _dir_stamp(DATA / "replays", "*.json.gz"),
        _file_stamp(DATA / "accounts.json"),
    )
    cache_key = f"reel:{k}"
    with _CACHE_LOCK:
        cached = _DERIVED_CACHE.get(cache_key)
        if cached and cached[0] == stamp:
            return cached[1]

    result = _snapshot(cache_key, stamp, lambda: reels.build_reel(_reel_games(), k))
    with _CACHE_LOCK:
        _put(_DERIVED_CACHE, cache_key, (stamp, result), 24)
    return result


def trends_data() -> Json:
    stamp = (
        str(DATA),
        _dir_stamp(DATA / "matches", "*.json"),
        _dir_stamp(DATA / "replays", "*.json.gz"),
        _file_stamp(DATA / "accounts.json"),
    )
    with _CACHE_LOCK:
        cached = _DERIVED_CACHE.get("trends")
        if cached and cached[0] == stamp:
            return cached[1]

    def build() -> Json:
        mine = {a["puuid"] for a in load_accounts()}
        return trends.build_trends(load_matches(), _reel_games(), mine)

    result = _snapshot("trends", stamp, build)
    with _CACHE_LOCK:
        _DERIVED_CACHE["trends"] = (stamp, result)
    return result


def playbook_data(map_name: str, agent: str = "") -> Json:
    m = (map_name or "").strip()
    ag = (agent or "").strip()
    mine = {a["puuid"] for a in load_accounts()}
    matches = load_matches()
    callouts = meta.world_callouts(read_json(DATA / "maps.json", []))
    saved_pb = read_json(DATA / "playbooks.json", {})
    saved_fl = read_json(DATA / "flash_lab_saved.json", [])
    return playbook.build_playbook(m, ag, matches, mine, callouts, saved_pb, saved_fl)


def save_playbook(body: Json) -> Json:
    map_name = str(body.get("map") or "").strip()
    agent = str(body.get("agent") or "KAY/O").strip()
    if not map_name:
        raise ApiError(400, "map is required")
    path = DATA / "playbooks.json"
    doc = read_json(path, {})
    if not isinstance(doc, dict):
        doc = {}
    by_map = doc.setdefault(map_name, {})
    if not isinstance(by_map, dict):
        by_map = doc[map_name] = {}
    if body.get("reset"):
        by_map.pop(agent, None)
    else:
        attack = str(body.get("attack") or "").strip()[:260]
        defense = str(body.get("defense") or "").strip()[:260]
        by_map[agent] = {"attack": attack, "defense": defense}
    write_json(path, doc)
    return playbook_data(map_name, agent)


def queue_report(map_name: str) -> Json:
    snapshot = read_json(DATA / "coaching.json", {})
    maps = snapshot.get("maps", {})
    names = sorted(maps)
    selected = map_name if map_name in maps else snapshot.get("last_map") or next(iter(names), "")
    today_iso = date.today().isoformat()
    session_today = {"date": today_iso, "games_today": _games_today_count(), "cap": coaching.FOCUS_GAME_CAP}
    return {"maps": names, "map": selected, "replay_maps": snapshot.get("replay_maps", []),
            "map_splashes": snapshot.get("map_splashes", {}),
            "general": snapshot.get("general"), "last_game": snapshot.get("last_game"),
            "session_today": session_today, "readiness": readiness_data()["today"],
            "reels": reel_data("all").get("counts", {}),
            "playbook": playbook_data(selected) if selected else None,
            **maps.get(selected, {"cards": [], "retired": 0, "retention_checks": []})}


def cue_data(map_name: str = "") -> Json:
    report = queue_report(map_name)
    rd = report["readiness"]
    cards = report.get("cards") or []
    gen = report.get("general") or {}
    # Pick the weakest scored card on the selected map, else general gunfight cue.
    picked_card = None
    if cards:
        scored = []
        for c in cards:
            did = sum(g.get("did", 0) for g in c.get("games") or [])
            n = sum(g.get("n", 0) for g in c.get("games") or [])
            if n:
                scored.append((did / n, -n, c))
        scored.sort(key=lambda x: (x[0], x[1]))
        picked_card = scored[0][2] if scored else cards[0]
    default_cue = (picked_card.get("cue") or picked_card.get("instruction") if picked_card else None) or gen.get("cue") or gen.get("headline") or "Past 20 m: 5 bullets or fewer"
    active_cue = rd.get("cue") or default_cue
    return {
        "cue": active_cue,
        "default_cue": default_cue,
        "map": report.get("map") or "",
        "maps": report.get("maps") or [],
        "card_title": picked_card.get("title") if picked_card else gen.get("title", "Gunfights"),
        "mode": rd.get("mode") or "practice",
        "sleep": rd.get("sleep"),
        "session_today": report["session_today"],
        "playbook": report.get("playbook"),
    }


def practice_data() -> Json:
    runs, source_status = RANGE.read()
    mine = {a["puuid"] for a in load_accounts()}
    deathmatches = [read_json(p, {}) for p in (DATA / "deathmatch").glob("*.json")]
    return {**practice.weekly(runs, deathmatches, load_matches(), mine, aim.load(DATA), date.today()),
            "range_status": source_status}


def refresh_coaching() -> None:
    """Keep full replay and reference documents out of the long-lived HTTP process."""
    snapshot_path = DATA / "coaching.json"
    map_data = read_json(DATA / "maps.json", [])
    callouts = meta.world_callouts(map_data)
    references = coaching_reference.Corpus().read(DATA / "meta" / "matches", callouts)
    saved = read_json(snapshot_path, {})
    mine = {a["puuid"] for a in load_accounts()}
    matches = load_matches()
    source = _dir_stamp(DATA / "replays", "*.json.gz")
    docs = replay_ingest.load_replays(DATA)
    result = coaching.build(matches, docs, aim.load(DATA), mine, callouts, references,
                            saved.get("anchors", {}), saved.get("retired", {}),
                            saved.get("entry_measure_version"),
                            fights_evidence=fights.load(DATA), rank=meta.your_rank(matches),
                            retired_at=saved.get("retired_at", {}))
    result["map_splashes"] = {m["displayName"]: m["splash"] for m in map_data
                              if m.get("splash") and m.get("displayName") in result["maps"]}
    write_json(snapshot_path, result)
    # The dashboard uses the same documents. Don't parse them again on the
    # first visit after import or publish stale rows under a newer stamp.
    report_data(preloaded=(source, docs))


def coaching_inputs() -> tuple[int, ...]:
    paths = ("matches", "replays", "crosshair", "accounts.json", "maps.json", "meta/fights.json", "meta/matches")
    return tuple(_file_stamp(DATA / name)[1] for name in paths)


def queue_coaching_worker() -> None:
    """Refresh after imports, never just because the server was restarted."""
    snapshot = DATA / "coaching.json"
    previous = None
    time.sleep(REPLAY_POLL_SECONDS)
    while True:
        try:
            inputs = coaching_inputs()
            if previous is None and snapshot.is_file() and _file_stamp(snapshot)[1] >= max(inputs):
                previous = inputs
            if previous != inputs and not games_running():
                subprocess.run([sys.executable, str(ROOT / "server.py"), "--refresh-coaching"],
                               cwd=ROOT, env={**os.environ, "TAPE_CLIENT_DATA": str(DATA.resolve())},
                               capture_output=True, text=True, check=True, timeout=900, creationflags=WINDOWS_BACKGROUND)
                previous = inputs
        except (OSError, subprocess.SubprocessError) as err:
            print(f"Queue coaching refresh: {err}", flush=True)
        except StopIteration:
            raise
        except Exception as err:
            print(f"Queue coaching refresh unexpected error: {err}", file=sys.stderr, flush=True)
            traceback.print_exc(file=sys.stderr)
        time.sleep(60)


def replay_files() -> list[Path]:
    return sorted((Path(p) for p in glob.glob(DEMOS_GLOB)), key=lambda p: p.stat().st_mtime, reverse=True)


class ReplayWatcher:
    """Wait for stable replay files and sync Deathmatch even when no replay was saved."""

    def __init__(self, jobs: ReplayJobs) -> None:
        self.jobs = jobs
        self.previous: dict[Path, tuple[int, int]] = {}
        self.submitted: dict[Path, tuple[int, int]] = {}
        self.valorant_was_running = False
        self.post_game_due: float | None = None
        self.post_game_worker: threading.Thread | None = None

    def poll_post_game(self, games: set[bytes], now: float) -> None:
        valorant = bool(games & VALORANT_PROCESSES)
        if valorant:
            self.post_game_due = None
        elif self.valorant_was_running:
            # Give Henrik's match history time to reflect the last game.
            self.post_game_due = now + POST_GAME_SETTLE_SECONDS
        self.valorant_was_running = valorant
        if not games and self.post_game_due is not None and now >= self.post_game_due:
            if self.post_game_worker is None or not self.post_game_worker.is_alive():
                self.post_game_due = None
                self.post_game_worker = threading.Thread(target=sync_after_game, daemon=True)
                self.post_game_worker.start()

    def poll(self) -> None:
        current = {}
        for name in sorted(glob.glob(DEMOS_GLOB)):
            path = Path(name)
            try:
                if local_path(DATA / "replays", f"{path.stem}.json.gz").is_file():
                    continue
            except (ApiError, ValueError):
                continue
            try:
                stat = path.stat()
            except OSError:  # A demo can disappear or be locked while a download is in progress.
                continue
            stamp = current[path] = (stat.st_size, stat.st_mtime_ns)
            if not stat.st_size or self.previous.get(path) != stamp:
                continue
            failed = self.jobs.unsupported.get(path.stem)
            if failed is not None:
                if time.time() - failed[1] >= PARSER_RETRY_SECONDS:
                    self.jobs.submit([path])
            elif waiting := self.jobs.waiting_for_match.get(path.stem):
                retry = TAPE.path.is_file() and time.monotonic() >= waiting[0]
                if retry or match_file(DATA, path.stem).is_file():
                    self.jobs.submit([path])
            elif self.submitted.get(path) != stamp:
                self.jobs.submit([path], sync=True)
                self.submitted[path] = stamp
        self.previous = current
        self.submitted = {p: stamp for p, stamp in self.submitted.items() if p in current}
        games = running_games()
        if games is not None:
            self.poll_post_game(games, time.monotonic())
            if self.jobs.aim_pending.is_set() and not games:
                self.jobs.aim_pending.clear()
                AIM.kick()

    def run(self) -> None:
        self.jobs.aim_pending.set()  # Backfill scores for older imports or newer map geometry.
        print("Replay watcher started", flush=True)
        while True:
            try:
                self.poll()
            except OSError as err:
                print(f"Replay watcher: {err}", flush=True)
            except StopIteration:
                raise
            except Exception as err:
                print(f"Replay watcher unexpected error: {err}", file=sys.stderr, flush=True)
                traceback.print_exc(file=sys.stderr)
            time.sleep(REPLAY_POLL_SECONDS)


def replays_status() -> Json:
    imported = {p.name.split(".")[0] for p in (DATA / "replays").glob("*.json.gz")}
    files = [
        {
            "match_id": p.stem,
            "size_mb": round(p.stat().st_size / 1e6),
            "modified": time.strftime("%Y-%m-%d %H:%M", time.localtime(p.stat().st_mtime)),
            "imported": p.stem in imported,
            "error": JOBS.errors.get(p.stem),
            "map": md.get("map", {}).get("name"),
            "started_at": md.get("started_at"),
        }
        for p in replay_files()
        for md in [read_json(local_path(DATA / "matches", f"{p.stem}.json"), {}).get("metadata", {})]
    ]
    return {
        "files": files,
        "tape": UPLOADS.status(),
        "status": JOBS.status,
        "parser_ready": (VRF_CLI / "CliReader.dll").exists(),
        "imported": len(imported),
        "missing": missing_replays(time.time()),
    }


def import_replays(match_ids: list[str] | None) -> Json:
    if not (VRF_CLI / "CliReader.dll").exists():
        raise ApiError(400, f"Replay parser not built (expects {VRF_CLI / 'CliReader.dll'}).")
    imported = {p.name.split(".")[0] for p in (DATA / "replays").glob("*.json.gz")}
    todo = [p for p in replay_files() if (p.stem in match_ids if match_ids else p.stem not in imported)]
    JOBS.submit(todo)
    return {"queued": [p.stem for p in todo]}


def coach_report(map_name: str | None, vs: str | None = None) -> Json:
    """Coach findings, with evidence positions converted onto each map's minimap.

    `vs` is the rank to benchmark against; by default the next rank above your lobbies."""
    maps = load_maps()
    mine = {a["puuid"] for a in load_accounts()}
    matches = load_matches(map_name or None)
    replays = _load_replays_cached(map_name or None)
    extra = replay_findings(replays, mine, {m["metadata"]["match_id"]: m for m in matches})
    b = baseline()
    my_rank = meta.your_rank(load_matches())
    target = vs if vs in meta.RANKS or vs == "*" else meta.next_rank(b, "*", my_rank) or "*"
    bench = meta.compare(matches, mine, b, map_name or None, target)
    if bench:
        bench["your_rank"] = my_rank
    # Per coach rule, the benchmark row you look worst on (aim_height has two).
    worst: dict[str, Json] = {}
    for row in (bench or {}).get("rows", []):
        f = row["finding"]
        if f and (f not in worst or row["better_than"] < worst[f]["better_than"]):
            worst[f] = {**row, "group": bench["group"]}
    report = coach(matches, mine, extra, worst)
    report["replays"] = len(replays)
    report["benchmark"] = bench
    for item in [e for f in report["findings"] for e in f["evidence"]] + report["review_queue"]:
        m = maps.get(item["map"])
        for key in ("at", "other"):
            p = item.get(key)
            if p is not None and "x" in p:
                item[key] = to_minimap(m, p["x"], p["y"]) if m else None
    return report


_baseline: tuple[tuple[str, int, int], Json] = (("", 0, 0), {})


def baseline() -> Json:
    """data/meta/baseline.json, reread only when meta.py rewrites it."""
    global _baseline
    stamp = _file_stamp(DATA / "meta" / "baseline.json")
    if stamp != _baseline[0]:
        _baseline = (stamp, meta.load_baseline(DATA / "meta"))
    return _baseline[1]


_swing: tuple[tuple[str, int, int], Json, swing.WinModel | None] = (("", 0, 0), {}, None)


def swing_model() -> tuple[Json, swing.WinModel | None]:
    """data/meta/swing.json (written by swing.py) and its win model, reread only when it changes."""
    global _swing
    stamp = _file_stamp(DATA / "meta" / "swing.json")
    if stamp != _swing[0]:
        evidence = swing.load(DATA)
        _swing = (stamp, evidence, swing.WinModel(evidence["counts"]) if evidence.get("counts") else None)
    return _swing[1], _swing[2]


_fights: tuple[tuple[str, int, int], Json] = (("", 0, 0), {})


def fights_evidence() -> Json:
    """data/meta/fights.json (written by fights.py), reread only when it changes."""
    global _fights
    stamp = _file_stamp(DATA / "meta" / "fights.json")
    if stamp != _fights[0]:
        _fights = (stamp, fights.load(DATA))
    return _fights[1]


def meta_points(map_name: str) -> Json:
    """Where ranked KAY/O players got kills and died on this map, with their lobby rank, in the /api/events shape."""
    maps = load_maps()
    b = baseline()
    m = maps.get(map_name)
    if not m:
        return {"events": [], "matches": 0}
    events = []
    for kind, side, x, y, ox, oy, t, *rank in (b.get("kayo_points") or {}).get(map_name, []):
        # Baselines built before per-rank grouping have no rank element.
        events.append(
            {
                "kind": kind,
                "side": side,
                "agent": "KAY/O",
                "rank": rank[0] if rank else None,
                "time_ms": t * 1000,
                "me": to_minimap(m, x, y),
                "other": to_minimap(m, ox, oy),
            }
        )
    return {"events": events, "matches": b.get("matches", 0), "built_at": b.get("built_at")}


def meta_ladder(map_name: str | None) -> Json:
    return meta.ladder(baseline(), map_name or None, meta.your_rank(load_matches()))


def meta_fights(map_name: str, rank: str | None) -> Json:
    """The most common attacker-spot vs defender-spot duels on a map, with minimap endpoints."""
    m = load_maps().get(map_name)
    fights = (baseline().get("fights") or {}).get(f"{map_name}|{rank or '*'}")
    if not m or not fights:
        return {"kills": 0, "lanes": []}
    lanes = [
        {
            **{k: lane[k] for k in ("attacker", "defender", "n", "attacker_wins", "seconds")},
            "share": round(lane["n"] / fights["kills"], 4),
            "att": to_minimap(m, *lane["att"]),
            "def": to_minimap(m, *lane["def"]),
        }
        for lane in fights["lanes"]
    ]
    return {"kills": fights["kills"], "lanes": lanes}


def site_hits(map_name: str, rank: str | None, site: str | None) -> Json:
    """Ranked rounds played on one site: where both teams stand over time, and what that means for utility.

    Utility targets are where defenders stand around the round's first fight (what
    your knife, flash and molly must reach); stand spots are where attackers stage
    just before it (where you throw from)."""
    m = load_maps().get(map_name)
    if not m:
        return {"sites": [], "rank": "*"}
    flow = read_json(local_path(DATA / "meta" / "flow", f"{map_name}.json"), {})
    groups = flow.get("groups") or {}
    used_rank = rank if rank and any(k.startswith(f"{rank}|") for k in groups) else "*"
    sites = sorted(k.split("|")[1] for k in groups if k.startswith(f"{used_rank}|"))
    if not sites:
        return {"sites": [], "rank": used_rank}
    site = site if site in sites else sites[0]
    g = groups[f"{used_rank}|{site}"]
    cell, bin_s = flow["cell"], flow["bin"]
    frames: dict[str, list[list[list[float]]]] = {"attack": [], "defense": []}
    by_callout: dict[str, list[Counter[str]]] = {"attack": [], "defense": []}
    for side in frames:
        for b in range(meta.FLOW_BINS):
            pts, names = [], Counter()
            for x, y, n in g["cells"].get(f"{side}|{b}", []):
                p = to_minimap(m, x * cell, y * cell)
                pts.append([p["u"], p["v"], n])
                names[nearest_callout(m, p)] += n
            frames[side].append(pts)
            by_callout[side].append(names)
    # The site take starts at the entry (first kill on the site's own callouts), not the round's
    # first kill, which is often an unrelated pick elsewhere on the map.
    entry = g.get("entry") or g["first_fight"] or 20
    fight_bin = min(int(entry // bin_s), meta.FLOW_BINS - 1)
    where = {c["name"]: {"u": c["u"], "v": c["v"]} for c in m["callouts"]}
    on_site = lambda c: c.startswith(f"{site} ")  # noqa: E731
    approach = lambda c: on_site(c) or c.startswith("Mid ")  # noqa: E731

    def top(side: str, bins: list[int], keep: Callable[[str], bool], k: int = 4) -> list[Json]:
        total: Counter[str] = Counter()
        for b in bins:
            if 0 <= b < meta.FLOW_BINS:
                total.update({c: n for c, n in by_callout[side][b].items() if keep(c)})
        n = sum(total.values()) or 1
        return [{"callout": c, "share": round(v / n, 3), **where[c]} for c, v in total.most_common(k)]

    return {
        "map": map_name,
        "site": site,
        "sites": sites,
        "rank": used_rank,
        "rounds": g["rounds"],
        "first_fight": g["first_fight"],
        "entry": g.get("entry"),
        "plant": g["plant"],
        "bin": bin_s,
        "frames": frames,
        "targets": top("defense", [fight_bin - 1, fight_bin], on_site),
        "stand": top("attack", [fight_bin - 2, fight_bin - 1], approach),
        "retake_from": top("defense", [int((g["plant"] or 60) // bin_s) + 1, int((g["plant"] or 60) // bin_s) + 2], lambda c: True),
    }


def rate(wins: int, n: int, against: float) -> Json:
    """Win rate with a 95% interval, and a verdict only when the interval excludes `against`."""
    p = wins / n
    half = 1.96 * math.sqrt(max(p * (1 - p), 1e-9) / n)
    verdict = "better" if p - half > against else "worse" if p + half < against else "same"
    return {"rate": round(p, 3), "ci": round(half, 3), "n": n, "verdict": verdict}


def meta_angles(map_name: str, rank: str | None) -> Json:
    """Which routes into each site win rounds, and which defensive spots win their duels."""
    m = load_maps().get(map_name)
    angles = baseline().get("angles") or {}
    used = rank if rank and f"{map_name}|{rank}" in angles else "*"
    a = angles.get(f"{map_name}|{used}")
    if not m or not a:
        return {"rank": used, "sites": {}}
    where = {c["name"]: {"u": c["u"], "v": c["v"]} for c in m["callouts"]}
    sites = {}
    for site, s in sorted(a["sites"].items()):
        avg_win, avg_plant = s["wins"] / s["n"], s["plants"] / s["n"]
        routes = [
            {"from": r["from"], **where.get(r["from"], {}), "win": rate(r["wins"], r["n"], avg_win), "plant": rate(r["plants"], r["n"], avg_plant)}
            for r in s["routes"]
            if r["n"] >= 15
        ]
        holds = [
            {"callout": h["callout"], **where.get(h["callout"], {}), "duel": rate(h["def_wins"], h["n"], 0.5)}
            for h in a["holds"]
            if meta.site_of(h["callout"]) == site and h["n"] >= 30
        ]
        sites[site] = {"rounds": s["n"], "win": round(avg_win, 3), "plant": round(avg_plant, 3), "routes": routes, "holds": holds}
    return {"rank": used, "sites": sites}


KNIFE_RADIUS = 1500  # ZERO/point suppression radius, 15 m (patch 13.10)
MOLLY_RADIUS = 450  # FRAG/ment outer radius: sources say 4-5 m


def meta_coverage(map_name: str) -> Json:
    """Ranked rounds' target positions on the minimap, for the client-side utility simulator."""
    m = load_maps().get(map_name)
    if not m:
        return {"rounds": []}
    rows = read_json(local_path(DATA / "meta" / "coverage", f"{map_name}.json"), [])

    def uv(pts: list[list[float]]) -> list[list[float]]:
        return [[(p := to_minimap(m, x, y))["u"], p["v"]] for x, y in pts]

    return {
        # valorant-api's multipliers are world-units -> minimap-fraction scales (|xm| == |ym|)
        "knife_r": round(KNIFE_RADIUS * abs(m["xm"]), 5),
        "molly_r": round(MOLLY_RADIUS * abs(m["xm"]), 5),
        "rounds": [
            {"site": r["site"], "rank": r["rank"], "planted": r["planted"], "def_entry": uv(r["def_entry"]), "att_pre": uv(r["att_pre"]), "def_post": uv(r["def_post"])}
            for r in rows
        ],
    }


def report_data(*, preloaded: tuple[tuple, list[Json]] | None = None) -> Json:
    """Everything the question-first home page answers from: your agents, flashes, rank context."""
    replays_stamp = _dir_stamp(DATA / "replays", "*.json.gz")
    if preloaded is not None and preloaded[0] != replays_stamp:
        return {}  # the worker will rerun after the next import
    stamp = (
        str(DATA),
        _dir_stamp(DATA / "matches", "*.json"),
        replays_stamp,
        _dir_stamp(DATA / "crosshair", "*.json"),
        _file_stamp(DATA / "accounts.json"),
        _file_stamp(DATA / "maps.json"),
        _file_stamp(DATA / "meta" / "baseline.json"),
        _file_stamp(DATA / "meta" / "swing.json"),
        _file_stamp(DATA / "meta" / "fights.json"),
        AIM.status,
    )
    with _CACHE_LOCK:
        cached = _DERIVED_CACHE.get("report")
        if cached and cached[0] == stamp:
            return cached[1]

    def build() -> Json:
        mine = {a["puuid"] for a in load_accounts()}
        matches = load_matches()
        by_id = {m["metadata"]["match_id"]: m for m in matches}
        docs = preloaded[1] if preloaded is not None else _load_replays_cached()
        b = baseline()
        rank = meta.your_rank(matches)
        callouts = meta.world_callouts(read_json(DATA / "maps.json", []))
        kayo = report.kayo_by_rank(b)
        agents = report.agent_rows(matches, mine, b, rank, kayo)
        entries = report.site_entries(docs, mine, by_id, callouts)
        evidence, model = swing_model()
        games = swing.your_games(matches, mine, model, swing.site_alone_rounds(entries)) if model else []
        main = max(agents, key=lambda a: agents[a]["games"], default=None)
        replays = {d["match_id"] for d in docs}
        focus = swing.focus(games, evidence, rank, replays)
        other = [f for f in replay_findings(docs, mine, by_id) if f.key in ("rotation_timing", "moving_shots", "long_sprays", "aim_height")]
        result = {
            "your_rank": rank,
            "next_rank": meta.next_rank(b, "*", rank),
            "matches": len([m for m in matches if len(m.get("rounds") or []) > 12]),
            "replays": len(docs),
            "corpus_matches": b.get("matches", 0),
            "main_agent": main,
            "agents": agents,
            "flashes": report.flash_review(docs, mine, by_id, callouts),
            "trades": with_replays(report.trade_report(matches, mine, b, rank, callouts), {d["match_id"] for d in docs}),
            "entries": entries,
            "focus": focus,
            "fights": fights.your_fights(matches, mine, fights_evidence(), rank, replays, focus["z"] if focus and focus["clear"] else None),
            "aim": aim_data(matches, mine),
            "spray": spray_line(docs, by_id, mine),
            "kayo_by_rank": kayo,
            "replay_findings": [{"key": f.key, "title": f.title, "stat": f.stat, "fix": f.fix} for f in other],
        }
        return result

    result = _snapshot("report", stamp, build)
    with _CACHE_LOCK:
        _DERIVED_CACHE["report"] = (stamp, result)
    return result


def replay_moments(match_id: str) -> Json:
    match = read_json(local_path(DATA / "matches", f"{match_id}.json"), {})
    replay = local_path(DATA / "replays", f"{match_id}.json.gz")
    if not replay.is_file() or not match:
        raise ApiError(404, "No imported replay for this game")
    doc = _load_replay_doc(replay)
    mine = {a["puuid"] for a in load_accounts()}
    callouts = meta.world_callouts(read_json(DATA / "maps.json", []))
    return moments.select(match, doc, mine, callouts, REPORTS, swing_model()[1])


def with_replays(trades: Json | None, imported: set[str]) -> Json | None:
    """Mark the rounds to watch whose match has an imported replay, so the page can open the 2D player."""
    for e in (trades or {}).get("games", []) + (trades or {}).get("examples", []):
        e["replay"] = e["match_id"] in imported
    return trades


# ---------- rivals ----------


def rival_dir(name: str, tag: str) -> Path:
    return local_path(DATA / "rivals", f"{name}_{tag}")


def add_rival(riot_id: str, pages: int = 5) -> Json:
    """Fetch a rival's recent competitive games into data/rivals/<name>_<tag>/ (a refresh rewrites them)."""
    name, _, tag = riot_id.strip().partition("#")
    if not name or not tag:
        raise ApiError(400, "Riot ID must look like name#tag")
    account = henrik(f"/valorant/v2/account/{api_segment(name)}/{api_segment(tag)}")["data"]
    folder = rival_dir(account.get("name") or name, account.get("tag") or tag)
    write_json(folder / "account.json", account)
    for page in range(pages):
        batch = henrik(f"/valorant/v4/by-puuid/matches/{api_segment(account['region'])}/pc/{api_segment(account['puuid'])}",
                       mode="competitive", size=10, start=page * 10)["data"]
        for match in batch:
            write_json(local_path(folder, f"{match['metadata']['match_id']}.json"), match)
        if len(batch) < 10:
            break
    return {"name": folder.name, "games": len(list(folder.glob("*.json"))) - 1}


def rivals_data() -> Json:
    mine = {a["puuid"] for a in load_accounts()}
    my_matches = load_matches()
    b = baseline()
    callouts = meta.world_callouts(read_json(DATA / "maps.json", []))
    out = []
    for folder in sorted((DATA / "rivals").glob("*/")):
        account = read_json(folder / "account.json", None)
        if not account:
            continue
        matches = [read_json(p, {}) for p in folder.glob("*.json") if p.name != "account.json"]
        out.append({"name": account.get("name"), "tag": account.get("tag"),
                    **report.rival_report(matches, account["puuid"], mine, b, callouts, my_matches)})
    return {"rivals": out}


def game_plan(map_name: str) -> Json:
    """Per site: the round's pace at your rank and the next, and a starter set of KAY/O lineups.

    Lineup spots come from site_hits over all ranks (most data): knife and flash go from where
    attackers stage to where defenders hold at the site take, the post-plant molly goes where
    retakers come from, and on defense the knife meets attackers where they stage. Timings are
    the medians at your rank, falling back to all ranks."""
    mine = meta.your_rank(load_matches())
    nxt = meta.next_rank(baseline(), "*", mine)
    sites = site_hits(map_name, None, None).get("sites") or []
    plans = []
    for site in sites:
        spots = site_hits(map_name, None, site)
        pace = {}
        for label, rank in (("you", mine), ("next", nxt), ("all", None)):
            h = site_hits(map_name, rank, site) if rank or label == "all" else {}
            if h.get("rank") == (rank or "*"):
                pace[label] = {"rank": rank or "All ranks", "rounds": h["rounds"], "first_fight": h["first_fight"], "entry": h.get("entry"), "plant": h["plant"]}
        t, s, r = spots["targets"], spots["stand"], spots["retake_from"]
        hold = t[0] if t else None
        # Throw from the busiest staging spot that isn't the site itself, at targets other than it.
        stage = next((x for x in s if x["callout"] != (hold or {}).get("callout") and not x["callout"].endswith(" Site")), None)
        holds = [x for x in t if stage and x["callout"] != stage["callout"]]
        retake = next((x for x in r if hold and x["callout"] != hold["callout"]), None)
        lineups = []
        if stage and holds:
            lineups.append({"side": "attack", "ability": "knife", "when": "about 5 s before the site take", "why": "reveal and suppress whoever is holding the site", "from": stage, "to": holds[0]})
            if len(holds) > 1:
                lineups.append({"side": "attack", "ability": "flash", "when": "as your entry swings", "why": "blind the second most common hold", "from": stage, "to": holds[1]})
        if hold and retake:
            lineups.append({"side": "attack", "ability": "molly", "when": "after the plant, when retakers arrive", "why": "deny the path retakers use most", "from": hold, "to": retake})
        if stage and hold and hold["callout"] != stage["callout"]:
            lineups.append({"side": "defense", "ability": "knife", "when": "just before attackers usually arrive", "why": "catch the stack where attackers stage", "from": hold, "to": stage})
        plans.append({"site": site, "pace": pace, "lineups": lineups})
    return {"map": map_name, "your_rank": mine, "next_rank": nxt, "sites": plans}


# ---------- round replayer ----------


def heading(m: Json, yaw_deg: float) -> float:
    """World yaw (degrees from +x toward +y) as a canvas angle on the minimap (u right, v down)."""
    yaw = math.radians(yaw_deg)
    # u follows world y and v follows world x (see to_minimap), each scaled by its multiplier's sign.
    return round(math.atan2(math.cos(yaw) * m["ym"], math.sin(yaw) * m["xm"]), 3)


_FLASH_GRADE_CACHE: dict[tuple[str, int, int], list[Json]] = {}
_FLASH_GRADE_LOCK = threading.Lock()


def replay_round_flashes(match_id: str, n: int) -> Json:
    path = local_path(DATA / "replays", f"{match_id}.json.gz")
    if not path.exists():
        raise ApiError(404, "replay not imported")
    doc = _load_replay_doc(path)
    if not 0 <= n < len(doc.get("rounds") or []):
        raise ApiError(404, "no such round")
    mtime = path.stat().st_mtime_ns
    cache_key = (match_id, n, mtime)
    with _FLASH_GRADE_LOCK:
        cached = _FLASH_GRADE_CACHE.get(cache_key)
    if cached is not None:
        return {"match_id": match_id, "round": n, "map": doc["map"], "flashes": cached}
    match = read_json(local_path(DATA / "matches", f"{match_id}.json"), {})
    mine = {a["puuid"] for a in load_accounts()}
    me = next((p for p in doc.get("players", {}) if p in mine), None)
    has_kayo_flash = any(
        f.get("round") == n and f.get("puuid") == me and "kayo_flash" in str(f.get("kind") or "").lower()
        for f in doc.get("flashes") or []
    )
    mesh = (
        flash_sim.load_map_collision(DATA, doc["map"])
        if has_kayo_flash
        else flash_sim.get_cached_map_collision(DATA, doc["map"])
    )
    graded = flash_grade.grade_round_flashes(doc, match or None, n, me, mesh)
    with _FLASH_GRADE_LOCK:
        _put(_FLASH_GRADE_CACHE, cache_key, graded, 32)
    return {"match_id": match_id, "round": n, "map": doc["map"], "flashes": graded}


def study_throw(world: Json, body: Json) -> Json:
    """Replay one changed KAY/O release against the positions at its new pop time."""
    try:
        index = int(body["index"])
        yaw, pitch = float(body["yaw"]), float(body["pitch"])
        flash = world["flashes"][index]
    except (KeyError, IndexError, TypeError, OverflowError, ValueError) as err:
        raise ApiError(400, "Choose a recorded flash and an angle.") from err
    if (index < 0 or not (-90 <= yaw <= 90 and -75 <= pitch <= 75)
            or not isinstance(body.get("kind"), str) or body["kind"] not in flash_sim.SPECS):
        raise ApiError(400, "Invalid throw settings.")
    if not str(flash.get("kind")).startswith("kayo_flash_drive_"):
        raise ApiError(400, "This model only covers FLASH/drive.")
    caster = flash["puuid"]
    t = flash["t"]

    def sample(pid: str, at: float) -> list | None:
        row = min(world["tracks"].get(pid, []), key=lambda r: abs(r[0] - at), default=None)
        return row if row and abs(row[0] - at) <= 0.15 else None

    origin = sample(caster, t)
    if not origin:
        raise ApiError(422, "Missing release position.")
    mesh = flash_sim.load_map_collision(DATA, world["map"])
    if mesh is None:
        raise ApiError(422, "Map collision unavailable.")
    eye = (origin[1], origin[2], origin[3] + 76)
    previous = sample(caster, t - 0.1)
    velocity = (0., 0., 0.)
    if previous and origin[0] > previous[0]:
        velocity = tuple((origin[i] - previous[i]) / (100 * (origin[0] - previous[0])) for i in (1, 2, 3))
    kind = body["kind"]
    aim = origin[4] + yaw, max(-89, min(89, origin[5] + pitch))
    launch = None
    if flash["kind"] == "kayo_flash_drive_" + kind:
        path = flash.get("path") or []
        measured = flash_sim.recorded_velocity(path, t)
        if measured:
            # Keep the recorded momentum and loft. Change only the aimed component.
            eye = tuple(path[0][1:])
            before = flash_sim.aimed_launch(kind, origin[4], origin[5])
            after = flash_sim.aimed_launch(kind, *aim)
            launch = tuple(v + b - a for v, a, b in zip(measured, before, after))
    sim = flash_sim.simulate_flash(mesh, eye, *aim, kind=kind, player_vel_m=velocity,
                                   launch_velocity_m=launch)
    pop = sim["pop"]
    at = t + pop[0]
    point = tuple(x / 100 for x in pop[1:])
    smokes = personal_flashes.smoke_events(world)
    exposed, missing = [], []
    for pid in world["players"]:
        if any(k["victim"] == pid and k["t"] <= at for k in world["kills"]):
            continue
        row = sample(pid, at)
        if not row:
            missing.append(pid)
            continue
        pos = (row[1] / 100, row[2] / 100, (row[3] + 76) / 100)
        if intel._smoke_between(smokes, at, (row[1], row[2], row[3] + 76), pop[1:]):
            continue
        if math.dist(pos, point) <= flash_sim.MAX_BLIND_DIST_M and mesh.has_los(pos, point):
            facing = flash_sim.direction(row[4], row[5])
            if sum(a * (b - c) for a, b, c in zip(facing, point, pos)) >= flash_sim.FRONT_CONE_COS * math.dist(pos, point):
                exposed.append(pid)
    return {"t": t, "pop": [at, *pop[1:]], "path": [[t + row[0], *row[1:]] for row in sim["path"]],
            "bounces": [[t + row[0], *row[1:]] for row in sim["bounces"]],
            "exposed": exposed, "missing": missing, "hits": []}


def flash_lab_simulate(body: Json) -> Json:
    map_name = str(body.get("map") or "").strip()
    kind = str(body.get("kind") or "overhand").strip().lower()
    if kind not in flash_sim.SPECS:
        raise ApiError(400, "kind must be overhand or underhand")
    try:
        eye = (float(body["x"]), float(body["y"]), float(body["z"]))
        yaw = float(body["yaw"])
        pitch = float(body["pitch"])
    except (KeyError, TypeError, ValueError) as err:
        raise ApiError(400, "x, y, z, yaw, and pitch must be numbers") from err
    mesh = flash_sim.load_map_collision(DATA, map_name)
    res = flash_sim.evaluate_flash_lab(mesh, eye, yaw, pitch, kind=kind)
    lineup = flash_sim.lineup_aid(mesh, eye, yaw, pitch, kind)
    holds = flash_sim.hold_coverage(mesh, res["path"], res["pop"], eye, flash_sim.load_holds(map_name))
    return {**res, "lineup": lineup, "holds": holds, "map": map_name, "has_mesh": mesh is not None}


def flash_lab_saved(map_name: str = "") -> Json:
    items = read_json(DATA / "flash-lab.json", [])
    if not isinstance(items, list):
        items = []
    if map_name:
        items = [it for it in items if isinstance(it, dict) and it.get("map") == map_name]
    return {"items": items}


def save_flash_lab(body: Json) -> Json:
    path = DATA / "flash-lab.json"
    items = read_json(path, [])
    if not isinstance(items, list):
        items = []
    if body.get("action") == "delete":
        tid = str(body.get("id") or "")
        items = [it for it in items if isinstance(it, dict) and it.get("id") != tid]
        write_json(path, items)
        return {"items": items}
    map_name = str(body.get("map") or "").strip()
    name = str(body.get("name") or "").strip()[:80]
    kind = str(body.get("kind") or "overhand").strip().lower()
    if not map_name or not name or kind not in flash_sim.SPECS:
        raise ApiError(400, "map, name, and valid kind are required")
    try:
        eye = [round(float(body["x"]), 1), round(float(body["y"]), 1), round(float(body["z"]), 1)]
        yaw = round(float(body["yaw"]), 1)
        pitch = round(float(body["pitch"]), 1)
    except (KeyError, TypeError, ValueError) as err:
        raise ApiError(400, "x, y, z, yaw, and pitch must be numbers") from err
    entry = {
        "id": uuid.uuid4().hex[:12],
        "map": map_name,
        "name": name,
        "kind": kind,
        "eye": eye,
        "yaw": yaw,
        "pitch": pitch,
        "verdict": str(body.get("verdict") or "")[:140],
        "created_at": round(time.time()),
    }
    items.append(entry)
    items = items[-200:]
    write_json(path, items)
    return {"saved": entry, "items": [it for it in items if it.get("map") == map_name]}


_ROUND_CACHE: dict[tuple[str, int, bool], tuple[tuple[int, int], Json]] = {}
_ROUND_CACHE_MAX = 8


def _world_shots(doc: Json, lo: int, hi: int, buy_end: int) -> list[list]:
    # Damage links use the index in the whole match, including shots outside this round.
    damage = doc.get("damage")
    by_shot = defaultdict(list)
    for hit in damage or ():
        if hit.get("shot") is not None:
            by_shot[hit["shot"]].append(hit)

    rows = []
    for i, shot in enumerate(doc["shots"]):
        if not lo <= shot["t"] <= hi:
            continue
        hits = by_shot.get(i, ())
        row = [round((shot["t"] - buy_end) / 1000, 2), shot["puuid"],
               round(shot["x"]), round(shot["y"]), round(shot["z"]), shot["yaw"], shot["pitch"],
               shot.get("view_yaw"), shot.get("view_pitch"), int(bool(hits)) if damage is not None else None,
               shot.get("weapon"), any(h.get("part") == "head" for h in hits)]
        if hits:
            row.append([{"at": [h["x"], h["y"], h["z"]], "victim": h["victim"], "part": h["part"],
                         "damage": h["damage"], "wall": h.get("wall", False)} for h in hits])
        rows.append(row)
    return rows


def replay_round(match_id: str, n: int, world: bool = False) -> Json:
    """One round of an imported replay; times are seconds after barriers drop.

    Positions are minimap fractions for 2D playback, or with `world` the game's own
    x, y, z in cm (z is the camera for tracks, shots and flashes) for the 3D viewer.
    """
    path = local_path(DATA / "replays", f"{match_id}.json.gz")
    if not path.exists():
        raise ApiError(404, "replay not imported")
    r_stamp = _file_stamp(path)
    r_key = (match_id, n, world)
    with _CACHE_LOCK:
        cached = _ROUND_CACHE.get(r_key)
        if cached and cached[0] == r_stamp:
            return cached[1]
    doc = _load_replay_doc(path)
    match = read_json(local_path(DATA / "matches", f"{match_id}.json"), {})
    m = load_maps().get(doc["map"])
    if not m or not match or not 0 <= n < len(doc["rounds"]):
        raise ApiError(404, "no such round")
    t0 = doc["rounds"][n]["buy_end"]
    lo = t0 - 3000  # a moment of the buy phase, so you see the setup
    hi = doc["rounds"][n + 1]["start"] if n + 1 < len(doc["rounds"]) else t0 + 150_000
    rel = lambda t: round((t - t0) / 1000, 2)  # noqa: E731

    def pos(x: float, y: float) -> list[float]:
        if world:
            return [round(x), round(y)]
        p = to_minimap(m, x, y)
        return [p["u"], p["v"]]

    if world:
        # The shared viewer reserves index 6 for crouch. VALORANT speed is cm/s at 7.
        tracks = {puuid: [[rel(r[0]), r[1], r[2], r[3], r[4], r[5], 0, r[6] if len(r) > 6 else None] for r in intel.track_window(rows, lo, hi)] for puuid, rows in doc["tracks"].items()}
        shots = _world_shots(doc, lo, hi, t0)
    else:
        tracks = {
            puuid: [[rel(r[0]), *pos(r[1], r[2]), heading(m, r[4])] for r in intel.track_window(rows, lo, hi)]
            for puuid, rows in doc["tracks"].items()
        }
        shots = [[rel(s["t"]), s["puuid"], *pos(s["x"], s["y"]), heading(m, s["yaw"])] for s in doc["shots"] if lo <= s["t"] <= hi]
    flashes = []
    for f in doc["flashes"]:
        if not lo <= f["t"] <= hi:
            continue
        item = {"t": rel(f["t"]), "puuid": f["puuid"], "kind": f.get("kind"), "at": pos(f["x"], f["y"])}
        if world:
            item["hits"] = [{"puuid": h["puuid"], "seconds": h["seconds"],
                             "t": rel(h["t"]) if h.get("t") is not None else None}
                            for h in f["hits"] if h["seconds"] > 0]
            item["z"] = round(f["z"])
            item["path"] = [[rel(t), x, y, z] for t, x, y, z in f.get("path") or []]
            item["pop"] = f.get("pop") and [rel(f["pop"][0]), *f["pop"][1:]]
        else:
            item["hits"] = [{"puuid": h["puuid"], "seconds": h["seconds"]} for h in f["hits"] if h["seconds"] >= 0.5]
        flashes.append(item)
    kills = []
    for k in sorted((k for k in match.get("kills") or [] if k["round"] == n), key=lambda k: k.get("time_in_round_in_ms") or 0):
        killer = next((pl["location"] for pl in k.get("player_locations") or [] if pl["player"]["puuid"] == k["killer"]["puuid"]), None)
        kills.append(
            {
                "t": round((k.get("time_in_round_in_ms") or 0) / 1000, 2),
                "killer": k["killer"]["puuid"],
                "victim": k["victim"]["puuid"],
                "weapon": (k.get("weapon") or {}).get("name"),
                "weapon_id": (k.get("weapon") or {}).get("id"),
                "ability_kill": (k.get("weapon") or {}).get("type") == "Ability",
                "at": pos(k["location"]["x"], k["location"]["y"]),
                "from": killer and pos(killer["x"], killer["y"]),
                "callout": nearest_callout(m, to_minimap(m, k["location"]["x"], k["location"]["y"])),
                "distance_m": killer and round(math.hypot(killer["x"] - k["location"]["x"], killer["y"] - k["location"]["y"]) / 100),
            }
        )
    rnd = (match.get("rounds") or [])[n] if n < len(match.get("rounds") or []) else {}
    spike = []
    for kind in ("plant", "defuse"):
        e = rnd.get(kind)
        if e and e.get("location"):
            spike.append({"kind": kind, "t": round((e.get("round_time_in_ms") or 0) / 1000, 2), "site": e.get("site"), "at": pos(e["location"]["x"], e["location"]["y"]), "player": (e.get("player") or {}).get("puuid")})
    utility = []
    for u in doc.get("utility") or []:
        u_end = u.get("end", u["t"])
        if u_end < lo or u["t"] > hi:
            continue
        item = {
            "t": rel(u["t"]),
            "end": rel(u_end),
            "kind": u.get("kind"),
            "agent": u.get("agent"),
            "at": pos(u["x"], u["y"]),
            "radius": u.get("radius", 420),
        }
        if world:
            if u.get("z") is not None:
                item["z"] = round(u["z"])
            if u.get("yaw") is not None:
                item["yaw"] = u["yaw"]
        utility.append(item)
    mine = {a["puuid"] for a in load_accounts()}
    attackers = attackers_by_round(match)
    out = {
        "match_id": match_id,
        "map": doc["map"],
        "round": n,
        "rounds": [{"n": i, "winner": r.get("winning_team")} for i, r in enumerate(match.get("rounds") or [])],
        "attackers": attackers.get(n),
        "winner": rnd.get("winning_team"),
        "start": rel(lo),
        "end": rel(hi),
        "players": {p: {**info, "me": p in mine} for p, info in doc["players"].items()},
        "tracks": tracks,
        "shots": shots,
        "flashes": flashes,
        "utility": utility,
        "abilities": [
            {**a, "t": rel(a["t"]), "end": rel(a["end"]) if a.get("end") is not None else None}
            for a in doc.get("abilities", []) if a["round"] == n and lo <= a["t"] <= hi
        ],
        "kills": kills,
        "spike": spike,
    }
    if world:
        sights_doc = read_json(local_path(DATA / "crosshair", f"{match_id}.json"), None)
        out["minimap"] = {k: m[k] for k in ("image", "xm", "ym", "xa", "ya")}
        out["intel"] = intel.round_intel(doc, match, n, mine, sights_doc)
    with _CACHE_LOCK:
        _put(_ROUND_CACHE, r_key, (r_stamp, out), _ROUND_CACHE_MAX)
    return out


# The viewer's textured scene, written by geometry/Extractor beside the triangle file. URL part -> (file, type, encoding).
SCENE_PARTS = {"scene.json.gz": ("application/json", "gzip"), "scene0.bin.gz": ("application/octet-stream", "gzip"),
               "scene1.bin.gz": ("application/octet-stream", "gzip"), "tex.bin": ("application/octet-stream", None)}


def map_3d(name: str) -> Json:
    """Floors rebuilt from this map's replays, plus the minimap transform the page fills gaps from."""
    m = load_maps().get(name)
    if not m or not re.fullmatch(r"[A-Za-z ]+", name):
        raise ApiError(404, "unknown map")
    stamp = (str(DATA), name, _dir_stamp(DATA / "replays", "*.json.gz"), _file_stamp(DATA / "maps.json"),
             _file_stamp(local_path(DATA / "geometry", f"{name}.json")), _file_stamp(local_path(DATA / "geometry", f"{name}.tri.gz")),
             tuple(_file_stamp(local_path(DATA / "geometry", f"{name}.{part}"))
                   for part in (*SCENE_PARTS, "collision.tri.gz")))
    cache_key = f"map3d:{name}"
    with _CACHE_LOCK:
        cached = _DERIVED_CACHE.get(cache_key)
        if cached and cached[0] == stamp:
            return cached[1]
    out = _snapshot(cache_key, stamp, lambda: map3d.floors(_load_replays_cached(name)))
    mesh = read_json(local_path(DATA / "geometry", f"{name}.json"), {})
    mesh = mesh if local_path(DATA / "geometry", f"{name}.tri.gz").is_file() else {}
    scene = mesh.get("scene") if mesh and all(local_path(DATA / "geometry", f"{name}.{part}").is_file() for part in SCENE_PARTS) else None
    result = {**out, "map": name, "mesh": mesh or None, "scene": scene, "minimap": {k: m[k] for k in ("image", "xm", "ym", "xa", "ya")},
              "callouts": [{"name": c["name"], "area": c["area"], "u": c["u"], "v": c["v"]} for c in m["callouts"]]}
    if scene:
        result["cover"] = cover(DATA / "geometry", name)
    with _CACHE_LOCK:
        _put(_DERIVED_CACHE, cache_key, (stamp, result), 24)
    return result


def summary() -> Json:
    counts: dict[str, int] = {}
    for match in load_matches():
        name = match.get("metadata", {}).get("map", {}).get("name")
        if name:
            counts[name] = counts.get(name, 0) + 1
    has_key = bool(os.environ.get("HENRIK_API_KEY") or (DATA / "henrik_key.txt").exists())
    return {"accounts": load_accounts(), "matches_by_map": counts, "has_key": has_key}


# ---------- lineups ----------


LINEUP_WRITE_LOCK = threading.Lock()
PLACE_NAMES_LOCK = threading.Lock()


def load_lineups() -> list[Json]:
    return read_json(DATA / "lineups.json", [])


def personal_book(query: dict[str, str]) -> Json:
    """Read one selected KAY/O game. Unselected replays stay compressed."""
    accounts = {a["puuid"] for a in load_accounts()}
    games = []
    for match in load_matches():
        md = match.get("metadata", {})
        mid = md.get("match_id", "")
        if not re.fullmatch("[0-9a-f-]{36}", mid) or not local_path(DATA / "replays", f"{mid}.json.gz").is_file():
            continue
        for p in match.get("players", []):
            if p["puuid"] in accounts and (p.get("agent") or {}).get("name") == "KAY/O":
                games.append((md.get("started_at") or "", mid, md["map"]["name"], p["puuid"], match))
                break
    games.sort(key=lambda g: g[:2], reverse=True)
    if not games:
        return {"games": []}
    selected = query.get("match", "")
    current = next((g for g in games if g[1] == selected), None)
    if selected and not current:
        raise ApiError(404, "This KAY/O game is no longer imported.")
    _, mid, name, me, match = current or next((g for g in games if g[2] == "Bind"), games[0])
    doc = _load_replay_doc(local_path(DATA / "replays", f"{mid}.json.gz"))
    m = load_maps()[name]

    def location(xyz: list) -> str:
        return nearest_callout(m, to_minimap(m, *xyz[:2]))

    items = personal_flashes.releases(doc, match, me, location)
    data = {"games": [{"id": i, "map": mp, "date": date[:10]} for date, i, mp, _, _ in games],
            "match": mid, "map": name, "rank": meta.lobby_rank(match), "items": items}
    if not items:
        return data
    if "release" in query:
        selected_release = next((i for i, f in enumerate(items)
                                 if str(f["round"]) == query.get("round")
                                 and format(f["time"], ".2f") == query["release"]), None)
        if selected_release is None:
            raise ApiError(404, "No matching throw in this round.")
        query = dict(query, throw=str(selected_release))
    counts = Counter(f["kind"] for f in items)
    preferred = counts.most_common(1)[0][0]
    try:
        key = int(query["throw"]) if "throw" in query else max(
            range(len(items)), key=lambda i: (items[i]["allies"] > 0, items[i]["enemies"], items[i]["visits"]))
        if not 0 <= key < len(items):
            raise ValueError
    except ValueError as err:
        raise ApiError(400, "Choose a throw from this game.") from err
    item = items[key]
    world = replay_round(mid, item["round"], world=True)
    idx = next((i for i, f in enumerate(world["flashes"]) if f["puuid"] == me and
                f["t"] == item["time"] and f.get("kind") == "kayo_flash_drive_" + item["kind"]), None)
    if idx is None:
        raise ApiError(422, "No matching release in this round.")
    flash = world["flashes"][idx]
    data.update(follow=personal_flashes.follow_up(world, flash, me), selected=key, index=idx, preferred=preferred, count=counts[preferred],
                stand=to_minimap(m, *item["position"][:2]), recorded=flash["path"], pop=flash["pop"])
    pop_time = flash["pop"][0]
    data["opponents"] = [
        player["agent"] for pid, player in world["players"].items()
        if player["team"] != world["players"][me]["team"]
        and personal_flashes.near(world["tracks"].get(pid, []), pop_time, .15)
        and not any(k["victim"] == pid and k["t"] <= pop_time for k in world["kills"])
    ]
    mesh = flash_sim.load_map_collision(DATA, name)
    if mesh is not None:
        data.update(personal_flashes.compare(doc, match, world, me, idx, preferred, mesh, study_throw, location))
        data["coaching"] = personal_flashes.coaching(world, flash, me, mesh, data["choices"])
        for choice in data["choices"]:
            choice["point"] = to_minimap(m, *choice["pop"][1:3])
    return data


def load_lineup_catalog() -> list[Json]:
    return read_json(ROOT / "lineup_catalog.json", [])


def catalog_with_progress() -> list[Json]:
    saved = {lu["catalog_id"]: schedule(lu) for lu in load_lineups() if lu.get("catalog_id")}
    return [{**entry, "saved": saved.get(entry["id"])} for entry in load_lineup_catalog()]


def save_catalog_lineup(catalog_id: str) -> Json:
    entry = next((lu for lu in load_lineup_catalog() if lu["id"] == catalog_id), None)
    if entry is None:
        raise ApiError(404, "no such catalog lineup")
    with LINEUP_WRITE_LOCK:
        saved = next((lu for lu in load_lineups() if lu.get("catalog_id") == catalog_id), None)
        if saved is not None:
            return schedule(saved)
        return schedule(create_lineup({
            "map": entry["map"],
            "ability": "knife",
            "side": "attack",
            "title": entry["title"],
            "stand": entry["stand"],
            "target": entry["target"],
            "video": entry["video"] or entry["source"],
            "notes": "\n".join(entry["steps"].values()),
        }, catalog_id=catalog_id))


def point(value: Any, field: str) -> Json:
    try:
        u, v = float(value["u"]), float(value["v"])
    except (TypeError, KeyError, ValueError) as err:
        raise ApiError(400, f"{field} must be {{u, v}}") from err
    if not (0 <= u <= 1 and 0 <= v <= 1):
        raise ApiError(400, f"{field} must be inside the minimap")
    return {"u": round(u, 4), "v": round(v, 4)}


def create_lineup(body: Json, *, catalog_id: str | None = None) -> Json:
    maps = load_maps()
    if body.get("map") not in maps:
        raise ApiError(400, "unknown map")
    if body.get("ability") not in ABILITIES:
        raise ApiError(400, f"ability must be one of {ABILITIES}")
    if body.get("side") not in SIDES:
        raise ApiError(400, f"side must be one of {SIDES}")
    title = str(body.get("title") or "").strip()
    if not title:
        raise ApiError(400, "title is required")
    target = point(body.get("target"), "target")
    lineup = {
        "id": uuid.uuid4().hex[:12],
        "map": body["map"],
        "ability": body["ability"],
        "side": body["side"],
        "title": title[:120],
        "stand": point(body.get("stand"), "stand"),
        "target": target,
        "callout": nearest_callout(maps[body["map"]], target),
        "video": str(body.get("video") or "").strip()[:500],
        "notes": str(body.get("notes") or "").strip()[:2000],
        "drills": 0,
        "last_drilled": None,
        "created": time.strftime("%Y-%m-%d"),
    }
    if catalog_id is not None:
        lineup["catalog_id"] = catalog_id
    lineups = load_lineups()
    lineups.append(lineup)
    write_json(DATA / "lineups.json", lineups)
    return lineup


# Spaced repetition: step = clean drills in a row. After the n-th clean drill the next one is
# due DRILL_DAYS[n-1] days later; a miss resets to step 0, due tomorrow. "Learned" = four clean
# drills spaced 1, 3 and 7 days apart (next check in 14 days).
DRILL_DAYS = (1, 3, 7, 14, 30)
LEARNED_STEP = 4
IMAGE_SLOTS = ("stand", "aim")
IMAGE_TYPES = {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp"}
MAX_IMAGE = 5_000_000


def today() -> str:
    return time.strftime("%Y-%m-%d")


def schedule(lu: Json) -> Json:
    """The lineup plus its drill state; lineups saved before scheduling start due today."""
    step = lu.get("step", 0)
    due = lu.get("due") or today()
    return {**lu, "step": step, "due": due, "is_due": due <= today(), "learned": step >= LEARNED_STEP, "images": lu.get("images") or {}}


def drill_lineup(lineup_id: str, clean: bool = True) -> Json:
    lineups = load_lineups()
    for lu in lineups:
        if lu["id"] == lineup_id:
            lu["drills"] += 1
            lu["last_drilled"] = today()
            lu["step"] = min(lu.get("step", 0) + 1, len(DRILL_DAYS)) if clean else 0
            days = DRILL_DAYS[lu["step"] - 1] if clean else 1
            lu["due"] = time.strftime("%Y-%m-%d", time.localtime(time.time() + days * 86400))
            write_json(DATA / "lineups.json", lineups)
            return schedule(lu)
    raise ApiError(404, "no such lineup")


def image_path(lineup_id: str, slot: str, ext: str) -> Path:
    return local_path(DATA / "lineup-images", f"{lineup_id}-{slot}.{ext}")


def save_lineup_image(lineup_id: str, slot: str, ctype: str, data: bytes) -> Json:
    """Store a screenshot of where you stand or where you aim for a lineup."""
    if slot not in IMAGE_SLOTS:
        raise ApiError(400, f"slot must be one of {IMAGE_SLOTS}")
    ext = IMAGE_TYPES.get(ctype.split(";")[0].strip())
    if not ext:
        raise ApiError(400, "image must be jpeg, png or webp")
    if not data or len(data) > MAX_IMAGE:
        raise ApiError(400, f"image must be 1 byte to {MAX_IMAGE // 1_000_000} MB")
    lineups = load_lineups()
    lu = next((x for x in lineups if x["id"] == lineup_id), None)
    if lu is None:
        raise ApiError(404, "no such lineup")
    old = (lu.get("images") or {}).get(slot)
    path = image_path(lineup_id, slot, ext)
    old_path = local_path(path.parent, old) if old else None
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    if old_path and old_path != path:
        old_path.unlink(missing_ok=True)
    lu["images"] = {**(lu.get("images") or {}), slot: path.name}
    write_json(DATA / "lineups.json", lineups)
    return schedule(lu)


def lineup_image(lineup_id: str, slot: str) -> tuple[Path, str]:
    lu = next((x for x in load_lineups() if x["id"] == lineup_id), None)
    name = ((lu or {}).get("images") or {}).get(slot)
    path = local_path(DATA / "lineup-images", name) if name else None
    if not path or not path.exists():
        raise ApiError(404, "no image")
    ctype = next(t for t, e in IMAGE_TYPES.items() if path.suffix == f".{e}")
    return path, ctype


def delete_lineup(lineup_id: str) -> Json:
    lineups = load_lineups()
    kept = [lu for lu in lineups if lu["id"] != lineup_id]
    if len(kept) == len(lineups):
        raise ApiError(404, "no such lineup")
    images = [
        local_path(DATA / "lineup-images", name)
        for lu in lineups if lu["id"] == lineup_id
        for name in (lu.get("images") or {}).values()
    ]
    for image in images:
        image.unlink(missing_ok=True)
    write_json(DATA / "lineups.json", kept)
    return {"deleted": lineup_id}


# ---------- http ----------


def save_place_names(map_name: str, body: Json) -> Json:
    def one_name(new: object) -> str:
        if not isinstance(new, str) or not new.strip() or len(new) > 60:
            raise ApiError(400, "every name must be 1 to 60 characters")
        return " ".join(new.split())

    def table(key: str, limit: int) -> dict[str, str]:
        value = body.get(key, {})
        if not isinstance(value, dict) or len(value) > limit:
            raise ApiError(400, f"{key} must map up to {limit} keys to names")
        if any(len(old) > 60 for old in value):
            raise ApiError(400, "every name must be 1 to 60 characters")
        return {old: one_name(new) for old, new in value.items()}

    names, pieces, areas = table("names", 300), table("pieces", 3000), table("areas", 20000)
    # Proposed callouts the owner confirmed or renamed, keyed "<level>:<key>" (swaths:T spawn, fights:45, spots:45).
    callouts = table("callouts", 3000)
    cuts = body.get("cuts", [])
    if not isinstance(cuts, list) or len(cuts) > 1000:
        raise ApiError(400, "cuts must be a list of up to 1000 parts")
    for cut in cuts:
        if not isinstance(cut, dict) or set(cut) != {"name", "areas"} or not isinstance(cut["areas"], list) or not cut["areas"]:
            raise ApiError(400, "every cut needs a name and its nav areas")
        if not all(type(area) is int for area in cut["areas"]):
            raise ApiError(400, "a cut's nav areas must be numbers")
    cuts = [{"name": one_name(cut["name"]), "areas": cut["areas"]} for cut in cuts]
    # With every name taken back the areas alone are still an answer, and it must replace the earlier one.
    if not names and not pieces and not callouts and not cuts and not areas:
        raise ApiError(400, "names, pieces, cuts or callouts must hold at least one name")
    saved = {"map": map_name, "names": names, "pieces": pieces, "areas": areas, "saved": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    if callouts:
        saved["callouts"] = callouts
    if cuts:
        saved["cuts"] = cuts
    if isinstance(body.get("nav_sha256"), str):
        saved["nav_sha256"] = body["nav_sha256"][:64]
    with PLACE_NAMES_LOCK:
        write_json(local_path(DATA / "place-names", f"{map_name}.json"), saved)
    return saved


def highrise_references() -> list[dict]:
    root = DATA / "highrise-ref"
    poses = read_json(REF_POSES, {"poses": []})["poses"]
    scores = read_json(root / "scores.json", {"shots": []})["shots"]
    scored_at = (root / "scores.json").stat().st_mtime_ns if scores else 0
    by_shot = {row["shot"]: row for row in scores}
    rows = []
    for pose in poses:
        shot = pose["shot"]
        game = root / "game" / f"{shot}.jpg"
        viewer = root / "viewer" / f"{shot}.png"
        sky = root / "sky" / f"{shot}.png"
        # Older score files also ranked cameras in the solid exterior leaf.
        outside = pose.get("outside_map", False)
        result = None if outside else by_shot.get(shot)
        if result:
            try:
                if any(path.stat().st_mtime_ns > scored_at for path in (game, viewer, sky)):
                    result = None
            except FileNotFoundError:
                result = None
        rows.append({
            "shot": shot, "title": pose["title"], "score": result, "outside_map": outside,
            "game": f"/api/highrise-ref/game/{shot}" if game.is_file() else None,
            "viewer": f"/api/highrise-ref/viewer/{shot}" if viewer.is_file() else None,
        })
    return sorted(rows, key=lambda row: (row["outside_map"], -row["score"]["loss"] if row["score"] else float("inf")))


def viewer_rounds() -> dict:
    root = DATA / "viewer-rounds"
    manifest = read_json(root / "manifest.json", {})
    indexed = {r["id"]: r for r in manifest.get("rounds", []) if r.get("id")}
    rounds = []
    for path in sorted(root.glob("*.json")):
        rid = path.stem
        if rid == "manifest" or rid.endswith(".batch") or not re.fullmatch(r"[A-Za-z0-9_-]+", rid):
            continue
        if rid in indexed:
            rounds.append(indexed[rid])
            continue
        try:
            r = read_json(path, {})
        except (OSError, ValueError):
            continue  # A local export might still be in flight.
        if not isinstance(r, dict) or not r.get("map") or not isinstance(r.get("round"), int):
            continue
        info = r.get("roundInfo") or {}
        rounds.append({**info, "id": rid, "map": r["map"], "round": r["round"], "roundNumber": r["round"] + 1,
                       "stem": re.sub(r"_r\d+$", "", rid), "game": r.get("game"),
                       "kills": len(r.get("kills") or []), "moments": len(r.get("moments") or [])})
    return {"rounds": rounds}


def _read_csgo_lab_feedback() -> list[dict]:
    path = DATA / "csgo-lab-feedback.jsonl"
    if not path.is_file():
        return []
    rows = []
    try:
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                item = json.loads(line)
            except ValueError:
                continue
            if isinstance(item, dict):
                rows.append(item)
    except OSError:
        return []
    return rows


def csgo_lab_batches() -> dict:
    """List CS:GO A/B comparison batches and standalone demo groups for /csgo-lab."""
    root = DATA / "viewer-rounds"
    rounds = [r for r in viewer_rounds().get("rounds", []) if not r.get("game") or r.get("game") == "csgo"]
    by_id = {r["id"]: r for r in rounds if r.get("id")}
    mtimes: dict[str, float] = {}
    for rid in by_id:
        p = root / f"{rid}.json"
        try:
            mtimes[rid] = p.stat().st_mtime
        except OSError:
            mtimes[rid] = 0.0

    batches: list[dict] = []
    claimed_ids: set[str] = set()

    # 1. Explicit *.batch.json manifests (written by fast PITR / pair exporters).
    if root.is_dir():
        for mpath in sorted(root.glob("*.batch.json"), key=lambda p: p.stat().st_mtime, reverse=True):
            try:
                doc = read_json(mpath, {})
            except (OSError, ValueError):
                continue
            if not isinstance(doc, dict) or not isinstance(doc.get("pairs"), list):
                continue
            valid_pairs = []
            for idx, pair in enumerate(doc["pairs"]):
                if not isinstance(pair, dict):
                    continue
                a_id = pair.get("a")
                b_id = pair.get("b")
                if a_id not in by_id or b_id not in by_id:
                    continue
                claimed_ids.add(a_id)
                claimed_ids.add(b_id)
                valid_pairs.append({
                    "id": str(pair.get("id") or f"p{idx + 1:02d}"),
                    "label": str(pair.get("label") or f"Window {idx + 1}"),
                    "subtitle": str(pair.get("subtitle") or ""),
                    "a": a_id,
                    "b": b_id,
                    "aMeta": by_id[a_id],
                    "bMeta": by_id[b_id],
                    "metrics": pair.get("metrics") if isinstance(pair.get("metrics"), dict) else {},
                    "defaultFollow": pair.get("defaultFollow"),
                })
            if not valid_pairs:
                continue
            bid = str(doc.get("id") or mpath.name.removesuffix(".batch.json"))
            batches.append({
                "id": bid,
                "kind": "ab",
                "title": str(doc.get("title") or bid),
                "subtitle": str(doc.get("subtitle") or ""),
                "map": str(doc.get("map") or valid_pairs[0]["aMeta"].get("map") or "de_highrise"),
                "armALabel": str(doc.get("armALabel") or "Baseline (OFF)"),
                "armBLabel": str(doc.get("armBLabel") or "Candidate (ON)"),
                "createdAt": doc.get("createdAt") or mpath.stat().st_mtime,
                "summary": doc.get("summary") if isinstance(doc.get("summary"), dict) else {},
                "pairs": valid_pairs,
            })

    # 2. Auto-detect unmanifested PITR pairs matching <prefix>_w<NN>_<arm>.json.
    auto_groups: dict[str, dict[str, dict[str, str]]] = {}
    for rid in sorted(by_id):
        if rid in claimed_ids:
            continue
        m = re.fullmatch(r"([A-Za-z0-9_-]+)_w(\d+)_([A-Za-z0-9-]+)", rid)
        if not m:
            continue
        prefix, win, arm = m.groups()
        auto_groups.setdefault(prefix, {}).setdefault(win, {})[arm] = rid

    for prefix, windows in sorted(auto_groups.items()):
        arm_names = sorted({arm for arms in windows.values() for arm in arms})
        if len(arm_names) != 2:
            continue
        arm_a, arm_b = arm_names[0], arm_names[1]
        if any(k in arm_b.lower() for k in ("off", "base", "pmax", "control")) and not any(
            k in arm_a.lower() for k in ("off", "base", "pmax", "control")
        ):
            arm_a, arm_b = arm_b, arm_a
        pairs = []
        latest = 0.0
        for win in sorted(windows, key=lambda w: int(w)):
            arms = windows[win]
            if arm_a not in arms or arm_b not in arms:
                continue
            a_id, b_id = arms[arm_a], arms[arm_b]
            claimed_ids.add(a_id)
            claimed_ids.add(b_id)
            latest = max(latest, mtimes.get(a_id, 0.0), mtimes.get(b_id, 0.0))
            pairs.append({
                "id": f"w{int(win):02d}",
                "label": f"W{int(win):02d}",
                "subtitle": "",
                "a": a_id,
                "b": b_id,
                "aMeta": by_id[a_id],
                "bMeta": by_id[b_id],
                "metrics": {},
            })
        if pairs:
            batches.append({
                "id": prefix,
                "kind": "ab",
                "title": prefix.replace("_", " ").replace("-", " "),
                "subtitle": f"{len(pairs)} paired windows",
                "map": pairs[0]["aMeta"].get("map") or "de_highrise",
                "armALabel": f"OFF ({arm_a})",
                "armBLabel": f"ON ({arm_b})",
                "createdAt": latest,
                "summary": {},
                "pairs": pairs,
            })

    # 3. Remaining standalone CS:GO rounds grouped by demo stem.
    demo_groups: dict[str, list[dict]] = {}
    for r in rounds:
        rid = r["id"]
        if rid in claimed_ids:
            continue
        stem = r.get("stem") or rid
        demo_groups.setdefault(stem, []).append(r)

    demos: list[dict] = []
    for stem, items in demo_groups.items():
        items.sort(key=lambda r: (r.get("round", 0), r["id"]))
        latest = max((mtimes.get(r["id"], 0.0) for r in items), default=0.0)
        demos.append({
            "id": f"demo:{stem}",
            "kind": "demo",
            "title": stem,
            "map": items[0].get("map") or "de_highrise",
            "updatedAt": latest,
            "rounds": items,
        })
    demos.sort(key=lambda d: (-d["updatedAt"], d["title"]))

    feedback = _read_csgo_lab_feedback()
    latest_feedback: dict[str, dict] = {}
    for row in feedback:
        key = f"{row.get('batch', '')}:{row.get('pair_id', '')}"
        if row.get("batch") and row.get("pair_id"):
            latest_feedback[key] = row

    return {
        "batches": batches,
        "demos": demos,
        "feedback": latest_feedback,
        "feedbackCount": len(feedback),
    }


def save_csgo_lab_feedback(payload: Json) -> dict:
    if not isinstance(payload, dict):
        raise ApiError(400, "Feedback payload must be a JSON object.")
    verdict = str(payload.get("verdict") or "").strip().lower()
    if verdict not in ("better", "same", "worse"):
        raise ApiError(400, "Verdict must be better, same, or worse.")
    batch = str(payload.get("batch") or "").strip()[:120]
    pair_id = str(payload.get("pair_id") or "").strip()[:80]
    if not batch or not pair_id:
        raise ApiError(400, "Batch and pair_id are required.")
    entry = {
        "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "batch": batch,
        "pair_id": pair_id,
        "arm_a": str(payload.get("arm_a") or "")[:120],
        "arm_b": str(payload.get("arm_b") or "")[:120],
        "viewed_arm": str(payload.get("viewed_arm") or "")[:24],
        "blind": bool(payload.get("blind", False)),
        "verdict": verdict,
        "t": round(float(payload["t"]), 2) if isinstance(payload.get("t"), (int, float)) else None,
        "follow": str(payload.get("follow") or "")[:64],
        "note": str(payload.get("note") or "").strip()[:500],
    }
    DATA.mkdir(parents=True, exist_ok=True)
    path = DATA / "csgo-lab-feedback.jsonl"
    with path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(entry, separators=(",", ":")) + "\n")
    return {"ok": True, "entry": entry, "count": len(_read_csgo_lab_feedback())}


MAX_BODY_BYTES = 8 * 1024 * 1024


class Handler(BaseHTTPRequestHandler):
    def setup(self) -> None:
        self.request.settimeout(30.0)
        super().setup()

    def log_message(self, fmt: str, *args: Any) -> None:
        sys.stderr.write("%s\n" % (fmt % args))

    def _accepts_gzip(self) -> bool:
        return self.headers is not None and "gzip" in (self.headers.get("Accept-Encoding") or "").lower()

    def send_json(self, status: int, value: Any, *, revalidate: bool = False) -> None:
        raw = json.dumps(value, separators=(",", ":")).encode()
        use_gzip = status == 200 and len(raw) >= 512 and self._accepts_gzip()
        tag = None
        if revalidate and status == 200:
            digest = hashlib.blake2b(raw, digest_size=8).hexdigest()
            tag = f'"{digest}{"-gz" if use_gzip else ""}"'
            if self.headers is not None and self.headers.get("If-None-Match") == tag:
                self.send_response(304)
                self.send_header("ETag", tag)
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Vary", "Accept-Encoding")
                self.end_headers()
                return
        body = gzip.compress(raw, compresslevel=5) if use_gzip else raw
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        if use_gzip:
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Vary", "Accept-Encoding")
        if tag:
            self.send_header("ETag", tag)
            self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def body(self) -> Json:
        raw_len = self.headers.get("Content-Length") or "0"
        try:
            length = int(raw_len)
        except ValueError as err:
            raise ApiError(400, "Invalid Content-Length") from err
        if length < 0:
            raise ApiError(400, "Invalid Content-Length")
        if length > MAX_BODY_BYTES:
            raise ApiError(413, "Request body too large")
        return json.loads(self.rfile.read(length) or b"{}")

    def route(self, method: str) -> None:
        url = urllib.parse.urlparse(self.path)
        q = {k: v[0] for k, v in urllib.parse.parse_qs(url.query).items()}
        try:
            if method == "GET" and url.path in ("/", "/index.html"):
                return self.send_file(WEB / "index.html", "text/html; charset=utf-8", revalidate=True)
            if method == "GET" and url.path in ("/tools", "/tools.html"):
                return self.send_file(WEB / "tools.html", "text/html; charset=utf-8", revalidate=True)
            if method == "GET" and url.path == "/ref-check":
                return self.send_file(WEB / "ref-check.html", "text/html; charset=utf-8", revalidate=True)
            if method == "GET" and url.path == "/api/highrise-ref":
                return self.send_json(200, highrise_references())
            ref = re.fullmatch(r"/api/highrise-ref/(game|viewer)/([a-z0-9-]+)", url.path)
            if method == "GET" and ref:
                side, shot = ref.groups()
                ext, mime = ("jpg", "image/jpeg") if side == "game" else ("png", "image/png")
                path = local_path(DATA / "highrise-ref", side, f"{shot}.{ext}")
                if path.is_file():
                    return self.send_file(path, mime, revalidate=True)
                return self.send_json(404, {"error": "Reference image unavailable"})
            if method == "GET" and url.path == "/api/report":
                return self.send_json(200, report_data(), revalidate=True)
            if method == "GET" and url.path == "/api/spray":
                return self.send_json(200, spray_data(), revalidate=True)
            if method == "GET" and url.path == "/api/caught":
                return self.send_json(200, caught(q.get("map", "")), revalidate=True)
            if method == "GET" and url.path == "/api/reel":
                return self.send_json(200, reel_data(q.get("kind", "all")), revalidate=True)
            if method == "GET" and url.path == "/api/trends":
                return self.send_json(200, trends_data(), revalidate=True)
            if method == "GET" and url.path == "/api/playbook":
                return self.send_json(200, playbook_data(q.get("map", ""), q.get("agent", "")))
            if method == "POST" and url.path == "/api/playbook":
                return self.send_json(200, save_playbook(self.body()))
            if method == "GET" and url.path == "/before-queue":
                return self.send_file(WEB / "before-queue.html", "text/html; charset=utf-8", revalidate=True)
            if method == "GET" and url.path == "/api/before-queue":
                return self.send_json(200, queue_report(q.get("map", "")), revalidate=True)
            if method == "GET" and url.path == "/cue":
                return self.send_file(WEB / "cue.html", "text/html; charset=utf-8", revalidate=True)
            if method == "GET" and url.path == "/api/cue":
                return self.send_json(200, cue_data(q.get("map", "")))
            if method == "GET" and url.path == "/api/readiness":
                return self.send_json(200, readiness_data())
            if method == "POST" and url.path == "/api/readiness":
                return self.send_json(200, save_readiness(self.body()))
            if method == "GET" and url.path == "/api/practice":
                return self.send_json(200, practice_data(), revalidate=True)
            if method == "GET" and url.path == "/api/rivals":
                return self.send_json(200, rivals_data(), revalidate=True)
            if method == "POST" and url.path == "/api/rivals":
                return self.send_json(200, add_rival(str(self.body().get("riot_id", ""))))
            if method == "GET" and url.path == "/practice.css":
                return self.send_file(WEB / "practice.css", "text/css; charset=utf-8", revalidate=True)
            if method == "GET" and url.path == "/csgo-lab.css":
                return self.send_file(WEB / "csgo-lab.css", "text/css; charset=utf-8", revalidate=True)
            if method == "GET" and url.path in ("/practice.js", "/csgo-lab.js"):
                name = "practice.js" if url.path == "/practice.js" else "csgo-lab.js"
                return self.send_file(WEB / name, "text/javascript; charset=utf-8", revalidate=True)
            if method == "GET" and (asset := viewer_file(VIEWER, url.path)):
                return self.send_file(*asset, revalidate=True)
            named = re.fullmatch(r"/api/place-names/([A-Za-z0-9_-]+)", url.path)
            if named and method == "GET":
                return self.send_json(200, read_json(local_path(DATA / "place-names", f"{named.group(1)}.json"), {"names": {}}))
            if named and method == "POST":
                return self.send_json(200, save_place_names(named.group(1), self.body()))
            proposed = re.fullmatch(r"/api/csgo-callouts/([A-Za-z0-9_-]+)", url.path)
            if method == "GET" and proposed:
                # Proposed callouts are nav area numbers and names, kept in git (geometry/source_callouts.py).
                path = local_path(GEOMETRY, f"{proposed.group(1)}.callouts.json")
                if not path.is_file():
                    return self.send_json(404, {"error": "No proposed callouts for this map"})
                return self.send_file(path, "application/json")
            if method == "GET" and url.path == "/api/viewer-rounds":
                return self.send_json(200, viewer_rounds(), revalidate=True)
            if method == "GET" and url.path == "/api/csgo-lab/batches":
                return self.send_json(200, csgo_lab_batches(), revalidate=True)
            if method == "POST" and url.path == "/api/csgo-lab/feedback":
                return self.send_json(200, save_csgo_lab_feedback(self.body()))
            if method == "GET" and url.path.startswith((
                "/api/csgo-radar/", "/api/csgo-models/", "/api/viewer-rounds/",
                "/api/cs2-maps/", "/api/csgo-maps/", "/api/csgo-places/",
            )):
                status, mime, payload = source_asset(DATA, url.path)
                if status == 404 and url.path.startswith("/api/csgo-places/") and q.get("zones") == "1":
                    status, mime, payload = source_asset(DATA, url.path, zones_only=True)
                if isinstance(payload, Path):
                    return self.send_file(payload, mime.partition(";")[0], revalidate=True)
                return self.send_json(status, payload)
            if method == "GET" and url.path in ("/csgo-lab", "/csgo-lab.html"):
                return self.send_file(WEB / "csgo-lab.html", "text/html; charset=utf-8", revalidate=True)
            if method == "GET" and url.path in ("/match", "/match.html"):
                return self.send_file(WEB / "match.html", "text/html; charset=utf-8", revalidate=True)
            if method == "GET" and url.path == "/api/maps":
                return self.send_json(200, list(load_maps().values()), revalidate=True)
            if method == "GET" and url.path == "/api/summary":
                return self.send_json(200, summary(), revalidate=True)
            if method == "GET" and url.path == "/api/events":
                return self.send_json(200, all_events(q.get("map", "")))
            if method == "GET" and url.path == "/api/meta/events":
                return self.send_json(200, meta_points(q.get("map", "")))
            if method == "GET" and url.path == "/api/coach":
                return self.send_json(200, coach_report(q.get("map"), q.get("vs")))
            if method == "GET" and url.path == "/api/meta/ladder":
                return self.send_json(200, meta_ladder(q.get("map")))
            if method == "GET" and url.path == "/api/trend":
                return self.send_json(200, meta.trend(load_matches(), {a["puuid"] for a in load_accounts()}))
            if method == "GET" and url.path == "/api/meta/coverage":
                return self.send_json(200, meta_coverage(q.get("map", "")))
            if method == "GET" and url.path == "/api/meta/angles":
                return self.send_json(200, meta_angles(q.get("map", ""), q.get("rank") or None))
            if method == "GET" and url.path == "/api/plan":
                return self.send_json(200, game_plan(q.get("map", "")))
            if method == "GET" and url.path == "/api/meta/sitehits":
                return self.send_json(200, site_hits(q.get("map", ""), q.get("rank") or None, q.get("site") or None))
            if method == "GET" and url.path == "/api/meta/fights":
                return self.send_json(200, meta_fights(q.get("map", ""), q.get("rank") or None))
            coverage = re.fullmatch(r"/api/replays/([0-9a-f-]{36})/rounds/(\d+)/coverage", url.path)
            if method == "POST" and coverage:
                world = replay_round(coverage.group(1), int(coverage.group(2)), world=True)
                body = self.body()
                index = body.get("index")
                if not isinstance(index, int) or not 0 <= index < len(world["flashes"]):
                    raise ApiError(400, "Choose a recorded flash.")
                flash = world["flashes"][index]
                if not flash.get("pop"):
                    raise ApiError(422, "No recorded pop for this flash.")
                mesh = flash_sim.load_map_collision(DATA, world["map"])
                if mesh is None:
                    raise ApiError(422, "No collision map for this recording.")
                trial = study_throw(world, body) if "kind" in body else None
                paths = sorted((DATA / "crosshair").glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
                reports = (read_json(path, {}) for path in paths[:24])
                result = flash_coverage.coverage(world, flash, mesh, reports, trial)
                m = load_maps()[world["map"]]
                for spot in result["holds"]:
                    spot["zone"] = nearest_callout(m, to_minimap(m, *spot["pose"][1:3]))
                if trial:
                    result["flight"] = trial
                return self.send_json(200, result)
            hold = re.fullmatch(r"/api/replays/([0-9a-f-]{36})/rounds/(\d+)/hold", url.path)
            if method == "GET" and hold:
                world = replay_round(hold.group(1), int(hold.group(2)), world=True)
                observer, player = q.get("observer"), q.get("player")
                try:
                    at = float(q["at"])
                    index = int(q.get("flash", "-1"))
                    if not math.isfinite(at) or index < -1 or index >= len(world["flashes"]):
                        raise ValueError
                    flash = world["flashes"][index] if index >= 0 else None
                    if flash and (not flash.get("pop") or flash["puuid"] != player):
                        raise ValueError
                    if world["players"][observer]["team"] == world["players"][player]["team"]:
                        raise ValueError
                except (KeyError, ValueError):
                    raise ApiError(400, "Choose a tracked enemy and recording time.")
                mesh = flash_sim.load_map_collision(DATA, world["map"])
                if mesh is None:
                    raise ApiError(422, "No collision map for this recording.")
                view = flash_pov.tucked_view(world, mesh, observer, player, at, flash)
                if not view:
                    raise ApiError(422, "No nearby covered position found on their track. Showing the recording.")
                return self.send_json(200, view)
            rr_flashes = re.fullmatch(r"/api/replays/([0-9a-f-]{36})/rounds/(\d+)/flashes", url.path)
            if method == "POST" and rr_flashes:
                world = replay_round(rr_flashes.group(1), int(rr_flashes.group(2)), world=True)
                body = self.body()
                flight = study_throw(world, body)
                if "observer" in body:
                    pid = body["observer"]
                    reaction = body.get("reaction", "recorded")
                    flash = world["flashes"][int(body["index"])]
                    if (not isinstance(pid, str) or pid not in world["players"] or not flash.get("pop")
                            or world["players"][pid]["team"] == world["players"][flash["puuid"]]["team"]
                            or reaction not in ("recorded", "hold", "turn", "retreat")):
                        raise ApiError(400, "Choose a tracked opponent and reaction.")
                    doc = _load_replay_doc(local_path(DATA / "replays", f"{world['match_id']}.json.gz"))
                    flight["pov"] = flash_pov.compare(world, doc, flash, flight, pid, body["kind"], reaction,
                                                       flash_sim.load_map_collision(DATA, world["map"]))
                return self.send_json(200, flight)
            if method == "GET" and rr_flashes:
                return self.send_json(200, replay_round_flashes(rr_flashes.group(1), int(rr_flashes.group(2))), revalidate=True)
            if method == "POST" and url.path == "/api/flash-lab/simulate":
                return self.send_json(200, flash_lab_simulate(self.body()))
            if method == "GET" and url.path == "/api/flash-lab/saved":
                return self.send_json(200, flash_lab_saved(q.get("map", "")))
            if method == "POST" and url.path == "/api/flash-lab/saved":
                return self.send_json(200, save_flash_lab(self.body()))
            rr = re.fullmatch(r"/api/replays/([0-9a-f-]{36})/rounds/(\d+)", url.path)
            if method == "GET" and rr:
                return self.send_json(200, replay_round(rr.group(1), int(rr.group(2)), q.get("world") == "1"), revalidate=True)
            moment = re.fullmatch(r"/api/replays/([0-9a-f-]{36})/moments", url.path)
            if method == "GET" and moment:
                return self.send_json(200, replay_moments(moment.group(1)), revalidate=True)
            rm = re.fullmatch(r"/api/maps3d/([A-Za-z ]+)", urllib.parse.unquote(url.path))
            if method == "GET" and rm:
                return self.send_json(200, map_3d(rm.group(1)), revalidate=True)
            mesh = re.fullmatch(r"/api/maps3d/([A-Za-z ]+)/mesh", urllib.parse.unquote(url.path))
            if method == "GET" and mesh:
                name = mesh.group(1)
                path = local_path(DATA / "geometry", f"{name}.tri.gz")
                if name not in load_maps() or not path.is_file():
                    raise ApiError(404, "No local geometry for this map")
                return self.send_file(path, "application/octet-stream", encoding="gzip")
            part = re.fullmatch(r"/api/maps3d/([A-Za-z ]+)/(scene\.json\.gz|scene[01]\.bin\.gz|tex\.bin)", urllib.parse.unquote(url.path))
            if method == "GET" and part:
                path = local_path(DATA / "geometry", f"{part.group(1)}.{part.group(2)}")
                if part.group(1) not in load_maps() or not path.is_file():
                    raise ApiError(404, "No local geometry for this map")
                ctype, encoding = SCENE_PARTS[part.group(2)]
                return self.send_file(path, ctype, encoding, revalidate=True)
            if method == "GET" and url.path == "/api/replays":
                return self.send_json(200, replays_status())
            if method == "GET" and url.path == "/api/tape/status":
                return self.send_json(200, UPLOADS.status())
            if method == "POST" and url.path in ("/api/tape/connect", "/api/tape/disconnect"):
                if self.headers.get_content_type() != "application/json":
                    raise ApiError(403, "Open Tools on this PC.")
                if url.path == "/api/tape/connect":
                    TAPE.connect()
                else:
                    TAPE.disconnect()
                return self.send_json(200, UPLOADS.status())
            if method == "POST" and url.path == "/api/replays/import":
                return self.send_json(202, import_replays(self.body().get("match_ids")))
            if method == "POST" and url.path == "/api/sync":
                b = self.body()
                pages = max(1, min(int(b.get("pages") or 2), 5))
                return self.send_json(200, sync_matches(str(b.get("name", "")).strip(), str(b.get("tag", "")).strip(), b.get("mode") or "competitive", pages))
            if method == "GET" and url.path == "/my-flashes":
                return self.send_file(WEB / "my-flashes.html", "text/html; charset=utf-8", revalidate=True)
            if method == "GET" and url.path == "/api/my-flashes":
                return self.send_json(200, personal_book(q))
            if method == "GET" and url.path == "/api/lineup-catalog":
                return self.send_json(200, catalog_with_progress())
            catalog = re.fullmatch(r"/api/lineup-catalog/([a-z-]+)/save", url.path)
            if method == "POST" and catalog:
                return self.send_json(200, save_catalog_lineup(catalog.group(1)))
            if method == "GET" and url.path == "/api/lineups":
                return self.send_json(200, [schedule(lu) for lu in load_lineups()])
            if method == "POST" and url.path == "/api/lineups":
                body = self.body()
                with LINEUP_WRITE_LOCK:
                    lineup = create_lineup(body)
                return self.send_json(201, schedule(lineup))
            im = re.fullmatch(r"/api/lineups/([0-9a-f]{12})/image/(\w+)", url.path)
            if im and method == "GET":
                path, ctype = lineup_image(im.group(1), im.group(2))
                return self.send_file(path, ctype)
            if im and method == "POST":
                length = int(self.headers.get("Content-Length") or 0)
                if length > MAX_IMAGE:
                    raise ApiError(400, f"image must be under {MAX_IMAGE // 1_000_000} MB")
                data = self.rfile.read(length)
                with LINEUP_WRITE_LOCK:
                    lineup = save_lineup_image(im.group(1), im.group(2), self.headers.get("Content-Type") or "", data)
                return self.send_json(200, lineup)
            m = re.fullmatch(r"/api/lineups/([0-9a-f]{12})(/drill)?", url.path)
            if m and method == "POST" and m.group(2):
                clean = self.body().get("result", "clean") != "miss"
                with LINEUP_WRITE_LOCK:
                    lineup = drill_lineup(m.group(1), clean)
                return self.send_json(200, lineup)
            if m and method == "DELETE" and not m.group(2):
                with LINEUP_WRITE_LOCK:
                    deleted = delete_lineup(m.group(1))
                return self.send_json(200, deleted)
            self.send_json(404, {"error": "not found"})
        except ApiError as err:
            self.send_json(err.status, {"error": str(err)})

    def send_file(self, path: Path, ctype: str, encoding: str | None = None, revalidate: bool = False) -> None:
        """revalidate: the browser keeps the file and asks again each time; an unchanged file costs a 304, not
        the transfer (map scenes are megabytes and only change with a game patch)."""
        st = path.stat()
        use_gzip = (encoding is None and st.st_size >= 512 and ctype.startswith(_COMPRESSIBLE_PREFIXES)
                    and self._accepts_gzip())
        tag = None
        if revalidate:
            tag = f'"{st.st_mtime_ns:x}-{st.st_size:x}{"-gz" if use_gzip else ""}"'
            if self.headers is not None and self.headers.get("If-None-Match") == tag:
                self.send_response(304)
                self.send_header("ETag", tag)
                self.send_header("Cache-Control", "no-cache")
                if encoding is None and ctype.startswith(_COMPRESSIBLE_PREFIXES):
                    self.send_header("Vary", "Accept-Encoding")
                self.end_headers()
                return
        if use_gzip:
            with _CACHE_LOCK:
                cached = _STATIC_GZIP_CACHE.get(path)
            if cached and cached[0] == st.st_mtime_ns and cached[1] == st.st_size:
                body = cached[2]
            else:
                body = gzip.compress(path.read_bytes(), compresslevel=5)
                with _CACHE_LOCK:
                    if len(body) <= 2 * 1024 * 1024:
                        _put(_STATIC_GZIP_CACHE, path, (st.st_mtime_ns, st.st_size, body), 24)
            encoding = "gzip"
        else:
            body = path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        if encoding:
            self.send_header("Content-Encoding", encoding)
        if use_gzip:
            self.send_header("Vary", "Accept-Encoding")
        if tag:
            self.send_header("ETag", tag)
            self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def _allowed_hosts(self) -> set[str]:
        bound, port = self.server.server_address[:2]
        names = {"127.0.0.1", "localhost", "[::1]"}
        if bound not in ("", "0.0.0.0", "::"):
            names.add(f"[{bound}]" if ":" in bound else bound)
        return {f"{name}:{port}" for name in names}

    def _from_this_app(self) -> bool:
        host = self.headers.get("Host", "")
        if host not in self._allowed_hosts():
            return False
        return self.command == "GET" or self.headers.get("Origin") == f"http://{host}"

    def _serve(self) -> None:
        global _last_request, _active_requests
        with _CACHE_LOCK:
            _active_requests += 1
        try:
            if not self._from_this_app():
                self.send_json(403, {"error": "Open Tape Client from this computer."})
                return
            self.route(self.command)
        finally:
            with _CACHE_LOCK:
                _active_requests -= 1
                _last_request = time.monotonic()

    do_GET = do_POST = do_DELETE = _serve


def release_idle(now: float) -> None:
    global _last_request
    with _CACHE_LOCK:
        if _active_requests or now - _last_request < _CACHE_IDLE_SECONDS:
            return
        _last_request = math.inf  # reclaim once, until another request finishes
        for cache in (_REPLAY_CACHE, _ROUND_CACHE, _MATCH_CACHE, _DERIVED_CACHE, _STATIC_GZIP_CACHE):
            cache.clear()
    with _FLASH_GRADE_LOCK:
        _FLASH_GRADE_CACHE.clear()
    flash_sim.clear_collision_cache()
    gc.collect()


class ReplayServer(ThreadingHTTPServer):
    request_queue_size = 32

    def service_actions(self) -> None:
        release_idle(time.monotonic())


class _RotatingLogStream:
    """Thread-safe file-like wrapper backed by RotatingFileHandler for pythonw.exe stdio."""

    encoding = "utf-8"

    def __init__(self, log_path: Path, *, max_bytes: int = 5 * 1024 * 1024, backup_count: int = 2) -> None:
        self._lock = threading.Lock()
        self._handler = RotatingFileHandler(
            log_path, maxBytes=max_bytes, backupCount=backup_count, encoding="utf-8", delay=True
        )
        self._handler.setFormatter(logging.Formatter("%(message)s"))
        self._buf = ""

    def isatty(self) -> bool:
        return False

    def write(self, data: str) -> int:
        if not data:
            return 0
        with self._lock:
            self._buf += data
            while "\n" in self._buf:
                line, self._buf = self._buf.split("\n", 1)
                self._handler.emit(logging.LogRecord("tape", logging.INFO, "", 0, line, (), None))
        return len(data)

    def flush(self) -> None:
        with self._lock:
            if self._buf:
                self._handler.emit(logging.LogRecord("tape", logging.INFO, "", 0, self._buf, (), None))
                self._buf = ""
            self._handler.flush()


def _ensure_stdio(log_dir: Path) -> None:
    """Redirect missing stdio streams (e.g. under Windows pythonw.exe) to a rotating log file."""
    if sys.stdout is not None and sys.stderr is not None:
        return
    try:
        log_dir.mkdir(parents=True, exist_ok=True)
        stream: Any = _RotatingLogStream(log_dir / "tape-client.log")
    except OSError:
        stream = open(os.devnull, "w", encoding="utf-8")
    if sys.stdout is None:
        sys.stdout = stream
    if sys.stderr is None:
        sys.stderr = stream


def main() -> None:
    port = int(os.environ.get("PORT", "8777"))
    host = os.environ.get("HOST", "127.0.0.1")
    (DATA / "matches").mkdir(parents=True, exist_ok=True)
    _ensure_stdio(DATA)
    print(f"Tape Client on http://{host}:{port}", flush=True)
    try:
        http = ReplayServer((host, port), Handler)
    except OSError as err:
        if getattr(err, "errno", None) in (98, 48, 10048) or getattr(err, "winerror", None) == 10048:
            print(f"Tape Client is already running on http://{host}:{port}", flush=True)
            return
        raise
    with http:
        threading.Thread(target=queue_coaching_worker, daemon=True).start()
        if WINDOWS:
            try:
                JOBS.restore_recovery()
            except (OSError, ValueError, ApiError) as err:
                print(f"Could not restore replay recovery state: {err}", flush=True)
            threading.Thread(target=ReplayWatcher(JOBS).run, daemon=True).start()
        else:
            AIM.kick()
        threading.Thread(target=UPLOADS.run, args=(replay_files, JOBS.submit, games_running), daemon=True).start()
        http.serve_forever()


if __name__ == "__main__":
    args = sys.argv[1:]
    if args == ["--refresh-coaching"]:
        _ensure_stdio(DATA)
        refresh_coaching()
    elif args == ["--install-startup"]:
        import startup

        res = startup.install_startup(__file__)
        print(f"Installed Windows login auto-start ({res['name']}): {res['command']}")
    elif args == ["--uninstall-startup"]:
        import startup

        res = startup.uninstall_startup()
        print("Removed Windows login auto-start." if res["removed"] else "Windows login auto-start was not installed.")
    elif args == ["--startup-status"]:
        import startup

        res = startup.startup_status()
        print(f"Enabled: {res['command']}" if res["enabled"] else "Disabled")
    else:
        main()
