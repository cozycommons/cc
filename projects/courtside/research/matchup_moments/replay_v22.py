"""Matchup v2 and v2.2 on identical league-sim moments (matchup-moments-v22, protocol-v22.json).

Same observer as replay.py (`Moments`), plus matchup v2.2's three changes on the same inputs:

- recent-missed-v1: an ACTIVE player's straight team games without a box line before day i
  (`forecast_model.availability(missed=, game_index=)`). Box-absence OUT players keep their rule.
- streaming-credit-v1: each team's propensity is fit **as of day i inside this simulated league**
  (`streaming_credit.fit`, the live estimator) from freeze pairs: each earlier day's roster, its open
  starts on later days, and who actually started there. The league's robots stream more than our
  league-mates; the mechanism, not our managers' rates, is what this replay can test. Adds left are the
  team's counter after day i's moves; replacement is the mean of the five best free agents with a game
  that day (as-of shrunk baseline x the focal shrink), playing at the ACTIVE next-game rate.
- spread: `simulation.player_draws(spread=)` with forecast_model.MATCHUP_V22_SPREAD unless overridden.

Fills on day i are read from day i's locked lineups (known before its points). No outcome of day i
or later is read before `finish`.
"""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from courtside import streaming_credit
from courtside.forecast_model import MATCHUP_V22_SPREAD, availability
from courtside.simulation import _trial_totals
from research.league_sim.league import League, assign
from research.league_sim.rules import STARTING_SLOTS

from .replay import BIAS, CV, QUANTILES, SEED, Moments


def missed_games(t, i: int, j: int, cap: int = 6) -> int:
    """Straight team games before day i that player j did not play (box history only)."""
    n = 0
    for d in range(i - 1, -1, -1):
        if not t.has_game[d, j]:
            continue
        if t.played[d, j]:
            break
        n += 1
        if n >= cap:
            break
    return n


