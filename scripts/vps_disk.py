"""Trim Coolify releases, bound backups and BuildKit cache, and guard VPS health."""

import argparse
from collections import defaultdict
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import syslog
import time
import urllib.request

GIB = 1 << 30
FRIDGE = "/var/lib/cozy-fridge-cache"
DEFAULT_NTFY_TOPIC_FILE = Path("/etc/cozy-alerts/ntfy-topic")
DEFAULT_STATE_FILE = Path("/var/lib/cozy-disk/alert-state.json")
DEFAULT_COOLIFY_BACKUP_DIR = Path("/data/coolify/backups/coolify/coolify-db-hostdockerinternal")
NTFY_URL = "https://ntfy.sh/"
TOPIC_RE = re.compile(r"[A-Za-z0-9_-]{1,64}")
ALERT_COOLDOWN_SECONDS = 3600


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True).splitlines()


def obsolete(rows, protected):
    releases = defaultdict(list)
    for row in rows:
        ref, image, created = row.split(maxsplit=2)
        if re.fullmatch(r"[a-z0-9]{24}(?:_[a-z0-9_-]+)?:[0-9a-f]{40}", ref):
            releases[ref.split(":")[0]].append((created, image, ref))
    for versions in releases.values():
        versions.sort(reverse=True)
        active = next(
            (i for i, (_, image, _) in enumerate(versions) if image in protected), None
        )
        if active is None:
            continue
        for _, image, ref in versions[active + 2 :]:
            if image not in protected:
                yield ref


def report(label, disk, warning, critical):
    usage = 100 * disk.used / (disk.used + disk.free)
    priority = syslog.LOG_INFO
    if usage >= critical:
        priority = syslog.LOG_ALERT
    elif usage >= warning:
        priority = syslog.LOG_WARNING
    syslog.syslog(
        priority, f"{label} {usage:.1f}% used, {disk.free // 2**20} MiB available"
    )
    return usage


def pressure(disk):
    return disk.free < 20 * GIB or disk.used >= 4 * disk.free


def available_memory_bytes(meminfo_path=Path("/proc/meminfo")):
    try:
        text = meminfo_path.read_text()
    except OSError:
        return None
    for line in text.splitlines():
        if line.startswith("MemAvailable:"):
            parts = line.split()
            if len(parts) >= 2 and parts[1].isdigit():
                return int(parts[1]) * 1024
    return None


def unhealthy_containers():
    try:
        rows = docker("ps", "--filter", "health=unhealthy", "--format", "{{.Names}}")
    except (OSError, subprocess.CalledProcessError):
        return []
    return sorted(row.strip() for row in rows if row.strip())


def read_private_topic(path):
    path = Path(path)
    if not path.exists():
        return None
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "r", encoding="utf-8") as handle:
        info = os.fstat(handle.fileno())
        if (
            not stat.S_ISREG(info.st_mode)
            or stat.S_IMODE(info.st_mode) != 0o600
            or info.st_uid != os.getuid()
        ):
            raise ValueError("ntfy topic file must be a mode-0600 regular file owned by current user")
        topic = handle.read().strip()
    if not TOPIC_RE.fullmatch(topic):
        raise ValueError("invalid ntfy topic")
    return topic


def send_ntfy(topic, message, priority="high", title="Cozy VPS alert"):
    payload = json.dumps({
        "topic": topic,
        "title": title,
        "message": message,
        "priority": 4 if priority == "high" else 3,
    }).encode()
    req = urllib.request.Request(
        NTFY_URL,
        data=payload,
        headers={"Content-Type": "application/json", "User-Agent": "cozy-disk/1"},
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        body = json.loads(resp.read(64 * 1024))
    if body.get("event") != "message":
        raise RuntimeError("ntfy publish rejected")


def dispatch_alerts(alerts, topic_file, state_file, now=None):
    now = int(time.time()) if now is None else int(now)
    try:
        topic = read_private_topic(topic_file)
    except Exception as exc:
        syslog.syslog(syslog.LOG_WARNING, f"External alerting disabled: {exc}")
        return None
    if not topic:
        return None

    state_path = Path(state_file)
    try:
        state = json.loads(state_path.read_text()) if state_path.exists() else {}
    except (OSError, ValueError):
        state = {}

    prev_active = state.get("active", [])
    last_sent = int(state.get("sent", 0))
    current_keys = sorted(alerts.keys())
    outcome = None

    if current_keys:
        new_issue = not set(current_keys).issubset(set(prev_active))
        if new_issue or now - last_sent >= ALERT_COOLDOWN_SECONDS:
            summary = "; ".join(f"{k}: {alerts[k]}" for k in current_keys)
            try:
                send_ntfy(topic, f"cozy-vps alert — {summary}", priority="high", title="Cozy VPS Alert")
            except Exception as exc:
                syslog.syslog(syslog.LOG_WARNING, f"External alert delivery failed: {type(exc).__name__}")
                return "failed"
            state = {"active": current_keys, "sent": now}
            outcome = "sent"
    elif prev_active:
        try:
            send_ntfy(
                topic,
                f"cozy-vps recovered — cleared: {', '.join(prev_active)}",
                priority="default",
                title="Cozy VPS Recovered",
            )
        except Exception as exc:
            syslog.syslog(syslog.LOG_WARNING, f"Recovery alert delivery failed: {type(exc).__name__}")
            return "failed"
        state = {"active": [], "sent": now}
        outcome = "recovered"

    if outcome in ("sent", "recovered"):
        state_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        tmp = state_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(state))
        tmp.replace(state_path)
    return outcome


