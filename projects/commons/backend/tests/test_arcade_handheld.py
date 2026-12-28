"""The save vault through the browser emulator's launch ticket, with real PostgREST behind it."""
import hashlib
import logging
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from arcade import guest, handheld, save_vault, vault_routes, web_profiles
from arcade.routes import router
from arcade.web_profiles import issue_launch_ticket, issue_profile_token, verify_launch_ticket
from tests.test_arcade_db import players
from tests.test_arcade_gen3_save import gen3
from tests.test_arcade_vault import API, CARTRIDGE, ROM, real_database, send, storage_links, world

__all__ = ["players", "storage_links", "world"]

PLAYER = "https://play.example.test"
DIGEST = "a" * 64
DS_ROM = bytes(0x15C) + b"\x56\xcf" + bytes(162) + b"DS" * 4096


def base(ticket):
    return f"/arcade/w/{ticket}/arcade/handheld/vault"


def profile(user_id, game="handheld"):
    return {"X-Profile-Token": issue_profile_token(user_id, game)["token"]}


class Page:
    def __init__(self, app, user_id, **launch):
        self.http = TestClient(app, base_url=PLAYER, headers=profile(user_id))
        self.api = base(issue_launch_ticket(user_id, "handheld", DIGEST, **launch)["ticket"])

    def get(self, path, **values):
        return self.http.get(self.api + path, **values)

    def games(self):
        return self.get("/games").json()["games"]

    def push(self, game, data, based_on, **values):
        return self.http.put(f"{self.api}/games/{game}/save", params={"based_on": based_on, **values}, content=data)

    def saved(self, game, data, based_on, **values):
        reply = self.push(game, data, based_on, **values)
        assert reply.status_code == 200, reply.text
        return reply.json()["save"]["id"], reply.json()["current"]


@pytest.fixture(autouse=True)
def fresh_rate(monkeypatch):
    monkeypatch.setattr(handheld, "pushes", handheld.PushRate())
    monkeypatch.setattr(handheld, "PUSHES_PER_MINUTE", 1000)


@pytest.fixture
def page(world):
    return Page(world.http.app, world.alice)


def history(world, game=None):
    return world.http.get(f"/arcade/vault/games/{game or world.rom}/saves").json()["saves"]


def age(world, minutes):
    world.sql(f"UPDATE public.arcade_vault_saves SET autosave_since = autosave_since - interval '{minutes} minutes' "
              f"WHERE user_id = '{world.alice}' AND source = 'play'")


REQUESTS = [("GET", "/games"), ("GET", "/games/1/rom"), ("GET", "/games/1/cover"), ("GET", "/games/1/save"), ("PUT", "/games/1/save?based_on=0"), ("POST", "/renew")]


def test_only_a_live_handheld_launch_works():
    app = FastAPI()
    app.state.mcp_supabase = None
    app.include_router(router, prefix="/arcade")
    good = issue_launch_ticket("u-1", "handheld", DIGEST)["ticket"]
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(web_profiles.time, "time", lambda: time.time_ns() / 1e9 - 90000)
        expired = issue_launch_ticket("u-1", "handheld", DIGEST)["ticket"]
        patch.setattr(web_profiles.time, "time", lambda: time.time_ns() / 1e9 - 8 * 86400)
        old_profile = profile("u-1")
    bad = [expired, issue_launch_ticket("u-1", "halo-ce", DIGEST)["ticket"], guest.launch("handheld", DIGEST)["token"],
           web_profiles.issue_profile_token("u-1", "handheld")["token"], good[:-1] + ("A" if good[-1] != "A" else "B"), "abcdEFGH1234_-xy"]
    http = TestClient(app)
    for ticket in bad:
        for method, path in REQUESTS:
            reply = http.request(method, base(ticket) + path, content=b"x" if method == "PUT" else None, headers=profile("u-1"))
            assert reply.status_code == 401, (ticket[:4], path)
            assert ticket not in reply.text
    signed = profile("u-1")["X-Profile-Token"]
    for headers in ({}, {"X-Profile-Token": ""}, {"X-Profile-Token": good}, {"X-Profile-Token": signed[:-2]}, {"Authorization": f"Bearer {signed}"},
                    old_profile, profile("u-2"), profile("u-1", "halo-ce")):
        for method, path in REQUESTS:
            reply = http.request(method, base(good) + path, content=b"x" if method == "PUT" else None, headers=headers)
            assert reply.status_code == 401, (headers, path)
            assert good not in reply.text and signed not in reply.text
    for method, path in REQUESTS:
        assert http.request(method, f"/arcade/s/abcdEFGH1234_-xy/arcade/handheld/vault{path}").status_code in (404, 405)


