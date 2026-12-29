"""Entry point: `python -m python.suphx.cli <stage> ...`, from `projects/monopoly-deal`."""

from __future__ import annotations

import argparse
import dataclasses
import importlib
import json
import sys
from pathlib import Path
from typing import Any, List, Optional

from . import evaluate, fast_rollout, pretrain, train_ppo, train_ppo_v3, v2_check, v2_export, v2_scorecard, v2_train
from . import paired_scale
from .common import write_json


def _load_cfr_subgame_lab() -> Any:
    try:
        return importlib.import_module(".cfr_subgame_lab", __package__)
    except ModuleNotFoundError as error:
        if error.name in ("cfr_subgame_lab", f"{__package__}.cfr_subgame_lab"):
            raise RuntimeError(
                "cfr_subgame_lab is not available in this checkout yet"
            ) from error
        raise


class _CfrLabStage:
    """Compare determinized search vs neural-leaf DCFR on Classic 2P JSN subgames."""

    @staticmethod
    def add_args(parser: argparse.ArgumentParser) -> None:
        parser.add_argument("--iterations", type=int, default=200, help="DCFR and CFR+ iterations per regime")
        parser.add_argument(
            "--json",
            nargs="?",
            const="-",
            default=None,
            metavar="PATH",
            help="print the benchmark summary as JSON (or write it to PATH)",
        )

    @staticmethod
    def run(args: argparse.Namespace) -> Any:
        if args.iterations <= 0:
            raise ValueError("--iterations must be above 0")
        lab = _load_cfr_subgame_lab()
        summary = lab.compare_determinized_vs_dcfr(iterations=args.iterations)
        payload = dataclasses.asdict(summary)
        if args.json == "-":
            print(json.dumps(payload, indent=2))
        elif args.json is not None:
            write_json(Path(args.json), payload)
            print(lab.format_benchmark_report(summary))
        else:
            print(lab.format_benchmark_report(summary))
        return summary


STAGES = {
    "pretrain": (pretrain, "learn from an MDSX1 export of the champion's games"),
    "ppo": (train_ppo, "improve by playing ApexBot and past selves"),
    "ppo-v3": (train_ppo_v3, "train an anchored MDSW3 league policy with MDSX3 replay"),
    "eval": (evaluate, "held-out match, calibration, hand reading and disagreements"),
    "paired-scale": (paired_scale, "lock and evaluate paired MDSW3 scaling experiments"),
    "train-v2": (v2_train, "distil searched MDSX2/MDSX3 decisions into the v2/v3 network"),
    "export-v2": (v2_export, "pack a v2/v3 checkpoint into an MDSW2/MDSW3 file"),
    "check-v2": (v2_check, "validate MDSX2/MDSX3 shards and MDSW2/MDSW3 files"),
    "scorecard-v2": (v2_scorecard, "compare networks per kind of decision on held-out MDSX2/MDSX3 rows"),
    "fast-rollout": (fast_rollout, "distil searched MDSX2/MDSX3 decisions into an MDFR1 fast rollout network"),
    "cfr-lab": (_CfrLabStage, "compare determinized search vs neural-leaf DCFR on Classic 2P JSN subgames"),
}


def main(argv: Optional[List[str]] = None) -> int:
    raw = sys.argv[1:] if argv is None else list(argv)
    if raw and raw[0] == "fast-rollout":
        try:
            return fast_rollout.main(raw[1:])
        except KeyboardInterrupt:
            return 130
    parser = argparse.ArgumentParser(prog="suphx", description=__doc__)
    stages = parser.add_subparsers(dest="stage", required=True)
    for name, (module, text) in STAGES.items():
        module.add_args(stages.add_parser(name, help=text, description=module.__doc__,
                                          formatter_class=argparse.ArgumentDefaultsHelpFormatter))
    args = parser.parse_args(raw)
    try:
        STAGES[args.stage][0].run(args)
    except KeyboardInterrupt:
        return 130
    return 0


if __name__ == "__main__":
    sys.exit(main())
