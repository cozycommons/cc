"""Tests for Cozy Coach Fight Study analyzer (study.py) and POST /coach/matches/{id}/analyze."""
from __future__ import annotations

import gzip
import hashlib
import json
from types import SimpleNamespace
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient

from coach import assets, insights, routes, study
from commons_account.routes import current_user
from tests.test_coach import FakeSupabase


def _sample_replay() -> dict:
    return {
        "match_id": "m-study-42",
        "map": "Summit",
        "started_at": "2026-12-13T10:00:00Z",
        "rounds": [
            {"start": 0, "buy_end": 10000},
            {"start": 50000, "buy_end": 60000},
        ],
        "players": {
            "p-me": {"name": "Matt#NA1", "team": "Blue", "agent": "KAY/O", "tracked": True},
            "p-ally": {"name": "Ally#1", "team": "Blue", "agent": "Omen", "tracked": True},
            "p-foe": {"name": "Raze#9", "team": "Red", "agent": "Raze", "tracked": True},
        },
        "tracks": {
            "p-me": [
                [14000, 1000, 1000, 200, 0.0, 0.0, 0],
                [15000, 1000, 1000, 200, 0.0, 0.0, 250],
                [63000, 2000, 2000, 600, 0.0, 0.0, 300],
                [64500, 2000, 2000, 50, 0.0, 0.0, 500],  # fell > 4.5 m
            ],
            "p-foe": [
                [15000, 2500, 1000, 200, 180.0, 0.0, 0],
            ],
        },
        "shots": [
            {"t": 14800, "round": 0, "puuid": "p-me", "weapon": "Guardian", "speed": 220, "x": 1000, "y": 1000, "z": 200},
            {"t": 15000, "round": 0, "puuid": "p-me", "weapon": "Guardian", "speed": 0, "x": 1000, "y": 1000, "z": 200},
        ],
        "damage": [
            {"t": 15000, "round": 0, "puuid": "p-me", "victim": "p-foe", "part": "head", "damage": 195, "killed": True, "wall": False, "x": 2500, "y": 1000, "z": 200},
            {"t": 64500, "round": 1, "puuid": "p-me", "victim": "p-me", "part": "body", "damage": 100, "killed": True, "wall": False, "x": 2000, "y": 2000, "z": 50},
        ],
        "flashes": [
            {
                "t": 13500,
                "round": 0,
                "puuid": "p-me",
                "kind": "kayo_flash",
                "x": 900,
                "y": 1000,
                "z": 200,
                "yaw": 12.0,
                "hits": [{"puuid": "p-foe"}],
                "pop": [14600, 2200, 1000, 260],
            },
        ],
        "utility": [
            {"t": 12000, "end": 28000, "round": 0, "kind": "smoke", "agent": "Omen", "x": 2400, "y": 1000, "z": 200, "radius": 450},
        ],
    }


def test_study_extracts_kills_falls_smoke_and_flash_grades():
    analyzed = study.analyze_replay_document(_sample_replay(), focus_handle="Matt#NA1")
    summary = analyzed["summary"]
    assert summary["map_id"] == "summit"
    assert summary["focus_agent"] == "KAY/O"
    assert summary["kills"] == 1
    assert summary["deaths"] == 1
    assert summary["flashes_thrown"] == 1
    assert summary["enemies_blinded"] == 1
    assert summary["moving_shot_pct"] == 50.0
    assert summary["headshot_pct"] == 50.0

    fights = analyzed["fights"]
    assert len(fights) == 2
    assert fights[0]["category"] == "kill"
    assert fights[1]["category"] == "fall"
    assert fights[1]["metrics_json"]["fell_off_map"] is True
    assert fights[0]["metrics_json"]["weapon"] == "Guardian"
    assert fights[0]["metrics_json"]["distance_m"] == 15.0
    assert fights[0]["metrics_json"]["in_smoke"] is True
    assert isinstance(fights[0]["metrics_json"].get("intel_clues"), list)
    assert any(c["kind"] == "smoke" for c in fights[0]["metrics_json"]["intel_clues"])
    assert "headshot" in fights[0]["reel_tags"]
    assert "moving_shot" in fights[0]["reel_tags"]

    grades = analyzed["utility_grades"]
    assert len(grades) == 1
    assert grades[0]["grade"] == "A"
    assert grades[0]["better_throw_json"]["enemies_blinded"] == 1
    assert grades[0]["better_throw_json"]["converted"] is True
    assert fights[0]["metrics_json"]["opponent_puuid"] == "p-foe"

    # Self-blind should not be counted as an ally blind, and <0.6s enemy graze is ignored.
    doc_self = _sample_replay()
    doc_self["flashes"][0]["hits"] = [
        {"puuid": "p-me", "seconds": 1.6},
        {"puuid": "p-foe", "seconds": 0.35},
    ]
    self_res = study.analyze_replay_document(doc_self, focus_handle="Matt#NA1")
    self_bt = self_res["utility_grades"][0]["better_throw_json"]
    assert self_bt["self_full"] is True
    assert self_bt["allies_blinded"] == 0
    assert self_bt["enemies_blinded"] == 0
    assert self_res["utility_grades"][0]["grade"] == "F"

    # build_throw_snapshot returns active enemies and smokes with eye height (+76 cm)
    snap = study.build_throw_snapshot(_sample_replay(), focus_puuid="p-me", t_ms=15000)
    assert len(snap["enemies"]) == 1
    assert snap["enemies"][0]["eye_cm"][2] == 276.0
    assert len(snap["smokes"]) == 1

    # Missing focus player raises ValueError instead of marking everyone as an enemy
    try:
        study.build_throw_snapshot(_sample_replay(), focus_puuid="unknown-id", t_ms=15000)
        raise AssertionError("Expected ValueError for unknown focus player")
    except ValueError:
        pass


