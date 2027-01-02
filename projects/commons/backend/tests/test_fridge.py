import base64
import hashlib
import os
import subprocess
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from fridge import routes
from tests.dice_test_database import is_isolated_dice_test_database
from tests.routed_app import routed_app

needs_database = pytest.mark.skipif(
    not is_isolated_dice_test_database(os.environ) or not os.getenv('DICE_TEST_REST_URL'),
    reason='isolated database and PostgREST required',
)

HOSTILE = ['<script>alert(1)</script>', 'Robert"); DROP TABLE fridge_nodes;--', '../../etc/passwd',
           'MacBook Pro', 'x' * 49, '', 'naïve', 'a\nb', '{{7*7}}']


def age_key() -> str:
    alphabet = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
    return 'age1' + ''.join(alphabet[byte % 32] for byte in os.urandom(58))


def sealed(size: int = 64) -> str:
    return base64.b64encode(os.urandom(size)).decode()


def api(client, user_id: str | None = None) -> TestClient:
    app = routed_app((routes.router, '/fridge'))
    app.state.fridge_supabase = client
    if user_id:
        app.dependency_overrides[routes.current_user] = app.dependency_overrides[routes.library_reader] = lambda: SimpleNamespace(id=user_id)
        app.dependency_overrides[routes.current_user_live] = lambda: SimpleNamespace(id=user_id)
    return TestClient(app, client=(f'198.18.{uuid4().int % 256}.{uuid4().int % 256}', 1))


def enrollment_body(**changes) -> dict:
    return {'name': 'studio-pc', 'age_public_key': age_key(), 'platform': 'windows', **changes}


def test_hostile_input_is_rejected_without_touching_the_database_or_echoing_it():
    http = api(None, str(uuid4()))
    for name in HOSTILE:
        response = http.post('/fridge/enroll', json=enrollment_body(name=name))
        assert response.status_code == 422
        assert response.json() == {'error': {'code': 'invalid_request'}}
        assert name not in response.text or name == ''
    for bad in [{'platform': 'beos'}, {'age_public_key': 'age1' + 'b' * 58}, {'extra': 1}]:
        assert http.post('/fridge/enroll', json=enrollment_body(**bad)).json() == {'error': {'code': 'invalid_request'}}
    assert http.post('/fridge/enroll', content=b'{not json').json() == {'error': {'code': 'invalid_request'}}
    response = http.get('/fridge/enrollments/<img src=x>')
    assert response.status_code == 422 and '<img' not in response.text


def test_node_routes_answer_with_codes_only():
    http = api(None)
    for headers in [{}, {'Authorization': 'Bearer nope'}, {'Authorization': 'Basic fnode_x'}]:
        response = http.get('/fridge/node/me', headers=headers)
        assert response.status_code == 401
        assert response.json() == {'error': {'code': 'unauthenticated'}}


def test_fingerprint_is_grouped_sha256_prefix():
    key = 'age1' + 'q' * 58
    assert routes.fingerprint(key) == '-'.join([hashlib.sha256(key.encode()).hexdigest()[i:i + 4]
                                                for i in range(0, 16, 4)])


@pytest.fixture
def fridge():
    from supabase import create_client
    client = create_client(os.environ['DICE_TEST_REST_URL'], os.environ['SECRET_KEY'])
    users = [str(uuid4()), str(uuid4())]

    def sql(statement):
        return subprocess.run(['psql', os.environ['DB_URL'], '-X', '-v', 'ON_ERROR_STOP=1', '-Atq'],
                              input=statement, text=True, capture_output=True, check=True, timeout=30).stdout.strip()
    sql('INSERT INTO auth.users(id) VALUES ' + ','.join(f"('{u}')" for u in users) + ';')
    try:
        yield client, users, sql
    finally:
        sql("DELETE FROM public.fridge_enrollments WHERE owner_user_id IS NULL AND created_at > now() - interval '1 hour';")
        sql('DELETE FROM auth.users WHERE id IN (' + ','.join(f"'{u}'" for u in users) + ');')


def enroll(http: TestClient, **changes) -> tuple[dict, dict]:
    body = enrollment_body(**changes)
    response = http.post('/fridge/enroll', json=body)
    assert response.status_code == 201, response.text
    return response.json(), body


def enrolled_node(client, user_id: str, name: str = 'studio-pc') -> tuple[str, dict]:
    machine, browser = api(client), api(client, user_id)
    started, _ = enroll(machine, name=name)
    assert browser.post(f"/fridge/enrollments/{started['enrollment_id']}/approve").json() == {'state': 'approved'}
    answer = machine.post(f"/fridge/enroll/{started['enrollment_id']}/poll", json={'poll_token': started['poll_token']}).json()
    return answer['node_id'], {'Authorization': f"Bearer {answer['node_token']}"}


