#!/usr/bin/env python3
"""Verify VPS backup freshness and run non-destructive SQLite/volume restore drills."""

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sqlite3
import sys
import tarfile
import tempfile
import time

DEFAULT_COOLIFY_DIR = Path("/data/coolify/backups/coolify/coolify-db-hostdockerinternal")
DEFAULT_VOLUME_DIR = Path("/data/coolify/backups/volumes")
DEFAULT_COMPUTE_SNAPSHOT_DIR = Path("/data/coolify/backups/compute")


def find_compute_db(explicit=None):
    if explicit:
        path = Path(explicit)
        return path if path.is_file() else None
    volumes_root = Path("/var/lib/docker/volumes")
    if not volumes_root.is_dir():
        return None
    matches = sorted(volumes_root.glob("*-compute-data/_data/jobs.sqlite3"))
    return matches[0] if matches else None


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


def snapshot_and_verify_sqlite(db_path, snapshot_dir=None, keep=7):
    """Take a consistent online SQLite backup and run PRAGMA integrity_check on the restored copy."""
    db_path = Path(db_path)
    if not db_path.is_file():
        return {"ok": False, "error": "sqlite database not found"}

    with tempfile.TemporaryDirectory(prefix="cozy-restore-") as tmpdir:
        restored = Path(tmpdir) / "restored.sqlite3"
        src = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=5)
        try:
            dst = sqlite3.connect(restored)
            try:
                src.backup(dst)
            finally:
                dst.close()
        finally:
            src.close()

        # Verify restored copy independently
        check = sqlite3.connect(f"file:{restored}?mode=ro", uri=True)
        try:
            integrity = check.execute("PRAGMA integrity_check").fetchone()[0]
            tables = sorted(
                r[0] for r in check.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            )
            row_counts = {}
            for tbl in tables:
                if tbl.startswith("sqlite_"):
                    continue
                row_counts[tbl] = int(check.execute(f'SELECT COUNT(*) FROM "{tbl}"').fetchone()[0])
        finally:
            check.close()

        saved_snapshot = None
        if integrity == "ok" and snapshot_dir:
            snap_dir = Path(snapshot_dir)
            snap_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
            ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
            target = snap_dir / f"compute-jobs-{ts}.sqlite3"
            tmp_target = snap_dir / f".compute-jobs-{ts}.sqlite3.tmp"
            tmp_target.write_bytes(restored.read_bytes())
            os.chmod(tmp_target, 0o600)
            tmp_target.replace(target)
            saved_snapshot = target.name
            existing = sorted(
                snap_dir.glob("compute-jobs-*.sqlite3"),
                key=lambda p: (p.stat().st_mtime, p.name),
                reverse=True,
            )
            for old in existing[keep:]:
                old.unlink(missing_ok=True)

        return {
            "ok": integrity == "ok" and "jobs" in row_counts,
            "integrity": integrity,
            "tables": row_counts,
            "restored_bytes": restored.stat().st_size,
            "snapshot": saved_snapshot,
        }


def verify_volume_archive(volume_dir, pattern="*.tar.gz"):
    """Extract newest matching volume tarball into a temp dir safely and verify structure/SQLite integrity."""
    volume_dir = Path(volume_dir)
    if not volume_dir.is_dir():
        return {"ok": True, "skipped": True, "reason": "no volume backup directory"}
    archives = sorted(
        volume_dir.rglob(pattern),
        key=lambda p: (p.stat().st_mtime, p.name),
        reverse=True,
    )
    if not archives:
        return {"ok": True, "skipped": True, "reason": "no volume archives found"}
    newest = archives[0]
    with tempfile.TemporaryDirectory(prefix="cozy-vol-restore-") as tmpdir:
        root = Path(tmpdir).resolve()
        with tarfile.open(newest, "r:gz") as tar:
            members = tar.getmembers()
            for member in members:
                if member.issym() or member.islnk():
                    continue
                dest = (root / member.name).resolve()
                if root != dest and root not in dest.parents:
                    return {"ok": False, "error": f"unsafe archive member: {member.name}"}
            extract_kwargs = {"filter": "data"} if sys.version_info >= (3, 12) else {}
            for member in members:
                if member.isfile() or member.isdir():
                    tar.extract(member, root, **extract_kwargs)

        sqlite_checks = {}
        for candidate in root.rglob("*"):
            if not candidate.is_file():
                continue
            if candidate.suffix in (".db", ".sqlite", ".sqlite3"):
                con = sqlite3.connect(f"file:{candidate}?mode=ro", uri=True)
                try:
                    sqlite_checks[candidate.name] = con.execute("PRAGMA integrity_check").fetchone()[0]
                finally:
                    con.close()

        ok = len(members) > 0 and all(v == "ok" for v in sqlite_checks.values())
        return {
            "ok": ok,
            "archive": newest.name,
            "archive_bytes": newest.stat().st_size,
            "members": len(members),
            "sqlite_integrity": sqlite_checks,
        }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--coolify-dir", default=str(DEFAULT_COOLIFY_DIR))
    parser.add_argument("--volume-dir", default=str(DEFAULT_VOLUME_DIR))
    parser.add_argument("--compute-db", default=None)
    parser.add_argument("--snapshot-dir", default=None, help="Write a bounded Compute SQLite snapshot here")
    parser.add_argument("--keep", type=int, default=7)
    parser.add_argument("--max-coolify-age-hours", type=float, default=36.0)
    args = parser.parse_args(argv)

    os.umask(0o077)
    coolify = check_coolify_dumps(args.coolify_dir, max_age_hours=args.max_coolify_age_hours)
    compute_path = find_compute_db(args.compute_db)
    compute = (
        snapshot_and_verify_sqlite(compute_path, snapshot_dir=args.snapshot_dir, keep=args.keep)
        if compute_path
        else {"ok": False, "error": "compute sqlite db not found"}
    )
    volumes = verify_volume_archive(args.volume_dir)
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
