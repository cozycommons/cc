"""Persistent app registry and route authorization."""

import hashlib
import json
import re
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path

RESERVED_HOSTS = {
    "admin",
    "apps",
    "api",
    "auth",
    "chat",
    "www",
    "mail",
    "smtp",
    "ftp",
    "proxy",
    "status",
    "static",
    "assets",
    "mcp",
    "localhost",
    "default",
}
ROLES = {"member": 1, "contributor": 2, "owner": 3}


def slug(value: str) -> str:
    if (
        not re.fullmatch(r"[a-z][a-z0-9-]{0,29}", value)
        or value.endswith("-")
        or "--" in value
        or value in RESERVED_HOSTS
    ):
        raise ValueError(
            "Use 1–30 lowercase letters/digits/hyphens, starting with a letter; platform names and -- are reserved"
        )
    return value


def service_name(value: str) -> str:
    return value if value == "default" else slug(value)


def hostname(app: str, service: str, settings=None) -> str:
    slug(app)
    service_name(service)
    return app + ("" if service == "default" else "--" + service) + "." + (settings.domain if settings else "localhost")


def digest(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


class Database:
    tables: tuple[str, ...] = ()

    def __init__(self, path: Path):
        self.lock = threading.RLock()
        self.db = sqlite3.connect(path, isolation_level=None, check_same_thread=False)
        self.db.execute("PRAGMA busy_timeout=5000")
        self._enable_wal()
        with self.write_transaction():
            for table in self.tables:
                self.db.execute(table)

    def _enable_wal(self):
        deadline = time.monotonic() + 5
        while True:
            try:
                self.db.execute("PRAGMA journal_mode=WAL").fetchone()
                return
            except sqlite3.OperationalError as exc:
                if exc.sqlite_errorcode != sqlite3.SQLITE_BUSY or time.monotonic() >= deadline:
                    raise
                time.sleep(0.01)

    @contextmanager
    def write_transaction(self):
        with self.lock:
            if self.db.in_transaction:
                yield
                return
            self.db.execute("BEGIN IMMEDIATE")
            try:
                yield
                self.db.commit()
            except BaseException:
                self.db.rollback()
                raise


class Store(Database):
    tables = ("CREATE TABLE IF NOT EXISTS apps (name TEXT PRIMARY KEY, body TEXT NOT NULL)",)

    def all(self, *, include_archived=False):
        with self.lock:
            records = (json.loads(row[0]) for row in self.db.execute("SELECT body FROM apps ORDER BY name"))
            return [record for record in records if include_archived or "archived_at" not in record]

    def get(self, name, *, include_archived=False):
        with self.lock:
            row = self.db.execute("SELECT body FROM apps WHERE name = ?", (name,)).fetchone()
            if row:
                record = json.loads(row[0])
                if include_archived or "archived_at" not in record:
                    return record
            return None

    def put(self, record):
        self.put_apps((record,))

    def put_apps(self, records):
        with self.write_transaction():
            self.db.executemany(
                "INSERT INTO apps (name, body) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET body = excluded.body",
                ((record["name"], json.dumps(record)) for record in records),
            )


def canonical_role(role):
    return "member" if role == "viewer" else role


def role_for(record, identity):
    return canonical_role(record.get("members", {}).get(identity))


def allowed(record, identity, required="member"):
    return ROLES.get(role_for(record, identity), 0) >= ROLES[required]


def in_maintenance(record):
    return record.get("maintenance") is True or record.get("status") == "maintenance"


def route_for_host(store, host, settings):
    suffix = "." + settings.domain
    if not host.endswith(suffix):
        return None
    label = host[:-len(suffix)]
    name, separator, service = label.partition("--")
    try:
        if host != hostname(name, service if separator else "default", settings):
            return None
    except ValueError:
        return None
    record = store.get(name)
    route = record and record.get("routes", {}).get(service if separator else "default")
    return (record, route) if route else None
