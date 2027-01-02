"""Local cryptographic verification for Supabase access JWTs.

Verifies Supabase user access tokens offline against the project's public JWKS
(`<SUPABASE_URL>/auth/v1/.well-known/jwks.json`) using a strict asymmetric
algorithm allowlist (ES256 / RS256).

Security invariants:
- Fail closed on missing/invalid configuration, unreachable JWKS with no usable
  cached keys, or any verification/claim failure. Never decodes unverified
  payloads and never falls back to unverified parsing or symmetric HS*.
- The signing key (from JWKS `kty`/`crv`), never the token header, dictates the
  allowed algorithm; `jwt.decode` always receives a 1-element allowlist.
- Strict claim validation: `exp`, `iat`, optional `nbf` (10 s clock-skew
  leeway), bounded token lifetime, exact `iss` (`<SUPABASE_URL>/auth/v1`),
  single `aud` (`authenticated`), `role == "authenticated"`, canonical UUID
  `sub`, explicit boolean `is_anonymous`, dict metadata, and explicit OAuth
  `client_id` policy (OAuth tokens carrying `client_id` are rejected by default
  on first-party routes unless explicitly allowlisted).
- Bounded JWKS caching (10 min TTL, single-flight lock, 30 s global cooldown on
  unknown-`kid` refreshes to prevent forged-`kid` outbound DoS, bounded
  stale-if-error grace window re-checked after failed refreshes, hard 3 s
  end-to-end HTTP deadline across connect/headers/body, 64 KiB / 16-key caps).

Revocation window tradeoff:
- Locally verified tokens stay valid until `exp` (Supabase's default access
  token TTL is 3600 s) even if the user signs out or is deleted in GoTrue.
- Routes that revoke sessions, mutate third-party credentials, approve/revoke
  devices, or require verified-email admin status (`email_confirmed_at`, which
  is intentionally omitted from `SessionUser`) must use `current_user_live`,
  which verifies the JWT locally first and then confirms the live session via
  Supabase `auth.get_user`.
"""
from __future__ import annotations

from collections.abc import Callable, Collection
from dataclasses import dataclass
import json
import logging
import threading
import time
from typing import Any
from urllib.parse import urlsplit
from uuid import UUID

from cryptography.hazmat.primitives.asymmetric import ec, rsa
import httpx
import jwt

logger = logging.getLogger(__name__)

ALLOWED_ALGS = frozenset({"ES256", "RS256"})
FORBIDDEN_HEADER_FIELDS = frozenset({"crit", "jku", "x5u", "jwk", "x5c"})
PRIVATE_JWK_FIELDS = frozenset({"d", "p", "q", "dp", "dq", "qi", "k"})

MAX_TOKEN_BYTES = 8192
MAX_JWKS_BYTES = 65536
MAX_JWKS_KEYS = 16
MIN_RSA_BITS = 2048

EXPECTED_AUDIENCE = "authenticated"
EXPECTED_ROLE = "authenticated"
CLOCK_SKEW_LEEWAY_SECONDS = 10
MAX_TOKEN_LIFETIME_SECONDS = 86400

DEFAULT_CACHE_TTL_SECONDS = 600.0
DEFAULT_STALE_TTL_SECONDS = 3600.0
DEFAULT_UNKNOWN_KID_COOLDOWN_SECONDS = 30.0
DEFAULT_REFRESH_ERROR_BACKOFF_SECONDS = 30.0
HTTP_TIMEOUT_SECONDS = 3.0


class InvalidToken(Exception):
    """Raised when a bearer token fails syntactic, cryptographic, or claim validation."""


class VerificationUnavailable(Exception):
    """Raised when JWKS keys cannot be obtained to verify a token."""


class _JwksFetchError(Exception):
    """Internal error for invalid or unreachable JWKS responses."""


