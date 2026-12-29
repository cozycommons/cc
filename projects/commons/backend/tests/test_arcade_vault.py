"""The save vault through its page API and Manic EMU's requests, with real PostgREST behind it."""
import asyncio
import base64
import hashlib
import os
import subprocess
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from supabase import create_client

from arcade import save_vault, vault_routes
from arcade.origin import PlayerOriginGuard
from arcade.routes import current_user, current_user_live, router
from fridge import cache as fridge_cache
from tests.dice_test_database import is_isolated_dice_test_database
from tests.routed_app import routed_app
from tests.test_arcade_db import players
from tests.test_arcade_fridge_maps import FakeFridgeStore
from tests.test_arcade_gen3_save import gen3

__all__ = ["players"]

API = "https://api.example.test"
ROMM = "/arcade/vault/romm/api"
ROM = b"ROM" * 1000
real_database = pytest.mark.skipif(
    not is_isolated_dice_test_database(os.environ) or not os.getenv("DICE_TEST_REST_URL"),
    reason="isolated database and PostgREST required",
)


class Files:
    def __init__(self):
        self.held = {}

    def from_(self, bucket):
        assert bucket == "arcade-packages"
        return self

    def upload(self, key, data, file_options):
        assert key not in self.held and file_options == {"content-type": "application/gzip"}
        self.held[key] = data if isinstance(data, bytes) else data.read()

    def create_signed_url(self, key, seconds):
        assert seconds == 60
        return {"signedURL": f"https://files.example.test/{key}"}

    def download(self, key):
        return self.held[key]

    def remove(self, keys):
        for key in keys:
            del self.held[key]


class Database:
    def __init__(self, client):
        self.table, self.rpc, self.storage = client.table, client.rpc, Files()


class Phone:
    def __init__(self, http, token, basic=False):
        self.http = http
        self.headers = {"Authorization": "Basic " + base64.b64encode(f"me:{token}".encode()).decode() if basic else f"Bearer {token}"}

    def get(self, path, **values):
        return self.http.get(ROMM + path, headers=self.headers, **values)

    def push(self, rom_id, data, kind="save", name="Radical Red.sav"):
        return self.http.post(f"{ROMM}/{kind}s?rom_id={rom_id}&overwrite=true", headers=self.headers,
                              files={f"{kind}File": (name, data, "application/octet-stream")})

    def pull(self, rom_id):
        saves = self.get(f"/saves?rom_id={rom_id}").json()
        newest = max(saves, key=lambda save: datetime.fromisoformat(save["updated_at"]))
        return self.get(f"/saves/{newest['id']}/content").content


def another_phone(world):
    return Phone(world.http, world.http.post("/arcade/vault/devices", json={"label": "iPad"}).json()["token"])


@pytest.fixture
def world(players, tmp_path):
    client, (alice, bob), sql = players
    fridge = FakeFridgeStore(tmp_path)
    fridge.add_library(alice, "roms", "arcade", [("gba/Radical Red (v4.1).gba", ROM, "application/octet-stream"),
                                                 ("notes.txt", b"hi", "text/plain")])
    fridge.add_library(bob, "roms", "arcade", [("Crystal.gbc", b"BOB", "application/octet-stream")], shared_with=[alice])
    fridge.add_library(alice, "photos", "arcade", [("Not a rom library.gba", b"NO", "application/octet-stream")])
    app = routed_app((router, "/arcade"), (vault_routes.manic_covers, ""))
    app.state.mcp_supabase = Database(client)
    app.state.fridge_store = fridge
    app.state.fridge_cache = fridge_cache.CacheConfig(
        directory=tmp_path, max_bytes=10 << 20, max_item_bytes=4 << 20, ticket_secret=b"test-secret-32-bytes-long-enough", content_origin=None)
    app.add_middleware(PlayerOriginGuard, origin="https://play.example.test")
    who = SimpleNamespace(id=alice)
    app.dependency_overrides[current_user] = app.dependency_overrides[current_user_live] = lambda: who
    http = TestClient(app, base_url=API)
    token = http.post("/arcade/vault/devices", json={"label": "iPhone"}).json()["token"]
    phone = Phone(http, token)
    return SimpleNamespace(http=http, phone=phone, token=token, who=who, alice=alice, bob=bob, sql=sql, fridge=fridge,
                           files=app.state.mcp_supabase.storage.held, rom=phone.get("/roms").json()["items"][0]["id"])


@pytest.mark.parametrize("header", [None, "Bearer nope", "Basic !!", "Bearer cozysave_" + "a" * 42, "Bearer é"])
def test_bad_passwords_never_reach_the_database(header):
    app = routed_app((router, "/arcade"))
    app.state.mcp_supabase = None
    headers = {} if header is None else {"Authorization": header.encode("latin-1")}
    for method, path in [("GET", "/platforms"), ("GET", "/saves?rom_id=1"), ("POST", "/saves?rom_id=1"), ("PUT", "/roms/1")]:
        assert TestClient(app).request(method, ROMM + path, headers=headers).status_code == 401


def test_every_romm_route_needs_a_device_password():
    for route in vault_routes.romm.routes:
        assert vault_routes.device_user in [needed.call for needed in route.dependant.dependencies], route.path


@real_database
def test_manic_finds_and_downloads_only_the_players_own_roms(world):
    phone = world.phone
    assert phone.get("/platforms").json() == [{"id": 1, "name": "Game Boy Advance", "rom_count": 1}]
    page = phone.get("/roms?platform_ids=1&platform_id=1&limit=250&offset=0").json()
    assert page["total"] == 1 and page["items"][0]["fs_name"] == "Radical Red (v4.1).gba"
    assert phone.get("/roms?search_term=crystal").json()["items"] == []
    assert phone.get(f"/roms/{world.rom}").json()["fs_size_bytes"] == len(ROM)
    assert phone.get(f"/roms/{world.rom}/content/Radical%20Red%20(v4.1).gba").content == ROM
    assert Phone(world.http, world.token, basic=True).get("/platforms").status_code == 200


@real_database
def test_an_older_push_is_kept_but_never_replaces_the_current_save(world):
    phone, rom = world.phone, world.rom
    first, second = gen3(5), gen3(6, played=(13, 0, 0))
    assert phone.get(f"/saves?rom_id={rom}").json() == []
    pushed = phone.push(rom, first).json()
    assert pushed["file_name"] == "Radical Red.sav" and pushed["download_path"] == f"{ROMM}/saves/{pushed['id']}/content"
    assert phone.get(f"/saves?rom_id={rom}").json() == [pushed]
    newest = phone.push(rom, second).json()
    assert phone.push(rom, first).json()["id"] == pushed["id"]
    assert phone.pull(rom) == second
    assert phone.push(rom, second).json() == newest
    branch = phone.push(rom, gen3(6, played=(12, 59, 0), fill=7)).json()
    assert branch["id"] not in (pushed["id"], newest["id"])
    assert phone.push(rom, b"\xff" * 131072).status_code == 200
    assert phone.pull(rom) == second
    history = world.http.get(f"/arcade/vault/games/{rom}/saves").json()["saves"]
    assert [(save["save_count"], save["current"], save["held"]) for save in history] == [
        (None, False, True), (6, False, True), (6, True, False), (5, False, False)]
    assert history[2]["info"] == {"trainer": "Red", "play_seconds": 46800}
    assert len(world.files) == 4
    assert world.http.get("/arcade/vault").json()["games"][0]["held"] == 2