def test_every_route_checks_the_launch():
    assert len(handheld.router.routes) == len(REQUESTS)
    for route in handheld.router.routes:
        assert handheld.launch in [needed.call for needed in route.dependant.dependencies], route.path


@real_database
def test_the_player_origin_serves_these_routes_and_no_other_part_of_the_vault(world, page):
    path = page.api + "/games"
    assert page.http.get(path).status_code == 200
    assert world.http.get(path).status_code == 404
    assert page.http.get(path, headers={"Authorization": f"Bearer {world.token}", "Cookie": "a=b"}).status_code == 200
    bearer = {"Authorization": f"Bearer {world.token}"}
    for other in ("/arcade/vault", f"/arcade/vault/games/{world.rom}/saves", "/arcade/vault/romm/api/platforms", "/arcade/vault/devices",
                  f"/assets/romm/resources/cozy/{world.rom}/x",
                  page.api.removesuffix("/arcade/handheld/vault") + "/vault", page.api.replace("handheld", "halo-ce") + "/games"):
        assert page.http.get(other, headers=bearer).status_code == 404, other


@real_database
def test_a_save_goes_from_the_browser_to_the_phone_and_back(world, page):
    rom = world.rom
    [game] = page.games()
    assert game == {"id": rom, "name": "Radical Red (v4.1)", "platform": "gba", "sha256": hashlib.sha256(ROM).hexdigest(),
                    "bytes": len(ROM), "playable": True, "save": None, "cover": None}
    assert page.get(f"/games/{rom}/save").status_code == 404
    first = page.push(rom, gen3(5), 0).json()
    assert first["current"] is True and first["save"]["sha256"] == hashlib.sha256(gen3(5)).hexdigest()
    assert world.phone.pull(rom) == gen3(5)
    world.phone.push(rom, gen3(6) + b"clock")
    [game] = page.games()
    got = page.get(f"/games/{rom}/save")
    assert got.content == gen3(6) + b"clock" and got.headers["x-cozy-save"] == str(game["save"]["id"])
    assert game["save"]["sha256"] == hashlib.sha256(got.content).hexdigest()
    assert got.headers["cross-origin-resource-policy"] == "same-origin" and got.headers["cache-control"] == "private, no-store"
    assert page.saved(rom, gen3(7), game["save"]["id"])[1] is True
    assert [save["source"] for save in history(world)] == ["play", "device", "play"]


@real_database
def test_a_save_whose_start_is_no_longer_current_is_kept_beside_it(world, page):
    rom = world.rom
    start, _ = page.saved(rom, gen3(5), 0)
    world.phone.push(rom, gen3(9))
    head = page.games()[0]["save"]["id"]
    mine, current = page.saved(rom, gen3(10), start)
    assert current is False and world.phone.pull(rom) == gen3(9)
    assert [(save["id"], save["held"]) for save in history(world)] == [(mine, True), (head, False), (start, False)]
    assert page.saved(rom, gen3(10), start) == (mine, False)
    assert page.saved(rom, gen3(10), head) == (mine, True)
    assert world.phone.pull(rom) == gen3(10) and len(history(world)) == 3 and len(world.files) == 3
    assert world.http.get("/arcade/vault").json()["games"][0]["held"] == 0


