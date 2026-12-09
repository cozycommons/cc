"""MCP server for the Spotify listening tracker — reads only.

Mounted in main.py at /spotify/mcp (Streamable HTTP). Tools take the
caller's personal API token (minted by the /spotify/onboard callback)
as a parameter, mirroring the /espn/mcp and /telemetry/mcp pattern: a
single server serves every account, and each call resolves the token
to exactly one account and only touches that account's rows.

Everything here reads the tracker's own stored data — the play log and
the daily top-items snapshots the poller maintains. No tool calls
Spotify, and no tool writes.
"""

from __future__ import annotations

import json
import os

from mcp_validation import FastMCP
from supabase import create_client

from . import accounts, logic
from .accounts import AccountError

mcp = FastMCP("spotify")


def _account(api_token: str):
    supabase = create_client(
        os.environ["SUPABASE_URL"], os.environ["SUPABASE_SERVICE_KEY"]
    )
    try:
        account = accounts.get_account_row_by_token(supabase, api_token)
    except AccountError as e:
        raise ValueError(f"invalid api_token: {e}")
    return supabase, account


@mcp.tool()
def get_me(api_token: str) -> str:
    """The Spotify tracker account this token belongs to (id + label)."""
    _, account = _account(api_token)
    return json.dumps({"id": account["id"], "label": account["label"]})


@mcp.tool()
def get_top_tracks(api_token: str, limit: int = 5) -> str:
    """Your top tracks of the last ~six months, ranked by Spotify.

    From the newest daily snapshot of Spotify's top-items (medium_term).
    captured_on says when the snapshot was taken; items is empty when
    the poller has not snapshotted yet.
    """
    supabase, account = _account(api_token)
    return json.dumps(
        logic.latest_top(supabase, account["id"], "tracks", limit=limit)
    )


@mcp.tool()
def get_top_artists(api_token: str, limit: int = 5) -> str:
    """Your top artists of the last ~six months, ranked by Spotify.

    From the newest daily snapshot of Spotify's top-items (medium_term).
    """
    supabase, account = _account(api_token)
    return json.dumps(
        logic.latest_top(supabase, account["id"], "artists", limit=limit)
    )


@mcp.tool()
def get_top_podcasts(api_token: str, days: int = 180, limit: int = 5) -> str:
    """Your top podcast shows by episode plays, from your own play log.

    Spotify has no top-items for podcasts, so this is aggregated from
    the plays the tracker has logged: plays and minutes per show over
    the last `days` days (default ~six months).
    """
    supabase, account = _account(api_token)
    return json.dumps(
        logic.top_podcasts(supabase, account["id"], days=days, limit=limit)
    )


@mcp.tool()
def get_summary(api_token: str, days: int = 180) -> str:
    """Listening totals over the last `days` days from your play log:
    total/track/episode plays, total minutes, unique tracks, artists
    and shows."""
    supabase, account = _account(api_token)
    return json.dumps(logic.summary(supabase, account["id"], days=days))
