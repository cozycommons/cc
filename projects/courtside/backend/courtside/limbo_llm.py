"""limbo-llm-weights-v1: a model scores each curated limbo case's situation against the target's, by a fixed rubric.

research/limbo/rubric-v1.md holds the rubric (sent verbatim) and the weight formula, both written before any call.
The model never sees an outcome: `limbo.situation` sends each case as it stood at the request. Two passes,
anonymized (primary) and named (a check, since names leak outcomes), each run twice for a stability check.

Calls start only from the owner CLI (`courtside limbo --score-similarity`): Codex `gpt-6.1-terra` with a strict
output schema in an empty private directory, no web search; fallback `claude -p` Sonnet with no tools under
$2.00 a Pacific day. Every score is cached per (target, case, rubric version, pass, run, snapshot hash) in the
append-only `limbo_llm_scores` table, so nothing is rescored unless a situation or the rubric changes.
Unproven and display only: `limbo.py` reads the saved rows by SQL for a third curve; the hand kernel stays the
verdict, and no decision, forecast, autopilot or publish path reads it.
"""
import hashlib
import json
import os
import random
import subprocess
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from . import limbo
from .storage import data_dir

RUBRIC_PATH = Path(__file__).resolve().parents[2] / 'research/limbo/rubric-v1.md'
RUBRIC_SHA = '6b94bebe6e9b'   # first 12 hex of the prompt's sha256; an edited rubric must be a new version
CODEX = os.environ.get('CODEX_BIN', '/opt/homebrew/bin/codex')
CODEX_MODEL = 'gpt-6.1-terra'
CODEX_TIMEOUT = 900
CLAUDE = os.environ.get('CLAUDE_BIN', '/opt/homebrew/bin/claude')
CLAUDE_MODEL = 'claude-sonnet-5-5'
CLAUDE_TIMEOUT = 600
CALL_BUDGET_USD = 0.50
DAILY_BUDGET_USD = 2.00     # owner 2026-11-14: Claude fallback cap
PACIFIC = ZoneInfo('America/Los_Angeles')


def prompt():
    text = RUBRIC_PATH.read_text()
    body = text.split('<!-- PROMPT -->', 1)[1].split('<!-- /PROMPT -->', 1)[0].strip()
    if hashlib.sha256(body.encode()).hexdigest()[:12] != RUBRIC_SHA:
        raise SystemExit(f'{RUBRIC_PATH.name} changed since {limbo.RUBRIC_VERSION}: bump the rubric version')
    return body


def schema():
    score = {'type': 'integer', 'minimum': 0, 'maximum': 10}
    item = {'type': 'object', 'additionalProperties': False, 'required': ['case', *limbo.DIMS, 'rationale'],
            'properties': {'case': {'type': 'string'}, **{d: score for d in limbo.DIMS},
                           'rationale': {'type': 'string'}}}
    return {'type': 'object', 'additionalProperties': False, 'required': ['scores'],
            'properties': {'scores': {'type': 'array', 'items': item}}}


def ensure(db):
    db.execute("""CREATE TABLE IF NOT EXISTS limbo_llm_scores (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, target_key TEXT NOT NULL, case_id TEXT NOT NULL,
        rubric_version TEXT NOT NULL, pass TEXT NOT NULL, run INTEGER NOT NULL, snapshot_hash TEXT NOT NULL,
        scored_at TEXT NOT NULL, model TEXT NOT NULL, scores TEXT NOT NULL, rationale TEXT NOT NULL,
        weight REAL NOT NULL, target TEXT NOT NULL, situation TEXT NOT NULL,
        UNIQUE (target_key, case_id, rubric_version, pass, run, snapshot_hash))""")
    db.execute("""CREATE TABLE IF NOT EXISTS limbo_llm_calls (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, called_at TEXT NOT NULL, target_key TEXT NOT NULL, pass TEXT NOT NULL,
        run INTEGER NOT NULL, model TEXT NOT NULL, status TEXT NOT NULL, cases INTEGER NOT NULL,
        latency_s REAL NOT NULL, cost_usd REAL, usage TEXT)""")
    for table in ('limbo_llm_scores', 'limbo_llm_calls'):
        db.execute(f"CREATE TRIGGER IF NOT EXISTS {table}_no_update BEFORE UPDATE ON {table} "
                   "BEGIN SELECT RAISE(ABORT, 'append only'); END")
        db.execute(f"CREATE TRIGGER IF NOT EXISTS {table}_no_delete BEFORE DELETE ON {table} "
                   "BEGIN SELECT RAISE(ABORT, 'append only'); END")
    db.commit()


