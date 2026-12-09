"""Descriptive empty-start estimates. No decision path reads these results."""
import json
from collections import Counter
from datetime import datetime, timedelta, timezone

from espn.lineup import STARTING_SLOT_IDS, plan_lineup
from .lost_starts import PT, stamp

CAVEAT = ('Estimates from the saved top-100 pool, not the whole wire. Adds were capped at 7 per matchup; '
          'not every empty start was fillable. Fillable within remaining adds takes the best k starts '
          'by saved ESPN projection, once per matchup. An add lasts more than one day: this is a rough '
          'bound, not an optimum. Missing snapshots, projections, health or boxes are unknown. '
          'Final roster reconstruction cannot prove every intermediate lock or availability change.')


def tables(db):
    return {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def match(rows, counts, day):
    """Use the actual lineup planner for both roster and pool slot assignment."""
    entries = [{'playerId': r['id'], 'lineupSlotId': r['slot'], 'playerPoolEntry': {'player': {
        'id': r['id'], 'fullName': r.get('name') or str(r['id']), 'proTeamId': r['id'],
        'eligibleSlots': r.get('eligible') or [], 'injuryStatus': 'OUT' if r.get('out') else 'ACTIVE',
        'stats': [{'statSourceId': 1, 'statSplitTypeId': 5, 'scoringPeriodId': 1,
                   'appliedTotal': r.get('projection') if r.get('projection') is not None else 1}]}}}
        for r in rows]
    plan = plan_lineup({'roster': {'entries': entries}},
                       {'settings': {'rosterSettings': {'lineupSlotCounts': counts}}}, 1,
                       {r['id'] for r in rows if r.get('game') and not r.get('out')},
                       scoring_date=datetime.fromisoformat(day).date())
    return {p['player_id']: p['to_slot'] for p in plan['players'] if p['scheduled']
            and p['to_slot'] in STARTING_SLOT_IDS}


def inputs(db, aid, season):
    from . import minutes_trend, fraud_watch
    names = tables(db)
    schedule = {}
    if 'season_schedules' in names:
        r = db.execute('SELECT payload FROM season_schedules WHERE season=?', (season,)).fetchone()
        schedule = json.loads(r[0]).get('days', {}) if r and r[0] else {}
    snapshots = [(stamp(at), json.loads(raw)) for at, raw in db.execute(
        'SELECT captured_at,payload FROM free_agent_snapshots WHERE account_id=? AND season=? ORDER BY captured_at',
        (aid, season))] if 'free_agent_snapshots' in names else []
    events = [json.loads(r[0]) for r in db.execute(
        'SELECT payload FROM league_activity WHERE account_id=? AND season=? ORDER BY occurred_at',
        (aid, season))] if 'league_activity' in names else []
    if 'swap_events' in names:
        for raw, in db.execute('SELECT payload FROM swap_events ORDER BY seq'):
            swap = json.loads(raw)
            if swap.get('account_id') != aid or not swap.get('roster_confirmed') or not swap.get('add'):
                continue
            at = stamp(swap.get('time'))
            if not at:
                continue
            pid = swap['add']['id']
            if any(abs(e['date'] - at.timestamp()*1000) < 300000 and any(
                    a.get('player_id') == pid and a.get('team_id') == swap.get('team_id')
                    and a['kind'] in ('ADD', 'WAIVER ADD') for a in e.get('actions', [])) for e in events):
                continue
            events.append({'id': swap.get('attempt_id'), 'date': at.timestamp()*1000,
                           'actions': [{'kind': 'ADD', 'player_id': pid, 'team_id': swap.get('team_id')}]})
    pretip = [json.loads(r[0]) for r in db.execute(
        'SELECT payload FROM lost_start_pretip WHERE account_id=? AND season=? ORDER BY tip',
        (aid, season))] if 'lost_start_pretip' in names else []
    return schedule, snapshots, events, minutes_trend.box_lines(db, aid, season), fraud_watch.league_scoring(db, aid, season), pretip


def price(day, rows, counts, team, context):
    from .minutes_trend import points
    schedule, snapshots, events, boxes, scoring, pretip = context
    counts = {int(k): n for k, n in counts.items()}
    assigned = match(rows, counts, day) if counts else {}
    holes = Counter({s: n for s, n in counts.items() if s in STARTING_SLOT_IDS})
    holes.subtract(assigned.values())
    slots = [s for s, n in holes.items() for _ in range(max(0, n))]
    tips = [stamp(r['tip']) for r in rows if r.get('tip')] + [g['tip'] for games in boxes.values() for g in games if g['tip'].astimezone(PT).date().isoformat() == day]
    first = min(tips, default=None)
    prior = [(at, p) for at, p in snapshots if first and at < first]
    at, pool = prior[-1] if prior else (None, {})
    midpoint = first or datetime.fromisoformat(day).replace(tzinfo=PT)
    observed = [p for p in pretip if p['date'] == day]
    counter = next((t for t in pool.get('teams', []) if t['id'] == team), {})
    left = None
    if counter.get('used_matchup') is not None and counter.get('cap') is not None:
        # The saved ESPN counter is the anchor; activity supplies adds since that observation.
        later = {(e.get('id', e['date']), a['player_id']) for e in events if at.timestamp()*1000 < e['date'] < midpoint.timestamp()*1000
                 for a in e.get('actions', []) if a.get('team_id') == team and a['kind'] in ('ADD', 'WAIVER ADD')}
        left = max(0, counter['cap'] - counter['used_matchup'] - len(later))
    available = []
    roster_ids = {r['id'] for r in rows}
    for p in pool.get('pool', []):
        if p['id'] in roster_ids or p.get('status') != 'FREEAGENT' or p.get('injury') != 'ACTIVE':
            continue
        if p.get('team') not in schedule.get(day, []) or p.get('projection') is None:
            continue
        available.append({**p, 'slot': 12, 'game': True})
    # Match against the empty slots only; no hypothetical drop or roster change is authorized.
    targets = match(available, {**dict(Counter(slots)), 12: len(available)}, day) if slots and available else {}
    selected = sorted((p for p in available if p['id'] in targets), key=lambda p: (-p['projection'], p['id']))
    ir_open = max(0, counts.get(13, 0) - sum(r['slot'] == 13 for r in rows))
    free_capacity = min(ir_open, sum(r.get('out', False) and 13 in r.get('eligible', []) for r in rows))
    result = []
    for i, p in enumerate(selected):
        games = [g for g in boxes.get(p['id'], []) if g['tip'].astimezone(PT).date().isoformat() == day]
        scored = [points(g['stats'], scoring) for g in games] if scoring else []
        actual = sum(scored) if scored and all(v is not None for v in scored) else None
        result.append({'id': p['id'], 'name': p['name'], 'slot': targets[p['id']],
                       'projection': p['projection'], 'actual': actual, 'free_move': i < free_capacity,
                       'estimate': True})
    known_health = all('out' in r for r in rows)
    for p in result:
        if not p['free_move'] and not known_health:
            p['free_move'] = None
    def subtotal(selected, key):
        values = [p[key] for p in selected if p[key] is not None]
        return sum(values) if values else (0.0 if not selected and not slots else None)
    free = [p for p in result if p['free_move'] is True]
    return {'version': 'lost-starts-v2', 'empty_starts': len(slots) if counts else None,
            'projection': subtotal(result, 'projection'), 'actual': subtotal(result, 'actual'),
            'free_move_projection': subtotal(free, 'projection') if free else (0.0 if known_health else None),
            'free_move_actual': subtotal(free, 'actual') if free else (0.0 if known_health else None),
            'fillable_day_projection': subtotal(result[:left], 'projection') if left is not None else None,
            'fills': result, 'unknown_pricing': len(slots)-len(result),
            'unknown_actual': sum(p['actual'] is None for p in result),
            'free_move_capacity': free_capacity if known_health else None,
            'free_move_health_unknown': not known_health,
            'snapshot_at': at.isoformat() if at else None,
            'snapshot_age_hours': (first-at).total_seconds()/3600 if at else None,
            'first_tip': first.isoformat() if first else None,
            'matchup_id': pool.get('matchup_id'), 'adds_left': left,
            'pretip': [{k: p[k] for k in ('tip', 'observed_at', 'roster_as_of')} for p in observed], 'basis': 'pre-tip observations' if observed else 'final roster + same-day lineup observations',
            'coverage': CAVEAT}


def summarize(days):
    fills = [p for d in days for p in (d.get('empty') or {}).get('fills', [])]
    def total(rows, key):
        values = [p[key] for p in rows if p[key] is not None]
        return sum(values) if values else None
    matchups = {}
    for d in days:
        e = d.get('empty') or {}
        mid = e.get('matchup_id')
        if mid is None:
            continue
        m = matchups.setdefault(mid, {'matchup_id': mid, 'days': [], 'fills': [], 'adds_left': e['adds_left']})
        m['days'].append({'date': d['date'], 'adds_left': e['adds_left']})
        if m['adds_left'] is None and e['adds_left'] is not None:
            m['adds_left'] = e['adds_left']
        m['fills'].extend({**p, 'date': d['date'], 'adds_left': e['adds_left']} for p in e['fills'])
    chosen = []
    for m in matchups.values():
        candidates = sorted(m.pop('fills'), key=lambda p: -p['projection'])
        # Respect both the matchup's initial budget and each later observation's remaining budget.
        picked = []
        for p in candidates:
            if m['adds_left'] is None or p['adds_left'] is None:
                continue
            trial = picked + [p]
            if len(trial) <= m['adds_left'] and all(
                    sum(q['date'] >= d['date'] for q in trial) <= d['adds_left']
                    for d in m['days'] if d['adds_left'] is not None):
                picked.append(p)
        chosen.extend(picked)
        m.update(fillable_starts=len(picked), projection=total(picked, 'projection'), actual=total(picked, 'actual'))
    free = [p for p in fills if p['free_move']]
    other = [p for p in fills if p['free_move'] is False]
    return {'bench_losses': sum(d['points'] for d in days), 'empty_starts': sum((d.get('empty') or {}).get('empty_starts') or 0 for d in days),
            'priced_starts': len(fills), 'projection': total(fills, 'projection'), 'actual': total(fills, 'actual'),
            'other_starts': len(other), 'other_projection': total(other, 'projection'), 'other_actual': total(other, 'actual'),
            'free_move_starts': len(free), 'free_move_projection': total(free, 'projection'), 'free_move_actual': total(free, 'actual'),
            'fillable_starts': len(chosen), 'fillable_projection': total(chosen, 'projection'), 'fillable_actual': total(chosen, 'actual'),
            'unknown_pricing': sum((d.get('empty') or {}).get('unknown_pricing', 0) for d in days),
            'unknown_actual': sum(p['actual'] is None for p in fills),
            'unknown_budget_days': sum((d.get('empty') or {}).get('adds_left') is None for d in days),
            'unknown_health_days': sum((d.get('empty') or {}).get('free_move_health_unknown', True) for d in days),
            'matchups': list(matchups.values()), 'coverage': CAVEAT}


def capture(store, *, now=None, games=None):
    """One small private observation per distinct tip, from saved Radar (age is explicit)."""
    from . import out_starter
    now = now or datetime.now(timezone.utc)
    radar = out_starter.load(store)
    if not radar or radar.get('date') != now.astimezone(PT).date().isoformat():
        return {'captured': 0}
    if games is None:
        from .today import fetch_games
        games = fetch_games(now.astimezone(PT).date())
    tips = sorted({stamp(g.get('start')) for g in games.values() if g.get('start')})
    due = [t for t in tips if now < t <= now + timedelta(minutes=30)]
    if not due:
        return {'captured': 0}
    aid, season = store.db.execute('SELECT id,season FROM accounts').fetchone()
    store.db.executescript('''CREATE TABLE IF NOT EXISTS lost_start_pretip (
        account_id TEXT, season INTEGER, tip TEXT, payload TEXT,
        PRIMARY KEY(account_id,season,tip));
        CREATE TRIGGER IF NOT EXISTS lost_pretip_no_update BEFORE UPDATE ON lost_start_pretip
        BEGIN SELECT RAISE(ABORT,'append only'); END;
        CREATE TRIGGER IF NOT EXISTS lost_pretip_no_delete BEFORE DELETE ON lost_start_pretip
        BEGIN SELECT RAISE(ABORT,'append only'); END;''')
    def small(p):
        return {k: p.get(k) for k in ('id', 'name', 'slot', 'team', 'eligible', 'injury', 'status', 'projection')}
    roster = [small(p) for p in radar.get('roster_review', [])]
    pool = sorted(radar.get('available', []), key=lambda p: -(p.get('projection') or 0))[:100]
    written = size = 0
    with store.db:
        for tip in due:
            payload = {'date': radar['date'], 'tip': tip.isoformat(), 'observed_at': now.isoformat(),
                       'roster_as_of': radar.get('as_of'), 'roster': roster, 'pool': [small(p) for p in pool],
                       'games': games,
                       'slot_counts': (radar.get('league_settings') or {}).get('rosterSettings', {}).get('lineupSlotCounts')}
            raw = json.dumps(payload, separators=(',', ':'))
            n = store.db.execute('INSERT OR IGNORE INTO lost_start_pretip VALUES(?,?,?,?)',
                                 (aid, season, tip.isoformat(), raw)).rowcount
            written += n
            size += n * len(raw.encode())
    return {'captured': written, 'payload_bytes': size}
