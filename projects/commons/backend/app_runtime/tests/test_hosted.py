import importlib
import json
import sqlite3
import sys
from pathlib import Path
from urllib.parse import urlsplit, parse_qs
from uuid import UUID

import pytest
from fastapi.testclient import TestClient

from app_runtime.core import Store, hostname, proxy_config
from app_runtime.edge_apps import reconcile_edge_apps
from app_runtime.hosted_auth import HostedAuth, LOGIN, SESSION
from app_runtime.settings import Settings

OWNER = '10000000-0000-4000-8000-000000000001'
VIEWER = '10000000-0000-4000-8000-000000000002'
OTHER = '10000000-0000-4000-8000-000000000003'
CALLER = 'c' * 64


@pytest.fixture
def hosted_api(tmp_path, monkeypatch):
    monkeypatch.setenv("APPS_EDGE_MANIFEST", "")
    monkeypatch.delenv('APPS_EDGE_AUTH_SECRET', raising=False)
    for key, value in {'APPS_MODE': 'hosted', 'APPS_DOMAIN': 'example.test',
                       'APPS_SUPABASE_URL': 'https://project.supabase.co',
                       'APPS_SUPABASE_PUBLISHABLE_KEY': 'sb_publishable_test',
                       'APPS_MCP_OAUTH_CLIENT_ID': '20000000-0000-4000-8000-000000000001',
                       'APPS_RUNTIME': 'mock',
                       'APPS_MANAGER_CALLER_SECRET': CALLER,
                       'APPS_CREATORS': OWNER, 'APPS_STATE': str(tmp_path),
                       'APPS_PROXY_CONFIG': str(tmp_path / 'Caddyfile')}.items():
        monkeypatch.setenv(key, value)
    sys.modules.pop('app_runtime.api', None)
    api = importlib.import_module('app_runtime.api')
    monkeypatch.setattr(api, 'reload_caddy', lambda config: None)
    monkeypatch.setattr(api.hosted_auth, 'user', lambda token: {'owner-token': OWNER, 'viewer-token': VIEWER, 'other-token': OTHER}.get(token))
    monkeypatch.setattr(api.hosted_auth, 'can_create', lambda token, user_id: token == 'owner-token' and user_id == OWNER)
    yield api
    sys.modules.pop('app_runtime.api', None)


@pytest.fixture
def hosted(hosted_api):
    api = hosted_api
    # A current browser opening the app directly; tests override these to
    # model requests another page started.
    navigation = {'Sec-Fetch-Site': 'none', 'Sec-Fetch-Mode': 'navigate'}
    with TestClient(api.app, base_url='https://apps.example.test', follow_redirects=False, headers=navigation) as c:
        created = c.post('/api/apps', json={'name': 'trip'}, headers=bearer())
        assert created.status_code == 201, created.text
        record = api.store.get('trip')
        record['members'][VIEWER] = 'viewer'
        record['routes']['default']['viewers'] = True
        api.store.put(record)
        yield c, api


def bearer(token='owner-token'):
    return {'Authorization': 'Bearer ' + token, 'X-Commons-Apps-Caller': CALLER}

def test_public_portal_pages_leave_apps_api_protected(hosted):
    c, _ = hosted
    landing = c.get('/')
    assert landing.status_code == 200
    assert 'Cozy Commons Apps' in landing.text
    assert 'href="/connect"' in landing.text
    assert 'href="/_commons/login"' in landing.text
    assert 'href="/favicon.svg"' in landing.text
    assert 'Your Commons user ID' not in landing.text
    assert "img-src 'self'" in landing.headers['content-security-policy']
    assert "default-src 'none'" in landing.headers['content-security-policy']
    assert landing.headers['cache-control'] == 'no-store'

    connect = c.get('/connect')
    assert connect.status_code == 200
    assert 'https://api.cozycommons.dev/mcp' in connect.text
    assert 'sign in to Cozy Commons with Google' in connect.text
    assert 'commons:read' in connect.text
    assert 'commons:edit' in connect.text
    assert 'href="/favicon.svg"' in connect.text
    assert "img-src 'self'" in connect.headers['content-security-policy']
    for post_connection in ('list_projects', 'enable_project', 'create_app', 'invite'):
        assert post_connection not in connect.text

    setup = c.get('/agent-setup.txt')
    assert setup.status_code == 200
    assert setup.headers['content-type'].startswith('text/plain')
    assert 'OAuth server metadata: https://api.cozycommons.dev/.well-known/oauth-authorization-server' in setup.text
    assert 'claude mcp add --transport http cozy-commons' in setup.text
    assert '/mcp, select cozy-commons, and choose Authenticate' in setup.text
    assert 'codex mcp login cozy-commons' in setup.text
    assert 'review and approve the requested permissions' in setup.text
    assert 'commons:edit allows tools to make changes.' in setup.text
    assert 'client secrets in agent' in setup.text
    assert 'create_app' not in setup.text
    assert 'enable_project' not in setup.text

    discovery = c.get('/llms.txt')
    assert discovery.status_code == 200
    assert discovery.headers['content-type'].startswith('text/plain')
    assert 'https://apps.cozycommons.dev/connect' in discovery.text
    assert 'https://apps.cozycommons.dev/agent-setup.txt' in discovery.text
    assert 'https://api.cozycommons.dev/mcp' in discovery.text

    favicon = c.get('/favicon.svg')
    assert favicon.status_code == 200
    assert favicon.headers['content-type'] == 'image/svg+xml'
    assert "img-src 'self'" in favicon.headers['content-security-policy']

    assert c.get('/api/apps').status_code == 401
    assert c.post('/api/apps', json={'name': 'unauthorized'}).status_code == 401
    assert 'Connect an agent' in c.get('/', headers=bearer('app-key')).text
    assert c.post('/api/apps', json={'name': 'unauthorized'}, headers=bearer('viewer-token')).status_code == 403
    assert c.post('/api/apps/trip/exec', json={'command': 'id'}, headers=bearer('viewer-token')).status_code == 404


def test_mode_validation_and_no_local_fallback(monkeypatch):
    monkeypatch.setenv('APPS_MODE', 'typo')
    with pytest.raises(ValueError):
        Settings.load()
    monkeypatch.setenv('APPS_MODE', 'hosted')
    with pytest.raises(ValueError):
        Settings.load()


