"""Synthetic box lines and status captures shared by tests that read minutes-trend inputs."""
import json
from datetime import datetime, timedelta, timezone

from courtside import breakouts, minutes_trend

ACCOUNT, SEASON = 'private-account', 2027
TIP = datetime(2026, 11, 5, 0, tzinfo=timezone.utc)  # Nov 4 ET evening game.
CAP = TIP - timedelta(hours=6)
TEAM = 5


def store():
    from courtside.storage import SQLiteStore
    s = SQLiteStore(':memory:')
    breakouts.init(s)
    minutes_trend.init(s)
    s.db.execute('CREATE TABLE IF NOT EXISTS lab_forecasts (account_id TEXT, season INTEGER, period INTEGER, player_id INTEGER, '
                 'version TEXT, day TEXT, tipoff TEXT, payload TEXT, actual REAL, settled_at TEXT, outcome_source TEXT, '
                 'played INTEGER, minutes REAL)')
    return s


def line(s, pid, days_before, minutes, *, dnp=False, event=None):
    tip = TIP - timedelta(days=days_before)
    row = {'stats': {} if dnp else {'0': 10.0}, 'dnp': dnp, 'minutes': 0 if dnp else minutes, 'fga': 0, 'three_pa': 0,
           'fta': 0, 'event_id': event or f'e{days_before}', 'tipoff': tip.isoformat(),
           'observed_at': (tip + timedelta(hours=3)).isoformat(), 'starter': not dnp}
    s.db.execute('INSERT INTO breakout_games VALUES(?,?,?,?,?)', (ACCOUNT, SEASON, pid, row['event_id'], json.dumps(row)))


def status(s, pid, days_before, injury, *, projected=30.0, captured=None):
    tip = TIP - timedelta(days=days_before)
    captured = captured or tip - timedelta(hours=8)
    payload = {'pro_team_id': TEAM, 'projected_minutes': projected, 'captured_at': captured.isoformat(),
               'injury_at_capture': injury, 'baseline': 20.0}
    s.db.execute('INSERT INTO lab_forecasts VALUES(?,?,?,?,?,?,?,?,NULL,NULL,NULL,NULL,NULL)',
                 (ACCOUNT, SEASON, 1, pid, 'minutes-v1', minutes_trend.et_day(tip), tip.isoformat(), json.dumps(payload)))
