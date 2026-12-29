"""Distils searched `MDSX2`/`MDSX3` decisions into `DealSuphxNetV2`.

Stage 1 trains everything and keeps the best value, policy and joint checkpoints apart, because the win
odds overfit long before the policy does. Stage 2 reloads the best value checkpoint, freezes the trunk,
win odds and belief, and competes with the Stage 1 joint checkpoint for `best_ship.pt`.
"""

from __future__ import annotations

import argparse
import hashlib
import math
import shutil
import signal
import threading
import time
import warnings
from pathlib import Path
from typing import Any, Callable, Dict, Iterator, List, NamedTuple, Optional, Tuple

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
from torch import Tensor

from . import v2_layout as v2
from .common import RunLog, add_model_args, add_run_args, autocast, pick_device, plain, seed_everything
from .metrics import calibration
from .model import MASKED
from .v2_dataset import BatchV2, ShardDataset, peak_ram_gb, write_synthetic
from .v2_model import (
    DealSuphxNetV2,
    ModelConfigV2,
    OutputV2,
    load_checkpoint,
    save_checkpoint,
    unwrap_model,
    warm_start,
)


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
TRAINER_SCHEMA_VERSION = 4
GAME_LENGTH_WEIGHTS = ("none", "inv_sqrt")
PLAN_ARGS = ("ablation", "batch_size", "buffer_mb", "epochs", "evals_per_epoch", "seed", "split_seed",
             "stage2_policy_epochs", "val_fraction", "lr", "stage2_lr", "weight_decay", "warmup", "eb_s2", "tau",
             "tau_start", "tau_end", "adv_weight_scale", "prior_mix", "unsearched_floor", "unsearched_weight",
             "root_weight", "policy_coef", "value_coef", "belief_coef", "aux_weight", "mask_spoiled_outcomes",
             "ema_decay", "game_length_weight", "value_dropout", "value_weight_decay", "value_lr_scale",
             "value_label_smoothing", "td_lambda", "distill_alpha", "distill_temp")


COMPOSITE_WEIGHTS = {"brier_clean": 1.0, "policy_kl": 0.002, "regret_pp": 0.001, "ece_clean": 0.02}
POLICY_TEMPERATURES = (1.0, 0.5, 2.0, 4.0, 8.0)


def composite(brier_clean: Optional[float], policy_kl: Optional[float], regret_pp: Optional[float],
              ece_clean: Optional[float]) -> Optional[float]:
    """Lower is better. Missing validation evidence cannot win by dropping a penalty."""
    values = (brier_clean, policy_kl, regret_pp, ece_clean)
    if any(v is None or not math.isfinite(v) for v in values):
        return None
    return sum(w * v for w, v in zip(COMPOSITE_WEIGHTS.values(), values))


def policy_temperature(kl: Dict[float, Optional[float]]) -> Optional[float]:
    """Temperature giving the smallest searched KL. Values above one suggest softening."""
    return min((t for t, v in kl.items() if v is not None and math.isfinite(v)), key=kl.get, default=None)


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
    parser.add_argument("--paired-protocol", type=Path, help="verify the paired-scale data and settings before training")
    parser.add_argument("--select-metric", choices=("val_brier_clean", "composite"), default="val_brier_clean",
                        help="composite also ranks all validation checkpoints for best_ship.pt")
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
    parser.add_argument("--tau-start", type=float, default=None,
                        help="initial temperature for Stage 1 cosine annealing (requires --tau-end)")
    parser.add_argument("--tau-end", type=float, default=None,
                        help="final temperature for Stage 1 cosine annealing, Stage 2, and validation")
    parser.add_argument("--adv-weight-scale", type=float, default=0.0,
                        help="Q-spread scale for policy loss weighting on searched rows (0 disables)")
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
    group.add_argument("--game-length-weight", choices=GAME_LENGTH_WEIGHTS, default="none",
                       help="per-row game-length reweighting across policy, value, belief, and aux losses")
    group.add_argument("--value-dropout", type=float, default=0.0,
                       help="dropout probability inside value_head hidden layer (0 disables)")
    group.add_argument("--value-weight-decay", type=float, default=None,
                       help="AdamW weight decay for value_head (default: inherit --weight-decay)")
    group.add_argument("--value-lr-scale", type=float, default=1.0,
                       help="learning-rate multiplier for the dedicated value_head param group")
    group.add_argument("--value-label-smoothing", type=float, default=0.0,
                       help="label smoothing epsilon in [0, 0.5) for game-outcome value targets")
    group.add_argument("--td-lambda", type=float, default=1.0,
                       help="seat-rotated TD(lambda) parameter in [0, 1] (1.0 = exact game outcome)")
    gen3 = parser.add_argument_group("ema and distillation")
    gen3.add_argument("--ema-decay", type=float, default=0.0,
                      help="EMA shadow weight decay in [0, 1) (0 disables)")
    gen3.add_argument("--teacher-ckpt", type=Path, default=None,
                      help="optional frozen DealSuphxNetV2 teacher checkpoint for distillation")
    gen3.add_argument("--allow-mismatched-teacher-split", action="store_true",
                      help="allow distillation even if the teacher may have trained on validation games")
    gen3.add_argument("--distill-alpha", type=float, default=0.6,
                      help="blend weight on teacher targets in [0, 1] when --teacher-ckpt is set")
    gen3.add_argument("--distill-temp", type=float, default=1.5,
                      help="temperature for teacher policy KL distillation")
    gen3.add_argument("--compile", action="store_true",
                      help="wrap training model with torch.compile on CUDA (falls back cleanly if unavailable)")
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


