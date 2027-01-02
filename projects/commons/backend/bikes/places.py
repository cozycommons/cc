"""Address and place search for /bikes, with optional Photon and NYC GeoSearch fallback.

Like the basemap, the local index is built offline from BBBike's New
York extract and committed; addresses and places farther than about a kilometer
from any Citi Bike station are left out.

    python -m bikes.places [--pbf NewYork.osm.pbf]   (bikes venv)

places.tsv.gz holds one line per street and area, and one per named place:

    A  <normalized street>  <street>  <area>  <numbers>  <lat deltas>  <lng deltas>
    P  <normalized name>    <name>    <area>  <kind>     <lat>         <lng>

Coordinates are integers in 1e-5 degrees (about 1 m); a street's are deltas in
house-number order. `search` is stdlib only and parses a street's numbers only
when the street matches.

Data © OpenStreetMap contributors, ODbL.
"""
import argparse
from array import array
import bisect
from collections import Counter, OrderedDict
from concurrent.futures import ThreadPoolExecutor, wait
from functools import lru_cache
import gzip
import json
import os
from pathlib import Path
import re
import shutil
import tempfile
from threading import BoundedSemaphore, Lock
from time import monotonic
from urllib.parse import urlencode
import urllib.request

from . import telemetry
from .model import SERVICE_AREA

PLACES_PATH = Path(__file__).with_name('places.tsv.gz')
Q = 1e5
WORDS = {
    'street': 'st', 'str': 'st', 'avenue': 'ave', 'av': 'ave', 'boulevard': 'blvd', 'place': 'pl', 'road': 'rd',
    'drive': 'dr', 'parkway': 'pkwy', 'lane': 'ln', 'court': 'ct', 'terrace': 'ter', 'square': 'sq',
    'highway': 'hwy', 'expressway': 'expy', 'plaza': 'plz', 'east': 'e', 'west': 'w', 'north': 'n', 'south': 's',
    'saint': 'st', 'and': '', 'the': '', 'of': '', 'first': '1', 'second': '2', 'third': '3', 'fourth': '4',
    'fifth': '5', 'sixth': '6', 'seventh': '7', 'eighth': '8', 'ninth': '9', 'tenth': '10', 'eleventh': '11',
    'twelfth': '12',
}
ORDINAL = re.compile(r'^(\d+)(st|nd|rd|th)$')
HOUSE = re.compile(r'^\d+[a-z]?(-\d+[a-z]?)?$')
AREAS = {'manhattan': 'Manhattan', 'brooklyn': 'Brooklyn', 'queens': 'Queens', 'bronx': 'Bronx',
         'jersey': 'Jersey City', 'hoboken': 'Hoboken'}
LIMIT = 8


def words(text):
    """Lowercase tokens with street words abbreviated and ordinals as numbers: 'West 14th Street' -> w 14 st."""
    out = []
    for token in re.sub(r"[^0-9a-z\- ]", ' ', text.lower().replace("'", '')).split():
        token = token.strip('-')
        token = WORDS.get(token, token)
        match = ORDINAL.match(token)
        if match:
            token = match[1]
        if token:
            out.append(token)
    return out


def number_key(number):
    """'37-10' -> (37, 10); '123A' -> (123,): Queens hyphenated numbers sort by block, then house."""
    return tuple(int(n) for n in re.findall(r'\d+', number))


# Places people search for by name rank above shops and businesses with the same words.
PRIMARY_LANDMARKS = {'neighbourhood', 'transit', 'stadium', 'museum', 'park', 'attraction', 'university',
                     'hospital', 'ferry_terminal', 'mall'}
SECONDARY_LANDMARKS = {'college', 'library', 'theatre', 'arts_centre', 'zoo', 'marina', 'garden',
                       'playground', 'viewpoint'}
OSM_CITIBIKE = re.compile(r'^citi\s*bike\b', re.I)

