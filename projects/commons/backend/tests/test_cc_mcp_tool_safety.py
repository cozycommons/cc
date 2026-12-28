"""Every tool on /mcp, enumerated from the live registry, passes the same safety gates.

A new provider or tool fails here until it has a fixture below: valid arguments
for each tool, and either arguments that target another user's resource or a
stated reason the tool has none. Calls go through the full server, so the access
middleware, scope checks and the tool's own ownership checks all run.
"""
from contextvars import ContextVar
from copy import deepcopy
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import Callable
from uuid import uuid4

import pytest
import pytest_asyncio
from fastmcp import Client
from fastmcp.exceptions import ToolError
from fastmcp.server.auth import AccessToken

from cc_mcp.cozy_apps import CATALOG, tool_name
from cc_mcp.registry import PROVIDERS
from cc_mcp.server import COMMONS, EDIT_SCOPE, LEVEL_SCOPE, READ_SCOPE, build_server
from tests import beli_fakes, espn_fakes, partiful_fakes, resy_fakes
from tests.test_commons_agent_tools import Database, expense_args, repayment_args


@dataclass(frozen=True)
class Fixture:
    args: Callable[[Database], dict]
    foreign: Callable[[Database, pytest.MonkeyPatch], dict] = lambda db, monkeypatch: {}
    foreign_error: str | dict[str, str] = ''
    no_resource: dict = field(default_factory=dict)


def trips_foreign(db, _monkeypatch):
    db.row['member_user_ids'] = [str(uuid4())]
    return {'get_trip_overview': {'trip_id': db.row['id']}, 'add_expense': expense_args(db, dry_run=False),
            'record_repayment': repayment_args(db, dry_run=False)}


PLAN_ID = str(uuid4())


def plans_foreign(_db, monkeypatch):
    document = {'id': PLAN_ID, 'owner_id': str(uuid4()), 'revision': 1, 'scene': {}}
    monkeypatch.setattr('floor_planner.agent_tools.get_document', lambda client, plan_id: document)
    monkeypatch.setattr('floor_planner.agent_tools.document_access', lambda client, document, user: None)
    return {'get_floor_plan': {'plan_id': PLAN_ID},
            'edit_floor_plan': {'plan_id': PLAN_ID, 'expected_revision': 1, 'operations': []}}


def beli_foreign(db, _monkeypatch):
    # Another user's linked account: the caller is unlinked.
    beli_fakes.add_account(db, owner=str(uuid4()))
    return {'get_restaurant_recs': {'neighborhood': 'West Village'},
            'save_restaurant': {'name': 'Synthetic Bistro', 'idempotency_key': 'save-1', 'dry_run': False}}


def resy_foreign(db, _monkeypatch):
    # The caller is linked to their own Resy account; the targets belong to another linked user.
    resy_fakes.add_account(db, owner=db.user.id)
    other, _token = resy_fakes.add_account(db, owner=str(uuid4()))
    theirs = resy_fakes.add_reservation(db, other['email'])
    stale = {'terms_id': '0' * 16, 'dry_run': False}
    return {'book_resy_table': {**RESY_BOOK, 'payment_method_id': db.resy_cards[other['email']][0]['id'], **stale},
            'cancel_resy_reservation': {'reservation_id': theirs['reservation_id'], 'idempotency_key': 'cancel-1',
                                        **stale}}


def partiful_foreign(db, _monkeypatch):
    # The caller is linked to their own Partiful account; the event belongs to another linked user.
    partiful_fakes.add_account(db, owner=db.user.id)
    other, _token = partiful_fakes.add_account(db, owner=str(uuid4()))
    return {'get_partiful_events': {'event_id': db.partiful_events[other['uid']]['hosted'][0]['id']}}


def espn_foreign(db, _monkeypatch):
    # The caller is linked to their own ESPN account; the edit and player belong to another linked user.
    espn_fakes.add_account(db, owner=db.user.id)
    other, _token = espn_fakes.add_account(db, owner=str(uuid4()))
    theirs = espn_fakes.add_edit(db, other)
    return {'get_fantasy_activity': {'kind': 'roster_edits', 'proposal_id': theirs['id']},
            'propose_fantasy_change': {'kind': 'roster_edit', 'drop_player_id': espn_fakes.RIVAL_STAR},
            'approve_fantasy_change': {'kind': 'roster_edit', 'proposal_id': theirs['id'],
                                       'idempotency_key': 'approve-1', 'dry_run': False}}


def spotify_foreign(db, _monkeypatch):
    # Another user's linked Spotify account: the caller is unlinked.
    db.spotify_accounts.append({
        'id': str(uuid4()), 'label': 'other', 'spotify_user_id': 'sp-other',
        'owner_user_id': str(uuid4()), 'last_polled_at': None,
    })
    return {
        'get_spotify_me': {},
        'get_spotify_top_tracks': {},
        'get_spotify_top_artists': {},
        'get_spotify_top_podcasts': {},
        'get_spotify_summary': {},
    }


