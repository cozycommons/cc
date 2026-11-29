"""Season v3 minutes shadow: the climb's accepted step on the live basis, beside season-v2.1, descriptive only."""
import hashlib
import json
import sqlite3

import pytest

from courtside import forecast_model as assumptions, season_v2 as v2, season_v2_backtest as scoring
from test_season_v2 import fixture_inputs, write_evidence
from test_season_v21 import approved, live_capture, pregame, saved_freeze, store  # noqa: F401 (fixture)
from test_season_v3 import V21_DIGEST, activity_db

ARM = assumptions.SEASON_V3_MINUTES_ARM
BETA = .5  # Synthetic; the frozen slope is private.


def frozen_minutes(**changes):
    return {'status': 'frozen', 'arm': ARM, 'beta': BETA, 'rows': 100, 'fit_season': 2025, 'prior_season': 2026,
            'prior_minutes': {'1': {'mean': 30., 'games': 70}}, **changes}


def minutes_parameters():
    return {**approved(), 'minutes': {'arm': ARM, 'beta': BETA, 'rows': 100, 'fit_season': 2025, 'prior_season': 2026,
                                      'path': '/synthetic/minutes.json', 'sha256': 'synthetic'}}


def feature(games, trailing, recent, prior=None):
    return {'games': games, 'trailing': trailing, 'recent': recent, 'prior': prior}


def with_minutes(inputs, features):
    return {**inputs, 'minutes': {'as_of': '2026-10-20T12:00:00+00:00', 'source': 'breakout_games', 'players': features}}


def v21_digest(out):
    v21 = {'v2_scaled': out['v2_scaled'], 'horizons': {h: f.get('v2_scaled') for h, f in out['horizon_forecasts'].items()},
           'native': {h: {k: f[k] for k in ('v2', 'espn_only')} for h, f in out['horizon_forecasts'].items()},
           'teams': out['teams'], 'sensitivities': out['sensitivities']}
    return hashlib.sha256(json.dumps(v21, sort_keys=True).encode()).hexdigest()


def test_ratio_blends_prior_and_trailing_minutes_then_follows_recent_games():
    prior = {'mean': 30., 'games': 70}
    assert v2.minutes_ratio(feature(4, 30., 40., prior), BETA, 20) is None  # Under five played games.
    assert v2.minutes_ratio(None, BETA, 20) is None
    assert v2.minutes_ratio(feature(10, 30., 36., prior), BETA, 20) == pytest.approx(1.1)  # base 30, +0.5 x 6
    assert v2.minutes_ratio(feature(10, 24., 36., prior), BETA, 20) == pytest.approx((28+.5*8)/28)  # base (600+240)/30
    assert v2.minutes_ratio(feature(10, 24., 36.), BETA, 20) == pytest.approx(1.25)  # No prior: base is trailing.
    assert v2.minutes_ratio(feature(10, 30., 90., prior), 1., 20) == 1.5  # Clamped both ways.
    assert v2.minutes_ratio(feature(10, 30., 0., prior), 1., 20) == .5