# Built-in NYC neighborhoods & iconic shorthand aliases so common non-address searches
# ("williamsburg", "west village", "fidi", "msg", "wash sq", "vital brooklyn", "barclays")
# always resolve cleanly even when OSM lacks neighbourhood polygons or nicknames.
# Format: (label, area, kind, lat, lng, (alias_strings...))
CURATED_PLACES = (
    ('Williamsburg', 'Brooklyn', 'neighbourhood', 40.7145, -73.9575, ('williamsburg', 'wburg')),
    ('Greenpoint', 'Brooklyn', 'neighbourhood', 40.7302, -73.9540, ('greenpoint',)),
    ('DUMBO', 'Brooklyn', 'neighbourhood', 40.7033, -73.9890, ('dumbo',)),
    ('Brooklyn Heights', 'Brooklyn', 'neighbourhood', 40.6960, -73.9933, ('brooklyn heights',)),
    ('Downtown Brooklyn', 'Brooklyn', 'neighbourhood', 40.6928, -73.9866, ('downtown brooklyn',)),
    ('Park Slope', 'Brooklyn', 'neighbourhood', 40.6721, -73.9815, ('park slope',)),
    ('Fort Greene', 'Brooklyn', 'neighbourhood', 40.6892, -73.9744, ('fort greene',)),
    ('Clinton Hill', 'Brooklyn', 'neighbourhood', 40.6894, -73.9639, ('clinton hill',)),
    ('Cobble Hill', 'Brooklyn', 'neighbourhood', 40.6860, -73.9962, ('cobble hill',)),
    ('Carroll Gardens', 'Brooklyn', 'neighbourhood', 40.6795, -73.9992, ('carroll gardens',)),
    ('Boerum Hill', 'Brooklyn', 'neighbourhood', 40.6849, -73.9845, ('boerum hill',)),
    ('Gowanus', 'Brooklyn', 'neighbourhood', 40.6733, -73.9903, ('gowanus',)),
    ('Red Hook', 'Brooklyn', 'neighbourhood', 40.6773, -74.0094, ('red hook',)),
    ('Bushwick', 'Brooklyn', 'neighbourhood', 40.7003, -73.9229, ('bushwick',)),
    ('Bedford-Stuyvesant', 'Brooklyn', 'neighbourhood', 40.6872, -73.9418, ('bed stuy', 'bedford stuyvesant')),
    ('Crown Heights', 'Brooklyn', 'neighbourhood', 40.6694, -73.9422, ('crown heights',)),
    ('Prospect Heights', 'Brooklyn', 'neighbourhood', 40.6776, -73.9690, ('prospect heights',)),
    ('Sunset Park', 'Brooklyn', 'neighbourhood', 40.6527, -74.0093, ('sunset park',)),
    ('Long Island City', 'Queens', 'neighbourhood', 40.7447, -73.9485, ('long island city', 'lic')),
    ('Astoria', 'Queens', 'neighbourhood', 40.7644, -73.9235, ('astoria',)),
    ('Sunnyside', 'Queens', 'neighbourhood', 40.7433, -73.9196, ('sunnyside',)),
    ('SoHo', 'Manhattan', 'neighbourhood', 40.7233, -74.0030, ('soho',)),
    ('NoHo', 'Manhattan', 'neighbourhood', 40.7267, -73.9935, ('noho',)),
    ('TriBeCa', 'Manhattan', 'neighbourhood', 40.7163, -74.0086, ('tribeca',)),
    ('West Village', 'Manhattan', 'neighbourhood', 40.7336, -74.0027, ('west village',)),
    ('Greenwich Village', 'Manhattan', 'neighbourhood', 40.7336, -73.9999, ('greenwich village',)),
    ('East Village', 'Manhattan', 'neighbourhood', 40.7265, -73.9815, ('east village', 'ev')),
    ('Lower East Side', 'Manhattan', 'neighbourhood', 40.7150, -73.9843, ('lower east side', 'les')),
    ('Financial District', 'Manhattan', 'neighbourhood', 40.7075, -74.0113, ('financial district', 'fidi')),
    ('Chinatown', 'Manhattan', 'neighbourhood', 40.7158, -73.9970, ('chinatown',)),
    ('Little Italy', 'Manhattan', 'neighbourhood', 40.7191, -73.9973, ('little italy',)),
    ('Nolita', 'Manhattan', 'neighbourhood', 40.7231, -73.9951, ('nolita',)),
    ('Chelsea', 'Manhattan', 'neighbourhood', 40.7465, -74.0014, ('chelsea',)),
    ('Flatiron', 'Manhattan', 'neighbourhood', 40.7411, -73.9897, ('flatiron',)),
    ('Gramercy', 'Manhattan', 'neighbourhood', 40.7376, -73.9857, ('gramercy', 'gramercy park')),
    ('Kips Bay', 'Manhattan', 'neighbourhood', 40.7423, -73.9794, ('kips bay',)),
    ('Murray Hill', 'Manhattan', 'neighbourhood', 40.7479, -73.9757, ('murray hill',)),
    ("Hell's Kitchen", 'Manhattan', 'neighbourhood', 40.7638, -73.9918, ('hells kitchen', 'midtown west')),
    ('Midtown', 'Manhattan', 'neighbourhood', 40.7549, -73.9840, ('midtown', 'midtown manhattan')),
    ('Koreatown', 'Manhattan', 'neighbourhood', 40.7477, -73.9869, ('koreatown', 'ktown', 'k town')),
    ('Upper East Side', 'Manhattan', 'neighbourhood', 40.7736, -73.9566, ('upper east side', 'ues')),
    ('Upper West Side', 'Manhattan', 'neighbourhood', 40.7870, -73.9754, ('upper west side', 'uws')),
    ('Harlem', 'Manhattan', 'neighbourhood', 40.8116, -73.9465, ('harlem',)),
    ('Washington Heights', 'Manhattan', 'neighbourhood', 40.8417, -73.9394, ('washington heights',)),
    ('Hoboken', 'Hoboken', 'neighbourhood', 40.7440, -74.0324, ('hoboken',)),
    ('Jersey City', 'Jersey City', 'neighbourhood', 40.7178, -74.0431, ('jersey city',)),
    ('Madison Square Garden', 'Manhattan', 'stadium', 40.7505, -73.9934, ('madison square garden', 'msg')),
    ('Barclays Center', 'Brooklyn', 'stadium', 40.6826, -73.9754, ('barclays center', 'barclays')),
    ('Washington Square Park', 'Manhattan', 'park', 40.7308, -73.9973, ('washington square park', 'wash sq', 'washington sq')),
    ('Union Square', 'Manhattan', 'park', 40.7359, -73.9911, ('union square', 'union sq')),
    ('Bryant Park', 'Manhattan', 'park', 40.7536, -73.9832, ('bryant park',)),
    ('Central Park', 'Manhattan', 'park', 40.7829, -73.9654, ('central park',)),
    ('Prospect Park', 'Brooklyn', 'park', 40.6602, -73.9690, ('prospect park',)),
    ('Domino Park', 'Brooklyn', 'park', 40.7155, -73.9675, ('domino park',)),
    ('McCarren Park', 'Brooklyn', 'park', 40.7200, -73.9516, ('mccarren park',)),
    ('Hudson Yards', 'Manhattan', 'attraction', 40.7536, -74.0018, ('hudson yards',)),
    ('Chelsea Market', 'Manhattan', 'mall', 40.7424, -74.0061, ('chelsea market',)),
    ('The Met', 'Manhattan', 'museum', 40.7794, -73.9632, ('the met', 'metropolitan museum', 'met museum')),
    ('VITAL Climbing Gym', 'Brooklyn', 'attraction', 40.7219, -73.9554, ('vital', 'vital brooklyn', 'vital climbing gym')),
    ("L'Industrie Pizzeria (Williamsburg)", 'Brooklyn', 'attraction', 40.7116, -73.9578, ('lindustrie', 'l industrie', 'lindustrie pizzeria')),
    ("L'Industrie Pizzeria (West Village)", 'Manhattan', 'attraction', 40.7330, -74.0034, ('lindustrie', 'l industrie', 'lindustrie west village')),
    ("Katz's Delicatessen", 'Manhattan', 'attraction', 40.7222, -73.9874, ('katz', 'katzs', 'katzs deli', 'katzs delicatessen')),
)


