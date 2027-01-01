"""Per-map Attack and Defense default playbook backed by match history and saved Flash Lab throws."""

from __future__ import annotations

import math
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

import meta
from coach import attackers_by_round

Json = dict[str, Any]

DEFAULT_AGENTS = ("KAY/O", "Phoenix")


def _agent_match_stats(
    matches: list[Json],
    mine: set[str],
    map_name: str,
    callouts: meta.Callouts,
) -> Json:
    """Summarize your Attack/Defense round win rate and best callouts on `map_name`."""
    cs = callouts.get(map_name)
    att_w = att_n = def_w = def_n = 0
    # Track callout duel win rates on attack vs defense
    spot_kills: dict[str, Counter[str]] = {"attack": Counter(), "defense": Counter()}
    spot_deaths: dict[str, Counter[str]] = {"attack": Counter(), "defense": Counter()}
    agents_played: Counter[str] = Counter()

    for m in matches:
        if (m.get("metadata") or {}).get("map", {}).get("name") != map_name:
            continue
        rounds = m.get("rounds") or []
        if len(rounds) <= 12:
            continue
        me_p = next((p for p in m.get("players") or [] if p.get("puuid") in mine), None)
        if not me_p:
            continue
        me = me_p["puuid"]
        my_team = me_p.get("team_id")
        ag = (me_p.get("agent") or {}).get("name")
        if ag:
            agents_played[ag] += 1
        attackers = attackers_by_round(m)
        for rid, rnd in enumerate(rounds):
            won = rnd.get("winning_team") == my_team
            if attackers.get(rid) == my_team:
                att_n += 1
                if won:
                    att_w += 1
            elif attackers.get(rid) is not None:
                def_n += 1
                if won:
                    def_w += 1
        if cs:
            for k in m.get("kills") or []:
                rid = k.get("round")
                if rid is None:
                    continue
                side = "attack" if attackers.get(rid) == my_team else "defense"
                killer = (k.get("killer") or {}).get("puuid")
                victim = (k.get("victim") or {}).get("puuid")
                if killer == me:
                    kloc = next((pl.get("location") for pl in k.get("player_locations") or [] if (pl.get("player") or {}).get("puuid") == me), None)
                    spot = meta.nearest(cs, kloc) if kloc else None
                    if spot:
                        spot_kills[side][spot] += 1
                elif victim == me:
                    vloc = k.get("location")
                    spot = meta.nearest(cs, vloc) if vloc else None
                    if spot:
                        spot_deaths[side][spot] += 1

    def best_spot(side: str) -> tuple[str | None, str | None]:
        best_good = None
        best_score = -999.0
        best_bad = None
        worst_score = 999.0
        spots = set(spot_kills[side]) | set(spot_deaths[side])
        for sp in spots:
            k_n = spot_kills[side][sp]
            d_n = spot_deaths[side][sp]
            tot = k_n + d_n
            if tot < 2:
                continue
            wr = k_n / tot
            # Slight weight toward volume so 3-1 beats 1-0
            sc = wr * 100 + min(tot, 6) * 2
            if sc > best_score and wr >= 0.5:
                best_score = sc
                best_good = f"{sp} ({k_n}K-{d_n}D)"
            if (wr * 100 - min(tot, 6) * 2) < worst_score and wr < 0.45:
                worst_score = wr * 100 - min(tot, 6) * 2
                best_bad = f"{sp} ({k_n}K-{d_n}D)"
        return best_good, best_bad

    att_good, att_bad = best_spot("attack")
    def_good, def_bad = best_spot("defense")
    return {
        "att_win_pct": round(100 * att_w / att_n) if att_n else None,
        "att_rounds": att_n,
        "def_win_pct": round(100 * def_w / def_n) if def_n else None,
        "def_rounds": def_n,
        "att_best": att_good,
        "att_avoid": att_bad,
        "def_best": def_good,
        "def_avoid": def_bad,
        "agents_played": [ag for ag, _ in agents_played.most_common(4)],
    }


def _auto_defaults(map_name: str, agent: str, stats: Json, saved_throws: list[Json]) -> tuple[str, str]:
    """Generate grounded starter Attack & Defense 1-liners from your real match data and saved throws."""
    ag_l = agent.lower()
    throw_hint = f" Use saved throw: {saved_throws[0]['name']}." if saved_throws else ""
    if "phoenix" in ag_l:
        att_spot = f"Work {stats['att_best']} first." if stats.get("att_best") else f"Take close space on {map_name} with a teammate."
        def_spot = f"Anchor {stats['def_best']}." if stats.get("def_best") else "Hold a close corner with Curveball ready."
        attack = f"{att_spot} Curveball tight around the edge and swing immediately with your team."
        defense = f"{def_spot} Curveball off first contact, take 1 pick, and fall back to stay tradeable."
    else:
        att_spot = f"Default toward {stats['att_best']}." if stats.get("att_best") else f"Throw opening knife for info on {map_name}, then stay within 12 m of your entry."
        def_spot = f"Hold {stats['def_best']}." if stats.get("def_best") else "Delay the main choke with knife + molly before taking a gunfight."
        attack = f"{att_spot} Right-click pop-flash behind teammates so you blind enemies with 0 team-flashes.{throw_hint}"
        defense = f"{def_spot} Keep Guardian / rifle bursts to 5 bullets past 20 m and reposition after shot 1."
    return attack, defense


def build_playbook(
    map_name: str,
    agent: str,
    matches: list[Json],
    mine: set[str],
    callouts: meta.Callouts,
    saved_playbooks: Json,
    saved_flashes: list[Json],
) -> Json:
    """Return the active Attack/Defense default playbook for (map_name, agent)."""
    stats = _agent_match_stats(matches, mine, map_name, callouts)
    agents: list[str] = list(DEFAULT_AGENTS)
    for ag in stats.get("agents_played") or []:
        if ag not in agents:
            agents.append(ag)
    active_agent = agent if agent else (stats["agents_played"][0] if stats.get("agents_played") else "KAY/O")
    if active_agent not in agents:
        agents.append(active_agent)

    map_throws = [t for t in (saved_flashes or []) if t.get("map") == map_name]
    auto_att, auto_def = _auto_defaults(map_name, active_agent, stats, map_throws)

    custom = ((saved_playbooks or {}).get(map_name) or {}).get(active_agent) or {}
    attack = str(custom.get("attack") or "").strip() or auto_att
    defense = str(custom.get("defense") or "").strip() or auto_def
    is_custom = bool(str(custom.get("attack") or "").strip() or str(custom.get("defense") or "").strip())

    return {
        "map": map_name,
        "agent": active_agent,
        "agents": agents,
        "attack": attack,
        "defense": defense,
        "auto_attack": auto_att,
        "auto_defense": auto_def,
        "is_custom": is_custom,
        "saved_throws": map_throws[:6],
        "stats": stats,
    }
