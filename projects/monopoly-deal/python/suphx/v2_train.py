"""Distils searched `MDSX2`/`MDSX3` decisions into `DealSuphxNetV2`.

Stage 1 trains everything and keeps the best value, policy and joint checkpoints apart, because the win
odds overfit long before the policy does. Stage 2 reloads the best value checkpoint, freezes the trunk,
win odds and belief, and finishes the policy into `best_ship.pt`.
"""

from __future__ import annotations

import argparse
import math
import signal
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, Iterator, List, NamedTuple, Optional, Tuple

import numpy as np
import torch
import torch.nn.functional as F
from torch import Tensor

from . import v2_layout as v2
from .common import RunLog, add_model_args, add_run_args, autocast, pick_device, plain, seed_everything
from .metrics import calibration
from .model import MASKED
from .v2_dataset import BatchV2, ShardDataset, peak_ram_gb, write_synthetic
from .v2_model import DealSuphxNetV2, ModelConfigV2, OutputV2, load_checkpoint, save_checkpoint, warm_start


class Ablation(NamedTuple):
    soft: bool
    features: bool
    fusion: bool


ABLATIONS = {
    "value_only": Ablation(False, False, False),
    "soft_policy": Ablation(True, False, False),
    "features": Ablation(True, True, False),
    "full": Ablation(True, True, True),
}
TRAINER_SCHEMA_VERSION = 2
SELECT = {"best_value": "val_brier", "best_policy": "val_policy", "best_joint": "val_total"}
PLAN_ARGS = ("ablation", "batch_size", "buffer_mb", "epochs", "evals_per_epoch", "seed", "split_seed",
             "stage2_policy_epochs", "val_fraction", "lr", "stage2_lr", "weight_decay", "warmup", "eb_s2", "tau",
             "prior_mix", "unsearched_floor", "unsearched_weight", "root_weight", "policy_coef", "value_coef",
             "belief_coef", "aux_weight", "mask_spoiled_outcomes")


class Stopped(BaseException):
    """A stop signal arrived before training began, so there is nothing to save."""


class StopSignals:
    """Turns Ctrl-C, Ctrl-Break and SIGTERM into a flag, so training can save before it exits.

    While `loading` is set the first signal raises `Stopped` instead. Later signals are ignored, because
    whoever stops a run often sends several.
    """

    def __init__(self) -> None:
        self.received: Optional[str] = None
        self.loading = True
        self._old: Dict[int, Any] = {}

    def __bool__(self) -> bool:
        return self.received is not None

    def __enter__(self) -> "StopSignals":
        if threading.current_thread() is threading.main_thread():
            for name in ("SIGINT", "SIGTERM", "SIGBREAK"):
                if hasattr(signal, name):
                    number = getattr(signal, name)
                    self._old[number] = signal.signal(number, self._note)
        return self

    def __exit__(self, *_: Any) -> None:
        for number, handler in self._old.items():
            signal.signal(number, handler)

    def _note(self, number: int, _: Any) -> None:
        if self.received is None:
            self.received = signal.Signals(number).name
            if self.loading:
                raise Stopped


def add_target_args(parser: argparse.ArgumentParser) -> Any:
    group = parser.add_argument_group("targets")
    group.add_argument("--eb-s2", type=float, default=0.0025, help="prior variance of the gaps between moves")
    group.add_argument("--tau", type=float, default=0.02, help="softmax temperature over shrunk Q")
    group.add_argument("--prior-mix", type=float, default=0.05, help="share of the v1 prior in the soft target")
    group.add_argument("--unsearched-floor", type=float, default=0.0,
                       help="uniform probability mass distributed over unsearched legal moves in searched decisions")
    return group


