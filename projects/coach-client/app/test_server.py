import gzip
import json
import time

import pytest

import server

ME, ENEMY = "me-puuid", "enemy-puuid"


def test_world_round_preserves_joined_impacts_and_individual_flash_times(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "DATA", tmp_path)
    monkeypatch.setattr(server, "load_maps", lambda: {"Bind": {"callouts": [{"u": 0, "v": 0, "name": "A"}], "image": "", "xm": 1, "ym": 1, "xa": 0, "ya": 0}})
    shot = {"puuid": ME, "x": 10, "y": 20, "z": 30, "yaw": 1, "pitch": 2}
    hit = {"victim": ENEMY, "part": "body", "damage": 40, "x": 600, "y": -200, "z": 140}
    doc = {"map": "Bind", "rounds": [{"start": 0, "buy_end": 5000}], "players": {}, "tracks": {},
           "abilities": [{"round": 0, "t": 5510, "target": ME, "phase": "nearsight", "end": 6220},
                         {"round": 1, "t": 7010, "phase": "cast"}],
           "shots": [dict(shot, t=t) for t in (1000, 5010, 5100)],
           "damage": [dict(hit, shot=0), dict(hit, shot=1), dict(hit, shot=1, part="head", x=800, wall=True),
                      dict(hit, shot=None)],
           "flashes": [{"puuid": ME, "t": 5500, "x": 0, "y": 0, "z": 50, "pop": [6100, 0, 100, 50],
                        "hits": [{"puuid": ENEMY, "seconds": 0.2, "t": 6150},
                                 {"puuid": ME, "seconds": 1.5}]}]}
    (tmp_path / "replays").mkdir()
    (tmp_path / "matches").mkdir()
    with gzip.open(tmp_path / "replays" / "fight.json.gz", "wt", encoding="utf-8") as f:
        json.dump(doc, f)
    death = {"round": 0, "killer": {"puuid": ENEMY}, "victim": {"puuid": ME},
             "location": {"x": 0, "y": 0}, "weapon": {"name": None, "id": "GrenadeAbility", "type": "Ability"}}
    (tmp_path / "matches" / "fight.json").write_text(json.dumps({"rounds": [{}], "kills": [death]}), encoding="utf-8")

    world = server.replay_round("fight", 0, world=True)
    assert world["kills"][0]["ability_kill"] is True
    assert world["kills"][0]["weapon_id"] == "GrenadeAbility"
    assert world["abilities"] == [{"round": 0, "t": 0.51, "target": ME, "phase": "nearsight", "end": 1.22}]
    landed, missed = world["shots"]
    assert landed[:12] == [0.01, ME, 10, 20, 30, 1, 2, None, None, 1, None, True]
    assert landed[12] == [{"victim": ENEMY, "part": "body", "damage": 40, "at": [600, -200, 140], "wall": False},
                          {"victim": ENEMY, "part": "head", "damage": 40, "at": [800, -200, 140], "wall": True}]
    assert missed[9:] == [0, None, False]
    assert world["flashes"][0]["hits"] == [{"puuid": ENEMY, "seconds": 0.2, "t": 1.15},
                                          {"puuid": ME, "seconds": 1.5, "t": None}]
    flat = server.replay_round("fight", 0)
    assert all(len(s) == 5 for s in flat["shots"])
    assert flat["flashes"][0]["hits"] == [{"puuid": ME, "seconds": 1.5}]


def test_missing_damage_capture_is_distinct_from_a_shot_without_damage():
    doc = {"shots": [{"t": 50, "puuid": ME, "x": 0, "y": 1, "z": 2, "yaw": 3, "pitch": 4}]}
    assert server._world_shots(doc, 0, 100, 0)[0][9] is None
    assert server._world_shots(dict(doc, damage=[]), 0, 100, 0)[0][9] == 0


