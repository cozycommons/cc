"""Private, saved-input odds attribution. No collection or transaction paths.

Points explain changes in expected totals, not additive win-probability effects.
Clock is the residual forecast change (including model/mean refreshes).
"""
import copy
import hashlib
import json
from datetime import datetime

KINDS = ('news', 'move', 'scoring', 'clock', 'lineup_or_availability')
NEAR_ZERO = 2


def init_swings(db):
    db.execute('''CREATE TABLE IF NOT EXISTS simulation_swings (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL, season INTEGER NOT NULL, matchup_id INTEGER NOT NULL,
        captured_at TEXT NOT NULL, previous_at TEXT NOT NULL, evidence_key TEXT NOT NULL, payload TEXT NOT NULL,
        UNIQUE(account_id,season,matchup_id,captured_at,evidence_key))''')
    db.execute('CREATE INDEX IF NOT EXISTS swing_lookup ON simulation_swings(account_id,season,matchup_id,captured_at,seq)')
    db.commit()


def _time(stamp):
    return datetime.fromisoformat(stamp.replace('Z', '+00:00'))


def _players(replay):
    return {(side, p['id'], day['date']): p for day in replay['days']
            for side, players in enumerate(day['players']) for p in players}


def _inputs(replay):
    return {(p['side'], p['id'], p['date']): p for p in replay.get('inputs', [])}


def _value(player):
    return player.get('mean', 0)*player.get('p_play', 1) if player else 0


def _match(action, key, before, after, replay):
    side, pid, day = key
    if action.get('team_id') != replay['team_ids'][side] or action.get('player_id') != pid:
        return False
    kind = action.get('kind')
    if kind in ('ADD', 'WAIVER ADD'):
        return not before and bool(after)
    if kind in ('DROP', 'TRADE'):
        return bool(before) and not after
    if kind == 'LINEUP' and day == replay['date']:
        start = lambda slot: slot is not None and slot not in (12, 13)
        return (not before and bool(after) and not start(action.get('from_slot')) and start(action.get('to_slot')) or
                bool(before) and not after and start(action.get('from_slot')) and not start(action.get('to_slot')))
    return False


