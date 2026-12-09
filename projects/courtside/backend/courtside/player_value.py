"""Pre-registered player-value-v1 shadow. Private, offline, never a decision input.

Source-time features and actual freeze time are separate: replay cannot acquire
prospective credit. See docs/player-value-v1.md for the fixed model and looks.
"""
from __future__ import annotations

import json
import math
import os
import shutil
import sqlite3
import subprocess
import unicodedata
import zlib
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from . import forecast_model
from .autopilot import fa_bias
from nbastats.store import LINE_VALUES

VERSION = 'player-value-v1'
ET = ZoneInfo('America/New_York')
LOOKS = ('2026-11-25', '2026-12-09')
FREE_AGENT = {'FREEAGENT', 'WAIVERS'}
PROP_STATS = {'1': 0, '2': 3, '3': 6, '4': 17, '5': 2, '6': 1}
BASELINE_BASIS = 'Reconstructed conditional matchup v2: (source ESPN B - as-of FA bias) * as-of shrink; not a frozen live v2 forecast.'


def utc(value):
    stamp = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if stamp.tzinfo is None:
        raise ValueError('Timezone required')
    return stamp.astimezone(timezone.utc)


def day(value):
    return value.astimezone(ET).date().isoformat()


def tables(db):
    return {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def points(stats, scoring):
    stats = {int(k): v for k, v in stats.items()}
    if not scoring or any(not finite(stats.get(w['stat_id'])) or not finite(w['points']) for w in scoring):
        return None
    return sum(stats[w['stat_id']]*w['points'] for w in scoring)


def init(db):
    db.executescript('''
        CREATE TABLE IF NOT EXISTS player_value_forecasts (
            account_id TEXT, season INTEGER, player_id INTEGER, event_id TEXT,
            tipoff TEXT NOT NULL, captured_at TEXT NOT NULL, payload TEXT NOT NULL,
            PRIMARY KEY(account_id,season,player_id,event_id));
        CREATE TABLE IF NOT EXISTS player_value_origins (
            account_id TEXT, season INTEGER, player_id INTEGER, origin TEXT,
            captured_at TEXT NOT NULL, payload TEXT NOT NULL,
            PRIMARY KEY(account_id,season,player_id,origin));
    ''')
    for table in ('player_value_forecasts', 'player_value_origins'):
        for action in ('UPDATE', 'DELETE'):
            db.execute(f'''CREATE TRIGGER IF NOT EXISTS {table}_no_{action.lower()} BEFORE {action} ON {table}
                BEGIN SELECT RAISE(ABORT, 'player value freezes are immutable'); END''')


def box_lines(db, account_id, season):
    found = {}
    if 'breakout_games' not in tables(db):
        return found
    for pid, raw in db.execute('SELECT player_id,payload FROM breakout_games WHERE account_id=? AND season=?', (account_id, season)):
        row = json.loads(raw)
        try:
            row = {**row, 'tip': utc(row['tipoff']), 'observed': utc(row['observed_at'])}
        except (KeyError, TypeError, ValueError):
            continue
        found.setdefault(pid, []).append(row)
    for rows in found.values():
        rows.sort(key=lambda r: r['tip'])
    return found


def sources(db, account_id, season, now):
    """Only the registered source, latest source per event (earliest for replay)."""
    if 'breakout_forecasts' not in tables(db):
        return []
    result = []
    for pid, event, tip, raw in db.execute("SELECT player_id,event_id,tipoff,payload FROM breakout_forecasts WHERE account_id=? AND season=? AND version='breakout-role-v1'", (account_id, season)):
        row = json.loads(raw)
        try:
            taken, tip = utc(row['captured_at']), utc(tip)
        except (KeyError, TypeError, ValueError):
            continue
        if (taken > now or taken >= tip or not finite(row.get('baseline'))
                or not finite(row.get('projected_minutes')) or not 0 < row['projected_minutes'] <= 48
                or not row.get('scoring') or row.get('injury') not in {'ACTIVE', 'DAY_TO_DAY'}):
            continue
        result.append({**row, 'player_id': pid, 'event_id': str(event), 'tipoff': tip.isoformat(), 'source_captured_at': taken.isoformat()})
    return sorted(result, key=lambda r: utc(r['source_captured_at']))


def estimate(source, lines, shrink, bias):
    """Fixed minutes and rate prior. Incomplete scoring lines contribute neither points nor minutes."""
    taken = utc(source['source_captured_at'])
    prior = [g for g in lines if g['tip'] < taken and g['observed'] <= taken]
    played = [g for g in prior if g.get('dnp') is False and finite(g.get('minutes')) and g['minutes'] > 0 and not g.get('unreadable')]
    recent = played[-5:]
    l5 = sum(g['minutes'] for g in recent)/len(recent) if recent else None
    complete = [(g, points(g.get('stats', {}), source['scoring'])) for g in played]
    valid = [(g, p) for g, p in complete if p is not None]
    total_minutes = sum(g['minutes'] for g, _ in valid)
    total_points = sum(p for _, p in valid)
    projected, base = source['projected_minutes'], source['baseline']
    minutes = max(0, min(48, 1.4+.75*l5+.20*projected)) if l5 is not None else projected
    rate_prior = (base-bias)/projected
    rating = lambda k: minutes*(k*rate_prior+total_points)/(k+total_minutes)*shrink
    missed = 0
    for g in reversed(prior):
        if g.get('unreadable') or g.get('minutes') is None:
            break  # Unknown is not a missed game.
        if g.get('dnp') is False and g['minutes'] > 0:
            break
        missed += 1
    return {'rating': rating(400), 'rating_k150': rating(150), 'minutes': minutes, 'l5': l5,
            'rate_prior': rate_prior, 'observed_minutes': total_minutes, 'observed_points': total_points,
            'history_games': len(valid), 'missing_scoring_games': len(played)-len(valid),
            'games_missed': missed, 'returning': bool(missed and played),
            'shrink': shrink, 'fa_bias': bias, 'matchup_v2_reconstructed': (base-bias)*shrink,
            'espn': base, 'history_events': [g['event_id'] for g, _ in valid]}


def corrections(db, aid, season, source):
    taken = utc(source['source_captured_at'])
    shrink = forecast_model.fit_shrink(db, aid, season, as_of=taken.isoformat())
    bias = fa_bias(db, aid, season, taken, source['scoring']) if source.get('availability') in FREE_AGENT else None
    return shrink, bias


def asof_context(db, aid, season, taken):
    """As-of player identity/team, full schedule, injury feed and frozen season inputs."""
    identities, means = {}, {}
    names = tables(db)
    if 'free_agent_snapshots' in names:
        for stamp, raw in db.execute('SELECT captured_at,payload FROM free_agent_snapshots WHERE account_id=? AND season=? ORDER BY captured_at', (aid, season)):
            if utc(stamp) <= taken:
                for p in json.loads(raw).get('pool', []):
                    identities[p['id']] = {'team': p.get('team'), 'name': p.get('name'), 'at': stamp}
    if 'season_replays' in names:
        for stamp, raw in db.execute('SELECT captured_at,payload FROM season_replays WHERE account_id=? AND season=? ORDER BY captured_at', (aid, season)):
            if utc(stamp) > taken:
                continue
            evidence = json.loads(raw)
            for team in evidence.get('season_v2_inputs', {}).get('rosters', []):
                for p in team['players']:
                    if p['id'] not in identities or utc(identities[p['id']]['at']) <= utc(stamp):
                        identities[p['id']] = {'team': p.get('pro_team'), 'name': p.get('name'), 'at': stamp}
            shadow = evidence.get('season_v2') or {}
            if ((shadow.get('v2_scaled') or {}).get('candidate_sha256') == forecast_model.SEASON_V21_CANDIDATE_SHA256
                    and shadow.get('captured_at') == stamp):
                # These are frozen ROS per-player conditional inputs, not team simulations.
                for p in shadow.get('form_inputs', []):
                    if finite(p.get('mean')):
                        means[p['id']] = {'mean': p['mean'], 'captured_at': stamp,
                                          'basis': 'season-v2.1 frozen ROS per-player input'}
    schedule, schedule_at = {}, None
    if 'season_schedules' in names:
        row = db.execute('SELECT captured_at,payload FROM season_schedules WHERE season=?', (season,)).fetchone()
        if row and row[0] and utc(row[0]) <= taken:
            schedule, schedule_at = json.loads(row[1]).get('days', {}), row[0]
    reports, feed_at = {}, None
    if 'injury_feed_snapshots' in names:
        for stamp, raw in db.execute('SELECT observed_at,payload FROM injury_feed_snapshots ORDER BY observed_at'):
            payload = json.loads(raw)
            feed_time = payload.get('feed_timestamp')
            if utc(stamp) <= taken and (not feed_time or utc(feed_time) <= taken):
                reports, feed_at = payload.get('players', {}), stamp
    return {'identities': identities, 'season_means': means, 'schedule': schedule,
            'schedule_at': schedule_at, 'reports': reports, 'feed_at': feed_at}


def ros(row, context, taken):
    identity = context['identities'].get(row['player_id'], {})
    team = identity.get('team')
    dates = sorted(d for d, teams in context['schedule'].items() if team in teams)
    if not dates or not team:
        return {'status': 'missing_asof_schedule_or_team', 'total': None, 'games': []}
    asof = day(taken)
    # The registered source is this player's next game. Earlier dates may have
    # already tipped when the experiment actually freezes, even on a Monday.
    first_day = max(asof, day(utc(row['tipoff']))) if row.get('tipoff') else asof
    remaining = [d for d in dates if d >= first_day]
    plan = forecast_model.return_plan(row.get('injury'), context['reports'].get(str(row['player_id'])), asof, dates, full_schedule=True)
    games = [{'day': d, **forecast_model.availability(row.get('injury'), d, asof, next_game=i == 0, plan=plan)} for i, d in enumerate(remaining)]
    mass = sum(g['p_play'] for g in games)
    mean = context['season_means'].get(row['player_id'])
    return {'status': 'ok', 'total': row['rating']*mass, 'espn_total': row['espn']*mass,
            'season_v21_total': mean['mean']*mass if mean else None, 'season_v21_input': mean,
            'games': games, 'team': team, 'identity_at': identity.get('at'),
            'schedule_at': context['schedule_at'], 'injury_feed_at': context['feed_at'], 'return_plan': plan,
            'basis': 'Scheduled team points, no lineup displacement; season-v2.1 comparison uses its frozen conditional input with this origin availability.'}


def normalize(name):
    return ''.join(c for c in unicodedata.normalize('NFKD', name or '').lower() if c.isascii() and c.isalnum())


class Research:
    """Read-only optional store; never reads a network or treats absent props as zero."""
    def __init__(self, file=None):
        target = Path(file) if file else Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside'))/'nba-stats/stats.sqlite3'
        self.root = target.parent
        self.db = sqlite3.connect(f'file:{target}?mode=ro', uri=True) if target.is_file() else None
        self.cache = {}

    def close(self):
        if self.db:
            self.db.close()

    def line(self, row):
        if self.db is None:
            return None
        taken, tip = utc(row['source_captured_at']), utc(row['tipoff'])
        found = []
        columns = ('captured_at', 'start', 'provider', *LINE_VALUES)
        for values in self.db.execute(f"SELECT {','.join(columns)} FROM lines WHERE event_id=? AND phase='pregame'", (row['event_id'],)):
            line = dict(zip(columns, values))
            if utc(line['captured_at']) <= taken < utc(line['start']) and utc(line['start']) == tip:
                found.append(line)
        return max(found, key=lambda v: utc(v['captured_at'])) if found else None

    def props(self, row):
        if self.db is None:
            return None
        taken, tip = utc(row['source_captured_at']), utc(row['tipoff'])
        snapshots = {}
        for provider, kind, target, updated, stamp in self.db.execute("SELECT provider_id,type_id,target,last_updated,captured_at FROM props WHERE event_id=? AND athlete_id=? AND phase='pregame'", (row['event_id'], str(row['player_id']))):
            if kind not in PROP_STATS or not finite(target) or not updated:
                continue
            if not utc(stamp) <= taken < tip or utc(updated) >= tip or utc(updated) > taken:
                continue
            snapshots.setdefault((stamp, provider), {}).setdefault(kind, set()).add(target)
        if not snapshots:
            return None
        stamp, provider = max(snapshots, key=lambda k: (utc(k[0]), k[1]))
        targets = snapshots[stamp, provider]
        if any(k not in targets or len(targets[k]) != 1 for k in ('1', '2', '3')):
            return None
        # Every nonzero weight among the six named stats requires its own line.
        weights = {w['stat_id']: w['points'] for w in row['scoring']}
        needed = {k for k, stat in PROP_STATS.items() if weights.get(stat, 0) != 0} | {'1', '2', '3'}
        if any(k not in targets or len(targets[k]) != 1 for k in needed):
            return None
        return {'value': sum(weights.get(PROP_STATS[k], 0)*next(iter(targets[k])) for k in needed),
                'captured_at': stamp, 'provider': provider, 'basis': 'props-line-v0, six named stats only; other league stats omitted'}

    def advanced(self, season, taken):
        if self.db is None:
            return []
        candidates = []
        for key, fetched, body in self.db.execute("SELECT key,fetched_at,body FROM raw WHERE source='dataverse' AND key LIKE ?", (f'player_stats_advanced_{season}@%',)):
            meta = json.loads(zlib.decompress(body))
            # Release stamps explicitly name EST, UTC-5. Observation must also precede use.
            stamp = datetime.strptime(meta['stamp'], '%Y-%m-%d %H:%M:%S EST').replace(tzinfo=timezone(timedelta(hours=-5)))
            if stamp <= taken and utc(fetched) <= taken:
                candidates.append((stamp, meta['file']))
        if not candidates:
            return []
        _, file = max(candidates)
        if file not in self.cache:
            path = str(self.root/'dataverse'/file).replace("'", "''")
            try:
                # launchd jobs run without Homebrew on PATH; agent mode changes duckdb's output (as in tags.py).
                tool = shutil.which('duckdb') or '/opt/homebrew/bin/duckdb'
                env = {k: v for k, v in os.environ.items() if k != 'AI_AGENT'}
                result = subprocess.run([tool, '-json', '-c', f"SELECT player_id,player_name,team_abbreviation,usg_pct FROM read_parquet('{path}')"], capture_output=True, text=True, timeout=15, check=True, env=env)
                self.cache[file] = json.loads(result.stdout)
            except (OSError, subprocess.SubprocessError, json.JSONDecodeError):
                self.cache[file] = []
        return self.cache[file]

    def usage(self, row, context, season):
        taken = utc(row['source_captured_at'])
        current, prior = self.advanced(season, taken), self.advanced(season-1, taken)
        identity = context['identities'].get(row['player_id'], {})
        team = identity.get('team')
        # The stats store games carry the ESPN team id/abbreviation correspondence.
        abbrs = set()
        if self.db and team:
            for hid, aid, home, away in self.db.execute('SELECT home_id,away_id,home_abbr,away_abbr FROM games'):
                if str(hid) == str(team): abbrs.add(home)
                if str(aid) == str(team): abbrs.add(away)
        name = normalize(row.get('name'))
        matches = [p for p in current if normalize(p['player_name']) == name and p['team_abbreviation'] in abbrs]
        if len(matches) != 1:
            return None
        p = matches[0]
        old = [q for q in prior if q['player_id'] == p['player_id']]
        if len(old) != 1 or not finite(p['usg_pct']) or not finite(old[0]['usg_pct']):
            return None
        changes = []
        for q in current:
            before = [v for v in prior if v['player_id'] == q['player_id']]
            if len(before) == 1 and finite(q['usg_pct']) and finite(before[0]['usg_pct']):
                changes.append(q['usg_pct']-before[0]['usg_pct'])
        changes.sort()
        delta = p['usg_pct']-old[0]['usg_pct']
        lo, hi = changes[len(changes)//3], changes[2*len(changes)//3]
        return {'change': delta, 'tercile': 'low' if delta <= lo else 'high' if delta > hi else 'middle', 'join': 'unique normalized name + current team'}


def build(db, aid, season, source, lines, context, research, frozen_at, cache):
    taken = utc(source['source_captured_at'])
    key = (taken, json.dumps(source['scoring'], sort_keys=True), source.get('availability') in FREE_AGENT)
    if key not in cache:
        cache[key] = corrections(db, aid, season, source)
    shrink, bias = cache[key]
    applied = bias['bias'] if bias and bias['status'] == 'ok' else 0.0
    row = {**source, **estimate(source, lines.get(source['player_id'], []), shrink['factor'], applied),
           'version': VERSION, 'captured_at': frozen_at.isoformat(), 'day': day(utc(source['tipoff'])),
           'correction_as_of': taken.isoformat(), 'fa_bias_status': (bias or {}).get('status'), 'shrink_n': shrink['n']}
    row['ros'] = ros(row, context, frozen_at)
    row['props_line'] = research.props(row)
    row['line'] = research.line(row)
    row['usage'] = research.usage(row, context, season)
    return row


def capture(db, account_id, season, now=None, *, research_file=None, minutes_joins=None):
    now = now or datetime.now(timezone.utc)
    init(db)
    if evaluate(db, account_id, season, now, minutes_joins)['status'] in {'harmful', 'null_edge'}:
        return {'saved': 0, 'stopped': True}
    latest = {}
    for row in sources(db, account_id, season, now):
        if now < utc(row['tipoff']):
            latest[row['player_id'], row['event_id']] = row
    lines, cache, contexts = box_lines(db, account_id, season), {}, {}
    research = Research(research_file)
    current_context = asof_context(db, account_id, season, now)
    saved = origins = 0
    try:
        for source in latest.values():
            taken = utc(source['source_captured_at'])
            if taken not in contexts:
                contexts[taken] = asof_context(db, account_id, season, taken)
            row = build(db, account_id, season, source, lines, contexts[taken], research, now, cache)
            # ROS schedule/health must be frozen when this experiment actually runs.
            row['ros'] = ros(row, current_context, now)
            with db:
                saved += db.execute('INSERT OR IGNORE INTO player_value_forecasts VALUES(?,?,?,?,?,?,?)', (account_id, season, row['player_id'], row['event_id'], row['tipoff'], row['captured_at'], json.dumps(row))).rowcount
                if now.astimezone(ET).weekday() == 0 and row['ros']['status'] == 'ok':
                    origins += db.execute('INSERT OR IGNORE INTO player_value_origins VALUES(?,?,?,?,?,?)', (account_id, season, row['player_id'], day(now), row['captured_at'], json.dumps(row))).rowcount
    finally:
        research.close()
    return {'saved': saved, 'ros_origins_saved': origins, 'stopped': False, 'frozen_at': now.isoformat(), 'eligible_sources': len(latest)}


def upcoming(db, aid, season, now):
    found = {}
    if 'player_value_forecasts' in tables(db):
        for raw, in db.execute('SELECT payload FROM player_value_forecasts WHERE account_id=? AND season=?', (aid, season)):
            row = json.loads(raw)
            if utc(row['captured_at']) <= now < utc(row['tipoff']):
                pid = row['player_id']
                if pid not in found or utc(row['tipoff']) < utc(found[pid]['tipoff']):
                    found[pid] = row
    return found


# Student t .975 quantiles for small cluster counts; asymptotic expansion thereafter.
T95 = (12.706205, 4.302653, 3.182446, 2.776445, 2.570582, 2.446912, 2.364624, 2.306004, 2.262157, 2.228139,
       2.200985, 2.178813, 2.160369, 2.144787, 2.131450, 2.119905, 2.109816, 2.100922, 2.093024, 2.085963,
       2.079614, 2.073873, 2.068658, 2.063899, 2.059539, 2.055529, 2.051831, 2.048407, 2.045230, 2.042272)


def paired_gap(rows, model='rating', comparator='matchup_v2_reconstructed', *, cluster='day', squared=False):
    pairs = [r for r in rows if finite(r.get(model)) and finite(r.get(comparator)) and finite(r.get('actual'))]
    n = len(pairs)
    power = 2 if squared else 1
    gaps = [(str(r[cluster]), abs(r[model]-r['actual'])**power-abs(r[comparator]-r['actual'])**power) for r in pairs]
    mean = sum(v for _, v in gaps)/n if n else None
    groups = {}
    for key, value in gaps:
        groups[key] = groups.get(key, 0)+value-mean
    g = len(groups)
    result = {'mean': mean, 'n': n, 'clusters': g, 'se': None, 'low': None, 'high': None, 'cluster': cluster, 'method': 'CR1, t(G-1) 95%'}
    if g > 1:
        se = math.sqrt(g/(g-1)*sum(v*v for v in groups.values()))/n
        df, z = g-1, 1.959963984540054
        critical = T95[df-1] if df <= 30 else z+(z**3+z)/(4*df)+(5*z**5+16*z**3+3*z)/(96*df**2)+(3*z**7+19*z**5+17*z**3-15*z)/(384*df**3)
        result.update(se=se, low=mean-critical*se, high=mean+critical*se)
    return result


def score(rows):
    comparators = ('espn', 'matchup_v2_reconstructed', 'minutes-trend-v1', 'props_line_v0')
    return {'rows': len(rows), 'days': len({r['day'] for r in rows}),
            'gaps': {c: paired_gap(rows, comparator=c) for c in comparators},
            'squared_gaps': {c: paired_gap(rows, comparator=c, squared=True) for c in comparators},
            'player_clustered': {c: paired_gap(rows, comparator=c, cluster='player_id') for c in comparators},
            'k150_sensitivity': {c: paired_gap(rows, model='rating_k150', comparator=c) for c in comparators}}


def frozen_rows(db, aid, season, now):
    lines, rows = box_lines(db, aid, season), []
    counts = {'pending': 0, 'dnp': 0, 'missing_scoring': 0, 'invalid_freeze': 0, 'frozen': 0}
    if 'player_value_forecasts' not in tables(db):
        return rows, counts
    for raw, in db.execute('SELECT payload FROM player_value_forecasts WHERE account_id=? AND season=?', (aid, season)):
        row = json.loads(raw)
        if utc(row['captured_at']) > now:
            continue
        counts['frozen'] += 1
        if not utc(row['source_captured_at']) <= utc(row['captured_at']) < utc(row['tipoff']):
            counts['invalid_freeze'] += 1
            continue
        game = next((g for g in lines.get(row['player_id'], []) if str(g['event_id']) == row['event_id'] and g['observed'] <= now and g['tip'] < g['observed']), None)
        if game is None:
            counts['pending'] += 1
        elif game.get('dnp') is True or game.get('minutes') == 0:
            counts['dnp'] += 1
        else:
            actual = points(game.get('stats', {}), row['scoring'])
            if actual is None or game.get('unreadable') or not finite(game.get('minutes')):
                counts['missing_scoring'] += 1
            else:
                rows.append({**row, 'actual': actual, 'settled_at': game['observed'].isoformat(), 'props_line_v0': row['props_line']['value'] if row.get('props_line') else None})
    return rows, counts


def span(rows):
    dates = sorted({r['day'] for r in rows})
    return (date.fromisoformat(dates[-1])-date.fromisoformat(dates[0])).days+1 if dates else 0


def gate(rows):
    shared = [r for r in rows if finite(r.get('minutes-trend-v1'))]
    coverage = {'played': len(rows), 'calendar_days': span(rows), 'shared': len(shared), 'shared_calendar_days': span(shared)}
    days = sorted({r['day'] for r in rows})
    split = (date.fromisoformat(days[0])+timedelta(days=span(rows)//2)).isoformat() if days else ''
    later = [r for r in rows if r['day'] >= split]
    gap, late, trend = paired_gap(rows), paired_gap(later), paired_gap(shared, comparator='minutes-trend-v1')
    status = 'insufficient_coverage'
    if len(rows) >= 300 and span(rows) >= 21 and len(shared) >= 150 and span(shared) >= 14:
        status = 'harmful' if gap['low'] is not None and gap['low'] > 0 else 'ready' if late['high'] is not None and late['high'] < 0 and trend['high'] is not None and trend['high'] < 0 else 'null_edge'
    return {'status': status, 'coverage': coverage, 'gap': gap, 'later_half': late, 'minutes-trend-v1': trend}


def evaluate(db, aid, season, now, joins=None):
    """Only the two registered looks, using outcomes observed by each look's end.

    Read-only and repeatable. A terminal stop at the first look remains terminal.
    """
    result = {'status': 'insufficient_coverage', 'look': None, 'next_look': LOOKS[0], 'reason': 'No registered look has completed.'}
    for look in LOOKS:
        cutoff = datetime.combine(date.fromisoformat(look)+timedelta(days=1), datetime.min.time(), ET).astimezone(timezone.utc)
        if now < cutoff:
            break
        rows, _ = frozen_rows(db, aid, season, cutoff)
        rows = join_minutes(rows, joins or {})
        result = {**gate(rows), 'look': look, 'next_look': next((d for d in LOOKS if d > look), None)}
        if result['status'] in {'harmful', 'null_edge', 'ready'}:
            break
    return result


def join_minutes(rows, joins):
    # The CLI supplies this mapping; this module never reads minutes-trend tables.
    return [{**r, 'minutes-trend-v1': joins.get((r['player_id'], r['event_id']))} for r in rows]


def slices(rows):
    groups = {'free_agent': [r for r in rows if r.get('availability') in FREE_AGENT],
              'rostered': [r for r in rows if r.get('availability') in {'ONTEAM', 'Our roster'}],
              'returners': [r for r in rows if r['returning']],
              'props_covered': [r for r in rows if r.get('props_line_v0') is not None]}
    for tercile in ('low', 'middle', 'high'):
        groups['usage_'+tercile] = [r for r in rows if (r.get('usage') or {}).get('tercile') == tercile]
    return {'descriptive_only': True, 'usage_join': {'matched': sum(r.get('usage') is not None for r in rows), 'total': len(rows)},
            'injury_report': {'status': 'insufficient_coverage', 'reason': 'Injury report timezone not verified; slice excluded.'},
            'groups': {name: {'status': 'descriptive' if len(group) >= 100 and len({r['day'] for r in group}) >= 7 else 'insufficient_coverage', **score(group)} for name, group in groups.items()}}


def ros_score(db, aid, season, now):
    lines, scored = box_lines(db, aid, season), []
    pending = missing = 0
    if 'player_value_origins' in tables(db):
        for origin, raw in db.execute('SELECT origin,payload FROM player_value_origins WHERE account_id=? AND season=?', (aid, season)):
            row = json.loads(raw)
            end = date.fromisoformat(origin)+timedelta(days=14)
            if now < datetime.combine(end, datetime.min.time(), ET).astimezone(timezone.utc)+timedelta(hours=12):
                pending += 1
                continue
            # Include games after the actual freeze, never already-played origin-day games.
            dates = [g for g in row['ros']['games'] if origin <= g['day'] < end.isoformat()]
            outcomes = []
            for g in dates:
                game = next((v for v in lines.get(row['player_id'], []) if day(v['tip']) == g['day'] and utc(row['captured_at']) < v['tip'] < v['observed'] <= now), None)
                actual = (0 if game.get('dnp') else points(game.get('stats', {}), row['scoring'])) if game and not game.get('unreadable') else None
                outcomes.append(actual)
            if not dates or any(v is None for v in outcomes):
                missing += 1
                continue
            mass = sum(g['p_play'] for g in dates)
            mean = row['ros'].get('season_v21_input')
            scored.append({'day': origin, 'player_id': row['player_id'], 'actual': sum(outcomes),
                           'rating': row['rating']*mass, 'rating_k150': row['rating_k150']*mass,
                           'espn': row['espn']*mass, 'season_v21': mean['mean']*mass if mean else None})
    origins, selected = sorted({r['day'] for r in scored}), []
    for origin in origins:
        if not selected or (date.fromisoformat(origin)-date.fromisoformat(selected[-1])).days >= 14:
            selected.append(origin)
    return {'status': 'descriptive' if len(selected) >= 4 else 'insufficient_coverage',
            'settled_rows': len(scored), 'weekly_origins': len(origins), 'nonoverlapping_origins': len(selected),
            'pending_rows': pending, 'missing_outcome_rows': missing,
            'gap_vs_espn': paired_gap(scored, comparator='espn'), 'gap_vs_season_v21': paired_gap(scored, comparator='season_v21'),
            'basis': '14-day forward scheduled-team totals from actual Monday freezes, DNP=0, missing outcomes excluded; no credited-start claim.'}


def replay(db, aid, season, now, research_file=None, joins=None):
    lines, seen, cache, contexts, rows = box_lines(db, aid, season), set(), {}, {}, []
    counts = {'sources': 0, 'dnp': 0, 'pending': 0, 'missing_scoring': 0}
    research = Research(research_file)
    try:
        for source in sources(db, aid, season, now):
            key = (source['player_id'], source['event_id'])
            if key in seen:
                continue
            seen.add(key)
            counts['sources'] += 1
            game = next((g for g in lines.get(key[0], []) if str(g['event_id']) == key[1] and g['observed'] <= now), None)
            if game is None:
                counts['pending'] += 1
                continue
            if game.get('dnp') or game.get('minutes') == 0:
                counts['dnp'] += 1
                continue
            actual = points(game.get('stats', {}), source['scoring'])
            if actual is None or game.get('unreadable') or not finite(game.get('minutes')):
                counts['missing_scoring'] += 1
                continue
            taken = utc(source['source_captured_at'])
            if taken not in contexts:
                contexts[taken] = asof_context(db, aid, season, taken)
            row = build(db, aid, season, source, lines, contexts[taken], research, taken, cache)
            rows.append({**row, 'actual': actual, 'props_line_v0': row['props_line']['value'] if row['props_line'] else None})
    finally:
        research.close()
    rows = join_minutes(rows, joins or {})
    return {'basis': 'replay, as-of walk-forward sanity only, no prospective credit', 'counts': counts, 'scores': score(rows), 'slices': slices(rows)}


def report(db, *, now=None, with_replay=False, minutes_joins=None, research_file=None):
    now = now or datetime.now(timezone.utc)
    leagues = []
    accounts = db.execute('SELECT id,season FROM accounts').fetchall()
    for aid, season in accounts:
        joins = (minutes_joins or {}).get((aid, season), {})
        rows, counts = frozen_rows(db, aid, season, now)
        rows = join_minutes(rows, joins)
        pending = list(upcoming(db, aid, season, now).values())
        league = {'season': season, 'counts': counts, 'scores': score(rows), 'slices': slices(rows),
                  'evaluation': evaluate(db, aid, season, now, joins), 'ros': ros_score(db, aid, season, now),
                  'upcoming_coverage': {'players': len(pending),
                      'ros_available': sum(r['ros']['status'] == 'ok' for r in pending),
                      'season_v21_input': sum(r['ros'].get('season_v21_input') is not None for r in pending),
                      'usage_matched': sum(r.get('usage') is not None for r in pending),
                      'props_covered': sum(r.get('props_line') is not None for r in pending),
                      'pregame_line': sum(r.get('line') is not None for r in pending)}}
        if with_replay:
            league['replay'] = replay(db, aid, season, now, research_file, joins)
        leagues.append(league)
    # This app requires one account; ambiguity cannot accidentally declare readiness.
    status = leagues[0]['evaluation']['status'] if len(leagues) == 1 else 'insufficient_coverage'
    return {'version': VERSION, 'as_of': now.isoformat(), 'status': status, 'promote': False,
            'comparator_basis': BASELINE_BASIS, 'leagues': leagues}


def _gap(value):
    return {k: value.get(k) for k in ('mean', 'low', 'high', 'n', 'clusters')} if value else None


def scorecard(root=None):
    """Aggregate gaps from the newest private `courtside player-value report` artifact, display only.

    Reads no tables and recomputes nothing, so a page load never refits. Replay and
    prospective stay separate; only the evaluator's status can claim an edge.
    """
    folder = Path(root) if root else Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside'))/'research/player-value-v1'
    files = sorted(folder.glob('*.json')) if folder.is_dir() else []
    if not files:
        return None
    try:
        result = json.loads(files[-1].read_text())
        league, = result['leagues']
    except (OSError, ValueError, KeyError, TypeError):
        return {'version': VERSION, 'status': 'insufficient_coverage', 'error': 'Latest report unreadable or not one league.'}
    def summary(scores):
        gaps = scores.get('gaps', {})
        return {'rows': scores.get('rows'), 'days': scores.get('days'),
                'vs_espn': _gap(gaps.get('espn')), 'vs_matchup_v2': _gap(gaps.get('matchup_v2_reconstructed')),
                'vs_trend': _gap(gaps.get('minutes-trend-v1'))}
    replayed = league.get('replay')
    evaluation = league.get('evaluation', {})
    return {'version': VERSION, 'as_of': result.get('as_of'), 'status': result.get('status'), 'promote': False,
            'look': evaluation.get('look'), 'next_look': evaluation.get('next_look'),
            'edge_claimed': result.get('status') == 'ready',
            'coverage_bar': {'played': 300, 'calendar_days': 21, 'shared_trend': 150, 'shared_calendar_days': 14},
            'prospective': {**summary(league.get('scores', {})), 'counts': league.get('counts')},
            'replay': {**summary(replayed.get('scores', {})), 'counts': replayed.get('counts'),
                       'basis': replayed.get('basis')} if replayed else None,
            'ros': {k: league.get('ros', {}).get(k) for k in ('status', 'settled_rows', 'nonoverlapping_origins', 'pending_rows')},
            'upcoming_coverage': league.get('upcoming_coverage'), 'comparator_basis': result.get('comparator_basis')}
