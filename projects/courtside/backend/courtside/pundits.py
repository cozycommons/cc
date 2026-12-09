"""Private creator takes: storage, mechanical labels, prospective scores and a bounded read API.

No network, model calls or ESPN writes happen here. Takes are paraphrased; raw media
and captions stay under COURTSIDE_DATA_DIR. Nothing here reaches forecast_model.py,
matchup v2, season v1/v2 or the lineup job. See docs/pundits.md.
"""
import hashlib
import json
import math
import re
import unicodedata
from collections import defaultdict
from difflib import SequenceMatcher
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

VERSION = 'pundit-takes-v1'
EVIDENCE_VERSION = 'pundit-evidence-v1'
PACIFIC = ZoneInfo('America/Los_Angeles')
RESEARCH = Path(__file__).resolve().parents[2] / 'research'

DEFAULT_SOURCES = (
    {'id': 'small-guy-tiktok', 'creator': 'Small Guy', 'platform': 'tiktok',
     'url': 'https://www.tiktok.com/@small_guy_32', 'listed': True, 'priority': 0},
    {'id': 'hoop-snacks-tiktok', 'creator': 'Hoop Snacks', 'platform': 'tiktok',
     # Grain of salt (owner, 2026-11-06): scored, never a pundit hold or autopilot term.
     'url': 'https://www.tiktok.com/@hoop.snacks', 'listed': False, 'priority': 1, 'frames': 'fallback'},
    {'id': 'fantasy-snob-tiktok', 'creator': 'The Fantasy Snob', 'platform': 'tiktok',
     # Owner, 2026-11-19 ("new pundit"): scored only, like Hoop Snacks, until his scorecard argues for listing.
     # Talks to camera with auto-captions; leans nine-cat (steals, percentages), so points takes need care.
     'url': 'https://www.tiktok.com/@thefantasysnob', 'listed': False, 'priority': 4, 'frames': 'fallback'},
    {'id': 'small-guy-youtube', 'creator': 'Small Guy', 'platform': 'youtube',
     'channel_id': 'UCy7thILOkOdi5btef6z3E2Q', 'listed': True, 'priority': 1},
    {'id': 'locked-on-fantasy-basketball', 'creator': 'Locked On Fantasy Basketball', 'platform': 'youtube',
     'channel_id': 'UC1I9lmlRwqSehJzlRo6DKqg', 'listed': True, 'priority': 2},
    {'id': 'josh-lloyd-tiktok', 'creator': 'Josh Lloyd', 'platform': 'tiktok',
     'url': 'https://www.tiktok.com/@redrock_bball', 'listed': False, 'priority': 5, 'frames': 'fallback',
     'viewpoint': 'Locked On Fantasy Basketball'},
    {'id': 'old-man-squad-youtube', 'creator': 'Old Man Squad', 'platform': 'youtube',
     'channel_id': 'UCMR1hgVvm-OIbCVVEiUk3Pg', 'listed': False, 'priority': 6},
    {'id': 'league-winner-sports', 'creator': 'League Winner Sports', 'platform': 'youtube',
     'channel_id': 'UCibPeOZ1XZl2ok73dauJXFw', 'listed': True, 'priority': 3,
     'ai_scripted': True, 'aggregator': True},
    # Owner, 2026-11-26 ("We can ingest him even though he's an AI tik toker"), after Kevin Porter Jr.: the same
    # League Winner Sports viewpoint (one creator, its listing and weights unchanged). The TikToks mirror its
    # YouTube Shorts seconds apart, about 11 a day; this is a second feed when YouTube rate-limits, not a second
    # opinion. Lowest priority so the shared daily budget reaches every other creator first; caption-first.
    {'id': 'league-winner-tiktok', 'creator': 'League Winner Sports', 'platform': 'tiktok',
     'url': 'https://www.tiktok.com/@leaguewinnernba', 'listed': True, 'priority': 7, 'frames': 'fallback',
     'ai_scripted': True, 'aggregator': True},
)

STANCES = ('add', 'stream', 'hold', 'buy', 'sell', 'drop')
DIRECTION = {'add': 1, 'stream': 1, 'hold': 1, 'buy': 1, 'sell': -1, 'drop': -1}
HOLD_STANCES = {'add', 'hold', 'buy'}

# Fixed mechanism taxonomy. `check` names the mechanical test of whether our own data
# already showed the mechanism at publication; None means we have no stat for it.
MECHANISMS = {
    'role_minutes': {'name': 'Role / minutes', 'check': 'minutes',
                     'stat': 'breakout-role-v1 recent minutes vs projected minutes',
                     'proposed_stat': 'Starter flag and minutes in the first two games after a rotation change',
                     'source': 'Official starting-lineup announcements; ESPN box scores'},
    'usage_shots': {'name': 'Usage / shots', 'check': 'shots',
                    'stat': 'breakout-role-v1 recent FGA vs prior FGA',
                    'proposed_stat': 'Shot and free-throw attempt share over three games versus prior',
                    'source': 'ESPN box scores (breakout_games)'},
    'teammate_injury': {'name': 'Teammate injury', 'check': 'teammate',
                        'stat': 'ESPN injury feed: named or same-team teammate listed Out',
                        'proposed_stat': 'On/off splits: per-minute FPTS with the teammate out versus in',
                        'source': 'ESPN box scores plus injury_feed_snapshots'},
    'own_health': {'name': 'Own health', 'check': 'health',
                   'stat': 'ESPN injury feed / ESPN injury status',
                   'proposed_stat': 'Return-date and minutes-restriction history after injury',
                   'source': 'injury_feed_snapshots; team injury reports'},
    'schedule_volume': {'name': 'Schedule volume', 'check': 'schedule',
                        'stat': 'Cached NBA schedule game counts',
                        'proposed_stat': 'Credited starts in the window after displacement',
                        'source': 'season_schedules; market.day_lineup'},
    'shooting_efficiency_luck': {'name': 'Shooting luck', 'check': 'efficiency',
                                 'stat': 'Role model prior shooting percentages (ignores conversion spikes)',
                                 'proposed_stat': 'Shooting versus prior percentage, regressed by attempts',
                                 'source': 'ESPN box scores; role_watch efficiency prior'},
    'coach_rotation_quote': {'name': 'Coach / rotation quote', 'check': 'minutes',
                             'stat': 'Minutes already moved (breakout-role-v1)',
                             'proposed_stat': 'Coded coach quotes: start, bench or minutes target',
                             'source': 'Beat-reporter and press-conference text feed'},
    'matchup': {'name': 'Matchup', 'check': None, 'stat': None,
                'proposed_stat': 'Opponent FPTS allowed by position over 15 games',
                'source': 'ESPN box scores grouped by opponent'},
    'skill_film': {'name': 'Skill / film', 'check': None, 'stat': None,
                   'proposed_stat': 'No direct stat; per-36 production and usage trend as proxy',
                   'source': 'ESPN box scores'},
    'other': {'name': 'Other', 'check': None, 'stat': None,
              'proposed_stat': 'Define per label', 'source': 'Unassigned'},
}
UNSTATED = 'unstated'

