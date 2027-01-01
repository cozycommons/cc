"""Cross-match learning reels grouped by map for rapid-fire 3D film review."""

from __future__ import annotations

import math
from collections import Counter, defaultdict
from typing import Any

import coaching
import report

Json = dict[str, Any]

REEL_TITLES: dict[str, str] = {
    "far_sprays": "Far rifle sprays (>20 m)",
    "moving_shots": "Moving first shots",
    "untraded": "Untraded deaths up a man",
    "flashes": "Flashes to fix",
    "all": "Learning reel mix",
}

MAX_CLIPS = 12
TEAM_FULL_BLIND_S = 1.25


def _my_agent(g: coaching.Game) -> str:
    return ((g.doc.get("players") or {}).get(g.me) or {}).get("agent") or "Agent"


def _flash_label(kind_raw: str, agent: str) -> str:
    k = kind_raw.lower()
    if "kayo_flash" in k:
        return "KAY/O Right-click" if "underhand" in k else "KAY/O Left-click"
    if "phoenix_curveball" in k:
        if "left" in k:
            return "Phoenix Curveball (Left)"
        if "right" in k:
            return "Phoenix Curveball (Right)"
        return "Phoenix Curveball"
    if "skye" in k:
        return "Skye Bird"
    return f"{agent} flash"


def _positions_at(g: coaching.Game, rid: int, t_s: float, ids: list[str | None]) -> dict[str, list[float]]:
    rounds_meta = g.doc.get("rounds") or []
    if not 0 <= rid < len(rounds_meta):
        return {}
    when_ms = rounds_meta[rid]["buy_end"] + t_s * 1000.0
    tracks = g.doc.get("tracks") or {}
    out: dict[str, list[float]] = {}
    for pid in ids:
        if not pid or pid in out:
            continue
        row = report.sample_at(tracks.get(pid, []), when_ms)
        if row is not None:
            out[pid] = [row[1], row[2], row[3]]
    return out


def _nearest_living(g: coaching.Game, rid: int, t_ms: float, me_xy: tuple[float, float], *, allies: bool) -> tuple[str | None, float | None]:
    tracks = g.doc.get("tracks") or {}
    my_team = g.team.get(g.me)
    best_id: str | None = None
    best_m = math.inf
    for pid, tm in g.team.items():
        if pid == g.me:
            continue
        if allies and tm != my_team:
            continue
        if not allies and tm == my_team:
            continue
        if not g.alive(rid, pid, t_ms):
            continue
        row = report.sample_at(tracks.get(pid, []), t_ms)
        if row is None:
            continue
        dm = math.dist(me_xy, (row[1], row[2])) / 100.0
        if dm < best_m:
            best_m = dm
            best_id = pid
    return best_id, (round(best_m, 1) if best_id else None)


def _group_by_map(clips: list[Json], limit: int = MAX_CLIPS) -> list[Json]:
    """Keep top clips by severity, then group by map so 3D geometry stays resident across switches."""
    ranked = sorted(clips, key=lambda c: (-float(c.get("_score", 0.0)), c.get("map", ""), c.get("round", 0)))
    chosen = ranked[:limit]
    map_counts = Counter(c.get("map", "") for c in chosen)
    chosen.sort(key=lambda c: (-map_counts[c.get("map", "")], c.get("map", ""), c.get("match_id", ""), c.get("round", 0), c.get("t", 0.0)))
    for c in chosen:
        c.pop("_score", None)
    return chosen


