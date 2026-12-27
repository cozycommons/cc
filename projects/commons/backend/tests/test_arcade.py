"""Profile ownership, per-launch run state, and the offline protocol boundary."""
from contextlib import nullcontext
import json
from pathlib import Path
from types import SimpleNamespace
from xml.etree import ElementTree as ET

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from arcade.game_loading import theme as loading_theme
from arcade import guest, practice, wire
from arcade.routes import router, store, current_user, load_package, package, pinned
from arcade.package import Package
from arcade.store import DEFAULTS, DEFAULT_XML, NameTaken


class Profiles:
    """Only profile/session inputs for route tests; persistence is exercised against PostgREST."""
    def __init__(self):
        self.profiles = {}

    def user_lock(self, user_id):
        return nullcontext()

    def profile(self, user_id):
        return self.profiles.setdefault(user_id, {"settings": dict(DEFAULTS), "legacy_settings": DEFAULT_XML})

    def save_profile(self, user_id, settings, legacy_settings=None, avatar=None):
        existing = self.profiles.get(user_id, {})
        self.profiles[user_id] = {
            "settings": settings,
            "legacy_settings": legacy_settings or existing.get("legacy_settings") or DEFAULT_XML,
            "avatar": avatar if avatar is not None else existing.get("avatar"),
        }

    def display_name(self, user_id):
        return getattr(self, "names", {}).get(user_id)

    def runs(self, user_id, game=None, *, finished_only=False):
        return []

    def standing(self, user_id, game):
        return getattr(self, "standings", {}).get(game)

    def launch(self, user_id, game="sprint", package_digest=None):
        self.owner, self.game, self.digest = user_id, game, package_digest
        return {"id": "test-launch", "token": "test+session/token"}

    def player_state(self, user_id):
        saved = getattr(self, "synced", {}).get(user_id)
        if not saved:
            return {"state": None, "updated_at": 0}
        return {"state": saved["state"], "updated_at": saved["updated_at"]}

    def save_player_state(self, user_id, player_state, updated_at):
        store_map = self.__dict__.setdefault("synced", {})
        store_map[user_id] = {"state": player_state, "updated_at": int(updated_at)}
        return int(updated_at)

    def session(self, token):
        if token != "test+session/token":
            return None
        return {"user_id": self.owner, "game": getattr(self, "game", "sprint"), "package_digest": getattr(self, "digest", None)}


def test_login_names_the_account_and_its_avatar_tile():
    state, key = Profiles(), b"test-package-key"
    session, login = {"user_id": "alice", "game": "sprint"}, ET.Element("LoginOpenWebRQ")
    def identity(store):
        reply = ET.fromstring(wire.handle(login, session, store, key))
        return reply.findtext("UserName"), reply.findtext("AvatarURL")
    # No Commons name yet: a signed-in player still never looks like a guest.
    assert identity(state) == ("PLAYER", wire.DEFAULT_AVATAR)
    state.names = {"alice": "Soggy <Noodle> & co"}
    state.profile("alice")["avatar"] = "42.gif"
    assert identity(state) == ("Soggy <Noodle> & co", "42.gif")
    assert identity(None) == ("GUEST", wire.GUEST_AVATAR)


def test_login_tags_settings_with_an_opaque_stable_owner_per_account():
    state, key, login = Profiles(), b"test-package-key", ET.Element("LoginOpenWebRQ")
    def owner(user_id, store):
        return ET.fromstring(wire.handle(login, {"user_id": user_id, "game": "sprint"}, store, key)).findtext("SettingsOwner")
    alice = "10000000-0000-0000-0000-00000000000a"
    first = owner(alice, state)
    assert first == owner(alice, state) and len(first) == 32 and alice not in first
    assert owner("10000000-0000-0000-0000-00000000000b", state) != first
    # A guest has no account copy to protect.
    assert owner(alice, None) is None


def test_wire_preserves_plus_and_strips_session_fields(tmp_path):
    key = b"test-package-key"
    token = "test+token"
    encrypted = wire.encrypt(token, key)
    assert wire.decrypt(encrypted, key) == token
    xml = "<CreateSprintGameRecordRQ><SessionId>test+token</SessionId><Score>5</Score><Replay>abc</Replay></CreateSprintGameRecordRQ>"
    decoded = wire.decode(("encryptedXml=" + wire.encrypt(xml, key)).encode(), key)
    metrics, record = wire.metrics_and_record(decoded)
    assert metrics["score"] == 5
    assert "test+token" not in record
    assert "<Replay>abc</Replay>" in record
    assert wire.decode(b"xml=<LoginOpenWebRQ><SessionId>a+b=</SessionId></LoginOpenWebRQ>", key).findtext("SessionId") == "a+b="


def test_unknown_operations_and_entity_expansion_rejected():
    with pytest.raises(ValueError):
        wire.decode(b"xml=<DeleteAccountRQ/>", b"test-package-key")
    with pytest.raises(ValueError):
        wire.parse_xml('<!DOCTYPE a [<!ENTITY x "boom">]><a>&x;</a>')


def test_profile_api_requires_sign_in_and_scopes_to_caller(tmp_path):
    app = FastAPI()
    app.include_router(router, prefix="/arcade")
    state = Profiles()
    app.dependency_overrides[store] = lambda: state
    client = TestClient(app)
    assert client.get("/arcade/profile").status_code == 401
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")
    profile = client.get("/arcade/profile").json()
    assert profile["das_ms"] == 200
    profile["arr_ms"] = 17
    assert client.put("/arcade/profile", json=profile).status_code == 200
    assert state.profile("alice")["settings"]["arr_ms"] == 17
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="bob")
    assert client.get("/arcade/profile").json()["arr_ms"] == 35
    assert client.get("/arcade/runs").json() == []
    assert client.put("/arcade/profile", json={**profile, "das_ms": 1}).status_code == 422
    duplicate = {"sprint": {"keys": {"left": "KeyJ", "right": "KeyJ"}, "pad": {}}}
    assert client.put("/arcade/profile", json={**profile, "controls": duplicate}).status_code == 400


@pytest.mark.parametrize("controls", [
    {"sprint": {"keys": {"left": "KeyJ", "right": "KeyJ"}}},
    {"sprint": {"pad": {"left": 0, "right": 0}}},
    {"sprint": {"keys": {"jump": "KeyJ"}}},
    {"sprint": {"pad": {"left": 32}}},
    {"sprint": {"pad": {"left": True}}},
    {"sprint": {"keys": {"left": "Key J"}}},
    {"Bad Game": {"keys": {}}},
    {"sprint": {"keys": {}, "macros": {}}},
])
def test_malformed_bindings_are_rejected(controls):
    from arcade.controls import validate
    assert validate(controls)