# Label thresholds (documented in docs/pundits.md).
ROLE_MAX_AGE = timedelta(days=4)
INJURY_MAX_AGE = timedelta(days=2)
MINUTES_UP = 3.0
SHOTS_UP = 2.0
ROLE_UP = 2.0  # breakouts.WATCH_UPLIFT; kept import-free so the watchdog stays light (tested equal).

# Scoring.
WINDOWS = (7, 14)
SETTLE_GRACE = timedelta(days=1)
DEFAULT_HORIZON_DAYS = 7
ROS_TTL_DAYS = 14
CONTROL_MIN_GAMES = 10

# Weights: FPTS/game, shrunk by distinct scored players.
WEIGHT_WINDOW = 7
K_CREATOR = 20
K_MECHANISM = 20
OWNER_PRIOR = 0.5
CONFIRMING_PRIOR = 0.1
CAP = 1.5
HOLD_DAYS = 7
MIN_PLAYERS = 20
MIN_CONFIDENCE = 0.5  # Lower-confidence extractions are stored for audit but never scored or weighted.

SUGGESTED_POLICY = (
    'A current add/hold/buy take from a listed creator holds a rostered player for up to 7 days (hold_until).',
    'Takes nudge pickup ranking only within the adjustment cap.',
    'A sell/drop take never triggers a drop on its own (sell_flag is information only).',
    'ESPN injury status always wins: OUT/INJURY_RESERVE voids the hold and adjustment.',
)

T975 = (12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.160, 2.145,
        2.131, 2.120, 2.110, 2.101, 2.093, 2.086, 2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048,
        2.045, 2.042)
TABLES = ('pundit_items', 'pundit_attempts', 'pundit_polls', 'pundit_takes', 'pundit_take_scores')


def _is_tiktok(url):
    host = urlsplit(url).hostname or ''
    return host == 'tiktok.com' or host.endswith('.tiktok.com')


def utc(value):
    if isinstance(value, datetime):
        return value.astimezone(timezone.utc)
    stamp = datetime.fromisoformat(str(value).replace('Z', '+00:00'))
    if stamp.tzinfo is None:
        raise ValueError('timezone required')
    return stamp.astimezone(timezone.utc)


def iso(value):
    return utc(value).isoformat()


def now_utc():
    return datetime.now(timezone.utc)


def init(db):
    db.executescript('''
        CREATE TABLE IF NOT EXISTS pundit_items (
            item_key TEXT PRIMARY KEY, source TEXT NOT NULL, creator TEXT NOT NULL,
            published_at TEXT NOT NULL, detected_at TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS pundit_attempts (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, item_key TEXT NOT NULL, attempted_at TEXT NOT NULL,
            status TEXT NOT NULL, cost_usd REAL NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS pundit_polls (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, polled_at TEXT NOT NULL,
            ok INTEGER NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS pundit_takes (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, take_key TEXT NOT NULL UNIQUE, creator TEXT NOT NULL,
            item_key TEXT NOT NULL, player_id INTEGER, published_at TEXT NOT NULL,
            observed_at TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS pundit_takes_player ON pundit_takes(player_id, published_at);
        CREATE TABLE IF NOT EXISTS pundit_take_scores (
            take_key TEXT NOT NULL, window_days INTEGER NOT NULL, settled_at TEXT NOT NULL,
            payload TEXT NOT NULL, PRIMARY KEY(take_key, window_days));
    ''')
    for table in TABLES:
        for action in ('UPDATE', 'DELETE'):
            db.execute(f'''CREATE TRIGGER IF NOT EXISTS {table}_no_{action.lower()}
                BEFORE {action} ON {table} BEGIN SELECT RAISE(ABORT, 'append only'); END''')
    db.commit()


def has_tables(db, names=TABLES):
    found = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    return set(names) <= found


def load_sources(path=None):
    """Checked-in defaults, or a private override list at COURTSIDE_DATA_DIR/pundit-sources.json."""
    from .storage import data_dir
    path = Path(path) if path else data_dir() / 'pundit-sources.json'
    if not path.is_file():
        return [dict(s) for s in DEFAULT_SOURCES]
    sources = json.loads(path.read_text())
    if not isinstance(sources, list):
        raise ValueError('pundit-sources.json must be a list')
    for source in sources:
        if (not isinstance(source, dict) or source.get('platform') not in ('tiktok', 'youtube')
                or not source.get('id') or not source.get('creator')
                or not (source.get('url') if source['platform'] == 'tiktok' else source.get('channel_id'))):
            raise ValueError('Invalid pundit source')
    if not any(s['creator'] == 'Small Guy' and s['platform'] == 'tiktok' for s in sources):
        sources.insert(0, dict(DEFAULT_SOURCES[0]))  # Small Guy is always included.
    return sources


def source_labels(creator, sources):
    """Descriptive source flags, shared by every take surface; never a weight."""
    matching = [s for s in sources if s['creator'] == creator]
    return [label for flag, label in (('ai_scripted', 'AI-scripted'), ('aggregator', 'Aggregator'))
            if any(s.get(flag) for s in matching)]


def creator_label(take):
    labels = take.get('source_labels') or []
    return take['creator'] + (f" ({', '.join(labels)})" if labels else '')


def listed_creators(sources=None):
    return {s['creator'] for s in (sources if sources is not None else load_sources()) if s.get('listed', True)}


# --- Player resolution -----------------------------------------------------------------

SUFFIX = re.compile(r'\b(jr|sr|ii|iii|iv|v)\b')


def normalize(name):
    text = unicodedata.normalize('NFKD', str(name or '')).encode('ascii', 'ignore').decode().casefold()
    text = re.sub(r"[’'`.\-]", '', text)
    text = SUFFIX.sub('', text)
    return ' '.join(text.split())


