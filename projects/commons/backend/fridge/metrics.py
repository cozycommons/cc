"""Cold-tier usage aggregation and storage/egress cost-savings calculator for Cozy Fridge.

All emitted string fields are validated against strict allowlists/regexes to honor
docs/cozy-fridge/TECH.md Invariant 4 (never emits raw member paths or untrusted text).
"""
from __future__ import annotations

from collections import OrderedDict, deque
from collections.abc import Callable
from datetime import date
import math
import re
import threading
import time

GIB = 1 << 30
VALID_ENDPOINTS = frozenset({'fridge_content', 'fridge_warm', 'arcade_map'})
APP_RE = re.compile(r'^[a-z][a-z0-9]*(?:-[a-z0-9]+)*\Z')
LABEL_RE = re.compile(r'^[a-z0-9-]{1,48}\Z')
DAY_RE = re.compile(r'^\d{4}-\d{2}-\d{2}\Z')

# Transparent public cloud benchmark rates (USD per GiB) used to estimate savings.
BENCHMARKS_USD_PER_GIB = {
    'vps_block_storage_month': 0.10,
    's3_standard_storage_month': 0.023,
    'supabase_storage_month': 0.021,
    'r2_storage_month': 0.015,
    's3_egress': 0.09,
}


MAX_RUNNING_THAWS = 512
MAX_TIMED_THAWS = 1000


def _percentile(values: list[int], share: float) -> int:
    return sorted(values)[math.ceil(len(values) * share) - 1]


class ThawClock:
    """Splits a thaw's time into waiting for a computer, reaching the first byte, and sending the rest.

    It lives in this process's memory, so it starts empty after a restart. The database keeps only the total,
    which the three parts add up to. A thaw that this process did not see from its claim on is left out.
    """

    def __init__(self, now: Callable[[], float] = time.monotonic) -> None:
        self._now = now
        self._lock = threading.Lock()
        self._running: OrderedDict[str, tuple[float, float | None]] = OrderedDict()
        self._timed: deque[tuple[str, int, int, int]] = deque(maxlen=MAX_TIMED_THAWS)
        self.on_timed: Callable[[int, int, int], None] | None = None

    def claimed(self, task_id: str) -> None:
        with self._lock:
            self._running.pop(task_id, None)
            self._running[task_id] = (self._now(), None)
            if len(self._running) > MAX_RUNNING_THAWS:
                self._running.popitem(last=False)

    def first_byte(self, task_id: str) -> None:
        with self._lock:
            claimed_at, first_byte_at = self._running.get(task_id, (None, None))
            if claimed_at is not None and first_byte_at is None:
                self._running[task_id] = (claimed_at, self._now())

    def finished(self, task_id: str, owner_user_id: str, total_ms: int) -> None:
        with self._lock:
            claimed_at, first_byte_at = self._running.pop(task_id, (None, None))
            if claimed_at is None or first_byte_at is None:
                return
            first_byte_ms = round((first_byte_at - claimed_at) * 1000)
            transfer_ms = round((self._now() - first_byte_at) * 1000)
            queue_ms = max(0, total_ms - first_byte_ms - transfer_ms)
            self._timed.append((owner_user_id, queue_ms, first_byte_ms, transfer_ms))
        if self.on_timed is not None:
            self.on_timed(queue_ms, first_byte_ms, transfer_ms)

    def summary(self, owner_user_id: str) -> dict:
        with self._lock:
            timed = [parts for owner, *parts in self._timed if owner == owner_user_id]
        phases = zip(('queue_ms', 'first_byte_ms', 'transfer_ms'), zip(*timed) if timed else ((), (), ()))
        return {'samples': len(timed), **{
            name: {'p50': _percentile(values, 0.5), 'p95': _percentile(values, 0.95)} if values else None
            for name, values in phases}}


thaw_clock = ThawClock()


def clamp_days(days) -> int:
    if isinstance(days, bool) or not isinstance(days, int):
        return 30
    return max(1, min(365, days))


def _safe_int(value) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        return 0
    return max(0, value)


def _safe_match(pattern: re.Pattern[str], value) -> str | None:
    if isinstance(value, str) and pattern.fullmatch(value):
        return value
    return None


def _safe_app(value) -> str:
    if not isinstance(value, str) or not value or len(value) > 30:
        return 'direct'
    return _safe_match(APP_RE, value) or 'direct'


def _safe_day(value) -> str | None:
    if not isinstance(value, str):
        return None
    matched = _safe_match(DAY_RE, value)
    if not matched:
        return None
    try:
        date.fromisoformat(matched)
    except ValueError:
        return None
    return matched


def _round_usd(amount: float) -> float:
    if not math.isfinite(amount):
        return 0.0
    return round(max(0.0, amount), 4)


