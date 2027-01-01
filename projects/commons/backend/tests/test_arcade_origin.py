"""The separate player origin: host separation, credential stripping, frame policy."""
import struct
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, Request, Response
from fastapi.testclient import TestClient

from arcade.origin import PlayerOriginGuard, player_origin
from arcade.routes import router, launch
from arcade.store import DEFAULTS, DEFAULT_XML
from tests.arcade_hostile_movie import attempts, hostile_swf

PLAYER = "https://play.example.test"


def app_with(origin):
    app = FastAPI()

    # Registered before the Arcade router so the probe wins its asset path.
    @app.get("/arcade/profile-probe")
    @app.get("/arcade/assets/probe")
    def probe(request: Request):
        response = Response("ok")
        response.headers["x-saw-cookie"] = str("cookie" in request.headers)
        response.headers["x-saw-authorization"] = str("authorization" in request.headers)
        response.set_cookie("commons", "secret")
        return response

    app.include_router(router, prefix="/arcade")
    app.add_middleware(PlayerOriginGuard, origin=origin)
    return app


@pytest.mark.parametrize("value", ["http://play.example.test", "https://play.example.test/arcade",
                                   "https://user@play.example.test", "https://play.example.test?x=1", "play.example.test"])
def test_player_origin_must_be_a_bare_https_origin(value):
    with pytest.raises(RuntimeError):
        player_origin(value)


def test_player_origin_normalizes_and_allows_loopback_http():
    assert player_origin("") is None
    assert player_origin("https://Play.Example.test/") == "https://play.example.test"
    assert player_origin("http://localhost:8877") == "http://localhost:8877"


def test_player_host_serves_only_player_routes_without_credentials():
    client = TestClient(app_with(PLAYER), base_url=PLAYER)
    headers = {"cookie": "commons=secret", "authorization": "Bearer commons-token"}
    response = client.get("/arcade/assets/probe", headers=headers)
    assert response.status_code == 200
    assert response.headers["x-saw-cookie"] == "False"
    assert response.headers["x-saw-authorization"] == "False"
    assert "set-cookie" not in response.headers
    for path in ["/arcade/profile-probe", "/arcade/profile", "/arcade/sessions", "/account", "/health", "/"]:
        assert client.get(path, headers=headers).status_code == 404, path


def test_api_host_no_longer_serves_the_player_frame():
    client = TestClient(app_with(PLAYER), base_url="https://api.example.test")
    for path in ["/arcade/frame", "/arcade/frame.js", "/arcade/assets/probe", "/arcade/player/ruffle.js", "/arcade/compat/api", "/arcade/compat/state"]:
        assert client.get(path).status_code == 404, path
    response = client.get("/arcade/profile-probe", headers={"cookie": "commons=secret"})
    assert response.status_code == 200
    assert response.headers["x-saw-cookie"] == "True"


def test_unconfigured_guard_keeps_the_frame_on_the_api_origin():
    client = TestClient(app_with(None), base_url="https://api.example.test")
    assert client.get("/arcade/frame").status_code == 200
    assert client.get("/arcade/profile-probe").headers["x-saw-cookie"] == "False"


def test_player_frame_is_embedded_only_by_commons_pages(monkeypatch):
    monkeypatch.setenv("ARCADE_PLAYER_ORIGIN", PLAYER)
    monkeypatch.setenv("CORS_EXTRA_ORIGINS", "https://commons.example.test")
    client = TestClient(app_with(PLAYER), base_url=PLAYER)
    policy = client.get("/arcade/frame").headers["content-security-policy"]
    ancestors = policy.split("frame-ancestors ")[1].split()
    assert "https://commons.example.test" in ancestors
    assert PLAYER not in ancestors
    assert "connect-src 'self';" in policy and "'unsafe-eval'" not in policy
    script = client.get("/arcade/frame.js").text
    assert '"https://commons.example.test"' in script and PLAYER not in script
    assert "'*'" not in script


class Profiles:
    def profile(self, user_id):
        return {"settings": dict(DEFAULTS), "legacy_settings": DEFAULT_XML}

    def launch(self, user_id, game="sprint", package_digest=None):
        return {"id": "launch", "token": "token"}

    def display_name(self, user_id):
        return {"alice": "Alice B."}.get(user_id)

    def standing(self, user_id, game):
        return {"rank": 4, "half_stars": 2} if (user_id, game) == ("alice", "battle") else None


def bundle(trusted):
    import json
    import tempfile
    from pathlib import Path
    from arcade.package import Package
    root = Path(tempfile.mkdtemp())
    (root / "manifest.json").write_text(json.dumps({"wire_key": "test-package-key", "entry": "game", "origins": {},
                                                    "assets": {}, "callbacks": {}, "frame_rates": [0, 60], "trusted": trusted}))
    return Package(root)


def test_untrusted_games_launch_only_on_the_player_origin(monkeypatch):
    from fastapi import HTTPException
    user = SimpleNamespace(id="alice")
    monkeypatch.delenv("ARCADE_PLAYER_ORIGIN", raising=False)
    with pytest.raises(HTTPException) as error:
        launch(None, user, Profiles(), bundle(False))
    assert error.value.status_code == 503
    legacy = launch(None, user, Profiles(), bundle(True))
    assert legacy["trusted"] is True and "frame" not in legacy
    monkeypatch.setenv("ARCADE_PLAYER_ORIGIN", PLAYER)
    isolated = launch(None, user, Profiles(), bundle(False))
    assert isolated["trusted"] is False
    assert isolated["frame"] == PLAYER + "/arcade/frame"


