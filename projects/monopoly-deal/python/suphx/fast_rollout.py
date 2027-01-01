"""Tiny distilled fast rollout policy (`MDFR1`) for Monopoly Deal playouts.

Replaces noisy 1-ply heuristics inside `Playouts::play_round` with a compact bilinear neural policy
(`~8.5K` MACs, `~41 KiB` FP32 / `~11.8 KiB` row-wise int8 `MDFR1` binary) distilled directly from
existing `MDSX2` search shards via soft KL targets without re-exporting any data.

CLI example (from `projects/monopoly-deal`):
    python -m python.suphx.fast_rollout --shards data/nm4.mdsx2.zst --out runs/nm4_rollout.mdfr
    python -m python.suphx.fast_rollout --smoke --out /tmp/mdfr1_smoke
"""

from __future__ import annotations

import argparse
import math
import os
import struct
import sys
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Callable, Dict, Iterator, List, NamedTuple, Optional, Sequence, Tuple

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
from torch import Tensor

from . import v2_layout as v2
from . import v2_train
from .common import RunLog, add_run_args, autocast, pick_device, plain, seed_everything
from .layout import ACT_DIM, DECISION_KINDS, OBS_DIM, RULESETS
from .model import MASKED
from .v2_dataset import BatchV2, ShardDataset, peak_ram_gb, write_synthetic
from .v2_model import DealSuphxNetV2, unwrap_model

MDFR_MAGIC = b"MDFR1\0\0\0"
MDFR_VERSION = 1
MDFR_HEADER = struct.Struct("<8s4B10H")
MDFR_QUANTS = {"fp32": 0, "int8": 2}
CHECKPOINT_FORMAT = "mdfr-1"

FAST_OBS_DIM = 96
NUM_HIT_COUNTS = 5  # popcount(hit_mask) clamped to 0..=4
DEFAULT_STATE_HIDDEN = 48
DEFAULT_EMB_DIM = 32
MAX_FP32_BYTES = 45 * 1024
MAX_INT8_BYTES = 15 * 1024

# Deterministic 96-slot subset of `encode_obs_v2` (src/features.rs + src/features_v2.rs).
# Every slot is strictly information-set-safe (public board + discard + observer's own hand).
_RIVAL_OFFSETS = (1, 2, 5, 6, 9, 21, 23, 25)
FAST_OBS_GROUPS: Dict[str, Tuple[int, ...]] = {
    # Ruleset, players, turn, plays/flips left, pile sizes, active flag, 8 decision one-hots, 2 pending numerics.
    "global_decision": tuple(range(0, 18)),
    # High-impact hand cards: DualWild, RainbowWild, DealBreaker, JustSayNo, PassGo, SlyDeal, No Mercy bombs.
    "my_hand": (32, 33, 45, 46, 47, 50, 63),
    # My sets, bank value/len/max-bill, hand len, debt chips avail/owed/owed-to-me, max rent, total properties.
    "my_table": (64, 65, 66, 67, 68, 69, 70, 71, 92, 93),
    # Clockwise rivals 0..2 (covers all opponents in 2P-4P): sets, bank, hand, debt chips, props, almost-set, payable, empty-bank.
    "rivals": tuple(v2.OPPONENT_AT + slot * v2.OPPONENT_WIDTH + off for slot in range(3) for off in _RIVAL_OFFSETS),
    # Unseen bomb counters (JSN, DB, Sly/Forced, MarketCrash, SuperSly, Repo), JSN prior, max rival sets, rival hand total.
    "tracker": (206, 207, 208, 209, 210, 211, 220, 221, 225),
    # V2 tactical: counterparty slots 0..2, defender/JSN polarity, 8 effect families, 4 race flags,
    # 4 debt-payment numerics, 3 debt-owed-per-rival slots, debts due, cards short, worst rent gap, rival DB odds.
    "v2_tactical": (
        226, 227, 228,
        230, 231,
        232, 233, 234, 235, 236, 237, 238, 239,
        240, 241, 242, 243,
        244, 245, 246, 247,
        248, 249, 250,
        252, 253, 254, 255,
    ),
}


def validate_obs_indices(indices: Sequence[int], obs_dim: int = OBS_DIM, expected_len: Optional[int] = None) -> Tuple[int, ...]:
    """Validates that every observation index is an integer in `[0, obs_dim)` with zero duplicates."""
    out = tuple(int(i) for i in indices)
    if expected_len is not None and len(out) != expected_len:
        raise ValueError(f"expected {expected_len} obs indices, got {len(out)}")
    if not out:
        raise ValueError("obs_indices must not be empty")
    for idx in out:
        if not 0 <= idx < obs_dim:
            raise ValueError(f"obs index {idx} is outside 0..{obs_dim}")
    if len(set(out)) != len(out):
        raise ValueError("obs_indices contains duplicate entries")
    return out


FAST_OBS_INDICES: Tuple[int, ...] = validate_obs_indices(
    tuple(idx for group in FAST_OBS_GROUPS.values() for idx in group),
    obs_dim=OBS_DIM,
    expected_len=FAST_OBS_DIM,
)


