"""fraud-watch-v1: flags fragile recent production for any player, free agent or rostered.

Each flag carries a machine-readable reason and the numbers behind it; flags combine into a
fragility score from 0 to 1. Inputs are local and token-free: settled box lines (breakout_games),
garbage-v1 per-game blowout minutes, the newest saved injury feed, judge-v1 temporary-absence
answers and minutes-trend's saved ESPN baselines. See docs/fraud-watch.md.

Display: the eye test (`/api/eye-test` → `fraud_watch`). Decision use is protection only: each
`run` appends the flagged players to `fraud_watch_runs`, and autopilot reads that table by SQL
(never this module) to block or discount free-agent adds. Nothing here authorizes a swap. Daily
freezes are scored prospectively: did the next games regress?
"""
import hashlib
import json
import math
import os
from datetime import date, datetime, timedelta, timezone

from nbastats import garbage
from . import judge, minutes_trend

VERSION = 'fraud-watch-v1'
SCORE_VERSION = 'fraud-score-v1'
TABLES = ('fraud_watch_runs', 'fraud_watch_freezes', 'fraud_watch_outcomes')
FLAGS = ('garbage_minutes', 'shooting_luck', 'low_minutes_high_rate', 'borrowed_role', 'tiny_sample')

RECENT_GAMES = 5    # Last played games behind every flag, as form-v1.
RECENT_DAYS = 15    # A player with no played game inside this window is not evaluated.
PRIOR_GAMES = 5     # Pseudo-games pulling a thin prior mean toward ESPN's season projection.
UPTICK = .20        # Recent FPTS at least 20% (and UPTICK_POINTS) above baseline is an uptick.
UPTICK_POINTS = 3.0
TINY_GAMES = 3      # An uptick resting on this many games or fewer is tiny_sample.
TINY_MIN_FPTS = 10.0  # Without any baseline, only a sample producing this much is worth flagging.

# garbage_minutes: blowout share of recent minutes, near-garbage minutes counted at half.
GARBAGE_SHARE = .10
GARBAGE_FULL = .30
# shooting_luck: recent true shooting or 3P% above the player's shrunk prior.
TS_PRIOR_ATTEMPTS = 100   # Pseudo-attempts at the league rate; a prior of 100 TSA is about half weight.
THREE_PRIOR_ATTEMPTS = 150
TS_SPREAD = .55           # Per-attempt standard deviation of true shooting (2s and 3s mixed).
TS_MIN_ATTEMPTS, THREE_MIN_ATTEMPTS = 20, 10
TS_GAP, THREE_GAP = .06, .08
LUCK_Z = 1.5
# low_minutes_high_rate: top-quartile FPTS per minute on low or unstable minutes.
RATE_QUANTILE = .75
RATE_MIN_GAMES, RATE_MIN_MINUTES = 5, 60
LOW_MINUTES, MINUTES_CV = 22.0, .35
# borrowed_role: recent minutes up while a regular teammate is out.
ROLE_GAIN = 4.0           # Recent minutes over the player's baseline minutes.
TEAMMATE_MINUTES = 15.0   # A teammate below this was not holding much role to borrow.

WEIGHTS_V1 = {'garbage_minutes': .45, 'shooting_luck': .45, 'low_minutes_high_rate': .35,
              'borrowed_role': .50, 'tiny_sample': .35}
# fraud-weights-v1.1 (owner, 2026-11-25: "yes, reweight fraud watch"): garbage_minutes stays a shown flag but
# carries no weight (rotation-signals flags test: -1.74 [-3.49, +1.23], no fade beyond form), and borrowed_role
# reads vacated-v1's daily freeze, which passed its MAE bar in both splits where this module's own pick failed
# Bassey (docs/fraud-watch.md#weights-v11). COURTSIDE_FRAUD_WEIGHTS=v1 restores v1 exactly.
WEIGHTS_V11 = {**WEIGHTS_V1, 'garbage_minutes': 0.0}
WEIGHTS_VERSIONS = {'v1': 'fraud-weights-v1', 'v1.1': 'fraud-weights-v1.1'}


def weights_mode():
    return 'v1' if os.environ.get('COURTSIDE_FRAUD_WEIGHTS', '').strip().lower() == 'v1' else 'v1.1'


def weights():
    return WEIGHTS_V1 if weights_mode() == 'v1' else WEIGHTS_V11


WEIGHTS = WEIGHTS_V1  # Back-compat name for v1's table; fragility() reads weights().

# Prospective scoring: the next played games after a daily freeze.
NEXT_GAMES = 3
SETTLE_DAYS = 10          # No played game in this many days voids the row.
FADE = .15                # Next mean at least 15% below the flagged window's mean is a fade.
GATE_ROWS, GATE_DAYS = 30, 5
HEARTBEAT = timedelta(hours=6)  # Unchanged results still append this often, so readers can see freshness.

