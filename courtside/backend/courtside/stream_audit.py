"""Final credited-start evidence and read-only stream audits; no ESPN access."""
import json
import logging
import math
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

from . import saved_evidence

VERSION = 'stream-audit-v1'


def _finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def _utc(value):
    return datetime.fromisoformat(value.replace('Z', '+00:00'))


def _events(db, account):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='league_activity'").fetchone():
        return []
    result = []
    for raw, in db.execute('SELECT payload FROM league_activity WHERE account_id=? AND season=? '
                          'ORDER BY occurred_at,event_id', (account['id'], account['season'])):
        event = json.loads(raw)
        for action in event.get('actions', []):
            if action.get('kind') in {'ADD', 'WAIVER ADD', 'DROP', 'TRADE'}:
                result.append({'at': event['date'], **{k: action.get(k) for k in
                               ('kind', 'team_id', 'player_id', 'player')}})
    return result


def capture(store, account, simulation):
    """Archive allowlisted finals before current-matchup performance rolls off.

    Corrections append a new snapshot. Unknown results remain unknown, never DNP
    zeros. Only a final day AND final player game can contribute actual points.
    """
    try:
        stamp = simulation['captured_at']
        ids = simulation['team_ids']
        days = []
        for day in simulation.get('performance', []):
            if day.get('state') != 'final':
                continue
            for side, team_id in enumerate(ids):
                players = []
                for p in day.get('players', [])[side]:
                    players.append(_player(p, True))
                lineups = day.get('lineup', [])
                if side < len(lineups):
                    for p in lineups[side].get('left_out', []):
                        players.append(_player(p, False))
                days.append({'date': day['date'], 'team_id': team_id, 'players': players})
        if not days:
            return
        saved_evidence.append(store.db, 'credited_day_snapshots', account, stamp,
                              simulation['date'], simulation['matchup_id'],
                              {'version': VERSION, 'days': days, 'our_team_id': ids[0],
                               'matchup_start': simulation.get('matchup_start'),
                               'through': simulation.get('through'), 'events': _events(store.db, account)}, deduplicate=True)
    except Exception as error:
        logging.getLogger(__name__).warning('Credited-day archive unavailable: %s', type(error).__name__)


def _player(player, credited):
    game = player.get('game') or {}
    actual = player.get('actual')
    final = game.get('state') == 'post'
    return {'id': player['id'], 'name': player.get('name'), 'slot': player.get('slot'),
            'credited': credited, 'actual': actual if final and _finite(actual) else None,
            'game_final': final, 'tipoff': game.get('start'),
            'acquired': player.get('acquired'),
            'minutes': (player.get('box') or {}).get('min')}


def _latest(db, table, account_id, season, matchup_id=None):
    if not db.execute('SELECT 1 FROM sqlite_master WHERE name=?', (table,)).fetchone():
        return []
    query = f'SELECT captured_at,matchup_id,payload FROM {table} WHERE account_id=? AND season=?'
    params = [account_id, season]
    if matchup_id is not None:
        query += ' AND matchup_id=?'
        params.append(matchup_id)
    return db.execute(query+' ORDER BY captured_at', params).fetchall()


def _score_plan(days, actuals, adopted):
    points, predicted, missing, starts = 0.0, 0.0, [], 0
    for day in days:
        predicted += day['points']
        for pid in day['starters']:
            row = actuals.get((day['date'], pid))
            if row is None or not _finite(row.get('actual')):
                missing.append({'date': day['date'], 'id': pid})
            else:
                points += row['actual']
                starts += 1
    return {'forecast_points': round(predicted, 2),
            'actual_points': round(points, 2) if not missing else None,
            'known_actual_points': round(points, 2), 'known_starts': starts,
            'missing': missing, 'complete': not missing, 'adopted_lineups': adopted}