@dataclass(frozen=True)
class SessionUser:
    """User identity derived from a locally verified Supabase access JWT.

    Intentionally omits `email_confirmed_at` so any verified-email or admin
    guard checking `getattr(user, "email_confirmed_at", None)` fails closed
    unless the route explicitly uses `current_user_live`.
    """

    id: str
    email: str | None
    user_metadata: dict[str, Any]
    app_metadata: dict[str, Any]
    is_anonymous: bool
    session_id: str | None
    expires_at: int


@dataclass(frozen=True)
class _VerificationKey:
    kid: str
    algorithm: str
    key: ec.EllipticCurvePublicKey | rsa.RSAPublicKey


def _validate_supabase_url(supabase_url: str) -> str:
    if not isinstance(supabase_url, str) or not supabase_url.strip():
        raise RuntimeError("SUPABASE_URL is required for local JWT verification.")
    base_url = supabase_url.strip().rstrip("/")
    parsed = urlsplit(base_url)
    if (
        parsed.scheme not in {"https", "http"}
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.path not in {"", "/"}
        or parsed.query
        or parsed.fragment
        or (parsed.scheme != "https" and parsed.hostname not in {"localhost", "127.0.0.1", "::1"})
    ):
        raise RuntimeError("Supabase URL must use HTTPS (HTTP is loopback-only).")
    return base_url


def _http_fetch_jwks(jwks_url: str, *, total_timeout: float = HTTP_TIMEOUT_SECONDS) -> bytes:
    """Fetch JWKS with a hard end-to-end deadline covering connect, headers, and body."""
    if total_timeout <= 0:
        raise _JwksFetchError("JWKS request exceeded total timeout")
    deadline = time.monotonic() + total_timeout
    result: list[bytes] = []
    error: list[BaseException] = []
    done = threading.Event()
    cancelled = threading.Event()
    client_lock = threading.Lock()
    active_client: list[httpx.Client] = []

    def _run() -> None:
        http_client = httpx.Client(timeout=total_timeout, follow_redirects=False)
        with client_lock:
            if cancelled.is_set():
                http_client.close()
                done.set()
                return
            active_client.append(http_client)
        try:
            with http_client.stream("GET", jwks_url, headers={"Accept": "application/json"}) as response:
                if cancelled.is_set() or time.monotonic() > deadline:
                    raise _JwksFetchError("JWKS response exceeded total timeout")
                if response.status_code != 200:
                    raise _JwksFetchError(f"JWKS endpoint returned HTTP {response.status_code}")
                buf = bytearray()
                for chunk in response.iter_bytes():
                    if cancelled.is_set() or time.monotonic() > deadline:
                        raise _JwksFetchError("JWKS response exceeded total timeout")
                    buf.extend(chunk)
                    if len(buf) > MAX_JWKS_BYTES:
                        raise _JwksFetchError("JWKS response exceeded size limit")
                if cancelled.is_set() or time.monotonic() > deadline:
                    raise _JwksFetchError("JWKS response exceeded total timeout")
                result.append(bytes(buf))
        except _JwksFetchError as exc:
            error.append(exc)
        except Exception as exc:
            error.append(_JwksFetchError(f"JWKS request failed: {type(exc).__name__}"))
        finally:
            with client_lock:
                active_client.clear()
            try:
                http_client.close()
            except Exception:
                pass
            done.set()

    worker = threading.Thread(target=_run, name="supabase-jwks-fetch", daemon=True)
    worker.start()
    remaining = max(0.0, deadline - time.monotonic())
    if not done.wait(timeout=remaining):
        cancelled.set()
        with client_lock:
            for http_client in list(active_client):
                try:
                    http_client.close()
                except Exception:
                    pass
        raise _JwksFetchError("JWKS request exceeded total timeout")
    if error:
        raise error[0]
    if not result:
        raise _JwksFetchError("JWKS request failed")
    return result[0]


def _is_valid_kid(value: Any) -> bool:
    return (
        isinstance(value, str)
        and 1 <= len(value) <= 128
        and value.isascii()
        and value.isprintable()
        and not any(ch.isspace() for ch in value)
    )