def _mech_trend(you: float, lobby: float, won: int) -> dict:
    return {
        "close_deaths": 0, "flash_peeks": 0, "lobby_close_deaths": 0, "lobby_flash_peeks": 0,
        "duels_you": [won, 20], "duels_lobby": [100, 200],
        "mechanics": {"h": {"you": you, "lobby": lobby, "better": "lower", "unit": "°"}},
    }


def test_mechanics_focus_needs_most_games_worse_than_the_lobby():
    worse_every_game = [_mech_trend(6.0 + i, 4.0, 8) for i in range(6)]
    mixed = [_mech_trend(6.0, 4.0, 8), _mech_trend(3.0, 4.0, 8), _mech_trend(6.0, 4.0, 8), _mech_trend(3.0, 4.0, 8)]

    items = insights.mechanics_focus(worse_every_game)

    assert [i["id"] for i in items] == ["mech-h"]
    assert "6 of 6 games" in items[0]["title"] and "Solid" in items[0]["title"]
    assert insights.mechanics_focus(mixed) == []


def test_duels_vs_lobby_pools_counts_across_games():
    duels = insights.duels_vs_lobby([_mech_trend(6.0, 4.0, 6)] * 5)

    assert duels["you"] == [30, 100] and duels["lobby"] == [500, 1000]
    assert duels["label"] == "Solid"


def test_rate_focus_pools_first_shot_checks_across_games():
    trend = {"rates": {"head_height": {"you": [4, 10], "lobby": [60, 100]}, "first_head": {"you": [2, 10], "lobby": [10, 100]}}}

    items = insights.rate_focus([trend] * 4)

    assert [i["id"] for i in items] == ["rate-head_height"]
    assert items[0]["reel"] == "off_head_height"
    assert "you 16/40 (40%) vs lobby 60%" in items[0]["title"] and "over 4 games" in items[0]["title"]
    assert insights.rate_focus([trend] * 2) == []


def _flash_peek_replay(fired: bool) -> dict:
    doc = _sample_replay()
    doc["tracks"]["p-me"] = [[20000, 1000, 1000, 200, 0.0, 0.0, 0]]
    doc["tracks"]["p-foe"] = [[20000, 1500, 1000, 200, 180.0, 0.0, 0]]
    doc["flashes"] = [{"t": 19000, "round": 0, "puuid": "p-me", "kind": "kayo_flash", "x": 1000, "y": 1000, "z": 200, "hits": []}]
    doc["shots"] = [{"t": 19500, "round": 0, "puuid": "p-me", "weapon": "Vandal", "speed": 0}] if fired else []
    doc["damage"] = [{"t": 20000, "round": 0, "puuid": "p-foe", "victim": "p-me", "part": "head", "damage": 160, "killed": True}]
    return doc


