"""The perf contract of packages/cozy-perf. The backend image has no packages/ folder, so it uses the copy here."""
from __future__ import annotations

import json
import re
from pathlib import Path

FALLBACK = Path(__file__).with_name("schema.json")


def canonical_path() -> Path | None:
    for parent in Path(__file__).resolve().parents:
        path = parent / "packages/cozy-perf/schema.json"
        if path.is_file():
            return path
    return None


SCHEMA: dict = json.loads((canonical_path() or FALLBACK).read_text(encoding="utf-8"))
STAGES: tuple[str, ...] = tuple(SCHEMA["stages"])
ERROR_CLASSES: tuple[str, ...] = tuple(SCHEMA["errorClasses"])
SURFACES: tuple[str, ...] = tuple(SCHEMA["surfaces"])
OUTCOMES: tuple[str, ...] = tuple(SCHEMA["outcomes"])
CACHE_STATES: tuple[str, ...] = tuple(SCHEMA["cacheStates"])
TRACE_PATTERN: str = SCHEMA["trace"]["pattern"]
BUILD_PATTERN: str = SCHEMA["LoadEvent"]["properties"]["build"]["pattern"]

_CODE = SCHEMA["photoCode"]


def decode_photo_code(code: str) -> dict | None:
    """What a code in its normal form says, or None if it is not one."""
    if not re.fullmatch(_CODE["pattern"], code):
        return None
    *values, check = (_CODE["alphabet"].index(symbol) for symbol in code[3:].replace("-", ""))
    total = 0
    for value in values:
        total = (total ^ value) << 1
        if total >= _CODE["field"]:
            total ^= _CODE["polynomial"]
    if total != check:
        return None
    number = 0
    for value in values:
        number = number << 5 | value
    return {"stage": STAGES[number >> 32], "error_class": ERROR_CLASSES[number >> 28 & 15],
            "trace_prefix": f"{number & 0xFFFFFFF:07x}"}