def test_creator_roles_and_cookie_cannot_execute(hosted):
    c, api = hosted
    assert c.post('/api/apps', json={'name': 'new'}, headers=bearer('viewer-token')).status_code == 403
    assert c.post('/api/apps', json={'name': 'new'}, headers=bearer()).status_code == 201
    assert c.put(f'/api/apps/trip/members/{OTHER}', json={'role': 'contributor'}, headers=bearer()).status_code == 200
    assert c.put(f'/api/apps/trip/members/{OWNER}', json={'role': 'contributor'}, headers=bearer('other-token')).status_code == 403
    assert c.get('/api/apps', headers=bearer('app-key')).status_code == 401
    assert c.post('/api/apps', json={'name': 'oops'}, headers={'Authorization': 'Basic b3duZXI6b3duZXItdG9rZW4='}).status_code == 401
    key = api.hosted_auth.new_session('apps.example.test', 'owner-token')
    c.cookies.set(SESSION, key, domain='apps.example.test', path='/')
    directory = c.get('/')
    assert directory.status_code == 200
    assert 'Your Commons user ID' in directory.text
    assert '<h2>trip</h2>' in directory.text
    assert 'Open App' in directory.text
    assert 'Steward instruction' in directory.text
    assert 'Connect an agent' not in directory.text
    assert 'href="/favicon.svg"' in directory.text
    assert c.post('/api/apps', json={'name': 'oops'}).status_code == 401
    assert c.post('/api/apps', json={'name': 'oops'}, headers={**bearer(), 'Origin': 'https://trip.example.test'}).status_code == 403

def test_portal_forms_require_host_bound_session_origin_and_csrf(hosted):
    c, api = hosted
    path = '/apps/trip/steward'
    key = api.hosted_auth.new_session('apps.example.test', 'owner-token')
    csrf = api.hosted_auth.sessions.get(key)['csrf']
    data = {'action': 'ask', 'instruction': 'Set the welcome message', 'key': 'once', 'csrf': csrf}
    session_header = {'Cookie': f'{SESSION}={key}'}
    assert c.post(path, headers=session_header, data=data).status_code == 403
    assert c.post(path, headers={**session_header, 'Origin': 'https://trip.example.test'}, data=data).status_code == 403
    headers = {**session_header, 'Origin': 'https://apps.example.test'}
    assert c.post(path, headers=headers, data={**data, 'csrf': 'wrong'}).status_code == 403
    assert api.steward.history('trip') == []
    assert c.post(path, headers=headers, data=data).status_code == 303
    assert 'Set the welcome message' in c.get('/', headers=session_header).text
    c.post('/_commons/logout', headers=headers, data={'csrf': csrf})
    assert c.post(path, headers=headers, data=data).status_code == 401


def test_private_routes_revalidate_membership_and_host(hosted):
    c, api = hosted
    host = 'trip.example.test'
    path = '/api/apps'
    assert c.get(path, headers={'Host': host}).status_code == 303
    assert c.get(path, headers={**bearer(), 'Host': 'apps.example.test'}).json()[0]['name'] == 'trip'
    assert c.get(path, headers={**bearer('other-token'), 'Host': host}).status_code == 303
    key = api.hosted_auth.new_session(host, 'viewer-token')
    headers = {'Host': host, 'Cookie': f'{SESSION}={key}; app_pref=blue; {LOGIN}=private'}
    response = c.get(path, headers=headers)
    assert response.status_code == 200 and 'Hello from Cozy Commons' in response.text
    record = api.store.get('trip'); record['members'].pop(VIEWER); api.store.put(record)
    assert c.get(path, headers=headers).status_code == 404
    record['routes']['default']['public'] = True; api.store.put(record)
    assert c.get(path, headers={'Host': host}).status_code == 200
    record['routes'] = {}; api.store.put(record)
    assert c.get(path, headers=headers).status_code == 404


def test_browser_ticket_host_state_origin_and_replay(hosted):
    c, api = hosted
    host = 'trip.example.test'
    started = c.get('/_commons/login', headers={'Host': host})
    state = started.cookies[LOGIN]
    assert 'Secure' in started.headers['set-cookie'] and 'HttpOnly' in started.headers['set-cookie']
    assert 'Domain=' not in started.headers['set-cookie']
    assert c.get(f'/_commons/authorize?target=evil.test&state={state}').status_code == 400
    session = api.hosted_auth.new_session('apps.example.test', 'owner-token')
    response = c.get(f'/_commons/authorize?target={host}&state={state}', headers={'Cookie': f'{SESSION}={session}'})
    assert response.status_code == 303
    ticket = parse_qs(urlsplit(response.headers['location']).query)['code'][0]
    assert 'owner-token' not in response.headers['location']
    headers = {'Host': host, 'Origin': 'https://' + host, 'Cookie': f'{LOGIN}={state}'}
    installed = c.get('/_commons/complete', params={'code': ticket}, headers=headers)
    assert installed.status_code == 303
    assert c.get('/_commons/complete', params={'code': ticket}, headers=headers).status_code == 401
    app_session = installed.cookies[SESSION]
    anonymous_portal = c.get('/', headers={'Cookie': f'{SESSION}={app_session}'})
    assert anonymous_portal.status_code == 200
    assert 'Connect an agent' in anonymous_portal.text
    assert c.get('/hello', headers={'Host': host, 'Cookie': f'{SESSION}={app_session}'}).status_code == 200
    assert c.get('/_commons/login', headers={'Host': 'evil.test', 'X-Forwarded-Host': host}).status_code == 404


@pytest.mark.parametrize("fetch_metadata", [True, False])
def test_fresh_app_sign_in_returns_to_requested_app(hosted, monkeypatch, fetch_metadata):
    c, api = hosted
    host = 'trip.example.test'
    app_login = c.get('/_commons/login', headers={'Host': host})
    app_state = app_login.cookies[LOGIN]
    central_authorize = c.get(urlsplit(app_login.headers['location']).path + '?' +
                               urlsplit(app_login.headers['location']).query,
                               headers={'Host': 'apps.example.test'})
    central_login = c.get(central_authorize.headers['location'], headers={'Host': 'apps.example.test'})
    oauth_state = central_login.cookies[LOGIN]

    class AuthResponse:
        def raise_for_status(self):
            pass
        def json(self):
            return {'access_token': 'owner-token'}

    with monkeypatch.context() as patch:
        patch.setattr('httpx.Client.post', lambda self, url, **kwargs: AuthResponse())
        callback = c.get('/_commons/callback?code=code',
                         headers={'Host': 'apps.example.test', 'Cookie': f'{LOGIN}={oauth_state}'})
    assert callback.status_code == 303
    assert urlsplit(callback.headers['location']).path == '/_commons/authorize'
    central_session = callback.cookies[SESSION]

    resumed = c.get(callback.headers['location'],
                    headers={'Host': 'apps.example.test', 'Cookie': f'{SESSION}={central_session}'})
    assert resumed.status_code == 303
    assert urlsplit(resumed.headers['location']).path == '/_commons/complete'
    if not fetch_metadata:
        c.headers.pop('sec-fetch-site')
        c.headers.pop('sec-fetch-mode')
    app_session = c.get(resumed.headers['location'], headers={
        'Host': host, 'Cookie': f'{LOGIN}={app_state}',
    })
    assert app_session.status_code == 303
    assert app_session.headers['location'] == '/'
    assert c.get('/hello', headers={
        'Host': host, 'Cookie': f'{SESSION}={app_session.cookies[SESSION]}',
    }).status_code == 200
    assert api.hosted_auth.pending.get(app_state) is None


