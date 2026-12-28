"""What agents read from the performance reports."""
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastmcp.exceptions import ToolError

from arcade import agent_tools, performance, performance_summary

NVIDIA, APPLE = "ANGLE (NVIDIA, GeForce RTX 4090)", "ANGLE (Apple, M2)"
ADMIN = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
START = datetime(2026, 12, 20, tzinfo=timezone.utc)


def row(hour=0, *, game="mw2", map_id="mp_dome", gpu=NVIDIA, package="a" * 64, low=50.0, player="p", scripts=None, slow=0, **causes):
    return {"event_id": str(uuid4()), "created_at": (START + timedelta(hours=hour)).isoformat(), "user_id": player, "label": game,
            "map": map_id, "gpu": gpu, "package": package,
            "summary": {"seconds": 60, "avgFps": 60, "onePctLowFps": low, "steadySlowSeconds": slow, "throttledSeconds": 90 if slow else 0},
            "causes": [{"cause": cause, "frames": 2, "lostMs": ms, "startLostMs": 0} for cause, ms in causes.items()], "scripts": scripts}


def test_games_and_causes_are_ranked_by_the_time_they_cost():
    result = performance_summary.summarize([
        row(3, script=40, textures=400, player="a", scripts=[{"name": "app.js:draw", "ms": 90, "count": 2}]),
        row(2, textures=200, map_id="mp_nuked", gpu=APPLE, player="b", slow=30, scripts=[{"name": "app.js:draw", "ms": 10, "count": 1}]),
        row(1, game="halo-ce", map_id=None, combat=900),
    ])
    assert list(result["games"]) == ["halo-ce", "mw2"]
    game = result["games"]["mw2"]
    assert game["causes"][0] == {"cause": "textures", "lost_ms": 600, "lost_ms_per_minute": 300, "frames": 4}
    assert game["covered_minutes"] == 1.5, "Chrome slowed a covered game: said, but not counted as lost"
    assert (game["reports"], game["players"], game["minutes"], game["always_slow_percent"]) == (2, 2, 2.0, 25)
    assert [(part["map"], part["lost_ms_per_minute"]) for part in game["by_map"]] == [("mp_dome", 440), ("mp_nuked", 200)]
    assert [part["gpu"] for part in game["by_graphics_card"]] == [NVIDIA, APPLE]
    assert game["scripts"] == [{"name": "app.js:draw", "ms": 100}]
    assert [line["game"] for line in result["worst"]] == ["halo-ce", "mw2", "mw2"]
    assert result["newest"][0]["top_cause"] == "textures"
    assert "user_id" not in str(result) and result["slower_since_last_package"] == []


def test_a_new_package_is_compared_only_where_both_were_played():
    old = [row(hour, package="a" * 64, gpu=NVIDIA, textures=100) for hour in range(3)]
    new = [row(hour, package="b" * 64, gpu=NVIDIA, textures=300) for hour in range(5, 8)]
    slow_mac = [row(9, package="b" * 64, gpu=APPLE, textures=9000)]
    result = performance_summary.summarize(slow_mac + new + old)
    packages = result["games"]["mw2"]["packages"]
    assert (packages["newest"], packages["previous"], packages["slower"]) == ("b" * 64, "a" * 64, True)
    assert (packages["after"]["lost_ms_per_minute"], packages["before"]["lost_ms_per_minute"], packages["after"]["reports"]) == (300, 100, 3)
    assert result["slower_since_last_package"] == ["mw2"]


@pytest.mark.parametrize(("before", "after", "slower"), [
    ({"textures": 100}, {"textures": 190}, False), ({"textures": 1000}, {"textures": 1200}, False),
    ({"textures": 0}, {"textures": 100}, True), ({"low": 50}, {"low": 45}, False), ({"low": 50}, {"low": 40}, True),
])
def test_what_counts_as_slower(before, after, slower):
    rows = [row(hour, package="a" * 64, **before) for hour in range(3)] + [row(hour, package="b" * 64, **after) for hour in range(5, 8)]
    assert performance_summary.compare_packages(rows)["slower"] is slower


