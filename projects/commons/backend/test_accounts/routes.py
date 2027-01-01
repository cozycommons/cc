"""HTTP routes for creating, sharing with, and signing into isolated test accounts."""
from __future__ import annotations

import hmac
import os
from typing import Annotated, Literal
from urllib.parse import urlsplit
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from admin.routes import require_admin
from sign_in import client_ip as _client_ip, is_rate_limited as _is_rate_limited, rate_limit as _rate_limit
from commons_account.routes import current_user
from project_access import NO_STORE

from .store import (
    AGENT_KEY_PREFIX,
    CONNECT_SECRET_PREFIX,
    MAX_ACCOUNTS_PER_CONNECT,
    POOL_KEY_PREFIX,
    TestAccountError,
    TestAccountStore,
    build_sign_in_url,
    is_test_account_user,
    mint_supabase_session,
    resolve_target,
    safe_next_path,
    verify_synthetic_auth_user,
)

admin_router = APIRouter()
internal_router = APIRouter()
account_router = APIRouter()
bearer = HTTPBearer(auto_error=False)

INVALID_EXCHANGE_LIMIT = 30
EXCHANGE_IP_LIMIT = 240
EXCHANGE_ACCOUNT_LIMIT = 60
EXCHANGE_LIMIT = EXCHANGE_ACCOUNT_LIMIT
EXCHANGE_WINDOW_S = 3600
CONNECT_WINDOW_S = 3600
CONNECT_STARTS = 20
CONNECT_POLLS = 6000
CONNECT_LOOKS = 60
REDEEM_LIMIT = 30
REDEEM_WINDOW_S = 3600
INTERNAL_HOST_LIMIT = 60
INTERNAL_GLOBAL_LIMIT = 600


def _store(request: Request) -> TestAccountStore:
    return TestAccountStore(request.app.state.analytics_supabase)


def commons_origin() -> str:
    for var in ('COMMONS_PUBLIC_ORIGIN', 'SITE_URL'):
        configured = os.environ.get(var, '').strip().rstrip('/')
        if configured.startswith('https://') or configured.startswith('http://127.0.0.1') or configured.startswith('http://localhost'):
            return configured
    return 'https://cozycommons.dev'


def _allowed_commons_origins() -> set[str]:
    origins = {commons_origin(), 'http://localhost:8080', 'http://127.0.0.1:8080'}
    for raw in os.environ.get('CORS_EXTRA_ORIGINS', '').split(','):
        cleaned = raw.strip().rstrip('/')
        if cleaned:
            origins.add(cleaned)
    return origins


def _apps_domain() -> str:
    return os.environ.get('APPS_DOMAIN', 'cozycommons.dev').strip().lower() or 'cozycommons.dev'


def _mint_session(request: Request, *, email: str, expected_user_id: str) -> dict:
    override = getattr(request.app.state, 'mint_test_session', None)
    if callable(override):
        return override(email=email, expected_user_id=expected_user_id)
    supabase_url = os.environ.get('SUPABASE_URL', '')
    service_key = os.environ.get('SUPABASE_SERVICE_KEY', '')
    return mint_supabase_session(supabase_url, service_key, email=email, expected_user_id=expected_user_id)


def _handle(fn):
    try:
        return fn()
    except TestAccountError as exc:
        raise HTTPException(exc.status, exc.detail, headers=NO_STORE) from None


class CreateTestAccount(BaseModel):
    model_config = ConfigDict(extra='forbid')
    label: str = Field(min_length=1, max_length=80)
    opens_everything: bool = True


class ChangeTestAccount(BaseModel):
    model_config = ConfigDict(extra='forbid')
    opens_everything: bool


class ComputerName(BaseModel):
    model_config = ConfigDict(extra='forbid')
    name: str = Field(min_length=1, max_length=40)


class ConnectStart(ComputerName):
    accounts: list[Annotated[str, StringConstraints(min_length=1, max_length=80)]] = Field(
        default_factory=list, max_length=MAX_ACCOUNTS_PER_CONNECT)
    pool: bool = False


class ConnectAnswer(BaseModel):
    model_config = ConfigDict(extra='forbid')
    allow: bool
    test_account_id: UUID | None = None


class ConnectPoll(BaseModel):
    model_config = ConfigDict(extra='forbid')
    # Length checked in the route so secrets are never validated with constraints.
    secret: str


class SignInLinkRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    target: str = Field(default='sprout', min_length=1, max_length=30)
    next: str | None = Field(default=None, max_length=256)


class ExchangeRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    target: str = Field(default='sprout', min_length=1, max_length=30)
    mode: Literal['link', 'token'] = 'link'
    next: str | None = Field(default=None, max_length=256)


class PoolExchangeRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    label: str | None = Field(default=None, min_length=1, max_length=80)
    target: str = Field(default='commons', min_length=1, max_length=30)
    mode: Literal['link', 'token'] = 'token'
    next: str | None = Field(default=None, max_length=256)


class RedeemRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    # Length checked in the route so secrets are never validated with constraints.
    code: str


class InternalRedeemRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    code: str
    target_host: str = Field(min_length=1, max_length=253)
    client_ip: str | None = Field(default=None, max_length=64)


@admin_router.get('/test-accounts')
def list_test_accounts(request: Request, response: Response, user=Depends(require_admin)):
    response.headers.update(NO_STORE)
    store = _store(request)
    owner = str(user.id)
    return _handle(lambda: {
        'test_accounts': store.list_for_owner(owner),
        'pools': store.list_pools_for_owner(owner),
    })


@admin_router.delete('/test-pools/{pool_id}', status_code=204)
def revoke_test_pool(pool_id: UUID, request: Request, user=Depends(require_admin)):
    _handle(lambda: _store(request).revoke_pool(str(user.id), str(pool_id)))
    return Response(status_code=204, headers=NO_STORE)


@admin_router.post('/test-accounts', status_code=201)
def create_test_account(payload: CreateTestAccount, request: Request, response: Response, user=Depends(require_admin)):
    response.headers.update(NO_STORE)
    return {'test_account': _handle(
        lambda: _store(request).create_account(str(user.id), payload.label, payload.opens_everything))}


@admin_router.patch('/test-accounts/{account_id}', status_code=204)
def change_test_account(account_id: UUID, payload: ChangeTestAccount, request: Request, user=Depends(require_admin)):
    _handle(lambda: _store(request).set_opens_everything(str(user.id), str(account_id), payload.opens_everything))
    return Response(status_code=204, headers=NO_STORE)


@admin_router.post('/test-accounts/{account_id}/keys', status_code=201)
def add_test_account_key(account_id: UUID, payload: ComputerName, request: Request, response: Response,
                         user=Depends(require_admin)):
    response.headers.update(NO_STORE)
    return _handle(lambda: _store(request).add_key(str(user.id), str(account_id), payload.name))


@admin_router.delete('/test-accounts/{account_id}/keys/{computer_id}', status_code=204)
def disconnect_computer(account_id: UUID, computer_id: UUID, request: Request, user=Depends(require_admin)):
    _handle(lambda: _store(request).disconnect(str(user.id), str(account_id), str(computer_id)))
    return Response(status_code=204, headers=NO_STORE)


@admin_router.get('/test-connects/{code}')
def show_connect(code: str, request: Request, response: Response, user=Depends(require_admin)):
    response.headers.update(NO_STORE)
    _rate_limit(f'connect-look:{user.id}', limit=CONNECT_LOOKS, window_s=CONNECT_WINDOW_S)
    store = _store(request)
    ask = _handle(lambda: store.find_connect(str(user.id), code))
    is_pool = bool(ask.get('pool'))
    held = [] if is_pool or not ask['accounts'] else store.named_accounts(str(user.id), ask['accounts'])
    return {'code': f"{ask['code'][:4]}-{ask['code'][4:]}", 'name': ask['name'],
            'pool': is_pool,
            'accounts': [] if is_pool else [
                {'label': account['label'] if account else name, 'is_new': account is None,
                 'opens_everything': account['opens_everything'] if account else True}
                for name, account in zip(ask['accounts'], held)],
            'allowed': bool(ask['allowed']), 'created_at': ask['created_at'], 'expires_at': ask['expires_at']}


@admin_router.post('/test-connects/{code}')
def answer_connect(code: str, payload: ConnectAnswer, request: Request, response: Response, user=Depends(require_admin)):
    response.headers.update(NO_STORE)
    _rate_limit(f'connect-look:{user.id}', limit=CONNECT_LOOKS, window_s=CONNECT_WINDOW_S)
    account_id = str(payload.test_account_id) if payload.test_account_id else None
    return {'labels': _handle(lambda: _store(request).answer_connect(str(user.id), code, payload.allow, account_id))}


