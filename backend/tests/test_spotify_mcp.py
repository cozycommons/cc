"""Smoke tests for the Spotify tracker MCP tools (in-memory client)."""

import json

import pytest
from fastmcp import Client
from fastmcp.exceptions import ToolError

from spotify import accounts, mcp_server, poller
from spotify.spotify_client import MockSpotifyClient
from tests.spotify_fakes import TEST_CREDENTIALS_KEY, FakeSupabase


@pytest.fixture()
def db(monkeypatch):
    fake = FakeSupabase()
    monkeypatch.setenv("SUPABASE_URL", "http://localhost:54321")
    monkeypatch.setenv("SUPABASE_SERVICE_KEY", "test-service-key")
    monkeypatch.setenv("SPOTIFY_CREDENTIALS_KEY", TEST_CREDENTIALS_KEY)
    monkeypatch.setattr(mcp_server, "create_client", lambda url, key: fake)
    return fake


@pytest.fixture()
def token(db):
    created = accounts.create_account(
        db,
        "warner",
        "fixture-user",
        MockSpotifyClient.REFRESH_TOKEN,
        access_token=MockSpotifyClient.ACCESS_TOKEN,
        expires_in=3600,
    )
    account = accounts.get_account_by_token(db, created["token"])
    poller.poll_account(db, account, MockSpotifyClient(), today="2026-12-04")
    return created["token"]


async def call(tool, **arguments):
    async with Client(mcp_server.mcp) as client:
        result = await client.call_tool(tool, arguments)
    return json.loads(result.content[0].text)


@pytest.mark.asyncio
async def test_get_me(db, token):
    assert (await call("get_me", api_token=token))["label"] == "warner"


@pytest.mark.asyncio
async def test_get_top_tracks(db, token):
    body = await call("get_top_tracks", api_token=token)
    assert body["time_range"] == "medium_term"
    assert [i["name"] for i in body["items"]] == [
        "Forbidden Voices", "SATA", "Choosin' Texas", "Poison", "DON'T BELIEVE IT",
    ]


@pytest.mark.asyncio
async def test_get_top_artists(db, token):
    body = await call("get_top_artists", api_token=token)
    assert body["items"][0]["name"] == "John Summit"
    assert len(body["items"]) == 5


@pytest.mark.asyncio
async def test_get_top_podcasts(db, token):
    body = await call("get_top_podcasts", api_token=token, days=3660)
    assert body["shows"][0]["show_name"] == "Huberman Lab"
    assert body["shows"][0]["plays"] == 2


@pytest.mark.asyncio
async def test_get_summary(db, token):
    body = await call("get_summary", api_token=token, days=3660)
    assert body["total_plays"] == 9
    assert body["episode_plays"] == 4


@pytest.mark.asyncio
async def test_bad_token_rejected(db):
    with pytest.raises(ToolError):
        await call("get_top_tracks", api_token="ccs_" + "x" * 43)
