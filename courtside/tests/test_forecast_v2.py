"""Private scenario-v2 behavior; synthetic inputs and isolated databases only."""
import json
import math
from copy import deepcopy

import pytest

from courtside import backtest, simulation
from courtside.forecast_model import active_probability, fit_shrink, play_probability
from courtside.market import evaluate, swap_scenarios
from courtside.storage import SQLiteStore
from datetime import date, datetime, timezone

DAY = '2026-10-29'
STAMP = DAY+'T12:00:00+00:00'


def player(pid=1, mean=30, p=.6):
    return {'id': pid, 'date': DAY, 'mean': mean, 'p_play': p, 'status': 'DAY_TO_DAY',
            'source': 'espn_season_projection_average'}


def test_availability_next_game_wait_and_configurable_return():
    assert play_probability('ACTIVE', DAY, DAY) == .945
    assert play_probability('DAY_TO_DAY', DAY, DAY) == .6
    for status in ('OUT', 'INJURY_RESERVE'):
        assert play_probability(status, '2026-10-31', DAY) == 0
        assert play_probability(status, '2026-11-01', DAY, next_game=True) == 0
        assert play_probability(status, '2026-11-01', DAY) == .15
        assert play_probability(status, '2026-11-01', DAY, out_return=.3) == .3


def test_day_to_day_discount_covers_only_the_next_game_and_short_window():
    # DAY_TO_DAY is a next-game designation; a month-long .6 discount gave stars away in trade odds.
    assert [play_probability('DAY_TO_DAY', f'2026-10-{d}', DAY) for d in (29, 30, 31)] == [.6]*3
    assert play_probability('DAY_TO_DAY', '2026-11-01', DAY) == .6  # Day three, the window's edge.
    assert play_probability('DAY_TO_DAY', '2026-11-02', DAY) == .97
    assert play_probability('DAY_TO_DAY', '2026-11-26', DAY) == .97
    # A next game beyond the window (a long break) still carries the discount.
    assert play_probability('DAY_TO_DAY', '2026-11-05', DAY, next_game=True) == .6
    assert play_probability('DAY_TO_DAY', '2026-11-05', DAY, dtd=.4) == .97


def test_draws_have_bernoulli_dnps_and_matching_nonnegative_skewed_moments():
    draws = simulation.player_draws(player(p=.6), DAY, trials=40000)
    assert sum(v == 0 for v in draws)/len(draws) == pytest.approx(.4, abs=.01)
    assert min(draws) == 0
    playing = [v for v in draws if v]
    mean = sum(playing)/len(playing)
    sd = math.sqrt(sum((v-mean)**2 for v in playing)/len(playing))
    assert mean == pytest.approx(30, rel=.02)
    assert sd/mean == pytest.approx(.5, abs=.02)
    assert sum((v-mean)**3 for v in playing) > 0
    assert simulation.player_draws(player(p=0), DAY, trials=500) == [0]*500
    assert min(simulation.player_draws(player(p=1), DAY, trials=500)) > 0


def test_crn_keeps_shared_player_draws_and_pairs_identical_scenarios_exactly():
    shared = player(1, p=1)
    days = [{'date': DAY, 'players': [[shared, player(2)], [player(3)]]}]
    changed = deepcopy(days)
    changed[0]['players'][0][1] = player(4)
    # Changing the roster cannot consume another player's availability or outcome stream.
    assert simulation.player_draws(shared, DAY, trials=100) == simulation.player_draws(changed[0]['players'][0][0], DAY, trials=100)
    assert simulation.player_draws(player(2), DAY, trials=100) != simulation.player_draws(player(4), DAY, trials=100)
    all_play = simulation.player_draws(player(2, p=1), DAY, trials=100)
    partial = simulation.player_draws(player(2, p=.6), DAY, trials=100)
    assert all(p == 0 or p == a for p, a in zip(partial, all_play))
    assert simulation.paired_delta(days, days, [10, 20], trials=500)['mc_se_pp'] == 0
    assert simulation.paired_delta(days, days, [10, 20], trials=500)['chance_delta_pp'] == 0
    # Shared contributions cancel trial by trial, including the team scale.
    _, before_margins = simulation._trial_totals(days, [10, 20], trials=100)
    _, after_margins = simulation._trial_totals(changed, [10, 20], trials=100)
    old_draws = simulation.player_draws(player(2), DAY, trials=100)
    new_draws = simulation.player_draws(player(4), DAY, trials=100)
    scales = simulation._stream(71, 'team', 0)
    expected_delta = [(b-a)*max(.2, scales.gauss(1, .1)) for a, b in zip(old_draws, new_draws)]
    assert [b-a for a, b in zip(before_margins, after_margins)] == pytest.approx(expected_delta)
    delta = simulation.paired_delta(days, changed, [10, 20], trials=2000)
    reverse = simulation.paired_delta(changed, days, [10, 20], trials=2000)
    assert delta['chance_delta_pp'] == -reverse['chance_delta_pp']
    assert delta['mc_se_pp'] == reverse['mc_se_pp'] > 0
    assert simulation.simulate(days, [10, 20], trials=500) == simulation.simulate(
        [{'date': DAY, 'players': [list(reversed(days[0]['players'][0])), days[0]['players'][1]]}], [10, 20], trials=500)


