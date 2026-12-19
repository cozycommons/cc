from __future__ import annotations

import bisect
import math
import statistics
from collections import defaultdict
from concurrent.futures import ProcessPoolExecutor, TimeoutError as FutureTimeout
from concurrent.futures.process import BrokenProcessPool
from pathlib import Path
import threading
from dataclasses import dataclass
from typing import Any, Literal

from . import flash_sim

EYE_Z_CM = 76.0
LOOK_BACK_MS = 3000
SIGHT_STEP_MS = 40
COARSE_STEP_MS = 160
SCREEN_HALF_FOV_DEG = 51.0
MAX_GAP_MS = 250
RUN_M_S = 4.5
ACCURATE_M_S = 1.35
REVERSAL_MIN_DEG = 0.15
ISOLATED_TIMEOUT_S = 120

Better = Literal["lower", "higher", "zero"]


@dataclass(frozen=True)
class Metric:
    key: str
    label: str
    unit: str
    better: Better
    domain: tuple[float, float]
    fix: str


METRICS: tuple[Metric, ...] = (
    Metric("peek_speed", "Speed when the enemy appears", "m/s", "lower", (0.0, 7.0), "Slow to a walk as you reach the angle."),
    Metric("h", "Crosshair off sideways at first sight", "°", "lower", (0.0, 25.0), "Before you swing, put your crosshair on the edge where a head will appear."),
    Metric("v", "Crosshair height at first sight", "°", "zero", (-4.0, 2.0), "Walk the next corner with your crosshair at head height, not on the floor."),
    Metric("react", "First sight to first shot", "ms", "lower", (0.0, 800.0), "Pre-aim the angle so the first shot needs no flick."),
    Metric("reversals", "Aim corrections before the shot", "", "lower", (0.0, 4.0), "One movement to the head, then shoot. Don't correct twice."),
    Metric("first_err", "First shot off the head", "°", "lower", (0.0, 6.0), "Stop fully and make the first bullet the head."),
    Metric("track", "Later shots off the head", "°", "lower", (0.0, 6.0), "After the first shot, pull down with the recoil and stay on the head."),
    Metric("first_speed", "Speed at your first shot", "m/s", "lower", (0.0, 3.0), "Stop before you fire."),
    Metric("kill_time", "First shot to kill", "ms", "lower", (0.0, 1000.0), "When the first shot hits the body, fire the next one straight away."),
)


HEAD_HEIGHT_DEG = 1.0
LARGE_OFFSET_DEG = 3.0
OFF_HEAD_HEIGHT_TAG = "off_head_height"


@dataclass(frozen=True)
class Rate:
    key: str
    label: str
    fix: str
    reel: str | None = None


RATES: tuple[Rate, ...] = (
    Rate(
        "head_height",
        "Crosshair at head height when they appear",
        "Walk the next corner with your crosshair at head height, not on the floor.",
        OFF_HEAD_HEIGHT_TAG,
    ),
    Rate("first_head", "First shot hits the head", "Stop fully and make the first bullet the head.", "missed_first_head"),
)


Row = list[float]
Track = tuple[list[Row], list[float]]


def _interp(track: Track, t: float) -> Row | None:
    rows, ts = track
    i = bisect.bisect_left(ts, t)
    if i == 0 or i >= len(rows):
        return None
    a, b = rows[i - 1], rows[i]
    if b[0] - a[0] > MAX_GAP_MS or len(a) < 7 or len(b) < 7:
        return None
    w = (t - a[0]) / ((b[0] - a[0]) or 1)
    dyaw = _wrap(b[4] - a[4])
    return [t, *(a[j] + w * (b[j] - a[j]) for j in (1, 2, 3)), a[4] + w * dyaw, a[5] + w * (b[5] - a[5]), a[6] + w * (b[6] - a[6])]


def _wrap(deg: float) -> float:
    return (deg + 180.0) % 360.0 - 180.0


def _aim_error(yaw: float, pitch: float, me: Row, foe: Row) -> tuple[float, float]:
    dx, dy, dz = foe[1] - me[1], foe[2] - me[2], foe[3] - me[3]
    need_yaw = math.degrees(math.atan2(dy, dx))
    need_pitch = math.degrees(math.atan2(dz, math.hypot(dx, dy)))
    return _wrap(yaw - need_yaw), pitch - need_pitch


def _eye(r: Row) -> tuple[float, float, float]:
    return (r[1] / 100.0, r[2] / 100.0, (r[3] + EYE_Z_CM) / 100.0)


def _shot_error(shot: dict[str, Any], me: Row, foe: Row) -> float:
    yaw = float(shot.get("view_yaw", shot.get("yaw")) or 0.0)
    pitch = float(shot.get("view_pitch", shot.get("pitch")) or 0.0)
    return math.hypot(*_aim_error(yaw, pitch, me, foe))


