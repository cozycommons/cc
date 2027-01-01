"""Read-only Cozy Fridge inspection tools on the shared /mcp connector.

Honors docs/cozy-fridge/TECH.md Invariant 4:
- Every tool is strictly read-only (no agent action has an effect without browser approval).
- Tool outputs emit only enum, integer, boolean, timestamp, UUID, item_id, and
  regex-validated label/slug fields — never arbitrary member paths or untrusted text.
"""
import logging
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

logger = logging.getLogger(__name__)

LABEL_RE = re.compile(r'^[a-z0-9-]{1,48}\Z')
ITEM_ID_RE = re.compile(r'^[0-9a-f]{32}\Z')
FINGERPRINT_RE = re.compile(r'^[0-9a-f]{4}(?:-[0-9a-f]{4}){3}\Z')
LIBRARY_KINDS = frozenset({'media', 'site', 'game'})
CACHE_STATES = frozenset({'cold', 'queued', 'filling', 'hot'})
PLATFORMS = frozenset({'windows', 'darwin', 'linux'})
WITNESSES = frozenset({'tailnet_owner'})
CACHE_LIST_LIMIT = 2000
MAX_APP_SLUG_LEN = 30
DEFAULT_CACHE_TTL_HOURS = 168
MIN_CACHE_TTL_HOURS = 1
MAX_CACHE_TTL_HOURS = 720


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


def _safe_app_slug(value) -> str | None:
    if isinstance(value, str) and len(value) <= MAX_APP_SLUG_LEN and APP_SLUG_RE.fullmatch(value):
        return value
    return None


def _safe_ttl_hours(value) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        return DEFAULT_CACHE_TTL_HOURS
    return max(MIN_CACHE_TTL_HOURS, min(MAX_CACHE_TTL_HOURS, value))


def status(client, user) -> dict:
    fridge = store_for(client)
    uid = str(user.id)
    nodes = None
    libraries = None
    failed = False
    try:
        nodes = fridge.nodes(uid)
    except Exception:
        logger.warning('fridge status nodes lookup failed', exc_info=True)
        failed = True
    try:
        libraries = fridge.library(uid)
    except Exception:
        logger.warning('fridge status library lookup failed', exc_info=True)
        failed = True
    in_use = bool(nodes or libraries)
    if failed and not in_use:
        return {
            'in_use': False,
            'unavailable': True,
            'next_step': 'Status unavailable; open https://cozycommons.dev/fridge to check your setup.',
        }
    return {
        'in_use': in_use,
        'next_step': (
            'Call fridge_list_library, fridge_cache_status, fridge_nodes_status, or fridge_usage_metrics.'
            if in_use
            else 'Enroll a machine with `fridge enroll` and publish a library to inspect Cozy Fridge.'
        ),
    }


def list_library(client, user, app: str | None = None) -> dict:
    fridge = store_for(client)
    uid = str(user.id)
    rows = fridge.library(uid, app) or []
    grant_counts: dict[str, int] = {}
    counter = getattr(fridge, 'active_grant_counts', None)
    if callable(counter):
        try:
            raw_counts = counter(uid)
            if isinstance(raw_counts, dict):
                grant_counts = {str(k): _safe_int(v) for k, v in raw_counts.items()}
        except Exception:
            logger.warning('fridge grant count lookup failed', exc_info=True)
            grant_counts = {}
    items = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        library_id = _safe_uuid(row.get('id'))
        label = _safe_match(LABEL_RE, row.get('label'))
        kind = _safe_enum(LIBRARY_KINDS, row.get('kind'))
        if not library_id or not label or not kind:
            continue
        is_shared = bool(row.get('shared', False))
        items.append({
            'library_id': library_id,
            'label': label,
            'app': _safe_app_slug(row.get('app')),
            'kind': kind,
            'member_count': _safe_int(row.get('member_count')),
            'bytes': _safe_int(row.get('bytes')),
            'published_at': _safe_timestamp(row.get('published_at')),
            'shared': is_shared,
            'grant_expires_at': _safe_timestamp(row.get('grant_expires_at')) if is_shared else None,
            'active_grant_count': 0 if is_shared else grant_counts.get(library_id, 0),
        })
    owned_count = sum(1 for item in items if not item['shared'])
    shared_count = len(items) - owned_count
    return {
        'count': len(items),
        'owned_count': owned_count,
        'shared_count': shared_count,
        'active_grant_count': sum(item['active_grant_count'] for item in items),
        'items': items,
    }


def cache_status(client, user) -> dict:
    fridge = store_for(client)
    uid = str(user.id)
    config = env_cache_config()
    raw_usage = fridge.cache_usage(uid)
    usage = raw_usage if isinstance(raw_usage, dict) else {}
    rows = fridge.cache_items(uid, CACHE_LIST_LIMIT) or []
    counts = {'hot': 0, 'filling': 0, 'queued': 0, 'cold': 0}
    items = []
    for row in rows:
        if not isinstance(row, dict):
            continue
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
        'small_hot_bytes': _safe_int(usage.get('small_hot_bytes')),
        'bulk_bytes': _safe_int(usage.get('bulk_bytes')),
        'cap_bytes': _safe_int(config.max_bytes),
        'pin_cap_bytes': _safe_int(config.pin_cap),
        'state_counts': counts,
        'item_count': len(items),
        'items': items,
    }


def nodes_status(client, user) -> dict:
    rows = store_for(client).nodes(str(user.id)) or []
    nodes = []
    for row in rows:
        if not isinstance(row, dict):
            continue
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
    raw_saved = store_for(client).settings(str(user.id))
    saved = raw_saved if isinstance(raw_saved, dict) else {}
    auto_approve = saved.get('auto_approve_tailnet')
    return {
        'auto_approve_tailnet': auto_approve if isinstance(auto_approve, bool) else True,
        'cache_ttl_hours': _safe_ttl_hours(saved.get('cache_ttl_hours', DEFAULT_CACHE_TTL_HOURS)),
    }


def usage_metrics(client, user, days: int = 30) -> dict:
    fridge = store_for(client)
    uid = str(user.id)
    config = env_cache_config()
    window_days = metrics.clamp_days(days)
    owned_libraries = [
        lib for lib in (fridge.library(uid) or [])
        if isinstance(lib, dict) and not lib.get('shared')
    ]
    return metrics.compute_metrics(
        fridge.usage_daily(uid, window_days) or [],
        libraries=owned_libraries,
        objects_summary=fridge.objects_summary(uid) or {},
        cache_usage=fridge.cache_usage(uid) or {},
        cap_bytes=config.max_bytes,
        days=window_days,
        thaw_phases=metrics.thaw_clock.summary(uid),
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
