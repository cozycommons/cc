from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from admin import cloudflare
from admin.routes import router


@pytest.fixture
def api(monkeypatch):
    cloudflare.clear_cache()
    monkeypatch.delenv('CLOUDFLARE_ACCOUNT_ID', raising=False)
    monkeypatch.delenv('CLOUDFLARE_ANALYTICS_API_TOKEN', raising=False)
    monkeypatch.delenv('CLOUDFLARE_API_TOKEN', raising=False)
    app = FastAPI()
    app.include_router(router, prefix='/admin')
    app.state.analytics_supabase = MagicMock()
    user = SimpleNamespace(
        id=str(uuid4()),
        email='qa@example.invalid',
        email_confirmed_at='now',
        is_anonymous=False,
        app_metadata={'commons_admin': True},
    )
    app.state.analytics_supabase.auth.get_user.return_value.user = user
    app.state.analytics_supabase.rpc.return_value.execute.return_value.data = 'admin'
    return TestClient(app), app, user


def _response(status_code=200, payload=None):
    resp = MagicMock()
    resp.status_code = status_code
    resp.json.return_value = payload if payload is not None else {}
    return resp


def _introspection_responses(active_desc='Active wall-clock time in microseconds'):
    account_probe = {
        'data': {
            '__type': {
                'fields': [
                    {'name': 'workersInvocationsAdaptive', 'type': {'name': None, 'ofType': {'name': 'Workers'}}},
                    {'name': 'durableObjectsInvocationsAdaptiveGroups', 'type': {'name': None, 'ofType': {'name': 'DoInv'}}},
                    {'name': 'durableObjectsPeriodicGroups', 'type': {'name': None, 'ofType': {'name': 'DoPeriodic'}}},
                    {'name': 'durableObjectsStorageGroups', 'type': {'name': None, 'ofType': {'name': 'DoStorage'}}},
                ],
            },
        },
    }
    type_fields = {
        'data': {
            'periodic': {
                'fields': [
                    {
                        'name': 'sum',
                        'type': {
                            'name': 'DoPeriodicSum',
                            'fields': [
                                {'name': 'activeTime', 'description': active_desc},
                                {'name': 'rowsRead', 'description': 'Rows read'},
                                {'name': 'rowsWritten', 'description': 'Rows written'},
                            ],
                        },
                    },
                ],
            },
            'storage': {
                'fields': [
                    {
                        'name': 'max',
                        'type': {
                            'name': 'DoStorageMax',
                            'fields': [{'name': 'storedBytes', 'description': 'Stored bytes'}],
                        },
                    },
                ],
            },
            'sqlStorage': None,
        },
    }
    return _response(200, account_probe), _response(200, type_fields)


def _mock_httpx(monkeypatch, responses):
    client = MagicMock()
    client.__enter__.return_value = client
    client.post.side_effect = list(responses)
    monkeypatch.setattr(cloudflare.httpx, 'Client', lambda **kwargs: client)
    return client


def test_cloudflare_usage_requires_admin(api):
    client, app, _ = api
    headers = {'Authorization': 'Bearer valid'}
    assert client.get('/admin/cloudflare-usage').status_code == 401
    app.state.analytics_supabase.rpc.return_value.execute.return_value.data = 'member'
    assert client.get('/admin/cloudflare-usage', headers=headers).status_code == 403
    app.state.analytics_supabase.rpc.return_value.execute.return_value.data = 'admin'
    response = client.get('/admin/cloudflare-usage', headers=headers)
    assert response.status_code == 200
    assert response.headers['Cache-Control'] == 'private, no-store'
    assert response.json()['configured'] is False
    assert response.json()['status'] == 'unconfigured'


