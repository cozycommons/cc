"""Pull finished games and lines into the research store. One attempt per request, no retries."""
from __future__ import annotations

import json
import time
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from espn.espn_client import EspnError
from espn.read_gateway import GatewayError

from . import parse

PACIFIC = ZoneInfo('America/Los_Angeles')
ESPN = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/'
# DraftKings (casino 100) is the provider ESPN shows; one read returns every prop for the game.
PROPS = ('https://sports.core.api.espn.com/v2/sports/basketball/leagues/nba/events/{event}/competitions/{event}'
         '/odds/100/propBets?limit=1000')
SEASON_TYPES = {1: 'Pre Season', 2: 'Regular Season', 3: 'Playoffs', 5: 'PlayIn'}
PT_MEASURES = ('Possessions', 'Drives', 'CatchShoot', 'PullUpShot', 'Passing', 'Rebounding')
BLANK = ('College', 'Conference', 'Country', 'Division', 'DraftPick', 'DraftYear', 'GameScope', 'Height',
         'Location', 'Outcome', 'PlayerExperience', 'PlayerPosition', 'SeasonSegment', 'StarterBench',
         'VsConference', 'VsDivision', 'Weight')


def season(day):
    start = day.year if day.month >= 7 else day.year - 1
    return f'{start}-{str(start + 1)[2:]}'


def season_start(day):
    return date(day.year if day.month >= 7 else day.year - 1, 10, 1)


def nba_requests(day, season_type):
    """League-wide, single-date stats.nba.com reads: (endpoint key, endpoint, params, kind)."""
    common = {'DateFrom': day.strftime('%m/%d/%Y'), 'DateTo': day.strftime('%m/%d/%Y'), 'LeagueID': '00',
              'Season': season(day), 'SeasonType': season_type}
    dash = {**{k: '' for k in BLANK}, **common, 'LastNGames': 0, 'Month': 0, 'OpponentTeamID': 0, 'PORound': 0,
            'PerMode': 'Totals', 'TeamID': 0}
    yield 'leaguegamelog', 'leaguegamelog', {**common, 'Counter': 1000, 'Direction': 'DESC',
                                             'PlayerOrTeam': 'P', 'Sorter': 'DATE'}, 'game_log'
    yield 'shotchartdetail', 'shotchartdetail', {
        **{k: '' for k in ('AheadBehind', 'ClutchTime', 'ContextFilter', 'EndPeriod', 'EndRange', 'GameID',
                           'GameSegment', 'Location', 'Outcome', 'PlayerPosition', 'PointDiff', 'Position',
                           'RangeType', 'RookieYear', 'SeasonSegment', 'StartPeriod', 'StartRange',
                           'VsConference', 'VsDivision')},
        **common, 'ContextMeasure': 'FGA', 'LastNGames': 0, 'Month': 0, 'OpponentTeamID': 0, 'Period': 0,
        'PlayerID': 0, 'TeamID': 0}, 'shot_chart'
    yield 'leaguedashplayerstats:Advanced', 'leaguedashplayerstats', {
        **dash, 'MeasureType': 'Advanced', 'PaceAdjust': 'N', 'PlusMinus': 'N', 'Rank': 'N', 'Period': 0,
        'ShotClockRange': '', 'TwoWay': 0}, 'dashboard'
    for measure in PT_MEASURES:
        yield f'leaguedashptstats:{measure}', 'leaguedashptstats', {
            **dash, 'PlayerOrTeam': 'Player', 'PtMeasureType': measure}, 'dashboard'


class Stop(Exception):
    """stats.nba.com is unavailable for the rest of this run (error, open breaker or budget)."""


def now_utc():
    return datetime.now(timezone.utc)


def scoreboard(day, espn):
    return espn(ESPN + 'scoreboard?dates=' + day.strftime('%Y%m%d'), endpoint='scoreboard')


def pull_espn(day, store, espn, now):
    board = scoreboard(day, espn)
    games = [parse.event_game(e) for e in board.get('events') or []]
    result = {'games': len(games), 'final': 0, 'stored': 0, 'skipped': 0, 'pending': 0, 'errors': 0,
              'props': 0, 'props_missing': 0, 'props_errors': 0}
    finals = [g for g in games if g['final']]
    result['pending'] = len(games) - len(finals)
    result['final'] = len(finals)
    for game in finals:
        event_id = game['event_id']
        if store.done('espn', event_id, 'summary'):
            result['skipped'] += 1
            continue
        try:
            summary = espn(ESPN + 'summary?event=' + event_id, endpoint='stats-summary')
        except EspnError as error:  # One attempt; the next run resumes this event.
            store.error('espn', event_id, 'summary', now().isoformat(), f'{type(error).__name__}: {error}')
            result['errors'] += 1
            continue
        save_summary(day, game, summary, store, now())
        result['stored'] += 1
    # Props are research extras, read after every summary: a props 5xx opens the shared
    # public circuit, and must not cost a summary. Their gaps never hold back `complete`.
    for game in finals:
        event_id = game['event_id']
        if store.done('espn', event_id, 'props'):
            continue
        try:
            payload = espn(PROPS.format(event=event_id), endpoint='stats-props')
        except EspnError as error:
            if error.status == 404:  # Never posted for this game; final, so mark it done empty.
                store.save('espn', event_id, 'props', {}, now().isoformat(), {'props': []})
                result['props_missing'] += 1
            else:
                store.error('espn', event_id, 'props', now().isoformat(), f'{type(error).__name__}: {error}')
                result['props_errors'] += 1
            continue
        captured = now()
        rows = parse.props(event_id, payload, start=game['start'], captured_at=captured)
        store.save('espn', event_id, 'props', payload, captured.isoformat(), {'props': rows})
        result['props'] += 1
    result['complete'] = bool(games) and result['pending'] == 0 and result['errors'] == 0
    result['empty'] = not games
    result['season_type'] = next((g['season_type'] for g in games if g['season_type']), None)
    return result


