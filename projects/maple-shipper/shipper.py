#!/usr/bin/env python3
"""Maple EXP shipper: overlay log -> Cozy Commons telemetry.

Watches the Maple Classic EXP Overlay's log file (exp_log.json) and POSTs
new or changed log lines to the Cozy Commons backend
(POST /telemetry/ingest/exp-runs), where Muse can read them back over
/telemetry and /telemetry/mcp. With api_base set to
https://maple.cozycommons.dev it ships to the standalone Maple app
(POST /api/maple/ingest/exp-runs) instead.

Design:
- Stdlib only. No dependency on the overlay's code — the only contract is
  the exp_log.json file format (a data interface).
- Store-and-forward: a local checkpoint records the fingerprint of every
  line the server has confirmed. A line is (re)sent whenever its totals
  change, and the checkpoint advances only for run_ids the server
  accepted, so a crash, a closed laptop or a dead network loses nothing.
  It belongs to one account at one address; another one starts over.
- Each line's run_id is a sha256 over its key (producer, install, date,
  map, level, party, class) — the same computation the backend performs —
  so re-posts upsert one row instead of duplicating it.

Usage:
  shipper.py [--config PATH] [--once] [--dry-run] [--interval SECONDS] [--header NAME]

Modes:
  (default)   poll the log file forever (this is what launchd runs)
  --once      ship whatever is new right now, then exit (1 if a line is left)
  --dry-run   print what would be sent; no network, no checkpoint writes
"""

from __future__ import annotations

import argparse
import functools
import hashlib
import http.client
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import NamedTuple

DEFAULT_API_BASE = "https://api.cozycommons.dev"
DEFAULT_LOG_PATH = "~/Library/Application Support/MapleEXP/exp_log.json"
DEFAULT_CONFIG_PATH = "~/Library/Application Support/MapleShipper/config.json"
BATCH_LIMIT = 500  # the backend accepts at most 500 runs per request
APP_BATCH_LIMIT = 50  # the Maple app accepts at most 50
AUTHORIZATION = "Authorization"
BRIDGE_HEADER = "X-Cozy-Bridge-Token"
APP_HOST = "maple.cozycommons.dev"
LEGACY_HOST = "api.cozycommons.dev"
LOOPBACK = {"localhost", "127.0.0.1", "::1"}
REFUSED_WAIT = 900  # seconds before asking again about lines the server refused
MAX_WAIT = 86400
REQUEST_ERRORS = (OSError, ValueError, http.client.HTTPException)


class ConfigError(Exception):
    pass


class Outcome(NamedTuple):
    """One shipping pass."""

    confirmed: int
    left: bool  # some lines are still not on the server
    wait: int = 0  # seconds before trying those again
    hold: bool = False  # the server asked for the wait, so new lines wait too


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def log(message: str) -> None:
    stamp = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    print(f"[{stamp}] {message}", flush=True)


def run_id_for(entry: dict, install: str) -> str:
    """Must match projects/commons/backend/maple/logic.py compute_run_id and
    projects/maple/src/runs.ts runId exactly."""
    canonical = {
        "producer": "exp",
        "install": install or "",
        "date": entry.get("date"),
        "map": entry.get("map"),
        "level": entry.get("level"),
        "party": entry.get("party"),
        "class": entry.get("class") or "",
    }
    blob = json.dumps(canonical, separators=(",", ":"), sort_keys=True)
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()


def fingerprint(entry: dict) -> str:
    """Hash of the mutable totals: a changed fingerprint means re-ship."""
    totals = {
        key: entry.get(key)
        for key in (
            "exp",
            "seconds",
            "mesos",
            "mesos_seconds",
            "potion_cost",
            "potion_seconds",
            "updated",
        )
    }
    blob = json.dumps(totals, separators=(",", ":"), sort_keys=True, default=str)
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()


