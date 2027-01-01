import json

import httpx
import pytest
from fastmcp import Client
from fastmcp.exceptions import ToolError
from fastmcp.server.auth import AccessToken

from cc_mcp import server
from cc_mcp.registry import PROVIDERS
from tests.test_commons_agent_tools import Database
from workout_mcp import agent_tools

TOKEN = 'synthetic-workout-bearer'
SECRET = 'c' * 64


@pytest.fixture
def workout(monkeypatch):
    db = Database()
    db.settings[(db.user.id, 'workout')] = {'user_id': db.user.id, 'project_id': 'workout', 'enabled': True}
    token = AccessToken(token=TOKEN, client_id='test', scopes=[server.READ_SCOPE, server.EDIT_SCOPE])
    monkeypatch.setattr(server, 'get_access_token', lambda: token)
    monkeypatch.setenv('APPS_MANAGER_CALLER_SECRET', SECRET)
    monkeypatch.delenv('WORKOUT_APP_URL', raising=False)
    calls = []

    def upstream(request):
        assert request.url.host == 'workout.cozycommons.dev'
        assert request.headers['authorization'] == f'Bearer {TOKEN}'
        assert request.headers['x-commons-apps-caller'] == SECRET
        assert 'x-commons-app-user' not in request.headers
        calls.append(request)
        path = request.url.path.removeprefix('/api/workout')
        if path == '/sql':
            data = json.loads(request.content)
            if data['mode'] == 'write':
                return httpx.Response(200, json={'mode': 'write', 'bookmark': 'pre-write', 'rows_written': 1, 'rows': []})
            return httpx.Response(200, json={'mode': 'read', 'rows': [{'value': data['params'][0]}]})
        if path in {'/exercises', '/exercises/detail'} and request.method == 'GET':
            return httpx.Response(200, json=[{'id': 'bench', 'name': 'Bench Press'}, {'id': 'squat', 'name': 'Squat'}])
        if path == '/exercises/preferences' and request.method == 'GET':
            return httpx.Response(200, json=[{'exercise_id': 'bench', 'is_enabled': True}])
        if path == '/activity/log':
            return httpx.Response(200, json=[])
        return httpx.Response(200, json={'status': 'ok'})

    monkeypatch.setattr(agent_tools, '_make_client', lambda: httpx.AsyncClient(
        transport=httpx.MockTransport(upstream), follow_redirects=False,
    ))
    return server.build_server(db, PROVIDERS), calls


@pytest.mark.asyncio
async def test_workout_registry_and_sql_preview(workout):
    mcp, calls = workout
    async with Client(mcp) as client:
        tools = {tool.name: tool for tool in await client.list_tools() if tool.name.startswith('workout_')}
        assert tools.keys() == agent_tools.provider.tools.keys()
        assert all(tool.inputSchema['additionalProperties'] is False for tool in tools.values())
        assert tools['workout_overview'].annotations.readOnlyHint
        assert tools['workout_sql'].annotations.destructiveHint
        assert tools['workout_update_activity'].annotations.destructiveHint

        sql = 'UPDATE workout_rows SET payload = ?'
        preview = await client.call_tool('workout_sql', {'sql': sql, 'mode': 'write', 'params': ['{}']})
        assert preview.data['dry_run'] is True
        assert 'Confirm' in preview.data['message']
        assert not calls

        read = await client.call_tool('workout_sql', {'sql': 'SELECT ? AS value', 'params': [42]})
        assert read.data['rows'] == [{'value': 42}]
        assert json.loads(calls[-1].content) == {'sql': 'SELECT ? AS value', 'mode': 'read', 'params': [42]}

        commit = await client.call_tool('workout_sql', {'sql': sql, 'mode': 'write', 'dry_run': False})
        assert commit.data == {'mode': 'write', 'bookmark': 'pre-write', 'rows_written': 1, 'rows': []}
        assert json.loads(calls[-1].content) == {'sql': sql, 'mode': 'write', 'params': []}


