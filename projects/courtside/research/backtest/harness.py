"""Offline validation primitives. No runtime imports or database writes."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date, timedelta
import json
from pathlib import Path
from typing import Iterable, Mapping, Sequence

import numpy as np
from scipy.stats import norm

SCORING = {'points': 1, 'rebounds': 1, 'assists': 2, 'steals': 4,
           'blocks': 4, 'turnovers': -2, 'field_goals_made': 2,
           'field_goals_attempted': -1, 'free_throws_made': 1,
           'free_throws_attempted': -1, 'three_point_field_goals_made': 1}


def fantasy_points(box: Mapping[str, float]) -> float:
    """Missing scoring inputs are errors, not silently zero-valued games."""
    return sum(box[k] * w for k, w in SCORING.items())


@dataclass(frozen=True)
class Label:
    player: str
    start: date
    end: date


def walk_forward(labels: Sequence[Label], boundaries: Sequence[date], *,
                 rolling_days: int | None = None, embargo_days: int = 7
                 ) -> Iterable[tuple[list[int], list[int]]]:
    """Past-only training; purge all players' labels before each test boundary.

    A seven-day pre-test gap is conservative temporal separation, not the
    post-test embargo needed when a CV fold also trains on future observations.
    """
    if embargo_days < 0 or any(x.end < x.start for x in labels):
        raise ValueError('Invalid interval or embargo')
    for lo, hi in zip(boundaries, boundaries[1:]):
        cutoff = lo - timedelta(days=embargo_days)
        train = [i for i, x in enumerate(labels) if x.end < cutoff and
                 (rolling_days is None or x.start >= lo - timedelta(days=rolling_days))]
        test = [i for i, x in enumerate(labels) if lo <= x.start < hi and x.end < hi]
        yield train, test


def adjust(pvalues: Mapping[str, float], family: Sequence[str], method: str = 'holm') -> dict[str, float]:
    """Require the entire declared family, including losing candidates."""
    if len(set(family)) != len(family) or set(pvalues) != set(family):
        raise ValueError('Supply every declared candidate exactly once')
    if method not in {'holm', 'bonferroni', 'bh'} or any(not 0 <= p <= 1 for p in pvalues.values()):
        raise ValueError('Invalid method or p value')
    names = sorted(family, key=pvalues.__getitem__)
    m = len(names)
    if method == 'bonferroni':
        return {k: min(1., m * pvalues[k]) for k in names}
    vals = [pvalues[k] * (m-i if method == 'holm' else m/(i+1)) for i, k in enumerate(names)]
    vals = np.maximum.accumulate(vals) if method == 'holm' else np.minimum.accumulate(vals[::-1])[::-1]
    return {k: min(1., float(v)) for k, v in zip(names, vals)}


def _weights(keys: Sequence, draws: int, rng: np.random.Generator) -> tuple[np.ndarray, np.ndarray, int]:
    """Cluster index per row and a draws x clusters matrix of resampled cluster multiplicities."""
    _, inv = np.unique(np.asarray(keys), return_inverse=True)
    k = int(inv.max())+1
    idx = rng.integers(k, size=(draws, k))
    w = np.stack([np.bincount(row, minlength=k) for row in idx]).astype(float)
    return inv, w, k


def joint(values: np.ndarray, players: Sequence | None, days: Sequence, *,
          draws: int = 499, seed: int = 1126) -> dict:
    """Paired means of a candidate panel (rows x candidates) with jointly resampled clusters.

    Complete players and nonoverlapping 28-day date blocks are resampled separately and their
    centered draws summed, so each candidate's variance matches ``clustered`` while the draws keep
    the candidates' correlation (needed for Romano-Wolf). ``players=None`` resamples date blocks only.
    """
    v = np.asarray(values, dtype=float)
    if v.ndim == 1:
        v = v[:, None]
    if not len(v) or len(v) != len(days) or (players is not None and len(players) != len(v)) or not np.isfinite(v).all():
        raise ValueError('Need finite aligned observations')
    rng = np.random.default_rng(seed)
    mean = v.mean(axis=0)
    centered, counts = np.zeros((draws, v.shape[1])), {}
    dims = [('players', players), ('date_blocks', np.asarray(days)//28)] if players is not None else [('date_blocks', np.asarray(days)//28)]
    for name, keys in dims:
        inv, w, k = _weights(keys, draws, rng)
        counts[name] = k
        if k < 2:
            continue
        sums = np.zeros((k, v.shape[1]))
        np.add.at(sums, inv, v)
        sizes = np.bincount(inv, minlength=k).astype(float)
        centered += (w @ sums)/(w @ sizes)[:, None] - mean
    enough = all(c >= 2 for c in counts.values())
    se = centered.std(axis=0, ddof=1) if enough else np.full(v.shape[1], np.nan)
    return {'n': len(v), **counts, 'mean': mean, 'se': se, 'draws': centered, 'enough_clusters': enough}


def clustered(values: Sequence[float], players: Sequence[int] | None, days: Sequence[int], *,
              draws: int = 499, seed: int = 1126, null: float = 0.) -> dict:
    """Paired mean, player and nonoverlapping 28-day block bootstrap.

    Sum marginal bootstrap variances: a conservative crossed-cluster approximation
    that double-counts the intersection, rather than claiming IID observations.
    Normal intervals/p-values use this bootstrap SE, not a finite-draw tail count.
    This is not an exact finite-sample two-way test; check coverage in simulation.
    Fewer than two clusters in either dimension returns every key with no interval.
    """
    j = joint(np.asarray(values, dtype=float), players, days, draws=draws, seed=seed)
    mean = float(j['mean'][0])
    base = {'n': j['n'], 'players': j.get('players'), 'date_blocks': j['date_blocks'], 'mean': mean}
    if not j['enough_clusters']:
        return {**base, 'se': None, 'ci': [None, None], 'p': 1., 'mde_80': None}
    se = float(j['se'][0])
    p = float(2*norm.sf(abs(mean-null)/se)) if se else float(mean == null)
    return {**base, 'se': se, 'ci': [mean-1.96*se, mean+1.96*se], 'p': p,
            'mde_80': (norm.ppf(.975)+norm.ppf(.8))*se}


def p_above(mean: float, se: float | None, bar: float) -> float:
    """One-sided p for H0: effect <= bar."""
    if se is None or not np.isfinite(se):
        return 1.
    return float(norm.sf((mean-bar)/se)) if se else float(mean <= bar)


def p_outside(mean: float, se: float | None, bar: float) -> float:
    """H0: |effect| <= bar, as two one-sided tests at alpha/2 each."""
    return min(1., 2*min(p_above(mean, se, bar), p_above(-mean, se, bar)))


def romano_wolf(t_obs: Sequence[float], t_null: np.ndarray) -> list[float]:
    """One-sided stepdown adjusted p values from studentized statistics and joint null draws."""
    t = np.asarray(t_obs, dtype=float)
    order = np.argsort(-t)
    adjusted, running = np.empty(len(t)), 0.
    for step, i in enumerate(order):
        rest = order[step:]
        running = max(running, float(np.mean(t_null[:, rest].max(axis=1) >= t[i])))
        adjusted[i] = running
    return adjusted.tolist()


def write_report(path: Path, metadata: dict, rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = dict(metadata, rows=rows)
    with path.with_suffix('.json').open('x') as f:
        json.dump(payload, f, indent=2, allow_nan=False)
    columns = ['experiment', 'era', 'fit', 'horizon', 'tier', 'rule', 'n', 'mean', 'ci', 'adjusted_p', 'verdict']
    def cell(v: object) -> str:
        if isinstance(v, float): return f'{v:.4g}'
        if isinstance(v, list): return ', '.join(cell(x) for x in v)
        return str(v)
    path.with_suffix('.md').write_text('# Box-score validation results\n\n'+
        metadata['interpretation']+'\n\n'+ '| '+' | '.join(columns)+' |\n|'+
        '|'.join(['---']*len(columns))+'|\n'+ '\n'.join('| '+' | '.join(cell(r.get(k,'')) for k in columns)+' |' for r in rows)+'\n')
