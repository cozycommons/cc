"""Gen 3 league PPO with a fixed pretrained opponent and supervised MDSX3 replay.

The learner collects on-policy decisions from the native 304-feature v3 vector environment
with per-action codes and a training-only oracle critic. Its moving average supplies league
snapshots and ema.pt.
"""

from __future__ import annotations

import argparse
import copy
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import torch
from torch import Tensor

from . import v2_train
from .batching import ActionStore
from .common import RunLog, add_env_args, add_run_args, pick_device, resolve_table, seed_everything
from .layout import ORACLE_DIM
from .losses import entropy, kl_divergence
from .rollout import Collector, GameLog, League, Rollout, require_v3_env
from .v2_dataset import BatchV2, ShardDataset, make_batch
from .v2_layout import OBS_DIM_V3
from .v2_model import DealSuphxNetV2, save_checkpoint, warm_start
from .vec_env import SELF_PLAY, SuphxVecEnv


def add_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--init", required=True, type=Path, help="frozen reference policy, MDSW3 or 304-wide .pt")
    parser.add_argument("--out", required=True, type=Path, help="directory for ema.pt, last.pt and ppo-v3.jsonl")
    parser.add_argument("--iters", type=int, default=600)
    parser.add_argument("--rollout", type=int, default=64, help="decisions per slot per iteration")
    parser.add_argument("--mirror-fraction", type=float, default=0.5, help="fraction of games playing all seats")
    parser.add_argument("--league-size", type=int, default=5, help="includes the immutable iter0 opponent")
    parser.add_argument("--snapshot-every", type=int, default=25)
    parser.add_argument("--epochs", type=int, default=3)
    parser.add_argument("--minibatch", type=int, default=4096, help="maximum on-policy rows per step")
    parser.add_argument("--lr", type=float, default=8e-5)
    parser.add_argument("--lr-end", type=float, default=1.5e-5)
    parser.add_argument("--ema-decay", type=float, default=0.995)
    parser.add_argument("--gamma", type=float, default=0.995)
    parser.add_argument("--lam", type=float, default=0.95)
    parser.add_argument("--clip", type=float, default=0.15)
    parser.add_argument("--target-kl", type=float, default=0.02, help="stop updates when the rollout policy drifts")
    parser.add_argument("--critic-coef", type=float, default=0.5)
    parser.add_argument("--entropy-coef", type=float, default=0.008)
    parser.add_argument("--entropy-end", type=float, default=0.002)
    parser.add_argument("--kl-coef", type=float, default=0.12)
    parser.add_argument("--kl-floor", type=float, default=0.03, help="positive final weight of KL(init || learner)")
    replay = parser.add_argument_group("offline replay")
    replay.add_argument("--reanalyze-data", type=Path, nargs="+", help="MDSX3 shards, plain or .zst")
    replay.add_argument("--reanalyze-fraction", type=float, default=0.20,
                        help="share of combined rows per update, rounded to at least one if enabled")
    replay.add_argument("--reanalyze-coef", type=float, default=0.25)
    replay.add_argument("--cache", type=Path, help="where to unpack .zst shards (default <out>/cache)")
    replay.add_argument("--val-fraction", type=float, help="holdout for exported weights (default 0.1)")
    replay.add_argument("--split-seed", type=int, help="holdout seed for exported weights (default 0)")
    v2_train.add_target_args(parser)
    parser.set_defaults(ablation="full", root_weight=0.6, unsearched_weight=0.25, mask_spoiled_outcomes=True)
    add_env_args(parser)
    add_run_args(parser)


def _check_args(args: argparse.Namespace) -> None:
    for name in ("iters", "rollout", "n_envs", "threads", "max_actions", "league_size", "snapshot_every",
                 "epochs", "minibatch", "lr", "lr_end", "clip", "target_kl", "eb_s2", "tau"):
        value = getattr(args, name)
        if not math.isfinite(value) or value <= 0:
            raise ValueError(f"--{name.replace('_', '-')} must be positive")
    for name in ("mirror_fraction", "gamma", "lam", "prior_mix", "unsearched_floor"):
        if not 0 <= getattr(args, name) <= 1:
            raise ValueError(f"--{name.replace('_', '-')} must be between 0 and 1")
    for name in ("ema_decay", "reanalyze_fraction"):
        if not 0 <= getattr(args, name) < 1:
            raise ValueError(f"--{name.replace('_', '-')} must be in [0, 1)")
    for name in ("critic_coef", "entropy_coef", "entropy_end", "reanalyze_coef"):
        value = getattr(args, name)
        if not math.isfinite(value) or value < 0:
            raise ValueError(f"--{name.replace('_', '-')} must be nonnegative")
    if not 0 < args.kl_floor <= args.kl_coef < math.inf:
        raise ValueError("require 0 < --kl-floor <= --kl-coef < infinity")
    if args.reanalyze_fraction and not args.reanalyze_data:
        raise ValueError("supply --reanalyze-data or explicitly disable replay with --reanalyze-fraction 0")