@admin_router.post('/test-accounts/{account_id}/sign-in-link')
def mint_sign_in_link(
    account_id: UUID,
    payload: SignInLinkRequest,
    request: Request,
    response: Response,
    user=Depends(require_admin),
):
    response.headers.update(NO_STORE)

    def _work():
        store = _store(request)
        account = store.get_owned_active(str(user.id), str(account_id))
        if not account:
            raise TestAccountError(404, 'Test account not found.')
        target_host, base_url = resolve_target(
            payload.target,
            commons_origin=commons_origin(),
            apps_domain=_apps_domain(),
        )
        next_path = safe_next_path(payload.next) if payload.target.strip().lower() == 'commons' else None
        code, ttl = store.issue_signin_code(account['id'], target_host, str(user.id))
        return {
            'sign_in_url': build_sign_in_url(base_url, code, next_path),
            'expires_in_seconds': ttl,
            'target_host': target_host,
        }

    return _handle(_work)


@admin_router.delete('/test-accounts/{account_id}', status_code=204)
def delete_test_account(account_id: UUID, request: Request, response: Response, user=Depends(require_admin)):
    response.headers.update(NO_STORE)
    _handle(lambda: _store(request).delete_account(str(user.id), str(account_id)))
    return Response(status_code=204, headers=NO_STORE)


@account_router.get('/test-accounts/summary')
def own_test_accounts_summary(request: Request, response: Response, user=Depends(current_user)):
    response.headers.update(NO_STORE)
    if is_test_account_user(user):
        raise HTTPException(403, 'Test accounts cannot manage other test accounts.', headers=NO_STORE)
    return {'test_accounts': _handle(lambda: _store(request).list_active_brief(str(user.id)))}


@account_router.post('/test-accounts/connect', status_code=201)
def start_connect(payload: ConnectStart, request: Request, response: Response):
    response.headers.update(NO_STORE)
    if payload.pool and payload.accounts:
        raise HTTPException(422, 'Pool connects cannot list specific accounts.', headers=NO_STORE)
    _rate_limit(f'connect-ip:{_client_ip(request)}', limit=CONNECT_STARTS, window_s=CONNECT_WINDOW_S)
    ask = _handle(lambda: _store(request).start_connect(payload.name, payload.accounts, pool=payload.pool))
    link = f"{commons_origin()}/admin?section=testers&connect={ask['code']}"
    return {**ask, 'approve_url': link}


@account_router.post('/test-accounts/connect/poll')
def poll_connect(payload: ConnectPoll, request: Request, response: Response):
    response.headers.update(NO_STORE)
    if not payload.secret.startswith(CONNECT_SECRET_PREFIX) or len(payload.secret) > 128 or not payload.secret.isascii():
        raise HTTPException(401, 'Invalid connect secret.', headers=NO_STORE)
    _rate_limit(f'connect-poll:{_client_ip(request)}', limit=CONNECT_POLLS, window_s=CONNECT_WINDOW_S)
    return _handle(lambda: _store(request).claim_connect(payload.secret))


def _check_exchange_ip_limits(request: Request) -> str:
    ip = _client_ip(request)
    if _is_rate_limited(f'exchange-invalid-ip:{ip}', limit=INVALID_EXCHANGE_LIMIT, window_s=EXCHANGE_WINDOW_S):
        raise HTTPException(429, 'Too many sign-in requests. Try again later.', headers=NO_STORE)
    _rate_limit(f'exchange-ip:{ip}', limit=EXCHANGE_IP_LIMIT, window_s=EXCHANGE_WINDOW_S)
    return ip


def _note_invalid_exchange(ip: str, detail: str) -> None:
    _rate_limit(f'exchange-invalid-ip:{ip}', limit=INVALID_EXCHANGE_LIMIT, window_s=EXCHANGE_WINDOW_S)
    raise HTTPException(401, detail, headers=NO_STORE)


