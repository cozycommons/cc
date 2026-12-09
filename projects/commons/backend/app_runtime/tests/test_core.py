import sqlite3

import pytest

from app_runtime.core import Store, allowed, hostname, route_for_host, slug


@pytest.mark.parametrize(
    "name",
    [
        "admin",
        "api",
        "auth",
        "chat",
        "www",
        "default",
        "a--b",
        "../app",
        "x\n}",
        "with.dot",
        "-start",
        "end-",
        "UPPER",
        "a" * 31,
    ],
)
def test_reject_reserved_and_config_injection(name):
    with pytest.raises(ValueError):
        slug(name)


def test_hosts_cannot_collide():
    assert hostname("trip", "default") == "trip.localhost"
    assert hostname("trip", "map") == "trip--map.localhost"
    assert len(hostname("a" * 30, "b" * 30).split(".")[0]) <= 63


def test_member_permissions():
    app = {
        "name": "trip",
        "members": {"alice": "owner", "bob": "contributor", "eve": "viewer"},
    }
    assert allowed(app, "bob", "contributor")
    assert not allowed(app, "bob", "owner")
    assert not allowed(app, "eve", "contributor")
    assert not allowed(app, "stranger")


def test_registry_survives_reopen(tmp_path):
    path = tmp_path / "db.sqlite3"
    Store(path).put({"name": "trip", "members": {"alice": "owner"}})
    assert Store(path).get("trip")["members"] == {"alice": "owner"}


def test_store_only_creates_apps_table_and_preserves_existing_tables(tmp_path):
    path = tmp_path / "registry.sqlite3"
    Store(path).db.close()
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall() == [("apps",)]
        db.execute("CREATE TABLE jobs (body TEXT NOT NULL)")
        db.execute("INSERT INTO jobs VALUES ('historical job')")
    store = Store(path)
    store.put({"name": "trip", "members": {}})
    assert store.db.execute("SELECT body FROM jobs").fetchall() == [("historical job",)]


def test_route_lookup_only_matches_canonical_published_hosts(tmp_path):
    from app_runtime.settings import Settings

    store = Store(tmp_path / "registry.sqlite3")
    record = {"name": "trip", "routes": {"default": {"public": False}, "map": {"public": True}}}
    store.put(record)
    settings = Settings()
    assert route_for_host(store, "trip.localhost", settings) == (record, record["routes"]["default"])
    assert route_for_host(store, "trip--map.localhost", settings) == (record, record["routes"]["map"])
    for host in ("trip--default.localhost", "trip--missing.localhost", "trip.localhost:8090",
                 "trip.localhost.example.test", "trip.evil.localhost", "TRIP.localhost", "apps.localhost"):
        assert route_for_host(store, host, settings) is None