def claude_spent(db, now):
    day = now.astimezone(PACIFIC).date().isoformat()
    rows = db.execute("SELECT called_at,cost_usd FROM limbo_llm_calls WHERE model LIKE 'claude%'").fetchall()
    return sum(c or 0 for at, c in rows if datetime.fromisoformat(at).astimezone(PACIFIC).date().isoformat() == day)


def message(target, labeled):
    return (prompt() + '\n\nTarget and cases JSON follows. Score every case against the target.\n\n'
            + json.dumps({'target': target, 'cases': [{'case': label, **sit} for label, sit in labeled]},
                         ensure_ascii=False))


def codex_command(workdir, schema_path):
    """`codex exec` in a read-only sandbox rooted in an empty private directory, no user config, no web search."""
    return [CODEX, 'exec', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '--ignore-rules',
            '--disable', 'apps', '--disable', 'browser_use', '--disable', 'computer_use', '-m', CODEX_MODEL,
            '-s', 'read-only', '-C', str(workdir), '--color', 'never', '--output-schema', str(schema_path),
            '--json', '-']


def call_codex(text, *, run=subprocess.run):
    """(output or None, usage or None, status)."""
    root = data_dir() / 'limbo' / 'codex'
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    schema_path = root / 'schema.json'
    schema_path.write_text(json.dumps(schema()))
    with tempfile.TemporaryDirectory(dir=root) as workdir:
        try:
            proc = run(codex_command(workdir, schema_path), input=text, cwd=workdir, capture_output=True, text=True,
                       timeout=CODEX_TIMEOUT)
        except subprocess.TimeoutExpired:
            return None, None, 'codex-timeout'
    msg, usage, failed = None, None, None
    for line in proc.stdout.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        item = event.get('item') or {}
        if event.get('type') == 'item.completed' and item.get('type') == 'agent_message':
            msg = item.get('text')
        elif event.get('type') == 'turn.completed':
            usage = event.get('usage')
        elif event.get('type') in ('turn.failed', 'error'):
            failed = event['type']
    if proc.returncode or failed or not isinstance(msg, str):
        return None, usage, f'codex-exit-{proc.returncode}' if proc.returncode else failed or 'no-message'
    try:
        return json.loads(msg), usage, 'ok'
    except ValueError:
        return None, usage, 'not-json'


def call(text, *, run=subprocess.run):
    """The Claude fallback: (output or None, cost or None, status). No tools, an empty private directory."""
    root = data_dir() / 'limbo' / 'claude'
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    cmd = [CLAUDE, '-p', '--model', CLAUDE_MODEL, '--output-format', 'stream-json', '--verbose',
           '--no-session-persistence', '--tools', '', '--no-chrome', '--max-turns', '3',
           '--max-budget-usd', f'{CALL_BUDGET_USD:.2f}', '--safe-mode', '--strict-mcp-config', '--setting-sources', '',
           '--json-schema', json.dumps(schema(), separators=(',', ':'))]
    try:
        proc = run(cmd, input=text, cwd=root, capture_output=True, text=True, timeout=CLAUDE_TIMEOUT)
    except subprocess.TimeoutExpired:
        return None, None, 'claude-timeout'
    result = None
    for line in proc.stdout.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if event.get('type') == 'result':
            result = event
    if result is None:
        return None, None, f'claude-exit-{proc.returncode}'
    cost = result.get('total_cost_usd')
    cost = float(cost) if isinstance(cost, (int, float)) else None
    out = result.get('structured_output')
    if result.get('subtype') != 'success' or result.get('is_error') or not isinstance(out, dict):
        return None, cost, str(result.get('subtype') or 'claude-error')[:40]
    return out, cost, 'ok'