@real_database
def test_the_player_can_choose_a_save_the_counter_calls_older(world, page):
    rom = world.rom
    start, _ = page.saved(rom, gen3(5), 0)
    world.phone.push(rom, gen3(9))
    head = page.games()[0]["save"]["id"]
    mine, _ = page.saved(rom, gen3(6), start)
    assert page.saved(rom, gen3(6), head) == (mine, False)
    assert page.saved(rom, gen3(6), start, chosen=True) == (mine, False)
    assert page.saved(rom, gen3(6), head, chosen=True) == (mine, True)
    assert world.phone.pull(rom) == gen3(6) and len(history(world)) == 3


@real_database
def test_blank_and_older_saves_stay_on_hold(world, page):
    rom = world.rom
    head, _ = page.saved(rom, gen3(5), 0)
    assert page.saved(rom, b"\xff" * 131072, head)[1] is False
    assert page.saved(rom, gen3(5, fill=3), head)[1] is False
    assert page.saved(rom, b"no counter", head)[1] is False
    assert world.phone.pull(rom) == gen3(5) and len(history(world)) == 4


@real_database
@pytest.mark.parametrize("names_the_held_save", [False, True])
def test_a_held_first_save_does_not_block_the_next_one(world, page, names_the_held_save):
    rom = world.rom
    blank, current = page.saved(rom, b"\xff" * 8192, 0)
    assert current is False and page.games()[0]["save"] is None
    again, current = page.saved(rom, bytes(8192), blank if names_the_held_save else 0)
    assert current is False and page.games()[0]["save"] is None
    good, current = page.saved(rom, b"progress", again if names_the_held_save else 0)
    assert current is True and page.games()[0]["save"]["id"] == good and world.phone.pull(rom) == b"progress"
    assert page.saved(rom, b"from the held save", again)[1] is False and world.phone.pull(rom) == b"progress"


@real_database
def test_a_phone_push_is_unchanged_by_what_the_browser_sends(world, page):
    phone, rom = world.phone, world.rom
    old = phone.push(rom, b"one").json()["id"]
    phone.push(rom, b"two")
    assert phone.push(rom, b"one").json()["id"] == old and phone.pull(rom) == b"two"
    head = page.games()[0]["save"]["id"]
    assert page.saved(rom, b"one", head) == (old, True) and phone.pull(rom) == b"one"
    phone.push(rom, b"three")
    assert phone.pull(rom) == b"three"


@real_database
def test_simultaneous_pushes_from_one_start_make_one_current(world):
    rom = world.rom
    pages = [Page(world.http.app, world.alice) for _ in range(8)]
    with ThreadPoolExecutor(8) as pool:
        replies = list(pool.map(lambda n: pages[n].push(rom, b"player %d" % n, 0).json(), range(8)))
    assert [reply["current"] for reply in replies].count(True) == 1
    winner = next(n for n, reply in enumerate(replies) if reply["current"])
    assert world.phone.pull(rom) == b"player %d" % winner and len(history(world)) == len(world.files) == 8


@real_database
def test_simultaneous_copies_of_one_save_make_one_row(world, page):
    with ThreadPoolExecutor(6) as pool:
        replies = list(pool.map(lambda _: page.push(world.rom, b"same", 0).json(), range(6)))
    assert all(reply["current"] for reply in replies) and len({reply["save"]["id"] for reply in replies}) == 1
    assert len(history(world)) == len(world.files) == 1


@real_database
def test_autosaves_take_one_row_every_ten_minutes(world, page, monkeypatch):
    rom = world.rom
    world.phone.push(rom, b"from the phone")
    head = page.games()[0]["save"]["id"]
    monkeypatch.setattr(save_vault, "DAILY_SAVES", 3)
    for count in range(30):
        head, current = page.saved(rom, b"autosave %d" % count, head)
        assert current is True
    assert [save["source"] for save in history(world)] == ["play", "device"] and len(world.files) == 2
    monkeypatch.undo()
    monkeypatch.setattr(handheld, "PUSHES_PER_MINUTE", 1000)
    age(world, 11)
    for count in range(3):
        head, _ = page.saved(rom, b"later %d" % count, head)
    assert len(history(world)) == len(world.files) == 3 and world.phone.pull(rom) == b"later 2"


