"""What the match corpus can actually see at a site fight or a KAY/O assist."""

from __future__ import annotations

import gzip
import json
import math
from collections import defaultdict
from pathlib import Path
from statistics import median
from typing import Any

import meta
from coach import KAYO, attackers_by_round

Json = dict[str, Any]
IMMORTAL = 24


def median_of(values) -> float | None:
    rows = [v for v in values if v is not None]
    return median(rows) if rows else None


def kill_site(kill: Json, callouts: list[tuple[str, float, float]]) -> str | None:
    """The site where the victim died, regardless of which team got the kill."""
    at = kill.get("location")
    name = meta.nearest(callouts, at) if at and callouts else ""
    return name.removesuffix(" Site") if name.endswith(" Site") else None


def site_kills(match: Json, callouts: list[tuple[str, float, float]]) -> list[tuple[Json, str, set[str]]]:
    """First opposing-team kill on each site, with the prior casualties."""
    teams = {p["puuid"]: p["team_id"] for p in match["players"]}
    dead: dict[int, set[str]] = defaultdict(set)
    seen = set()
    rows = []
    for kill in sorted(match.get("kills") or [], key=lambda k: (k["round"], k.get("time_in_round_in_ms") or 0)):
        rid, t = kill["round"], kill.get("time_in_round_in_ms")
        killer, victim = kill["killer"]["puuid"], kill["victim"]["puuid"]
        site = kill_site(kill, callouts)
        if (site and (rid, site) not in seen and t is not None
            and killer in teams and victim in teams and teams[killer] != teams[victim]):
            seen.add((rid, site))
            rows.append((kill, site, dead[rid].copy()))
        dead[rid].add(victim)
    return rows


def site_contacts(match: Json, callouts: list[tuple[str, float, float]]) -> list[Json]:
    """The attacking participant at the first kill on each site, win or lose.

    The killer/victim are still alive at this snapshot. Earlier casualties are
    excluded. This is the first observable contact on site, not the entry step.
    """
    attackers = attackers_by_round(match)
    teams = {p["puuid"]: p["team_id"] for p in match["players"]}
    rows = []
    for kill, site, before in site_kills(match, callouts):
        rid, t = kill["round"], kill.get("time_in_round_in_ms")
        killer, victim = kill["killer"]["puuid"], kill["victim"]["puuid"]
        att = attackers.get(rid)
        if not att:
            continue
        positions = {p["player"]["puuid"]: p["location"] for p in kill.get("player_locations") or []
                     if p.get("player") and p.get("location")}
        player = killer if teams[killer] == att else victim
        at = positions.get(killer) if player == killer else kill.get("location")
        if not at:
            continue
        nearest = min((math.hypot(pos["x"] - at["x"], pos["y"] - at["y"]) / 100
                       for p, pos in positions.items()
                       if p != player and p not in before and teams.get(p) == att), default=None)
        rows.append({"player": player, "round": rid + 1, "site": site + " Site", "t": t / 1000, "nearest": nearest})
    return rows


def site_sample(rows: list[Json]) -> Json:
    return {key: median_of(r[key] for r in rows) for key in ("nearest", "t")}


def utility(match: Json, player: Json) -> Json:
    """Per-round rates. No-damage assists are a proxy, never a cast-to-kill timestamp."""
    kills, rounds = match.get("kills") or [], match.get("rounds") or []
    casts = player.get("ability_casts") or {}
    count = len(rounds)
    flash = casts.get("ability1", casts.get("ability_1"))
    knife = casts.get("ability2", casts.get("ability_2"))
    counts = {"flash": flash, "knife": knife, "assist": None}
    if not count:
        return {k: None for k in counts}
    me, team = player["puuid"], player["team_id"]
    by_round = {r["id"]: next((s.get("damage_events") for s in r.get("stats") or []
                               if s["player"]["puuid"] == me), None) for r in rounds}
    if all(k.get("assistants") is not None for k in kills) and all(v is not None for v in by_round.values()):
        damaged = {rid: {(e.get("player") or {}).get("puuid") or e.get("puuid")
                         for e in events if (e.get("damage") or 0) > 0} for rid, events in by_round.items()}
        counts["assist"] = sum(
            1 for k in kills
            if k["killer"].get("team") == team and k["killer"]["puuid"] != me
            and k["victim"].get("team") != team and k["round"] in damaged
            and k["victim"]["puuid"] not in damaged[k["round"]]
            and any(a["puuid"] == me for a in k["assistants"])
        )
    return {k: v / count if v is not None else None for k, v in counts.items()}


class Corpus:
    """Cache only per-game reference samples. Atomic replacements invalidate just that file."""

    def __init__(self) -> None:
        self.files: dict[Path, tuple[int, str, Json, list[Json]]] = {}

    def read(self, root: Path, callouts: meta.Callouts) -> tuple[dict[str, list[Json]], list[Json]]:
        site: dict[str, list[Json]] = defaultdict(list)
        utils: list[Json] = []
        saved = {}
        for path in sorted(root.glob("*.json.gz")):
            try:
                stamp = path.stat().st_mtime_ns
                row = self.files.get(path)
                if not row or row[0] != stamp:
                    with gzip.open(path, "rt", encoding="utf-8") as stream:
                        match = json.load(stream)
                    mp = match["metadata"]["map"]["name"]
                    entries, kayo = {}, []
                    if (meta.lobby_tier(match) or 0) >= IMMORTAL:
                        if cs := callouts.get(mp):
                            entries = site_sample(site_contacts(match, cs))
                        kayo = [utility(match, p) for p in match["players"] if p["agent"]["name"] == KAYO]
                    row = (stamp, mp, entries, kayo)
            except (OSError, EOFError, ValueError, KeyError) as err:
                print(f"Could not read coaching reference {path.name}: {err}", flush=True)
                row = self.files.get(path)
                if not row:
                    continue
            saved[path] = row
            _, mp, entries, kayo = row
            if entries:
                site[mp].append(entries)
            if kayo:
                # A mirror match still gets one observation.
                utils.append({k: median_of(r[k] for r in kayo) for k in ("flash", "knife", "assist")})
        self.files = saved
        return dict(site), utils
