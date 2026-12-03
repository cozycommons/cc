"""Frozen, broad-group return estimates after full minutes on the bench. Display only."""
from datetime import datetime
from functools import lru_cache
import json
from pathlib import Path

from .live_returns import context, seconds


@lru_cache(maxsize=1)
def model():
    path = Path(__file__).with_name('live_return_timing_model.json')
    return json.loads(path.read_text()) if path.exists() else {}


def evidence(obs, player, captured_at, *, frozen=None):
    frozen = model() if frozen is None else frozen
    result = {'status': 'unknown', 'basis': 'still_benched_after_full_minutes'}
    sub = player.get('last_substitution') or {}
    if (player.get('on_court') is not False or not player.get('starter') or obs.get('period') != 4
            or sub.get('direction') != 'out' or sub.get('period') != 4
            or sub.get('fouls') is None or sub.get('margin') is None or not sub.get('clock')
            or (sub.get('context_episode') or 1)>1):
        return result
    if player.get('fouls') == 6:
        return {**result, 'status': 'fouled_out'}
    try:
        if not frozen or datetime.fromisoformat(captured_at.replace('Z','+00:00')) < datetime.fromisoformat(frozen['available_after']):
            return result
        elapsed = seconds(sub['clock'])-obs['seconds_left']
    except (ValueError, KeyError, TypeError):
        return result
    if elapsed < 0 or obs['seconds_left'] <= 0:
        return result
    landmark = int(elapsed//60)*60
    key = context(4, seconds(sub['clock']), sub['margin'], sub['fouls'])
    cell = frozen.get('contexts',{}).get(key,{}).get(str(landmark),{})
    result.update(context=key, elapsed_seconds=round(elapsed,1), landmark_seconds=landmark,
                  n=cell.get('n',0), source_through=frozen.get('source_through'),
                  validation_passed=frozen.get('validation',{}).get('passed',False))
    if cell.get('n',0)<20:
        return {**result,'status':'thin'}
    return {**result,'status':'unproven','returns':cell['returns'],'interval':cell['interval'],
            'return_probability':cell['estimate']}
