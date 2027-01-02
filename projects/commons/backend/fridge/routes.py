import asyncio
import base64
import binascii
import hashlib
import hmac
import inspect
import logging
import os
import re
import secrets
import threading
import time
import weakref
from collections import Counter
from collections.abc import AsyncIterator, Awaitable, Iterator
from contextlib import contextmanager, suppress
from functools import lru_cache, wraps
from datetime import datetime, timezone
from typing import Annotated, Any, BinaryIO, Callable, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi import Path as PathParam
from fastapi import Query
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, StreamingResponse
from fastapi.routing import APIRoute
from fastapi.security import HTTPAuthorizationCredentials
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError, field_validator, model_validator

from commons_account.routes import bearer, current_user, current_user_live, require_live_user, verified_apps_user
from cozy_perf.limiter import in_fridge_thread

from . import cache, metrics, shares
from .bell import bytes_landed, thaw_queued
from .cache import CacheConfig
from .store import Store, StoreRefusal

ACCOUNT_URL = 'https://cozycommons.dev/account'
ENROLL_WINDOW_S = 3600
ENROLL_PER_ADDRESS = 10
GRANT_LOOKUP_WINDOW_S = 3600
GRANT_LOOKUP_PER_USER = 60
MEMBER_SEARCH_WINDOW_S = 60
MEMBER_SEARCH_PER_USER = 40
PENDING_ENROLLMENT_CAP = 500
LEASE_SECONDS = 300
HELD_CLAIM_LEASE_SECONDS = 30
MAX_CLAIM_WAIT_SECONDS = 20
MAX_PENDING_HANDOFFS = 8
MAX_SEALED_PAYLOAD = 16384
MAX_WRAPPED_KEY = 4096
MAX_OBJECT_BYTES = 1 << 40
MIRROR_PAGE = 200
NODE_TOKEN_PREFIX = 'fnode_'
MAX_MEMBERS = 20000
MEMBER_PAGE = 500
MAX_WARM = 200
MAX_CHUNK = 64 << 20
MAX_LIBRARY_BODY = 16 << 20
MAX_SIDECAR_BYTES = 256 << 10
MAX_CATALOG_SIDECAR_BYTES = 2 << 20
CACHE_LIST = 2000
WAIT_SECONDS = 30.0
STORE_TIMEOUT_SECONDS = 20
MAX_WAITERS = 64
WAITERS_PER_USER = 16
POLL_SECONDS = 5.0
SWEEP_SECONDS = 300.0
READ_BLOCK = 1 << 20
WHOLE_REPLY_BYTES = 16 << 20
HOT_CONTENT_CACHE_TTL_S = 15.0
HOT_CONTENT_CACHE_MAX = 512
HOT_SIDECAR_CACHE_TTL_S = 15.0
HOT_SIDECAR_CACHE_MAX = 64
UPLOAD_HASH_CACHE_MAX = 128
CONTENT_HEADERS = {'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
                   'Referrer-Policy': 'no-referrer'}
SIDECAR_HEADERS = {'Cache-Control': 'private, no-cache', 'Vary': 'Authorization, Accept-Encoding',
                   'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer'}
IMAGE_CONTENT_CACHE_CONTROL = 'private, max-age=3600'
REFUSALS = {'not_found': 404, 'too_large': 413, 'cache_full': 507, 'pin_limit': 507, 'unavailable': 503,
            'invalid_request': 422, 'forbidden': 403, 'conflict': 409, 'expired': 410, 'person_not_added': 403}

Label = Annotated[str, StringConstraints(pattern=r'^[a-z0-9-]{1,48}$')]
Sha256 = Annotated[str, StringConstraints(pattern=r'^[0-9a-f]{64}$')]
AgePublicKey = Annotated[str, StringConstraints(pattern=r'^age1[02-9ac-hj-np-z]{58}$')]
Version = Annotated[str, StringConstraints(pattern=r'^[0-9A-Za-z.+-]{1,32}$')]
Code = Annotated[str, StringConstraints(pattern=r'^[a-z][a-z0-9_]{0,47}$')]
Platform = Literal['windows', 'darwin', 'linux']
MemberPath = Annotated[str, StringConstraints(min_length=1, max_length=1024)]
ContentType = Annotated[str, StringConstraints(
    pattern=r'^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}(; ?charset=[a-z0-9_-]{1,24})?$')]
TaskKind = Literal['thaw', 'freeze', 'send', 'receive', 'replicate', 'handoff']

HTTP_CODES = {400: 'invalid_request', 401: 'unauthenticated', 403: 'forbidden', 404: 'not_found',
              405: 'invalid_request', 409: 'conflict', 410: 'expired', 413: 'too_large', 416: 'invalid_request',
              422: 'invalid_request', 429: 'rate_limited', 503: 'unavailable', 507: 'cache_full'}


class FridgeError(Exception):
    def __init__(self, status: int, code: str, detail: int | None = None, headers: dict | None = None):
        super().__init__(code)
        self.status = status
        self.code = code
        self.detail = detail
        self.headers = headers or {}


def failure(status: int, code: str, detail: int | None = None) -> JSONResponse:
    error: dict = {'code': code} if detail is None else {'code': code, 'detail': detail}
    return JSONResponse({'error': error}, status_code=status, headers={'Cache-Control': 'no-store'})


class FridgeRoute(APIRoute):
    def get_route_handler(self) -> Callable:
        handler = super().get_route_handler()

        async def route(request: Request) -> Response:
            try:
                return await handler(request)
            except FridgeError as error:
                answer = failure(error.status, error.code, error.detail)
                answer.headers.update(error.headers)
                return answer
            except StoreRefusal as refusal:
                return failure(REFUSALS.get(refusal.code, 409), refusal.code)
            except (RequestValidationError, ValidationError):
                return failure(422, 'invalid_request')
            except HTTPException as error:
                return failure(error.status_code, HTTP_CODES.get(error.status_code, 'error'))

        return route


logger = logging.getLogger(__name__)
router = APIRouter(route_class=FridgeRoute)


class Strict(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)


def sealed(value: str, limit: int) -> str:
    if len(value) > limit:
        raise ValueError('too large')
    try:
        base64.b64decode(value, validate=True)
    except binascii.Error:
        raise ValueError('not base64') from None
    if not value:
        raise ValueError('empty')
    return value


class Enroll(Strict):
    name: Label
    age_public_key: AgePublicKey
    platform: Platform


class Poll(Strict):
    poll_token: Annotated[str, StringConstraints(min_length=16, max_length=128)]


class Heartbeat(Strict):
    has_drive: bool
    version: Version


class Handoff(Strict):
    to_node_id: UUID = Field(strict=False)
    sealed_payload: str

    @field_validator('sealed_payload')
    @classmethod
    def payload(cls, value: str) -> str:
        return sealed(value, MAX_SEALED_PAYLOAD)


class Replica(Strict):
    drive_account_label: Label
    verified_sha256: Sha256


class ObjectReport(Strict):
    model_config = ConfigDict(extra='forbid', strict=True, populate_by_name=False)

    sha256: Sha256
    kind: Literal['archive', 'table']
    class_: Literal['regenerable', 'cited', 'irreplaceable'] = Field(alias='class')
    label: Label
    size: int = Field(ge=0, le=MAX_OBJECT_BYTES)
    packed: int = Field(ge=0, le=MAX_OBJECT_BYTES)
    wrapped_key: str | None = None
    replica: Replica

    @field_validator('wrapped_key')
    @classmethod
    def key(cls, value: str | None) -> str | None:
        return None if value is None else sealed(value, MAX_WRAPPED_KEY)


class Claim(Strict):
    kinds: list[TaskKind] = Field(min_length=1, max_length=6)


class TaskBeat(Strict):
    lease_seconds: int = Field(default=LEASE_SECONDS, ge=15, le=LEASE_SECONDS)


class Complete(Strict):
    result: dict = Field(default_factory=dict)

    @field_validator('result')
    @classmethod
    def bounded(cls, value: dict) -> dict:
        if any(not isinstance(key, str) or not isinstance(item, (int, bool)) or not key.isidentifier()
               for key, item in value.items()) or len(value) > 16:
            raise ValueError('result holds only short integer fields')
        return value


class Fail(Strict):
    code: Code


def store(request: Request) -> Store:
    return Store(request.app.state.fridge_supabase)


