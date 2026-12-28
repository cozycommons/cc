"""Process-local aggregates. Callers supply fixed outcomes and validated host buckets only."""
from collections import Counter, defaultdict
import logging
from threading import Lock

_logger = logging.getLogger(__name__)
_lock = Lock()
_links = defaultdict(Counter)
_searches = Counter()


def map_link(outcome, host):
    with _lock:
        _links[outcome][host] += 1
    if outcome != 'ok':
        _logger.info('bikes.map_link host=%s outcome=%s', host, outcome)


def place_search(outcome):
    with _lock:
        _searches[outcome] += 1
    if outcome in ('zero_results', 'external_error'):
        _logger.info('bikes.place_search outcome=%s', outcome)


def summary():
    with _lock:
        return {'map_link': {k: dict(v) for k, v in _links.items()}, 'place_search': dict(_searches)}