def save_summary(day, game, summary, store, captured):
    status = (((summary.get('header') or {}).get('competitions') or [{}])[0].get('status') or {}).get('type') or {}
    state = status.get('state') or game['state']
    row = {k: game[k] for k in ('event_id', 'start', 'season_type', 'home_id', 'away_id', 'home_abbr',
                                'away_abbr', 'home_score', 'away_score')}
    store.save('espn', game['event_id'], 'summary', summary, captured.isoformat(), {
        'games': [{**row, 'slate_date': day.isoformat()}],
        'espn_shots': parse.shots(game['event_id'], summary),
        'lines': parse.lines(summary.get('pickcenter'), event_id=game['event_id'], state=state,
                             start=game['start'], captured_at=captured)})


def pull_nba(day, store, nba, now, season_type, *, expect_rows):
    """Stops at the first failure: the gateway breaker decides when the host may be tried again."""
    result = {'stored': 0, 'skipped': 0, 'rows': 0}
    for key, endpoint, params, kind in nba_requests(day, season_type):
        if store.done('nba-stats', day.isoformat(), key):
            result['skipped'] += 1
            continue
        try:
            payload = nba(endpoint, params)
            rows = getattr(parse, kind)(payload)
        except (GatewayError, ValueError, KeyError, TypeError) as error:
            store.error('nba-stats', day.isoformat(), key, now().isoformat(), f'{type(error).__name__}: {error}')
            raise Stop(f'{key}: {type(error).__name__}: {error}') from error
        if expect_rows and not rows:
            # Published late or not at all; leave the endpoint open for the next run.
            store.error('nba-stats', day.isoformat(), key, now().isoformat(), 'empty result set')
            continue
        table = {'game_log': 'nba_player_games', 'shot_chart': 'nba_shots'}.get(kind, 'nba_player_day')
        if table == 'nba_player_day':
            measure = key.split(':', 1)[1]
            rows = [{'game_date': day.isoformat(), 'measure': measure, 'player_id': r['PLAYER_ID'],
                     'team_id': r.get('TEAM_ID'), 'stats': json.dumps(r, separators=(',', ':'), sort_keys=True)}
                    for r in rows]
        store.save('nba-stats', day.isoformat(), key, payload, now().isoformat(), {table: rows})
        result['stored'] += 1
        result['rows'] += len(rows)
    return result


def pull(day, store, *, espn, nba=None, now=now_utc, nba_enabled=True):
    """ESPN games, lines and props; stats.nba.com only when `nba` is given (it stalls from this Mac)."""
    started = time.monotonic()
    espn_result = pull_espn(day, store, espn, now)
    out = {'date': day.isoformat(), 'espn': espn_result}
    if nba is None:
        out['nba_stats'] = {'status': 'off'}
    elif not nba_enabled:
        out['nba_stats'] = {'status': 'skipped_this_run'}
    elif espn_result['empty'] or espn_result['final'] == 0:
        out['nba_stats'] = {'status': 'no_final_games'}
    else:
        season_type = SEASON_TYPES.get(espn_result['season_type'], 'Regular Season')
        try:
            out['nba_stats'] = {'status': 'ok', **pull_nba(day, store, nba, now, season_type, expect_rows=True)}
        except Stop as error:
            out['nba_stats'] = {'status': 'stopped', 'reason': str(error)}
    complete_nba = nba is None or all(store.done('nba-stats', day.isoformat(), key) for key, *_ in nba_requests(day, ''))
    out['espn_complete'] = espn_result['empty'] or espn_result['complete']
    out['complete'] = out['espn_complete'] and (espn_result['empty'] or complete_nba)
    out['seconds'] = round(time.monotonic() - started, 1)
    return out


def backfill(start, end, store, *, espn, nba=None, today, now=now_utc):
    """Current season only, oldest first. Resumable: stored games and endpoints are skipped."""
    if start > end:
        raise ValueError('--from is after --to')
    if start < season_start(today) or end >= today:
        raise ValueError(f'backfill covers the current season through yesterday: '
                         f'{season_start(today)}..{today - timedelta(days=1)}')
    days, nba_enabled = [], True
    day = start
    while day <= end:
        result = pull(day, store, espn=espn, nba=nba, now=now, nba_enabled=nba_enabled)
        nba_enabled = nba_enabled and result['nba_stats'].get('status') != 'stopped'
        days.append(result)
        day += timedelta(days=1)
    return {'days': days, 'complete': all(d['complete'] for d in days), 'counts': store.counts()}