def test_close_death_after_own_flash_without_firing_is_a_flash_peek():
    peek = study.analyze_replay_document(_flash_peek_replay(fired=False), focus_handle="Matt#NA1")
    fought = study.analyze_replay_document(_flash_peek_replay(fired=True), focus_handle="Matt#NA1")

    assert "flash_peek" in peek["fights"][0]["reel_tags"]
    assert (peek["summary"]["close_deaths"], peek["summary"]["flash_peeks"]) == (1, 1)
    assert "flash_peek" not in fought["fights"][0]["reel_tags"]
    assert (fought["summary"]["close_deaths"], fought["summary"]["flash_peeks"]) == (1, 0)


def test_flash_peek_focus_compares_against_lobby_flash_players():
    trends = [{"close_deaths": 23, "flash_peeks": 5, "lobby_close_deaths": 42, "lobby_flash_peeks": 0}]
    item = insights.flash_peek_focus(trends)

    assert item is not None
    assert "5 of 23" in item["title"] and "0 of 42" in item["title"] and "Solid" in item["title"]
    assert insights.flash_peek_focus([{**trends[0], "flash_peeks": 1}]) is None


def test_analyze_match_route_persists_fights_and_grades(tmp_path):
    db = FakeSupabase()
    app = FastAPI()
    app.state.coach_supabase = db
    app.state.coach_assets = assets.CoachMapAssetStore(db, cache_dir=tmp_path / "maps")
    app.include_router(routes.router, prefix="/coach")

    user = SimpleNamespace(id=str(uuid4()), email="player@cozy.test", email_confirmed_at="2026-01-01T00:00:00Z")
    app.dependency_overrides[current_user] = lambda: user
    client = TestClient(app)

    client.put("/coach/profile", json={"game_id": "valorant", "handle": "Matt#NA1"})

    raw_gz = gzip.compress(json.dumps(_sample_replay()).encode("utf-8"))
    sha = hashlib.sha256(raw_gz).hexdigest()
    began = client.post(
        "/coach/uploads/begin",
        json={"game_id": "valorant", "match_id": "m-study-42", "expected_sha256": sha, "expected_bytes": len(raw_gz)},
    ).json()
    db.objects[f"uploads/{user.id}/{began['upload_id']}.json.gz"] = raw_gz
    assert client.post(f"/coach/uploads/{began['upload_id']}/finalize", json={}).status_code == 200

    res = client.post("/coach/matches/m-study-42/analyze?game_id=valorant")
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["analysis_status"] == "ready"
    assert body["fights_count"] == 2
    assert body["utility_grades_count"] == 1

    match = client.get("/coach/matches/m-study-42?game_id=valorant").json()
    assert match["analysis_status"] == "ready"
    assert len(match["fights"]) == 2
    assert len(match["utility_grades"]) == 1

    # Add an older analyzed match whose replay has expired (has_replay=False)
    db.tables["coach_matches"].append({
        "user_id": user.id,
        "game_id": "valorant",
        "match_id": "m-old-expired",
        "map_id": "bind",
        "agent": "KAY/O",
        "played_at": "2026-12-01T10:00:00Z",
        "has_replay": False,
        "replay_pinned": False,
        "analysis_status": "ready",
        "study_summary_json": {"kills": 14, "deaths": 10, "headshot_pct": 25.0, "moving_shot_pct": 10.0},
    })
    db.tables["coach_fights"].append({
        "user_id": user.id,
        "game_id": "valorant",
        "match_id": "m-old-expired",
        "fight_id": "f-expired-1",
        "round_num": 1,
        "t_ms": 15000,
        "category": "kill",
        "metrics_json": {},
        "reel_tags": ["moving_shot"],
    })

    # Add an undated match (played_at=None) and verify it never sorts ahead of dated matches
    db.tables["coach_matches"].append({
        "user_id": user.id,
        "game_id": "valorant",
        "match_id": "m-undated",
        "map_id": "bind",
        "agent": "KAY/O",
        "played_at": None,
        "updated_at": "2026-12-13T18:00:00Z",
        "has_replay": False,
        "replay_pinned": False,
        "analysis_status": "ready",
        "study_summary_json": {},
    })

    ins_res = client.get("/coach/insights?game_id=valorant")
    assert ins_res.status_code == 200, ins_res.text
    ins = ins_res.json()
    # Trends include undated first (nulls last in DESC -> oldest after reverse), then dated chronological
    assert [t["match_id"] for t in ins["trends"]] == ["m-undated", "m-old-expired", "m-study-42"]
    undated, expired, latest = ins["trends"]
    assert undated["kills"] is undated["deaths"] is undated["headshot_pct"] is None
    assert not expired["has_replay"] and expired["kills"] == 14
    assert latest["has_replay"]
    # Reels strictly exclude expired replays (has_replay=False)
    reel_match_ids = {clip["match_id"] for reel in ins["reels"] for clip in reel["clips"]}
    assert reel_match_ids == {"m-study-42"}
    assert ins["before_queue"]["analyzed_matches"] == 3
    assert ins["before_queue"]["playable_replays"] == 1
    assert [item["id"] for item in ins["before_queue"]["focus_items"]] == ["keep-rolling"]
    assert ins["before_queue"]["duels"] is None

    # MCP agent_tools set_profile + analyze_match works end-to-end
    from coach import agent_tools
    prof = agent_tools.set_profile(db, user, handle="Matt#NA1", game_id="valorant")
    assert prof["handle"] == "Matt#NA1"
    mcp_res = agent_tools.analyze_match(db, user, match_id="m-study-42", game_id="valorant")
    assert mcp_res["analysis_status"] == "ready"
    assert mcp_res["fights_count"] == 2

    # Single-auth parallel bootstrap returns profile, maps, matches, cues in one call
    boot_res = client.get("/coach/bootstrap?game_id=valorant")
    assert boot_res.status_code == 200, boot_res.text
    boot = boot_res.json()
    assert boot["profile"]["handle"] == "Matt#NA1"
    assert len(boot["matches"]) == 3
    assert isinstance(boot["maps"], list)
    assert isinstance(boot["cues"], dict)


