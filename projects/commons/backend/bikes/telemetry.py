"""Process-local aggregates. Callers supply fixed outcomes and validated host buckets only."""
from collections import Counter, defaultdict
import logging
from threading import Lock

_logger = logging.getLogger(__name__)
_lock = Lock()
_links = defaultdict(Counter)
_searches = Counter()


_ALLOWED_HOSTS = {host: host for host in (
    'maps.app.goo.gl', 'goo.gl', 'share.google', 'g.co', 'maps.apple',
    'www.google.com', 'google.com', 'm.google.com', 'maps.google.com',
    'maps.apple.com', 'other',
)}
_ALLOWED_LINK_OUTCOMES = {outcome: outcome for outcome in (
    'ok', 'error:unsupported_host', 'error:outside_area',
    'error:redirect_failed', 'error:no_location',
)}
_ALLOWED_SEARCH_OUTCOMES = {outcome: outcome for outcome in (
    'local_hit', 'external_hit', 'zero_results', 'external_error',
)}


def map_link(outcome, host):
    safe_outcome = _ALLOWED_LINK_OUTCOMES.get(outcome, 'error:other')
    safe_host = _ALLOWED_HOSTS.get(host, 'other')
    with _lock:
        _links[safe_outcome][safe_host] += 1
    if safe_outcome != 'ok':
        _logger.info('bikes.map_link host=%s outcome=%s', safe_host, safe_outcome)


def place_search(outcome):
    safe_outcome = _ALLOWED_SEARCH_OUTCOMES.get(outcome, 'other')
    with _lock:
        _searches[safe_outcome] += 1
    if safe_outcome in ('zero_results', 'external_error'):
        _logger.info('bikes.place_search outcome=%s', safe_outcome)


def summary():
    with _lock:
        return {'map_link': {k: dict(v) for k, v in _links.items()}, 'place_search': dict(_searches)}