@real_database
def test_restoring_makes_the_old_save_newest_for_every_device(world):
    phone, rom, http = world.phone, world.rom, world.http
    old = phone.push(rom, gen3(5)).json()
    new = phone.push(rom, gen3(6)).json()
    assert http.post(f"/arcade/vault/games/{rom}/saves/{old['id']}/use").status_code == 200
    now = phone.get(f"/saves?rom_id={rom}").json()[0]
    assert now["id"] == old["id"] and datetime.fromisoformat(now["updated_at"]) > datetime.fromisoformat(new["updated_at"])
    assert phone.pull(rom) == gen3(5)
    assert http.get(f"/arcade/vault/games/{rom}/saves/{new['id']}/file").content == gen3(6)
    held = phone.push(rom, gen3(5, fill=9)).json()
    assert http.post(f"/arcade/vault/games/{rom}/saves/{held['id']}/dismiss").status_code == 200
    assert http.get("/arcade/vault").json()["games"][0]["held"] == 0
    assert phone.pull(rom) == gen3(5)


@real_database
def test_a_new_trainer_and_a_game_without_a_counter_go_through(world):
    phone, rom = world.phone, world.rom
    phone.push(rom, b"plain save one")
    phone.push(rom, b"plain save two")
    assert phone.pull(rom) == b"plain save two"
    phone.push(rom, gen3(50))
    phone.push(rom, gen3(1, trainer_id=77))
    assert phone.pull(rom) == gen3(1, trainer_id=77)


@real_database
def test_the_rest_of_a_manic_push(world):
    phone, rom, http = world.phone, world.rom, world.http
    assert http.put(f"{ROMM}/roms/{rom}", headers=phone.headers, data={"name": "x"},
                    files={"artwork": ("a.png", b"png")}).status_code == 200
    assert http.put(f"{ROMM}/roms/{rom}/props?update_last_played=true", headers=phone.headers, json={}).status_code == 200
    first = phone.push(rom, b"state one", "state", "slot1.manicstate").json()
    again = phone.push(rom, b"state two", "state", "slot1.manicstate").json()
    assert first["id"] == again["id"] and len(world.files) == 1
    assert http.get(again["download_path"], headers=phone.headers).content == b"state two"
    assert len(phone.get(f"/states?rom_id={rom}").json()) == 1
    assert phone.get(f"/saves?rom_id={rom}").json() == []
    for _ in range(2):
        assert http.post(f"{ROMM}/play-sessions", headers=phone.headers, json={"sessions": [
            {"rom_id": rom, "start_time": "2026-12-23T00:00:00Z", "end_time": "2026-12-23T00:01:00Z", "duration_ms": 60000},
        ]}).status_code == 201
    assert http.post(f"{ROMM}/play-sessions", headers=phone.headers, json={"sessions": [
        {"rom_id": rom + 10**9, "duration_ms": 5}]}).status_code == 201
    assert [entry["duration_ms"] for entry in phone.get(f"/play-sessions?rom_id={rom}").json()] == [120000]


@real_database
def test_another_player_sees_none_of_it(world):
    rom, http = world.rom, world.http
    save = world.phone.push(rom, gen3(5)).json()["id"]
    state = world.phone.push(rom, b"state", "state", "a.manicstate").json()["id"]
    device = http.get("/arcade/vault").json()["devices"][0]["id"]
    world.who.id = world.bob
    bob = Phone(http, http.post("/arcade/vault/devices", json={"label": "Bob"}).json()["token"])
    for path in (f"/roms/{rom}", f"/roms/{rom}/content/x.gba", f"/saves?rom_id={rom}", f"/states?rom_id={rom}",
                 f"/saves/{save}/content", f"/states/{state}/content", f"/play-sessions?rom_id={rom}"):
        assert bob.get(path).status_code == 404, path
    assert bob.push(rom, gen3(9)).status_code == 404
    assert bob.push(rom, b"x", "state").status_code == 404
    assert http.put(f"{ROMM}/roms/{rom}/props", headers=bob.headers).status_code == 404
    page = f"/arcade/vault/games/{rom}/saves"
    assert [http.get(page).status_code, http.get(f"{page}/{save}/file").status_code, http.post(page, content=b"x").status_code,
            http.post(f"{page}/{save}/use").status_code, http.post(f"{page}/{save}/dismiss").status_code,
            http.delete(f"/arcade/vault/devices/{device}").status_code] == [404] * 6
    assert [game["name"] for game in http.get("/arcade/vault").json()["games"]] == ["Crystal"]
    own = bob.get("/roms").json()["items"][0]["id"]
    assert http.post(f"/arcade/vault/games/{own}/saves/{save}/use").status_code == 404
    assert http.get(f"/arcade/vault/games/{own}/saves/{save}/file").status_code == 404
    assert len(world.files) == 2


@real_database
def test_removing_a_device_stops_it_at_once_and_its_password_is_never_shown_again(world):
    overview = world.http.get("/arcade/vault").json()
    assert overview["devices"][0]["last_used_at"] and world.token not in str(overview)
    assert world.sql(f"SELECT count(*) FROM public.arcade_vault_tokens WHERE token_hash = '{world.token}'") == "0"
    assert world.http.delete(f"/arcade/vault/devices/{overview['devices'][0]['id']}").status_code == 200
    assert world.phone.get("/platforms").status_code == 401


@real_database
def test_limits_leave_nothing_behind(world, monkeypatch):
    phone, rom = world.phone, world.rom
    phone.push(rom, gen3(5))
    monkeypatch.setattr(save_vault, "DAILY_SAVES", 1)
    assert phone.push(rom, gen3(6)).status_code == 507
    assert phone.push(rom, gen3(5)).status_code == 200
    monkeypatch.setattr(save_vault, "MAX_STATES_PER_GAME", 0)
    assert phone.push(rom, b"state", "state").status_code == 507
    assert phone.push(rom, b"x" * (vault_routes.MAX_SAVE_BYTES + 1)).status_code == 413
    assert phone.push(rom, b"x" * (vault_routes.MAX_UPLOAD_BYTES + 1)).status_code == 413
    assert phone.push(rom, b"").status_code == 422
    assert len(world.files) == 1


@real_database
def test_a_full_vault_drops_the_newest_save_that_is_not_current(world, monkeypatch):
    phone, rom, http = world.phone, world.rom, world.http
    page = f"/arcade/vault/games/{rom}/saves"
    first = phone.push(rom, gen3(1)).json()["id"]
    for count in (2, 3):
        phone.push(rom, gen3(count))
    http.post(f"{page}/{first}/use")
    assert phone.pull(rom) == gen3(1)
    monkeypatch.setattr(save_vault, "MAX_TOTAL_BYTES", 3 * 131072)
    assert phone.push(rom, gen3(4)).status_code == 200
    assert [save["save_count"] for save in http.get(page).json()["saves"]] == [4, 2, 1]
    assert len(world.files) == 3 and phone.pull(rom) == gen3(4)
    monkeypatch.setattr(save_vault, "MAX_TOTAL_BYTES", 131072)
    assert phone.push(rom, gen3(5)).status_code == 507
    assert len(world.files) == 3 and phone.pull(rom) == gen3(4)


@real_database
def test_a_save_dropped_while_it_is_sent_again_is_still_stored(world, monkeypatch):
    monkeypatch.setattr(save_vault.SaveVault, "_has_save", lambda *_: True)
    world.phone.push(world.rom, gen3(1))
    assert world.phone.pull(world.rom) == gen3(1)

    def fails(*_, **__):
        raise httpx.ConnectError("down")
    with monkeypatch.context() as patch:
        patch.setattr(Files, "upload", fails)
        with pytest.raises(httpx.ConnectError):
            world.phone.push(world.rom, gen3(2))
    assert world.phone.pull(world.rom) == gen3(1) and len(world.files) == 1
    world.phone.push(world.rom, gen3(2))
    assert world.phone.pull(world.rom) == gen3(2) and len(world.files) == 2