def maybe_compile(model: nn.Module, enabled: bool, device: torch.device) -> Any:
    """Wraps `model` with `torch.compile` on CUDA when requested, falling back cleanly on failure."""
    if not enabled:
        return model
    if device.type != "cuda":
        print("warning: --compile requires CUDA; running eager mode", flush=True)
        return model
    try:
        return torch.compile(model)
    except Exception as exc:
        print(f"warning: torch.compile failed ({exc}); falling back to eager mode", flush=True)
        return model


def _split_meta(data: ShardDataset, rows: np.ndarray, args: argparse.Namespace) -> Dict[str, Any]:
    """Hash sorted, distinct game IDs as little-endian uint32, independent of shard order."""
    games = np.unique(data.game[rows]).astype("<u4", copy=False)
    return {"split_seed": args.split_seed, "val_fraction": args.val_fraction,
            "val_games_sha256": hashlib.sha256(games).hexdigest()}


def load_teacher(path: Path, data: ShardDataset, device: torch.device, *,
                 student_split: Optional[Dict[str, Any]] = None,
                 allow_mismatched_teacher_split: bool = False) -> DealSuphxNetV2:
    """Loads a frozen teacher and checks table, observation and holdout compatibility."""
    teacher, payload = load_checkpoint(path, device)
    meta = payload.get("meta", {})
    if teacher.config.obs_dim != data.obs_dim:
        raise ValueError(
            f"teacher {path} has obs_dim={teacher.config.obs_dim}, does not match dataset obs_dim={data.obs_dim}")
    if teacher.config.num_players != data.num_players or meta.get("ruleset") not in (None, data.ruleset):
        raise ValueError(
            f"teacher {path} ({meta.get('ruleset')}, {teacher.config.num_players}p) does not match "
            f"dataset ({data.ruleset}, {data.num_players}p)")
    if not student_split:
        warnings.warn(f"no student split supplied for teacher {path}, cannot verify validation games", stacklevel=2)
    else:
        changed = [key for key, value in student_split.items() if key in meta and meta[key] != value]
        if changed:
            message = f"teacher {path} validation split mismatch: {', '.join(changed)}"
            if not allow_mismatched_teacher_split:
                raise ValueError(f"{message}. Pass --allow-mismatched-teacher-split to override")
            warnings.warn(f"{message}. Teacher may have trained on validation games", stacklevel=2)
        missing = [key for key in student_split if key not in meta]
        if missing:
            warnings.warn(f"legacy teacher {path} lacks split metadata ({', '.join(missing)}), "
                          "cannot fully verify validation games", stacklevel=2)
    teacher.eval()
    teacher.requires_grad_(False)
    return teacher


def current_tau(args: argparse.Namespace, stage: int = 1, progress: float = 0.0) -> float:
    """Returns active softmax temperature (cosine-annealed across Stage 1 when --tau-start/--tau-end are set)."""
    tau_start = getattr(args, "tau_start", None)
    tau_end = getattr(args, "tau_end", None)
    if tau_start is None or tau_end is None:
        return float(args.tau)
    if stage != 1:
        return float(tau_end)
    p = min(max(float(progress), 0.0), 1.0)
    return float(tau_end + 0.5 * (tau_start - tau_end) * (1.0 + math.cos(math.pi * p)))


def game_length_weights(
    batch: BatchV2,
    mode: str = "none",
    mean_game_len: Optional[float] = None,
    norm: Optional[float] = None,
) -> Tensor:
    """Per-row weights for `none` or `inv_sqrt` game-length reweighting, normalized near mean 1.0."""
    if mode == "none" or batch.game_len is None:
        return torch.ones(len(batch.obs), device=batch.obs.device, dtype=torch.float32)
    g_len = batch.game_len.float().clamp(min=1.0)
    mean_len = float(g_len.mean().item()) if mean_game_len is None else float(mean_game_len)
    raw = torch.clamp((mean_len / g_len).sqrt(), 0.35, 2.0)
    denom = float(raw.mean().clamp(min=1e-9).item()) if norm is None else max(float(norm), 1e-9)
    return raw / denom


def teacher_policy_kl(student_logits: Tensor, teacher_logits: Tensor, act_mask: Tensor, temp: float) -> Tensor:
    """Masked KL(softmax(logits_T / T) || log_softmax(logits_S / T)) * T^2 per row, NaN-free for 1 legal move."""
    s_scaled = (student_logits.float() / temp).masked_fill(~act_mask, MASKED)
    t_scaled = (teacher_logits.detach().float() / temp).masked_fill(~act_mask, MASKED)
    log_p_s = F.log_softmax(s_scaled, dim=-1)
    log_p_t = F.log_softmax(t_scaled, dim=-1)
    p_t = torch.where(act_mask, log_p_t.exp(), torch.zeros_like(log_p_t))
    diff = torch.where(act_mask, log_p_t - log_p_s, torch.zeros_like(log_p_s))
    return (p_t * diff).sum(dim=-1).clamp(min=0.0) * (temp * temp)


