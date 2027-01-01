import json
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qsl, urlsplit

import pytest
from fastapi import Request
from fastapi.testclient import TestClient

from arcade import bo1_rooms, halo_rooms, mw2_rooms, mw3_rooms, openbf_rooms
from arcade.room_base import room_store
from arcade.routes import current_user
from arcade.web_profiles import verify_launch_ticket, verify_profile_token
from tests.routed_app import routed_app

CONTRACT = json.loads(Path(halo_rooms.__file__).with_name("launch_contract.json").read_text())
PLAYER = "https://play.example.test"
API = "https://api.example.test"


def fields(raw, schema):
    pairs = parse_qsl(raw, keep_blank_values=True)
    values = dict(pairs)
    assert len(pairs) == len(values)
    assert set(schema["required"]) <= values.keys() <= set(schema["required"] + schema["optional"])
    return values


@pytest.mark.parametrize(("case", "options"), [
    ("haloMultiplayer", dict(lobby_code="bloodgulch-abc123", map_name="bloodgulch", couch_players=2, phone_aim_help=False)),
    ("haloCoop", dict(lobby_code="a10-abc123", map_name="a10", gametype="coop", difficulty="heroic")),
])
def test_halo_member_launch(monkeypatch, case, options):
    monkeypatch.setenv("ARCADE_PLAYER_ORIGIN", PLAYER)
    bundle = SimpleNamespace(digest="a" * 64, game=lambda game: {"kind": "web_bundle"})
    app = SimpleNamespace(state=SimpleNamespace(arcade_packages=SimpleNamespace(current=lambda: bundle)))
    request = Request({"type": "http", "app": app})
    actual = urlsplit(halo_rooms._member_launch_url(request, "tester", "Rex", "a" * 64, **options))
    schema = CONTRACT[case]
    example = urlsplit(schema["example"])
    ticket = actual.path.split("/")[3]
    assert verify_launch_ticket(ticket)["game"] == "halo-ce"
    assert (actual.scheme, actual.netloc, actual.path.replace(ticket, "wl.tok")) == example[:3]
    assert fields(actual.query, schema["query"]) == dict(parse_qsl(example.query))
    fragment = fields(actual.fragment, schema["hash"])
    assert verify_profile_token(fragment["profile"], expected_game="halo-ce")["display_name"] == "Rex"


@pytest.mark.parametrize(("case", "game", "settings"), [
    ("openbf", "openbf", {"map": "bf2_kas2"}),
    ("mw3", "mw3", {"map": "mp_dome"}),
    ("bo1Zombies", "bo1", {"mode": "zm", "local_players": 2}),
    ("bo1Multiplayer", "bo1", {"mode": "mp", "local_players": 4, "bots": 6}),
    ("mw2", "mw2", {"map": "mp_rust", "gametype": "war", "bots": 6, "bot_difficulty": "regular", "local_players": 2}),
])
def test_room_launch_inputs(monkeypatch, case, game, settings):
    monkeypatch.setenv("ARCADE_PLAYER_ORIGIN", PLAYER)
    app = routed_app(
        (openbf_rooms.router, "/arcade"),
        (mw3_rooms.router, "/arcade"),
        (bo1_rooms.router, "/arcade"),
        (mw2_rooms.router, "/arcade"),
    )
    app.state.arcade_openbf_rooms = openbf_rooms.OpenbfRoomHub()
    app.state.arcade_mw3_rooms = mw3_rooms.Mw3RoomHub()
    app.state.arcade_bo1_rooms = bo1_rooms.Bo1RoomHub()
    app.state.arcade_mw2_rooms = mw2_rooms.Mw2RoomHub()
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="tester")
    app.dependency_overrides[room_store] = lambda: SimpleNamespace(display_name=lambda user_id: "Rex")
    path = f"/arcade/{game}/rooms"
    with TestClient(app, base_url=API) as client:
        created = client.post(path, json=settings)
        assert created.status_code == 200, created.text
        code = created.json()["code"]
        response = client.get(f"{path}/{code}")
        assert response.status_code == 200
        room = response.json()

    schema = CONTRACT[case]
    example = urlsplit(schema["example"])
    query = fields(example.query, schema["query"])
    fragment = fields(example.fragment, schema["hash"])
    assert room["code"] == code
    assert code.rsplit("-", 1)[0] == query["room"].rsplit("-", 1)[0]
    relay = room["relay"]["url"].replace(code, query["room"])
    actual = room["settings"]
    assert actual["map"] == query["map"]
    if game != "mw2":
        assert actual["mode"] == query["gametype" if game == "mw3" else "mode"]
    if game in ("bo1", "mw2"):
        assert relay.replace(room["relay"]["ticket"], "demo") == query["ws"] == query["net_cozy_relay_url"]
        assert room["members"][0]["local_players"] == int(query["local_players"])
        assert room["total_human_players"] == int(query["players"])
        assert room["fridge"]["game_url"] == fragment["web_game_url"]
        assert room["fridge"]["update_url"] == fragment["web_update_url"]
    else:
        assert relay == fragment["relay"]
        assert room["relay"]["ticket"] and room["is_host"] == (fragment["role"] == "host")
    for key in ("bots", "bot_skill", "bot_difficulty", "era", "difficulty", "gametype"):
        if key in query and not (game == "mw3" and key == "gametype"):
            assert str(actual[key]) == query[key]