@real_database
def test_a_replaced_state_has_the_hash_of_its_new_file(world):
    for data in (b"state one", b"state two"):
        state = world.phone.push(world.rom, data, "state", "slot1.manicstate").json()["id"]
        assert world.sql(f"SELECT file_sha256 FROM public.arcade_vault_saves WHERE id = {state}") == hashlib.sha256(data).hexdigest()


@real_database
def test_a_blank_save_never_becomes_current(world):
    phone, rom = world.phone, world.rom
    for blank in (b"\xff" * 131072, b"\0" * 32768 + b"\x07" * 16):
        assert phone.push(rom, blank).status_code == 200
    assert phone.get(f"/saves?rom_id={rom}").json() == []
    phone.push(rom, gen3(1))
    assert phone.pull(rom) == gen3(1)


@real_database
def test_older_history_is_reachable(world, monkeypatch):
    for module in (save_vault, vault_routes):
        monkeypatch.setattr(module, "HISTORY_SHOWN", 2)
    for count in (1, 2, 3):
        world.phone.push(world.rom, gen3(count))
    page = f"/arcade/vault/games/{world.rom}/saves"
    newest = world.http.get(page).json()
    oldest = world.http.get(f"{page}?before={newest['saves'][-1]['id']}").json()
    assert [save["save_count"] for save in newest["saves"] + oldest["saves"]] == [3, 2, 1]
    assert newest["more"] is True and oldest["more"] is False


@real_database
def test_two_devices_pushing_at_once_keep_both_saves(world):
    with ThreadPoolExecutor(8) as pool:
        replies = list(pool.map(lambda count: world.phone.push(world.rom, gen3(count)).status_code, range(1, 9)))
    assert replies == [200] * 8
    assert world.phone.pull(world.rom) == gen3(8)
    assert len(world.http.get(f"/arcade/vault/games/{world.rom}/saves").json()["saves"]) == 8


@real_database
@pytest.mark.parametrize("one,two,missed,later", [
    (b"plain one", b"plain two", b"plain older", b"plain later"),
    (gen3(5), gen3(6), gen3(9, fill=9), gen3(10, fill=9)),
])
def test_a_phone_that_missed_a_newer_save_is_held_until_it_loads_that_one(world, one, two, missed, later):
    phone, tablet, rom, http = world.phone, another_phone(world), world.rom, world.http
    phone.push(rom, one)
    assert tablet.pull(rom) == one
    phone.push(rom, two)
    tablet.push(rom, missed)
    assert phone.pull(rom) == two
    history = http.get(f"/arcade/vault/games/{rom}/saves").json()["saves"]
    assert [(save["current"], save["held"]) for save in history] == [(False, True), (True, False), (False, False)]
    tablet.push(rom, later)
    assert phone.pull(rom) == two
    assert tablet.pull(rom) == two
    tablet.push(rom, later + b"!" if later == b"plain later" else gen3(11))
    assert phone.pull(rom) == (b"plain later!" if later == b"plain later" else gen3(11))


@real_database
def test_two_phones_pushing_at_once_leave_one_current_and_one_held(world):
    phones = [world.phone, another_phone(world)]
    world.phone.push(world.rom, b"start")
    for phone in phones:
        assert phone.pull(world.rom) == b"start"
    with ThreadPoolExecutor(2) as pool:
        list(pool.map(lambda n: phones[n].push(world.rom, b"phone %d" % n), range(2)))
    history = world.http.get(f"/arcade/vault/games/{world.rom}/saves").json()["saves"]
    assert [(save["current"], save["held"]) for save in history] == [(False, True), (True, False), (False, False)]


@real_database
def test_a_phone_in_step_is_not_stuck_after_sending_an_old_save_again(world):
    phone, rom = world.phone, world.rom
    phone.push(rom, b"one")
    phone.push(rom, b"two")
    phone.push(rom, b"one")
    assert phone.pull(rom) == b"two"
    phone.push(rom, b"one")
    phone.push(rom, b"three")
    assert phone.pull(rom) == b"three"
    phone.push(rom, gen3(5))
    phone.push(rom, gen3(4, fill=9))
    phone.push(rom, gen3(6, fill=9))
    assert phone.pull(rom) == gen3(6, fill=9)


@real_database
def test_a_load_that_is_not_recorded_still_reaches_the_phone(world, monkeypatch):
    phone, tablet, rom = world.phone, another_phone(world), world.rom
    phone.push(rom, b"one")
    call = save_vault.SaveVault._call

    def flaky(self, name, values):
        if name == "arcade_vault_device_has":
            raise httpx.ConnectError("down")
        return call(self, name, values)
    with monkeypatch.context() as outage:
        outage.setattr(save_vault.SaveVault, "_call", flaky)
        assert tablet.pull(rom) == b"one"
    tablet.push(rom, b"two")
    assert phone.pull(rom) == b"one"


@real_database
def test_the_upgrade_keeps_a_lone_phone_going_and_guesses_nothing_for_two(world):
    migration = (Path(__file__).parents[1] / "migrations/0122_dice_arcade_device_saves.sql").read_text()
    start = migration.index("INSERT INTO public.arcade_vault_device_saves(")
    backfill = migration[start:migration.index(";", start) + 1]
    phone, rom = world.phone, world.rom

    def upgrade():
        world.sql("DELETE FROM public.arcade_vault_device_saves")
        world.sql(backfill)
        return world.sql("SELECT count(*) FROM public.arcade_vault_device_saves")
    phone.push(rom, b"one")
    assert upgrade() == "1"
    phone.push(rom, b"two")
    assert phone.pull(rom) == b"two"
    world.http.post(f"/arcade/vault/games/{rom}/saves", content=b"from the page")
    assert upgrade() == "0"
    phone.pull(rom)
    phone.push(rom, b"three")
    another_phone(world)
    assert upgrade() == "0"
    phone.push(rom, b"four")
    assert phone.pull(rom) == b"three"


@real_database
def test_choosing_a_held_save_lets_its_phone_go_on(world):
    phone, tablet, rom, http = world.phone, another_phone(world), world.rom, world.http
    phone.push(rom, b"phone")
    held = tablet.push(rom, b"tablet").json()["id"]
    assert phone.pull(rom) == b"phone"
    assert http.post(f"/arcade/vault/games/{rom}/saves/{held}/use").status_code == 200
    tablet.push(rom, b"tablet later")
    assert tablet.pull(rom) == b"tablet later"


@real_database
def test_a_phone_cannot_undo_a_restore_or_a_browser_save_it_never_loaded(world):
    phone, rom, http = world.phone, world.rom, world.http
    first = phone.push(rom, b"first").json()["id"]
    phone.push(rom, b"second")
    assert http.post(f"/arcade/vault/games/{rom}/saves/{first}/use").status_code == 200
    phone.push(rom, b"third")
    assert phone.pull(rom) == b"first"
    assert http.post(f"/arcade/vault/games/{rom}/saves", content=b"from the page").json()["current"] is True
    phone.push(rom, b"fourth")
    assert phone.pull(rom) == b"from the page"
    phone.push(rom, b"fifth")
    assert phone.pull(rom) == b"fifth"


