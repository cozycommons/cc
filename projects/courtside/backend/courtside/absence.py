"""absence-v1: how severe a current absence is, and the circumstances around it. Display only.

Two parts. The diagnosis prior parses the official NBA injury report's reason into a group path
(injury / body / body:type, illness, or a non-injury category) and turns an empirical games-missed
distribution per group, shrunk toward its parent, into a median, quartiles and P(back within 7
and 14 days). Its numbers come from the frozen `absence_prior.json` built by
`scripts/absence_study.py` under research/absence/protocol.json; the study decides whether the
prior is shown at all (`PRIOR_SHOWN`).

The live part merges the official report, ESPN's feed, news-watch's newest classification (by
SQL) and circumstance flags into one record per current absence on our roster and trade-watch
targets. Unproven: no forecast, lineup, gate, autopilot or publish path reads it.
"""
import json
import os
import re
import shutil
import subprocess
import urllib.request
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

VERSION = 'absence-v1'
K = 10          # Pseudo-spells pulling each group toward its parent (protocol, fixed before outcomes).
CAP = 30        # Games-missed target is capped here (protocol).
PRIOR_PATH = Path(__file__).with_name('absence_prior.json')
ET = ZoneInfo('America/New_York')
PACIFIC = ZoneInfo('America/Los_Angeles')

# Prefix rules for reasons that are not injuries. G League and unsubmitted rows are not absences.
SKIP = ('g league', 'not yet submitted')
NONMEDICAL = (
    ('personal reasons', 'personal'), ('not with team', 'not_with_team'), ('rest', 'rest'),
    ('load management', 'rest'), ('health and safety', 'protocols'),
    ('return to competition', 'reconditioning'), ('trade pending', 'trade_pending'),
    ('trade transition', 'trade_pending'), ("coach's decision", 'other'), ('ineligible', 'other'))
ALERT = ('personal', 'not_with_team', 'suspension')  # Non-injury reasons that push once.

# Body parts and injury types, first match wins (most specific first). Word-start matches.
BODY = (('achilles', 'achilles'), ('acl', 'knee'), ('mcl', 'knee'), ('pcl', 'knee'), ('menisc', 'knee'),
        ('patell', 'knee'), ('knee', 'knee'), ('ankle', 'ankle'), ('hamstring', 'hamstring'),
        ('calf', 'calf'), ('soleus', 'calf'), ('plantar', 'foot'), ('metatarsal', 'foot'),
        ('navicular', 'foot'), ('heel', 'foot'), ('mid-?foot', 'foot'), ('toe', 'toe'), ('foot', 'foot'),
        ('groin', 'groin'), ('adductor', 'groin'), ('hip', 'hip'), ('quad', 'quad'), ('thigh', 'quad'),
        ('back', 'back'), ('lumbar', 'back'), ('spine', 'back'), ('disc', 'back'), ('sciatic', 'back'),
        ('shoulder', 'shoulder'), ('wrist', 'wrist'), ('thumb', 'hand'), ('finger', 'hand'),
        ('hand', 'hand'), ('elbow', 'elbow'), ('ucl', 'elbow'), ('concussion', 'head'), ('head', 'head'),
        ('eye', 'head'), ('nose', 'head'), ('nasal', 'head'), ('fac', 'head'), ('jaw', 'head'),
        ('neck', 'neck'), ('abdom', 'core'), ('oblique', 'core'), ('core', 'core'), ('rib', 'core'),
        ('pelvi', 'core'), ('fibula', 'lower_leg'), ('tibia', 'lower_leg'), ('shin', 'lower_leg'),
        ('leg', 'lower_leg'))
TYPE = (('surg', 'surgery'), ('repair', 'surgery'), ('procedure', 'surgery'), ('arthroscop', 'surgery'),
        ('ruptur', 'tear'), ('tear', 'tear'), ('torn', 'tear'), ('fractur', 'fracture'),
        ('stress reaction', 'stress'), ('recovery', 'recovery'), ('rehab', 'recovery'),
        ('management', 'management'), ('maintenance', 'management'), ('sprain', 'sprain'),
        ('strain', 'strain'), ('contusion', 'contusion'), ('bruise', 'contusion'), ('sore', 'soreness'),
        ('tight', 'soreness'), ('pain', 'soreness'), ('spasm', 'soreness'), ('tendin', 'tendinopathy'),
        ('tendon', 'tendinopathy'), ('inflammation', 'tendinopathy'), ('bursitis', 'tendinopathy'),
        ('impingement', 'tendinopathy'), ('dislocat', 'dislocation'), ('subluxation', 'dislocation'),
        ('concussion', 'concussion'))
