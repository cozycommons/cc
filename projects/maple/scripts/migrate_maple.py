#!/usr/bin/env python3
"""Copy one person's telemetry accounts and runs from Commons Postgres into the
Maple app, then read them back and compare.

Reads Postgres through psql (--from-db, with one --account for each account) or
an exported JSON file (--input). --dry-run writes nothing, in the app either.

MIGRATION_TOKEN and MAPLE_DB_URL come only from the environment, never from
arguments, which other processes can read. It prints counts and account ids,
never tokens, hashes, runs or what a server answered. Steps: projects/maple/README.md.
"""

from __future__ import annotations

import argparse
import http.client
import json
import os
from datetime import datetime
from pathlib import Path
import re
import subprocess
import sys
import urllib.error
from urllib.parse import parse_qsl, unquote, urlencode, urlsplit
import urllib.request
from uuid import UUID

ACCOUNTS, RUNS = "maple_accounts", "maple_exp_runs"
MAX_ACCOUNTS = 10
# The app refuses an import over 50 runs or 256 KiB.
BATCH_RUNS = 50
BATCH_BYTES = 200_000
TIMEOUT = 60
# The edge blocks /_admin on the public address, so the cutover goes through a local relay.
APPROVED_HOST = "maple.cozycommons.dev"
LOCAL_ORIGIN = re.compile(r"http://(?:127\.0\.0\.1|localhost|\[::1\])(?::([0-9]{1,5}))?/?")
APPROVED_ORIGIN = re.compile(rf"https://{re.escape(APPROVED_HOST)}(?::([0-9]{{1,5}}))?/?")
# The last statement must be the SELECT: older psql prints only the last result. row_security = off
# makes a role that cannot see every row fail instead of returning some of them.
QUERY = (
    "BEGIN READ ONLY; SET LOCAL row_security = off; "
    "SELECT json_build_object('table', 'maple_accounts', 'row', row_to_json(a)) FROM public.maple_accounts a WHERE id IN ({ids}) "
    "UNION ALL "
    "SELECT json_build_object('table', 'maple_exp_runs', 'row', row_to_json(r)) FROM public.maple_exp_runs r WHERE user_id IN ({ids})"
)
PG_OPTIONS = {"sslmode": "PGSSLMODE", "sslrootcert": "PGSSLROOTCERT", "connect_timeout": "PGCONNECT_TIMEOUT",
              "options": "PGOPTIONS"}
SECRETS = {"MIGRATION_TOKEN", "MAPLE_DB_URL"}
REASONS = {
    400: "check --user", 404: "check MIGRATION_TOKEN and the relay", 409: "an account is someone else's, or a limit is reached",
    413: "a batch is too large", 422: "a row is not valid", 429: "a limit is reached",
}
IGNORED = {"id", "producer"}  # Postgres's own row id, and a constant


class Failure(Exception):
    """Safe to display."""


def worker_origin(url: str) -> str:
    """The checked origin. No message repeats the URL, which could hold a credential."""
    match = LOCAL_ORIGIN.fullmatch(url) or APPROVED_ORIGIN.fullmatch(url)
    if not match or (match[1] and not 0 < int(match[1]) < 65536):
        raise Failure(f"--worker-url must be http on this machine or https://{APPROVED_HOST}, with nothing after the port.")
    return url.rstrip("/")


def user_uuid(value: str) -> str:
    try:
        return str(UUID(value))
    except ValueError:
        raise argparse.ArgumentTypeError("must be a UUID") from None


def connection(url: str) -> dict:
    """The libpq environment variables for a connection URL. No message repeats any part of the URL."""
    try:
        parts = urlsplit(url)
        # libpq reads a plus sign as itself, not as a space.
        query = parts.query.replace("+", "%2B")
        options = dict(parse_qsl(query, strict_parsing=True)) if query else {}
        port = 5432 if parts.port is None else parts.port
    except ValueError:
        raise Failure("MAPLE_DB_URL is not a valid URL. Percent-encode special characters in the password.") from None
    if parts.scheme not in ("postgres", "postgresql") or not parts.hostname or parts.fragment or options.keys() - PG_OPTIONS.keys():
        raise Failure(f"MAPLE_DB_URL must be a postgresql:// URL with only these options: {', '.join(PG_OPTIONS)}.")
    values = {"PGHOST": parts.hostname, "PGPORT": str(port), "PGDATABASE": unquote(parts.path[1:]),
              "PGUSER": unquote(parts.username or ""), "PGPASSWORD": unquote(parts.password or "")}
    values |= {PG_OPTIONS[key]: value for key, value in options.items()}
    return {key: value for key, value in values.items() if value}