@real_database
def test_what_a_phone_has_is_only_kept_for_its_own_player(world):
    save = world.phone.push(world.rom, b"mine").json()["id"]
    count = "SELECT count(*) FROM public.arcade_vault_device_saves"
    assert world.sql(count) == "1"
    device = world.sql(f"SELECT id FROM public.arcade_vault_tokens WHERE user_id = '{world.alice}'")
    world.sql("DELETE FROM public.arcade_vault_device_saves")
    world.who.id = world.bob
    bob = another_phone(world)
    theirs = bob.get("/roms").json()["items"][0]["id"]
    other = bob.push(theirs, b"theirs").json()["id"]
    world.sql("DELETE FROM public.arcade_vault_device_saves")
    world.who.id = world.alice
    for user, game, kept in [(world.bob, world.rom, save), (world.bob, theirs, other), (world.alice, theirs, other),
                             (world.alice, theirs, save), (world.alice, world.rom, other)]:
        world.sql(f"SELECT public.arcade_vault_device_has('{user}', '{device}', {game}, {kept}, true)")
    assert world.sql(count) == "0"
    assert world.phone.pull(world.rom) == b"mine" and world.sql(count) == "1"
    assert world.http.delete(f"/arcade/vault/devices/{device}").status_code == 200
    assert world.sql(count) == "0"


@pytest.mark.parametrize("picture, game", [
    ("Radical Red.png", "Pokemon Radical Red (v4.1).gba"), ("Pokémon FireRed Version.jpg", "1636 - Pokemon FireRed (USA) [!].gba"),
    ("red.webp", "Pokemon - Red Version (USA, Europe) (SGB Enhanced).gb"), ("RADICAL_RED 4.1.PNG", "radical-red.gba"),
    ("ポケモン.png", "ポケモン.gb"),
])
def test_a_picture_finds_its_game_by_name(picture, game):
    asset = SimpleNamespace(name=picture)
    pictures = {name: asset for name in vault_routes.picture_names(picture) if name}
    assert vault_routes.cover_of({"file_name": game}, pictures) is asset


@pytest.mark.parametrize("picture, game", [("Red.png", "Radical Red.gba"), ("FireRed.png", "Red.gb"), ("(USA).png", "[!].gba"),
                                           ("Pokemon.png", "Version.gba")])
def test_a_picture_is_never_used_for_another_game(picture, game):
    pictures = {name: picture for name in vault_routes.picture_names(picture) if name}
    assert vault_routes.cover_of({"file_name": game}, pictures) is None


@real_database
def test_a_picture_in_fridge_shows_on_the_page_and_on_the_phone(world):
    page, phone = world.http, world.phone
    assert page.get("/arcade/vault").json()["games"][0]["cover"] is None
    assert "path_cover_large" not in phone.get(f"/roms/{world.rom}").json()
    assert page.get(f"/arcade/vault/games/{world.rom}/cover").status_code == 404
    world.fridge.add_library(world.bob, "roms-shared", "arcade", [("Radical Red.png", b"BOBS", "image/png")], shared_with=[world.alice])
    world.fridge.add_library(world.alice, "roms-covers", "arcade", [("Radical Red.png", b"PNG", "image/png"),
                                                                     ("Radical Red (v4.1).svg", b"<svg/>", "image/svg+xml")])
    page.app.state.arcade_fridge_listings = None
    row = page.get("/arcade/vault").json()["games"]
    assert len(row) == 1 and row[0]["cover"]
    picture = page.get(f"/arcade/vault/games/{world.rom}/cover")
    assert picture.content == b"PNG" and picture.headers["content-type"] == "image/png"
    assert picture.headers["x-content-type-options"] == "nosniff" and "no-store" in picture.headers["cache-control"]

    address = phone.get(f"/roms/{world.rom}").json()["path_cover_large"]
    assert phone.get("/roms").json()["items"][0]["path_cover_large"] == address
    assert page.get(address, headers=phone.headers).content == b"PNG"
    assert page.get(address).status_code == 401
    world.who.id = world.bob
    other = page.post("/arcade/vault/devices", json={"label": "Bob"}).json()["token"]
    assert page.get(address, headers=Phone(page, other).headers).status_code == 404
    assert page.get(f"/arcade/vault/games/{world.rom}/cover").status_code == 404


@real_database
def test_a_test_account_plays_its_owners_games_and_nobody_elses(world):
    for library in world.fridge.libraries:
        world.fridge.grants[library["id"]] = {world.bob}
    carol = str(uuid4())
    world.fridge.add_library(carol, "roms", "arcade", [("Carols.gba", b"CAROL", "application/octet-stream")], shared_with=[world.bob])
    world.who.id = world.bob

    def names():
        world.http.app.state.arcade_fridge_listings = None
        return sorted(game["name"] for game in world.http.get("/arcade/vault").json()["games"] if game["available"])

    assert names() == ["Crystal"]
    world.fridge.testers[world.bob] = world.alice
    assert names() == ["Crystal", "Radical Red (v4.1)"]
    phone = another_phone(world)
    radical = next(rom for rom in phone.get("/roms").json()["items"] if rom["fs_name"].startswith("Radical"))
    assert phone.get(f"/roms/{radical['id']}/content/x.gba").content == ROM
    assert radical["id"] != world.rom
    assert phone.push(radical["id"], gen3(5)).status_code == 200
    for library in world.fridge.libraries:
        world.fridge.grants[library["id"]] = set()
    assert phone.get(f"/roms/{radical['id']}/content/x.gba").status_code == 404
    world.who.id = world.alice
    assert [game["saved_at"] for game in world.http.get("/arcade/vault").json()["games"]] == [None]


@real_database
def test_saves_outlive_the_rom_and_a_fridge_outage(world, monkeypatch):
    phone, rom = world.phone, world.rom
    phone.push(rom, gen3(5))
    world.fridge.libraries.clear()
    monkeypatch.setattr(vault_routes, "own_fridge_files", lambda *_: [])
    assert phone.pull(rom) == gen3(5)
    assert phone.get("/roms").json()["items"] == []
    assert world.http.get("/arcade/vault").json()["games"][0]["available"] is False

    def down(*_):
        raise vault_routes.STORE_ERRORS[0]("down")
    monkeypatch.setattr(vault_routes, "own_fridge_files", down)
    assert phone.pull(rom) == gen3(5)
    assert phone.get("/roms").status_code == 503
    overview = world.http.get("/arcade/vault").json()
    assert overview["fridge"] is False and overview["games"][0]["name"] == "Radical Red (v4.1)"
    assert overview["games"][0]["cover"] is None
    assert world.http.get(f"/arcade/vault/games/{rom}/cover").status_code == 404


@real_database
def test_a_save_uploaded_from_the_page_reaches_the_phone(world):
    reply = world.http.post(f"/arcade/vault/games/{world.rom}/saves", content=gen3(4))
    assert reply.json()["current"] is True
    assert world.phone.pull(world.rom) == gen3(4)
    assert world.phone.get(f"/saves?rom_id={world.rom}").json()[0]["file_name"] == "Radical Red (v4.1).sav"


CARTRIDGE = bytes(0xB2) + b"\x96" + os.urandom(3 * 1024 * 1024)


def send(http, data, name="Added.gba", *, part=2 * 1024 * 1024, sha=None):
    upload = str(uuid4())
    for offset in range(0, len(data), part):
        reply = http.put(f"/arcade/vault/uploads/{upload}?offset={offset}", content=data[offset:offset + part])
        if reply.status_code != 200:
            return reply
    return http.post("/arcade/vault/games", json={"upload_id": upload, "name": name, "sha256": sha or hashlib.sha256(data).hexdigest()})


@pytest.fixture
def storage_links(world, monkeypatch):
    def serve(request):
        assert "authorization" not in request.headers
        data = world.files.get(request.url.path[1:])
        return httpx.Response(404) if data is None else httpx.Response(200, stream=httpx.ByteStream(data))
    real = httpx.Client
    monkeypatch.setattr(save_vault.httpx, "Client", lambda **options: real(transport=httpx.MockTransport(serve), **options))