@dataclass(frozen=True)
class FastRolloutConfig:
    """Architecture and table dimensions of `FastRolloutNet` and its `MDFR1` binary."""

    num_players: int
    obs_dim: int = OBS_DIM
    fast_obs_dim: int = FAST_OBS_DIM
    act_dim: int = ACT_DIM
    state_hidden: int = DEFAULT_STATE_HIDDEN
    emb_dim: int = DEFAULT_EMB_DIM
    num_hit_counts: int = NUM_HIT_COUNTS
    num_color_codes: int = v2.NUM_COLOR_CODES
    num_card_buckets: int = v2.NUM_CARD_BUCKETS
    num_flag_bits: int = v2.NUM_FLAG_BITS
    obs_indices: Tuple[int, ...] = FAST_OBS_INDICES

    def __post_init__(self) -> None:
        if not 2 <= self.num_players <= v2.MAX_PLAYERS:
            raise ValueError(f"MDFR1 supports 2 to {v2.MAX_PLAYERS} players, not {self.num_players}")
        for name in ("obs_dim", "fast_obs_dim", "act_dim", "state_hidden", "emb_dim",
                     "num_hit_counts", "num_color_codes", "num_card_buckets", "num_flag_bits"):
            if getattr(self, name) <= 0:
                raise ValueError(f"{name} must be positive")
        if self.num_flag_bits > 8:
            raise ValueError(f"num_flag_bits must be at most 8, got {self.num_flag_bits}")
        validated = validate_obs_indices(self.obs_indices, self.obs_dim, self.fast_obs_dim)
        object.__setattr__(self, "obs_indices", validated)


class FastRolloutNet(nn.Module):
    """Compact bilinear rollout policy (`obs_fast -> s`, `act + code_emb -> a`, `dot(s, a)/sqrt(d) + act_bias`)."""

    obs_indices: Tensor
    _byte_shifts: Tensor
    _flag_shifts: Tensor

    def __init__(self, config: FastRolloutConfig):
        super().__init__()
        self.config = config
        f, h, d, a = config.fast_obs_dim, config.state_hidden, config.emb_dim, config.act_dim

        self.state_fc1 = nn.Linear(f, h)
        self.state_fc2 = nn.Linear(h, d)
        self.act_fc = nn.Linear(a, d)
        self.emb_hit_count = nn.Embedding(config.num_hit_counts, d)
        self.emb_color_from = nn.Embedding(config.num_color_codes, d)
        self.emb_color_to = nn.Embedding(config.num_color_codes, d)
        self.emb_card_bucket = nn.Embedding(config.num_card_buckets, d)
        self.flags_proj = nn.Linear(config.num_flag_bits, d, bias=False)
        self.act_bias = nn.Linear(a, 1, bias=False)

        self.register_buffer("obs_indices", torch.tensor(config.obs_indices, dtype=torch.long), persistent=False)
        self.register_buffer("_byte_shifts", torch.arange(8, dtype=torch.long), persistent=False)
        self.register_buffer("_flag_shifts", torch.arange(config.num_flag_bits, dtype=torch.long), persistent=False)
        self._scale = 1.0 / math.sqrt(d)

        self._init_weights()

    def _init_weights(self) -> None:
        for emb in (self.emb_hit_count, self.emb_color_from, self.emb_color_to, self.emb_card_bucket):
            nn.init.normal_(emb.weight, mean=0.0, std=0.05)
        nn.init.normal_(self.flags_proj.weight, mean=0.0, std=0.05)
        nn.init.zeros_(self.act_bias.weight)

    def param_count(self) -> int:
        return sum(p.numel() for p in self.parameters())

    def fp32_param_bytes(self) -> int:
        return self.param_count() * 4

    def estimate_macs(self, num_actions: int = 1) -> int:
        c = self.config
        state_macs = c.fast_obs_dim * c.state_hidden + c.state_hidden * c.emb_dim
        per_action_macs = c.act_dim * c.emb_dim + c.num_flag_bits * c.emb_dim + c.emb_dim + c.act_dim
        return state_macs + num_actions * per_action_macs

    def encode_state(self, obs: Tensor) -> Tensor:
        obs_fast = obs.index_select(-1, self.obs_indices)
        return self.state_fc2(F.silu(self.state_fc1(obs_fast)))

    def encode_actions(self, acts: Tensor, codes: Tensor) -> Tensor:
        c = self.config
        hit_mask, color_from, color_to, card_bucket, flags = codes.unbind(-1)
        hit_count = ((hit_mask[..., None] >> self._byte_shifts) & 1).sum(-1).clamp(0, c.num_hit_counts - 1)
        color_from = color_from.clamp(0, c.num_color_codes - 1)
        color_to = color_to.clamp(0, c.num_color_codes - 1)
        card_bucket = card_bucket.clamp(0, c.num_card_buckets - 1)
        flag_bits = ((flags[..., None] >> self._flag_shifts) & 1).to(acts.dtype)
        return (
            self.act_fc(acts)
            + self.emb_hit_count(hit_count)
            + self.emb_color_from(color_from)
            + self.emb_color_to(color_to)
            + self.emb_card_bucket(card_bucket)
            + self.flags_proj(flag_bits)
        )

    def forward(self, obs: Tensor, acts: Tensor, codes: Tensor, act_mask: Tensor) -> Tensor:
        """Returns masked action logits `[B, A]`."""
        s = self.encode_state(obs)
        a = self.encode_actions(acts, codes)
        logits = (s[:, None, :] * a).sum(-1) * self._scale + self.act_bias(acts).squeeze(-1)
        return logits.float().masked_fill(~act_mask, MASKED)


def _int8_rows(weight: np.ndarray) -> bytes:
    """Row-wise symmetric int8 quantization: `rows` f32 scales followed by `rows * cols` int8 steps."""
    if weight.ndim != 2:
        raise ValueError(f"expected 2D tensor for row-wise int8 quantization, got shape {weight.shape}")
    if not np.isfinite(weight).all():
        raise ValueError("weight contains non-finite values")
    scale = (np.abs(weight).max(axis=1) / 127.0).astype("<f4")
    denom = np.where(scale > 0.0, scale, 1.0)[:, None]
    steps = np.rint(weight / denom).clip(-127, 127).astype(np.int8)
    return scale.tobytes() + steps.tobytes()


