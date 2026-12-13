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
    assert "headshot" in fights[0]["reel_tags"]
    assert "moving_shot" in fights[0]["reel_tags"]

    grades = analyzed["utility_grades"]
    assert len(grades) == 1
    assert grades[0]["grade"] == "B"
    assert grades[0]["better_throw_json"]["enemies_blinded"] == 1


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
