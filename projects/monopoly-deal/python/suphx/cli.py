"""Entry point: `python -m python.suphx.cli <stage> ...`, from `projects/monopoly-deal`."""

from __future__ import annotations

import argparse
import sys
from typing import List, Optional

from . import evaluate, pretrain, train_ppo, v2_check, v2_export, v2_scorecard, v2_train

STAGES = {
    "pretrain": (pretrain, "learn from an MDSX1 export of the champion's games"),
    "ppo": (train_ppo, "improve by playing ApexBot and past selves"),
    "eval": (evaluate, "held-out match, calibration, hand reading and disagreements"),
    "train-v2": (v2_train, "distil searched MDSX2 decisions into the v2 network"),
    "export-v2": (v2_export, "pack a v2 checkpoint into an MDSW2 file"),
    "check-v2": (v2_check, "validate MDSX2 shards and MDSW2 files"),
    "scorecard-v2": (v2_scorecard, "compare networks per kind of decision on held-out MDSX2 rows"),
}


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="suphx", description=__doc__)
    stages = parser.add_subparsers(dest="stage", required=True)
    for name, (module, text) in STAGES.items():
        module.add_args(stages.add_parser(name, help=text, description=module.__doc__,
                                          formatter_class=argparse.ArgumentDefaultsHelpFormatter))
    args = parser.parse_args(argv)
    try:
        STAGES[args.stage][0].run(args)
    except KeyboardInterrupt:
        return 130
    return 0


if __name__ == "__main__":
    sys.exit(main())
