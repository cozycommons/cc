"""role-v1: what a player's role is and whether it is growing. Unproven, private, display only.

Role is read from box lines: start share, minutes and a usage proxy over the last 5 played games
against the 10 before them. Growth is a minutes change with a cause: back from his own absence,
covering for a teammate who is out (fraud watch's borrowed-role evidence and teammate-out-v1's saved
run, read by SQL) or a rotation change. The pure rule (classify, cause) is the one the offline
backtest in research/role/ scored. No forecast, lineup, autopilot, gate or publish path reads this
module or its table (docs/role.md).
"""
import json
from datetime import datetime, timedelta, timezone

VERSION = 'role-v1'
RECENT = 5           # Last played games behind the current role.
PRIOR = 10           # Played games before them: the role he had.
MIN_PRIOR = 5
GAIN = 4.0           # Minutes change that counts, fraud watch's ROLE_GAIN.
FLOOR = 15.0         # A role under this many minutes is not one a fantasy start uses.
RETURN_GAP = 3       # Consecutive missed team games that make a ramp "back from absence".
STARTER, BENCH = .8, .2
TIERS = ((30, 'core'), (20, 'rotation'), (12, 'fringe'), (0, 'deep bench'))
USAGE_FTA = .44      # Free-throw trips per possession, the usual usage-rate weight.
SCORE_DAYS = 14
JUDGE = '2027-01-15'


# -- the rule (pure; the backtest imports it) ------------------------------------------------------

def _played(g):
    return not g.get('dnp') and (g.get('minutes') or 0) > 0


def shape(games):
    """Mean minutes, start share and usage per 36 of played games; None without any."""
    if not games:
        return None
    minutes = sum(g['minutes'] for g in games)
    known = [g['starter'] for g in games if g.get('starter') is not None]
    plays = sum((g.get('fga') or 0) + USAGE_FTA*(g.get('fta') or 0) + (g.get('tov') or 0) for g in games)
    return {'games': len(games), 'minutes': round(minutes/len(games), 1),
            'start_share': round(sum(known)/len(known), 2) if known else None,
            'usage36': round(36*plays/minutes, 1) if minutes else None}


def role_label(now):
    share = now['start_share']
    start = 'unknown' if share is None else 'starter' if share >= STARTER else 'bench' if share <= BENCH \
        else 'spot starter'
    tier = next(name for floor, name in TIERS if now['minutes'] >= floor)
    return f'{start}, {tier}'


def classify(lines):
    """lines: chronological games for his current team, absent team games as dnp rows.

    Each line has dnp, minutes, starter (bool or None), fga, fta and tov.
    """
    played = [i for i, g in enumerate(lines) if _played(g)]
    trailing = len(lines) - 1 - played[-1] if played else len(lines)
    if len(played) < RECENT + MIN_PRIOR:
        now = shape([lines[i] for i in played[-RECENT:]])
        return {'version': VERSION, 'status': 'thin', 'played': len(played), 'out_now': trailing,
                'team_games': len(lines) - played[0] if played else 0,
                'role': role_label(now) if now else None, 'now': now}
    recent = [lines[i] for i in played[-RECENT:]]
    prior = [lines[i] for i in played[-RECENT-PRIOR:-RECENT]]
    now, before = shape(recent), shape(prior)
    gain = round(now['minutes'] - before['minutes'], 1)
    trend = 'growing' if gain >= GAIN and now['minutes'] >= FLOOR else \
        'shrinking' if gain <= -GAIN and before['minutes'] >= FLOOR else 'steady'
    longest = _missed_run(lines, played)
    return {'version': VERSION, 'status': 'ok', 'played': len(played), 'role': role_label(now),
            'trend': trend, 'minutes_gain': gain, 'now': now, 'before': before,
            'missed_run': longest, 'returning': longest >= RETURN_GAP, 'out_now': trailing}


