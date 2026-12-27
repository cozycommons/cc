"""Live Citi Bike dock availability from the public GBFS feed (no auth).

Station locations change rarely and status refreshes every minute. Feeds are
cached process-wide. Past its TTL a feed is still served while one background
thread refreshes it, so a request never waits on Citi Bike once the cache is
warm; only a cold start, or a feed older than MAX_STALE_S, fetches inline. One
attempt per fetch with a hard timeout; failures raise GbfsError without the
provider's response text, and a failed background refresh keeps the old copy.
After an inline fetch fails, requests fail fast for FAIL_COOLDOWN_S instead of
each waiting out the timeout: these routes share the API's worker threads, so a
Citi Bike outage must not hold them all.
"""
from collections import defaultdict, deque
from dataclasses import replace
import json
import logging
import threading
import time
import urllib.request

from .wait import Dock

logger = logging.getLogger(__name__)

FEED = 'https://gbfs.lyft.com/gbfs/2.3/bkn/en/'
TTL_S = {'station_information': 3600.0, 'station_status': 60.0, 'system_alerts': 300.0}
# Live counts older than this would mislead, so a request fetches inline instead.
MAX_STALE_S = {'station_information': 86400.0, 'station_status': 300.0, 'system_alerts': 3600.0}
TIMEOUT_S = 10
FAIL_COOLDOWN_S = 30.0
# An older copy within this is a lagging CDN node. Further back, Citi Bike may have reset its
# clock: believed only once a second fetch is also that far back and newer than the first.
OLDER_COPY_S = 900
MAX_BYTES = 8_000_000

_lock = threading.Lock()
_cache = {}  # feed -> (fetched at, stations)
_refreshing = set()
_fetching = {feed: threading.Lock() for feed in TTL_S}
_failed = {}  # feed -> when its last inline fetch failed
_behind = {}  # feed -> last_updated of the last copy refused for being far behind the one we hold
_trusted = {}  # feed -> last_updated of the last stamped copy, while the one we hold has none
_joined = (None, None, None)  # (info, status, docks): rebuilt only when a feed changes


class GbfsError(Exception):
    pass


class Feed(list):
    """Rows with Citi Bike's own time for them (epoch seconds, or None), so one is never read without the other."""

    def __init__(self, rows, updated=None):
        super().__init__(rows)
        self.updated = updated


def _fetch(feed):
    try:
        with urllib.request.urlopen(FEED + feed + '.json', timeout=TIMEOUT_S) as response:
            body = response.read(MAX_BYTES + 1)
    except OSError as error:
        raise GbfsError(f'{feed}: {type(error).__name__}') from None
    if len(body) > MAX_BYTES:
        raise GbfsError(f'{feed}: response too large')
    try:
        payload = json.loads(body)
        # Alerts (suspensions, closures for storms or events) come as data.alerts.
        stations = payload['data']['alerts' if feed == 'system_alerts' else 'stations']
        stamp = payload.get('last_updated')
        return Feed(stations, int(stamp) if isinstance(stamp, (int, float)) else None)
    except (ValueError, KeyError, TypeError):
        raise GbfsError(f'{feed}: unexpected response') from None


def feed_updated_at(rows):
    """When Citi Bike built these rows (epoch seconds), or None."""
    return getattr(rows, 'updated', None)


def _goes_back(feed, rows):
    """Whether this copy is out of order: accepting it would replace newer counts with older ones."""
    stamp, held = feed_updated_at(rows), feed_updated_at(_cache[feed][1]) if feed in _cache else None
    held = _trusted.get(feed) if held is None else held
    if stamp is None:
        # Taken as it is, but the next stamped copy still has to be newer than the last stamped one.
        if held is not None:
            _trusted[feed] = held
        return False
    if held is None or stamp > held:
        _behind.pop(feed, None)
        _trusted.pop(feed, None)
        return False
    if held - stamp <= OLDER_COPY_S:
        return True
    earlier, _behind[feed] = _behind.get(feed), stamp
    if earlier is None or not earlier < stamp:
        return True
    _behind.pop(feed)
    _trusted.pop(feed, None)
    return False


def _store(feed):
    rows = _fetch(feed)
    with _lock:
        if _goes_back(feed, rows):
            rows = _cache[feed][1]
        _cache[feed] = (time.monotonic(), rows)
    return rows


def _refresh(feed):
    try:
        _store(feed)
    except GbfsError as error:
        logger.warning('Citi Bike GBFS refresh failed: %s', error)
    finally:
        with _lock:
            _refreshing.discard(feed)


def start_refresh(feed):
    threading.Thread(target=_refresh, args=(feed,), name=f'gbfs-{feed}', daemon=True).start()


