import hmac
import os
import re
from datetime import datetime, timezone
from typing import Annotated, Literal
from urllib.parse import urlsplit
from uuid import UUID

import httpx
from fastapi import APIRouter, Depends, HTTPException, Path, Request, Response
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from pydantic import BaseModel, ConfigDict, Field, model_validator
from project_access import NO_STORE, managed_project, project_rpc, verified_caller
from commons_roles import role_rpc, user_role
from route_usage import mark_verified_user
from session_auth import live_user

from .cloudflare import fetch_cloudflare_usage
from .query import execute_query, reader_url

router = APIRouter()
security = HTTPBearer(auto_error=False)
PROJECTS = ['commons', 'dice', 'trips', 'crowdset', 'fantasy']


def require_admin(request: Request, response: Response, credentials: HTTPAuthorizationCredentials | None = Depends(security)):
    """Live: a revoked admin session stops at once, and the email must be confirmed."""
    response.headers['Cache-Control'] = 'private, no-store'
    if not credentials:
        raise HTTPException(401, 'Sign in to continue.')
    user = live_user(request.app.state.analytics_supabase, credentials.credentials,
                     expired='Invalid authentication token.')
    mark_verified_user(request, user)
    if (
        not user.email_confirmed_at
        or getattr(user, 'is_anonymous', False)
        or (isinstance(getattr(user, 'app_metadata', None), dict) and user.app_metadata.get('commons_test_account') is True)
        or (isinstance(getattr(user, 'email', None), str) and user.email.strip().lower().endswith('@testers.cozycommons.invalid'))
        or user_role(request.app.state.analytics_supabase, user.id) != 'admin'
    ):
        raise HTTPException(403, 'Access denied.')
    return user


class Filters(BaseModel):
    start_at: datetime
    end_at: datetime
    project: Literal['commons', 'dice', 'trips', 'crowdset', 'fantasy'] | None = None

    @model_validator(mode='after')
    def check_range(self):
        if self.start_at.tzinfo is None or self.end_at.tzinfo is None:
            raise ValueError('Use timezone-aware dates.')
        seconds = (self.end_at - self.start_at).total_seconds()
        if not 0 < seconds <= 366 * 86400:
            raise ValueError('Choose a range of at most 366 days.')
        return self


class RunQuery(Filters):
    sql: str = Field(min_length=1, max_length=20000)


class Chart(BaseModel):
    type: Literal['table', 'line', 'bar'] = 'table'
    x: str = ''
    y: list[str] = Field(default_factory=list, max_length=10)
    series: str = ''


class SavedQuery(BaseModel):
    title: str = Field(min_length=1, max_length=120)
    sql: str = Field(min_length=1, max_length=20000)
    visualization: Chart = Field(default_factory=Chart)
    position: int = Field(default=0, ge=0, le=10000)
    revision: int = Field(default=1, ge=1)


def store(request):
    return request.app.state.analytics_supabase.table('analytics_saved_queries')


@router.get('/session')
def session(user=Depends(require_admin)):
    return {'id': user.id, 'email': user.email}


@router.get('/cloudflare-usage')
def cloudflare_usage(refresh: bool = False, user=Depends(require_admin)):
    return fetch_cloudflare_usage(refresh=refresh)


@router.get('/catalog')
def catalog(request: Request, user=Depends(require_admin)):
    import psycopg
    from .query import VIEWS
    try:
        with psycopg.connect(reader_url(request.app.state.runtime_policy), connect_timeout=3) as conn:
            rows = conn.execute("SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'analytics' ORDER BY table_name, ordinal_position").fetchall()
        first = request.app.state.analytics_supabase.table('analytics_events').select('created_at').eq('schema_version', 1).order('created_at').limit(1).execute().data
        return {'collection_started_at': first[0]['created_at'] if first else None, 'projects': PROJECTS, 'views': [{'view': f'analytics.{view}', 'columns': [{'name': col, 'type': kind} for table, col, kind in rows if table == view]} for view in sorted(VIEWS)]}
    except psycopg.Error:
        raise HTTPException(503, 'Analytics connection unavailable.')