def add_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--data", type=Path, nargs="+",
                        help="MDSX2 or MDSX3 shards, plain or .zst (synthetic with --smoke)")
    parser.add_argument("--out", type=Path, required=True, help="directory for checkpoints and train-v2.jsonl")
    parser.add_argument("--init", type=Path,
                        help="warm start from a v1/v2/v3 checkpoint, or an MDSW1, MDSW2 or MDSW3 file")
    parser.add_argument("--resume", action="store_true", help="continue from <out>/last.pt if it exists")
    parser.add_argument("--ablation", choices=tuple(ABLATIONS), default="full")
    parser.add_argument("--max-minutes", type=float, help="save and stop cleanly before this much time has passed")
    parser.add_argument("--save-every-minutes", type=float, default=5.0,
                        help="also save last.pt this often, for kills that cannot be caught (0: only at evaluations)")
    parser.add_argument("--max-samples", type=int)
    parser.add_argument("--cache", type=Path, help="where .zst shards are unpacked (default <out>/cache)")
    parser.add_argument("--buffer-mb", type=int, default=384, help="records per shuffle buffer; about 2 are alive")
    parser.add_argument("--val-fraction", type=float, default=0.1, help="share of games held out")
    parser.add_argument("--split-seed", type=int, default=0, help="keep this fixed across runs you compare")
    parser.add_argument("--epochs", type=int, default=6)
    parser.add_argument("--evals-per-epoch", type=int, default=2)
    parser.add_argument("--stage2-policy-epochs", type=int, default=0)
    parser.add_argument("--batch-size", type=int, default=4096)
    parser.add_argument("--lr", type=float, default=1e-3)
    parser.add_argument("--stage2-lr", type=float, default=5e-4)
    parser.add_argument("--weight-decay", type=float, default=0.02)
    parser.add_argument("--warmup", type=float, default=0.03, help="share of each stage spent warming up")
    add_target_args(parser)
    group = parser.add_argument_group("losses")
    group.add_argument("--unsearched-weight", type=float, default=0.25, help="policy weight of unsearched decisions")
    group.add_argument("--root-weight", type=float, default=0.6, help="search value against the game result")
    group.add_argument("--policy-coef", type=float, default=1.0)
    group.add_argument("--value-coef", type=float, default=1.0)
    group.add_argument("--belief-coef", type=float, default=0.25)
    group.add_argument("--aux-weight", type=float, default=0.15,
                       help="weight of the training-only auxiliary value head (0 disables)")
    group.add_argument("--mask-spoiled-outcomes", action=argparse.BooleanOptionalAction, default=True,
                       help="drop game-winner CE on rows at or before an explored ply")
    add_model_args(parser)
    add_run_args(parser)


def _apply_smoke(args: argparse.Namespace) -> None:
    args.epochs, args.stage2_policy_epochs, args.batch_size = 2, 1, 128
    args.hidden, args.blocks, args.act_hidden = 64, 1, 32
    args.max_samples = min(args.max_samples or 4000, 4000)
    if not args.data:
        args.data = [write_synthetic(args.out / "synthetic.mdsx2")]


def pool_sum(values: Tensor, twin: Tensor) -> Tensor:
    """Adds each twin group into the slot of its first action. Padding must hold zeros."""
    return torch.zeros_like(values).scatter_add(1, twin, values)


def pool_logits(logits: Tensor, twin: Tensor, mask: Tensor) -> Tensor:
    """Log-sum-exp of each twin group in the slot of its first action, `MASKED` elsewhere."""
    peak = torch.full_like(logits, MASKED).scatter_reduce(1, twin, logits.detach(), "amax")
    total = pool_sum((logits - peak.gather(1, twin)).exp() * mask, twin)
    used = total > 0
    return torch.where(used, peak + torch.where(used, total, 1.0).log(), MASKED)


class PolicyTarget(NamedTuple):
    """Per twin group. `soft` marks decisions with two or more searched groups, `pi` is `hard` elsewhere."""

    pi: Tensor
    hard: Tensor
    soft: Tensor
    q: Tensor
    searched: Tensor


