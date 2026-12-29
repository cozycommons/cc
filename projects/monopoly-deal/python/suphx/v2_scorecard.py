"""Compares networks on the same searched decisions, split by the kind of decision.

Takes v1, v2 and v3 checkpoints and `MDSW1`, `MDSW2` and `MDSW3` files. Every network sees the same rows in one pass
over the shards. Older networks read just the first 256 features of MDSX3 rows.
The second table shows each network's gap to the first one with a 95% interval over games.
"""

from __future__ import annotations

import argparse
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import torch
import torch.nn.functional as F

from . import v2_layout as v2
from .common import pick_device, write_json
from .layout import ACTION_KINDS
from .metrics import calibration, clustered_mean_ci
from .v2_dataset import BatchV2, ShardDataset
from .v2_model import DealSuphxNetV2, warm_start
from .v2_train import POLICY_TEMPERATURES, add_target_args, composite, decision_scores, policy_temperature

DECISION_AT = 8
SETTLE_DEBT = ACTION_KINDS.index("SettleDebt")
PHASES = ("MainTurn", "RespondJsn", "PayDebt", "SettleDebt", "Discard", "Other")
_SLOTS = {0: "MainTurn", 1: "RespondJsn", 2: "PayDebt", 7: "Discard"}
ROWS = ("overall", *PHASES, "tight_race")

METRICS = ("val_brier", "val_ece", "val_policy_kl", "val_top1_search", "val_regret_pp", "regret_coverage",
           "val_belief_bce", "composite", "policy_temperature", "logit_margin")
CALIBRATION = ("clean_rows", "brier_clean", "ece_clean", "fully_clean_rows", "brier_fully_clean",
               "ece_fully_clean", "spoiled_rows", "brier_spoiled")
_MEANS = {"val_brier": "brier", "val_policy_kl": "policy_kl", "val_top1_search": "top1_search",
          "val_regret_pp": "regret", "val_belief_bce": "belief"}
_SCALE = {"val_regret_pp": 100.0}
_HIGHER = ("val_top1_search",)

Scores = Dict[str, Tuple[np.ndarray, np.ndarray]]


def add_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--data", type=Path, nargs="+", required=True, help="MDSX2 or MDSX3 shards, plain or .zst")
    parser.add_argument("--models", type=Path, nargs="+", required=True,
                        help="checkpoints or MDSW files; the others are compared with the first")
    parser.add_argument("--paired-protocol", type=Path, help="verify and record paired-scale provenance")
    parser.add_argument("--all-rows", action="store_true",
                        help="score every row; only right for shards that no network here was trained on")
    parser.add_argument("--val-fraction", type=float, default=0.1, help="as in train-v2")
    parser.add_argument("--split-seed", type=int, default=0, help="as in train-v2")
    parser.add_argument("--max-samples", type=int)
    parser.add_argument("--cache", type=Path, help="where .zst shards are unpacked (default: a temporary directory)")
    parser.add_argument("--buffer-mb", type=int, default=128)
    parser.add_argument("--batch-size", type=int, default=4096)
    parser.add_argument("--json", type=Path, help="also write the numbers here")
    parser.add_argument("--device", default="auto", help="auto, cuda, cuda:0 or cpu")
    add_target_args(parser)


def phases(batch: BatchV2) -> np.ndarray:
    """Index into `PHASES` per decision. A main turn that offers a debt settlement counts as `SettleDebt`."""
    names = [PHASES.index(_SLOTS.get(slot, "Other")) for slot in range(8)]
    phase = torch.tensor(names, device=batch.obs.device)[batch.obs[:, DECISION_AT:DECISION_AT + 8].argmax(1)]
    settles = (batch.acts[..., SETTLE_DEBT] > 0.5).any(1) & (phase == PHASES.index("MainTurn"))
    return torch.where(settles, PHASES.index("SettleDebt"), phase).cpu().numpy()


def load_models(paths: List[Path], data: ShardDataset, args: argparse.Namespace) -> Dict[str, DealSuphxNetV2]:
    models: Dict[str, DealSuphxNetV2] = {}
    for path in paths:
        model, meta = warm_start(path)
        _check_width(path, model, data)
        if model.config.num_players != data.num_players or meta.get("ruleset") not in (None, data.ruleset):
            raise ValueError(f"{path} plays another table than these shards")
        split = (meta.get("val_fraction", args.val_fraction), meta.get("split_seed", args.split_seed))
        if not args.all_rows and split != (args.val_fraction, args.split_seed):
            raise ValueError(f"{path} held out other games: pass --val-fraction {split[0]} --split-seed {split[1]}")
        name = f"{path.resolve().parent.name}/{path.stem}" if path.suffix == ".pt" else path.name
        if name in models:
            name = str(path)
        if name in models:
            raise ValueError(f"{path} is listed twice")
        models[name] = model.eval()
    return models


def _check_width(name: object, model: DealSuphxNetV2, data: ShardDataset) -> None:
    if model.config.obs_dim > data.obs_dim:
        raise ValueError(f"{name} expects obs_dim {model.config.obs_dim}, but shards have {data.obs_dim}")