def player_index(db):
    """Name -> {ESPN id: pro team id or None} from local captures only."""
    index = defaultdict(dict)
    found = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}

    def add(pid, name, team=None):
        if isinstance(pid, int) and name:
            key = normalize(name)
            if team or pid not in index[key]:
                index[key][pid] = team or None
    if 'breakout_forecasts' in found:
        for pid, name in db.execute("SELECT DISTINCT player_id,json_extract(payload,'$.name') FROM breakout_forecasts"):
            add(pid, name)
    if 'free_agent_snapshots' in found:
        row = db.execute('SELECT payload FROM free_agent_snapshots ORDER BY captured_at DESC LIMIT 1').fetchone()
        for p in json.loads(row[0]).get('pool', []) if row else []:
            add(p.get('id'), p.get('name'), p.get('team') or None)
    if 'season_replays' in found:
        row = db.execute('SELECT payload FROM season_replays ORDER BY captured_at DESC LIMIT 1').fetchone()
        for team in json.loads(row[0]).get('teams', []) if row else []:
            for p in team.get('players', []):
                add(p.get('id'), p.get('name'), p.get('pro_team') or None)
    if 'injury_feed_snapshots' in found:
        row = db.execute('SELECT payload FROM injury_feed_snapshots ORDER BY observed_at DESC LIMIT 1').fetchone()
        for pid, p in (json.loads(row[0]).get('players', {}) if row else {}).items():
            if str(pid).isdigit():
                add(int(pid), p.get('name'), p.get('team') or None)
    return dict(index)


def resolve(name, index, *, known_id=None):
    """Exact or normalized-name match to one ESPN id; ambiguity stays unresolved."""
    if isinstance(known_id, int):
        teams = [t for ids in index.values() for pid, t in ids.items() if pid == known_id]
        return {'player_id': known_id, 'resolution': 'research_id', 'team': next((t for t in teams if t), None)}
    matches = index.get(normalize(name), {})
    if len(matches) == 1:
        (pid, team), = matches.items()
        exact = any(pid in ids for key, ids in index.items() if key == str(name).casefold().strip())
        return {'player_id': pid, 'resolution': 'exact' if exact else 'normalized', 'team': team}
    if matches:
        return {'player_id': None, 'resolution': 'ambiguous', 'team': None, 'candidates': sorted(matches)[:5]}
    surname = normalize(name).split()[-1:]
    near = sorted(key for key in index if surname and key.split()[-1:] == surname)[:5]
    approx = approximate(name, index)
    if approx:
        return approx
    return {'player_id': None, 'resolution': 'unresolved', 'team': None, 'candidates': near}


APPROX_RATIO, APPROX_MARGIN, APPROX_SURNAME = .75, .05, .85


def approximate(name, index):
    """Caption mishearings (owner, 2026-11-06: approximate matches are fine): the one index name
    clearly closest to the heard name ("Khalil Ware" -> Kel'el Ware, "Chris Dunn" -> Kris Dunn), or for a
    lone surname ("Schroeder") the one surname that close. A near tie stays unresolved."""
    heard = normalize(name)
    if not heard:
        return None
    single = len(heard.split()) == 1
    scored = sorted(((SequenceMatcher(None, heard, key.split()[-1] if single else key).ratio(), key)
                     for key in index if key), reverse=True)
    floor = APPROX_SURNAME if single else APPROX_RATIO
    if not scored or scored[0][0] < floor or len(index[scored[0][1]]) != 1 or (
            len(scored) > 1 and scored[0][0] - scored[1][0] < APPROX_MARGIN):
        return None
    (pid, team), = index[scored[0][1]].items()
    return {'player_id': pid, 'resolution': 'approximate', 'team': team, 'heard_as': name,
            'matched': scored[0][1], 'similarity': round(scored[0][0], 2)}


# --- As-of lookups (only data captured at or before publication) ------------------------

def role_row(db, player_id, at):
    if not player_id or not has_tables(db, ('breakout_forecasts',)):
        return None
    at, best = utc(at), None
    for raw, in db.execute('SELECT payload FROM breakout_forecasts WHERE player_id=?', (player_id,)):
        row = json.loads(raw)
        try:
            captured = utc(row['captured_at'])
        except (KeyError, ValueError, TypeError):
            continue
        if at - ROLE_MAX_AGE <= captured <= at and (best is None or captured > best[0]):
            best = (captured, row)
    return best[1] if best else None


def league_scoring(db, at):
    if not has_tables(db, ('breakout_forecasts',)):
        return None
    row = db.execute("SELECT json_extract(payload,'$.scoring') FROM breakout_forecasts "
                     "WHERE json_extract(payload,'$.captured_at')<=? ORDER BY json_extract(payload,'$.captured_at') DESC LIMIT 1",
                     (iso(at),)).fetchone()
    return json.loads(row[0]) if row and row[0] else None


def roster_projection(db, player_id, at):
    """Fallback baseline for players rostered by other teams: the latest season-v1 capture."""
    if not player_id or not has_tables(db, ('season_replays',)):
        return None
    row = db.execute('SELECT captured_at,payload FROM season_replays WHERE captured_at<=? ORDER BY captured_at DESC LIMIT 1',
                     (iso(at),)).fetchone()
    if not row or utc(row[0]) < utc(at) - ROLE_MAX_AGE:
        return None
    for team in json.loads(row[1]).get('teams', []):
        for p in team.get('players', []):
            if p.get('id') == player_id and isinstance(p.get('projection_used'), (int, float)):
                return {'captured_at': row[0], 'baseline': round(p['projection_used'], 2)}
    return None


def injury_snapshot(db, at):
    if not has_tables(db, ('injury_feed_snapshots',)):
        return None
    row = db.execute('SELECT observed_at,payload FROM injury_feed_snapshots WHERE observed_at<=? '
                     'ORDER BY observed_at DESC LIMIT 1', (iso(at),)).fetchone()
    if not row or utc(row[0]) < utc(at) - INJURY_MAX_AGE:
        return None
    return {'observed_at': row[0], 'players': json.loads(row[1]).get('players', {})}


def schedule_covers(db, at):
    """True only for a schedule captured at or before `at` that covers its date."""
    if not has_tables(db, ('season_schedules',)):
        return False
    day = utc(at).astimezone(PACIFIC).date().isoformat()
    for captured, raw in db.execute('SELECT captured_at,payload FROM season_schedules WHERE payload IS NOT NULL'):
        try:
            known = utc(captured) <= utc(at)
        except (ValueError, TypeError):
            known = False
        payload = json.loads(raw)
        if known and payload.get('first') and payload.get('through') and payload['first'] <= day <= payload['through']:
            return True
    return False


