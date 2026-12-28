#!/usr/bin/env python3
"""Verify VPS backup freshness and run non-destructive SQLite/volume restore drills."""

import argparse
from contextlib import closing
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import sys
import tarfile
import tempfile
import time
import urllib.parse
import zlib

DEFAULT_COOLIFY_DIR = Path("/data/coolify/backups/coolify/coolify-db-hostdockerinternal")
DEFAULT_VOLUME_DIR = Path("/data/coolify/backups/volumes")
DEFAULT_COMPUTE_SNAPSHOT_DIR = Path("/data/coolify/backups/compute")
DEFAULT_COMPUTE_DB = Path("/var/lib/cozy-compute-data/jobs.sqlite3")
DEFAULT_VOLUMES_ROOT = Path("/var/lib/docker/volumes")
MAX_VOLUME_AGE_HOURS = 192.0  # Volume archives are weekly, plus one day of slack.
MAX_MEMBERS = 50_000
MAX_EXTRACTED_BYTES = 2 * 1024**3
CHUNK = 64 * 1024


def resolve_compute_db(explicit=None):
    """Return (path, error). Fails closed if multiple Compute DB candidates exist without --compute-db."""
    if explicit:
        path = Path(explicit)
        return (path, None) if is_regular(path) else (None, "explicit compute sqlite db not found")
    candidates = []
    if is_regular(DEFAULT_COMPUTE_DB):
        candidates.append(DEFAULT_COMPUTE_DB)
    if DEFAULT_VOLUMES_ROOT.is_dir():
        candidates.extend(sorted(filter(is_regular, DEFAULT_VOLUMES_ROOT.glob("*-compute-data/_data/jobs.sqlite3"))))
    if not candidates:
        return None, "compute sqlite db not found"
    if len(candidates) > 1:
        names = ", ".join(str(p) for p in candidates)
        return None, f"ambiguous compute sqlite db candidates ({names}); remove stale db or pass --compute-db"
    return candidates[0], None


def find_compute_db(explicit=None):
    """Backward-compatible helper returning the unique Compute DB path, or None if missing/ambiguous."""
    path, _ = resolve_compute_db(explicit)
    return path


def check_coolify_dumps(dump_dir, max_age_hours=36, min_bytes=1024 * 1024, now=None):
    """Metadata-only check of Coolify DB dumps (never opens or inspects dump contents)."""
    now = time.time() if now is None else now
    dump_dir = Path(dump_dir)
    if not dump_dir.is_dir():
        return {"ok": False, "error": "backup directory missing", "count": 0}
    dumps = sorted(
        dump_dir.glob("pg-dump-coolify-*.dmp"),
        key=lambda p: (p.stat().st_mtime, p.name),
        reverse=True,
    )
    if not dumps:
        return {"ok": False, "error": "no pg-dump files found", "count": 0}
    newest = dumps[0].stat()
    age_hours = round(max(0.0, (now - newest.st_mtime) / 3600.0), 2)
    total_bytes = sum(p.stat().st_size for p in dumps)
    ok = age_hours <= max_age_hours and newest.st_size >= min_bytes
    result = {
        "ok": ok,
        "count": len(dumps),
        "newest_bytes": newest.st_size,
        "newest_age_hours": age_hours,
        "total_mib": round(total_bytes / (1 << 20), 2),
    }
    if not ok:
        result["error"] = (
            f"newest dump age {age_hours}h > {max_age_hours}h"
            if age_hours > max_age_hours
            else f"newest dump too small ({newest.st_size} bytes)"
        )
    return result


def is_regular(path):
    """True for a regular file, False for anything else, a symlink to a regular file included."""
    try:
        return stat.S_ISREG(os.lstat(path).st_mode)
    except OSError:
        return False


def open_untrusted_sqlite(path, timeout=5):
    """Open a database read-only. Its name and its schema are chosen by whatever wrote it."""
    quoted = urllib.parse.quote(os.fspath(Path(path).resolve()), safe="/")
    con = sqlite3.connect(f"file:{quoted}?mode=ro", uri=True, timeout=timeout)
    try:
        con.execute("PRAGMA query_only = ON")
        con.execute("PRAGMA trusted_schema = OFF")
    except BaseException:
        con.close()
        raise
    return con