@real_database
def test_autosaves_never_replace_a_save_from_somewhere_else(world, page):
    rom = world.rom
    other = Page(world.http.app, world.alice, started_at=int(time.time()) - 500)
    head, _ = page.saved(rom, b"first page", 0)
    second, _ = other.saved(rom, b"second page", head)
    third, _ = page.saved(rom, b"first page again", second)
    blank, _ = page.saved(rom, bytes(8192), third)
    picked, _ = page.saved(rom, b"picked", third, chosen=True)
    assert [save["id"] for save in history(world)] == [picked, blank, third, second, head]
    counted = [page.saved(rom, gen3(1), picked)[0]]
    for count in (2, 3):
        counted.append(page.saved(rom, gen3(count), counted[-1])[0])
    assert [save["id"] for save in history(world)][:3] == counted[::-1]


@real_database
def test_an_unanswered_conflict_keeps_one_row_for_the_page(world, page, monkeypatch):
    rom = world.rom
    start, _ = page.saved(rom, b"start", 0)
    assert world.phone.pull(rom) == b"start"
    world.phone.push(rom, b"phone")
    mine, _ = page.saved(rom, b"mine 0", start)
    for count in range(1, 6):
        mine, current = page.saved(rom, b"mine %d" % count, mine)
        assert current is False
    assert [save["id"] for save in history(world)][0] == mine and world.phone.pull(rom) == b"phone"
    assert len(history(world)) == len(world.files) == 2
    monkeypatch.setattr(save_vault, "MAX_PLAY_BYTES", 7)
    assert page.push(rom, b"too long", mine).status_code == 507
    assert [save["id"] for save in history(world)][0] == mine and len(world.files) == 2


@real_database
def test_the_browser_leaves_daily_saves_for_the_phone(world, page, monkeypatch):
    monkeypatch.setattr(save_vault, "DAILY_SAVES", 6)
    head = 0
    for count in range(4):
        head, _ = page.saved(world.rom, gen3(count + 1), head)
    assert page.push(world.rom, gen3(5), head).status_code == 507
    assert [world.phone.push(world.rom, gen3(count)).status_code for count in (6, 7, 8)] == [200, 200, 507]
    assert len(world.files) == 6


@real_database
def test_a_browser_flood_is_slowed_and_never_pushes_out_real_history(world, page, monkeypatch):
    rom = world.rom
    for count in (1, 2, 3):
        save = world.phone.push(rom, gen3(count)).json()["id"]
        world.sql(f"UPDATE public.arcade_vault_saves SET created_at = now() - interval '{10 - count} days' WHERE id = {save}")
    monkeypatch.setattr(save_vault, "MAX_PLAY_BYTES", 3 * 131072)
    head = save
    for count in range(12):
        head, _ = page.saved(rom, gen3(100 + count, trainer_id=666), head)
    assert [save["save_count"] for save in history(world)] == [111, 110, 100, 3, 2, 1] and len(world.files) == 6
    monkeypatch.setattr(handheld, "pushes", handheld.PushRate())
    monkeypatch.setattr(handheld, "PUSHES_PER_MINUTE", 2)
    replies = [page.push(rom, gen3(111, trainer_id=666), head) for _ in range(3)]
    assert [reply.status_code for reply in replies] == [200, 200, 429] and 0 < int(replies[2].headers["retry-after"]) <= 61


@real_database
@pytest.mark.parametrize("chosen", [False, True])
def test_a_flood_on_the_day_of_real_saves_leaves_them(world, page, monkeypatch, chosen):
    rom = world.rom
    first = world.phone.push(rom, b"real 1").json()["id"]
    second, _ = page.saved(rom, b"real 2", first)
    monkeypatch.setattr(save_vault, "MAX_PLAY_BYTES", 54)
    head, _ = page.saved(rom, b"junk 0", second, chosen=True)
    for count in range(15):
        junk, current = page.saved(rom, b"junk %d" % (10 + count), head if chosen else 0, chosen=chosen)
        assert current is chosen
        head = junk if chosen else head
    kept = [save["id"] for save in history(world)]
    assert kept[-2:] == [second, first] and head in kept and len(kept) == len(world.files) == 9
    assert page.saved(rom, b"real 3", head, chosen=True)[1] is True and world.phone.pull(rom) == b"real 3"
    assert [save["id"] for save in history(world)][-2:] == [second, first]


