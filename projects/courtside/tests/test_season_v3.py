"""Season v3 private shadow arms: week-offset bands, the X1 activity shift and v2.1 identity."""
import hashlib
import json
import sqlite3
from datetime import datetime

import pytest

from courtside import forecast_model as assumptions, season_v2 as v2, season_v2_backtest as scoring
from test_season_v2 import fixture_inputs, parameters
from test_season_v21 import approved

# sha256 of season-v2.1's outputs on this fixture, computed on the commit before season v3.
V21_DIGEST = 'fbbc2c1bbae2ecc5e567b4cd727ba619ef5b773a9ef2dd4bb870a0fcda987ca7'


@pytest.mark.parametrize('week,band', [(3, 'k1'), (4, 'k2_4'), (6, 'k2_4'), (7, 'k5p'), (20, 'k5p')])
def test_week_offset_band_counts_from_the_current_matchup(week, band):
    assert assumptions.season_v3_band(week, 3) == band


def test_band_rejects_a_week_before_the_origin():
    with pytest.raises(ValueError):
        assumptions.season_v3_band(2, 3)


def test_season_v21_outputs_are_byte_identical():
    _, inputs, result = fixture_inputs()
    out = v2.forecast(inputs, result, [0]*4, parameters=approved())
    v21 = {'v2_scaled': out['v2_scaled'], 'horizons': {h: f.get('v2_scaled') for h, f in out['horizon_forecasts'].items()},
           'native': {h: {k: f[k] for k in ('v2', 'espn_only')} for h, f in out['horizon_forecasts'].items()},
           'teams': out['teams'], 'sensitivities': out['sensitivities']}
    assert hashlib.sha256(json.dumps(v21, sort_keys=True).encode()).hexdigest() == V21_DIGEST


def summary_inputs():
    _, inputs, result = fixture_inputs()
    pairs = {int(k): v for k, v in inputs['pairings'].items()}
    draws, _ = v2.simulate_scores(inputs, parameters(), result['calendar'], 1, result['scoring_date'],
                                  trials=60, seed=71, absence=.2, out_later=.15)
    return inputs, pairs, draws


def test_per_week_scales_apply_week_by_week():
    inputs, pairs, draws = summary_inputs()
    args = inputs['rosters'], draws, pairs, inputs['rules'], 1, [7, 0, 3, 0]
    flat = v2.summarize(*args, trials=60, margin_scale=1.9)
    assert v2.summarize(*args, trials=60, margin_scale={1: 1.9, 2: 1.9}) == flat  # A uniform mapping is the number.
    native = v2.summarize(*args, trials=60)
    mixed = v2.summarize(*args, trials=60, margin_scale={1: 1., 2: 1.9})
    for key, p in mixed['win_probabilities'].items():
        expected = native if key.startswith('1:') else flat
        assert p == expected['win_probabilities'][key]


def test_activity_shift_favours_the_more_active_manager():
    inputs, pairs, draws = summary_inputs()
    args = inputs['rosters'], draws, pairs, inputs['rules'], 1, [0]*4
    base = v2.summarize(*args, trials=60, margin_scale=1.)
    rates = [3., 0., 0., 0.]  # Team index 0 adds three more players a week.
    shifted = v2.summarize(*args, trials=60, margin_scale=1., margin_shift=lambda a, b: 25*(rates[a]-rates[b]))
    first = inputs['rosters'][0]['id']
    moved = 0
    for key, p in shifted['win_probabilities'].items():
        _, a, b = (int(v) for v in key.split(':'))
        if first == a:
            assert p >= base['win_probabilities'][key]
            moved += p > base['win_probabilities'][key]
        elif first == b:
            assert p <= base['win_probabilities'][key]
        else:
            assert p == base['win_probabilities'][key]
    assert moved
    assert shifted['weekly_means'] == base['weekly_means']  # Points-for stays raw.


def activity_db(events):
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE league_activity (account_id TEXT, season INTEGER, event_id TEXT, occurred_at INTEGER, payload TEXT, first_seen TEXT)')
    db.execute('CREATE TABLE preferences (key TEXT PRIMARY KEY, payload TEXT NOT NULL)')
    for i, (stamp, team, kind) in enumerate(events):
        ms = int(datetime.fromisoformat(stamp).timestamp()*1000)
        event = {'id': str(i), 'date': ms, 'actions': [{'kind': kind, 'team_id': team}]}
        db.execute('INSERT INTO league_activity VALUES(?,?,?,?,?,?)', ('a', 2027, str(i), ms, json.dumps(event), stamp))
    return db


