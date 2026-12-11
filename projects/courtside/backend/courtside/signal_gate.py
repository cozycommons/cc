"""signal-gate-v1: one edge gate for every LLM-derived signal that may enter the core model.

Owner, 2026-11-22: "I want to leverage LLMs heavily in this process. But statistical edge is always a component and
bring it back into the core model", then "Auto, with a tripwire" and "yes to all three and make sure the final loop
back is that we also fix it so that it works in the UI too" (docs/strategy.md#graduation step 4).

An LLM extracts; deterministic grading decides. Each signal registers a Spec: what it changes in the core model and
a rows function that scores, on outcomes after GATE_START or its last flip, how much closer the core model's own
forecast gets with the signal than without (`gain`, in the signal's unit, positive = better). Promote when at least
min_rows rows on min_players players over min_days days have a player-clustered 95% lower bound of the mean gain
above 0. Demote (tripwire) when, since the flip or over the trailing trip_days, at least trip_rows rows average a
negative gain. Every flip is appended to `signal_promotions` and pushed once. The owner switch
`courtside autopilot --signal-off NAME` keeps a signal out of the core model whatever the gate says.

Core readers call `enabled(db, name)` and read their inputs by SQL. The pundit-watch job calls `settle` once a day
after the day's freezes. `status` is the UI's view (the Pundits tab's learning-loop card, /api/pundit-feed).
"""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import json
import random
from typing import Callable

VERSION = 'signal-gate-v1'
GATE_START = datetime(2026, 11, 23, 8, tzinfo=timezone.utc)
DRAWS, SEED = 10_000, 20261122


@dataclass(frozen=True)
class Spec:
    name: str
    label: str           # plain words for the UI
    target: str          # what it changes in the core model when promoted
    unit: str            # gain unit: 'min' or 'days'
    rows: Callable       # rows(db, lines, since, now) -> [{'pid', 'day', 'gain'}]
    min_rows: int
    min_players: int
    min_days: int
    trip_days: int
    trip_rows: int
    start: datetime = GATE_START


def specs():
    """Every registered signal, in UI order."""
    from . import news_signals, pundit_minutes
    return [pundit_minutes.SPEC, pundit_minutes.BORROWED_SPEC, news_signals.LIMIT_SPEC, news_signals.RETURN_SPEC]


def spec(name):
    return next(s for s in specs() if s.name == name)


def names():
    return [s.name for s in specs()]