def policy_target(batch: BatchV2, args: argparse.Namespace) -> PolicyTarget:
    worlds = pool_sum(batch.worlds, batch.twin)
    searched = worlds > 0
    soft = searched.sum(1) >= 2
    q = pool_sum(batch.worlds * batch.q, batch.twin) / worlds.clamp(min=1)
    variance = pool_sum(batch.worlds * batch.se.square(), batch.twin) / worlds.clamp(min=1)
    lead = q.masked_fill(~searched, -math.inf).amax(1, keepdim=True)
    lead = torch.where(soft[:, None], lead, 0.0)
    shrunk = lead + (q - lead) * args.eb_s2 / (args.eb_s2 + variance)
    pi = (shrunk / args.tau).masked_fill(~searched, MASKED).softmax(-1)
    prior = pool_sum(batch.prior, batch.twin) * searched
    pi = (1.0 - args.prior_mix) * pi + args.prior_mix * prior
    # With --prior-mix 1 nothing is left if the prior is 0 on every searched move.
    total = pi.sum(1, keepdim=True)
    uniform = searched / searched.sum(1, keepdim=True).clamp(min=1)
    pi = torch.where(total > 0, pi / torch.where(total > 0, total, 1.0), uniform)
    if args.unsearched_floor > 0.0:
        legal_group = pool_sum(batch.act_mask.float(), batch.twin) > 0
        unsearched = legal_group & ~searched
        unsearched_count = unsearched.sum(1, keepdim=True)
        unsearched_dist = unsearched / unsearched_count.clamp(min=1)
        pi = torch.where(unsearched_count > 0,
                         (1.0 - args.unsearched_floor) * pi + args.unsearched_floor * unsearched_dist, pi)
    hard = F.one_hot(batch.twin.gather(1, batch.chosen[:, None])[:, 0], pi.shape[1]).to(pi.dtype)
    return PolicyTarget(torch.where(soft[:, None], pi, hard), hard, soft, q, searched)


def policy_kl(pi: Tensor, pooled: Tensor) -> Tensor:
    """KL(pi || policy) per decision. For a single target move this is the cross-entropy."""
    return (torch.xlogy(pi, pi) - pi * F.log_softmax(pooled, -1)).sum(1)


def value_loss(win_logits: Tensor, batch: BatchV2, root_weight: float,
               mask_spoiled_outcomes: bool = True) -> Tuple[Tensor, Tensor]:
    """Sum and weight of the value loss. A random move spoils the result but not the search value."""
    logp = F.log_softmax(win_logits, -1)
    mass = batch.root.sum(1)
    has_root = mass > 1e-3
    spoiled = batch.spoiled_outcome if (mask_spoiled_outcomes and batch.spoiled_outcome is not None) else batch.explored
    has_result = (batch.winner >= 0) & ~spoiled
    root = -(batch.root / mass.clamp(min=1e-3)[:, None] * logp).sum(1)
    result = -logp.gather(1, batch.winner.clamp(min=0)[:, None])[:, 0]
    w_root, w_result = root_weight * has_root, (1.0 - root_weight) * has_result
    return (w_root * root + w_result * result).sum(), (w_root + w_result).sum()


def aux_loss(aux: Optional[Tensor], batch: BatchV2) -> Tuple[Tensor, Tensor]:
    """Sum and weight of the training-only auxiliary Huber losses (turns left and seat set swing)."""
    if (aux is None or batch.aux_turns_left is None or batch.aux_set_swing is None
            or batch.aux_set_swing_mask is None):
        zero = torch.zeros((), device=batch.obs.device)
        return zero, zero
    turns = F.huber_loss(aux[:, 0], batch.aux_turns_left, reduction="none")
    swing = F.huber_loss(aux[:, 1], batch.aux_set_swing, reduction="none")
    swing_mask = batch.aux_set_swing_mask.float()
    total = turns.sum() + (swing * swing_mask).sum()
    weight = torch.tensor(float(len(turns)), device=aux.device) + swing_mask.sum()
    return total, weight


def losses(out: OutputV2, batch: BatchV2, args: argparse.Namespace) -> Dict[str, Tuple[Tensor, Tensor]]:
    """Sum and weight of each loss, so batches can be averaged without bias."""
    pooled = pool_logits(out.logits, batch.twin, batch.act_mask)
    target = policy_target(batch, args)
    if ABLATIONS[args.ablation].soft:
        pi, weight = target.pi, torch.where(target.soft, 1.0, args.unsearched_weight)
    else:
        pi, weight = target.hard, torch.ones_like(target.pi[:, 0])
    belief = F.binary_cross_entropy_with_logits(out.belief_logits, batch.belief, reduction="none")
    return {
        "policy": ((policy_kl(pi, pooled) * weight).sum(), weight.sum()),
        "value": value_loss(out.win_logits, batch, args.root_weight, args.mask_spoiled_outcomes),
        "belief": ((belief * batch.belief_mask).sum(), batch.belief_mask.sum()),
        "aux": aux_loss(out.aux, batch),
    }


