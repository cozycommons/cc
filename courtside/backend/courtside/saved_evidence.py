"""Private append-only evidence from existing captures; no network or forecast consumers."""
import copy
import hashlib
import json
import logging
from datetime import datetime, timezone

from compression import zstd

from .jobs import failure_reason

ZSTD_LEVEL = 10
# Parts that change at different rates are stored apart, so an unchanged part is stored once.
REPLAY_SPLIT = ('pool', 'roster', 'basis')
PAYLOAD_SPLIT = ('teams', 'schedule')


def append_only(db, table):
    for action in ('UPDATE', 'DELETE'):
        db.execute(f'''CREATE TRIGGER IF NOT EXISTS {table}_no_{action.lower()}
            BEFORE {action} ON {table} BEGIN SELECT RAISE(ABORT, 'append only'); END''')


def init_evidence(db):
    for table in ('season_replays', 'free_agent_snapshots', 'add_path_plans', 'credited_day_snapshots'):
        db.execute(f'''CREATE TABLE IF NOT EXISTS {table} (
            account_id TEXT NOT NULL, season INTEGER NOT NULL, captured_at TEXT NOT NULL,
            scoring_date TEXT NOT NULL, matchup_id INTEGER NOT NULL,
            content_hash TEXT NOT NULL, payload TEXT NOT NULL,
            PRIMARY KEY(account_id,season,captured_at))''')
        append_only(db, table)
    # body: zstd of the part's canonical JSON; with a base, zstd using the base part's bytes as a prefix.
    db.execute('''CREATE TABLE IF NOT EXISTS replay_parts (
        sha256 TEXT PRIMARY KEY, kind TEXT NOT NULL, base TEXT REFERENCES replay_parts(sha256),
        first_seen TEXT NOT NULL, body BLOB NOT NULL)''')
    db.execute('CREATE INDEX IF NOT EXISTS replay_parts_keyframes ON replay_parts(kind) WHERE base IS NULL')
    append_only(db, 'replay_parts')
    from .injury_feed import init
    init(db)
    db.commit()


def canonical(value) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()


def split_replay(inputs: dict) -> dict:
    """{kind: value} with `rest` holding everything not split out."""
    rest = dict(inputs)
    parts = {k: rest.pop(k) for k in REPLAY_SPLIT if k in rest}
    if isinstance(rest.get('payload'), dict):
        payload = rest['payload'] = dict(rest['payload'])
        parts.update({f'payload.{k}': payload.pop(k) for k in PAYLOAD_SPLIT if k in payload})
    parts['rest'] = rest
    return parts


def join_replay(parts: dict) -> dict:
    inputs = dict(parts['rest'])
    for kind, value in parts.items():
        if kind.startswith('payload.'):
            inputs['payload'][kind.removeprefix('payload.')] = value
        elif kind != 'rest':
            inputs[kind] = value
    return inputs


_KEYFRAMES: dict[str, bytes] = {}  # content-addressed, so safe to share across connections


def _keyframe(db, sha256: str) -> bytes:
    if sha256 not in _KEYFRAMES:
        if len(_KEYFRAMES) >= 16:
            _KEYFRAMES.pop(next(iter(_KEYFRAMES)))
        _KEYFRAMES[sha256] = zstd.decompress(_body(db, sha256)[1])
    return _KEYFRAMES[sha256]


def _body(db, sha256: str):
    row = db.execute('SELECT base, body FROM replay_parts WHERE sha256=?', (sha256,)).fetchone()
    if row is None:
        raise LookupError(f'replay part {sha256} missing')
    return row


def store_replay(db, inputs: dict, stamp: str) -> dict:
    """Saves each part of `inputs` once by sha256 and returns {kind: sha256}. A part is a delta against the newest
    keyframe of its kind when that is under a quarter of its standalone size."""
    ref = {}
    for kind, value in split_replay(inputs).items():
        raw = canonical(value)
        ref[kind] = digest = hashlib.sha256(raw).hexdigest()
        if db.execute('SELECT 1 FROM replay_parts WHERE sha256=?', (digest,)).fetchone():
            continue
        base, body = None, zstd.compress(raw, ZSTD_LEVEL)
        key = db.execute('SELECT sha256 FROM replay_parts WHERE kind=? AND base IS NULL ORDER BY rowid DESC LIMIT 1',
                         (kind,)).fetchone()
        prefix = _keyframe(db, key[0]) if key else b''
        if len(prefix) >= 8:
            delta = zstd.compress(raw, ZSTD_LEVEL, zstd_dict=zstd.ZstdDict(prefix, is_raw=True).as_prefix)
            if len(delta) * 4 <= len(body):
                base, body = key[0], delta
        db.execute('INSERT OR IGNORE INTO replay_parts VALUES(?,?,?,?,?)', (digest, kind, base, stamp, body))
    return ref


