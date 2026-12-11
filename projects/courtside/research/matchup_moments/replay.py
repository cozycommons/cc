"""Matchup v2 win odds at every day boundary of a league-sim week (matchup-moments-v1).

`league_sim` plays a past season as a 12-team league. Before each regular-season day's points
are read, `Moments.observe` builds the same inputs matchup v2 freezes (banked scores, today's
set lineup, future legal lineups from today's roster) and calls the live simulation code
(`courtside.simulation._trial_totals`, `forecast_model.availability`, the shrink formula).
Substitutions, because history has no ESPN payloads (docs/forecast-v2.md#historical-moment-replay):

- mean: league-sim's as-of in-season shrunk baseline stands in for ESPN's season projection;
- status: box absence (missed the team's last two games) is OUT, everyone else ACTIVE; no DTD,
  no injury-feed return dates;
- shrink: the live formula (prior 50, clamp .75-1) fit on the focal team's played starters before
  today against the stand-in projection;
- eligibility: one listed position per player (league-sim's rule), not ESPN's slots;
- no in-game captures: box scores carry no clock.

Outcomes are read only by `finish`, after the league has run. Each forecast row also records
the part of the realized error from the frozen lineup's availability, its per-game means, and
players who were not in the frozen lineup (adds, lineup choices), so a miscalibration can be traced.
"""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from courtside.backtest import normal_baseline
from courtside.forecast_model import availability
from courtside.simulation import _trial_totals
from research.league_sim.league import League, assign
from research.league_sim.rules import STARTING_SLOTS

CV, BIAS, SEED = .5, .1, 71        # the live replays' frozen values
SHRINK_PRIOR = 50                  # docs/forecast-v2.md, November 1 prior adjustment
QUANTILES = (.05, .1, .25, .5, .75, .9, .95)