@torch.no_grad()
def score(models: Dict[str, DealSuphxNetV2], data: ShardDataset, rows: np.ndarray, args: argparse.Namespace,
          device: torch.device) -> Tuple[np.ndarray, np.ndarray, Dict[str, Scores]]:
    """Returns row numbers, phases, and a value and weight per decision for every network and metric."""
    seen: List[np.ndarray] = []
    kinds: List[np.ndarray] = []
    parts: Dict[str, Dict[str, List[torch.Tensor]]] = {name: {} for name in models}
    for name, model in models.items():
        _check_width(name, model, data)
        model.to(device)
    for batch in data.plan(rows, args.batch_size).batches(device):
        seen.append(batch.index.cpu().numpy())
        kinds.append(phases(batch))
        decided = ((batch.winner >= 0) & ~batch.explored).float()
        won = (batch.winner == 0).float()
        for name, model in models.items():
            obs = batch.obs[:, :model.config.obs_dim]
            out = model(obs, batch.acts, batch.codes, batch.act_mask)
            chance = out.win_logits.softmax(-1)[:, 0]
            belief = F.binary_cross_entropy_with_logits(out.belief_logits, batch.belief, reduction="none")
            found = {**decision_scores(out, batch, args), "chance": (chance, decided),
                     "brier": ((chance - won).square() * decided, decided),
                     "belief": ((belief * batch.belief_mask).sum(1), batch.belief_mask.sum(1))}
            for metric, pair in found.items():
                parts[name].setdefault(metric, []).append(torch.stack(pair).float().cpu())
    scores = {name: {metric: tuple(torch.cat(chunks, 1).double().numpy()) for metric, chunks in found.items()}
              for name, found in parts.items()}
    return np.concatenate(seen), np.concatenate(kinds), scores


def _mean(pair: Tuple[np.ndarray, np.ndarray], on: np.ndarray, scale: float) -> Optional[float]:
    weight = pair[1][on].sum()
    return float(scale * pair[0][on].sum() / weight) if weight else None


def summarize(scores: Scores, on: np.ndarray, games: np.ndarray, won: np.ndarray,
              spoiled: np.ndarray, explored_game: np.ndarray) -> Dict[str, Optional[float]]:
    row = {metric: _mean(scores[name], on, _SCALE.get(metric, 1.0)) for metric, name in _MEANS.items()}
    # The regret weight counts rated picks and the policy KL weight counts all searched decisions.
    row["regret_coverage"] = _mean((scores["regret"][1], scores["policy_kl"][1]), on, 1.0)
    chance, decided = scores["chance"]
    use = on & (decided > 0)
    row["val_ece"] = calibration(chance[use], won[use], games[use])["ece"]
    clean = use & ~spoiled
    for label, mask in (("clean", clean), ("fully_clean", clean & ~explored_game)):
        stats = calibration(chance[mask], won[mask], games[mask])
        row[f"{label}_rows"] = stats["decisions"]
        row[f"brier_{label}"] = stats["brier"]
        row[f"ece_{label}"] = stats["ece"]
    mask = use & spoiled
    errors = chance[mask] - won[mask]
    row["spoiled_rows"] = len(errors)
    row["brier_spoiled"] = float(np.mean(errors**2)) if len(errors) else None
    row["logit_margin"] = _mean(scores["logit_margin"], on, 1.0)
    row["policy_temperature"] = policy_temperature({
        t: _mean(scores[f"temp_{t}"], on, 1.0) for t in POLICY_TEMPERATURES})
    row["composite"] = composite(row["brier_clean"], row["val_policy_kl"], row["val_regret_pp"], row["ece_clean"])
    return row


def gap(new: Scores, base: Scores, on: np.ndarray, games: np.ndarray) -> Dict[str, Dict[str, Optional[float]]]:
    """Paired differences over decisions that count for both networks."""
    row = {}
    for metric, name in _MEANS.items():
        (a, a_weight), (b, b_weight) = new[name], base[name]
        use = on & (a_weight > 0) & (b_weight > 0)
        delta = _SCALE.get(metric, 1.0) * (a[use] / a_weight[use] - b[use] / b_weight[use])
        row[metric] = clustered_mean_ci(delta, games[use])
    return row


def report(models: Dict[str, DealSuphxNetV2], data: ShardDataset, rows: np.ndarray, args: argparse.Namespace,
           device: torch.device) -> Dict[str, Any]:
    index, kinds, scores = score(models, data, rows, args, device)
    games, won = data.game[index], (data.relative_winner[index] == 0).astype(np.float64)
    spoiled = data.spoiled_outcome[index]
    explored_game = np.isin(games, data.explored_games)
    masks = {"overall": np.ones(len(index), bool), **{name: kinds == i for i, name in enumerate(PHASES)},
             "tight_race": (data.flags[index] & v2.TIGHT_RACE) != 0}
    first = next(iter(scores))
    table: Dict[str, Any] = {}
    for name in ROWS:
        on = masks[name]
        table[name] = {
            "decisions": int(on.sum()), "games": len(np.unique(games[on])),
            "searched": int(scores[first]["policy_kl"][1][on].sum()),
            "models": {model: summarize(found, on, games, won, spoiled, explored_game)
                       for model, found in scores.items()},
            "gaps": {model: gap(found, scores[first], on, games) for model, found in scores.items() if model != first},
        }
    return {"ruleset": data.ruleset, "players": data.num_players, "obs_dim": data.obs_dim, "baseline": first,
            "targets": {"tau": args.tau, "unsearched_floor": args.unsearched_floor,
                        "eb_s2": args.eb_s2, "prior_mix": args.prior_mix},
            "phases": table}


