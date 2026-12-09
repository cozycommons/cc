"""The diagnostic must preserve legal starts and keep unknown evidence neutral."""
from copy import deepcopy
import importlib.util
from pathlib import Path


spec = importlib.util.spec_from_file_location('hunter_retrospective',
    Path(__file__).resolve().parents[1] / 'scripts/hunter_retrospective.py')
study = importlib.util.module_from_spec(spec)
spec.loader.exec_module(study)


def card(pid, team, projection, **extra):
    return dict(id=pid, name=str(pid), team=team, position=1, projection=projection,
                eligible=[0, 12], slot=12, injury='ACTIVE', status='FREEAGENT',
                droppable=True, on_team=0, lineup_locked=False, roster_locked=False, **extra)


def inputs():
    return dict(roster=[card(study.CAMERON, 1, 20)],
                pool=[card(study.HUNTER, 2, 30, keep_durability={'factor': .5}),
                      card(3, 3, 25)],
                slates=[{'date': '2026-11-15', 'games': {
                    str(team): {'state': 'pre', 'start': '2026-11-16T02:00:00+00:00'}
                    for team in (1, 2, 3)}}],
                payload={'settings': {'rosterSettings': {
                    'lineupSlotCounts': {'0': 1, '12': 1},
                    'rosterLocktimeType': 'FIRSTGAME_SCORINGPERIOD'}}},
                rules={'remaining_matchup': 1}, through='2026-11-15', shrink=1)


def test_sensitivity_changes_choice_without_mutating_captured_inputs():
    data = inputs()
    original = deepcopy(data)
    stamp = '2026-11-15T15:00:00+00:00'
    baseline = study.alternatives(data, stamp, relative_durability=False)
    adjusted = study.alternatives(data, stamp, relative_durability=True)
    assert baseline['ranked'][0]['id'] == study.HUNTER
    assert adjusted['ranked'][0]['id'] == 3
    assert adjusted['ranked'][0]['gain'] == baseline['ranked'][1]['gain']
    assert 3 in adjusted['unknown_durability']
    assert data == original


def test_locked_same_day_alternative_is_refused():
    result = study.alternatives(inputs(), '2026-11-16T03:00:00+00:00', relative_durability=False)
    assert result['lock']['state'] == 'locked'
    assert not result['ranked']
    assert result['choice']['net'] == 0
