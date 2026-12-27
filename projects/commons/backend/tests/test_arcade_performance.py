"""Performance reports: who may send one, what it may hold, and how long it stays."""
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from analytics import PROJECTS
from arcade import performance
from arcade.origin import PlayerOriginGuard
from arcade.routes import router
from arcade.shares import WebShareStore
from arcade.web_profiles import issue_launch_ticket, issue_profile_token

PLAYER = "https://play.example.test"
DIGEST = "a" * 64
ALICE, BOB = str(uuid4()), str(uuid4())


class Events:
    """Stands in for the analytics table."""
    def __init__(self):
        self.rows, self.deleted, self.fail = {}, [], False

    def table(self, name):
        assert name == "analytics_events"
        return self

    def upsert(self, row, on_conflict, returning):
        assert (on_conflict, returning) == ("event_id", "minimal")
        return SimpleNamespace(execute=lambda: self._write(row))

    def _write(self, row):
        if self.fail:
            raise RuntimeError("secret database detail")
        self.rows[row["event_id"]] = row

    def delete(self, returning):
        assert returning == "minimal"
        self.filters = {}
        return self

    def in_(self, key, values):
        self.filters[key] = values
        return self

    def eq(self, key, value):
        self.filters[key] = value
        return self

    def lt(self, key, value):
        self.filters[key] = value
        return self

    def execute(self):
        self.deleted.append(self.filters)


@pytest.fixture
def arcade(monkeypatch):
    monkeypatch.setattr(performance, "limits", performance.Limits())
    monkeypatch.setattr(performance, "_purged_at", None)
    events = Events()
    app = FastAPI()
    app.state.mcp_supabase = None
    app.state.analytics_supabase = events
    app.state.arcade_web_shares = WebShareStore(None)
    app.include_router(router, prefix="/arcade")
    app.add_middleware(PlayerOriginGuard, origin=PLAYER)
    return SimpleNamespace(events=events, app=app, player=TestClient(app, base_url=PLAYER),
                           api=TestClient(app, base_url="https://api.example.test"))


def report(**changes):
    return {"game": "mw2", "map": "mp_dome", "mode": "war", "ended": "match", "versions": {"engine": "1.1.0e-cozy"},
            "summary": {"avgFps": 59.8, "onePctLowFps": 41.2, "worstMs": 83.4, "over33": 4},
            "causes": [{"cause": "textures", "frames": 2, "lostMs": 83, "startLostMs": 50}], "columns": ["ms", "work", "gpu"],
            "moments": [{"atSeconds": 33.4, "ms": 66.7, "medianMs": 16.7, "cause": "textures", "slowFrame": 1,
                         "frames": [[16.7, 2.1, 4], [66.7, 49.8, None]]}],
            "load": {"bootMs": 210}, "settings": {"preset": "high", "hdr": False}, "screen": {"width": 2560, "height": 1440, "refreshHz": 144},
            "browser": "Chrome 159", "gpu": "ANGLE (NVIDIA, NVIDIA GeForce RTX 4090 Direct3D11 vs_5_0 ps_5_0, D3D11)", **changes}


def token(user_id=ALICE, game="mw2"):
    return {"x-profile-token": issue_profile_token(user_id, game)["token"]}


def launch(user_id=ALICE, game="mw2"):
    return f"/arcade/w/{issue_launch_ticket(user_id, game, DIGEST)['ticket']}/performance"


def put(client, body, headers, path, report_id=None):
    return client.put(f"{path}/{report_id or uuid4()}", json=body, headers=headers)


def test_only_a_launch_with_its_own_token_can_send_one(arcade):
    path = launch()
    assert put(arcade.player, report(), token(), path).status_code == 204
    assert put(arcade.player, report(), {}, path).status_code == 401
    assert put(arcade.player, report(), token(BOB), path).status_code == 401
    assert put(arcade.player, report(), token(game="bo1"), path).status_code == 401
    assert put(arcade.player, report(game="bo1"), token(), path).status_code == 422
    assert put(arcade.api, report(), token(), path).status_code == 404
    assert arcade.player.get(f"{path}/{uuid4()}", headers=token()).status_code == 404
    code = arcade.app.state.arcade_web_shares.create(game="mw2", digest=DIGEST, created_by="admin")["code"]
    assert put(arcade.player, report(), {}, f"/arcade/s/{code}/performance").status_code == 401
    assert put(arcade.player, report(), token(BOB), f"/arcade/s/{code}/performance").status_code == 204
    assert [row["user_id"] for row in arcade.events.rows.values()] == [ALICE, BOB]


