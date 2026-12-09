"""Run from the repository root with python -m research.rotation_signals.boxes."""

from bisect import bisect_right
from collections import defaultdict
from datetime import date, timedelta
from pathlib import Path
import json

import numpy as np
from research.league_sim.data import _query
from research.league_sim.run import across

HERE = Path(__file__).resolve().parent
STATS = Path.home() / ".local/share/courtside/nba-stats"


def seasons(year):
    path = STATS / f"clean/box/season={year}/*.parquet"
    rows = _query(f"""SELECT game_date, espn_team_id team, espn_athlete_id pid, starter, minutes,
        pts+reb+2*ast+4*stl+4*blk-2*tov+2*fgm-fga+ftm-fta+fg3m fp
        FROM read_parquet('{path}') WHERE season_type=2 AND team_id IS NOT NULL
        AND espn_athlete_id IS NOT NULL ORDER BY game_date""")
    teams = defaultdict(lambda: defaultdict(dict))
    history = defaultdict(list)
    for r in rows:
        day = date.fromisoformat(r["game_date"])
        pid = int(r["pid"])
        game = teams[int(r["team"])][day]
        if (
            r["minutes"] not in ("NULL", "")
            and float(r["minutes"]) > 0
            and r["fp"] not in ("NULL", "")
        ):
            game[pid] = (
                float(r["minutes"]),
                float(r["fp"]),
                int(r["starter"] == "true"),
            )
            history[pid].append((day, float(r["fp"])))
    return teams, history


def anchors(year, score=True):
    teams, histories = seasons(year)
    signals, rotation, heat = {}, [], []
    for team, calendar in teams.items():
        days = sorted(calendar)
        games = [calendar[d] for d in days]
        players = sorted(set().union(*games))
        for j in range(10, len(days)):
            prior = games[j - 10 : j]
            minutes = {p: sum(g[p][0] for g in prior if p in g) for p in players}
            regulars = {p for p in players if minutes[p] >= 220}
            for p in games[j]:
                base = [g[p] for g in prior if p in g]
                if len(base) < 5:
                    continue
                m = minutes[p] / len(base)
                starts = sum(x[2] for x in base)
                prior_fp = sum(x[1] for x in base) / 10
                full = jump = gain = True
                for k in range(1, 4):
                    i = j + k - 1
                    if i >= len(days) or p not in games[i]:
                        break
                    d = days[i]
                    cur = games[i][p]
                    jump &= cur[0] >= m + 6
                    gain &= cur[0] >= m + 6 or (starts <= 2 and bool(cur[2]))
                    full &= regulars.issubset(games[i])
                    steady = k == 1 and abs(cur[0] - m) <= 2 and cur[2] == (starts > 5)
                    if not gain and not steady:
                        break
                    hot = False
                    if k == 2:
                        hist = [(day, fp) for day, fp in histories[p] if day <= d]
                        fps = [fp for _, fp in hist]
                        low = min(cur[1], games[j][p][1])
                        hot = (
                            jump
                            and sum(day > d - timedelta(days=15) for day, _ in hist)
                            >= 3
                            and (
                                low >= 40
                                or (
                                    len(fps) >= 12 and low >= np.quantile(fps[:-2], 0.9)
                                )
                            )
                        )
                        last = sum(fps[-5:]) / 5
                        recent = [
                            fp for day, fp in hist if day > d - timedelta(days=15)
                        ][-5:]
                        obs = max(
                            0, (sum(recent) / len(recent) + sum(fps) / len(fps)) / 2
                        )
                        if (gain and full) or hot:
                            signals[d, p] = last
                    if not score:
                        continue
                    for h in (14, 28):
                        end = d + timedelta(days=h)
                        if end > days[-1]:
                            continue
                        future = games[i + 1 : bisect_right(days, end)]
                        if not future:
                            continue
                        actual = sum(g[p][1] for g in future if p in g) / len(future)
                        mins = sum(g[p][0] for g in future if p in g) / len(future)
                        group = ("full" if full else "absent") if gain else "steady"
                        rotation.append(
                            (
                                k,
                                h,
                                int(m // 5),
                                group,
                                mins - minutes[p] / 10,
                                actual - prior_fp,
                            )
                        )
                        if hot:
                            heat.append((h, actual, last, obs))
    return signals, rotation, heat, teams


def estimate(values):
    avg, hw = across(values)
    return [round(v, 3) for v in (avg, avg - hw, avg + hw)]


def summarize(rotation, heat):
    cells = defaultdict(list)
    for k, h, b, g, min_gain, fp_gain in rotation:
        cells[k, h, b, g].append((min_gain, fp_gain))
    out = {}
    for k in (1, 2, 3):
        for h in (14, 28):
            sums = np.zeros((3, 2))
            n = 0
            for b in range(12):
                groups = [
                    cells[k, h, b, "full"],
                    cells[k, h, b, "absent"],
                    cells[1, h, b, "steady"],
                ]
                if all(groups):
                    count = len(groups[0])
                    sums += count * np.array([np.mean(rows, axis=0) for rows in groups])
                    n += count
            for group, row in zip(
                ("full", "vs_absent", "vs_steady"),
                (sums[0], sums[0] - sums[1], sums[0] - sums[2]),
            ):
                for name, v in zip(("min", "fp"), row / n):
                    out[f"{k}_{h}_{group}_{name}"] = float(v)
            out[f"{k}_{h}_n"] = n
    for h in (14, 28):
        a, l, o = np.array([r[1:] for r in heat if r[0] == h]).T
        for key, val in dict(
            n=len(a),
            actual=a.mean(),
            last_bias=(l - a).mean(),
            observed_bias=(o - a).mean(),
            last_mae=np.abs(l - a).mean(),
            observed_mae=np.abs(o - a).mean(),
            last_advantage=(np.abs(o - a) - np.abs(l - a)).mean(),
        ).items():
            out[f"heat_{h}_{key}"] = float(val)
    return out


def save(name, data):
    (HERE / f"results-{name}.json").write_text(
        json.dumps(data, indent=2, allow_nan=False) + "\n"
    )


if __name__ == "__main__":
    from .registration import register

    register("rotation", "heat")

    years = {}
    for year in range(2020, 2027):
        _, rot, heat, _ = anchors(year)
        years[year] = summarize(rot, heat)
    save(
        "boxes",
        dict(
            years=years,
            dev={
                k: estimate([years[y][k] for y in range(2020, 2026)])
                for k in years[2020]
            },
        ),
    )
