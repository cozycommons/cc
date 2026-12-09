"""Read-only display scorecard, including recoveries from pre-publication captures."""
import json
import math
from collections import Counter
from datetime import timedelta

from . import pundits, pundit_sentiment


def _pool_projection(db, player_id, at, cache):
    if not pundits.has_tables(db, ('free_agent_snapshots',)):
        return None
    row = db.execute(
        'SELECT account_id,season,captured_at FROM free_agent_snapshots '
        'WHERE captured_at<=? ORDER BY captured_at DESC LIMIT 1', (pundits.iso(at),)).fetchone()
    if not row or pundits.utc(row[2]) < pundits.utc(at) - pundits.ROLE_MAX_AGE:
        return None
    if row not in cache:
        raw, = db.execute(
            'SELECT payload FROM free_agent_snapshots WHERE account_id=? AND season=? AND captured_at=?', row
        ).fetchone()
        cache[row] = {p['id']: p.get('projection') for p in json.loads(raw).get('pool', [])}
    value = cache[row].get(player_id)
    if isinstance(value, (int, float)) and math.isfinite(value):
        return {'source': 'Radar saved ESPN projection', 'captured_at': row[2], 'baseline': round(value, 2),
                'opportunity': None}
    return None


def _recover(db, take, pools):
    at, pid = take['published_at'], take['player_id']
    frozen = pundits.freeze(db, pid, at)
    if frozen:
        return frozen
    fallback = _pool_projection(db, pid, at, pools)
    scoring = pundits.league_scoring(db, at) if fallback else None
    if scoring:
        return {**fallback, 'scoring': scoring}
    return None


def _gap(take):
    if not pundits.usable(take):
        return 'low_confidence'
    if not take.get('player_id'):
        return take['resolution']
    if not take.get('frozen'):
        return 'no_baseline'
    return None


def prepare(db, now=None):
    now = pundits.utc(now or pundits.now_utc())
    original = pundits.takes(db, as_of=now)
    resolved = pundit_sentiment.resolve_for_display(db, original)
    stored = {w: {t['take_key']: t['score'] for t in pundits.scored(db, as_of=now, window=w)}
              for w in pundits.WINDOWS}
    has_games = pundits.has_tables(db, ('breakout_games',))
    before, after, recovered_baselines = Counter(), Counter(), Counter()
    rows, scores, pools, player_games = [], {w: [] for w in stored}, {}, {}
    recovered_ids = scored_recoveries = 0

    for old, take in zip(original, resolved):
        missing = _gap(old)
        if missing:
            before[missing] += 1
        take = {**take, 'filtered': 'category-only' if pundit_sentiment.category_only(take) else None}
        rows.append(take)
        if take['filtered']:
            after['category_only'] += 1
            continue
        if not old.get('player_id') and take.get('player_id') and pundits.usable(take):
            recovered_ids += 1
        pid = take.get('player_id')
        recovered = False
        if pid and not take.get('frozen') and pundits.usable(take):
            frozen = _recover(db, take, pools)
            if frozen:
                take['frozen'] = frozen
                recovered = True
                recovered_baselines[frozen['source']] += 1
        missing = _gap(take)
        if missing:
            after[missing] += 1
            continue
        published = pundits.utc(take['published_at'])
        for window, known in stored.items():
            score = known.get(take['take_key'])
            cutoff = published + timedelta(days=window) + pundits.SETTLE_GRACE
            if score is None and recovered and has_games and cutoff <= now:
                if pid not in player_games:
                    player_games[pid] = pundits.score_games(db, pid)
                score = pundits.score_window(db, take, player_games[pid], window, now)
            if score and score.get('effect') is not None:
                scores[window].append({**take, 'score': score})
                if recovered and window == pundits.WEIGHT_WINDOW and take['take_key'] not in known:
                    scored_recoveries += 1

    week = scores[pundits.WEIGHT_WINDOW]
    coverage = {'takes': len(rows), 'before': dict(before), 'after': dict(after),
                'resolved_again': recovered_ids, 'recovered_baselines': dict(recovered_baselines),
                'scored_7d_recovered': scored_recoveries,
                'scored_7d_before': len(stored[pundits.WEIGHT_WINDOW]), 'scored_7d_after': len(week),
                'pool_relative_7d': sum((r['score'].get('control') or {}).get('effect') is not None for r in week)}
    return rows, scores, coverage