def test_minutes_arm_moves_only_qualifying_means_and_leaves_season_v21_byte_identical():
    _, inputs, result = fixture_inputs()
    first = inputs['rosters'][0]['players'][0]
    idle = {str(p['id']): feature(0, None, None) for t in inputs['rosters'] for p in t['players']}
    without = v2.forecast(inputs, result, [0]*4, parameters=approved())
    nothing = v2.forecast(with_minutes(inputs, idle), result, [0]*4, parameters=minutes_parameters())
    # Nothing qualifies: the arm is season-v2.1 on the shared draws, identically.
    assert nothing[ARM]['adjusted_players'] == 0 and nothing[ARM]['ratios'] == {}
    assert nothing[ARM]['teams'] == nothing['v2_scaled']['teams']
    for h in ('1w', 'ROS'):
        assert nothing['horizon_forecasts'][h][ARM]['win_probabilities'] == nothing['horizon_forecasts'][h]['v2_scaled']['win_probabilities']
    boosted = {**idle, str(first['id']): feature(10, 30., 36., {'mean': 30., 'games': 70})}
    out = v2.forecast(with_minutes(inputs, boosted), result, [0]*4, parameters=minutes_parameters())
    assert out[ARM]['adjusted_players'] == 1 and out[ARM]['ratios'] == {str(first['id']): pytest.approx(1.1)}
    assert out[ARM]['label'] == assumptions.SEASON_V3_ARMS[ARM]['label']
    assert out[ARM]['candidate_sha256'] == assumptions.SEASON_V21_CANDIDATE_SHA256 and out[ARM]['slope_sha256'] == 'synthetic'
    assert [h for h in ('1w', '4w', 'ROS') if ARM in out['horizon_forecasts'][h]] == ['1w', 'ROS']  # 4w truncated.
    assert out['horizon_forecasts']['1w'][ARM]['band'] == '1w' and out['horizon_forecasts']['ROS'][ARM]['band'] == '2w+'
    ours = next(t for t in out[ARM]['teams'] if t['id'] == inputs['rosters'][0]['id'])
    base = next(t for t in out['v2_scaled']['teams'] if t['id'] == inputs['rosters'][0]['id'])
    assert ours['expected_wins'] >= base['expected_wins']  # Coupled draws: a higher mean never costs a win.
    assert set(out[ARM]['teams'][0]) == set(out['v2_scaled']['teams'][0])
    # The headline, its native comparisons, the sensitivities and the other arms are byte-identical.
    assert v21_digest(out) == v21_digest(without) == V21_DIGEST
    assert {k: v for k, v in out.items() if k not in (ARM, 'horizon_forecasts', 'parameters')} == \
        {k: v for k, v in without.items() if k not in (ARM, 'horizon_forecasts', 'parameters')}


def test_minutes_arm_is_null_without_the_slope_file_features_or_season_v21():
    _, inputs, result = fixture_inputs()
    features = {str(p['id']): feature(10, 30., 36.) for t in inputs['rosters'] for p in t['players']}
    for case in (v2.forecast(with_minutes(inputs, features), result, [0]*4, parameters=approved()),
                 v2.forecast(inputs, result, [0]*4, parameters=minutes_parameters()),
                 v2.forecast({**inputs, 'minutes': None}, result, [0]*4, parameters=minutes_parameters()),
                 v2.forecast(with_minutes(inputs, features), result, [0]*4,
                             parameters={**minutes_parameters(), 'dispersion': None})):
        assert case[ARM] is None and all(ARM not in f for f in case['horizon_forecasts'].values())


def test_frozen_minutes_file_is_optional_validated_and_versioned(tmp_path):
    folder = write_evidence(tmp_path)
    p = v2.load_parameters(tmp_path)
    assert p['minutes'] is None and p['sources']['minutes'] is None
    path = folder/assumptions.SEASON_V3_MINUTES_FILE
    path.write_text(json.dumps(frozen_minutes()))
    p = v2.load_parameters(tmp_path)
    assert p['minutes']['beta'] == BETA and 'prior_minutes' not in p['minutes']  # The player table stays out of the freeze.
    assert p['sources']['minutes']['sha256'] == hashlib.sha256(path.read_bytes()).hexdigest() == p['minutes']['sha256']
    assert v2.load_minutes(tmp_path)['prior_minutes'] == {'1': {'mean': 30., 'games': 70}}
    for bad in ({'status': 'draft'}, {'arm': 'v3_x1'}, {'fit_season': 2026}, {'beta': None}, {'beta': float('nan')},
                {'rows': 0}, {'prior_minutes': {}}, {'prior_minutes': {'1': {'mean': 0., 'games': 70}}},
                {'prior_minutes': {'1': {'mean': 30.}}}):
        path.write_text(json.dumps({**frozen_minutes(), **bad}))
        with pytest.raises(ValueError, match='frozen minutes'):
            v2.load_minutes(tmp_path)
        p = v2.load_parameters(tmp_path)  # A shadow-only file never costs season-v2.1 or trade odds.
        assert p['minutes'] is None and p['sources']['minutes'] is None and p['dispersion'] is None
    path.write_text('{not json')
    assert v2.load_parameters(tmp_path)['minutes'] is None


