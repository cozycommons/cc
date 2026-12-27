import logging
import os
import re
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

import httpx
from fastapi import HTTPException

logger = logging.getLogger(__name__)

GRAPHQL_URL = 'https://api.cloudflare.com/client/v4/graphql'
CACHE_TTL_SECONDS = 60.0
ACCOUNT_ID_RE = re.compile(r'^[A-Za-z0-9_-]{8,64}\Z')
GQL_IDENT_RE = re.compile(r'^[A-Za-z_][A-Za-z0-9_]{0,63}\Z')

WARN_RATIO = 0.50
CRITICAL_RATIO = 0.75
DO_MEMORY_GB = 128.0 / 1024.0

FREE_LIMITS = {
    'worker_requests': ('Worker requests', 100_000, 'count', 'today_utc'),
    'do_requests': ('DO requests', 100_000, 'count', 'today_utc'),
    'do_duration': ('DO duration', 13_000.0, 'gb_s', 'today_utc'),
    'do_rows_read': ('SQLite rows read', 5_000_000, 'count', 'today_utc'),
    'do_rows_written': ('SQLite rows written', 100_000, 'count', 'today_utc'),
    'do_storage': ('SQLite storage', 5_000_000_000, 'bytes', 'account_total'),
}
METRIC_ORDER = (
    'do_requests',
    'do_duration',
    'do_rows_read',
    'do_rows_written',
    'do_storage',
    'worker_requests',
)
STATUS_SEVERITY = {'unknown': 0, 'green': 1, 'yellow': 2, 'red': 3}

ROWS_READ_CANDIDATES = ('rowsRead', 'sqlStorageReadRows', 'storageReadUnits')
ROWS_WRITTEN_CANDIDATES = ('rowsWritten', 'sqlStorageWriteRows', 'storageWriteUnits')
STORED_BYTES_CANDIDATES = ('storedBytes', 'sqlStorageBytes')

_cache_lock = threading.Lock()
_response_cache: dict[tuple[str, str], tuple[float, dict]] = {}
_schema_cache: dict[str, 'SchemaPlan'] = {}


@dataclass(frozen=True)
class SchemaPlan:
    has_workers: bool = True
    has_do_invocations: bool = True
    has_do_periodic: bool = True
    active_time_field: str | None = 'activeTime'
    active_time_divisor: float = 1_000_000.0
    rows_dataset: str | None = 'durableObjectsPeriodicGroups'
    rows_read_field: str | None = 'rowsRead'
    rows_written_field: str | None = 'rowsWritten'
    storage_dataset: str | None = 'durableObjectsStorageGroups'
    storage_field: str | None = 'storedBytes'


DEFAULT_SCHEMA = SchemaPlan()

INTROSPECTION_QUERY = """
query CloudflareAccountSchema {
  __type(name: "Account") {
    fields {
      name
      type {
        name
        ofType {
          name
          ofType {
            name
            ofType {
              name
            }
          }
        }
      }
    }
  }
}
"""

TYPE_FIELDS_QUERY = """
query CloudflareDatasetFields(
  $periodic: String!
  $storage: String!
  $sqlStorage: String!
) {
  periodic: __type(name: $periodic) {
    fields {
      name
      type { name fields { name description } }
    }
  }
  storage: __type(name: $storage) {
    fields {
      name
      type { name fields { name description } }
    }
  }
  sqlStorage: __type(name: $sqlStorage) {
    fields {
      name
      type { name fields { name description } }
    }
  }
}
"""


def clear_cache():
    with _cache_lock:
        _response_cache.clear()
        _schema_cache.clear()


def _credentials():
    account_id = (os.environ.get('CLOUDFLARE_ACCOUNT_ID') or '').strip()
    token = (
        os.environ.get('CLOUDFLARE_ANALYTICS_API_TOKEN')
        or os.environ.get('CLOUDFLARE_API_TOKEN')
        or ''
    ).strip()
    if not account_id or not token or not ACCOUNT_ID_RE.fullmatch(account_id):
        return None, None
    return account_id, token