def _coefs(args: argparse.Namespace, stage: int) -> Dict[str, float]:
    if stage == 2:
        return {"policy": 1.0}
    coefs = {"policy": args.policy_coef, "value": args.value_coef, "belief": args.belief_coef}
    if args.aux_weight > 0.0:
        coefs["aux"] = args.aux_weight
    return coefs


def decision_scores(out: OutputV2, batch: BatchV2, args: argparse.Namespace) -> Dict[str, Tuple[Tensor, Tensor]]:
    """Value and weight of each policy metric per decision. The value is 0 wherever the weight is."""
    target = policy_target(batch, args)
    pooled = pool_logits(out.logits, batch.twin, batch.act_mask)
    pick = pooled.argmax(1, keepdim=True)
    soft = target.soft.float()
    best = target.q.masked_fill(~target.searched, -math.inf)
    rated = soft * target.searched.gather(1, pick)[:, 0]
    gap = best.amax(1) - target.q.gather(1, pick)[:, 0]
    same = pick == batch.twin.gather(1, batch.chosen[:, None])
    legal_group = pool_sum(batch.act_mask.float(), batch.twin) > 0
    contested = (legal_group.sum(1) >= 2).float()
    logp = F.log_softmax(pooled, -1)
    probs = torch.where(legal_group, logp.exp(), 0.0)
    entropy = (-(probs * torch.where(legal_group, logp, 0.0)).sum(1)).clamp(min=0.0)
    return {"policy_kl": (policy_kl(target.pi, pooled) * soft, soft),
            "top1": (same[:, 0].float(), torch.ones_like(soft)),
            "top1_search": ((pick[:, 0] == best.argmax(1)) * soft, soft),
            "regret": (torch.where(rated > 0, gap, 0.0), rated),
            "policy_entropy": (entropy * contested, contested)}


@torch.no_grad()
def validate(model: DealSuphxNetV2, data: ShardDataset, rows: np.ndarray, args: argparse.Namespace,
             device: torch.device, stopping: Callable[[], bool] = lambda: False) -> Optional[Dict[str, Any]]:
    """Soft-target metrics are reported for every ablation, so runs can be compared. None if told to stop."""
    model.eval()
    sums: Dict[str, List[Tensor]] = {}
    kept: List[List[np.ndarray]] = []

    def add(name: str, total: Tensor, weight: Tensor) -> None:
        pair = torch.stack([total.double(), weight.double()])
        sums[name] = sums[name] + pair if name in sums else pair

    for batch in data.plan(rows, args.batch_size).batches(device, stopping=stopping):
        if stopping():
            break
        # Full precision: bf16 logits tie often enough to inflate top-1 accuracy.
        out = model(batch.obs, batch.acts, batch.codes, batch.act_mask)
        for name, (total, weight) in losses(out, batch, args).items():
            add(name, total, weight)
        for name, (values, weights) in decision_scores(out, batch, args).items():
            add(name, values.sum(), weights.sum())
        kept.append([t.cpu().numpy() for t in (batch.index, out.win_logits.softmax(-1)[:, 0])])
    if stopping():
        return None
    row: Dict[str, Any] = {}
    for name, pair in sums.items():
        total, weight = pair.tolist()
        row[f"val_{name}"] = total / weight if weight else None
    row["val_total"] = sum(c * (row[f"val_{name}"] or 0.0) for name, c in _coefs(args, 1).items())
    index, prob = (np.concatenate(c) for c in zip(*kept))
    winner = data.relative_winner[index]
    decided = (winner >= 0) & ((data.flags[index] & v2.EXPLORED) == 0)
    report = calibration(prob[decided].astype(np.float64), (winner[decided] == 0).astype(np.float64),
                         data.game[index][decided])
    clean = (winner >= 0) & ~data.spoiled_outcome[index]
    clean_report = calibration(prob[clean].astype(np.float64), (winner[clean] == 0).astype(np.float64),
                               data.game[index][clean])
    row.update({"val_brier": report["brier"], "val_brier_clean": clean_report["brier"],
                "val_brier_base": report["base_rate_brier"], "val_ece": report["ece"],
                "calibration": report["bins"]})
    return row