@needs_database
def test_enroll_approve_and_the_node_token_is_returned_once(fridge):
    client, (alice, _), sql = fridge
    machine, browser = api(client), api(client, alice)
    started, body = enroll(machine)
    assert set(started) == {'enrollment_id', 'poll_token', 'approve_url', 'fingerprint'}
    assert started['approve_url'].endswith(f"?enrollment={started['enrollment_id']}#fridge")
    assert started['fingerprint'] == routes.fingerprint(body['age_public_key'])
    assert started['poll_token'] not in sql(f"SELECT poll_token_hash FROM fridge_enrollments WHERE id='{started['enrollment_id']}'")

    def poll(token=started['poll_token']):
        return machine.post(f"/fridge/enroll/{started['enrollment_id']}/poll", json={'poll_token': token})
    assert poll().json() == {'state': 'pending'}
    assert sql(f"SELECT expires_at - created_at FROM fridge_enrollments WHERE id='{started['enrollment_id']}'") == '01:00:00'
    assert poll('x' * 43).status_code == 404

    view = browser.get(f"/fridge/enrollments/{started['enrollment_id']}").json()
    assert {k: view[k] for k in ('name', 'platform', 'fingerprint', 'state')} == {
        'name': 'studio-pc', 'platform': 'windows', 'fingerprint': started['fingerprint'], 'state': 'pending'}

    assert browser.post(f"/fridge/enrollments/{started['enrollment_id']}/approve").json() == {'state': 'approved'}
    first = poll().json()
    assert first['state'] == 'approved' and first['node_token'].startswith('fnode_')
    assert poll().json() == {'state': 'approved'}
    stored = sql(f"SELECT token_hash FROM fridge_nodes WHERE id='{first['node_id']}'")
    assert stored == hashlib.sha256(first['node_token'].encode()).hexdigest()

    node = {'Authorization': f"Bearer {first['node_token']}"}
    me = machine.get('/fridge/node/me', headers=node).json()
    assert me == {'node_id': first['node_id'], 'owner_drive_ready': False, 'peers': []}
    assert machine.post('/fridge/node/heartbeat', headers=node, json={'has_drive': True, 'version': '0.2.0'}).status_code == 200
    listed = browser.get('/fridge/nodes').json()['nodes']
    assert [(n['node_id'], n['has_drive'], n['last_seen_at'] is not None) for n in listed] == [(first['node_id'], True, True)]

    assert browser.post(f"/fridge/nodes/{first['node_id']}/revoke").status_code == 204
    assert machine.get('/fridge/node/me', headers=node).json() == {'error': {'code': 'unauthenticated'}}
    assert browser.get('/fridge/nodes').json() == {'nodes': []}


@needs_database
def test_denied_and_expired_enrollments_issue_no_token(fridge):
    client, (alice, bob), sql = fridge
    machine, browser = api(client), api(client, alice)
    denied, _ = enroll(machine)
    assert browser.post(f"/fridge/enrollments/{denied['enrollment_id']}/deny").json() == {'state': 'denied'}
    assert browser.post(f"/fridge/enrollments/{denied['enrollment_id']}/approve").json() == {'error': {'code': 'conflict'}}
    assert machine.post(f"/fridge/enroll/{denied['enrollment_id']}/poll",
                        json={'poll_token': denied['poll_token']}).json() == {'state': 'denied'}

    late, _ = enroll(machine)
    sql(f"UPDATE fridge_enrollments SET expires_at = now() - interval '1 second' WHERE id='{late['enrollment_id']}'")
    assert browser.post(f"/fridge/enrollments/{late['enrollment_id']}/approve").status_code == 410
    assert machine.post(f"/fridge/enroll/{late['enrollment_id']}/poll",
                        json={'poll_token': late['poll_token']}).json() == {'state': 'expired'}

    taken, _ = enroll(machine)
    assert browser.post(f"/fridge/enrollments/{taken['enrollment_id']}/approve").status_code == 200
    other = api(client, bob)
    assert other.get(f"/fridge/enrollments/{taken['enrollment_id']}").status_code == 404
    assert other.post(f"/fridge/enrollments/{taken['enrollment_id']}/approve").json() == {'error': {'code': 'conflict'}}
    assert sql(f"SELECT count(*) FROM fridge_nodes WHERE owner_user_id='{bob}'") == '0'


