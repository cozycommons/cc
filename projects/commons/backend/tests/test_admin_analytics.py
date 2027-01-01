from datetime import datetime, timezone, timedelta
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from admin.query import validate_query, reader_url
from admin.routes import router
from analytics import router as tracking, _buckets
from tests.jwt_helpers import NamedTokenVerifier


@pytest.mark.parametrize('query', [
    'SELECT * FROM auth.users', 'SELECT * FROM public.analytics_events',
    "SELECT pg_sleep(1)", "SELECT public.count(*) FROM analytics.events", "SELECT set_config('x','y',false)",
    'SELECT 1; SELECT 2', 'DELETE FROM analytics.events',
    'WITH x AS (DELETE FROM analytics.events RETURNING *) SELECT * FROM x',
    'SELECT * INTO temp x FROM analytics.events', 'SELECT * FROM analytics.events FOR UPDATE',
    "SELECT 'auth.users'::regclass", 'SELECT $4', 'SELECT * FROM pg_catalog.pg_authid',
    'WITH unused AS (WITH pg_settings AS (SELECT 1) SELECT 1) SELECT * FROM pg_settings',
    'WITH pg_roles AS (SELECT * FROM pg_roles) SELECT * FROM pg_roles',
    "SELECT count(*) OPERATOR(public.+) 1 FROM analytics.events",
])
def test_reject_unsafe_sql(query):
    with pytest.raises(HTTPException): validate_query(query)


def test_valid_selects():
    validate_query('WITH x AS (SELECT project FROM analytics.events) SELECT project, count(*) AS n FROM x GROUP BY project')
    validate_query("SELECT date_trunc('day',created_at), count(*) FILTER(WHERE identity_status='verified') FROM analytics.events WHERE created_at >= $1::timestamptz GROUP BY 1")


def test_reader_requires_dedicated_role_and_sandbox(monkeypatch):
    monkeypatch.setenv('ANALYTICS_DATABASE_URL', 'postgresql://postgres@127.0.0.1:54322/postgres')
    with pytest.raises(HTTPException): reader_url()
    monkeypatch.setenv('ANALYTICS_DATABASE_URL', 'postgresql://commons_analytics_reader@remote.example:54322/postgres')
    with pytest.raises(HTTPException): reader_url(SimpleNamespace(is_dice_sandbox=True,is_trips_sandbox=False))


@pytest.fixture
def api():
    app = FastAPI(); app.include_router(router, prefix='/admin'); app.include_router(tracking, prefix='/track')
    app.state.analytics_supabase = MagicMock()
    user = SimpleNamespace(id=str(uuid4()), email='qa@example.invalid', email_confirmed_at='now', is_anonymous=False, app_metadata={'commons_admin':True})
    app.state.analytics_supabase.auth.get_user.return_value.user = user
    app.state.supabase_jwt = NamedTokenVerifier({'valid': {'id': user.id}}.get)
    app.state.analytics_supabase.rpc.return_value.execute.return_value.data = "admin"
    _buckets.clear()
    return TestClient(app), app, user


def event():
    return {'event_id':str(uuid4()),'project':'dice','event_type':'pageview','event_name':'dice.page_viewed','session_id':str(uuid4()),'path':'/dice'}


def test_admin_access(api):
    client, app, user = api
    assert client.get('/admin/session').status_code == 401
    assert client.get('/admin/session',headers={'Authorization':'Bearer valid'}).status_code == 200
    user.app_metadata = {'commons_admin':True}; user.user_metadata = {'commons_admin':True}
    app.state.analytics_supabase.rpc.return_value.execute.return_value.data = 'member'
    assert client.get('/admin/session',headers={'Authorization':'Bearer valid'}).status_code == 403
    app.state.analytics_supabase.rpc.return_value.execute.return_value.data = 'admin'
    user.email_confirmed_at = None
    assert client.get('/admin/session',headers={'Authorization':'Bearer valid'}).status_code == 403


