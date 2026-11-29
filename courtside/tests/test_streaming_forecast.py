import json
from datetime import datetime, timezone

from courtside import saved_evidence, streaming_forecast as sf
from courtside.storage import SQLiteStore

NOW = datetime(2026, 11, 5, 18, tzinfo=timezone.utc)
AID, SEASON = 'owner', 2027


def player(pid, projection, *, slot=12):
    return {'id': pid, 'prior': projection, 'eligible': [0, 12], 'pro_team': 1,
            'injury': 'ACTIVE', 'slot': slot}


def fixture():
    store = SQLiteStore(':memory:')
    saved_evidence.init_evidence(store.db)
    store.db.execute('CREATE TABLE league_activity(account_id,season,event_id,occurred_at,payload)')
    store.db.execute('CREATE TABLE breakout_games(account_id,season,player_id,event_id,payload)')
    store.db.execute('CREATE TABLE breakout_forecasts(account_id,season,player_id,payload)')
    calendar = [{'week': 1, 'start': '2026-10-20', 'end': '2026-10-25'},
                {'week': 2, 'start': '2026-10-26', 'end': '2026-11-01'},
                {'week': 3, 'start': '2026-11-02', 'end': '2026-11-08'}]
    inputs = {'rosters': [{'id': 3, 'players': [player(1, 10), player(3, 20)]}],
              'pool': {'pool': [{'id': 2, 'projection': 30, 'eligible': [0], 'team': 1, 'injury': 'ACTIVE'}]},
              'schedule': {'days': {'2026-11-01': [1]}}, 'slot_counts': {'0': 1}}
    saved_evidence.append(store.db, 'season_replays', {'id': AID, 'season': SEASON},
                          '2026-11-01T12:00:00+00:00', '2026-11-01', 2,
                          {'scoring_date': '2026-11-01', 'calendar': calendar, 'season_v2_inputs': inputs})
    for eid, stamp, actions in [('old', '2026-10-19T12:00:00+00:00', []),
            ('swap', '2026-11-01T15:00:00+00:00', [{'kind': 'ADD', 'team_id': 3, 'player_id': 2},
                                                  {'kind': 'DROP', 'team_id': 3, 'player_id': 1}])]:
        at = datetime.fromisoformat(stamp).timestamp() * 1000
        store.db.execute('INSERT INTO league_activity VALUES(?,?,?,?,?)',
                         (AID, SEASON, eid, at, json.dumps({'id': eid, 'date': at, 'actions': actions})))
    for pid, points in [(2, 30), (3, 40)]:
        store.db.execute('INSERT INTO breakout_games VALUES(?,?,?,?,?)', (AID, SEASON, pid, 'game', json.dumps(
            {'tipoff': '2026-11-01T23:00:00+00:00', 'observed_at': '2026-11-02T03:00:00+00:00', 'stats': {'0': points}})))
    store.db.execute('INSERT INTO breakout_forecasts VALUES(?,?,?,?)', (AID, SEASON, 2, json.dumps(
        {'captured_at': '2026-11-01T12:00:00+00:00', 'scoring': [{'stat_id': 0, 'points': 1}]})))
    saved_evidence.append(store.db, 'free_agent_snapshots', {'id': AID, 'season': SEASON},
                          '2026-11-05T17:00:00+00:00', '2026-11-05', 3,
                          {'teams': [{'id': 3, 'cap': 6, 'used_matchup': 0}, {'id': 9, 'cap': 6, 'used_matchup': 0}]})
    store.db.commit()
    return store


def sim():
    return {'version': 'scenario-v2', 'captured_at': NOW.isoformat(), 'date': '2026-11-05',
            'through': '2026-11-08', 'matchup_id': 3, 'team_ids': [3, 9], 'scores': [100, 100],
            'days': [{'date': '2026-11-05', 'state': 'projected', 'players': [[], []],
                      'expected': [0, 0], 'ours': 100, 'theirs': 100}]}