def _missed_run(lines, played):
    """Longest run of absent team games between his played games inside the role windows."""
    run = longest = 0
    for g in lines[played[max(0, len(played)-RECENT-PRIOR)]:played[-1]+1]:
        run = 0 if _played(g) else run + 1
        longest = max(longest, run)
    return longest


def cause(row, teammates_out):
    """Why a growing role grew: 'return' > 'teammate out' > 'rotation'; None unless growing."""
    if row.get('trend') != 'growing':
        return None
    return 'return' if row['returning'] else 'teammate out' if teammates_out else 'rotation'


# -- role-v1.1: a trajectory from as few as 3 played games (owner, 2026-11-15) ---------------------
# "our plan should evaluate new players better even with just 7 games because we want to know their
# growing or shrinking role better or trajectory". Constants are fixed in research/role/protocol-v1.1.json
# before any scoring; changing one is a new variant (docs/experiments.md).
V11 = 'role-v1.1'
MIN_TRAJECTORY = 3     # Played games before any trajectory.
PRIOR_WEIGHT = 3       # Last season's minutes count as this many games of the established role.
RECENT_SHRINK = 3      # The recent mean is shrunk toward the established role with this many games.
GAME_SD = 6.0          # Game-to-game minutes spread of one player.
SEASON_SD = 4.0        # How far a player's role moves between seasons.
Z90 = 1.645
PRIOR_MIN_GAMES = 10   # role_prior.json keeps players with 10+ played games last season.


def _phi(x):
    from math import erf, sqrt
    return .5 * (1 + erf(x / sqrt(2)))


def trajectory(lines, prior=None):
    """Recent minutes against his established role, with a 90% band and a label.

    lines: classify()'s chronological rows. prior: last season's {'minutes', 'games'} or None.
    Established = earlier played games this season (up to PRIOR) plus last season's minutes weighted as
    PRIOR_WEIGHT games. predicted = established + λ(recent − established), λ = n/(n + RECENT_SHRINK): the
    next-two-weeks minutes per played game the preregistered check scores. Labels: growing (gain ≥ +4,
    band above 0, recent ≥ 15), shrinking (gain ≤ −4, band below 0, established ≥ 15), steady (|gain| < 4),
    otherwise unclear. p_shrink is P(true gain ≤ −4) under the band, what a planner prices.
    """
    played = [g for g in lines if _played(g)]
    n = len(played)
    if n < MIN_TRAJECTORY:
        return {'version': V11, 'label': 'unclear', 'reason': f'{n} played games', 'played': n, 'p_shrink': .5}
    recent, earlier = played[-RECENT:], played[:-RECENT][-PRIOR:]
    now = sum(g['minutes'] for g in recent) / len(recent)
    last = prior.get('minutes') if prior and (prior.get('games') or 0) >= PRIOR_MIN_GAMES else None
    weight = PRIOR_WEIGHT if last is not None else 0
    if not earlier and last is None:
        return {'version': V11, 'label': 'unclear', 'reason': 'no earlier games or last season', 'played': n,
                'now': round(now, 1), 'predicted': round(now, 1), 'p_shrink': .5}
    mass = len(earlier) + weight
    established = (sum(g['minutes'] for g in earlier) + weight * (last or 0)) / mass
    var = GAME_SD**2 / len(recent) + GAME_SD**2 / mass + (weight / mass)**2 * SEASON_SD**2
    se = var ** .5
    gain = now - established
    low, high = gain - Z90 * se, gain + Z90 * se
    label = ('growing' if gain >= GAIN and low > 0 and now >= FLOOR else
             'shrinking' if gain <= -GAIN and high < 0 and established >= FLOOR else
             'steady' if abs(gain) < GAIN else 'unclear')
    lam = len(recent) / (len(recent) + RECENT_SHRINK)
    return {'version': V11, 'label': label, 'played': n, 'now': round(now, 1),
            'established': round(established, 1), 'gain': round(gain, 1), 'band': [round(low, 1), round(high, 1)],
            'predicted': round(established + lam * gain, 1), 'p_shrink': round(_phi((-GAIN - gain) / se), 3),
            'prior_minutes': last, 'earlier_games': len(earlier),
            'returning': _missed_run(lines, [i for i, g in enumerate(lines) if _played(g)]) >= RETURN_GAP}