def _require_pool_token(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None,
) -> tuple[TestAccountStore, dict]:
    ip = _check_exchange_ip_limits(request)
    raw_key = credentials.credentials if credentials and credentials.credentials else ''
    if (
        not raw_key
        or not raw_key.startswith(POOL_KEY_PREFIX)
        or not (20 <= len(raw_key) <= 128)
        or not raw_key.isascii()
    ):
        _note_invalid_exchange(ip, 'Invalid test pool key.')
    store = _store(request)
    pool = _handle(lambda: store.authenticate_pool_key(raw_key))
    if not pool:
        _note_invalid_exchange(ip, 'Invalid or revoked test pool key.')
    return store, pool


@account_router.post('/test-accounts/exchange')
def exchange_agent_key(
    payload: ExchangeRequest,
    request: Request,
    response: Response,
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer),
):
    response.headers.update(NO_STORE)
    ip = _check_exchange_ip_limits(request)
    raw_key = credentials.credentials if credentials and credentials.credentials else ''
    if not raw_key or not raw_key.startswith(AGENT_KEY_PREFIX) or not (20 <= len(raw_key) <= 128) or not raw_key.isascii():
        _note_invalid_exchange(ip, 'Invalid test account key.')

    def _work():
        store = _store(request)
        account = store.exchange_agent_key(raw_key)
        if not account:
            _note_invalid_exchange(ip, 'Invalid or revoked test account key.')
        _rate_limit(f"exchange-acc:{account['test_account_id']}", limit=EXCHANGE_ACCOUNT_LIMIT, window_s=EXCHANGE_WINDOW_S)
        if payload.mode == 'link':
            target_host, base_url = resolve_target(
                payload.target,
                commons_origin=commons_origin(),
                apps_domain=_apps_domain(),
            )
            next_path = safe_next_path(payload.next) if payload.target.strip().lower() == 'commons' else None
            code, ttl = store.issue_signin_code(account['test_account_id'], target_host, None)
            return {
                'sign_in_url': build_sign_in_url(base_url, code, next_path),
                'expires_in_seconds': ttl,
                'target_host': target_host,
                'test_user_id': account['test_user_id'],
                'label': account['label'],
            }
        email = verify_synthetic_auth_user(request.app.state.analytics_supabase, account['test_user_id'])
        session = _mint_session(request, email=email, expected_user_id=account['test_user_id'])
        return {
            'access_token': session['access_token'],
            'expires_in': session['expires_in'],
            'token_type': 'bearer',
            'test_user_id': account['test_user_id'],
            'label': account['label'],
        }

    return _handle(_work)


@account_router.post('/test-accounts/pool/exchange')
def exchange_pool_key(
    payload: PoolExchangeRequest,
    request: Request,
    response: Response,
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer),
):
    response.headers.update(NO_STORE)
    store, pool = _require_pool_token(request, credentials)
    _rate_limit(f"exchange-pool:{pool['id']}", limit=EXCHANGE_IP_LIMIT, window_s=EXCHANGE_WINDOW_S)

    def _work():
        target_host = base_url = next_path = None
        if payload.mode == 'link':
            target_host, base_url = resolve_target(
                payload.target,
                commons_origin=commons_origin(),
                apps_domain=_apps_domain(),
            )
            next_path = safe_next_path(payload.next) if payload.target.strip().lower() == 'commons' else None

        account, created = store.resolve_or_create_pool_account(
            pool['owner_user_id'],
            payload.label,
            opens_everything=pool['opens_everything'],
        )
        _rate_limit(f"exchange-acc:{account['id']}", limit=EXCHANGE_ACCOUNT_LIMIT, window_s=EXCHANGE_WINDOW_S)
        if payload.mode == 'link':
            assert target_host is not None and base_url is not None
            code, ttl = store.issue_signin_code(account['id'], target_host, None)
            return {
                'sign_in_url': build_sign_in_url(base_url, code, next_path),
                'expires_in_seconds': ttl,
                'target_host': target_host,
                'test_user_id': account['test_user_id'],
                'label': account['label'],
                'created': created,
            }
        email = verify_synthetic_auth_user(request.app.state.analytics_supabase, account['test_user_id'])
        session = _mint_session(request, email=email, expected_user_id=account['test_user_id'])
        return {
            'access_token': session['access_token'],
            'expires_in': session['expires_in'],
            'token_type': 'bearer',
            'test_user_id': account['test_user_id'],
            'label': account['label'],
            'created': created,
        }

    return _handle(_work)


@account_router.get('/test-accounts/pool/accounts')
def list_pool_accounts(
    request: Request,
    response: Response,
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer),
):
    response.headers.update(NO_STORE)
    store, pool = _require_pool_token(request, credentials)
    return {'test_accounts': _handle(lambda: store.list_for_owner(pool['owner_user_id']))}


