"""Token-free rest-risk-v2 shadow. No network, decision-path imports or automatic promotion."""
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
import json
from pathlib import Path
import random
import sqlite3

from . import durability, minutes_trend as mt
from .back_to_back import pt_day, second_night, team_of
from .forecast_model import ACTIVE_PLAY
from .rest_risk_model import Model

VERSION = 'rest-risk-v2'
CELL_GAMES = 20
PLAYER_GAMES = 8
TERM_MIN = 10
TERMS = ('DAY_TO_DAY', 'Rest', 'returned_7d')


def data(db, account, season, stats_path):
    lines = mt.box_lines(db, account, season)
    teams = {}
    if Path(stats_path).exists():
        with sqlite3.connect(f'{Path(stats_path).resolve().as_uri()}?mode=ro', uri=True) as stats:
            teams = {str(e): (int(h), int(a)) for e, h, a in stats.execute('SELECT event_id,home_id,away_id FROM games')}
    row = db.execute('SELECT payload FROM season_schedules WHERE season=?', (season,)).fetchone()
    days = json.loads(row[0]).get('days', {}) if row else {}
    born = dict(db.execute('SELECT player_id,born FROM player_birthdates')) if 'player_birthdates' in mt.tables(db) else {}
    feed = [(mt.utc(stamp), {int(k): v for k, v in json.loads(raw).get('players', {}).items()})
            for stamp, raw in db.execute('SELECT observed_at,payload FROM injury_feed_snapshots')] \
        if 'injury_feed_snapshots' in mt.tables(db) else []
    return {'lines': lines, 'teams': teams, 'days': days, 'born': born, 'feed': sorted(feed, key=lambda r: r[0])}


def features(d, pid, at, status):
    prior = [g for g in d['lines'].get(pid, []) if g['tip'] < at and g['observed'] <= at]
    played = [g['minutes'] for g in prior if not g['dnp'] and g['minutes'] > 0]
    minutes = sum(played[-5:])/len(played[-5:]) if played else None
    role = 'unknown' if minutes is None else '<20' if minutes < 20 else '20-30' if minutes < 30 else '30+'
    age = (date.fromisoformat(pt_day(at.isoformat())) - date.fromisoformat(d['born'][pid])).days/365.2425 if pid in d['born'] else None
    band = 'unknown' if age is None else 'under 30' if age < 30 else '30-31' if age < 32 else '32+'
    history = [(t, f.get(pid)) for t, f in d['feed'] if t <= at]
    latest = history[-1][1] if history else None
    terms, missing = [], []
    if not history:
        missing = list(TERMS)
    else:
        if status == 'DAY_TO_DAY' or status == 'UNKNOWN' and (latest or {}).get('status') == 'Day-To-Day':
            terms.append('DAY_TO_DAY')
        if any(str((r or {}).get('type', '')).lower() == 'rest' for t,r in history if at-t <= timedelta(days=14)):
            terms.append('Rest')
        # A return requires three consecutive missed team games, followed by a played game.
        missed = 0
        for g in prior:
            if g['dnp'] or g['minutes'] <= 0:
                missed += 1
            else:
                if missed >= 3 and at-g['tip'] <= timedelta(days=7):
                    terms.append('returned_7d')
                missed = 0
    return {'cell': (band, role), 'terms': terms, 'missing_history': missing}


def current_panel(db, account, season, d):
    out = []
    captures = {(r['pid'], r['tip']): r for r in durability.rows(db, account, season, d['lines'])}
    for pid, games in d['lines'].items():
        for i, g in enumerate(games):
            if i == 0 or games[i-1]['dnp']:
                continue
            team = team_of([x['event_id'] for x in games[:i+1]], d['teams'])
            day = pt_day(g['tip'].isoformat())
            if team is None or team not in d['days'].get(day, []):
                continue
            capture = captures.get((pid, g['tip']))
            at = capture['captured'] if capture else g['tip']
            # Missing pregame status is unknown; never borrow today's status for a past game.
            status = capture['status'] if capture else 'UNKNOWN'
            out.append({'pid': pid, 'day': day, 'tip': g['tip'], 'captured': at,
                        'settled': max(g['observed'], games[i-1]['observed']),
                        'season': season, 'night': night_of(d['days'], day, team),
                        'status': status, 'played': int(not g['dnp'] and g['minutes'] > 0),
                        'live': durability.live_rule(status), **features(d, pid, at, status)})
    return out


