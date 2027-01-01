from __future__ import annotations

import asyncio
import logging
import os
from time import monotonic, perf_counter

from fastapi import APIRouter, Request, status
from fastapi.responses import JSONResponse
from supabase import Client

from supabase_http import create_resilient_supabase_client

logger = logging.getLogger(__name__)
router = APIRouter()
_process_start = perf_counter()
_READINESS_TIMEOUT_SECONDS = float(os.getenv("READINESS_TIMEOUT_SECONDS", "2"))
_READINESS_SCHEMA_CACHE_SECONDS = float(os.getenv("READINESS_SCHEMA_CACHE_SECONDS", "300"))
_REQUIRED_SCHEMAS = ("dice_release_readiness", "trips_release_readiness", "floor_planner_release_readiness",
                     "cc_mcp_release_readiness", "fridge_release_readiness")


def readiness_client(url: str, key: str) -> Client:
    """A client of its own that gives up on a stalled connection as soon as the probe does."""
    return create_resilient_supabase_client(url, key, postgrest_client_timeout=_READINESS_TIMEOUT_SECONDS)


def _check_schema(supabase, name: str) -> None:
    if supabase.rpc(name).execute().data is not True:
        raise RuntimeError(f"Release schema attestation failed: {name}")


async def _check_required_schemas(supabase) -> None:
    """Attest the actual schemas required by the shared application, all at once.

    The threads share one `httpx.Client`, which is thread-safe and gives each request its own pooled connection.
    """
    await asyncio.gather(*(asyncio.to_thread(_check_schema, supabase, name) for name in _REQUIRED_SCHEMAS))


async def _attest(state, supabase) -> None:
    """Check every schema, then only the next one in turn on each probe until the full result is too old.

    Every probe still asks the database something, so an outage shows at once. Any failure forgets the full result.
    """
    known = getattr(state, "readiness_schema_cache", (0.0, 0))
    verified_until, turn = known
    cached = monotonic() < verified_until
    if cached:
        check = asyncio.to_thread(_check_schema, supabase, _REQUIRED_SCHEMAS[turn % len(_REQUIRED_SCHEMAS)])
    else:
        check = _check_required_schemas(supabase)
    try:
        await asyncio.wait_for(check, timeout=_READINESS_TIMEOUT_SECONDS)
    except BaseException:
        state.readiness_schema_cache = (0.0, turn)
        raise
    if not cached:
        state.readiness_schema_cache = (monotonic() + _READINESS_SCHEMA_CACHE_SECONDS, turn)
    elif state.readiness_schema_cache is known:  # A probe that failed meanwhile has the last word.
        state.readiness_schema_cache = (verified_until, turn + 1)


@router.get("/health")
def health_check():
    """Cheap process liveness probe; deliberately performs no network I/O."""
    return {
        "status": "ok",
        "git_sha": os.getenv("GIT_SHA") or os.getenv("SOURCE_COMMIT") or "unknown",
        "uptime_seconds": round(perf_counter() - _process_start, 3),
    }


@router.get("/ready")
async def readiness_check(request: Request):
    """Bounded dependency and core-schema probe for deployment readiness."""
    supabase = getattr(request.app.state, "readiness_supabase", None) or getattr(request.app.state, "supabase_admin", None)
    if supabase is None:
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={"status": "not_ready", "reason": "supabase_not_configured"},
        )

    try:
        await _attest(request.app.state, supabase)
    except TimeoutError:
        logger.warning("Readiness database check timed out")
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={"status": "not_ready", "reason": "database_timeout"},
        )
    except Exception:
        logger.exception("Readiness database check failed")
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={"status": "not_ready", "reason": "database_unavailable"},
        )

    return {"status": "ready"}
