"""Exports one `MDSX2` or `MDSX3` dataset on many short-lived Boat VMs. Needs only the standard library.

Run it as `python -m python.suphx.v2_fleet_export`. Each shard gets its own VM and its own range of game ids
under one seed, so no two shards share a deal. Rig is asked before every fork, and without its yes nothing is
forked. A VM is stopped, which erases it, as soon as its shard is on this machine and the SHA-256 matches.
Finished shards are listed in `manifest.json`: run the same command again to fetch only what is missing.
"""

from __future__ import annotations

import argparse
import atexit
import collections
import hashlib
import json
import os
import re
import shlex
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor, wait
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Deque, Dict, List, Optional, Sequence

REMOTE = "/home/user/md-export"
RULESETS = ("classic", "no_mercy")
COMMAND = ("export-gen2 {ruleset} {players} {games} {threads} {out} --model {model} --seed {seed} "
           "--first-game {first_game}")
BUILD = "cargo build --release --locked --bin md-arena"
MAX_GAME_ID = 2**32 - 1
OBS_VERSIONS = (2, 3)
# `export-suphx` made the v1 training deals 0 to 14,999 with seed 20261226, and both exporters deal the same game
# for the same seed and id. Reusing it would validate v2 on deals its v1 warm start was trained on.
# Gen 3 (`--obs-version 3`) uses fresh disjoint seed 20261229 so its shards never collide with v1 or v2 deals.
DEFAULT_SEED = 20_261_228
DEFAULT_SEED_V3 = 20_261_229
DEFAULT_SEEDS = {2: DEFAULT_SEED, 3: DEFAULT_SEED_V3}
STOP_MARGIN = 300
DOWNLOADS = 3
FAILED, NOT_ADMITTED, INTERRUPTED = 1, 75, 130

SCRIPT = """#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
sha256sum -c inputs.sha256
{prepare}
command -v zstd >/dev/null || sudo apt-get install -y zstd
timeout {seconds} "$BIN" {command} > report.txt
zstd -3 -q -f -T0 --rm {shard_file} -o {shard_zst}
sha256sum {shard_zst} > shard.sha256
"""


class BoatError(RuntimeError):
    def __init__(self, message: str, code: str = "", retry_after: float = 60.0):
        super().__init__(message)
        self.code, self.retry_after = code, retry_after


class Refused(RuntimeError):
    """Rig does not want another VM now."""


class Stopped(RuntimeError):
    """This program was told to stop."""


@dataclass(frozen=True)
class Shard:
    name: str
    first_game: int
    games: int


def shard_ext(obs_version: int) -> str:
    if obs_version not in OBS_VERSIONS:
        raise ValueError(f"--obs-version must be one of {OBS_VERSIONS}, not {obs_version}")
    return f"mdsx{obs_version}"


def resolved_seed(args: argparse.Namespace) -> int:
    obs_version = getattr(args, "obs_version", 2)
    if obs_version not in OBS_VERSIONS:
        raise ValueError(f"--obs-version must be one of {OBS_VERSIONS}, not {obs_version}")
    return DEFAULT_SEEDS[obs_version] if args.seed is None else args.seed


def plan_shards(ruleset: str, players: int, games: int, shards: int, seed: int, first_game: int,
                obs_version: int = 2) -> List[Shard]:
    """Splits the games into neighbouring id ranges whose sizes differ by at most one."""
    ext = shard_ext(obs_version)
    if not 1 <= shards <= games:
        raise ValueError("--shards must be between 1 and --games")
    if first_game < 0 or first_game + games > MAX_GAME_ID:
        raise ValueError("game ids must fit in 32 bits")
    out, at = [], first_game
    for i in range(shards):
        size = games // shards + (i < games % shards)
        out.append(Shard(f"{ruleset}-{players}p-s{seed}-g{at:09d}-n{size}.{ext}.zst", at, size))
        at += size
    return out


def file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        while chunk := handle.read(1 << 20):
            digest.update(chunk)
    return digest.hexdigest()


def _write_atomic(path: Path, text: str) -> None:
    partial = path.with_name(path.name + ".partial")
    partial.write_text(text, encoding="utf-8")
    os.replace(partial, path)


class StartLimiter:
    """Spaces out VM starts so that no rolling window holds more than its limit."""

    def __init__(self, limits: Dict[float, int], clock: Callable[[], float] = time.monotonic):
        self.limits, self.clock = limits, clock
        self.starts: Deque[float] = collections.deque()

    def delay(self) -> float:
        now = self.clock()
        while self.starts and now - self.starts[0] >= max(self.limits):
            self.starts.popleft()
        return max([0.0, *(self.starts[-most] + window - now for window, most in self.limits.items()
                           if len(self.starts) >= most)])

    def note(self) -> None:
        self.starts.append(self.clock())