def _matrix_specs(config: FastRolloutConfig) -> List[Tuple[str, Tuple[int, int], Optional[str]]]:
    """`(weight_key, shape, optional_bias_key)` in exact `MDFR1` binary serialization order."""
    f, h, d, a = config.fast_obs_dim, config.state_hidden, config.emb_dim, config.act_dim
    return [
        ("state_fc1.weight", (h, f), "state_fc1.bias"),
        ("state_fc2.weight", (d, h), "state_fc2.bias"),
        ("act_fc.weight", (d, a), "act_fc.bias"),
        ("emb_hit_count.weight", (config.num_hit_counts, d), None),
        ("emb_color_from.weight", (config.num_color_codes, d), None),
        ("emb_color_to.weight", (config.num_color_codes, d), None),
        ("emb_card_bucket.weight", (config.num_card_buckets, d), None),
        ("flags_proj.weight", (d, config.num_flag_bits), None),
    ]


def pack_mdfr1(state: Dict[str, Tensor], config: FastRolloutConfig, ruleset: str, quant: str = "int8") -> bytes:
    """Packs `FastRolloutNet` weights into the compact `MDFR1` binary format."""
    if ruleset not in RULESETS:
        raise ValueError(f"unknown ruleset {ruleset!r}")
    if quant not in MDFR_QUANTS:
        raise ValueError(f"unknown quant {quant!r}; expected one of {tuple(MDFR_QUANTS)}")

    header = MDFR_HEADER.pack(
        MDFR_MAGIC,
        MDFR_VERSION,
        RULESETS.index(ruleset),
        config.num_players,
        MDFR_QUANTS[quant],
        config.obs_dim,
        config.fast_obs_dim,
        config.act_dim,
        config.state_hidden,
        config.emb_dim,
        config.num_hit_counts,
        config.num_color_codes,
        config.num_card_buckets,
        config.num_flag_bits,
        0,
    )
    chunks: List[bytes] = [header, np.asarray(config.obs_indices, dtype="<u2").tobytes()]

    for weight_key, shape, bias_key in _matrix_specs(config):
        weight = state[weight_key].detach().cpu().float().numpy()
        if weight.shape != shape or not np.isfinite(weight).all():
            raise ValueError(f"{weight_key} has invalid shape {weight.shape} (expected {shape}) or non-finite values")
        if quant == "int8":
            chunks.append(_int8_rows(weight))
        else:
            chunks.append(weight.astype("<f4").tobytes())
        if bias_key is not None:
            bias = state[bias_key].detach().cpu().float().numpy()
            if bias.shape != (shape[0],) or not np.isfinite(bias).all():
                raise ValueError(f"{bias_key} has invalid shape {bias.shape} or non-finite values")
            chunks.append(bias.astype("<f4").tobytes())

    act_bias = state["act_bias.weight"].detach().cpu().float().numpy().reshape(-1)
    if act_bias.shape != (config.act_dim,) or not np.isfinite(act_bias).all():
        raise ValueError(f"act_bias.weight has invalid shape {act_bias.shape} or non-finite values")
    chunks.append(act_bias.astype("<f4").tobytes())
    return b"".join(chunks)


@dataclass(frozen=True)
class DecodedMDFR1:
    """Dequantized `MDFR1` weights ready for pure-NumPy inference and parity verification."""

    config: FastRolloutConfig
    version: int
    ruleset: str
    quant: str
    obs_indices: np.ndarray
    weights: Dict[str, np.ndarray]


def read_mdfr1(data: bytes) -> DecodedMDFR1:
    """Parses and dequantizes an `MDFR1` binary payload, rejecting truncated, malformed, or overlong inputs."""
    if len(data) < MDFR_HEADER.size:
        raise ValueError("MDFR1 data is truncated (shorter than header)")
    (
        magic,
        version,
        ruleset_id,
        num_players,
        quant_id,
        obs_dim,
        fast_obs_dim,
        act_dim,
        state_hidden,
        emb_dim,
        num_hit_counts,
        num_color_codes,
        num_card_buckets,
        num_flag_bits,
        flags,
    ) = MDFR_HEADER.unpack_from(data)
    if magic != MDFR_MAGIC:
        raise ValueError(f"invalid MDFR1 magic {magic!r}")
    if version != MDFR_VERSION:
        raise ValueError(f"unsupported MDFR1 version {version}")
    if flags != 0:
        raise ValueError(f"unsupported MDFR1 header flags {flags}")
    if ruleset_id >= len(RULESETS):
        raise ValueError(f"unknown ruleset id {ruleset_id}")
    quant_names = {v: k for k, v in MDFR_QUANTS.items()}
    if quant_id not in quant_names:
        raise ValueError(f"unknown quant id {quant_id}")
    quant = quant_names[quant_id]

    at = MDFR_HEADER.size

    def take(count: int, dtype: str) -> np.ndarray:
        nonlocal at
        nbytes = count * np.dtype(dtype).itemsize
        if at + nbytes > len(data):
            raise ValueError("MDFR1 data is truncated")
        arr = np.frombuffer(data, dtype=dtype, count=count, offset=at).copy()
        at += nbytes
        return arr

    obs_indices_u16 = take(fast_obs_dim, "<u2")
    config = FastRolloutConfig(
        num_players=num_players,
        obs_dim=obs_dim,
        fast_obs_dim=fast_obs_dim,
        act_dim=act_dim,
        state_hidden=state_hidden,
        emb_dim=emb_dim,
        num_hit_counts=num_hit_counts,
        num_color_codes=num_color_codes,
        num_card_buckets=num_card_buckets,
        num_flag_bits=num_flag_bits,
        obs_indices=tuple(int(i) for i in obs_indices_u16),
    )

    weights: Dict[str, np.ndarray] = {}
    for weight_key, shape, bias_key in _matrix_specs(config):
        rows, cols = shape
        if quant == "int8":
            scales = take(rows, "<f4")
            steps = take(rows * cols, "i1").reshape(rows, cols)
            mat = steps.astype(np.float32) * scales[:, None]
        else:
            mat = take(rows * cols, "<f4").reshape(rows, cols)
        if not np.isfinite(mat).all():
            raise ValueError(f"{weight_key} contains non-finite values")
        weights[weight_key] = mat
        if bias_key is not None:
            bias = take(rows, "<f4")
            if not np.isfinite(bias).all():
                raise ValueError(f"{bias_key} contains non-finite values")
            weights[bias_key] = bias

    act_bias = take(act_dim, "<f4")
    if not np.isfinite(act_bias).all():
        raise ValueError("act_bias.weight contains non-finite values")
    weights["act_bias.weight"] = act_bias

    if at != len(data):
        raise ValueError(f"MDFR1 data has {len(data) - at} trailing bytes")

    return DecodedMDFR1(
        config=config,
        version=version,
        ruleset=RULESETS[ruleset_id],
        quant=quant,
        obs_indices=obs_indices_u16.astype(np.int64),
        weights=weights,
    )


