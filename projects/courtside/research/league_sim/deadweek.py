"""deadweek-v1 (protocol-deadweek-v1.json): spend a decided or final day's adds on next week's value.

    python -m research.league_sim.deadweek --seasons dev
    python -m research.league_sim.deadweek --seasons holdout
    python -m research.league_sim.deadweek --report

Single process (this Mac serves prod). Rows hold no names, boxes or league data.
"""
from __future__ import annotations

import argparse
import gzip
import json
import sys
from pathlib import Path
from statistics import mean
from time import monotonic

import numpy as np

from .data import load_seasons
from .league import AUTOPILOT_POOL, STREAM_MARGIN, League, assign, make_draws
from .projections import build_tables, preseason
from .rules import STARTING_SLOTS, LeagueRules
from .run import across
from .title_policies import TitleLeague

HERE = Path(__file__).resolve().parent
PROTOCOL = HERE / 'protocol-deadweek-v1.json'
ROWS = HERE / 'rows-deadweek-v1.jsonl.gz'
BASE = 'sw_healthy'
RULES = LeagueRules()
METRICS = ('win_rate', 'title', 'playoffs', 'points', 'playoff_points', 'adds',
           'trigger_days', 'pivot_adds', 'triggered_weeks', 'contradicted_weeks')


class DeadWeekLeague(TitleLeague):
    """sw_healthy, except that a triggered day ranks adds and drops on next period's value."""

    def __init__(self, *args, variant: dict, **kwargs):
        super().__init__(*args, variant=variant, **kwargs)
        self.pivot_adds = 0
        self._triggered: dict[int, str] = {}   # period -> 'lost' | 'won' | 'last'
        self._odds: dict[int, float] = {}

    def _win_probability(self, day: int, end: int, k_period: int, opponent: int) -> float:
        """title-late-odds-v1's rollout, except an exact tied draw counts half: its playoff-seed tiebreak does not
        exist for regular-season teams outside the top 4 (harness fix before any dev outcome was read)."""
        t = self.t
        rng = np.random.default_rng([self._crc, day])
        draws = self.variant['draws']
        banked = self.teams[0].period_points.get(k_period, 0.0) - self.teams[opponent].period_points.get(k_period, 0.0)
        margin_mean = np.full(draws, banked)
        margin_var = np.zeros(draws)
        for k, sign in ((0, 1), (opponent, -1)):
            ix = np.array([t.index[p] for p in self.teams[k].roster])
            chance = np.where(t.out[day, ix], 0.05, np.clip(t.avail[day, ix], 0.0, 1.0))
            mean_ = t.ppg[day, ix]
            ranked = sorted(zip(self.teams[k].roster, mean_ * chance), key=lambda item: (-item[1], item[0]))
            starts = np.zeros(len(t.players), dtype=int)
            for d in range(day, end + 1):
                order = [p for p, value in ranked if value >= 0 and t.has_game[d, t.index[p]]]
                for p in assign(order, STARTING_SLOTS, self.positions).values():
                    starts[t.index[p]] += 1
            played = rng.binomial(starts[ix, None], chance[:, None], (len(ix), draws))
            margin_mean += sign * (mean_[:, None] * played).sum(axis=0)
            margin_var += (self.sd[ix, None] ** 2 * played).sum(axis=0)
        margin = margin_mean + rng.standard_normal(draws) * np.sqrt(margin_var)
        return float(np.mean((margin > 0) + 0.5 * (margin == 0)))

    def next_value(self, i: int, p: int) -> float:
        t = self.t
        j = t.index[p]
        if t.out[i, j]:
            return 0.0
        return float(t.ppg[i, j] * t.next_left[i, j] * min(1.0, float(t.avail[i, j])))

    def _trigger(self, i: int) -> str | None:
        t, variant = self.t, self.variant
        k_period = t.period_of[i]
        period = t.periods[k_period]
        if period.kind != 'regular' or k_period + 1 >= len(t.periods) or t.periods[k_period + 1].kind != 'regular':
            return None
        if variant['kind'] == 'lastday':
            return 'last' if i == period.end else None
        if period.end - i + 1 > variant['late_days']:
            return None
        opponent = self._opponent(k_period, 0)
        if opponent is None:
            return None
        if i not in self._odds:
            self._odds[i] = self._win_probability(i, period.end, k_period, opponent)
        probability = self._odds[i]
        if probability <= variant['lo']:
            return 'lost'
        if variant['kind'] == 'odds' and probability >= variant['hi']:
            return 'won'
        return None

    def _stream(self, i, k, fa_order, margin=STREAM_MARGIN, **kwargs) -> None:
        team = self.teams[k]
        if k != 0 or team.adds_left <= 0:
            return League._stream(self, i, k, fa_order, margin, **kwargs)
        side = self._trigger(i)
        if side is None:
            return League._stream(self, i, k, fa_order, margin, **kwargs)
        self._triggered.setdefault(self.t.period_of[i], side)
        self.trigger_days += 1
        self._pivot(i, margin, kwargs.get('scope', 3), kwargs.get('per_day', 2), kwargs.get('accept'))

    def _pivot(self, i: int, margin: float, scope: int, per_day: int, accept) -> None:
        t, team = self.t, self.teams[0]
        value = lambda p: self.next_value(i, p)   # noqa: E731
        for _ in range(per_day):
            if team.adds_left <= 0:
                return
            starters = set(self.lineup(i, team.roster).values())
            spots = sorted(team.roster, key=lambda p: (self._ros(i, p), p))[:scope]
            drops = [p for p in spots if p not in starters]
            if not drops:
                return
            drop = min(drops, key=lambda p: (value(p), p))
            free = sorted((p for p in t.players if p not in self.rostered and not t.out[i, t.index[p]]),
                          key=lambda p: (-value(p), p))
            add = next((p for p in free if self._available(i, p, team, drop)
                        and (accept is None or accept(p))), None)
            if add is None or not (value(add) >= value(drop) + margin and AUTOPILOT_POOL * value(add) > value(drop)):
                return
            self._swap(i, 0, add, drop)
            self.pivot_adds += 1

    def contradicted(self) -> tuple[int, int]:
        """Triggered weeks, and those whose result went against the trigger side."""
        regular = [k for k, p in enumerate(self.t.periods) if p.kind == 'regular']
        bad = 0
        for k_period, side in self._triggered.items():
            if side == 'last':
                continue
            opponent = self._opponent(k_period, 0)
            us = self.teams[0].period_points.get(k_period, 0.0)
            them = self.teams[opponent].period_points.get(k_period, 0.0)
            bad += (side == 'lost' and us > them) or (side == 'won' and us < them)
        assert all(k in regular for k in self._triggered)
        return len(self._triggered), bad


