"""pundit-minutes-v1: pundit calls graded on minutes, weights learned nightly, applied as a fading minutes shift.

Owner, 2026-11-22: "how do we get LLMs to incrementally update our scoring as we go? I am not satisfied with just
pulling the data if it's not being well utilized", then "let's build this in a way that we can make something of
it immediately". The loop:

1. The extractor (an LLM, pundit_watch.py) turns a video into takes: stance, mechanisms, named injured teammate.
2. This module grades every directional call (one per creator, player and Pacific day; hold has no direction) on
   the input it names, minutes per played game, in age bands from a baseline known at the band's start
   (pundit-inputs-decay-v1 rebased: a stale take only counts for what box lines have not shown yet), against
   matched players in the same last-5 and jump cell. Token-free.
3. Each night it learns a minutes edge per (claim group, age band, direction), shrunk toward 0 by K calls, and per
   creator shrunk toward that. An edge below zero counts as zero: a call never moves minutes against itself.
4. Live calls (under LIVE_DAYS old) give each player a minutes shift: his strongest up call's edge at its current
   age minus his strongest down call's. Calls are graded one at a time, so several creators agreeing is not
   summed (whether agreement adds is untested). A teammate_injury call names the teammate; ESPN's feed gives his
   return date, or, for a known player no longer on it, says he is back.

Display: whatif's sanity line, Plan's step checks, the Pundits tab and `courtside pundit-minutes`. Core: autopilot's
minutes read adds the frozen shift (capped) only while the edge gate at the bottom of this module says promoted
(owner 2026-11-22, "Auto, with a tripwire"); no other forecast, lineup, gate or publish path reads it.
The pundit-watch job freezes one run per ET day in `pundit_minutes_runs`; the scorecard grades each frozen shift
on the next 4 days' minutes against the matched baseline (last 5 plus the average fall-back of similar players),
and the gate grades it against the core model's own pregame minutes (docs/pundits.md#pundit-minutes-pundit-minutes-v1).
"""
from __future__ import annotations

from bisect import bisect_right
from collections import defaultdict
from datetime import datetime, time, timedelta, timezone
import json
from zoneinfo import ZoneInfo

VERSION = 'pundit-minutes-v1'
PACIFIC = ZoneInfo('America/Los_Angeles')
DIRECTION = {'add': 1, 'buy': 1, 'stream': 1, 'sell': -1, 'drop': -1}
GROUPS = {'teammate': ('teammate_injury',), 'usage': ('usage_shots',), 'role': ('role_minutes', 'coach_rotation_quote')}
BANDS = ((0, 2), (2, 4), (4, 7))
LIVE_DAYS = BANDS[-1][1]
LOOKBACK_DAYS = 75
K = 20
CREATOR_K = 20
CAP = 3.0
CORE_CAP = 2.0  # The most a promoted shift may move the core model's predicted minutes.
MIN_CONTROLS = 5
L5_EDGES = (0, 8, 12, 16, 20, 24, 28, 32, 36, 48)
JUMP = 4.0
SCORE_DAYS = 4
BORROWED_SOON_DAYS = 14


