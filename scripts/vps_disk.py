"""Trim Coolify releases and BuildKit cache. Preview unless --apply is supplied."""

import argparse
import os
import re
import shutil
import subprocess
import syslog
from collections import defaultdict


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


GIB = 1 << 30
FRIDGE = "/var/lib/cozy-fridge-cache"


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


def pressure(disk):
    return disk.free < 20 * GIB or disk.used >= 4 * disk.free


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true")
    mode.add_argument(
        "--check", action="store_true", help="Only log root and Fridge usage"
    )
    mode.add_argument(
        "--guard",
        action="store_true",
        help="Log usage and trim cache under root pressure",
    )
    args = parser.parse_args()
    disk = shutil.disk_usage("/")
    syslog.openlog("cozy-disk")
    if args.check or args.guard:
        report("root", disk, 70, 80)
        if os.path.ismount(FRIDGE):
            report("fridge", shutil.disk_usage(FRIDGE), 85, 95)
        else:
            syslog.syslog(syslog.LOG_ALERT, "Fridge cache mount missing")
        if args.check or not pressure(disk):
            return
        docker("buildx", "prune", "-af", "--max-used-space", "2gb")
        remaining = shutil.disk_usage("/")
        syslog.syslog(
            syslog.LOG_ALERT if pressure(remaining) else syslog.LOG_NOTICE,
            f"Pressure cleanup targeted 2gb, {remaining.free // 2**20} MiB available",
        )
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
    print(
        f"{len(stale)} old release tags, {shutil.disk_usage('/').free // 2**20} MiB free",
        flush=True,
    )
    if not args.apply:
        print(*stale, sep="\n")
        return
    failed = False
    for ref in stale:
        if subprocess.call(["docker", "image", "rm", ref], stdout=subprocess.DEVNULL):
            failed = True
    docker("image", "prune", "-f", "--filter", "until=12h")
    limit = "2gb" if pressure(shutil.disk_usage("/")) else "8gb"
    docker("buildx", "prune", "-af", "--max-used-space", limit)
    print(f"{shutil.disk_usage('/').free // 2**20} MiB free after cleanup")
    if failed:
        raise SystemExit("Some release tags could not be removed")


if __name__ == "__main__":
    main()
