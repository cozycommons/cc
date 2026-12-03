"""news-watch-v1 (owner 2026-11-13): proactive web news on our players, one capped model call per batch.

"You have to find things like this proactively": ESPN's feed listed Dejounte Murray OUT, back Nov 20, while
he had demanded a trade and was away from the team indefinitely. Each call gives a headless model a batch of
players with the saved ESPN injury entry we hold for each, and gets back strict JSON per player: status_class,
expected_return and its basis, conflicts_espn, a one-sentence paraphrase, dated source URLs and a confidence.
Malformed output is rejected, never repaired.

Provider (owner 2026-11-14: "Do not let the news sweep get [blocked]. Use an OpenAI model instead"): Codex
`gpt-6.1-terra` (`codex exec`, web search, read-only sandbox, an empty private cwd, no user config, the
schema as --output-schema) on the owner's ChatGPT subscription, capped by calls per Pacific day. Headless
`claude -p` Opus (WebSearch only, no repository, no MCP, --max-budget-usd) is the fallback when a Codex call
fails (exit, timeout, malformed output); its calls reserve then settle dollars like the judge's.
Owner 2026-11-16: failed or capped Opus calls fall back once to Codex Sol under the shared Codex call cap.
Sol keeps the non-Opus sticky-alert restriction; no fallback loops or new spending allowance.
COURTSIDE_NEWS_PROVIDER=claude is the rollback. Every call row records its provider and model.

Alert tier (owner 2026-11-14, after Terra repeated ESPN's ankle date for Murray while Opus had found the trade
request): a player with a standing alert (newest alert class or ESPN conflict not since downgraded by Opus), an
absence-v1 non-injury flag, a limbo event in 7 days or a spot in our IR slot is searched by Claude Opus, one
batch per run; Terra keeps everyone else. Alerts are sticky: a non-Opus answer that would take a player out of
his standing alert is not recorded as his class but kept in `news_discarded` with its reason, and an Opus
confirmation call runs in the same job run. Only Opus downgrades, and only citing a source published after the
alert's sources.

Redundant work is skipped (owner 2026-11-14: "raise the cost of the sweep and just avoid redundant work"):
a classification under FRESH old is not repeated unless his ESPN entry or official-report status changed, a
targeted call covers a player for TARGETED_COVER, routine healthy players are searched twice a day, and one
job run searches each player at most once. The sweep row records why each skipped player was skipped.

Who: our roster (Radar's saved snapshot) and the get player of every trade watch. When: rides the
pundit-watch job; a full sweep every SWEEP_EVERY hours in 07:00-23:00 Pacific, plus a targeted call for a
classified player whose saved ESPN entry changed since his last classification. Pushes: one ntfy message
when a player's class becomes an alert class or conflicts_espn turns true, names, class and a short reason.

Unproven and display only (docs/strategy.md): classifications are frozen append-only and graded on saved box
lines (played within 7 and 14 days, first game back within 2 days of expected_return, against ESPN's return
date). No forecast, lineup, gate or publish path reads them. The owner's `courtside policy --no-timeline` is
the only way a news story changes a price; the watch may only suggest it. See docs/news-watch.md.
"""
import json
import os
import re
import subprocess
import tempfile
import time
import urllib.request
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from . import out_starter, pundits, trade_watch
from .storage import data_dir

VERSION = 'news-watch-v1'
PROVIDER = os.environ.get('COURTSIDE_NEWS_PROVIDER', 'codex')  # codex, or claude for the rollback
CODEX = os.environ.get('CODEX_BIN', '/opt/homebrew/bin/codex')
CODEX_MODEL = os.environ.get('NEWS_CODEX_MODEL', 'gpt-6.1-terra')
SOL_MODEL = os.environ.get('NEWS_SOL_MODEL', 'gpt-6.1-sol')
# A runaway guard, not a budget: 6 sweeps of 1-2 calls plus a targeted call in each of 32 job runs is
# about 45; past the cap no Codex call starts that day (no Claude fallback for it).
CODEX_DAILY_CALLS = int(os.environ.get('NEWS_CODEX_DAILY_CALLS', '150'))
CODEX_TIMEOUT = 600  # seconds per call; a 16-player batch measured well under this
CLAUDE = os.environ.get('CLAUDE_BIN', '/opt/homebrew/bin/claude')
MODEL = os.environ.get('NEWS_MODEL', 'claude-opus-5-5')
CLAUDE_TIMEOUT = 900
DAILY_BUDGET_USD = float(os.environ.get('NEWS_DAILY_BUDGET_USD', '12.00'))
CALL_BUDGET_USD = float(os.environ.get('NEWS_CALL_BUDGET_USD', '0.75'))
MIN_ALLOWANCE_USD = 0.10
HOURS = (7, 23)
SWEEP_EVERY = timedelta(hours=3)
FRESH = timedelta(hours=3)  # a newer classification is not repeated unless his ESPN or official entry changed
TARGETED_COVER = timedelta(hours=1)  # a targeted call covers a player this long
TWICE_DAILY = (7, 15)  # routine healthy players: one search from each Pacific hour on
# A whole Codex sweep fits one call; Claude's batch stays sized to its $0.75 call allowance.
BATCH = {'codex': 16, 'claude': 6}
MAX_TURNS = 16
SKIPS = {'fresh': 'fresh', 'targeted_recent': 'targeted recently', 'healthy_twice_daily': 'healthy (twice daily)'}
DISCARDS = {'non_opus_downgrade': 'only Opus downgrades an alert',
            'no_newer_source': 'no source newer than the alert\'s'}
SUMMARY_WORDS = 50  # The prompt asks for 40; the first real call came back at 41 and lost the whole batch.
MAX_SOURCES = 5
ET = ZoneInfo('America/New_York')
TABLES = ('news_calls', 'news_classifications', 'news_scores', 'news_pushes', 'news_discarded')
CLASSES = ('healthy', 'day_to_day', 'out_short', 'out_extended', 'indefinite', 'away_from_team', 'suspended',
           'season_ending')
LABELS = {'healthy': 'healthy', 'day_to_day': 'day-to-day', 'out_short': 'out ≤7d', 'out_extended': 'out >7d',
          'indefinite': 'out indefinitely', 'away_from_team': 'away from team', 'suspended': 'suspended',
          'season_ending': 'season over'}
