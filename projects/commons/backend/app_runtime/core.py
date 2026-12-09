"""Persistent app registry and route authorization."""

import hashlib
import json
import re
import sqlite3
import threading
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


class Store:
    def __init__(self, path: Path):
        self.lock = threading.RLock()
        self._app_locks = {}
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.execute(
            "CREATE TABLE IF NOT EXISTS apps (name TEXT PRIMARY KEY, body TEXT NOT NULL)"
        )
        self.db.commit()

    def app_lock(self, name):
        with self.lock:
            return self._app_locks.setdefault(name, threading.RLock())

    def all(self):
        with self.lock:
            return [json.loads(row[0]) for row in self.db.execute("SELECT body FROM apps ORDER BY name")]

    def get(self, name):
        with self.lock:
            row = self.db.execute("SELECT body FROM apps WHERE name = ?", (name,)).fetchone()
            return json.loads(row[0]) if row else None

    def put(self, record):
        self.put_apps((record,))

    def put_apps(self, records):
        with self.lock, self.db:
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