@router.get('/queries')
def list_queries(request: Request, user=Depends(require_admin)):
    return store(request).select('*').order('position').order('created_at').execute().data


@router.post('/queries', status_code=201)
def create_query(payload: SavedQuery, request: Request, user=Depends(require_admin)):
    from .query import validate_query
    validate_query(payload.sql)
    values = payload.model_dump(exclude={'revision'})
    return store(request).insert({**values, 'created_by': user.id}).execute().data[0]


@router.put('/queries/{query_id}')
def update_query(query_id: UUID, payload: SavedQuery, request: Request, user=Depends(require_admin)):
    from .query import validate_query
    validate_query(payload.sql)
    values = {**payload.model_dump(), 'revision': payload.revision + 1, 'updated_at': datetime.now(timezone.utc).isoformat()}
    rows = store(request).update(values).eq('id', str(query_id)).eq('revision', payload.revision).execute().data
    if not rows:
        raise HTTPException(409, 'Query changed. Reload before saving.')
    return rows[0]


@router.delete('/queries/{query_id}', status_code=204)
def delete_query(query_id: UUID, revision: int, request: Request, user=Depends(require_admin)):
    rows = store(request).delete().eq('id', str(query_id)).eq('revision', revision).execute().data
    if not rows:
        raise HTTPException(409, 'Query changed. Reload before deleting.')


@router.post('/query')
def run(payload: RunQuery, request: Request, user=Depends(require_admin)):
    return execute_query(payload.sql, payload.start_at, payload.end_at, payload.project, request.app.state.runtime_policy)


@router.post('/queries/{query_id}/run')
def run_saved(query_id: UUID, payload: Filters, request: Request, user=Depends(require_admin)):
    rows = store(request).select('*').eq('id', str(query_id)).execute().data
    if not rows:
        raise HTTPException(404, 'Query not found.')
    return execute_query(rows[0]['sql'], payload.start_at, payload.end_at, payload.project, request.app.state.runtime_policy)


class RoleChange(BaseModel):
    model_config = ConfigDict(extra='forbid')
    role: Literal['member', 'admin']
    expected_role: Literal['member', 'admin']


@router.get('/users')
def users(request: Request, search: str = '', offset: int = 0, user=Depends(require_admin)):
    if len(search) > 200 or not 0 <= offset <= 1000000:
        raise HTTPException(422, 'Invalid search or page.')
    rows = role_rpc(request.app.state.analytics_supabase, 'commons_list_users', {'p_search': search.strip(), 'p_offset': offset})
    return {'users': rows[:50], 'has_more': len(rows) > 50}


@router.put('/users/{user_id}/role')
def change_role(user_id: UUID, payload: RoleChange, request: Request, user=Depends(require_admin)):
    role = role_rpc(request.app.state.analytics_supabase, 'commons_set_role', {
        'p_actor_id': str(user.id), 'p_user_id': str(user_id),
        'p_role': payload.role, 'p_expected_role': payload.expected_role,
    })
    if role == 'member' and payload.expected_role == 'admin':
        client = request.app.state.analytics_supabase
        if callable(getattr(client, 'table', None)):
            from test_accounts.store import TestAccountStore
            TestAccountStore(client).revoke_all_for_owner(str(user_id))
    return {'user_id': str(user_id), 'role': role}


@router.get('/role-history')
def role_history(request: Request, user=Depends(require_admin)):
    try:
        return (request.app.state.analytics_supabase.table('commons_role_audit')
                .select('id,user_id,actor_id,old_role,new_role,source,created_at,user_label,actor_label')
                .order('id', desc=True).limit(50).execute().data)
    except Exception as exc:
        raise HTTPException(503, 'Role history is temporarily unavailable.') from exc


class AppRoleChange(BaseModel):
    model_config = ConfigDict(extra='forbid')
    role: Literal['owner', 'contributor', 'member', 'none']


APPS_MANAGER_ENDPOINTS = {
    'apps': '/api/internal/admin/apps',
    'member': '/api/internal/admin/apps/member',
}