def test_anonymous_and_verified_collection(api):
    client, app, user = api
    assert client.post('/track/events',json=event()).status_code == 204
    saved = app.state.analytics_supabase.table.return_value.upsert.call_args.args[0]
    assert saved['identity_status'] == 'anonymous' and saved['user_id'] is None
    assert 'email' not in saved and 'created_at' not in saved
    assert client.post('/track/events',json=event(),headers={'Authorization':'Bearer valid'}).status_code == 204
    saved = app.state.analytics_supabase.table.return_value.upsert.call_args.args[0]
    assert saved['user_id'] == user.id and saved['identity_status']=='verified'
    assert app.state.analytics_supabase.table.return_value.upsert.call_args.kwargs['ignore_duplicates']


def test_chefs_events_are_collected(api):
    client, app, _ = api
    sent = {**event(), 'project': 'chefs', 'event_type': 'action', 'event_name': 'chefs.page_error', 'path': '/chefs/fish', 'metadata': {'error': 'TypeError: x'}}
    assert client.post('/track/events', json=sent).status_code == 204
    saved = app.state.analytics_supabase.table.return_value.upsert.call_args.args[0]
    assert (saved['app'], saved['event_name'], saved['identity_status']) == ('chefs', 'chefs.page_error', 'anonymous')


def test_collector_validation(api):
    client, app, _ = api
    for extra in [{'user_id':str(uuid4())}, {'path':'/dice?token=secret'}, {'metadata':{'x':'a'*5000}}, {'project':'unknown'}, {'event_type':'invented'}]:
        assert client.post('/track/events',json={**event(),**extra}).status_code == 422
    assert client.post('/track/events',content='x'*9000).status_code == 413
    assert client.post('/track/events',json=event(),headers={'Authorization':'Bearer invalid'}).status_code == 401
    del app.state.supabase_jwt
    assert client.post('/track/events',json=event(),headers={'Authorization':'Bearer valid'}).status_code == 503
    app.state.analytics_supabase.table.return_value.upsert.assert_not_called()


def test_range_validation(api):
    client, _, _ = api
    data={'start_at':'2026-01-02T00:00:00Z','end_at':'2026-01-01T00:00:00Z','sql':'SELECT 1'}
    assert client.post('/admin/query',json=data,headers={'Authorization':'Bearer valid'}).status_code==422


def test_user_management_requires_live_admin_and_valid_input(api):
    client, app, user = api
    headers = {'Authorization':'Bearer valid'}
    assert client.get('/admin/users').status_code == 401
    app.state.analytics_supabase.rpc.return_value.execute.return_value.data = 'member'
    for path in ['/admin/users','/admin/role-history']:
        assert client.get(path,headers=headers).status_code == 403
    assert client.put(f'/admin/users/{uuid4()}/role',headers=headers,json={'role':'admin','expected_role':'member'}).status_code == 403
    app.state.analytics_supabase.rpc.return_value.execute.return_value.data = 'admin'
    assert client.get('/admin/users?offset=-1',headers=headers).status_code == 422
    assert client.get('/admin/users?search='+('a'*201),headers=headers).status_code == 422
    for payload in [{'role':'owner','expected_role':'member'}, {'role':'admin'}, {'role':'admin','expected_role':'member','actor_id':str(uuid4())}]:
        assert client.put(f'/admin/users/{uuid4()}/role',headers=headers,json=payload).status_code == 422
    app.state.analytics_supabase.rpc.return_value.execute.side_effect = RuntimeError('private connection details')
    failure=client.get('/admin/session',headers=headers)
    assert failure.status_code == 503 and 'private connection' not in failure.text