def _landmark_tier(what):
    if what in PRIMARY_LANDMARKS:
        return 0
    if what in SECONDARY_LANDMARKS:
        return 1
    return 2


class Index:
    """The search index, held as the file's own bytes plus arrays of numbers: a tenth of the objects parsed rows need.

    Entries are numbered: first the curated aliases, then the lines of the file. Each word's entry numbers are
    `postings[starts[i]:starts[i + 1]]`, where `i` is the word's place in the sorted `vocab`.
    """

    def __init__(self, curated, text, line_starts, found):
        self.curated, self.text, self.line_starts = curated, text, line_starts
        # One split makes these strings side by side, so the memory of the rows that made them can be returned.
        self.vocab = ' '.join(sorted(found)).split()
        self.postings, self.starts = array('I'), array('I', [0])
        for word in self.vocab:
            self.postings.extend(found[word])
            self.starts.append(len(self.postings))

    def entry(self, i):
        """('A', words, street, area, numbers, lats, lngs) or ('P', words, name, area, kind, lat, lng, curated)."""
        if i < len(self.curated):
            return self.curated[i]
        start = self.line_starts[i - len(self.curated)]
        kind, norm, *rest = self.text[start:self.text.index(b'\n', start)].decode().split('\t')
        if kind == 'A':
            return (kind, norm.split(), *rest)
        name, area, what, lat, lng = rest
        return kind, norm.split(), name, area, what, int(lat) / Q, int(lng) / Q, False

    def holding(self, i):
        return self.postings[self.starts[i]:self.starts[i + 1]]

    def matching(self, query):
        """Entries holding every query word; the last may be the start of a word (typing)."""
        *whole, last = query
        found = None
        for word in whole:
            i = bisect.bisect_left(self.vocab, word)
            ids = set(self.holding(i)) if i < len(self.vocab) and self.vocab[i] == word else set()
            found = ids if found is None else found & ids
            if not found:
                return set()
        prefixed = set()
        for i in range(bisect.bisect_left(self.vocab, last), len(self.vocab)):
            if not self.vocab[i].startswith(last):
                break
            prefixed.update(self.holding(i))
        return prefixed if found is None else found & prefixed