@pytest.mark.asyncio
@pytest.mark.parametrize(('tool', 'arguments'), [
    ('workout_sql', {'sql': 'SELECT 1', 'user_id': 'foreign'}),
    ('workout_sql', {'sql': 'SELECT 1', 'dry_run': 'false'}),
    ('workout_sql', {'sql': 'SELECT ?', 'params': [True]}),
    ('workout_log_activity', {'activity_type': 'muay_thai',
                              'entry': {'date': '2026-12-09', 'duration_minutes': 30, 'unknown': 1}}),
    ('workout_log_activity', {'activity_type': 'lift',
                              'entry': {'date': '2026-12-09', 'duration_minutes': 30}}),
    ('workout_activity_log', {'start_date': '2026-12-09'}),
    ('workout_update_activity', {'action': 'delete', 'activity_id': '..'}),
    ('workout_manage_exercise', {'action': 'update', 'exercise_id': 'bench', 'exercise': {'name': 'Wrong shape'}}),
    ('workout_active_session', {'action': 'clear', 'session': {'session_id': 's1', 'session': {}}}),
])
async def test_workout_rejects_bad_arguments_before_egress(workout, tool, arguments):
    mcp, calls = workout
    async with Client(mcp) as client:
        with pytest.raises(ToolError):
            await client.call_tool(tool, arguments)
    assert not calls


@pytest.mark.asyncio
async def test_workout_static_routes_forward_the_typed_payloads(workout):
    mcp, calls = workout
    async with Client(mcp) as client:
        await client.call_tool('workout_overview', {'reference_date': '2026-12-09'})
        assert {(r.method, r.url.path) for r in calls} == {
            ('GET', '/api/workout/profile'), ('GET', '/api/workout/session/active'),
            ('GET', '/api/workout/activity/log'), ('POST', '/api/workout/calendar/weekly-summary'),
        }
        assert next(r for r in calls if r.url.path.endswith('/activity/log')).url.params['limit'] == '10'
        assert json.loads(next(r for r in calls if r.url.path.endswith('/weekly-summary')).content) == {
            'reference_date': '2026-12-09',
        }
        exercises = await client.call_tool('workout_exercises', {'query': 'Bench'})
        assert exercises.data == {'exercises': [{'id': 'bench', 'name': 'Bench Press'}],
                                  'preferences': [{'exercise_id': 'bench', 'is_enabled': True}]}
        assert any(r.url.path.endswith('/exercises/detail') for r in calls)

        for tool, args, method, path in [
            ('workout_log_activity', {'activity_type': 'run', 'entry': {
                'date': '2026-12-09', 'distance': 3, 'duration_minutes': 30,
            }}, 'POST', '/activity/run'),
            ('workout_log_activity', {'activity_type': 'muay_thai', 'entry': {
                'date': '2026-12-09', 'duration_minutes': 30,
            }}, 'POST', '/activity/muay-thai'),
            ('workout_log_activity', {'activity_type': 'lift', 'entry': {
                'date': '2026-12-09', 'session_id': 's1', 'started_at': '2026-12-09T12:00',
                'finished_at': '2026-12-09T13:00', 'completed_sets': [{'exercise_id': 'bench', 'set_number': 1}],
            }}, 'POST', '/session/complete'),
            ('workout_update_activity', {'action': 'update', 'activity_id': 'a1', 'patch': {
                'date': '2026-12-09', 'activity_type': 'run', 'note': 'Easy run',
            }}, 'PATCH', '/activity/a1'),
            ('workout_update_activity', {'action': 'delete', 'activity_id': 'a1'}, 'DELETE', '/activity/a1'),
            ('workout_manage_exercise', {'action': 'create', 'exercise': {'name': 'New exercise'}}, 'POST', '/exercises'),
            ('workout_manage_exercise', {'action': 'update', 'exercise_id': 'bench', 'exercise': {'favorite': True}},
             'PATCH', '/exercises/bench'),
            ('workout_manage_exercise', {'action': 'preference', 'exercise_id': 'bench', 'is_enabled': False},
             'PUT', '/exercises/preferences'),
            ('workout_active_session', {'action': 'save', 'session': {'session_id': 's1', 'session': {}}},
             'PUT', '/session/active'),
            ('workout_active_session', {'action': 'clear', 'session_id': 's1'}, 'DELETE', '/session/active'),
        ]:
            await client.call_tool(tool, args)
            assert calls[-1].method == method
            assert calls[-1].url.path == '/api/workout' + path
        assert calls[-1].url.params['session_id'] == 's1'


@pytest.mark.asyncio
@pytest.mark.parametrize('bad_url', ['http://workout.cozycommons.dev', 'https://workout.cozycommons.dev.evil.test',
                                    'https://workout.cozycommons.dev@evil.test', 'https://workout.cozycommons.dev/path'])
async def test_workout_refuses_other_origins(workout, monkeypatch, bad_url):
    mcp, calls = workout
    monkeypatch.setenv('WORKOUT_APP_URL', bad_url)
    async with Client(mcp) as client:
        with pytest.raises(ToolError, match='not configured'):
            await client.call_tool('workout_sql', {'sql': 'SELECT 1'})
    assert not calls