def test_cozy_apps_proxy_requires_admin_and_enriches_accounts(api, monkeypatch):
    from admin import routes

    client, app, user = api
    headers = {'Authorization': 'Bearer valid'}
    assert client.get('/admin/apps').status_code == 401
    rpc = app.state.analytics_supabase.rpc
    rpc.return_value.execute.return_value.data = 'member'
    assert client.get('/admin/apps', headers=headers).status_code == 403
    rpc.return_value.execute.return_value.data = 'admin'
    monkeypatch.delenv('APPS_MANAGER_CALLER_SECRET', raising=False)
    assert client.get('/admin/apps', headers=headers).status_code == 503
    monkeypatch.setenv('APPS_MANAGER_CALLER_SECRET', 'test-caller')
    monkeypatch.delenv('APPS_MANAGER_URL', raising=False)
    account = {'user_id': user.id, 'display_name': 'Admin', 'email': user.email, 'verified': True}
    table = app.state.analytics_supabase.table
    table.return_value.select.return_value.in_.return_value.limit.return_value.execute.return_value.data = [account]
    other = str(uuid4())
    missing = str(uuid4())
    auth_admin = app.state.analytics_supabase.auth.admin
    def resolve(user_id):
        if user_id == other:
            return SimpleNamespace(user=SimpleNamespace(
                id=other, email='other@example.test', user_metadata={'display_name': 'Other'},
            ))
        raise RuntimeError('account unavailable')
    auth_admin.get_user_by_id.side_effect = resolve
    edge_app = {'name': 'workout', 'owner': user.id,
                'members': {user.id: 'owner', other: 'member', missing: 'member'}}
    upstream = MagicMock()
    upstream.__enter__.return_value.request.return_value.json.return_value = {'apps': [edge_app]}
    upstream.__enter__.return_value.request.return_value.status_code = 200
    monkeypatch.setattr(routes.httpx, 'Client', lambda **kwargs: upstream)
    response = client.get('/admin/apps', headers=headers)
    assert response.status_code == 200
    assert response.json() == {'apps': [{**edge_app, 'accounts': {
        user.id: {'display_name': 'Admin', 'email': user.email, 'verified': True},
        other: {'display_name': 'Other', 'email': 'other@example.test', 'verified': False},
    }}]}
    upstream.__enter__.return_value.request.assert_called_once_with(
        'GET', 'https://apps.cozycommons.dev/api/internal/admin/apps', json=None,
        headers={**headers, 'X-Commons-Apps-Caller': 'test-caller'},
    )


def test_cozy_apps_proxy_validates_membership_updates(api, monkeypatch):
    from admin import routes

    client, _, user = api
    headers = {'Authorization': 'Bearer valid'}
    forward = MagicMock(return_value={'members': {user.id: 'member'}})
    monkeypatch.setattr(routes, 'apps_manager_request', forward)
    for slug, user_id, payload in [
        ('bad--slug', user.id, {'role': 'member'}),
        ('workout-', user.id, {'role': 'member'}),
        ('workout', 'invalid', {'role': 'member'}),
        ('workout', user.id, {'role': 'viewer'}),
        ('workout', user.id, {'role': 'owner', 'extra': True}),
    ]:
        response = client.put(f'/admin/apps/{slug}/members/{user_id}', headers=headers, json=payload)
        assert response.status_code == 422
    forward.assert_not_called()
    response = client.put(f'/admin/apps/cozy-app/members/{user.id}', headers=headers, json={'role': 'member'})
    assert response.status_code == 200
    assert response.json() == {'members': {user.id: 'member'}}
    assert forward.call_args.args[1:] == ('PUT', 'member', {'name': 'cozy-app', 'user_id': user.id, 'role': 'member'})


def test_chat_access_authenticates_only_the_callers_token(api, monkeypatch):
    from project_access import router as chat_router

    client, app, user = api
    app.include_router(chat_router)
    rpc = app.state.analytics_supabase.rpc
    headers = {'Authorization': 'Bearer valid'}
    monkeypatch.setenv('BOARD_MEMBER_EMAILS', user.email)
    monkeypatch.setenv('CHAT_MEMBER_EMAILS', '')
    assert client.get('/projects/chat/access').status_code == 401
    rpc.return_value.execute.return_value.data = 'member'
    response = client.get('/projects/chat/access', headers=headers, params={'user_id': str(uuid4())})
    assert response.json() == {'allowed': True, 'project': 'chat', 'source': 'member'}
    assert response.headers['Cache-Control'] == 'private, no-store'
    rpc.assert_called_once_with('commons_check_project_access', {'p_project': 'chat', 'p_user_id': user.id})
    rpc.return_value.execute.return_value.data = 'none'
    assert client.get('/projects/chat/access', headers=headers).status_code == 403
    monkeypatch.delenv('CHAT_MEMBER_EMAILS')
    assert client.get('/projects/chat/access', headers=headers).json() == {'allowed': True, 'project': 'chat', 'source': 'env'}
    user.email_confirmed_at = None
    assert client.get('/projects/chat/access', headers=headers).status_code == 403