def lab_row(db, pid, *, actual=20, baseline=40, injury='ACTIVE', starter=True,
            captured=DAY+'T10:00:00+00:00', settled=DAY+'T11:00:00+00:00', version='minutes-v1'):
    db.execute('''INSERT INTO lab_forecasts VALUES(?,?,?,?,?,?,?,?,?,?)''',
        ('ours', 2027, 1, pid, version, DAY+'T10:30:00+00:00', json.dumps({
            'baseline': baseline, 'captured_at': captured, 'injury_at_capture': injury,
            'starter_at_capture': starter}), actual, settled, 'confirmed'))


def lab_store():
    store = SQLiteStore(':memory:')
    store.db.execute('''CREATE TABLE lab_forecasts(account_id,season,period,player_id,version,tipoff,payload,actual,settled_at,outcome_source)''')
    return store


def test_shrink_filters_pregame_active_starters_and_future_settlements_and_clamps():
    store = lab_store()
    try:
        assert fit_shrink(store.db, 'ours', 2027, as_of=STAMP)['factor'] == 1
        for pid in range(200):
            lab_row(store.db, pid)
        lab_row(store.db, 201, injury='DAY_TO_DAY')
        lab_row(store.db, 202, starter=False)
        lab_row(store.db, 203, captured=STAMP)
        lab_row(store.db, 204, actual=None)
        lab_row(store.db, 205, settled='2026-10-30T11:00:00+00:00')
        lab_row(store.db, 206, version='other')
        lab_row(store.db, 207, baseline=0)
        fit = fit_shrink(store.db, 'ours', 2027, as_of=STAMP)
        assert fit['n'] == 200 and fit['ratio'] == .5 and fit['factor'] == .75
        store.db.execute("UPDATE lab_forecasts SET actual=100 WHERE player_id<200")
        assert fit_shrink(store.db, 'ours', 2027, as_of=STAMP)['factor'] == 1
        assert fit_shrink(store.db, 'someone_else', 2027, as_of=STAMP)['n'] == 0
        assert fit_shrink(store.db, 'ours', 2028, as_of=STAMP)['n'] == 0
    finally:
        store.close()


def test_shrink_uses_fifty_game_prior_before_later_settlements():
    store = lab_store()
    try:
        for pid in range(50):
            lab_row(store.db, pid, actual=36)
        lab_row(store.db, 50, actual=100, settled='2026-10-30T11:00:00+00:00')
        fit = fit_shrink(store.db, 'ours', 2027, as_of=STAMP)
        assert fit['n'] == 50 and fit['prior_n'] == 50
        assert fit['ratio'] == .9 and fit['factor'] == .95
    finally:
        store.close()


def test_shrink_excludes_legacy_zero_and_confirmed_dnps():
    store = lab_store()
    try:
        lab_row(store.db, 1, actual=30)
        lab_row(store.db, 2, actual=0)  # ESPN settles a DNP as an ordinary zero.
        lab_row(store.db, 3, actual=9)
        store.db.execute("UPDATE lab_forecasts SET outcome_source='confirmed_dnp' WHERE player_id=3")
        fit = fit_shrink(store.db, 'ours', 2027, as_of=STAMP)
        assert fit['n'] == 1 and fit['excluded_dnp'] == 2 and fit['ratio'] == .75
    finally:
        store.close()