class Trainer:
    def __init__(self, args: argparse.Namespace, data: ShardDataset, model: DealSuphxNetV2, meta: Dict[str, Any],
                 device: torch.device, started: float, stop: StopSignals):
        self.stop = stop
        self.args, self.data, self.model, self.meta = args, data, model, meta
        self.device, self.started = device, started
        self.train_rows, self.val_rows = data.split(args.val_fraction, args.split_seed)
        self.log = RunLog(args.out / "train-v2.jsonl")
        self.state: Dict[str, Any] = {"stage": 1, "epoch": 0, "batch": 0, "evaluated": False, "best": {}}
        self.val_seconds: Optional[float] = None
        self.steps = 0
        self.saved_at = time.monotonic()
        self.running: Dict[str, Tensor] = {}
        self.optimizer = self._optimizer()

    def _optimizer(self) -> torch.optim.Optimizer:
        lr = self.args.lr if self.state["stage"] == 1 else self.args.stage2_lr
        return torch.optim.AdamW([p for p in self.model.parameters() if p.requires_grad], lr=lr,
                                 weight_decay=self.args.weight_decay)

    def _epochs(self) -> int:
        return self.args.epochs if self.state["stage"] == 1 else self.args.stage2_policy_epochs

    def resume(self, payload: Dict[str, Any]) -> None:
        training = payload["training"]
        saved = dict(training["fingerprint"])
        if saved.get("trainer_schema_version") != TRAINER_SCHEMA_VERSION:
            raise ValueError(
                f"cannot resume: checkpoint trainer_schema_version={saved.get('trainer_schema_version')!r} "
                f"does not match current trainer_schema_version={TRAINER_SCHEMA_VERSION}; "
                "start a fresh run (optionally with --init) instead")
        saved.setdefault("obs_dim", self.model.config.obs_dim)
        now = self._fingerprint()
        keys = list(dict.fromkeys([*saved, *now]))
        changed = [k for k in keys if saved.get(k) != now.get(k) or (k in saved) != (k in now)]
        if changed:
            raise ValueError(f"cannot resume, these settings changed: {', '.join(changed)}")
        if self.model.config.obs_dim != self.data.obs_dim:
            raise ValueError(
                f"cannot resume: checkpoint obs_dim={self.model.config.obs_dim} != dataset obs_dim={self.data.obs_dim}")
        self.state = training["state"]
        if self.state["stage"] == 2:
            self.model.freeze_for_policy()
        self.optimizer = self._optimizer()
        self.optimizer.load_state_dict(training["optimizer"])
        torch.set_rng_state(training["rng"].cpu())
        if self.device.type == "cuda" and training["cuda_rng"] is not None:
            torch.cuda.set_rng_state(training["cuda_rng"].cpu(), self.device)

    def _fingerprint(self) -> Dict[str, Any]:
        settings = {name: getattr(self.args, name) for name in PLAN_ARGS}
        return plain({"trainer_schema_version": TRAINER_SCHEMA_VERSION, **settings, "obs_dim": self.data.obs_dim,
                      "samples": len(self.data), "record_bytes": self.data.bytes_of(), "shards": self.data.shard_ids})

    def _save(self, name: str, row: Dict[str, Any], training: bool = False) -> None:
        extra = None
        if training:
            cuda = torch.cuda.get_rng_state(self.device) if self.device.type == "cuda" else None
            extra = {"state": self.state, "fingerprint": self._fingerprint(), "optimizer": self.optimizer.state_dict(),
                     "rng": torch.get_rng_state(), "cuda_rng": cuda}
        where = {k: self.state[k] for k in ("stage", "epoch", "batch")}
        save_checkpoint(self.args.out / f"{name}.pt", self.model, {**self.meta, **where}, row, extra)
        if training:
            self.saved_at = time.monotonic()

    def _train_metrics(self) -> Dict[str, float]:
        """Mean losses since the last evaluation. Fails if one is not finite, so call it before saving."""
        row = {name: (pair[0] / pair[1].clamp(min=1e-9)).item() for name, pair in self.running.items()}
        if not all(math.isfinite(v) for v in row.values()):
            raise RuntimeError("the loss is not finite, lower --lr")
        return row

    def _out_of_time(self, needed: float = 0.0) -> bool:
        limit = self.args.max_minutes
        return limit is not None and time.monotonic() - self.started + needed > 60.0 * limit - 5.0

    def _save_due(self) -> bool:
        every = self.args.save_every_minutes
        return every > 0 and time.monotonic() - self.saved_at >= 60.0 * every

    def _evaluate(self) -> bool:
        """Returns false if a stop signal cut it short. The evaluation then runs again after a resume."""
        begun = time.monotonic()
        row = self._train_metrics()
        scores = validate(self.model, self.data, self.val_rows, self.args, self.device, lambda: bool(self.stop))
        if scores is None:
            return False
        self.running = {}
        row.update(scores)
        self.val_seconds = time.monotonic() - begun
        self.state["evaluated"] = True
        stage, best = self.state["stage"], self.state["best"]
        for name, key in (SELECT if stage == 1 else {"best_ship": "val_policy"}).items():
            if row[key] is not None and row[key] < best.get(name, math.inf):
                best[name] = row[key]
                self._save(name, row)
        self._save("last", row, training=True)
        self.log.write(f"stage{stage}", self.state["batch"], {
            "epoch": self.state["epoch"], **row, "val_seconds": round(self.val_seconds, 1),
            "peak_ram_gb": peak_ram_gb()})
        return True

    def _step(self, batch: BatchV2, progress: float) -> None:
        stage, args = self.state["stage"], self.args
        lr = args.lr if stage == 1 else args.stage2_lr
        warm = min(1.0, (progress + 1e-3) / max(args.warmup, 1e-3))
        for group in self.optimizer.param_groups:
            group["lr"] = lr * min(warm, 0.02 + 0.49 * (1.0 + math.cos(math.pi * progress)))
        with autocast(self.device):
            out = self.model(batch.obs, batch.acts, batch.codes, batch.act_mask)
        parts = losses(out, batch, args)
        coefs = _coefs(args, stage)
        loss = sum(c * parts[name][0] / parts[name][1].clamp(min=1e-9) for name, c in coefs.items())
        self.optimizer.zero_grad(set_to_none=True)
        loss.backward()
        torch.nn.utils.clip_grad_norm_(self.optimizer.param_groups[0]["params"], 1.0)
        self.optimizer.step()
        self.steps += 1
        for name in coefs:
            pair = torch.stack([t.detach() for t in parts[name]])
            self.running[f"train_{name}"] = self.running.get(f"train_{name}", 0.0) + pair

    def _pause(self) -> bool:
        self._save("last", self._train_metrics(), training=True)
        reason = self.stop.received or "time limit"
        self.log.write("paused", self.state["batch"], {**{k: self.state[k] for k in ("stage", "epoch")},
                                                       "reason": reason, "peak_ram_gb": peak_ram_gb()})
        print(f"paused ({reason}), run the same command with --resume to continue", flush=True)
        return False

    def _run_epoch(self) -> bool:
        """Returns false if time ran out or a stop signal came first."""
        state, args = self.state, self.args
        plan = self.data.plan(self.train_rows, args.batch_size, (args.seed, state["stage"], state["epoch"]))
        marks = {math.ceil(len(plan) * k / args.evals_per_epoch) for k in range(1, args.evals_per_epoch + 1)}
        if state["epoch"] == 0:
            marks.add(0)
        batches: Iterator[BatchV2] = plan.batches(self.device, state["batch"], lambda: bool(self.stop))
        begun, first = time.monotonic(), self.steps
        try:
            while True:
                if state["batch"] in marks and not state["evaluated"]:
                    per_step = (time.monotonic() - begun) / max(1, self.steps - first)
                    guess = per_step * len(self.val_rows) / args.batch_size
                    if self.steps and self._out_of_time(1.2 * (self.val_seconds or guess)):
                        return self._pause()
                    if not self._evaluate():
                        return self._pause()
                    self.model.train()
                if state["batch"] == len(plan):
                    return True
                if self.stop or self._out_of_time():
                    return self._pause()
                batch = next(batches, None)
                if batch is None:
                    return self._pause()
                self._step(batch, (state["epoch"] + state["batch"] / len(plan)) / self._epochs())
                state["batch"] += 1
                state["evaluated"] = False
                if self._save_due():
                    self._save("last", self._train_metrics(), training=True)
        finally:
            batches.close()

    def run(self) -> bool:
        while True:
            if self.state["epoch"] == 0 and self._epochs() == 0 and self.state["stage"] == 1:
                if not self._evaluate():
                    return self._pause()
            while self.state["epoch"] < self._epochs():
                self.model.train()
                if not self._run_epoch():
                    return False
                self.state.update(epoch=self.state["epoch"] + 1, batch=0, evaluated=False)
            if self.state["stage"] == 2 or not self.args.stage2_policy_epochs:
                self._save("last", {}, training=True)
                self.log.write("done", self.steps, dict(self.state["best"]))
                return True
            self._start_stage2()

    def _start_stage2(self) -> None:
        model, payload = load_checkpoint(self.args.out / "best_value.pt", self.device)
        self.model.load_state_dict(model.state_dict())
        self.model.freeze_for_policy()
        self.state.update(stage=2, epoch=0, batch=0, evaluated=False)
        self.optimizer = self._optimizer()
        print(f"stage 2 starts from epoch {payload['meta']['epoch']} batch {payload['meta']['batch']} of stage 1")


