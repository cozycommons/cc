import base64
import hashlib
import hmac
import logging
import os
import re
import struct
from dataclasses import dataclass
from pathlib import Path
from typing import Callable
from urllib.parse import quote
from uuid import UUID

GIB = 1 << 30
TICKET_SECONDS = 12 * 3600
TICKET_DOMAIN = b'cozy-fridge-ticket-v1\x00'
TICKET_DOMAIN_V2 = b'cozy-fridge-ticket-v2\x00'
TICKET_LAYOUT = struct.Struct('>16s16sQ')
TICKET_ORIGIN_LEN = struct.Struct('>H')
TICKET_PATTERN = r'[A-Za-z0-9_-]{96}'
TICKET_V2_PATTERN = r'v2_[A-Za-z0-9_-]{96,512}'
ORIGIN_PATTERN = re.compile(r'^https://[a-z0-9-]+(?:\.[a-z0-9-]+)+\Z|^http://(?:127\.0\.0\.1|localhost)(?::\d{1,5})?\Z')
INLINE_TYPES = re.compile(r'^(video/[a-z0-9.+-]+|audio/[a-z0-9.+-]+|image/(png|jpeg|gif|webp|avif)|application/pdf'
                          r'|text/plain|text/vtt)$')
EMPTY_SHA256 = hashlib.sha256(b'').hexdigest()

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class CacheConfig:
    directory: Path
    max_bytes: int
    max_item_bytes: int
    ticket_secret: bytes | None
    content_origin: str | None

    @property
    def pin_cap(self) -> int:
        return self.max_bytes // 2

    def item_path(self, item_id: str) -> Path:
        return self.directory / 'items' / item_id[:2] / item_id


def content_origin(value: str | None = None) -> str | None:
    from arcade.origin import player_origin
    value = os.environ.get('FRIDGE_CONTENT_ORIGIN', '') if value is None else value
    if not value.strip():
        return None
    try:
        return player_origin(value)
    except RuntimeError:
        raise RuntimeError('FRIDGE_CONTENT_ORIGIN must be an HTTPS origin (HTTP only on loopback) with no path') from None


def config_from_env(environ: dict[str, str] | None = None) -> CacheConfig:
    env = os.environ if environ is None else environ
    secret = env.get('FRIDGE_TICKET_SECRET', '')
    return CacheConfig(
        directory=Path(env.get('FRIDGE_CACHE_DIR', '/var/lib/cozy-fridge-cache')),
        max_bytes=int(env.get('FRIDGE_CACHE_MAX_BYTES', str(10 * GIB))),
        max_item_bytes=int(env.get('FRIDGE_CACHE_MAX_ITEM_BYTES', str(4 * GIB))),
        ticket_secret=secret.encode() if secret else None,
        content_origin=content_origin(env.get('FRIDGE_CONTENT_ORIGIN', '')),
    )


def item_id(library_id: str, path: str) -> str:
    return hashlib.sha256(f'{library_id}\x00{path}'.encode()).hexdigest()[:32]


def valid_origin(origin: str) -> bool:
    return len(origin) <= 253 and bool(ORIGIN_PATTERN.fullmatch(origin))


def mint_ticket(secret: bytes, owner_user_id: str, library_id: str, expires_at: int, origin: str | None = None) -> str:
    base = TICKET_LAYOUT.pack(UUID(owner_user_id).bytes, UUID(library_id).bytes, expires_at)
    if origin is None:
        mac = hmac.new(secret, TICKET_DOMAIN + base, hashlib.sha256).digest()
        return base64.urlsafe_b64encode(base + mac).decode().rstrip('=')
    if not valid_origin(origin):
        raise ValueError('invalid ticket origin')
    encoded_origin = origin.encode('ascii')
    payload = base + TICKET_ORIGIN_LEN.pack(len(encoded_origin)) + encoded_origin
    mac = hmac.new(secret, TICKET_DOMAIN_V2 + payload, hashlib.sha256).digest()
    return 'v2_' + base64.urlsafe_b64encode(payload + mac).decode().rstrip('=')


