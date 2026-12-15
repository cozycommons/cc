import gzip
import json

from ability_coverage import audit


def test_kill_and_cast_counts_do_not_imply_a_visible_effect(tmp_path):
    (tmp_path / "accounts.json").write_text('[{"puuid":"me"}]', encoding="utf-8")
    (tmp_path / "replays").mkdir()
    (tmp_path / "matches").mkdir()
    doc = {
        "map": "Pearl", "rounds": [{}], "players": {"me": {"agent": "KAY/O"}},
        "flashes": [{"kind": "kayo_flash_drive_underhand", "puuid": None}],
    }
    with gzip.open(tmp_path / "replays" / "test.json.gz", "wt", encoding="utf-8") as stream:
        json.dump(doc, stream)
    match = {
        "players": [{"puuid": "me", "agent": {"name": "KAY/O"}, "ability_casts": {"grenade": 2}}],
        "kills": [{"killer": {"puuid": "me"}, "weapon": {"type": "Ability", "id": "GrenadeAbility"}}],
    }
    (tmp_path / "matches" / "test.json").write_text(json.dumps(match), encoding="utf-8")
    result = audit(tmp_path)
    assert result["agents"]["KAY/O"] == {"grenade": 2, "kill/GrenadeAbility": 1}
    assert result["my_flashes"] == {}
    assert len(result["warnings"]) == 3


def test_ability_events_join_only_observed_effect_windows(tmp_path):
    import replay_ingest

    hit = {"type": "valorant_nearsight_player_hit", "nearsight_actor_net_guid": 1,
           "target_character_net_guid": 12, "effect_id": 3, "nearsight_kind": "reyna_leer",
           "time_ms": 2200, "target_subject": "one"}
    end = dict(hit, type="valorant_nearsight_player_effect_ended", applied_time_ms=2200, time_ms=3100)
    lines = [
        {"type": "actor_spawned", "archetype_path": "/Default__Projectile_Clay_4_Projectile_Primary_C", "time_ms": 1100},
        {"type": "actor_spawned", "archetype_path": "/Default__Projectile_Clay_4_Projectile_Secondary_C", "time_ms": 1400},
        hit, dict(hit, target_character_net_guid=13, target_subject="two"),
        dict(end, target_character_net_guid=13, applied_time_ms=2100), end,
    ]
    path = tmp_path / "events.ndjson"
    path.write_text("".join(json.dumps(e) + "\n" for e in lines), encoding="utf-8")
    _, _, events = replay_ingest.read_events(path)
    match = {"metadata": {"map": {"name": "Bind"}, "match_id": "bind"}, "kills": [], "players": []}
    doc = replay_ingest.build({}, match, [0], [1000], events, {})
    launch, one, two = doc["abilities"]
    assert launch["ability"] == "Paint Shells" and launch["phase"] == "launch"
    assert one["target"] == "one" and one["end"] == 3100
    assert two["target"] == "two" and "end" not in two
