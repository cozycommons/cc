"""Performance reports as the API's own database role, with no rights but those the migrations grant.

Needs the disposable database of tests/migration_harness.py. Never connects to hosted data.
"""
from uuid import uuid4

import psycopg
import pytest
from psycopg import sql
from psycopg.types.json import Jsonb

from arcade import performance
from tests.migration_harness import migration_database  # noqa: F401

USER, MATCH = str(uuid4()), uuid4()


class ServiceRole:
    """The two calls the reports make, as the SQL PostgREST runs for them. Neither asks for the rows back."""

    def __init__(self, connection):
        self.connection = connection

    def table(self, name):
        self.name = sql.Identifier("public", name)
        return self

    def upsert(self, row, on_conflict, returning):
        assert returning == "minimal"
        columns = [sql.Identifier(key) for key in row]
        self.values = [Jsonb(value) if isinstance(value, dict) else value for value in row.values()]
        self.statement = sql.SQL("INSERT INTO {} ({}) VALUES ({}) ON CONFLICT ({}) DO UPDATE SET {}").format(
            self.name, sql.SQL(",").join(columns), sql.SQL(",").join(sql.Placeholder() * len(columns)), sql.Identifier(on_conflict),
            sql.SQL(",").join(sql.SQL("{0}=EXCLUDED.{0}").format(column) for column in columns))
        return self

    def delete(self, returning):
        assert returning == "minimal"
        self.values, self.statement = [], sql.SQL("DELETE FROM {} WHERE true").format(self.name)
        return self

    def _where(self, column, operator, value):
        self.values.append(value)
        self.statement += sql.SQL(" AND {} {} %s").format(sql.Identifier(column), sql.SQL(operator))
        return self

    def eq(self, column, value):
        return self._where(column, "=", value)

    def in_(self, column, values):
        self.values.append(values)
        self.statement += sql.SQL(" AND {} = ANY (%s)").format(sql.Identifier(column))
        return self

    def lt(self, column, value):
        return self._where(column, "<", value)

    def execute(self):
        self.connection.execute(self.statement, self.values)


def report(ended):
    return performance.Report(game="mw2", map="mp_dome", ended=ended, summary={"avgFps": 59.8})


@pytest.fixture
def service_role(migration_database, monkeypatch):  # noqa: F811
    # Supabase would give the role every right on new tables; a plain database does not.
    migration_database.sql("ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE SELECT,INSERT,UPDATE,DELETE ON TABLES FROM service_role;")
    migration_database.release()
    monkeypatch.setattr(performance, "_purged_at", None)
    with psycopg.connect(migration_database.url, autocommit=True) as owner, psycopg.connect(migration_database.url, autocommit=True) as connection:
        connection.execute("SET ROLE service_role")
        yield owner, ServiceRole(connection)


def test_the_api_role_can_save_replace_and_purge_reports(service_role):
    owner, client = service_role
    rows = lambda: owner.execute(  # noqa: E731
        "SELECT app,event_name,metadata->>'ended' FROM public.analytics_events ORDER BY id").fetchall()
    performance.store(client, USER, MATCH, report("closed"), "a" * 64)
    assert rows() == [("arcade", "arcade.performance", "closed")]
    performance.store(client, USER, MATCH, report("match"), "a" * 64)
    assert rows() == [("arcade", "arcade.performance", "match")]
    performance.store_load(client, USER, performance.LoadReport(launch_id=uuid4(), game="hill-bike", outcome="painted"))
    owner.execute("UPDATE public.analytics_events SET created_at=now()-interval '31 days'")
    performance.store_load(client, USER, performance.LoadReport(launch_id=uuid4(), game="hill-bike", outcome="stuck"))
    owner.execute("INSERT INTO public.analytics_events(app,event_type,event_name,path,created_at) VALUES ('dice','activity','dice.old','/dice',now()-interval '31 days')")
    performance.purge(client)
    assert rows() == [("arcade", "arcade.load", None), ("dice", "dice.old", None)], "only old reports go, of both kinds"
