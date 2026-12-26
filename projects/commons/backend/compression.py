"""Shared HTTP compression helpers (zstd, brotli, gzip) with safe negotiation.

Follows Joseph Lynch's modern online compression tradeoff:
- Dynamic API JSON: zstd level 3 (fast compress & decompress, beats gzip ratio) -> gzip level 5 fallback.
- Precompressed static assets: zstd level 15 -> brotli (q6–q9) -> gzip level 9 -> identity.
"""

from __future__ import annotations

import gzip

try:
    import zstandard as _zstd
except ImportError:  # pragma: no cover - optional in stripped local envs
    _zstd = None

try:
    import brotli as _brotli
except ImportError:  # pragma: no cover - optional in stripped local envs
    _brotli = None

# Prefer fast, high-ratio modern codecs first.
STATIC_ORDER = ("zstd", "br", "gzip")
DYNAMIC_ORDER = ("zstd", "gzip")
LARGE_STATIC_BYTES = 2 * 1024 * 1024


def accepted_encodings(header: str) -> set[str]:
    """Return the set of content-codings accepted with non-zero quality."""
    accepted: set[str] = set()
    if not header:
        return accepted
    for raw_part in header.split(","):
        part = raw_part.strip()
        if not part:
            continue
        coding, *params = (piece.strip() for piece in part.split(";"))
        coding = coding.lower()
        if not coding:
            continue
        q = 1.0
        for param in params:
            if param.lower().startswith("q="):
                try:
                    q = float(param[2:].strip())
                except ValueError:
                    q = 0.0
                break
        if q > 0.0:
            accepted.add(coding)
    return accepted


def has_zstd() -> bool:
    return _zstd is not None


def has_brotli() -> bool:
    return _brotli is not None


def compress_zstd(data: bytes, *, level: int = 3) -> bytes | None:
    if _zstd is None:
        return None
    return _zstd.ZstdCompressor(level=level).compress(data)


def compress_brotli(data: bytes, *, quality: int = 6) -> bytes | None:
    if _brotli is None:
        return None
    return _brotli.compress(data, quality=quality)


def compress_gzip(data: bytes, *, level: int = 9) -> bytes:
    return gzip.compress(data, compresslevel=level, mtime=0)


def precompress_memory(raw: bytes) -> dict[str, bytes]:
    """Precompute in-memory compressed variants for small static JS/CSS payloads."""
    variants: dict[str, bytes] = {"identity": raw, "gzip": compress_gzip(raw, level=9)}
    zst = compress_zstd(raw, level=15)
    if zst is not None:
        variants["zstd"] = zst
    br = compress_brotli(raw, quality=9 if len(raw) <= LARGE_STATIC_BYTES else 6)
    if br is not None:
        variants["br"] = br
    return variants


def negotiate_memory(accept_encoding: str, variants: dict[str, bytes]) -> tuple[str | None, bytes]:
    """Pick the best precompressed variant accepted by the client."""
    accepted = accepted_encodings(accept_encoding)
    for coding in STATIC_ORDER:
        if coding in accepted and coding in variants:
            return coding, variants[coding]
    return None, variants["identity"]
