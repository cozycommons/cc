"""Parse and safely expand Google Maps and Apple Maps share links into NYC coordinates.

Only short links are fetched. Parse final destinations locally and resolve name-only
links through the same NYC search as the map.
"""
from functools import lru_cache
import re
import string
from http.client import HTTPException
from urllib.error import HTTPError
from urllib.parse import parse_qs, quote, unquote_plus, urljoin, urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener

from . import places, telemetry
from .model import SERVICE_AREA

URL_RE = re.compile(r'https?://[^\s<>"]+', re.I)
COORD_PAIR_RE = re.compile(r'^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$')
AT_COORD_RE = re.compile(r'@(-?\d+\.\d+),(-?\d+\.\d+)')
PIN_3D4D_RE = re.compile(r'!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)')
WAYPOINT_1D2D_RE = re.compile(r'!1d(-?\d+\.\d+)!2d(-?\d+\.\d+)')

SHORT_ORIGINS = {
    'maps.app.goo.gl': {'/': 'https://maps.app.goo.gl/'},
    'goo.gl': {'/maps/': 'https://goo.gl/maps/'},
    'share.google': {'/': 'https://share.google/'},
    'g.co': {'/kgs/': 'https://g.co/kgs/', '/maps/': 'https://g.co/maps/'},
    'maps.apple': {'/p/': 'https://maps.apple/p/'},
}
SHORT_HOSTS = set(SHORT_ORIGINS)
SHORT_PATH = re.compile(r'(/(?:[a-z]+/)?)([A-Za-z0-9_-]{4,128})/?')
_TOKEN_ALPHABET = {ch: ch for ch in (string.ascii_letters + string.digits + '_-')}
GOOGLE_HOSTS = {'www.google.com', 'google.com', 'm.google.com', 'maps.google.com'}
APPLE_HOSTS = {'maps.apple.com'}
ALLOWED_HOSTS = SHORT_HOSTS | GOOGLE_HOSTS | APPLE_HOSTS
CURRENT_LOC_TOKENS = {'', 'my location', 'current location', 'your location'}

TIMEOUT_S = 4
MAX_HOPS = 4


class MapLinkError(ValueError):
    """Raised when a URL is unsupported, unreachable, or outside the Citi Bike area."""

    def __init__(self, message, reason='no_location'):
        super().__init__(message)
        self.reason = reason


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
    try:
        parsed = urlparse(raw)
        host = parsed.hostname
    except ValueError:
        raise MapLinkError('Invalid Maps link.', 'unsupported_host') from None
    if (parsed.scheme not in ('http', 'https') or host not in ALLOWED_HOSTS
            or parsed.netloc.lower() != host or len(raw) > 4096):
        raise MapLinkError('Only Google Maps and Apple Maps links are supported.', 'unsupported_host')
    if host in SHORT_HOSTS:
        _canonical_short_url(parsed, host)
    if host in GOOGLE_HOSTS and host != 'maps.google.com':
        search = host == 'www.google.com' and parsed.path == '/search' and parse_qs(parsed.query).get('q')
        if not search and not re.match(r'^/maps(?:/|$)', parsed.path):
            raise MapLinkError('Only Google Maps links are supported.', 'unsupported_host')
    return parsed._replace(scheme='https'), host


def _in_service_area(lat: float, lng: float) -> bool:
    return SERVICE_AREA[0] <= lat <= SERVICE_AREA[1] and SERVICE_AREA[2] <= lng <= SERVICE_AREA[3]


def _parse_coord_pair(text: str):
    m = COORD_PAIR_RE.match(text or '') or places.EMBEDDED_COORD.fullmatch(text or '')
    if not m:
        return None
    lat, lng = float(m.group(1)), float(m.group(2))
    return (lat, lng) if -90 <= lat <= 90 and -180 <= lng <= 180 else None


def _clean_label(raw: str) -> str:
    return unquote_plus(raw or '').strip()