def test_apps_profiles_bridge_keeps_account_fields_private(api, monkeypatch):
    client, app, user = api
    db = app.state.analytics_supabase
    monkeypatch.setenv('APPS_MANAGER_CALLER_SECRET', 'test-caller')
    unrelated = str(uuid4())
    no_profile = str(uuid4())
    profile_query = MagicMock()
    account_query = MagicMock()

    def lookup(rows):
        def query(column, ids):
            assert column == 'user_id'
            return SimpleNamespace(limit=lambda _: SimpleNamespace(execute=lambda: SimpleNamespace(
                data=[row for row in rows if row['user_id'] in ids],
            )))
        return query

    profile_ids = profile_query.select.return_value.in_
    profile_ids.side_effect = lookup([
        {'user_id': user.id, 'display_name': 'alex@example.test'},
        {'user_id': unrelated, 'display_name': 'Unrelated Account'},
    ])
    account_query.select.return_value.in_.side_effect = lookup([
        {'user_id': user.id, 'display_name': user.email, 'email': user.email, 'verified': True},
        {'user_id': no_profile, 'display_name': 'Auth Metadata Name', 'email': 'metadata@example.test'},
    ])
    db.table.side_effect = {'commons_profiles': profile_query, 'commons_accounts': account_query}.__getitem__
    headers = {'Authorization': 'Bearer valid', 'X-Commons-Apps-Caller': 'test-caller'}
    payload = {'user_ids': [user.id, no_profile], 'admin_only_user_ids': [unrelated]}
    url = '/admin/internal/app-profiles'
    assert client.post(url, headers={}, json=payload).status_code == 403
    assert client.post(url, headers={'X-Commons-Apps-Caller': 'test-caller'}, json=payload).status_code == 401
    assert client.post(url, headers=headers, json=payload).json() == {
        'caller_is_admin': True, 'profiles': {
            user.id: {'display_name': 'alex@example.test', 'email': user.email, 'verified': True},
            no_profile: {'display_name': 'Auth Metadata Name', 'email': 'metadata@example.test', 'verified': None},
            unrelated: {'display_name': 'Unrelated Account', 'email': None, 'verified': None},
        },
    }
    db.rpc.return_value.execute.return_value.data = 'member'
    db.table.reset_mock()
    profile_ids.reset_mock()
    assert client.post(url, headers=headers, json=payload).json() == {
        'caller_is_admin': False, 'profiles': {
            user.id: {'display_name': None}, no_profile: {'display_name': None},
        },
    }
    db.table.assert_called_once_with('commons_profiles')
    profile_ids.assert_called_once_with('user_id', sorted([user.id, no_profile]))
    assert client.post(url, headers=headers, json={
        'user_ids': [user.id] * 100, 'admin_only_user_ids': [unrelated] * 101,
    }).status_code == 422
    assert client.post('/admin/internal/app-resolve-member', headers=headers,
                       json={'email': user.email}).status_code == 403