def _tables(db):
    return {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def init(db):
    with db:
        db.execute('CREATE TABLE IF NOT EXISTS pundit_minutes_runs(day TEXT PRIMARY KEY, captured_at TEXT NOT NULL, '
                   'payload TEXT NOT NULL)')


# -- calls ------------------------------------------------------------------------------------------

def calls(db, now, *, since=None):
    """Directional calls known by now: the earliest usable take per creator, player and Pacific day."""
    from .pundits import usable, utc
    if 'pundit_takes' not in _tables(db):
        return []
    seen, out = set(), []
    rows = db.execute('SELECT payload FROM pundit_takes WHERE published_at<=? ORDER BY published_at, seq',
                      (now.isoformat(),)).fetchall()
    for (raw,) in rows:
        take = json.loads(raw)
        pid = take.get('player_id')
        if take.get('origin') == 'seed' or not pid or not usable(take):
            continue
        at = utc(take['published_at'])
        if utc(take.get('observed_at') or take['published_at']) > now or (since and at < since):
            continue
        key = (take.get('creator'), pid, at.astimezone(PACIFIC).date())
        if key in seen:
            continue
        seen.add(key)
        if take.get('stance') not in DIRECTION:
            continue
        mechanisms = [m for m in take.get('mechanisms') or [] if isinstance(m, dict)]
        ids = {m.get('id') for m in mechanisms}
        groups = [g for g, names in GROUPS.items() if ids & set(names)]
        if not groups:
            continue
        out.append({'creator': take.get('creator'), 'pid': pid, 'name': take.get('player_name'), 'at': at,
                    'team': take.get('team'), 'stance': take['stance'], 'direction': DIRECTION[take['stance']],
                    'groups': groups, 'claims': take.get('claims') or {}, 'reason': take.get('reason'),
                    'teammates': [m['teammate'] for m in mechanisms if m.get('teammate')]})
    return out


# -- grading ----------------------------------------------------------------------------------------

def _played(games):
    return [g for g in games if not g['dnp'] and g['minutes'] > 0]


def pre(games, at):
    """Last-5 minutes and jump from lines observed by `at`; None without 3 played games in 30 days."""
    prior = _played([g for g in games if g['tip'] < at and g['observed'] <= at])
    if sum(g['tip'] >= at - timedelta(days=30) for g in prior) < 3:
        return None
    last5, before = prior[-5:], prior[-15:-5]
    l5 = sum(g['minutes'] for g in last5)/len(last5)
    p10 = sum(g['minutes'] for g in before)/len(before) if len(before) >= 3 else None
    return {'l5': l5, 'jump': None if p10 is None else l5 - p10}


def cell(l5, jump):
    bucket = min(max(bisect_right(L5_EDGES, l5) - 1, 0), len(L5_EDGES) - 2)
    trend = 'unknown' if jump is None else 'down' if jump <= -JUMP else 'up' if jump >= JUMP else 'flat'
    return bucket, trend


def anchor(at, band):
    """The band's start: the Pacific midnight after publication plus band[0] days. A same-day game after the
    take falls into the next band's baseline, never its outcome, so controls can share one anchor per day."""
    day = at.astimezone(PACIFIC).date() + timedelta(days=1 + band[0])
    return datetime.combine(day, time(), PACIFIC).astimezone(timezone.utc)


def change(games, start, end):
    base = pre(games, start)
    if base is None:
        return None
    inside = _played([g for g in games if start < g['tip'] <= end])
    if not inside:
        return None
    return {'cell': cell(base['l5'], base['jump']), 'change': sum(g['minutes'] for g in inside)/len(inside) - base['l5']}


def grade(rows, lines, cutoff):
    """[(call, band, signed excess minutes)] for every band settled by cutoff."""
    controls, out = {}, []
    for row in rows:
        for band in BANDS:
            start = anchor(row['at'], band)
            end = start + timedelta(days=band[1] - band[0])
            if end + timedelta(days=1) > cutoff:
                continue
            own = change(lines.get(row['pid'], []), start, end)
            if own is None:
                continue
            if start not in controls:
                controls[start] = {pid: c for pid, games in lines.items() if (c := change(games, start, end))}
            pool = [c for pid, c in controls[start].items() if pid != row['pid']]
            same = [c['change'] for c in pool if c['cell'] == own['cell']]
            if len(same) < MIN_CONTROLS:
                same = [c['change'] for c in pool if c['cell'][0] == own['cell'][0]]
            if len(same) < MIN_CONTROLS:
                continue
            out.append((row, band, row['direction'] * (own['change'] - sum(same)/len(same))))
    return out


def drift(lines, now, days=30, horizon=None):
    """{cell: mean minutes change over the next `horizon` days from last 5} over every tracked player at each Pacific
    midnight in the last `days` whose horizon has settled by now; plus {bucket: ...} as a fallback. This is the
    fall-back a matched player shows on average: the edge was learned against it, so the shift sits on top of it."""
    horizon = horizon or SCORE_DAYS
    cells, buckets = defaultdict(list), defaultdict(list)
    today = now.astimezone(PACIFIC).date()
    for back in range(horizon + 1, days + horizon + 1):
        start = datetime.combine(today - timedelta(days=back), time(), PACIFIC).astimezone(timezone.utc)
        for games in lines.values():
            c = change(games, start, start + timedelta(days=horizon))
            if c:
                cells[c['cell']].append(c['change'])
                buckets[c['cell'][0]].append(c['change'])
    mean = lambda v: sum(v)/len(v)
    return ({k: mean(v) for k, v in cells.items() if len(v) >= MIN_CONTROLS},
            {k: mean(v) for k, v in buckets.items() if len(v) >= MIN_CONTROLS})


def baseline(games, now, drifts):
    """Last 5 plus the matched fall-back: the minutes we would expect without any pundit call."""
    base = pre(games, now)
    if base is None:
        return None
    key = cell(base['l5'], base['jump'])
    by_cell, by_bucket = drifts
    expect = by_cell.get(key, by_bucket.get(key[0], 0.0))
    prior = None if base['jump'] is None else round(base['l5'] - base['jump'], 1)
    return {'l5': round(base['l5'], 1), 'prior': prior, 'base': round(base['l5'] + expect, 1)}


def learn(graded):
    """{(group, band, direction): {...}} with creator edges inside; edges are shrunk and floored at 0."""
    cells = defaultdict(list)
    for row, band, excess in graded:
        for group in row['groups']:
            cells[(group, band, row['direction'])].append((row['creator'], excess))
    weights = {}
    for key, values in cells.items():
        n, total = len(values), sum(v for _, v in values)
        group_edge = total/(n + K)
        by_creator = defaultdict(list)
        for creator, v in values:
            by_creator[creator].append(v)
        creators = {c: {'n': len(vs), 'mean': round(sum(vs)/len(vs), 2),
                        'edge': round(max(0.0, (sum(vs) + CREATOR_K*group_edge)/(len(vs) + CREATOR_K)), 2)}
                    for c, vs in by_creator.items()}
        weights[key] = {'n': n, 'mean': round(total/n, 2), 'edge': round(max(0.0, group_edge), 2), 'creators': creators}
    return weights


def band_of(age_days):
    return next((b for b in BANDS if b[0] <= age_days < b[1]), None)


def edge(weights, call, band):
    """The call's minutes edge at an age band: its best group's creator edge, else the group edge, else 0."""
    best = 0.0
    for group in call['groups']:
        cell_ = weights.get((group, band, call['direction'])) or {}
        mine = (cell_.get('creators') or {}).get(call['creator'])
        best = max(best, (mine or cell_).get('edge') or 0.0)
    return best


# -- live shift -------------------------------------------------------------------------------------

def _teammate(feed, name, team):
    """The injured teammate a take names, from ESPN's feed: (hit, ambiguous). Same team when known; an exact
    name wins, else a last name within caption-mishearing distance (Halliburton for Haliburton)."""
    from difflib import SequenceMatcher
    from .pundits import normalize
    want = normalize(name)
    last = want.split()[-1] if want else ''
    pool = [(pid, r) for pid, r in feed.items() if team is None or r.get('team') in (None, team)]
    exact = [h for h in pool if normalize(h[1].get('name')) == want]
    if exact:
        return exact[0], False
    near = [h for h in pool if last and normalize(h[1].get('name')).split()[-1:] and
            SequenceMatcher(None, normalize(h[1].get('name')).split()[-1], last).ratio() >= .85]
    if len(near) == 1:
        return near[0], False
    return None, len(near) > 1


def borrowed(call, feed, now, known=None):
    """Each named teammate: still out with ESPN's return date, or a known player no longer on ESPN's report.
    known is the set of normalized player names we have captured; an unknown name is skipped, never 'back'."""
    from .pundits import normalize
    out = []
    for name in call['teammates']:
        hit, ambiguous = _teammate(feed, name, call.get('team'))
        if ambiguous:
            continue
        if hit is None and normalize(name) not in (known or ()):
            continue
        if hit is None:
            out.append({'teammate': name, 'status': 'not on ESPN injury report', 'back': True})
            continue
        mate_id, r = hit
        out.append({'teammate': r.get('name') or name, 'teammate_id': int(mate_id), 'status': r.get('status'),
                    'return_date': r.get('return_date'), 'back': False})
    return out


def live(rows, weights, now, feed=None, known=None):
    """{player id: {'shift', 'calls', 'borrowed', 'name'}} from calls under LIVE_DAYS old; newest per creator."""
    newest = {}
    for row in rows:
        age = (now - row['at']).total_seconds()/86400
        if 0 <= age < LIVE_DAYS:
            key = (row['pid'], row['creator'])
            if key not in newest or row['at'] > newest[key]['at']:
                newest[key] = row
    players = {}
    for row in newest.values():
        age = (now - row['at']).total_seconds()/86400
        band = band_of(age)
        value = row['direction'] * edge(weights, row, band)
        p = players.setdefault(row['pid'], {'name': row['name'], 'shift': 0.0, 'calls': [], 'borrowed': []})
        p['calls'].append({'creator': row['creator'], 'stance': row['stance'], 'age_days': round(age, 1),
                           'groups': row['groups'], 'minutes': round(value, 2), 'claims': row['claims']})
        if feed is not None and row['teammates']:
            for b in borrowed(row, feed, now, known):
                if b['teammate'] not in {x['teammate'] for x in p['borrowed']}:
                    p['borrowed'].append(b)
    for p in players.values():
        up = max((c['minutes'] for c in p['calls'] if c['minutes'] > 0), default=0.0)
        down = min((c['minutes'] for c in p['calls'] if c['minutes'] < 0), default=0.0)
        p['shift'] = round(max(-CAP, min(CAP, up + down)), 2)
        p['calls'].sort(key=lambda c: c['age_days'])
    return players


def known_names(db):
    from .pundits import player_index
    try:
        return set(player_index(db))
    except Exception:  # Missing capture tables: no known names, so no 'back' claims.
        return set()


# -- runs -------------------------------------------------------------------------------------------

def _account(db):
    try:
        rows = db.execute('SELECT id, season FROM accounts').fetchall()
    except Exception:  # No accounts table: nothing to grade.
        return None
    return rows[0] if len(rows) == 1 else None


def build(db, now):
    """Grade, learn and apply as of now from saved tables only."""
    from . import fraud_watch, minutes_trend
    account = _account(db)
    if account is None:
        return {'version': VERSION, 'status': 'no account'}
    lines = {pid: [g for g in games if g['observed'] <= now]
             for pid, games in minutes_trend.box_lines(db, *account).items()}
    rows = calls(db, now, since=now - timedelta(days=LOOKBACK_DAYS))
    cutoff = max((g['observed'] for games in lines.values() for g in games), default=now)
    weights = learn(grade(rows, lines, min(cutoff, now)))
    feed = fraud_watch.latest_feed(db, now)
    players = live(rows, weights, now, feed, known_names(db))
    drifts = drift(lines, now)
    for pid, p in players.items():
        b = baseline(lines.get(pid, []), now, drifts)
        p['l5'], p['prior'], p['base'] = (b['l5'], b['prior'], b['base']) if b else (None, None, None)
        p['forecast'] = round(p['base'] + p['shift'], 1) if b else None
    return {'version': VERSION, 'status': 'ok', 'as_of': now.isoformat(),
            'weights': [{'group': g, 'band': f'{b[0]}-{b[1]}d', 'direction': 'up' if d > 0 else 'down', **w}
                        for (g, b, d), w in sorted(weights.items())],
            'players': {str(pid): p for pid, p in players.items()}}


def run(store, now=None):
    """Freeze one run per ET day (the first wins). Token-free."""
    from .minutes_trend import et_day
    now = now or datetime.now(timezone.utc)
    db = store.db
    init(db)
    day = et_day(now)
    if db.execute('SELECT 1 FROM pundit_minutes_runs WHERE day=?', (day,)).fetchone():
        return {'version': VERSION, 'status': 'already frozen'}
    result = build(db, now)
    if result['status'] != 'ok':
        return result
    with db:
        db.execute('INSERT OR IGNORE INTO pundit_minutes_runs VALUES(?,?,?)', (day, now.isoformat(), json.dumps(result)))
    return {'version': VERSION, 'status': 'ok', 'players': len(result['players']), 'cells': len(result['weights']),
            'gate': settle_gate(db, now)}


def settle_gate(db, now):
    """Every learning-loop signal's gate after the day's freeze (signal_gate.settle); a failure is reported."""
    from . import signal_gate
    try:
        return signal_gate.settle(db, now)
    except Exception as error:  # The freeze is saved either way; the gate retries on the next day's run.
        return {'error': type(error).__name__}


def latest(db, now):
    if 'pundit_minutes_runs' not in _tables(db):
        return None
    row = db.execute('SELECT payload FROM pundit_minutes_runs WHERE captured_at<=? ORDER BY captured_at DESC LIMIT 1',
                     (now.isoformat(),)).fetchone()
    return json.loads(row[0]) if row else None


def _weights(saved):
    out = {}
    for w in saved.get('weights') or []:
        lo, hi = (int(x) for x in w['band'].rstrip('d').split('-'))
        out[(w['group'], (lo, hi), 1 if w['direction'] == 'up' else -1)] = w
    return out


def display(db, now=None):
    """{player id: live shift} from today's learned weights and calls up to now. Saved reads only."""
    from . import fraud_watch
    now = now or datetime.now(timezone.utc)
    saved = latest(db, now)
    if not saved:
        return {}
    rows = calls(db, now, since=now - timedelta(days=LIVE_DAYS))
    feed = fraud_watch.latest_feed(db, now)
    players = live(rows, _weights(saved), now, feed, known_names(db))
    add_position_context(db, players, now, feed=feed)
    return players


def add_position_context(db, players, now, *, feed=None):
    from .position_absences import PositionAbsences

    account = _account(db)
    if not account or not any(p.get('borrowed') for p in players.values()):
        return
    positions = PositionAbsences(db, account[1], now, feed=feed)
    for pid, p in players.items():
        if p.get('borrowed') and (context := positions.line(pid)):
            p['position_context'] = context


def scorecard(db, now):
    """Each frozen shift against the plain last-5 baseline on the next SCORE_DAYS days' played minutes."""
    from . import minutes_trend
    from .pundits import utc
    account = _account(db)
    if account is None or 'pundit_minutes_runs' not in _tables(db):
        return {'version': VERSION, 'status': 'pending', 'rows': 0}
    lines = minutes_trend.box_lines(db, *account)
    rows = []
    for day, captured, raw in db.execute('SELECT day, captured_at, payload FROM pundit_minutes_runs ORDER BY day'):
        at = utc(captured)
        if at + timedelta(days=SCORE_DAYS + 1) > now:
            continue
        rows += score_rows(day, at, json.loads(raw).get('players', {}), lines)
    return score_summary(rows)


def score_rows(day, at, players, lines):
    """Each non-zero frozen shift against the next SCORE_DAYS days' played minutes: errors of the plain last 5,
    the matched baseline (last 5 + fall-back) and the forecast (baseline + shift)."""
    rows = []
    for pid, p in players.items():
        if not p.get('shift') or p.get('base') is None:
            continue
        games = _played([g for g in lines.get(int(pid), []) if at < g['tip'] <= at + timedelta(days=SCORE_DAYS)])
        if not games:
            continue
        actual = sum(g['minutes'] for g in games)/len(games)
        rows.append({'day': day, 'pid': int(pid), 'shift': p['shift'], 'last5': abs(actual - p['l5']),
                     'base': abs(actual - p['base']), 'shifted': abs(actual - p['forecast'])})
    return rows


def score_summary(rows):
    if not rows:
        return {'version': VERSION, 'status': 'pending', 'rows': 0}
    mean = lambda key: round(sum(r[key] for r in rows)/len(rows), 2)
    return {'version': VERSION, 'status': 'ok', 'rows': len(rows), 'players': len({r['pid'] for r in rows}),
            'days': len({r['day'] for r in rows}), 'mae_last5': mean('last5'), 'mae_base': mean('base'),
            'mae_shifted': mean('shifted'), 'gain': round(mean('base') - mean('shifted'), 2)}


# -- text -------------------------------------------------------------------------------------------

def borrowed_text(b):
    if b.get('back'):
        return f"{b['teammate']} back ({b['status']})"
    return f"{b['teammate']} {(b.get('status') or 'out').lower()}" + (f", ESPN return {b['return_date'][5:]}"
                                                                         if b.get('return_date') else '')


def claims_text(claims):
    """The extractor's stated inputs for one call (from 2026-11-22 extractions on), e.g. ' (~28 min, starting)'."""
    claims = claims or {}
    bits = [f"~{claims['expected_minutes']} min" if 'expected_minutes' in claims else None,
            {True: 'starting', False: 'bench'}.get(claims.get('starting')),
            f"till {claims['role_until'][5:]}" if claims.get('role_until') else None]
    bits = [b for b in bits if b]
    return f" ({', '.join(bits)})" if bits else ''


def line(p):
    """One short display line for a player's live shift."""
    if not p:
        return None
    calls_ = ', '.join(f"{c['creator']} {c['stance']} {c['age_days']:.0f}d" + claims_text(c.get('claims'))
                       for c in p['calls'][:3])
    text = f"pundits {p['shift']:+.1f} min ({calls_})"
    if p.get('borrowed'):
        text += ' · take cites ' + '; '.join(borrowed_text(b) for b in p['borrowed'])
        if p.get('position_context'):
            text += ' · ' + p['position_context']
    return text


def borrowed_soon(p, now):
    """A borrowed role whose teammate is back, or whose ESPN return falls within BORROWED_SOON_DAYS."""
    for b in (p or {}).get('borrowed') or []:
        if b.get('back'):
            return True
        if b.get('return_date') and b['return_date'] <= (now + timedelta(days=BORROWED_SOON_DAYS)).date().isoformat():
            return True
    return False


def report(db, now=None):
    now = now or datetime.now(timezone.utc)
    saved = latest(db, now)
    from . import signal_gate
    try:
        loop = signal_gate.status(db, now)['signals']
    except Exception as error:  # Display only: the report still shows weights and shifts.
        loop = [{'name': 'error', 'state': 'unknown', 'evidence': {'error': type(error).__name__}}]
    return {'version': VERSION, 'run': {k: saved.get(k) for k in ('as_of', 'weights')} if saved else None,
            'players': display(db, now), 'scorecard': scorecard(db, now), 'loop': loop}


def text(result):
    out = [f"{VERSION} · shadow, display only · weights from {((result.get('run') or {}).get('as_of') or 'no run yet')[:16]}"]
    for w in (result.get('run') or {}).get('weights') or []:
        top = sorted(w['creators'].items(), key=lambda kv: -kv[1]['n'])[:3]
        out.append(f"  {w['group']:<8} {w['direction']:<4} {w['band']:<5} edge {w['edge']:+.2f} min "
                   f"(raw {w['mean']:+.2f}, n {w['n']})  " + ', '.join(f"{c} {v['edge']:+.2f}/{v['n']}" for c, v in top))
    out.append('live shifts:')
    for pid, p in sorted(result['players'].items(), key=lambda kv: -abs(kv[1]['shift'])):
        if p['shift'] or p.get('borrowed'):
            out.append(f"  {p['name']}: {line(p)}")
    for sig in result.get('loop') or []:
        e = sig.get('evidence') or {}
        state = sig['state'] + (' (owner off)' if sig.get('off') else '')
        if e.get('rule') == 'gate':
            need, gain = e['need'], e.get('gain')
            out.append(f"{sig.get('label', sig['name'])}: {state} · gate {e['rows']}/{need['rows']} rows, "
                       f"{e['players']}/{need['players']} players, {e['days']}/{need['days']} days"
                       + (f" · gain {gain['mean']:+.2f} [{gain['low']:+.2f}, {gain['high']:+.2f}] {sig['unit']}" if gain else ''))
        elif e.get('rule') == 'tripwire':
            out.append(f"{sig.get('label', sig['name'])}: {state} · tripwire {e['rows']}/{e['need']['rows']} rows, "
                       f"mean gain {e['mean']}")
        else:
            out.append(f"{sig.get('label', sig['name'])}: {state} {e}")
    s = result.get('scorecard') or {}
    out.append(f"scorecard: {s.get('status')} · {s.get('rows', 0)} rows" +
               (f" · MAE min: last 5 {s['mae_last5']}, matched baseline {s['mae_base']}, + pundit shift "
                f"{s['mae_shifted']} ({s['gain']:+.2f})" if s.get('rows') else ''))
    return '\n'.join(out)


def snapshot(path, *, timeout=5):
    """An in-memory copy of what this module reads, one short query per table; the store is never held open."""
    import sqlite3
    mem = sqlite3.connect(':memory:')
    src = sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=timeout)
    try:
        def copy(table, sql):
            ddl = src.execute('SELECT sql FROM sqlite_master WHERE name=?', (table,)).fetchone()
            if not ddl:
                return
            rows = src.execute(sql).fetchall()
            mem.execute(ddl[0])
            if rows:
                mem.executemany(f"INSERT INTO {table} VALUES({','.join('?' * len(rows[0]))})", rows)
        mem.execute('CREATE TABLE accounts(id TEXT, season INTEGER)')  # Never the credentials column.
        mem.executemany('INSERT INTO accounts VALUES(?,?)', src.execute('SELECT id, season FROM accounts').fetchall())
        for table in ('breakout_games', 'pundit_takes', 'pundit_minutes_runs', 'breakout_forecasts', 'signal_promotions'):
            copy(table, f'SELECT * FROM {table}')
        from .signal_gate import GATE_START
        copy('minutes_trend_forecasts', "SELECT * FROM minutes_trend_forecasts WHERE captured_at>='"
             + GATE_START.isoformat() + "'")
        for table in ('news_classifications', 'news_scores'):
            copy(table, f'SELECT * FROM {table}')
        copy('pickup_role_cache', "SELECT * FROM pickup_role_cache WHERE kind='depth' AND fetched_at >= '"
             + (datetime.now(timezone.utc) - timedelta(days=2)).isoformat() + "'")
        # Only the autopilot config (the owner's signal switches), never other preferences.
        copy('preferences', "SELECT * FROM preferences WHERE key='autopilot'")
        for table, stamp in (('injury_feed_snapshots', 'observed_at'), ('free_agent_snapshots', 'captured_at'),
                             ('season_replays', 'captured_at')):
            copy(table, f'SELECT * FROM {table} ORDER BY {stamp} DESC LIMIT 1')
    finally:
        src.close()
    return mem