def test_shrink_prefers_the_played_flag_over_the_score():
    store = lab_store()
    try:
        lab_row(store.db, 1, actual=0)
        lab_row(store.db, 2, actual=9)
        store.db.execute('ALTER TABLE lab_forecasts ADD COLUMN played INTEGER')
        store.db.execute('UPDATE lab_forecasts SET played=1 WHERE player_id=1')
        store.db.execute('UPDATE lab_forecasts SET played=0 WHERE player_id=2')
        fit = fit_shrink(store.db, 'ours', 2027, as_of=STAMP)
        assert fit['n'] == 1 and fit['excluded_dnp'] == 1 and fit['ratio'] == 0
    finally:
        store.close()


def test_scenario_band_varies_mean_and_injury_assumptions_and_labels():
    days = [{'date': DAY, 'players': [[player(1, mean=60, p=.6)], [dict(player(2, p=.97), status='ACTIVE')]]}]
    before = deepcopy(days)
    bands = simulation.scenario_band(days, [0, 0], .9, trials=4000)
    assert max(v[-1] for v in bands)-min(v[-1] for v in bands) > 20
    assert days == before
    assert [simulation.chance_label(c) for c in (19, 20, 40, 41, 59, 60, 80, 81)] == [
        'strong', 'lean', 'lean', 'toss-up', 'toss-up', 'lean', 'lean', 'strong']


def test_market_ir_never_starts_future_and_out_returns_match_shared_assumptions():
    now = datetime.fromisoformat(STAMP)
    slates = [{'date': d, 'games': {1: {'state': 'pre', 'start': d+'T23:00:00Z'}}}
              for d in (DAY, '2026-10-31', '2026-11-01')]
    def card(pid, injury, slot=12):
        return dict(id=pid, name=str(pid), team=1, injury=injury, slot=slot, projection=100,
                    eligible=[0, 12], lineup_locked=False)
    assert evaluate([card(1, 'OUT', 13)], slates, {0: 1}, now)['points'] == 0
    result = evaluate([card(1, 'OUT')], slates, {0: 1}, now, shrink=.9)
    assert [d['points'] for d in result['days']] == [0, 0, 13.5]
    dtd = evaluate([card(1, 'DAY_TO_DAY')], slates, {0: 1}, now, shrink=.9)
    assert [d['points'] for d in dtd['days']] == [54]*3


def replay_result():
    days = [{'date': DAY, 'players': [[player(p=1)], [player(2, mean=20, p=1)]],
             'chance': 70, 'low': 40, 'high': 80, 'ours': 30, 'theirs': 20}]
    return dict(version='scenario-v2', season=2027, matchup_id=2, captured_at=STAMP, date=DAY,
                matchup_start=DAY, through='2026-11-01', team_ids=[3, 6], scores=[0, 0], days=days,
                inputs=[player()], shrink={'factor': .9, 'n': 10}, trials=200, seed=71, cv=.5, bias=.1)