def freeze(db, player_id, at):
    """Baseline and role signal known at publication; never refreshed afterwards."""
    role = role_row(db, player_id, at)
    if role and all(isinstance(role.get(k), (int, float)) for k in ('baseline', 'opportunity')) and role.get('scoring'):
        return {'source': 'breakout-role-v1', 'captured_at': role['captured_at'], 'baseline': role['baseline'],
                'opportunity': role['opportunity'], 'role_uplift': round(role['opportunity']-role['baseline'], 2),
                'model_kind': role.get('model_kind'), 'scoring': role['scoring']}
    fallback = roster_projection(db, player_id, at)
    scoring = league_scoring(db, at) if fallback else None
    if scoring:
        return {'source': 'season-v1 roster projection', **fallback, 'opportunity': None, 'role_uplift': None,
                'model_kind': None, 'scoring': scoring}
    return None


# --- Mechanical ahead/confirming labels --------------------------------------------------

def clean_mechanisms(raw):
    """Fixed taxonomy only; unknown ids become other(+label). At most four per take."""
    result = []
    for item in raw if isinstance(raw, list) else []:
        item = item if isinstance(item, dict) else {'id': str(item)}
        mid = str(item.get('id') or 'other').strip().lower()
        label = ' '.join(str(item.get('label') or '').split())[:40].lower() or None
        if mid not in MECHANISMS:
            mid, label = 'other', (label or mid)[:40]
        entry = {'id': mid}
        if mid == 'other':
            entry['label'] = label or UNSTATED
        teammate = ' '.join(str(item.get('teammate') or '').split())[:60]
        if mid == 'teammate_injury' and teammate:
            entry['teammate'] = teammate
        if entry not in result:
            result.append(entry)
    return result[:4] or [{'id': 'other', 'label': UNSTATED}]


def mechanism_key(mechanism):
    if mechanism['id'] == 'other':
        return f"other:{mechanism.get('label') or UNSTATED}"
    return mechanism['id']


def _evidence(role, label):
    return next((e for e in role.get('evidence', []) if e.get('label') == label), {})


def check_mechanism(mechanism, direction, *, role, injuries, team, player_id, schedule):
    """One documented rule per mechanism. Directional: a sell/drop take looks for the signal down."""
    kind = MECHANISMS[mechanism['id']]['check']
    if mechanism['id'] == 'other' and (mechanism.get('label') or UNSTATED) == UNSTATED:
        kind = 'role_signal'

    def result(confirmed, basis='stat_checked', **evidence):
        return {'key': mechanism_key(mechanism), 'label': 'confirming' if confirmed else 'ahead',
                'basis': basis, 'evidence': evidence}
    if kind is None:
        return result(False, 'no_stat')
    if kind in ('minutes', 'shots', 'role_signal', 'efficiency') and role is None:
        return result(False, 'no_coverage')
    if kind == 'minutes':
        recent, prior = role.get('recent_minutes'), role.get('projected_minutes')
        if role.get('recent_games', 0) < 2 or not all(isinstance(v, (int, float)) for v in (recent, prior)):
            return result(False, games=role.get('recent_games', 0))
        delta = round(recent - prior, 2)
        return result(direction * delta >= MINUTES_UP, minutes_delta=delta)
    if kind == 'shots':
        shots = _evidence(role, 'Shots')
        if role.get('recent_games', 0) < 2 or not all(isinstance(shots.get(k), (int, float)) for k in ('prior', 'observed')):
            return result(False, games=role.get('recent_games', 0))
        delta = round(shots['observed'] - shots['prior'], 2)
        return result(direction * delta >= SHOTS_UP, fga_delta=delta)
    if kind == 'role_signal':
        uplift = round(role['opportunity'] - role['baseline'], 2)
        return result(direction * uplift >= ROLE_UP, role_uplift=uplift)
    if kind == 'efficiency':
        return result(role.get('model_kind') == 'minutes + shots', model_kind=role.get('model_kind'))
    if kind == 'schedule':
        return result(True) if schedule else result(False, 'no_coverage')
    if kind == 'health':
        if injuries is None and role is None:
            return result(False, 'no_coverage')
        listed = injuries is not None and str(player_id) in injuries['players']
        status = role.get('injury') if role else None
        return result(listed or status not in (None, 'ACTIVE'), feed_listed=listed, espn_status=status)
    if kind == 'teammate':
        if injuries is None:
            return result(False, 'no_coverage')
        out = {pid: p for pid, p in injuries['players'].items() if str(p.get('status', '')).lower() == 'out'}
        if mechanism.get('teammate'):
            named = normalize(mechanism['teammate'])
            hit = [p['name'] for p in out.values() if normalize(p.get('name')) == named]
            return result(bool(hit), teammate=mechanism['teammate'])
        if not team:
            return result(False, 'no_coverage')
        hit = sorted(p.get('name') for pid, p in out.items() if p.get('team') == team and pid != str(player_id))
        return result(bool(hit), teammates_out=hit[:5])
    raise ValueError(kind)


def label_take(db, take, *, team=None):
    at, pid, direction = take['published_at'], take.get('player_id'), DIRECTION[take['stance']]
    context = {'role': role_row(db, pid, at), 'injuries': injury_snapshot(db, at), 'team': team,
               'player_id': pid, 'schedule': schedule_covers(db, at)}
    mechanisms = take.get('mechanisms') or [{'id': 'other', 'label': UNSTATED}]
    checks = [check_mechanism(m, direction, **context) for m in mechanisms]
    return {'take': 'ahead' if any(c['label'] == 'ahead' for c in checks) else 'confirming',
            'mechanisms': checks, 'role_captured_at': context['role'] and context['role']['captured_at'],
            'injury_observed_at': context['injuries'] and context['injuries']['observed_at']}


# --- Storage ---------------------------------------------------------------------------

def take_key(take):
    raw = '|'.join(str(take.get(k) or '') for k in ('item_key', 'stance', 'video_timestamp'))
    raw += '|' + normalize(take['player_name']) + '|' + ' '.join(str(take.get('reason', '')).split())
    return hashlib.sha256(raw.encode()).hexdigest()[:24]