BASIS = (f'{VERSION}, unproven: flags on the last {RECENT_GAMES} played games. Fragility is '
         '1 - prod(1 - weight × severity); weights are app rules, not fitted (fraud-weights-v1.1: garbage minutes '
         'shown but unweighted, borrowed role from vacated-v1). Scored prospectively '
         '(fade = next 3 played games at least 15% below the flagged window).')


def utc(value):
    return datetime.fromisoformat(str(value).replace('Z', '+00:00')).astimezone(timezone.utc)


def clamp(value):
    return max(0.0, min(1.0, value))


def init(db):
    db.executescript('''
        CREATE TABLE IF NOT EXISTS fraud_watch_runs (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, computed_at TEXT NOT NULL, digest TEXT NOT NULL,
            payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS fraud_watch_freezes (
            day TEXT, player_id INTEGER, computed_at TEXT NOT NULL, payload TEXT NOT NULL,
            PRIMARY KEY(day, player_id));
        CREATE TABLE IF NOT EXISTS fraud_watch_outcomes (
            day TEXT, player_id INTEGER, scored_at TEXT NOT NULL, payload TEXT NOT NULL,
            PRIMARY KEY(day, player_id));
    ''')
    for table in TABLES:
        for action in ('UPDATE', 'DELETE'):
            db.execute(f'''CREATE TRIGGER IF NOT EXISTS {table}_no_{action.lower()}
                BEFORE {action} ON {table} BEGIN SELECT RAISE(ABORT, 'append only'); END''')
    db.commit()


