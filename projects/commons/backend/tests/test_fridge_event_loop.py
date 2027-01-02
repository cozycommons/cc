import asyncio
import re
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from fridge import routes
from tests.routed_app import routed_app


class LoopWatcher:
    def __init__(self):
        self.on_loop: list[str] = []
        self.calls: list[str] = []

    def __getattr__(self, name):
        def call(*args, **kwargs):
            self.calls.append(name)
            try:
                asyncio.get_running_loop()
            except RuntimeError:
                pass
            else:
                self.on_loop.append(name)
            raise routes.FridgeError(503, 'unavailable')
        return call


SHA = 'a' * 64
BODIES = {
    '/enroll': {'name': 'studio-pc', 'age_public_key': 'age1' + 'q' * 58, 'platform': 'windows'},
    '/enroll/{enrollment_id}/poll': {'poll_token': 'x' * 43},
    '/node/heartbeat': {'has_drive': True, 'version': '1.0.0'},
    '/node/shares': {'username': 'someone', 'shared': False, 'everything': True},
    '/node/handoffs': {'to_node_id': str(uuid4()), 'sealed_payload': 'YWJj' * 20},
    '/node/tasks/claim': {'kinds': ['thaw']},
    '/node/tasks/{task_id}/complete': {'result': {}},
    '/node/tasks/{task_id}/fail': {'code': 'thaw_failed'},
    '/library/{library_id}/warm': {'paths': ['a.bin']},
    '/library/{library_id}/grants': {'grantee': 'someone'},
    '/grants': {'grantee_user_id': str(uuid4()), 'shared': False},
    '/grants/person': {'grantee': 'someone'},
    '/grants/search': {'username': 'someone'},
    '/settings': {'cache_ttl_hours': 24},
}


@pytest.mark.parametrize(('path', 'method'), [
    (path, 'PUT' if path in ('/settings', '/grants', '/node/shares') else 'POST') for path in BODIES
])
def test_fridge_routes_never_reach_the_database_from_the_event_loop(path, method):
    watcher = LoopWatcher()
    app = routed_app((routes.router, '/fridge'))
    person = SimpleNamespace(id=str(uuid4()))
    node = {'id': str(uuid4()), 'owner_user_id': person.id, 'has_drive': True}
    app.dependency_overrides[routes.store] = lambda: watcher
    app.dependency_overrides[routes.current_node] = lambda: node
    app.dependency_overrides[routes.current_user] = app.dependency_overrides[routes.library_reader] = lambda: person
    app.dependency_overrides[routes.current_user_live] = lambda: person

    url = '/fridge' + re.sub(r'\{\w+\}', lambda _: str(uuid4()), path)
    response = TestClient(app).request(method, url, json=BODIES[path])

    assert watcher.calls, response.text
    assert watcher.on_loop == []