def test_asset_store_preserves_verified_cache_across_restarts(tmp_path):
    db = FakeSupabase()
    cache_root = tmp_path / "maps"
    sha = "a" * 64
    verified_dir = cache_root / "valorant" / "bind" / sha
    verified_dir.mkdir(parents=True)
    (verified_dir / "manifest.json").write_text('{"kind":"coach-map"}', encoding="utf-8")
    stale_tmp = cache_root / "valorant" / "bind" / f".tmp-{sha}-abcd"
    stale_tmp.mkdir(parents=True)

    store = assets.CoachMapAssetStore(db, cache_dir=cache_root)
    assert verified_dir.is_dir()
    assert not stale_tmp.exists()
    assert ("valorant", "bind", sha) in store._lru


def test_cs2_cloud_upload_analyze_public_and_shared_roundtrip(tmp_path):
    db = FakeSupabase()
    app = FastAPI()
    app.state.coach_supabase = db
    app.state.coach_assets = assets.CoachMapAssetStore(db, cache_dir=tmp_path / "maps")
    app.include_router(routes.router, prefix="/coach")

    owner = SimpleNamespace(id=str(uuid4()), email="matt@cozy.test", email_confirmed_at="2026-01-01T00:00:00Z")
    app.dependency_overrides[current_user] = lambda: owner
    client = TestClient(app)

    client.put("/coach/profile", json={"game_id": "cs2", "handle": "Matt"})

    cs2_doc = {
        "id": "de_mirage-r12",
        "game": "cs2",
        "map": "de_mirage",
        "round": 11,
        "title": "Mirage round 12",
        "start": 0.0,
        "end": 62.5,
        "players": {
            "76561198000000001": {"name": "Matt", "team": "CT"},
            "76561198000000002": {"name": "Jason", "team": "CT"},
            "76561198000000003": {"name": "RivalA", "team": "T"},
            "76561198000000004": {"name": "RivalB", "team": "T"},
        },
        "tracks": {
            "76561198000000001": [[18.0, 10.0, 2.0, 0.0, 90.0, 0.0, 0]],
            "76561198000000003": [[18.0, 22.0, 2.0, 0.0, 270.0, 0.0, 0]],
            "76561198000000004": [[22.0, 24.0, 2.0, 0.0, 270.0, 0.0, 0]],
        },
        "kills": [
            {"t": 18.0, "killer": "76561198000000001", "victim": "76561198000000003", "weapon": "ak47", "headshot": True},
            {"t": 22.0, "killer": "76561198000000004", "victim": "76561198000000001", "weapon": "awp", "headshot": False},
            {"t": 24.0, "killer": "76561198000000002", "victim": "76561198000000004", "weapon": "m4a1", "headshot": False},
        ],
        "grenades": [
            {"t": 15.0, "kind": "flash", "thrower": "76561198000000001", "at": [14.0, 2.0, 1.5]},
            {"t": 12.0, "end": 30.0, "kind": "smoke", "thrower": "76561198000000002", "at": [16.0, 2.0, 0.0]},
        ],
    }

    raw_gz = gzip.compress(json.dumps(cs2_doc).encode("utf-8"))
    sha = hashlib.sha256(raw_gz).hexdigest()
    began = client.post(
        "/coach/uploads/begin",
        json={"game_id": "cs2", "match_id": "de_mirage-r12", "expected_sha256": sha, "expected_bytes": len(raw_gz)},
    )
    assert began.status_code == 200, began.text
    upload_id = began.json()["upload_id"]
    db.objects[f"uploads/{owner.id}/{upload_id}.json.gz"] = raw_gz

    fin = client.post(f"/coach/uploads/{upload_id}/finalize", json={})
    assert fin.status_code == 200, fin.text
    assert fin.json()["map_id"] == "de_mirage"
    assert fin.json()["is_public"] is False

    analyzed = client.post("/coach/matches/de_mirage-r12/analyze?game_id=cs2")
    assert analyzed.status_code == 200, analyzed.text
    body = analyzed.json()
    assert body["analysis_status"] == "ready"
    assert body["fights_count"] == 2
    assert body["summary"]["kills"] == 1
    assert body["summary"]["deaths"] == 1
    assert body["summary"]["headshot_pct"] == 100.0
    assert body["summary"]["flashes_thrown"] == 1

    # Private by default until the owner publishes it
    assert client.get("/coach/public/bootstrap?game_id=cs2").json()["matches"] == []
    vis = client.post("/coach/matches/de_mirage-r12/visibility", json={"game_id": "cs2", "public": True})
    assert vis.status_code == 200 and vis.json()["is_public"] is True

    # Public Open Book bootstrap & replay download work without owner credentials
    pub_boot = client.get("/coach/public/bootstrap?game_id=cs2")
    assert pub_boot.status_code == 200, pub_boot.text
    pub_matches = pub_boot.json()["matches"]
    assert len(pub_matches) == 1
    pub_id = pub_matches[0]["public_id"]
    assert owner.id not in pub_boot.text

    pub_detail = client.get(f"/coach/public/matches/{pub_id}?game_id=cs2")
    assert pub_detail.status_code == 200, pub_detail.text
    assert pub_detail.json()["match"]["map_id"] == "de_mirage"
    assert pub_detail.json()["match"]["fights"][1]["category"] == "trade"

    pub_replay = client.get(f"/coach/public/matches/{pub_id}/replay?game_id=cs2")
    assert pub_replay.status_code == 200
    assert json.loads(pub_replay.content)["map"] == "de_mirage"

    # Collaborative notes & share link both work for CS2 cloud replays
    note_res = client.post(
        f"/coach/public/matches/{pub_id}/notes",
        json={"game_id": "cs2", "round_num": 11, "t_sec": 18.0, "mode": "round", "tag": "good", "text": "Clean Mirage entry"},
    )
    assert note_res.status_code == 200, note_res.text

    share_res = client.post("/coach/matches/de_mirage-r12/share", json={"game_id": "cs2"})
    assert share_res.status_code == 200, share_res.text
    share_token = share_res.json()["share_token"]
    shared_meta = client.get(f"/coach/shared/{share_token}")
    assert shared_meta.status_code == 200
    assert shared_meta.json()["game_id"] == "cs2"
    assert owner.id not in shared_meta.text
    shared_replay = client.get(f"/coach/shared/{share_token}/replay")
    assert shared_replay.status_code == 200
    assert json.loads(shared_replay.content)["id"] == "de_mirage-r12"


