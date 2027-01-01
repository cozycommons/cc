"""Explicit post-rematch execution on the PC. Preparation never enters this module."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path

from . import paired_scale as paired
from . import v2_fleet_export as fleet
from .v2_model import load_checkpoint


def gpu_chunk(queue: Path, name: str, train: list[str]) -> None:
    base = os.environ.get("RIG_API", "http://127.0.0.1:8829").rstrip("/")
    with urllib.request.urlopen(f"{base}/api/fleet/admit?host=pc&kind=gpu", timeout=10) as response:
        if json.load(response).get("admit") is not True:
            raise SystemExit(75)
    commands = paired.gpu_commands(name, train)
    tool = [sys.executable, str(queue)]
    bid = subprocess.run([*tool, *commands["bid"][2:]], text=True, stdout=subprocess.PIPE)
    print(bid.stdout, flush=True)
    if bid.returncode:
        raise SystemExit(bid.returncode)
    identity = json.loads(bid.stdout)["bid"]["id"]
    try:
        subprocess.run([*tool, *commands["claim"][2:-1], identity], check=True)
        lane = commands["lane"]
        lane[lane.index("--") + 1] = sys.executable
        subprocess.run(lane, check=True)
    finally:
        subprocess.run([*tool, *commands["release"][2:-1], identity], check=True)


def train_pair(protocol: dict, out: Path, queue: Path) -> None:
    import torch

    for name in paired.ARMS:
        commands = protocol["commands"][name]
        folder = out / name
        if paired.gpu_commands(name, commands["train"]) != commands["gpu"]:
            raise ValueError("GPU lane command differs from protocol")
        while True:
            log = folder / "train-v2.jsonl"
            if log.exists():
                last = json.loads(log.read_text(encoding="utf-8").splitlines()[-1])
                if last["kind"] == "done":
                    break
            gpu_chunk(queue, name, commands["train"])
            if not log.exists():
                raise RuntimeError("training stopped before the first log entry")
            last = json.loads(log.read_text(encoding="utf-8").splitlines()[-1])
            if last["kind"] != "done" and last.get("reason") != "time limit":
                raise SystemExit("training interrupted, re-run start to resume")
        _, checkpoint = load_checkpoint(folder / "best_ship.pt", torch.device("cpu"))
        if checkpoint["meta"].get("protocol_sha256") != protocol["sha256"]:
            raise ValueError("checkpoint from another experiment")
        subprocess.run([sys.executable, *commands["export"][1:]], check=True)
    subprocess.run([sys.executable, *protocol["commands"]["scorecard"][1:]], check=True)


def start(args: argparse.Namespace) -> None:
    if not args.fleet_queue.is_file() or not shutil.which("lane"):
        raise ValueError("start needs the PC fleet_queue.py and GPU lane wrapper")
    if args.games_target < 60000 or args.h2h_deals < 2048:
        raise ValueError("start requires at least 60000 games and 2048 deals")
    fleet.check_binary(args.binary)
    if args.search == "gen2+adaptive" and b"adaptive" not in args.binary.read_bytes():
        raise ValueError("supply an arena binary built with adaptive search")
    design = paired.design(args)
    paired.lock(args.out / "design.json", {**design, "binary_sha256": fleet.file_sha256(args.binary)})
    active = args.out / ".active"
    with active.open("x") as handle:
        handle.write(str(os.getpid()))
    try:
        plan = design["boat"]
        result = fleet.main(plan["command"][3:])
        if result:
            raise SystemExit(result)
        args.data_shards = [args.out / "data" / s["name"] for s in plan["shards"]]
        protocol = paired.prepare(args)
        train_pair(protocol, args.out, args.fleet_queue)
    finally:
        active.unlink()