# Minutes before scheduled tip. `stats lines --due` (every 10 minutes) reads an event once per
# slot, so each game gets a midday, an hour-out and a last-minutes snapshot; scheduled `daily`
# runs read every pregame event and record whichever slot they land in.
CAPTURE_SLOTS = (('close', 0, 20), ('hour', 40, 80), ('early', 180, 480))


def capture_slot(minutes):
    return next((name for name, low, high in CAPTURE_SLOTS if low <= minutes < high), None)


def minutes_to_tip(game, at):
    start = parse.instant(game['start'])
    return (start - at).total_seconds() / 60 if start else None


def due_events(board, store, at):
    """Pregame events inside a capture slot that has no capture yet."""
    games = [parse.event_game(e) for e in board.get('events') or []]
    slots = {}
    for game in games:
        minutes = minutes_to_tip(game, at)
        if game['state'] == 'pre' and minutes is not None and capture_slot(minutes):
            slots[game['event_id']] = capture_slot(minutes)
    done = store.captured_slots(list(slots))
    return {event for event, slot in slots.items() if (event, slot) not in done}


def capture_lines(day, store, *, espn, fresh=None, now=now_utc, due_only=False):
    """Pregame lines from the scoreboard plus one props read per pregame event (props rows are
    kept only when a number moved; every read is recorded in `market_captures`). Games already
    started are skipped.

    `fresh` rereads past the gateway cache: props are cached an hour and a pregame scoreboard
    until the first tip, so a cached body would carry the wrong capture time. `due_only` reads
    only events in a capture slot not yet taken, after one cached scoreboard read to find them.
    """
    fresh = fresh or espn
    due = None
    if due_only:
        due = due_events(scoreboard(day, espn), store, now())
        if not due:
            return {'date': day.isoformat(), 'due': 0, 'coverage': []}
    board = scoreboard(day, fresh)
    captured = now()
    rows, pregame, with_odds, props = [], 0, 0, {'snapshots': 0, 'unchanged': 0, 'not_posted': 0, 'errors': 0}
    coverage = []
    for event in board.get('events') or []:
        game = parse.event_game(event)
        odds = ((event.get('competitions') or [{}])[0]).get('odds')
        with_odds += bool(odds)
        if parse.line_phase(game['state'], game['start'], captured) != 'pregame':
            continue
        if due is not None and game['event_id'] not in due:
            continue
        pregame += 1
        record = {'event_id': game['event_id'], 'start': game['start'],
                  'captured_at': captured.isoformat(), 'lines': bool(odds), 'props': 'missing'}
        coverage.append(record)
        rows += parse.lines(odds, event_id=game['event_id'], state=game['state'], start=game['start'],
                            captured_at=captured)
        try:
            payload = fresh(PROPS.format(event=game['event_id']), endpoint='stats-props')
        except EspnError as error:
            if error.status == 404:  # Not posted yet; a later run tries again.
                props['not_posted'] += 1
                continue
            store.error('espn', game['event_id'], 'props', captured.isoformat(), f'{type(error).__name__}: {error}')
            props['errors'] += 1
            record['props'] = 'error'
            continue
        # Stamp on receipt: a response that lands after tip is not pregame and is dropped.
        received = now()
        parsed = parse.props(game['event_id'], payload, start=game['start'], captured_at=received)
        record['props_received_at'] = received.isoformat()
        record['props'] = 'available' if any(r['phase'] == 'pregame' for r in parsed) else 'empty_or_late'
        added = store.add_pregame_props(parsed)
        props['snapshots' if added else 'unchanged'] += 1
    for record in coverage:
        store.add_capture(record, capture_slot(minutes_to_tip(record, captured)))
    store.save('espn', day.isoformat() + '@' + captured.isoformat(), 'market-coverage',
               {'events': coverage}, captured.isoformat(), {})
    return {'coverage': coverage, 'date': day.isoformat(), 'due': len(due) if due is not None else None,
            'events': len(board.get('events') or []), 'pregame_events': pregame,
            'events_with_odds': with_odds, 'lines_added': store.add_pregame_lines(rows), 'props': props}


def daily(store, *, espn, fresh=None, dataverse=None, now=now_utc):
    """Yesterday's finished games, today's pregame lines and, given `dataverse`, its new files (Pacific dates)."""
    today = now().astimezone(PACIFIC).date()
    result = {'pull': pull(today - timedelta(days=1), store, espn=espn, now=now),
              'lines': capture_lines(today, store, espn=espn, fresh=fresh, now=now)}
    if dataverse:
        result['dataverse'] = dataverse(today)
    result['complete'] = result['pull']['complete'] and (result.get('dataverse') or {}).get('status', 'ok') == 'ok'
    return result
