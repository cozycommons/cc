"""expiring-v1 (protocol-expiring-v1.json): spend only the last day's leftover adds on next week's value.

    python -m research.league_sim.expiring --seasons dev
    python -m research.league_sim.expiring --report

Single process (this Mac serves prod). Rows hold no names, boxes or league data. Reuses deadweek-v1's pivot,
rows and report so the two studies stay comparable.
"""
from __future__ import annotations

import argparse
import gzip
import json
import sys
from pathlib import Path
from time import monotonic

import numpy as np

from .data import load_seasons
from .deadweek import BASE, RULES, DeadWeekLeague, _row, report, summarize
from .league import STREAM_MARGIN, League, make_draws
from .projections import build_tables, preseason

HERE = Path(__file__).resolve().parent
PROTOCOL = HERE / 'protocol-expiring-v1.json'
ROWS = HERE / 'rows-expiring-v1.jsonl.gz'


class ExpiringLeague(DeadWeekLeague):
    """sw_healthy; on a regular period's last day, adds left after its stream pivot to next week's value."""

    def _trigger(self, i: int) -> str | None:
        t = self.t
        k_period = t.period_of[i]
        period = t.periods[k_period]
        if period.kind != 'regular' or k_period + 1 >= len(t.periods) or t.periods[k_period + 1].kind != 'regular':
            return None
        return 'last' if i == period.end else None

    def _stream(self, i, k, fa_order, margin=STREAM_MARGIN, **kwargs) -> None:
        team = self.teams[k]
        before = team.adds_left
        League._stream(self, i, k, fa_order, margin, **kwargs)
        if k != 0 or team.adds_left <= 0 or self._trigger(i) is None:
            return
        room = kwargs.get('per_day', 2) - (before - team.adds_left)
        if room <= 0:
            return
        self._triggered.setdefault(self.t.period_of[i], 'last')
        self.trigger_days += 1
        # The protocol's "passes the sw_healthy health filter": baseline applies it as final_check, which
        # deadweek's _pivot never received (harness fix found in the smoke check, before any outcome was read).
        accept, healthy = kwargs.get('accept'), kwargs.get('final_check')
        self._pivot(i, margin, kwargs.get('scope', 3), room,
                    lambda p: (accept is None or accept(p)) and (healthy is None or healthy(p)))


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
                league = ExpiringLeague(*args, punish=punish, variant=variant)
                rows.append(_row(year, rep, name, league, league.run()))
        print(f'{year}: {protocol["replications_per_season"]} reps in {monotonic() - start:.0f}s', file=sys.stderr, flush=True)
    return rows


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
        note = args.note or 'One scoring pass per protocol-expiring-v1.json.'
        stamp = research_looks.record(protocol['id'], split, reused=True, note=note, path=looks_path)
        looks[split] = stamp['look_count']
        rows.extend(simulate(args.stats_dir, seasons, protocol))
        _write(rows)
    summary = summarize(rows, protocol)
    (HERE / 'results-expiring-v1.json').write_text(json.dumps(summary, indent=2) + '\n')
    text = report(summary, protocol, looks)
    (HERE / 'results-expiring-v1.md').write_text(text)
    print(text)


if __name__ == '__main__':
    main()
