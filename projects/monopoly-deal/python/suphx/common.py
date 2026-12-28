"""Device selection, logging and the small argument groups every command shares."""

from __future__ import annotations

import argparse
import json
import os
import random
import time
from pathlib import Path
from typing import Any, Dict

import numpy as np
import torch

from .layout import RULESETS
from .vec_env import DEFAULT_MAX_ACTIONS


def pick_device(name: str) -> torch.device:
    if name == "auto":
        name = "cuda" if torch.cuda.is_available() else "cpu"
    device = torch.device(name)
    if device.type == "cuda":
        if not torch.cuda.is_available():
            raise RuntimeError("CUDA was requested but this PyTorch build cannot see a GPU")
        torch.set_float32_matmul_precision("high")
        vram_frac = os.environ.get("MD_VRAM_FRACTION")
        if vram_frac:
            torch.cuda.set_per_process_memory_fraction(float(vram_frac), device.index or 0)
    return device


def autocast(device: torch.device) -> torch.amp.autocast:
    enabled = device.type == "cuda" and torch.cuda.is_bf16_supported()
    return torch.amp.autocast(device.type, dtype=torch.bfloat16, enabled=enabled)


def seed_everything(seed: int) -> None:
    random.seed(seed)
    np.random.seed(seed % 2**32)
    torch.manual_seed(seed)


def write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, default=_plain) + "\n", encoding="utf-8")


def plain(value: Any) -> Any:
    """Strips NumPy, tensors and paths, so the value survives JSON and a weights-only load."""
    return json.loads(json.dumps(value, default=_plain))


def _plain(value: Any) -> Any:
    if isinstance(value, np.generic):
        return value.item()
    if isinstance(value, (np.ndarray, torch.Tensor)):
        return value.tolist()
    if isinstance(value, Path):
        return str(value)
    raise TypeError(type(value).__name__)


class RunLog:
    """Appends one JSON object per row and prints the numbers in short form."""

    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.path = path
        self.started = time.monotonic()

    def write(self, kind: str, step: int, row: Dict[str, Any]) -> None:
        elapsed = round(time.monotonic() - self.started, 1)
        with open(self.path, "a", encoding="utf-8") as handle:
            handle.write(json.dumps({"kind": kind, "step": step, "elapsed": elapsed, **row}, default=_plain) + "\n")
        shown = " ".join(f"{k}={v:.4g}" if isinstance(v, float) else f"{k}={v}"
                         for k, v in row.items() if not isinstance(v, (dict, list)))
        print(f"[{elapsed:8.1f}s] {kind} {step}: {shown}", flush=True)


def add_model_args(parser: argparse.ArgumentParser) -> None:
    group = parser.add_argument_group("model (ignored when a checkpoint is given)")
    group.add_argument("--hidden", type=int, default=384)
    group.add_argument("--blocks", type=int, default=4)
    group.add_argument("--act-hidden", type=int, default=192)
    group.add_argument("--dropout", type=float, default=0.05)


def add_run_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--device", default="auto", help="auto, cuda, cuda:0 or cpu")
    parser.add_argument("--seed", type=int, default=20_261_226)
    parser.add_argument("--smoke", action="store_true", help="tiny run that only checks the code path")


def add_env_args(parser: argparse.ArgumentParser) -> None:
    group = parser.add_argument_group("Rust environment")
    group.add_argument("--lib", help="path to the cdylib (default target/release, or $MD_LIB)")
    group.add_argument("--n-envs", type=int, default=512)
    group.add_argument("--threads", type=int, default=8)
    group.add_argument("--budget", type=int, default=40, help="plays ApexBot may consider per decision")
    group.add_argument("--profile", help="ApexBot profile JSON (default: the compiled one)")
    group.add_argument("--max-actions", type=int, default=DEFAULT_MAX_ACTIONS, help="legal actions kept per decision")
    group.add_argument("--ruleset", choices=RULESETS, help="default: from the checkpoint")
    group.add_argument("--players", type=int, choices=(2, 3, 4, 5), help="default: from the checkpoint")


def resolve_table(args: argparse.Namespace, meta: Dict[str, Any], players: int) -> None:
    """Fills ruleset and players from a checkpoint and rejects a mismatch."""
    if args.players not in (None, players):
        raise ValueError(f"the checkpoint plays {players} players, not {args.players}")
    trained = meta.get("ruleset")
    if trained and args.ruleset not in (None, trained):
        raise ValueError(f"the checkpoint was trained on {trained}, not {args.ruleset}")
    args.players = players
    args.ruleset = args.ruleset or trained or "no_mercy"