def _silu_np(x: np.ndarray) -> np.ndarray:
    # Numerically stable SiLU without overflow on very negative inputs.
    clipped = np.clip(x, -60.0, 60.0)
    return x / (1.0 + np.exp(-clipped))


def mdfr1_forward_numpy(
    decoded: DecodedMDFR1,
    obs: np.ndarray,
    acts: np.ndarray,
    codes: np.ndarray,
    act_mask: np.ndarray,
) -> np.ndarray:
    """Pure-NumPy reference forward pass matching `FastRolloutNet` and future Rust/WASM inference."""
    w = decoded.weights
    c = decoded.config
    obs_f = np.asarray(obs, dtype=np.float32)
    acts_f = np.asarray(acts, dtype=np.float32)
    codes_i = np.asarray(codes, dtype=np.int64)
    mask_b = np.asarray(act_mask, dtype=bool)

    obs_fast = obs_f[..., decoded.obs_indices]
    h = _silu_np(obs_fast @ w["state_fc1.weight"].T + w["state_fc1.bias"])
    s = h @ w["state_fc2.weight"].T + w["state_fc2.bias"]  # [B, D]

    hit_mask = codes_i[..., 0]
    hit_count = np.clip(((hit_mask[..., None] >> np.arange(8, dtype=np.int64)) & 1).sum(-1), 0, c.num_hit_counts - 1)
    color_from = np.clip(codes_i[..., 1], 0, c.num_color_codes - 1)
    color_to = np.clip(codes_i[..., 2], 0, c.num_color_codes - 1)
    card_bucket = np.clip(codes_i[..., 3], 0, c.num_card_buckets - 1)
    flags = codes_i[..., 4]
    flag_bits = ((flags[..., None] >> np.arange(c.num_flag_bits, dtype=np.int64)) & 1).astype(np.float32)

    a = (
        acts_f @ w["act_fc.weight"].T
        + w["act_fc.bias"]
        + w["emb_hit_count.weight"][hit_count]
        + w["emb_color_from.weight"][color_from]
        + w["emb_color_to.weight"][color_to]
        + w["emb_card_bucket.weight"][card_bucket]
        + flag_bits @ w["flags_proj.weight"].T
    )  # [B, A, D]

    scale = np.float32(1.0 / math.sqrt(c.emb_dim))
    logits = (s[:, None, :] * a).sum(axis=-1) * scale + acts_f @ w["act_bias.weight"]
    return np.where(mask_b, logits, np.float32(MASKED)).astype(np.float32)


def _softmax_np(logits: np.ndarray) -> np.ndarray:
    shifted = logits - logits.max(axis=-1, keepdims=True)
    exps = np.exp(shifted)
    return exps / exps.sum(axis=-1, keepdims=True)


@torch.no_grad()
def verify_mdfr1_export(
    model: FastRolloutNet,
    data: bytes,
    obs: Tensor,
    acts: Tensor,
    codes: Tensor,
    act_mask: Tensor,
    *,
    max_abs_tol: float = 0.08,
    min_top1_agreement: float = 0.95,
    strict: bool = True,
) -> Dict[str, Any]:
    """Decodes `MDFR1` bytes, runs pure-NumPy forward, and checks parity against PyTorch FP32."""
    decoded = read_mdfr1(data)
    was_training = model.training
    model.eval()
    try:
        device = next(model.parameters()).device
        fp32_logits = model(obs.to(device), acts.to(device), codes.to(device), act_mask.to(device)).cpu().numpy()
    finally:
        model.train(was_training)

    obs_np = obs.detach().cpu().numpy()
    acts_np = acts.detach().cpu().numpy()
    codes_np = codes.detach().cpu().numpy()
    mask_np = act_mask.detach().cpu().numpy().astype(bool)

    quant_logits = mdfr1_forward_numpy(decoded, obs_np, acts_np, codes_np, mask_np)
    if not mask_np.any():
        raise ValueError("verify_mdfr1_export received a batch with zero legal actions")

    diff = np.abs(fp32_logits[mask_np] - quant_logits[mask_np])
    max_abs_diff = float(diff.max())
    mean_abs_diff = float(diff.mean())

    fp32_top1 = fp32_logits.argmax(axis=-1)
    quant_top1 = quant_logits.argmax(axis=-1)
    has_action = mask_np.any(axis=-1)
    top1_agreement = float((fp32_top1[has_action] == quant_top1[has_action]).mean())

    contested = mask_np.sum(axis=-1) >= 2
    contested_agreement = (
        float((fp32_top1[contested] == quant_top1[contested]).mean()) if contested.any() else 1.0
    )

    p_ref = _softmax_np(fp32_logits[has_action].astype(np.float64))
    p_q = _softmax_np(quant_logits[has_action].astype(np.float64))
    kl = np.sum(np.where(p_ref > 1e-12, p_ref * (np.log(np.maximum(p_ref, 1e-12)) - np.log(np.maximum(p_q, 1e-12))), 0.0), axis=-1)
    mean_kl = float(np.maximum(kl, 0.0).mean())

    masked_ok = True
    if (~mask_np).any():
        masked_ok = bool((quant_logits[~mask_np] <= MASKED + 1.0).all())

    passed = masked_ok and (max_abs_diff < max_abs_tol) and (top1_agreement >= min_top1_agreement)
    report: Dict[str, Any] = {
        "passed": passed,
        "byte_size": len(data),
        "quant": decoded.quant,
        "max_abs_diff": max_abs_diff,
        "mean_abs_diff": mean_abs_diff,
        "top1_agreement": top1_agreement,
        "contested_top1_agreement": contested_agreement,
        "mean_kl": mean_kl,
        "masked_ok": masked_ok,
        "decisions": int(has_action.sum()),
    }
    if strict and not passed:
        raise ValueError(
            f"MDFR1 export verification failed: max_abs_diff={max_abs_diff:.5f} (tol {max_abs_tol}), "
            f"top1_agreement={top1_agreement:.4f} (min {min_top1_agreement}), masked_ok={masked_ok}"
        )
    return report


