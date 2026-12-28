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
import tempfile
import time
from typing import NamedTuple
import urllib.request

GIB = 1 << 30
MIB = 1 << 20
FRIDGE = "/var/lib/cozy-fridge-cache"
DEFAULT_NTFY_TOPIC_FILE = Path("/etc/cozy-alerts/ntfy-topic")
DEFAULT_STATE_FILE = Path("/var/lib/cozy-disk/alert-state.json")
DEFAULT_COOLIFY_BACKUP_DIR = Path("/data/coolify/backups/coolify/coolify-db-hostdockerinternal")
NTFY_URL = "https://ntfy.sh/"
TOPIC_RE = re.compile(r"[A-Za-z0-9_-]{1,64}")
ALERT_COOLDOWN_SECONDS = 3600
RECOVERY_POLLS = 2
SOURCE_RELEASE_RE = re.compile(r"[a-z0-9]{24}(?:_[a-z0-9_-]+)?:[0-9a-f]{40}")
GHCR_RELEASE_RE = re.compile(
    r"ghcr\.io/cozycommons/commons-(?:backend|web|compute|crowdset):sha-[0-9a-f]{7,40}"
)
UUID_RE = re.compile(r"(?<![a-z0-9])[a-z0-9]{24}(?![a-z0-9])")


class Limits(NamedTuple):
    disk_pressure_gb: int  # Free root space below this is pressure.
    root_warn_pct: int
    root_crit_pct: int  # Root usage at or above this is also pressure.
    mem_warn_mb: int
    mem_crit_mb: int
    buildkit_keep_gb: int
    buildkit_pressure_gb: int = 2

    @property
    def pressure_target_gb(self):
        return min(self.buildkit_pressure_gb, self.buildkit_keep_gb)


# nano is for hosts with about 2 GiB of RAM and a 25 GiB disk, where the standard limits always alert.
PROFILES = {
    "standard": Limits(20, 70, 80, 2048, 1024, 8),
    "nano": Limits(4, 75, 85, 512, 256, 1),
}
STANDARD = PROFILES["standard"]
LIMIT_VARIABLES = {
    "VPS_DISK_PRESSURE_GB": "disk_pressure_gb",
    "VPS_MEM_WARN_MB": "mem_warn_mb",
    "VPS_MEM_CRIT_MB": "mem_crit_mb",
    "VPS_BUILDKIT_KEEP_GB": "buildkit_keep_gb",
}


def load_limits(profile=None, env=None):
    """Return the profile's limits with any VPS_* overrides. An empty variable counts as unset."""
    env = os.environ if env is None else env
    profile = profile or env.get("VPS_PROFILE") or "standard"
    if profile not in PROFILES:
        raise ValueError(f"VPS_PROFILE must be one of: {', '.join(PROFILES)}")
    overrides = {}
    for variable, field in LIMIT_VARIABLES.items():
        value = env.get(variable)
        if value:
            try:
                overrides[field] = positive_int(value)
            except (argparse.ArgumentTypeError, ValueError):
                raise ValueError(f"{variable} must be a whole number of at least 1") from None
    limits = PROFILES[profile]._replace(**overrides)
    if limits.mem_crit_mb > limits.mem_warn_mb:
        raise ValueError(
            f"critical memory ({limits.mem_crit_mb} MiB) is above the warning ({limits.mem_warn_mb} MiB): "
            "set VPS_MEM_WARN_MB and VPS_MEM_CRIT_MB together"
        )
    return limits


def size_label(mib):
    return f"{mib // 1024} GiB" if mib % 1024 == 0 else f"{mib} MiB"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


# The request body holds the private topic, so never resend it to another host.
HTTP = urllib.request.build_opener(NoRedirect())


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True).splitlines()


