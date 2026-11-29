"""Synthetic-only evidence. Private fitted values never belong in fixtures."""
import ast
import copy
import hashlib
import json
import math
import random
import sqlite3
from datetime import date, datetime, timezone
from pathlib import Path

import pytest

from courtside import forecast_model as assumptions, saved_evidence, season, season_v2 as v2, season_v2_backtest as scoring
from courtside.storage import SQLiteStore
from test_season import league, nba_schedule, player, ACCOUNT, NOW


def parameters():
    return {'form': {h: {'k': 20, 'window_days': None} for h in ('1w', '4w', 'ROS')},
            'noise': {'sd_scale': 2., 'sd_power': .5}, 'correlation': .1,
            'correlation_label': 'synthetic', 'absence': .2, 'absence_sensitivity': [.1, .3],
            'sources': {'fit': {'path': '/synthetic/fit.json', 'sha256': 'synthetic'}},
            'strength_sd': 0., 'strength_label': assumptions.SEASON_V2_STRENGTH_LABEL,
            'strength_basis': 'synthetic'}


def fixture_inputs():
    payload = league()
    payload['scoringPeriodId'] = 1
    payload['settings']['scheduleSettings'].update(matchupPeriodCount=2, playoffTeamCount=2, playoffMatchupPeriodLength=1)
    payload['teams'] = payload['teams'][:4]
    payload['schedule'] = [m for m in payload['schedule'] if m['home']['teamId'] <= 4 and m['matchupPeriodId'] <= 2]
    for team in payload['teams']:
        p = team['roster']['entries'][0]['playerPoolEntry']['player']
        p['stats'].append({'seasonId': 2027, 'statSourceId': 0, 'statSplitTypeId': 0,
                           'appliedAverage': 20., 'stats': {'42': 4}})
    rules = season.league_rules(payload)
    windows = season.matchup_calendar(date(2026, 10, 20), 2, 1, 2)
    calendar = [{'week': i, 'start': a.isoformat(), 'end': b.isoformat()} for i, (a, b) in enumerate(windows, 1)]
    result = {'matchup_id': 1, 'calendar': calendar, 'scoring_date': '2026-10-20',
              'captured_at': '2026-10-20T12:00:00+00:00', 'trials': 80, 'seed': 71, 'roster_version': 'fixture'}
    inputs = {'rosters': v2.roster_inputs(payload), 'schedule': nba_schedule(), 'rules': rules,
              'pairings': season.regular_pairings(payload, 2, 1), 'pool': None,
              'slot_counts': {11: 1, 12: 3, 13: 1}, 'first_tipoff': '2026-10-20T23:00:00+00:00'}
    return payload, inputs, result


def test_season_capture_shares_reconciled_counter_and_records_basis():
    payload, _, result = fixture_inputs()
    payload['status']['currentMatchupPeriod'] = result['matchup_id'] = 3
    for team, total in zip(payload['teams'], (9, 10, 0, 12)):
        team['transactionCounter'] = {'acquisitions': total, 'matchupAcquisitionTotals':
            {} if total == 0 else {'1': 2, '2': 7, **({'3': 3} if total == 12 else {})}}
    store = SQLiteStore(':memory:')
    saved_evidence.init_evidence(store.db)
    inputs = v2.capture_inputs(store.db, ACCOUNT, payload, result)
    ids = [str(t['id']) for t in payload['teams']]
    assert [inputs['used_matchup'][tid] for tid in ids] == [0, None, 0, 3]
    assert 'season totals reconcile' in inputs['counter_evidence'][ids[0]]['basis']
    assert inputs['counter_evidence'][ids[1]]['verified'] is False
    store.close()


@pytest.fixture(autouse=True)
def offline(tmp_path, monkeypatch):
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    def forbidden(*args, **kwargs):
        pytest.fail('No ESPN/network access in season-v2')
    monkeypatch.setattr('urllib.request.urlopen', forbidden)


def write_evidence(root):
    folder = root/'research'/assumptions.SEASON_V2_EVIDENCE_DIRECTORY
    folder.mkdir(parents=True)
    fit = {'conditional_on_playing': True, 'noise': {'sd_scale': 2, 'sd_power': .5, 'within_player_week_correlation': .1},
           'form': parameters()['form'], 'horizons': {h: {'status': 'pass'} for h in ('1w', '4w', 'ROS')}}
    absence = {y: {'status': 'pass', 'per_game_rate': {'estimate': .2, 'player_cluster_90': [.1, .3]}}
               for y in ('2024', '2025', '2026')}
    heldout = {'conditional_on_playing': True, 'noise': {'status': 'pass'}}
    for name, data in [('fit-2025.json', fit), ('absence-diagnostic.json', absence), ('heldout-2026.json', heldout)]:
        (folder/name).write_text(json.dumps(data))
    return folder


def test_runtime_parameters_sources_bounds_missing_and_insufficiency(tmp_path):
    with pytest.raises(FileNotFoundError):
        v2.load_parameters(tmp_path)
    folder = write_evidence(tmp_path)
    absence_path = folder/'absence-diagnostic.json'
    data = json.loads(absence_path.read_text())
    data['2024']['per_game_rate']['player_cluster_90'] = [.05, .4]
    data['2026']['per_game_rate']['estimate'] = .25
    absence_path.write_text(json.dumps(data))
    p = v2.load_parameters(tmp_path)
    assert p['absence'] == .25 and p['absence_sensitivity'] == [.05, .4]
    assert p['sources']['absence']['sha256'] == hashlib.sha256(absence_path.read_bytes()).hexdigest()
    assert p['sources']['absence']['path'] == str(absence_path)
    data['2026']['status'] = 'insufficient'
    absence_path.write_text(json.dumps(data))
    with pytest.raises(ValueError, match='Insufficient private absence'):
        v2.load_parameters(tmp_path)


def test_form_requires_point_in_time_gp_and_never_uses_daily_or_recent_fallback():
    payload, inputs, _ = fixture_inputs()
    p = inputs['rosters'][0]['players'][0]
    assert v2.mean_for(p, parameters(), 'ROS') == (20*30+4*20)/24
    assert p['form'] == 'on'
    raw = payload['teams'][0]['roster']['entries'][0]['playerPoolEntry']['player']
    raw['stats'][-1]['stats'] = {}
    raw['stats'].append({'seasonId': 2027, 'statSourceId': 0, 'statSplitTypeId': 1, 'appliedAverage': 99999})
    p = v2.roster_inputs(payload)[0]['players'][0]
    assert p['actual_to_date'] is None and p['games_played'] is None
    assert p['form'].startswith('off:') and v2.mean_for(p, parameters(), 'ROS') == 30
    p['prior'] = None
    with pytest.raises(ValueError, match='recent-average fallback missing'):
        v2.mean_for(p, parameters(), 'ROS')


