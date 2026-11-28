"""ESPN read policies. The reusable gateway knows no Courtside defaults."""
from __future__ import annotations

import hashlib
import fcntl
import hmac
import http.client
import json
import os
import re
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from .read_gateway import ReadGateway, GatewayError, AuthRejected

LIMITS = {'fantasy': (0.8, 1), 'public': (1.0, 1), 'image': (0.8, 1), 'nba-stats': (1/1.75, 1), 'dataverse': (0.5, 1),
          'nba-official': (0.5, 1), 'basketball-monster': (0.5, 1)}
# ESPN hosts (fantasy, public, image) share a soft daily target. Pacing, auth latches and
# host circuit breakers still apply; an exhausted daily counter never blocks operations.
DAILY_BUDGET = 4000
# Non-ESPN hosts have their own buckets and never draw from ESPN's. stats.nba.com is
# unofficial and tolerates little: 1.75s plus 0-0.5s jitter between GETs, 200/day, and six
# hours off after three straight failures. SportsDataverse release files on GitHub:
# 3 stamps plus up to 9 small files per run; a study may raise it (set_host_budget).
# The NBA's official injury report (absence-v1): one index page plus one PDF per pundit-watch
# run, at most 33 runs a day.
HOST_POLICIES = {'nba-stats': {'budget': 200, 'jitter': 0.5, 'trip_after': 3, 'trip_seconds': 6*3600},
                 'dataverse': {'budget': 60, 'trip_after': 3, 'trip_seconds': 6*3600},
                 'nba-official': {'budget': 80, 'trip_after': 3, 'trip_seconds': 6*3600},
                 'basketball-monster': {'budget': 1}}
NBA_STATS_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) '
                  'Chrome/130.0.0.0 Safari/537.36',
    'Accept': 'application/json, text/plain, */*', 'Accept-Language': 'en-US,en;q=0.9',
    'Referer': 'https://www.nba.com/', 'Origin': 'https://www.nba.com',
    'x-nba-stats-origin': 'stats', 'x-nba-stats-token': 'true'}
_gateways = {}
_lock = threading.Lock()
_refresh = threading.local()


@contextmanager
def refreshed():
    """The owner's hard refresh: this thread's fantasy GETs reread every expiring response
    and store it. Never critical, so it cannot spend the transaction reserve; public feeds,
    permanent settled periods and other threads keep their cache."""
    previous = getattr(_refresh, 'on', False)
    _refresh.on = True
    try:
        yield
    finally:
        _refresh.on = previous


def caller():
    """Who is reading: the server worker's thread name, else the CLI command or script."""
    name = threading.current_thread().name
    if name != 'MainThread':
        # Pool threads end in '_<n>' (thread_name_prefix); request threads are 'Thread-<n> (...)'.
        return 'request' if name.startswith('Thread-') else re.sub(r'_\d+$', '', name)
    stem = Path(sys.argv[0]).stem if sys.argv and sys.argv[0] else ''
    if stem in ('courtside', '__main__', 'cli') and len(sys.argv) > 1:
        return sys.argv[1]
    return stem or 'unknown'


def gateway():
    root = Path(os.environ.get('COURTSIDE_DATA_DIR', Path.home()/'.local/share/courtside')) / 'espn-reads'
    with _lock:
        if str(root) not in _gateways:
            _gateways[str(root)] = ReadGateway(root, limits=LIMITS, daily_budget=DAILY_BUDGET, enforce_daily_budget=False,
                host_policies=HOST_POLICIES, caller=caller,
                day_key=lambda ts: datetime.fromtimestamp(ts, ZoneInfo('America/Los_Angeles')).date().isoformat())
        return _gateways[str(root)]


def auth_scope(cookie):
    # Key stays local; only HMACs and response bodies enter SQLite.
    directory = gateway().directory
    path = directory / 'scope.key'
    with (directory/'scope.lock').open('a+b') as lock:
        os.chmod(directory/'scope.lock', 0o600)
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not path.exists():
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, 'wb') as stream:
                stream.write(os.urandom(32))
        key = path.read_bytes()
    return hmac.new(key, cookie.encode(), hashlib.sha256).hexdigest()


def html_login(raw):
    text = raw[:1000].decode('utf-8', errors='replace').strip().lower()
    return text.startswith('<') or '<html' in text or 'login' in text


def scoreboard_ttl(payload):
    events = payload.get('events', []) if isinstance(payload, dict) else []
    states = [(e.get('status') or {}).get('type') or {} for e in events]
    if states and all(s.get('completed') is True and s.get('state') == 'post' for s in states):
        return None
    if any(s.get('state') == 'in' for s in states):
        return 60
    # Refresh before tipoff, even if the response was fetched hours earlier.
    now = datetime.now().astimezone().timestamp()
    starts = []
    for event in events:
        try:
            start = datetime.fromisoformat(event['date'].replace('Z', '+00:00')).timestamp()
            state = (event.get('status') or {}).get('type') or {}
            if state.get('state') != 'post' and start <= now:
                return 60
            if start > now:
                starts.append(start-now)
        except (KeyError, ValueError, TypeError):
            pass
    if states and any(s.get('state') != 'post' for s in states) and not starts:
        return 60
    return max(1, min([7200, *starts]))