def classify(before, after, events=(), *, estimate=True):
    """Classify one consecutive pair, using only positively matched in-window evidence."""
    if (before.get('version') != 'scenario-v2' or after.get('version') != 'scenario-v2' or
            before['team_ids'] != after['team_ids']):
        return None
    old_chance, chance = before['days'][-1]['chance'], after['days'][-1]['chance']
    delta = chance-old_chance
    if abs(delta) < 5:
        return None
    start, end = _time(before['captured_at']), _time(after['captured_at'])
    if end <= start:
        return None
    actions = [(e['id'], a) for e in events if start.timestamp()*1000 < e['date'] <= end.timestamp()*1000
               for a in e['actions']]
    old, new, old_inputs, new_inputs = _players(before), _players(after), _inputs(before), _inputs(after)
    causes, moved = [], []
    def add(kind, side, points, **detail):
        causes.append({'kind': kind, 'side': side, 'points': round(points, 3), **detail})
    for side in range(2):
        scored = after['scores'][side]-before['scores'][side]
        if scored:
            add('scoring', side, scored, change='Score changed')
    states = {d['date']: d.get('state') for d in after['days']}
    for key in sorted(old.keys() | new.keys()):
        side, pid, day = key
        b, a = old.get(key), new.get(key)
        ib, ia = old_inputs.get(key, b or {}), new_inputs.get(key, a or {})
        points = _value(a)-_value(b)
        changed_availability = a and b and (ib.get('status') != ia.get('status') or b.get('p_play', 1) != a.get('p_play', 1))
        if abs(points) < .001 and not changed_availability:
            continue
        detail = {'player_id': pid, 'name': (a or b).get('name', f'Player #{pid}'), 'date': day}
        matched = [eid for eid, action in actions if _match(action, key, b, a, after)]
        finished = day < after['date'] or states.get(day) == 'final' or ia.get('game_state') == 'post'
        # Final games and an already exhausted remaining mean are ordinary decay.
        if not a and (finished or _value(b) <= NEAR_ZERO):
            add('clock', side, points, change='Remaining projection ended', **detail)
        elif matched:
            add('move', side, points, change='Entered forecast' if a else 'Left forecast', evidence_ids=matched, **detail)
            moved.append(key)
        elif a and b:
            pb, pa = b.get('p_play', 1), a.get('p_play', 1)
            gate = pb == .97 and pa == 1 and ib.get('status') == ia.get('status')
            availability = a['mean']*(pa-pb) if not gate else 0
            if availability:
                add('news', side, availability, change=f"Availability {pb:g} → {pa:g}",
                    status_before=ib.get('status'), status_after=ia.get('status'), **detail)
            elif ib.get('status') != ia.get('status'):
                add('news', side, 0, change='Status changed', status_before=ib.get('status'), status_after=ia.get('status'), **detail)
            residual = points-availability
            if abs(residual) >= .001:
                add('clock', side, residual, change='Remaining projection changed', **detail)
        elif ib and ia and (ib.get('p_play') == 0 or ia.get('p_play') == 0) and (ib.get('status') != ia.get('status') or ib.get('p_play') != ia.get('p_play')) and not finished:
            pb, pa = ib.get('p_play'), ia.get('p_play')
            if pb is not None and pa is not None and not (pb == .97 and pa == 1 and ib.get('status') == ia.get('status')):
                add('news', side, points, change='Entered forecast' if a else 'Left forecast',
                    status_before=ib.get('status'), status_after=ia.get('status'), **detail)
            else:
                add('lineup_or_availability', side, points, change='Forecast membership changed; cause unverified', **detail)
        else:
            add('lineup_or_availability', side, points, change='Forecast membership changed; cause unverified', **detail)
    # Point contributions are grouped by cause and side, never summed as odds.
    contributions = {kind: [0.0, 0.0] for kind in KINDS}
    for c in causes:
        contributions[c['kind']][c['side']] += c['points']
    contributions = {k: [round(p, 3) for p in v] for k, v in contributions.items()}
    # Aggregate per cause/side so many small clock changes compete with live scoring.
    primary = max(KINDS, key=lambda k: max(abs(v) for v in contributions[k]))
    if not any(abs(v) for values in contributions.values() for v in values):
        primary = 'clock'
        add('clock', 0, 0, change='Odds changed with no expected-point change')
    row = {'previous_at': before['captured_at'], 'captured_at': after['captured_at'],
           'scoring_date': after['date'], 'chance_before': old_chance, 'chance': chance,
           'chance_delta_pp': delta, 'bundled': (end-start).total_seconds() > 900,
           'gap_minutes': round((end-start).total_seconds()/60, 1), 'primary': primary,
           'causes': causes, 'contributions': contributions, 'decision_value': None}
    if moved and estimate:
        row['decision_value'] = decision_value(before, after, moved)
    return row


def decision_value(before, after, moved):
    """Undo only matched membership changes at the after clock/scores/assumptions.

    No legal-lineup reoptimization is possible from historical frozen selections.
    Refuse an old live mean when the after capture no longer has a remaining mean.
    """
    from .simulation import paired_delta
    old, inputs = _players(before), _inputs(after)
    undone = copy.deepcopy(after['days'])
    for side, pid, date in moved:
        day = next((d for d in undone if d['date'] == date), None)
        if day is None:
            return {'label': 'Uncalibrated estimate', 'blocked_reason': 'Saved forecast horizon changed'}
        day['players'][side] = [p for p in day['players'][side] if p['id'] != pid]
        previous = old.get((side, pid, date))
        if previous:
            current = inputs.get((side, pid, date))
            if not day.get('pregame') and day.get('state') != 'projected':
                return {'label': 'Uncalibrated estimate', 'blocked_reason': 'No saved remaining value for removed live player'}
            restored = {**previous, **{k: current[k] for k in ('mean', 'p_play', 'status') if current and current.get(k) is not None}}
            day['players'][side].append(restored)
    # matchup v2.2: both sides keep the after capture's stream inputs (open starts are not recomputed).
    v22 = dict(streams=after['streams'], spread=after.get('spread', 1.0)) if after.get('streams') else {}
    result = paired_delta(undone, after['days'], after['scores'], trials=after['trials'], seed=after['seed'],
                          cv=after['cv'], bias=after['bias'], **v22)
    return {**result, 'label': 'Uncalibrated estimate', 'sides': sorted({key[0] for key in moved}),
            'basis': 'Matched forecast entries undone at saved scores and clock; frozen selections, no lineup reoptimization. Positive gain favors us.'}