def _replace_atomic(partial: Path, path: Path) -> None:
    """Atomically replaces `path` with `partial`, retrying transient Windows `PermissionError`s."""
    for wait in (0.05, 0.1, 0.2, 0.4, 0.8, None):
        try:
            os.replace(partial, path)
            return
        except PermissionError:
            if wait is None:
                raise
            time.sleep(wait)


def save_fast_checkpoint(
    path: Path,
    model: FastRolloutNet,
    meta: Dict[str, Any],
    metrics: Dict[str, Any],
    training: Optional[Dict[str, Any]] = None,
) -> None:
    raw = unwrap_model(model)
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(f"{path.name}.{os.getpid()}.partial")
    try:
        with open(partial, "wb") as handle:
            torch.save(
                {
                    "format": CHECKPOINT_FORMAT,
                    "config": asdict(raw.config),
                    "state": raw.state_dict(),
                    "meta": plain(meta),
                    "metrics": plain(metrics),
                    "training": training,
                },
                handle,
            )
            handle.flush()
            os.fsync(handle.fileno())
        _replace_atomic(partial, path)
    finally:
        partial.unlink(missing_ok=True)


def load_fast_checkpoint(path: Path, device: torch.device) -> Tuple[FastRolloutNet, Dict[str, Any]]:
    payload = torch.load(path, map_location=device, weights_only=True)
    if payload.get("format") != CHECKPOINT_FORMAT:
        raise ValueError(f"{path} is not a {CHECKPOINT_FORMAT} checkpoint")
    cfg_dict = dict(payload["config"])
    cfg_dict["obs_indices"] = tuple(cfg_dict["obs_indices"])
    model = FastRolloutNet(FastRolloutConfig(**cfg_dict)).to(device)
    model.load_state_dict(payload["state"])
    return model.eval(), payload


def write_mdfr1_file(path: Path, data: bytes) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(f"{path.name}.{os.getpid()}.partial")
    try:
        partial.write_bytes(data)
        _replace_atomic(partial, path)
    finally:
        partial.unlink(missing_ok=True)
    return path


def distillation_loss(
    logits: Tensor,
    batch: BatchV2,
    args: argparse.Namespace,
    teacher_logits: Optional[Tensor] = None,
) -> Tuple[Tensor, Tensor, Dict[str, Tuple[Tensor, Tensor]]]:
    """Soft KL distillation loss + policy metrics using `v2_train.policy_target` and optional teacher logits."""
    pooled = v2_train.pool_logits(logits, batch.twin, batch.act_mask)
    target = v2_train.policy_target(batch, args)
    weight = torch.where(target.soft, 1.0, args.unsearched_weight)
    kl_each = v2_train.policy_kl(target.pi, pooled)
    search_sum = (kl_each * weight).sum()
    search_weight = weight.sum()

    alpha = float(getattr(args, "distill_alpha", 1.0)) if teacher_logits is not None else 0.0
    distill_temp = float(getattr(args, "distill_temp", 1.5))
    kd_pair: Optional[Tuple[Tensor, Tensor]] = None
    if teacher_logits is not None and alpha > 0.0:
        kd_each = v2_train.teacher_policy_kl(logits, teacher_logits, batch.act_mask, distill_temp)
        kd_sum = kd_each.sum()
        kd_weight = torch.tensor(float(len(kd_each)), device=logits.device)
        kd_pair = (kd_sum.detach(), kd_weight.detach())
        if alpha >= 1.0:
            loss_sum, loss_weight = kd_sum, kd_weight
        else:
            loss_sum = (1.0 - alpha) * search_sum + alpha * kd_sum
            loss_weight = (1.0 - alpha) * search_weight + alpha * kd_weight
    else:
        loss_sum, loss_weight = search_sum, search_weight

    pick = pooled.argmax(1, keepdim=True)
    soft = target.soft.float()
    best = target.q.masked_fill(~target.searched, -math.inf)
    rated = soft * target.searched.gather(1, pick)[:, 0]
    gap = best.amax(1) - target.q.gather(1, pick)[:, 0]
    same = pick == batch.twin.gather(1, batch.chosen[:, None])
    metrics: Dict[str, Tuple[Tensor, Tensor]] = {
        "policy": (loss_sum.detach(), loss_weight.detach()),
        "policy_kl": ((kl_each * soft).sum().detach(), soft.sum().detach()),
        "top1": (same[:, 0].float().sum().detach(), torch.tensor(float(len(same)), device=logits.device)),
        "top1_search": (((pick[:, 0] == best.argmax(1)).float() * soft).sum().detach(), soft.sum().detach()),
        "regret": (torch.where(rated > 0, gap, 0.0).sum().detach(), rated.sum().detach()),
    }
    if kd_pair is not None:
        metrics["teacher_kl"] = kd_pair
    return loss_sum, loss_weight, metrics


