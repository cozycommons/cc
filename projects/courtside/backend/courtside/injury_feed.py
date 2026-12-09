"""Private as-of ESPN injury-feed snapshots and the return-date scorer.

Captures fetch the public feed once through the read gateway, store each
distinct normalized feed append-only (with its compressed raw body), and
record a reference beside their own evidence. A failed feed falls back to the
default availability rule; it never blocks a capture. No forecast reads the
network inside a probability.
"""
import hashlib
import json
import logging
import zlib
from datetime import date, datetime, timezone
from zoneinfo import ZoneInfo

from espn import injuries as feed

TABLE = 'injury_feed_snapshots'
MIN_SETTLED = 30  # Same evidence floor as season-v2 completed spells; provisional.
SCORE_VERSION = 'injury-return-score-v3'


def init(db):
    db.execute(f'''CREATE TABLE IF NOT EXISTS {TABLE} (
        observed_at TEXT PRIMARY KEY, feed_timestamp TEXT, content_hash TEXT NOT NULL,
        raw_sha256 TEXT NOT NULL, payload TEXT NOT NULL, raw BLOB NOT NULL)''')
    for action in ('UPDATE', 'DELETE'):
        db.execute(f'''CREATE TRIGGER IF NOT EXISTS {TABLE}_no_{action.lower()}
            BEFORE {action} ON {TABLE} BEGIN SELECT RAISE(ABORT, 'append only'); END''')


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'), allow_nan=False)


def snapshot(raw, observed_at):
    players = feed.parse(raw)
    normalized = {str(pid): players[pid] for pid in sorted(players)}
    body = canonical(raw)
    return {'source': feed.INJURIES_URL, 'observed_at': observed_at,
            'feed_timestamp': raw.get('timestamp') if isinstance(raw.get('timestamp'), str) else None,
            'sha256': hashlib.sha256(canonical(normalized).encode()).hexdigest(),
            'raw_sha256': hashlib.sha256(body.encode()).hexdigest(),
            'players': normalized, 'raw': body}


def reference(snap):
    """A capture's feed identity: this fetch's metadata plus the archived row holding its input.

    sha256 is the normalized reports every forecast consumed. raw_sha256 is this
    fetch's body; raw_retained says whether that exact body is archived. When the
    normalized feed matched the newest saved row, archive points to that row (its
    observed time and raw hash). If archiving failed, the reports travel inline.
    """
    if not snap or snap.get('status') == 'unavailable':
        return {'status': 'unavailable', 'observed_at': (snap or {}).get('observed_at'),
                'error': (snap or {}).get('error'), 'availability': 'default rule for every player'}
    ref = {'status': 'ok', 'source': snap['source'], 'observed_at': snap['observed_at'],
           'feed_timestamp': snap['feed_timestamp'], 'sha256': snap['sha256'],
           'raw_sha256': snap['raw_sha256'], 'players': len(snap['players'])}
    archive = snap.get('archive')
    if archive:
        ref.update(archive=archive, raw_retained=archive['raw_sha256'] == snap['raw_sha256'])
    else:
        ref.update(archive={'status': 'unavailable', 'error': snap.get('archive_error', 'not_saved')},
                   raw_retained=False, reports=snap['players'])
    return ref


def save(db, snap):
    """Append when the normalized feed differs from the newest saved row.

    Returns the archived row holding this feed's normalized reports: the new row,
    or the newest row when its content matches (raw bodies can still differ).
    """
    init(db)
    with db:
        last = db.execute(f'SELECT observed_at,content_hash,raw_sha256 FROM {TABLE} '
                          'ORDER BY observed_at DESC LIMIT 1').fetchone()
        if not (last and last[1] == snap['sha256']):
            db.execute(f'INSERT INTO {TABLE} VALUES(?,?,?,?,?,?) ON CONFLICT(observed_at) DO NOTHING',
                       (snap['observed_at'], snap['feed_timestamp'], snap['sha256'], snap['raw_sha256'],
                        canonical({k: snap[k] for k in ('source', 'observed_at', 'feed_timestamp', 'players')}),
                        zlib.compress(snap['raw'].encode(), 9)))
            last = db.execute(f'SELECT observed_at,content_hash,raw_sha256 FROM {TABLE} WHERE observed_at=?',
                              (snap['observed_at'],)).fetchone()
    if not last or last[1] != snap['sha256']:
        raise ValueError('Archived snapshot conflict')  # Another feed holds this observation time.
    return {'status': 'saved', 'observed_at': last[0], 'sha256': last[1], 'raw_sha256': last[2]}