def _feed(feed):
    with _lock:
        cached = _cache.get(feed)
        age = time.monotonic() - cached[0] if cached else None
        if age is not None and age < MAX_STALE_S[feed]:
            if age >= TTL_S[feed] and feed not in _refreshing:
                _refreshing.add(feed)
                start_refresh(feed)
            return cached[1]
    # Cold or too stale: one request fetches; concurrent ones wait for it, then reuse
    # it, or fail fast if it failed.
    _fail_fast(feed)
    with _fetching[feed]:
        with _lock:
            cached = _cache.get(feed)
            if cached and time.monotonic() - cached[0] < MAX_STALE_S[feed]:
                return cached[1]
        _fail_fast(feed)
        try:
            return _store(feed)
        except GbfsError:
            with _lock:
                _failed[feed] = time.monotonic()
            raise


def _fail_fast(feed):
    with _lock:
        failed = _failed.get(feed)
    if failed is not None and time.monotonic() - failed < FAIL_COOLDOWN_S:
        raise GbfsError(f'{feed}: failed recently')


def alerts(now):
    """Citi Bike's active system alerts, newest feed copy; [] when the feed is unavailable.

    Alerts carry storm suspensions and station closures for events. They never
    block an answer, so a failure here only drops them."""
    try:
        items = _feed('system_alerts')
    except GbfsError:
        return []
    stamp = now.timestamp()
    active = []
    for alert in items:
        times = alert.get('times') or []
        if times and not any(t.get('start', 0) <= stamp <= (t.get('end') or float('inf')) for t in times):
            continue
        active.append({'type': alert.get('type'), 'summary': alert.get('summary'),
                       'description': alert.get('description'), 'station_ids': alert.get('station_ids') or []})
    return active


def status_age_s():
    """Seconds since station_status was fetched (0 before the first fetch)."""
    with _lock:
        cached = _cache.get('station_status')
    return time.monotonic() - cached[0] if cached else 0.0


class SnapshotHistory:
    """Half an hour of counts by the feed's own time, for each station's recent change."""

    def __init__(self):
        self.snapshots = deque(maxlen=31)

    def update(self, stamp, docks):
        if self.snapshots and self.snapshots[-1][0] - stamp > OLDER_COPY_S:
            self.snapshots.clear()  # the feed's clock was reset
        while self.snapshots and stamp - self.snapshots[0][0] > 1800:
            self.snapshots.popleft()
        past = [next((row for t, row in reversed(self.snapshots) if delay <= stamp - t <= delay + 120), {})
                for delay in (300, 900)]
        totals = defaultdict(lambda: [0, 0])
        current = {}
        def cell(d):
            return int(d.lat * 150), int(d.lng * 120)

        for d in docks:
            if d.reported and stamp - d.reported > 900 or not (d.renting and d.returning):
                continue
            current[d.short_name] = d.bikes
            local = totals[cell(d)]
            local[0] += d.bikes
            local[1] += d.bikes + d.docks
        # A repeated or older feed is answered but not recorded: it is not a new observation.
        if not self.snapshots or stamp > self.snapshots[-1][0]:
            self.snapshots.append((stamp, current))
        result = []
        for d in docks:
            bikes, capacity = totals[cell(d)]
            if d.short_name in current:
                bikes -= d.bikes
                capacity -= d.bikes + d.docks
            pressure = 2 * bikes / capacity - 1 if capacity else 0.0
            recent, older = [d.bikes - row[d.short_name] if d.short_name in row else None for row in past]
            result.append(replace(d, delta_5m=recent, delta_15m=older, pressure=pressure))
        return result


_history = SnapshotHistory()
_join_lock = threading.Lock()


def reset_cache():
    """Forget cached feeds (tests only)."""
    global _joined
    _history.snapshots.clear()
    _cache.clear()
    _refreshing.clear()
    _failed.clear()
    _behind.clear()
    _trusted.clear()
    _joined = (None, None, None)


def docks():
    """Every station in service, as a Feed carrying the time of the status copy it came from."""
    global _joined
    info_feed, status_feed = _feed('station_information'), _feed('station_status')
    if _joined[0] is info_feed and _joined[1] is status_feed:
        return _joined[2]
    with _join_lock:
        if _joined[0] is info_feed and _joined[1] is status_feed:
            return _joined[2]
        updated = feed_updated_at(status_feed)
        found = Feed(_history.update(updated or time.time(), join_feeds(info_feed, status_feed)), updated)
        _joined = (info_feed, status_feed, found)
        return found


def join_feeds(info_feed, status_feed):
    status = {s.get('station_id'): s for s in status_feed if isinstance(s, dict)}
    found = []
    for info in info_feed:
        # One malformed station is skipped, not a 500 on every route for an hour.
        try:
            live = status.get(info['station_id'])
            if not live or not live.get('is_installed'):
                continue
            found.append(Dock(str(info['short_name']), str(info['name']), float(info['lat']), float(info['lon']),
                              int(live.get('num_docks_available') or 0), bool(live.get('is_returning')),
                              int(live.get('num_bikes_available') or 0), bool(live.get('is_renting')),
                              int(live.get('num_ebikes_available') or 0), int(live.get('last_reported') or 0),
                              int(live.get('num_docks_disabled') or 0)))
        except (KeyError, TypeError, ValueError):
            continue
    if not found:
        raise GbfsError('no installed stations')
    return found
