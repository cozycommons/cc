"""Bench risk (bench-risk-v1): a display-only tag, and the market par read shared with value-read.

Bench risk marks starters who sit in blowouts: garbage-v1's 4th-quarter minutes in this season's 20+ margin games,
against the team's blowout rate. It carries evidence and a 0-1 score; daily freezes are scored prospectively.
Buy and sell calls are not tags: they are player-card verdicts (docs/player-card.md).

Display only: the eye test (`/api/eye-test` → `tags`) shows it. No forecast, lineup, autopilot, trade gate or
publish path imports this module. See docs/tags.md.
"""
import hashlib
import json
import math
from datetime import datetime, timedelta, timezone

from nbastats import garbage
from . import fraud_watch, minutes_trend

TAGS = {'bench_risk': 'bench-risk-v1'}
SCORE_VERSION = 'tags-score-v1'
TABLES = ('tag_runs', 'tag_freezes', 'tag_outcomes')

# bench_risk: a team-game is a blowout when one of its players logged this many garbage-v1 minutes.
BLOWOUT_MINUTES = 2.0
STARTER_SHARE = .6       # Starts in at least 60% of the recent window.
CLOSE_Q4_MIN = 4.0       # His usual 4th quarter in close games must be a real one to lose.
BENCHED_Q4 = .35         # A blowout 4th quarter at 35% of his close-game 4th quarter or less is a benching.
BENCHED_SHARE = .5       # Benched in at least half of his blowouts.
MINUTES_LOST = 3.0       # And at least this many fewer minutes in blowouts than in close games.
MIN_BLOWOUTS = 2
TEAM_RATE = .2
FULL_RISK = .40          # A benching in 40% of team games is a score of 1.
MIN_SCORE = .50
CONTROL_MINUTES = 20.0  # Bench-risk freezes (tagged or control) need this many recent minutes.
# Market par (value-read): ESPN rates our whole roster above us, so a gap counts only past the median gap.
PAR_MIN = 5              # Par needs this many of our players priced both ways.
SNAPSHOT_STALE = timedelta(hours=18)    # An older Radar capture is not today's market.

# Prospective scoring, as fraud watch: the next played games after a daily freeze.
NEXT_GAMES = fraud_watch.NEXT_GAMES
SETTLE_DAYS = fraud_watch.SETTLE_DAYS
GATE_ROWS, GATE_DAYS = fraud_watch.GATE_ROWS, fraud_watch.GATE_DAYS
HEARTBEAT = fraud_watch.HEARTBEAT

BASIS = ('Unproven tag, display only. Bench risk (bench-risk-v1): a starter benched in 4th quarters of 20+ margin '
         "games (garbage-v1), times his team's blowout rate. Scored on the next 3 played games.")


def init(db):
    db.executescript('''
        CREATE TABLE IF NOT EXISTS tag_runs (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, computed_at TEXT NOT NULL, digest TEXT NOT NULL,
            payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS tag_freezes (
            tag TEXT, day TEXT, player_id INTEGER, computed_at TEXT NOT NULL, payload TEXT NOT NULL,
            PRIMARY KEY(tag, day, player_id));
        CREATE TABLE IF NOT EXISTS tag_outcomes (
            tag TEXT, day TEXT, player_id INTEGER, scored_at TEXT NOT NULL, payload TEXT NOT NULL,
            PRIMARY KEY(tag, day, player_id));
    ''')
    for table in TABLES:
        for action in ('UPDATE', 'DELETE'):
            db.execute(f'''CREATE TRIGGER IF NOT EXISTS {table}_no_{action.lower()}
                BEFORE {action} ON {table} BEGIN SELECT RAISE(ABORT, 'append only'); END''')
    db.commit()