def test_unprojected_player_uses_season_v1_fallback_and_is_labelled():
    payload, inputs, result = fixture_inputs()
    raw = payload['teams'][1]['roster']['entries'][0]['playerPoolEntry']['player']
    raw['stats'] = [s for s in raw['stats'] if not (s['statSourceId'] == 1 and s['statSplitTypeId'] == 0)]
    raw['stats'].append({'seasonId': 2027, 'statSourceId': 0, 'statSplitTypeId': 2, 'appliedTotal': 140.})
    # The same value and source season v1 records for this player.
    estimated = set()
    season.weekly_expectations(payload, [(date(2026, 10, 20), date(2026, 10, 26))], nba_schedule(), [], estimated)
    assert estimated == {raw['fullName']}
    inputs['rosters'] = v2.roster_inputs(payload)
    p = inputs['rosters'][1]['players'][0]
    assert (p['prior'], p['prior_source']) == (20., 'recent7')
    assert all(q['prior_source'] == 'season_projection_average' for t in inputs['rosters'] for q in t['players'] if q is not p)
    shadow = v2.forecast(inputs, result, [0]*4, parameters=dispersed())
    assert shadow['estimated'] == [raw['fullName']] and shadow['v2_scaled'] is not None
    assert shadow['estimated_label'] == assumptions.SEASON_V2_ESTIMATED_LABEL
    raw['stats'] = []
    p = v2.roster_inputs(payload)[1]['players'][0]
    assert (p['prior'], p['prior_source']) == (None, 'none')
    with pytest.raises(ValueError, match='recent-average fallback missing'):
        v2.mean_for(p, parameters(), 'ROS')


def test_unprojected_fallback_is_per_game_played_in_private_bases_only():
    payload, _, _ = fixture_inputs()
    raw = payload['teams'][1]['roster']['entries'][0]['playerPoolEntry']['player']
    raw['stats'] = [s for s in raw['stats'] if s['statSplitTypeId'] != 0]
    raw['stats'] += [{'seasonId': 2027, 'statSourceId': 0, 'statSplitTypeId': 2, 'appliedTotal': 90., 'stats': {'42': 3}},
                     {'seasonId': 2027, 'statSourceId': 0, 'statSplitTypeId': 0, 'appliedTotal': 200., 'stats': {'42': 8}}]
    p = v2.roster_inputs(payload)[1]['players'][0]
    assert (p['prior'], p['prior_source']) == (30., 'recent15_per_game')  # 90/3 games, not 90/7 days.
    window = [(date(2026, 10, 20), date(2026, 10, 20))]
    days = {'2026-10-20': [1]}
    solo = {**payload, 'teams': [payload['teams'][1]]}
    private = season.private_weekly_expectations(solo, window, {'days': days}, [], as_of='2026-10-19',
                                                 health={}, estimated=set())
    public = season.weekly_expectations(solo, window, {'days': days}, [], set())
    assert private == [[pytest.approx(30.*assumptions.active_probability('2026-10-20', '2026-10-19'))]]
    assert public == [[round(90./7, 2)]]  # Frozen public basis keeps player_value's legacy per-day rate.
    raw['stats'][-2]['stats'] = {}
    assert assumptions.season_prior(raw, [], 2027) == (25., 'season_per_game')
    # A season-only actual split has no player_value rate but is still usable.
    raw['stats'] = [raw['stats'][-1]]
    assert assumptions.season_prior(raw, [], 2027) == (25., 'season_per_game')


def test_draws_deterministic_input_immutable_and_sensitivity_contract():
    _, inputs, result = fixture_inputs()
    original = copy.deepcopy(inputs)
    shadow = v2.forecast(inputs, result, [0]*4, parameters=parameters())
    assert shadow == v2.forecast(inputs, result, [0]*4, parameters=parameters())
    assert inputs == original
    assert shadow['label'] == 'Season v2'
    assert shadow['range_label'] == '80% range of final wins (10th–90th percentile of simulated seasons)'
    assert shadow['champion'] == 'handset-2026-11-01'
    assert shadow['out_later_label'] == assumptions.SEASON_V2_OUT_LATER_LABEL
    assert len(shadow['sensitivities']) == 5
    assert {r['out_later'] for r in shadow['sensitivities'].values()} == {0, assumptions.OUT_RETURN, .3}
    assert set(shadow['horizon_forecasts']) == {'1w', '4w', 'ROS'}
    assert shadow['strength_label'] == assumptions.SEASON_V2_STRENGTH_LABEL
    assert shadow['assumptions']['SEASON_V2_WALL_SECONDS'] == 150
    assert len(shadow['implementation_sha256']) == 64
    assert sum(t['title_pct'] for t in shadow['teams']) == pytest.approx(100)
    assert sum(t['playoff_pct'] for t in shadow['teams']) == pytest.approx(200)
    for team in shadow['teams']:
        assert sum(team['place_pct']) == pytest.approx(100)
        assert team['wins_range_80'][0] <= team['expected_wins'] <= team['wins_range_80'][1]


def dispersed(one=1.5, more=2.):
    return {**parameters(), 'dispersion': {'scales': {'1w': one, '2w+': more}, 'candidate_sha256': 'synthetic'}}


def test_scaled_shadow_arm_is_additive_and_only_widens_margins():
    _, inputs, result = fixture_inputs()
    base = v2.forecast(inputs, result, [0]*4, parameters=parameters())
    scaled = v2.forecast(inputs, result, [0]*4, parameters=dispersed())
    assert base['v2_scaled'] is None and 'v2_scaled' not in base['horizon_forecasts']['ROS']
    native = ('parameters', 'v2_scaled', 'horizon_forecasts')
    assert {k: v for k, v in scaled.items() if k not in native} == {k: v for k, v in base.items() if k not in native}
    for h in ('1w', '4w', 'ROS'):
        assert ({k: v for k, v in scaled['horizon_forecasts'][h].items() if k != 'v2_scaled'}
                == base['horizon_forecasts'][h])  # Native and season v3 arms ignore the scale file.
    assert [scaled['horizon_forecasts'][h]['v2_scaled']['band'] for h in ('1w', 'ROS')] == ['1w', '2w+']
    assert 'v2_scaled' not in scaled['horizon_forecasts']['4w']  # Two regular weeks: 4w is incomplete.
    assert scaled['v2_scaled']['label'] == assumptions.SEASON_V2_DISPERSION_LABEL
    identity = v2.forecast(inputs, result, [0]*4, parameters=dispersed(1., 1.))
    extreme = v2.forecast(inputs, result, [0]*4, parameters=dispersed(50., 50.))
    spread = lambda f: sum(abs(p-.5) for p in f['win_probabilities'].values())
    for h in ('1w', 'ROS'):
        wide, flat, widest = (f['horizon_forecasts'][h]['v2_scaled'] for f in (scaled, identity, extreme))
        assert wide['weekly_means'] == flat['weekly_means']  # Team means are untouched.
        assert spread(widest) <= spread(wide) + 1e-12
        assert spread(wide) <= spread(flat) + 1e-12
    assert spread(extreme['horizon_forecasts']['ROS']['v2_scaled']) < spread(identity['horizon_forecasts']['ROS']['v2_scaled'])


def test_unit_margin_scale_is_the_native_summary_including_the_current_bank():
    _, inputs, result = fixture_inputs()
    pairs = {int(k): v for k, v in inputs['pairings'].items()}
    draws, _ = v2.simulate_scores(inputs, parameters(), result['calendar'], 1, result['scoring_date'],
                                  trials=60, seed=71, absence=.2, out_later=.15)
    fixed = [7, 0, 3, 0]
    native = v2.summarize(inputs['rosters'], draws, pairs, inputs['rules'], 1, fixed, trials=60)
    assert v2.summarize(inputs['rosters'], draws, pairs, inputs['rules'], 1, fixed, trials=60, margin_scale=1.) == native