def test_archives_each_capture_even_when_headline_unchanged_and_backtests_once_per_matchup(tmp_path):
    path = tmp_path/'test.sqlite3'
    store = SQLiteStore(path)
    first = replay_result()
    store.append_simulation_capture('ours', first)
    changed = deepcopy(first)
    changed['captured_at'] = DAY+'T13:00:00+00:00'
    changed['days'][0]['players'][0][0]['p_play'] = .9
    store.append_simulation_capture('ours', changed)
    assert store.db.execute('SELECT COUNT(*) FROM simulation_captures').fetchone()[0] == 1
    assert store.db.execute('SELECT COUNT(*) FROM simulation_replays').fetchone()[0] == 2
    saved = json.loads(store.db.execute('SELECT payload FROM simulation_replays ORDER BY captured_at').fetchone()[0])
    assert saved['days'] == first['days'] and saved['shrink'] == first['shrink']
    assert {'id', 'date', 'mean', 'p_play', 'status', 'source'} <= saved['inputs'][0].keys()
    assert backtest.report(store.db)['n_finished_matchups'] == 0
    payload = {'seasonId': 2027, 'status': {'currentMatchupPeriod': 3},
        'schedule': [{'matchupPeriodId': 2, 'home': {'teamId': 6, 'totalPoints': 100},
                      'away': {'teamId': 3, 'totalPoints': 200}}]}
    backtest.record_outcomes(store.db, 'ours', payload, '2026-11-02T12:00:00+00:00')
    result = backtest.report(store.db)
    assert result['n_finished_matchups'] == 1 and '<60' in result['sample_note']
    wins, _ = simulation._trial_totals(first['days'], first['scores'], trials=200)
    p = sum(wins[-1])/200
    assert result['model']['brier'] == pytest.approx((p-1)**2)
    assert result['model']['log_loss'] == pytest.approx(-math.log(p))
    assert result['projected_margin_normal']['brier'] == pytest.approx((backtest.normal_baseline(first)-1)**2)
    before = store.db.total_changes
    backtest.report(store.db)
    assert store.db.total_changes == before
    store.close()
    before_bytes = path.read_bytes()
    assert backtest.read_only_report(path)['n_finished_matchups'] == 1
    assert path.read_bytes() == before_bytes


def test_backtest_legacy_only_is_honest_and_does_not_create_tables(tmp_path):
    import sqlite3
    path = tmp_path/'legacy.sqlite3'
    db = sqlite3.connect(path)
    db.execute('CREATE TABLE simulation_captures(version)')
    db.execute("INSERT INTO simulation_captures VALUES('scenario-v1')")
    db.commit(); db.close()
    result = backtest.read_only_report(path)
    assert result['n_finished_matchups'] == 0 and result['model']['brier'] is None
    assert result['legacy_captures_without_replay_inputs'] == 1


def test_backtest_cli_does_not_open_writable_store(monkeypatch, capsys):
    from courtside import cli
    monkeypatch.setattr('sys.argv', ['courtside', 'backtest'])
    monkeypatch.setattr(cli, 'SQLiteStore', lambda *args, **kwargs: pytest.fail('writable store opened'))
    monkeypatch.setattr(backtest, 'read_only_report', lambda: {'n_finished_matchups': 0})
    cli.main()
    assert json.loads(capsys.readouterr().out) == {'n_finished_matchups': 0}


def test_unfinished_and_tied_matchups_do_not_enter_backtest_scores():
    store = SQLiteStore(':memory:')
    row = replay_result()
    store.append_simulation_capture('ours', row)
    # A current matchup must not be settled simply because totals are available.
    payload = {'seasonId': 2027, 'status': {'currentMatchupPeriod': 2},
        'schedule': [{'matchupPeriodId': 2, 'home': {'teamId': 3, 'totalPoints': 100},
                      'away': {'teamId': 6, 'totalPoints': 100}}]}
    backtest.record_outcomes(store.db, 'ours', payload, STAMP)
    assert store.db.execute('SELECT COUNT(*) FROM simulation_outcomes').fetchone()[0] == 0
    assert backtest.report(store.db)['pending_matchups'] == 1
    payload['status']['currentMatchupPeriod'] = 3
    backtest.record_outcomes(store.db, 'ours', payload, '2026-11-02T12:00:00+00:00')
    result = backtest.report(store.db)
    assert result['excluded_ties'] == 1 and result['n_finished_matchups'] == 0
    store.close()


def test_shared_health_anchor_uses_pacific_scoring_date_in_evening():
    from courtside.forecast_model import scoring_date
    from datetime import datetime,timezone
    assert scoring_date(datetime(2026,10,30,3,20,tzinfo=timezone.utc))=='2026-10-29'


def outcome_payload(current, *matches):
    return {'seasonId': 2027, 'status': {'currentMatchupPeriod': current}, 'schedule': [
        {'matchupPeriodId': m, 'home': {'teamId': home, 'totalPoints': a}, 'away': {'teamId': away, 'totalPoints': b}}
        for m, home, away, a, b in matches]}


