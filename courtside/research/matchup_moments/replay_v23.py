"""matchup v2.2 and its team-scale / player-CV refits on identical league-sim moments
(matchup-moments-v23, protocol-v23.json).

Inputs are matchup v2.2's exactly (`MomentsV22`: recent-missed-v1 days, streaming-credit-v1 sides as of
day i). Each config (sigma, spread) reruns `simulation._trial_totals` on those inputs with the team-scale
SD `bias=sigma` and the player CV multiplier `spread`; v2.2 is (.10, MATCHUP_V22_SPREAD). Player draws do
not depend on sigma, so configs sharing a spread share one draw cache per event.
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from courtside import streaming_credit
from courtside.simulation import _trial_totals
from research.league_sim.league import League
from research.league_sim.rules import STARTING_SLOTS

from .replay import CV, SEED
from .replay_v22 import MomentsV22, _margin


def key(sigma: float, spread: float) -> str:
    return f'{sigma:g}/{spread:g}'


@dataclass
class MomentsV23(MomentsV22):
    configs: tuple[tuple[float, float], ...] = ()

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
                days = [self._day22(league, i, d, (a, b), lineups, factor) for d in range(i, period.end + 1)]
                scores = [league.teams[a].period_points.get(k, 0.0), league.teams[b].period_points.get(k, 0.0)]
                replacement = self._replacement(league, i, period, factor)
                streams = [streaming_credit.side([{'date': d['date'], 'players': d['players'][s]} for d in days],
                                                 q=streaming_credit.propensity(fitted, team),
                                                 adds_left=league.teams[team].adds_left,
                                                 fills_per_add=fitted['fills_per_add'], replacement=replacement,
                                                 slots_n=len(STARTING_SLOTS))
                           for s, team in enumerate((a, b))]
                row = {'period': k, 'week': period.round, 'i': i, 'pair': (a, b),
                       'days_left': (through - t.days[i]).days + 1, 'game_days_left': period.end - i + 1,
                       'shrink': factor, 'banked': scores}
                caches: dict = {}
                for sigma, spread in self.configs:
                    wins, margins = _trial_totals(days, scores, cv=CV, bias=sigma, trials=self.trials, seed=SEED,
                                                  streams=streams, spread=spread,
                                                  draw_cache=caches.setdefault(spread, {}))
                    row[f'p@{key(sigma, spread)}'] = float(np.mean(wins[-1]))
                    row[f'margin@{key(sigma, spread)}'] = _margin(margins)
                self.pending.append(row)
        self._record(league, i, lineups)


def replay(league: League, trials: int, configs) -> list[dict]:
    moments = MomentsV23(trials, configs=tuple(configs))
    league.run(lambda lg, i, lineups: moments.observe(lg, i, lineups))
    return moments.finish(league, {})