def test_highrise_reference_rows_rank_current_scores_and_show_missing_pairs(monkeypatch, tmp_path):
    monkeypatch.setattr(server, "DATA", tmp_path)
    poses = [{"shot": shot, "title": shot} for shot in ("missing", "stale", "better", "worst")]
    poses.append({"shot": "void", "title": "Void", "outside_map": True})
    plan = tmp_path / "poses.json"
    plan.write_text(json.dumps({"poses": poses}), encoding="utf-8")
    monkeypatch.setattr(server, "REF_POSES", plan)
    ref = tmp_path / "highrise-ref"
    for folder, ext in (("game", "jpg"), ("viewer", "png"), ("sky", "png")):
        (ref / folder).mkdir(parents=True)
        for shot in ("better", "worst", "void"):
            (ref / folder / f"{shot}.{ext}").touch()
    (ref / "viewer" / "stale.png").touch()
    scores = [{"shot": shot, "loss": loss} for shot, loss in (("stale", 0.7), ("better", 0.1), ("worst", 0.4))]
    scores.append({"shot": "void", "loss": 1.3})
    (ref / "scores.json").write_text(json.dumps({"shots": scores}), encoding="utf-8")

    rows = server.highrise_references()
    assert [row["shot"] for row in rows] == ["worst", "better", "missing", "stale", "void"]
    assert rows[-1]["outside_map"] and rows[-1]["score"] is None
    assert rows[-1]["game"] and rows[-1]["viewer"]
    assert rows[0]["game"] == "/api/highrise-ref/game/worst"
    assert rows[2]["viewer"] is None
    assert rows[3]["viewer"] == "/api/highrise-ref/viewer/stale"
    assert rows[3]["score"] is None


def player(puuid: str, team: str) -> dict:
    return {"puuid": puuid, "team": team}


def kill(round_id: int, killer: str, victim: str, killer_team: str, victim_team: str) -> dict:
    return {
        "round": round_id,
        "time_in_round_in_ms": 30_000,
        "killer": player(killer, killer_team),
        "victim": player(victim, victim_team),
        "location": {"x": 100, "y": 200},
        "weapon": {"id": "w", "name": "Vandal", "type": "Weapon"},
        "player_locations": [
            {"player": player(killer, killer_team), "location": {"x": 900, "y": 800}, "view_radians": 1.0}
        ],
    }


def match(plant_round: int, planter_team: str) -> dict:
    return {
        "metadata": {"match_id": "m1", "map": {"id": "x", "name": "Ascent"}, "started_at": "2026-11-01T00:00:00Z"},
        "players": [
            {"puuid": ME, "team_id": "Blue", "agent": {"name": "KAY/O"}},
            {"puuid": ENEMY, "team_id": "Red", "agent": {"name": "Jett"}},
        ],
        "teams": [{"team_id": "Red"}, {"team_id": "Blue"}],
        "rounds": [
            {"id": i, "plant": {"player": player("p", planter_team)} if i == plant_round else None}
            for i in range(26)
        ],
        "kills": [
            kill(0, ENEMY, ME, "Red", "Blue"),
            kill(13, ME, ENEMY, "Blue", "Red"),
            kill(24, ENEMY, ME, "Red", "Blue"),
            kill(25, ENEMY, ME, "Red", "Blue"),
        ],
    }


def test_sides_follow_halves_and_overtime_from_a_second_half_plant():
    # Blue planted in round 14, so Blue attacks the second half and defends the first.
    events = server.extract_events(match(14, "Blue"), {ME})
    assert [(e["round"], e["side"]) for e in events] == [
        (0, "defense"),
        (13, "attack"),
        (24, "defense"),
        (25, "attack"),
    ]


def test_death_puts_me_at_victim_spot_and_enemy_at_killer_spot():
    death, own_kill, *_ = server.extract_events(match(0, "Red"), {ME})
    assert death["kind"] == "death" and death["me"] == {"x": 100, "y": 200} and death["other"] == {"x": 900, "y": 800}
    assert death["other_agent"] == "Jett" and death["weapon"] == "Vandal"
    assert own_kill["kind"] == "kill" and own_kill["me"] == {"x": 900, "y": 800} and own_kill["other"] == {"x": 100, "y": 200}