class PolicyTarget(NamedTuple):
    """Per twin group. `soft` marks decisions with two or more searched groups, `pi` is `hard` elsewhere."""

    pi: Tensor
    hard: Tensor
    soft: Tensor
    q: Tensor
    searched: Tensor
    spread: Optional[Tensor] = None


def policy_target(batch: BatchV2, args: argparse.Namespace, tau: Optional[float] = None) -> PolicyTarget:
    use_tau = float(args.tau if tau is None else tau)
    worlds = pool_sum(batch.worlds, batch.twin)
    searched = worlds > 0
    soft = searched.sum(1) >= 2
    q = pool_sum(batch.worlds * batch.q, batch.twin) / worlds.clamp(min=1)
    variance = pool_sum(batch.worlds * batch.se.square(), batch.twin) / worlds.clamp(min=1)
    lead = q.masked_fill(~searched, -math.inf).amax(1, keepdim=True)
    lead = torch.where(soft[:, None], lead, 0.0)
    shrunk = lead + (q - lead) * args.eb_s2 / (args.eb_s2 + variance)
    hi = torch.where(soft, shrunk.masked_fill(~searched, -math.inf).amax(1), torch.zeros_like(lead[:, 0]))
    lo = torch.where(soft, shrunk.masked_fill(~searched, math.inf).amin(1), torch.zeros_like(lead[:, 0]))
    spread = (hi - lo).clamp(min=0.0)
    pi = (shrunk / use_tau).masked_fill(~searched, MASKED).softmax(-1)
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
    return PolicyTarget(torch.where(soft[:, None], pi, hard), hard, soft, q, searched, spread)


def policy_kl(pi: Tensor, pooled: Tensor) -> Tensor:
    """KL(pi || policy) per decision. For a single target move this is the cross-entropy."""
    return (torch.xlogy(pi, pi) - pi * F.log_softmax(pooled, -1)).sum(1)


def value_loss(
    win_logits: Tensor,
    batch: BatchV2,
    root_weight: float,
    mask_spoiled_outcomes: bool = True,
    label_smoothing: float = 0.0,
    row_weight: Optional[Tensor] = None,
) -> Tuple[Tensor, Tensor]:
    """Sum and weight of the value loss. A random move spoils the result but not the search value."""
    logp = F.log_softmax(win_logits, -1)
    num_players = win_logits.shape[-1]
    mass = batch.root.sum(1)
    has_root = mass > 1e-3
    root = -(batch.root / mass.clamp(min=1e-3)[:, None] * logp).sum(1)
    if batch.td_target is not None and batch.td_valid is not None:
        has_result = batch.td_valid
        td_t = batch.td_target.to(logp.dtype)
        td_t = td_t / td_t.sum(1, keepdim=True).clamp(min=1e-6)
        if label_smoothing > 0.0:
            td_t = (1.0 - label_smoothing) * td_t + (label_smoothing / num_players)
        result = -(td_t * logp).sum(1)
    else:
        spoiled = (batch.spoiled_outcome if (mask_spoiled_outcomes and batch.spoiled_outcome is not None)
                   else batch.explored)
        has_result = (batch.winner >= 0) & ~spoiled
        if label_smoothing > 0.0:
            one_hot = F.one_hot(batch.winner.clamp(min=0), num_players).to(logp.dtype)
            smooth = (1.0 - label_smoothing) * one_hot + (label_smoothing / num_players)
            result = -(smooth * logp).sum(1)
        else:
            result = -logp.gather(1, batch.winner.clamp(min=0)[:, None])[:, 0]
    w_root, w_result = root_weight * has_root, (1.0 - root_weight) * has_result
    if row_weight is not None:
        w_root = w_root * row_weight
        w_result = w_result * row_weight
    return (w_root * root + w_result * result).sum(), (w_root + w_result).sum()


def aux_loss(aux: Optional[Tensor], batch: BatchV2, row_weight: Optional[Tensor] = None) -> Tuple[Tensor, Tensor]:
    """Sum and weight of the training-only auxiliary Huber losses (turns left and seat set swing)."""
    if (aux is None or batch.aux_turns_left is None or batch.aux_set_swing is None
            or batch.aux_set_swing_mask is None):
        zero = torch.zeros((), device=batch.obs.device)
        return zero, zero
    turns = F.huber_loss(aux[:, 0], batch.aux_turns_left, reduction="none")
    swing = F.huber_loss(aux[:, 1], batch.aux_set_swing, reduction="none")
    swing_mask = batch.aux_set_swing_mask.float()
    if row_weight is not None:
        total = (turns * row_weight).sum() + (swing * swing_mask * row_weight).sum()
        weight = row_weight.sum() + (swing_mask * row_weight).sum()
    else:
        total = turns.sum() + (swing * swing_mask).sum()
        weight = torch.tensor(float(len(turns)), device=aux.device) + swing_mask.sum()
    return total, weight