def predict_v1(rows, pid, f, at):
    settled = [r for r in rows if r['settled'] <= at and r['tip'] < at]
    def posterior(sample, prior, k):
        return (prior*k + sum(1-r['played'] for r in sample))/(k+len(sample))
    league = posterior(settled, 1-ACTIVE_PLAY, CELL_GAMES)
    cell = [r for r in settled if r['cell'] == f['cell']]
    pooled = posterior(cell, league, CELL_GAMES)
    own = [r for r in settled if r['pid'] == pid]
    p = posterior(own, pooled, PLAYER_GAMES)
    terms = [{'term': 'age × role', 'cell': list(f['cell']), 'n': len(cell), 'p_sit': pooled},
             {'term': 'own second nights', 'n': len(own), 'pseudo_games': PLAYER_GAMES, 'p_sit': p}]
    omitted = [f'{t}: no saved feed coverage' for t in f['missing_history']]
    for term in f['terms']:
        sample = [r for r in settled if term in r['terms']]
        if len(sample) < TERM_MIN:
            omitted.append(f'{term}: {len(sample)}/{TERM_MIN} games; omitted')
        else:
            term_p = posterior(sample, pooled, CELL_GAMES)
            p = max(p, term_p)
            terms.append({'term': term, 'n': len(sample), 'p_sit': term_p})
    return {'p_sit': p, 'terms': terms, 'omitted': omitted}


def night_of(days, day, team):
    if second_night(days, day, team):
        return 'second'
    tomorrow = (date.fromisoformat(day)+timedelta(days=1)).isoformat()
    if team in days.get(day, []) and team in days.get(tomorrow, []):
        return 'first'
    return 'other'


def panel(db, account, season, d):
    history = [json.loads(r[0]) for r in db.execute('SELECT payload FROM rest_risk_history')] if 'rest_risk_history' in mt.tables(db) else []
    return history + current_panel(db, account, season, d)


def upcoming(d, rows, cards, dates, now):
    result = []
    fit = Model(rows, now.year+int(now.month>=7))
    soon = (date.fromisoformat(pt_day(now.isoformat()))+timedelta(days=1)).isoformat()
    for p in cards:
        today = features(d, p['id'], now, p.get('injury'))
        # The day-to-day offset is fitted on game-day status. Carrying today's tag to a game days out
        # put Zion at 88% for Saturday on a Tuesday rest listing (2026-11-10); the 14-day Rest term stays.
        later = dict(today, terms=[t for t in today['terms'] if t != 'DAY_TO_DAY'])
        for day in dates:
            f = today if day <= soon else later
            night = night_of(d['days'], day, p.get('team'))
            if night != 'other':
                result.append({'id': p['id'], 'name': p['name'], 'date': day, 'night':night,
                               'live': durability.live_rule(p.get('injury')),
                               **fit.predict(dict(f,pid=p['id'],day=day,night=night))})
    return result


