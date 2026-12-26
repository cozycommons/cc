"""Stage C: held-out match against ApexBot, calibration, hand reading and disagreements with the champion."""

from __future__ import annotations

import argparse
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import torch

from .arena import FINAL_BLOCK, ArenaRecord, PairedArena
from .batching import DatasetStore
from .common import (add_env_args, add_model_args, add_run_args, pick_device, resolve_table, seed_everything,
                     write_json)
from .layout import ACTION_KINDS, OBS_JSN_PRIOR, action_kind, describe_action, describe_obs, is_behind
from .metrics import belief_report, calibration, clustered_mean_ci, set_table
from .model import DealSuphxNet, ModelConfig, load_checkpoint
from .vec_env import SuphxDataset


def add_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--checkpoint", type=Path, help="required unless --smoke")
    parser.add_argument("--out", type=Path, required=True, help="directory for eval_summary.json and eval_report.md")
    parser.add_argument("--deals", type=int, default=2000, help="deals, each played from every seat")
    parser.add_argument("--deal-block", type=int, default=FINAL_BLOCK,
                        help="which set of deals; 0 is the one PPO picks best.pt on, so avoid it for final numbers")
    parser.add_argument("--data", type=Path, nargs="+",
                        help="MDSX1 files, needed to compare moves with ApexBot (held-out games only)")
    parser.add_argument("--val-fraction", type=float, default=0.1, help="same value as in pretraining")
    parser.add_argument("--max-samples", type=int, help="same value as in pretraining")
    parser.add_argument("--no-arena", action="store_true", help="only use --data")
    parser.add_argument("--top", type=int, default=20, help="disagreements listed per section")
    parser.add_argument("--batch-size", type=int, default=8192)
    add_env_args(parser)
    add_model_args(parser)
    add_run_args(parser)


def _quality(record: ArenaRecord) -> Dict[str, Any]:
    behind = is_behind(record.my_sets, record.max_opp_sets)
    return {
        "calibration": calibration(record.win_prob, record.won, record.game),
        "calibration_behind": calibration(record.win_prob[behind], record.won[behind], record.game[behind]),
        "set_table": set_table(record.win_prob, record.won, record.game, record.my_sets, record.max_opp_sets),
        "belief": belief_report(record.belief_prob, record.belief, record.belief_mask, record.jsn_prior),
    }


@torch.no_grad()
def _replay(model: DealSuphxNet, data: SuphxDataset, rows: np.ndarray, batch_size: int,
            device: torch.device) -> Tuple[ArenaRecord, Dict[str, np.ndarray]]:
    """Runs the network over the champion's decisions."""
    store = DatasetStore(data, device, on_gpu=False)
    kept: List[List[np.ndarray]] = []
    for chunk in torch.from_numpy(rows).split(batch_size):
        batch = store.batch(chunk)
        out = model(batch.obs, batch.acts, batch.act_mask)
        logp = out.logits.log_softmax(-1)
        best = logp.max(-1)
        kept.append([t.cpu().numpy() for t in (
            model.win_probability(out.trunk)[:, 0], out.belief_logits.sigmoid(), best.indices, best.values,
            logp.gather(1, batch.chosen[:, None]).squeeze(1))])
    prob, belief, top, top_logp, apex_logp = (np.concatenate(c) for c in zip(*kept))
    meta = data.meta[rows]
    record = ArenaRecord(
        data.game[rows], prob, (data.relative_winner[rows] == 0).astype(np.float32), meta[:, 2].astype(np.int64),
        meta[:, 3].astype(np.int64), belief, data.belief[rows], data.belief_mask[rows],
        data.obs[rows, OBS_JSN_PRIOR])
    return record, {"top": top, "gap": top_logp - apex_logp, "top_prob": np.exp(top_logp),
                    "apex_prob": np.exp(apex_logp)}


