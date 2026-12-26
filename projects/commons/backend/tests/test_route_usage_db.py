"""Route usage SQL boundary in a disposable loopback database.

Run with RUN_ANALYTICS_DB_TESTS=1. Never loads dotenv or connects to hosted data.
"""
import json
import os
from datetime import datetime, time, timedelta, timezone
from pathlib import Path
from uuid import uuid4

import pytest

pytestmark = pytest.mark.skipif(os.getenv('RUN_ANALYTICS_DB_TESTS') != '1', reason='Explicit loopback database test opt-in')

MIGRATIONS = Path(__file__).resolve().parents[1] / 'migrations'
CI = os.getenv('GITHUB_ACTIONS') == 'true'
HOST = 'localhost:5432' if CI else '127.0.0.1:54322'
ADMIN_URL = f'postgresql://postgres:postgres@{HOST}/' + ('dummi_test' if CI else 'postgres')
NAMED = str(uuid4())
TODAY = datetime.now(timezone.utc).date()
RECENT = (TODAY - timedelta(days=5)).isoformat()
EARLIER = (TODAY - timedelta(days=20)).isoformat()
EXPIRED = (TODAY - timedelta(days=500)).isoformat()
ANONYMOUS = str(uuid4())
OLD_TESTER = str(uuid4())


@pytest.fixture(scope='module')
def database():
    import psycopg
    from psycopg import sql
    database = 'cc_route_usage_qa_' + uuid4().hex[:10]
    password = uuid4().hex
    admin = psycopg.connect(ADMIN_URL, autocommit=True)
    reader_role = 'commons_analytics_reader.qa_' + uuid4().hex[:10]
    existed = admin.execute("SELECT 1 FROM pg_roles WHERE rolname='commons_analytics_reader'").fetchone()
    admin.execute(sql.SQL('CREATE DATABASE {}').format(sql.Identifier(database)))
    url = f'postgresql://postgres:postgres@{HOST}/{database}'
    try:
        with psycopg.connect(url, autocommit=True) as conn:
            conn.execute('CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY, raw_user_meta_data jsonb, created_at timestamptz, last_sign_in_at timestamptz, is_anonymous boolean)')
            conn.execute("INSERT INTO auth.users(id, raw_user_meta_data, is_anonymous) VALUES (%s, '{\"full_name\":\"Synthetic Named\"}', false), (%s, '{}', true)", (NAMED, ANONYMOUS))
            conn.execute('CREATE TABLE public.dice_schema_migrations(version integer PRIMARY KEY); INSERT INTO public.dice_schema_migrations VALUES (118); GRANT SELECT ON public.dice_schema_migrations TO service_role')
            conn.execute("CREATE FUNCTION public.dice_release_readiness() RETURNS boolean LANGUAGE sql AS 'SELECT true'")
            conn.execute('GRANT USAGE ON SCHEMA public TO service_role')
            for migration in ('0020_analytics_events.sql', '0035_analytics_events_context.sql', '0083_analytics_workspace.sql', '0118_analytics_route_usage.sql'):
                conn.execute((MIGRATIONS / migration).read_text())
            conn.execute('CREATE TABLE public.commons_test_accounts(test_user_id uuid PRIMARY KEY); GRANT INSERT, DELETE ON public.commons_test_accounts TO service_role')
            conn.execute('INSERT INTO public.commons_test_accounts VALUES (%s)', (OLD_TESTER,))
            conn.execute('INSERT INTO public.dice_schema_migrations VALUES (126)')
            with conn.transaction():
                conn.execute((MIGRATIONS / '0126_analytics_agents.sql').read_text())
            conn.execute(sql.SQL('CREATE ROLE {} LOGIN IN ROLE commons_analytics_reader PASSWORD {}').format(sql.Identifier(reader_role), sql.Literal(password)))
        yield url, f'postgresql://{reader_role}:{password}@{HOST}/{database}'
    finally:
        admin.execute(sql.SQL('DROP DATABASE {} WITH (FORCE)').format(sql.Identifier(database)))
        admin.execute(sql.SQL('DROP ROLE IF EXISTS {}').format(sql.Identifier(reader_role)))
        if not existed:
            admin.execute('DROP ROLE commons_analytics_reader')
        admin.close()


def usage(day, route, status_class, calls, project='dice', surface='http', method='GET'):
    return {'day': day, 'surface': surface, 'route': route, 'method': method, 'status_class': status_class,
            'project': project, 'calls': calls, 'last_called_at': f'{day}T12:00:00+00:00'}


