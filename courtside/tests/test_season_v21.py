"""season-v2.1 promotion: private selection, labeled fallbacks, owner switch and trade odds."""
import copy
import json
import sys
from datetime import datetime, timedelta

import pytest

from courtside import cli, forecast_model as assumptions, season_v2 as v2, trades
from courtside.storage import SQLiteStore
from test_season import ACCOUNT, NOW, league, nba_schedule
from test_season_v2 import fixture_inputs, parameters


@pytest.fixture(autouse=True)
def offline(tmp_path, monkeypatch):
    monkeypatch.setenv('COURTSIDE_DATA_DIR', str(tmp_path))
    monkeypatch.setattr('urllib.request.urlopen', lambda *a, **k: pytest.fail('No network in season-v2.1'))


def approved(**changes):
    dispersion = {'arm': assumptions.SEASON_V2_DISPERSION_ARM, 'scales': dict(assumptions.SEASON_V21_SCALES),
                  'candidate_sha256': assumptions.SEASON_V21_CANDIDATE_SHA256, **changes}
    return {**parameters(), 'dispersion': dispersion}


def saved_freeze(store, shadow, failure=None, stamp=None, input_changes=None):
    _, inputs, result = fixture_inputs()
    stamp = stamp or result['captured_at']
    with store.db:
        store.db.execute('INSERT INTO season_replays VALUES(?,?,?,?,?,?,?)',
                         ('fixture', 2027, stamp, result['scoring_date'], 1, stamp,
                          json.dumps({'season_v2': shadow, 'season_v2_failure': failure,
                                      'season_v2_inputs': {'first_tipoff': inputs['first_tipoff'], **(input_changes or {})},
                                      'captured_at': stamp, 'roster_version': result['roster_version'],
                                      'scoring_date': result['scoring_date'], 'matchup_id': result['matchup_id']})))


def pregame():
    return datetime.fromisoformat(fixture_inputs()[2]['captured_at'])


def live_capture(result, ours):
    return {'captured_at': result['captured_at'], 'roster_version': result['roster_version'], 'our_team_id': ours,
            'matchup_id': result['matchup_id'], 'calendar': result['calendar']}


@pytest.fixture
def store():
    store = SQLiteStore(':memory:')
    from courtside.saved_evidence import init_evidence
    init_evidence(store.db)
    yield store
    store.close()


def test_matching_freeze_promotes_season_v21_ros_and_allowlists_outputs(store):
    payload, inputs, result = fixture_inputs()
    shadow = v2.forecast(inputs, result, [0]*4, parameters=approved())
    saved_freeze(store, shadow)
    ours = payload['teams'][0]['id']
    chosen = v2.promoted(store, 'fixture', 2027, live_capture(result, ours), pregame())
    assert chosen['version'] == 'season-v2.1' and chosen['label'] == 'Season v2.1' and chosen['fallback'] is False
    assert [t['playoff_pct'] for t in chosen['teams']] == [t['playoff_pct'] for t in shadow['v2_scaled']['teams']]
    assert set(chosen['teams'][0]) == {'id', 'name', 'expected_wins', 'wins_range_80', 'playoff_pct', 'title_pct', 'place_pct'}
    assert 'parameters' not in json.dumps(chosen) and 'sensitivities' not in chosen
    assert chosen['four_week'] is None  # Two regular weeks: the truncated 4w horizon was never scored.
    arms = {s['arm']: s for s in chosen['shadows']}
    assert set(arms) <= set(assumptions.SEASON_V3_ARMS)
    for arm, shown in arms.items():  # Eye test only: allowlisted team odds, never labels, scales or gamma.
        assert set(shown) == {'arm', 'teams'}
        assert set(shown['teams'][0]) == {'id', 'expected_wins', 'playoff_pct', 'title_pct'}
        assert [t['playoff_pct'] for t in shown['teams']] == [t['playoff_pct'] for t in shadow[arm]['teams']]


def test_four_week_output_is_our_matchups_from_the_scaled_arm(store):
    payload, inputs, result = fixture_inputs()
    shadow = v2.forecast(inputs, result, [0]*4, parameters=approved())
    ids = [t['id'] for t in payload['teams']]
    shadow['horizon_forecasts']['4w']['v2_scaled'] = {'win_probabilities': {
        f'1:{ids[0]}:{ids[1]}': .7, f'2:{ids[2]}:{ids[0]}': .4, f'2:{ids[1]}:{ids[3]}': .9}}
    saved_freeze(store, shadow)
    four = v2.promoted(store, 'fixture', 2027, live_capture(result, ids[0]), pregame())['four_week']
    assert [(m['week'], m['opponent_id']) for m in four['matchups']] == [(1, ids[1]), (2, ids[2])]
    assert [round(m['win_pct']) for m in four['matchups']] == [70, 60]
    assert four['expected_wins'] == pytest.approx(1.3)


