"""Owner-only role lens; shared final-box-score observations, never forecasts."""
import copy
import json
import math
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta

from espn.lineup import player_value, scoring_items
from . import breakouts, decision_policy

SHRINK_PRIOR = 6
HISTORY_WORKERS = 6


def refresh_history(store, account, day, now, *, events_for_day=None, outcomes_for_game=None):
    """At most 20 uncached public finals, six concurrent reads; reuse breakout cache.

    A failed/partial public feed leaves explicit coverage and baseline fallbacks.
    No raw exception, URL, fantasy credentials or account identifiers escape.
    """
    breakouts.init(store)
    key = f"trade_history:{account['id']}:{account['season']}"
    cached = store.get_preference(key, {})
    failed = False
    try:
        if not cached or (now-datetime.fromisoformat(cached['captured_at'])).total_seconds() >= 3600:
            events = (events_for_day or breakouts.final_events)(account['season'], day)
            cached = {'captured_at': now.isoformat(), 'events': events}
            store.set_preference(key, cached)
        events = cached['events']
    except (OSError, ValueError, KeyError, TypeError):
        events = cached.get('events', [])
        failed = True
    known = {r[0] for r in store.db.execute(
        'SELECT event_id FROM breakout_events WHERE account_id=? AND season=?',
        (account['id'], account['season']))}
    pending = [e for e in events if e['event_id'] not in known and breakouts.utc(e['start']) < now]
    fetched = {}
    with ThreadPoolExecutor(max_workers=HISTORY_WORKERS, thread_name_prefix='trade-lenses') as pool:
        jobs = {pool.submit(outcomes_for_game or breakouts.fetch_outcomes, e['event_id']): e
                for e in pending[:breakouts.BOX_SCORE_BUDGET]}
        for future in as_completed(jobs):
            try:
                fetched[jobs[future]['event_id']] = future.result()
            except (OSError, ValueError, KeyError, TypeError):
                failed = True
    observed = breakouts.observe(store, account, [e for e in events if e['event_id'] in fetched],
                                 now, lambda event: fetched[event])
    known.update(r[0] for r in store.db.execute(
        'SELECT event_id FROM breakout_events WHERE account_id=? AND season=?',
        (account['id'], account['season'])))
    return {'history_events': len(events), 'cached_events': sum(e['event_id'] in known for e in events),
            'pending_events': sum(e['event_id'] not in known for e in events),
            'fetched_events': len(fetched), 'fetch_failed': failed,
            'missing_results': observed['missing_results']}


def cached_history(store, account, now):
    breakouts.init(store)
    history = {}
    for pid, raw in store.db.execute(
            'SELECT player_id,payload FROM breakout_games WHERE account_id=? AND season=? '
            "ORDER BY json_extract(payload,'$.tipoff'),event_id", (account['id'], account['season'])):
        game = json.loads(raw)
        if (now-timedelta(days=14) <= breakouts.utc(game['tipoff']) < now
                and breakouts.utc(game['observed_at']) <= now):
            history.setdefault(pid, []).append(game)
    return history


