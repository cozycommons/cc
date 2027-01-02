"""Security and unit tests for local Supabase JWT verification."""
from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import hashlib
import hmac
import json
import threading
import time
from types import SimpleNamespace
from uuid import UUID, uuid4

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec, rsa
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient
from gotrue.errors import AuthApiError
import httpx
import jwt
import pytest

from arcade.routes import require_package_admin
from coach.routes import _require_verified_admin
from commons_account.routes import (
    current_user,
    current_user_live,
    current_user_live_arcade,
    require_live_user,
)
from session_auth import AUTH_UNAVAILABLE, SESSION_EXPIRED
from supabase_jwt import (
    InvalidToken,
    MAX_JWKS_BYTES,
    MAX_JWKS_KEYS,
    MAX_TOKEN_BYTES,
    SessionUser,
    SupabaseJwtVerifier,
    VerificationUnavailable,
    _http_fetch_jwks,
)
from tests.backend_sources import production_modules
from tests.jwt_helpers import JwtTestIssuer, TEST_SUPABASE_URL, _public_jwk
from tests.routed_app import routed_app


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _freeze_pyjwt_time(monkeypatch: pytest.MonkeyPatch, epoch_seconds: int) -> None:
    fixed = datetime.fromtimestamp(epoch_seconds, tz=timezone.utc)

    class _FrozenDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return fixed if tz is not None else fixed.replace(tzinfo=None)

    monkeypatch.setattr(jwt.api_jwt, "datetime", _FrozenDateTime)


# ---------------------------------------------------------------------------
# Configuration validation (fail closed)
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    "bad_url",
    [
        "",
        "   ",
        None,
        "http://example.supabase.co",
        "https://user:pass@example.supabase.co",
        "https://example.supabase.co/auth/v1",
        "https://example.supabase.co?foo=bar",
        "https://example.supabase.co#frag",
        "ftp://example.supabase.co",
    ],
)
def test_invalid_supabase_url_fails_closed(bad_url):
    with pytest.raises(RuntimeError):
        SupabaseJwtVerifier(bad_url)  # type: ignore[arg-type]


@pytest.mark.parametrize(
    "good_url,expected_issuer",
    [
        ("https://example.supabase.co", "https://example.supabase.co/auth/v1"),
        ("https://example.supabase.co/", "https://example.supabase.co/auth/v1"),
        ("http://127.0.0.1:54321", "http://127.0.0.1:54321/auth/v1"),
        ("http://localhost:54321/", "http://localhost:54321/auth/v1"),
    ],
)
def test_valid_supabase_url_accepted(good_url, expected_issuer):
    v = SupabaseJwtVerifier(good_url, fetch_jwks=lambda _u: b"{}")
    assert v.issuer == expected_issuer
    assert v.jwks_url == f"{expected_issuer}/.well-known/jwks.json"


# ---------------------------------------------------------------------------
# Valid tokens (ES256, RS256, normalization)
# ---------------------------------------------------------------------------

def test_valid_es256_token_and_uuid_normalization():
    issuer = JwtTestIssuer()
    uid = uuid4()
    token = issuer.mint(
        str(uid).upper(),
        email="player@example.test",
        user_metadata={"full_name": "Sam"},
        app_metadata={"provider": "google"},
        session_id="sess-123",
    )
    verifier = issuer.verifier()
    user = verifier.verify(token)

    assert isinstance(user, SessionUser)
    assert user.id == str(uid).lower()
    assert user.email == "player@example.test"
    assert user.user_metadata == {"full_name": "Sam"}
    assert user.app_metadata == {"provider": "google"}
    assert user.is_anonymous is False
    assert user.session_id == "sess-123"
    assert not hasattr(user, "email_confirmed_at")


def test_valid_es256_empty_email_and_missing_optional_metadata():
    issuer = JwtTestIssuer()
    uid = uuid4()
    token = issuer.mint(
        uid,
        email="",
        session_id="",
        omit_claims={"user_metadata", "app_metadata"},
        headers={"typ": None},
    )
    user = issuer.verifier().verify(token)
    assert user.id == str(uid)
    assert user.email is None
    assert user.session_id is None
    assert user.user_metadata == {}
    assert user.app_metadata == {}


def test_valid_rs256_token_and_single_element_aud_list():
    issuer = JwtTestIssuer()
    uid = uuid4()
    token = issuer.mint(uid, alg="RS256", aud=["authenticated"])
    user = issuer.verifier(include_rsa=True).verify(token)
    assert user.id == str(uid)


# ---------------------------------------------------------------------------
# Cryptographic & algorithm attacks
# ---------------------------------------------------------------------------

def test_rejects_alg_none():
    issuer = JwtTestIssuer()
    verifier = issuer.verifier()
    now = int(time.time())
    header = _b64url(json.dumps({"alg": "none", "typ": "JWT", "kid": issuer.kid}).encode())
    payload = _b64url(
        json.dumps(
            {
                "iss": issuer.issuer,
                "sub": str(uuid4()),
                "aud": "authenticated",
                "role": "authenticated",
                "is_anonymous": False,
                "iat": now,
                "exp": now + 3600,
            }
        ).encode()
    )
    for sig in ("", _b64url(b"fake-sig")):
        with pytest.raises(InvalidToken):
            verifier.verify(f"{header}.{payload}.{sig}")


def test_rejects_hs256_key_confusion_with_ec_and_rsa_public_keys():
    issuer = JwtTestIssuer()
    verifier = issuer.verifier(include_rsa=True)
    now = int(time.time())
    claims = {
        "iss": issuer.issuer,
        "sub": str(uuid4()),
        "aud": "authenticated",
        "role": "authenticated",
        "is_anonymous": False,
        "iat": now,
        "exp": now + 3600,
    }
    ec_pem = issuer.ec_private_key.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    rsa_pem = issuer.rsa_private_key.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    for secret_bytes, kid in ((ec_pem, issuer.kid), (rsa_pem, issuer.rsa_kid)):
        header = _b64url(json.dumps({"alg": "HS256", "typ": "JWT", "kid": kid}).encode())
        payload = _b64url(json.dumps(claims).encode())
        signing_input = f"{header}.{payload}".encode("ascii")
        sig = _b64url(hmac.new(secret_bytes, signing_input, hashlib.sha256).digest())
        with pytest.raises(InvalidToken):
            verifier.verify(f"{header}.{payload}.{sig}")