def compute_metrics(
    usage_rows: list[dict],
    *,
    libraries: list[dict],
    objects_summary: dict,
    cache_usage: dict,
    cap_bytes: int,
    days: int,
    thaw_phases: dict | None = None,
) -> dict:
    """Aggregate daily usage rows and compute storage + egress cost-savings estimates."""
    window_days = clamp_days(days)
    objects_summary = objects_summary if isinstance(objects_summary, dict) else {}
    cache_usage = cache_usage if isinstance(cache_usage, dict) else {}
    valid_libraries = [lib for lib in (libraries or []) if isinstance(lib, dict)]
    by_endpoint_key: dict[tuple[str, str, str], dict] = {}
    by_app: dict[str, dict] = {}
    by_day: dict[str, dict] = {}

    total_hot_hits = 0
    total_cold_thaws = 0
    total_evictions = 0
    total_bytes_thawed = 0
    total_bytes_served = 0
    total_thaw_ms = 0
    total_thaw_samples = 0

    for row in (usage_rows or []):
        if not isinstance(row, dict):
            continue
        endpoint = row.get('endpoint')
        if not isinstance(endpoint, str) or endpoint not in VALID_ENDPOINTS:
            continue
        label = _safe_match(LABEL_RE, row.get('library_label'))
        if not label:
            continue
        app = _safe_app(row.get('app'))
        day = _safe_day(row.get('day'))

        hot_hits = _safe_int(row.get('hot_hits'))
        cold_thaws = _safe_int(row.get('cold_thaws'))
        evictions = _safe_int(row.get('evictions'))
        bytes_thawed = _safe_int(row.get('bytes_thawed'))
        bytes_served = _safe_int(row.get('bytes_served'))
        thaw_ms = _safe_int(row.get('thaw_ms_total'))
        thaw_samples = _safe_int(row.get('thaw_samples'))

        total_hot_hits += hot_hits
        total_cold_thaws += cold_thaws
        total_evictions += evictions
        total_bytes_thawed += bytes_thawed
        total_bytes_served += bytes_served
        total_thaw_ms += thaw_ms
        total_thaw_samples += thaw_samples

        ep_key = (app, endpoint, label)
        ep_bucket = by_endpoint_key.setdefault(ep_key, {
            'app': app,
            'endpoint': endpoint,
            'library_label': label,
            'hot_hits': 0,
            'cold_thaws': 0,
            'evictions': 0,
            'bytes_thawed': 0,
            'bytes_served': 0,
            '_thaw_ms': 0,
            '_thaw_samples': 0,
        })
        ep_bucket['hot_hits'] += hot_hits
        ep_bucket['cold_thaws'] += cold_thaws
        ep_bucket['evictions'] += evictions
        ep_bucket['bytes_thawed'] += bytes_thawed
        ep_bucket['bytes_served'] += bytes_served
        ep_bucket['_thaw_ms'] += thaw_ms
        ep_bucket['_thaw_samples'] += thaw_samples

        app_bucket = by_app.setdefault(app, {
            'app': app,
            'library_count': 0,
            'published_bytes': 0,
            'hot_hits': 0,
            'cold_thaws': 0,
            'evictions': 0,
            'bytes_thawed': 0,
            'bytes_served': 0,
        })
        app_bucket['hot_hits'] += hot_hits
        app_bucket['cold_thaws'] += cold_thaws
        app_bucket['evictions'] += evictions
        app_bucket['bytes_thawed'] += bytes_thawed
        app_bucket['bytes_served'] += bytes_served

        if day:
            day_bucket = by_day.setdefault(day, {
                'day': day,
                'hot_hits': 0,
                'cold_thaws': 0,
                'bytes_thawed': 0,
                'bytes_served': 0,
            })
            day_bucket['hot_hits'] += hot_hits
            day_bucket['cold_thaws'] += cold_thaws
            day_bucket['bytes_thawed'] += bytes_thawed
            day_bucket['bytes_served'] += bytes_served

    published_bytes = 0
    for lib in valid_libraries:
        app = _safe_app(lib.get('app'))
        size = _safe_int(lib.get('bytes'))
        published_bytes += size
        app_bucket = by_app.setdefault(app, {
            'app': app,
            'library_count': 0,
            'published_bytes': 0,
            'hot_hits': 0,
            'cold_thaws': 0,
            'evictions': 0,
            'bytes_thawed': 0,
            'bytes_served': 0,
        })
        app_bucket['library_count'] += 1
        app_bucket['published_bytes'] += size

    frozen_unpacked = _safe_int(objects_summary.get('unpacked_bytes'))
    frozen_packed = _safe_int(objects_summary.get('packed_bytes'))
    object_count = _safe_int(objects_summary.get('object_count'))
    hot_used = _safe_int(cache_usage.get('used_bytes'))
    hot_reserved = _safe_int(cache_usage.get('reserved_bytes'))
    hot_pinned = _safe_int(cache_usage.get('pinned_bytes'))

    cold_total_bytes = max(frozen_unpacked, published_bytes)
    cold_offloaded_bytes = max(0, cold_total_bytes - hot_used)
    offloaded_gib = cold_offloaded_bytes / GIB
    served_gib = total_bytes_served / GIB
    drive_bytes_avoided = max(0, total_bytes_served - total_bytes_thawed)

    monthly_storage_saved = {
        'vps_block': _round_usd(offloaded_gib * BENCHMARKS_USD_PER_GIB['vps_block_storage_month']),
        's3_standard': _round_usd(offloaded_gib * BENCHMARKS_USD_PER_GIB['s3_standard_storage_month']),
        'supabase_storage': _round_usd(offloaded_gib * BENCHMARKS_USD_PER_GIB['supabase_storage_month']),
        'r2': _round_usd(offloaded_gib * BENCHMARKS_USD_PER_GIB['r2_storage_month']),
    }
    window_egress_saved_s3 = _round_usd(served_gib * BENCHMARKS_USD_PER_GIB['s3_egress'])
    monthly_egress_run_rate_s3 = _round_usd(window_egress_saved_s3 * (30.0 / window_days))

    endpoints_out = []
    for bucket in sorted(
        by_endpoint_key.values(),
        key=lambda item: (item['cold_thaws'] + item['hot_hits'], item['bytes_served'], item['library_label']),
        reverse=True,
    ):
        total_ops = bucket['hot_hits'] + bucket['cold_thaws']
        samples = bucket['_thaw_samples']
        endpoints_out.append({
            'app': bucket['app'],
            'endpoint': bucket['endpoint'],
            'library_label': bucket['library_label'],
            'hot_hits': bucket['hot_hits'],
            'cold_thaws': bucket['cold_thaws'],
            'evictions': bucket['evictions'],
            'hit_ratio': round(bucket['hot_hits'] / total_ops, 4) if total_ops > 0 else None,
            'bytes_thawed': bucket['bytes_thawed'],
            'bytes_served': bucket['bytes_served'],
            'avg_thaw_ms': round(bucket['_thaw_ms'] / samples) if samples > 0 else None,
        })

    apps_out = []
    for bucket in sorted(
        by_app.values(),
        key=lambda item: (item['cold_thaws'] + item['hot_hits'], item['published_bytes'], item['app']),
        reverse=True,
    ):
        total_ops = bucket['hot_hits'] + bucket['cold_thaws']
        apps_out.append({
            **bucket,
            'hit_ratio': round(bucket['hot_hits'] / total_ops, 4) if total_ops > 0 else None,
        })

    total_ops = total_hot_hits + total_cold_thaws
    return {
        'window_days': window_days,
        'totals': {
            'hot_hits': total_hot_hits,
            'cold_thaws': total_cold_thaws,
            'evictions': total_evictions,
            'hit_ratio': round(total_hot_hits / total_ops, 4) if total_ops > 0 else None,
            'bytes_thawed': total_bytes_thawed,
            'bytes_served': total_bytes_served,
            'drive_bytes_avoided': drive_bytes_avoided,
            'avg_thaw_ms': round(total_thaw_ms / total_thaw_samples) if total_thaw_samples > 0 else None,
        },
        'storage': {
            'object_count': object_count,
            'library_count': len(valid_libraries),
            'frozen_unpacked_bytes': frozen_unpacked,
            'frozen_packed_bytes': frozen_packed,
            'published_bytes': published_bytes,
            'hot_used_bytes': hot_used,
            'hot_reserved_bytes': hot_reserved,
            'hot_pinned_bytes': hot_pinned,
            'hot_small_bytes': _safe_int(cache_usage.get('small_hot_bytes')),
            'hot_bulk_bytes': _safe_int(cache_usage.get('bulk_bytes')),
            'hot_cap_bytes': _safe_int(cap_bytes),
            'cold_offloaded_bytes': cold_offloaded_bytes,
        },
        'savings': {
            'benchmarks_usd_per_gib': dict(BENCHMARKS_USD_PER_GIB),
            'monthly_storage_saved_usd': monthly_storage_saved,
            'window_egress_saved_usd': {'s3_standard': window_egress_saved_s3},
            'monthly_total_saved_usd': {
                'vs_vps_block_plus_s3_egress': _round_usd(
                    monthly_storage_saved['vps_block'] + monthly_egress_run_rate_s3
                ),
                'vs_s3_storage_plus_egress': _round_usd(
                    monthly_storage_saved['s3_standard'] + monthly_egress_run_rate_s3
                ),
                'vs_supabase_storage_plus_egress': _round_usd(
                    monthly_storage_saved['supabase_storage'] + monthly_egress_run_rate_s3
                ),
                'vs_r2_storage': monthly_storage_saved['r2'],
            },
        },
        'by_app': apps_out,
        'by_endpoint': endpoints_out,
        'daily': sorted(by_day.values(), key=lambda item: item['day'], reverse=True),
        'thaw_phases': thaw_phases,
    }