def discover(data: SuphxDataset, rows: np.ndarray, record: ArenaRecord, moves: Dict[str, np.ndarray],
             top: int) -> Dict[str, Any]:
    starts = data.act_offsets[rows]
    ours = action_kind(data.act_feats[starts + moves["top"]])
    theirs = action_kind(data.act_feats[starts + data.chosen[rows]])
    # Two $1M bills are separate legal actions with the same features, and so the same score.
    differs = moves["gap"] > 1e-6
    surprise = record.won - record.win_prob

    def section(where: np.ndarray) -> Dict[str, Any]:
        on = where & differs
        same = where & ~differs
        swaps = []
        for a, b in set(zip(theirs[on].tolist(), ours[on].tolist())):
            pair = on & (theirs == a) & (ours == b)
            swaps.append({"apex": ACTION_KINDS[a], "network": ACTION_KINDS[b], "decisions": int(pair.sum()),
                          "games": len(np.unique(record.game[pair])), "mean_gap": float(moves["gap"][pair].mean()),
                          "win_prob": float(record.win_prob[pair].mean()),
                          "apex_result_minus_forecast": clustered_mean_ci(surprise[pair], record.game[pair])})
        swaps.sort(key=lambda s: -s["decisions"] * s["mean_gap"])
        return {
            "decisions": int(where.sum()), "agreement": float((~differs[where]).mean()) if where.any() else None,
            "apex_result_minus_forecast": {
                "agreed": clustered_mean_ci(surprise[same], record.game[same]),
                "disagreed": clustered_mean_ci(surprise[on], record.game[on])},
            "swaps": swaps[:top], "biggest": examples(on)}

    def examples(on: np.ndarray) -> List[Dict[str, Any]]:
        found, seen = [], set()
        candidates = np.flatnonzero(on)
        for i in candidates[np.argsort(-moves["gap"][candidates])]:
            if len(found) == top:
                break
            if record.game[i] in seen:
                continue
            seen.add(record.game[i])
            row = rows[i]
            found.append({
                "sample": int(row), "win_prob": float(record.win_prob[i]), "won": bool(record.won[i]),
                "my_sets": int(record.my_sets[i]), "max_opp_sets": int(record.max_opp_sets[i]),
                "network_move": describe_action(data.act_feats[starts[i] + moves["top"][i]]),
                "network_prob": float(moves["top_prob"][i]),
                "apex_move": describe_action(data.act_feats[starts[i] + data.chosen[row]]),
                "apex_prob": float(moves["apex_prob"][i]),
                "state": describe_obs(data.obs[row], data.num_players)})
        return found

    everywhere = np.ones(len(rows), bool)
    return {"overall": section(everywhere), "behind": section(is_behind(record.my_sets, record.max_opp_sets))}


def _num(value: Optional[float], digits: int = 3) -> str:
    return "n/a" if value is None else f"{value:.{digits}f}"


def _pct(value: Optional[float], sign: bool = False) -> str:
    return "n/a" if value is None else f"{value * 100:{'+' if sign else ''}.1f}%"


def _pct_ci(value: Dict[str, Optional[float]]) -> str:
    return _pct(value["mean"], True) + (f" ± {value['ci95'] * 100:.1f}" if value["ci95"] is not None else "")


def _table(head: List[str], rows: List[List[Any]]) -> List[str]:
    if not rows:
        return ["No cases.", ""]
    lines = [head, ["---"] * len(head), *rows]
    return [*("| " + " | ".join(map(str, line)) + " |" for line in lines), ""]


def _quality_lines(quality: Dict[str, Any], source: str) -> List[str]:
    lines = [f"## Win probability, {source}", ""]
    for key, label in (("calibration", "All decisions"), ("calibration_behind", "Behind only")):
        part = quality[key]
        lines += [f"{label}: Brier {_num(part['brier'], 4)} (always guessing the average: "
                  f"{_num(part['base_rate_brier'], 4)}), calibration error {_pct(part['ece'])}, "
                  f"{part['decisions']:,} decisions.", ""]
    lines += _table(["Forecast", "Decisions", "Games", "Mean forecast", "Won"], [
        [b["bin"], b["decisions"], b["games"], _pct(b["predicted"]), _pct(b["actual"])]
        for b in quality["calibration"]["bins"]])
    lines += _table(["My sets", "Best rival", "Decisions", "Games", "Mean forecast", "Won"], [
        [r["my_sets"], r["max_opp_sets"], r["decisions"], r["games"], _pct(r["predicted"]), _pct(r["actual"])]
        for r in quality["set_table"]])
    lines += [f"## Reading hidden hands, {source}", "",
              "AUROC is 0.5 for a coin flip and 1.0 for a perfect read.", ""]
    lines += _table(["Rival holds", "AUROC", "How often true", "Brier"], [
        [name, _num(r["auroc"]), _pct(r["base_rate"]), _num(r["brier"], 4)] for name, r in quality["belief"].items()])
    lines += [f"Card counting alone scores {_num(quality['belief']['jsn']['card_counting_auroc'])} on `jsn`.", ""]
    return lines