ALERT = frozenset({'indefinite', 'away_from_team', 'suspended', 'season_ending', 'out_extended'})
BASES = ('official', 'reported', 'none')
RETURN_TOLERANCE = 2  # days either side of expected_return that count as a hit
SCORE_DAYS = 14
SHOW_FOR = timedelta(days=3)
REPUSH_AFTER = timedelta(days=7)  # a re-entered alert pushes again only this long after the player's last push

PROMPT = """You check current NBA news for a private fantasy basketball manager. Input is JSON: today's date
and a list of players, each with ESPN's injury-feed entry as we saved it (status, injury type, return date,
report date), or null when ESPN lists nothing.
For each player, search the web to find the latest reporting (RotoWire, ESPN, team beat writers, The Athletic,
league announcements). Keep searches few: one per player, a second only when the first is unclear or
conflicts with ESPN. Never invent facts, dates or URLs; cite only pages your searches returned.
- status_class: healthy; day_to_day; out_short (expected back within 7 days); out_extended (more than 7
  days, with a timeline); indefinite (out with no real timeline); away_from_team (not with the team for a
  trade request, personal reasons or a holdout); suspended; season_ending.
- expected_return: YYYY-MM-DD of the first game he is expected back, or null when no source gives one.
  return_basis: official (team or league), reported (a reporter or outlet), or none (null date).
- minutes_limit: when reporting states a minutes restriction or limit for his next games, that limit as a whole
  number of minutes per game; otherwise null. Never infer one from a return alone.
- conflicts_espn: true when reporting materially contradicts the ESPN entry we gave (for example ESPN shows
  a return date but he is out indefinitely or away from the team, or ESPN lists nothing while he is out).
- summary: one sentence in your own words, at most 40 words. Do not quote articles.
- sources: up to five pages you used, each {url, outlet, published (YYYY-MM-DD or null)}. Healthy players
  with no news may have none; every other class needs at least one.
- confidence: your probability, 0 to 1, that status_class is right.
Return exactly one entry per input player_id."""


def schema():
    source = {'type': 'object', 'additionalProperties': False, 'required': ['url', 'outlet', 'published'],
              'properties': {'url': {'type': 'string'}, 'outlet': {'type': 'string'},
                             'published': {'type': ['string', 'null']}}}
    entry = {'type': 'object', 'additionalProperties': False,
             'required': ['player_id', 'status_class', 'expected_return', 'return_basis', 'minutes_limit',
                          'conflicts_espn', 'summary', 'sources', 'confidence'],
             'properties': {'player_id': {'type': 'integer'}, 'status_class': {'type': 'string', 'enum': list(CLASSES)},
                            'expected_return': {'type': ['string', 'null']},
                            'return_basis': {'type': 'string', 'enum': list(BASES)},
                            'minutes_limit': {'type': ['integer', 'null']},
                            'conflicts_espn': {'type': 'boolean'}, 'summary': {'type': 'string'},
                            'sources': {'type': 'array', 'items': source},
                            'confidence': {'type': 'number', 'minimum': 0, 'maximum': 1}}}
    return {'type': 'object', 'additionalProperties': False, 'required': ['players'],
            'properties': {'players': {'type': 'array', 'items': entry}}}


def utc(value):
    return pundits.utc(value)


def pacific_day(stamp):
    return utc(stamp).astimezone(pundits.PACIFIC).date()


def in_window(now):
    return HOURS[0] <= utc(now).astimezone(pundits.PACIFIC).hour < HOURS[1]


def init(db):
    db.executescript('''
        CREATE TABLE IF NOT EXISTS news_calls (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, call_key TEXT NOT NULL, kind TEXT NOT NULL,
            attempted_at TEXT NOT NULL, status TEXT NOT NULL, cost_usd REAL NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS news_classifications (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, call_key TEXT NOT NULL, player_id INTEGER NOT NULL,
            classified_at TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS news_scores (
            classification_seq INTEGER PRIMARY KEY, scored_at TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS news_pushes (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, classification_seq INTEGER NOT NULL, player_id INTEGER NOT NULL,
            attempted_at TEXT NOT NULL, status TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS news_discarded (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, call_key TEXT NOT NULL, player_id INTEGER NOT NULL,
            discarded_at TEXT NOT NULL, payload TEXT NOT NULL);
    ''')
    for table in TABLES:
        for action in ('UPDATE', 'DELETE'):
            db.execute(f'''CREATE TRIGGER IF NOT EXISTS {table}_no_{action.lower()}
                BEFORE {action} ON {table} BEGIN SELECT RAISE(ABORT, 'append only'); END''')
    db.commit()


