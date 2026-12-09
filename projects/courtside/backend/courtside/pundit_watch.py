"""Token-free detection and budget-capped extraction of creator takes (launchd job).

Polls YouTube channel RSS and a public TikTok profile through yt-dlp, without logins
or account cookies. Only new items reach one headless `claude -p` call each, with no
tools, no repository access, no Chrome integration and a strict MCP config. Raw media,
descriptions and captions stay under COURTSIDE_DATA_DIR; only paraphrased takes are
stored. TikTok access is best effort: failures are recorded as coverage gaps.
"""
import base64
import json
import math
import os
import re
import shutil
import subprocess
import tempfile
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

from . import pundits
from .storage import data_dir

CLAUDE = os.environ.get('CLAUDE_BIN', '/opt/homebrew/bin/claude')
YTDLP = os.environ.get('YTDLP_BIN') or shutil.which('yt-dlp') or '/opt/homebrew/bin/yt-dlp'
FFMPEG = os.environ.get('FFMPEG_BIN') or shutil.which('ffmpeg') or '/opt/homebrew/bin/ffmpeg'
MODEL = os.environ.get('PUNDIT_MODEL', 'claude-sonnet-5-5')
CODEX = os.environ.get('CODEX_BIN', '/opt/homebrew/bin/codex')
FALLBACK_MODEL = 'gpt-6.1-sol'
DAILY_BUDGET_USD = float(os.environ.get('PUNDIT_DAILY_BUDGET_USD', '10.00'))
ITEM_BUDGET_USD = float(os.environ.get('PUNDIT_ITEM_BUDGET_USD', '0.25'))
MISS_ALERT = int(os.environ.get('PUNDIT_MISS_ALERT', '4'))
HOURS = (7, 23)
MAX_AGE = timedelta(hours=48)
MAX_ATTEMPTS = 2
MIN_ALLOWANCE_USD = 0.02  # Below this a retry cannot finish a call; the item stays unextracted.
RSS = 'https://www.youtube.com/feeds/videos.xml?channel_id={}'
CHANNEL_VIDEOS = 'https://www.youtube.com/channel/{}/videos'
YOUTUBE_FALLBACK = 5  # Full metadata costs one page per video (~3 s each).
USER_AGENT = 'courtside-pundit-watch/1'
TIKTOK_LIST = 10
FRAMES_PER_SHEET = 12
MAX_SHEETS = 3
MAX_CAPTIONS = 60000
MAX_DESCRIPTION = 6000
COPY_NGRAM = 8
NS = {'a': 'http://www.w3.org/2005/Atom', 'yt': 'http://www.youtube.com/xml/schemas/2015',
      'media': 'http://search.yahoo.com/mrss/'}

PROMPT = """You extract fantasy basketball player takes from one creator item for a private points-league manager.
Input is JSON with the creator, title, description, publication time and captions with [m:ss] cue times when
available. TikTok items also include contact sheets of sampled frames, read left to right and top to bottom, at
the listed frame times; player names are often shown only as on-screen text, so read them from the frames.
Return only takes the creator actually states about a named NBA player. Never invent players, stances or reasons.
Skip general advice, rankings without a roster action, players you cannot identify, and players mentioned without
an action or clear lean (do not default to hold).
For each take:
- player_name: full name. Keep the on-screen or caption spelling unless you are certain of the official spelling;
  never substitute a different player. If the creator uses a nickname or surname and the identity is unambiguous,
  write the full name and set name_inferred true.
- team: team abbreviation if stated or shown, else null.
- stance: add (pickup worth keeping), stream (short rental for games), hold (keep a rostered player), buy (trade for
  him), sell (trade him away or expect decline) or drop (release him).
- horizon: "days" with horizon_days 1-30 for short-term calls, or "ROS".
- reason: your own paraphrase in at most 25 words. Never quote the creator or copy captions or descriptions.
- mechanisms: one to three of role_minutes, usage_shots, teammate_injury, own_health, schedule_volume,
  shooting_efficiency_luck, coach_rotation_quote, matchup, skill_film, other. Use other with a short label for
  anything else, or label "unstated" when no reason is given. For teammate_injury name the injured teammate if stated.
- claims: what the creator says about the player's inputs, each null unless stated: expected_minutes (minutes per
  game he expects, an integer), starting (true if he says the player starts or will start, false if he says he will
  come off the bench), role_until (YYYY-MM-DD when he says the role lasts until a date or a teammate's stated return).
- video_timestamp: m:ss or h:mm:ss where the take appears, from cue or frame times; null if unknown.
- confidence: 0-1 that the player and stance were extracted correctly (not whether the take is right).
Return an empty list when the item has no player takes.
Also return takeaways: at most four bullets, each your own paraphrase in at most 18 words, of what a fantasy basketball
manager should take from the item (schedule notes, injuries, who to stream or hold and why). Never quote the creator.
Return an empty takeaways list when the item is not about fantasy basketball."""

