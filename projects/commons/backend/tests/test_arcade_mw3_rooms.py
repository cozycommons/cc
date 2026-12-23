from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from arcade.mw3_rooms import Mw3RoomHub
from arcade.mw3_rooms import router as rooms_router
from arcade.openbf_relay import router as relay_router
from arcade.openbf_rooms import OpenbfRoomHub, room_store
from arcade.routes import current_user


class Names:
    def display_name(self, user_id):
        return {"alice": "Alice", "bob": "Bob"}.get(user_id)


@pytest.fixture
def env():
    app = FastAPI()
    app.include_router(rooms_router, prefix="/arcade")
    app.include_router(relay_router, prefix="/arcade")
    app.state.arcade_mw3_rooms = Mw3RoomHub(max_rooms=2, max_players=2)
    app.state.arcade_openbf_rooms = OpenbfRoomHub(max_rooms=1)
    active = {}
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id=active["user"])
    app.dependency_overrides[room_store] = Names
    with TestClient(app) as client:
        def as_user(user_id):
            active["user"] = user_id
            return client
        yield SimpleNamespace(client=client, as_user=as_user)


def test_host_picks_map_mode_and_bots_and_only_the_host_changes_them(env):
    room = env.as_user("alice").post("/arcade/mw3/rooms", json={"map": "mp_seatown", "bots": 4}).json()
    assert room["code"].startswith("mw3-seatown-")
    assert room["settings"] == {
        "map": "mp_seatown", "map_label": "Seatown", "mode": "war", "mode_label": "Team Deathmatch", "bots": 4,
    }
    path = f"/arcade/mw3/rooms/{room['code']}"
    assert env.client.patch(path, json={"mode": "dm", "bots": 0}).json()["settings"]["mode"] == "dm"
    assert env.client.patch(path, json={"map": "mp_rust"}).status_code == 400
    assert env.client.patch(path, json={"bots": 11}).status_code == 422
    assert env.as_user("bob").get(path).json()["settings"]["bots"] == 0
    assert env.client.patch(path, json={"bots": 3}).status_code == 403
    assert env.as_user("cara").get(path).json()["detail"] == "This Modern Warfare 3 room is full."


def test_players_meet_on_the_shared_relay(env):
    code = env.as_user("alice").post("/arcade/mw3/rooms").json()["code"]
    host = env.client.get(f"/arcade/mw3/rooms/{code}").json()["relay"]
    guest = env.as_user("bob").get(f"/arcade/mw3/rooms/{code}").json()["relay"]
    with env.client.websocket_connect(f"/arcade/relay/{code}") as a, env.client.websocket_connect(f"/arcade/relay/{code}") as b:
        a.send_json({"t": "hello", "ticket": host["ticket"]})
        assert a.receive_json()["host"] is True
        b.send_json({"t": "hello", "ticket": guest["ticket"]})
        assert b.receive_json()["peers"] == [{"peer_id": 0, "name": "Alice", "host": True}]
        assert a.receive_json()["name"] == "Bob"
        b.send_bytes(b"\x00\x00hi")
        assert a.receive_bytes() == b"\x00\x01hi"