def test_rejects_es256_header_against_rsa_key_and_reverse():
    issuer = JwtTestIssuer()
    verifier = issuer.verifier(include_rsa=True)
    uid = uuid4()

    es_token_with_rsa_kid = issuer.mint(uid, alg="ES256", kid=issuer.rsa_kid)
    rs_token_with_ec_kid = issuer.mint(uid, alg="RS256", kid=issuer.kid)

    with pytest.raises(InvalidToken):
        verifier.verify(es_token_with_rsa_kid)
    with pytest.raises(InvalidToken):
        verifier.verify(rs_token_with_ec_kid)


def test_rejects_foreign_key_reusing_known_kid():
    issuer = JwtTestIssuer()
    attacker_key = ec.generate_private_key(ec.SECP256R1())
    forged = issuer.mint(uuid4(), key=attacker_key, kid=issuer.kid)
    with pytest.raises(InvalidToken):
        issuer.verifier().verify(forged)


def test_rejects_tampered_payload_or_signature():
    issuer = JwtTestIssuer()
    verifier = issuer.verifier()
    token = issuer.mint(uuid4())
    h, p, s = token.split(".")

    # Tamper payload (change sub)
    padded = p + "=" * (-len(p) % 4)
    claims = json.loads(base64.urlsafe_b64decode(padded))
    claims["sub"] = str(uuid4())
    tampered_p = _b64url(json.dumps(claims).encode())
    with pytest.raises(InvalidToken):
        verifier.verify(f"{h}.{tampered_p}.{s}")

    # Tamper signature
    bad_s = ("A" if s[0] != "A" else "B") + s[1:]
    with pytest.raises(InvalidToken):
        verifier.verify(f"{h}.{p}.{bad_s}")


@pytest.mark.parametrize(
    "bad_header",
    [
        {"crit": ["exp"]},
        {"jku": "https://attacker.example/jwks.json"},
        {"x5u": "https://attacker.example/cert.pem"},
        {"jwk": {"kty": "EC"}},
        {"x5c": ["AAAA"]},
        {"typ": "at+jwt"},
        {"kid": None},
        {"kid": ""},
        {"kid": "k" * 129},
        {"kid": "bad kid"},
    ],
)
def test_rejects_forbidden_or_invalid_headers(bad_header):
    issuer = JwtTestIssuer()
    token = issuer.mint(uuid4(), headers=bad_header)
    with pytest.raises(InvalidToken):
        issuer.verifier().verify(token)


@pytest.mark.parametrize(
    "malformed",
    [
        "",
        "not-a-jwt",
        "a.b",
        "a.b.c.d",
        "a..c",
        "a.b.c ",
        "a.b.\u00e9",
        "x" * (MAX_TOKEN_BYTES + 1),
    ],
)
def test_rejects_malformed_and_oversized_tokens(malformed):
    issuer = JwtTestIssuer()
    with pytest.raises(InvalidToken):
        issuer.verifier().verify(malformed)


# ---------------------------------------------------------------------------
# Claim validation & exact leeway boundaries
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("missing_claim", ["exp", "iat", "sub", "aud", "iss", "role", "is_anonymous"])
def test_rejects_missing_required_claim(missing_claim):
    issuer = JwtTestIssuer()
    token = issuer.mint(uuid4(), omit_claims={missing_claim})
    with pytest.raises(InvalidToken):
        issuer.verifier().verify(token)


@pytest.mark.parametrize(
    "kwargs",
    [
        {"iss": "http://example.supabase.co/auth/v1"},
        {"iss": f"{TEST_SUPABASE_URL}/auth/v1/"},
        {"iss": "https://other.supabase.co/auth/v1"},
        {"aud": "anon"},
        {"aud": ["authenticated", "other"]},
        {"aud": []},
        {"role": "service_role"},
        {"role": "anon"},
        {"sub": "not-a-uuid"},
        {"sub": ""},
        {"is_anonymous": "false"},
        {"is_anonymous": 0},
        {"email": 123},
        {"session_id": ["s"]},
        {"user_metadata": ["not-a-dict"]},
        {"app_metadata": "not-a-dict"},
    ],
)
def test_rejects_invalid_claim_values(kwargs):
    issuer = JwtTestIssuer()
    uid = kwargs.pop("sub", uuid4())
    token = issuer.mint(uid, **kwargs)
    with pytest.raises(InvalidToken):
        issuer.verifier().verify(token)


def test_leeway_exact_boundaries_for_exp_iat_and_nbf(monkeypatch):
    now = 1_800_000_000
    _freeze_pyjwt_time(monkeypatch, now)
    issuer = JwtTestIssuer()
    verifier = issuer.verifier()
    uid = uuid4()

    # exp: PyJWT rejects exp <= now - leeway (leeway=10)
    assert verifier.verify(issuer.mint(uid, iat=now - 100, exp=now - 9)).id == str(uid)
    with pytest.raises(InvalidToken):
        verifier.verify(issuer.mint(uid, iat=now - 100, exp=now - 10))
    with pytest.raises(InvalidToken):
        verifier.verify(issuer.mint(uid, iat=now - 100, exp=now - 11))

    # iat: PyJWT rejects iat > now + leeway
    assert verifier.verify(issuer.mint(uid, iat=now + 10, exp=now + 3600)).id == str(uid)
    with pytest.raises(InvalidToken):
        verifier.verify(issuer.mint(uid, iat=now + 11, exp=now + 3600))

    # nbf: PyJWT rejects nbf > now + leeway
    assert verifier.verify(issuer.mint(uid, iat=now, nbf=now + 10, exp=now + 3600)).id == str(uid)
    with pytest.raises(InvalidToken):
        verifier.verify(issuer.mint(uid, iat=now, nbf=now + 11, exp=now + 3600))


