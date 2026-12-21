"""Round-win probability from the game state, and how many rounds each habit costs.

The model is a lookup table: attackers alive, defenders alive, spike planted or not, and a time
bin (seconds since barriers drop before the plant, seconds since the plant after it). Each cell is
the share of corpus states like it that the attackers went on to win, shrunk toward the coarser
cell (same alive counts, any time; then the same alive difference) when it has few samples.

A kill's swing is the change in the win probability it causes at the moment it happens: the state
after minus the state before, at the same time. Summed over a game, swings are in rounds: -1.0
means that kind of moment cost your team one round's worth of win probability.

Habits sort each of your deaths into the first situation that fits (after the plant, going onto a
site first alone, first death of the round, alone and untraded, untraded, traded); a traded death
counts the trade's swing back. Teammates who died within 15 m of you with nobody trading are a
separate habit. Every habit is also measured for all ten players of every corpus match, by rank,
so the page can say how much it costs a typical Gold player and whether it changes with rank.

Run: python swing.py   -> data/meta/swing.json (fit, held-out calibration, habit evidence)
"""

from __future__ import annotations

import datetime
import gzip
import hashlib
import json
import math
import os
import statistics
import time
from collections import Counter, defaultdict
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import evidence as stats
import meta
from coach import FAR_FROM_TEAM, NEAR, TRADE_MS, attackers_by_round, dist, is_competitive

Json = dict[str, Any]
PRE_BINS_S = (20, 40, 60, 80)  # before the plant: 0-20, 20-40, 40-60, 60-80, 80+ s since barriers drop
POST_BINS_S = (15, 30)  # after the plant: 0-15, 15-30, 30+ s since the spike went down
SHRINK = 20  # pseudo-count pulling a sparse cell toward its coarser parent
TICK_MS = 5000  # fitting samples the state every 5 s, plus right after each kill and the plant
TEST_SHARE = 5  # 1 match in 5 is held out for calibration
MIN_RANKED_ROUNDS = 13  # Swiftplay and remakes play other rules
MIN_CORPUS_EVENTS = 1000  # a habit needs this many corpus occurrences before it can be your focus
MIN_LIFT = 0.05  # ...and rounds where it happens must be won at least 5 points less often than rounds where it doesn't
MIN_Z = 1.0  # your gap to your rank must be at least one standard error of a typical player's game-to-game spread


@dataclass(frozen=True)
class Habit:
    key: str
    label: str  # "what it is", used as "<label>: 1.2 rounds a game"
    fix: str
    replay_only: bool = False  # needs replay tracks, so the corpus can't check it
    fixable: bool = True  # traded deaths are listed for the totals, never as a focus


HABITS = [
    Habit("post_plant", "Dying after the spike is planted",
          "After the plant, hold an angle you can trade from and let them come to you. Don't take a second fight you don't need."),
    Habit("site_alone", "Going onto a site first with nobody within 3 s, and dying",
          "Step onto a site within 3 seconds of a teammate, or flash it before you go.", replay_only=True),
    Habit("opening", "Dying first in the round",
          "Take the first fight only with a flash or knife ahead of you, or let your entry go first and trade them."),
    Habit("isolated", "Dying more than 20 m from every teammate, untraded",
          "Play within about 15 m of a teammate so your death can be traded, or use your knife for info before a solo fight."),
    Habit("untraded", "Dying untraded with a teammate within 20 m",
          "Fight where the teammate near you can see your killer, and call where you are before you peek."),
    Habit("missed_trade", "A teammate died within 15 m of you and nobody traded",
          "When a teammate dies near you, peek their killer within 3 seconds while they're still aimed at that spot."),
    Habit("traded", "Dying and getting traded", "", fixable=False),
]
BY_HABIT = {h.key: h for h in HABITS}


# ---------- rounds as a sequence of states ----------


@dataclass
class Kill:
    t: int  # ms since barriers dropped
    killer: str
    victim: str
    before: tuple[int, int, bool]  # attackers alive, defenders alive, planted
    after: tuple[int, int, bool]
    raw: Json