@needs_database
def test_approving_a_second_machine_queues_a_handoff_only_for_the_owners_drive_nodes(fridge):
    client, (alice, bob), sql = fridge
    machine = api(client)
    drive_node, drive = enrolled_node(client, alice, 'desk')
    machine.post('/fridge/node/heartbeat', headers=drive, json={'has_drive': True, 'version': '1'})
    bob_node, bob_auth = enrolled_node(client, bob, 'bob-desk')
    machine.post('/fridge/node/heartbeat', headers=bob_auth, json={'has_drive': True, 'version': '1'})

    laptop_node, laptop = enrolled_node(client, alice, 'laptop')
    assert machine.post('/fridge/node/tasks/claim', headers=bob_auth, json={'kinds': ['handoff']}).status_code == 204
    assert machine.post('/fridge/node/tasks/claim', headers=laptop, json={'kinds': ['handoff']}).status_code == 204
    task = machine.post('/fridge/node/tasks/claim', headers=drive, json={'kinds': ['handoff']}).json()
    assert task['kind'] == 'handoff' and task['params'] == {'to_node_id': laptop_node}

    assert machine.get('/fridge/node/me', headers=laptop).json()['owner_drive_ready'] is True
    payload = sealed(512)
    assert machine.post('/fridge/node/handoffs', headers=laptop,
                        json={'to_node_id': drive_node, 'sealed_payload': payload}).json() == {'error': {'code': 'forbidden'}}
    assert machine.post('/fridge/node/handoffs', headers=bob_auth,
                        json={'to_node_id': laptop_node, 'sealed_payload': payload}).json() == {'error': {'code': 'not_found'}}
    assert machine.post('/fridge/node/handoffs', headers=drive,
                        json={'to_node_id': laptop_node, 'sealed_payload': sealed(routes.MAX_SEALED_PAYLOAD)}).status_code == 422
    sent = machine.post('/fridge/node/handoffs', headers=drive, json={'to_node_id': laptop_node, 'sealed_payload': payload})
    assert sent.status_code == 201
    handoff_id = sent.json()['handoff_id']

    assert machine.get('/fridge/node/handoffs', headers=bob_auth).json() == {'handoffs': []}
    assert machine.get('/fridge/node/handoffs', headers=drive).json() == {'handoffs': []}
    assert machine.get('/fridge/node/handoffs', headers=laptop).json() == {
        'handoffs': [{'handoff_id': handoff_id, 'from_node_id': drive_node, 'sealed_payload': payload}]}
    assert sql(f"SELECT expires_at - created_at = interval '24 hours' FROM fridge_handoffs WHERE id='{handoff_id}'") == 't'
    assert machine.post(f'/fridge/node/handoffs/{handoff_id}/ack', headers=bob_auth).status_code == 404
    assert machine.post(f'/fridge/node/handoffs/{handoff_id}/ack', headers=laptop).status_code == 204
    assert sql(f"SELECT count(*) FROM fridge_handoffs WHERE id='{handoff_id}'") == '0'

    done = machine.post(f"/fridge/node/tasks/{task['task_id']}/complete", headers=drive, json={'result': {'sent': 1}})
    assert done.json()['state'] == 'done'


@needs_database
def test_leases_belong_to_one_node_and_a_lost_lease_is_409(fridge):
    client, (alice, bob), sql = fridge
    machine = api(client)
    first_node, first = enrolled_node(client, alice, 'one')
    second_node, second = enrolled_node(client, alice, 'two')
    _, bob_auth = enrolled_node(client, bob, 'bob')
    sql(f"INSERT INTO fridge_tasks(owner_user_id, kind, sha256, eligible_node_ids) VALUES "
        f"('{alice}', 'thaw', '{'a' * 64}', ARRAY['{first_node}','{second_node}']::uuid[])")

    assert machine.post('/fridge/node/tasks/claim', headers=bob_auth, json={'kinds': ['thaw']}).status_code == 204
    assert machine.post('/fridge/node/tasks/claim', headers=first, json={'kinds': ['freeze']}).status_code == 204
    task = machine.post('/fridge/node/tasks/claim', headers=first, json={'kinds': ['thaw']}).json()
    assert task['sha256'] == 'a' * 64
    assert machine.post('/fridge/node/tasks/claim', headers=second, json={'kinds': ['thaw']}).status_code == 204

    url = f"/fridge/node/tasks/{task['task_id']}"
    assert machine.post(url + '/heartbeat', headers=second).json() == {'error': {'code': 'lease_lost'}}
    assert machine.post(url + '/heartbeat', headers=bob_auth).status_code == 409
    assert machine.post(url + '/heartbeat', headers=first).json()['state'] == 'running'

    sql(f"UPDATE fridge_tasks SET lease_until = now() - interval '1 second' WHERE id='{task['task_id']}'")
    assert machine.post(url + '/complete', headers=first, json={'result': {}}).status_code == 409
    stolen = machine.post('/fridge/node/tasks/claim', headers=second, json={'kinds': ['thaw']}).json()
    assert stolen['task_id'] == task['task_id']
    assert machine.post(url + '/heartbeat', headers=first).status_code == 409
    assert machine.post(url + '/fail', headers=second, json={'code': 'drive_unreachable'}).json() == {
        'state': 'queued', 'lease_until': None}
    assert machine.post(url + '/fail', headers=second, json={'code': '<b>'}).status_code == 422
    assert sql(f"SELECT state, attempts, code FROM fridge_tasks WHERE id='{task['task_id']}'") == 'queued|2|drive_unreachable'