def read_database(url: str | None, accounts: list[str]) -> dict:
    """Runs psql with the connection only in its environment, and without this script's own secrets."""
    if not url:
        raise Failure("Set MAPLE_DB_URL in the environment.")
    values = connection(url)
    environment = {key: value for key, value in os.environ.items()
                   if not key.upper().startswith("PG") and key.upper() not in SECRETS}
    query = QUERY.format(ids=", ".join(f"'{UUID(account)}'" for account in accounts))
    try:
        result = subprocess.run(
            ["psql", "-X", "-q", "-A", "-t", "-w", "-v", "ON_ERROR_STOP=1", "-c", query],
            env=environment | values | {"PGCLIENTENCODING": "UTF8"},
            capture_output=True, encoding="utf-8", timeout=300, check=False,
        )
    except FileNotFoundError:
        raise Failure("psql is not installed. Use --input with an exported JSON file.") from None
    except subprocess.TimeoutExpired:
        raise Failure("psql timed out.") from None
    if result.returncode:
        # Its own message can name the host, the role or the whole connection string.
        raise Failure(f"psql exited with status {result.returncode}. Check MAPLE_DB_URL, and that its role can read "
                      "every row of both Maple tables.")
    source = {ACCOUNTS: [], RUNS: []}
    # Not splitlines(): JSON strings may hold U+2028 or U+0085, which it also splits on.
    for line in result.stdout.split("\n"):
        if line:
            found = json.loads(line)
            source[found["table"]].append(found["row"])
    if {row["id"] for row in source[ACCOUNTS]} != set(accounts):
        raise Failure("Postgres does not have every --account.")
    return source


def milliseconds(value: str) -> int:
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("a time zone is required")
    return int(parsed.timestamp() * 1000)


def check_source(source, user: str) -> dict:
    if not isinstance(source, dict) or not all(isinstance(source.get(name), list) for name in (ACCOUNTS, RUNS)):
        raise Failure(f"The export must hold the lists {ACCOUNTS} and {RUNS}.")
    if not 0 < len(source[ACCOUNTS]) <= MAX_ACCOUNTS:
        raise Failure(f"Export 1 to {MAX_ACCOUNTS} accounts for one person.")
    try:
        ids = {row["id"] for row in source[ACCOUNTS]}
        owners = {row.get("owner_user_id") for row in source[ACCOUNTS]}
        keys = {(row["user_id"], row["run_id"]) for row in source[RUNS]}
        for row in source[RUNS]:
            milliseconds(row["received_at"])
    except (KeyError, TypeError, ValueError, AttributeError):
        raise Failure("The export has a row that is not valid.") from None
    if owners - {None, user}:
        raise Failure("An account in the export already belongs to someone other than --user.")
    if len(ids) != len(source[ACCOUNTS]) or len(keys) != len(source[RUNS]) or {account for account, _ in keys} - ids:
        raise Failure("The export repeats a row, or has runs without their account.")
    return source


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would carry the token to another address."""

    def redirect_request(self, *_):
        return None


class Worker:
    def __init__(self, url: str, token: str | None, user: str):
        self.origin = worker_origin(url)
        if not token:
            raise Failure("Set MIGRATION_TOKEN in the environment.")
        self.token, self.user = token, user
        # A proxy from the environment would see the token on its way to this machine.
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)

    def call(self, name: str, path: str, body: bytes | None = None) -> dict:
        """Errors name the operation and the status only. An answer could repeat what was sent."""
        request = urllib.request.Request(self.origin + path, data=body, headers={
            "Authorization": f"Bearer {self.token}", "X-Migration-User": self.user,
            "Content-Type": "application/json", "User-Agent": "maple-cutover/1",
        })
        try:
            with self.opener.open(request, timeout=TIMEOUT) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            with error:
                reason = REASONS.get(error.code)
                raise Failure(f"{name} failed: HTTP {error.code}{f' ({reason})' if reason else ''}") from None
        except (OSError, ValueError, http.client.HTTPException) as error:
            raise Failure(f"{name} failed: {type(error).__name__}") from None

    def load(self, accounts: list, runs: list[bytes], readonly: bool) -> None:
        body = b'{"tables":{"%s":%s,"%s":[%s]}}' % (ACCOUNTS.encode(), encode(accounts), RUNS.encode(), b",".join(runs))
        result = self.call("Import", "/_admin/import" + ("?readonly=1" if readonly else ""), body)
        if result["readonly"] is not readonly or sum(result["accounts"].values()) != len(accounts) \
                or sum(result["runs"].values()) != len(runs):
            raise Failure("Import did not account for every row.")

    def export(self) -> tuple[dict, dict]:
        accounts, runs, after = {}, {}, ""
        while after is not None:
            page = self.call("Export", "/_admin/export?" + urlencode({"readonly": 1, "after": after}))
            if page["version"] != 1 or page["user_id"] != self.user or page["next"] == after:
                raise Failure("Export answered for something else.")
            accounts = {row["id"]: row for row in page["tables"][ACCOUNTS]}
            runs |= {(row["user_id"], row["run_id"]): row for row in page["tables"][RUNS]}
            after = page["next"]
        return accounts, runs


def encode(value) -> bytes:
    return json.dumps(value, allow_nan=False, separators=(",", ":")).encode()


def batches(runs: list):
    batch, size = [], 0
    for run in runs:
        encoded = encode(run)
        if batch and (len(batch) >= BATCH_RUNS or size + len(encoded) > BATCH_BYTES):
            yield batch
            batch, size = [], 0
        batch.append(encoded)
        size += len(encoded) + 1
    if batch:
        yield batch


def comparable(row: dict, names) -> dict:
    return {name: milliseconds(row[name]) if name.endswith("_at") and row.get(name) else row.get(name)
            for name in names if name not in IGNORED}


def account_conflict(old: dict, new: dict, user: str) -> str | None:
    """Why the app's account is not the exported one, once moved to this person."""
    if new.get("owner_user_id") != user:
        return "belongs to someone else in the app"
    was, now = old.get("revoked_at"), new["revoked_at"]
    if now and not was:
        return "is revoked in the app but active in the export; it stays revoked"
    if was and not now:
        return "is active in the app but revoked in the export"
    if old["token_hash"] != new["token_hash"]:
        return "has another token in the app"
    names = old.keys() - {"owner_user_id", "revoked_at"}
    return None if comparable(old, names) == comparable(new, names) else "has other details in the app"


