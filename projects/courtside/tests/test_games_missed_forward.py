import json
import sqlite3
from datetime import datetime, timezone

import pytest

from courtside import games_missed_forward as fwd

ASOF = '2026-11-01T12:00:00+00:00'
NOW = datetime(2026, 12, 5, tzinfo=timezone.utc)


def season_db(tmp_path, played_days, *, share=.5, pids=(1,)):
    """Team 1 plays Nov 1-30; teammate 100 verifies every game; each pid plays only `played_days`."""
    db = sqlite3.connect(tmp_path/'forward.sqlite3')
    db.executescript('CREATE TABLE accounts(id,season); INSERT INTO accounts VALUES("a",2027); '
                     'CREATE TABLE breakout_games(account_id,season,player_id,payload); '
                     'CREATE TABLE season_schedules(season,captured_at,payload); '
                     'CREATE TABLE injury_feed_snapshots(observed_at,payload); '
                     'CREATE TABLE games_missed_freezes (account TEXT, season INTEGER, day TEXT, pid INTEGER, '
                     'version TEXT, asof TEXT, share REAL, payload TEXT, PRIMARY KEY(account,season,day,pid,version))')
    db.execute('INSERT INTO season_schedules VALUES(?,?,?)', (2027, '2026-10-30T00:00:00Z', json.dumps(
        dict(days={f'2026-11-{d:02}': [1] for d in range(1, 31)}))))
    db.execute('INSERT INTO injury_feed_snapshots VALUES(?,?)', ('2026-10-31T12:00:00Z', json.dumps(
        dict(players={str(p): dict(team=1) for p in (100, *pids)}))))
    for pid in (100, *pids):
        for d in range(1, 31):
            if pid == 100 or d in played_days:
                box(db, pid, d)
        if pid != 100:
            db.execute('INSERT INTO games_missed_freezes VALUES(?,?,?,?,?,?,?,?)',
                       ('a', 2027, '2026-11-01', pid, fwd.MODEL, ASOF, share, '{}'))
    return db


def box(db, pid, d, *, minutes=30):
    db.execute('INSERT INTO breakout_games VALUES(?,?,?,?)', ('a', 2027, pid, json.dumps(dict(
        tipoff=f'2026-11-{d:02}T20:00:00Z', observed_at=f'2026-11-{d:02}T23:00:00Z',
        event_id=f'{pid}-{d}', dnp=minutes == 0, minutes=minutes))))


def test_synthetic_freeze_graded_against_known_outcomes(tmp_path):
    db = season_db(tmp_path, set(range(1, 11)))
    rows = fwd.graded_rows(db, db, now=NOW)
    two = [r for r in rows if r['window'] == '2w']
    # (Nov 1 12:00Z, Nov 15 12:00Z]: tips Nov 1..14, played Nov 1..10.
    assert [r['game'] for r in two] == [f'2026-11-{d:02}' for d in range(1, 15)]
    assert sum(r['played'] for r in two) == 10
    assert len([r for r in rows if r['window'] == '4w']) == 28
    assert len([r for r in rows if r['window'] == 'ROS']) == 30
    nov2 = next(r for r in two if r['game'] == '2026-11-02')
    assert nov2['horizon'] == pytest.approx(.945)
    assert nov2['model'] == pytest.approx(.945*.5/.7727372342756959)
    assert nov2['raw'] == .5
    card = fwd.scorecard(db, db, now=NOW)
    w = card['windows']['2w']
    expected = sum((r['model']-r['played'])**2 - (r['horizon']-r['played'])**2 for r in two)/14
    assert w['gap'] == pytest.approx(expected)
    # One player: the clustered interval collapses onto the gap.
    assert w['interval'] == pytest.approx([expected, expected])
    assert sum(b['n'] for b in w['calibration']['horizon']) == 14


def test_open_windows_are_not_graded(tmp_path):
    db = season_db(tmp_path, set(range(1, 31)))
    rows = fwd.graded_rows(db, db, now=datetime(2026, 11, 20, tzinfo=timezone.utc))
    assert {r['window'] for r in rows} == {'2w'}


def test_pending_below_sample_then_bar_decides(tmp_path, monkeypatch):
    db = season_db(tmp_path, {1, 9, 17, 25})  # Plays 4 of 30: the low share should win.
    assert fwd.scorecard(db, db, now=NOW)['status'] == 'pending'
    monkeypatch.setattr(fwd, 'MIN_PLAYERS', 1)
    monkeypatch.setattr(fwd, 'MIN_FREEZE_DAYS', 1)
    assert fwd.scorecard(db, db, now=NOW)['status'] == 'passing'


def test_failing_when_durable_player_priced_low(tmp_path, monkeypatch):
    db = season_db(tmp_path, set(range(1, 31)), share=.4)
    monkeypatch.setattr(fwd, 'MIN_PLAYERS', 1)
    monkeypatch.setattr(fwd, 'MIN_FREEZE_DAYS', 1)
    assert fwd.scorecard(db, db, now=NOW)['status'] == 'failing'


def test_predictions_never_see_data_after_the_freeze(tmp_path):
    db = season_db(tmp_path, set(range(1, 31)))
    before = {(r['window'], r['game']): (r['model'], r['horizon']) for r in fwd.graded_rows(db, db, now=NOW)}
    # Post-freeze history changes outcomes (and would change a refit estimate); predictions stay frozen.
    db.execute('DELETE FROM breakout_games WHERE player_id=1')
    for d in range(1, 31):
        box(db, 1, d, minutes=0)
    after = fwd.graded_rows(db, db, now=NOW)
    assert all(r['played'] == 0 for r in after)
    assert {(r['window'], r['game']): (r['model'], r['horizon']) for r in after} == before
    # Games at or before the as-of time are never graded.
    box(db, 1, 1, minutes=30)
    db.execute("UPDATE breakout_games SET payload=json_set(payload,'$.tipoff','2026-11-01T11:00:00Z') "
               "WHERE player_id IN (1,100) AND json_extract(payload,'$.event_id') LIKE '%-1'")
    assert '2026-11-01' not in {r['game'] for r in fwd.graded_rows(db, db, now=NOW)}


def test_other_versions_are_not_graded(tmp_path):
    db = season_db(tmp_path, set(range(1, 31)))
    db.execute("UPDATE games_missed_freezes SET version='games-missed-v2'")
    assert fwd.graded_rows(db, db, now=NOW) == []
