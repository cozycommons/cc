import base64
import hashlib
import importlib
import json
import re
import sqlite3
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import replace
from html.parser import HTMLParser
from pathlib import Path
from threading import Event
from urllib.parse import urlsplit, parse_qs
from uuid import UUID

import httpx
import pytest
from fastapi.testclient import TestClient

from app_runtime.core import Store
from app_runtime.edge_apps import reconcile_edge_apps
from app_runtime.hosted_auth import HostedAuth, LOGIN, SESSION
from app_runtime.sessions import Sessions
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
                       'APPS_MANAGER_CALLER_SECRET': CALLER,
                       'APPS_STATE': str(tmp_path)}.items():
        monkeypatch.setenv(key, value)
    sys.modules.pop('app_runtime.api', None)
    api = importlib.import_module('app_runtime.api')
    monkeypatch.setattr(api.hosted_auth, 'user', lambda token: {'owner-token': OWNER, 'viewer-token': VIEWER, 'other-token': OTHER}.get(token))
    monkeypatch.setattr(api.hosted_auth, 'is_admin', lambda token, user_id: token == 'owner-token' and user_id == OWNER)
    monkeypatch.setattr(api.hosted_auth, 'member_profiles', lambda *_: {'caller_is_admin': False, 'profiles': {}})
    yield api
    api.store.db.close()
    api.hosted_auth.sessions.db.close()
    sys.modules.pop('app_runtime.api', None)


@pytest.fixture
def hosted(hosted_api):
    api = hosted_api
    with TestClient(api.app, base_url='https://apps.example.test', follow_redirects=False) as c:
        created = c.post('/api/apps', json={'name': 'trip', 'viewers': True}, headers=bearer())
        assert created.status_code == 201, created.text
        record = api.store.get('trip')
        record['members'][VIEWER] = 'viewer'
        api.store.put(record)
        yield c, api


def bearer(token='owner-token'):
    return {'Authorization': 'Bearer ' + token, 'X-Commons-Apps-Caller': CALLER}

class LinkParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.links = set()

    def handle_starttag(self, tag, attrs):
        if tag == "a":
            href = dict(attrs).get("href")
            if href is not None:
                self.links.add(href)


def page_links(response):
    parser = LinkParser()
    parser.feed(response.text)
    return parser.links


def test_public_portal_pages_leave_apps_api_protected(hosted):
    c, _ = hosted
    for method, bookmark in [('GET', '/'), ('GET', '/?app=trip&notice=member_saved'), ('HEAD', '/')]:
        redirected = c.request(method, bookmark)
        assert redirected.status_code == 302
        assert redirected.headers['location'] == 'https://cozycommons.dev/'
        assert redirected.headers['cache-control'] == 'no-store'
    management = c.get('/manage')
    assert management.status_code == 200
    assert {'/_commons/login', 'https://cozycommons.dev'} <= page_links(management)
    assert 'Your Commons user ID' not in management.text
    assert "default-src 'none'" in management.headers['content-security-policy']

    connect = c.get('/connect')
    assert connect.status_code == 200
    assert {'https://api.cozycommons.dev/mcp'} <= page_links(connect)
    assert 'sign in to Cozy Commons with Google' in connect.text
    assert 'href="/favicon.svg"' in connect.text
    assert "img-src 'self'" in connect.headers['content-security-policy']

    setup = c.get('/agent-setup.txt')
    discovery = c.get('/llms.txt')
    for response in (setup, discovery):
        assert response.status_code == 200
        assert response.headers['content-type'].startswith('text/plain')
        assert 'MCP endpoint: https://api.cozycommons.dev/mcp' in response.text.splitlines()
        assert 'OAuth server metadata: https://api.cozycommons.dev/.well-known/oauth-authorization-server' in response.text.splitlines()
        assert 'Protected resource metadata: https://api.cozycommons.dev/.well-known/oauth-protected-resource/mcp' in response.text.splitlines()
    assert 'Browser setup: https://apps.cozycommons.dev/connect' in discovery.text.splitlines()
    assert 'Plain-text setup: https://apps.cozycommons.dev/agent-setup.txt' in discovery.text.splitlines()

    for content in (connect.text, setup.text, discovery.text):
        for instruction in ('list_projects', 'enable_project("workout")', 'workout_overview',
                            'commons:read', 'commons:edit', 'SQLite Durable Object',
                            'review and approve the requested permissions', 'claude mcp add --transport http cozy-commons',
                            'codex mcp login cozy-commons'):
            assert instruction in content
        for retired_tool in ('create_app', 'ask_app'):
            assert retired_tool not in content

    favicon = c.get('/favicon.svg')
    assert favicon.status_code == 200
    assert favicon.headers['content-type'] == 'image/svg+xml'
    assert "img-src 'self'" in favicon.headers['content-security-policy']

    assert c.get('/api/apps').status_code == 401
    assert c.post('/api/apps', json={'name': 'unauthorized'}).status_code == 401
    assert '/_commons/login' in page_links(c.get('/manage', headers=bearer('app-key')))
    assert c.post('/api/apps', json={'name': 'unauthorized'}, headers=bearer('viewer-token')).status_code == 403
    assert c.post('/api/apps/trip/exec', json={'command': 'id'}, headers=bearer('viewer-token')).status_code == 404


def test_mode_validation_and_no_local_fallback(monkeypatch):
    monkeypatch.setenv('APPS_MODE', 'typo')
    with pytest.raises(ValueError):
        Settings.load()
    monkeypatch.setenv('APPS_MODE', 'hosted')
    with pytest.raises(ValueError):
        Settings.load()


def test_creator_roles_and_cookies_cannot_manage_apis(hosted):
    c, api = hosted
    assert c.post('/api/apps', json={'name': 'new'}, headers=bearer('viewer-token')).status_code == 403
    assert c.post('/api/apps', json={'name': 'new'}, headers=bearer()).status_code == 201
    assert c.put(f'/api/apps/trip/members/{OTHER}', json={'role': 'contributor'}, headers=bearer()).status_code == 200
    assert c.put(f'/api/apps/trip/members/{OWNER}', json={'role': 'contributor'}, headers=bearer('other-token')).status_code == 403
    assert c.get('/api/apps', headers=bearer('app-key')).status_code == 401
    assert c.post('/api/apps', json={'name': 'oops'}, headers={'Authorization': 'Basic b3duZXI6b3duZXItdG9rZW4='}).status_code == 401
    key = api.hosted_auth.new_session('apps.example.test', 'owner-token')
    c.cookies.set(SESSION, key, domain='apps.example.test', path='/')
    assert c.get('/').headers['location'] == 'https://cozycommons.dev/'
    directory = c.get('/manage')
    assert directory.status_code == 200
    assert 'Your Commons user ID' in directory.text
    assert '<h2>Trip</h2>' in directory.text
    assert {'https://trip.example.test'} <= page_links(directory)
    assert 'Manage members' in directory.text
    assert 'Route visibility' in directory.text
    assert 'Connect an agent' in directory.text
    assert 'href="/favicon.svg"' in directory.text
    assert c.post('/api/apps', json={'name': 'oops'}).status_code == 401
    assert c.post('/api/apps', json={'name': 'oops'}, headers={**bearer(), 'Origin': 'https://trip.example.test'}).status_code == 403

@pytest.mark.parametrize(('action', 'fields'), [
    ('members', {'user_id': OTHER, 'role': 'contributor'}),
    ('routes', {'service': 'web', 'action': 'save', 'public': 'on'}),
])
def test_portal_forms_require_owner_host_bound_session_origin_and_csrf(edge, action, fields):
    c, api = edge
    auth = api.hosted_auth
    path = f'/apps/trip/{action}'

    def form(host, token):
        key = auth.new_session(host, token)
        return {'Cookie': f'{SESSION}={key}'}, {**fields, 'csrf': auth.sessions.get(key)['csrf']}

    snapshot = api.store.get('trip')
    cookie, data = form(api.settings.portal, 'owner-token')
    portal_origin = {'Origin': 'https://apps.example.test'}
    headers = {**cookie, **portal_origin}
    assert c.post(path, headers=cookie, data=data).status_code == 403
    assert c.post(path, headers={**cookie, 'Origin': 'https://trip.example.test'}, data=data).status_code == 403
    assert c.post(path, headers=[*headers.items(), *portal_origin.items()], data=data).status_code == 403
    assert c.post(path, headers=headers, data={**data, 'csrf': 'wrong'}).status_code == 403
    app_cookie, app_data = form(TRIP_HOST, 'owner-token')
    assert c.post(path, headers={**app_cookie, **portal_origin}, data=app_data).status_code == 401
    viewer, viewer_data = form(api.settings.portal, 'viewer-token')
    assert c.post(path, headers={**viewer, **portal_origin}, data=viewer_data).status_code == 403
    assert 'Route visibility' not in c.get('/manage', headers=viewer).text
    assert 'Manage members' not in c.get('/manage', headers=viewer).text
    assert api.store.get('trip') == snapshot

    assert c.post(path, headers=headers, data=data).status_code == 303
    saved = api.store.get('trip')
    if action == 'routes':
        assert saved['routes']['web'] == {'public': True, 'viewers': False}
        assert c.post(path, headers=headers, data={**data, 'action': 'remove'}).status_code == 303
        assert 'web' not in api.store.get('trip')['routes']
    else:
        assert saved['members'][OTHER] == 'contributor'
        owner_page = c.get('/manage', headers=cookie)
        assert f'aria-label="Remove Unnamed account · …{OTHER[-6:]}"' in owner_page.text
        assert c.post(path, headers=headers, data={**data, 'role': 'none'}).status_code == 303
        assert OTHER not in api.store.get('trip')['members']
    assert c.post('/_commons/logout', headers=headers, data={'csrf': 'wrong'}).status_code == 403
    assert c.post('/_commons/logout', headers=headers, data={'csrf': data['csrf']}).status_code == 204
    assert c.post(path, headers=headers, data=data).status_code == 401