def test_outcomes_repair_partial_and_future_rows_then_freeze_the_real_final():
    store = SQLiteStore(':memory:')
    # ESPN's matchupPeriods is {'2': [2]}: ids, not scoring days, which once marked every later week finished.
    for row in ((2, 3, 6, '[603.0, 542.0]'), (3, 9, 3, '[0.0, 0.0]')):
        store.db.execute('INSERT INTO simulation_outcomes VALUES(?,?,?,?,?,?,?)', ('ours', 2027, *row, STAMP))
    backtest.record_outcomes(store.db, 'ours', outcome_payload(2, (1, 3, 5, 1000, 900), (2, 3, 6, 691, 685), (3, 9, 3, 0, 0)), STAMP)
    assert store.db.execute('SELECT matchup_id,scores FROM simulation_outcomes').fetchall() == [(1, '[1000, 900]')]
    backtest.record_outcomes(store.db, 'ours', outcome_payload(3, (2, 3, 6, 1250, 1180), (3, 9, 3, 40, 50)), STAMP)
    assert store.db.execute('SELECT matchup_id,scores FROM simulation_outcomes ORDER BY 1').fetchall() == [(1, '[1000, 900]'), (2, '[1250, 1180]')]
    store.close()


def test_finished_week_replaces_a_partial_row_saved_before_the_week_ended():
    store = SQLiteStore(':memory:')
    store.db.execute('INSERT INTO simulation_outcomes VALUES(?,?,?,?,?,?,?)', ('ours', 2027, 2, 3, 6, '[100, 200]', STAMP))
    backtest.record_outcomes(store.db, 'ours', outcome_payload(3, (2, 3, 6, 1000, 900)), STAMP)
    assert store.db.execute('SELECT scores FROM simulation_outcomes').fetchall() == [('[1000, 900]',)]
    store.close()


def test_first_day_forecast_with_points_on_the_board_is_not_scored():
    store = SQLiteStore(':memory:')
    known = {**league_replay([3, 6], 99, 99), 'scores': [120, 80]}
    backtest.archive_league(store.db, 'ours', {'season': 2027, 'matchup_id': 2}, [known])
    backtest.record_outcomes(store.db, 'ours', outcome_payload(3, (2, 3, 6, 900, 800)), '2026-11-02T12:00:00+00:00')
    report = backtest.report(store.db)
    assert report['n_finished_matchups'] == 0 and report['midweek_excluded'] == 1
    store.close()


def league_replay(ids, chance, public, stamp=STAMP, day=DAY):
    row = replay_result()
    return {**row, 'team_ids': ids, 'captured_at': stamp, 'date': day, 'matchup_start': DAY,
            'model_chance': chance, 'public_chance': public}


def test_backtest_scores_every_pairing_against_v1_and_ignores_midweek_and_repeat_forecasts():
    store = SQLiteStore(':memory:')
    result = {'season': 2027, 'matchup_id': 2}
    backtest.archive_league(store.db, 'ours', result, [league_replay([3, 6], 80, 60), league_replay([1, 2], 70, 55)])
    backtest.archive_league(store.db, 'ours', result, [league_replay([3, 6], 10, 10, DAY+'T13:00:00+00:00')])
    assert store.db.execute('SELECT COUNT(*) FROM simulation_league_replays').fetchone()[0] == 2
    late = league_replay([7, 8], 90, 90, '2026-10-30T12:00:00+00:00', '2026-10-30')
    backtest.archive_league(store.db, 'ours', result, [late])
    # The away side winning proves pairings resolve by team, not by stored home order.
    backtest.record_outcomes(store.db, 'ours', outcome_payload(3, (2, 6, 3, 90, 100), (2, 1, 2, 80, 100), (2, 7, 8, 100, 90)), '2026-11-02T12:00:00+00:00')
    report = backtest.report(store.db)
    assert report['n_finished_matchups'] == 2 and report['midweek_excluded'] == 1
    assert report['model']['brier'] == pytest.approx((.2**2+.7**2)/2)
    assert report['public_v1']['brier'] == pytest.approx((.4**2+.55**2)/2)
    assert report['v2_vs_v1']['n'] == 2 and report['v2_vs_v1']['brier_gap'] == pytest.approx(report['model']['brier']-report['public_v1']['brier'])
    assert report['coin_flip']['brier'] == .25 and report['target_matchups'] == 60
    bands = {b['band']: b for b in report['calibration']}
    assert bands['80-100']['n'] == 1 and bands['80-100']['won'] == 1 and bands['70-80']['won'] == 0
    store.close()