@dataclass
class Round:
    id: int
    attackers: str  # team id
    att_won: bool
    plant_ms: int | None
    end_ms: int
    start: tuple[int, int]
    kills: list[Kill] = field(default_factory=list)


def rounds_of(match: Json) -> list[Round]:
    """Every decided round as the alive counts after each kill. Surrendered rounds are skipped."""
    attackers = attackers_by_round(match)
    team_of = {p["puuid"]: p["team_id"] for p in match.get("players") or []}
    size = Counter(team_of.values())
    if len(size) != 2:
        return []
    by_round: dict[int, list[Json]] = defaultdict(list)
    for k in match.get("kills") or []:
        if k.get("time_in_round_in_ms") is not None:
            by_round[k["round"]].append(k)
    out = []
    for r in match.get("rounds") or []:
        att = attackers.get(r["id"])
        if att is None or r.get("result") in ("Surrendered", "", None):
            continue
        role = r.get("winning_team_role")
        if role in ("Attacker", "Defender"):
            won = role == "Attacker"
        elif r.get("winning_team"):
            won = r["winning_team"] == att
        else:
            continue
        plant_ms = (r.get("plant") or {}).get("round_time_in_ms")
        a, d = size[att], sum(size.values()) - size[att]
        rnd = Round(r["id"], att, won, plant_ms, 0, (a, d))
        for k in sorted(by_round[r["id"]], key=lambda k: k["time_in_round_in_ms"]):
            t = k["time_in_round_in_ms"]
            planted = plant_ms is not None and t >= plant_ms
            before = (a, d, planted)
            if team_of.get(k["victim"]["puuid"]) == att:
                a = max(0, a - 1)
            else:
                d = max(0, d - 1)
            rnd.kills.append(Kill(t, k["killer"]["puuid"], k["victim"]["puuid"], before, (a, d, planted), k))
        ends = [k.t for k in rnd.kills] + [plant_ms or 0, (r.get("defuse") or {}).get("round_time_in_ms") or 0]
        rnd.end_ms = max(ends)
        out.append(rnd)
    return out


def time_bin(t_ms: int, plant_ms: int | None, planted: bool) -> int:
    """0-4 before the plant, 5-7 after it."""
    if planted and plant_ms is not None:
        s = (t_ms - plant_ms) / 1000
        return len(PRE_BINS_S) + 1 + sum(s >= b for b in POST_BINS_S)
    return sum(t_ms / 1000 >= b for b in PRE_BINS_S)


def snapshots(rnd: Round) -> Iterator[tuple[int, int, bool, int]]:
    """(attackers alive, defenders alive, planted, time bin) every TICK_MS and right after each event."""
    a, d = rnd.start
    planted = False
    events = sorted([(k.t, k) for k in rnd.kills] + ([(rnd.plant_ms, None)] if rnd.plant_ms is not None else []),
                    key=lambda e: e[0])
    after: list[tuple[int, int, int, bool]] = []  # (t, attackers, defenders, planted) after each event
    for t, k in events:
        if k is None:
            planted = True
        else:
            a, d = k.after[0], k.after[1]
        after.append((t, a, d, planted))
    i, state = 0, (*rnd.start, False)
    for tick in range(0, rnd.end_ms + 1, TICK_MS):
        while i < len(after) and after[i][0] <= tick:
            state = after[i][1:]
            i += 1
        yield state[0], state[1], state[2], time_bin(tick, rnd.plant_ms, state[2])
    for t, a, d, planted in after:
        yield a, d, planted, time_bin(t, rnd.plant_ms, planted)


# ---------- the model ----------


def keys(a: int, d: int, planted: bool, tbin: int) -> tuple[str, str, str, str]:
    """Finest to coarsest: with time, without time, alive difference and plant, alive difference only."""
    p = int(planted)
    return f"t{a}{d}{p}{tbin}", f"s{a}{d}{p}", f"p{a - d}{p}", f"x{a - d}"


