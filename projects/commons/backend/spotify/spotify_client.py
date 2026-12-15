"""The Spotify Web API boundary — the only module that talks to Spotify.

Two implementations of one interface:

- :class:`SpotifyClient` — the real thing. Client id/secret come from
  the environment (SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET, set in
  Coolify); per-user calls carry that user's access token. Transport is
  stdlib urllib, mirroring espn_client. Error messages never include a
  provider response body (docs/security.md).
- :class:`MockSpotifyClient` — serves the payloads in fixtures.py with
  the same shapes. It is the default whenever the env credentials are
  absent (tests, local runs), so the whole stack — onboard, poller,
  stats, MCP — runs end to end before any real Spotify app exists.
  Dropping real keys into the env lights up the real client with no
  code changes (SPOTIFY_USE_MOCK=1 forces the mock back on).

Scopes are exactly the two reads the tracker needs:
``user-read-recently-played`` (the play log) and ``user-top-read``
(top tracks/artists). Nothing else is requested.
"""

from __future__ import annotations

import base64
import hmac
import json
import os
import urllib.error
import urllib.parse
import urllib.request

from connector_auth import explicit_mock_enabled, pkce_challenge
from . import fixtures

API_BASE = "https://api.spotify.com/v1"
ACCOUNTS_BASE = "https://accounts.spotify.com"
SCOPES = "user-read-recently-played user-top-read"
TIME_RANGES = ("short_term", "medium_term", "long_term")


class SpotifyError(Exception):
    pass


class SpotifyAuthError(SpotifyError):
    """Spotify refused the credentials/token: re-onboarding is the fix."""


def _env_credentials() -> tuple[str, str] | None:
    client_id = os.environ.get("SPOTIFY_CLIENT_ID", "").strip()
    client_secret = os.environ.get("SPOTIFY_CLIENT_SECRET", "").strip()
    if client_id and client_secret:
        return client_id, client_secret
    return None


def get_client() -> "SpotifyClient | MockSpotifyClient":
    """The real client when both env credentials are set.

    The fixture-backed mock only runs when SPOTIFY_USE_MOCK=1. Without
    credentials and without that opt-in, this refuses: a deployment
    missing its Spotify app must not mint accounts from fixture data.
    """
    if explicit_mock_enabled("SPOTIFY_USE_MOCK"):
        return MockSpotifyClient()
    creds = _env_credentials()
    if creds:
        return SpotifyClient(*creds)
    raise SpotifyError(
        "Spotify is not configured: set SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET"
    )