@account_router.delete('/test-accounts/pool/accounts/{account_id}', status_code=204)
def delete_pool_account(
    account_id: UUID,
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer),
):
    store, pool = _require_pool_token(request, credentials)
    _handle(lambda: store.delete_account(pool['owner_user_id'], str(account_id)))
    return Response(status_code=204, headers=NO_STORE)


@account_router.post('/tester-login/redeem')
def redeem_commons_tester_login(payload: RedeemRequest, request: Request, response: Response):
    response.headers.update(NO_STORE)
    origins = request.headers.getlist('origin')
    allowed = _allowed_commons_origins()
    if len(origins) != 1 or origins[0].rstrip('/') not in allowed:
        raise HTTPException(403, 'Origin denied.', headers=NO_STORE)
    origin_host = urlsplit(origins[0]).netloc.lower()
    if not (16 <= len(payload.code) <= 128) or not payload.code.isascii():
        raise HTTPException(401, 'This sign-in link has expired or was already used.', headers=NO_STORE)
    _rate_limit(f'redeem-ip:{_client_ip(request)}', limit=REDEEM_LIMIT, window_s=REDEEM_WINDOW_S)

    def _work():
        store = _store(request)
        account = store.consume_signin_code(payload.code, origin_host)
        if not account:
            raise TestAccountError(401, 'This sign-in link has expired or was already used.')
        email = verify_synthetic_auth_user(request.app.state.analytics_supabase, account['test_user_id'])
        session = _mint_session(request, email=email, expected_user_id=account['test_user_id'])
        if not session.get('refresh_token'):
            raise TestAccountError(503, 'Test session could not be established.')
        return {
            'access_token': session['access_token'],
            'refresh_token': session['refresh_token'],
            'test_user_id': account['test_user_id'],
            'label': account['label'],
        }

    return _handle(_work)


@internal_router.post('/tester-redeem')
def internal_redeem_app_tester(payload: InternalRedeemRequest, request: Request, response: Response):
    response.headers.update(NO_STORE)
    secret = os.environ.get('APPS_MANAGER_CALLER_SECRET')
    if not secret:
        raise HTTPException(404, 'Not found.', headers=NO_STORE)
    supplied = request.headers.getlist('X-Commons-Apps-Caller')
    if len(supplied) != 1 or not hmac.compare_digest(supplied[0].encode(), secret.encode()):
        raise HTTPException(403, 'Access denied.', headers=NO_STORE)
    if not (16 <= len(payload.code) <= 128) or not payload.code.isascii():
        raise HTTPException(401, 'This sign-in link has expired or was already used.', headers=NO_STORE)
    target_host = payload.target_host.strip().lower()
    domain_suffix = '.' + _apps_domain()
    if not target_host.endswith(domain_suffix):
        raise HTTPException(400, 'Invalid target host.', headers=NO_STORE)
    slug = target_host[:-len(domain_suffix)]
    if slug == 'apps' or '.' in slug or not slug:
        raise HTTPException(400, 'Invalid app host.', headers=NO_STORE)
    caller_ip = (payload.client_ip or '').strip() if isinstance(payload.client_ip, str) else ''
    if caller_ip and caller_ip.isascii():
        _rate_limit(f'internal-redeem:{target_host}:{caller_ip}', limit=REDEEM_LIMIT, window_s=EXCHANGE_WINDOW_S)
    else:
        _rate_limit(f'internal-redeem-host:{target_host}', limit=INTERNAL_HOST_LIMIT, window_s=EXCHANGE_WINDOW_S)
    _rate_limit('internal-redeem-global', limit=INTERNAL_GLOBAL_LIMIT, window_s=EXCHANGE_WINDOW_S)

    def _work():
        store = _store(request)
        account = store.consume_signin_code(payload.code, target_host)
        if not account:
            raise TestAccountError(401, 'This sign-in link has expired or was already used.')
        email = verify_synthetic_auth_user(request.app.state.analytics_supabase, account['test_user_id'])
        session = _mint_session(request, email=email, expected_user_id=account['test_user_id'])
        return {
            'access_token': session['access_token'],
            'user_id': account['test_user_id'],
            'label': account['label'],
        }

    return _handle(_work)