class WinModel:
    """Attackers' round-win probability from a table of [attacker wins, samples] per cell."""

    def __init__(self, counts: dict[str, list[int]]):
        self.counts = counts

    def _cell(self, key: str, prior: float) -> float:
        w, n = self.counts.get(key, (0, 0))
        return (w + SHRINK * prior) / (n + SHRINK)

    def p(self, a: int, d: int, planted: bool, tbin: int) -> float:
        # No hard 0 or 1 at a wipe: Sage and Clove revives mean a counted wipe isn't always the end.
        t, s, pd, x = keys(a, d, planted, tbin)
        w, n = self.counts.get(x, (0, 0))
        p = (w + 1) / (n + 2)
        for k in (pd, s, t):
            p = self._cell(k, p)
        return p

    def p_alive_diff(self, a: int, d: int) -> float:
        """The trivial baseline: only the alive-count difference."""
        w, n = self.counts.get(f"x{a - d}", (0, 0))
        return (w + 1) / (n + 2)

    def at(self, rnd: Round, state: tuple[int, int, bool], t_ms: int) -> float:
        return self.p(state[0], state[1], state[2], time_bin(t_ms, rnd.plant_ms, state[2]))

    def swing(self, rnd: Round, kill: Kill) -> float:
        """Change in the attackers' win probability caused by this kill."""
        return self.at(rnd, kill.after, kill.t) - self.at(rnd, kill.before, kill.t)


def count_rounds(rounds: Iterable[Round]) -> dict[str, list[int]]:
    counts: dict[str, list[int]] = defaultdict(lambda: [0, 0])
    for rnd in rounds:
        for a, d, planted, tbin in snapshots(rnd):
            for k in keys(a, d, planted, tbin):
                counts[k][0] += rnd.att_won
                counts[k][1] += 1
    return dict(counts)


def evaluate(model: WinModel, rounds: list[Round]) -> Json:
    """Log loss and Brier score on held-out states, for the table, the alive-difference baseline and the base rate."""
    rows = [(model.p(a, d, pl, tb), model.p_alive_diff(a, d), rnd.att_won)
            for rnd in rounds for a, d, pl, tb in snapshots(rnd)]
    base = sum(y for *_, y in rows) / len(rows)

    def scores(i: int | None) -> Json:
        ll = br = 0.0
        for row in rows:
            p = base if i is None else row[i]
            p = min(max(p, 1e-4), 1 - 1e-4)
            y = row[2]
            ll -= math.log(p if y else 1 - p)
            br += (p - y) ** 2
        return {"log_loss": round(ll / len(rows), 4), "brier": round(br / len(rows), 4)}

    bins = [[0.0, 0, 0] for _ in range(10)]
    for p, _, y in rows:
        b = bins[min(9, int(p * 10))]
        b[0] += p
        b[1] += y
        b[2] += 1
    return {
        "states": len(rows), "rounds": len(rounds),
        "model": scores(0), "alive_diff": scores(1), "base_rate": scores(None),
        "calibration": [{"predicted": round(s / n, 3), "observed": round(w / n, 3), "states": n} for s, w, n in bins if n],
    }


def held_out(match_id: str) -> bool:
    return int(hashlib.md5(match_id.encode()).hexdigest(), 16) % TEST_SHARE == 0


# ---------- habits ----------


@dataclass
class HabitEvent:
    habit: str
    round: int
    t_ms: int
    p_before: float  # the player's team's chance to win the round just before the death
    swing: float  # change in that chance, counting a trade back (negative is a cost, in rounds)
    kill: Json  # the death that defines it

    @property
    def p_after(self) -> float:
        return self.p_before + self.swing


def _traded_by(rnd: Round, death: Kill, team: set[str]) -> Kill | None:
    return next((k for k in rnd.kills if k.victim == death.killer and k.killer in team and k is not death
                 and 0 <= k.t - death.t <= TRADE_MS), None)