def test_too_little_to_compare_is_said_and_not_guessed():
    assert performance_summary.compare_packages([row(package=None), row()]) is None
    few = performance_summary.compare_packages([row(0), row(1, package="b" * 64, textures=9000)])
    assert few["slower"] is None and "3 reports" in few["note"]
    # A package with too few reports is passed over for the one before it.
    rows = [row(hour) for hour in range(3)] + [row(4, package="c" * 64)] + [row(hour, package="b" * 64) for hour in range(5, 8)]
    assert performance_summary.compare_packages(rows)["previous"] == "a" * 64


class Client:
    def __init__(self, rows):
        self.rows, self.filters = rows, []

    def table(self, name):
        assert name == "analytics_events"
        return self

    def __getattr__(self, name):
        def call(*args, **options):
            self.filters.append((name, *args))
            return self
        return call

    def execute(self):
        return SimpleNamespace(data=self.rows)


@pytest.fixture
def roles(monkeypatch):
    roles = {ADMIN.id: "admin"}
    monkeypatch.setattr(agent_tools, "user_role", lambda _client, user_id: roles.get(user_id, "member"))
    return roles


def test_only_admins_read_them(roles):
    member = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    client = Client([row()])
    for user in (member, SimpleNamespace(id=ADMIN.id, email_confirmed_at=None)):
        with pytest.raises(ToolError):
            agent_tools.performance(client, user)
    assert not client.filters


def test_the_question_becomes_filters(roles):
    client = Client([row()])
    assert agent_tools.performance(client, ADMIN, "mw2", "mp_dome", 1, True)["reports"] == 1
    assert {("eq", "app", "arcade"), ("eq", "event_name", "arcade.performance"), ("eq", "label", "mw2"),
            ("eq", "metadata->>map", "mp_dome"), ("eq", "user_id", ADMIN.id), ("limit", 500)} <= set(client.filters)
    everyone = Client([])
    assert agent_tools.performance(everyone, ADMIN)["games"] == {}
    assert "user_id" not in {entry[1] for entry in everyone.filters if entry[0] == "eq"}


def test_one_report_comes_with_its_slowest_moments(roles):
    report_id = uuid4()
    client = Client([{"event_id": str(report_id), "created_at": "2026-12-24T01:00:00Z", "metadata": {"game": "mw2", "moments": [{"ms": 90}]}}])
    found = agent_tools.performance(client, ADMIN, report_id=report_id)
    assert found == {"report_id": str(report_id), "at": "2026-12-24T01:00:00Z", "game": "mw2", "moments": [{"ms": 90}]}
    assert ("eq", "app", "arcade") in client.filters
    with pytest.raises(ToolError, match="No performance report"):
        agent_tools.performance(Client([]), ADMIN, report_id=report_id)