def capture(db, now, *, fetch=None):
    """Fetch, retain and return one as-of snapshot; failures mean default availability."""
    observed = now.astimezone(timezone.utc).isoformat()
    try:
        snap = snapshot((fetch or feed.fetch)(), observed)
    except Exception as error:
        return {'status': 'unavailable', 'observed_at': observed, 'error': type(error).__name__, 'players': {}}
    try:
        snap['archive'] = save(db, snap)
    except Exception as error:
        # The capture keeps its reports inline; a busy archive must not block forecasts.
        logging.getLogger(__name__).warning('Injury snapshot not archived: %s', type(error).__name__)
        snap['archive_error'] = type(error).__name__
    return snap


def reports(snap):
    return {int(pid): report for pid, report in ((snap or {}).get('players') or {}).items()}


def history(db):
    init(db)
    return [json.loads(raw) for (raw,) in db.execute(f'SELECT payload FROM {TABLE} ORDER BY observed_at')]


def raw_feed(db, observed_at):
    row = db.execute(f'SELECT raw FROM {TABLE} WHERE observed_at=?', (observed_at,)).fetchone()
    return json.loads(zlib.decompress(row[0])) if row else None


def resolve(db, ref):
    """Reconstruct a capture's exact feed input from its reference.

    Returns players (the normalized reports it used), the retained raw body and
    whether that body is the capture's own; None when no evidence was saved.
    """
    if not ref or ref.get('status') != 'ok':
        return {'players': {}, 'raw': None, 'raw_retained': False, 'source': 'default rule; feed unavailable'}
    archive = ref.get('archive') or {}
    if archive.get('status') != 'saved':
        return {'players': ref.get('reports') or {}, 'raw': None, 'raw_retained': False, 'source': 'inline'} \
            if 'reports' in ref else None
    row = db.execute(f'SELECT content_hash,raw_sha256,payload,raw FROM {TABLE} WHERE observed_at=?',
                     (archive['observed_at'],)).fetchone()
    if not row or row[0] != ref['sha256'] or row[1] != archive['raw_sha256']:
        return None
    return {'players': json.loads(row[2])['players'], 'raw': json.loads(zlib.decompress(row[3])),
            'raw_retained': row[1] == ref['raw_sha256'], 'source': 'archive'}


def game_day(tipoff):
    stamp = datetime.fromisoformat(tipoff.replace('Z', '+00:00'))
    return stamp.astimezone(ZoneInfo('America/New_York')).date().isoformat()


def utc(value):
    return datetime.fromisoformat(value.replace('Z', '+00:00')).astimezone(timezone.utc)


