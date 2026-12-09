"""Pure parsers for ESPN summaries/scoreboards and stats.nba.com result sets."""
from __future__ import annotations

import re
from datetime import datetime


def _int(value):
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _float(value):
    try:
        return float(str(value).lstrip('ou'))
    except (TypeError, ValueError):
        return None


def first(*values):
    return next((v for v in values if v is not None), None)


def american(value):
    """'+146' -> 146, '-173' -> -173, 'EVEN' -> 100."""
    if isinstance(value, str) and value.strip().upper() == 'EVEN':
        return 100
    number = _float(value)
    return int(number) if number is not None else None


def instant(value):
    return datetime.fromisoformat(value.replace('Z', '+00:00')) if value else None


def event_game(event):
    """Teams, state and start of one scoreboard event."""
    competition = (event.get('competitions') or [{}])[0]
    sides = {c.get('homeAway'): c for c in competition.get('competitors', [])}
    state = ((event.get('status') or {}).get('type') or {})
    return {'event_id': str(event['id']), 'start': event.get('date'),
            'state': state.get('state'), 'final': state.get('completed') is True and state.get('state') == 'post',
            'season_type': (event.get('season') or {}).get('type'),
            'home_id': (sides.get('home') or {}).get('id'), 'away_id': (sides.get('away') or {}).get('id'),
            'home_abbr': ((sides.get('home') or {}).get('team') or {}).get('abbreviation'),
            'away_abbr': ((sides.get('away') or {}).get('team') or {}).get('abbreviation'),
            'home_score': _int((sides.get('home') or {}).get('score')),
            'away_score': _int((sides.get('away') or {}).get('score'))}


def shots(event_id, summary):
    """Every shooting play: field goals with court coordinates, free throws without."""
    rows = []
    for play in summary.get('plays') or []:
        if not play.get('shootingPlay'):
            continue
        people = [str((p.get('athlete') or {}).get('id')) for p in play.get('participants') or []]
        text = play.get('text') or ''
        kind = (play.get('type') or {}).get('text') or ''
        free_throw = play.get('pointsAttempted') == 1 or 'free throw' in kind.lower()
        coordinate = play.get('coordinate') or {}
        x, y = coordinate.get('x'), coordinate.get('y')
        # ESPN marks missing coordinates with huge negative sentinels.
        if free_throw or not all(isinstance(v, (int, float)) and abs(v) <= 1000 for v in (x, y)):
            x = y = None
        second = people[1] if len(people) > 1 else None
        rows.append({'event_id': event_id, 'play_id': str(play['id']), 'sequence': _int(play.get('sequenceNumber')),
                     'period': (play.get('period') or {}).get('number'),
                     'clock': (play.get('clock') or {}).get('displayValue'),
                     'team_id': (play.get('team') or {}).get('id'), 'shooter_id': people[0] if people else None,
                     'assist_id': second if 'assists' in text else None,
                     'blocker_id': second if ' blocks ' in text else None,
                     'type_id': _int((play.get('type') or {}).get('id')), 'type_text': kind,
                     'made': bool(play.get('scoringPlay')), 'points_attempted': play.get('pointsAttempted'),
                     'score_value': play.get('scoreValue'), 'free_throw': free_throw, 'x': x, 'y': y,
                     'wallclock': play.get('wallclock')})
    return rows


def line_phase(state, start, captured_at):
    """pregame only when the event had not started at capture; closing once it is over."""
    if state == 'pre' and start and captured_at < instant(start):
        return 'pregame'
    if state == 'post':
        return 'closing'
    return 'in_game'


def lines(odds, *, event_id, state, start, captured_at):
    """Scoreboard `odds` and summary `pickcenter` share one shape. Spreads are home-side.

    ESPN's `close` block is the current number before tip and the closing number after.
    """
    rows = []
    for item in odds or []:
        provider = item.get('provider') or {}
        ml, spread, total = item.get('moneyline') or {}, item.get('pointSpread') or {}, item.get('total') or {}

        def side(block, name, period, field):
            return ((block.get(name) or {}).get(period) or {}).get(field)
        home, away = item.get('homeTeamOdds') or {}, item.get('awayTeamOdds') or {}
        rows.append({
            'event_id': event_id, 'provider_id': str(provider.get('id')), 'provider': provider.get('name'),
            'phase': line_phase(state, start, captured_at), 'captured_at': captured_at.isoformat(),
            'start': start, 'state': state,
            'spread': first(_float(item.get('spread')), _float(side(spread, 'home', 'close', 'line'))),
            'total': first(_float(item.get('overUnder')), _float(side(total, 'over', 'close', 'line'))),
            'home_ml': first(american(side(ml, 'home', 'close', 'odds')), _int(home.get('moneyLine'))),
            'away_ml': first(american(side(ml, 'away', 'close', 'odds')), _int(away.get('moneyLine'))),
            'home_spread_odds': american(side(spread, 'home', 'close', 'odds')),
            'away_spread_odds': american(side(spread, 'away', 'close', 'odds')),
            'over_odds': american(side(total, 'over', 'close', 'odds')),
            'under_odds': american(side(total, 'under', 'close', 'odds')),
            'open_spread': _float(side(spread, 'home', 'open', 'line')),
            'open_total': _float(side(total, 'over', 'open', 'line')),
            'open_home_ml': american(side(ml, 'home', 'open', 'odds')),
            'open_away_ml': american(side(ml, 'away', 'open', 'odds'))})
    return rows


