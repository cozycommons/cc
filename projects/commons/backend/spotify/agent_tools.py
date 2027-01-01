"""Spotify listening tracker tools on the shared OAuth connector (/mcp).

Resolves the Spotify account from the signed-in Commons user (owner_user_id),
never from a pasted bearer token. Everything here is read-only over the play
log and daily top-items snapshots stored by the poller; Spotify tokens are
never decrypted on read calls.
"""

from __future__ import annotations

import logging
from typing import Annotated

from fastmcp.exceptions import ToolError
from pydantic import Field
from starlette.concurrency import run_in_threadpool

from cc_mcp.server import READ_SCOPE, AccountLink, ToolProvider
from . import accounts, logic
from .accounts import AccountError

logger = logging.getLogger(__name__)

ACCOUNT_URL = "https://cozycommons.dev/account#spotify"
DOCS_URL = "https://github.com/cozycommons/cc/blob/main/docs/mcp/README.md"
LINK_STEP = (
    f"Ask the user to connect Spotify at {ACCOUNT_URL}, then call this tool again. "
    "Do not ask for a ccs_ token or Spotify credentials in chat."
)

TopLimit = Annotated[int, Field(ge=1, le=50)]
WindowDays = Annotated[int, Field(ge=1, le=3660)]


def linked(client, user):
    return accounts.linked_account_summary(client, user.id)


def status(client, user):
    account = linked(client, user)
    return {
        "in_use": account is not None,
        "next_step": (
            "Call get_spotify_summary() or get_spotify_top_tracks() to read your listening stats."
            if account
            else LINK_STEP
        ),
    }


def _owned_account(client, user) -> dict:
    try:
        return accounts.get_account_by_owner(client, user.id)
    except AccountError as error:
        if str(error) == "no linked account":
            raise ToolError(f"Link your Spotify account first: {LINK_STEP}") from error
        logger.warning("Linked Spotify account unavailable")
        raise ToolError("Could not read your linked Spotify account. Retry in a moment.") from error


def _me(client, user) -> dict:
    account = _owned_account(client, user)
    return {
        "id": account["id"],
        "label": account.get("label"),
        "spotify_user_id": account.get("spotify_user_id"),
        "last_polled_at": account.get("last_polled_at"),
    }


def _top_tracks(client, user, limit: int) -> dict:
    account = _owned_account(client, user)
    return logic.latest_top(client, account["id"], "tracks", limit=limit)


def _top_artists(client, user, limit: int) -> dict:
    account = _owned_account(client, user)
    return logic.latest_top(client, account["id"], "artists", limit=limit)


def _top_podcasts(client, user, days: int, limit: int) -> dict:
    account = _owned_account(client, user)
    return logic.top_podcasts(client, account["id"], days=days, limit=limit)


def _summary(client, user, days: int) -> dict:
    account = _owned_account(client, user)
    return logic.summary(client, account["id"], days=days)


def register_tools(mcp, context):
    async def invoke(operation, *args):
        access = context.need_scope(READ_SCOPE)
        user = await context.signed_in_user(access)
        try:
            return await run_in_threadpool(operation, context.service_client, user, *args)
        except ToolError:
            raise
        except Exception as error:
            logger.warning("Spotify connector call failed: %s", type(error).__name__)
            raise ToolError("The Spotify request failed. Retry in a moment with the same arguments.") from error

    @mcp.tool(annotations={"readOnlyHint": True, "openWorldHint": False})
    async def get_spotify_me() -> dict:
        """Your connected Spotify tracker account (id, label, spotify_user_id, last_polled_at)."""
        return await invoke(_me)

    @mcp.tool(annotations={"readOnlyHint": True, "openWorldHint": False})
    async def get_spotify_top_tracks(limit: TopLimit = 5) -> dict:
        """Your top tracks of the last ~six months from the newest daily snapshot."""
        return await invoke(_top_tracks, limit)

    @mcp.tool(annotations={"readOnlyHint": True, "openWorldHint": False})
    async def get_spotify_top_artists(limit: TopLimit = 5) -> dict:
        """Your top artists of the last ~six months from the newest daily snapshot."""
        return await invoke(_top_artists, limit)

    @mcp.tool(annotations={"readOnlyHint": True, "openWorldHint": False})
    async def get_spotify_top_podcasts(days: WindowDays = 180, limit: TopLimit = 5) -> dict:
        """Your top podcast shows by episode plays over the last `days` days from your play log."""
        return await invoke(_top_podcasts, days, limit)

    @mcp.tool(annotations={"readOnlyHint": True, "openWorldHint": False})
    async def get_spotify_summary(days: WindowDays = 180) -> dict:
        """Listening totals over the last `days` days: play counts, minutes, unique tracks, artists and shows."""
        return await invoke(_summary, days)


provider = ToolProvider(
    "spotify",
    register_tools,
    {
        "get_spotify_me": "read",
        "get_spotify_top_tracks": "read",
        "get_spotify_top_artists": "read",
        "get_spotify_top_podcasts": "read",
        "get_spotify_summary": "read",
    },
    title="Spotify",
    description="Your Spotify listening stats: top tracks, top artists, podcasts and play totals.",
    url=DOCS_URL,
    status=status,
    link=AccountLink(LINK_STEP, linked=linked, url=ACCOUNT_URL),
)