def _duel_side(
    mesh: flash_sim.CollisionMesh,
    me: Track,
    foe: Track,
    shots: list[dict[str, Any]],
    t_kill: int,
    won: bool,
    hits: dict[int, str] | None = None,
    min_ms: int | None = None,
) -> dict[str, float] | None:
    def seen(ms: int) -> tuple[Row, float, float] | None:
        a, b = _interp(me, ms), _interp(foe, ms)
        if not a or not b:
            return None
        h, v = _aim_error(a[4], a[5], a, b)
        if abs(h) <= SCREEN_HALF_FOV_DEG and mesh.has_los(_eye(a), _eye(b)):
            return a, h, v
        return None

    start_ms = t_kill - LOOK_BACK_MS
    if min_ms is not None and min_ms > start_ms:
        start_ms = min(min_ms, t_kill)
    lo = start_ms
    hit = None
    for ms in range(start_ms, t_kill + 1, COARSE_STEP_MS):
        hit = seen(ms)
        if hit:
            hi = ms
            break
        lo = ms
    if hit is None:
        return None
    while hi - lo > SIGHT_STEP_MS:
        mid = (lo + hi) // 2
        found = seen(mid)
        if found:
            hi, hit = mid, found
        else:
            lo = mid
    t_sight = hi
    a0, h0, v0 = hit
    row: dict[str, float] = {
        "won": float(won), "h": abs(h0), "v": v0, "sight_v": v0,
        "peek_speed": a0[6] / 100.0, "head_height": float(abs(v0) <= HEAD_HEIGHT_DEG),
        "t_sight": float(t_sight),
    }
    elevation = a0[5] - v0
    if (
        abs(v0) >= LARGE_OFFSET_DEG
        and abs(a0[5]) <= LARGE_OFFSET_DEG
        and elevation * v0 < 0
        and abs(elevation) >= abs(v0) / 2
    ):
        row["elevation"] = elevation
        del row["head_height"]
        del row["v"]
    fired = [s for s in shots if t_sight - 200 <= int(s["t"]) <= t_kill]
    if not fired:
        return row
    first = fired[0]
    t_first = int(first["t"])
    post_sight = [s for s in fired if int(s["t"]) >= t_sight]
    if post_sight:
        row["react"] = float(int(post_sight[0]["t"]) - t_sight)
    row["first_head"] = float((hits or {}).get(t_first) == "head")
    a1, b1 = _interp(me, t_first), _interp(foe, t_first)
    if a1 and b1:
        row["first_err"] = _shot_error(first, a1, b1)
        row["first_speed"] = float(first.get("speed") or 0.0) / 100.0
        if math.hypot(h0, v0) > 2.0 and t_first - t_sight > 50:
            row["reversals"] = float(_reversals(me, t_sight, t_first))
    later = []
    for s in fired[1:]:
        a2, b2 = _interp(me, int(s["t"])), _interp(foe, int(s["t"]))
        if a2 and b2:
            later.append(_shot_error(s, a2, b2))
    if len(later) >= 2:
        row["track"] = statistics.median(later)
    if won:
        row["kill_time"] = float(t_kill - t_first)
    return row


def tag_off_head_height(fights: list[dict[str, Any]], sightings: list[dict[str, float]]) -> None:
    by_time = {int(s["t"]): s for s in sightings}
    for fight in fights:
        seen = by_time.get(int(fight.get("t_ms") or 0))
        if seen is None:
            continue
        metrics = fight.setdefault("metrics_json", {})
        metrics["sight_v_deg"] = seen["v"]
        metrics["sight_in_round_ms"] = metrics.get("t_in_round_ms", 0) - int(seen["t"] - seen["t_sight"])
        if "elevation" in seen:
            metrics["height_difference"] = "above you" if seen["elevation"] > 0 else "below you"
        if abs(seen["v"]) > HEAD_HEIGHT_DEG:
            fight.setdefault("reel_tags", []).append(OFF_HEAD_HEIGHT_TAG)
        if seen.get("first_head") == 0:
            fight.setdefault("reel_tags", []).append("missed_first_head")
        metrics["duel"] = {m.key: round(seen[m.key], 2) for m in METRICS if m.key in seen}


def _reversals(me: Track, start: int, end: int) -> int:
    count = 0
    last_sign: bool | None = None
    prev = _interp(me, start)
    for ms in range(start + SIGHT_STEP_MS, end + 1, SIGHT_STEP_MS):
        cur = _interp(me, ms)
        if not cur or not prev:
            prev = cur
            continue
        dy = _wrap(cur[4] - prev[4])
        if abs(dy) > REVERSAL_MIN_DEG:
            sign = dy > 0
            if last_sign is not None and sign != last_sign:
                count += 1
            last_sign = sign
        prev = cur
    return count