def _unwrap_type_name(type_ref):
    current = type_ref
    for _ in range(5):
        if not isinstance(current, dict):
            return None
        if current.get('name'):
            return current['name']
        current = current.get('ofType')
    return None


def _safe_ident(name):
    return name if isinstance(name, str) and GQL_IDENT_RE.fullmatch(name) else None


def _subfields(type_node, container_name):
    if not isinstance(type_node, dict):
        return {}
    for field in type_node.get('fields') or ():
        if field.get('name') == container_name:
            inner = field.get('type') or {}
            return {
                sub['name']: (sub.get('description') or '')
                for sub in (inner.get('fields') or ())
                if isinstance(sub, dict) and _safe_ident(sub.get('name'))
            }
    return {}


def _active_time_divisor(description):
    text = (description or '').lower()
    if 'microsecond' in text:
        return 1_000_000.0
    if 'millisecond' in text:
        return 1_000.0
    if 'second' in text:
        return 1.0
    return 1_000_000.0


def _first_present(fields_map, candidates):
    for name in candidates:
        if name in fields_map:
            return name
    return None


def _post_graphql(client, token, query, variables):
    response = client.post(
        GRAPHQL_URL,
        json={'query': query, 'variables': variables},
        headers={'Authorization': f'Bearer {token}', 'Content-Type': 'application/json'},
    )
    if response.status_code != 200:
        logger.warning('Cloudflare GraphQL returned HTTP %s', response.status_code)
        raise HTTPException(503, 'Cloudflare usage is temporarily unavailable.')
    try:
        payload = response.json()
    except ValueError:
        raise HTTPException(503, 'Cloudflare usage is temporarily unavailable.') from None
    if not isinstance(payload, dict):
        raise HTTPException(503, 'Cloudflare usage is temporarily unavailable.')
    return payload


def _discover_schema(client, token, account_id):
    with _cache_lock:
        cached = _schema_cache.get(account_id)
    if cached is not None:
        return cached

    plan = DEFAULT_SCHEMA
    try:
        probe = _post_graphql(client, token, INTROSPECTION_QUERY, {})
        account_type = (probe.get('data') or {}).get('__type') or {}
        account_fields = {
            field['name']: _unwrap_type_name(field.get('type'))
            for field in (account_type.get('fields') or ())
            if isinstance(field, dict) and field.get('name')
        }
        if account_fields:
            periodic_type = account_fields.get('durableObjectsPeriodicGroups') or ''
            storage_type = account_fields.get('durableObjectsStorageGroups') or ''
            sql_storage_type = account_fields.get('durableObjectsSqlStorageGroups') or ''
            detail = _post_graphql(
                client,
                token,
                TYPE_FIELDS_QUERY,
                {
                    'periodic': periodic_type or '__none__',
                    'storage': storage_type or '__none__',
                    'sqlStorage': sql_storage_type or '__none__',
                },
            )
            detail_data = detail.get('data') or {}
            periodic_sum = _subfields(detail_data.get('periodic'), 'sum')
            storage_max = _subfields(detail_data.get('storage'), 'max')
            storage_sum = _subfields(detail_data.get('storage'), 'sum')
            sql_sum = _subfields(detail_data.get('sqlStorage'), 'sum')
            sql_max = _subfields(detail_data.get('sqlStorage'), 'max')

            active_field = 'activeTime' if 'activeTime' in periodic_sum else None
            divisor = _active_time_divisor(periodic_sum.get('activeTime')) if active_field else 1_000_000.0

            rows_dataset = None
            rows_read = None
            rows_written = None
            for ds_name, sum_map in (
                ('durableObjectsPeriodicGroups', periodic_sum),
                ('durableObjectsSqlStorageGroups', sql_sum),
                ('durableObjectsStorageGroups', storage_sum),
            ):
                read_col = _first_present(sum_map, ROWS_READ_CANDIDATES)
                write_col = _first_present(sum_map, ROWS_WRITTEN_CANDIDATES)
                if read_col or write_col:
                    rows_dataset = ds_name
                    rows_read = read_col
                    rows_written = write_col
                    break

            storage_dataset = None
            storage_field = None
            for ds_name, max_map in (
                ('durableObjectsStorageGroups', storage_max),
                ('durableObjectsSqlStorageGroups', sql_max),
            ):
                col = _first_present(max_map, STORED_BYTES_CANDIDATES)
                if col:
                    storage_dataset = ds_name
                    storage_field = col
                    break

            plan = SchemaPlan(
                has_workers='workersInvocationsAdaptive' in account_fields,
                has_do_invocations='durableObjectsInvocationsAdaptiveGroups' in account_fields,
                has_do_periodic=bool(periodic_type),
                active_time_field=active_field,
                active_time_divisor=divisor,
                rows_dataset=rows_dataset,
                rows_read_field=rows_read,
                rows_written_field=rows_written,
                storage_dataset=storage_dataset,
                storage_field=storage_field,
            )
    except HTTPException:
        raise
    except Exception:
        plan = DEFAULT_SCHEMA

    with _cache_lock:
        _schema_cache[account_id] = plan
    return plan


