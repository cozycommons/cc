"""Packs a DealSuphx checkpoint into the `MDSW1` file read by `src/suphx_net.rs`.

    python3 -m python.suphx.export_weights best.pt nm2.mdsw --quant fp16

Only the layers used in play are written. The oracle projection and the omniscient critic stay behind.
The byte layout is documented at the top of `src/suphx_net.rs`.
"""

from __future__ import annotations

import argparse
import os
import struct
import sys
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np
import torch

from .layout import RULESETS
from .model import ModelConfig, load_checkpoint

MAGIC = b"MDSW1"
VERSION = 1
QUANTS = {"fp32": 0, "fp16": 1, "int8": 2}

NORM = "norm"
LINEAR = "linear"


def layers(config: ModelConfig) -> List[Tuple[str, str]]:
    """`(kind, state-dict prefix)` in file order."""
    out = [(LINEAR, "trunk.0"), (NORM, "trunk.1")]
    for block in range(3, 3 + config.num_blocks):
        out += [(NORM, f"trunk.{block}.net.0"), (LINEAR, f"trunk.{block}.net.1"), (LINEAR, f"trunk.{block}.net.4")]
    out.append((NORM, f"trunk.{3 + config.num_blocks}"))
    for head in ("belief_head", "state_proj", "act_proj"):
        out += [(LINEAR, f"{head}.0"), (LINEAR, f"{head}.2")]
    out += [(NORM, "scorer.0"), (LINEAR, "scorer.2"), (LINEAR, "scorer.4")]
    return out + [(LINEAR, "value_head.0"), (LINEAR, "value_head.2")]


def _floats(values: np.ndarray, half: bool) -> bytes:
    if half and np.abs(values).max(initial=0.0) > np.finfo(np.float16).max:
        raise ValueError("a weight does not fit in fp16, use --quant fp32 or int8")
    return values.astype("<f2" if half else "<f4").tobytes()


def _int8_rows(weight: np.ndarray) -> bytes:
    scale = (np.abs(weight).max(1) / 127.0).astype("<f4")
    steps = np.rint(weight / np.where(scale > 0, scale, 1.0)[:, None]).clip(-127, 127)
    return scale.tobytes() + steps.astype(np.int8).tobytes()


def pack(state: Dict[str, torch.Tensor], config: ModelConfig, ruleset: str, quant: str) -> bytes:
    half = quant == "fp16"
    out = [MAGIC, struct.pack("<4B3x6I", VERSION, RULESETS.index(ruleset), config.num_players, QUANTS[quant],
                              config.obs_dim, config.act_dim, config.belief_dim, config.hidden, config.num_blocks,
                              config.act_hidden)]
    for kind, name in layers(config):
        weight, bias = (state[f"{name}.{part}"].detach().cpu().float().numpy() for part in ("weight", "bias"))
        if not (np.isfinite(weight).all() and np.isfinite(bias).all()):
            raise ValueError(f"{name} has a weight that is not finite")
        out.append(_int8_rows(weight) if quant == "int8" and kind == LINEAR else _floats(weight, half))
        out.append(_floats(bias, half))
    return b"".join(out)


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="export_weights", description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("checkpoint", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--quant", choices=tuple(QUANTS), default="fp16")
    parser.add_argument("--ruleset", choices=RULESETS, help="only needed if the checkpoint does not say")
    args = parser.parse_args(argv)

    model, payload = load_checkpoint(args.checkpoint, torch.device("cpu"))
    trained = payload["meta"].get("ruleset")
    if trained and args.ruleset not in (None, trained):
        parser.error(f"the checkpoint was trained on {trained}")
    ruleset = trained or args.ruleset
    if ruleset not in RULESETS:
        parser.error("the checkpoint names no ruleset, pass --ruleset")

    data = pack(model.state_dict(), model.config, ruleset, args.quant)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    partial = args.out.with_name(args.out.name + ".partial")
    partial.write_bytes(data)
    os.replace(partial, args.out)
    print(f"{args.out}: {ruleset} {model.config.num_players}p {args.quant}, {len(data) / 1e6:.2f} MB")
    return 0


if __name__ == "__main__":
    sys.exit(main())
