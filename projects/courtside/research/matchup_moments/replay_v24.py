"""matchup v2.2 with OUT return credit by games missed, plus team-scale refits, on identical league-sim
moments (matchup-moments-v24, protocol-v24.json).

v2.2 gives every OUT player `out_return` .15 per game after `OUT_WAIT_DAYS`. The candidate replaces that
flat value with a curve by straight team games missed before the freeze (`missed_games`, cap 40), fit on
seasons 2011-2019 (`fit_curve`), never on a scored season. Everything else is `MomentsV22`'s: the
streaming-credit fit data (freezes, pairs) keep v2.2's availability, so both arms stream from one fit.
Each config (curve, sigma, spread) reruns `simulation._trial_totals` on its own days and stream sides.
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from courtside import streaming_credit
from courtside.forecast_model import OUT_WAIT_DAYS, availability
from courtside.simulation import _trial_totals
from research.league_sim.league import League, assign
from research.league_sim.rules import STARTING_SLOTS

from .replay import CV, SEED
from .replay_v22 import MomentsV22, _margin, missed_games

BINS = ((2, 2), (3, 5), (6, 10), (11, 40))   # straight team games missed at the freeze
MISSED_CAP = 40
FIT_MIN_PPG = 15.0
FIT_OFFSETS = range(OUT_WAIT_DAYS + 1, 7)    # the days v2.2 credits out_return within a week


def bin_of(missed: int) -> int:
    return next(k for k, (lo, hi) in enumerate(BINS) if missed <= hi)


def fit_curve(tables) -> dict:
    """Later-game play rate of OUT-at-freeze players (as-of ppg >= 15) by games missed, pooled over seasons."""
    played = [0] * len(BINS)
    games = [0] * len(BINS)
    for t in tables:
        days = len(t.days)
        for i in range(days):
            for j in np.where(t.out[i] & (t.ppg[i] >= FIT_MIN_PPG))[0]:
                k = bin_of(missed_games(t, i, j, cap=MISSED_CAP))
                for off in FIT_OFFSETS:
                    d = i + off
                    if d < days and t.has_game[d, j]:
                        games[k] += 1
                        played[k] += bool(t.played[d, j])
    return {'bins': [list(b) for b in BINS], 'rate': [p / g for p, g in zip(played, games)],
            'games': games, 'played': played}


def key(curve: str, sigma: float, spread: float) -> str:
    return f'{curve}/{sigma:g}/{spread:g}'


@dataclass
class MomentsV24(MomentsV22):
    configs: tuple[tuple[str, float, float], ...] = ()
    rates: tuple[float, ...] = ()

    def _chance_curve(self, t, i: int, d: int, j: int, status: str, missed: int, k: int) -> float:
        if status != 'OUT':
            return self._chance(t, i, d, j, status, missed, k)
        out_return = self.rates[bin_of(min(missed, MISSED_CAP))]
        return availability(status, t.days[d].isoformat(), t.days[i].isoformat(), next_game=k == 0,
                            out_return=out_return)['p_play']

    def _day_curve(self, league: League, i: int, d: int, pair, lineups, factor) -> dict:
        t = league.t
        sides = []
        for team in pair:
            candidates = (list(lineups[team].values()) if d == i else
                          [p for p in league.teams[team].roster if t.has_game[d, t.index[p]]])
            rows = []
            for p in candidates:
                j = t.index[p]
                status = 'OUT' if t.out[i, j] else 'ACTIVE'
                k = int(t.has_game[i:d, j].sum())
                cap = MISSED_CAP if status == 'OUT' else 6
                chance = self._chance_curve(t, i, d, j, status, missed_games(t, i, j, cap=cap), k)
                if chance == 0:
                    continue
                rows.append({'id': p, 'mean': max(0.0, float(t.ppg[i, j])) * factor, 'p_play': chance})
            if d != i:
                ranked = sorted(rows, key=lambda r: (-r['mean'] * r['p_play'], r['id']))
                chosen = set(assign([r['id'] for r in ranked], STARTING_SLOTS, league.positions).values())
                rows = [r for r in ranked if r['id'] in chosen]
            sides.append(rows)
        return {'date': t.days[d].isoformat(), 'index': d, 'players': sides}

    def observe(self, league: League, i: int, lineups: list[dict[int, int]]) -> None:
        t = league.t
        k = t.period_of[i]
        for team, owner in enumerate(league.teams):   # adds made today (before lineups locked)
            new = owner.adds - self._last_adds.get(team, 0)
            if new:
                self._period_adds[(team, k)] = self._period_adds.get((team, k), 0) + new
                self._last_adds[team] = owner.adds
        self._settle(league, i)
        self._last_focal = (i, list(lineups[self.focal].values()))
        period = t.periods[k]
        if period.kind == 'regular':
            fitted = self._fit(league, k)
            factor = self.shrink()
            through = t.days[period.end]
            for a, b in league.draws.schedule[period.round]:
                build = {'flat': self._day22, 'missed': self._day_curve}
                curves = sorted({c for c, _, _ in self.configs})
                days = {c: [build[c](league, i, d, (a, b), lineups, factor) for d in range(i, period.end + 1)]
                        for c in curves}
                scores = [league.teams[a].period_points.get(k, 0.0), league.teams[b].period_points.get(k, 0.0)]
                replacement = self._replacement(league, i, period, factor)
                streams = {c: [streaming_credit.side([{'date': d['date'], 'players': d['players'][s]} for d in days[c]],
                                                     q=streaming_credit.propensity(fitted, team),
                                                     adds_left=league.teams[team].adds_left,
                                                     fills_per_add=fitted['fills_per_add'], replacement=replacement,
                                                     slots_n=len(STARTING_SLOTS))
                               for s, team in enumerate((a, b))] for c in curves}
                row = {'period': k, 'week': period.round, 'i': i, 'pair': (a, b),
                       'days_left': (through - t.days[i]).days + 1, 'game_days_left': period.end - i + 1,
                       'shrink': factor, 'banked': scores}
                caches: dict = {}
                for curve, sigma, spread in self.configs:
                    wins, margins = _trial_totals(days[curve], scores, cv=CV, bias=sigma, trials=self.trials,
                                                  seed=SEED, streams=streams[curve], spread=spread,
                                                  draw_cache=caches.setdefault((curve, spread), {}))
                    row[f'p@{key(curve, sigma, spread)}'] = float(np.mean(wins[-1]))
                    row[f'margin@{key(curve, sigma, spread)}'] = _margin(margins)
                self.pending.append(row)
        self._record(league, i, lineups)


def replay(league: League, trials: int, configs, rates) -> list[dict]:
    moments = MomentsV24(trials, configs=tuple(configs), rates=tuple(rates))
    league.run(lambda lg, i, lineups: moments.observe(lg, i, lineups))
    return moments.finish(league, {})