def replay_part(db, sha256: str) -> bytes:
    base, body = _body(db, sha256)
    raw = (zstd.decompress(body) if base is None else
           zstd.decompress(body, zstd_dict=zstd.ZstdDict(_keyframe(db, base), is_raw=True).as_prefix))
    if hashlib.sha256(raw).hexdigest() != sha256:
        raise ValueError(f'replay part {sha256} does not match its hash')
    return raw


def replay_inputs(db, saved: dict) -> dict | None:
    """A saved plan's replay inputs, inline or rebuilt from `replay_parts`; None when the plan kept none."""
    if saved.get('replay_inputs') is not None:
        return saved['replay_inputs']
    ref = saved.get('replay_ref')
    return join_replay({kind: json.loads(replay_part(db, sha)) for kind, sha in ref.items()}) if ref else None


def append(db, table, account, stamp, day, matchup, evidence, *, deduplicate=False, wait_for_lock=False):
    # Collection side effects remain nonblocking by default. Season replays may
    # explicitly retain the connection timeout to protect the shared v1 archive.
    timeout = db.execute('PRAGMA busy_timeout').fetchone()[0]
    try:
        if not wait_for_lock:
            db.execute('PRAGMA busy_timeout=0')
        _append(db, table, account, stamp, day, matchup, evidence, deduplicate=deduplicate)
    finally:
        db.execute(f'PRAGMA busy_timeout={timeout}')


def _append(db, table, account, stamp, day, matchup, evidence, *, deduplicate=False):
    with db:
        if evidence.get('replay_inputs') is not None:
            evidence = {**{k: v for k, v in evidence.items() if k != 'replay_inputs'},
                        'replay_ref': store_replay(db, evidence['replay_inputs'], stamp)}
        raw = canonical(evidence).decode()
        digest = hashlib.sha256(raw.encode()).hexdigest()
        if deduplicate:
            last = db.execute(f'SELECT content_hash FROM {table} WHERE account_id=? AND season=? '
                              'ORDER BY captured_at DESC LIMIT 1', (account['id'], account['season'])).fetchone()
            if last and last[0] == digest:
                return
        db.execute(f'INSERT INTO {table} VALUES(?,?,?,?,?,?,?) ON CONFLICT(account_id,season,captured_at) DO NOTHING',
                   (account['id'], account['season'], stamp, day, matchup, digest, raw))


def season_capture(store, account, payload, result, expected, ratios, pairs, rules, fixed, remaining, overrides, modes,
                   weekly_noise, strength_sd, injuries=None, private_inputs=None):
    try:
        from espn.lineup import player_value, scoring_items
        rosters = []
        for team in payload['teams']:
            players = []
            for entry in team['roster']['entries']:
                p = copy.deepcopy(entry['playerPoolEntry']['player'])
                stats = [s for s in p.get('stats', []) if s.get('statSourceId') == 1 and
                         s.get('statSplitTypeId') == 0 and s.get('seasonId', payload['seasonId']) == payload['seasonId']]
                if stats:
                    p['stats'] = stats
                value, source = player_value(p, scoring_items(payload), -1, payload['seasonId'])
                players.append({'id': p['id'], 'name': p['fullName'], 'pro_team': p.get('proTeamId'),
                                'slot': entry['lineupSlotId'], 'injury': p.get('injuryStatus'),
                                'projection_used': value, 'projection_source': source})
            rosters.append({'id': team['id'], 'name': team.get('name'),
                            'record': team['record']['overall'], 'players': players})
        evidence = {k: result[k] for k in ('version', 'captured_at', 'scoring_date', 'matchup_id',
                    'roster_version', 'seed', 'trials', 'calendar', 'form_evidence', 'modes')}
        evidence.update(rules=rules, expected=expected, ratios=ratios, pairings=pairs, fixed=fixed,
                        remaining=remaining, overrides=overrides, teams=rosters,
                        k={m: 'infinity' if k == float('inf') else k for m, k in modes.items()},
                        constants={'weekly_noise': weekly_noise, 'strength_sd': strength_sd})
        # Private season-v1 basis: the same trials on shared availability, replayable
        # from these inputs and the as-of feed reference.
        evidence['private'] = {**(result.get('private') or {}), **(private_inputs or {})}
        # The private shadow consumes only already-fetched inputs. Its failure
        # cannot change the season-v1 result, preference, history or public data.
        evidence['season_v2'] = None
        try:
            from . import season_v2
            evidence['season_v2_sources'] = season_v2.sources()
            inputs = season_v2.capture_inputs(store.db, account, payload, result, injuries)
            inputs.update(rules=rules, pairings=pairs)
            # Current-day points/locks require game-clock inputs that season-v1
            # does not retain. Fail closed rather than count a started game twice.
            inputs['today_started'] = season_v2.today_started(payload, inputs['rosters'], result['matchup_id'])
            evidence['season_v2_inputs'] = inputs
            if not inputs['schedule'] or any(evidence['season_v2_sources'][key]['sha256'] is None for key in ('fit', 'absence', 'holdout')):
                raise FileNotFoundError()
            from .season_v2_worker import run_committed
            run_committed(store, account, evidence, inputs, result, fixed or [0.0]*len(rosters))
            return
        except Exception as error:
            evidence['season_v2_failure'] = type(error).__name__
            evidence['season_v2_failure_message'] = failure_reason(error)
            logging.getLogger(__name__).warning('Season-v2 unavailable: %s', evidence['season_v2_failure_message'])
        append(store.db, 'season_replays', account, result['captured_at'], result['scoring_date'],
               result['matchup_id'], evidence)
    except Exception as error:
        logging.getLogger(__name__).warning('Season replay unavailable: %s', type(error).__name__)


