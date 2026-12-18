"""Read-only Cozy Fridge inspection tools on the shared /mcp connector.

Honors docs/cozy-fridge/TECH.md Invariant 4:
- Every tool is strictly read-only (no agent action has an effect without browser approval).
- Tool outputs emit only enum, integer, boolean, timestamp, UUID, item_id, and
  regex-validated label/slug fields — never arbitrary member paths or untrusted text.
"""
import re
from datetime import datetime
from typing import Annotated
from uuid import UUID

from pydantic import Field
from starlette.concurrency import run_in_threadpool

from cc_mcp.server import READ_SCOPE, ToolProvider
from . import metrics
from .routes import APP_SLUG_RE, AppSlug, env_cache_config
from .store import Store

LABEL_RE = re.compile(r'^[a-z0-9-]{1,48}$')
ITEM_ID_RE = re.compile(r'^[0-9a-f]{32}$')
FINGERPRINT_RE = re.compile(r'^[0-9a-f]{4}(?:-[0-9a-f]{4}){3}$')
LIBRARY_KINDS = frozenset({'media', 'site', 'game'})
CACHE_STATES = frozenset({'cold', 'queued', 'filling', 'hot'})
PLATFORMS = frozenset({'windows', 'darwin', 'linux'})
WITNESSES = frozenset({'tailnet_owner'})
CACHE_LIST_LIMIT = 2000


def store_for(client) -> Store:
    return Store(client)


def _safe_uuid(value) -> str | None:
    if not isinstance(value, str):
        return None
    try:
        return str(UUID(value))
    except ValueError:
        return None


def _safe_match(pattern: re.Pattern[str], value) -> str | None:
    if isinstance(value, str) and pattern.fullmatch(value):
        return value
    return None


def _safe_enum(allowed: frozenset[str], value) -> str | None:
    if isinstance(value, str) and value in allowed:
        return value
    return None


def _safe_timestamp(value) -> str | None:
    if not isinstance(value, str) or len(value) > 64:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
    except ValueError:
        return None
    return parsed.isoformat()


def _safe_int(value) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        return 0
    return max(0, value)


def status(client, user) -> dict:
    fridge = store_for(client)
    uid = str(user.id)
    nodes = fridge.nodes(uid)
    libraries = fridge.library(uid)
    in_use = bool(nodes or libraries)
    return {
        'in_use': in_use,
        'next_step': (
            'Call fridge_list_library, fridge_cache_status, or fridge_nodes_status.'
            if in_use
            else 'Enroll a machine with `fridge enroll` and publish a library to inspect Cozy Fridge.'
        ),
    }


def list_library(client, user, app: str | None = None) -> dict:
    rows = store_for(client).library(str(user.id), app)
    items = []
    for row in rows:
        library_id = _safe_uuid(row.get('id'))
        label = _safe_match(LABEL_RE, row.get('label'))
        kind = _safe_enum(LIBRARY_KINDS, row.get('kind'))
        if not library_id or not label or not kind:
            continue
        items.append({
            'library_id': library_id,
            'label': label,
            'app': _safe_match(APP_SLUG_RE, row.get('app')),
            'kind': kind,
            'member_count': _safe_int(row.get('member_count')),
            'bytes': _safe_int(row.get('bytes')),
            'published_at': _safe_timestamp(row.get('published_at')),
        })
    return {'count': len(items), 'items': items}


def cache_status(client, user) -> dict:
    fridge = store_for(client)
    uid = str(user.id)
    config = env_cache_config()
    usage = fridge.cache_usage(uid) or {}
    rows = fridge.cache_items(uid, CACHE_LIST_LIMIT)
    counts = {'hot': 0, 'filling': 0, 'queued': 0, 'cold': 0}
    items = []
    for row in rows:
        item_id = _safe_match(ITEM_ID_RE, row.get('item_id'))
        library_id = _safe_uuid(row.get('library_id'))
        state = _safe_enum(CACHE_STATES, row.get('state'))
        if not item_id or not library_id or not state:
            continue
        counts[state] += 1
        items.append({
            'item_id': item_id,
            'library_id': library_id,
            'size': _safe_int(row.get('size')),
            'bytes_ready': _safe_int(row.get('bytes_ready')),
            'state': state,
            'pinned': bool(row.get('pinned')),
            'last_access_at': _safe_timestamp(row.get('last_access_at')),
            'expires_at': _safe_timestamp(row.get('expires_at')),
        })
    return {
        'used_bytes': _safe_int(usage.get('used_bytes')),
        'reserved_bytes': _safe_int(usage.get('reserved_bytes')),
        'pinned_bytes': _safe_int(usage.get('pinned_bytes')),
        'cap_bytes': _safe_int(config.max_bytes),
        'pin_cap_bytes': _safe_int(config.pin_cap),
        'state_counts': counts,
        'item_count': len(items),
        'items': items,
    }