def losses(
    out: OutputV2,
    batch: BatchV2,
    args: argparse.Namespace,
    *,
    tau: Optional[float] = None,
    mean_game_len: Optional[float] = None,
    game_len_norm: Optional[float] = None,
    teacher_out: Optional[OutputV2] = None,
) -> Dict[str, Tuple[Tensor, Tensor]]:
    """Sum and weight of each loss, so batches can be averaged without bias."""
    row_w = game_length_weights(batch, getattr(args, "game_length_weight", "none"), mean_game_len, game_len_norm)
    pooled = pool_logits(out.logits, batch.twin, batch.act_mask)
    target = policy_target(batch, args, tau=tau)
    if ABLATIONS[args.ablation].soft:
        pi, weight = target.pi, torch.where(target.soft, 1.0, args.unsearched_weight)
        adv_scale = float(getattr(args, "adv_weight_scale", 0.0))
        if adv_scale > 0.0 and target.spread is not None:
            adv_w = torch.clamp(0.35 + target.spread / adv_scale, 0.35, 3.0)
            weight = torch.where(target.soft, weight * adv_w, weight)
    else:
        pi, weight = target.hard, torch.ones_like(target.pi[:, 0])
    weight = weight * row_w
    search_kl = policy_kl(pi, pooled)

    alpha = float(getattr(args, "distill_alpha", 0.0)) if teacher_out is not None else 0.0
    distill_temp = float(getattr(args, "distill_temp", 1.5))

    if teacher_out is not None and alpha > 0.0:
        kd_policy = teacher_policy_kl(out.logits, teacher_out.logits, batch.act_mask, distill_temp)
        pol_sum = ((1.0 - alpha) * weight * search_kl + alpha * row_w * kd_policy).sum()
        pol_w = ((1.0 - alpha) * weight + alpha * row_w).sum()
        policy_pair = (pol_sum, pol_w)
    else:
        policy_pair = ((search_kl * weight).sum(), weight.sum())

    val_ls = float(getattr(args, "value_label_smoothing", 0.0))
    val_gt_sum, val_gt_w = value_loss(
        out.win_logits, batch, args.root_weight, args.mask_spoiled_outcomes,
        label_smoothing=val_ls, row_weight=row_w)
    if teacher_out is not None and alpha > 0.0:
        p_val_t = F.softmax(teacher_out.win_logits.detach().float(), dim=-1)
        kd_val = -(p_val_t * F.log_softmax(out.win_logits.float(), dim=-1)).sum(dim=-1)
        value_pair = (
            (1.0 - alpha) * val_gt_sum + alpha * (kd_val * row_w).sum(),
            (1.0 - alpha) * val_gt_w + alpha * row_w.sum(),
        )
    else:
        value_pair = (val_gt_sum, val_gt_w)

    belief_gt = F.binary_cross_entropy_with_logits(out.belief_logits, batch.belief, reduction="none")
    if teacher_out is not None and alpha > 0.0:
        belief_kd = F.binary_cross_entropy_with_logits(
            out.belief_logits, torch.sigmoid(teacher_out.belief_logits.detach().float()), reduction="none")
        belief = (1.0 - alpha) * belief_gt + alpha * belief_kd
    else:
        belief = belief_gt
    bel_mask = batch.belief_mask * row_w[:, None]

    return {
        "policy": policy_pair,
        "value": value_pair,
        "belief": ((belief * bel_mask).sum(), bel_mask.sum()),
        "aux": aux_loss(out.aux, batch, row_weight=row_w),
    }


def _coefs(args: argparse.Namespace, stage: int) -> Dict[str, float]:
    if stage == 2:
        return {"policy": 1.0}
    coefs = {"policy": args.policy_coef, "value": args.value_coef, "belief": args.belief_coef}
    if args.aux_weight > 0.0:
        coefs["aux"] = args.aux_weight
    return coefs


def decision_scores(out: OutputV2, batch: BatchV2, args: argparse.Namespace,
                    tau: Optional[float] = None) -> Dict[str, Tuple[Tensor, Tensor]]:
    """Value and weight of each policy metric per decision. The value is 0 wherever the weight is."""
    target = policy_target(batch, args, tau=tau)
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
    top = pooled.topk(min(2, pooled.shape[1]), dim=1).values
    margin = (top[:, 0] - top[:, -1]) * contested
    grid = {f"temp_{t}": (policy_kl(target.pi, pooled / t) * soft, soft) for t in POLICY_TEMPERATURES}
    return {**grid, "logit_margin": (margin, contested), "policy_kl": grid["temp_1.0"],
            "top1": (same[:, 0].float(), torch.ones_like(soft)),
            "top1_search": ((pick[:, 0] == best.argmax(1)) * soft, soft),
            "regret": (torch.where(rated > 0, gap, 0.0), rated),
            "policy_entropy": (entropy * contested, contested)}