def read_only_report(path=None):
    import os
    from pathlib import Path
    path = path or Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside'))/'courtside.sqlite3'
    mem = snapshot(path)
    try:
        now = datetime.now(timezone.utc)
        result = report(mem, now)
        if not result['run']:  # Before the job's first freeze: learn now, in memory, so the answer is immediate.
            built = build(mem, now)
            if built['status'] == 'ok':
                players = {int(k): v for k, v in built['players'].items()}
                add_position_context(mem, players, now)
                result.update(run={'as_of': built['as_of'], 'weights': built['weights'], 'unfrozen': True},
                              players=players)
        return result
    finally:
        mem.close()


# -- core path (owner, 2026-11-22: "statistical edge is always a component and bring it back into the core model",
# then "Auto, with a tripwire"; signal_gate.py holds the shared gate, tripwire, flips and owner switch) ---------------
#
# pundit-minutes: the frozen shift (capped at CORE_CAP) is added to autopilot's minutes-trend predicted minutes while
# promoted. Its rows are the core model's own pregame freezes (minutes_trend_forecasts) for shifted players:
# |actual - minutes_pred| against |actual - (minutes_pred + shift)| on the game he played.
# borrowed-role: a live pundit call naming an injured teammate who is still out with an ESPN return date. While
# promoted, the week planner prices the role like role-price-v1: from that date at prior / current minutes (floor
# BORROW_FLOOR). Its rows are players whose named teammate has since played: their minutes in up to 5 games after
# his first game back, against current minutes (no price) and current x factor (priced).

