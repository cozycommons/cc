"""What agents read from the performance reports."""
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastmcp.exceptions import ToolError

from arcade import agent_tools, performance_summary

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