def test_frozen_dispersion_file_is_optional_validated_and_versioned(tmp_path):
    folder = write_evidence(tmp_path)
    assert v2.load_parameters(tmp_path)['dispersion'] is None
    assert v2.load_parameters(tmp_path)['sources']['dispersion'] is None
    path = folder/assumptions.SEASON_V2_DISPERSION_FILE
    frozen = {'status': 'frozen', 'arm': assumptions.SEASON_V2_DISPERSION_ARM, 'scales': {'1w': 1.3, '2w+': 1.9},
              'candidate_sha256': 'synthetic', 'test_looks': 0}
    path.write_text(json.dumps(frozen))
    p = v2.load_parameters(tmp_path)
    assert p['dispersion']['scales'] == {'1w': 1.3, '2w+': 1.9}
    assert p['sources']['dispersion']['sha256'] == hashlib.sha256(path.read_bytes()).hexdigest()
    for bad in ({'scales': {'1w': 1.3}}, {'scales': {'1w': 0, '2w+': 1.9}}, {'arm': 'v2_crossfit'}, {'test_looks': 1}):
        path.write_text(json.dumps({**frozen, **bad}))
        with pytest.raises(ValueError, match='frozen dispersion'):
            v2.load_parameters(tmp_path)


def test_every_week_uses_shared_availability_without_a_separate_return_hazard(monkeypatch):
    _, inputs, result = fixture_inputs()
    for t in inputs['rosters']:
        t['players'][0]['injury'] = 'OUT' if t['id'] % 2 else 'INJURY_RESERVE'
    calls, shared = [], assumptions.availability
    def spy(status, day, as_of, **kwargs):
        calls.append(day)
        return shared(status, day, as_of, **kwargs)
    monkeypatch.setattr(assumptions, 'availability', spy)
    for probability in (0, 1):
        draws, _ = v2.simulate_scores(inputs, parameters(), result['calendar'], 1, result['scoring_date'],
                                      trials=80, seed=71, absence=0, out_later=probability)
        # Undated OUT/IR: the matchup rule's wait window, then its later per-game value for every date.
        for week in draws[:2]:
            assert all(v == 0 for team in week for v in team) if probability == 0 else all(sum(team) > 0 for team in week)
    assert {f'2026-10-{d}' for d in range(20, 26)} | {'2026-11-01'} <= set(calls)  # Later weeks too.
    probabilities = [shared('OUT', f'2026-10-{d}', '2026-10-20', next_game=d == 20)['p_play'] for d in range(20, 26)]
    assert probabilities == [0, 0, 0] + [assumptions.OUT_RETURN]*3


def test_per_trial_legal_lineups_have_real_displacement_and_positional_limits():
    players = [{'id': 1, 'eligible': [0], 'slot': 0, 'mean': 50},
               {'id': 2, 'eligible': [0], 'slot': 12, 'mean': 40},
               {'id': 3, 'eligible': [4], 'slot': 4, 'mean': 30}]
    planner = v2.DailyLineups(players, {0: 1, 4: 1, 12: 1}, None)
    assert set(planner.selected(7, 7, 3, False)[0]) == {0, 2}
    assert set(planner.selected(7, 6, 3, False)[0]) == {1, 2}
    assert planner.selected(7, 2, 3, False)[0] == (1,)
    assert planner.selected(7, 2, 3, False)[0] == (1,)


def test_ir_activation_respects_active_roster_capacity():
    players = [{'id': 1, 'eligible': [0], 'slot': 13, 'mean': 50}]
    planner = v2.DailyLineups(players, {0: 1, 12: 1}, None)
    assert planner.selected(1, 1, 3, False)[0] == ()
    assert planner.selected(1, 1, 2, False)[0] == (0,)


def test_replacement_only_fills_absence_vacancies_and_respects_eligibility():
    players = [{'id': 1, 'eligible': [0], 'slot': 0, 'mean': 50}]
    proxy = {'eligible': [4]}
    planner = v2.DailyLineups(players, {0: 1, 4: 1}, proxy)
    assert planner.selected(1, 1, 1, True) == ((0,), False)  # Empty C was not vacated by absence.
    assert planner.selected(1, 0, 1, False) == ((), False)
    proxy['eligible'] = [0]
    planner = v2.DailyLineups(players, {0: 1}, proxy)
    assert planner.selected(1, 0, 1, True) == ((), True)


def test_replacement_pregame_pool_scope_acquisition_budget_and_unknown_usage():
    _, inputs, result = fixture_inputs()
    pool = {'pool': [{'id': i+100, 'status': 'FREEAGENT', 'injury': 'ACTIVE', 'projection': 10., 'eligible': [11], 'team': 1}
                     for i in range(12)], 'teams': [{'id': i, 'used_matchup': 7} for i in range(1, 5)],
            'captured_at': '2026-10-19T12:00:00+00:00', 'sha256': 'synthetic', 'coverage': {}}
    inputs['pool'] = pool
    draws, metadata = v2.simulate_scores(inputs, parameters(), result['calendar'], 1, result['scoring_date'],
                                         trials=80, seed=71, absence=1, out_later=0)
    assert all(t['max_by_week'][0] == 0 for t in metadata['acquisition_max'])
    assert all(t['max_by_week'][1] <= 7 for t in metadata['acquisition_max'])
    assert metadata['replacement']['ranks'] == [8, 12]
    assert metadata['replacement']['projection'] == 10
    with sqlite3.connect(':memory:') as db:
        saved_evidence.init_evidence(db)
        saved_evidence.append(db, 'free_agent_snapshots', ACCOUNT, '2026-10-19T12:00:00+00:00', '2026-10-19', 1, pool)
        saved_evidence.append(db, 'free_agent_snapshots', ACCOUNT, '2026-10-20T11:00:00+00:00', '2026-10-20', 1, {'not': 'known pregame'})
        assert v2.latest_pool(db, ACCOUNT, result['captured_at'], result['scoring_date'])['pool'] == pool['pool']


def test_manual_season_ending_list_is_dated_and_inclusive(monkeypatch):
    monkeypatch.setattr(assumptions, 'SEASON_V2_SEASON_ENDING', ({'id': 1, 'added': '2026-10-20', 'until': '2027-04-01', 'source': 'https://example.invalid/dated'},))
    assert not v2.available_until({'id': 1}, '2027-04-01')
    assert v2.available_until({'id': 1}, '2027-04-02')


