"""The one place FastAPI routes check a Supabase session token.

Local check (`local_user`): verifies the signed JWT against cached public keys, so
an ordinary request never waits on Supabase Auth. A signed-out or deleted user's
token keeps working until it expires (one hour by default). Use it for a person's
own data and for roles, which are read from the database on every request.

Live check (`live_user`, `confirm_live`): asks Supabase Auth. Use it where a revoked
session must stop at once, or where the caller's email must be confirmed:
`email_confirmed_at` is not in the JWT.

Both answer 401 only when the token itself was refused and 503 when it could not be
checked, so an outage never reads as "signed out".
"""
from __future__ import annotations

from typing import Any

from fastapi import HTTPException, Request
from gotrue.errors import AuthError

from supabase_jwt import InvalidToken, SessionUser, VerificationUnavailable

SESSION_EXPIRED = 'Your session expired. Please sign in again.'
AUTH_UNAVAILABLE = 'Sign-in verification is temporarily unavailable.'
# Any other status from Supabase Auth (429, 5xx) says nothing about the token.
_REFUSED_STATUSES = frozenset({400, 401, 403, 404})


def verify_local(state: Any, token: str, *, any_oauth_client: bool = False) -> SessionUser:
    """Raise InvalidToken or VerificationUnavailable; never falls back to a live check."""
    verifier = getattr(state, 'supabase_jwt', None)
    if verifier is None:
        raise VerificationUnavailable('Local sign-in verification is not configured.')
    return verifier.verify(token, any_oauth_client=True) if any_oauth_client else verifier.verify(token)


def verify_live(client: Any, token: str) -> Any:
    """Raise InvalidToken or VerificationUnavailable; otherwise return the live Auth user."""
    try:
        response = client.auth.get_user(token)
    except AuthError as error:
        if getattr(error, 'status', None) in _REFUSED_STATUSES:
            raise InvalidToken('Supabase Auth refused the token') from error
        raise VerificationUnavailable('Supabase Auth could not check the token') from error
    except Exception as error:
        raise VerificationUnavailable('Supabase Auth could not check the token') from error
    user = response.user if response else None
    if not user:
        raise InvalidToken('Supabase Auth returned no user')
    return user


def _as_http(error: Exception, expired: str, headers: dict[str, str] | None = None) -> HTTPException:
    if isinstance(error, InvalidToken):
        return HTTPException(401, expired, headers=headers)
    return HTTPException(503, AUTH_UNAVAILABLE, headers=headers)


def local_user(request: Request, token: str, *, expired: str = SESSION_EXPIRED,
               any_oauth_client: bool = False) -> SessionUser:
    try:
        return verify_local(request.app.state, token, any_oauth_client=any_oauth_client)
    except (InvalidToken, VerificationUnavailable) as error:
        raise _as_http(error, expired) from error


def live_user(client: Any, token: str, *, expired: str = SESSION_EXPIRED,
              headers: dict[str, str] | None = None) -> Any:
    try:
        return verify_live(client, token)
    except (InvalidToken, VerificationUnavailable) as error:
        raise _as_http(error, expired, headers) from error


def confirm_live(client: Any, token: str, user_id: str, *, expired: str = SESSION_EXPIRED) -> Any:
    """The live user behind an already locally verified token."""
    user = live_user(client, token, expired=expired)
    if str(user.id).lower() != user_id.lower():
        raise HTTPException(401, expired)
    return user
