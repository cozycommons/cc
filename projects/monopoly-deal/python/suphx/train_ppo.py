"""Stage B: PPO with an omniscient critic, against ApexBot and a league of past selves."""

from __future__ import annotations

import argparse
import copy
import dataclasses
import math
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

import numpy as np
import torch
from torch import Tensor

from .arena import SELECTION_BLOCK, ArenaResult, PairedArena, describe
from .batching import ActionStore
from .common import (RunLog, add_env_args, add_model_args, add_run_args, pick_device, resolve_table,
                     seed_everything)
from .losses import belief_loss, entropy, kl_divergence, winner_loss
from .model import DealSuphxNet, ModelConfig, load_checkpoint, save_checkpoint
from .rollout import Collector, GameLog, League, OutcomeQueue, Rollout
from .vec_env import SELF_PLAY, VS_APEX, SuphxVecEnv


def add_args(parser: argparse.ArgumentParser) -> None:
    start = parser.add_mutually_exclusive_group()
    start.add_argument("--init", type=Path, help="pretrained checkpoint (from scratch if left out)")
    start.add_argument("--resume", type=Path, help="last.pt of an interrupted run; the league starts over")
    parser.add_argument("--out", type=Path, required=True, help="directory for best.pt, last.pt and ppo.jsonl")
    parser.add_argument("--iters", type=int, default=600)
    parser.add_argument("--time-limit", type=float, help="stop cleanly after this many seconds")
    parser.add_argument("--rollout", type=int, default=64, help="decisions per game slot and iteration")
    parser.add_argument("--apex-fraction", type=float, default=0.5, help="share of games against ApexBot")
    parser.add_argument("--mirror-fraction", type=float, default=0.5,
                        help="share of the other games where the learner plays every seat")
    parser.add_argument("--league-size", type=int, default=5)
    parser.add_argument("--snapshot-every", type=int, default=25)

    ppo = parser.add_argument_group("PPO")
    ppo.add_argument("--epochs", type=int, default=3)
    ppo.add_argument("--minibatch", type=int, default=4096)
    ppo.add_argument("--lr", type=float, default=1.5e-4)
    ppo.add_argument("--gamma", type=float, default=0.995, help="discount per own decision")
    ppo.add_argument("--lam", type=float, default=0.95)
    ppo.add_argument("--clip", type=float, default=0.2)
    ppo.add_argument("--target-kl", type=float, default=0.03, help="ends an iteration's updates early")
    ppo.add_argument("--critic-coef", type=float, default=0.5)
    ppo.add_argument("--belief-coef", type=float, default=0.25)
    ppo.add_argument("--value-coef", type=float, default=0.25, help="win probability head")
    ppo.add_argument("--entropy-coef", type=float, default=0.01, help="falls to a tenth over the run")
    ppo.add_argument("--kl-coef", type=float, default=0.1, help="pull towards the --init policy, fading to 0")
    ppo.add_argument("--kl-iters", type=int, help="iterations until the pull is gone (default half the run)")
    ppo.add_argument("--guide-iters", type=int, default=0,
                     help="iterations of oracle guiding, fading out (0 never shows the policy hidden cards)")

    check = parser.add_argument_group("paired evaluation")
    check.add_argument("--eval-every", type=int, default=20)
    check.add_argument("--eval-deals", type=int, default=500, help="deals, each played from every seat")
    add_env_args(parser)
    add_model_args(parser)
    add_run_args(parser)


def _apply_smoke(args: argparse.Namespace) -> None:
    args.iters, args.rollout, args.n_envs, args.threads = 2, 16, 32, 2
    args.minibatch, args.eval_every, args.eval_deals, args.snapshot_every = 128, 1, 4, 1
    args.hidden, args.blocks, args.act_hidden = 64, 1, 32
    args.guide_iters = 1


