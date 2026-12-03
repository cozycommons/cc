"""Private matchup streaming overlay from saved evidence; no collection or decisions."""
import json
import logging
import sqlite3
from datetime import date, datetime, timedelta
from statistics import NormalDist, mean
from zoneinfo import ZoneInfo

from . import lineup_history
from .forecast_model import availability
from espn.lineup import _match_scheduled, _starting_instances

PT = ZoneInfo('America/Los_Angeles')
ADDS = {'ADD', 'WAIVER ADD'}
MOVES = ADDS | {'DROP', 'TRADE'}
WINDOW = 28
BASIS = ('Trailing 28 days; completed-matchup adds minus adds already used, capped by remaining budget. Net gains replay frozen legal lineups until next roster move or matchup end, clipped to remaining unlocked dates. Missing manager gains remain unknown. Our matching current plan replaces our historical allowance when available.')
CAVEAT = ('Unproven estimate. Future adds and pool availability are conditional. Streaming gains shift existing matchup trials; their additional uncertainty and long-term drop costs are unpriced.')


def utc(value):
    return datetime.fromisoformat(value.replace('Z', '+00:00'))


def local_day(milliseconds):
    return datetime.fromtimestamp(milliseconds / 1000, PT).date().isoformat()


def selected(roster, teams, slots, day, as_of):
    candidates = []
    for p in roster:
        if p.get('slot') == 13 or p.get('pro_team', p.get('team')) not in teams:
            continue
        projection = p.get('prior', p.get('projection'))
        if projection is None:
            return None
        chance = availability(p.get('injury', 'UNKNOWN'), day, as_of)['p_play']
        if chance:
            candidates.append({'player_id': p['id'], 'eligible_slots': p['eligible'],
                               'value': max(0, projection) * chance})
    candidates.sort(key=lambda p: (-p['value'], p['player_id']))
    return set(_match_scheduled(candidates, slots))