def load_config(path: Path) -> dict:
    config = {
        "api_base": DEFAULT_API_BASE,
        "token": "",
        "log_path": DEFAULT_LOG_PATH,
        "checkpoint_path": "",
        "poll_seconds": 20,
    }
    if path.exists():
        with path.open(encoding="utf-8") as f:
            config.update(json.load(f))
    config["log_path"] = os.path.expanduser(str(config["log_path"]))
    if not config["checkpoint_path"]:
        config["checkpoint_path"] = str(path.parent / "checkpoint.json")
    else:
        config["checkpoint_path"] = os.path.expanduser(str(config["checkpoint_path"]))
    config["api_base"] = str(config["api_base"]).rstrip("/")
    return config


def load_checkpoint(path: Path) -> dict:
    try:
        with path.open(encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict) and isinstance(data.get("shipped"), dict):
            return data
    except (OSError, ValueError):
        pass
    return {"shipped": {}}


def digest(*parts: str) -> str:
    return hashlib.sha256("\n".join(parts).encode("utf-8")).hexdigest()


def is_app(config: dict) -> bool:
    return config.get("header") == BRIDGE_HEADER


@functools.lru_cache(maxsize=8)
def _sender_key(url: str, token: str) -> str:
    return hashlib.pbkdf2_hmac(
        "sha256",
        token.encode("utf-8"),
        url.encode("utf-8"),
        600_000,
    ).hex()


def sender(config: dict) -> str:
    return _sender_key(ingest_url(config), config["token"])


def known_sender(config: dict, checkpoint: dict) -> bool:
    """Whether the checkpoint was made with this address and token. One from before
    it recorded that can only be the shared API's."""
    if "sender" not in checkpoint:
        return bool(checkpoint["shipped"]) and not is_app(config)
    return checkpoint["sender"] == sender(config)


def claim_checkpoint(config: dict, checkpoint: dict, checkpoint_path: Path) -> None:
    """Forget the confirmed lines unless they went to this account. A replaced token
    keeps them, because the app names the account. The shared API does not, but
    each of its tokens is an account of its own."""
    if known_sender(config, checkpoint) and "destination" in checkpoint:
        return
    account = post_batch(config, []).get("account_id") if is_app(config) else None
    current_sender = sender(config)
    destination = digest(ingest_url(config), account) if isinstance(account, str) else current_sender
    if not known_sender(config, checkpoint) and checkpoint.get("destination") != destination:
        checkpoint["shipped"] = {}
    checkpoint["destination"] = destination
    checkpoint["sender"] = current_sender
    save_checkpoint(checkpoint_path, checkpoint)