def _parse_jwks(raw: bytes) -> dict[str, _VerificationKey]:
    if not isinstance(raw, (bytes, bytearray)) or len(raw) > MAX_JWKS_BYTES:
        raise _JwksFetchError("JWKS payload exceeded size limit")
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise _JwksFetchError("JWKS payload is not valid UTF-8 JSON") from exc

    if not isinstance(payload, dict):
        raise _JwksFetchError("JWKS payload must be a JSON object")
    keys = payload.get("keys")
    if not isinstance(keys, list) or len(keys) > MAX_JWKS_KEYS:
        raise _JwksFetchError("JWKS keys list is missing or exceeds key limit")

    algorithms = jwt.algorithms.get_default_algorithms()
    parsed: dict[str, _VerificationKey] = {}
    for entry in keys:
        if not isinstance(entry, dict):
            raise _JwksFetchError("JWKS entry must be a JSON object")
        kid = entry.get("kid")
        if not _is_valid_kid(kid):
            continue
        if any(field in entry for field in PRIVATE_JWK_FIELDS):
            continue
        use = entry.get("use")
        if use is not None and use != "sig":
            continue
        key_ops = entry.get("key_ops")
        if key_ops is not None:
            if not isinstance(key_ops, list) or not all(isinstance(op, str) for op in key_ops) or "verify" not in key_ops:
                continue

        kty = entry.get("kty")
        if kty == "EC" and entry.get("crv") == "P-256":
            key_alg = "ES256"
        elif kty == "RSA":
            key_alg = "RS256"
        else:
            continue

        jwk_alg = entry.get("alg")
        if jwk_alg is not None and jwk_alg != key_alg:
            continue

        try:
            public_key = algorithms[key_alg].from_jwk(json.dumps(entry))
        except Exception:
            continue

        if key_alg == "ES256":
            if not isinstance(public_key, ec.EllipticCurvePublicKey) or not isinstance(public_key.curve, ec.SECP256R1):
                continue
        elif key_alg == "RS256":
            if not isinstance(public_key, rsa.RSAPublicKey) or public_key.key_size < MIN_RSA_BITS:
                continue

        if kid in parsed:
            raise _JwksFetchError("JWKS contains duplicate key id")
        parsed[kid] = _VerificationKey(kid=kid, algorithm=key_alg, key=public_key)

    if not parsed:
        raise _JwksFetchError("JWKS contains no usable ES256/RS256 verification keys")
    return parsed


def _parse_and_validate_header(token: str) -> tuple[str, str]:
    if (
        not isinstance(token, str)
        or not token
        or len(token) > MAX_TOKEN_BYTES
        or not token.isascii()
        or any(ch.isspace() for ch in token)
    ):
        raise InvalidToken("Malformed bearer token")

    segments = token.split(".")
    if len(segments) != 3 or not all(segments):
        raise InvalidToken("Malformed JWT structure")

    try:
        header = jwt.get_unverified_header(token)
    except jwt.PyJWTError as exc:
        raise InvalidToken("Invalid JWT header") from exc

    if not isinstance(header, dict):
        raise InvalidToken("Invalid JWT header")
    if any(field in header for field in FORBIDDEN_HEADER_FIELDS):
        raise InvalidToken("Unsupported JWT header parameter")

    alg = header.get("alg")
    if not isinstance(alg, str) or alg not in ALLOWED_ALGS:
        raise InvalidToken("Unsupported JWT algorithm")

    typ = header.get("typ")
    if typ is not None and typ != "JWT":
        raise InvalidToken("Unsupported JWT typ")

    kid = header.get("kid")
    if not _is_valid_kid(kid):
        raise InvalidToken("Missing or invalid JWT kid")

    return alg, kid


