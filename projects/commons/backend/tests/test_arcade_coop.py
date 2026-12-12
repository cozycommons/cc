"""WebRTC Tab-to-Tab Co-op room and signaling tests."""
from __future__ import annotations

from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient

from arcade.coop import CoopHub, coop_hub, router
from commons_account.routes import current_user


def test_coop_room_and_webrtc_signaling_exchange():
    app = FastAPI()
    app.include_router(router, prefix="/arcade")
    hub = CoopHub()
    app.dependency_overrides[coop_hub] = lambda: hub
    client = TestClient(app)

    # Creating room requires sign-in
    assert client.post("/arcade/coop/rooms", json={"game_id": "boxhead-2play"}).status_code == 401

    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")
    created = client.post("/arcade/coop/rooms", json={"game_id": "boxhead-2play", "room": "zombies1"})
    assert created.status_code == 200
    assert created.json()["room"] == "zombies1"
    assert created.json()["game_id"] == "boxhead-2play"

    # Room appears in lobby listing
    rooms = client.get("/arcade/coop/rooms?game_id=boxhead-2play").json()["rooms"]
    assert len(rooms) == 1 and rooms[0]["room"] == "zombies1"

    # Host posts SDP offer + ICE
    r1 = client.post("/arcade/coop/signal", json={"room": "zombies1", "from": "host", "kind": "offer", "payload": {"sdp": "v=0"}})
    r2 = client.post("/arcade/coop/signal", json={"room": "zombies1", "from": "host", "kind": "ice", "payload": {"candidate": "c1"}})
    assert r1.status_code == 200 and r2.status_code == 200

    # Host does not echo its own signals back
    host_poll = client.get("/arcade/coop/signal?room=zombies1&for=host&since=0").json()
    assert host_poll["messages"] == []
    assert host_poll["next"] == 2

    # Guest polls and receives offer + ice
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="bob")
    guest_poll = client.get("/arcade/coop/signal?room=zombies1&for=guest&since=0").json()
    assert [m["kind"] for m in guest_poll["messages"]] == ["offer", "ice"]
    assert guest_poll["next"] == 2

    # Guest posts SDP answer -> Host polls since cursor=2 and gets only the answer
    r3 = client.post("/arcade/coop/signal", json={"room": "zombies1", "from": "guest", "kind": "answer", "payload": {"sdp": "v=ans"}})
    assert r3.status_code == 200
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")
    host_poll2 = client.get("/arcade/coop/signal?room=zombies1&for=host&since=2").json()
    assert len(host_poll2["messages"]) == 1
    assert host_poll2["messages"][0]["kind"] == "answer"
    assert host_poll2["next"] == 3


def test_coop_hub_sweeps_idle_rooms():
    hub = CoopHub(idle_ttl_s=0.0)
    hub.create_room("boxhead-2play", "alice", "Alice", code="oldroom")
    # Next call sweeps rooms older than 0s
    assert hub.list_rooms() == []