def test_browser_ticket_host_state_origin_and_replay(edge):
    c, api = edge
    host = 'trip.example.test'
    started = c.get('/_commons/login', headers=relay_headers(host))
    state = started.cookies[LOGIN]
    assert 'Secure' in started.headers['set-cookie'] and 'HttpOnly' in started.headers['set-cookie']
    assert 'Domain=' not in started.headers['set-cookie']
    assert c.get(f'/_commons/authorize?target=evil.test&state={state}').status_code == 400
    session = api.hosted_auth.new_session('apps.example.test', 'owner-token')
    response = c.get(f'/_commons/authorize?target={host}&state={state}', headers={'Cookie': f'{SESSION}={session}'})
    assert response.status_code == 303
    ticket = parse_qs(urlsplit(response.headers['location']).query)['code'][0]
    assert 'owner-token' not in response.headers['location']
    headers = {**relay_headers(host), 'Cookie': f'{LOGIN}={state}'}
    installed = c.get('/_commons/complete', params={'code': ticket}, headers=headers)
    assert installed.status_code == 303
    assert c.get('/_commons/complete', params={'code': ticket}, headers=headers).status_code == 401
    app_session = installed.cookies[SESSION]
    anonymous_portal = c.get('/manage', headers={'Cookie': f'{SESSION}={app_session}'})
    assert anonymous_portal.status_code == 200
    assert '/_commons/login' in page_links(anonymous_portal)
    assert edge_check(c, host=host, cookie=f'{SESSION}={app_session}').json()['action'] == 'allow'
    assert c.get('/_commons/login', headers={'Host': 'evil.test', 'X-Forwarded-Host': host}).status_code == 404


@pytest.mark.parametrize("fetch_metadata", [True, False])
def test_fresh_app_sign_in_returns_to_requested_app(edge, monkeypatch, fetch_metadata):
    c, api = edge
    host = 'trip.example.test'
    app_login = c.get('/_commons/login', headers=relay_headers(host))
    app_state = app_login.cookies[LOGIN]
    central_authorize = c.get(urlsplit(app_login.headers['location']).path + '?' +
                               urlsplit(app_login.headers['location']).query,
                               headers={'Host': 'apps.example.test'})
    central_login = c.get(central_authorize.headers['location'], headers={'Host': 'apps.example.test'})
    oauth_state = central_login.cookies[LOGIN]

    class AuthResponse:
        status_code = 200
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
    complete = urlsplit(resumed.headers['location'])
    app_session = c.get(complete.path + '?' + complete.query, headers={
        **relay_headers(host), 'Cookie': f'{LOGIN}={app_state}',
    })
    assert app_session.status_code == 303
    assert app_session.headers['location'] == '/'
    metadata = {'sec_fetch_site': 'none', 'sec_fetch_mode': 'navigate'} if fetch_metadata else {}
    assert edge_check(c, host=host, cookie=f'{SESSION}={app_session.cookies[SESSION]}', **metadata).json()['action'] == 'allow'
    assert api.hosted_auth.pending.get(app_state) is None


@pytest.mark.parametrize('app_state', ['unknown', 'a' * 129])
def test_app_sign_in_rejects_invalid_continuation(hosted, app_state):
    c, _ = hosted
    response = c.get(f'/_commons/login?app_state={app_state}', headers={'Host': 'apps.example.test'})
    assert response.status_code == 400


def test_expired_app_continuation_falls_back_to_commons_home(edge, monkeypatch):
    c, api = edge
    app_login = c.get('/_commons/login', headers=relay_headers())
    app_state = app_login.cookies[LOGIN]
    central_authorize = c.get(urlsplit(app_login.headers['location']).path + '?' +
                               urlsplit(app_login.headers['location']).query,
                               headers={'Host': 'apps.example.test'})
    central_login = c.get(central_authorize.headers['location'], headers={'Host': 'apps.example.test'})
    api.hosted_auth.pending.get(app_state, consume=True)

    class AuthResponse:
        status_code = 200
        def json(self):
            return {'access_token': 'owner-token'}

    monkeypatch.setattr('httpx.Client.post', lambda self, url, **kwargs: AuthResponse())
    callback = c.get('/_commons/callback?code=code', headers={
        'Host': 'apps.example.test', 'Cookie': f'{LOGIN}={central_login.cookies[LOGIN]}',
    })
    assert callback.status_code == 303
    assert callback.headers['location'] == '/'
    assert c.get(callback.headers['location']).headers['location'] == 'https://cozycommons.dev/'


def test_ticket_requires_browser_nonce(edge):
    c, api = edge
    ticket = api.hosted_auth.tickets.put({'host': 'trip.example.test', 'state': 'secret', 'token': 'owner-token'}, 60)
    assert c.get('/_commons/complete', params={'code': ticket}, headers=relay_headers()).status_code == 401


def test_pkce_callback_requires_matching_browser_and_seals_tokens(hosted, monkeypatch, tmp_path):
    c, api = hosted
    start = c.get('/_commons/login')
    assert 'code_challenge_method=s256' in start.headers['location']
    assert c.get('/_commons/callback?code=code', headers={'Cookie': ''}).status_code == 400
    class AuthResponse:
        status_code = 200
        def json(self):
            return {'access_token': 'owner-token', 'refresh_token': 'sealed-refresh', 'expires_in': 3600}
    def post(self, url, **kwargs):
        assert url == 'https://project.supabase.co/auth/v1/token?grant_type=pkce'
        assert len(kwargs['json']['code_verifier']) >= 43
        assert kwargs['json']['auth_code'] == 'code'
        return AuthResponse()
    monkeypatch.setattr('httpx.Client.post', post)
    result = c.get('/_commons/callback?code=code')
    assert result.status_code == 303
    assert result.headers['location'] == '/manage'
    assert 'Manage members' in c.get(result.headers['location']).text
    session = api.hosted_auth.sessions.get(result.cookies[SESSION])
    assert session['refresh_token'] == 'sealed-refresh'
    api.hosted_auth.sessions.db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
    stored = (tmp_path / 'sessions.sqlite3').read_bytes()
    for secret in ('sealed-refresh', 'owner-token', result.cookies[SESSION]):
        assert secret.encode() not in stored
    assert (tmp_path / 'sessions.sqlite3').stat().st_mode & 0o077 == 0
    assert c.get('/_commons/callback?code=code').status_code == 400


def test_expired_or_revoked_supabase_identity_fails_closed(edge, monkeypatch):
    c, api = edge
    key = api.hosted_auth.new_session('trip.example.test', 'owner-token')
    monkeypatch.setattr(api.hosted_auth, 'user', lambda _: None)
    assert edge_check(c, cookie=f'{SESSION}={key}').json()['action'] == 'redirect'


def test_central_logout_revokes_children_even_when_issuance_races(edge, monkeypatch):
    import concurrent.futures
    import threading
    c, api = edge
    auth = api.hosted_auth
    central = auth.new_session('apps.example.test', 'owner-token')
    family = auth.sessions.get(central)['family']
    child = auth.new_session('trip.example.test', 'owner-token', family)
    start = c.get('/_commons/login', headers=relay_headers())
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
    assert not auth.sessions.is_open(family)
    if result.status_code == 303:
        ticket = parse_qs(urlsplit(result.headers['location']).query)['code'][0]
        assert c.get('/_commons/complete', params={'code': ticket}, headers={
            **relay_headers(), 'Cookie': f'{LOGIN}={state}'}).status_code == 401
    assert edge_check(c, cookie=f'{SESSION}={child}').json()['action'] == 'redirect'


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


def test_validation_never_echoes_input(hosted):
    c, _ = hosted
    response = c.patch('/api/apps/trip', headers=bearer(), json={'maintenance': 'sensitive-input'})
    assert response.status_code == 422
    assert 'sensitive-input' not in response.text
    assert '"input"' not in response.text


def test_upstream_auth_has_global_budget_and_concurrency_bound(hosted):
    from fastapi import HTTPException
    c, api = hosted
    auth = HostedAuth(api.settings, api.store, api.hosted_auth.sessions)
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
    c, api = hosted
    auth = HostedAuth(api.settings, api.store, api.hosted_auth.sessions)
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
    auth = HostedAuth(api.settings, api.store, api.hosted_auth.sessions)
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
    assert auth.is_admin('owner-token', OWNER)
    current['admin'] = False
    assert not auth.is_admin('owner-token', OWNER)
    current['admin'] = True
    current['id'] = OTHER
    assert not auth.is_admin('owner-token', OWNER)


def test_app_cookie_cannot_log_out_central_family(hosted):
    c, api = hosted
    auth = api.hosted_auth
    central = auth.new_session('apps.example.test', 'owner-token')
    family = auth.sessions.get(central)['family']
    child = auth.new_session('trip.example.test', 'owner-token', family)
    response = c.post('/_commons/logout', headers={'Origin': 'https://apps.example.test', 'Cookie': f'{SESSION}={child}'})
    assert response.status_code == 204
    assert auth.sessions.is_open(family)
    assert auth.sessions.get(central) and auth.sessions.get(child)


def test_private_request_validates_identity_once(edge, monkeypatch):
    c, api = edge
    calls = []
    def user(token):
        calls.append(token)
        return OWNER
    monkeypatch.setattr(api.hosted_auth, 'user', user)
    key = api.hosted_auth.new_session('trip.example.test', 'owner-token')
    for _ in range(2):
        assert edge_check(c, cookie=f'{SESSION}={key}').json()['action'] == 'allow'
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


def test_private_routes_allow_assigned_members(edge):
    c, api = edge
    host = 'trip--dev.example.test'
    record = api.store.get('trip'); record['members'][OTHER] = 'contributor'
    record['routes']['dev'] = {'port': 5173, 'public': False}; api.store.put(record)
    def status(token):
        key = api.hosted_auth.new_session(host, token)
        return edge_check(c, host=host, cookie=f'{SESSION}={key}').json()['action']
    assert status('viewer-token') == 'allow'
    assert status('other-token') == 'allow'
    assert status('owner-token') == 'allow'
    assert c.put('/api/apps/trip/routes/dev', json={'port': 5173, 'viewers': True}, headers=bearer()).status_code == 200
    assert status('viewer-token') == 'allow'