def _nearest_mate(kill: Kill, puuid: str, team: set[str]) -> float | None:
    mates = [dist(pl["location"], kill.raw["location"]) for pl in kill.raw.get("player_locations") or []
             if pl["player"]["puuid"] in team and pl["player"]["puuid"] != puuid]
    return min(mates) if mates else None


def habit_events(match: Json, rounds: list[Round], puuid: str, model: WinModel,
                 site_alone: dict[int, float] | None = None) -> list[HabitEvent]:
    """Each death of this player in its first matching habit, and each untraded teammate death within
    NEAR of them. site_alone maps a round to the time (s) they stepped onto a site first with nobody
    within 3 s; a death within 5 s of it is a site_alone death (replays only)."""
    me = next((p for p in match.get("players") or [] if p["puuid"] == puuid), None)
    if me is None:
        return []
    team = {p["puuid"] for p in match["players"] if p["team_id"] == me["team_id"]}
    out = []
    for rnd in rounds:
        sign = 1 if rnd.attackers == me["team_id"] else -1

        def team_p(rnd: Round, k: Kill) -> float:
            p = model.at(rnd, k.before, k.t)
            return p if sign == 1 else 1 - p

        for i, k in enumerate(rnd.kills):
            if k.victim == puuid:
                swing = sign * model.swing(rnd, k)
                trade = _traded_by(rnd, k, team)
                if trade:
                    swing += sign * model.swing(rnd, trade)
                entry = (site_alone or {}).get(rnd.id)
                if k.before[2]:
                    habit = "post_plant"
                elif entry is not None and 0 <= k.t / 1000 - entry <= 5:
                    habit = "site_alone"
                elif i == 0:
                    habit = "opening"
                elif trade:
                    habit = "traded"
                else:
                    near = _nearest_mate(k, puuid, team)
                    habit = "isolated" if near is None or near > FAR_FROM_TEAM else "untraded"
                out.append(HabitEvent(habit, rnd.id, k.t, team_p(rnd, k), swing, k.raw))
            elif k.victim in team and k.killer not in team:
                me_at = next((pl["location"] for pl in k.raw.get("player_locations") or [] if pl["player"]["puuid"] == puuid), None)
                if me_at is None or dist(me_at, k.raw["location"]) > NEAR:
                    continue
                later = [x for x in rnd.kills if 0 <= x.t - k.t <= TRADE_MS and x is not k]
                if any(x.victim == k.killer for x in later) or any(x.victim == puuid for x in later):
                    continue  # traded, or you died taking it (your own death is counted on its own)
                out.append(HabitEvent("missed_trade", rnd.id, k.t, team_p(rnd, k), sign * model.swing(rnd, k), k.raw))
    return out


def per_game(events: list[HabitEvent]) -> dict[str, list[float]]:
    """habit -> [rounds of win probability, events] for one game."""
    out: dict[str, list[float]] = {h.key: [0.0, 0] for h in HABITS}
    for e in events:
        out[e.habit][0] += e.swing
        out[e.habit][1] += 1
    return out


# ---------- corpus build ----------


def ranked(match: Json) -> bool:
    return is_competitive(match) and len(match.get("rounds") or []) >= MIN_RANKED_ROUNDS


def iter_matches(data: Path) -> Iterator[tuple[str, Json]]:
    """The corpus, your games and your rivals' games, each match once, with where it came from."""
    seen = set()
    sources = [("corpus", sorted((data / "meta" / "matches").glob("*.json.gz"))),
               ("yours", sorted((data / "matches").glob("*.json"))),
               ("rivals", sorted((data / "rivals").glob("*/*.json")))]
    for source, paths in sources:
        for path in paths:
            try:
                raw = gzip.decompress(path.read_bytes()) if path.suffix == ".gz" else path.read_bytes()
                m = json.loads(raw)
            except (OSError, ValueError):
                continue
            mid = (m.get("metadata") or {}).get("match_id")
            if mid and mid not in seen and ranked(m):
                seen.add(mid)
                yield source, m