LABELS = {'personal': 'personal reasons', 'not_with_team': 'not with team', 'suspension': 'suspension',
          'rest': 'rest', 'protocols': 'health and safety protocols', 'reconditioning': 'reconditioning',
          'trade_pending': 'trade pending', 'other': 'other', 'illness': 'illness'}


def _first(text, table):
    for word, name in table:
        if re.search(r'\b' + word, text):
            return name
    return None


def diagnosis(reason, category=None):
    """The group path for one official-report reason, coarse to fine, or None when not an absence.

    >>> diagnosis('Injury/Illness - Left Ankle; Sprain')
    ('injury', 'injury/ankle', 'injury/ankle/sprain')
    """
    reason = (reason or '').strip()
    if category and reason in ('', '-'):
        reason = category
    elif category and not reason.lower().startswith(category.lower()):
        reason = f'{category} - {reason}'
    text = reason.lower()
    if not text or text == '-' or text.startswith(SKIP):
        return None
    if 'suspension' in text:
        return ('nonmedical', 'nonmedical/suspension')
    for prefix, name in NONMEDICAL:
        if text.startswith(prefix):
            return ('nonmedical', f'nonmedical/{name}')
    text = re.sub(r'^injury/illness\s*-\s*', '', text)
    body = _first(text, BODY)
    if body is None and ('illness' in text or 'covid' in text):
        return ('illness',)
    body = body or 'other'
    kind = _first(text, TYPE) or 'other'
    return ('injury', f'injury/{body}', f'injury/{body}/{kind}')


def category(path):
    """'injury', 'illness' or the non-injury category name."""
    return path[-1].split('/')[1] if path and path[0] == 'nonmedical' else (path[0] if path else None)


def label(path):
    """Short display label: 'ankle sprain', 'personal reasons', 'knee'."""
    if not path:
        return 'unknown'
    if path[0] == 'injury':
        parts = path[-1].split('/')[1:]
        body = parts[0].replace('_', ' ')
        return body if len(parts) < 2 or parts[1] == 'other' else f'{body} {parts[1]}'
    return LABELS.get(category(path), category(path))


# ---- the diagnosis prior ---------------------------------------------------------------------

def _empty():
    return {'n': 0, 'hist': [0]*(CAP+1), 'b7': [0, 0], 'b14': [0, 0]}


def levels(path, extra=None):
    """Group keys from the root to the leaf (plus an optional extra level under the leaf)."""
    keys = [''] + list(path or ())
    if extra is not None and path:
        keys.append(f'{path[-1]}|{extra}')
    return keys


def fit(spells, extra=None):
    """Group counts from spells: {'path', 'gc' (0..CAP or None), 'back7'/'back14' (0/1/None)}.

    `extra` names a spell field (age band, position) used as one more level under the leaf.
    """
    groups = {}
    for spell in spells:
        for key in levels(spell['path'], spell.get(extra) if extra else None):
            g = groups.setdefault(key, _empty())
            if spell['gc'] is not None:
                g['n'] += 1
                g['hist'][spell['gc']] += 1
            for h in ('b7', 'b14'):
                back = spell['back' + h[1:]]
                if back is not None:
                    g[h][0] += back
                    g[h][1] += 1
    return {'k': K, 'cap': CAP, 'extra': extra, 'groups': groups}


def _quantile(cdf, q):
    return next(g for g, p in enumerate(cdf) if p >= q - 1e-12)


def predict(model, path, extra_value=None):
    """Median, quartiles of games missed and P(back within 7 / 14 days) for one diagnosis path."""
    k, groups = model['k'], model['groups']
    pmf, p7, p14, used, n_leaf = None, None, None, '', 0
    for key in levels(path, extra_value if model.get('extra') else None):
        g = groups.get(key)
        if g is None:
            continue
        n = g['n']
        hist = [c/n for c in g['hist']] if n else None
        if pmf is None:
            pmf = hist or [1.0] + [0.0]*CAP
        elif n:
            pmf = [(n*h + k*p)/(n+k) for h, p in zip(hist, pmf)]
        p7 = _shrink(g['b7'], p7, k)
        p14 = _shrink(g['b14'], p14, k)
        used, n_leaf = key, n
    if pmf is None:
        return None
    cdf, total = [], 0.0
    for p in pmf:
        total += p
        cdf.append(total)
    return {'median': _quantile(cdf, .5), 'q25': _quantile(cdf, .25), 'q75': _quantile(cdf, .75),
            'p7': p7, 'p14': p14, 'group': used, 'n': n_leaf}


