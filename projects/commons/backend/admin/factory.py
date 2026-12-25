import json
import os
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from string import Formatter
from typing import Any
from uuid import UUID

import httpx
from cryptography.fernet import InvalidToken
from fastapi import APIRouter, Depends, HTTPException, Request
from postgrest.exceptions import APIError
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from starlette.concurrency import run_in_threadpool

from commons_roles import user_role
from credential_keys import credentials_fernet
from project_access import managed_project, verified_email

from .routes import AccountEmail, AppRoleChange, Filters, ProjectMember, RoleChange, RunQuery, SavedQuery, auth_account, require_admin

router = APIRouter(prefix='/factory')
GRANTS = 'cc_mcp_factory_admin_grants'
REQUESTS = 'cc_mcp_factory_admin_requests'
CONNECTIONS = 'cc_mcp_connections'
RECEIPT = 'id,grant_id,operation,arguments,requested_by,requested_at,expires_at,approved_by,approved_at,outcome'


def designated_account(user_id):
    return str(user_id) == os.environ.get('CC_FACTORY_ADMIN_ACCOUNT_ID')


@dataclass(frozen=True)
class Operation:
    method: str
    path: str
    sensitive: bool = False
    query: tuple[str, ...] = ()
    body: type[BaseModel] | None = None


OPERATIONS = {
    'analytics_catalog': Operation('GET', '/catalog'),
    'analytics_queries': Operation('GET', '/queries'),
    'analytics_create': Operation('POST', '/queries', body=SavedQuery),
    'analytics_update': Operation('PUT', '/queries/{query_id}', body=SavedQuery),
    'analytics_delete': Operation('DELETE', '/queries/{query_id}', True, ('revision',)),
    'analytics_run': Operation('POST', '/query', body=RunQuery),
    'analytics_run_saved': Operation('POST', '/queries/{query_id}/run', body=Filters),
    'people_search': Operation('GET', '/users', query=('search', 'offset')),
    'people_history': Operation('GET', '/role-history'),
    'people_change_role': Operation('PUT', '/users/{user_id}/role', True, body=RoleChange),
    'apps_list': Operation('GET', '/apps'),
    'apps_change_role': Operation('PUT', '/apps/{slug}/members/{user_id}', True, body=AppRoleChange),
    'project_roster': Operation('GET', '/projects/{project}/access'),
    'project_add_member': Operation('POST', '/projects/{project}/members', True, body=ProjectMember),
    'project_remove_member': Operation('DELETE', '/projects/{project}/members/{user_id}', True),
    'project_cancel_invite': Operation('POST', '/projects/{project}/invites/cancel', True, body=AccountEmail),
}


class GrantInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    connection_id: UUID


class ActionInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    grant_id: UUID
    operation: str = Field(max_length=80)
    arguments: dict[str, Any] = Field(default_factory=dict, max_length=8)


def active_connection(client, column, value):
    rows = (client.table(CONNECTIONS).select('id,user_id,client_name,redirect_host,expires_at')
            .eq(column, str(value)).is_('revoked_at', 'null').limit(1).execute().data)
    if rows and (not rows[0]['expires_at'] or datetime.fromisoformat(rows[0]['expires_at']) > datetime.now(timezone.utc)):
        return rows[0]
    return None


def active_grant(client, column, value):
    rows = (client.table(GRANTS).select('*').eq(column, str(value)).is_('revoked_at', 'null').limit(1).execute().data)
    return rows[0] if rows else None


