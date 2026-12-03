"""Private retrospective operations metric. No decision path reads this ledger.

Final lineups are authoritative. Saved final matchup boxes fill the collection lag.
Missing eligibility, slots or boxes remain unknown; zero is never imputed for them.
"""
import json
from collections import defaultdict
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

from espn.lineup import STARTING_SLOT_IDS, plan_lineup
from . import lineup_history

PT = ZoneInfo('America/Los_Angeles')


def stamp(value):
    return datetime.fromisoformat(value.replace('Z', '+00:00')) if value else None


def losses(rows, counts, day):
    """Match into unused starts, retaining every actual credited starter.

    Credited starters sort first, allowing positional shuffles without displacing them.
    Synthetic pro-team ids distinguish players with/without a game. Actual points
    order competing bench players retrospectively; this is an opportunity ceiling,
    not a claim the lineup job could have predicted their scores.
    """
    entries, playing, fixed = [], set(), set()
    for row in rows:
        pid = row['id']
        if row.get('game') and not row.get('out'):
            playing.add(pid)
        if row['slot'] in STARTING_SLOT_IDS and row.get('game') and not row.get('out'):
            fixed.add(pid)
        entries.append({'playerId': pid, 'lineupSlotId': row['slot'], 'playerPoolEntry': {'player': {
            'id': pid, 'fullName': row.get('name', str(pid)), 'proTeamId': pid,
            'eligibleSlots': row.get('eligible', []), 'injuryStatus': 'OUT' if row.get('out') else 'ACTIVE',
            'stats': [{'statSourceId': 1, 'statSplitTypeId': 5, 'scoringPeriodId': 1,
                       'appliedTotal': 1e9 if pid in fixed else row.get('points') or 0}]}}})
    plan = plan_lineup({'roster': {'entries': entries}},
                       {'settings': {'rosterSettings': {'lineupSlotCounts': counts}}}, 1, playing,
                       scoring_date=datetime.fromisoformat(day).date())
    targets = {p['player_id']: p['to_slot'] for p in plan['players']}
    return [{**r, 'to_slot': targets[r['id']]} for r in rows
            if r['slot'] in (12, 13) and targets[r['id']] in STARTING_SLOT_IDS
            and r.get('game') and not r.get('out') and r.get('points') is not None and r['points'] > 0]


