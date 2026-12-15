"""Audit the installed replay parser on one imported match and print aggregate JSON."""

from __future__ import annotations

import argparse
import gzip
import json
import math
import os
import statistics
import subprocess
import tempfile
from collections import Counter, defaultdict
from pathlib import Path


PROJECTILES = {
    b"Projectile_Grenadier_E_SuppressionBlade": "knife",
    b"Projectile_Grenadier_Q_SemtexBasic": "molly",
}


def xyz(location: dict) -> tuple[float, float, float]:
    return location["x"], location["y"], location["z"]


def scan_events(path: Path) -> dict:
    casts = {}
    pops = defaultdict(list)
    samples = defaultdict(list)
    projectiles = defaultdict(Counter)
    projectile_actors = {}
    projectile_actors_with_movement = defaultdict(set)
    with path.open("rb") as events:
        for line in events:
            if b'"valorant_flash_' in line:
                event = json.loads(line)
                guid = event["flash_actor_net_guid"]
                kind = event["type"].removeprefix("valorant_flash_")
                if kind == "cast":
                    casts[guid] = event
                elif kind == "exploded":
                    pops[guid].append(event)
                elif kind == "path_updated" and event["location"] is not None:
                    if event["source"] == "replicated_movement":
                        samples[guid].append(event)
                continue

            if not any(marker in line for marker in PROJECTILES) and b'"MulticastSetPath"' not in line:
                continue
            event = json.loads(line)
            guid = event.get("actor_net_guid")
            if event["type"] == "actor_spawned":
                identity = " ".join(event.get(key) or "" for key in ("archetype_path", "replication_class_path"))
                for marker, projectile in PROJECTILES.items():
                    if marker.decode() in identity:
                        projectile_actors[guid] = projectile
                        projectiles[projectile]["spawns"] += 1
                        projectiles[projectile]["spawn_locations"] += event["location"] is not None
            elif event["type"] == "export_group_received":
                # Actor payload property names retain their C# casing. FRepMovement
                # has a dedicated serializer that writes its location in snake case.
                movement = (event.get("payload") or {}).get("ReplicatedMovement") or {}
                group = event.get("export_group_path") or ""
                for marker, projectile in PROJECTILES.items():
                    if marker.decode() in group:
                        projectiles[projectile]["decoded_actor_updates"] += 1
                        if movement.get("location") is not None:
                            projectiles[projectile]["movement_locations"] += 1
                            projectile_actors_with_movement[projectile].add(guid)
                        projectile_actors[guid] = projectile
            elif event["type"] == "rpc_received" and guid in projectile_actors:
                payload = event.get("payload") or {}
                if event.get("function_name") == "MulticastSetPath":
                    points = payload.get("NetworkedProjectilePath") or []
                    if points:
                        projectiles[projectile_actors[guid]]["path_rpcs"] += 1
                        projectiles[projectile_actors[guid]]["path_points"] += sum(
                            point is not None and point.get("Location") is not None for point in points
                        )

    by_kind = defaultdict(Counter)
    delays = defaultdict(list)
    scaled_pop_distances = defaultdict(list)
    first_sample_gaps = defaultdict(lambda: defaultdict(list))
    first_sample_delays = defaultdict(list)
    for guid in casts.keys() | pops.keys():
        cast = casts.get(guid)
        kind = (cast or pops[guid][0])["flash_kind"]
        counts = by_kind[kind]
        counts["casts"] += cast is not None
        updates = samples[guid]
        counts["casts_with_movement"] += cast is not None and bool(updates)
        counts["movement_locations"] += len(updates)
        if cast is not None and cast["location"] is not None and updates:
            first = updates[0]
            first_sample_delays[kind].append(first["time_ms"] - cast["time_ms"])
            for scale in (0.01, 0.1, 1, 10, 100):
                scaled = [scale * coordinate for coordinate in xyz(first["location"])]
                first_sample_gaps[kind][scale].append(math.dist(xyz(cast["location"]), scaled) / 100)
        for pop in pops[guid]:
            counts["explosions"] += 1
            counts[pop["evidence"]] += 1
            counts["pop_locations"] += pop["location"] is not None
            last = next((event for event in reversed(updates) if event["time_ms"] <= pop["time_ms"]), None)
            if last is None:
                continue
            delays[kind].append(pop["time_ms"] - last["time_ms"])
            if pop["location"] == last["location"]:
                counts["pop_matches_last_movement_location"] += 1
                if cast is not None and cast["location"] is not None:
                    scaled = [100 * coordinate for coordinate in xyz(pop["location"])]
                    scaled_pop_distances[kind].append(math.dist(xyz(cast["location"]), scaled) / 100)

    for kind, values in scaled_pop_distances.items():
        by_kind[kind]["median_cast_to_pop_m_after_scaling_movement"] = round(statistics.median(values), 2)
    for kind, values in delays.items():
        by_kind[kind]["median_last_sample_before_pop_ms"] = statistics.median(values)
        by_kind[kind]["max_last_sample_before_pop_ms"] = max(values)
    for kind, scales in first_sample_gaps.items():
        by_kind[kind]["median_first_sample_delay_ms"] = statistics.median(first_sample_delays[kind])
        by_kind[kind]["median_cast_to_first_sample_m_by_scale"] = {
            str(scale): round(statistics.median(values), 2) for scale, values in scales.items()
        }
    for name in PROJECTILES.values():
        projectiles[name]["actors_with_movement"] = len(projectile_actors_with_movement[name])
    return {"flashes": by_kind, "projectiles": dict(projectiles)}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--map", default="Bind", help="Map of the imported replay to audit")
    args = parser.parse_args()

    local = Path(os.environ["LOCALAPPDATA"])
    lab = local / "cozy-coach"
    data = Path(os.environ.get("TAPE_STUDIO_DATA", Path(__file__).resolve().parents[1] / "data"))
    demos = local / "VALORANT" / "Saved" / "Demos"
    maps = Counter()
    replay = None
    for path in sorted((data / "replays").glob("*.json.gz")):
        with gzip.open(path, "rt", encoding="utf-8") as infile:
            doc = json.load(infile)
        maps[doc["map"]] += 1
        vrf = demos / path.name.replace(".json.gz", ".vrf")
        if replay is None and doc["map"].casefold() == args.map.casefold() and vrf.is_file():
            replay = vrf
    if replay is None:
        parser.error(f"No imported {args.map} replay with a matching .vrf in {demos}")

    temp_root = data / "tmp"
    temp_root.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="projectile-probe-", dir=temp_root) as temp:
        work = Path(temp)
        subprocess.run(
            [str(lab / "dotnet" / "dotnet.exe"), str(lab / "vrf-cli" / "CliReader.dll"),
             "export", str(replay), "-o", str(work)],
            check=True, capture_output=True, timeout=900, creationflags=subprocess.CREATE_NO_WINDOW,
        )
        manifest = json.loads((work / "manifest.json").read_text(encoding="utf-8"))
        summary = scan_events(work / "events.ndjson")
        summary.update(
            imported_maps=maps,
            replay_build=manifest.get("replay_build"),
            parser_version=manifest.get("parser_version"),
            export_bytes=sum(path.stat().st_size for path in work.iterdir() if path.is_file()),
        )
    print(json.dumps(summary, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
