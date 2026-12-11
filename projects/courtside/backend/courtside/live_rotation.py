"""Unproven live-rotation-v1 shadow. No decision consumer; observations freeze with odds."""
from __future__ import annotations

from copy import deepcopy
from collections import Counter
import math
import re

from . import live_returns, live_return_timing, live_desk

from espn.espn_client import EspnError
from espn.reads import public_json

VERSION = 'live-rotation-v1.2'
MAX_GAMES = 4
BLOWOUT_MARGIN = 25
LATE_SECONDS = 9 * 60
BENCHED_FACTOR = .15
SUMMARY = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event='


def observation(payload: dict, event_id: str, captured_at: str) -> dict:
    """Normalize explicit on-court booleans, never infer them from starter or minutes."""
    header = payload['header']
    if str(header['id']) != event_id:
        raise ValueError('Wrong summary event')
    game = header['competitions'][0]
    status = game['status']
    clock = status.get('displayClock', '')
    remaining = live_returns.seconds(clock)
    teams = game['competitors']
    if len(teams) != 2:
        raise ValueError('Unknown score')
    scores = [float(t['score']) for t in teams]
    if not all(math.isfinite(s) for s in scores):
        raise ValueError('Unknown score')
    players = {}
    for team in payload.get('boxscore', {}).get('players', []):
        for group in team.get('statistics', []):
            labels = group.get('names') or group.get('labels') or []
            for row in group.get('athletes', []):
                stats = dict(zip(labels, row.get('stats', [])))
                played = stats.get('MIN')
                if played is not None and re.fullmatch(r'\d+(?:\.\d+)?', str(played)):
                    played = float(played)
                else:
                    played = None
                players[str(row['athlete']['id'])] = {
                    'on_court': row.get('active') if type(row.get('active')) is bool else None,
                    'starter': row.get('starter') is True, 'minutes': played,
                    'fouls': int(stats['PF']) if str(stats.get('PF', '')).isdigit() else None,
                    'name': row['athlete'].get('displayName', str(row['athlete']['id'])),
                    'team_id': str((team.get('team') or {}).get('id',''))}
    foul_counts, bench_contexts = Counter(), Counter()
    for play in sorted(payload.get('plays', []), key=lambda p: int(p.get('sequenceNumber', 0))):
        kind = play.get('type', {}).get('text')
        ids = live_returns.participants(play)
        if kind in live_returns.PERSONAL_FOULS:
            for pid in ids if kind == 'Double Personal Foul' else ids[:1]:
                foul_counts[pid] += 1
        if kind != 'Substitution':
            continue
        if len(ids) < 2:
            continue
        for pid, other, direction in ((ids[0], ids[1], 'in'), (ids[1], ids[0], 'out')):
            if pid in players:
                margin = (abs(float(play['homeScore'])-float(play['awayScore']))
                          if play.get('homeScore') is not None and play.get('awayScore') is not None else None)
                key = None
                if direction == 'out' and margin is not None:
                    try:
                        key = live_returns.context(play.get('period', {}).get('number'),
                            live_returns.seconds(play.get('clock', {}).get('displayValue')), margin, foul_counts[pid])
                    except (ValueError, TypeError):
                        key = None
                    if key:
                        bench_contexts[pid, key] += 1
                players[pid]['last_substitution'] = {
                    'direction': direction, 'clock': play.get('clock', {}).get('displayValue'),
                    'period': play.get('period', {}).get('number'),
                    'other': players.get(other, {}).get('name', other), 'fouls': foul_counts[pid],
                    'context_episode': bench_contexts[pid,key] if key else None,
                    'margin': abs(float(play['homeScore'])-float(play['awayScore']))
                              if play.get('homeScore') is not None and play.get('awayScore') is not None else None}
    for pid, player in players.items():
        if player.get('last_substitution') and foul_counts[pid] != player['fouls']:
            player['last_substitution']['fouls'] = None  # Incomplete foul timeline cannot price a bench anchor.
    return {'game_id': event_id, 'observed_at': captured_at,
            'state': status['type']['state'], 'period': status['period'],
            'seconds_left': remaining, 'clock': clock, 'margin': abs(scores[0]-scores[1]), 'players': players,
            'teams': [{'id':str(t.get('id','')), 'name':(t.get('team') or {}).get('abbreviation') or (t.get('team') or {}).get('shortDisplayName') or 'Team',
                       'score':score} for t,score in zip(teams,scores)]}


