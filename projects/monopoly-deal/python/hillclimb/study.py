"""Thin, resumable wrapper around the `study` subcommand of the Rust binary."""

from __future__ import annotations

import datetime as dt
import fcntl
import hashlib
import json
import os
import shutil
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, Iterable, List, NamedTuple, Optional, Sequence

from .air_guard import CommandFailed, run_guarded
from .profiles import Format, Profile

Row = Dict[str, Any]


def write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with open(tmp, "w") as f:
        json.dump(value, f, indent=1)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def read_json(path: Path, default: Any = None) -> Any:
    if default is not None and not path.exists():
        return default
    return json.loads(path.read_text())


def append_jsonl(path: Path, rows: Iterable[Row]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = "".join(json.dumps(row) + "\n" for row in rows)
    with open(path, "ab+") as f:
        if f.tell() > 0:
            f.seek(-1, os.SEEK_END)
            if f.read(1) != b"\n":
                text = "\n" + text
        f.write(text.encode())
        f.flush()
        os.fsync(f.fileno())


def read_jsonl(path: Path) -> List[Row]:
    """Every complete line. A line cut short by a crash is dropped."""
    if not path.exists():
        return []
    rows = []
    for line in path.read_text().splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict):
            rows.append(row)
    return rows


def derive_seed(*parts: Any) -> int:
    digest = hashlib.sha256("/".join(map(str, parts)).encode()).digest()
    return int.from_bytes(digest[:6], "big")


def signature(value: Any) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()[:12]


class Result(NamedTuple):
    """Paired win-rate gain in points.

    `comeback` is the gain when the challenger takes over at the turn the seat falls behind. The
    simpler gain over deals where the base bot fell behind is biased: those deals were unlucky, so
    any change of play looks good on them.
    """

    gain: float
    se: float
    deals: int
    comeback: Optional[float] = None
    comeback_se: Optional[float] = None
    detail: Row = {}

    def wins(self, z: float) -> bool:
        return self.gain > z * self.se

    def comeback_wins(self, z: float) -> bool:
        return self.comeback is not None and self.comeback_se is not None and self.comeback > z * self.comeback_se

    def record(self) -> Row:
        out: Row = {"gain": self.gain, "se": self.se, "deals": self.deals}
        if self.comeback is not None:
            out.update(comeback=self.comeback, comeback_se=self.comeback_se)
        return {**self.detail, **out}


def parse_result(row: Row) -> Result:
    detail = {k: v for k, v in row.items() if k.startswith(("base_", "cand_", "either_"))}
    return Result(row["gain"], row["se"], row["deals"], row.get("fork_gain"), row.get("fork_se"), detail)


@dataclass(frozen=True)
class Scale:
    """How many deals each step plays. Seats per deal grow with players, so deals shrink."""

    screen: Dict[int, int] = field(default_factory=lambda: {2: 1500, 3: 1000, 4: 800})
    ideas: Dict[int, int] = field(default_factory=lambda: {2: 2500, 3: 1700, 4: 1300})
    rules: Dict[int, int] = field(default_factory=lambda: {2: 1500, 3: 1000, 4: 750})
    fair: Dict[int, int] = field(default_factory=lambda: {2: 1500, 3: 1200, 4: 1000})
    matrix: Dict[int, int] = field(default_factory=lambda: {2: 800, 3: 600, 4: 500})
    power: Dict[int, int] = field(default_factory=lambda: {2: 1200, 3: 800, 4: 600})
    self_play: int = 6000
    remove_all: int = 2500
    remove_one: int = 10000
    z: float = 1.5
    passes: int = 2
    anchor_every: int = 3
    # Keep every nth move of a pass. Only smoke runs thin the list.
    thin: int = 1

    @staticmethod
    def smoke(deals: int) -> "Scale":
        per = {2: deals, 3: deals, 4: deals}
        return Scale(
            screen=per, ideas=per, rules=per, fair=per, matrix=per, power=per,
            self_play=deals, remove_all=deals, remove_one=deals,
            z=0.0, passes=1, anchor_every=1, thin=9,
        )


class Workdir:
    """Paths and logs shared by every stage. Holds no reference to the binary."""

    def __init__(self, root: Path):
        self.root = root

    def champion(self, name: str, fmt: Format) -> Path:
        return self.root / "champions" / f"{name}_{fmt.key}.json"

    def state(self, name: str, fmt: Format) -> Path:
        return self.root / "state" / f"{name}_{fmt.key}.json"

    def log_file(self, name: str) -> Path:
        return self.root / f"{name}.jsonl"

    def lock(self) -> Any:
        """Holds the directory for this process, since two runs would share temp files."""
        self.root.mkdir(parents=True, exist_ok=True)
        handle = open(self.root / "lock", "w")
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise CommandFailed(f"another run is using {self.root}") from None
        return handle