@lru_cache(maxsize=1)
def index():
    curated, line_starts, found = [], array('I'), {}

    def add(tokens, i):
        for word in set(tokens):
            found.setdefault(word, array('I')).append(i)

    for label, area, what, lat, lng, aliases in CURATED_PLACES:
        for alias in aliases:
            if tokens := words(alias):
                add(tokens, len(curated))
                curated.append(('P', tokens, label, area, what, lat, lng, True))
    text = gzip.decompress(PLACES_PATH.read_bytes()) if PLACES_PATH.exists() else b''
    start = 0
    while (end := text.find(b'\n', start)) >= 0:
        kind, norm, name, _, what = text[start:end].split(b'\t', 5)[:5]
        if kind == b'A' or not (what == b'bicycle_rental' or OSM_CITIBIKE.match(name.decode())):
            add(norm.decode().split(), len(curated) + len(line_starts))
            line_starts.append(start)
        start = end + 1
    return Index(curated, text, line_starts, found)


def houses(numbers, lats, lngs):
    lat = lng = 0
    for number, d_lat, d_lng in zip(numbers.split(), lats.split(), lngs.split()):
        lat, lng = lat + int(d_lat), lng + int(d_lng)
        yield number, lat / Q, lng / Q


def nearest_house(found, number):
    """The exact number, else the closest on the same side of the street (same parity)."""
    exact = [h for h in found if h[0] == number]
    if exact:
        return exact[0], True
    want = number_key(number)
    def gap(house):
        have = number_key(house[0])
        if not want or not have:
            return (1, 0)
        return (have[0] % 2 != want[0] % 2, abs(have[0] - want[0]), have[1:] != want[1:])
    return min(found, key=gap), False


def result(label, area, kind, lat, lng):
    return {'label': label, 'area': area, 'kind': kind, 'lat': round(lat, 5), 'lng': round(lng, 5)}


PHOTON = 'https://photon.komoot.io/api'
GEOSEARCH = 'https://geosearch.planninglabs.nyc/v2/autocomplete'
TIMEOUT = 2.5
MAX_BYTES = 256 * 1024
_cache = OrderedDict()
_cache_lock = Lock()
_failures = {}
URL_SCHEME = re.compile(r'\b(?:(?:https?|ftp|file|maps)://|(?:geo|mailto|javascript|data):)|(?:^|\s)www\.', re.I)
EMBEDDED_COORD = re.compile(
    r'(?<![\d.])(-?\d{1,3}\.\d{1,10})(?:[ \t]{0,4},[ \t]{0,4}|[ \t]{1,4})(-?\d{1,3}\.\d{1,10})(?!\d|\.\d)'
)
HOUSE_START = re.compile(r'^\d+[a-z]?(?:-\d+[a-z]?)?\s+\S', re.I)
ZIP = re.compile(r'\b((?:10[0-4]|11[0-6]|073)\d{2}|07030)(?:-\d{4})?\b')
_workers = ThreadPoolExecutor(max_workers=8)
_slots = BoundedSemaphore(8)
STREET_WORDS = {'st', 'ave', 'blvd', 'rd', 'ln', 'dr', 'pkwy', 'pl', 'way', 'broadway', 'nyc', 'ny'}


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_opener = urllib.request.build_opener(_NoRedirect)


@lru_cache(maxsize=1)
def warm_index():
    """Start loading the offline index when the map opens, before the rider types."""
    _workers.submit(index)


def _fetch(endpoint, params):
    request = urllib.request.Request(endpoint + '?' + urlencode(params), headers={'User-Agent': 'CozyBikes/1.0'})
    with _opener.open(request, timeout=TIMEOUT) as response:
        raw = response.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ValueError('oversized response')
    return json.loads(raw)['features']


def _feature(feature, address_only):
    props = feature['properties']
    lng, lat = map(float, feature['geometry']['coordinates'])
    south, north, west, east = SERVICE_AREA
    if not (south <= lat <= north and west <= lng <= east):
        return None
    def field(key):
        value = props.get(key)
        return value.strip()[:120] if isinstance(value, str) else ''
    address = ' '.join(filter(None, [field('housenumber'), field('street')]))
    kind = 'address' if address_only or not field('name') else field('osm_value') or 'place'
    name = field('name') or address or field('label')
    if not name or field('osm_value') == 'bicycle_rental' or OSM_CITIBIKE.match(name):
        return None
    postcode = (field('postcode') or field('postalcode'))[:5]
    district = field('borough') or field('district')
    city = field('city') or field('locality') or field('county')
    area = area_of(district, postcode) or area_of(city, '') or district or city
    if address and kind != 'address' and words(name) != words(address):
        area = ', '.join(filter(None, [address, area]))
    return dict(result(name, area, kind, lat, lng), _postcode=postcode)


def _lookup(endpoint, params):
    # Cache only successful, filtered results. The rounded bias avoids one entry per GPS update.
    key = (endpoint, tuple(params.items()))
    with _cache_lock:
        cached = _cache.get(key)
        if cached and cached[0] > monotonic():
            _cache.move_to_end(key)
            return cached[1]
    features = _fetch(endpoint, params)
    if not isinstance(features, list):
        raise ValueError('invalid features')
    rows = []
    for feature in features[:LIMIT]:
        try:
            row = _feature(feature, endpoint == GEOSEARCH)
        except (TypeError, KeyError, ValueError, OverflowError, AttributeError):
            continue
        if row:
            rows.append(row)
    with _cache_lock:
        _cache[key] = (monotonic() + 600, rows)
        _cache.move_to_end(key)
        if len(_cache) > 512:
            _cache.popitem(last=False)
    return rows


