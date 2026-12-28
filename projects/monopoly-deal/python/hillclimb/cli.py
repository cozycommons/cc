"""Entry point: `python3 -m python.hillclimb.cli <stage> --bin ... --workdir ...`."""

from __future__ import annotations

import argparse
import dataclasses
import signal
import sys
from pathlib import Path
from typing import List, Optional

from .air_guard import DEFAULT_BOOKING_FILE, CommandFailed, SliceOver, is_booked
from .climber import run_ideas, run_lineages, run_salvage
from .player_suite import run_suite
from .profiles import LINEAGES, Format, parse_formats
from .report import write_report
from .study import Lab, Scale, Workdir, read_json, read_jsonl

STAGES = {"ideas": run_ideas, "climb": run_lineages, "salvage": run_salvage}
EXIT_SLICE_OVER = 75
SMOKE_FORMATS = "no_mercy3"


def parse_args(argv: Optional[List[str]]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog="hillclimb", description=__doc__)
    parser.add_argument("stage", choices=[*STAGES, "suite", "all", "status", "report"])
    parser.add_argument("--workdir", type=Path, required=True, help="state, logs, champions and the report")
    parser.add_argument("--bin", type=Path, help="release build of md-arena (not needed for status and report)")
    parser.add_argument("--formats", help="all, or a list such as classic2,no_mercy3 (default all, one for --smoke)")
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--budget", type=int, default=40, help="plays the planner may consider per decision")
    parser.add_argument("--rollouts", type=int, default=0, help="IS-MCTS rollouts per decision (0 for fast planner)")
    parser.add_argument("--time-limit", type=float, help="seconds before stopping with exit code 75; rerun to continue")
    parser.add_argument("--seed", type=int, default=20_261_225)
    parser.add_argument("--passes", type=int, help="climb budget in passes over every weight (default 2)")
    parser.add_argument("--booking-file", type=Path, default=DEFAULT_BOOKING_FILE)
    parser.add_argument("--new-binary", action="store_true", help="continue a workdir with a rebuilt binary")
    parser.add_argument(
        "--rules-source", type=Path, default=Path(__file__).resolve().parents[2] / "src" / "study.rs",
        help="study.rs, read for rule names so the rules job can be split up",
    )
    parser.add_argument("--smoke", action="store_true", help="play a handful of deals in <workdir>/smoke")
    parser.add_argument("--smoke-deals", type=int, default=4)
    args = parser.parse_args(argv)
    try:
        args.formats = parse_formats(args.formats or (SMOKE_FORMATS if args.smoke else "all"))
    except ValueError as error:
        parser.error(str(error))
    if args.stage not in ("status", "report") and args.bin is None:
        parser.error(f"{args.stage} needs --bin")
    if (args.passes is not None and args.passes < 1) or args.smoke_deals < 2 or args.threads < 1:
        parser.error("--passes and --threads must be at least 1, --smoke-deals at least 2")
    args.workdir = (args.workdir / "smoke" if args.smoke else args.workdir).resolve()
    return args


def status(work: Workdir, formats: List[Format], booking_file: Path) -> None:
    print(f"booked: {'yes' if is_booked(booking_file) else 'no'}")
    screened = read_jsonl(work.log_file("ideas"))
    suite = read_jsonl(work.log_file("suite"))
    for fmt in formats:
        ideas = sum(row["format"] == fmt.key for row in screened)
        parts = [f"stage1 {'done' if work.champion('stage1', fmt).exists() else f'{ideas} ideas screened'}"]
        for name in (*LINEAGES, "champion"):
            state = read_json(work.state(name, fmt), {})
            if work.champion(name, fmt).exists():
                parts.append(f"{name} done")
            elif state:
                parts.append(f"{name} pass {state['pass'] + 1}, {state['games']:,} games, {state['accepted']} kept")
        parts.append(f"suite {sum(row['format'] == fmt.key for row in suite)} jobs")
        print(f"{fmt.key}: {'; '.join(parts)}")


def run(args: argparse.Namespace) -> None:
    if args.stage == "status":
        status(Workdir(args.workdir), args.formats, args.booking_file)
        return
    if args.stage == "report":
        print("\n".join(map(str, write_report(Workdir(args.workdir), args.formats))))
        return

    scale = Scale.smoke(args.smoke_deals) if args.smoke else Scale()
    if args.passes:
        scale = dataclasses.replace(scale, passes=args.passes)
    # Kept open for the whole run: closing it releases the directory.
    lock = Workdir(args.workdir).lock()
    lab = Lab(args.bin, args.workdir, args.threads, args.budget, args.seed, scale, args.time_limit,
              args.booking_file, args.new_binary, args.rollouts)
    for fmt in args.formats:
        for name, stage in STAGES.items():
            if args.stage in (name, "all"):
                stage(lab, fmt)
        if args.stage in ("suite", "all"):
            run_suite(lab, fmt, args.rules_source)
            write_report(lab, args.formats)
    lab.log(f"{args.stage} complete")
    if args.stage in ("suite", "all"):
        print(args.workdir / "dashboard.html")
    lock.close()


def main(argv: Optional[List[str]] = None) -> int:
    args = parse_args(argv)
    # Without this, a plain `kill` would leave the binary running through a booking.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    try:
        run(args)
    except SliceOver:
        print("time slice over, rerun the same command to continue", file=sys.stderr)
        return EXIT_SLICE_OVER
    except CommandFailed as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130
    return 0


if __name__ == "__main__":
    sys.exit(main())
