"""Weekly practice and competitive measures. Each evidence test gives a play day one vote."""

from __future__ import annotations

import json
import math
import threading
import time
import urllib.request
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta
from statistics import median
from typing import Any

import aim
import evidence
import fights
from coach import wrap

Json = dict[str, Any]
Sample = float | tuple[int, int]
Samples = dict[str, Sample | None]
WEEKS_BACK = 4
# Same angle as coach.off_angle_deaths. A horizontal bearing can't prove line of sight.
FACING_DEG = 70


class RangeSource:
    def __init__(self, base: str | None) -> None:
        self.url = base.rstrip("/") + "/api/practice/range" if base else None
        self.runs: list[Json] = []
        self.status = "unavailable" if base else "disabled"
        self.good = False
        self.next_check = 0.0
        self.lock = threading.Lock()

    def read(self) -> tuple[list[Json], str]:
        if self.url is None:
            return [], "disabled"
        with self.lock:
            if time.monotonic() < self.next_check:
                return self.runs, self.status
            try:
                with urllib.request.urlopen(self.url, timeout=2) as response:
                    runs = json.load(response)["runs"]
                if not isinstance(runs, list):
                    raise ValueError("Expected a list of range runs")
            except (OSError, ValueError, KeyError, TypeError):
                self.status = "stale" if self.good else "unavailable"
                self.next_check = time.monotonic() + 30
            else:
                self.runs = runs
                self.good = True
                self.status = "online"
                self.next_check = time.monotonic() + 120
            return self.runs, self.status


def number(value: Any) -> bool:
    return type(value) in (float, int) and math.isfinite(value)


def ratio(value: tuple[int, int]) -> float | None:
    numerator, denominator = value
    return numerator / denominator if denominator > 0 else None


def queue_id(match: Json) -> str:
    return ((match.get("metadata") or {}).get("queue") or {}).get("id", "").lower()


def xy(point: Json | None) -> tuple[float, float] | None:
    if point and number(point.get("x")) and number(point.get("y")):
        return point["x"], point["y"]
    return None


def facing(victim: tuple[float, float], killer: tuple[float, float], view: float) -> bool | None:
    if victim == killer:
        return None
    # In a real Henrik v4 DM, the killer's view agrees with atan2(dy, dx) to 0.2 degrees median.
    bearing = math.atan2(killer[1] - victim[1], killer[0] - victim[0])
    return abs(wrap(view - bearing)) <= math.radians(FACING_DEG)


def deathmatch_game(match: Json, mine: set[str]) -> Json | None:
    """Parse a Henrik v4 free-for-all game. Missing coverage is not a zero rate."""
    if queue_id(match) != "deathmatch":
        return None
    me = next((p for p in match["players"] if p["puuid"] in mine), None)
    if me is None:
        return None
    md, puuid = match["metadata"], me["puuid"]
    stats = me.get("stats") or {}
    ks, ds = stats.get("kills"), stats.get("deaths")
    shots = [stats.get(k) for k in ("headshots", "bodyshots", "legshots")]
    hs, hits = (shots[0], sum(shots)) if all(type(s) is int and s >= 0 for s in shots) else (0, 0)
    distances, directions = [], []
    weapons: Counter[str] = Counter()
    for k in match.get("kills") or []:
        killer, victim = k["killer"]["puuid"], k["victim"]["puuid"]
        if killer == victim or puuid not in (killer, victim):
            continue
        locations = {p["player"]["puuid"]: p for p in k.get("player_locations") or []}
        source = xy((locations.get(killer) or {}).get("location"))
        victim_pose = locations.get(victim) or {}
        target = xy(victim_pose.get("location")) or xy(k.get("location"))
        if puuid == killer:
            if (weapon := (k.get("weapon") or {}).get("name")):
                weapons[weapon] += 1
            if source is not None and target is not None:
                distances.append(math.dist(source, target) / 100)
        elif source is not None and target is not None and number(view := victim_pose.get("view_radians")):
            if (seen := facing(target, source, view)) is not None:
                directions.append(seen)
    return {
        "match_id": md["match_id"], "started_at": md["started_at"], "map": md["map"]["name"],
        "kills": ks, "deaths": ds, "kd": ratio((ks, ds)) if type(ks) is int and type(ds) is int else None,
        "headshots": hs, "hits": hits, "headshot": ratio((hs, hits)),
        "distance_m": median(distances) if distances else None, "weapons": dict(weapons.most_common()),
        "facing": ratio((sum(directions), len(directions))),
        "facing_deaths": sum(directions), "located_deaths": len(directions),
    }


