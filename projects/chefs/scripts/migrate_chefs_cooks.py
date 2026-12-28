#!/usr/bin/env python3
"""Copy legacy public.chefs_cooks rows into the Cozy Chefs Worker, one user at a time.

Reads an exported JSON array of rows (--input) or Postgres through psql (--from-db).
Without --apply nothing is written: it checks the rows, and with --worker-url also
reports which of them the Worker does not hold yet. --apply sends them to
/_admin/import and then reads every user back through /_admin/export.

MIGRATION_TOKEN and CHEFS_DB_URL come only from the environment, never from
arguments, which other processes can read. Steps: projects/chefs/README.md.
"""
import argparse
from collections import defaultdict
from datetime import UTC, datetime
import http.client
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import urllib.error
from urllib.parse import parse_qsl, unquote, urlsplit
import urllib.request
from uuid import UUID

FIELDS = ("id", "technique", "equipment", "started_at", "setup", "readings")
MAX_COOKS = 1000
MAX_READINGS = 1440
MAX_SETUP_BYTES = 4000
# The Worker refuses an import over 50 cooks or 256 KiB.
BATCH_COOKS = 50
BATCH_BYTES = 200_000
TIMEOUT = 60
# The last statement must be the SELECT: older psql prints only the last result. row_security = off
# makes a role that cannot see every row fail instead of returning some of them.
QUERY = (
    "BEGIN READ ONLY; SET LOCAL row_security = off; "
    "SELECT json_build_object('user_id', user_id, 'id', id, 'technique', technique, 'equipment', equipment, "
    "'started_at', started_at, 'setup', setup, 'readings', readings, 'created_at', created_at) FROM public.chefs_cooks ORDER BY user_id, id"
)
PG_OPTIONS = {"sslmode": "PGSSLMODE", "sslrootcert": "PGSSLROOTCERT", "connect_timeout": "PGCONNECT_TIMEOUT",
              "options": "PGOPTIONS"}
SECRETS = {"MIGRATION_TOKEN", "CHEFS_DB_URL"}
EQUIPMENT = re.compile(r"[a-z][a-z0-9_:-]{0,63}")
# The ids that the Worker's schema accepts.
COOK_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|0{8}(-0{4}){3}-0{12}|f{8}(-f{4}){3}-f{12}")
HOSTNAME = re.compile(r"[a-z0-9_]([a-z0-9._-]*[a-z0-9_])?|[0-9a-f.]*:[0-9a-f:.]*")


class Failure(Exception):
    """Safe to display: names ids, never what someone cooked."""


def timestamp(value):
    parsed = datetime.fromisoformat(value)
    if parsed.tzinfo is None:
        raise ValueError("a time zone is required")
    return parsed.astimezone(UTC)


def created_after(rows, cutoff):
    try:
        return [row for row in rows if timestamp(row["created_at"]) > cutoff]
    except (KeyError, TypeError, ValueError):
        raise Failure("--created-after needs created_at on every row.") from None


def printable(value):
    """Short plain ASCII, so an odd id or answer cannot garble or stop the report."""
    return ascii(str(value))[1:-1][:200]


def in_range(value, low, high):
    return type(value) in (int, float) and low <= value <= high


def valid(cook):
    """The Worker's own rules, checked here before anything is sent."""
    setup, readings = cook["setup"], cook["readings"]
    if not (COOK_ID.fullmatch(cook["id"]) and cook["technique"] == "roast" and EQUIPMENT.fullmatch(cook["equipment"])):
        return False
    if not isinstance(setup, dict) or not isinstance(readings, list) or len(readings) > MAX_READINGS:
        return False
    if len(encode(setup, "surrogatepass")) > MAX_SETUP_BYTES:
        return False
    return all(isinstance(reading, list) and len(reading) == 2 and in_range(reading[0], 0, 1440)
               and in_range(reading[1], -20, 300) for reading in readings)


def encode(value, errors="strict"):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8", errors)


def normalize(row):
    """Returns (user, cook) as the Worker stores them."""
    try:
        cook = {field: row[field] for field in FIELDS} | {
            "id": str(UUID(row["id"])),
            "started_at": timestamp(row["started_at"]).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        }
        if not valid(cook):
            raise ValueError
        return str(UUID(row["user_id"])), cook
    except (KeyError, TypeError, ValueError, AttributeError, OverflowError):
        label = row.get("id") if isinstance(row, dict) else None
        raise Failure(f"Invalid chefs_cooks row: {printable(label)}") from None


def by_user(rows):
    if not isinstance(rows, list):
        raise Failure("Expected a JSON array of chefs_cooks rows.")
    users, seen = defaultdict(list), set()
    for row in rows:
        user, cook = normalize(row)
        if cook["id"] in seen:
            raise Failure(f"Duplicate cook id: {cook['id']}")
        seen.add(cook["id"])
        users[user].append(cook)
    for cooks in users.values():
        cooks.sort(key=lambda cook: cook["id"])
    return dict(sorted(users.items()))


