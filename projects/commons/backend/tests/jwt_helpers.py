"""Shared helpers for minting real ES256/RS256 Supabase access JWTs in tests."""
from __future__ import annotations

from collections.abc import Callable
import json
import time
from typing import Any
from uuid import UUID

from cryptography.hazmat.primitives.asymmetric import ec, rsa
import jwt

from supabase_jwt import InvalidToken, SessionUser, SupabaseJwtVerifier

TEST_SUPABASE_URL = "https://example.supabase.co"
TEST_ISSUER = f"{TEST_SUPABASE_URL}/auth/v1"


def _public_jwk(private_key, *, kid: str, alg: str, use: str = "sig", key_ops: list[str] | None = None) -> dict[str, Any]:
    alg_obj = jwt.algorithms.get_default_algorithms()[alg]
    jwk = json.loads(alg_obj.to_jwk(private_key.public_key()))
    jwk["kid"] = kid
    jwk["alg"] = alg
    if use is not None:
        jwk["use"] = use
    if key_ops is not None:
        jwk["key_ops"] = key_ops
    return jwk


class JwtTestIssuer:
    """In-memory ES256/RS256 Supabase JWT issuer and matching SupabaseJwtVerifier."""

    def __init__(self, supabase_url: str = TEST_SUPABASE_URL, *, kid: str = "test-es256-key-1") -> None:
        self.supabase_url = supabase_url.rstrip("/")
        self.issuer = f"{self.supabase_url}/auth/v1"
        self.kid = kid
        self.ec_private_key = ec.generate_private_key(ec.SECP256R1())
        self._rsa_private_key: rsa.RSAPrivateKey | None = None
        self.rsa_kid = "test-rsa-key-1"

    @property
    def rsa_private_key(self) -> rsa.RSAPrivateKey:
        if self._rsa_private_key is None:
            self._rsa_private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        return self._rsa_private_key

    def jwks_dict(self, *, include_rsa: bool = False) -> dict[str, Any]:
        keys = [_public_jwk(self.ec_private_key, kid=self.kid, alg="ES256", key_ops=["verify"])]
        if include_rsa:
            keys.append(_public_jwk(self.rsa_private_key, kid=self.rsa_kid, alg="RS256", key_ops=["verify"]))
        return {"keys": keys}

    def jwks_bytes(self, *, include_rsa: bool = False) -> bytes:
        return json.dumps(self.jwks_dict(include_rsa=include_rsa)).encode("utf-8")

    def verifier(self, *, include_rsa: bool = False, **kwargs: Any) -> SupabaseJwtVerifier:
        payload = self.jwks_bytes(include_rsa=include_rsa)
        kwargs.setdefault("fetch_jwks", lambda _url: payload)
        return SupabaseJwtVerifier(self.supabase_url, **kwargs)

    def mint(
        self,
        sub: str | UUID,
        *,
        email: str | None = "sam@example.test",
        is_anonymous: bool = False,
        user_metadata: dict[str, Any] | None = None,
        app_metadata: dict[str, Any] | None = None,
        session_id: str | None = "session-1",
        role: str = "authenticated",
        aud: Any = "authenticated",
        iss: str | None = None,
        iat: int | None = None,
        exp: int | None = None,
        nbf: int | None = None,
        alg: str = "ES256",
        kid: str | None = None,
        key: Any = None,
        headers: dict[str, Any] | None = None,
        omit_claims: set[str] | None = None,
        extra_claims: dict[str, Any] | None = None,
    ) -> str:
        now = int(time.time())
        issued_at = now if iat is None else iat
        expires_at = issued_at + 3600 if exp is None else exp
        claims: dict[str, Any] = {
            "iss": self.issuer if iss is None else iss,
            "sub": str(sub),
            "aud": aud,
            "exp": expires_at,
            "iat": issued_at,
            "role": role,
            "is_anonymous": is_anonymous,
            "user_metadata": {} if user_metadata is None else user_metadata,
            "app_metadata": {} if app_metadata is None else app_metadata,
        }
        if email is not None:
            claims["email"] = email
        if session_id is not None:
            claims["session_id"] = session_id
        if nbf is not None:
            claims["nbf"] = nbf
        if extra_claims:
            claims.update(extra_claims)
        for name in omit_claims or ():
            claims.pop(name, None)

        signing_key = key
        if signing_key is None:
            signing_key = self.rsa_private_key if alg == "RS256" else self.ec_private_key
        key_id = kid if kid is not None else (self.rsa_kid if alg == "RS256" else self.kid)

        jwt_headers: dict[str, Any] = {"typ": "JWT", "kid": key_id}
        if headers:
            jwt_headers.update(headers)
            for k, v in list(jwt_headers.items()):
                if v is None:
                    jwt_headers.pop(k)

        return jwt.encode(claims, signing_key, algorithm=alg, headers=jwt_headers)

    def auth_header(self, sub: str | UUID, **kwargs: Any) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.mint(sub, **kwargs)}"}


class NamedTokenVerifier:
    """A `supabase_jwt` for tests that name their tokens instead of minting them.

    `lookup` maps a token to the user's fields, or None for a token to refuse.
    """

    def __init__(self, lookup: Callable[[str], dict[str, Any] | None]) -> None:
        self._lookup = lookup

    def verify(self, token: str) -> SessionUser:
        info = self._lookup(token)
        if info is None:
            raise InvalidToken("Unknown test token")
        return SessionUser(
            id=info["id"], email=info.get("email"), user_metadata=info.get("user_metadata", {}),
            app_metadata={}, is_anonymous=info.get("is_anonymous", False), session_id=None,
            expires_at=int(time.time()) + 3600,
        )