SCHEMA = {
    'type': 'object', 'additionalProperties': False, 'required': ['takes'],
    'properties': {'takes': {'type': 'array', 'maxItems': 40, 'items': {
        'type': 'object', 'additionalProperties': False,
        'required': ['player_name', 'stance', 'horizon', 'reason', 'mechanisms', 'confidence'],
        'properties': {
            'player_name': {'type': 'string'}, 'name_inferred': {'type': 'boolean'},
            'team': {'type': ['string', 'null']},
            'stance': {'type': 'string', 'enum': list(pundits.STANCES)},
            'horizon': {'type': 'string', 'enum': ['days', 'ROS']},
            'horizon_days': {'type': ['integer', 'null']},
            'reason': {'type': 'string'},
            'mechanisms': {'type': 'array', 'maxItems': 3, 'items': {
                'type': 'object', 'additionalProperties': False, 'required': ['id'],
                'properties': {'id': {'type': 'string', 'enum': list(pundits.MECHANISMS)},
                               'label': {'type': ['string', 'null']}, 'teammate': {'type': ['string', 'null']}}}},
            'claims': {'type': 'object', 'additionalProperties': False,
                       'properties': {'expected_minutes': {'type': ['integer', 'null']},
                                      'starting': {'type': ['boolean', 'null']},
                                      'role_until': {'type': ['string', 'null']}}},
            'video_timestamp': {'type': ['string', 'null']},
            'confidence': {'type': 'number'}}}},
        'takeaways': {'type': 'array', 'maxItems': 4, 'items': {'type': 'string'}}}}


class SourceError(Exception):
    """A source could not be read; the message is a short code, never response text."""


def private_dir(*parts):
    path = data_dir().joinpath('pundits', *parts)
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    return path


def ytdlp(*args):
    """yt-dlp without user/system config files or cookies, so no option can log in."""
    return [YTDLP, '--ignore-config', '--no-cookies', '--no-cookies-from-browser', '--no-warnings', *args]


def fetch_text(url, timeout=20):
    request = urllib.request.Request(url, headers={'User-Agent': USER_AGENT})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return response.read().decode('utf-8', 'replace')


# --- Detection (no model) ---------------------------------------------------------------

def ytdlp_entries(args, run):
    try:
        proc = run(ytdlp(*args), capture_output=True, text=True, timeout=120)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise SourceError(type(error).__name__) from error
    if proc.returncode:
        raise SourceError(f'yt-dlp-exit-{proc.returncode}')
    try:
        return json.loads(proc.stdout).get('entries') or []
    except (ValueError, AttributeError) as error:
        raise SourceError('yt-dlp-json') from error


def list_youtube(source, fetch=fetch_text, run=subprocess.run):
    """Channel RSS, or the channel's videos tab through yt-dlp when RSS fails (it 404s intermittently)."""
    try:
        text = fetch(RSS.format(source['channel_id']))
    except urllib.error.URLError:
        return list_youtube_ytdlp(source, run)
    try:
        root = ET.fromstring(text)
    except ET.ParseError as error:
        raise SourceError('rss-parse') from error
    items = []
    for entry in root.findall('a:entry', NS):
        video, published = entry.find('yt:videoId', NS), entry.find('a:published', NS)
        if video is None or published is None or not video.text:
            continue
        link = entry.find('a:link', NS)
        href = link.get('href') if link is not None else ''
        group = entry.find('media:group', NS)
        description = group.find('media:description', NS) if group is not None else None
        items.append({'item_key': f'youtube:{video.text}', 'platform': 'youtube',
                      'url': href if href.startswith('https://www.youtube.com/') else f'https://www.youtube.com/watch?v={video.text}',
                      'published_at': pundits.iso(published.text),
                      'title': (entry.findtext('a:title', '', NS) or '')[:300],
                      'description': ((description.text if description is not None else '') or '')[:MAX_DESCRIPTION]})
    return items


def list_youtube_ytdlp(source, run=subprocess.run):
    entries = ytdlp_entries(('--playlist-end', str(YOUTUBE_FALLBACK), '-J', CHANNEL_VIDEOS.format(source['channel_id'])), run)
    return [{'item_key': f"youtube:{e['id']}", 'platform': 'youtube', 'url': f"https://www.youtube.com/watch?v={e['id']}",
             'published_at': datetime.fromtimestamp(e['timestamp'], timezone.utc).isoformat(),
             'title': (e.get('title') or '')[:300], 'description': (e.get('description') or '')[:MAX_DESCRIPTION]}
            for e in entries if e.get('id') and isinstance(e.get('timestamp'), (int, float))]  # Never guess a time.