def core_rows(db, lines, since, now):
    """Scored core-model rows: minutes-trend pregame freezes of shifted players, captured after since."""
    from .pundits import utc
    if not {'minutes_trend_forecasts', 'pundit_minutes_runs'} <= _tables(db):
        return []
    runs = [(utc(c), json.loads(raw).get('players', {})) for c, raw in
            db.execute('SELECT captured_at, payload FROM pundit_minutes_runs ORDER BY captured_at')]
    out = []
    for pid, event, captured, raw in db.execute('SELECT player_id, event_id, captured_at, payload FROM '
                                                'minutes_trend_forecasts WHERE captured_at>=? AND captured_at<=?',
                                                (since.isoformat(), now.isoformat())):
        at = utc(captured)
        run = next((p for c, p in reversed(runs) if c <= at and at - c < timedelta(hours=36)), None)
        p = (run or {}).get(str(pid))
        f = json.loads(raw)
        if not p or not p.get('shift') or f.get('minutes_pred') is None:
            continue
        game = next((g for g in lines.get(pid, []) if g['event_id'] == event and g['observed'] <= now), None)
        if not game or game['dnp'] or game['minutes'] <= 0:
            continue
        shift, base = max(-CORE_CAP, min(CORE_CAP, p['shift'])), f['minutes_pred']
        out.append({'pid': pid, 'day': f.get('day'), 'at': at, 'shift': shift,
                    'gain': abs(game['minutes'] - base) - abs(game['minutes'] - base - shift)})
    return out