def test_bindings_are_stored_per_user_per_game():
    app = FastAPI()
    app.include_router(router, prefix="/arcade")
    state = Profiles()
    app.dependency_overrides[store] = lambda: state
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")
    client = TestClient(app)
    assert client.get("/arcade/controls").json()["binding"]["keys"] == {"left": "KeyJ", "right": "KeyL", "soft": "KeyK"}
    wasd = {"keys": {"left": "KeyA", "right": "KeyD"}, "pad": {"left": 14, "hard": 0}}
    other = {"keys": {"fire": "Space"}, "pad": {}}
    profile = client.get("/arcade/profile").json()
    saved = client.put("/arcade/profile", json={**profile, "controls": {"sprint": wasd, "another-game": other}})
    assert saved.status_code == 200
    described = client.get("/arcade/controls").json()
    assert described["binding"] == wasd
    assert [action["game_key"] for action in described["actions"]][:2] == ["ArrowLeft", "ArrowRight"]
    assert state.profile("alice")["settings"]["controls"]["another-game"] == other
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="bob")
    assert client.get("/arcade/controls").json()["binding"]["keys"]["left"] == "KeyJ"


def test_profiles_saved_with_sprint_extra_keys_keep_them():
    from arcade.store import upgrade
    settings = upgrade({**DEFAULTS, "keys": {}})
    assert "keys" not in settings
    assert settings["controls"]["sprint"]["keys"] == {}
    assert settings["controls"]["sprint"]["pad"]["left"] == 14
    kept = {"sprint": {"keys": {"left": "KeyA"}, "pad": {}}}
    assert upgrade({**DEFAULTS, "keys": {"left": "KeyJ"}, "controls": kept})["controls"] == kept


def test_launch_resolves_bindings_to_the_games_own_keys():
    from arcade.controls import resolve
    game = {"left": 65, "right": 68, "hard": 32, "soft": 83, "cw": 88, "ccw": 90, "hold": 16}
    resolved = resolve(game, {"keys": {"left": "KeyJ", "right": "KeyD", "hold": "ArrowUp"},
                              "pad": {"left": 14, "hold": 4, "unknown": 3}})
    assert resolved["targets"]["left"] == {"code": "KeyA", "key": "a", "key_code": 65}
    assert resolved["targets"]["hard"] == {"code": "Space", "key": " ", "key_code": 32}
    assert resolved["targets"]["hold"]["key"] == "Shift"
    # D is already the game's own right key, so the extra binding is dropped.
    assert resolved["keys"] == {"KeyJ": "left", "ArrowUp": "hold"}
    assert resolved["buttons"] == {"14": "left", "4": "hold"}
    arrows = resolve({"left": 37}, {"keys": {}, "pad": {}})["targets"]["left"]
    assert arrows == {"code": "ArrowLeft", "key": "ArrowLeft", "key_code": 37}


def test_frame_has_own_csp_without_general_eval_permission():
    app = FastAPI()
    app.include_router(router, prefix="/arcade")
    response = TestClient(app).get("/arcade/frame")
    policy = response.headers["content-security-policy"]
    assert "'wasm-unsafe-eval'" in policy
    assert "'unsafe-eval'" not in policy
    assert "connect-src 'self'" in policy
    assert response.headers["referrer-policy"] == "no-referrer"

def test_url_encoded_movie_session_is_authenticated(tmp_path):
    from urllib.parse import quote
    app = FastAPI()
    app.include_router(router, prefix="/arcade")
    state = Profiles()
    key = "test-package-key"
    issued = state.launch("alice")
    carried = quote(wire.encrypt(issued["token"], key.encode()), safe="")
    bundle = SimpleNamespace(manifest={"wire_key": key}, digest=None)
    app.dependency_overrides[store] = lambda: state
    app.dependency_overrides[package] = lambda: bundle
    response = TestClient(app).post("/arcade/compat/api", content=(
        f"xml=<LoginOpenWebRQ><SessionId>{carried}</SessionId></LoginOpenWebRQ>"))
    assert response.status_code == 200
    assert "SessionKey" in response.text

def test_saved_custom_controls_drive_the_extra_key_targets():
    from arcade.routes import controls_for
    custom = "<UserSettings><IsCustomControls>true</IsCustomControls><Controls>65,68,32,83,88,90,67,27,0,13</Controls></UserSettings>"
    assert controls_for(custom)["left"] == 65
    assert controls_for(custom)["right"] == 68
    assert controls_for("<UserSettings/>")["left"] == 37


def local_bundle(tmp_path, manifest):
    import json
    from arcade.package import Package
    (tmp_path / "manifest.json").write_text(json.dumps({"wire_key": "test-package-key", "origins": {}, "assets": {}, **manifest}))
    return Package(tmp_path)


def test_launch_requires_corrected_package_before_overriding_frame_rate(tmp_path):
    from arcade.routes import launch
    from fastapi import HTTPException
    state = Profiles()
    user = SimpleNamespace(id="alice")
    bundle = local_bundle(tmp_path, {"entry": "game", "callbacks": {}, "frame_rates": [0]})
    with pytest.raises(HTTPException) as error:
        launch(None, user, state, bundle)
    assert error.value.status_code == 409
    bundle = local_bundle(tmp_path, {"entry": "game", "callbacks": {}, "frame_rates": [0, 60]})
    launched = launch(None, user, state, bundle)
    assert launched["frame_rate"] == 60
    assert launched["game"] == "sprint"
    assert launched["root"] == "/arcade/v/" + bundle.digest
    assert state.digest == bundle.digest
    assert launched["input"]["keys"] == {"KeyJ": "left", "KeyL": "right", "KeyK": "soft"}
    assert launched["input"]["targets"]["soft"]["code"] == "ArrowDown"


def test_completion_signal_follows_a_successfully_saved_record():
    from arcade.routes import game_reply
    key = 'test-package-key'
    bundle = SimpleNamespace(manifest={'wire_key': key}, digest=None)
    state = Profiles()
    issued = state.launch('alice')
    state.saved = False
    def save_run(session, metrics, record):
        state.saved = True
    state.save_run = save_run
    body = f"xml=<CreateSprintGameRecordRQ><SessionId>{issued['token']}</SessionId><LinesCleared>0</LinesCleared></CreateSprintGameRecordRQ>".encode()
    response = game_reply(body, state, bundle)
    assert state.saved
    assert response.headers['X-Arcade-Run'] == 'finished'
    login = game_reply(f"xml=<LoginOpenWebRQ><SessionId>{issued['token']}</SessionId></LoginOpenWebRQ>".encode(), state, bundle)
    assert 'X-Arcade-Run' not in login.headers
    def fail_save(*args):
        raise ValueError('Record unavailable')
    state.save_run = fail_save
    from fastapi import HTTPException
    with pytest.raises(HTTPException) as error:
        game_reply(body, state, bundle)
    assert error.value.status_code == 400


GAMES = {"sprint": {"title": "Sprint", "entry": "main/s.swf", "frame_rates": [0, 60], "callbacks": {}},
         "marathon": {"title": "Marathon", "entry": "main/m.swf", "frame_rates": [0, 60], "callbacks": {"js_ShowResults": "result"}},
         "battle": {"title": "Battle", "entry": "main/b.swf", "frame_rates": [0], "callbacks": {}}}