def ask_rig(url: str, project: str) -> None:
    """Raises `Refused` unless Rig clearly allows one more fork. No answer counts as a no."""
    query = urllib.parse.urlencode({"project": project, "kind": "dev", "need_vms": 1})
    try:
        with urllib.request.urlopen(f"{url.rstrip('/')}/api/boat/admit?{query}", timeout=10) as answer:
            said = json.load(answer)
    except (OSError, ValueError) as error:
        raise Refused(f"no usable answer from Rig ({type(error).__name__})") from error
    if not isinstance(said, dict) or said.get("admit") is not True:
        raise Refused(str(isinstance(said, dict) and said.get("reason") or "no reason given"))
    if said.get("fork_admit", True) is not True:
        raise Refused(str(said.get("fork_reason") or said.get("reason") or "no reason given"))


class Boat:
    """Runs the `boat` command. Output goes through files, so neither side can block on a full pipe."""

    def __init__(self, program: Sequence[str], stopping: threading.Event):
        self.program, self.stopping = list(program), stopping

    def call(self, *args: str, timeout: float = 300.0, watch: Optional[Callable[[str], None]] = None,
             finish: bool = False) -> str:
        """Returns stdout. `watch` sees it as it grows. Only `finish` calls outlive a stop signal.

        `--json` goes first, since `boat exec` hands on whatever follows its command.
        """
        own_group = {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == "nt" else \
            {"start_new_session": True}
        with tempfile.TemporaryDirectory() as scratch:
            out, err = Path(scratch, "out"), Path(scratch, "err")
            with open(out, "wb") as out_handle, open(err, "wb") as err_handle:
                child = subprocess.Popen([*self.program, "--json", *args], stdin=subprocess.DEVNULL,
                                         stdout=out_handle, stderr=err_handle, **own_group)
            deadline, why = time.monotonic() + timeout, None
            try:
                while child.poll() is None and why is None:
                    if self.stopping.is_set() and not finish:
                        why = Stopped("stopped")
                    elif time.monotonic() > deadline:
                        why = BoatError(f"boat {args[0]} took longer than {timeout:.0f} s")
                    else:
                        time.sleep(0.05)
                    if watch:
                        watch(out.read_text("utf-8", "replace"))
            finally:
                if child.poll() is None:
                    child.terminate()
                    try:
                        child.wait(5)
                    except subprocess.TimeoutExpired:
                        child.kill()
                        child.wait()
            text = out.read_text("utf-8", "replace")
            if watch:
                watch(text)
            if why:
                raise why
            if child.returncode:
                raise _boat_error(args[0], child.returncode, text + err.read_text("utf-8", "replace"))
            return text


def _json_lines(text: str) -> List[Dict[str, Any]]:
    found = []
    for line in text.splitlines():
        try:
            value = json.loads(line)
        except ValueError:
            continue
        if isinstance(value, dict):
            found.append(value)
    return found


def _boat_error(command: str, code: int, text: str) -> BoatError:
    said: Dict[str, Any] = {}
    for line in _json_lines(text):
        said.update(line)
    names = " ".join(str(said.get(k, "")) for k in ("code", "error"))
    kind = "rate_limited" if "rate_limited" in names else str(said.get("code") or "")
    return BoatError(f"boat {command} exited with {code}: {text.strip()[-1500:]}", kind,
                     float(said.get("retryAfterSeconds") or 60.0))


class Fleet:
    def __init__(self, args: argparse.Namespace, shards: List[Shard], boat: Boat, limiter: StartLimiter):
        self.args, self.shards, self.boat, self.limiter = args, shards, boat, limiter
        self.run_id = uuid.uuid4().hex[:12]
        self.retries = args.retries
        self.live: Dict[str, str] = {}
        self.forked = False
        self.lock = threading.Lock()
        self.launch = threading.Lock()
        self.refusal: Optional[str] = None
        self.manifest_path = args.out / "manifest.json"
        self.inputs = {"model.mdsw": args.model, ("source.tar" if args.source else "md-arena"):
                       args.source or args.binary}
        self.hashes = {name: file_sha256(path) for name, path in self.inputs.items()}
        self.obs_version = getattr(args, "obs_version", 2)
        self.plan = {"ruleset": args.ruleset, "players": args.players, "games": args.games, "shards": args.shards,
                     "obs_version": self.obs_version, "seed": resolved_seed(args), "first_game": args.first_game,
                     "command": export_command(args), "inputs": self.hashes}
        self.manifest: Dict[str, Any] = {"plan": self.plan, "shards": {}}

    def say(self, text: str) -> None:
        print(f"[{time.strftime('%H:%M:%S')}] {text}", flush=True)

    def missing(self) -> List[Shard]:
        """Loads the manifest of an earlier run and returns the shards that still have to be made."""
        self.args.out.mkdir(parents=True, exist_ok=True)
        if self.manifest_path.exists():
            old = json.loads(self.manifest_path.read_text("utf-8"))
            old_plan = {"obs_version": 2, **old["plan"]}
            changed = [k for k, v in self.plan.items() if old_plan.get(k) != v]
            if changed:
                raise ValueError(f"{self.args.out} holds another export ({', '.join(changed)} differ), "
                                 "choose another --out")
            self.manifest = old
        done = self.manifest["shards"]
        for name in list(done):
            path = self.args.out / name
            if not path.exists() or file_sha256(path) != done[name]["sha256"]:
                del done[name]
        return [s for s in self.shards if s.name not in done]

    def _pause(self, seconds: float) -> None:
        if self.boat.stopping.wait(seconds):
            raise Stopped("stopped")

    def _admit(self) -> None:
        """Waits for a free start and asks Rig. Its first refusal holds for the rest of the run."""
        if self.refusal is None:
            self._pause(self.limiter.delay())
            try:
                return ask_rig(self.args.rig_url, self.args.project)
            except Refused as error:
                self.refusal = str(error)
                self.say(f"Rig refuses new VMs: {error}")
        raise Refused(self.refusal)

    def _reserve_budget(self) -> None:
        """Under the launch lock, charge a full TTL even for interrupted paired-scale runs."""
        ledger = self.args.out / "boat-budget.json"
        now = time.time()
        history = json.loads(ledger.read_text("utf-8")) if ledger.exists() else []
        recent = [(at, ttl) for at, ttl in history if at + ttl + 86400 > now]
        if sum(ttl for _, ttl in recent) + self.args.ttl > 36000 or len(self.live) >= 2:
            self.refusal = "paired Boat budget exhausted"
            self.say(self.refusal)
            raise Refused(self.refusal)
        _write_atomic(ledger, json.dumps([*recent, (now, self.args.ttl)]))

    def _fork(self, shard: Shard) -> str:
        """Starts a VM and waits until it is ready. The next fork may ask Rig once this VM exists."""
        ids: List[str] = []
        turn = threading.Lock()

        def created(text: str) -> None:
            for event in _json_lines(text):
                vm = event.get("id")
                if isinstance(vm, str) and vm != self.args.template and vm not in ids:
                    ids.append(vm)
                    with self.lock:
                        self.live[vm] = shard.name
            if ids and turn.acquire(blocking=False):
                self.launch.release()

        while True:
            self.launch.acquire()
            try:
                self._admit()
                if getattr(self.args, "paired_budget", False):
                    self._reserve_budget()
                self.limiter.note()
                self.forked = True
                self.boat.call(*fork_command(self.args, self.run_id), timeout=600, watch=created)
            except BoatError as error:
                if error.code != "rate_limited" or ids or error.retry_after > 3600:
                    raise
                self.say(f"{shard.name}: Boat's start limit is full, waiting {error.retry_after:.0f} s")
                self._pause(error.retry_after)
                continue
            finally:
                if turn.acquire(blocking=False):
                    self.launch.release()
                    turn.release()
            if len(ids) != 1:
                raise BoatError(f"boat fork named {len(ids)} VMs instead of one")
            return ids[0]

    def _stop(self, vm: str) -> None:
        """The forks have no snapshots, so a stop erases them."""
        for wait_s in (1.0, 3.0, None):
            try:
                self.boat.call("stop", vm, timeout=120, finish=True)
                with self.lock:
                    self.live.pop(vm, None)
                return
            except (BoatError, OSError) as error:
                if wait_s is None:
                    self.say(f"could not stop {vm}: {error}")
                else:
                    time.sleep(wait_s)

    def _download(self, vm: str, shard: Shard) -> Dict[str, Any]:
        """Always through `boat files get`: binary data piped over stdout has arrived damaged before."""
        partial = self.args.out / (shard.name + ".partial")
        with tempfile.TemporaryDirectory() as scratch:
            def small(name: str) -> str:
                self.boat.call("files", "get", vm, f"{REMOTE}/{name}", str(Path(scratch, name)))
                return Path(scratch, name).read_text("utf-8")

            want = small("shard.sha256").split()[0]
            if not re.fullmatch(r"[0-9a-f]{64}", want):
                raise BoatError("the VM sent no usable SHA-256")
            reports = _json_lines(small("report.txt"))
        facts = reports[-1] if reports else {}
        if facts.get("games", shard.games) != shard.games or facts.get("samples") == 0:
            raise BoatError(f"the exporter reported {facts} for {shard.games} games")
        shard_zst = f"shard.{shard_ext(self.obs_version)}.zst"
        try:
            for turn in range(DOWNLOADS):
                partial.unlink(missing_ok=True)
                self.boat.call("files", "get", vm, f"{REMOTE}/{shard_zst}", str(partial), timeout=1800)
                if partial.exists() and file_sha256(partial) == want:
                    os.replace(partial, self.args.out / shard.name)
                    return {"first_game": shard.first_game, "games": shard.games, "samples": facts.get("samples"),
                            "bytes": (self.args.out / shard.name).stat().st_size, "sha256": want}
                self.say(f"{shard.name}: SHA-256 mismatch, download {turn + 1} of {DOWNLOADS}")
        finally:
            partial.unlink(missing_ok=True)
        raise BoatError(f"SHA-256 still differs after {DOWNLOADS} downloads")

    def _attempt(self, shard: Shard) -> None:
        try:
            vm = self._fork(shard)
            self.say(f"{shard.name}: running on {vm}")
            self.boat.call("files", "mkdir", vm, REMOTE)
            with tempfile.TemporaryDirectory() as scratch:
                texts = {"run.sh": run_script(self.args, shard),
                         "inputs.sha256": "".join(f"{h}  {name}\n" for name, h in self.hashes.items())}
                for name, text in texts.items():
                    Path(scratch, name).write_text(text, encoding="utf-8", newline="\n")
                for name, path in {**self.inputs, **{name: Path(scratch, name) for name in texts}}.items():
                    self.boat.call("files", "put", vm, str(path), f"{REMOTE}/{name}", timeout=900)
            limit = self.args.ttl - STOP_MARGIN
            self.boat.call("exec", "--timeout", str(limit), vm, f"bash {REMOTE}/run.sh", timeout=limit + 60)
            facts = self._download(vm, shard)
        finally:
            with self.lock:
                mine = [vm for vm, name in self.live.items() if name == shard.name]
            for vm in mine:
                self._stop(vm)
        with self.lock:
            self.manifest["shards"][shard.name] = facts
            _write_atomic(self.manifest_path, json.dumps(self.manifest, indent=2) + "\n")
            done = len(self.manifest["shards"])
        self.say(f"{shard.name}: verified, {facts['bytes'] / 1e6:.1f} MB, {done} of {len(self.shards)} done")

    def make(self, shard: Shard) -> str:
        while True:
            try:
                self._attempt(shard)
                return "done"
            except Stopped:
                return "stopped"
            except Refused:
                return "not admitted"
            except (BoatError, OSError) as error:
                with self.lock:
                    again = self.retries > 0
                    self.retries -= again
                self.say(f"{shard.name}: {'retrying on a new VM' if again else 'failed'}: {error}")
                if not again:
                    return "failed"

    def cleanup(self) -> List[str]:
        """Stops every VM of this run, also one whose fork was cut off before it told its id."""
        if not self.forked:
            return []
        left = list(self.live)
        for look in range(4):
            try:
                text = self.boat.call("list", "--label", f"run={self.run_id}", "--filter", "rp", timeout=60,
                                      finish=True)
                left = [box["id"] for box in json.loads(text)["sandboxes"]]
            except (BoatError, OSError, ValueError, KeyError, TypeError) as error:
                self.say(f"could not list the VMs of this run: {error}")
                left = list(self.live)
            if not left and (look or not self.boat.stopping.is_set()):
                break
            for vm in left:
                self._stop(vm)
            time.sleep(1.0)
        self.forked = bool(left)
        if left:
            self.say(f"STILL RUNNING, stop by hand or they end after --ttl {self.args.ttl} s: {' '.join(left)}")
        return left


def export_command(args: argparse.Namespace) -> str:
    base = args.export_command.strip()
    flags = args.export_flags.strip()
    obs_version = getattr(args, "obs_version", 2)
    parts = [base]
    if obs_version == 3:
        combined = f"{base} {flags}"
        try:
            tokens = shlex.split(combined)
        except ValueError:
            tokens = combined.split()
        if "--v3" not in tokens:
            parts.append("--v3")
    if flags:
        parts.append(flags)
    return " ".join(p for p in parts if p)


def fork_command(args: argparse.Namespace, run_id: str) -> List[str]:
    obs_version = getattr(args, "obs_version", 2)
    labels = ("ephemeral=1", f"job=md-export-v{obs_version}", f"project={args.project}", f"run={run_id}")
    return ["fork", args.template, "--no-snapshots", "--ttl", str(args.ttl),
            *(part for label in labels for part in ("--label", label)), "--wait"]


def run_script(args: argparse.Namespace, shard: Shard) -> str:
    ext = shard_ext(getattr(args, "obs_version", 2))
    shard_file = f"shard.{ext}"
    shard_zst = f"{shard_file}.zst"
    command = export_command(args).format(
        ruleset=args.ruleset, players=args.players, games=shard.games, first_game=shard.first_game,
        seed=resolved_seed(args), threads=args.threads or '"$(nproc)"', out=shard_file, model="model.mdsw")
    if args.source:
        prepare = ('[ ! -f "$HOME/.cargo/env" ] || . "$HOME/.cargo/env"\nmkdir -p source\n'
                   "tar -xf source.tar -C source\n"
                   f"(cd source && {args.build})\nBIN={shlex.quote('./source/' + args.built_binary)}")
    else:
        prepare = "chmod +x md-arena\nBIN=./md-arena"
    return SCRIPT.format(prepare=prepare, seconds=args.ttl - STOP_MARGIN - 60, command=command,
                         shard_file=shard_file, shard_zst=shard_zst)


def check_binary(path: Path) -> None:
    """Catches a macOS or ARM build before any VM is started."""
    head = path.read_bytes()[:20]
    if len(head) < 20 or head[:4] != b"\x7fELF" or struct.unpack_from("<H", head, 18)[0] != 62:
        raise ValueError(f"{path} is not a Linux x86-64 binary")


def check_model(path: Path, ruleset: str, players: int) -> None:
    head = path.read_bytes()[:9]
    if len(head) < 9 or head[:4] != b"MDSW" or (head[6], head[7]) != (RULESETS.index(ruleset), players):
        raise ValueError(f"{path} is not an MDSW model for {players}-player {ruleset}")


def add_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("ruleset", choices=RULESETS)
    parser.add_argument("players", type=int, choices=(2, 3, 4))
    parser.add_argument("games", type=int, help="games over all shards")
    parser.add_argument("--shards", type=int, default=12, help="one VM each")
    parser.add_argument("--parallel", type=int, help="VMs at a time (default: all shards)")
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--binary", type=Path, help="md-arena built for Linux x86-64")
    source.add_argument("--source", type=Path, help="tar of the crate, built on every VM")
    parser.add_argument("--build", default=BUILD, help="build command for --source")
    parser.add_argument("--built-binary", default="target/release/md-arena")
    parser.add_argument("--model", type=Path, required=True, help="MDSW file that plays and labels")
    parser.add_argument("--out", type=Path, required=True, help="directory for the shards and manifest.json")
    parser.add_argument("--obs-version", type=int, choices=OBS_VERSIONS, default=2,
                        help="observation schema version: 2 writes .mdsx2 (default seed 20261228), "
                             "3 passes --v3 and writes .mdsx3 (default seed 20261229)")
    parser.add_argument("--seed", type=int, default=None,
                        help="one seed for all shards (default: 20261228 for v2, 20261229 for v3; "
                             "20261226 would repeat the v1 training deals)")
    parser.add_argument("--first-game", type=int, default=0,
                        help="first game id; start after an older export to add new deals under the same seed")
    parser.add_argument("--export-command", default=COMMAND, help="md-arena arguments with placeholders")
    parser.add_argument("--export-flags", default="", help='added to the command, such as "--engine gen2 --eps 0.05"')
    parser.add_argument("--threads", type=int, default=0, help="per VM (0: every core)")
    parser.add_argument("--template", default=os.environ.get("MD_BOAT_TEMPLATE"),
                        help="Boat VM to fork (or $MD_BOAT_TEMPLATE)")
    parser.add_argument("--rig-url", default=os.environ.get("RIG_URL") or os.environ.get("RIG_API"),
                        help="Rig address that admits each fork (or $RIG_URL, $RIG_API)")
    parser.add_argument("--project", default="cozy-commons", help="who asks Rig")
    parser.add_argument("--ttl", type=int, default=3600, help="seconds until Boat stops a VM by itself")
    parser.add_argument("--retries", type=int, default=3, help="replacement VMs over the whole run")
    parser.add_argument("--starts-per-hour", type=int, default=60)
    parser.add_argument("--starts-per-minute", type=int, default=12)
    parser.add_argument("--paired-budget", action="store_true",
                        help="account for at most ten VM-hours per day across resumes in this directory")
    parser.add_argument("--dry-run", action="store_true", help="print the commands; ask, start and write nothing")


def dry_run(args: argparse.Namespace, shards: List[Shard]) -> None:
    args.template = args.template or "TEMPLATE"
    shard_zst = f"shard.{shard_ext(getattr(args, 'obs_version', 2))}.zst"
    print(f"{args.games:,} games on {len(shards)} VMs, at most {len(shards) * args.ttl / 3600:.1f} VM-hours "
          f"without retries\nBefore every fork: GET /api/boat/admit?project={args.project} must allow it\n")
    print(shlex.join(["boat", "--json", *fork_command(args, "RUN_ID")]))
    print(f"boat files put VM {args.binary or args.source} {args.model} -> {REMOTE}\n"
          f"boat exec --timeout {args.ttl - STOP_MARGIN} VM 'bash {REMOTE}/run.sh'\n"
          f"boat files get VM {REMOTE}/{shard_zst}, compare SHA-256\nboat stop VM\n")
    print(f"run.sh of the first shard:\n{run_script(args, shards[0])}")
    for shard in shards:
        print(f"{shard.name}: games {shard.first_game} to {shard.first_game + shard.games - 1}")


def run(args: argparse.Namespace, program: Sequence[str] = ("boat",)) -> int:
    obs_version = getattr(args, "obs_version", 2)
    seed = resolved_seed(args)
    shards = plan_shards(args.ruleset, args.players, args.games, args.shards, seed, args.first_game, obs_version)
    if args.ttl < 900:
        raise ValueError("--ttl must be at least 900")
    if min(args.starts_per_hour, args.starts_per_minute, len(shards) if args.parallel is None else args.parallel) < 1:
        raise ValueError("--parallel and the start limits must be at least 1")
    try:
        run_script(args, shards[0])
    except (KeyError, IndexError) as error:
        raise ValueError(f"--export-command has an unknown placeholder {error}") from error
    if args.dry_run:
        dry_run(args, shards)
        return 0
    if not args.template or not args.rig_url:
        raise ValueError("pass --template and --rig-url")
    if args.binary:
        check_binary(args.binary)
    check_model(args.model, args.ruleset, args.players)
    stopping = threading.Event()
    fleet = Fleet(args, shards, Boat(program, stopping),
                  StartLimiter({60.0: args.starts_per_minute, 3600.0: args.starts_per_hour}))
    todo = fleet.missing()
    old = {}
    for name in ("SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"):
        if hasattr(signal, name) and threading.current_thread() is threading.main_thread():
            old[getattr(signal, name)] = signal.signal(getattr(signal, name), lambda *_: stopping.set())
    atexit.register(fleet.cleanup)
    try:
        with ThreadPoolExecutor(args.parallel or len(shards)) as pool:
            jobs = {pool.submit(fleet.make, shard): shard for shard in todo}
            try:
                while wait(jobs, 0.2).not_done:
                    pass
            except BaseException:
                stopping.set()
                raise
        ends = collections.Counter(job.result() for job in jobs)
    finally:
        left = fleet.cleanup()
        atexit.unregister(fleet.cleanup)
        for number, handler in old.items():
            signal.signal(number, handler)
    fleet.say(f"{len(shards) - len(todo) + ends['done']} of {len(shards)} shards in {args.out}"
              + "".join(f", {n} {end}" for end, n in ends.items() if end != "done"))
    if stopping.is_set():
        return INTERRUPTED
    if left or ends["failed"]:
        return FAILED
    return NOT_ADMITTED if ends["not admitted"] else 0


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="v2_fleet_export", description=__doc__,
                                     formatter_class=argparse.ArgumentDefaultsHelpFormatter)
    add_args(parser)
    args = parser.parse_args(argv)
    try:
        return run(args)
    except ValueError as error:
        parser.error(str(error))


if __name__ == "__main__":
    sys.exit(main())
