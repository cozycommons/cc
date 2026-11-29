"""Local state. The HTTP server never exposes accounts, keys, or DB files."""

import json
import logging
import os
import sqlite3
import uuid
from datetime import datetime, timezone
from pathlib import Path

from cryptography.fernet import Fernet


def data_dir():
    path = Path(os.environ.get("COURTSIDE_DATA_DIR", Path.home() / ".local/share/courtside"))
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    path.chmod(0o700)
    return path


class SQLiteStore:
    def __init__(self, path=None, *, read_only=False):
        if read_only:
            from .backtest import read_only_db

            self.path = str(path or Path(os.environ.get("COURTSIDE_DATA_DIR", Path.home() / ".local/share/courtside"))
                            / "courtside.sqlite3")
            self.db = read_only_db(self.path)
            return
        self.path = str(path if path is not None else data_dir() / "courtside.sqlite3")
        self.db = sqlite3.connect(self.path, timeout=30)
        # All store writers, including deployment alerts, wait for short concurrent transactions.
        self.db.execute("PRAGMA busy_timeout=30000")
        if self.path != ":memory:":
            Path(self.path).chmod(0o600)
            # WAL (2026-11-17): in rollback-journal mode a reader's lock made every writer wait,
            # and a waiting writer then blocked all new readers, so jobs died "database is
            # locked" (autopilot's 16:10 run, Sunday's weekly learn, deploy and watchdog checks)
            # and the API hung. In WAL readers and the one writer never block each other;
            # writers still queue on busy_timeout. The mode is persistent; a switch that loses a
            # lock race is retried on the next open. Python's SQLite (3.53) opens a WAL store
            # with `?mode=ro`; Apple's /usr/bin/sqlite3 (3.43) cannot while no writer has it
            # open. Snapshot with Connection.backup, never a bare cp of the main file.
            if self.db.execute("PRAGMA journal_mode").fetchone()[0] != "wal":
                # The one-time switch needs every other connection idle; try briefly, not 30 s.
                self.db.execute("PRAGMA busy_timeout=2000")
                try:
                    self.db.execute("PRAGMA journal_mode=WAL")
                except sqlite3.OperationalError:
                    pass
                self.db.execute("PRAGMA busy_timeout=30000")
            # Truncate the -wal back to 64 MB after checkpoints so one big capture cannot leave
            # a multi-GB log beside the store.
            self.db.execute("PRAGMA journal_size_limit=67108864")
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS swap_events (
                seq INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT NOT NULL
            );
            CREATE TRIGGER IF NOT EXISTS swap_no_update BEFORE UPDATE ON swap_events
                BEGIN SELECT RAISE(ABORT, 'append only'); END;
            CREATE TRIGGER IF NOT EXISTS swap_no_delete BEFORE DELETE ON swap_events
                BEGIN SELECT RAISE(ABORT, 'append only'); END;
            CREATE TABLE IF NOT EXISTS accounts (
                id TEXT PRIMARY KEY, label TEXT NOT NULL,
                league_id INTEGER NOT NULL, season INTEGER NOT NULL,
                cookies BLOB NOT NULL
            );
            CREATE TABLE IF NOT EXISTS runs (
                seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
                account_id TEXT NOT NULL, period INTEGER, payload TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS runs_account_period ON runs(account_id, period, seq);
            CREATE TABLE IF NOT EXISTS snapshots (
                seq INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL,
                kind TEXT NOT NULL, captured_at TEXT NOT NULL, payload TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS heartbeats (
                name TEXT PRIMARY KEY, recorded_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS watchdog_alerts (
                name TEXT PRIMARY KEY, message TEXT NOT NULL, fix TEXT NOT NULL,
                first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, acknowledged_at TEXT
            );
            CREATE TABLE IF NOT EXISTS preferences (key TEXT PRIMARY KEY, payload TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS season_schedules (
                season INTEGER PRIMARY KEY, attempted_at TEXT NOT NULL,
                captured_at TEXT, payload TEXT
            );
            CREATE TABLE IF NOT EXISTS season_baselines (
                account_id TEXT NOT NULL, season INTEGER NOT NULL, matchup_id INTEGER NOT NULL,
                team_id INTEGER NOT NULL, captured_at TEXT NOT NULL, expected REAL NOT NULL,
                PRIMARY KEY(account_id,season,matchup_id,team_id)
            );
            CREATE TABLE IF NOT EXISTS season_private_baselines (
                account_id TEXT NOT NULL, season INTEGER NOT NULL, matchup_id INTEGER NOT NULL,
                team_id INTEGER NOT NULL, captured_at TEXT NOT NULL, expected REAL NOT NULL,
                PRIMARY KEY(account_id,season,matchup_id,team_id)
            );
            CREATE TABLE IF NOT EXISTS season_forecasts (
                account_id TEXT NOT NULL, season INTEGER NOT NULL, captured_at TEXT NOT NULL,
                scoring_date TEXT NOT NULL, mode TEXT NOT NULL, team_id INTEGER NOT NULL,
                playoff_pct REAL NOT NULL, title_pct REAL NOT NULL, expected_wins REAL NOT NULL,
                PRIMARY KEY(account_id,season,scoring_date,mode,team_id)
            );
            CREATE TABLE IF NOT EXISTS simulation_captures (
                account_id TEXT NOT NULL, season INTEGER NOT NULL, matchup_id INTEGER NOT NULL,
                captured_at TEXT NOT NULL, scoring_date TEXT NOT NULL,
                chance REAL NOT NULL, low REAL NOT NULL, high REAL NOT NULL,
                projected_totals TEXT NOT NULL, scores TEXT NOT NULL, version TEXT NOT NULL,
                PRIMARY KEY(account_id, season, matchup_id, captured_at)
            );
            CREATE TABLE IF NOT EXISTS simulation_league_captures (
                account_id TEXT NOT NULL, season INTEGER NOT NULL, matchup_id INTEGER NOT NULL,
                home_id INTEGER NOT NULL, away_id INTEGER NOT NULL, captured_at TEXT NOT NULL,
                chance REAL NOT NULL, low REAL NOT NULL, high REAL NOT NULL,
                projected_totals TEXT NOT NULL, scores TEXT NOT NULL, version TEXT NOT NULL,
                PRIMARY KEY(account_id, season, matchup_id, home_id, captured_at)
            );
            CREATE TABLE IF NOT EXISTS simulation_league_v2_captures (
                account_id TEXT NOT NULL, season INTEGER NOT NULL, matchup_id INTEGER NOT NULL,
                home_id INTEGER NOT NULL, away_id INTEGER NOT NULL, captured_at TEXT NOT NULL,
                chance REAL NOT NULL, projected_totals TEXT NOT NULL, scores TEXT NOT NULL,
                PRIMARY KEY(account_id, season, matchup_id, home_id, captured_at)
            );
        """)
        self.db.commit()
        from .backtest import init_replays
        init_replays(self.db)
        # Version evidence is private storage metadata; display/public response
        # contracts retain their existing bytes.
        for table in ('simulation_captures', 'simulation_league_v2_captures'):
            if 'parameter_version' not in {c[1] for c in self.db.execute(f'PRAGMA table_info({table})')}:
                self.db.execute(f"ALTER TABLE {table} ADD COLUMN parameter_version TEXT NOT NULL DEFAULT 'legacy-unversioned'")
        self.db.commit()
        from .saved_evidence import init_evidence
        init_evidence(self.db)
        from .swings import init_swings
        init_swings(self.db)
        from .autopilot import init_tables
        init_tables(self.db)

    def append_swap(self, event):
        with self.db:
            self.db.execute("INSERT INTO swap_events(payload) VALUES(?)", (json.dumps(event),))

    def list_swaps(self, account_id):
        return [json.loads(row[0]) for row in self.db.execute(
            "SELECT payload FROM swap_events ORDER BY seq")
            if json.loads(row[0]).get("account_id") == account_id]

    def close(self):
        self.db.close()

    def append_run(self, run):
        row = {**run, "id": run.get("id") or str(uuid.uuid4()),
               "created_at": run.get("created_at") or datetime.now(timezone.utc).isoformat()}
        with self.db:
            self.db.execute(
                "INSERT OR IGNORE INTO runs(id,account_id,period,payload) VALUES(?,?,?,?)",
                (row["id"], row["account_id"], row.get("scoring_period_id"), json.dumps(row)),
            )
        return row

    def list_runs(self, account_id, limit=25, scoring_period_id=None):
        if not 1 <= limit <= 200:
            raise ValueError("limit must be between 1 and 200")
        sql, params = "SELECT payload FROM runs WHERE account_id=?", [account_id]
        if scoring_period_id is not None:
            sql += " AND period=?"
            params.append(scoring_period_id)
        rows = self.db.execute(sql + " ORDER BY seq DESC LIMIT ?", [*params, limit])
        result = [json.loads(row[0]) for row in rows]
        return {"runs": result, "count": len(result)}

    def heartbeat(self, name, now=None):
        stamp = (now or datetime.now(timezone.utc)).isoformat()
        with self.db:
            self.db.execute("INSERT INTO heartbeats VALUES(?,?) ON CONFLICT(name) DO UPDATE SET recorded_at=excluded.recorded_at",
                            (name, stamp))
        return {"name": name, "recorded_at": stamp}

    def list_heartbeats(self):
        return [{"name": name, "recorded_at": stamp} for name, stamp in
                self.db.execute("SELECT name,recorded_at FROM heartbeats ORDER BY name")]

    def active_alerts(self):
        return [dict(zip(("name", "message", "fix", "first_seen", "last_seen", "acknowledged_at"), row))
                for row in self.db.execute("SELECT name,message,fix,first_seen,last_seen,acknowledged_at FROM watchdog_alerts ORDER BY name")]

    def reconcile_alerts(self, failures, now, ack=None):
        stamp = now.isoformat()
        with self.db:
            for alert in self.active_alerts():
                if alert["name"] not in failures:
                    self.db.execute("DELETE FROM watchdog_alerts WHERE name=?", (alert["name"],))
            for name, failure in failures.items():
                self.db.execute("""INSERT INTO watchdog_alerts(name,message,fix,first_seen,last_seen)
                    VALUES(?,?,?,?,?) ON CONFLICT(name) DO UPDATE SET
                    message=excluded.message,fix=excluded.fix,last_seen=excluded.last_seen""",
                    (name, failure["message"], failure["fix"], stamp, stamp))
            if ack:
                self.db.execute("UPDATE watchdog_alerts SET acknowledged_at=? WHERE name=?", (stamp, ack))
        return self.active_alerts()

    def save_snapshot(self, account_id, kind, payload):
        with self.db:
            self.db.execute("INSERT INTO snapshots(account_id,kind,captured_at,payload) VALUES(?,?,?,?)",
                            (account_id, kind, datetime.now(timezone.utc).isoformat(), json.dumps(payload)))

    def set_preference(self, key, value):
        with self.db:
            self.db.execute("INSERT INTO preferences VALUES(?,?) ON CONFLICT(key) DO UPDATE SET payload=excluded.payload",
                            (key, json.dumps(value)))

    def get_preference(self, key, default=None):
        row = self.db.execute("SELECT payload FROM preferences WHERE key=?", (key,)).fetchone()
        return json.loads(row[0]) if row else default

    def save_season_forecast(self, account_id, result):
        """Append daily trends; only the latest day's row set may be replaced.

        Older dates are immutable and cannot be backfilled. Intraday updates
        atomically replace that day's set and the latest preference together.
        """
        with self.db:
            latest = self.db.execute("""SELECT scoring_date,MAX(captured_at) FROM season_forecasts
                WHERE account_id=? AND season=? GROUP BY scoring_date ORDER BY scoring_date DESC LIMIT 1""",
                (account_id, result['season'])).fetchone()
            if latest and (result['scoring_date'], result['captured_at']) < latest:
                return self.get_preference(f'season:{account_id}', {})
            self.db.execute('DELETE FROM season_forecasts WHERE account_id=? AND season=? AND scoring_date=?',
                            (account_id, result['season'], result['scoring_date']))
            # Public modes keep their historical names; private-basis rows are prefixed.
            private = result.get('private')
            private = (private.get('modes') if isinstance(private, dict) else None) or {}
            self.db.executemany('INSERT INTO season_forecasts VALUES(?,?,?,?,?,?,?,?,?)',
                [(account_id, result['season'], result['captured_at'], result['scoring_date'], prefix+mode,
                  team['id'], team['playoff_pct'], team['title_pct'], team['expected_wins'])
                 for prefix, modes in (('', result['modes']), ('private:', private))
                 for mode, forecast in modes.items() for team in forecast['teams']])
            self.db.execute("INSERT INTO preferences VALUES(?,?) ON CONFLICT(key) DO UPDATE SET payload=excluded.payload",
                            (f'season:{account_id}', json.dumps(result)))
        return result

    def season_history(self, account_id, season):
        history = {}
        for mode, team_id, day, playoffs, title in self.db.execute("""SELECT mode,team_id,scoring_date,playoff_pct,title_pct
            FROM season_forecasts WHERE account_id=? AND season=? ORDER BY scoring_date""", (account_id, season)):
            history.setdefault(mode, {}).setdefault(str(team_id), []).append(
                {'date': day, 'playoff_pct': playoffs, 'title_pct': title})
        return history

    def append_simulation_capture(self, account_id, result):
        from .backtest import archive
        from .learned import version as parameter_version
        archive(self.db, account_id, result)
        if result.get("version") == "scenario-v2":
            from .swings import after_capture
            try:
                after_capture(self.db, account_id, result)
            except Exception as exc:  # Attribution must never block a forecast; backfill recovers it.
                logging.getLogger(__name__).warning('Swing attribution unavailable: %s', type(exc).__name__)
        day = result['days'][-1]
        totals, scores = [day['ours'], day['theirs']], result['scores']
        with self.db:
            previous = self.db.execute("""SELECT chance,projected_totals,scores FROM simulation_captures
                WHERE account_id=? AND season=? AND matchup_id=? ORDER BY captured_at DESC LIMIT 1""",
                (account_id, result['season'], result['matchup_id'])).fetchone()
            if previous and (previous[0], json.loads(previous[1]), json.loads(previous[2])) == (day['chance'], totals, scores):
                return
            self.db.execute("""INSERT OR IGNORE INTO simulation_captures
                (account_id,season,matchup_id,captured_at,scoring_date,chance,low,high,projected_totals,scores,version,parameter_version)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""",
                (account_id, result['season'], result['matchup_id'], result['captured_at'], result['date'],
                 day['chance'], day['low'], day['high'], json.dumps(totals), json.dumps(scores), result['version'], parameter_version()))

    def list_simulation_captures(self, account_id, season, matchup_id):
        rows = self.db.execute("""SELECT captured_at,scoring_date,chance,low,high,projected_totals,scores,version
            FROM simulation_captures WHERE account_id=? AND season=? AND matchup_id=? ORDER BY captured_at""",
            (account_id, season, matchup_id))
        return [{'captured_at': captured, 'scoring_date': day, 'chance': chance, 'low': low, 'high': high,
                 'projected_totals': json.loads(totals), 'scores': json.loads(scores), 'version': version}
                for captured, day, chance, low, high, totals, scores, version in rows]

    def append_simulation_league_captures(self, account_id, result):
        with self.db:
            for entry in result.get('league', []):
                if entry.get('error'):
                    continue
                home, away = entry['home']['id'], entry['away']['id']
                previous = self.db.execute("""SELECT chance,projected_totals,scores FROM simulation_league_captures
                    WHERE account_id=? AND season=? AND matchup_id=? AND home_id=? AND away_id=?
                    ORDER BY captured_at DESC LIMIT 1""",
                    (account_id, result['season'], result['matchup_id'], home, away)).fetchone()
                if previous and (previous[0], json.loads(previous[1]), json.loads(previous[2])) == (
                        entry['chance'], entry['projected_totals'], entry['scores']):
                    continue
                self.db.execute("""INSERT OR IGNORE INTO simulation_league_captures
                    (account_id,season,matchup_id,home_id,away_id,captured_at,chance,low,high,projected_totals,scores,version)
                    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (account_id, result['season'], result['matchup_id'], home, away, result['captured_at'],
                     entry['chance'], entry['low'], entry['high'], json.dumps(entry['projected_totals']),
                     json.dumps(entry['scores']), result.get('public_basis_version', result['version'])))

    def list_simulation_league_captures(self, account_id, season, matchup_id):
        rows = self.db.execute("""SELECT home_id,away_id,captured_at,chance,low,high,projected_totals,scores
            FROM simulation_league_captures WHERE account_id=? AND season=? AND matchup_id=? ORDER BY captured_at""",
            (account_id, season, matchup_id))
        result = {}
        for home, away, captured, chance, low, high, totals, scores in rows:
            result.setdefault(f'{home}-{away}', []).append({'captured_at': captured, 'chance': chance,
                'low': low, 'high': high, 'projected_totals': json.loads(totals), 'scores': json.loads(scores)})
        return result

    def append_simulation_league_v2_captures(self, account_id, result):
        """Private league v2 odds; publishing reads only simulation_league_captures."""
        from .learned import version as parameter_version
        with self.db:
            for entry in result.get('league', []):
                v2 = entry.get('v2')
                if not v2:
                    continue
                home, away = entry['home']['id'], entry['away']['id']
                previous = self.db.execute("""SELECT chance,projected_totals,scores FROM simulation_league_v2_captures
                    WHERE account_id=? AND season=? AND matchup_id=? AND home_id=? AND away_id=?
                    ORDER BY captured_at DESC LIMIT 1""",
                    (account_id, result['season'], result['matchup_id'], home, away)).fetchone()
                if previous and (previous[0], json.loads(previous[1]), json.loads(previous[2])) == (
                        v2['chance'], v2['projected_totals'], entry['scores']):
                    continue
                self.db.execute("""INSERT OR IGNORE INTO simulation_league_v2_captures
                    (account_id,season,matchup_id,home_id,away_id,captured_at,chance,projected_totals,scores,parameter_version)
                    VALUES(?,?,?,?,?,?,?,?,?,?)""",
                    (account_id, result['season'], result['matchup_id'], home, away, result['captured_at'],
                     v2['chance'], json.dumps(v2['projected_totals']), json.dumps(entry['scores']), parameter_version()))

    def list_simulation_league_v2_captures(self, account_id, season, matchup_id):
        rows = self.db.execute("""SELECT home_id,away_id,captured_at,chance,projected_totals,scores
            FROM simulation_league_v2_captures WHERE account_id=? AND season=? AND matchup_id=? ORDER BY captured_at""",
            (account_id, season, matchup_id))
        result = {}
        for home, away, captured, chance, totals, scores in rows:
            result.setdefault(f'{home}-{away}', []).append({'captured_at': captured, 'chance': chance,
                'projected_totals': json.loads(totals), 'scores': json.loads(scores)})
        return result

    def _cipher(self):
        key = data_dir() / "credentials.key"
        try:
            fd = os.open(key, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            pass
        else:
            with os.fdopen(fd, "wb") as handle:
                handle.write(Fernet.generate_key())
        key.chmod(0o600)
        return Fernet(key.read_bytes().strip())

    def save_account(self, account):
        encrypted = self._cipher().encrypt(json.dumps(
            {key: account[key] for key in ("espn_s2", "swid")}
        ).encode())
        with self.db:
            self.db.execute("""INSERT INTO accounts VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
                label=excluded.label,league_id=excluded.league_id,season=excluded.season,cookies=excluded.cookies""",
                (account["id"], account.get("label", "ESPN"), account["league_id"], account["season"], encrypted))

    def save_publish_token(self, token):
        if token is None:
            with self.db:
                self.db.execute("DELETE FROM preferences WHERE key='publish_token'")
            return
        if not token or any(not 33 <= ord(char) <= 126 for char in token):
            raise ValueError("Publish token must contain only visible ASCII characters")
        self.set_preference("publish_token", self._cipher().encrypt(token.encode()).decode())

    def get_publish_token(self):
        encrypted = self.get_preference("publish_token")
        return self._cipher().decrypt(encrypted.encode()).decode() if encrypted else None

    def get_account(self, account_id=None):
        if account_id:
            row = self.db.execute("SELECT * FROM accounts WHERE id=?", (account_id,)).fetchone()
        else:
            rows = self.db.execute("SELECT * FROM accounts").fetchall()
            if len(rows) > 1:
                raise ValueError("Choose an account with --account")
            row = rows[0] if rows else None
        if row is None:
            raise ValueError("No local ESPN account. Run courtside connect or import-local first.")
        return {"id": row[0], "label": row[1], "league_id": row[2], "season": row[3],
                **json.loads(self._cipher().decrypt(row[4]))}

    def status(self):
        return {"storage": "sqlite", "accounts": self.db.execute("SELECT count(*) FROM accounts").fetchone()[0],
                "runs": self.db.execute("SELECT count(*) FROM runs").fetchone()[0],
                "snapshots": self.db.execute("SELECT count(*) FROM snapshots").fetchone()[0],
                "publish_token": self.get_preference("publish_token") is not None}