def list_tiktok(source, run=subprocess.run):
    entries = ytdlp_entries(('--flat-playlist', '--playlist-end', str(TIKTOK_LIST), '-J', source['url']), run)
    items = []
    for entry in entries:
        if not entry.get('id') or not isinstance(entry.get('timestamp'), (int, float)):
            continue  # Never guess a publication time.
        url = entry.get('url') or ''
        items.append({'item_key': f"tiktok:{entry['id']}", 'platform': 'tiktok',
                      'url': url if url.startswith('https://www.tiktok.com/') else f"{source['url']}/video/{entry['id']}",
                      'published_at': datetime.fromtimestamp(entry['timestamp'], timezone.utc).isoformat(),
                      'title': (entry.get('title') or '')[:300],
                      'description': (entry.get('description') or '')[:MAX_DESCRIPTION],
                      'duration': entry.get('duration')})
    return items


def detect(db, sources, now, *, fetch=fetch_text, run=subprocess.run, max_age=MAX_AGE):
    """Record one poll per source and any new items; items older than max_age are never extracted."""
    fresh = []
    for source in sorted(sources, key=lambda s: s.get('priority', 9)):
        try:
            items = list_tiktok(source, run) if source['platform'] == 'tiktok' else list_youtube(source, fetch, run)
        except SourceError as error:
            outcome = {'ok': 0, 'error': str(error)}
        except Exception as error:  # urllib/HTTP errors: keep only the type and status code.
            outcome = {'ok': 0, 'error': type(error).__name__ + (f" {error.code}" if hasattr(error, 'code') else '')}
        else:
            known = {k for k, in db.execute('SELECT item_key FROM pundit_items')}
            new = [i for i in items if i['item_key'] not in known]
            with db:
                for item in new:
                    db.execute('INSERT OR IGNORE INTO pundit_items VALUES(?,?,?,?,?,?)',
                               (item['item_key'], source['id'], source['creator'], item['published_at'],
                                now.isoformat(), json.dumps(item)))
                    fresh.append(item['item_key'])
                    if pundits.utc(item['published_at']) < now - max_age:
                        record_attempt(db, item['item_key'], now, 'skipped_old', 0.0, {})
            outcome = {'ok': 1, 'items': len(items), 'new': len(new)}
        with db:
            db.execute('INSERT INTO pundit_polls(source,polled_at,ok,payload) VALUES(?,?,?,?)',
                       (source['id'], now.isoformat(), outcome.pop('ok'), json.dumps(outcome)))
    return fresh


def record_attempt(db, item_key, now, status, cost, payload):
    with db:
        db.execute('INSERT INTO pundit_attempts(item_key,attempted_at,status,cost_usd,payload) VALUES(?,?,?,?,?)',
                   (item_key, now.isoformat(), status, float(cost or 0), json.dumps(payload)))


def attempt_count(history):
    """Each model reservation and its outcome are one attempt; an unmatched reservation still counts."""
    count, open_reservation = 0, False
    for status in history:
        if status == 'reserved':
            count += open_reservation
            open_reservation = True
        elif status == 'client_unavailable':
            open_reservation = False  # Known zero cost and no output: no model attempt was billed.
        else:
            count += 1
            open_reservation = False
    return count + open_reservation


def item_spent(db, item_key):
    return sum(cost for cost, in db.execute('SELECT cost_usd FROM pundit_attempts WHERE item_key=?', (item_key,)))


def allowance(item_budget, spent):
    """What an item has left of its cap, rounded down to whole cents."""
    return math.floor((item_budget - spent) * 100 + 1e-6) / 100


def retriable(history, spent, item_budget):
    return (not any(s in ('done', 'skipped_old') for s in history) and not (history and history[-1] == 'reserved')
            and attempt_count(history) < MAX_ATTEMPTS and allowance(item_budget, spent) >= MIN_ALLOWANCE_USD)


def attempt_state(status, raw):
    """Recover the legacy zero-cost/no-output case without rewriting its journal."""
    payload = json.loads(raw)
    if status == 'model_error' and payload.get('cost_usd') == 0 and payload.get('error') == 'success':
        return 'client_unavailable'
    return status


def model_retry_after(db, now):
    # Legacy Claude-only refusals must not suppress the newly available Sol fallback.
    row = db.execute("SELECT attempted_at FROM pundit_attempts WHERE status='client_unavailable' "
                     "AND coalesce(json_extract(payload,'$.provider'),'codex')='codex' "
                     "ORDER BY seq DESC LIMIT 1").fetchone()
    until = pundits.utc(row[0]) + timedelta(minutes=30) if row else None
    return until if until and until > now else None


def histories(db):
    attempts, spend = {}, {}
    for key, status, cost, raw in db.execute('SELECT item_key,status,cost_usd,payload FROM pundit_attempts ORDER BY seq'):
        attempts.setdefault(key, []).append(attempt_state(status, raw))
        spend[key] = spend.get(key, 0.0) + cost
    return attempts, spend