def score(snapshots, games, *, today, schedule=None):
    """Did OUT players with a reported returnDate play by their first game back?

    snapshots: saved feeds in observation order. Each (player, returnDate) is
    judged from the first snapshot that reported it, and only when that snapshot
    preceded the return date; later edits are new predictions, never hindsight.
    The deadline is the team's first scheduled game on/after returnDate that is
    not known to precede the report. games: {player id: [(tipoff, played)]} from
    locally retained box scores; played None is unknown. A game that tipped off
    before the report is never a prospective return.

    on_or_before: a known played game between the report and the deadline.
    after: every scheduled team game in that window has a known DNP.
    Anything else is pending (deadline not passed) or no_coverage, never a miss.
    """
    days = (schedule or {}).get('days') or {}
    seen, cases = set(), []
    for snap in snapshots:
        observed = utc(snap['observed_at'])
        observed_day = game_day(snap['observed_at'])
        for pid, report in snap['players'].items():
            returns = report.get('return_date')
            key = (int(pid), returns)
            if report.get('status') != 'Out' or not returns or key in seen:
                continue
            seen.add(key)
            if returns < observed_day:
                continue  # Reported after the date had passed.
            box = {}
            for tipoff, played in games.get(int(pid), []):
                box.setdefault(game_day(tipoff), (utc(tipoff), played))
            prospective = {d: played for d, (tip, played) in box.items() if tip > observed}
            team_days = sorted(d for d, teams in days.items() if report.get('team') in teams and d >= observed_day)
            deadline = next((d for d in team_days if d >= returns
                             and not (d in box and box[d][0] <= observed)), None)
            # Scheduled games the report could still see: unknown same-day tipoffs count.
            window = [d for d in team_days if deadline and d <= deadline and not (d in box and box[d][0] <= observed)]
            if deadline is None:  # No schedule: only a played game by the date itself settles.
                window = sorted(d for d in prospective if d <= returns)
            played_days = [d for d in window if prospective.get(d) is True]
            complete = bool(deadline) and all(prospective.get(d) is False for d in window)
            if played_days:
                outcome = 'on_or_before'
            elif complete:
                outcome = 'after'
            elif (deadline or returns) >= today:
                outcome = 'pending'
            else:
                outcome = 'no_coverage'
            # Literal calendar-date accuracy is separate from the forecast's first
            # scheduled game: playing after an off-day returnDate is still late.
            date_window = [d for d in team_days if d <= returns
                           and not (d in box and box[d][0] <= observed)]
            date_played = any(d <= returns and played is True for d, played in prospective.items())
            date_complete = bool(days) and max(days) >= returns and all(
                prospective.get(d) is False for d in date_window)
            date_outcome = ('on_or_before' if date_played else 'after' if date_complete else
                            'pending' if returns >= today else 'no_coverage')
            first = played_days[0] if played_days else None
            known_before = first is not None and all(prospective.get(d) is not None for d in window if d < first)
            case = {'player_id': int(pid), 'reported_at': snap['observed_at'], 'return_date': returns,
                    'injury_type': report.get('type'), 'deadline': deadline,
                    'return_date_outcome': date_outcome,
                    'first_played': first if known_before else None, 'first_played_observed': first,
                    'missing_games': [d for d in window if prospective.get(d) is None], 'outcome': outcome}
            if deadline and prospective.get(deadline) is not None:
                case['played_first_scheduled'] = prospective[deadline] is True
            cases.append(case)
    settled = [c for c in cases if c['outcome'] in {'on_or_before', 'after'}]
    counts = {k: sum(c['outcome'] == k for c in cases) for k in ('on_or_before', 'after', 'pending', 'no_coverage')}
    date_counts = {k: sum(c['return_date_outcome'] == k for c in cases) for k in counts}
    date_settled = date_counts['on_or_before']+date_counts['after']
    first_game = [c['played_first_scheduled'] for c in settled if 'played_first_scheduled' in c]
    return {'version': SCORE_VERSION, 'status': 'measured' if date_settled >= MIN_SETTLED else 'insufficient_history',
            'min_settled': MIN_SETTLED, 'reports': len(cases), 'settled': len(settled), 'counts': counts,
            'on_or_before_rate': date_counts['on_or_before']/date_settled if date_settled else None,
            'return_date_counts': date_counts, 'return_date_settled': date_settled,
            'deadline_on_or_before_rate': counts['on_or_before']/len(settled) if settled else None,
            'first_scheduled_game_rate': sum(first_game)/len(first_game) if first_game else None,
            'cases': cases,
            'claim': 'Descriptive feed accuracy only. The return-date rule is a changed assumption, not an '
                     'improvement, until it beats the default rule on saved pregame forecasts.'}


def local_games(db, account_id, season):
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    games = {}
    if 'breakout_games' in tables:
        for pid, raw in db.execute('SELECT player_id,payload FROM breakout_games WHERE account_id=? AND season=?',
                                   (account_id, season)):
            row = json.loads(raw)
            if not row.get('tipoff') or not isinstance(row.get('dnp'), bool):
                continue
            minutes = row.get('minutes')
            played = False if row['dnp'] else minutes > 0 if isinstance(minutes, (int, float)) else None
            games.setdefault(pid, []).append((row['tipoff'], played))
    return games


def read_only_report(path=None, *, today=None):
    from .backtest import read_only_db
    db = read_only_db(path)
    try:
        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        accounts = db.execute('SELECT id,season FROM accounts').fetchall() if 'accounts' in tables else []
        if len(accounts) != 1:
            raise ValueError('Exactly one connected account is required')
        snaps = [json.loads(raw) for (raw,) in db.execute(
            f'SELECT payload FROM {TABLE} ORDER BY observed_at')] if TABLE in tables else []
        row = db.execute('SELECT payload FROM season_schedules WHERE season=?', (accounts[0][1],)).fetchone() \
            if 'season_schedules' in tables else None
        result = score(snaps, local_games(db, *accounts[0]), today=today or date.today().isoformat(),
                       schedule=json.loads(row[0]) if row and row[0] else None)
        result['snapshots'] = len(snaps)
        result['first_snapshot'] = snaps[0]['observed_at'] if snaps else None
        return result
    finally:
        db.close()