def write_report(path: Path, summary: Dict[str, Any]) -> None:
    lines = [f"# DealSuphx evaluation: {summary['ruleset']}, {summary['players']} players", "",
             f"Checkpoint: `{summary['checkpoint']}`", ""]
    arena = summary.get("arena")
    if arena:
        lines += [
            "## Match against ApexBot", "",
            f"{arena['games']:,} games: {arena['deals']:,} deals, each played from every seat.", "",
            *_table(["Measure", "Result"], [
                ["Win rate", _pct(arena["win_rate"])], ["Draws", _pct(arena["draw_rate"])],
                ["Win share over an equal player", _pct_ci({"mean": arena["gain"], "ci95": arena["gain_ci95"]})],
                ["Implied Elo", "n/a" if arena["elo"] is None else f"{arena['elo']:+.0f}"],
                ["Win rate after falling behind",
                 f"{_pct(arena['behind_win_rate'])} of {arena['behind_games']:,} games"],
                ["ApexBot after falling behind",
                 f"{_pct(arena['apex_behind_win_rate'])} of {arena['apex_behind_games']:,} cases"]]),
            "Behind means a rival has two or more full sets and the player has fewer than two. Both sides are "
            "checked only when the network moves, so ApexBot's figure can miss short-lived cases.", ""]
        if arena["actions_at_cap"]:
            lines += [f"{arena['actions_at_cap']:,} observations reached the legal action cap. Raise "
                      "`--max-actions` and rerun.", ""]
        lines += _quality_lines(summary["arena_quality"], "games against ApexBot")
    if "data_quality" in summary:
        lines += _quality_lines(summary["data_quality"], "held-out champion games")
    if "discovery" in summary:
        lines += ["## Where the network disagrees with ApexBot", "",
                  "These are leads to test, not proof. The gap says how strongly the network prefers its move, not "
                  "that the move wins more. \"Result\" is how often ApexBot won minus the network's forecast: below "
                  "zero after a disagreement hints that ApexBot's move was worse.", ""]
        for name, part in summary["discovery"].items():
            result = part["apex_result_minus_forecast"]
            lines += [f"### {name.capitalize()}", "",
                      f"Same move in {_pct(part['agreement'])} of {part['decisions']:,} decisions. Result "
                      f"{_pct_ci(result['agreed'])} when they agree, {_pct_ci(result['disagreed'])} when not.", ""]
            lines += _table(["ApexBot plays", "Network plays", "Decisions", "Games", "Mean gap", "Forecast", "Result"], [
                [s["apex"], s["network"], s["decisions"], s["games"], _num(s["mean_gap"], 2), _pct(s["win_prob"]),
                 _pct_ci(s["apex_result_minus_forecast"])] for s in part["swaps"]])
            for case in part["biggest"]:
                lines += [f"- Sample {case['sample']}, forecast {_pct(case['win_prob'])}, "
                          f"{'won' if case['won'] else 'not won'}: network {case['network_move']} "
                          f"({_pct(case['network_prob'])}), ApexBot {case['apex_move']} "
                          f"({_pct(case['apex_prob'])}). {case['state']}"]
            lines.append("")
    else:
        lines += ["## Where the network disagrees with ApexBot", "",
                  "Skipped: ApexBot's moves are only known in an `MDSX1` export, so pass one with `--data`.", ""]
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(lines), encoding="utf-8")


def run(args: argparse.Namespace) -> Path:
    if args.smoke:
        args.deals, args.n_envs, args.threads = min(args.deals, 8), 16, 2
        args.hidden, args.blocks, args.act_hidden, args.top = 64, 1, 32, 3
    seed_everything(args.seed)
    device = pick_device(args.device)
    data = SuphxDataset(args.data, args.max_samples) if args.data else None
    if args.checkpoint:
        model, payload = load_checkpoint(args.checkpoint, device)
        resolve_table(args, payload["meta"], model.config.num_players)
    elif args.smoke:
        args.players = args.players or (data.num_players if data else 2)
        args.ruleset = args.ruleset or (data.ruleset if data else "no_mercy")
        model = DealSuphxNet(ModelConfig(args.players, args.hidden, args.blocks, args.act_hidden)).to(device).eval()
    else:
        raise ValueError("--checkpoint is required")
    if args.no_arena and data is None:
        raise ValueError("--no-arena needs --data")
    if data is not None and (data.num_players, data.ruleset) != (args.players, args.ruleset):
        raise ValueError("--data comes from another ruleset or player count than the checkpoint")

    summary: Dict[str, Any] = {
        "checkpoint": args.checkpoint or "untrained", "ruleset": args.ruleset, "players": args.players,
        "budget": args.budget, "profile": args.profile, "deal_block": args.deal_block}
    if not args.no_arena:
        arena = PairedArena(args.ruleset, args.players, min(args.n_envs, args.deals * args.players), device,
                            threads=args.threads, seed=args.seed, budget=args.budget, profile=args.profile,
                            max_actions=args.max_actions, lib_path=args.lib, pin_memory=device.type == "cuda")
        try:
            result = arena.run(model, args.deals, args.deal_block, record=True)
        finally:
            arena.close()
        summary["arena"] = result.summary()
        summary["arena_quality"] = _quality(result.record)
    if data is not None:
        _, rows = data.split(args.val_fraction)
        rows = rows[~data.explored[rows]]
        record, moves = _replay(model, data, rows, args.batch_size, device)
        summary["data_quality"] = _quality(record)
        summary["discovery"] = discover(data, rows, record, moves, args.top)

    write_json(args.out / "eval_summary.json", summary)
    write_report(args.out / "eval_report.md", summary)
    if "arena" in summary:
        arena_row = summary["arena"]
        print(f"win rate {_pct(arena_row['win_rate'])}, over an equal player "
              f"{_pct_ci({'mean': arena_row['gain'], 'ci95': arena_row['gain_ci95']})}, "
              f"behind {_pct(arena_row['behind_win_rate'])}")
    print(args.out / "eval_report.md")
    return args.out / "eval_report.md"