@dataclass(frozen=True)
class Schedule:
    lr: float
    entropy: float
    kl: float

    @classmethod
    def at(cls, iteration: int, args: argparse.Namespace) -> Schedule:
        """One-based iteration. Reach the floor on the last rollout and stay there."""
        progress = min(1.0, max(0.0, (iteration - 1) / max(1, args.iters - 1)))
        weight = 0.5 * (1.0 + math.cos(math.pi * progress))
        return cls(args.lr_end + (args.lr - args.lr_end) * weight,
                   args.entropy_end + (args.entropy_coef - args.entropy_end) * weight,
                   args.kl_floor + (args.kl_coef - args.kl_floor) * weight)


class Replay:
    """Sample only train games, preserving the supervised checkpoint's validation split."""

    def __init__(self, data: ShardDataset, args: argparse.Namespace):
        if data.obs_dim != OBS_DIM_V3 or (data.ruleset, data.num_players) != (args.ruleset, args.players):
            raise ValueError("replay needs MDSX3 shards matching the policy ruleset and player count")
        self.data = data
        self.rows, _ = data.split(args.val_fraction, args.split_seed)
        self.rng = np.random.default_rng(args.seed)

    def draw(self, count: int, device: torch.device) -> BatchV2:
        # Sort for the shard reader. A small replay set may be shorter than a minibatch.
        indices = self.rng.choice(self.rows, count, replace=count > len(self.rows))
        rows = self.data.load(np.sort(indices))
        assert rows is not None
        return make_batch(rows.to(device), torch.arange(count, device=device))


def reanalyze_losses(model: DealSuphxNetV2, batch: BatchV2, args: argparse.Namespace) -> dict[str, Tensor]:
    """Reuse searched twin targets, clean outcome/root supervision and masked hand labels."""
    out = model(batch.obs, batch.acts, batch.codes, batch.act_mask)
    parts = v2_train.losses(out, batch, args)
    return {f"reanalyze_{key}": total / weight.clamp(min=1e-9)
            for key, (total, weight) in parts.items() if key in ("policy", "value", "belief")}


@torch.no_grad()
def _update_ema(ema: DealSuphxNetV2, model: DealSuphxNetV2, decay: float) -> None:
    for avg, live in zip(ema.parameters(), model.parameters(), strict=True):
        avg.lerp_(live, 1.0 - decay)


def ppo_v3_update_step(model: DealSuphxNetV2, anchor: DealSuphxNetV2, ema: DealSuphxNetV2,
                       optimizer: torch.optim.Optimizer, data: Rollout, args: argparse.Namespace,
                       iteration: int, replay: Replay | None = None) -> dict[str, Any]:
    """Optimize one rollout, with one supervised minibatch per accepted PPO step. No env required."""
    if data.codes is None or data.obs.size(1) != OBS_DIM_V3:
        raise ValueError("ppo-v3 needs a 304-wide rollout with action codes")
    if args.reanalyze_fraction and replay is None:
        raise ValueError("missing replay for positive --reanalyze-fraction")
    # Disable dropout so ratios reproduce the policy used during collection.
    model.eval()
    anchor.eval()
    plan = Schedule.at(iteration, args)
    for group in optimizer.param_groups:
        group["lr"] = plan.lr
    usable = data.keep.nonzero().flatten()
    if len(usable) < 2:
        raise ValueError("too few complete decisions for PPO, increase --rollout")
    kept = data.advantage[usable]
    normal = (data.advantage - kept.mean()) / (kept.std() + 1e-8)
    codes = ActionStore(data.codes, data.actions.offsets)
    totals: dict[str, Tensor] = {}
    steps = online = offline = 0
    batches = math.ceil(len(usable) / args.minibatch)
    for _ in range(args.epochs):
        order = usable[torch.randperm(len(usable), device=usable.device)]
        for rows in order.tensor_split(batches):
            obs = data.obs[rows]
            acts, mask = data.actions.pad(rows)
            action_codes, _ = codes.pad(rows)
            out, value = model.forward_with_critic(obs, acts, action_codes, mask, data.oracle[rows])
            logp = out.logits.log_softmax(-1).gather(1, data.chosen[rows, None]).squeeze(1)
            log_ratio = logp - data.logp[rows]
            ratio = log_ratio.exp()
            approx_kl = (ratio.detach() - 1.0 - log_ratio.detach()).mean()
            if not torch.isfinite(approx_kl):
                raise RuntimeError("nonfinite PPO probability ratio")
            if approx_kl > args.target_kl:
                break
            advantage = normal[rows]
            clipped = ratio.clamp(1.0 - args.clip, 1.0 + args.clip)
            policy = -torch.minimum(ratio * advantage, clipped * advantage).mean()
            critic = (value - data.target[rows]).square().mean()
            spread = entropy(out.logits).mean()
            with torch.no_grad():
                reference = anchor(obs, acts, action_codes, mask).logits
            pull = kl_divergence(reference, out.logits).mean()
            loss = policy + args.critic_coef * critic - plan.entropy * spread + plan.kl * pull
            stats = {"policy_loss": policy, "critic_loss": critic, "entropy": spread, "anchor_kl": pull,
                     "clip_fraction": (ratio != clipped).float().mean()}
            if args.reanalyze_fraction:
                fraction = args.reanalyze_fraction
                count = max(1, round(len(rows) * fraction / (1.0 - fraction)))
                extra = reanalyze_losses(model, replay.draw(count, obs.device), args)
                loss = loss + args.reanalyze_coef * sum(extra.values())
                stats.update(extra)
                offline += count
            optimizer.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 0.5, error_if_nonfinite=True)
            optimizer.step()
            _update_ema(ema, model, args.ema_decay)
            steps += 1
            online += len(rows)
            for key, stat in {**stats, "loss": loss}.items():
                totals[key] = totals.get(key, 0.0) + stat.detach()
        else:
            continue
        break
    return {**{key: float(total) / steps for key, total in totals.items()},
            "updates": steps, "online_rows": online, "replay_rows": offline, "approx_kl": float(approx_kl),
            "stopped_early": steps < batches * args.epochs, "lr": plan.lr,
            "entropy_coef": plan.entropy, "kl_coef": plan.kl}


