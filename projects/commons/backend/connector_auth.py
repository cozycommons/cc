"""Shared auth primitives for Commons third-party connectors.

Enforces the connector invariants from docs/security.md in one place so a new
service does not have to re-implement them:
- OAuth state is single-use, time-limited, bounded in memory, and bound to a
  signed-in Commons user id.
- Personal bearer tokens resolve by their unique SHA-256 hash in constant time
  instead of scanning every row.
- Fixture/mock clients run only behind an explicit env opt-in (`<SVC>_USE_MOCK=1`),
  never as a fallback for missing credentials.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import os
import secrets
import time
from dataclasses import dataclass, field
from typing import NamedTuple


@dataclass(frozen=True)
class OAuthState:
    owner_user_id: str
    issued_at: float
    browser_nonce: str = field(repr=False)
    code_verifier: str = field(repr=False)
    label: str = ""


class IssuedOAuthState(NamedTuple):
    state: str
    browser_nonce: str
    code_challenge: str


class OAuthStateStore:
    """In-memory single-use OAuth state table bound to a Commons user."""

    def __init__(self, *, ttl_seconds: float = 600.0, max_entries: int = 500):
        self._ttl = ttl_seconds
        self._max_entries = max_entries
        self._entries: dict[str, OAuthState] = {}

    def _prune(self, now: float) -> None:
        expired = [k for k, entry in self._entries.items() if now - entry.issued_at > self._ttl]
        for key in expired:
            self._entries.pop(key, None)
        while len(self._entries) >= self._max_entries:
            oldest = min(self._entries, key=lambda k: self._entries[k].issued_at)
            self._entries.pop(oldest, None)

    def issue(self, owner_user_id: str, *, label: str = "") -> IssuedOAuthState:
        if not owner_user_id:
            raise ValueError("owner_user_id is required")
        now = time.time()
        self._prune(now)
        token = secrets.token_urlsafe(24)
        browser_nonce = secrets.token_urlsafe(24)
        code_verifier = secrets.token_urlsafe(48)
        self._entries[token] = OAuthState(
            owner_user_id=str(owner_user_id),
            issued_at=now,
            browser_nonce=browser_nonce,
            code_verifier=code_verifier,
            label=(label or "").strip()[:80],
        )
        return IssuedOAuthState(token, browser_nonce, pkce_challenge(code_verifier))

    def consume(self, state: str, browser_nonce: str | None) -> OAuthState | None:
        if not state:
            return None
        entry = self._entries.pop(state, None)
        if entry is None or time.time() - entry.issued_at > self._ttl:
            return None
        if not browser_nonce or not hmac.compare_digest(entry.browser_nonce.encode(), browser_nonce.encode()):
            return None
        return entry

    def clear(self) -> None:
        self._entries.clear()


def pkce_challenge(code_verifier: str) -> str:
    digest = hashlib.sha256(code_verifier.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


def hash_bearer_token(token: str) -> str:
    """SHA-256 hex digest of a high-entropy random bearer token (not a password)."""
    return hashlib.sha256(token.encode("utf-8")).hexdigest()  # codeql[py/weak-sensitive-data-hashing]


def resolve_row_by_token(
    supabase,
    table: str,
    token: str,
    *,
    prefix: str,
    columns: str,
    error_type: type[Exception],
) -> dict:
    """Look up a single row by its unique `token_hash` and verify in constant time.

    Callers must pass an uncached Supabase client so retired tokens stop
    working on the very next request.
    """
    if not token or not token.startswith(prefix):
        raise error_type("invalid token")
    wanted = hash_bearer_token(token)
    res = (
        supabase.table(table)
        .select(columns)
        .eq("token_hash", wanted)
        .limit(1)
        .execute()
    )
    for row in res.data or []:
        if hmac.compare_digest(str(row.get("token_hash") or ""), wanted):
            return row
    raise error_type("unknown token")


def explicit_mock_enabled(env_var: str) -> bool:
    """True only when the service's mock client is explicitly opted into (`=1`)."""
    return os.environ.get(env_var, "").strip() == "1"