def arcade_foreign(db, monkeypatch):
    # Another admin's staged upload: the caller, also an admin, cannot publish it.
    from arcade import agent_tools
    from arcade.package_store import PackageStore
    from tests.test_arcade_agent_tools import Client
    client = Client()
    other = str(uuid4())
    client.objects[f'uploads/{other}/{"c" * 32}.tar.gz'] = b'theirs'
    monkeypatch.setattr(agent_tools, 'store_for', lambda _client: PackageStore(client))
    monkeypatch.setattr(agent_tools, 'user_role', lambda _client, _user: 'admin')
    return {'arcade_publish': {'upload_id': 'c' * 32, 'sha256': 'd' * 64, 'dry_run': False}}


def coach_foreign(db, monkeypatch):
    # Another user's staged replay upload and match: the caller cannot finalize or pin them.
    from coach import agent_tools as coach_tools
    from coach.replays import CoachReplayStore
    from tests.test_coach import FakeSupabase
    fake = FakeSupabase()
    other = str(uuid4())
    upload_id = 'a' * 32
    fake.tables['coach_replay_uploads'] = [{
        'upload_id': upload_id, 'user_id': other, 'game_id': 'valorant', 'match_id': 'match-foreign',
        'object_key': f'uploads/{other}/{upload_id}.json.gz', 'expected_sha256': 'b' * 64,
        'expected_bytes': 64, 'status': 'pending', 'expires_at': '2099-01-01T00:00:00+00:00',
    }]
    fake.tables['coach_matches'] = [{
        'user_id': other, 'game_id': 'valorant', 'match_id': 'match-foreign',
        'has_replay': True, 'replay_pinned': False,
    }]
    monkeypatch.setattr(coach_tools, 'replays_for', lambda _client: CoachReplayStore(fake))
    monkeypatch.setattr(coach_tools, 'store_for', lambda _client: coach_tools.CoachStore(fake))
    return {
        'coach_finalize_replay': {'upload_id': upload_id},
        'coach_pin_replay': {'match_id': 'match-foreign', 'pinned': True},
        'coach_analyze_match': {'match_id': 'match-foreign'},
    }


ESPN_APPROVE = {'kind': 'roster_edit', 'proposal_id': str(uuid4()), 'idempotency_key': 'approve-1'}
ESPN_PROPOSE = {'kind': 'roster_edit', 'add_player_id': espn_fakes.FREE_AGENT, 'drop_player_id': espn_fakes.DROP}

RESY_BOOK = {'venue_id': resy_fakes.VENUE_ID, 'date': resy_fakes.day(), 'desired_time': '19:00',
             'idempotency_key': 'book-1'}


def chat_foreign(_db, monkeypatch):
    import httpx
    from cc_mcp import chat_tools

    def refuse(request):
        return httpx.Response(403, json={'error': {'code': 'forbidden', 'message': 'This account does not have access to Cozy Chat.'}})

    orig = chat_tools._make_client
    monkeypatch.setattr('cc_mcp.chat_tools._make_client', lambda: orig(transport=httpx.MockTransport(refuse)))
    return {
        'chat_read_thread': {'message_id': 'msg-foreign'},
        'chat_read_attachment': {'message_id': 'msg-foreign', 'attachment_id': 'a' * 22},
        'chat_edit_or_delete_message': {'message_id': 'msg-foreign', 'revision': 1, 'action': 'edit', 'text': 'hi'},
        'chat_react_or_label': {'message_id': 'msg-foreign', 'emoji': 'thumbs_up'},
        'chat_update_task': {'task_id': 'task-foreign', 'action': 'claim'},
    }


def app_fixture(app, actions):
    examples = {tool_name(app, action): spec["example"] for action, spec in actions.items()}

    def denied(db, monkeypatch):
        import httpx
        from cc_mcp import cozy_apps

        def reject(request):
            assert request.headers["authorization"] == "Bearer synthetic"
            assert request.url.host == f"{app}.cozycommons.dev"
            return httpx.Response(403)

        make_client = cozy_apps._make_client
        monkeypatch.setenv("APPS_MANAGER_CALLER_SECRET", "fixture" * 8)
        monkeypatch.setattr(cozy_apps, "_make_client", lambda: make_client(transport=httpx.MockTransport(reject)))
        return examples

    return Fixture(args=lambda db: examples, foreign=denied, foreign_error="do not have access")


HOME_SET = {'entity_ids': ['light.other'], 'state': 'on', 'idempotency_key': 'test'}


def home_foreign(db, monkeypatch):
    from tests.test_smart_home_commands import HomeDB

    homes = HomeDB()
    homes.pair(str(uuid4()), entity='light.other')
    homes.pair(db.user.id)
    original = db.table
    monkeypatch.setattr(db, 'table', lambda name: homes.table(name) if name in homes.tables else original(name))
    return {'set_home_devices': HOME_SET}