def run(args: argparse.Namespace) -> Path:
    if args.smoke:
        args.iters, args.rollout, args.n_envs, args.threads = 2, 16, 16, 2
        args.minibatch, args.snapshot_every = 64, 1
    _check_args(args)
    seed_everything(args.seed)
    device = pick_device(args.device)
    model, source = warm_start(args.init, oracle_dim=ORACLE_DIM)
    if model.config.obs_dim != OBS_DIM_V3:
        raise ValueError("--init must be MDSW3 or a .pt checkpoint with obs_dim 304")
    resolve_table(args, source, model.config.num_players)
    for name, default in (("val_fraction", 0.1), ("split_seed", 0)):
        value = getattr(args, name)
        if value is not None and name in source and value != source[name]:
            raise ValueError(f"--{name.replace('_', '-')} conflicts with the pretrained validation split")
        setattr(args, name, source.get(name, default) if value is None else value)
    if not 0 < args.val_fraction < 1:
        raise ValueError("--val-fraction must be between 0 and 1")
    meta = {"ruleset": args.ruleset, "stage": "ppo-v3", "init": args.init.name,
            "val_fraction": args.val_fraction, "split_seed": args.split_seed}
    model.to(device).eval()
    league = League(args.league_size, args.players, pin_anchor=True)
    league.add(model, "iter0")
    anchor = league.members[0].model
    ema = copy.deepcopy(anchor)
    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=1e-4, eps=1e-5)
    with SuphxVecEnv(args.n_envs, args.ruleset, args.players, SELF_PLAY, threads=args.threads, seed=args.seed,
                     budget=args.budget, profile=args.profile,
                     max_actions=args.max_actions, lib_path=args.lib,
                     pin_memory=device.type == "cuda", obs_version=3) as env:
        require_v3_env(env)
        collector = Collector(env, SELF_PLAY, GameLog(), device, np.random.default_rng(args.seed),
                              league, args.mirror_fraction)
        replay = None
        if args.reanalyze_fraction:
            shards = ShardDataset.open(args.reanalyze_data, args.cache or args.out / "cache")
            replay = Replay(shards, args)
        log = RunLog(args.out / "ppo-v3.jsonl")
        for iteration in range(1, args.iters + 1):
            rollout, stats = collector.collect(model, args.rollout, args.gamma, args.lam)
            metrics = ppo_v3_update_step(model, anchor, ema, optimizer, rollout, args, iteration, replay)
            if iteration % args.snapshot_every == 0:
                league.add(ema, f"iter{iteration}")
            league.drop_retired(set(collector.opponent.tolist()))
            row = {**stats, **metrics, "league": league.report()}
            log.write("iter", iteration, row)
            if iteration % args.snapshot_every == 0 or iteration == args.iters:
                info = {**meta, "iteration": iteration}
                save_checkpoint(args.out / "last.pt", model, info, row)
                save_checkpoint(args.out / "ema.pt", ema, info, row)
    return args.out / "ema.pt"