def test_load_summary_computes_percentiles_slo_cache_and_admin_guard(roles):
    def load_row(hour, *, game="hill-bike", outcome="painted", first_frame_ms=900, session_ms=40,
                 retries=0, cache="hit", transfer_bytes=4096, connection="4g", player="p"):
        return {
            "event_id": str(uuid4()),
            "created_at": (START + timedelta(hours=hour)).isoformat(),
            "user_id": player,
            "label": game,
            "metadata": {
                "surface": "kids",
                "outcome": outcome,
                "session_ms": session_ms,
                "ready_ms": first_frame_ms - 80,
                "first_frame_ms": first_frame_ms,
                "retries": retries,
                "cache": cache,
                "transfer_bytes": transfer_bytes,
                "connection": connection,
            },
        }

    rows = [
        load_row(1, game="hill-bike", first_frame_ms=450, cache="hit", transfer_bytes=2048, connection="4g", player="a"),
        load_row(2, game="hill-bike", first_frame_ms=1100, cache="partial", transfer_bytes=24576, connection="4g", player="b"),
        load_row(3, game="bear-house", first_frame_ms=4200, retries=1, cache="miss", transfer_bytes=245760, connection="3g", player="b"),
    ]
    summary = performance_summary.summarize_loads(rows)
    overall = summary["overall"]
    assert overall["launches"] == 3
    assert overall["players"] == 2
    assert overall["success_rate_pct"] == 100.0
    assert overall["p50_ms"] == 1100
    assert overall["p99_ms"] == 4200
    assert overall["slo_p99_target_ms"] == 10000
    assert overall["slo_met"] is True
    assert overall["cache_hit_pct"] == 66.7
    assert overall["retry_rate_pct"] == 33.3
    assert list(summary["games"]) == ["bear-house", "hill-bike"]
    assert summary["slowest"][0]["game"] == "bear-house"

    # Admin-only enforcement on arcade_load_performance MCP helper
    member = SimpleNamespace(id=str(uuid4()), email_confirmed_at="2026-01-01T00:00:00Z")
    with pytest.raises(ToolError):
        agent_tools.load_performance(Client(rows), member)
    via_tool = agent_tools.load_performance(Client(rows), ADMIN, surface="kids")
    assert via_tool["overall"]["slo_met"] is True

    # Reloads, rage refreshes (2+ reloads in 2 min) and mid-load aborts are all tracked; the rage refresh trips slo_met.
    frustrated = [
        *rows,
        {
            "event_id": str(uuid4()),
            "created_at": (START + timedelta(hours=4)).isoformat(),
            "user_id": "c",
            "label": "bear-house",
            "metadata": {
                "surface": "kids",
                "outcome": "reloaded",
                "abandoned_ms": 6500,
                "reloads": 2,
                "nav_type": "reload",
                "connection": "3g",
            },
        },
        {
            "event_id": str(uuid4()),
            "created_at": (START + timedelta(hours=5)).isoformat(),
            "user_id": "c",
            "label": "_shelf",
            "metadata": {
                "surface": "kids",
                "outcome": "aborted",
                "abandoned_ms": 3500,
                "reloads": 1,
                "nav_type": "reload",
                "connection": "3g",
            },
        },
    ]
    summary_frustrated = performance_summary.summarize_loads(frustrated)
    with_reloads = summary_frustrated["overall"]
    assert with_reloads["aborted_count"] == 2
    assert with_reloads["reload_count"] == 2
    assert with_reloads["rage_reload_count"] == 1
    assert with_reloads["reload_rate_pct"] == 40.0
    assert with_reloads["median_abandoned_ms"] == 5000
    assert with_reloads["slo_met"] is False
    assert summary_frustrated["alerts"]["needs_attention"] is True
    assert [g["game"] for g in summary_frustrated["alerts"]["high_reload_games"]] == ["bear-house"]
    assert "by_entry_source" in summary_frustrated


def load(outcome="painted", *, game="hill-bike", **meta):
    return {"event_id": str(uuid4()), "created_at": START.isoformat(), "user_id": "p", "label": game,
            "metadata": {"surface": "kids", "outcome": outcome, **meta}}


def test_only_loads_that_finished_have_a_load_time():
    result = performance_summary.summarize_loads([
        load(first_frame_ms=400), load("ready", ready_ms=500), load("loaded", html_ms=600),
        load("aborted", abandoned_ms=90_000), load("reloaded", abandoned_ms=80_000, html_ms=70_000),
        load("stuck", ready_ms=60_000, session_ms=50_000), load("session_timeout", session_ms=40_000),
        load("painted", session_ms=30_000),
    ])
    overall = result["overall"]
    assert (overall["p50_ms"], overall["p99_ms"]) == (500, 600)
    assert (overall["launches"], overall["completed_launches"], overall["sample_count"]) == (8, 4, 3)
    assert overall["median_abandoned_ms"] == 85_000, "time to giving up is still shown, on its own"
    assert [line["duration_ms"] for line in result["slowest"]] == [600, 500, 400]


