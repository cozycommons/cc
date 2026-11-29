import copy
import pytest
from courtside import player_clusters as clusters
from courtside.forecast_model import fit_shrink
from courtside.lab import init_lab, settle
from courtside.storage import SQLiteStore
from test_lab import ACCOUNT, DAY, START, WEIGHTS, player, save
from datetime import timedelta


@pytest.mark.parametrize('minutes,slots,expected', [(None, [], 'unknown_role'), (float('nan'), [], 'unknown_role'),
    (0, [], 'unknown_role'), (49, [], 'unknown_role'), (23.99, [4], 'reserve'), (24, [], 'rotation'),
    (31.99, [], 'rotation'), (32, [4, 0], 'heavy_big'), (32, [0], 'heavy_other')])
def test_fixed_role_boundaries(minutes, slots, expected):
    assert clusters.classify(minutes, slots) == expected


def test_freeze_settle_pair_and_no_future_fit_or_overwrite():
    store = SQLiteStore(':memory:'); init_lab(store)
    save(store)
    initial = clusters.rows(store.db, ACCOUNT['id'], 2027)[0]
    assert initial['cluster'] == 'reserve'
    assert initial['flat_mean'] == initial['cluster_mean'] == 20
    changed = player(); changed['stats'][0]['averageStats']['28'] = 40
    save(store, changed)
    assert clusters.rows(store.db, ACCOUNT['id'], 2027)[0] == initial
    p = player(); p['stats'].append({'seasonId': 2027, 'statSourceId': 0, 'statSplitTypeId': 5,
                                   'scoringPeriodId': 2, 'appliedTotal': 10})
    settled = START+timedelta(hours=3)
    settle(store, ACCOUNT, 2, {'teams': [{'roster': {'entries': [{'playerId': 1, 'playerPoolEntry': {'player': p}}]}}]},
           {5: {'state': 'post'}}, settled)
    assert clusters.fit(store.db, ACCOUNT['id'], 2027, START.isoformat())['clusters']['reserve']['n'] == 0
    fitted = clusters.fit(store.db, ACCOUNT['id'], 2027, settled.isoformat())
    assert fitted['clusters']['reserve']['n'] == 1
    assert fitted['clusters']['reserve']['factor'] == pytest.approx((50*fitted['global']['factor']+.5)/51)
    assert fitted['clusters']['heavy_big']['factor'] == fitted['global']['factor']
    report = clusters.report(store.db)['leagues'][0]
    assert report['overall']['n'] == 1
    assert report['overall']['mae_gap']['mean'] == 0
    assert report['overall']['mae_gap']['range_90'] is None
    assert report['overall']['flat_bias']['mean'] == 10
    assert not report['statistical_gate_met']
    assert not clusters.report(store.db)['promote']
    row = clusters.rows(store.db, ACCOUNT['id'], 2027)[0]
    assert clusters.eligible(row)
    for change in ({'played': 0}, {'starter_at_capture': False}, {'injury_at_capture': 'DAY_TO_DAY'},
                   {'captured_at': row['tipoff']}):
        assert not clusters.eligible({**row, **change})
    store.close()


def test_shadow_capture_and_extreme_values_do_not_change_flat_live_fit(monkeypatch):
    store = SQLiteStore(':memory:'); init_lab(store)
    original = player(); before = copy.deepcopy(original)
    save(store, original)
    live = fit_shrink(store.db, ACCOUNT['id'], 2027, as_of=START.isoformat())
    store.db.execute("UPDATE lab_forecasts SET actual=999999,settled_at=?,played=1 WHERE version=?",
                     ((START+timedelta(hours=1)).isoformat(), clusters.VERSION))
    assert fit_shrink(store.db, ACCOUNT['id'], 2027, as_of=(START+timedelta(days=1)).isoformat())['factor'] == live['factor']
    assert original == before
    def fail(*args, **kwargs):
        raise ValueError('bad shadow')
    monkeypatch.setattr(clusters, 'capture', fail)
    assert not save(store)
    assert store.db.execute("SELECT count(*) FROM lab_forecasts WHERE version='minutes-v1'").fetchone()[0] == 1
    store.close()


def test_day_block_paired_metrics_and_empty_report():
    sample = [{'day': str(d), 'flat_mean': 12, 'cluster_mean': 10, 'actual': 9} for d in range(3) for _ in range(2)]
    result = clusters.score(sample)
    assert result['mae_gap'] == {'mean': -2, 'range_90': [-2, -2]}
    assert result['bias_gap']['mean'] == -2
    assert clusters.score([])['n'] == 0
    import sqlite3
    assert clusters.report(sqlite3.connect(':memory:'))['leagues'] == []


def test_late_first_cluster_capture_is_honest_and_shadow_failure_is_isolated(monkeypatch):
    store = SQLiteStore(':memory:'); init_lab(store)
    real_capture = clusters.capture
    def fail(*args, **kwargs):
        raise RuntimeError('shadow failed')
    monkeypatch.setattr(clusters, 'capture', fail)
    assert save(store)
    assert clusters.rows(store.db, ACCOUNT['id'], 2027) == []
    monkeypatch.setattr(clusters, 'capture', real_capture)
    later = START-timedelta(hours=1)
    assert not save(store, now=later)
    row = clusters.rows(store.db, ACCOUNT['id'], 2027)[0]
    assert row['captured_at'] == later.isoformat()
    assert row['fit']['as_of'] == later.isoformat()
    assert row['fit']['global']['as_of'] == later.isoformat()
    assert store.get_preference('player_cluster_status')['error'] is None
    store.close()