def display(ctx, risks, *, roster=None, rosters=None):
    """Single-sit losses use the same daily legal-slot engine as whatif, including cover."""
    from .market import day_lineup
    roster = ctx['roster'] if roster is None else roster
    out = []
    for i, slate in enumerate(ctx['slates']):
        players = [p for p in (rosters or {}).get(slate['date'], roster)
                   if p['id'] not in ctx.get('sits', {}).get(slate['date'], ())]
        base = day_lineup(players, ctx['slates'], ctx['counts'], ctx['now'], i, shrink=ctx['shrink'])
        for r in risks:
            if r['date'] != slate['date'] or r['id'] not in base['starters']:
                continue
            after = day_lineup([p for p in players if p['id'] != r['id']], ctx['slates'], ctx['counts'], ctx['now'], i, shrink=ctx['shrink'])
            loss = max(0, base['points']-after['points'])
            out.append({**r, 'sit_loss': round(loss, 2), 'points_at_risk': round(loss*r['p_sit'], 2)})
    return out


def report(store, ctx, *, now=None):
    now = now or datetime.now(timezone.utc)
    aid, season = store.db.execute('SELECT id,season FROM accounts').fetchone()
    d = data(store.db, aid, season, Path(store.path).parent/'nba-stats/stats.sqlite3')
    rows = [r for r in panel(store.db, aid, season, d) if r.get('settled', now) <= now]
    dates = [s['date'] for s in ctx['slates']+ctx['later']]
    risks = upcoming(d, rows, ctx['roster']+ctx['pool'], dates, now)
    ours = {p['id'] for p in ctx['roster']}
    losses = display(ctx, risks) + display({**ctx, 'slates': ctx['later']}, risks)
    by_key = {(r['id'], r['date']): r for r in losses}
    return {'version': VERSION, 'unproven': True, 'computed_at': now.isoformat(), 'account_id': aid, 'season': season,
            'players': [{**r, **by_key.get((r['id'], r['date']), {}), 'ours': r['id'] in ours} for r in risks],
            'history_loaded': 'rest_risk_history' in mt.tables(store.db),
            'basis': 'Multi-season, weights 0.8 ** season distance; cell 20 and own 8 pseudo-games. Month/status log-odds offsets; no season trend. Unproven, display only.'}


def save(db, result):
    db.executescript('''CREATE TABLE IF NOT EXISTS rest_risk_runs (
        seq INTEGER PRIMARY KEY, computed_at TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS rest_risk_freezes (
        account_id TEXT, season INTEGER, day TEXT, player_id INTEGER, computed_at TEXT, payload TEXT,
        PRIMARY KEY(account_id,season,day,player_id));''')
    for table in ('rest_risk_runs', 'rest_risk_freezes'):
        for action in ('UPDATE', 'DELETE'):
            db.execute(f"CREATE TRIGGER IF NOT EXISTS {table}_no_{action.lower()} BEFORE {action} ON {table} BEGIN SELECT RAISE(ABORT, 'append only'); END")
    db.execute('INSERT INTO rest_risk_runs(computed_at,payload) VALUES (?,?)', (result['computed_at'], json.dumps(result)))
    today = pt_day(result['computed_at'])
    # Freeze on the preceding Pacific day only: today's first tip may already have passed.
    tomorrow = (date.fromisoformat(today)+timedelta(days=1)).isoformat()
    for r in result['players']:
        if r['date'] == tomorrow:
            db.execute('INSERT OR IGNORE INTO rest_risk_freezes VALUES (?,?,?,?,?,?)',
                       (result['account_id'], result['season'], r['date'], r['id'], result['computed_at'], json.dumps(dict(r, version=result.get('version', 'rest-risk-v1')))))
    db.commit()


