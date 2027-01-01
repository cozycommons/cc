import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from analytics import _buckets, router as tracking
from sousvide.cors import ChefsComputeCors
from sousvide.routes import router

CHEFS = 'https://chefs.cozycommons.dev'
COMMONS = 'https://cozycommons.dev'


@pytest.fixture
def client():
    app = FastAPI()
    app.include_router(router, prefix='/sousvide')
    app.include_router(tracking, prefix='/track')
    _buckets.clear()
    app.add_middleware(ChefsComputeCors, commons_origins=[COMMONS, CHEFS])
    return TestClient(app)


@pytest.mark.parametrize('path', ['/sousvide/calibrate', '/sousvide/tune', '/sousvide/forecast', '/track/events'])
def test_chefs_can_preflight_json_and_read_validation_errors(client, path):
    headers = {'Origin': CHEFS}
    preflight = client.options(path, headers={**headers, 'Access-Control-Request-Method': 'POST',
                                              'Access-Control-Request-Headers': 'content-type'})
    assert preflight.status_code == 200
    assert preflight.headers['access-control-allow-origin'] == CHEFS
    assert 'access-control-allow-credentials' not in preflight.headers
    response = client.post(path, json={}, headers=headers)
    assert response.status_code == 422
    assert response.headers['access-control-allow-origin'] == CHEFS
    assert 'access-control-allow-credentials' not in response.headers


def test_chefs_can_read_plan_and_calendar(client):
    plan = client.get('/sousvide/plan?thickness_mm=12', headers={'Origin': CHEFS})
    assert plan.status_code == 200
    assert plan.json()['classic']['minutes'] > 0
    assert plan.headers['access-control-allow-origin'] == CHEFS
    calendar = client.get('/sousvide/alarm.ics?start=1800000000&at=10&what=Pull', headers={'Origin': CHEFS})
    assert calendar.status_code == 200
    assert calendar.headers['content-type'].startswith('text/calendar')
    assert calendar.headers['access-control-allow-origin'] == CHEFS
    assert 'SUMMARY:Pull' in calendar.text


@pytest.mark.parametrize(('path', 'method', 'requested_headers'), [
    ('/account', 'GET', ''),
    ('/sousvide/probe/stream', 'GET', ''),
    ('/sousvide/plan', 'POST', 'content-type'),
    ('/sousvide/tune', 'POST', 'authorization'),
    ('/track/events', 'POST', 'authorization'),
    ('/track/pageview', 'POST', 'content-type'),
])
def test_chefs_cannot_preflight_unrelated_routes_methods_or_credentials(client, path, method, requested_headers):
    headers = {'Origin': CHEFS, 'Access-Control-Request-Method': method}
    if requested_headers:
        headers['Access-Control-Request-Headers'] = requested_headers
    assert client.options(path, headers=headers).status_code == 400


def test_other_origins_keep_the_commons_policy(client):
    url = '/sousvide/plan?thickness_mm=0'
    commons = client.get(url, headers={'Origin': COMMONS})
    assert commons.headers['access-control-allow-origin'] == COMMONS
    assert commons.headers['access-control-allow-credentials'] == 'true'
    unrelated = client.get(url, headers={'Origin': 'https://unrelated.example'})
    assert 'access-control-allow-origin' not in unrelated.headers