def _tables(db):
    return {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


# -- shared ------------------------------------------------------------------------------------

def _per_game(games, key):
    return fraud_watch.mean(g[key] for g in games)


def _starts(games):
    known = [g['starter'] for g in games if g.get('starter') is not None]
    return sum(map(bool, known)) / len(known) if known else None


# -- bench_risk ---------------------------------------------------------------------------------

def _q4(row):
    return sum((row.get('period_minutes') or [])[3:])


def blowout_events(team, blowouts, schedule):
    """This team's stored final games, oldest first, each marked blowout or not."""
    games = fraud_watch.team_games(team, blowouts, schedule)
    return [(start, e, rows, any(str(r.get('team_id')) == team and (r.get('garbage_minutes') or 0) >= BLOWOUT_MINUTES
                                 for r in rows.values())) for start, e, rows in games]


def bench_risk(pid, recent, data):
    """A starter who sits in his team's blowouts: None or {score, evidence}."""
    starts = _starts(recent)
    if starts is None or starts < STARTER_SHARE:
        return None
    team = fraud_watch.team_of(pid, recent, data['garbage'], data['roles'].get(pid), data['feed'])
    if team is None:
        return None
    games = blowout_events(team, data['garbage'], data['schedule'])
    mine = [(start, e, rows[pid], hit) for start, e, rows, hit in games
            if (rows.get(pid) or {}).get('box_minutes') and rows[pid].get('period_minutes')]
    close = [r for _, _, r, hit in mine if not hit]
    blown = [(start, e, r) for start, e, r, hit in mine if hit]
    close_q4 = fraud_watch.mean(_q4(r) for r in close)
    if close_q4 is None or close_q4 < CLOSE_Q4_MIN or len(blown) < MIN_BLOWOUTS:
        return None
    benched = [_q4(r) <= BENCHED_Q4 * close_q4 for _, _, r in blown]
    share, rate = sum(benched) / len(blown), sum(hit for *_, hit in games) / len(games)
    if share < BENCHED_SHARE or rate < TEAM_RATE:
        return None
    close_minutes = fraud_watch.mean(r['box_minutes'] for r in close)
    blown_minutes = fraud_watch.mean(r['box_minutes'] for _, _, r in blown)
    score = round(fraud_watch.clamp(share * rate / FULL_RISK), 3)
    if score < MIN_SCORE or close_minutes - blown_minutes < MINUTES_LOST:
        return None
    return {'score': score,
            'evidence': {'team_games': len(games), 'blowouts': sum(hit for *_, hit in games), 'team_rate': round(rate, 3),
                         'his_blowouts': len(blown), 'benched': sum(benched), 'benched_share': round(share, 3),
                         'q4_close': round(close_q4, 1),
                         'minutes': {'close': round(close_minutes, 1), 'blowout': round(blown_minutes, 1)},
                         'games': [{'date': minutes_trend.et_day(fraud_watch.utc(start)), 'margin': r.get('final_margin'),
                                    'q4': round(_q4(r), 1), 'minutes': r['box_minutes'], 'benched': b}
                                   for (start, _, r), b in zip(blown, benched)],
                         'measure': garbage.VERSION}}


# -- owners and market par ---------------------------------------------------------------------

def _preference(db, key):
    if 'preferences' not in _tables(db):
        return None
    row = db.execute('SELECT payload FROM preferences WHERE key=?', (key,)).fetchone()
    return json.loads(row[0]) if row else None


def owners(db, account_id, season):
    """{player id: who holds him}: free agent → add, another team → trade, ours → hold. Radar's saved pool and
    roster are fresher than the workbench snapshot, which alone covers every rostered player (IR included); a
    player in neither is unknown and gets no row."""
    radar = _preference(db, f'radar:{account_id}:{season}') or {}
    bench = _preference(db, f'workbench:{account_id}:{season}') or {}
    names = {t['id']: t.get('name') for t in bench.get('teams') or radar.get('teams') or []}
    ours = radar.get('our_team', bench.get('our_team_id'))
    found = {}
    for p in bench.get('players') or []:
        found[p['id']] = {'team_id': p.get('team_id'), 'team': names.get(p.get('team_id')),
                          'as_of': bench.get('captured_at')}
    for c in radar.get('available') or []:
        if c.get('on_team') == 0:
            found[c['id']] = {'team_id': 0, 'team': None, 'as_of': radar.get('as_of')}
    for c in radar.get('roster_review') or []:
        found[c['id']] = {'team_id': ours, 'team': names.get(ours), 'as_of': radar.get('as_of')}
    for row in found.values():
        row['next'] = 'add' if row['team_id'] == 0 else 'hold' if row['team_id'] == ours else 'trade'
    return found


def _finite(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def market_rows(saved, now):
    """Our roster priced both ways from Radar's saved snapshot: {status, par, rows}. Corrected values must be
    autopilot's (`basis_values.source`); an ESPN fallback makes the gap zero by construction, so it is unavailable."""
    if not saved or not saved.get('as_of'):
        return {'status': 'unavailable', 'reason': 'Radar not captured', 'par': None, 'rows': {}}
    as_of = fraud_watch.utc(saved['as_of'])
    values = saved.get('basis_values') or {}
    if values.get('source') != 'autopilot':
        return {'status': 'unavailable', 'reason': "autopilot's corrected values not captured", 'par': None, 'rows': {}}
    if not as_of <= now or as_of < now - SNAPSHOT_STALE:
        return {'status': 'unavailable', 'reason': 'Radar capture stale', 'par': None, 'rows': {}}
    rows = {}
    for c in saved.get('roster_review') or []:
        market = c.get('perceived_ppg') if _finite(c.get('perceived_ppg')) else c.get('public_ppg')
        ours = (values.get('values') or {}).get(str(c.get('id')))
        if not _finite(market) or not _finite(ours):
            continue
        inputs = c.get('market_inputs') or {}
        rows[c['id']] = {'id': c['id'], 'name': c.get('name'), 'market': round(market, 2), 'ours': round(ours, 2),
                         'espn': c.get('public_ppg'), 'owned': inputs.get('percent_owned'),
                         'change': inputs.get('percent_change'), 'market_rank': c.get('market_rank'),
                         'cohort': c.get('rank_cohort_size'), 'age': c.get('age'), 'injury': c.get('injury')}
    if len(rows) < PAR_MIN:
        return {'status': 'unavailable', 'reason': f'fewer than {PAR_MIN} players priced', 'par': None, 'rows': rows}
    gaps = sorted(r['market'] - r['ours'] for r in rows.values())
    mid = len(gaps) // 2
    par = gaps[mid] if len(gaps) % 2 else (gaps[mid - 1] + gaps[mid]) / 2
    for r in rows.values():
        r['over'] = round(r['market'] - r['ours'] - par, 2)
    return {'status': 'ok', 'reason': None, 'as_of': saved['as_of'], 'par': round(par, 2), 'rows': rows}


# -- evaluation ---------------------------------------------------------------------------------

def compute(db, account_id, season, now, *, stats_file=None, data=None):
    """{tag: {id: row}} for every player with a recent played game; pure over gathered inputs."""
    data = data or fraud_watch.gather(db, account_id, season, now, stats_file=stats_file)
    if not data['scoring']:
        return {'status': 'unavailable', 'reason': 'league scoring not saved yet', 'players': {}}
    players = {}
    for pid, games in data['lines'].items():
        games = [{**g, 'pid': pid} for g in games]
        _, recent = fraud_watch.windows(games, now, data['scoring'])
        if not recent:
            continue
        role = data['roles'].get(pid) or {}
        name = role.get('name') or next(
            (r['name'] for g in reversed(recent) if (r := (data['garbage'].get(str(g['event_id'])) or {}).get(pid))), None)
        found = {k: v for k, v in (('bench_risk', bench_risk(pid, recent, data)),) if v}
        players[pid] = {'id': pid, 'name': name, 'tags': found, 'availability': role.get('availability'),
                        'ours': role.get('ours'),
                        'recent': {'games': len(recent),
                                   'fpts': round(fraud_watch.mean(fraud_watch.fpts(g, data['scoring']) for g in recent), 1),
                                   'minutes': round(_per_game(recent, 'minutes'), 1),
                                   'last_tip': recent[-1]['tip'].isoformat()}}
    return {'status': 'ok', 'reason': None, 'players': players}


def summary(players):
    """The saved run row: tagged players, tag names and scores only."""
    return {str(pid): {'name': row['name'], 'tags': {k: v['score'] for k, v in sorted(row['tags'].items())}}
            for pid, row in sorted(players.items()) if row['tags']}


def run(store, now=None, *, stats_file=None):
    """Compute, append a run row when the result changed (or every HEARTBEAT), freeze today's first
    evaluation per player per tag and settle what is known. Token-free and local; rides pundit-watch."""
    now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    db = store.db
    init(db)
    account = fraud_watch._account(db)
    if not account:
        return {'versions': TAGS, 'status': 'unavailable', 'reason': 'One connected account is required.'}
    result = compute(db, *account, now, stats_file=stats_file)
    if result['status'] != 'ok':
        return {'versions': TAGS, **{k: result[k] for k in ('status', 'reason')}}
    tagged = summary(result['players'])
    digest = hashlib.sha256(json.dumps(tagged, sort_keys=True).encode()).hexdigest()[:16]
    last = db.execute('SELECT computed_at,digest FROM tag_runs ORDER BY seq DESC LIMIT 1').fetchone()
    appended = not last or last[1] != digest or fraud_watch.utc(last[0]) <= now - HEARTBEAT
    day = minutes_trend.et_day(now)
    with db:
        if appended:
            db.execute('INSERT INTO tag_runs(computed_at,digest,payload) VALUES(?,?,?)',
                       (now.isoformat(), digest, json.dumps({'versions': TAGS, 'players': tagged})))
        frozen = 0
        for pid, row in result['players'].items():
            for tag in TAGS if row['recent'] else ():
                version = TAGS[tag]
                if tag == 'bench_risk' and row['recent']['minutes'] < CONTROL_MINUTES:
                    continue  # Bench risk's control is rotation players; deep bench players never start.
                payload = {'version': version, 'tagged': tag in row['tags'], 'recent': row['recent'],
                           **({'tag': row['tags'][tag]} if tag in row['tags'] else {})}
                frozen += db.execute('INSERT OR IGNORE INTO tag_freezes VALUES(?,?,?,?,?)',
                                     (tag, day, pid, now.isoformat(), json.dumps(payload))).rowcount
    return {'versions': TAGS, 'status': 'ok', 'as_of': now.isoformat(), 'evaluated': len(result['players']),
            'tagged': {t: sum(t in r['tags'] for r in result['players'].values()) for t in TAGS},
            'appended': appended, 'frozen': frozen, 'scores_settled': settle(db, now, stats_file=stats_file)}


# -- prospective scoring ------------------------------------------------------------------------

def outcome(tag, freeze, games, scoring, blowouts, now, frozen_at):
    """The next NEXT_GAMES played games after the frozen window; None until known, as fraud watch."""
    last = fraud_watch.utc(freeze['recent']['last_tip'])
    later = [g for g in games if last < g['tip'] < now and not g['dnp'] and g['minutes'] > 0]
    later = [g for g in later if fraud_watch.fpts(g, scoring) is not None][:NEXT_GAMES]
    if len(later) < NEXT_GAMES and now - fraud_watch.utc(frozen_at) < timedelta(days=SETTLE_DAYS):
        return None
    if not later:
        return {'status': 'void', 'reason': f'no played game in {SETTLE_DAYS} days'}
    base = {'status': 'scored', 'games': len(later), 'tagged': freeze['tagged']}
    after, window = _per_game(later, 'minutes'), freeze['recent']['minutes']
    benched = 0
    for g in later:
        rows = blowouts.get(str(g['event_id'])) or {}
        mine = rows.get(g['pid'])
        if not mine or not mine.get('period_minutes'):
            continue
        team = str(mine.get('team_id'))
        blown = any(str(r.get('team_id')) == team and (r.get('garbage_minutes') or 0) >= BLOWOUT_MINUTES
                    for r in rows.values())
        benched += blown and _q4(mine) < CLOSE_Q4_MIN / 2  # A blowout 4th quarter he mostly sat.
    return {**base, 'next_minutes': round(after, 2), 'window_minutes': window, 'delta': round(after - window, 2),
            'hit': int(benched > 0), 'benched_games': benched}


def settle(db, now, *, stats_file=None):
    init(db)
    account = fraud_watch._account(db)
    if not account:
        return 0
    items = fraud_watch.league_scoring(db, *account)
    done = set(db.execute('SELECT tag,day,player_id FROM tag_outcomes').fetchall())
    pending = [r for r in db.execute('SELECT tag,day,player_id,computed_at,payload FROM tag_freezes').fetchall()
               if r[0] in TAGS and r[:3] not in done]
    if not pending:
        return 0
    lines = {p: [{**g, 'pid': p} for g in games if g['observed'] <= now]
             for p, games in minutes_trend.box_lines(db, *account).items()}
    events = {str(g['event_id']) for tag, _, pid, _, _ in pending if tag == 'bench_risk' for g in lines.get(pid, [])}
    blowouts = garbage.games(events, stats_file) if events else {}
    count = 0
    for tag, day, pid, frozen_at, raw in pending:
        result = outcome(tag, json.loads(raw), lines.get(pid, []), items, blowouts, now, frozen_at)
        if result is None:
            continue
        with db:
            db.execute('INSERT OR IGNORE INTO tag_outcomes VALUES(?,?,?,?,?)',
                       (tag, day, pid, now.isoformat(), json.dumps({**result, 'version': SCORE_VERSION})))
        count += 1
    return count


def scorecard(db):
    """Per tag: hit rate and mean change after the tag against untagged players frozen the same days.
    `predicts` needs GATE_ROWS rows over GATE_DAYS days and a 95% day-clustered bound on the delta gap below
    zero. Descriptive: nothing promotes from it."""
    if not set(TABLES) <= _tables(db):
        return {}
    card = {}
    for tag in TAGS:
        rows = [(d, json.loads(r)) for d, r in db.execute('SELECT day,payload FROM tag_outcomes WHERE tag=?', (tag,))]
        rows = [(d, r) for d, r in rows if r['status'] == 'scored']
        hits, control = [(d, r) for d, r in rows if r['tagged']], [(d, r) for d, r in rows if not r['tagged']]
        gap = fraud_watch._gap([(d, r['delta']) for d, r in hits], [(d, r['delta']) for d, r in control])
        side = gap['high'] is not None and gap['high'] < 0
        card[tag] = {'version': TAGS[tag], 'scored': len(hits), 'control': len(control),
                     'hit_rate': round(fraud_watch.mean(r['hit'] for _, r in hits), 3) if hits else None,
                     'control_hit_rate': round(fraud_watch.mean(r['hit'] for _, r in control), 3) if control else None,
                     'mean_delta': round(fraud_watch.mean(r['delta'] for _, r in hits), 2) if hits else None,
                     'control_delta': round(fraud_watch.mean(r['delta'] for _, r in control), 2) if control else None,
                     'gap': gap, 'status': 'unproven',
                     'predicts': len(hits) >= GATE_ROWS and gap['days'] >= GATE_DAYS and side}
    return card


# -- display ------------------------------------------------------------------------------------

def report(store, now=None, *, stats_file=None, data=None, limit=40):
    """Read-only eye-test view: tagged players by score per tag, evidence by id, and the scorecard."""
    now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    db = store.db
    account = fraud_watch._account(db)
    base = {'versions': TAGS, 'basis': BASIS, 'read_only': True, 'as_of': now.isoformat()}
    if not account:
        return {**base, 'status': 'unavailable', 'ranked': {}, 'by_id': {}}
    result = compute(db, *account, now, stats_file=stats_file, data=data)
    players = result['players'].values()
    ranked = {tag: [{'id': r['id'], 'name': r['name'], 'score': r['tags'][tag]['score']}
                    for r in sorted((r for r in players if tag in r['tags']),
                                    key=lambda r: (-r['tags'][tag]['score'], r['id']))[:limit]]
              for tag in TAGS}
    return {**base, 'status': result['status'], 'reason': result['reason'], 'ranked': ranked,
            'by_id': {str(r['id']): r['tags'] for r in players if r['tags']},
            'scorecard': scorecard(db)}

