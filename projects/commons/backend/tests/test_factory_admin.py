from datetime import datetime, timezone
from types import SimpleNamespace
from uuid import uuid4

import pytest
from cryptography.fernet import Fernet
from fastapi import FastAPI
from fastapi.testclient import TestClient
from fastmcp import Client
from fastmcp.exceptions import ToolError
from fastmcp.server.auth import AccessToken

from admin import factory, routes
from cc_mcp.factory_admin import provider
from cc_mcp.server import READ_SCOPE, build_server
from tests.test_commons_agent_tools import Database, Query


class FactoryQuery(Query):
    def is_(self, key, value):
        self.filters[key] = None if value == 'null' else value
        return self

    def execute(self):
        rows = self.db.tables[self.table]
        if self.inserted is not None:
            rows.append({'id': str(uuid4()), 'approved_by': None, 'outcome': None, **self.inserted})
            return SimpleNamespace(data=[dict(rows[-1])])
        matched = [row for row in rows if self.matches(row)]
        for row in matched[:self.cap]:
            if self.action:
                row.update(self.action[1])
        return SimpleNamespace(data=[dict(row) for row in matched[:self.cap]])


class FactoryDatabase(Database):
    def __init__(self):
        super().__init__()
        self.user.email_confirmed_at = 'verified'
        self.human = SimpleNamespace(id=str(uuid4()), email='admin@example.test', email_confirmed_at='verified')
        self.auth.get_user = lambda key: SimpleNamespace(user={'human': self.human, 'synthetic': self.user}.get(key))
        self.tables = {name: [] for name in (factory.GRANTS, factory.REQUESTS, factory.CONNECTIONS)}
        for family in ('dedicated', 'ordinary'):
            self.tables[factory.CONNECTIONS].append({'id': str(uuid4()), 'user_id': self.user.id,
                                                     'upstream_token_id': family, 'expires_at': None})
        self.grant = {'id': str(uuid4()), 'connection_id': self.tables[factory.CONNECTIONS][0]['id']}
        self.tables[factory.GRANTS].append(self.grant)
        self.writes = []

    def table(self, name):
        return FactoryQuery(self, name) if name in self.tables else super().table(name)

    def rpc(self, name, args):
        if name == 'cc_mcp_factory_admin_claim':
            row = next((row for row in self.tables[factory.REQUESTS] if row['id'] == args['p_request']
                        and row['grant_id'] == args['p_grant'] and row['approved_by'] is None), None)
            if row:
                row['approved_by'] = args['p_approver']
            data = [dict(row)] if row else []
        elif name == 'commons_invite_project_email':
            self.writes.append(args)
            data = {'kind': 'invite', 'email': args['p_email']}
        elif name == 'commons_list_users':
            data = [{'user_id': self.user.id}]
        else:
            return super().rpc(name, args)
        return SimpleNamespace(execute=lambda: SimpleNamespace(data=data))


@pytest.fixture
def db(monkeypatch):
    db = FactoryDatabase()
    monkeypatch.setenv('CC_FACTORY_ADMIN_ACCOUNT_ID', db.user.id)
    monkeypatch.setenv('CC_MCP_STORAGE_ENCRYPTION_KEY', Fernet.generate_key().decode())
    for module in ('admin.routes', 'admin.factory', 'cc_mcp.factory_admin'):
        monkeypatch.setattr(f'{module}.user_role', lambda _, uid: 'admin' if uid == db.human.id else 'member')
    db.settings[(db.user.id, provider.name)] = {'user_id': db.user.id, 'project_id': provider.name, 'enabled': True}
    return db