def test_launch_picks_a_catalog_game_and_its_own_entry(tmp_path):
    from arcade.routes import launch, LaunchRequest
    from fastapi import HTTPException
    state = Profiles()
    user = SimpleNamespace(id="alice")
    bundle = local_bundle(tmp_path, {"version": 3, "games": GAMES})
    marathon = launch(LaunchRequest(game="marathon"), user, state, bundle)
    assert (marathon["entry"], marathon["title"], marathon["callbacks"]) == ("main/m.swf", "Marathon", {"js_ShowResults": "result"})
    assert state.game == "marathon"
    # Battle's movie is not timing-corrected in this package, so 60 fps is refused rather than sped up.
    with pytest.raises(HTTPException) as error:
        launch(LaunchRequest(game="battle"), user, state, bundle)
    assert error.value.status_code == 409
    with pytest.raises(HTTPException) as error:
        launch(LaunchRequest(game="not-installed"), user, state, bundle)
    assert error.value.status_code == 404


def call(game_reply, state, bundle, xml):
    return game_reply(f"xml={xml}".encode(), state, bundle)


def test_marathon_and_battle_replies_report_standing_from_saved_runs():
    from arcade.routes import game_reply
    bundle = SimpleNamespace(manifest={"wire_key": "test-package-key"}, digest="a" * 64)
    state = Profiles()
    token = state.launch("alice", "battle", "a" * 64)["token"]
    first = call(game_reply, state, bundle, f"<GameInitBattleRQ><SessionId>{token}</SessionId></GameInitBattleRQ>").body.decode()
    assert "<HalfStars>4</HalfStars><Rank>1</Rank>" in first
    state.standings = {"battle": {"rank": 3, "half_stars": 6},
                       "marathon": {"best_score": 4000, "best_level": 7},
                       "sprint": {"best_time_ms": 61000}}
    latest = call(game_reply, state, bundle, f"<GameInitBattleRQ><SessionId>{token}</SessionId></GameInitBattleRQ>").body.decode()
    assert "<HalfStars>6</HalfStars><Rank>3</Rank>" in latest
    # A Battle session cannot answer as another mode.
    from fastapi import HTTPException
    with pytest.raises(HTTPException):
        call(game_reply, state, bundle, f"<GameInitMarathonRQ><SessionId>{token}</SessionId></GameInitMarathonRQ>")
    token = state.launch("alice", "marathon", "a" * 64)["token"]
    best = call(game_reply, state, bundle, f"<GameInitMarathonRQ><SessionId>{token}</SessionId></GameInitMarathonRQ>").body.decode()
    assert "<BestScore>4000</BestScore><BestLevel>7</BestLevel>" in best
    token = state.launch("alice", "sprint", "a" * 64)["token"]
    sprint = call(game_reply, state, bundle, f"<GameInitSprintRQ><SessionId>{token}</SessionId></GameInitSprintRQ>").body.decode()
    assert "<BestTime>61000</BestTime>" in sprint


def test_battle_record_is_summarised_and_signals_the_finished_run():
    from arcade.routes import game_reply
    bundle = SimpleNamespace(manifest={"wire_key": "test-package-key"}, digest="a" * 64)
    state = Profiles()
    token = state.launch("alice", "battle", "a" * 64)["token"]
    saved = {}
    state.save_run = lambda session, metrics, record=None: saved.update(metrics=metrics, record=record)
    record = (f"<CreateBattleBucketGameRecordRQ><SessionId>{token}</SessionId><WonGame>true</WonGame>"
              "<TiedGame>false</TiedGame><CurrentRank>2</CurrentRank><CurrentHalfStar>1</CurrentHalfStar>"
              "<PointHistories><PointHistory><Points>10</Points></PointHistory></PointHistories>"
              "<BattleGameRecord><KOs>3</KOs><LinesCleared>26</LinesCleared><GarbageLinesSent>36</GarbageLinesSent>"
              "</BattleGameRecord></CreateBattleBucketGameRecordRQ>")
    response = call(game_reply, state, bundle, record)
    assert response.headers["X-Arcade-Run"] == "finished"
    assert saved["metrics"] == {"won": True, "tied": False, "rank": 2, "half_stars": 1, "kos": 3,
                                "lines": 26, "garbage_sent": 36}
    assert token not in saved["record"]


@pytest.mark.parametrize("fields, expected", [
    ("<MatchType>timed</MatchType><TimeInMS>120000</TimeInMS>", {"match_type": "timed", "elapsed_ms": 120000}),
    ("<MatchType>last-one-standing</MatchType><TimeInMS>95310</TimeInMS>",
     {"match_type": "last-one-standing", "elapsed_ms": 95310}),
    ("", {}),  # an older record
    ("<MatchType>sudden</MatchType>", {}),
    ("<BattleGameRecord><MatchType>timed</MatchType></BattleGameRecord>", {}),  # only a direct child counts
    ("<MatchType>timed</MatchType><Opponent> Grace H. </Opponent>", {"match_type": "timed", "opponent": "Grace H."}),
    ("<Opponent></Opponent>", {}),
    (f"<Opponent>{'x' * 65}</Opponent>", {}),
    ("<Opponent>a&#10;b</Opponent>", {}),
    ("<BattleGameRecord><Opponent>Grace</Opponent></BattleGameRecord>", {}),
])
def test_battle_record_keeps_its_match_type_and_duration(fields, expected):
    root = wire.parse_xml(f"<CreateBattleBucketGameRecordRQ><WonGame>true</WonGame>{fields}</CreateBattleBucketGameRecordRQ>")
    metrics, _ = wire.metrics_and_record(root)
    assert metrics == {"won": True, **expected}


@pytest.mark.parametrize("game, fields, expected", [
    ("sprint", {"LinesCleared": 40, "TimeInMS": 0}, {"lines": 40}),
    ("sprint", {"LinesCleared": 40, "TimeInMS": 9999}, {"lines": 40}),
    ("sprint", {"LinesCleared": 40, "TimeInMS": 10000}, {"lines": 40, "elapsed_ms": 10000}),
    ("sprint", {"LinesCleared": 12, "TimeInMS": 9000}, {"lines": 12, "elapsed_ms": 9000}),
    ("sprint", {"LinesCleared": 40, "TimeInMS": 2**31}, {"lines": 40}),
    ("marathon", {"Score": 2**31, "Level": 2**31}, {"score": 2**31}),
    ("battle", {"CurrentRank": 30, "CurrentHalfStar": 10}, {"rank": 30, "half_stars": 10}),
    ("battle", {"CurrentRank": 1, "CurrentHalfStar": 5000}, {"rank": 1}),
    ("battle", {"CurrentRank": 31, "CurrentHalfStar": 4}, {"half_stars": 4}),
    ("battle", {"CurrentRank": 0, "CurrentHalfStar": 0}, {"half_stars": 0}),
])
def test_impossible_numbers_never_reach_a_standing(game, fields, expected):
    sent = "".join(f"<{name}>{value}</{name}>" for name, value in fields.items())
    metrics, record = wire.metrics_and_record(wire.parse_xml(f"<{wire.RECORDS[game]}>{sent}</{wire.RECORDS[game]}>"))
    assert metrics == expected
    assert sent in record


def test_a_game_without_a_protocol_adapter_gets_a_client_error():
    from arcade.routes import game_reply
    from fastapi import HTTPException
    bundle = SimpleNamespace(manifest={"wire_key": "test-package-key"}, digest="a" * 64)
    state = Profiles()
    token = state.launch("alice", "puzzle", "a" * 64)["token"]
    with pytest.raises(HTTPException) as error:
        call(game_reply, state, bundle, f"<LoginOpenWebRQ><SessionId>{token}</SessionId></LoginOpenWebRQ>")
    assert error.value.status_code == 400