def apps_manager_request(request, method, endpoint, payload=None):
    unavailable = 'Cozy Apps is temporarily unavailable.'
    secret = os.environ.get('APPS_MANAGER_CALLER_SECRET')
    url = os.environ.get('APPS_MANAGER_URL', 'https://apps.cozycommons.dev')
    target_path = APPS_MANAGER_ENDPOINTS[endpoint]
    try:
        parsed = urlsplit(url)
        if (not secret or parsed.scheme != 'https' or parsed.hostname != 'apps.cozycommons.dev'
                or parsed.username is not None or parsed.password is not None
                or parsed.port not in {None, 443} or parsed.path not in {'', '/'}
                or parsed.query or parsed.fragment):
            raise HTTPException(503, unavailable)
        with httpx.Client(timeout=15, follow_redirects=False) as client:
            response = client.request(method, url.rstrip('/') + target_path,
                                      json=payload, headers={
                                          'Authorization': request.headers['Authorization'],
                                          'X-Commons-Apps-Caller': secret,
                                      })
        if response.status_code == 401:
            raise HTTPException(401, 'Sign in to continue.')
        if method == 'PUT' and response.status_code == 400:
            raise HTTPException(400, 'The manifest owner and sole owner must retain ownership.')
        if method == 'PUT' and response.status_code == 404:
            raise HTTPException(404, 'Cozy App not found.')
        response.raise_for_status()
        return response.json()
    except (httpx.HTTPError, ValueError):
        raise HTTPException(503, unavailable) from None


@router.get('/apps')
def list_apps(request: Request, user=Depends(require_admin)):
    data = apps_manager_request(request, 'GET', 'apps')
    client = request.app.state.analytics_supabase
    assigned = {user_id for app in data['apps'] for user_id in app['members']}
    labels = {uid: account_details(row) for uid, row in account_rows(client, assigned).items()}
    for user_id in sorted(assigned - labels.keys()):
        account = auth_account(client, user_id)
        if account:
            labels[user_id] = {
                'display_name': auth_display_name(account) or account.email,
                'email': account.email,
                'verified': bool(getattr(account, 'email_confirmed_at', None)),
            }
    return {'apps': [
        {**app, 'accounts': {user_id: labels[user_id] for user_id in app['members'] if user_id in labels}}
        for app in data['apps']
    ]}


@router.put('/apps/{slug}/members/{user_id}')
def change_app_role(
    slug: Annotated[str, Path(pattern=re.compile(r'^[a-z](?:[a-z0-9]|-(?=[a-z0-9])){0,29}\Z'))],
    user_id: UUID,
    payload: AppRoleChange,
    request: Request,
    user=Depends(require_admin),
):
    return apps_manager_request(
        request, 'PUT', 'member',
        {'name': slug, 'user_id': str(user_id), 'role': payload.role},
    )


def _lookup_rows(client, table, columns, ids):
    ids = sorted(ids)
    rows = {}
    for start in range(0, len(ids), 100):
        batch = ids[start:start + 100]
        result = client.table(table).select(columns).in_('user_id', batch).limit(len(batch)).execute()
        rows.update((row['user_id'], row) for row in result.data)
    return rows


def account_rows(client, ids):
    return _lookup_rows(client, 'commons_accounts', 'user_id,display_name,email,verified', ids)


def _paginated_rows(build_query):
    rows = []
    while len(rows) <= 100_000:
        offset = len(rows)
        page = build_query().range(offset, offset + 999).execute().data
        if not page:
            return rows
        rows.extend(page)
    raise HTTPException(503, 'Project access roster exceeds the supported size.', headers=NO_STORE)


def account_details(row):
    return {key: row.get(key) for key in ('display_name', 'email', 'verified')}


def auth_account(client, uid):
    try:
        account = client.auth.admin.get_user_by_id(uid).user
    except Exception:
        return None
    return account if account and str(account.id) == uid and not getattr(account, 'is_anonymous', False) else None


