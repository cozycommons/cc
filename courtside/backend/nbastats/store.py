"""Append-only private SQLite for research data. Rows are never updated or deleted."""
from __future__ import annotations

import json
import os
import sqlite3
import zlib
from pathlib import Path

SCHEMA = '''
CREATE TABLE IF NOT EXISTS raw (source TEXT, key TEXT, endpoint TEXT, fetched_at TEXT, body BLOB,
    PRIMARY KEY(source,key,endpoint));
CREATE TABLE IF NOT EXISTS pulls (source TEXT, key TEXT, endpoint TEXT, rows INTEGER, finished_at TEXT,
    PRIMARY KEY(source,key,endpoint));
CREATE TABLE IF NOT EXISTS errors (seq INTEGER PRIMARY KEY, source TEXT, key TEXT, endpoint TEXT, at TEXT, error TEXT);
CREATE TABLE IF NOT EXISTS games (event_id TEXT PRIMARY KEY, slate_date TEXT, start TEXT, season_type INTEGER,
    home_id TEXT, away_id TEXT, home_abbr TEXT, away_abbr TEXT, home_score INTEGER, away_score INTEGER);
CREATE TABLE IF NOT EXISTS espn_shots (event_id TEXT, play_id TEXT, sequence INTEGER, period INTEGER, clock TEXT,
    team_id TEXT, shooter_id TEXT, assist_id TEXT, blocker_id TEXT, type_id INTEGER, type_text TEXT, made INTEGER,
    points_attempted INTEGER, score_value INTEGER, free_throw INTEGER, x REAL, y REAL, wallclock TEXT,
    PRIMARY KEY(event_id,play_id));
CREATE TABLE IF NOT EXISTS lines (event_id TEXT, provider_id TEXT, provider TEXT, phase TEXT, captured_at TEXT,
    start TEXT, state TEXT, spread REAL, total REAL, home_ml INTEGER, away_ml INTEGER, home_spread_odds INTEGER,
    away_spread_odds INTEGER, over_odds INTEGER, under_odds INTEGER, open_spread REAL, open_total REAL,
    open_home_ml INTEGER, open_away_ml INTEGER, PRIMARY KEY(event_id,provider_id,phase,captured_at));
CREATE TABLE IF NOT EXISTS nba_player_games (GAME_ID TEXT, PLAYER_ID INTEGER, SEASON_ID TEXT, PLAYER_NAME TEXT,
    TEAM_ID INTEGER, TEAM_ABBREVIATION TEXT, GAME_DATE TEXT, MATCHUP TEXT, WL TEXT, MIN REAL, FGM INTEGER,
    FGA INTEGER, FG3M INTEGER, FG3A INTEGER, FTM INTEGER, FTA INTEGER, OREB INTEGER, DREB INTEGER, REB INTEGER,
    AST INTEGER, STL INTEGER, BLK INTEGER, TOV INTEGER, PF INTEGER, PTS INTEGER, PLUS_MINUS REAL,
    PRIMARY KEY(GAME_ID,PLAYER_ID));
CREATE TABLE IF NOT EXISTS nba_shots (GAME_ID TEXT, GAME_EVENT_ID INTEGER, PLAYER_ID INTEGER, TEAM_ID INTEGER,
    GAME_DATE TEXT, PERIOD INTEGER, MINUTES_REMAINING INTEGER, SECONDS_REMAINING INTEGER, ACTION_TYPE TEXT,
    SHOT_TYPE TEXT, SHOT_ZONE_BASIC TEXT, SHOT_ZONE_AREA TEXT, SHOT_ZONE_RANGE TEXT, SHOT_DISTANCE INTEGER,
    LOC_X INTEGER, LOC_Y INTEGER, SHOT_MADE_FLAG INTEGER, PRIMARY KEY(GAME_ID,GAME_EVENT_ID));
CREATE TABLE IF NOT EXISTS props (event_id TEXT, provider_id TEXT, athlete_id TEXT, type_id TEXT, type_name TEXT,
    target REAL, side_index INTEGER, odds INTEGER, open_target REAL, open_odds INTEGER, last_updated TEXT,
    phase TEXT, captured_at TEXT,
    PRIMARY KEY(event_id,provider_id,athlete_id,type_id,target,side_index,captured_at));
CREATE TABLE IF NOT EXISTS nba_player_day (game_date TEXT, measure TEXT, player_id INTEGER, team_id INTEGER,
    stats TEXT, PRIMARY KEY(game_date,measure,player_id));
CREATE TABLE IF NOT EXISTS market_captures (event_id TEXT, captured_at TEXT, start TEXT, slot TEXT,
    lines INTEGER, props TEXT, PRIMARY KEY(event_id,captured_at));
'''
LINE_VALUES = ('spread', 'total', 'home_ml', 'away_ml', 'home_spread_odds', 'away_spread_odds', 'over_odds',
               'under_odds', 'open_spread', 'open_total', 'open_home_ml', 'open_away_ml')


def path():
    root = Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home() / '.local/share/courtside')) / 'nba-stats'
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(root, 0o700)
    return root / 'stats.sqlite3'