def _build_usage_query(plan: SchemaPlan) -> tuple[str, set[str]]:
    blocks = []
    used_vars = {'accountTag'}
    if plan.has_workers:
        used_vars.update(('start', 'end'))
        blocks.append(
            'workers: workersInvocationsAdaptive('
            'limit: 10000, filter: { datetime_geq: $start, datetime_lt: $end }) '
            '{ sum { requests } }'
        )
    if plan.has_do_invocations:
        used_vars.update(('start', 'end'))
        blocks.append(
            'doInvocations: durableObjectsInvocationsAdaptiveGroups('
            'limit: 10000, filter: { datetime_geq: $start, datetime_lt: $end }) '
            '{ sum { requests } }'
        )

    periodic_sums = []
    if plan.has_do_periodic and plan.active_time_field:
        periodic_sums.append(plan.active_time_field)
    if plan.rows_dataset == 'durableObjectsPeriodicGroups':
        if plan.rows_read_field:
            periodic_sums.append(plan.rows_read_field)
        if plan.rows_written_field:
            periodic_sums.append(plan.rows_written_field)
    if periodic_sums:
        used_vars.update(('start', 'end'))
        blocks.append(
            'doPeriodic: durableObjectsPeriodicGroups('
            'limit: 10000, filter: { datetime_geq: $start, datetime_lt: $end }) '
            f'{{ sum {{ {" ".join(periodic_sums)} }} }}'
        )

    if plan.storage_dataset == 'durableObjectsStorageGroups' and plan.storage_field:
        used_vars.update(('yesterday', 'today'))
        blocks.append(
            'doStorage: durableObjectsStorageGroups('
            'limit: 10, orderBy: [date_DESC], filter: { date_geq: $yesterday, date_leq: $today }) '
            f'{{ dimensions {{ date }} max {{ {plan.storage_field} }} }}'
        )
    if plan.rows_dataset == 'durableObjectsStorageGroups':
        row_cols = [c for c in (plan.rows_read_field, plan.rows_written_field) if c]
        if row_cols:
            used_vars.add('today')
            blocks.append(
                'doStorageRows: durableObjectsStorageGroups('
                'limit: 10000, filter: { date_geq: $today, date_leq: $today }) '
                f'{{ sum {{ {" ".join(row_cols)} }} }}'
            )

    if plan.storage_dataset == 'durableObjectsSqlStorageGroups' and plan.storage_field:
        used_vars.update(('yesterday', 'today'))
        blocks.append(
            'doSqlStorage: durableObjectsSqlStorageGroups('
            'limit: 10, orderBy: [date_DESC], filter: { date_geq: $yesterday, date_leq: $today }) '
            f'{{ dimensions {{ date }} max {{ {plan.storage_field} }} }}'
        )
    if plan.rows_dataset == 'durableObjectsSqlStorageGroups':
        row_cols = [c for c in (plan.rows_read_field, plan.rows_written_field) if c]
        if row_cols:
            used_vars.add('today')
            blocks.append(
                'doSqlStorageRows: durableObjectsSqlStorageGroups('
                'limit: 10000, filter: { date_geq: $today, date_leq: $today }) '
                f'{{ sum {{ {" ".join(row_cols)} }} }}'
            )

    var_decls = [
        decl for name, decl in (
            ('accountTag', '$accountTag: String!'),
            ('start', '$start: Time!'),
            ('end', '$end: Time!'),
            ('yesterday', '$yesterday: Date!'),
            ('today', '$today: Date!'),
        )
        if name in used_vars
    ]
    body = '\n      '.join(blocks)
    query = (
        f'query CloudflareUsage({", ".join(var_decls)}) {{\n'
        '  viewer {\n'
        '    accounts(filter: { accountTag: $accountTag }) {\n'
        f'      {body}\n'
        '    }\n'
        '  }\n'
        '}'
    )
    return query, used_vars