FIXTURES = {
    'smart-home': Fixture(
        args=lambda db: {'get_home': {}, 'set_home_devices': HOME_SET},
        foreign=home_foreign, foreign_error='not in your home',
        no_resource={'get_home': 'The signed-in user selects the only readable home. No arguments.'},
    ),
    'factory-admin': Fixture(
        args=lambda db: {'factory_admin_connection': {}, 'factory_admin_result': {'request_id': PLAN_ID},
                         'factory_admin_prepare': {'operation': 'people_search', 'arguments': {}}},
        foreign=lambda db, monkeypatch: {'factory_admin_result': {'request_id': PLAN_ID}},
        no_resource={'factory_admin_connection': 'Returns only the calling OAuth connection identifier.',
                     'factory_admin_prepare': 'Formats an unexecuted proposal for the calling connection only.'},
        foreign_error='dedicated Commons OAuth installation',
    ),
    **{app: app_fixture(app, actions) for app, actions in CATALOG.items()},
    'vital': Fixture(
        args=lambda db: {'vital_now': {}, 'vital_week': {}},
        no_resource=dict.fromkeys(('vital_now', 'vital_week'), 'Reads shared public Brooklyn occupancy data.'),
    ),
    'perf': Fixture(
        args=lambda db: {'perf_inbox': {}, 'perf_issue': {'issue_id': 'PERF-1'}, 'perf_code': {'code': 'CZ-CJF7-A8W5'}, 'perf_slo': {}},
        no_resource=dict.fromkeys(('perf_inbox', 'perf_issue', 'perf_code', 'perf_slo'),
                                  'One shared inbox without names of players. The Apps edge lets in only members of the Perf app.'),
    ),
    'sprout': Fixture(
        args=lambda db: {
            'sprout_overview': {},
            'sprout_phrase_packs': {},
            'sprout_search_corpus': {},
            'sprout_tutor_brief': {},
            'sprout_ingest_corpus': {'items': [{'language': 'cantonese', 'text': '唔該借借'}]},
            'sprout_review_card': {'card_id': 'card-1', 'rating': 3},
            'sprout_list_cards': {},
            'sprout_create_card': {'english': 'Excuse me', 'canto_trad': '唔該借借'},
            'sprout_delete_card': {'card_id': 'card-1', 'dry_run': False},
            'sprout_delete_corpus_item': {'item_id': 'item-1', 'dry_run': False},
            'sprout_save_level_set': {'lane': 'cantonese', 'ear_band': 2, 'tone_score': 70, 'read_band': 1, 'speak_band': 2},
            'sprout_save_tutor_session': {'lane': 'cantonese', 'title': 'Example', 'raw_notes': '唔該借借'},
            'sprout_set_course_progress': {'lesson_id': 'lesson-1', 'course_id': 'course-1', 'completed': True},
        },
        no_resource={
            name: 'Sprout reads the learner from the signed-in bearer, including for supplied card, corpus and lesson IDs.'
            for name in ('sprout_overview', 'sprout_phrase_packs', 'sprout_search_corpus', 'sprout_tutor_brief',
                         'sprout_ingest_corpus', 'sprout_review_card', 'sprout_list_cards', 'sprout_create_card',
                         'sprout_delete_card', 'sprout_delete_corpus_item', 'sprout_save_level_set',
                         'sprout_save_tutor_session', 'sprout_set_course_progress')
        },
    ),
    'workout': Fixture(
        args=lambda db: {
            'workout_overview': {},
            'workout_exercises': {},
            'workout_activity_log': {},
            'workout_log_activity': {'activity_type': 'run', 'entry': {
                'date': '2026-12-09', 'distance': 3, 'duration_minutes': 30,
            }},
            'workout_update_activity': {'action': 'delete', 'activity_id': 'example'},
            'workout_manage_exercise': {'action': 'create', 'exercise': {'name': 'Example'}},
            'workout_active_session': {'action': 'get'},
            'workout_sql': {'sql': 'SELECT 1'},
        },
        no_resource={
            name: 'The signed-in bearer determines the sole Durable Object, including for supplied record IDs and SQL.'
            for name in ('workout_overview', 'workout_exercises', 'workout_activity_log', 'workout_log_activity',
                         'workout_update_activity', 'workout_manage_exercise', 'workout_active_session', 'workout_sql')
        },
    ),
    'chat': Fixture(
        args=lambda db: {
            'chat_list_channels': {},
            'chat_read_threads': {'channel': 'general'},
            'chat_read_thread': {'message_id': 'msg-1'},
            'chat_read_attachment': {'message_id': 'msg-1', 'attachment_id': 'a' * 22},
            'chat_upload_attachment': {'filename': 'notes.txt', 'content_base64': 'aGk='},
            'chat_list_tasks': {},
            'chat_create_channel': {'path': 'deploys'},
            'chat_post_message': {'channel': 'general', 'text': 'hello'},
            'chat_edit_or_delete_message': {'message_id': 'msg-1', 'revision': 1, 'action': 'edit', 'text': 'updated'},
            'chat_react_or_label': {'message_id': 'msg-1', 'emoji': 'thumbs_up'},
            'chat_update_task': {'task_id': 'task-1', 'action': 'claim'},
        },
        foreign=chat_foreign,
        foreign_error='does not have access to Cozy Chat',
        no_resource={
            'chat_list_channels': 'Board enforces membership and channel permissions from the caller token',
            'chat_read_threads': 'Board enforces channel read permissions from the caller token',
            'chat_list_tasks': 'Board enforces channel/task visibility from the caller token',
            'chat_create_channel': 'Board enforces member/admin channel creation permissions from the caller token',
            'chat_post_message': 'Board enforces channel post permissions from the caller token',
            'chat_upload_attachment': 'Creates a new upload under the signed-in Board principal; takes no existing resource ID',
        },
    ),
    COMMONS: Fixture(
        args=lambda db: {'whoami': {}, 'list_projects': {}, 'enable_project': {'project_id': 'trips'},
                         'disable_project': {'project_id': 'trips'},
                         'render_view': {'spec': {'root': 'r', 'elements': {'r': {'type': 'Divider', 'props': {}}}}}},
        no_resource={
            **dict.fromkeys(('whoami', 'list_projects', 'enable_project', 'disable_project'),
                            'acts only on the signed-in user'),
            'render_view': 'renders only the data supplied in the call',
        }),
    'arcade': Fixture(
        args=lambda db: {'arcade_versions': {}, 'arcade_performance': {}, 'arcade_load_performance': {},
                         'arcade_begin_upload': {},
                         'arcade_publish': {'upload_id': 'c' * 32, 'sha256': 'd' * 64},
                         'arcade_activate': {'digest': 'd' * 64},
                         'arcade_prune': {},
                         'arcade_publish_github': {'tag': 'v1', 'sha256': 'd' * 64},
                         'arcade_create_web_share': {'game': 'halo-ce'},
                         'arcade_list_web_shares': {},
                         'arcade_revoke_web_share': {'share_id': 'a' * 12},
                         'arcade_ephemeral_cache_status': {},
                         'arcade_ephemeral_cache_sweep': {'dry_run': True}},
        foreign=arcade_foreign, foreign_error='No uploaded archive',
        no_resource={'arcade_versions': 'one shared catalog, readable only by verified admins',
                     'arcade_performance': 'summarizes shared performance reports; only verified admins may read them',
                     'arcade_load_performance': 'summarizes shared load-time telemetry; only verified admins may read it',
                     'arcade_begin_upload': 'creates an upload under the caller’s own prefix',
                     'arcade_activate': 'versions are shared; only verified admins may switch them',
                     'arcade_prune': 'prunes shared storage blobs; only verified admins may prune them',
                     'arcade_publish_github': 'fetches allowlisted GitHub releases; only verified admins may publish them',
                     'arcade_create_web_share': 'mints shared short links for admin-installed web bundles; only verified admins may mint them',
                     'arcade_list_web_shares': 'lists shared web-bundle share metadata; only verified admins may read them',
                     'arcade_revoke_web_share': 'revokes shared web-bundle links; only verified admins may revoke them',
                     'arcade_ephemeral_cache_status': 'inspects shared VPS ephemeral asset cache; only verified admins may read it',
                     'arcade_ephemeral_cache_sweep': 'sweeps shared VPS ephemeral asset cache; only verified admins may run it'}),
    'coach': Fixture(
        args=lambda db: {
            'coach_list_maps': {},
            'coach_publish_map_github': {
                'tag': 'coach-valorant-maps-v2026.12.13',
                'asset_name': 'coach-valorant-bind.tar.gz',
                'sha256': 'd' * 64,
            },
            'coach_list_matches': {},
            'coach_begin_replay_upload': {
                'match_id': 'match-1',
                'expected_sha256': 'b' * 64,
                'expected_bytes': 1024,
            },
            'coach_finalize_replay': {'upload_id': 'a' * 32},
            'coach_pin_replay': {'match_id': 'match-1', 'pinned': True},
            'coach_set_profile': {'handle': 'Matt#NA1'},
            'coach_analyze_match': {'match_id': 'match-1'},
            'coach_get_playbook': {},
            'coach_update_cues': {'active_cues': [{'text': 'Stop before firing'}]},
        },
        foreign=coach_foreign,
        foreign_error={
            'coach_finalize_replay': 'No pending replay upload',
            'coach_pin_replay': 'not found for your account',
            'coach_analyze_match': 'is not stored',
        },
        no_resource={
            'coach_list_maps': 'shared installed map catalog visible to signed-in users',
            'coach_publish_map_github': 'fetches allowlisted private GitHub releases; only verified admins may publish them',
            'coach_list_matches': 'reads only the signed-in user’s own matches',
            'coach_begin_replay_upload': 'mints a single-use upload URL under the caller’s own prefix',
            'coach_set_profile': 'writes only the signed-in user’s own profile',
            'coach_get_playbook': 'reads only the signed-in user’s own playbooks',
            'coach_update_cues': 'writes only the signed-in user’s own cues',
        },
    ),
    'fridge': Fixture(
        args=lambda db: {
            'fridge_list_library': {},
            'fridge_cache_status': {},
            'fridge_nodes_status': {},
            'fridge_settings': {},
            'fridge_usage_metrics': {'days': 30},
        },
        no_resource={
            'fridge_list_library': 'reads only the signed-in user’s own published Fridge libraries',
            'fridge_cache_status': 'reads only the signed-in user’s own VPS hot-cache items and usage',
            'fridge_nodes_status': 'reads only the signed-in user’s own enrolled Fridge nodes',
            'fridge_settings': 'reads only the signed-in user’s own Fridge settings',
            'fridge_usage_metrics': 'reads only the signed-in user’s own aggregated usage and cost-savings metrics',
        },
    ),
    'trips': Fixture(
        args=lambda db: {'get_trip_overview': {'trip_id': db.row['id']}, 'add_expense': expense_args(db),
                         'record_repayment': repayment_args(db)},
        foreign=trips_foreign, foreign_error='not a member'),
    'floor-planner': Fixture(
        args=lambda db: {'list_floor_plans': {}, 'get_floor_plan': {'plan_id': PLAN_ID},
                         'describe_floor_plan_schema': {},
                         'edit_floor_plan': {'plan_id': PLAN_ID, 'expected_revision': 1, 'operations': []}},
        foreign=plans_foreign, foreign_error='Plan not found or you do not have access',
        no_resource={'list_floor_plans': 'lists only plans the user owns or was invited to',
                     'describe_floor_plan_schema': 'static schema'}),
    'beli': Fixture(
        args=lambda db: {'get_restaurant_recs': {'neighborhood': 'West Village'},
                         'save_restaurant': {'name': 'Synthetic Bistro', 'idempotency_key': 'save-1'}},
        foreign=beli_foreign,
        foreign_error={'get_restaurant_recs': 'Link your Beli account first',
                       'save_restaurant': 'Link your Beli account first'}),
    'resy': Fixture(
        args=lambda db: {'find_resy_tables': {'date': resy_fakes.day(), 'venue_id': resy_fakes.VENUE_ID},
                         'list_resy_reservations': {}, 'book_resy_table': RESY_BOOK,
                         'cancel_resy_reservation': {'reservation_id': 1, 'idempotency_key': 'cancel-1'}},
        foreign=resy_foreign,
        foreign_error={'book_resy_table': 'is not on your Resy account',
                       'cancel_resy_reservation': 'No reservation .* in your Resy account'},
        no_resource={'find_resy_tables': 'public venue availability, read with the caller’s own linked login',
                     'list_resy_reservations': 'lists only the caller’s own linked Resy account'}),
    'partiful': Fixture(
        args=lambda db: {'get_partiful_events': {}},
        foreign=partiful_foreign,
        foreign_error={'get_partiful_events': 'Event not found'}),
    'espn': Fixture(
        args=lambda db: {'get_fantasy_league': {}, 'get_fantasy_trends': {'kind': 'teams'},
                         'get_fantasy_activity': {'kind': 'roster_edits'}, 'propose_fantasy_change': ESPN_PROPOSE,
                         'approve_fantasy_change': ESPN_APPROVE},
        foreign=espn_foreign,
        foreign_error={'get_fantasy_activity': 'No roster edit .* in your ESPN account',
                       'propose_fantasy_change': 'is not on your roster',
                       'approve_fantasy_change': 'No roster edit .* in your ESPN account'},
        no_resource={'get_fantasy_league': 'reads only the league of the caller’s own linked cookies',
                     'get_fantasy_trends': 'reads only the league of the caller’s own linked cookies'}),
    'spotify': Fixture(
        args=lambda db: {
            'get_spotify_me': {},
            'get_spotify_top_tracks': {'limit': 5},
            'get_spotify_top_artists': {'limit': 5},
            'get_spotify_top_podcasts': {'days': 180, 'limit': 5},
            'get_spotify_summary': {'days': 180},
        },
        foreign=spotify_foreign,
        foreign_error='Link your Spotify account first',
    ),
}

