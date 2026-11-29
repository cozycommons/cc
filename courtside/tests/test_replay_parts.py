import json
import sqlite3

import pytest

from courtside import saved_evidence as se

ACCOUNT = {'id': 'a', 'season': 2027}


def inputs(points=10.0, owned=50.0):
    players = [{'id': i, 'name': f'Player {i}', 'stats': [{'points': points + i, 'split': s} for s in range(20)],
                'percentOwned': owned + i} for i in range(60)]
    return {'pool': players, 'roster': players[:13], 'basis': {'denied': [], 'at': points},
            'payload': {'teams': [{'id': t, 'roster': {'entries': players[t::12]}} for t in range(12)],
                        'schedule': [{'day': d} for d in range(7)], 'seasonId': 2027},
            'slates': [{'games': {'1': 'x'}}], 'rules': {'max_adds': 7}, 'shrink': 0.5, 'through': '2026-11-29'}


@pytest.fixture
def db():
    db = sqlite3.connect(':memory:')
    se.init_evidence(db)
    yield db
    db.close()


def saved(db, stamp):
    row = db.execute('SELECT payload FROM add_path_plans WHERE captured_at=?', (stamp,)).fetchone()
    return json.loads(row[0])


def test_plan_rows_reference_parts_that_rebuild_the_exact_inputs(db):
    original = inputs()
    se.append(db, 'add_path_plans', ACCOUNT, 't1', '2026-11-27', 5, {'plan': {'gain': 3}, 'replay_inputs': original})
    row = saved(db, 't1')
    assert 'replay_inputs' not in row and set(row['replay_ref']) == {
        'pool', 'roster', 'basis', 'payload.teams', 'payload.schedule', 'rest'}
    assert se.canonical(se.replay_inputs(db, row)) == se.canonical(original)


def test_a_changed_part_is_a_small_delta_and_unchanged_parts_are_stored_once(db):
    se.append(db, 'add_path_plans', ACCOUNT, 't1', '2026-11-27', 5, {'plan': 1, 'replay_inputs': inputs()})
    before = db.execute('SELECT COUNT(*) FROM replay_parts').fetchone()[0]
    changed = inputs(owned=50.5)
    se.append(db, 'add_path_plans', ACCOUNT, 't2', '2026-11-27', 5, {'plan': 2, 'replay_inputs': changed})
    new = db.execute('SELECT kind, base, length(body) FROM replay_parts WHERE first_seen=?', ('t2',)).fetchall()
    assert {k for k, _, _ in new} == {'pool', 'roster', 'payload.teams'}  # basis, schedule and rest unchanged
    full = dict(db.execute('SELECT kind, length(body) FROM replay_parts WHERE first_seen=?', ('t1',)).fetchall())
    for kind, base, size in new:
        assert base is not None and size * 4 <= full[kind]
    assert db.execute('SELECT COUNT(*) FROM replay_parts').fetchone()[0] == before + 3
    se._KEYFRAMES.clear()
    assert se.canonical(se.replay_inputs(db, saved(db, 't2'))) == se.canonical(changed)


def test_identical_inputs_add_no_parts_and_deduplicate_the_row(db):
    for stamp in ('t1', 't2'):
        se.append(db, 'add_path_plans', ACCOUNT, stamp, '2026-11-27', 5, {'plan': 1, 'replay_inputs': inputs()},
                  deduplicate=True)
    assert db.execute('SELECT COUNT(*) FROM add_path_plans').fetchone()[0] == 1
    assert db.execute('SELECT COUNT(*) FROM replay_parts').fetchone()[0] == 6


def test_inline_rows_and_plans_without_inputs_still_read():
    assert se.replay_inputs(None, {'replay_inputs': {'pool': []}}) == {'pool': []}
    assert se.replay_inputs(None, {'replay_inputs': None}) is None
    assert se.replay_inputs(None, {}) is None


def test_parts_are_append_only_and_a_missing_part_fails_loudly(db):
    se.append(db, 'add_path_plans', ACCOUNT, 't1', '2026-11-27', 5, {'plan': 1, 'replay_inputs': inputs()})
    with pytest.raises(sqlite3.IntegrityError, match='append only'):
        db.execute('DELETE FROM replay_parts')
    with pytest.raises(LookupError):
        se.replay_inputs(db, {'replay_ref': {'rest': '0' * 64}})


def test_compacting_inline_rows_rewrites_them_to_references_and_keeps_the_table_append_only(tmp_path):
    import importlib.util
    spec = importlib.util.spec_from_file_location('compact', 'scripts/compact_replay_inputs.py')
    compact = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(compact)
    path = tmp_path / 'c.sqlite3'
    db = sqlite3.connect(path)
    se.init_evidence(db)
    rows = {'t1': {'plan': 1, 'replay_inputs': inputs()}, 't2': {'plan': 2, 'replay_inputs': inputs(owned=51)},
            't3': {'plan': 3, 'replay_inputs': None}}
    for stamp, payload in rows.items():
        db.execute('INSERT INTO add_path_plans VALUES(?,?,?,?,?,?,?)',
                   ('a', 2027, stamp, '2026-11-27', 5, 'h', se.canonical(payload).decode()))
    db.commit()
    db.close()
    assert compact.main(['--db', str(path)]) == 0
    db = sqlite3.connect(path)
    assert 'replay_ref' not in saved(db, 't1') and db.execute('SELECT COUNT(*) FROM replay_parts').fetchone()[0] == 0
    db.close()
    assert compact.main(['--db', str(path), '--apply']) == 0
    db = sqlite3.connect(path)
    for stamp in ('t1', 't2'):
        row = saved(db, stamp)
        assert 'replay_inputs' not in row
        assert se.canonical(se.replay_inputs(db, row)) == se.canonical(rows[stamp]['replay_inputs'])
    assert saved(db, 't3') == rows['t3']
    with pytest.raises(sqlite3.IntegrityError, match='append only'):
        db.execute("UPDATE add_path_plans SET payload='{}'")
    db.close()
