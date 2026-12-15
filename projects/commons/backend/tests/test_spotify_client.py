"""Client tests: the mock runs only when opted into, the
OAuth/data surface matches the real client's interface, and fixture
payloads carry the shapes logic.py depends on.
"""

import pytest

from spotify import spotify_client
from spotify.spotify_client import MockSpotifyClient, SpotifyAuthError, SpotifyError


@pytest.fixture()
def mock():
    return MockSpotifyClient()


def test_get_client_refuses_without_credentials(monkeypatch):
    # A deployment missing its Spotify app must not serve fixture data.
    monkeypatch.delenv("SPOTIFY_CLIENT_ID", raising=False)
    monkeypatch.delenv("SPOTIFY_CLIENT_SECRET", raising=False)
    monkeypatch.delenv("SPOTIFY_USE_MOCK", raising=False)
    with pytest.raises(SpotifyError):
        spotify_client.get_client()


def test_get_client_mock_when_opted_in(monkeypatch):
    monkeypatch.delenv("SPOTIFY_CLIENT_ID", raising=False)
    monkeypatch.delenv("SPOTIFY_CLIENT_SECRET", raising=False)
    monkeypatch.setenv("SPOTIFY_USE_MOCK", "1")
    assert isinstance(spotify_client.get_client(), MockSpotifyClient)


def test_get_client_mock_override_wins_over_credentials(monkeypatch):
    monkeypatch.setenv("SPOTIFY_CLIENT_ID", "cid")
    monkeypatch.setenv("SPOTIFY_CLIENT_SECRET", "secret")
    monkeypatch.setenv("SPOTIFY_USE_MOCK", "1")
    assert isinstance(spotify_client.get_client(), MockSpotifyClient)


def test_get_client_real_with_credentials(monkeypatch):
    monkeypatch.setenv("SPOTIFY_CLIENT_ID", "cid")
    monkeypatch.setenv("SPOTIFY_CLIENT_SECRET", "secret")
    monkeypatch.delenv("SPOTIFY_USE_MOCK", raising=False)
    client = spotify_client.get_client()
    assert isinstance(client, spotify_client.SpotifyClient)


def test_mock_oauth_round_trip(mock):
    url = mock.authorize_url("http://testserver/spotify/onboard/callback", "state-1")
    assert "code=mock-code" in url and "state=state-1" in url
    granted = mock.exchange_code("mock-code", "http://testserver/spotify/onboard/callback")
    assert granted["refresh_token"] == MockSpotifyClient.REFRESH_TOKEN
    assert granted["scope"] == spotify_client.SCOPES
    refreshed = mock.refresh(granted["refresh_token"])
    assert refreshed["access_token"] == MockSpotifyClient.ACCESS_TOKEN
    with pytest.raises(SpotifyAuthError):
        mock.refresh("someone-elses-token")


def test_mock_data_shapes(mock):
    items = mock.recently_played(MockSpotifyClient.ACCESS_TOKEN)
    assert items, "fixture page must not be empty"
    types = {i["track"]["type"] for i in items}
    assert types == {"track", "episode"}
    tracks = mock.top_tracks(MockSpotifyClient.ACCESS_TOKEN, "medium_term")
    assert tracks[0]["name"] == "Forbidden Voices"
    artists = mock.top_artists(MockSpotifyClient.ACCESS_TOKEN, "medium_term")
    assert artists[0]["name"] == "John Summit"
    with pytest.raises(SpotifyError):
        mock.top_tracks(MockSpotifyClient.ACCESS_TOKEN, "last_week")


def test_real_authorize_url_carries_scopes_and_state():
    client = spotify_client.SpotifyClient("cid", "secret")
    url = client.authorize_url("https://example.com/callback", "state-9")
    assert url.startswith("https://accounts.spotify.com/authorize?")
    assert "client_id=cid" in url
    assert "state=state-9" in url
    assert "show_dialog=true" in url
    assert "user-read-recently-played" in url
    assert "user-top-read" in url