def trajectory_cause(t, teammates_out):
    """role-v1's precedence for a rising trajectory (growing, or unclear with gain ≥ +4); None otherwise."""
    if not (t.get('label') == 'growing' or t.get('label') == 'unclear' and (t.get('gain') or 0) >= GAIN):
        return None
    return 'return' if t.get('returning') else 'teammate out' if teammates_out else 'rotation'


def trajectory_text(t, covering=()):
    """'24→29 min vs 26 established (last season 24) · steady, band −4..+10'; display only."""
    if 'gain' not in t:
        return f"trajectory unclear ({t.get('reason')})"
    basis = f"last season {t['prior_minutes']:.0f}" if t.get('prior_minutes') is not None else 'no last season'
    text = (f"{t['established']:.0f}→{t['now']:.0f} min ({basis}, {t['earlier_games']} earlier games)"
            f" · {t['label']}, band {t['band'][0]:+.0f}..{t['band'][1]:+.0f} · next 2 wks ~{t['predicted']:.0f}")
    if t.get('cause'):
        text += f" ({t['cause']}"
        if t['cause'] == 'teammate out' and covering:
            text += ': ' + ', '.join(c['name'] + (f" back {c['return_date']}" if c.get('return_date') else '')
                                     for c in covering[:2])
        text += ')'
    return text


def prior_minutes():
    """role_prior.json (scripts/role_prior.py): {athlete id: {'minutes', 'games', 'start_share'}}, last season."""
    from pathlib import Path
    raw = json.loads((Path(__file__).with_name('role_prior.json')).read_text())
    return {int(pid): dict(zip(raw['fields'], row)) for pid, row in raw['players'].items()}


def line(name, row):
    """One plain line: role, trend with minutes, cause. Display only."""
    if not row:
        return f'{name}: role unknown (no box lines)'
    shadow = f" · Vacated minutes (unproven): {row['vacated']}" if row.get('vacated') else ''
    if row.get('status') not in ('ok', 'thin'):
        return f'{name}: role unknown (no box lines)' + shadow
    position = f" · {row['position_context']}" if row.get('position_context') else ''
    position += shadow
    if row['status'] == 'thin':
        now = row.get('now')
        return (f"{name}: {row['role'] or 'no played games'}"
                + (f" · {now['minutes']:.0f} min" if now else '')
                + (f" · {row['played']} played games" if row['played'] == row['team_games'] else
                   f" · played {row['played']} of {row['team_games']} team games")
                + (f" · {trajectory_text(row['trajectory'], row.get('covering') or ())} (role-v1.1)"
                   if row.get('trajectory') else ', too few for a trend')
                + (f" · missed his last {row['out_now']}" if row.get('out_now') else '') + position)
    now, before = row['now'], row['before']
    text = (f"{name}: {row['role']} · {before['minutes']:.0f}→{now['minutes']:.0f} min"
            f" · starts {_pct(before['start_share'])}→{_pct(now['start_share'])}"
            f" · usage {_num(before['usage36'])}→{_num(now['usage36'])}/36 · {row['trend']}")
    if row.get('cause'):
        text += f" ({row['cause']}"
        covering = row.get('covering') or []
        if row['cause'] == 'teammate out' and covering:
            text += ': ' + ', '.join(c['name'] + (f" back {c['return_date']}" if c.get('return_date') else '')
                                     for c in covering[:2])
        text += ')'
    if row.get('out_now'):
        text += f" · missed his last {row['out_now']}"
    return text + position