@pytest.mark.parametrize('case,reason', [
    ('rollback', 'Rolled back'), ('pending', 'still computing'), ('failed', 'ValueError'),
    ('no_scale_file', 'scale file missing'), ('roster', 'does not match')])
def test_fallbacks_are_labeled_season_v1(store, case, reason):
    payload, inputs, result = fixture_inputs()
    params = parameters() if case == 'no_scale_file' else approved()
    shadow = v2.forecast(inputs, result, [0]*4, parameters=params)
    live = live_capture(result, payload['teams'][0]['id'])
    if case == 'rollback':
        v2.set_forecast_choice(store, 'fixture', 'season-v1', NOW)
    if case == 'failed':
        saved_freeze(store, None, failure='ValueError')
    elif case != 'pending':
        saved_freeze(store, shadow)
    if case == 'roster':
        live['roster_version'] = 'later-roster'
    chosen = v2.promoted(store, 'fixture', 2027, live, pregame())
    assert chosen['version'] == 'season-v1' and chosen['label'] == 'Season v1' and chosen['fallback'] is True
    assert reason in chosen['reason'] and 'teams' not in chosen


UNAPPROVED = [({'candidate_sha256': 'other-candidate'}, 'candidate is not'),
              ({'scales': {'1w': 1.5, '2w+': 2.}}, 'scales are not'),
              ({'scales': {'1w': 1.325, '2w+': 1.8}}, 'scales are not'),
              ({'arm': 'v2_other_arm'}, 'arm is not')]


@pytest.mark.parametrize('changes,reason', UNAPPROVED)
def test_unapproved_candidate_never_promotes_the_view(store, changes, reason):
    payload, inputs, result = fixture_inputs()
    shadow = v2.forecast(inputs, result, [0]*4, parameters=approved(**changes))
    assert shadow['v2_scaled'] is not None  # Structurally valid: only identity differs.
    saved_freeze(store, shadow)
    chosen = v2.promoted(store, 'fixture', 2027, live_capture(result, payload['teams'][0]['id']), pregame())
    assert chosen['fallback'] is True and chosen['label'] == 'Season v1' and reason in chosen['reason']


def test_freeze_saved_before_arm_was_recorded_still_needs_pinned_hash_and_scales(store):
    payload, inputs, result = fixture_inputs()
    shadow = v2.forecast(inputs, result, [0]*4, parameters=approved())
    del shadow['parameters']['dispersion']['arm']
    saved_freeze(store, shadow)
    assert v2.promoted(store, 'fixture', 2027, live_capture(result, payload['teams'][0]['id']), pregame())['fallback'] is False


def test_saved_arm_hash_must_match_too(store):
    payload, inputs, result = fixture_inputs()
    shadow = v2.forecast(inputs, result, [0]*4, parameters=approved())
    shadow['v2_scaled']['candidate_sha256'] = 'other-candidate'
    saved_freeze(store, shadow)
    chosen = v2.promoted(store, 'fixture', 2027, live_capture(result, payload['teams'][0]['id']), pregame())
    assert chosen['fallback'] is True and 'saved arm' in chosen['reason']


@pytest.mark.parametrize('later', [timedelta(hours=11), timedelta(hours=14), timedelta(days=1)])
def test_view_holds_pregame_freeze_through_the_same_matchup(store, later):
    payload, inputs, result = fixture_inputs()
    shadow = v2.forecast(inputs, result, [0]*4, parameters=approved())
    saved_freeze(store, shadow)
    live = live_capture(result, payload['teams'][0]['id'])
    assert v2.promoted(store, 'fixture', 2027, live, pregame()+timedelta(hours=10, minutes=59))['held_pregame'] is False
    assert v2.promoted(store, 'fixture', 2027, live, pregame()+later)['held_pregame'] is True
    # A newer capture fails after tipoff, but cannot erase the valid pregame freeze.
    live['captured_at'] = (pregame()+later).isoformat()
    saved_freeze(store, None, failure='ValueError', stamp=live['captured_at'])
    chosen = v2.promoted(store, 'fixture', 2027, live, pregame()+later)
    assert chosen['fallback'] is False and chosen['held_pregame'] is True
    assert chosen['captured_at'] == result['captured_at']
    assert chosen['label'] == 'Season v2.1 as of Oct 20, 5:00 AM pregame'
    assert chosen['teams'] == v2.promoted(store, 'fixture', 2027, live_capture(result, 1), pregame())['teams']