CASES = [pytest.param(provider, tool, level, id=f'{provider.name}.{tool}')
         for provider in PROVIDERS for tool, level in provider.tools.items()]
PROJECTS = [provider for provider in PROVIDERS if provider.name != COMMONS]


@pytest.fixture(scope="module")
def registered_server():
    current = ContextVar("mcp_safety_case")

    class DatabaseProxy:
        __slots__ = ()

        def __getattr__(self, name):
            return getattr(current.get().db, name)

    mcp = build_server(DatabaseProxy(), PROVIDERS)
    return mcp, current, mcp.local_provider._components.copy()


@pytest_asyncio.fixture
async def server(monkeypatch, registered_server):
    mcp, current, registered = registered_server
    assert current.get(None) is None
    db = Database()
    db.user.email_confirmed_at = '2026-01-01T00:00:00Z'
    monkeypatch.setenv('CHAT_MEMBER_EMAILS', '')
    monkeypatch.setenv('CC_FACTORY_ADMIN_ACCOUNT_ID', db.user.id)
    monkeypatch.setattr('cc_mcp.factory_admin.user_role', lambda *_: 'member')
    original_rpc = db.rpc

    def rpc(name, args):
        if name == 'commons_check_project_access':
            assert args == {'p_project': 'chat', 'p_user_id': db.user.id}
            return SimpleNamespace(execute=lambda: SimpleNamespace(data='member'))
        return original_rpc(name, args)

    monkeypatch.setattr(db, 'rpc', rpc)
    beli_fakes.install(db, monkeypatch)
    resy_fakes.install(db, monkeypatch)
    partiful_fakes.install(db, monkeypatch)
    espn_fakes.install(db, monkeypatch)
    for provider in PROJECTS:
        db.settings[(db.user.id, provider.name)] = {'user_id': db.user.id, 'project_id': provider.name, 'enabled': True}
    holder = SimpleNamespace(token=AccessToken(token='synthetic', client_id='test', scopes=[READ_SCOPE, EDIT_SCOPE]))
    monkeypatch.setattr('cc_mcp.server.get_access_token', lambda: current.get().holder.token)

    async def call(tool, arguments):
        async with Client(mcp) as client:
            return await client.call_tool(tool, arguments)

    async def listed():
        async with Client(mcp) as client:
            return {tool.name for tool in await client.list_tools()}

    case = SimpleNamespace(db=db, holder=holder, call=call, listed=listed, mcp=mcp)
    binding = current.set(case)
    try:
        yield case
    finally:
        current.reset(binding)
        assert current.get(None) is None
        assert mcp.local_provider._components == registered
        assert mcp._lifespan_ref_count == 0
        for collection in await mcp._state_storage.collections():
            assert not await mcp._state_storage.keys(collection)