def _check_args(args: argparse.Namespace) -> None:
    if not args.data:
        raise ValueError("--data is required (or use --smoke)")
    for name, low, high in (("val_fraction", 0.0, 1.0), ("root_weight", 0.0, 1.0), ("prior_mix", 0.0, 1.0),
                            ("unsearched_floor", 0.0, 1.0)):
        if not low <= getattr(args, name) <= high:
            raise ValueError(f"--{name.replace('_', '-')} must be between {low:g} and {high:g}")
    for name in ("eb_s2", "tau", "batch_size", "buffer_mb", "evals_per_epoch"):
        if getattr(args, name) <= 0:
            raise ValueError(f"--{name.replace('_', '-')} must be above 0")
    if args.save_every_minutes < 0:
        raise ValueError("--save-every-minutes must not be negative")
    if args.aux_weight < 0:
        raise ValueError("--aux-weight must not be negative")


def _build(args: argparse.Namespace, data: ShardDataset) -> DealSuphxNetV2:
    ablation = ABLATIONS[args.ablation]
    if not args.init:
        return DealSuphxNetV2(ModelConfigV2(data.num_players, args.hidden, args.blocks, args.act_hidden, args.dropout,
                                            obs_dim=data.obs_dim, features=ablation.features, fusion=ablation.fusion))
    model, meta = warm_start(args.init, ablation.features, ablation.fusion, args.dropout, obs_dim=data.obs_dim)
    if model.config.num_players != data.num_players or meta.get("ruleset") not in (None, data.ruleset):
        raise ValueError(f"{args.init} was trained for another table than this dataset")
    return model