@torch.no_grad()
def validate(model: DealSuphxNetV2, data: ShardDataset, rows: np.ndarray, args: argparse.Namespace,
             device: torch.device, stopping: Callable[[], bool] = lambda: False) -> Optional[Dict[str, Any]]:
    """Soft-target metrics are reported for every ablation, so runs can be compared. None if told to stop."""
    raw = unwrap_model(model)
    raw.eval()
    val_tau = current_tau(args, stage=2)
    sums: Dict[str, Tensor] = {}
    kept: List[List[np.ndarray]] = []

    def add(name: str, total: Tensor, weight: Tensor) -> None:
        pair = torch.stack([total.double(), weight.double()])
        sums[name] = sums[name] + pair if name in sums else pair

    for batch in data.plan(rows, args.batch_size).batches(device, stopping=stopping):
        if stopping():
            break
        # Full precision: bf16 logits tie often enough to inflate top-1 accuracy.
        out = raw(batch.obs, batch.acts, batch.codes, batch.act_mask)
        for name, (total, weight) in losses(
            out, batch, args, tau=val_tau,
            mean_game_len=data.mean_game_len, game_len_norm=data.inv_sqrt_weight_mean,
        ).items():
            add(name, total, weight)
        for name, (values, weights) in decision_scores(out, batch, args, tau=val_tau).items():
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
    games = data.game[index]
    wins = (winner == 0).astype(np.float64)
    prob = prob.astype(np.float64)
    clean = decided & ~data.spoiled_outcome[index]
    fully_clean = clean & ~np.isin(games, data.explored_games)
    report = calibration(prob[decided], wins[decided], games[decided])
    clean_report = calibration(prob[clean], wins[clean], games[clean])
    fully_clean_brier = float(np.mean((prob[fully_clean] - wins[fully_clean]) ** 2)) if fully_clean.any() else None
    row.update({"val_brier": report["brier"], "val_brier_clean": clean_report["brier"],
                "val_brier_fully_clean": fully_clean_brier, "val_ece_clean": clean_report["ece"],
                "val_clean_rows": clean_report["decisions"], "val_fully_clean_rows": int(fully_clean.sum()),
                "val_brier_base": report["base_rate_brier"], "val_ece": report["ece"],
                "calibration": report["bins"]})
    row["val_policy_temperature"] = policy_temperature({t: row.pop(f"val_temp_{t}") for t in POLICY_TEMPERATURES})
    regret = row["val_regret"]
    row["val_composite"] = composite(row["val_brier_clean"], row["val_policy_kl"],
                                     None if regret is None else 100 * regret, row["val_ece_clean"])
    return row


def _teacher_id(path: Optional[Path]) -> Optional[List[Any]]:
    if path is None:
        return None
    with open(path, "rb") as handle:
        digest = hashlib.file_digest(handle, "sha256").hexdigest()[:16]
    return [path.name, digest]


