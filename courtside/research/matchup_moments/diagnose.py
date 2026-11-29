"""Why early-week odds run hot: python -m research.matchup_moments.diagnose ROWS.jsonl.gz [...]

Descriptive, on saved replay rows; scores no candidate. Realized margin minus the frozen expected
margin is exactly the sum of three parts (replay.py): availability, per-game mean and roster
changes. Regressing the realized margin on the expected margin gives slope beta; beta - 1 splits
into each part's covariance with the expected margin. beta < 1 means the forecast overstates the
gap between teams. The SD of z (margin error over the simulated SD) separates spread from that.
"""
from __future__ import annotations

import gzip
import json
import sys

import numpy as np

PARTS = ('availability', 'mean', 'roster')


def load(paths: list[str]) -> list[dict]:
    rows = []
    for path in paths:
        with gzip.open(path, 'rt') as f:
            rows += [json.loads(line) for line in f]
    return rows


def table(rows: list[dict]) -> dict:
    out = {}
    for left in range(7, 0, -1):
        cell = [r for r in rows if r['days_left'] == left]
        if not cell:
            continue
        expected = np.array([r['expected'][0] - r['expected'][1] for r in cell])
        realized = np.array([r['margin'] for r in cell])
        parts = {k: np.array([r['parts'][0][k] - r['parts'][1][k] for r in cell]) for k in PARTS}
        var = expected.var()
        beta = float(np.cov(realized, expected, bias=True)[0, 1] / var)
        sd = np.array([r['margin_sd'] for r in cell])
        z = (realized - np.array([r['margin_mean'] for r in cell])) / sd
        # Error with the expected margin scaled by beta: what remains is spread.
        z_beta = (realized - beta * expected) / sd
        out[f'{left}d'] = {
            'n': len(cell), 'beta': beta,
            'beta_minus_1_by_part': {k: float(np.cov(v, expected, bias=True)[0, 1] / var) for k, v in parts.items()},
            'z_sd': float(z.std()), 'z_sd_after_beta': float(z_beta.std()),
            'starts_gap_sd': float(np.std([r['parts'][0]['starts_expected'] - r['parts'][1]['starts_expected'] for r in cell])),
            # Teams with fewer frozen starts gain more from later adds.
            'roster_vs_starts_gap': float(np.polyfit(
                [r['parts'][0]['starts_expected'] - r['parts'][1]['starts_expected'] for r in cell],
                parts['roster'], 1)[0]),
        }
    return out


if __name__ == '__main__':
    print(json.dumps(table(load(sys.argv[1:])), indent=1))