def run(args: argparse.Namespace) -> Path:
    with StopSignals() as stop:
        try:
            return _run(args, stop)
        except Stopped:
            print(f"stopped ({stop.received}) before training, nothing to save", flush=True)
            return args.out / "last.pt"


def _run(args: argparse.Namespace, stop: StopSignals) -> Path:
    started = time.monotonic()
    if args.smoke:
        _apply_smoke(args)
    _check_args(args)
    last = args.out / "last.pt"
    if last.exists() and not args.resume and not args.smoke:
        raise ValueError(f"{last} exists, pass --resume to continue it or choose another --out")
    seed_everything(args.seed)
    device = pick_device(args.device)
    data = ShardDataset.open(args.data, args.cache or args.out / "cache", args.max_samples, args.buffer_mb)
    payload = None
    if args.resume and last.exists():
        model, payload = load_checkpoint(last, device)
    else:
        model = _build(args, data).to(device)
    searched = (data.flags & v2.SEARCHED) != 0
    meta = {"ruleset": data.ruleset, "ablation": args.ablation, "data": [p.name for p in args.data],
            "samples": len(data), "val_fraction": args.val_fraction, "split_seed": args.split_seed,
            "init": args.init.name if args.init else None}
    trainer = Trainer(args, data, model, meta, device, started, stop)
    if payload:
        trainer.resume(payload)
    print(f"{len(data):,} decisions of {data.num_players}-player {data.ruleset}, {searched.mean():.0%} searched, "
          f"{data.bytes_of() / 2**30:.2f} GiB, {len(trainer.val_rows):,} held out, "
          f"{sum(p.numel() for p in model.parameters()):,} parameters on {device}")
    stop.loading = False
    if not trainer.run():
        return last
    ship = args.out / ("best_ship.pt" if args.stage2_policy_epochs else "best_joint.pt")
    print(ship if ship.exists() else last)
    return ship
