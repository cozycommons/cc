"""Stage A: learn the champion's moves, win odds and hidden hands from an `MDSX1` export."""

from __future__ import annotations

import argparse
import math
from pathlib import Path
from typing import Any, Dict, List

import numpy as np
import torch

from .batching import Batch, DatasetStore
from .common import RunLog, add_model_args, add_run_args, autocast, pick_device, seed_everything
from .layout import OBS_JSN_PRIOR
from .losses import belief_loss, critic_loss, mask_oracle, policy_loss, winner_loss
from .metrics import belief_report
from .model import DealSuphxNet, ModelConfig, load_checkpoint, save_checkpoint
from .smoke import write_synthetic
from .vec_env import SuphxDataset


def add_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--data", type=Path, nargs="+", help="MDSX1 files (synthetic with --smoke if left out)")
    parser.add_argument("--out", type=Path, required=True, help="directory for best.pt, last.pt and pretrain.jsonl")
    parser.add_argument("--init", type=Path, help="continue from this checkpoint")
    parser.add_argument("--max-samples", type=int)
    parser.add_argument("--val-fraction", type=float, default=0.1, help="share of games held out, from each file's end")
    parser.add_argument("--epochs", type=int, default=12)
    parser.add_argument("--batch-size", type=int, default=4096)
    parser.add_argument("--lr", type=float, default=1e-3)
    parser.add_argument("--weight-decay", type=float, default=0.02)
    parser.add_argument("--warmup", type=float, default=0.03, help="share of all steps spent warming up")
    parser.add_argument("--label-smoothing", type=float, default=0.02)
    parser.add_argument("--value-coef", type=float, default=0.5)
    parser.add_argument("--oracle-coef", type=float, default=0.25)
    parser.add_argument("--belief-coef", type=float, default=0.5)
    parser.add_argument("--guide-epochs", type=int, default=0,
                        help="epochs over which oracle guiding fades out (0 never shows the policy hidden cards)")
    parser.add_argument("--data-on-cpu", action="store_true", help="never keep the dataset in GPU memory")
    add_model_args(parser)
    add_run_args(parser)


def _apply_smoke(args: argparse.Namespace) -> None:
    args.epochs, args.batch_size, args.hidden, args.blocks, args.act_hidden = 2, 128, 64, 1, 32
    args.max_samples = min(args.max_samples or 4000, 4000)
    args.guide_epochs = 1
    if not args.data:
        args.data = [write_synthetic(args.out / "synthetic.mdsx")]


def _losses(model: DealSuphxNet, batch: Batch, args: argparse.Namespace, guide_dropout: float) -> Dict[str, Any]:
    guide = mask_oracle(batch.oracle, guide_dropout) if guide_dropout < 1.0 else None
    out = model(batch.obs, batch.acts, batch.act_mask, guide)
    value = model.oracle_value(out.trunk, batch.oracle)
    parts = {
        "policy": policy_loss(out.logits, batch.act_mask, batch.chosen, args.label_smoothing),
        "value": winner_loss(model.win_logits(out.trunk), batch.winner, batch.scored),
        "oracle": critic_loss(value, batch.winner, batch.scored),
        "belief": belief_loss(out.belief_logits, batch.belief, batch.belief_mask),
    }
    parts["total"] = (parts["policy"] + args.value_coef * parts["value"] + args.oracle_coef * parts["oracle"]
                      + args.belief_coef * parts["belief"])
    return parts


@torch.no_grad()
def validate(model: DealSuphxNet, store: DatasetStore, rows: np.ndarray, args: argparse.Namespace) -> Dict[str, Any]:
    model.eval()
    sums = {k: 0.0 for k in ("policy", "value", "oracle", "belief", "total", "top1", "top3")}
    kept: List[List[np.ndarray]] = []
    for chunk in torch.from_numpy(rows).split(args.batch_size):
        batch = store.batch(chunk)
        # Full precision: bf16 logits tie often enough to inflate top-1 accuracy.
        out = model(batch.obs, batch.acts, batch.act_mask)
        win_logits = model.win_logits(out.trunk)
        value = model.oracle_value(out.trunk, batch.oracle)
        rank = (out.logits > out.logits.gather(1, batch.chosen[:, None])).sum(1)
        policy = policy_loss(out.logits, batch.act_mask, batch.chosen)
        belief = belief_loss(out.belief_logits, batch.belief, batch.belief_mask)
        won = winner_loss(win_logits, batch.winner, batch.scored)
        oracle = critic_loss(value, batch.winner, batch.scored)
        total = policy + args.value_coef * won + args.oracle_coef * oracle + args.belief_coef * belief
        for key, item in (("policy", policy), ("value", won), ("oracle", oracle), ("belief", belief),
                          ("total", total), ("top1", (rank < 1).float().mean()), ("top3", (rank < 3).float().mean())):
            sums[key] += float(item) * len(chunk)
        kept.append([t.float().cpu().numpy() for t in (
            win_logits.softmax(-1)[:, 0], batch.winner, batch.scored, out.belief_logits.sigmoid(), batch.belief, batch.belief_mask,
            batch.obs[:, OBS_JSN_PRIOR])])
    prob, winner, scored, belief_prob, belief, mask, prior = (np.concatenate(c) for c in zip(*kept))
    decided = (winner >= 0) & (scored > 0)
    won = (winner == 0).astype(np.float32)[decided]
    beliefs = belief_report(belief_prob, belief, mask, prior)
    row = {f"val_{k}": v / len(rows) for k, v in sums.items()}
    row.update({
        "val_brier": float(np.mean((prob[decided] - won) ** 2)) if decided.any() else None,
        "val_brier_base": float(won.mean() * (1 - won.mean())) if decided.any() else None,
        "jsn_auroc": beliefs["jsn"]["auroc"], "jsn_auroc_counting": beliefs["jsn"]["card_counting_auroc"],
        "steal_bomb_auroc": beliefs["steal_bomb"]["auroc"], "deal_breaker_auroc": beliefs["deal_breaker"]["auroc"],
        "belief": beliefs,
    })
    return row


