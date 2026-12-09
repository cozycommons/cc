"""deadweek-desk-v1: expiring adds, decided calls and flips from saved odds; display only."""
from datetime import datetime, timezone
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'backend'))

from courtside import deadweek  # noqa: E402

# Week 1 opens on a Tuesday; weeks then run Monday-Sunday. Dec 1 has no games.
DAYS = {**{f'2026-11-{d:02d}': [1, 2] for d in range(17, 23)},
        **{f'2026-11-{d:02d}': [1, 2] for d in range(23, 31)}, '2026-12-01': []}


def test_weeks_split_on_monday_and_skip_days_without_games():
    weeks = deadweek.matchup_weeks(DAYS)
    assert weeks[0] == [f'2026-11-{d}' for d in range(17, 23)]   # Tue 17 - Sun 22
    assert weeks[1][0] == '2026-11-23' and weeks[1][-1] == '2026-11-29'
    assert weeks[2] == ['2026-11-30']


def test_ledger_counts_expired_adds_and_flags_a_decided_call_that_flipped():
    weeks = deadweek.matchup_weeks(DAYS)
    odds = {1: {'2026-11-19': (95.0, 96.0), '2026-11-20': (97.0, 98.0), '2026-11-22': (60.0, 0.0)},
            2: {'2026-11-26': (8.0, 5.0), '2026-11-29': (3.0, 0.0)}}
    rows = deadweek.ledger(odds, weeks, {1: 4, 2: 7}, today='2026-11-30')
    first, second = rows
    assert (first['cap'], first['used'], first['expired']) == (6, 4, 2)
    # Nov 19 is the first of the last four game days (19-22) with a decided morning.
    assert first['called'] == {'date': '2026-11-19', 'chance': 95.0, 'side': 'won'}
    assert first['won'] is False and first['flipped'] is True
    assert second['called']['side'] == 'lost' and second['won'] is False and not second['flipped']
    assert len(rows) == 2   # the week ending today is not finished


def test_state_names_a_decided_week_only_in_its_last_four_game_days():
    weeks = deadweek.matchup_weeks(DAYS)
    saved = {'rules': {'remaining_matchup': 4},
             'add_plan': {'lock': {'earliest_effective_date': '2026-11-26'},
                          'plan': {'steps': [{'effective_date': '2026-11-29', 'add': {'name': 'A'},
                                              'drop': {'name': 'B'}, 'gain': 9.0}]}}}
    state = deadweek.state(saved, {2: {'2026-11-25': (20.0, 7.0)}}, weeks)
    assert (state['game_days_left'], state['side'], state['trigger']) == (4, 'lost', 'decided')
    assert (state['planned_adds'], state['expiring_adds']) == (1, 3)
    early = {**saved, 'add_plan': {**saved['add_plan'], 'lock': {'earliest_effective_date': '2026-11-24'}}}
    assert deadweek.state(early, {2: {'2026-11-23': (20.0, 7.0)}}, weeks)['trigger'] is None
    last = {**saved, 'add_plan': {**saved['add_plan'], 'lock': {'earliest_effective_date': '2026-11-29'}}}
    assert deadweek.state(last, {2: {'2026-11-28': (50.0, 50.0)}}, weeks)['trigger'] == 'last day'


def test_our_adds_count_only_our_team_by_pacific_week():
    weeks = deadweek.matchup_weeks(DAYS)
    at = lambda s: datetime.fromisoformat(s).replace(tzinfo=timezone.utc)   # noqa: E731
    events = [{'at': at('2026-11-23T07:30:00'), 'actions': [{'kind': 'ADD', 'team_id': 3}, {'kind': 'DROP', 'team_id': 3}]},
              {'at': at('2026-11-24T20:00:00'), 'actions': [{'kind': 'WAIVER ADD', 'team_id': 3}]},
              {'at': at('2026-11-24T20:00:00'), 'actions': [{'kind': 'ADD', 'team_id': 9}]}]
    # 07:30 UTC on Nov 23 is still Sunday Nov 22 in Pacific time: week 1.
    assert deadweek.our_adds(events, weeks, 3) == {1: 1, 2: 1}