def _external(text, near, address):
    lat, lng = near or (40.73, -73.98)
    requests = [(PHOTON, dict(q=text, bbox='-74.30,40.45,-73.70,40.95',
                              lat=round(lat, 2), lon=round(lng, 2), limit=LIMIT))]
    if address:
        requests.append((GEOSEARCH, dict(text=text, size=LIMIT)))
    # Both providers share one wall-clock budget, including slow DNS and streaming responses.
    jobs = []
    failed = False
    for endpoint, params in requests:
        with _cache_lock:
            if _failures.get(endpoint, (0, 0))[1] > monotonic():
                continue
        if not _slots.acquire(blocking=False):
            failed = True
            continue
        job = _workers.submit(_lookup, endpoint, params)
        job.add_done_callback(lambda _: _slots.release())
        jobs.append((endpoint, job))
    done, _ = wait([job for _, job in jobs], timeout=TIMEOUT)
    rows = []
    for endpoint, job in jobs:
        success = job in done and job.exception() is None
        with _cache_lock:
            if success:
                _failures.pop(endpoint, None)
            else:
                count, until = _failures.get(endpoint, (0, 0))
                if until <= monotonic():
                    _failures[endpoint] = (0, monotonic() + 60) if count else (1, 0)
        if success:
            rows.extend(job.result())
        else:
            failed = True
    if failed:
        telemetry.place_search('external_error')
    return rows


def _match(query, tokens):
    if query == tokens:
        return 0
    return 1 if all(word in tokens for word in query) else 2


def _distance(row, near):
    return 0 if near is None else (row['lat'] - near[0]) ** 2 + ((row['lng'] - near[1]) * 0.76) ** 2


def _street(row):
    street = row['label'] if row['kind'] == 'address' else row['area'].split(',')[0]
    return words(street) if HOUSE_START.match(street) else []


def _same_place(row, prev):
    # At NYC latitudes one degree north is ~111 km and one degree east ~84 km.
    if _distance(row, (prev['lat'], prev['lng'])) > (60 / 111_000) ** 2:
        return False
    if words(prev['label']) != words(row['label']):
        return False
    old, new = _street(prev), _street(row)
    return not old or not new or old == new


def _dedup(rows, limit):
    out = []
    for row in rows:
        for i, prev in enumerate(out):
            if not _same_place(row, prev):
                continue
            if (_street(row) and not _street(prev)) or (not prev['area'] and row['area']):
                out[i] = row
            break
        else:
            out.append(row)
            if len(out) >= limit:
                break
    return out


UNIT_PART = re.compile(
    r'(?:#[ \t]{0,4}[a-z0-9-]{1,12}'
    r'|(?:apt|apartment|ste|suite|unit|fl|floor|rm|room|bldg|building)\.?(?:[ \t]{1,4}(?:#[ \t]{0,4})?|#[ \t]{0,4})[a-z0-9-]{1,12}'
    r'|\d{1,3}(?:st|nd|rd|th)[ \t]{1,4}(?:fl|floor)|ground[ \t]{1,4}floor|lobby|ph|penthouse)',
    re.I,
)


def _strip_unit_suffix(street: str) -> str:
    tokens = street.split()
    for width in (3, 2, 1):
        if len(tokens) > width and UNIT_PART.fullmatch(' '.join(tokens[-width:])):
            return ' '.join(tokens[:-width])
    return street
NEIGHBORHOOD_AREAS = {
    ' '.join(words(alias)): area
    for _, area, what, _, _, aliases in CURATED_PLACES
    if what == 'neighbourhood'
    for alias in aliases
    if words(alias)
}


def _strip_locality(tokens):
    while tokens and tokens[-1] in ('ny', 'nyc', 'nj', 'usa'):
        tokens.pop()
    if tokens[-2:] == ['united', 'states']:
        tokens = tokens[:-2]
    while tokens and tokens[-1] in ('ny', 'nyc', 'nj', 'usa'):
        tokens.pop()
    return tokens


def _locality_area(tokens):
    if not tokens:
        return ''
    for tail in (['new', 'york', 'city'], ['new', 'york']):
        if tokens[-len(tail):] == tail:
            rest = _strip_locality(tokens[:-len(tail)])
            return _locality_area(rest) if rest else 'Manhattan'
    if tokens[-2:] == ['jersey', 'city']:
        return 'Jersey City'
    if tokens[-1] in AREAS:
        return AREAS[tokens[-1]]
    for width in (3, 2, 1):
        if len(tokens) >= width:
            hit = NEIGHBORHOOD_AREAS.get(' '.join(tokens[-width:]))
            if hit:
                return hit
    return ''