def _line(cells: List[str], widths: List[int]) -> str:
    return "  ".join(c.ljust(w) if i < 2 else c.rjust(w) for i, (c, w) in enumerate(zip(cells, widths))).rstrip()


def _table(lines: List[List[str]]) -> str:
    widths = [max(len(line[i]) for line in lines) for i in range(len(lines[0]))]
    return "\n".join(_line(line, widths) for line in lines)


def render(result: Dict[str, Any]) -> str:
    lines = [["phase", "model", "decisions", "searched", *METRICS]]
    subsets = [["phase", "model", *CALIBRATION]]
    gaps = [["phase", "model", *_MEANS]]
    for phase, row in result["phases"].items():
        if not row["decisions"]:
            lines.append([phase, "-", "0", "0", *["-"] * len(METRICS)])
            continue
        best = {}
        for metric in METRICS:
            if metric in ("regret_coverage", "policy_temperature", "logit_margin"):
                continue
            values = [m[metric] for m in row["models"].values() if m[metric] is not None]
            best[metric] = (max if metric in _HIGHER else min)(values) if len(values) > 1 else None
        for i, (model, values) in enumerate(row["models"].items()):
            cells = ["-" if values[m] is None else f"{values[m]:.4f}{'*' if values[m] == best.get(m) else ' '}"
                     for m in METRICS]
            head = [phase, model, f"{row['decisions']:,}", f"{row['searched']:,}"]
            lines.append([*(head if i == 0 else ["", model, "", ""]), *cells])
            cells = ["-" if values[m] is None else f"{values[m]:,}" if m.endswith("_rows") else f"{values[m]:.4f}"
                     for m in CALIBRATION]
            subsets.append([phase if i == 0 else "", model, *cells])
        for i, (model, values) in enumerate(row["gaps"].items()):
            cells = []
            for metric in _MEANS:
                mean, half = values[metric]["mean"], values[metric]["ci95"]
                sure = mean is not None and half is not None and abs(mean) > half
                word = ("better" if (mean > 0) == (metric in _HIGHER) else "worse") if sure else ""
                width = "?" if half is None else f"{half:.4f}"
                cells.append("-" if mean is None else f"{mean:+.4f} ±{width} {word:6}")
            gaps.append([phase if i == 0 else "", model, *cells])
    text = f"{_table(lines)}\n* best in its group"
    if len(gaps) > 1:
        text += f"\n\nGap to {result['baseline']}, 95% interval over games\n{_table(gaps)}"
    text += f"\n\nCalibration on non-explored decided rows\n{_table(subsets)}"
    return text


def run(args: argparse.Namespace) -> Dict[str, Any]:
    device = pick_device(args.device)
    with tempfile.TemporaryDirectory() as scratch:
        data = ShardDataset.open(args.data, args.cache or Path(scratch), args.max_samples, args.buffer_mb)
        rows = np.arange(len(data)) if args.all_rows else data.split(args.val_fraction, args.split_seed)[1]
        models = load_models(args.models, data, args)
        if args.paired_protocol:
            from .paired_scale import ARMS, SPLIT, read_lock, validate_dataset
            from .v2_fleet_export import file_sha256
            protocol = read_lock(args.paired_protocol)
            validate_dataset(protocol, args.data, data)
            expected_args = protocol["commands"]["small"]["hyperparameters"]
            target_keys = ("tau", "eb_s2", "prior_mix", "unsearched_floor")
            if any(getattr(args, k) != expected_args[k] for k in target_keys):
                raise ValueError("scorecard targets differ from protocol")
            if args.all_rows or any(getattr(args, k) != v for k, v in SPLIT.items()):
                raise ValueError("scorecard must use the locked validation split")
            expected = [protocol["live"]["path"], *(protocol["commands"][k]["weights"] for k in ARMS)]
            if list(map(str, args.models)) != expected:
                raise ValueError("scorecard models differ from protocol")
        result = report(models, data, rows, args, device)
        if args.paired_protocol:
            result["protocol_sha256"] = protocol["sha256"]
            result["weights"] = {k: {"model": name, "sha256": file_sha256(path)}
                                 for k, name, path in zip(("live", *ARMS), models, args.models, strict=True)}
    print(f"{len(rows):,} of {len(data):,} decisions, {data.num_players}-player {data.ruleset}, "
          f"{'all rows' if args.all_rows else 'held-out games'}\n\n{render(result)}")
    if args.json:
        write_json(args.json, result)
    return result