def report(db, *, now=None):
    now = now or datetime.now(timezone.utc)
    accounts = db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1:
        return {'version': 'lost-starts-v2', 'days': [], 'error': 'Requires exactly one account'}
    aid, season = accounts[0]
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    prefs = {k: json.loads(v) for k, v in db.execute('SELECT key,payload FROM preferences')}
    radar = prefs.get(f'radar:{aid}:{season}', {})
    sim = prefs.get(f'simulation:{aid}', {})
    metadata = {p['id']: p for p in radar.get('roster_review', [])}
    counts = ((radar.get('league_settings') or {}).get('rosterSettings') or {}).get('lineupSlotCounts', {})
    team = radar.get('our_team')
    runs = [json.loads(r[0]) for r in db.execute('SELECT payload FROM runs WHERE account_id=? ORDER BY seq', (aid,))]
    runs = [r for r in runs if r.get('season', season) == season]
    days = {}
    for day, teams in lineup_history.load(db, aid, season).items():
        if day >= now.astimezone(PT).date().isoformat():
            continue
        rows = teams.get(team)
        if rows is not None:
            days[day] = {'rows': rows, 'source': 'lineup_days'}
    # The current matchup export saves final boxes, including benched players,
    # before the daily historical collector settles the next afternoon.
    for perf in sim.get('performance', []):
        if perf.get('state') != 'final' or perf['date'] in days:
            continue
        day = perf['date']
        actual = (perf.get('players') or [[]])[0]
        left = ((perf.get('lineup') or [{}])[0]).get('left_out', [])
        day_runs = [r for r in runs if (r.get('date') or ((r.get('plan') or {}).get('requested') or {}).get('date')) == day]
        last = next((r for r in reversed(day_runs) if r.get('plan')), {})
        roster = (last.get('plan') or {}).get('players', [])
        boxes = {p['id']: p for p in actual + left}
        rows = []
        for p in roster:
            b = boxes.get(p['player_id'], {})
            rows.append({'id': p['player_id'], 'slot': b.get('slot', p['from_slot']),
                         'game': p['has_game'], 'out': p['out'], 'points': b.get('actual'),
                         'name': p['name'], 'eligible': metadata.get(p['player_id'], {}).get('eligible', []),
                         'tip': (b.get('game') or {}).get('start')})
        if rows:
            days[day] = {'rows': rows, 'source': 'final_matchup_boxes'}
    # Saved box lines supply tips for attribution, with the fantasy day in Pacific.
    from . import minutes_trend
    boxes = minutes_trend.box_lines(db, aid, season)
    tips = {(pid, g['tip'].astimezone(PT).date().isoformat()): g['tip'].isoformat()
            for pid, games in boxes.items() for g in games}
    journal = [json.loads(r[0]) for r in db.execute(
        "SELECT payload FROM autopilot_journal WHERE account_id=? AND kind='run' ORDER BY seq", (aid,))] if 'autopilot_journal' in tables else []
    from . import lost_start_empty
    empty_context = lost_start_empty.inputs(db, aid, season)
    output, totals = [], defaultdict(lambda: {'starts': 0, 'points': 0.0})
    for day, data in sorted(days.items()):
        day_runs = [r for r in runs if (r.get('date') or ((r.get('plan') or {}).get('requested') or {}).get('date')) == day]
        day_counts = next(((r['plan'].get('slot_counts')) for r in reversed(day_runs) if r.get('plan')), None) or counts
        rows = [{**r, 'name': r.get('name') or metadata.get(r['id'], {}).get('name', str(r['id'])),
                 'tip': r.get('tip') or tips.get((r['id'], day))} for r in data['rows']]
        # Historical lineup_days omits injury status. Reuse that day's saved
        # lineup observations, never today's injury status on an older roster.
        for row in rows:
            tip = stamp(row.get('tip'))
            observed = [p for run in day_runs
                        if not tip or (stamp(run.get('created_at')) and stamp(run['created_at']) < tip)
                        for p in (run.get('plan') or {}).get('players', []) if p['player_id'] == row['id']]
            if observed and 'out' not in row:
                row['out'] = bool(observed[-1]['out']) and not row.get('points')
        for row in rows:
            observations = [p for p in empty_context[-1] if p['date'] == day
                            and (not row.get('tip') or stamp(p['tip']) == stamp(row['tip']))]
            if observations:
                p = next((p for p in observations[-1]['roster'] if p['id'] == row['id']), None)
                last_observation = max((stamp(r['created_at']) for r in day_runs
                                        if r.get('created_at') and any(q['player_id'] == row['id']
                                        for q in (r.get('plan') or {}).get('players', []))
                                        and (not row.get('tip') or stamp(r['created_at']) < stamp(row['tip']))), default=None)
                if p and (last_observation is None or (stamp(observations[-1].get('roster_as_of')) and stamp(observations[-1]['roster_as_of']) >= last_observation)):
                    row['pretip_observation'] = {k: observations[-1][k] for k in ('tip', 'observed_at', 'roster_as_of')}
                    row.update(slot=p['slot'], out=p['injury'] == 'OUT', eligible=p['eligible'])
        empty = lost_start_empty.price(day, rows, day_counts, team, empty_context)
        found = losses(rows, day_counts, day) if day_counts else []
        for loss in found:
            tip = stamp(loss.get('tip'))
            candidates = [r for r in day_runs if r.get('mode') != 'dry_run' and tip
                          and stamp(r.get('created_at')) and stamp(r['created_at']) < tip]
            last = max(candidates, key=lambda r: stamp(r['created_at']), default={})
            loss['cause'] = last.get('auto_decision') or last.get('status') or ('missing_run' if tip else 'unknown_tip')
            loss['last_job'] = {'name': 'lineup', 'at': last.get('created_at'), 'id': last.get('id')}
            prior_auto = [r for r in journal if tip and stamp(r.get('finished_at'))
                          and stamp(r['finished_at']) < tip
                          and stamp(r['finished_at']).astimezone(PT).date().isoformat() == day]
            auto = max(prior_auto, key=lambda r: stamp(r['finished_at']), default={})
            if auto and (not last or stamp(auto['finished_at']) > stamp(last['created_at'])):
                loss['cause'] = auto['status']
                loss['last_job'] = {'name': 'autopilot', 'at': auto['finished_at'], 'id': auto.get('run_id'),
                                    'refusal': auto.get('refusal')}
            totals[loss['cause']]['starts'] += 1
            totals[loss['cause']]['points'] += loss['points']
        estimates = {}
        roster_ids = {r['id'] for r in rows}
        # Only a saved, concrete IR-add path proves a candidate was then in the pool.
        # Later guards can still refuse it: this remains an estimate, never transaction authority.
        for run in journal:
            at = stamp(run.get('started_at'))
            if not at or at.astimezone(PT).date().isoformat() != day:
                continue
            for step in (run.get('plan') or {}).get('steps', []):
                add = step.get('add') or {}
                if step.get('kind') != 'ir_add' or step.get('effective_date') != day or add.get('id') in roster_ids:
                    continue
                games = [g for g in boxes.get(add.get('id'), [])
                         if g['tip'].astimezone(PT).date().isoformat() == day and g['tip'] > at]
                if not games:
                    continue
                game = games[0]
                out_id = (step.get('ir') or {}).get('id')
                if not any(r['id'] == out_id and r.get('out') for r in rows):
                    continue
                trial = [{**r, 'slot': 13} if r['id'] == out_id else r for r in rows] + [{'id': add['id'], 'name': add.get('name'), 'slot': 12,
                                 'eligible': add.get('eligible', []), 'game': True, 'points': 1}]
                if not any(p['id'] == add['id'] for p in losses(trial, day_counts, day)):
                    continue
                estimates[add['id']] = {'id': add['id'], 'name': add.get('name'), 'estimate': True,
                                        'tip': game['tip'].isoformat(), 'cause': run.get('status'),
                                        'refusal': run.get('refusal'),
                                        'last_job': 'autopilot', 'at': run.get('started_at'),
                                        'basis': 'Saved IR-add path; execution guards not reconstructed'}
                # One IR opening is one estimated start, even if several saved
                # runs proposed different candidates for it.
                estimates = {add['id']: estimates[add['id']]}
        output.append({'date': day, 'source': data['source'], 'losses': found,
                       'points': sum(p['points'] for p in found), 'empty': empty,
                       'unknown_points': sum(r.get('game') and r.get('points') is None for r in rows),
                       'free_move_estimates': list(estimates.values()), 'free_move_coverage': 'Legacy saved IR-add paths only; use empty.fills and totals for v2 pool estimates'})
    if 'lost_start_days_v2' in tables:
        saved = {d: json.loads(raw) for d, raw in db.execute(
            'SELECT day,payload FROM lost_start_days_v2 WHERE season=?', (season,))}
        merged = {d['date']: d for d in output}
        merged.update(saved)
        output = [merged[d] for d in sorted(merged)]
        totals.clear()
        for day_row in output:
            for loss in day_row['losses']:
                totals[loss['cause']]['starts'] += 1
                totals[loss['cause']]['points'] += loss['points']
    return {'version': 'lost-starts-v2', 'season': season, 'free_move_estimated_starts': sum(len(d['free_move_estimates']) for d in output), 'days': output, 'by_cause': dict(totals), 'totals': lost_start_empty.summarize(output),
            'points': sum(d['points'] for d in output),
            'coverage': lost_start_empty.CAVEAT}