def test_capture_keeps_sanitized_eligibility_actuals_gp_schedule_and_null_failure(tmp_path, monkeypatch, caplog):
    payload, inputs, result = fixture_inputs()
    from courtside import season_v2_worker
    folder = write_evidence(tmp_path)
    actual_run = season_v2_worker.run_committed
    def checked_run(store, account, evidence, inputs, result, fixed):
        assert store.get_preference('season:fixture')['captured_at'] == result['captured_at']
        return actual_run(store, account, evidence, inputs, result, fixed)
    monkeypatch.setattr(season_v2_worker, 'run_committed', checked_run)
    store = SQLiteStore(tmp_path/'capture.sqlite3')
    with store.db:
        store.db.execute('INSERT INTO season_schedules VALUES(?,?,?,?)', (2027, result['captured_at'], result['captured_at'], json.dumps(inputs['schedule'])))
    # Earliest tipoff is accepted only with every scheduled NBA team covered.
    store.db.execute('CREATE TABLE lab_forecasts(account_id,season,period,player_id,version,day,tipoff,payload)')
    store.db.execute('INSERT INTO lab_forecasts(account_id,season,period,player_id,version,day,tipoff,payload) VALUES(?,?,?,?,?,?,?,?)',
                     ('fixture', 2027, 1, 1, 'minutes-v1', '2026-10-20', '2026-10-20T23:00:00+00:00', json.dumps({'pro_team_id': 1, 'captured_at': result['captured_at']})))
    store.db.commit()
    now = datetime.fromisoformat(result['captured_at'])
    first = season.forecast(store, ACCOUNT, payload, inputs['schedule'], now=now, trials=20)
    replay = json.loads(store.db.execute('SELECT payload FROM season_replays').fetchone()[0])
    frozen = replay['season_v2_inputs']
    p = frozen['rosters'][0]['players'][0]
    assert p['eligible'] == [11, 12, 13] and p['actual_to_date'] == 20 and p['games_played'] == 4
    assert frozen['schedule'] == inputs['schedule']
    assert replay['season_v2']['label'] == assumptions.SEASON_V2_LABEL
    assert store.get_preference('season:fixture') == first
    assert 'season_v2' not in first
    before = json.dumps(season.report(store, now=now), sort_keys=True)
    bad_fit = json.loads((folder/'fit-2025.json').read_text())
    bad_fit['noise']['sd_scale'] = 0
    bad_fit['private_sentinel'] = 'PRIVATE VALUE MUST NOT BE LOGGED'
    (folder/'fit-2025.json').write_text(json.dumps(bad_fit))
    second_now = now.replace(minute=1)
    second = season.forecast(store, ACCOUNT, payload, inputs['schedule'], now=second_now, trials=20)
    replay = json.loads(store.db.execute('SELECT payload FROM season_replays ORDER BY captured_at DESC').fetchone()[0])
    assert replay['season_v2'] is None and replay['season_v2_failure'] == 'ValueError'
    assert replay['season_v2_failure_message'] == 'ValueError: Invalid conditional game noise'
    assert 'Invalid conditional game noise' in caplog.text
    assert 'PRIVATE VALUE' not in caplog.text
    assert v2.private_report(store.db) is None  # Never display a stale older successful shadow.
    assert {k:v for k,v in first.items() if k != 'captured_at'} == {k:v for k,v in second.items() if k != 'captured_at'}
    for sql in ('UPDATE season_replays SET payload=\'{}\'', 'DELETE FROM season_replays'):
        with pytest.raises(sqlite3.IntegrityError, match='append only'):
            with store.db: store.db.execute(sql)
    store.close()


def test_forecast_survives_the_workers_json_handoff_byte_identically():
    _, inputs, result = fixture_inputs()
    direct = v2.forecast(inputs, result, [0]*4, parameters=parameters())
    handed = v2.forecast(json.loads(json.dumps(inputs)), json.loads(json.dumps(result)), [0]*4, parameters=parameters())
    assert any(any(week) for week in direct['horizon_forecasts']['ROS']['v2']['weekly_means'])
    assert json.dumps(handed, sort_keys=True) == json.dumps(direct, sort_keys=True)


def test_no_numeric_module_constants_or_live_parameter_consumers():
    tree = ast.parse(Path(v2.__file__).read_text())
    for statement in tree.body:
        if isinstance(statement, (ast.Assign, ast.AnnAssign)):
            assert not any(isinstance(node, ast.Constant) and isinstance(node.value, (int, float)) for node in ast.walk(statement))
    text = Path(v2.__file__).read_text()
    assert 'SPREAD_' not in text and 'parameter_value' not in text
    assert not any(x in text for x in ('urllib', 'EspnClient', 'roster_swap', 'SQLiteStore', 'subprocess'))


def test_censored_spells_insufficient_below_thirty_and_kaplan_meier_at_threshold():
    def capture(stamp, statuses):
        return ('a', 2027, stamp, json.dumps({'teams': [{'players': [{'id': i, 'injury': status} for i, status in enumerate(statuses)]}]}))
    rows = [capture('2026-10-20T12:00:00+00:00', ['OUT']*31),
            capture('2026-10-22T12:00:00+00:00', ['ACTIVE']*29+['OUT']*2)]
    result = scoring.out_spells(rows)
    assert result['completed_spells'] == 29 and result['censored_spells'] == 2
    assert result['status'] == 'insufficient' and result['kaplan_meier'] is None
    rows.append(capture('2026-10-24T12:00:00+00:00', ['ACTIVE']*30+['OUT']))
    result = scoring.out_spells(rows)
    assert result['completed_spells'] == 30 and result['censored_spells'] == 1
    assert result['kaplan_meier'][0]['at_risk'] == 31
    assert result['kaplan_meier'][0]['survival'] == pytest.approx(2/31)


def test_prospective_report_missing_tables_and_sixty_gate():
    db = sqlite3.connect(':memory:')
    result = scoring.report(db)
    assert result['gate_result'] == 'insufficient' and result['preseason_gate'] == 'unverified_stop'
    assert result['historical_conjunct'] == 'waived by owner 2026-11-02'
    assert result['owner_approval_required'] is False
    assert result['owner_approval'] == assumptions.SEASON_V21_PROMOTION and result['rollback'] == 'courtside season --forecast season-v1'
    assert result['promotion'] == f'season-v2.1 promoted by {assumptions.SEASON_V21_PROMOTION}'
    assert result['conditions']['sample_size']['pass'] is False
    assert result['horizons']['ROS']['n_finished_matchups'] == 0
    assert result['horizons']['ROS']['models']['v2']['win_brier'] is None


def test_season_v1_golden_and_bytes_with_shadow_on_and_failing(monkeypatch):
    from courtside import season_v2_worker
    fixture = Path(__file__).parent/'fixtures'/'season-v1-golden.json'
    golden = json.loads(fixture.read_text())
    outcomes = []
    for fail in (False, True):
        store = SQLiteStore(':memory:')
        monkeypatch.setattr(v2, 'capture_inputs', lambda *a: {'rosters': [], 'schedule': {'synthetic': True}})
        monkeypatch.setattr(v2, 'sources', lambda: {k: {'sha256': 'synthetic'} for k in ('fit', 'absence', 'holdout')})
        monkeypatch.setattr(v2, 'forecast', lambda *a, **kw: (_ for _ in ()).throw(ValueError('private failure')) if fail else {'label': 'PRIVATE SHADOW SENTINEL'})
        def inline_test_capture(store, account, evidence, inputs, result, fixed):
            evidence['season_v2'] = None if fail else {'label': 'PRIVATE SHADOW SENTINEL'}
            saved_evidence.append(store.db, 'season_replays', account, result['captured_at'], result['scoring_date'], result['matchup_id'], evidence)
        monkeypatch.setattr(season_v2_worker, 'run_committed', inline_test_capture)
        captured = season.forecast(store, ACCOUNT, league(), nba_schedule(), now=NOW, trials=200, seed=71)
        assert {k: v for k, v in captured.items() if k != 'private'} == golden  # The frozen public basis.
        outcomes.append(json.dumps(season.report(store, now=NOW), sort_keys=True).encode())
        store.close()
    assert outcomes[0] == outcomes[1]


