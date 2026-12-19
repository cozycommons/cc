"""Arcade staging auto-deploy pass, run by the host's scheduler on the machine that builds game packages.

    python deploy.py --games-repo PATH --state DIR --wsl-distro NAME --commons-checkout WSL_PATH [--player-active FILE]

1. Skips the whole pass while the player-active marker is fresh, so no build or WSL call disturbs a game.
2. Refreshes the staging scripts checkout (`stack.py refresh origin/main`) and re-runs once if the scripts changed.
3. arcade-games: fetches, fast-forwards main only when the checkout is clean and on main, builds the
   package with sdk/release.py at low priority when main moved, and publishes it to staging.
4. Commons: runs `stack.py deploy origin/main` in WSL, which rebuilds and restarts only when main moved.
5. Writes watchdog.json: lag is true when either deployed SHA differs from its origin/main, or the pass failed.
Only the current and previous game packages are kept.
"""
import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path

BELOW_NORMAL = getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0)
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
FLAGS = BELOW_NORMAL | NO_WINDOW
PLAYER_ACTIVE_SECONDS = 3 * 3600


def run(*args, cwd=None, timeout=300, env=None) -> str:
    return subprocess.run(args, cwd=cwd, text=True, capture_output=True, check=True, timeout=timeout,
                          env=env, creationflags=FLAGS).stdout.strip()


def log(state: Path, message: str) -> None:
    with (state / "deploy.log").open("a", encoding="utf-8") as handle:
        handle.write(time.strftime("%Y-%m-%dT%H:%M:%S") + " " + message + "\n")


def write_json(path: Path, value: dict) -> None:
    temporary = path.with_name(path.name + ".next")
    temporary.write_text(json.dumps(value, indent=1))
    os.replace(temporary, path)


def update_games(repo: Path, state: Path, wsl: list[str], stack: str) -> dict:
    run("git", "fetch", "--quiet", "origin", cwd=repo)
    main = run("git", "rev-parse", "origin/main", cwd=repo)
    clean = not run("git", "status", "--porcelain", cwd=repo)
    branch = run("git", "rev-parse", "--abbrev-ref", "HEAD", cwd=repo)
    if clean and branch == "main":
        run("git", "merge", "--ff-only", "--quiet", "origin/main", cwd=repo)
    head = run("git", "rev-parse", "HEAD", cwd=repo)
    record = json.loads((state / "games.json").read_text()) if (state / "games.json").exists() else {}
    if head != record.get("sha"):
        package = state / f"arcade-games-{head[:12]}.tar.gz"
        if not package.exists():
            partial = package.with_name(package.name + ".part.tar.gz")
            environment = dict(os.environ, PYTHONUTF8="1")
            run(sys.executable, "sdk/release.py", "--out", str(partial), cwd=repo, timeout=3600, env=environment)
            os.replace(partial, package)
        windows = str(package.resolve())
        mounted = "/mnt/" + windows[0].lower() + windows[2:].replace("\\", "/")
        run(*wsl, "python3", stack, "publish", mounted, "--label", f"arcade-games@{head[:12]}", timeout=900)
        write_json(state / "games.json", {"sha": head, "package": package.name, "previous": record.get("package"),
                                          "at": time.strftime("%Y-%m-%dT%H:%M:%S")})
        keep = {package.name, record.get("package")}
        for old in state.glob("arcade-games-*.tar.gz"):
            if old.name not in keep:
                old.unlink()
        log(state, f"games published {head[:12]}")
    return {"deployed": head, "main": main, "clean": clean, "branch": branch}


def refresh_scripts(wsl: list[str], stack: str, state: Path) -> bool:
    """Fast-forward the staging checkout; return True if scripts changed and this process should re-run."""
    if os.environ.get("ARCADE_STAGING_REEXEC") == "1":
        return False
    refreshed = json.loads(run(*wsl, "python3", stack, "refresh", "origin/main", timeout=300).splitlines()[-1])
    if refreshed.get("scripts_changed"):
        log(state, f"scripts refreshed {refreshed['harness'][:12]}; re-running pass")
        return True
    return False


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--games-repo", type=Path, required=True)
    parser.add_argument("--state", type=Path, required=True)
    parser.add_argument("--wsl-distro", required=True)
    parser.add_argument("--commons-checkout", required=True, help="WSL path of the cozy-commons checkout to run from")
    parser.add_argument("--player-active", type=Path)
    args = parser.parse_args()
    args.state.mkdir(parents=True, exist_ok=True)
    marker = args.player_active
    if marker and marker.exists() and time.time() - marker.stat().st_mtime < PLAYER_ACTIVE_SECONDS:
        log(args.state, "skipped: player active")
        return
    wsl = ["wsl.exe", "-d", args.wsl_distro, "--", "nice", "-n", "10"]
    stack = args.commons_checkout.rstrip("/") + "/scripts/arcade-staging/stack.py"
    report = {"checked_at": time.time()}
    try:
        if refresh_scripts(wsl, stack, args.state):
            reexec_env = dict(os.environ, ARCADE_STAGING_REEXEC="1")
            result = subprocess.run([sys.executable, *sys.argv], env=reexec_env, creationflags=FLAGS)
            raise SystemExit(result.returncode)
        report["games"] = update_games(args.games_repo, args.state, wsl, stack)
        commons = json.loads(run(*wsl, "python3", stack, "deploy", "origin/main", timeout=1800).splitlines()[-1])
        report["commons"] = {"deployed": commons["commons"], "main": commons["commons_main"],
                             "harness": commons["harness"], "harness_clean": commons["harness_clean"]}
        report["lag"] = (report["games"]["deployed"] != report["games"]["main"]
                         or report["commons"]["deployed"] != report["commons"]["main"])
        log(args.state, f"ok commons={commons['commons'][:12]} games={report['games']['deployed'][:12]} lag={report['lag']}")
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        detail = getattr(error, "stderr", None) or getattr(error, "output", None) or ""
        report.update(lag=True, error=(str(error) + " " + str(detail))[-1500:])
        log(args.state, "FAILED " + report["error"].replace("\n", " ")[:600])
    write_json(args.state / "watchdog.json", report)
    if report["lag"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