def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _validate_claims_and_build_user(
    claims: dict[str, Any],
    *,
    allowed_oauth_client_ids: frozenset[str] = frozenset(),
    any_oauth_client: bool = False,
) -> SessionUser:
    if not isinstance(claims, dict):
        raise InvalidToken("Invalid JWT claims")

    if "client_id" in claims and claims["client_id"] is not None:
        client_id = claims["client_id"]
        if not isinstance(client_id, str) or not client_id or not (any_oauth_client or client_id in allowed_oauth_client_ids):
            raise InvalidToken("OAuth client tokens are not accepted")

    aud = claims.get("aud")
    if aud != EXPECTED_AUDIENCE and aud != [EXPECTED_AUDIENCE]:
        raise InvalidToken("Invalid JWT audience")

    if claims.get("role") != EXPECTED_ROLE:
        raise InvalidToken("Invalid JWT role")

    exp = claims.get("exp")
    iat = claims.get("iat")
    nbf = claims.get("nbf")
    if not _is_strict_int(exp) or not _is_strict_int(iat):
        raise InvalidToken("Invalid JWT timestamp claim")
    if nbf is not None and not _is_strict_int(nbf):
        raise InvalidToken("Invalid JWT nbf claim")
    lifetime = exp - iat
    if lifetime <= 0 or lifetime > MAX_TOKEN_LIFETIME_SECONDS:
        raise InvalidToken("Invalid JWT lifetime")

    sub = claims.get("sub")
    if not isinstance(sub, str) or not sub:
        raise InvalidToken("Missing JWT subject")
    try:
        normalized_sub = str(UUID(sub))
    except ValueError as exc:
        raise InvalidToken("Invalid JWT subject") from exc

    is_anonymous = claims.get("is_anonymous")
    if not isinstance(is_anonymous, bool):
        raise InvalidToken("Missing or invalid is_anonymous claim")

    email = claims.get("email")
    if email is None or email == "":
        normalized_email = None
    elif isinstance(email, str):
        normalized_email = email
    else:
        raise InvalidToken("Invalid email claim")

    user_metadata = claims.get("user_metadata")
    if user_metadata is None:
        normalized_user_metadata: dict[str, Any] = {}
    elif isinstance(user_metadata, dict):
        normalized_user_metadata = dict(user_metadata)
    else:
        raise InvalidToken("Invalid user_metadata claim")

    app_metadata = claims.get("app_metadata")
    if app_metadata is None:
        normalized_app_metadata: dict[str, Any] = {}
    elif isinstance(app_metadata, dict):
        normalized_app_metadata = dict(app_metadata)
    else:
        raise InvalidToken("Invalid app_metadata claim")

    session_id = claims.get("session_id")
    if session_id is None or session_id == "":
        normalized_session_id = None
    elif isinstance(session_id, str):
        normalized_session_id = session_id
    else:
        raise InvalidToken("Invalid session_id claim")

    return SessionUser(
        id=normalized_sub,
        email=normalized_email,
        user_metadata=normalized_user_metadata,
        app_metadata=normalized_app_metadata,
        is_anonymous=is_anonymous,
        session_id=normalized_session_id,
        expires_at=exp,
    )


