"""Freeze paired Small and Large training, then adjudicate the two live comparisons."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
from dataclasses import asdict
from pathlib import Path

import numpy as np

from . import v2_fleet_export as fleet
from . import v2_train
from .common import plain
from .scale_audit import inference_cost
from .v2_dataset import ShardDataset
from .v2_export import read_weights
from .v2_layout import OBS_DIM_V3

ARMS = ("small", "large")
SEARCHES = ("gen2", "gen3", "gen2+adaptive")
OPPONENTS = "mirror:0.40,apex:0.10,apex_rush:0.15,apex_fortress:0.10,apex_predator:0.15,noisy:0.10"
CLI = ["python", "-m", "python.suphx.cli"]
SPLIT = {"val_fraction": 0.1, "split_seed": 0}
EXPORT_SEED = 20261230
FIRST_GAME = 1_000_000


def digest(obj: dict) -> str:
    return hashlib.sha256(json.dumps(obj, sort_keys=True, allow_nan=False).encode()).hexdigest()


def lock(path: Path, body: dict) -> dict:
    """Idempotent on resume. A modified file or changed plan needs a new directory."""
    record = {**body, "sha256": digest(body)}
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        with path.open("x", encoding="utf-8") as handle:
            json.dump(record, handle, indent=2, allow_nan=False)
            handle.write("\n")
    except FileExistsError:
        if read_lock(path) != record:
            raise ValueError(f"{path} is already locked with different inputs")
    return record


def read_lock(path: Path) -> dict:
    record = json.loads(path.read_text(encoding="utf-8"))
    stored = record.pop("sha256")
    if digest(record) != stored:
        raise ValueError(f"changed lock: {path}")
    return {**record, "sha256": stored}


def boat_plan(args: argparse.Namespace) -> dict:
    count, ttl, parallel = min(args.games_target, args.boat_shards), args.boat_ttl, args.boat_parallel
    if not 1 <= parallel <= 2 or ttl < 900 or count * ttl > 10 * 3600:
        raise ValueError("Boat requires 1-2 concurrent VMs, TTL >= 900 s and <= 10 VM-hours in total")
    shards = fleet.plan_shards(args.ruleset, args.players, args.games_target, count, EXPORT_SEED, FIRST_GAME, 3)
    flags = f"--engine {args.search} --eps 0.05 --max-actions 128 --opponents {OPPONENTS}"
    command = ["python", "-m", "python.suphx.v2_fleet_export", args.ruleset, str(args.players),
               str(args.games_target), "--shards", str(count), "--parallel", str(parallel), "--ttl", str(ttl),
               "--retries", "0", "--paired-budget", "--obs-version", "3", "--seed", str(EXPORT_SEED), "--first-game", str(FIRST_GAME),
               "--binary", str(args.binary), "--model", str(args.live), "--out", str(args.out / "data"),
               "--export-flags", flags]
    return {"command": command, "shards": [asdict(s) for s in shards], "vm_seconds": count * ttl,
            "parallel": parallel, "opponents": OPPONENTS}


def dataset_manifest(paths: list[Path], data: ShardDataset) -> dict:
    train, val = data.split(SPLIT["val_fraction"], SPLIT["split_seed"])
    split = {**SPLIT, "algorithm": "ShardDataset.split: SplitMix64(game_id, seed) < val_fraction"}
    for name, rows in (("train", train), ("val", val)):
        games = np.unique(data.game[rows]).astype("<u4", copy=False)
        split[name + "_games"] = len(games)
        split[name + "_games_sha256"] = hashlib.sha256(games).hexdigest()
    shards = [{"path": str(path), "sha256": fleet.file_sha256(path), "records": shard.count,
               "unpacked_sha256": fleet.file_sha256(shard.path) if path != shard.path else None}
              for path, shard in zip(paths, data.shards, strict=True)]
    return {"shards": shards, "split": split, "obs_dim": data.obs_dim, "players": data.num_players,
            "ruleset": data.ruleset, "games": split["train_games"] + split["val_games"]}


def validate_dataset(protocol: dict, paths: list[Path], data: ShardDataset) -> None:
    if dataset_manifest(paths, data) != protocol["dataset"]:
        raise ValueError("training shards or held-out games differ from protocol")


def spec(text: str) -> tuple[int, int]:
    try:
        values = dict(piece.split("=") for piece in text.split(","))
        if set(values) != {"hidden", "blocks"}:
            raise ValueError
        return int(values["hidden"]), int(values["blocks"])
    except ValueError:
        raise argparse.ArgumentTypeError("expected hidden=H,blocks=B") from None


def design(args: argparse.Namespace) -> dict:
    if args.small_spec != (384, 4) or args.large_spec not in ((512, 6), (640, 6)):
        raise ValueError("pair hidden=384,blocks=4 with hidden=512 or 640,blocks=6")
    if args.h2h_deals < 2 or not 0 <= args.h2h_seed_start <= 2**64 - args.h2h_deals:
        raise ValueError("invalid H2H seed range")
    if args.max_bytes <= 0 or not (math.isfinite(args.max_latency_ratio) and args.max_latency_ratio > 0):
        raise ValueError("invalid size or latency cap")
    if any(c in str(args.out) for c in (",", "\n", "\r")):
        raise ValueError("arena CSV engine names cannot contain commas or line breaks")
    live, meta, _ = read_weights(args.live.read_bytes())
    if (meta["version"], meta["ruleset"], live.num_players) != (1, args.ruleset, args.players):
        raise ValueError("expected live v1 weights for the requested table")
    arms = {}
    shared = ["--ablation", "full", "--select-metric", "composite", "--device", "cuda", "--resume",
              "--epochs", "6", "--batch-size", "4096", "--buffer-mb", "256", "--max-minutes", "18",
              "--seed", "20261230", "--val-fraction", str(SPLIT["val_fraction"]), "--split-seed", str(SPLIT["split_seed"])]
    for name, (h, b) in zip(ARMS, (args.small_spec, args.large_spec)):
        arms[name] = {"hidden": h, "blocks": b, "act_hidden": 192, **inference_cost(h, b, args.players)}
    return {"ruleset": args.ruleset, "players": args.players, "search": args.search, "live_search": "gen2",
            "live": {"path": str(args.live), "sha256": fleet.file_sha256(args.live)},
            "games_target": args.games_target, "boat": boat_plan(args), "arms": arms, "training_args": shared,
            "composite": v2_train.COMPOSITE_WEIGHTS, "h2h": {"seed_start": args.h2h_seed_start, "deals": args.h2h_deals},
            "rule": {"comparisons": 2, "ci": 0.975, "z": 2.2414, "lower_pp_strictly_above": 0,
                     "unit": "seat-rotated deal", "max_int8_bytes": args.max_bytes,
                     "max_browser_p95_ratio": args.max_latency_ratio,
                     "minimum_games": 60000, "minimum_deals": 2048,
                     "tie_break": "Prefer Small if both pass unless paired Large minus Small lower 95% bound > 0"}}


def gpu_commands(name: str, train: list[str]) -> dict:
    job = f"monopoly-deal-{name}"
    queue = ["python", "{fleet_queue}"]
    return {
        "bid": [*queue, "bid", "--json", "--project", "arcade", "--host", "pc", "--resource", "gpu",
                "--job", job, "--duration-min", "20", "--need-ram-gb", "6"],
        "claim": [*queue, "claim", "--id", "{bid_id}"],
        "lane": ["lane", "run", "--project", "arcade", "--job", job, "--max-min", "20", "--", *train],
        "release": [*queue, "release", "--id", "{bid_id}"],
    }


def commands(plan: dict, paths: list[Path], out: Path) -> dict:
    protocol = str(out / "protocol.json")
    common = ["--data", *map(str, paths), "--cache", str(out / "cache"), "--paired-protocol", protocol]
    weights = {name: str(out / f"{name}.mdsw3") for name in ARMS}
    result = {}
    parser = argparse.ArgumentParser()
    v2_train.add_args(parser)
    for name, shape in plan["arms"].items():
        args = [*common, *plan["training_args"], "--out", str(out / name), "--hidden", str(shape["hidden"]),
                "--blocks", str(shape["blocks"]), "--act-hidden", str(shape["act_hidden"])]
        train = [*CLI, "train-v2", *args]
        result[name] = {"train": train, "gpu": gpu_commands(name, train), "weights": weights[name],
                        "hyperparameters": plain(vars(parser.parse_args(args))),
                        "export": [*CLI, "export-v2", str(out / name / "best_ship.pt"), weights[name], "--quant", "int8"]}
    live = plan["live"]["path"]
    match = plan["h2h"]
    result["scorecard"] = [*CLI, "scorecard-v2", *common, "--models", live, *weights.values(), "--device", "cpu",
                           "--split-seed", str(SPLIT["split_seed"]), "--val-fraction", str(SPLIT["val_fraction"]),
                           "--json", str(out / "scorecard.json")]
    arena = ["md-arena", "h2h", plan["ruleset"], str(plan["players"]), str(match["deals"]), "4",
             "--seed", str(match["seed_start"])]
    search = plan["search"]
    champs = [piece for w in weights.values() for piece in ("--champ", f"{search}@{w}")]
    if search != plan["live_search"]:
        champs += ["--champ", search]
    result["vs_live"] = [*arena, "--model", live, "--base", plan["live_search"], *champs,
                         "--out", str(out / "vs-live.csv")]
    result["direct"] = [*arena, "--model", weights["small"], "--base", search,
                        "--champ", f"{search}@{weights['large']}", "--out", str(out / "direct.csv")]
    return result


def prepare(args: argparse.Namespace) -> dict:
    plan = design(args)
    if not (args.out / "protocol.json").exists() and any(
            (args.out / arm / "last.pt").exists() for arm in ARMS):
        raise ValueError("cannot preregister over an existing training run")
    paths = sorted(args.data_shards)
    data = ShardDataset.open(paths, args.out / "cache")
    if (data.ruleset, data.num_players, data.obs_dim) != (args.ruleset, args.players, OBS_DIM_V3):
        raise ValueError("expected MDSX3 for the requested table")
    dataset = dataset_manifest(paths, data)
    if dataset["games"] < args.games_target:
        raise ValueError(f"only {dataset['games']} distinct games for a target of {args.games_target}")
    design_path = args.out / "design.json"
    if design_path.exists():
        design_lock = read_lock(design_path)
        if any(design_lock[k] != v for k, v in plan.items()):
            raise ValueError("settings differ from pre-export design")
        manifest = json.loads((args.out / "data/manifest.json").read_text(encoding="utf-8"))
        expected = {s["name"]: s for s in plan["boat"]["shards"]}
        if (manifest["plan"]["inputs"] != {"md-arena": design_lock["binary_sha256"],
                                           "model.mdsw": plan["live"]["sha256"]}
                or set(expected) != {p.name for p in paths}):
            raise ValueError("wrong Boat inputs")
        for path, shard, lo, hi in zip(paths, dataset["shards"], data.first[:-1], data.first[1:], strict=True):
            item = expected[path.name]
            start = item["first_game"]
            if (manifest["shards"][path.name]["sha256"] != shard["sha256"]
                    or not np.array_equal(np.unique(data.game[lo:hi]), np.arange(start, start + item["games"]))):
                raise ValueError("Boat shard hash or game range differs from plan")
        plan["export_manifest"] = manifest
        plan["design_sha256"] = design_lock["sha256"]
    plan["dataset"] = dataset
    plan["data_origin"] = "verified Boat export" if design_path.exists() else "operator-supplied shards"
    plan["commands"] = commands(plan, paths, args.out)
    protocol = lock(args.out / "protocol.json", plan)
    print(f"Locked {args.out / 'protocol.json'} {protocol['sha256']}")
    return protocol


def add_args(parser: argparse.ArgumentParser) -> None:
    actions = parser.add_subparsers(dest="action", required=True)
    for action in ("prepare", "start"):
        p = actions.add_parser(action)
        p.add_argument("--ruleset", required=True, choices=fleet.RULESETS)
        p.add_argument("--players", required=True, type=int, choices=(2, 3, 4))
        p.add_argument("--search", required=True, choices=SEARCHES)
        p.add_argument("--games-target", type=int, default=60000)
        p.add_argument("--h2h-deals", type=int, default=2048)
        p.add_argument("--h2h-seed-start", type=int, default=790000)
        p.add_argument("--small-spec", type=spec, default=(384, 4))
        p.add_argument("--large-spec", type=spec, default=(512, 6))
        p.add_argument("--max-bytes", type=int, default=4 << 20)
        p.add_argument("--max-latency-ratio", type=float, default=1.0)
        p.add_argument("--boat-shards", type=int, default=10)
        p.add_argument("--boat-ttl", type=int, default=3600)
        p.add_argument("--boat-parallel", type=int, default=2)
        p.add_argument("--binary", type=Path, default=Path("md-arena-linux"))
        p.add_argument("--live", type=Path, required=True)
        p.add_argument("--out", type=Path, required=True)
        if action == "prepare":
            p.add_argument("--data-shards", nargs="+", required=True, type=Path)
        else:
            p.add_argument("--fleet-queue", type=Path, default=Path(os.getenv("FLEET_QUEUE", "fleet_queue.py")))
    p = actions.add_parser("collect")
    p.add_argument("--protocol", required=True, type=Path)
    p.add_argument("--timing", required=True, type=Path)
    p.add_argument("--out", required=True, type=Path)
    p = actions.add_parser("evaluate")
    p.add_argument("--protocol", required=True, type=Path)
    p.add_argument("--scorecard", required=True, type=Path)
    p.add_argument("--h2h", required=True, type=Path)
    p.add_argument("--out", required=True, type=Path)


def run(args: argparse.Namespace) -> None:
    if args.action == "prepare":
        prepare(args)
    elif args.action == "start":
        from .scale_runner import start
        start(args)
    elif args.action == "collect":
        from .scale_verdict import collect
        collect(args)
    else:
        from .scale_verdict import evaluate
        evaluate(args)
