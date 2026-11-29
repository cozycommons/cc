"""Owner-only, read-only autopilot review for /api/autopilot (autopilot-review-v1).

Readiness, the run log, the hold bar, fa-bias-v1 as each morning run would have
known it, add-path-v1's matchup gain over time and a hindsight score of every
journaled step. It reads SQLite only: no ESPN reads, model calls or writes.

Editing it does not change autopilot.code_fingerprint() (readiness-v2 hashes only
autopilot_live.py and espn/roster_swap.py), so it never resets the readiness
shadow-run count. It never imports espn.roster_swap.
"""
import json
from datetime import datetime, time, timedelta, timezone

from . import autopilot
from .breakouts import ET, actual_points

VERSION = 'autopilot-review-v1'
HISTORY_DAYS = 14
MORNING = time(7, 40)  # The first scheduled autopilot slot, Pacific.
_BIAS = {}  # Keyed on cutoff, scoring and the stored rows' version, so late writes recompute.


def _stamp(value):
    return datetime.fromisoformat(value.replace('Z', '+00:00'))


def _scoring(db, account_id, season):
    row = db.execute('SELECT payload FROM breakout_forecasts WHERE account_id=? AND season=? '
                     'ORDER BY tipoff DESC LIMIT 1', (account_id, season)).fetchone()
    return json.loads(row[0]).get('scoring') if row else None