def pending(db, now, *, max_age=MAX_AGE, sources=None, item_budget=ITEM_BUDGET_USD):
    """Unclaimed items still worth a call. A cheap pre-filter; claim() decides atomically."""
    if model_retry_after(db, now):
        return []
    priority = {s['id']: s.get('priority', 9) for s in (sources or pundits.load_sources())}
    attempts, spend = histories(db)
    rows = []
    for key, source, creator, published, raw in db.execute(
            'SELECT item_key,source,creator,published_at,payload FROM pundit_items'):
        if not retriable(attempts.get(key, []), spend.get(key, 0.0), item_budget):
            continue
        if pundits.utc(published) < now - max_age:
            continue
        rows.append({**json.loads(raw), 'source': source, 'creator': creator})
    rows.sort(key=lambda r: r['published_at'], reverse=True)  # Newest first within each source priority.
    return sorted(rows, key=lambda r: priority.get(r['source'], 9))


def claim(db, item_key, now, *, model=MODEL, item_budget=ITEM_BUDGET_USD, daily_budget=DAILY_BUDGET_USD):
    """Claim an item and reserve its allowance in one BEGIN IMMEDIATE transaction.

    Returns the reserved allowance; 0.0 when the item is done, in flight or out of allowance;
    None when the reservation would exceed today's cap. Concurrent runs serialize here, so
    neither can pass a check the other's reservation would fail.
    """
    if db.in_transaction:
        db.commit()
    with db:
        db.execute('BEGIN IMMEDIATE')
        if model_retry_after(db, now):
            return 0.0
        history = [attempt_state(s, raw) for s, raw in db.execute(
            'SELECT status,payload FROM pundit_attempts WHERE item_key=? ORDER BY seq', (item_key,))]
        spent = item_spent(db, item_key)
        if not retriable(history, spent, item_budget):
            return 0.0
        amount = allowance(item_budget, spent)
        if pundits.spent(db, now.astimezone(pundits.PACIFIC).date()) + amount > daily_budget + 1e-9:
            return None
        db.execute('INSERT INTO pundit_attempts(item_key,attempted_at,status,cost_usd,payload) VALUES(?,?,?,?,?)',
                   (item_key, now.isoformat(), 'reserved', amount, json.dumps({'model': model})))
    return amount


def extraction_coverage(db, now, sources, *, item_budget=ITEM_BUDGET_USD):
    """Per source: consecutive terminal extraction failures among its newest finished items."""
    attempts, spend = histories(db)
    last = {}
    for seq, key, status, raw in db.execute('SELECT seq,item_key,status,payload FROM pundit_attempts ORDER BY seq'):
        if status not in ('reserved', 'skipped_old'):
            normalized = attempt_state(status, raw)
            code = 'missing-structured-output' if normalized != status else json.loads(raw).get('error')
            last[key] = (seq, normalized, code)
    finished = defaultdict(list)
    for key, source in db.execute('SELECT item_key,source FROM pundit_items'):
        history = attempts.get(key, [])
        if key not in last or 'skipped_old' in history:
            continue
        if 'done' in history or last[key][1] == 'client_unavailable' or not retriable(history, spend.get(key, 0.0), item_budget):
            finished[source].append(last[key] + (key,))
    result = {}
    for source in sources:
        streak, error = 0, None
        for seq, status, code, key in sorted(finished.get(source['id'], []), reverse=True):
            if status == 'done':
                break
            streak += 1
            if error is None:
                error = f'{status}: {code}' if code else status
        result[source['id']] = {'extraction_failures': streak, 'extraction_error': error}
    return result


# --- Private media capture --------------------------------------------------------------

def vtt_text(path):
    """Caption cues as '[m:ss] text', dropping rolling auto-caption repeats."""
    lines, last, start = [], None, None
    for raw in Path(path).read_text(errors='replace').splitlines():
        cue = re.match(r'^(\d{1,2}:)?(\d{2}):(\d{2})[.,]\d{3}\s+-->', raw)
        if cue:
            hours = int(cue.group(1)[:-1]) if cue.group(1) else 0
            start = hours * 3600 + int(cue.group(2)) * 60 + int(cue.group(3))
            continue
        text = ' '.join(re.sub(r'<[^>]+>', '', raw).split())
        if not text or text == 'WEBVTT' or start is None or raw.startswith(('Kind:', 'Language:', 'NOTE')):
            continue
        if text != last:
            stamp = f'{start // 3600}:{start % 3600 // 60:02d}:{start % 60:02d}' if start >= 3600 else f'{start // 60}:{start % 60:02d}'
            lines.append(f'[{stamp}] {text}')
            last = text
    return '\n'.join(lines)[:MAX_CAPTIONS]