def test_week_uses_the_match_score_and_a_five_second_same_round_trade():
    doc = _sample_replay()
    doc["rounds"] = [{}] * 6
    doc["scoreboard"] = {
        "winners": ["Red", "Blue"] * 3,
        "stats": {"p-me": {"score": 1200, "damage": 750, "assists": 1, "headshots": 2, "bodyshots": 7, "legshots": 1}},
        "kills": [
            *[{"round": i, "t": 100, "killer": "p-foe", "victim": "p-me", "assists": []} for i in range(4)],
            {"round": 0, "t": 5100, "killer": "p-ally", "victim": "p-foe", "assists": []},
            {"round": 1, "t": 5101, "killer": "p-ally", "victim": "p-foe", "assists": []},
            {"round": 2, "t": 6000, "killer": "p-ally", "victim": "p-foe", "assists": ["p-me"]},
            {"round": 4, "t": 101, "killer": "p-me", "victim": "p-foe", "assists": []},
        ],
    }
    board = study.round_summary(doc, "p-me")
    assert board["kast"] == 100 * 4 / 6
    assert (board["acs"], board["adr"], board["hs"], board["assists"]) == (200, 125, 20, 1)
    assert board["timeline"][0] == {"won": False, "k": 0, "d": 1, "fk": False, "fd": True}
    assert board["timeline"][4]["fk"]


