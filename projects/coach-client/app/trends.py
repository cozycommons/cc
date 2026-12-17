"""Long-term per-game progress trends across your competitive matches and imported replays."""

from __future__ import annotations

import math
from typing import Any

import coaching
import report

Json = dict[str, Any]

MAX_MATCH_POINTS = 40
TEAM_FULL_BLIND_S = 1.25
ENEMY_BLIND_S = 0.60


def _match_won(match: Json, my_team: str | None) -> bool | None:
    if not my_team:
        return None
    for tm in match.get("teams") or []:
        if tm.get("team_id") == my_team:
            if isinstance(tm.get("won"), bool):
                return tm["won"]
            r = tm.get("rounds") or {}
            if isinstance(r.get("won"), int) and isinstance(r.get("lost"), int):
                return r["won"] > r["lost"]
    return None


def _summarize_series(
    key: str,
    label: str,
    target: int,
    points: list[Json],
    *,
    note: str,
) -> Json:
    vals = [p["value"] for p in points if p.get("value") is not None]
    recent = vals[-3:] if len(vals) >= 3 else vals
    earlier = vals[:-3] if len(vals) > 3 else []
    cur = round(sum(recent) / len(recent)) if recent else None
    prev = round(sum(earlier) / len(earlier)) if earlier else None
    delta = (cur - prev) if (cur is not None and prev is not None) else None
    return {
        "key": key,
        "label": label,
        "unit": "%",
        "target": target,
        "current": cur,
        "delta": delta,
        "games": len(points),
        "note": note,
        "points": points,
    }


