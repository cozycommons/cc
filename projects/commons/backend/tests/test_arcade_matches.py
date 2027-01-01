"""Match results: who they belong to, what a page may claim, and the profile built from them."""
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from arcade import matches
from arcade.bo1_rooms import Bo1RoomHub, default_settings_for_mode
from arcade.halo_rooms import HaloRoomHub
from arcade.mw3_rooms import Mw3RoomHub, Mw3Settings
from arcade.origin import PlayerOriginGuard
from arcade.routes import current_user, router
from arcade.shares import WebShareStore
from arcade.store import MatchLimit, MatchRefused
from arcade.web_profiles import issue_launch_ticket, issue_profile_token
from tests.routed_app import routed_app

API = "https://api.example.test"
PLAYER = "https://play.example.test"
DIGEST = "a" * 64
TOTAL = {"matches": 1, "won": 0, "lost": 0, "drawn": 0, "kills": None, "deaths": None, "seconds": 600, "best_score": None,
         "best_kills": None, "last_played_at": "2026-12-23T18:00:00+00:00", "bests": {}}


class Results:
    """Stands in for the database functions, which test_arcade_db.py runs for real."""
    def __init__(self):
        self.saved = {}
        self.totals = []
        self.full = False

    def save_match(self, user_id, match_id, match, daily_limit):
        if self.full:
            raise MatchLimit
        known = self.saved.get((user_id, match_id))
        if known and known["game"] != match["game"]:
            raise ValueError
        self.saved[user_id, match_id] = {"id": match_id, **match}
        return self.saved[user_id, match_id]

    def match_totals(self, user_id, best_of=()):
        return self.totals

    def matches(self, user_id, game, limit):
        return [row for (owner, _), row in self.saved.items() if owner == user_id and game in (None, row["game"])]

    def match_bests(self, user_id, game):
        return self.matches(user_id, game, 0)

    def runs(self, user_id, game=None, *, finished_only=False):
        return []

    def standings(self, user_id):
        return {"sprint": {"runs_recorded": 2, "best_time_ms": 61000}}

    def display_name(self, user_id):
        return "Ada"

    def profile(self, user_id):
        return {"avatar": None, "settings": {"nickname": "Soggy Noodle"}}

    def profile_readonly(self, user_id):
        return self.profile(user_id)

    def commons_profile(self, user_id):
        return None

    def rivals(self, user_id, limit=8):
        return []

    def head_to_head_between(self, viewer_id, target_id):
        return None

    def leaderboard(self, game, user_id, friends=False, limit=0):
        return []

    def player_directory(self):
        return []

    def tetris_totals(self, user_id):
        return {"recorded_runs": 0, "lines": 0, "four_line_clears": 0, "max_combo": 0, "rival_wins": 0}

    def merge_profile_settings(self, user_id, patch, *, avatar=None):
        prof = self.profile(user_id)
        settings = dict(prof["settings"])
        settings.update(patch(settings))
        return {"avatar": avatar if avatar is not None else prof["avatar"], "settings": settings}


@pytest.fixture
def arcade(monkeypatch):
    def session(request, credentials):
        if credentials is None:
            raise HTTPException(401, "Sign in")
        return SimpleNamespace(id=credentials.credentials)
    monkeypatch.setattr(matches, "current_user", session)
    state = Results()
    app = routed_app((router, "/arcade"))
    app.state.mcp_supabase = None
    app.state.arcade_web_shares = WebShareStore(None)
    app.state.arcade_bo1_rooms = Bo1RoomHub()
    app.state.arcade_mw3_rooms = Mw3RoomHub()
    app.add_middleware(PlayerOriginGuard, origin=PLAYER)
    app.dependency_overrides[matches.match_store] = lambda: state
    app.dependency_overrides[current_user] = lambda: SimpleNamespace(id="alice")
    return SimpleNamespace(state=state, app=app, api=TestClient(app, base_url=API), player=TestClient(app, base_url=PLAYER))


def result(**changes):
    now = datetime.now(timezone.utc)
    return {"game": "bo1", "mode": "tdm", "map": "mp_nuked", "started_at": (now - timedelta(minutes=10)).isoformat(),
            "ended_at": now.isoformat(), "result": "won", "kills": 14, "deaths": 9, "score": 1400, **changes}


def token(user_id="alice", game="bo1"):
    return {"x-profile-token": issue_profile_token(user_id, game)["token"]}


def put(client, body, headers, path="/arcade/matches", match_id=None):
    return client.put(f"{path}/{match_id or uuid4()}", json=body, headers=headers)