def test_no_plant_leaves_side_unknown():
    m = match(-1, "Red")
    assert {e["side"] for e in server.extract_events(m, {ME})} == {None}


def test_minimap_transform_swaps_axes():
    m = {"xm": 7e-05, "ym": -7e-05, "xa": 0.5, "ya": 0.5}
    assert server.to_minimap(m, 1000, 2000) == {"u": 0.64, "v": 0.43}


@pytest.fixture
def ascent(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "DATA", tmp_path)
    maps = {
        "Ascent": {
            "name": "Ascent",
            "callouts": [{"name": "A Main", "u": 0.2, "v": 0.2}, {"name": "B Main", "u": 0.8, "v": 0.8}],
        }
    }
    monkeypatch.setattr(server, "load_maps", lambda: maps)


def test_lineup_gets_nearest_callout_and_drills(ascent):
    body = {
        "map": "Ascent",
        "ability": "knife",
        "side": "attack",
        "title": "Knife B",
        "stand": {"u": 0.5, "v": 0.5},
        "target": {"u": 0.75, "v": 0.7},
    }
    lu = server.create_lineup(body)
    assert lu["callout"] == "B Main"
    assert server.drill_lineup(lu["id"])["drills"] == 1
    assert server.load_lineups()[0]["drills"] == 1


def test_drills_space_out_and_a_miss_starts_over(ascent):
    body = {"map": "Ascent", "ability": "flash", "side": "attack", "title": "F", "stand": {"u": 0.2, "v": 0.2}, "target": {"u": 0.8, "v": 0.8}}
    lu = server.schedule(server.create_lineup(body))
    assert lu["is_due"] and lu["step"] == 0 and not lu["learned"]
    lu = server.drill_lineup(lu["id"])
    assert lu["step"] == 1 and lu["due"] == time.strftime("%Y-%m-%d", time.localtime(time.time() + 86400))  # 1 day
    for _ in range(3):
        lu = server.drill_lineup(lu["id"])
    assert lu["step"] == 4 and lu["learned"] and not lu["is_due"]  # next check in 14 days
    lu = server.drill_lineup(lu["id"], clean=False)
    assert lu["step"] == 0 and not lu["learned"] and lu["due"] > server.today()


def test_catalog_save_uses_existing_trainer_and_preserves_drill_progress(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "DATA", tmp_path)
    haven = next(lu for lu in server.catalog_with_progress() if lu["map"] == "Haven")
    assert haven["saved"] is None
    maps = {"Haven": {"callouts": [{"name": "C Site", **haven["target"]}]}}
    monkeypatch.setattr(server, "load_maps", lambda: maps)

    saved = server.save_catalog_lineup(haven["id"])
    assert saved["video"] == haven["video"]
    assert (saved["side"], saved["ability"], saved["callout"]) == ("attack", "knife", "C Site")
    assert saved["step"] == 0 and saved["is_due"]

    drilled = server.drill_lineup(saved["id"])
    assert server.save_catalog_lineup(haven["id"]) == drilled
    assert len(server.load_lineups()) == 1
    assert next(lu for lu in server.catalog_with_progress() if lu["id"] == haven["id"])["saved"] == drilled
    server.delete_lineup(saved["id"])
    assert all(lu["saved"] is None for lu in server.catalog_with_progress())


def test_lineup_images_replace_and_go_with_the_lineup(ascent):
    body = {"map": "Ascent", "ability": "knife", "side": "attack", "title": "K", "stand": {"u": 0.2, "v": 0.2}, "target": {"u": 0.8, "v": 0.8}}
    lu = server.create_lineup(body)
    server.save_lineup_image(lu["id"], "aim", "image/png", b"png-bytes")
    lu2 = server.save_lineup_image(lu["id"], "aim", "image/jpeg", b"jpg-bytes")
    path, ctype = server.lineup_image(lu["id"], "aim")
    assert lu2["images"] == {"aim": f"{lu['id']}-aim.jpg"} and ctype == "image/jpeg" and path.read_bytes() == b"jpg-bytes"
    assert not server.image_path(lu["id"], "aim", "png").exists()  # the replaced png is gone
    with pytest.raises(server.ApiError):
        server.save_lineup_image(lu["id"], "aim", "text/html", b"<script>")
    server.delete_lineup(lu["id"])
    assert not path.exists()