def save_snapshot(restored, snap_dir, keep):
    snap_dir = Path(snap_dir)
    snap_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    target = snap_dir / f"compute-jobs-{ts}.sqlite3"
    with tempfile.NamedTemporaryFile(dir=snap_dir, prefix=".compute-jobs-", delete=False) as handle:
        try:
            with open(restored, "rb") as source:
                shutil.copyfileobj(source, handle, CHUNK)
            handle.flush()
            os.fsync(handle.fileno())
            os.chmod(handle.name, 0o600)
            os.replace(handle.name, target)
        except BaseException:
            os.unlink(handle.name)
            raise
    existing = sorted(
        filter(is_regular, snap_dir.glob("compute-jobs-*.sqlite3")),
        key=lambda p: (p.stat().st_mtime, p.name),
        reverse=True,
    )
    for old in existing[keep:]:
        old.unlink(missing_ok=True)
    return target.name


def snapshot_and_verify_sqlite(db_path, snapshot_dir=None, keep=7):
    """Take a consistent online SQLite backup and run PRAGMA integrity_check on the restored copy."""
    if keep < 1:
        raise ValueError("keep must be at least 1")
    db_path = Path(db_path)
    if not is_regular(db_path):
        return {"ok": False, "error": "sqlite database not found or not a regular file"}

    with tempfile.TemporaryDirectory(prefix="cozy-restore-") as tmpdir:
        restored = Path(tmpdir) / "restored.sqlite3"
        try:
            with closing(open_untrusted_sqlite(db_path)) as src, closing(sqlite3.connect(restored)) as dst:
                src.backup(dst)

            # Verify restored copy independently
            with closing(open_untrusted_sqlite(restored)) as check:
                integrity = check.execute("PRAGMA integrity_check").fetchone()[0]
                tables = sorted(
                    r[0] for r in check.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
                )
                row_counts = {}
                for tbl in tables:
                    if tbl.startswith("sqlite_"):
                        continue
                    quoted_tbl = tbl.replace('"', '""')
                    row_counts[tbl] = int(check.execute(f'SELECT COUNT(*) FROM "{quoted_tbl}"').fetchone()[0])
        except sqlite3.Error as err:
            return {"ok": False, "error": f"sqlite restore failed ({type(err).__name__})"}

        saved_snapshot = None
        if integrity == "ok" and snapshot_dir:
            saved_snapshot = save_snapshot(restored, snapshot_dir, keep)

        db_stat = db_path.stat()
        return {
            "ok": integrity == "ok" and "jobs" in row_counts,
            "db_path": str(db_path),
            "db_mtime": datetime.fromtimestamp(db_stat.st_mtime, tz=timezone.utc).isoformat(),
            "integrity": integrity,
            "tables": row_counts,
            "restored_bytes": restored.stat().st_size,
            "snapshot": saved_snapshot,
        }


class UnsafeArchive(Exception):
    pass


def make_private_dirs(root, directory):
    """Create each missing directory as 0700. mkdir(parents=True) would use the umask for parents."""
    path = root
    for part in directory.relative_to(root).parts:
        path = path / part
        path.mkdir(mode=0o700, exist_ok=True)


def extract_regular_files(archive, extract_root):
    """Write only the archive's regular files and directories, within hard limits. Return the member count."""
    count = declared = written = 0
    with tarfile.open(archive, "r:gz") as tar:
        # Iterate instead of getmembers(), so the limits stop a bomb before all of it is read.
        for member in tar:
            count += 1
            if count > MAX_MEMBERS:
                raise UnsafeArchive(f"archive has more than {MAX_MEMBERS} members")
            declared += max(0, member.size)
            if member.size < 0 or declared > MAX_EXTRACTED_BYTES:
                raise UnsafeArchive(f"archive unpacks to more than {MAX_EXTRACTED_BYTES} bytes")
            if not (member.isfile() or member.isdir()):
                continue
            dest = (extract_root / member.name).resolve()
            if dest == extract_root and member.isdir():
                continue
            if extract_root not in dest.parents:
                raise UnsafeArchive(f"unsafe archive member: {member.name}")
            if member.isdir():
                make_private_dirs(extract_root, dest)
                continue
            make_private_dirs(extract_root, dest.parent)
            source = tar.extractfile(member)
            fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            with os.fdopen(fd, "wb") as handle:
                for chunk in iter(lambda: source.read(CHUNK), b""):
                    written += len(chunk)
                    if written > MAX_EXTRACTED_BYTES:
                        raise UnsafeArchive(f"archive unpacks to more than {MAX_EXTRACTED_BYTES} bytes")
                    handle.write(chunk)
        # tarfile stops at its end marker. Reading on makes gzip check its CRC, so a cut-off file fails.
        for chunk in iter(lambda: tar.fileobj.read(CHUNK), b""):
            written += len(chunk)
            if written > MAX_EXTRACTED_BYTES:
                raise UnsafeArchive(f"archive unpacks to more than {MAX_EXTRACTED_BYTES} bytes")
    return count