def user(day, route, user_id, calls, project='dice'):
    return {'day': day, 'surface': 'http', 'route': route, 'method': 'GET', 'user_id': user_id,
            'project': project, 'calls': calls, 'last_called_at': f'{day}T12:00:00+00:00'}


def record(conn, rows, users=()):
    conn.execute('SET ROLE service_role')
    conn.execute('SELECT public.analytics_record_route_usage(%s::jsonb, %s::jsonb)', (json.dumps(rows), json.dumps(list(users))))
    conn.execute('RESET ROLE')


def test_flushes_increment_and_reader_sees_usage_users_and_unused_routes(database, monkeypatch):
    import psycopg
    from admin.query import execute_query
    writer, reader = database
    monkeypatch.setenv('ANALYTICS_DATABASE_URL', reader)
    routes = [{'surface': 'http', 'route': '/dice/me', 'method': 'GET', 'project': 'dice'},
              {'surface': 'http', 'route': '/dice/games', 'method': 'POST', 'project': 'dice'},
              {'surface': 'mcp', 'route': 'list_games', 'method': 'call', 'project': 'dice'}]
    with psycopg.connect(writer, autocommit=True) as conn:
        conn.execute('SET ROLE service_role')
        conn.execute('SELECT public.analytics_register_routes(%s::jsonb)', (json.dumps(routes),))
        conn.execute('SELECT public.analytics_register_routes(%s::jsonb)', (json.dumps(routes),))
        conn.execute('RESET ROLE')
        record(conn, [usage(RECENT, '/dice/me', 2, 3), usage(RECENT, '/dice/me', 5, 1)],
               [user(RECENT, '/dice/me', NAMED, 2), user(RECENT, '/dice/me', ANONYMOUS, 1)])
        record(conn, [usage(RECENT, '/dice/me', 2, 4)], [user(RECENT, '/dice/me', NAMED, 1)])
        record(conn, [usage(EARLIER, '/dice/games', 2, 1, method='POST')], [user(EXPIRED, '/dice/me', NAMED, 1)])
        assert conn.execute('SELECT calls FROM public.analytics_route_usage_daily WHERE route = %s AND status_class = 2', ('/dice/me',)).fetchone() == (7,)
        assert conn.execute('SELECT count(*) FROM public.analytics_route_inventory').fetchone() == (3,)
        assert conn.execute('SELECT count(*) FROM public.analytics_route_users_daily WHERE day = %s', (EXPIRED,)).fetchone() == (0,)
        conn.execute('SET ROLE service_role')
        assert conn.execute('SELECT public.analytics_route_usage_readiness()').fetchone() == (True,)
        assert conn.execute('SELECT public.dice_release_readiness()').fetchone() == (True,)
        conn.execute('RESET ROLE')
        queries = dict(conn.execute("SELECT title, sql FROM public.analytics_saved_queries WHERE title IN ('Route usage', 'Unused routes', 'Route users')").fetchall())

    start = datetime.combine(TODAY - timedelta(days=10), time(), timezone.utc)
    end = datetime.combine(TODAY, time(), timezone.utc)
    rows = execute_query(queries['Route usage'], start, end, 'dice')['rows']
    assert [(r['route'], r['calls'], r['users'], r['server_errors']) for r in rows] == [('/dice/me', 8, 2, 1)]
    unused = execute_query(queries['Unused routes'], start, end, None)['rows']
    assert [(r['surface'], r['route'], r['last_called_at'] is None) for r in unused] == [
        ('http', '/dice/games', False), ('mcp', 'list_games', True)]
    people = execute_query(queries['Route users'], start, end, None)['rows']
    assert {(r['person'], r['calls']) for r in people} == {('Synthetic Named', 3), (ANONYMOUS, 1)}

    with psycopg.connect(reader) as conn:
        for statement in ('SELECT * FROM public.analytics_route_usage_daily', 'SELECT * FROM public.analytics_route_users_daily',
                          "SELECT public.analytics_record_route_usage('[]', '[]')"):
            with pytest.raises(psycopg.Error):
                conn.execute(statement)
            conn.rollback()


def test_browser_roles_cannot_write_or_read_telemetry(database):
    import psycopg
    writer, _ = database
    with psycopg.connect(writer) as conn:
        for role in ('anon', 'authenticated'):
            for statement in ("SELECT public.analytics_record_route_usage('[]', '[]')", 'SELECT * FROM public.analytics_route_inventory',
                              'SELECT * FROM analytics.route_usage'):
                conn.execute(f'SET ROLE {role}')
                with pytest.raises(psycopg.Error):
                    conn.execute(statement)
                conn.rollback()


