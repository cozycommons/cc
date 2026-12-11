"""Reproduce one last-add decision from saved inputs; read-only, no ESPN access."""
from __future__ import annotations

import argparse
from copy import deepcopy
from datetime import datetime
import hashlib
import json
from pathlib import Path
import sqlite3
import sys
from time import monotonic

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'backend'))
from courtside import add_path, analytics_context
from courtside.forecast_model import scoring_date
from courtside.saved_evidence import replay_inputs


HUNTER = 4065732
CAMERON = 3138196
ATTEMPT = '7695d050-a10f-4db4-8c99-e67f342e9c6d'


def summarize(score: dict, baseline: dict) -> dict:
    return {key: score[key] for key in ('points', 'objective', 'keep_cost_spent', 'keep_cost_retained', 'days')} | {
        'gain': round(score['points'] - baseline['points'], 2),
        'net': round(score['objective'] - baseline['objective'], 2),
    }


def alternatives(inputs: dict, stamp: str, *, relative_durability: bool) -> dict:
    """Score the fixed drop against the captured pool without reading outcomes."""
    started = monotonic()
    data = deepcopy(inputs)
    # JSON turns NBA team-id keys into strings; the runtime calendar uses integers.
    for slate in data['slates']:
        slate['games'] = {int(team): game for team, game in slate['games'].items()}
    now = datetime.fromisoformat(stamp)
    days = [d for d in data['slates'] if scoring_date(now) <= d['date'] <= data['through']]
    roster = [add_path.price(p, data['through']) for p in data['roster']]
    pool = [add_path.price(p, data['through']) for p in data['pool']]
    unknown = []
    for p in roster + pool:
        if relative_durability:
            factor = (p.get('keep_durability') or {}).get('factor')
            if factor is None:
                unknown.append(p['id'])
                factor = 1.0
            if p.get('projection') is not None:
                p['projection'] *= factor
    budget = data['rules']['remaining_matchup']
    if budget != 1 or len(pool) > 250:
        raise ValueError('This fixed case requires one add and at most 250 captured pool cards')
    kwargs = dict(shrink=data['shrink'], budget=budget)
    baseline = add_path.score_path(roster, pool, [], days, data['payload'], now, **kwargs)
    if baseline is None:
        raise ValueError('Hold baseline is not reproducible')
    rows, refused = [], []
    for card in pool:
        if monotonic() - started > 55:
            raise TimeoutError('Alternative scoring exceeded its half of the 120-second budget')
        step = {'kind': 'swap', 'effective_date': '2026-11-15',
                'add': {'id': card['id']}, 'drop': {'id': CAMERON}}
        score = add_path.score_path(roster, pool, [step], days, data['payload'], now, **kwargs)
        if score is None:
            refused.append({'id': card['id'], 'name': card['name']})
            continue
        rows.append({'id': card['id'], 'name': card['name'], 'injury': card['injury'],
                     'durability': card.get('keep_durability'), **summarize(score, baseline)})
    rows.sort(key=lambda r: (-r['net'], r['id']))
    winner = rows[0] if rows and rows[0]['net'] > 0 else {'name': 'Hold Cameron Johnson', 'net': 0}
    return {'hold': summarize(baseline, baseline), 'ranked': rows, 'refused': refused,
            'choice': {'name': winner['name'], 'net': winner['net']}, 'unknown_durability': unknown,
            'lock': analytics_context.deadline(data['payload'], days, now)}


