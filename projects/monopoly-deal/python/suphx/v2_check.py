"""Validates `MDSX2`/`MDSX3` shards and `MDSW1`/`MDSW2`/`MDSW3` files, and compares exports with checkpoints."""

from __future__ import annotations

import argparse
import json
import tempfile
from pathlib import Path
from typing import Any, Dict

import numpy as np
import torch

from . import v2_layout as v2
from .common import plain
from .v2_dataset import BatchV2, ShardDataset
from .v2_export import read_weights
from .v2_model import DealSuphxNetV2, load_checkpoint, load_state_compat


def add_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--data", type=Path, nargs="+", help="MDSX2 or MDSX3 shards, read in full")
    parser.add_argument("--max-samples", type=int)
    parser.add_argument("--cache", type=Path, help="where .zst shards are unpacked (default: a temporary directory)")
    parser.add_argument("--weights", type=Path, help="MDSW1, MDSW2 or MDSW3 file")
    parser.add_argument("--checkpoint", type=Path, help="v2/v3 checkpoint that --weights was exported from")


def check_shards(data: ShardDataset) -> Dict[str, Any]:
    """Reads every record once, which also runs the loader's range checks. No two shards may share a game id."""
    shared, names = data.duplicate_games()
    if len(shared):
        raise ValueError(f"{len(shared):,} game ids are in more than one shard, such as {shared[0]}, in "
                         f"{', '.join(names)}. Either a shard is loaded twice, or two exports used the same ids and "
                         "one needs a higher --first-game")
    actions = searched_actions = twins = searched = prior_off = rooted = 0
    for batch in data.plan(np.arange(len(data)), 4096).batches(torch.device("cpu")):
        first = torch.arange(batch.twin.shape[1])
        actions += int(batch.act_mask.sum())
        searched_actions += int((batch.worlds > 0).sum())
        twins += int((batch.act_mask & (batch.twin != first)).sum())
        searched += int(((batch.worlds > 0).sum(1) >= 2).sum())
        prior_off += int(((batch.prior.sum(1) - 1.0).abs() > 0.02).sum())
        rooted += int((batch.root.sum(1) > 1e-3).sum())
    flags = data.flags
    train, val = data.split(0.1)
    return {
        "ruleset": data.ruleset, "players": data.num_players, "obs_dim": data.obs_dim, "decisions": len(data),
        "games": len(np.unique(data.game)), "actions_per_decision": actions / len(data),
        "searched_decisions": searched / len(data), "searched_flag": float(np.mean((flags & v2.SEARCHED) != 0)),
        "searched_actions": searched_actions / actions, "twin_actions": twins / actions,
        "explored": float(np.mean((flags & v2.EXPLORED) != 0)),
        "tight_race": float(np.mean((flags & v2.TIGHT_RACE) != 0)),
        "with_root_value": rooted / len(data),
        "prior_not_summing_to_1": prior_off / len(data), "train_rows": len(train), "val_rows": len(val),
        "shared_games": len(np.intersect1d(data.game[train], data.game[val])),
    }


def probe_batch(players: int, size: int = 64, actions: int = 12, seed: int = 0,
                obs_dim: int = v2.OBS_DIM_V2) -> BatchV2:
    """Random inputs that reach every code value. The label fields are empty."""
    rng = torch.Generator().manual_seed(seed)
    codes = torch.stack([torch.randint(limit, (size, actions), generator=rng) for limit in v2.CODE_LIMITS], -1)
    codes[..., 0] %= 1 << (players - 1)
    mask = torch.arange(actions) < torch.randint(1, actions + 1, (size, 1), generator=rng)
    none = torch.empty(0)
    return BatchV2(none, torch.rand(size, obs_dim, generator=rng), torch.rand(size, actions, 64, generator=rng), codes,
                   mask, *[none] * 11)


@torch.no_grad()
def compare(exported: DealSuphxNetV2, model: DealSuphxNetV2) -> Dict[str, float]:
    """Largest gaps in move and win probability on random inputs."""
    if exported.config.obs_dim != model.config.obs_dim:
        raise ValueError(f"obs_dim mismatch: exported has {exported.config.obs_dim}, model has {model.config.obs_dim}")
    batch = probe_batch(model.config.num_players, obs_dim=model.config.obs_dim)
    a, b = (net.eval()(batch.obs, batch.acts, batch.codes, batch.act_mask) for net in (exported, model))
    return {"max_policy_gap": float((a.logits.softmax(-1) - b.logits.softmax(-1)).abs().max()),
            "max_win_gap": float((a.win_logits.softmax(-1) - b.win_logits.softmax(-1)).abs().max())}


def run(args: argparse.Namespace) -> Dict[str, Any]:
    report: Dict[str, Any] = {}
    if not args.data and not args.weights:
        raise ValueError("pass --data, --weights or both")
    if args.data:
        with tempfile.TemporaryDirectory() as scratch:
            report["data"] = check_shards(ShardDataset.open(args.data, args.cache or Path(scratch), args.max_samples))
    if args.weights:
        raw = args.weights.read_bytes()
        config, meta, state = read_weights(raw)
        report["weights"] = {**meta, "players": config.num_players, "obs_dim": config.obs_dim, "hidden": config.hidden,
                             "blocks": config.num_blocks, "act_hidden": config.act_hidden, "bytes": len(raw)}
        if args.checkpoint:
            model, _ = load_checkpoint(args.checkpoint, torch.device("cpu"))
            exported = DealSuphxNetV2(config)
            load_state_compat(exported, state, source=args.weights)
            report["weights"].update(compare(exported, model))
    print(json.dumps(plain(report), indent=2))
    return report