def test_usage_page_separates_agent_visits_and_calls(database, monkeypatch):
    import psycopg
    from admin.query import execute_query
    from tests.test_admin_analytics import usage_page_queries
    writer, reader = database
    monkeypatch.setenv('ANALYTICS_DATABASE_URL', reader)
    tester, day = str(uuid4()), (TODAY - timedelta(days=60)).isoformat()
    with psycopg.connect(writer, autocommit=True) as conn:
        conn.execute('INSERT INTO public.commons_test_accounts VALUES (%s)', (tester,))
        record(conn, [], [user(day, '/a', NAMED, 2), user(day, '/a', tester, 3),
                          {**user(day, 'tool', NAMED, 5), 'surface': 'mcp', 'method': 'call'}])
        for session, uid, metadata in (('person', None, None), ('person', NAMED, None), ('signed-out', None, '{}'),
                                       ('tester', None, None), ('tester', tester, None), ('robot', None, '{"automated":true}'),
                                       (None, NAMED, None)):
            conn.execute(
                "INSERT INTO public.analytics_events(app,event_type,path,event_id,schema_version,session_id,user_id,identity_status,metadata,created_at)"
                " VALUES ('dice','pageview','/dice',%s,1,%s,%s,%s,%s,%s)",
                (str(uuid4()), session, uid, 'verified' if uid else 'anonymous', metadata, f'{day}T12:00:00+00:00'))

    start = datetime.combine(TODAY - timedelta(days=61), time(), timezone.utc)
    shown = {name: execute_query(sql, start, start + timedelta(days=2), None)['rows'] for name, sql in usage_page_queries().items()}
    assert {row['project']: (row['visits'], row['people']) for row in shown['apps']} == {
        'all': (2, 1), 'dice': (2, 1), 'agents': (2, 0)}
    assert [row['visits'] for row in shown['days']] == [0, 2]
    assert [(row['id'], row['name']) for row in shown['people']] == [(NAMED, 'Synthetic Named')]
    assert {(row['id'], row['surface'], row['calls']) for row in shown['agents']} == {(NAMED, 'mcp', 5), (tester, 'http', 3)}


def test_agents_stay_apart_from_people_even_after_a_test_account_is_deleted(database, monkeypatch):
    import psycopg
    from admin.query import execute_query
    writer, reader = database
    monkeypatch.setenv('ANALYTICS_DATABASE_URL', reader)
    new_tester, project = str(uuid4()), 'actors'
    with psycopg.connect(writer, autocommit=True) as conn:
        conn.execute('SET ROLE service_role')
        conn.execute('INSERT INTO public.commons_test_accounts VALUES (%s)', (new_tester,))
        conn.execute('DELETE FROM public.commons_test_accounts')
        conn.execute('RESET ROLE')
        record(conn, [], [user(RECENT, '/a', NAMED, 1, project), user(RECENT, '/a', OLD_TESTER, 1, project),
                          user(RECENT, '/a', new_tester, 1, project),
                          {**user(RECENT, 'tool', NAMED, 1, project), 'surface': 'mcp', 'method': 'call'}])
        for name, uid, metadata in (('person', NAMED, None), ('signed_out', None, '{"mode":"x"}'),
                                    ('tester', new_tester, '{}'), ('automated', None, '{"automated":true}')):
            conn.execute(
                "INSERT INTO public.analytics_events(app,event_type,event_name,path,event_id,schema_version,user_id,metadata,created_at)"
                " VALUES (%s,'pageview',%s,'/a',%s,1,%s,%s,%s)", (project, name, str(uuid4()), uid, metadata, f'{RECENT}T12:00:00+00:00'))

    start = datetime.combine(TODAY - timedelta(days=10), time(), timezone.utc)
    end = datetime.combine(TODAY, time(), timezone.utc)
    events = execute_query('SELECT event_name, actor FROM analytics.events WHERE project = $3::text', start, end, project)['rows']
    assert {row['event_name']: row['actor'] for row in events} == {
        'person': 'person', 'signed_out': 'person', 'tester': 'agent', 'automated': 'agent'}
    calls = execute_query('SELECT user_id::text AS id, surface, actor FROM analytics.route_users WHERE project = $3::text', start, end, project)['rows']
    assert {(row['id'], row['surface'], row['actor']) for row in calls} == {
        (NAMED, 'http', 'person'), (NAMED, 'mcp', 'agent'), (OLD_TESTER, 'http', 'agent'), (new_tester, 'http', 'agent')}
