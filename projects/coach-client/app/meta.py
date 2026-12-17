"""Meta baseline: how ranked lobbies play at every rank, and you against them.

Every player in every corpus match (data/meta/matches, built by meta_ingest.py)
is scored with the same definitions coach.py uses on you. A player's matches are
pooled before percentiles are taken, so "p25" means a quarter of players, not of
games. Players need a minimum sample per metric (Metric.min_den) to count.

Groups are keyed "<who>|<map or *>|<rank or *>": who is "all" or "kayo", and a
match's rank is its lobby's median competitive tier (Iron .. Radiant), which is
what "the meta at Gold" means: how Gold lobbies play.

Run: python3 meta.py   -> data/meta/baseline.json
"""

from __future__ import annotations

import datetime
import gzip
import json
import os
import statistics
import time
from collections import Counter, defaultdict
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from coach import FAR_FROM_TEAM, KAYO, LATE_ROTATE, LONG_RANGE, NEAR, TRADE_MS, Ctx, attackers_by_round, avenged, contexts, dist, loc, rounds_played

Json = dict[str, Any]
QUANTILES = [i / 20 for i in range(21)]  # stored at 5% steps; enough to place you within the distribution
MIN_GROUP_PLAYERS = 15  # below this a group is not shown or compared against
MIN_GROUP_MATCHES = 20  # ...nor with fewer matches: ten players from one lobby aren't ten samples
MAX_POINTS = 2000  # KAY/O kill/death points kept per map and rank
RANKS = ["Iron", "Bronze", "Silver", "Gold", "Platinum", "Diamond", "Ascendant", "Immortal", "Radiant"]