def _decision_kind_index(obs: Tensor) -> Tensor:
    """Decision type index `0..7` from `obs[:, 8:16]` (matches `DECISION_KINDS`)."""
    return obs[:, 8:16].argmax(dim=-1)


@torch.no_grad()
def evaluate_rollout(
    model: FastRolloutNet,
    data: ShardDataset,
    rows: np.ndarray,
    args: argparse.Namespace,
    device: torch.device,
    stopping: Callable[[], bool] = lambda: False,
    teacher: Optional[DealSuphxNetV2] = None,
) -> Optional[Dict[str, Any]]:
    """Evaluates policy KL, top-1, regret, and per-decision-type accuracy on held-out games."""
    raw = unwrap_model(model)
    raw.eval()
    sums: Dict[str, Tensor] = {}
    dec_correct = torch.zeros(len(DECISION_KINDS), dtype=torch.float64)
    dec_total = torch.zeros(len(DECISION_KINDS), dtype=torch.float64)

    def add(name: str, total: Tensor, weight: Tensor) -> None:
        pair = torch.stack([total.double(), weight.double()])
        sums[name] = sums[name] + pair if name in sums else pair

    for batch in data.plan(rows, args.batch_size).batches(device, stopping=stopping):
        if stopping():
            return None
        logits = raw(batch.obs, batch.acts, batch.codes, batch.act_mask)
        teacher_logits = None
        if teacher is not None and float(getattr(args, "distill_alpha", 1.0)) > 0.0:
            teacher_logits = teacher(batch.obs, batch.acts, batch.codes, batch.act_mask).logits
        _, _, metrics = distillation_loss(logits, batch, args, teacher_logits=teacher_logits)
        for name, (total, weight) in metrics.items():
            add(name, total, weight)
        pooled = v2_train.pool_logits(logits, batch.twin, batch.act_mask)
        same = (pooled.argmax(1) == batch.twin.gather(1, batch.chosen[:, None])[:, 0]).cpu()
        kinds = _decision_kind_index(batch.obs).cpu()
        for k in range(len(DECISION_KINDS)):
            hit = kinds == k
            if hit.any():
                dec_correct[k] += float(same[hit].sum().item())
                dec_total[k] += float(hit.sum().item())

    if stopping():
        return None

    out: Dict[str, Any] = {}
    for name, pair in sums.items():
        total, weight = pair.tolist()
        out[f"val_{name}"] = total / weight if weight > 0 else None
    per_decision: Dict[str, Dict[str, Any]] = {}
    for k, label in enumerate(DECISION_KINDS):
        n = int(dec_total[k].item())
        if n > 0:
            per_decision[label] = {"count": n, "top1": round(float(dec_correct[k].item()) / n, 4)}
    out["by_decision"] = per_decision
    return out


class _OutputPaths(NamedTuple):
    work_dir: Path
    mdfr_out: Path
    best_pt: Path
    last_pt: Path
    log_path: Path


def _resolve_outputs(out: Path) -> _OutputPaths:
    if out.suffix == ".mdfr":
        work_dir = out.parent
        stem = out.stem
        return _OutputPaths(
            work_dir=work_dir,
            mdfr_out=out,
            best_pt=work_dir / f"{stem}.best.pt",
            last_pt=work_dir / f"{stem}.last.pt",
            log_path=work_dir / f"{stem}.jsonl",
        )
    return _OutputPaths(
        work_dir=out,
        mdfr_out=out / "fast_rollout.mdfr",
        best_pt=out / "best.pt",
        last_pt=out / "last.pt",
        log_path=out / "fast-rollout.jsonl",
    )


