#!/usr/bin/env python3
"""Offline, read-only keep-cost replay. Missing historical inputs are unknown, never synthesized."""
import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import sqlite3

from courtside import add_path
from courtside.autopilot_review import hindsight
from courtside.saved_evidence import replay_inputs


def replay(db):
    rows = []
    for aid, season, captured, matchup, raw in db.execute(
            'SELECT account_id,season,captured_at,matchup_id,payload FROM add_path_plans ORDER BY captured_at'):
        old = json.loads(raw)
        source = replay_inputs(db, old)
        holds = db.execute('SELECT payload FROM autopilot_hold_lists WHERE account_id=? AND computed_at<=? '
                           'ORDER BY computed_at DESC LIMIT 1', (aid, captured)).fetchone()
        row = {'capture': captured, 'old_drop': None, 'new_drop': None, 'changed': None,
               'old_realized': None, 'new_realized': None, 'status': 'missing full captured inputs',
               'hold_list_available': bool(holds)}
        before = next(iter((old.get('plan') or {}).get('steps') or []), None)
        row['old_drop'] = (before or {}).get('drop', {}).get('name')
        if source:
            inputs = dict(source)
            inputs['now'] = datetime.fromisoformat(captured)
            inputs['slates'] = [{**s, 'games': {int(team): game for team, game in s['games'].items()}}
                                for s in inputs['slates']]
            result = add_path.build(**inputs)
            after = next(iter(result['plan']['steps']), None)
            row.update(new_drop=(after or {}).get('drop', {}).get('name'),
                       changed=((before or {}).get('drop') or {}).get('id') != ((after or {}).get('drop') or {}).get('id')
                       or ((before or {}).get('add') or {}).get('id') != ((after or {}).get('add') or {}).get('id'),
                       status=result['blocked_reason'] or 'rebuilt')
            # The existing settled-game scorer requires complete schedule and box-line coverage.
            scoring = (inputs['payload'].get('settings', {}).get('scoringSettings') or {}).get('scoringItems') or []
            for key, step in [('old_realized', before), ('new_realized', after)]:
                if step and scoring:
                    scored = hindsight(db, aid, season, [{'step': step, 'matchup': matchup,
                        'recorded_at': captured, 'status': 'replay', 'blocked_by': []}],
                        {matchup: inputs['through']}, scoring, datetime.now(timezone.utc))
                    if scored and scored[0]['settled']:
                        row[key] = scored[0]['delta']
        rows.append(row)
    return rows



def legacy_builder():
    """Frozen production engine, never imported by a runtime decision path."""
    import importlib.util
    path = Path(__file__).parent / 'fixtures' / 'add_path_v13.py'
    spec = importlib.util.spec_from_file_location('add_path_v13', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.build


def compare(inputs, captured_steps=()):
    from copy import deepcopy
    source = deepcopy(inputs)
    source['now'] = datetime.fromisoformat(source.pop('as_of')) if 'as_of' in source else source['now']
    source['slates'] = [{**s, 'games': {int(k): v for k, v in s['games'].items()}} for s in source['slates']]
    old = legacy_builder()(**deepcopy(source))
    roster = [add_path.price(p, source['through']) for p in source['roster']]
    pool = [add_path.price(p, source['through']) for p in source['pool']]
    choices = []
    for steps in (old['plan']['steps'], captured_steps):
        scored = add_path.score_path(roster, pool, steps, source['slates'], source['payload'],
                                    source['now'], shrink=source.get('shrink', 1),
                                    budget=source['rules']['remaining_matchup'])
        if scored:
            choices.append(scored)
    seed = max(choices, key=lambda p: p['objective'], default=None)
    source['basis'] = {**(source.get('basis') or {}), 'seed_steps': list(seed['steps']) if seed else []}
    new = add_path.build(**deepcopy(source))
    repeat = add_path.build(**deepcopy(source))
    assert new['plan'] == repeat['plan']
    baseline = new['baseline']['points']
    if seed:
        assert new['plan']['net'] >= round(seed['objective']-baseline, 2)
    def path(steps):
        return [{'date': s['effective_date'], 'drop': (s.get('drop') or {}).get('name'),
                 'add': s['add']['name']} for s in steps]
    return {'v13_gain': old['plan']['gain'], 'v13_path': path(old['plan']['steps']),
            'v13_truncated': old['truncated'],
            'feasible_v13_net': round(seed['objective']-baseline, 2) if seed else None,
            'v14_gain': new['plan']['gain'], 'v14_net': new['plan']['net'],
            'v14_spent': new['plan']['keep_cost_spent'], 'v14_low': new['plan']['pool_x08_gain'],
            'v14_path': path(new['plan']['steps']), 'v14_runtime_ms': new['runtime_ms'],
            'v14_truncated': new['truncated'], 'repeat_equal': True,
            'seed_accepted': new['seed_accepted']}


def compare_radar(db, path):
    """All retained full captures plus the latest Radar's reconstructable inputs."""
    from courtside import whatif
    from courtside.storage import SQLiteStore
    rows = []
    for captured, raw in db.execute('SELECT captured_at,payload FROM add_path_plans ORDER BY captured_at'):
        old = json.loads(raw)
        if inputs := replay_inputs(db, old):
            source = {**inputs, 'now': datetime.fromisoformat(captured)}
            rows.append({'capture': captured, **compare(source, old['plan']['steps'])})
    # SQLiteStore's constructor migrates schemas; bypass it for strictly read-only evidence.
    store = SQLiteStore.__new__(SQLiteStore)
    store.path, store.db = str(path), db
    saved, live, ctx = whatif._load(store)
    source = {**ctx['plan']['replay_inputs'], 'now': ctx['now']}
    rows.append({'capture': saved['as_of'], 'source': 'latest Radar',
                 **compare(source, saved['add_plan']['plan']['steps'])})
    return rows

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--db', type=Path, required=True)
    parser.add_argument('--json', action='store_true')
    parser.add_argument('--compare-radar', action='store_true')
    args = parser.parse_args()
    with sqlite3.connect(args.db.resolve().as_uri()+'?mode=ro', uri=True) as db:
        rows = compare_radar(db, args.db) if args.compare_radar else replay(db)
    if args.json or args.compare_radar:
        print(json.dumps(rows, indent=2))
    else:
        rebuilt = [r for r in rows if r['status'] == 'rebuilt']
        print('saved | rebuilt | first step differs | unavailable')
        print(f"{len(rows)} | {len(rebuilt)} | {sum(r['changed'] for r in rebuilt)} | {len(rows)-len(rebuilt)}")
        print('Drops and realized points (complete settled coverage only):')
        for r in rows:
            print(f"{r['capture']} | {r['old_drop']} -> {r['new_drop']} | {r['old_realized']} / {r['new_realized']} | {r['status']}")


if __name__ == '__main__':
    main()