class SpotifyClient:
    def __init__(self, client_id: str, client_secret: str):
        self._client_id = client_id
        self._client_secret = client_secret

    # -- transport ------------------------------------------------------
    def _request(self, method, url, *, access_token=None, form=None):
        headers = {"Accept": "application/json"}
        data = None
        if access_token:
            headers["Authorization"] = f"Bearer {access_token}"
        if form is not None:
            data = urllib.parse.urlencode(form).encode("utf-8")
            headers["Content-Type"] = "application/x-www-form-urlencoded"
            basic = base64.b64encode(
                f"{self._client_id}:{self._client_secret}".encode("utf-8")
            ).decode("ascii")
            headers["Authorization"] = f"Basic {basic}"
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            if e.code in (401, 403):
                raise SpotifyAuthError(f"Spotify refused the request (HTTP {e.code})")
            raise SpotifyError(f"Spotify request failed (HTTP {e.code})")
        except (urllib.error.URLError, TimeoutError, ValueError) as e:
            raise SpotifyError(f"Spotify request failed: {type(e).__name__}")

    # -- OAuth ----------------------------------------------------------
    def authorize_url(self, redirect_uri: str, state: str, code_challenge: str) -> str:
        query = urllib.parse.urlencode(
            {
                "client_id": self._client_id,
                "code_challenge_method": "S256",
                "code_challenge": code_challenge,
                "response_type": "code",
                "show_dialog": "true",
                "redirect_uri": redirect_uri,
                "scope": SCOPES,
                "state": state,
            }
        )
        return f"{ACCOUNTS_BASE}/authorize?{query}"

    def exchange_code(self, code: str, redirect_uri: str, code_verifier: str) -> dict:
        return self._request(
            "POST",
            f"{ACCOUNTS_BASE}/api/token",
            form={
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": redirect_uri,
                "code_verifier": code_verifier,
            },
        )

    def refresh(self, refresh_token: str) -> dict:
        return self._request(
            "POST",
            f"{ACCOUNTS_BASE}/api/token",
            form={"grant_type": "refresh_token", "refresh_token": refresh_token},
        )

    # -- data -----------------------------------------------------------
    def me(self, access_token: str) -> dict:
        return self._request("GET", f"{API_BASE}/me", access_token=access_token)

    def recently_played(self, access_token: str, limit: int = 50) -> list:
        limit = max(1, min(int(limit), 50))
        body = self._request(
            "GET",
            f"{API_BASE}/me/player/recently-played?limit={limit}",
            access_token=access_token,
        )
        return body.get("items") or []

    def top_tracks(self, access_token: str, time_range: str, limit: int = 50) -> list:
        return self._top(access_token, "tracks", time_range, limit)

    def top_artists(self, access_token: str, time_range: str, limit: int = 50) -> list:
        return self._top(access_token, "artists", time_range, limit)

    def _top(self, access_token, kind, time_range, limit):
        if time_range not in TIME_RANGES:
            raise SpotifyError(f"unknown time_range: {time_range}")
        limit = max(1, min(int(limit), 50))
        body = self._request(
            "GET",
            f"{API_BASE}/me/top/{kind}?time_range={time_range}&limit={limit}",
            access_token=access_token,
        )
        return body.get("items") or []


class MockSpotifyClient:
    """Fixture-backed stand-in with the real client's interface.

    The OAuth dance is faked end to end: any authorization code exchanges
    for fixture tokens, so onboarding completes locally. The mock access
    token is accepted by every data method; nothing here is a secret and
    nothing leaves the process.
    """

    ACCESS_TOKEN = "mock-access-token"
    REFRESH_TOKEN = "mock-refresh-token"

    def authorize_url(self, redirect_uri: str, state: str, code_challenge: str) -> str:
        query = urllib.parse.urlencode(
            {"redirect_uri": redirect_uri, "state": state, "code": f"mock-code.{code_challenge}"}
        )
        return f"{redirect_uri}?{query}" if "?" not in redirect_uri else f"{redirect_uri}&{query}"

    def exchange_code(self, code: str, redirect_uri: str, code_verifier: str) -> dict:
        if not hmac.compare_digest(code.encode(), f"mock-code.{pkce_challenge(code_verifier)}".encode()):
            raise SpotifyAuthError("authorization code does not match the verifier")
        return {
            "access_token": self.ACCESS_TOKEN,
            "refresh_token": self.REFRESH_TOKEN,
            "expires_in": 3600,
            "scope": SCOPES,
            "token_type": "Bearer",
        }

    def refresh(self, refresh_token: str) -> dict:
        if refresh_token != self.REFRESH_TOKEN:
            raise SpotifyAuthError("unknown mock refresh token")
        return {
            "access_token": self.ACCESS_TOKEN,
            "expires_in": 3600,
            "scope": SCOPES,
            "token_type": "Bearer",
        }

    def me(self, access_token: str) -> dict:
        return dict(fixtures.PROFILE)

    def recently_played(self, access_token: str, limit: int = 50) -> list:
        return list(fixtures.RECENTLY_PLAYED[: max(1, min(int(limit), 50))])

    def top_tracks(self, access_token: str, time_range: str, limit: int = 50) -> list:
        if time_range not in TIME_RANGES:
            raise SpotifyError(f"unknown time_range: {time_range}")
        return list(fixtures.TOP_TRACKS[: max(1, min(int(limit), 50))])

    def top_artists(self, access_token: str, time_range: str, limit: int = 50) -> list:
        if time_range not in TIME_RANGES:
            raise SpotifyError(f"unknown time_range: {time_range}")
        return list(fixtures.TOP_ARTISTS[: max(1, min(int(limit), 50))])