def rank_of_tier(tier_id: int | None) -> str | None:
    """Competitive tier id (3 = Iron 1 .. 27 = Radiant) to its rank name; None for unrated."""
    if not tier_id or tier_id < 3:
        return None
    return RANKS[min((tier_id - 3) // 3, len(RANKS) - 1)]


def lobby_tier(match: Json) -> float | None:
    """Median tier id of the rated players, or None when most of the lobby is unrated."""
    ids = [(p.get("tier") or {}).get("id") or 0 for p in match.get("players") or []]
    rated = [i for i in ids if i >= 3]
    return statistics.median(rated) if len(rated) >= 4 else None


def lobby_rank(match: Json) -> str | None:
    t = lobby_tier(match)
    return None if t is None else rank_of_tier(int(t))


@dataclass(frozen=True)
class Metric:
    key: str
    label: str
    num: str
    den: str
    higher_is_better: bool
    min_den: int  # a player needs this much sample before their rate counts
    finding: str | None = None  # coach.py finding this metric benchmarks
    # Zero-sum inside a lobby (every kill is someone's death, both teams share a rank), so its
    # median is the same at every rank by construction. It says how you do against your own
    # lobby, never what a higher rank does differently; the ladder's "what changes" skips it.
    lobby_relative: bool = False


METRICS = [
    Metric("first_death", "Die first in the round", "first_deaths", "rounds", False, 40, "opening_deaths", lobby_relative=True),
    Metric("first_kill", "Get the first kill", "first_kills", "rounds", True, 40, lobby_relative=True),
    Metric("kills_per_round", "Kills per round", "kills", "rounds", True, 40, lobby_relative=True),
    Metric("survival", "Survive the round", "survived", "rounds", True, 40, lobby_relative=True),
    Metric("traded_death", "Your deaths get traded", "traded_deaths", "deaths", True, 25),
    Metric("isolated_death", "Die >20 m from any teammate, untraded", "isolated_deaths", "deaths", False, 25, "isolated_deaths"),
    Metric("trade_rate", "Trade a teammate who dies within 15 m", "trades", "trade_chances", True, 15, "missed_trades"),
    Metric("long_range", "Win duels beyond 25 m", "long_wins", "long_duels", True, 10, "long_range_duels", lobby_relative=True),
    Metric("headshot", "Headshot share of hits", "hs", "hits", True, 150, "aim_height"),
    Metric("legshot", "Legshot share of hits", "ls", "hits", False, 150, "aim_height"),
    Metric("far_at_plant", "On defense, >30 m from the spike when it lands", "far_at_plant", "alive_at_plant", False, 8, "late_rotations"),
    Metric("in_first_fight", "In the round's first fight", "in_first_fight", "rounds", True, 40),
    Metric("near_entry", "Within 15 m when a teammate dies first", "near_team_first_death", "team_first_deaths", True, 15),
]
BY_KEY = {m.key: m for m in METRICS}


def iter_corpus(root: Path) -> Iterator[Json]:
    for path in sorted((root / "matches").glob("*.json.gz")):
        with gzip.open(path, "rt", encoding="utf-8") as f:
            yield json.load(f)


def player_contexts(match: Json) -> list[Ctx]:
    """The match from each of its ten players' point of view."""
    return [c for p in match.get("players") or [] for c in contexts([match], {p["puuid"]})]


# ---------- per-player counts ----------


def counts(ctx: Ctx) -> Counter[str]:
    """Raw numerators and denominators for every Metric, for one player in one match."""
    c: Counter[str] = Counter()
    rounds = rounds_played(ctx)
    c["rounds"] = len(rounds)
    firsts: dict[int, Json] = {}
    for k in ctx.kills:
        firsts.setdefault(k["round"], k)
    for rid in rounds:
        k = firsts.get(rid)
        if k:
            c["first_deaths"] += k["victim"]["puuid"] == ctx.puuid
            c["first_kills"] += k["killer"]["puuid"] == ctx.puuid
            c["in_first_fight"] += ctx.puuid in (k["killer"]["puuid"], k["victim"]["puuid"])
            # A teammate died first: were you close enough (NEAR) to trade the entry?
            if k["victim"]["puuid"] in ctx.team and k["victim"]["puuid"] != ctx.puuid:
                me = loc(k, ctx.puuid)
                if me is not None:
                    c["team_first_deaths"] += 1
                    c["near_team_first_death"] += dist(me["location"], k["location"]) <= NEAR
    died_in: set[int] = set()
    for k in ctx.kills:
        killer, victim = k["killer"]["puuid"], k["victim"]["puuid"]
        if killer == ctx.puuid and victim in ctx.enemies:
            c["kills"] += 1
        if victim == ctx.puuid:
            died_in.add(k["round"])
            c["deaths"] += 1
            if avenged(ctx, k):
                c["traded_deaths"] += 1
            else:
                mates = [
                    dist(pl["location"], k["location"])
                    for pl in k.get("player_locations") or []
                    if pl["player"]["puuid"] in ctx.team and pl["player"]["puuid"] != ctx.puuid
                ]
                c["isolated_deaths"] += not mates or min(mates) > FAR_FROM_TEAM
        elif victim in ctx.team:
            me = loc(k, ctx.puuid)
            if me is not None and dist(me["location"], k["location"]) <= NEAR:
                c["trade_chances"] += 1
                c["trades"] += avenged(ctx, k)
        # duels beyond LONG_RANGE between me and an enemy (the victim's position is k["location"])
        if ctx.puuid in (killer, victim) and killer != victim:
            won = killer == ctx.puuid
            other = victim if won else killer
            if other in ctx.enemies:
                a = (loc(k, ctx.puuid) or {}).get("location") if won else k["location"]
                b = k["location"] if won else (loc(k, other) or {}).get("location")
                if a and b and dist(a, b) >= LONG_RANGE:
                    c["long_duels"] += 1
                    c["long_wins"] += won
    c["survived"] = len(set(rounds) - died_in)
    for r in ctx.match.get("rounds") or []:
        for s in r.get("stats") or []:
            if s["player"]["puuid"] == ctx.puuid:
                st = s.get("stats") or {}
                c["hs"] += st.get("headshots") or 0
                c["ls"] += st.get("legshots") or 0
                c["hits"] += (st.get("headshots") or 0) + (st.get("bodyshots") or 0) + (st.get("legshots") or 0)
        plant = r.get("plant")
        if plant and ctx.side(r["id"]) == "defense":
            me = next((pl for pl in plant.get("player_locations") or [] if pl["player"]["puuid"] == ctx.puuid), None)
            if me is not None:
                c["alive_at_plant"] += 1
                c["far_at_plant"] += dist(me["location"], plant["location"]) > LATE_ROTATE
    return c


def timings(ctx: Ctx) -> dict[str, list[float]]:
    """Seconds after barriers drop of your first fight in each round, by side."""
    out: dict[str, list[float]] = defaultdict(list)
    seen: set[int] = set()
    for k in ctx.kills:
        if k["round"] in seen or ctx.puuid not in (k["killer"]["puuid"], k["victim"]["puuid"]):
            continue
        seen.add(k["round"])
        side = ctx.side(k["round"])
        if side and k.get("time_in_round_in_ms") is not None:
            out[f"first_fight_{side}"].append(k["time_in_round_in_ms"] / 1000)
    return out


# What happened after a teammate died within NEAR of you. In Gold lobbies the round is won about 57%
# of the time when the death is traded and 38% when nobody trades; trading it yourself climbs from
# 13% of chances at Iron to 17% at Radiant. (Distance to the first fight, by contrast, was flat across
# ranks and didn't change round wins, which is why the home page leads with this instead.)
TRADE_KINDS = ("you", "team", "died", "none")  # you traded / a teammate traded / you died too / nobody traded


def trade_chances(ctx: Ctx) -> list[Json]:
    """Every teammate death within NEAR of you, and what followed within TRADE_MS."""
    out = []
    for k in ctx.kills:
        victim = k["victim"]["puuid"]
        if victim not in ctx.team or victim == ctx.puuid or k["killer"]["puuid"] not in ctx.enemies:
            continue
        me = loc(k, ctx.puuid)
        if me is None or dist(me["location"], k["location"]) > NEAR:
            continue
        t0 = k.get("time_in_round_in_ms") or 0
        after = [x for x in ctx.kills if x["round"] == k["round"] and x is not k and 0 <= (x.get("time_in_round_in_ms") or 0) - t0 <= TRADE_MS]
        trader = next((x["killer"]["puuid"] for x in after if x["victim"]["puuid"] == k["killer"]["puuid"] and x["killer"]["puuid"] in ctx.team), None)
        if trader is not None:
            kind = "you" if trader == ctx.puuid else "team"
        elif any(x["victim"]["puuid"] == ctx.puuid for x in after):
            kind = "died"
        else:
            kind = "none"
        killer_at = (loc(k, k["killer"]["puuid"]) or {}).get("location")
        out.append({"round": k["round"], "t_ms": t0, "kind": kind, "mate": victim, "killer": k["killer"]["puuid"],
                    "mate_at": k["location"], "me_at": me["location"], "d": round(dist(me["location"], k["location"]) / 100, 1),
                    "killer_d": killer_at and round(dist(me["location"], killer_at) / 100, 1)})
    return out


def team_plants(ctx: Ctx) -> dict[str, list[float]]:
    """Seconds after barriers drop of your team's plants, by site."""
    out: dict[str, list[float]] = defaultdict(list)
    for r in ctx.match.get("rounds") or []:
        plant = r.get("plant")
        if plant and plant.get("player") and plant["player"]["puuid"] in ctx.team and plant.get("round_time_in_ms") is not None:
            out[f"plant_{plant.get('site') or '?'}"].append(plant["round_time_in_ms"] / 1000)
    return out


def callout_name(c: Json) -> str:
    """valorant-api callout -> "B Long" (shared with server.py's minimap callouts)."""
    return f"{c['superRegionName']} {c['regionName']}".strip()


Callouts = dict[str, list[tuple[str, float, float]]]  # map name -> (callout, world x, world y)


def world_callouts(raw_maps: list[Json]) -> Callouts:
    return {
        m["displayName"]: [(callout_name(c), c["location"]["x"], c["location"]["y"]) for c in m.get("callouts") or []]
        for m in raw_maps
        if m.get("callouts")
    }


def nearest(callouts: list[tuple[str, float, float]], p: Json) -> str:
    return min(callouts, key=lambda c: (c[1] - p["x"]) ** 2 + (c[2] - p["y"]) ** 2)[0]


class Lane:
    """Every kill between an attacker standing in one callout and a defender in another."""

    def __init__(self) -> None:
        self.n = self.attacker_wins = 0
        self.seconds: list[float] = []
        self.att = [0.0, 0.0]  # summed attacker / defender world positions, for drawing the lane
        self.dfn = [0.0, 0.0]

    def add(self, att: Json, dfn: Json, attacker_won: bool, seconds: float | None) -> None:
        self.n += 1
        self.attacker_wins += attacker_won
        if seconds is not None:
            self.seconds.append(seconds)
        self.att[0] += att["x"]; self.att[1] += att["y"]  # noqa: E702
        self.dfn[0] += dfn["x"]; self.dfn[1] += dfn["y"]  # noqa: E702


def fight_lanes(match: Json, callouts: list[tuple[str, float, float]]) -> Iterator[tuple[str, str, Json, Json, bool, float | None]]:
    """(attacker callout, defender callout, attacker pos, defender pos, attacker won, seconds) per kill."""
    attackers = attackers_by_round(match)
    team_of = {p["puuid"]: p["team_id"] for p in match.get("players") or []}
    for k in match.get("kills") or []:
        killer, victim = k["killer"]["puuid"], k["victim"]["puuid"]
        att_team = attackers.get(k["round"])
        if killer == victim or att_team is None or team_of.get(killer) == team_of.get(victim):
            continue
        killer_pos = (loc(k, killer) or {}).get("location")
        if not killer_pos or not k.get("location"):
            continue
        won = team_of.get(killer) == att_team
        att, dfn = (killer_pos, k["location"]) if won else (k["location"], killer_pos)
        t = k.get("time_in_round_in_ms")
        yield nearest(callouts, att), nearest(callouts, dfn), att, dfn, won, None if t is None else t / 1000


def site_of(callout: str) -> str | None:
    """"B Hall" -> "B"; Mid, spawn and other areas -> None."""
    head = callout.split(" ", 1)[0]
    return head if len(head) == 1 and head.isalpha() else None


def round_entries(match: Json, callouts: list[tuple[str, float, float]]) -> Iterator[tuple[str, str, bool, bool]]:
    """(site, attacker's callout, attackers won the round, spike planted) for each round's entry.

    The entry is the round's first kill with the defender standing on a site's callouts:
    which site the attack went into, and the route the attacker came through."""
    attackers = attackers_by_round(match)
    team_of = {p["puuid"]: p["team_id"] for p in match.get("players") or []}
    rounds = {r["id"]: r for r in match.get("rounds") or []}
    by_round: dict[int, list[Json]] = defaultdict(list)
    for k in match.get("kills") or []:
        by_round[k["round"]].append(k)
    for rid, ks in by_round.items():
        att, r = attackers.get(rid), rounds.get(rid)
        if not att or not r or not r.get("winning_team"):
            continue
        for k in sorted(ks, key=lambda k: k.get("time_in_round_in_ms") or 0):
            killer, victim = k["killer"]["puuid"], k["victim"]["puuid"]
            killer_pos = (loc(k, killer) or {}).get("location")
            if not killer_pos or not k.get("location") or team_of.get(killer) == team_of.get(victim):
                continue
            att_pos, def_pos = (killer_pos, k["location"]) if team_of.get(killer) == att else (k["location"], killer_pos)
            site = site_of(nearest(callouts, def_pos))
            if site:
                yield site, nearest(callouts, att_pos), r["winning_team"] == att, bool(r.get("plant"))
                break


PRE_ENTRY_S = 10  # attackers staging: snapshots in the 10 s before the entry
POST_PLANT_S = 20  # retakers: snapshots in the 20 s after the plant


def coverage_round(match: Json, callouts: list[tuple[str, float, float]]) -> Iterator[Json]:
    """Per round that reaches a site, where the players a KAY/O utility would target stood.

    def_entry: defenders at the entry kill (what an attack knife thrown just before it meets);
    att_pre: attackers in snapshots up to PRE_ENTRY_S before the entry (a defensive knife's targets);
    def_post: defenders in snapshots up to POST_PLANT_S after the plant (a post-plant molly's targets).
    Positions are world (x, y) rounded to 10 units; each snapshot is one kill's player_locations."""
    attackers = attackers_by_round(match)
    team_of = {p["puuid"]: p["team_id"] for p in match.get("players") or []}
    rounds = {r["id"]: r for r in match.get("rounds") or []}
    by_round: dict[int, list[Json]] = defaultdict(list)
    for k in match.get("kills") or []:
        by_round[k["round"]].append(k)

    def snapshot(k: Json) -> list[tuple[str, Json]]:
        spots = [(pl["player"]["puuid"], pl["location"]) for pl in k.get("player_locations") or []]
        return spots + [(k["victim"]["puuid"], k["location"])]

    pt = lambda p: [round(p["x"], -1), round(p["y"], -1)]  # noqa: E731
    for rid, ks in by_round.items():
        att, r = attackers.get(rid), rounds.get(rid)
        if not att or not r:
            continue
        ks = sorted(ks, key=lambda k: k.get("time_in_round_in_ms") or 0)
        entry = None
        for k in ks:
            killer_pos = (loc(k, k["killer"]["puuid"]) or {}).get("location")
            if not killer_pos or not k.get("location"):
                continue
            def_pos = k["location"] if team_of.get(k["victim"]["puuid"]) != att else killer_pos
            site = site_of(nearest(callouts, def_pos))
            if site and team_of.get(k["killer"]["puuid"]) != team_of.get(k["victim"]["puuid"]):
                entry = (k, site)
                break
        if not entry:
            continue
        ek, site = entry
        t0 = ek.get("time_in_round_in_ms") or 0
        att_pre = [
            pt(p) for k in ks if t0 - PRE_ENTRY_S * 1000 <= (k.get("time_in_round_in_ms") or 0) <= t0
            for who, p in snapshot(k) if p and team_of.get(who) == att
        ]
        plant = (r.get("plant") or {}).get("round_time_in_ms")
        def_post = [] if plant is None else [
            pt(p) for k in ks if plant <= (k.get("time_in_round_in_ms") or 0) <= plant + POST_PLANT_S * 1000
            for who, p in snapshot(k) if p and team_of.get(who) not in (att, None)
        ]
        yield {
            "site": site,
            "def_entry": [pt(p) for who, p in snapshot(ek) if p and team_of.get(who) not in (att, None)],
            "att_pre": att_pre,
            "def_post": def_post,
            "planted": plant is not None,
        }


def angles_summary(entries: dict[tuple[str, str], list[int]], holds: dict[str, list[int]]) -> Json:
    sites: dict[str, Json] = {}
    for (site, route), (n, wins, plants) in entries.items():
        s = sites.setdefault(site, {"n": 0, "wins": 0, "plants": 0, "routes": []})
        s["n"] += n
        s["wins"] += wins
        s["plants"] += plants
        s["routes"].append({"from": route, "n": n, "wins": wins, "plants": plants})
    for s in sites.values():
        s["routes"].sort(key=lambda x: -x["n"])
    return {
        "sites": sites,
        "holds": sorted(({"callout": c, "n": n, "def_wins": w} for c, (n, w) in holds.items()), key=lambda h: -h["n"]),
    }


def lanes_summary(lanes: dict[tuple[str, str], Lane], top: int = 30) -> Json:
    total = sum(lane.n for lane in lanes.values())
    best = sorted(lanes.items(), key=lambda kv: -kv[1].n)[:top]
    return {
        "kills": total,
        "lanes": [
            {
                "attacker": a,
                "defender": d,
                "n": lane.n,
                "attacker_wins": lane.attacker_wins,
                "seconds": round(statistics.median(lane.seconds)) if lane.seconds else None,
                "att": [round(lane.att[0] / lane.n), round(lane.att[1] / lane.n)],
                "def": [round(lane.dfn[0] / lane.n), round(lane.dfn[1] / lane.n)],
            }
            for (a, d), lane in best
        ],
    }


FLOW_CELL = 400  # world units (4 m) per density cell
FLOW_BIN = 10  # seconds per time slice
FLOW_BINS = 10  # 0:00 .. 1:40 after barriers drop


class Flow:
    """Where attackers and defenders stand over time, for rounds played on one site.

    Every kill records every living player's position, so the kills of a round
    are snapshots of all ten players. Pooled over many rounds they show the
    routes into a site and the spots defenders hold, slice by slice."""

    def __init__(self) -> None:
        self.cells: dict[str, Counter[tuple[int, int]]] = defaultdict(Counter)  # "side|bin" -> cell -> samples
        self.rounds = 0
        self.first_fight: list[float] = []
        self.entry: list[float] = []  # first kill on the site itself: when the site take starts
        self.plant: list[float] = []

    def summary(self) -> Json:
        med = lambda xs: round(statistics.median(xs), 1) if xs else None  # noqa: E731
        return {
            "rounds": self.rounds,
            "first_fight": med(self.first_fight),
            "entry": med(self.entry),
            "plant": med(self.plant),
            # cells seen once are noise at this scale; drop them to keep the file small
            "cells": {k: [[x, y, n] for (x, y), n in c.items() if n >= 2] for k, c in self.cells.items()},
        }


def round_flows(match: Json, callouts: list[tuple[str, float, float]] | None = None) -> Iterator[tuple[str, Flow]]:
    """(site the round was played on, that round's snapshots) for each round with a plant.

    With callouts, also records the entry: the first kill whose victim died in a
    callout of that site ("B Long", "B Site"...), which is when the site take starts."""
    attackers = attackers_by_round(match)
    team_of = {p["puuid"]: p["team_id"] for p in match.get("players") or []}
    kills: dict[int, list[Json]] = defaultdict(list)
    for k in match.get("kills") or []:
        kills[k["round"]].append(k)
    for r in match.get("rounds") or []:
        plant = r.get("plant") or {}
        att, site = attackers.get(r["id"]), plant.get("site")
        if not att or not site or not kills[r["id"]]:
            continue
        f = Flow()
        f.rounds = 1
        if plant.get("round_time_in_ms") is not None:
            f.plant.append(plant["round_time_in_ms"] / 1000)
        ks = sorted(kills[r["id"]], key=lambda k: k.get("time_in_round_in_ms") or 0)
        if ks[0].get("time_in_round_in_ms") is not None:
            f.first_fight.append(ks[0]["time_in_round_in_ms"] / 1000)
        if callouts:
            entry = next((k for k in ks if k.get("location") and nearest(callouts, k["location"]).startswith(f"{site} ")), None)
            if entry and entry.get("time_in_round_in_ms") is not None:
                f.entry.append(entry["time_in_round_in_ms"] / 1000)
        for k in ks:
            t = (k.get("time_in_round_in_ms") or 0) / 1000
            b = min(int(t // FLOW_BIN), FLOW_BINS - 1)
            spots = [(pl["player"]["puuid"], pl["location"]) for pl in k.get("player_locations") or []]
            spots.append((k["victim"]["puuid"], k["location"]))
            for puuid, p in spots:
                if not p or puuid not in team_of:
                    continue
                side = "attack" if team_of[puuid] == att else "defense"
                f.cells[f"{side}|{b}"][(round(p["x"] / FLOW_CELL), round(p["y"] / FLOW_CELL))] += 1
        yield site, f


def merge_flow(into: Flow, f: Flow) -> None:
    into.rounds += f.rounds
    into.first_fight += f.first_fight
    into.entry += f.entry
    into.plant += f.plant
    for k, c in f.cells.items():
        into.cells[k].update(c)


def match_patterns(match: Json) -> tuple[Counter[str], dict[str, list[float]]]:
    """Team-level patterns counted once per match: first blood and its round win rate, plants by site."""
    c: Counter[str] = Counter()
    times: dict[str, list[float]] = defaultdict(list)
    team_of = {p["puuid"]: p["team_id"] for p in match.get("players") or []}
    firsts: dict[int, Json] = {}
    for k in sorted(match.get("kills") or [], key=lambda k: (k["round"], k.get("time_in_round_in_ms") or 0)):
        firsts.setdefault(k["round"], k)
    for r in match.get("rounds") or []:
        fb = firsts.get(r["id"])
        if fb and fb["killer"]["puuid"] != fb["victim"]["puuid"] and r.get("winning_team"):
            c["fb_rounds"] += 1
            c["fb_wins"] += team_of.get(fb["killer"]["puuid"]) == r["winning_team"]
            if fb.get("time_in_round_in_ms") is not None:
                times["first_blood"].append(fb["time_in_round_in_ms"] / 1000)
        plant = r.get("plant")
        if plant and plant.get("round_time_in_ms") is not None:
            c["plants"] += 1
            times[f"plant_{plant.get('site') or '?'}"].append(plant["round_time_in_ms"] / 1000)
    c["rounds"] = len(match.get("rounds") or [])
    return c, times


# ---------- distributions ----------


def quantiles(values: list[float]) -> list[float]:
    s = sorted(values)
    if len(s) == 1:
        return [round(s[0], 4)] * len(QUANTILES)
    return [round(s[round(q * (len(s) - 1))], 4) for q in QUANTILES]


def percentile(qs: list[float], value: float) -> float:
    """Fraction of players below value, interpolated linearly between the stored quantiles.

    A value equal to a run of identical quantiles (say many players at 0%) lands
    in the middle of that run rather than at its start."""
    if value < qs[0]:
        return 0.0
    if value > qs[-1]:
        return 1.0
    spots = [
        i + (0.5 if hi == lo else (value - lo) / (hi - lo))
        for i, (lo, hi) in enumerate(zip(qs, qs[1:]))
        if lo <= value <= hi
    ]
    return sum(spots) / len(spots) / (len(qs) - 1)


class Group:
    """Everything accumulated for one who|map|rank group."""

    def __init__(self) -> None:
        self.pooled: dict[str, Counter[str]] = defaultdict(Counter)
        self.times: dict[str, list[float]] = defaultdict(list)
        self.team: Counter[str] = Counter()  # match_patterns counts ("all" groups only)
        self.agents: Counter[str] = Counter()
        self.trades: Counter[str] = Counter()  # trade_chances kinds, and "<kind>_won" round wins
        self.matches = 0

    def summary(self) -> Json:
        metrics: Json = {}
        for m in METRICS:
            rates = [c[m.num] / c[m.den] for c in self.pooled.values() if c[m.den] >= m.min_den]
            num = sum(c[m.num] for c in self.pooled.values())
            den = sum(c[m.den] for c in self.pooled.values())
            if len(rates) >= 5:
                metrics[m.key] = {"players": len(rates), "pooled": round(num / den, 4) if den else None, "q": quantiles(rates)}
        picks = sum(self.agents.values())
        return {
            "players": len(self.pooled),
            "matches": self.matches,
            "rounds": sum(c["rounds"] for c in self.pooled.values()),
            "metrics": metrics,
            "timing": {k: {"n": len(v), "q": quantiles(v)} for k, v in self.times.items() if len(v) >= 10},
            "first_blood_win": round(self.team["fb_wins"] / self.team["fb_rounds"], 4) if self.team["fb_rounds"] >= 50 else None,
            "plants_per_round": round(self.team["plants"] / self.team["rounds"], 4) if self.team["rounds"] >= 50 else None,
            "agents": {a: round(n / picks, 4) for a, n in self.agents.most_common(15)} if picks >= 50 else {},
            "trades": self.trade_summary(),
        }

    def trade_summary(self) -> Json | None:
        n = sum(self.trades[k] for k in TRADE_KINDS)
        if n < 50:
            return None
        return {"n": n, "share": {k: round(self.trades[k] / n, 4) for k in TRADE_KINDS},
                "won": {k: round(self.trades[f"{k}_won"] / self.trades[k], 4) if self.trades[k] else None for k in TRADE_KINDS}}


def kayo_points(ctx: Ctx, rank: str | None) -> list[list[Any]]:
    out = []
    for k in ctx.kills:
        if ctx.puuid not in (k["killer"]["puuid"], k["victim"]["puuid"]) or k["killer"]["puuid"] == k["victim"]["puuid"]:
            continue
        kind = "kill" if k["killer"]["puuid"] == ctx.puuid else "death"
        me = k["location"] if kind == "death" else (loc(k, ctx.puuid) or {}).get("location")
        other = (loc(k, k["killer"]["puuid"]) or {}).get("location") if kind == "death" else k["location"]
        side = ctx.side(k["round"])
        if me and other and side:
            t = round((k.get("time_in_round_in_ms") or 0) / 1000)
            out.append([kind, side, round(me["x"]), round(me["y"]), round(other["x"]), round(other["y"]), t, rank])
    return out


def build(matches: Iterator[Json], callouts: Callouts | None = None) -> Json:
    groups: dict[str, Group] = defaultdict(Group)
    lanes: dict[str, dict[tuple[str, str], Lane]] = defaultdict(lambda: defaultdict(Lane))
    flows: dict[str, dict[str, Flow]] = defaultdict(lambda: defaultdict(Flow))  # map -> "rank|site" -> Flow
    entries: dict[str, Counter[tuple[str, str]]] = defaultdict(Counter)  # "map|rank" -> (site, route) -> rounds
    entry_wins: dict[str, Counter[tuple[str, str]]] = defaultdict(Counter)
    entry_plants: dict[str, Counter[tuple[str, str]]] = defaultdict(Counter)
    holds: dict[str, Counter[str]] = defaultdict(Counter)  # "map|rank" -> defender callout -> duels
    hold_wins: dict[str, Counter[str]] = defaultdict(Counter)
    coverage: dict[str, list[Json]] = defaultdict(list)  # map -> coverage_round rows tagged with lobby rank
    points: dict[str, list[list[Any]]] = defaultdict(list)
    per_rank_points: Counter[tuple[str, str | None]] = Counter()
    n_matches = 0
    by_rank: Counter[str] = Counter()
    versions: set[str] = set()
    for match in matches:
        n_matches += 1
        versions.add((match["metadata"].get("game_version") or "?").split("-shipping")[0])
        map_name = match["metadata"]["map"]["name"]
        rank = lobby_rank(match)
        by_rank[rank or "unrated"] += 1
        keys = [(scope, r) for scope in ("*", map_name) for r in ("*", rank) if r]
        team, team_times = match_patterns(match)
        for scope, r in keys:
            g = groups[f"all|{scope}|{r}"]
            g.matches += 1
            g.team.update(team)
            for k, v in team_times.items():
                g.times[k].extend(v)
            g.agents.update(p["agent"]["name"] for p in match.get("players") or [])
        for site, f in round_flows(match, (callouts or {}).get(map_name)):
            for r in ("*", rank) if rank else ("*",):
                merge_flow(flows[map_name][f"{r}|{site}"], f)
        if callouts and map_name in callouts:
            rks = ("*", rank) if rank else ("*",)
            for a, d, att, dfn, won, secs in fight_lanes(match, callouts[map_name]):
                for r in rks:
                    lanes[f"{map_name}|{r}"][(a, d)].add(att, dfn, won, secs)
                    holds[f"{map_name}|{r}"][d] += 1
                    hold_wins[f"{map_name}|{r}"][d] += not won
            for c in coverage_round(match, callouts[map_name]):
                coverage[map_name].append({**c, "rank": rank})
            for site, route, won, planted in round_entries(match, callouts[map_name]):
                for r in rks:
                    entries[f"{map_name}|{r}"][(site, route)] += 1
                    entry_wins[f"{map_name}|{r}"][(site, route)] += won
                    entry_plants[f"{map_name}|{r}"][(site, route)] += planted
        for ctx in player_contexts(match):
            c, t = counts(ctx), timings(ctx)
            round_won = {r["id"]: r.get("winning_team") == ctx.me["team_id"] for r in match.get("rounds") or []}
            trades: Counter[str] = Counter()
            for tc in trade_chances(ctx):
                trades[tc["kind"]] += 1
                trades[f"{tc['kind']}_won"] += round_won.get(tc["round"], False)
            whos = ["all"] + (["kayo"] if ctx.kayo else [])
            for who in whos:
                for scope, r in keys:
                    g = groups[f"{who}|{scope}|{r}"]
                    g.pooled[ctx.puuid].update(c)
                    g.trades.update(trades)
                    for k, v in t.items():
                        g.times[k].extend(v)
            # Every agent gets an all-maps group per rank, so you can be compared on whatever you played.
            for r in ("*", rank) if rank else ("*",):
                ag = groups[f"agent:{ctx.me['agent']['name']}|*|{r}"]
                ag.matches += 1
                ag.pooled[ctx.puuid].update(c)
                ag.trades.update(trades)
                for k, v in t.items():
                    ag.times[k].extend(v)
            if ctx.kayo:
                for scope, r in keys:
                    kg = groups[f"kayo|{scope}|{r}"]
                    kg.matches += 1
                    for k, v in team_plants(ctx).items():
                        kg.times[k].extend(v)
                if per_rank_points[(map_name, rank)] < MAX_POINTS:
                    pts = kayo_points(ctx, rank)
                    per_rank_points[(map_name, rank)] += len(pts)
                    points[map_name].extend(pts)
    return {
        "built_at": time.strftime("%Y-%m-%d %H:%M"),
        "matches": n_matches,
        "matches_by_rank": dict(by_rank),
        "game_versions": sorted(versions),
        "groups": {k: g.summary() for k, g in groups.items()},
        "kayo_points": dict(points),
        "fights": {k: lanes_summary(v) for k, v in lanes.items()},
        "angles": {
            k: angles_summary(
                {key: [n, entry_wins[k][key], entry_plants[k][key]] for key, n in v.items()},
                {c: [n, hold_wins[k][c]] for c, n in holds[k].items()},
            )
            for k, v in entries.items()
        },
        # Popped by write_baseline into one file per map; too big to keep in baseline.json.
        "flows": {m: {k: f.summary() for k, f in fs.items() if f.rounds >= 10} for m, fs in flows.items()},
        "coverage": dict(coverage),  # popped into data/meta/coverage/<map>.json
    }


def write_baseline(root: Path) -> Json:
    """root is data/meta; callouts come from the server's cached data/maps.json."""
    maps_file = root.parent / "maps.json"
    callouts = world_callouts(json.loads(maps_file.read_text(encoding="utf-8"))) if maps_file.exists() else None
    baseline = build(iter_corpus(root), callouts)
    flow_dir = root / "flow"
    flow_dir.mkdir(exist_ok=True)
    cov_dir = root / "coverage"
    cov_dir.mkdir(exist_ok=True)
    for map_name, rows in baseline.pop("coverage").items():
        tmp = cov_dir / f"{map_name}.tmp"
        tmp.write_text(json.dumps(rows, separators=(",", ":")), encoding="utf-8")
        tmp.replace(cov_dir / f"{map_name}.json")
    for map_name, groups in baseline.pop("flows").items():
        tmp = flow_dir / f"{map_name}.tmp"
        tmp.write_text(json.dumps({"cell": FLOW_CELL, "bin": FLOW_BIN, "groups": groups}, separators=(",", ":")), encoding="utf-8")
        tmp.replace(flow_dir / f"{map_name}.json")
    tmp = root / "baseline.tmp"
    tmp.write_text(json.dumps(baseline, separators=(",", ":")), encoding="utf-8")
    tmp.replace(root / "baseline.json")
    return baseline


def load_baseline(root: Path) -> Json:
    path = root / "baseline.json"
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}


# ---------- your rank, and the ladder ----------


def your_rank(matches: list[Json]) -> str | None:
    """Your lobbies' median tier across your matches (your own tier is often unrated)."""
    tiers = [t for m in matches if (t := lobby_tier(m)) is not None]
    return rank_of_tier(int(statistics.median(tiers))) if tiers else None


def group(baseline: Json, who: str, scope: str, rank: str) -> Json | None:
    g = (baseline.get("groups") or {}).get(f"{who}|{scope}|{rank}")
    return g if g and g["players"] >= MIN_GROUP_PLAYERS and g["matches"] >= MIN_GROUP_MATCHES else None


def ladder_ranks(baseline: Json, scope: str) -> list[str]:
    return [r for r in RANKS if group(baseline, "all", scope, r)]


def next_rank(baseline: Json, scope: str, rank: str | None) -> str | None:
    """The closest rank above yours that has data (the one to learn from)."""
    present = ladder_ranks(baseline, scope)
    if rank is None:
        return present[-1] if present else None
    above = [r for r in present if RANKS.index(r) > RANKS.index(rank)]
    return above[0] if above else None


TIMING_LABELS = {
    "first_blood": "First kill of the round",
    "first_fight_attack": "A player's first fight, attack",
    "first_fight_defense": "A player's first fight, defense",
}


def fmt(m: Metric, v: float) -> str:
    return f"{v:.2f}" if m.key == "kills_per_round" else f"{v * 100:.0f}%"


def ladder(baseline: Json, map_name: str | None, mine: str | None) -> Json:
    """How every metric moves across ranks, and the biggest changes from your rank to the next."""
    scope = map_name if map_name and len(ladder_ranks(baseline, map_name)) >= 2 else "*"
    ranks = ladder_ranks(baseline, scope)
    gs = {r: group(baseline, "all", scope, r) for r in ranks}
    rows = []
    for m in METRICS:
        values = {r: g["metrics"][m.key]["q"][10] for r, g in gs.items() if m.key in g["metrics"]}
        if values:
            rows.append({"key": m.key, "label": m.label, "higher_is_better": m.higher_is_better, "per_round": m.key == "kills_per_round", "lobby_relative": m.lobby_relative, "values": values})
    timing_keys = sorted({k for g in gs.values() for k in g["timing"]}, key=lambda k: (not k.startswith("first"), k))
    timing = [
        {"key": k, "label": TIMING_LABELS.get(k, f"Plant on {k.removeprefix('plant_')}"), "values": {r: g["timing"][k]["q"][10] for r, g in gs.items() if k in g["timing"] and g["timing"][k]["n"] >= 20}}
        for k in timing_keys
    ]
    site_split = {}
    for r, g in gs.items():
        plants = {k.removeprefix("plant_"): v["n"] for k, v in g["timing"].items() if k.startswith("plant_")}
        total = sum(plants.values())
        if total >= 30:
            site_split[r] = {s: round(n / total, 3) for s, n in sorted(plants.items())}
    climb = []
    target = next_rank(baseline, scope, mine)
    top = ranks[-1] if ranks else None
    if mine in gs and target in gs:
        a, b, z = gs[mine], gs[target], gs[top]

        def real(you: float, nxt: float, best: float, spread: float) -> bool:
            # A one-rank step with ~80 matches a side is mostly noise. Keep it only when the
            # whole ladder above you moves the same way by at least a quarter of your rank's spread.
            return (nxt - you) * (best - you) > 0 and abs(best - you) >= 0.25 * spread

        for m in METRICS:
            if m.lobby_relative or any(m.key not in g["metrics"] for g in (a, b, z)):
                continue
            qa, qb, qz = (g["metrics"][m.key]["q"] for g in (a, b, z))
            spread = max(qa[15] - qa[5], 1e-6)
            if not real(qa[10], qb[10], qz[10], spread):
                continue
            effect = (qb[10] - qa[10]) / spread
            tail = f"; {top} {fmt(m, qz[10])}" if top != target else ""
            climb.append({"text": f"{m.label}: {target} {fmt(m, qb[10])} vs {mine} {fmt(m, qa[10])}{tail}", "effect": round(effect, 2), "key": m.key})
        for k in ("first_blood", "plant_A", "plant_B", "first_fight_attack", "first_fight_defense"):
            ta, tb, tz = (g["timing"].get(k) for g in (a, b, z))
            if ta and tb and tz and min(ta["n"], tb["n"]) >= 30:
                spread = max(ta["q"][15] - ta["q"][5], 1e-6)
                if not real(ta["q"][10], tb["q"][10], tz["q"][10], spread):
                    continue
                d = tb["q"][10] - ta["q"][10]
                when = "earlier" if d < 0 else "later"
                tail = f"; {top} {tz['q'][10]:.0f}s" if top != target else ""
                climb.append({"text": f"{TIMING_LABELS.get(k, 'Plant on ' + k.removeprefix('plant_'))}: {abs(d):.0f}s {when} at {target} ({tb['q'][10]:.0f}s vs {ta['q'][10]:.0f}s{tail})", "effect": round(d / spread, 2), "key": k})
        climb.sort(key=lambda c: -abs(c["effect"]))
    return {
        "scope": scope,
        "ranks": ranks,
        "your_rank": mine,
        "target": target,
        "matches_by_rank": baseline.get("matches_by_rank", {}),
        "players_by_rank": {r: g["players"] for r, g in gs.items()},
        "rows": rows,
        "timing": [t for t in timing if len(t["values"]) >= 2],
        "site_split": site_split,
        "first_blood_win": {r: g["first_blood_win"] for r, g in gs.items() if g.get("first_blood_win") is not None},
        "agents": {r: g["agents"] for r, g in gs.items() if g.get("agents")},
        "climb": climb[:6],
        "built_at": baseline.get("built_at"),
    }


# ---------- your trend ----------


def trend(matches: list[Json], my_puuids: set[str]) -> Json:
    """Your metrics week by week (ISO weeks of match start), to see whether practice moves them.

    Skill metrics (the ones that change with rank) come first; lobby-relative ones follow."""
    weeks: dict[str, Counter[str]] = defaultdict(Counter)
    week_matches: dict[str, list[Json]] = defaultdict(list)
    for ctx in contexts(matches, my_puuids):
        started = (ctx.match["metadata"].get("started_at") or "")[:10]
        if not started:
            continue
        y, w, _ = datetime.date.fromisoformat(started).isocalendar()
        key = f"{y}-W{w:02d}"
        weeks[key].update(counts(ctx))
        week_matches[key].append(ctx.match)
    order = sorted(weeks)
    rows = []
    for m in sorted(METRICS, key=lambda m: m.lobby_relative):
        rows.append(
            {
                "key": m.key,
                "label": m.label,
                "per_round": m.key == "kills_per_round",
                "higher_is_better": m.higher_is_better,
                "lobby_relative": m.lobby_relative,
                "values": {w: (round(weeks[w][m.num] / weeks[w][m.den], 4) if weeks[w][m.den] else None) for w in order},
                "samples": {w: weeks[w][m.den] for w in order},
                "min_den": m.min_den,
            }
        )
    return {
        "weeks": [{"week": w, "matches": len(week_matches[w]), "rounds": weeks[w]["rounds"], "lobby_rank": your_rank(week_matches[w])} for w in order],
        "rows": rows,
    }


# ---------- you vs one group ----------


def pick_group(baseline: Json, kayo: bool, map_name: str | None, rank: str, map_first: bool = False) -> tuple[str, Json] | None:
    """The most specific group at this rank with enough players.

    Habits prefer the agent (KAY/O on any map beats everyone on this map); timings
    prefer the map, because plant and contact times depend on the layout."""
    whos = ["kayo", "all"] if kayo else ["all"]
    scopes = ([map_name] if map_name else []) + ["*"]
    order = [(w, s) for s in scopes for w in whos] if map_first else [(w, s) for w in whos for s in scopes]
    for who, scope in order:
        g = group(baseline, who, scope, rank)
        if g:
            return f"{who}|{scope}|{rank}", g
    return None


def group_label(key: str) -> str:
    who, scope, rank = key.split("|")
    return f"{'All-rank' if rank == '*' else rank} {'KAY/O players' if who == 'kayo' else 'players'}{'' if scope == '*' else ' on ' + scope}"


def compare(matches: list[Json], my_puuids: set[str], baseline: Json, map_name: str | None, rank: str | None = None) -> Json | None:
    """Your pooled rate on each metric against one rank's players (default: the next rank up)."""
    ctxs = contexts(matches, my_puuids)
    if not ctxs or not baseline:
        return None
    mine_rank = your_rank(matches)
    rank = rank or next_rank(baseline, "*", mine_rank) or "*"
    kayo = sum(c.kayo for c in ctxs) / len(ctxs) >= 0.5
    picked = pick_group(baseline, kayo, map_name, rank)
    timing_pick = pick_group(baseline, kayo, map_name, rank, map_first=True)
    if picked is None or timing_pick is None:
        return None
    key, grp = picked
    timing_key, timing_group = timing_pick
    mine: Counter[str] = Counter()
    my_times: dict[str, list[float]] = defaultdict(list)
    for ctx in ctxs:
        mine.update(counts(ctx))
        for k, v in timings(ctx).items():
            my_times[k].extend(v)
        for k, v in team_plants(ctx).items():
            my_times[k].extend(v)
    rows = []
    for m in METRICS:
        g = grp["metrics"].get(m.key)
        if g is None or not mine[m.den]:
            continue
        you = mine[m.num] / mine[m.den]
        pct = percentile(g["q"], you)
        better_than = pct if m.higher_is_better else 1 - pct
        enough = mine[m.den] >= m.min_den
        rows.append(
            {
                "key": m.key,
                "label": m.label,
                "finding": m.finding,
                "you": round(you, 4),
                "sample": f"{mine[m.num]}/{mine[m.den]}",
                "p25": g["q"][5],
                "median": g["q"][10],
                "p75": g["q"][15],
                "better_than": round(better_than, 2),
                "enough": enough,
                "verdict": None if not enough else ("weakness" if better_than < 0.25 else "strength" if better_than > 0.75 else "typical"),
                "per_round": m.key == "kills_per_round",
                "lobby_relative": m.lobby_relative,
            }
        )
    timing = []
    for k, g in sorted(timing_group["timing"].items()):
        if k == "first_blood" or (k.startswith("plant_") and g["n"] < 30):
            continue
        you = statistics.median(my_times[k]) if len(my_times.get(k) or []) >= 3 else None
        timing.append({"key": k, "n": g["n"], "p25": g["q"][5], "median": g["q"][10], "p75": g["q"][15], "you": you, "your_n": len(my_times.get(k) or [])})
    return {
        "group": group_label(key),
        "group_key": key,
        "rank": rank,
        "your_rank": mine_rank,
        "ranks": ladder_ranks(baseline, "*"),
        "players": grp["players"],
        "corpus_matches": baseline["matches"],
        "built_at": baseline["built_at"],
        "rows": rows,
        "timing_group": group_label(timing_key),
        "timing": timing,
    }


if __name__ == "__main__":
    root = Path(os.environ.get("TAPE_CLIENT_DATA", Path(__file__).resolve().parent / "data")) / "meta"
    b = write_baseline(root)
    print(f"{b['matches']} matches by lobby rank: {b['matches_by_rank']}")
