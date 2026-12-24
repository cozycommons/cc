import pytest
from fastapi import HTTPException

from arcade.bo1_rooms import Bo1RoomHub, Bo1Settings
from arcade.mw3_rooms import Mw3RoomHub, Mw3Settings
from arcade.openbf_rooms import OpenbfRoomHub, OpenbfSettings

HUBS = [(Bo1RoomHub, Bo1Settings), (Mw3RoomHub, Mw3Settings), (OpenbfRoomHub, OpenbfSettings)]


@pytest.fixture(params=HUBS, ids=["bo1", "mw3", "openbf"])
def room(request):
    make_hub, make_settings = request.param
    now = {"t": 1000.0}
    hub = make_hub(clock=lambda: now["t"])
    code = hub.create(user_id="alice", name="Alice", settings=make_settings())["code"]
    hub.join(code, user_id="bob", name="Bob")
    return hub, code, now


def test_a_long_first_load_keeps_the_room_and_both_seats(room):
    hub, code, now = room
    hub.launch(code, user_id="alice")
    hub.launch(code, user_id="bob")
    now["t"] += 600
    assert hub.relay_attach(code, "alice") is not None
    assert hub.relay_attach(code, "bob") is not None


def test_a_player_who_never_arrives_does_not_hold_the_room_forever(room):
    hub, code, now = room
    hub.launch(code, user_id="alice")
    now["t"] += 901
    hub.sweep()
    assert code not in hub.rooms


def test_leaving_after_the_load_uses_the_normal_grace(room):
    hub, code, now = room
    hub.launch(code, user_id="alice")
    hub.relay_attach(code, "alice")
    hub.relay_detach(code, "alice")
    now["t"] += 181
    hub.sweep()
    assert code not in hub.rooms


def test_only_members_can_hold_a_seat(room):
    hub, code, _ = room
    with pytest.raises(HTTPException) as refused:
        hub.launch(code, user_id="mallory")
    assert refused.value.status_code == 403