def test_a_session_only_plays_the_package_version_it_launched_with():
    from arcade.routes import game_reply
    from fastapi import HTTPException
    state = Profiles()
    token = state.launch("alice", "sprint", "a" * 64)["token"]
    newer = SimpleNamespace(manifest={"wire_key": "test-package-key"}, digest="b" * 64)
    with pytest.raises(HTTPException) as error:
        call(game_reply, state, newer, f"<LoginOpenWebRQ><SessionId>{token}</SessionId></LoginOpenWebRQ>")
    assert error.value.status_code == 409


def test_controls_describe_each_known_game():
    app = FastAPI()
    app.include_router(router, prefix="/arcade")
    state = Profiles()
    app.dependency_overrides[store] = lambda: state
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")
    client = TestClient(app)
    battle = client.get("/arcade/controls?game=battle").json()
    assert battle["game"] == "battle" and len(battle["actions"]) == 7
    profile = client.get("/arcade/profile").json()
    assert client.put("/arcade/profile", json={**profile, "controls": {"battle": {"keys": {"jump": "KeyJ"}}}}).status_code == 400
    assert client.get("/arcade/controls?game=Bad Game").status_code == 400


def test_only_login_and_settings_read_the_profile():
    from arcade.routes import game_reply
    bundle = SimpleNamespace(manifest={"wire_key": "test-package-key"}, digest="a" * 64)
    state = Profiles()
    token = state.launch("alice", "sprint", "a" * 64)["token"]
    reads = []
    original = state.profile
    state.profile = lambda user_id: reads.append(user_id) or original(user_id)
    call(game_reply, state, bundle, f"<GameInitSprintRQ><SessionId>{token}</SessionId></GameInitSprintRQ>")
    assert reads == []
    call(game_reply, state, bundle, f"<LoginOpenWebRQ><SessionId>{token}</SessionId></LoginOpenWebRQ>")
    assert reads == ["alice"]


def test_versioned_files_are_cached_privately_and_the_runtime_is_sent_gzipped(tmp_path, monkeypatch):
    import gzip
    import json
    from arcade.package import Package
    from arcade.package_store import precompress
    from arcade import routes
    movie = b"movie bytes"
    import hashlib
    digest = hashlib.sha256(movie).hexdigest()
    (tmp_path / "files").mkdir()
    (tmp_path / "files" / digest).write_bytes(movie)
    (tmp_path / "player").mkdir()
    (tmp_path / "player" / "ruffle.js").write_text("window.RufflePlayer = {};" * 50)
    (tmp_path / "manifest.json").write_text(json.dumps({"wire_key": "test-package-key", "origins": {}, "entry": "main/m.swf",
        "callbacks": {}, "frame_rates": [0], "assets": {"main/m.swf": {"file": digest, "content_type": "application/x-shockwave-flash"}}}))
    bundle = Package(tmp_path)
    precompress(bundle)
    monkeypatch.setenv("ARCADE_PACKAGE_PATH", str(tmp_path))
    routes.load_package.cache_clear()
    app = FastAPI()
    app.include_router(router, prefix="/arcade")
    client = TestClient(app)
    root = "/arcade/v/" + bundle.digest
    player = client.get(root + "/player/ruffle.js", headers={"Accept-Encoding": "gzip"})
    assert player.headers["content-encoding"] == "gzip"
    assert player.headers["cache-control"] == "private, max-age=21600, immutable"
    assert player.text.startswith("window.RufflePlayer")  # the client decoded the gzip body
    plain = client.get(root + "/player/ruffle.js", headers={"Accept-Encoding": "identity"})
    assert "content-encoding" not in plain.headers and plain.headers["vary"] == "Accept-Encoding"
    assert client.get(root + "/player/ruffle.js.gz").status_code == 404
    asset = client.get(root + "/assets/main/m.swf")
    assert asset.content == movie and asset.headers["cache-control"] == "private, max-age=31536000, immutable"
    # The unversioned routes stay uncached; they follow whichever version is active.
    assert "cache-control" not in client.get("/arcade/assets/main/m.swf").headers
    routes.load_package.cache_clear()


def test_guest_can_play_without_opening_an_account(tmp_path, monkeypatch):
    monkeypatch.setenv("ARCADE_PACKAGE_PATH", str(tmp_path))
    game = {"title": "Battle", "entry": "battle.swf", "frame_rates": [0, 60], "callbacks": {}}
    manifest = {"wire_key": "test-package-key", "origins": [], "assets": {},
                "games": {"battle": game, "custom": {**game, "title": "Custom"}}}
    (tmp_path / "manifest.json").write_text(json.dumps(manifest))
    app = FastAPI()
    app.include_router(router, prefix="/arcade")
    # This object has none of Store's methods. A guest callback must never call one.
    app.dependency_overrides[store] = object
    client = TestClient(app)
    assert client.get("/arcade/guest/catalog").json() == {
        "installed": True, "games": [{"id": "battle", "title": "Battle", "frame_rates": [0, 60], "loading": loading_theme("battle", {})}],
    }
    assert client.post("/arcade/guest/sessions", json={"game": "custom"}).status_code == 404
    assert client.post("/arcade/guest/sessions", json={"game": "sprint"}).status_code == 404
    result = client.post("/arcade/guest/sessions", json={"game": "battle"})
    assert result.status_code == 200
    launch_data = result.json()
    # The movie treats a session id starting "g." as a guest (see test_guest_sessions_are_told_apart...).
    assert launch_data["session"].startswith(guest.PREFIX)
    assert launch_data["frame_rate"] == 60
    assert launch_data["input"]["targets"]["hard"]["code"] == "Space"
    for path in ("profile", "runs", "controls", "package"):
        assert client.get("/arcade/" + path).status_code == 401
    assert client.post("/arcade/sessions", json={"game": "battle"}).status_code == 401
    assert client.post("/arcade/package", content=b"archive").status_code == 401
    assert client.post("/arcade/package/prune").status_code == 401

    def movie(command, fields="", carried=None):
        token = launch_data["session"] if carried is None else carried
        payload = f"<{command}><SessionId>{token}</SessionId>{fields}</{command}>"
        return client.post(launch_data["root"] + "/compat/api", content="xml=" + payload)

    assert "<UserName>GUEST</UserName>" in movie("LoginOpenWebRQ").text
    assert "<Rank>1</Rank>" in movie("GameInitBattleRQ").text
    assert movie("GameInitSprintRQ").status_code == 400
    assert "<GameToken>" + launch_data["id"] + "</GameToken>" in movie("GameStartRQ").text
    settings = "<Settings>&lt;UserSettings&gt;&lt;CurDas&gt;9000&lt;/CurDas&gt;&lt;/UserSettings&gt;</Settings>"
    assert movie("UpdateUserOpenWebSettingsRQ", settings).status_code == 200
    assert "<CurDas>9001</CurDas>" in movie("LoginOpenWebRQ").text
    record = movie("CreateBattleBucketGameRecordRQ", "<CurrentRank>4</CurrentRank>")
    assert record.status_code == 200
    assert record.headers["X-Arcade-Run"] == "finished"
    assert "<Rank>1</Rank>" in movie("GameInitBattleRQ").text
    assert movie("GameCompletedRQ").status_code == 200
    assert movie("GameStartRQ", carried="g.invalid").status_code == 401

    wrong_version = Package(tmp_path, digest="b" * 64)
    app.dependency_overrides[pinned] = lambda: wrong_version
    assert movie("GameInitBattleRQ").status_code == 409