def _far_spray_clips(games: list[coaching.Game]) -> list[Json]:
    clips: list[Json] = []
    for g in sorted(games, key=lambda x: x.date, reverse=True):
        firsts = coaching._rifle_firsts(g)
        rounds_meta = g.doc.get("rounds") or []
        seen_rounds: set[tuple[str, int]] = set()
        for b in sorted(firsts, key=lambda x: (-x.length, -x.m)):
            if b.player != g.me or b.m < coaching.FAR_BURST_M or b.length <= coaching.SHORT_BURST:
                continue
            t_ms = round(b.shot.t * 1000)
            rid = max((i for i, r in enumerate(rounds_meta) if r["start"] <= t_ms), default=0)
            if (g.id, rid) in seen_rounds:
                continue
            tir_s = round(max(0.0, (t_ms - rounds_meta[rid]["buy_end"]) / 1000.0), 2)
            me_row = report.sample_at((g.doc.get("tracks") or {}).get(g.me, []), t_ms)
            if me_row is None:
                continue
            enemy_id, enemy_m = _nearest_living(g, rid, t_ms, (me_row[1], me_row[2]), allies=False)
            mate_id, mate_m = _nearest_living(g, rid, t_ms, (me_row[1], me_row[2]), allies=True)
            pos = _positions_at(g, rid, tir_s, [g.me, enemy_id, mate_id])
            if g.me not in pos:
                continue
            seen_rounds.add((g.id, rid))
            wep = b.shot.weapon or "rifle"
            agent = _my_agent(g)
            map_name = g.doc["map"]
            clips.append({
                "match_id": g.id,
                "map": map_name,
                "agent": agent,
                "round": rid,
                "t": tir_s,
                "link_time": tir_s,
                "source": f"{map_name} · {agent} · Far spray",
                "category": "spray",
                "habit": "far_spray",
                "sentence": f"Fired a {b.length}-bullet {wep} spray at {round(b.m)} m (target: {coaching.SHORT_BURST} bullets or fewer).",
                "me": g.me,
                "mate": mate_id if mate_id in pos else None,
                "enemy": enemy_id if enemy_id in pos else None,
                "killer": None,
                "victim": None,
                "positions": pos,
                "distance_m": mate_m,
                "trade_m": coaching.TRADE_M,
                "_score": b.length * 10.0 + b.m,
            })
    return clips


def _moving_shot_clips(games: list[coaching.Game]) -> list[Json]:
    clips: list[Json] = []
    for g in sorted(games, key=lambda x: x.date, reverse=True):
        firsts = coaching._rifle_firsts(g, include_guardian=True)
        rounds_meta = g.doc.get("rounds") or []
        seen_rounds: set[tuple[str, int]] = set()
        for b in sorted(firsts, key=lambda x: (-x.shot.speed, -x.m)):
            if b.player != g.me or b.m < coaching.STILL_SHOT_MIN_M or not b.moving:
                continue
            t_ms = round(b.shot.t * 1000)
            rid = max((i for i, r in enumerate(rounds_meta) if r["start"] <= t_ms), default=0)
            if (g.id, rid) in seen_rounds:
                continue
            tir_s = round(max(0.0, (t_ms - rounds_meta[rid]["buy_end"]) / 1000.0), 2)
            me_row = report.sample_at((g.doc.get("tracks") or {}).get(g.me, []), t_ms)
            if me_row is None:
                continue
            enemy_id, _ = _nearest_living(g, rid, t_ms, (me_row[1], me_row[2]), allies=False)
            mate_id, mate_m = _nearest_living(g, rid, t_ms, (me_row[1], me_row[2]), allies=True)
            pos = _positions_at(g, rid, tir_s, [g.me, enemy_id, mate_id])
            if g.me not in pos:
                continue
            seen_rounds.add((g.id, rid))
            wep = b.shot.weapon or "rifle"
            agent = _my_agent(g)
            map_name = g.doc["map"]
            clips.append({
                "match_id": g.id,
                "map": map_name,
                "agent": agent,
                "round": rid,
                "t": tir_s,
                "link_time": tir_s,
                "source": f"{map_name} · {agent} · Moving shot 1",
                "category": "movement",
                "habit": "moving_shot",
                "sentence": f"Fired {wep} shot 1 while moving at {b.shot.speed:.1f} m/s ({round(b.m)} m fight).",
                "me": g.me,
                "mate": mate_id if mate_id in pos else None,
                "enemy": enemy_id if enemy_id in pos else None,
                "killer": None,
                "victim": None,
                "positions": pos,
                "distance_m": mate_m,
                "trade_m": coaching.TRADE_M,
                "_score": b.shot.speed * 10.0 + b.m,
            })
    return clips


