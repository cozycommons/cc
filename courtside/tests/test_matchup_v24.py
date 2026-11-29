"""matchup v2.4 shadow: out-missed-v1 availability and its capture beside v2.2. Synthetic data only."""
import json
import sqlite3
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from courtside import forecast_model  # noqa: E402
from courtside.forecast_model import availability, out_missed, out_missed_return  # noqa: E402
from test_simulation import forecast_setup  # noqa: E402,F401


def test_out_rate_falls_with_games_missed_and_keeps_the_wait_and_return_dates():
    as_of = '2026-11-15'
    later = lambda m: availability('OUT', '2026-11-19', as_of, out_missed=m)
    assert [later(m)['p_play'] for m in (2, 4, 8, 30)] == list(forecast_model.OUT_MISSED_RATES)
    assert later(8)['availability_rule'] == 'out_missed'
    # Below the fit's range, unknown, or no opt-in: v2.2's flat out_return.
    flat = availability('OUT', '2026-11-19', as_of)['p_play']
    assert later(1)['p_play'] == later(None)['p_play'] == flat
    # The next game and days inside OUT_WAIT_DAYS stay out; an ESPN return date still wins.
    assert availability('OUT', '2026-11-19', as_of, next_game=True, out_missed=2)['p_play'] == 0
    assert availability('OUT', '2026-11-16', as_of, out_missed=2)['p_play'] == 0
    plan = {'rule': 'return_date', 'return_date': '2026-11-25', 'first_back': '2026-11-25'}
    assert availability('OUT', '2026-11-19', as_of, plan=plan, out_missed=2)['p_play'] == 0
    # ACTIVE players never read it.
    assert availability('ACTIVE', '2026-11-19', as_of, out_missed=30) == availability('ACTIVE', '2026-11-19', as_of)
    assert out_missed_return(11) == out_missed_return(80) == forecast_model.OUT_MISSED_RATES[-1]


def test_games_missed_counts_team_games_after_the_last_played_line_seen_by_as_of():
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE breakout_games(account_id, season, player_id, event_id, payload)')
    line = lambda pid, tip, seen, minutes: db.execute(
        "INSERT INTO breakout_games VALUES ('a', 2027, ?, ?, ?)",
        (pid, tip, json.dumps({'tipoff': tip, 'observed_at': seen, 'dnp': not minutes, 'minutes': minutes})))
    line(5, '2026-11-02T03:00Z', '2026-11-02T06:00Z', 30)     # Pacific Nov 1, played
    line(5, '2026-11-04T03:00Z', '2026-11-04T06:00Z', 0)      # a DNP is not a played line
    line(5, '2026-11-09T03:00Z', '2026-11-16T06:00Z', 25)     # observed after as_of: unseen
    line(6, '2026-11-05T03:00Z', '2026-11-05T06:00Z', 0)      # never played: unknown
    days = {f'2026-11-{d:02d}': [1] for d in (1, 3, 5, 8, 10, 12, 15)} | {'2026-11-04': [2]}
    got = out_missed(db, 'a', 2027, '2026-11-15T20:00:00+00:00', {5: 1, 6: 1}, days)
    assert got == {5: 5}   # team 1 played 3, 5, 8, 10, 12 after Nov 1 and before today (15th)


def test_capture_saves_v24_beside_an_unchanged_v22_headline(forecast_setup, monkeypatch):  # noqa: F811
    capture = forecast_setup[-1]
    monkeypatch.setenv('COURTSIDE_MATCHUP_FORECAST', 'v2.2')
    result = capture()
    assert result['forecast_version'] == 'matchup-v2.2'
    shadow = result['shadow_v24']
    # No OUT player has a games-missed count here, so v2.4 equals v2.2 exactly.
    assert shadow['version'] == 'matchup-v2.4' and shadow['out_missed'] == {}
    assert shadow['by_day'] == [d['chance'] for d in result['days']]
    monkeypatch.setenv('COURTSIDE_MATCHUP_FORECAST', 'v2')
    assert 'shadow_v24' not in capture()
