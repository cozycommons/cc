from datetime import datetime, timezone
import importlib.util
from pathlib import Path

from courtside import decision_policy as policy
from courtside.market import swap_scenarios


def card(pid=1, **changes):
    return {'id': pid, 'name': f'Player {pid}', 'team': 1, 'eligible': [0, 12],
            'injury': 'ACTIVE', 'slot': 12, 'projection': 30, 'public_ppg': 30, 'private_ppg': 30,
            'recent_games': 3, 'observed_games': 3, 'recent_minutes': 28, 'projected_minutes': 28,
            'recent_fga': 10, 'projected_fga': 10, 'last_season_ppg': 15, **changes}


def test_prior_and_attempts_separate_permanent_adds_from_hot_box_scores():
    weak_prior = card()
    assert policy.classify(weak_prior, owned=False)['tier'] == 'stream'
    assert policy.classify(card(last_season_ppg=28), owned=False)['tier'] == 'add'
    assert policy.classify(card(recent_fga=14), owned=False)['tier'] == 'add'
    assert policy.classify(card(recent_minutes=35), owned=False)['tier'] == 'add'
    assert policy.classify({**weak_prior, 'fgm': 99, 'fantasy_points': 100}, owned=False) == policy.classify(weak_prior, owned=False)
    assert policy.classify(card(recent_minutes=13), owned=False)['tier'] == 'drop'


def test_injury_opening_requires_matching_team_position_and_observed_minutes():
    slates = [{'date': '2026-10-29', 'games': {1: {}}}]
    candidate = card(projected_minutes=20, recent_games=2)
    injured = card(2, injury='OUT')
    policy.annotate([candidate, injured], roster_ids=set(), slates=slates, payload={})
    assert candidate['tier'] == 'add' and candidate['injury_opening'] == ['Player 2']
    for change in ({'team': 2}, {'eligible': [4, 12]}, {'injury': 'ACTIVE'}):
        c = card(projected_minutes=20, recent_games=2)
        policy.annotate([c, {**injured, **change}], roster_ids=set(), slates=slates, payload={})
        assert c['tier'] == 'stream' and c['injury_opening'] == []
    c = card(projected_minutes=20, recent_minutes=20)
    policy.annotate([c, injured], roster_ids=set(), slates=slates, payload={})
    assert not c['injury_opening']


def test_dense_calendar_adds_rest_flag_and_downgrades_veteran_add():
    slates = [{'date': '2026-10-29', 'games': {1: {}}}, {'date': '2026-10-30', 'games': {1: {}}}]
    veteran, younger = card(age=36, last_season_ppg=30), card(2, age=25, last_season_ppg=30)
    policy.annotate([veteran, younger], roster_ids=set(), slates=slates, payload={})
    assert veteran['scheduled_games'] == 2 and veteran['rest_risk'] and veteran['tier'] == 'stream'
    assert not younger['rest_risk'] and younger['tier'] == 'add'
    assert policy.player_age({'dateOfBirth': '1990-01-01'}, datetime(2026, 10, 29, tzinfo=timezone.utc)) == 36


def test_roster_tiers_use_explicit_protections_injuries_and_draft_patience():
    assert policy.classify(card(4683778, recent_minutes=10), owned=True)['tier'] == 'drop'
    assert policy.classify(card(99, recent_minutes=10, protected=True), owned=True)['tier'] == 'hold'
    assert policy.classify(card(injury='OUT'), owned=True)['tier'] == 'hold'
    assert policy.classify(card(recent_minutes=10, patient_hold=True), owned=True)['tier'] == 'hold'
    assert policy.classify(card(recent_minutes=10, acquired={'round': 1}), owned=True)['tier'] == 'hold'
    assert policy.classify(card(recent_minutes=10, acquired={'round': 11}), owned=True)['tier'] == 'drop'
    assert policy.classify(card(), owned=True)['tier'] == 'hold'


def test_last_season_is_actual_prior_and_does_not_use_future_projection():
    player = {'stats': [
        {'seasonId': 2026, 'statSourceId': 1, 'statSplitTypeId': 0, 'appliedAverage': 99},
        {'seasonId': 2026, 'statSourceId': 0, 'statSplitTypeId': 0, 'appliedAverage': 24,
         'averageStats': {'28': 27}},
        {'seasonId': 2027, 'statSourceId': 0, 'statSplitTypeId': 0, 'appliedAverage': 80}]}
    assert policy.last_season_role(player, 2027) == {'last_season_minutes': 27, 'last_season_ppg': 24}
    assert policy.last_season_role(player, 2028)['last_season_minutes'] is None


def test_category_format_blocks_points_ranked_swaps():
    payload = {'settings': {'scoringSettings': {'scoringType': 'H2H_CATEGORY'},
                            'rosterSettings': {'lineupSlotCounts': {'0': 1}}}}
    result = swap_scenarios([], [], [], payload, datetime.now(timezone.utc))
    assert result['candidates'] == [] and result['blocked_reason'] == 'Category review needed.'
    assert policy.classify(card(last_season_ppg=30), owned=False, format_='categories')['tier'] == 'stream'


def test_creator_catalog_includes_small_guy_and_deduplicates_clips():
    root = Path(__file__).parents[1]
    spec = importlib.util.spec_from_file_location('creator_research', root/'scripts/creator_research.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    catalog = module.catalog(root/'research')
    clips = catalog['Small Guy']
    assert len(clips) == len({c['url'] for c in clips})
    assert any(c['snapshot'] == 'small-guy-2026-10-28.json' for c in clips)


def test_role_opening_helper_does_not_change_values_or_tiers():
    from copy import deepcopy
    from courtside.decision_policy import injury_openings
    cards=[{'id':1,'name':'Replacement','team':5,'eligible':[0,5,11,12],
            'injury':'ACTIVE','recent_games':3,'recent_minutes':30,'projected_minutes':24,
            'private_ppg':40,'tier':'hold'},
           {'id':2,'name':'Injured guard','team':5,'eligible':[0,5,11,12],'injury':'OUT'},
           {'id':3,'name':'Injured center','team':5,'eligible':[4,11,12],'injury':'OUT'}]
    before=deepcopy(cards)
    assert injury_openings(cards[0],cards)==['Injured guard']
    assert cards==before
    assert injury_openings({**cards[0],'recent_minutes':28},cards)==[]