def _resolve_name(name: str, near=None):
    name = re.sub(r'\s*\bnear me\b[.,! ]*$', '', name, flags=re.I).strip()
    if not name or name.lower() in CURRENT_LOC_TOKENS:
        return None
    if places.URL_SCHEME.search(unquote_plus(name)):
        raise MapLinkError('Use a place name or street address instead of a nested link.')
    if pair := places.EMBEDDED_COORD.search(name):
        coords = _parse_coord_pair(pair[0])
        if not coords:
            raise MapLinkError('Invalid coordinates in that Maps link.')
        label = (name[:pair.start()].rstrip() + name[pair.end():]).strip(' ,().')
        return _point(label, *coords)
    found = places.search(name[:160], limit=1, near=near, allow_external=True, require_house=True)
    if not found:
        return None
    p = found[0]
    return {'name': p['label'], 'lat': p['lat'], 'lng': p['lng']}


def _point(name, lat, lng):
    if not _in_service_area(lat, lng):
        raise MapLinkError('That Maps link is outside the Citi Bike area.', 'outside_area')
    return {'name': (name or 'Pinned place').strip() or 'Pinned place', 'lat': round(lat, 5), 'lng': round(lng, 5)}


def _untainted_token(raw: str) -> str:
    """Reconstruct a validated short-link token from a fixed character table."""
    return quote(''.join(_TOKEN_ALPHABET[ch] for ch in raw), safe='')


def _canonical_short_url(parsed, host: str) -> str:
    match = SHORT_PATH.fullmatch(parsed.path)
    origin = SHORT_ORIGINS.get(host, {}).get(match[1]) if match else None
    if not origin or parsed.params:
        raise MapLinkError('Invalid short Maps link.', 'redirect_failed')
    return origin + _untainted_token(match[2])


SHARE_HOP = 'https://www.google.com/share.google?q='
SHARE_ERROR = 'Could not expand that Google share link. Try copying the address instead.'


def _location(url):
    # Google's intermediary returns 200 on HEAD. GET exposes the redirect without reading the body.
    for method in (('GET',) if url.startswith(SHARE_HOP) else ('HEAD', 'GET')):
        req = Request(url, method=method, headers={'User-Agent': 'CozyBikes/1.0'})
        try:
            with _OPENER.open(req, timeout=TIMEOUT_S) as response:
                return response.headers.get('Location')
        except HTTPError as err:
            with err:
                if 300 <= err.code < 400:
                    return err.headers.get('Location')
                if err.code != 405 or method != 'HEAD':
                    return None


@lru_cache(maxsize=256)
def expand_short_url(url: str) -> str:
    parsed, host = _validate_url(url)
    error = SHARE_ERROR if host == 'share.google' else 'Could not expand that short Maps link.'
    safe_url = _canonical_short_url(parsed, host)
    for _ in range(MAX_HOPS):
        try:
            location = _location(safe_url)
            if not location:
                break
            target = urljoin(safe_url, location)
            if target == 'https://share.google/error':
                break
            if safe_url.startswith('https://share.google/'):
                token = safe_url.rsplit('/', 1)[1]
                # Only the original validated token, without extra parameters, can be fetched.
                intermediate = SHARE_HOP + _untainted_token(token)
                if target == intermediate:
                    safe_url = intermediate
                    continue
            parsed, host = _validate_url(target)
            if host not in SHORT_HOSTS:
                return parsed.geturl()
            safe_url = _canonical_short_url(parsed, host)
        except (OSError, HTTPException, ValueError):
            break
    raise MapLinkError(error, 'redirect_failed')