def test_exact_joint_bernoulli_law_and_daily_matching_not_expected_availability():
    players = [{'id': 1, 'injury': 'ACTIVE', 'eligible': [0], 'slot': 0, 'mean': 50},
               {'id': 2, 'injury': 'ACTIVE', 'eligible': [0], 'slot': 12, 'mean': 40}]
    planner = v2.DailyLineups(players, {0: 1, 12: 1}, None)
    values, cumulative = v2._daily_distribution(players, planner,
        ('2026-10-20', 3, [(0, .5), (1, .5)], 3, False), True, 0, 0, None)
    probabilities = {}
    for value, probability in zip(values, [b-a for a, b in zip([0]+cumulative[:-1], cumulative)]):
        probabilities[value] = probabilities.get(value, 0)+probability
    assert probabilities[0] == .25
    assert probabilities[1] == .5  # High scorer starts in both 10 and 11 vectors.
    assert probabilities[16] == .25  # Backup starts only in vector 01.


def test_missing_tipoff_coverage_or_started_games_are_null_dependencies():
    _, inputs, result = fixture_inputs()
    for change in ({'today_started': True}, {'first_tipoff': None}, {'first_tipoff': result['captured_at']}):
        with pytest.raises(ValueError, match='Current-day'):
            v2.forecast({**inputs, **change}, result, [0]*4, parameters=parameters())


def test_strength_once_per_player_season_and_within_week_covariance(monkeypatch):
    _, inputs, result = fixture_inputs()
    p = parameters()
    p.update(strength_sd=5)
    # With no game noise or absences, a player's per-game deviation persists
    # across weeks. A fresh week draw would not preserve this exact ratio.
    p['noise']['sd_scale'] = 0
    for team in inputs['rosters']:
        team['players'][0]['injury'] = 'ACTIVE'
    monkeypatch.setattr(assumptions, 'availability', lambda *a, **k: {'p_play': 1., 'availability_source': 'default'})
    draws, _ = v2.simulate_scores(inputs, p, result['calendar'], 1, result['scoring_date'],
                                  trials=50, seed=71, absence=0, out_later=0)
    for a, b in zip(draws[0][0], draws[1][0]):
        assert a/6 == pytest.approx(b/7)


def test_training_strength_addendum_never_opens_2026_or_refits_e1_e2(tmp_path, monkeypatch):
    from courtside import season_v2_strength as strength, season_backtest as historical
    from test_season_backtest import artifact, SCORING
    sources = []
    for year in (2024, 2025):
        path = tmp_path/f'espn-{year}-player-response.json'
        path.write_text(json.dumps(artifact(year, range(1, 50))))
        sources.append(historical.load_season(path, year, SCORING)['source'])
    fit = {'source_sha256': historical.source_metadata()['source_sha256'], 'spec_hash': 'frozen-synthetic',
           'sources': sources, 'scoring': SCORING, 'form': parameters()['form'], 'noise': parameters()['noise']}
    fit_path = tmp_path/'fit-2025.json'
    fit_path.write_text(json.dumps(fit))
    ledger = tmp_path/'heldout-runs.jsonl'
    ledger.write_text('do not open or append')
    before = fit_path.read_bytes(), ledger.read_bytes()
    actual = Path.read_bytes
    opened = []
    def guarded(path):
        assert '2026' not in path.name and path.suffix != '.jsonl'
        opened.append(path)
        return actual(path)
    monkeypatch.setattr(Path, 'read_bytes', guarded)
    monkeypatch.setattr(historical, 'usable', lambda data: True)  # Tiny synthetic league only.
    monkeypatch.setattr(historical, 'fit', lambda *a, **kw: pytest.fail('E1/E2 refit forbidden'))
    monkeypatch.setattr(historical, 'evaluate', lambda *a, **kw: pytest.fail('New heldout look forbidden'))
    monkeypatch.setattr(historical, 'append_event', lambda *a, **kw: pytest.fail('Ledger append forbidden'))
    out = tmp_path/'strength-2025.json'
    result = strength.create_addendum(fit_path, out)
    data = json.loads(actual(out))
    assert result['status'] == 'pass' and data['strength_variance'] >= 0
    assert data['heldout_opened'] is False and data['E1_E2_refitted'] is False
    assert data['frozen_fit_sha256'] == hashlib.sha256(before[0]).hexdigest()
    assert actual(fit_path) == before[0] and actual(ledger) == before[1]
    assert out.stat().st_mode & 0o777 == 0o600
    with pytest.raises(FileExistsError):
        strength.create_addendum(fit_path, out)
    fit['sources'][0]['path'] = str(tmp_path/'espn-2026-player-response.json')
    fit_path.write_text(json.dumps(fit))
    with pytest.raises(ValueError, match='Only frozen'):
        strength.create_addendum(fit_path, tmp_path/'other.json')


def test_replacement_is_shared_mean_of_rank_band_with_common_eligibility():
    rows = [{'id': i, 'status': 'FREEAGENT', 'injury': 'ACTIVE', 'projection': 40-i,
             'eligible': [0, 11] if i % 2 else [4, 11]} for i in range(1, 14)]
    level = v2.replacement({'pool': rows})
    assert level == {'projection': 30., 'eligible': [11], 'ranks': [8, 12]}
    assert v2.replacement({'pool': rows[:11]}) is None


def test_job_waits_for_shadow_and_v1_rows_are_committed_before_child_starts(tmp_path, monkeypatch, caplog):
    import subprocess
    import threading
    from courtside import season_v2_worker as worker
    payload, inputs, result = fixture_inputs()
    write_evidence(tmp_path)
    path = tmp_path/'sync.sqlite3'
    entered, release, finished = threading.Event(), threading.Event(), threading.Event()
    def blocked(*args, **kwargs):
        entered.set()
        assert kwargs['timeout'] == assumptions.SEASON_V2_WALL_SECONDS
        assert kwargs['stdout'] == subprocess.DEVNULL and kwargs['stderr'] == subprocess.DEVNULL
        assert release.wait(5)
        raise subprocess.TimeoutExpired('PRIVATE ERROR TEXT MUST NOT APPEAR', kwargs['timeout'])
    monkeypatch.setattr(worker.subprocess, 'run', blocked)
    def job():
        store = SQLiteStore(path)
        with store.db:
            store.db.execute('INSERT INTO season_schedules VALUES(?,?,?,?)',
                (2027, result['captured_at'], result['captured_at'], json.dumps(inputs['schedule'])))
            store.db.execute('CREATE TABLE lab_forecasts(account_id,season,day,tipoff,payload)')
            store.db.execute('INSERT INTO lab_forecasts VALUES(?,?,?,?,?)',
                ('fixture', 2027, result['scoring_date'], inputs['first_tipoff'],
                 json.dumps({'pro_team_id': 1, 'captured_at': result['captured_at']})))
        season.forecast(store, ACCOUNT, payload, inputs['schedule'], now=datetime.fromisoformat(result['captured_at']), trials=20)
        store.close()
        finished.set()
    thread = threading.Thread(target=job)
    thread.start()
    assert entered.wait(3)
    with sqlite3.connect(path.as_uri()+'?mode=ro', uri=True) as source:
        source.execute('PRAGMA query_only=ON')
        assert source.execute('SELECT COUNT(*) FROM season_forecasts').fetchone()[0] > 0
        saved = json.loads(source.execute("SELECT payload FROM preferences WHERE key='season:fixture'").fetchone()[0])
        assert saved['captured_at'] == result['captured_at']
        assert source.execute('SELECT COUNT(*) FROM season_replays').fetchone()[0] == 0
    assert thread.is_alive() and not finished.is_set()
    release.set()
    thread.join(5)
    assert finished.is_set() and not thread.is_alive()
    with sqlite3.connect(path) as source:
        row = json.loads(source.execute('SELECT payload FROM season_replays').fetchone()[0])
    assert row['season_v2'] is None and row['season_v2_failure'] == 'TimeoutExpired'
    assert 'PRIVATE ERROR TEXT' not in caplog.text


