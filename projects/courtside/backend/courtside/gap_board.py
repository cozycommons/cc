"""gap-board-v1: where ESPN's projection and real play disagree, with the cause. Unproven, display only.

Owner, 2026-11-21: "We need to be second guessing the numbers harder ... we also need to find
opportunities where the numbers don't follow the real behavior. This is the part where pundits are
going to be 100% helpful here."

Each Pacific day the pundit-watch job freezes every active player whose last-five settled form
(market_heat.recent_form, the trade board's window) sits GAP points per game or more from ESPN's
season projection (Radar's and the workbench's saved `public_ppg`), with the cause we can see:
role-v1's saved freeze (minutes now against before, teammate covering), and pundit takes from the
last 14 days. The scorecard asks, 14 days later, how much of each gap the player kept
(research/gap/protocol.json). No forecast, lineup, planner, autopilot, gate, trade or publish path
reads this module or its table.
"""
import json
import random
import statistics
from datetime import datetime, timedelta, timezone

VERSION = 'gap-board-v1'
GAP = 6.0              # FPTS per game between ESPN and last-five form that makes a row.
MIN_FORM_GAMES = 3
MINUTES_BACKED = 3.0   # Minutes change (now vs before, role-v1) in the gap's direction that backs it.
TAKE_DAYS = 14
SCORE_DAYS = 14
MIN_SCORED_GAMES = 2
CLIP = (-1.0, 2.0)     # Retention is winsorized here before averaging (protocol).
UNPROJECTED_FLOOR = 20.0  # Last-five FPTS a game that makes an unprojected player worth a look.
JUDGE = '2027-01-15'
FIRST_FREEZE = '2026-11-22'
LAST_FREEZE = '2026-12-31'