def more_games(world, count):
    return world.sql("INSERT INTO public.arcade_vault_games(user_id, rom_sha256, file_name, platform) SELECT "
                     f"'{world.alice}', lpad(n::text, 64, '0'), n || '.gba', 'gba' FROM generate_series(1, {count}) n RETURNING id").split()


@real_database
def test_current_junk_in_other_games_cannot_drop_or_block_a_phone(world, page, monkeypatch):
    phone, rom = world.phone, world.rom
    monkeypatch.setattr(save_vault, "MAX_TOTAL_BYTES", 18)
    monkeypatch.setattr(save_vault, "MAX_PLAY_BYTES", 12)
    real = [phone.push(rom, b"real %d" % count).json()["id"] for count in (1, 2)]
    games = more_games(world, 4)
    assert [page.push(game, b"junk %d" % n, 0).status_code for n, game in enumerate(games)] == [200, 200, 507, 507]
    assert page.push(rom, b"junk 9", real[1], chosen=True).status_code == 507
    assert [save["id"] for save in history(world)] == real[::-1]
    for count in range(3, 8):
        assert phone.push(rom, b"real %d" % count).status_code == 200 and phone.pull(rom) == b"real %d" % count
    assert len(history(world)) == 3 and history(world)[-1]["id"] == real[0]
    assert phone.push(games[0], b"held").status_code == 200 and phone.pull(games[0]) == b"junk 0"
    assert phone.push(games[0], b"mine").status_code == 200 and phone.pull(games[0]) == b"mine"
    assert page.saved(games[2], b"junk 2", 0)[1] is True


@real_database
def test_a_full_phone_space_never_blocks_the_browser(world, page, monkeypatch):
    phone, rom = world.phone, world.rom
    monkeypatch.setattr(save_vault, "MAX_TOTAL_BYTES", 12)
    monkeypatch.setattr(save_vault, "MAX_PLAY_BYTES", 12)
    games = more_games(world, 3)
    assert [phone.push(game, b"phone%d" % n).status_code for n, game in enumerate(games)] == [200, 200, 507]
    assert phone.push(rom, b"state of any size", "state").status_code == 507
    head = 0
    for count in range(4):
        head, current = page.saved(rom, b"play%d" % count, head, chosen=True)
        assert current is True
    assert len(history(world)) == 2 and [phone.pull(game) for game in games[:2]] == [b"phone0", b"phone1"]


@real_database
def test_a_browser_save_the_phone_also_sends_leaves_the_browsers_space(world, page, monkeypatch):
    phone, rom = world.phone, world.rom
    monkeypatch.setattr(save_vault, "MAX_PLAY_BYTES", 12)
    shared, _ = page.saved(rom, b"shared", 0)
    assert phone.push(rom, b"shared").json()["id"] == shared
    assert [(save["id"], save["source"]) for save in history(world)] == [(shared, "device")]
    head = shared
    for count in range(5):
        head, _ = page.saved(rom, b"later%d" % count, head, chosen=count % 2 == 0)
    assert history(world)[-1]["id"] == shared
    assert page.saved(rom, b"shared", head) == (shared, True)
    assert history(world)[-1]["source"] == "device" and len(history(world)) == len(world.files)


@real_database
def test_a_browser_save_stays_where_it_is_when_the_phone_has_no_room(world, page, monkeypatch):
    phone, rom = world.phone, world.rom
    old, _ = page.saved(rom, b"shared", 0)
    [game] = more_games(world, 1)
    phone.push(game, b"older")
    phone.push(game, b"newer")
    monkeypatch.setattr(save_vault, "MAX_TOTAL_BYTES", 10)
    assert phone.push(rom, b"shared").json()["id"] == old and phone.pull(rom) == b"shared"
    assert [save["source"] for save in history(world)] == ["play"] and len(history(world, game)) == 2
    monkeypatch.setattr(save_vault, "MAX_TOTAL_BYTES", 11)
    assert phone.push(rom, b"shared").json()["id"] == old
    assert [save["source"] for save in history(world)] == ["device"] and len(history(world, game)) == 1 and len(world.files) == 2