def test_adjusted_players_keep_their_unadjusted_means_as_lineup_priority():
    _, inputs, _ = fixture_inputs()
    first = inputs['rosters'][0]['players'][0]
    features = {str(p['id']): feature(0, None, None) for t in inputs['rosters'] for p in t['players']}
    features[str(first['id'])] = feature(10, 30., 0., {'mean': 30., 'games': 70})  # Ratio clamps to 0.5.
    rosters, ratios = v2.minutes_rosters(with_minutes(inputs, features), minutes_parameters())
    assert ratios == {str(first['id']): .5}
    adjusted = rosters[0]['players'][0]
    assert adjusted['prior'] == first['prior']*.5 and adjusted['actual_to_date'] == first['actual_to_date']*.5
    assert adjusted['priority'] == v2.mean_for(first, minutes_parameters(), 'ROS')
    assert all('priority' not in p for t in rosters for p in t['players'] if str(p['id']) not in ratios)
    # One slot, two players: the halved mean would lose the slot, the kept priority keeps it.
    players = [{'id': 1, 'mean': 10., 'priority': 30., 'eligible': [0], 'slot': 0},
               {'id': 2, 'mean': 20., 'eligible': [0], 'slot': 0}]
    assert v2.DailyLineups(players, {0: 1}, None).selected(3, 3, 2, False)[0] == (0,)
    del players[0]['priority']
    assert v2.DailyLineups(players, {0: 1}, None).selected(3, 3, 2, False)[0] == (1,)


def box_db(rows):
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE breakout_games (account_id TEXT, season INTEGER, player_id INTEGER, event_id TEXT, payload TEXT)')
    for i, (pid, tipoff, observed, minutes, extra) in enumerate(rows):
        g = {'event_id': str(i), 'tipoff': tipoff, 'observed_at': observed, 'minutes': minutes, 'dnp': False, **extra}
        db.execute('INSERT INTO breakout_games VALUES(?,?,?,?,?)', ('a', 2027, pid, str(i), json.dumps(g)))
    return db


def test_minutes_inputs_count_only_played_boxes_observed_before_the_capture():
    result = {'captured_at': '2026-11-04T13:00:00+00:00'}
    rows = [(1, f'2026-10-{20+d:02d}T02:00Z', f'2026-10-{20+d:02d}T05:00:00+00:00', 20.+d, {}) for d in range(6)]
    rows += [(1, '2026-11-04T03:00Z', '2026-11-04T13:30:00+00:00', 40., {}),  # Observed after the capture.
             (1, '2026-10-27T02:00Z', '2026-10-27T05:00:00+00:00', 0., {'dnp': True}),
             (1, '2026-10-28T02:00Z', '2026-10-28T05:00:00+00:00', 33., {'unreadable': True}),
             (1, '2026-10-29T02:00Z', 'garbage', 33., {}),
             (3, '2026-10-20T02:00Z', '2026-10-20T05:00:00+00:00', 12., {})]
    rosters = [{'players': [{'id': 1}, {'id': 2}]}]
    prior = {'1': {'mean': 30., 'games': 70, 'ignored': 1}, '2': {'mean': 10., 'games': 5}}
    out = v2.minutes_inputs(box_db(rows), {'id': 'a', 'season': 2027}, result, rosters, prior)
    assert out['as_of'] == result['captured_at'] and set(out['players']) == {'1', '2'}
    one = out['players']['1']
    assert one['games'] == 6 and one['trailing'] == pytest.approx(22.5) and one['recent'] == pytest.approx(23.)
    assert one['prior'] == {'mean': 30., 'games': 70}
    assert out['players']['2'] == {'games': 0, 'trailing': None, 'recent': None, 'prior': {'mean': 10., 'games': 5}}
    assert v2.minutes_inputs(box_db(rows), {'id': 'a', 'season': 2027}, result, rosters, None)['players']['1']['prior'] is None
    assert v2.minutes_inputs(sqlite3.connect(':memory:'), {'id': 'a', 'season': 2027}, result, rosters, prior) is None