def _shrink(counts, parent, k):
    hits, n = counts
    if parent is None:
        return hits/n if n else None
    return (hits + k*parent)/(n + k)


def load_prior(path=None):
    path = Path(path or PRIOR_PATH)
    return json.loads(path.read_text()) if path.exists() else None


# ---- live records ------------------------------------------------------------------------------
# The study (research/absence/results.json) failed its preregistered bar on 2026-11-13: the prior is
# frozen and graded below but never shown. Only the owner turns it on, after new evidence.
PRIOR_SHOWN = False
TABLES = ('absence_runs', 'absence_official', 'absence_pushes', 'absence_freezes', 'absence_scores')
HISTORY_DAYS = 45
WINDOW_DAYS = 30
SHOW_FOR_HOURS = 36
SCORE_DAYS = 14
RETURN_TOLERANCE = 2
OUT = ('Out', 'Doubtful')
ESPN_OUT = ('OUT', 'SUSPENSION', 'INJURY_RESERVE', 'Out', 'Suspension')
NEWS_AWAY = {'away_from_team': 'not_with_team', 'suspended': 'suspension'}


def init(db):
    db.executescript('''
        CREATE TABLE IF NOT EXISTS absence_runs (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, run_at TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS absence_official (
            report_at TEXT PRIMARY KEY, url TEXT NOT NULL, fetched_at TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS absence_pushes (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, push_key TEXT NOT NULL, player_id INTEGER NOT NULL,
            attempted_at TEXT NOT NULL, status TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS absence_freezes (
            player_id INTEGER NOT NULL, day TEXT NOT NULL, frozen_at TEXT NOT NULL, payload TEXT NOT NULL,
            PRIMARY KEY (player_id, day));
        CREATE TABLE IF NOT EXISTS absence_scores (
            player_id INTEGER NOT NULL, day TEXT NOT NULL, scored_at TEXT NOT NULL, payload TEXT NOT NULL,
            PRIMARY KEY (player_id, day));
    ''')
    for table in TABLES:
        for action in ('UPDATE', 'DELETE'):
            db.execute(f'''CREATE TRIGGER IF NOT EXISTS {table}_no_{action.lower()}
                BEFORE {action} ON {table} BEGIN SELECT RAISE(ABORT, 'append only'); END''')
    db.commit()