BORROW_FLOOR = 0.5  # autopilot.ROLE_FLOOR: a borrowed role never prices below half its current value.


def borrow_factor(p):
    """prior / current minutes, floored; None when there is no rise to give back."""
    l5, prior = p.get('l5'), p.get('prior')
    if not isinstance(l5, (int, float)) or not isinstance(prior, (int, float)) or l5 <= 0 or prior >= l5:
        return None
    return round(max(BORROW_FLOOR, prior / l5), 3)


def borrowed_rows(db, lines, since, now):
    """One row per (player, named teammate) once the teammate has played again and the player has 2+ games since."""
    from .pundits import utc
    if 'pundit_minutes_runs' not in _tables(db):
        return []
    seen, out = set(), []
    for captured, raw in db.execute('SELECT captured_at, payload FROM pundit_minutes_runs WHERE captured_at>=? AND '
                                    'captured_at<=? ORDER BY captured_at', (since.isoformat(), now.isoformat())):
        at = utc(captured)
        for pid, p in json.loads(raw).get('players', {}).items():
            factor = borrow_factor(p)
            for b in p.get('borrowed') or []:
                key = (pid, b.get('teammate_id'))
                if key in seen or factor is None or b.get('back') or not b.get('teammate_id') or not b.get('return_date'):
                    continue
                mate = _played([g for g in lines.get(int(b['teammate_id']), []) if g['tip'] > at and g['observed'] <= now])
                if not mate:
                    continue
                back = mate[0]['tip']
                after = _played([g for g in lines.get(int(pid), []) if back <= g['tip'] <= back + timedelta(days=10)
                                 and g['observed'] <= now])[:5]
                if len(after) < 2:
                    continue
                seen.add(key)
                actual = sum(g['minutes'] for g in after)/len(after)
                out.append({'pid': int(pid), 'day': at.date().isoformat(), 'teammate': b['teammate'],
                            'gain': abs(actual - p['l5']) - abs(actual - p['l5'] * factor)})
    return out