@pytest.mark.parametrize('invalid', ['candidate', 'scales', 'arm_hash', 'capture', 'roster', 'period', 'started', 'clock', 'next_week'])
def test_held_freeze_keeps_identity_pregame_and_period_checks(store, invalid):
    payload, inputs, result = fixture_inputs()
    shadow = v2.forecast(inputs, result, [0]*4, parameters=approved())
    if invalid == 'candidate':
        shadow['parameters']['dispersion']['candidate_sha256'] = 'other'
    elif invalid == 'scales':
        shadow['parameters']['dispersion']['scales']['2w+'] = 2.
    elif invalid == 'arm_hash':
        shadow['v2_scaled']['candidate_sha256'] = 'other'
    elif invalid == 'capture':
        shadow['captured_at'] = (pregame()-timedelta(minutes=1)).isoformat()
    elif invalid == 'roster':
        shadow['roster_version'] = 'other'
    changes = ({'today_started': True} if invalid == 'started' else
               {'first_tipoff': result['captured_at']} if invalid == 'clock' else {})
    saved_freeze(store, shadow, input_changes=changes)
    live = live_capture(result, 1)
    now = pregame()+timedelta(hours=14)
    live['captured_at'] = now.isoformat()
    if invalid == 'period':
        live['matchup_id'] = 2
    elif invalid == 'next_week':
        now += timedelta(days=7)
    assert v2.promoted(store, 'fixture', 2027, live, now)['fallback'] is True


def test_report_passes_its_clock_into_selection(monkeypatch):
    from courtside import season
    seen = []
    monkeypatch.setattr(v2, 'promoted', lambda *args: seen.append(args[-1]) or v2.fallback('synthetic'))
    store = SQLiteStore()
    store.save_account(ACCOUNT)
    season.report(store, now=NOW)
    assert seen == [NOW]
    store.close()


@pytest.mark.parametrize('changes,reason', UNAPPROVED)
def test_unapproved_candidate_never_sets_trade_odds(monkeypatch, store, changes, reason):
    with pytest.raises(v2.CandidateMismatch, match=reason):
        playoff_odds(monkeypatch, store, params=approved(**changes))


def test_trade_fallback_names_the_candidate_mismatch(monkeypatch):
    def mismatch(*args, **kwargs):
        raise v2.CandidateMismatch('dispersion scales are not the approved season-v2.1 scales')
    monkeypatch.setattr(v2, 'PlayoffOdds', mismatch)
    store = SQLiteStore()
    context = confirmation(store)
    assert context.forecast['fallback'] is True and 'scales are not the approved' in context.forecast['reason']
    store.close()


def test_owner_switch_round_trips_and_rejects_unknown(store):
    assert v2.forecast_choice(store, 'fixture') == 'season-v2.1'
    assert v2.set_forecast_choice(store, 'fixture', 'season-v1', NOW) == 'season-v1'
    assert v2.set_forecast_choice(store, 'fixture', 'season-v2.1', NOW) == 'season-v2.1'
    with pytest.raises(ValueError):
        v2.set_forecast_choice(store, 'fixture', 'v2', NOW)


def test_cli_forecast_flag_sets_switch_without_capture(monkeypatch, capsys):
    store = SQLiteStore()
    store.save_account(ACCOUNT)
    store.close()
    monkeypatch.setattr('courtside.season.capture', lambda **k: pytest.fail('--forecast must not capture'))
    monkeypatch.setattr(sys, 'argv', ['courtside', 'season', '--forecast', 'season-v1'])
    cli.main()
    assert json.loads(capsys.readouterr().out) == {'private_season_forecast': 'season-v1'}
    store = SQLiteStore()
    assert v2.forecast_choice(store, ACCOUNT['id']) == 'season-v1'
    store.close()


def playoff_odds(monkeypatch, store, *, params=None, now=None, trials=60):
    payload, inputs, result = fixture_inputs()
    monkeypatch.setattr(v2, 'capture_inputs', lambda *a, **k: copy.deepcopy(inputs))
    pairs = {int(k): v for k, v in inputs['pairings'].items()}
    odds = v2.PlayoffOdds(store.db, {'id': 'fixture', 'season': 2027}, payload, calendar=result['calendar'],
                          current=1, scoring_date=result['scoring_date'],
                          now=now or datetime.fromisoformat(result['captured_at']), rules=inputs['rules'],
                          pairs=pairs, fixed=[0]*4, trials=trials, seed=71, parameters=params or approved())
    return payload, odds


def test_playoff_odds_fail_closed_without_scale_file_or_after_tipoff(monkeypatch, store):
    with pytest.raises(FileNotFoundError):
        playoff_odds(monkeypatch, store, params=parameters())
    _, inputs, _ = fixture_inputs()
    with pytest.raises(ValueError, match='started'):
        playoff_odds(monkeypatch, store, now=datetime.fromisoformat(inputs['first_tipoff']))