def _untraded_clips(games: list[coaching.Game]) -> list[Json]:
    clips: list[Json] = []
    for g in sorted(games, key=lambda x: x.date, reverse=True):
        tracks = g.doc.get("tracks") or {}
        rounds_meta = g.doc.get("rounds") or []
        players = g.doc.get("players") or {}
        for rid, raw_ks in g.kills.items():
            if rid >= len(rounds_meta):
                continue
            ks = sorted(raw_ks)
            dead: set[str] = set()
            buy_end = rounds_meta[rid]["buy_end"]
            for t_ms, killer, victim in ks:
                if victim not in g.team or killer not in g.team or g.team[victim] == g.team[killer]:
                    dead.add(victim)
                    continue
                if victim == g.me:
                    v_team = g.team[victim]
                    mates_alive = [p for p, tm in g.team.items() if tm == v_team and p != victim and p not in dead]
                    enemies_alive = [p for p, tm in g.team.items() if tm != v_team and p not in dead]
                    man_adv = bool(mates_alive) and (len(mates_alive) + 1) > len(enemies_alive)
                    if man_adv:
                        traded = any(kt >= t_ms and kt - t_ms <= coaching.TRADE_MS and kv == killer for kt, _, kv in ks)
                        vpos = report.sample_at(tracks.get(victim, []), t_ms)
                        nearest_id: str | None = None
                        nearest_m = math.inf
                        if vpos is not None:
                            for mp in mates_alive:
                                mpos = report.sample_at(tracks.get(mp, []), t_ms)
                                if mpos is not None:
                                    dm = math.dist(vpos[1:3], mpos[1:3]) / 100.0
                                    if dm < nearest_m:
                                        nearest_m = dm
                                        nearest_id = mp
                        if not traded and nearest_m > coaching.TRADE_M:
                            tir_s = round(max(0.0, (t_ms - buy_end) / 1000.0), 2)
                            pos = _positions_at(g, rid, tir_s, [g.me, killer, nearest_id])
                            if g.me in pos:
                                k_agent = players.get(killer, {}).get("agent") or "enemy"
                                dist_txt = f"{nearest_m:.0f} m" if math.isfinite(nearest_m) else "across the map"
                                agent = _my_agent(g)
                                map_name = g.doc["map"]
                                clips.append({
                                    "match_id": g.id,
                                    "map": map_name,
                                    "agent": agent,
                                    "round": rid,
                                    "t": tir_s,
                                    "link_time": tir_s,
                                    "source": f"{map_name} · {agent} · Untraded up a man",
                                    "category": "untraded",
                                    "habit": "untraded",
                                    "sentence": f"Up {len(mates_alive) + 1}v{len(enemies_alive)}, {k_agent} killed you untraded with your nearest teammate {dist_txt} away.",
                                    "me": g.me,
                                    "mate": nearest_id if nearest_id in pos else None,
                                    "enemy": killer if killer in pos else None,
                                    "killer": killer if killer in pos else None,
                                    "victim": g.me,
                                    "positions": pos,
                                    "distance_m": round(nearest_m, 1) if math.isfinite(nearest_m) else None,
                                    "trade_m": coaching.TRADE_M,
                                    "_score": (nearest_m if math.isfinite(nearest_m) else 60.0) + (len(mates_alive) - len(enemies_alive)) * 10.0,
                                })
                dead.add(victim)
    return clips