def test_guest_sessions_are_told_apart_from_signed_in_ones_by_prefix():
    """The movie's contract: a session id starting "g." is a guest, and a signed-in
    session id never contains a dot, in the token or the encrypted form it is handed."""
    from arcade.store import Store
    class Client:
        def table(self, name):
            return self
        def insert(self, row):
            return self
        def execute(self):
            return None
    assert guest.launch("battle", "a" * 64)["token"].startswith("g.")
    for _ in range(200):
        token = Store(Client()).launch("alice")["token"]
        assert "." not in token
        assert "." not in wire.encrypt(token, b"test-package-key")


def test_new_accounts_keep_the_ladder_step_and_show_it_on_the_20_ms_grid():
    from arcade.routes import get_handling
    saved = wire.parse_xml(DEFAULT_XML)
    assert (saved.findtext("CurDas"), saved.findtext("CurArr")) == ("9001", "9007")
    state = Profiles()
    assert get_handling(SimpleNamespace(id="alice"), state) == {"das_ms": 200, "arr_ms": 40}
    # The movie's own values win; without them the ladder rounds half up, as Math.round does.
    native = "<UserSettings><CurDas>9001</CurDas><CurArr>9007</CurArr><DasMs>180</DasMs><ArrMs>0</ArrMs></UserSettings>"
    assert wire.handling(DEFAULTS, native) == {"das_ms": 180, "arr_ms": 0}
    assert wire.handling({**DEFAULTS, "das_ms": 133, "arr_ms": 50}, DEFAULT_XML) == {"das_ms": 140, "arr_ms": 60}
    assert wire.handling({**DEFAULTS, "das_ms": 150, "arr_ms": 7}, None) == {"das_ms": 160, "arr_ms": 0}


def test_guest_capability_expires_without_storing_a_session(monkeypatch):
    monkeypatch.setattr(guest, "_LIFETIME_SECONDS", -1)
    assert guest.session(guest.launch("sprint", "a" * 64)["token"]) is None


def test_guest_legacy_launch_uses_the_game_default_and_excludes_untrusted_packages(tmp_path, monkeypatch):
    monkeypatch.setenv("ARCADE_PACKAGE_PATH", str(tmp_path))
    manifest = {"entry": "sprint.swf", "wire_key": "test-package-key", "origins": [], "assets": {}}
    path = tmp_path / "manifest.json"
    path.write_text(json.dumps(manifest))
    app = FastAPI()
    app.include_router(router, prefix="/arcade")
    client = TestClient(app)
    assert client.post("/arcade/guest/sessions", json={"game": "sprint"}).json()["frame_rate"] == 0
    path.write_text(json.dumps({**manifest, "trusted": False}))
    load_package.cache_clear()
    assert client.get("/arcade/guest/catalog").json() == {"installed": False, "games": []}
    assert client.post("/arcade/guest/sessions", json={"game": "sprint"}).status_code == 404


def test_practice_uses_the_verified_player_and_never_saves_runs(tmp_path, monkeypatch):
    import hashlib

    monkeypatch.setenv("ARCADE_PACKAGE_PATH", str(tmp_path))
    (tmp_path / "player").mkdir()
    original = b"before;" + practice.STOCK + b";after"
    (tmp_path / "player" / "ruffle.js").write_bytes(original)
    monkeypatch.setattr(practice, "RUFFLE_DIGEST", hashlib.sha256(original).hexdigest())
    manifest = {"wire_key": "test-package-key", "origins": [],
                "assets": {"entry.swf": {"file": practice.SPRINT_DIGEST}},
                "games": {"sprint": {"entry": "entry.swf", "title": "Sprint",
                                    "frame_rates": [0, 60], "callbacks": {}}}}
    manifest["games"]["battle"] = {**manifest["games"]["sprint"], "entry": "battle.swf", "title": "Battle"}
    manifest["assets"]["battle.swf"] = {"file": practice.BATTLE_DIGEST}
    (tmp_path / "manifest.json").write_text(json.dumps(manifest))
    app = FastAPI()
    app.include_router(router, prefix="/arcade")
    app.dependency_overrides[store] = object
    client = TestClient(app)

    assert [g["id"] for g in client.get("/arcade/guest/catalog").json()["games"]] == [
        "sprint", "battle", "practice", "battle-practice",
    ]
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="player")
    assert client.post("/arcade/sessions", json={"game": "practice"}).status_code == 400
    launch_data = client.post("/arcade/guest/sessions", json={"game": "practice"}).json()
    assert launch_data["game"] == "practice"
    assert launch_data["entry"] == "entry.swf"
    root = launch_data["root"]
    assert client.get(root + "/player/ruffle.js").content == original
    response = client.get(root + "/player/" + practice.PLAYER)
    assert response.content == b"before;" + practice.LOOKUP + b";after"
    assert response.headers["cache-control"].endswith("immutable")
    token = launch_data["session"]
    record = f"<CreateSprintGameRecordRQ><SessionId>{token}</SessionId></CreateSprintGameRecordRQ>"
    assert client.post(root + "/compat/api", content="xml=" + record).headers["X-Arcade-Run"] == "finished"

    assert client.post("/arcade/sessions", json={"game": "battle-practice"}).status_code == 400
    match = client.post("/arcade/guest/sessions", json={"game": "battle-practice"}).json()
    assert (match["game"], match["entry"]) == ("battle-practice", "battle.swf")
    token = match["session"]
    battle = f"<CreateBattleBucketGameRecordRQ><SessionId>{token}</SessionId></CreateBattleBucketGameRecordRQ>"
    assert client.post(root + "/compat/api", content="xml=" + battle).headers["X-Arcade-Run"] == "finished"
    assert client.post(root + "/compat/api", content="xml=" + record.replace(launch_data["session"], token)).status_code == 400

    (tmp_path / "player" / "ruffle.js").write_bytes(original + practice.STOCK)
    load_package.cache_clear()
    assert client.post("/arcade/guest/sessions", json={"game": "practice"}).status_code == 404
    assert client.get(root + "/player/" + practice.PLAYER).status_code == 404