class SupabaseJwtVerifier:
    """Thread-safe local verifier for Supabase ES256/RS256 access tokens."""

    def __init__(
        self,
        supabase_url: str,
        *,
        fetch_jwks: Callable[[str], bytes] = _http_fetch_jwks,
        clock: Callable[[], float] = time.monotonic,
        cache_ttl_seconds: float = DEFAULT_CACHE_TTL_SECONDS,
        stale_ttl_seconds: float = DEFAULT_STALE_TTL_SECONDS,
        unknown_kid_cooldown_seconds: float = DEFAULT_UNKNOWN_KID_COOLDOWN_SECONDS,
        refresh_error_backoff_seconds: float = DEFAULT_REFRESH_ERROR_BACKOFF_SECONDS,
        allowed_oauth_client_ids: Collection[str] = (),
    ) -> None:
        base_url = _validate_supabase_url(supabase_url)
        if cache_ttl_seconds <= 0:
            raise RuntimeError("cache_ttl_seconds must be positive")
        if stale_ttl_seconds < 0:
            raise RuntimeError("stale_ttl_seconds must be non-negative")
        if unknown_kid_cooldown_seconds < 0 or refresh_error_backoff_seconds < 0:
            raise RuntimeError("cooldown and backoff must be non-negative")
        normalized_oauth_clients = frozenset(cid.strip() for cid in allowed_oauth_client_ids if isinstance(cid, str) and cid.strip())
        if len(normalized_oauth_clients) != len(list(allowed_oauth_client_ids)):
            raise RuntimeError("allowed_oauth_client_ids must contain distinct non-empty strings")

        self.issuer = f"{base_url}/auth/v1"
        self.jwks_url = f"{self.issuer}/.well-known/jwks.json"
        self._fetch_jwks = fetch_jwks
        self._clock = clock
        self._cache_ttl = cache_ttl_seconds
        self._stale_ttl = stale_ttl_seconds
        self._unknown_kid_cooldown = unknown_kid_cooldown_seconds
        self._refresh_error_backoff = refresh_error_backoff_seconds
        self._allowed_oauth_client_ids = normalized_oauth_clients

        self._state_lock = threading.Lock()
        self._refresh_lock = threading.Lock()
        self._keys: dict[str, _VerificationKey] = {}
        self._fetched_at: float | None = None
        self._last_forced_refresh_at: float | None = None
        self._last_error_at: float | None = None
        self._last_refresh_failed: bool = False

    def warm(self) -> bool:
        """Best-effort startup warm-up; never raises or arms request error backoff."""
        try:
            with self._refresh_lock:
                self._do_refresh(record_error=False)
            return True
        except Exception as exc:
            logger.warning("Supabase JWKS warm-up failed: %s", exc)
            return False

    def _do_refresh(self, *, record_error: bool = True) -> dict[str, _VerificationKey]:
        """Fetch and parse JWKS outside `_state_lock`; caller must hold `_refresh_lock`."""
        try:
            raw = self._fetch_jwks(self.jwks_url)
            keys = _parse_jwks(raw)
        except Exception as exc:
            if record_error:
                with self._state_lock:
                    self._last_error_at = self._clock()
                    self._last_refresh_failed = True
            raise _JwksFetchError(str(exc)) from exc
        with self._state_lock:
            self._keys = keys
            self._fetched_at = self._clock()
            self._last_refresh_failed = False
        return keys

    def _is_within_window(self, now: float, started_at: float | None, window: float) -> bool:
        if started_at is None or window <= 0:
            return False
        age = now - started_at
        return 0.0 <= age < window

    def _snapshot_state(self, now: float) -> tuple[dict[str, _VerificationKey], bool, bool, bool, bool]:
        """Read cache state under `_state_lock` (nanoseconds, never across I/O)."""
        with self._state_lock:
            keys = self._keys
            has_keys = bool(keys) and self._fetched_at is not None
            is_fresh = has_keys and self._is_within_window(now, self._fetched_at, self._cache_ttl)
            within_stale = has_keys and self._is_within_window(now, self._fetched_at, self._stale_ttl)
            in_error_backoff = (
                self._last_refresh_failed
                and self._is_within_window(now, self._last_error_at, self._refresh_error_backoff)
            )
            last_refresh_failed = self._last_refresh_failed
            return keys, is_fresh, within_stale, in_error_backoff, last_refresh_failed

    def _get_key(self, kid: str) -> _VerificationKey:
        # Fast path: never acquires `_refresh_lock`, so an in-flight refresh (e.g.
        # triggered by an unknown kid) cannot stall valid cached requests.
        now = self._clock()
        keys, is_fresh, within_stale, in_error_backoff, _ = self._snapshot_state(now)
        if is_fresh:
            entry = keys.get(kid)
            if entry is not None:
                return entry
        elif in_error_backoff:
            if within_stale:
                entry = keys.get(kid)
                if entry is not None:
                    return entry
            raise VerificationUnavailable("Sign-in verification keys are unavailable.")

        # Slow path: single-flight refresh under `_refresh_lock`, with double-checked state.
        with self._refresh_lock:
            now = self._clock()
            keys, is_fresh, within_stale, in_error_backoff, last_refresh_failed = self._snapshot_state(now)
            attempted_refresh = False

            if not is_fresh:
                if in_error_backoff:
                    if within_stale:
                        entry = keys.get(kid)
                        if entry is not None:
                            return entry
                    raise VerificationUnavailable("Sign-in verification keys are unavailable.")
                attempted_refresh = True
                try:
                    keys = self._do_refresh()
                    within_stale = True
                    last_refresh_failed = False
                except _JwksFetchError as exc:
                    logger.warning("Supabase JWKS refresh failed: %s", exc)
                    last_refresh_failed = True
                    failed_at = self._clock()
                    with self._state_lock:
                        still_within_stale = (
                            bool(self._keys)
                            and self._fetched_at is not None
                            and self._is_within_window(failed_at, self._fetched_at, self._stale_ttl)
                        )
                        if not still_within_stale:
                            self._keys = {}
                            self._fetched_at = None
                    if not still_within_stale:
                        raise VerificationUnavailable("Sign-in verification keys are unavailable.") from exc

            entry = keys.get(kid)
            if entry is not None:
                return entry

            if attempted_refresh:
                if last_refresh_failed:
                    raise VerificationUnavailable("Sign-in verification keys are unavailable.")
                raise InvalidToken("Unknown JWT signing key")

            # Unknown kid on a fresh cache: allow at most one forced refresh per global cooldown window.
            with self._state_lock:
                in_cooldown = self._is_within_window(now, self._last_forced_refresh_at, self._unknown_kid_cooldown)
                if not in_cooldown:
                    self._last_forced_refresh_at = now
                last_refresh_failed = self._last_refresh_failed

            if not in_cooldown:
                try:
                    keys = self._do_refresh()
                except _JwksFetchError as exc:
                    logger.warning("Supabase JWKS forced refresh failed for unknown kid: %s", exc)
                    raise VerificationUnavailable("Sign-in verification keys are unavailable.") from exc
                entry = keys.get(kid)
                if entry is not None:
                    return entry
                raise InvalidToken("Unknown JWT signing key")

            if last_refresh_failed:
                raise VerificationUnavailable("Sign-in verification keys are unavailable.")
            raise InvalidToken("Unknown JWT signing key")

    def verify(self, token: str, *, any_oauth_client: bool = False) -> SessionUser:
        """Verify a Supabase access JWT locally and return a SessionUser.

        `any_oauth_client` is only for a caller that already proved it is the Apps manager,
        which accepts tokens from its own OAuth clients and no others.
        """
        header_alg, kid = _parse_and_validate_header(token)
        key_entry = self._get_key(kid)
        if header_alg != key_entry.algorithm:
            raise InvalidToken("JWT algorithm does not match signing key")

        try:
            claims = jwt.decode(
                token,
                key_entry.key,
                algorithms=[key_entry.algorithm],
                audience=EXPECTED_AUDIENCE,
                issuer=self.issuer,
                leeway=CLOCK_SKEW_LEEWAY_SECONDS,
                options={
                    "verify_signature": True,
                    "verify_exp": True,
                    "verify_nbf": True,
                    "verify_iat": True,
                    "verify_iss": True,
                    "verify_aud": True,
                    "require": ["exp", "iat", "sub", "aud", "iss", "role"],
                },
            )
        except jwt.PyJWTError as exc:
            raise InvalidToken("Invalid or expired JWT") from exc

        return _validate_claims_and_build_user(
            claims,
            allowed_oauth_client_ids=self._allowed_oauth_client_ids,
            any_oauth_client=any_oauth_client,
        )