def histories(db, aid, season, as_of):
    """Completed non-overlapping swap intervals, scored on frozen legal selections.

    The interval ends at the next roster transaction by that manager or matchup
    end. Changed starts need final boxes; common starts cancel. Missing evidence
    excludes a sample. These are replayed net gains, not observed causal effects.
    """
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if not {'season_replays', 'league_activity', 'breakout_games', 'breakout_forecasts'} <= tables:
        return [], [], [], []
    cutoff = as_of.timestamp() * 1000
    events = [json.loads(r[0]) for r in db.execute(
        'SELECT payload FROM league_activity WHERE account_id=? AND season=? AND occurred_at<=? ORDER BY occurred_at,event_id',
        (aid, season, cutoff))]
    captures = []
    for stamp, raw in db.execute('SELECT captured_at,payload FROM season_replays WHERE account_id=? AND season=? AND captured_at<=? ORDER BY captured_at',
                                (aid, season, as_of.isoformat())):
        row = json.loads(raw)
        if row.get('season_v2_inputs'):
            captures.append((utc(stamp), row))
    if not captures:
        return events, [], [], []
    calendar = captures[-1][1].get('calendar', [])
    scoring = None
    for raw, in db.execute('SELECT payload FROM breakout_forecasts WHERE account_id=? AND season=?', (aid, season)):
        row = json.loads(raw)
        if row.get('scoring') and utc(row['captured_at']) <= as_of:
            scoring = row['scoring']
            break
    boxes, tips, unknown = {}, {}, set()
    for pid, raw in db.execute('SELECT player_id,payload FROM breakout_games WHERE account_id=? AND season=?', (aid, season)):
        row = json.loads(raw)
        if not row.get('observed_at') or utc(row['observed_at']) > as_of or not row.get('tipoff'):
            continue
        tip = utc(row['tipoff'])
        day = tip.astimezone(PT).date().isoformat()
        tips[day] = min(tips.get(day, tip), tip)
        if row.get('dnp') is not True and not (scoring and all(str(st['stat_id']) in (row.get('stats') or {}) for st in scoring)):
            unknown.add((day, pid))
        if row.get('dnp') is True:
            boxes[day, pid] = 0.
        elif scoring and all(str(s['stat_id']) in (row.get('stats') or {}) for s in scoring):
            boxes[day, pid] = sum(row['stats'][str(s['stat_id'])] * s['points'] for s in scoring)
    samples, missing = [], []
    today = as_of.astimezone(PT).date().isoformat()

    def dates(at, end):
        day = at.date()
        while day.isoformat() <= end:
            d = day.isoformat()
            if not (d == at.date().isoformat() and (d not in tips or at >= tips[d])):
                yield d
            day += timedelta(days=1)

    def replay(event, at, tid, add, drop, end):
        """Changed legal starts on the last frozen capture before the swap; None when unscoreable."""
        prior = [(stamp, row) for stamp, row in captures if stamp.timestamp() * 1000 < event['date']]
        if not prior:
            return None
        stamp, frozen = prior[-1]
        if any(stamp.timestamp() * 1000 < e['date'] < event['date'] and
               any(a['team_id'] == tid and a['kind'] in MOVES for a in e['actions']) for e in events):
            return None
        inputs = frozen['season_v2_inputs']
        roster = next((r['players'] for r in inputs['rosters'] if r['id'] == tid), [])
        target = next((p for p in (inputs.get('pool') or {}).get('pool', []) if p['id'] == add['player_id']), None)
        schedule = (inputs.get('schedule') or {}).get('days', {})
        if not target or not any(p['id'] == drop['player_id'] for p in roster):
            return None
        after = [p for p in roster if p['id'] != drop['player_id']] + [{**target, 'slot': 12}]
        slots = _starting_instances({int(k): v for k, v in inputs['slot_counts'].items()})
        daily = []
        for d in dates(at, end):
            if d not in schedule:
                return None
            before_ids = selected(roster, schedule[d], slots, d, frozen['scoring_date'])
            after_ids = selected(after, schedule[d], slots, d, frozen['scoring_date'])
            if before_ids is None or after_ids is None or any((d, pid) not in boxes for pid in before_ids ^ after_ids):
                return None
            daily.append(sum(boxes[d, pid] for pid in after_ids - before_ids) - sum(boxes[d, pid] for pid in before_ids - after_ids))
        return daily

    lineups = lineup_history.load(db, aid, season)

    def player_day(pid, d):
        """The dropped player's game and points that day, wherever he was rostered."""
        for rows in lineups.get(d, {}).values():
            row = next((r for r in rows if r['id'] == pid), None)
            if row:
                return row
        known = (d, pid) in boxes
        return {'game': known, 'points': boxes.get((d, pid)) if known else 0.} if (d, pid) not in unknown else None

    def eligibility(pid):
        for d in sorted(lineups, reverse=True):
            for rows in lineups[d].values():
                row = next((r for r in rows if r['id'] == pid), None)
                if row:
                    return row['eligible']
        return None

    def actual(at, tid, add, drop, end):
        """Changed credited points on the lineups the manager actually set (lineup_history)."""
        eligible = eligibility(drop['player_id'])
        if eligible is None:
            return None
        daily = []
        for d in dates(at, end):
            rows, other = lineups.get(d, {}).get(tid), player_day(drop['player_id'], d)
            if rows is None or other is None:
                return None
            delta = lineup_history.credited_delta(rows, add['player_id'], {**other, 'eligible': eligible})
            if delta is None:
                return None
            daily.append(delta)
        return daily

    def simple(at, add, drop, end):
        """Added minus dropped box points; ignores lineup displacement, so it overstates gains.

        A player without a saved box that day is taken as having no game.
        """
        days = list(dates(at, end))
        if any((d, p['player_id']) in unknown for d in days for p in (add, drop)):
            return None
        return [boxes.get((d, add['player_id']), 0.) - boxes.get((d, drop['player_id']), 0.) for d in days]

    for event in events:
        added = [a for a in event['actions'] if a['kind'] in ADDS]
        for add in added:
            tid = add['team_id']
            drops = [a for a in event['actions'] if a['team_id'] == tid and a['kind'] == 'DROP']
            if len(drops) != 1 or sum(a['team_id'] == tid for a in added) != 1:
                continue
            at = datetime.fromtimestamp(event['date'] / 1000, PT)
            if (as_of - at).days > WINDOW:
                continue
            week = next((w for w in calendar if w['start'] <= local_day(event['date']) <= w['end']), None)
            if not week:
                missing.append(event['id']); continue
            subsequent = [e for e in events if e['date'] > event['date'] and any(a['team_id'] == tid and a['kind'] in MOVES for a in e['actions'])]
            end = week['end']
            if subsequent:
                end = min(end, (date.fromisoformat(local_day(subsequent[0]['date'])) - timedelta(days=1)).isoformat())
            if end >= today:
                continue  # An unfinished hold is censored, never a zero-gain stream.
            daily, basis = replay(event, at, tid, add, drops[0], end), 'replay'
            if daily is None and lineups:
                daily, basis = actual(at, tid, add, drops[0], end), 'actual'
            if daily is None and boxes:
                daily, basis = simple(at, add, drops[0], end), 'simple'
            if daily:
                samples.append({'team_id': tid, 'event_id': event['id'], 'at': event['date'], 'through': end,
                                'gain': sum(daily), 'daily_gains': daily, 'basis': basis})
            else:
                missing.append(event['id'])
    return events, calendar, samples, missing