@pytest.mark.parametrize(
    "patch",
    [{"ability": "smoke"}, {"map": "Nowhere"}, {"title": " "}, {"target": {"u": 2, "v": 0}}, {"side": "both"}],
)
def test_lineup_rejects_bad_input(ascent, patch):
    body = {"map": "Ascent", "ability": "knife", "side": "attack", "title": "x", "stand": {"u": 0, "v": 0}, "target": {"u": 0, "v": 0}}
    with pytest.raises(server.ApiError):
        server.create_lineup({**body, **patch})


def test_place_names_are_saved_with_a_time_and_bad_ones_refused(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "DATA", tmp_path)
    saved = server.save_place_names("de_highrise", {"names": {"Lobby": "  Front   Desk "}, "pieces": {"412": "Stairs"},
                                                    "areas": {"412": "Stairs", "7": "Front Desk"}, "nav_sha256": "ab" * 32})
    assert saved["names"] == {"Lobby": "Front Desk"} and saved["pieces"] == {"412": "Stairs"}
    assert saved["areas"] == {"412": "Stairs", "7": "Front Desk"}
    assert saved["saved"].endswith("Z") and saved["nav_sha256"] == "ab" * 32
    assert server.read_json(tmp_path / "place-names" / "de_highrise.json", {}) == saved
    assert server.save_place_names("de_highrise", {"pieces": {"412": "Stairs"}})["names"] == {}
    cut = server.save_place_names("de_highrise", {"cuts": [{"name": " Vending  machines ", "areas": [7, 9]}], "areas": {"7": "Vending machines"}})
    assert cut["cuts"] == [{"name": "Vending machines", "areas": [7, 9]}]
    # Taking the last name back still saves, so the cut does not return on the next visit.
    assert "cuts" not in server.save_place_names("de_highrise", {"areas": {"7": "Lobby"}})
    for bad in ({}, {"names": {}}, {"names": {"Lobby": ""}}, {"names": {"Lobby": "x" * 61}}, {"names": {"Lobby": 3}}, {"names": [], "pieces": {"1": "a"}},
                {"cuts": [{"name": "", "areas": [7]}]}, {"cuts": [{"name": "Desk", "areas": []}]}, {"cuts": [{"name": "Desk", "areas": ["7"]}]}, {"cuts": {"Desk": [7]}}):
        with pytest.raises(server.ApiError):
            server.save_place_names("de_highrise", bad)


def test_http_gzip_etag_and_replay_cache_invalidation(tmp_path, monkeypatch):
    import gzip
    import threading
    import urllib.error
    import urllib.request
    from http.server import ThreadingHTTPServer

    monkeypatch.setattr(server, "DATA", tmp_path)
    (tmp_path / "matches").mkdir()
    (tmp_path / "replays").mkdir()
    (tmp_path / "coaching.json").write_text(
        json.dumps({"maps": {"Bind": {"cards": [{"id": "entry", "title": "Enter" * 120}], "retired": 0}},
                    "last_map": "Bind", "replay_maps": ["Bind"]}),
        encoding="utf-8",
    )
    rp = tmp_path / "replays" / "r1.json.gz"
    rp.write_bytes(gzip.compress(json.dumps({"match_id": "r1", "map": "Bind", "v": 1}).encode()))
    assert server._load_replays_cached()[0]["v"] == 1
    # Modifying the file invalidates the replay cache.
    rp.write_bytes(gzip.compress(json.dumps({"match_id": "r1", "map": "Bind", "v": 2, "extra": "changed"}).encode()))
    assert server._load_replays_cached()[0]["v"] == 2

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
    port = httpd.server_address[1]
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        base = f"http://127.0.0.1:{port}"
        for path in ("/before-queue", "/api/before-queue"):
            req = urllib.request.Request(base + path, headers={"Accept-Encoding": "gzip"})
            with urllib.request.urlopen(req, timeout=5) as resp:
                assert resp.status == 200
                assert resp.headers.get("Content-Encoding") == "gzip"
                etag = resp.headers.get("ETag")
                assert etag and etag.endswith('-gz"')
                raw = gzip.decompress(resp.read())
                assert len(raw) > 512
            req304 = urllib.request.Request(base + path, headers={"Accept-Encoding": "gzip", "If-None-Match": etag})
            with pytest.raises(urllib.error.HTTPError) as exc:
                urllib.request.urlopen(req304, timeout=5)
            assert exc.value.code == 304
    finally:
        httpd.shutdown()
        httpd.server_close()