def run(args: argparse.Namespace) -> Path:
    if args.smoke:
        _apply_smoke(args)
    if not args.data:
        raise ValueError("--data is required (or use --smoke)")
    if not 0.0 < args.val_fraction < 1.0:
        raise ValueError("--val-fraction must be between 0 and 1")
    seed_everything(args.seed)
    device = pick_device(args.device)
    data = SuphxDataset(args.data, args.max_samples)
    train_rows, val_rows = data.split(args.val_fraction)
    if not len(train_rows):
        raise ValueError("the dataset needs at least two games per file")
    print(f"{len(data):,} decisions from about {data.num_games:,} games of {data.num_players}-player {data.ruleset}, "
          f"{data.nbytes / 2**30:.2f} GiB, {len(val_rows):,} held out")
    if len(data) < 3 * data.num_games:
        print("warning: fewer than 3 decisions per game found, so the file may be shuffled and the held-out "
              "games may leak into training")

    if args.init:
        model, payload = load_checkpoint(args.init, device)
        trained = payload["meta"].get("ruleset")
        if model.config.num_players != data.num_players or trained not in (None, data.ruleset):
            raise ValueError(f"{args.init} was trained for another table than this dataset")
    else:
        model = DealSuphxNet(ModelConfig(data.num_players, args.hidden, args.blocks, args.act_hidden,
                                         args.dropout)).to(device)
    store = DatasetStore(data, device, on_gpu=False if args.data_on_cpu else None)
    print(f"{sum(p.numel() for p in model.parameters()):,} parameters on {device}, dataset on {store.home}")

    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=args.weight_decay)
    per_epoch = math.ceil(len(train_rows) / args.batch_size)
    steps = per_epoch * args.epochs
    warmup = max(1, int(steps * args.warmup))
    schedule = torch.optim.lr_scheduler.LambdaLR(optimizer, lambda s: min(
        (s + 1) / warmup, 0.02 + 0.98 * 0.5 * (1 + math.cos(math.pi * min(1.0, s / steps)))))

    log = RunLog(args.out / "pretrain.jsonl")
    meta = {"stage": "pretrain", "ruleset": data.ruleset, "data": [p.name for p in args.data], "samples": len(data)}
    best = math.inf
    step = 0
    for epoch in range(1, args.epochs + 1):
        model.train()
        order = torch.from_numpy(train_rows)[torch.randperm(len(train_rows))]
        sums: Dict[str, Any] = {}
        for chunk in order.split(args.batch_size):
            dropout = min(1.0, step / (args.guide_epochs * per_epoch)) if args.guide_epochs else 1.0
            batch = store.batch(chunk)
            with autocast(device):
                parts = _losses(model, batch, args, dropout)
            optimizer.zero_grad(set_to_none=True)
            parts["total"].backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            optimizer.step()
            schedule.step()
            step += 1
            for key, item in parts.items():
                sums[key] = sums.get(key, 0.0) + item.detach() * len(chunk)
        row = {f"train_{k}": float(v) / len(train_rows) for k, v in sums.items()}
        if not math.isfinite(row["train_total"]):
            raise RuntimeError("the loss is not finite, lower --lr")
        row.update(validate(model, store, val_rows, args))
        log.write("epoch", epoch, row)
        save_checkpoint(args.out / "last.pt", model, {**meta, "epoch": epoch}, row)
        if row["val_total"] < best:
            best = row["val_total"]
            save_checkpoint(args.out / "best.pt", model, {**meta, "epoch": epoch}, row)
    print(args.out / "best.pt")
    return args.out / "best.pt"