@pytest.mark.parametrize(("rows", "met"), [
    ([], None),
    ([load("aborted", abandoned_ms=20_000)], None),
    ([load(first_frame_ms=900), load("aborted", abandoned_ms=20_000)], True),
    ([load(first_frame_ms=10_000)], True),
    ([load(first_frame_ms=10_001)], False),
    ([load("stuck", session_ms=40)], False),
    ([load("session_error")], False),
    ([load(first_frame_ms=900), load("unsure")], False),
    ([load(first_frame_ms=900), load(first_frame_ms=900, reloads=2)], False),
])
def test_when_the_load_target_is_met(rows, met):
    assert performance_summary.summarize_loads(rows)["overall"]["slo_met"] is met


@pytest.mark.parametrize(("loads", "enough"), [(1, False), (29, False), (30, True)])
def test_a_slow_game_needs_thirty_loads_to_raise_an_alert(loads, enough):
    result = performance_summary.summarize_loads(
        [load(first_frame_ms=12_000) for _ in range(loads)] + [load("aborted", abandoned_ms=5) for _ in range(40)])
    game = result["games"]["hill-bike"]
    assert (game["sample_count"], game["sample_sufficient"], game["low_sample_warning"]) == (loads, enough, not enough)
    assert result["alerts"]["slo_breached_games"] == [
        {"game": "hill-bike", "p99_ms": 12_000, "launches": loads + 40, "sample_count": loads, "low_sample_warning": not enough}]
    assert result["alerts"]["needs_attention"] is enough


@pytest.mark.parametrize("outcome", ["aborted", "reloaded"])
def test_leaving_a_failure_screen_still_counts_as_stuck(outcome):
    result = performance_summary.summarize_loads([
        load(outcome, game="snow-friends", abandoned_ms=78_841, photo_code="CZ-CHSA-CDQ6"),
        load("aborted", game="bear-house", abandoned_ms=900),
    ])
    snow, bear = result["games"]["snow-friends"], result["games"]["bear-house"]
    assert (snow["stuck_count"], snow["aborted_count"], snow["slo_met"]) == (1, 0, False)
    assert (bear["stuck_count"], bear["aborted_count"], bear["slo_met"]) == (0, 1, None)
    assert [game["game"] for game in result["alerts"]["high_stuck_games"]] == ["snow-friends"]
    assert result["alerts"]["needs_attention"] is True


def test_a_photo_code_or_a_build_finds_its_loads(monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    client = Client([load("stuck", trace="4f3a91c07be2d568", photo_code="CZ-CJF7-A8W5", build="46c7eee", package="a" * 64)] * 20)
    app = FastAPI()
    app.state.analytics_supabase = app.state.mcp_supabase = client
    app.include_router(performance.router, prefix="/arcade")
    app.dependency_overrides[performance.current_user_live] = lambda: ADMIN
    monkeypatch.setattr(performance, "require_live_user", lambda _user: None)
    monkeypatch.setattr(performance, "user_role", lambda *_: "admin")
    api = TestClient(app)

    found = api.get("/arcade/telemetry/load?trace=4f3a91c&build=46c7eee&limit=15").json()
    assert {("like", "metadata->>trace", "4f3a91c%"), ("like", "metadata->>build", "46c7eee%")} <= set(client.filters)
    assert found["filters"] == {"game": None, "trace": "4f3a91c", "build": "46c7eee"}
    assert len(found["newest"]) == 15
    assert {name: found["newest"][0][name] for name in ("trace", "photo_code", "build", "package")} == {
        "trace": "4f3a91c07be2d568", "photo_code": "CZ-CJF7-A8W5", "build": "46c7eee", "package": "a" * 64}

    client.filters.clear()
    assert len(api.get("/arcade/telemetry/load").json()["newest"]) == 8
    assert not [entry for entry in client.filters if entry[0] == "like"]
    for wrong in ("trace=%25", "trace=4f3a", "build=main", "build=%25%25%25%25%25%25%25", "limit=0", "limit=101"):
        assert api.get(f"/arcade/telemetry/load?{wrong}").status_code == 422, wrong