def _scope_full(text):
    # Prefer a separate numbered address over a numeric business name ("1 Hotel ...").
    parts = [part.strip() for part in text.split(',')]
    start = next((i for i, part in enumerate(parts[1:], 1) if HOUSE_START.match(part)), 0)
    business = ', '.join(parts[:start])
    tail = parts[start:]
    text = ', '.join(tail)
    zip_match = ZIP.search(text, 1 if HOUSE_START.match(text) else 0)
    postcode = zip_match[1] if zip_match else ''
    area = area_of('', postcode)
    if len(tail) > 1 and HOUSE_START.match(tail[0]):
        street_part = _strip_unit_suffix(tail[0])
        query = words(street_part)
        loc_raw = ', '.join(p for p in tail[1:] if not UNIT_PART.fullmatch(p))
        loc_zip = ZIP.search(loc_raw)
        loc_tokens = _strip_locality(words(loc_raw[:loc_zip.start()] + loc_raw[loc_zip.end():] if loc_zip else loc_raw))
        if not area:
            area = _locality_area(loc_tokens)
        return text, business, query, area, postcode, bool(loc_tokens and not area)
    query = _strip_locality(words(text[:zip_match.start()] + text[zip_match.end():] if zip_match else text))
    # Only a locality suffix qualifies the search. Keep Manhattan Ave and Brooklyn Bagel intact.
    new_york = query[-2:] == ['new', 'york'] or query[-3:] == ['new', 'york', 'city']
    if new_york:
        query = query[:-3] if query[-1] == 'city' else query[:-2]
    if query[-2:] == ['jersey', 'city'] and len(query) > 2:
        area = area or 'Jersey City'
        query = query[:-2]
    elif len(query) > 1 and query[-1] in AREAS:
        borough = query.pop()
        area = area or AREAS[borough]
    elif new_york:
        area = area or 'Manhattan'
    return text, business, query, area, postcode, False


def _scope(text):
    return _scope_full(text)[:5]


def search(text, limit=LIMIT, near=None, *, allow_external=False, require_house=False):
    """Autocomplete can suggest nearby numbers. Imports require the requested house."""
    if URL_SCHEME.search(text) or EMBEDDED_COORD.search(text):
        return []
    text, business, query, area, postcode, unknown_locality = _scope_full(text.strip())
    local = [] if unknown_locality else _search(query, area, limit, near)
    if not local and not postcode and not unknown_locality:
        full = words(text)
        if area or query != full:
            local = _search(full, None, limit, near)
            if local or not query:
                query = full
    if not query:
        return []
    number = query[0] if len(query) > 1 and HOUSE.match(query[0]) else None
    exact_house = any(r['kind'] == 'address' and words(r['label']) == query for r in local)
    strong = [r for r in local if _match(query, words(r['label'])) < 2]
    shops = any(_landmark_tier(r['kind']) == 2 and r['kind'] not in ('street', 'address') for r in strong)
    address = bool(number or STREET_WORDS.intersection(query))
    live = []
    if allow_external and (postcode or len(strong) < limit or shops or (address and not exact_house)):
        for row in _external(text, near, address and not exact_house):
            if postcode and row.get('_postcode') != postcode:
                if row.get('_postcode'):
                    local = [r for r in local if not _same_place(r, row)]
                continue
            if not postcode and area and row['area'].split(', ')[-1] != area:
                continue
            live.append(row)

    def rank(row):
        tokens = words(row['label'])
        street = _street(row)
        match = _match(query, street if number and street else tokens)
        if number and street and street[0] != number:
            match = 3
        elif match == 2 and row in live:
            match = min(match, _match(query, tokens + words(row['area'])))
        return (row['kind'] == 'post_box', match, _landmark_tier(row['kind']), _distance(row, near))

    rows = local + live
    if number and (require_house or business):
        rows = [r for r in rows if _street(r) == query or words(r['label']) == query]
    if postcode and ((not number and allow_external) or any(r.get('_postcode') == postcode for r in rows)):
        # The offline index has no ZIPs. Never return or merge an unverified branch for a ZIP-scoped place query.
        rows = [r for r in rows if r.get('_postcode') == postcode]
    if live:
        rows.sort(key=rank)
        # Check all live rows for better street details, even after reaching the display limit.
        rows = _dedup(rows, len(rows))[:limit]
    telemetry.place_search('external_hit' if any(r in live for r in rows) else 'local_hit' if rows else 'zero_results')
    results = []
    for row in rows:
        item = row.copy()
        item.pop('_postcode', None)
        if business:
            detail = ', '.join(filter(None, [row['label'], row['area']])) if row['kind'] == 'address' else row['area']
            item.update(label=business, area=detail)
        results.append(item)
    return results