def _quartiles(xs: list[float]) -> list[float]:
    s = sorted(xs)
    return [s[int(len(s) * f)] for f in (0.25, 0.5, 0.75)]


def _rank_test(you: list[float], lobby: list[float]) -> float | None:
    n1, n2 = len(you), len(lobby)
    if n1 < 3 or n2 < 3:
        return None
    tagged = sorted([(v, 0) for v in you] + [(v, 1) for v in lobby])
    rank_sum = 0.0
    ties = 0
    i = 0
    while i < len(tagged):
        j = i
        while j < len(tagged) and tagged[j][0] == tagged[i][0]:
            j += 1
        mid = (i + j + 1) / 2
        ties += (j - i) ** 3 - (j - i)
        rank_sum += mid * sum(1 for k in range(i, j) if tagged[k][1] == 0)
        i = j
    n = n1 + n2
    u = rank_sum - n1 * (n1 + 1) / 2
    sd = math.sqrt(n1 * n2 / 12 * ((n + 1) - ties / (n * (n - 1))))
    if sd == 0:
        return 1.0
    diff = max(0.0, abs(u - n1 * n2 / 2) - 0.5)
    return math.erfc(diff / sd / math.sqrt(2))


def _fisher(k1: int, n1: int, k2: int, n2: int) -> float:
    if n1 <= 0 or n2 <= 0 or not (0 <= k1 <= n1) or not (0 <= k2 <= n2):
        return 1.0
    k = k1 + k2
    n = n1 + n2
    lg = math.lgamma
    log_denom = lg(n + 1) - lg(k + 1) - lg(n - k + 1)

    def _log_num(x: int) -> float:
        y = k - x
        return (
            lg(n1 + 1) - lg(x + 1) - lg(n1 - x + 1)
            + lg(n2 + 1) - lg(y + 1) - lg(n2 - y + 1)
        )

    obs = _log_num(k1)
    tol = obs + 1e-12
    lo = max(0, k - n2)
    hi = min(k, n1)
    total = sum(math.exp(ln - log_denom) for x in range(lo, hi + 1) if (ln := _log_num(x)) <= tol)
    return min(1.0, max(0.0, total))


def evidence_label(p: float | None) -> str:
    if p is None:
        return "early call"
    return "solid" if p < 0.05 else "leaning" if p < 0.25 else "early call"


def _movement(tracks: dict[str, Track], rounds: list[dict[str, Any]], who: set[str]) -> dict[str, float]:
    starts = [int(r.get("start") or 0) for r in rounds]
    run = walk = still = 0.0
    for pid in who:
        rows, _ = tracks[pid]
        for a, b in zip(rows, rows[1:]):
            dt = b[0] - a[0]
            if dt > MAX_GAP_MS or len(a) < 7:
                continue
            ri = bisect.bisect_right(starts, a[0]) - 1
            if ri < 0 or a[0] < int(rounds[ri].get("buy_end") or 0):
                continue
            speed = a[6] / 100.0
            if speed > RUN_M_S:
                run += dt
            elif speed > ACCURATE_M_S:
                walk += dt
            else:
                still += dt
    total = run + walk + still
    if not total:
        return {}
    return {"run": round(run / total, 3), "walk": round(walk / total, 3), "still": round(still / total, 3)}


