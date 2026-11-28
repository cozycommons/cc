import importlib.util
from pathlib import Path
import sys
from datetime import date, timedelta
import numpy as np
import pytest

_spec = importlib.util.spec_from_file_location('backtest_harness', Path(__file__).resolve().parents[1]/'research/backtest/harness.py')
h = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = h
_spec.loader.exec_module(h)


def test_purge_all_players_and_boundary_labels():
    start = date(2020, 1, 1)
    labels = [h.Label(str(p), start+timedelta(days=d), start+timedelta(days=d+14))
              for p in range(2) for d in range(100)]
    for train, test in h.walk_forward(labels, [start+timedelta(days=d) for d in (40,70,100)]):
        assert train and test
        assert max(labels[i].end for i in train) < min(labels[i].start for i in test)-timedelta(days=7)
        assert set(train).isdisjoint(test)


def test_scoring_and_complete_family():
    assert h.fantasy_points({k: 1 for k in h.SCORING}) == 12
    assert h.adjust({'a': .01, 'b': .04}, ['a','b']) == {'a': .02, 'b': .04}
    assert h.adjust({'a': .01, 'b': .04}, ['a','b'], 'bh') == {'a': .02, 'b': .04}
    with pytest.raises(ValueError): h.adjust({'a': .01}, ['a','b'])


def test_clustered_null_false_positive_and_real_edge():
    # Crossed player/date shocks; 120 fixed repetitions, alpha=.05.
    # Tolerate <=10% Monte Carlo false positives, demand >=90% power at +1.
    rng = np.random.default_rng(91)
    players = np.repeat(np.arange(60), 20)
    days = np.tile(np.arange(20)*28, 60)
    false_positives = power = 0
    for _ in range(120):
        noise = rng.normal(0,1,60)[players] + rng.normal(0,1,20)[days//28] + rng.normal(0,1,len(days))
        null = h.clustered(noise, players, days, draws=199)
        real = h.clustered(noise+1, players, days, draws=199)
        false_positives += null['p'] < .05
        power += real['p'] < .05
    assert false_positives <= 12
    assert power >= 108


def test_parquet_filename_does_not_define_season(tmp_path):
    import shutil
    import subprocess
    if not shutil.which('duckdb'): pytest.skip('offline parquet integration needs DuckDB CLI')
    root = str(Path(__file__).resolve().parents[1])
    sys.path.insert(0, root)
    from research.backtest.asof import read_boxes
    path = tmp_path/'player_box_2000@2026-11-12.parquet'
    fields = ','.join(f'1 AS {k}' for k in h.SCORING)
    subprocess.run(['duckdb','-no-agent','-c',f"COPY (SELECT season,2 season_type,1 athlete_id,season game_id,1 team_id,game_date,20 AS minutes,{fields} FROM (VALUES (1999, DATE '1999-03-01'),(2000, DATE '2000-01-01')) t(season, game_date)) TO '{path}' (FORMAT PARQUET)"],check=True,capture_output=True)
    rows = read_boxes([path], 2000, 2000)
    assert len(rows)==1 and rows[0]['game_id']==2000 and rows[0]['season']==2000
