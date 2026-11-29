"""judge-v1: fixed-kind structured questions, one headless `claude -p` call each. Display only.

Each kind asks one fixed question about one subject with local context and gets back strict JSON
(answer, confidence 0-1, short paraphrased evidence, plus the kind's own fields). Malformed output
is rejected, never repaired. Calls reuse pundit extraction's invocation (no tools, no repository,
no MCP, a per-call --max-budget-usd) and its reserve-then-settle budget, with their own caps.
Questions, answers and scores are append-only and private under COURTSIDE_DATA_DIR. Each answer
is scored prospectively once its outcome is known, against a formula-only baseline.

No forecast, lineup, autopilot, trade or publish path reads this module; the eye test, the
pundits route and the CLI are its only importers (tests pin it). See docs/judge.md.
"""
import hashlib
import json
import os
import re
import subprocess
from datetime import date, timedelta
from zoneinfo import ZoneInfo

from nbastats import garbage
from . import pundit_watch, pundits
from .opportunity import paired_gap

VERSION = 'judge-v1'
ET = ZoneInfo('America/New_York')
SONNET, OPUS = 'claude-sonnet-5-5', 'claude-opus-5-5'
MODELS = (SONNET, OPUS)
DAILY_BUDGET_USD = float(os.environ.get('JUDGE_DAILY_BUDGET_USD', '10.00'))
CALL_BUDGET_USD = float(os.environ.get('JUDGE_CALL_BUDGET_USD', '0.10'))
MAX_ATTEMPTS = 2
MIN_ALLOWANCE_USD = 0.02
ASK_WINDOW = timedelta(hours=48)  # Unanswered questions older than this are left unasked.
GARBAGE_LOOKBACK = timedelta(hours=36)
GATE_ROWS = 30  # Settled scored answers before a kind's gap against its baseline can count.
EVIDENCE_WORDS = 40
TABLES = ('judge_questions', 'judge_attempts', 'judge_answers', 'judge_scores')
ABSENCE_KINDS = ('paternity', 'personal', 'suspension', 'rest', 'minutes_limit', 'other')
BASELINE_GARBAGE_SHARE = .35  # Formula-only call inside garbage-v1's ambiguous band (.2 to .5).
MINUTES_LIMIT_SHARE = .8
# temporary_absence skips plain injuries: the feed's type names an ordinary body part (74 of 93 notes in the
# first judge-v1 run). Illness, Personal, Rest, Suspension, Undisclosed, Not Injury Related and a missing
# type are still asked, and so is a body-part note that mentions a minutes limit or restriction.
BODY_PARTS = frozenset({
    'achilles', 'ankle', 'arm', 'back', 'calf', 'chest', 'concussion', 'elbow', 'eye', 'face', 'finger', 'foot',
    'forearm', 'groin', 'hamstring', 'hand', 'head', 'heel', 'hip', 'knee', 'leg', 'lower leg', 'neck', 'nose',
    'oblique', 'pelvis', 'quadriceps', 'ribs', 'shin', 'shoulder', 'thigh', 'thumb', 'toe', 'wrist', 'abdomen',
    'adductor', 'glute', 'jaw', 'lower back', 'mouth', 'patella', 'tailbone'})
MINUTES_NOTE = re.compile(r'minutes? (limit|restriction|cap)|restricted minutes|limited minutes', re.I)

KINDS = {
    'garbage_time': {'type': 'yes_no', 'question': 'Were these minutes mostly garbage time?'},
    'temporary_absence': {'type': 'yes_no',
                          'question': 'Does this describe a temporary absence or minutes restriction?'},
}

PROMPT = """You answer one fixed question about one NBA player for a private fantasy basketball manager.
Input is JSON: the question, its kind and local context (box-score facts or a paraphrase-able news note).
Answer only from the context. Never invent facts, dates or sources. If the context does not support a
confident answer, answer anyway with a low confidence.
- confidence: your probability, from 0 to 1, that the answer is right.
- evidence: one short sentence in your own words (at most 40 words) naming the facts you used. Do not
  quote the note.
Kind garbage_time: "garbage time" means minutes played because the game was out of reach (a large late
margin), not minutes the coach would give in a competitive game. Use the quarter minutes, the margins at
each quarter end, the garbage and near-garbage minutes and the player's prior minutes.
Kind temporary_absence: yes only for an absence or minutes restriction expected to end within weeks
(paternity, personal or family matter, suspension, rest or load management, a stated minutes limit, or a
short injury absence, which is kind other). A season-ending or open-ended absence is no. start_date is the
first game date affected (YYYY-MM-DD) or null; expected_games is how many games it should cost (0 for a
minutes limit with no missed games) or null if unstated; source is who reported it, in a few words.
For no answers, set absence_kind, start_date and expected_games to null."""