def pregame_lines(event_ids, file=None):
    """Latest pregame line per event, read-only; {} when the store does not exist yet.

    Display only (Courtside's eye-test panel). The spread is the home line; callers that
    do not know the home team should show only its size.
    """
    target = Path(file) if file else Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home() / '.local/share/courtside')) / 'nba-stats/stats.sqlite3'
    if not event_ids or not target.is_file():
        return {}
    db = sqlite3.connect(f'file:{target}?mode=ro', uri=True, timeout=5)
    try:
        found = {}
        for event, provider, captured, start, spread, total, open_spread, open_total in db.execute(
                'SELECT event_id,provider,captured_at,start,spread,total,open_spread,open_total FROM lines '
                f"WHERE phase='pregame' AND event_id IN ({','.join('?'*len(event_ids))}) ORDER BY captured_at",
                [str(e) for e in event_ids]):
            found[event] = {'provider': provider, 'captured_at': captured, 'start': start, 'spread': spread,
                            'total': total, 'open_spread': open_spread, 'open_total': open_total}
        return found
    finally:
        db.close()


class StatsStore:
    def __init__(self, file=None):
        self.path = Path(file) if file else path()
        self.db = sqlite3.connect(self.path, timeout=30)
        os.chmod(self.path, 0o600)
        self.db.executescript(SCHEMA)

    def close(self):
        self.db.close()

    def done(self, source, key, endpoint):
        return self.db.execute('SELECT 1 FROM pulls WHERE source=? AND key=? AND endpoint=?',
                               (source, key, endpoint)).fetchone() is not None

    def insert(self, table, rows):
        """INSERT OR IGNORE; returns rows actually added."""
        added = 0
        for row in rows:
            columns = ','.join(row)
            cursor = self.db.execute(f'INSERT OR IGNORE INTO {table}({columns}) VALUES({",".join("?" * len(row))})',
                                     tuple(row.values()))
            added += cursor.rowcount
        return added

    def save(self, source, key, endpoint, payload, fetched_at, tables):
        """One transaction: compressed raw body, parsed rows and the completion mark."""
        with self.db:
            self.db.execute('INSERT OR IGNORE INTO raw VALUES(?,?,?,?,?)', (
                source, key, endpoint, fetched_at,
                zlib.compress(json.dumps(payload, separators=(',', ':')).encode(), 6)))
            added = {table: self.insert(table, rows) for table, rows in tables.items()}
            self.db.execute('INSERT OR IGNORE INTO pulls VALUES(?,?,?,?,?)',
                            (source, key, endpoint, sum(len(r) for r in tables.values()), fetched_at))
        return added

    def error(self, source, key, endpoint, at, message):
        with self.db:
            self.db.execute('INSERT INTO errors(source,key,endpoint,at,error) VALUES(?,?,?,?,?)',
                            (source, key, endpoint, at, message[:300]))

    def add_pregame_lines(self, rows):
        """Keep a new pregame snapshot only when its numbers moved since the last one."""
        added = 0
        with self.db:
            for row in rows:
                last = self.db.execute(
                    f'SELECT {",".join(LINE_VALUES)} FROM lines WHERE event_id=? AND provider_id=? AND phase=? '
                    'ORDER BY captured_at DESC LIMIT 1', (row['event_id'], row['provider_id'], row['phase'])).fetchone()
                if last != tuple(row[k] for k in LINE_VALUES):
                    added += self.insert('lines', [row])
        return added

    def add_pregame_props(self, rows):
        """Keep one event's pregame props snapshot only when any number moved since the last one."""
        def numbers(items):
            return sorted((r['athlete_id'], r['type_id'], r['target'], r['side_index'], r['odds']) for r in items)
        rows = [r for r in rows if r['phase'] == 'pregame']
        if not rows:
            return 0
        with self.db:
            event = rows[0]['event_id']
            last = self.db.execute("SELECT max(captured_at) FROM props WHERE event_id=? AND phase='pregame'",
                                   (event,)).fetchone()[0]
            before = self.db.execute('SELECT athlete_id,type_id,target,side_index,odds FROM props '
                                     "WHERE event_id=? AND phase='pregame' AND captured_at=?", (event, last)).fetchall()
            if numbers(rows) == sorted(before):
                return 0
            return self.insert('props', rows)

    def add_capture(self, record, slot):
        """One pregame market read per event, kept even when no number moved: the open-to-close
        history needs to know a price was checked at that time, not only when it changed."""
        with self.db:
            self.insert('market_captures', [{'event_id': record['event_id'], 'captured_at': record['captured_at'],
                                             'start': record['start'], 'slot': slot,
                                             'lines': int(record['lines']), 'props': record['props']}])

    def captured_slots(self, event_ids):
        if not event_ids:
            return set()
        return set(self.db.execute(
            f"SELECT event_id, slot FROM market_captures WHERE event_id IN ({','.join('?' * len(event_ids))})",
            list(event_ids)).fetchall())

    def counts(self):
        tables = ('games', 'espn_shots', 'lines', 'props', 'nba_player_games', 'nba_shots', 'nba_player_day',
                  'market_captures', 'raw', 'pulls', 'errors')
        return {t: self.db.execute(f'SELECT count(*) FROM {t}').fetchone()[0] for t in tables}