def tiktok_info(item, folder):
    """The saved caption file and the item with info.json's duration and description filled in."""
    captions = next(iter(sorted(folder.glob('*.vtt'))), None)
    info = next(iter(sorted(folder.glob('*.info.json'))), None)
    if info:
        meta = json.loads(info.read_text())
        item = {**item, 'duration': meta.get('duration') or item.get('duration'),
                'description': item.get('description') or (meta.get('description') or '')[:MAX_DESCRIPTION]}
    return captions, item


def capture_tiktok(item, *, run=subprocess.run, frames='always'):
    """Video, captions and frame sheets. frames='fallback' sends captions alone when they exist.

    Talk-to-camera creators say every name aloud, so their captions carry the takes and
    the frames add cost without names; rapid on-screen lists (Small Guy) need the frames.
    """
    folder = private_dir('media', 'tiktok', item['item_key'].split(':', 1)[1])
    subs = ('--no-playlist', '--write-subs', '--write-auto-subs', '--sub-langs', 'en.*,eng.*', '--write-info-json')
    output = ('-o', str(folder / '%(id)s.%(ext)s'), item['url'])
    if frames == 'fallback':
        proc = run(ytdlp(*subs, '--skip-download', *output), capture_output=True, text=True, timeout=120)
        captions, item = tiktok_info(item, folder)
        text = vtt_text(captions) if captions and not proc.returncode else ''
        if text:
            return {'item': item, 'captions': text, 'caption_status': 'ok', 'duration': item.get('duration'),
                    'sheets': [], 'frame_times': []}
    proc = run(ytdlp(*subs, '-f', 'worst[ext=mp4]/worst', '--max-filesize', '80M', *output),
               capture_output=True, text=True, timeout=300)
    videos = sorted(folder.glob('*.mp4'))
    if proc.returncode or not videos:
        raise SourceError(f'yt-dlp-exit-{proc.returncode}')
    captions, item = tiktok_info(item, folder)
    duration = item.get('duration')
    if not isinstance(duration, (int, float)) or duration <= 0:
        raise SourceError('duration-unknown')
    frames = min(FRAMES_PER_SHEET * MAX_SHEETS, max(FRAMES_PER_SHEET, math.ceil(duration / 2.5)))
    sheets = math.ceil(frames / FRAMES_PER_SHEET)
    for old in folder.glob('sheet_*.jpg'):
        old.unlink()
    proc = run([FFMPEG, '-v', 'error', '-y', '-i', str(videos[0]), '-vf',
                f'fps={frames}/{duration:.2f},scale=300:-2,tile=4x3', '-frames:v', str(sheets), '-q:v', '5',
                str(folder / 'sheet_%02d.jpg')], capture_output=True, text=True, timeout=180)
    images = sorted(folder.glob('sheet_*.jpg'))
    if proc.returncode or not images:
        raise SourceError(f'ffmpeg-exit-{proc.returncode}')
    return {'item': item, 'captions': vtt_text(captions) if captions else None,
            'caption_status': 'ok' if captions else 'none', 'duration': duration, 'sheets': images,
            'frame_times': [round(i * duration / frames, 1) for i in range(frames)]}


def capture_youtube(item, *, run=subprocess.run, captions=True):
    folder = private_dir('media', 'youtube', item['item_key'].split(':', 1)[1])
    (folder / 'description.txt').write_text(item.get('description') or '')
    text, status = None, 'disabled'
    if captions:
        try:
            run(ytdlp('--skip-download', '--write-subs', '--write-auto-subs', '--sub-langs', 'en,en-orig,en-US',
                      '--sub-format', 'vtt', '-o', str(folder / '%(id)s.%(ext)s'), item['url']),
                capture_output=True, text=True, timeout=120)
        except (OSError, subprocess.TimeoutExpired):
            pass
        found = next(iter(sorted(folder.glob('*.vtt'))), None)
        text, status = (vtt_text(found), 'ok') if found else (None, 'unavailable')
    return {'item': item, 'captions': text, 'caption_status': status, 'duration': item.get('duration'),
            'sheets': [], 'frame_times': []}


# --- Extraction (the only model cost) ---------------------------------------------------

def message(creator, media):
    item = media['item']
    context = {'creator': creator, 'platform': item['platform'], 'url': item['url'], 'title': item.get('title'),
               'published_at': item['published_at'], 'duration_seconds': media.get('duration'),
               'description': item.get('description'), 'caption_status': media['caption_status'],
               'frame_times_seconds': media['frame_times'], 'captions': media['captions']}
    content = [{'type': 'image', 'source': {'type': 'base64', 'media_type': 'image/jpeg',
                                            'data': base64.b64encode(Path(p).read_bytes()).decode()}}
               for p in media['sheets']]
    content.append({'type': 'text', 'text': 'Item JSON follows. Extract the takes.\n\n' + json.dumps(context)})
    return {'type': 'user', 'message': {'role': 'user', 'content': content}}