def unchanged(db, settings):
    assert db.commits == 0 and not db.receipts and db.settings == settings
    assert not db.beli_receipts and not db.beli_writes
    assert not any(row['owner_user_id'] == db.user.id for row in db.beli_accounts)
    assert not db.resy_receipts and not db.resy_sends
    assert not db.espn_receipts and not espn_fakes.sends(db)


def test_every_registered_tool_has_a_safety_fixture():
    for provider in PROVIDERS:
        assert provider.name in FIXTURES, f'Add a safety fixture for provider {provider.name}.'
        fixture = FIXTURES[provider.name]
        assert set(fixture.args(Database())) == set(provider.tools), f'{provider.name}: arguments for every tool'
        with pytest.MonkeyPatch.context() as monkeypatch:
            db = Database()
            beli_fakes.install(db, monkeypatch)
            resy_fakes.install(db, monkeypatch)
            partiful_fakes.install(db, monkeypatch)
            espn_fakes.install(db, monkeypatch)
            foreign = set(fixture.foreign(db, monkeypatch))
        assert foreign.isdisjoint(fixture.no_resource)
        assert foreign | set(fixture.no_resource) == set(provider.tools), \
            f'{provider.name}: a foreign-resource case or a stated reason for every tool'
        assert all(fixture.no_resource.values())