class Trainer:
    def __init__(self, args: argparse.Namespace, data: ShardDataset, model: DealSuphxNetV2, meta: Dict[str, Any],
                 device: torch.device, started: float, stop: StopSignals):
        self.stop = stop
        self.args, self.data = args, data
        self.raw_model: DealSuphxNetV2 = unwrap_model(model)
        self.model: Any = model
        self.device, self.started = device, started
        self.train_rows, self.val_rows = data.split(args.val_fraction, args.split_seed)
        split = _split_meta(data, self.val_rows, args)
        self.meta = {**meta, **split}
        self.teacher = None
        if args.teacher_ckpt is not None:
            self.teacher = load_teacher(args.teacher_ckpt, data, device, student_split=split,
                                        allow_mismatched_teacher_split=args.allow_mismatched_teacher_split)
        self.log = RunLog(args.out / "train-v2.jsonl")
        self.state: Dict[str, Any] = {"stage": 1, "epoch": 0, "batch": 0, "evaluated": False, "best": {},
                                      "ship_candidates": {}}
        self.val_seconds: Optional[float] = None
        self.steps = 0
        self.saved_at = time.monotonic()
        self.running: Dict[str, Tensor] = {}
        self.ema_state: Optional[Dict[str, Tensor]] = self._init_ema()
        self.ema_steps = 0
        self._teacher_fp = _teacher_id(getattr(args, "teacher_ckpt", None))
        self.optimizer = self._optimizer()

    def _init_ema(self) -> Optional[Dict[str, Tensor]]:
        if getattr(self.args, "ema_decay", 0.0) <= 0.0:
            return None
        return {k: v.detach().clone() for k, v in self.raw_model.state_dict().items()}

    @torch.no_grad()
    def _update_ema(self) -> None:
        if self.ema_state is None:
            return
        self.ema_steps += 1
        mu = min(self.args.ema_decay, (1.0 + self.ema_steps) / (10.0 + self.ema_steps))
        trainable = {name for name, p in self.raw_model.named_parameters() if p.requires_grad}
        for name, val in self.raw_model.state_dict().items():
            ema_val = self.ema_state[name]
            if name in trainable and val.is_floating_point():
                ema_val.lerp_(val.detach(), 1.0 - mu)
            else:
                ema_val.copy_(val.detach())

    def _optimizer(self) -> torch.optim.Optimizer:
        lr = self.args.lr if self.state["stage"] == 1 else self.args.stage2_lr
        val_wd = (self.args.weight_decay if getattr(self.args, "value_weight_decay", None) is None
                  else self.args.value_weight_decay)
        val_lr_scale = float(getattr(self.args, "value_lr_scale", 1.0))
        val_params = [p for name, p in self.raw_model.named_parameters()
                      if p.requires_grad and name.startswith("value_head.")]
        other_params = [p for name, p in self.raw_model.named_parameters()
                        if p.requires_grad and not name.startswith("value_head.")]
        groups: List[Dict[str, Any]] = []
        if other_params:
            groups.append({"params": other_params, "lr": lr, "weight_decay": self.args.weight_decay,
                           "lr_scale": 1.0, "group_name": "main"})
        if val_params:
            groups.append({"params": val_params, "lr": lr * val_lr_scale, "weight_decay": val_wd,
                           "lr_scale": val_lr_scale, "group_name": "value_head"})
        return torch.optim.AdamW(groups, lr=lr, weight_decay=self.args.weight_decay)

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
        saved.setdefault("select_metric", "val_brier_clean")
        saved.setdefault("obs_dim", self.raw_model.config.obs_dim)
        now = self._fingerprint()
        keys = list(dict.fromkeys([*saved, *now]))
        changed = [k for k in keys if saved.get(k) != now.get(k) or (k in saved) != (k in now)]
        if changed:
            raise ValueError(f"cannot resume, these settings changed: {', '.join(changed)}")
        if self.raw_model.config.obs_dim != self.data.obs_dim:
            raise ValueError(
                f"cannot resume: checkpoint obs_dim={self.raw_model.config.obs_dim} != dataset obs_dim={self.data.obs_dim}")
        self.state = training["state"]
        if self.state["stage"] == 2:
            self.raw_model.freeze_for_policy()
        self.optimizer = self._optimizer()
        self.optimizer.load_state_dict(training["optimizer"])
        if getattr(self.args, "ema_decay", 0.0) > 0.0:
            saved_ema = training.get("ema_state")
            if saved_ema is None:
                raise ValueError("cannot resume: checkpoint is missing ema_state")
            self.ema_state = {k: v.to(self.device).clone() for k, v in saved_ema.items()}
            self.ema_steps = int(training.get("ema_steps", 0))
        else:
            self.ema_state = None
            self.ema_steps = 0
        torch.set_rng_state(training["rng"].cpu())
        if self.device.type == "cuda" and training["cuda_rng"] is not None:
            torch.cuda.set_rng_state(training["cuda_rng"].cpu(), self.device)

    def _fingerprint(self) -> Dict[str, Any]:
        settings = {name: getattr(self.args, name) for name in PLAN_ARGS}
        settings["select_metric"] = self.args.select_metric
        if "protocol_sha256" in self.meta:
            settings["protocol_sha256"] = self.meta["protocol_sha256"]
        return plain({"trainer_schema_version": TRAINER_SCHEMA_VERSION, **settings,
                      "teacher_ckpt": self._teacher_fp, "obs_dim": self.data.obs_dim,
                      "samples": len(self.data), "record_bytes": self.data.bytes_of(), "shards": self.data.shard_ids})

    def _save(self, name: str, row: Dict[str, Any], training: bool = False) -> None:
        extra = None
        if training:
            cuda = torch.cuda.get_rng_state(self.device) if self.device.type == "cuda" else None
            ema_cpu = ({k: v.detach().cpu() for k, v in self.ema_state.items()}
                       if self.ema_state is not None else None)
            extra = {"state": self.state, "fingerprint": self._fingerprint(), "optimizer": self.optimizer.state_dict(),
                     "rng": torch.get_rng_state(), "cuda_rng": cuda, "ema_state": ema_cpu,
                     "ema_steps": self.ema_steps}
        where = {k: self.state[k] for k in ("stage", "epoch", "batch")}
        save_checkpoint(self.args.out / f"{name}.pt", self.raw_model, {**self.meta, **where}, row, extra)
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

    def _copy_checkpoint(self, source: str, destination: str) -> None:
        path = self.args.out / f"{destination}.pt"
        partial = path.with_suffix(".pt.partial")
        shutil.copyfile(self.args.out / f"{source}.pt", partial)
        for attempt in range(6):
            try:
                partial.replace(path)
                return
            except PermissionError:
                if attempt == 5:
                    raise
                time.sleep(0.05 * (2 ** attempt))

    def _keep_best(self, row: Dict[str, Any]) -> None:
        best = self.state["best"]
        if self.state["stage"] == 1:
            value_key = "val_brier_clean" if self.args.mask_spoiled_outcomes and row["val_clean_rows"] else "val_brier"
            row["value_selection_metric"] = value_key
            select = {"best_value": value_key, "best_policy": "val_policy", "best_joint": "val_total"}
        else:
            select = {"best_stage2_policy": "val_policy"}
        if self.args.select_metric == "composite":
            select["best_composite"] = "val_composite"
        for name, key in select.items():
            if row[key] is None or not math.isfinite(row[key]) or row[key] >= best.get(name, math.inf):
                continue
            best[name] = row[key]
            self._save(name, row)
            if name == "best_joint":
                self._copy_checkpoint(name, "best_stage1_joint")
                name = "best_stage1_joint"
            if name in ("best_stage1_joint", "best_stage2_policy"):
                self.state["ship_candidates"][name] = {
                    k: row[k] for k in ("val_policy", "val_brier_clean", "val_brier")}

    def _select_ship(self) -> None:
        candidates = self.state["ship_candidates"]
        joint = candidates["best_stage1_joint"]
        policy = candidates.get("best_stage2_policy")
        key = "val_brier_clean" if self.args.mask_spoiled_outcomes and joint["val_brier_clean"] is not None else "val_brier"
        improved = (policy is not None and policy["val_policy"] is not None and joint["val_policy"] is not None
                    and policy["val_policy"] < joint["val_policy"] and policy[key] <= joint[key])
        source = "best_stage2_policy" if improved else "best_stage1_joint"
        self._copy_checkpoint(source, "best_ship")
        self.state["best"].update(best_ship=candidates[source]["val_policy"],
                                  ship_source=f"{source}.pt", ship_value_metric=key,
                                  stage1_policy=joint["val_policy"], stage1_brier=joint[key],
                                  stage2_policy=None if policy is None else policy["val_policy"],
                                  stage2_brier=None if policy is None else policy[key])

    def _evaluate(self) -> bool:
        """Returns false if a stop signal cut it short. The evaluation then runs again after a resume."""
        begun = time.monotonic()
        row = self._train_metrics()
        live_state: Optional[Dict[str, Tensor]] = None
        if self.ema_state is not None:
            live_state = {k: v.detach().clone() for k, v in self.raw_model.state_dict().items()}
            self.raw_model.load_state_dict(self.ema_state)
        try:
            scores = validate(self.raw_model, self.data, self.val_rows, self.args, self.device, lambda: bool(self.stop))
            if scores is None:
                return False
            self.running = {}
            row.update(scores)
            self.val_seconds = time.monotonic() - begun
            self.state["evaluated"] = True
            stage = self.state["stage"]
            self._keep_best(row)
        finally:
            if live_state is not None:
                self.raw_model.load_state_dict(live_state)
        self._save("last", row, training=True)
        self.log.write(f"stage{stage}", self.state["batch"], {
            "epoch": self.state["epoch"], **row, "val_seconds": round(self.val_seconds, 1),
            "peak_ram_gb": peak_ram_gb()})
        return True

    def _step(self, batch: BatchV2, progress: float) -> None:
        stage, args = self.state["stage"], self.args
        lr = args.lr if stage == 1 else args.stage2_lr
        warm = min(1.0, (progress + 1e-3) / max(args.warmup, 1e-3))
        sched_lr = lr * min(warm, 0.02 + 0.49 * (1.0 + math.cos(math.pi * progress)))
        for group in self.optimizer.param_groups:
            group["lr"] = sched_lr * group.get("lr_scale", 1.0)
        tau = current_tau(args, stage, progress)
        teacher_out = None
        if self.teacher is not None and args.distill_alpha > 0.0:
            with torch.no_grad(), autocast(self.device):
                teacher_out = self.teacher(batch.obs, batch.acts, batch.codes, batch.act_mask)
        with autocast(self.device):
            out = self.model(batch.obs, batch.acts, batch.codes, batch.act_mask)
        parts = losses(
            out, batch, args, tau=tau,
            mean_game_len=self.data.mean_game_len, game_len_norm=self.data.inv_sqrt_weight_mean,
            teacher_out=teacher_out,
        )
        coefs = _coefs(args, stage)
        loss = sum(c * parts[name][0] / parts[name][1].clamp(min=1e-9) for name, c in coefs.items())
        self.optimizer.zero_grad(set_to_none=True)
        loss.backward()
        all_params = [p for group in self.optimizer.param_groups for p in group["params"]]
        torch.nn.utils.clip_grad_norm_(all_params, 1.0)
        self.optimizer.step()
        self._update_ema()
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
                    self.raw_model.train()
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
                self.raw_model.train()
                if not self._run_epoch():
                    return False
                self.state.update(epoch=self.state["epoch"] + 1, batch=0, evaluated=False)
            if self.state["stage"] == 2 or not self.args.stage2_policy_epochs:
                if self.args.select_metric == "composite":
                    best = self.state["best"]
                    if "best_composite" not in best:
                        raise ValueError("composite selection needs clean outcomes and rated searched decisions")
                    self._copy_checkpoint("best_composite", "best_ship")
                    best.update(best_ship=best["best_composite"], ship_source="best_composite.pt",
                                ship_value_metric="val_composite")
                elif self.state["stage"] == 2:
                    self._select_ship()
                self._save("last", {}, training=True)
                self.log.write("done", self.steps, dict(self.state["best"]))
                return True
            self._start_stage2()

    def _start_stage2(self) -> None:
        if "best_value" not in self.state["best"]:
            raise ValueError("Stage 2 needs a validation split with decided, non-explored rows for best_value.pt")
        model, payload = load_checkpoint(self.args.out / "best_value.pt", self.device)
        self.raw_model.load_state_dict(model.state_dict())
        self.raw_model.freeze_for_policy()
        self.model = maybe_compile(self.raw_model, getattr(self.args, "compile", False), self.device)
        self.state.update(stage=2, epoch=0, batch=0, evaluated=False)
        self.ema_state = self._init_ema()
        self.ema_steps = 0
        self.optimizer = self._optimizer()
        print(f"stage 2 starts from epoch {payload['meta']['epoch']} batch {payload['meta']['batch']} of stage 1")