class FastRolloutTrainer:
    """Streams `MDSX2`/`MDSX3` shards, distils `FastRolloutNet`, exports & verifies `MDFR1`."""

    def __init__(
        self,
        args: argparse.Namespace,
        data: ShardDataset,
        model: FastRolloutNet,
        meta: Dict[str, Any],
        device: torch.device,
        started: float,
        stop: v2_train.StopSignals,
        outputs: _OutputPaths,
        teacher: Optional[DealSuphxNetV2] = None,
    ):
        self.args = args
        self.data = data
        self.raw_model: FastRolloutNet = unwrap_model(model)
        self.model: Any = model
        self.teacher = teacher
        self.meta = meta
        self.device = device
        self.started = started
        self.stop = stop
        self.outputs = outputs
        self.work_dir = outputs.work_dir
        self.mdfr_out = outputs.mdfr_out
        self.train_rows, self.val_rows = data.split(args.val_fraction, args.split_seed)
        self.log = RunLog(outputs.log_path)
        self.optimizer = torch.optim.AdamW(self.raw_model.parameters(), lr=args.lr, weight_decay=args.weight_decay)
        self.best_val_policy = math.inf
        self._has_best = False
        self.steps = 0
        self.running_sum = torch.zeros((), device=device)
        self.running_weight = torch.zeros((), device=device)

    def _out_of_time(self) -> bool:
        limit = self.args.max_minutes
        return limit is not None and time.monotonic() - self.started > 60.0 * limit - 5.0

    def _step(self, batch: BatchV2, progress: float) -> None:
        args = self.args
        warm = min(1.0, (progress + 1e-3) / max(args.warmup, 1e-3))
        lr = args.lr * min(warm, 0.02 + 0.49 * (1.0 + math.cos(math.pi * progress)))
        for group in self.optimizer.param_groups:
            group["lr"] = lr
        teacher_logits = None
        if self.teacher is not None and float(getattr(args, "distill_alpha", 1.0)) > 0.0:
            with torch.no_grad(), autocast(self.device):
                teacher_logits = self.teacher(batch.obs, batch.acts, batch.codes, batch.act_mask).logits
        with autocast(self.device):
            logits = self.model(batch.obs, batch.acts, batch.codes, batch.act_mask)
        loss_sum, loss_weight, _ = distillation_loss(logits, batch, args, teacher_logits=teacher_logits)
        loss = loss_sum / loss_weight.clamp(min=1e-9)
        self.optimizer.zero_grad(set_to_none=True)
        loss.backward()
        torch.nn.utils.clip_grad_norm_(self.raw_model.parameters(), 1.0)
        self.optimizer.step()
        self.steps += 1
        self.running_sum = self.running_sum + loss_sum.detach()
        self.running_weight = self.running_weight + loss_weight.detach()

    def _train_loss(self) -> Optional[float]:
        w = float(self.running_weight.item())
        if w <= 0.0:
            return None
        val = float((self.running_sum / self.running_weight).item())
        if not math.isfinite(val):
            raise RuntimeError("fast rollout distillation loss is not finite; lower --lr")
        return val

    def _evaluate(self, epoch: int, batch_idx: int) -> bool:
        train_loss = self._train_loss()
        scores = evaluate_rollout(
            self.raw_model, self.data, self.val_rows, self.args, self.device,
            lambda: bool(self.stop), teacher=self.teacher,
        )
        if scores is None:
            return False
        self.running_sum.zero_()
        self.running_weight.zero_()
        row: Dict[str, Any] = {"epoch": epoch, **scores, "peak_ram_gb": peak_ram_gb()}
        if train_loss is not None:
            row["train_policy"] = train_loss
        val_policy = row.get("val_policy")
        if val_policy is not None and val_policy < self.best_val_policy:
            self.best_val_policy = val_policy
            save_fast_checkpoint(self.outputs.best_pt, self.raw_model, {**self.meta, "epoch": epoch}, row)
            self._has_best = True
        save_fast_checkpoint(self.outputs.last_pt, self.raw_model, {**self.meta, "epoch": epoch}, row)
        self.log.write("eval", batch_idx, row)
        return True

    def _export_and_verify(self) -> Dict[str, Any]:
        if self._has_best and self.outputs.best_pt.exists():
            export_model, _ = load_fast_checkpoint(self.outputs.best_pt, torch.device("cpu"))
        else:
            export_model = self.raw_model.cpu().eval()
        blob = pack_mdfr1(export_model.state_dict(), export_model.config, self.data.ruleset, self.args.quant)
        write_mdfr1_file(self.mdfr_out, blob)

        sample_rows = self.val_rows[: min(len(self.val_rows), max(64, self.args.batch_size))]
        verify_batch = next(self.data.plan(sample_rows, len(sample_rows)).batches(torch.device("cpu")))
        report = verify_mdfr1_export(
            export_model,
            blob,
            verify_batch.obs,
            verify_batch.acts,
            verify_batch.codes,
            verify_batch.act_mask,
            max_abs_tol=self.args.verify_max_abs_tol,
            min_top1_agreement=self.args.verify_min_top1,
            strict=self.args.strict_verify,
        )
        self.log.write("export", self.steps, {
            "path": str(self.mdfr_out),
            "mdfr1_bytes": len(blob),
            "max_abs_diff": report["max_abs_diff"],
            "top1_agreement": report["top1_agreement"],
            "mean_kl": report["mean_kl"],
            "passed": report["passed"],
            "peak_ram_gb": peak_ram_gb(),
        })
        return report

    def run(self) -> Dict[str, Any]:
        args = self.args
        for epoch in range(args.epochs):
            plan = self.data.plan(self.train_rows, args.batch_size, (args.seed, epoch))
            marks = {math.ceil(len(plan) * k / args.evals_per_epoch) for k in range(1, args.evals_per_epoch + 1)}
            if epoch == 0:
                marks.add(0)
            batches: Iterator[BatchV2] = plan.batches(self.device, 0, lambda: bool(self.stop))
            try:
                batch_idx = 0
                while True:
                    if self.stop or self._out_of_time():
                        return self._pause(epoch, batch_idx)
                    if batch_idx in marks:
                        if not self._evaluate(epoch, batch_idx):
                            return self._pause(epoch, batch_idx)
                        self.raw_model.train()
                    if batch_idx == len(plan):
                        break
                    if self.stop or self._out_of_time():
                        return self._pause(epoch, batch_idx)
                    batch = next(batches, None)
                    if batch is None:
                        return self._pause(epoch, batch_idx)
                    progress = (epoch + batch_idx / max(1, len(plan))) / max(1, args.epochs)
                    self._step(batch, progress)
                    batch_idx += 1
            finally:
                batches.close()
        if args.epochs == 0:
            if self.stop or self._out_of_time() or not self._evaluate(0, 0):
                return self._pause(0, 0)
        report = self._export_and_verify()
        best_val = self.best_val_policy if math.isfinite(self.best_val_policy) else None
        self.log.write("done", self.steps, {
            "best_val_policy": best_val,
            "mdfr1_bytes": report["byte_size"],
            "peak_ram_gb": peak_ram_gb(),
        })
        return report

    def _pause(self, epoch: int, batch_idx: int) -> Dict[str, Any]:
        reason = self.stop.received or "time limit"
        row = {"epoch": epoch, "batch": batch_idx, "reason": reason, "peak_ram_gb": peak_ram_gb()}
        train_loss = self._train_loss()
        if train_loss is not None:
            row["train_policy"] = train_loss
        save_fast_checkpoint(self.outputs.last_pt, self.raw_model, {**self.meta, "epoch": epoch}, row)
        self.log.write("paused", batch_idx, row)
        return self._export_and_verify()