class Lab(Workdir):
    def __init__(
        self,
        binary: Path,
        root: Path,
        threads: int,
        budget: int,
        seed: int,
        scale: Scale,
        time_limit: Optional[float],
        booking_file: Path,
        new_binary: bool = False,
        rollouts: int = 0,
    ):
        super().__init__(root)
        if any(c in str(root) for c in ',="\\'):
            raise CommandFailed("the workdir path may not contain a comma, equals sign, quote or backslash")
        self.threads, self.budget, self.rollouts, self.seed, self.scale = threads, budget, rollouts, seed, scale
        self.deadline = None if time_limit is None else time.monotonic() + time_limit
        self.booking_file = booking_file
        self.tmp = root / "tmp"
        self.tmp.mkdir(parents=True, exist_ok=True)
        self.binary = self._freeze(binary, new_binary)

    def _freeze(self, binary: Path, new_binary: bool) -> Path:
        """Copies the binary into the workdir, so a rebuild cannot change results mid-run."""
        if not binary.is_file():
            raise CommandFailed(f"no binary at {binary}")
        sha = hashlib.sha256(binary.read_bytes()).hexdigest()[:12]
        path = self.root / "manifest.json"
        want = {"binary": sha, "budget": self.budget, "rollouts": self.rollouts, "seed": self.seed}
        have = read_json(path, {})
        if have and have != want:
            only_binary = {**have, "binary": sha} == want
            if not (only_binary and new_binary):
                hint = "pass --new-binary to accept the rebuilt one, or " if only_binary else ""
                raise CommandFailed(f"{self.root} was started with {have}, not {want}: {hint}use another workdir")
        frozen = self.root / "bin" / f"study-{sha}"
        if not frozen.exists():
            frozen.parent.mkdir(exist_ok=True)
            partial = frozen.with_name(frozen.name + ".tmp")
            shutil.copy2(binary, partial)
            os.replace(partial, frozen)
        write_json(path, want)
        return frozen

    def log(self, message: str) -> None:
        line = f"{dt.datetime.now(dt.timezone.utc):%Y-%m-%d %H:%M:%SZ} {message}"
        print(line, file=sys.stderr, flush=True)
        with open(self.root / "log.txt", "a") as f:
            f.write(line + "\n")

    def run(
        self,
        experiment: str,
        fmt: Format,
        deals: int,
        seed: int,
        profile: Optional[Path] = None,
        only: Optional[str] = None,
        without: Sequence[str] = (),
    ) -> List[Row]:
        out = self.tmp / "out.jsonl"
        cmd = [
            str(self.binary), "study", experiment, fmt.ruleset, str(fmt.players), str(deals),
            str(self.threads), str(out), "--budget", str(self.budget), "--seed", str(seed),
        ]
        if self.rollouts > 0:
            cmd += ["--rollouts", str(self.rollouts)]
        if profile:
            cmd += ["--profile", str(profile)]
        if only:
            cmd += ["--only", only]
        if without:
            cmd += ["--without", ",".join(without)]
        run_guarded(cmd, out, self.tmp / "stderr.txt", self.booking_file, self.deadline, self.log)
        rows = [json.loads(line) for line in out.read_text().splitlines() if line.strip()]
        if not rows:
            raise CommandFailed(f"no rows from {' '.join(cmd)}")
        return rows

    def write_profile(self, name: str, profile: Profile) -> Path:
        path = self.tmp / f"{name}.json"
        write_json(path, profile)
        return path

    def challenge(
        self,
        fmt: Format,
        cur: Profile,
        challengers: Sequence[Profile],
        deals: int,
        seed: int,
        without: Sequence[str] = (),
        experiment: str = "challenge",
    ) -> List[Result]:
        """Gain of one seat switching from `cur` to each challenger while the rest keep `cur`."""
        cur_path = self.write_profile("cur", cur)
        paths = [self.write_profile(f"c{i}", c) for i, c in enumerate(challengers)]
        rows = self.run(experiment, fmt, deals, seed, cur_path, ",".join(map(str, paths)), without)
        by_name = {row["name"]: row for row in rows}
        missing = [p for p in paths if str(p) not in by_name]
        if missing:
            raise CommandFailed(f"{experiment} returned no row for {missing}")
        return [parse_result(by_name[str(p)]) for p in paths]


def games(fmt: Format, deals: int, challengers: int) -> int:
    """Games one challenge call plays: one base game per deal, then one per seat per challenger.

    A salvage challenge also replays the games where a seat fell behind, which is not counted.
    """
    return deals * (1 + fmt.players * challengers)
