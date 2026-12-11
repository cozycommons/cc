"""Acquisition timelines use production planners, journals, guards and transaction locks."""
import copy
import json
import sqlite3
import threading
import time
from contextlib import closing
from concurrent.futures import ThreadPoolExecutor

import pytest

from courtside import ops_sim
from courtside.storage import SQLiteStore


def incident():
    return json.loads((ops_sim.FIXTURES / 'murray-turner-1113.json').read_text())


def test_incident_and_counterfactual():
    scenario = incident()
    result = ops_sim.run(scenario)
    adds = [p for p in result['transactions'] if p.get('add')]
    assert len(adds) == 1 and adds[0]['at'] == '2026-11-13T13:26:30-08:00'
    assert not result['failures']
    # Remove independent repair jobs to measure the post-acquisition contract itself.
    scenario.update(disabled_jobs=['auto-lineup', 'out-starter'])
    assert not ops_sim.run(scenario)['failures']
    scenario.update(disable_after_move=True, autopilot_times=['2026-11-13T15:40:00-08:00'])
    broken = ops_sim.run(scenario)
    assert broken['points'] == 36 and 'lost lineup start: 2' in broken['failures']
    scenario['disable_after_move'] = False
    assert not ops_sim.run(scenario)['failures']


def test_real_calendar_delay():
    slots = ops_sim.calendar('2026-11-13', 'autopilot')
    assert len(slots) == 48
    assert slots[0].strftime('%H:%M:%S') == '07:41:30'
    assert slots[-1].strftime('%H:%M:%S') == '19:26:30'


@pytest.mark.parametrize('left', range(8))
def test_week_budget_and_placeholder_return(left):
    s = incident()
    s.update(used=7-left, days=[], config={'rotating_spots': 0, 'pins': {'droppable': [2, 6], 'hold': []}})
    s['counts']['12'] = 1
    s['roster'].append({'id':6,'team':6,'slot':12,'eligible':[0,12],'injury':'ACTIVE','projection':20})
    s['roster'][0].update(injury='OUT', injury_report={'return_date': '2026-11-12'})
    for i in range(7):
        day = f'2026-11-{9+i:02d}'
        s['days'].append({'day': day, 'tips': {str(t): day+'T16:00:00-08:00' for t in range(1,6)},
            'config': {'rotating_spots': 0, 'pins': {'droppable': [2,6] if i >= 3 else [2], 'hold': [] if i >= 3 else [6]}},
            'events': ([{'kind': 'injury', 'id': 1, 'status': 'ACTIVE', 'at': day+'T09:00:00-08:00'}] if i == 3 else [] )})
    result = ops_sim.run_week(s)
    posts = [p for d in result['days'] for p in d['transactions'] if 'add' in p]
    assert sum(p['add'] is not None for p in posts) <= min(1, left)
    assert all(p['drop'] in (None, 2) for p in posts)
    assert result['days'][-1]['used'] <= 7
    if left:
        assert any(p['add'] == 2 for p in posts), result
        assert any(p['drop'] == 2 for p in posts), result
        assert result['days'][-1]['absences'][0]['status'] == 'closed'


def test_crash_after_ir_never_retries_add():
    s = incident()
    s['events'].append({'kind':'crash_after_post', 'at':'2026-11-13T13:20:00-08:00'})
    r = ops_sim.run(s)
    assert not [p for p in r['transactions'] if p.get('add')]
    assert r['absences'][0]['status'] == 'placing_ir'
    assert any(j['result'].get('status') == 'halted' for j in r['jobs'])


def test_empty_start_uses_ledger_categories():
    s = incident()
    s['disabled_jobs'] = ['autopilot']
    r = ops_sim.run(s)
    assert r['empty']['empty_starts'] == 1
    assert r['empty']['free_move_capacity'] == 1
    assert r['empty']['fills'][0]['id'] == 2


