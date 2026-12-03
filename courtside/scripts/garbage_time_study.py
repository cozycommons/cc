"""Offline garbage-v1 replay of minutes-trend-v1. Reads SQLite in mode=ro; prints aggregate evidence.

Each variant changes only the recent-minutes feature (history), never the target: the walk-forward
replay of minutes_trend.replay is rerun with garbage minutes down-weighted or removed from each
earlier box line, refit at each capture, and scored paired against minutes-trend-v1 on identical
rows. Pre-registered in docs/minutes-trend.md#garbage-time before the replay ran.
No network, captures, preferences or live consumers are changed.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'backend'))
from courtside import minutes_trend as mt
from courtside.autopilot import fa_bias
from courtside.backtest import read_only_db
from courtside.forecast_model import fit_shrink
from nbastats import garbage

VERSION = 'garbage-time-study-v1'
PRIMARY = 'exclude'
VARIANTS = {'v1': None, 'exclude': ('subtract', 1.0), 'half': ('subtract', .5), 'drop_games': ('drop', None)}


def adjusted(lines, games, variant):
    """Box lines with each played game's minutes reduced by its garbage minutes; v1 returns lines."""
    if VARIANTS[variant] is None:
        return lines
    mode, weight = VARIANTS[variant]
    out = {}
    for pid, rows in lines.items():
        kept = []
        for g in rows:
            info = (games.get(str(g['event_id'])) or {}).get(pid)
            if info and not g['dnp'] and g['minutes'] > 0:
                if mode == 'drop' and info['flag'] == 'garbage':
                    continue
                if mode == 'subtract':
                    g = {**g, 'minutes': max(0.0, g['minutes']-weight*info['garbage_minutes']) or 0.01}
            kept.append(g)
        out[pid] = kept
    return out


def replay(db, account_id, season, games):
    """minutes_trend.replay with variant features; returns paired rows keyed by variant."""
    lines = mt.box_lines(db, account_id, season)
    base_rows = mt.panel(db, account_id, season, lines)
    variants = {name: adjusted(lines, games, name) for name in VARIANTS}
    panels = {}
    for name, vlines in variants.items():
        panels[name] = [{**r, **mt.features(mt.history(vlines.get(r['pid'], []), r['tip'], known_by=r['captured']))}
                        for r in base_rows]
    cache, scored = {}, []
    for i, r in enumerate(base_rows):
        if not r['played'] or r['actual'] is None:
            continue
        cap = r['captured']
        if cap not in cache:
            bias = fa_bias(db, account_id, season, cap, r['scoring']) if r['scoring'] else {'status': 'thin'}
            cache[cap] = ({name: mt.fit(rows, cap) for name, rows in panels.items()},
                          fit_shrink(db, account_id, season, as_of=cap.isoformat())['factor'],
                          bias['bias'] if bias['status'] == 'ok' else 0.0)
        fits, shrink, bias = cache[cap]
        row = {'day': r['day'], 'actual': r['actual'], 'minutes': r['minutes'], 'fit_n': fits['v1']['n'],
               'touched': False}
        for name in VARIANTS:
            f = panels[name][i]
            result = mt.estimate(r['baseline'], r['projected_minutes'], f, fits[name], shrink, bias if r['fa'] else 0.0)
            row[name] = result['mean_if_play']
            row[name+'_minutes'] = result['minutes_pred']
            row['baseline'] = result['baseline_if_play']
            if name != 'v1' and f['recent_minutes'] != panels['v1'][i]['recent_minutes']:
                row['touched'] = True
        scored.append(row)
    return scored, cache


def summary(rows):
    days = sorted({r['day'] for r in rows})
    later = [r for r in rows if days and r['day'] >= days[len(days)//2]]
    out = {'rows': len(rows), 'days': len(days), 'points_mae': {}, 'minutes_mae': {}, 'vs_v1': {}, 'vs_baseline': {},
           'later_half_vs_v1': {}}
    for name in VARIANTS:
        out['points_mae'][name] = mt.mae(rows, name)
        out['minutes_mae'][name] = mt.mae(rows, name+'_minutes', 'minutes')
        out['vs_baseline'][name] = mt.paired_gap(rows, name, 'baseline')
        if name != 'v1':
            out['vs_v1'][name] = mt.paired_gap(rows, name, 'v1')
            out['later_half_vs_v1'][name] = mt.paired_gap(later, name, 'v1')
    out['points_mae']['baseline'] = mt.mae(rows, 'baseline')
    return out


def verdict(result):
    """Pre-registered: the primary variant beats minutes-trend-v1 on rows with a fit (95% upper bound
    below zero) and its later-half mean gap is below zero."""
    gap, later = result['vs_v1'][PRIMARY], result['later_half_vs_v1'][PRIMARY]
    beats = gap['high'] is not None and gap['high'] < 0 and later['mean'] is not None and later['mean'] < 0
    return {'primary': PRIMARY, 'promote': beats, 'gap_vs_v1': gap, 'later_half_vs_v1': later}


def run(db_path=None, stats_path=None):
    db = read_only_db(db_path)
    try:
        games = garbage.games(file=stats_path)
        results = []
        for account_id, season in db.execute('SELECT DISTINCT account_id,season FROM breakout_games').fetchall():
            rows, _ = replay(db, account_id, season, games)
            tested = [r for r in rows if r['fit_n'] > 0]
            result = {'season': season, 'with_fit': summary(tested),
                      'touched': summary([r for r in tested if r['touched']])}
            result['verdict'] = verdict(result['with_fit'])
            results.append(result)
        return {'version': VERSION, 'garbage': garbage.VERSION, 'games_with_pbp': len(games), 'leagues': results,
                'basis': 'Walk-forward replay on existing captures, paired on identical rows; exploratory, no gate credit.'}
    finally:
        db.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--db')
    parser.add_argument('--stats')
    args = parser.parse_args()
    print(json.dumps(run(args.db, args.stats), indent=2))


if __name__ == '__main__':
    main()