def test_viewer_index_and_local_assets(tmp_path, monkeypatch):
    import threading
    from http.client import HTTPConnection
    from http.server import ThreadingHTTPServer

    monkeypatch.setattr(server, "DATA", tmp_path)
    rounds = tmp_path / "viewer-rounds"
    rounds.mkdir()
    indexed = {"id": "demo_r1", "kills": 5}
    (rounds / "manifest.json").write_text(json.dumps({"rounds": [indexed]}))
    (rounds / "demo_r1.json").write_text("{}")
    (rounds / "demo_r2.json").write_text(json.dumps({"map": "de_test", "round": 1, "kills": [{}], "moments": []}))
    (rounds / "broken.json").write_text("{")
    root = tmp_path / "geometry/csgo"
    radar = root / "radar"
    radar.mkdir(parents=True)
    (radar / "de_test.radar.json").write_text("{}")
    (radar / "de_test_lower.webp").write_bytes(b"image")
    (radar / "de_test_default.png").write_bytes(b"fallback")
    models = root / "models/ct"
    models.mkdir(parents=True)
    (models / "player.glb").write_bytes(b"model")
    (models / "index.json").write_bytes(b"{}")
    (models / "secret.txt").write_bytes(b"private")
    (root / "outside.json").write_text("{}")
    with ThreadingHTTPServer(("127.0.0.1", 0), server.Handler) as httpd:
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        try:
            def get(path, status=200):
                conn = HTTPConnection(*httpd.server_address, timeout=5)
                try:
                    conn.request("GET", "/api/" + path)
                    res = conn.getresponse()
                    assert res.status == status, path
                    return res.getheader("Content-Type"), res.read()
                finally:
                    conn.close()

            rows = json.loads(get("viewer-rounds")[1])["rounds"]
            assert len(rows) == 2 and rows[0] == indexed
            assert (rows[1]["id"], rows[1]["roundNumber"], rows[1]["kills"]) == ("demo_r2", 2, 1)
            get("csgo-places/de_test", 404)
            assert json.loads(get("csgo-places/de_test?zones=1")[1]) == {"places": [], "zones": []}
            zones = {"places": [], "zones": [{"letter": "A"}]}
            (root / "de_test.zones.json").write_text(json.dumps(zones))
            assert json.loads(get("csgo-places/de_test?zones=1")[1]) == zones
            get("csgo-places/de_test", 404)
            (root / "de_test.places.json").write_text('{"places":[{}]}')
            assert json.loads(get("csgo-places/de_test?zones=1")[1]) == {"places": [{}]}
            assert get("csgo-radar/de_test") == ("application/json", b"{}")
            assert get("csgo-radar/de_test/lower") == ("image/webp", b"image")
            assert get("csgo-radar/de_test/default") == ("image/png", b"fallback")
            assert get("csgo-models/ct/player.glb") == ("model/gltf-binary", b"model")
            assert get("csgo-models/ct/index.json") == ("application/json", b"{}")
            for path in ["csgo-models/../outside.json", "csgo-models/%2e%2e/outside.json",
                         "csgo-models//ct/index.json", "csgo-models/ct/secret.txt", "csgo-models/ct/playerXglb",
                         "csgo-radar/de_test/../outside", "csgo-radar/de_test/top", "csgo-radar/de_test/lower.webp"]:
                get(path, 404)
        finally:
            httpd.shutdown()