def range_run(run: Json) -> Samples:
    first = run.get("first") or {}

    def count(key: str) -> int:
        value = first.get(key, 0)
        return value if type(value) is int and value >= 0 else 0

    times = [t for t in run.get("reps") or [] if number(t) and t >= 0]
    off = run.get("off")
    return {
        "headshot": (count("head"), sum(count(k) for k in ("head", "body", "legs", "miss"))),
        "kill_s": median(times) if times else None,
        "off_deg": off if number(off) and 0 <= off <= 180 else None,
    }


def _day(value: str | float) -> date:
    return date.fromtimestamp(datetime.fromisoformat(value).timestamp() if isinstance(value, str) else value)


def _collapse(samples: list[Sample]) -> float | None:
    if not samples:
        return None
    if isinstance(samples[0], tuple):
        pairs = [s for s in samples if isinstance(s, tuple)]
        return ratio((sum(n for n, _ in pairs), sum(d for _, d in pairs)))
    return median(s for s in samples if not isinstance(s, tuple))


def _comparison(current: list[tuple[date, Samples]], earlier: list[tuple[date, Samples]], name: str) -> Json:
    def period(rows: list[tuple[date, Samples]]) -> tuple[float | None, list[float]]:
        by_day: dict[date, list[Sample]] = defaultdict(list)
        for day, row in rows:
            if (sample := row.get(name)) is not None:
                by_day[day].append(sample)
        days = [value for items in by_day.values() if (value := _collapse(items)) is not None]
        total = _collapse([sample for items in by_day.values() for sample in items])
        return total, days

    now, now_days = period(current)
    before, before_days = period(earlier)
    return {"now": now, "before": before,
            "evidence": evidence.rank_sum(now_days, before_days, test="Counting each day you played once")}


def weekly(runs: list[Json], deathmatches: list[Json], matches: list[Json], mine: set[str],
           crosshair: dict[str, Json], today: date) -> Json:
    # Rolling 7-day window (today and the 6 days before it) vs the prior 4 weeks so Monday isn't blank.
    start = today - timedelta(days=6)
    since = start - timedelta(weeks=WEEKS_BACK)
    range_rows, dm_rows, ranked_rows, dm_games = [], [], [], []
    for run in runs:
        if number(run.get("at")) and since <= (day := _day(run["at"])) <= today:
            range_rows.append((day, range_run(run)))
    for match in deathmatches:
        ts = match.get("metadata", {}).get("started_at")
        if ts and since <= (day := _day(ts)) <= today and (g := deathmatch_game(match, mine)):
            dm_games.append(g)
            kills, deaths = g["kills"], g["deaths"]
            dm_rows.append((day, {
                "kd": (kills, deaths) if type(kills) is int and type(deaths) is int else None,
                "headshot": (g["headshots"], g["hits"]), "facing": (g["facing_deaths"], g["located_deaths"]),
            }))
    for match in matches:
        md = match["metadata"]
        ts = md.get("started_at")
        if queue_id(match) != "competitive" or not ts or not since <= (day := _day(ts)) <= today:
            continue
        me = next((p["puuid"] for p in match["players"] if p["puuid"] in mine), None)
        if me is None:
            continue
        duels = [d for d in fights.duels(match) if me in (d["killer"], d["victim"])]
        doc = crosshair.get(md["match_id"])
        angles = [s["deg"] for s in aim.near(doc) if s["player"] == me] if doc else []
        ranked_rows.append((day, {"duel": (sum(d["killer"] == me for d in duels), len(duels)),
                                  "off_deg": median(angles) if angles else None}))

    def card(rows: list[tuple[date, Samples]], *measures: str) -> Json:
        current = [r for r in rows if r[0] >= start]
        earlier = [r for r in rows if r[0] < start]
        return {"now_n": len(current), "before_n": len(earlier),
                "metrics": {name: _comparison(current, earlier, name) for name in measures}}

    return {
        "week_start": start.isoformat(), "previous_start": since.isoformat(), "previous_weeks": WEEKS_BACK,
        "range": card(range_rows, "headshot", "kill_s", "off_deg"),
        "deathmatch": card(dm_rows, "kd", "headshot", "facing"), "facing_deg": FACING_DEG,
        "ranked": card(ranked_rows, "duel", "off_deg"),
        "deathmatch_games": sorted(dm_games, key=lambda g: g["started_at"], reverse=True),
    }