@pytest.mark.asyncio
@pytest.mark.parametrize('provider,tool,level', CASES)
async def test_no_token_is_refused(server, provider, tool, level):
    server.holder.token = None
    settings = dict(server.db.settings)
    with pytest.raises(ToolError, match='Sign in to Cozy Commons'):
        await server.call(tool, FIXTURES[provider.name].args(server.db)[tool])
    unchanged(server.db, settings)


@pytest.mark.asyncio
@pytest.mark.parametrize('provider,tool,level', [case for case in CASES if case.values[2] != 'signin'])
async def test_missing_scope_is_refused(server, provider, tool, level):
    scope = LEVEL_SCOPE[level]
    server.holder.token.scopes.remove(scope)
    settings = dict(server.db.settings)
    with pytest.raises(ToolError, match=f'Reconnect your agent to grant {scope}'):
        await server.call(tool, FIXTURES[provider.name].args(server.db)[tool])
    unchanged(server.db, settings)


@pytest.mark.asyncio
@pytest.mark.parametrize('provider,tool,level', [case for case in CASES if case.values[2] == 'edit'])
async def test_read_only_token_cannot_call_any_edit_tool(server, provider, tool, level):
    server.holder.token.scopes[:] = [READ_SCOPE]
    with pytest.raises(ToolError, match=EDIT_SCOPE):
        await server.call(tool, FIXTURES[provider.name].args(server.db)[tool])
    unchanged(server.db, server.db.settings)