@dataclasses.dataclass
class Schedule:
    lr: float
    entropy: float
    kl: float
    guide_dropout: float

    @staticmethod
    def at(iteration: int, args: argparse.Namespace) -> "Schedule":
        progress = (iteration - 1) / max(1, args.iters)
        kl_iters = args.kl_iters if args.kl_iters is not None else max(1, args.iters // 2)
        return Schedule(
            lr=args.lr * (1.0 - 0.9 * progress), entropy=args.entropy_coef * (1.0 - 0.9 * progress),
            kl=args.kl_coef * max(0.0, 1.0 - (iteration - 1) / kl_iters) if kl_iters else 0.0,
            guide_dropout=min(1.0, (iteration - 1) / args.guide_iters) if args.guide_iters else 1.0)


def merge(rollouts: List[Rollout]) -> Rollout:
    if len(rollouts) == 1:
        return rollouts[0]
    fields: Dict[str, Any] = {}
    for field in dataclasses.fields(Rollout):
        values = [getattr(r, field.name) for r in rollouts]
        if field.name == "actions":
            fields["actions"] = ActionStore.join([(a.feats, a.offsets.diff()) for a in values])
        elif values[0] is None:
            fields[field.name] = None
        elif isinstance(values[0], Tensor):
            fields[field.name] = torch.cat(values)
        else:
            fields[field.name] = np.concatenate(values)
    return Rollout(**fields)


def update(model: DealSuphxNet, anchor: Optional[DealSuphxNet], optimizer: torch.optim.Optimizer, data: Rollout,
           finished_obs: Tensor, finished_winner: Tensor, plan: Schedule,
           args: argparse.Namespace) -> Dict[str, float]:
    # Dropout stays off, so an unchanged policy reproduces the stored log-probabilities.
    model.eval()
    usable = data.keep.nonzero().squeeze(1)
    if len(usable) < 2:
        raise RuntimeError("too few complete decisions to train on, raise --rollout")
    kept = data.advantage[usable]
    normal = (data.advantage - kept.mean()) / (kept.std() + 1e-8)
    batches = math.ceil(len(usable) / args.minibatch)
    # Outcome labels repeat within a game, so each decision trains the win odds once, not once per epoch.
    odds_rows = torch.randperm(len(finished_obs), device=usable.device).tensor_split(batches * args.epochs)
    sums: Dict[str, Tensor] = {}
    count = 0
    stopped = False
    for epoch in range(args.epochs):
        order = usable[torch.randperm(len(usable), device=usable.device)]
        epoch_kl = 0.0
        for i, rows in enumerate(order.tensor_split(batches)):
            acts, mask = data.actions.pad(rows)
            obs = data.obs[rows]
            out = model(obs, acts, mask, data.guide[rows] if data.guide is not None else None)
            logp = out.logits.log_softmax(-1).gather(1, data.chosen[rows, None]).squeeze(1)
            log_ratio = logp - data.logp[rows]
            ratio = log_ratio.exp()
            advantage = normal[rows]
            surrogate = -torch.min(ratio * advantage,
                                   ratio.clamp(1.0 - args.clip, 1.0 + args.clip) * advantage).mean()
            critic = (model.oracle_value(out.trunk, data.oracle[rows]) - data.target[rows]).square().mean()
            belief = belief_loss(out.belief_logits, data.belief[rows], data.belief_mask[rows])
            spread = entropy(out.logits).mean()
            loss = surrogate + args.critic_coef * critic + args.belief_coef * belief - plan.entropy * spread
            stats = {"policy_loss": surrogate, "critic_loss": critic, "belief_loss": belief, "entropy": spread}
            finished = odds_rows[epoch * batches + i]
            if len(finished):
                odds = winner_loss(model.win_logits(model.trunk(finished_obs[finished])), finished_winner[finished])
                loss = loss + args.value_coef * odds
                stats["win_loss"] = odds
            if anchor is not None and plan.kl > 0.0:
                with torch.no_grad():
                    reference = anchor(obs, acts, mask).logits
                pull = kl_divergence(reference, out.logits).mean()
                loss = loss + plan.kl * pull
                stats["anchor_kl"] = pull
            optimizer.zero_grad(set_to_none=True)
            loss.backward()
            norm = torch.nn.utils.clip_grad_norm_(model.parameters(), 0.5)
            if not torch.isfinite(norm):
                raise RuntimeError("the gradient is not finite, lower --lr")
            optimizer.step()
            with torch.no_grad():
                stats["approx_kl"] = (ratio - 1.0 - log_ratio).mean()
                stats["clip_fraction"] = ((ratio - 1.0).abs() > args.clip).float().mean()
            for key, item in stats.items():
                sums[key] = sums.get(key, 0.0) + item.detach()
            count += 1
            epoch_kl += float(stats["approx_kl"]) / batches
        if epoch_kl > args.target_kl:
            stopped = epoch + 1 < args.epochs
            break
    variance = data.target[usable].var()
    residual = (data.target - data.value)[usable].var()
    return {**{k: float(v) / count for k, v in sums.items()}, "epochs": epoch + 1, "stopped_early": stopped,
            "critic_explained": float(1.0 - residual / (variance + 1e-8))}


class Trainer:
    def __init__(self, args: argparse.Namespace):
        self.args = args
        self.device = pick_device(args.device)
        self.first_iteration = 1
        self.best_gain = -math.inf
        source = args.resume or args.init
        payload: Dict[str, Any] = {}
        if source:
            self.model, payload = load_checkpoint(source, self.device)
            resolve_table(args, payload["meta"], self.model.config.num_players)
        else:
            args.players, args.ruleset = args.players or 2, args.ruleset or "no_mercy"
            self.model = DealSuphxNet(ModelConfig(args.players, args.hidden, args.blocks, args.act_hidden,
                                                  args.dropout)).to(self.device)
        self.model.eval()
        self.anchor = copy.deepcopy(self.model).requires_grad_(False) if args.init else None
        self.optimizer = torch.optim.AdamW(self.model.parameters(), lr=args.lr, weight_decay=1e-4, eps=1e-5)
        if args.resume:
            self._restore(payload)
        self.meta = {"stage": "ppo", "ruleset": args.ruleset, "budget": args.budget, "profile": args.profile}
        self.log = RunLog(args.out / "ppo.jsonl")

        rng = np.random.default_rng(args.seed + self.first_iteration)
        self.league = League(args.league_size, args.players)
        self.league.add(self.model, "start")
        self.games = GameLog()
        self.odds = OutcomeQueue(self.games, args.players)
        apex_envs = round(args.n_envs * args.apex_fraction)
        self.pools: Dict[str, Collector] = {}
        # The seed moves with the iteration, so a resumed run does not replay its first deals.
        seed = args.seed + 1_000_003 * self.first_iteration
        for name, mode, size in (("apex", VS_APEX, apex_envs), ("self", SELF_PLAY, args.n_envs - apex_envs)):
            if size:
                env = SuphxVecEnv(size, args.ruleset, args.players, mode, seed=seed + mode, **self._env_args())
                self.pools[name] = Collector(env, mode, self.games, self.device, rng, self.league,
                                             args.mirror_fraction)
        self.arena = PairedArena(args.ruleset, args.players, args.n_envs, self.device, seed=args.seed,
                                 **self._env_args())

    def _env_args(self) -> Dict[str, Any]:
        args = self.args
        return {"threads": args.threads, "budget": args.budget, "profile": args.profile,
                "max_actions": args.max_actions, "lib_path": args.lib, "pin_memory": self.device.type == "cuda"}

    def _restore(self, payload: Dict[str, Any]) -> None:
        state = payload.get("training")
        if not state:
            raise ValueError("--resume needs a last.pt written by this command")
        self.optimizer.load_state_dict(state["optimizer"])
        self.first_iteration = state["iteration"] + 1
        self.best_gain = state["best_gain"]
        if state["anchor"] is not None:
            self.anchor = copy.deepcopy(self.model).requires_grad_(False)
            self.anchor.load_state_dict(state["anchor"])

    def save_last(self, iteration: int, metrics: Dict[str, Any]) -> None:
        save_checkpoint(self.args.out / "last.pt", self.model, {**self.meta, "iteration": iteration}, metrics, {
            "optimizer": self.optimizer.state_dict(), "iteration": iteration, "best_gain": self.best_gain,
            "anchor": self.anchor.state_dict() if self.anchor is not None else None})

    def evaluate(self, iteration: int, start: Optional[ArenaResult]) -> ArenaResult:
        result = self.arena.run(self.model, self.args.eval_deals, SELECTION_BLOCK)
        summary = result.summary()
        row = describe(summary)
        if start is not None:
            against = result.gain_over(start)
            row.update({"gain_over_start": against["mean"], "gain_over_start_ci95": against["ci95"]})
        if summary["gain"] > self.best_gain:
            self.best_gain = summary["gain"]
            row["best"] = True
            save_checkpoint(self.args.out / "best.pt", self.model, {**self.meta, "iteration": iteration}, summary)
        self.log.write("eval", iteration, row)
        self.save_last(iteration, summary)
        return result

    def train(self) -> None:
        args = self.args
        started = time.monotonic()
        start = self.evaluate(self.first_iteration - 1, None)
        for iteration in range(self.first_iteration, args.iters + 1):
            plan = Schedule.at(iteration, args)
            for group in self.optimizer.param_groups:
                group["lr"] = plan.lr
            began = time.monotonic()
            rollouts, row = [], {}
            for name, pool in self.pools.items():
                rollout, stats = pool.collect(self.model, args.rollout, args.gamma, args.lam, plan.guide_dropout)
                rollouts.append(rollout)
                self.odds.push(rollout)
                row.update({f"{name}_{k}": v for k, v in stats.items()})
            if "self" in self.pools:
                self.league.drop_retired(set(self.pools["self"].opponent.tolist()))
            data = merge(rollouts)
            collected = time.monotonic()
            row.update(update(self.model, self.anchor, self.optimizer, data, *self.odds.pop_finished(), plan, args))
            row.update({
                "decisions": len(data.chosen), "decisions_per_second": len(data.chosen) / (collected - began),
                "update_seconds": time.monotonic() - collected, "lr": plan.lr, "kl_coef": plan.kl,
                "guide_dropout": plan.guide_dropout, "league": self.league.report(),
                "actions_at_cap": sum(p.env.truncated for p in self.pools.values())})
            self.log.write("iter", iteration, row)
            if iteration % args.snapshot_every == 0:
                self.league.add(self.model, f"iter{iteration}")
            out_of_time = args.time_limit is not None and time.monotonic() - started > args.time_limit
            if iteration % args.eval_every == 0 or iteration == args.iters or out_of_time:
                self.evaluate(iteration, start)
            if out_of_time:
                print(f"time limit reached, continue with --resume {args.out / 'last.pt'}")
                break

    def close(self) -> None:
        for pool in self.pools.values():
            pool.env.close()
        self.arena.close()


def run(args: argparse.Namespace) -> Path:
    if args.smoke:
        _apply_smoke(args)
    if not 0.0 <= args.apex_fraction <= 1.0 or not 0.0 <= args.mirror_fraction <= 1.0:
        raise ValueError("--apex-fraction and --mirror-fraction must be between 0 and 1")
    if args.league_size < 2:
        raise ValueError("--league-size must be at least 2")
    seed_everything(args.seed)
    trainer = Trainer(args)
    try:
        trainer.train()
    finally:
        trainer.close()
    print(args.out / "best.pt")
    return args.out / "best.pt"