def test_kast_trade_cannot_cross_rounds_or_precede_death():
    doc = _sample_replay()
    doc["rounds"] = [{}, {}]
    doc["scoreboard"] = {
        "kills": [
            {"round": 0, "t": 100, "killer": "p-foe", "victim": "p-me", "assists": []},
            {"round": 1, "t": 101, "killer": "p-ally", "victim": "p-foe", "assists": []},
            {"round": 1, "t": 102, "killer": "p-foe", "victim": "p-me", "assists": []},
        ],
    }
    assert study.round_summary(doc, "p-me")["kast"] == 0


def test_old_replay_keeps_observed_rounds_without_guessing_assists_or_wins():
    board = study.analyze_replay_document(_sample_replay(), focus_handle="Matt#NA1")["summary"]["scoreboard"]
    assert board["timeline"][0]["fk"] and board["timeline"][1]["d"] == 1
    assert not board["timeline"][1]["fd"]
    assert board["timeline"][0]["won"] is None
    assert board["kast"] is board["assists"] is board["acs"] is board["adr"] is None


def test_week_uses_seven_ranked_games_and_only_compares_retained_replays():
    games = [
        {"match_id": str(i), "mode": "competitive", "has_replay": i != 2,
         "rates": {"head_height": {"you": [2, 10], "lobby": [60, 100]}},
         "height_shots": {"on": [3, 10], "off": [1, 10]}}
        for i in range(8)
    ]
    week = insights.week_summary([*games, {**games[0], "mode": "unrated"}])
    assert week["ids"] == list("1234567")
    assert week["focus"] == ["rate-head_height"]
    assert week["habits"][0]["n"] == 60
    assert week["height_shots"]["on"] == [18, 60]
    assert week["takeaways"][0]["p"] < 0.05


def test_round_summary_excludes_bomb_deaths_and_empty_kills_from_kast():
    doc = _sample_replay()
    doc["rounds"] = [{}, {}]
    doc["scoreboard"] = {
        "winners": ["Blue", "Red"],
        "kills": [
            {"round": 0, "t": 90000, "killer": None, "victim": "p-me", "weapon_type": "Bomb", "assists": []},
            {"round": 1, "t": 15000, "killer": "p-foe", "victim": "p-me", "weapon_type": "Vandal", "assists": []},
        ],
    }
    board = study.round_summary(doc, "p-me")
    assert board["timeline"][0]["d"] == 0
    assert board["timeline"][1]["d"] == 1
    assert board["kast"] == 50.0

    # Empty kills list with non-zero match kills must not report fake 100% KAST
    doc2 = _sample_replay()
    doc2["rounds"] = [{}, {}]
    doc2["scoreboard"] = {"winners": ["Blue", "Red"], "kills": [], "stats": {"p-me": {"deaths": 2}}}
    board2 = study.round_summary(doc2, "p-me")
    assert board2["kast"] is None


def test_fisher_large_sample_fast_and_flash_peek_focus_requires_significance():
    p = insights._fisher(700, 1500, 6250, 12500)
    assert 0.0 < p < 0.02
    assert insights._fisher(-1, 10, 5, 10) == 1.0

    # Lower-or-equal-than-lobby or non-significant flash peek rate must not trigger a fix focus
    better = [{"flash_peeks": 2, "close_deaths": 10, "lobby_flash_peeks": 5, "lobby_close_deaths": 10}]
    assert insights.flash_peek_focus(better) is None
    tiny = [{"flash_peeks": 2, "close_deaths": 5, "lobby_flash_peeks": 2, "lobby_close_deaths": 10}]
    assert insights.flash_peek_focus(tiny) is None