def _pct(x):
    return '?' if x is None else f'{x:.0%}'


def _num(x):
    return '?' if x is None else f'{x:.0f}'


# role-growth-v1 (research/role/results-2026-11-14.json, pooled 2002-2025, next 14 days): FPTS per team
# game against matched steady players, vs the season average and vs the last 5 games. Reused splits
# (box-history 2002-2025 look 1, box-form 2026 look 4); descriptive, not a price.
HISTORY = {'growing': (2.1, -2.3), 'rotation': (0.6, -3.7), 'teammate out': (1.9, -3.0),
           'return': (3.8, 0.4), 'shrinking': (-2.1, 2.0)}


def history_note(row):
    key = row.get('cause') or row.get('trend')
    if key not in HISTORY:
        return None
    season, form = HISTORY[key]
    return f'history {season:+.1f}/g vs season avg, {form:+.1f} vs last 5 (2 wks)'


# -- live: saved box lines, read only --------------------------------------------------------------

def _tables(db):
    return {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def covering(db):
    """Teammates out that a player's minutes may be borrowed from: {player_id: [{name, return_date}]}.

    fraud watch's newest daily borrowed-role evidence and teammate-out-v1's newest saved run, by SQL.
    """
    found = {}
    names = _tables(db)
    if 'fraud_watch_freezes' in names:
        day = db.execute('SELECT MAX(day) FROM fraud_watch_freezes').fetchone()[0]
        for pid, raw in db.execute('SELECT player_id,payload FROM fraud_watch_freezes WHERE day=?', (day,)):
            flag = (json.loads(raw).get('flags') or {}).get('borrowed_role') or {}
            for t in (flag.get('evidence') or {}).get('teammates') or []:
                found.setdefault(pid, {})[t.get('name') or str(t.get('id'))] = t.get('return_date')
    if 'teammate_out_runs' in names:
        row = db.execute('SELECT payload FROM teammate_out_runs ORDER BY captured_at DESC LIMIT 1').fetchone()
        for p in json.loads(row[0])['players'] if row else []:
            found.setdefault(p['id'], {}).setdefault(p['star'], p.get('return_date'))
    return {pid: [{'name': n, 'return_date': d} for n, d in out.items()] for pid, out in found.items()}


class Live:
    """Box lines, team context, scoring and teammates out, as of now."""

    def __init__(self, db, account_id, season, now):
        from . import fraud_watch, minutes_trend as mt
        self.now, self.mt = now, mt
        self.lines = {pid: [g for g in gs if g['tip'] < now and g['observed'] <= now]
                      for pid, gs in mt.box_lines(db, account_id, season).items()}
        self.context = mt.team_context(db, account_id, season, self.lines)
        self.scoring = fraud_watch.league_scoring(db, account_id, season)
        self.covering = covering(db)
        self.priors = prior_minutes()

    def games(self, pid):
        """His lines this season with absent team games as dnp rows, in classify()'s shape."""
        rows = self.mt.with_absences(self.lines, pid, self.now + timedelta(days=1), self.now, self.context)
        return [{**g, 'tov': (g.get('stats') or {}).get(11, 0),
                 'fpts': self.mt.points(g['stats'], self.scoring) if _played(g) and self.scoring else None}
                for g in rows]

    def team(self, pid):
        return self.mt.team_at(self.context[0].get(pid, []), self.now)

    def evaluate(self, pid):
        games = self.games(pid)
        row = classify(games)
        out = self.covering.get(pid, [])
        row['cause'] = cause(row, out) if row['status'] == 'ok' else None
        row['covering'] = out
        if row['status'] in ('ok', 'thin'):
            t = trajectory(games, self.priors.get(pid))
            t['cause'] = trajectory_cause(t, out)
            row['trajectory'] = t
        return row, games


def add_position_context(row, pid, positions):
    if row.get('cause') == 'teammate out' or (row.get('trajectory') or {}).get('cause') == 'teammate out':
        context = positions.line(pid)
        if context:
            row['position_context'] = context


def baselines(games):
    """Season average and last-5 FPTS per played game times the as-of play rate (g+4)/(G+5)."""
    played = [g for g in games if _played(g) and g.get('fpts') is not None]
    if not played:
        return None, None
    first = next(i for i, g in enumerate(games) if _played(g))
    rate = (len(played) + 4) / (len(games) - first + 5)
    season = sum(g['fpts'] for g in played) / len(played) * rate
    form = sum(g['fpts'] for g in played[-RECENT:]) / len(played[-RECENT:]) * rate
    return round(season, 2), round(form, 2)


def _account(db):
    accounts = db.execute('SELECT id,season FROM accounts').fetchall()
    return accounts[0] if len(accounts) == 1 else None


def subjects(store, now):
    """Cards a name can match: saved league rosters, Radar's pool and minutes-trend captures."""
    from . import fraud_watch, tags
    account = _account(store.db)
    saved = (tags._preference(store.db, f'radar:{account[0]}:{account[1]}') if account else None) or {}
    cards = {c['id']: {'id': c['id'], 'name': c['name']}
             for c in (saved.get('roster_review') or []) + (saved.get('available') or [])}
    if account:
        if 'season_replays' in _tables(store.db):
            capture = store.db.execute('SELECT payload FROM season_replays WHERE account_id=? AND season=? '
                                       'AND captured_at<=? ORDER BY captured_at DESC LIMIT 1',
                                       (*account, now.isoformat())).fetchone()
            for team in json.loads(capture[0]).get('teams', []) if capture else []:
                for player in team.get('players', []):
                    if player.get('name'):
                        cards.setdefault(player['id'], {'id': player['id'], 'name': player['name']})
        for pid, r in fraud_watch.roles(store.db, *account, now).items():
            if r.get('name'):
                cards.setdefault(pid, {'id': pid, 'name': r['name']})
    return saved, list(cards.values())


def report(store, names=(), now=None):
    """role-v1 rows for the named players, or our roster. Read only."""
    from . import vacated
    from .position_absences import PositionAbsences
    from .whatif import find
    now = now or datetime.now(timezone.utc)
    account = _account(store.db)
    if not account:
        return {'version': VERSION, 'status': 'unavailable', 'reason': 'One connected account is required.', 'players': []}
    saved, cards = subjects(store, now)
    targets = [find(cards, n) for n in names] if names else \
        [{'id': c['id'], 'name': c['name']} for c in saved.get('roster_review') or []]
    live = Live(store.db, *account, now)
    positions = PositionAbsences(store.db, account[1], now)
    attribution = vacated.Live(store.db, account[1], now)
    rows = []
    for card in targets:
        row, _ = live.evaluate(card['id'])
        add_position_context(row, card['id'], positions)
        row['vacated'] = vacated.line(attribution.evaluate(card['id']))
        rows.append({'id': card['id'], 'name': card['name'], **row, 'history': history_note(row)})
    return {'version': VERSION, 'status': 'ok', 'as_of': now.isoformat(), 'unproven': True, 'read_only': True,
            'players': rows, 'scorecard': scorecard(store.db, now)}


def read_only_report(names=(), path=None):
    import os
    import sqlite3
    from pathlib import Path
    from types import SimpleNamespace
    path = path or Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside'))/'courtside.sqlite3'
    with sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=30) as db:
        return report(SimpleNamespace(db=db), names)