def append_take(db, take, *, index=None, sources=None):
    """Resolve, label and freeze at publication; insert once. Returns the stored payload or None."""
    index = player_index(db) if index is None else index
    take = dict(take)
    take['published_at'], take['observed_at'] = iso(take['published_at']), iso(take['observed_at'])
    if take['stance'] not in STANCES:
        raise ValueError('Unknown stance')
    take['mechanisms'] = clean_mechanisms(take.get('mechanisms'))
    take['reason'] = ' '.join(str(take.get('reason') or '').split())[:240]
    resolved = resolve(take['player_name'], index, known_id=take.pop('known_id', None))
    take.update(player_id=resolved['player_id'], resolution=resolved['resolution'], team=resolved['team'])
    if resolved.get('candidates'):
        take['candidates'] = resolved['candidates']
    take['listed'] = take['creator'] in listed_creators(sources)
    take['labels'] = label_take(db, take, team=take['team'])
    take['frozen'] = freeze(db, take['player_id'], take['published_at']) if take['player_id'] else None
    take['version'] = VERSION
    take['take_key'] = take_key(take)
    with db:
        cursor = db.execute('INSERT OR IGNORE INTO pundit_takes(take_key,creator,item_key,player_id,published_at,observed_at,payload) '
                            'VALUES(?,?,?,?,?,?,?)', (take['take_key'], take['creator'], take['item_key'], take['player_id'],
                                                      take['published_at'], take['observed_at'], json.dumps(take)))
    return take if cursor.rowcount else None


def takes(db, *, as_of=None, player_ids=None):
    if not has_tables(db, ('pundit_takes',)):
        return []
    as_of = utc(as_of) if as_of else None
    rows = []
    sources = load_sources()
    for seq, raw in db.execute('SELECT seq,payload FROM pundit_takes ORDER BY published_at,observed_at,seq'):
        take = {**json.loads(raw), 'seq': seq}
        take['source_labels'] = source_labels(take['creator'], sources)
        if as_of and (utc(take['observed_at']) > as_of or utc(take['published_at']) > as_of):
            continue
        if player_ids is not None and take.get('player_id') not in player_ids:
            continue
        rows.append(take)
    later = set()  # Only a usable later take from the same creator supersedes.
    for take in reversed(rows):
        pair = (take['creator'], take.get('player_id'))
        take['superseded'] = bool(take.get('player_id')) and pair in later
        if take.get('player_id') and usable(take):
            later.add(pair)
    return rows


def usable(take):
    return (take.get('extraction_confidence') or 0) >= MIN_CONFIDENCE


def expires_at(take):
    days = ROS_TTL_DAYS if take.get('horizon') == 'ROS' else min(int(take.get('horizon_days') or DEFAULT_HORIZON_DAYS), ROS_TTL_DAYS)
    return utc(take['published_at']) + timedelta(days=days)


# --- Prospective scoring ---------------------------------------------------------------

def pool_control(db, start, end, exclude, cutoff):
    """Mean per-game miss of every frozen breakout-role-v1 forecast in the window (other players),
    using only actuals settled by the scoring cutoff."""
    effects, residuals = [], []
    for pid, tipoff, raw, actual, settled in db.execute(
            'SELECT player_id,tipoff,payload,actual,settled_at FROM breakout_forecasts '
            'WHERE actual IS NOT NULL AND settled_at IS NOT NULL AND version=?', ('breakout-role-v1',)):
        if pid == exclude or not start < utc(tipoff) <= end or utc(settled) > cutoff:
            continue
        row = json.loads(raw)
        if isinstance(row.get('baseline'), (int, float)) and isinstance(row.get('opportunity'), (int, float)):
            effects.append(actual - row['baseline'])
            residuals.append(actual - row['opportunity'])
    if len(effects) < CONTROL_MIN_GAMES:
        return None
    return {'games': len(effects), 'effect': round(sum(effects)/len(effects), 2),
            'residual': round(sum(residuals)/len(residuals), 2)}


def score_games(db, player_id):
    games = {}
    for raw, in db.execute('SELECT payload FROM breakout_games WHERE player_id=?', (player_id,)):
        game = json.loads(raw)
        games.setdefault(game['event_id'], game)
    return games.values()


def score_window(db, take, games, window, now):
    from .breakouts import actual_points
    published = utc(take['published_at'])
    end = published + timedelta(days=window)
    cutoff = end + SETTLE_GRACE
    frozen, direction = take['frozen'], DIRECTION[take['stance']]
    points = [(g['event_id'], actual_points(g, frozen['scoring'])) for g in games
              if published < utc(g['tipoff']) <= end and utc(g['observed_at']) <= cutoff]
    points = [(e, p) for e, p in points if p is not None]
    row = {'window_days': window, 'games': len(points), 'events': sorted(e for e, _ in points),
           'baseline': frozen['baseline'], 'opportunity': frozen.get('opportunity'),
           'direction': direction, 'settled_at': now.isoformat(), 'cutoff': cutoff.isoformat()}
    if points:
        mean = sum(p for _, p in points) / len(points)
        row.update(mean_actual=round(mean, 2), effect=round(mean - frozen['baseline'], 2))
        if frozen.get('opportunity') is not None:
            row['residual'] = round(mean - frozen['opportunity'], 2)
        control = (pool_control(db, published, end, take['player_id'], cutoff)
                   if has_tables(db, ('breakout_forecasts',)) else None)
        row['control'] = control
        if control and 'residual' in row:
            row['excess'] = round(row['residual'] - control['residual'], 2)
    return row


def settle(db, now=None):
    """Score each window once, after it ends; games after publication only.

    Every window uses the data available at its scoring cutoff (end + SETTLE_GRACE), so a
    late or historical settlement scores the same as one run on time.
    """
    now = utc(now or now_utc())
    if not has_tables(db, ('pundit_take_scores', 'breakout_games')):
        return 0
    done = {(k, w) for k, w in db.execute('SELECT take_key,window_days FROM pundit_take_scores')}
    added = 0
    for take in takes(db):
        if not take.get('player_id') or not take.get('frozen') or not usable(take):
            continue
        published = utc(take['published_at'])
        games = None
        for window in WINDOWS:
            end = published + timedelta(days=window)
            cutoff = end + SETTLE_GRACE
            if (take['take_key'], window) in done or now < cutoff:
                continue
            if games is None:
                games = score_games(db, take['player_id'])
            row = score_window(db, take, games, window, now)
            with db:
                db.execute('INSERT OR IGNORE INTO pundit_take_scores VALUES(?,?,?,?)',
                           (take['take_key'], window, now.isoformat(), json.dumps(row)))
            added += 1
    return added