def spearman(xs: list[float], ys: list[float]) -> float | None:
    if len(xs) < 3:
        return None
    rank = lambda v: {x: i for i, x in enumerate(sorted(v))}  # noqa: E731  (ranks are distinct enough here)
    rx, ry = rank(xs), rank(ys)
    a, b = [rx[x] for x in xs], [ry[y] for y in ys]
    ma, mb = statistics.mean(a), statistics.mean(b)
    num = sum((p - ma) * (q - mb) for p, q in zip(a, b))
    den = math.sqrt(sum((p - ma) ** 2 for p in a) * sum((q - mb) ** 2 for q in b))
    return round(num / den, 2) if den else None


def build(data: Path) -> Json:
    t0 = time.time()
    train, test, logs = [], [], []
    sources: Counter[str] = Counter()
    for source, m in iter_matches(data):
        rs = rounds_of(m)
        if not rs:
            continue
        sources[source] += 1
        (test if held_out(m["metadata"]["match_id"]) else train).extend(rs)
        if source == "corpus":
            logs.append((m, rs))
    check = evaluate(WinModel(count_rounds(train)), test)
    model = WinModel(count_rounds(train + test))

    # Habits for every corpus player, by lobby rank.
    by_rank: dict[str, dict[str, list[float]]] = defaultdict(lambda: defaultdict(list))  # rank -> habit -> per-game swing
    counts: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))  # rank -> habit -> events
    lift: dict[str, list[int]] = defaultdict(lambda: [0, 0, 0, 0])  # habit -> [rounds with, won with, rounds without, won without]
    swings: dict[str, list[float]] = defaultdict(list)
    games: Counter[str] = Counter()
    for m, rs in logs:
        rank = meta.lobby_rank(m)
        if rank is None:
            continue
        players = m["players"]
        match_seed = int(hashlib.md5(m["metadata"]["match_id"].encode()).hexdigest()[:8], 16)
        happened_by_player: dict[str, dict[str, set[int]]] = {}
        for p in players:
            events = habit_events(m, rs, p["puuid"], model)
            games[rank] += 1
            for h, (s, n) in per_game(events).items():
                by_rank[rank][h].append(s)
                counts[rank][h] += n
            happened = defaultdict(set)
            for e in events:
                happened[e.habit].add(e.round)
                swings[e.habit].append(e.swing)
            happened_by_player[p["puuid"]] = happened
        # Sample one player per round for lift so the 10 correlated players in a round don't count as 10 independent rounds.
        if players:
            for rnd in rs:
                p = players[(match_seed + rnd.id) % len(players)]
                happened = happened_by_player[p["puuid"]]
                team_won = rnd.att_won == (rnd.attackers == p["team_id"])
                for h in BY_HABIT:
                    row = lift[h]
                    if rnd.id in happened[h]:
                        row[0] += 1
                        row[1] += team_won
                    else:
                        row[2] += 1
                        row[3] += team_won
    habits = {}
    order = [r for r in meta.RANKS if games[r]]
    for h in HABITS:
        if h.replay_only:
            habits[h.key] = {"replay_only": True}
            continue
        means = {r: statistics.mean(by_rank[r][h.key]) for r in order}
        w, ww, wo, wow = lift[h.key]
        low = [r for r in order if meta.RANKS.index(r) <= 2]
        high = [r for r in order if meta.RANKS.index(r) >= 6]
        habits[h.key] = {
            # Checked against the corpus: common enough to measure, and rounds where it happens are
            # won clearly less often. Rank separation is reported but not required, because a death
            # is zero-sum inside a lobby (every round has a first death), so its average cost can't
            # differ much by rank even when it decides rounds.
            "promotable": h.fixable and sum(counts[r][h.key] for r in order) >= MIN_CORPUS_EVENTS
                          and w > 0 and wo > 0 and wow / wo - ww / w >= MIN_LIFT,
            "by_rank": {r: {"games": games[r], "per_game": round(means[r], 3), "sd": round(statistics.pstdev(by_rank[r][h.key]), 3),
                            "events": counts[r][h.key]} for r in order},
            "all": {"games": sum(games.values()), "per_game": round(statistics.mean(x for r in order for x in by_rank[r][h.key]), 3),
                    "sd": round(statistics.pstdev([x for r in order for x in by_rank[r][h.key]]), 3)},
            "rank_rho": spearman([float(meta.RANKS.index(r)) for r in order], [means[r] for r in order]),
            "low_ranks": round(statistics.mean(means[r] for r in low), 3) if low else None,
            "high_ranks": round(statistics.mean(means[r] for r in high), 3) if high else None,
            "events": sum(counts[r][h.key] for r in order),
            "mean_swing": round(statistics.mean(swings[h.key]), 3) if swings[h.key] else None,
            "won_with": round(ww / w, 3) if w else None, "rounds_with": w,
            "won_without": round(wow / wo, 3) if wo else None, "rounds_without": wo,
        }
    return {
        "version": 1,
        "built_at": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
        "seconds": round(time.time() - t0),
        "matches": dict(sources),
        "bins": {"pre_s": PRE_BINS_S, "post_s": POST_BINS_S, "shrink": SHRINK},
        "held_out": check,
        "counts": model.counts,
        "habits": habits,
    }