def test_scene_cover_refreshes_when_collision_arrives(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "DATA", tmp_path)
    monkeypatch.setattr(server, "load_maps", lambda: {"Bind": {
        "callouts": [], "image": "", "xm": 1, "ym": 1, "xa": 0, "ya": 0}})
    monkeypatch.setattr(server, "_load_replays_cached", lambda name: [])
    monkeypatch.setattr(server.map3d, "floors", lambda docs: {})
    geometry = tmp_path / "geometry"
    geometry.mkdir()
    (tmp_path / "replays").mkdir()
    (geometry / "Bind.json").write_text('{"scene":{"version":3}}', encoding="utf-8")
    (geometry / "Bind.tri.gz").touch()
    for part in server.SCENE_PARTS:
        (geometry / f"Bind.{part}").touch()
    collision = geometry / "Bind.collision.tri.gz"
    panel = {"kind": "wood", "vertices": [0, 0, 0, 1, 0, 0, 0, 1, 0]}
    monkeypatch.setattr(server, "cover", lambda path, name: [panel] if collision.exists() else [])
    assert server.map_3d("Bind")["cover"] == []
    collision.touch()
    assert server.map_3d("Bind")["cover"] == [panel]
    collision.unlink()
    assert server.map_3d("Bind")["cover"] == []


def test_csgo_lab_batches_and_feedback(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "DATA", tmp_path)
    vr = tmp_path / "viewer-rounds"
    vr.mkdir()
    round_doc = lambda n, kills=1: {
        "map": "de_highrise",
        "game": "csgo",
        "round": n,
        "kills": [{"t": 2.0}] * kills,
        "moments": [],
        "roundInfo": {"winner": "CT", "scoreBefore": [0, 0]},
    }
    (vr / "s1_w01_pmax24.json").write_text(json.dumps(round_doc(0, 1)), encoding="utf-8")
    (vr / "s1_w01_stage1.json").write_text(json.dumps(round_doc(0, 2)), encoding="utf-8")
    (vr / "auto_w02_off.json").write_text(json.dumps(round_doc(1, 0)), encoding="utf-8")
    (vr / "auto_w02_on.json").write_text(json.dumps(round_doc(1, 1)), encoding="utf-8")
    (vr / "solo_demo_r1.json").write_text(json.dumps(round_doc(0, 3)), encoding="utf-8")
    (vr / "stage1.batch.json").write_text(json.dumps({
        "id": "stage1_gunplay",
        "title": "Stage 1 Gunplay",
        "armALabel": "OFF (Play Max 24)",
        "armBLabel": "ON (Stage 1)",
        "pairs": [{
            "id": "w01",
            "label": "W01 Contact",
            "a": "s1_w01_pmax24",
            "b": "s1_w01_stage1",
            "metrics": {"aKills": 1, "bKills": 2},
        }],
    }), encoding="utf-8")

    # Manifest file should not leak into /api/viewer-rounds
    vr_ids = [r["id"] for r in server.viewer_rounds()["rounds"]]
    assert "stage1.batch" not in vr_ids
    assert set(vr_ids) == {"s1_w01_pmax24", "s1_w01_stage1", "auto_w02_off", "auto_w02_on", "solo_demo_r1"}

    data = server.csgo_lab_batches()
    batch_ids = [b["id"] for b in data["batches"]]
    assert batch_ids == ["stage1_gunplay", "auto"]
    assert data["batches"][0]["pairs"][0]["metrics"] == {"aKills": 1, "bKills": 2}
    assert data["batches"][1]["armALabel"] == "OFF (off)"
    assert data["batches"][1]["armBLabel"] == "ON (on)"
    assert len(data["demos"]) == 1 and data["demos"][0]["title"] == "solo_demo"

    saved = server.save_csgo_lab_feedback({
        "batch": "stage1_gunplay",
        "pair_id": "w01",
        "arm_a": "s1_w01_pmax24",
        "arm_b": "s1_w01_stage1",
        "viewed_arm": "b",
        "blind": True,
        "verdict": "better",
        "t": 3.456,
        "follow": "Garret",
        "note": "cleaner crouch spray",
    })
    assert saved["ok"] and saved["count"] == 1
    assert saved["entry"]["t"] == 3.46
    assert server.csgo_lab_batches()["feedback"]["stage1_gunplay:w01"]["verdict"] == "better"

    with pytest.raises(server.ApiError):
        server.save_csgo_lab_feedback({"batch": "stage1_gunplay", "pair_id": "w01", "verdict": "invalid"})