def add_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--shards", "--data", dest="shards", type=Path, nargs="+",
                        help="MDSX2 or MDSX3 shards, plain or .zst (synthetic with --smoke)")
    parser.add_argument("--out", type=Path, required=True,
                        help="output .mdfr file path or output directory (writes <out>/fast_rollout.mdfr)")
    parser.add_argument("--cache", type=Path, help="where .zst shards are unpacked (default <work>/cache)")
    parser.add_argument("--max-samples", type=int)
    parser.add_argument("--buffer-mb", type=int, default=256)
    parser.add_argument("--val-fraction", type=float, default=0.1)
    parser.add_argument("--split-seed", type=int, default=0)
    parser.add_argument("--epochs", type=int, default=4)
    parser.add_argument("--evals-per-epoch", type=int, default=2)
    parser.add_argument("--batch-size", type=int, default=4096)
    parser.add_argument("--lr", type=float, default=3e-3)
    parser.add_argument("--weight-decay", type=float, default=0.01)
    parser.add_argument("--warmup", type=float, default=0.05)
    parser.add_argument("--max-minutes", type=float, help="save, export, and stop cleanly before this limit")
    parser.add_argument("--state-hidden", type=int, default=DEFAULT_STATE_HIDDEN)
    parser.add_argument("--emb-dim", type=int, default=DEFAULT_EMB_DIM)
    parser.add_argument("--quant", choices=tuple(MDFR_QUANTS), default="int8")
    parser.add_argument("--unsearched-weight", type=float, default=0.25)
    parser.add_argument("--teacher-ckpt", type=Path, default=None,
                        help="optional frozen DealSuphxNetV2 teacher checkpoint for policy distillation")
    parser.add_argument("--distill-temp", type=float, default=1.5,
                        help="temperature for teacher policy KL distillation")
    parser.add_argument("--distill-alpha", type=float, default=1.0,
                        help="blend weight on teacher KL vs search policy target (1.0 = pure teacher KL)")
    parser.add_argument("--compile", action="store_true",
                        help="wrap training model with torch.compile on CUDA (falls back cleanly if unavailable)")
    parser.add_argument("--verify-max-abs-tol", type=float, default=0.08)
    parser.add_argument("--verify-min-top1", type=float, default=0.95)
    parser.add_argument("--strict-verify", action=argparse.BooleanOptionalAction, default=True)
    v2_train.add_target_args(parser)
    add_run_args(parser)


def _check_args(args: argparse.Namespace) -> None:
    if not args.shards:
        raise ValueError("--shards is required (or pass --smoke)")
    for name, low, high in (("val_fraction", 0.0, 1.0), ("prior_mix", 0.0, 1.0), ("unsearched_floor", 0.0, 1.0),
                            ("distill_alpha", 0.0, 1.0)):
        value = getattr(args, name)
        if not (math.isfinite(value) and low <= value <= high):
            raise ValueError(f"--{name.replace('_', '-')} must be between {low:g} and {high:g}")
    for name in ("eb_s2", "tau", "lr", "batch_size", "buffer_mb", "evals_per_epoch",
                 "state_hidden", "emb_dim", "distill_temp"):
        value = getattr(args, name)
        if not (math.isfinite(value) and value > 0):
            raise ValueError(f"--{name.replace('_', '-')} must be above 0")
    for name in ("epochs", "weight_decay", "warmup", "unsearched_weight"):
        value = getattr(args, name)
        if not (math.isfinite(value) and value >= 0):
            raise ValueError(f"--{name.replace('_', '-')} must not be negative")


def run(args: argparse.Namespace) -> Path:
    with v2_train.StopSignals() as stop:
        try:
            return _run(args, stop)
        except v2_train.Stopped:
            print(f"stopped ({stop.received}) before training, nothing to save", flush=True)
            return _resolve_outputs(args.out).mdfr_out


def _run(args: argparse.Namespace, stop: v2_train.StopSignals) -> Path:
    started = time.monotonic()
    outputs = _resolve_outputs(args.out)
    if args.smoke:
        args.epochs = min(args.epochs, 2)
        args.batch_size = min(args.batch_size, 128)
        args.max_samples = min(args.max_samples or 2000, 2000)
        if not args.shards:
            args.shards = [write_synthetic(outputs.work_dir / "synthetic.mdsx2", games=60)]
    _check_args(args)
    seed_everything(args.seed)
    device = pick_device(args.device)
    data = ShardDataset.open(args.shards, args.cache or outputs.work_dir / "cache", args.max_samples, args.buffer_mb)
    teacher = v2_train.load_teacher(args.teacher_ckpt, data, device) if args.teacher_ckpt is not None else None
    config = FastRolloutConfig(
        num_players=data.num_players,
        state_hidden=args.state_hidden,
        emb_dim=args.emb_dim,
    )
    model = FastRolloutNet(config).to(device)
    compiled = v2_train.maybe_compile(model, args.compile, device)
    meta = {
        "ruleset": data.ruleset,
        "shards": [p.name for p in args.shards],
        "samples": len(data),
        "val_fraction": args.val_fraction,
        "split_seed": args.split_seed,
        "quant": args.quant,
        "obs_dim": data.obs_dim,
        "teacher": args.teacher_ckpt.name if args.teacher_ckpt else None,
    }
    print(
        f"MDFR1 distill: {len(data):,} decisions ({data.num_players}p {data.ruleset}, obs_dim={data.obs_dim}), "
        f"{model.param_count():,} params ({model.fp32_param_bytes() / 1024:.1f} KiB fp32), "
        f"~{model.estimate_macs(1):,} MACs (1 act) on {device}",
        flush=True,
    )
    trainer = FastRolloutTrainer(args, data, compiled, meta, device, started, stop, outputs, teacher=teacher)
    stop.loading = False
    report = trainer.run()
    print(
        f"exported {outputs.mdfr_out} ({report['byte_size']:,} B, max_abs_diff={report['max_abs_diff']:.5f}, "
        f"top1={report['top1_agreement']:.4f}, peak_ram_gb={peak_ram_gb() or 0.0:.2f})",
        flush=True,
    )
    return outputs.mdfr_out


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        prog="fast_rollout",
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    add_args(parser)
    args = parser.parse_args(argv)
    run(args)
    return 0


if __name__ == "__main__":
    sys.exit(main())