def has_tables(db):
    return set(TABLES) <= {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


# -- budget: reserve, then settle (judge's pattern) ------------------------------------------------

def spent(db, day):
    """Claude dollars today; Codex rows cost 0."""
    if not has_tables(db):
        return 0.0
    return round(sum(cost for stamp, cost in db.execute('SELECT attempted_at,cost_usd FROM news_calls')
                     if pacific_day(stamp) == day), 4)


def codex_calls(db, day):
    """Codex calls started today (their reserved rows)."""
    if not has_tables(db):
        return 0
    return sum(1 for stamp, raw in db.execute("SELECT attempted_at,payload FROM news_calls WHERE status='reserved'")
               if json.loads(raw).get('provider') == 'codex' and pacific_day(stamp) == day)


def claim(db, key, kind, now, *, call_budget=CALL_BUDGET_USD, daily_budget=DAILY_BUDGET_USD):
    """Reserve one Claude call's allowance atomically: the allowance, or None past today's cap."""
    if db.in_transaction:
        db.commit()
    with db:
        db.execute('BEGIN IMMEDIATE')
        amount = min(call_budget, round(daily_budget - spent(db, pacific_day(now)), 2))
        if amount < MIN_ALLOWANCE_USD:
            return None
        db.execute('INSERT INTO news_calls(call_key,kind,attempted_at,status,cost_usd,payload) VALUES(?,?,?,?,?,?)',
                   (key, kind, now.isoformat(), 'reserved', amount, json.dumps({'provider': 'claude', 'model': MODEL})))
    return amount


def claim_codex(db, key, kind, now, *, daily_calls=CODEX_DAILY_CALLS, model=CODEX_MODEL):
    """Reserve one Codex call against today's call count: True, or False past the cap."""
    if db.in_transaction:
        db.commit()
    with db:
        db.execute('BEGIN IMMEDIATE')
        if codex_calls(db, pacific_day(now)) >= daily_calls:
            return False
        db.execute('INSERT INTO news_calls(call_key,kind,attempted_at,status,cost_usd,payload) VALUES(?,?,?,?,?,?)',
                   (key, kind, now.isoformat(), 'reserved', 0.0, json.dumps({'provider': 'codex', 'model': model})))
    return True


def record(db, key, kind, now, status, cost, payload):
    with db:
        db.execute('INSERT INTO news_calls(call_key,kind,attempted_at,status,cost_usd,payload) VALUES(?,?,?,?,?,?)',
                   (key, kind, now.isoformat(), status, float(cost or 0), json.dumps(payload)))


# -- who and what we tell the model ------------------------------------------------------------------

def latest_feed(db):
    """{player id: report} from the newest saved injury-feed snapshot, and its observed time."""
    if 'injury_feed_snapshots' not in {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}:
        return None, {}
    row = db.execute('SELECT observed_at,payload FROM injury_feed_snapshots ORDER BY observed_at DESC LIMIT 1').fetchone()
    if not row:
        return None, {}
    return row[0], {int(pid): r for pid, r in (json.loads(row[1]).get('players') or {}).items()}


def espn_entry(report, fantasy=None):
    """What we pass the model, and what change detection compares."""
    entry = {k: (report or {}).get(k) for k in ('status', 'type', 'return_date', 'date')} if report else None
    return {'fantasy_status': fantasy, 'feed': entry}


def subjects(store):
    """Our roster from Radar's saved snapshot, then each trade watch's get player; ESPN entries attached."""
    _, feed = latest_feed(store.db)
    rows = {}
    for card in out_starter.load(store).get('roster_review') or []:
        rows[card['id']] = {'id': card['id'], 'name': card['name'], 'role': 'ours',
                            'espn': espn_entry(feed.get(card['id']), card.get('injury')),
                            'ir': card.get('slot') == out_starter.IR_SLOT}
    for watch in trade_watch.watches(store):
        get = watch.get('get') or {}
        if get.get('id') and get['id'] not in rows:
            rows[get['id']] = {'id': get['id'], 'name': get['name'], 'role': 'trade_watch',
                               'espn': espn_entry(feed.get(get['id']))}
    return list(rows.values())


def latest(db, since=None):
    """Each player's newest classification: {player id: row}."""
    if not has_tables(db):
        return {}
    found = {}
    for seq, pid, stamp, raw in db.execute('SELECT seq,player_id,classified_at,payload FROM news_classifications '
                                           'ORDER BY seq'):
        if since is None or utc(stamp) >= since:
            found[pid] = {'seq': seq, 'player_id': pid, 'classified_at': stamp, **json.loads(raw)}
    return found


def _tables(db):
    return {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def context(db, now):
    """({player id: official-report status}, flagged ids, {player id: alert-tier reasons}) from absence-v1's
    newest run and the last week's limbo events, by SQL. A player with no absence record has official status
    None. Every absence record or limbo event flags him; a non-injury absence or a limbo event is alert tier."""
    tables, official, flagged, reasons = _tables(db), {}, set(), {}
    if 'absence_runs' in tables:
        row = db.execute('SELECT payload FROM absence_runs ORDER BY seq DESC LIMIT 1').fetchone()
        for rec in json.loads(row[0]).get('records', []) if row else []:
            official[rec['id']] = (rec.get('official') or {}).get('status')
            flagged.add(rec['id'])
            if rec.get('non_injury'):
                reasons.setdefault(rec['id'], []).append('non_injury')
    if 'limbo_events' in tables:
        for pid, in db.execute('SELECT player_id FROM limbo_events WHERE observed_at>=?',
                               ((now - timedelta(days=7)).isoformat(),)):
            flagged.add(pid)
            if 'limbo' not in reasons.get(pid, []):
                reasons.setdefault(pid, []).append('limbo')
    return official, flagged, reasons


# -- alert tier and sticky alerts ------------------------------------------------------------------------

def is_alert(row):
    return row['status_class'] in ALERT or bool(row['conflicts_espn'])


def is_opus(provider, model):
    """Only Claude Opus may downgrade an alert. Rows from before providers were recorded were Opus."""
    return provider == 'claude' and 'opus' in (model or '')


def standing(db):
    """{player id: his standing alert row}: the newest alert classification not since downgraded by Opus.
    A non-Opus non-alert row (recorded before alerts were sticky, e.g. Terra's Murray row of 2026-11-14)
    leaves it standing."""
    if not has_tables(db):
        return {}
    found = {}
    for seq, pid, stamp, raw in db.execute('SELECT seq,player_id,classified_at,payload FROM news_classifications '
                                           'ORDER BY seq'):
        row = {'seq': seq, 'classified_at': stamp, **json.loads(raw)}
        if is_alert(row):
            found[pid] = row
        elif is_opus(row.get('provider', 'claude'), row.get('model', MODEL)):
            found.pop(pid, None)
    return found


def tier(db, players, reasons):
    """{player id: why he is alert tier}: a standing alert, context()'s non-injury and limbo reasons, and
    our IR slot. Everyone else is routine."""
    alerts_now, found = standing(db), {}
    for p in players:
        why = (['alert'] if p['id'] in alerts_now else []) + list(reasons.get(p['id'], [])) + (
            ['ir'] if p.get('ir') else [])
        if why:
            found[p['id']] = why
    return found


def newer_source(row, alert):
    """Does `row` cite a source published after the alert's? Against the alert's newest dated source, or
    its Pacific classification day when none of its sources is dated (then that day or later counts)."""
    dated = [s['published'] for s in alert.get('sources') or [] if s.get('published')]
    published = [s['published'] for s in row['sources'] if s.get('published')]
    if dated:
        return any(d > max(dated) for d in published)
    return any(d >= pacific_day(alert['classified_at']).isoformat() for d in published)


def sticky(row, alert, provider, model):
    """Why this answer may not replace the standing alert, or None when it may be recorded."""
    if alert is None or is_alert(row):
        return None
    if not is_opus(provider, model):
        return 'non_opus_downgrade'
    return None if newer_source(row, alert) else 'no_newer_source'


def hurt(p):
    return bool(p['espn']['feed'] or p['espn']['fantasy_status'] not in (None, 'ACTIVE'))


def changed(prev, p):
    """His ESPN entry, or his official-report status, differs from the one his last classification saw.
    Classifications from before the official status was saved compare on ESPN alone."""
    return prev['espn'] != p['espn'] or ('official' in prev and prev['official'] != p.get('official'))


def half_day(now):
    """Start of the current twice-daily window (07:00 or 15:00 Pacific)."""
    local = utc(now).astimezone(pundits.PACIFIC)
    hour = TWICE_DAILY[1] if local.hour >= TWICE_DAILY[1] else TWICE_DAILY[0]
    return local.replace(hour=hour, minute=0, second=0, microsecond=0)


def sweep_due(db, now, sweep_every=SWEEP_EVERY):
    swept = db.execute("SELECT MAX(attempted_at) FROM news_calls WHERE kind='sweep' "
                       "AND status IN ('planned','reserved')").fetchone()[0] if has_tables(db) else None
    return swept is None or utc(swept) <= now - sweep_every


def covered(db, now):
    """Players a targeted call classified within TARGETED_COVER."""
    if not has_tables(db):
        return set()
    return {pid for pid, key in db.execute('SELECT player_id,call_key FROM news_classifications WHERE classified_at>=?',
                                           ((now - TARGETED_COVER).isoformat(),)) if key.startswith(('targeted:', 'confirm:'))}


def plan(db, players, now, *, flagged=frozenset(), also=(), sweep_every=SWEEP_EVERY):
    """(kind, players to search, {reason: [ids skipped]}) for one scheduled run; kind is None when nothing is due.

    Candidates are classified players whose ESPN or official entry changed and `also` (absence and limbo
    events), plus everyone when a sweep is due. Skips, in order: a targeted call covered him within the hour
    (`targeted_recent`); a classification under FRESH old with nothing changed (`fresh`); a routine healthy
    player (healthy, no ESPN entry, no absence or limbo flag, not a trade-watch target) already searched in
    this half-day (`healthy_twice_daily`). Each player appears once, so a run never searches him twice."""
    last, recent, sweep = latest(db), covered(db, now), sweep_due(db, now, sweep_every)
    search, skipped = [], {}
    for p in players:
        prev = last.get(p['id'])
        moved = prev is not None and changed(prev, p)
        if not (sweep or moved or p['id'] in also):
            continue
        reason = None
        if p['id'] in recent:
            reason = 'targeted_recent'
        elif moved or p['id'] in also:
            pass
        elif prev and utc(prev['classified_at']) > now - FRESH:
            reason = 'fresh'
        elif (prev and prev['status_class'] == 'healthy' and not hurt(p) and p['id'] not in flagged
              and p['role'] == 'ours' and utc(prev['classified_at']) >= half_day(now)):
            reason = 'healthy_twice_daily'
        if reason:
            skipped.setdefault(reason, []).append(p['id'])
        else:
            search.append(p)
    # Changed and ESPN-hurt players go first, so a capped day still covers them.
    search.sort(key=lambda p: (not (p['id'] in last and changed(last[p['id']], p)), not hurt(p), p['name']))
    return ('sweep' if sweep else 'targeted' if search else None), search, skipped


# -- the call ------------------------------------------------------------------------------------------

def private_dir():
    path = data_dir() / 'news' / 'run'
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    return path


def codex_command(workdir, schema_path, model=CODEX_MODEL):
    """`codex exec` with web search in a read-only sandbox, rooted in an empty private directory, without
    the user's config (no MCP servers or plugins) and without app, browser or computer-use tools."""
    return [CODEX, 'exec', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '--ignore-rules',
            '--disable', 'apps', '--disable', 'browser_use', '--disable', 'computer_use', '-m', model,
            '-s', 'read-only', '-c', 'tools.web_search=true', '-C', str(workdir), '--color', 'never',
            '--output-schema', str(schema_path), '--json', '-']


def call_codex(batch, today, *, run=subprocess.run, model=CODEX_MODEL):
    """One `codex exec` call: (output or None, usage or None, status). Its final message is the JSON answer;
    a non-JSON message comes back as the raw text so validation rejects it. Stderr is never kept."""
    root = data_dir() / 'news' / 'codex'
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    schema_path = root / 'schema.json'
    schema_path.write_text(json.dumps(schema()))
    text = PROMPT + '\n\nPlayers JSON follows. Classify each.\n\n' + json.dumps(
        {'today': today, 'players': [{'player_id': p['id'], 'name': p['name'], 'espn': p['espn']} for p in batch]})
    with tempfile.TemporaryDirectory(dir=root) as workdir:
        proc = run(codex_command(workdir, schema_path, model), input=text, cwd=workdir, capture_output=True,
                   text=True, timeout=CODEX_TIMEOUT)
    message, usage, failed = None, None, None
    for line in proc.stdout.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        item = event.get('item') or {}
        if event.get('type') == 'item.completed' and item.get('type') == 'agent_message':
            message = item.get('text')
        elif event.get('type') == 'turn.completed':
            usage = event.get('usage')
        elif event.get('type') in ('turn.failed', 'error'):
            failed = event['type']
    if proc.returncode or failed:
        return None, usage, f'codex-exit-{proc.returncode}' if proc.returncode else failed
    if not isinstance(message, str):
        return None, usage, 'no-message'
    try:
        return json.loads(message), usage, 'ok'
    except ValueError:
        return message, usage, 'ok'


def command(budget, model=MODEL):
    return [CLAUDE, '-p', '--model', model, '--input-format', 'stream-json', '--output-format', 'stream-json',
            '--verbose', '--no-session-persistence', '--system-prompt', PROMPT, '--tools', 'WebSearch',
            '--allowedTools', 'WebSearch', '--no-chrome', '--max-turns', str(MAX_TURNS),
            '--max-budget-usd', f'{budget:.2f}', '--safe-mode', '--strict-mcp-config', '--setting-sources', '',
            '--json-schema', json.dumps(schema(), separators=(',', ':'))]


def call(batch, today, *, budget, run=subprocess.run, model=MODEL):
    """One headless call in an empty private directory: (output or None, cost or None, status)."""
    text = 'Players JSON follows. Classify each.\n\n' + json.dumps(
        {'today': today, 'players': [{'player_id': p['id'], 'name': p['name'], 'espn': p['espn']} for p in batch]})
    payload = {'type': 'user', 'message': {'role': 'user', 'content': [{'type': 'text', 'text': text}]}}
    proc = run(command(budget, model), input=json.dumps(payload) + '\n', cwd=private_dir(), capture_output=True,
               text=True, timeout=CLAUDE_TIMEOUT)
    result = None
    for line in proc.stdout.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if event.get('type') == 'result':
            result = event
    if result is None:
        return None, None, f'model-exit-{proc.returncode}'
    cost = result.get('total_cost_usd')
    cost = float(cost) if isinstance(cost, (int, float)) else None
    output = result.get('structured_output')
    if result.get('subtype') != 'success' or result.get('is_error') or not isinstance(output, dict):
        return None, cost, str(result.get('subtype') or 'model-error')[:40]
    return output, cost, 'ok'


def _iso(value):
    if not isinstance(value, str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}', value):
        raise ValueError('date')
    return date.fromisoformat(value).isoformat()


def validate(output, batch):
    """Strict: one entry per batch player, every field present and in range, or ValueError."""
    if not isinstance(output, dict) or set(output) != {'players'} or not isinstance(output['players'], list):
        raise ValueError('fields')
    wanted = {p['id'] for p in batch}
    rows = output['players']
    ids = [r.get('player_id') if isinstance(r, dict) else None for r in rows]
    if len(ids) != len(set(ids)) or set(ids) != wanted:
        raise ValueError('players')
    keys = set(schema()['properties']['players']['items']['properties'])
    cleaned = {}
    for r in rows:
        # minutes_limit (news-limit, 2026-11-22) may be missing from an answer written to the older schema.
        if set(r) - {'minutes_limit'} != keys - {'minutes_limit'} or r['status_class'] not in CLASSES \
                or r['return_basis'] not in BASES:
            raise ValueError('entry')
        limit = r.get('minutes_limit')
        if limit is not None and (isinstance(limit, bool) or not isinstance(limit, int) or not 0 < limit <= 48):
            raise ValueError('minutes_limit')
        back = None if r['expected_return'] is None else _iso(r['expected_return'])
        if (back is None) != (r['return_basis'] == 'none'):
            raise ValueError('return_basis')
        if not isinstance(r['conflicts_espn'], bool):
            raise ValueError('conflicts_espn')
        confidence = r['confidence']
        if isinstance(confidence, bool) or not isinstance(confidence, (int, float)) or not 0 <= confidence <= 1:
            raise ValueError('confidence')
        summary = r['summary']
        if not isinstance(summary, str) or not summary.strip() or len(summary.split()) > SUMMARY_WORDS:
            raise ValueError('summary')
        sources = r['sources']
        if not isinstance(sources, list) or len(sources) > MAX_SOURCES or (not sources and r['status_class'] != 'healthy'):
            raise ValueError('sources')
        kept = []
        for s in sources:
            if (not isinstance(s, dict) or set(s) != {'url', 'outlet', 'published'} or not isinstance(s['url'], str)
                    or not re.fullmatch(r'https?://[^\s"<>]{4,500}', s['url'])
                    or not isinstance(s['outlet'], str) or not 0 < len(s['outlet'].strip()) <= 60):
                raise ValueError('source')
            kept.append({'url': s['url'], 'outlet': ' '.join(s['outlet'].split()),
                         'published': None if s['published'] is None else _iso(s['published'])})
        cleaned[r['player_id']] = {'status_class': r['status_class'], 'expected_return': back,
                                   'return_basis': r['return_basis'], 'minutes_limit': limit,
                                   'conflicts_espn': r['conflicts_espn'],
                                   'summary': ' '.join(re.sub(r'["“”]', '', summary).split())[:300],
                                   'sources': kept, 'confidence': round(float(confidence), 3)}
    return cleaned


def attempt(db, batch, kind, now, provider, *, run=subprocess.run, call_budget=CALL_BUDGET_USD,
            daily_budget=DAILY_BUDGET_USD, codex_daily_calls=CODEX_DAILY_CALLS, model=None):
    """Claim, call, validate, freeze on one provider. A Claude timeout or unknown cost keeps the whole
    reservation counted; a Codex call counts once against the day's calls whatever happens."""
    model = model or (CODEX_MODEL if provider == 'codex' else MODEL)
    key = f'{kind}:{provider}:{model}:{now.isoformat()}:{batch[0]["id"]}'
    if provider == 'codex':
        if not claim_codex(db, key, kind, now, daily_calls=codex_daily_calls, model=model):
            return {'call': key, 'kind': kind, 'provider': provider, 'model': model, 'status': 'daily_cap',
                    'players': [p['name'] for p in batch], 'ids': [p['id'] for p in batch], 'cost': 0.0}
        reserved = 0.0
    else:
        reserved = claim(db, key, kind, now, call_budget=call_budget, daily_budget=daily_budget)
        if reserved is None:
            return {'call': key, 'kind': kind, 'provider': provider, 'model': model, 'status': 'daily_cap',
                    'players': [p['name'] for p in batch], 'ids': [p['id'] for p in batch], 'cost': 0.0}
    started, usage, cost = time.monotonic(), None, None
    try:
        if provider == 'codex':
            output, usage, status = call_codex(batch, pacific_day(now).isoformat(), run=run, model=model)
            cost = 0.0
        else:
            output, cost, status = call(batch, pacific_day(now).isoformat(), budget=reserved, run=run, model=model)
    except subprocess.TimeoutExpired:
        output, status = None, 'TimeoutExpired'
    except OSError as error:  # Never started: nothing was charged.
        output, cost, status = None, 0.0, type(error).__name__
    charged = reserved if cost is None else cost
    meta = {'provider': provider, 'model': model, 'reserved': reserved, 'cost_usd': cost,
            'seconds': round(time.monotonic() - started, 1), 'usage': usage, 'players': [p['id'] for p in batch]}

    def finish(state, **extra):
        record(db, key, kind, now, state, charged - reserved, {**meta, **extra})
        return {'call': key, 'kind': kind, 'provider': provider, 'model': model, 'status': state,
                'players': [p['name'] for p in batch], 'ids': [p['id'] for p in batch], 'cost': round(charged, 4), 'seconds': meta['seconds'],
                'tokens': (usage or {}).get('input_tokens', 0) + (usage or {}).get('output_tokens', 0) if usage else None,
                **extra}
    if output is None:
        return finish('model_error', error=status)
    try:
        cleaned = validate(output, batch)
    except ValueError as error:
        return finish('invalid_output', error=str(error)[:40], raw=output)
    alerts_now, discarded, confirm = standing(db), {}, []
    with db:
        for p in batch:
            row = {**cleaned[p['id']], 'name': p['name'], 'role': p['role'], 'espn': p['espn'],
                   'official': p.get('official'), 'provider': provider, 'model': model, 'version': VERSION}
            alert = alerts_now.get(p['id'])
            reason = sticky(row, alert, provider, model)
            if reason:  # Kept visible, never his class: the standing alert stays newest.
                db.execute('INSERT INTO news_discarded(call_key,player_id,discarded_at,payload) VALUES(?,?,?,?)',
                           (key, p['id'], now.isoformat(), json.dumps(
                               {**row, 'reason': reason, 'alert_seq': alert['seq'],
                                'alert_class': alert['status_class']})))
                discarded[p['name']] = reason
                if reason == 'non_opus_downgrade':
                    confirm.append(p['id'])
                continue
            db.execute('INSERT INTO news_classifications(call_key,player_id,classified_at,payload) VALUES(?,?,?,?)',
                       (key, p['id'], now.isoformat(), json.dumps(row)))
    extra = {'discarded': discarded, 'confirm': confirm} if discarded else {}
    return finish('done', classes={p['name']: cleaned[p['id']]['status_class'] for p in batch}, **extra)


def classify(db, batch, kind, now, *, provider=None, run=subprocess.run, **caps):
    """Routine Terra -> Opus -> Sol; alert Opus -> Sol. Each fallback runs once, with the
    existing provider caps. Sol cannot clear a standing alert. A Codex cap stops the chain."""
    provider = provider or PROVIDER
    first = attempt(db, batch, kind, now, provider, run=run, **caps)
    results = [first]
    if provider == 'codex':
        if first['status'] not in ('model_error', 'invalid_output'):
            return results
    elif first['status'] in ('model_error', 'invalid_output', 'daily_cap'):
        return results + [attempt(db, batch, kind, now, 'codex', model=SOL_MODEL, run=run, **caps)]
    else:
        return results
    for i in range(0, len(batch), BATCH['claude']):
        part = batch[i:i + BATCH['claude']]
        opus = attempt(db, part, kind, now, 'claude', run=run, **caps)
        results.append(opus)
        if opus['status'] in ('model_error', 'invalid_output', 'daily_cap'):
            results.append(attempt(db, part, kind, now, 'codex', model=SOL_MODEL, run=run, **caps))
            if results[-1]['status'] == 'daily_cap':
                break
    return results


# -- pushes --------------------------------------------------------------------------------------------

def alerts(db):
    """Each player's newest classification when it entered the alert state (an ALERT class or conflicts_espn)
    from outside it, or became season_ending. A move between alert states (away_from_team to indefinite, a
    conflict flipping while away) is Opus rewording one story and does not push (owner 2026-11-26: Murray's
    trade request pushed five times in three days). Older triggers are superseded by the newer
    classification. "Before" skips non-Opus non-alert rows, which never ended an alert, so an Opus
    reconfirmation after one does not push again. Returns (seq, player_id, row, final)."""
    rows = {}
    for seq, pid, raw in db.execute('SELECT seq,player_id,payload FROM news_classifications ORDER BY seq'):
        rows.setdefault(pid, []).append((seq, json.loads(raw)))
    found = []
    for pid, history in rows.items():
        seq, new = history[-1]
        old = history[-2][1] if len(history) > 1 else None
        for _, row in reversed(history[:-1]):  # A legacy non-Opus downgrade did not end the alert before it.
            if is_alert(row) or is_opus(row.get('provider', 'claude'), row.get('model', MODEL)):
                old = row
                break
        entered = is_alert(new) and not (old and is_alert(old))
        final = new['status_class'] == 'season_ending' and not (old and old['status_class'] == 'season_ending')
        if entered or final:
            found.append((seq, pid, new, final))
    return found


def message(row):
    """(title, text): name, class and one short reason; never values, odds or prices."""
    feed = (row.get('espn') or {}).get('feed') or {}
    if row['conflicts_espn']:
        espn = ' '.join(filter(None, [feed.get('status') or 'nothing',
                                      feed.get('return_date') and f"back {feed['return_date']}"]))
        reason = f'ESPN says {espn}; reporting differs.'
    else:
        reason = row['summary'] if len(row['summary']) <= 140 else row['summary'][:137].rstrip() + '...'
    return 'Courtside: news', f"{row['name']}: {LABELS[row['status_class']]}. {reason}"


def push(db, now, *, opener=urllib.request.urlopen):
    """One ntfy message per alert; a failed send retries next run while it is still the newest. A player
    pushed in the last REPUSH_AFTER is not pushed again when he re-enters an alert (Opus calling him
    day-to-day for one sweep, then away again); the skip is recorded as 'repeat'. season_ending always pushes."""
    done = {seq for seq, in db.execute("SELECT classification_seq FROM news_pushes WHERE status IN ('sent','repeat')")}
    last = {pid: utc(at) for pid, at in db.execute(
        "SELECT player_id, MAX(attempted_at) FROM news_pushes WHERE status='sent' GROUP BY player_id")}
    results = []
    for seq, pid, row, final in alerts(db):
        if seq in done:
            continue
        if not final and pid in last and now - last[pid] < REPUSH_AFTER:
            status = 'repeat'
        else:
            status = 'sent' if out_starter.push(*message(row), priority='default', opener=opener) else 'failed'
        with db:
            db.execute('INSERT INTO news_pushes(classification_seq,player_id,attempted_at,status) VALUES(?,?,?,?)',
                       (seq, pid, now.isoformat(), status))
        results.append({'player': row['name'], 'class': row['status_class'], 'push': status})
    return results


# -- prospective scoring -------------------------------------------------------------------------------

def _account(db):
    rows = db.execute('SELECT id,season FROM accounts').fetchall()
    return rows[0] if len(rows) == 1 else None


def first_back(box, after):
    """ET date of the first played game tipping after `after`, from trade_watch.games rows."""
    played = [tip for tip, _, dnp in box if tip > after and not dnp]
    return played[0].astimezone(ET).date() if played else None


def grade(row, box, now):
    """Settled after SCORE_DAYS: played within 7 and 14 days, and the first game back against
    expected_return and ESPN's return date, each a hit within RETURN_TOLERANCE days. None until then."""
    at = utc(row['classified_at'])
    if now < at + timedelta(days=SCORE_DAYS):
        return None
    if not box:
        return {'status': 'void', 'reason': 'no saved box lines for this player'}
    back = first_back(box, at)
    start = at.astimezone(ET).date()
    days = (back - start).days if back else None
    espn_date = ((row.get('espn') or {}).get('feed') or {}).get('return_date')

    def hit(expected):
        if not expected:
            return None
        expected = date.fromisoformat(expected[:10])
        if back is None:  # Not back yet: a miss once the window has passed, else still open.
            return 0 if now.astimezone(ET).date() > expected + timedelta(days=RETURN_TOLERANCE) else None
        return int(abs((back - expected).days) <= RETURN_TOLERANCE)
    return {'status': 'scored', 'day': start.isoformat(), 'status_class': row['status_class'],
            'first_back': back.isoformat() if back else None,
            'played_7': int(days is not None and days <= 7), 'played_14': int(days is not None and days <= 14),
            'return_hit': hit(row['expected_return']), 'espn_return_hit': hit(espn_date)}


def settle(db, now):
    """Grade the first classification per player per Pacific day once its window has passed."""
    if not has_tables(db):
        return 0
    account = _account(db)
    if account is None:
        return 0
    scored = {s for s, in db.execute('SELECT classification_seq FROM news_scores')}
    seen, count = set(), 0
    for seq, pid, stamp, raw in db.execute('SELECT seq,player_id,classified_at,payload FROM news_classifications '
                                           'ORDER BY seq').fetchall():
        day_key = (pid, pacific_day(stamp))
        if day_key in seen:
            continue
        seen.add(day_key)
        if seq in scored:
            continue
        result = grade({'classified_at': stamp, **json.loads(raw)},
                       trade_watch.games(db, account[0], account[1], pid, now), now)
        if result is None:
            continue
        with db:
            db.execute('INSERT OR IGNORE INTO news_scores VALUES(?,?,?)',
                       (seq, now.isoformat(), json.dumps({**result, 'version': VERSION})))
        count += 1
    return count


def scorecard(db):
    """Per class: frozen days, scored, played within 7/14 days; return hits against ESPN's date. Display only."""
    card = {}
    if not has_tables(db):
        return card
    for raw, in db.execute('SELECT payload FROM news_scores'):
        s = json.loads(raw)
        if s['status'] != 'scored':
            continue
        c = card.setdefault(s['status_class'], {'scored': 0, 'played_7': 0, 'played_14': 0, 'return': [], 'espn': []})
        c['scored'] += 1
        c['played_7'] += s['played_7']
        c['played_14'] += s['played_14']
        if s['return_hit'] is not None and s['espn_return_hit'] is not None:
            c['return'].append(s['return_hit'])
            c['espn'].append(s['espn_return_hit'])
    return {k: {'scored': c['scored'], 'played_7': round(c['played_7'] / c['scored'], 3),
                'played_14': round(c['played_14'] / c['scored'], 3), 'paired_returns': len(c['return']),
                'return_hit': round(sum(c['return']) / len(c['return']), 3) if c['return'] else None,
                'espn_return_hit': round(sum(c['espn']) / len(c['espn']), 3) if c['espn'] else None,
                'status': 'unproven'} for k, c in card.items()}


# -- runs and reads ------------------------------------------------------------------------------------

def run(store, now=None, *, force=False, only=None, also=(), ask_models=True, run=subprocess.run,
        opener=urllib.request.urlopen, provider=None, call_budget=CALL_BUDGET_USD, daily_budget=DAILY_BUDGET_USD,
        codex_daily_calls=CODEX_DAILY_CALLS):
    """One scheduled step: one plan of targeted and swept players within the caps; settle; push.
    `only` (player ids) is the owner's manual run: those players now, ignoring the schedule and the skips.
    `also` (player ids) joins as targeted: absence-v1's first non-injury absence, limbo-events' team change."""
    now = utc(now or pundits.now_utc())
    provider = provider or PROVIDER
    db = store.db
    init(db)
    if not force and only is None and not in_window(now):
        return {'version': VERSION, 'skipped': 'outside 07:00-23:00 Pacific', 'as_of': now.isoformat()}
    official, flagged, reasons = context(db, now)
    players = [{**p, 'official': official.get(p['id'])} for p in subjects(store)]
    alert_tier = tier(db, players, reasons)
    skipped = {}
    if only is not None:
        missing = set(only) - {p['id'] for p in players}
        if missing:
            raise ValueError(f'Not on our roster or a trade watch: {sorted(missing)}')
        kind, group = 'manual', [p for p in players if p['id'] in set(only)]
    else:
        kind, group, skipped = plan(db, players, now, flagged=flagged, also=set(also))
    calls, capped = [], False
    if ask_models and kind == 'sweep':  # The sweep row marks the sweep and says why each skip was skipped.
        record(db, f'sweep:{now.isoformat()}', 'sweep', now, 'planned', 0.0,
               {'provider': provider, 'searched': [p['id'] for p in group], 'skipped': skipped})
    caps = {'call_budget': call_budget, 'daily_budget': daily_budget, 'codex_daily_calls': codex_daily_calls}

    def batches(players, on, label):
        """Calls in batches sized for the provider; False once a cap stopped them."""
        size = BATCH['codex' if on == 'codex' else 'claude']
        capped = False
        for i in range(0, len(players), size):
            results = classify(db, players[i:i + size], label, now, provider=on, run=run, **caps)
            calls.extend(results)
            capped = capped or any(c['status'] == 'daily_cap' for c in results)
            if results[-1]['status'] == 'daily_cap':
                return False
        return not capped

    if ask_models and group:
        # Alert tier first, on Claude Opus under its dollar caps; routine players on the configured provider.
        alerted = [p for p in group if p['id'] in alert_tier]
        routine = [p for p in group if p['id'] not in alert_tier]
        capped = not batches(alerted, 'claude', kind)
        if routine and not batches(routine, provider, kind):
            capped = True
        # A non-Opus answer refused by a sticky alert gets an Opus confirmation now, unless Opus already attempted him this run.
        opus_seen = {pid for c in calls if c['provider'] == 'claude'
                     for pid in c.get('ids', [])}
        confirm = [p for p in group if p['id'] in {pid for c in calls for pid in c.get('confirm', [])}
                   and p['id'] not in opus_seen]
        if confirm and not batches(confirm, 'claude', 'confirm'):
            capped = True
    return {'version': VERSION, 'as_of': now.isoformat(), 'covered': len(players), 'provider': provider,
            'alert_tier': {p['name']: alert_tier[p['id']] for p in players if p['id'] in alert_tier},
            'searched': len(group) if ask_models else 0,
            'skipped': {reason: len(ids) for reason, ids in skipped.items()}, 'calls': calls,
            'budget_exhausted': capped, 'scores_settled': settle(db, now), 'pushes': push(db, now, opener=opener),
            'spent_today': spent(db, pacific_day(now)), 'codex_calls_today': codex_calls(db, pacific_day(now))}


def display(db, now=None):
    """Eye-test rows: each player's classification from the last SHOW_FOR, for a tag and its sources."""
    now = utc(now or pundits.now_utc())
    shown = {}
    for pid, row in latest(db, since=now - SHOW_FOR).items():
        shown[pid] = {k: row.get(k) for k in ('status_class', 'expected_return', 'return_basis', 'minutes_limit',
                                              'conflicts_espn',
                                              'summary', 'sources', 'confidence', 'classified_at')}
        shown[pid]['label'] = LABELS[row['status_class']]
    return shown


def suggestions(store, now=None):
    """Owner no-timeline suggestions: our players the news calls open-ended or longer than ESPN says.
    Suggestions only; `courtside policy --no-timeline` is the owner's call and the watch never sets it."""
    from .roster_policy import get_policy, no_timeline
    now = utc(now or pundits.now_utc())
    set_already = no_timeline(get_policy(store))
    found = []
    for pid, row in latest(store.db, since=now - SHOW_FOR).items():
        if row.get('role') != 'ours' or pid in set_already or row['status_class'] not in ALERT:
            continue
        espn = ((row.get('espn') or {}).get('feed') or {}).get('return_date')
        expected = row['expected_return']
        if expected and espn and expected <= espn:
            continue
        until = expected or (pacific_day(now) + timedelta(days=14)).isoformat()
        found.append({'id': pid, 'name': row['name'], 'status_class': row['status_class'],
                      'label': LABELS[row['status_class']], 'espn_return': espn, 'until': until,
                      'command': f'courtside policy --no-timeline "{row["name"]}" --until {until}'})
    return found


def report(store, now=None):
    db = store.db
    now = utc(now or pundits.now_utc())
    rows = [{'id': pid, 'name': r['name'], 'role': r.get('role'), **{k: r.get(k) for k in (
        'status_class', 'expected_return', 'return_basis', 'conflicts_espn', 'summary', 'sources', 'confidence',
        'classified_at', 'espn')}} for pid, r in latest(db).items()]
    sweep = db.execute("SELECT attempted_at,payload FROM news_calls WHERE kind='sweep' AND status='planned' "
                       "ORDER BY seq DESC LIMIT 1").fetchone() if has_tables(db) else None
    _, _, reasons = context(db, now)
    players = subjects(store)
    alert_tier = tier(db, players, reasons)
    discarded = [{'name': d['name'], 'at': stamp, 'provider': d['provider'], 'status_class': d['status_class'],
                  'reason': d['reason'], 'alert_class': d['alert_class']}
                 for stamp, d in ((stamp, json.loads(raw)) for stamp, raw in db.execute(
                     'SELECT discarded_at,payload FROM news_discarded ORDER BY seq'))
                 if utc(stamp) >= now - SHOW_FOR] if has_tables(db) else []
    return {'version': VERSION, 'read_only': True, 'status': 'unproven, display only',
            'spend_today': spent(db, pacific_day(now)), 'codex_calls_today': codex_calls(db, pacific_day(now)),
            'caps': {'provider': PROVIDER, 'codex_model': CODEX_MODEL, 'codex_daily_calls': CODEX_DAILY_CALLS,
                     'codex_timeout_s': CODEX_TIMEOUT, 'fallback_model': MODEL, 'sol_fallback_model': SOL_MODEL,
                     'daily_usd': DAILY_BUDGET_USD,
                     'call_usd': CALL_BUDGET_USD, 'alert_tier_model': MODEL},
            'alert_tier': {p['name']: alert_tier[p['id']] for p in players if p['id'] in alert_tier},
            'discarded': discarded,
            'last_sweep': ({'at': sweep[0], 'searched': len(json.loads(sweep[1])['searched']),
                            'skipped': {k: len(v) for k, v in json.loads(sweep[1])['skipped'].items()}}
                           if sweep else None),
            'players': sorted(rows, key=lambda r: (r['status_class'] == 'healthy', r['name'])),
            'suggestions': suggestions(store, now), 'scorecard': scorecard(db)}


def text(result):
    lines = []
    for r in result['players']:
        espn = (r.get('espn') or {}).get('feed') or {}
        back = f"back {r['expected_return']} ({r['return_basis']})" if r['expected_return'] else 'no return date'
        outlets = ', '.join(dict.fromkeys(s['outlet'] for s in r['sources'])) or 'no sources'
        lines.append(f"{r['name']}: {LABELS[r['status_class']]} · {back} · ESPN {espn.get('status') or 'nothing'}"
                     f"{' back ' + espn['return_date'] if espn.get('return_date') else ''}"
                     f"{' · CONFLICTS ESPN' if r['conflicts_espn'] else ''} · {r['confidence']:.0%} · {outlets}"
                     f" · {r['classified_at'][:16]}")
        lines.append(f"    {r['summary']}")
    for d in result.get('discarded', []):
        lines.append(f"discarded {d['at'][:16]}: {d['name']} {LABELS[d['status_class']]} from {d['provider']} "
                     f"({DISCARDS[d['reason']]}; stays {LABELS[d['alert_class']]})")
    if result.get('alert_tier'):
        lines.append('alert tier (Opus): ' + ', '.join(f"{name} ({', '.join(why)})"
                                                       for name, why in result['alert_tier'].items()))
    for s in result['suggestions']:
        lines.append(f"suggest (owner decides): {s['command']}  # {s['label']}, ESPN back {s['espn_return'] or 'none'}")
    sweep = result.get('last_sweep')
    if sweep:
        skips = ', '.join(f"{SKIPS[k]} {n}" for k, n in sweep['skipped'].items()) or 'none'
        lines.append(f"last sweep {sweep['at'][:16]}: searched {sweep['searched']} · skipped: {skips}")
    caps = result['caps']
    lines.append(f"{VERSION} · unproven, display only · routine {caps['provider']} "
                 f"({caps['codex_model'] if caps['provider'] == 'codex' else caps['fallback_model']}), "
                 f"alert tier claude ({caps['alert_tier_model']}) · "
                 f"codex calls today {result['codex_calls_today']} of {caps['codex_daily_calls']} · "
                 f"Claude spent today ${result['spend_today']:.2f} of ${caps['daily_usd']:.2f}")
    return '\n'.join(lines) if result['players'] else 'No news classifications yet: courtside news --run'
