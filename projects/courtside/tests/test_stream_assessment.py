from copy import deepcopy
from datetime import datetime, timezone
from courtside.stream_assessment import assess
NOW = datetime(2026, 10, 30, 18, tzinfo=timezone.utc)


def entry(pid, mean):
    return {'playerId': pid, 'lineupSlotId': 0, 'playerPoolEntry': {'player': {
        'id': pid, 'fullName': str(pid), 'proTeamId': 1, 'injuryStatus': 'ACTIVE', 'eligibleSlots': [0, 12],
        'stats': [{'seasonId': 2027, 'statSourceId': 1, 'statSplitTypeId': 0, 'appliedAverage': mean}]}}}


def inputs():
    payload = {'seasonId': 2027, 'scoringPeriodId': 2, 'status': {'currentMatchupPeriod': 2},
               'settings': {'rosterSettings': {'lineupSlotCounts': {'0': 1}},
                            'scheduleSettings': {'matchupPeriods': {'2': [2]}}},
               'teams': [{'id': 1, 'roster': {'entries': [entry(1, 20)]}}, {'id': 2, 'roster': {'entries': [entry(2, 30)]}}],
               'schedule': [{'matchupPeriodId': 2, 'home': {'teamId': 1, 'totalPointsLive': 20}, 'away': {'teamId': 2, 'totalPointsLive': 20}}]}
    candidate = {'gain': 20, 'drop': {'id': 1}, 'add': {'id': 3, 'injury': 'ACTIVE', 'status': 'FREEAGENT', 'on_team': 0}}
    slates = [{'date': '2026-10-30', 'games': {1: {'state': 'pre', 'start': '2026-10-31T01:00:00Z'}}}]
    saved = {'season': 2027, 'matchup_id': 2, 'date': '2026-10-30', 'through': '2026-10-30'}
    return payload, candidate, slates, saved


def test_paired_stream_is_calendar_bound_and_never_mutates_league():
    payload, c, slates, saved = inputs()
    original = deepcopy(payload)
    assess([c], payload, [entry(3, 45)], slates, 1, NOW, saved)
    assert c['assessment']['chance_delta_pp'] > 0
    assert c['assessment']['model'] == 'scenario-v2'
    assert c['assessment']['through'] == '2026-10-30'
    assert c['assessment']['trials'] == 2000
    assert payload == original


def test_health_missing_calendar_and_schedule_fail_closed():
    for variant in ('health', 'calendar', 'schedule'):
        payload, c, slates, saved = inputs()
        if variant == 'health': c['add']['injury'] = 'DAY_TO_DAY'
        if variant == 'calendar': saved = {}
        if variant == 'schedule': slates = []
        assess([c], payload, [entry(3, 45)], slates, 1, NOW, saved)
        assert c['assessment']['blocked_reason']
        assert 'chance_delta_pp' not in c['assessment']


def test_ineligible_incoming_cannot_inherit_today_point_guard_slot():
    payload, c, slates, saved = inputs()
    incoming = entry(3, 100)
    incoming['playerPoolEntry']['player']['eligibleSlots'] = [4, 12]
    assess([c], payload, [incoming], slates, 1, NOW, saved)
    assert c['assessment']['chance_delta_pp'] < 0


def test_protected_player_is_never_assessed_as_an_outgoing_piece():
    payload, c, slates, saved = inputs()
    c['drop']['protected'] = True
    assess([c], payload, [entry(3, 45)], slates, 1, NOW, saved)
    assert c['assessment']['blocked_reason'] == 'Protected roster player'


def test_bench_drop_counts_incoming_today_over_legal_unlocked_starts():
    payload, c, slates, saved = inputs()
    payload['teams'][0]['roster']['entries'][0]['lineupSlotId'] = 12
    payload['teams'][0]['roster']['entries'].append(entry(4, 10))
    assess([c], payload, [entry(3, 45)], slates, 1, NOW, saved)
    assert c['assessment']['chance_delta_pp'] > 10


def test_locked_start_cannot_be_displaced_by_a_bench_add():
    payload, c, slates, saved = inputs()
    payload['teams'][0]['roster']['entries'][0]['lineupSlotId'] = 12
    payload['teams'][0]['roster']['entries'].append(entry(4, 10))
    slates[0]['games'][1]['state'] = 'post'
    slates[0]['games'][2] = {'state': 'pre', 'start': '2026-10-31T02:00:00Z'}
    incoming = entry(3, 100)
    incoming['playerPoolEntry']['player']['proTeamId'] = 2
    assess([c], payload, [incoming], slates, 1, NOW, saved)
    assert c['assessment']['chance_delta_pp'] == 0