def valid(output, labels):
    """{label: row} when every label is scored once with integer 0-10 scores, else None."""
    rows = (output or {}).get('scores') if isinstance(output, dict) else None
    if not isinstance(rows, list):
        return None
    got = {}
    for row in rows:
        if not isinstance(row, dict) or row.get('case') not in labels or row['case'] in got:
            return None
        if not all(isinstance(row.get(d), int) and 0 <= row[d] <= 10 for d in limbo.DIMS):
            return None
        got[row['case']] = {'scores': {d: row[d] for d in limbo.DIMS}, 'rationale': str(row.get('rationale', ''))[:300]}
    return got if set(got) == set(labels) else None


def score_batch(db, target_key, target, cases, situations, pass_, run, *, now=None, codex=call_codex, claude=call,
                log=print):
    """Score the cases not yet cached for one target, pass and run, in one call. Returns calls made (0 or 1)."""
    now = now or datetime.now(timezone.utc)
    todo = []
    for c, sit in zip(cases, situations):
        h = limbo.snapshot_hash(target, sit, pass_)
        if not db.execute('SELECT 1 FROM limbo_llm_scores WHERE target_key=? AND case_id=? AND rubric_version=? AND '
                          'pass=? AND run=? AND snapshot_hash=?',
                          (target_key, limbo.case_id(c), limbo.RUBRIC_VERSION, pass_, run, h)).fetchone():
            todo.append((c, sit, h))
    if not todo:
        return 0
    # Labels and order are shuffled per run (seeded), so the two runs also test order effects.
    rng = random.Random(f'{target_key}|{pass_}|{run}')
    order = list(range(len(todo)))
    rng.shuffle(order)
    labeled = [(f'Case {i + 1:02d}' if pass_ == 'anon' else f"{todo[j][1]['player']} ({todo[j][1]['season']})", j)
               for i, j in enumerate(order)]
    text = message(target, [(label, todo[j][1]) for label, j in labeled])
    labels = {label: j for label, j in labeled}
    attempts = [('codex', CODEX_MODEL)]
    if claude_spent(db, now) + CALL_BUDGET_USD <= DAILY_BUDGET_USD:
        attempts.append(('claude', CLAUDE_MODEL))
    for kind, model in attempts:
        started = time.monotonic()
        if kind == 'codex':
            output, usage, status = codex(text)
            cost = None
        else:
            output, cost, status = claude(text)
            usage = None
        got = valid(output, labels) if status == 'ok' else None
        status = status if got is not None or status != 'ok' else 'invalid'
        db.execute('INSERT INTO limbo_llm_calls(called_at,target_key,pass,run,model,status,cases,latency_s,cost_usd,'
                   'usage) VALUES(?,?,?,?,?,?,?,?,?,?)',
                   (now.isoformat(), target_key, pass_, run, model, status, len(todo),
                    round(time.monotonic() - started, 1), cost, json.dumps(usage) if usage else None))
        db.commit()
        log(f'  {target_key} {pass_} run {run}: {model} {status} ({len(todo)} cases, '
            f'{time.monotonic() - started:.0f} s)')
        if got is None:
            continue
        for label, j in labels.items():
            c, sit, h = todo[j]
            row = got[label]
            db.execute('INSERT INTO limbo_llm_scores(target_key,case_id,rubric_version,pass,run,snapshot_hash,'
                       'scored_at,model,scores,rationale,weight,target,situation) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
                       (target_key, limbo.case_id(c), limbo.RUBRIC_VERSION, pass_, run, h, now.isoformat(), model,
                        json.dumps(row['scores']), row['rationale'], limbo.llm_weight(row['scores']),
                        json.dumps(target, ensure_ascii=False), json.dumps(sit, ensure_ascii=False)))
        db.commit()
        return 1
    return 1