def _check_args(args: argparse.Namespace) -> None:
    if not args.data:
        raise ValueError("--data is required (or use --smoke)")
    for name, low, high in (("val_fraction", 0.0, 1.0), ("root_weight", 0.0, 1.0), ("prior_mix", 0.0, 1.0),
                            ("unsearched_floor", 0.0, 1.0), ("td_lambda", 0.0, 1.0), ("distill_alpha", 0.0, 1.0)):
        value = getattr(args, name)
        if not (math.isfinite(value) and low <= value <= high):
            raise ValueError(f"--{name.replace('_', '-')} must be between {low:g} and {high:g}")
    for name, low, high in (("ema_decay", 0.0, 1.0), ("value_dropout", 0.0, 1.0), ("value_label_smoothing", 0.0, 0.5)):
        value = getattr(args, name)
        if not (math.isfinite(value) and low <= value < high):
            raise ValueError(f"--{name.replace('_', '-')} must be in [{low:g}, {high:g})")
    for name in ("eb_s2", "tau", "batch_size", "buffer_mb", "evals_per_epoch", "value_lr_scale", "distill_temp"):
        value = getattr(args, name)
        if not (math.isfinite(value) and value > 0):
            raise ValueError(f"--{name.replace('_', '-')} must be above 0")
    if (args.tau_start is None) != (args.tau_end is None):
        raise ValueError("pass both --tau-start and --tau-end, or neither")
    if args.tau_start is not None and args.tau_end is not None:
        for name in ("tau_start", "tau_end"):
            value = getattr(args, name)
            if not (math.isfinite(value) and value > 0):
                raise ValueError(f"--{name.replace('_', '-')} must be above 0")
    for name in ("save_every_minutes", "aux_weight", "adv_weight_scale"):
        value = getattr(args, name)
        if not (math.isfinite(value) and value >= 0):
            raise ValueError(f"--{name.replace('_', '-')} must not be negative")
    if args.value_weight_decay is not None and not (math.isfinite(args.value_weight_decay)
                                                     and args.value_weight_decay >= 0):
        raise ValueError("--value-weight-decay must not be negative")


