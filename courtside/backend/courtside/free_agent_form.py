"""form-v1: free agents valued at recent settled form, a shadow beside the ESPN projection.

The live projection is ESPN's season projection (`forecast_model.SOURCE`), which ESPN rarely
moves, and a free agent without one never reaches the pickup planner (`market.eligible_add`
needs a projection). form-v1 is per-game fantasy points from settled box scores already in
`breakout_games`, in league scoring: no ESPN reads, no model calls.

The pass reruns schedule-swap-v2 (`pickup_assessment`, the planner behind Moves' This matchup
rows) on radar's saved snapshot. Only flagged free agents change: no projection, or form at
least GAP above it, take form as their projection. Every other player keeps his projection, so
a form row differs from a planner row only in that one value and ranks by the same key.

Reaches: Moves' This matchup rows, display only, labeled form-v1, unproven. Does not reach:
matchup v2, season v1/v2.1, the lineup job, add-path-v1, autopilot (which never imports this
module), trade odds, the player-sheet verdict or publish. `value()` is the seam for the
backtest against the ESPN projection on saved pregame forecasts.
"""
import json
import math
from datetime import date, datetime, timedelta, timezone

from espn.lineup import lineup_slot_counts
from .market import evaluate
from .pickup_assessment import assess_pickups, rank_key

VERSION = 'form-v1'
GAMES = 5         # Last played games behind the form value.
DAYS = 15         # Calendar window shown beside it; a player with no game inside it has no form.
MIN_GAMES = 3     # Fewer played games in the last five is no form.
GAP = 5.0         # FPTS per game above the ESPN projection that flags a free agent.
FORM_ROWS = 5     # Form rows that join Moves beside the planner's five: one per flagged free agent.
BASIS = (f'form-v1, unproven: per-game FPTS over the last {GAMES} played games from settled box scores '
         f'(at least {MIN_GAMES}, one inside {DAYS} days; the {DAYS}-day mean is context). Free agents with no ESPN '
         f'projection, or form {GAP:g}+ above it, are rerun through schedule-swap-v2 on form; '
         'everyone else keeps the ESPN projection. Not validated; no win assessment; no decision reads it.')


def _stamp(value):
    return datetime.fromisoformat(str(value).replace('Z', '+00:00'))


def scoring(db, account_id, season):
    """League scoring items as breakouts saved them; None before the first breakout capture."""
    row = db.execute('SELECT payload FROM breakout_forecasts WHERE account_id=? AND season=? '
                     'ORDER BY tipoff DESC LIMIT 1', (account_id, season)).fetchone()
    return (json.loads(row[0]).get('scoring') or None) if row else None


def points(stats, items):
    stats = {int(k): v for k, v in (stats or {}).items()}
    if not items or any(not isinstance(stats.get(i['stat_id']), (int, float)) for i in items):
        return None
    return sum(stats[i['stat_id']]*i['points'] for i in items)


def games(db, account_id, season, now):
    """Each player's settled, observed, played games before now: (tipoff, fpts), oldest first."""
    tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    items = scoring(db, account_id, season) if {'breakout_games', 'breakout_forecasts'} <= tables else None
    if not items:
        return {}
    cut, found = now.isoformat(), {}
    for pid, raw in db.execute('SELECT player_id,payload FROM breakout_games WHERE account_id=? AND season=?',
                               (account_id, season)):
        game = json.loads(raw)
        if game.get('dnp') or not game.get('tipoff') or _stamp(game['tipoff']) >= now or game.get('observed_at', '') > cut:
            continue
        fpts = points(game.get('stats'), items)
        if fpts is not None:
            found.setdefault(pid, []).append((_stamp(game['tipoff']), fpts))
    return {pid: sorted(rows) for pid, rows in found.items()}


def value(played, now):
    """form-v1 for one player's played games: both windows and the value, or None without form."""
    last = played[-GAMES:]
    window = [f for tip, f in played if tip >= now - timedelta(days=DAYS)]
    mean = lambda xs: round(sum(xs)/len(xs), 2) if xs else None
    last5, days15 = mean([f for _, f in last]), mean(window)
    return {'last5': last5, 'last5_games': len(last), 'days15': days15, 'days15_games': len(window),
            'value': last5 if len(last) >= MIN_GAMES and window else None}


def flagged(card, form):
    """A free agent the form pass revalues: form exists and ESPN has no projection or sits GAP below it."""
    if not form or form['value'] is None or card.get('status') != 'FREEAGENT':
        return False
    projection = card.get('projection')
    return projection is None or form['value'] - projection >= GAP


