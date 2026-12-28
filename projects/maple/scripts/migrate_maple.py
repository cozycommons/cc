#!/usr/bin/env python3
"""Copy one person's telemetry accounts and runs from a Postgres export into the
Maple app, then read them back and compare. Stdlib only.

It prints counts, never tokens, hashes or runs. MIGRATION_TOKEN comes from the
environment. See "Cutover" in projects/maple/README.md.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime

ACCOUNTS, RUNS = "maple_accounts", "maple_exp_runs"
MAX_ACCOUNTS = 10
MAX_BODY = 200 * 1024  # the app refuses 256 KiB
MAX_RUNS = 50
IGNORED = {"id", "producer"}  # Postgres's own row id, and a constant


class MigrationError(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def local_url(value: str) -> str:
    parts = urllib.parse.urlsplit(value)
    if parts.scheme != "http" or parts.hostname not in {"127.0.0.1", "localhost"} or parts.path.strip("/"):
        raise argparse.ArgumentTypeError("use the local entry point, for example http://127.0.0.1:8787")
    return value.rstrip("/")


def user_uuid(value: str) -> str:
    try:
        return str(uuid.UUID(value))
    except ValueError:
        raise argparse.ArgumentTypeError("must be a UUID") from None


def call(base: str, user: str, token: str, path: str, body: dict | None = None) -> dict:
    request = urllib.request.Request(base + path, data=None if body is None else json.dumps(body).encode())
    request.add_header("Authorization", f"Bearer {token}")
    request.add_header("X-Migration-User", user)
    request.add_header("Content-Type", "application/json")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    try:
        with opener.open(request, timeout=30) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        detail = error.read(500).decode("utf-8", "replace")
        raise MigrationError(f"{path.split('?')[0]} answered {error.code}: {detail}") from None
    except (OSError, ValueError) as error:
        raise MigrationError(f"{path.split('?')[0]} failed: {type(error).__name__}") from None


def batches(runs: list[dict]):
    batch: list[dict] = []
    size = 0
    for run in runs:
        length = len(json.dumps(run)) + 2
        if batch and (len(batch) == MAX_RUNS or size + length > MAX_BODY):
            yield batch
            batch, size = [], 0
        batch.append(run)
        size += length
    if batch:
        yield batch


def milliseconds(value: str) -> int:
    return int(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000)


def comparable(row: dict) -> dict:
    return {
        name: milliseconds(value) if name.endswith("_at") and value else value
        for name, value in row.items()
        if name not in IGNORED and name != "owner_user_id"
    }


def read_back(base: str, user: str, token: str) -> tuple[dict, dict]:
    accounts, runs, after = {}, {}, ""
    while after is not None:
        page = call(base, user, token, "/_admin/export?" + urllib.parse.urlencode({"readonly": 1, "after": after}))
        accounts = {row["id"]: row for row in page["tables"][ACCOUNTS]}
        runs.update({(row["user_id"], row["run_id"]): row for row in page["tables"][RUNS]})
        after = page["next"]
    return accounts, runs


def compare(source: dict, accounts: dict, runs: dict) -> dict:
    """Checks every exported column. The app has one more, revoked_at. A run sent to the
    app since the export is newer there, which is not a difference."""
    result = {"same": 0, "newer": 0, "missing": 0, "different": 0}
    pairs = [(row, accounts.get(row["id"])) for row in source[ACCOUNTS]]
    pairs += [(row, runs.get((row["user_id"], row["run_id"]))) for row in source[RUNS]]
    for old, new in pairs:
        if new is None:
            result["missing"] += 1
        elif comparable(old) == comparable({name: new.get(name) for name in old}):
            result["same"] += 1
        elif "run_id" in old and milliseconds(new["received_at"]) > milliseconds(old["received_at"]):
            result["newer"] += 1
        else:
            result["different"] += 1
    return result


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--input", required=True, help="JSON file with maple_accounts and maple_exp_runs")
    parser.add_argument("--user", required=True, type=user_uuid, help="Commons user id that will own the accounts")
    parser.add_argument("--worker-url", required=True, type=local_url)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--dry-run", action="store_true", help="check the accounts and compare; write nothing")
    mode.add_argument("--apply", action="store_true")
    args = parser.parse_args(argv)
    token = os.environ.get("MIGRATION_TOKEN", "")
    try:
        if not token:
            raise MigrationError("Set MIGRATION_TOKEN.")
        with open(args.input, encoding="utf-8") as file:
            source = json.load(file)
        if not isinstance(source, dict) or not all(isinstance(source.get(name), list) for name in (ACCOUNTS, RUNS)):
            raise MigrationError(f"{args.input} must hold the lists {ACCOUNTS} and {RUNS}.")
        if not 0 < len(source[ACCOUNTS]) <= MAX_ACCOUNTS:
            raise MigrationError(f"Export 1 to {MAX_ACCOUNTS} accounts for one person.")
        suffix = "?readonly=1" if args.dry_run else ""
        if args.apply:
            call(args.worker_url, args.user, token, "/_admin/import", {"tables": {ACCOUNTS: source[ACCOUNTS]}})
        for batch in batches(source[RUNS]) if source[RUNS] else [[]]:
            # A dry run keeps nothing, so each of its batches has to bring the accounts along.
            tables = {ACCOUNTS: source[ACCOUNTS] if args.dry_run else [], RUNS: batch}
            call(args.worker_url, args.user, token, f"/_admin/import{suffix}", {"tables": tables})
        result = compare(source, *read_back(args.worker_url, args.user, token))
    except (MigrationError, OSError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1
    print(json.dumps({"mode": "dry-run" if args.dry_run else "apply",
                      "accounts": len(source[ACCOUNTS]), "runs": len(source[RUNS]), **result}))
    return 1 if args.apply and (result["missing"] or result["different"]) else 0


if __name__ == "__main__":
    sys.exit(main())