def _flash_clips(games: list[coaching.Game]) -> list[Json]:
    clips: list[Json] = []
    for g in sorted(games, key=lambda x: x.date, reverse=True):
        rounds_meta = g.doc.get("rounds") or []
        my_team = g.team.get(g.me)
        players = g.doc.get("players") or {}
        seen_rounds: set[tuple[str, int]] = set()
        agent = _my_agent(g)
        map_name = g.doc["map"]
        for f in g.doc.get("flashes") or []:
            if f.get("puuid") != g.me:
                continue
            kind_raw = str(f.get("kind") or "")
            is_kayo = "kayo_flash" in kind_raw.lower()
            is_curve = "phoenix_curveball" in kind_raw.lower()
            path = f.get("path") or []
            pop = f.get("pop") or []
            # Allow Phoenix curveballs (synthesized in flash_grade when ticks are absent) and any flash with path+pop.
            if not is_curve and (len(path) < 2 or len(pop) < 4):
                continue
            t_ms = float(f.get("t", 0.0))
            rid = max((i for i, r in enumerate(rounds_meta) if r["start"] <= t_ms), default=0)
            if not 0 <= rid < len(rounds_meta) or (g.id, rid) in seen_rounds:
                continue
            hits = f.get("hits") or []
            enemy_hits = [h for h in hits if g.team.get(h.get("puuid")) != my_team and float(h.get("seconds") or 0.0) >= 0.6]
            team_full = [h for h in hits if g.team.get(h.get("puuid")) == my_team and h.get("puuid") != g.me and float(h.get("seconds") or 0.0) >= TEAM_FULL_BLIND_S]
            if enemy_hits and not team_full:
                continue
            tir_s = round(max(0.0, (t_ms - rounds_meta[rid]["buy_end"]) / 1000.0), 2)
            me_row = report.sample_at((g.doc.get("tracks") or {}).get(g.me, []), t_ms)
            if me_row is None:
                continue
            enemy_id, enemy_m = _nearest_living(g, rid, t_ms, (me_row[1], me_row[2]), allies=False)
            if enemy_m is None or enemy_m > 32.0:
                continue
            mate_id, mate_m = _nearest_living(g, rid, t_ms, (me_row[1], me_row[2]), allies=True)
            pos = _positions_at(g, rid, tir_s, [g.me, enemy_id, mate_id])
            if g.me not in pos:
                continue
            seen_rounds.add((g.id, rid))
            fl_label = _flash_label(kind_raw, agent)
            if team_full:
                who = ", ".join(players.get(h["puuid"], {}).get("agent", "teammate") for h in team_full[:2])
                sent = f"{fl_label} full-flashed {who} ({max(float(h.get('seconds') or 0) for h in team_full):.1f} s) with an enemy {round(enemy_m)} m away."
                score = 120.0 + len(team_full) * 20.0 - enemy_m + (15.0 if is_kayo else 0.0)
            else:
                sent = f"{fl_label} recorded no enemy blind of 0.6 s or longer. The closest enemy was {round(enemy_m)} m away."
                score = 80.0 - enemy_m + (15.0 if is_kayo else 0.0)
            clips.append({
                "match_id": g.id,
                "map": map_name,
                "agent": agent,
                "flash_kind": fl_label,
                "round": rid,
                "t": tir_s,
                "link_time": tir_s,
                "source": f"{map_name} · {fl_label}",
                "category": "flash",
                "habit": "flash",
                "sentence": sent,
                "me": g.me,
                "mate": mate_id if mate_id in pos else None,
                "enemy": enemy_id if enemy_id in pos else None,
                "killer": None,
                "victim": None,
                "positions": pos,
                "distance_m": mate_m,
                "trade_m": coaching.TRADE_M,
                "open_flashes": True,
                "_score": score,
            })
    return clips


def build_reel(games: list[coaching.Game], kind: str = "all", limit: int = MAX_CLIPS) -> Json:
    """Build a map-grouped cross-match learning reel for /watch3d?reel=<kind>."""
    k = kind if kind in REEL_TITLES else "all"
    if k == "far_sprays":
        raw = _far_spray_clips(games)
    elif k == "moving_shots":
        raw = _moving_shot_clips(games)
    elif k == "untraded":
        raw = _untraded_clips(games)
    elif k == "flashes":
        raw = _flash_clips(games)
    else:
        def top_bucket(items: list[Json], n: int) -> list[Json]:
            return sorted(items, key=lambda c: -float(c.get("_score", 0.0)))[:n]

        buckets = [
            top_bucket(_far_spray_clips(games), 3),
            top_bucket(_flash_clips(games), 3),
            top_bucket(_untraded_clips(games), 3),
            top_bucket(_moving_shot_clips(games), 3),
        ]
        raw = [c for b in buckets for c in b]
    clips = _group_by_map(raw, limit=limit)
    return {
        "kind": k,
        "title": REEL_TITLES[k],
        "moments": clips,
        "top": len(clips),
        "counts": reel_counts(games),
    }


def reel_counts(games: list[coaching.Game]) -> dict[str, int]:
    """Quick counts of available clips per learning reel."""
    fs = len(_far_spray_clips(games))
    ms = len(_moving_shot_clips(games))
    un = len(_untraded_clips(games))
    fl = len(_flash_clips(games))
    return {
        "far_sprays": min(fs, MAX_CLIPS),
        "moving_shots": min(ms, MAX_CLIPS),
        "untraded": min(un, MAX_CLIPS),
        "flashes": min(fl, MAX_CLIPS),
        "all": min(fs + ms + un + fl, MAX_CLIPS),
    }