def auth_display_name(account):
    metadata = account.user_metadata or {}
    for key in ('full_name', 'name', 'display_name'):
        value = metadata.get(key)
        if isinstance(value, str) and (name := value.strip()):
            return name
    return None


@router.get('/projects/{project}/access')
def list_project_access(project: str, request: Request, user=Depends(require_admin)):
    config = managed_project(project)

    client = request.app.state.analytics_supabase
    members = _paginated_rows(lambda: (
        client.table('commons_project_memberships')
        .select('user_id,role,granted_by,created_at,claimed_at').eq('project', project)
        .not_.is_('user_id', 'null').order('user_id')
    ))
    invites = _paginated_rows(lambda: (
        client.table('commons_project_memberships')
        .select('email:invited_email,role,invited_by:granted_by,created_at').eq('project', project)
        .is_('user_id', 'null').order('invited_email')
    ))
    admins = _paginated_rows(lambda: (
        client.table('commons_user_roles').select('user_id').eq('role', 'admin').order('user_id')
    ))
    history = (client.table('commons_project_access_history')
               .select('id,action,role,target_user_id,target_email,actor_id,created_at').eq('project', project)
               .order('id', desc=True).limit(30).execute().data)
    fields = ((members, ('user_id', 'granted_by')), (invites, ('invited_by',)),
              (admins, ('user_id',)), (history, ('target_user_id', 'actor_id')))
    ids = {row[key] for rows, keys in fields for row in rows for key in keys if row.get(key)}
    accounts = account_rows(client, ids)
    admin_ids = {row['user_id'] for row in admins}

    def label(uid):
        account = accounts.get(uid, {})
        return account.get('display_name') or account.get('email')

    return {
        'project': project,
        'name': config['name'],
        'url': config['url'](),
        'members': [
            {**row, **account_details(accounts.get(row['user_id'], {})),
             'is_admin': row['user_id'] in admin_ids, 'granted_by_label': label(row['granted_by'])}
            for row in members
        ],
        'invites': [{**row, 'invited_by_label': label(row['invited_by'])} for row in invites],
        'admins': [
            {**row, 'display_name': accounts.get(row['user_id'], {}).get('display_name'),
             'email': accounts.get(row['user_id'], {}).get('email')}
            for row in admins
        ],
        'env_emails': sorted(config['env_emails']()) if config.get('env_emails') else [],
        'history': [
            {**row, 'target_label': label(row['target_user_id']) or row['target_email'],
             'actor_label': label(row['actor_id'])} for row in history
        ],
    }


class ProjectMember(BaseModel):
    model_config = ConfigDict(extra='forbid')
    user_id: UUID | None = None
    email: str | None = Field(default=None, max_length=320)
    role: Literal['member', 'contributor', 'owner'] = 'member'

    @model_validator(mode='after')
    def require_target(self):
        if (self.user_id is None) == (self.email is None):
            raise ValueError('Choose a user ID or email.')
        return self


class AccountEmail(BaseModel):
    model_config = ConfigDict(extra='forbid')
    email: str = Field(min_length=3, max_length=320)


@router.post('/projects/{project}/members')
def add_project_member(project: str, payload: ProjectMember, request: Request, user=Depends(require_admin)):
    client = request.app.state.analytics_supabase
    managed_project(project)
    params = {'p_actor_id': str(user.id), 'p_project': project, 'p_role': payload.role}
    if payload.user_id is not None:
        uid = str(payload.user_id)
        role = project_rpc(client, 'commons_grant_project_access', {**params, 'p_user_id': uid})
        result = {'kind': 'member', 'project': project, 'user_id': uid, 'role': role}
    else:
        result = project_rpc(client, 'commons_invite_project_email', {**params, 'p_email': payload.email})
        if result['kind'] == 'invite':
            return result
    uid = result['user_id']
    row = account_rows(client, {uid}).get(uid, {})
    return {**result, 'display_name': row.get('display_name'), 'email': row.get('email', result.get('email'))}