def test_playoff_odds_redraw_only_changed_teams(monkeypatch, store):
    payload, odds = playoff_odds(monkeypatch, store)
    assert sum(odds.before.values()) == pytest.approx(100*payload['settings']['scheduleSettings']['playoffTeamCount'])
    redrawn = []
    original = v2.PlayoffOdds._team_draws
    monkeypatch.setattr(v2.PlayoffOdds, '_team_draws', lambda self, roster: redrawn.append(roster['id']) or original(self, roster))
    ids = [t['id'] for t in payload['teams']]
    assert odds.check(payload, {ids[0], ids[1]}) == odds.before  # Same rosters, same seeds: identical odds.
    assert sorted(redrawn) == sorted(ids[:2])
    weaker = copy.deepcopy(payload)
    for entry in weaker['teams'][0]['roster']['entries']:
        for split in entry['playerPoolEntry']['player']['stats']:
            split['appliedAverage'] = 1.
    assert odds.check(weaker, {ids[0]})[ids[0]] < odds.before[ids[0]]


def confirmation(store, now=NOW):
    store.save_account(ACCOUNT)
    return trades.SeasonConfirmation(store, ACCOUNT, league(), nba_schedule(), trials=60, seed=71, now=now)


def test_trade_odds_use_season_v21_when_available(monkeypatch):
    class Odds:
        def __init__(self, *args, **kwargs):
            self.before = {'v21': 1.}
        def check(self, swapped, changed_ids):
            return {'v21': 2.}
        def with_payload(self, payload):
            return self
    monkeypatch.setattr(v2, 'PlayoffOdds', Odds)
    store = SQLiteStore()
    context = confirmation(store)
    assert context.forecast['version'] == 'season-v2.1' and context.forecast['fallback'] is False
    assert context.before == {'v21': 1.} and context.check(league(), {1}) == {'v21': 2.}
    lens = context.with_lens(league())
    assert lens.before == {'v21': 1.} and lens.future == context.future  # Points stay on season-v1.
    store.close()


@pytest.mark.parametrize('rolled_back', (False, True))
def test_trade_odds_fall_back_to_private_season_v1_with_label(monkeypatch, rolled_back):
    def unavailable(*args, **kwargs):
        raise FileNotFoundError('scale file missing')
    monkeypatch.setattr(v2, 'PlayoffOdds', unavailable)
    store = SQLiteStore()
    if rolled_back:
        v2.set_forecast_choice(store, ACCOUNT['id'], 'season-v1', NOW)
    context = confirmation(store)
    baseline = trades.SeasonConfirmation(store, ACCOUNT, league(), nba_schedule(), trials=60, seed=71)
    assert context.forecast['fallback'] is True and context.forecast['label'] == 'Season v1'
    assert ('Rolled back' if rolled_back else 'FileNotFoundError') in context.forecast['reason']
    assert context.before == baseline.before  # Exactly the private season-v1 odds.
    store.close()


def test_trade_board_reports_its_season_forecast(monkeypatch):
    store = SQLiteStore()
    store.save_account(ACCOUNT)
    from courtside.roster_policy import POLICY
    store.set_preference('policy', POLICY)
    result = trades.generate(store, ACCOUNT, league(), nba_schedule(), now=NOW, trials=60)
    # No private evidence files in the test data dir: season-v2.1 cannot load.
    assert result['season_forecast']['fallback'] is True
    assert 'fall back to the private season-v1 basis' in result['gain_basis']
    assert result['version'] == 'trades-v5'
    store.close()


def test_failed_capture_exposes_scrubbed_message_without_a_held_freeze(store):
    _, _, result = fixture_inputs()
    saved_freeze(store, None, failure='ValueError')
    raw = json.loads(store.db.execute('SELECT payload FROM season_replays').fetchone()[0])
    raw['season_v2_failure_message'] = 'ValueError: started https://private.invalid/ SWID=secret'
    # Insert a separate failed capture with the new diagnostic field.
    stamp = (pregame()+timedelta(minutes=1)).isoformat()
    raw['captured_at'] = stamp
    with store.db:
        store.db.execute('INSERT INTO season_replays VALUES(?,?,?,?,?,?,?)',
                         ('fixture', 2027, stamp, result['scoring_date'], 1, stamp, json.dumps(raw)))
    live = {**live_capture(result, 1), 'captured_at': stamp}
    chosen = v2.promoted(store, 'fixture', 2027, live, pregame()+timedelta(minutes=1))
    assert chosen['fallback'] is True
    assert 'ValueError: started <url> SWID <redacted>' in chosen['reason']
    assert 'secret' not in chosen['reason']