def _parse_google_dir(parsed, qs):
    origin_q = (qs.get('origin') or qs.get('saddr') or [''])[0]
    dest_q = (qs.get('destination') or qs.get('daddr') or [''])[0]
    if origin_q or dest_q:
        origin_pt = _resolve_endpoint(origin_q)
        dest_pt = _resolve_endpoint(dest_q, near=(origin_pt['lat'], origin_pt['lng']) if origin_pt else None)
        if not dest_pt and not origin_pt:
            raise MapLinkError('Could not find locations in that Google Maps route.')
        return {'kind': 'route', 'from': origin_pt, 'to': dest_pt}

    if '/maps/dir/' not in parsed.path:
        raise MapLinkError('Could not read that Google Maps route.')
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
    search = parsed.path.rstrip('/') == '/maps/search' or parsed.path.startswith('/maps/search/')
    if match := re.match(r'^/maps/(?:place|search)/([^/]*)', parsed.path):
        seg = match[1]
        if seg and not seg.startswith('@'):
            name = _clean_label(seg)
    if not name:
        name = (qs.get('q') or qs.get('query') or qs.get('name') or [''])[0].strip()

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
    near = None
    if m_at:
        lat, lng = float(m_at.group(1)), float(m_at.group(2))
        if not search:
            return {'kind': 'place', 'destination': _point(name or 'Pinned place', lat, lng)}
        if _in_service_area(lat, lng):
            near = (lat, lng)

    if name:
        found = _resolve_name(name, near=near)
        if found:
            return {'kind': 'place', 'destination': found}
    raise MapLinkError('Could not find a location in that Google Maps link.')


def _parse_apple(parsed, qs):
    saddr = (qs.get('saddr') or qs.get('source') or [''])[0]
    daddr = (qs.get('daddr') or qs.get('destination') or [''])[0]
    if saddr or daddr:
        from_pt = _resolve_endpoint(saddr)
        to_pt = _resolve_endpoint(daddr, near=(from_pt['lat'], from_pt['lng']) if from_pt else None)
        if from_pt or to_pt:
            return {'kind': 'route', 'from': from_pt, 'to': to_pt}
    names = [qs[key][0].strip() for key in ('name', 'q', 'query', 'address') if key in qs]
    label = next((name for name in names if name and not _parse_coord_pair(name)), 'Pinned place')
    for value in [qs.get('coordinate', [''])[0], qs.get('ll', [''])[0], *names]:
        if coord := _parse_coord_pair(value):
            return {'kind': 'place', 'destination': _point(label, *coord)}
    # An address distinguishes branches of a chain.
    if 'address' in qs:
        address = qs['address'][0]
        names = [f'{label}, {address}' if label != address else address]
    for name in dict.fromkeys(names):
        if found := _resolve_name(name):
            return {'kind': 'place', 'destination': found}
    raise MapLinkError('Could not find a location in that Apple Maps link.')


def resolve_map_link(raw_text: str):
    """Extract, optionally expand, and parse a Google Maps or Apple Maps link."""
    bucket = 'other'
    try:
        url = extract_url(raw_text)
        parsed, bucket = _validate_url(url)
        if bucket in SHORT_HOSTS:
            url = expand_short_url(_canonical_short_url(parsed, bucket))
            parsed, _ = _validate_url(url)
        result = _parse_destination(parsed)
    except MapLinkError as error:
        telemetry.map_link('error:' + error.reason, bucket)
        if bucket == 'share.google' and error.reason in ('redirect_failed', 'no_location'):
            raise MapLinkError(SHARE_ERROR, error.reason) from None
        raise
    telemetry.map_link('ok', bucket)
    return result


def _parse_destination(parsed):
    host = parsed.hostname
    qs = parse_qs(parsed.query)
    if host == 'www.google.com' and parsed.path == '/search':
        if found := _resolve_name(qs['q'][0]):
            return {'kind': 'place', 'destination': found}
        raise MapLinkError('Could not find a location in that Google search.')
    if host in APPLE_HOSTS:
        return _parse_apple(parsed, qs)
    if '/maps/dir' in parsed.path or 'daddr' in qs or 'destination' in qs:
        return _parse_google_dir(parsed, qs)
    return _parse_google_place(parsed, qs)