@router.delete('/projects/{project}/members/{user_id}')
def remove_project_member(project: str, user_id: UUID, request: Request, user=Depends(require_admin)):
    managed_project(project)
    uid = str(user_id)
    revoked = project_rpc(request.app.state.analytics_supabase, 'commons_revoke_project_access', {
        'p_actor_id': str(user.id), 'p_project': project, 'p_user_id': uid,
    })
    return {'project': project, 'user_id': uid, 'revoked': bool(revoked)}


@router.post('/projects/{project}/invites/cancel')
def cancel_project_invite(project: str, payload: AccountEmail, request: Request, user=Depends(require_admin)):
    managed_project(project)
    email = payload.email.strip().lower()
    cancelled = project_rpc(request.app.state.analytics_supabase, 'commons_cancel_project_invite', {
        'p_actor_id': str(user.id), 'p_project': project, 'p_email': email,
    })
    return {'project': project, 'email': email, 'cancelled': bool(cancelled)}


def require_apps_caller(
    request: Request, response: Response,
    credentials: HTTPAuthorizationCredentials | None = Depends(security),
):
    response.headers.update(NO_STORE)
    secret = os.environ.get('APPS_MANAGER_CALLER_SECRET')
    if not secret:
        raise HTTPException(404, 'Not found.', headers=NO_STORE)
    supplied = request.headers.getlist('X-Commons-Apps-Caller')
    if len(supplied) != 1 or not hmac.compare_digest(supplied[0].encode(), secret.encode()):
        raise HTTPException(403, 'Access denied.', headers=NO_STORE)
    client = request.app.state.analytics_supabase
    user = verified_caller(client, credentials)
    mark_verified_user(request, user)
    return user_role(client, user.id) == 'admin'


class AppProfiles(BaseModel):
    model_config = ConfigDict(extra='forbid')
    user_ids: list[UUID] = Field(max_length=200)
    admin_only_user_ids: list[UUID] = Field(default_factory=list, max_length=200)

    @model_validator(mode='after')
    def limit_total(self):
        if len(self.user_ids) + len(self.admin_only_user_ids) > 200:
            raise ValueError('Choose at most 200 user IDs.')
        return self


def _safe_public_name(value):
    if isinstance(value, str) and '@' not in value:
        return value.strip() or None
    return None


@router.post('/internal/app-profiles')
def app_profiles(payload: AppProfiles, request: Request, caller_is_admin=Depends(require_apps_caller)):
    client = request.app.state.analytics_supabase
    ids = {str(uid) for uid in payload.user_ids}
    if caller_is_admin:
        ids.update(str(uid) for uid in payload.admin_only_user_ids)
    names = _lookup_rows(client, 'commons_profiles', 'user_id,display_name', ids)
    accounts = account_rows(client, ids) if caller_is_admin else {}
    profiles = {}
    for uid in sorted(ids):
        name = names.get(uid, {}).get('display_name')
        if caller_is_admin:
            row = accounts.get(uid, {})
            profiles[uid] = {**account_details(row), 'display_name': (name or '').strip() or row.get('display_name')}
        else:
            profiles[uid] = {'display_name': _safe_public_name(name)}
    return {'caller_is_admin': caller_is_admin, 'profiles': profiles}


@router.post('/internal/app-resolve-member')
def resolve_app_member(payload: AccountEmail, request: Request, caller_is_admin=Depends(require_apps_caller)):
    if not caller_is_admin:
        raise HTTPException(403, 'Access denied.', headers=NO_STORE)
    email = payload.email.strip().lower()
    client = request.app.state.analytics_supabase
    local, sep, domain = email.partition('@')
    if not sep or not local or not domain or '@' in domain or any(ch.isspace() or ch == '\x00' for ch in email):
        raise HTTPException(404, 'Account not found.', headers=NO_STORE)
    pattern = '^' + re.escape(email) + '$'
    rows = (client.table('commons_accounts').select('user_id,display_name,email')
            .eq('verified', True).filter('email', 'imatch', pattern).order('user_id').limit(2).execute().data)
    for row in rows:
        if row['email'].lower() == email:
            return row
    raise HTTPException(404, 'Account not found.', headers=NO_STORE)
