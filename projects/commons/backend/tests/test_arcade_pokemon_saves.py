"""The Pokémon web game's saves through its launch ticket, with real PostgREST behind it."""
import json
import time

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from arcade import handheld, player_profiles, pokemon_saves
from arcade.routes import router
from arcade.web_profiles import issue_launch_ticket, issue_profile_token
from tests.test_arcade_db import players
from tests.test_arcade_gen3_save import gen3
from tests.test_arcade_vault import real_database, storage_links, world

__all__ = ["players", "storage_links", "world"]

DIGEST = "a" * 64
GAME = "pokemon-gen1"
REQUESTS = [("GET", "/games"), ("GET", "/games/1/save"), ("PUT", "/games/1/save?based_on=0"), ("POST", "/renew")]


def base(ticket, game=GAME):
    return f"/arcade/w/{ticket}/arcade/{game}/vault"


def profile(user_id, game=GAME):
    return {"X-Profile-Token": issue_profile_token(user_id, game)["token"]}


def progress(slot, note, **about):
    return json.dumps({"cozyG1R": 2, "game": slot, "about": about, "files": {f"saves/{slot}/slot1.lua": f"return {{ note = {note!r} }}"}}).encode()


class Device:
    """One launch, like a phone or a tablet with its own page."""

    def __init__(self, app, user_id, age=0):
        self.http = TestClient(app, base_url="https://play.example.test", headers=profile(user_id))
        self.api = base(issue_launch_ticket(user_id, GAME, DIGEST, started_at=int(time.time()) - age)["ticket"])

    def slots(self):
        return {game["slot"]: game for game in self.http.get(self.api + "/games").json()["games"]}

    def push(self, slot, data, based_on, **values):
        return self.http.put(f"{self.api}/games/{self.slots()[slot]['id']}/save", params={"based_on": based_on, **values}, content=data)

    def saved(self, slot, data, based_on, **values):
        reply = self.push(slot, data, based_on, **values)
        assert reply.status_code == 200, reply.text
        return reply.json()["save"]["id"], reply.json()["current"]

    def load(self, slot):
        reply = self.http.get(f"{self.api}/games/{self.slots()[slot]['id']}/save")
        return reply.content, int(reply.headers["x-cozy-save"])


@pytest.fixture(autouse=True)
def fresh_rate(monkeypatch):
    monkeypatch.setattr(handheld, "pushes", handheld.PushRate())
    monkeypatch.setattr(handheld, "PUSHES_PER_MINUTE", 1000)


@pytest.fixture
def iphone(world):
    return Device(world.http.app, world.alice, age=500)


@pytest.fixture
def ipad(world):
    return Device(world.http.app, world.alice)


def test_only_a_live_launch_of_this_game_works():
    app = FastAPI()
    app.state.mcp_supabase = None
    app.include_router(router, prefix="/arcade")
    http = TestClient(app)
    good = issue_launch_ticket("u-1", GAME, DIGEST)["ticket"]
    other = issue_launch_ticket("u-1", "handheld", DIGEST)["ticket"]
    for ticket, headers in ((other, profile("u-1")), (good, {}), (good, profile("u-2")), (good, profile("u-1", "handheld")), (good + "x", profile("u-1"))):
        for method, path in REQUESTS:
            reply = http.request(method, base(ticket) + path, content=b"x" if method == "PUT" else None, headers=headers)
            assert reply.status_code in (401, 404) and good not in reply.text, (path, reply.status_code)
    for method, path in REQUESTS:
        assert http.request(method, base(good, "handheld") + path, content=b"x", headers=profile("u-1")).status_code == 401


def test_every_route_checks_the_launch():
    assert len(pokemon_saves.router.routes) == len(REQUESTS)
    for route in pokemon_saves.router.routes:
        assert pokemon_saves.launch in [needed.call for needed in route.dependant.dependencies], route.path


@real_database
def test_progress_goes_from_one_device_to_the_other(world, iphone, ipad):
    assert set(iphone.slots()) == {"red", "blue", "yellow", "firered", "explore"}
    assert all(game["save"] is None for game in iphone.slots().values())
    first, current = iphone.saved("firered", progress("firered", "one"), 0)
    assert current is True and ipad.slots()["firered"]["save"]["id"] == first
    assert ipad.load("firered") == (progress("firered", "one"), first)
    second, current = ipad.saved("firered", progress("firered", "two"), first)
    assert current is True and iphone.load("firered") == (progress("firered", "two"), second)
    assert iphone.slots()["explore"]["save"] is None


@real_database
def test_two_devices_with_newer_progress_keep_both(world, iphone, ipad):
    start, _ = iphone.saved("firered", progress("firered", "start"), 0)
    phone, _ = iphone.saved("firered", progress("firered", "phone"), start, chosen=True)
    pad, current = ipad.saved("firered", progress("firered", "pad"), start)
    assert current is False and ipad.load("firered") == (progress("firered", "phone"), phone)
    game = ipad.slots()["firered"]["id"]
    rows = world.http.get(f"/arcade/vault/games/{game}/saves").json()["saves"]
    assert [(row["id"], row["held"], row["current"]) for row in rows][:2] == [(pad, True, False), (phone, False, True)]
    assert ipad.saved("firered", progress("firered", "pad"), phone, chosen=True) == (pad, True)
    assert iphone.load("firered") == (progress("firered", "pad"), pad)
    held = world.http.get(f"/arcade/vault/games/{game}/saves/{phone}/file")
    assert held.content == progress("firered", "phone") and "FireRed.json" in held.headers["content-disposition"]
    assert world.http.post(f"/arcade/vault/games/{game}/saves/{phone}/use").status_code == 200
    assert iphone.load("firered")[1] == phone