def check_sqlite_file(path):
    try:
        with closing(open_untrusted_sqlite(path)) as con:
            return con.execute("PRAGMA integrity_check").fetchone()[0]
    except sqlite3.Error as err:
        return f"unreadable ({type(err).__name__})"


def verify_volume_archive(volume_dir, pattern="*.tar.gz", max_age_hours=MAX_VOLUME_AGE_HOURS, now=None):
    """Extract newest matching volume tarball into a temp dir safely and verify structure/SQLite integrity."""
    volume_dir = Path(volume_dir)
    if not volume_dir.is_dir():
        return {"ok": True, "skipped": True, "reason": "no volume backup directory"}
    matches = list(volume_dir.rglob(pattern))
    if not matches:
        return {"ok": True, "skipped": True, "reason": "no volume archives found"}
    archives = sorted(
        filter(is_regular, matches),
        key=lambda p: (p.stat().st_mtime, p.name),
        reverse=True,
    )
    if not archives:
        return {"ok": False, "error": "no volume archive is a regular file"}
    newest = archives[0]
    info = newest.stat()
    age_hours = round(max(0.0, ((time.time() if now is None else now) - info.st_mtime) / 3600.0), 2)
    report = {"ok": False, "archive": newest.name, "archive_bytes": info.st_size, "archive_age_hours": age_hours}
    if age_hours > max_age_hours:
        return {**report, "error": f"newest volume archive age {age_hours}h > {max_age_hours}h"}
    with tempfile.TemporaryDirectory(prefix="cozy-vol-restore-") as tmpdir:
        extract_root = Path(tmpdir).resolve() / "extracted"
        extract_root.mkdir(mode=0o700)
        try:
            members = extract_regular_files(newest, extract_root)
        except UnsafeArchive as err:
            return {**report, "error": str(err)}
        except (tarfile.TarError, zlib.error, EOFError, OSError, ValueError) as err:
            return {**report, "error": f"archive could not be unpacked ({type(err).__name__})"}

        sqlite_checks = {}
        for candidate in sorted(extract_root.rglob("*")):
            if candidate.suffix in (".db", ".sqlite", ".sqlite3") and is_regular(candidate):
                sqlite_checks[str(candidate.relative_to(extract_root))] = check_sqlite_file(candidate)

        return {
            **report,
            "ok": members > 0 and all(v == "ok" for v in sqlite_checks.values()),
            "members": members,
            "sqlite_integrity": sqlite_checks,
        }


def positive_int(value):
    if not value.isdigit() or int(value) < 1:
        raise argparse.ArgumentTypeError("must be at least 1")
    return int(value)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--coolify-dir", default=str(DEFAULT_COOLIFY_DIR))
    parser.add_argument("--volume-dir", default=str(DEFAULT_VOLUME_DIR))
    parser.add_argument("--compute-db", default=None)
    parser.add_argument("--snapshot-dir", default=None, help="Write a bounded Compute SQLite snapshot here")
    parser.add_argument("--keep", type=positive_int, default=7)
    parser.add_argument("--max-coolify-age-hours", type=float, default=36.0)
    parser.add_argument("--max-volume-age-hours", type=float, default=MAX_VOLUME_AGE_HOURS)
    args = parser.parse_args(argv)

    os.umask(0o077)
    coolify = check_coolify_dumps(args.coolify_dir, max_age_hours=args.max_coolify_age_hours)
    compute_path, compute_err = resolve_compute_db(args.compute_db)
    compute = (
        snapshot_and_verify_sqlite(compute_path, snapshot_dir=args.snapshot_dir, keep=args.keep)
        if compute_path
        else {"ok": False, "error": compute_err or "compute sqlite db not found"}
    )
    volumes = verify_volume_archive(args.volume_dir, max_age_hours=args.max_volume_age_hours)
    overall = bool(coolify["ok"] and compute["ok"] and volumes["ok"])
    report = {
        "ok": overall,
        "coolify_dumps": coolify,
        "compute_restore_drill": compute,
        "volume_restore_drill": volumes,
    }
    print(json.dumps(report, indent=2))
    return 0 if overall else 1


if __name__ == "__main__":
    sys.exit(main())