def _sum_group(rows, field):
    if not field:
        return None
    total = 0.0
    for row in rows or ():
        if isinstance(row, dict):
            val = (row.get('sum') or {}).get(field)
            if isinstance(val, (int, float)):
                total += val
    return total


def _latest_max_group(rows, field):
    if not field:
        return None
    latest_date = None
    peak = 0.0
    for row in rows or ():
        if not isinstance(row, dict):
            continue
        val = (row.get('max') or {}).get(field)
        if not isinstance(val, (int, float)):
            continue
        row_date = (row.get('dimensions') or {}).get('date')
        if row_date is not None:
            if latest_date is None or row_date > latest_date:
                latest_date = row_date
                peak = val
            elif row_date == latest_date and val > peak:
                peak = val
        elif latest_date is None and val > peak:
            peak = val
    return peak


def _metric_status(used, limit):
    if used is None or limit <= 0:
        return None, 'unknown'
    ratio = used / limit
    percent = round(ratio * 100.0, 1)
    if ratio >= CRITICAL_RATIO:
        return percent, 'red'
    if ratio >= WARN_RATIO:
        return percent, 'yellow'
    return percent, 'green'


def _format_metrics(account_data, plan: SchemaPlan):
    workers_used = _sum_group(account_data.get('workers'), 'requests') if plan.has_workers else None
    do_requests_used = _sum_group(account_data.get('doInvocations'), 'requests') if plan.has_do_invocations else None

    active_raw = _sum_group(account_data.get('doPeriodic'), plan.active_time_field) if plan.has_do_periodic else None
    do_duration_used = (
        round((active_raw / plan.active_time_divisor) * DO_MEMORY_GB, 2)
        if active_raw is not None
        else None
    )

    rows_key = {
        'durableObjectsPeriodicGroups': 'doPeriodic',
        'durableObjectsStorageGroups': 'doStorageRows',
        'durableObjectsSqlStorageGroups': 'doSqlStorageRows',
    }.get(plan.rows_dataset)
    rows_read_used = _sum_group(account_data.get(rows_key), plan.rows_read_field) if rows_key else None
    rows_written_used = _sum_group(account_data.get(rows_key), plan.rows_written_field) if rows_key else None

    storage_key = {
        'durableObjectsStorageGroups': 'doStorage',
        'durableObjectsSqlStorageGroups': 'doSqlStorage',
    }.get(plan.storage_dataset)
    storage_used = _latest_max_group(account_data.get(storage_key), plan.storage_field) if storage_key else None

    values = {
        'worker_requests': int(round(workers_used)) if workers_used is not None else None,
        'do_requests': int(round(do_requests_used)) if do_requests_used is not None else None,
        'do_duration': do_duration_used,
        'do_rows_read': int(round(rows_read_used)) if rows_read_used is not None else None,
        'do_rows_written': int(round(rows_written_used)) if rows_written_used is not None else None,
        'do_storage': int(round(storage_used)) if storage_used is not None else None,
    }

    metrics = []
    worst = 'unknown'
    for key in METRIC_ORDER:
        label, limit, unit, period = FREE_LIMITS[key]
        used = values[key]
        percent, status = _metric_status(used, limit)
        if STATUS_SEVERITY[status] > STATUS_SEVERITY[worst]:
            worst = status
        metrics.append({
            'key': key,
            'label': label,
            'used': used,
            'limit': limit,
            'unit': unit,
            'period': period,
            'percent': percent,
            'status': status,
        })
    return worst, metrics