@pytest.mark.parametrize('app_state', ['unknown', 'a' * 129])
def test_app_sign_in_rejects_invalid_continuation(hosted, app_state):
    c, _ = hosted
    response = c.get(f'/_commons/login?app_state={app_state}', headers={'Host': 'apps.example.test'})
    assert response.status_code == 400


def test_expired_app_continuation_falls_back_to_directory(hosted, monkeypatch):
    c, api = hosted
    app_login = c.get('/_commons/login', headers={'Host': 'trip.example.test'})
    app_state = app_login.cookies[LOGIN]
    central_authorize = c.get(urlsplit(app_login.headers['location']).path + '?' +
                               urlsplit(app_login.headers['location']).query,
                               headers={'Host': 'apps.example.test'})
    central_login = c.get(central_authorize.headers['location'], headers={'Host': 'apps.example.test'})
    api.hosted_auth.pending.get(app_state, consume=True)

    class AuthResponse:
        def raise_for_status(self):
            pass
        def json(self):
            return {'access_token': 'owner-token'}

    monkeypatch.setattr('httpx.Client.post', lambda self, url, **kwargs: AuthResponse())
    callback = c.get('/_commons/callback?code=code', headers={
        'Host': 'apps.example.test', 'Cookie': f'{LOGIN}={central_login.cookies[LOGIN]}',
    })
    assert callback.status_code == 303
    assert callback.headers['location'] == '/'


def test_ticket_requires_browser_nonce(hosted):
    c, api = hosted
    ticket = api.hosted_auth.tickets.put({'host': 'trip.example.test', 'state': 'secret', 'token': 'owner-token'}, 60)
    assert c.get('/_commons/complete', params={'code': ticket}, headers={'Host': 'trip.example.test'}).status_code == 401


def test_pkce_callback_requires_matching_browser_and_discards_refresh(hosted, monkeypatch):
    c, api = hosted
    start = c.get('/_commons/login')
    assert 'code_challenge_method=s256' in start.headers['location']
    assert c.get('/_commons/callback?code=code', headers={'Cookie': ''}).status_code == 400
    class AuthResponse:
        def raise_for_status(self):
            pass
        def json(self):
            return {'access_token': 'owner-token', 'refresh_token': 'never-retain'}
    def post(self, url, **kwargs):
        assert url == 'https://project.supabase.co/auth/v1/token?grant_type=pkce'
        assert len(kwargs['json']['code_verifier']) >= 43
        assert kwargs['json']['auth_code'] == 'code'
        return AuthResponse()
    monkeypatch.setattr('httpx.Client.post', post)
    result = c.get('/_commons/callback?code=code')
    assert result.status_code == 303
    assert result.headers['location'] == '/'
    assert 'never-retain' not in str(api.hosted_auth.sessions.entries)
    assert c.get('/_commons/callback?code=code').status_code == 400


def test_expired_or_revoked_supabase_identity_fails_closed(hosted, monkeypatch):
    c, api = hosted
    key = api.hosted_auth.new_session('trip.example.test', 'owner-token')
    monkeypatch.setattr(api.hosted_auth, 'user', lambda _: None)
    assert c.get('/hello', headers={'Host': 'trip.example.test', 'Cookie': f'{SESSION}={key}'}).status_code == 303


def test_hosted_proxy_configuration(hosted):
    c, api = hosted
    config = proxy_config(api.store.all(), api.settings)
    assert 'trip.example.test {' in config
    assert 'auto_https off' not in config
    assert 'apps.example.test {' in config
    assert 'admin unix//proxy-admin/caddy.sock' in config
    assert 'reverse_proxy manager:9000' in config
    assert 'header_up Host {http.request.host}' in config
    assert 'localhost:2019' not in config
    assert 'localhost:8090' not in config
    assert hostname('trip', 'map', api.settings) == 'trip--map.example.test'


def test_central_logout_revokes_children_even_when_issuance_races(hosted, monkeypatch):
    import concurrent.futures
    import threading
    c, api = hosted
    auth = api.hosted_auth
    central = auth.new_session('apps.example.test', 'owner-token')
    family = auth.sessions.get(central)['family']
    child = auth.new_session('trip.example.test', 'owner-token', family)
    start = c.get('/_commons/login', headers={'Host': 'trip.example.test'})
    state = start.cookies[LOGIN]
    paused, resume = threading.Event(), threading.Event()
    def slow_user(token):
        paused.set()
        assert resume.wait(timeout=3)
        return OWNER
    monkeypatch.setattr(auth, 'user', slow_user)
    with concurrent.futures.ThreadPoolExecutor() as pool:
        future = pool.submit(c.get, f'/_commons/authorize?target=trip.example.test&state={state}',
                             headers={'Cookie': f'{SESSION}={central}'})
        assert paused.wait(timeout=3)
        response = c.post('/_commons/logout', headers={'Origin': 'https://apps.example.test', 'Cookie': f'{SESSION}={central}'},
                          data={'csrf': auth.sessions.get(central)['csrf']})
        assert response.status_code == 204
        resume.set()
        result = future.result(timeout=3)
    assert not auth.families.get(family)
    if result.status_code == 303:
        ticket = parse_qs(urlsplit(result.headers['location']).query)['code'][0]
        assert c.get('/_commons/complete', params={'code': ticket}, headers={
            'Host': 'trip.example.test', 'Origin': 'https://trip.example.test', 'Cookie': f'{LOGIN}={state}'}).status_code == 401
    assert c.get('/hello', headers={'Host': 'trip.example.test', 'Cookie': f'{SESSION}={child}'}).status_code == 303


def test_login_budget_bounds_unauthenticated_pending_state(hosted):
    c, api = hosted
    assert api.hosted_auth.login_budget.maximum == 600
    api.hosted_auth.login_budget.maximum = 2
    assert c.get('/_commons/login').status_code == 307
    assert c.get('/_commons/login').status_code == 307
    response = c.get('/_commons/login')
    assert response.status_code == 429
    assert response.headers['retry-after'] == '60'
    assert len(api.hosted_auth.pending.entries) == 2


def test_validation_never_echoes_commands(hosted):
    c, api = hosted
    response = c.post('/api/apps/trip/steward', headers=bearer(), json={'instruction': 'synthetic-sensitive-command'})
    assert response.status_code == 422
    assert 'synthetic-sensitive-command' not in response.text
    assert '"input"' not in response.text


def test_upstream_auth_has_global_budget_and_concurrency_bound(hosted):
    from fastapi import HTTPException
    c, api = hosted
    auth = HostedAuth(api.settings, api.store)
    assert auth.auth_budget.maximum == 6000
    auth.auth_budget.maximum = 0
    with pytest.raises(HTTPException) as error:
        auth.user('bad-token')
    assert error.value.status_code == 429
    auth.auth_budget.maximum = 10
    for _ in range(16):
        assert auth.auth_slots.acquire(blocking=False)
    with pytest.raises(HTTPException) as error:
        auth.user('bad-token')
    assert error.value.status_code == 503


