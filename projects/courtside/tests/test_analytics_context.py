import pytest
from datetime import datetime, timedelta, timezone

from courtside.analytics_context import deadline, league_settings, player_context
from courtside.breakouts import fit

NOW = datetime(2026, 10, 29, 18, tzinfo=timezone.utc)


def test_settings_preserve_observed_fields_without_inventing_dates():
    payload = {'settings': {'rosterSettings': {'rosterLocktimeType': 'FIRSTGAME_SCORINGPERIOD'},
                           'acquisitionSettings': {'matchupAcquisitionLimit': 1, 'matchupLimitPerScoringPeriod': True},
                           'tradeSettings': {'deadlineDate': 1803056400000},
                           'scheduleSettings': {'playoffSeedingRule': 'H2H_RECORD'}}}
    result = league_settings(payload)
    assert result['owner_only']
    assert result['tradeSettings'] == payload['settings']['tradeSettings']
    assert league_settings({})['tradeSettings'] == {}


def test_deadline_is_first_tip_not_players_own_tip_and_has_empty_slate_state():
    payload = {'settings': {'rosterSettings': {'rosterLocktimeType': 'FIRSTGAME_SCORINGPERIOD'}}}
    slates = [{'date': '2026-10-29', 'games': {1: {'start': '2026-10-30T01:00:00Z'}, 2: {'start': '2026-10-29T23:00:00Z'}}}]
    assert deadline(payload, slates, NOW)['deadline'] == '2026-10-29T23:00:00+00:00'
    assert deadline(payload, slates, NOW+timedelta(hours=6))['state'] == 'locked'
    assert deadline(payload, [{'date': '2026-10-29', 'games': {}}], NOW)['state'] == 'no_games'
    assert deadline(payload, [], NOW)['state'] == 'unverified'
    # Games without tip times are not an empty slate.
    assert deadline(payload, [{'date': '2026-10-29', 'games': {1: {}}}], NOW)['state'] == 'unverified'
    for unknown in ({}, {'settings': {'rosterSettings': {'rosterLocktimeType': 'OTHER'}}}):
        assert deadline(unknown, [{'date': '2026-10-29', 'games': {}}], NOW)['state'] == 'unverified'


def test_schedule_partial_is_unknown_not_zero_and_history_only_possible_exits():
    card = {'team': 1, 'injury': 'DAY_TO_DAY'}
    slates = [{'date': '2026-10-29', 'games': {1: {'start': '2026-10-29T23:00:00Z'}}}]
    history = [{'minutes': 35}, {'minutes': 33}, {'minutes': 5}]
    context = player_context(card, slates, NOW, '2026-11-01', history)
    assert context['schedule_context']['matchup_remaining']['games'] is None
    assert context['schedule_context']['matchup_remaining']['observed_games'] == 1
    assert context['schedule_context']['next_week']['games'] is None
    assert context['health_context']['possible_injury_exits'] == 1
    assert context['health_context']['missed_games'] is None
    assert player_context(card, [], NOW, history=[{'minutes': 0}])['health_context']['possible_injury_exits'] == 0


def test_breakout_fit_uses_health_and_shrink_for_gain():
    player = {'id': 1, 'name': 'Add', 'team': 1, 'position': 1, 'eligible': [0], 'injury': 'ACTIVE',
              'projection': 20, 'droppable': True, 'slot': 12, 'status': 'FREEAGENT',
              'lineup_locked': False, 'roster_locked': False}
    payload = {'settings': {'rosterSettings': {'lineupSlotCounts': {'0': 1, '12': 1}}}}
    slates = [{'date': '2026-10-30', 'games': {1: {'start': '2026-10-30T23:00:00Z', 'state': 'pre', 'event_id': 'g'}}}]
    result = fit([], player, slates, payload, NOW, shrink=.9)
    assert result['gain'] == round(20*.97*.9, 2)
    assert 'Courtside v2' in result['basis']


def test_cached_season_schedule_completes_next_week_without_network():
    card = {'team': 1, 'injury': 'ACTIVE'}
    cache = {'captured_at': '2026-10-29T17:00:00Z',
             'days': {(NOW.date()+timedelta(days=i)).isoformat(): [1] if i % 2 else [] for i in range(11)}}
    context = player_context(card, [{'date': '2026-10-29', 'games': {}}], NOW, '2026-11-01', cached=cache)
    assert context['schedule_context']['next_week']['games'] == 3
    assert context['schedule_context']['matchup_remaining']['games'] == 2
    assert context['schedule_context']['next_week']['coverage'] == 'complete'


def test_owner_settings_calendar_uses_captured_opener_and_two_week_rounds():
    from courtside.analytics_context import league_settings
    payload={'settings':{'scheduleSettings':{'matchupPeriodCount':19,'playoffTeamCount':4,'playoffMatchupPeriodLength':2}}}
    result=league_settings(payload,{'first':'2026-10-20'})
    assert result['calendar']['regular_end']=='2027-02-28'
    assert result['calendar']['playoff_rounds']==[{'start':'2027-03-01','end':'2027-03-14'},{'start':'2027-03-15','end':'2027-03-28'}]
    assert result['owner_only'] and result['source']=='ESPN mSettings'


def test_next_week_is_calendar_week_even_inside_two_week_playoffs():
    from courtside.analytics_context import player_context
    from datetime import datetime,timezone
    row=player_context({'id':1,'team':1,'injury':'ACTIVE'},[],datetime(2027,3,4,20,tzinfo=timezone.utc),'2027-03-14')
    assert row['schedule_context']['matchup_remaining']['end']=='2027-03-14'
    assert row['schedule_context']['next_week']['start']=='2027-03-08'
    assert row['schedule_context']['next_week']['end']=='2027-03-14'


def test_this_week_does_not_expand_to_a_multiweek_matchup():
    card = {'team': 1, 'injury': 'ACTIVE'}
    cache = {'days': {(NOW.date()+timedelta(days=i)).isoformat(): [1] for i in range(14)}}
    context = player_context(card, [{'date':'2026-10-29','games':{1:{'start':'2026-10-29T23:00:00Z'}}}], NOW, '2026-11-08', cached=cache)
    assert context['schedule_context']['this_week']['games'] == 4
    assert context['schedule_context']['next_week']['games'] == 7
    assert context['schedule_context']['matchup_remaining']['games'] == 11


@pytest.fixture(autouse=True)
def flat_availability_basis(monkeypatch):
    """Keep these numerical integration baselines on the exact rollback rule."""
    monkeypatch.setenv("COURTSIDE_ACTIVE_AVAILABILITY", "flat-0.97")
