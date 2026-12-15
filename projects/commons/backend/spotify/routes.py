"""FastAPI routes for the Spotify listening tracker. Mounted at /spotify.

Endpoints:
  GET    /spotify/onboard           start OAuth: returns the Spotify
                                    authorize URL to send the user to
  GET    /spotify/onboard/callback  Spotify redirects here; exchanges the
                                    code, stores the account, and returns
                                    the personal token ONCE
  GET    /spotify/me                check a token / describe the account
  GET    /spotify/stats/top-tracks  top tracks from the newest snapshot
  GET    /spotify/stats/top-artists top artists from the newest snapshot
  GET    /spotify/stats/top-podcasts top shows from the play log
  GET    /spotify/stats/summary     play/minute totals over a window
  DELETE /spotify/account           delete the caller's account (+ rows)

Onboarding is the standard authorization-code flow against the shared
Spotify app (client id/secret in the backend env; see spotify_client).
Starting it requires a signed-in Commons user (their Supabase session
as the bearer); the OAuth state carries that user to the callback, and
the account is stored as theirs. The callback's response is the only
place the personal token ("ccs_...") ever appears. Without Spotify
credentials onboarding returns 503, unless SPOTIFY_USE_MOCK=1 selects
the fixture client (tests and local development).

Auth: Authorization: Bearer <personal token> (from the onboard
callback). Every request resolves the token to exactly one account and
only ever touches that account's rows. Token resolution reads through
the uncached app.state.spotify_supabase client, so a deleted account's
token stops working on the next request (docs/security.md).
"""

from __future__ import annotations

import logging
import os
import time

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import JSONResponse, RedirectResponse, Response
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from starlette.routing import NoMatchFound

from connector_auth import OAuthStateStore
from . import accounts, logic
from .accounts import AccountError
from commons_account.routes import current_user

from .spotify_client import SpotifyError, get_client

logger = logging.getLogger(__name__)

router = APIRouter()
_bearer = HTTPBearer(auto_error=False)

# --- onboarding rate limit + OAuth state: 10 starts per IP per hour --------
_ONBOARD_ATTEMPTS: dict[str, list[float]] = {}
_ONBOARD_LIMIT = 10
_ONBOARD_WINDOW_S = 3600
_OAUTH_TTL = 600
_OAUTH_STATES = OAuthStateStore(ttl_seconds=_OAUTH_TTL)


def _oauth_cookie(state: str) -> str:
    return f"__Host-spotify-oauth-{state}"


def _account_return_url(status: str) -> str:
    base = (os.environ.get("SITE_URL") or "https://cozycommons.dev").strip().rstrip("/")
    return f"{base}/account?spotify={status}#spotify"


def start_oauth(
    request: Request, owner_user_id: str, *, label: str = "", return_to: str = "json"
) -> JSONResponse:
    try:
        client = get_client()
    except SpotifyError:
        raise HTTPException(status_code=503, detail="Spotify is not configured")
    state, nonce = _OAUTH_STATES.issue(owner_user_id, label=label, return_to=return_to)
    response = JSONResponse(
        {"authorize_url": client.authorize_url(_redirect_uri(request), state)},
        headers={"Cache-Control": "private, no-store"},
    )
    response.set_cookie(
        _oauth_cookie(state), nonce, max_age=_OAUTH_TTL, secure=True, httponly=True, samesite="lax"
    )
    return response


def _onboard_rate_check(ip: str) -> None:
    now = time.time()
    attempts = [t for t in _ONBOARD_ATTEMPTS.get(ip, []) if now - t < _ONBOARD_WINDOW_S]
    if len(attempts) >= _ONBOARD_LIMIT:
        raise HTTPException(
            status_code=429, detail="too many onboarding attempts; try again later"
        )
    attempts.append(now)
    _ONBOARD_ATTEMPTS[ip] = attempts


def _supabase(request: Request):
    # Token/credential reads must never go through CachedSupabaseClient
    # (app.state.supabase); main.py provides the uncached spotify client.
    return getattr(request.app.state, "spotify_supabase", None) or request.app.state.supabase


def _redirect_uri(request: Request) -> str:
    configured = os.environ.get("SPOTIFY_REDIRECT_URI", "").strip()
    if configured:
        return configured
    try:
        return str(request.url_for("spotify_onboard_callback"))
    except NoMatchFound:
        return f"{str(request.base_url).rstrip('/')}/spotify/onboard/callback"