@dataclass
class Moments:
    trials: int
    focal: int = 0
    pending: list[dict] = field(default_factory=list)
    _shrink_sum: list[float] = field(default_factory=lambda: [0.0, 0.0])   # actual, baseline
    _shrink_n: int = 0
    _last_focal: tuple[int, list[int]] | None = None

    def shrink(self) -> float:
        actual, baseline = self._shrink_sum
        n = self._shrink_n
        if not n or baseline <= 0:
            return 1.0
        weight = n / (n + SHRINK_PRIOR)
        return max(.75, min(1.0, 1 + weight * (actual / baseline - 1)))

    def _settle(self, league: League, i: int) -> None:
        """Fold the focal team's starters from the previous game day: outcomes strictly before i."""
        if self._last_focal is None:
            return
        day, starters = self._last_focal
        assert day < i
        t = league.t
        for p in starters:
            j = t.index[p]
            if t.out[day, j] or not t.played[day, j]:
                continue   # live fit: ACTIVE starters who played; DNPs excluded
            self._shrink_sum[0] += float(t.fpts[day, j])
            self._shrink_sum[1] += float(t.ppg[day, j])
            self._shrink_n += 1
        self._last_focal = None

    def observe(self, league: League, i: int, lineups: list[dict[int, int]]) -> None:
        self._settle(league, i)
        self._last_focal = (i, list(lineups[self.focal].values()))
        t = league.t
        k = t.period_of[i]
        period = t.periods[k]
        if period.kind != 'regular':
            return
        factor = self.shrink()
        through = t.days[period.end]
        for a, b in league.draws.schedule[period.round]:
            days = [self._day(league, i, d, (a, b), lineups, factor) for d in range(i, period.end + 1)]
            scores = [league.teams[a].period_points.get(k, 0.0), league.teams[b].period_points.get(k, 0.0)]
            row = {'scores': scores, 'days': days}
            wins, margins = _trial_totals(days, scores, cv=CV, bias=BIAS, trials=self.trials, seed=SEED)
            margins = np.asarray(margins)
            expected = [scores[s] + sum(p['mean'] * p['p_play'] for day in days for p in day['players'][s])
                        for s in range(2)]
            self.pending.append({
                'period': k, 'week': period.round, 'i': i, 'pair': (a, b),
                'days_left': (through - t.days[i]).days + 1, 'game_days_left': period.end - i + 1,
                'v2': float(np.mean(wins[-1])), 'normal': normal_baseline(row), 'shrink': factor,
                'banked': scores, 'expected': expected, 'margin_mean': float(margins.mean()),
                'margin_sd': float(margins.std()), 'margin_q': np.quantile(margins, QUANTILES).tolist(),
                'selected': [[(p['id'], day['index'], p['mean'], p['p_play']) for p in day['players'][s]]
                             for day in days for s in range(2)]})

    def _day(self, league: League, i: int, d: int, pair, lineups, factor) -> dict:
        t = league.t
        today, day = t.days[i], t.days[d]
        sides = []
        for team in pair:
            if d == i:
                candidates = list(lineups[team].values())   # today: the lineup as set
            else:
                candidates = [p for p in league.teams[team].roster if t.has_game[d, t.index[p]]]
            rows = []
            for p in candidates:
                j = t.index[p]
                status = 'OUT' if t.out[i, j] else 'ACTIVE'
                next_game = d == i or not t.has_game[i:d, j].any()
                chance = availability(status, day.isoformat(), today.isoformat(), next_game=next_game)['p_play']
                if chance == 0:
                    continue
                rows.append({'id': p, 'mean': max(0.0, float(t.ppg[i, j])) * factor, 'p_play': chance})
            if d != i:
                ranked = sorted(rows, key=lambda r: (-r['mean'] * r['p_play'], r['id']))
                chosen = set(assign([r['id'] for r in ranked], STARTING_SLOTS, league.positions).values())
                rows = [r for r in ranked if r['id'] in chosen]
            sides.append(rows)
        return {'date': day.isoformat(), 'index': d, 'players': sides}

    def finish(self, league: League, lineup_log: dict[tuple[int, int], dict[int, int]]) -> list[dict]:
        """Score pending forecasts once the league has run. `lineup_log[(day, team)]` is slot -> player."""
        t = league.t
        out = []
        for f in self.pending:
            k, (a, b) = f['period'], f['pair']
            final = [league.teams[a].period_points.get(k, 0.0), league.teams[b].period_points.get(k, 0.0)]
            if final[0] == final[1]:
                continue
            period = t.periods[k]
            parts = []
            for s, team in enumerate((a, b)):
                chosen = [x for idx, x in enumerate(f['selected']) if idx % 2 == s]
                avail_err = mean_err = sel_real = 0.0
                for side_rows in chosen:
                    for p, d, mean, p_play in side_rows:
                        j = t.index[p]
                        played = bool(t.played[d, j])
                        avail_err += (played - p_play) * mean
                        if played:
                            mean_err += float(t.fpts[d, j]) - mean
                            sel_real += float(t.fpts[d, j])
                actual_rest = final[s] - f['banked'][s]
                parts.append({'availability': avail_err, 'mean': mean_err,
                              'roster': actual_rest - sel_real,
                              'starts_expected': sum(p_play for rows in chosen for *_, p_play in rows),
                              'starts_selected_played': sum(bool(t.played[d, t.index[p]]) for rows in chosen
                                                            for p, d, *_ in rows),
                              'starts_actual': sum(bool(t.played[d, t.index[p]])
                                                   for d in range(f['i'], period.end + 1)
                                                   for p in lineup_log[(d, team)].values())})
            margin = final[0] - final[1]
            row = {key: f[key] for key in ('week', 'i', 'days_left', 'game_days_left', 'v2', 'normal', 'shrink',
                                           'expected', 'margin_mean', 'margin_sd', 'margin_q')}
            row.update(pair=list(f['pair']), y=int(margin > 0), final=final, margin=margin,
                       pit_below=sum(q < margin for q in f['margin_q']), parts=parts)
            out.append(row)
        return out


def replay(league: League, trials: int) -> list[dict]:
    """Run one league with the observer; return scored forecast rows."""
    moments = Moments(trials)
    log: dict[tuple[int, int], dict[int, int]] = {}

    def observer(lg: League, i: int, lineups: list[dict[int, int]]) -> None:
        for team, owner in enumerate(lineups):
            log[(i, team)] = owner
        moments.observe(lg, i, lineups)

    league.run(observer)
    return moments.finish(league, log)