def nodes_status(client, user) -> dict:
    rows = store_for(client).nodes(str(user.id))
    nodes = []
    for row in rows:
        node_id = _safe_uuid(row.get('id'))
        name = _safe_match(LABEL_RE, row.get('name'))
        platform = _safe_enum(PLATFORMS, row.get('platform'))
        if not node_id or not name or not platform:
            continue
        nodes.append({
            'node_id': node_id,
            'name': name,
            'platform': platform,
            'fingerprint': _safe_match(FINGERPRINT_RE, row.get('fingerprint')),
            'has_drive': bool(row.get('has_drive')),
            'approved_at': _safe_timestamp(row.get('approved_at')),
            'last_seen_at': _safe_timestamp(row.get('last_seen_at')),
            'approval_witness': _safe_enum(WITNESSES, row.get('approval_witness')),
        })
    return {
        'node_count': len(nodes),
        'drive_ready_count': sum(1 for node in nodes if node['has_drive']),
        'nodes': nodes,
    }


def settings_view(client, user) -> dict:
    saved = store_for(client).settings(str(user.id)) or {}
    return {
        'auto_approve_tailnet': bool(saved.get('auto_approve_tailnet', True)),
        'cache_ttl_hours': _safe_int(saved.get('cache_ttl_hours', 168)),
    }


def usage_metrics(client, user, days: int = 30) -> dict:
    fridge = store_for(client)
    uid = str(user.id)
    config = env_cache_config()
    return metrics.compute_metrics(
        fridge.usage_daily(uid, days),
        libraries=fridge.library(uid),
        objects_summary=fridge.objects_summary(uid),
        cache_usage=fridge.cache_usage(uid) or {},
        cap_bytes=config.max_bytes,
        days=days,
    )


def register_tools(mcp, context):
    async def invoke(operation, *args):
        access = context.need_scope(READ_SCOPE)
        user = await context.signed_in_user(access)
        return await run_in_threadpool(operation, context.service_client, user, *args)

    @mcp.tool(annotations={'readOnlyHint': True, 'openWorldHint': False})
    async def fridge_list_library(app: AppSlug | None = None) -> dict:
        """List your published Cozy Fridge libraries (optionally filtered by Cozy App slug, e.g. 'sprout' or 'arcade')."""
        return await invoke(list_library, app)

    @mcp.tool(annotations={'readOnlyHint': True, 'openWorldHint': False})
    async def fridge_cache_status() -> dict:
        """Inspect your VPS hot-cache usage, capacity limits, and state counts (hot, filling, queued) without exposing raw paths."""
        return await invoke(cache_status)

    @mcp.tool(annotations={'readOnlyHint': True, 'openWorldHint': False})
    async def fridge_nodes_status() -> dict:
        """List your enrolled Cozy Fridge fleet nodes, platforms, Drive readiness, and last heartbeat timestamps."""
        return await invoke(nodes_status)

    @mcp.tool(annotations={'readOnlyHint': True, 'openWorldHint': False})
    async def fridge_settings() -> dict:
        """Read your Cozy Fridge settings (tailnet auto-approve and VPS hot-cache TTL hours)."""
        return await invoke(settings_view)

    @mcp.tool(annotations={'readOnlyHint': True, 'openWorldHint': False})
    async def fridge_usage_metrics(days: Annotated[int, Field(ge=1, le=365)] = 30) -> dict:
        """Inspect per-app and per-endpoint cold-tier thaws, hot-cache hit rate, bytes served, and estimated storage/egress savings."""
        return await invoke(usage_metrics, days)


provider = ToolProvider(
    'fridge',
    register_tools,
    {
        'fridge_list_library': 'read',
        'fridge_cache_status': 'read',
        'fridge_nodes_status': 'read',
        'fridge_settings': 'read',
        'fridge_usage_metrics': 'read',
    },
    title='Cozy Fridge',
    description='Read-only status, cold-tier usage metrics, and estimated savings for your encrypted Fridge libraries and VPS hot cache.',
    url='https://cozycommons.dev/fridge',
    status=status,
)