def freeze(store, *, now=None):
    result = report(store.db, now=now)
    store.db.executescript('''CREATE TABLE IF NOT EXISTS lost_start_days (
        season INTEGER, day TEXT, payload TEXT, PRIMARY KEY(season,day));
        CREATE TRIGGER IF NOT EXISTS lost_start_no_update BEFORE UPDATE ON lost_start_days
        BEGIN SELECT RAISE(ABORT,'append only'); END;
        CREATE TRIGGER IF NOT EXISTS lost_start_no_delete BEFORE DELETE ON lost_start_days
        BEGIN SELECT RAISE(ABORT,'append only'); END;''')
    store.db.executescript('''CREATE TABLE IF NOT EXISTS lost_start_days_v2 (
        season INTEGER, day TEXT, payload TEXT, PRIMARY KEY(season,day));
        CREATE TRIGGER IF NOT EXISTS lost_start_v2_no_update BEFORE UPDATE ON lost_start_days_v2
        BEGIN SELECT RAISE(ABORT,'append only'); END;
        CREATE TRIGGER IF NOT EXISTS lost_start_v2_no_delete BEFORE DELETE ON lost_start_days_v2
        BEGIN SELECT RAISE(ABORT,'append only'); END;''')
    with store.db:
        for day in result['days']:
            # Incomplete boxes can settle on the next wake; don't freeze unknowns forever.
            if not day['unknown_points']:
                store.db.execute('INSERT OR IGNORE INTO lost_start_days VALUES(?,?,?)',
                                 (result['season'], day['date'], json.dumps(day)))
                if not day['empty']['unknown_actual'] and not day['empty']['unknown_pricing']:
                    store.db.execute('INSERT OR IGNORE INTO lost_start_days_v2 VALUES(?,?,?)',
                                     (result['season'], day['date'], json.dumps(day)))
    return result


def frozen_day(db, day):
    """The nightly brief reads the immutable ledger, without requiring other app tables."""
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='lost_start_days'").fetchone():
        return None
    table = 'lost_start_days_v2' if db.execute("SELECT 1 FROM sqlite_master WHERE name='lost_start_days_v2'").fetchone() else 'lost_start_days'
    row = db.execute(f'SELECT payload FROM {table} WHERE day=? ORDER BY season DESC LIMIT 1', (day,)).fetchone()
    if row is None and table == 'lost_start_days_v2':
        row = db.execute('SELECT payload FROM lost_start_days WHERE day=? ORDER BY season DESC LIMIT 1', (day,)).fetchone()
    return json.loads(row[0]) if row else None


def missing_regressions(db, fixture_dir):
    """List frozen loss days without a committed reality replay (no simulation imports)."""
    from pathlib import Path
    covered = set()
    for path in Path(fixture_dir).glob('*.json'):
        fixture = json.loads(path.read_text())
        source = fixture.get('source') or {}
        if source.get('date'):
            covered.add(source['date'])
    names = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    days = set()
    for table in ('lost_start_days', 'lost_start_days_v2'):
        if table in names:
            for raw, in db.execute(f'SELECT payload FROM {table}'):
                row = json.loads(raw)
                if row.get('points', 0) > 0 or (row.get('empty') or {}).get('empty_starts', 0):
                    days.add(row['date'])
    return sorted(days-covered)
