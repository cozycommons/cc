import json

import pytest
import sqlite3
from datetime import datetime, timedelta, timezone

from courtside import pundit_minutes as pm
from courtside import pundit_watch

AT = datetime(2026, 11, 10, 20, tzinfo=timezone.utc)  # 12:00 Pacific


def games(before, after, start=AT):
    """One played game a day ending the day before `start`, then games a day apart from two days after."""
    out = []
    for i, minutes in enumerate(before):
        tip = start - timedelta(days=len(before) - i)
        out.append({'tip': tip, 'observed': tip + timedelta(hours=3), 'dnp': False, 'minutes': minutes})
    for i, minutes in enumerate(after):
        tip = start + timedelta(days=1, hours=12) + timedelta(days=i)
        out.append({'tip': tip, 'observed': tip + timedelta(hours=3), 'dnp': False, 'minutes': minutes})
    return out


def call(**kw):
    base = {'creator': 'A', 'pid': 1, 'name': 'Riser', 'at': AT, 'team': 11, 'stance': 'add', 'direction': 1,
            'groups': ['role'], 'claims': {}, 'teammates': []}
    return {**base, **kw}


def test_a_called_role_that_holds_beats_matched_players_that_fade():
    jump = [20]*10 + [30]*5
    lines = {pid: games(jump, [24, 24, 24, 24, 24, 24, 24]) for pid in range(2, 8)}
    lines[1] = games(jump, [30, 30, 30, 30, 30, 30, 30])
    graded = pm.grade([call()], lines, AT + timedelta(days=30))
    first = [excess for _, band, excess in graded if band == (0, 2)]
    assert first == [6.0]  # (30 - 30) - (24 - 30): baseline known at the next Pacific midnight
    later = [excess for _, band, excess in graded if band == (2, 4)]
    assert later == [pytest.approx(4.8)]  # rebased: controls' last 5 already hold one faded game (28.8)


def test_learning_shrinks_toward_zero_and_never_flips_a_call():
    up = [(call(creator='A'), (0, 2), 3.0)] * 20 + [(call(creator='B'), (0, 2), 1.0)] * 20
    down = [(call(stance='sell', direction=-1), (0, 2), -2.0)] * 30
    weights = pm.learn(up + down)
    cell = weights[('role', (0, 2), 1)]
    assert cell['n'] == 40 and cell['mean'] == 2.0 and cell['edge'] == round(80/60, 2)
    assert cell['creators']['A']['edge'] > cell['edge'] > cell['creators']['B']['edge']
    assert weights[('role', (0, 2), -1)]['edge'] == 0.0  # wrong-way sell calls learn to zero, not to a buy


def test_live_shift_uses_the_strongest_call_at_its_age_and_fades():
    weights = {('role', (0, 2), 1): {'edge': 1.5, 'creators': {'A': {'edge': 2.0}}},
               ('role', (2, 4), 1): {'edge': 0.6, 'creators': {}},
               ('teammate', (0, 2), 1): {'edge': 1.0, 'creators': {}}}
    now = AT + timedelta(hours=6)
    rows = [call(creator='A'), call(creator='B', groups=['role', 'teammate']),
            call(creator='A', at=AT - timedelta(days=1))]  # older call from A: superseded by its newest
    shift = pm.live(rows, weights, now)[1]
    assert shift['shift'] == 2.0  # max, not 2.0 + 1.5
    assert [c['creator'] for c in shift['calls']] == ['A', 'B']
    old = pm.live([call(creator='B', at=AT - timedelta(days=3))], weights, now)[1]
    assert old['shift'] == 0.6
    assert pm.live([call(at=AT - timedelta(days=8))], weights, now) == {}


def test_borrowed_role_reads_espn_for_the_named_teammate():
    feed = {7: {'name': 'Tyrese Haliburton', 'team': 11, 'status': 'Out', 'return_date': '2026-11-20'},
            8: {'name': 'Other Haliburton', 'team': 3, 'status': 'Out', 'return_date': '2026-12-30'}}
    now = AT + timedelta(hours=1)
    row = call(teammates=['Halliburton', 'Pascal Siakam', 'unstated Jazz players'])
    found = pm.borrowed(row, feed, now, known={'pascal siakam'})
    assert found[0] == {'teammate': 'Tyrese Haliburton', 'teammate_id': 7, 'status': 'Out',
                        'return_date': '2026-11-20', 'back': False}
    assert found[1]['back'] is True and len(found) == 2  # a known player off the report is back; junk is skipped
    p = {'shift': 1.0, 'borrowed': found[:1], 'calls': []}
    assert pm.borrowed_soon(p, now)
    assert not pm.borrowed_soon({'borrowed': [{**found[0], 'return_date': '2027-02-01'}]}, now)


def test_extraction_keeps_only_stated_input_claims():
    assert pundit_watch.claims({'expected_minutes': 28, 'starting': True, 'role_until': '2026-12-13'}) == \
        {'expected_minutes': 28, 'starting': True, 'role_until': '2026-12-13'}
    assert pundit_watch.claims({'expected_minutes': 60, 'starting': None, 'role_until': "Haliburton's return"}) == {}
    assert pm.claims_text({'expected_minutes': 28, 'starting': True, 'role_until': '2026-12-13'}) == \
        ' (~28 min, starting, till 12-13)'


def test_run_freezes_once_a_day_and_display_reads_it():
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE accounts(id TEXT, season INTEGER)')
    db.execute("INSERT INTO accounts VALUES('a', 2027)")
    db.execute('CREATE TABLE breakout_games(account_id, season, player_id, event_id, payload)')
    db.execute('CREATE TABLE pundit_takes(seq INTEGER PRIMARY KEY, take_key, creator, item_key, player_id, '
               'published_at, observed_at, payload)')
    take = {'player_id': 1, 'player_name': 'Riser', 'creator': 'A', 'stance': 'add', 'origin': 'extraction',
            'extraction_confidence': .9, 'published_at': AT.isoformat(), 'observed_at': AT.isoformat(),
            'mechanisms': [{'id': 'role_minutes'}], 'team': 11}
    db.execute('INSERT INTO pundit_takes(take_key,creator,item_key,player_id,published_at,observed_at,payload) '
               'VALUES(?,?,?,?,?,?,?)', ('k', 'A', 'i', 1, AT.isoformat(), AT.isoformat(), json.dumps(take)))

    class Store:
        pass
    store = Store()
    store.db = db
    now = AT + timedelta(hours=2)
    assert pm.run(store, now)['status'] == 'ok'
    assert pm.run(store, now + timedelta(hours=1))['status'] == 'already frozen'
    shown = pm.display(db, now + timedelta(hours=1))
    assert shown[1]['shift'] == 0.0 and shown[1]['calls'][0]['creator'] == 'A'  # no settled calls yet: no edge