def compare(source: dict, accounts: dict, runs: dict, user: str) -> tuple[dict, list[str]]:
    """Counts every exported row, and says what is wrong with each account."""
    result = {"same": 0, "newer": 0, "missing": 0, "different": 0, "conflicts": 0}
    problems = []
    for old in source[ACCOUNTS]:
        new = accounts.get(old["id"])
        conflict = new and account_conflict(old, new, user)
        result["missing" if new is None else "conflicts" if conflict else "same"] += 1
        if conflict:
            problems.append(f"account {UUID(old['id'])} {conflict}")
    for old in source[RUNS]:
        new = runs.get((old["user_id"], old["run_id"]))
        if new is None:
            result["missing"] += 1
        elif comparable(old, old) == comparable(new, old):
            result["same"] += 1
        else:
            # A line the shipper sent to the app since the export is newer there, and right.
            later = milliseconds(new["received_at"]) > milliseconds(old["received_at"])
            result["newer" if later else "different"] += 1
    return result, problems


def migrate(source: dict, worker: Worker, apply: bool) -> bool:
    """Whether the app holds the export, or for a dry run whether it could."""
    before, problems = compare(source, *worker.export(), worker.user)
    if not problems:
        encoded = list(batches(source[RUNS]))
        if apply:
            worker.load(source[ACCOUNTS], [], False)
        # A dry run keeps nothing, so each of its batches has to bring the accounts along.
        for batch in encoded or [[]]:
            worker.load([] if apply else source[ACCOUNTS], batch, not apply)
    result, problems = compare(source, *worker.export(), worker.user) if apply and not problems else (before, problems)
    for problem in problems:
        print(problem, file=sys.stderr)
    print(json.dumps({"mode": "apply" if apply else "dry-run", "accounts": len(source[ACCOUNTS]), "runs": len(source[RUNS]), **result}))
    return not problems and not (apply and (result["missing"] or result["different"]))


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter, allow_abbrev=False)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--from-db", action="store_true", help="read Postgres with psql, at the URL in MAPLE_DB_URL")
    source.add_argument("--input", type=Path, help="JSON file with maple_accounts and maple_exp_runs")
    parser.add_argument("--account", action="append", type=user_uuid, default=[], help="with --from-db, an account to copy; repeat for more")
    parser.add_argument("--user", required=True, type=user_uuid, help="Commons user id that will own the accounts")
    parser.add_argument("--worker-url", required=True, help="origin that reaches the app's /_admin routes")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--dry-run", action="store_true", help="check everything and write nothing")
    mode.add_argument("--apply", action="store_true", help="import and verify")
    args, unknown = parser.parse_known_args(argv)
    if unknown:
        parser.error("unrecognized arguments")  # not repeated, in case one is a connection URL
    if args.from_db != bool(args.account):
        parser.error("--from-db needs --account, and --input does not take it")
    try:
        worker = Worker(args.worker_url, os.environ.get("MIGRATION_TOKEN"), args.user)
        try:
            rows = read_database(os.environ.get("MAPLE_DB_URL"), args.account) if args.from_db \
                else json.loads(args.input.read_text(encoding="utf-8"))
        except (OSError, ValueError, KeyError, TypeError) as error:
            raise Failure(f"Could not read the source rows: {type(error).__name__}") from None
        try:
            return 0 if migrate(check_source(rows, args.user), worker, args.apply) else 1
        except (KeyError, TypeError, ValueError, AttributeError):
            raise Failure("The app gave an unexpected answer.") from None
    except Failure as error:
        print(error, file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