def save_checkpoint(path: Path, checkpoint: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    with tmp.open("w", encoding="utf-8") as f:
        json.dump(checkpoint, f, indent=1, sort_keys=True)
    os.replace(tmp, path)


def read_log_entries(log_path: Path):
    """(install_id, entries) from exp_log.json, or None if unreadable.

    The overlay rewrites the whole file on every change; a read can race
    a write, so a parse failure just means "try again next poll".
    """
    try:
        text = log_path.read_text(encoding="utf-8-sig")
        data = json.loads(text)
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or not isinstance(data.get("entries"), list):
        return None
    install = data.get("install") if isinstance(data.get("install"), str) else ""
    return install, [e for e in data["entries"] if isinstance(e, dict)]


def pending_entries(config: dict, checkpoint: dict):
    """[(run_id, fingerprint, payload)] for lines new or changed since
    the checkpoint. The payload is the overlay entry plus its install id,
    exactly what the backend's ingest expects."""
    found = read_log_entries(Path(config["log_path"]))
    if found is None:
        return None
    install, entries = found
    shipped = checkpoint["shipped"]
    pending = []
    for entry in entries:
        rid = run_id_for(entry, install)
        fp = fingerprint(entry)
        if shipped.get(rid) != fp:
            payload = dict(entry)
            payload["install"] = install
            pending.append((rid, fp, payload))
    return pending


def api_host(api_base: str) -> str:
    """The host the token would go to, once the address is known to be safe for it."""
    try:
        parts = urllib.parse.urlsplit(api_base)
        host, port = parts.hostname or "", parts.port
    except ValueError:
        raise ConfigError("api_base is not a valid URL.") from None
    if parts.scheme not in ("http", "https") or port == 0 or parts.netloc.endswith(":"):
        raise ConfigError("api_base must be an https:// address.")
    if not re.fullmatch(r"[a-z0-9]([a-z0-9.-]*[a-z0-9])?|[0-9a-f:.]*:[0-9a-f:.]*", host):
        raise ConfigError("api_base needs a valid host name.")
    if "@" in parts.netloc or "?" in api_base or "#" in api_base or re.search(r"[\s\\]", api_base):
        raise ConfigError("api_base must be only an address, with no sign-in, query or spaces.")
    if parts.scheme != "https" and host not in LOOPBACK:
        raise ConfigError("api_base must use https:// unless it is on this computer.")
    return host


def token_header(api_base: str, choice: str | None = None) -> str:
    """The header that carries the token. The Cozy Apps edge in front of the
    Maple app removes Authorization, and the shared API reads nothing else."""
    host = api_host(api_base)
    required = {APP_HOST: BRIDGE_HEADER, LEGACY_HOST: AUTHORIZATION}.get(host)
    header = required or AUTHORIZATION
    if choice:
        names = {name.lower(): name for name in (AUTHORIZATION, BRIDGE_HEADER)}
        header = names.get(choice.strip().lower())
        if not header:
            raise ConfigError(f"Choose {AUTHORIZATION} or {BRIDGE_HEADER} as the token header.")
        if required and header != required:
            raise ConfigError(
                f"{host} only accepts the token in {required}. Remove --header and MAPLE_BRIDGE_HEADER."
            )
    return header


def ingest_url(config: dict) -> str:
    return config["api_base"] + ("/api/maple/ingest/exp-runs" if is_app(config) else "/telemetry/ingest/exp-runs")


def post_batch(config: dict, payloads: list) -> dict:
    body = json.dumps({"runs": payloads}).encode("utf-8")
    request = urllib.request.Request(ingest_url(config), data=body, method="POST")
    request.add_header("Content-Type", "application/json")
    if is_app(config):
        request.add_header("User-Agent", "maple-shipper")
        request.add_unredirected_header(BRIDGE_HEADER, config["token"])
    else:
        request.add_unredirected_header(AUTHORIZATION, f"Bearer {config['token']}")
    with urllib.request.build_opener(NoRedirect()).open(request, timeout=30) as response:
        result = json.loads(response.read().decode("utf-8"))
    if not isinstance(result, dict):
        raise ValueError("unexpected answer")
    return result


def failed(error: Exception) -> tuple[int, bool]:
    """How long to wait after a failed request, and whether that holds new lines back."""
    if not isinstance(error, urllib.error.HTTPError):
        log(f"ingest failed ({error}); will retry next poll")
        return 0, False
    with error:
        retry_after = error.headers.get("Retry-After", "")
    if error.code == 429:
        wait = min(int(retry_after), MAX_WAIT) if re.fullmatch(r"[0-9]{1,9}", retry_after) else 60
        log(f"the server asked to wait {wait}s (HTTP 429)")
        return wait, True
    wait = REFUSED_WAIT if 400 <= error.code < 500 else 0
    log(f"ingest failed (HTTP {error.code}); will retry {f'in {wait}s or when the log changes' if wait else 'next poll'}")
    return wait, False


def ship_pending(config: dict, checkpoint: dict, checkpoint_path: Path) -> Outcome:
    """One shipping pass. A refused line does not stop the others; a failed request does."""
    try:
        claim_checkpoint(config, checkpoint, checkpoint_path)
    except REQUEST_ERRORS as e:
        return Outcome(0, True, *failed(e))
    pending = pending_entries(config, checkpoint)
    if pending is None:
        log(f"log file not readable yet: {config['log_path']}")
        return Outcome(0, True)
    confirmed = 0
    wait, hold = 0, False
    limit = APP_BATCH_LIMIT if is_app(config) else BATCH_LIMIT
    for start in range(0, len(pending), limit):
        batch = pending[start : start + limit]
        try:
            result = post_batch(config, [p for _, _, p in batch])
        except REQUEST_ERRORS as e:
            wait, hold = failed(e)
            if isinstance(e, urllib.error.HTTPError) and e.code in (413, 422):
                continue  # about these lines, not about the next batch
            break
        accepted = {rid for rid in result.get("accepted") or [] if isinstance(rid, str)}
        for rid, fp, _ in batch:
            if rid in accepted:
                checkpoint["shipped"][rid] = fp
                confirmed += 1
        for rejected in result.get("rejected") or []:
            log(f"server rejected a run: {rejected}")
            wait = REFUSED_WAIT
        save_checkpoint(checkpoint_path, checkpoint)
    if confirmed:
        log(f"shipped {confirmed} log line(s)")
    left = len(pending) - confirmed
    if left:
        log(f"{left} log line(s) not shipped yet")
    return Outcome(confirmed, left > 0, wait, hold)


def modified(path: str) -> float | None:
    try:
        return Path(path).stat().st_mtime
    except OSError:
        return None


def watch(config: dict, checkpoint: dict, checkpoint_path: Path, interval: int) -> None:
    """Ships when the log changes, and until everything in it is on the server."""
    last_mtime = tried = None
    retry_at, hold = 0.0, False
    while True:
        mtime = modified(config["log_path"])
        due = time.time() >= retry_at or (mtime != tried and not hold)
        if mtime is not None and mtime != last_mtime and due:
            tried = mtime
            outcome = ship_pending(config, checkpoint, checkpoint_path)
            retry_at, hold = time.time() + outcome.wait, outcome.hold
            if not outcome.left:
                last_mtime = mtime
        time.sleep(interval)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Ship EXP overlay log lines to Cozy Commons.")
    parser.add_argument("--config", default=os.path.expanduser(DEFAULT_CONFIG_PATH))
    parser.add_argument("--once", action="store_true", help="ship new lines once, then exit")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="print what would be sent; no network, no checkpoint writes",
    )
    parser.add_argument("--interval", type=int, default=None, help="poll seconds (overrides config)")
    parser.add_argument(
        "--header",
        metavar="NAME",
        default=os.environ.get("MAPLE_BRIDGE_HEADER"),
        help=f"header that carries the token, {AUTHORIZATION} or {BRIDGE_HEADER}; "
        "chosen from api_base by default (or set MAPLE_BRIDGE_HEADER)",
    )
    args = parser.parse_args(argv)

    config_path = Path(args.config)
    config = load_config(config_path)
    try:
        config["header"] = token_header(config["api_base"], args.header)
    except ConfigError as e:
        print(e, file=sys.stderr)
        return 2
    checkpoint_path = Path(config["checkpoint_path"])
    checkpoint = load_checkpoint(checkpoint_path)

    if args.dry_run:
        if not known_sender(config, checkpoint):
            checkpoint = {"shipped": {}}
        pending = pending_entries(config, checkpoint)
        if pending is None:
            print(f"log file not readable: {config['log_path']}")
            return 1
        print(f"{len(pending)} line(s) would be sent to {ingest_url(config)}")
        for rid, _, payload in pending:
            print(json.dumps({"run_id": rid, "run": payload}, indent=1, sort_keys=True))
        return 0

    if not config["token"]:
        print(
            f"no token configured: put your ccm_... token in {config_path} "
            "(see README.md, 'Get a token')",
            file=sys.stderr,
        )
        return 2

    interval = args.interval or int(config.get("poll_seconds") or 20)
    if args.once:
        return 1 if ship_pending(config, checkpoint, checkpoint_path).left else 0

    log(f"watching {config['log_path']} every {interval}s -> {config['api_base']}")
    watch(config, checkpoint, checkpoint_path, interval)
    return 0


if __name__ == "__main__":
    sys.exit(main())
