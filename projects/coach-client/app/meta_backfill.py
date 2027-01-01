"""Refresh the existing corpus by match ID. Rerun this command to resume."""

from __future__ import annotations

import contextlib
import gzip
import json
import time
import traceback
from pathlib import Path

from meta import lobby_tier
from meta_ingest import COMPACT_VERSION, IMMORTAL, KAYO, MIN_INTERVAL, Client, write_compact
from server import DATA, REPLAY_POLL_SECONDS, games_running


def wait_for_games() -> None:
    if not games_running():
        return
    print("Paused until VALORANT and Counter-Strike close.", flush=True)
    while games_running():
        time.sleep(REPLAY_POLL_SECONDS)
    print("Games closed. Resuming.", flush=True)


def pending(root: Path) -> tuple[int, list[tuple[Path, str, str]]]:
    files = sorted((root / "matches").glob("*.json.gz"))
    jobs = []
    for path in files:
        with gzip.open(path, "rt", encoding="utf-8") as stream:
            match = json.load(stream)
        if match.get("compact_version", 0) >= COMPACT_VERSION:
            continue
        md = match["metadata"]
        high = (lobby_tier(match) or 0) >= IMMORTAL
        kayo = any(p["agent"]["name"] == KAYO for p in match["players"])
        jobs.append((not high, not kayo, path, md.get("region") or "na", md["match_id"]))
    return len(files), [(path, region, mid) for _, _, path, region, mid in sorted(jobs)]


def backfill(root: Path) -> int:
    wait_for_games()
    total, todo = pending(root)
    done = total - len(todo)
    print(f"{done}/{total} compact matches ready. At least {len(todo) * MIN_INTERVAL / 60:.0f} min of rate budget left.",
          flush=True)
    # One request in flight. The same rate budget and retry rules as the crawler.
    client = Client(4 * len(todo), before_get=wait_for_games)
    begin = time.monotonic()
    for i, (path, region, mid) in enumerate(todo, 1):
        response = client.get(f"/valorant/v4/match/{region}/{mid}")
        match = (response or {}).get("data") or {}
        if (match.get("metadata") or {}).get("match_id") != mid or not match.get("players") or not match.get("kills"):
            print(f"Could not refresh {mid}. Kept the existing file.", flush=True)
        else:
            wait_for_games()
            try:
                write_compact(path, match)
            except (OSError, KeyError, TypeError, ValueError) as err:
                print(f"Could not replace {mid}: {err}. Kept the existing file.", flush=True)
            else:
                done += 1
        if i == 1 or i % 25 == 0 or i == len(todo):
            eta_m = (time.monotonic() - begin) * (len(todo) - i) / i / 60
            print(f"{time.strftime('%F %T')} {done}/{total} ready, {i}/{len(todo)} attempted. "
                  f"About {eta_m:.0f} min left in this pass.", flush=True)
    return total - done


def main() -> None:
    root = DATA / "meta"
    root.mkdir(parents=True, exist_ok=True)
    with (root / "backfill.log").open("a", encoding="utf-8", buffering=1) as log:
        with contextlib.redirect_stdout(log), contextlib.redirect_stderr(log):
            print(f"{time.strftime('%F %T')} Starting corpus backfill.", flush=True)
            try:
                missing = backfill(root)
            except Exception:
                # A headless process has no console to report an unexpected error.
                traceback.print_exc()
                raise SystemExit(1) from None
            print(f"{time.strftime('%F %T')} Finished pass. {missing} files still need a refresh.", flush=True)
    raise SystemExit(bool(missing))


if __name__ == "__main__":
    main()