def _tables(db):
    return {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def init(db):
    with db:
        db.execute('CREATE TABLE IF NOT EXISTS signal_promotions(seq INTEGER PRIMARY KEY, signal TEXT NOT NULL, '
                   'at TEXT NOT NULL, state TEXT NOT NULL, payload TEXT NOT NULL)')


def promotion(db, name):
    """The latest flip for a signal by SQL: {'state', 'at', ...}; 'shadow' before any flip."""
    if 'signal_promotions' not in _tables(db):
        return {'state': 'shadow', 'at': None}
    row = db.execute('SELECT state, at, payload FROM signal_promotions WHERE signal=? ORDER BY seq DESC LIMIT 1',
                     (name,)).fetchone()
    return {'state': row[0], 'at': row[1], **json.loads(row[2])} if row else {'state': 'shadow', 'at': None}


def switched_off(db):
    """The owner's off list from the saved autopilot config, by SQL."""
    if 'preferences' not in _tables(db):
        return set()
    row = db.execute("SELECT payload FROM preferences WHERE key='autopilot'").fetchone()
    return set((json.loads(row[0]) if row else {}).get('signals_off') or ())


def enabled(db, name):
    """True only while the gate says promoted and the owner has not switched the signal off."""
    try:
        return promotion(db, name)['state'] == 'promoted' and name not in switched_off(db)
    except Exception:  # A failed read keeps the signal out: the core model without it is the fallback.
        return False


def clustered(rows):
    """Player-clustered bootstrap of the mean gain: {'mean', 'low', 'high'}."""
    by = defaultdict(list)
    for r in rows:
        by[r['pid']].append(r['gain'])
    keys = sorted(by)
    rng = random.Random(SEED)
    total, count = sum(map(sum, by.values())), sum(map(len, by.values()))
    means = []
    for _ in range(DRAWS):
        pick = [by[k] for k in rng.choices(keys, k=len(keys))]
        means.append(sum(map(sum, pick))/sum(map(len, pick)))
    means.sort()
    return {'mean': round(total/count, 3), 'low': round(means[int(.025*DRAWS)], 3),
            'high': round(means[int(.975*DRAWS)], 3)}


def lines_for(db):
    from . import minutes_trend
    try:
        rows = db.execute('SELECT id, season FROM accounts').fetchall()
    except Exception:  # No accounts table: no box lines.
        return {}
    return minutes_trend.box_lines(db, *rows[0]) if len(rows) == 1 else {}


def evaluate(db, now, s, lines=None):
    """The gate or the tripwire for one signal; returns state, whether it flips, and its evidence. No write."""
    current = promotion(db, s.name)
    lines = lines_for(db) if lines is None else lines
    if current['state'] == 'promoted':
        since = max(now - timedelta(days=s.trip_days), datetime.fromisoformat(current['at']))
        rows = s.rows(db, lines, since, now)
        mean = sum(r['gain'] for r in rows)/len(rows) if rows else None
        evidence = {'rule': 'tripwire', 'since': since.isoformat(), 'rows': len(rows),
                    'mean': None if mean is None else round(mean, 3), 'need': {'rows': s.trip_rows}}
        if len(rows) >= s.trip_rows and mean < 0:
            return {'state': 'demoted', 'flip': True, 'evidence': evidence}
        return {**current, 'flip': False, 'evidence': evidence}
    since = max(s.start, datetime.fromisoformat(current['at'])) if current['at'] else s.start
    rows = s.rows(db, lines, since, now)
    players, days = len({r['pid'] for r in rows}), len({r['day'] for r in rows})
    evidence = {'rule': 'gate', 'since': since.isoformat(), 'rows': len(rows), 'players': players, 'days': days,
                'need': {'rows': s.min_rows, 'players': s.min_players, 'days': s.min_days}}
    if rows:
        evidence['gain'] = clustered(rows)
    if len(rows) >= s.min_rows and players >= s.min_players and days >= s.min_days and evidence['gain']['low'] > 0:
        return {'state': 'promoted', 'flip': True, 'evidence': evidence}
    return {**current, 'flip': False, 'evidence': evidence}


WORDS = {'promoted': '{label} now feed the core model: they beat its own forecast',
         'demoted': '{label} switched off in the core model: the tripwire fired'}


def settle(db, now, *, push=None, only=None):
    """Evaluate every signal (or `only`), record and push each flip once. Called by the pundit-watch job."""
    init(db)
    lines = lines_for(db)
    out = {}
    for s in specs():
        if only and s.name not in only:
            continue
        try:
            result = evaluate(db, now, s, lines)
        except Exception as error:  # One signal's failure never stops another's gate.
            out[s.name] = {'error': type(error).__name__}
            continue
        if result.get('flip'):
            with db:
                db.execute('INSERT INTO signal_promotions(signal, at, state, payload) VALUES(?,?,?,?)',
                           (s.name, now.isoformat(), result['state'], json.dumps({'evidence': result['evidence']})))
            if push is None:
                from .out_starter import push
            result['pushed'] = push('Courtside learning loop', WORDS[result['state']].format(label=s.label),
                                    priority='default')
        out[s.name] = {'state': result['state'], 'flip': bool(result.get('flip')), 'evidence': result['evidence']}
    return out


def status(db, now):
    """The learning loop for the UI: each signal's state, what it changes, the gate's progress and the last flip."""
    off = switched_off(db)
    lines = lines_for(db)
    out = []
    for s in specs():
        try:
            result = evaluate(db, now, s, lines)
        except Exception as error:  # Display only: one failed read shows as unknown.
            result = {'state': 'unknown', 'evidence': {'error': type(error).__name__}}
        current = promotion(db, s.name)
        out.append({'name': s.name, 'label': s.label, 'target': s.target, 'unit': s.unit,
                    'state': current['state'], 'off': s.name in off, 'since': current.get('at'),
                    'evidence': result.get('evidence')})
    return {'version': VERSION, 'signals': out}