# ---------- you ----------


def site_alone_rounds(entries: Json | None) -> dict[str, dict[int, float]]:
    """match -> round index -> seconds when you stepped onto a site first with nobody within 3 s."""
    out: dict[str, dict[int, float]] = defaultdict(dict)
    for r in (entries or {}).get("rows", []):
        if r["kind"] == "first_far":
            out[r["match_id"]][r["round"] - 1] = r["t"]
    return out


def your_games(matches: list[Json], mine: set[str], model: WinModel, site_alone: dict[str, dict[int, float]]) -> list[Json]:
    """Your ranked games oldest first, each with its habit events and their summed swing."""
    games = []
    for m in sorted((m for m in matches if ranked(m)), key=lambda m: m["metadata"].get("started_at") or ""):
        me = next((p for p in m["players"] if p["puuid"] in mine), None)
        rs = rounds_of(m)
        if me is None or not rs:
            continue
        md = m["metadata"]
        events = habit_events(m, rs, me["puuid"], model, site_alone.get(md["match_id"]))
        games.append({"match_id": md["match_id"], "map": md["map"]["name"], "date": (md.get("started_at") or "")[:10],
                      "agent": me["agent"]["name"], "rounds": len(rs), "costs": per_game(events), "events": events})
    return games


def lesson(costs: dict[str, list[float]]) -> str | None:
    """The fixable habit that cost the most this game."""
    worst = min((h for h in HABITS if h.fixable), key=lambda h: costs[h.key][0])
    return worst.key if costs[worst.key][0] < 0 else None


def cost_rows(costs: dict[str, list[float]]) -> list[Json]:
    """What cost you this game, biggest first; traded deaths and habits that didn't happen are left out."""
    rows = [{"habit": h.key, "label": h.label, "rounds": round(-costs[h.key][0], 2), "times": int(costs[h.key][1])}
            for h in HABITS if h.fixable and costs[h.key][1]]
    return sorted(rows, key=lambda r: -r["rounds"])