def command(model, budget, *, prompt=PROMPT, schema=SCHEMA):
    return [CLAUDE, '-p', '--model', model, '--input-format', 'stream-json', '--output-format', 'stream-json',
            '--verbose', '--no-session-persistence', '--system-prompt', prompt, '--tools', '', '--no-chrome',
            '--max-turns', '3', '--max-budget-usd', f'{budget:.2f}', '--safe-mode', '--strict-mcp-config',
            '--setting-sources', '', '--json-schema', json.dumps(schema, separators=(',', ':'))]


def run_model(payload, *, model=MODEL, budget=ITEM_BUDGET_USD, run=subprocess.run,
              prompt=PROMPT, schema=SCHEMA, trace=None):
    """One headless call in an empty private directory. Returns (output or None, cost or None if unknown, status)."""
    trace = trace if trace is not None else {}
    trace.update(provider='claude', model=model, cost_basis='reported')
    proc = run(command(model, budget, prompt=prompt, schema=schema), input=json.dumps(payload) + '\n', cwd=private_dir('run'),
               capture_output=True, text=True, timeout=600)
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
    successful = result.get('subtype') == 'success' and not result.get('is_error')
    if not successful or not isinstance(output, dict):
        text = str(result.get('result') or '').lower()
        blocked = any(term in text for term in ("hit your limit", 'usage limit', 'rate limit', 'rate_limit'))
        status = ('provider-limit' if blocked else 'missing-structured-output') if successful else ('client-error' if result.get('subtype') == 'success' else str(result.get('subtype') or 'model-error')[:40])
        remaining = allowance(budget, cost) if cost is not None else 0
        if (blocked and remaining >= MIN_ALLOWANCE_USD) or cost == 0:
            trace.update(provider='codex', model=FALLBACK_MODEL, cost_basis='reserved_allowance_subscription',
                         claude_status='provider-limit' if blocked else status, claude_cost_usd=cost)
            output, usage, fallback_status = run_codex(payload, prompt=prompt, schema=schema, run=run)
            trace['usage'] = usage
            return output, budget, fallback_status
        return None, cost, status
    return output, cost, 'ok'


def strict_schema(schema):
    """Codex's strict response schema requires every object property, nullable when optional."""
    value = json.loads(json.dumps(schema))
    def visit(node):
        if not isinstance(node, dict):
            return
        properties = node.get('properties', {})
        required = set(node.get('required', []))
        if node.get('type') == 'object':
            for key, prop in properties.items():
                if key not in required:
                    types = prop.get('type')
                    if isinstance(types, str):
                        prop['type'] = [types, 'null']
                    elif isinstance(types, list) and 'null' not in types:
                        prop['type'] = [*types, 'null']
            node['required'] = list(properties)
        for prop in properties.values():
            visit(prop)
        visit(node.get('items'))
    visit(value)
    return value


def run_codex(payload, *, prompt=PROMPT, schema=SCHEMA, run=subprocess.run):
    """Subscription-only Sol fallback; schema output and images, no execution/search tools."""
    root = private_dir('codex')
    with tempfile.TemporaryDirectory(dir=root) as directory:
        workdir = Path(directory)
        schema_path = workdir/'schema.json'
        schema_path.write_text(json.dumps(strict_schema(schema)))
        images, text = [], []
        for index, block in enumerate(payload.get('message', {}).get('content', [])):
            if block.get('type') == 'text':
                text.append(block['text'])
            elif block.get('type') == 'image':
                path = workdir/f'frame-{index}.jpg'
                path.write_bytes(base64.b64decode(block['source']['data'], validate=True))
                images.extend(['--image', str(path)])
        cmd = [CODEX, 'exec', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '--ignore-rules',
               '--disable', 'apps', '--disable', 'browser_use', '--disable', 'computer_use',
               '--disable', 'shell_tool', '--disable', 'view_image', '-m', FALLBACK_MODEL,
               '-s', 'read-only', '-c', 'web_search="disabled"', '-c', 'forced_login_method="chatgpt"',
               '-c', 'model_reasoning_effort="low"', '-C', str(workdir), '--color', 'never',
               '--output-schema', str(schema_path), '--json', *images, '-']
        proc = run(cmd, input=prompt+'\n\n'+'\n'.join(text), cwd=workdir,
                   capture_output=True, text=True, timeout=120)
    message, usage, failed = None, None, False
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
            failed = True
    if proc.returncode or failed:
        return None, usage, 'codex-failed'
    try:
        output = json.loads(message) if isinstance(message, str) else None
    except ValueError:
        output = None
    return (output, usage, 'ok') if isinstance(output, dict) else (None, usage, 'codex-missing-structured-output')