def metrics(rows):
    if not rows:
        return {'n': 0, 'brier_shadow': None, 'brier_live': None, 'gap': None, 'ci95': None, 'calibration': [], 'brier_ci95': None, 'live_ci95': None}
    gap = lambda rs: sum((r['shadow']-r['played'])**2-(r['live']-r['played'])**2 for r in rs)/len(rs)
    grouped = defaultdict(list)
    for r in rows:
        grouped[r['pid']].append(r)
    ids, rng = sorted(grouped), random.Random(20261110)
    clusters = [(len(grouped[pid]),
                 sum((r['shadow']-r['played'])**2 for r in grouped[pid]),
                 sum((r['live']-r['played'])**2 for r in grouped[pid])) for pid in ids]
    draws, shadow_draws, live_draws = [], [], []
    for _ in range(1000):
        chosen = [rng.choice(clusters) for _ in ids]
        n = sum(c[0] for c in chosen)
        shadow_draws.append(sum(c[1] for c in chosen)/n)
        live_draws.append(sum(c[2] for c in chosen)/n)
        draws.append(shadow_draws[-1]-live_draws[-1])
    draws.sort()
    shadow_draws.sort()
    live_draws.sort()
    calibration = []
    for lo, hi in ((0, .5), (.5, .8), (.8, .95), (.95, 1.01)):
        sample = [r for r in rows if lo <= r['shadow'] < hi]
        if sample:
            calibration.append({'p_play_band': [lo, min(hi, 1)], 'n': len(sample),
                                'predicted': sum(r['shadow'] for r in sample)/len(sample),
                                'realized': sum(r['played'] for r in sample)/len(sample)})
    return {'n': len(rows), 'players': len(ids), 'brier_shadow': sum((r['shadow']-r['played'])**2 for r in rows)/len(rows),
            'brier_live': sum((r['live']-r['played'])**2 for r in rows)/len(rows),
            'gap': gap(rows), 'ci95': [draws[24], draws[974]], 'calibration': calibration,
            'brier_ci95': [shadow_draws[24], shadow_draws[974]],
            'live_ci95': [live_draws[24], live_draws[974]]}


def score(store, now=None):
    now = now or datetime.now(timezone.utc)
    aid, season = store.db.execute('SELECT id,season FROM accounts').fetchone()
    d = data(store.db, aid, season, Path(store.path).parent/'nba-stats/stats.sqlite3')
    rows = [r for r in current_panel(store.db, aid, season, d) if r['settled'] <= now and r['night']=='second']
    replay = [{**r, 'shadow': 1-predict_v1(rows, r['pid'], r, r['captured'])['p_sit']} for r in rows]
    frozen = []
    if 'rest_risk_freezes' in mt.tables(store.db):
        for pid, day, stamp, raw in store.db.execute('SELECT player_id,day,computed_at,payload FROM rest_risk_freezes WHERE account_id=? AND season=?', (aid, season)):
            game = next((g for g in d['lines'].get(pid, []) if pt_day(g['tip'].isoformat()) == day and g['observed'] <= now), None)
            if game and mt.utc(stamp) < game['tip']:
                frozen.append({'pid': pid, 'played': int(not game['dnp'] and game['minutes'] > 0),
                               'shadow': 1-json.loads(raw)['p_sit'], 'live': json.loads(raw)['live']})
    return {'leave_one_season_out': season_score(panel(store.db, aid, season, d)),
            'history_summary': history_summary(store.db),
            'version': VERSION, 'unproven': True, 'legacy_v1_walk_forward': metrics(replay), 'pregame_status_known': sum(r['status'] != 'UNKNOWN' for r in rows), 'prospective': metrics(frozen),
            'basis': 'P(play); negative gaps favor v2. LOSO is retrospective, not a prospective promotion gate. Legacy v1 walk-forward uses current-season second nights only. Frozen predictions retain their original version; no promotion from replay.'}


def text(result):
    if 'leave_one_season_out' in result:
        return json.dumps(result, indent=2)
    lines = [f"{VERSION} · unproven · {result['computed_at']}", result['basis']]
    if not result.get('history_loaded'):
        lines.append('WARNING: multi-season history not imported; current-season evidence only.')
    for r in sorted(result['players'], key=lambda r:(r['date'],r['name'])):
        if r['ours']:
            lines.append(f"{r['date']} {r['name']} ({r.get('night', 'second')}): {r['p_sit']:.1%} sit (non-B2B {r['baseline_p_sit']:.1%}) · {r['reason']}" + ("; omitted: "+'; '.join(r['omitted']) if r['omitted'] else ''))
    return '\n'.join(lines)