def connection(url):
    """The libpq environment variables for a connection URL. No message repeats any part of the URL."""
    try:
        parts = urlsplit(url)
        # libpq reads a plus sign as itself, not as a space.
        query = parts.query.replace("+", "%2B")
        options = dict(parse_qsl(query, strict_parsing=True)) if query else {}
        port = 5432 if parts.port is None else parts.port
    except ValueError:
        raise Failure("CHEFS_DB_URL is not a valid URL. Percent-encode special characters in the password.") from None
    if parts.scheme not in ("postgres", "postgresql") or not parts.hostname or parts.fragment or options.keys() - PG_OPTIONS.keys():
        raise Failure(f"CHEFS_DB_URL must be a postgresql:// URL with only these options: {', '.join(PG_OPTIONS)}.")
    values = {"PGHOST": parts.hostname, "PGPORT": str(port), "PGDATABASE": unquote(parts.path[1:]),
              "PGUSER": unquote(parts.username or ""), "PGPASSWORD": unquote(parts.password or "")}
    values |= {PG_OPTIONS[key]: value for key, value in options.items()}
    return {key: value for key, value in values.items() if value}


def read_database(url):
    """Runs psql with the connection only in its environment, and without this script's own secrets."""
    if not url:
        raise Failure("Set CHEFS_DB_URL in the environment.")
    values = connection(url)
    environment = {key: value for key, value in os.environ.items()
                   if not key.upper().startswith("PG") and key.upper() not in SECRETS}
    try:
        result = subprocess.run(
            ["psql", "-X", "-q", "-A", "-t", "-w", "-v", "ON_ERROR_STOP=1", "-c", QUERY],
            env=environment | values | {"PGCLIENTENCODING": "UTF8"},
            capture_output=True, encoding="utf-8", timeout=300, check=False,
        )
    except FileNotFoundError:
        raise Failure("psql is not installed. Use --input with an exported JSON file.") from None
    except subprocess.TimeoutExpired:
        raise Failure("psql timed out.") from None
    if result.returncode:
        # Its own message can name the host, the role or the whole connection string.
        raise Failure(f"psql exited with status {result.returncode}. Check CHEFS_DB_URL, and that its role can read "
                      "every row of public.chefs_cooks.")
    # Not splitlines(): JSON strings may hold U+2028 or U+0085, which it also splits on.
    return [json.loads(line) for line in result.stdout.split("\n") if line]


def worker_origin(url):
    """The checked origin. No message repeats the URL, which could hold a credential."""
    try:
        parts = urlsplit(url)
        host, port = parts.hostname, parts.port
    except ValueError:
        raise Failure("--worker-url is not a valid URL.") from None
    if "@" in parts.netloc:
        raise Failure("--worker-url must not contain credentials.")
    if not host or not HOSTNAME.fullmatch(host) or parts.netloc.endswith(":") or port == 0:
        raise Failure("--worker-url needs a hostname, and a port number if it has a colon.")
    if parts.scheme != "https" and not (parts.scheme == "http" and host in ("127.0.0.1", "::1", "localhost")):
        raise Failure("--worker-url must be https, or http on this machine.")
    if parts.path not in ("", "/") or parts.query or parts.fragment:
        raise Failure("--worker-url must be only an origin.")
    return f"{parts.scheme}://{parts.netloc}"


def error_detail(error):
    """The Worker's own explanation, when it sent one."""
    try:
        detail = json.loads(error.read(10_000))["detail"]
    except (OSError, ValueError, KeyError, TypeError, http.client.HTTPException):
        return ""
    return f": {printable(detail)}" if isinstance(detail, str) else ""


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would carry the token to another address."""

    def redirect_request(self, *_):
        return None


class Worker:
    def __init__(self, url, token):
        origin = worker_origin(url)
        if not token:
            raise Failure("Set MIGRATION_TOKEN in the environment.")
        self.origin, self.token = origin, token
        self.opener = urllib.request.build_opener(NoRedirect)

    def call(self, path, user, body=None):
        request = urllib.request.Request(self.origin + path, data=body, headers={
            "Authorization": f"Bearer {self.token}", "X-Migration-User": user,
            "Content-Type": "application/json", "User-Agent": "chefs-cutover/1",
        })
        try:
            with self.opener.open(request, timeout=TIMEOUT) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            with error:
                raise Failure(f"{path} returned HTTP {error.code}{error_detail(error)}") from None
        except (OSError, ValueError, http.client.HTTPException) as error:
            raise Failure(f"{path} failed: {type(error).__name__}") from None

    def export(self, user, readonly=False):
        """The user's stored cooks by id. A readonly export writes nothing in the Worker either."""
        payload = self.call("/_admin/export?readonly=1" if readonly else "/_admin/export", user)
        if not isinstance(payload, dict) or payload.get("version") != 1 or payload.get("user_id") != user:
            raise Failure("/_admin/export answered for something else")
        stored = by_user([{**cook, "user_id": user} for cook in payload["cooks"]])
        return {cook["id"]: cook for cook in stored.get(user, [])}

    def load(self, user, batch):
        result = self.call("/_admin/import", user, b'{"cooks":[' + b",".join(batch) + b"]}")
        if result["imported"] + result["skipped"] + result["forgotten"] != len(batch) \
                or len(result["forgotten_ids"]) != result["forgotten"]:
            raise Failure("/_admin/import did not account for every cook")
        return result