@real_database
def test_a_full_vault_replaces_an_autosave_without_dropping_another_save(world, page, monkeypatch):
    rom = world.rom
    world.phone.push(rom, b"ab" * 500)
    head = page.games()[0]["save"]["id"]
    monkeypatch.setattr(save_vault, "MAX_PLAY_BYTES", 1000)
    for count in range(4):
        head, _ = page.saved(rom, b"%dc" % count * 500, head)
    assert len(history(world)) == len(world.files) == 2


@real_database
def test_another_player_sees_none_of_it(world, page, storage_links):
    game = send(world.http, CARTRIDGE).json()["id"]
    save, _ = page.saved(world.rom, gen3(5), 0)
    bob = Page(world.http.app, world.bob)
    assert [entry["name"] for entry in bob.games()] == ["Crystal"]
    for target in (world.rom, game):
        assert bob.get(f"/games/{target}/rom").status_code == 404
        assert bob.get(f"/games/{target}/save").status_code == 404
        assert bob.push(target, gen3(9), save).status_code == 404
        assert bob.push(target, gen3(9), save, chosen=True).status_code == 404
    own = bob.games()[0]["id"]
    assert bob.push(own, b"mine", save).json()["current"] is True
    assert bob.push(own, b"mine too", save, chosen=True).json()["current"] is False
    assert [entry["name"] for entry in page.games()] == ["Added", "Radical Red (v4.1)"]
    assert page.get("/games/0/save").status_code == page.get(f"/games/{2**63}/rom").status_code == 404
    assert world.phone.pull(world.rom) == gen3(5)


@real_database
def test_games_come_from_the_vault_or_from_the_players_own_fridge(world, page, storage_links, monkeypatch):
    game = send(world.http, CARTRIDGE).json()["id"]
    got = page.get(f"/games/{game}/rom")
    assert got.content == CARTRIDGE and got.headers["content-length"] == str(len(CARTRIDGE)) and got.headers["accept-ranges"] == "none"
    assert page.get(f"/games/{world.rom}/rom").content == ROM
    part = page.get(f"/games/{world.rom}/rom", headers={"Range": "bytes=3-5"})
    assert part.status_code == 206 and part.content == ROM[3:6] and part.headers["content-range"] == f"bytes 3-5/{len(ROM)}"

    def down(*_):
        raise vault_routes.STORE_ERRORS[0]("down")
    monkeypatch.setattr(vault_routes, "own_fridge_files", down)
    listed = page.get("/games").json()
    assert listed["fridge"] is False and [entry["playable"] for entry in listed["games"]] == [True]
    assert page.get(f"/games/{world.rom}/rom").status_code == 503
    monkeypatch.setattr(vault_routes, "own_fridge_files", lambda *_: [])
    assert page.get(f"/games/{world.rom}/rom").status_code == 404
    world.files.clear()
    lost = page.get(f"/games/{game}/rom")
    assert lost.status_code == 503 and "example.test" not in lost.text


@real_database
def test_the_shelf_shows_the_players_own_picture(world, page):
    assert page.get("/games").json()["games"][0]["cover"] is None
    world.fridge.add_library(world.alice, "roms-covers", "arcade", [("Radical Red.webp", b"WEBP", "image/webp")])
    world.http.app.state.arcade_fridge_listings = None
    assert page.get("/games").json()["games"][0]["cover"]
    picture = page.get(f"/games/{world.rom}/cover")
    assert picture.content == b"WEBP" and picture.headers["content-type"] == "image/webp"
    assert picture.headers["cross-origin-resource-policy"] == "same-origin"
    assert world.http.get(f"/arcade/w/wl.x/arcade/handheld/vault/games/{world.rom}/cover").status_code in (401, 404)


