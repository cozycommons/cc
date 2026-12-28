"""Import two libraries without optional dependencies that this server never uses. Import this module first.

httpx loads Pygments and part of Rich for its command-line client, and jsonref loads requests to fetch remote
schemas, which it can do without. Both fall back when the import fails, so it fails here, once. Later imports of the
same packages work as usual. `scripts/profile_startup.py main:app` shows what this saves.
"""
import importlib
import sys


def import_without(name: str, optional: str) -> None:
    if name in sys.modules or optional in sys.modules:
        return
    sys.modules[optional] = None
    try:
        importlib.import_module(name)
    finally:
        del sys.modules[optional]


import_without("httpx", "httpx._main")
import_without("jsonref", "requests")
