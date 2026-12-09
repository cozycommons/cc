"""wire-watch-v1 (owner 2026-11-08): rival players who may reach the free-agent wire and that we would want.

App rule, unproven: a healthy rival player in his team's bottom BOTTOM by season average (the number ESPN
shows managers) whose private per-game value (the trade workbench's private_ppg) beats our weakest
droppable player's on the same basis. Evidence for the rule (season_replays rosters 2026-11-03..08, overlapping
team-days, one week of data): such bottom-3 players were dropped within 7 days on 31% of team-days against
4.4% for everyone else; players out long were held (0 of 30), so they are not on it.

The out-starter job freezes the list once per Pacific day with every rival player as control; `score` counts
the drops within HORIZON of each freeze. Display only: the Plan tab and the out-starter freeze are its only
callers; no forecast, lineup, trade gate or autopilot path imports it.
"""
import json
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from . import saved_evidence

VERSION = 'wire-watch-v1'
TABLE = 'wire_watch_freezes'
PACIFIC = ZoneInfo('America/Los_Angeles')
BOTTOM = 3
HORIZON = timedelta(days=7)
OUT = {'OUT', 'INJURY_RESERVE', 'SUSPENSION'}


def init(db):
    db.execute(f'''CREATE TABLE IF NOT EXISTS {TABLE} (
        account_id TEXT NOT NULL, season INTEGER NOT NULL, captured_at TEXT NOT NULL,
        scoring_date TEXT NOT NULL, matchup_id INTEGER NOT NULL,
        content_hash TEXT NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY(account_id,season,captured_at))''')
    for action in ('UPDATE', 'DELETE'):
        db.execute(f'''CREATE TRIGGER IF NOT EXISTS {TABLE}_no_{action.lower()}
            BEFORE {action} ON {TABLE} BEGIN SELECT RAISE(ABORT, 'append only'); END''')
    db.commit()


def rosters(db, account_id, season):
    """(captured_at, every fantasy roster) from the latest season replay, or (None, [])."""
    for stamp, raw in db.execute('SELECT captured_at,payload FROM season_replays WHERE account_id=? AND season=? '
                                 'ORDER BY captured_at DESC LIMIT 5', (account_id, season)):
        teams = (json.loads(raw).get('season_v2_inputs') or {}).get('rosters')
        if teams:
            return stamp, teams
    return None, []


def compute(teams, bench, protected):
    """{weakest, rows, bottom}: rows are the wanted bottom players, bottom every rival's bottom ids (for scoring).

    bench: the trade workbench snapshot (private_ppg per player, our team id, team names).
    protected: our ids that never count as the weakest (guarded holds, hold pins)."""
    value = {p['id']: p.get('private_ppg') for p in bench.get('players') or []}
    names = {t['id']: t['name'] for t in bench.get('teams') or []}
    ours = bench.get('our_team_id')
    mine = next((t for t in teams if t['id'] == ours), {'players': []})['players']
    droppable = [p for p in mine if p['id'] not in protected and p.get('slot') != 13
                 and isinstance(value.get(p['id']), (int, float))]
    weakest = min(droppable, key=lambda p: value[p['id']], default=None)
    floor = value[weakest['id']] if weakest else None
    rows, bottom = [], {}
    for team in teams:
        if team['id'] == ours:
            continue
        healthy = [p for p in team['players'] if p.get('injury') not in OUT]
        low = sorted(healthy, key=lambda p: p.get('actual_to_date') or 0)[:BOTTOM]
        bottom[str(team['id'])] = [p['id'] for p in low]
        for rank, p in enumerate(low, 1):
            v = value.get(p['id'])
            if floor is not None and isinstance(v, (int, float)) and v > floor:
                rows.append({'id': p['id'], 'name': p['name'], 'fantasy_team': names.get(team['id'], team.get('name')),
                             'team_id': team['id'], 'pro_team': p.get('pro_team'), 'rank': rank, 'of': len(healthy),
                             'average': round(p.get('actual_to_date') or 0, 1), 'prior': round(p.get('prior') or 0, 1),
                             'games': p.get('games_played'), 'value': v, 'vs': round(v - floor, 2)})
    return {'weakest': {'id': weakest['id'], 'name': weakest['name'], 'value': floor} if weakest else None,
            'rows': sorted(rows, key=lambda r: -r['vs']), 'bottom': bottom,
            'rivals': {str(t['id']): [p['id'] for p in t['players']] for t in teams if t['id'] != ours}}