def batches(cooks):
    batch, size = [], 0
    for cook in cooks:
        encoded = encode(cook)
        if batch and (len(batch) >= BATCH_COOKS or size + len(encoded) > BATCH_BYTES):
            yield batch
            batch, size = [], 0
        batch.append(encoded)
        size += len(encoded) + 1
    if batch:
        yield batch


def compare(cooks, stored):
    missing = [cook["id"] for cook in cooks if cook["id"] not in stored]
    different = [cook["id"] for cook in cooks if cook["id"] in stored and stored[cook["id"]] != cook]
    return missing, different


def migrate_user(user, cooks, worker, apply, counts):
    """Copies or checks one user, filling in counts. Returns what is wrong, or None."""
    if len(cooks) > MAX_COOKS:
        raise Failure(f"has {len(cooks)} cooks; the Worker keeps {MAX_COOKS}")
    encoded = list(batches(cooks))
    if not worker:
        return None
    stored = worker.export(user, readonly=True)
    missing, different = compare(cooks, stored)
    if len(stored) + len(missing) > MAX_COOKS:
        raise Failure(f"has {len(stored)} stored and {len(missing)} missing cooks; the Worker keeps {MAX_COOKS}")
    if apply:
        results = [worker.load(user, batch) for batch in encoded]
        counts |= {key: sum(result[key] for result in results) for key in ("imported", "skipped", "forgotten")}
        forgotten = {cook for result in results for cook in result["forgotten_ids"]}
        conflicts = {cook for result in results for cook in result["conflicts"]}
        stored = worker.export(user)
        missing, different = compare(cooks, stored)
        missing = [cook for cook in missing if cook not in forgotten]
        different = sorted(conflicts.union(different))
    counts |= {"stored": len(stored), "missing": len(missing), "different": len(different)}
    if different or (apply and missing):
        return f"not verified: {', '.join(printable(cook) for cook in (missing + different)[:5])}"
    return None


def migrate(users, worker, apply):
    """Returns how many users failed. One user's failure does not stop the rest."""
    failed = 0
    totals = defaultdict(int)
    for user, cooks in users.items():
        counts = {"source": len(cooks)}
        try:
            problem = migrate_user(user, cooks, worker, apply, counts)
        except Failure as error:
            problem = str(error)
        except UnicodeEncodeError:
            problem = "has a cook with text that is not valid Unicode"
        except (KeyError, TypeError):
            problem = "unexpected answer from the Worker"
        for key, value in counts.items():
            totals[key] += value
        failed += problem is not None
        summary = " ".join(f"{key}={value}" for key, value in counts.items())
        print(f"{user} {summary} {'FAILED ' + problem if problem else 'ok'}")
    summary = " ".join(f"{key}={value}" for key, value in totals.items())
    print(f"{'applied' if apply else 'dry run'}: users={len(users)} failed={failed} {summary}".rstrip())
    return failed


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter,
                                     allow_abbrev=False)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--input", type=Path, help="JSON array of chefs_cooks rows")
    source.add_argument("--from-db", action="store_true", help="read Postgres with psql, at the URL in CHEFS_DB_URL")
    parser.add_argument("--worker-url", help="origin that reaches the Worker's /_admin routes")
    parser.add_argument("--created-after", type=timestamp, metavar="TIME",
                        help="only rows saved after this ISO time, for a second pass that must not restore forgotten cooks")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="write nothing (the default)")
    mode.add_argument("--apply", action="store_true", help="import and verify")
    args, unknown = parser.parse_known_args(argv)
    if unknown:
        parser.error("unrecognized arguments")  # not repeated, in case one is a connection URL
    if args.apply and not args.worker_url:
        parser.error("--apply needs --worker-url")
    try:
        worker = Worker(args.worker_url, os.environ.get("MIGRATION_TOKEN")) if args.worker_url else None
        try:
            rows = read_database(os.environ.get("CHEFS_DB_URL")) if args.from_db else json.loads(args.input.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            raise Failure(f"Could not read the source rows: {type(error).__name__}") from None
        if args.created_after:
            rows = created_after(rows, args.created_after)
        return 1 if migrate(by_user(rows), worker, args.apply) else 0
    except Failure as error:
        print(error, file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