@pytest.mark.parametrize('client_id,accepted', [(None, True), ('20000000-0000-4000-8000-000000000001', True), ('20000000-0000-4000-8000-000000000002', False)])
def test_upstream_verified_oauth_tokens_require_official_client(hosted, monkeypatch, client_id, accepted):
    import base64
    c, api = hosted
    auth = HostedAuth(api.settings, api.store)
    class Verified:
        status_code = 200
        def json(self):
            return {'id': OWNER, 'role': 'authenticated', 'is_anonymous': False,
                    'user_metadata': {'client_id': api.settings.mcp_client_id}}
    claims = {'sub': OWNER, 'iss': api.settings.supabase_url + '/auth/v1', 'aud': 'authenticated', 'role': 'authenticated'}
    if client_id is not None:
        claims['client_id'] = client_id
    token = 'header.' + base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip('=') + '.signature'
    def get(self, url, **kwargs):
        assert kwargs['headers']['Authorization'] == 'Bearer ' + token
        return Verified()
    monkeypatch.setattr('httpx.Client.get', get)
    assert auth.user(token) == (OWNER if accepted else None)


def test_creator_permission_tracks_live_commons_admin_check(hosted, monkeypatch):
    c, api = hosted
    auth = HostedAuth(api.settings, api.store)
    current = {'admin': True, 'id': OWNER}
    class AdminResponse:
        @property
        def status_code(self):
            return 200 if current['admin'] else 403
        def json(self):
            return {'id': current['id']}
    def get(self, url, **kwargs):
        assert url == 'https://api.example.test/admin/session'
        assert kwargs['headers'] == {'Authorization': 'Bearer owner-token'}
        return AdminResponse()
    monkeypatch.setattr('httpx.Client.get', get)
    assert auth.can_create('owner-token', OWNER)
    current['admin'] = False
    assert not auth.can_create('owner-token', OWNER)
    current['admin'] = True
    current['id'] = OTHER
    assert not auth.can_create('owner-token', OWNER)


def test_app_cookie_cannot_log_out_central_family(hosted):
    c, api = hosted
    auth = api.hosted_auth
    central = auth.new_session('apps.example.test', 'owner-token')
    family = auth.sessions.get(central)['family']
    child = auth.new_session('trip.example.test', 'owner-token', family)
    response = c.post('/_commons/logout', headers={'Origin': 'https://apps.example.test', 'Cookie': f'{SESSION}={child}'})
    assert response.status_code == 204
    assert auth.families.get(family)
    assert auth.sessions.get(central) and auth.sessions.get(child)


def test_private_request_validates_identity_once(hosted, monkeypatch):
    c, api = hosted
    calls = []
    def user(token):
        calls.append(token)
        return OWNER
    monkeypatch.setattr(api.hosted_auth, 'user', user)
    key = api.hosted_auth.new_session('trip.example.test', 'owner-token')
    for _ in range(2):
        assert c.get('/hello', headers={'Cookie': f'{SESSION}={key}', 'Host': 'trip.example.test'}).status_code == 200
    assert calls == ['owner-token', 'owner-token']


def test_bearer_needs_backend_caller_secret(hosted):
    c, api = hosted
    assert c.get('/api/apps', headers=bearer()).status_code == 200
    missing = {'Authorization': 'Bearer owner-token'}
    rejected = c.get('/api/apps', headers=missing)
    assert rejected.status_code == 401 and rejected.json()['detail'] == 'Apps caller not recognized'
    assert c.get('/api/apps', headers={**missing, 'X-Commons-Apps-Caller': 'c' * 63 + 'd'}).status_code == 401
    assert c.put('/api/apps/trip/routes/web', json={'port': 3001},
                 headers={'Authorization': 'Bearer app-key'}).status_code == 401


def test_private_routes_default_to_contributors(hosted):
    c, api = hosted
    host = 'trip--dev.example.test'
    record = api.store.get('trip'); record['members'][OTHER] = 'contributor'
    record['routes']['dev'] = {'port': 5173, 'public': False}; api.store.put(record)
    def status(token):
        key = api.hosted_auth.new_session(host, token)
        return c.get('/hello', headers={'Host': host, 'Cookie': f'{SESSION}={key}'}).status_code
    assert status('viewer-token') == 403
    assert status('other-token') == 200
    assert status('owner-token') == 200
    assert c.put('/api/apps/trip/routes/dev', json={'port': 5173, 'viewers': True}, headers=bearer()).status_code == 200
    assert status('viewer-token') == 200