def clustered(pairs):
    """Mean with a 95% interval clustered by player (CR1 sandwich, t with G-1 df)."""
    n = len(pairs)
    if not n:
        return {'n': 0, 'players': 0, 'mean': None, 'low': None, 'high': None}
    mean = sum(v for _, v in pairs) / n
    sums = defaultdict(float)
    for cluster, value in pairs:
        sums[cluster] += value - mean
    players = len(sums)
    result = {'n': n, 'players': players, 'mean': round(mean, 2), 'low': None, 'high': None}
    if players >= 2:
        se = math.sqrt(players / (players - 1) * sum(s * s for s in sums.values()) / n ** 2)
        t = T975[players - 2] if players - 2 < len(T975) else 1.96
        result.update(low=round(mean - t * se, 2), high=round(mean + t * se, 2))
    return result


def scored(db, *, as_of=None, window=WEIGHT_WINDOW):
    """Takes joined with scores settled by as_of (walk-forward)."""
    if not has_tables(db, ('pundit_take_scores',)):
        return []
    as_of = utc(as_of) if as_of else None
    scores = {}
    for key, raw in db.execute('SELECT take_key,payload FROM pundit_take_scores WHERE window_days=?', (window,)):
        score = json.loads(raw)
        if score.get('effect') is not None and (as_of is None or utc(score['settled_at']) <= as_of):
            scores[key] = score
    return [{**t, 'score': scores[t['take_key']]} for t in takes(db, as_of=as_of) if t['take_key'] in scores]


def _directional(row, field):
    value = row['score'].get(field)
    return None if value is None else value * row['score']['direction']


def summarize(rows):
    def pairs(field, directional=False):
        values = [(r['player_id'], _directional(r, field) if directional else r['score'].get(field)) for r in rows]
        return [(p, v) for p, v in values if v is not None]
    role = [(r['player_id'], DIRECTION[r['stance']] * r['frozen']['role_uplift']) for r in rows
            if r['frozen'].get('role_uplift') is not None]
    pool_relative = [(r['player_id'], (r['score']['effect'] - r['score']['control']['effect']) * r['score']['direction'])
                     for r in rows if (r['score'].get('control') or {}).get('effect') is not None]
    return {'pool_relative_effect': clustered(pool_relative),
            'effect': clustered(pairs('effect')), 'residual': clustered(pairs('residual')),
            'directional_effect': clustered(pairs('effect', True)),
            'directional_residual': clustered(pairs('residual', True)),
            'directional_excess': clustered(pairs('excess', True)),
            'role_uplift_at_take': clustered(role)}


def scorecard(db, *, as_of=None, prepared=None):
    from .pundit_scorecard import prepare
    takes_at, scores, _ = prepare(db, as_of) if prepared is None else prepared
    result = {}
    creators = {take['creator'] for take in takes_at}
    for window, rows in scores.items():
        groups = defaultdict(list)
        for creator in creators:
            groups['creator', creator, None] = []
        for row in rows:
            groups['creator', row['creator'], None].append(row)
            groups['creator_stance', row['creator'], row['stance']].append(row)
            groups['creator_label', row['creator'], row['labels']['take']].append(row)
            for check in row['labels']['mechanisms']:
                groups['mechanism_label', check['key'], check['label']].append(row)
        result[str(window)] = [{'group': kind, 'key': key, 'detail': detail, **summarize(members)}
                               for (kind, key, detail), members in sorted(groups.items(), key=lambda g: tuple(str(x) for x in g[0]))]
    return result


def _effects(db, as_of, *, exclude=None, rows=None):
    """Shrinkage inputs: distinct scored players and mean directional excess per creator and mechanism label.

    Uses only takes observed and scores settled by as_of; `rows` may be a preloaded superset.
    """
    as_of = utc(as_of)
    if rows is None:
        rows = scored(db, as_of=as_of, window=WEIGHT_WINDOW)
    by_creator, by_mechanism = defaultdict(list), defaultdict(list)
    for row in rows:
        if (row['take_key'] == exclude or utc(row['score']['settled_at']) > as_of
                or utc(row['observed_at']) > as_of):
            continue
        value = _directional(row, 'excess')
        if value is None:
            continue
        by_creator[row['creator']].append((row['player_id'], value))
        for check in row['labels']['mechanisms']:
            by_mechanism[check['key'], check['label']].append((row['player_id'], value))
    summary = lambda pairs: (len({p for p, _ in pairs}), sum(v for _, v in pairs) / len(pairs))
    return ({k: summary(v) for k, v in by_creator.items()}, {k: summary(v) for k, v in by_mechanism.items()})


def shrink(stats, k, prior):
    players, effect = stats or (0, 0.0)
    return (players * effect + k * prior) / (players + k)