def text(result):
    if result['status'] != 'ok':
        return f"role unavailable: {result.get('reason')}"
    out = [f"{VERSION} · unproven, display only · last {RECENT} played games vs the {PRIOR} before; {V11} trajectory from {MIN_TRAJECTORY}"]
    for r in result['players']:
        out.append(line(r['name'], r) + (f" · {r['history']}" if r.get('history') else ''))
    card = result.get('scorecard') or {}
    out.append(f"scorecard: {card.get('status')} · {card.get('scored_days', 0)} freeze days scored · judge {JUDGE}")
    return '\n'.join(out)


def whatif_lines(store, result, now=None):
    """One role line for the add and one for the drop of a whatif. Display only."""
    from . import vacated
    from .position_absences import PositionAbsences

    now = now or datetime.now(timezone.utc)
    sides = [(k, result.get(k)) for k in ('add', 'drop') if result.get(k)]
    account = _account(store.db)
    if not sides or not account:
        return []
    live = Live(store.db, *account, now)
    positions = PositionAbsences(store.db, account[1], now)
    attribution = vacated.Live(store.db, account[1], now)
    out = []
    for kind, side in sides:
        row, _ = live.evaluate(side['id'])
        add_position_context(row, side['id'], positions)
        row['vacated'] = vacated.line(attribution.evaluate(side['id']))
        note = history_note(row)
        out.append(f"role {kind} " + line(side['name'], row) + (f" · {note}" if note else '') + ' (role-v1, unproven)')
    return out


