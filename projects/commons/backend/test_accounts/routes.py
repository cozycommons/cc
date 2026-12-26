"""HTTP routes for creating, sharing with, and signing into isolated test accounts."""
from __future__ import annotations

from collections import OrderedDict
import hmac
import os
import threading
import time
from typing import Annotated, Literal
from urllib.parse import urlsplit
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from admin.routes import require_admin
from commons_account.routes import current_user
from project_access import NO_STORE

from .asks import ASK_TTL_SECONDS, ASKS, MAX_ACCOUNTS_PER_ASK, Ask
from .store import (
    AGENT_KEY_PREFIX,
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

EXCHANGE_LIMIT = 30
EXCHANGE_WINDOW_S = 3600
REDEEM_LIMIT = 30
REDEEM_WINDOW_S = 3600
ASK_LIMIT = 10
ASK_WINDOW_S = 3600
CLAIM_LIMIT = 60
CLAIM_WINDOW_S = 60
INTERNAL_HOST_LIMIT = 60
INTERNAL_GLOBAL_LIMIT = 600
MAX_RATE_BUCKETS = 2048
_RATE_LOCK = threading.Lock()
_RATE_BUCKETS: OrderedDict[str, list[float]] = OrderedDict()


def _rate_limit(key: str, *, limit: int, window_s: int) -> None:
    now = time.monotonic()
    with _RATE_LOCK:
        recent = [t for t in _RATE_BUCKETS.get(key, []) if now - t < window_s]
        if len(recent) >= limit:
            _RATE_BUCKETS[key] = recent
            _RATE_BUCKETS.move_to_end(key)
            raise HTTPException(429, 'Too many sign-in requests. Try again later.', headers=NO_STORE)
        _RATE_BUCKETS[key] = [*recent, now]
        _RATE_BUCKETS.move_to_end(key)
        while len(_RATE_BUCKETS) > MAX_RATE_BUCKETS:
            _RATE_BUCKETS.popitem(last=False)


def _client_ip(request: Request) -> str:
    cf_ip = (request.headers.get('cf-connecting-ip') or '').strip()
    if cf_ip and len(cf_ip) <= 64 and cf_ip.isascii():
        return cf_ip
    forwarded = (request.headers.get('x-forwarded-for') or '').strip()
    if forwarded:
        # Use the right-most untrusted client hop or first valid hop bounded in length.
        hop = forwarded.split(',')[0].strip()
        if hop and len(hop) <= 64 and hop.isascii():
            return hop
    return request.client.host if request.client and request.client.host else 'unknown'


def _store(request: Request) -> TestAccountStore:
    return TestAccountStore(request.app.state.analytics_supabase)


def _commons_origin() -> str:
    for var in ('COMMONS_PUBLIC_ORIGIN', 'SITE_URL'):
        configured = os.environ.get(var, '').strip().rstrip('/')
        if configured.startswith('https://') or configured.startswith('http://127.0.0.1') or configured.startswith('http://localhost'):
            return configured
    return 'https://cozycommons.dev'


def _allowed_commons_origins() -> set[str]:
    origins = {_commons_origin(), 'http://localhost:8080', 'http://127.0.0.1:8080'}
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


class OpenAsk(BaseModel):
    model_config = ConfigDict(extra='forbid')
    device: str = Field(pattern=r'^[A-Za-z0-9][A-Za-z0-9_. -]{0,63}$')
    accounts: list[Annotated[str, StringConstraints(min_length=1, max_length=80)]] = Field(min_length=1, max_length=MAX_ACCOUNTS_PER_ASK)
    share: list[Annotated[str, StringConstraints(pattern=r'^[a-z0-9][a-z0-9-]{0,63}$')]] = Field(default_factory=list, max_length=5)


class ClaimAsk(BaseModel):
    model_config = ConfigDict(extra='forbid')
    claim_secret: str = Field(min_length=1, max_length=256)


class SignInLinkRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    target: str = Field(default='sprout', min_length=1, max_length=30)
    next: str | None = Field(default=None, max_length=256)


class ExchangeRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    target: str = Field(default='sprout', min_length=1, max_length=30)
    mode: Literal['link', 'token'] = 'link'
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
    return {'test_accounts': _handle(lambda: _store(request).list_for_owner(str(user.id)))}


@admin_router.post('/test-accounts', status_code=201)
def create_test_account(payload: CreateTestAccount, request: Request, response: Response, user=Depends(require_admin)):
    response.headers.update(NO_STORE)
    summary, agent_key = _handle(lambda: _store(request).create_account(str(user.id), payload.label))
    return {'test_account': summary, 'agent_key': agent_key}


def _ask_view(ask: Ask) -> dict:
    return {
        'device': ask.device, 'code': ask.code, 'accounts': list(ask.labels), 'share': list(ask.share),
        'state': ask.state,
    }


@admin_router.get('/test-accounts/asks/{ask_id}')
def read_ask(ask_id: UUID, response: Response, _user=Depends(require_admin)):
    response.headers.update(NO_STORE)
    return _handle(lambda: _ask_view(ASKS.get(str(ask_id))))


@admin_router.post('/test-accounts/asks/{ask_id}/approve')
def approve_ask(ask_id: UUID, request: Request, response: Response, user=Depends(require_admin)):
    response.headers.update(NO_STORE)
    owner = str(user.id)

    def _work():
        store = _store(request)
        return ASKS.approve(ASKS.get(str(ask_id)), owner, lambda label: store.create_account(owner, label))

    return {'test_accounts': _handle(_work)}


@admin_router.post('/test-accounts/asks/{ask_id}/refuse', status_code=204)
def refuse_ask(ask_id: UUID, _user=Depends(require_admin)):
    _handle(lambda: ASKS.refuse(ASKS.get(str(ask_id))))
    return Response(status_code=204, headers=NO_STORE)


@admin_router.post('/test-accounts/{account_id}/rotate-key')
def rotate_test_account_key(account_id: UUID, request: Request, response: Response, user=Depends(require_admin)):
    response.headers.update(NO_STORE)
    return _handle(lambda: _store(request).rotate_key(str(user.id), str(account_id)))


@admin_router.delete('/test-accounts/{account_id}/key', status_code=204)
def revoke_test_account_key(account_id: UUID, request: Request, response: Response, user=Depends(require_admin)):
    response.headers.update(NO_STORE)
    _handle(lambda: _store(request).revoke_keys(str(user.id), str(account_id)))
    return Response(status_code=204, headers=NO_STORE)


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
            commons_origin=_commons_origin(),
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


@account_router.post('/test-accounts/asks', status_code=201)
def open_ask(payload: OpenAsk, request: Request, response: Response):
    """Anyone may ask. Nothing is made until a Commons admin opens the link and approves."""
    response.headers.update(NO_STORE)
    _rate_limit(f'ask-ip:{_client_ip(request)}', limit=ASK_LIMIT, window_s=ASK_WINDOW_S)
    ask, secret = _handle(lambda: ASKS.open(device=payload.device, labels=payload.accounts, share=payload.share))
    return {
        'ask_id': ask.id, 'code': ask.code, 'claim_secret': secret, 'expires_in_seconds': ASK_TTL_SECONDS,
        'approve_url': f'{_commons_origin()}/admin?section=testers&ask={ask.id}',
    }


@account_router.post('/test-accounts/asks/{ask_id}/claim')
def claim_ask(ask_id: UUID, payload: ClaimAsk, request: Request, response: Response):
    response.headers.update(NO_STORE)
    _rate_limit(f'claim-ip:{_client_ip(request)}', limit=CLAIM_LIMIT, window_s=CLAIM_WINDOW_S)
    return _handle(lambda: ASKS.claim(str(ask_id), payload.claim_secret))


@account_router.post('/test-accounts/exchange')
def exchange_agent_key(
    payload: ExchangeRequest,
    request: Request,
    response: Response,
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer),
):
    response.headers.update(NO_STORE)
    raw_key = credentials.credentials if credentials and credentials.credentials else ''
    if not raw_key or not raw_key.startswith(AGENT_KEY_PREFIX) or not (20 <= len(raw_key) <= 128) or not raw_key.isascii():
        raise HTTPException(401, 'Invalid test account key.', headers=NO_STORE)
    _rate_limit(f'exchange-ip:{_client_ip(request)}', limit=EXCHANGE_LIMIT, window_s=EXCHANGE_WINDOW_S)

    def _work():
        store = _store(request)
        account = store.exchange_agent_key(raw_key)
        if not account:
            raise TestAccountError(401, 'Invalid or revoked test account key.')
        _rate_limit(f"exchange-acc:{account['test_account_id']}", limit=EXCHANGE_LIMIT, window_s=EXCHANGE_WINDOW_S)
        if payload.mode == 'link':
            target_host, base_url = resolve_target(
                payload.target,
                commons_origin=_commons_origin(),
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