def public_json(url, *, timeout=15, endpoint=None, opener=None, refresh=False):
    from .espn_client import EspnError, USER_AGENT
    path = urllib.parse.urlsplit(url).path
    if path.endswith('/scoreboard'):
        ttl, name = scoreboard_ttl, 'scoreboard'
    elif path.endswith('/summary'):
        # Keep correcting final boxes refreshable; finalized fantasy periods have
        # a separate explicit permanent cache policy.
        ttl, name = summary_ttl, 'boxscore'
    elif path.endswith('/depthcharts'):
        ttl, name = 3600, 'depthcharts'
    elif path.endswith('/injuries'):
        ttl, name = 300, 'injuries'
    else:
        ttl, name = 3600, 'public-other'
    try:
        return gateway().get(url, headers={'User-Agent': USER_AGENT, 'Accept': 'application/json'},
            host='public', endpoint=endpoint or name, timeout=timeout, ttl=ttl, opener=opener, refresh=refresh)
    except GatewayError as error:
        raise EspnError(f'ESPN public read: {error}', status=error.status) from error


def summary_ttl(payload):
    """Live rotation reads expire quickly; completed boxes still allow stat corrections."""
    competitions = (payload.get('header') or {}).get('competitions') or []
    if any((c.get('status') or {}).get('type', {}).get('state') == 'in' for c in competitions):
        return 60
    return 3600


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def fantasy_json(url, headers, *, fresh=False, refresh=False, ttl=60, validate=None):
    from .espn_client import EspnError, EspnAuthError, AUTH_EXPIRED_MESSAGE
    scope = auth_scope(headers.get('Cookie', ''))
    query = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
    views = query.get('view', [])
    endpoint = ('activity' if 'kona_league_communication' in views else
                'available-players' if 'X-Fantasy-Filter' in headers and '/leagues/' in url else
                'players' if '/players' in url else
                'league-settings' if set(views) <= {'mSettings', 'mDraftDetail'} else
                'league-period' if 'scoringPeriodId' in query else 'league')
    try:
        # Redirects must never forward authenticated headers to another host.
        return gateway().get(url, headers=headers, host='fantasy', endpoint=endpoint,
            scope=scope, fresh=fresh, refresh=not fresh and (refresh or getattr(_refresh, 'on', False)), ttl=ttl,
            auth_body=html_login, critical=fresh, validate=validate,
            opener=authenticated_open)
    except AuthRejected as error:
        raise EspnAuthError(AUTH_EXPIRED_MESSAGE, status=error.status) from error
    except GatewayError as error:
        raise EspnError(f'ESPN read: {error}', status=error.status) from error


def authenticated_open(request, **kwargs):
    return urllib.request.build_opener(NoRedirect()).open(request, **kwargs)


def public_bytes(url, *, timeout=15, endpoint=None, opener=None):
    from .espn_client import EspnError, USER_AGENT
    try:
        return gateway().get(url, headers={'User-Agent': USER_AGENT, 'Accept': 'application/json'},
            host='public', endpoint=endpoint or 'public-artifact', timeout=timeout,
            ttl=3600, opener=opener, decode=lambda raw: raw, result_type='bytes')
    except GatewayError as error:
        raise EspnError(f'ESPN public read: {error}', status=error.status) from error


class _Response:
    def __init__(self, connection, response):
        self.connection, self.response, self.headers = connection, response, response.headers

    def read(self, size=-1):
        return self.response.read(size)

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.connection.close()


def keep_alive_open(request, *, timeout):
    """urllib always sends `Connection: close`, which stats.nba.com answers by stalling."""
    parts = urllib.parse.urlsplit(request.full_url)
    connection = http.client.HTTPSConnection(parts.netloc, timeout=timeout)
    try:
        connection.request('GET', parts.path + '?' + parts.query,
                           headers={**dict(request.header_items()), 'Connection': 'keep-alive'})
        response = connection.getresponse()
    except BaseException:
        connection.close()
        raise
    if response.status != 200:
        connection.close()
        raise urllib.error.HTTPError(request.full_url, response.status, response.reason, response.headers, None)
    return _Response(connection, response)


def nba_stats_json(endpoint, params, *, timeout=30, opener=None):
    """One league-wide stats.nba.com GET (research store only). Raises GatewayError."""
    url = f'https://stats.nba.com/stats/{endpoint}?' + urllib.parse.urlencode(params)
    return gateway().get(url, headers=NBA_STATS_HEADERS, host='nba-stats', endpoint='nba-stats-' + endpoint,
                         timeout=timeout, ttl=3600, opener=opener or keep_alive_open)


def dataverse_bytes(url, *, timeout=60, opener=None):
    """One SportsDataverse release file (research store only). Never cached; raises GatewayError."""
    from .espn_client import USER_AGENT
    return gateway().get(url, headers={'User-Agent': USER_AGENT, 'Accept': '*/*'}, host='dataverse',
                         endpoint='dataverse', timeout=timeout, ttl=0, opener=opener,
                         decode=lambda raw: raw, result_type='bytes')


def nba_official_bytes(url, *, timeout=30, opener=None):
    """One official.nba.com injury-report page or PDF (absence-v1, display only). Never cached."""
    from .espn_client import USER_AGENT
    return gateway().get(url, headers={'User-Agent': USER_AGENT, 'Accept': '*/*'}, host='nba-official',
                         endpoint='nba-official', timeout=timeout, ttl=0, opener=opener,
                         decode=lambda raw: raw, result_type='bytes')


def cached_scoreboard(day):
    from .espn_client import USER_AGENT
    url = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates='+day.strftime('%Y%m%d')
    return gateway().peek(url, {'User-Agent': USER_AGENT, 'Accept': 'application/json'})
