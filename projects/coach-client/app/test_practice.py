import io
import json
import math
from datetime import date, datetime
from pathlib import Path

import pytest

import practice
import server


def haven_deathmatch():
    # Projection of a real Henrik v4 response, 2026-11-07, with Riot IDs removed.
    # The chosen player has 13 kills and 26 deaths. All 39 related kill events are kept.
    return json.loads((Path(__file__).parent / "testdata" / "deathmatch-haven.json").read_text())


def test_real_deathmatch_kd_weapon_and_distance_without_shot_or_victim_coverage():
    game = practice.deathmatch_game(haven_deathmatch(), {"me"})
    assert (game["kills"], game["deaths"], game["kd"]) == (13, 26, 0.5)
    assert game["distance_m"] == pytest.approx(23.94, abs=0.01)
    assert game["weapons"] == {"Vandal": 11, "Marshal": 2}
    assert game["headshot"] is None and game["hits"] == 0
    assert game["facing"] is None and game["located_deaths"] == 0


def test_facing_uses_victim_yaw_toward_the_killer_and_wraps_at_pi():
    match = haven_deathmatch()
    match["players"][0]["stats"].update(headshots=3, bodyshots=5, legshots=2)
    match["kills"] = [
        {"killer": {"puuid": "opponent"}, "victim": {"puuid": "me"}, "location": {"x": 0, "y": 0},
         "player_locations": [
             {"player": {"puuid": "opponent"}, "location": {"x": x, "y": y}, "view_radians": math.pi},
             {"player": {"puuid": "me"}, "location": {"x": 0, "y": 0}, "view_radians": view},
         ]}
        for x, y, view in [
            (-100, 1, -math.pi + 0.02),  # the bearing and yaw straddle pi
            (0, 100, math.pi / 2),       # +y, not the killer's yaw
            (100, 0, math.pi),          # facing directly away
            (100, 0, math.radians(71)), # outside the 70-degree threshold
            (100, 0, None),             # no victim yaw
            (0, 0, 0),                  # no bearing
        ]
    ]
    game = practice.deathmatch_game(match, {"me"})
    assert game["headshot"] == 0.3
    assert (game["facing"], game["facing_deaths"], game["located_deaths"]) == (0.5, 2, 4)


def test_weekly_compares_local_weeks_and_does_not_count_failed_reps_as_kill_times():
    def run(local, reps, first, off):
        return {"at": datetime.fromisoformat(local).timestamp(), "reps": reps, "first": first, "off": off}

    rows = [
        run("2026-11-02T00:00:00", [0.5, None, 1.5], {"head": 1, "miss": 1}, 2),
        run("2026-11-02T12:00:00", [2], {"head": 0, "body": 1, "legs": 1}, None),
        run("2026-11-01T23:59:59", [3], {"head": 1}, 5),
        run("2026-09-01T12:00:00", [100], {"head": 0, "body": 50}, 100),
    ]
    dm = haven_deathmatch()
    unrated = {**dm, "metadata": {**dm["metadata"], "queue": {"id": "unrated"}}}
    ranked = {**dm, "metadata": {**dm["metadata"], "queue": {"id": "competitive"}},
              "kills": [], "players": [{"puuid": "me", "team_id": "Red"}]}
    crosshair = {ranked["metadata"]["match_id"]: {"sights": [
        {"deg": 10, "m": 8, "player": "me"}, {"deg": 45, "m": 31, "player": "me"},
    ]}}
    result = practice.weekly(rows, [dm], [dm, unrated, ranked], {"me"}, crosshair, date(2026, 11, 8))
    assert (result["week_start"], result["previous_start"]) == ("2026-11-02", "2026-10-05")
    r = result["range"]
    assert (r["now_n"], r["before_n"]) == (2, 1)
    assert r["metrics"]["headshot"]["now"] == 0.25
    assert r["metrics"]["headshot"]["before"] == 1.0
    assert r["metrics"]["headshot"]["evidence"]["n"] == 2  # Two runs on Monday still count as one day.
    assert r["metrics"]["kill_s"]["now"] == 1.5
    assert r["metrics"]["off_deg"]["now"] == 2.0 and r["metrics"]["off_deg"]["before"] == 5.0
    assert result["deathmatch"]["now_n"] == 1
    assert result["ranked"]["now_n"] == 1
    assert result["ranked"]["metrics"]["off_deg"]["now"] == 10
    assert result["ranked"]["metrics"]["duel"]["now"] is None

    # On Monday, the rolling 7-day window still keeps the prior 6 days instead of resetting to empty.
    monday = practice.weekly(rows, [dm], [dm, unrated, ranked], {"me"}, crosshair, date(2026, 11, 9))
    assert (monday["week_start"], monday["previous_start"]) == ("2026-11-03", "2026-10-06")
    assert monday["deathmatch"]["now_n"] == 1 and monday["ranked"]["now_n"] == 1


def test_range_feed_caches_empty_success_and_keeps_last_result_after_failure(monkeypatch):
    calls = []
    now = 100.0
    source = practice.RangeSource("https://range.example:8454/")
    monkeypatch.setattr(practice.time, "monotonic", lambda: now)

    def fetch(url, *, timeout):
        assert url == "https://range.example:8454/api/practice/range" and timeout == 2
        calls.append(now)
        if now >= 220:
            raise TimeoutError
        return io.BytesIO(b'{"runs": []}')

    monkeypatch.setattr(practice.urllib.request, "urlopen", fetch)
    assert source.read() == ([], "online")
    assert source.read() == ([], "online")
    now = 220
    assert source.read() == ([], "stale")
    assert source.read() == ([], "stale")
    assert calls == [100, 220]


def test_manual_sync_separates_deathmatch_from_ranked(monkeypatch, tmp_path):
    dm = haven_deathmatch()
    ranked = {"metadata": {"match_id": "ranked", "queue": {"id": "competitive"}}}
    team_dm = {"metadata": {"match_id": "tdm", "queue": {"id": "teamdeathmatch"}}}
    calls = []
    monkeypatch.setattr(server, "DATA", tmp_path)

    def henrik(path, **query):
        if "/account/" in path:
            return {"data": {"region": "na", "puuid": "me"}}
        calls.append(query["mode"])
        return {"data": [dm, team_dm, ranked]}  # Even if filtering upstream silently fails.

    monkeypatch.setattr(server, "henrik", henrik)
    result = server.sync_matches("One", "123", "competitive", 1)
    assert result == {"seen": 1, "new": 1, "total": 1, "deathmatch": {"seen": 1, "new": 1, "total": 1}}
    assert calls == ["competitive", "deathmatch"]
    assert server.load_matches() == [ranked]
    assert [p.name for p in (tmp_path / "deathmatch").glob("*.json")] == ["fixture-haven-dm.json"]


def test_range_feed_is_disabled_without_a_configured_source(monkeypatch):
    def fetch(*_args, **_kwargs):
        raise AssertionError("no request without a source")

    monkeypatch.setattr(practice.urllib.request, "urlopen", fetch)
    assert practice.RangeSource(None).read() == ([], "disabled")