def _tables(db):
    return {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def runs(entries, code, now):
    """Journaled runs in the history window, newest last, with the guard that stopped each."""
    start = now - timedelta(days=HISTORY_DAYS)
    rows = []
    for r in entries:
        if _stamp(r['recorded_at']) < start:
            continue
        failed = next((g for g in r.get('guards') or [] if not g['ok'] and g.get('blocks', True)), None)
        step = r.get('step')
        rows.append({'recorded_at': r['recorded_at'], 'date': autopilot.pacific_date(r['recorded_at']),
                     'matchup': r.get('matchup'), 'mode': r.get('mode'), 'status': r.get('status'), 'reason': r.get('reason'),
                     'blocked_by': failed and {'name': failed['name'], 'detail': failed['detail']},
                     'current_code': r.get('code') == code, 'plan_gain': (r.get('plan') or {}).get('gain'),
                     'fa_bias': {k: (r.get('fa_bias') or {}).get(k) for k in ('status', 'estimate', 'n', 'dates')},
                     'step': step and {'add': step['add'], 'drop': step['drop'],
                                       'effective_date': step['effective_date']},
                     'gain': r.get('gain')})
    return rows


def hold_bar(latest):
    """Roster values against the bar, plus the bar the latest fa-bias-v1 estimate would set.

    The what-if is approximate: it lowers each replacement value by estimate x shrink x
    ACTIVE play rate, the order hold-list-v1 applies the correction in, and keeps margin.
    """
    if not latest:
        return None
    bias = latest.get('fa_bias') or {}
    estimate = bias.get('estimate')
    what_if = None
    if bias.get('status') != 'ok' and type(estimate) in (int, float) and estimate > 0:
        cut = estimate * latest['shrink'] * latest['active_play']
        level = sum(max(0.0, p['value'] - cut) for p in latest['replacement']['players']) / latest['replacement']['count']
        what_if = {'estimate': estimate, 'bar': round(level * (1 + latest['margin']), 2),
                   'held': [p['id'] for p in latest['players'] if not p['hold']
                            and p['value'] is not None and p['value'] >= level * (1 + latest['margin'])]}
    return {'computed_at': latest['computed_at'], 'bar': latest['bar'], 'margin': latest['margin'],
            'bar_without_pundit': latest.get('bar_without_pundit'), 'replacement': latest['replacement'],
            'fa_bias': {k: bias.get(k) for k in ('status', 'bias', 'estimate', 'n', 'dates')}, 'what_if': what_if,
            'players': [{'id': p['id'], 'name': p['name'], 'injury': p.get('injury'), 'value': p['value'],
                         'basis': p.get('basis'), 'hold': p['hold'], 'pin': p.get('pin'), 'reason': p['reason'],
                         'pundit': bool(p.get('pundit')) and p['reason'].startswith('pundit')}
                        for p in sorted(latest['players'], key=lambda p: (p['value'] is None, -(p['value'] or 0)))]}


def bias_history(db, account_id, season, now, scoring):
    """fa-bias-v1 at each morning run's start (07:40 Pacific), then now."""
    first = db.execute('SELECT MIN(scoring_date) FROM free_agent_snapshots WHERE account_id=? AND season=?',
                       (account_id, season)).fetchone()[0]
    if not first or not scoring:
        return []
    day = max(datetime.fromisoformat(first).date() + timedelta(days=1),
              (now - timedelta(days=HISTORY_DAYS)).astimezone(autopilot.PT).date())
    cutoffs = []
    while (cut := datetime.combine(day, MORNING, autopilot.PT).astimezone(timezone.utc)) < now:
        cutoffs.append(cut)
        day += timedelta(days=1)
    version = tuple(db.execute(f'SELECT COUNT(*),MAX(rowid) FROM {table} WHERE account_id=? AND season=?',
                               (account_id, season)).fetchone() for table in ('breakout_games', 'free_agent_snapshots'))
    points = []
    for cut in cutoffs + [now]:
        key = (account_id, season, cut.isoformat(), json.dumps(scoring, sort_keys=True), version)
        result = _BIAS.get(key) or autopilot.fa_bias(db, account_id, season, cut, scoring)
        if cut < now:
            _BIAS[key] = result
        points.append({'as_of': cut.isoformat(), 'morning': cut < now,
                       **{k: result[k] for k in ('status', 'bias', 'estimate', 'n', 'dates')}})
    return points


def plans(db, account_id, season, now):
    """add-path-v1's saved shadow plans in the history window: expected gain and today's action."""
    start = (now - timedelta(days=HISTORY_DAYS)).isoformat()
    rows = []
    for captured, day, matchup, raw in db.execute(
            'SELECT captured_at,scoring_date,matchup_id,payload FROM add_path_plans '
            'WHERE account_id=? AND season=? AND captured_at>=? ORDER BY captured_at', (account_id, season, start)):
        p = json.loads(raw)
        rows.append({'captured_at': captured, 'scoring_date': day, 'matchup': matchup, 'status': p.get('status'),
                     'gain': (p.get('plan') or {}).get('gain'), 'action': (p.get('today_action') or {}).get('kind'),
                     'truncated': p.get('truncated'), 'through': p.get('matchup_through')})
    latest = json.loads(db.execute('SELECT payload FROM add_path_plans WHERE account_id=? AND season=? '
                                   'ORDER BY captured_at DESC LIMIT 1', (account_id, season)).fetchone()[0]) \
        if rows else None
    return rows, latest


def hindsight(db, account_id, season, decisions, through, scoring, now):
    """Each journaled step, scored after the fact: the add's and the drop's raw fantasy points
    in settled games from the effective date through that matchup's end. Raw points, not
    credited starts. A step is settled only after the matchup ends with a box line for every
    scheduled game of both players' teams; anything less stays unverified, never graded."""
    row = db.execute('SELECT payload FROM season_schedules WHERE season=?', (season,)).fetchone() \
        if 'season_schedules' in _tables(db) else None
    schedule = (json.loads(row[0]) or {}).get('days', {}) if row and row[0] else {}
    games = {}
    ids = {p['id'] for d in decisions for p in (d['step']['add'], d['step']['drop'])}
    for pid, raw in db.execute('SELECT player_id,payload FROM breakout_games WHERE account_id=? AND season=?',
                               (account_id, season)):
        if pid in ids:
            game = json.loads(raw)
            if _stamp(game['observed_at']) <= now:
                games.setdefault(pid, []).append(game)
    seen, rows = set(), []
    for d in decisions:
        step, end = d['step'], through.get(d['matchup'])
        key = (step['add']['id'], step['drop']['id'], step['effective_date'])
        if key in seen or not end or not scoring:
            continue
        seen.add(key)

        def total(player):
            day = lambda g: _stamp(g['tipoff']).astimezone(ET).date().isoformat()
            played = [g for g in games.get(player['id'], []) if step['effective_date'] <= day(g) <= end]
            values = [actual_points(g, scoring) for g in played]
            scheduled = {d for d, teams in schedule.items()
                         if step['effective_date'] <= d <= end and player.get('team') in teams}
            points = round(sum(values), 1) if played and None not in values else None
            full = points is not None and player.get('team') is not None and scheduled <= {day(g) for g in played}
            return points, len(played), full

        (add, add_games, add_full), (drop, drop_games, drop_full) = total(step['add']), total(step['drop'])
        settled = now.astimezone(ET).date().isoformat() > end and add_full and drop_full
        rows.append({'recorded_at': d['recorded_at'], 'status': d['status'], 'blocked_by': d['blocked_by'],
                     'add': step['add'], 'drop': step['drop'], 'effective_date': step['effective_date'],
                     'through': end, 'settled': settled, 'complete': add_full and drop_full, 'expected': (d.get('gain') or {}).get('step'),
                     'add_points': add, 'add_games': add_games, 'drop_points': drop, 'drop_games': drop_games,
                     'delta': round(add - drop, 1) if None not in (add, drop) else None})
    return rows


def report(store, *, now=None):
    now = now or datetime.now(timezone.utc)
    base = autopilot.report(store, now=now)
    result = {'version': VERSION, 'as_of': now.isoformat(), 'owner_only': True, 'read_only': True,
              'mode': base['mode'], 'killed': base['killed'], 'halt': base['halt'], 'thresholds': base['thresholds'],
              'readiness': autopilot.readiness(store, now), 'runs': [], 'hold_bar': None, 'fa_bias': [],
              'plans': [], 'budget': None, 'lock': None, 'curve': [], 'hindsight': []}
    db = store.db
    accounts = db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1:
        return result
    account_id, season = accounts[0]
    tables = _tables(db)
    journal = autopilot.entries(store, account_id, ('run',))
    result['runs'] = runs(journal, autopilot.code_fingerprint()['sha256'], now)
    result['hold_bar'] = hold_bar(autopilot.latest_hold_list(store, account_id))
    scoring = _scoring(db, account_id, season) if 'breakout_forecasts' in tables else None
    if {'free_agent_snapshots', 'breakout_games'} <= tables:
        result['fa_bias'] = bias_history(db, account_id, season, now, scoring)
    if 'add_path_plans' in tables:
        result['plans'], latest = plans(db, account_id, season, now)
        if latest:
            result.update(budget=latest.get('budget'), lock=latest.get('lock'), curve=latest.get('curve') or [])
    through = {p['matchup']: p['through'] for p in result['plans'] if p['through']}
    decisions = [r for r in result['runs'] if r['step']]
    if decisions and 'breakout_games' in tables:
        result['hindsight'] = hindsight(db, account_id, season, decisions, through, scoring, now)
    return result