# -- daily freeze and prospective score --------------------------------------------------------------

def init(db):
    db.execute('CREATE TABLE IF NOT EXISTS role_runs (day TEXT PRIMARY KEY, captured_at TEXT, payload TEXT)')
    for action in ('UPDATE', 'DELETE'):
        db.execute(f"CREATE TRIGGER IF NOT EXISTS role_runs_no_{action} BEFORE {action} ON role_runs "
                   "BEGIN SELECT RAISE(ABORT,'append only'); END")


def compact(pid, row, games, team):
    season, form = baselines(games)
    return {'id': pid, 'team': team, 'status': row['status'], 'role': row.get('role'), 'trend': row.get('trend'),
            'cause': row.get('cause'), 'gain': row.get('minutes_gain'),
            'minutes': (row.get('now') or {}).get('minutes'), 'prior_minutes': (row.get('before') or {}).get('minutes'),
            'base_season': season, 'base_form': form,
            'covering': [c['name'] for c in row.get('covering') or []] if row.get('cause') == 'teammate out' else [],
            # role-v1.1 (owner 2026-11-15): the planner's role price reads these by SQL (autopilot.role_read).
            'returns': {c['name']: c.get('return_date') for c in row.get('covering') or []},
            'trajectory': {k: (row.get('trajectory') or {}).get(k) for k in
                           ('label', 'cause', 'now', 'established', 'gain', 'band', 'predicted', 'p_shrink', 'played')}}


def display(db, now, fresh=timedelta(hours=36)):
    """The newest saved freeze, {player_id: row}, when it is under 36 hours old. Display only."""
    if 'role_runs' not in _tables(db):
        return {}
    row = db.execute('SELECT captured_at,payload FROM role_runs WHERE captured_at<=? ORDER BY captured_at DESC LIMIT 1',
                     (now.isoformat(),)).fetchone()
    if not row or datetime.fromisoformat(row[0]) < now - fresh:
        return {}
    keep = ('role', 'trend', 'cause', 'gain', 'minutes', 'prior_minutes', 'covering', 'returns', 'trajectory')
    return {r['id']: {'version': VERSION, **{k: r.get(k) for k in keep}} for r in json.loads(row[1])['players']}