def ngrams(text, n=COPY_NGRAM):
    words = re.findall(r"[a-z0-9']+", (text or '').lower())
    return {tuple(words[i:i + n]) for i in range(len(words) - n + 1)}


def validate(output, source_text=''):
    """Strict cleanup of model output. Returns (takes, rejected count)."""
    raw = output.get('takes') if isinstance(output, dict) else None
    if not isinstance(raw, list):
        raise ValueError('takes missing')
    copied, cleaned, rejected = ngrams(source_text), [], 0
    for take in raw[:40]:
        if not isinstance(take, dict):
            rejected += 1
            continue
        name = ' '.join(str(take.get('player_name') or '').split())
        stance = str(take.get('stance') or '').lower()
        if not 3 <= len(name) <= 60 or stance not in pundits.STANCES:
            rejected += 1
            continue
        horizon = 'ROS' if take.get('horizon') == 'ROS' else 'days'
        days = take.get('horizon_days')
        days = int(days) if isinstance(days, (int, float)) and 1 <= days <= 30 else None
        if horizon == 'days' and days is None:
            days = pundits.DEFAULT_HORIZON_DAYS
        reason = ' '.join(re.sub(r'["“”]', '', str(take.get('reason') or '')).split()[:30])[:240]
        if ngrams(reason) & copied:
            reason = 'Paraphrase withheld: too close to the source wording.'
        stamp = take.get('video_timestamp')
        stamp = stamp if isinstance(stamp, str) and re.fullmatch(r'\d{1,2}(:\d{2}){1,2}', stamp) else None
        confidence = take.get('confidence')
        confidence = min(1.0, max(0.0, float(confidence))) if isinstance(confidence, (int, float)) else 0.5
        cleaned.append({'player_name': name, 'name_inferred': bool(take.get('name_inferred')),
                        'team_abbrev': (str(take.get('team'))[:4].upper() if take.get('team') else None),
                        'stance': stance, 'horizon': horizon, 'horizon_days': days if horizon == 'days' else None,
                        'reason': reason, 'mechanisms': pundits.clean_mechanisms(take.get('mechanisms')),
                        'video_timestamp': stamp, 'extraction_confidence': round(confidence, 2),
                        **({'claims': c} if (c := claims(take.get('claims'))) else {})})
    return cleaned, rejected


def claims(raw):
    """pundit-minutes-v1's input claims, stated values only: minutes 0-48, a start flag, an ISO end date."""
    raw = raw if isinstance(raw, dict) else {}
    out = {}
    minutes = raw.get('expected_minutes')
    if isinstance(minutes, (int, float)) and not isinstance(minutes, bool) and 0 <= minutes <= 48:
        out['expected_minutes'] = int(minutes)
    if isinstance(raw.get('starting'), bool):
        out['starting'] = raw['starting']
    until = raw.get('role_until')
    if isinstance(until, str) and re.fullmatch(r'20\d\d-\d\d-\d\d', until.strip()):
        out['role_until'] = until.strip()
    return out


def takeaways(output, source_text=''):
    """pundit-feed-v1's bullets (owner 2026-11-22: "Bullet point summaries of take aways"): at most four short
    paraphrases; one too close to the source wording is dropped, like a take's reason. Missing means none."""
    raw = output.get('takeaways') if isinstance(output, dict) else None
    copied, kept = ngrams(source_text), []
    for line in raw if isinstance(raw, list) else []:
        text = ' '.join(re.sub(r'["“”]', '', str(line or '')).split()[:22])[:160]
        if text and not ngrams(text) & copied:
            kept.append(text)
    return kept[:4]


def caption_backoff(db, now):
    """Skip YouTube caption requests for a day after three straight refusals (HTTP 429 without cookies)."""
    tries = []
    for raw, stamp in db.execute("SELECT payload,attempted_at FROM pundit_attempts WHERE item_key LIKE 'youtube:%' "
                                 "ORDER BY seq DESC LIMIT 50"):
        status = json.loads(raw).get('caption_status')
        if pundits.utc(stamp) > now - timedelta(days=1) and status in ('ok', 'unavailable'):
            tries.append(status)
    return len(tries) >= 3 and all(status == 'unavailable' for status in tries[:3])