def test_the_account_comes_from_the_session_or_token(arcade):
    assert put(arcade.api, result(), {}).status_code == 401
    assert put(arcade.api, result(), {"authorization": "Bearer bob"}).status_code == 200
    assert put(arcade.api, result(), token("alice")).status_code == 200
    assert [owner for owner, _ in arcade.state.saved] == ["bob", "alice"]
    # A page may not name an owner or claim the server saw the match.
    for claim in ({"user_id": "bob"}, {"reported_by": "server"}, {"room_players": 4}):
        assert put(arcade.api, result(**claim), token()).status_code == 422, claim
    assert {row["reported_by"] for row in arcade.state.saved.values()} == {"player"}


def test_a_token_saves_only_its_own_game(arcade):
    assert put(arcade.api, result(), token(game="mw2")).status_code == 401
    assert put(arcade.api, result(), {"x-profile-token": "wp.not-a-token"}).status_code == 401
    assert not arcade.state.saved


def test_a_launch_page_saves_on_the_player_host_only(arcade):
    launch = issue_launch_ticket("alice", "mw2", DIGEST)["ticket"]
    path = f"/arcade/w/{launch}/matches"
    body = result(mode="war", map="mp_dome", game="mw2")
    assert put(arcade.player, body, token(game="mw2"), path).status_code == 200
    assert put(arcade.api, body, token(game="mw2"), path).status_code == 404
    assert put(arcade.player, body, token(game="mw2")).status_code == 404
    assert put(arcade.player, body, {}, path).status_code == 401
    assert put(arcade.player, body, token("bob", "mw2"), path).status_code == 401
    assert put(arcade.player, result(), token(game="mw2"), path).status_code == 422
    assert put(arcade.player, body, token(game="mw2"), path[:-12] + "xxx/matches").status_code == 404
    assert arcade.player.get(path, headers=token(game="mw2")).json()["recent"][0]["map_label"] == "Dome"


def test_a_share_link_needs_the_players_own_token(arcade):
    code = arcade.app.state.arcade_web_shares.create(game="mw2", digest=DIGEST, created_by="admin")["code"]
    path = f"/arcade/s/{code}/matches"
    body = result(mode="war", map="mp_dome", game="mw2")
    assert put(arcade.player, body, {}, path).status_code == 401
    assert put(arcade.player, body, token("bob", "mw2"), path).status_code == 200
    assert list(arcade.state.saved)[0][0] == "bob"


def test_saving_again_replaces_the_match(arcade):
    match_id = uuid4()
    first = put(arcade.api, result(kills=3), token(), match_id=match_id)
    second = put(arcade.api, result(kills=14), token(), match_id=match_id)
    assert first.json()["match"]["id"] == second.json()["match"]["id"] == str(match_id)
    assert [row["kills"] for row in arcade.state.saved.values()] == [14]
    assert put(arcade.api, result(game="mw2", mode="war", map="mp_dome"), token(game="mw2"), match_id=match_id).status_code == 409
    arcade.state.full = True
    assert put(arcade.api, result(), token()).status_code == 429


@pytest.mark.parametrize("change", [
    {"game": "chess"}, {"mode": "zm"}, {"mode": "galactic"}, {"map": "../etc"}, {"kills": -1}, {"score": 10**10},
    {"result": "victory"}, {"room": "NOT A ROOM"}, {"started_at": "2026-12-23T10:00:00"},
    {"extras": {"Bad Key": 1}}, {"extras": {"note": "x" * 65}}, {"extras": {"big": 10**13}}, {"extras": {"list": [1]}},
    {"extras": {f"k{i}": i for i in range(17)}}, {"extras": {"huge": 10**400}},
    {"extras": {f"k{i}": "\U0001f600" * 64 for i in range(16)}},
    {"started_at": "9999-12-31T00:00:00Z", "ended_at": "9999-12-31T00:10:00-23:59"},
    {"started_at": "0001-01-01T00:00:00Z", "ended_at": "9999-12-31T00:00:00Z"},
])
def test_odd_results_are_refused_without_echoing_them(arcade, change):
    reply = put(arcade.api, result(**change), token(game=change.get("game", "bo1")))
    assert reply.status_code == 422
    assert set(reply.json()) == {"detail"} and "x" * 65 not in reply.text


def test_body_size_is_limited(arcade):
    assert put(arcade.api, result(extras={"note": "x" * 9000}), token()).status_code == 413