@real_database
def test_a_game_added_on_the_page_reaches_the_phone_without_fridge(world, storage_links, monkeypatch):
    http, phone = world.http, world.phone
    game = send(http, CARTRIDGE).json()["id"]
    assert send(http, CARTRIDGE, "Again.gba").json()["id"] == game and len(world.files) == 1
    assert next(iter(world.files)).startswith(f"save-vault/{world.alice}/roms/")

    def down(*_):
        raise vault_routes.STORE_ERRORS[0]("down")
    monkeypatch.setattr(vault_routes, "own_fridge_files", down)
    assert [(rom["fs_name"], rom["fs_size_bytes"]) for rom in phone.get("/roms").json()["items"]] == [("Added.gba", len(CARTRIDGE))]
    got = phone.get(f"/roms/{game}/content/Added.gba")
    assert got.content == CARTRIDGE and got.headers["content-length"] == str(len(CARTRIDGE))
    phone.push(game, gen3(5))
    assert http.delete(f"/arcade/vault/games/{game}/rom").status_code == 200
    assert http.delete(f"/arcade/vault/games/{game}/rom").status_code == 404
    assert len(world.files) == 1 and phone.pull(game) == gen3(5)
    entry = next(entry for entry in http.get("/arcade/vault").json()["games"] if entry["id"] == game)
    assert entry["available"] is False and entry["uploaded"] is False
    assert send(http, CARTRIDGE).json()["id"] == game


@real_database
def test_a_missing_game_file_is_an_error_without_its_link(world, storage_links):
    game = send(world.http, CARTRIDGE).json()["id"]
    world.files.clear()
    reply = world.phone.get(f"/roms/{game}/content/Added.gba")
    assert reply.status_code == 503 and "example.test" not in reply.text


@real_database
def test_a_flood_from_a_stolen_password_pushes_out_only_itself(world, monkeypatch):
    phone, rom = world.phone, world.rom
    for count in (1, 2, 3):
        save = phone.push(rom, gen3(count)).json()["id"]
        world.sql(f"UPDATE public.arcade_vault_saves SET created_at = now() - interval '{10 - count} days' WHERE id = {save}")
    monkeypatch.setattr(save_vault, "MAX_TOTAL_BYTES", 6 * 131072)
    for count in range(12):
        assert phone.push(rom, gen3(100 + count, trainer_id=666)).status_code == 200
    kept = [save["save_count"] for save in world.http.get(f"/arcade/vault/games/{rom}/saves").json()["saves"]]
    assert kept == [111, 110, 100, 3, 2, 1]


@real_database
def test_a_flood_on_the_day_of_real_saves_leaves_them(world, monkeypatch):
    phone, rom = world.phone, world.rom
    page = f"/arcade/vault/games/{rom}/saves"
    real = [phone.push(rom, b"real %d" % count).json()["id"] for count in (1, 2)]
    monkeypatch.setattr(save_vault, "MAX_TOTAL_BYTES", 60)
    for count in range(15):
        assert phone.push(rom, b"junk %d" % (10 + count)).status_code == 200
    kept = [save["id"] for save in world.http.get(page).json()["saves"]]
    assert kept[-2:] == real[::-1] and len(kept) == len(world.files) == 8
    assert phone.push(rom, b"real 3").status_code == 200 and phone.pull(rom) == b"real 3"
    assert world.http.post(f"{page}/{real[1]}/use").status_code == 200 and phone.pull(rom) == b"real 2"


@real_database
def test_a_long_day_in_a_full_vault_keeps_its_first_saves_and_the_last_two(world, monkeypatch):
    phone, rom = world.phone, world.rom
    last_week = phone.push(rom, gen3(1)).json()["id"]
    world.sql(f"UPDATE public.arcade_vault_saves SET created_at = now() - interval '7 days' WHERE id = {last_week}")
    monkeypatch.setattr(save_vault, "MAX_TOTAL_BYTES", 5 * 131072)
    for count in range(2, 13):
        assert phone.push(rom, gen3(count)).status_code == 200 and phone.pull(rom) == gen3(count)
    kept = [save["save_count"] for save in world.http.get(f"/arcade/vault/games/{rom}/saves").json()["saves"]]
    assert kept == [12, 11, 3, 2, 1] and len(world.files) == 5


@real_database
def test_only_whole_undamaged_games_are_kept(world, monkeypatch):
    http = world.http
    assert send(http, b"x" * 1000).status_code == 422
    assert send(http, CARTRIDGE, "notes.txt").status_code == 422
    assert send(http, CARTRIDGE, "Wrong.gb").status_code == 422
    assert send(http, CARTRIDGE, sha="0" * 64).status_code == 422
    assert send(http, CARTRIDGE, part=3 * 1024 * 1024).status_code == 413
    monkeypatch.setattr(vault_routes, "MAX_ADDED_ROM_BYTES", 2 * 1024 * 1024)
    assert send(http, CARTRIDGE).status_code == 413
    assert world.files == {}
    monkeypatch.undo()
    monkeypatch.setattr(save_vault, "MAX_ROMS", 1)
    assert send(http, CARTRIDGE).status_code == 201
    assert send(http, CARTRIDGE + b"2").status_code == 507
    assert len(world.files) == 1


@real_database
def test_another_player_cannot_touch_an_upload_or_a_game(world, storage_links):
    http, upload = world.http, str(uuid4())
    game = send(http, CARTRIDGE).json()["id"]
    http.put(f"/arcade/vault/uploads/{upload}?offset=0", content=CARTRIDGE[:1000])
    world.who.id = world.bob
    bob = Phone(http, http.post("/arcade/vault/devices", json={"label": "Bob"}).json()["token"])
    assert http.put(f"/arcade/vault/uploads/{upload}?offset=1000", content=b"x").status_code == 409
    assert http.post("/arcade/vault/games", json={"upload_id": upload, "name": "a.gba", "sha256": "0" * 64}).status_code == 409
    assert http.delete(f"/arcade/vault/games/{game}/rom").status_code == 404
    assert bob.get(f"/roms/{game}/content/Added.gba").status_code == 404
    assert send(http, CARTRIDGE).json()["id"] != game
    world.who.id = world.alice
    assert http.put(f"/arcade/vault/uploads/{upload}?offset=1000", content=b"x").json() == {"received": 1001}


def test_a_part_can_be_sent_twice_but_never_skipped(monkeypatch):
    uploads = vault_routes.Uploads()
    assert uploads.add("a", "1", 0, b"abc") == 3
    assert uploads.add("a", "1", 3, b"def") == 6
    assert uploads.add("a", "1", 3, b"def") == 6
    for offset in (2, 7):
        with pytest.raises(vault_routes.HTTPException, match="409"):
            uploads.add("a", "1", offset, b"x")
    monkeypatch.setattr(vault_routes, "MAX_ROM_UPLOADS", 1)
    with pytest.raises(vault_routes.HTTPException, match="503"):
        uploads.add("b", "2", 0, b"x")
    with uploads.finish("a", "1") as file:
        assert file.read() == b"abcdef"
        for blocked in (lambda: uploads.finish("a", "1").__enter__(), lambda: uploads.add("a", "9", 0, b"x")):
            with pytest.raises(vault_routes.HTTPException, match="409|503"):
                blocked()
    with pytest.raises(vault_routes.HTTPException, match="409"):
        uploads.finish("a", "1").__enter__()
    assert uploads.add("b", "2", 0, b"x") == 1
    monkeypatch.setattr(vault_routes, "UPLOAD_IDLE_SECONDS", -1)
    assert uploads.add("c", "3", 0, b"x") == 1