def duel_mechanics(doc: dict[str, Any], mesh: flash_sim.CollisionMesh, focus_puuid: str) -> dict[str, Any] | None:
    players = doc.get("players") or {}
    team = {pid: str((info or {}).get("team") or "") for pid, info in players.items()}
    tracks: dict[str, Track] = {
        pid: (rows, [float(r[0]) for r in rows]) for pid, rows in (doc.get("tracks") or {}).items() if rows
    }
    if focus_puuid not in tracks:
        return None
    shots: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for s in doc.get("shots") or []:
        if isinstance(s, dict) and s.get("puuid"):
            shots[str(s["puuid"])].append(s)
    parts: dict[tuple[str, str], dict[int, str]] = defaultdict(dict)
    for ev in doc.get("damage") or []:
        if isinstance(ev, dict) and ev.get("puuid") and ev.get("victim"):
            parts[(str(ev["puuid"]), str(ev["victim"]))].setdefault(int(ev.get("t") or 0), str(ev.get("part") or "body"))
    you: list[dict[str, float]] = []
    lobby: list[dict[str, float]] = []
    sightings: list[dict[str, float]] = []
    rounds_list = doc.get("rounds") if isinstance(doc.get("rounds"), list) else []
    round_starts = [int((r or {}).get("start") or 0) for r in rounds_list]
    for ev in doc.get("damage") or []:
        if not isinstance(ev, dict) or not ev.get("killed"):
            continue
        killer, victim, t = str(ev.get("puuid") or ""), str(ev.get("victim") or ""), int(ev.get("t") or 0)
        if not killer or not victim or team.get(killer) == team.get(victim) or killer not in tracks or victim not in tracks:
            continue
        r_idx = ev.get("round")
        if not isinstance(r_idx, int) and round_starts:
            r_idx = bisect.bisect_right(round_starts, t) - 1
        buy_end: int | None = None
        if isinstance(r_idx, int) and 0 <= r_idx < len(rounds_list):
            r_obj = rounds_list[r_idx] or {}
            be = r_obj.get("buy_end")
            if isinstance(be, (int, float)):
                buy_end = int(be)
        for who, foe in ((killer, victim), (victim, killer)):
            row = _duel_side(mesh, tracks[who], tracks[foe], shots[who], t, who == killer, parts[(who, foe)], min_ms=buy_end)
            if row is not None:
                (you if who == focus_puuid else lobby).append(row)
                if who == focus_puuid:
                    sightings.append({**row, "t": float(t), "v": round(row["sight_v"], 2)})
    if not you or not lobby:
        return None
    metrics = []
    for m in METRICS:
        ys = [r[m.key] for r in you if m.key in r]
        ls = [r[m.key] for r in lobby if m.key in r]
        if not ys or len(ls) < 3:
            continue
        p = _rank_test(ys, ls)
        metrics.append({
            "key": m.key, "label": m.label, "unit": m.unit, "better": m.better, "domain": list(m.domain), "fix": m.fix,
            "you": round(statistics.median(ys), 2), "lobby": [round(x, 2) for x in _quartiles(ls)],
            "n": len(ys), "lobby_n": len(ls), "p": None if p is None else round(p, 4), "evidence": evidence_label(p),
        })
    rates = []
    for r in RATES:
        ys = [x[r.key] for x in you if r.key in x]
        ls = [x[r.key] for x in lobby if r.key in x]
        if not ys or not ls:
            continue
        k_you, k_lobby = int(sum(ys)), int(sum(ls))
        p = _fisher(k_you, len(ys), k_lobby, len(ls))
        rates.append({
            "key": r.key, "label": r.label, "fix": r.fix, "you": [k_you, len(ys)], "lobby": [k_lobby, len(ls)],
            "p": round(p, 4), "evidence": evidence_label(p),
        })
    height_shots = {}
    for name, value in (("on", 1), ("off", 0)):
        shots_at_height = [r for r in you + lobby if r.get("head_height") == value and "first_head" in r]
        height_shots[name] = [int(sum(r["first_head"] for r in shots_at_height)), len(shots_at_height)]
    won_you = int(sum(r["won"] for r in you))
    won_lobby = int(sum(r["won"] for r in lobby))
    p_won = _fisher(won_you, len(you), won_lobby, len(lobby))
    others = {pid for pid in tracks if pid != focus_puuid}
    return {
        "metrics": metrics,
        "rates": rates,
        "sightings": sightings,
        "height_shots": height_shots,
        "duels": {"you": [won_you, len(you)], "lobby": [won_lobby, len(lobby)], "p": round(p_won, 4), "evidence": evidence_label(p_won)},
        "movement": {"you": _movement(tracks, doc.get("rounds") or [], {focus_puuid}), "lobby": _movement(tracks, doc.get("rounds") or [], others)},
    }


_POOL: ProcessPoolExecutor | None = None
_POOL_LOCK = threading.Lock()


def _mechanics_from_path(doc: dict[str, Any], collision_path: str, focus_puuid: str) -> dict[str, Any] | None:
    mesh = flash_sim.CollisionMesh.load(Path(collision_path))
    try:
        return duel_mechanics(doc, mesh, focus_puuid)
    finally:
        mesh.close()


def run_isolated(doc: dict[str, Any], collision_path: Path, focus_puuid: str) -> dict[str, Any] | None:
    global _POOL
    with _POOL_LOCK:
        if _POOL is None:
            _POOL = ProcessPoolExecutor(max_workers=1)
        pool = _POOL
    try:
        return pool.submit(_mechanics_from_path, doc, str(collision_path), focus_puuid).result(timeout=ISOLATED_TIMEOUT_S)
    except (FutureTimeout, BrokenProcessPool):
        with _POOL_LOCK:
            if _POOL is pool:
                _POOL = None
        pool.shutdown(wait=False, cancel_futures=True)
        return None
