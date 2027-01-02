"""Give memory back to the system once the objects in it are gone.

Two things keep a long-running server large after a burst, such as unpacking an Arcade package:

- An httpx response and its stream refer to each other, so its body waits for the garbage collector. Python puts off
  a full collection until new objects reach a quarter of those the last one saw, which after startup is every module.
- glibc returns only the top of a heap by itself. Free pages below one live block stay resident until `malloc_trim`.
"""
from __future__ import annotations

import asyncio
import ctypes
import gc
import logging
from collections.abc import Callable

logger = logging.getLogger(__name__)
UPKEEP_INTERVAL_SECONDS = 300  # A collection stops every request for some tens of milliseconds.


def _find_malloc_trim() -> Callable[[int], int] | None:
    """None outside glibc, as on macOS and Alpine."""
    try:
        trim = ctypes.CDLL(None).malloc_trim
    except (AttributeError, OSError, TypeError):
        return None
    trim.argtypes, trim.restype = [ctypes.c_size_t], ctypes.c_int
    return trim


_malloc_trim = _find_malloc_trim()


def freeze_startup_objects() -> None:
    """Keep modules, routes and schemas, which live as long as the process, out of every later collection.

    Call this before any background work starts: garbage that exists now would never be collected.
    """
    gc.collect()
    gc.freeze()
    # Python compares new objects with what the last full collection saw. Now that is almost nothing, not every module.
    gc.collect()


def release_memory() -> None:
    gc.collect()
    if _malloc_trim is not None:
        _malloc_trim(0)


async def run_memory_upkeep(interval: float = UPKEEP_INTERVAL_SECONDS) -> None:
    while True:
        await asyncio.sleep(interval)
        try:
            await asyncio.to_thread(release_memory)
        except Exception:
            logger.exception("Memory upkeep failed")
