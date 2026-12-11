"""Paired risk-slot replay, one independent job per season."""

from concurrent.futures import ProcessPoolExecutor
from datetime import timedelta
import json

import numpy as np
from research.league_sim.data import load_seasons
from research.league_sim.league import League, make_draws
from research.league_sim.projections import build_tables, preseason
from research.league_sim.rules import LeagueRules
from research.league_sim.title_policies import TitleLeague
from .boxes import HERE, STATS, anchors, estimate, save


class RiskLeague(TitleLeague):
    def _stream(self, i, k, fa_order, margin=0, **kwargs):
        if k:
            return League._stream(self, i, k, fa_order, **kwargs)
        period = self.t.periods[self.t.period_of[i]]
        playoff = period.kind == "playoff"
        if playoff:
            margin = 0
            kwargs["scope"] = 4
        team = self.teams[k]
        today = self.t.days[i]
        protected = {
            p
            for p, until in self.protected.items()
            if p in team.roster and until > today
        }
        original_ok = kwargs["drop_ok"]
        kwargs["drop_ok"] = lambda p: original_ok(p) and p not in protected
        if len(protected) < self.capacity and team.adds_left:
            bench = set(team.roster) - set(self.lineup(i, team.roster).values())
            bottom = sorted(team.roster, key=lambda p: (kwargs["drop_rank"](p), p))[
                : kwargs["scope"]
            ]
            drop = next(
                (p for p in bottom if p in bench and kwargs["drop_ok"](p)), None
            )
            if drop is not None:
                live = set(fa_order)
                add = next(
                    (
                        p
                        for p in self.candidates[i]
                        if p in live
                        and self._available(i, p, team, drop)
                        and kwargs["accept"](p)
                        and kwargs["final_check"](p)
                    ),
                    None,
                )
                if add is not None:
                    self._swap(i, k, add, drop)
                    self.protected[add] = today + timedelta(days=14)
                    protected.add(add)
                    kwargs["per_day"] -= 1
        League._stream(self, i, k, fa_order, margin, **kwargs)


def season_run(year):
    data = load_seasons(STATS, [year])[year]
    rules = LeagueRules()
    pre = preseason(data)
    t = build_tables(data, pre, rules)
    signals, _, _, teams = anchors(year, score=False)
    team_days = {team: sorted(cal) for team, cal in teams.items()}
    from bisect import bisect_left

    candidates = []
    for day in t.days:
        active = {}
        for team, days in team_days.items():
            pos = bisect_left(days, day)
            if pos and (day - days[pos - 1]).days <= 4:
                last = days[pos - 1]
                for p in teams[team][last]:
                    if (last, p) in signals:
                        active[p] = signals[last, p]
        candidates.append(sorted(active, key=lambda p: (-active[p], p)))
    punish = json.loads(
        (HERE.parent / "league_sim/protocol-dropscope-punish.json").read_text()
    )["punishment"]["modes"]["calibrated"]
    rows = []
    for rep in range(24):
        draws = make_draws(
            np.random.default_rng([1112, year, rep]), len(t.players), len(t.days), rules
        )
        under = {}

        def observe(league, i, lineups):
            period_id = t.period_of[i]
            period = t.periods[period_id]
            if period.kind == "regular" and i == (period.start + period.end) // 2:
                opp = league._opponent(period_id, 0)
                if league._win_probability(i, period.end, period_id, opp) <= 0.15:
                    under[period_id] = opp

        for capacity in (0, 1, 2):
            league = RiskLeague(
                t,
                pre,
                data.positions,
                rules,
                draws,
                ("market", "shipped"),
                punish=punish,
                variant={"draws": 200},
            )
            league.capacity, league.candidates, league.protected = (
                capacity,
                candidates,
                {},
            )
            r = league.run(observe if capacity == 0 else None)
            points = league.teams[0].period_points
            wins = sum(
                (points[k] > league.teams[o].period_points[k])
                + 0.5 * (points[k] == league.teams[o].period_points[k])
                for k, o in under.items()
            )
            rows.append(
                dict(
                    rep=rep,
                    capacity=capacity,
                    points=r.regular_points,
                    weekly=r.weekly_wins / r.weeks,
                    playoffs=int(r.playoffs),
                    title=int(r.title),
                    underdog_wins=wins,
                    underdog_n=len(under),
                )
            )
    return rows


if __name__ == "__main__":
    from .registration import register

    register("slots")

    years = range(2020, 2027)
    with ProcessPoolExecutor(3) as pool:
        rows = dict(zip(years, pool.map(season_run, years)))
    deltas = {}
    for year, season in rows.items():
        means = []
        for capacity in (0, 1, 2):
            subset = [r for r in season if r["capacity"] == capacity]
            m = {
                key: np.mean([r[key] for r in subset])
                for key in ("points", "weekly", "playoffs", "title")
            }
            m["underdog"] = sum(r["underdog_wins"] for r in subset) / sum(
                r["underdog_n"] for r in subset
            )
            means.append(m)
        deltas[year] = {
            f"{cap}_{key}": means[cap][key] - means[0][key]
            for cap in (1, 2)
            for key in means[0]
        }
    save(
        "slots",
        dict(
            years=deltas,
            rows=rows,
            dev={
                k: estimate([deltas[y][k] for y in range(2020, 2026)])
                for k in deltas[2020]
            },
        ),
    )