def test_net_gain_accounts_for_legal_displacement_and_zero_add_weeks():
    store = fixture()
    events, weeks, samples, missing = sf.histories(store.db, AID, SEASON, NOW)
    assert len(samples) == 1 and samples[0]['gain'] == -10  # not the pickup's gross 30 points
    result = sf.report(store, sim(), AID, SEASON)
    ours, opponent = result['teams']
    assert ours['matchups'] == 2 and ours['adds_per_matchup'] == .5
    assert ours['points'] == -5 and ours['future_adds'] == .5
    assert opponent['gain_per_add'] is None and opponent['points'] == 0
    assert result['projected_totals'] == [95, 100]


def test_missing_boxes_and_unfinished_intervals_are_unknown_not_zero():
    store = fixture()
    store.db.execute('DELETE FROM breakout_games WHERE player_id=3')
    # The displaced starter's box is missing, so the replay fails; the simple delta stands in.
    sample, = sf.histories(store.db, AID, SEASON, NOW)[2]
    assert sample['basis'] == 'simple' and sample['gain'] == 30
    assert sf.report(store, sim(), AID, SEASON)['teams'][0]['gain_basis'] == 'simple'
    assert sf.histories(fixture().db, AID, SEASON, datetime(2026, 11, 1, 22, tzinfo=timezone.utc))[2] == []


def test_current_plan_replaces_our_history_without_double_counting():
    store = fixture()
    radar = {'date': '2026-11-05', 'fresh_until': '2026-11-05T19:00:00+00:00',
             'add_plan': {'matchup_through': '2026-11-08',
                          'baseline': {'days': [{'date': '2026-11-05', 'starters': [], 'points': 0}]},
                          'plan': {'gain': 50, 'steps': [{}, {}]}}}
    result = sf.report(store, sim(), AID, SEASON, radar=radar)
    assert result['teams'][0]['points'] == 50
    assert result['projected_totals'] == [150, 100]
    assert result['chance'] == 100
    radar['add_plan']['baseline']['days'][0]['starters'] = [999]
    assert sf.report(store, sim(), AID, SEASON, radar=radar)['our_plan_gain'] is None
    # A plan whose first step is later than today matches on the days it changes only.
    radar['add_plan']['plan']['steps'] = [{'effective_date': '2026-11-06'}]
    assert sf.report(store, sim(), AID, SEASON, radar=radar)['teams'][0]['forecast_basis'] == 'current plan'
    radar['add_plan']['plan']['steps'] = [{'effective_date': '2026-11-05'}]
    assert sf.report(store, sim(), AID, SEASON, radar=radar)['our_plan_gain'] is None
    radar['add_plan']['baseline']['days'][0]['starters'] = []
    radar['fresh_until'] = '2026-11-04T19:00:00+00:00'
    assert sf.report(store, sim(), AID, SEASON, radar=radar)['our_plan_gain'] is None


def test_hold_plan_is_our_basis_at_zero_not_trailing_habits():
    store = fixture()
    # A fresh hold plan changes no day, so its baseline needs no match: 0 planned adds, gain 0.
    radar = {'date': '2026-11-05', 'fresh_until': '2026-11-05T19:00:00+00:00',
             'add_plan': {'matchup_through': '2026-11-08',
                          'baseline': {'days': [{'date': '2026-11-05', 'starters': [999], 'points': 7}]},
                          'plan': {'gain': 0.0, 'steps': []}}}
    ours = sf.report(store, sim(), AID, SEASON, radar=radar)['teams'][0]
    assert ours['forecast_basis'] == 'current plan' and ours['planned_adds'] == 0 and ours['points'] == 0
    radar['add_plan']['blocked_reason'] = 'planner blocked'
    assert sf.report(store, sim(), AID, SEASON, radar=radar)['teams'][0]['forecast_basis'] == 'trailing habits'