def _latest_run(db, now):
    if 'pundit_minutes_runs' not in _tables(db):
        return None
    row = db.execute('SELECT captured_at, payload FROM pundit_minutes_runs WHERE captured_at<=? '
                     'ORDER BY captured_at DESC LIMIT 1', (now.isoformat(),)).fetchone()
    if not row or now - datetime.fromisoformat(row[0]) > timedelta(hours=36):
        return None
    return json.loads(row[1])


def borrowed_prices(db, now):
    """What the week planner applies while borrowed-role is enabled, by SQL: {player id: role_price}."""
    from . import signal_gate
    run = _latest_run(db, now) if signal_gate.enabled(db, 'borrowed-role') else None
    out = {}
    for pid, p in ((run or {}).get('players') or {}).items():
        factor = borrow_factor(p)
        dated = sorted((b['return_date'], b['teammate']) for b in p.get('borrowed') or []
                       if not b.get('back') and b.get('return_date'))
        if factor and dated:
            out[int(pid)] = {'from': dated[0][0][:10], 'factor': factor,
                             'why': f"borrowed (pundits): {dated[0][1]} back {dated[0][0][5:10]}"}
    return out


def core_shifts(db, now):
    """What autopilot's minutes read applies while pundit-minutes is enabled, by SQL: {player id: capped shift}.
    The latest daily freeze under 36 hours old: the same frozen shifts the gate scored."""
    from . import signal_gate
    run = _latest_run(db, now) if signal_gate.enabled(db, 'pundit-minutes') else None
    return {int(pid): max(-CORE_CAP, min(CORE_CAP, p['shift']))
            for pid, p in ((run or {}).get('players') or {}).items() if p.get('shift')}


from .signal_gate import Spec  # noqa: E402  (signal_gate imports this module lazily, so no cycle)

SPEC = Spec(name='pundit-minutes', label='Pundit minutes', unit='min',
            target="adds each player's pundit minutes shift (±2) to autopilot's minutes forecast",
            rows=core_rows, min_rows=150, min_players=40, min_days=10, trip_days=14, trip_rows=60)
BORROWED_SPEC = Spec(name='borrowed-role', label='Borrowed roles', unit='min',
                     target='prices a role borrowed from a named injured teammate down from his return date '
                            'in the week planner',
                     rows=borrowed_rows, min_rows=25, min_players=20, min_days=5, trip_days=30, trip_rows=10)