@real_database
def test_browsers_cannot_reach_the_tables_or_functions(world):
    world.phone.push(world.rom, gen3(5))
    for role in ("anon", "authenticated"):
        for statement in ("SELECT * FROM public.arcade_vault_tokens", "SELECT * FROM public.arcade_vault_games",
                          "SELECT * FROM public.arcade_vault_saves", "SELECT * FROM public.arcade_vault_device_saves",
                          f"SELECT public.arcade_vault_device_has('{world.alice}', gen_random_uuid(), {world.rom}, 1, true)",
                          f"SELECT public.arcade_vault_use('{world.alice}', {world.rom}, 1)"):
            with pytest.raises(subprocess.CalledProcessError):
                world.sql(f"SET ROLE {role}; {statement};")
    with pytest.raises(subprocess.CalledProcessError):
        world.sql("SET ROLE service_role; DELETE FROM public.arcade_vault_games;")
    assert world.sql("SET ROLE service_role; SELECT public.arcade_readiness();") == "t"
    world.sql(f"DELETE FROM auth.users WHERE id = '{world.alice}'")
    assert world.sql(f"SELECT count(*) FROM public.arcade_vault_saves WHERE user_id = '{world.alice}'") == "0"


def gba_rom(code: bytes = b"\x00\x00\x00\x00", extra: bytes = b"") -> bytes:
    header = bytearray(0xC0)
    header[0xAC:0xB0] = code
    header[0xB2] = 0x96
    return bytes(header) + extra


def carry_over(http, target_id, source_id, **shown):
    return http.post(f"/arcade/vault/games/{target_id}/saves/carry-over", json={"from_game_id": source_id, **shown})


@real_database
def test_carry_over_copies_save_and_keeps_old_game_and_target_history(world, storage_links):
    http, phone = world.http, world.phone
    old_id = send(http, gba_rom(b"HB01", b"v1" * 1000), "Patch Quest v1.gba").json()["id"]
    new_id = send(http, gba_rom(b"HB01", b"v2" * 1000), "Patch Quest v2.gba").json()["id"]
    overview = {game["id"]: game for game in http.get("/arcade/vault").json()["games"]}
    assert overview[old_id]["cartridge_code"] == "HB01" and overview[new_id]["cartridge_code"] == "HB01"

    old_save = gen3(8, played=(5, 0, 0))
    phone.push(old_id, old_save)
    first = carry_over(http, new_id, old_id)
    assert first.status_code == 200 and first.json()["current"] is True and first.json()["copied"] is True
    assert phone.pull(new_id) == old_save and phone.pull(old_id) == old_save
    assert phone.get(f"/saves?rom_id={new_id}").json()[0]["file_name"] == "Patch Quest v2.sav"

    again = carry_over(http, new_id, old_id)
    assert again.status_code == 200 and again.json() == {"id": first.json()["id"], "current": True, "copied": False}
    assert len(http.get(f"/arcade/vault/games/{new_id}/saves").json()["saves"]) == 1

    target_newer = gen3(12, played=(9, 0, 0))
    phone.push(new_id, target_newer)
    assert phone.pull(new_id) == target_newer
    third_id = send(http, gba_rom(b"HB01", b"v0" * 1000), "Patch Quest v0.gba").json()["id"]
    third_save = gen3(4, played=(2, 0, 0))
    phone.push(third_id, third_save)
    replaced = carry_over(http, new_id, third_id)
    assert replaced.status_code == 200 and replaced.json()["current"] is True and replaced.json()["copied"] is True
    assert phone.pull(new_id) == third_save and phone.pull(third_id) == third_save
    history = http.get(f"/arcade/vault/games/{new_id}/saves").json()["saves"]
    assert [(save["save_count"], save["current"], save["held"]) for save in history] == [
        (4, True, False), (12, False, False), (8, False, False)]

    reused = carry_over(http, new_id, old_id)
    assert reused.status_code == 200 and reused.json() == {"id": first.json()["id"], "current": True, "copied": False}
    assert phone.pull(new_id) == old_save
    assert len(http.get(f"/arcade/vault/games/{new_id}/saves").json()["saves"]) == 3


@real_database
def test_carry_over_rejects_other_member_different_platform_and_blank_saves(world, storage_links):
    http, phone = world.http, world.phone
    gba_a = send(http, gba_rom(b"HB02", b"a" * 1000), "Quest A.gba").json()["id"]
    gba_b = send(http, gba_rom(b"HB02", b"b" * 1000), "Quest B.gba").json()["id"]
    gbc_header = bytearray(0x200)
    gbc_header[0x104:0x10C] = vault_routes.GAME_BOY_LOGO
    gbc_header[0x143] = 0x80
    gbc_id = send(http, bytes(gbc_header), "Color Quest.gbc").json()["id"]

    assert carry_over(http, gba_b, gba_a).status_code == 422
    blank_id = phone.push(gba_a, b"\xff" * 131072).json()["id"]
    assert carry_over(http, gba_b, gba_a).status_code == 422
    assert http.post(f"/arcade/vault/games/{gba_a}/saves/{blank_id}/use").status_code == 200
    assert carry_over(http, gba_b, gba_a).status_code == 422

    phone.push(gba_a, gen3(5))
    phone.push(gbc_id, b"color save data")
    assert carry_over(http, gba_a, gba_a).status_code == 422
    assert carry_over(http, gba_b, gbc_id).status_code == 422
    assert http.get(f"/arcade/vault/games/{gba_b}/saves").json()["saves"] == []

    world.who.id = world.bob
    bob_phone = Phone(http, http.post("/arcade/vault/devices", json={"label": "Bob"}).json()["token"])
    bob_gba = send(http, gba_rom(b"HB02", b"bob" * 500), "Bob Quest.gba").json()["id"]
    bob_phone.push(bob_gba, gen3(9))
    assert carry_over(http, bob_gba, gba_a).status_code == 404
    assert carry_over(http, gba_b, bob_gba).status_code == 404
    assert carry_over(http, gba_b, gba_a).status_code == 404
    world.who.id = world.alice
    assert http.get(f"/arcade/vault/games/{gba_b}/saves").json()["saves"] == []


@real_database
def test_carry_over_respects_full_space_and_daily_limits(world, storage_links, monkeypatch):
    http, phone = world.http, world.phone
    src = send(http, gba_rom(b"HB03", b"s" * 1000), "Space Old.gba").json()["id"]
    dst = send(http, gba_rom(b"HB03", b"d" * 1000), "Space New.gba").json()["id"]
    phone.push(src, gen3(1))
    phone.push(src, gen3(2))
    files_before = set(world.files)

    monkeypatch.setattr(save_vault, "MAX_TOTAL_BYTES", 131072)
    assert carry_over(http, dst, src).status_code == 507
    assert set(world.files) == files_before
    assert http.get(f"/arcade/vault/games/{dst}/saves").json()["saves"] == []

    monkeypatch.setattr(save_vault, "MAX_TOTAL_BYTES", 2 * 131072)
    assert carry_over(http, dst, src).status_code == 200
    assert phone.pull(dst) == gen3(2) and phone.pull(src) == gen3(2)
    assert [save["save_count"] for save in http.get(f"/arcade/vault/games/{src}/saves").json()["saves"]] == [2]

    third = send(http, gba_rom(b"HB03", b"t" * 1000), "Space Third.gba").json()["id"]
    monkeypatch.setattr(save_vault, "MAX_TOTAL_BYTES", 10 * 131072)
    monkeypatch.setattr(save_vault, "DAILY_SAVES", 1)
    assert carry_over(http, third, src).status_code == 507
    assert carry_over(http, dst, src).status_code == 200


