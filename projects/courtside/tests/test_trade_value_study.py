"""Research harness tests. No runtime pricing rule was promoted by this study."""
import importlib.util
import json
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

spec = importlib.util.spec_from_file_location('trade_value_study', Path(__file__).parents[1]/'scripts/trade_value_study.py')
study = importlib.util.module_from_spec(spec)
spec.loader.exec_module(study)


def test_walk_forward_rejects_future_projections_and_late_observations():
    db = sqlite3.connect(':memory:')
    db.executescript('''
        CREATE TABLE accounts(id TEXT, season INTEGER);
        INSERT INTO accounts VALUES('a',2027);
        CREATE TABLE preferences(key TEXT, payload TEXT);
        CREATE TABLE breakout_games(account_id TEXT, season INTEGER, player_id INTEGER, event_id TEXT, payload TEXT);
        CREATE TABLE breakout_forecasts(account_id TEXT, season INTEGER, player_id INTEGER, tipoff TEXT, payload TEXT);
    ''')
    db.execute('INSERT INTO preferences VALUES(?,?)', ('workbench:a:2027', json.dumps(
        {'_entries': [{'playerPoolEntry': {'player': {'id': 1}}}]})))
    cut = datetime(2026, 10, 23, 12, tzinfo=timezone.utc)
    scoring = [{'stat_id': 0, 'points': 1}]
    def capture(at, base):
        row = dict(baseline=base, projected_minutes=30, scoring=scoring, captured_at=at.isoformat())
        db.execute('INSERT INTO breakout_forecasts VALUES(?,?,?,?,?)',
                   ('a', 2027, 1, (at+timedelta(hours=5)).isoformat(), json.dumps(row)))
    def game(day, pts, observed=None):
        tip = cut+timedelta(days=day)
        row = dict(tipoff=tip.isoformat(), observed_at=(observed or tip+timedelta(hours=3)).isoformat(),
                   minutes=30, stats={'0': pts}, event_id=str(day))
        db.execute('INSERT INTO breakout_games VALUES(?,?,?,?,?)', ('a',2027,1,str(day),json.dumps(row)))
    capture(cut-timedelta(hours=1), 40)
    game(-1, 60)
    for day in range(1, 6):
        game(day, 50)
    now = cut+timedelta(days=7)
    first = study.panel(db, now)[0]
    capture(cut+timedelta(hours=1), 9999)
    game(-2, 9999, observed=cut+timedelta(hours=1))
    second = study.panel(db, now)[0]
    assert second == first
    assert first['n'] == 1 and first['mean'] == 60 and first['base'] == 40
    assert first['actual'] == 50
    assert study.AsOfBoxes(db, cut).execute(
        'SELECT count(*) FROM breakout_games WHERE player_id=?', (1,)).fetchone()[0] == 1
    db.close()


def test_candidates_separate_realized_production_from_minutes():
    star = dict(base=54, baseline=45, mean=70, recent=80, n=12)
    assert study.predict(star, 'b_floor', 20) == 70
    assert study.predict(star, 'c_blend', 20) == pytest.approx((12*70+20*54)/32)
    assert study.predict(star, 'd_minutes_blend', 20) == pytest.approx((12*70+20*45)/32)
    thin = dict(star, n=0, mean=None, recent=None)
    assert study.predict(thin, 'c_blend', 20) == 54
    assert study.predict(dict(star, n=1), 'c_blend', 20) < 55


def test_cluster_summary_handles_missing_ten_game_targets():
    row = dict(id=1, base=30, baseline=20, actual=30, actual10=None, n=0, mean=None)
    assert study.summary([row], 'a_projection', 20)['gain_ci'] == [10, 10]
    assert study.summary([row], 'a_projection', 20, 'actual10') is None