def _tables(db):
    return {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def _preference(db, key):
    if 'preferences' not in _tables(db):
        return None
    row = db.execute('SELECT payload FROM preferences WHERE key=?', (key,)).fetchone()
    return json.loads(row[0]) if row else None


def _account(db):
    rows = db.execute('SELECT id,season FROM accounts').fetchall() if 'accounts' in _tables(db) else []
    return {'id': rows[0][0], 'season': rows[0][1]} if len(rows) == 1 else None


# -- the rule (pure) -------------------------------------------------------------------------------

def espn_projection(card):
    """ESPN's season projection only. A card without one carries a recent-games fallback in public_ppg
    (public_source 'recent7'); comparing that with recent form would be form against itself."""
    source = card.get('public_source')
    return card.get('public_ppg') if source in (None, 'season_projection_average') else None


def players(radar, bench):
    """{id: {name, owner, espn, injury}} from the saved Radar pool and workbench rosters."""
    teams = {t['id']: t.get('name') for t in (bench or {}).get('teams') or []}
    ours = (bench or {}).get('our_team_id')
    found = {}
    for p in (bench or {}).get('players') or []:
        owner = 'ours' if p.get('team_id') == ours else teams.get(p.get('team_id')) or 'rival'
        found[p['id']] = {'name': p['name'], 'owner': owner, 'team_id': p.get('team_id'),
                          'espn': espn_projection(p), 'injury': p.get('injury')}
    for p in (radar or {}).get('available') or []:
        if p.get('on_team') == 0 and p['id'] not in found:
            found[p['id']] = {'name': p['name'], 'owner': 'waivers' if p.get('status') == 'WAIVERS' else 'free agent',
                              'team_id': 0, 'espn': espn_projection(p), 'injury': p.get('injury')}
    return found


def cause(gap, role, takes):
    """What we can see behind a gap: minutes backing it, a teammate's absence, pundits' stated reasons."""
    role = role or {}
    now, before = role.get('minutes'), role.get('prior_minutes')
    change = round(now - before, 1) if isinstance(now, (int, float)) and isinstance(before, (int, float)) else None
    backed = change is not None and (change >= MINUTES_BACKED if gap > 0 else change <= -MINUTES_BACKED)
    return {'minutes_now': now, 'minutes_before': before, 'minutes_change': change,
            'minutes_backed': backed if change is not None else None,
            'role_cause': role.get('cause'), 'covering': role.get('covering') or [],
            'returns': role.get('returns') or {},
            'pundit_explained': bool(takes), 'takes': takes}


def label(row):
    """One short read for display: which number the visible evidence sides with."""
    c, up = row['cause'], row['gap'] > 0
    if c['covering']:
        return 'borrowed role' if up else 'role given back'
    if c['minutes_backed']:
        return 'minutes up' if up else 'minutes down'
    if c['minutes_backed'] is False:
        return 'same minutes, hot' if up else 'same minutes, cold'
    return 'no role read'


def board(found, form, roles, takes, gap=GAP):
    rows = []
    for pid, p in found.items():
        f, espn = form.get(pid), p['espn']
        if (not f or f['games'] < MIN_FORM_GAMES or not isinstance(espn, (int, float))
                or p['injury'] not in ('ACTIVE', 'DAY_TO_DAY', None)):
            continue
        g = round(f['fpts'] - espn, 1)
        if abs(g) < gap:
            continue
        row = {'id': pid, 'name': p['name'], 'owner': p['owner'], 'team_id': p['team_id'], 'injury': p['injury'],
               'espn': round(espn, 1), 'form': f['fpts'], 'form_games': f['games'], 'gap': g,
               'cause': cause(g, roles.get(pid), takes.get(pid, []))}
        row['read'] = label(row)
        rows.append(row)
    return sorted(rows, key=lambda r: -abs(r['gap']))


def unprojected(found, form, roles, takes, floor=UNPROJECTED_FLOOR):
    """Active players ESPN gives no projection while their last-five form is startable. ESPN-ranked
    tools sort them last and autopilot cannot add them (it needs a projection), so they get their own
    display list (owner 2026-11-21, after Mo Bamba and Cam Spencer went to a rival). Not scored."""
    rows = []
    for pid, p in found.items():
        f = form.get(pid)
        if (isinstance(p['espn'], (int, float)) or not f or f['games'] < MIN_FORM_GAMES or f['fpts'] < floor
                or p['injury'] not in ('ACTIVE', 'DAY_TO_DAY', None)):
            continue
        rows.append({'id': pid, 'name': p['name'], 'owner': p['owner'], 'team_id': p['team_id'],
                     'injury': p['injury'], 'form': f['fpts'], 'form_games': f['games'],
                     'cause': cause(1.0, roles.get(pid), takes.get(pid, []))})
    return sorted(rows, key=lambda r: -r['form'])


def retention(espn, form, realized):
    return min(max((realized - espn) / (form - espn), CLIP[0]), CLIP[1])


# -- inputs ----------------------------------------------------------------------------------------

def pundit_takes(db, now):
    """{player id: [{creator, stance, mechanisms, reason}]}: usable points-league takes, last 14 days."""
    from . import pundit_sentiment, pundits
    since = now - timedelta(days=TAKE_DAYS)
    found = {}
    for t in pundit_sentiment.resolve_for_display(db, pundits.takes(db, as_of=now)):
        if (not t.get('player_id') or not pundits.usable(t) or pundit_sentiment.category_only(t)
                or t.get('origin') == 'seed' or not since < pundits.utc(t['published_at']) <= now):
            continue
        found.setdefault(t['player_id'], []).append(
            {'creator': t['creator'], 'stance': t['stance'], 'published_at': t['published_at'],
             'mechanisms': [pundits.mechanism_key(m) for m in t.get('mechanisms') or []],
             'reason': (t.get('reason') or '')[:160]})
    return found


def build(db, now):
    from . import fraud_watch, market_heat, role
    account = _account(db)
    if not account:
        return {'version': VERSION, 'status': 'unavailable', 'reason': 'no single account'}
    scoring = fraud_watch.league_scoring(db, account['id'], account['season'])
    if not scoring:
        return {'version': VERSION, 'status': 'unavailable', 'reason': 'league scoring not saved yet'}
    radar = _preference(db, f"radar:{account['id']}:{account['season']}")
    bench = _preference(db, f"workbench:{account['id']}:{account['season']}")
    found = players(radar, bench)
    form = market_heat.recent_form(db, account, now, scoring)
    roles, takes = role.display(db, now), pundit_takes(db, now)
    rows = board(found, form, roles, takes)
    return {'version': VERSION, 'status': 'ok', 'as_of': now.isoformat(), 'gap': GAP,
            'radar_as_of': (radar or {}).get('as_of'), 'workbench_as_of': (bench or {}).get('captured_at'),
            'checked': len(found), 'rows': rows,
            # Display only, outside the preregistered scorecard (which reads 'rows').
            'unprojected': unprojected(found, form, roles, takes)}


# -- daily freeze and prospective score ------------------------------------------------------------

def init(db):
    db.execute('CREATE TABLE IF NOT EXISTS gap_runs (day TEXT PRIMARY KEY, captured_at TEXT, payload TEXT)')
    for action in ('UPDATE', 'DELETE'):
        db.execute(f"CREATE TRIGGER IF NOT EXISTS gap_runs_no_{action} BEFORE {action} ON gap_runs "
                   "BEGIN SELECT RAISE(ABORT,'append only'); END")


def run(store, now=None):
    """Freeze today's board once per ET day (the first run wins). Token-free."""
    from .minutes_trend import et_day
    now = now or datetime.now(timezone.utc)
    db = store.db
    init(db)
    day = et_day(now)
    if db.execute('SELECT 1 FROM gap_runs WHERE day=?', (day,)).fetchone():
        return {'version': VERSION, 'status': 'already frozen'}
    result = build(db, now)
    if result['status'] != 'ok':
        return result
    with db:
        db.execute('INSERT OR IGNORE INTO gap_runs VALUES(?,?,?)', (day, now.isoformat(), json.dumps(result)))
    return {'version': VERSION, 'status': 'ok', 'frozen': len(result['rows']),
            'explained': sum(r['cause']['pundit_explained'] for r in result['rows'])}


def _bootstrap_diff(a, b, draws=999, seed=1121):
    """Player-clustered bootstrap of mean(a) - mean(b); a and b are {player: [retention]}."""
    rng = random.Random(seed)
    ka, kb = sorted(a), sorted(b)

    def mean(groups, keys):
        values = [v for k in keys for v in groups[k]]
        return statistics.fmean(values)
    point = mean(a, ka) - mean(b, kb)
    diffs = sorted(mean(a, rng.choices(ka, k=len(ka))) - mean(b, rng.choices(kb, k=len(kb)))
                   for _ in range(draws))
    return {'diff': round(point, 3), 'low': round(diffs[int(.025*draws)], 3), 'high': round(diffs[int(.975*draws)], 3),
            'p_one_sided': round(sum(d <= 0 for d in diffs) / draws, 3)}


def scorecard(db, now):
    """Freezes whose 14 days are over: how much of each gap the player kept, split as preregistered."""
    from . import fraud_watch, market_heat
    from .minutes_trend import et_day
    if 'gap_runs' not in _tables(db):
        return {'version': VERSION, 'status': 'pending', 'scored_days': 0, 'judge_on': JUDGE}
    account = _account(db)
    scoring = fraud_watch.league_scoring(db, account['id'], account['season']) if account else None
    if not scoring:
        return {'version': VERSION, 'status': 'unavailable', 'scored_days': 0, 'judge_on': JUDGE}
    groups = {k: {} for k in ('explained', 'unexplained', 'backed', 'flat', 'form_high', 'espn_high',
                              'free_agent', 'rostered', 'borrowed')}
    days, rows, followed = 0, 0, 0
    # 2026-11-21's freeze read recent-games fallbacks as ESPN projections; the protocol counts from 11-22.
    for day, captured, raw in db.execute('SELECT day,captured_at,payload FROM gap_runs WHERE day>=? AND day<=? '
                                         'ORDER BY day', (FIRST_FREEZE, LAST_FREEZE)):
        start = datetime.fromisoformat(captured)
        end = start + timedelta(days=SCORE_DAYS)
        if now < end or et_day(now) <= et_day(end):
            continue
        days += 1
        games = market_heat.settled_games(db, account, start, end, now, scoring)
        for r in json.loads(raw)['rows']:
            got = [p for _, p in games.get(r['id'], [])]
            if len(got) < MIN_SCORED_GAMES:
                continue
            realized = statistics.fmean(got)
            kept = retention(r['espn'], r['form'], realized)
            rows += 1
            followed += abs(realized - r['form']) < abs(realized - r['espn'])
            c = r['cause']
            keys = ['explained' if c['pundit_explained'] else 'unexplained',
                    'form_high' if r['gap'] > 0 else 'espn_high',
                    'free_agent' if r['team_id'] == 0 else 'rostered']
            if c['minutes_backed'] is not None:
                keys.append('backed' if c['minutes_backed'] else 'flat')
            if c['covering']:
                keys.append('borrowed')
            for k in keys:
                groups[k].setdefault(r['id'], []).append(kept)
    summary = {k: {'players': len(v), 'rows': sum(map(len, v.values())),
                   'retention': round(statistics.fmean(x for xs in v.values() for x in xs), 3) if v else None}
               for k, v in groups.items()}
    tests = {}
    for name, (a, b) in {'H1_pundit': ('explained', 'unexplained'), 'H2_minutes': ('backed', 'flat')}.items():
        enough = min(len(groups[a]), len(groups[b])) >= 20
        tests[name] = _bootstrap_diff(groups[a], groups[b]) if enough else {'status': 'too few players (need 20 each)'}
    return {'version': VERSION, 'status': 'descriptive only' if days else 'pending', 'scored_days': days,
            'rows': rows, 'followed_form': round(followed / rows, 3) if rows else None,
            'groups': summary, 'tests': tests, 'judge_on': JUDGE}


# -- display ---------------------------------------------------------------------------------------

SECTIONS = (('Free agents ESPN undersells', lambda r: r['team_id'] == 0 and r['gap'] > 0),
            ('Free agents ESPN oversells', lambda r: r['team_id'] == 0 and r['gap'] < 0),
            ('Rivals running hot (they may sell high)', lambda r: r['team_id'] not in (0,) and r['owner'] != 'ours' and r['gap'] > 0),
            ('Rivals running cold', lambda r: r['team_id'] not in (0,) and r['owner'] != 'ours' and r['gap'] < 0),
            ('Ours', lambda r: r['owner'] == 'ours'))


def text(result, per=8):
    if result.get('status') != 'ok':
        return f"gap board: {result.get('status')} {result.get('reason') or ''}".strip()
    lines = [f"Gap board · ESPN projection vs last-5 form, gaps ≥ {result['gap']:.0f}/g · unproven, display only",
             f"radar {str(result.get('radar_as_of'))[:16]} · rosters {str(result.get('workbench_as_of'))[:16]}"]
    open_rows = [r for r in result.get('unprojected') or [] if r['owner'] != 'ours'][:per]
    if open_rows:
        lines.append(f"\nNo ESPN projection, last 5 ≥ {UNPROJECTED_FLOOR:.0f}/g (ESPN-ranked lists sort these last)")
        for r in open_rows:
            c = r['cause']
            mins = (f"{c['minutes_now']:.0f} min vs {c['minutes_before']:.0f}" if c['minutes_change'] is not None
                    else 'minutes unknown')
            lines.append(f"  {r['name'][:22]:22} {r['owner'][:18]:18} last {r['form_games']} {r['form']:4.1f} · {mins}")
            for t in c['takes'][:1]:
                lines.append(f"         {t['creator'][:16]} · {t['stance']}: {t['reason'][:100]}")
    for title, keep in SECTIONS:
        rows = [r for r in result['rows'] if keep(r)][:per]
        if not rows:
            continue
        lines.append(f"\n{title}")
        for r in rows:
            c = r['cause']
            mins = (f"{c['minutes_now']:.0f} min vs {c['minutes_before']:.0f}" if c['minutes_change'] is not None
                    else 'minutes unknown')
            owner = '' if r['team_id'] == 0 or r['owner'] == 'ours' else f" · {r['owner'][:18]}"
            lines.append(f"  {r['gap']:+5.1f}  {r['name'][:22]:22} ESPN {r['espn']:4.1f} → last {r['form_games']} "
                         f"{r['form']:4.1f} · {mins} · {r['read']}{owner}")
            if c['covering']:
                back = ', '.join(f"{n} back {d or '?'}" for n, d in c['returns'].items()) or ', '.join(c['covering'])
                lines.append(f"         covering: {back}")
            for t in c['takes'][:2]:
                lines.append(f"         {t['creator'][:16]} · {t['stance']}: {t['reason'][:100]}")
    return '\n'.join(lines)


def score_text(card):
    if card['status'] in ('pending', 'unavailable'):
        return f"gap-board-v1 scorecard: {card['status']} · judge {card['judge_on']}"
    lines = [f"gap-board-v1 scorecard · {card['scored_days']} freezes, {card['rows']} rows · "
             f"followed form {card['followed_form']:.0%} · judge {card['judge_on']}"]
    for k, g in card['groups'].items():
        if g['rows']:
            lines.append(f"  {k:12} kept {g['retention']:+.2f} of the gap · {g['players']} players, {g['rows']} rows")
    for k, t in card['tests'].items():
        lines.append(f"  {k}: " + (t.get('status') or f"diff {t['diff']:+.2f} [{t['low']:+.2f}, {t['high']:+.2f}] "
                                                  f"p={t['p_one_sided']}"))
    return '\n'.join(lines)


# -- read-only CLI ---------------------------------------------------------------------------------

def snapshot(path, *, timeout=5):
    """An in-memory copy of what this module reads, one short query per table; the store is never held open."""
    import sqlite3
    mem = sqlite3.connect(':memory:')
    src = sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=timeout)
    try:
        def copy(table, sql, args=()):
            ddl = src.execute('SELECT sql FROM sqlite_master WHERE name=?', (table,)).fetchone()
            if not ddl:
                return
            rows = src.execute(sql, args).fetchall()
            mem.execute(ddl[0])
            if rows:
                mem.executemany(f"INSERT INTO {table} VALUES({','.join('?' * len(rows[0]))})", rows)
        for table in ('accounts', 'breakout_games', 'pundit_takes', 'gap_runs'):
            copy(table, f'SELECT * FROM {table}')
        copy('breakout_forecasts', 'SELECT * FROM breakout_forecasts ORDER BY tipoff DESC LIMIT 1')
        copy('role_runs', 'SELECT * FROM role_runs ORDER BY captured_at DESC LIMIT 1')
        copy('free_agent_snapshots', 'SELECT * FROM free_agent_snapshots ORDER BY captured_at DESC LIMIT 1')
        account = _account(mem)
        if account:
            keys = [f"{k}:{account['id']}:{account['season']}" for k in ('radar', 'workbench')]
            copy('preferences', 'SELECT * FROM preferences WHERE key IN (?,?)', keys)
    finally:
        src.close()
    return mem


def read_only_report(score=False, path=None):
    import os
    from pathlib import Path
    path = path or Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside'))/'courtside.sqlite3'
    mem = snapshot(path)
    try:
        now = datetime.now(timezone.utc)
        return scorecard(mem, now) if score else build(mem, now)
    finally:
        mem.close()