def test_store_writers_wait_and_main_file_copy_is_complete(tmp_path):
    path = tmp_path / 'store.sqlite3'
    first = SQLiteStore(path)
    second = SQLiteStore(path)
    second.close()
    first.db.execute("INSERT INTO preferences VALUES('held','1')")
    ready = threading.Event()
    def write():
        ready.set()
        other = SQLiteStore(path)
        try:
            other.set_preference('second', 2)
            return other.db.execute('PRAGMA busy_timeout').fetchone()[0]
        finally:
            other.close()
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(write)
        assert ready.wait(2)
        # The first writer still owns its transaction when the second opens.
        assert not future.done()
        first.db.commit()
        assert future.result(timeout=5) == 30000
    assert first.db.execute('PRAGMA journal_mode').fetchone()[0] == 'wal'
    first.close()
    import shutil
    # The last connection to close checkpoints the WAL, so a copy of a closed store is complete.
    backup = tmp_path / 'copy.sqlite3'
    shutil.copy2(path, backup)
    with sqlite3.connect(backup.as_uri()+'?mode=ro', uri=True) as reader:
        assert reader.execute('SELECT count(*) FROM preferences').fetchone()[0] == 2


def test_open_reader_never_blocks_a_writer_or_new_readers(tmp_path):
    # 2026-11-17: in rollback-journal mode a reader's lock made writers wait 30 s and fail
    # (autopilot's 16:10 run, weekly learn, deploy), and a waiting writer queued new readers.
    path = tmp_path / 'store.sqlite3'
    store = SQLiteStore(path)
    for i in range(50):
        store.set_preference(f'k{i}', i)
    reader = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=0.2)
    rows = reader.execute('SELECT key FROM preferences')
    rows.fetchone()  # The statement stays open, holding a read snapshot.
    writer = SQLiteStore(path)
    writer.db.execute('PRAGMA busy_timeout=200')
    writer.set_preference('during', 1)  # Raised "database is locked" in DELETE mode.
    fresh = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=0.2)
    assert fresh.execute("SELECT count(*) FROM preferences WHERE key='during'").fetchone()[0] == 1
    rows.fetchall(); reader.close(); fresh.close(); writer.close(); store.close()


def test_read_only_reader_opens_a_wal_store_with_no_writer_open(tmp_path):
    # The 11-17 revert blamed app readers; the CANTOPEN came from Apple's sqlite3 3.43 CLI.
    # The app's `?mode=ro` openers (deploy, readiness, nightly brief, role) must keep working
    # after every writer has closed and the -wal/-shm files are gone.
    path = tmp_path / 'store.sqlite3'
    store = SQLiteStore(path)
    store.set_preference('k', 1)
    store.close()
    assert not (tmp_path / 'store.sqlite3-wal').exists()
    with closing(sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True, timeout=1)) as db:
        assert db.execute('PRAGMA journal_mode').fetchone()[0] == 'wal'
        assert db.execute("SELECT count(*) FROM preferences").fetchone()[0] == 1


def test_wal_switch_waits_briefly_when_another_connection_is_reading(tmp_path):
    # Production before this change: the full schema in DELETE mode, with other jobs reading.
    path = tmp_path / 'legacy.sqlite3'
    SQLiteStore(path).close()
    with closing(sqlite3.connect(path)) as legacy:
        assert legacy.execute('PRAGMA journal_mode=DELETE').fetchone()[0] == 'delete'
        legacy.execute("INSERT INTO preferences VALUES('a','1')"); legacy.execute("INSERT INTO preferences VALUES('b','2')")
        legacy.commit()
    reader = sqlite3.connect(path)
    rows = reader.execute('SELECT key FROM preferences'); rows.fetchone()  # Holds a rollback read lock.
    started = time.monotonic()
    store = SQLiteStore(path)  # Cannot switch yet; must not stall 30 s or fail.
    assert time.monotonic() - started < 10
    assert store.db.execute('PRAGMA journal_mode').fetchone()[0] == 'delete'
    assert store.db.execute('PRAGMA busy_timeout').fetchone()[0] == 30000
    rows.fetchall(); reader.close(); store.close()
    again = SQLiteStore(path)
    assert again.db.execute('PRAGMA journal_mode').fetchone()[0] == 'wal'
    again.close()


def test_shared_transaction_overlap_retries_from_fresh_reads():
    s = incident()
    s['events'].append({'kind': 'transaction_busy', 'at':'2026-11-13T13:26:00-08:00',
                        'until':'2026-11-13T13:27:00-08:00'})
    r = ops_sim.run(s)
    completed = [j['result'] for j in r['jobs'] if j['result'].get('status') == 'free_move_ok']
    assert completed[0]['busy_retried']
    assert len([p for p in r['transactions'] if p.get('add')]) == 1
    assert not r['failures']


