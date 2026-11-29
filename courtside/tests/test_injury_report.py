"""courtside injuries on an isolated store: feed snapshots joined to owners, with changes."""
import hashlib
import json
import sqlite3
from types import SimpleNamespace

from courtside import injury_feed, injury_report


def snap(observed_at, players):
    normalized = {str(pid): r for pid, r in players.items()}
    raw = json.dumps({'players': normalized})
    return {'source': 'test', 'observed_at': observed_at, 'feed_timestamp': None,
            'sha256': hashlib.sha256(injury_feed.canonical(normalized).encode()).hexdigest(),
            'raw_sha256': hashlib.sha256(raw.encode()).hexdigest(), 'players': normalized, 'raw': raw}


def report(status, ret='2026-11-08'):
    return {'name': f'P {status}', 'status': status, 'type': 'Ankle', 'return_date': ret, 'date': '2026-11-07T15:05Z'}


def test_injuries_join_owners_and_name_what_changed():
    store = SimpleNamespace(db=sqlite3.connect(':memory:'))
    injury_feed.save(store.db, snap('2026-11-06T16:00:00+00:00', {1: report('Out'), 2: report('Out'), 3: report('Out')}))
    latest = snap('2026-11-07T16:00:00+00:00', {1: report('Day-To-Day'), 2: report('Out', '2026-11-10'), 4: report('Out'),
                                               9: report('Out')})
    ref = {**injury_feed.reference({**latest, 'archive': injury_feed.save(store.db, latest)}), 'status': 'ok'}
    owners = {pid: {'team_id': 3, 'team': 'Ours'} for pid in (1, 2, 3, 4)} | {9: {'team_id': 7, 'team': 'Next'}}
    result = injury_report.report(store, {'as_of': latest['observed_at'], 'injury_feed': ref}, owners,
                                  [('ours', 3), ('this week', 9), ('week 4', 7)])
    ours, empty, later = result['teams']
    assert {r['id']: r['change'] for r in ours['rows']} == {
        1: 'Out → Day-To-Day', 2: 'return 2026-11-08 → 2026-11-10', 4: 'new', 3: 'cleared'}
    assert ours['rows'][-1]['id'] == 3 and empty['rows'] == [] and later['rows'][0]['id'] == 9
    assert result['previous_at'] == '2026-11-06T16:00:00+00:00'
    assert 'Out → Day-To-Day' in injury_report.text(result)
