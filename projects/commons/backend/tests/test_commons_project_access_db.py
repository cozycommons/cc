from concurrent.futures import ThreadPoolExecutor
from time import monotonic, sleep
from uuid import uuid4

import pytest

from tests.migration_harness import disposable_migration_database

@pytest.fixture(scope='module')
def released_database(database_templates):
    with disposable_migration_database(template=database_templates.released()) as database:
        yield database


def wait_for_lock(observer, connection, pending):
    deadline = monotonic() + 3
    while monotonic() < deadline and not pending.done():
        if observer.execute('SELECT pg_blocking_pids(%s)', (connection.info.backend_pid,)).fetchone()[0]:
            return
        sleep(0.01)
    pytest.fail('The second transaction did not wait for the first to commit')


def test_pending_invite_conflict_and_concurrent_claim(released_database):
    import psycopg

    actor, claimant = uuid4(), uuid4()
    email = f'{claimant}@example.test'
    invite = "SELECT commons_invite_project_email(%s, 'chat', %s, %s)"
    claim = "SELECT commons_check_project_access('chat', %s)"
    with psycopg.connect(released_database.url, autocommit=True) as db:
        db.execute('INSERT INTO auth.users(id,email,email_confirmed_at) VALUES(%s,%s,now()),(%s,%s,NULL)',
                   (actor, f'{actor}@example.test', claimant, email))
        db.execute("INSERT INTO commons_user_roles(user_id,role) VALUES(%s,'admin')", (actor,))
        db.execute('SET ROLE service_role')
        first = db.execute(invite, (actor, email, 'contributor')).fetchone()[0]
        assert first['role'] == 'contributor'
        assert db.execute(invite, (actor, email, 'contributor')).fetchone()[0] == first
        with pytest.raises(psycopg.Error) as err:
            db.execute(invite, (actor, email, 'owner'))
        assert err.value.sqlstate == 'PT409'
        assert err.value.diag.message_primary == (
            'A pending invite already exists for this email with a different role. Cancel it before re-inviting.'
        )
        db.execute('RESET ROLE')
        db.execute('UPDATE auth.users SET email_confirmed_at=now() WHERE id=%s', (claimant,))

        with psycopg.connect(released_database.url) as first_claim, \
                psycopg.connect(released_database.url) as second_claim, ThreadPoolExecutor() as pool:
            for connection in (first_claim, second_claim):
                connection.execute('SET ROLE service_role')
                connection.execute("SET statement_timeout = '5s'")
            assert first_claim.execute(claim, (claimant,)).fetchone() == ('contributor',)
            pending = pool.submit(lambda: second_claim.execute(claim, (claimant,)).fetchone())
            try:
                wait_for_lock(db, second_claim, pending)
            finally:
                first_claim.commit()
            assert pending.result(timeout=5) == ('contributor',)

        assert db.execute(
            "SELECT action, actor_id, target_user_id, role FROM commons_project_access_history "
            "WHERE target_email=%s ORDER BY id", (email,),
        ).fetchall() == [
            ('invite', actor, None, 'contributor'),
            ('claim_invite', claimant, claimant, 'contributor'),
        ]


def test_pending_invite_checks_role_after_concurrent_insert(released_database):
    import psycopg

    actor = uuid4()
    email = f'{actor}@pending.example.test'
    with psycopg.connect(released_database.url, autocommit=True) as db:
        db.execute('INSERT INTO auth.users(id,email,email_confirmed_at) VALUES(%s,%s,now())',
                   (actor, f'{actor}@example.test'))
        db.execute("INSERT INTO commons_user_roles(user_id,role) VALUES(%s,'admin')", (actor,))
        with psycopg.connect(released_database.url) as first, \
                psycopg.connect(released_database.url) as second, ThreadPoolExecutor() as pool:
            first.execute(
                "INSERT INTO commons_project_memberships(project,invited_email,role,granted_by) "
                "VALUES('chat',%s,'member',%s)", (email, actor),
            )
            second.execute('SET ROLE service_role')
            second.execute("SET statement_timeout = '5s'")
            pending = pool.submit(
                second.execute, "SELECT commons_invite_project_email(%s,'chat',%s,'owner')", (actor, email),
            )
            try:
                wait_for_lock(db, second, pending)
            finally:
                first.commit()
            with pytest.raises(psycopg.Error) as err:
                pending.result(timeout=5)
            assert err.value.sqlstate == 'PT409'
            second.rollback()


def test_project_access_readiness_rejects_configuration_and_privilege_drift(released_database):
    import psycopg

    with psycopg.connect(released_database.url) as db:
        assert db.execute('SELECT public.dice_release_readiness()').fetchone() == (True,)
        for drift, message in (
            ('ALTER FUNCTION public.commons_check_project_access(text,uuid) RESET search_path', 'RPC contract changed'),
            ('ALTER FUNCTION public.commons_check_project_access(text,uuid) SECURITY DEFINER', 'RPC contract changed'),
            ('GRANT SELECT ON public.commons_project_memberships TO commons_analytics_reader', 'Analytics reader has access'),
            ('GRANT SELECT ON public.commons_project_access_history TO commons_analytics_reader', 'Analytics reader has access'),
        ):
            with pytest.raises(psycopg.Error, match=message), db.transaction():
                db.execute(drift)
                db.execute('SELECT public.dice_release_readiness()')
        assert db.execute('SELECT public.dice_release_readiness()').fetchone() == (True,)