def test_unknown_add_outcome_never_submits_again():
    s = incident()
    s['events'].append({'kind':'crash_after_post', 'post':2, 'at':'2026-11-13T13:20:00-08:00'})
    r = ops_sim.run(s)
    assert len([p for p in r['transactions'] if p.get('add')]) == 1
    assert r['absences'][0]['status'] == 'adding'
    assert any(j['result'].get('status') == 'halted' for j in r['jobs'])
    assert not r['failures']  # Independent bench audit repairs the accepted add.


def test_shadow_paid_and_approved_plan_fail_closed_without_calibration():
    s = incident()
    s['events'] = []
    s['roster'][0].update(injury='ACTIVE', projection=2)
    s['config'] = {'free_moves':'off', 'pins':{'droppable':[1], 'hold':[]}, 'rotating_spots':0}
    s['autopilot_times'] = ['2026-11-13T13:26:30-08:00']
    r = ops_sim.run(s)
    assert any(j['result'].get('status') == 'shadow_swap' for j in r['jobs'])
    assert not [p for p in r['transactions'] if p.get('add')]
    s['approve'] = True
    r = ops_sim.run(s)
    assert any(j['result'].get('status') == 'plan_step_changed' for j in r['jobs'])
    assert not [p for p in r['transactions'] if p.get('add')]


def test_exact_approved_paid_swap_executes_and_starts(monkeypatch):
    from test_autopilot import seed_fa_history
    store = SQLiteStore(':memory:')
    try:
        seed_fa_history(store)
        monkeypatch.setitem(ops_sim.ACCOUNT, 'id', 'acct')
        s = incident()
        s.update(events=[], approve=True, autopilot_times=['2026-11-13T13:26:30-08:00'])
        s['roster'][0].update(injury='ACTIVE', projection=0)
        s['pool'][0]['projection'] = 30
        s['config'] = {'free_moves':'off', 'pins':{'droppable':[1], 'hold':[]}, 'rotating_spots':0}
        r = ops_sim.run(s, _store=store)
        assert len([p for p in r['transactions'] if p.get('add') == 2 and p.get('drop') == 1]) == 1, r
        assert not r['failures']
    finally:
        store.close()


@pytest.mark.parametrize('path', sorted(ops_sim.FIXTURES.glob('near-tip-busy-*.json')), ids=lambda p: p.stem)
def test_busy_delayed_free_move_still_starts_before_tip(path):
    # Owner, 2026-11-13 "Fix forward": these sweep seeds lost 36 points at the old 2-minute margin.
    r = ops_sim.run(json.loads(path.read_text()))
    assert r['points'] == 0 and not r['failures'], r['failures']
    fills = [j['result'] for j in r['jobs'] if j['result'].get('status') == 'free_move_ok']
    assert fills and fills[0]['lineup']['decision'] != 'skipped_locked'


def test_approved_plan_without_a_step_today_reports_the_planner_hold():
    # 2026-11-14: a step approved for a later day made every hold today read plan_step_changed.
    s = incident()
    s.update(events=[], approve=True, autopilot_times=['2026-11-13T13:26:30-08:00', '2026-11-13T13:41:30-08:00'])
    s['config'] = {'free_moves': 'off', 'rotating_spots': 0}
    r = ops_sim.run(s)
    statuses = [j['result'].get('status') for j in r['jobs'] if j['job'] == 'autopilot']
    assert statuses == ['hold', 'hold'], r['jobs']
def test_autopilot_after_the_first_tip_keeps_a_hold_list():
    # 2026-11-14 16:11 PT: after the FIRSTGAME lock every run ended no_hold_list.
    s = incident()
    s.update(events=[], autopilot_times=['2026-11-13T15:41:30-08:00', '2026-11-13T16:11:30-08:00'])
    s['tips'] = {**s['tips'], '1': '2026-11-13T19:00:00-08:00'}  # Our starter plays late; others tip at 16:00.
    s['config'] = {'free_moves': 'off', 'rotating_spots': 0}
    r = ops_sim.run(s)
    runs = [j['result'] for j in r['jobs'] if j['job'] == 'autopilot']
    assert [x.get('status') for x in runs] == ['hold', 'hold'], runs
    assert all(x.get('hold_list_seq') for x in runs)
    assert not [p for p in r['transactions'] if p.get('add')] and not r['failures']