@needs_database
def test_objects_are_idempotent_per_owner_and_durable_only_when_every_replica_is_verified(fridge):
    client, (alice, bob), sql = fridge
    machine = api(client)
    _, alice_auth = enrolled_node(client, alice, 'a')
    _, bob_auth = enrolled_node(client, bob, 'b')
    sha, archive = 'b' * 64, 'c' * 64
    record = {'sha256': sha, 'kind': 'archive', 'class': 'irreplaceable', 'label': 'photos-2026', 'size': 10,
              'packed': 8, 'wrapped_key': sealed(), 'replica': {'drive_account_label': 'main', 'verified_sha256': archive}}

    def report(auth, **changes):
        return machine.post('/fridge/node/objects', headers=auth, json={**record, **changes})
    assert report(alice_auth).json() == {'durable': False}
    assert report(alice_auth).json() == {'durable': False}
    assert report(alice_auth, replica={'drive_account_label': 'second', 'verified_sha256': 'd' * 64}).json() == {
        'error': {'code': 'replica_mismatch'}}
    assert report(alice_auth, replica={'drive_account_label': 'second', 'verified_sha256': archive}).json() == {'durable': True}
    assert report(alice_auth, label='<b>x</b>').json() == {'error': {'code': 'invalid_request'}}
    assert report(alice_auth, owner_user_id=bob).status_code == 422
    assert report(bob_auth, **{'class': 'regenerable'}).json() == {'durable': True}

    alice_page = machine.get('/fridge/node/objects', headers=alice_auth).json()
    assert [(o['sha256'], o['replicas_verified'], o['replicas_required'], o['durable_at'] is not None)
            for o in alice_page['objects']] == [(sha, 2, 2, True)]
    assert machine.get(f"/fridge/node/objects?since={alice_page['next']}", headers=alice_auth).json() == {
        'objects': [], 'next': alice_page['next']}
    bob_page = machine.get('/fridge/node/objects', headers=bob_auth).json()['objects']
    assert [(o['class'], o['replicas_verified']) for o in bob_page] == [('regenerable', 1)]
    assert sql(f"SELECT count(*) FROM fridge_drive_accounts WHERE owner_user_id='{alice}'") == '2'


@needs_database
def test_enroll_is_rate_limited_per_address(fridge):
    client, _, _ = fridge
    machine = api(client)
    codes = [machine.post('/fridge/enroll', json=enrollment_body()).status_code for _ in range(routes.ENROLL_PER_ADDRESS + 1)]
    assert codes[:-1] == [201] * routes.ENROLL_PER_ADDRESS
    assert codes[-1] == 429


@needs_database
def test_plain_archives_report_without_a_wrapped_key(fridge):
    client, (alice, _), sql = fridge
    machine = api(client)
    _, auth = enrolled_node(client, alice, 'plain')
    record = {'sha256': 'f' * 64, 'kind': 'archive', 'class': 'regenerable', 'label': 'games', 'size': 10,
              'packed': 8, 'replica': {'drive_account_label': 'main', 'verified_sha256': 'e' * 64}}
    assert machine.post('/fridge/node/objects', headers=auth, json=record).json() == {'durable': True}
    assert sql(f"SELECT wrapped_key IS NULL FROM fridge_objects WHERE sha256='{'f' * 64}'") == 't'
    assert machine.post('/fridge/node/objects', headers=auth, json={**record, 'wrapped_key': ''}).json() == {
        'error': {'code': 'invalid_request'}}
