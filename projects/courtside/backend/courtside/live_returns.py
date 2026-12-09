"""Frozen Q4 re-entry evidence. Display only; re-entry is not remaining production."""
from __future__ import annotations

from functools import lru_cache
import json
import math
from pathlib import Path

PERSONAL_FOULS = frozenset({'Shooting Foul', 'Personal Foul', 'Offensive Foul', 'Loose Ball Foul',
    'Personal Take Foul', 'Flagrant Foul Type 1', 'Flagrant Foul Type 2', 'Away from Play Foul',
    'Transition Take Foul', 'Double Personal Foul'})


def seconds(clock: str) -> float:
    text = str(clock)
    value = int(text.split(':')[0])*60 + float(text.split(':')[1]) if ':' in text else float(text)
    if not math.isfinite(value) or value < 0:
        raise ValueError('Unknown clock')
    return value


def participants(play: dict) -> list[str]:
    return [str(p['athlete']['id']) for p in play.get('participants', []) if p.get('athlete', {}).get('id')]


def context(period: int, left: float, margin: float, fouls: int | None) -> str | None:
    if period != 4 or fouls is None or fouls >= 6:
        return None
    if margin >= 25 and left <= 540:
        return 'blowout'
    if fouls == 5:
        return 'five_fouls_late' if left <= 360 else 'five_fouls_early'
    return 'normal_late' if left <= 360 else 'normal_early'


@lru_cache(maxsize=1)
def model() -> dict:
    path = Path(__file__).with_name('live_returns_model.json')
    return json.loads(path.read_text()) if path.exists() else {}


def evidence(obs: dict, player: dict, captured_at: str, *, frozen: dict | None = None) -> dict:
    """Never attach a model to captures made before that model existed."""
    frozen = model() if frozen is None else frozen
    key = context(obs['period'], obs['seconds_left'], obs['margin'], player.get('fouls'))
    base = {'context': key, 'fouls': player.get('fouls'), 'last_substitution': player.get('last_substitution')}
    sub = player.get('last_substitution') or {}
    if (sub.get('direction') != 'out' or sub.get('period') != 4 or sub.get('fouls') is None
            or sub.get('margin') is None or not sub.get('clock') or obs['period'] != 4):
        return {**base, 'status': 'unknown'}
    anchor_left = seconds(sub['clock'])
    if anchor_left < obs['seconds_left']:
        return {**base, 'status': 'unknown'}
    key = context(4, anchor_left, sub['margin'], sub['fouls'])
    base.update(context=key, seconds_since_benching=anchor_left-obs['seconds_left'], basis='at_substitution')
    if not player.get('starter') or not key or not frozen or captured_at < frozen['available_after']:
        return {**base, 'status': 'unknown'}
    cell = frozen.get('contexts', {}).get(key, {})
    if cell.get('n', 0) < 20:
        return {**base, 'status': 'thin', 'n': cell.get('n', 0)}
    return {**base, 'status': 'unproven', 'n': cell['n'], 'returns': cell['returns'],
            'observed_rate': cell['rate'], 'interval': cell['interval'],
            'return_probability_at_bench': cell['estimate'] if frozen.get('validation', {}).get('passed') else None,
            'validation_passed': frozen.get('validation', {}).get('passed', False),
            'source_through': frozen['source_through']}