def test_capture_joins_minutes_and_a_broken_read_never_costs_the_capture(monkeypatch, tmp_path):
    payload, _, result = fixture_inputs()
    db = activity_db([])
    db.execute('CREATE TABLE season_schedules (season INTEGER, captured_at TEXT, payload TEXT)')
    db.execute('CREATE TABLE free_agent_snapshots (account_id TEXT, season INTEGER, captured_at TEXT, scoring_date TEXT, content_hash TEXT, payload TEXT)')
    db.execute('CREATE TABLE breakout_games (account_id TEXT, season INTEGER, player_id INTEGER, event_id TEXT, payload TEXT)')
    inputs = v2.capture_inputs(db, {'id': 'a', 'season': 2027}, payload, result, root=tmp_path)
    ids = {str(p['id']) for t in inputs['rosters'] for p in t['players']}
    assert set(inputs['minutes']['players']) == ids  # No slope file: features without a prior, still saved.
    assert all(f['prior'] is None and f['games'] == 0 for f in inputs['minutes']['players'].values())
    monkeypatch.setattr(v2, 'load_minutes', lambda *a: (_ for _ in ()).throw(ValueError('broken')))
    inputs = v2.capture_inputs(db, {'id': 'a', 'season': 2027}, payload, result, root=tmp_path)
    assert inputs['minutes'] is None and inputs['rosters']


def test_backtest_scores_the_minutes_arm_as_a_descriptive_shadow():
    assert ARM in scoring.SHADOW_ARMS and ARM in scoring.MODELS and ARM != scoring.TRIPWIRE_ARM
    synthetic = {'win_brier': .19, 'expected_wins_mae': .9, 'wins_range_80_coverage': .8}
    horizons = {h: {'n_finished_matchups': 60,
                    'models': {'v1': {'win_brier': .2, 'expected_wins_mae': 1.}, 'v2_scaled': dict(synthetic),
                               **{arm: dict(synthetic) for arm in scoring.SHADOW_ARMS}}}
                for h in assumptions.SEASON_V2_HORIZONS}
    for h in ('4w', 'ROS'):
        horizons[h]['models'][ARM] = {'win_brier': .18, 'expected_wins_mae': .8, 'wins_range_80_coverage': .8}
    gates = scoring._shadow_gates(horizons, single_version=True)
    assert gates[ARM]['label'] == assumptions.SEASON_V3_ARMS[ARM]['label']
    assert gates[ARM]['vs_season_v1']['gate_result'] == gates[ARM]['vs_season_v21']['gate_result'] == 'pass'
    tripwire = scoring._promotion_gate(horizons, single_version=True)
    assert tripwire['gate_result'] == 'pass' and tripwire['owner_review_required'] is False  # It ignores shadows.


def test_promoted_view_shows_the_minutes_shadow_as_allowlisted_team_odds_only(store):
    payload, inputs, result = fixture_inputs()
    first = inputs['rosters'][0]['players'][0]
    features = {str(p['id']): feature(0, None, None) for t in inputs['rosters'] for p in t['players']}
    features[str(first['id'])] = feature(10, 30., 36., {'mean': 30., 'games': 70})
    shadow = v2.forecast(with_minutes(inputs, features), result, [0]*4, parameters=minutes_parameters())
    saved_freeze(store, shadow)
    chosen = v2.promoted(store, 'fixture', 2027, live_capture(result, payload['teams'][0]['id']), pregame())
    assert chosen['fallback'] is False
    assert [t['playoff_pct'] for t in chosen['teams']] == [t['playoff_pct'] for t in shadow['v2_scaled']['teams']]
    shown = next(s for s in chosen['shadows'] if s['arm'] == ARM)
    assert set(shown) == {'arm', 'teams'} and set(shown['teams'][0]) == {'id', 'expected_wins', 'playoff_pct', 'title_pct'}
    assert [t['playoff_pct'] for t in shown['teams']] == [t['playoff_pct'] for t in shadow[ARM]['teams']]
    text = json.dumps(chosen)
    assert 'beta' not in text and 'ratios' not in text and 'slope' not in text


@pytest.fixture(autouse=True)
def flat_availability_basis(monkeypatch):
    """Keep these numerical integration baselines on the exact rollback rule."""
    monkeypatch.setenv("COURTSIDE_ACTIVE_AVAILABILITY", "flat-0.97")
