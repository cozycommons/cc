"""The save vault through its page API and Manic EMU's requests, with real PostgREST behind it."""
import base64
import hashlib
import os
import subprocess
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from supabase import create_client

from arcade import save_vault, vault_routes
from arcade.origin import PlayerOriginGuard
from arcade.routes import current_user, current_user_live, router
from fridge import cache as fridge_cache
from tests.dice_test_database import is_isolated_dice_test_database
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


@pytest.fixture
def world(players, tmp_path):
    client, (alice, bob), sql = players
    fridge = FakeFridgeStore(tmp_path)
    fridge.add_library(alice, "roms", "arcade", [("gba/Radical Red (v4.1).gba", ROM, "application/octet-stream"),
                                                 ("notes.txt", b"hi", "text/plain")])
    fridge.add_library(bob, "roms", "arcade", [("Crystal.gbc", b"BOB", "application/octet-stream")], shared_with=[alice])
    fridge.add_library(alice, "photos", "arcade", [("Not a rom library.gba", b"NO", "application/octet-stream")])
    app = FastAPI()
    app.state.mcp_supabase = Database(client)
    app.state.fridge_store = fridge
    app.state.fridge_cache = fridge_cache.CacheConfig(
        directory=tmp_path, max_bytes=10 << 20, max_item_bytes=4 << 20, ticket_secret=b"test-secret-32-bytes-long-enough", content_origin=None)
    app.include_router(router, prefix="/arcade")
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
    app = FastAPI()
    app.state.mcp_supabase = None
    app.include_router(router, prefix="/arcade")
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
                          "SELECT * FROM public.arcade_vault_saves",
                          f"SELECT public.arcade_vault_use('{world.alice}', {world.rom}, 1)"):
            with pytest.raises(subprocess.CalledProcessError):
                world.sql(f"SET ROLE {role}; {statement};")
    with pytest.raises(subprocess.CalledProcessError):
        world.sql("SET ROLE service_role; DELETE FROM public.arcade_vault_games;")
    assert world.sql("SET ROLE service_role; SELECT public.arcade_readiness();") == "t"
    world.sql(f"DELETE FROM auth.users WHERE id = '{world.alice}'")
    assert world.sql(f"SELECT count(*) FROM public.arcade_vault_saves WHERE user_id = '{world.alice}'") == "0"


def test_file_names_are_plain():
    assert vault_routes.clean_name("../../etc/a b.sav", "x") == "a b.sav"
    assert vault_routes.clean_name("C:\\saves\\red.sav", "x") == "red.sav"
    for bad in ("", None, "..", "a\nb", "a" * 256):
        assert vault_routes.clean_name(bad, "game.sav") == "game.sav"