def test_shell_settings_survive_login_and_a_legacy_settings_write():
    key = b"synthetic-key"
    state = Profiles()
    session = {"user_id": "alice", "game": wire.SHELL}
    products = {"1": "sprint"}

    def update(settings):
        root = ET.Element("UpdateUserOpenWebSettingsRQ")
        ET.SubElement(root, "Settings").text = settings
        return root

    native_xml = ("<UserSettings><CurDas>9002</CurDas><CurArr>9009</CurArr>"
                  "<DasMs>160</DasMs><ArrMs>20</ArrMs><Sdf>15</Sdf><FrameRate>144</FrameRate>"
                  "<SavedAt>1765139000000</SavedAt>"
                  "<Volume>0.4</Volume><Controls>37,39,32,40,88,90,67,80</Controls></UserSettings>")
    wire.handle_shell(update(native_xml), session, state, key, products)
    # A legacy movie cannot change the timestamp, even if it sends the field.
    legacy_xml = DEFAULT_XML.replace("</UserSettings>", "<SavedAt>1</SavedAt></UserSettings>")
    wire.handle(update(legacy_xml), {**session, "game": "sprint"}, state, key)
    login = wire.handle_shell(ET.Element("LoginOpenWebRQ"), session, state, key, products)
    settings = ET.fromstring(login).find("Settings/UserSettings")
    assert {key: settings.findtext(key) for key in wire.NATIVE_SETTINGS} == {
        "DasMs": "160", "ArrMs": "20", "Sdf": "15", "FrameRate": "144",
    }
    assert settings.findtext("CurDas") == "9001" and settings.findtext("CurArr") == "9007"
    assert settings.findtext("SavedAt") == "1765139000000"
    wire.handle_shell(update(native_xml), session, state, key, products)
    settings = ET.fromstring(wire.handle_shell(ET.Element("LoginOpenWebRQ"), session, state, key, products))
    assert settings.findtext("Settings/UserSettings/Volume") == "0.4"
    assert settings.findtext("Settings/UserSettings/Controls") == "37,39,32,40,88,90,67,80"
    for name, value in (("DasMs", "-1"), ("ArrMs", "13"), ("Sdf", "41"), ("FrameRate", "109"),
                        ("SavedAt", "12345678901234"), ("SavedAt", "soon")):
        with pytest.raises(ValueError, match="Unsupported native game setting"):
            wire.handle_shell(update(f"<UserSettings><{name}>{value}</{name}></UserSettings>"),
                              session, state, key, products)
    assert state.profile("alice")["settings"]["das_ms"] == 150


def test_generic_completion_cannot_write_a_shell_run():
    assert ET.fromstring(wire.handle_shell(ET.Element("GameCompletedRQ"),
                                           {"game": wire.SHELL}, object(), b"synthetic-key",
                                           {"1": "sprint"})).findtext("Success") == "true"


def test_ranked_cards_and_native_practice_launch_the_same_pinned_shell(tmp_path):
    from arcade.package_store import unpack
    from tests.test_arcade_package import package_bytes

    shell = {"entry": "main/shell.swf", "products": {"1": "sprint", "2": "marathon", "3": "battle"}}
    bundle = unpack(package_bytes(games=["sprint", "marathon", "battle"], shell=shell), tmp_path)
    app = FastAPI()
    state = Profiles()
    app.dependency_overrides.update({current_user: lambda: SimpleNamespace(id="alice"),
                                     package: lambda: bundle, store: lambda: state})
    app.include_router(router, prefix="/arcade")
    client = TestClient(app)
    app.state.arcade_packages = SimpleNamespace(current=lambda: bundle, version=lambda _: None)
    assert {"sprint", "marathon", "battle", "shell-practice"} == {
        item["id"] for item in client.get("/arcade/guest/catalog").json()["games"] if item["shell"]}
    for path in ("sessions", "guest/sessions"):
        for card, mode in (("rstris", ""), ("marathon", "marathon"), ("battle", "battle"), ("shell-practice", "practice")):
            response = client.post("/arcade/" + path, json={"game": card})
            assert response.status_code == 200
            payload = response.json()
            assert payload["entry"] == shell["entry"]
            assert payload["shell_mode"] == mode and payload["game"] == wire.SHELL
            assert payload["frame_rate"] == 0 and payload["input"]["keys"] == {}
            assert payload["root"] == "/arcade/v/" + bundle.digest
            if path == "sessions":
                assert state.game == wire.SHELL
            else:
                assert guest.session(payload["session"])["game"] == wire.SHELL
        assert client.post("/arcade/" + path, json={"game": wire.SHELL}).status_code == 404


def test_shell_launch_carries_the_player_and_offers_the_no_eval_bridge_for_the_verified_ruffle(tmp_path, monkeypatch):
    from hashlib import sha256

    from arcade.package_store import unpack
    from tests.test_arcade_package import package_bytes

    shell = {"entry": "main/shell.swf", "products": {"1": "sprint", "2": "marathon", "3": "battle"}}
    stock = unpack(package_bytes(games=["sprint", "marathon", "battle"], shell=shell), tmp_path / "stock")
    bridged = unpack(package_bytes(movie=b"other", games=["sprint", "marathon", "battle"], shell=shell), tmp_path / "bridged")
    runtime = b"before;" + practice.STOCK + b";after"
    (bridged.root / "player" / "ruffle.js").write_bytes(runtime)
    monkeypatch.setattr(practice, "RUFFLE_DIGEST", sha256(runtime).hexdigest())
    state = Profiles()
    state.names = {"alice": "Alice B."}
    current = {"bundle": stock}
    app = FastAPI()
    app.dependency_overrides.update({current_user: lambda: SimpleNamespace(id="alice"),
                                     package: lambda: current["bundle"], store: lambda: state})
    app.include_router(router, prefix="/arcade")
    app.state.arcade_packages = SimpleNamespace(current=lambda: current["bundle"],
                                                version={stock.digest: stock, bridged.digest: bridged}.get)
    client = TestClient(app)

    payload = client.post("/arcade/sessions", json={"game": "sprint"}).json()
    assert payload["bridge"] is False
    assert payload["player"] == {"name": "Alice B.", "avatar": wire.DEFAULT_AVATAR, **wire.FIRST_BATTLE}
    assert "rooms" not in payload
    assert client.get(payload["root"] + "/player/" + practice.PLAYER).status_code == 404

    current["bundle"] = bridged
    state.standings = {"battle": {"rank": 6, "half_stars": 3}}
    payload = client.post("/arcade/sessions", json={"game": "marathon"}).json()
    assert payload["bridge"] is True and payload["player"] | {"name": None} == {"name": None, "avatar": wire.DEFAULT_AVATAR, "rank": 6, "half_stars": 3}
    assert client.get(payload["root"] + "/player/" + practice.PLAYER).content == b"before;" + practice.LOOKUP + b";after"
    assert client.post("/arcade/guest/sessions", json={"game": "sprint"}).json()["bridge"] is True
    assert "player" not in client.post("/arcade/guest/sessions", json={"game": "sprint"}).json()