def test_watch3d_and_viewer_assets_come_from_the_viewer_folder(tmp_path, monkeypatch):
    import threading
    from http.client import HTTPConnection
    from http.server import ThreadingHTTPServer

    viewer = tmp_path / "viewer"
    assets = viewer / "assets"
    (assets / "chunks").mkdir(parents=True)
    (viewer / "index.html").write_text("<!doctype html>viewer")
    (assets / "main.js").write_text("export {};")
    (assets / "chunks" / "a.css").write_text("body{}")
    (assets / "notes.txt").write_text("private")
    (tmp_path / "outside.js").write_text("secret")
    monkeypatch.setattr(server, "VIEWER", viewer)
    with ThreadingHTTPServer(("127.0.0.1", 0), server.Handler) as httpd:
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        try:
            def get(path, status=200):
                conn = HTTPConnection(*httpd.server_address, timeout=5)
                try:
                    conn.request("GET", path)
                    res = conn.getresponse()
                    assert res.status == status, path
                    return res.getheader("Content-Type"), res.read()
                finally:
                    conn.close()

            for page in ("/watch3d", "/replay3d.html"):
                assert get(page) == ("text/html; charset=utf-8", b"<!doctype html>viewer")
            assert get("/viewer/assets/main.js") == ("text/javascript; charset=utf-8", b"export {};")
            assert get("/viewer/assets/chunks/a.css") == ("text/css; charset=utf-8", b"body{}")
            for path in ("/viewer/assets/../../outside.js", "/viewer/assets/%2e%2e/%2e%2e/outside.js",
                         "/viewer/assets/notes.txt", "/viewer/assets//main.js", "/viewer/assets/missing.js",
                         "/replay-core.js", "/cs2-viewer.js"):
                get(path, 404)
        finally:
            httpd.shutdown()


def test_unavailable_map_skips_report_files(monkeypatch):
    monkeypatch.setattr(server, "load_maps", lambda: {})
    monkeypatch.setattr(server, "read_json", lambda *_: pytest.fail("unknown map read from disk"))
    assert server.site_hits("Missing", None, None)["sites"] == []
    assert server.meta_coverage("Missing") == {"rounds": []}


def test_rival_rejects_invalid_identity_before_lookup(monkeypatch):
    monkeypatch.setattr(server, "henrik", lambda *_: pytest.fail("invalid identity sent to API"))
    with pytest.raises(server.ApiError) as err:
        server.add_rival("two/fields#123")
    assert err.value.status == 400


def test_names_are_single_encoded_segments(monkeypatch, tmp_path):
    monkeypatch.setattr(server, "DATA", tmp_path)
    requests = []

    def lookup(path, **params):
        requests.append(path)
        if "/account/" in path:
            return {"data": {"region": "na", "puuid": "test-player"}}
        return {"data": []}

    monkeypatch.setattr(server, "henrik", lookup)
    server.sync_matches("Café Player", "A1", "competitive", 1)
    assert requests == [
        "/valorant/v2/account/Caf%C3%A9%20Player/A1",
        "/valorant/v4/matches/na/pc/Caf%C3%A9%20Player/A1",
        "/valorant/v4/matches/na/pc/Caf%C3%A9%20Player/A1",
    ]