def schema(kind):
    spec = KINDS[kind]
    answer = {'type': 'string', 'enum': ['yes', 'no']} if spec['type'] == 'yes_no' else \
        {'type': 'string', 'enum': list(spec['options'])} if spec['type'] == 'choice' else \
        {'type': 'number', 'minimum': spec['min'], 'maximum': spec['max']}
    properties = {'answer': answer, 'confidence': {'type': 'number', 'minimum': 0, 'maximum': 1},
                  'evidence': {'type': 'string'}}
    if kind == 'temporary_absence':
        properties.update(absence_kind={'type': ['string', 'null'], 'enum': [*ABSENCE_KINDS, None]},
                          start_date={'type': ['string', 'null']}, expected_games={'type': ['integer', 'null']},
                          source={'type': ['string', 'null']})
    return {'type': 'object', 'additionalProperties': False, 'required': list(properties), 'properties': properties}


def model_for(kind):
    """Sonnet by default; JUDGE_MODEL_<KIND>=claude-opus-5-5 overrides one kind."""
    chosen = os.environ.get(f'JUDGE_MODEL_{kind.upper()}', SONNET)
    if chosen not in MODELS:
        raise ValueError(f'{kind}: model must be one of {", ".join(MODELS)}')
    return chosen


def utc(value):
    return pundits.utc(value)


def pacific_day(stamp):
    return stamp.astimezone(pundits.PACIFIC).date()


def init(db):
    db.executescript('''
        CREATE TABLE IF NOT EXISTS judge_questions (
            question_key TEXT PRIMARY KEY, kind TEXT NOT NULL, subject_id INTEGER, event_id TEXT,
            asked_at TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS judge_attempts (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, question_key TEXT NOT NULL, attempted_at TEXT NOT NULL,
            status TEXT NOT NULL, cost_usd REAL NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS judge_answers (
            question_key TEXT PRIMARY KEY, kind TEXT NOT NULL, subject_id INTEGER, answered_at TEXT NOT NULL,
            payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS judge_scores (
            question_key TEXT PRIMARY KEY, kind TEXT NOT NULL, scored_at TEXT NOT NULL, payload TEXT NOT NULL);
    ''')
    for table in TABLES:
        for action in ('UPDATE', 'DELETE'):
            db.execute(f'''CREATE TRIGGER IF NOT EXISTS {table}_no_{action.lower()}
                BEFORE {action} ON {table} BEGIN SELECT RAISE(ABORT, 'append only'); END''')
    db.commit()