def obsolete(rows, protected):
    """Yield release tags older than each repository's active image and the one before it.

    Several tags can share an image, so retention counts distinct image IDs. Counting tags
    could keep two names for the active image and delete the only one to roll back to.
    """
    releases = defaultdict(lambda: defaultdict(list))
    for row in rows:
        ref, image, created = row.split(maxsplit=2)
        if SOURCE_RELEASE_RE.fullmatch(ref) or GHCR_RELEASE_RE.fullmatch(ref):
            releases[ref.split(":")[0]][image].append((created, ref))
    for images in releases.values():
        newest_first = sorted(images, key=lambda image: (max(images[image]), image), reverse=True)
        active = next((i for i, image in enumerate(newest_first) if image in protected), None)
        if active is None:
            continue
        for image in newest_first[active + 2 :]:
            if image not in protected:
                for _, ref in sorted(images[image], reverse=True):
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


def pressure(disk, limits=STANDARD):
    critical = limits.root_crit_pct
    return disk.free < limits.disk_pressure_gb * GIB or disk.used * (100 - critical) >= critical * disk.free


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
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "r", encoding="utf-8") as handle:
        info = os.fstat(handle.fileno())
        if (
            not stat.S_ISREG(info.st_mode)
            or stat.S_IMODE(info.st_mode) != 0o600
            or info.st_uid != os.getuid()
        ):
            raise ValueError("ntfy topic file must be a mode-0600 regular file owned by current user")
        topic = handle.read(256).strip()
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
    with HTTP.open(req, timeout=10) as resp:
        body = json.loads(resp.read(64 * 1024))
    if body.get("event") != "message":
        raise RuntimeError("ntfy publish rejected")


def save_state(state_path, state):
    state_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        "w", dir=state_path.parent, prefix=".alert-state-", delete=False
    ) as handle:
        try:
            handle.write(json.dumps(state))
            handle.flush()
            os.chmod(handle.name, 0o600)
            os.replace(handle.name, state_path)
        except BaseException:
            os.unlink(handle.name)
            raise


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
        saved = json.loads(state_path.read_text())
    except (OSError, ValueError):
        saved = {}
    if not isinstance(saved, dict):
        saved = {}

    # A value near its limit can pass one check and fail the next, so an alert clears only
    # after several healthy checks in a row.
    was_active = saved.get("active", [])
    healthy = {key: saved.get("healthy", {}).get(key, 0) + 1 for key in was_active if key not in alerts}
    active = [key for key in was_active if healthy.get(key, 0) < RECOVERY_POLLS]
    state = {
        "active": active,
        "sent": int(saved.get("sent", 0)),
        "healthy": {key: count for key, count in healthy.items() if key in active},
    }
    outcome = None

    if alerts:
        if not set(alerts).issubset(active) or now - state["sent"] >= ALERT_COOLDOWN_SECONDS:
            summary = "; ".join(f"{k}: {alerts[k]}" for k in sorted(alerts))
            try:
                send_ntfy(topic, f"cozy-vps alert — {summary}", priority="high", title="Cozy VPS Alert")
            except Exception as exc:
                syslog.syslog(syslog.LOG_WARNING, f"External alert delivery failed: {type(exc).__name__}")
                return "failed"
            state["active"] = sorted({*active, *alerts})
            state["sent"] = now
            outcome = "sent"
    elif was_active and not active:
        try:
            send_ntfy(
                topic,
                f"cozy-vps recovered — cleared: {', '.join(was_active)}",
                priority="default",
                title="Cozy VPS Recovered",
            )
        except Exception as exc:
            syslog.syslog(syslog.LOG_WARNING, f"Recovery alert delivery failed: {type(exc).__name__}")
            return "failed"
        state["sent"] = now
        outcome = "recovered"

    if state != saved and (saved or outcome):
        save_state(state_path, state)
    return outcome