def report(db: sqlite3.Connection) -> dict:
    started = monotonic()
    swaps = [json.loads(raw) for raw, in db.execute('SELECT payload FROM swap_events ORDER BY seq')]
    event = next(r for r in swaps if r.get('attempt_id') == ATTEMPT and r.get('status') == 'ok')
    submitted = next(r['time'] for r in swaps if r.get('attempt_id') == ATTEMPT and r.get('status') == 'submitting')
    account = event['account_id']
    stamp, raw = db.execute('SELECT captured_at,payload FROM add_path_plans WHERE account_id=? '
                            'AND captured_at < ? ORDER BY captured_at DESC LIMIT 1', (account, submitted)).fetchone()
    saved = json.loads(raw)
    inputs = replay_inputs(db, saved)
    if not inputs:
        raise ValueError('No retained inputs at the fixed anchor')
    if inputs['through'] != '2026-11-15':
        raise ValueError('Wrong matchup horizon')
    baseline = alternatives(inputs, stamp, relative_durability=False)
    hunter = next(r for r in baseline['ranked'] if r['id'] == HUNTER)
    saved_step = next(r for r in saved['plan']['steps'] if r['add']['id'] == HUNTER and r['drop']['id'] == CAMERON)
    if abs(hunter['gain'] - saved_step['gain']) > .05:
        raise ValueError(f"Saved Hunter gain {saved_step['gain']} != replay {hunter['gain']}")
    sensitivity = alternatives(inputs, stamp, relative_durability=True)
    transitions, previous = [], object()
    for observed, payload in db.execute('SELECT observed_at,payload FROM injury_feed_snapshots ORDER BY observed_at'):
        row = json.loads(payload).get('players', {}).get(str(HUNTER))
        state = tuple((row or {}).get(k) for k in ('status', 'type', 'return_date'))
        if state != previous:
            transitions.append({'observed_at': observed, 'injury': row})
            previous = state
    lineups = []
    for day, captured, payload in db.execute('SELECT date,captured_at,payload FROM lineup_days '
                                            'WHERE account_id=? ORDER BY date', (account,)):
        for team, rows in json.loads(payload).items():
            for row in rows:
                if row['id'] == HUNTER:
                    lineups.append({'date': day, 'team_id': int(team), 'captured_at': captured, **row})
    # Matchup replay results retain all counting players, including those now on other teams.
    latest = db.execute('SELECT captured_at,payload FROM simulation_replays WHERE account_id=? '
                        'AND matchup_id=4 ORDER BY captured_at DESC LIMIT 1', (account,)).fetchone()
    replay = json.loads(latest[1])
    results = {}
    for day in replay['days']:
        if day['date'] == '2026-11-15':
            for side in day.get('results', []):
                for row in side:
                    results[row['id']] = row
    for variant in (baseline, sensitivity):
        for row in variant['ranked']:
            result = results.get(row['id'])
            row['observed_sunday'] = ({'points': result['actual'], 'finished': result['finished'],
                                        'basis': 'saved counting-player result, not a counterfactual roster score'}
                                       if result and result.get('actual') is not None else None)
    # Emit selected fields only. Saved payloads may contain account context; never export them.
    cards = [{k: p.get(k) for k in ('id', 'name', 'injury', 'projection', 'keep_value',
                                   'keep_durability', 'minutes_factor', 'health_context', 'minutes_history')}
             for p in inputs['roster'] + inputs['pool'] if p['id'] in (HUNTER, CAMERON)]
    if monotonic() - started > 120:
        raise TimeoutError('Retrospective exceeded its fixed wall budget')
    return {'id': 'hunter-last-add-v1', 'evidence': 'looked-at case, descriptive; promotes nothing',
            'anchor': stamp, 'input_sha256': hashlib.sha256(raw.encode()).hexdigest(),
            'outcomes_as_of': latest[0], 'transaction': {k: event.get(k) for k in
                ('time', 'add', 'drop', 'acquisitions', 'roster_lock', 'effective', 'status')},
            'cards': cards, 'saved_gain': saved_step['gain'], 'baseline': baseline,
            'relative_durability': sensitivity, 'hunter_feed_transitions': transitions,
            'hunter_saved_lineups': lineups,
            'execution_caveat': 'Planner eligibility only; fresh ESPN execution, pending offers and approval not reconstructed.'}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--database', type=Path, default=Path.home() / '.local/share/courtside/courtside.sqlite3')
    parser.add_argument('--output', type=Path, required=True, help='Private JSON destination outside the repository')
    args = parser.parse_args()
    repo = Path(__file__).resolve().parents[1]
    if args.output.resolve().is_relative_to(repo):
        parser.error('League results stay private: choose an output outside the repository')
    with sqlite3.connect(args.database.resolve().as_uri() + '?mode=ro', uri=True, timeout=5) as db:
        db.execute('PRAGMA query_only=ON')
        result = report(db)
    args.output.write_text(json.dumps(result, indent=2) + '\n')
    print(json.dumps({k: result[k] for k in ('id', 'anchor', 'saved_gain', 'outcomes_as_of')}))
    for name in ('baseline', 'relative_durability'):
        print(name, json.dumps(result[name]['choice']))


if __name__ == '__main__':
    main()