def score_live(store, names=(), now=None, log=print):
    """Score our trade-request players (or the named ones) against every curve case, both passes, both runs."""
    now = now or datetime.now(timezone.utc)
    db = store.db
    ensure(db)
    model, snaps = limbo.load_model(), limbo.load_situations()
    today = now.astimezone(PACIFIC).date()
    cases = limbo.curve_cases(model)
    done = []
    for rec in limbo._absence_records(db, now):
        if rec.get('role') != 'ours' or (names and not any(n.lower() in rec['name'].lower() for n in names)):
            continue
        news = limbo._news(db, rec['id'])
        cat = limbo.category(rec, news)
        if cat != 'sitting':
            if not names:
                continue
            log(f"{rec['name']}: limbo category {cat}, not sitting; scoring by name anyway (the panel shows the LLM "
                "curve only for a trade request)")
        targets = limbo.live_targets(db, rec, news, model, snaps, today)
        if targets is None:
            log(f"{rec['name']}: no sourced profile or situation snapshot; add one to limbo_situations.json")
            continue
        key = f"player:{rec['id']}"
        for pass_ in limbo.PASSES:
            sits = [limbo.case_situation(c, snaps, pass_) for c in cases]
            for run in limbo.RUNS:
                score_batch(db, key, targets[pass_], cases, sits, pass_, run, now=now, log=log)
        done.append(rec['name'])
    return done


# The checked-in study (research/limbo/llm-weights-v1.json): Murray as of 2026-11-14, when news-watch had him away
# from the team on a trade request, the inputs limbo-sensitivity-v1 used. Same key as the live panel, so the
# panel reuses these rows whenever his live situation hashes the same.
STUDY = {'name': 'Dejounte Murray', 'id': 3907497, 'today': '2026-11-14', 'status': 'away from team', 'team': None}


def study_targets(model, snaps):
    from datetime import date
    today = date.fromisoformat(STUDY['today'])
    live = {**limbo.profile(model, STUDY['name'], today), 'name': STUDY['name']}
    snap = snaps['live'][STUDY['name']]
    return {p: limbo.target_situation(live, snap, today, p, STUDY['status'], STUDY['team']) for p in limbo.PASSES}


def score_study(store, now=None, log=print):
    """Murray as of the study date, both passes and runs, then the walk-forward targets."""
    db = store.db
    ensure(db)
    model, snaps = limbo.load_model(), limbo.load_situations()
    cases = limbo.curve_cases(model)
    targets = study_targets(model, snaps)
    for pass_ in limbo.PASSES:
        sits = [limbo.case_situation(c, snaps, pass_) for c in cases]
        for run in limbo.RUNS:
            score_batch(db, f"player:{STUDY['id']}", targets[pass_], cases, sits, pass_, run, now=now, log=log)
    score_walk_forward(store, now=now, log=log)


def score_walk_forward(store, now=None, log=print):
    """Each curve case as target, scored (anonymized, run 1) against earlier curve cases only."""
    db = store.db
    ensure(db)
    model, snaps = limbo.load_model(), limbo.load_situations()
    pool = sorted(limbo.curve_cases(model), key=lambda c: c['onset'])
    for i, case in enumerate(pool):
        earlier = pool[:i]
        if len(earlier) < 3:
            continue
        target = limbo.case_as_target(case, snaps, 'anon')
        sits = [limbo.case_situation(c, snaps, 'anon') for c in earlier]
        score_batch(db, f'case:{limbo.case_id(case)}', target, earlier, sits, 'anon', 1, now=now, log=log)


def score(store, names=(), study=False, log=print):
    """The CLI entry: our live trade-request players (or the named ones), then optionally the checked-in study."""
    done = score_live(store, names, log=log)
    if study:
        score_study(store, log=log)
        done.append(f"study ({STUDY['name']} as of {STUDY['today']}, walk-forward)")
    return done


def calls_report(db):
    rows = db.execute('SELECT model,status,count(*),sum(latency_s),avg(latency_s),sum(coalesce(cost_usd,0)),'
                      'sum(cases) FROM limbo_llm_calls GROUP BY model,status').fetchall()
    return [{'model': m, 'status': s, 'calls': n, 'latency_s_total': round(t, 1), 'latency_s_mean': round(a, 1),
             'cost_usd': round(c, 4), 'cases': k} for m, s, n, t, a, c, k in rows]
