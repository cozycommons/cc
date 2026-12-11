"""Why matchup v2.2 still runs hot with a week left (matchup-moments-v24 step 1, descriptive).

    python -m research.matchup_moments.diagnose_v22 [--workers N] [--trials N]

Replays matchup v2.2's exact inputs (`MomentsV22`) on the dev seasons' fit replications 8 and 9 only
(the same reps v2.3 fitted on; never scored), so it costs no look. For each first forecast per matchup
and pregame bucket it splits realized minus expected margin (expected includes streaming credit) into:

- availability: (played - p_play) x mean over the frozen selection, split by the player's status at
  freeze (OUT vs ACTIVE) and by game index (next game vs later games);
- mean: realized minus mean for frozen-selection players who played;
- stream: points from starters not on the frozen roster minus streaming credit's expected points;
- lineup: points from frozen-roster starters minus the frozen selection's realized points (bench swaps,
  selected players who played but did not start).

These four sum exactly to the margin error (`residual` reports any gap). Regressing the realized margin
on the expected margin gives beta; beta - 1 splits into each part's covariance with the expected margin.
Writes diagnose-v22-<date>.json beside this file. Scores no candidate and changes nothing.
"""
from __future__ import annotations

import argparse
import json
import os
from concurrent.futures import ProcessPoolExecutor
from datetime import date
from pathlib import Path

import numpy as np

from .run import BUCKETS, RULES, STATS  # first: puts backend/ on sys.path

from courtside import moments, streaming_credit  # noqa: E402
from courtside.forecast_model import MATCHUP_V22_SPREAD  # noqa: E402
from courtside.simulation import _trial_totals  # noqa: E402
from research.league_sim.data import load_seasons  # noqa: E402
from research.league_sim.league import League, make_draws  # noqa: E402
from research.league_sim.projections import build_tables, preseason  # noqa: E402
from research.league_sim.rules import STARTING_SLOTS  # noqa: E402

from .replay import BIAS, CV, SEED  # noqa: E402
from .replay_v22 import MomentsV22, missed_games  # noqa: E402

HERE = Path(__file__).resolve().parent
PROTOCOL = json.loads((HERE / 'protocol-v23.json').read_text())
PARTS = ('avail_out', 'avail_next', 'avail_later', 'mean', 'stream', 'lineup')
_WORLD: dict = {}


class Diag(MomentsV22):
    def observe(self, league: League, i: int, lineups) -> None:
        t = league.t
        k = t.period_of[i]
        for team, owner in enumerate(league.teams):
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
                streamed = [{}, {}]
                wins, margins = _trial_totals(days, scores, cv=CV, bias=BIAS, trials=self.trials, seed=SEED,
                                              streams=streams, spread=MATCHUP_V22_SPREAD, stream_points=streamed)
                selected = []
                for s, team in enumerate((a, b)):
                    side = []
                    for day in days:
                        d = day['index']
                        for p in day['players'][s]:
                            j = t.index[p['id']]
                            side.append((p['id'], d, p['mean'], p['p_play'], bool(t.out[i, j]),
                                         int(t.has_game[i:d, j].sum())))
                    selected.append(side)
                self.pending.append({
                    'period': k, 'pair': (a, b), 'i': i, 'days_left': (through - t.days[i]).days + 1,
                    'banked': scores, 'p': float(np.mean(wins[-1])),
                    'margin_mean': float(np.mean(margins)), 'margin_sd': float(np.std(margins)),
                    'stream_expected': [sum(x.values()) for x in streamed],
                    'rosters': [frozenset(league.teams[team].roster) for team in (a, b)],
                    'selected': selected})
        self._record(league, i, lineups)

    def finish(self, league: League, log) -> list[dict]:
        t = league.t
        out = []
        for f in self.pending:
            k, (a, b) = f['period'], f['pair']
            end = t.periods[k].end
            final = [league.teams[a].period_points.get(k, 0.0), league.teams[b].period_points.get(k, 0.0)]
            if final[0] == final[1]:
                continue
            sides = []
            for s, team in enumerate((a, b)):
                part = dict.fromkeys(PARTS, 0.0)
                sel_real = expected = 0.0
                for p, d, mean, p_play, out_at_freeze, gi in f['selected'][s]:
                    j = t.index[p]
                    played = bool(t.played[d, j])
                    err = (played - p_play) * mean
                    part['avail_out' if out_at_freeze else 'avail_next' if gi == 0 else 'avail_later'] += err
                    expected += mean * p_play
                    if played:
                        part['mean'] += float(t.fpts[d, j]) - mean
                        sel_real += float(t.fpts[d, j])
                own = new = 0.0
                for d in range(f['i'], end + 1):
                    for p in log[(d, team)].values():
                        j = t.index[p]
                        if t.played[d, j]:
                            pts = float(t.fpts[d, j])
                            if p in f['rosters'][s]:
                                own += pts
                            else:
                                new += pts
                part['stream'] = new - f['stream_expected'][s]
                part['lineup'] = own - sel_real
                exp_total = f['banked'][s] + expected + f['stream_expected'][s]
                sides.append({'part': part, 'expected': exp_total,
                              'residual': final[s] - exp_total - sum(part.values())})
            out.append({'cluster': f'w{k}', 'stamp': f['i'], 'days_left': f['days_left'], 'p': f['p'],
                        'margin_mean': f['margin_mean'], 'margin_sd': f['margin_sd'],
                        'expected': sides[0]['expected'] - sides[1]['expected'],
                        'margin': final[0] - final[1], 'y': int(final[0] > final[1]),
                        'parts': {x: sides[0]['part'][x] - sides[1]['part'][x] for x in PARTS},
                        'residual': sides[0]['residual'] - sides[1]['residual'],
                        'matchup': f"{k}-{a}-{b}"})
        return out