def has_tables(db):
    return set(TABLES) <= {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


# -- budget ------------------------------------------------------------------------------

def spent(db, day):
    """Judge model spend for one Pacific date."""
    if not has_tables(db):
        return 0.0
    return round(sum(cost for stamp, cost in db.execute('SELECT attempted_at,cost_usd FROM judge_attempts')
                     if pacific_day(utc(stamp)) == day), 4)


def _history(db, key):
    rows = db.execute('SELECT status,cost_usd FROM judge_attempts WHERE question_key=? ORDER BY seq', (key,)).fetchall()
    return [s for s, _ in rows], sum(c for _, c in rows)


def _retriable(history, spent_on_question, budget):
    return (not any(s in ('done', 'invalid_output') for s in history) and not (history and history[-1] == 'reserved')
            and pundit_watch.attempt_count(history) < MAX_ATTEMPTS
            and pundit_watch.allowance(budget, spent_on_question) >= MIN_ALLOWANCE_USD)


def claim(db, key, now, *, model, call_budget=CALL_BUDGET_USD, daily_budget=DAILY_BUDGET_USD):
    """Reserve one call's allowance atomically; 0.0 when done or in flight, None past today's cap."""
    if db.in_transaction:
        db.commit()
    with db:
        db.execute('BEGIN IMMEDIATE')
        history, used = _history(db, key)
        if not _retriable(history, used, call_budget):
            return 0.0
        amount = pundit_watch.allowance(call_budget, used)
        if spent(db, pacific_day(now)) + amount > daily_budget + 1e-9:
            return None
        db.execute('INSERT INTO judge_attempts(question_key,attempted_at,status,cost_usd,payload) VALUES(?,?,?,?,?)',
                   (key, now.isoformat(), 'reserved', amount, json.dumps({'model': model})))
    return amount


def record(db, key, now, status, cost, payload):
    with db:
        db.execute('INSERT INTO judge_attempts(question_key,attempted_at,status,cost_usd,payload) VALUES(?,?,?,?,?)',
                   (key, now.isoformat(), status, float(cost or 0), json.dumps(payload)))


# -- the call ------------------------------------------------------------------------------

def command(kind, model, budget):
    return [pundit_watch.CLAUDE, '-p', '--model', model, '--input-format', 'stream-json', '--output-format',
            'stream-json', '--verbose', '--no-session-persistence', '--system-prompt', PROMPT, '--tools', '',
            '--no-chrome', '--max-turns', '3', '--max-budget-usd', f'{budget:.2f}', '--safe-mode',
            '--strict-mcp-config', '--setting-sources', '', '--json-schema',
            json.dumps(schema(kind), separators=(',', ':'))]


def call(question, *, model, budget, run=subprocess.run):
    """One headless call in pundits' empty private run directory: (output or None, cost or None, status)."""
    text = 'Question JSON follows. Answer it.\n\n' + json.dumps(
        {'kind': question['kind'], 'question': KINDS[question['kind']]['question'], 'context': question['context']})
    payload = {'type': 'user', 'message': {'role': 'user', 'content': [{'type': 'text', 'text': text}]}}
    proc = run(command(question['kind'], model, budget), input=json.dumps(payload) + '\n',
               cwd=pundit_watch.private_dir('run'), capture_output=True, text=True, timeout=300)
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


def validate(kind, output, *, model, source_text=''):
    """Strict: any missing, extra or out-of-range field rejects the answer (ValueError)."""
    spec, allowed = KINDS[kind], schema(kind)['properties']
    if not isinstance(output, dict) or set(output) != set(allowed):
        raise ValueError('fields')
    answer = output['answer']
    if spec['type'] == 'score':
        if isinstance(answer, bool) or not isinstance(answer, (int, float)) or not spec['min'] <= answer <= spec['max']:
            raise ValueError('answer')
    elif answer not in allowed['answer']['enum']:
        raise ValueError('answer')
    confidence = output['confidence']
    if isinstance(confidence, bool) or not isinstance(confidence, (int, float)) or not 0 <= confidence <= 1:
        raise ValueError('confidence')
    evidence = output['evidence']
    if not isinstance(evidence, str) or not evidence.strip() or len(evidence.split()) > EVIDENCE_WORDS:
        raise ValueError('evidence')
    evidence = ' '.join(re.sub(r'["“”]', '', evidence).split())[:300]
    if pundit_watch.ngrams(evidence) & pundit_watch.ngrams(source_text):
        evidence = 'Paraphrase withheld: too close to the source wording.'
    cleaned = {'answer': answer, 'confidence': round(float(confidence), 3), 'evidence': evidence, 'model': model}
    if kind == 'temporary_absence':
        absence, start, games, source = (output[k] for k in ('absence_kind', 'start_date', 'expected_games', 'source'))
        if answer == 'yes' and absence not in ABSENCE_KINDS:
            raise ValueError('absence_kind')
        if answer == 'no' and absence is not None:
            raise ValueError('absence_kind')
        if start is not None:
            if not isinstance(start, str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}', start):
                raise ValueError('start_date')
            date.fromisoformat(start)
        if games is not None and (isinstance(games, bool) or not isinstance(games, int) or not 0 <= games <= 82):
            raise ValueError('expected_games')
        if source is not None and (not isinstance(source, str) or len(source) > 120):
            raise ValueError('source')
        cleaned.update(absence_kind=absence, start_date=start, expected_games=games,
                       source=' '.join(source.split()) if source else None)
    return cleaned


def ask(db, question, now, *, run=subprocess.run, call_budget=CALL_BUDGET_USD, daily_budget=DAILY_BUDGET_USD):
    """Claim, call, validate, store. A timeout or unknown cost keeps the whole reservation counted."""
    key, kind = question['question_key'], question['kind']
    model = model_for(kind)
    reserved = claim(db, key, now, model=model, call_budget=call_budget, daily_budget=daily_budget)
    if reserved is None:
        return {'question': key, 'status': 'daily_cap'}
    if not reserved:
        return {'question': key, 'status': 'unavailable'}
    try:
        output, cost, status = call(question, model=model, budget=reserved, run=run)
    except subprocess.TimeoutExpired:
        output, cost, status = None, None, 'TimeoutExpired'
    except OSError as error:  # Never started: nothing was charged.
        output, cost, status = None, 0.0, type(error).__name__
    charged = reserved if cost is None else cost
    meta = {'model': model, 'reserved': reserved, 'cost_usd': cost}

    def finish(state, **extra):
        record(db, key, now, state, charged - reserved, {**meta, **extra})
        return {'question': key, 'kind': kind, 'status': state, 'cost': round(charged, 4), **extra}
    if output is None:
        return finish('model_error', error=status)
    try:
        answer = validate(kind, output, model=model, source_text=question.get('source_text', ''))
    except ValueError as error:
        return finish('invalid_output', error=str(error)[:40])
    with db:
        db.execute('INSERT OR IGNORE INTO judge_answers VALUES(?,?,?,?,?)',
                   (key, kind, question.get('subject_id'), now.isoformat(),
                    json.dumps({**answer, 'version': VERSION, 'cost_usd': round(charged, 4)})))
    return finish('done', answer=answer['answer'], confidence=answer['confidence'])


# -- questions -------------------------------------------------------------------------------

def _save_question(db, key, kind, subject, event, now, context, source_text=''):
    with db:
        cursor = db.execute('INSERT OR IGNORE INTO judge_questions VALUES(?,?,?,?,?,?)',
                            (key, kind, subject, event, now.isoformat(),
                             json.dumps({'context': context, 'source_text': source_text})))
    return cursor.rowcount


def prior_minutes(games, sched, pid, before, count=5):
    """The player's last box minutes before a tip, oldest first; DNPs are 0."""
    rows = sorted((sched[e]['start'], r.get(pid)) for e, r in games.items() if e in sched and sched[e]['start'] < before
                  and pid in r)
    return [round(row['box_minutes'] or 0, 1) for _, row in rows[-count:]]


def garbage_questions(db, now, *, stats_file=None, lookback=GARBAGE_LOOKBACK):
    """garbage-v1 'ambiguous' player-games from games that tipped within the lookback."""
    games, sched, added = garbage.games(file=stats_file), garbage.schedule(stats_file), 0
    for event, rows in games.items():
        start = sched.get(event, {}).get('start')
        if not start or not now - lookback <= utc(start) <= now:
            continue
        for pid, row in rows.items():
            if row['flag'] != 'ambiguous':
                continue
            context = {'player': row['name'], 'game_date': utc(start).astimezone(ET).date().isoformat(),
                       'starter': row['starter'], 'minutes': row['box_minutes'],
                       'quarter_minutes': row['period_minutes'], 'quarter_end_margins': row['period_end_margins'],
                       'final_margin': row['final_margin'], 'largest_margin': row['max_margin'],
                       'garbage_minutes': row['garbage_minutes'], 'near_garbage_minutes': row['near_minutes'],
                       'prior_minutes': prior_minutes(games, sched, pid, start),
                       'definitions': f'garbage minutes: 4th quarter or overtime at a {garbage.GARBAGE_MARGIN}+ margin; '
                                      f'near: {garbage.NEAR_MARGIN} to {garbage.GARBAGE_MARGIN - 1}. Margins are the '
                                      "player's team minus the opponent."}
            added += _save_question(db, f'garbage_time:{event}:{pid}', 'garbage_time', pid, event, now, context)
    return added


def latest_feed(db):
    from . import injury_feed
    row = db.execute('SELECT observed_at FROM injury_feed_snapshots ORDER BY observed_at DESC LIMIT 1').fetchone() \
        if 'injury_feed_snapshots' in {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")} else None
    return (row[0], injury_feed.raw_feed(db, row[0])) if row else (None, None)


def recent_take_reasons(db, pid, now, days=3):
    if not pundits.has_tables(db, ('pundit_takes',)):
        return []
    found = []
    for raw, published in db.execute('SELECT payload,published_at FROM pundit_takes WHERE player_id=? ORDER BY seq DESC', (pid,)):
        if utc(published) >= now - timedelta(days=days) and utc(published) <= now:
            take = json.loads(raw)
            found.append({'creator': take.get('creator'), 'stance': take.get('stance'), 'reason': take.get('reason')})
    return found[:3]


def plain_injury(injury_type, note):
    """An ordinary body-part injury with no minutes-limit wording: not worth a judge call."""
    return (injury_type or '').strip().lower() in BODY_PARTS and not MINUTES_NOTE.search(note or '')


def absence_questions(db, now):
    """One question per player per distinct ESPN feed note in the newest injury-feed snapshot,
    skipping plain body-part injuries (plain_injury)."""
    observed, raw = latest_feed(db)
    if not raw:
        return 0
    added = 0
    for team in raw.get('injuries') or []:
        for injury in team.get('injuries') or []:
            athlete = injury.get('athlete') or {}
            pid = next((int(link['href'].split('/id/')[1].split('/')[0]) for link in athlete.get('links') or []
                        if '/id/' in (link.get('href') or '')), None)
            note = ' '.join(filter(None, [injury.get('shortComment'), injury.get('longComment')])).strip()
            if pid is None or not note:
                continue
            details = injury.get('details') or {}
            if plain_injury(details.get('type'), note):
                continue
            digest = hashlib.sha256(note.encode()).hexdigest()[:12]
            context = {'player': athlete.get('displayName'), 'status': injury.get('status'),
                       'injury_type': details.get('type'), 'detail': details.get('detail'),
                       'feed_return_date': details.get('returnDate'), 'note_date': injury.get('date'),
                       'note': note, 'recent_pundit_takes': recent_take_reasons(db, pid, now),
                       'feed_observed_at': observed, 'team_id': team.get('id')}
            added += _save_question(db, f'temporary_absence:{pid}:{digest}', 'temporary_absence', pid, None, now,
                                    context, source_text=note)
    return added


def pending(db, now):
    """Unanswered questions saved within the ask window, newest first."""
    answered = {k for k, in db.execute('SELECT question_key FROM judge_answers')}
    rows = []
    for key, kind, subject, event, asked, raw in db.execute('SELECT * FROM judge_questions ORDER BY asked_at DESC'):
        if key in answered or utc(asked) < now - ASK_WINDOW or kind not in KINDS:
            continue
        history, used = _history(db, key)
        if _retriable(history, used, CALL_BUDGET_USD):
            payload = json.loads(raw)
            rows.append({'question_key': key, 'kind': kind, 'subject_id': subject, 'event_id': event,
                         'context': payload['context'], 'source_text': payload.get('source_text', '')})
    return rows


# -- prospective scoring -----------------------------------------------------------------------

def _et_date(stamp):
    return utc(stamp).astimezone(ET).date().isoformat()


def score_garbage(question, answer, games, sched):
    """Did the next played games look like this game's minutes or its non-blowout minutes?

    Yes predicts the clean minutes (minutes minus garbage and near minutes); no predicts the full
    minutes. Settles after 3 later played games, or 5 later team games (void if none played).
    """
    event, pid = question['event_id'], question['subject_id']
    row = (games.get(event) or {}).get(pid)
    start = (sched.get(event) or {}).get('start')
    if not row or not start:
        return None
    team = row['team_id']
    later = sorted((sched[e]['start'], r.get(pid)) for e, r in games.items()
                   if e in sched and sched[e]['start'] > start and team in (sched[e]['home_id'], sched[e]['away_id']))
    played = [r['box_minutes'] for _, r in later if r and r['box_minutes']]
    if len(played) < 3 and len(later) < 5:
        return None
    if not played:
        return {'status': 'void', 'reason': 'no later played game in five team games'}
    full, clean = row['box_minutes'] or row['pbp_minutes'], (row['box_minutes'] or row['pbp_minutes']) - row['garbage_minutes'] - row['near_minutes']
    mean = sum(played[:3]) / len(played[:3])
    outcome = 'yes' if abs(mean - clean) < abs(mean - full) else 'no'
    share = (row['garbage_minutes'] + row['near_minutes']) / full if full else 0
    baseline = 'yes' if share >= BASELINE_GARBAGE_SHARE else 'no'
    p_yes = answer['confidence'] if answer['answer'] == 'yes' else 1 - answer['confidence']
    return {'status': 'scored', 'day': _et_date(start), 'outcome': outcome, 'next_minutes': round(mean, 1),
            'full': full, 'clean': round(clean, 1), 'judge_error': int(answer['answer'] != outcome),
            'baseline': baseline, 'baseline_error': int(baseline != outcome),
            'brier': round((p_yes - (outcome == 'yes')) ** 2, 4)}


def score_absence(question, answer, games, sched):
    """Games missed from the start date against the expected games; the baseline is the feed's
    return date. A minutes limit scores whether the next played game ran under 80% of the prior five."""
    if answer['answer'] != 'yes':
        return {'status': 'not_scored', 'reason': 'no temporary absence claimed'}
    context, pid = question['context'], question['subject_id']
    team = str(context.get('team_id'))
    begin = answer['start_date'] or (_et_date(context['note_date']) if context.get('note_date') else None)
    if not begin:
        return {'status': 'void', 'reason': 'no start date'}
    team_games = sorted((sched[e]['start'], e) for e in games if e in sched
                        and team in (sched[e]['home_id'], sched[e]['away_id']) and _et_date(sched[e]['start']) >= begin)
    appeared = [(start, (games[e].get(pid) or {}).get('box_minutes') or 0) for start, e in team_games]
    if answer['absence_kind'] == 'minutes_limit':
        first = next((m for _, m in appeared if m > 0), None)
        before = [m for m in prior_minutes(games, sched, pid, f'{begin}T00:00Z', 5) if m > 0]
        if first is None or not before:
            return None if len(appeared) < 5 else {'status': 'void', 'reason': 'no played game or no prior minutes'}
        hit = first < MINUTES_LIMIT_SHARE * sum(before) / len(before)
        return {'status': 'scored', 'day': begin, 'metric': 'minutes_limit', 'next_minutes': first,
                'judge_error': int(not hit), 'baseline_error': int(hit)}
    ret = context.get('feed_return_date')
    ret = ret[:10] if isinstance(ret, str) and re.fullmatch(r'\d{4}-\d{2}-\d{2}.*', ret) else None
    expected = answer['expected_games']
    if expected is None:
        return {'status': 'void', 'reason': 'no expected games'}
    baseline = sum(_et_date(s) < ret for s, _ in appeared) if ret else None
    window = min(10, max(expected, baseline or 0, 1) + 1)
    if len(appeared) < window or (ret and _et_date(appeared[-1][0]) < ret and len(appeared) < 10):
        return None
    missed = 0
    for _, minutes in appeared[:window]:
        if minutes > 0:
            break
        missed += 1
    return {'status': 'scored', 'day': begin, 'metric': 'games_missed', 'missed': missed, 'expected': expected,
            'baseline': baseline, 'judge_error': abs(expected - missed),
            'baseline_error': abs(baseline - missed) if baseline is not None else None}


SCORERS = {'garbage_time': score_garbage, 'temporary_absence': score_absence}


def settle(db, now, *, stats_file=None):
    if not has_tables(db):
        return 0
    scored = {k for k, in db.execute('SELECT question_key FROM judge_scores')}
    games, sched, count = None, None, 0
    for key, kind, raw in db.execute('SELECT a.question_key,a.kind,a.payload FROM judge_answers a').fetchall():
        if key in scored or kind not in SCORERS:
            continue
        if games is None:  # Only games that tipped by now can settle an answer.
            sched = {e: g for e, g in garbage.schedule(stats_file).items() if g['start'] and utc(g['start']) <= now}
            games = {e: r for e, r in garbage.games(file=stats_file).items() if e in sched}
        q = db.execute('SELECT subject_id,event_id,payload FROM judge_questions WHERE question_key=?', (key,)).fetchone()
        question = {'subject_id': q[0], 'event_id': q[1], 'context': json.loads(q[2])['context']}
        result = SCORERS[kind](question, json.loads(raw), games, sched)
        if result is None:
            continue
        with db:
            db.execute('INSERT OR IGNORE INTO judge_scores VALUES(?,?,?,?)',
                       (key, kind, now.isoformat(), json.dumps({**result, 'version': VERSION})))
        count += 1
    return count


def scorecard(db):
    """Per kind: answers, settled scores and the judge-minus-baseline error gap (negative favours the judge).

    `beats_baseline` needs GATE_ROWS scored rows and a 95% upper bound below zero. It never promotes:
    answers stay display only until the owner decides otherwise."""
    card = {}
    for kind in KINDS:
        answers = db.execute('SELECT COUNT(*) FROM judge_answers WHERE kind=?', (kind,)).fetchone()[0] if has_tables(db) else 0
        rows = [json.loads(r) for r, in db.execute('SELECT payload FROM judge_scores WHERE kind=?', (kind,))] if has_tables(db) else []
        scored = [r for r in rows if r['status'] == 'scored' and r.get('baseline_error') is not None]
        gap = paired_gap([{'day': r['day'], 'mean': r['judge_error'], 'v2_mean': r['baseline_error'], 'actual': 0}
                          for r in scored])
        card[kind] = {'answers': answers, 'settled': len(rows), 'scored': len(scored),
                      'judge_error': round(sum(r['judge_error'] for r in scored) / len(scored), 3) if scored else None,
                      'baseline_error': round(sum(r['baseline_error'] for r in scored) / len(scored), 3) if scored else None,
                      'gap': gap, 'beats_baseline': len(scored) >= GATE_ROWS and gap['high'] is not None and gap['high'] < 0,
                      'status': 'unproven'}
    return card


# -- runs, reads ---------------------------------------------------------------------------------

def run(store, now=None, *, run=subprocess.run, stats_file=None, ask_models=True,
        call_budget=CALL_BUDGET_USD, daily_budget=DAILY_BUDGET_USD):
    """Collect today's questions, ask the unanswered ones within the caps, settle what is known."""
    now = utc(now or pundits.now_utc())
    db = store.db
    init(db)
    pundits.init(db)
    added = {'garbage_time': garbage_questions(db, now, stats_file=stats_file),
             'temporary_absence': absence_questions(db, now)}
    results, capped = [], False
    if ask_models:
        for question in pending(db, now):
            result = ask(db, question, now, run=run, call_budget=call_budget, daily_budget=daily_budget)
            if result['status'] == 'daily_cap':
                capped = True
                break
            if result['status'] != 'unavailable':
                results.append(result)
    return {'version': VERSION, 'as_of': now.isoformat(), 'new_questions': added,
            'asked': results, 'budget_exhausted': capped, 'scores_settled': settle(db, now, stats_file=stats_file),
            'spent_today': spent(db, pacific_day(now))}


def answers(db, kind=None, since=None):
    """Answers joined to their subject, newest first: display only."""
    if not has_tables(db):
        return []
    found = []
    for key, k, subject, answered, raw in db.execute('SELECT * FROM judge_answers ORDER BY answered_at DESC'):
        if (kind and k != kind) or (since and utc(answered) < since):
            continue
        q = db.execute('SELECT event_id,payload FROM judge_questions WHERE question_key=?', (key,)).fetchone()
        context = json.loads(q[1])['context'] if q else {}
        score = db.execute('SELECT payload FROM judge_scores WHERE question_key=?', (key,)).fetchone()
        found.append({'question_key': key, 'kind': k, 'player_id': subject, 'event_id': q[0] if q else None,
                      'player': context.get('player'), 'answered_at': answered, **json.loads(raw),
                      'score': json.loads(score[0]) if score else None})
    return found


def display(db, now, days=7):
    """Eye-test view: garbage answers by (event, player) and each player's newest absence answer."""
    since = now - timedelta(days=days)
    by_game, absence = {}, {}
    for a in answers(db, since=since):
        brief = {k: a.get(k) for k in ('answer', 'confidence', 'evidence', 'model', 'answered_at', 'absence_kind',
                                       'start_date', 'expected_games', 'source')}
        if a['kind'] == 'garbage_time':
            by_game.setdefault((a['event_id'], a['player_id']), brief)
        elif a['kind'] == 'temporary_absence' and a['answer'] == 'yes':
            absence.setdefault(a['player_id'], brief)
    return by_game, absence


def report(store, now=None):
    db = getattr(store, 'db', store)
    now = utc(now or pundits.now_utc())
    recent = [{k: a.get(k) for k in ('kind', 'player', 'player_id', 'answer', 'confidence', 'evidence', 'model',
                                     'answered_at', 'absence_kind', 'start_date', 'expected_games', 'source', 'score')}
              for a in answers(db)[:20]]
    return {'version': VERSION, 'read_only': True, 'status': 'unproven, display only',
            'spend_today': spent(db, pacific_day(now)),
            'caps': {'daily_usd': DAILY_BUDGET_USD, 'call_usd': CALL_BUDGET_USD,
                     'models': {kind: model_for(kind) for kind in KINDS}},
            'scorecard': scorecard(db) if has_tables(db) else {}, 'recent': recent,
            'basis': 'Structured Claude answers to fixed questions, scored prospectively against a formula-only '
                     'baseline. No forecast, lineup, autopilot or publish path reads them.'}