def slates(saved, days):
    """Radar's seven-day slates rebuilt from its saved lock and the cached season schedule, or None.

    Only what the planner reads: which teams play each day, and whether today's games are past the
    lock. Every game today starts at the saved first tip; later days start after any capture time.
    The pass checks the rebuilt baseline against radar's own before it trusts these.
    """
    lock = saved.get('roster_deadline') or {}
    try:
        first, as_of = date.fromisoformat(saved['date']), _stamp(saved['as_of'])
    except (KeyError, TypeError, ValueError):
        return None
    result = []
    for i in range(7):
        day = (first + timedelta(days=i)).isoformat()
        if day not in days:
            return None
        if i == 0 and days[day]:
            if lock.get('date') != day or not lock.get('deadline'):
                return None
            start, state = lock['deadline'], 'pre' if as_of < _stamp(lock['deadline']) else 'in'
        else:
            start, state = f'{day}T23:00:00+00:00', 'pre'
        result.append({'date': day, 'games': {team: {'start': start, 'state': state} for team in days[day]}})
    return result


def run(saved, days, forms):
    """The form pass: schedule-swap-v2 on radar's snapshot with flagged free agents on form."""
    result = {'version': VERSION, 'basis': BASIS, 'as_of': saved.get('as_of'), 'rows': [], 'flagged': [],
              'blocked_reason': None}

    def blocked(reason):
        return {**result, 'blocked_reason': reason}

    planner, market = saved.get('pickup_assessment') or {}, saved.get('market') or {}
    if saved.get('format') != 'points':
        return blocked('Points leagues only.')
    if planner.get('status') != 'shadow' or not planner.get('matchup_through'):
        return blocked('Pickup planner not captured.')
    rebuilt = slates(saved, days)
    if rebuilt is None:
        return blocked('Schedule for the next seven days not cached.')
    roster, now, shrink = saved.get('roster_review') or [], _stamp(saved['as_of']), market.get('shrink')
    if not isinstance(shrink, (int, float)) or not math.isfinite(shrink):
        return blocked('Shrink not captured.')
    payload = {'settings': {'rosterSettings': (saved.get('league_settings') or {}).get('rosterSettings') or {},
                            'scoringSettings': {'scoringType': 'POINTS'}}}
    baseline = evaluate(roster, rebuilt, lineup_slot_counts(payload), now, shrink=shrink)
    if abs(baseline['points'] - ((market.get('baseline') or {}).get('points') or math.nan)) > .01:
        # Same roster, same capture time: a different baseline means the rebuilt schedule is wrong.
        return blocked('Rebuilt schedule does not match the capture.')
    pool = [dict(p, projection=forms[p['id']]['value'], form_basis=True) if flagged(p, forms.get(p['id'])) else p
            for p in saved.get('available') or []]
    result['flagged'] = [p['id'] for p in pool if p.get('form_basis')]
    if not result['flagged']:
        return result
    legacy = {'baseline': baseline, 'missing_projections': market.get('missing_projections') or [],
              'blocked_reason': market.get('blocked_reason')}

    def assess(available):
        return assess_pickups(roster, available, rebuilt, payload, now, saved.get('rules') or {},
                              planner['matchup_through'], legacy, shrink=shrink)

    passed = assess(pool)
    if passed.get('blocked_reason'):
        return blocked(passed['blocked_reason'])
    # Each flagged free agent's best row: from the full pass when one of its rows adds him, else
    # from a pass over him alone (one-for-one only), since the planner keeps its top eight adds.
    best = {}
    for pid, card in ((p['id'], p) for p in pool if p.get('form_basis')):
        found = [c for c in passed['candidates'] if pid in {a['id'] for a in c['adds']}] or assess([card])['candidates']
        found = [c for c in found if c['matchup_gain'] > 0 or c['after_matchup_gain'] > 0]
        if found:
            row = found[0]
            best[(tuple(sorted(a['id'] for a in row['adds'])), tuple(sorted(d['id'] for d in row['drops'])))] = row
    rows = sorted(best.values(), key=lambda c: rank_key(c, passed['ranking'] == 'this_matchup_first'))[:FORM_ROWS]
    for row in rows:
        row.pop('depth', None)
        row['assessment'] = {'blocked_reason': 'form-v1 rows get no win assessment'}
    result.update(rows=rows, ranking=passed['ranking'])
    return result


def report(store, saved, now=None):
    """Form for every rostered and available player in radar's snapshot, and the form pass."""
    accounts = store.db.execute('SELECT id,season FROM accounts').fetchall()
    if len(accounts) != 1 or not saved.get('as_of'):
        return {'version': VERSION, 'basis': BASIS, 'players': {}, 'rows': [], 'blocked_reason': 'Radar not captured.'}
    from .analytics_context import cached_schedule
    account_id, season = accounts[0]
    as_of = _stamp(saved['as_of']) if now is None else now
    played = games(store.db, account_id, season, as_of)
    cards = [*(saved.get('roster_review') or []), *(saved.get('available') or [])]
    forms = {p['id']: value(played.get(p['id'], []), as_of) for p in cards}
    players = {str(p['id']): {**forms[p['id']], 'projection': p.get('projection'), 'flagged': flagged(p, forms[p['id']]),
                              'games_left': ((p.get('schedule_context') or {}).get('matchup_remaining') or {}).get('games')}
               for p in cards}
    passed = run(saved, cached_schedule(store, season).get('days') or {}, forms)
    return {**passed, 'players': players, 'read_only': True}