def test_rejects_boolean_timestamps_and_excessive_lifetime(monkeypatch):
    now = 1_800_000_000
    _freeze_pyjwt_time(monkeypatch, now)
    issuer = JwtTestIssuer()
    verifier = issuer.verifier()
    uid = uuid4()

    # Excessive lifetime (> 24h)
    with pytest.raises(InvalidToken):
        verifier.verify(issuer.mint(uid, iat=now, exp=now + 86401))
    # Non-positive lifetime (exp <= iat)
    with pytest.raises(InvalidToken):
        verifier.verify(issuer.mint(uid, iat=now + 5, exp=now + 5))
    # Boolean iat/nbf
    with pytest.raises(InvalidToken):
        verifier.verify(issuer.mint(uid, iat=True, exp=now + 3600))  # type: ignore[arg-type]
    with pytest.raises(InvalidToken):
        verifier.verify(issuer.mint(uid, iat=now, nbf=False, exp=now + 3600))  # type: ignore[arg-type]


# ---------------------------------------------------------------------------
# JWKS parsing, failure modes, caching, key rotation, DoS cooldown, concurrency
# ---------------------------------------------------------------------------

def test_jwks_rejects_oct_private_weak_rsa_and_duplicate_kids():
    issuer = JwtTestIssuer()
    token = issuer.mint(uuid4())

    weak_rsa = rsa.generate_private_key(public_exponent=65537, key_size=1024)
    weak_jwk = _public_jwk(weak_rsa, kid="weak-rsa", alg="RS256")
    oct_jwk = {"kty": "oct", "k": _b64url(b"secret" * 6), "kid": "sym-1", "alg": "HS256"}
    private_ec_jwk = json.loads(jwt.algorithms.ECAlgorithm(jwt.algorithms.ECAlgorithm.SHA256).to_jwk(issuer.ec_private_key))
    private_ec_jwk["kid"] = issuer.kid
    private_ec_jwk["alg"] = "ES256"
    enc_jwk = _public_jwk(issuer.ec_private_key, kid="enc-key", alg="ES256", use="enc")
    wrong_ops_jwk = _public_jwk(issuer.ec_private_key, kid="sign-only", alg="ES256", key_ops=["sign"])

    for bad_jwks in (
        {"keys": []},
        {"keys": [weak_jwk]},
        {"keys": [oct_jwk]},
        {"keys": [private_ec_jwk]},
        {"keys": [enc_jwk]},
        {"keys": [wrong_ops_jwk]},
        {"keys": [_public_jwk(issuer.ec_private_key, kid="dup", alg="ES256"),
                  _public_jwk(issuer.ec_private_key, kid="dup", alg="ES256")]},
        {"keys": [_public_jwk(issuer.ec_private_key, kid=f"k{i}", alg="ES256") for i in range(MAX_JWKS_KEYS + 1)]},
    ):
        raw = json.dumps(bad_jwks).encode()
        verifier = SupabaseJwtVerifier(TEST_SUPABASE_URL, fetch_jwks=lambda _u, r=raw: r)
        with pytest.raises(VerificationUnavailable):
            verifier.verify(token)


def test_jwks_rejects_oversize_and_invalid_json():
    issuer = JwtTestIssuer()
    token = issuer.mint(uuid4())
    for raw in (b"not json", b" " * (MAX_JWKS_BYTES + 1)):
        verifier = SupabaseJwtVerifier(TEST_SUPABASE_URL, fetch_jwks=lambda _u, r=raw: r)
        with pytest.raises(VerificationUnavailable):
            verifier.verify(token)


def test_http_fetch_jwks_rejects_non_200_timeout_and_oversize(monkeypatch):
    def make_client(handler):
        transport = httpx.MockTransport(handler)
        orig_client = httpx.Client

        def _factory(*args, **kwargs):
            kwargs["transport"] = transport
            return orig_client(*args, **kwargs)

        return _factory

    # Non-200
    monkeypatch.setattr(httpx, "Client", make_client(lambda req: httpx.Response(502, text="bad gateway")))
    with pytest.raises(Exception):
        _http_fetch_jwks("https://example.supabase.co/auth/v1/.well-known/jwks.json")

    # Oversize body
    big_body = b"{" + b" " * (MAX_JWKS_BYTES + 10) + b"}"
    monkeypatch.setattr(httpx, "Client", make_client(lambda req: httpx.Response(200, content=big_body)))
    with pytest.raises(Exception):
        _http_fetch_jwks("https://example.supabase.co/auth/v1/.well-known/jwks.json")

    # Timeout
    def _timeout(_req):
        raise httpx.ReadTimeout("timed out")

    monkeypatch.setattr(httpx, "Client", make_client(_timeout))
    with pytest.raises(Exception):
        _http_fetch_jwks("https://example.supabase.co/auth/v1/.well-known/jwks.json")


def test_unknown_kid_cooldown_and_key_rotation():
    now = [1000.0]
    issuer_v1 = JwtTestIssuer(kid="kid-v1")
    issuer_v2 = JwtTestIssuer(kid="kid-v2")
    active_jwks = [issuer_v1.jwks_bytes()]
    fetch_count = [0]

    def fetch(_url: str) -> bytes:
        fetch_count[0] += 1
        return active_jwks[0]

    verifier = SupabaseJwtVerifier(
        TEST_SUPABASE_URL,
        fetch_jwks=fetch,
        clock=lambda: now[0],
        cache_ttl_seconds=600.0,
        unknown_kid_cooldown_seconds=30.0,
    )

    # Cold cache + unknown kid triggers exactly 1 fetch (not 2)
    with pytest.raises(InvalidToken):
        verifier.verify(issuer_v1.mint(uuid4(), kid="forged-cold"))
    assert fetch_count[0] == 1

    # Valid v1 token hits warm cache (still 1 fetch)
    uid = uuid4()
    assert verifier.verify(issuer_v1.mint(uid)).id == str(uid)
    assert fetch_count[0] == 1

    # 20 distinct forged kids inside cooldown trigger at most 1 forced refresh
    for i in range(20):
        with pytest.raises(InvalidToken):
            verifier.verify(issuer_v1.mint(uuid4(), kid=f"forged-{i}"))
    assert fetch_count[0] == 2

    # Key rotates to v2 during cooldown: still blocked until cooldown expires
    active_jwks[0] = issuer_v2.jwks_bytes()
    with pytest.raises(InvalidToken):
        verifier.verify(issuer_v2.mint(uid))
    assert fetch_count[0] == 2

    # Once cooldown passes, unknown kid triggers refresh and v2 token succeeds
    now[0] += 31.0
    assert verifier.verify(issuer_v2.mint(uid)).id == str(uid)
    assert fetch_count[0] == 3


