"""Unit and security-boundary tests for isolated admin-owned test accounts."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import importlib.util
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from admin.routes import router as admin_router
from commons_account.routes import require_live_user, router as commons_account_router
from test_accounts import routes as ta_routes
from test_accounts.asks import ASK_TTL_SECONDS, MAX_OPEN_ASKS, AskBook
from test_accounts.store import (
    AGENT_KEY_PREFIX,
    MAX_TEST_ACCOUNTS_PER_OWNER,
    TESTER_EMAIL_DOMAIN,
    hash_secret,
    mint_supabase_session,
)
from tests.jwt_helpers import JwtTestIssuer

ADMIN_A = '00000000-0000-4000-8000-0000000000a1'
ADMIN_B = '00000000-0000-4000-8000-0000000000b2'
MEMBER_ID = '00000000-0000-4000-8000-0000000000c3'
CALLER_SECRET = 's' * 48
JWT = JwtTestIssuer()


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


class FakeQuery:
    def __init__(self, db, name):
        self.db = db
        self.name = name
        self.filters = []
        self._limit = None
        self._order = None
        self._op = 'select'
        self._payload = None

    def select(self, *_):
        self._op = 'select'
        return self

    def insert(self, payload):
        self._op = 'insert'
        self._payload = payload
        return self

    def update(self, payload):
        self._op = 'update'
        self._payload = payload
        return self

    def delete(self):
        self._op = 'delete'
        return self

    def eq(self, col, val):
        self.filters.append(lambda r: r.get(col) == val)
        return self

    def is_(self, col, val):
        if val == 'null':
            self.filters.append(lambda r: r.get(col) is None)
        return self

    def in_(self, col, vals):
        allowed = set(vals)
        self.filters.append(lambda r: r.get(col) in allowed)
        return self

    def order(self, col, desc=False):
        self._order = (col, desc)
        return self

    def limit(self, n):
        self._limit = n
        return self

    def execute(self):
        rows = self.db.tables.setdefault(self.name, [])
        if self._op == 'insert':
            items = self._payload if isinstance(self._payload, list) else [self._payload]
            inserted = []
            for item in items:
                row = dict(item)
                row.setdefault('id', str(uuid4()))
                row.setdefault('created_at', _now_iso())
                row.setdefault('revoked_at', None)
                row.setdefault('consumed_at', None)
                row.setdefault('last_used_at', None)
                rows.append(row)
                inserted.append(dict(row))
            return SimpleNamespace(data=inserted)
        matched = [r for r in rows if all(fn(r) for fn in self.filters)]
        if self._op == 'update':
            updated = []
            for r in matched:
                r.update(self._payload)
                updated.append(dict(r))
            return SimpleNamespace(data=updated)
        if self._op == 'delete':
            remaining = [r for r in rows if r not in matched]
            self.db.tables[self.name] = remaining
            return SimpleNamespace(data=[dict(r) for r in matched])
        if self._order:
            col, desc = self._order
            matched.sort(key=lambda r: r.get(col) or '', reverse=desc)
        if self._limit is not None:
            matched = matched[:self._limit]
        return SimpleNamespace(data=[dict(r) for r in matched])


class FakeAuthAdmin:
    def __init__(self, db):
        self.db = db
        self.deleted: list[str] = []

    def create_user(self, attrs):
        uid = str(uuid4())
        user = SimpleNamespace(
            id=uid,
            email=attrs['email'],
            email_confirmed_at=_now_iso() if attrs.get('email_confirm') else None,
            is_anonymous=False,
            user_metadata=dict(attrs.get('user_metadata') or {}),
            app_metadata=dict(attrs.get('app_metadata') or {}),
        )
        self.db.users[uid] = user
        return SimpleNamespace(user=user)

    def get_user_by_id(self, uid):
        return SimpleNamespace(user=self.db.users.get(str(uid)))

    def delete_user(self, uid):
        self.deleted.append(str(uid))
        self.db.users.pop(str(uid), None)


class FakeAuth:
    def __init__(self, db):
        self.db = db
        self.admin = FakeAuthAdmin(db)

    def get_user(self, token):
        uid = self.db.token_to_user.get(token)
        if not uid:
            raise ValueError('bad token')
        return SimpleNamespace(user=self.db.users[uid])


class FakeDB:
    def __init__(self):
        self.users = {
            ADMIN_A: SimpleNamespace(id=ADMIN_A, email='a@example.test', email_confirmed_at=_now_iso(),
                                     is_anonymous=False, user_metadata={'full_name': 'Admin A'}, app_metadata={}),
            ADMIN_B: SimpleNamespace(id=ADMIN_B, email='b@example.test', email_confirmed_at=_now_iso(),
                                     is_anonymous=False, user_metadata={'full_name': 'Admin B'}, app_metadata={}),
            MEMBER_ID: SimpleNamespace(id=MEMBER_ID, email='m@example.test', email_confirmed_at=_now_iso(),
                                       is_anonymous=False, user_metadata={'full_name': 'Member'}, app_metadata={}),
        }
        self.roles = {ADMIN_A: 'admin', ADMIN_B: 'admin', MEMBER_ID: 'member'}
        self.token_to_user = {}
        self.tables: dict[str, list[dict]] = {
            'commons_test_accounts': [],
            'commons_test_account_tokens': [],
            'commons_test_signin_tokens': [],
            'commons_profiles': [],
            'dice_profiles': [],
            'fridge_library_grants': [],
        }
        self.auth = FakeAuth(self)

    def table(self, name):
        return FakeQuery(self, name)

    def rpc(self, name, params):
        def _exec():
            if name == 'commons_get_role':
                uid = params['p_user_id']
                if any(row['test_user_id'] == uid for row in self.tables['commons_test_accounts']):
                    return SimpleNamespace(data='member')
                return SimpleNamespace(data=self.roles.get(uid, 'member'))
            if name == 'commons_set_role':
                uid = params['p_user_id']
                self.roles[uid] = params['p_role']
                return SimpleNamespace(data=params['p_role'])
            if name == 'commons_exchange_test_account_token':
                tok_hash = params['p_token_hash']
                for tok in self.tables['commons_test_account_tokens']:
                    if tok['token_hash'] == tok_hash and tok['revoked_at'] is None:
                        acc = next((a for a in self.tables['commons_test_accounts']
                                    if a['id'] == tok['test_account_id'] and a['revoked_at'] is None), None)
                        if not acc or self.roles.get(acc['owner_user_id']) != 'admin':
                            return SimpleNamespace(data=None)
                        tok['last_used_at'] = _now_iso()
                        acc['last_used_at'] = _now_iso()
                        return SimpleNamespace(data={
                            'test_account_id': acc['id'],
                            'owner_user_id': acc['owner_user_id'],
                            'test_user_id': acc['test_user_id'],
                            'label': acc['label'],
                        })
                return SimpleNamespace(data=None)
            if name == 'commons_consume_test_signin_token':
                code_hash = params['p_code_hash']
                host = params['p_target_host'].strip().lower()
                now = datetime.now(timezone.utc)
                for row in self.tables['commons_test_signin_tokens']:
                    if row['code_hash'] == code_hash:
                        exp = datetime.fromisoformat(row['expires_at'].replace('Z', '+00:00'))
                        if row['consumed_at'] is not None or exp <= now or row['target_host'] != host:
                            return SimpleNamespace(data=None)
                        acc = next((a for a in self.tables['commons_test_accounts']
                                    if a['id'] == row['test_account_id'] and a['revoked_at'] is None), None)
                        if not acc or self.roles.get(acc['owner_user_id']) != 'admin':
                            return SimpleNamespace(data=None)
                        row['consumed_at'] = _now_iso()
                        acc['last_used_at'] = _now_iso()
                        return SimpleNamespace(data={
                            'test_account_id': acc['id'],
                            'owner_user_id': acc['owner_user_id'],
                            'test_user_id': acc['test_user_id'],
                            'label': acc['label'],
                        })
                return SimpleNamespace(data=None)
            raise AssertionError(f'unexpected rpc {name}')
        return SimpleNamespace(execute=_exec)


def _make_app(monkeypatch):
    monkeypatch.setenv('APPS_MANAGER_CALLER_SECRET', CALLER_SECRET)
    monkeypatch.setenv('APPS_DOMAIN', 'cozycommons.dev')
    monkeypatch.setenv('COMMONS_PUBLIC_ORIGIN', 'https://cozycommons.dev')
    ta_routes._RATE_BUCKETS.clear()
    monkeypatch.setattr(ta_routes, 'ASKS', AskBook())

    db = FakeDB()
    app = FastAPI()
    app.state.supabase_jwt = JWT.verifier()
    app.state.analytics_supabase = db
    app.state.mcp_supabase = db

    def fake_mint(*, email, expected_user_id):
        access = f'sb-access-{expected_user_id}'
        refresh = f'sb-refresh-{expected_user_id}'
        db.token_to_user[access] = expected_user_id
        return {'access_token': access, 'refresh_token': refresh, 'expires_in': 3600}

    app.state.mint_test_session = fake_mint
    app.include_router(admin_router, prefix='/admin')
    app.include_router(ta_routes.admin_router, prefix='/admin')
    app.include_router(ta_routes.internal_router, prefix='/admin/internal')
    app.include_router(commons_account_router, prefix='/account')
    app.include_router(ta_routes.account_router, prefix='/account')

    def auth_for(uid):
        header = JWT.auth_header(uid, email=db.users[uid].email, user_metadata=db.users[uid].user_metadata)
        db.token_to_user[header['Authorization'][7:]] = uid
        return header

    return TestClient(app), db, auth_for


def test_create_list_rotate_revoke_and_delete_lifecycle(monkeypatch):
    client, db, auth_for = _make_app(monkeypatch)
    admin_a = auth_for(ADMIN_A)
    admin_b = auth_for(ADMIN_B)
    member = auth_for(MEMBER_ID)

    # Non-admin is forbidden.
    assert client.get('/admin/test-accounts', headers=member).status_code == 403
    assert client.post('/admin/test-accounts', headers=member, json={'label': 'Nope'}).status_code == 403

    # Create a test account.
    created = client.post('/admin/test-accounts', headers=admin_a, json={'label': 'Sprout QA'})
    assert created.status_code == 201, created.text
    body = created.json()
    key = body['agent_key']
    acc = body['test_account']
    assert key.startswith(AGENT_KEY_PREFIX)
    assert acc['label'] == 'Sprout QA'
    assert acc['has_active_key'] is True
    assert acc['key_prefix'] == key[:12]
    assert db.users[acc['test_user_id']].email.endswith('@' + TESTER_EMAIL_DOMAIN)
    assert db.users[acc['test_user_id']].app_metadata['commons_test_account'] is True

    # Never returns plaintext key on list; admin B cannot see admin A's test account.
    listed_a = client.get('/admin/test-accounts', headers=admin_a).json()['test_accounts']
    assert len(listed_a) == 1 and 'agent_key' not in listed_a[0]
    assert client.get('/admin/test-accounts', headers=admin_b).json()['test_accounts'] == []

    # Cross-owner mutations are 404.
    assert client.post(f"/admin/test-accounts/{acc['id']}/rotate-key", headers=admin_b).status_code == 404
    assert client.delete(f"/admin/test-accounts/{acc['id']}", headers=admin_b).status_code == 404

    # Summary endpoint exposes caller's test accounts for Fridge Sharing, and nothing for others.
    assert client.get('/account/test-accounts/summary', headers=admin_a).json() == {
        'test_accounts': [{'user_id': acc['test_user_id'], 'label': 'Sprout QA'}],
    }
    assert client.get('/account/test-accounts/summary', headers=member).json() == {'test_accounts': []}

    # Rotate key invalidates old key immediately.
    rotated = client.post(f"/admin/test-accounts/{acc['id']}/rotate-key", headers=admin_a).json()
    new_key = rotated['agent_key']
    assert new_key != key and new_key.startswith(AGENT_KEY_PREFIX)
    assert client.post('/account/test-accounts/exchange',
                       headers={'Authorization': f'Bearer {key}'}, json={'target': 'sprout'}).status_code == 401
    exchanged = client.post('/account/test-accounts/exchange',
                            headers={'Authorization': f'Bearer {new_key}'}, json={'target': 'sprout'})
    assert exchanged.status_code == 200

    # Revoking key cuts off exchange.
    assert client.delete(f"/admin/test-accounts/{acc['id']}/key", headers=admin_a).status_code == 204
    assert client.post('/account/test-accounts/exchange',
                       headers={'Authorization': f'Bearer {new_key}'}, json={'target': 'sprout'}).status_code == 401

    # Add a simulated Fridge grant, then delete test account: grant + auth user are revoked.
    db.tables['fridge_library_grants'].append({
        'id': str(uuid4()), 'owner_user_id': ADMIN_A, 'grantee_user_id': acc['test_user_id'],
        'library_id': str(uuid4()), 'revoked_at': None, 'expires_at': None,
    })
    assert client.delete(f"/admin/test-accounts/{acc['id']}", headers=admin_a).status_code == 204
    assert db.tables['fridge_library_grants'][0]['revoked_at'] is not None
    assert acc['test_user_id'] in db.auth.admin.deleted
    assert client.get('/admin/test-accounts', headers=admin_a).json()['test_accounts'] == []


def test_signin_link_redeem_flows_for_sprout_and_commons(monkeypatch):
    client, db, auth_for = _make_app(monkeypatch)
    admin_a = auth_for(ADMIN_A)
    created = client.post('/admin/test-accounts', headers=admin_a, json={'label': 'Sprout Bot'}).json()
    acc = created['test_account']
    key = created['agent_key']

    # 1) Exchange agent key for a Sprout sign-in link (single-use, fragment code).
    link_res = client.post(
        '/account/test-accounts/exchange',
        headers={'Authorization': f'Bearer {key}'},
        json={'target': 'sprout', 'mode': 'link'},
    )
    assert link_res.status_code == 200
    url = link_res.json()['sign_in_url']
    parsed = urlsplit(url)
    assert parsed.scheme == 'https' and parsed.netloc == 'sprout.cozycommons.dev'
    assert parsed.path == '/_commons/tester-login' and parsed.query == ''
    code = parse_qs(parsed.fragment)['code'][0]

    # Wrong caller secret or wrong target host is refused without consuming the code.
    assert client.post('/admin/internal/tester-redeem', json={'code': code, 'target_host': 'sprout.cozycommons.dev'}).status_code == 403
    assert client.post(
        '/admin/internal/tester-redeem',
        headers={'X-Commons-Apps-Caller': CALLER_SECRET},
        json={'code': code, 'target_host': 'workout.cozycommons.dev'},
    ).status_code == 401

    # Right host consumes code once and returns real session token.
    redeemed = client.post(
        '/admin/internal/tester-redeem',
        headers={'X-Commons-Apps-Caller': CALLER_SECRET},
        json={'code': code, 'target_host': 'sprout.cozycommons.dev'},
    )
    assert redeemed.status_code == 200
    assert redeemed.json()['user_id'] == acc['test_user_id']
    assert redeemed.json()['access_token'].startswith('sb-access-')

    # Replay fails.
    replay = client.post(
        '/admin/internal/tester-redeem',
        headers={'X-Commons-Apps-Caller': CALLER_SECRET},
        json={'code': code, 'target_host': 'sprout.cozycommons.dev'},
    )
    assert replay.status_code == 401

    # 2) Commons sign-in link via admin UI endpoint + browser redeem.
    commons_link = client.post(
        f"/admin/test-accounts/{acc['id']}/sign-in-link",
        headers=admin_a,
        json={'target': 'commons', 'next': '/fridge'},
    )
    assert commons_link.status_code == 200
    c_parsed = urlsplit(commons_link.json()['sign_in_url'])
    assert c_parsed.path == '/account/tester-login'
    frag = parse_qs(c_parsed.fragment)
    c_code = frag['code'][0]
    assert frag['next'] == ['/fridge']

    # Cross-origin browser redeem is blocked.
    assert client.post(
        '/account/tester-login/redeem',
        headers={'Origin': 'https://evil.example'},
        json={'code': c_code},
    ).status_code == 403

    ok = client.post(
        '/account/tester-login/redeem',
        headers={'Origin': 'https://cozycommons.dev'},
        json={'code': c_code},
    )
    assert ok.status_code == 200
    assert ok.json()['test_user_id'] == acc['test_user_id']
    assert ok.json()['refresh_token'].startswith('sb-refresh-')
    # Single-use enforced.
    assert client.post(
        '/account/tester-login/redeem',
        headers={'Origin': 'https://cozycommons.dev'},
        json={'code': c_code},
    ).status_code == 401

    # 3) Exchange key for direct API bearer token.
    tok = client.post(
        '/account/test-accounts/exchange',
        headers={'Authorization': f'Bearer {key}'},
        json={'mode': 'token'},
    )
    assert tok.status_code == 200
    assert tok.json()['access_token'] == f"sb-access-{acc['test_user_id']}"
    assert 'refresh_token' not in tok.json()


def test_test_account_is_blocked_from_admin_and_live_mutations_and_cannot_impersonate_humans(monkeypatch):
    client, db, auth_for = _make_app(monkeypatch)
    admin_a = auth_for(ADMIN_A)
    created = client.post('/admin/test-accounts', headers=admin_a, json={'label': 'Locked Bot'}).json()
    acc = created['test_account']
    key = created['agent_key']
    test_uid = acc['test_user_id']

    # Even if someone tampered with roles table, require_admin and require_live_user reject test accounts.
    db.roles[test_uid] = 'admin'
    tester_headers = JWT.auth_header(
        test_uid,
        email=db.users[test_uid].email,
        app_metadata={'commons_test_account': True},
    )
    db.token_to_user[tester_headers['Authorization'][7:]] = test_uid
    assert client.get('/admin/session', headers=tester_headers).status_code == 403
    assert client.get('/admin/test-accounts', headers=tester_headers).status_code == 403
    assert client.get('/account/test-accounts/summary', headers=tester_headers).status_code == 403

    with pytest.raises(Exception) as exc_info:
        require_live_user(db.users[test_uid])
    assert exc_info.value.status_code == 403

    # Double-lock: even if a DB row pointed at a real human user_id, minting refuses!
    db.tables['commons_test_accounts'][0]['test_user_id'] = MEMBER_ID
    assert client.post(
        '/account/test-accounts/exchange',
        headers={'Authorization': f'Bearer {key}'},
        json={'mode': 'token'},
    ).status_code == 403

    # Restore valid test_user_id, then demote owner admin: agent key immediately stops working.
    db.tables['commons_test_accounts'][0]['test_user_id'] = test_uid
    db.roles[ADMIN_A] = 'member'
    assert client.post(
        '/account/test-accounts/exchange',
        headers={'Authorization': f'Bearer {key}'},
        json={'mode': 'link', 'target': 'sprout'},
    ).status_code == 401


def test_cap_and_unsafe_next_paths_rejected(monkeypatch):
    client, db, auth_for = _make_app(monkeypatch)
    admin_a = auth_for(ADMIN_A)
    first = None
    for idx in range(MAX_TEST_ACCOUNTS_PER_OWNER):
        res = client.post('/admin/test-accounts', headers=admin_a, json={'label': f'Bot {idx}'})
        assert res.status_code == 201
        first = first or res.json()['test_account']
    over = client.post('/admin/test-accounts', headers=admin_a, json={'label': 'Too Many'})
    assert over.status_code == 409

    for bad_next in ('https://evil.test', '//evil.test', '/admin', '/admin/users', '/account/tester-login'):
        res = client.post(
            f"/admin/test-accounts/{first['id']}/sign-in-link",
            headers=admin_a,
            json={'target': 'commons', 'next': bad_next},
        )
        assert res.status_code == 422, bad_next

    for reserved in ('apps', 'api', 'admin', 'auth', 'chat'):
        res = client.post(
            f"/admin/test-accounts/{first['id']}/sign-in-link",
            headers=admin_a,
            json={'target': reserved},
        )
        assert res.status_code == 422, reserved


def test_delete_fails_closed_if_auth_delete_fails_and_revokes_all_owners_grants(monkeypatch):
    client, db, auth_for = _make_app(monkeypatch)
    admin_a = auth_for(ADMIN_A)
    created = client.post('/admin/test-accounts', headers=admin_a, json={'label': 'Cleanup Bot'}).json()
    acc = created['test_account']
    db.tables['fridge_library_grants'].append({
        'id': str(uuid4()), 'owner_user_id': ADMIN_B, 'grantee_user_id': acc['test_user_id'],
        'library_id': str(uuid4()), 'revoked_at': None, 'expires_at': None,
    })

    def fail_delete(_uid):
        raise RuntimeError('gotrue unavailable')

    monkeypatch.setattr(db.auth.admin, 'delete_user', fail_delete)
    res = client.delete(f"/admin/test-accounts/{acc['id']}", headers=admin_a)
    assert res.status_code == 503
    # Even on Auth failure, DB rows and cross-owner grants are immediately revoked.
    assert db.tables['fridge_library_grants'][0]['revoked_at'] is not None
    assert db.tables['commons_test_accounts'][0]['revoked_at'] is not None


def test_current_user_live_rejects_test_accounts_directly(monkeypatch):
    client, db, auth_for = _make_app(monkeypatch)
    admin_a = auth_for(ADMIN_A)
    created = client.post('/admin/test-accounts', headers=admin_a, json={'label': 'Live Guard Bot'}).json()
    test_uid = created['test_account']['test_user_id']
    tester_headers = JWT.auth_header(
        test_uid,
        email=db.users[test_uid].email,
        app_metadata={'commons_test_account': True},
    )
    db.token_to_user[tester_headers['Authorization'][7:]] = test_uid
    # DELETE /account/connections/{id} uses current_user_live.
    res = client.delete(f'/account/connections/{uuid4()}', headers=tester_headers)
    assert res.status_code == 403


def test_admin_demotion_revokes_and_deletes_owners_test_accounts(monkeypatch):
    client, db, auth_for = _make_app(monkeypatch)
    admin_a = auth_for(ADMIN_A)
    admin_b = auth_for(ADMIN_B)
    created = client.post('/admin/test-accounts', headers=admin_b, json={'label': 'Demoted Bot'}).json()
    test_uid = created['test_account']['test_user_id']
    key = created['agent_key']

    demote = client.put(
        f'/admin/users/{ADMIN_B}/role',
        headers=admin_a,
        json={'role': 'member', 'expected_role': 'admin'},
    )
    assert demote.status_code == 200
    assert test_uid in db.auth.admin.deleted
    assert db.tables['commons_test_accounts'][0]['revoked_at'] is not None
    assert client.post(
        '/account/test-accounts/exchange',
        headers={'Authorization': f'Bearer {key}'},
        json={'target': 'sprout'},
    ).status_code == 401


def test_mint_supabase_session_verifies_user_id_and_never_leaks_tokens():
    target_uid = str(uuid4())
    calls = []

    class FakeHttp:
        def post(self, url, headers=None, json=None):
            calls.append((url, json))
            if url.endswith('/admin/generate_link'):
                return SimpleNamespace(status_code=200, json=lambda: {'hashed_token': 'h-tok'})
            if url.endswith('/auth/v1/verify'):
                return SimpleNamespace(status_code=200, json=lambda: {
                    'access_token': 'jwt-123',
                    'refresh_token': 'ref-456',
                    'expires_in': 3600,
                    'user': {'id': target_uid},
                })
            raise AssertionError(url)

    session = mint_supabase_session(
        'https://proj.supabase.co',
        'svc-key',
        email=f'tester-1@{TESTER_EMAIL_DOMAIN}',
        expected_user_id=target_uid,
        http_client=FakeHttp(),
    )
    assert session == {'access_token': 'jwt-123', 'refresh_token': 'ref-456', 'expires_in': 3600}
    assert calls[0][0] == 'https://proj.supabase.co/auth/v1/admin/generate_link'
    assert calls[1][0] == 'https://proj.supabase.co/auth/v1/verify'

    # Identity mismatch fails closed.
    with pytest.raises(Exception) as exc_info:
        mint_supabase_session(
            'https://proj.supabase.co',
            'svc-key',
            email=f'tester-1@{TESTER_EMAIL_DOMAIN}',
            expected_user_id=str(uuid4()),
            http_client=FakeHttp(),
        )
    assert exc_info.value.status == 503


ASK = {'device': 'mac-mini', 'accounts': ['Battlefront 1', ' Battlefront  2 '], 'share': ['openbf']}


def _claim(client, ask, secret=None):
    return client.post(f"/account/test-accounts/asks/{ask['ask_id']}/claim", json={'claim_secret': secret or ask['claim_secret']})


def test_an_agent_asks_and_one_approval_hands_it_the_keys(monkeypatch):
    client, db, auth_for = _make_app(monkeypatch)
    admin, member = auth_for(ADMIN_A), auth_for(MEMBER_ID)
    opened = client.post('/account/test-accounts/asks', json=ASK)
    assert opened.status_code == 201 and 'no-store' in opened.headers['cache-control']
    ask = opened.json()
    path = f"/admin/test-accounts/asks/{ask['ask_id']}"
    assert ask['approve_url'] == f"https://cozycommons.dev/admin?section=testers&ask={ask['ask_id']}"
    assert ask['claim_secret'] not in ask['approve_url']
    assert _claim(client, ask).json() == {'state': 'pending'}

    for headers in ({}, member):
        assert client.get(path, headers=headers).status_code in (401, 403)
        assert client.post(f'{path}/approve', headers=headers).status_code in (401, 403)
        assert client.post(f'{path}/refuse', headers=headers).status_code in (401, 403)
    assert client.get(path, headers=admin).json() == {
        'device': 'mac-mini', 'code': ask['code'], 'accounts': ['Battlefront 1', 'Battlefront 2'], 'share': ['openbf'], 'state': 'pending',
    }

    approved = client.post(f'{path}/approve', headers=admin)
    assert [a['label'] for a in approved.json()['test_accounts']] == ['Battlefront 1', 'Battlefront 2']
    # Pressed again, as after a lost answer, it names the same accounts.
    assert client.post(f'{path}/approve', headers=admin).json() == approved.json()
    assert client.post(f'{path}/approve', headers=auth_for(ADMIN_B)).status_code == 409
    assert client.post(f'{path}/refuse', headers=admin).status_code == 409

    assert _claim(client, ask, 'x' * 43).status_code == 404
    claimed = _claim(client, ask).json()
    assert claimed['state'] == 'approved' and [a['label'] for a in claimed['accounts']] == ['Battlefront 1', 'Battlefront 2']
    assert _claim(client, ask).json() == claimed
    for account in claimed['accounts']:
        assert account['agent_key'] not in approved.text
        exchanged = client.post('/account/test-accounts/exchange', headers={'Authorization': f"Bearer {account['agent_key']}"}, json={'mode': 'token'})
        assert exchanged.json()['test_user_id'] == account['test_user_id']
    assert len(client.get('/admin/test-accounts', headers=admin).json()['test_accounts']) == 2


def test_a_refused_ask_makes_nothing(monkeypatch):
    client, _db, auth_for = _make_app(monkeypatch)
    admin = auth_for(ADMIN_A)
    ask = client.post('/account/test-accounts/asks', json=ASK).json()
    path = f"/admin/test-accounts/asks/{ask['ask_id']}"
    assert client.post(f'{path}/refuse', headers=admin).status_code == 204
    assert client.post(f'{path}/approve', headers=admin).status_code == 409
    assert _claim(client, ask).json() == {'state': 'refused'}
    assert client.get('/admin/test-accounts', headers=admin).json()['test_accounts'] == []


def test_a_second_press_after_a_failure_makes_only_what_is_missing(monkeypatch):
    client, _db, auth_for = _make_app(monkeypatch)
    admin_a, admin_b = auth_for(ADMIN_A), auth_for(ADMIN_B)
    ask = client.post('/account/test-accounts/asks', json=ASK).json()
    path = f"/admin/test-accounts/asks/{ask['ask_id']}"
    create, calls = ta_routes.TestAccountStore.create_account, []

    def flaky(self, owner, label):
        calls.append(label)
        if len(calls) == 2:
            raise ta_routes.TestAccountError(503, 'Could not create the test account.')
        return create(self, owner, label)

    monkeypatch.setattr(ta_routes.TestAccountStore, 'create_account', flaky)
    assert client.post(f'{path}/approve', headers=admin_a).status_code == 503
    assert _claim(client, ask).json() == {'state': 'pending'}
    assert client.post(f'{path}/approve', headers=admin_b).status_code == 409
    assert client.post(f'{path}/refuse', headers=admin_a).status_code == 409
    assert client.post(f'{path}/approve', headers=admin_a).status_code == 200
    assert calls == ['Battlefront 1', 'Battlefront 2', 'Battlefront 2']
    assert len(_claim(client, ask).json()['accounts']) == 2


def test_an_ask_that_does_not_fit_makes_nothing_until_there_is_room(monkeypatch):
    client, _db, auth_for = _make_app(monkeypatch)
    admin = auth_for(ADMIN_A)
    held = [client.post('/admin/test-accounts', headers=admin, json={'label': f'Old {i}'}).json()['test_account'] for i in range(MAX_TEST_ACCOUNTS_PER_OWNER - 1)]
    ask = client.post('/account/test-accounts/asks', json=ASK).json()
    path = f"/admin/test-accounts/asks/{ask['ask_id']}"
    full = client.post(f'{path}/approve', headers=admin)
    assert full.status_code == 409 and 'Delete 1 below' in full.json()['detail']
    assert len(client.get('/admin/test-accounts', headers=admin).json()['test_accounts']) == len(held)
    assert client.delete(f"/admin/test-accounts/{held[0]['id']}", headers=admin).status_code == 204
    assert client.post(f'{path}/approve', headers=admin).status_code == 200


def test_waiting_agents_do_not_use_up_the_limit_and_a_made_up_header_does_not_dodge_it(monkeypatch):
    client, _db, _auth_for = _make_app(monkeypatch)
    ask = client.post('/account/test-accounts/asks', json=ASK).json()
    assert {_claim(client, ask).status_code for _ in range(ta_routes.CLAIM_LIMIT + 5)} == {200}
    guesses = [_claim(client, ask, 'x' * 43).status_code for _ in range(ta_routes.CLAIM_LIMIT + 1)]
    assert guesses == [404] * ta_routes.CLAIM_LIMIT + [429]
    asks = [client.post('/account/test-accounts/asks', json=ASK, headers={'CF-Connecting-IP': f'192.0.2.{i}'}).status_code for i in range(ta_routes.ASK_LIMIT)]
    assert asks[-1] == 429


def test_asks_are_bounded_and_expire(monkeypatch):
    client, _db, auth_for = _make_app(monkeypatch)
    admin = auth_for(ADMIN_A)
    moment = [1000.0]
    monkeypatch.setattr(ta_routes, 'ASKS', AskBook(clock=lambda: moment[0]))
    for bad in ({**ASK, 'accounts': []}, {**ASK, 'accounts': ['a'] * 5}, {**ASK, 'accounts': ['\x07']}, {**ASK, 'share': ['../x']}, {**ASK, 'device': '<b>'}, {**ASK, 'more': 1}):
        assert client.post('/account/test-accounts/asks', json=bad).status_code == 422
    ta_routes._RATE_BUCKETS.clear()
    asks = [client.post('/account/test-accounts/asks', json=ASK) for _ in range(ta_routes.ASK_LIMIT + 1)]
    assert [r.status_code for r in asks] == [201] * ta_routes.ASK_LIMIT + [429]
    moment[0] += ASK_TTL_SECONDS
    first = asks[0].json()
    assert client.post(f"/admin/test-accounts/asks/{first['ask_id']}/approve", headers=admin).status_code == 404
    assert _claim(client, first).status_code == 404
    book = AskBook(clock=lambda: moment[0])
    for _ in range(MAX_OPEN_ASKS):
        book.open(device='x', labels=['a'], share=[])
    with pytest.raises(ta_routes.TestAccountError):
        book.open(device='x', labels=['a'], share=[])
    moment[0] += ASK_TTL_SECONDS
    book.open(device='x', labels=['a'], share=[])


@pytest.fixture
def agent(monkeypatch, tmp_path, capsys):
    client, _db, auth_for = _make_app(monkeypatch)
    admin = auth_for(ADMIN_A)
    spec = importlib.util.spec_from_file_location('cozy_tester', Path(__file__).parents[4] / 'scripts' / 'cozy-tester.py')
    script = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(script)
    monkeypatch.setattr(script, 'ACCOUNTS_DIR', tmp_path / 'testers')
    during = []

    def post(url, payload, key=None):
        answer = client.post(urlsplit(url).path, json=payload, headers={'Authorization': f'Bearer {key}'} if key else {})
        if answer.status_code >= 400:
            raise script.Refused(answer.status_code, answer.text)
        return answer.json()

    def asked():
        return parse_qs(urlsplit(capsys.readouterr().out.split()[-1]).query)['ask'][0]

    monkeypatch.setattr(script, '_post', post)
    monkeypatch.setattr(script.time, 'sleep', lambda _seconds: during.pop(0)())
    return SimpleNamespace(
        script=script, during=during, asked=asked, folder=tmp_path / 'testers', monkeypatch=monkeypatch, post=post,
        answer=lambda ask_id, verb='approve': client.post(f'/admin/test-accounts/asks/{ask_id}/{verb}', headers=admin),
    )


ASK_ARGS = ['--ask', 'Battlefront 1', '--ask', 'Battlefront 2', '--share', 'openbf']


def test_the_agent_script_waits_for_the_approval_and_keeps_the_keys_private(agent, capsys):
    agent.during.extend([lambda: None, lambda: agent.answer(agent.asked())])
    assert agent.script.main(ASK_ARGS) == 0
    out = capsys.readouterr()
    files = sorted(agent.folder.iterdir())
    assert [f.name for f in files] == ['battlefront-1.key', 'battlefront-2.key']
    assert all(f.stat().st_mode & 0o777 == 0o600 and f.read_text().startswith(AGENT_KEY_PREFIX) for f in files)
    assert AGENT_KEY_PREFIX not in out.out + out.err

    assert agent.script.main(ASK_ARGS) == 0  # saved keys need no second approval
    assert 'Nothing more is shared' in capsys.readouterr().err
    assert agent.script.main(['--account', 'Battlefront 2', '--mode', 'token']) == 0
    assert capsys.readouterr().out.strip().splitlines()[-1].startswith('sb-access-')
    files[1].write_text(AGENT_KEY_PREFIX + 'x' * 40)
    with pytest.raises(SystemExit, match='no longer works'):
        agent.script.main(['--account', 'Battlefront 2', '--mode', 'token'])


def test_a_stopped_agent_goes_on_with_the_same_link_and_misses_nothing(agent):
    def stop():
        raise KeyboardInterrupt

    agent.during.append(stop)
    with pytest.raises(KeyboardInterrupt):
        agent.script.main(ASK_ARGS)
    first = agent.asked()
    assert [f.stat().st_mode & 0o777 for f in agent.folder.iterdir()] == [0o600]
    agent.during.append(stop)
    with pytest.raises(KeyboardInterrupt):
        agent.script.main(ASK_ARGS)
    assert agent.asked() == first
    agent.answer(first)
    assert agent.script.main(ASK_ARGS) == 0
    assert sorted(f.name for f in agent.folder.iterdir()) == ['battlefront-1.key', 'battlefront-2.key']


def test_a_bad_connection_does_not_end_the_wait_and_a_refusal_does(agent):
    broken = [ConnectionResetError(), TimeoutError(), agent.script.http.client.RemoteDisconnected(), agent.script.Refused(429, 'slow down')]

    def flaky(url, payload, key=None):
        if url.endswith('/claim') and broken:
            raise broken.pop()
        return agent.post(url, payload, key)

    agent.monkeypatch.setattr(agent.script, '_post', flaky)
    agent.during.extend([lambda: None] * 4 + [lambda: agent.answer(agent.asked(), 'refuse')])
    with pytest.raises(SystemExit, match='refused'):
        agent.script.main(ASK_ARGS)
    assert broken == [] and list(agent.folder.iterdir()) == []