def evidence(db, account_id, season, before_at, after_at):
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    events = []
    if 'league_activity' in tables:
        events = [json.loads(r[0]) for r in db.execute('''SELECT payload FROM league_activity
            WHERE account_id=? AND season=? AND occurred_at>? AND occurred_at<=?''',
            (account_id, season, _time(before_at).timestamp()*1000, _time(after_at).timestamp()*1000))]
    if 'swap_events' in tables:
        for raw, in db.execute('SELECT payload FROM swap_events'):
            e = json.loads(raw)
            if e.get('account_id') != account_id or not e.get('roster_confirmed') or not e.get('time'):
                continue
            if not _time(before_at) < _time(e['time']) <= _time(after_at):
                continue
            events.append({'id': e['attempt_id'], 'date': _time(e['time']).timestamp()*1000,
                           'actions': [{'kind': kind, 'team_id': e['team_id'], 'player_id': e[field]['id']}
                                       for kind, field in (('ADD', 'add'), ('DROP', 'drop')) if e.get(field)]})
    return events


def persist_pair(db, account_id, season, matchup_id, before, after):
    events = evidence(db, account_id, season, before['captured_at'], after['captured_at'])
    fingerprint = hashlib.sha256(json.dumps(sorted(events, key=lambda e: str(e['id'])), sort_keys=True).encode()).hexdigest()
    if db.execute('''SELECT 1 FROM simulation_swings WHERE account_id=? AND season=? AND matchup_id=?
                  AND captured_at=? AND evidence_key=?''',
                  (account_id, season, matchup_id, after['captured_at'], fingerprint)).fetchone():
        return 0
    row = classify(before, after, events)
    if row is None:
        return 0
    row.update(season=season, matchup_id=matchup_id)
    # Late Radar evidence appends a revision; original records remain untouched.
    with db:
        cursor = db.execute('''INSERT OR IGNORE INTO simulation_swings
            (account_id,season,matchup_id,captured_at,previous_at,evidence_key,payload) VALUES(?,?,?,?,?,?,?)''',
            (account_id, season, matchup_id, row['captured_at'], row['previous_at'], fingerprint, json.dumps(row)))
    return cursor.rowcount


def after_capture(db, account_id, result):
    """Only two indexed replay reads on capture; API reads never parse replays."""
    rows = db.execute('''SELECT payload FROM simulation_replays WHERE account_id=? AND season=?
        AND matchup_id=? AND captured_at<=? ORDER BY captured_at DESC LIMIT 2''',
        (account_id, result['season'], result['matchup_id'], result['captured_at'])).fetchall()
    if len(rows) == 2:
        return persist_pair(db, account_id, result['season'], result['matchup_id'], json.loads(rows[1][0]), json.loads(rows[0][0]))
    return 0


def backfill(db):
    """Stream replay pairs; append only when evidence differs, never rewrite history."""
    count, previous, group = 0, None, None
    # Close each read before writing: an open cursor deadlocks against the running server.
    keys = db.execute('''SELECT account_id,season,matchup_id,captured_at FROM simulation_replays
        ORDER BY account_id,season,matchup_id,captured_at''').fetchall()
    for aid, season, matchup, stamp in keys:
        current = json.loads(db.execute('''SELECT payload FROM simulation_replays WHERE account_id=? AND season=?
            AND matchup_id=? AND captured_at=?''', (aid, season, matchup, stamp)).fetchone()[0])
        if group == (aid, season, matchup):
            count += persist_pair(db, aid, season, matchup, previous, current)
        previous, group = current, (aid, season, matchup)
    return {'inserted': count}


def list_swings(db, account_id, season, matchup_id=None):
    sql = 'SELECT payload FROM simulation_swings WHERE account_id=? AND season=?'
    args = [account_id, season]
    if matchup_id is not None:
        sql += ' AND matchup_id=?'
        args.append(matchup_id)
    sql += ''' AND seq=(SELECT MAX(newer.seq) FROM simulation_swings AS newer
        WHERE newer.account_id=simulation_swings.account_id AND newer.season=simulation_swings.season
        AND newer.matchup_id=simulation_swings.matchup_id AND newer.captured_at=simulation_swings.captured_at)'''
    return [json.loads(r[0]) for r in db.execute(sql+' ORDER BY captured_at', args)]


def report(store):
    accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1:
        return {'swings': []}
    aid, season = accounts[0]
    return {'season': season, 'swings': list_swings(store.db, aid, season), 'read_only': True}