def test_stale_if_error_grace_and_expiry():
    now = [1000.0]
    issuer = JwtTestIssuer()
    should_fail = [False]
    fetch_count = [0]

    def fetch(_url: str) -> bytes:
        fetch_count[0] += 1
        if should_fail[0]:
            raise RuntimeError("upstream down")
        return issuer.jwks_bytes()

    verifier = SupabaseJwtVerifier(
        TEST_SUPABASE_URL,
        fetch_jwks=fetch,
        clock=lambda: now[0],
        cache_ttl_seconds=600.0,
        stale_ttl_seconds=3600.0,
        refresh_error_backoff_seconds=30.0,
    )
    uid = uuid4()
    token = issuer.mint(uid)

    # Initial warm fetch
    assert verifier.verify(token).id == str(uid)
    assert fetch_count[0] == 1

    # Advance past cache_ttl (600s) while JWKS is down -> 1 failed refresh, serves stale keys
    now[0] += 601.0
    should_fail[0] = True
    assert verifier.verify(token).id == str(uid)
    assert fetch_count[0] == 2

    # Subsequent calls inside error backoff do not hammer upstream
    now[0] += 10.0
    assert verifier.verify(token).id == str(uid)
    assert fetch_count[0] == 2

    # Advance past stale_ttl (3600s from initial fetch) -> fails closed with VerificationUnavailable
    now[0] = 1000.0 + 3601.0
    with pytest.raises(VerificationUnavailable):
        verifier.verify(token)
    assert fetch_count[0] == 3


def test_stale_ttl_zero_fails_closed_immediately_on_refresh_error():
    now = [1000.0]
    issuer = JwtTestIssuer()
    should_fail = [False]

    def fetch(_url: str) -> bytes:
        if should_fail[0]:
            raise RuntimeError("upstream down")
        return issuer.jwks_bytes()

    verifier = SupabaseJwtVerifier(
        TEST_SUPABASE_URL,
        fetch_jwks=fetch,
        clock=lambda: now[0],
        cache_ttl_seconds=600.0,
        stale_ttl_seconds=0.0,
    )
    token = issuer.mint(uuid4())
    verifier.verify(token)

    now[0] += 601.0
    should_fail[0] = True
    with pytest.raises(VerificationUnavailable):
        verifier.verify(token)


def test_cold_cache_single_flight_concurrency():
    issuer = JwtTestIssuer()
    token = issuer.mint(uuid4())
    fetch_count = [0]
    barrier = threading.Barrier(12)

    def slow_fetch(_url: str) -> bytes:
        fetch_count[0] += 1
        time.sleep(0.05)
        return issuer.jwks_bytes()

    verifier = SupabaseJwtVerifier(TEST_SUPABASE_URL, fetch_jwks=slow_fetch)

    def worker():
        barrier.wait()
        return verifier.verify(token).id

    with ThreadPoolExecutor(max_workers=12) as pool:
        results = list(pool.map(lambda _: worker(), range(12)))

    assert len(set(results)) == 1
    assert fetch_count[0] == 1


def test_warm_returns_false_without_raising_on_failure():
    verifier = SupabaseJwtVerifier(TEST_SUPABASE_URL, fetch_jwks=lambda _u: (_ for _ in ()).throw(RuntimeError("down")))
    assert verifier.warm() is False


def test_empty_cache_error_backoff_prevents_threadpool_starvation():
    now = [1000.0]
    issuer = JwtTestIssuer()
    token = issuer.mint(uuid4())
    fetch_count = [0]
    should_fail = [True]

    def fetch(_url: str) -> bytes:
        fetch_count[0] += 1
        if should_fail[0]:
            raise RuntimeError("supabase down")
        return issuer.jwks_bytes()

    verifier = SupabaseJwtVerifier(
        TEST_SUPABASE_URL,
        fetch_jwks=fetch,
        clock=lambda: now[0],
        cache_ttl_seconds=600.0,
        stale_ttl_seconds=3600.0,
        refresh_error_backoff_seconds=30.0,
    )

    # Cold cache: 5 failing requests inside the backoff window trigger only 1 fetch.
    for _ in range(5):
        with pytest.raises(VerificationUnavailable):
            verifier.verify(token)
    assert fetch_count[0] == 1

    # After backoff elapses, verifier retries and recovers cleanly.
    now[0] += 31.0
    should_fail[0] = False
    assert verifier.verify(token).id

    # After stale_ttl expires while upstream is down again, 5 requests also trigger only 1 fetch.
    should_fail[0] = True
    now[0] += 3601.0
    for _ in range(5):
        with pytest.raises(VerificationUnavailable):
            verifier.verify(token)
    assert fetch_count[0] == 3


def test_fast_path_is_not_blocked_by_concurrent_unknown_kid_refresh():
    issuer = JwtTestIssuer()
    valid_token = issuer.mint(uuid4())
    forged_kid_token = issuer.mint(uuid4(), kid="unknown-slow-kid")
    fetch_started = threading.Event()
    release_fetch = threading.Event()
    calls = [0]

    def fetch(_url: str) -> bytes:
        calls[0] += 1
        if calls[0] == 2:
            fetch_started.set()
            release_fetch.wait(timeout=5.0)
        return issuer.jwks_bytes()

    verifier = SupabaseJwtVerifier(TEST_SUPABASE_URL, fetch_jwks=fetch)
    # Warm cache with valid key.
    assert verifier.verify(valid_token).id
    assert calls[0] == 1

    # Start a slow unknown-kid refresh in a background thread.
    unknown_exc: list[Exception] = []

    def run_unknown():
        try:
            verifier.verify(forged_kid_token)
        except Exception as exc:
            unknown_exc.append(exc)

    t = threading.Thread(target=run_unknown)
    t.start()
    assert fetch_started.wait(timeout=2.0)

    # While the slow unknown-kid refresh is blocked in network I/O, valid cached
    # verification must complete immediately without waiting on `_refresh_lock`.
    started = time.monotonic()
    assert verifier.verify(valid_token).id
    elapsed = time.monotonic() - started
    assert elapsed < 0.25

    release_fetch.set()
    t.join(timeout=2.0)
    assert len(unknown_exc) == 1 and isinstance(unknown_exc[0], InvalidToken)