def digest(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def fingerprint(age_public_key: str) -> str:
    hexed = hashlib.sha256(age_public_key.encode()).hexdigest()[:16]
    return '-'.join(hexed[i:i + 4] for i in range(0, 16, 4))


def expired(enrollment: dict) -> bool:
    return datetime.fromisoformat(enrollment['expires_at']) <= datetime.now(timezone.utc)


def visible_state(enrollment: dict) -> str:
    if enrollment['state'] == 'pending' and expired(enrollment):
        return 'expired'
    return enrollment['state']


_enroll_attempts: dict[str, list[float]] = {}
_grant_lookup_attempts: dict[str, list[float]] = {}
_member_searches: dict[str, list[float]] = {}


def enroll_allowed(address: str) -> bool:
    moment = time.monotonic()
    recent = [t for t in _enroll_attempts.get(address, []) if moment - t < ENROLL_WINDOW_S]
    if len(recent) >= ENROLL_PER_ADDRESS:
        _enroll_attempts[address] = recent
        return False
    _enroll_attempts[address] = recent + [moment]
    return True


def grant_lookup_allowed(user_id: str) -> bool:
    moment = time.monotonic()
    recent = [t for t in _grant_lookup_attempts.get(user_id, []) if moment - t < GRANT_LOOKUP_WINDOW_S]
    if len(recent) >= GRANT_LOOKUP_PER_USER:
        _grant_lookup_attempts[user_id] = recent
        return False
    _grant_lookup_attempts[user_id] = recent + [moment]
    return True


def member_search_allowed(user_id: str) -> bool:
    moment = time.monotonic()
    recent = [t for t in _member_searches.get(user_id, []) if moment - t < MEMBER_SEARCH_WINDOW_S]
    allowed = len(recent) < MEMBER_SEARCH_PER_USER
    _member_searches[user_id] = recent + [moment] if allowed else recent
    return allowed


def current_node(request: Request, fridge: Store = Depends(store)) -> dict:
    scheme, _, token = request.headers.get('authorization', '').partition(' ')
    if scheme.lower() != 'bearer' or not token.startswith(NODE_TOKEN_PREFIX) or len(token) > 128:
        raise FridgeError(401, 'unauthenticated')
    node = fridge.node_by_token(digest(token))
    if not node:
        raise FridgeError(401, 'unauthenticated')
    return node


async def raw_body(request: Request) -> bytes:
    return await request.body()


async def library_body(request: Request) -> bytes:
    declared = request.headers.get('content-length')
    if declared is not None:
        try:
            length = int(declared)
        except ValueError:
            raise FridgeError(422, 'invalid_request') from None
        if length < 0:
            raise FridgeError(422, 'invalid_request')
        if length > MAX_LIBRARY_BODY:
            raise FridgeError(413, 'too_large')
    raw = bytearray()
    async for chunk in request.stream():
        raw.extend(chunk)
        if len(raw) > MAX_LIBRARY_BODY:
            raise FridgeError(413, 'too_large')
    return bytes(raw)


def parsed[Form: BaseModel](raw: bytes, model: type[Form]) -> Form:
    try:
        return model.model_validate_json(raw)
    except ValidationError:
        raise FridgeError(422, 'invalid_request') from None


@router.post('/enroll', status_code=201)
def enroll(request: Request,
           raw: bytes = Depends(raw_body), fridge: Store = Depends(store)):
    form = parsed(raw, Enroll)
    if not enroll_allowed(request.client.host if request.client else 'unknown'):
        raise FridgeError(429, 'rate_limited')
    fridge.forget_stale_enrollments()
    if fridge.pending_enrollments() >= PENDING_ENROLLMENT_CAP:
        raise FridgeError(429, 'rate_limited')
    poll_token = secrets.token_urlsafe(32)
    shown = fingerprint(form.age_public_key)
    row = fridge.create_enrollment({
        'name': form.name, 'platform': form.platform, 'age_public_key': form.age_public_key,
        'fingerprint': shown, 'poll_token_hash': digest(poll_token),
    })
    return {'enrollment_id': row['id'], 'poll_token': poll_token, 'fingerprint': shown,
            'approve_url': f"{ACCOUNT_URL}?enrollment={row['id']}#fridge"}


@router.post('/enroll/{enrollment_id}/poll')
def poll(enrollment_id: UUID,
         raw: bytes = Depends(raw_body), fridge: Store = Depends(store)):
    form = parsed(raw, Poll)
    enrollment = fridge.polled_enrollment(str(enrollment_id), digest(form.poll_token))
    if not enrollment:
        raise FridgeError(404, 'not_found')
    state = visible_state(enrollment)
    if state != 'approved' or enrollment['token_issued_at']:
        return {'state': state}
    node_token = NODE_TOKEN_PREFIX + secrets.token_urlsafe(32)
    if not fridge.issue_node_token(enrollment, digest(node_token)):
        return {'state': state}
    return {'state': state, 'node_id': enrollment['node_id'], 'node_token': node_token}


@router.get('/enrollments/{enrollment_id}')
def enrollment_view(enrollment_id: UUID, user=Depends(current_user), fridge: Store = Depends(store)):
    enrollment = fridge.enrollment(str(enrollment_id))
    if not enrollment or (enrollment['owner_user_id'] and enrollment['owner_user_id'] != str(user.id)):
        raise FridgeError(404, 'not_found')
    return {'enrollment_id': enrollment['id'], 'name': enrollment['name'], 'platform': enrollment['platform'],
            'fingerprint': enrollment['fingerprint'], 'state': visible_state(enrollment),
            'expires_at': enrollment['expires_at']}


@router.post('/enrollments/{enrollment_id}/approve')
def approve(enrollment_id: UUID, user=Depends(current_user_live), fridge: Store = Depends(store)):
    require_live_user(user)
    outcome = fridge.approve(str(enrollment_id), str(user.id))
    if outcome == 'approved':
        thaw_queued.ring(str(user.id))
        return {'state': 'approved'}
    raise FridgeError(*{'not_found': (404, 'not_found'), 'expired': (410, 'expired')}.get(outcome, (409, 'conflict')))


@router.post('/enrollments/{enrollment_id}/deny')
def deny(enrollment_id: UUID, user=Depends(current_user_live), fridge: Store = Depends(store)):
    require_live_user(user)
    if fridge.deny(str(enrollment_id)):
        return {'state': 'denied'}
    enrollment = fridge.enrollment(str(enrollment_id))
    if not enrollment:
        raise FridgeError(404, 'not_found')
    state = visible_state(enrollment)
    if state == 'denied':
        return {'state': 'denied'}
    raise FridgeError(410, 'expired') if state == 'expired' else FridgeError(409, 'conflict')


def node_view(node: dict) -> dict:
    return {'node_id': node['id'], 'name': node['name'], 'platform': node['platform'],
            'fingerprint': node['fingerprint'], 'has_drive': node['has_drive'],
            'approved_at': node['approved_at'], 'last_seen_at': node['last_seen_at'],
            'approved_by_node_id': node['approved_by_node_id'], 'approval_witness': node['approval_witness']}


@router.get('/nodes')
def my_nodes(user=Depends(current_user), fridge: Store = Depends(store)):
    return {'nodes': [node_view(node) for node in fridge.nodes(str(user.id))]}


@router.post('/nodes/{node_id}/revoke', status_code=204)
def revoke(node_id: UUID, user=Depends(current_user_live), fridge: Store = Depends(store)):
    require_live_user(user)
    if not fridge.revoke_node(str(user.id), str(node_id)):
        raise FridgeError(404, 'not_found')


@router.get('/node/me')
def node_me(node=Depends(current_node), fridge: Store = Depends(store)):
    nodes = fridge.nodes(node['owner_user_id'])
    return {
        'node_id': node['id'],
        'owner_drive_ready': any(peer['has_drive'] for peer in nodes),
        'peers': [{'node_id': peer['id'], 'name': peer['name'], 'age_public_key': peer['age_public_key'],
                   'has_drive': peer['has_drive'], 'last_seen_at': peer['last_seen_at']}
                  for peer in nodes if peer['id'] != node['id']],
    }


@router.post('/node/heartbeat')
def heartbeat(node=Depends(current_node),
              raw: bytes = Depends(raw_body), fridge: Store = Depends(store)):
    form = parsed(raw, Heartbeat)
    fridge.heartbeat(node['id'], form.has_drive, form.version)
    return {'server_time': datetime.now(timezone.utc).isoformat()}


@router.post('/node/handoffs', status_code=201)
def send_handoff(node=Depends(current_node),
                 raw: bytes = Depends(raw_body), fridge: Store = Depends(store)):
    form = parsed(raw, Handoff)
    if not node['has_drive']:
        raise FridgeError(403, 'forbidden')
    target = fridge.node(str(form.to_node_id))
    if (not target or target['revoked_at'] or target['owner_user_id'] != node['owner_user_id']
            or target['id'] == node['id']):
        raise FridgeError(404, 'not_found')
    if fridge.pending_handoffs(target['id']) >= MAX_PENDING_HANDOFFS:
        raise FridgeError(429, 'rate_limited')
    return {'handoff_id': fridge.create_handoff(node['owner_user_id'], node['id'], target['id'], form.sealed_payload)}


@router.get('/node/handoffs')
def receive_handoffs(node=Depends(current_node), fridge: Store = Depends(store)):
    return {'handoffs': [{'handoff_id': row['id'], 'from_node_id': row['from_node_id'],
                          'sealed_payload': row['sealed_payload']} for row in fridge.handoffs(node['id'])]}


@router.post('/node/handoffs/{handoff_id}/ack', status_code=204)
def ack_handoff(handoff_id: UUID, node=Depends(current_node), fridge: Store = Depends(store)):
    if not fridge.ack_handoff(node['id'], str(handoff_id)):
        raise FridgeError(404, 'not_found')


@router.post('/node/objects')
def report_object(node=Depends(current_node),
                  raw: bytes = Depends(raw_body), fridge: Store = Depends(store)):
    form = parsed(raw, ObjectReport)
    record = form.model_dump(by_alias=True, exclude={'replica'})
    outcome = fridge.report_object(node['owner_user_id'], record, form.replica.drive_account_label,
                                   form.replica.verified_sha256)
    if outcome == 'replica_mismatch':
        raise FridgeError(409, 'replica_mismatch')
    return {'durable': outcome == 'durable'}


@router.get('/node/objects')
def mirror(since: int = 0, node=Depends(current_node), fridge: Store = Depends(store)):
    if since < 0:
        raise FridgeError(422, 'invalid_request')
    rows = fridge.objects(node['owner_user_id'], since, MIRROR_PAGE)
    return {'objects': rows, 'next': rows[-1]['revision'] if rows else since}


@router.post('/node/tasks/claim')
async def claim(request: Request, wait_seconds: Annotated[int, Query(ge=0, le=MAX_CLAIM_WAIT_SECONDS)] = 0,
                node=Depends(current_node), fridge: Store = Depends(store)):
    form = parsed(await raw_body(request), Claim)
    kinds = sorted(set(form.kinds))
    lease_seconds = HELD_CLAIM_LEASE_SECONDS if wait_seconds else LEASE_SECONDS
    task = None
    loop = asyncio.get_running_loop()
    deadline = loop.time() + wait_seconds
    queued = asyncio.Event()
    with thaw_queued.listening(node['owner_user_id'], lambda: loop.call_soon_threadsafe(queued.set)):
        while not await request.is_disconnected():
            queued.clear()
            task = await in_fridge_thread(
                fridge.claim, node['id'], node['owner_user_id'], kinds, lease_seconds)
            if task:
                break
            try:
                await asyncio.wait_for(queued.wait(), deadline - loop.time())
            except TimeoutError:
                break
    if not task:
        return Response(status_code=204)
    if task['kind'] == 'thaw':
        metrics.thaw_clock.claimed(task['id'])
    return {'task_id': task['id'], 'kind': task['kind'], 'sha256': task['sha256'],
            'lease_until': task['lease_until'], 'params': task['params']}


def settled(outcome: dict) -> dict:
    if outcome['state'] == 'lease_lost':
        raise FridgeError(409, 'lease_lost')
    return outcome


@router.post('/node/tasks/{task_id}/heartbeat')
def task_heartbeat(task_id: UUID, beat: TaskBeat | None = None, node=Depends(current_node),
                   fridge: Store = Depends(store)):
    lease_seconds = beat.lease_seconds if beat else LEASE_SECONDS
    return settled(fridge.settle(str(task_id), node['id'], 'heartbeat', lease_seconds))


@router.post('/node/tasks/{task_id}/complete')
def task_complete(task_id: UUID, node=Depends(current_node),
                  raw: bytes = Depends(raw_body), fridge: Store = Depends(store)):
    form = parsed(raw, Complete)
    return settled(fridge.settle(str(task_id), node['id'], 'complete', LEASE_SECONDS, result=form.result))


@router.post('/node/tasks/{task_id}/fail')
def task_fail(task_id: UUID, node=Depends(current_node),
              raw: bytes = Depends(raw_body), fridge: Store = Depends(store)):
    form = parsed(raw, Fail)
    outcome = settled(fridge.settle(str(task_id), node['id'], 'fail', LEASE_SECONDS, code=form.code))
    if outcome['state'] == 'queued':
        thaw_queued.ring(node['owner_user_id'])
    return outcome


ItemId = Annotated[str, PathParam(pattern=r'^[0-9a-f]{32}$')]


def checked_member_path(value: str) -> str:
    if (len(value.encode()) > 1024 or value.startswith('/') or '\\' in value
            or any(ord(char) < 0x20 or ord(char) == 0x7f for char in value)
            or any(part in ('', '.', '..') for part in value.split('/'))):
        raise ValueError('member path must be a relative slash path')
    return value


class Member(Strict):
    path: MemberPath
    size: int = Field(ge=0, le=MAX_OBJECT_BYTES)
    sha256: Sha256
    content_type: ContentType

    @field_validator('path')
    @classmethod
    def relative(cls, value: str) -> str:
        return checked_member_path(value)


APP_SLUG_RE = re.compile(r'^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$')
AppSlug = Annotated[str, StringConstraints(min_length=1, max_length=30, pattern=r'^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$')]


class Publish(Strict):
    object_sha256: Sha256
    label: Label
    kind: Literal['media', 'site', 'game']
    entry: str = Field(max_length=1024)
    app: AppSlug | None = None
    share_like: UUID | None = None
    members: list[Member] = Field(min_length=1, max_length=MAX_MEMBERS)

    @model_validator(mode='after')
    def consistent(self) -> 'Publish':
        paths = {member.path for member in self.members}
        if len(paths) != len(self.members) or (self.entry and self.entry not in paths):
            raise ValueError('paths must be unique and the entry one of them')
        return self


class Warm(Strict):
    paths: list[MemberPath] = Field(min_length=1, max_length=MAX_WARM)

    @field_validator('paths')
    @classmethod
    def relative(cls, value: list[str]) -> list[str]:
        return [checked_member_path(path) for path in value]


MAX_GRANTS_PER_LIBRARY = 50
MAX_SHARE_CHANGE = 100


class GrantCreate(Strict):
    grantee: Annotated[str, StringConstraints(min_length=1, max_length=320)]
    expires_in_days: int | None = Field(default=None, ge=1, le=3650)


class MemberSearch(Strict):
    username: Annotated[str, StringConstraints(min_length=2, max_length=31)]


class PersonLookup(Strict):
    grantee: Annotated[str, StringConstraints(min_length=1, max_length=320)]


class ShareChange(Strict):
    grantee_user_id: UUID
    shared: bool
    library_ids: list[UUID] | None = Field(default=None, min_length=1, max_length=MAX_SHARE_CHANGE)

    @model_validator(mode='after')
    def sharing_names_libraries(self):
        if self.shared and self.library_ids is None:
            raise ValueError('sharing needs library_ids')
        return self


class NodeShare(Strict):
    username: Annotated[str, StringConstraints(min_length=2, max_length=31)]
    shared: bool
    things: list[Annotated[str, StringConstraints(min_length=1, max_length=64)]] = Field(default=[], max_length=50)
    everything: bool = False
    dry_run: bool = False

    @model_validator(mode='after')
    def names_something(self):
        if self.everything == bool(self.things) or (self.everything and self.shared):
            raise ValueError('name things, or everything when unsharing')
        return self


class Settings(Strict):
    auto_approve_tailnet: bool | None = None
    cache_ttl_hours: int | None = Field(default=None, ge=1, le=720)


class NodeApproval(Strict):
    age_public_key: AgePublicKey
    witness: Literal['tailnet_owner']


@lru_cache(maxsize=1)
def env_cache_config() -> CacheConfig:
    return cache.config_from_env()


def app_cache_config(app) -> CacheConfig:
    return getattr(app.state, 'fridge_cache', None) or env_cache_config()


def cache_config(request: Request) -> CacheConfig:
    return app_cache_config(request.app)


_last_sweep = [float('-inf')]
_hot_cache_lock = threading.Lock()
_hot_content_cache: dict[tuple[int, str, str, str], tuple[float, dict, dict, str]] = {}
_hot_sidecar_cache: dict[tuple[int, str, str, str], tuple[float, str, str]] = {}
_upload_hash_lock = threading.Lock()
_upload_hashes: dict[tuple[str, str], tuple[int, object]] = {}


def _fridge_scope_key(fridge: Store) -> int:
    return id(getattr(fridge, 'client', fridge))


def _etag_matches(request: Request, etag: str) -> bool:
    header = request.headers.get('if-none-match', '')
    if not header:
        return False
    target = etag.removeprefix('W/')
    return any(
        tag == '*' or tag.removeprefix('W/') == target
        for tag in (part.strip() for part in header.split(','))
        if tag
    )


def _hot_cache_get(fridge: Store, viewer_user_id: str, library_id: str,
                   member_path: str) -> tuple[dict, dict, str] | None:
    key = (_fridge_scope_key(fridge), viewer_user_id, library_id, member_path)
    moment = time.monotonic()
    with _hot_cache_lock:
        hit = _hot_content_cache.get(key)
        if hit is None:
            return None
        expires_at, entry, member, item_id = hit
        if expires_at <= moment:
            _hot_content_cache.pop(key, None)
            return None
        return entry, member, item_id


def _hot_cache_put(fridge: Store, viewer_user_id: str, library_id: str,
                   member_path: str, entry: dict, member: dict, item_id: str) -> None:
    if entry.get('shared'):
        return
    key = (_fridge_scope_key(fridge), viewer_user_id, library_id, member_path)
    expires_at = time.monotonic() + HOT_CONTENT_CACHE_TTL_S
    with _hot_cache_lock:
        if len(_hot_content_cache) >= HOT_CONTENT_CACHE_MAX and key not in _hot_content_cache:
            moment = time.monotonic()
            stale = [k for k, v in _hot_content_cache.items() if v[0] <= moment]
            for k in stale:
                _hot_content_cache.pop(k, None)
            if len(_hot_content_cache) >= HOT_CONTENT_CACHE_MAX:
                _hot_content_cache.pop(next(iter(_hot_content_cache)), None)
        _hot_content_cache[key] = (expires_at, entry, member, item_id)


def _hot_sidecar_get(fridge: Store, library_id: str, member_path: str,
                     item_id: str, expected_sha256: str) -> str | None:
    key = (_fridge_scope_key(fridge), library_id, member_path, item_id)
    moment = time.monotonic()
    with _hot_cache_lock:
        hit = _hot_sidecar_cache.get(key)
        if hit is None:
            return None
        expires_at, sha256, text = hit
        if expires_at <= moment or sha256 != expected_sha256:
            _hot_sidecar_cache.pop(key, None)
            return None
        return text


def _hot_sidecar_put(fridge: Store, library_id: str, member_path: str,
                     item_id: str, entry: dict, sha256: str, text: str) -> None:
    if entry.get('shared'):
        return
    key = (_fridge_scope_key(fridge), library_id, member_path, item_id)
    expires_at = time.monotonic() + HOT_SIDECAR_CACHE_TTL_S
    with _hot_cache_lock:
        if len(_hot_sidecar_cache) >= HOT_SIDECAR_CACHE_MAX and key not in _hot_sidecar_cache:
            moment = time.monotonic()
            stale = [k for k, v in _hot_sidecar_cache.items() if v[0] <= moment]
            for k in stale:
                _hot_sidecar_cache.pop(k, None)
            if len(_hot_sidecar_cache) >= HOT_SIDECAR_CACHE_MAX:
                _hot_sidecar_cache.pop(next(iter(_hot_sidecar_cache)), None)
        _hot_sidecar_cache[key] = (expires_at, sha256, text)


def _hot_cache_drop_items(item_ids: list[str]) -> None:
    if not item_ids:
        return
    drop = set(item_ids)
    with _hot_cache_lock:
        for key in [k for k, v in _hot_content_cache.items() if v[3] in drop]:
            _hot_content_cache.pop(key, None)
        for key in [k for k in _hot_sidecar_cache if k[3] in drop]:
            _hot_sidecar_cache.pop(key, None)


def _hot_cache_drop_library(library_id: str) -> None:
    with _hot_cache_lock:
        for key in [k for k in _hot_content_cache if k[2] == library_id]:
            _hot_content_cache.pop(key, None)
        for key in [k for k in _hot_sidecar_cache if k[1] == library_id]:
            _hot_sidecar_cache.pop(key, None)


def _checkout_upload_hasher(item_id: str, task_id: str, start: int):
    key = (item_id, task_id)
    with _upload_hash_lock:
        saved = _upload_hashes.pop(key, None)
    if start == 0:
        return hashlib.sha256()
    if saved is not None and saved[0] == start:
        return saved[1]
    return None


def _save_upload_hasher(item_id: str, task_id: str, offset: int, hasher) -> None:
    if hasher is None:
        return
    key = (item_id, task_id)
    with _upload_hash_lock:
        if len(_upload_hashes) >= UPLOAD_HASH_CACHE_MAX and key not in _upload_hashes:
            _upload_hashes.pop(next(iter(_upload_hashes)), None)
        _upload_hashes[key] = (offset, hasher)


def _drop_upload_hasher(item_id: str, task_id: str | None = None) -> None:
    with _upload_hash_lock:
        if task_id is not None:
            _upload_hashes.pop((item_id, task_id), None)
        else:
            for key in [k for k in _upload_hashes if k[0] == item_id]:
                _upload_hashes.pop(key, None)


def maybe_sweep(fridge: Store, config: CacheConfig) -> None:
    moment = time.monotonic()
    if moment - _last_sweep[0] < SWEEP_SECONDS:
        return
    _last_sweep[0] = moment
    swept = fridge.sweep()
    cache.remove(config, swept)
    _hot_cache_drop_items(swept)


def reconcile_cache(app) -> None:
    config = app_cache_config(app)
    fridge = Store(app.state.fridge_supabase)
    filling, hot = cache.reconcile(config, fridge.live_items)
    fridge.reset_items(filling, hot)
    cache.remove(config, fridge.sweep())


def record_usage(
    fridge: Store,
    owner_user_id: str,
    app: str | None,
    endpoint: str,
    library_label: str | None,
    **counters: int,
) -> None:
    if not library_label:
        return
    recorder = getattr(fridge, 'record_usage', None)
    if not callable(recorder):
        return
    try:
        recorder(owner_user_id, app or 'direct', endpoint, library_label, **counters)
    except Exception:
        logger.warning('fridge usage metric write failed', exc_info=True)


def open_members(
    fridge: Store,
    config: CacheConfig,
    owner_user_id: str,
    library_id: str,
    paths: list[str],
    *,
    endpoint: str | None = None,
    app: str | None = None,
    library_label: str | None = None,
    defer_metrics: dict[str, int] | None = None,
) -> list[dict]:
    before_states: dict[str, str] = {}
    need_before = bool(
        (endpoint and library_label or defer_metrics is not None)
        and paths
        and not getattr(fridge, 'open_items_returns_prior_state', False)
    )
    if need_before:
        try:
            before_states = {
                row['path']: row['state']
                for row in fridge.items_between(library_id, min(paths), max(paths))
            }
        except Exception:
            before_states = {}
    answer = fridge.open_items(owner_user_id, library_id, paths, [cache.item_id(library_id, path) for path in paths],
                               config.max_bytes, config.max_item_bytes)
    evicted = answer['evicted']
    cache.remove(config, evicted)
    _hot_cache_drop_items(evicted)
    items = answer['items']
    if any(item['state'] == 'queued' for item in items):
        thaw_queued.ring(owner_user_id)
    if (endpoint and library_label) or defer_metrics is not None:
        hot_hits = 0
        cold_thaws = 0
        for item in items:
            prev = item['prior_state'] if 'prior_state' in item else before_states.get(item['path'])
            if item['state'] == 'hot':
                hot_hits += 1
            elif item['state'] == 'queued' and prev not in ('queued', 'filling'):
                cold_thaws += 1
        if defer_metrics is not None:
            defer_metrics['hot_hits'] = defer_metrics.get('hot_hits', 0) + hot_hits
            defer_metrics['cold_thaws'] = defer_metrics.get('cold_thaws', 0) + cold_thaws
            defer_metrics['evictions'] = defer_metrics.get('evictions', 0) + len(evicted)
        elif endpoint and library_label:
            record_usage(
                fridge,
                owner_user_id,
                app,
                endpoint,
                library_label,
                hot_hits=hot_hits,
                cold_thaws=cold_thaws,
                evictions=len(evicted),
            )
    return items


def app_caller_scope(request: Request) -> tuple[str | None, str | None]:
    callers = request.headers.getlist('x-commons-apps-caller')
    if not callers:
        return None, None
    secret = os.environ.get('APPS_MANAGER_CALLER_SECRET', '')
    if not secret or len(callers) != 1 or not hmac.compare_digest(callers[0].encode(), secret.encode()):
        raise FridgeError(403, 'forbidden')
    slugs = request.headers.getlist('x-commons-app-slug')
    origins = request.headers.getlist('x-commons-app-origin')
    if len(slugs) != 1 or len(slugs[0]) > 30 or not APP_SLUG_RE.fullmatch(slugs[0]):
        raise FridgeError(422, 'invalid_request')
    if len(origins) != 1 or not cache.valid_origin(origins[0]):
        raise FridgeError(422, 'invalid_request')
    return slugs[0], origins[0]


def library_reader(request: Request, credentials: HTTPAuthorizationCredentials | None = Depends(bearer)):
    """Whoever reads a library: signed in on the site, or in an app the Apps manager relays for."""
    app_slug, _ = app_caller_scope(request)
    return verified_apps_user(request, credentials) if app_slug is not None else current_user(request, credentials)


def owned_library(fridge: Store, owner_user_id: str, library_id: UUID, required_app: str | None = None) -> dict:
    entry = fridge.library_entry(owner_user_id, str(library_id))
    if not entry or (required_app is not None and entry.get('app') != required_app):
        raise FridgeError(404, 'not_found')
    return entry


def readable_library(fridge: Store, viewer_user_id: str, library_id: UUID | str, required_app: str | None = None) -> dict:
    lookup = getattr(fridge, 'accessible_library', None)
    entry = lookup(viewer_user_id, str(library_id)) if lookup else fridge.library_entry(viewer_user_id, str(library_id))
    if not entry or (required_app is not None and entry.get('app') != required_app):
        raise FridgeError(404, 'not_found')
    return entry


def library_view(entry: dict) -> dict:
    view = {'library_id': entry['id'], 'label': entry['label'], 'kind': entry['kind'], 'entry': entry['entry'],
            'app': entry.get('app'), 'member_count': entry['member_count'], 'bytes': entry['bytes'],
            'published_at': entry['published_at'], 'shared': bool(entry.get('shared', False))}
    if entry.get('shared'):
        if entry.get('owner_name'):
            view['owner_name'] = entry['owner_name']
        if entry.get('grant_expires_at'):
            view['grant_expires_at'] = entry['grant_expires_at']
    return view


def grant_view(row: dict) -> dict:
    return {
        'grant_id': row['id'],
        'library_id': row['library_id'],
        'grantee_user_id': row['grantee_user_id'],
        'grantee_name': row.get('grantee_name'),
        'expires_at': row.get('expires_at'),
        'created_at': row['created_at'],
    }


def item_view(item: dict) -> dict:
    return {'item_id': item['item_id'], 'library_id': item['library_id'], 'path': item['path'], 'size': item['size'],
            'state': item['state'], 'pinned': item['pinned'], 'last_access_at': item['last_access_at'],
            'expires_at': item['expires_at']}


@router.post('/node/enrollments/{enrollment_id}/approve')
def node_approve(enrollment_id: UUID, node=Depends(current_node),
                 raw: bytes = Depends(raw_body), fridge: Store = Depends(store)):
    form = parsed(raw, NodeApproval)
    outcome = fridge.node_approve(str(enrollment_id), node['id'], form.age_public_key, form.witness)
    if outcome == 'approved':
        thaw_queued.ring(node['owner_user_id'])
        return {'state': 'approved'}
    raise FridgeError(*{'not_found': (404, 'not_found'), 'expired': (410, 'expired'), 'forbidden': (403, 'forbidden'),
                        'key_mismatch': (403, 'forbidden')}.get(outcome, (409, 'conflict')))


@router.get('/settings')
def get_settings(user=Depends(current_user), fridge: Store = Depends(store)):
    return fridge.settings(str(user.id))


@router.put('/settings')
def put_settings(user=Depends(current_user),
                 raw: bytes = Depends(raw_body), fridge: Store = Depends(store)):
    form = parsed(raw, Settings)
    saved = fridge.save_settings(str(user.id), form.model_dump(exclude_none=True))
    return {'auto_approve_tailnet': saved['auto_approve_tailnet'], 'cache_ttl_hours': saved['cache_ttl_hours']}


def share_like(fridge: Store, owner_id: str, source_id: str, library_id: str, node_id: str) -> None:
    held = {row['grantee_user_id'] for row in fridge.library_grants(owner_id, library_id)}
    for row in fridge.library_grants(owner_id, source_id):
        if row['grantee_user_id'] not in held:
            fridge.grant_library(owner_id, library_id, row['grantee_user_id'], row['expires_at'], node_id)


OPENS_EVERYTHING = 'This is a test account that opens everything you have. Turn that off in Test accounts for sharing to matter.'


def names_open(rows: list[shares.Thing], held: set[str]) -> list[str]:
    return [row.name for row in rows if held.issuperset(row.newest)]


@router.get('/node/shares')
def node_shares(node=Depends(current_node), fridge: Store = Depends(store)):
    owner_id = node['owner_user_id']
    rows = shares.things(fridge.owned_library(owner_id))
    people = fridge.share_people(owner_id)
    grants = fridge.owner_grants(owner_id)
    held = {person['user_id']: {row['library_id'] for row in grants if row['grantee_user_id'] == person['user_id']}
            for person in people}
    readers = fridge.readers_of_everything(owner_id)
    named = {library_id: row.name for row in rows for library_id in row.all}
    who = {person['user_id']: person['username'] for person in people}
    machines = {machine['id']: machine['name'] for machine in fridge.nodes(owner_id)}
    history = fridge.share_history(owner_id)
    others = [event['grantee_user_id'] for event in history if event['grantee_user_id'] not in who]
    who |= fridge.usernames(others) if others else {}
    return {
        'people': [{'username': person['username'], 'name': person['name'], 'until': person['until'],
                    'opens_everything': person['user_id'] in readers,
                    'can_open': names_open(rows, held[person['user_id']])} for person in people],
        'things': [{'name': row.name, 'title': row.title, 'group': row.group, 'shareable': not row.own_copy,
                    **({'note': row.note} if row.note else {})} for row in rows],
        'recent': [{'at': event['at'], 'username': who.get(event['grantee_user_id']), 'shared': event['shared'],
                    'thing': named.get(event['library_id']), 'machine': machines.get(event['node_id'])} for event in history],
    }


@router.put('/node/shares')
def change_node_shares(node=Depends(current_node), raw: bytes = Depends(raw_body), fridge: Store = Depends(store)):
    form = parsed(raw, NodeShare)
    owner_id, username = node['owner_user_id'], form.username.removeprefix('@').lower()
    person = next((entry for entry in fridge.share_people(owner_id) if entry['username'] == username), None)
    if person is None:
        raise FridgeError(403, 'person_not_added')
    rows = shares.things(fridge.owned_library(owner_id))
    try:
        picked = rows if form.everything else shares.pick(rows, form.things, form.shared)
    except shares.UnknownThing:
        raise FridgeError(404, 'unknown_thing') from None
    except shares.OwnCopyOnly:
        raise FridgeError(409, 'own_copy_only') from None
    grantee_id = person['user_id']
    grants = fridge.owner_grants(owner_id)
    held = {row['library_id'] for row in grants if row['grantee_user_id'] == grantee_id}
    ids = [library_id for row in picked for library_id in (row.newest if form.shared else row.all)
           if (library_id in held) != form.shared]
    if form.shared:
        crowd = Counter(row['library_id'] for row in grants)
        if any(crowd[library_id] >= MAX_GRANTS_PER_LIBRARY for library_id in ids):
            raise FridgeError(429, 'rate_limited')
    if ids and not form.dry_run:
        ids = fridge.node_share(owner_id, node['id'], grantee_id, ids, form.shared)
    after = held | set(ids) if form.shared else held - set(ids)
    opens_everything = grantee_id in fridge.readers_of_everything(owner_id)
    changed = [row for row in picked if not set(ids).isdisjoint(row.all)]
    return {
        'username': person['username'], 'name': person['name'], 'shared': form.shared, 'dry_run': form.dry_run,
        'changed': [row.name for row in changed], 'unchanged': [row.name for row in picked if row not in changed],
        'can_open': names_open(rows, after), 'until': person['until'],
        'opens_everything': opens_everything,
        'notes': sorted({row.note for row in changed if form.shared and row.note}
                        | ({OPENS_EVERYTHING} if opens_everything else set())),
    }


@router.post('/node/library')
def publish(request: Request, node=Depends(current_node),
            raw: bytes = Depends(library_body), fridge: Store = Depends(store)):
    form = parsed(raw, Publish)
    owner_id = node['owner_user_id']
    if form.share_like and owned_library(fridge, owner_id, form.share_like).get('app') != form.app:
        raise FridgeError(422, 'invalid_request')
    outcome = fridge.publish(owner_id, form.object_sha256, form.label, form.kind, form.entry,
                             [member.model_dump() for member in form.members], form.app)
    if outcome == 'not_found':
        raise FridgeError(404, 'not_found')
    if outcome == 'invalid_request':
        raise FridgeError(422, 'invalid_request')
    if form.share_like:
        share_like(fridge, owner_id, str(form.share_like), outcome, node['id'])
    return {'library_id': outcome}


@router.delete('/node/library/{library_id}', status_code=204)
def unpublish(library_id: UUID, request: Request, node=Depends(current_node), fridge: Store = Depends(store)):
    items = fridge.unpublish(node['owner_user_id'], str(library_id))
    if items is None:
        raise FridgeError(404, 'not_found')
    cache.remove(cache_config(request), items)
    _hot_cache_drop_library(str(library_id))
    _hot_cache_drop_items(items)


@router.get('/library')
def library(request: Request, app: Annotated[AppSlug | None, Query()] = None,
            user=Depends(library_reader), fridge: Store = Depends(store)):
    app_slug, _ = app_caller_scope(request)
    scope = app_slug if app_slug is not None else app
    return {'items': [library_view(entry) for entry in fridge.library(str(user.id), scope)]}


@router.get('/library/{library_id}/members')
def library_members(library_id: UUID, request: Request, cursor: Annotated[str | None, Query(max_length=1024)] = None,
                    user=Depends(library_reader), fridge: Store = Depends(store)):
    app_slug, _ = app_caller_scope(request)
    readable_library(fridge, str(user.id), library_id, app_slug)
    page = fridge.members(str(library_id), cursor, MEMBER_PAGE)
    items = {item['path']: item for item in fridge.items_between(str(library_id), page[0]['path'], page[-1]['path'])} if page else {}
    return {
        'members': [{'path': member['path'], 'size': member['size'], 'content_type': member['content_type'],
                     'state': items[member['path']]['state'] if member['path'] in items else 'cold',
                     'bytes_ready': items[member['path']]['bytes_ready'] if member['path'] in items else 0,
                     'pinned': bool(items.get(member['path'], {}).get('pinned'))} for member in page],
        'next': page[-1]['path'] if len(page) == MEMBER_PAGE else None,
    }


@router.get('/library/{library_id}/sidecar')
def library_sidecar(
    library_id: UUID,
    request: Request,
    path: Annotated[str, Query(min_length=1, max_length=1024)],
    user=Depends(current_user),
    fridge: Store = Depends(store),
):
    try:
        clean_path = checked_member_path(path)
    except ValueError:
        raise FridgeError(422, 'invalid_request') from None
    if clean_path not in ('vod.json', 'screening.json', 'catalog.json') and not clean_path.lower().endswith('.vtt'):
        raise FridgeError(422, 'invalid_request')
    size_limit = MAX_CATALOG_SIDECAR_BYTES if clean_path in ('screening.json', 'catalog.json') else MAX_SIDECAR_BYTES
    app_slug, _ = app_caller_scope(request)
    entry = readable_library(fridge, str(user.id), library_id, app_slug)
    member = fridge.member(str(library_id), clean_path)
    if not member:
        raise FridgeError(404, 'not_found')
    if member['size'] > size_limit:
        raise FridgeError(413, 'too_large')
    etag = f'"{member["sha256"]}"'
    sidecar_headers = {**SIDECAR_HEADERS, 'ETag': etag}
    if _etag_matches(request, etag):
        return Response(status_code=304, headers=sidecar_headers)
    config = cache_config(request)
    library_owner_id = entry.get('owner_user_id') or str(user.id)
    app_name = entry.get('app') or app_slug or 'direct'
    item_id = cache.item_id(str(library_id), clean_path)
    disk_path = config.item_path(item_id)
    if not entry.get('shared'):
        cached_text = _hot_sidecar_get(fridge, str(library_id), clean_path, item_id, member['sha256'])
        if cached_text is not None:
            still_present = member['size'] == 0
            if not still_present:
                try:
                    still_present = disk_path.stat().st_size == member['size']
                except OSError:
                    still_present = False
            if still_present:
                record_usage(
                    fridge,
                    library_owner_id,
                    app_name,
                    'fridge_content',
                    entry['label'],
                    hot_hits=1,
                    **({'bytes_served': member['size']} if member['size'] else {}),
                )
                return JSONResponse({'path': clean_path, 'text': cached_text}, headers=sidecar_headers)
            _hot_cache_drop_items([item_id])
    maybe_sweep(fridge, config)
    usage_counts: dict[str, int] = {}

    def flush_usage() -> None:
        if usage_counts:
            record_usage(fridge, library_owner_id, app_name, 'fridge_content', entry['label'], **usage_counts)

    opened_items = open_members(
        fridge,
        config,
        library_owner_id,
        str(library_id),
        [clean_path],
        endpoint='fridge_content',
        app=app_name,
        library_label=entry['label'],
        defer_metrics=usage_counts,
    )
    is_hot = bool(opened_items and opened_items[0].get('state') == 'hot')
    if member['size'] == 0:
        raw = b''
    elif not is_hot:
        flush_usage()
        raise thawing()
    else:
        try:
            if disk_path.stat().st_size > size_limit:
                flush_usage()
                raise FridgeError(413, 'too_large')
            raw = disk_path.read_bytes()
        except FileNotFoundError:
            flush_usage()
            raise thawing() from None
        if len(raw) > size_limit:
            flush_usage()
            raise FridgeError(413, 'too_large')
    try:
        text = raw.decode('utf-8')
    except UnicodeDecodeError:
        flush_usage()
        raise FridgeError(422, 'invalid_request') from None
    _hot_sidecar_put(fridge, str(library_id), clean_path, item_id, entry, member['sha256'], text)
    if usage_counts or raw:
        record_usage(
            fridge,
            library_owner_id,
            app_name,
            'fridge_content',
            entry['label'],
            **usage_counts,
            **({'bytes_served': len(raw)} if raw else {}),
        )
    return JSONResponse({'path': clean_path, 'text': text}, headers=sidecar_headers)


@router.get('/library/{library_id}/grants')
def list_library_grants(library_id: UUID, request: Request, user=Depends(current_user), fridge: Store = Depends(store)):
    if app_caller_scope(request)[0] is not None:
        raise FridgeError(403, 'forbidden')
    owned_library(fridge, str(user.id), library_id)
    return {'grants': [grant_view(row) for row in fridge.library_grants(str(user.id), str(library_id))]}


@router.post('/library/{library_id}/grants', status_code=201)
def create_library_grant(library_id: UUID, request: Request, user=Depends(current_user_live),
                         raw: bytes = Depends(raw_body), fridge: Store = Depends(store)):
    require_live_user(user)
    if app_caller_scope(request)[0] is not None:
        raise FridgeError(403, 'forbidden')
    owned_library(fridge, str(user.id), library_id)
    form = parsed(raw, GrantCreate)
    if not grant_lookup_allowed(str(user.id)):
        raise FridgeError(429, 'rate_limited')
    grantee_user_id = fridge.find_member(form.grantee)
    if not grantee_user_id:
        raise FridgeError(404, 'not_found')
    if grantee_user_id == str(user.id):
        raise FridgeError(422, 'invalid_request')
    existing = fridge.library_grants(str(user.id), str(library_id))
    already = any(row['grantee_user_id'] == grantee_user_id for row in existing)
    if not already and len(existing) >= MAX_GRANTS_PER_LIBRARY:
        raise FridgeError(429, 'rate_limited')
    expires_at = (
        datetime.fromtimestamp(int(time.time()) + form.expires_in_days * 86400, timezone.utc).isoformat()
        if form.expires_in_days is not None else None
    )
    row = fridge.grant_library(str(user.id), str(library_id), grantee_user_id, expires_at)
    return grant_view(row)


@router.delete('/library/{library_id}/grants/{grant_id}', status_code=204)
def delete_library_grant(library_id: UUID, grant_id: UUID, request: Request,
                         user=Depends(current_user_live), fridge: Store = Depends(store)):
    require_live_user(user)
    if app_caller_scope(request)[0] is not None:
        raise FridgeError(403, 'forbidden')
    owned_library(fridge, str(user.id), library_id)
    if not fridge.revoke_library_grant(str(user.id), str(library_id), str(grant_id)):
        raise FridgeError(404, 'not_found')


def refuse_app_callers(request: Request) -> None:
    if app_caller_scope(request)[0] is not None:
        raise FridgeError(403, 'forbidden')


def looked_up_member(fridge: Store, user_id: str, identifier: str) -> str:
    if not grant_lookup_allowed(user_id):
        raise FridgeError(429, 'rate_limited')
    member_id = fridge.find_member(identifier)
    if not member_id:
        raise FridgeError(404, 'not_found')
    if member_id == user_id:
        raise FridgeError(422, 'invalid_request')
    return member_id


@router.get('/grants')
def list_owner_grants(request: Request, user=Depends(current_user), fridge: Store = Depends(store)):
    refuse_app_callers(request)
    return {'grants': [grant_view(row) for row in fridge.owner_grants(str(user.id))]}


@router.post('/grants/person')
def find_grantee(request: Request, user=Depends(current_user_live),
                 raw: bytes = Depends(raw_body), fridge: Store = Depends(store)):
    require_live_user(user)
    refuse_app_callers(request)
    member_id = looked_up_member(fridge, str(user.id), parsed(raw, PersonLookup).grantee)
    return {'grantee_user_id': member_id, 'grantee_name': fridge.display_names([member_id]).get(member_id)}


@router.post('/grants/search')
def search_grantees(request: Request, user=Depends(current_user_live),
                    raw: bytes = Depends(raw_body), fridge: Store = Depends(store)):
    require_live_user(user)
    refuse_app_callers(request)
    form = parsed(raw, MemberSearch)
    if not member_search_allowed(str(user.id)):
        raise FridgeError(429, 'rate_limited')
    return {'people': fridge.search_members(form.username, str(user.id))}


@router.put('/grants')
def change_grants(request: Request, user=Depends(current_user_live),
                  raw: bytes = Depends(raw_body), fridge: Store = Depends(store)):
    require_live_user(user)
    refuse_app_callers(request)
    form = parsed(raw, ShareChange)
    owner_id, grantee_id = str(user.id), str(form.grantee_user_id)
    library_ids = None if form.library_ids is None else list(dict.fromkeys(map(str, form.library_ids)))
    if form.shared:
        owned = {row['id'] for row in fridge.owned_library(owner_id)}
        if not owned.issuperset(library_ids):
            raise FridgeError(404, 'not_found')
        grants = fridge.owner_grants(owner_id)
        if not any(row['grantee_user_id'] == grantee_id for row in grants):
            looked_up_member(fridge, owner_id, grantee_id)
        others = Counter(row['library_id'] for row in grants if row['grantee_user_id'] != grantee_id)
        if any(others[library_id] >= MAX_GRANTS_PER_LIBRARY for library_id in library_ids):
            raise FridgeError(429, 'rate_limited')
        fridge.share_libraries(owner_id, library_ids, grantee_id)
    else:
        fridge.unshare_libraries(owner_id, library_ids, grantee_id)
    return {'grants': [grant_view(row) for row in fridge.owner_grants(owner_id)]}


@router.post('/library/{library_id}/ticket')
def ticket(library_id: UUID, request: Request, user=Depends(library_reader), fridge: Store = Depends(store)):
    config = cache_config(request)
    if config.ticket_secret is None:
        raise FridgeError(503, 'unavailable')
    app_slug, app_origin = app_caller_scope(request)
    readable_library(fridge, str(user.id), library_id, app_slug)
    return library_ticket(request, config, str(user.id), str(library_id), app_origin)


def library_ticket(request: Request, config: CacheConfig, viewer_user_id: str, library_id: str,
                   origin: str | None = None) -> dict:
    expires_at = int(time.time()) + cache.TICKET_SECONDS
    minted = cache.mint_ticket(config.ticket_secret, viewer_user_id, library_id, expires_at, origin=origin)
    base = config.content_origin or str(request.base_url).rstrip('/')
    return {'base_url': f'{base}/fridge/c/{minted}/',
            'expires_at': datetime.fromtimestamp(expires_at, timezone.utc).isoformat(),
            'content_origin_isolated': config.content_origin is not None}


@router.post('/library/{library_id}/warm')
def warm(library_id: UUID, request: Request, user=Depends(library_reader),
         raw: bytes = Depends(raw_body), fridge: Store = Depends(store)):
    form = parsed(raw, Warm)
    config = cache_config(request)
    app_slug, _ = app_caller_scope(request)
    entry = readable_library(fridge, str(user.id), library_id, app_slug)
    library_owner_id = entry.get('owner_user_id') or str(user.id)
    opened = open_members(
        fridge,
        config,
        library_owner_id,
        str(library_id),
        list(dict.fromkeys(form.paths)),
        endpoint='fridge_warm',
        app=entry.get('app') or app_slug or 'direct',
        library_label=entry['label'],
    )
    line = thaw_line(fridge, library_owner_id) if any(item['state'] in ('queued', 'filling') for item in opened) else {}
    return {'items': [warm_view(item, line) for item in opened]}


def thaw_line(fridge: Store, owner_user_id: str) -> dict[str, int]:
    """Each unfinished thaw's place in the owner's line: 0 while a computer works on it, 1 when it is next."""
    unfinished = getattr(fridge, 'unfinished_thaws', None)
    if not callable(unfinished):
        return {}
    try:
        thaws = unfinished(owner_user_id)
    except Exception:
        logger.warning('fridge thaw line lookup failed', exc_info=True)
        return {}
    line: dict[str, int] = {}
    waiting = 0
    for thaw in thaws:
        waiting += thaw['state'] == 'queued'
        line[thaw['item_id']] = waiting if thaw['state'] == 'queued' else 0
    return line


def warm_view(item: dict, line: dict[str, int]) -> dict:
    view = {'path': item['path'], 'state': item['state'], 'bytes_ready': item.get('bytes_ready', 0), 'size': item.get('size')}
    if item['state'] in ('queued', 'filling') and item['item_id'] in line:
        view['queue_position'] = line[item['item_id']]
    return view


@router.get('/metrics')
def usage_metrics(
    request: Request,
    days: Annotated[int, Query(ge=1, le=365)] = 30,
    user=Depends(current_user),
    fridge: Store = Depends(store),
):
    config = cache_config(request)
    uid = str(user.id)
    maybe_sweep(fridge, config)
    return metrics.compute_metrics(
        fridge.usage_daily(uid, days),
        libraries=[lib for lib in fridge.library(uid) if not lib.get('shared')],
        objects_summary=fridge.objects_summary(uid),
        cache_usage=fridge.cache_usage(uid) or {},
        cap_bytes=config.max_bytes,
        days=days,
        thaw_phases=metrics.thaw_clock.summary(uid),
    )


@router.get('/cache')
def cache_view(request: Request, user=Depends(current_user), fridge: Store = Depends(store)):
    config = cache_config(request)
    maybe_sweep(fridge, config)
    usage = fridge.cache_usage(str(user.id))
    return {'used_bytes': usage['used_bytes'], 'reserved_bytes': usage['reserved_bytes'], 'cap_bytes': config.max_bytes,
            'pinned_bytes': usage['pinned_bytes'],
            'small_hot_bytes': usage.get('small_hot_bytes', 0), 'bulk_bytes': usage.get('bulk_bytes', 0),
            'items': [item_view(item) for item in fridge.cache_items(str(user.id), CACHE_LIST)]}


@router.post('/cache/{item_id}/pin')
def pin(item_id: ItemId, request: Request, user=Depends(current_user), fridge: Store = Depends(store)):
    outcome = fridge.pin(str(user.id), item_id, cache_config(request).pin_cap)
    if outcome == 'not_found':
        raise FridgeError(404, 'not_found')
    if outcome == 'pin_limit':
        raise FridgeError(507, 'pin_limit')
    return {'pinned': True}


@router.post('/cache/{item_id}/unpin')
def unpin(item_id: ItemId, user=Depends(current_user), fridge: Store = Depends(store)):
    if not fridge.unpin(str(user.id), item_id):
        raise FridgeError(404, 'not_found')
    return {'pinned': False}


@router.delete('/cache/{item_id}', status_code=204)
def evict(item_id: ItemId, request: Request, user=Depends(current_user), fridge: Store = Depends(store)):
    if not fridge.evict(str(user.id), item_id):
        raise FridgeError(404, 'not_found')
    cache.remove(cache_config(request), [item_id])
    _hot_cache_drop_items([item_id])
    _drop_upload_hasher(item_id)


def chunk_range(header: str | None, size: int) -> tuple[int, int]:
    match = re.fullmatch(r'bytes (\d+)-(\d+)/(\d+)', (header or '').strip())
    if not match:
        raise FridgeError(422, 'invalid_request')
    start, last, total = (int(group) for group in match.groups())
    if total != size or last < start or last >= size:
        raise FridgeError(422, 'invalid_request')
    if last - start + 1 > MAX_CHUNK:
        raise FridgeError(413, 'too_large')
    return start, last


def open_at(path, start: int):
    path.parent.mkdir(parents=True, exist_ok=True)
    handle = path.open('r+b' if path.exists() else 'wb')
    handle.seek(start)
    return handle


def close_at(handle) -> None:
    handle.truncate()
    handle.flush()
    handle.close()


@router.put('/node/cache/{item_id}')
async def upload(item_id: ItemId, request: Request, node=Depends(current_node), fridge: Store = Depends(store)):
    config = cache_config(request)
    item, start, last = await in_fridge_thread(
        admit_chunk, fridge, config, node, item_id, request.headers.get('content-range'))
    path = config.item_path(item_id)
    length = last - start + 1
    received = 0
    hasher = _checkout_upload_hasher(item_id, item['task_id'], start)
    handle = await in_fridge_thread(open_at, path, start)
    try:
        async for chunk in request.stream():
            if not received and chunk:
                metrics.thaw_clock.first_byte(item['task_id'])
            received += len(chunk)
            if received > length:
                break
            if hasher is not None:
                hasher.update(chunk)
            await in_fridge_thread(handle.write, chunk)
    except Exception:
        _drop_upload_hasher(item_id, item['task_id'])
        raise
    finally:
        await in_fridge_thread(close_at, handle)
    if received != length:
        _drop_upload_hasher(item_id, item['task_id'])
        raise FridgeError(422, 'invalid_request')
    return await in_fridge_thread(accept_chunk, fridge, config, node, item, start, last + 1, hasher)


def admit_chunk(fridge: Store, config: CacheConfig, node: dict, item_id: str,
                content_range: str | None) -> tuple[dict, int, int]:
    item = fridge.item(item_id)
    if not item or item['owner_user_id'] != node['owner_user_id']:
        raise FridgeError(404, 'not_found')
    if not item['task_id'] or not fridge.task_lease(item['task_id'], node['id']):
        raise FridgeError(409, 'lease_lost')
    if item['state'] not in ('queued', 'filling'):
        raise FridgeError(409, 'conflict', detail=item['bytes_ready'])
    start, last = chunk_range(content_range, item['size'])
    if start != item['bytes_ready']:
        raise FridgeError(409, 'conflict', detail=item['bytes_ready'])
    path = config.item_path(item_id)
    on_disk = path.stat().st_size if path.exists() else 0
    if on_disk < start:
        fridge.advance(item_id, item['task_id'], start, 0, 'queued')
        raise FridgeError(409, 'conflict', detail=0)
    return item, start, last


def accept_chunk(fridge: Store, config: CacheConfig, node: dict, item: dict, start: int, ready: int,
                 hasher=None) -> dict:
    item_id = item['item_id']
    if not fridge.advance(item_id, item['task_id'], start, ready, 'filling'):
        _drop_upload_hasher(item_id, item['task_id'])
        current = fridge.item(item_id)
        raise FridgeError(409, 'conflict', detail=current['bytes_ready'] if current else 0)
    bytes_landed.ring(item_id)
    if ready < item['size']:
        _save_upload_hasher(item_id, item['task_id'], ready, hasher)
        return {'bytes_ready': ready, 'state': 'filling'}
    actual_sha = hasher.hexdigest() if hasher is not None else cache.file_sha256(config.item_path(item_id))
    if actual_sha != item['sha256']:
        cache.remove(config, [item_id])
        _hot_cache_drop_items([item_id])
        fridge.chill(item_id, item['task_id'])
        raise FridgeError(409, 'replica_mismatch')
    fridge.advance(item_id, item['task_id'], ready, ready, 'hot')
    record_thaw(fridge, node['owner_user_id'], item)
    return {'bytes_ready': ready, 'state': 'hot'}


def record_thaw(fridge: Store, owner_user_id: str, item: dict) -> None:
    try:
        entry = fridge.library_entry(owner_user_id, item['library_id'])
        if entry:
            thaw_ms = 0
            thaw_samples = 0
            task_started = getattr(fridge, 'task_created_at', None)
            created_at = task_started(item['task_id']) if callable(task_started) and item.get('task_id') else None
            if created_at:
                try:
                    elapsed = (datetime.now(timezone.utc) - datetime.fromisoformat(created_at.replace('Z', '+00:00'))).total_seconds()
                    thaw_ms = max(0, int(elapsed * 1000))
                    thaw_samples = 1
                except ValueError:
                    thaw_ms = 0
            if thaw_samples:
                metrics.thaw_clock.finished(item['task_id'], owner_user_id, thaw_ms)
            app_name = entry.get('app') or 'direct'
            record_usage(
                fridge,
                owner_user_id,
                app_name,
                'arcade_map' if app_name == 'arcade' else 'fridge_content',
                entry['label'],
                bytes_thawed=item['size'],
                thaw_ms=thaw_ms,
                thaw_samples=thaw_samples,
            )
    except Exception:
        logger.warning('fridge upload metric recording failed', exc_info=True)


def thawing() -> FridgeError:
    return FridgeError(503, 'thawing', headers={'Retry-After': '5'})


Reply = Response | Callable[[], Awaitable[Response]]


async def finished(reply: Any) -> Any:
    return await reply() if inspect.iscoroutinefunction(reply) else reply


def replies_after_thaw(endpoint: Callable[..., Reply]) -> Callable[..., Awaitable[Response]]:
    """Run a sync endpoint on a worker thread, then await the rest of its reply here.

    An endpoint that has to wait for a thaw returns an async function, so the wait keeps no worker thread busy.
    """
    @wraps(endpoint)
    async def route(*args, **kwargs) -> Response:
        return await finished(await in_fridge_thread(endpoint, *args, **kwargs))

    return route


class Waiters:
    """Counts the requests held open for a thaw.

    A member may go past their share while others have room, but always leaves one whole share free.
    """

    def __init__(self, total: int, share: int) -> None:
        self.total = total
        self.share = share
        self.held: Counter[str] = Counter()
        self.lock = threading.Lock()

    @contextmanager
    def slot(self, user_id: str) -> Iterator[None]:
        with self.lock:
            free = self.total - self.held.total()
            if free <= 0 or (self.held[user_id] >= self.share and free <= self.share):
                raise thawing()
            self.held[user_id] += 1
        try:
            yield
        finally:
            with self.lock:
                self.held[user_id] -= 1
                if not self.held[user_id]:
                    del self.held[user_id]


waiters = Waiters(MAX_WAITERS, WAITERS_PER_USER)
_inflight_item_reads: weakref.WeakKeyDictionary[
    asyncio.AbstractEventLoop, dict[tuple[int, str], tuple[int, asyncio.Future]]
] = weakref.WeakKeyDictionary()


async def _read_item_coalesced(fridge: Store, item_id: str, *, min_gen: int = 0) -> dict | None:
    """Coalesce concurrent readiness DB reads per (client, item_id) without joining stale pre-bell reads."""
    loop = asyncio.get_running_loop()
    inflight = _inflight_item_reads.get(loop)
    if inflight is None:
        inflight = {}
        _inflight_item_reads[loop] = inflight
    key = (_fridge_scope_key(fridge), item_id)
    entry = inflight.get(key)
    if entry is not None and entry[0] >= min_gen:
        return await asyncio.shield(entry[1])

    started_gen = bytes_landed.generation
    shared = loop.create_future()
    inflight[key] = (started_gen, shared)

    async def _load() -> None:
        try:
            result = await in_fridge_thread(fridge.item, item_id)
        except BaseException as exc:
            if not shared.done():
                shared.set_exception(exc)
        else:
            if not shared.done():
                shared.set_result(result)
        finally:
            current = inflight.get(key)
            if current is not None and current[1] is shared:
                del inflight[key]

    loop.create_task(_load())
    return await asyncio.shield(shared)


def ready_row(row: dict | None, position: int) -> dict | None:
    if row is None or row['state'] == 'cold':
        raise thawing()
    if row['state'] == 'hot' or row['bytes_ready'] > position:
        return row
    return None


async def wait_for(fridge: Store, item_id: str, position: int, user_id: str) -> dict:
    row = ready_row(await _read_item_coalesced(fridge, item_id, min_gen=bytes_landed.generation), position)
    if row is not None:
        return row
    with waiters.slot(user_id):
        return await wait_on_bell(fridge, item_id, position)


async def wait_for_range(fridge: Store, item_id: str, start: int, end: int, user_id: str) -> dict:
    return await wait_for(fridge, item_id, end if end - start < WHOLE_REPLY_BYTES else start, user_id)


async def wait_on_bell(fridge: Store, item_id: str, position: int) -> dict:
    """The bell wakes this at once. The slow poll is for bytes that land through another API process."""
    loop = asyncio.get_running_loop()
    seen = None
    deadline = 0.0
    landed = asyncio.Event()
    with bytes_landed.listening(item_id, lambda: loop.call_soon_threadsafe(landed.set)):
        while True:
            landed.clear()
            # Only join an in-flight read started at or after the latest bytes_landed bell ring,
            # so all waiters woken by the same ring share 1 DB read without joining stale pre-ring reads.
            gen = bytes_landed.generation
            row = await _read_item_coalesced(fridge, item_id, min_gen=gen)
            if ready_row(row, position) is not None:
                return row
            marker = (row['state'], row['bytes_ready'])
            if marker != seen:
                seen = marker
                deadline = loop.time() + WAIT_SECONDS
            left = deadline - loop.time()
            if left <= 0:
                raise thawing()
            with suppress(TimeoutError):
                await asyncio.wait_for(landed.wait(), min(POLL_SECONDS, left))


def ready_bytes(row: dict) -> int:
    return row['size'] if row['state'] == 'hot' else row['bytes_ready']


def read_at(handle: BinaryIO, position: int, length: int) -> bytes:
    handle.seek(position)
    return handle.read(length)


async def stream(
    fridge: Store,
    config: CacheConfig,
    row: dict,
    start: int,
    end: int,
    user_id: str,
    on_done: Callable[[int], None] | None = None,
) -> AsyncIterator[bytes]:
    position, ready = start, ready_bytes(row)
    sent = 0
    handle = None
    try:
        handle = await in_fridge_thread(config.item_path(row['item_id']).open, 'rb')
        while position <= end:
            if position >= ready:
                try:
                    ready = ready_bytes(await wait_for(fridge, row['item_id'], position, user_id))
                except FridgeError:
                    return
            block = await in_fridge_thread(read_at, handle, position, min(READ_BLOCK, min(ready, end + 1) - position))
            if not block:
                return
            sent += len(block)
            position += len(block)
            yield block
    finally:
        if handle is not None:
            handle.close()
        if on_done is not None:
            on_done(sent)


def ticket_cors_headers(allowed_origin: str | None) -> dict[str, str]:
    if not allowed_origin:
        return {}
    return {
        'Access-Control-Allow-Origin': allowed_origin,
        'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, ETag',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Vary': 'Origin',
    }


def _content_reply_headers(
    entry: dict,
    member: dict,
    member_path: str,
    config: CacheConfig,
    cors: dict[str, str],
    *,
    force_download: bool,
    is_partial: bool,
) -> dict[str, str]:
    headers = {
        **CONTENT_HEADERS,
        **cors,
        'ETag': f'"{member["sha256"]}"',
        'Accept-Ranges': 'bytes',
        **cache.disposition_headers(
            member['content_type'],
            member_path,
            config.content_origin is not None,
            download=force_download,
        ),
    }
    bare_type = member['content_type'].split(';', 1)[0].strip().lower()
    if not is_partial and not entry.get('shared') and not force_download and bare_type.startswith('image/'):
        headers['Cache-Control'] = IMAGE_CONTENT_CACHE_CONTROL
    return headers


def content_response(ticket: str, member_path: str, request: Request, fridge: Store) -> Reply:
    config = cache_config(request)
    if config.ticket_secret is None:
        raise FridgeError(404, 'not_found')
    opened = cache.open_ticket_with_origin(config.ticket_secret, ticket)
    if opened is None:
        raise FridgeError(403, 'forbidden')
    viewer_user_id, library_id, expires_at, allowed_origin = opened
    cors = ticket_cors_headers(allowed_origin)
    if expires_at <= time.time():
        raise FridgeError(410, 'expired', headers=cors)

    range_header = request.headers.get('range')
    force_download = request.query_params.get('download') == '1'
    cached_hit = _hot_cache_get(fridge, viewer_user_id, library_id, member_path)
    usage_counts: dict[str, int] = {}
    row: dict | None = None
    if cached_hit is not None:
        entry, member, item_id = cached_hit
        disk_path = config.item_path(item_id)
        try:
            on_disk = disk_path.stat().st_size if disk_path.is_file() else -1
        except OSError:
            on_disk = -1
        if on_disk == member['size']:
            library_owner_id = entry.get('owner_user_id') or viewer_user_id
            app_name = entry.get('app') or 'direct'
            usage_counts['hot_hits'] = 1
            row = {'item_id': item_id, 'state': 'hot', 'size': member['size'], 'bytes_ready': member['size']}
        else:
            _hot_cache_drop_items([item_id])
            cached_hit = None

    if cached_hit is None:
        lookup = getattr(fridge, 'accessible_library', None)
        entry = lookup(viewer_user_id, library_id) if lookup else fridge.library_entry(viewer_user_id, library_id)
        if not entry:
            raise FridgeError(404, 'not_found', headers=cors)
        library_owner_id = entry.get('owner_user_id') or viewer_user_id
        member = fridge.member(library_id, member_path)
        if not member:
            raise FridgeError(404, 'not_found', headers=cors)
        etag = f'"{member["sha256"]}"'
        if not range_header and _etag_matches(request, etag):
            headers = _content_reply_headers(
                entry, member, member_path, config, cors, force_download=force_download, is_partial=False,
            )
            return Response(status_code=304, headers=headers)
        # Validate Range, empty files, and HEAD before opening/initiating a cold thaw.
        pre_size = member['size']
        pre_wanted = cache.byte_range(range_header, pre_size)
        if pre_wanted is False:
            raise FridgeError(416, 'invalid_request', headers={**cors, 'Content-Range': f'bytes */{pre_size}'})
        if pre_size == 0:
            headers = _content_reply_headers(
                entry, member, member_path, config, cors, force_download=force_download, is_partial=False,
            )
            headers['Content-Length'] = '0'
            return Response(b'', status_code=200, headers=headers)
        if request.method == 'HEAD':
            headers = _content_reply_headers(
                entry, member, member_path, config, cors, force_download=force_download, is_partial=bool(pre_wanted),
            )
            pre_start, pre_end = pre_wanted or (0, pre_size - 1)
            headers['Content-Length'] = str(pre_end - pre_start + 1)
            if pre_wanted:
                headers['Content-Range'] = f'bytes {pre_start}-{pre_end}/{pre_size}'
            return Response(b'', status_code=206 if pre_wanted else 200, headers=headers)
        maybe_sweep(fridge, config)
        app_name = entry.get('app') or 'direct'
        try:
            opened_items = open_members(
                fridge,
                config,
                library_owner_id,
                library_id,
                [member_path],
                endpoint='fridge_content',
                app=app_name,
                library_label=entry['label'],
                defer_metrics=usage_counts,
            )
        except StoreRefusal as refusal:
            raise FridgeError(REFUSALS.get(refusal.code, 409), refusal.code, headers=cors) from None
        item_id = cache.item_id(library_id, member_path)
        if opened_items:
            first_item = opened_items[0]
            if first_item.get('state') == 'hot' and (member['size'] == 0 or config.item_path(item_id).is_file()):
                row = {'item_id': item_id, 'state': 'hot', 'size': member['size'], 'bytes_ready': member['size']}
                _hot_cache_put(fridge, viewer_user_id, library_id, member_path, entry, member, item_id)

    etag = f'"{member["sha256"]}"'
    if not range_header and _etag_matches(request, etag):
        if usage_counts:
            record_usage(fridge, library_owner_id, app_name, 'fridge_content', entry['label'], **usage_counts)
        headers = _content_reply_headers(
            entry, member, member_path, config, cors, force_download=force_download, is_partial=False,
        )
        return Response(status_code=304, headers=headers)

    size = member['size']
    wanted = cache.byte_range(range_header, size)
    if wanted is False:
        if usage_counts:
            record_usage(fridge, library_owner_id, app_name, 'fridge_content', entry['label'], **usage_counts)
        raise FridgeError(416, 'invalid_request', headers={**cors, 'Content-Range': f'bytes */{size}'})
    headers = _content_reply_headers(
        entry, member, member_path, config, cors, force_download=force_download, is_partial=bool(wanted),
    )
    if size == 0:
        headers['Content-Length'] = '0'
        if usage_counts:
            record_usage(fridge, library_owner_id, app_name, 'fridge_content', entry['label'], **usage_counts)
        return Response(b'', status_code=200, headers=headers)
    start, end = wanted or (0, size - 1)
    served_bytes = end - start + 1
    headers['Content-Length'] = str(served_bytes)
    if wanted:
        headers['Content-Range'] = f'bytes {start}-{end}/{size}'

    def finish_usage(actual_sent: int) -> None:
        counters = {**usage_counts}
        if actual_sent > 0:
            counters['bytes_served'] = actual_sent
        if counters:
            record_usage(fridge, library_owner_id, app_name, 'fridge_content', entry['label'], **counters)

    def answer(row: dict) -> Response:
        if request.method == 'HEAD':
            finish_usage(0)
            return Response(b'', status_code=206 if wanted else 200, headers=headers)
        return StreamingResponse(
            stream(fridge, config, row, start, end, viewer_user_id, on_done=finish_usage),
            status_code=206 if wanted else 200,
            headers=headers,
        )

    if row is not None:
        return answer(row)

    async def answer_when_thawed() -> Response:
        try:
            thawed = await wait_for(fridge, item_id, start, viewer_user_id)
        except FridgeError as error:
            finish_usage(0)
            error.headers = {**cors, **error.headers}
            raise
        if thawed.get('state') == 'hot' and config.item_path(item_id).is_file():
            _hot_cache_put(fridge, viewer_user_id, library_id, member_path, entry, member, item_id)
        return answer(thawed)

    return answer_when_thawed


@router.options('/c/{ticket}/{member_path:path}')
def content_options(ticket: str, member_path: str, request: Request):
    config = cache_config(request)
    if config.ticket_secret is None:
        return Response(status_code=404, headers=CONTENT_HEADERS)
    opened = cache.open_ticket_with_origin(config.ticket_secret, ticket)
    if opened is None or opened[3] is None or opened[2] <= time.time():
        return Response(status_code=403, headers=CONTENT_HEADERS)
    headers = {
        **CONTENT_HEADERS,
        **ticket_cors_headers(opened[3]),
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': 'Range',
        'Access-Control-Max-Age': '600',
    }
    return Response(status_code=204, headers=headers)


@router.api_route('/c/{ticket}/{member_path:path}', methods=['GET', 'HEAD'])
async def content(ticket: str, member_path: str, request: Request, fridge: Store = Depends(store)):
    try:
        return await finished(await in_fridge_thread(content_response, ticket, member_path, request, fridge))
    except FridgeError as error:
        error.headers = {**CONTENT_HEADERS, **error.headers}
        raise
