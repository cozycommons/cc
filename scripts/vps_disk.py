"""Trim Coolify releases and BuildKit cache. Preview unless --apply is supplied."""

import argparse
import re
import shutil
import syslog
import subprocess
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument(
        "--check", action="store_true", help="Log root usage and alert at 80%%"
    )
    args = parser.parse_args()
    if args.check:
        disk = shutil.disk_usage("/")
        usage = 100 * disk.used / (disk.used + disk.free)
        syslog.openlog("cozy-disk")
        syslog.syslog(
            syslog.LOG_ALERT if usage >= 80 else syslog.LOG_INFO,
            f"root {usage:.1f}% used, {disk.free // 2**20} MiB available",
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
    docker("buildx", "prune", "-af", "--max-used-space", "8gb")
    print(f"{shutil.disk_usage('/').free // 2**20} MiB free after cleanup")
    if failed:
        raise SystemExit("Some release tags could not be removed")


if __name__ == "__main__":
    main()