def player_lens(player, year, history, weights, realized=None):
    """Extra six-game shrinkage on the existing three-game role estimate; with realized-mean-v1's
    (FPTS sum, played games) for the season, the result then shrinks toward his realized per-game."""
    split = next((s for s in player.get('stats', []) if s.get('statSourceId') == 1
                  and s.get('statSplitTypeId') == 0 and s.get('seasonId', year) == year), None)
    public, source = player_value({**player, 'stats': [split] if split else [
        s for s in player.get('stats', []) if s.get('statSourceId') != 1]}, weights, -1, year)
    public = public if source != 'none' and math.isfinite(public) and public >= 0 else None
    estimate = breakouts.estimate(player, year, history, weights) if public is not None else None
    sample = history[-breakouts.WINDOW:]
    n = len(sample)
    weight = n/(SHRINK_PRIOR+n) if estimate else 0
    private = max(0, public+weight*(estimate['opportunity']-public)) if estimate else public
    role_private = private
    if private is not None and realized:
        from .forecast_model import realized_mean
        private = realized_mean(private, realized)
    projected = estimate['projected_minutes'] if estimate else (split or {}).get('averageStats', {}).get('28')
    if not isinstance(projected, (int, float)) or not math.isfinite(projected) or not 0 < projected <= 48:
        projected = None
    recent = sum(g['minutes'] for g in sample)/n if n else None
    evidence = (f"{recent:.1f} min last {n} vs {projected:.1f} projected" if n and estimate else
                f"{recent:.1f} min last {n}; missing role prior, baseline retained" if n else
                'No recent observations; baseline retained')
    return {**decision_policy.last_season_role(player, year),
            'recent_fga': round(sum(g.get('fga', 0) for g in sample)/n, 2) if n else None,
            'projected_fga': (split or {}).get('averageStats', {}).get('14'),
            'public_ppg': round(public, 2) if public is not None else None,
            'private_ppg': round(private, 2) if private is not None else None,
            **({'role_ppg': round(role_private, 2), 'realized_games': realized[1]} if private is not None and realized else {}),
            'observed_games': len(history), 'recent_games': n, 'recent_minutes': round(recent, 2) if recent is not None else None,
            'projected_minutes': projected, 'role_weight': weight,
            'model_kind': estimate['model_kind'] if estimate else 'baseline only',
            'public_source': source, 'evidence': evidence}


def build_lenses(store, account, payload, now):
    from .forecast_model import realized_games, realized_mean_enabled
    history, weights = cached_history(store, account, now), scoring_items(payload)
    # realized-mean-v1 (owner 2026-11-17): the trade board's private value also shrinks toward each player's
    # realized per-game this season. COURTSIDE_REALIZED_MEAN=off restores the role-only lens.
    realized = (realized_games(store.db, account['id'], account['season'], now, weights or None)
                if realized_mean_enabled() else {})
    lenses = {e.get('playerId', e['playerPoolEntry']['player']['id']): {
        'id': e.get('playerId', e['playerPoolEntry']['player']['id']),
        'name': e['playerPoolEntry']['player']['fullName'], 'team_id': t['id'],
        **player_lens(e['playerPoolEntry']['player'], account['season'],
                      history.get(e.get('playerId', e['playerPoolEntry']['player']['id']), []), weights,
                      realized.get(e.get('playerId', e['playerPoolEntry']['player']['id'])))}
        for t in payload['teams'] for e in t['roster']['entries']}
    cards = []
    for team in payload['teams']:
        for entry in team['roster']['entries']:
            player = entry['playerPoolEntry']['player']
            pid = entry.get('playerId', player['id'])
            cards.append({**lenses[pid], 'team': player.get('proTeamId'),
                          'injury': player.get('injuryStatus', 'UNKNOWN'),
                          'eligible': player.get('eligibleSlots', [])})
    for card in cards:
        lenses[card['id']]['injury_opening'] = decision_policy.injury_openings(card, cards)
    return lenses


def apply_lens(payload, lenses, *, field='private_ppg'):
    """Detached scenario values in the same season-average path as public values."""
    result = copy.deepcopy(payload)
    for team in result['teams']:
        for entry in team['roster']['entries']:
            player = entry['playerPoolEntry']['player']
            lens = lenses[entry.get('playerId', player['id'])]
            # Private fallback stays unchanged. Perceived fallback is adjusted
            # for lineup valuation only; eligibility still uses the public source.
            if lens['public_source'] != 'season_projection_average':
                if field == 'perceived_ppg' and lens[field] is not None:
                    player['stats'] = [{'seasonId': payload['seasonId'], 'statSourceId': 1,
                                       'statSplitTypeId': 0, 'appliedAverage': lens[field]}]
                continue
            for split in player['stats']:
                if (split.get('statSourceId') == 1 and split.get('statSplitTypeId') == 0
                        and split.get('seasonId', payload['seasonId']) == payload['seasonId']):
                    split['appliedAverage'] = lens[field]
    return result