@real_database
def test_the_saves_page_lists_only_games_with_progress(world, iphone):
    names = lambda: {game["name"]: game for game in world.http.get("/arcade/vault").json()["games"]}
    iphone.slots()
    assert set(names()) == {"Radical Red (v4.1)"}
    iphone.saved("firered", progress("firered", "one", trainer="ANA", play_seconds=3700), 0)
    game = names()["Pokémon FireRed"]
    assert (game["player"], game["platform"], game["available"], game["uploaded"]) == (GAME, "Cozy Arcade", True, False)
    [row] = world.http.get(f"/arcade/vault/games/{game['id']}/saves").json()["saves"]
    assert row["info"] == {"trainer": "ANA", "play_seconds": 3700} and row["source"] == "play"


@real_database
@pytest.mark.parametrize("data", [b"", b"nope", b"[]", b"[" * 100000, gen3(5), progress("red", "x"), b'{"cozyG1R": 1, "game": "firered"}'])
def test_only_this_slots_own_format_is_kept(world, iphone, data):
    assert iphone.push("firered", data, 0).status_code == 422
    assert iphone.slots()["firered"]["save"] is None and world.files == {}


@real_database
def test_a_save_that_is_too_big_is_refused(world, iphone, monkeypatch):
    monkeypatch.setattr(pokemon_saves, "MAX_BYTES", 60)
    assert iphone.push("firered", progress("firered", "x" * 100), 0).status_code == 413 and world.files == {}


@pytest.mark.parametrize("said", [None, 5, {"trainer": 5, "play_seconds": "x"}, {"trainer": " ", "play_seconds": -1},
                                  {"trainer": "a\nb", "play_seconds": True}, {"trainer": "x" * 17, "play_seconds": 10**9}])
def test_a_wrong_description_is_left_out(said):
    assert pokemon_saves.about("red", json.dumps({"cozyG1R": 2, "game": "red", "about": said}).encode()) == {}


@real_database
def test_emulators_never_see_or_replace_these_saves(world, iphone):
    kept, _ = iphone.saved("firered", progress("firered", "one"), 0)
    game = iphone.slots()["firered"]["id"]
    phone = world.phone
    assert [row["id"] for row in phone.get("/roms").json()["items"]] == [world.rom]
    assert phone.get("/platforms").json() == [{"id": 1, "name": "Game Boy Advance", "rom_count": 1}]
    for path in (f"/roms/{game}", f"/saves?rom_id={game}", f"/play-sessions?rom_id={game}", f"/roms/{game}/content/x.gba"):
        assert phone.get(path).status_code == 404, path
    assert phone.push(game, gen3(5)).status_code == 404 and phone.push(game, b"state", kind="state").status_code == 404
    player = TestClient(world.http.app, base_url="https://play.example.test", headers=profile(world.alice, "handheld"))
    api = base(issue_launch_ticket(world.alice, "handheld", DIGEST)["ticket"], "handheld")
    assert [row["id"] for row in player.get(api + "/games").json()["games"]] == [world.rom]
    assert player.get(f"{api}/games/{game}/save").status_code == 404
    assert player.put(f"{api}/games/{game}/save?based_on={kept}", content=gen3(5)).status_code == 404
    page = world.http
    assert page.post(f"/arcade/vault/games/{game}/saves", content=gen3(5)).status_code == 404
    assert page.post(f"/arcade/vault/games/{world.rom}/saves/carry-over", json={"from_game_id": game}).status_code == 404
    assert page.post(f"/arcade/vault/games/{game}/saves/carry-over", json={"from_game_id": world.rom}).status_code == 404
    assert iphone.http.put(f"{iphone.api}/games/{world.rom}/save?based_on=0", content=progress("firered", "x")).status_code == 404
    assert iphone.http.get(f"{iphone.api}/games/{world.rom}/save").status_code == 404
    assert iphone.load("firered") == (progress("firered", "one"), kept)
    summary = player_profiles._handhelds_summary(world.http.app.state.mcp_supabase and pokemon_saves.SaveVault(world.http.app.state.mcp_supabase), world.alice)
    assert summary["games"] == []


@real_database
def test_a_player_cannot_reach_another_players_progress(world, iphone):
    kept, _ = iphone.saved("explore", json.dumps({"cozyG1R": 2, "game": "explore", "stars": ["town"]}).encode(), 0)
    game = iphone.slots()["explore"]["id"]
    bob = Device(world.http.app, world.bob)
    assert bob.slots()["explore"]["save"] is None and bob.slots()["explore"]["id"] != game
    assert bob.http.get(f"{bob.api}/games/{game}/save").status_code == 404
    assert bob.http.put(f"{bob.api}/games/{game}/save?based_on={kept}", content=progress("explore", "x")).status_code == 404


@real_database
def test_a_renewed_launch_stays_in_this_game(world, iphone):
    renewed = iphone.http.post(iphone.api + "/renew").json()
    assert renewed["vault_api"].endswith(f"/arcade/{GAME}/vault") and renewed["fridge_api"].endswith(f"/arcade/{GAME}/fridge")
    assert iphone.http.get(renewed["vault_api"] + "/games").status_code == 200