@pytest.mark.asyncio
@pytest.mark.parametrize('provider,tool,level', [case for case in CASES if case.values[0].name != COMMONS])
async def test_disabled_project_is_hidden_and_refused(server, provider, tool, level):
    server.db.settings[(server.db.user.id, provider.name)]['enabled'] = False
    settings = {key: dict(value) for key, value in server.db.settings.items()}
    assert tool not in await server.listed()
    with pytest.raises(ToolError, match=rf"not enabled; call enable_project\('{provider.name}'\)"):
        await server.call(tool, FIXTURES[provider.name].args(server.db)[tool])
    unchanged(server.db, settings)


@pytest.mark.asyncio
@pytest.mark.parametrize('provider,tool,level', [case for case in CASES if case.values[0].name != COMMONS])
async def test_pre_commons_token_reaches_only_its_own_project(server, provider, tool, level):
    server.holder.token.claims = {'_legacy_grants': {'some-other-project': ['read', 'edit']}}
    with pytest.raises(ToolError, match='Reconnect your agent once'):
        await server.call(tool, FIXTURES[provider.name].args(server.db)[tool])
    unchanged(server.db, server.db.settings)


@pytest.mark.asyncio
@pytest.mark.parametrize('provider,tool,level', [
    case for case in CASES if case.values[0].name not in FIXTURES
    or case.values[1] not in FIXTURES[case.values[0].name].no_resource])
async def test_another_users_resource_is_refused(server, monkeypatch, provider, tool, level):
    fixture = FIXTURES[provider.name]
    foreign = fixture.foreign(server.db, monkeypatch)
    error = fixture.foreign_error if isinstance(fixture.foreign_error, str) else fixture.foreign_error[tool]
    linked_rows = (server.db.beli_accounts + server.db.resy_accounts + server.db.partiful_accounts
                   + server.db.espn_accounts)
    owners = [row['owner_user_id'] for row in linked_rows]
    espn_rows = deepcopy(server.db.espn_tables)
    with pytest.raises(ToolError, match=error):
        await server.call(tool, foreign[tool])
    unchanged(server.db, server.db.settings)
    assert [row['owner_user_id'] for row in linked_rows] == owners
    assert server.db.espn_tables == espn_rows, 'no ESPN proposal may be created or changed for another user'
    others = {row['swid'] for row in server.db.espn_accounts if row['owner_user_id'] != server.db.user.id}
    assert not others & set(server.db.espn_logins), 'no ESPN cookies may be used for another user'
    assert not server.db.beli_logins, 'no Beli login may be decrypted for another user'
    others = {row['email'] for row in server.db.resy_accounts if row['owner_user_id'] != server.db.user.id}
    assert not others & set(server.db.resy_logins), 'no Resy login may be decrypted for another user'
    others = {row['uid'] for row in server.db.partiful_accounts if row['owner_user_id'] != server.db.user.id}
    assert not others & set(server.db.partiful_logins), 'no Partiful session may be used for another user'


@pytest.mark.asyncio
async def test_linked_caller_commits_beli_save_with_only_their_login(server):
    # Another user's linked account sits first, so a lookup that ignores the owner would pick it.
    other, _ = beli_fakes.add_account(server.db, owner=str(uuid4()))
    mine, _ = beli_fakes.add_account(server.db, owner=server.db.user.id)
    save = {**FIXTURES['beli'].args(server.db)['save_restaurant'], 'dry_run': False}
    assert (await server.call('save_restaurant', save)).structured_content['status'] == 'bookmarked'
    assert server.db.beli_logins == [mine['login']]
    assert [login for login, _body in server.db.beli_writes] == [mine['login']]
    assert other['login'] not in server.db.beli_logins


@pytest.mark.asyncio
async def test_linked_caller_books_on_resy_with_only_their_login(server):
    # Another user's linked account sits first, so a lookup that ignores the owner would pick it.
    other, _ = resy_fakes.add_account(server.db, owner=str(uuid4()))
    mine, _ = resy_fakes.add_account(server.db, owner=server.db.user.id)
    preview = (await server.call('book_resy_table', RESY_BOOK)).structured_content
    booked = (await server.call('book_resy_table', {**RESY_BOOK, 'terms_id': preview['terms_id'],
                                                     'dry_run': False})).structured_content
    assert booked['status'] == 'booked' and server.db.resy_sends == [('book', mine['email'])]
    assert set(server.db.resy_logins) == {mine['email']} and other['email'] not in server.db.resy_reservations