@real_database
def test_a_storage_link_is_not_logged(world, page, storage_links, caplog, monkeypatch):
    game = send(world.http, CARTRIDGE).json()["id"]
    link = "https://files.example.test/{}?token=link-secret"
    monkeypatch.setattr(type(world.http.app.state.mcp_supabase.storage), "create_signed_url",
                        lambda _self, key, _seconds: {"signedURL": link.format(key)})
    with caplog.at_level(logging.INFO, logger="httpx"):
        assert page.get(f"/games/{game}/rom").content == CARTRIDGE
    assert "files.example.test" in caplog.text and "link-secret" not in caplog.text


@real_database
def test_nintendo_ds_games_and_every_size_of_save(world, page, storage_links):
    http = world.http
    assert send(http, bytes(9000), "Broken.nds").status_code == 422
    game = send(http, DS_ROM, "Homebrew.NDS").json()["id"]
    assert next(entry for entry in page.games() if entry["id"] == game)["platform"] == "nds"
    assert page.get(f"/games/{game}/rom").content == DS_ROM
    assert {"id": 4, "name": "Nintendo DS", "rom_count": 1} in world.phone.get("/platforms").json()
    head = 0
    for size in (512, 8 << 10, 64 << 10, 256 << 10, 512 << 10, 1 << 20, 8 << 20, (8 << 20) + 122):
        data = b"DS" * (size // 2)
        head, current = page.saved(game, data, head)
        assert current is True and page.get(f"/games/{game}/save").content == data
    assert world.phone.pull(game) == data
    assert world.phone.push(game, b"SD" * (4 << 20)).status_code == 200
    assert http.post(f"/arcade/vault/games/{game}/saves", content=b"up" * (1 << 20)).json()["current"] is True
    assert page.push(game, bytes(vault_routes.MAX_DS_SAVE_BYTES + 1), head).status_code == 413
    assert page.push(game, b"", head).status_code == 422
    too_big = b"x" * (vault_routes.MAX_SAVE_BYTES + 1)
    assert page.push(world.rom, too_big, 0).status_code == world.phone.push(world.rom, too_big).status_code == 413
    assert http.post(f"/arcade/vault/games/{world.rom}/saves", content=too_big).status_code == 413


@real_database
def test_a_large_ds_game_in_fridge_is_playable_and_a_large_gba_file_is_not(world, page, monkeypatch):
    monkeypatch.setattr(vault_routes, "MAX_ROM_BYTES", 10)
    monkeypatch.setattr(vault_routes, "MAX_DS_ROM_BYTES", len(DS_ROM))
    world.fridge.add_library(world.alice, "roms-ds", "arcade", [("Big.nds", DS_ROM, "application/octet-stream"),
                                                                ("Too big.nds", DS_ROM + b"x", "application/octet-stream")])
    world.http.app.state.arcade_fridge_listings = None
    assert {game["name"] for game in page.games() if game["playable"]} == {"Big"}


@real_database
def test_a_save_replaced_while_it_is_read_is_read_again(world, page, monkeypatch):
    rom = world.rom
    head, _ = page.saved(rom, b"old", 0)
    real, raced = save_vault.SaveVault.save, []

    def save(self, *args):
        if not raced:
            raced.append(page.saved(rom, b"new", head)[0])
        return real(self, *args)
    monkeypatch.setattr(save_vault.SaveVault, "save", save)
    got = page.get(f"/games/{rom}/save")
    assert got.content == b"new" and got.headers["x-cozy-save"] == str(raced[0])


@real_database
def test_an_old_counted_save_has_no_file_hash_when_it_is_unknown(world, page):
    world.phone.push(world.rom, gen3(5) + b"clock")
    world.sql(f"UPDATE public.arcade_vault_saves SET file_sha256 = NULL WHERE user_id = '{world.alice}'")
    assert page.games()[0]["save"]["sha256"] is None
    world.phone.push(world.rom, gen3(6))
    world.sql(f"UPDATE public.arcade_vault_saves SET file_sha256 = NULL WHERE user_id = '{world.alice}'")
    assert page.games()[0]["save"]["sha256"] == hashlib.sha256(gen3(6)).hexdigest()


@real_database
@pytest.mark.parametrize("change", ["DELETE FROM auth.users", "UPDATE auth.users SET banned_until = now() + interval '1 day'",
                                    "UPDATE auth.users SET deleted_at = now()", "UPDATE auth.users SET is_anonymous = true"])
def test_a_removed_member_cannot_renew(world, page, change):
    page.saved(world.rom, b"mine", 0)
    renewed = page.http.post(f"{page.api}/renew")
    assert renewed.status_code == 200 and page.http.get(renewed.json()["vault_api"] + "/games").status_code == 200
    world.sql(f"{change} WHERE id = '{world.alice}'")
    assert page.http.post(f"{page.api}/renew").status_code == 401
    if change.startswith("DELETE"):
        assert page.get(f"/games/{world.rom}/save").status_code == 404
    elif "banned_until" in change:
        world.sql(f"UPDATE auth.users SET banned_until = now() - interval '1 day' WHERE id = '{world.alice}'")
        assert page.http.post(f"{page.api}/renew").status_code == 200


def test_an_account_check_that_fails_can_be_tried_again(monkeypatch):
    def down(*_):
        raise httpx.ConnectError("down")
    app = FastAPI()
    app.state.mcp_supabase = None
    app.include_router(router, prefix="/arcade")
    monkeypatch.setattr(save_vault.SaveVault, "account_live", down)
    reply = Page(app, "u-1").http.post(base(issue_launch_ticket("u-1", "handheld", DIGEST)["ticket"]) + "/renew")
    assert reply.status_code == 503 and reply.headers["retry-after"] == "5"


@real_database
def test_the_profile_token_is_not_logged(world, page, storage_links, caplog):
    token = page.http.headers["x-profile-token"]
    with caplog.at_level(logging.DEBUG):
        page.saved(world.rom, b"mine", 0)
        assert page.games() and page.get(f"/games/{world.rom}/rom").status_code == page.http.post(f"{page.api}/renew").status_code == 200
        assert page.http.get(page.api + "/games", headers={"X-Profile-Token": token + "x"}).status_code == 401
    assert caplog.text and token not in caplog.text


def test_a_ticket_renews_for_a_week_after_the_launch_and_never_outlives_its_profile_token(monkeypatch):
    app = FastAPI()
    app.state.mcp_supabase = None
    app.include_router(router, prefix="/arcade")
    monkeypatch.setattr(save_vault.SaveVault, "account_live", lambda *_: True)
    now = [time.time()]
    monkeypatch.setattr(web_profiles.time, "time", lambda: now[0])

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime.fromtimestamp(now[0], tz)
    monkeypatch.setattr(web_profiles.jwt.api_jwt, "datetime", Clock)
    http = TestClient(app, base_url=API, headers=profile("u-1"))
    sooner = verify_launch_ticket(issue_launch_ticket("u-1", "handheld", DIGEST)["ticket"])
    assert web_profiles.renew_launch_ticket(sooner, int(now[0]) + 600)["expires_at"] == int(now[0]) + 600
    first = issue_launch_ticket("u-1", "handheld", DIGEST)
    started, api, expires_at = now[0], base(first["ticket"]), first["expires_at"]
    for _ in range(7):
        now[0] += 23 * 3600
        renewed = http.post(f"{api}/renew").json()
        claims = verify_launch_ticket(renewed["vault_api"].split("/")[3])
        assert claims["user_id"] == "u-1" and claims["game"] == "handheld" and claims["started_at"] == int(started)
        assert renewed["fridge_api"] == renewed["vault_api"].replace("/vault", "/fridge")
        assert expires_at < renewed["expires_at"] <= started + 7 * 86400
        api, expires_at = renewed["vault_api"], renewed["expires_at"]
    now[0] = started + 7 * 86400 - 30
    assert http.post(f"{api}/renew").status_code == 401
    assert web_profiles.verify_profile_token(http.headers["x-profile-token"], expected_game="handheld")
    now[0] = started + 7 * 86400 + 1
    assert http.post(f"{api}/renew").status_code == 401