def open_ticket_with_origin(secret: bytes, ticket: str) -> tuple[str, str, int, str | None] | None:
    if not secret or not isinstance(ticket, str):
        return None
    if ticket.startswith('v2_'):
        if not re.fullmatch(TICKET_V2_PATTERN, ticket):
            return None
        body = ticket[3:]
        try:
            raw = base64.urlsafe_b64decode(body + '=' * (-len(body) % 4))
        except ValueError:
            return None
        if base64.urlsafe_b64encode(raw).decode('ascii').rstrip('=') != body:
            return None
        min_size = TICKET_LAYOUT.size + TICKET_ORIGIN_LEN.size + 32
        if len(raw) < min_size:
            return None
        payload, mac = raw[:-32], raw[-32:]
        if not hmac.compare_digest(mac, hmac.new(secret, TICKET_DOMAIN_V2 + payload, hashlib.sha256).digest()):
            return None
        owner, library, expires_at = TICKET_LAYOUT.unpack(payload[:TICKET_LAYOUT.size])
        (origin_len,) = TICKET_ORIGIN_LEN.unpack(payload[TICKET_LAYOUT.size:TICKET_LAYOUT.size + TICKET_ORIGIN_LEN.size])
        origin_bytes = payload[TICKET_LAYOUT.size + TICKET_ORIGIN_LEN.size:]
        if len(origin_bytes) != origin_len:
            return None
        try:
            origin = origin_bytes.decode('ascii')
        except UnicodeDecodeError:
            return None
        if not valid_origin(origin):
            return None
        return str(UUID(bytes=owner)), str(UUID(bytes=library)), expires_at, origin
    if not re.fullmatch(TICKET_PATTERN, ticket):
        return None
    raw = base64.urlsafe_b64decode(ticket)
    payload, mac = raw[:TICKET_LAYOUT.size], raw[TICKET_LAYOUT.size:]
    if not hmac.compare_digest(mac, hmac.new(secret, TICKET_DOMAIN + payload, hashlib.sha256).digest()):
        return None
    owner, library, expires_at = TICKET_LAYOUT.unpack(payload)
    return str(UUID(bytes=owner)), str(UUID(bytes=library)), expires_at, None


def open_ticket(secret: bytes, ticket: str) -> tuple[str, str, int] | None:
    opened = open_ticket_with_origin(secret, ticket)
    return None if opened is None else opened[:3]


def etag_matches(if_none_match: str, etag: str) -> bool:
    candidates = {candidate.strip().removeprefix('W/') for candidate in if_none_match.split(',')}
    return '*' in candidates or etag in candidates


def byte_range(header: str | None, size: int) -> tuple[int, int] | None | bool:
    if not header:
        return None
    match = re.fullmatch(r'bytes=(\d*)-(\d*)', header.strip())
    if not match or match.group(1) == match.group(2) == '':
        return None
    if size <= 0:
        return False
    first, last = match.groups()
    if first == '':
        length = int(last)
        if length == 0:
            return False
        return max(size - length, 0), size - 1
    start = int(first)
    end = min(int(last), size - 1) if last else size - 1
    if start >= size or (last and int(last) < start):
        return False
    return start, end


def disposition_headers(content_type: str, path: str, on_content_origin: bool, download: bool = False) -> dict[str, str]:
    name = quote(path.rsplit('/', 1)[-1], safe='')
    attachment = {'Content-Disposition': f"attachment; filename*=UTF-8''{name}"}
    if on_content_origin:
        return {'Content-Type': content_type, **(attachment if download else {})}
    bare = content_type.split(';', 1)[0].strip()
    if INLINE_TYPES.match(bare) and not download:
        return {'Content-Type': content_type, 'Content-Security-Policy': 'sandbox'}
    return {'Content-Type': content_type, **attachment, 'Content-Security-Policy': 'sandbox'}


def remove(config: CacheConfig, item_ids: list[str]) -> None:
    for gone in item_ids:
        config.item_path(gone).unlink(missing_ok=True)


def file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open('rb') as handle:
        while block := handle.read(1 << 20):
            digest.update(block)
    return digest.hexdigest()


def reconcile(config: CacheConfig, live_rows: Callable[[], list[dict]]) -> tuple[list[str], list[str]]:
    root = config.directory / 'items'
    files = {path.name: path for path in root.glob('*/*') if path.is_file()} if root.is_dir() else {}
    rows = {row['item_id']: row for row in live_rows()}
    for name, path in files.items():
        if name not in rows:
            path.unlink(missing_ok=True)
    short_filling, short_hot = [], []
    for name, row in rows.items():
        if row['size'] == 0 or row['state'] not in ('filling', 'hot'):
            continue
        path = files.get(name)
        length = path.stat().st_size if path and path.exists() else 0
        if length < row['bytes_ready'] or (row['state'] == 'hot' and length != row['size']):
            (short_hot if row['state'] == 'hot' else short_filling).append(name)
            if path:
                path.unlink(missing_ok=True)
    logger.info('fridge cache reconciled: %d files, %d reset', len(files), len(short_filling) + len(short_hot))
    return short_filling, short_hot