def target(operation, args):
    spec = OPERATIONS.get(operation)
    if spec is None:
        raise HTTPException(422, 'Unknown Factory admin operation.')
    keys = tuple(name for _, name, _, _ in Formatter().parse(spec.path) if name)
    if set(args) - {*keys, *spec.query, *(['body'] if spec.body else [])} or any(key not in args for key in keys):
        raise HTTPException(422, 'Arguments do not match this operation.')
    path = {}
    for key in keys:
        value = args[key]
        if not isinstance(value, str):
            raise HTTPException(422, 'Invalid operation target.')
        if key in {'query_id', 'user_id'}:
            try:
                value = str(UUID(value))
            except ValueError:
                raise HTTPException(422, 'Invalid operation target.') from None
        elif key == 'project':
            managed_project(value)
        elif not re.fullmatch(r'[a-z](?:[a-z0-9]|-(?=[a-z0-9])){0,29}', value):
            raise HTTPException(422, 'Invalid operation target.')
        path[key] = value
    body = args.get('body')
    if spec.body:
        if not isinstance(body, dict):
            raise HTTPException(422, 'This operation requires a JSON object body.')
        try:
            body = spec.body.model_validate(body, extra='forbid').model_dump(mode='json', exclude_unset=True)
        except ValidationError:
            raise HTTPException(422, 'Invalid operation body.') from None
    if operation == 'people_change_role' and body['role'] == 'admin' and designated_account(path['user_id']):
        raise HTTPException(422, 'The dedicated Factory account must remain a member.')
    query = {key: args[key] for key in spec.query if key in args}
    if 'search' in query and (not isinstance(query['search'], str) or len(query['search']) > 200):
        raise HTTPException(422, 'Invalid search.')
    for key, minimum, maximum in (('offset', 0, 1_000_000), ('revision', 1, 2**31 - 1)):
        if key not in spec.query or (key == 'offset' and key not in query):
            continue
        value = query.get(key)
        if type(value) not in (str, int) or not re.fullmatch(r'[0-9]{1,10}', str(value)) or not minimum <= int(value) <= maximum:
            raise HTTPException(422, f'Invalid {key}.')
        query[key] = int(value)
    return spec, '/admin' + spec.path.format(**path), query, body


@router.get('')
def dashboard(request: Request, user=Depends(require_admin)):
    client = request.app.state.analytics_supabase
    grants = client.table(GRANTS).select('*').order('granted_at', desc=True).limit(50).execute().data
    requests = client.table(REQUESTS).select(RECEIPT).order('requested_at', desc=True).limit(50).execute().data
    return {'grants': grants, 'requests': requests, 'operations': {
        name: {'path': spec.path, 'query': spec.query, 'body': spec.body is not None, 'sensitive': spec.sensitive}
        for name, spec in OPERATIONS.items()}}


@router.post('/grants', status_code=201)
def grant(payload: GrantInput, request: Request, user=Depends(require_admin)):
    client = request.app.state.analytics_supabase
    connection = active_connection(client, 'id', payload.connection_id)
    if not connection:
        raise HTTPException(404, 'Active Factory connection not found.')
    owner = auth_account(client, connection['user_id']) if designated_account(connection['user_id']) else None
    if not verified_email(owner) or user_role(client, connection['user_id']) != 'member':
        raise HTTPException(422, 'Connect a verified, dedicated non-admin Commons account.')
    try:
        return client.table(GRANTS).insert({'connection_id': str(payload.connection_id), 'granted_by': str(user.id)}).execute().data[0]
    except APIError as error:
        if error.code == '23505':
            raise HTTPException(409, 'This connection is already granted.') from None
        raise HTTPException(503, 'Could not grant Factory access.') from None


@router.get('/connections/{connection_id}')
def show_connection(connection_id: UUID, request: Request, user=Depends(require_admin)):
    connection = active_connection(request.app.state.analytics_supabase, 'id', connection_id)
    if not connection:
        raise HTTPException(404, 'Active Factory connection not found.')
    return connection


@router.delete('/grants/{grant_id}')
def revoke(grant_id: UUID, request: Request, user=Depends(require_admin)):
    client = request.app.state.analytics_supabase
    rows = (client.table(GRANTS).update({'revoked_at': datetime.now(timezone.utc).isoformat(), 'revoked_by': str(user.id)})
            .eq('id', str(grant_id)).is_('revoked_at', 'null').execute().data)
    return {'revoked': bool(rows)}


def result_cipher():
    try:
        return credentials_fernet('CC_MCP_STORAGE_ENCRYPTION_KEY', ValueError)
    except ValueError:
        raise HTTPException(503, 'Factory admin results are not configured.') from None


