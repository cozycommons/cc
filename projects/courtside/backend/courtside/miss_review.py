"""miss-review-v1: a weekly LLM read of where the learning loop's pundit calls missed, proposing what to test next.

Owner, 2026-11-22: "I want to leverage LLMs heavily in this process. But statistical edge is always a component",
then "yes to all three" (the third: a weekly review of misses that proposes new claim types). Once per ISO week,
inside the pundit-watch job, one headless call (pundit extraction's no-tools invocation, `pundit_watch.run_model`)
reads the last REVIEW_DAYS of graded calls: the worst and best by signed minutes against matched players
(pundit_minutes.grade), with each take's paraphrased reason, mechanisms and stated claims, plus the current learned
edges. It returns at most five hypotheses, each with what to extract and how to grade it on an input.

Hypotheses are proposals, never weights: each becomes a test only when written into a protocol and graded like any
signal (signal_gate.py). Caps: CALL_BUDGET_USD per call, MAX_ATTEMPTS per ISO week. Model calls start only from the
CLI's pundit-watch run (tests/test_boundaries.py). Rows are append-only and private; the Pundits tab shows the
latest review (display only).
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import re

VERSION = 'miss-review-v1'
MODEL = 'claude-opus-5-5'
CALL_BUDGET_USD = 0.75
MAX_ATTEMPTS = 2
REVIEW_DAYS = 21
WORST, BEST = 15, 10
KINDS = ('new_claim', 'extraction_fix', 'mechanism_split', 'source_weight')

PROMPT = """You review a private fantasy basketball app's learning loop. An extractor turns pundit videos into calls
(stance, mechanisms, stated claims). Each call is graded on the input it names: the player's minutes per played game
in an age band after the call, against matched players with the same recent minutes, signed by the call's direction
(positive = the call was right about minutes). Input JSON has the worst and best graded calls (id, player, creator,
stance, mechanisms, the take's paraphrased reason, stated claims, age band, signed minutes) and the current learned
edges by mechanism group, band and direction.
Find patterns that separate misses from hits and propose at most five hypotheses the app could test. Each must be
gradeable on an input (minutes, starts, games played, return date), extractable from what a creator says, and
supported by calls in the input (cite their ids). Never invent players, facts or numbers beyond the input.
For each hypothesis:
- name: short kebab-case id.
- kind: new_claim (a new field the extractor should capture), extraction_fix (the extractor misreads something),
  mechanism_split (one mechanism hides two different situations), or source_weight (a creator or source differs).
- what: the pattern, in your own words, at most 40 words.
- extract: what the extractor would capture, at most 30 words.
- grade: the input and window it would be graded on, at most 30 words.
- evidence: ids of input calls that support it.
- direction: raise or lower (what the claim would do to a player's minutes).
Also return summary: one sentence, at most 30 words."""

SCHEMA = {
    'type': 'object', 'additionalProperties': False, 'required': ['summary', 'hypotheses'],
    'properties': {
        'summary': {'type': 'string'},
        'hypotheses': {'type': 'array', 'maxItems': 5, 'items': {
            'type': 'object', 'additionalProperties': False,
            'required': ['name', 'kind', 'what', 'extract', 'grade', 'evidence', 'direction'],
            'properties': {'name': {'type': 'string'}, 'kind': {'type': 'string', 'enum': list(KINDS)},
                           'what': {'type': 'string'}, 'extract': {'type': 'string'}, 'grade': {'type': 'string'},
                           'evidence': {'type': 'array', 'items': {'type': 'integer'}},
                           'direction': {'type': 'string', 'enum': ['raise', 'lower']}}}}}}


def _tables(db):
    return {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def init(db):
    with db:
        db.execute('CREATE TABLE IF NOT EXISTS miss_reviews(seq INTEGER PRIMARY KEY, week TEXT NOT NULL, '
                   'at TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL)')


def week(now):
    year, number, _ = now.isocalendar()
    return f'{year}-W{number:02d}'


def inputs(db, now):
    """The graded calls the model reads: worst and best by signed minutes, one entry per call and band."""
    from . import minutes_trend, pundit_minutes
    account = pundit_minutes._account(db)
    if account is None:
        return None
    lines = {pid: [g for g in games if g['observed'] <= now] for pid, games in minutes_trend.box_lines(db, *account).items()}
    rows = pundit_minutes.calls(db, now, since=now - timedelta(days=REVIEW_DAYS + pundit_minutes.LIVE_DAYS))
    graded = pundit_minutes.grade(rows, lines, now)
    if not graded:
        return None
    entries = [{'player': row['name'], 'creator': row['creator'], 'stance': row['stance'], 'mechanisms': row['groups'],
                'reason': row.get('reason'), 'claims': row.get('claims') or {}, 'band': f'{band[0]}-{band[1]}d',
                'signed_minutes': round(excess, 2)} for row, band, excess in graded]
    entries.sort(key=lambda e: e['signed_minutes'])
    chosen = entries[:WORST] + entries[-BEST:] if len(entries) > WORST + BEST else entries
    for i, e in enumerate(chosen):
        e['id'] = i
    weights = pundit_minutes.learn(graded)
    return {'as_of': now.isoformat(), 'calls': chosen, 'graded': len(graded),
            'edges': [{'group': g, 'band': f'{b[0]}-{b[1]}d', 'direction': 'up' if d > 0 else 'down',
                       'edge': w['edge'], 'n': w['n']} for (g, b, d), w in sorted(weights.items())]}


def clean(output, ids):
    """Strict cleanup: known kinds, short paraphrases, evidence only from the input. Raises ValueError."""
    if not isinstance(output, dict) or not isinstance(output.get('hypotheses'), list):
        raise ValueError('hypotheses missing')
    out = []
    for h in output['hypotheses'][:5]:
        if not isinstance(h, dict) or h.get('kind') not in KINDS or h.get('direction') not in ('raise', 'lower'):
            raise ValueError('hypothesis')
        evidence = [i for i in h.get('evidence') or [] if isinstance(i, int) and i in ids]
        name = re.sub(r'[^a-z0-9-]', '', str(h.get('name') or '').lower())[:40]
        if not name or not evidence:
            continue  # A hypothesis that cites nothing in the input is not kept.
        out.append({'name': name, 'kind': h['kind'], 'direction': h['direction'], 'evidence': evidence,
                    **{k: ' '.join(str(h.get(k) or '').split()[:45])[:300] for k in ('what', 'extract', 'grade')}})
    return {'summary': ' '.join(str(output.get('summary') or '').split()[:35])[:240], 'hypotheses': out}


def call(payload, *, run=None):
    from . import pundit_watch
    kwargs = {'run': run} if run else {}
    return pundit_watch.run_model(payload, model=MODEL, budget=CALL_BUDGET_USD, prompt=PROMPT, schema=SCHEMA, **kwargs)


def run(store, now=None, *, ask_models=True, run_model=None):
    """At most one done review per ISO week, MAX_ATTEMPTS calls; skipped without graded calls or model calls."""
    now = now or datetime.now(timezone.utc)
    db = store.db
    init(db)
    key = week(now)
    rows = db.execute('SELECT status FROM miss_reviews WHERE week=?', (key,)).fetchall()
    if any(r[0] == 'done' for r in rows):
        return {'version': VERSION, 'status': 'done this week'}
    if len(rows) >= MAX_ATTEMPTS:
        return {'version': VERSION, 'status': 'attempts used'}
    if not ask_models:
        return {'version': VERSION, 'status': 'skipped: no model calls'}
    payload = inputs(db, now)
    if payload is None:
        return {'version': VERSION, 'status': 'skipped: no graded calls'}
    output, cost, status = call(payload, run=run_model)
    record = {'version': VERSION, 'model': MODEL, 'cost_usd': cost, 'call_status': status, 'graded': payload['graded'],
              'calls': payload['calls']}
    try:
        record.update(clean(output, {c['id'] for c in payload['calls']}) if status == 'ok' else {})
        state = 'done' if status == 'ok' else 'failed'
    except ValueError as error:
        record['error'], state = str(error), 'failed'
    with db:
        db.execute('INSERT INTO miss_reviews(week, at, status, payload) VALUES(?,?,?,?)',
                   (key, now.isoformat(), state, json.dumps(record)))
    return {'version': VERSION, 'status': state, 'hypotheses': len(record.get('hypotheses') or []), 'cost_usd': cost}


def latest(db):
    """The newest done review for the UI: summary, hypotheses (with their cited calls) and when."""
    if 'miss_reviews' not in _tables(db):
        return None
    row = db.execute("SELECT week, at, payload FROM miss_reviews WHERE status='done' ORDER BY seq DESC LIMIT 1").fetchone()
    if not row:
        return None
    p = json.loads(row[2])
    calls = {c['id']: c for c in p.get('calls') or []}
    return {'version': VERSION, 'week': row[0], 'at': row[1], 'summary': p.get('summary'), 'graded': p.get('graded'),
            'hypotheses': [{**h, 'cited': [{k: calls[i].get(k) for k in ('player', 'creator', 'stance', 'band',
                                                                        'signed_minutes')}
                                           for i in h['evidence'] if i in calls][:4]}
                           for h in p.get('hypotheses') or []]}