def test_http_fetch_jwks_enforces_total_deadline_on_slow_drip(monkeypatch):
    class _SlowStream(httpx.SyncByteStream):
        def __iter__(self):
            yield b'{"keys":'
            yield b"[]}"

    tick = [0.0]

    def fake_monotonic() -> float:
        tick[0] += 2.0
        return tick[0]

    orig_client = httpx.Client
    transport = httpx.MockTransport(lambda _req: httpx.Response(200, stream=_SlowStream()))

    def _factory(*args, **kwargs):
        kwargs["transport"] = transport
        return orig_client(*args, **kwargs)

    monkeypatch.setattr(httpx, "Client", _factory)
    monkeypatch.setattr("supabase_jwt.time.monotonic", fake_monotonic)
    with pytest.raises(Exception, match="total timeout"):
        _http_fetch_jwks("https://example.supabase.co/auth/v1/.well-known/jwks.json")


def test_http_fetch_jwks_enforces_end_to_end_deadline_without_chunks(monkeypatch):
    """Total deadline must fire even when headers stall and zero body chunks arrive."""
    release = threading.Event()

    def _stalled_headers(_req):
        release.wait(timeout=2.0)
        return httpx.Response(200, content=b'{"keys":[]}')

    orig_client = httpx.Client
    transport = httpx.MockTransport(_stalled_headers)

    def _factory(*args, **kwargs):
        kwargs["transport"] = transport
        return orig_client(*args, **kwargs)

    monkeypatch.setattr(httpx, "Client", _factory)
    started = time.monotonic()
    try:
        with pytest.raises(Exception, match="total timeout"):
            _http_fetch_jwks(
                "https://example.supabase.co/auth/v1/.well-known/jwks.json",
                total_timeout=0.15,
            )
    finally:
        release.set()
    elapsed = time.monotonic() - started
    assert elapsed < 0.75


def test_stale_cache_expiration_rechecked_after_failed_refresh():
    """A refresh started at 3599s that fails at 3601s must NOT return the expired stale key."""
    now = [1000.0]
    issuer = JwtTestIssuer()
    uid = uuid4()
    token = issuer.mint(uid)
    calls = [0]

    def fetch(_url: str) -> bytes:
        calls[0] += 1
        if calls[0] == 1:
            return issuer.jwks_bytes()
        # Simulate slow failing network call crossing the 3600s stale boundary.
        now[0] += 2.0
        raise RuntimeError("upstream timeout")

    verifier = SupabaseJwtVerifier(
        TEST_SUPABASE_URL,
        fetch_jwks=fetch,
        clock=lambda: now[0],
        cache_ttl_seconds=600.0,
        stale_ttl_seconds=3600.0,
        refresh_error_backoff_seconds=30.0,
    )

    assert verifier.verify(token).id == str(uid)
    assert calls[0] == 1

    # Start refresh at 3599s (within 3600s stale_ttl); fetch advances clock to 3601s and fails.
    now[0] = 1000.0 + 3599.0
    with pytest.raises(VerificationUnavailable):
        verifier.verify(token)
    assert calls[0] == 2

    # Subsequent call inside error backoff immediately fails closed without refetching.
    with pytest.raises(VerificationUnavailable):
        verifier.verify(token)
    assert calls[0] == 2


def test_oauth_client_id_tokens_rejected_by_default_and_allowlistable():
    issuer = JwtTestIssuer()
    uid = uuid4()

    first_party = issuer.mint(uid)
    first_party_null = issuer.mint(uid, extra_claims={"client_id": None})
    oauth_a = issuer.mint(uid, extra_claims={"client_id": "oauth-client-a"})
    oauth_b = issuer.mint(uid, extra_claims={"client_id": "oauth-client-b"})
    oauth_empty = issuer.mint(uid, extra_claims={"client_id": ""})
    oauth_non_str = issuer.mint(uid, extra_claims={"client_id": 123})

    default_verifier = issuer.verifier()
    assert default_verifier.verify(first_party).id == str(uid)
    assert default_verifier.verify(first_party_null).id == str(uid)
    for tok in (oauth_a, oauth_b, oauth_empty, oauth_non_str):
        with pytest.raises(InvalidToken):
            default_verifier.verify(tok)

    allowlisted = issuer.verifier(allowed_oauth_client_ids=("oauth-client-a",))
    assert allowlisted.verify(first_party).id == str(uid)
    assert allowlisted.verify(oauth_a).id == str(uid)
    for tok in (oauth_b, oauth_empty, oauth_non_str):
        with pytest.raises(InvalidToken):
            allowlisted.verify(tok)

    with pytest.raises(RuntimeError):
        SupabaseJwtVerifier(TEST_SUPABASE_URL, allowed_oauth_client_ids=("",))
    with pytest.raises(RuntimeError):
        SupabaseJwtVerifier(TEST_SUPABASE_URL, allowed_oauth_client_ids=("dup", "dup"))


