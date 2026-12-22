from __future__ import annotations

import logging
import os
import re

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import JSONResponse, RedirectResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from starlette.routing import NoMatchFound

from connector_auth import OAuthStateStore
from . import accounts, logic
from .accounts import AccountError

from .spotify_client import SpotifyError, get_client

logger = logging.getLogger(__name__)

router = APIRouter()
_bearer = HTTPBearer(auto_error=False)

_OAUTH_TTL = 600
_OAUTH_STATES = OAuthStateStore(ttl_seconds=_OAUTH_TTL)


def _oauth_cookie(state: str) -> str:
    return f"__Host-spotify-oauth-{state}"


def _account_return_url(status: str) -> str:
    base = (os.environ.get("SITE_URL") or "https://cozycommons.dev").strip().rstrip("/")
    return f"{base}/account?spotify={status}#spotify"


def start_oauth(request: Request, owner_user_id: str, *, label: str = "") -> JSONResponse:
    try:
        client = get_client()
    except SpotifyError:
        raise HTTPException(status_code=503, detail="Spotify is not configured")
    state, nonce, code_challenge = _OAUTH_STATES.issue(owner_user_id, label=label)
    response = JSONResponse(
        {"authorize_url": client.authorize_url(_redirect_uri(request), state, code_challenge)},
        headers={"Cache-Control": "private, no-store"},
    )
    response.set_cookie(
        _oauth_cookie(state), nonce, max_age=_OAUTH_TTL, secure=True, httponly=True, samesite="lax"
    )
    return response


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


def _finish_oauth(state: str, status: str) -> RedirectResponse:
    response = RedirectResponse(
        _account_return_url(status), status_code=303, headers={"Cache-Control": "no-store"}
    )
    if re.fullmatch(r"[A-Za-z0-9_-]{32}", state):
        response.delete_cookie(_oauth_cookie(state), secure=True, httponly=True, samesite="lax")
    return response


@router.get("/onboard/callback", name="spotify_onboard_callback")
def onboard_callback(request: Request, code: str = "", state: str = "") -> RedirectResponse:
    entry = _OAUTH_STATES.consume(state, request.cookies.get(_oauth_cookie(state)))
    if entry is None or not code:
        return _finish_oauth(state, "error")
    try:
        client = get_client()
        granted = client.exchange_code(code, _redirect_uri(request), entry.code_verifier)
        profile = client.me(granted.get("access_token", ""))
    except SpotifyError:
        logger.warning("spotify onboarding exchange failed")
        return _finish_oauth(state, "error")
    try:
        accounts.create_account(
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
        return _finish_oauth(state, "error")
    return _finish_oauth(state, "connected")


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
