"""Parse and safely expand Google Maps and Apple Maps share links into NYC coordinates.

Direct URLs (google.com/maps/..., maps.apple.com/...) are parsed in memory with zero
outbound network calls. Short mobile redirect links (maps.app.goo.gl/..., goo.gl/maps/...)
follow ONLY strict allowlisted HTTPS Location headers (no HTML scraping, no arbitrary hosts).
"""
from functools import lru_cache
import re
import string
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, quote, unquote_plus, urljoin, urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener

from . import places
from .model import SERVICE_AREA

URL_RE = re.compile(r'https?://[^\s<>"]+', re.I)
COORD_PAIR_RE = re.compile(r'^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$')
AT_COORD_RE = re.compile(r'@(-?\d+\.\d+),(-?\d+\.\d+)')
PIN_3D4D_RE = re.compile(r'!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)')
WAYPOINT_1D2D_RE = re.compile(r'!1d(-?\d+\.\d+)!2d(-?\d+\.\d+)')

SHORT_HOSTS = {'maps.app.goo.gl', 'goo.gl'}
SHORT_APP_PATH_RE = re.compile(r'^/([A-Za-z0-9_-]{4,64})/?$')
SHORT_GOO_PATH_RE = re.compile(r'^/maps/([A-Za-z0-9_-]{4,64})/?$')
_TOKEN_ALPHABET = {ch: ch for ch in (string.ascii_letters + string.digits + '_-')}
GOOGLE_HOSTS = {'www.google.com', 'google.com', 'maps.google.com'}
APPLE_HOSTS = {'maps.apple.com'}
ALLOWED_REDIRECT_HOSTS = SHORT_HOSTS | GOOGLE_HOSTS
CURRENT_LOC_TOKENS = {'', 'my location', 'current location', 'your location'}

TIMEOUT_S = 4
MAX_HOPS = 3


class MapLinkError(ValueError):
    """Raised when a URL is unsupported, unreachable, or outside the Citi Bike area."""


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_OPENER = build_opener(_NoRedirect)


def extract_url(text: str) -> str:
    """Pull the first http(s) URL out of pasted share text (e.g. 'Place https://maps.app.goo.gl/...')."""
    match = URL_RE.search(text or '')
    if not match:
        raise MapLinkError('Paste a Google Maps or Apple Maps link.')
    return match.group(0).rstrip('\'".,);')


def _validate_url(raw: str):
    parsed = urlparse(raw)
    if parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password or parsed.port:
        raise MapLinkError('Only HTTPS Google Maps and Apple Maps links are supported.')
    host = parsed.hostname.lower()
    if host == 'goo.gl' and not parsed.path.startswith('/maps/'):
        raise MapLinkError('Only Google Maps links are supported.')
    if host in GOOGLE_HOSTS and host != 'maps.google.com' and not parsed.path.startswith('/maps'):
        raise MapLinkError('Only Google Maps links are supported.')
    if host not in (SHORT_HOSTS | GOOGLE_HOSTS | APPLE_HOSTS):
        raise MapLinkError('Only Google Maps and Apple Maps links are supported.')
    return parsed, host


def _in_service_area(lat: float, lng: float) -> bool:
    return SERVICE_AREA[0] <= lat <= SERVICE_AREA[1] and SERVICE_AREA[2] <= lng <= SERVICE_AREA[3]


def _parse_coord_pair(text: str):
    m = COORD_PAIR_RE.match(text or '')
    if not m:
        return None
    lat, lng = float(m.group(1)), float(m.group(2))
    return (lat, lng) if -90 <= lat <= 90 and -180 <= lng <= 180 else None


def _clean_label(raw: str) -> str:
    return unquote_plus(raw or '').strip()


def _resolve_name(name: str, near=None):
    """Fallback to local NYC places index when a Maps URL carries a place name without coordinates."""
    if not name or name.lower() in CURRENT_LOC_TOKENS:
        return None
    found = places.search(name, limit=1, near=near)
    if not found:
        return None
    p = found[0]
    return {'name': p['label'], 'lat': p['lat'], 'lng': p['lng']}


def _point(name, lat, lng):
    if not _in_service_area(lat, lng):
        raise MapLinkError('That Maps link is outside the Citi Bike area.')
    return {'name': (name or 'Pinned place').strip() or 'Pinned place', 'lat': round(lat, 5), 'lng': round(lng, 5)}