def pool_capture(store, account, base, entries, cards, saved, day, captured, acquisition_rules):
    try:
        pool = []
        by_id = {p['id']: p for p in cards}
        for entry in entries:
            p = entry.get('player', entry.get('playerPoolEntry', {}).get('player'))
            card = by_id[p['id']]
            row = {k: card.get(k) for k in ('id', 'name', 'team', 'status', 'waiver_date', 'injury', 'eligible', 'projection')}
            if card.get('injury_report'):
                row['injury_report'] = card['injury_report']  # As-of feed; health changes stay distinct.
            ownership = p.get('ownership', {})
            row.update(percent_owned=ownership.get('percentOwned'), percent_change=ownership.get('percentChange'))
            context = card.get('schedule_context', {}).get('matchup_remaining', {})
            if saved.get('matchup_id') == base.get('status', {}).get('currentMatchupPeriod') and saved.get('through'):
                row['games_remaining_matchup'] = context.get('games')
            pool.append(row)
        teams = [{'id': t['id'], **{k: v for k, v in acquisition_rules(store, account, base, t, saved).items()
                                   if k in ('used_matchup', 'cap')}} for t in base['teams']]
        evidence = {'scoring_date': day.isoformat(), 'matchup_id': base.get('status', {}).get('currentMatchupPeriod'),
                    'pool': sorted(pool, key=lambda p: p['id']), 'teams': sorted(teams, key=lambda t: t['id']),
                    'coverage': {'limit': 100, 'offset': 0, 'sort': 'percentOwned descending',
                                 'statuses': ['FREEAGENT', 'WAIVERS'], 'returned': len(entries)}}
        append(store.db, 'free_agent_snapshots', account, captured.isoformat(), day.isoformat(),
               evidence['matchup_id'], evidence, deduplicate=True)
    except Exception as error:
        logging.getLogger(__name__).warning('Free-agent snapshot unavailable: %s', type(error).__name__)


def report(db, tables, *, now=None):
    today = (now or datetime.now(timezone.utc)).date().isoformat()
    result = {}
    finished = set()
    for table in ('season_replays', 'free_agent_snapshots'):
        count, first, latest = db.execute(f'SELECT COUNT(*),MIN(captured_at),MAX(captured_at) FROM {table}').fetchone() if table in tables else (0, None, None)
        result[table] = {'rows': count, 'first_capture': first, 'latest_capture': latest}
    if 'season_replays' in tables:
        for aid, year, raw in db.execute('SELECT account_id,season,payload FROM season_replays'):
            row = json.loads(raw)
            for week in row['calendar']:
                if week['end'] < today and week['end'] >= row['scoring_date']:
                    finished.add((aid, year, week['week']))
    result['season_replays']['finished_weeks'] = len(finished)
    result['season_replays']['finished_weeks_basis'] = 'Distinct saved account/season/calendar weeks ended before today (UTC); finals not verified.'
    from .season_v2_backtest import report as season_shadow_report
    result['season_v2'] = season_shadow_report(db)
    return result
