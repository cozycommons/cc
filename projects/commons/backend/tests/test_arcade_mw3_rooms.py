from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from arcade import fridge_maps
from arcade.mw3_rooms import MAX_WARM_BYTES, Mw3RoomHub, files_for_map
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
        "map": "mp_seatown", "map_label": "Seatown", "mode": "war", "mode_label": "Team Deathmatch",
        "bots": 4, "bot_skill": "normal", "bot_skill_label": "Normal",
    }
    path = f"/arcade/mw3/rooms/{room['code']}"
    assert env.client.patch(path, json={"mode": "dm", "bots": 0}).json()["settings"]["mode"] == "dm"
    assert env.client.patch(path, json={"map": "mp_unknown"}).status_code == 400
    assert env.client.patch(path, json={"bots": 11}).status_code == 422
    assert env.client.patch(path, json={"bot_skill": "hard"}).json()["settings"]["bot_skill_label"] == "Hard"
    assert env.client.patch(path, json={"bot_skill": "veteran"}).status_code == 400
    assert env.as_user("bob").get(path).json()["settings"]["bots"] == 0
    assert env.client.patch(path, json={"bots": 3}).status_code == 403
    assert env.as_user("cara").get(path).json()["detail"] == "This Modern Warfare 3 room is full."


def test_only_the_files_the_map_needs_are_warmed():
    def library(**sizes):
        return {name.replace("__", "."): SimpleNamespace(size=size) for name, size in sizes.items()}

    files = library(
        mp_dome__ff=60, mp_dome_load__ff=1, patch_mp_dome__ff=1, mp_seatown__ff=70, mp_seatown_load__ff=1,
        patch_mp_seatown__ff=1, patch_mp__ff=1, common_mp__ff=49, iw_00__iwd=134, server__cfg=1,
    )
    assert sorted(files_for_map(files, "mp_dome")) == [
        "common_mp.ff", "iw_00.iwd", "mp_dome.ff", "mp_dome_load.ff", "patch_mp.ff", "patch_mp_dome.ff",
    ]
    assert files_for_map(library(mp_dome__ff=1, iw_00__iwd=MAX_WARM_BYTES), "mp_dome") == []
    both = library(
        mp_dome__ff=60, mp_rust__ff=30, mp_rundown__ff=30, common_mp__ff=49, iw_00__iwd=134,
        iw_mw2_mp_rust__iwd=28, iw_mw2_mp_rundown__iwd=60,
    )
    assert sorted(files_for_map(both, "mp_dome")) == ["common_mp.ff", "iw_00.iwd", "mp_dome.ff"]
    assert sorted(files_for_map(both, "mp_rust")) == ["common_mp.ff", "iw_00.iwd", "iw_mw2_mp_rust.iwd", "mp_rust.ff"]


def test_warming_needs_a_known_map_and_is_quiet_without_a_fridge(env):
    client = env.as_user("alice")
    assert client.post("/arcade/mw3/warm", json={"map": "mp_unknown"}).status_code == 400
    assert client.post("/arcade/mw3/warm", json={"map": "mp_dome"}).json() == {"items": [], "missing": []}


class Fridge:
    def __init__(self):
        self.calls = 0
        self.down = False

    def library(self, owner_user_id, app=None):
        self.calls += 1
        if self.down:
            raise httpx.ConnectError("down")
        return [{"id": owner_user_id, "label": "mw2-maps", "owner_user_id": owner_user_id}]

    def members(self, library_id, cursor, limit):
        names = ["main/iw_mw2_mp_rust.iwd", "zone/english/mp_dome.ff", "zone/english/mp_nightshift.ff", "zone/english/mp_rust.ff"]
        return [{"path": path, "size": 1, "sha256": "0" * 64} for path in names if library_id == "alice"]

    def items_between(self, library_id, first, last):
        return []


def test_mw2_maps_are_offered_to_players_who_have_them(env, monkeypatch):
    fridge = env.client.app.state.fridge_store = Fridge()
    clock = SimpleNamespace(now=100.0)
    monkeypatch.setattr(fridge_maps.time, "monotonic", lambda: clock.now)
    own = [{"id": "mp_dome", "label": "Dome"}, {"id": "mp_seatown", "label": "Seatown"}, {"id": "mp_hardhat", "label": "Hardhat"}]
    alice = own + [
        {"id": "mp_rust", "label": "Rust", "note": "Modern Warfare 2"},
        {"id": "mp_nightshift", "label": "Skidrow", "note": "Modern Warfare 2"},
    ]
    assert env.as_user("bob").get("/arcade/mw3/meta").json()["maps"] == own
    for _ in range(5):
        assert env.as_user("alice").get("/arcade/mw3/meta").json()["maps"] == alice
    assert fridge.calls == 2
    fridge.down = True
    clock.now += fridge_maps.LISTING_TTL_SECONDS
    assert env.client.get("/arcade/mw3/meta").json()["maps"] == alice
    assert env.as_user("cara").get("/arcade/mw3/meta").json()["maps"] == own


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


def test_a_kicked_player_is_not_put_back_by_opening_the_room(env):
    code = env.as_user("alice").post("/arcade/mw3/rooms").json()["code"]
    path = f"/arcade/mw3/rooms/{code}"
    env.as_user("bob").get(path)
    env.as_user("alice").post(f"{path}/kick", json={"user_id": "bob"})
    assert env.as_user("bob").get(path).json()["detail"]["code"] == "arcade_room.kicked"
    assert env.client.post(f"{path}/join").status_code == 429
    assert env.as_user("alice").get(path).json()["member_count"] == 1


def test_warm_mw3_map_lists_fridge_once(env, monkeypatch):
    fridge = env.client.app.state.fridge_store = Fridge()
    monkeypatch.setattr(fridge_maps.fridge_routes, "cache_config", lambda _req: None)
    monkeypatch.setattr(fridge_maps.fridge_routes, "maybe_sweep", lambda *_a, **_kw: None)
    monkeypatch.setattr(
        fridge_maps.fridge_routes,
        "open_members",
        lambda _f, _c, _o, _lib, paths, **_kw: [{"path": path, "state": "hot"} for path in paths],
    )
    resp = env.as_user("alice").post("/arcade/mw3/warm", json={"map": "mp_dome"})
    assert resp.status_code == 200
    assert [item["name"] for item in resp.json()["items"]] == ["mp_dome.ff"]
    assert fridge.calls == 1
