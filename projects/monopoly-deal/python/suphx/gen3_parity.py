"""Deterministic cross-language Python -> Rust parity test vector generator & verifier.

Covers:
  - Gen 3 P3 (`MDFR1` fast rollout policy, `src/fast_rollout.rs`)
  - Gen 3 P5 (`ClassicJsnSubgame` depth-limited DCFR subgame re-solver, `src/cfr_subgame.rs`)

Emits a compact, self-contained JSON fixture on demand (never committed as a binary)
so upcoming Rust ports can verify exact numerical parity on the first compile.

CLI example (from `projects/monopoly-deal`):
    python -m python.suphx.gen3_parity --out /tmp/gen3_parity_vectors.json
    python -m python.suphx.gen3_parity --verify /tmp/gen3_parity_vectors.json
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import math
import os
import struct
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np
import torch

from . import fast_rollout as fr
from . import v2_layout as v2
from .cfr_subgame_lab import (
    CLASSIC_TOTAL_JSN,
    MAX_UNIQUE_LEAVES,
    BoardOutcome,
    ClassicJsnSubgame,
    EffectOutcome,
    canonical_classic_regimes,
)
from .layout import ACT_DIM, OBS_DIM
from .model import MASKED

PARITY_FORMAT = "md-gen3-parity-v1"
PARITY_SCHEMA_VERSION = 1

DEFAULT_MDFR1_SEED = 202603
DEFAULT_MDFR1_STATE_HIDDEN = 8
DEFAULT_MDFR1_EMB_DIM = 8
DEFAULT_MDFR1_NUM_PLAYERS = 4
DEFAULT_MDFR1_RULESET = "no_mercy"

DEFAULT_DCFR_ITERATIONS = 200
DEFAULT_DCFR_ALPHA = 1.5
DEFAULT_DCFR_BETA = 0.0
DEFAULT_DCFR_GAMMA = 2.0
DEFAULT_DCFR_PREDICTIVE = True

MAX_PUBLIC_BOARD_LEAVES = 14
MAX_TERMINAL_LEAVES = MAX_UNIQUE_LEAVES
MDFR1_PARITY_TOL = 1e-6
DCFR_PARITY_TOL = 1e-9
DCFR_MAX_EXPLOITABILITY = 1e-4

MDFR1_MATRIX_ORDER: Tuple[str, ...] = (
    "state_fc1.weight",
    "state_fc2.weight",
    "act_fc.weight",
    "emb_hit_count.weight",
    "emb_color_from.weight",
    "emb_color_to.weight",
    "emb_card_bucket.weight",
    "flags_proj.weight",
)

CANONICAL_DCFR_FIXTURES: Tuple[Tuple[str, str], ...] = (
    ("1-JSN bait", "1-JSN bait"),
    ("double-JSN duel", "double-JSN duel"),
    ("0-plays-left post-bait", "0-plays-left uncounterable bomb (post-bait)"),
    ("high JSN prior", "high JSN prior"),
)


def _round_list_1d(arr: np.ndarray, decimals: int = 4) -> List[float]:
    return [round(float(x), decimals) for x in arr.tolist()]


def _round_list_2d(arr: np.ndarray, decimals: int = 4) -> List[List[float]]:
    return [[round(float(x), decimals) for x in row] for row in arr.tolist()]


def _encode_binary_payload(blob: bytes, quant: str) -> Dict[str, Any]:
    return {
        "quant": quant,
        "byte_len": len(blob),
        "sha256": hashlib.sha256(blob).hexdigest(),
        "base64": base64.b64encode(blob).decode("ascii"),
        "hex": blob.hex(),
    }


def _decode_binary_payload(payload: Dict[str, Any], expected_quant: str) -> bytes:
    if payload.get("quant") != expected_quant:
        raise ValueError(f"expected quant={expected_quant!r}, got {payload.get('quant')!r}")
    raw_b64 = base64.b64decode(payload["base64"], validate=True)
    raw_hex = bytes.fromhex(payload["hex"])
    if raw_b64 != raw_hex:
        raise ValueError(f"base64 and hex payloads differ for quant={expected_quant!r}")
    if len(raw_b64) != int(payload["byte_len"]):
        raise ValueError(
            f"byte_len mismatch for quant={expected_quant!r}: "
            f"header says {payload['byte_len']}, decoded {len(raw_b64)}"
        )
    digest = hashlib.sha256(raw_b64).hexdigest()
    if digest != payload["sha256"]:
        raise ValueError(
            f"sha256 mismatch for quant={expected_quant!r}: "
            f"expected {payload['sha256']}, got {digest}"
        )
    return raw_b64


def _matrix_shapes(config: fr.FastRolloutConfig) -> List[Tuple[str, Tuple[int, int], bool]]:
    f, h, d, a = config.fast_obs_dim, config.state_hidden, config.emb_dim, config.act_dim
    return [
        ("state_fc1.weight", (h, f), True),
        ("state_fc2.weight", (d, h), True),
        ("act_fc.weight", (d, a), True),
        ("emb_hit_count.weight", (config.num_hit_counts, d), False),
        ("emb_color_from.weight", (config.num_color_codes, d), False),
        ("emb_color_to.weight", (config.num_color_codes, d), False),
        ("emb_card_bucket.weight", (config.num_card_buckets, d), False),
        ("flags_proj.weight", (d, config.num_flag_bits), False),
    ]


def _inspect_int8_row(blob: bytes, config: fr.FastRolloutConfig, matrix_name: str, row: int) -> Tuple[float, np.ndarray]:
    """Reads the raw int8 `(scale, steps)` for one matrix row directly from `MDFR1` bytes."""
    at = fr.MDFR_HEADER.size + config.fast_obs_dim * 2
    for name, (rows, cols), has_bias in _matrix_shapes(config):
        scales_bytes = rows * 4
        steps_bytes = rows * cols
        if name == matrix_name:
            if not 0 <= row < rows:
                raise ValueError(f"row {row} out of range for {matrix_name} (rows={rows})")
            (scale,) = struct.unpack_from("<f", blob, at + row * 4)
            step_offset = at + scales_bytes + row * cols
            steps = np.frombuffer(blob, dtype=np.int8, count=cols, offset=step_offset).copy()
            return float(scale), steps
        at += scales_bytes + steps_bytes + (rows * 4 if has_bias else 0)
    raise ValueError(f"unknown MDFR1 matrix {matrix_name!r}")


def _build_seeded_mdfr1_model(
    *,
    seed: int = DEFAULT_MDFR1_SEED,
    state_hidden: int = DEFAULT_MDFR1_STATE_HIDDEN,
    emb_dim: int = DEFAULT_MDFR1_EMB_DIM,
    num_players: int = DEFAULT_MDFR1_NUM_PLAYERS,
) -> Tuple[fr.FastRolloutNet, List[Dict[str, Any]]]:
    """Deterministically constructs a tiny seeded `FastRolloutNet` using PCG64 (independent of Torch RNG).

    Explicitly zeroes row 0 of every quantized matrix (and `state_fc1.bias[0]`) so `int8`
    export exercises zero-scale rows across dense layers and all embedding tables.
    """
    rng = np.random.Generator(np.random.PCG64(seed))
    config = fr.FastRolloutConfig(
        num_players=num_players,
        state_hidden=state_hidden,
        emb_dim=emb_dim,
    )
    model = fr.FastRolloutNet(config).eval()
    f, h, d, a = config.fast_obs_dim, config.state_hidden, config.emb_dim, config.act_dim

    init_arrays: Dict[str, np.ndarray] = {
        "state_fc1.weight": rng.normal(0.0, 0.22, size=(h, f)).astype(np.float32),
        "state_fc1.bias": rng.normal(0.0, 0.08, size=(h,)).astype(np.float32),
        "state_fc2.weight": rng.normal(0.0, 0.30, size=(d, h)).astype(np.float32),
        "state_fc2.bias": rng.normal(0.0, 0.08, size=(d,)).astype(np.float32),
        "act_fc.weight": rng.normal(0.0, 0.22, size=(d, a)).astype(np.float32),
        "act_fc.bias": rng.normal(0.0, 0.08, size=(d,)).astype(np.float32),
        "emb_hit_count.weight": rng.normal(0.0, 0.25, size=(config.num_hit_counts, d)).astype(np.float32),
        "emb_color_from.weight": rng.normal(0.0, 0.25, size=(config.num_color_codes, d)).astype(np.float32),
        "emb_color_to.weight": rng.normal(0.0, 0.25, size=(config.num_color_codes, d)).astype(np.float32),
        "emb_card_bucket.weight": rng.normal(0.0, 0.25, size=(config.num_card_buckets, d)).astype(np.float32),
        "flags_proj.weight": rng.normal(0.0, 0.25, size=(d, config.num_flag_bits)).astype(np.float32),
        "act_bias.weight": rng.normal(0.0, 0.20, size=(1, a)).astype(np.float32),
    }

    zero_weight_rows: List[Dict[str, Any]] = []
    for key in MDFR1_MATRIX_ORDER:
        init_arrays[key][0, :] = 0.0
        zero_weight_rows.append({"matrix": key, "row": 0})
    init_arrays["state_fc1.bias"][0] = 0.0

    with torch.no_grad():
        state = model.state_dict()
        for key, arr in init_arrays.items():
            state[key].copy_(torch.from_numpy(arr))

    return model.eval(), zero_weight_rows


def _eval_mdfr1_case(
    decoded: fr.DecodedMDFR1,
    obs: Sequence[float],
    acts: Sequence[Sequence[float]],
    codes: Sequence[Sequence[int]],
    act_mask: Sequence[bool],
) -> Dict[str, Any]:
    obs_arr = np.asarray(obs, dtype=np.float32)[None, :]
    acts_arr = np.asarray(acts, dtype=np.float32)[None, :, :]
    codes_arr = np.asarray(codes, dtype=np.int64)[None, :, :]
    mask_arr = np.asarray(act_mask, dtype=bool)[None, :]

    logits = fr.mdfr1_forward_numpy(decoded, obs_arr, acts_arr, codes_arr, mask_arr)[0]
    legal_indices = [i for i, ok in enumerate(act_mask) if ok]
    if not legal_indices:
        raise ValueError("MDFR1 test case must have at least one legal action")
    legal_logits = sorted((float(logits[i]) for i in legal_indices), reverse=True)
    margin = float(legal_logits[0] - legal_logits[1]) if len(legal_logits) >= 2 else float("inf")
    return {
        "logits": [float(x) for x in logits.tolist()],
        "argmax": int(np.argmax(logits)),
        "top1_margin": float(margin) if math.isfinite(margin) else None,
    }


def _build_mdfr1_cases(
    seed: int,
    decoded_int8: fr.DecodedMDFR1,
    decoded_fp32: fr.DecodedMDFR1,
) -> List[Dict[str, Any]]:
    rng = np.random.Generator(np.random.PCG64(seed + 1))
    unused_slots = sorted(set(range(OBS_DIM)) - set(fr.FAST_OBS_INDICES))

    # Case 1: MainTurn normal (realistic board + non-fast decoy slots + masked padding action)
    obs1 = np.zeros(OBS_DIM, dtype=np.float32)
    obs1[0] = 1.0  # no_mercy
    obs1[1] = 0.8  # 4 players / 5.0
    obs1[2] = 0.25  # turn 15 / 60
    obs1[3] = 0.6667  # 2 plays left
    obs1[7] = 1.0  # active turn
    obs1[8 + 0] = 1.0  # MainTurn
    for idx in fr.FAST_OBS_INDICES:
        if idx >= 18:
            obs1[idx] = float(rng.uniform(0.0, 0.85))
    # Populate non-fast slots with large decoys to verify Rust gathers strictly `obs_indices`.
    for i, idx in enumerate(unused_slots):
        obs1[idx] = 0.9375 if i % 2 == 0 else -0.75
    acts1 = rng.normal(0.0, 0.35, size=(5, ACT_DIM)).astype(np.float32)
    acts1[0, 1] = 1.0  # BankCard
    acts1[1, 2] = 1.0  # PlayProperty
    acts1[2, 14] = 1.0  # DealBreaker
    acts1[2, 35] = 1.0  # completes set
    acts1[2, 41] = 0.75
    acts1[3, 0] = 1.0  # EndTurn
    acts1[4, :] = 0.5  # masked padding
    codes1 = [
        [0b0000_0000, 0, 0, 12, 0b0000_0010],
        [0b0000_0001, 2, 3, 5, 0b0000_0100],
        [0b0000_0111, 4, 7, 24, 0b0010_1001],
        [0b0000_0000, 10, 10, 0, 0b0000_0000],
        [0b0000_0011, 1, 2, 9, 0b1111_0000],
    ]
    mask1 = [True, True, True, True, False]

    # Case 2: RespondJsn (defender facing DealBreaker, 2 legal actions + 1 masked)
    obs2 = np.zeros(OBS_DIM, dtype=np.float32)
    obs2[0] = 1.0
    obs2[1] = 0.8
    obs2[2] = 0.45
    obs2[3] = 0.3333
    obs2[8 + 1] = 1.0  # RespondJsn
    obs2[46] = 0.25  # 1 JSN in hand
    obs2[64] = 0.6667  # 2 complete sets
    obs2[65] = 0.4
    obs2[220] = 0.65  # JSN prior
    obs2[230] = 1.0  # defender polarity
    obs2[231] = 1.0  # effect currently stands
    obs2[232] = 1.0  # DealBreaker effect family
    acts2 = rng.normal(0.0, 0.25, size=(3, ACT_DIM)).astype(np.float32)
    acts2[0, 25] = 1.0  # AcceptEffect
    acts2[1, 26] = 1.0  # PlayJSN
    acts2[1, 36] = 0.5
    acts2[2, :] = -0.25
    codes2 = [
        [0b0000_0000, 10, 10, 25, 0b0000_0000],
        [0b0000_0001, 10, 10, 26, 0b1000_0001],
        [0b0000_0010, 3, 4, 10, 0b0000_1111],
    ]
    mask2 = [True, True, False]

    # Case 3: Out-of-range u8 clamped codes (action 0 out-of-range == action 1 exact clamped; action 2 unique winner)
    obs3 = np.zeros(OBS_DIM, dtype=np.float32)
    obs3[0] = 1.0
    obs3[1] = 0.8
    obs3[8 + 2] = 1.0  # PayDebt
    obs3[244] = 0.6
    obs3[245] = 0.4
    for idx in fr.FAST_OBS_INDICES:
        if idx >= 64 and obs3[idx] == 0.0:
            obs3[idx] = float(rng.uniform(-0.2, 0.6))
    acts3 = rng.normal(0.0, 0.30, size=(4, ACT_DIM)).astype(np.float32)
    acts3[1] = acts3[0].copy()  # identical continuous features to test exact code clamping parity
    # Nudge action 2 along act_bias direction so argmax is unambiguous (action 2) while actions 0 & 1 match exactly.
    bias_dir = decoded_int8.weights["act_bias.weight"]
    acts3[2] = acts3[0] + 1.5 * np.sign(bias_dir).astype(np.float32)
    codes3 = [
        [0xFF, 99, 255, 200, 0xFF],  # popcount 8->4, color_from 99->10, color_to 255->10, bucket 200->31
        [0x0F, 10, 10, 31, 0xFF],    # exact clamped equivalent of action 0
        [0x07, 15, 250, 128, 0xA5],  # popcount 3, out-of-range colors/bucket, alternating flags
        [0xFF, 255, 255, 255, 0xFF],  # masked padding with max u8 values
    ]
    mask3 = [True, True, True, False]

    # Case 4: All-zero weight row stress (obs=0, every code indexes zeroed row 0 across all embedding tables)
    obs4 = np.zeros(OBS_DIM, dtype=np.float32)
    acts4 = np.zeros((4, ACT_DIM), dtype=np.float32)
    acts4[0, 0] = 1.0
    acts4[0, 10] = -0.5
    acts4[1, 1] = 1.0
    acts4[1, 20] = 0.75
    acts4[2, :] = 0.6 * np.sign(bias_dir).astype(np.float32)
    acts4[3, :] = -0.5
    codes4 = [
        [0, 0, 0, 0, 0],
        [0, 0, 0, 0, 1],
        [0, 0, 0, 0, 0],
        [0, 0, 0, 0, 0],
    ]
    mask4 = [True, True, True, False]

    raw_cases: List[Tuple[str, str, str, np.ndarray, np.ndarray, List[List[int]], List[bool], Dict[str, Any]]] = [
        (
            "main_turn_normal",
            "MainTurn with realistic FAST_OBS_INDICES, non-fast decoy obs slots, 4 legal actions + 1 masked",
            "main turn",
            obs1,
            acts1,
            codes1,
            mask1,
            {"ignores_non_fast_obs_slots": True},
        ),
        (
            "respond_jsn",
            "RespondJsn defender facing DealBreaker (AcceptEffect vs PlayJSN + 1 masked)",
            "respond",
            obs2,
            acts2,
            codes2,
            mask2,
            {},
        ),
        (
            "out_of_range_clamped_codes",
            "Out-of-range u8 codes (hit_mask=0xFF, color_from=99, color_to=255, bucket=200) must clamp identically to row 1",
            "pay",
            obs3,
            acts3,
            codes3,
            mask3,
            {"equal_logit_pairs": [[0, 1]]},
        ),
        (
            "all_zero_weight_row",
            "All-zero obs + row-0 code lookups hitting scale=0.0 int8 rows across every embedding and dense matrix",
            "main turn",
            obs4,
            acts4,
            codes4,
            mask4,
            {"exercises_zero_scale_rows": True},
        ),
    ]

    out_cases: List[Dict[str, Any]] = []
    for name, description, dec_kind, obs_arr, acts_arr, codes_list, mask_list, invariants in raw_cases:
        obs_json = _round_list_1d(obs_arr, decimals=4)
        acts_json = _round_list_2d(acts_arr, decimals=4)
        codes_json = [[int(c) for c in row] for row in codes_list]
        mask_json = [bool(m) for m in mask_list]

        exp_int8 = _eval_mdfr1_case(decoded_int8, obs_json, acts_json, codes_json, mask_json)
        exp_fp32 = _eval_mdfr1_case(decoded_fp32, obs_json, acts_json, codes_json, mask_json)
        out_cases.append(
            {
                "name": name,
                "description": description,
                "decision_kind": dec_kind,
                "obs": obs_json,
                "acts": acts_json,
                "codes": codes_json,
                "act_mask": mask_json,
                "expected_int8": exp_int8,
                "expected_fp32": exp_fp32,
                "invariants": invariants,
            }
        )
    return out_cases


def build_mdfr1_vector(
    *,
    seed: int = DEFAULT_MDFR1_SEED,
    state_hidden: int = DEFAULT_MDFR1_STATE_HIDDEN,
    emb_dim: int = DEFAULT_MDFR1_EMB_DIM,
    num_players: int = DEFAULT_MDFR1_NUM_PLAYERS,
    ruleset: str = DEFAULT_MDFR1_RULESET,
) -> Dict[str, Any]:
    """Builds the deterministic `MDFR1` cross-language Python -> Rust parity vector."""
    model, zero_weight_rows = _build_seeded_mdfr1_model(
        seed=seed,
        state_hidden=state_hidden,
        emb_dim=emb_dim,
        num_players=num_players,
    )
    config = model.config
    blob_int8 = fr.pack_mdfr1(model.state_dict(), config, ruleset, quant="int8")
    blob_fp32 = fr.pack_mdfr1(model.state_dict(), config, ruleset, quant="fp32")

    decoded_int8 = fr.read_mdfr1(blob_int8)
    decoded_fp32 = fr.read_mdfr1(blob_fp32)
    cases = _build_mdfr1_cases(seed, decoded_int8, decoded_fp32)

    return {
        "seed": int(seed),
        "ruleset": ruleset,
        "masked_value": float(MASKED),
        "parity_tol": float(MDFR1_PARITY_TOL),
        "config": {
            "num_players": config.num_players,
            "obs_dim": config.obs_dim,
            "fast_obs_dim": config.fast_obs_dim,
            "act_dim": config.act_dim,
            "state_hidden": config.state_hidden,
            "emb_dim": config.emb_dim,
            "num_hit_counts": config.num_hit_counts,
            "num_color_codes": config.num_color_codes,
            "num_card_buckets": config.num_card_buckets,
            "num_flag_bits": config.num_flag_bits,
            "obs_indices": [int(i) for i in config.obs_indices],
        },
        "zero_weight_rows": zero_weight_rows,
        "mdfr1_int8": _encode_binary_payload(blob_int8, "int8"),
        "mdfr1_fp32": _encode_binary_payload(blob_fp32, "fp32"),
        "cases": cases,
    }


def _serialize_outcome(outcome: BoardOutcome, index: int) -> Dict[str, Any]:
    return {
        "index": index,
        "tag": outcome.tag(),
        "bait": outcome.bait.value,
        "bomb": outcome.bomb.value,
        "a_jsn_spent": int(outcome.a_jsn_spent),
        "d_jsn_spent": int(outcome.d_jsn_spent),
        "plays_left_rem": int(outcome.plays_left_rem),
    }


def build_dcfr_vectors(
    *,
    iterations: int = DEFAULT_DCFR_ITERATIONS,
    alpha: float = DEFAULT_DCFR_ALPHA,
    beta: float = DEFAULT_DCFR_BETA,
    gamma: float = DEFAULT_DCFR_GAMMA,
    predictive: bool = DEFAULT_DCFR_PREDICTIVE,
) -> List[Dict[str, Any]]:
    """Builds the 4 canonical Classic 2P `ClassicJsnSubgame` DCFR cross-language fixtures."""
    by_regime = {name: (desc, sg) for name, desc, sg in canonical_classic_regimes()}
    averaging_delay = iterations // 5 if iterations >= 50 else 0
    fixtures: List[Dict[str, Any]] = []

    for fixture_name, regime_name in CANONICAL_DCFR_FIXTURES:
        if regime_name not in by_regime:
            raise KeyError(f"canonical regime {regime_name!r} not found in cfr_subgame_lab")
        desc, subgame = by_regime[regime_name]
        subgame.game.validate_perfect_recall()

        sol = subgame.solve_dcfr(
            iterations=iterations,
            alpha=alpha,
            beta=beta,
            gamma=gamma,
            predictive=predictive,
        )

        outcome_to_idx = {outcome: idx for idx, outcome in enumerate(subgame.unique_outcomes)}
        unique_board_outcomes = [
            _serialize_outcome(outcome, idx)
            for idx, outcome in enumerate(subgame.unique_outcomes)
        ]
        terminal_leaves: List[Dict[str, Any]] = []
        for leaf_idx, leaf in enumerate(subgame.terminal_leaves):
            terminal_leaves.append(
                {
                    "index": leaf_idx,
                    "outcome_index": outcome_to_idx[leaf.outcome],
                    "tag": leaf.outcome.tag(),
                    "bait": leaf.outcome.bait.value,
                    "bomb": leaf.outcome.bomb.value,
                    "a_jsn_spent": int(leaf.outcome.a_jsn_spent),
                    "d_jsn_spent": int(leaf.outcome.d_jsn_spent),
                    "plays_left_rem": int(leaf.outcome.plays_left_rem),
                    "d_jsn_orig": int(leaf.d_jsn_orig),
                    "d_jsn_rem": int(leaf.d_jsn_rem),
                    "payoff_p0": float(subgame.leaf_values[leaf]),
                }
            )

        root_actions, root_probs = sol.strategy_by_key["A:root"]
        infoset_strategies = [
            {
                "infoset_id": i,
                "key": meta.key,
                "player": int(meta.player),
                "actions": list(meta.actions),
                "probs": [float(p) for p in sol.strategies[i]],
            }
            for i, meta in enumerate(subgame.game.infosets)
        ]

        fixtures.append(
            {
                "name": fixture_name,
                "regime_name": regime_name,
                "description": desc,
                "subgame_config": {
                    "a_jsn": int(subgame.a_jsn),
                    "plays_left": int(subgame.plays_left),
                    "has_bait": bool(subgame.has_bait),
                    "prior": [float(p) for p in subgame.effective_prior],
                    "raw_prior": [float(p) for p in subgame.raw_prior],
                    "total_deck_jsn": int(subgame.total_deck_jsn),
                },
                "dcfr_config": {
                    "iterations": int(iterations),
                    "alpha": float(alpha),
                    "beta": float(beta),
                    "gamma": float(gamma),
                    "predictive": bool(predictive),
                    "averaging_delay": int(averaging_delay),
                },
                "tree_stats": {
                    "num_unique_board_leaves": int(subgame.num_unique_board_leaves),
                    "num_terminal_leaves": int(subgame.num_unique_terminal_leaves),
                    "num_nodes": int(subgame.game.num_nodes),
                    "num_terminals": int(subgame.game.num_terminals),
                    "num_infosets": int(subgame.game.num_infosets),
                    "legal_root_actions": list(subgame.legal_root_actions),
                },
                "unique_board_outcomes": unique_board_outcomes,
                "terminal_leaves": terminal_leaves,
                "expected": {
                    "root_actions": list(root_actions),
                    "root_strategy": [float(p) for p in root_probs],
                    "root_action_probs": {
                        act: float(p) for act, p in zip(root_actions, root_probs, strict=True)
                    },
                    "root_ev": float(sol.game_value_p0),
                    "br_value_p0": float(sol.br_value_p0),
                    "br_value_p1": float(sol.br_value_p1),
                    "nash_conv": float(sol.nash_conv),
                    "exploitability": float(sol.exploitability),
                    "infoset_strategies": infoset_strategies,
                },
            }
        )

    return fixtures


def build_parity_vectors(
    *,
    mdfr1_seed: int = DEFAULT_MDFR1_SEED,
    dcfr_iterations: int = DEFAULT_DCFR_ITERATIONS,
) -> Dict[str, Any]:
    """Builds the complete self-contained Gen 3 P3 + P5 cross-language parity fixture."""
    return {
        "format": PARITY_FORMAT,
        "schema_version": PARITY_SCHEMA_VERSION,
        "mdfr1": build_mdfr1_vector(seed=mdfr1_seed),
        "dcfr_subgames": build_dcfr_vectors(iterations=dcfr_iterations),
    }


def serialize_vectors(vectors: Dict[str, Any], *, indent: Optional[int] = None) -> str:
    """Canonical deterministic JSON serialization (compact by default, sorted keys, finite floats only)."""
    if indent is None:
        return json.dumps(vectors, sort_keys=True, separators=(",", ":"), allow_nan=False) + "\n"
    return json.dumps(vectors, indent=indent, sort_keys=True, allow_nan=False) + "\n"


def _verify_mdfr1_vector(mdfr1: Dict[str, Any], tol: float) -> Dict[str, Any]:
    if float(mdfr1.get("masked_value", 0.0)) != float(MASKED):
        raise ValueError(f"MDFR1 masked_value mismatch: {mdfr1.get('masked_value')} != {MASKED}")
    cfg_dict = mdfr1["config"]
    expected_cfg = fr.FastRolloutConfig(
        num_players=int(cfg_dict["num_players"]),
        obs_dim=int(cfg_dict["obs_dim"]),
        fast_obs_dim=int(cfg_dict["fast_obs_dim"]),
        act_dim=int(cfg_dict["act_dim"]),
        state_hidden=int(cfg_dict["state_hidden"]),
        emb_dim=int(cfg_dict["emb_dim"]),
        num_hit_counts=int(cfg_dict["num_hit_counts"]),
        num_color_codes=int(cfg_dict["num_color_codes"]),
        num_card_buckets=int(cfg_dict["num_card_buckets"]),
        num_flag_bits=int(cfg_dict["num_flag_bits"]),
        obs_indices=tuple(int(i) for i in cfg_dict["obs_indices"]),
    )
    if expected_cfg.obs_indices != fr.FAST_OBS_INDICES:
        raise ValueError("MDFR1 obs_indices does not match FAST_OBS_INDICES")

    blob_int8 = _decode_binary_payload(mdfr1["mdfr1_int8"], "int8")
    blob_fp32 = _decode_binary_payload(mdfr1["mdfr1_fp32"], "fp32")
    decoded_int8 = fr.read_mdfr1(blob_int8)
    decoded_fp32 = fr.read_mdfr1(blob_fp32)

    for label, decoded, expected_quant in (
        ("int8", decoded_int8, "int8"),
        ("fp32", decoded_fp32, "fp32"),
    ):
        if decoded.config != expected_cfg:
            raise ValueError(f"MDFR1 ({label}) decoded config mismatch")
        if decoded.ruleset != mdfr1["ruleset"]:
            raise ValueError(f"MDFR1 ({label}) ruleset mismatch: {decoded.ruleset} vs {mdfr1['ruleset']}")
        if decoded.quant != expected_quant:
            raise ValueError(f"MDFR1 ({label}) quant mismatch: {decoded.quant}")

    zero_rows = mdfr1["zero_weight_rows"]
    if not zero_rows:
        raise ValueError("MDFR1 vector must declare at least one zero_weight_row")
    for entry in zero_rows:
        mat_name = str(entry["matrix"])
        row_idx = int(entry["row"])
        scale, steps = _inspect_int8_row(blob_int8, expected_cfg, mat_name, row_idx)
        if scale != 0.0 or np.any(steps != 0):
            raise ValueError(f"expected zero int8 row for {mat_name}[{row_idx}], got scale={scale}")
        if np.any(decoded_int8.weights[mat_name][row_idx] != 0.0):
            raise ValueError(f"decoded int8 {mat_name}[{row_idx}] is not identically zero")
        if np.any(decoded_fp32.weights[mat_name][row_idx] != 0.0):
            raise ValueError(f"decoded fp32 {mat_name}[{row_idx}] is not identically zero")

    cases = mdfr1["cases"]
    expected_case_names = {
        "main_turn_normal",
        "respond_jsn",
        "out_of_range_clamped_codes",
        "all_zero_weight_row",
    }
    actual_case_names = {str(c["name"]) for c in cases}
    if len(cases) != 4 or actual_case_names != expected_case_names:
        raise ValueError(f"expected 4 MDFR1 cases {sorted(expected_case_names)}, got {sorted(actual_case_names)}")

    max_abs_diff = 0.0
    unused_slots = sorted(set(range(OBS_DIM)) - set(fr.FAST_OBS_INDICES))
    for case in cases:
        name = str(case["name"])
        obs = np.asarray(case["obs"], dtype=np.float32)
        acts = np.asarray(case["acts"], dtype=np.float32)
        codes = np.asarray(case["codes"], dtype=np.int64)
        mask = np.asarray(case["act_mask"], dtype=bool)
        if obs.shape != (OBS_DIM,):
            raise ValueError(f"case {name!r} obs shape {obs.shape} != ({OBS_DIM},)")
        if acts.ndim != 2 or acts.shape[1] != ACT_DIM:
            raise ValueError(f"case {name!r} acts shape {acts.shape} incompatible with ACT_DIM={ACT_DIM}")
        if codes.shape != (acts.shape[0], v2.CODE_WIDTH):
            raise ValueError(f"case {name!r} codes shape {codes.shape} mismatch")
        if np.any((codes < 0) | (codes > 255)):
            raise ValueError(f"case {name!r} codes must fit in u8 [0, 255] for Rust parity")
        if mask.shape != (acts.shape[0],) or not mask.any():
            raise ValueError(f"case {name!r} invalid act_mask")

        for quant_key, decoded in (("expected_int8", decoded_int8), ("expected_fp32", decoded_fp32)):
            expected = case[quant_key]
            exp_logits = np.asarray(expected["logits"], dtype=np.float32)
            if exp_logits.shape != mask.shape:
                raise ValueError(
                    f"case {name!r} ({quant_key}) logits length {exp_logits.shape} != mask {mask.shape}"
                )
            got_logits = fr.mdfr1_forward_numpy(
                decoded, obs[None, :], acts[None, :, :], codes[None, :, :], mask[None, :]
            )[0]

            if not np.isfinite(got_logits[mask]).all():
                raise ValueError(f"case {name!r} ({quant_key}) produced non-finite legal logits")
            if (~mask).any() and not bool((got_logits[~mask] <= MASKED + 1.0).all()):
                raise ValueError(f"case {name!r} ({quant_key}) failed action masking")

            diff = float(np.abs(got_logits[mask] - exp_logits[mask]).max())
            max_abs_diff = max(max_abs_diff, diff)
            if diff >= tol:
                raise ValueError(f"case {name!r} ({quant_key}) max_abs_diff={diff:.3e} >= {tol:.1e}")

            got_argmax = int(np.argmax(got_logits))
            if got_argmax != int(expected["argmax"]):
                raise ValueError(
                    f"case {name!r} ({quant_key}) argmax mismatch: got {got_argmax}, expected {expected['argmax']}"
                )
            if not mask[got_argmax]:
                raise ValueError(f"case {name!r} ({quant_key}) argmax selected a masked action")

            margin = expected.get("top1_margin")
            if mask.sum() >= 2:
                sorted_legal = sorted((float(x) for x in got_logits[mask]), reverse=True)
                actual_margin = sorted_legal[0] - sorted_legal[1]
                if margin is None or float(margin) <= 1e-3 or abs(actual_margin - float(margin)) >= tol:
                    raise ValueError(
                        f"case {name!r} ({quant_key}) top1_margin invalid: recorded={margin}, actual={actual_margin}"
                    )

            for i_a, i_b in case.get("invariants", {}).get("equal_logit_pairs", []):
                pair_diff = abs(float(got_logits[i_a]) - float(got_logits[i_b]))
                if pair_diff >= tol:
                    raise ValueError(
                        f"case {name!r} ({quant_key}) clamped pair ({i_a}, {i_b}) diff={pair_diff:.3e} >= {tol:.1e}"
                    )

        if case.get("invariants", {}).get("ignores_non_fast_obs_slots"):
            perturbed = obs.copy()
            perturbed[unused_slots] += 42.0
            base_logits = fr.mdfr1_forward_numpy(
                decoded_int8, obs[None, :], acts[None, :, :], codes[None, :, :], mask[None, :]
            )[0]
            pert_logits = fr.mdfr1_forward_numpy(
                decoded_int8, perturbed[None, :], acts[None, :, :], codes[None, :, :], mask[None, :]
            )[0]
            if not np.array_equal(base_logits, pert_logits):
                raise ValueError(f"case {name!r} changed logits when non-FAST_OBS_INDICES slots were perturbed")

    return {
        "cases_verified": len(cases),
        "int8_bytes": len(blob_int8),
        "fp32_bytes": len(blob_fp32),
        "max_abs_diff": max_abs_diff,
        "zero_weight_rows": len(zero_rows),
    }


def _reconstruct_subgame_from_fixture(fixture: Dict[str, Any]) -> ClassicJsnSubgame:
    sc = fixture["subgame_config"]
    leaf_table: Dict[Tuple[BoardOutcome, int], float] = {}
    for entry in fixture["terminal_leaves"]:
        outcome = BoardOutcome(
            bait=EffectOutcome(entry["bait"]),
            bomb=EffectOutcome(entry["bomb"]),
            a_jsn_spent=int(entry["a_jsn_spent"]),
            d_jsn_spent=int(entry["d_jsn_spent"]),
            plays_left_rem=int(entry["plays_left_rem"]),
        )
        key = (outcome, int(entry["d_jsn_orig"]))
        if key in leaf_table:
            raise ValueError(f"duplicate terminal leaf {key} in fixture {fixture['name']!r}")
        leaf_table[key] = float(entry["payoff_p0"])

    def _eval(outcome: BoardOutcome, d_jsn_orig: int) -> float:
        key = (outcome, d_jsn_orig)
        if key not in leaf_table:
            raise ValueError(f"missing terminal leaf {key} in fixture {fixture['name']!r}")
        return leaf_table[key]

    return ClassicJsnSubgame(
        a_jsn=int(sc["a_jsn"]),
        plays_left=int(sc["plays_left"]),
        prior=tuple(float(p) for p in sc["prior"]),
        leaf_evaluator=_eval,
        has_bait=bool(sc["has_bait"]),
        total_deck_jsn=int(sc.get("total_deck_jsn", CLASSIC_TOTAL_JSN)),
    )


def _verify_dcfr_vectors(
    fixtures: Sequence[Dict[str, Any]],
    *,
    tol: float,
    max_exploitability: float,
) -> Dict[str, Any]:
    expected_names = [name for name, _ in CANONICAL_DCFR_FIXTURES]
    actual_names = [str(f["name"]) for f in fixtures]
    if actual_names != expected_names:
        raise ValueError(f"expected DCFR fixtures {expected_names}, got {actual_names}")

    max_strat_diff = 0.0
    max_ev_diff = 0.0
    max_exp = 0.0
    max_public_leaves = 0
    max_terminal_leaves = 0

    for fixture in fixtures:
        name = str(fixture["name"])
        sg = _reconstruct_subgame_from_fixture(fixture)
        sg.game.validate_perfect_recall()

        if sg.num_unique_board_leaves > MAX_PUBLIC_BOARD_LEAVES:
            raise ValueError(
                f"fixture {name!r} public leaves {sg.num_unique_board_leaves} > {MAX_PUBLIC_BOARD_LEAVES}"
            )
        if sg.num_unique_terminal_leaves > MAX_TERMINAL_LEAVES:
            raise ValueError(
                f"fixture {name!r} terminal leaves {sg.num_unique_terminal_leaves} > {MAX_TERMINAL_LEAVES}"
            )
        max_public_leaves = max(max_public_leaves, sg.num_unique_board_leaves)
        max_terminal_leaves = max(max_terminal_leaves, sg.num_unique_terminal_leaves)

        # Verify exact ordered public outcomes and terminal leaves match enumeration order.
        expected_outcomes = [_serialize_outcome(o, i) for i, o in enumerate(sg.unique_outcomes)]
        if fixture["unique_board_outcomes"] != expected_outcomes:
            raise ValueError(f"fixture {name!r} unique_board_outcomes order or values mismatch")
        if len(fixture["terminal_leaves"]) != sg.num_unique_terminal_leaves:
            raise ValueError(f"fixture {name!r} terminal_leaves length mismatch")
        for idx, (entry, leaf) in enumerate(zip(fixture["terminal_leaves"], sg.terminal_leaves, strict=True)):
            if (
                int(entry["index"]) != idx
                or entry["tag"] != leaf.outcome.tag()
                or int(entry["d_jsn_orig"]) != leaf.d_jsn_orig
                or int(entry["d_jsn_rem"]) != leaf.d_jsn_rem
            ):
                raise ValueError(f"fixture {name!r} terminal_leaves[{idx}] ordering mismatch")

        stats = fixture["tree_stats"]
        if (
            int(stats["num_unique_board_leaves"]) != sg.num_unique_board_leaves
            or int(stats["num_terminal_leaves"]) != sg.num_unique_terminal_leaves
            or int(stats["num_nodes"]) != sg.game.num_nodes
            or int(stats["num_terminals"]) != sg.game.num_terminals
            or int(stats["num_infosets"]) != sg.game.num_infosets
            or list(stats["legal_root_actions"]) != list(sg.legal_root_actions)
        ):
            raise ValueError(f"fixture {name!r} tree_stats mismatch")

        dc = fixture["dcfr_config"]
        iterations = int(dc["iterations"])
        expected_delay = iterations // 5 if iterations >= 50 else 0
        if int(dc["averaging_delay"]) != expected_delay:
            raise ValueError(
                f"fixture {name!r} averaging_delay={dc['averaging_delay']} != expected {expected_delay}"
            )
        sol = sg.solve_dcfr(
            iterations=iterations,
            alpha=float(dc["alpha"]),
            beta=float(dc["beta"]),
            gamma=float(dc["gamma"]),
            predictive=bool(dc["predictive"]),
        )

        exp = fixture["expected"]
        if sol.exploitability >= max_exploitability:
            raise ValueError(
                f"fixture {name!r} DCFR exploitability {sol.exploitability:.3e} >= {max_exploitability:.1e}"
            )
        if float(exp["exploitability"]) >= max_exploitability:
            raise ValueError(
                f"fixture {name!r} recorded exploitability {exp['exploitability']:.3e} >= {max_exploitability:.1e}"
            )
        max_exp = max(max_exp, sol.exploitability)

        root_actions, root_probs = sol.strategy_by_key["A:root"]
        if list(exp["root_actions"]) != list(root_actions):
            raise ValueError(f"fixture {name!r} root_actions mismatch")
        if abs(sum(root_probs) - 1.0) > 1e-12:
            raise ValueError(f"fixture {name!r} root strategy does not sum to 1.0")

        for got_p, rec_p in zip(root_probs, exp["root_strategy"], strict=True):
            diff = abs(got_p - float(rec_p))
            max_strat_diff = max(max_strat_diff, diff)
            if diff > tol:
                raise ValueError(f"fixture {name!r} root_strategy diff={diff:.3e} > {tol:.1e}")

        rec_action_probs = exp["root_action_probs"]
        if set(rec_action_probs) != set(root_actions):
            raise ValueError(f"fixture {name!r} root_action_probs keys mismatch")
        for act_name, got_p in zip(root_actions, root_probs, strict=True):
            diff = abs(got_p - float(rec_action_probs[act_name]))
            max_strat_diff = max(max_strat_diff, diff)
            if diff > tol:
                raise ValueError(f"fixture {name!r} root_action_probs[{act_name!r}] diff={diff:.3e} > {tol:.1e}")

        for scalar_key, got_val in (
            ("root_ev", sol.game_value_p0),
            ("br_value_p0", sol.br_value_p0),
            ("br_value_p1", sol.br_value_p1),
            ("nash_conv", sol.nash_conv),
            ("exploitability", sol.exploitability),
        ):
            diff = abs(got_val - float(exp[scalar_key]))
            max_ev_diff = max(max_ev_diff, diff)
            if diff > tol:
                raise ValueError(f"fixture {name!r} {scalar_key} diff={diff:.3e} > {tol:.1e}")

        rec_infosets = exp["infoset_strategies"]
        if len(rec_infosets) != sg.game.num_infosets:
            raise ValueError(f"fixture {name!r} infoset_strategies length mismatch")
        for i, (rec, meta) in enumerate(zip(rec_infosets, sg.game.infosets, strict=True)):
            if (
                int(rec["infoset_id"]) != i
                or rec["key"] != meta.key
                or int(rec["player"]) != meta.player
                or list(rec["actions"]) != list(meta.actions)
            ):
                raise ValueError(f"fixture {name!r} infoset[{i}] metadata mismatch")
            if abs(sum(rec["probs"]) - 1.0) > 1e-9:
                raise ValueError(f"fixture {name!r} infoset {meta.key!r} probs do not sum to 1")
            for got_p, rec_p in zip(sol.strategies[i], rec["probs"], strict=True):
                diff = abs(got_p - float(rec_p))
                max_strat_diff = max(max_strat_diff, diff)
                if diff > tol:
                    raise ValueError(
                        f"fixture {name!r} infoset {meta.key!r} strategy diff={diff:.3e} > {tol:.1e}"
                    )

    return {
        "fixtures_verified": len(fixtures),
        "max_strategy_diff": max_strat_diff,
        "max_ev_diff": max_ev_diff,
        "max_exploitability": max_exp,
        "max_public_board_leaves": max_public_leaves,
        "max_terminal_leaves": max_terminal_leaves,
    }


def verify_vectors(
    vectors: Dict[str, Any],
    *,
    check_determinism: bool = True,
    tol_mdfr1: float = MDFR1_PARITY_TOL,
    tol_dcfr: float = DCFR_PARITY_TOL,
    max_exploitability: float = DCFR_MAX_EXPLOITABILITY,
) -> Dict[str, Any]:
    """Verifies all MDFR1 & DCFR parity invariants plus byte-identical generator determinism."""
    if vectors.get("format") != PARITY_FORMAT:
        raise ValueError(f"unsupported parity vector format {vectors.get('format')!r}")
    if int(vectors.get("schema_version", -1)) != PARITY_SCHEMA_VERSION:
        raise ValueError(f"unsupported schema_version {vectors.get('schema_version')!r}")

    mdfr1_report = _verify_mdfr1_vector(vectors["mdfr1"], tol=tol_mdfr1)
    dcfr_report = _verify_dcfr_vectors(
        vectors["dcfr_subgames"], tol=tol_dcfr, max_exploitability=max_exploitability
    )

    serialized = serialize_vectors(vectors)
    json_bytes = serialized.encode("utf-8")
    json_sha256 = hashlib.sha256(json_bytes).hexdigest()

    deterministic = False
    if check_determinism:
        seed = int(vectors["mdfr1"]["seed"])
        iterations = int(vectors["dcfr_subgames"][0]["dcfr_config"]["iterations"])
        first = serialize_vectors(build_parity_vectors(mdfr1_seed=seed, dcfr_iterations=iterations))
        second = serialize_vectors(build_parity_vectors(mdfr1_seed=seed, dcfr_iterations=iterations))
        if first != second:
            raise ValueError("non-deterministic parity vector generation: two runs produced different JSON")
        deterministic = True

    return {
        "passed": True,
        "format": PARITY_FORMAT,
        "schema_version": PARITY_SCHEMA_VERSION,
        "json_bytes": len(json_bytes),
        "json_sha256": json_sha256,
        "deterministic": deterministic,
        "mdfr1": mdfr1_report,
        "dcfr": dcfr_report,
    }


def write_parity_vectors(path: Path, vectors: Dict[str, Any]) -> Tuple[Path, Dict[str, Any]]:
    """Verifies `vectors` and writes compact canonical UTF-8 JSON atomically to `path`."""
    report = verify_vectors(vectors, check_determinism=True)
    text = serialize_vectors(vectors)
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(f"{path.name}.{os.getpid()}.partial")
    try:
        partial.write_text(text, encoding="utf-8")
        os.replace(partial, path)
    finally:
        partial.unlink(missing_ok=True)
    return path, report


def _parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="gen3_parity",
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument(
        "--out",
        type=Path,
        help="Write verified deterministic JSON parity fixture to this path",
    )
    parser.add_argument(
        "--verify",
        type=Path,
        help="Read and verify an existing JSON parity fixture file",
    )
    parser.add_argument(
        "--seed",
        type=int,
        default=DEFAULT_MDFR1_SEED,
        help=f"Deterministic PCG64 seed for MDFR1 weights and test inputs (default: {DEFAULT_MDFR1_SEED})",
    )
    parser.add_argument(
        "--dcfr-iterations",
        type=int,
        default=DEFAULT_DCFR_ITERATIONS,
        help=f"DCFR iterations per Classic 2P subgame fixture (default: {DEFAULT_DCFR_ITERATIONS})",
    )
    return parser.parse_args(argv)


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = _parse_args(argv)
    if args.verify is not None:
        raw = args.verify.read_text(encoding="utf-8")
        vectors = json.loads(
            raw,
            parse_constant=lambda c: (_ for _ in ()).throw(ValueError(f"non-finite JSON constant {c}")),
        )
        report = verify_vectors(vectors, check_determinism=True)
        print(
            f"verified {args.verify} ({report['json_bytes']:,} B, sha256={report['json_sha256'][:12]}, "
            f"mdfr1_cases={report['mdfr1']['cases_verified']}, mdfr1_diff={report['mdfr1']['max_abs_diff']:.2e}, "
            f"dcfr_fixtures={report['dcfr']['fixtures_verified']}, "
            f"dcfr_max_exp={report['dcfr']['max_exploitability']:.2e})",
            flush=True,
        )
        return 0

    vectors = build_parity_vectors(mdfr1_seed=args.seed, dcfr_iterations=args.dcfr_iterations)
    if args.out is not None:
        out_path, report = write_parity_vectors(args.out, vectors)
        print(
            f"wrote {out_path} ({report['json_bytes']:,} B, sha256={report['json_sha256'][:12]}, "
            f"mdfr1_int8={report['mdfr1']['int8_bytes']:,} B, "
            f"dcfr_max_exp={report['dcfr']['max_exploitability']:.2e})",
            flush=True,
        )
        return 0

    report = verify_vectors(vectors, check_determinism=True)
    print(
        f"gen3 parity OK ({report['json_bytes']:,} B, sha256={report['json_sha256'][:12]}, "
        f"mdfr1_cases={report['mdfr1']['cases_verified']}, "
        f"dcfr_fixtures={report['dcfr']['fixtures_verified']}, "
        f"dcfr_max_exp={report['dcfr']['max_exploitability']:.2e})",
        flush=True,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