def test_the_black_ops_page_has_a_token_but_no_launch(arcade):
    assert put(arcade.api, report(game="bo1"), token(game="bo1"), "/arcade/performance").status_code == 204
    assert put(arcade.api, report(), token(), "/arcade/performance").status_code == 401
    assert put(arcade.api, report(), token(game="bo1"), "/arcade/performance").status_code == 422
    assert put(arcade.player, report(game="bo1"), token(game="bo1"), "/arcade/performance").status_code == 404
    [row] = arcade.events.rows.values()
    assert (row["user_id"], row["label"], row["metadata"]["package"]) == (ALICE, "bo1", None)


def test_a_refused_black_ops_save_is_reported_without_frames(arcade):
    problem = "save refused (lost): won 0 lost 4 drawn 1 finished 3 xp 3581 prestige 0, then won 0 lost 1 drawn 1 finished 3 xp 3581 prestige 0"
    body = {"game": "bo1", "ended": "closed", "map": "mp_nuked", "summary": {}, "moments": [], "errors": [problem]}
    assert put(arcade.api, body, token(game="bo1"), "/arcade/performance").status_code == 204
    assert [row["metadata"]["errors"] for row in arcade.events.rows.values()] == [[problem]]


def test_a_report_is_kept_apart_from_the_public_events(arcade):
    assert put(arcade.player, report(), token(), launch()).status_code == 204
    [row] = arcade.events.rows.values()
    assert (row["app"], row["event_name"], row["label"], row["event_type"]) == ("arcade", "arcade.performance", "mw2", "activity")
    assert row["app"] not in PROJECTS, "the public /track/events route must not be able to write these"
    assert row["metadata"]["moments"][0]["frames"][1] == [66.7, 49.8, None]
    assert row["metadata"]["package"] == DIGEST, "from the launch, not from the page"
    assert not {"ip_address", "email", "session_id"} & set(row)


def test_a_later_report_of_the_match_replaces_only_the_players_own(arcade):
    match = uuid4()
    assert put(arcade.player, report(ended="closed"), token(), launch(), match).status_code == 204
    assert put(arcade.player, report(), token(), launch(), match).status_code == 204
    assert put(arcade.player, report(ended="closed"), token(BOB), launch(BOB), match).status_code == 204
    assert [(row["user_id"], row["metadata"]["ended"]) for row in arcade.events.rows.values()] == [(ALICE, "match"), (BOB, "closed")]


@pytest.mark.parametrize("change", [
    {"player": "Ada"}, {"room": "abcd-1234"}, {"chat": ["hi"]}, {"map": "Free text here"}, {"settings": {"name": "Ada Lovelace"}},
    {"summary": {"avg fps": 1}}, {"summary": {"avgFps": "fast"}}, {"causes": [{"cause": "it was Ada", "frames": 1, "lostMs": 1}]},
    {"columns": ["ms"]}, {"moments": [report()["moments"][0]] * 7}, {"summary": {f"n{i}": 1 for i in range(25)}}, {"gpu": "<b>x</b>"},
    {"scripts": [{"name": "https://play.example.test/app.js?t=1", "ms": 9, "count": 1}]}, {"screen": {"left": 1}}, {"errors": ["x"] * 6}, {"load": {"bootMs": 1e300}},
])
def test_only_numbers_and_short_names_are_taken(arcade, change):
    assert put(arcade.player, report(**change), token(), launch()).status_code == 422
    assert not arcade.events.rows


def test_errors_lose_links_and_tokens(arcade):
    secret = "wl." + "A1b2" * 12
    body = report(errors=[f"TypeError: x is null at https://play.example.test/arcade/w/{secret}/app.js:3 for a@b.example {secret}\n" + "word " * 40])
    assert put(arcade.player, body, token(), launch()).status_code == 204
    [row] = arcade.events.rows.values()
    [text] = row["metadata"]["errors"]
    assert text.startswith("TypeError: x is null at … for … … word") and len(text) <= 160
    assert "\n" not in text


def test_size_and_rate_are_capped(arcade):
    big = put(arcade.player, report(errors=["x" * 390] * 5, filler="y" * 17000), token(), launch())
    assert big.status_code == 413
    codes = [put(arcade.player, report(), token(), launch()).status_code for _ in range(12)]
    assert codes == [204] * 9 + [429] * 3
    assert put(arcade.player, report(), token(BOB), launch(BOB)).status_code == 204


def test_reports_older_than_thirty_days_are_deleted_once_an_hour(arcade):
    for _ in range(3):
        put(arcade.player, report(), token(), launch())
    [gone] = arcade.events.deleted
    assert (gone["app"], gone["event_name"]) == ("arcade", ["arcade.performance", "arcade.load"])
    age = datetime.now(timezone.utc) - datetime.fromisoformat(gone["created_at"])
    assert timedelta(days=30) <= age < timedelta(days=30, minutes=1)


