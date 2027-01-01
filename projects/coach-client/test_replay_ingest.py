from __future__ import annotations

import gzip
import json
from pathlib import Path
import sys
import tempfile
import unittest

CLIENT_DIR = Path(__file__).resolve().parent
if str(CLIENT_DIR) not in sys.path:
    sys.path.insert(0, str(CLIENT_DIR))

import replay_ingest  # noqa: E402

MATCH_ID = "00000000-0000-4000-8000-000000000001"
ROUND_STARTS = [1_000, 60_000]
BUY_ENDS = [5_000, 65_000]
SHOOTER, TARGET = 11, 22
POSITIONS = {SHOOTER: (0.0, 0.0, 100.0), TARGET: (1_000.0, 0.0, 100.0)}
PUUIDS = {SHOOTER: "player-a", TARGET: "player-b"}
SHOT_T = 7_000
FLASH_T = 8_000
SMOKE_T, SMOKE_CLOSED_T = 10_000, 20_000
ROCKET_T = 61_000


def fixture_match(match_id: str = MATCH_ID) -> dict:
    kills = []
    for tir in (2_000, 3_000, 4_000):
        kills.append({
            "round": 0,
            "time_in_round_in_ms": tir,
            "killer": {"puuid": PUUIDS[SHOOTER]},
            "victim": {"puuid": PUUIDS[TARGET]},
            "player_locations": [
                {"player": {"puuid": PUUIDS[c]}, "location": {"x": x, "y": y}}
                for c, (x, y, _z) in POSITIONS.items()
            ],
        })
    return {
        "metadata": {"match_id": match_id, "map": {"name": "Ascent"}, "started_at": "2026-01-01T00:00:00Z"},
        "players": [
            {"puuid": PUUIDS[SHOOTER], "name": "Alpha", "tag": "A1", "team_id": "Red", "agent": {"name": "Jett"}},
            {"puuid": PUUIDS[TARGET], "name": "Bravo", "tag": "B2", "team_id": "Blue", "agent": {"name": "Sova"}},
        ],
        "rounds": [{}, {}],
        "kills": kills,
    }


def _rpc(t: int, name: str, payload: dict | None = None) -> dict:
    return {"type": "rpc_received", "time_ms": t, "function_name": name, "payload": payload or {}}


def fixture_events() -> list[dict]:
    events: list[dict] = []
    for start, buy_end in zip(ROUND_STARTS, BUY_ENDS):
        events.append(_rpc(start, "ClientRoundStart"))
        events.append(_rpc(buy_end, "ClientBuyPhaseEnd"))
    sx, sy, sz = POSITIONS[SHOOTER]
    tx, ty, _tz = POSITIONS[TARGET]
    events.append({
        "type": "valorant_shot_received",
        "time_ms": SHOT_T,
        "shot": {
            "location": {"x": sx, "y": sy, "z": sz + replay_ingest.EYE},
            "rotation": {"yaw": 0.0, "pitch": 359.0},
            "attack_vectors": [{"x": 1.0, "y": 0.0, "z": -0.026}],
            "equippable": {"name": "Vandal", "category": "Rifle"},
            "ammo_remaining": 24,
        },
    })
    events.append(_rpc(SHOT_T, replay_ingest.DAMAGE_RPC, {
        "RegionalDamage": "regional_damage__headshot",
        "DamageImpactLocation": {"x": tx - 10, "y": ty, "z": 150.0},
        "EventInstigatorPawn": {"net_guid": SHOOTER},
        "DamageDealt": 160,
        "DamageKilledTarget": True,
        "IsWallPenetration": False,
    }))
    events.append({"type": "valorant_flash_cast", "time_ms": FLASH_T, "flash_actor_net_guid": 77,
                   "caster_subject": PUUIDS[SHOOTER], "flash_kind": "skye_guiding_light",
                   "location": {"x": sx, "y": sy, "z": 176.0}, "rotation": {"yaw": 0.0}})
    events.append({"type": "valorant_flash_path_updated", "time_ms": FLASH_T + 200, "flash_actor_net_guid": 77,
                   "location": {"x": 500.0, "y": 0.0, "z": 200.0}})
    events.append({"type": "valorant_flash_exploded", "time_ms": FLASH_T + 600, "flash_actor_net_guid": 77,
                   "location": {"x": 800.0, "y": 0.0, "z": 200.0}})
    events.append({"type": "valorant_flash_player_hit", "time_ms": FLASH_T + 620, "flash_actor_net_guid": 77,
                   "target_subject": PUUIDS[TARGET], "initial_duration_seconds": 2.0})
    events.append({"type": "actor_spawned", "time_ms": SMOKE_T, "actor_net_guid": 88,
                   "archetype_path": "/Game/Characters/Wraith/Zone_Wraith_4_Smoke_C",
                   "location": {"x": 500.0, "y": 500.0, "z": 0.0}, "rotation": {"yaw": 90.0}})
    events.append({"type": "actor_closed", "time_ms": SMOKE_CLOSED_T, "actor_net_guid": 88})
    events.append({"type": "actor_spawned", "time_ms": ROCKET_T, "actor_net_guid": 99,
                   "archetype_path": "/Game/Characters/Clay/Default__Projectile_Clay_X_Rocket_C"})
    events.append({"type": "actor_spawned", "time_ms": ROCKET_T, "actor_net_guid": 100,
                   "archetype_path": "/Game/Props/Crate_C"})
    events.sort(key=lambda e: e["time_ms"])
    return events