def test_project_admin_mutations_use_registered_project_and_role(api, monkeypatch):
    from project_access import MANAGED_PROJECTS

    client, app, user = api
    monkeypatch.setitem(MANAGED_PROJECTS, 'another-project', {'name': 'Another Project'})
    db = app.state.analytics_supabase
    uid = str(uuid4())
    email = 'invited@example.test'
    path = '/admin/projects/another-project'
    headers = {'Authorization': 'Bearer valid'}
    params = {'p_actor_id': user.id, 'p_project': 'another-project'}
    invite = {'kind': 'invite', 'project': 'another-project', 'email': email, 'role': 'contributor'}

    def rpc(name, args):
        results = {
            'commons_get_role': ({'p_user_id': user.id}, 'admin'),
            'commons_grant_project_access': ({**params, 'p_user_id': uid, 'p_role': 'owner'}, 'owner'),
            'commons_invite_project_email': ({**params, 'p_email': email, 'p_role': 'contributor'}, invite),
            'commons_revoke_project_access': ({**params, 'p_user_id': uid}, True),
            'commons_cancel_project_invite': ({**params, 'p_email': email}, True),
        }
        expected, result = results[name]
        assert args == expected
        return SimpleNamespace(execute=lambda: SimpleNamespace(data=result))

    db.rpc.side_effect = rpc
    db.table.return_value.select.return_value.in_.return_value.limit.return_value.execute.return_value.data = [
        {'user_id': uid, 'display_name': 'Member', 'email': 'member@example.test', 'verified': True},
    ]
    assert client.post(f'{path}/members', json={'user_id': uid}).status_code == 401
    assert client.post('/admin/projects/unknown/members', headers=headers, json={'user_id': uid}).status_code == 404
    assert client.post(f'{path}/members', headers=headers, json={'user_id': uid, 'role': 'admin'}).status_code == 422
    assert client.post(f'{path}/members', headers=headers, json={'user_id': uid, 'role': 'owner'}).json() == {
        'kind': 'member', 'project': 'another-project', 'user_id': uid, 'display_name': 'Member',
        'email': 'member@example.test', 'role': 'owner',
    }
    assert client.post(f'{path}/members', headers=headers, json={'email': email, 'role': 'contributor'}).json() == invite
    assert client.delete(f'{path}/members/{uid}', headers=headers).json() == {
        'project': 'another-project', 'user_id': uid, 'revoked': True,
    }
    assert client.post(f'{path}/invites/cancel', headers=headers, json={'email': email}).json() == {
        'project': 'another-project', 'email': email, 'cancelled': True,
    }

def test_project_invite_conflict_preserves_project_error(api):
    from postgrest.exceptions import APIError

    client, app, _ = api
    db = app.state.analytics_supabase
    message = 'A pending invite already exists for this email with a different role. Cancel it before re-inviting.'

    def rpc(name, params):
        if name == 'commons_get_role':
            return SimpleNamespace(execute=lambda: SimpleNamespace(data='admin'))
        assert name == 'commons_invite_project_email'
        raise APIError({'code': 'PT409', 'message': message})

    db.rpc.side_effect = rpc
    response = client.post('/admin/projects/chat/members', headers={'Authorization': 'Bearer valid'},
                           json={'email': 'invite@example.test', 'role': 'contributor'})
    assert response.status_code == 409
    assert response.json() == {'detail': message}