def pundit_evidence(store, player_ids, as_of=None, *, injuries=None, sources=None):
    """Current takes and a bounded FPTS/game adjustment per player. Read-only; no writes or network.

    Per take: est = mean(creator estimate, mean mechanism estimate), each shrunk toward the
    owner prior: (n*effect + k*prior)/(n + k), n = distinct scored players, effect = mean
    directional 7-day excess: residual beyond the frozen role signal minus the same-window
    pool control. Only scores settled before the take's publication count, so a take never
    feeds its own weight and its weight is fixed for its life. Contribution = direction*est;
    the player total is clamped to +/-CAP. `injuries` maps id -> ESPN status; OUT and
    INJURY_RESERVE void the hold and adjustment.
    """
    db = getattr(store, 'db', store)
    as_of = utc(as_of or now_utc())
    ids = {int(p) for p in player_ids}
    params = {'window_days': WEIGHT_WINDOW, 'k_creator': K_CREATOR, 'k_mechanism': K_MECHANISM,
              'owner_prior_ahead': OWNER_PRIOR, 'owner_prior_confirming': CONFIRMING_PRIOR, 'cap': CAP,
              'hold_days': HOLD_DAYS, 'units': 'FPTS per game'}
    result = {'version': EVIDENCE_VERSION, 'as_of': as_of.isoformat(), 'params': params,
              'policy': list(SUGGESTED_POLICY), 'players': {}}
    if not ids or not has_tables(db, ('pundit_takes', 'pundit_take_scores')):
        return result
    listed = listed_creators(sources)
    # Keep these new display-only scores out of the legacy mechanism calibration until the owner lists them.
    display_only = {'Josh Lloyd', 'Old Man Squad'} - listed
    history = [row for row in scored(db, as_of=as_of, window=WEIGHT_WINDOW) if row['creator'] not in display_only]
    current = [t for t in takes(db, as_of=as_of, player_ids=ids)
               if not t['superseded'] and t['creator'] in listed and expires_at(t) > as_of and usable(t)]
    by_player = defaultdict(list)
    for take in current:
        by_player[take['player_id']].append(take)
    for pid, rows in by_player.items():
        parts = []
        for take in rows:
            # Walk-forward per take: only scores settled before it was published, never its own.
            creators, mechanisms = _effects(db, take['published_at'], exclude=take['take_key'], rows=history)
            prior = OWNER_PRIOR if take['labels']['take'] == 'ahead' else CONFIRMING_PRIOR
            creator = shrink(creators.get(take['creator']), K_CREATOR, prior)
            mech = [shrink(mechanisms.get((c['key'], c['label'])), K_MECHANISM,
                           OWNER_PRIOR if c['label'] == 'ahead' else CONFIRMING_PRIOR)
                    for c in take['labels']['mechanisms']]
            estimate = (creator + sum(mech) / len(mech)) / 2
            parts.append({'take_key': take['take_key'], 'creator': take['creator'], 'stance': take['stance'],
                          'label': take['labels']['take'], 'creator_estimate': round(creator, 3),
                          'mechanism_estimate': round(sum(mech) / len(mech), 3),
                          'contribution': round(DIRECTION[take['stance']] * estimate, 3)})
        status = (injuries or {}).get(pid) or (injuries or {}).get(str(pid))
        override = status in ('OUT', 'INJURY_RESERVE')
        holds = [utc(t['published_at']) + timedelta(days=HOLD_DAYS) for t in rows if t['stance'] in HOLD_STANCES]
        holds = [h for h in holds if h > as_of]
        total = sum(p['contribution'] for p in parts)
        result['players'][pid] = {
            'takes': [{k: t.get(k) for k in ('take_key', 'creator', 'source_labels', 'stance', 'horizon', 'horizon_days', 'reason',
                                              'url', 'video_timestamp', 'published_at', 'observed_at',
                                              'extraction_confidence')} | {'label': t['labels']['take'],
                      'mechanisms': [{'key': c['key'], 'label': c['label'], 'basis': c['basis']} for c in t['labels']['mechanisms']]}
                      for t in rows],
            'components': parts,
            'adjustment': 0.0 if override else round(max(-CAP, min(CAP, total)), 2),
            'hold_until': None if override or not holds else max(holds).isoformat(),
            'sell_flag': any(t['stance'] in ('sell', 'drop') for t in rows),
            'injury_override': status if override else None}
    return result


# --- Hypothesis backlog ----------------------------------------------------------------

def backlog(db, *, as_of=None, prepared=None):
    """Mechanisms the eye test keeps citing ahead of our stats, with prospective evidence."""
    from .pundit_scorecard import prepare
    rows, scores, _ = prepare(db, as_of) if prepared is None else prepared
    rows = [t for t in rows if not t['filtered']]
    evidence = defaultdict(list)
    for row in scores[WEIGHT_WINDOW]:
        value = _directional(row, 'excess')
        for check in row['labels']['mechanisms']:
            if check['label'] == 'ahead' and value is not None:
                evidence[check['key']].append((row['player_id'], value))
    counts = defaultdict(lambda: {'cited': 0, 'ahead': 0, 'no_stat': 0, 'no_coverage': 0, 'stat_checked': 0})
    for key in MECHANISMS:
        if key != 'other':
            counts[key]
    for row in rows:
        for check in row['labels']['mechanisms']:
            entry = counts[check['key']]
            entry['cited'] += 1
            if check['label'] == 'ahead':
                entry['ahead'] += 1
                entry[check['basis']] += 1
    result = []
    for key, entry in counts.items():
        spec = MECHANISMS[key.split(':')[0]]
        stats = clustered(evidence.get(key, []))
        status = ('untested' if not stats['n'] else 'collecting' if stats['players'] < MIN_PLAYERS
                  else 'supported' if stats['low'] is not None and stats['low'] > 0 else 'not supported')
        result.append({'mechanism': key, 'name': spec['name'] + (f" ({key.split(':', 1)[1]})" if ':' in key else ''),
                       **entry, 'evidence': stats, 'status': status, 'existing_stat': spec['stat'],
                       'proposed_stat': spec['proposed_stat'], 'data_source': spec['source'],
                       'next_step': ('Build the proposed stat; walk-forward test it on saved pregame data before any decision use.'
                                     if status == 'supported' else 'Keep collecting ahead takes.' if status != 'not supported'
                                     else 'Deprioritize; ahead takes have not predicted the residual.')})
    return sorted(result, key=lambda r: (-r['ahead'], -r['cited'], r['mechanism']))


# --- Coverage and reports --------------------------------------------------------------

def coverage(db, now=None, *, sources=None, misses=4):
    """Listing misses and terminal extraction failures per source, tracked separately."""
    from . import pundit_watch
    now = utc(now or now_utc())
    sources = sources if sources is not None else load_sources()
    extraction = (pundit_watch.extraction_coverage(db, now, sources)
                  if has_tables(db, ('pundit_items', 'pundit_attempts')) else {})
    since = (now - timedelta(days=4)).isoformat()
    counts = dict(db.execute('SELECT source,count(*) FROM pundit_items WHERE published_at BETWEEN ? AND ? '
                             'GROUP BY source', (since, now.isoformat()))) if has_tables(db, ('pundit_items',)) else {}
    rows = []
    for source in sources:
        polls = ([(stamp, ok, json.loads(raw)) for stamp, ok, raw in db.execute(
            'SELECT polled_at,ok,payload FROM pundit_polls WHERE source=? ORDER BY seq DESC LIMIT 50', (source['id'],))]
            if has_tables(db, ('pundit_polls',)) else [])
        streak = 0
        for _, ok, _ in polls:
            if ok:
                break
            streak += 1
        success = next((stamp for stamp, ok, _ in polls if ok), None)
        failed = extraction.get(source['id'], {'extraction_failures': 0, 'extraction_error': None})
        rows.append({'source': source['id'], 'creator': source['creator'], 'platform': source['platform'],
                     'source_labels': source_labels(source['creator'], sources),
                     'url': source.get('url') or f"https://www.youtube.com/channel/{source.get('channel_id')}",
                     'listed': source.get('listed', True), 'items_4d': counts.get(source['id'], 0),
                     'last_poll': polls[0][0] if polls else None, 'last_success': success,
                     'consecutive_misses': streak, 'listing_alert': streak >= misses,
                     'last_error': next((p.get('error') for _, ok, p in polls if not ok), None) if streak else None,
                     **failed, 'extraction_alert': failed['extraction_failures'] >= 1,
                     'alert': streak >= misses or failed['extraction_failures'] >= 1})
    return rows