def test_activity_counts_completed_adds_before_the_matchup_per_elapsed_week():
    payload, _, result = fixture_inputs()
    ids = [t['id'] for t in payload['teams']]
    calendar = [{'week': 1, 'start': '2026-10-20'}, {'week': 2, 'start': '2026-10-27'}, {'week': 3, 'start': '2026-11-03'}]
    db = activity_db([('2026-10-21T12:00:00-07:00', ids[0], 'ADD'), ('2026-10-28T12:00:00-07:00', ids[0], 'WAIVER ADD'),
                      ('2026-10-29T12:00:00-07:00', ids[1], 'ADD'), ('2026-10-29T12:00:00-07:00', ids[1], 'DROP'),
                      ('2026-10-30T12:00:00-07:00', ids[2], 'TRADE'),
                      ('2026-11-03T00:00:00-08:00', ids[3], 'ADD')])  # At the cutoff: not before it.
    act = v2.activity_inputs(db, {'id': 'a', 'season': 2027}, payload, {**result, 'matchup_id': 3, 'calendar': calendar})
    assert act['elapsed_weeks'] == 2 and act['adds'] == {str(i): n for i, n in zip(ids, (2, 1, 0, 0))}
    centred = act['adds_per_week_centred']
    assert [centred[str(i)] for i in ids] == pytest.approx([.625, .125, -.375, -.375])
    assert sum(centred.values()) == pytest.approx(0)
    first = v2.activity_inputs(db, {'id': 'a', 'season': 2027}, payload, {**result, 'calendar': calendar})
    assert set(first['adds_per_week_centred'].values()) == {0.}  # No elapsed week, no shift.


def test_both_arms_ride_the_capture_and_x1_needs_activity():
    _, inputs, result = fixture_inputs()
    ids = [t['id'] for t in inputs['rosters']]
    without = v2.forecast(inputs, result, [0]*4, parameters=approved())
    assert without['v3_offset_bands'] is not None and without['v3_x1'] is None
    assert 'v3_x1' not in without['horizon_forecasts']['ROS']
    active = {**inputs, 'activity': {'adds_per_week_centred': {str(i): r for i, r in zip(ids, (1.5, -.5, -.5, -.5))}}}
    out = v2.forecast(active, result, [0]*4, parameters=approved())
    for arm, spec in assumptions.SEASON_V3_ARMS.items():
        if arm == assumptions.SEASON_V3_MINUTES_ARM:
            continue  # Its own basis and tests: test_season_v3_minutes.py.
        assert out[arm]['scales'] == spec['scales'] and out[arm]['gamma'] == spec['gamma']
        assert [h for h in ('1w', '4w', 'ROS') if arm in out['horizon_forecasts'][h]] == ['1w', 'ROS']  # 4w truncated.
        one, ros = (out['horizon_forecasts'][h][arm]['win_probabilities'] for h in ('1w', 'ROS'))
        assert one == {k: p for k, p in ros.items() if k.startswith('1:')}  # Horizons share each matchup's probability.
    assert {k: v for k, v in out.items() if not k.startswith('v3_') and k != 'horizon_forecasts'} == \
        {k: v for k, v in without.items() if not k.startswith('v3_') and k != 'horizon_forecasts'}


def test_backtest_gates_each_shadow_arm_against_v1_and_v21():
    # Synthetic scores only; these are not fitted or observed model values.
    horizons = {h: {'n_finished_matchups': 60,
                    'models': {'v1': {'win_brier': .2, 'expected_wins_mae': 1.},
                               'v2_scaled': {'win_brier': .19, 'expected_wins_mae': .9, 'wins_range_80_coverage': .8},
                               'v3_offset_bands': {'win_brier': .19, 'expected_wins_mae': .9, 'wins_range_80_coverage': .8},
                               'v3_x1': {'win_brier': None, 'expected_wins_mae': None, 'wins_range_80_coverage': None},
                               'v3_minutes': {'win_brier': None, 'expected_wins_mae': None, 'wins_range_80_coverage': None}}}
                for h in assumptions.SEASON_V2_HORIZONS}
    horizons['ROS']['models']['v3_offset_bands']['win_brier'] = .18
    gates = scoring._shadow_gates(horizons, single_version=True)
    assert gates['v3_offset_bands']['vs_season_v1']['gate_result'] == 'pass'
    assert gates['v3_offset_bands']['vs_season_v21']['gate_result'] == 'fail'  # Ties v2.1 on ROS expected wins.
    assert {g['gate_result'] for k, g in gates['v3_x1'].items() if k != 'label'} == {'not_applicable'}
    assert scoring._promotion_gate(horizons, single_version=True)['gate_result'] == 'pass'  # The tripwire ignores them.


def test_a_broken_activity_feed_never_costs_the_capture(monkeypatch):
    payload, _, result = fixture_inputs()
    db = activity_db([])
    db.execute('CREATE TABLE season_schedules (season INTEGER, captured_at TEXT, payload TEXT)')
    db.execute('CREATE TABLE free_agent_snapshots (account_id TEXT, season INTEGER, captured_at TEXT, scoring_date TEXT, content_hash TEXT, payload TEXT)')
    monkeypatch.setattr(v2, 'activity_inputs', lambda *a: (_ for _ in ()).throw(KeyError('broken')))
    inputs = v2.capture_inputs(db, {'id': 'a', 'season': 2027}, payload, result)
    assert inputs['activity'] is None and inputs['rosters']


@pytest.fixture(autouse=True)
def flat_availability_basis(monkeypatch):
    """Keep these numerical integration baselines on the exact rollback rule."""
    monkeypatch.setenv("COURTSIDE_ACTIVE_AVAILABILITY", "flat-0.97")