def fetch_cloudflare_usage(*, refresh: bool = False, now: datetime | None = None):
    current = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    day_start = current.replace(hour=0, minute=0, second=0, microsecond=0)
    day_end = day_start + timedelta(days=1)
    today = day_start.strftime('%Y-%m-%d')

    account_id, token = _credentials()
    if not account_id or not token:
        return {
            'configured': False,
            'plan': 'free',
            'status': 'unconfigured',
            'fetched_at': None,
            'window_start': day_start.isoformat().replace('+00:00', 'Z'),
            'metrics': [],
        }

    cache_key = (account_id, today)
    if not refresh:
        with _cache_lock:
            entry = _response_cache.get(cache_key)
        if entry and (time.monotonic() - entry[0]) < CACHE_TTL_SECONDS:
            return entry[1]

    yesterday = (day_start - timedelta(days=1)).strftime('%Y-%m-%d')
    all_variables = {
        'accountTag': account_id,
        'start': day_start.isoformat().replace('+00:00', 'Z'),
        'end': day_end.isoformat().replace('+00:00', 'Z'),
        'yesterday': yesterday,
        'today': today,
    }

    try:
        with httpx.Client(timeout=10, follow_redirects=False) as client:
            plan = _discover_schema(client, token, account_id)
            query, used_vars = _build_usage_query(plan)
            payload = _post_graphql(client, token, query, {k: all_variables[k] for k in used_vars})
            if payload.get('errors') and plan.rows_dataset is not None:
                fallback = SchemaPlan(
                    has_workers=plan.has_workers,
                    has_do_invocations=plan.has_do_invocations,
                    has_do_periodic=plan.has_do_periodic,
                    active_time_field=plan.active_time_field,
                    active_time_divisor=plan.active_time_divisor,
                    rows_dataset=None,
                    rows_read_field=None,
                    rows_written_field=None,
                    storage_dataset=plan.storage_dataset,
                    storage_field=plan.storage_field,
                )
                query, used_vars = _build_usage_query(fallback)
                payload = _post_graphql(client, token, query, {k: all_variables[k] for k in used_vars})
                if not payload.get('errors'):
                    plan = fallback
                    with _cache_lock:
                        _schema_cache[account_id] = plan
    except HTTPException:
        raise
    except httpx.HTTPError:
        logger.warning('Cloudflare GraphQL request failed')
        raise HTTPException(503, 'Cloudflare usage is temporarily unavailable.') from None

    if payload.get('errors'):
        logger.warning('Cloudflare GraphQL returned errors')
        raise HTTPException(503, 'Cloudflare usage is temporarily unavailable.')

    accounts = ((payload.get('data') or {}).get('viewer') or {}).get('accounts') or []
    account_data = accounts[0] if accounts and isinstance(accounts[0], dict) else {}
    overall_status, metrics = _format_metrics(account_data, plan)
    result = {
        'configured': True,
        'plan': 'free',
        'status': overall_status,
        'fetched_at': current.isoformat().replace('+00:00', 'Z'),
        'window_start': all_variables['start'],
        'metrics': metrics,
    }
    with _cache_lock:
        _response_cache[cache_key] = (time.monotonic(), result)
    return result