def test_api_credentials_stay_on_the_intended_request(monkeypatch):
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    requests = []

    class Service(BaseHTTPRequestHandler):
        def do_GET(self):
            requests.append((self.path, self.headers.get("Authorization")))
            if self.path == "/valorant/redirect":
                self.send_response(302)
                self.send_header("Location", "/unexpected")
            else:
                self.send_response(200)
            self.end_headers()
            self.wfile.write(b"{}")

    with ThreadingHTTPServer(("127.0.0.1", 0), Service) as httpd:
        base = f"http://127.0.0.1:{httpd.server_port}"
        monkeypatch.setattr(server, "MAPS_URL", base + "/maps")
        monkeypatch.setattr(server, "HENRIK", base)
        monkeypatch.setattr(server, "api_key", lambda: "stub")
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        try:
            assert server.http_json(server.MAPS_URL) == {}
            assert server.henrik("/valorant/account") == {}
            with pytest.raises(server.ApiError, match="HTTP 302"):
                server.henrik("/valorant/redirect")
            with pytest.raises(server.ApiError, match="Unknown data service"):
                server.http_json(base + "/other")
            assert requests == [("/maps", None), ("/valorant/account", "stub"), ("/valorant/redirect", "stub")]
        finally:
            httpd.shutdown()


def test_local_files_require_a_single_name_per_component(tmp_path):
    assert server.local_path(tmp_path, "reports", "Bind.json") == tmp_path / "reports" / "Bind.json"
    for name in ("", ".", "..", "sub/name", r"sub\name", "C:drive", "name."):
        with pytest.raises(server.ApiError) as err:
            server.local_path(tmp_path, name)
        assert err.value.status == 400


def test_unknown_saved_image_cannot_remove_another_file(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "DATA", tmp_path)
    prior = tmp_path / "unrelated.png"
    prior.write_bytes(b"keep")
    server.write_json(tmp_path / "lineups.json", [{"id": "ab1234567890", "images": {"aim": "../unrelated.png"}}])
    with pytest.raises(server.ApiError):
        server.delete_lineup("ab1234567890")
    assert prior.read_bytes() == b"keep"


def test_only_this_apps_pages_reach_the_api(tmp_path, monkeypatch):
    import threading
    from http.client import HTTPConnection
    from http.server import ThreadingHTTPServer

    monkeypatch.setattr(server, "DATA", tmp_path)
    saved = tmp_path / "place-names" / "Ascent.json"
    with ThreadingHTTPServer(("127.0.0.1", 0), server.Handler) as httpd:
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        port = httpd.server_address[1]

        def call(method, host, headers=None, body=None):
            conn = HTTPConnection("127.0.0.1", port, timeout=5)
            try:
                conn.putrequest(method, "/api/place-names/Ascent", skip_host=True)
                conn.putheader("Host", host)
                for name, value in (headers or {}).items():
                    conn.putheader(name, value)
                data = json.dumps(body).encode() if body is not None else b""
                conn.putheader("Content-Length", str(len(data)))
                conn.endheaders(data)
                return conn.getresponse().status
            finally:
                conn.close()

        try:
            names = {"names": {"A": "Heaven"}}
            assert call("GET", f"evil.example:{port}") == 403
            assert call("GET", "evil.example") == 403
            assert call("POST", f"evil.example:{port}", {"Origin": f"http://evil.example:{port}"}, names) == 403
            assert call("POST", f"127.0.0.1:{port}", {"Origin": "https://evil.example", "Content-Type": "text/plain"}, names) == 403
            assert call("POST", f"127.0.0.1:{port}", {"Content-Type": "application/json"}, names) == 403
            assert not saved.exists()
            assert call("GET", f"localhost:{port}") == 200
            json_post = {"Origin": f"http://127.0.0.1:{port}", "Content-Type": "application/json"}
            assert call("POST", f"127.0.0.1:{port}", json_post, names) == 200
            assert json.loads(saved.read_text())["names"] == {"A": "Heaven"}
        finally:
            httpd.shutdown()
