import json
import sqlite3
from datetime import datetime, timedelta, timezone

from courtside import pundit_minutes, role
from courtside.position_absences import PositionAbsences

NOW = datetime(2026, 11, 23, 8, tzinfo=timezone.utc)


def evidence():
    db = sqlite3.connect(':memory:')
    db.executescript("""
        CREATE TABLE accounts(id TEXT, season INT);
        INSERT INTO accounts VALUES('a', 2027);
        CREATE TABLE injury_feed_snapshots(observed_at TEXT PRIMARY KEY, payload TEXT);
        CREATE TABLE pickup_role_cache(kind TEXT, season INT, team_id INT, fetched_at TEXT, payload TEXT);
    """)
    charts = {
        9: {'C': [4397886, 3213, 6589, 3102531], 'PG': [3975]},
        26: {'C': [4397077, 4277919, 4277961], 'PF': [4277961, 4066336]},
    }
    for team, chart in charts.items():
        rows = {pos: [{'id': pid, 'rank': rank} for rank, pid in enumerate(ids, 1)] for pos, ids in chart.items()}
        db.execute("INSERT INTO pickup_role_cache VALUES('depth',2027,?,?,?)", (team, NOW.isoformat(), json.dumps(rows)))
    feed = {
        3975: (9, 'Stephen Curry', 'Out', '2026-12-12'),
        3102531: (9, 'Kristaps Porzingis', 'Out', '2027-01-02'),
        6589: (9, 'Draymond Green', 'Day-To-Day', None),
        4397077: (26, 'Jaxson Hayes', 'Out', '2026-11-23'),
        4277961: (26, 'Jaren Jackson Jr.', 'Out', '2026-12-14'),
        4066336: (26, 'Lauri Markkanen', 'Out', '2027-01-04'),
    }
    feed = {pid: dict(team=t, name=n, status=s, return_date=d) for pid, (t, n, s, d) in feed.items()}
    db.execute('INSERT INTO injury_feed_snapshots VALUES(?,?)', (NOW.isoformat(), json.dumps({'players': feed})))
    return db, feed


def test_bassey_displays_porzingis_without_relabeling_the_pundit_take_or_frozen_role():
    db, feed = evidence()
    named = pundit_minutes.borrowed({'team': 9, 'teammates': ['Stephen Curry']}, feed, NOW)
    player = {'shift': 0.0, 'calls': [], 'borrowed': named}
    pundit_minutes.add_position_context(db, {4397886: player}, NOW)
    assert player['borrowed'][0]['teammate'] == 'Stephen Curry'
    assert 'take cites Stephen Curry out, ESPN return 12-12 · C minutes open: Kristaps Porzingis back 01-02' in (
        pundit_minutes.line(player)
    )

    games = [{'minutes': minutes, 'starter': False} for minutes in [12]*10 + [19]*5]
    row = role.classify(games)
    row.update(cause='teammate out', covering=[{'name': 'Stephen Curry', 'return_date': '2026-12-12'}])
    before = role.compact(4397886, row, games, 9)
    role.add_position_context(row, 4397886, PositionAbsences(db, 2027, NOW))
    assert 'C minutes open: Kristaps Porzingis back 01-02' in role.line('Charles Bassey', row)
    assert role.compact(4397886, row, games, 9) == before


def test_bamba_shows_both_centers_using_only_the_injury_feed_known_at_the_time():
    db, feed = evidence()
    prior = {pid: report for pid, report in feed.items() if pid != 4397077}
    past = NOW - timedelta(minutes=10)
    db.execute('UPDATE pickup_role_cache SET fetched_at=?', (past.isoformat(),))
    db.execute('INSERT INTO injury_feed_snapshots VALUES(?,?)', (past.isoformat(), json.dumps({'players': prior})))
    assert PositionAbsences(db, 2027, past).line(4277919) == 'C minutes open: Jaren Jackson Jr. back 12-14'
    assert PositionAbsences(db, 2027, NOW).line(4277919) == (
        'C minutes open: Jaxson Hayes back 11-23, Jaren Jackson Jr. back 12-14'
    )