def test_shell_catalog_keeps_verified_hosted_practice_on_its_own_version(tmp_path, monkeypatch):
    from hashlib import sha256

    from arcade.package_store import unpack
    from tests.test_arcade_package import package_bytes

    monkeypatch.delenv("ARCADE_PACKAGE_PATH", raising=False)
    monkeypatch.setattr("arcade.routes.user_role", lambda *_: "member")
    shell = {"entry": "main/shell.swf", "products": {"1": "sprint", "2": "marathon", "3": "battle"}}
    active = unpack(package_bytes(games=["sprint", "marathon", "battle"], shell=shell), tmp_path / "active")

    standby = tmp_path / "standalone"
    (standby / "player").mkdir(parents=True)
    runtime = b"before;" + practice.STOCK + b";after"
    (standby / "player" / "ruffle.js").write_bytes(runtime)
    monkeypatch.setattr(practice, "RUFFLE_DIGEST", sha256(runtime).hexdigest())
    movies = {"sprint": practice.SPRINT_DIGEST, "battle": practice.BATTLE_DIGEST}
    (standby / "manifest.json").write_text(json.dumps({
        "wire_key": "different-test-key", "origins": {},
        "assets": {f"{game}.swf": {"file": digest} for game, digest in movies.items()},
        "games": {game: {"entry": f"{game}.swf", "title": game.title(), "frame_rates": [0, 60],
                         "callbacks": {}} for game in movies},
    }))
    archived = Package(standby, practice.STANDALONE_VERSION)
    versions = {archived.digest: archived, active.digest: active}
    app = FastAPI()
    app.state.arcade_packages = SimpleNamespace(current=lambda: active, version=versions.get)
    app.state.mcp_supabase = object()
    app.dependency_overrides.update({store: object, current_user: lambda: SimpleNamespace(id="alice")})
    app.include_router(router, prefix="/arcade")
    client = TestClient(app)
    expected = ["sprint", "marathon", "battle", "shell-practice", "practice", "battle-practice"]
    for url in ("/arcade/guest/catalog", "/arcade/package"):
        assert [entry["id"] for entry in client.get(url).json()["games"]] == expected
    for card in ("sprint", "shell-practice"):
        response = client.post("/arcade/guest/sessions", json={"game": card})
        assert response.status_code == 200
        assert response.json()["version"] == active.digest
    for mode, (game, _) in practice.MODES.items():
        response = client.post("/arcade/guest/sessions", json={"game": mode})
        assert response.status_code == 200
        payload = response.json()
        assert (payload["game"], payload["entry"], payload["version"]) == (mode, f"{game}.swf", archived.digest)
        root = payload["root"]
        assert root == f"/arcade/v/{archived.digest}"
        assert client.get(root + "/player/" + practice.PLAYER).content == b"before;" + practice.LOOKUP + b";after"
        token = payload["session"]
        assert guest.session(token)["package_digest"] == archived.digest
        assert client.post("/arcade/sessions", json={"game": mode}).status_code == 400

    versions.pop(archived.digest)
    assert [entry["id"] for entry in client.get("/arcade/guest/catalog").json()["games"]] == expected[:4]
    assert client.post("/arcade/guest/sessions", json={"game": "practice"}).status_code == 404


def test_player_state_sync_endpoint_scopes_to_signed_in_account(tmp_path):
    from arcade.package_store import unpack
    from tests.test_arcade_package import package_bytes

    shell = {"entry": "main/shell.swf", "products": {"1": "sprint", "2": "marathon", "3": "battle"}}
    active = unpack(package_bytes(games=["sprint", "marathon", "battle"], shell=shell), tmp_path / "active")
    state = Profiles()
    app = FastAPI()
    app.include_router(router, prefix="/arcade")
    app.dependency_overrides.update({
        store: lambda: state,
        package: lambda: active,
        pinned: lambda: active,
        current_user: lambda: SimpleNamespace(id="alice"),
    })
    client = TestClient(app)

    signed = client.post("/arcade/sessions", json={"game": "sprint"}).json()
    assert signed["state_sync"] is True
    guest_launch = client.post("/arcade/guest/sessions", json={"game": "sprint"}).json()
    assert "state_sync" not in guest_launch

    url = f"/arcade/v/{active.digest}/compat/state"
    # Guest session is always rejected.
    assert client.post(url, json={"op": "get", "sessionId": guest_launch["session"]}).status_code == 403
    # Unknown / expired session is rejected.
    assert client.post(url, json={"op": "get", "sessionId": "bogus-token"}).status_code == 401

    # Initial get returns empty state and an opaque stable owner token.
    first = client.post(url, json={"op": "get", "sessionId": signed["session"]})
    assert first.status_code == 200
    assert first.headers["cache-control"] == "no-store"
    body = first.json()
    assert body["state"] is None and body["updatedAt"] == 0
    assert len(body["owner"]) == 32 and "alice" not in body["owner"]

    # Put stores v=1 state and get returns it identically.
    doc = {"v": 1, "updatedAt": 1700000000000, "history": {"sprint": {"count": 1, "runs": [], "best": {}, "wins": 0}}}
    put = client.post(url, json={"op": "put", "sessionId": signed["session"], "state": doc})
    assert put.status_code == 200 and put.json()["ok"] is True
    second = client.post(url, json={"op": "get", "sessionId": signed["session"]}).json()
    assert second["state"] == doc and second["owner"] == body["owner"] and second["updatedAt"] == 1700000000000

    # Invalid payloads and oversized bodies are rejected.
    assert client.post(url, json={"op": "put", "sessionId": signed["session"], "state": {"v": 2}}).status_code == 400
    assert client.post(url, json={"op": "delete", "sessionId": signed["session"]}).status_code == 400
    huge = json.dumps({"op": "put", "sessionId": signed["session"], "state": {"v": 1, "pad": "x" * (140 * 1024)}})
    assert client.post(url, content=huge, headers={"content-type": "application/json"}).status_code == 413

    # Package digest mismatch returns 409.
    other = Package(active.root, "0" * 64)
    app.dependency_overrides[pinned] = lambda: other
    assert client.post(f"/arcade/v/{other.digest}/compat/state",
                       json={"op": "get", "sessionId": signed["session"]}).status_code == 409


def test_package_prune_route_requires_verified_admin(monkeypatch):
    from types import SimpleNamespace
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from arcade import routes
    from arcade.package_store import PackageStore
    from commons_account.routes import current_user_live
    from tests.test_arcade_agent_tools import Client as FakeStorageClient

    fake_db = FakeStorageClient()
    app = FastAPI()
    app.include_router(routes.router, prefix="/arcade")
    app.state.mcp_supabase = fake_db
    app.state.arcade_packages = PackageStore(fake_db)

    role = {"value": "member"}
    monkeypatch.setattr(routes, "user_role", lambda _db, _uid: role["value"])
    user = SimpleNamespace(id="u-admin", email_confirmed_at="2026-01-01T00:00:00Z")
    app.dependency_overrides[current_user_live] = lambda: user

    client = TestClient(app)
    assert client.post("/arcade/package/prune").status_code == 403

    role["value"] = "admin"
    res = client.post("/arcade/package/prune?keep_recent=2&dry_run=true")
    assert res.status_code == 200
    body = res.json()
    assert body["dry_run"] is True and body["keep_recent"] == 2 and body["pruned_versions"] == []

    bad = client.post("/arcade/package/prune?keep_recent=99")
    assert bad.status_code == 400


