"""Tests for Cozy Coach Fight Study analyzer (study.py) and POST /coach/matches/{id}/analyze."""
from __future__ import annotations

import gzip
import hashlib
import json
from types import SimpleNamespace
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient

from coach import assets, routes, study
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
        "study_summary_json": {"kills": 5, "deaths": 5, "headshot_pct": 10.0, "moving_shot_pct": 5.0},
    })

    ins_res = client.get("/coach/insights?game_id=valorant")
    assert ins_res.status_code == 200, ins_res.text
    ins = ins_res.json()
    # Trends include undated first (nulls last in DESC -> oldest after reverse), then dated chronological
    assert [t["match_id"] for t in ins["trends"]] == ["m-undated", "m-old-expired", "m-study-42"]
    # Reels strictly exclude expired replays (has_replay=False)
    reel_match_ids = {clip["match_id"] for reel in ins["reels"] for clip in reel["clips"]}
    assert reel_match_ids == {"m-study-42"}
    assert ins["before_queue"]["analyzed_matches"] == 3
    assert ins["before_queue"]["playable_replays"] == 1
    assert any(item["id"] == "moving-shots" for item in ins["before_queue"]["focus_items"])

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