def prune_old_backups(backup_dir, keep=14, apply=False):
    backup_dir = Path(backup_dir)
    if not backup_dir.is_dir():
        return []
    dumps = sorted(
        backup_dir.glob("pg-dump-coolify-*.dmp"),
        key=lambda p: (p.stat().st_mtime, p.name),
        reverse=True,
    )
    stale = dumps[keep:]
    if apply:
        for path in stale:
            path.unlink(missing_ok=True)
    return stale


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true")
    mode.add_argument(
        "--check", action="store_true", help="Only log root, Fridge, memory and container health"
    )
    mode.add_argument(
        "--guard",
        action="store_true",
        help="Log usage, trim cache under root pressure, and send external alerts",
    )
    parser.add_argument("--ntfy-topic-file", default=str(DEFAULT_NTFY_TOPIC_FILE))
    parser.add_argument("--state-file", default=str(DEFAULT_STATE_FILE))
    parser.add_argument("--coolify-backup-dir", default=str(DEFAULT_COOLIFY_BACKUP_DIR))
    parser.add_argument("--max-coolify-backups", type=int, default=14)
    args = parser.parse_args()
    disk = shutil.disk_usage("/")
    syslog.openlog("cozy-disk")
    if args.check or args.guard:
        alerts = {}
        root_usage = report("root", disk, 70, 80)
        if os.path.ismount(FRIDGE):
            fridge_disk = shutil.disk_usage(FRIDGE)
            fridge_usage = report("fridge", fridge_disk, 85, 95)
            if fridge_usage >= 95:
                alerts["fridge"] = f"{fridge_usage:.1f}% used ({fridge_disk.free // 2**20} MiB free)"
        else:
            syslog.syslog(syslog.LOG_ALERT, "Fridge cache mount missing")
            alerts["fridge"] = "cache mount missing"

        avail_mem = available_memory_bytes()
        if avail_mem is not None:
            avail_mib = avail_mem // (1 << 20)
            if avail_mem < 1 * GIB:
                syslog.syslog(syslog.LOG_ALERT, f"memory low: {avail_mib} MiB available")
                alerts["memory"] = f"{avail_mib} MiB available (<1 GiB)"
            elif avail_mem < 2 * GIB:
                syslog.syslog(syslog.LOG_WARNING, f"memory tight: {avail_mib} MiB available")

        unhealthy = unhealthy_containers()
        if unhealthy:
            syslog.syslog(syslog.LOG_ALERT, f"unhealthy containers: {', '.join(unhealthy)}")
            alerts["containers"] = f"unhealthy: {', '.join(unhealthy)}"

        if args.check:
            return

        if pressure(disk):
            docker("buildx", "prune", "-af", "--max-used-space", "2gb")
            remaining = shutil.disk_usage("/")
            rem_usage = 100 * remaining.used / (remaining.used + remaining.free)
            still_pressured = pressure(remaining)
            syslog.syslog(
                syslog.LOG_ALERT if still_pressured else syslog.LOG_NOTICE,
                f"Pressure cleanup targeted 2gb, {remaining.free // 2**20} MiB available",
            )
            if still_pressured:
                alerts["root_disk"] = f"{rem_usage:.1f}% used, {remaining.free // 2**20} MiB free after cache trim"
        elif root_usage >= 80:
            alerts["root_disk"] = f"{root_usage:.1f}% used, {disk.free // 2**20} MiB free"

        dispatch_alerts(alerts, args.ntfy_topic_file, args.state_file)
        return

    containers = docker("ps", "-aq", "--no-trunc")
    if not containers:
        raise SystemExit("No containers found")
    protected = set(
        docker("container", "inspect", "--format", "{{.Image}}", *containers)
    )
    rows = docker(
        "image",
        "ls",
        "--no-trunc",
        "--format",
        "{{.Repository}}:{{.Tag}} {{.ID}} {{.CreatedAt}}",
    )
    stale = list(obsolete(rows, protected))
    stale_backups = prune_old_backups(
        args.coolify_backup_dir, keep=args.max_coolify_backups, apply=False
    )
    print(
        f"{len(stale)} old release tags, {len(stale_backups)} old Coolify backups, "
        f"{shutil.disk_usage('/').free // 2**20} MiB free",
        flush=True,
    )
    if not args.apply:
        if stale:
            print(*stale, sep="\n")
        return
    failed = False
    for ref in stale:
        if subprocess.call(["docker", "image", "rm", ref], stdout=subprocess.DEVNULL):
            failed = True
    docker("image", "prune", "-f", "--filter", "until=12h")
    limit = "2gb" if pressure(shutil.disk_usage("/")) else "8gb"
    docker("buildx", "prune", "-af", "--max-used-space", limit)
    prune_old_backups(args.coolify_backup_dir, keep=args.max_coolify_backups, apply=True)
    print(f"{shutil.disk_usage('/').free // 2**20} MiB free after cleanup")
    if failed:
        raise SystemExit("Some release tags could not be removed")


if __name__ == "__main__":
    main()