def test_another_apps_page_cannot_use_a_members_cookie(hosted):
    c, api = hosted
    host = 'trip.example.test'
    key = api.hosted_auth.new_session(host, 'viewer-token')
    base = {'Host': host, 'Cookie': f'{SESSION}={key}'}
    for name in ('sec-fetch-site', 'sec-fetch-mode'):
        c.headers.pop(name)
    def status(**headers):
        return c.get('/hello', headers={**base, **headers}).status_code
    assert status(Origin='https://evil.example.test') == 403
    assert status(Origin='https://evil--trip.example.test') == 403
    assert status(Origin='https://trip.evil.example.test') == 403
    assert status(Origin='http://trip.example.test') == 403
    assert status(Origin='null') == 403
    assert status(**{'Sec-Fetch-Site': 'same-site', 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Dest': 'script'}) == 403
    assert status(**{'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors'}) == 403
    framed = {'Sec-Fetch-Site': 'same-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'iframe'}
    assert status(**framed, Referer='https://evil.example.test/') == 403
    assert status(**framed) == 403
    assert status(**framed, Referer='https://trip--api.example.test/') == 200
    # Without Fetch Metadata, missing-context safe reads rely on response isolation.
    assert status() == 200
    assert status(Referer='https://evil.example.test/page') == 403
    assert status(Referer='https://trip.example.test/page') == 200
    # Same app, own services, same-origin requests and plain navigations work.
    assert status(Origin='https://trip.example.test') == 200
    assert status(Origin='https://trip--api.example.test') == 200
    assert status(**{'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors'}) == 200
    assert status(**{'Sec-Fetch-Site': 'same-site', 'Sec-Fetch-Mode': 'navigate'}) == 200
    assert status(**{'Sec-Fetch-Site': 'none', 'Sec-Fetch-Mode': 'navigate'}) == 200
    # Public routes carry no member identity, so they need no origin check.
    record = api.store.get('trip'); record['routes']['default']['public'] = True; api.store.put(record)
    assert status(Origin='https://evil.example.test') == 200


@pytest.mark.parametrize('method', ['POST', 'PUT', 'DELETE', 'PATCH'])
def test_legacy_browser_fallback_never_authorizes_mutations(hosted, method):
    c, api = hosted
    for header in ('sec-fetch-site', 'sec-fetch-mode'):
        c.headers.pop(header)
    key = api.hosted_auth.new_session('trip.example.test', 'owner-token')
    response = c.request(method, '/hello', headers={
        'Host': 'trip.example.test', 'Cookie': f'{SESSION}={key}',
        'X-Commons-Request-Method': 'GET',
    })
    assert response.status_code == 403


def test_legacy_browser_fallback_requires_origin_for_websocket(hosted):
    from starlette.websockets import WebSocketDisconnect

    c, api = hosted
    for header in ('sec-fetch-site', 'sec-fetch-mode'):
        c.headers.pop(header)
    key = api.hosted_auth.new_session('trip.example.test', 'owner-token')
    headers = {'Host': 'trip.example.test', 'Cookie': f'{SESSION}={key}'}
    with pytest.raises(WebSocketDisconnect) as error, c.websocket_connect('/socket', headers=headers):
        pass
    assert error.value.code == 1008


def test_private_proxy_isolation(hosted):
    c, api = hosted
    host = 'trip.example.test'
    key = api.hosted_auth.new_session(host, 'owner-token')
    headers = {'Host': host, 'Cookie': f'{SESSION}={key}'}
    private = c.get('/hello', headers=headers)
    assert private.headers['cross-origin-resource-policy'] == 'same-origin'
    assert private.headers['cache-control'] == 'private, no-store'
    assert "frame-ancestors 'self'" in private.headers.get_list('content-security-policy')
    record = api.store.get('trip'); record['routes']['default']['public'] = True; api.store.put(record)
    assert 'cross-origin-resource-policy' not in c.get('/hello', headers=headers).headers


EDGE_SECRET = 'e' * 64
EDGE_PATH = '/api/internal/edge/authorize'
TRIP_HOST = 'trip.example.test'


@pytest.fixture
def edge(hosted, monkeypatch):
    c, api = hosted
    monkeypatch.setenv('APPS_EDGE_AUTH_SECRET', EDGE_SECRET)
    settings = Settings.load()
    monkeypatch.setattr(api, 'settings', settings)
    monkeypatch.setattr(api.hosted_auth, 'settings', settings)
    record = api.store.get("trip")
    api.store.put({**record, "runtime": "edge"})
    return c, api


def edge_check(c, secret=EDGE_SECRET, **fields):
    browser = {'host': TRIP_HOST, 'method': 'GET', 'path': '/dashboard', **fields}
    return c.post(EDGE_PATH, headers={'X-Commons-Edge-Auth': secret}, json=browser)


def test_edge_disabled(hosted):
    c, _ = hosted
    assert edge_check(c).status_code == 404
    response = c.get('/_commons/login', headers={
        'X-Commons-Edge-Auth': EDGE_SECRET, 'X-Commons-Edge-Host': TRIP_HOST,
    })
    assert response.status_code == 404
    assert LOGIN not in response.cookies


def test_edge_secret_required_before_parsing_body(edge):
    c, _ = edge
    assert c.post(EDGE_PATH, content='{').status_code == 403
    assert edge_check(c, secret='invalid').status_code == 403
    assert c.post(EDGE_PATH, headers=[
        ('X-Commons-Edge-Auth', EDGE_SECRET), ('X-Commons-Edge-Auth', EDGE_SECRET),
    ], json={}).status_code == 403
    assert c.post(EDGE_PATH, headers={'X-Commons-Edge-Auth': EDGE_SECRET}, content='{').status_code == 422


def test_edge_private_route_requires_sign_in(edge):
    c, _ = edge
    redirect = edge_check(c)
    assert redirect.json() == {'action': 'redirect', 'location': '/_commons/login'}
    assert redirect.headers['cache-control'] == 'no-store'
    assert edge_check(c, method='POST', origin=f'https://{TRIP_HOST}').json()['status'] == 401
    assert edge_check(c, upgrade='websocket', origin=f'https://{TRIP_HOST}').json()['status'] == 401
    assert edge_check(c, host='unknown.example.test').json()['status'] == 403


@pytest.fixture
def public_edge(edge):
    _, api = edge
    record = api.store.get('trip')
    record['routes']['default']['public'] = True
    api.store.put(record)
    return edge


@pytest.mark.parametrize('method', ['GET', 'POST'])
def test_public_edge_allows_anonymous_requests(public_edge, method):
    c, _ = public_edge
    assert edge_check(c, method=method, origin='https://sibling.example.test').json() == {
        'action': 'allow', 'role': 'public', 'user_id': None, 'public_route': True,
    }


@pytest.mark.parametrize(('token', 'role', 'who'), [
    ('other-token', 'member', OTHER),
    ('owner-token', 'owner', OWNER),
    ('viewer-token', 'member', VIEWER),
    ('expired-token', 'public', None),
])
def test_public_edge_browser_identity(public_edge, token, role, who):
    c, api = public_edge
    session = api.hosted_auth.new_session(TRIP_HOST, token)
    response = edge_check(c, cookie=f'{SESSION}={session}', method='POST', origin=f'https://{TRIP_HOST}')
    assert response.json() == {
        'action': 'allow', 'role': role, 'user_id': who, 'public_route': True,
    }


@pytest.mark.parametrize('fields', [{'method': 'POST'}, {'upgrade': 'websocket'}])
def test_public_edge_rejects_cross_origin_session_before_verification(public_edge, monkeypatch, fields):
    c, api = public_edge
    session = api.hosted_auth.new_session(TRIP_HOST, 'owner-token')

    def unexpected_lookup(_token):
        pytest.fail('Cross-origin request reached user verification')

    monkeypatch.setattr(api.hosted_auth, 'user', unexpected_lookup)
    response = edge_check(c, cookie=f'{SESSION}={session}', origin='https://sibling.example.test', **fields)
    assert response.json() == {'action': 'deny', 'status': 403, 'detail': 'Origin denied'}


@pytest.mark.parametrize('make_private', [False, True])
def test_public_edge_rechecks_session_and_visibility(public_edge, monkeypatch, make_private):
    c, api = public_edge
    auth = api.hosted_auth
    session = auth.new_session(TRIP_HOST, 'owner-token')

    def revoke(_token):
        auth.sessions.get(session, consume=True)
        if make_private:
            record = api.store.get('trip')
            record['routes']['default']['public'] = False
            api.store.put(record)
        return OWNER

    monkeypatch.setattr(auth, 'user', revoke)
    decision = edge_check(c, cookie=f'{SESSION}={session}').json()
    if make_private:
        assert decision == {'action': 'redirect', 'location': '/_commons/login'}
    else:
        assert decision == {'action': 'allow', 'role': 'public', 'user_id': None, 'public_route': True}


@pytest.mark.parametrize(('token', 'role', 'who'), [
    ('other-token', 'member', OTHER),
    ('owner-token', 'owner', OWNER),
])
def test_public_edge_allows_verified_mcp_callers(public_edge, token, role, who):
    c, api = public_edge
    credentials = {'apps_caller': CALLER, 'authorization': f'Bearer {token}'}
    assert edge_check(c, method='POST', **credentials).json() == {
        'action': 'allow', 'role': role, 'user_id': who, 'public_route': True, 'caller': 'mcp',
    }
    record = api.store.get('trip')
    record['status'] = 'maintenance'
    api.store.put(record)
    assert edge_check(c, **credentials).status_code == 503


def test_edge_membership_and_origin_checks(edge):
    c, api = edge
    auth = api.hosted_auth
    viewer_cookie = f'{SESSION}={auth.new_session(TRIP_HOST, "viewer-token")}'
    owner_cookie = f'{SESSION}={auth.new_session(TRIP_HOST, "owner-token")}'
    other_cookie = f'{SESSION}={auth.new_session(TRIP_HOST, "other-token")}'
    portal_cookie = f'{SESSION}={auth.new_session(api.settings.portal, "owner-token")}'

    assert edge_check(c, cookie=viewer_cookie).json() == {
        'action': 'allow', 'role': 'member', 'user_id': VIEWER, 'public_route': False,
    }
    assert edge_check(c, cookie=owner_cookie, method='POST', origin=f'https://{TRIP_HOST}').json() == {
        'action': 'allow', 'role': 'owner', 'user_id': OWNER, 'public_route': False,
    }
    for fields in [
        {'method': 'POST'},
        {'method': 'POST', 'origin': 'https://sibling.example.test'},
        {'upgrade': 'websocket'},
        {'sec_fetch_site': 'same-site', 'sec_fetch_mode': 'navigate', 'sec_fetch_dest': 'iframe'},
    ]:
        assert edge_check(c, cookie=owner_cookie, **fields).json()['status'] == 403
    assert edge_check(c, cookie=owner_cookie, method='POST', referer=f'https://{TRIP_HOST}/page').json()['action'] == 'allow'
    assert edge_check(c, cookie=portal_cookie).json()['action'] == 'redirect'
    assert edge_check(c, cookie=other_cookie).json()['status'] == 403

    record = api.store.get('trip')
    record['routes']['default']['viewers'] = False
    api.store.put(record)
    assert edge_check(c, cookie=viewer_cookie).json()['role'] == 'member'


def test_edge_revalidates_route_membership_after_user_lookup(edge, monkeypatch):
    c, api = edge
    key = api.hosted_auth.new_session(TRIP_HOST, 'viewer-token')

    def revoke(_token):
        record = api.store.get('trip')
        del record['members'][VIEWER]
        api.store.put(record)
        return VIEWER

    monkeypatch.setattr(api.hosted_auth, 'user', revoke)
    assert edge_check(c, cookie=f'{SESSION}={key}').json()['status'] == 403


def test_edge_relay_requires_trusted_app_host(edge):
    c, _ = edge
    headers = {'X-Commons-Edge-Host': TRIP_HOST}
    assert c.get('/_commons/login', headers=headers).status_code == 403
    assert c.get('/_commons/login', headers={**headers, 'X-Commons-Edge-Auth': 'invalid'}).status_code == 403
    trusted = {**headers, 'X-Commons-Edge-Auth': EDGE_SECRET}
    for bad_host in ('unknown.example.test', 'apps.example.test', 'trip.example.test:443'):
        assert c.get('/_commons/login', headers={**trusted, 'X-Commons-Edge-Host': bad_host}).status_code == 400
    assert c.get('/_commons/login', headers={**trusted, 'Host': TRIP_HOST}).status_code == 404
    duplicate = [*trusted.items(), ('X-Commons-Edge-Host', TRIP_HOST)]
    assert c.get('/_commons/login', headers=duplicate).status_code == 400


def test_edge_relay_completes_host_bound_ticket_and_logout(edge):
    c, api = edge
    headers = {'X-Commons-Edge-Auth': EDGE_SECRET, 'X-Commons-Edge-Host': TRIP_HOST}
    start = c.get('/_commons/login', headers=headers)
    assert start.status_code == 307
    assert start.headers['location'].startswith('https://apps.example.test/_commons/authorize?')
    assert parse_qs(urlsplit(start.headers['location']).query)['target'] == [TRIP_HOST]
    state = start.cookies[LOGIN]

    portal_key = api.hosted_auth.new_session(api.settings.portal, 'owner-token')
    c.cookies.clear()
    authorize = c.get(start.headers['location'], headers={'Cookie': f'{SESSION}={portal_key}'})
    assert authorize.status_code == 303
    complete_url = urlsplit(authorize.headers['location'])
    assert complete_url.hostname == TRIP_HOST

    def complete():
        return c.get(f'{complete_url.path}?{complete_url.query}', headers={**headers, 'Cookie': f'{LOGIN}={state}'})

    complete_response = complete()
    assert complete_response.status_code == 303
    assert complete_response.headers['location'] == '/'
    assert len(complete_response.headers.get_list('set-cookie')) == 2
    session_cookie = f'{SESSION}={complete_response.cookies[SESSION]}'
    assert complete().status_code == 401
    assert edge_check(c, cookie=session_cookie).json()['user_id'] == OWNER
    assert c.post('/_commons/logout', headers={
        **headers, 'Cookie': session_cookie, 'Origin': 'https://sibling.example.test',
    }).status_code == 403
    assert c.post('/_commons/logout', headers={
        **headers, 'Cookie': session_cookie, 'Origin': f'https://{TRIP_HOST}',
    }).status_code == 204
    assert edge_check(c, cookie=session_cookie).json()['action'] == 'redirect'


def test_edge_blocks_maintenance_apps(edge):
    c, api = edge
    owner_cookie = f'{SESSION}={api.hosted_auth.new_session(TRIP_HOST, "owner-token")}'
    record = api.store.get('trip')
    record['status'] = 'maintenance'
    api.store.put(record)

    private_res = edge_check(c, cookie=owner_cookie)
    assert private_res.status_code == 503
    assert private_res.headers['cache-control'] == 'no-store'

    record['routes']['default']['public'] = True
    api.store.put(record)
    public_res = edge_check(c)
    assert public_res.status_code == 503
    assert public_res.headers['cache-control'] == 'no-store'


@pytest.mark.parametrize(('credential', 'token', 'status'), [
    ('invalid', 'Bearer owner-token', 403),
    ('', 'Bearer owner-token', 403),
    (CALLER, None, 401),
    (CALLER, 'Basic owner-token', 401),
    (CALLER, 'Bearer ', 401),
    (CALLER, 'Bearer unknown-token', 401),
    (CALLER, 'Bearer other-token', 403),
])
def test_edge_mcp_refuses_invalid_credentials_and_nonmembers(edge, credential, token, status):
    c, api = edge
    session = api.hosted_auth.new_session(TRIP_HOST, 'owner-token')
    response = edge_check(c, apps_caller=credential, authorization=token, cookie=f'{SESSION}={session}')
    assert response.json()['action'] == 'deny'
    assert response.json()['status'] == status


def test_edge_mcp_requires_configured_caller_secret(edge, monkeypatch):
    from dataclasses import replace

    c, api = edge
    monkeypatch.setattr(api, 'settings', replace(api.settings, caller_secret=''))
    response = edge_check(c, apps_caller=CALLER, authorization='Bearer owner-token')
    assert response.json()['status'] == 403


def test_edge_mcp_rechecks_route_policy_and_marks_only_the_verified_caller(edge):
    c, api = edge
    credentials = {'apps_caller': CALLER, 'authorization': 'Bearer viewer-token'}
    assert edge_check(c, method='POST', **credentials).json() == {
        'action': 'allow', 'role': 'member', 'user_id': VIEWER, 'public_route': False, 'caller': 'mcp',
    }
    session = api.hosted_auth.new_session(TRIP_HOST, 'owner-token')
    assert edge_check(c, authorization=credentials['authorization'], cookie=f'{SESSION}={session}').json() == {
        'action': 'allow', 'role': 'owner', 'user_id': OWNER, 'public_route': False,
    }
    assert edge_check(c, authorization=credentials['authorization']).json()['action'] == 'redirect'

    record = api.store.get('trip')
    record['routes']['default']['viewers'] = False
    api.store.put(record)
    assert edge_check(c, **credentials).json()['role'] == 'member'

    record['routes']['default']['viewers'] = True
    record['status'] = 'maintenance'
    api.store.put(record)
    assert edge_check(c, **credentials).status_code == 503

def edge_entry(slug="trip", visibility="private"):
    return {
        "slug": slug, "host": f"{slug}.cozycommons.dev", "binding": slug.upper().replace("-", "_"),
        "project_dir": f"projects/{slug}", "owner": OWNER, "visibility": visibility,
    }


def write_edge_manifest(path, *entries):
    path.write_text(json.dumps({"apps": entries}))
    return path


def configure_edge_manifest(api, monkeypatch, path):
    monkeypatch.setenv("APPS_EDGE_MANIFEST", str(path))
    monkeypatch.setenv("APPS_EDGE_AUTH_SECRET", EDGE_SECRET)
    settings = Settings.load()
    monkeypatch.setattr(api, "settings", settings)
    monkeypatch.setattr(api.hosted_auth, "settings", settings)


@pytest.mark.parametrize("visibility", ["private", "public"])
def test_edge_manifest_registers_and_authorizes(hosted_api, tmp_path, monkeypatch, visibility):
    api = hosted_api
    path = write_edge_manifest(tmp_path / "manifest.json", edge_entry(visibility=visibility))
    configure_edge_manifest(api, monkeypatch, path)
    with TestClient(api.app, base_url="https://apps.example.test") as c:
        record = api.store.get("trip")
        assert record["owner"] == OWNER
        assert record["members"] == {OWNER: "owner"}
        assert record["runtime"] == "edge"
        assert record["status"] == "running"
        assert record["created_at"] <= record["updated_at"]
        assert record["routes"] == {"default": {
            "port": 443, "public": visibility == "public", "viewers": True,
        }}
        if visibility == "public":
            assert edge_check(c).json() == {
                "action": "allow", "role": "public", "user_id": None, "public_route": True,
            }
        else:
            assert edge_check(c).json()["action"] == "redirect"
            session = api.hosted_auth.new_session(TRIP_HOST, "owner-token")
            assert edge_check(c, cookie=f"{SESSION}={session}").json() == {
                "action": "allow", "role": "owner", "user_id": OWNER, "public_route": False,
            }


@pytest.mark.parametrize("runtime", [None, "edge"])
def test_edge_manifest_updates_existing_app_with_steward(hosted_api, tmp_path, monkeypatch, runtime):
    api = hosted_api
    assert api.steward is not None
    existing = {
        "name": "workout", "owner": OWNER, "status": "maintenance",
        "members": {VIEWER: "viewer", OTHER: "contributor"},
        "routes": {"default": {"port": 443, "public": True, "viewers": True}},
        "created_at": 123,
    }
    if runtime is not None:
        existing["runtime"] = runtime
    api.store.put(existing)
    path = write_edge_manifest(tmp_path / "manifest.json", edge_entry("workout"))
    configure_edge_manifest(api, monkeypatch, path)
    with TestClient(api.app, base_url="https://apps.example.test") as c:
        record = api.store.get("workout")
        assert record["runtime"] == "edge"
        assert "sandbox_id" not in record
        assert record["members"] == {OWNER: "owner", VIEWER: "member", OTHER: "contributor"}
        assert record["routes"]["default"] == {"port": 443, "public": False, "viewers": True}
        assert record["status"] == "running"
        assert record["created_at"] == 123
        assert c.get("/api/apps/workout/status", headers=bearer()).json()["status"] == "running"
        host = "workout.example.test"
        assert edge_check(c, host=host).json()["action"] == "redirect"
        session = api.hosted_auth.new_session(host, "viewer-token")
        assert edge_check(c, host=host, cookie=f"{SESSION}={session}").json() == {
            "action": "allow", "role": "member", "user_id": VIEWER, "public_route": False,
        }
        reconcile_edge_apps(api.store, path)
        assert api.store.get("workout") == record


@pytest.mark.parametrize("entry", [
    None,
    {"slug": "apps"},
    {"slug": "cc-app-edge"},
    {"host": "INVALID.cozycommons.dev"},
    {"binding": "invalid"},
    {"binding": "TRIP"},
    {"project_dir": "projects/other"},
    {"slug": "Not-A-Slug"},
    {"owner": "not-a-uuid"},
    {"visibility": "members"},
    {"visibility": "contributors"},
    {"visibility": []},
    {"slug": "trip"},
])
def test_edge_manifest_validates_all_entries_before_writing(tmp_path, entry):
    store = Store(tmp_path / "registry.sqlite3")
    valid = edge_entry()
    invalid = {**edge_entry(entry.get("slug", "invalid")), **entry} if entry is not None else None
    manifest = write_edge_manifest(tmp_path / "manifest.json", valid, invalid)
    with pytest.raises(ValueError, match="Invalid edge app manifest entry at index 1"):
        reconcile_edge_apps(store, manifest)
    assert store.all() == []


def test_invalid_edge_manifest_prevents_hosted_startup(hosted_api, tmp_path, monkeypatch):
    manifest = write_edge_manifest(tmp_path / "manifest.json", {"slug": "trip"})
    configure_edge_manifest(hosted_api, monkeypatch, manifest)
    with pytest.raises(ValueError, match="Invalid edge app manifest entry"):
        with TestClient(hosted_api.app, base_url="https://apps.example.test"):
            pytest.fail("Started with an invalid manifest")
    assert hosted_api.store.all() == []



@pytest.mark.parametrize(("overrides", "error"), [
    ({"runtime": "boat"}, "Refusing to convert"),
    ({"runtime": "docker"}, "Refusing to convert"),
    ({"sandbox_id": "sandbox"}, "Refusing to convert"),
    ({"allocation_key": "allocation"}, "Refusing to convert"),
    ({"routes": {"default": {"port": 3000}}}, "Refusing to convert"),
    ({"runtime": "edge", "owner": OTHER}, "Conflicting owner"),
    ({"runtime": "edge", "members": {OTHER: "owner"}}, "Conflicting owner"),
    ({"owner": None, "members": {OTHER: "owner"}}, "Conflicting owner"),
])
def test_edge_registry_collision_leaves_all_records_unchanged(tmp_path, overrides, error):
    store = Store(tmp_path / "registry.sqlite3")
    existing = {
        "name": "workout", "owner": OWNER, "members": {OWNER: "owner"},
        "routes": {"default": {"port": 443}}, **overrides,
    }
    store.put(existing)
    manifest = write_edge_manifest(tmp_path / "manifest.json", edge_entry(), edge_entry("workout"))
    with pytest.raises(ValueError, match=error):
        reconcile_edge_apps(store, manifest)
    assert store.all() == [existing]


def test_edge_registry_write_failure_rolls_back_batch(tmp_path):
    store = Store(tmp_path / "registry.sqlite3")
    store.db.execute("""
        CREATE TRIGGER reject_workout BEFORE INSERT ON apps WHEN NEW.name = 'workout'
        BEGIN SELECT RAISE(ABORT, 'test write failure'); END
    """)
    manifest = write_edge_manifest(tmp_path / "manifest.json", edge_entry(), edge_entry("workout"))
    with pytest.raises(sqlite3.IntegrityError, match="test write failure"):
        reconcile_edge_apps(store, manifest)
    assert store.all() == []


@pytest.mark.parametrize("error", [FileNotFoundError, PermissionError])
def test_hosted_startup_requires_readable_default_manifest(hosted_api, monkeypatch, error):
    monkeypatch.delenv("APPS_EDGE_MANIFEST")
    settings = Settings.load()
    assert settings.edge_manifest == Path("/app/edge_apps.json")
    monkeypatch.setattr(hosted_api, "settings", settings)

    def fail_read(path):
        assert path == settings.edge_manifest
        raise error(path)

    monkeypatch.setattr(Path, "read_text", fail_read)
    with pytest.raises(error):
        with TestClient(hosted_api.app, base_url="https://apps.example.test"):
            pytest.fail("Started without a readable manifest")


def test_edge_app_uses_only_edge_ingress_and_is_preserved_in_registry_export(edge):
    c, api = edge
    assert TRIP_HOST not in proxy_config(api.store.all(), api.settings)
    record = api.store.get("trip")
    record["routes"]["default"]["port"] = 443
    api.store.put(record)
    session = api.hosted_auth.new_session(TRIP_HOST, "owner-token")
    headers = {"Cookie": f"{SESSION}={session}"}
    for path in ("/dashboard", "/_commons/login"):
        assert c.get(f"https://{TRIP_HOST}{path}", headers=headers).status_code == 404
    assert c.get("/_commons/login", headers={
        "X-Commons-Edge-Auth": EDGE_SECRET, "X-Commons-Edge-Host": TRIP_HOST,
    }).status_code == 307
    assert edge_check(c, cookie=headers["Cookie"]).json()["action"] == "allow"
    exported, = api.store.backup_registry("today")["apps"]
    assert exported["runtime"] == "edge"
    assert exported["routes"]["default"] == record["routes"]["default"]


def test_edge_authorize_rejects_boat_routes(edge):
    c, api = edge
    record = api.store.get("trip")
    api.store.put({**record, "runtime": "boat"})
    assert edge_check(c).json()["status"] == 403
    assert edge_check(c, apps_caller=CALLER, authorization="Bearer owner-token").json()["status"] == 403


def test_reconcile_upgrades_legacy_cloudflare_workout_record(tmp_path):
    store = Store(tmp_path / "registry.sqlite3")
    owner = "51b9ec82-a8a8-4ca8-8a4a-764fc437112b"
    friend = "11111111-1111-4111-8111-111111111111"
    store.put({
        "name": "workout",
        "status": "running",
        "runtime": "cloudflare",
        "worker": "workout",
        "allocation_key": "cf-worker-workout",
        "members": {owner: "owner", friend: "contributor"},
        "routes": {"default": {"port": 8080, "public": False, "viewers": False}},
    })
    manifest = tmp_path / "apps.json"
    manifest.write_text(json.dumps({"apps": [{
        "slug": "workout",
        "host": "workout.cozycommons.dev",
        "binding": "WORKOUT",
        "project_dir": "projects/workout",
        "owner": owner,
        "visibility": "private",
    }]}))
    reconcile_edge_apps(store, manifest)
    upgraded = store.get("workout")
    assert upgraded["runtime"] == "edge"
    assert upgraded["status"] == "running"
    assert "allocation_key" not in upgraded
    assert upgraded["members"] == {owner: "owner", friend: "contributor"}
    assert upgraded["routes"]["default"] == {"port": 443, "public": False, "viewers": True}


def test_public_edge_mcp_grants_default_membership(public_edge):
    c, _ = public_edge
    assert edge_check(c, apps_caller=CALLER, authorization='Bearer other-token').json() == {
        'action': 'allow', 'role': 'member', 'user_id': OTHER, 'public_route': True, 'caller': 'mcp',
    }


def test_internal_admin_app_roles(edge, tmp_path, monkeypatch):
    from dataclasses import replace

    c, api = edge
    manifest = write_edge_manifest(tmp_path / 'apps.json', edge_entry())
    reconcile_edge_apps(api.store, manifest)
    path = '/api/internal/admin/apps'
    credentials = {**bearer('other-token'), 'X-Commons-Apps-Caller': CALLER}
    assert c.get(path, headers={'Authorization': 'Bearer owner-token'}).status_code == 403
    assert c.get(path, headers={**credentials, 'X-Commons-Apps-Caller': 'wrong'}).status_code == 403
    assert c.get(path, headers={**credentials, 'Authorization': 'Bearer invalid'}).status_code == 401
    assert c.get(path, headers=credentials).json()['apps'][0] == {
        'name': 'trip', 'url': f'https://{TRIP_HOST}', 'owner': OWNER,
        'visibility': 'private', 'status': 'running', 'members': {OWNER: 'owner', VIEWER: 'member'},
    }
    members = path + '/trip/members/'
    assert c.put(members + OTHER, headers=credentials, json={'role': 'owner'}).json()['members'][OTHER] == 'owner'
    reconcile_edge_apps(api.store, manifest)
    assert api.store.get('trip')['members'][OTHER] == 'owner'
    assert c.put(members + OWNER, headers=credentials, json={'role': 'member'}).status_code == 400
    assert c.put(members + OTHER, headers=credentials, json={'role': 'none'}).status_code == 200
    assert c.put(members + VIEWER, headers=credentials, json={'role': 'viewer'}).status_code == 422
    assert c.put(members + 'invalid', headers=credentials, json={'role': 'member'}).status_code == 422
    monkeypatch.setattr(api, 'settings', replace(api.settings, caller_secret=''))
    assert c.get(path, headers=credentials).status_code == 404