def test_exhausted_budget_and_final_matchup_get_no_future_gain():
    store = fixture()
    store.db.execute('INSERT INTO free_agent_snapshots VALUES(?,?,?,?,?,?,?)',
                     (AID, SEASON, NOW.isoformat(), '2026-11-05', 3, 'new', json.dumps(
                         {'teams': [{'id': 3, 'cap': 6, 'used_matchup': 6}, {'id': 9, 'cap': 6, 'used_matchup': 6}]})))
    result = sf.report(store, sim(), AID, SEASON)
    assert all(t['future_adds'] == 0 and t['points'] == 0 for t in result['teams'])
    simulation = sim(); simulation['days'][0]['state'] = 'final'
    assert sf.report(fixture(), simulation, AID, SEASON)['projected_totals'] == [100, 100]


def test_late_horizon_clips_gains_and_new_adds_reduce_stale_counter(monkeypatch):
    store = fixture()
    events, calendar, _, _ = sf.histories(store.db, AID, SEASON, NOW)
    samples = [{'team_id': 3, 'gain': 60, 'daily_gains': [10, 20, 30], 'basis': 'replay'}]
    monkeypatch.setattr(sf, 'histories', lambda *args: (events, calendar, samples, []))
    result = sf.report(store, sim(), AID, SEASON)
    assert result['teams'][0]['gain_per_add'] == 60
    assert result['teams'][0]['remaining_gain_per_add'] == 10
    assert result['teams'][0]['points'] == 5
    events.append({'id': 'new', 'date': NOW.timestamp()*1000-1000,
                   'actions': [{'kind': 'ADD', 'team_id': 3, 'player_id': 90}]})
    result = sf.report(store, sim(), AID, SEASON)
    assert result['teams'][0]['used'] == 1
    assert result['teams'][0]['future_adds'] == 0


def test_optional_overlay_failure_preserves_baseline(monkeypatch):
    from courtside import radar
    store = fixture()
    source = sim()
    monkeypatch.setattr(radar, 'report', lambda store: {})
    monkeypatch.setattr(sf, 'report', lambda *args, **kwargs: {}['missing_old_field'])
    assert sf.attach(store, source, AID, SEASON)['status'] == 'unavailable'
    assert source['scores'] == [100, 100] and source['days'][0]['ours'] == 100


def test_incomplete_stats_are_unknown_and_explicit_dnp_is_zero():
    store = fixture()
    raw = store.db.execute('SELECT payload FROM breakout_games WHERE player_id=2').fetchone()[0]
    box = json.loads(raw); box['stats'] = {}
    store.db.execute('UPDATE breakout_games SET payload=? WHERE player_id=2', (json.dumps(box),))
    assert sf.histories(store.db, AID, SEASON, NOW)[2] == []
    box['dnp'] = True
    store.db.execute('UPDATE breakout_games SET payload=? WHERE player_id=2', (json.dumps(box),))
    assert sf.histories(store.db, AID, SEASON, NOW)[2][0]['gain'] == -40


def test_other_pairings_use_both_managers_habits():
    store = fixture()
    data = {**sim(), 'league': [
        {'ours': True, 'home': {'id': 3}, 'away': {'id': 9}},
        {'ours': False, 'home': {'id': 9}, 'away': {'id': 3},
         'v2': {'projected_totals': [100, 100], 'margin_80': [-20, 20]}}]}
    result = sf.report(store, data, AID, SEASON)
    other = result['league']['9-3']
    assert result['perspective'] == 'ours' and other['perspective'] == 'league'
    assert [t['team_id'] for t in other['teams']] == [9, 3]
    assert [t['forecast_basis'] for t in other['teams']] == ['trailing habits'] * 2
    assert other['projected_totals'] == [100, 95] and other['chance'] > 50
    assert list(result['league']) == ['9-3']


def test_replay_samples_win_over_simple_ones():
    store = fixture()
    samples = sf.histories(store.db, AID, SEASON, NOW)[2]
    assert [s['basis'] for s in samples] == ['replay'] and samples[0]['gain'] == -10