def fixture_movement() -> list[dict]:
    rows = []
    for t in range(0, 90_000, 50):
        for c, (x, y, z) in POSITIONS.items():
            rows.append({"time_ms": t, "shooter_character_net_guid": c, "position": {"x": x, "y": y, "z": z},
                         "velocity": {"x": 3.0, "y": 4.0, "z": 0.0}, "yaw": 0.0 if c == SHOOTER else 180.0,
                         "pitch": 0.0})
    rows.append({"error_sentinel": True})
    return rows


def write_export(out: Path) -> None:
    out.mkdir(parents=True, exist_ok=True)
    (out / "manifest.json").write_text(json.dumps({"replay_build": "fixture-build", "parser_version": "fixture-parser"}),
                                       encoding="utf-8")
    with (out / "events.ndjson").open("w", encoding="utf-8") as f:
        for e in fixture_events():
            f.write(json.dumps(e) + "\n")
    with (out / "movement.ndjson").open("w", encoding="utf-8") as f:
        for m in fixture_movement():
            f.write(json.dumps(m) + "\n")


class FakeExportRunner:
    def __init__(self, returncode: int = 0, writes: bool = True) -> None:
        self.returncode = returncode
        self.writes = writes
        self.commands: list[list[str]] = []

    def __call__(self, cmd, **kwargs):
        self.commands.append(list(cmd))
        if self.writes:
            write_export(Path(cmd[cmd.index("-o") + 1]))
        returncode = self.returncode

        class Proc:
            stdout = ""
            stderr = "boom" if returncode else ""

        Proc.returncode = returncode
        return Proc()