def request_result(entry):
    result = None
    if entry.get('result_enc'):
        try:
            result = json.loads(result_cipher().decrypt(entry['result_enc'].encode('ascii'), ttl=900))
        except InvalidToken:
            pass
    return {'id': entry['id'], 'outcome': entry['outcome'], 'result': result}


async def execute(request, actor, entry):
    cipher = result_cipher()
    client = request.app.state.analytics_supabase

    def check_connection():
        grant = active_grant(client, 'id', entry['grant_id'])
        connection = active_connection(client, 'id', grant['connection_id']) if grant else None
        return (connection and designated_account(connection['user_id'])
                and user_role(client, connection['user_id']) == 'member')

    if not await run_in_threadpool(check_connection):
        raise HTTPException(409, 'Factory grant is no longer active.')
    claimed = await run_in_threadpool(lambda: client.rpc('cc_mcp_factory_admin_claim', {
        'p_request': entry['id'], 'p_grant': entry['grant_id'], 'p_approver': str(actor.id),
    }).execute().data)
    if not claimed:
        raise HTTPException(409, 'Request already used, expired, or grant revoked.')
    spec, path, query, body = target(claimed[0]['operation'], claimed[0]['arguments'])
    status, encrypted = 503, None
    try:
        transport = httpx.ASGITransport(app=request.app, raise_app_exceptions=False)
        async with httpx.AsyncClient(transport=transport, base_url='https://api.cozycommons.dev', follow_redirects=False) as api:
            response = await api.request(spec.method, path, params=query, json=body,
                                         headers={'Authorization': request.headers['Authorization']})
        status = response.status_code
        if response.is_success and 0 < len(response.content) <= 1_000_000:
            encrypted = cipher.encrypt(response.content).decode('ascii')
    finally:
        await run_in_threadpool(lambda: client.table(REQUESTS).update({
            'outcome': status, 'result_enc': encrypted,
        }).eq('id', entry['id']).execute())
    return {'id': entry['id'], 'outcome': status, 'result_available': encrypted is not None}


def validated_arguments(operation, arguments):
    spec, _, query, body = target(operation, arguments)
    clean = {**arguments, **query, **({'body': body} if spec.body else {})}
    try:
        size = len(json.dumps(clean, ensure_ascii=False, allow_nan=False).encode())
    except (ValueError, UnicodeError):
        raise HTTPException(422, 'Invalid operation arguments.') from None
    if size > 60_000:
        raise HTTPException(422, 'Operation arguments are too large.')
    return spec, clean


def enqueue(payload, client, user):
    spec, arguments = validated_arguments(payload.operation, payload.arguments)
    grant = active_grant(client, 'id', payload.grant_id)
    connection = active_connection(client, 'id', grant['connection_id']) if grant else None
    if not connection or not designated_account(connection['user_id']):
        raise HTTPException(404, 'Active Factory grant not found.')
    entry = client.table(REQUESTS).insert({
        'grant_id': grant['id'], 'operation': payload.operation, 'arguments': arguments, 'requested_by': str(user.id),
    }).execute().data[0]
    return spec, entry


@router.post('/requests', status_code=201)
async def create_request(payload: ActionInput, request: Request, user=Depends(require_admin)):
    spec, entry = await run_in_threadpool(enqueue, payload, request.app.state.analytics_supabase, user)
    return entry if spec.sensitive else await execute(request, user, entry)


@router.post('/requests/{request_id}/approve')
async def approve(request_id: UUID, request: Request, user=Depends(require_admin)):
    client = request.app.state.analytics_supabase
    rows = await run_in_threadpool(lambda: client.table(REQUESTS).select(RECEIPT)
                                   .eq('id', str(request_id)).limit(1).execute().data)
    if not rows:
        raise HTTPException(404, 'Request not found.')
    entry = rows[0]
    spec, *_ = target(entry['operation'], entry['arguments'])
    if not spec.sensitive:
        raise HTTPException(409, 'Routine requests must be explicitly submitted again.')
    return await execute(request, user, entry)