def test_real_wall_clock_timeout_kills_child_and_freezes_null(tmp_path, monkeypatch):
    import subprocess
    import sys
    from courtside import season_v2_worker as worker
    _, inputs, result = fixture_inputs()
    store = SQLiteStore(tmp_path/'timeout.sqlite3')
    actual_run = subprocess.run
    def slow(*args, **kwargs):
        return actual_run([sys.executable, '-c', 'import time; time.sleep(20)'], **kwargs)
    monkeypatch.setattr(worker.subprocess, 'run', slow)
    monkeypatch.setattr(assumptions, 'SEASON_V2_WALL_SECONDS', .05)
    worker.run_committed(store, ACCOUNT, {'season_v2': None}, inputs, result, [0]*4)
    row = json.loads(store.db.execute('SELECT payload FROM season_replays').fetchone()[0])
    assert row['season_v2'] is None and row['season_v2_failure'] == 'TimeoutExpired'
    assert not list(tmp_path.glob('.season-v2-*'))
    store.close()


@pytest.mark.parametrize('version_change', ('source', 'implementation'))
def test_prospective_comparisons_gate_at_sixty_unique_finished_pairings_and_exclude_late(tmp_path, monkeypatch, version_change):
    _, inputs, result = fixture_inputs()
    shadow = v2.forecast(inputs, result, [0]*4, parameters=dispersed())
    # Small deterministic cohort, repeated under distinct synthetic accounts.
    row = {'season_v2': shadow, 'season_v2_inputs': inputs, 'calendar': result['calendar'],
           'matchup_id': 1, 'scoring_date': result['scoring_date'], 'fixed': [0]*4, 'rules': inputs['rules'],
           'pairings': inputs['pairings'], 'teams': inputs['rosters'], 'expected': [[100]*4]*3,
           'remaining': [100]*4, 'k': {'balanced': 4}, 'ratios': [[]]*4,
           'constants': {'weekly_noise': .11, 'strength_sd': .08}, 'seed': 71, 'trials': 20}
    db = sqlite3.connect(':memory:')
    saved_evidence.init_evidence(db)
    from courtside.backtest import init_replays
    init_replays(db)
    monkeypatch.setattr(scoring, '_v1_predictions', lambda row: shadow['espn_only'])
    for i in range(30):
        aid = f'synthetic-{i}'
        saved_evidence.append(db, 'season_replays', {'id': aid, 'season': 2027}, result['captured_at'], result['scoring_date'], 1, row)
        for week, pairs in inputs['pairings'].items():
            for a, b in pairs:
                db.execute('INSERT INTO simulation_outcomes VALUES(?,?,?,?,?,?,?)',
                           (aid, 2027, week, inputs['rosters'][a]['id'], inputs['rosters'][b]['id'], '[300,200]', '2026-11-30T12:00:00+00:00'))
        if i == 28:
            under = scoring.report(db)
            assert under['horizons']['1w']['n_finished_matchups'] == 58
            assert under['horizons']['1w']['models']['v2']['win_brier'] is None
    complete = scoring.report(db)
    for horizon in ('1w', '4w', 'ROS'):
        assert complete['horizons'][horizon]['models']['v2']['win_brier'] is not None
        assert complete['horizons'][horizon]['models']['v1']['win_brier'] is not None
        assert (complete['horizons'][horizon]['models']['v2_scaled']['win_brier'] is None) == (horizon == '4w')
        assert complete['horizons'][horizon]['models']['record_only']['team_week_mae'] is None
    assert complete['horizons']['ROS']['models']['v2_scaled']['wins_range_80_coverage'] is not None
    assert complete['gate_result'] == 'fail'
    assert complete['conditions']['sample_size']['pass'] is True
    late = copy.deepcopy(row)
    late['fixed'] = [1, 0, 0, 0]
    saved_evidence.append(db, 'season_replays', {'id': 'late', 'season': 2027}, result['captured_at'], result['scoring_date'], 1, late)
    assert scoring.report(db)['horizons']['1w']['n_finished_matchups'] == 60
    # Source changes and before/after implementation rollovers never pool credit.
    late['fixed'] = [0]*4
    if version_change == 'source':
        late['season_v2']['parameters']['sources']['fit']['sha256'] = 'other-version'
    else:
        late['season_v2']['implementation_sha256'] = 'after-d3'
    saved_evidence.append(db, 'season_replays', {'id': 'other-version', 'season': 2027}, result['captured_at'], result['scoring_date'], 1, late)
    mixed = scoring.report(db)
    assert len(mixed['versions']) == 2 and mixed['horizons']['1w']['n_finished_matchups'] == 0
    assert mixed['gate_result'] == 'insufficient'
    assert mixed['owner_review_required'] is True
    assert any(v['gate_result'] == 'fail' for v in mixed['versions'].values())
    assert mixed['conditions']['sample_size']['single_parameter_version'] is False
    assert 'No automated promotion' in mixed['basis']


def test_roster_exit_censors_out_spell_instead_of_manufacturing_return():
    rows = [('a', 2027, stamp, json.dumps({'teams': [{'players': players}]})) for stamp, players in
            [('2026-10-20T12:00:00+00:00', [{'id': 1, 'injury': 'OUT'}]),
             ('2026-10-21T12:00:00+00:00', []),
             ('2026-10-24T12:00:00+00:00', [{'id': 1, 'injury': 'ACTIVE'}])]]
    spells = scoring.out_spells(rows)
    assert spells['completed_spells'] == 0 and spells['censored_spells'] == 1


def test_private_display_is_read_only_and_allowlists_outputs():
    _, inputs, result = fixture_inputs()
    shadow = v2.forecast(inputs, result, [0]*4, parameters=parameters())
    store = SQLiteStore(':memory:')
    store.db.execute('INSERT INTO accounts VALUES(?,?,?,?,?)', ('fixture', 'synthetic', 1, 2027, b'synthetic'))
    store.db.commit()
    saved_evidence.append(store.db, 'season_replays', ACCOUNT, result['captured_at'], result['scoring_date'], 1, {'season_v2': shadow})
    changes = store.db.total_changes
    store.db.execute('PRAGMA query_only=ON')
    report = v2.private_report(store.db)
    assert set(report) == {'version', 'label', 'range_label', 'captured_at', 'roster_version', 'teams'}
    assert 'synthetic/fit' not in json.dumps(report)
    assert 'parameters' not in report and 'sources' not in report
    assert store.db.total_changes == changes
    store.close()