class ReplayIngestTests(unittest.TestCase):
    def test_keeps_scoreboard_inputs_without_kill_locations(self) -> None:
        match = fixture_match()
        match["metadata"]["queue"] = {"id": "competitive"}
        match["rounds"][0]["winning_team"] = "Red"
        match["players"][0]["stats"] = {"score": 500, "damage": {"dealt": 275}}
        match["kills"][0]["assistants"] = [{"puuid": "mate"}]
        match["kills"][0]["weapon"] = {"name": "Spike", "type": "Bomb"}
        with tempfile.TemporaryDirectory() as tmp:
            export = Path(tmp)
            write_export(export)
            doc = replay_ingest.compact_from_export(export, match)
        board = doc["scoreboard"]
        self.assertEqual(doc["mode"], "competitive")
        self.assertEqual(board["winners"], ["Red", None])
        self.assertEqual(board["stats"]["player-a"]["damage"], 275)
        self.assertEqual(board["stats"]["player-a"]["score"], 500)
        self.assertEqual(
            board["kills"][0],
            {
                "round": 0,
                "t": 2000,
                "killer": "player-a",
                "victim": "player-b",
                "assists": ["mate"],
                "weapon_type": "Bomb",
            },
        )
        self.assertIsNone(board["kills"][1]["weapon_type"])

    def test_build_produces_compact_recording(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            export = Path(tmp) / "export"
            write_export(export)
            doc = replay_ingest.compact_from_export(export, fixture_match())

        self.assertEqual(doc["match_id"], MATCH_ID)
        self.assertEqual(doc["map"], "Ascent")
        self.assertEqual((doc["build"], doc["parser"]), ("fixture-build", "fixture-parser"))
        self.assertEqual(doc["mapped_characters"], 2)
        self.assertEqual(doc["rounds"], [{"start": s, "buy_end": b} for s, b in zip(ROUND_STARTS, BUY_ENDS)])
        self.assertEqual(doc["players"]["player-a"], {"name": "Alpha#A1", "team": "Red", "agent": "Jett", "tracked": True})
        self.assertEqual(set(doc["tracks"]), {"player-a", "player-b"})
        row = doc["tracks"]["player-a"][0]
        self.assertEqual(row, [0, 0, 0, 100, 0.0, 0.0, 5])
        times = [r[0] for r in doc["tracks"]["player-a"]]
        self.assertIn(SHOT_T - 50, times)
        self.assertNotIn(40_050, times)

        [shot] = doc["shots"]
        self.assertEqual((shot["puuid"], shot["weapon"], shot["round"], shot["tir"]), ("player-a", "Vandal", 0, SHOT_T - BUY_ENDS[0]))
        self.assertEqual(shot["pitch"], -1.0)
        [hit] = doc["damage"]
        self.assertEqual((hit["puuid"], hit["victim"], hit["part"], hit["damage"], hit["killed"], hit["shot"]),
                         ("player-a", "player-b", "head", 160, True, 0))
        [flash] = doc["flashes"]
        self.assertEqual(flash["path"], [[FLASH_T + 200, 500, 0, 200]])
        self.assertEqual(flash["pop"], [FLASH_T + 600, 800, 0, 200])
        self.assertEqual(flash["hits"], [{"puuid": "player-b", "seconds": 2.0, "t": FLASH_T + 620}])
        [smoke] = doc["utility"]
        self.assertEqual((smoke["kind"], smoke["agent"], smoke["end"], smoke["end_tir"], smoke["yaw"]),
                         ("smoke", "Omen", SMOKE_CLOSED_T, SMOKE_CLOSED_T - BUY_ENDS[0], 90.0))
        [rocket] = doc["abilities"]
        self.assertEqual((rocket["agent"], rocket["ability"], rocket["round"]), ("Raze", "Showstopper", 1))
        json.dumps(doc)

    def test_swiftplay_uses_complete_phase_pairs_when_round_events_are_missing(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "events.ndjson"
            events = [_rpc(40, "ClientRoundStart")]
            events += [_rpc(t, "ClientGamePhaseBegin", {"NewPhase": phase}) for t, phase in (
                (49, 2), (64, 3), (45057, 4), (122065, 5), (129057, 6), (129212, 3), (159057, 4),
            )]
            path.write_text("".join(json.dumps(e) + "\n" for e in events), encoding="utf-8")
            self.assertEqual(replay_ingest.read_events(path, 2)[:2], ([64, 129212], [45057, 159057]))
            events[-1]["time_ms"] = 129200
            path.write_text("".join(json.dumps(e) + "\n" for e in events), encoding="utf-8")
            with self.assertRaisesRegex(replay_ingest.ReplayPrerequisiteError, "ordered timeline"):
                replay_ingest.read_events(path, 2)

    def test_ingest_writes_and_loads_replay(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            data = Path(tmp) / "data"
            vrf = Path(tmp) / f"{MATCH_ID}.vrf"
            vrf.write_bytes(b"vrf")
            runner = FakeExportRunner()
            summary = replay_ingest.ingest(vrf, data, ["CliReader"], fixture_match, log=lambda _m: None, runner=runner)

            self.assertEqual(summary, {"match_id": MATCH_ID, "map": "Ascent", "players_tracked": 2, "shots": 1, "hits": 1, "flashes": 1})
            self.assertEqual(runner.commands[0][:3], ["CliReader", "export", str(vrf)])
            self.assertEqual(list((data / "tmp").iterdir()), [])
            [doc] = replay_ingest.load_replays(data, "Ascent")
            self.assertEqual(doc["match_id"], MATCH_ID)
            self.assertEqual(replay_ingest.load_replays(data, "Bind"), [])

    def test_prerequisites_fail_explicitly(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            vrf = Path(tmp) / f"{MATCH_ID}.vrf"
            vrf.write_bytes(b"vrf")
            with self.assertRaisesRegex(replay_ingest.ReplayPrerequisiteError, "is for"):
                replay_ingest.compact_replay(vrf, fixture_match("other"), ["CliReader"], runner=FakeExportRunner())
            no_locations = fixture_match()
            for k in no_locations["kills"]:
                k["player_locations"] = []
            with self.assertRaisesRegex(replay_ingest.ReplayPrerequisiteError, "player_locations"):
                replay_ingest.compact_replay(vrf, no_locations, ["CliReader"], runner=FakeExportRunner())
            extra_rounds = fixture_match()
            extra_rounds["rounds"].append({})
            with self.assertRaisesRegex(replay_ingest.ReplayPrerequisiteError, "buy-phase ends"):
                replay_ingest.compact_replay(vrf, extra_rounds, ["CliReader"], runner=FakeExportRunner())
            with self.assertRaisesRegex(RuntimeError, "rc=3"):
                replay_ingest.compact_replay(vrf, fixture_match(), ["CliReader"], runner=FakeExportRunner(3, writes=False))


if __name__ == "__main__":
    unittest.main()