def _account(
    request: Request,
    creds: HTTPAuthorizationCredentials = Depends(_bearer),  # noqa: B008
) -> dict:
    if not creds or not creds.credentials:
        raise HTTPException(status_code=401, detail="missing bearer token")
    try:
        return accounts.get_account_row_by_token(_supabase(request), creds.credentials)
    except AccountError:
        raise HTTPException(status_code=401, detail="invalid token")


@router.get("/onboard")
def onboard(
    request: Request,
    label: str | None = Query(default=None),
    user=Depends(current_user),  # noqa: B008
):
    _onboard_rate_check(request.client.host if request.client else "unknown")
    return start_oauth(request, str(user.id), label=label or "")


@router.get("/onboard/callback", name="spotify_onboard_callback")
def onboard_callback(request: Request, code: str = "", state: str = ""):
    cookie = _oauth_cookie(state)
    entry = _OAUTH_STATES.consume(state, request.cookies.get(cookie))
    if entry is None:
        raise HTTPException(status_code=400, detail="invalid or expired onboarding state")

    def finish(*, created: dict | None = None, error: str = "") -> Response:
        if entry.return_to == "account":
            response = RedirectResponse(
                _account_return_url("error" if error else "connected"), status_code=303
            )
        elif error:
            response = JSONResponse({"detail": error}, status_code=400)
        else:
            response = JSONResponse(created)
        response.headers["Cache-Control"] = "private, no-store"
        response.delete_cookie(cookie, secure=True, httponly=True, samesite="lax")
        return response

    if not code:
        return finish(error="Spotify authorization was not completed")
    try:
        client = get_client()
        granted = client.exchange_code(code, _redirect_uri(request))
        profile = client.me(granted.get("access_token", ""))
    except SpotifyError:
        logger.warning("spotify onboarding exchange failed")
        return finish(error="Spotify authorization failed; try connecting again")
    try:
        created = accounts.create_account(
            _supabase(request),
            entry.owner_user_id,
            entry.label or None,
            profile.get("id"),
            granted.get("refresh_token"),
            access_token=granted.get("access_token"),
            expires_in=granted.get("expires_in"),
            scopes=granted.get("scope") or "",
        )
    except AccountError:
        logger.exception("spotify onboarding failed")
        return finish(error="could not create the Spotify account")
    return finish(created=created)


@router.get("/me")
def me(account: dict = Depends(_account)):
    return {
        "id": account["id"],
        "label": account["label"],
        "spotify_user_id": account["spotify_user_id"],
        "last_polled_at": account["last_polled_at"],
    }


@router.delete("/account")
def delete_account(request: Request, account: dict = Depends(_account)):
    accounts.delete_account(_supabase(request), account["id"])
    return {"deleted": account["id"]}


@router.get("/stats/top-tracks")
def stats_top_tracks(
    request: Request,
    account: dict = Depends(_account),
    time_range: str = Query(default=logic.HEADLINE_TIME_RANGE),
    limit: int = Query(default=5, ge=1, le=50),
):
    if time_range not in ("short_term", "medium_term", "long_term"):
        raise HTTPException(status_code=422, detail="unknown time_range")
    return logic.latest_top(
        _supabase(request), account["id"], "tracks", time_range, limit=limit
    )


@router.get("/stats/top-artists")
def stats_top_artists(
    request: Request,
    account: dict = Depends(_account),
    time_range: str = Query(default=logic.HEADLINE_TIME_RANGE),
    limit: int = Query(default=5, ge=1, le=50),
):
    if time_range not in ("short_term", "medium_term", "long_term"):
        raise HTTPException(status_code=422, detail="unknown time_range")
    return logic.latest_top(
        _supabase(request), account["id"], "artists", time_range, limit=limit
    )


@router.get("/stats/top-podcasts")
def stats_top_podcasts(
    request: Request,
    account: dict = Depends(_account),
    days: int = Query(default=180, ge=1, le=3660),
    limit: int = Query(default=5, ge=1, le=50),
):
    return logic.top_podcasts(_supabase(request), account["id"], days=days, limit=limit)


@router.get("/stats/summary")
def stats_summary(
    request: Request,
    account: dict = Depends(_account),
    days: int = Query(default=180, ge=1, le=3660),
):
    return logic.summary(_supabase(request), account["id"], days=days)