def build_trends(
    matches: list[Json],
    games: list[coaching.Game],
    mine: set[str],
) -> Json:
    """Compute chronological per-game series for your 4 solo coaching habits + overall duel win rate."""
    # 1. Overall duel win rate & rank trajectory across up to 40 competitive matches
    comp_matches = [m for m in matches if len(m.get("rounds") or []) > 12]
    comp_matches.sort(key=lambda m: (m.get("metadata") or {}).get("started_at") or "")
    comp_matches = comp_matches[-MAX_MATCH_POINTS:]

    duel_pts: list[Json] = []
    for m in comp_matches:
        me_p = next((p for p in m.get("players") or [] if p.get("puuid") in mine), None)
        if not me_p:
            continue
        st = me_p.get("stats") or {}
        kills = int(st.get("kills") or 0)
        deaths = int(st.get("deaths") or 0)
        tot = kills + deaths
        if tot <= 0:
            continue
        meta_m = m.get("metadata") or {}
        duel_pts.append({
            "match_id": meta_m.get("match_id", ""),
            "date": str(meta_m.get("started_at") or "")[:10],
            "map": (meta_m.get("map") or {}).get("name") or "?",
            "agent": (me_p.get("agent") or {}).get("name") or "?",
            "rank": (me_p.get("tier") or {}).get("name") or "",
            "won": _match_won(m, me_p.get("team_id")),
            "value": round(100 * kills / tot),
            "n": tot,
        })

    # 2. Per-replay solo micro + macro habit series (chronological oldest -> newest)
    ordered_games = sorted(games, key=lambda g: g.date)[-MAX_MATCH_POINTS:]
    far_pts: list[Json] = []
    stop_pts: list[Json] = []
    trade_pts: list[Json] = []
    flash_pts: list[Json] = []

    for g in ordered_games:
        my_team = g.team.get(g.me)
        agent = ((g.doc.get("players") or {}).get(g.me) or {}).get("agent") or "?"
        base = {
            "match_id": g.id,
            "date": g.date[:10],
            "map": g.doc.get("map") or "?",
            "agent": agent,
            "won": _match_won(g.match, my_team),
        }

        # Far bursts <= 5 past 20 m (Vandal / Phantom)
        firsts_vp = coaching._rifle_firsts(g, include_guardian=False)
        far_me = [b for b in firsts_vp if b.player == g.me and b.m >= coaching.FAR_BURST_M]
        if far_me:
            ok = sum(1 for b in far_me if b.length <= coaching.SHORT_BURST)
            far_pts.append({**base, "value": round(100 * ok / len(far_me)), "n": len(far_me)})

        # Stopped on bullet #1 (Vandal / Phantom / Guardian >= 5 m)
        firsts_all = coaching._rifle_firsts(g, include_guardian=True)
        stop_me = [b for b in firsts_all if b.player == g.me and b.m >= coaching.STILL_SHOT_MIN_M]
        if stop_me:
            ok = sum(1 for b in stop_me if not b.moving)
            stop_pts.append({**base, "value": round(100 * ok / len(stop_me)), "n": len(stop_me)})

        # Tradeable deaths when up a man (<= 12 m or traded within 4 s)
        tracks = g.doc.get("tracks") or {}
        rounds_meta = g.doc.get("rounds") or []
        adv_checks: list[bool] = []
        for rid, raw_ks in g.kills.items():
            if rid >= len(rounds_meta):
                continue
            ks = sorted(raw_ks)
            dead: set[str] = set()
            for t_ms, killer, victim in ks:
                if victim not in g.team or killer not in g.team or g.team[victim] == g.team[killer]:
                    dead.add(victim)
                    continue
                if victim == g.me:
                    v_team = g.team[victim]
                    mates_alive = [p for p, tm in g.team.items() if tm == v_team and p != victim and p not in dead]
                    enemies_alive = [p for p, tm in g.team.items() if tm != v_team and p not in dead]
                    if mates_alive and (len(mates_alive) + 1) > len(enemies_alive):
                        traded = any(kt >= t_ms and kt - t_ms <= coaching.TRADE_MS and kv == killer for kt, _, kv in ks)
                        vpos = report.sample_at(tracks.get(victim, []), t_ms)
                        nearest_m = math.inf
                        if vpos is not None:
                            for mp in mates_alive:
                                mpos = report.sample_at(tracks.get(mp, []), t_ms)
                                if mpos is not None:
                                    nearest_m = min(nearest_m, math.dist(vpos[1:3], mpos[1:3]) / 100.0)
                        adv_checks.append(traded or nearest_m <= coaching.TRADE_M)
                dead.add(victim)
        if adv_checks:
            trade_pts.append({**base, "value": round(100 * sum(adv_checks) / len(adv_checks)), "n": len(adv_checks)})

        # Clean flashes (blinded >= 1 enemy without full-blinding a teammate)
        my_flashes = [f for f in g.doc.get("flashes") or [] if f.get("puuid") == g.me]
        if my_flashes:
            clean = 0
            for f in my_flashes:
                hits = f.get("hits") or []
                enemy_hit = any(g.team.get(h.get("puuid")) != my_team and float(h.get("seconds") or 0) >= ENEMY_BLIND_S for h in hits)
                team_full = any(g.team.get(h.get("puuid")) == my_team and h.get("puuid") != g.me and float(h.get("seconds") or 0) >= TEAM_FULL_BLIND_S for h in hits)
                if enemy_hit and not team_full:
                    clean += 1
            flash_pts.append({**base, "value": round(100 * clean / len(my_flashes)), "n": len(my_flashes)})

    return {
        "matches_total": len(duel_pts),
        "replays_total": len(ordered_games),
        "series": [
            _summarize_series("far_bursts", "Far bursts ≤5 (>20 m)", 69, far_pts, note="Target: 69% lobby median"),
            _summarize_series("stopped_shot1", "Stopped on shot 1", 78, stop_pts, note="Vandal, Phantom, and Guardian"),
            _summarize_series("tradeable_up", "Tradeable up a man", 50, trade_pts, note="Within 12 m or traded in 4 s"),
            _summarize_series("flash_clean", "Clean enemy flashes", 35, flash_pts, note="Blinds enemy with 0 full team-blinds"),
            _summarize_series("duel_win", "Overall duel win rate", 50, duel_pts, note="Kills / (kills + deaths) across ranked games"),
        ],
    }
