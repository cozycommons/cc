"""Authorization for ig_logger scan-job endpoints.

Two auth modes, same as the original Beli watcher:
- Harness service key (BELI_EATS_INGEST_KEY env var): platform-wide work —
  creating, polling, and completing jobs across all accounts ('all' or any
  single-account job).
- Personal API token (ccb_...): the caller's own account only.

The key name is historical (it predates the platform); it is the
platform-wide ingest key regardless of which sink's data is flowing.
"""

from __future__ import annotations

import os
import secrets

from fastapi import HTTPException, Request

from .accounts import AccountError, get_account_row_by_token


def ingest_service_key_ok(request: Request) -> bool:
    """Validate the harness service key.

    Fail closed: missing server-side key never authenticates.
    """
    expected = os.environ.get("BELI_EATS_INGEST_KEY")
    if not expected:
        return False
    scheme, _, token = request.headers.get("authorization", "").partition(" ")
    return scheme.lower() == "bearer" and bool(token) and secrets.compare_digest(
        token, expected
    )


def resolve_scan_scope(request: Request) -> str | None:
    """Resolve scan-job authorization to a scope.

    Returns None when the harness service key authenticated (every
    subscribed account / cross-account poller authority), or the account id
    when a personal API token authenticated (the caller's account only).
    Raises 401 otherwise.
    """
    if ingest_service_key_ok(request):
        return None
    scheme, _, token = request.headers.get("authorization", "").partition(" ")
    try:
        if scheme.lower() != "bearer" or not token:
            raise AccountError("missing bearer token")
        account = get_account_row_by_token(
            request.app.state.supabase, token
        )
        account_id = account.get("id")
        if not account_id or account_id == "all":
            raise AccountError("invalid account")
    except AccountError:
        raise HTTPException(status_code=401, detail="invalid service key or token")
    return account_id


def authorize_job_completion(caller_scope: str | None, job: dict) -> str | None:
    """Authorize completion of `job` and return `only_account_id` for run_ingest.

    - Service key (`caller_scope is None`): may complete 'all' jobs (returns
      None to fan out) or any single-account job (returns that account id).
    - Personal token (`caller_scope == account_id`): may only complete a job
      scoped strictly to its own account id; raises 403 otherwise.
    """
    scope = job.get("scope")
    if caller_scope is not None:
        if scope != caller_scope:
            raise HTTPException(
                status_code=403,
                detail="not authorized to complete this scan job",
            )
        return caller_scope
    if scope == "all":
        return None
    if scope:
        return scope
    raise HTTPException(status_code=400, detail="invalid scan job scope")
