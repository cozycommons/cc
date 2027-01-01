"""Unit and security-boundary tests for isolated admin-owned test accounts."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient
from gotrue.errors import AuthApiError
import pytest

from admin.routes import router as admin_router
from arcade.fridge_maps import _matching_libraries
from arcade.routes import router as arcade_router, store as arcade_store
from cli_auth.auth import CliIdentity
from commons_account.routes import require_live_user, router as commons_account_router
from supabase_jwt import SessionUser
from test_accounts import routes as ta_routes
from fridge.store import Store as FridgeStore
from test_accounts.store import (
    AGENT_KEY_PREFIX,
    FUN_PERSONA_NAMES,
    MAX_ACCOUNTS_PER_CONNECT,
    MAX_TEST_ACCOUNTS_PER_OWNER,
    POOL_KEY_PREFIX,
    TESTER_EMAIL_DOMAIN,
    TestAccountStore,
    hash_secret,
    mint_supabase_session,
)
from tests.jwt_helpers import JwtTestIssuer
from tests.test_fridge import fridge, needs_database  # noqa: F401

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

    def gt(self, col, val):
        self.filters.append(lambda r: r.get(col) > val)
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
            'commons_test_pool_tokens': [],
            'commons_test_signin_tokens': [],
            'commons_test_connects': [],
            'commons_profiles': [],
            'dice_profiles': [],
            'fridge_library_grants': [],
        }
        self.auth = FakeAuth(self)

    def table(self, name):
        return FakeQuery(self, name)

    def _claim(self, params):
        ask = next((row for row in self.tables['commons_test_connects'] if row['secret_hash'] == params['p_secret_hash']), None)
        if not ask or ask['claimed_at'] or ask['expires_at'] <= _now_iso():
            return {'status': 'expired'}
        if not ask['answered_at']:
            return {'status': 'waiting'}
        accounts = [next((row for row in self.tables['commons_test_accounts'] if row['id'] == account_id and not row['revoked_at']), None)
                    for account_id in ask['allowed_ids'] or []]
        if not accounts or not all(row and self.roles.get(row['owner_user_id']) == 'admin' for row in accounts):
            return {'status': 'denied'}
        ask['claimed_at'] = _now_iso()
        for account, token_hash, prefix in zip(accounts, params['p_token_hashes'], params['p_token_prefixes']):
            self.table('commons_test_account_tokens').insert({
                'test_account_id': account['id'], 'owner_user_id': account['owner_user_id'],
                'token_hash': token_hash, 'token_prefix': prefix, 'name': ask['name'],
            }).execute()
        return {'status': 'connected', 'labels': [account['label'] for account in accounts]}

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
            if name == 'commons_start_test_connect':
                expires = datetime.now(timezone.utc) + timedelta(seconds=params['p_seconds'])
                self.tables['commons_test_connects'].append({
                    'id': str(uuid4()), 'code': params['p_code'], 'secret_hash': params['p_secret_hash'],
                    'name': params['p_name'], 'created_at': _now_iso(), 'expires_at': expires.isoformat(),
                    'accounts': params['p_accounts'], 'pool': bool(params.get('p_pool', False)),
                    'allowed_ids': None, 'allowed_owner_id': None, 'answered_at': None, 'claimed_at': None,
                })
                return SimpleNamespace(data=True)
            if name == 'commons_claim_test_connect':
                return SimpleNamespace(data=self._claim(params))
            if name == 'commons_claim_test_pool_connect':
                ask = next((row for row in self.tables['commons_test_connects']
                            if row['secret_hash'] == params['p_secret_hash']), None)
                if not ask or not ask.get('pool') or ask['claimed_at'] or ask['expires_at'] <= _now_iso():
                    return SimpleNamespace(data={'status': 'expired'})
                if not ask['answered_at']:
                    return SimpleNamespace(data={'status': 'waiting'})
                owner_id = ask.get('allowed_owner_id')
                if not owner_id or self.roles.get(owner_id) != 'admin':
                    return SimpleNamespace(data={'status': 'denied'})
                active_pools = [row for row in self.tables['commons_test_pool_tokens']
                                if row['owner_user_id'] == owner_id and row['revoked_at'] is None]
                if len(active_pools) >= params['p_cap']:
                    return SimpleNamespace(data={'status': 'full', 'label': 'Agent pool'})
                self.table('commons_test_pool_tokens').insert({
                    'owner_user_id': owner_id,
                    'token_hash': params['p_token_hash'],
                    'token_prefix': params['p_token_prefix'],
                    'name': ask['name'],
                    'opens_everything': True,
                }).execute()
                ask['claimed_at'] = _now_iso()
                return SimpleNamespace(data={'status': 'connected', 'pool': True, 'name': ask['name']})
            raise AssertionError(f'unexpected rpc {name}')
        return SimpleNamespace(execute=_exec)


def _connected(client, headers, label='Bot', **extra):
    made = client.post('/admin/test-accounts', headers=headers, json={'label': label, **extra})
    assert made.status_code == 201, made.text
    account = made.json()['test_account']
    key = client.post(f"/admin/test-accounts/{account['id']}/keys", headers=headers, json={'name': 'Laptop'})
    assert key.status_code == 201, key.text
    return account, key.json()['agent_key']


def _exchange(client, key, **payload):
    return client.post('/account/test-accounts/exchange', headers={'Authorization': f'Bearer {key}'},
                       json=payload or {'target': 'sprout'})


def _make_app(monkeypatch):
    monkeypatch.setenv('APPS_MANAGER_CALLER_SECRET', CALLER_SECRET)
    monkeypatch.setenv('APPS_DOMAIN', 'cozycommons.dev')
    monkeypatch.setenv('COMMONS_PUBLIC_ORIGIN', 'https://cozycommons.dev')
    import sign_in
    sign_in._RATE_BUCKETS.clear()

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


def test_create_share_disconnect_and_delete_lifecycle(monkeypatch):
    client, db, auth_for = _make_app(monkeypatch)
    admin_a, admin_b, member = auth_for(ADMIN_A), auth_for(ADMIN_B), auth_for(MEMBER_ID)
    assert client.get('/admin/test-accounts', headers=member).status_code == 403
    assert client.post('/admin/test-accounts', headers=member, json={'label': 'Nope'}).status_code == 403

    acc, key = _connected(client, admin_a, 'Sprout QA')
    path = f"/admin/test-accounts/{acc['id']}"
    assert (acc['label'], acc['opens_everything'], acc['computers']) == ('Sprout QA', True, [])
    assert key.startswith(AGENT_KEY_PREFIX)
    assert db.users[acc['test_user_id']].email.endswith('@' + TESTER_EMAIL_DOMAIN)
    assert db.users[acc['test_user_id']].app_metadata['commons_test_account'] is True

    listed = client.get('/admin/test-accounts', headers=admin_a)
    assert key not in listed.text and hash_secret(key) not in listed.text
    [mine] = listed.json()['test_accounts']
    [laptop] = mine['computers']
    assert laptop['name'] == 'Laptop' and set(laptop) == {'id', 'name', 'created_at', 'last_used_at'}
    assert client.get('/admin/test-accounts', headers=admin_b).json()['test_accounts'] == []

    for method, where, body in (
        ('POST', f'{path}/keys', {'name': 'Theirs'}), ('PATCH', path, {'opens_everything': False}),
        ('DELETE', f"{path}/keys/{laptop['id']}", None), ('DELETE', path, None),
    ):
        assert client.request(method, where, headers=admin_b, json=body).status_code == 404
        assert client.request(method, where, headers=member, json=body).status_code == 403

    def summary(headers):
        return client.get('/account/test-accounts/summary', headers=headers).json()['test_accounts']

    brief = {'user_id': acc['test_user_id'], 'label': 'Sprout QA', 'opens_everything': True}
    assert summary(admin_a) == [brief] and summary(member) == []
    assert client.patch(path, headers=admin_a, json={'opens_everything': False}).status_code == 204
    assert summary(admin_a) == [{**brief, 'opens_everything': False}]

    second = client.post(f'{path}/keys', headers=admin_a, json={'name': 'Desktop'}).json()['agent_key']
    assert _exchange(client, key).status_code == _exchange(client, second).status_code == 200
    assert client.delete(f"{path}/keys/{laptop['id']}", headers=admin_a).status_code == 204
    assert client.delete(f"{path}/keys/{laptop['id']}", headers=admin_a).status_code == 404
    assert _exchange(client, key).status_code == 401
    assert _exchange(client, second).status_code == 200

    db.tables['fridge_library_grants'].append({
        'id': str(uuid4()), 'owner_user_id': ADMIN_A, 'grantee_user_id': acc['test_user_id'],
        'library_id': str(uuid4()), 'revoked_at': None, 'expires_at': None,
    })
    assert client.delete(path, headers=admin_a).status_code == 204
    assert db.tables['fridge_library_grants'][0]['revoked_at'] is not None
    assert acc['test_user_id'] in db.auth.admin.deleted
    assert _exchange(client, second).status_code == 401
    assert client.get('/admin/test-accounts', headers=admin_a).json()['test_accounts'] == []


def _ask(client, name='Studio Mac', accounts=()):
    started = client.post('/account/test-accounts/connect', json={'name': name, 'accounts': list(accounts)})
    assert started.status_code == 201, started.text
    return started.json()


def _poll(client, ask):
    return client.post('/account/test-accounts/connect/poll', json={'secret': ask['secret']}).json()


def test_one_tap_connect_hands_the_key_to_the_waiting_computer_once(monkeypatch):
    client, db, auth_for = _make_app(monkeypatch)
    admin, member = auth_for(ADMIN_A), auth_for(MEMBER_ID)
    ask = _ask(client)
    code = ask['code']
    assert ask['approve_url'] == f'https://cozycommons.dev/admin?section=testers&connect={code}'
    assert ask['secret'] not in ask['approve_url'] and ask['secret'] not in str(db.tables)
    assert _poll(client, ask) == {'status': 'waiting'}

    assert client.get(f'/admin/test-connects/{code}').status_code == 401
    assert client.get(f'/admin/test-connects/{code}', headers=member).status_code == 403
    assert client.post(f'/admin/test-connects/{code}', headers=member, json={'allow': True}).status_code == 403
    shown = client.get(f'/admin/test-connects/{code.lower()}', headers=admin)
    assert (shown.json()['code'], shown.json()['name']) == (code, 'Studio Mac')
    assert ask['secret'] not in shown.text

    assert client.post(f'/admin/test-connects/{code}', headers=admin, json={'allow': True}).json() == {'labels': ['Agent']}
    assert client.post(f'/admin/test-connects/{code}', headers=admin, json={'allow': True}).json() == {'labels': ['Agent']}
    assert client.get(f'/admin/test-connects/{code}', headers=admin).json()['allowed'] is True
    assert client.post(f'/admin/test-connects/{code}', headers=admin, json={'allow': False}).status_code == 409
    assert client.get(f'/admin/test-connects/{code}', headers=auth_for(ADMIN_B)).status_code == 404
    assert client.post(f'/admin/test-connects/{code}', headers=auth_for(ADMIN_B), json={'allow': True}).status_code == 404
    connected = _poll(client, ask)
    [agent] = connected['accounts']
    assert connected['status'] == 'connected' and agent['label'] == 'Agent'
    assert _exchange(client, agent['agent_key']).status_code == 200
    assert _poll(client, ask) == {'status': 'expired'}

    [account] = client.get('/admin/test-accounts', headers=admin).json()['test_accounts']
    assert account['opens_everything'] is True
    assert [entry['name'] for entry in account['computers']] == ['Studio Mac']

    again = _ask(client, 'Laptop')
    choice = {'allow': True, 'test_account_id': account['id']}
    assert client.post(f"/admin/test-connects/{again['code']}", headers=auth_for(ADMIN_B), json=choice).status_code == 404
    assert client.post(f"/admin/test-connects/{again['code']}", headers=admin, json=choice).status_code == 200
    assert _poll(client, again)['status'] == 'connected'
    [account] = client.get('/admin/test-accounts', headers=admin).json()['test_accounts']
    assert len(account['computers']) == 2


def test_one_allow_connects_several_people_and_never_makes_a_second_set(monkeypatch):
    client, db, auth_for = _make_app(monkeypatch)
    admin = auth_for(ADMIN_A)
    players = ['Battlefront 1', 'Battlefront 2']
    ask = _ask(client, accounts=players)
    path = f"/admin/test-connects/{ask['code']}"
    assert client.get(path, headers=admin).json()['accounts'] == [
        {'label': name, 'is_new': True, 'opens_everything': True} for name in players]

    made = TestAccountStore.create_account

    def second_fails(self, owner, label, *args):
        if label == players[1]:
            raise ta_routes.TestAccountError(503, 'Could not create the test account.')
        return made(self, owner, label, *args)

    with monkeypatch.context() as patched:
        patched.setattr(TestAccountStore, 'create_account', second_fails)
        assert client.post(path, headers=admin, json={'allow': True}).status_code == 503
    assert _poll(client, ask) == {'status': 'waiting'}
    for _ in range(2):
        assert client.post(path, headers=admin, json={'allow': True}).json() == {'labels': players}

    def people(connected):
        assert [entry['label'] for entry in connected['accounts']] == players
        return [_exchange(client, entry['agent_key']).json()['test_user_id'] for entry in connected['accounts']]

    first = people(_poll(client, ask))
    assert len(set(first)) == 2
    again = _ask(client, 'Laptop', ['battlefront 1', 'Battlefront 2'])
    assert client.post(f"/admin/test-connects/{again['code']}", headers=admin, json={'allow': True}).status_code == 200
    assert people(_poll(client, again)) == first
    assert len(client.get('/admin/test-accounts', headers=admin).json()['test_accounts']) == 2

    for n in range(MAX_TEST_ACCOUNTS_PER_OWNER - 3):
        client.post('/admin/test-accounts', headers=admin, json={'label': f'Filler {n}'})
    over = _ask(client, accounts=['Battlefront 1', 'New 1', 'New 2'])
    refused = client.post(f"/admin/test-connects/{over['code']}", headers=admin, json={'allow': True})
    assert refused.status_code == 409 and 'Delete 1 ' in refused.json()['detail']
    assert len(client.get('/admin/test-accounts', headers=admin).json()['test_accounts']) == MAX_TEST_ACCOUNTS_PER_OWNER - 1

    for names in (['Same', 'same'], [str(i) for i in range(MAX_ACCOUNTS_PER_CONNECT + 1)], ['']):
        assert client.post('/account/test-accounts/connect', json={'name': 'Mac', 'accounts': names}).status_code == 422


def test_two_presses_at_once_keep_the_accounts_that_were_allowed(monkeypatch):
    client, db, auth_for = _make_app(monkeypatch)
    admin = auth_for(ADMIN_A)
    ask = _ask(client, accounts=['P1', 'P2'])
    path = f"/admin/test-connects/{ask['code']}"
    made, inner = TestAccountStore.create_account, []

    def second_press_lands_midway(self, owner, label, *args):
        if label == 'P2' and not inner:
            inner.append(None)
            inner.append(client.post(path, headers=admin, json={'allow': True}))
        return made(self, owner, label, *args)

    monkeypatch.setattr(TestAccountStore, 'create_account', second_press_lands_midway)
    first = client.post(path, headers=admin, json={'allow': True})
    assert first.status_code == inner[1].status_code == 200
    assert first.json() == inner[1].json() == {'labels': ['P1', 'P2']}
    connected = _poll(client, ask)
    assert {_exchange(client, entry['agent_key']).status_code for entry in connected['accounts']} == {200}
    assert len(client.get('/admin/test-accounts', headers=admin).json()['test_accounts']) == 2


def test_saying_no_just_after_another_tab_allowed_does_not_claim_access_was_refused(monkeypatch):
    client, _, auth_for = _make_app(monkeypatch)
    admin = auth_for(ADMIN_A)
    ask = _ask(client)
    path = f"/admin/test-connects/{ask['code']}"
    find, inner = TestAccountStore.find_connect, []

    def allowed_midway(self, *args):
        found = find(self, *args)
        if not inner:
            inner.append(None)
            inner.append(client.post(path, headers=admin, json={'allow': True}))
        return found

    monkeypatch.setattr(TestAccountStore, 'find_connect', allowed_midway)
    assert client.post(path, headers=admin, json={'allow': False}).status_code == 409
    assert inner[1].status_code == 200
    assert _poll(client, ask)['status'] == 'connected'


def test_allowing_in_the_last_second_leaves_time_to_connect(monkeypatch):
    client, db, auth_for = _make_app(monkeypatch)
    ask = _ask(client)
    row = db.tables['commons_test_connects'][0]
    row['expires_at'] = (datetime.now(timezone.utc) + timedelta(seconds=2)).isoformat()
    path = f"/admin/test-connects/{ask['code']}"
    assert client.post(path, headers=auth_for(ADMIN_A), json={'allow': True}).status_code == 200
    assert datetime.fromisoformat(row['expires_at']) > datetime.now(timezone.utc) + timedelta(seconds=50)


def test_the_question_shows_the_account_that_a_lookalike_name_would_get(monkeypatch):
    client, _, auth_for = _make_app(monkeypatch)
    admin = auth_for(ADMIN_A)
    client.post('/admin/test-accounts', headers=admin, json={'label': 'Kids tester', 'opens_everything': False})
    ask = _ask(client, accounts=['Kid\u017f tester'])
    path = f"/admin/test-connects/{ask['code']}"
    assert client.get(path, headers=admin).json()['accounts'] == [
        {'label': 'Kids tester', 'is_new': False, 'opens_everything': False}]
    assert client.post(path, headers=admin, json={'allow': True}).json() == {'labels': ['Kids tester']}


def test_a_lost_race_to_allow_leaves_no_extra_account(monkeypatch):
    client, db, auth_for = _make_app(monkeypatch)
    ask = _ask(client)
    made = TestAccountStore.create_account

    def slow(self, *args):
        account = made(self, *args)
        db.tables['commons_test_connects'][0]['answered_at'] = _now_iso()
        return account

    monkeypatch.setattr(TestAccountStore, 'create_account', slow)
    admin = auth_for(ADMIN_A)
    assert client.post(f"/admin/test-connects/{ask['code']}", headers=admin, json={'allow': True}).status_code == 404
    assert client.get('/admin/test-accounts', headers=admin).json() == {'test_accounts': [], 'pools': []}


def test_connect_starts_count_per_ipv6_household_and_ignore_headers_the_caller_writes(monkeypatch):
    client, _, _ = _make_app(monkeypatch)
    made_up = iter(range(1, 255))

    def start(address):
        return client.post('/account/test-accounts/connect', json={'name': 'Mac'},
                           headers={'x-forwarded-for': f'203.0.113.{next(made_up)}, {address}', 'cf-connecting-ip': f'198.51.100.{next(made_up)}'}).status_code

    assert {start(f'2001:db8:1:2::{n:x}') for n in range(ta_routes.CONNECT_STARTS)} == {201}
    assert start('2001:db8:1:2:ffff::1') == 429
    assert start('2001:db8:1:3::1') == start('192.0.2.7') == 201


def test_connect_refuses_when_denied_expired_or_demoted(monkeypatch):
    client, db, auth_for = _make_app(monkeypatch)
    admin = auth_for(ADMIN_A)
    ask = _ask(client)
    assert client.post(f"/admin/test-connects/{ask['code']}", headers=admin, json={'allow': False}).json() == {'labels': []}
    assert _poll(client, ask) == {'status': 'denied'}
    assert db.tables['commons_test_accounts'] == []

    late = _ask(client)
    db.tables['commons_test_connects'][-1]['expires_at'] = '2020-01-01T00:00:00+00:00'
    assert client.post(f"/admin/test-connects/{late['code']}", headers=admin, json={'allow': True}).status_code == 404
    assert _poll(client, late) == {'status': 'expired'}

    demoted = _ask(client)
    assert client.get(f"/admin/test-connects/{ask['code']}", headers=admin).status_code == 404
    assert client.post(f"/admin/test-connects/{demoted['code']}", headers=admin, json={'allow': True}).status_code == 200
    db.roles[ADMIN_A] = 'member'
    assert _poll(client, demoted) == {'status': 'denied'}
    assert db.tables['commons_test_account_tokens'] == []

    for name in ('', ' ' * 3, 'x' * 41, 'Mac\u202egnp'):
        assert client.post('/account/test-accounts/connect', json={'name': name}).status_code == 422, repr(name)
    assert client.post('/account/test-accounts/connect/poll', json={'secret': 'cct_nope'}).status_code == 401
    assert client.get('/admin/test-connects/short', headers=auth_for(ADMIN_B)).status_code == 404


def test_signin_link_redeem_flows_for_sprout_and_commons(monkeypatch):
    client, db, auth_for = _make_app(monkeypatch)
    admin_a = auth_for(ADMIN_A)
    acc, key = _connected(client, admin_a, 'Sprout Bot')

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
    acc, key = _connected(client, admin_a, 'Locked Bot')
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
    acc, key = _connected(client, admin_a, 'Cleanup Bot')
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
    client.app.include_router(arcade_router, prefix='/arcade')
    client.app.dependency_overrides[arcade_store] = lambda: SimpleNamespace(display_name=lambda _uid: 'Live Guard Bot')
    admin_a = auth_for(ADMIN_A)
    acc, key = _connected(client, admin_a, 'Live Guard Bot')
    test_uid = acc['test_user_id']
    tester_headers = JWT.auth_header(
        test_uid,
        email=db.users[test_uid].email,
        app_metadata={'commons_test_account': True},
    )
    db.token_to_user[tester_headers['Authorization'][7:]] = test_uid

    # Sensitive live routes STILL reject test accounts with 403.
    for method, path, body in (
        ('DELETE', f'/account/connections/{uuid4()}', None),
        ('POST', '/account/linked-accounts/beli', {'login': 'bot@example.test', 'password': 'secret'}),
        ('GET', '/admin/test-accounts', None),
        ('DELETE', f'/arcade/vault/devices/{uuid4()}', None),
    ):
        res = client.request(method, path, headers=tester_headers, json=body)
        assert res.status_code == 403, (method, path, res.status_code, res.text)
        assert 'Test accounts cannot perform this action.' in res.text or path.startswith('/admin')

    # Narrow Arcade token-minting endpoints allow live-verified test accounts.
    wp = client.post('/arcade/web-profiles/bo1-ranked/token', headers=tester_headers)
    assert wp.status_code == 200 and wp.json()['token'].startswith('wp.')
    bo1f = client.post('/arcade/bo1/fridge/token', headers=tester_headers)
    assert bo1f.status_code == 200 and bo1f.json()['token'].startswith('bo1f.')

    # require_live_user(allow_test_accounts=True) accepts live test users, but still rejects
    # SessionUser, CliIdentity, None, and anonymous users, while default require_live_user rejects testers.
    assert require_live_user(db.users[test_uid], allow_test_accounts=True) is db.users[test_uid]
    with pytest.raises(Exception) as default_exc:
        require_live_user(db.users[test_uid])
    assert default_exc.value.status_code == 403

    local_tester = SessionUser(
        id=test_uid,
        email=db.users[test_uid].email,
        user_metadata={},
        app_metadata={'commons_test_account': True},
        is_anonymous=False,
        session_id='sess-1',
        expires_at=9999999999,
    )
    cli_user = CliIdentity(
        id=test_uid,
        token_id=str(uuid4()),
        scopes=frozenset(),
        label='CLI',
        token_prefix='czc_test',
        expires_at=None,
    )
    anon_user = SimpleNamespace(id=test_uid, email=None, is_anonymous=True, app_metadata={})
    for bad in (None, local_tester, cli_user, anon_user):
        with pytest.raises(Exception) as exc:
            require_live_user(bad, allow_test_accounts=True)
        assert exc.value.status_code == 403

    # Revoking the test account's live session immediately blocks both Arcade token routes (401).
    db.token_to_user.pop(tester_headers['Authorization'][7:], None)
    orig_get_user = db.auth.get_user

    def revoked_aware_get_user(token):
        if token not in db.token_to_user:
            raise AuthApiError('session not found', 401, None)
        return orig_get_user(token)

    monkeypatch.setattr(db.auth, 'get_user', revoked_aware_get_user)
    assert client.post('/arcade/web-profiles/bo1-ranked/token', headers=tester_headers).status_code == 401
    assert client.post('/arcade/bo1/fridge/token', headers=tester_headers).status_code == 401


def test_admin_demotion_revokes_and_deletes_owners_test_accounts(monkeypatch):
    client, db, auth_for = _make_app(monkeypatch)
    admin_a = auth_for(ADMIN_A)
    admin_b = auth_for(ADMIN_B)
    acc, key = _connected(client, admin_b, 'Demoted Bot')
    test_uid = acc['test_user_id']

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


def test_pool_connect_exchange_list_delete_and_disconnect(monkeypatch):
    client, db, auth_for = _make_app(monkeypatch)
    admin_a, admin_b, member = auth_for(ADMIN_A), auth_for(ADMIN_B), auth_for(MEMBER_ID)

    # Pool connect rejects non-empty accounts.
    assert client.post(
        '/account/test-accounts/connect',
        json={'name': 'Studio Mac', 'pool': True, 'accounts': ['Player 1']},
    ).status_code == 422

    started = client.post('/account/test-accounts/connect', json={'name': 'Studio Mac', 'pool': True})
    assert started.status_code == 201, started.text
    ask = started.json()
    code = ask['code']
    assert ask['pool'] is True
    assert _poll(client, ask) == {'status': 'waiting'}

    assert client.get(f'/admin/test-connects/{code}', headers=member).status_code == 403
    shown = client.get(f'/admin/test-connects/{code}', headers=admin_a)
    assert shown.status_code == 200
    assert shown.json()['pool'] is True and shown.json()['accounts'] == []

    # Approve idempotently; other admin sees 404; deny after allow returns 409.
    assert client.post(f'/admin/test-connects/{code}', headers=admin_a, json={'allow': True}).status_code == 200
    assert client.post(f'/admin/test-connects/{code}', headers=admin_a, json={'allow': True}).status_code == 200
    assert client.get(f'/admin/test-connects/{code}', headers=admin_a).json()['allowed'] is True
    assert client.post(f'/admin/test-connects/{code}', headers=admin_a, json={'allow': False}).status_code == 409
    assert client.get(f'/admin/test-connects/{code}', headers=admin_b).status_code == 404

    claimed = _poll(client, ask)
    assert claimed['status'] == 'connected' and claimed['pool'] is True and claimed['name'] == 'Studio Mac'
    pool_key = claimed['pool_key']
    assert pool_key.startswith(POOL_KEY_PREFIX)
    assert _poll(client, ask) == {'status': 'expired'}

    # Listed under admin /test-accounts without leaking secrets.
    listed = client.get('/admin/test-accounts', headers=admin_a)
    assert pool_key not in listed.text and hash_secret(pool_key) not in listed.text
    [pool_row] = listed.json()['pools']
    assert pool_row['name'] == 'Studio Mac'
    assert client.get('/admin/test-accounts', headers=admin_b).json()['pools'] == []

    pool_headers = {'Authorization': f'Bearer {pool_key}'}

    # Omitted label auto-picks deterministic Cozy persona names.
    first = client.post('/account/test-accounts/pool/exchange', headers=pool_headers, json={})
    assert first.status_code == 200, first.text
    first_data = first.json()
    assert first_data['label'] == FUN_PERSONA_NAMES[0] and first_data['created'] is True
    assert first_data['token_type'] == 'bearer' and first_data['access_token'].startswith('sb-access-')

    second = client.post('/account/test-accounts/pool/exchange', headers=pool_headers, json={})
    assert second.status_code == 200
    assert second.json()['label'] == FUN_PERSONA_NAMES[1] and second.json()['created'] is True

    # Explicit label reuses existing case-insensitively and supports link mode.
    reused = client.post(
        '/account/test-accounts/pool/exchange',
        headers=pool_headers,
        json={'label': FUN_PERSONA_NAMES[0].lower(), 'mode': 'link', 'target': 'commons', 'next': '/arcade'},
    )
    assert reused.status_code == 200
    reused_data = reused.json()
    assert reused_data['created'] is False
    assert reused_data['test_user_id'] == first_data['test_user_id']
    assert reused_data['target_host'] == 'cozycommons.dev'
    assert '/account/tester-login#' in reused_data['sign_in_url']

    # Invalid link target fails 422 before creating any account.
    bad_target = client.post(
        '/account/test-accounts/pool/exchange',
        headers=pool_headers,
        json={'label': 'Should Not Exist', 'mode': 'link', 'target': 'admin'},
    )
    assert bad_target.status_code == 422
    pool_accounts = client.get('/account/test-accounts/pool/accounts', headers=pool_headers).json()['test_accounts']
    assert [row['label'] for row in pool_accounts] == [FUN_PERSONA_NAMES[1], FUN_PERSONA_NAMES[0]]

    # Pool delete works for own accounts and cannot touch another admin's accounts.
    other_acc, _ = _connected(client, admin_b, 'Admin B Bot')
    assert client.delete(f"/account/test-accounts/pool/accounts/{other_acc['id']}", headers=pool_headers).status_code == 404
    assert len(client.get('/admin/test-accounts', headers=admin_b).json()['test_accounts']) == 1

    target_id = pool_accounts[0]['id']
    assert client.delete(f'/account/test-accounts/pool/accounts/{target_id}', headers=pool_headers).status_code == 204
    remaining = client.get('/account/test-accounts/pool/accounts', headers=pool_headers).json()['test_accounts']
    assert [row['label'] for row in remaining] == [FUN_PERSONA_NAMES[0]]

    # Revoking pool key immediately stops access; other admin cannot revoke it.
    assert client.delete(f"/admin/test-pools/{pool_row['id']}", headers=admin_b).status_code == 404
    assert client.delete(f"/admin/test-pools/{pool_row['id']}", headers=admin_a).status_code == 204
    assert client.delete(f"/admin/test-pools/{pool_row['id']}", headers=admin_a).status_code == 404
    assert client.post('/account/test-accounts/pool/exchange', headers=pool_headers, json={}).status_code == 401
    assert client.get('/account/test-accounts/pool/accounts', headers=pool_headers).status_code == 401


def test_pool_enforces_20_account_cap_and_demotion_revokes_pools(monkeypatch):
    client, db, auth_for = _make_app(monkeypatch)
    admin_a, admin_b = auth_for(ADMIN_A), auth_for(ADMIN_B)

    ask = client.post('/account/test-accounts/connect', json={'name': 'CI Runner', 'pool': True}).json()
    assert client.post(f"/admin/test-connects/{ask['code']}", headers=admin_b, json={'allow': True}).status_code == 200
    pool_key = _poll(client, ask)['pool_key']
    pool_headers = {'Authorization': f'Bearer {pool_key}'}

    seen_labels = []
    for _ in range(MAX_TEST_ACCOUNTS_PER_OWNER):
        res = client.post('/account/test-accounts/pool/exchange', headers=pool_headers, json={})
        assert res.status_code == 200, res.text
        seen_labels.append(res.json()['label'])
    assert seen_labels == list(FUN_PERSONA_NAMES[:MAX_TEST_ACCOUNTS_PER_OWNER])

    over = client.post('/account/test-accounts/pool/exchange', headers=pool_headers, json={})
    assert over.status_code == 409

    # Demoting Admin B revokes their pool keys and accounts immediately.
    demote = client.put(
        f'/admin/users/{ADMIN_B}/role',
        headers=admin_a,
        json={'role': 'member', 'expected_role': 'admin'},
    )
    assert demote.status_code == 200
    assert db.tables['commons_test_pool_tokens'][0]['revoked_at'] is not None
    assert client.post('/account/test-accounts/pool/exchange', headers=pool_headers, json={'label': FUN_PERSONA_NAMES[0]}).status_code == 401


def test_multi_account_burst_succeeds_while_invalid_keys_still_hit_429(monkeypatch):
    client, _, auth_for = _make_app(monkeypatch)
    admin_a = auth_for(ADMIN_A)

    # Create 4 accounts and burst 60 valid exchanges from one IP (far past the old 30/hr IP cap).
    keys = [_connected(client, admin_a, f'Burst {i}')[1] for i in range(4)]
    burst_headers = {'x-forwarded-for': '198.51.100.10'}
    for step in range(60):
        res = client.post(
            '/account/test-accounts/exchange',
            headers={'Authorization': f'Bearer {keys[step % 4]}', **burst_headers},
            json={'mode': 'token'},
        )
        assert res.status_code == 200, f'step={step} status={res.status_code} body={res.text}'

    # Brute-force invalid keys from another IP still hit 429 after INVALID_EXCHANGE_LIMIT.
    attacker_headers = {'x-forwarded-for': '198.51.100.99', 'Authorization': f'Bearer {AGENT_KEY_PREFIX}{"x" * 32}'}
    for attempt in range(ta_routes.INVALID_EXCHANGE_LIMIT):
        res = client.post('/account/test-accounts/exchange', headers=attacker_headers, json={'mode': 'token'})
        assert res.status_code == 401, attempt
    blocked = client.post('/account/test-accounts/exchange', headers=attacker_headers, json={'mode': 'token'})
    assert blocked.status_code == 429

    # Single-account cap still trips after EXCHANGE_ACCOUNT_LIMIT exchanges.
    single_ip = {'x-forwarded-for': '198.51.100.20', 'Authorization': f'Bearer {keys[0]}'}
    remaining = ta_routes.EXCHANGE_ACCOUNT_LIMIT - 15  # 15 already used in the 60-request burst above
    for _ in range(remaining):
        assert client.post('/account/test-accounts/exchange', headers=single_ip, json={'mode': 'token'}).status_code == 200
    assert client.post('/account/test-accounts/exchange', headers=single_ip, json={'mode': 'token'}).status_code == 429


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


def _tester_row(sql, owner, tester, opens_everything=True, label='Bot'):
    return sql(f"""INSERT INTO public.commons_test_accounts(owner_user_id,test_user_id,label,opens_everything)
        VALUES ('{owner}','{tester}','{label}',{str(opens_everything).lower()}) RETURNING id;""")


def _publish(sql, owner, label):
    sha = hash_secret(str(uuid4()))
    return sql(f"""INSERT INTO fridge_objects(owner_user_id,sha256,kind,class,label,size,packed,archive_sha256,replicas_required)
        VALUES ('{owner}','{sha}','archive','regenerable','{label}',10,10,'{sha}',1);
        INSERT INTO fridge_library(owner_user_id,object_sha256,label,kind,entry,member_count,bytes)
        VALUES ('{owner}','{sha}','{label}','game','index.html',1,10) RETURNING id;""")


@needs_database
def test_everything_covers_files_published_later_until_it_is_turned_off(fridge):  # noqa: F811
    client, (owner, tester), sql = fridge
    store = FridgeStore(client)
    account = _tester_row(sql, owner, tester)
    assert store.library(tester) == []
    first, later = _publish(sql, owner, 'first'), _publish(sql, owner, 'later')
    assert {row['id'] for row in store.library(tester)} == {first, later}
    assert all(row['shared'] for row in store.library(tester))
    assert store.accessible_library(tester, later)['shared'] is True
    store.share_libraries(owner, [first], tester)
    assert len(store.library(tester)) == 2

    accounts = TestAccountStore(client)
    accounts.set_opens_everything(owner, account, False)
    assert [row['id'] for row in store.library(tester)] == [first]
    assert store.accessible_library(tester, later) is None
    accounts.set_opens_everything(owner, account, True)
    sql(f"UPDATE public.commons_test_accounts SET revoked_at=now() WHERE id='{account}'; UPDATE fridge_library_grants SET revoked_at=now() WHERE grantee_user_id='{tester}';")
    assert store.library(tester) == [] and store.accessible_library(tester, later) is None
    assert {row['id'] for row in store.library(owner)} == {first, later}


@needs_database
def test_the_arcade_shows_a_tester_its_owners_games_only_while_everything_is_on(fridge):  # noqa: F811
    client, (owner, tester), sql = fridge
    store = FridgeStore(client)
    account = _tester_row(sql, owner, tester)
    _publish(sql, owner, 'roms-pokemon')
    sql("UPDATE public.fridge_library SET app='arcade' WHERE label='roms-pokemon';")

    def labels(viewer):
        return [row['label'] for row in _matching_libraries(store, viewer, 'roms', include_shared=False)]

    assert labels(tester) == labels(owner) == ['roms-pokemon']
    TestAccountStore(client).set_opens_everything(owner, account, False)
    assert labels(tester) == []


@needs_database
def test_connect_functions_hand_out_one_key_and_honor_caps(fridge):  # noqa: F811
    client, (owner, tester), sql = fridge
    accounts = TestAccountStore(client)
    account = _tester_row(sql, owner, tester)
    sql(f"""UPDATE auth.users SET email='{uuid4().hex}@example.test', email_confirmed_at=now() WHERE id='{owner}';
        INSERT INTO public.commons_user_roles(user_id,role) VALUES ('{owner}','admin');""")
    try:
        ask = accounts.start_connect('Studio Mac', [])
        assert accounts.claim_connect(ask['secret']) == {'status': 'waiting'}
        assert accounts.answer_connect(owner, ask['code'], True, account) == ['Bot']
        connected = accounts.claim_connect(ask['secret'])
        assert connected['status'] == 'connected'
        assert accounts.claim_connect(ask['secret']) == {'status': 'expired'}
        assert accounts.exchange_agent_key(connected['accounts'][0]['agent_key'])['test_user_id'] == tester
        assert [entry['name'] for entry in accounts.list_for_owner(owner)[0]['computers']] == ['Studio Mac']

        other = str(uuid4())
        sql(f"INSERT INTO auth.users(id) VALUES ('{other}');")
        _tester_row(sql, owner, other, label='Player 2')
        pair = accounts.start_connect('Studio Mac', ['Player 2', 'bot'])
        assert accounts.answer_connect(owner, pair['code'], True, None) == ['Player 2', 'Bot']
        keys = accounts.claim_connect(pair['secret'])['accounts']
        assert [accounts.exchange_agent_key(entry['agent_key'])['test_user_id'] for entry in keys] == [other, tester]
        assert accounts.claim_connect(pair['secret']) == {'status': 'expired'}
        sql(f"DELETE FROM auth.users WHERE id='{other}';")

        full = accounts.start_connect('Laptop', [])
        accounts.answer_connect(owner, full['code'], True, account)
        args = {'p_secret_hash': hash_secret(full['secret']), 'p_token_hashes': ['a' * 64], 'p_token_prefixes': ['cct_abcdefgh']}
        assert client.rpc('commons_claim_test_connect', {**args, 'p_cap': 1}).execute().data == {'status': 'full', 'label': 'Bot'}
        sql(f"UPDATE public.commons_user_roles SET role='member' WHERE user_id='{owner}';")
        assert client.rpc('commons_claim_test_connect', {**args, 'p_cap': 20}).execute().data == {'status': 'denied'}

        waiting = accounts.start_connect('Waiting', [])
        start = {'p_code': 'ABCD2345', 'p_secret_hash': 'b' * 64, 'p_name': 'Over', 'p_accounts': [], 'p_seconds': 600, 'p_cap': 1}
        assert client.rpc('commons_start_test_connect', start).execute().data is False
        sql(f"UPDATE commons_test_connects SET created_at=now()-interval '2 hours', expires_at=now()-interval '1 second' WHERE secret_hash='{hash_secret(waiting['secret'])}';")
        assert accounts.claim_connect(waiting['secret']) == {'status': 'expired'}
    finally:
        sql('DELETE FROM commons_test_connects;')


@needs_database
def test_pool_connect_and_large_batch_work_against_postgres(fridge):  # noqa: F811
    client, (owner, tester), sql = fridge
    accounts = TestAccountStore(client)
    _tester_row(sql, owner, tester, label='Crispy Mango')
    extra_users = [str(uuid4()) for _ in range(4)]
    extra_names = ['Sleepy Otter', 'Turbo Pancake', 'Velvet Gecko', 'Bouncy Pretzel']
    sql(f"""UPDATE auth.users SET email='{uuid4().hex}@example.test', email_confirmed_at=now() WHERE id='{owner}';
        INSERT INTO public.commons_user_roles(user_id,role) VALUES ('{owner}','admin');""")
    for uid, name in zip(extra_users, extra_names):
        sql(f"INSERT INTO auth.users(id) VALUES ('{uid}');")
        _tester_row(sql, owner, uid, label=name)
    try:
        pool_ask = accounts.start_connect('FormD PC', [], pool=True)
        assert accounts.claim_connect(pool_ask['secret']) == {'status': 'waiting'}
        assert accounts.answer_connect(owner, pool_ask['code'], True, None) == []
        claimed = accounts.claim_connect(pool_ask['secret'])
        assert claimed['status'] == 'connected' and claimed['pool'] is True and claimed['pool_key'].startswith('cctp_')
        assert accounts.claim_connect(pool_ask['secret']) == {'status': 'expired'}
        authed = accounts.authenticate_pool_key(claimed['pool_key'])
        assert authed and authed['owner_user_id'] == owner and authed['opens_everything'] is True
        pools = accounts.list_pools_for_owner(owner)
        assert [p['name'] for p in pools] == ['FormD PC']
        accounts.revoke_pool(owner, pools[0]['id'])
        assert accounts.authenticate_pool_key(claimed['pool_key']) is None

        batch_names = ['Crispy Mango', *extra_names]
        batch = accounts.start_connect('Studio Mac', batch_names)
        assert accounts.answer_connect(owner, batch['code'], True, None) == batch_names
        batch_claimed = accounts.claim_connect(batch['secret'])
        assert batch_claimed['status'] == 'connected' and len(batch_claimed['accounts']) == 5
    finally:
        sql('DELETE FROM commons_test_connects; DELETE FROM commons_test_pool_tokens;')
        for uid in extra_users:
            sql(f"DELETE FROM auth.users WHERE id='{uid}';")
