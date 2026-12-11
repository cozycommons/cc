import importlib.util
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    'autopilot_form_run', Path(__file__).resolve().parents[1] / 'research/autopilot_form/run.py')
run = importlib.util.module_from_spec(spec)
spec.loader.exec_module(run)

T = datetime(2026, 11, 17, 15, tzinfo=timezone.utc)


def game(days_ago, fpts, dnp=False):
    tip = T - timedelta(days=days_ago)
    return {'tip': tip, 'observed': tip + timedelta(hours=3), 'day': (tip - timedelta(hours=5)).date(),
            'dnp': dnp, 'fpts': 0.0 if dnp else fpts}


def test_values_shrink_espn_toward_played_games_as_of_the_decision_only():
    games = [game(d, 8.0) for d in (12, 10, 8, 6, 4)] + [game(3, 0, dnp=True)]
    games.append({**game(-1, 50.0), 'observed': T + timedelta(days=1)})  # Future: never history.
    v = run.values(18.0, games, T)
    assert v['E'] == 18.0
    assert v['S10'] == (5 * 8.0 + 10 * 18.0) / 15  # DNPs and the future game are not history.
    assert v['R5'] == 8.0
    assert run.values(18.0, games[:2], T)['R5'] == 18.0  # Fewer than 3 played: falls back to E.


def test_outcome_counts_missing_and_dnp_team_games_as_zero():
    d0 = date(2026, 11, 18)
    lines = [{'tip': None, 'observed': None, 'day': d0, 'dnp': False, 'fpts': 20.0},
             {'tip': None, 'observed': None, 'day': d0 + timedelta(days=1), 'dnp': True, 'fpts': 0.0}]
    out = run.outcome(lines, [d0, d0 + timedelta(days=1), d0 + timedelta(days=3)])
    assert out['per_team_game'] == 20.0 / 3 and out['per_played_game'] == 20.0 and out['played'] == 1
    assert run.outcome([{**lines[0], 'fpts': None}], [d0]) is None  # Unscorable line: coverage unknown.