def ref_id(item, field, kind):
    """'.../athletes/3992?lang=en' -> '3992' from a core-API `$ref`."""
    match = re.search(rf'/{kind}/(\d+)', (item.get(field) or {}).get('$ref') or '')
    return match.group(1) if match else None


def prop_phase(start, captured_at, last_updated):
    """pregame when captured before tip; afterwards ESPN keeps updating live, so a row is
    `closing` only if its own last update came before tip, else `in_game`."""
    tip = instant(start)
    if not tip or captured_at < tip:
        return 'pregame' if tip else 'in_game'
    updated = instant(last_updated)
    return 'closing' if updated and updated < tip else 'in_game'


def props(event_id, payload, *, start, captured_at):
    """Player props from the core-API `propBets` list; team and game props are dropped.

    ESPN does not label over and under: a pair shares athlete, type and target, and
    `side_index` keeps the API order (0, 1) without claiming which side is which.
    """
    rows, seen = [], {}
    for item in payload.get('items') or []:
        athlete_id = ref_id(item, 'athlete', 'athletes')
        if athlete_id is None:
            continue
        kind = item.get('type') or {}
        odds = (item.get('odds') or {}).get('american') or {}
        target = _float(((item.get('current') or {}).get('target') or {}).get('value'))
        group = (athlete_id, kind.get('id'), target)
        seen[group] = seen.get(group, -1) + 1
        rows.append({'event_id': event_id, 'provider_id': ref_id(item, 'provider', 'casinos'),
                     'athlete_id': athlete_id, 'type_id': kind.get('id'), 'type_name': kind.get('name'),
                     'target': target, 'side_index': seen[group], 'odds': american(odds.get('value')),
                     'open_target': _float(((item.get('open') or {}).get('target') or {}).get('value')),
                     'open_odds': american(odds.get('open')), 'last_updated': item.get('lastUpdated'),
                     'phase': prop_phase(start, captured_at, item.get('lastUpdated')),
                     'captured_at': captured_at.isoformat()})
    return rows


def result_set(payload, name=None):
    """stats.nba.com `resultSets` (list) or `resultSet` (dict) as dicts keyed by header."""
    sets = payload.get('resultSets', payload.get('resultSet'))
    sets = sets if isinstance(sets, list) else [sets]
    chosen = next((s for s in sets if name is None or s.get('name') == name), None)
    if not chosen:
        raise ValueError(f'stats.nba.com payload lacks result set {name or 0}')
    headers = chosen['headers']
    return [dict(zip(headers, row)) for row in chosen.get('rowSet') or []]


GAME_LOG = ('SEASON_ID', 'PLAYER_NAME', 'TEAM_ID', 'TEAM_ABBREVIATION', 'GAME_DATE', 'MATCHUP', 'WL', 'MIN',
            'FGM', 'FGA', 'FG3M', 'FG3A', 'FTM', 'FTA', 'OREB', 'DREB', 'REB', 'AST', 'STL', 'BLK', 'TOV', 'PF',
            'PTS', 'PLUS_MINUS')


def game_log(payload):
    return [{'GAME_ID': r['GAME_ID'], 'PLAYER_ID': r['PLAYER_ID'], **{k: r.get(k) for k in GAME_LOG}}
            for r in result_set(payload, 'LeagueGameLog')]


SHOT_CHART = ('PLAYER_ID', 'TEAM_ID', 'GAME_DATE', 'PERIOD', 'MINUTES_REMAINING', 'SECONDS_REMAINING',
              'ACTION_TYPE', 'SHOT_TYPE', 'SHOT_ZONE_BASIC', 'SHOT_ZONE_AREA', 'SHOT_ZONE_RANGE', 'SHOT_DISTANCE',
              'LOC_X', 'LOC_Y', 'SHOT_MADE_FLAG')


def shot_chart(payload):
    return [{'GAME_ID': r['GAME_ID'], 'GAME_EVENT_ID': r['GAME_EVENT_ID'], **{k: r.get(k) for k in SHOT_CHART}}
            for r in result_set(payload, 'Shot_Chart_Detail')]


def dashboard(payload):
    """One row per player; the columns differ by measure, so keep them whole."""
    return [r for r in result_set(payload) if r.get('PLAYER_ID') is not None]