@pytest.mark.parametrize('exhaust_primary', [False, True])
def test_replay_lock_wait_and_parent_fallback_preserve_v1_without_duplicates(tmp_path, monkeypatch, caplog, exhaust_primary):
    import threading
    from courtside import season_v2_worker as worker
    _, inputs, result = fixture_inputs()
    store = SQLiteStore(tmp_path/'locked-replay.sqlite3')
    parent_timeout = 2000 if exhaust_primary else 45000
    store.db.execute(f'PRAGMA busy_timeout={parent_timeout}')
    evidence = {'version': 'season-v1', 'expected': [[111, 222]], 'ratios': [[.9], [1.1]],
                'fixed': [0, 0], 'remaining': [111, 222], 'calendar': result['calendar'],
                'teams': inputs['rosters'], 'form_evidence': {'1': []},
                'season_v2_inputs': inputs, 'season_v2': None}
    original = copy.deepcopy(evidence)
    shadow = {'label': 'synthetic shadow', 'parameters': {'sources': {'fit': 'synthetic'}}}
    def completed(command, **kwargs):
        Path(command[-1]).write_text(json.dumps({'season_v2': shadow}))
    monkeypatch.setattr(worker.subprocess, 'run', completed)
    actual_connect, actual_append = sqlite3.connect, saved_evidence.append
    locked, release = threading.Event(), threading.Event()
    def hold_lock():
        with actual_connect(store.path) as blocker:
            blocker.execute('BEGIN IMMEDIATE')
            locked.set()
            assert release.wait(5)
            blocker.rollback()
    holder = threading.Thread(target=hold_lock)
    holder.start()
    assert locked.wait(2)
    configured = []
    def connect(*args, **kwargs):
        configured.append(kwargs['timeout'])
        assert kwargs['timeout'] == max(30, parent_timeout/1000)
        # Exercise real SQLite waiting with a short test-only deadline. The
        # production connect argument above must still honor the 30s floor.
        return actual_connect(*args, **{**kwargs, 'timeout': .05 if exhaust_primary else 5})
    monkeypatch.setattr(worker.sqlite3, 'connect', connect)
    attempts, timer = [], None
    def append(db, *args, **kwargs):
        nonlocal timer
        assert kwargs['wait_for_lock'] is True
        attempts.append('parent' if db is store.db else 'primary')
        if db is store.db:
            assert exhaust_primary and attempts == ['primary', 'parent']
            release.set()  # The lock survived the primary connection's timeout.
        elif not exhaust_primary:
            timer = threading.Timer(.05, release.set)
            timer.start()
        return actual_append(db, *args, **kwargs)
    monkeypatch.setattr(saved_evidence, 'append', append)
    try:
        worker.run_committed(store, ACCOUNT, evidence, inputs, result, [0]*4)
    finally:
        release.set()
        holder.join(5)
        if timer:
            timer.join(5)
    assert not holder.is_alive()
    raw, digest = store.db.execute('SELECT payload,content_hash FROM season_replays').fetchone()
    frozen = json.loads(raw)
    for key, value in original.items():
        if key != 'season_v2':
            assert frozen[key] == json.loads(json.dumps(value)), key
    assert evidence == original
    if exhaust_primary:
        assert attempts == ['primary', 'parent']
        assert frozen['season_v2'] is None and frozen['season_v2_failure'] == 'OperationalError'
        assert 'Season replay retry: OperationalError' in caplog.text
        assert 'database is locked' not in caplog.text
    else:
        assert attempts == ['primary'] and frozen['season_v2'] == shadow
        assert 'season_v2_failure' not in frozen
    assert store.db.execute('PRAGMA busy_timeout').fetchone()[0] == parent_timeout
    # Retrying a completed capture neither launches another child nor replaces
    # the successful/fallback row; the immutable primary key remains the guard.
    worker.run_committed(store, ACCOUNT, evidence, inputs, result, [0]*4)
    assert len(configured) == 1
    assert store.db.execute('SELECT COUNT(*) FROM season_replays').fetchone()[0] == 1
    assert store.db.execute('SELECT payload,content_hash FROM season_replays').fetchone() == (raw, digest)
    store.close()


def test_replay_fallback_is_attempted_only_once_and_logs_types(tmp_path, monkeypatch, caplog):
    from courtside import season_v2_worker as worker
    _, inputs, result = fixture_inputs()
    store = SQLiteStore(tmp_path/'failed-replay.sqlite3')
    def completed(command, **kwargs):
        Path(command[-1]).write_text('{"season_v2":{"label":"synthetic"}}')
    monkeypatch.setattr(worker.subprocess, 'run', completed)
    attempts = []
    def failed(db, *args, **kwargs):
        attempts.append(db is store.db)
        raise sqlite3.OperationalError('PRIVATE DATABASE ERROR MUST NOT APPEAR')
    monkeypatch.setattr(saved_evidence, 'append', failed)
    worker.run_committed(store, ACCOUNT, {'version': 'season-v1'}, inputs, result, [0]*4)
    assert attempts == [False, True]
    assert store.db.execute('SELECT COUNT(*) FROM season_replays').fetchone()[0] == 0
    assert 'Season replay unavailable: OperationalError' in caplog.text
    assert 'PRIVATE DATABASE ERROR' not in caplog.text
    store.close()


@pytest.fixture
def passing_gate_horizons():
    # Synthetic scores only; these are not fitted or observed model values.
    return {h: {'n_finished_matchups': 60,
                'models': {'v1': {'win_brier': .2, 'expected_wins_mae': 1.},
                           'v2_scaled': {'win_brier': .19, 'expected_wins_mae': .9,
                                  'wins_range_80_coverage': .8}}}
            for h in assumptions.SEASON_V2_HORIZONS}


@pytest.mark.parametrize('horizon', ('1w', '4w', 'ROS'))
def test_promotion_insufficient_if_any_horizon_below_sixty(passing_gate_horizons, horizon):
    passing_gate_horizons[horizon]['n_finished_matchups'] = 59
    result = scoring._promotion_gate(passing_gate_horizons, single_version=True)
    assert result['gate_result'] == 'insufficient'
    assert result['conditions']['sample_size']['pass'] is False
    assert result['conditions']['ros_coverage']['pass'] is None


@pytest.mark.parametrize('coverage', (.70, .8, .90))
def test_promotion_pass_including_inclusive_boundaries(passing_gate_horizons, coverage):
    passing_gate_horizons['1w']['models']['v2_scaled']['win_brier'] = .2 + .005
    passing_gate_horizons['ROS']['models']['v2_scaled']['wins_range_80_coverage'] = coverage
    result = scoring._promotion_gate(passing_gate_horizons, single_version=True)
    assert result['gate_result'] == 'pass'
    assert result['owner_review_required'] is False
    assert all(c['pass'] for c in result['conditions'].values())


@pytest.mark.parametrize('horizon', ('4w', 'ROS'))
@pytest.mark.parametrize('metric', ('win_brier', 'expected_wins_mae'))
@pytest.mark.parametrize('delta', (0., .01))
def test_promotion_fails_each_long_horizon_metric_unless_strictly_better(passing_gate_horizons, horizon, metric, delta):
    models = passing_gate_horizons[horizon]['models']
    models['v2_scaled'][metric] = models['v1'][metric] + delta
    result = scoring._promotion_gate(passing_gate_horizons, single_version=True)
    assert result['gate_result'] == 'fail'
    assert result['owner_review_required'] is True
    condition = result['conditions']['long_horizon_improvement']
    assert condition['pass'] is False
    assert condition['comparisons'][horizon][metric] is False