def _untainted_token(raw: str) -> str:
    """Reconstruct a validated short-link token from a fixed character table."""
    return quote(''.join(_TOKEN_ALPHABET[ch] for ch in raw), safe='')


def _canonical_short_url(parsed, host: str) -> str:
    """Reconstruct short Google Maps URLs from literal origins and strict token paths."""
    if host == 'maps.app.goo.gl':
        m = SHORT_APP_PATH_RE.match(parsed.path)
        if not m:
            raise MapLinkError('That Google Maps short link is not valid.')
        return 'https://maps.app.goo.gl/' + _untainted_token(m.group(1))
    if host == 'goo.gl':
        m = SHORT_GOO_PATH_RE.match(parsed.path)
        if not m:
            raise MapLinkError('Only Google Maps links are supported.')
        return 'https://goo.gl/maps/' + _untainted_token(m.group(1))
    raise MapLinkError('Unsupported short Maps host.')


@lru_cache(maxsize=256)
def expand_short_url(url: str) -> str:
    """Follow at most MAX_HOPS allowlisted HTTPS redirects, reading only Location headers."""
    current = url
    for _ in range(MAX_HOPS):
        parsed, host = _validate_url(current)
        if host not in SHORT_HOSTS:
            return current
        safe_url = _canonical_short_url(parsed, host)
        req = Request(safe_url, method='HEAD', headers={'User-Agent': 'CozyBikes/1.0'})
        location = None
        try:
            with _OPENER.open(req, timeout=TIMEOUT_S) as resp:
                location = resp.headers.get('Location')
        except HTTPError as err:
            if 300 <= err.code < 400:
                location = err.headers.get('Location')
            elif err.code == 405:
                # Fallback to GET header read only if a redirector rejects HEAD.
                try:
                    with _OPENER.open(Request(safe_url, headers={'User-Agent': 'CozyBikes/1.0'}), timeout=TIMEOUT_S) as resp:
                        location = resp.headers.get('Location')
                except HTTPError as get_err:
                    if 300 <= get_err.code < 400:
                        location = get_err.headers.get('Location')
                    else:
                        raise MapLinkError('Could not expand that short Maps link.') from None
                except (URLError, TimeoutError):
                    raise MapLinkError('Could not reach Google Maps to expand that link.') from None
            else:
                raise MapLinkError('Could not expand that short Maps link.') from None
        except (URLError, TimeoutError):
            raise MapLinkError('Could not reach Google Maps to expand that link.') from None
        if not location:
            raise MapLinkError('That short link did not redirect to a Google Maps location.')
        next_url = urljoin(safe_url, location)
        next_parsed, next_host = _validate_url(next_url)
        if next_host not in ALLOWED_REDIRECT_HOSTS:
            raise MapLinkError('That short link redirected outside Google Maps.')
        current = next_parsed.geturl()
    return current


def _parse_google_dir(parsed, qs):
    origin_q = (qs.get('origin') or qs.get('saddr') or [''])[0]
    dest_q = (qs.get('destination') or qs.get('daddr') or [''])[0]
    if origin_q or dest_q:
        origin_pt = _resolve_endpoint(origin_q)
        dest_pt = _resolve_endpoint(dest_q, near=(origin_pt['lat'], origin_pt['lng']) if origin_pt else None)
        if not dest_pt and not origin_pt:
            raise MapLinkError('Could not find locations in that Google Maps route.')
        return {'kind': 'route', 'from': origin_pt, 'to': dest_pt}

    after = parsed.path.split('/maps/dir/', 1)[1]
    raw_parts = after.split('/')
    stops = []
    for seg in raw_parts:
        if seg.startswith('@') or seg.startswith('data='):
            break
        stops.append(_clean_label(seg))
    # Drop trailing empty slashes but preserve a leading empty segment (means "Your location").
    while len(stops) > 1 and stops[-1] == '':
        stops.pop()

    waypoints = [(float(lat), float(lng)) for lng, lat in WAYPOINT_1D2D_RE.findall(parsed.path)]
    if len(stops) >= 2:
        from_label, to_label = stops[0], stops[-1]
        from_pt = None
        if from_label.lower() not in CURRENT_LOC_TOKENS:
            c = _parse_coord_pair(from_label)
            if c:
                from_pt = _point(from_label, *c)
            elif len(waypoints) >= 2:
                from_pt = _point(from_label, *waypoints[0])
            else:
                from_pt = _resolve_name(from_label)
        to_pt = None
        if to_label.lower() not in CURRENT_LOC_TOKENS:
            c = _parse_coord_pair(to_label)
            if c:
                to_pt = _point(to_label, *c)
            elif waypoints:
                to_pt = _point(to_label, *waypoints[-1])
            else:
                to_pt = _resolve_name(to_label, near=(from_pt['lat'], from_pt['lng']) if from_pt else None)
        if from_pt or to_pt:
            return {'kind': 'route', 'from': from_pt, 'to': to_pt}
    elif len(stops) == 1 and stops[0]:
        c = _parse_coord_pair(stops[0])
        to_pt = _point(stops[0], *c) if c else (
            _point(stops[0], *waypoints[-1]) if waypoints else _resolve_name(stops[0])
        )
        if to_pt:
            return {'kind': 'route', 'from': None, 'to': to_pt}
    raise MapLinkError('Could not read start or destination from that Google Maps route.')


