"""Synthetic ESPN counter shapes and calendars only; no ESPN access."""
import pytest

from espn.acquisition_limits import matchup_counter, scaled_allowance


@pytest.mark.parametrize('counter,matchup,used', [
    ({'acquisitions': 9, 'matchupAcquisitionTotals': {'1': 2, '2': 7}}, 3, 0),
    ({'acquisitions': 10, 'matchupAcquisitionTotals': {'1': 2, '2': 7}}, 3, None),
    ({'acquisitions': 9, 'matchupAcquisitionTotals': {'3': 4}}, 3, 4),
    ({'acquisitions': 0, 'matchupAcquisitionTotals': {}}, 1, 0),
    ({'acquisitions': 9}, 3, None),
    ({'acquisitions': 0}, 1, None),
    ({'acquisitions': 0, 'matchupAcquisitionTotals': None}, 1, None),
    ({'acquisitions': 0, 'matchupAcquisitionTotals': []}, 1, None),
    ({'matchupAcquisitionTotals': {}}, 3, None),
    ({'acquisitions': 9, 'matchupAcquisitionTotals': {'3': None}}, 3, None),
    ({'acquisitions': 0, 'matchupAcquisitionTotals': {'3': False}}, 3, None),
    ({'acquisitions': 9, 'matchupAcquisitionTotals': {'1': '2', '2': 7}}, 3, None),
    ({'acquisitions': 9, 'matchupAcquisitionTotals': {'1': -1, '2': 10}}, 3, None),
    ({'acquisitions': 9, 'matchupAcquisitionTotals': {'1': 2.5, '2': 6.5}}, 3, None),
    ({'acquisitions': False, 'matchupAcquisitionTotals': {}}, 3, None),
    ({'acquisitions': 0, 'matchupAcquisitionTotals': {}}, None, None),
])
def test_counter_verifies_only_explicit_counts_or_reconciled_zero(counter, matchup, used):
    result = matchup_counter(counter, matchup)
    assert result['used'] == used
    assert result['verified'] is (used is not None)
    if used == 0:
        assert result['basis'] == 'inferred zero: matchup key absent, season totals reconcile'


WEEK = {'matchup_id': 3, 'matchup_start': '2026-11-02', 'through': '2026-11-08',
        'game_days': {f'2026-11-0{d}': d != 3 for d in range(2, 9)}}


def test_scaled_cap_counts_only_matchup_days_with_games():
    assert scaled_allowance(1.0, 3, WEEK) == (6, 'ESPN rate 1/game day × 6 game days (2026-11-02–2026-11-08, 7 days)')


@pytest.mark.parametrize('calendar', [
    {k: v for k, v in WEEK.items() if k != 'game_days'},
    {**WEEK, 'game_days': {k: v for k, v in WEEK['game_days'].items() if k != '2026-11-03'}},
    {**WEEK, 'game_days': {**WEEK['game_days'], '2026-11-03': None}},
    {**WEEK, 'game_days': {**WEEK['game_days'], '2026-11-09': True}},
    {**WEEK, 'game_days': dict.fromkeys(WEEK['game_days'], False)},
    {**WEEK, 'matchup_id': 2},
])
def test_scaled_cap_without_complete_game_day_evidence_is_unverified(calendar):
    assert scaled_allowance(1.0, 3, calendar) == (None, None)
