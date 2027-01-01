"""Shared HTTP compression helpers (zstd, brotli, gzip) with safe negotiation.

Follows Joseph Lynch's modern online compression tradeoff:
- Dynamic API JSON: zstd level 3 (fast compress & decompress, beats gzip ratio) -> gzip level 5 fallback.
- Precompressed static assets: zstd level 15 -> brotli (q6–q9) -> gzip level 9 -> identity.
"""

from __future__ import annotations

import gzip
import io
from pathlib import Path
from typing import BinaryIO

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
SIDECARS = (".gz", ".zst", ".br")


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


class _BrotliReader(io.RawIOBase):
    def __init__(self, source: BinaryIO) -> None:
        self.source = source
        self.decoder = _brotli.Decompressor()
        self.held = b""

    def readable(self) -> bool:
        return True

    def readinto(self, target) -> int:
        while not self.held and not self.decoder.is_finished():
            # Without a limit a few bytes can become gigabytes at once. The rest of the output comes first, before more input.
            self.held = self.decoder.process(b"", output_buffer_limit=1 << 20)
            if not self.held and not self.decoder.is_finished():
                block = self.source.read(1 << 16)
                if not block:
                    raise ValueError("Truncated Brotli data")
                self.held = self.decoder.process(block, output_buffer_limit=1 << 20)
        if not self.held and self.source.read(1):
            raise ValueError("Data after the Brotli stream")
        size = min(len(target), len(self.held))
        target[:size], self.held = self.held[:size], self.held[size:]
        return size

    def close(self) -> None:
        self.source.close()
        super().close()


def open_compressed(path: Path) -> BinaryIO:
    """The plain bytes of a .gz, .zst or .br file, decoded a piece at a time."""
    if path.suffix == ".gz":
        return gzip.open(path, "rb")
    if path.suffix == ".zst" and _zstd is not None:
        return _zstd.ZstdDecompressor().stream_reader(path.open("rb"), read_across_frames=True, closefd=True)
    if path.suffix == ".br" and _brotli is not None:
        return io.BufferedReader(_BrotliReader(path.open("rb")))
    raise ValueError(f"Cannot read {path.suffix} files")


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
