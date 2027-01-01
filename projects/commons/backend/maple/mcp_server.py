# LEGACY — DO NOT COPY. New agent tools belong on OAuth /mcp in cc_mcp/registry.py (docs/connectors.md).
"""MCP server for Maple telemetry — one integration point for agents.

Mounted in main.py at /telemetry/mcp (Streamable HTTP). Tools take the
caller's personal API token (minted by POST /telemetry/onboard) as a
parameter, mirroring the /espn/mcp pattern: a single server serves every
account, and each call resolves the token to exactly one account and only
touches that account's rows. All tools are reads.

MAPLE_APP_URL moves the reads to the Maple Cozy App. The Apps edge admits
people, not telemetry tokens, so the client must then also send its Commons
sign-in as this request's Authorization header. The api_token still picks the
account, which has to belong to that person.
"""

from __future__ import annotations

import json
import os
import re

import httpx
from fastmcp.exceptions import ToolError

from cc_mcp.apps_auth import caller_secret
from mcp_validation import FastMCP
from supabase_http import shared_service_client

from . import accounts, logic
from .accounts import AccountError

mcp = FastMCP("maple")

APP_URL = "https://maple.cozycommons.dev"
MAX_RESPONSE_BYTES = 2 * 1024 * 1024
REQUEST_FAILED = "Maple could not complete the request. Try again shortly."
MESSAGES = {
    401: "Your Commons sign-in or api_token was refused. Sign in again and check the token.",
    403: "Your account does not have access to Maple.",
    422: "Maple rejected the input. Check the tool parameters.",
    503: "Maple is temporarily unavailable.",
}


def _uses_app() -> bool:
    """Whether reads go to the Maple Cozy App. Unset keeps them in Postgres."""
    configured = os.environ.get("MAPLE_APP_URL", "")
    if configured and configured != APP_URL:
        raise ToolError("Maple is not configured. Set MAPLE_APP_URL to the Maple HTTPS origin.")
    return bool(configured)


def _make_client():
    return httpx.AsyncClient(timeout=20, follow_redirects=False)


def _sign_in() -> str:
    request = mcp.get_context().request_context.request
    authorization = request.headers.get("Authorization", "") if request else ""
    if not re.fullmatch(r"Bearer [^\s]+", authorization) or authorization.startswith("Bearer ccm_"):
        raise ToolError("Maple needs your Commons sign-in in the Authorization header as well as api_token.")
    return authorization


async def _read_app(api_token: str, path: str, **params) -> dict:
    # The app would answer for every account of the person if this header were dropped as empty.
    if not re.fullmatch(r"ccm_[A-Za-z0-9_-]{43}", api_token):
        raise ToolError("invalid api_token")
    headers = {
        "Authorization": _sign_in(),
        "X-Commons-Apps-Caller": caller_secret(),
        "X-Cozy-Bridge-Token": api_token,
        "Accept-Encoding": "identity",
    }
    params = {name: value for name, value in params.items() if value is not None}
    try:
        async with _make_client() as client:
            async with client.stream("GET", f"{APP_URL}/api/maple/{path}", params=params, headers=headers) as response:
                if response.status_code != 200 or response.headers.get("Content-Encoding", "identity") != "identity":
                    raise ToolError(MESSAGES.get(response.status_code, REQUEST_FAILED))
                body = bytearray()
                async for chunk in response.aiter_bytes(chunk_size=16384):
                    body.extend(chunk)
                    if len(body) > MAX_RESPONSE_BYTES:
                        raise ToolError(REQUEST_FAILED)
        data = json.loads(body)
    except (httpx.HTTPError, ValueError, RecursionError):
        raise ToolError(REQUEST_FAILED) from None
    if not isinstance(data, dict):
        raise ToolError(REQUEST_FAILED)
    return data


def _field(data: dict, name: str) -> list:
    if not isinstance(data.get(name), list):
        raise ToolError(REQUEST_FAILED)
    return data[name]


async def _app_runs(api_token: str, limit: int, map_name: str | None = None) -> str:
    data = await _read_app(api_token, "runs", limit=max(1, min(int(limit), 200)), map=map_name)
    return json.dumps({"runs": _field(data, "runs")})


def _account(api_token: str):
    supabase = shared_service_client()
    try:
        account = accounts.get_account_by_token(supabase, api_token)
    except AccountError as e:
        raise ValueError(f"invalid api_token: {e}")
    return supabase, account


@mcp.tool()
async def get_me(api_token: str) -> str:
    """The telemetry account this token belongs to (id + label)."""
    if _uses_app():
        me = await _read_app(api_token, "me")
        return json.dumps({"id": me.get("id"), "label": me.get("label")})
    _, account = _account(api_token)
    return json.dumps({"id": account["id"], "label": account["label"]})


@mcp.tool()
async def get_recent_exp_runs(api_token: str, limit: int = 25) -> str:
    """Recent EXP overlay log lines for your account, newest first.

    Each run is one day/map/level/class/party log line with its totals
    and the overlay's rates: exp_per_hour, mesos_per_hour, net_per_hour
    (net is null when no potion cost was counted for the line).
    """
    if _uses_app():
        return await _app_runs(api_token, limit)
    supabase, account = _account(api_token)
    return json.dumps({"runs": logic.list_runs(supabase, account["id"], limit=limit)})


@mcp.tool()
async def get_exp_runs_by_map(api_token: str, map: str, limit: int = 25) -> str:
    """EXP log lines for one exact map name, newest first."""
    if _uses_app():
        return await _app_runs(api_token, limit, map)
    supabase, account = _account(api_token)
    return json.dumps(
        {"runs": logic.list_runs(supabase, account["id"], limit=limit, map_name=map)}
    )


@mcp.tool()
async def get_best_exp_rates(api_token: str, level: int | None = None, limit: int = 10) -> str:
    """Per-map EXP rates across your logged runs, best first.

    best_exp_per_hour is the best single log line on the map;
    avg_exp_per_hour is time-weighted (total EXP / total time). Pass
    level to restrict to runs logged at that level.
    """
    if _uses_app():
        maps = _field(await _read_app(api_token, "summary", level=level), "maps")
    else:
        supabase, account = _account(api_token)
        maps = logic.map_stats(supabase, account["id"], level=level)
    return json.dumps({"maps": maps[: max(1, min(int(limit), 100))]})