def test_project_roster_paginates_and_batches_account_labels(api):
    client, app, user = api
    db = app.state.analytics_supabase
    ids = sorted(str(uuid4()) for _ in range(1001))
    members = [{'user_id': uid, 'role': 'member', 'granted_by': user.id} for uid in ids]
    invites = [{'email': f'{i:04d}@example.test', 'invited_by': user.id} for i in range(1001)]
    admins = [{'user_id': uid} for uid in ids]
    memberships, roles, history, accounts = (MagicMock() for _ in range(4))
    membership_query = memberships.select.return_value.eq.return_value
    history.select.return_value.eq.return_value.order.return_value.limit.return_value.execute.return_value.data = []

    for query, records in (
        (membership_query.not_.is_.return_value.order.return_value, members),
        (membership_query.is_.return_value.order.return_value, invites),
        (roles.select.return_value.eq.return_value.order.return_value, admins),
    ):
        query.range.side_effect = lambda start, end, rows=records: SimpleNamespace(
            execute=lambda: SimpleNamespace(data=rows[start:end + 1]),
        )

    batches = []
    def lookup(column, batch):
        assert column == 'user_id'
        batches.append(batch)
        return SimpleNamespace(limit=lambda _: SimpleNamespace(execute=lambda: SimpleNamespace(
            data=[{'user_id': uid, 'display_name': uid} for uid in batch],
        )))

    accounts.select.return_value.in_.side_effect = lookup
    db.table.side_effect = {
        'commons_project_memberships': memberships, 'commons_user_roles': roles,
        'commons_project_access_history': history, 'commons_accounts': accounts,
    }.__getitem__
    response = client.get('/admin/projects/chat/access', headers={'Authorization': 'Bearer valid'})
    assert response.status_code == 200
    roster = response.json()
    assert [row['display_name'] for row in roster['members']] == ids
    assert [row['display_name'] for row in roster['admins']] == ids
    assert [row['email'] for row in roster['invites']] == [row['email'] for row in invites]
    assert [len(batch) for batch in batches] == [100] * 10 + [2]
    tables = [call.args[0] for call in db.table.call_args_list]
    assert tables.count('commons_project_memberships') == 6
    assert tables.count('commons_user_roles') == 3


def test_app_profile_lookups_batch_both_tables(api, monkeypatch):
    client, app, _ = api
    monkeypatch.setenv('APPS_MANAGER_CALLER_SECRET', 'test-caller')
    db = app.state.analytics_supabase
    ids = sorted(str(uuid4()) for _ in range(101))
    accounts, profiles = MagicMock(), MagicMock()
    for table in (accounts, profiles):
        table.select.return_value.in_.return_value.limit.return_value.execute.return_value.data = []
    db.table.side_effect = {'commons_accounts': accounts, 'commons_profiles': profiles}.__getitem__
    response = client.post('/admin/internal/app-profiles',
                           headers={'Authorization': 'Bearer valid', 'X-Commons-Apps-Caller': 'test-caller'},
                           json={'user_ids': ids[:1], 'admin_only_user_ids': ids[1:]})
    assert response.status_code == 200
    assert set(response.json()['profiles']) == set(ids)
    for table in (accounts, profiles):
        assert [call.args for call in table.select.return_value.in_.call_args_list] == [
            ('user_id', ids[:100]), ('user_id', ids[100:]),
        ]


def test_a_busy_reader_waits_for_a_turn_instead_of_refusing(monkeypatch):
    from threading import BoundedSemaphore, Timer
    from admin import query
    slots = BoundedSemaphore(1)
    monkeypatch.setattr(query, 'SLOTS', slots)
    monkeypatch.setenv('ANALYTICS_DATABASE_URL', 'postgresql://commons_analytics_reader:x@127.0.0.1:1/none')
    start = datetime(2026, 1, 1, tzinfo=timezone.utc)

    def run():
        with pytest.raises(HTTPException) as refused:
            query.execute_query('SELECT 1', start, start + timedelta(days=1), None)
        return refused.value.status_code

    slots.acquire()
    Timer(0.2, slots.release).start()
    assert run() == 422
    slots.acquire()
    monkeypatch.setattr(query, 'SLOT_WAIT_SECONDS', 0.05)
    assert run() == 429


def usage_page_queries():
    import re
    from pathlib import Path
    source = (Path(__file__).parents[2] / 'web/src/admin/Usage.jsx').read_text()
    parts = dict(re.findall(r"^const ([A-Z_]+) = [`'](.*?)[`'];$", source, re.S | re.M))
    queries = dict(re.findall(r'^  (\w+): `(.*?)`,$', source, re.S | re.M))
    for name, sql in queries.items():
        while '${' in sql:
            sql = re.sub(r'\$\{([A-Z_]+)\}', lambda match: parts[match[1]], sql)
        queries[name] = sql
    return queries


def test_usage_page_queries_pass_the_validator():
    queries = usage_page_queries()
    assert set(queries) == {'apps', 'days', 'people', 'agents', 'errors', 'pages'}
    for sql in queries.values():
        validate_query(sql)
