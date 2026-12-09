"""Unproven same-NBA-game exposure audit. No decision consumer reads it."""
from __future__ import annotations

import json
import math
from collections import defaultdict
from contextlib import closing
from dataclasses import dataclass
from itertools import combinations
from statistics import NormalDist, pstdev

from . import simulation
from .backtest import read_only_db

VERSION = 'game-overlap-v1'
# Frozen 2020–2022 fit in research/game_overlap/results.json. Failed the historical gate.
COEFFICIENTS = {'teammates': 0.04681385172449222, 'opponents': -0.004690610927125509}


@dataclass(frozen=True)
class Start:
    side: int
    name: str
    opponent: str
    weighted_sd: float  # P(play) × conditional scoring SD


def _scale_products(bias: float) -> tuple[float, float]:
    """E[S²], E[S]² for the shipped S = max(0.2, Normal(1, bias))."""
    if bias == 0:
        return 1.0, 1.0
    cutoff = (0.2 - 1) / bias
    normal = NormalDist()
    lo, at = normal.cdf(cutoff), normal.pdf(cutoff)
    hi = 1 - lo
    mean = 0.2 * lo + hi + bias * at
    second = 0.2**2 * lo + (1 + bias**2) * hi + 1.2 * bias * at
    return second, mean**2


def audit(saved: dict) -> dict:
    """Price only identifiable pregame pairs on the frozen legal-start list."""
    if saved.get('forecast_version') != 'matchup-v2.2':
        return {'version': VERSION, 'status': 'unavailable', 'error': 'No saved matchup v2.2 forecast'}
    moments = _scale_products(saved['bias'])
    game_rows = {(d['date'], row['id']): row.get('game') for d in saved.get('performance', ())
                 for side in d['players'] for row in side}
    rows = []
    projected = mapped = 0
    for day in saved['days']:
        groups: dict[str, list[Start]] = defaultdict(list)
        for side, players in enumerate(day['players']):
            for player in players:
                if player.get('remaining_fraction', 1) < 1:
                    continue
                projected += 1
                game = game_rows.get((day['date'], player['id'])) or {}
                event = game.get('event_id') or game.get('id')
                opponent = (game.get('opponent') or '').strip().upper()
                if not (event and opponent and game.get('state') == 'pre'):
                    continue
                mapped += 1
                sd = max(0, player['mean']) * player.get('cv', saved['cv']) * saved['spread']
                groups[event].append(Start(side, player['name'], opponent, player.get('p_play', 1) * sd))
        for starters in groups.values():
            # Within a known game, sharing an opponent identifies NBA teammates.
            if len(starters) < 2 or len({p.opponent for p in starters}) > 2:
                continue
            pairs = []
            for a, b in combinations(starters, 2):
                kind = 'teammates' if a.opponent == b.opponent else 'opponents'
                same_side = a.side == b.side
                # Margin weights are +1 for ours and −1 for theirs.
                scale = moments[0] if same_side else -moments[1]
                delta = 2 * scale * a.weighted_sd * b.weighted_sd * COEFFICIENTS[kind]
                pairs.append({'players': [a.name, b.name], 'sides': [a.side, b.side], 'relation': kind,
                              'variance_delta': delta})
            rows.append({'date': day['date'], 'players': [[s.name for s in starters if s.side == side]
                                                        for side in (0, 1)],
                         'variance_delta': sum(p['variance_delta'] for p in pairs), 'pairs': pairs})

    rows.sort(key=lambda r: (r['date'], -abs(r['variance_delta'])))
    result = {'version': VERSION, 'status': 'ok', 'unproven': True, 'as_of': saved['captured_at'],
              'through': saved['through'], 'coverage': {'mapped': mapped, 'pregame_candidates': projected},
              'coefficients': COEFFICIENTS, 'games': rows}
    if not rows:
        return result
    _, margins = simulation._trial_totals(
        saved['days'], saved['scores'], cv=saved['cv'], spread=saved['spread'], bias=saved['bias'],
        seed=saved['seed'], trials=saved['trials'], streams=saved['streams'],
    )
    baseline_sd = pstdev(margins)
    delta = sum(row['variance_delta'] for row in rows)
    variance = baseline_sd**2 + delta
    return result | {'margin_sd': baseline_sd, 'variance_delta': delta,
                     'sensitivity_sd': math.sqrt(variance) if variance >= 0 else None}


def report(path=None) -> dict:
    with closing(read_only_db(path)) as db:
        accounts = db.execute('SELECT id,season FROM accounts LIMIT 2').fetchall()
        if len(accounts) != 1:
            return {'version': VERSION, 'status': 'unavailable', 'error': 'One connected account is required'}
        aid, season = accounts[0]
        raw = db.execute('SELECT payload FROM preferences WHERE key=?', (f'simulation:{aid}',)).fetchone()
    snapshot = json.loads(raw[0]) if raw else {}
    return audit(snapshot if snapshot.get('season') == season else {})


def text(result: dict) -> str:
    if result['status'] != 'ok':
        return f"{VERSION} unavailable. {result['error']}."
    coverage = result['coverage']
    lines = [f"{VERSION} (unproven, display only) · saved {result['as_of']} · through {result['through']}",
             f"Pregame game mapped for {coverage['mapped']}/{coverage['pregame_candidates']} projected starts."]
    if not result['games']:
        return '\n'.join(lines + ['No mapped shared-game pairs.'])
    if result['sensitivity_sd'] is not None:
        lines.append(f"Margin SD {result['margin_sd']:.2f} → {result['sensitivity_sd']:.2f} FP under historical fit."
                     f" Headline odds unchanged.")
    scale = max(abs(row['variance_delta']) for row in result['games']) or 1
    lines.append('Narrower    |    Wider     Δ margin variance (FP²)   Ours / Theirs')
    for row in result['games']:
        delta = row['variance_delta']
        bar = '█' * (max(1, round(10 * abs(delta) / scale)) if delta else 0)
        left, right = (bar, '') if delta < 0 else ('', bar)
        ours, theirs = (', '.join(side) or '—' for side in row['players'])
        lines.append(f"{left:>11} | {right:<10} {delta:>+8.1f}  {row['date']}  {ours} / {theirs}")
    return '\n'.join(lines)