def _bench(db, account_id, season):
    row = db.execute('SELECT payload FROM preferences WHERE key=?', (f'workbench:{account_id}:{season}',)).fetchone()
    return json.loads(row[0]) if row else {}


def view(db, account_id, season, protected):
    stamp, teams = rosters(db, account_id, season)
    bench = _bench(db, account_id, season)
    if not teams or not bench:
        return {'version': VERSION, 'blocked_reason': 'Rosters or trade workbench not captured.'}
    result = compute(teams, bench, protected)
    return {'version': VERSION, 'blocked_reason': None, 'rosters_at': stamp, 'values_at': bench.get('captured_at'),
            'weakest': result['weakest'], 'rows': result['rows'], 'score': score(db, account_id, season)}


def capture(store, protected, now=None):
    """One freeze per Pacific day (out-starter job), with every rival roster as control."""
    now = now or datetime.now(timezone.utc)
    accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1:
        return {'status': 'skipped', 'reason': 'one connected account is required'}
    account = {'id': accounts[0][0], 'season': accounts[0][1]}
    init(store.db)
    day = now.astimezone(PACIFIC).date().isoformat()
    if store.db.execute(f'SELECT 1 FROM {TABLE} WHERE account_id=? AND season=? AND scoring_date=?',
                        (account['id'], account['season'], day)).fetchone():
        return {'status': 'current', 'day': day}
    stamp, teams = rosters(store.db, account['id'], account['season'])
    bench = _bench(store.db, account['id'], account['season'])
    if not teams or not bench:
        return {'status': 'skipped', 'reason': 'rosters or trade workbench not captured'}
    result = compute(teams, bench, protected)
    payload = {'version': VERSION, 'frozen_at': now.isoformat(), 'rosters_at': stamp, 'weakest': result['weakest'],
               'flagged': [{'id': r['id'], 'team_id': r['team_id'], 'name': r['name']} for r in result['rows']],
               'bottom': result['bottom'], 'rivals': result['rivals']}
    saved_evidence.append(store.db, TABLE, account, now.isoformat(), day, 0, payload)
    return {'status': 'saved', 'day': day, 'flagged': len(payload['flagged'])}


def drops(db, account_id, season):
    """[(at, fantasy team id, player id)] for every league drop."""
    out = []
    for raw, in db.execute('SELECT payload FROM league_activity WHERE account_id=? AND season=? ORDER BY occurred_at',
                           (account_id, season)):
        e = json.loads(raw)
        at = datetime.fromtimestamp(e['date'] / 1000, timezone.utc)
        out += [(at, a['team_id'], a['player_id']) for a in e.get('actions', []) if a.get('kind') == 'DROP']
    return out


def score(db, account_id, season, now=None):
    """Matured freezes: of the flagged, the other bottom players and the rest, how many their team dropped
    within HORIZON. Freezes repeat players day to day, so counts are player-days, not independent players."""
    now = now or datetime.now(timezone.utc)
    init(db)
    seen = drops(db, account_id, season)
    tally = {k: [0, 0] for k in ('flagged', 'bottom', 'rest')}
    matured = pending = 0
    for stamp, raw in db.execute(f'SELECT captured_at,payload FROM {TABLE} WHERE account_id=? AND season=? '
                                 'ORDER BY captured_at', (account_id, season)):
        at = datetime.fromisoformat(stamp)
        if now - at < HORIZON:
            pending += 1
            continue
        matured += 1
        p = json.loads(raw)
        flagged = {(f['team_id'], f['id']) for f in p['flagged']}
        bottom = {(int(t), pid) for t, ids in p['bottom'].items() for pid in ids}
        for team, ids in p['rivals'].items():
            for pid in ids:
                key = (int(team), pid)
                kind = 'flagged' if key in flagged else 'bottom' if key in bottom else 'rest'
                tally[kind][1] += 1
                tally[kind][0] += any(t == key[0] and q == pid and at <= d < at + HORIZON for d, t, q in seen)
    return {'matured': matured, 'pending': pending, 'horizon_days': HORIZON.days,
            **{k: {'dropped': a, 'of': n} for k, (a, n) in tally.items()}}