def test_frame_locks_down_untrusted_movies():
    from pathlib import Path
    script = (Path(__file__).parents[1] / "arcade" / "frame.js").read_text()
    assert "const trusted = launch.trusted === true;" in script
    assert "allowScriptAccess: trusted, allowNetworking: trusted ? 'all' : 'internal'" in script
    assert "openUrlMode: 'deny'" in script


def test_hostile_fixture_is_a_well_formed_avm1_movie():
    movie = hostile_swf("https://api.example.test")
    assert movie[:4] == b"FWS\x08"
    assert struct.unpack("<I", movie[4:8])[0] == len(movie)
    for url in attempts("https://api.example.test").values():
        assert url.encode() + b"\x00\x00_level0\x00\x9a\x01\x00\x80" in movie
    assert b"ExternalInterface" in movie and b"javascript:" in movie


def test_signed_launch_learns_the_rooms_address_only_while_rooms_are_on(monkeypatch):
    from arcade.routes import ROOMS_SOCKET
    monkeypatch.delenv("ARCADE_PLAYER_ORIGIN", raising=False)
    user = SimpleNamespace(id="alice")
    def request(hub):
        return SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(arcade_rooms=hub)))
    off = launch(None, user, Profiles(), bundle(True), request(None))
    assert "rooms" not in off
    assert off["player"] == {"name": "Alice B.", "avatar": "1.gif", "rank": 4, "half_stars": 2}
    on = launch(None, user, Profiles(), bundle(True), request(object()))
    assert on["rooms"] == {**ROOMS_SOCKET, "game": "sprint"}
    assert on["player"] == off["player"]


def test_signed_launch_of_a_trusted_movie_can_report_slow_frames(monkeypatch):
    from arcade.web_profiles import verify_launch_ticket, verify_profile_token
    monkeypatch.delenv("ARCADE_PLAYER_ORIGIN", raising=False)
    payload = launch(None, SimpleNamespace(id="alice"), Profiles(), bundle(True), None)
    claims = verify_launch_ticket(payload["reports"]["root"].split("/")[3])
    assert (claims["user_id"], claims["game"], claims["digest"]) == ("alice", payload["game"], payload["version"])
    assert verify_profile_token(payload["reports"]["token"], expected_game=payload["game"])["user_id"] == "alice"


def test_rooms_launch_carries_a_join_code_and_the_chosen_avatar(monkeypatch):
    from pydantic import ValidationError
    from arcade.routes import LaunchRequest
    monkeypatch.delenv("ARCADE_PLAYER_ORIGIN", raising=False)
    class Chosen(Profiles):
        def profile(self, user_id):
            return {**super().profile(user_id), "avatar": "7.gif"}
    on = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(arcade_rooms=object())))
    code = "a" * 12 + "." + "b-_" * 8
    launched = launch(LaunchRequest(room=code), SimpleNamespace(id="bob"), Chosen(), bundle(True), on)
    assert launched["rooms"]["room"] == code and "rejoin" not in launched["rooms"]
    assert launched["player"] == {"avatar": "7.gif", "rank": 1, "half_stars": 4}
    rejoin = launch(LaunchRequest(room=code, rejoin=True), SimpleNamespace(id="bob"), Chosen(), bundle(True), on)
    assert rejoin["rooms"]["rejoin"] is True
    assert "rejoin" not in launch(LaunchRequest(rejoin=True), SimpleNamespace(id="bob"), Chosen(), bundle(True), on)["rooms"]
    for bad in ["nodot", "a.b.c", "a b.c", "a." + "x" * 65, "<x>.y"]:
        with pytest.raises(ValidationError):
            LaunchRequest(room=bad)


def test_rooms_stream_is_served_and_allowed_on_the_player_origin(monkeypatch):
    from starlette.websockets import WebSocketDisconnect
    from arcade.rooms import launch_keys, sessions
    monkeypatch.setenv("ARCADE_PLAYER_ORIGIN", PLAYER)
    app = app_with(PLAYER)
    app.dependency_overrides[sessions] = lambda: None
    app.dependency_overrides[launch_keys] = lambda: []
    client = TestClient(app, base_url=PLAYER)
    policy = client.get("/arcade/frame").headers["content-security-policy"]
    assert "connect-src 'self';" in policy  # rooms off: no stream named
    app.state.arcade_rooms = object()
    policy = client.get("/arcade/frame").headers["content-security-policy"]
    assert "connect-src 'self' wss://play.example.test/arcade/rooms/stream;" in policy
    # The guard passes the stream on the player host (the off relay then refuses it
    # with its own 4404); the text socket stays a Commons-host route.
    app.state.arcade_rooms = None
    for path, code in [("/arcade/rooms/stream", 4404), ("/arcade/rooms/socket", 1008)]:
        with pytest.raises(WebSocketDisconnect) as closed:
            # TestClient sends Host: testserver for WebSockets whatever its base_url.
            with client.websocket_connect(path, headers={"host": "play.example.test"}) as socket:
                socket.receive_bytes()
        assert closed.value.code == code, path