def _init(world):
    _WORLD.update(world)


def _job(job):
    season, rep, trials = job
    tables, pre, positions = _WORLD[season]
    draws = make_draws(np.random.default_rng([PROTOCOL['seed'], season, rep]), len(tables.players),
                       len(tables.days), RULES)
    league = League(tables, pre, positions, RULES, draws, ('market', 'stream'))
    m = Diag(trials)
    log: dict = {}

    def observer(lg, i, lineups):
        for team, owner in enumerate(lineups):
            log[(i, team)] = owner
        m.observe(lg, i, lineups)

    league.run(observer)
    rows = m.finish(league, log)
    for r in rows:
        r.update(season=season, rep=rep, matchup=f"{season}-{rep}-{r['matchup']}", cluster=f"{season}-{r['cluster']}")
    return rows


def table(rows):
    evs = moments.first_per_bucket([{**r, 'bucket': moments.label(r['days_left'], 'pre')} for r in rows])
    out = {}
    for b in BUCKETS:
        cell = [e for e in evs if e['bucket'] == b]
        if not cell:
            continue
        x = np.array([e['expected'] for e in cell])
        y = np.array([e['margin'] for e in cell])
        var = x.var()
        cov = lambda v: float(np.cov(v, x, bias=True)[0, 1] / var)
        beta = cov(y)
        sd = np.array([e['margin_sd'] for e in cell])
        z = (y - np.array([e['margin_mean'] for e in cell])) / sd
        out[b] = {'n': len(cell), 'beta': beta,
                  'beta_minus_1_by_part': {p: cov(np.array([e['parts'][p] for e in cell])) for p in PARTS},
                  'residual_max': float(np.max(np.abs([e['residual'] for e in cell]))),
                  'z_sd': float(z.std()), 'z_sd_after_beta': float(((y - beta * x) / sd).std()),
                  'brier': float(np.mean([(e['p'] - e['y']) ** 2 for e in cell]))}
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--workers', type=int, default=max(1, (os.cpu_count() or 2) // 2))
    ap.add_argument('--trials', type=int, default=500)
    args = ap.parse_args()
    seasons = PROTOCOL['seasons_dev']
    loaded = load_seasons(STATS, seasons)
    world = {y: (build_tables(s, preseason(s), RULES), preseason(s), s.positions) for y, s in loaded.items()}
    jobs = [(y, r, args.trials) for y in seasons for r in (8, 9)]
    with ProcessPoolExecutor(args.workers, initializer=_init, initargs=(world,)) as pool:
        rows = [row for rs in pool.map(_job, jobs) for row in rs]
    result = {'data': 'dev seasons, replications 8-9 (fit reps, never scored), first forecast per matchup and bucket',
              'trials': args.trials, 'table': table(rows)}
    path = HERE / f'diagnose-v22-{date.today().isoformat()}.json'
    path.write_text(json.dumps(result, indent=1) + '\n')
    print(json.dumps(result['table'], indent=1))


if __name__ == '__main__':
    main()
