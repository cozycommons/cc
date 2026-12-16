import base64
import binascii
import hashlib
import secrets
import time
from datetime import datetime, timezone
from typing import Annotated, Callable, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError, field_validator

from commons_account.routes import current_user

from .store import Store

ACCOUNT_URL = 'https://cozycommons.dev/account'
ENROLL_WINDOW_S = 3600
ENROLL_PER_ADDRESS = 10
PENDING_ENROLLMENT_CAP = 500
LEASE_SECONDS = 300
MAX_PENDING_HANDOFFS = 8
MAX_SEALED_PAYLOAD = 16384
MAX_WRAPPED_KEY = 4096
MAX_OBJECT_BYTES = 1 << 40
MIRROR_PAGE = 200
NODE_TOKEN_PREFIX = 'fnode_'

Label = Annotated[str, StringConstraints(pattern=r'^[a-z0-9-]{1,48}$')]
Sha256 = Annotated[str, StringConstraints(pattern=r'^[0-9a-f]{64}$')]
AgePublicKey = Annotated[str, StringConstraints(pattern=r'^age1[02-9ac-hj-np-z]{58}$')]
Version = Annotated[str, StringConstraints(pattern=r'^[0-9A-Za-z.+-]{1,32}$')]
Code = Annotated[str, StringConstraints(pattern=r'^[a-z][a-z0-9_]{0,47}$')]
Platform = Literal['windows', 'darwin', 'linux']
TaskKind = Literal['thaw', 'freeze', 'send', 'receive', 'replicate', 'handoff']

HTTP_CODES = {400: 'invalid_request', 401: 'unauthenticated', 403: 'forbidden', 404: 'not_found',
              405: 'invalid_request', 409: 'conflict', 410: 'expired', 413: 'too_large', 422: 'invalid_request',
              429: 'rate_limited', 503: 'unavailable'}


class FridgeError(Exception):
    def __init__(self, status: int, code: str):
        super().__init__(code)
        self.status = status
        self.code = code


def failure(status: int, code: str) -> JSONResponse:
    return JSONResponse({'error': {'code': code}}, status_code=status, headers={'Cache-Control': 'no-store'})


class FridgeRoute(APIRoute):
    def get_route_handler(self) -> Callable:
        handler = super().get_route_handler()

        async def route(request: Request) -> Response:
            try:
                return await handler(request)
            except FridgeError as error:
                return failure(error.status, error.code)
            except (RequestValidationError, ValidationError):
                return failure(422, 'invalid_request')
            except HTTPException as error:
                return failure(error.status_code, HTTP_CODES.get(error.status_code, 'error'))

        return route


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
    wrapped_key: str
    replica: Replica

    @field_validator('wrapped_key')
    @classmethod
    def key(cls, value: str) -> str:
        return sealed(value, MAX_WRAPPED_KEY)


class Claim(Strict):
    kinds: list[TaskKind] = Field(min_length=1, max_length=6)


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


def enroll_allowed(address: str) -> bool:
    moment = time.monotonic()
    recent = [t for t in _enroll_attempts.get(address, []) if moment - t < ENROLL_WINDOW_S]
    if len(recent) >= ENROLL_PER_ADDRESS:
        _enroll_attempts[address] = recent
        return False
    _enroll_attempts[address] = recent + [moment]
    return True


def current_node(request: Request, fridge: Store = Depends(store)) -> dict:
    scheme, _, token = request.headers.get('authorization', '').partition(' ')
    if scheme.lower() != 'bearer' or not token.startswith(NODE_TOKEN_PREFIX) or len(token) > 128:
        raise FridgeError(401, 'unauthenticated')
    node = fridge.node_by_token(digest(token))
    if not node:
        raise FridgeError(401, 'unauthenticated')
    return node


async def body(request: Request, model: type[BaseModel]) -> BaseModel:
    try:
        return model.model_validate_json(await request.body())
    except ValidationError:
        raise FridgeError(422, 'invalid_request') from None


@router.post('/enroll', status_code=201)
async def enroll(request: Request, fridge: Store = Depends(store)):
    form = await body(request, Enroll)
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
async def poll(enrollment_id: UUID, request: Request, fridge: Store = Depends(store)):
    form = await body(request, Poll)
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
def approve(enrollment_id: UUID, user=Depends(current_user), fridge: Store = Depends(store)):
    outcome = fridge.approve(str(enrollment_id), str(user.id))
    if outcome == 'approved':
        return {'state': 'approved'}
    raise FridgeError(*{'not_found': (404, 'not_found'), 'expired': (410, 'expired')}.get(outcome, (409, 'conflict')))


@router.post('/enrollments/{enrollment_id}/deny')
def deny(enrollment_id: UUID, user=Depends(current_user), fridge: Store = Depends(store)):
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
            'approved_at': node['approved_at'], 'last_seen_at': node['last_seen_at']}


@router.get('/nodes')
def my_nodes(user=Depends(current_user), fridge: Store = Depends(store)):
    return {'nodes': [node_view(node) for node in fridge.nodes(str(user.id))]}


@router.post('/nodes/{node_id}/revoke', status_code=204)
def revoke(node_id: UUID, user=Depends(current_user), fridge: Store = Depends(store)):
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
async def heartbeat(request: Request, node=Depends(current_node), fridge: Store = Depends(store)):
    form = await body(request, Heartbeat)
    fridge.heartbeat(node['id'], form.has_drive, form.version)
    return {'server_time': datetime.now(timezone.utc).isoformat()}


@router.post('/node/handoffs', status_code=201)
async def send_handoff(request: Request, node=Depends(current_node), fridge: Store = Depends(store)):
    form = await body(request, Handoff)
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
async def report_object(request: Request, node=Depends(current_node), fridge: Store = Depends(store)):
    form = await body(request, ObjectReport)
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
async def claim(request: Request, node=Depends(current_node), fridge: Store = Depends(store)):
    form = await body(request, Claim)
    task = fridge.claim(node['id'], node['owner_user_id'], sorted(set(form.kinds)), LEASE_SECONDS)
    if not task:
        return Response(status_code=204)
    return {'task_id': task['id'], 'kind': task['kind'], 'sha256': task['sha256'],
            'lease_until': task['lease_until'], 'params': task['params']}


def settled(outcome: dict) -> dict:
    if outcome['state'] == 'lease_lost':
        raise FridgeError(409, 'lease_lost')
    return outcome


@router.post('/node/tasks/{task_id}/heartbeat')
def task_heartbeat(task_id: UUID, node=Depends(current_node), fridge: Store = Depends(store)):
    return settled(fridge.settle(str(task_id), node['id'], 'heartbeat', LEASE_SECONDS))


@router.post('/node/tasks/{task_id}/complete')
async def task_complete(task_id: UUID, request: Request, node=Depends(current_node), fridge: Store = Depends(store)):
    form = await body(request, Complete)
    return settled(fridge.settle(str(task_id), node['id'], 'complete', LEASE_SECONDS, result=form.result))


@router.post('/node/tasks/{task_id}/fail')
async def task_fail(task_id: UUID, request: Request, node=Depends(current_node), fridge: Store = Depends(store)):
    form = await body(request, Fail)
    return settled(fridge.settle(str(task_id), node['id'], 'fail', LEASE_SECONDS, code=form.code))
