"""Spotify tools on the shared OAuth connector (/mcp)."""

from __future__ import annotations

import json
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastmcp import Client
from fastmcp.exceptions import ToolError
from fastmcp.server.auth import AccessToken

from cc_mcp.registry import PROVIDERS
from cc_mcp.server import EDIT_SCOPE, READ_SCOPE, build_server
from spotify import accounts, poller
from spotify.spotify_client import MockSpotifyClient
from tests.spotify_fakes import TEST_CREDENTIALS_KEY, FakeSupabase


class CombinedDb(FakeSupabase):
    """FakeSupabase plus the project-settings and auth calls /mcp makes."""

    def __init__(self, user_id: str):
        super().__init__()
        self.user = SimpleNamespace(id=user_id, email="sam@example.test")
        self.auth = SimpleNamespace(get_user=lambda _: SimpleNamespace(user=self.user))
        self.settings: dict[tuple[str, str], dict] = {}

    def table(self, name):
        if name in self.TABLES:
            return super().table(name)
        db = self

        class EmptyOrSettings:
            def __init__(self):
                self._filters = {}
                self._in = {}
                self._upsert = None

            def select(self, *args, **kwargs):
                return self

            def eq(self, key, value):
                self._filters[key] = value
                return self

            def in_(self, key, values):
                self._in[key] = set(values)
                return self

            def contains(self, *args, **kwargs):
                return self

            def limit(self, *args, **kwargs):
                return self

            def upsert(self, row, on_conflict=None):
                self._upsert = row
                return self

            def execute(self):
                if name == "cc_mcp_project_settings":
                    if self._upsert is not None:
                        db.settings[(self._upsert["user_id"], self._upsert["project_id"])] = dict(self._upsert)
                        return SimpleNamespace(data=[dict(self._upsert)])
                    rows = [
                        dict(row)
                        for row in db.settings.values()
                        if all(row.get(k) == v for k, v in self._filters.items())
                        and all(row.get(k) in vs for k, vs in self._in.items())
                    ]
                    return SimpleNamespace(data=rows, count=len(rows))
                return SimpleNamespace(data=[], count=0)

        return EmptyOrSettings()


@pytest.fixture()
def setup(monkeypatch):
    monkeypatch.setenv("SPOTIFY_CREDENTIALS_KEY", TEST_CREDENTIALS_KEY)
    db = CombinedDb(str(uuid4()))
    token = AccessToken(token="synthetic", client_id="test", scopes=[READ_SCOPE, EDIT_SCOPE])
    monkeypatch.setattr("cc_mcp.server.get_access_token", lambda: token)
    mcp = build_server(db, PROVIDERS)

    async def call(tool: str, args: dict | None = None):
        async with Client(mcp) as client:
            result = await client.call_tool(tool, args or {})
            return json.loads(result.content[0].text)

    return db, call


@pytest.mark.asyncio
async def test_unlinked_user_is_pointed_to_account_page(setup):
    db, call = setup
    await call("enable_project", {"project_id": "spotify"})
    with pytest.raises(ToolError, match=r"https://cozycommons\.dev/account#spotify"):
        await call("get_spotify_summary")


@pytest.mark.asyncio
async def test_linked_user_reads_only_own_listening_without_decrypting_tokens(setup, monkeypatch):
    db, call = setup
    mine = accounts.create_account(db, db.user.id, "warner", "sp-mine", MockSpotifyClient.REFRESH_TOKEN)
    other = accounts.create_account(db, str(uuid4()), "other", "sp-other", MockSpotifyClient.REFRESH_TOKEN)
    poller.poll_account(db, accounts.get_account_by_token(db, mine["token"]), MockSpotifyClient(), today="2026-12-04")
    poller.poll_account(db, accounts.get_account_by_token(db, other["token"]), MockSpotifyClient(), today="2026-12-04")

    # Read tools must never touch SPOTIFY_CREDENTIALS_KEY / decrypt stored Spotify tokens.
    monkeypatch.delenv("SPOTIFY_CREDENTIALS_KEY")

    projects = await call("list_projects")
    spotify_project = next(p for p in projects["projects"] if p["id"] == "spotify")
    assert spotify_project["enabled"] is True
    assert spotify_project["linked"] is True

    me = await call("get_spotify_me")
    assert me["id"] == mine["id"]
    assert me["spotify_user_id"] == "sp-mine"
    assert "token" not in json.dumps(me)

    tracks = await call("get_spotify_top_tracks", {"limit": 3})
    assert len(tracks["items"]) == 3
    assert tracks["items"][0]["name"] == "Forbidden Voices"

    artists = await call("get_spotify_top_artists", {"limit": 2})
    assert artists["items"][0]["name"] == "John Summit"

    podcasts = await call("get_spotify_top_podcasts", {"days": 3660, "limit": 5})
    assert podcasts["shows"][0]["show_name"] == "Huberman Lab"

    summary = await call("get_spotify_summary", {"days": 3660})
    assert summary["total_plays"] == 9
