"""Packs a v2/v3 checkpoint into an `MDSW2`/`MDSW3` file, and reads `MDSW1`, `MDSW2` and `MDSW3` files back.

The header and v1 layers match `MDSW1`. The fusion layers follow and are always `f32`.
"""

from __future__ import annotations

import argparse
import os
import struct
from pathlib import Path
from typing import Any, Dict, List, Tuple

import numpy as np
import torch
from torch import Tensor

from . import export_weights as v1
from . import v2_layout as v2
from .layout import BELIEF_PER_SLOT, RULESETS
from .v2_model import DealSuphxNetV2, ModelConfigV2, load_checkpoint

_HEADER = struct.Struct("<5s4B3x6I")


def _shapes(config: ModelConfigV2) -> Dict[str, Tuple[int, ...]]:
    with torch.device("meta"):
        return {name: tuple(t.shape) for name, t in DealSuphxNetV2(config).state_dict().items()}


def fusion_tensors(d: int) -> List[Tuple[str, Tuple[int, ...]]]:
    """Name and shape of the tensors that `MDSW2`/`MDSW3` add, in file order."""
    return [
        ("target_proj.weight", (d, BELIEF_PER_SLOT + v2.OPPONENT_WIDTH)), ("target_proj.bias", (d,)),
        ("emb_color_from.weight", (v2.NUM_COLOR_CODES, d)), ("emb_color_to.weight", (v2.NUM_COLOR_CODES, d)),
        ("emb_card_bucket.weight", (v2.NUM_CARD_BUCKETS, d)),
        ("flags_proj.weight", (d, v2.NUM_FLAG_BITS)), ("flags_proj.bias", (d,)),
    ]


def pack(state: Dict[str, Tensor], config: ModelConfigV2, ruleset: str, quant: str) -> bytes:
    if config.obs_dim == v2.OBS_DIM_V3:
        magic, version = v2.WEIGHTS_MAGIC_V3, v2.VERSION_V3
    elif config.obs_dim == v2.OBS_DIM_V2:
        magic, version = v2.WEIGHTS_MAGIC, v2.VERSION
    else:
        raise ValueError(f"unsupported obs_dim {config.obs_dim}")
    base = v1.pack(state, config, ruleset, quant)
    out = [magic, bytes([version]), base[len(magic) + 1:]]
    for name, shape in fusion_tensors(config.act_hidden):
        values = state[name].detach().cpu().float().numpy()
        if values.shape != shape or not np.isfinite(values).all():
            raise ValueError(f"{name} has the wrong shape or a weight that is not finite")
        out.append(values.astype("<f4").tobytes())
    return b"".join(out)


def read_weights(data: bytes) -> Tuple[ModelConfigV2, Dict[str, Any], Dict[str, Tensor]]:
    """Returns the config, header facts and dequantized tensors, and rejects a file of the wrong length."""
    if len(data) < _HEADER.size:
        raise ValueError("the weights file is truncated")
    magic, version, ruleset, players, quant, obs, act, belief, hidden, blocks, d = _HEADER.unpack_from(data)
    if (magic, version) not in (
        (v1.MAGIC, v1.VERSION),
        (v2.WEIGHTS_MAGIC, v2.VERSION),
        (v2.WEIGHTS_MAGIC_V3, v2.VERSION_V3),
    ):
        raise ValueError("not an MDSW1, MDSW2 or MDSW3 file")
    if (version, obs) not in (
        (v1.VERSION, v2.OBS_DIM_V2),
        (v2.VERSION, v2.OBS_DIM_V2),
        (v2.VERSION_V3, v2.OBS_DIM_V3),
    ):
        raise ValueError(f"unsupported weights version {version} with obs_dim {obs}")
    if ruleset >= len(RULESETS) or quant not in v1.QUANTS.values():
        raise ValueError(f"unknown ruleset {ruleset} or quant {quant}")
    config = ModelConfigV2(players, hidden, blocks, d, obs_dim=obs, act_dim=act, belief_dim=belief)
    shapes = _shapes(config)
    at = _HEADER.size

    def take(shape: Tuple[int, ...], dtype: str) -> np.ndarray:
        nonlocal at
        size = int(np.prod(shape)) * np.dtype(dtype).itemsize
        if at + size > len(data):
            raise ValueError("the weights file is truncated")
        at += size
        return np.frombuffer(data, dtype, int(np.prod(shape)), at - size).reshape(shape).astype(np.float32)

    state: Dict[str, np.ndarray] = {}
    plain = "<f2" if quant == v1.QUANTS["fp16"] else "<f4"
    for kind, name in v1.layers(config):
        shape = shapes[f"{name}.weight"]
        if kind == v1.LINEAR and quant == v1.QUANTS["int8"]:
            scale = take(shape[:1], "<f4")
            state[f"{name}.weight"] = take(shape, "i1") * scale[:, None]
        else:
            state[f"{name}.weight"] = take(shape, plain)
        state[f"{name}.bias"] = take(shapes[f"{name}.bias"], plain)
    if version in (v2.VERSION, v2.VERSION_V3):
        for name, shape in fusion_tensors(d):
            state[name] = take(shape, "<f4")
    if at != len(data):
        raise ValueError(f"the weights file has {len(data) - at} bytes too many")
    names = {q: name for name, q in v1.QUANTS.items()}
    meta = {"version": version, "ruleset": RULESETS[ruleset], "quant": names[quant]}
    return config, meta, {name: torch.from_numpy(values) for name, values in state.items()}


def add_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("checkpoint", type=Path, help="usually best_ship.pt")
    parser.add_argument("out", type=Path)
    parser.add_argument("--quant", choices=tuple(v1.QUANTS), default="int8")


def run(args: argparse.Namespace) -> Path:
    model, payload = load_checkpoint(args.checkpoint, torch.device("cpu"))
    data = pack(model.state_dict(), model.config, payload["meta"]["ruleset"], args.quant)
    read_weights(data)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    partial = args.out.with_name(args.out.name + ".partial")
    partial.write_bytes(data)
    os.replace(partial, args.out)
    print(f"{args.out}: {payload['meta']['ruleset']} {model.config.num_players}p {args.quant}, "
          f"{len(data) / 1e6:.2f} MB")
    return args.out