def test_no_sensitive_mutating_route_uses_local_current_user():
    """Structural guardrail: no mutating sensitive route may drift onto local `current_user`."""
    from fastapi.routing import APIRoute

    from arcade import routes as arcade_routes
    from chefs import routes as chefs_routes
    from coach import routes as coach_routes
    from commons_account import routes as account_routes
    from fridge import routes as fridge_routes
    from spotify import routes as spotify_routes

    def _has_dep(dependant, target) -> bool:
        if dependant.call is target:
            return True
        return any(_has_dep(child, target) for child in dependant.dependencies)

    def _iter_api_routes(routes, prefix: str = ""):
        for route in routes:
            if isinstance(route, APIRoute):
                yield prefix + route.path, route
            elif hasattr(route, "original_router"):
                sub_prefix = getattr(getattr(route, "include_context", None), "prefix", "")
                yield from _iter_api_routes(route.original_router.routes, prefix + sub_prefix)

    app = routed_app(
        (account_routes.router, "/account"),
        (arcade_routes.router, "/arcade"),
        (chefs_routes.router, "/chefs"),
        (coach_routes.router, "/coach"),
        (fridge_routes.router, "/fridge"),
        (spotify_routes.router, "/spotify"),
    )

    sensitive_segments = (
        "/admin",
        "/grants",
        "/revoke",
        "/approve",
        "/deny",
        "/linked-accounts",
        "/connections",
        "/onboard",
        "/token",
        "/package",
        "/web-shares",
        "/ephemeral-cache",
    )
    mutating_methods = {"POST", "PUT", "PATCH", "DELETE"}

    violations: list[tuple[str, str]] = []
    for path, route in _iter_api_routes(app.routes):
        if not any(seg in path for seg in sensitive_segments):
            continue
        if not (route.methods & mutating_methods):
            continue
        local = _has_dep(route.dependant, current_user) or _has_dep(route.dependant, fridge_routes.library_reader)
        if local and not _has_dep(route.dependant, current_user_live):
            for method in sorted(route.methods & mutating_methods):
                violations.append((method, path))

    assert not violations, f"Sensitive mutating routes must use current_user_live: {violations}"


def test_require_live_user_fails_closed_on_session_user_in_shared_helpers():
    """Shared credential, device, grant, and admin helpers reject SessionUser at runtime."""
    import asyncio
    from fastapi import Response
    from arcade import bo1_fridge, mw2_fridge, routes as arcade_routes
    from coach import devices as coach_devices
    from commons_account import routes as account_routes
    from fridge import routes as fridge_routes

    local_user = SessionUser(
        id=str(uuid4()),
        email="user@example.test",
        user_metadata={"email_verified": True},
        app_metadata={"commons_admin": True},
        is_anonymous=False,
        session_id="sess-1",
        expires_at=int(time.time()) + 3600,
    )
    fake_req = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace()))

    for fn in (
        lambda: require_live_user(local_user),
        lambda: require_live_user(local_user, allow_test_accounts=True),
        lambda: require_live_user(None),
        lambda: require_live_user(None, allow_test_accounts=True),
        lambda: account_routes.espn_connect(fake_req, local_user, swid_proven=True),
        lambda: coach_devices.decide(fake_req, uuid4(), local_user, "approved"),
        lambda: coach_devices.revoke(uuid4(), fake_req, user=local_user),
        lambda: fridge_routes.approve(uuid4(), user=local_user, fridge=SimpleNamespace()),
        lambda: fridge_routes.deny(uuid4(), user=local_user, fridge=SimpleNamespace()),
        lambda: fridge_routes.revoke(uuid4(), user=local_user, fridge=SimpleNamespace()),
        lambda: asyncio.run(fridge_routes.create_library_grant(uuid4(), fake_req, user=local_user, fridge=SimpleNamespace())),
        lambda: fridge_routes.delete_library_grant(uuid4(), uuid4(), fake_req, user=local_user, fridge=SimpleNamespace()),
        lambda: arcade_routes.create_web_profile_token("halo-ce", user=local_user, state=SimpleNamespace()),
        lambda: arcade_routes.openbf_preload_link(Response(), fake_req, user=local_user, bundle=SimpleNamespace()),
        lambda: asyncio.run(bo1_fridge.bo1_fridge_mint_token(Response(), user=local_user)),
        lambda: asyncio.run(mw2_fridge.mw2_fridge_mint_token(Response(), user=local_user)),
    ):
        with pytest.raises(Exception) as exc:
            fn()
        assert getattr(exc.value, "status_code", None) == 403


def test_revoked_session_rejected_across_sensitive_routes():
    """A valid ES256 JWT whose GoTrue session was revoked is rejected (401) across live-auth routes."""
    from arcade import routes as arcade_routes
    from coach import routes as coach_routes
    from commons_account import routes as account_routes
    from fridge import routes as fridge_routes
    from spotify import routes as spotify_routes

    issuer = JwtTestIssuer()
    uid = uuid4()
    headers = issuer.auth_header(uid)
    live_checks = [0]

    def revoked_get_user(_token):
        live_checks[0] += 1
        raise AuthApiError("session not found", 401, None)

    app = routed_app(
        (account_routes.router, "/account"),
        (arcade_routes.router, "/arcade"),
        (coach_routes.router, "/coach"),
        (fridge_routes.router, "/fridge"),
        (spotify_routes.router, "/spotify"),
    )
    app.state.supabase_jwt = issuer.verifier()
    app.state.mcp_supabase = SimpleNamespace(auth=SimpleNamespace(get_user=revoked_get_user))

    client = TestClient(app)
    rid = str(uuid4())
    gid = str(uuid4())

    cases = [
        ("DELETE", f"/account/connections/{rid}", None),
        ("POST", "/account/linked-accounts/beli", {"login": "sam@example.test", "password": "secret"}),
        ("POST", "/account/linked-accounts/spotify", {}),
        ("DELETE", "/account/linked-accounts/spotify", None),
        ("POST", f"/coach/devices/enrollments/{rid}/approve", None),
        ("POST", f"/coach/devices/{rid}/revoke", None),
        (
            "POST",
            "/coach/admin/maps/publish-github",
            {"tag": "coach-valorant-maps-v1", "asset_name": "bind.tar.gz", "sha256": "a" * 64, "dry_run": True},
        ),
        ("POST", f"/fridge/enrollments/{rid}/approve", None),
        ("POST", f"/fridge/nodes/{rid}/revoke", None),
        ("POST", f"/fridge/library/{rid}/grants", {"grantee": "friend@example.test"}),
        ("DELETE", f"/fridge/library/{rid}/grants/{gid}", None),
        ("POST", "/fridge/grants/person", {"grantee": "friend@example.test"}),
        ("POST", "/fridge/grants/search", {"username": "friend"}),
        ("PUT", "/fridge/grants", {"grantee_user_id": gid, "shared": True, "library_ids": [rid]}),
        ("POST", "/arcade/bo1/fridge/token", None),
        ("POST", "/arcade/mw2/fridge/token", None),
        ("POST", "/arcade/openbf/preload", None),
        ("POST", "/arcade/web-profiles/halo-ce/token", None),
        ("POST", "/arcade/package/prune", None),
    ]
    for method, path, body in cases:
        before = live_checks[0]
        resp = client.request(method, path, headers=headers, json=body)
        assert resp.status_code == 401, (method, path, resp.status_code, resp.text)
        assert live_checks[0] == before + 1, (method, path)