def test_cloudflare_usage_computes_green_yellow_red_and_caches(api, monkeypatch):
    client, _, _ = api
    headers = {'Authorization': 'Bearer valid'}
    monkeypatch.setenv('CLOUDFLARE_ACCOUNT_ID', '0123456789abcdef0123456789abcdef')
    monkeypatch.setenv('CLOUDFLARE_ANALYTICS_API_TOKEN', 'secret-cf-token')

    probe_resp, fields_resp = _introspection_responses()
    usage_payload = {
        'data': {
            'viewer': {
                'accounts': [{
                    'workers': [{'sum': {'requests': 12_000}}],
                    'doInvocations': [{'sum': {'requests': 55_000}}],
                    'doPeriodic': [{'sum': {
                        # 80,000 s active * 0.125 GB = 10,000 GB-s -> 76.9% (red)
                        'activeTime': 80_000 * 1_000_000,
                        'rowsRead': 1_250_000,
                        'rowsWritten': 52_000,
                    }}],
                    'doStorage': [
                        {'dimensions': {'date': '2026-12-26'}, 'max': {'storedBytes': 900_000_000}},
                        {'dimensions': {'date': '2026-12-27'}, 'max': {'storedBytes': 250_000_000}},
                    ],
                }],
            },
        },
    }
    refreshed_payload = {
        'data': {
            'viewer': {
                'accounts': [{
                    'workers': [{'sum': {'requests': 500}}],
                    'doInvocations': [{'sum': {'requests': 100}}],
                    'doPeriodic': [{'sum': {'activeTime': 1_000_000, 'rowsRead': 50, 'rowsWritten': 10}}],
                    'doStorage': [{'dimensions': {'date': '2026-12-27'}, 'max': {'storedBytes': 10_000}}],
                }],
            },
        },
    }
    upstream = _mock_httpx(monkeypatch, [probe_resp, fields_resp, _response(200, usage_payload), _response(200, refreshed_payload)])

    first = client.get('/admin/cloudflare-usage', headers=headers)
    assert first.status_code == 200
    body = first.json()
    assert body['configured'] is True
    assert body['status'] == 'red'
    by_key = {item['key']: item for item in body['metrics']}
    assert by_key['do_requests']['status'] == 'yellow'
    assert by_key['do_requests']['percent'] == 55.0
    assert by_key['do_duration']['used'] == 10_000.0
    assert by_key['do_duration']['status'] == 'red'
    assert by_key['do_rows_read']['status'] == 'green'
    assert by_key['do_rows_written']['status'] == 'yellow'
    assert by_key['do_storage']['used'] == 250_000_000
    assert by_key['do_storage']['status'] == 'green'
    assert by_key['worker_requests']['status'] == 'green'
    assert upstream.post.call_count == 3

    # Cached second call hits zero upstream calls.
    second = client.get('/admin/cloudflare-usage', headers=headers)
    assert second.status_code == 200
    assert upstream.post.call_count == 3

    # refresh=true bypasses response cache (reusing cached schema plan -> 1 call).
    refreshed = client.get('/admin/cloudflare-usage?refresh=true', headers=headers)
    assert refreshed.status_code == 200
    assert refreshed.json()['status'] == 'green'
    assert upstream.post.call_count == 4


def test_cloudflare_usage_supports_seconds_unit_and_rows_fallback(monkeypatch):
    cloudflare.clear_cache()
    monkeypatch.setenv('CLOUDFLARE_ACCOUNT_ID', 'abcdef0123456789abcdef0123456789')
    monkeypatch.setenv('CLOUDFLARE_API_TOKEN', 'secret-cf-token')

    probe_resp, fields_resp = _introspection_responses(active_desc='Active time in seconds')
    rows_error = _response(200, {'errors': [{'message': 'unknown field rowsRead'}]})
    fallback_ok = _response(200, {
        'data': {
            'viewer': {
                'accounts': [{
                    'workers': [{'sum': {'requests': 1000}}],
                    'doInvocations': [{'sum': {'requests': 200}}],
                    'doPeriodic': [{'sum': {'activeTime': 800}}],
                    'doStorage': [{'dimensions': {'date': '2026-12-26'}, 'max': {'storedBytes': 5_000_000}}],
                }],
            },
        },
    })
    _mock_httpx(monkeypatch, [probe_resp, fields_resp, rows_error, fallback_ok])

    result = cloudflare.fetch_cloudflare_usage(now=datetime(2026, 12, 27, 0, 5, tzinfo=timezone.utc))
    by_key = {item['key']: item for item in result['metrics']}
    assert result['status'] == 'green'
    assert by_key['do_duration']['used'] == 100.0
    assert by_key['do_storage']['used'] == 5_000_000
    assert by_key['do_rows_read']['status'] == 'unknown'
    assert by_key['do_rows_written']['status'] == 'unknown'


def test_cloudflare_usage_hides_upstream_errors_and_secrets(api, monkeypatch):
    client, _, _ = api
    headers = {'Authorization': 'Bearer valid'}
    monkeypatch.setenv('CLOUDFLARE_ACCOUNT_ID', '0123456789abcdef0123456789abcdef')
    monkeypatch.setenv('CLOUDFLARE_ANALYTICS_API_TOKEN', 'super-secret-cf-token')

    upstream = MagicMock()
    upstream.__enter__.return_value = upstream
    upstream.post.side_effect = httpx.ConnectError('failed with super-secret-cf-token')
    monkeypatch.setattr(cloudflare.httpx, 'Client', lambda **kwargs: upstream)

    response = client.get('/admin/cloudflare-usage', headers=headers)
    assert response.status_code == 503
    assert 'super-secret-cf-token' not in response.text
    assert response.json()['detail'] == 'Cloudflare usage is temporarily unavailable.'