def _search(query, area, limit, near):
    if not query:
        return []
    entries = index()
    number = query[0] if HOUSE.match(query[0]) and len(query) > 1 else None
    ranked = []
    street_matches = []
    if number:
        for i in entries.matching(query[1:]):
            kind, tokens, label, place_area, *rest = entries.entry(i)
            if kind != 'A':
                continue
            if area and place_area != area:
                continue
            house, exact = nearest_house(list(houses(*rest)), number)
            ranked.append(((0 if exact else 1, 0, 0, len(tokens) - len(query) + 1, label),
                           result(f'{house[0].upper()} {label}', place_area, 'address', house[1], house[2])))
    for i in entries.matching(query):
        kind, tokens, name, place_area, *rest = entries.entry(i)
        if area and place_area != area:
            continue
        if kind == 'A':
            street_matches.append((len(tokens), name, place_area, rest))
        else:
            what, lat, lng, curated = rest
            # The index disambiguates some chain branches with a parenthesized address.
            branch = re.fullmatch(r'(.+) \((\d[^()]*)\)', name)
            if branch:
                name, street = branch.groups()
                place_area = ', '.join(filter(None, [street, place_area]))
                tokens = words(name)
            ranked.append(((2 if number else 1, _match(query, tokens), 0 if curated else 1,
                            _landmark_tier(what), len(tokens) - len(query), name),
                           result(name, place_area, what, lat, lng)))
    def key(entry):
        rank, r = entry
        away = _distance(r, near)
        return (*rank[:-1], away, rank[-1])
    ranked.sort(key=lambda entry: (entry[1]['kind'] == 'post_box', key(entry)))
    matches = _dedup((row for _, row in ranked), limit)
    # A common prefix like "st" can match nearly every street. Decode street
    # midpoints only if the higher-ranked houses and places leave room.
    if len(matches) < limit and street_matches:
        streets_by_rank = []
        for size, label, place_area, rest in street_matches:
            found = list(houses(*rest))
            _, lat, lng = found[len(found) // 2]
            streets_by_rank.append(((size, label), result(label, place_area, 'street', lat, lng)))
        streets_by_rank.sort(key=key)
        matches.extend(_dedup((row for _, row in streets_by_rank), limit - len(matches)))
    return matches


# Building the index (offline, bikes venv).

# Postcode prefixes when addr:city is missing or a neighborhood name.
POSTCODE_AREAS = [('100', 'Manhattan'), ('101', 'Manhattan'), ('102', 'Manhattan'), ('104', 'Bronx'),
                  ('112', 'Brooklyn'), ('110', 'Queens'), ('111', 'Queens'), ('113', 'Queens'), ('114', 'Queens'),
                  ('116', 'Queens'), ('07030', 'Hoboken'), ('073', 'Jersey City')]
CITY_AREAS = {'new york': 'Manhattan', 'manhattan': 'Manhattan', 'brooklyn': 'Brooklyn', 'bronx': 'Bronx',
              'the bronx': 'Bronx', 'queens': 'Queens', 'jersey city': 'Jersey City', 'hoboken': 'Hoboken'}
KINDS = "coalesce(tags['place'], tags['railway'], tags['amenity'], tags['shop'], tags['tourism'], tags['leisure'], tags['building'])"


def area_of(city, postcode):
    city = (city or '').strip().lower()
    if city in CITY_AREAS:
        return CITY_AREAS[city]
    postcode = (postcode or '').strip()
    return next((area for prefix, area in POSTCODE_AREAS if postcode.startswith(prefix)), '')


def build(con, pbf, stations):
    # Kilometer cells around every station: kept places fall in one of them or its neighbors.
    con.execute('CREATE TEMP TABLE near (cy INTEGER, cx INTEGER)')
    cells = {(round(lat * 100) + dy, round(lng * 77) + dx) for lat, lng in stations for dy in (-1, 0, 1) for dx in (-1, 0, 1)}
    con.executemany('INSERT INTO near VALUES (?, ?)', sorted(cells))
    con.execute(f"""
        CREATE TEMP TABLE tagged AS
        SELECT kind, id, lat, lon, refs[1] AS ref, tags['addr:housenumber'] AS number, tags['addr:street'] AS street,
               tags['addr:city'] AS city, tags['addr:postcode'] AS postcode, tags['name'] AS name,
               CASE WHEN tags['railway'] IN ('station', 'subway_entrance') OR tags['public_transport'] = 'station' THEN 'transit'
                    ELSE {KINDS} END AS what
        FROM ST_ReadOSM('{pbf}')
        WHERE kind IN ('node', 'way') AND ((tags['addr:housenumber'] IS NOT NULL AND tags['addr:street'] IS NOT NULL)
              OR (tags['name'] IS NOT NULL AND (tags['place'] IN ('neighbourhood', 'suburb', 'quarter')
                  OR (tags['amenity'] IS NOT NULL AND tags['amenity'] <> 'bicycle_rental')
                  OR tags['shop'] IS NOT NULL OR tags['tourism'] IS NOT NULL OR tags['leisure'] IS NOT NULL
                  OR tags['railway'] IN ('station') OR tags['public_transport'] = 'station'
                  OR (tags['building'] IS NOT NULL AND tags['addr:housenumber'] IS NULL))))
    """)
    # A way is placed at its first node: within a building or a park's edge.
    con.execute(f"""
        CREATE TEMP TABLE located AS
        SELECT t.*, coalesce(t.lat, n.lat) AS y, coalesce(t.lon, n.lon) AS x FROM tagged t
        LEFT JOIN (SELECT id, lat, lon FROM ST_ReadOSM('{pbf}') WHERE kind = 'node'
                   AND id IN (SELECT ref FROM tagged WHERE kind = 'way')) n ON t.kind = 'way' AND n.id = t.ref
    """)
    rows = con.execute("""
        SELECT number, street, city, postcode, name, what, y, x FROM located
        WHERE y IS NOT NULL AND (round(y * 100)::INTEGER, round(x * 77)::INTEGER) IN (SELECT (cy, cx) FROM near)
    """).fetchall()
    # Many entries carry no city or postcode: they take the most common area of their kilometer cell.
    cell = lambda lat, lng: (round(lat * 100), round(lng * 77))
    tally = {}
    for _, _, city, postcode, _, _, lat, lng in rows:
        if area := area_of(city, postcode):
            tally.setdefault(cell(lat, lng), Counter())[area] += 1
    cell_area = {c: counts.most_common(1)[0][0] for c, counts in tally.items()}
    streets, places = {}, {}
    for number, street, city, postcode, name, what, lat, lng in rows:
        area = area_of(city, postcode) or cell_area.get(cell(lat, lng), '')
        if number and street:
            norm = ' '.join(words(street))
            entry = streets.setdefault((norm, area), {'labels': {}, 'houses': {}})
            entry['labels'][street] = entry['labels'].get(street, 0) + 1
            entry['houses'].setdefault(number.strip().upper().replace(' ', ''), (lat, lng))
        if name and what and what != 'bicycle_rental' and not OSM_CITIBIKE.match(name):
            norm = ' '.join(words(name))
            if norm:
                label = f'{name} ({number} {street})' if (norm, area) in places and number and street else name
                key_norm = ' '.join(words(label))
                places.setdefault((key_norm, area), (label, what, lat, lng))
    return streets, places


def write(streets, places, path):
    lines = []
    for (norm, area), entry in sorted(streets.items()):
        label = max(entry['labels'], key=lambda s: (entry['labels'][s], s))
        numbers = sorted(entry['houses'], key=lambda n: (number_key(n), n))
        lat0 = lng0 = 0
        d_lat, d_lng = [], []
        for n in numbers:
            lat, lng = (round(v * Q) for v in entry['houses'][n])
            d_lat.append(str(lat - lat0))
            d_lng.append(str(lng - lng0))
            lat0, lng0 = lat, lng
        lines.append('\t'.join(['A', norm, label, area, ' '.join(n.lower() for n in numbers), ' '.join(d_lat), ' '.join(d_lng)]))
    for (norm, area), (name, what, lat, lng) in sorted(places.items()):
        clean = name.replace('\t', ' ')
        lines.append('\t'.join(['P', norm, clean, area, what, str(round(lat * Q)), str(round(lng * Q))]))
    partial = path.with_suffix('.part')
    with gzip.open(partial, 'wt', encoding='utf-8', compresslevel=9) as out:
        out.write('\n'.join(lines) + '\n')
    partial.replace(path)


def main(argv=None):
    import duckdb
    # The API imports this module for search; the extract download stays with the offline builders.
    from .basemap import EXTRACT_URL
    from .model import EXPLORE_PATH
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--pbf', type=Path, help='an OSM extract; downloaded from BBBike when omitted')
    parser.add_argument('--out', type=Path, default=PLACES_PATH)
    parser.add_argument('--memory-limit', default='2GB')
    args = parser.parse_args(argv)
    explore = json.loads(Path(EXPLORE_PATH).read_text())['stations']
    stations = list(zip(explore['lat'], explore['lng']))
    with tempfile.TemporaryDirectory() as tmp:
        pbf = args.pbf
        if pbf is None:
            pbf = Path(tmp) / 'NewYork.osm.pbf'
            print(f'downloading {EXTRACT_URL}', flush=True)
            with urllib.request.urlopen(EXTRACT_URL, timeout=120) as response, open(pbf, 'wb') as out:
                shutil.copyfileobj(response, out, 1 << 20)
        con = duckdb.connect()
        con.execute(f"SET memory_limit = '{args.memory_limit}'")
        con.execute(f"SET temp_directory = '{os.path.join(tmp, 'spill')}'")
        con.execute('INSTALL spatial; LOAD spatial')
        streets, places = build(con, str(pbf).replace("'", "''"), stations)
    write(streets, places, args.out)
    count = sum(len(e['houses']) for e in streets.values())
    print(f'{count:,} addresses on {len(streets):,} streets, {len(places):,} places, '
          f'{args.out.stat().st_size / 1e6:.1f} MB -> {args.out}')


if __name__ == '__main__':
    main()