def test_sensitive_routes_are_wired_to_current_user_live():
    """Pin that revocation, credential, device, grant, and verified-admin routes stay on live auth."""
    from fastapi.routing import APIRoute

    from arcade import routes as arcade_routes
    from cli_auth import routes as cli_routes
    from coach import routes as coach_routes
    from commons_account import routes as account_routes
    from fridge import routes as fridge_routes
    from spotify import routes as spotify_routes

    def _has_dep(dependant, target) -> bool:
        if dependant.call is target:
            return True
        return any(_has_dep(child, target) for child in dependant.dependencies)

    app = routed_app(
        (account_routes.router, "/account"),
        (cli_routes.router, "/cli"),
        (arcade_routes.router, "/arcade"),
        (coach_routes.router, "/coach"),
        (fridge_routes.router, "/fridge"),
        (spotify_routes.router, "/spotify"),
    )

    def _iter_api_routes(routes, prefix: str = ""):
        for route in routes:
            if isinstance(route, APIRoute):
                yield prefix + route.path, route
            elif hasattr(route, "original_router"):
                sub_prefix = getattr(getattr(route, "include_context", None), "prefix", "")
                yield from _iter_api_routes(route.original_router.routes, prefix + sub_prefix)

    live_routes: set[tuple[str, str]] = set()
    arcade_live_routes: set[tuple[str, str]] = set()
    for path, route in _iter_api_routes(app.routes):
        if _has_dep(route.dependant, current_user_live):
            for method in route.methods:
                live_routes.add((method, path))
        if _has_dep(route.dependant, current_user_live_arcade):
            for method in route.methods:
                arcade_live_routes.add((method, path))

    expected_live_routes = {
        ("GET", "/cli/auth/challenge"),
        ("POST", "/cli/auth/approve"),
        ("POST", "/cli/auth/deny"),
        ("GET", "/cli/auth/whoami"),
        ("GET", "/cli/tokens"),
        ("POST", "/cli/tokens/{token_id}/revoke"),
        # Commons account: session revocation & third-party credential writes/deletes
        ("DELETE", "/account/connections/{connection_id}"),
        ("POST", "/account/linked-accounts/beli"),
        ("POST", "/account/linked-accounts/resy"),
        ("POST", "/account/linked-accounts/espn"),
        ("POST", "/account/linked-accounts/espn/cookies"),
        ("POST", "/account/linked-accounts/partiful/code"),
        ("POST", "/account/linked-accounts/partiful"),
        ("POST", "/account/linked-accounts/espn/token"),
        ("POST", "/account/linked-accounts/spotify"),
        ("DELETE", "/account/linked-accounts/spotify"),
        # Coach device approval/denial/revocation & verified-admin map publish
        ("POST", "/coach/devices/enrollments/{enrollment_id}/approve"),
        ("POST", "/coach/devices/enrollments/{enrollment_id}/deny"),
        ("POST", "/coach/devices/{device_id}/revoke"),
        ("POST", "/coach/admin/maps/publish-github"),
        # Fridge node approval/denial/revocation & library grants
        ("POST", "/fridge/enrollments/{enrollment_id}/approve"),
        ("POST", "/fridge/enrollments/{enrollment_id}/deny"),
        ("POST", "/fridge/nodes/{node_id}/revoke"),
        ("POST", "/fridge/library/{library_id}/grants"),
        ("DELETE", "/fridge/library/{library_id}/grants/{grant_id}"),
        ("POST", "/fridge/grants/person"),
        ("POST", "/fridge/grants/search"),
        ("PUT", "/fridge/grants"),
        # Arcade verified-admin package/share/cache routes & vault mutations
        ("POST", "/arcade/package"),
        ("GET", "/arcade/package/versions"),
        ("POST", "/arcade/package/activate"),
        ("POST", "/arcade/package/github"),
        ("POST", "/arcade/package/prune"),
        ("POST", "/arcade/web-shares"),
        ("GET", "/arcade/web-shares"),
        ("GET", "/arcade/telemetry/load"),
        ("DELETE", "/arcade/web-shares/{share_id}"),
        ("DELETE", "/arcade/vault/devices/{device_id}"),
        ("POST", "/arcade/vault/devices"),
        ("DELETE", "/arcade/vault/games/{game_id}/rom"),
        ("GET", "/arcade/ephemeral-cache"),
        ("POST", "/arcade/ephemeral-cache/sweep"),
        ("POST", "/arcade/web-shares/{code}/profile-token"),
    }
    assert live_routes == expected_live_routes
    # Narrow allowlist: only these four Arcade token-minting routes accept live-verified test accounts.
    assert arcade_live_routes == {
        ("POST", "/arcade/bo1/fridge/token"),
        ("POST", "/arcade/mw2/fridge/token"),
        ("POST", "/arcade/openbf/preload"),
        ("POST", "/arcade/web-profiles/{game_id}/token"),
    }

    signed_in_routes = {(method, path) for path, route in _iter_api_routes(app.routes)
                        if _has_dep(route.dependant, current_user) for method in route.methods}
    assert {("POST", "/arcade/perf-ticket"), ("POST", "/arcade/telemetry/load")} <= signed_in_routes


def test_arcade_test_account_bypass_stays_confined_to_expected_modules():
    """Whole-app guardrail: no other backend module may reference the Arcade test-account bypass."""
    expected = {
        "arcade/bo1_fridge.py",
        "arcade/mw2_fridge.py",
        "arcade/routes.py",
        "commons_account/routes.py",
    }
    for symbol in ("current_user_live_arcade", "allow_test_accounts"):
        modules = {module for module, _tree in production_modules(symbol)}
        assert modules == expected, (
            f"{symbol} must appear only in {sorted(expected)}, found {sorted(modules)}"
        )