def _resolve_endpoint(raw: str, near=None):
    label = _clean_label(raw)
    if not label or label.lower() in CURRENT_LOC_TOKENS:
        return None
    c = _parse_coord_pair(label)
    if c:
        return _point('Pinned place', *c)
    return _resolve_name(label, near=near)


def _parse_google_place(parsed, qs):
    name = ''
    if '/maps/place/' in parsed.path:
        seg = parsed.path.split('/maps/place/', 1)[1].split('/')[0]
        if seg and not seg.startswith('@'):
            name = _clean_label(seg)
    if not name:
        name = _clean_label((qs.get('q') or qs.get('query') or [''])[0])

    # Prefer exact pin (!3d/!4d), then explicit coord query, then viewport center (@lat,lng).
    m_pin = PIN_3D4D_RE.findall(parsed.path)
    if m_pin:
        lat, lng = float(m_pin[-1][0]), float(m_pin[-1][1])
        return {'kind': 'place', 'destination': _point(name or 'Pinned place', lat, lng)}

    for key in ('q', 'query', 'll', 'center'):
        val = (qs.get(key) or [''])[0]
        c = _parse_coord_pair(val)
        if c:
            return {'kind': 'place', 'destination': _point(name if name != val else 'Pinned place', *c)}

    m_at = AT_COORD_RE.search(parsed.path)
    if m_at:
        lat, lng = float(m_at.group(1)), float(m_at.group(2))
        return {'kind': 'place', 'destination': _point(name or 'Pinned place', lat, lng)}

    if name:
        found = _resolve_name(name)
        if found:
            return {'kind': 'place', 'destination': found}
    raise MapLinkError('Could not find a location in that Google Maps link.')


def _parse_apple(parsed, qs):
    saddr = (qs.get('saddr') or [''])[0]
    daddr = (qs.get('daddr') or [''])[0]
    if saddr or daddr:
        from_pt = _resolve_endpoint(saddr)
        to_pt = _resolve_endpoint(daddr, near=(from_pt['lat'], from_pt['lng']) if from_pt else None)
        if from_pt or to_pt:
            return {'kind': 'route', 'from': from_pt, 'to': to_pt}
    ll = (qs.get('ll') or qs.get('coordinate') or [''])[0]
    name = _clean_label((qs.get('q') or qs.get('name') or qs.get('address') or [''])[0])
    c = _parse_coord_pair(ll) or _parse_coord_pair(name)
    if c:
        return {'kind': 'place', 'destination': _point(name if not _parse_coord_pair(name) else 'Pinned place', *c)}
    if name:
        found = _resolve_name(name)
        if found:
            return {'kind': 'place', 'destination': found}
    raise MapLinkError('Could not find a location in that Apple Maps link.')


def resolve_map_link(raw_text: str):
    """Extract, optionally expand, and parse a Google Maps or Apple Maps link."""
    url = extract_url(raw_text)
    parsed, host = _validate_url(url)
    if host in SHORT_HOSTS:
        url = expand_short_url(url)
        parsed, host = _validate_url(url)
    qs = parse_qs(parsed.query)
    if host in APPLE_HOSTS:
        return _parse_apple(parsed, qs)
    if '/maps/dir' in parsed.path or 'daddr' in qs or 'destination' in qs:
        return _parse_google_dir(parsed, qs)
    return _parse_google_place(parsed, qs)