def test_spread_fit_and_legacy_seeded_results():
    from courtside.forecast_model import spread_cv
    assert [spread_cv(m) for m in (0, -1, .01, 1000)] == [1, 1, 1, .3]
    assert spread_cv(30) == pytest.approx(4.32*30**.34/30)
    days = [{'date': DAY, 'players': [[player(1)], [player(2, 20, .97)]]}]
    assert simulation.player_draws(player(1), DAY, trials=5) == [
        24.926407883757467, 25.29257116424761, 17.82324946223184,
        20.68769616210969, 19.892193345352396]
    assert simulation.simulate(days, [10, 20], trials=500) == {'by_day': [29], 'margin_80': [-36, 16]}
    changed = [{'date': DAY, 'players': [[player(3, 40, .97)], days[0]['players'][1]]}]
    assert simulation.paired_delta(days, changed, [10, 20], trials=500) == {
        'chance_delta_pp': 34.4, 'mc_se_pp': 2.837, 'points_delta': 19.31, 'trials': 500, 'seed': 71}
    assert simulation.player_draws(dict(player(), cv=.5), DAY, trials=100, cv=.9) == simulation.player_draws(player(), DAY, trials=100)


def test_shadow_is_replayable_and_does_not_mutate_headline():
    row = replay_result()
    before = deepcopy(row)
    headline = simulation.simulate(row['days'], row['scores'], trials=row['trials'])
    shadow = simulation.spread_shadow(row['days'], row['scores'], trials=row['trials'])
    assert row == before
    assert simulation.simulate(row['days'], row['scores'], trials=row['trials']) == headline
    inputs = simulation.spread_days(row['days'])
    wins, _ = simulation._trial_totals(inputs, row['scores'], trials=row['trials'])
    assert shadow['chance'] == sum(wins[-1])/row['trials']*100
    assert inputs[0]['players'][0][0]['cv'] != .5
    assert 'days' not in shadow
    store = SQLiteStore(':memory:')
    backtest.archive(store.db, 'ours', {**row, 'spread_shadow': shadow})
    saved = json.loads(store.db.execute('SELECT payload FROM simulation_replays').fetchone()[0])
    assert saved['spread_shadow'] == shadow
    store.close()


def test_shadow_failure_leaves_the_headline_forecast_alone():
    days = [{'date': DAY, 'players': [[{'id': 1}], []]}]
    assert simulation.spread_shadow(days, [0, 0], trials=10) is None
    store = SQLiteStore(':memory:')
    backtest.archive(store.db, 'ours', {**replay_result(), 'spread_shadow': None})
    assert json.loads(store.db.execute('SELECT payload FROM simulation_replays').fetchone()[0])['spread_shadow'] is None
    store.close()


def test_backtest_shadow_scores_only_matched_rows_at_threshold():
    store = SQLiteStore(':memory:')
    for m in range(1, 61):
        row = league_replay([3, 6], 80, 60)
        row['spread_shadow'] = {'chance': 75}
        backtest.archive_league(store.db, 'ours', {'season': 2027, 'matchup_id': m}, [row])
        backtest.record_outcomes(store.db, 'ours', outcome_payload(100, (m, 3, 6, 100, 90)), '2026-11-02T12:00:00+00:00')
        if m == 59:
            shadow = backtest.report(store.db)['spread_shadow']
            assert shadow['shadow'] == shadow['headline'] == {'brier': None, 'log_loss': None}
            assert '<60' in shadow['sample_note']
    report = backtest.report(store.db)['spread_shadow']
    assert report['n_finished_matchups'] == 60
    assert report['shadow']['brier'] == pytest.approx(.25**2)
    assert report['headline']['brier'] == pytest.approx(.2**2)
    assert report['shadow']['log_loss'] == pytest.approx(-math.log(.75))
    store.close()