def test_another_apps_page_cannot_use_a_members_cookie(edge):
    c, api = edge
    host = 'trip.example.test'
    key = api.hosted_auth.new_session(host, 'viewer-token')
    def status(**headers):
        fields = {name.lower().replace('-', '_'): value for name, value in headers.items()}
        return edge_check(c, host=host, cookie=f'{SESSION}={key}', **fields).json()['action']
    assert status(Origin='https://evil.example.test') == 'deny'
    assert status(Origin='https://evil--trip.example.test') == 'deny'
    assert status(Origin='https://trip.evil.example.test') == 'deny'
    assert status(Origin='http://trip.example.test') == 'deny'
    assert status(Origin='null') == 'deny'
    assert status(**{'Sec-Fetch-Site': 'same-site', 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Dest': 'script'}) == 'deny'
    assert status(**{'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors'}) == 'deny'
    framed = {'Sec-Fetch-Site': 'same-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'iframe'}
    assert status(**framed, Referer='https://evil.example.test/') == 'deny'
    assert status(**framed) == 'deny'
    assert status(**framed, Referer='https://trip--api.example.test/') == 'allow'
    # Without Fetch Metadata, missing-context safe reads rely on response isolation.
    assert status() == 'allow'
    assert status(Referer='https://evil.example.test/page') == 'deny'
    assert status(Referer='https://trip.example.test/page') == 'allow'
    # Same app, own services, same-origin requests and plain navigations work.
    assert status(Origin='https://trip.example.test') == 'allow'
    assert status(Origin='https://trip--api.example.test') == 'allow'
    assert status(**{'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors'}) == 'allow'
    assert status(**{'Sec-Fetch-Site': 'same-site', 'Sec-Fetch-Mode': 'navigate'}) == 'allow'
    assert status(**{'Sec-Fetch-Site': 'none', 'Sec-Fetch-Mode': 'navigate'}) == 'allow'
    record = api.store.get('trip'); record['routes']['default']['public'] = True; api.store.put(record)
    assert status(Origin='https://evil.example.test') == 'deny'


@pytest.mark.parametrize('method', ['POST', 'PUT', 'DELETE', 'PATCH'])
def test_legacy_browser_fallback_never_authorizes_mutations(edge, method):
    c, api = edge
    key = api.hosted_auth.new_session(TRIP_HOST, 'owner-token')
    assert edge_check(c, method=method, cookie=f'{SESSION}={key}').json()['status'] == 403


def test_legacy_browser_fallback_requires_origin_for_websocket(edge):
    c, api = edge
    key = api.hosted_auth.new_session(TRIP_HOST, 'owner-token')
    assert edge_check(c, upgrade='websocket', cookie=f'{SESSION}={key}').json()['status'] == 403


EDGE_SECRET = 'e' * 64
EDGE_PATH = '/api/internal/edge/authorize'
TRIP_HOST = 'trip.example.test'


def relay_headers(host=TRIP_HOST):
    return {'X-Commons-Edge-Host': host, 'X-Commons-Edge-Auth': EDGE_SECRET}


@pytest.fixture
def edge(hosted, monkeypatch):
    c, api = hosted
    monkeypatch.setenv('APPS_EDGE_AUTH_SECRET', EDGE_SECRET)
    settings = Settings.load()
    monkeypatch.setattr(api, 'settings', settings)
    monkeypatch.setattr(api.hosted_auth, 'settings', settings)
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
    assert set(api.store.get('trip')['confirmed_members']) == ({OWNER, VIEWER} if who == VIEWER else {OWNER})


@pytest.mark.parametrize('fields', [{'method': 'POST'}, {'upgrade': 'websocket'}])
@pytest.mark.parametrize('token', ['owner-token', 'expired-token'])
def test_public_edge_only_checks_origin_for_verified_sessions(public_edge, fields, token):
    c, api = public_edge
    session = api.hosted_auth.new_session(TRIP_HOST, token)
    response = edge_check(c, cookie=f'{SESSION}={session}', origin='https://sibling.example.test', **fields)
    if token == 'owner-token':
        assert response.json() == {'action': 'deny', 'status': 403, 'detail': 'Origin denied'}
    else:
        assert response.json() == {'action': 'allow', 'role': 'public', 'user_id': None, 'public_route': True}


@pytest.mark.parametrize('make_private', [False, True])
def test_public_edge_rechecks_session_and_visibility(public_edge, monkeypatch, make_private):
    c, api = public_edge
    auth = api.hosted_auth
    session = auth.new_session(TRIP_HOST, 'owner-token')

    def revoke(_token):
        auth.sessions.close(session)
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


def test_requests_that_arrive_together_share_one_live_check(edge, monkeypatch):
    import asyncio
    import gc
    import threading
    from fastapi import HTTPException
    from starlette.requests import HTTPConnection
    _, api = edge
    auth = api.hosted_auth
    keys = {who: auth.new_session(TRIP_HOST, f'{who}-token') for who in ('owner', 'viewer')}
    asked, release = [], threading.Event()

    def user(token):
        asked.append(token)
        assert release.wait(5)
        return {'owner-token': OWNER, 'viewer-token': VIEWER}.get(token)

    monkeypatch.setattr(auth, 'user', user)

    def ask(who):
        request = HTTPConnection({'type': 'http', 'method': 'GET', 'path': '/', 'headers': [
            (b'host', TRIP_HOST.encode()), (b'cookie', f'{SESSION}={keys[who]}'.encode())]})
        return asyncio.ensure_future(auth.shared_browser_user(request, auth.session(request)))

    async def page_load():
        waiting = [ask('owner') for _ in range(40)] + [ask('viewer')]
        left = ask('owner')
        await asyncio.sleep(0)
        left.cancel()
        auth.sessions.close(keys['viewer'])
        release.set()
        assert await asyncio.gather(*waiting) == [OWNER] * 40 + [None]
        assert sorted(asked) == ['owner-token', 'viewer-token']
        monkeypatch.setattr(auth, 'user', lambda token: None)
        assert await ask('owner') is None

    asyncio.run(page_load())
    assert auth.checks == {}

    def refused(token):
        raise HTTPException(503, 'Busy')

    async def everyone_leaves():
        problems = []
        asyncio.get_running_loop().set_exception_handler(lambda _, context: problems.append(context['message']))
        monkeypatch.setattr(auth, 'user', refused)
        with pytest.raises(HTTPException):
            await ask('owner')
        left = ask('owner')
        await asyncio.sleep(0)
        left.cancel()
        while auth.checks:
            await asyncio.sleep(0.01)
        gc.collect()
        return problems

    assert asyncio.run(everyone_leaves()) == []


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
    location = urlsplit(start.headers['location'])
    assert (location.scheme, location.netloc, location.path) == ('https', 'apps.example.test', '/_commons/authorize')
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


SPROUT_HOST = 'sprout.example.test'


@pytest.fixture
def native(edge):
    c, api = edge
    assert c.post('/api/apps', json={'name': 'sprout', 'viewers': True}, headers=bearer()).status_code == 201
    return c, api


def native_ticket(c, api):
    """Start a sign-in as the native app does, then finish it in a sheet that is already signed in."""
    started = c.get('/_commons/login?client=ios', headers=relay_headers(SPROUT_HOST))
    state = started.cookies[LOGIN]
    c.cookies.clear()
    portal = api.hosted_auth.new_session('apps.example.test', 'owner-token')
    returned = c.get(started.headers['location'], headers={'Cookie': f'{SESSION}={portal}'})
    c.cookies.clear()
    return state, returned


def redeem(c, ticket, state, host=SPROUT_HOST, method='GET'):
    answer = c.request(method, '/_commons/complete', params={'code': ticket},
                       headers={**relay_headers(host), 'Cookie': f'{LOGIN}={state}'})
    c.cookies.clear()
    return answer


def ticket_in(response):
    return parse_qs(urlsplit(response.headers['location']).query)['code'][0]


def test_native_sign_in_returns_to_the_app_and_sets_its_session(native, monkeypatch):
    c, api = native
    started = c.get('/_commons/login?client=ios', headers=relay_headers(SPROUT_HOST))
    page = urlsplit(started.headers['location'])
    state = started.cookies[LOGIN]
    assert started.status_code == 307
    assert (page.scheme, page.netloc, page.path) == ('https', 'apps.example.test', '/_commons/authorize')
    assert parse_qs(page.query) == {'target': [SPROUT_HOST], 'state': [state], 'client': ['ios']}

    c.cookies.clear()
    to_login = c.get(started.headers['location'])
    to_google = c.get(to_login.headers['location'])
    assert urlsplit(to_google.headers['location']).netloc == 'project.supabase.co'
    monkeypatch.setattr(api.hosted_auth, 'ask_auth', lambda *args, **kwargs: (200, {'access_token': 'owner-token'}))
    signed_in = c.get('/_commons/callback?code=code')
    returned = c.get(signed_in.headers['location'])
    assert returned.status_code == 303
    assert returned.headers['cache-control'] == 'no-store'
    assert re.fullmatch(r'sprout-signin://complete\?code=[A-Za-z0-9_-]{43}', returned.headers['location'])

    c.cookies.clear()
    ticket = ticket_in(returned)
    completed = redeem(c, ticket, state)
    assert completed.status_code == 303
    assert completed.headers['cache-control'] == 'no-store'
    session = next(value for value in completed.headers.get_list('set-cookie') if value.startswith(SESSION + '='))
    assert {'HttpOnly', 'Secure', 'Path=/', 'SameSite=lax'} <= set(session.split('; '))
    assert 'Domain=' not in session and 'Max-Age=' in session
    cookie = session.split(';')[0]
    assert edge_check(c, host=SPROUT_HOST, cookie=cookie).json()['user_id'] == OWNER
    assert redeem(c, ticket, state).status_code == 401


def test_native_ticket_needs_its_own_sign_in_host_and_method(native):
    c, api = native
    state, returned = native_ticket(c, api)
    ticket = ticket_in(returned)
    for method in ('POST', 'HEAD'):
        assert redeem(c, ticket, state, method=method).status_code == 405
    assert redeem(c, ticket, state).status_code == 303

    state, returned = native_ticket(c, api)
    assert redeem(c, ticket_in(returned), 'another-sign-in').status_code == 401
    state, returned = native_ticket(c, api)
    assert redeem(c, ticket_in(returned), state, host=TRIP_HOST).status_code == 401


def test_native_ticket_expires_after_a_minute(native, monkeypatch):
    c, api = native
    state, returned = native_ticket(c, api)
    now = time.monotonic()
    monkeypatch.setattr('app_runtime.hosted_auth.time.monotonic', lambda: now + 61)
    assert api.hosted_auth.pending.get(state)
    refused = redeem(c, ticket_in(returned), state)
    assert refused.status_code == 401
    assert SESSION not in refused.cookies


@pytest.mark.parametrize('host, query', [
    (SPROUT_HOST, 'client='), (SPROUT_HOST, 'client=IOS'), (SPROUT_HOST, 'client=android'),
    (SPROUT_HOST, 'client=https://evil.test'), (SPROUT_HOST, 'client=evil://complete'),
    (SPROUT_HOST, 'client=ios&client=evil'), (SPROUT_HOST, 'client=ios&client=ios'),
    (TRIP_HOST, 'client=ios'), ('apps.example.test', 'client=ios'),
    ('apps.example.test', 'client=cozy-ios'), (TRIP_HOST, 'client=COZY-IOS'),
    (TRIP_HOST, 'client=cozy-ios&client=evil'), (TRIP_HOST, 'client=cozy-ios&client=cozy-ios'),
])
def test_sign_in_refuses_unknown_clients(native, host, query):
    c, api = native
    headers = {} if host == api.settings.portal else relay_headers(host)
    response = c.get(f'/_commons/login?{query}', headers=headers)
    assert response.status_code == 400
    assert 'location' not in response.headers and 'set-cookie' not in response.headers
    assert not api.hosted_auth.pending.entries


@pytest.mark.parametrize('host', [TRIP_HOST, SPROUT_HOST])
def test_cozy_ios_shell_sign_in_works_on_any_registered_app_host(native, monkeypatch, host):
    c, api = native
    started = c.get('/_commons/login?client=cozy-ios', headers=relay_headers(host))
    page = urlsplit(started.headers['location'])
    state = started.cookies[LOGIN]
    assert started.status_code == 307
    assert (page.scheme, page.netloc, page.path) == ('https', 'apps.example.test', '/_commons/authorize')
    assert parse_qs(page.query) == {'target': [host], 'state': [state], 'client': ['cozy-ios']}

    c.cookies.clear()
    to_login = c.get(started.headers['location'])
    to_google = c.get(to_login.headers['location'])
    assert urlsplit(to_google.headers['location']).netloc == 'project.supabase.co'
    monkeypatch.setattr(api.hosted_auth, 'ask_auth', lambda *args, **kwargs: (200, {'access_token': 'owner-token'}))
    signed_in = c.get('/_commons/callback?code=code')
    returned = c.get(signed_in.headers['location'])
    assert returned.status_code == 303
    assert returned.headers['cache-control'] == 'no-store'
    assert re.fullmatch(r'cozycommons-signin://complete\?code=[A-Za-z0-9_-]{43}', returned.headers['location'])

    c.cookies.clear()
    ticket = ticket_in(returned)
    completed = redeem(c, ticket, state, host=host)
    assert completed.status_code == 303
    assert completed.headers['cache-control'] == 'no-store'
    session = next(value for value in completed.headers.get_list('set-cookie') if value.startswith(SESSION + '='))
    assert {'HttpOnly', 'Secure', 'Path=/', 'SameSite=lax'} <= set(session.split('; '))
    assert 'Domain=' not in session and 'Max-Age=' in session
    cookie = session.split(';')[0]
    assert edge_check(c, host=host, cookie=cookie).json()['user_id'] == OWNER
    # Single-use ticket must reject replay and cross-host redemption.
    assert redeem(c, ticket, state, host=host).status_code == 401


@pytest.mark.parametrize('started_as, claimed, destination', [
    ('', '&client=ios', f'https://{SPROUT_HOST}/_commons/complete'),
    ('', '&client=cozy-ios', f'https://{SPROUT_HOST}/_commons/complete'),
    ('?client=ios', '', 'sprout-signin://complete'),
    ('?client=ios', '&client=evil', 'sprout-signin://complete'),
    ('?client=cozy-ios', '', 'cozycommons-signin://complete'),
    ('?client=cozy-ios', '&client=ios', 'cozycommons-signin://complete'),
])
def test_only_the_stored_sign_in_decides_where_a_ticket_goes(native, started_as, claimed, destination):
    c, api = native
    started = c.get('/_commons/login' + started_as, headers=relay_headers(SPROUT_HOST))
    state = started.cookies[LOGIN]
    assert ('client' in parse_qs(urlsplit(started.headers['location']).query)) is bool(started_as)
    c.cookies.clear()
    portal = api.hosted_auth.new_session('apps.example.test', 'owner-token')
    returned = c.get(f'/_commons/authorize?target={SPROUT_HOST}&state={state}{claimed}', headers={'Cookie': f'{SESSION}={portal}'})
    assert returned.headers['location'].split('?')[0] == destination


@pytest.mark.parametrize('maintenance', [{'status': 'maintenance'}, {'maintenance': True}])
def test_edge_blocks_maintenance_apps(edge, maintenance):
    c, api = edge
    owner_cookie = f'{SESSION}={api.hosted_auth.new_session(TRIP_HOST, "owner-token")}'
    record = api.store.get('trip')
    record.update(maintenance)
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


def test_health_reports_exact_reconciled_manifest_after_owner_route_edit(hosted_api, tmp_path, monkeypatch):
    path = tmp_path / "apps.json"
    raw_bytes = json.dumps({"apps": [edge_entry()]}, indent=2).replace("\n", "\r\n").encode() + b"\r\n"
    path.write_bytes(raw_bytes)
    configure_edge_manifest(hosted_api, monkeypatch, path)
    expected = {"ok": True, "status": "ok", "mode": "hosted", "manifest_sha256": hashlib.sha256(raw_bytes).hexdigest()}
    with TestClient(hosted_api.app, base_url="https://apps.example.test") as c:
        receipt = c.get("/health")
        assert receipt.headers["Cache-Control"] == "no-store"
        assert receipt.json() == expected

        edited = c.put("/api/apps/trip/routes/default", json={"public": True}, headers=bearer())
        assert edited.status_code == 200
        assert edited.json()["routes"]["default"]["public"] is True
        assert c.get("/health").json() == expected


def test_reconciliation_serializes_with_registry_updates_from_another_store(tmp_path):
    path = tmp_path / "registry.sqlite3"
    writer, reconciler = Store(path), Store(path)
    manifest = write_edge_manifest(tmp_path / "apps.json", edge_entry())
    waiting_for_write_lock = Event()

    def trace(statement):
        if statement == "BEGIN IMMEDIATE":
            waiting_for_write_lock.set()

    with closing(writer.db), closing(reconciler.db), ThreadPoolExecutor(max_workers=1) as pool:
        reconcile_edge_apps(writer, manifest)
        manifest = write_edge_manifest(manifest, edge_entry(visibility="public"))
        reconciler.db.set_trace_callback(trace)
        with writer.write_transaction():
            record = writer.get("trip")
            record["members"][VIEWER] = "member"
            record["maintenance"] = True
            writer.put(record)
            pending = pool.submit(reconcile_edge_apps, reconciler, manifest)
            assert waiting_for_write_lock.wait(timeout=3)
            assert not pending.done()

        assert pending.result(timeout=3) == hashlib.sha256(manifest.read_bytes()).hexdigest()
        record = writer.get("trip")
        assert record["members"] == {OWNER: "owner", VIEWER: "member"}
        assert record["maintenance"] is True
        assert record["routes"]["default"]["public"] is True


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


@pytest.mark.parametrize("runtime", ["cloudflare", "edge"])
def test_edge_manifest_updates_existing_app(hosted_api, tmp_path, monkeypatch, runtime):
    api = hosted_api
    existing = {
        "name": "workout", "owner": OWNER, "status": "maintenance",
        "members": {VIEWER: "viewer", OTHER: "contributor"},
        "routes": {"default": {"port": 443, "public": True, "viewers": True}},
        "created_at": 123,
    }
    existing["runtime"] = runtime
    api.store.put(existing)
    path = write_edge_manifest(tmp_path / "manifest.json", edge_entry("workout"))
    configure_edge_manifest(api, monkeypatch, path)
    with TestClient(api.app, base_url="https://apps.example.test") as c:
        record = api.store.get("workout")
        assert record["runtime"] == "edge"
        assert "sandbox_id" not in record
        assert record["members"] == {OWNER: "owner", VIEWER: "member", OTHER: "contributor"}
        assert record["confirmed_members"] == [OWNER]
        assert record["routes"]["default"] == {"port": 443, "public": False, "viewers": True}
        assert record["status"] == "running"
        assert record["created_at"] == 123
        assert c.get("/api/apps", headers=bearer()).json()[0]["status"] == "running"
        host = "workout.example.test"
        assert edge_check(c, host=host).json()["action"] == "redirect"
        session = api.hosted_auth.new_session(host, "viewer-token")
        assert edge_check(c, host=host, cookie=f"{SESSION}={session}").json() == {
            "action": "allow", "role": "member", "user_id": VIEWER, "public_route": False,
        }
        confirmed = api.store.get("workout")
        assert confirmed == {**record, "confirmed_members": [OWNER, VIEWER]}
        reconcile_edge_apps(api.store, path)
        assert api.store.get("workout") == confirmed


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
    ({}, "Refusing to convert"),
    ({"runtime": "edge", "sandbox_id": "sandbox"}, "Refusing to convert"),
    ({"runtime": "cloudflare", "sandbox_id": "sandbox"}, "Refusing to convert"),
    ({"runtime": "boat"}, "Refusing to convert"),
    ({"runtime": "docker"}, "Refusing to convert"),
    ({"sandbox_id": "sandbox"}, "Refusing to convert"),
    ({"allocation_key": "allocation"}, "Refusing to convert"),
    ({"routes": {"default": {"port": 3000}}}, "Refusing to convert"),
    ({"runtime": "edge", "owner": OTHER}, "Conflicting owner"),
    ({"runtime": "edge", "members": {OTHER: "owner"}}, "Conflicting owner"),
    ({"runtime": "cloudflare", "owner": None, "members": {OTHER: "owner"}}, "Conflicting owner"),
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
    assert settings.edge_apps_manifest == Path("/app/edge_apps.json")
    monkeypatch.setattr(hosted_api, "settings", settings)

    def fail_read(path):
        assert path == settings.edge_apps_manifest
        raise error(path)

    monkeypatch.setattr(Path, "read_bytes", fail_read)
    with pytest.raises(error):
        with TestClient(hosted_api.app, base_url="https://apps.example.test"):
            pytest.fail("Started without a readable manifest")


def test_edge_app_uses_only_edge_ingress(edge):
    c, api = edge
    record = api.store.get("trip")
    record["routes"]["default"]["port"] = 443
    api.store.put(record)
    session = api.hosted_auth.new_session(TRIP_HOST, "owner-token")
    headers = {"Cookie": f"{SESSION}={session}"}
    for path in ("/dashboard", "/_commons/login"):
        assert c.get(f"https://{TRIP_HOST}{path}", headers=headers).status_code == 404
    assert c.get("/_commons/login", follow_redirects=False, headers={
        "X-Commons-Edge-Auth": EDGE_SECRET, "X-Commons-Edge-Host": TRIP_HOST,
    }).status_code == 307
    assert edge_check(c, cookie=headers["Cookie"]).json()["action"] == "allow"


def relative_luminance(color):
    channels = [int(color[i:i + 2], 16) / 255 for i in (1, 3, 5)]
    linear = [value / 12.92 if value <= 0.04045 else ((value + 0.055) / 1.055) ** 2.4 for value in channels]
    return sum(value * weight for value, weight in zip(linear, (0.2126, 0.7152, 0.0722)))


class PortalScriptParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.scripts = []
        self.in_script = False

    def handle_starttag(self, tag, attrs):
        if tag == "script":
            self.scripts.append(attrs)
            self.in_script = True

    def handle_endtag(self, tag):
        if tag == "script":
            self.in_script = False

    def handle_data(self, data):
        if self.in_script:
            assert not data.strip(), "Inline portal script"


def test_portal_parser_detects_mixed_case_scripts():
    parser = PortalScriptParser()
    parser.feed('<ScRiPt src="unexpected.js"></ScRiPt>')
    assert parser.scripts == [[("src", "unexpected.js")]]
    with pytest.raises(AssertionError, match="Inline portal script"):
        parser.feed("<SCRIPT>unexpected()</SCRIPT>")


def test_portal_uses_commons_design_and_current_agent_guidance(hosted):
    client, api = hosted
    session = api.hosted_auth.new_session(api.settings.portal, "owner-token")
    html_pages = (
        client.get("/manage"),
        client.get("/connect"),
        client.get("/manage", headers={"Cookie": f"{SESSION}={session}"}),
    )
    text_pages = (client.get("/agent-setup.txt"), client.get("/llms.txt"))
    for response in (*html_pages, *text_pages):
        assert response.status_code == 200
        assert not re.search(r"boat|steward|sandbox|stdio|ask_app", response.text, re.IGNORECASE)
    for response in text_pages:
        assert response.headers["content-type"].startswith("text/plain")
        assert "<style>" not in response.text

    for response in html_pages:
        parser = PortalScriptParser()
        parser.feed(response.text)
        parser.close()
        assert not parser.in_script
        if response is html_pages[-1]:
            [attrs] = parser.scripts
            assert len(attrs) == 3
            attributes = dict(attrs)
            assert re.fullmatch(r"[a-f0-9]{64}", attributes.pop("data-revision"))
            assert attributes == {"defer": None, "src": "/directory.js"}
        else:
            assert not parser.scripts
        csp = response.headers["content-security-policy"]
        assert "style-src 'unsafe-inline'" in csp
        assert "script-src 'self'" in csp
        assert "@media (prefers-color-scheme: dark)" in response.text
        light, dark = [
            dict(re.findall(r"(--[a-z-]+):\s*(#[\da-f]{6});", block))
            for block in re.findall(r":root\s*\{([^}]+)}", response.text)
        ]
        assert (light["--background"], light["--card"], light["--primary"]) == ("#f5f0e6", "#ffffff", "#141210")
        assert (dark["--background"], dark["--card"], dark["--primary"]) == ("#0b0d12", "#131720", "#f3f5f8")
        for palette in (light, dark):
            for text, surface in (
                ("--foreground", "--background"), ("--foreground", "--card"),
                ("--foreground", "--input" if "--input" in palette else "--muted"),
                ("--heading", "--background"), ("--heading", "--card"),
                ("--muted-foreground", "--card"), ("--muted-foreground", "--muted"),
                ("--primary", "--background"), ("--primary", "--card"), ("--primary", "--muted"),
                ("--primary-hover", "--card"), ("--primary-active", "--card"),
                ("--primary-foreground", "--primary"), ("--primary-foreground", "--primary-hover"),
                ("--primary-foreground", "--primary-active"), ("--destructive-foreground", "--destructive"),
            ):
                low, high = sorted(relative_luminance(palette[token]) for token in (text, surface))
                assert (high + 0.05) / (low + 0.05) >= 4.5, (text, surface)


def test_directory_empty_state_and_portal_sign_out(hosted):
    client, api = hosted
    session = api.hosted_auth.new_session(api.settings.portal, "other-token")
    client.cookies.set(SESSION, session, domain=api.settings.portal, path="/")
    empty = client.get("/manage")
    assert "You do not own any Cozy Apps." in empty.text
    assert OTHER in empty.text
    assert 'action="/_commons/logout?return_to_portal=1"' in empty.text
    response = client.post(
        "/_commons/logout?return_to_portal=1",
        headers={"Origin": "https://apps.example.test"},
        data={"csrf": api.hosted_auth.sessions.get(session)["csrf"]},
    )
    assert response.status_code == 303
    assert response.headers["location"] == "/"
    assert client.get(response.headers["location"]).headers["location"] == "https://cozycommons.dev/"
    assert "/_commons/login" in page_links(client.get("/manage"))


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
    credentials = bearer('owner-token')
    assert c.get(path, headers={'Authorization': 'Bearer owner-token'}).status_code == 403
    assert c.get(path, headers={**credentials, 'X-Commons-Apps-Caller': 'wrong'}).status_code == 403
    assert c.get(path, headers={**credentials, 'Authorization': 'Bearer invalid'}).status_code == 401
    assert c.get(path, headers=bearer('other-token')).status_code == 403
    assert c.get(path, headers=credentials).json()['apps'][0] == {
        'name': 'trip', 'url': f'https://{TRIP_HOST}', 'owner': OWNER,
        'visibility': 'private', 'status': 'running', 'members': {OWNER: 'owner', VIEWER: 'member'},
    }
    member_path = path + '/member'
    assert c.put(member_path, headers=bearer('other-token'), json={'name': 'trip', 'user_id': OTHER, 'role': 'owner'}).status_code == 403
    assert c.put(member_path, headers=credentials, json={'name': 'trip', 'user_id': OTHER, 'role': 'owner'}).json()['members'][OTHER] == 'owner'
    reconcile_edge_apps(api.store, manifest)
    assert api.store.get('trip')['members'][OTHER] == 'owner'
    assert set(api.store.get('trip')['confirmed_members']) == {OWNER, OTHER}
    assert c.put(member_path, headers=credentials, json={'name': 'trip', 'user_id': OWNER, 'role': 'member'}).status_code == 400
    assert c.put(member_path, headers=credentials, json={'name': 'trip', 'user_id': OTHER, 'role': 'none'}).status_code == 200
    assert api.store.get('trip')['confirmed_members'] == [OWNER]
    assert c.put(member_path, headers=credentials, json={'name': 'trip', 'user_id': VIEWER, 'role': 'viewer'}).status_code == 422
    assert c.put(member_path, headers=credentials, json={'name': 'trip', 'user_id': 'invalid', 'role': 'member'}).status_code == 422
    record = api.store.get('trip')
    record['routes'].pop('default')
    api.store.put(record)
    assert c.get(path, headers=credentials).json()['apps'][0]['visibility'] == 'private'
    monkeypatch.setattr(api, 'settings', replace(api.settings, caller_secret=''))
    assert c.get(path, headers=credentials).status_code == 404


def test_portal_email_membership_and_safe_feedback(hosted, monkeypatch):
    from fastapi import HTTPException

    c, api = hosted
    auth = api.hosted_auth
    key = auth.new_session(api.settings.portal, 'owner-token')
    headers = {'Cookie': f'{SESSION}={key}', 'Origin': 'https://apps.example.test'}
    form = {'csrf': auth.sessions.get(key)['csrf'], 'role': 'contributor'}

    def resolve(token, email):
        assert token == 'owner-token'
        if email == 'missing@example.test':
            raise HTTPException(404)
        if email == 'private@example.test':
            raise HTTPException(403)
        assert email == 'new@example.test'
        return OTHER

    monkeypatch.setattr(auth, 'resolve_member_email', resolve)
    for identifier, code in [('missing@example.test', 'member_not_found'),
                             ('private@example.test', 'email_admin_only'),
                             ('invalid', 'invalid_user_id')]:
        result = c.post('/apps/trip/members', headers=headers, data={**form, 'identifier': identifier})
        assert result.headers['location'] == f'/manage?app=trip&error={code}#app-trip'
    result = c.post('/apps/trip/members', headers=headers, data={**form, 'identifier': ' new@example.test '})
    assert result.headers['location'] == '/manage?app=trip&notice=member_saved#app-trip'
    assert api.store.get('trip')['members'][OTHER] == 'contributor'

    def profiles(token, ids, admin_only_ids):
        assert token == 'owner-token'
        assert {OWNER, OTHER} <= ids
        assert admin_only_ids == {VIEWER}
        return {'caller_is_admin': True, 'profiles': {
            OWNER: {'display_name': 'Owner <name>'}, OTHER: {'display_name': 'New', 'email': 'new@example.test'},
        }}

    monkeypatch.setattr(auth, 'member_profiles', profiles)
    page = c.get(result.headers['location'], headers=headers).text
    assert '<details open>' in page
    assert 'Member access saved.' in page
    assert 'Email or Commons user ID' in page
    assert 'Owner &lt;name&gt;' in page
    assert 'new@example.test' in page
    assert 'Invite to Cozy Chat' in page
    assert 'ignored-synthetic-input' not in c.get('/manage?app=trip&error=ignored-synthetic-input', headers=headers).text


def test_hosted_profiles_bridge_uses_signed_caller_header_and_fails_closed(hosted_api, monkeypatch):

    from app_runtime import hosted_auth as module

    auth = HostedAuth(hosted_api.settings, hosted_api.store, hosted_api.hosted_auth.sessions)
    def post(request):
        assert request.url.host == 'api.example.test'
        assert request.headers['Authorization'] == 'Bearer owner-token'
        assert request.headers['X-Commons-Apps-Caller'] == CALLER
        if request.url.path == '/admin/internal/app-profiles':
            assert json.loads(request.content) == {'user_ids': [OWNER], 'admin_only_user_ids': []}
            return httpx.Response(200, json={'caller_is_admin': False, 'profiles': {OWNER: {'display_name': 'Owner'}}})
        assert request.url.path == '/admin/internal/app-resolve-member'
        assert json.loads(request.content) == {'email': 'new@example.test'}
        return httpx.Response(200, json={'user_id': OTHER})

    client_type = httpx.Client
    monkeypatch.setattr(module.httpx, 'Client',
                        lambda **kwargs: client_type(transport=httpx.MockTransport(post), **kwargs))
    assert auth.member_profiles('owner-token', [OWNER, OWNER]) == {
        'caller_is_admin': False, 'profiles': {OWNER: {'display_name': 'Owner'}},
    }
    assert auth.resolve_member_email('owner-token', 'new@example.test') == OTHER
    monkeypatch.setattr(auth, '_accounts_request', lambda *_: {})
    assert auth.member_profiles('owner-token', [OWNER]) == {'caller_is_admin': False, 'profiles': {}}

def test_non_admin_owner_only_requests_public_profiles_for_confirmed_members(edge, monkeypatch):
    c, api = edge
    auth = api.hosted_auth
    monkeypatch.setattr(auth, 'is_admin', lambda *_: False)
    monkeypatch.setattr(auth, 'member_profiles', HostedAuth.member_profiles.__get__(auth))

    requests = []
    caller_is_admin = False

    def accounts(token, endpoint, payload):
        assert (token, endpoint) == ('owner-token', 'app-profiles')
        requests.append(payload)
        return {'caller_is_admin': caller_is_admin, 'profiles': {
            OWNER: {'display_name': 'alex@example.test'},
            **({OTHER: {'display_name': 'Confirmed Name'}} if OTHER in payload['user_ids'] else {}),
        }}

    monkeypatch.setattr(auth, '_accounts_request', accounts)
    key = auth.new_session(api.settings.portal, 'owner-token')
    headers = {'Cookie': f'{SESSION}={key}', 'Origin': 'https://apps.example.test'}
    form = {'csrf': auth.sessions.get(key)['csrf'], 'identifier': OTHER, 'role': 'member'}
    assert c.post('/apps/trip/members', headers=headers, data=form).status_code == 303
    page = c.get('/manage', headers=headers).text
    assert requests == [{'user_ids': [OWNER], 'admin_only_user_ids': [VIEWER, OTHER]}]
    assert 'Confirmed Name' not in page
    assert 'alex@example.test' not in page

    caller_is_admin = True
    assert 'alex@example.test' in c.get('/manage', headers=headers).text
    caller_is_admin = False

    assert edge_check(c, apps_caller=CALLER, authorization='Bearer other-token').json()['action'] == 'allow'
    assert OTHER in api.store.get('trip')['confirmed_members']
    with monkeypatch.context() as patch:
        def unexpected_write(*_):
            pytest.fail('A confirmed member authorization wrote to SQLite')
        patch.setattr(api.store, 'put', unexpected_write)
        assert edge_check(c, apps_caller=CALLER, authorization='Bearer other-token').json()['action'] == 'allow'
    assert 'Confirmed Name' in c.get('/manage', headers=headers).text
    assert requests[-1] == {'user_ids': [OWNER, OTHER], 'admin_only_user_ids': [VIEWER]}

    assert c.post('/apps/trip/members', headers=headers, data={**form, 'role': 'none'}).status_code == 303
    assert OTHER not in api.store.get('trip')['confirmed_members']


def test_directory_reconciliation_archives_only_retired_apps_and_preserves_members(hosted_api, tmp_path):
    store = hosted_api.store
    path = write_edge_manifest(tmp_path / "manifest.json", edge_entry())
    reconcile_edge_apps(store, path)
    trip = store.get("trip")
    trip["members"][OTHER] = "contributor"
    store.put(trip)
    for name in ("jason-health", "shell-eval", "one-more", "unrelated"):
        store.put({"name": name, "runtime": "boat", "members": {OWNER: "owner"}})
    write_edge_manifest(path, edge_entry("new-app"))
    reconcile_edge_apps(store, path)
    assert [app["name"] for app in store.all()] == ["new-app", "unrelated"]
    archived = store.all(include_archived=True)
    for name in ("jason-health", "shell-eval", "one-more", "trip"):
        assert not store.get(name)
        assert store.get(name, include_archived=True)["archived_at"]
    reconcile_edge_apps(store, path)
    assert store.all(include_archived=True) == archived
    write_edge_manifest(path, edge_entry())
    reconcile_edge_apps(store, path)
    assert store.get("trip")["members"][OTHER] == "contributor"


def test_management_revision_tracks_only_owned_apps_without_changing_api_discovery(edge, tmp_path):
    client, api = edge
    manifest = write_edge_manifest(tmp_path / "manifest.json", edge_entry(visibility="public"), edge_entry("secret"))
    reconcile_edge_apps(api.store, manifest)
    record = api.store.get("trip")
    record["routes"]["staff"] = {"public": False}
    record["repository"] = "private-repository"
    api.store.put(record)
    path = "/api/directory/revision"
    assert client.get(path).status_code == 401
    session = api.hosted_auth.new_session(api.settings.portal, "other-token")
    client.cookies.set(SESSION, session, domain=api.settings.portal, path="/")
    page = client.get("/manage")
    revision = client.get(path).json()["revision"]
    assert f'data-revision="{revision}"' in page.text
    assert 'src="/directory.js"' in page.text
    assert client.get("/directory.js").status_code == 200
    assert "You do not own any Cozy Apps." in page.text
    assert "Open Trip" not in page.text and "Manage members" not in page.text
    assert "staff" not in page.text and "Open Secret" not in page.text
    listing = client.get("/api/apps", headers=bearer("other-token")).json()
    assert [item["name"] for item in listing] == ["trip"]
    assert listing[0]["role"] == "member" and "repository" not in listing[0]
    assert set(listing[0]["routes"]) == {"default"}
    assert OTHER not in api.store.get("trip")["members"]
    secret = api.store.get("secret")
    secret["maintenance"] = True
    api.store.put(secret)
    assert client.get(path).json()["revision"] == revision
    record["routes"]["default"]["public"] = False
    api.store.put(record)
    assert client.get(path).json()["revision"] == revision
    record["members"][OTHER] = "member"
    api.store.put(record)
    assert "Open Trip" not in client.get("/manage").text
    record["members"][OTHER] = "owner"
    api.store.put(record)
    assert client.get(path).json()["revision"] != revision
    assert "Manage members" in client.get("/manage").text


def test_commons_fridge_bridge_scopes_requests_to_verified_app_and_user(edge, monkeypatch):
    client, api = edge
    seen = []

    def fake_upstream(method, url, headers, payload):
        seen.append((method, url, dict(headers), payload))
        return 200, json.dumps({"ok": True, "url": url}).encode()

    monkeypatch.setattr(api, "_fridge_upstream", fake_upstream)
    app_host = "trip.example.test"
    edge_headers = {"X-Commons-Edge-Auth": EDGE_SECRET, "X-Commons-Edge-Host": app_host}
    # Without session, refused
    assert client.get("/_commons/fridge/library", headers=edge_headers).status_code == 401

    session = api.hosted_auth.new_session(app_host, "owner-token")
    client.cookies.set(SESSION, session, domain=api.settings.portal, path="/")

    # Cross-app origin refused
    bad_origin = {**edge_headers, "Origin": "https://other.example.test"}
    assert client.get("/_commons/fridge/library", headers=bad_origin).status_code == 403

    # Valid GET library from same app
    good_get = {**edge_headers, "Sec-Fetch-Site": "same-origin"}
    resp = client.get("/_commons/fridge/library", headers=good_get)
    assert resp.status_code == 200 and resp.json()["ok"] is True
    method, url, hdrs, payload = seen[-1]
    assert method == "GET" and url == "https://api.example.test/fridge/library"
    assert hdrs["Authorization"] == "Bearer owner-token"
    assert hdrs["X-Commons-Apps-Caller"] == CALLER
    assert hdrs["X-Commons-App-Slug"] == "trip"
    assert hdrs["X-Commons-App-Origin"] == "https://trip.example.test"
    assert payload is None

    # POST ticket requires exact app origin
    lib_id = "11111111-1111-4111-8111-111111111111"
    assert client.post(f"/_commons/fridge/library/{lib_id}/ticket", headers=good_get).status_code == 403
    good_post = {**edge_headers, "Origin": f"https://{app_host}", "Sec-Fetch-Site": "same-origin"}
    tresp = client.post(f"/_commons/fridge/library/{lib_id}/ticket", headers=good_post, json={})
    assert tresp.status_code == 200
    assert seen[-1][0] == "POST" and seen[-1][1].endswith(f"/fridge/library/{lib_id}/ticket")

    # Unauthorized user on private app refused
    other_session = api.hosted_auth.new_session(app_host, "other-token")
    client.cookies.set(SESSION, other_session, domain=api.settings.portal, path="/")
    assert client.get("/_commons/fridge/library", headers=good_get).status_code == 403


def test_commons_tester_login_exchanges_code_and_sets_host_bound_session(edge, monkeypatch):
    client, api = edge
    app_host = "trip.example.test"
    edge_headers = {"X-Commons-Edge-Auth": EDGE_SECRET, "X-Commons-Edge-Host": app_host}

    # Portal host cannot use /_commons/tester-login.
    assert client.get("/_commons/tester-login").status_code == 400
    assert client.post(
        "/_commons/tester-login",
        headers={"Origin": f"https://{api.settings.portal}", "Content-Type": "application/x-www-form-urlencoded"},
        content="code=valid-code-1234567890",
    ).status_code == 400

    # App host serves CSP-clean HTML and static JS.
    page = client.get("/_commons/tester-login", headers=edge_headers)
    assert page.status_code == 200
    assert 'src="/_commons/tester-login.js"' in page.text
    assert "script-src 'self'" in page.headers["content-security-policy"]
    script = client.get("/_commons/tester-login.js", headers=edge_headers)
    assert script.status_code == 200 and "/_commons/tester-login" in script.text

    seen = []

    def fake_redeem(host, code, client_ip=None):
        seen.append((host, code))
        if code != "valid-code-1234567890":
            from fastapi import HTTPException
            raise HTTPException(401, "expired")
        return "viewer-token"

    monkeypatch.setattr(api.hosted_auth, "redeem_tester_code", fake_redeem)

    # Cross-origin POST is rejected.
    bad_origin = {
        **edge_headers,
        "Origin": "https://other.example.test",
        "Content-Type": "application/x-www-form-urlencoded",
    }
    assert client.post("/_commons/tester-login", headers=bad_origin, content="code=valid-code-1234567890").status_code == 403

    # Exact app origin with valid code issues host-bound __Host-commons-session cookie.
    good_post = {
        **edge_headers,
        "Origin": f"https://{app_host}",
        "Content-Type": "application/x-www-form-urlencoded",
    }
    ok = client.post("/_commons/tester-login", headers=good_post, content="code=valid-code-1234567890")
    assert ok.status_code == 200 and ok.json() == {"ok": True, "redirect": "/"}
    assert seen == [(app_host, "valid-code-1234567890")]
    cookie_header = ok.headers.get("set-cookie", "")
    assert f"{SESSION}=" in cookie_header and "HttpOnly" in cookie_header and "Secure" in cookie_header

    # Invalid code returns 401.
    bad = client.post("/_commons/tester-login", headers=good_post, content="code=wrong-code-1234567890")
    assert bad.status_code == 401


class Supabase:
    """Supabase Auth and Fridge as the manager sees them, with answers a test can break."""

    def __init__(self, api, monkeypatch):
        self.api, self.issued = api, 0
        self.user, self.refresh, self.metadata = None, None, {}  # an HTTP status, a 200 body, or an exception to raise
        claims = {'sub': OWNER, 'iss': 'https://project.supabase.co/auth/v1', 'aud': 'authenticated', 'role': 'authenticated'}
        self.body = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip('=')

        def answer(request):
            broken = self.user if request.url.path.endswith('/user') else self.refresh
            if isinstance(broken, Exception):
                raise broken
            if isinstance(broken, int):
                return httpx.Response(broken, json={})
            if broken is not None:
                return httpx.Response(200, content=json.dumps(broken))
            if request.url.path.endswith('/user'):
                return httpx.Response(200, json={'id': OWNER, 'role': 'authenticated', 'app_metadata': self.metadata,
                                                 'user_metadata': {'commons_test_account': True}})
            self.issued += 1
            return httpx.Response(200, json=self.renewal(self.issued))

        client = httpx.Client
        monkeypatch.setattr(sys.modules['app_runtime.hosted_auth'].httpx, 'Client',
                            lambda **options: client(transport=httpx.MockTransport(answer), **options))
        monkeypatch.delattr(api.hosted_auth, 'user')

    def token(self, number):
        return f'header.{self.body}.{number}'

    def renewal(self, number, **changes):
        answer = {'access_token': self.token(number), 'refresh_token': f'refresh-{number}', 'expires_in': 3600,
                  'user': {'id': OWNER}, **changes}
        return {key: value for key, value in answer.items() if value is not ...}

    def sign_in(self, **options):
        return f'{SESSION}=' + self.api.hosted_auth.new_session(TRIP_HOST, self.token(0), **options)


@pytest.fixture
def supabase(public_edge, monkeypatch):
    c, api = public_edge
    return c, api, Supabase(api, monkeypatch)


ANONYMOUS = {'action': 'allow', 'role': 'public', 'user_id': None, 'public_route': True}
SIGNED_IN = {'action': 'allow', 'role': 'owner', 'user_id': OWNER, 'public_route': True}
SOON = {'refresh_token': 'refresh-0', 'expires_in': 60}
LATE = {'refresh_token': 'refresh-0', 'expires_in': -1}


@pytest.mark.parametrize('broken', [
    429, 500, 503, httpx.ReadTimeout('slow'), httpx.ConnectError('down'), [], 'user', {}, {'id': OWNER},
    {'role': 'authenticated'}, {'id': 'nobody', 'role': 'authenticated'}, {'id': 7, 'role': 'authenticated'},
    {'id': OWNER, 'role': None}, {'id': VIEWER, 'role': 'authenticated'},
    {'id': OWNER, 'role': 'authenticated', 'app_metadata': 'none'},
    {'id': OWNER, 'role': 'authenticated', 'is_anonymous': 'false'},
])
def test_an_upstream_failure_is_a_503_and_never_a_sign_out(supabase, broken):
    c, _, auth = supabase
    cookie = auth.sign_in()
    auth.user = broken
    assert edge_check(c, cookie=cookie).status_code == 503
    fridge = c.get('/_commons/fridge/library', headers={**relay_headers(), 'Cookie': cookie})
    assert fridge.status_code == 503
    auth.user = None
    assert edge_check(c, cookie=cookie).json() == SIGNED_IN


@pytest.mark.parametrize('status', [401, 403])
def test_a_refused_token_is_a_sign_out(supabase, status):
    c, _, auth = supabase
    cookie = auth.sign_in()
    auth.user = status
    assert edge_check(c, cookie=cookie).json() == ANONYMOUS


def test_a_manager_restart_keeps_sign_ins_and_sign_outs(supabase, monkeypatch):
    c, api, auth = supabase
    kept, closed = auth.sign_in(refresh_token='refresh-0'), auth.sign_in(refresh_token='refresh-0')
    api.hosted_auth.sessions.close(closed.split('=', 1)[1])
    api.hosted_auth.sessions.db.close()
    monkeypatch.setattr(api, 'hosted_auth', HostedAuth(
        api.settings, api.store, Sessions(api.state / 'sessions.sqlite3', CALLER)))
    assert edge_check(c, cookie=kept).json() == SIGNED_IN
    assert edge_check(c, cookie=closed).json() == ANONYMOUS
    api.hosted_auth.sessions.db.close()
    other = Sessions(api.state / 'sessions.sqlite3', 'another secret')
    assert other.get(kept.split('=', 1)[1]) is None
    other.db.close()


def test_a_sign_in_is_renewed_once_for_requests_that_arrive_together(supabase):
    c, api, auth = supabase
    cookie = auth.sign_in(**SOON)
    session = api.hosted_auth.sessions.get(cookie.split('=', 1)[1])
    with ThreadPoolExecutor(8) as pool:
        answers = list(pool.map(lambda _: api.hosted_auth.check(dict(session)), range(8)))
    assert answers == [(OWNER, auth.token(1))] * 8
    assert auth.issued == 1
    assert edge_check(c, cookie=cookie).json() == SIGNED_IN
    assert auth.issued == 1


@pytest.mark.parametrize(('sign_in', 'broken', 'expected'), [
    (SOON, 503, SIGNED_IN), (SOON, httpx.ReadTimeout('slow'), SIGNED_IN),
    (LATE, 503, 503), (LATE, 429, 503), (LATE, 401, 503), (LATE, httpx.ConnectError('down'), 503),
    (LATE, 400, ANONYMOUS), (LATE, 403, ANONYMOUS),
])
def test_only_a_refused_renewal_ends_the_sign_in(supabase, sign_in, broken, expected):
    c, _, auth = supabase
    cookie = auth.sign_in(**sign_in)
    auth.refresh = broken
    answer = edge_check(c, cookie=cookie)
    assert (answer.status_code if expected == 503 else answer.json()) == expected
    auth.refresh = None
    assert edge_check(c, cookie=cookie).json() == (ANONYMOUS if expected is ANONYMOUS else SIGNED_IN)


def test_a_renewal_cannot_reopen_a_closed_sign_in(supabase):
    _, api, auth = supabase
    session = api.hosted_auth.sessions.get(auth.sign_in(**SOON).split('=', 1)[1])
    api.hosted_auth.sessions.close_family(session['family'])
    assert api.hosted_auth.sessions.renew(session['family'], 'late', 'late', 3600) is False
    assert api.hosted_auth.check(session) == (None, None)


def test_use_extends_a_sign_in_up_to_thirty_days(supabase, monkeypatch):
    c, _, auth = supabase
    day, start = 86400, time.time()
    cookie, idle = auth.sign_in(**LATE), auth.sign_in(**LATE)
    clock = {'now': start}
    monkeypatch.setattr('app_runtime.sessions.time.time', lambda: clock['now'])
    for days, answer in [(13, SIGNED_IN), (26, SIGNED_IN), (29.9, SIGNED_IN), (30.1, ANONYMOUS)]:
        clock['now'] = start + days * day
        assert edge_check(c, cookie=cookie).json() == answer
    clock['now'] = start + 15 * day
    assert edge_check(c, cookie=idle).json() == ANONYMOUS


def test_only_supabase_app_metadata_marks_a_test_account(supabase):
    c, _, auth = supabase
    cookie = auth.sign_in()
    assert edge_check(c, cookie=cookie).json() == SIGNED_IN
    for value, marked in [('true', False), (1, False), (True, True)]:
        auth.metadata = {'commons_test_account': value}
        assert edge_check(c, cookie=cookie).json().get('test_account', False) is marked


@pytest.mark.parametrize('stuck', ['user', 'fridge', 'sign-in'])
def test_the_manager_answers_before_the_edge_gives_up(supabase, monkeypatch, stuck):
    c, api, auth = supabase
    cookie, release = auth.sign_in(), Event()
    for module in (api, sys.modules['app_runtime.hosted_auth']):
        assert module.ANSWER_S < 8
        monkeypatch.setattr(module, 'ANSWER_S', 0.2)
    hang = lambda *_: release.wait(5) and (200, b'{}')  # noqa: E731
    c.get('/_commons/login')
    target, name = {'user': (api.hosted_auth, 'user'), 'fridge': (api, '_fridge_upstream'),
                    'sign-in': (api.hosted_auth, 'exchange_code')}[stuck]
    monkeypatch.setattr(target, name, hang)
    started = time.monotonic()
    answer = (c.get('/_commons/callback?code=code') if stuck == 'sign-in' else
              c.get('/_commons/fridge/library', headers={**relay_headers(), 'Cookie': cookie}))
    assert (answer.status_code, time.monotonic() - started < 2) == (503, True)
    release.set()



@pytest.mark.parametrize('changes', [
    {'access_token': ''}, {'access_token': None}, {'access_token': 'not-a-jwt'}, {'access_token': 'a.W10.b'},
    {'refresh_token': ''}, {'refresh_token': None}, {'user': None}, {'user': {}}, {'user': {'id': VIEWER}},
    {'expires_in': 0}, {'expires_in': '3600'}, {'expires_in': ...},  # ... leaves the field out
])
def test_an_incomplete_renewal_never_replaces_working_tokens(supabase, changes):
    c, api, auth = supabase
    soon, late = auth.sign_in(**SOON), auth.sign_in(**LATE)
    auth.refresh = auth.renewal(9, **changes)
    assert edge_check(c, cookie=soon).json() == SIGNED_IN
    assert edge_check(c, cookie=late).status_code == 503
    for cookie in (soon, late):
        held = api.hosted_auth.sessions.get(cookie.split('=', 1)[1])
        assert (held['token'], held['refresh_token']) == (auth.token(0), 'refresh-0')
    auth.refresh = None
    assert edge_check(c, cookie=late).json() == SIGNED_IN


@pytest.mark.parametrize(('exchange', 'user', 'status'), [
    (429, None, 503), (500, None, 503), (503, None, 503), (401, None, 503), ({}, None, 503),
    (httpx.ReadTimeout('slow'), None, 503), (httpx.ConnectError('down'), None, 503),
    (None, 503, 503), (None, {}, 503), (400, None, 401), (404, None, 401), (None, 403, 401), (None, None, 303),
])
def test_an_outage_while_signing_in_is_a_503(supabase, exchange, user, status):
    c, _, auth = supabase
    c.get('/_commons/login')
    auth.refresh, auth.user = exchange, user
    answer = c.get('/_commons/callback?code=code')
    assert answer.status_code == status
    assert (SESSION in answer.cookies) is (status == 303)


PORTAL_CLIENT = '20000000-0000-4000-8000-000000000003'


@pytest.fixture
def commons_sign_in(supabase, monkeypatch):
    """The portal signing people in through Supabase's OAuth server, which answers without a user."""
    c, api, auth = supabase
    monkeypatch.setattr(api.hosted_auth, 'settings', replace(api.settings, portal_client_id=PORTAL_CLIENT))
    monkeypatch.setattr(api.hosted_auth, 'oauth_clients', {api.settings.mcp_client_id, PORTAL_CLIENT})
    claims = json.loads(base64.urlsafe_b64decode(auth.body + '=' * (-len(auth.body) % 4)))
    auth.body = base64.urlsafe_b64encode(json.dumps({**claims, 'client_id': PORTAL_CLIENT}).encode()).decode().rstrip('=')
    sent = []
    ask = api.hosted_auth.ask_auth

    def record(method, path, **request):
        sent.append((path, request.get('data')))
        return ask(method, path, **request)

    monkeypatch.setattr(api.hosted_auth, 'ask_auth', record)
    answer = auth.renewal
    monkeypatch.setattr(auth, 'renewal', lambda number, **changes: answer(number, **{'user': ..., **changes}))
    return c, api, auth, sent


def test_the_portal_asks_cozy_commons_who_is_signed_in(commons_sign_in):
    c, api, _, sent = commons_sign_in
    started = urlsplit(c.get('/_commons/login').headers['location'])
    asked = {key: value[0] for key, value in parse_qs(started.query).items()}
    assert (started.netloc, started.path) == ('project.supabase.co', '/auth/v1/oauth/authorize')
    assert asked.pop('code_challenge')
    assert asked == {'response_type': 'code', 'client_id': PORTAL_CLIENT, 'scope': 'email', 'code_challenge_method': 'S256',
                     'redirect_uri': 'https://apps.example.test/_commons/callback'}
    finished = c.get('/_commons/callback?code=code')
    assert (finished.status_code, finished.headers['location']) == (303, '/manage')
    path, form = sent[0]
    assert path == '/auth/v1/oauth/token' and len(form.pop('code_verifier')) >= 43
    assert form == {'grant_type': 'authorization_code', 'client_id': PORTAL_CLIENT, 'code': 'code',
                    'redirect_uri': 'https://apps.example.test/_commons/callback'}
    assert api.hosted_auth.sessions.get(finished.cookies[SESSION])['refresh_token'] == 'refresh-1'


def test_a_refused_or_cancelled_commons_sign_in_opens_nothing(commons_sign_in):
    c, _, auth, _ = commons_sign_in
    c.get('/_commons/login')
    assert c.get('/_commons/callback?error=access_denied').status_code == 400
    auth.refresh = 400
    answer = c.get('/_commons/callback?code=code')
    assert answer.status_code == 401 and SESSION not in answer.cookies


def test_a_test_account_cannot_come_in_through_commons(commons_sign_in, monkeypatch):
    c, api, _, _ = commons_sign_in
    who = api.VerifiedUser(OWNER)
    who.test_account = True
    monkeypatch.setattr(api.hosted_auth, 'user', lambda token: who)
    c.get('/_commons/login')
    answer = c.get('/_commons/callback?code=code')
    assert answer.status_code == 401 and SESSION not in answer.cookies


@pytest.mark.parametrize(('changes', 'refresh_token'), [({}, 'refresh-1'), ({'refresh_token': ...}, 'refresh-0')])
def test_a_commons_sign_in_renews_through_the_oauth_server(commons_sign_in, changes, refresh_token):
    c, api, auth, sent = commons_sign_in
    cookie = auth.sign_in(**LATE)
    auth.refresh = auth.renewal(1, **changes)
    assert edge_check(c, cookie=cookie).json() == SIGNED_IN
    assert sent[0] == ('/auth/v1/oauth/token', {
        'grant_type': 'refresh_token', 'client_id': PORTAL_CLIENT, 'refresh_token': 'refresh-0'})
    held = api.hosted_auth.sessions.get(cookie.split('=', 1)[1])
    assert (held['token'], held['refresh_token']) == (auth.token(1), refresh_token)


@pytest.mark.parametrize('changes', [
    {'access_token': 'not-a-jwt'}, {'refresh_token': ''}, {'refresh_token': None}, {'expires_in': ...}, {'someone_else': True},
])
def test_a_bad_commons_renewal_never_replaces_working_tokens(commons_sign_in, changes):
    c, api, auth, _ = commons_sign_in
    cookie = auth.sign_in(**SOON)
    if changes.pop('someone_else', False):
        claims = base64.urlsafe_b64encode(json.dumps({'sub': VIEWER, 'client_id': PORTAL_CLIENT}).encode()).decode().rstrip('=')
        changes = {'access_token': f'header.{claims}.1'}
    auth.refresh = auth.renewal(9, **changes)
    assert edge_check(c, cookie=cookie).json() == SIGNED_IN
    held = api.hosted_auth.sessions.get(cookie.split('=', 1)[1])
    assert (held['token'], held['refresh_token']) == (auth.token(0), 'refresh-0')


def test_google_sign_ins_survive_turning_on_commons_sign_in(supabase, monkeypatch):
    c, api, auth = supabase
    cookie = auth.sign_in(**LATE)
    monkeypatch.setattr(api.hosted_auth, 'settings', replace(api.settings, portal_client_id=PORTAL_CLIENT))
    assert edge_check(c, cookie=cookie).json() == SIGNED_IN


def test_the_portal_client_is_optional_and_never_the_agents_client(hosted_api, monkeypatch):
    assert Settings.load().portal_client_id == ''
    monkeypatch.setenv('APPS_PORTAL_OAUTH_CLIENT_ID', PORTAL_CLIENT)
    assert Settings.load().portal_client_id == PORTAL_CLIENT
    for wrong in ('portal', '20000000-0000-4000-8000-000000000001'):
        monkeypatch.setenv('APPS_PORTAL_OAUTH_CLIENT_ID', wrong)
        with pytest.raises(ValueError, match='APPS_PORTAL_OAUTH_CLIENT_ID'):
            Settings.load()