def extract_item(db, item, now, *, run=subprocess.run, model=MODEL, budget=ITEM_BUDGET_USD,
                 daily_budget=DAILY_BUDGET_USD, captions=True, frames='always'):
    """Claim and reserve atomically, then capture media and make one model call.

    The outcome row adds (actual - reserved) only when the cost is known, so a timeout,
    missing result or crash keeps the reservation counted. A media failure refunds it.
    """
    reserved = claim(db, item['item_key'], now, model=model, item_budget=budget, daily_budget=daily_budget)
    if reserved is None:
        return {'item': item['item_key'], 'status': 'daily_cap'}
    if not reserved:
        return {'item': item['item_key'], 'status': 'unavailable'}
    backoff = item['platform'] == 'youtube' and captions and caption_backoff(db, now)
    meta = {'model': model, 'reserved': reserved}
    try:
        media = (capture_tiktok(item, run=run, frames=frames) if item['platform'] == 'tiktok'
                 else capture_youtube(item, run=run, captions=captions and not backoff))
    except (SourceError, OSError, ValueError, subprocess.TimeoutExpired) as error:
        code = str(error)[:40] or type(error).__name__
        record_attempt(db, item['item_key'], now, 'media_error', -reserved, {**meta, 'cost_usd': 0.0, 'error': code})
        return {'item': item['item_key'], 'status': 'media_error', 'cost': 0.0, 'error': code}
    trace = {}
    try:
        output, cost, status = run_model(message(item['creator'], media), model=model, budget=reserved, run=run, trace=trace)
    except subprocess.TimeoutExpired:
        output, cost, status = None, None, 'TimeoutExpired'
    except OSError as error:  # The process never started, so nothing was charged.
        output, cost, status = None, 0.0, type(error).__name__
    charged = reserved if cost is None else cost
    actual_model = trace.get('model', model)
    meta.update(**trace, vision=bool(media['sheets']),
                cost_usd=None if trace.get('provider') == 'codex' else cost, accounted_cost_usd=charged,
                caption_status='backoff' if backoff else media['caption_status'])

    def finish(state, **extra):
        record_attempt(db, item['item_key'], now, state, charged - reserved, {**meta, **extra})
        return {'item': item['item_key'], 'status': state, 'cost': round(charged, 4), **extra}
    if output is None:
        return finish('client_unavailable' if cost == 0 else 'model_error', error=status)
    source_text = ' '.join(filter(None, [media['captions'], media['item'].get('description'), item.get('title')]))
    try:
        cleaned, rejected = validate(output, source_text)
    except ValueError:
        return finish('invalid_output', error='schema')
    index, stored = pundits.player_index(db), 0
    for take in cleaned:
        row = {**take, 'creator': item['creator'], 'item_key': item['item_key'], 'platform': item['platform'],
               'url': item['url'], 'published_at': item['published_at'], 'observed_at': now.isoformat(),
               'origin': 'extraction', 'model': actual_model}
        if pundits.append_take(db, row, index=index):
            stored += 1
    return finish('done', takes=stored, rejected=rejected, takeaways=takeaways(output, source_text))


# --- One scheduled run ------------------------------------------------------------------

def in_window(now):
    local = now.astimezone(pundits.PACIFIC)
    return HOURS[0] <= local.hour < HOURS[1]


def poll(store, now=None, *, force=False, extract=True, sources=None, fetch=fetch_text, run=subprocess.run,
         model=MODEL, daily_budget=DAILY_BUDGET_USD, item_budget=ITEM_BUDGET_USD, max_age=MAX_AGE, seed=True):
    now = pundits.utc(now or pundits.now_utc())
    if not force and not in_window(now):
        return {'skipped': 'outside 07:00-23:00 Pacific', 'as_of': now.isoformat()}
    db = store.db
    pundits.init(db)
    sources = sources if sources is not None else pundits.load_sources()
    if seed and not db.execute("SELECT 1 FROM pundit_takes WHERE item_key LIKE 'seed:%' LIMIT 1").fetchone():
        pundits.seed_research(db)
    new = detect(db, sources, now, fetch=fetch, run=run, max_age=max_age)
    results, budget_hit = [], False
    if extract:
        for item in pending(db, now, max_age=max_age, sources=sources, item_budget=item_budget):
            source = next((s for s in sources if s['id'] == item['source']), {})
            result = extract_item(db, item, now, run=run, model=model, budget=item_budget,
                                  daily_budget=daily_budget, captions=source.get('captions', True),
                                  frames=source.get('frames', 'always'))
            if result['status'] == 'daily_cap':
                budget_hit = True
                break
            if result['status'] != 'unavailable':  # Another run claimed it first.
                results.append(result)
            if result['status'] == 'client_unavailable':
                break  # One provider refusal defers the whole queue, rather than burning every item's retries.
    settled = pundits.settle(db, now)
    retry_after = model_retry_after(db, now)
    return {'as_of': now.isoformat(), 'new_items': len(new), 'extracted': results, 'budget_exhausted': budget_hit,
            'model_retry_after': retry_after.isoformat() if retry_after else None,
            'spent_today': pundits.spent(db, now.astimezone(pundits.PACIFIC).date()), 'scores_settled': settled,
            'coverage': [{k: c[k] for k in ('source', 'consecutive_misses', 'last_error', 'extraction_failures')}
                         for c in pundits.coverage(db, now, sources=sources, misses=MISS_ALERT)]}