def _build(args: argparse.Namespace, data: ShardDataset) -> DealSuphxNetV2:
    ablation = ABLATIONS[args.ablation]
    if not args.init:
        return DealSuphxNetV2(ModelConfigV2(data.num_players, args.hidden, args.blocks, args.act_hidden, args.dropout,
                                            obs_dim=data.obs_dim, features=ablation.features, fusion=ablation.fusion,
                                            value_dropout=args.value_dropout))
    model, meta = warm_start(args.init, ablation.features, ablation.fusion, args.dropout, obs_dim=data.obs_dim,
                             value_dropout=args.value_dropout)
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
    data = ShardDataset.open(args.data, args.cache or args.out / "cache", args.max_samples, args.buffer_mb,
                             td_lambda=args.td_lambda)
    protocol = None
    if args.paired_protocol:
        from .paired_scale import read_lock, validate_dataset
        protocol = read_lock(args.paired_protocol)
        expected = protocol["commands"].get(args.out.name, {}).get("hyperparameters")
        if expected != plain({k: v for k, v in vars(args).items() if k != "stage"}):
            raise ValueError("training settings differ from protocol")
        validate_dataset(protocol, args.data, data)
    payload = None
    if args.resume and last.exists():
        model, payload = load_checkpoint(last, device)
    else:
        model = _build(args, data).to(device)
    searched = (data.flags & v2.SEARCHED) != 0
    meta = {"ruleset": data.ruleset, "ablation": args.ablation, "data": [p.name for p in args.data],
            "samples": len(data),
            "init": args.init.name if args.init else None,
            "teacher": args.teacher_ckpt.name if args.teacher_ckpt else None}
    if protocol:
        meta["protocol_sha256"] = protocol["sha256"]
        if (model.config.hidden, model.config.num_blocks, model.config.act_hidden) != (
                args.hidden, args.blocks, args.act_hidden):
            raise ValueError("resumed architecture differs from protocol")
    trainer = Trainer(args, data, model, meta, device, started, stop)
    if payload:
        trainer.resume(payload)
    trainer.model = maybe_compile(trainer.raw_model, args.compile, device)
    print(f"{len(data):,} decisions of {data.num_players}-player {data.ruleset}, {searched.mean():.0%} searched, "
          f"{data.bytes_of() / 2**30:.2f} GiB, {len(trainer.val_rows):,} held out, "
          f"{sum(p.numel() for p in trainer.raw_model.parameters()):,} parameters on {device}")
    stop.loading = False
    if not trainer.run():
        return last
    use_ship = args.stage2_policy_epochs or args.select_metric == "composite"
    ship = args.out / ("best_ship.pt" if use_ship else "best_joint.pt")
    print(ship if ship.exists() else last)
    return ship