def test_promotion_fails_one_week_brier_tolerance(passing_gate_horizons):
    passing_gate_horizons['1w']['models']['v2_scaled']['win_brier'] = .2051
    result = scoring._promotion_gate(passing_gate_horizons, single_version=True)
    assert result['gate_result'] == 'fail'
    assert result['owner_review_required'] is True
    assert result['conditions']['one_week_brier']['pass'] is False


@pytest.mark.parametrize('coverage', (.6999, .9001, None))
def test_promotion_fails_ros_coverage(passing_gate_horizons, coverage):
    passing_gate_horizons['ROS']['models']['v2_scaled']['wins_range_80_coverage'] = coverage
    result = scoring._promotion_gate(passing_gate_horizons, single_version=True)
    assert result['gate_result'] == 'fail'
    assert result['owner_review_required'] is True
    assert result['conditions']['ros_coverage']['pass'] is False


def test_tripwire_scores_season_v21_not_native_v2(passing_gate_horizons):
    for h in assumptions.SEASON_V2_HORIZONS:
        passing_gate_horizons[h]['models']['v2'] = {'win_brier': .1, 'expected_wins_mae': .5, 'wins_range_80_coverage': .8}
    passing_gate_horizons['ROS']['models']['v2_scaled']['win_brier'] = .21
    result = scoring._promotion_gate(passing_gate_horizons, single_version=True)
    assert result['gate_result'] == 'fail' and result['owner_review_required'] is True
    assert result['gate'] == 'season-v2.1 vs season-v1 demotion tripwire'


def test_tripwire_not_applicable_without_scaled_arm(passing_gate_horizons):
    for h in assumptions.SEASON_V2_HORIZONS:
        passing_gate_horizons[h]['models']['v2_scaled'] = {'win_brier': None, 'expected_wins_mae': None,
                                                           'wins_range_80_coverage': None}
    result = scoring._promotion_gate(passing_gate_horizons, single_version=True)
    assert result['gate_result'] == 'not_applicable' and result['owner_review_required'] is False


def test_promotion_mixed_versions_never_earn_gate_credit(passing_gate_horizons):
    result = scoring._promotion_gate(passing_gate_horizons, single_version=False)
    assert result['gate_result'] == 'insufficient'
    assert result['conditions']['sample_size']['pass'] is False


def test_prospective_report_passes_gate_on_saved_synthetic_pregame_freezes(monkeypatch):
    _, inputs, capture = fixture_inputs()
    teams = copy.deepcopy(inputs['rosters'])
    for team in teams:
        team['record'] = {'wins': 0, 'losses': 0, 'ties': 0}
    def predictions(probability):
        return {'weekly_means': [[300, 200, 300, 200]]*2,
                'win_probabilities': {f'{w}:{teams[a]["id"]}:{teams[b]["id"]}': probability
                                      for w, pairs in inputs['pairings'].items() for a, b in pairs}}
    shadow = {'parameters': parameters(), 'champion': 'synthetic', 'version': 'synthetic',
              'teams': [{'id': t['id'], 'wins_range_80': [0, 2] if i < 3 else [99, 100]}
                        for i, t in enumerate(teams)],
              'horizon_forecasts': {h: {'v2': predictions(.8), 'espn_only': predictions(.6), 'v2_scaled': predictions(.8)}
                                    for h in assumptions.SEASON_V2_HORIZONS}}
    shadow['v2_scaled'] = {'teams': shadow['teams']}
    row = {'season_v2': shadow, 'season_v2_inputs': inputs, 'calendar': capture['calendar'],
           'matchup_id': 1, 'scoring_date': capture['scoring_date'], 'fixed': [0]*4,
           'rules': inputs['rules'], 'pairings': inputs['pairings'], 'teams': teams}
    db = sqlite3.connect(':memory:')
    saved_evidence.init_evidence(db)
    from courtside.backtest import init_replays
    init_replays(db)
    monkeypatch.setattr(scoring, '_v1_predictions', lambda row: predictions(.6))
    captures = []
    for i in range(30):
        aid = f'synthetic-{i}'
        captures.append((aid, 2027, capture['captured_at'], json.dumps(row)))
        for week, pairs in inputs['pairings'].items():
            for a, b in pairs:
                db.execute('INSERT INTO simulation_outcomes VALUES(?,?,?,?,?,?,?)',
                           (aid, 2027, week, teams[a]['id'], teams[b]['id'], '[300,200]', '2026-11-30T12:00:00+00:00'))
    report = scoring.report(db, captures=captures)
    assert report['gate_result'] == 'pass'
    assert all(c['pass'] for c in report['conditions'].values())
    assert report['horizons']['1w']['n_finished_matchups'] == 60
    assert report['horizons']['ROS']['models']['v2_scaled']['wins_range_80_coverage'] == .75
    assert 'No automated promotion' in report['basis']
    # A second version (code churn) splits the gate but the pooled view keeps the running record.
    other = json.loads(captures[0][3])
    other['season_v2'] = {**other['season_v2'], 'version': 'synthetic-2'}
    split = scoring.report(db, captures=captures[:15] + [(f'synthetic-{i}', 2027, capture['captured_at'], json.dumps(other))
                                                         for i in range(15, 30)])
    assert split['gate_result'] == 'insufficient' and len(split['versions']) == 2
    assert split['pooled']['versions'] == 2 and split['pooled']['horizons']['1w']['n_finished_matchups'] == 60
    assert split['pooled']['horizons']['1w']['models']['v2_scaled']['win_brier'] == report['horizons']['1w']['models']['v2_scaled']['win_brier']
    direct = scoring.report(db, captures=[c for c in captures[:15]] + [(f'synthetic-{i}', 2027, capture['captured_at'], json.dumps(other))
                                                                       for i in range(15, 30)], pooled=True)
    assert direct['gate_result'] == 'insufficient' and direct['conditions']['sample_size']['single_parameter_version'] is False


def test_worker_records_started_game_refusal_and_scrubs_failure_text(tmp_path, monkeypatch):
    from courtside import season_v2_worker as worker
    _, inputs, result = fixture_inputs()
    inputs['today_started'] = True
    write_evidence(tmp_path)
    destination = tmp_path/'failure.json'
    worker.calculate({'inputs': inputs, 'result': result, 'fixed': [0]*4}, destination)
    saved = json.loads(destination.read_text())
    assert saved['season_v2'] is None and saved['season_v2_failure'] == 'ValueError'
    assert saved['season_v2_failure_message'] == ('ValueError: Current-day games have started; '
                                                  'complete remaining-game inputs unavailable')
    def fail(*args):
        raise ValueError('Invalid input https://private.invalid/path SWID={secret} cookie=secret')
    monkeypatch.setattr(v2, 'forecast', fail)
    destination = tmp_path/'scrubbed.json'
    worker.calculate({'inputs': inputs, 'result': result, 'fixed': [0]*4}, destination)
    message = json.loads(destination.read_text())['season_v2_failure_message']
    assert message == 'ValueError: Invalid input <url> SWID <redacted>'
    assert 'secret' not in message and '\n' not in message
