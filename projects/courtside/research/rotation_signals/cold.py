"""cold-slump-v1 (protocol-cold.json). Run from the repository root with python -m research.rotation_signals.cold."""

from collections import defaultdict
from datetime import date, timedelta
from pathlib import Path
import json

import numpy as np
from research.league_sim.data import _query
from research.league_sim.run import across

HERE = Path(__file__).resolve().parent
STATS = Path.home() / ".local/share/courtside/nba-stats"
HORIZONS = (14, 28)


def season(year):
    """{pid: [(day, team, minutes, fp)]} played games, {team: sorted team game days}, last box day."""
    path = STATS / f"clean/box/season={year}/*.parquet"
    rows = _query(f"""SELECT game_date, espn_team_id team, espn_athlete_id pid, minutes,
        pts+reb+2*ast+4*stl+4*blk-2*tov+2*fgm-fga+ftm-fta+fg3m fp
        FROM read_parquet('{path}') WHERE season_type=2 AND team_id IS NOT NULL
        AND espn_athlete_id IS NOT NULL ORDER BY game_date""")
    games, team_days = defaultdict(list), defaultdict(set)
    for r in rows:
        day, team = date.fromisoformat(r["game_date"]), int(r["team"])
        team_days[team].add(day)
        if r["minutes"] not in ("NULL", "") and float(r["minutes"]) > 0 and r["fp"] not in ("NULL", ""):
            games[int(r["pid"])].append((day, team, float(r["minutes"]), float(r["fp"])))
    last = max(max(d) for d in team_days.values())
    return games, {t: sorted(d) for t, d in team_days.items()}, last


def anchors(year):
    games, team_days, last_day = season(year)
    out = []
    for pid, played in games.items():
        played.sort()
        next_ok = {"held": 0, "down": 0}
        for i in range(9, len(played)):
            d, team = played[i][0], played[i][1]
            upto = played[: i + 1]
            window = [g for g in upto if g[0] > d - timedelta(days=15)][-5:]
            trailing = upto[: len(upto) - len(window)]
            if len(window) < 3 or len(trailing) < 5:
                continue
            r = np.mean([g[3] for g in trailing])
            w = np.mean([g[3] for g in window])
            if r < 20 or w > 0.8 * r:
                continue
            group = "held" if np.mean([g[2] for g in window]) >= 0.9 * np.mean([g[2] for g in trailing]) else "down"
            if i < next_ok[group]:
                continue
            season_mean = np.mean([g[3] for g in upto])
            row = dict(group=group, n=len(upto), depth=w / r, observed=max(0.0, (w + season_mean) / 2),
                       candidate=max(0.0, r - 0.25 * (r - w)), season=season_mean, trailing=r)
            scored = False
            for h in HORIZONS:
                end = d + timedelta(days=h)
                if end > last_day:
                    continue
                future = [g for g in played[i + 1 :] if d < g[0] <= end]
                if any(g[1] != team for g in future) or len(future) < 3:
                    continue
                team_games = sum(d < x <= end for x in team_days[team])
                row[f"actual_{h}"] = float(np.mean([g[3] for g in future]))
                row[f"share_{h}"] = len(future) / team_games if team_games else None
                scored = True
            if scored:
                out.append(row)
                next_ok[group] = i + 10
    return out


def summarize(rows):
    out = {}
    subsets = {
        "held": lambda r: r["group"] == "held",
        "held_early": lambda r: r["group"] == "held" and r["n"] < 20,
        "held_deep": lambda r: r["group"] == "held" and r["depth"] <= 0.6,
        "down": lambda r: r["group"] == "down",
    }
    for name, keep in subsets.items():
        for h in HORIZONS:
            sub = [r for r in rows if keep(r) and f"actual_{h}" in r]
            if not sub:
                continue
            a = np.array([r[f"actual_{h}"] for r in sub])
            cell = {"n": len(sub), "actual": float(a.mean()),
                    "played_share": float(np.mean([r[f"share_{h}"] for r in sub if r[f"share_{h}"] is not None]))}
            for p in ("observed", "candidate", "season", "trailing"):
                x = np.array([r[p] for r in sub])
                cell[f"{p}_bias"] = float((x - a).mean())
                cell[f"{p}_mae"] = float(np.abs(x - a).mean())
            cell["advantage"] = cell["observed_mae"] - cell["candidate_mae"]
            cell["season_advantage"] = cell["observed_mae"] - cell["season_mae"]
            out[f"{name}_{h}"] = cell
    return out


def estimate(values):
    avg, hw = across(values)
    return [round(v, 3) for v in (avg, avg - hw, avg + hw)]


if __name__ == "__main__":
    from courtside.research_looks import record

    ledger = Path(__file__).resolve().parents[1] / "looks.jsonl"
    looks = [record("cold-slump-v1", split, reused=True, path=ledger,
                    note="Data repair rerun: All-Star exhibition rows dropped from the loader (team_id IS NOT NULL); "
                         "protocol and constants unchanged. First pass: results-cold-before-exhibition-fix.json.")
             for split in ("box-history:2013-2025", "box-form:2026")]
    years = {y: summarize(anchors(y)) for y in range(2020, 2027)}
    dev = {}
    for cell in years[2020]:
        for key in years[2020][cell]:
            vals = [years[y].get(cell, {}).get(key) for y in range(2020, 2026)]
            if all(isinstance(v, float) for v in vals):
                dev[f"{cell}.{key}"] = estimate(vals)
    lo, mean = dev["held_14.advantage"][1], dev["held_14.advantage"][0]
    exposed = years[2026]["held_14"]["advantage"]
    verdict = "pass" if lo > 0 and mean >= 0.5 and exposed > 0 else "fail"
    (HERE / "results-cold.json").write_text(json.dumps(
        dict(protocol="research/rotation_signals/protocol-cold.json", looks=looks, verdict=verdict,
             years=years, dev=dev), indent=2, allow_nan=False) + "\n")
    print(verdict, "held_14 advantage", dev["held_14.advantage"], "2026", round(exposed, 3))
