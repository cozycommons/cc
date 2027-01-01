from collections import OrderedDict
from ipaddress import ip_address, ip_network
import threading
import time

from fastapi import HTTPException, Request

from project_access import NO_STORE

MAX_RATE_BUCKETS = 2048
_RATE_LOCK = threading.Lock()
_RATE_BUCKETS: OrderedDict[str, list[float]] = OrderedDict()


def is_rate_limited(key: str, *, limit: int, window_s: int) -> bool:
    now = time.monotonic()
    with _RATE_LOCK:
        recent = [t for t in _RATE_BUCKETS.get(key, []) if now - t < window_s]
        if recent:
            _RATE_BUCKETS[key] = recent
            _RATE_BUCKETS.move_to_end(key)
        elif key in _RATE_BUCKETS:
            del _RATE_BUCKETS[key]
        return len(recent) >= limit


def rate_limit(key: str, *, limit: int, window_s: int) -> None:
    now = time.monotonic()
    with _RATE_LOCK:
        recent = [t for t in _RATE_BUCKETS.get(key, []) if now - t < window_s]
        if len(recent) >= limit:
            _RATE_BUCKETS[key] = recent
            _RATE_BUCKETS.move_to_end(key)
            raise HTTPException(429, 'Too many sign-in requests. Try again later.', headers=NO_STORE)
        _RATE_BUCKETS[key] = [*recent, now]
        _RATE_BUCKETS.move_to_end(key)
        while len(_RATE_BUCKETS) > MAX_RATE_BUCKETS:
            _RATE_BUCKETS.popitem(last=False)


def _rate_address(raw: str) -> str:
    # One IPv6 household holds a whole /64, so count it as one address.
    try:
        address = ip_address(raw)
    except ValueError:
        return raw
    address = getattr(address, 'ipv4_mapped', None) or address
    return str(ip_network((address, 64), strict=False)) if address.version == 6 else str(address)


def client_ip(request: Request) -> str:
    # Traefik adds the last address itself. No Cloudflare stands before the API, so other values are the caller's word.
    hop = (request.headers.get('x-forwarded-for') or '').split(',')[-1].strip()
    if hop and len(hop) <= 64 and hop.isascii():
        return _rate_address(hop)
    return request.client.host if request.client and request.client.host else 'unknown'