def spent(db, day):
    """Model spend for one Pacific date."""
    if not has_tables(db, ('pundit_attempts',)):
        return 0.0
    return round(sum(cost for stamp, cost in db.execute('SELECT attempted_at,cost_usd FROM pundit_attempts')
                     if utc(stamp).astimezone(PACIFIC).date() == day), 4)


def report(store, now=None):
    db = getattr(store, 'db', store)
    now = utc(now or now_utc())
    from . import pundit_watch
    result = {'version': VERSION, 'as_of': now.isoformat(), 'read_only': True,
              'taxonomy': {k: {'name': v['name'], 'stat': v['stat']} for k, v in MECHANISMS.items()},
              'params': pundit_evidence(db, [], now)['params'], 'policy': list(SUGGESTED_POLICY),
              'caps': {'model': pundit_watch.MODEL, 'daily_usd': pundit_watch.DAILY_BUDGET_USD,
                       'item_usd': pundit_watch.ITEM_BUDGET_USD}}
    if not has_tables(db):
        return {**result, 'recent': [], 'coverage': coverage(db, now), 'scorecard': {}, 'backlog': [],
                'items': {}, 'spend_today': 0.0}
    from .pundit_scorecard import prepare
    prepared = prepare(db, now)
    rows, _, score_coverage = prepared
    recent = [t for t in rows if utc(t['observed_at']) >= now - timedelta(days=14)][-60:]
    status = defaultdict(int)
    attempts = {}
    for key, state in db.execute('SELECT item_key,status FROM pundit_attempts ORDER BY seq'):
        attempts[key] = state
    for key, in db.execute('SELECT item_key FROM pundit_items'):
        status[attempts.get(key, 'pending')] += 1
    return {**result, 'recent': [{k: t.get(k) for k in ('take_key', 'creator', 'source_labels', 'player_name', 'canonical_name', 'player_id', 'resolution',
                                                        'stance', 'horizon', 'horizon_days', 'reason', 'url',
                                                        'video_timestamp', 'published_at', 'observed_at',
                                                        'extraction_confidence', 'superseded', 'origin', 'filtered')}
                                 | {'label': t['labels']['take'], 'mechanisms': t['labels']['mechanisms']}
                                 for t in reversed(recent)],
            'coverage': coverage(db, now), 'items': dict(status),
            'unscored': score_coverage['after'], 'score_coverage': score_coverage,
            'spend_today': spent(db, now.astimezone(PACIFIC).date()),
            'scorecard': scorecard(db, prepared=prepared), 'backlog': backlog(db, prepared=prepared)}


# --- Research seed ---------------------------------------------------------------------

def seed_research(db, *, root=RESEARCH, index=None, observed=None):
    """Re-code dated research takes (paraphrased, publication time known) as seed takes. Idempotent."""
    init(db)
    added = 0
    snapshots = {}
    for path in sorted(Path(root).glob('pundit-seed-*.json')):
        seed = json.loads(path.read_text())
        for entry in seed['takes']:
            if entry['snapshot'] not in snapshots:
                snapshots[entry['snapshot']] = json.loads((Path(root) / entry['snapshot']).read_text())
            snapshot = snapshots[entry['snapshot']]
            source = next(s for s in snapshot['sources'] if s['id'] == entry['source'])
            if not source.get('published_at'):
                continue
            take = {'creator': entry['creator'], 'item_key': f"seed:{entry['snapshot']}:{entry['source']}",
                    'platform': 'tiktok' if _is_tiktok(source['url']) else 'youtube', 'url': source['url'],
                    'published_at': source['published_at'],
                    'observed_at': observed or snapshot.get('as_of') or f"{snapshot.get('observed_on')}T23:59:59+00:00",
                    'video_timestamp': entry.get('at'), 'player_name': entry['player'],
                    'known_id': entry.get('player_id'), 'stance': entry['stance'],
                    'horizon': entry.get('horizon', 'days'), 'horizon_days': entry.get('horizon_days'),
                    'reason': entry['reason'], 'mechanisms': entry['mechanisms'],
                    'extraction_confidence': entry.get('confidence', 0.7), 'origin': 'seed',
                    'seed_file': path.name}
            if append_take(db, take, index=index):
                added += 1
    return added


def brief(db, now=None, *, roster_names=(), limit=8):
    """Short deterministic markdown for the nightly brief; empty when nothing new or missing."""
    if not has_tables(db):
        return ''
    now = utc(now or now_utc())
    roster = {normalize(n) for n in roster_names}
    fresh = [t for t in takes(db) if utc(t['observed_at']) >= now - timedelta(hours=24) and t.get('origin') != 'seed']
    fresh.sort(key=lambda t: (normalize(t['player_name']) not in roster, t['published_at']))
    gaps = [c for c in coverage(db, now) if c['consecutive_misses'] or c['extraction_failures']]
    if not fresh and not gaps:
        return ''
    lines = ['## Pundit takes', '']
    from .pundit_sentiment import category_only
    for t in fresh[:limit]:
        mechanisms = ', '.join(c['key'] for c in t['labels']['mechanisms'])
        mark = ' (rostered)' if normalize(t['player_name']) in roster else ''
        label = 'filtered: category-only' if category_only(t) else t['labels']['take']
        stamp = f" at {t['video_timestamp']}" if t.get('video_timestamp') else ''
        lines.append(f"- {creator_label(t)}: {t['stance']} {t['player_name']}{mark} — {t['reason']} "
                     f"[{label}: {mechanisms}] ([source{stamp}]({t['url']}))")
    if len(fresh) > limit:
        lines.append(f'- {len(fresh) - limit} more in Settings → Pundit takes.')
    for gap in gaps:
        if gap['consecutive_misses']:
            lines.append(f"- Coverage gap: {gap['source']} missed {gap['consecutive_misses']} polls ({gap['last_error']}).")
        if gap['extraction_failures']:
            lines.append(f"- Coverage gap: {gap['source']} extraction failed for {gap['extraction_failures']} "
                         f"item(s) ({gap['extraction_error']}).")
    card = {r['key']: r['pool_relative_effect'] for r in scorecard(db, as_of=now).get(str(WEIGHT_WINDOW), [])
            if r['group'] == 'creator'}
    for creator, stats in sorted(card.items()):
        interval = f" [{stats['low']:+.1f}, {stats['high']:+.1f}]" if stats['low'] is not None else ''
        if stats['n']:
            lines.append(f"- Scorecard {creator}: {stats['mean']:+.1f} FPTS/g over the same-window pool miss, "
                         f"{stats['players']} players{interval}; 7-day window.")
    return '\n'.join(lines) + '\n'