def _tables(db):
    return {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


# -- inputs ------------------------------------------------------------------------------

def roles(db, account_id, season, now):
    """Each player's newest minutes-trend capture by now: ESPN baseline, projected minutes, name, team."""
    if 'minutes_trend_forecasts' not in _tables(db):
        return {}
    found = {}
    for pid, raw in db.execute('SELECT player_id,payload FROM minutes_trend_forecasts WHERE account_id=? AND season=? '
                               'AND captured_at<=? ORDER BY captured_at', (account_id, season, now.isoformat())):
        row = json.loads(raw)
        found[pid] = {k: row.get(k) for k in ('name', 'pro_team_id', 'availability', 'ours', 'baseline',
                                              'projected_minutes')}
    return found


def league_scoring(db, account_id, season):
    """League scoring items as breakouts saved them; None before the first breakout capture."""
    if 'breakout_forecasts' not in _tables(db):
        return None
    row = db.execute('SELECT payload FROM breakout_forecasts WHERE account_id=? AND season=? '
                     'ORDER BY tipoff DESC LIMIT 1', (account_id, season)).fetchone()
    return (json.loads(row[0]).get('scoring') or None) if row else None


def latest_feed(db, now):
    """The newest saved injury feed at or before now: {player_id: report}; {} without one."""
    if 'injury_feed_snapshots' not in _tables(db):
        return {}
    row = db.execute('SELECT payload FROM injury_feed_snapshots WHERE observed_at<=? ORDER BY observed_at DESC LIMIT 1',
                     (now.isoformat(),)).fetchone()
    return {int(pid): r for pid, r in json.loads(row[0]).get('players', {}).items()} if row else {}


def gather(db, account_id, season, now, *, stats_file=None):
    """Everything the flags read, as of now. Lines observed after now never count."""
    lines = {pid: [g for g in games if g['tip'] < now and g['observed'] <= now]
             for pid, games in minutes_trend.box_lines(db, account_id, season).items()}
    events = {g['event_id'] for games in lines.values() for g in games}
    blowouts = garbage.games(events, stats_file) if events else {}
    sched = {e: g for e, g in garbage.schedule(stats_file).items() if g.get('start') and utc(g['start']) < now}
    absences = judge.display(db, now)[1] if judge.has_tables(db) else {}
    return {'lines': lines, 'scoring': league_scoring(db, account_id, season),
            'roles': roles(db, account_id, season, now), 'garbage': blowouts, 'schedule': sched,
            'feed': latest_feed(db, now), 'absences': absences, 'vacated': vacated_rows(db, now)}


VACATED_FRESH = timedelta(hours=36)


def vacated_rows(db, now):
    """vacated-v1's newest daily freeze within 36 hours, {player_id: attribution}; None without one.
    Read by SQL: the pundit job freezes it just before this run (tests/test_ops_sim.py)."""
    if 'vacated_runs' not in _tables(db):
        return None
    row = db.execute('SELECT payload FROM vacated_runs WHERE captured_at BETWEEN ? AND ? ORDER BY day DESC LIMIT 1',
                     ((now - VACATED_FRESH).isoformat(), now.isoformat())).fetchone()
    return {int(pid): r for pid, r in json.loads(row[0]).get('players', {}).items()} if row else None


# -- per-player numbers ----------------------------------------------------------------------

def fpts(game, scoring):
    return minutes_trend.points(game['stats'], scoring) if scoring else None


def shrunk(prior, n, anchor, k=PRIOR_GAMES):
    if prior is None:
        return anchor
    if anchor is None:
        return prior
    return (n * prior + k * anchor) / (n + k)


def windows(games, now, scoring):
    """Played games with points, split into the recent window and the prior games before it."""
    played = [g for g in games if not g['dnp'] and g['minutes'] > 0 and fpts(g, scoring) is not None]
    recent = [g for g in played[-RECENT_GAMES:] if g['tip'] >= now - timedelta(days=RECENT_DAYS)]
    return played[:len(played) - len(recent)], recent


def mean(values):
    values = list(values)
    return sum(values) / len(values) if values else None


def league(lines, now, scoring):
    """League shooting rates and the FPTS-per-minute quantile behind low_minutes_high_rate."""
    pts = tsa = made3 = att3 = 0.0
    rates = []
    for games in lines.values():
        played = [g for g in games if not g['dnp'] and g['minutes'] > 0]
        for g in played:
            pts += g['stats'].get(0, 0)
            tsa += g['fga'] + .44 * g['fta']
            made3 += g['stats'].get(17, 0)
            att3 += g['three_pa']
        scored = [(fpts(g, scoring), g['minutes']) for g in played]
        scored = [(p, m) for p, m in scored if p is not None]
        minutes = sum(m for _, m in scored)
        if len(scored) >= RATE_MIN_GAMES and minutes >= RATE_MIN_MINUTES:
            rates.append(sum(p for p, _ in scored) / minutes)
    rates.sort()
    quantile = rates[min(len(rates) - 1, int(RATE_QUANTILE * len(rates)))] if rates else None
    return {'ts': pts / (2 * tsa) if tsa else None, 'three': made3 / att3 if att3 else None,
            'rate_p75': quantile, 'rate_players': len(rates)}


def _shooting(games):
    pts = sum(g['stats'].get(0, 0) for g in games)
    tsa = sum(g['fga'] + .44 * g['fta'] for g in games)
    return pts, tsa, sum(g['stats'].get(17, 0) for g in games), sum(g['three_pa'] for g in games)


# -- flags: each returns None or {severity, reason, evidence} ---------------------------------

def garbage_flag(recent, blowouts):
    rows = [(g, (blowouts.get(str(g['event_id'])) or {}).get(g['pid'])) for g in recent]
    rows = [(g, r) for g, r in rows if r]
    if not rows:
        return None
    minutes = sum(g['minutes'] for g, _ in rows)
    # Play-by-play stints can overshoot box minutes; a game never gives more blowout minutes than it played.
    junk = sum(min(r['garbage_minutes'], g['minutes']) for g, r in rows)
    near = sum(min(r['near_minutes'], g['minutes'] - min(r['garbage_minutes'], g['minutes'])) for g, r in rows)
    share = (junk + .5 * near) / minutes if minutes else 0
    flagged = sum(r['flag'] == 'garbage' for _, r in rows)
    if share < GARBAGE_SHARE and not flagged:
        return None
    return {'severity': round(clamp(max(share / GARBAGE_FULL, .5 if flagged else 0)), 3),
            'reason': f'{junk + near:.1f} of {minutes:.0f} recent minutes came at a {garbage.NEAR_MARGIN}+ '
                      f'4th-quarter margin',
            'evidence': {'games': len(rows), 'minutes': round(minutes, 1), 'garbage_minutes': round(junk, 1),
                         'near_minutes': round(near, 1), 'share': round(share, 3), 'garbage_games': flagged,
                         'clean_minutes_per_game': round((minutes - junk - near) / len(rows), 1),
                         'minutes_per_game': round(minutes / len(rows), 1), 'measure': garbage.VERSION}}


def shooting_flag(prior, recent, rates):
    if rates['ts'] is None:
        return None
    p_pts, p_tsa, p_3m, p_3a = _shooting(prior)
    r_pts, r_tsa, r_3m, r_3a = _shooting(recent)
    found = {}
    if r_tsa >= TS_MIN_ATTEMPTS:
        base = (p_pts + 2 * TS_PRIOR_ATTEMPTS * rates['ts']) / (2 * (p_tsa + TS_PRIOR_ATTEMPTS))
        now_ts = r_pts / (2 * r_tsa)
        z = (now_ts - base) / (TS_SPREAD / math.sqrt(r_tsa))
        if now_ts - base >= TS_GAP and z >= LUCK_Z:
            found['ts'] = {'recent': round(now_ts, 3), 'baseline': round(base, 3), 'attempts': round(r_tsa, 1),
                           'prior_attempts': round(p_tsa, 1), 'z': round(z, 2)}
    if rates['three'] is not None and r_3a >= THREE_MIN_ATTEMPTS:
        base = (p_3m + THREE_PRIOR_ATTEMPTS * rates['three']) / (p_3a + THREE_PRIOR_ATTEMPTS)
        now_3 = r_3m / r_3a
        z = (now_3 - base) / math.sqrt(base * (1 - base) / r_3a)
        if now_3 - base >= THREE_GAP and z >= LUCK_Z:
            found['three'] = {'recent': round(now_3, 3), 'baseline': round(base, 3), 'attempts': r_3a,
                              'prior_attempts': p_3a, 'z': round(z, 2)}
    if not found:
        return None
    z = max(v['z'] for v in found.values())
    label = ' and '.join({'ts': 'true shooting', 'three': '3P%'}[k] for k in found)
    return {'severity': round(clamp((z - 1) / 2), 3),
            'reason': f'Recent {label} well above his shrunk prior (z {z:.1f})',
            'evidence': {**found, 'league_ts': round(rates['ts'], 3),
                         'league_three': round(rates['three'], 3) if rates['three'] is not None else None}}


def rate_flag(recent, scoring, rates):
    if len(recent) < 2 or rates['rate_p75'] is None:
        return None
    minutes = [g['minutes'] for g in recent]
    m = mean(minutes)
    rate = sum(fpts(g, scoring) for g in recent) / sum(minutes)
    cv = math.sqrt(mean((x - m) ** 2 for x in minutes)) / m
    if rate < rates['rate_p75'] or (m >= LOW_MINUTES and cv < MINUTES_CV):
        return None
    severity = clamp(max((LOW_MINUTES + 2 - m) / 12, (cv - .25) / .35))
    return {'severity': round(severity, 3),
            'reason': f'{rate:.2f} FPTS/min (top quartile) on {m:.1f} minutes (CV {cv:.2f})',
            'evidence': {'fpts_per_minute': round(rate, 3), 'league_p75': round(rates['rate_p75'], 3),
                         'minutes_per_game': round(m, 1), 'minutes_cv': round(cv, 3), 'games': len(recent)}}


def team_of(pid, recent, blowouts, role, feed):
    for g in reversed(recent):
        row = (blowouts.get(str(g['event_id'])) or {}).get(pid)
        if row:
            return str(row['team_id'])
    if pid in feed and feed[pid].get('team') is not None:
        return str(feed[pid]['team'])
    return str(role['pro_team_id']) if role and role.get('pro_team_id') is not None else None


def team_games(team, blowouts, schedule):
    """This team's stored final games, oldest first: [(start, event_id, {player_id: row})]."""
    return sorted((schedule[e]['start'], e, rows) for e, rows in blowouts.items() if e in schedule
                  and team in (str(schedule[e]['home_id']), str(schedule[e]['away_id'])))


def absent_teammates(team, pid, recent, data, today):
    """Regular teammates out now (feed Out, or a current judge temporary-absence yes) who missed
    at least one of this player's recent games. Expires on its own: a teammate who played the
    team's latest game, or who is no longer listed, is not absent."""
    blowouts, schedule, feed, absences = data['garbage'], data['schedule'], data['feed'], data['absences']
    games = team_games(team, blowouts, schedule)
    if not games:
        return []
    recent_events = {str(g['event_id']) for g in recent}
    found = []
    candidates = {t for t, r in feed.items() if str(r.get('team')) == team and r.get('status') == 'Out'}
    for t, answer in absences.items():
        if answer.get('absence_kind') == 'minutes_limit' or (answer.get('start_date') or today) > today:
            continue
        if any(str((rows.get(t) or {}).get('team_id')) == team for _, _, rows in games):
            candidates.add(t)
    for t in candidates - {pid}:
        rows = [(start, e, rows.get(t)) for start, e, rows in games]
        if rows[-1][2] and (rows[-1][2].get('box_minutes') or 0) > 0:
            continue  # He played the team's latest game: back.
        played = [r['box_minutes'] for _, _, r in rows if r and (r.get('box_minutes') or 0) > 0]
        regular = mean(played[-5:])
        missed = [e for _, e, r in rows if e in recent_events and not (r and (r.get('box_minutes') or 0) > 0)]
        if regular is None or regular < TEAMMATE_MINUTES or not missed:
            continue
        report, answer = feed.get(t) or {}, absences.get(t) or {}
        name = report.get('name') or next((r['name'] for _, _, r in reversed(rows) if r), None)
        found.append({'id': t, 'name': name, 'status': report.get('status') or 'judge: temporary absence',
                      'return_date': report.get('return_date'), 'absence_kind': answer.get('absence_kind'),
                      'expected_games': answer.get('expected_games'), 'minutes_when_playing': round(regular, 1),
                      'missed_recent_games': len(missed)})
    return sorted(found, key=lambda r: -r['minutes_when_playing'])


def borrowed_flag(pid, recent, prior, role, data, today):
    minutes_recent = mean(g['minutes'] for g in recent)
    base = shrunk(mean(g['minutes'] for g in prior), len(prior), (role or {}).get('projected_minutes'))
    if base is None or minutes_recent - base < ROLE_GAIN:
        return None
    team = team_of(pid, recent, data['garbage'], role, data['feed'])
    out = absent_teammates(team, pid, recent, data, today) if team else []
    if not out:
        return None
    soonest = min((r['return_date'] for r in out if r['return_date']), default=None)
    days = (datetime.fromisoformat(soonest).date() - datetime.fromisoformat(today).date()).days if soonest else None
    timing = _timing(days)
    gain = minutes_recent - base
    return {'severity': round(clamp(timing * min(1.0, gain / 8)), 3),
            'reason': f"+{gain:.1f} minutes while {', '.join(r['name'] or str(r['id']) for r in out[:2])} "
                      f"{'is' if len(out) == 1 else 'are'} out" + (f' (back {soonest})' if soonest else ''),
            'evidence': {'minutes_recent': round(minutes_recent, 1), 'minutes_baseline': round(base, 1),
                         'gain': round(gain, 1), 'teammates': out, 'soonest_return': soonest,
                         'days_to_return': days}}


def _timing(days):
    return .6 if days is None else 1.0 if days <= 3 else .7 if days <= 7 else .4


def vacated_flag(row, today):
    """borrowed_role from vacated-v1's attribution: only the minutes it attributes to absent teammates count,
    and the role ends at its weighted-majority return. A rotation change, an ended borrow or no attributed
    source is no flag (Bassey 11-23: starts with Green and Horford playing were rotation, not borrowed)."""
    gain = row.get('gain')
    if gain is None or gain <= 0 or row.get('state') not in ('borrowed', 'spot') or not row.get('sources'):
        return None
    borrowed = gain * (1 - (row.get('rotation_share') or 0))
    if borrowed <= 0:
        return None
    end = (row.get('ends') or {}).get('date')
    days = (date.fromisoformat(end) - date.fromisoformat(today)).days if end else None
    names = ', '.join(s['name'] or str(s['id']) for s in row['sources'][:2])
    back = f" (back {end})" if end else ' (spot minutes)' if row['state'] == 'spot' else ''
    return {'severity': round(clamp(_timing(days) * min(1.0, borrowed / 8)), 3),
            'reason': f'+{borrowed:.1f} of +{gain:.1f} minutes borrowed from {names}{back}',
            'evidence': {'basis': 'vacated-v1', 'state': row['state'], 'gain': round(gain, 1),
                         'borrowed_minutes': round(borrowed, 1), 'rotation_share': row.get('rotation_share'),
                         'sources': [{k: s.get(k) for k in ('id', 'name', 'share', 'kind', 'return_date', 'basis')}
                                     for s in row['sources']],
                         'soonest_return': end, 'days_to_return': days, 'line': row.get('line')}}


def role_flag(pid, recent, prior, role, data, today):
    """v1.1: vacated-v1's frozen attribution when it evaluated him; v1's own pick otherwise (or under v1)."""
    rows = data.get('vacated')
    if weights_mode() == 'v1.1' and rows is not None and pid in rows:
        return vacated_flag(rows[pid], today)
    flag = borrowed_flag(pid, recent, prior, role, data, today)
    if flag:
        flag['evidence']['basis'] = 'legacy'
    return flag


def tiny_flag(recent, played, baseline, scoring):
    """An uptick resting on TINY_GAMES or fewer games; with no baseline, a whole sample that small."""
    level = mean(fpts(g, scoring) for g in recent)
    if baseline is None:
        if level < TINY_MIN_FPTS:
            return None
        streak = len(played)
    else:
        if level < baseline * (1 + UPTICK) or level - baseline < UPTICK_POINTS:
            return None
        streak = 0
        for g in reversed(played):
            if fpts(g, scoring) < baseline * (1 + UPTICK):
                break
            streak += 1
    if not 0 < streak <= TINY_GAMES:
        return None
    return {'severity': {1: 1.0, 2: .8, 3: .6}[streak],
            'reason': f'Uptick rests on {streak} game{"s" * (streak != 1)}',
            'evidence': {'uptick_games': streak, 'played_games': len(played), 'recent_fpts': round(level, 1),
                         'baseline_fpts': round(baseline, 1) if baseline is not None else None}}


def fragility(flags):
    table, keep = weights(), 1.0
    for name, flag in flags.items():
        keep *= 1 - table[name] * flag['severity']
    return round(1 - keep, 3)


def evaluate(pid, data, rates, now):
    """One player's flags and fragility, or None when he has no recent played game."""
    scoring, role = data['scoring'], data['roles'].get(pid)
    games = [{**g, 'pid': pid} for g in data['lines'].get(pid, [])]
    prior, recent = windows(games, now, scoring)
    if not recent:
        return None
    today = minutes_trend.et_day(now)
    baseline = shrunk(mean(fpts(g, scoring) for g in prior), len(prior), (role or {}).get('baseline'))
    flags = {name: flag for name, flag in (
        ('garbage_minutes', garbage_flag(recent, data['garbage'])),
        ('shooting_luck', shooting_flag(prior, recent, rates)),
        ('low_minutes_high_rate', rate_flag(recent, scoring, rates)),
        ('borrowed_role', role_flag(pid, recent, prior, role, data, today)),
        ('tiny_sample', tiny_flag(recent, prior + recent, baseline, scoring))) if flag}
    name = (role or {}).get('name') or next(
        (r['name'] for g in reversed(recent) if (r := (data['garbage'].get(str(g['event_id'])) or {}).get(pid))), None)
    recent_fpts = mean(fpts(g, scoring) for g in recent)
    return {'id': pid, 'name': name, 'fragility': fragility(flags), 'flags': flags,
            'availability': (role or {}).get('availability'), 'ours': (role or {}).get('ours'),
            'recent': {'games': len(recent), 'fpts': round(recent_fpts, 1),
                       'minutes': round(mean(g['minutes'] for g in recent), 1),
                       'last_tip': recent[-1]['tip'].isoformat(), 'events': [g['event_id'] for g in recent]},
            'baseline_fpts': round(baseline, 1) if baseline is not None else None}


def compute(db, account_id, season, now, *, stats_file=None, data=None):
    """Every player with a recent played game: {id: row}. Pure over gathered inputs."""
    data = data or gather(db, account_id, season, now, stats_file=stats_file)
    if not data['scoring']:
        return {'status': 'unavailable', 'reason': 'league scoring not saved yet', 'players': {}, 'league': None}
    rates = league(data['lines'], now, data['scoring'])
    players = {pid: row for pid in data['lines'] if (row := evaluate(pid, data, rates, now))}
    return {'status': 'ok', 'reason': None, 'players': players,
            'league': {k: (round(v, 3) if isinstance(v, float) else v) for k, v in rates.items()}}


# -- runs: what autopilot reads, plus the daily freezes scoring reads -------------------------------

def _account(db):
    accounts = db.execute('SELECT id,season FROM accounts').fetchall()
    return accounts[0] if len(accounts) == 1 else None


def summary(players):
    """The run row autopilot reads: flagged players only, flag names and fragility (no reasons)."""
    table = weights()  # A shown flag with no weight (v1.1's garbage minutes) is not protection evidence.
    return {str(pid): {'name': row['name'], 'fragility': row['fragility'],
                       'flags': sorted(f for f in row['flags'] if table[f] > 0)}
            for pid, row in sorted(players.items()) if row['fragility'] > 0}


def run(store, now=None, *, stats_file=None):
    """Compute, append a run row when the result changed (or every HEARTBEAT), freeze today's
    first evaluation per player and settle what is known. Token-free and local."""
    now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    db = store.db
    init(db)
    account = _account(db)
    if not account:
        return {'version': VERSION, 'status': 'unavailable', 'reason': 'One connected account is required.'}
    result = compute(db, *account, now, stats_file=stats_file)
    if result['status'] != 'ok':
        return {'version': VERSION, **{k: result[k] for k in ('status', 'reason')}}
    flagged = summary(result['players'])
    digest = hashlib.sha256(json.dumps(flagged, sort_keys=True).encode()).hexdigest()[:16]
    last = db.execute('SELECT computed_at,digest FROM fraud_watch_runs ORDER BY seq DESC LIMIT 1').fetchone()
    appended = not last or last[1] != digest or utc(last[0]) <= now - HEARTBEAT
    day = minutes_trend.et_day(now)
    with db:
        if appended:
            db.execute('INSERT INTO fraud_watch_runs(computed_at,digest,payload) VALUES(?,?,?)',
                       (now.isoformat(), digest, json.dumps({'version': VERSION, 'players': flagged,
                                                             'weights': WEIGHTS_VERSIONS[weights_mode()]})))
        frozen = 0
        for pid, row in result['players'].items():
            frozen += db.execute('INSERT OR IGNORE INTO fraud_watch_freezes VALUES(?,?,?,?)',
                                 (day, pid, now.isoformat(), json.dumps({**row, 'version': VERSION,
                                                                         'weights': WEIGHTS_VERSIONS[weights_mode()]}))).rowcount
    return {'version': VERSION, 'status': 'ok', 'as_of': now.isoformat(), 'evaluated': len(result['players']),
            'flagged': len(flagged), 'appended': appended, 'frozen': frozen,
            'scores_settled': settle(db, now)}


# -- prospective scoring -------------------------------------------------------------------------

def outcome(freeze, games, scoring, now, frozen_at=None):
    """Next NEXT_GAMES played games after the frozen window; None until known. Fewer than that
    SETTLE_DAYS after the freeze scores what was played, or voids with none."""
    last = utc(freeze['recent']['last_tip'])
    since = utc(frozen_at) if frozen_at else last
    later = [g for g in games if g['tip'] > last and g['tip'] < now]
    played = [fpts(g, scoring) for g in later if not g['dnp'] and g['minutes'] > 0]
    played = [p for p in played if p is not None][:NEXT_GAMES]
    if len(played) >= NEXT_GAMES:
        return _scored(freeze, played)
    if now - since < timedelta(days=SETTLE_DAYS):
        return None
    return _scored(freeze, played) if played else {'status': 'void', 'reason': f'no played game in {SETTLE_DAYS} days'}


def _scored(freeze, played):
    window = freeze['recent']['fpts']
    after = mean(played)
    return {'status': 'scored', 'games': len(played), 'next_fpts': round(after, 2), 'window_fpts': window,
            'delta': round(after - window, 2), 'fade': int(after <= window * (1 - FADE)),
            'flags': sorted(freeze['flags']), 'fragility': freeze['fragility']}


def settle(db, now):
    init(db)
    account = _account(db)
    if not account:
        return 0
    items = league_scoring(db, *account)
    done = set(db.execute('SELECT day,player_id FROM fraud_watch_outcomes').fetchall())
    lines = None
    count = 0
    for day, pid, frozen_at, raw in db.execute('SELECT day,player_id,computed_at,payload FROM fraud_watch_freezes').fetchall():
        if (day, pid) in done:
            continue
        if lines is None:
            lines = {p: [g for g in games if g['observed'] <= now]
                     for p, games in minutes_trend.box_lines(db, *account).items()}
        result = outcome(json.loads(raw), lines.get(pid, []), items, now, frozen_at)
        if result is None:
            continue
        with db:
            db.execute('INSERT OR IGNORE INTO fraud_watch_outcomes VALUES(?,?,?,?)',
                       (day, pid, now.isoformat(), json.dumps({**result, 'version': SCORE_VERSION})))
        count += 1
    return count


def _gap(flagged, control):
    """Flagged minus unflagged mean, by freeze day; SE across days (clustered by day)."""
    days = sorted({d for d, _ in flagged} & {d for d, _ in control})
    diffs = [mean(v for d, v in flagged if d == day) - mean(v for d, v in control if d == day) for day in days]
    if not diffs:
        return {'mean': None, 'low': None, 'high': None, 'days': 0}
    m = mean(diffs)
    se = math.sqrt(sum((x - m) ** 2 for x in diffs) / (len(diffs) - 1) / len(diffs)) if len(diffs) > 1 else None
    return {'mean': round(m, 3), 'low': round(m - 1.96 * se, 3) if se is not None else None,
            'high': round(m + 1.96 * se, 3) if se is not None else None, 'days': len(diffs)}


def scorecard(db):
    """Per flag: fade rate and mean FPTS change after the flag against unflagged players frozen the
    same days. `predicts_fades` needs GATE_ROWS rows over GATE_DAYS days and a 95% upper bound on
    the delta gap below zero. Descriptive: nothing retunes or promotes from it."""
    if not set(TABLES) <= _tables(db):
        return {}
    rows = [(d, json.loads(r)) for d, r in db.execute('SELECT day,payload FROM fraud_watch_outcomes')]
    rows = [(d, r) for d, r in rows if r['status'] == 'scored']
    control = [(d, r) for d, r in rows if not r['flags']]
    card = {}
    for name in FLAGS:
        hits = [(d, r) for d, r in rows if name in r['flags']]
        gap = _gap([(d, r['delta']) for d, r in hits], [(d, r['delta']) for d, r in control])
        card[name] = {'scored': len(hits), 'fade_rate': round(mean(r['fade'] for _, r in hits), 3) if hits else None,
                      'mean_delta': round(mean(r['delta'] for _, r in hits), 2) if hits else None,
                      'control_fade_rate': round(mean(r['fade'] for _, r in control), 3) if control else None,
                      'control_delta': round(mean(r['delta'] for _, r in control), 2) if control else None,
                      'gap': gap, 'status': 'unproven',
                      'predicts_fades': len(hits) >= GATE_ROWS and gap['days'] >= GATE_DAYS
                      and gap['high'] is not None and gap['high'] < 0}
    return {'control': len(control), 'flags': card}


# -- replay (owner-run, read-only) ---------------------------------------------------------------

def replay_days(first_game_day, now):
    """10:00 UTC (after every Pacific game is final) of each day from a week into the season to yesterday."""
    start = datetime.fromisoformat(first_game_day).replace(hour=10, tzinfo=timezone.utc) + timedelta(days=7)
    return [start + timedelta(days=i) for i in range((now - start).days)]


def replay_rate(lines, scoring, days, now):
    """low_minutes_high_rate replayed as of each past day from box lines alone (the flag reads nothing else):
    each player's window and the league's rate quantile use only games observed by then; the outcome is the
    next NEXT_GAMES played games, as the prospective score. Two controls frozen the same days: every unflagged
    player, and unflagged players at the same top-quartile rate on steady minutes, so plain regression of a
    hot rate is not credited to the flag. Nothing is saved; nothing retunes from it."""
    groups = {'flagged': [], 'control': [], 'high_rate_control': []}
    for at in days:
        seen = {pid: [g for g in games if g['tip'] < at and g['observed'] <= at] for pid, games in lines.items()}
        rates = league(seen, at, scoring)
        if rates['rate_p75'] is None:
            continue
        day = at.date().isoformat()
        for pid, games in seen.items():
            _, recent = windows(games, at, scoring)
            if len(recent) < 2:
                continue
            flag = rate_flag(recent, scoring, rates)
            freeze = {'recent': {'fpts': mean(fpts(g, scoring) for g in recent), 'last_tip': recent[-1]['tip'].isoformat()},
                      'flags': ['low_minutes_high_rate'] if flag else [], 'fragility': 0}
            result = outcome(freeze, lines[pid], scoring, now, at.isoformat())
            if not result or result['status'] != 'scored':
                continue
            row = (day, result)
            if flag:
                groups['flagged'].append(row)
            else:
                groups['control'].append(row)
                rate = sum(fpts(g, scoring) for g in recent) / sum(g['minutes'] for g in recent)
                if rate >= rates['rate_p75']:
                    groups['high_rate_control'].append(row)
    out = {}
    for name, rows in groups.items():
        out[name] = {'rows': len(rows),
                     'fade_rate': round(mean(r['fade'] for _, r in rows), 3) if rows else None,
                     'mean_delta': round(mean(r['delta'] for _, r in rows), 2) if rows else None}
    out['gap_vs_control'] = _gap([(d, r['delta']) for d, r in groups['flagged']], [(d, r['delta']) for d, r in groups['control']])
    out['gap_vs_high_rate'] = _gap([(d, r['delta']) for d, r in groups['flagged']],
                                   [(d, r['delta']) for d, r in groups['high_rate_control']])
    out['days'] = len(days)
    out['basis'] = (f'Replay of low_minutes_high_rate as of each day, box lines observed by then only. Outcome: next '
                    f'{NEXT_GAMES} played games vs the 5-game window (fade = {FADE:.0%}+ lower). Gap = flagged minus '
                    'control mean change, by day, 95% CI clustered by day; days overlap, so rows are not independent.')
    return out


def replay_text(r):
    def pct(x):
        return '–' if x is None else f'{x:.0%}'

    def pts(x):
        return '–' if x is None else f'{x:+.1f}'
    lines = ['low_minutes_high_rate replay · ' + r['basis']]
    for name, label in (('flagged', 'flagged (low or erratic minutes, top-quartile rate)'),
                        ('high_rate_control', 'same rate, steady minutes (unflagged)'), ('control', 'all unflagged')):
        x = r[name]
        lines.append(f"  {label:<52} n={x['rows']:>5}  fade {pct(x['fade_rate']):>4}  change {pts(x['mean_delta']):>6} pts/g")
    for key, label in (('gap_vs_high_rate', 'flagged vs same rate, steady minutes'), ('gap_vs_control', 'flagged vs all unflagged')):
        g = r[key]
        ci = f"[{pts(g['low'])}, {pts(g['high'])}]"
        lines.append(f"  gap {label:<38} {pts(g['mean']):>6} pts/g  95% {ci}  over {g['days']} days")
    return '\n'.join(lines)


# -- display -----------------------------------------------------------------------------------

def report(store, now=None, *, stats_file=None, limit=40):
    """Read-only eye-test view: the most fragile players now, with flags and evidence, plus the scorecard."""
    now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    db = store.db
    account = _account(db)
    base = {'version': VERSION, 'basis': BASIS, 'read_only': True, 'as_of': now.isoformat()}
    if not account:
        return {**base, 'status': 'unavailable', 'players': []}
    result = compute(db, *account, now, stats_file=stats_file)
    ranked = sorted((r for r in result['players'].values() if r['fragility'] > 0),
                    key=lambda r: (-r['fragility'], r['id']))
    return {**base, 'status': result['status'], 'reason': result['reason'], 'league': result['league'],
            'weights': weights(), 'weights_version': WEIGHTS_VERSIONS[weights_mode()], 'players': [{**r, 'last_tip': r['recent']['last_tip']} for r in ranked[:limit]],
            'by_id': {str(r['id']): {'fragility': r['fragility'], 'flags': sorted(r['flags']),
                                     'reasons': {k: f['reason'] for k, f in sorted(r['flags'].items())}}
                      for r in ranked},
            'scorecard': scorecard(db)}