def test_supabase_is_asked_not_to_send_the_rows_back():
    from supabase import Client, ClientOptions, create_client
    sent = []

    def answer(request):
        sent.append(request)
        return httpx.Response(201 if request.method == "POST" else 204)

    client: Client = create_client("http://127.0.0.1:1", "sb_publishable_ci_placeholder", ClientOptions(
        httpx_client=httpx.Client(transport=httpx.MockTransport(answer))))
    performance.purge(client)
    performance.store(client, ALICE, uuid4(), performance.Report(**report()), DIGEST)
    performance.store_load(client, ALICE, performance.LoadReport(launch_id=uuid4(), game="hill-bike", outcome="painted"))
    assert [request.method for request in sent if "returning" not in str(request.url)][-2:] == ["POST", "POST"]
    assert all("return=minimal" in request.headers["prefer"] for request in sent)
    assert sent[0].url.params["event_name"] == "in.(arcade.performance,arcade.load)"


def test_a_database_failure_says_nothing_about_it(arcade, caplog):
    arcade.events.fail = True
    reply = put(arcade.player, report(), token(), launch())
    assert reply.status_code == 503 and "secret" not in reply.text + caplog.text


def test_load_telemetry_records_and_upserts_per_launch_without_leaking_tokens(arcade, monkeypatch):
    from commons_account.routes import current_user

    monkeypatch.setattr(performance, "load_limits", performance.Limits(per_minute=30, per_day=1000))
    arcade.app.dependency_overrides[current_user] = lambda: SimpleNamespace(id=ALICE)
    launch_id = str(uuid4())
    first = {
        "launch_id": launch_id,
        "game": "hill-bike",
        "surface": "kids",
        "outcome": "stuck",
        "session_ms": 180,
        "retries": 1,
        "connection": "3g",
        "error": f"failed https://api.cozycommons.dev/arcade/w/wl.{'A' * 30}.sig/ for a@b.test",
    }
    res1 = arcade.api.post("/arcade/telemetry/load", json=first)
    assert res1.status_code == 204
    assert len(arcade.events.rows) == 1
    row = next(iter(arcade.events.rows.values()))
    assert row["event_name"] == "arcade.load"
    assert row["label"] == "hill-bike"
    assert "wl." not in row["metadata"]["error"] and "a@b.test" not in row["metadata"]["error"]

    # Painted update for the same launch_id replaces the earlier stuck row cleanly.
    second = {
        "launch_id": launch_id,
        "game": "hill-bike",
        "surface": "kids",
        "outcome": "painted",
        "session_ms": 180,
        "html_ms": 620,
        "ready_ms": 740,
        "first_frame_ms": 890,
        "retries": 1,
        "cache": "hit",
        "transfer_bytes": 12400,
        "request_count": 2,
        "cached_count": 55,
        "connection": "3g",
        "package": DIGEST,
    }
    res2 = arcade.api.post("/arcade/telemetry/load", json=second)
    assert res2.status_code == 204
    assert len(arcade.events.rows) == 1
    updated = next(iter(arcade.events.rows.values()))
    assert updated["metadata"]["outcome"] == "painted"
    assert updated["metadata"]["first_frame_ms"] == 890
    assert updated["metadata"]["cache"] == "hit"

    # Rejects unknown fields or player-origin calls.
    assert arcade.api.post("/arcade/telemetry/load", json={**second, "extra": 1}).status_code == 422
    assert arcade.player.post("/arcade/telemetry/load", json=second).status_code == 404


def test_a_load_report_may_carry_its_trace_and_photo_code(arcade, monkeypatch):
    from commons_account.routes import current_user

    monkeypatch.setattr(performance, "load_limits", performance.Limits(per_minute=30, per_day=1000))
    arcade.app.dependency_overrides[current_user] = lambda: SimpleNamespace(id=ALICE)
    old = {"launch_id": str(uuid4()), "game": "hill-bike", "outcome": "stuck"}
    traced = {**old, "launch_id": str(uuid4()), "trace": "4f3a91c07be2d568", "photo_code": "CZ-CJF7-A8W5", "build": "46c7eee",
              "request_id": "cz-4f3a91c07be2d568-1"}
    send = lambda body: arcade.api.post("/arcade/telemetry/load", json=body).status_code  # noqa: E731
    assert (send(old), send(traced)) == (204, 204)
    without, with_trace = (row["metadata"] for row in arcade.events.rows.values())
    assert not {"trace", "photo_code", "build"} & without.keys()
    assert {name: with_trace[name] for name in ("trace", "photo_code", "build")} == {
        "trace": "4f3a91c07be2d568", "photo_code": "CZ-CJF7-A8W5", "build": "46c7eee"}
    for wrong in ({"trace": "4F3A91C07BE2D568"}, {"trace": "4f3a"}, {"photo_code": "CZ-CJF7-A8W6"}, {"photo_code": "my name"},
                  {"photo_code": "cz-cjf7-a8w5"}, {"build": "main"}, {"build": "g" * 7}):
        assert send({**traced, **wrong}) == 422, wrong