def estimate(result: dict, observations: dict, errors: list | None = None) -> dict:
    """Reuse headline trials and banked scores, changing only today's supported live means."""
    days = deepcopy(result['days'])
    changes, coverage = [], []
    for day in days:
        if day['date'] != result['date']:
            continue
        for side, players in enumerate(day['players']):
            for player in players:
                fraction = player.get('remaining_fraction')
                if fraction is None or not 0 < fraction < 1:
                    continue
                event = str(player.get('game_id', ''))
                obs = observations.get(event)
                state = (obs or {}).get('players', {}).get(str(player['id']))
                reason = None
                # A final summary with an unfinished fantasy capture can contain unbanked points.
                # Do not drop those projections merely because the newer summary says final.
                if not obs or not state or state['on_court'] is None:
                    reason = 'Rotation unavailable'
                elif obs['state'] != 'in':
                    reason = 'Game finished after capture; unchanged'
                elif obs['period'] <= 4 and abs(fraction*48*60 - ((4-obs['period'])*720 + obs['seconds_left'])) > 120:
                    reason = 'Clocks differ; unchanged'
                elif obs['period'] != 4:
                    reason = 'On court' if state['on_court'] else 'Bench rest; no Q4 return estimate'
                before = player['mean'] * player['p_play']
                factor = 1.0
                if reason is None:
                    if (obs['margin'] >= BLOWOUT_MARGIN and obs['seconds_left'] <= LATE_SECONDS
                            and state['on_court'] is False and state['starter']
                            and state['minutes'] is not None and state['minutes'] >= 24):
                        factor = BENCHED_FACTOR
                        reason = 'Starter benched in late blowout; return uncertain'
                    else:
                        reason = 'On court' if state['on_court'] else 'Bench rest; unchanged'
                if state and reason not in {'Rotation unavailable', 'Game finished after capture; unchanged',
                                            'Clocks differ; unchanged'} and state.get('fouls', 0) == 6:
                    factor, reason = 0.0, 'Fouled out; no regulation return'
                player['mean'] *= factor
                if factor == 0:
                    player['p_play'] = 0.0  # A fouled-out player's contribution is exactly zero, including the negative tail.
                row = {'id': player['id'], 'name': player['name'], 'side': side, 'game_id': event,
                       'reason': reason, 'before': round(before, 2),
                       'after': round(before*factor, 2), 'factor': factor,
                       'on_court': state['on_court'] if state else None,
                       'covered': reason not in {'Rotation unavailable', 'Game finished after capture; unchanged',
                                                  'Clocks differ; unchanged'}}
                coverage.append(row)
                if state:
                    row.update(fouls=state.get('fouls'), last_substitution=state.get('last_substitution'),
                               minutes_played=state.get('minutes'), starter=state.get('starter'))
                if row['covered'] and state and state['on_court'] is False:
                    row['return_evidence'] = live_returns.evidence(obs, state, result['captured_at'])
                    row['return_now'] = live_return_timing.evidence(obs, state, result['captured_at'])
                if factor != 1:
                    changes.append(row)
    if not coverage:
        return {'version': VERSION, 'status': 'not_live', 'captured_at': result['captured_at']}
    if not any(r['covered'] for r in coverage):
        return {'version': VERSION, 'status': 'unavailable', 'chance': None,
                'captured_at': result['captured_at'], 'coverage': coverage, 'changes': [],
                'observations': observations, 'errors': errors or []}
    simulation, desk = live_desk.evaluate(result, days, coverage)
    return {'version': VERSION, 'status': 'partial' if errors or any(not r['covered'] for r in coverage) else 'ok',
            'captured_at': result['captured_at'], 'label': 'Unproven rotation estimate',
            'chance': simulation['by_day'][-1], 'by_day': simulation['by_day'],
            'baseline_chance': result['days'][-1]['chance'], 'changes': changes, 'coverage': coverage,
            'desk': desk,
            'observations': observations, 'errors': errors or [],
            'rule': {'margin': BLOWOUT_MARGIN, 'seconds_left': LATE_SECONDS,
                     'minimum_starter_minutes': 24, 'benched_factor': BENCHED_FACTOR}}


def capture(result: dict, *, fetch=None) -> dict:
    fetch = fetch or public_json
    ids = sorted({str(p['game_id']) for d in result['days'] if d['date'] == result['date']
                  for side in d['players'] for p in side if p.get('game_id')
                  and 0 < p.get('remaining_fraction', 1) < 1})
    observations, errors = {}, []
    for event in ids[:MAX_GAMES]:
        try:
            # Refresh also replaces pre-existing hour-long box caches from older readers.
            observations[event] = observation(fetch(SUMMARY+event, timeout=5, refresh=True), event, result['captured_at'])
        except (EspnError, OSError, ValueError, KeyError, TypeError, IndexError, AttributeError):
            errors.append({'game_id': event, 'reason': 'Live summary unavailable; clock forecast retained'})
    errors.extend({'game_id': event, 'reason': 'Four-game read limit; clock forecast retained'}
                  for event in ids[MAX_GAMES:])
    return estimate(result, observations, errors)