def test_apps_portal_sign_ins_stay_confined_to_library_reads():
    """Whole-app guardrail: accepting an OAuth client's token needs the Apps caller check first."""
    for symbol, expected in {
        "any_oauth_client": {"commons_account/routes.py", "session_auth.py", "supabase_jwt.py"},
        "verified_apps_user": {"commons_account/routes.py", "fridge/routes.py"},
        "library_reader": {"fridge/routes.py"},
    }.items():
        assert {module for module, _tree in production_modules(symbol)} == expected, symbol


# ---------------------------------------------------------------------------
# FastAPI route-level integration: current_user & current_user_live
# ---------------------------------------------------------------------------

def _make_auth_app(verifier, get_user_fn):
    app = FastAPI()
    if verifier is not None:
        app.state.supabase_jwt = verifier
    app.state.mcp_supabase = SimpleNamespace(auth=SimpleNamespace(get_user=get_user_fn))

    @app.get("/local")
    def local_route(user=Depends(current_user)):
        return {"id": user.id, "email": user.email}

    @app.get("/live")
    def live_route(user=Depends(current_user_live)):
        return {"id": str(user.id), "email_confirmed_at": getattr(user, "email_confirmed_at", None)}

    return TestClient(app)


def test_current_user_verifies_locally_without_calling_get_user():
    issuer = JwtTestIssuer()
    uid = uuid4()
    get_user_calls = [0]

    def forbidden_get_user(_token):
        get_user_calls[0] += 1
        raise AssertionError("auth.get_user must not be called on local routes")

    client = _make_auth_app(issuer.verifier(), forbidden_get_user)

    assert client.get("/local").status_code == 401
    bad = client.get("/local", headers={"Authorization": "Bearer not-a-jwt"})
    assert bad.status_code == 401
    assert bad.json()["detail"] == SESSION_EXPIRED

    anon = client.get("/local", headers=issuer.auth_header(uid, is_anonymous=True))
    assert anon.status_code == 403

    ok = client.get("/local", headers=issuer.auth_header(uid, email="sam@example.test"))
    assert ok.status_code == 200
    assert ok.json() == {"id": str(uid), "email": "sam@example.test"}
    assert get_user_calls[0] == 0


def test_missing_verifier_or_unavailable_jwks_returns_503():
    issuer = JwtTestIssuer()
    uid = uuid4()
    headers = issuer.auth_header(uid)

    # Missing app.state.supabase_jwt -> 503 (never falls back to get_user)
    client_missing = _make_auth_app(None, lambda _t: SimpleNamespace(user=SimpleNamespace(id=str(uid))))
    resp = client_missing.get("/local", headers=headers)
    assert resp.status_code == 503
    assert resp.json()["detail"] == AUTH_UNAVAILABLE

    # Unreachable JWKS -> 503
    broken_verifier = SupabaseJwtVerifier(
        TEST_SUPABASE_URL, fetch_jwks=lambda _u: (_ for _ in ()).throw(RuntimeError("down"))
    )
    client_down = _make_auth_app(broken_verifier, lambda _t: SimpleNamespace(user=SimpleNamespace(id=str(uid))))
    resp_down = client_down.get("/local", headers=headers)
    assert resp_down.status_code == 503
    assert resp_down.json()["detail"] == AUTH_UNAVAILABLE


def test_current_user_live_prefilters_locally_and_checks_live_session():
    issuer = JwtTestIssuer()
    uid = uuid4()
    other_uid = uuid4()
    calls = [0]
    mode = ["ok"]

    def fake_get_user(_token):
        calls[0] += 1
        if mode[0] == "ok":
            return SimpleNamespace(
                user=SimpleNamespace(id=str(uid), email_confirmed_at="2026-01-01T00:00:00Z", is_anonymous=False)
            )
        if mode[0] == "revoked":
            raise AuthApiError("session not found", 401, None)
        if mode[0] == "mismatch":
            return SimpleNamespace(user=SimpleNamespace(id=str(other_uid), is_anonymous=False))
        if mode[0] == "anon":
            return SimpleNamespace(user=SimpleNamespace(id=str(uid), is_anonymous=True))
        raise RuntimeError("supabase unreachable")

    client = _make_auth_app(issuer.verifier(), fake_get_user)

    # Junk token rejected locally without ever calling Supabase Auth
    assert client.get("/live", headers={"Authorization": "Bearer junk"}).status_code == 401
    assert calls[0] == 0

    headers = issuer.auth_header(uid)
    ok = client.get("/live", headers=headers)
    assert ok.status_code == 200
    assert ok.json() == {"id": str(uid), "email_confirmed_at": "2026-01-01T00:00:00Z"}
    assert calls[0] == 1

    mode[0] = "revoked"
    assert client.get("/live", headers=headers).status_code == 401

    mode[0] = "mismatch"
    assert client.get("/live", headers=headers).status_code == 401

    mode[0] = "anon"
    assert client.get("/live", headers=headers).status_code == 403

    mode[0] = "error"
    assert client.get("/live", headers=headers).status_code == 503


def test_admin_guards_fail_closed_on_session_user():
    session_user = SessionUser(
        id=str(uuid4()),
        email="admin@example.test",
        user_metadata={"email_verified": True},
        app_metadata={"commons_admin": True},
        is_anonymous=False,
        session_id="sess-1",
        expires_at=int(time.time()) + 3600,
    )
    fake_request = SimpleNamespace(
        app=SimpleNamespace(
            state=SimpleNamespace(
                mcp_supabase=SimpleNamespace(rpc=lambda *_a, **_k: SimpleNamespace(execute=lambda: SimpleNamespace(data="admin"))),
                coach_supabase=SimpleNamespace(rpc=lambda *_a, **_k: SimpleNamespace(execute=lambda: SimpleNamespace(data="admin"))),
            )
        )
    )
    with pytest.raises(Exception) as exc1:
        require_package_admin(fake_request, user=session_user)  # type: ignore[arg-type]
    assert getattr(exc1.value, "status_code", None) == 403

    with pytest.raises(Exception) as exc2:
        _require_verified_admin(fake_request, session_user)  # type: ignore[arg-type]
    assert getattr(exc2.value, "status_code", None) == 403
