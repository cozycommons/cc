"""Read-only selected-lineup sensitivity on earliest saved pregame matchup inputs.

Keeps frozen means, rosters, selections, seeds and outcomes. Does not reconstruct
omitted bench alternatives, so this is not a full counterfactual lineup replay.
"""
import argparse
from copy import deepcopy
import json
from pathlib import Path
import sqlite3
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'backend'))
from courtside import backtest
from courtside.forecast_model import active_probability
from courtside.simulation import _trial_totals


def replay(db):
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    outcomes = {(a,s,m,frozenset((h,v))):(h,json.loads(raw),stamp) for a,s,m,h,v,raw,stamp in db.execute('SELECT * FROM simulation_outcomes')}
    seen, old, new = set(), [], []
    for stamp, _, a,s,m,r in backtest._forecasts(db,tables):
        key = a,s,m,frozenset(r['team_ids'])
        if r.get('backfilled') or key in seen:
            continue
        seen.add(key)
        outcome = outcomes.get(key)
        if r['date'] != r.get('matchup_start') or any(r['scores']) or not outcome or stamp >= outcome[2]:
            continue
        h,scores,_ = outcome
        if scores[0] == scores[1]:
            continue
        y = float((scores[0]>scores[1]) == (r['team_ids'][0]==h))
        d = deepcopy(r['days'])
        def chance(days):
            wins,_ = _trial_totals(days,r['scores'],cv=r['cv'],bias=r['bias'],trials=r['trials'],seed=r['seed'])
            return sum(wins[-1])/r['trials']
        old.append((chance(d),y))
        for day in d:
            for side in day['players']:
                for p in side:
                    if p.get('status') == 'ACTIVE' and p['p_play'] != 1:
                        p['p_play'] = active_probability(day['date'],r['date'])
        new.append((chance(d),y))
    return {'n':len(old),'flat_same_seed':backtest._metrics(old),'horizon_same_seed':backtest._metrics(new)}


if __name__ == '__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--db',required=True,type=Path)
    a=parser.parse_args()
    with sqlite3.connect(a.db.resolve().as_uri()+'?mode=ro',uri=True,timeout=10) as db:
        print(json.dumps(replay(db),indent=2))