def test_times_follow_the_servers_clock(arcade):
    now = datetime.now(timezone.utc)
    def times(**change):
        reply = put(arcade.api, result(**{key: value and value.isoformat() for key, value in change.items()}), token())
        if reply.status_code != 200:
            return reply.status_code
        match = reply.json()["match"]
        return datetime.fromisoformat(match["started_at"]), datetime.fromisoformat(match["ended_at"])
    # A fast clock keeps the ten minutes and ends now.
    started, ended = times(started_at=now + timedelta(hours=2), ended_at=now + timedelta(hours=2, minutes=10))
    assert ended - started == timedelta(minutes=10) and abs(ended - now) < timedelta(seconds=30)
    # A match still being played has no end yet, so it ends when it was last heard from.
    started, ended = times(started_at=now - timedelta(minutes=5), ended_at=None)
    assert started == now - timedelta(minutes=5) and abs(ended - now) < timedelta(seconds=30)
    # A clock corrected during the match can put the start after the end. The result still counts.
    started, ended = times(started_at=now, ended_at=now - timedelta(minutes=1))
    assert started == ended == now - timedelta(minutes=1)
    # Postgres refuses an offset this large, so the server sends it on in UTC.
    zone = timezone(timedelta(hours=23, minutes=59))
    started, ended = times(started_at=(now - timedelta(minutes=5)).astimezone(zone), ended_at=now.astimezone(zone))
    assert started.utcoffset() == ended.utcoffset() == timedelta(0) and ended - started == timedelta(minutes=5)
    assert times(started_at=now - timedelta(days=2), ended_at=now) == 422
    assert times(started_at=now - timedelta(days=41), ended_at=now - timedelta(days=41)) == 422


def test_the_room_server_counts_players_only_when_it_agrees(arcade):
    hub = arcade.app.state.arcade_bo1_rooms
    code = hub.create(user_id="alice", name="Ada", settings=default_settings_for_mode("mp", map_name="mp_nuked"))["code"]
    hub.join(code, user_id="bob", name="Bob")
    def players(user="alice", **change):
        return put(arcade.api, result(**{"room": code, **change}), token(user)).json()["match"]["room_players"]
    assert players() == players("bob") == 2
    assert players("carol") is None
    assert players(map="mp_villa") is None
    assert players(mode="dom") is None
    assert players(room="mp-ffffff") is None
    assert players(room=None) is None
    rooms = arcade.app.state.arcade_mw3_rooms
    mw3 = rooms.create(user_id="alice", name="Ada", settings=Mw3Settings())["code"]
    body = result(game="mw2", mode="war", map="mp_dome", room=mw3)
    assert put(arcade.api, body, token(game="mw2")).json()["match"]["room_players"] == 1


def test_halo_counts_everyone_sharing_a_screen(arcade):
    hub = arcade.app.state.arcade_halo_rooms = HaloRoomHub()
    room = hub.create_room(user_id="alice", name="Ada", local_players=2)
    hub.join_or_heartbeat(room["code"], user_id="bob", name="Bob")
    body = result(game="halo-ce", mode=room["settings"]["gametype"], map=room["settings"]["map"], room=room["code"])
    assert put(arcade.api, body, token(game="halo-ce")).json()["match"]["room_players"] == 3


def test_every_game_with_rooms_is_read_through_its_own_hub():
    assert set(matches.ROOM_HUBS) == matches.GAMES
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace()))
    for hub in matches.ROOM_HUBS.values():
        assert hub(request).list_rooms(viewer_user_id="nobody") == []


def test_levels_rise_with_saved_matches():
    assert [matches.level_of(xp) for xp in (0, 499, 500, 1499, 1500, 10**9)] == [1, 1, 2, 2, 3, matches.MAX_LEVEL]
    assert matches.rank_of(1000) == {"xp": 1000, "level": 2, "fraction": 0.5, "left": 500}
    assert matches.rank_of(10**9)["left"] == 0


def test_a_save_reports_the_level_it_earned(arcade):
    arcade.state.totals = [{**TOTAL, "game": "bo1", "mode": "zclassic", "kills": 60}]
    body = result(mode="zclassic", map="zombie_theater", result=None, kills=60, deaths=None, extras={"round": 14, "downs": None})
    reply = put(arcade.api, body, token()).json()
    assert reply["rank"] == {"xp": 650, "level": 2, "fraction": 0.15, "left": 850, "gained": 650, "level_before": 1}
    assert reply["match"]["extras"] == {"round": 14}
    assert (reply["match"]["title"], reply["match"]["map_label"]) == ("bo1-zm", "Kino der Toten")
    mission = put(arcade.api, result(mode="campaign", map="bf2_spa2", game="openbf"), token(game="openbf")).json()["match"]
    assert (mission["map_label"], mission["mode_label"]) == ("Space Coruscant", "Campaign")
    # Black Ops Multiplayer and Modern Warfare 3 keep their own rank in their own save.
    assert put(arcade.api, result(), token()).json()["rank"] is None