@real_database
def test_concurrent_carry_over_requests_leave_one_copy_and_no_orphans(world, storage_links):
    http, phone = world.http, world.phone
    src = send(http, gba_rom(b"HB04", b"s" * 1000), "Race Old.gba").json()["id"]
    dst = send(http, gba_rom(b"HB04", b"d" * 1000), "Race New.gba").json()["id"]
    phone.push(src, gen3(7))
    with ThreadPoolExecutor(6) as pool:
        replies = list(pool.map(lambda _: carry_over(http, dst, src), range(6)))
    assert all(reply.status_code == 200 and reply.json()["current"] is True for reply in replies)
    assert len({reply.json()["id"] for reply in replies}) == 1
    assert len(http.get(f"/arcade/vault/games/{dst}/saves").json()["saves"]) == 1
    assert phone.pull(dst) == gen3(7) and phone.pull(src) == gen3(7)
    save_blobs = [key for key in world.files if "/roms/" not in key]
    assert len(save_blobs) == 2

    sources = [send(http, gba_rom(b"HB04", f"s{i}".encode() * 500), f"Race {i}.gba").json()["id"] for i in range(4)]
    for i, game_id in enumerate(sources):
        phone.push(game_id, gen3(20 + i))
    with ThreadPoolExecutor(4) as pool:
        multi = list(pool.map(lambda game_id: carry_over(http, dst, game_id), sources))
    assert all(reply.status_code == 200 for reply in multi)
    history = http.get(f"/arcade/vault/games/{dst}/saves").json()["saves"]
    assert len(history) == 5 and history[-1]["current"] is False
    assert sum(save["current"] for save in history) == 1


@real_database
def test_carry_over_never_replaces_a_save_the_page_did_not_show(world, storage_links):
    http, phone = world.http, world.phone
    src = send(http, gba_rom(b"HB05", b"s" * 1000), "Shown Old.gba").json()["id"]
    dst = send(http, gba_rom(b"HB05", b"d" * 1000), "Shown New.gba").json()["id"]
    phone.push(src, gen3(7))
    shown = {game["id"]: game["current_save_id"] for game in http.get("/arcade/vault").json()["games"]}
    assert shown[dst] is None
    phone.push(dst, gen3(1))
    assert carry_over(http, dst, src, current_save_id=0).json()["current"] is False
    assert phone.pull(dst) == gen3(1)
    now = {game["id"]: game["current_save_id"] for game in http.get("/arcade/vault").json()["games"]}[dst]
    done = carry_over(http, dst, src, current_save_id=now)
    assert done.json()["current"] is True and phone.pull(dst) == gen3(7)
    assert carry_over(http, dst, src, current_save_id=now).json() == {**done.json(), "copied": False}


def test_cartridge_code_reads_gba_nds_and_gbc_headers():
    assert vault_routes.cartridge_code("gba", gba_rom(b"HB01")) == "HB01"
    assert vault_routes.cartridge_code("gba", gba_rom(b"\x00\x00\x00\x00")) is None
    assert vault_routes.cartridge_code("gba", gba_rom(b"0000")) is None
    nds = bytearray(0x200)
    nds[0x0C:0x10] = b"DS01"
    assert vault_routes.cartridge_code("nds", bytes(nds)) == "DS01"
    gbc = bytearray(0x150)
    gbc[0x13F:0x143] = b"GB01"
    assert vault_routes.cartridge_code("gbc", bytes(gbc)) is None
    gbc[0x143] = 0xC0
    assert vault_routes.cartridge_code("gbc", bytes(gbc)) == "GB01"
    assert vault_routes.cartridge_code("gb", bytes(gbc)) == "GB01"


def test_carry_over_route_checks_without_database(monkeypatch):
    import threading

    class FakeVault:
        def __init__(self):
            self.lock = threading.Lock()
            self.limit = 1024 * 1024
            self.games_by_id = {
                1: {"id": 1, "user_id": "alice", "file_name": "Patch v1.gba", "platform": "gba", "head_save_id": 10},
                2: {"id": 2, "user_id": "alice", "file_name": "Patch v2.gba", "platform": "gba", "head_save_id": None},
                3: {"id": 3, "user_id": "alice", "file_name": "Color.gbc", "platform": "gbc", "head_save_id": 11},
                4: {"id": 4, "user_id": "alice", "file_name": "Blank.gba", "platform": "gba", "head_save_id": 12},
                5: {"id": 5, "user_id": "bob", "file_name": "Bob.gba", "platform": "gba", "head_save_id": 13},
                6: {"id": 6, "user_id": "alice", "file_name": "Existing.gba", "platform": "gba", "head_save_id": 14},
            }
            self.saves_by_id = {
                10: {"id": 10, "user_id": "alice", "game_id": 1, "kind": "save", "bytes": 131072, "info": {"trainer": "Red"}, "data": gen3(5)},
                11: {"id": 11, "user_id": "alice", "game_id": 3, "kind": "save", "bytes": 8, "info": {}, "data": b"gbc save"},
                12: {"id": 12, "user_id": "alice", "game_id": 4, "kind": "save", "bytes": 131072, "info": {"blank": True}, "data": b"\xff" * 131072},
                13: {"id": 13, "user_id": "bob", "game_id": 5, "kind": "save", "bytes": 131072, "info": {}, "data": gen3(9)},
                14: {"id": 14, "user_id": "alice", "game_id": 6, "kind": "save", "bytes": 131072, "info": {"trainer": "Red"}, "data": gen3(9)},
            }
            self.next_id = 100

        def game(self, user_id, game_id):
            row = self.games_by_id.get(game_id)
            if not row or row["user_id"] != user_id:
                raise save_vault.VaultMissing
            return row

        def save(self, user_id, save_id, kind):
            row = self.saves_by_id.get(save_id)
            if not row or row["user_id"] != user_id or row["kind"] != kind:
                raise save_vault.VaultMissing
            return row

        def read(self, _user_id, save):
            return save["data"]

        def push(self, user_id, game_id, kind, file_name, data, source, *, chosen, based_on):
            assert (kind, source, chosen) == ("save", "web", True) and based_on >= 0
            with self.lock:
                game = self.game(user_id, game_id)
                digest = save_vault.describe(data)["content_sha256"]
                for row in self.saves_by_id.values():
                    if row["game_id"] == game_id and save_vault.describe(row["data"])["content_sha256"] == digest:
                        game["head_save_id"] = row["id"]
                        return {"save": row, "stored": False, "current": True}
                used = sum(row["bytes"] for row in self.saves_by_id.values() if row["user_id"] == user_id)
                if used + len(data) > self.limit:
                    raise save_vault.VaultFull
                save_id = self.next_id
                self.next_id += 1
                row = {"id": save_id, "user_id": user_id, "game_id": game_id, "kind": "save", "file_name": file_name,
                       "bytes": len(data), "info": save_vault.describe(data)["info"], "data": data}
                self.saves_by_id[save_id] = row
                game["head_save_id"] = save_id
                return {"save": row, "stored": True, "current": True}

    fake = FakeVault()
    app = routed_app((router, "/arcade"))
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")
    monkeypatch.setattr(vault_routes, "vault", lambda _request: fake)
    http = TestClient(app)

    assert carry_over(http, 2, 5).status_code == 404
    assert carry_over(http, 5, 1).status_code == 404
    assert carry_over(http, 2, 3).status_code == 422
    assert carry_over(http, 2, 4).status_code == 422
    assert carry_over(http, 2, 2).status_code == 422

    first = carry_over(http, 2, 1)
    assert first.status_code == 200 and first.json() == {"id": 100, "current": True, "copied": True}
    second = carry_over(http, 2, 1)
    assert second.status_code == 200 and second.json() == {"id": 100, "current": True, "copied": False}

    onto_existing = carry_over(http, 6, 1)
    assert onto_existing.status_code == 200 and onto_existing.json()["copied"] is True
    assert fake.games_by_id[6]["head_save_id"] == onto_existing.json()["id"]
    assert 14 in fake.saves_by_id and fake.games_by_id[1]["head_save_id"] == 10

    fake.games_by_id[7] = {"id": 7, "user_id": "alice", "file_name": "Patch v3.gba", "platform": "gba", "head_save_id": None}
    with ThreadPoolExecutor(6) as pool:
        raced = list(pool.map(lambda _: carry_over(http, 7, 1), range(6)))
    assert all(reply.status_code == 200 and reply.json()["current"] is True for reply in raced)
    assert len({reply.json()["id"] for reply in raced}) == 1
    assert sum(1 for row in fake.saves_by_id.values() if row["game_id"] == 7) == 1

    fake.games_by_id[8] = {"id": 8, "user_id": "alice", "file_name": "Patch v4.gba", "platform": "gba", "head_save_id": None}
    fake.limit = 1
    assert carry_over(http, 8, 1).status_code == 507
    assert fake.games_by_id[8]["head_save_id"] is None