def plan_display(ctx, risks, steps):
    """Rest exposure after the displayed plan's exact conditional steps, display only."""
    from .market import day_lineup
    players = list(ctx['roster'])
    cards = {p['id']: p for p in ctx['roster']+ctx['pool']}
    rosters = {}
    plain = 0.0
    for i, slate in enumerate(ctx['slates']):
        for step in steps:
            day = step.get('effective_date') or step.get('date')
            add = (step.get('add') or {}).get('id') if isinstance(step.get('add'), dict) else step.get('add_id')
            drop = (step.get('drop') or {}).get('id') if isinstance(step.get('drop'), dict) else step.get('drop_id')
            if day == slate['date'] and add in cards:
                players = [p for p in players if p['id'] not in (drop, add)] + [cards[add]]
        rosters[slate['date']] = list(players)
        plain += day_lineup(players, ctx['slates'], ctx['counts'], ctx['now'], i, shrink=ctx['shrink'])['points']
    rows = display(ctx, risks, rosters=rosters)
    return {'rows': rows}


def history_summary(db):
    if 'rest_risk_history_summary' not in mt.tables(db):
        return {'warning': 'History not imported; run scripts/rest_risk_history.py on a backup first.'}
    return json.loads(db.execute('SELECT payload FROM rest_risk_history_summary').fetchone()[0])


def season_score(rows):
    """Hold out an entire season; v1 is its original within-season walk-forward estimator."""
    output, combined = [], []
    for season in sorted({r['season'] for r in rows}):
        train = [r for r in rows if r['season'] != season]
        fit = Model(train, season)
        held = sorted([r for r in rows if r['season']==season], key=lambda r:r['day'])
        counts = defaultdict(lambda: [0,0])
        scored, pending = [], []
        previous = None
        for r in held:
            if r['day'] != previous:
                for old in pending:
                    for key in [('league',),('cell',tuple(old['cell'])),('own',old['pid'])]+[('term',t) for t in old['terms']]:
                        counts[key][0] += 1
                        counts[key][1] += 1-old['played']
                pending = []
                previous = r['day']
            # v1 learned second nights only, not the new first-night/non-B2B panel.
            if r['night']=='second':
                pending.append(r)
            if r['night']=='other':
                continue
            def post(key, prior, k):
                n,sat = counts[key]
                return (prior*k+sat)/(k+n)
            cell = post(('cell',tuple(r['cell'])),post(('league',),1-ACTIVE_PLAY,20),20)
            p1 = post(('own',r['pid']),cell,8) if r['night']=='second' else 1-r['live']
            if r['night']=='second':
                for term in r['terms']:
                    if counts['term',term][0]>=10:
                        p1 = max(p1,post(('term',term),cell,20))
            scored.append(dict(pid=r['pid'],played=r['played'],live=r['live'],shadow=1-fit.predict(r)['p_sit'],v1=1-p1,night=r['night']))
        if not scored:
            continue
        output.append(dict(season=season, **comparison(scored)))
        combined.extend(scored)
    return dict(seasons=output,all=comparison(combined),
                by_night={night:metrics([r for r in combined if r['night']==night]) for night in ('first','second')},
                season_trend='omitted: heavy-minute second-night rates are not monotonic across 2022–2025 (9.85%, 11.58%, 9.95%, 10.96%).',
                basis='Entire season held out of v2 fit; later seasons may train earlier folds. v1 uses only earlier second nights in held season, original pseudo-counts and max status terms; first nights use live constant. Same pregame status comparator. 1000 paired player-cluster bootstrap draws.')



def comparison(rows):
    return dict(v2=metrics(rows), v1=metrics([dict(r,shadow=r['v1']) for r in rows]),
                live=metrics([dict(r,shadow=r['live']) for r in rows]),
                v2_minus_v1=metrics([dict(r,live=r['v1']) for r in rows]))