def test_the_profile_splits_zombies_from_multiplayer(arcade):
    arcade.state.totals = [
        {**TOTAL, "game": "bo1", "mode": "zclassic", "kills": 300, "bests": {"round": 21}},
        {**TOTAL, "game": "bo1", "mode": "zdoa", "kills": 100, "bests": {"round": 30}, "last_played_at": "2026-12-24T18:00:00+00:00"},
        {**TOTAL, "game": "bo1", "mode": "tdm", "matches": 2, "won": 1, "lost": 1, "kills": 20, "deaths": 10, "best_kills": 14},
    ]
    profile = arcade.api.get("/arcade/player").json()
    games = {game["id"]: game for game in profile["games"]}
    assert (games["bo1-zm"]["kills"], games["bo1-zm"]["deaths"], games["bo1-zm"]["bests"]) == (400, None, {"round": 30})
    assert games["bo1-zm"]["last_played_at"].startswith("2026-12-24")
    assert (games["bo1"]["matches"], games["bo1"]["won"], games["bo1"]["best_kills"], games["bo1"]["rank"]) == (2, 1, 14, None)
    assert games["halo-ce"]["matches"] == 0 and games["halo-ce"]["rank"] is None
    assert profile["name"] == "Ada" and profile["tetris"]["standings"]["sprint"]["best_time_ms"] == 61000


def test_rows_from_a_game_that_was_removed_do_not_break_saves(arcade):
    arcade.state.totals = [{**TOTAL, "game": "retired", "mode": "tdm"}, {**TOTAL, "game": "halo-ce", "mode": "ctf"}]
    reply = put(arcade.api, result(game="halo-ce", mode="ctf", map="bloodgulch"), token(game="halo-ce"))
    assert reply.status_code == 200 and reply.json()["rank"]["level"] == 1
    assert arcade.api.get("/arcade/player").status_code == 200
    launch = issue_launch_ticket("alice", "retired", DIGEST)["ticket"]
    assert arcade.player.get(f"/arcade/w/{launch}/matches", headers=token(game="retired")).status_code == 404


def test_a_result_the_database_refuses_is_a_bad_request(arcade, monkeypatch):
    def refuse(*args):
        raise MatchRefused
    monkeypatch.setattr(arcade.state, "save_match", refuse)
    assert put(arcade.api, result(), token()).status_code == 422


def test_the_profile_belongs_to_the_signed_in_player(arcade):
    put(arcade.api, result(), token("bob"))
    assert arcade.api.get("/arcade/player").json()["recent"] == []
    assert arcade.player.get("/arcade/player").status_code == 404
    assert arcade.api.get("/arcade/matches?game=bo1").status_code == 401
    assert len(arcade.api.get("/arcade/matches?game=bo1", headers=token("bob")).json()["best_by_map"]) == 1
    assert arcade.api.get("/arcade/matches?game=chess", headers={"authorization": "Bearer bob"}).status_code == 404


def test_page_files_sit_beside_the_save_address(arcade):
    launch = issue_launch_ticket("alice", "mw2", DIGEST)["ticket"]
    for name in (
        "cozy-match.mjs",
        "cozy-after-match.mjs",
        "cozy-cs-sens.mjs",
        "cozy-quality.mjs",
        "cozy-pointer-lock.mjs",
        "cozy-perf.mjs",
        "cozy-frame-drops.mjs",
        "cozy-perf-report.mjs",
        "cozy-perf-auto.mjs",
        "cozy-relay.mjs",
        "cozy-sha256.mjs",
        "cozy-range-stream.mjs",
        "cozy-session.mjs",
        "cozy-toy.mjs",
    ):
        for client, path in ((arcade.api, f"/arcade/{name}"), (arcade.player, f"/arcade/w/{launch}/{name}")):
            reply = client.get(path)
            assert reply.status_code == 200, path
            assert reply.headers["content-type"].startswith("text/javascript")
            assert reply.headers["cross-origin-resource-policy"] == "same-origin"
            assert reply.headers["x-content-type-options"] == "nosniff"
    assert arcade.player.get(f"/arcade/s/{'x' * 16}/cozy-match.mjs").status_code == 404
