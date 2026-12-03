"""Empty-start attribution uses only saved evidence and the live legal-slot planner."""
import json
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from courtside import lost_start_empty as empty, lost_starts
from test_adversarial_flow import ledger_db, row

DAY = '2026-11-13'
TIP = datetime.fromisoformat('2026-11-14T00:00:00+00:00')
AT = TIP.replace(hour=23, day=13, minute=40)


def context(pool, *, boxes=None, teams=None):
    return ({DAY: [1]}, [(AT, {'matchup_id': 4, 'pool': pool,
                             'teams': teams or [{'id': 3, 'cap': 7, 'used_matchup': 5}]})],
            [], boxes if boxes is not None else {999: [{'tip': TIP, 'stats': {0: 0}}]}, [{'stat_id': 0, 'points': 1}], [])


def player(pid, projection, eligible=(4, 11, 12)):
    return {'id': pid, 'name': str(pid), 'team': 1, 'eligible': list(eligible),
            'status': 'FREEAGENT', 'injury': 'ACTIVE', 'projection': projection}


def test_one_player_one_slot_and_projection_selects_not_actual():
    pool = [player(1, 30), player(2, 20), player(3, 10)]
    boxes = {1: [{'tip': TIP, 'stats': {0: 4}}], 2: [{'tip': TIP, 'stats': {0: 2}}],
             3: [{'tip': TIP, 'stats': {0: 100}}]}
    e = empty.price(DAY, [row(9, 12, [4, 12], 0, game=False, tip=TIP.isoformat(), out=True)],
                    {4: 1, 11: 1, 12: 2, 13: 1}, 3, context(pool, boxes=boxes))
    assert {p['id'] for p in e['fills']} == {1, 2}
    assert sum(p['actual'] for p in e['fills']) == 6
    assert e['empty_starts'] == 2
    assert e['snapshot_age_hours'] == pytest.approx(1/3)
    assert sum(p['free_move'] for p in e['fills']) == 0  # OUT but not IR-eligible


def test_ir_opening_is_one_free_fill_and_no_drop_is_assumed():
    rows = [row(9, 12, [4, 12, 13], 0, game=False, out=True)]
    ctx = context([player(1, 30), player(2, 20)])
    e = empty.price(DAY, rows, {4: 1, 11: 1, 12: 2, 13: 1}, 3, ctx)
    assert sum(p['free_move'] for p in e['fills']) == 1
    assert e['unknown_actual'] == 2
    rows.append(row(8, 13, [4, 13], 0, game=False, out=True))
    e = empty.price(DAY, rows, {4: 1, 11: 1, 12: 2, 13: 1}, 3, ctx)
    assert not any(p['free_move'] for p in e['fills'])


def test_missing_pool_and_missing_boxes_are_unknown_not_zero():
    e = empty.price(DAY, [], {4: 1}, 3, ({DAY: [1]}, [], [], {}, None, []))
    assert e['unknown_pricing'] == 1 and e['adds_left'] is None
    e = empty.price(DAY, [], {4: 1}, 3, context([player(1, 30)]))
    assert e['fills'][0]['actual'] is None


def test_matchup_budget_is_shared_across_days_not_reset_daily():
    def day(date, values, left):
        return {'date': date, 'points': 0, 'empty': {'matchup_id': 4, 'adds_left': left,
                'fills': [{'projection': v, 'actual': v-1, 'free_move': False} for v in values]}}
    r = empty.summarize([day('2026-11-12', [10, 20], 2), day(DAY, [30, 40], 1)])
    assert r['fillable_starts'] == 2 and r['fillable_projection'] == 60


def test_capture_once_per_distinct_tip_and_append_only(monkeypatch):
    db = ledger_db()
    radar = {'date': DAY, 'as_of': AT.isoformat(), 'roster_review': [player(9, 10)],
             'available': [player(1, 30)]}
    monkeypatch.setattr('courtside.out_starter.load', lambda s: radar)
    store = SimpleNamespace(db=db)
    games = {1: {'start': TIP.isoformat()}, 2: {'start': TIP.isoformat()}}
    a = empty.capture(store, now=AT, games=games)
    assert a['captured'] == 1 and a['payload_bytes'] > 0
    assert empty.capture(store, now=AT, games=games)['captured'] == 0
    assert empty.capture(store, now=TIP, games=games)['captured'] == 0
    with pytest.raises(Exception, match='append only'):
        db.execute("UPDATE lost_start_pretip SET payload='{}'")


def test_v1_freeze_does_not_mask_v2_and_v2_freezes_immutable():
    db = ledger_db()
    store = SimpleNamespace(db=db)
    r = lost_starts.freeze(store, now=TIP.replace(hour=6, day=14))
    assert r['version'] == 'lost-starts-v2'
    assert r['totals']['bench_losses'] == 36
    assert lost_starts.frozen_day(db, DAY)['empty']['empty_starts'] == 0


@pytest.mark.parametrize('as_of,expected', [('2026-11-13T23:59:00+00:00', 0),
                                           ('2026-11-13T23:40:00+00:00', 36)])
def test_pretip_slots_used_without_overriding_newer_lineup_observation(monkeypatch, as_of, expected):
    db = ledger_db()
    radar = {'date': DAY, 'as_of': as_of, 'available': [], 'roster_review': [
        {**player(2, 30), 'slot': 11}]}
    monkeypatch.setattr('courtside.out_starter.load', lambda s: radar)
    empty.capture(SimpleNamespace(db=db), now=TIP.replace(day=13, hour=23, minute=59),
                  games={1: {'start': TIP.isoformat()}})
    r = lost_starts.report(db, now=TIP.replace(day=14, hour=6))
    assert r['points'] == expected