def test_exact_human_request_and_approval(db):
    app = FastAPI()
    app.state.analytics_supabase = db
    app.include_router(routes.router, prefix='/admin')
    app.include_router(factory.router, prefix='/admin')
    client = TestClient(app)
    admin = {'Authorization': 'Bearer human'}
    request = {'grant_id': db.grant['id'], 'operation': 'project_add_member',
               'arguments': {'project': 'chat', 'body': {'email': 'invite@example.test', 'role': 'member'}}}
    assert client.post('/admin/factory/requests', json=request).status_code == 401
    assert client.post('/admin/factory/requests', json=request, headers={'Authorization': 'Bearer synthetic'}).status_code == 403
    assert client.post('/admin/factory/requests', json={**request, 'requested_by': db.human.id}, headers=admin).status_code == 422
    assert not db.tables[factory.REQUESTS]

    response = client.post('/admin/factory/requests', json=request, headers=admin)
    assert response.status_code == 201
    queued = response.json()
    assert queued['arguments'] == request['arguments'] and queued['requested_by'] == db.human.id
    assert not db.writes and queued['outcome'] is None
    approval = f"/admin/factory/requests/{queued['id']}/approve"
    assert client.post(approval, headers={'Authorization': 'Bearer synthetic'}).status_code == 403
    assert client.post(approval, headers=admin).json()['outcome'] == 200
    assert client.post(approval, headers=admin).status_code == 409
    assert db.writes == [{'p_actor_id': db.human.id, 'p_project': 'chat', 'p_role': 'member', 'p_email': 'invite@example.test'}]
    row = db.tables[factory.REQUESTS][-1]
    assert row['approved_by'] == db.human.id and row['outcome'] == 200
    assert factory.request_result(row)['result'] == {'kind': 'invite', 'email': 'invite@example.test'}

    routine = {**request, 'operation': 'people_search', 'arguments': {'search': 'Synthetic', 'offset': 0}}
    result = client.post('/admin/factory/requests', json=routine, headers=admin).json()
    assert result['outcome'] == 200
    assert factory.request_result(db.tables[factory.REQUESTS][-1])['result']['users'] == [{'user_id': db.user.id}]


@pytest.mark.asyncio
async def test_only_the_granted_oauth_family_can_prepare_and_read_receipts(db, monkeypatch):
    receipt = str(uuid4())
    db.tables[factory.REQUESTS].append({'id': receipt, 'grant_id': db.grant['id'], 'outcome': 204})
    claims = {'_upstream_token_id': 'dedicated'}
    monkeypatch.setattr('cc_mcp.server.get_access_token', lambda: AccessToken(
        token='synthetic', client_id='test', scopes=[READ_SCOPE], claims=dict(claims),
    ))
    async with Client(build_server(db, (provider,))) as client:
        assert 'factory_admin_result' in {tool.name for tool in await client.list_tools()}
        proposal = await client.call_tool('factory_admin_prepare', {'operation': 'people_search', 'arguments': {'search': 'Sam'}})
        assert proposal.data['proposal'] == {'grant_id': db.grant['id'], 'operation': 'people_search', 'arguments': {'search': 'Sam'}}
        assert db.tables[factory.REQUESTS] == [{'id': receipt, 'grant_id': db.grant['id'], 'outcome': 204}]
        result = await client.call_tool('factory_admin_result', {'request_id': receipt})
        assert result.data == {'id': receipt, 'outcome': 204, 'result': None}

        claims['_upstream_token_id'] = 'ordinary'
        with pytest.raises(ToolError, match='has not been granted'):
            await client.call_tool('factory_admin_result', {'request_id': receipt})
        ordinary_grant = {'id': str(uuid4()), 'connection_id': db.tables[factory.CONNECTIONS][1]['id']}
        db.tables[factory.GRANTS].append(ordinary_grant)
        with pytest.raises(ToolError, match='not found for this grant'):
            await client.call_tool('factory_admin_result', {'request_id': receipt})

        claims['_upstream_token_id'] = 'dedicated'
        db.grant['revoked_at'] = 'revoked'
        with pytest.raises(ToolError, match='has not been granted'):
            await client.call_tool('factory_admin_result', {'request_id': receipt})
        db.tables[factory.CONNECTIONS][0]['expires_at'] = datetime(2000, 1, 1, tzinfo=timezone.utc).isoformat()
        with pytest.raises(ToolError, match='no longer active'):
            await client.call_tool('factory_admin_result', {'request_id': receipt})

        monkeypatch.delenv('CC_FACTORY_ADMIN_ACCOUNT_ID')
        assert 'factory_admin_result' not in {tool.name for tool in await client.list_tools()}