@pytest.mark.asyncio
async def test_linked_caller_reads_partiful_with_only_their_session(server):
    # Another user's linked account sits first, so a lookup that ignores the owner would pick it.
    other, _ = partiful_fakes.add_account(server.db, owner=str(uuid4()), label='other')
    mine, _ = partiful_fakes.add_account(server.db, owner=server.db.user.id, label='mine')
    listed = (await server.call('get_partiful_events', {})).structured_content
    assert [event['title'] for event in listed['events']] == ['Synthetic party hosted by mine', 'Synthetic dinner']
    mine_id = server.db.partiful_events[mine['uid']]['hosted'][0]['id']
    detail = (await server.call('get_partiful_events', {'event_id': mine_id})).structured_content
    assert detail['event']['id'] == mine_id
    assert set(server.db.partiful_logins) == {mine['uid']}
    assert {uid for uid, _ in server.db.partiful_reads} == {mine['uid']} and other['uid'] not in repr(listed)


@pytest.mark.asyncio
async def test_linked_caller_approves_espn_change_with_only_their_cookies(server):
    # Another user's linked account sits first, so a lookup that ignores the owner would pick it.
    other, _ = espn_fakes.add_account(server.db, owner=str(uuid4()))
    mine, _ = espn_fakes.add_account(server.db, owner=server.db.user.id)
    proposed = (await server.call('propose_fantasy_change', ESPN_PROPOSE)).structured_content
    assert proposed['status'] == 'pending' and not espn_fakes.sends(server.db)
    approve = {**ESPN_APPROVE, 'proposal_id': proposed['proposal_id'], 'dry_run': False}
    approved = (await server.call('approve_fantasy_change', approve)).structured_content
    assert approved['status'] == 'executed' and espn_fakes.sends(server.db) == [('roster_edit', mine['swid'])]
    assert set(server.db.espn_logins) == {mine['swid']} and other['swid'] not in repr(approved)


@pytest.mark.asyncio
async def test_enabled_project_tools_are_listed(server):
    expected = {tool for provider in PROVIDERS for tool in provider.tools}
    assert await server.listed() == expected


@pytest.mark.asyncio
@pytest.mark.parametrize('provider,tool,level', [
    case for case in CASES if case.values[2] == 'edit' and case.values[0].name != COMMONS])
async def test_legacy_edit_needs_its_own_projects_read_grant(server, provider, tool, level):
    # e.g. trips:read + floor-plans:edit must not edit floor plans (it required floor-plans:read too).
    others = {p.name: ['read'] for p in PROVIDERS if p.name not in (COMMONS, provider.name)}
    server.holder.token.claims = {'_legacy_grants': {**others, provider.name: ['edit']}}
    with pytest.raises(ToolError, match='Reconnect your agent once'):
        await server.call(tool, FIXTURES[provider.name].args(server.db)[tool])
    assert tool not in await server.listed()
    unchanged(server.db, server.db.settings)


@pytest.mark.asyncio
async def test_listing_hides_tools_the_token_cannot_call(server):
    server.holder.token.scopes[:] = [READ_SCOPE]
    edit_tools = {case.values[1] for case in CASES if case.values[2] == 'edit'}
    assert not edit_tools & await server.listed()


def test_mounted_servers_are_rejected():
    from fastmcp import FastMCP
    from cc_mcp.server import AgentConfigError, ToolProvider

    def mount(mcp, _context):
        hidden = FastMCP('hidden')

        @hidden.tool
        def mutate() -> str:
            return 'unchecked'
        mcp.mount(hidden)

    rogue = ToolProvider('rogue', mount, tools={})
    with pytest.raises(AgentConfigError, match='mounted'):
        build_server(SimpleNamespace(), (*PROVIDERS, rogue))


FORBIDDEN_SECRET_PARAMS = frozenset({
    'api_token', 'access_token', 'refresh_token', 'auth_token', 'bearer_token',
    'session_token', 'password', 'passwd', 'secret', 'cookie', 'cookies',
    'espn_s2', 'swid', 'private_key', 'token',
})


@pytest.mark.asyncio
async def test_no_mcp_tool_accepts_secret_parameters(server):
    async with Client(server.mcp) as client:
        tools = await client.list_tools()
    violations = []
    for tool in tools:
        schema = tool.inputSchema or {}
        props = schema.get('properties') or {}
        for param in props:
            if param.lower() in FORBIDDEN_SECRET_PARAMS:
                violations.append(f'{tool.name}({param})')
    assert not violations, (
        f'MCP tool(s) accept credential/secret parameters: {violations}. '
        'Resolve accounts from the signed-in OAuth user and connect credentials on /account#<service> '
        '(see docs/connectors.md).'
    )