def shifted(totals, margin_80, shift):
    """Win chance after shifting a normal fit to a saved 10th-90th percentile margin band."""
    spread = (margin_80[1]-margin_80[0]) / (2*1.2816)
    margin = totals[0]-totals[1]+shift
    if spread <= 0:
        return 100 if margin > 0 else 0 if margin < 0 else 50
    return round((1-NormalDist(margin, spread).cdf(0)) * 100)


def report(store, simulation, aid, season, *, radar=None):
    if not simulation.get('days') or simulation.get('version') != 'scenario-v2':
        return {'status': 'unavailable', 'reason': 'Current matchup capture unavailable.'}
    as_of = utc(simulation['captured_at'])
    events, calendar, samples, missing = histories(store.db, aid, season, as_of)
    today, end = simulation['date'], simulation['through']
    # Only complete matchups inside the trailing window, including zero-add weeks.
    first_event = min((local_day(e['date']) for e in events), default=today)
    weeks = [w for w in calendar if max(first_event, (date.fromisoformat(today)-timedelta(days=WINDOW)).isoformat()) <= w['start'] and w['end'] < today]
    pool = radar or {}
    evidence = store.db.execute('SELECT payload FROM free_agent_snapshots WHERE account_id=? AND season=? AND matchup_id=? AND captured_at<=? ORDER BY captured_at DESC LIMIT 1',
                                (aid, season, simulation['matchup_id'], simulation['captured_at'])).fetchone() if calendar else None
    counters = {t['id']: t for t in json.loads(evidence[0])['teams']} if evidence else {}
    remaining_dates = sum(d.get('state') != 'final' for d in simulation['days'])
    if (pool.get('roster_deadline') or {}).get('state') == 'locked':
        remaining_dates = max(0, remaining_dates - 1)
    start = simulation.get('matchup_start', today)

    def habits(tid):
        counts = [sum(a['kind'] in ADDS and a['team_id'] == tid for e in events if w['start'] <= local_day(e['date']) <= w['end'] for a in e['actions']) for w in weeks]
        mine = [s for s in samples if s['team_id'] == tid]
        replayed = [s for s in mine if s['basis'] in ('replay', 'actual')]
        own = replayed or mine
        gains = [sum(s['daily_gains'][:remaining_dates]) for s in own]
        counter = counters.get(tid, {})
        cap, used = counter.get('cap'), counter.get('used_matchup')
        observed_used = sum(a['kind'] in ADDS and a['team_id'] == tid for e in events
                            if start <= local_day(e['date']) <= today for a in e['actions'])
        if type(used) is int:
            used = max(used, observed_used)
        rate = mean(counts) if counts else None
        future = min(max(0., rate-used), max(0, cap-used)) if rate is not None and type(cap) is int and type(used) is int and remaining_dates else (0. if not remaining_dates else None)
        gain = mean(gains) if gains else None
        return {'team_id': tid, 'matchups': len(counts), 'adds_per_matchup': rate,
                     'gain_per_add': mean([s['gain'] for s in own]) if own else None,
                     'remaining_gain_per_add': gain, 'gain_samples': len(gains), 'own_gain_samples': len(own),
                     'gain_basis': ('replay' if all(s['basis'] == 'replay' for s in own) else 'lineups') if replayed else 'simple' if own else 'unknown',
                     'used': used, 'cap': cap, 'future_adds': future,
                     'points': round(future * gain, 2) if future is not None and gain is not None else 0. if future == 0 else None,
                     'forecast_basis': 'trailing habits'}

    rows = [habits(tid) for tid in simulation['team_ids']]
    plan = pool.get('add_plan', {})
    candidate = plan.get('plan') or {}
    baseline = (plan.get('baseline') or {}).get('days', [])
    # Days before the first step carry no plan move, so only the days the plan changes must match; a
    # hold plan (no steps) changes none, so it is our basis at gain 0 rather than trailing habits.
    # Today's matchup v2 keeps ESPN's actual starters while the planner's baseline optimizes them.
    steps = candidate.get('steps', [])
    first_step = min((s['effective_date'] for s in steps if s.get('effective_date')), default='') if steps else '9999-12-31'
    same_baseline = len(baseline) == len(simulation['days']) and all(
        b['date'] == d['date'] and (b['date'] < first_step or set(b['starters']) == {p['id'] for p in d['players'][0]}
        and abs(b['points'] - d['expected'][0]) < .1) for b, d in zip(baseline, simulation['days']))
    plan_gain = candidate.get('gain') if (same_baseline and pool.get('date') == today
                and pool.get('fresh_until') and utc(pool['fresh_until']) >= as_of
                and not pool.get('error')
                and plan.get('matchup_through') == end and not plan.get('blocked_reason')
                and len(candidate.get('steps', [])) <= max(0, (rows[0]['cap'] or 0)-(rows[0]['used'] or 0))
                and remaining_dates) else None
    if plan_gain is not None:
        rows[0].update(points=plan_gain, forecast_basis='current plan',
                       planned_adds=len(candidate.get('steps', [])))
    known = all(r['points'] is not None for r in rows)
    last = simulation['days'][-1]
    totals = [last['ours'], last['theirs']]
    adjusted = [round(total+r['points']) for total, r in zip(totals, rows)] if known else None
    chance = None
    if known:
        from .simulation import _trial_totals
        _, margins = _trial_totals(simulation['days'], simulation['scores'], trials=5000,
                                  cv=simulation.get('cv', .5), bias=simulation.get('bias', .1), seed=simulation.get('seed', 71))
        shift = rows[0]['points'] - rows[1]['points']
        chance = round(sum(m+shift > 0 for m in margins)/len(margins)*100)
    league = {}
    for entry in simulation.get('league', []):
        model = entry.get('v2') or {}
        if entry.get('ours') or entry.get('error') or not model.get('projected_totals') or not model.get('margin_80'):
            continue
        pair = [habits(entry['home']['id']), habits(entry['away']['id'])]
        ok = all(r['points'] is not None for r in pair)
        base = model['projected_totals']
        league[f"{entry['home']['id']}-{entry['away']['id']}"] = {
            'version': 'streaming-v1', 'perspective': 'league', 'status': 'estimate' if ok else 'unavailable', 'as_of': simulation['captured_at'],
            'teams': pair, 'roster_totals': base, 'missing_gain_intervals': len(missing),
            'projected_totals': [round(t+r['points']) for t, r in zip(base, pair)] if ok else None,
            'chance': shifted(base, model['margin_80'], pair[0]['points']-pair[1]['points']) if ok else None,
            'basis': BASIS, 'caveat': CAVEAT + ' Other pairings shift a normal fit to the saved 80% margin band, not the trials.'}
    return {'version': 'streaming-v1', 'perspective': 'ours', 'status': 'estimate' if known else 'unavailable', 'as_of': simulation['captured_at'],
            'teams': rows, 'projected_totals': adjusted, 'chance': chance, 'roster_totals': totals,
            'missing_gain_intervals': len(missing), 'our_plan_gain': plan_gain, 'league': league,
            'basis': BASIS, 'caveat': CAVEAT}


def attach(store, simulation, aid, season):
    """An optional display forecast cannot take down the baseline API."""
    from . import radar
    try:
        return report(store, simulation, aid, season, radar=radar.report(store))
    except (KeyError, TypeError, ValueError, sqlite3.Error) as error:
        logging.getLogger(__name__).warning('Streaming forecast unavailable: %s', type(error).__name__)
        return {'status': 'unavailable', 'reason': 'Saved streaming evidence incomplete.'}