def test_arcade_name_is_cleaned_and_refused_when_taken():
    class Names(Profiles):
        def set_nickname(self, user_id, nickname):
            if nickname == "Taken":
                raise NameTaken
            self.profile(user_id)["settings"]["nickname"] = nickname
            return nickname

        def display_name(self, user_id):
            return self.profile(user_id)["settings"]["nickname"] or "Real Name"

    state = Names()
    app = FastAPI()
    app.include_router(router, prefix="/arcade")
    app.dependency_overrides.update({store: lambda: state})
    client = TestClient(app)

    def rename(nickname):
        return client.put("/arcade/profile/name", json={"nickname": nickname})

    assert rename("Anyone").status_code == 401
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="ada")
    assert rename("  T-Spin   Pro ").json() == {"nickname": "T-Spin Pro", "name": "T-Spin Pro"}
    assert rename("Матвей 2").status_code == rename("Zoë").status_code == rename("T-Spin Pro").status_code == 200
    refused = rename("Taken")
    assert refused.status_code == 409 and "already" in refused.json()["detail"]
    for bad in ("x", "x" * 17, "!!!", "Bad\x00Name", "Zero\u200bWidth", "Right\u202eLeft", "Matt\u3164", "\u3164\u3164",
                "Matt\ufe0f", "M\u0430tt"):
        assert rename(bad).status_code == 400, bad
    # Settings saved by a tab that still holds an old name leave the name alone.
    saved = client.put("/arcade/profile", json={"nickname": "Old Name", "das_ms": 133, "avatar": "19.gif"}).json()
    assert (saved["nickname"], saved["das_ms"], saved["avatar"]) == ("T-Spin Pro", 133, "19.gif")
    assert client.get("/arcade/profile").json()["nickname"] == "T-Spin Pro"
    assert client.put("/arcade/profile", json={"avatar": "../19.gif"}).status_code == 422
    assert rename("").json() == {"nickname": "", "name": "Real Name"}


def test_leaderboards_and_head_to_head_are_per_signed_in_player():
    calls = []

    class Boards(Profiles):
        def leaderboard(self, game, user_id, friends, limit):
            calls.append((game, user_id, friends, limit))
            return [{"place": 1, "me": True, "name": "Ada", "avatar": None, "best_time_ms": 61230,
                     "user_id": "ada", "real_name": "Ada Example", "username": "ada-example"}]

        def rivals(self, user_id, limit):
            return [{"name": "Grace", "avatar": "12.gif", "wins": 2, "losses": 1, "draws": 0,
                     "last_played_at": "2026-12-16T05:00:00+00:00"}]

    app = FastAPI()
    app.include_router(router, prefix="/arcade")
    app.dependency_overrides.update({store: Boards})
    client = TestClient(app)
    assert client.get("/arcade/leaderboards").status_code == 401
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="ada")
    boards = client.get("/arcade/leaderboards?scope=friends").json()
    assert boards["scope"] == "friends" and set(boards["boards"]) == {"sprint", "marathon", "battle"}
    row = boards["boards"]["sprint"][0]
    assert row["avatar"] == wire.DEFAULT_AVATAR and "user_id" not in row
    assert (row["real_name"], row["username"], row["character_url"]) == ("Ada Example", "ada-example", None)
    assert calls == [(game, "ada", True, boards["size"]) for game in ("sprint", "marathon", "battle")]
    assert client.get("/arcade/leaderboards?scope=world").status_code == 422
    assert client.get("/arcade/head-to-head").json()["rivals"][0]["avatar"] == "12.gif"


def test_classic_controls_and_launch_input_isolation(tmp_path):
    import hashlib
    from arcade.controls import BOXHEAD, BOXHEAD_DEFAULT_KEYS, BOXHEAD_GAME_KEYS
    from arcade.package import Package

    pkg_dir = tmp_path / "pkg"
    (pkg_dir / "files").mkdir(parents=True)
    bh_bytes = b"FWS\x08BOX"
    am_bytes = b"FWS\x0aARM"
    bh_sha = hashlib.sha256(bh_bytes).hexdigest()
    am_sha = hashlib.sha256(am_bytes).hexdigest()
    (pkg_dir / "files" / bh_sha).write_bytes(bh_bytes)
    (pkg_dir / "files" / am_sha).write_bytes(am_bytes)
    (pkg_dir / "manifest.json").write_text(json.dumps({
        "version": 3,
        "wire_key": "testkey1234",
        "origins": {},
        "assets": {
            "boxhead.swf": {"file": bh_sha, "content_type": "application/x-shockwave-flash"},
            "armor.swf": {"file": am_sha, "content_type": "application/x-shockwave-flash"},
            "heroes.swf": {"file": am_sha, "content_type": "application/x-shockwave-flash"},
        },
        "games": {
            BOXHEAD: {
                "title": "Boxhead 2Play Rooms", "entry": "boxhead.swf", "frame_rates": [0],
                "callbacks": {}, "kind": "flash", "aspect": "640/480", "coop": True,
            },
            "strike-force-heroes-2": {
                "title": "Strike Force Heroes 2", "entry": "heroes.swf", "frame_rates": [0],
                "callbacks": {}, "kind": "flash", "aspect": "800/600", "coop": False,
            },
            "armor-mayhem": {
                "title": "Armor Mayhem", "entry": "armor.swf", "frame_rates": [0],
                "callbacks": {}, "kind": "flash", "aspect": "800/500", "coop": False,
            },
        },
    }))
    bundle = Package(pkg_dir)

    app = FastAPI()
    app.include_router(router, prefix="/arcade")
    state = Profiles()
    app.dependency_overrides[store] = lambda: state
    app.dependency_overrides[package] = lambda: bundle
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")
    client = TestClient(app)

    described = client.get(f"/arcade/controls?game={BOXHEAD}").json()
    assert described["game"] == BOXHEAD
    assert described["binding"]["keys"] == BOXHEAD_DEFAULT_KEYS
    assert {a["id"]: a["game_key"] for a in described["actions"]}["fire"] == "Slash"
    assert len(described["actions"]) == len(BOXHEAD_GAME_KEYS)

    bh_launch = client.post("/arcade/sessions", json={"game": BOXHEAD}).json()
    assert bh_launch["input"]["targets"]["fire"] == {"code": "Slash", "key": "/", "key_code": 191}
    assert bh_launch["input"]["keys"]["KeyW"] == "up"
    assert bh_launch["input"]["keys"]["Space"] == "fire"
    assert bh_launch["input"]["buttons"]["0"] == "fire"

    movement = {"left": 65, "right": 68, "jump": 87, "swap": 81}
    for game, expected in {
        "armor-mayhem": {**movement, "pickup": 83, "orders": 69, "scoreboard": 82, "adrenaline": 32, "pause": 27},
        "strike-force-heroes-2": {**movement, "crouch": 83, "reload": 82, "killstreak": 69, "pause": 80},
    }.items():
        description = client.get(f"/arcade/controls?game={game}").json()
        assert description["binding"] == {"keys": {}, "pad": {}}
        launch = client.post("/arcade/sessions", json={"game": game}).json()
        targets = launch["input"]["targets"]
        assert {action: key["key_code"] for action, key in targets.items()} == expected
        assert {a["id"]: a["game_key"] for a in description["actions"]} == {
            action: key["code"] for action, key in targets.items()
        }
        assert targets["jump"] == {"code": "KeyW", "key": "w", "key_code": 87}
        if game == "armor-mayhem":
            assert targets["adrenaline"]["key"] == " "
            assert targets["pause"]["key"] == "Escape"

    zw_desc = client.get("/arcade/controls?game=boxhead-zombie-wars").json()
    assert {a["id"]: a["game_key"] for a in zw_desc["actions"]}["fire"] == "Space"
    assert zw_desc["binding"]["keys"]["prev_weapon"] == "KeyQ"
    assert zw_desc["binding"]["keys"]["next_weapon"] == "KeyE"