def test_healthy_ir_status_is_preserved_in_daily_records():
    from courtside.simulation import performance_day
    payload, _, slates, _ = inputs()
    payload['teams'][0]['roster']['entries'][0]['lineupSlotId'] = 13
    result = performance_day(payload, [1, 2], 2, NOW.date(), slates[0]['games'], [0, 0], 'final')
    assert result['lineup'][0]['left_out'][0]['injury'] == 'ACTIVE'


def test_locked_incoming_never_inherits_an_idle_starters_slot():
    for game in ({'state': 'in', 'start': '2026-10-30T17:00:00Z', 'detail': '6:00 - 2nd'},
                 {'state': 'pre', 'start': '2026-10-30T17:00:00Z'}):
        payload, c, slates, saved = inputs()
        slates[0]['games'] = {2: game}
        incoming = entry(3, 100)
        incoming['playerPoolEntry']['player']['proTeamId'] = 2
        assess([c], payload, [incoming], slates, 1, NOW, saved)
        assert c['assessment']['chance_delta_pp'] == 0


def test_pairs_compare_both_spreads_within_the_five_row_budget(monkeypatch):
    import courtside.stream_assessment as streams
    payload, c, slates, saved = inputs()
    payload['teams'][0]['roster']['entries'].append(entry(4, 10))
    pair = {'gain': 5, 'matchup_gain': 5, 'adds': [c['add'], {**c['add'], 'id': 5}],
            'drops': [c['drop'], {'id': 4}]}
    original = deepcopy(payload)
    calls = []
    paired = streams.paired_delta
    def counted(*args, **kwargs):
        calls.append(kwargs['trials'])
        return paired(*args, **kwargs)
    monkeypatch.setattr(streams, 'paired_delta', counted)
    candidates = [deepcopy(pair) for _ in range(7)]
    assess(candidates, payload, [entry(3, 45), entry(5, 50)], slates, 1, NOW, saved, ranked=True)
    assert calls == [2000]*10
    assert all(c['assessment']['spread_shadow']['trials'] == 2000 for c in candidates[:5])
    assert all(c['assessment']['chance_delta_pp'] > 0 for c in candidates[:5])
    assert all(c['assessment']['blocked_reason'] for c in candidates[5:])
    assert payload == original
    pair['drops'][1]['protected'] = True
    assess([pair], payload, [entry(3, 45), entry(5, 50)], slates, 1, NOW, saved, ranked=True)
    assert pair['assessment']['blocked_reason'] == 'Protected roster player'


def test_expiring_matchup_gain_can_be_assessed_even_if_later_points_are_negative():
    payload, c, slates, saved = inputs()
    c.update(gain=-10, matchup_gain=5)
    assess([c], payload, [entry(3, 45)], slates, 1, NOW, saved, ranked=True)
    assert c['assessment']['chance_delta_pp'] > 0


def test_unprotected_mccain_is_assessed_on_value():
    payload, c, slates, saved = inputs()
    payload['teams'][0]['roster']['entries'] = [entry(4683778,20)]
    c['drop']['id'] = 4683778
    assess([c], payload, [entry(3,45)], slates, 1, NOW, saved)
    assert c['assessment']['chance_delta_pp'] > 0
    assert not c['assessment'].get('blocked_reason')


def test_win_change_follows_the_headline_matchup_forecast(monkeypatch):
    """Under matchup v2.2 the delta uses today's v2.2 capture (recent-missed price, spread, streams);
    under the v2 rollback, or without a matching v2.2 capture, it is plain v2. Each row says which."""
    from courtside.forecast_model import MATCHUP_V2, MATCHUP_V22, MATCHUP_V22_SPREAD
    stream = {'q': .5, 'budget': 3, 'adds_left': 3, 'fills_per_add': 1.0, 'days': []}

    def run(headline, capture_version):
        monkeypatch.setenv('COURTSIDE_MATCHUP_FORECAST', headline)
        payload, c, slates, saved = inputs()
        # The capture priced our player 1 by recent-missed-v1 (he missed his last games).
        saved.update(forecast_version=capture_version, streams=[stream, stream], spread=MATCHUP_V22_SPREAD,
                     inputs=[{'id': 1, 'side': 0, 'date': '2026-10-30', 'p_play': .1, 'missed': 2}])
        assess([c], payload, [entry(3, 45)], slates, 1, NOW, saved)
        return c['assessment']

    v22, rollback, stale = run('v2.2', MATCHUP_V22), run('v2', MATCHUP_V22), run('v2.2', MATCHUP_V2)
    assert v22['forecast_version'] == MATCHUP_V22
    assert rollback['forecast_version'] == stale['forecast_version'] == MATCHUP_V2
    assert rollback['chance_delta_pp'] == stale['chance_delta_pp']
    # Dropping a player the headline already expects to miss costs less: the add gains more.
    assert v22['chance_delta_pp'] > rollback['chance_delta_pp']