def has_tables(db):
    return set(TABLES) <= {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def name_key(name):
    """'Murray, Dejounte' and 'Dejounte Murray' -> 'dejounte murray'; suffixes and punctuation dropped."""
    name = name or ''
    if ',' in name:
        last, _, first = name.partition(',')
        name = f'{first} {last}'
    words = re.sub(r"[^a-z\s-]", '', name.lower().replace('.', '')).split()
    return ' '.join(w for w in words if w not in ('jr', 'sr', 'ii', 'iii', 'iv', 'v'))


def save_official(db, url, report, now):
    """Append a fetched official report once per report time."""
    if not report.get('report_at'):
        return False
    with db:
        cursor = db.execute('INSERT OR IGNORE INTO absence_official VALUES(?,?,?,?)',
                            (report['report_at'], url, now.isoformat(), json.dumps(report['rows'])))
    return cursor.rowcount == 1


def official_history(db, now, dataverse_rows=()):
    """{name key: [listing]} from saved official PDFs plus SportsDataverse rows, newest report per game date.

    A listing is {game_date, report_at, status, reason, team, source}. Also returns, per team, the newest
    game date it submitted a report for (the "unlisted" check needs it)."""
    since = (now - timedelta(days=HISTORY_DAYS)).date().isoformat()
    rows = list(dataverse_rows)
    for report_at, raw in db.execute('SELECT report_at,payload FROM absence_official WHERE report_at>=?', (since,)):
        for r in json.loads(raw):
            rows.append({**r, 'report_at': report_at, 'source': 'official'})
    best, submitted = {}, {}
    for r in rows:
        if not r.get('game_date') or not r.get('player') or not r.get('status'):
            continue
        if r['game_date'] < since:
            continue
        team = r.get('team')
        if team:
            submitted[team] = max(submitted.get(team, ''), r['game_date'])
        key = (name_key(r['player']), r['game_date'])
        if key not in best or (r['report_at'] or '') > (best[key]['report_at'] or ''):
            best[key] = {k: r.get(k) for k in ('game_date', 'report_at', 'status', 'reason', 'team', 'source')}
    history = {}
    for (name, _), listing in best.items():
        history.setdefault(name, []).append(listing)
    for listings in history.values():
        listings.sort(key=lambda r: r['game_date'])
    return history, submitted


def team_context(tiers, team):
    """march-v1.1's tier odds for the player's team: the likeliest Feb 19 tier and its chance."""
    p = (tiers or {}).get(team) if team is not None else None
    if not p:
        return None
    tier = max(p, key=p.get)
    return {'tier': tier, 'p': round(p[tier], 2)}


def record(subject, listings, submitted, box, now, *, tiers=None, news=None, team=None, prior=None):
    """One absence record, or None when nothing says he is out. Pure: callers pass every input."""
    feed = (subject.get('espn') or {}).get('feed') or {}
    fantasy = (subject.get('espn') or {}).get('fantasy_status')
    news = news or {}
    played = [tip.astimezone(ET).date().isoformat() for tip, _, dnp in box if not dnp and tip <= now]
    last_played = played[-1] if played else None
    current = [r for r in listings if last_played is None or r['game_date'] > last_played]
    spell = [r for r in current if r['status'] in OUT]
    newest = current[-1] if current else None
    # A listing goes stale once his team files a report for a later game without him.
    stale = bool(newest and submitted.get(newest['team'], '') > newest['game_date'])
    official_out = bool(newest and not stale and newest['status'] in OUT)
    espn_out = feed.get('status') in ESPN_OUT or fantasy in ESPN_OUT
    news_away = news.get('status_class') in NEWS_AWAY
    if not (official_out or espn_out or news_away):
        return None
    reason_row = (spell or current or [None])[-1]
    if reason_row:
        path = diagnosis(reason_row['reason'])
    elif feed.get('type'):
        path = diagnosis(f"Injury/Illness - {feed['type']}")
    else:
        path = None
    onset = spell[0]['game_date'] if spell else None
    flags = []
    category_now = category(path) if path else None
    non_injury = None
    if category_now in ALERT:  # his last official reason, even when the listing has gone stale
        non_injury = {'category': category_now, 'source': 'official'}
    elif feed.get('status') in ('Suspension', 'SUSPENSION') or fantasy == 'SUSPENSION':
        non_injury = {'category': 'suspension', 'source': 'espn'}
    elif news_away:
        non_injury = {'category': NEWS_AWAY[news['status_class']], 'source': 'news'}
    if non_injury:
        flags.append('non_injury')
    if onset:
        start = date.fromisoformat(onset)
        earlier = [r for r in listings if r['status'] in OUT and r not in current
                   and (start - date.fromisoformat(r['game_date'])).days <= WINDOW_DAYS]
        if earlier:
            flags.append('second_absence_30d')
            body = path[1] if path and path[0] == 'injury' and len(path) > 1 else None
            if body and body != 'injury/other' and any(
                    (diagnosis(r['reason']) or ())[1:2] == (body,) for r in earlier):
                flags.append('repeat_body_30d')
    if stale and newest['status'] in OUT:
        flags.append('unlisted')  # off the official report while still not playing
    last_listed = listings[-1] if listings else None
    context = team_context(tiers, team)
    if context and context['tier'] == 'lottery' and context['p'] >= .5:
        flags.append('lottery_team')
    predicted = predict(prior, path) if prior and path else None
    return {
        'id': subject['id'], 'name': subject['name'], 'role': subject.get('role'),
        'official': ({'status': newest['status'], 'reason': newest['reason'], 'game_date': newest['game_date'],
                      'report_at': newest['report_at'], 'source': newest['source'], 'stale': stale}
                     if newest else None),
        'last_listed': ({'status': last_listed['status'], 'reason': last_listed['reason'],
                         'game_date': last_listed['game_date']} if last_listed else None),
        'espn': {'status': feed.get('status') or fantasy, 'type': feed.get('type'),
                 'return_date': feed.get('return_date')},
        'news': ({'status_class': news['status_class'], 'expected_return': news.get('expected_return'),
                  'classified_at': news.get('classified_at')} if news.get('status_class') else None),
        'diagnosis': {'path': list(path) if path else None, 'label': label(path), 'category': category_now},
        'onset': onset, 'last_played': last_played, 'non_injury': non_injury, 'flags': flags,
        'team_context': context,
        # Frozen and graded, shown only when PRIOR_SHOWN (the study's verdict).
        'prior': predicted, 'prior_shown': PRIOR_SHOWN and predicted is not None,
    }


# ---- inputs, run, pushes ------------------------------------------------------------------------

def dataverse_rows(root, now):
    """Official-report rows from the newest saved SportsDataverse injury_report file (a day behind)."""
    files = sorted(Path(root, 'nba-stats/dataverse').glob('injury_report_*@*.parquet'))
    if not files:
        return []
    newest = max(files, key=lambda p: (p.name.split('@')[0], p.name.split('@')[1]))
    since = (now - timedelta(days=HISTORY_DAYS)).date().isoformat()
    tool = shutil.which('duckdb') or '/opt/homebrew/bin/duckdb'
    env = {k: v for k, v in os.environ.items() if k != 'AI_AGENT'}  # agent mode changes duckdb's output
    sql = (f"SELECT CAST(report_datetime AS VARCHAR) report_at, CAST(game_date AS VARCHAR) game_date, team, "
           f"report_player_name player, current_status status, coalesce(reason, category) reason FROM "
           f"read_parquet('{str(newest).replace(chr(39), chr(39)*2)}') WHERE game_date >= DATE '{since}' "
           f"AND report_player_name IS NOT NULL")
    result = subprocess.run([tool, '-json', '-c', sql], capture_output=True, text=True, timeout=60, env=env)
    if result.returncode:
        raise ValueError(f'injury_report read failed: {result.stderr[:300]}')
    return [{**r, 'source': 'dataverse'} for r in json.loads(result.stdout or '[]')]


def _tiers(store, now):
    from . import march
    from .storage import data_dir
    accounts = store.db.execute('SELECT season FROM accounts').fetchall()
    if len(accounts) != 1:
        return {}
    today = now.astimezone(PACIFIC).date().isoformat()
    ranks = march.standings(data_dir()/'nba-stats/stats.sqlite3', f'{accounts[0][0]-1}-10-01', today)
    return march.tier_odds(ranks, today)[0]


def _box(db, pid, now):
    from . import trade_watch
    rows = db.execute('SELECT id,season FROM accounts').fetchall()
    return trade_watch.games(db, rows[0][0], rows[0][1], pid, now) if len(rows) == 1 else []


def run(store, now=None, *, fetch=None, opener=urllib.request.urlopen, dataverse=None):
    """One step in the pundit-watch job: read the official report, build records, push, freeze, grade.

    Returns the ids newly pushed for a non-injury absence; the CLI passes them to news-watch as
    targeted checks. Token-free; one index page and one PDF per run through the `nba-official` bucket."""
    from . import news_watch, out_starter
    from .storage import data_dir
    now = now or datetime.now(timezone.utc)
    db = store.db
    init(db)
    feed = {}
    try:
        if fetch is None:
            from nbastats.official_injury import fetch
        url, report = fetch()
        feed = {'url': url, 'report_at': report['report_at'], 'rows': len(report['rows']),
                'saved': save_official(db, url, report, now)}
    except Exception as error:  # A failed read falls back to the saved reports; it never fails the job.
        feed = {'error': type(error).__name__, 'detail': str(error)[:200]}
    try:
        rows = dataverse(now) if dataverse else dataverse_rows(data_dir(), now)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        rows, feed['dataverse_error'] = [], type(error).__name__
    history, submitted = official_history(db, now, rows)
    try:
        tiers = _tiers(store, now)
    except (OSError, ValueError, KeyError):
        tiers = {}
    cards = {c['id']: c for c in out_starter.load(store).get('roster_review') or []}
    _, espn_feed = news_watch.latest_feed(db)
    news = news_watch.latest(db) if news_watch.has_tables(db) else {}
    prior = load_prior()
    records = []
    for subject in news_watch.subjects(store):
        pid = subject['id']
        team = (cards.get(pid) or {}).get('team') or (espn_feed.get(pid) or {}).get('team')
        rec = record(subject, history.get(name_key(subject['name']), []), submitted, _box(db, pid, now), now,
                     tiers=tiers, news=news.get(pid), team=team, prior=prior)
        if rec:
            records.append(rec)
    with db:
        db.execute('INSERT INTO absence_runs(run_at,payload) VALUES(?,?)',
                   (now.isoformat(), json.dumps({'version': VERSION, 'feed': feed, 'records': records})))
    pushed = push(db, records, now, opener=opener)
    return {'version': VERSION, 'as_of': now.isoformat(), 'feed': feed, 'absences': len(records),
            'pushes': pushed, 'targeted': [p['id'] for p in pushed if p['push'] == 'sent'],
            'frozen': freeze(db, records, now), 'scores_settled': settle(db, now)}


def push_key(rec):
    return f"{rec['id']}:{rec['non_injury']['category']}:{rec['onset'] or rec['last_played'] or 'open'}"


def message(rec):
    """(title, text): the name and the reason category only; never values, dates or prices."""
    return 'Courtside: absence', f"{rec['name']}: {LABELS[rec['non_injury']['category']]}"


def push(db, records, now, *, opener=urllib.request.urlopen):
    """One ntfy push the first time a player shows a non-injury absence; a failed send retries next run.
    A category known only from news-watch is skipped: news-watch already pushed it."""
    from . import out_starter
    sent = {k for k, in db.execute("SELECT push_key FROM absence_pushes WHERE status='sent'")}
    results = []
    for rec in records:
        if not rec['non_injury'] or rec['non_injury']['source'] == 'news' or push_key(rec) in sent:
            continue
        ok = out_starter.push(*message(rec), priority='default', opener=opener)
        with db:
            db.execute('INSERT INTO absence_pushes(push_key,player_id,attempted_at,status) VALUES(?,?,?,?)',
                       (push_key(rec), rec['id'], now.isoformat(), 'sent' if ok else 'failed'))
        results.append({'id': rec['id'], 'player': rec['name'], 'category': rec['non_injury']['category'],
                        'push': 'sent' if ok else 'failed'})
    return results


# ---- prospective scoring -------------------------------------------------------------------------

def freeze(db, records, now):
    """The first record per player per Pacific day, frozen for grading."""
    day = now.astimezone(PACIFIC).date().isoformat()
    count = 0
    with db:
        for rec in records:
            cursor = db.execute('INSERT OR IGNORE INTO absence_freezes VALUES(?,?,?,?)',
                                (rec['id'], day, now.isoformat(), json.dumps(rec)))
            count += cursor.rowcount
    return count


def grade(frozen_at, rec, box, now):
    """After SCORE_DAYS: days to his first game back, played within 7 and 14 days, the hidden prior's
    Brier scores and whether ESPN's return date landed within RETURN_TOLERANCE days. None until due."""
    at = datetime.fromisoformat(frozen_at)
    if now < at + timedelta(days=SCORE_DAYS):
        return None
    if not box:
        return {'status': 'void', 'reason': 'no saved box lines for this player'}
    back = next((tip.astimezone(ET).date() for tip, _, dnp in box if tip > at and not dnp), None)
    start = at.astimezone(ET).date()
    days = (back - start).days if back else None
    y7, y14 = int(days is not None and days <= 7), int(days is not None and days <= 14)
    prior = rec.get('prior') or {}
    espn = (rec.get('espn') or {}).get('return_date')
    espn_hit = None
    if espn:
        expected = date.fromisoformat(espn[:10])
        espn_hit = int(back is not None and abs((back - expected).days) <= RETURN_TOLERANCE)
    return {'status': 'scored', 'first_back': back.isoformat() if back else None, 'days': days,
            'played_7': y7, 'played_14': y14, 'non_injury': bool(rec.get('non_injury')),
            'brier7': (prior['p7'] - y7)**2 if prior.get('p7') is not None else None,
            'brier14': (prior['p14'] - y14)**2 if prior.get('p14') is not None else None,
            'espn_return_hit': espn_hit, 'version': VERSION}


def settle(db, now):
    scored = {(p, d) for p, d in db.execute('SELECT player_id,day FROM absence_scores')}
    count = 0
    for pid, day, frozen_at, raw in db.execute('SELECT player_id,day,frozen_at,payload FROM absence_freezes').fetchall():
        if (pid, day) in scored:
            continue
        result = grade(frozen_at, json.loads(raw), _box(db, pid, now), now)
        if result is None:
            continue
        with db:
            db.execute('INSERT OR IGNORE INTO absence_scores VALUES(?,?,?,?)', (pid, day, now.isoformat(), json.dumps(result)))
        count += 1
    return count


def scorecard(db):
    rows = [json.loads(raw) for raw, in db.execute("SELECT payload FROM absence_scores")] if has_tables(db) else []
    rows = [r for r in rows if r['status'] == 'scored']
    def avg(key, subset):
        values = [r[key] for r in subset if r.get(key) is not None]
        return round(sum(values)/len(values), 3) if values else None
    groups = {'all': rows, 'non_injury': [r for r in rows if r['non_injury']], 'injury': [r for r in rows if not r['non_injury']]}
    return {name: {'n': len(g), 'played_14': avg('played_14', g), 'prior_brier14': avg('brier14', g),
                   'espn_return_hit': avg('espn_return_hit', g)} for name, g in groups.items()}


# ---- reads -------------------------------------------------------------------------------------

def latest_run(db, now=None):
    if not has_tables(db):
        return None
    row = db.execute('SELECT run_at,payload FROM absence_runs ORDER BY seq DESC LIMIT 1').fetchone()
    if not row:
        return None
    now = now or datetime.now(timezone.utc)
    if datetime.fromisoformat(row[0]) < now - timedelta(hours=SHOW_FOR_HOURS):
        return None
    return {'run_at': row[0], **json.loads(row[1])}


def display(db, now=None):
    """Eye-test rows by player id: flags and sources, and the prior only when PRIOR_SHOWN."""
    run_row = latest_run(db, now)
    shown = {}
    for rec in (run_row or {}).get('records', []):
        view = {k: rec[k] for k in ('official', 'espn', 'diagnosis', 'onset', 'non_injury', 'flags', 'team_context',
                                    'last_listed')}
        view['severity'] = rec['prior'] if rec.get('prior_shown') else None
        view['run_at'] = run_row['run_at']
        shown[rec['id']] = view
    return shown


def report(store, now=None):
    db = store.db
    run_row = latest_run(db, now) if has_tables(db) else None
    return {'version': VERSION, 'read_only': True, 'status': 'unproven, display only',
            'prior_shown': PRIOR_SHOWN, 'run_at': (run_row or {}).get('run_at'), 'feed': (run_row or {}).get('feed'),
            'records': (run_row or {}).get('records', []), 'scorecard': scorecard(db) if has_tables(db) else {}}


FLAG_TEXT = {'non_injury': 'non-injury', 'second_absence_30d': '2nd absence in 30d',
             'repeat_body_30d': 'same body part again', 'unlisted': 'off the official report, not playing',
             'lottery_team': 'lottery team'}


def text(result):
    lines = []
    for r in result['records']:
        o, e = r['official'] or {}, r['espn']
        official = f"official {o.get('status')} {o.get('reason')} ({o.get('game_date')})" if o else 'official: not listed'
        if not o and r.get('last_listed'):
            official += f", last {r['last_listed']['status']} {r['last_listed']['reason']} ({r['last_listed']['game_date']})"
        espn = f"ESPN {e.get('status') or '-'} {e.get('type') or ''}{' back ' + e['return_date'] if e.get('return_date') else ''}"
        news = f"news {r['news']['status_class']}" if r.get('news') else 'news -'
        flags = ', '.join(FLAG_TEXT[f] for f in r['flags']) or 'no flags'
        context = f" · team {r['team_context']['tier']} {r['team_context']['p']:.0%}" if r.get('team_context') else ''
        lines.append(f"{r['name']} ({r['role']}): {r['diagnosis']['label']} · {official} · {espn.strip()} · {news}"
                     f" · {flags}{context}")
        if r.get('prior'):
            p = r['prior']
            lines.append(f"    prior (hidden, failed its bar): median {p['median']} games, {p['q25']}-{p['q75']}, "
                         f"P(back 14d) {p['p14']:.0%} [{p['group'] or 'pooled'}]")
    feed = result.get('feed') or {}
    lines.append(f"{VERSION} · unproven, display only · official feed: "
                 f"{feed.get('report_at') or feed.get('error') or 'none'} · run {result.get('run_at') or 'never'}")
    return '\n'.join(lines) if result['records'] else f"No current absences. {lines[-1]}"