def focus(games: list[Json], evidence: Json, rank: str | None, replays: set[str]) -> Json | None:
    """The one corpus-checked habit where your games lose the most win probability compared with
    players in lobbies of your rank, with its per-game trend and its costliest moment you can watch."""
    habits = evidence.get("habits") or {}
    if not games or not habits:
        return None
    n = len(games)
    rows = []
    for h in HABITS:
        ev = habits.get(h.key) or {}
        if not ev.get("promotable"):
            continue
        peers = (ev["by_rank"].get(rank) if rank else None) or ev["all"]
        you = statistics.mean(-g["costs"][h.key][0] for g in games)
        gap = you + peers["per_game"]  # rounds a game you lose beyond a typical player at your rank
        z = gap / (peers["sd"] / math.sqrt(n)) if peers["sd"] else 0.0
        rows.append((h, ev, peers, you, gap, z))
    if not rows:
        return None
    clear = [r for r in rows if r[5] >= MIN_Z]
    h, ev, peers, you, gap, z = max(clear or rows, key=lambda r: r[4])

    def comparison(z: float, peers: Json) -> stats.Evidence:
        return (stats.normal(z, n, "Using the spread in this habit's cost across games")
                if peers["sd"] else stats.label(None, n))

    win_evidence = None
    if ev.get("won_with") is not None and ev.get("won_without") is not None:
        win_evidence = stats.rate_gap(ev["won_with"], ev.get("rounds_with", 0), ev["won_without"],
                                      ev.get("rounds_without", 0), "Counting each ranked round separately")
    trend = [{"match_id": g["match_id"], "map": g["map"], "date": g["date"], "agent": g["agent"], "replay": g["match_id"] in replays,
              "rounds_lost": round(-g["costs"][h.key][0], 2), "times": int(g["costs"][h.key][1]),
              "lesson": lesson(g["costs"])} for g in games]
    watchable = [(e, g) for g in games if g["match_id"] in replays for e in g["events"] if e.habit == h.key]
    worst = min(watchable, key=lambda x: x[0].swing, default=None)
    moment = None
    if worst:
        e, g = worst
        moment = {"match_id": g["match_id"], "map": g["map"], "date": g["date"], "round": e.round, "t": round(e.t_ms / 1000, 1),
                  "before": round(e.p_before, 2), "after": round(e.p_after, 2)}
    return {
        "habit": h.key, "label": h.label, "fix": h.fix, "games": n, "times": sum(t["times"] for t in trend),
        "you_per_game": round(you, 2), "peers_per_game": round(-peers["per_game"], 2), "gap_per_game": round(gap, 2),
        "peer_rank": rank if rank and ev["by_rank"].get(rank) else None, "peer_games": peers["games"],
        "clear": z >= MIN_Z, "z": round(z, 2), "evidence": stats.adjust(comparison(z, peers), len(rows)),
        "corpus": {"events": ev["events"], "won_with": ev["won_with"], "won_without": ev["won_without"], "evidence": win_evidence,
                   "low_ranks": None if ev["low_ranks"] is None else round(-ev["low_ranks"], 2),
                   "high_ranks": None if ev["high_ranks"] is None else round(-ev["high_ranks"], 2), "rank_rho": ev["rank_rho"],
                   "matches": (evidence.get("matches") or {}).get("corpus")},
        "trend": trend, "moment": moment,
        "checked": [{"habit": r[0].key, "label": r[0].label, "you": round(r[3], 2), "peers": round(-r[2]["per_game"], 2),
                     "z": round(r[5], 2), "evidence": comparison(r[5], r[2])}
                    for r in sorted(rows, key=lambda r: -r[4])],
    }


def write(data: Path) -> Json:
    out = build(data)
    tmp = data / "meta" / "swing.tmp"
    tmp.write_text(json.dumps(out, separators=(",", ":")), encoding="utf-8")
    tmp.replace(data / "meta" / "swing.json")
    return out


def load(data: Path) -> Json:
    path = data / "meta" / "swing.json"
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}


if __name__ == "__main__":
    out = write(Path(os.environ.get("TAPE_CLIENT_DATA", Path(__file__).resolve().parent / "data")))
    print(json.dumps({k: out[k] for k in ("matches", "seconds", "held_out")}, indent=1))
    for k, v in out["habits"].items():
        print(k, json.dumps({x: v.get(x) for x in ("rank_rho", "low_ranks", "high_ranks", "events", "mean_swing", "won_with", "won_without")}))