def report(db, account_id, season, matchup_id=None):
    """Post-acquisition credited results, plus fully labelled frozen comparisons."""
    snapshots = _latest(db, 'credited_day_snapshots', account_id, season, matchup_id)
    days, events, calendars = {}, {}, {}
    for stamp, matchup, raw in snapshots:
        evidence = json.loads(raw)
        calendars[matchup] = {k:evidence.get(k) for k in ('our_team_id','matchup_start','through')}
        for day in evidence['days']:
            days[(matchup, day['date'], day['team_id'])] = {**day, 'captured_at': stamp}
        for e in evidence.get('events', []):
            events[(e['at'], e['team_id'], e['player_id'], e['kind'])] = e
    # Include newly archived acquisitions even if no final day has appeared yet.
    for e in _events(db, {'id': account_id, 'season': season}):
        events[(e['at'], e['team_id'], e['player_id'], e['kind'])] = e
    ordered = sorted(events.values(), key=lambda e: (e['at'], e['kind'], e['player_id']))
    rows, unknown = [], []
    for (matchup, day, tid), evidence in sorted(days.items()):
        if tid != calendars[matchup].get('our_team_id'):
            continue
        for p in evidence['players']:
            if not p['credited']:
                continue
            if not p.get('tipoff'):
                unknown.append({'date':day, 'team_id':tid, 'id':p['id'], 'acquired_at':None})
                continue
            tip = _utc(p['tipoff']).timestamp()*1000
            prior = [e for e in ordered if e['team_id'] == tid and e['player_id'] == p['id'] and e['at'] < tip]
            last = prior[-1] if prior else None
            # A later drop/reacquisition cannot claim a game's production twice.
            start = calendars[matchup].get('matchup_start')
            after_start = bool(start and last and datetime.fromtimestamp(last['at']/1000, ZoneInfo('America/Los_Angeles')).date().isoformat() >= start)
            acquired = last if last and last['kind'] in {'ADD', 'WAIVER ADD'} and after_start else None
            if p.get('actual') is None:
                unknown.append({'date':day, 'team_id':tid, 'id':p['id'],
                                'acquired_at':acquired['at'] if acquired else None})
                continue
            rows.append({'matchup_id': matchup, 'date': day, 'team_id': tid,
                         **{k:p.get(k) for k in ('id','name','slot','actual')},
                         'post_acquisition': acquired is not None,
                         'acquired_at': acquired['at'] if acquired else None,
                         'dnp': p.get('minutes') == 0})
    stream = [r for r in rows if r['post_acquisition']]
    plan_rows = _latest(db, 'add_path_plans', account_id, season, matchup_id)
    comparisons = []
    for stamp, matchup, raw in plan_rows:
        frozen = json.loads(raw)
        plan = frozen.get('plan') or {}
        tid = frozen.get('our_team_id')
        if tid is None:
            continue
        actuals, credited = {}, {}
        for (mid, day, team_id), evidence in days.items():
            if mid == matchup and team_id == tid:
                credited[day] = {p['id'] for p in evidence['players'] if p['credited']}
                for p in evidence['players']:
                    actuals[(day, p['id'])] = p
        for label, candidate in [('no_move', frozen.get('baseline') or {}), ('plan', plan)]:
            horizon = candidate.get('days') or []
            if not horizon:
                comparisons.append({'captured_at':stamp, 'matchup_id':matchup, 'kind':label,
                                    'complete':False, 'reason':'Frozen daily starter IDs unavailable.'})
                continue
            # A forecast captured after a day's first tip is not ex-ante evidence.
            capture_day = _utc(stamp).astimezone(ZoneInfo('America/Los_Angeles')).date().isoformat()
            future = [d for d in horizon if d['date'] > capture_day or
                      d['date'] == capture_day and frozen.get('lock', {}).get('state') == 'open']
            if not future:
                comparisons.append({'captured_at':stamp, 'matchup_id':matchup, 'kind':label,
                                    'complete':False, 'reason':'No verified pregame daily lineup in this capture.'})
                continue
            adopted = bool(future) and all(set(d['starters']) == credited.get(d['date']) for d in future)
            comparisons.append({'captured_at':stamp, 'matchup_id':matchup, 'kind':label,
                                **_score_plan(future, actuals, adopted),
                                'basis':'Frozen lineup scored against known final outcomes; hypothetical unless adopted.'})
    acquisitions = []
    for e in ordered:
        if e['kind'] not in {'ADD','WAIVER ADD'}:
            continue
        day_added = datetime.fromtimestamp(e['at']/1000, ZoneInfo('America/Los_Angeles')).date().isoformat()
        if not any(e['team_id'] == c.get('our_team_id') and c.get('matchup_start') and c.get('through') and
                   c['matchup_start'] <= day_added <= c['through'] for c in calendars.values()):
            continue
        earned = [r for r in stream if r['team_id']==e['team_id'] and r['id']==e['player_id']
                  and r['acquired_at']==e['at']]
        acquisitions.append({'id':e['player_id'],'name':e.get('player'),'acquired_at':e['at'],
                             'credited_games':len(earned),'points':sum(r['actual'] for r in earned),
                             'unknown_credited_games':sum(r['team_id']==e['team_id'] and r['id']==e['player_id']
                                 and r.get('acquired_at')==e['at'] for r in unknown),
                             'basis':'Observed final credited games after this acquisition; zero is not proof of no missed coverage.'})
    return {'version':VERSION, 'read_only':True, 'season':season, 'matchup_id':matchup_id,
            'final_days':sum(tid == calendars[mid].get('our_team_id') for mid,day,tid in days), 'credited_games':len(rows),
            'credited_points':round(sum(r['actual'] for r in rows),2),
            'adds_used_observed':sum(e['kind'] in {'ADD','WAIVER ADD'} and
                any(e['team_id'] == c.get('our_team_id') and c.get('matchup_start') and c.get('through') and
                    c['matchup_start'] <= datetime.fromtimestamp(e['at']/1000, ZoneInfo('America/Los_Angeles')).date().isoformat() <= c['through']
                    for c in calendars.values()) for e in ordered),
            'acquisitions':acquisitions,
            'post_acquisition_credited_games':len(stream),
            'post_acquisition_points':round(sum(r['actual'] for r in stream),2),
            'post_acquisition_dnp_zeros':sum(r['dnp'] and r['actual']==0 for r in stream),
            'unknown_credited_results':unknown, 'rows':rows,
            'frozen_comparisons':comparisons,
            'no_move_counterfactual':None,
            'limitations':['Final days only; bench games never count as credited production.',
                'An acquisition is matched only when its timestamp precedes the game tipoff.',
                'Partial frozen comparisons are not a realized plan score.',
                'No complete no-move counterfactual is inferred from missing historical rosters or outcomes.',
                'One observed matchup cannot establish season-long stream-slot value.']}


def read_only_report(path=None, matchup_id=None):
    from .backtest import read_only_db
    db = read_only_db(path)
    try:
        accounts = db.execute('SELECT id,season FROM accounts').fetchall()
        if len(accounts) != 1:
            raise ValueError('Exactly one connected account is required')
        return report(db, accounts[0][0], accounts[0][1], matchup_id)
    finally:
        db.close()
