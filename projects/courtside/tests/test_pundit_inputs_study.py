from datetime import datetime, timedelta, timezone

from research.pundit_inputs import run

AT = datetime(2026, 11, 10, 20, tzinfo=timezone.utc)
SCORING = [{'stat_id': 0, 'points': 1}]


def lines(before, after):
    """Box lines: one game a day before AT at `before` minutes, then two after at `after`."""
    games = []
    for i, minutes in enumerate(before):
        tip = AT - timedelta(days=len(before) - i)
        games.append({'tip': tip, 'observed': tip + timedelta(hours=3), 'dnp': False, 'minutes': minutes,
                      'fga': minutes/4, 'stats': {0: minutes}})
    for i, minutes in enumerate(after):
        tip = AT + timedelta(days=i + 1)
        games.append({'tip': tip, 'observed': tip + timedelta(hours=3), 'dnp': False, 'minutes': minutes,
                      'fga': minutes/4, 'stats': {0: minutes}})
    return games


def test_a_jump_that_holds_beats_matched_jumps_that_fade():
    # Five controls jumped 20 -> 30 and fell back to 24; the called player jumped the same way and held 30.
    jump = [20]*10 + [30]*5
    box = {pid: lines(jump, [24, 24]) for pid in range(2, 7)}
    box[1] = lines(jump, [30, 30])
    call = {'creator': 'A', 'pid': 1, 'at': AT, 'stance': 'add', 'direction': 1, 'groups': ['role'], 'ahead': True}
    graded, dropped = run.grade([call], box, SCORING)
    assert dropped == {}
    assert graded[0]['minutes'] == 6.0  # (30 - 30) - (24 - 30)
    assert graded[0]['minutes_basis'] == 'cell'
    sell = {**call, 'stance': 'sell', 'direction': -1}
    assert run.grade([sell], box, SCORING)[0][0]['minutes'] == -6.0


def test_lines_after_publication_never_enter_the_baseline_and_thin_windows_drop():
    box = {pid: lines([25]*8, [25, 25]) for pid in range(2, 7)}
    box[1] = lines([25]*8, [40])  # one played game in the window: availability, not minutes
    call = {'creator': 'A', 'pid': 1, 'at': AT, 'stance': 'add', 'direction': 1, 'groups': ['role'], 'ahead': False}
    assert run.grade([call], box, SCORING) == ([], {'ineligible': 1})
    late = lines([25]*8, [25, 25])
    late[-3]['observed'] = AT + timedelta(hours=1)  # finished after publication: not known yet
    assert run.pre_state(late, AT)['games'][-1]['tip'] < late[-3]['tip']


def test_holm_counts_too_few_groups_as_failures():
    stats = {'role': {'p': .001, 'players': 40}, 'teammate': {'p': .02, 'players': 40}, 'usage': {'p': .0001, 'players': 5}}
    assert run.holm(stats) == {'role': True, 'teammate': True, 'usage': False}