def test_file_names_are_plain():
    assert vault_routes.clean_name("../../etc/a b.sav", "x") == "a b.sav"
    assert vault_routes.clean_name("C:\\saves\\red.sav", "x") == "red.sav"
    for bad in ("", None, "..", "a\nb", "a" * 256):
        assert vault_routes.clean_name(bad, "game.sav") == "game.sav"


def test_add_rom_and_rom_downloads_avoid_full_game_scans(monkeypatch, tmp_path):
    from arcade import handheld
    from arcade.fridge_maps import FridgeMapAsset
    from arcade.save_vault import SaveVault

    sha = "a" * 64
    queries = []

    class Query:
        def __init__(self, table):
            self.table = table
            self.filters = {}
            self.limit_n = None

        def select(self, cols):
            self.cols = cols
            return self

        def eq(self, col, val):
            self.filters[col] = val
            return self

        def limit(self, n):
            self.limit_n = n
            return self

        def execute(self):
            queries.append((self.table, self.cols, dict(self.filters), self.limit_n))
            return SimpleNamespace(data=[{"rom_blob": "existing-blob"}])

    class Client:
        def __init__(self):
            self.storage = SimpleNamespace(from_=lambda _b: SimpleNamespace(
                upload=lambda *_a, **_kw: (_ for _ in ()).throw(AssertionError("should not upload known rom")),
                remove=lambda *_a, **_kw: None,
            ))

        def table(self, name):
            return Query(name)

        def rpc(self, name, _params):
            assert name == "arcade_vault_keep_rom"
            return SimpleNamespace(execute=lambda: SimpleNamespace(data={"id": 7, "stored": False}))

    packed = tmp_path / "rom.gz"
    packed.write_bytes(b"\x1f\x8b\x08\x00")
    assert SaveVault(Client()).add_rom("alice", sha, "Game.gba", "gba", 1024, str(packed)) == 7
    assert queries == [("arcade_vault_games", "rom_blob", {"user_id": "alice", "rom_sha256": sha}, 1)]

    class FakeVault:
        def game(self, user_id, game_id):
            return {"id": game_id, "user_id": user_id, "rom_sha256": sha, "file_name": "Game.gba", "platform": "gba", "rom_blob": None}

        def games(self, _user_id):
            raise AssertionError("ROM download should not scan all vault games")

        def add_games(self, _user_id, _roms):
            raise AssertionError("ROM download should not upsert all vault games")

    asset = FridgeMapAsset("lib1", "roms", "Game.gba", "Game.gba", 1024, sha, "hot", 1024, "alice")
    req = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace()))
    monkeypatch.setattr(vault_routes, "vault", lambda _r: FakeVault())
    monkeypatch.setattr(handheld, "vault", lambda _r: FakeVault())
    monkeypatch.setattr(vault_routes, "roms", lambda _r, _u: {sha: asset})
    monkeypatch.setattr(handheld, "roms", lambda _r, _u: {sha: asset})
    monkeypatch.setattr(vault_routes, "stream_fridge_file", lambda _r, _u, rom, _h: rom.name)
    monkeypatch.setattr(handheld, "stream_fridge_file", lambda _r, _u, rom, _h: rom.name)

    assert asyncio.run(vault_routes.romm_rom_file(1, "Game.gba", req, user_id="alice")) == "Game.gba"
    assert asyncio.run(handheld.handheld_rom(1, req, claims={"user_id": "alice"})) == "Game.gba"


def test_open_rom_and_added_rom_close_resources_when_never_iterated(monkeypatch):
    import gc
    import gzip

    payload = gzip.compress(b"hello rom payload")
    events: list[tuple[str, int]] = []

    def make_vault():
        class FakeResponse:
            def __init__(self, idx, status_error=False):
                self.idx = idx
                self.status_error = status_error

            def raise_for_status(self):
                if self.status_error:
                    raise httpx.HTTPStatusError(
                        "502", request=httpx.Request("GET", "https://files.example.test/rom"), response=httpx.Response(502)
                    )

            def iter_raw(self, _chunk_size):
                yield payload[:5]
                yield payload[5:]

            def close(self):
                events.append(("response_close", self.idx))

        counter = [0]
        fail_status = [False]

        class FakeHttpClient:
            def __init__(self, **_kwargs):
                counter[0] += 1
                self.idx = counter[0]

            def build_request(self, method, url, headers=None):
                return (method, url, headers)

            def send(self, _req, stream=False):
                assert stream is True
                return FakeResponse(self.idx, status_error=fail_status[0])

            def close(self):
                events.append(("client_close", self.idx))

        monkeypatch.setattr(save_vault.httpx, "Client", FakeHttpClient)
        storage = SimpleNamespace(
            from_=lambda _b: SimpleNamespace(
                create_signed_url=lambda _k, _s: {"signedURL": "https://files.example.test/rom"}
            )
        )
        return save_vault.SaveVault(SimpleNamespace(storage=storage)), fail_status

    vault, fail_status = make_vault()
    game = {"rom_blob": "blob-1", "rom_bytes": len(b"hello rom payload")}

    # 1. Explicit close on an unstarted stream closes response and client exactly once.
    stream = vault.open_rom("alice", game)
    stream.close()
    stream.close()
    assert events == [("response_close", 1), ("client_close", 1)]

    # 2. Dropping an unstarted stream without iterating or calling close() still cleans up.
    events.clear()
    stream = vault.open_rom("alice", game)
    del stream
    gc.collect()
    assert events == [("response_close", 2), ("client_close", 2)]

    # 3. Full iteration yields exact decompressed bytes and closes response + client once.
    events.clear()
    stream = vault.open_rom("alice", game)
    assert b"".join(stream) == b"hello rom payload"
    assert events == [("response_close", 3), ("client_close", 3)]

    # 4. StreamingResponse returned by added_rom cleans up even if client disconnects
    #    before the first chunk is ever pulled.
    events.clear()
    req = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace()))
    monkeypatch.setattr(vault_routes, "vault", lambda _r: vault)
    resp = vault_routes.added_rom(req, "alice", game, vault_routes.HEADERS)
    assert resp.background is not None

    async def disconnected_receive():
        return {"type": "http.disconnect"}

    async def noop_send(_message):
        pass

    asyncio.run(resp({"type": "http", "asgi": {"spec_version": "2.3"}}, disconnected_receive, noop_send))
    assert events == [("response_close", 4), ("client_close", 4)]

    # 5. HTTP status error during open_rom closes both response and client.
    events.clear()
    fail_status[0] = True
    with pytest.raises(save_vault.VaultUnavailable):
        vault.open_rom("alice", game)
    assert events == [("response_close", 5), ("client_close", 5)]