@dataclass
class MomentsV22(Moments):
    spreads: tuple[float, ...] = (MATCHUP_V22_SPREAD,)
    _freezes: list[tuple] = field(default_factory=list)      # (team, period, i, roster, {d: open})
    _pairs: list[tuple] = field(default_factory=list)        # (team, period, i, d, open, filled)
    _starts: set = field(default_factory=set)                # (team, period) frozen at the period's first day
    _period_adds: dict = field(default_factory=dict)         # (team, period) -> adds made in the period
    _last_adds: dict = field(default_factory=dict)           # team -> its add count at the last observation

    def _chance(self, t, i: int, d: int, j: int, status: str, missed: int, k: int) -> float:
        return availability(status, t.days[d].isoformat(), t.days[i].isoformat(), next_game=k == 0,
                            missed=missed if status == 'ACTIVE' else None, game_index=k)['p_play']

    def _open(self, league: League, i: int, d: int, roster) -> int:
        t = league.t
        playing = []
        for p in roster:
            j = t.index[p]
            if not t.has_game[d, j]:
                continue
            status = 'OUT' if t.out[i, j] else 'ACTIVE'
            k = int(t.has_game[i:d, j].sum())
            if self._chance(t, i, d, j, status, missed_games(t, i, j), k) >= streaming_credit.OPEN_P:
                playing.append(p)
        return len(STARTING_SLOTS) - len(assign(playing, STARTING_SLOTS, league.positions))

    def _record(self, league: League, i: int, lineups) -> None:
        """Fill today's pairs from locked lineups, then freeze today's rosters."""
        t = league.t
        k = t.period_of[i]
        for team, period, i0, roster, opens in self._freezes:
            if period == k and i in opens:
                o = opens[i]
                filled = sum(p not in roster for p in lineups[team].values())
                self._pairs.append((team, period, i0, i, o, min(o, filled)))
        period = t.periods[k]
        for team, owner in enumerate(league.teams):
            if i == period.start:
                self._starts.add((team, k))
            roster = frozenset(owner.roster)
            if owner.adds_left <= 0:
                continue
            opens = {d: o for d in range(i + 1, period.end + 1) if (o := self._open(league, i, d, roster))}
            if opens:
                self._freezes.append((team, k, i, roster, opens))

    def _fit(self, league: League, k_now: int) -> dict:
        cover: dict = {}
        for team, _, _, d, _, _ in self._pairs:
            cover[(team, d)] = cover.get((team, d), 0) + 1
        pairs = [(team, 1 / cover[(team, d)], o, f) for team, _, _, d, o, f in self._pairs]
        adds = []
        t = league.t
        for team, k in self._starts:
            if k >= k_now:
                continue
            start = t.periods[k].start
            credited = sum(f for tm, kk, i0, _, _, f in self._pairs if tm == team and kk == k and i0 == start)
            used = self._period_adds.get((team, k), 0)
            adds.append((team, credited, used))
        return streaming_credit.fit(pairs, adds)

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
                v2_days = [self._day(league, i, d, (a, b), lineups, factor) for d in range(i, period.end + 1)]
                days = [self._day22(league, i, d, (a, b), lineups, factor) for d in range(i, period.end + 1)]
                scores = [league.teams[a].period_points.get(k, 0.0), league.teams[b].period_points.get(k, 0.0)]
                replacement = self._replacement(league, i, period, factor)
                streams = [streaming_credit.side([{'date': d['date'], 'players': d['players'][s]} for d in days],
                                                 q=streaming_credit.propensity(fitted, team),
                                                 adds_left=league.teams[team].adds_left,
                                                 fills_per_add=fitted['fills_per_add'], replacement=replacement,
                                                 slots_n=len(STARTING_SLOTS))
                           for s, team in enumerate((a, b))]
                wins, margins = _trial_totals(v2_days, scores, cv=CV, bias=BIAS, trials=self.trials, seed=SEED)
                row = {'period': k, 'week': period.round, 'i': i, 'pair': (a, b),
                       'days_left': (through - t.days[i]).days + 1, 'game_days_left': period.end - i + 1,
                       'v2': float(np.mean(wins[-1])), 'shrink': factor, 'banked': scores,
                       'v2_margin': _margin(margins), 'q': [s['q'] for s in streams],
                       'adds_left': [s['adds_left'] for s in streams], 'budget': [s['budget'] for s in streams],
                       'open': [sum(d['open'] for d in s['days']) for s in streams],
                       'league_q': fitted['league'], 'fills_per_add': fitted['fills_per_add']}
                for spread in self.spreads:
                    streamed = [{}, {}]
                    wins, margins = _trial_totals(days, scores, cv=CV, bias=BIAS, trials=self.trials, seed=SEED,
                                                  streams=streams, spread=spread, stream_points=streamed)
                    row[f'v22@{spread}'] = float(np.mean(wins[-1]))
                    row[f'v22_margin@{spread}'] = _margin(margins)
                    row['stream_points'] = [sum(s.values()) for s in streamed]
                row['expected_v2'] = [scores[s] + sum(p['mean'] * p['p_play'] for d in v2_days for p in d['players'][s])
                                      for s in range(2)]
                row['expected'] = [scores[s] + sum(p['mean'] * p['p_play'] for d in days for p in d['players'][s])
                                   + row['stream_points'][s] for s in range(2)]
                self.pending.append(row)
        self._record(league, i, lineups)

    def _day22(self, league: League, i: int, d: int, pair, lineups, factor) -> dict:
        t = league.t
        today, day = t.days[i], t.days[d]
        sides = []
        for team in pair:
            candidates = (list(lineups[team].values()) if d == i else
                          [p for p in league.teams[team].roster if t.has_game[d, t.index[p]]])
            rows = []
            for p in candidates:
                j = t.index[p]
                status = 'OUT' if t.out[i, j] else 'ACTIVE'
                k = int(t.has_game[i:d, j].sum())
                chance = self._chance(t, i, d, j, status, missed_games(t, i, j), k)
                if chance == 0:
                    continue
                rows.append({'id': p, 'mean': max(0.0, float(t.ppg[i, j])) * factor, 'p_play': chance})
            if d != i:
                ranked = sorted(rows, key=lambda r: (-r['mean'] * r['p_play'], r['id']))
                chosen = set(assign([r['id'] for r in ranked], STARTING_SLOTS, league.positions).values())
                rows = [r for r in ranked if r['id'] in chosen]
            sides.append(rows)
        return {'date': day.isoformat(), 'index': d, 'players': sides}

    def _replacement(self, league: League, i: int, period, factor) -> dict:
        t = league.t
        out = {}
        free = np.array([p not in league.rostered for p in t.players])
        for d in range(i + 1, period.end + 1):
            mask = free & t.has_game[d] & ~t.out[i]
            values = np.sort(np.maximum(0, t.ppg[i][mask]))[::-1][:streaming_credit.REPLACEMENT_TOP]
            if len(values):
                day = t.days[d].isoformat()
                out[day] = {'mean': float(values.mean()) * factor, 'n': len(values),
                            'p_play': availability('ACTIVE', day, day, next_game=True)['p_play']}
        return out

    def finish(self, league: League, lineup_log) -> list[dict]:
        out = []
        for f in self.pending:
            k, (a, b) = f['period'], f['pair']
            final = [league.teams[a].period_points.get(k, 0.0), league.teams[b].period_points.get(k, 0.0)]
            if final[0] == final[1]:
                continue
            margin = final[0] - final[1]
            row = {key: v for key, v in f.items() if key not in ('pair',)}
            row.update(pair=list(f['pair']), y=int(margin > 0), final=final, margin=margin)
            out.append(row)
        return out


def _margin(margins) -> dict:
    m = np.asarray(margins)
    return {'mean': float(m.mean()), 'sd': float(m.std()), 'q': np.quantile(m, QUANTILES).tolist()}


def replay(league: League, trials: int, spreads=(MATCHUP_V22_SPREAD,)) -> list[dict]:
    moments = MomentsV22(trials, spreads=tuple(spreads))
    log: dict = {}

    def observer(lg: League, i: int, lineups) -> None:
        for team, owner in enumerate(lineups):
            log[(i, team)] = owner
        moments.observe(lg, i, lineups)

    league.run(observer)
    return moments.finish(league, log)
