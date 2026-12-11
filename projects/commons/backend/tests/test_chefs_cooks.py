"""Saved cooks: the route contract here, and the real table through PostgREST when the isolated stack is up."""
import os
import subprocess
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from chefs import routes
from chefs.store import LATEST, Store
from tests.dice_test_database import is_isolated_dice_test_database

needs_database = pytest.mark.skipif(
    not is_isolated_dice_test_database(os.environ) or not os.getenv('DICE_TEST_REST_URL'),
    reason='isolated database and PostgREST required',
)


def cook(minute: int = 0, equipment: str = 'oven:still', **changes) -> dict:
    return {'id': str(uuid4()), 'technique': 'roast', 'equipment': equipment,
            'started_at': f'2026-12-01T18:{minute:02d}:00Z',
            'setup': {'method': 'reverse_sear', 'mm': 51, 'ovenF': 250, 'fan': False},
            'readings': [[10, 12.5], [20, 21.0], [30, 30.5]], **changes}


def api(client, user_id: str) -> TestClient:
    app = FastAPI()
    app.state.mcp_supabase = client
    app.include_router(routes.router, prefix='/chefs')
    app.dependency_overrides[routes.current_user] = lambda: SimpleNamespace(id=user_id)
    return TestClient(app)


def test_a_cook_is_checked_before_it_reaches_the_database():
    http = api(None, str(uuid4()))  # no client: any database call would fail the test
    good = cook()
    put = lambda body, path_id=good['id']: http.put(f'/chefs/cooks/{path_id}', json=body).status_code
    assert put(good, str(uuid4())) == 422                                  # ids differ
    assert put({**good, 'technique': 'microwave'}) == 422
    assert put({**good, 'equipment': 'Oven Still'}) == 422
    assert put({**good, 'readings': [[10, 400]]}) == 422                   # not a core temperature
    assert put({**good, 'setup': {'note': 'x' * 5000}}) == 422
    assert put({**good, 'owner': 'someone'}) == 422
    assert http.get('/chefs/cooks').status_code == 422                     # equipment is required


@pytest.fixture
def cooks():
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
        sql('DELETE FROM auth.users WHERE id IN (' + ','.join(f"'{u}'" for u in users) + ');')


@needs_database
def test_cooks_are_saved_once_listed_newest_first_and_private(cooks):
    client, (alice, bob), sql = cooks
    mine, theirs = api(client, alice), api(client, bob)
    saved = [cook(minute) for minute in range(LATEST + 2)]
    for one in saved:
        assert mine.put(f"/chefs/cooks/{one['id']}", json=one).status_code == 204
    assert mine.put(f"/chefs/cooks/{saved[0]['id']}", json=saved[0]).status_code == 204  # a retry
    fan = cook(equipment='oven:fan')
    assert mine.put(f"/chefs/cooks/{fan['id']}", json=fan).status_code == 204

    listed = mine.get('/chefs/cooks', params={'equipment': 'oven:still'}).json()
    assert [c['id'] for c in listed] == [c['id'] for c in reversed(saved)][:LATEST]
    assert listed[0]['readings'] == [[10, 12.5], [20, 21.0], [30, 30.5]]
    assert listed[0]['setup']['ovenF'] == 250

    # Another account can't read the cooks or take an id.
    assert theirs.get('/chefs/cooks', params={'equipment': 'oven:still'}).json() == []
    assert theirs.put(f"/chefs/cooks/{fan['id']}", json=fan).status_code == 409
    assert sql(f"SELECT count(*) FROM public.chefs_cooks WHERE user_id='{alice}'") == str(LATEST + 3)

    # Forgetting the still oven leaves the fan's cooks.
    assert mine.delete('/chefs/cooks', params={'equipment': 'oven:still'}).status_code == 204
    assert mine.get('/chefs/cooks', params={'equipment': 'oven:still'}).json() == []
    assert len(Store(client).latest(alice, 'oven:fan')) == 1

    assert sql('SET ROLE service_role; SELECT public.chefs_readiness();') == 't'
    assert sql('SET ROLE service_role; SELECT public.dice_release_readiness();') == 't'
    for role in ('anon', 'authenticated'):
        denied = subprocess.run(['psql', os.environ['DB_URL'], '-X', '-Atq', '-c',
                                 f'SET ROLE {role}; SELECT count(*) FROM public.chefs_cooks;'],
                                text=True, capture_output=True, timeout=30)
        assert 'permission denied' in denied.stderr