def _row(season: int, rep: int, policy: str, league: League, result) -> dict:
    triggered, bad = league.contradicted() if isinstance(league, DeadWeekLeague) else (0, 0)
    return dict(season=season, rep=rep, policy=policy, win_rate=result.weekly_wins / result.weeks,
                title=float(result.title), playoffs=float(result.playoffs), points=result.regular_points,
                playoff_points=result.playoff_points, adds=result.adds,
                trigger_days=getattr(league, 'trigger_days', 0), pivot_adds=getattr(league, 'pivot_adds', 0),
                triggered_weeks=triggered, contradicted_weeks=bad)


def simulate(stats: Path, seasons: list[int], protocol: dict) -> list[dict]:
    punish = json.loads((HERE / 'protocol-dropscope-punish.json').read_text())['punishment']['modes']['calibrated']
    rows = []
    for year, data in load_seasons(stats, seasons).items():
        pre = preseason(data)
        tables = build_tables(data, pre, RULES)
        start = monotonic()
        for rep in range(protocol['replications_per_season']):
            draws = make_draws(np.random.default_rng([protocol['seed'], year, rep]),
                               len(tables.players), len(tables.days), RULES)
            args = (tables, pre, data.positions, RULES, draws, ('market', BASE))
            league = League(*args, punish=punish)
            rows.append(_row(year, rep, BASE, league, league.run()))
            for name, variant in protocol['candidates'].items():
                league = DeadWeekLeague(*args, punish=punish, variant=variant)
                rows.append(_row(year, rep, name, league, league.run()))
        print(f'{year}: {protocol["replications_per_season"]} reps in {monotonic() - start:.0f}s', file=sys.stderr, flush=True)
    return rows


def summarize(rows: list[dict], protocol: dict) -> dict:
    by = {(r['season'], r['rep'], r['policy']): r for r in rows}
    reps = range(protocol['replications_per_season'])
    years, holdout = protocol['seasons_dev'], protocol['holdout']
    has_holdout = any(r['season'] == holdout for r in rows)

    def delta(year, policy, metric):
        return mean(by[(year, rep, policy)][metric] - by[(year, rep, BASE)][metric] for rep in reps)

    def level(year, policy, metric):
        return mean(by[(year, rep, policy)][metric] for rep in reps)

    out = dict(protocol=protocol['id'], replications_per_season=len(reps),
               baseline={m: mean(level(y, BASE, m) for y in years) for m in METRICS[:6]}, candidates={})
    for policy in protocol['candidates']:
        per = {y: {m: delta(y, policy, m) for m in METRICS} for y in years}
        dev = {m: across([per[y][m] for y in years]) for m in METRICS}
        hold = {m: delta(holdout, policy, m) for m in METRICS} if has_holdout else None
        win, half = dev['win_rate']
        lo, hi = win - half, win + half
        positive = sum(per[y]['win_rate'] > 0 for y in years)
        if hi < 0:
            verdict = 'worse'
        elif lo > 0 and win >= 0.005 and positive == len(years) and dev['playoffs'][0] >= -0.01:
            verdict = 'dev passes' if hold is None else ('better' if hold['win_rate'] > 0 else 'holdout sign failed')
        else:
            verdict = 'inconclusive'
        levels = {m: mean(level(y, policy, m) for y in years) for m in METRICS[6:]}
        out['candidates'][policy] = dict(per_season=per, dev=dev, holdout=hold, verdict=verdict,
                                         positive_seasons=positive, levels=levels)
    return out