def prune_old_backups(backup_dir, keep=14, apply=False):
    if keep < 1:
        raise ValueError("keep must be at least 1")
    backup_dir = Path(backup_dir)
    if not backup_dir.is_dir():
        return []
    dumps = []
    for path in backup_dir.glob("pg-dump-coolify-*.dmp"):
        info = path.lstat()
        if stat.S_ISREG(info.st_mode):
            dumps.append((info.st_mtime, path.name, path))
    dumps.sort(reverse=True)
    stale = [path for _, _, path in dumps[keep:]]
    if apply:
        for path in stale:
            path.unlink(missing_ok=True)
    return stale


def positive_int(value):
    if not value.isdigit() or int(value) < 1:
        raise argparse.ArgumentTypeError("must be at least 1")
    return int(value)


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
    parser.add_argument(
        "--profile", choices=PROFILES,
        help="Limits for this host size (default: $VPS_PROFILE, then standard). "
        f"{', '.join(LIMIT_VARIABLES)} override single limits.",
    )
    parser.add_argument("--ntfy-topic-file", default=str(DEFAULT_NTFY_TOPIC_FILE))
    parser.add_argument("--state-file", default=str(DEFAULT_STATE_FILE))
    parser.add_argument("--coolify-backup-dir", default=str(DEFAULT_COOLIFY_BACKUP_DIR))
    parser.add_argument("--max-coolify-backups", type=positive_int, default=14)
    args = parser.parse_args()
    try:
        limits = load_limits(args.profile)
    except ValueError as exc:
        parser.error(str(exc))
    os.umask(0o077)
    disk = shutil.disk_usage("/")
    syslog.openlog("cozy-disk")
    if args.check or args.guard:
        alerts = {}
        root_usage = report("root", disk, limits.root_warn_pct, limits.root_crit_pct)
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
            avail_mib = avail_mem // MIB
            if avail_mem < limits.mem_crit_mb * MIB:
                syslog.syslog(syslog.LOG_ALERT, f"memory low: {avail_mib} MiB available")
                alerts["memory"] = f"{avail_mib} MiB available (<{size_label(limits.mem_crit_mb)})"
            elif avail_mem < limits.mem_warn_mb * MIB:
                syslog.syslog(syslog.LOG_WARNING, f"memory tight: {avail_mib} MiB available")

        unhealthy = unhealthy_containers()
        if unhealthy:
            syslog.syslog(syslog.LOG_ALERT, f"unhealthy containers: {', '.join(unhealthy)}")
            # ntfy.sh is a public service, so the live service UUIDs stay in the local log.
            names = UUID_RE.sub("<uuid>", ", ".join(unhealthy))
            alerts["containers"] = f"unhealthy: {names}"

        if args.check:
            return

        if pressure(disk, limits):
            target = f"{limits.pressure_target_gb}gb"
            docker("buildx", "prune", "-af", "--max-used-space", target)
            remaining = shutil.disk_usage("/")
            rem_usage = 100 * remaining.used / (remaining.used + remaining.free)
            still_pressured = pressure(remaining, limits)
            syslog.syslog(
                syslog.LOG_ALERT if still_pressured else syslog.LOG_NOTICE,
                f"Pressure cleanup targeted {target}, {remaining.free // 2**20} MiB available",
            )
            if still_pressured:
                alerts["root_disk"] = f"{rem_usage:.1f}% used, {remaining.free // 2**20} MiB free after cache trim"
        elif root_usage >= limits.root_crit_pct:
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
    under_pressure = pressure(shutil.disk_usage("/"), limits)
    keep_gb = limits.pressure_target_gb if under_pressure else limits.buildkit_keep_gb
    docker("buildx", "prune", "-af", "--max-used-space", f"{keep_gb}gb")
    prune_old_backups(args.coolify_backup_dir, keep=args.max_coolify_backups, apply=True)
    print(f"{shutil.disk_usage('/').free // 2**20} MiB free after cleanup")
    if failed:
        raise SystemExit("Some release tags could not be removed")


if __name__ == "__main__":
    main()
