"""momentum-v1 post-hoc decomposition (not preregistered; descriptive, recorded as a second look).

  .venv/bin/python -m research.momentum.posthoc --output research/momentum/posthoc-2026-11-15

Two questions the scored pass raised: (1) how much of H3's shrinking split is availability (shrinkers who
missed the team's latest game), and (2) which feature groups carry H1's gain (drop-one-group refits,
same walk-forward folds). Nothing here changes the shipped model or a verdict.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np

from research.backtest import asof
from research.momentum import run as r
from courtside import momentum as mo, research_looks

GROUPS = {
    'close-game minutes': ['close_gap', 'min_x_blowout', 'blowout5', 'form_x_blowout'],
    'raw minutes trend': ['min_gap', 'min_slope', 'min_cv'],
    "coach's DNPs": ['dnp_cd'],
    'return ramp': ['ret_ramp', 'form_x_ramp'],
    'teammates': ['mates_out', 'mates_back', 'form_x_mates_out', 'form_x_mates_back', 'min_x_mates_back'],
    'start and usage': ['start_gap', 'use_gap', 'eff_gap'],
}


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument('--output', type=Path, required=True)
    args = p.parse_args()
    out = args.output.with_suffix('.json')
    if out.exists():
        raise SystemExit('exists')
    looks = [research_looks.record('momentum-v1 posthoc', s, reused=True, note='H3 availability split, group ablation')
             for s in ('box-history:2013-2025', 'box-form:2026')]
    rows = r.anchors(r.read(asof.source_files(asof.DEFAULT_ROOT, r.FIRST-1, r.LAST)), with_labels=True)
    for name, drop in GROUPS.items():
        r.SETS[f'L3 - {name}'] = [f for f in mo.FEATURES if f not in drop]
    preds, _ = r.walk(rows)
    result = {'looks': looks, 'h3_played_latest': {}, 'h3_out_now': {}, 'ablation': {}}
    for n in r.SLICES:
        result['h3_played_latest'][n] = r.tercile_spread(rows, preds, n, pick=lambda x: x['trend'] == 'shrinking' and x['out_now'] == 0)
        result['h3_out_now'][n] = {'share_of_shrinkers_out': float(np.mean([x['out_now'] > 0 for x in rows
                                   if x['trend'] == 'shrinking' and r.SLICES[n][0] <= x['season'] <= r.SLICES[n][1]]))}
        for name in GROUPS:
            result['ablation'][f'{name} | {n}'] = r.mse_gain(rows, preds, f'L3 - {name}', 'L3', 14, n)
    with out.open('x') as f:
        json.dump(result, f, indent=2, default=float)
    print(json.dumps({k: {n: c.get('mean') for n, c in v.items()} for k, v in result.items() if k != 'looks'}, indent=1))


if __name__ == '__main__':
    main()