def report(summary: dict, protocol: dict, looks: dict) -> str:
    b = summary['baseline']
    lines = [f"# {protocol['id']}", '', protocol['question'], '',
             f"Seed {protocol['seed']}, {summary['replications_per_season']} paired runs per season. Dev baseline "
             f"weekly wins {100*b['win_rate']:.2f}%, title {100*b['title']:.2f}%, playoffs {100*b['playoffs']:.2f}%, "
             f"regular-season points {b['points']:.0f}, adds {b['adds']:.0f}.", '',
             '| Candidate | Weekly win Δ pp ± 95% | 2020–25 signs | Title Δ pp | Playoff Δ pp | Points Δ | '
             'Playoff-period Δ pts | Adds Δ | Pivot adds/season | Triggered weeks (contradicted) | 2026 weekly win Δ pp | Verdict |',
             '|---|---:|:---:|---:|---:|---:|---:|---:|---:|---:|---:|---|']
    for policy, r in summary['candidates'].items():
        d = {m: v[0] for m, v in r['dev'].items()}
        signs = ' '.join('+' if x['win_rate'] > 0 else '−' if x['win_rate'] < 0 else '0' for x in r['per_season'].values())
        hold = f"{100*r['holdout']['win_rate']:+.2f}" if r['holdout'] else 'not opened'
        lv = r['levels']
        lines.append(f"| {policy} | {100*d['win_rate']:+.2f} ± {100*r['dev']['win_rate'][1]:.2f} | {signs} | "
                     f"{100*d['title']:+.2f} ± {100*r['dev']['title'][1]:.2f} | {100*d['playoffs']:+.2f} | "
                     f"{d['points']:+.0f} ± {r['dev']['points'][1]:.0f} | {d['playoff_points']:+.0f} | {d['adds']:+.1f} | "
                     f"{lv['pivot_adds']:.1f} | {lv['triggered_weeks']:.1f} ({lv['contradicted_weeks']:.2f}) | {hold} | "
                     f"{r['verdict']} |")
    lines += ['', 'Looks: ' + ', '.join(f'{k} look {v}' for k, v in looks.items()) + ' (all reused: weaker evidence).',
              '', protocol['fidelity'], '']
    return '\n'.join(lines)


def _read() -> list[dict]:
    if not ROWS.exists():
        return []
    with gzip.open(ROWS, 'rt') as f:
        return [json.loads(line) for line in f]


def _write(rows: list[dict]) -> None:
    with ROWS.open('wb') as raw, gzip.GzipFile(filename='', fileobj=raw, mode='wb', mtime=0) as f:
        for row in rows:
            f.write((json.dumps(row) + '\n').encode())


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--stats-dir', type=Path, default=Path.home() / '.local/share/courtside/nba-stats')
    parser.add_argument('--seasons', choices=('dev', 'holdout'))
    parser.add_argument('--report', action='store_true')
    parser.add_argument('--note', help='look-ledger note, e.g. a harness retry')
    args = parser.parse_args()
    protocol = json.loads(PROTOCOL.read_text())
    rows = _read()
    looks_path = HERE.parent / 'looks.jsonl'
    looks = {r['split']: r['look_count'] for line in looks_path.read_text().splitlines() if line.strip()
             if (r := json.loads(line)).get('study') == protocol['id']}
    if args.seasons:
        sys.path.insert(0, str(HERE.parents[1] / 'backend'))
        from courtside import research_looks
        if args.seasons == 'dev':
            if rows:
                parser.error('dev rows already exist')
            seasons, split = protocol['seasons_dev'], 'league-sim:2020-2025'
        else:
            if not rows or any(r['season'] == protocol['holdout'] for r in rows):
                parser.error('score dev first; the holdout opens once')
            seasons, split = [protocol['holdout']], 'league-sim:2026'
        note = args.note or 'One scoring pass per protocol-deadweek-v1.json.'
        stamp = research_looks.record(protocol['id'], split, reused=True, note=note, path=looks_path)
        looks[split] = stamp['look_count']
        rows.extend(simulate(args.stats_dir, seasons, protocol))
        _write(rows)
    summary = summarize(rows, protocol)
    (HERE / 'results-deadweek-v1.json').write_text(json.dumps(summary, indent=2) + '\n')
    text = report(summary, protocol, looks)
    (HERE / 'results-deadweek-v1.md').write_text(text)
    print(text)


if __name__ == '__main__':
    main()