def run(store, now=None):
    """Freeze every player with box lines once per ET day (the first run wins). Token-free."""
    now = now or datetime.now(timezone.utc)
    db = store.db
    init(db)
    account = _account(db)
    if not account:
        return {'version': VERSION, 'status': 'unavailable'}
    from .minutes_trend import et_day
    day = et_day(now)
    if db.execute('SELECT 1 FROM role_runs WHERE day=?', (day,)).fetchone():
        return {'version': VERSION, 'status': 'already frozen'}
    live = Live(db, *account, now)
    if not live.scoring:
        return {'version': VERSION, 'status': 'unavailable', 'reason': 'league scoring not saved yet'}
    rows = []
    for pid in sorted(live.lines):
        row, games = live.evaluate(pid)
        # Thin rows (3-9 played games) freeze too since role-v1.1, for the planner; the scorecard skips them.
        if row['status'] == 'ok' or 'gain' in (row.get('trajectory') or {}):
            rows.append(compact(pid, row, games, live.team(pid)))
    with db:
        db.execute('INSERT OR IGNORE INTO role_runs VALUES(?,?,?)',
                   (day, now.isoformat(), json.dumps({'version': VERSION, 'as_of': now.isoformat(), 'players': rows})))
    return {'version': VERSION, 'status': 'ok', 'frozen': len(rows),
            'growing': sum(r['trend'] == 'growing' for r in rows), 'thin': sum(r['status'] == 'thin' for r in rows)}


BUCKETS = (15, 20, 25, 30, 35)  # Prior-minutes buckets for the matched control (box-form's).


def scorecard(db, now):
    """Each freeze day whose 14 days are over: FPTS per team game (zeros for missed games) minus the
    frozen baselines, flagged rows against steady rows of the same day and prior-minutes bucket."""
    if 'role_runs' not in _tables(db):
        return {'status': 'pending', 'scored_days': 0, 'groups': {}, 'judge_on': JUDGE}
    account = _account(db)
    if not account:
        return {'status': 'unavailable', 'scored_days': 0, 'groups': {}, 'judge_on': JUDGE}
    from . import fraud_watch, minutes_trend as mt
    lines = mt.box_lines(db, *account)
    scoring = fraud_watch.league_scoring(db, *account)
    context = mt.team_context(db, *account, lines)
    schedule = (context[2] or (None, {}))[1]
    groups, days = {}, 0
    for day, raw in db.execute('SELECT day,payload FROM role_runs ORDER BY day'):
        start = datetime.fromisoformat(day).date()
        window = {(start + timedelta(days=i)).isoformat() for i in range(SCORE_DAYS)}
        if mt.et_day(now) <= max(window) or not scoring:
            continue
        days += 1
        cells, flagged = {}, []
        for r in json.loads(raw)['players']:
            if r.get('status', 'ok') != 'ok':
                continue  # role-v1.1 thin rows: the registered role-v1 scorecard grades 10+ game rows only.
            seen = [g for g in lines.get(r['id'], []) if g['day'] in window]
            if not seen:
                continue  # No box line at all in the window: a tracking gap, not zero points.
            team_games = sum(1 for d, teams in schedule.items() if d in window and r['team'] in teams)
            if not team_games or r['base_season'] is None or r['prior_minutes'] is None:
                continue
            got = sum(mt.points(g['stats'], scoring) or 0 for g in seen if _played(g)) / team_games
            bucket = sum(r['prior_minutes'] >= b for b in BUCKETS)
            res = (got - r['base_season'], got - r['base_form'])
            if r['trend'] == 'steady':
                cells.setdefault(bucket, []).append(res)
            else:
                flagged.append((r.get('cause') or r['trend'], bucket, res))
        for group, bucket, res in flagged:
            control = cells.get(bucket) or []
            if len(control) < 5:
                continue
            ref = [sum(c[i] for c in control) / len(control) for i in (0, 1)]
            g = groups.setdefault(group, {'n': 0, 'season': 0., 'form': 0.})
            g['n'] += 1
            g['season'] += res[0] - ref[0]
            g['form'] += res[1] - ref[1]
    for g in groups.values():
        g['season'], g['form'] = round(g['season'] / g['n'], 2), round(g['form'] / g['n'], 2)
    return {'status': 'descriptive only' if days else 'pending', 'scored_days': days, 'groups': groups,
            'judge_on': JUDGE, 'history': HISTORY}