def test_spread_changes_win_chance_through_margin_without_a_bonus():
    days = [{'date': DAY, 'players': [[player(1, 50, 1)], []]}]
    flat_lead = simulation.simulate(days, [20, 50], bias=0, trials=10000)['by_day'][-1]
    shadow_lead = simulation.spread_shadow(days, [20, 50], bias=0, trials=10000)['chance']
    flat_trail = simulation.simulate(days, [0, 70], bias=0, trials=10000)['by_day'][-1]
    shadow_trail = simulation.spread_shadow(days, [0, 70], bias=0, trials=10000)['chance']
    assert shadow_lead > flat_lead
    assert shadow_trail < flat_trail


def test_active_horizon_and_exact_flat_rollback(monkeypatch):
    from courtside.forecast_model import availability, availability_version, ACTIVE_LONG_PLAY
    assert availability_version() == 'horizon-v1'
    assert active_probability(DAY, DAY) == .945
    assert active_probability('2026-10-30', DAY) == .945
    assert active_probability('2026-11-05', DAY) == pytest.approx(.88495, abs=.0001)
    assert active_probability('2027-04-01', DAY) == pytest.approx(ACTIVE_LONG_PLAY, abs=.00001)
    # Explicit research parameters remain literal and do not acquire a decay.
    assert availability('ACTIVE', '2027-04-01', DAY, active=.8)['p_play'] == .8
    monkeypatch.setenv('COURTSIDE_ACTIVE_AVAILABILITY', 'flat-0.97')
    for day in (DAY, '2026-11-05', '2027-04-01'):
        assert play_probability('ACTIVE', day, DAY) == .97


def test_active_curve_does_not_change_injury_branches(monkeypatch):
    from courtside.forecast_model import availability
    plans = [None, {'rule': 'return_date', 'return_date': '2026-11-01', 'first_back': '2026-11-02'},
             {'rule': 'personal_undated', 'missed_game': '2026-10-30'}]
    cases = [(status, day, plan) for status in ('OUT', 'INJURY_RESERVE', 'DAY_TO_DAY')
             for day in ('2026-10-30', '2026-11-02', '2026-12-01') for plan in plans]
    before = [availability(s, d, DAY, plan=p) for s,d,p in cases]
    monkeypatch.setenv('COURTSIDE_ACTIVE_AVAILABILITY', 'flat-0.97')
    assert before == [availability(s, d, DAY, plan=p) for s,d,p in cases]


def test_horizon_reaches_planner_and_season_without_changing_public_basis(monkeypatch):
    from datetime import date, datetime, timezone
    from courtside import market, season, season_v2
    from courtside import forecast_model as model
    from test_add_path import card, schedule, NOW
    from test_season_v2 import fixture_inputs, parameters
    days = schedule([1], [], [], [], [], [], [], [1])
    player = card(1, 40)
    first = market.day_lineup([player], days, {0: 1}, NOW, 0)['points']
    later = market.day_lineup([player], days, {0: 1}, NOW, 7)['points']
    assert first == pytest.approx(40*.945)
    assert later == pytest.approx(40*model.active_probability(days[7]['date'], days[0]['date']), abs=.005)
    assert later < first
    payload, inputs, result = fixture_inputs()
    public_before = season.weekly_expectations(payload, [(date.fromisoformat('2026-10-20'), date.fromisoformat('2026-10-20'))],
                                               {'days': {'2026-10-20': [1]}}, [], set())
    curve = season_v2.simulate_scores(inputs, parameters(), result['calendar'], 1, result['scoring_date'],
                                     trials=100, seed=71, absence=0, out_later=0)[0]
    monkeypatch.setenv('COURTSIDE_ACTIVE_AVAILABILITY', 'flat-0.97')
    flat = season_v2.simulate_scores(inputs, parameters(), result['calendar'], 1, result['scoring_date'],
                                    trials=100, seed=71, absence=0, out_later=0)[0]
    assert curve != flat
    assert public_before == season.weekly_expectations(payload, [(date.fromisoformat('2026-10-20'), date.fromisoformat('2026-10-20'))],
                                                       {'days': {'2026-10-20': [1]}}, [], set())
