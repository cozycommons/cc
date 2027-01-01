#!/usr/bin/env python3
"""Report deploy speed, Docker layer reuse and disk headroom against their targets."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
import os
import re
import shutil
import statistics
import subprocess
import sys

GIB = 1 << 30
FRIDGE = "/var/lib/cozy-fridge-cache"
DEPLOY_TARGET_SECONDS = 90
ROOT_TARGET_PERCENT = 60
ROOT_FREE_FLOOR_GIB = 20
FRIDGE_TARGET_PERCENT = 85
APPS = {
    "backend": "ghcr.io/cozycommons/commons-backend",
    "frontend": "ghcr.io/cozycommons/commons-web",
    "Compute": "ghcr.io/cozycommons/commons-compute",
    "Crowdset": "ghcr.io/cozycommons/commons-crowdset",
}
UUID_RE = re.compile(r"(?<![a-z0-9])[a-z0-9]{24}(?![a-z0-9])")
SIZE_UNITS = {
    "B": 1, "KB": 10**3, "MB": 10**6, "GB": 10**9, "TB": 10**12,
    "KIB": 1 << 10, "MIB": 1 << 20, "GIB": 1 << 30, "TIB": 1 << 40,
}


def redact(text):
    """Hide live Coolify service UUIDs."""
    return UUID_RE.sub("<uuid>", text)


def run(*args):
    result = subprocess.run(
        args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=60
    )
    if result.returncode:
        raise RuntimeError(redact(f"{' '.join(args)} failed with exit code {result.returncode}"))
    return result.stdout


def docker(*args):
    return run(*([] if os.geteuid() == 0 else ["sudo", "-n"]), "docker", *args)


def parse_cli_json(text):
    """Decode the JSON payload, skipping any update banner the CLI prints before it."""
    decoder = json.JSONDecoder()
    for match in re.finditer(r"^\s*([\[{])", text, re.MULTILINE):
        try:
            return decoder.raw_decode(text, match.start(1))[0]
        except ValueError:
            continue
    raise RuntimeError("Coolify CLI did not return JSON")


def coolify(*args):
    return parse_cli_json(run("coolify", *args, "--format", "json"))


def find_app(apps, name):
    matches = [app for app in apps if (app.get("name") or "").lower() == name.lower()]
    if len(matches) != 1:
        raise RuntimeError(f"expected one Coolify app named {name}, found {len(matches)}")
    return matches[0]


def parse_time(value):
    if not value:
        return None
    # Python 3.9 accepts neither a Z suffix nor every fraction length.
    text = re.sub(r"\.\d+", "", value.strip()).replace("Z", "+00:00")
    parsed = datetime.fromisoformat(text)
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def deploy_durations(deployments, limit):
    """Return seconds for the newest successful deployments, newest first, queue time included."""
    timed = []
    for row in deployments:
        if row.get("status") != "finished":
            continue
        start = parse_time(row.get("created_at"))
        end = parse_time(row.get("finished_at") or row.get("updated_at"))
        if start and end and end >= start:
            timed.append((start, (end - start).total_seconds()))
    timed.sort(key=lambda item: item[0], reverse=True)
    return [seconds for _, seconds in timed[:limit]]


def score(value, target, met):
    return {"value": value, "target": target, "ok": None if value is None else met(value)}


def duration_report(deployments, limit):
    durations = deploy_durations(deployments, limit)

    def within(seconds):
        return seconds <= DEPLOY_TARGET_SECONDS

    return {
        "samples": len(durations),
        "p50_seconds": score(
            round(statistics.median(durations), 1) if durations else None, DEPLOY_TARGET_SECONDS, within
        ),
        "latest_seconds": score(
            round(durations[0], 1) if durations else None, DEPLOY_TARGET_SECONDS, within
        ),
    }


def release_pair(image_rows, repositories, running):
    """Return the image IDs of the running release and the one built before it."""
    releases = {}
    for row in image_rows:
        repository, tag, image, created = row.split("\t")
        if repository in repositories and not tag.endswith("-build"):
            releases.setdefault(image, created)
    ordered = sorted(releases, key=lambda image: releases[image], reverse=True)
    current = next((i for i, image in enumerate(ordered) if image in running), 0)
    pair = ordered[current:current + 2]
    return (pair + [None, None])[:2]


def layer_reuse(current, previous):
    # Docker stores a layer per parent chain, so only the common prefix is really shared.
    shared = 0
    for ours, theirs in zip(current, previous):
        if ours != theirs:
            break
        shared += 1
    return {
        "shared_layers": shared,
        "total_layers": len(current),
        "ratio": round(shared / len(current), 3) if current else None,
    }


def layer_report(uuids):
    image_rows = docker(
        "image", "ls", "--no-trunc", "--format", "{{.Repository}}\t{{.Tag}}\t{{.ID}}\t{{.CreatedAt}}"
    ).splitlines()
    containers = docker("ps", "-q", "--no-trunc").split()
    running = set()
    if containers:
        running = set(docker("container", "inspect", "--format", "{{.Image}}", *containers).split())
    pairs = {
        name: release_pair(image_rows, {uuid, APPS[name]}, running) for name, uuid in uuids.items()
    }
    images = sorted({image for pair in pairs.values() for image in pair if image})
    layers = {}
    if images:
        rows = docker("image", "inspect", "--format", "{{json .RootFS.Layers}}", *images).splitlines()
        layers = {image: json.loads(row) or [] for image, row in zip(images, rows)}
    return {
        name: layer_reuse(layers[current], layers[previous]) if previous else None
        for name, (current, previous) in pairs.items()
    }


def parse_size(text):
    match = re.fullmatch(r"([\d.]+)\s*([A-Za-z]+)", text.strip())
    if not match or match.group(2).upper() not in SIZE_UNITS:
        raise RuntimeError(f"unknown size {text!r}")
    return int(float(match.group(1)) * SIZE_UNITS[match.group(2).upper()])


def buildkit_cache_bytes():
    match = re.search(r"^Total:\s*(\S.*)$", docker("buildx", "du"), re.MULTILINE)
    if not match:
        raise RuntimeError("docker buildx du did not report a total")
    return parse_size(match.group(1))


def used_percent(disk):
    return round(100 * disk.used / (disk.used + disk.free), 1)


def disk_report():
    root = shutil.disk_usage("/")
    report = {
        "root_used_percent": score(
            used_percent(root), ROOT_TARGET_PERCENT, lambda value: value <= ROOT_TARGET_PERCENT
        ),
        "root_free_gib": score(
            round(root.free / GIB, 1), ROOT_FREE_FLOOR_GIB, lambda value: value >= ROOT_FREE_FLOOR_GIB
        ),
    }
    fridge = used_percent(shutil.disk_usage(FRIDGE)) if os.path.ismount(FRIDGE) else None
    report["fridge_used_percent"] = score(
        fridge, FRIDGE_TARGET_PERCENT, lambda value: value <= FRIDGE_TARGET_PERCENT
    )
    return report


def collect(limit):
    errors = []

    def attempt(label, function, *args):
        try:
            return function(*args)
        except (OSError, subprocess.SubprocessError, RuntimeError, ValueError) as err:
            detail = "timed out" if isinstance(err, subprocess.TimeoutExpired) else err
            errors.append(redact(f"{label}: {detail}"))
            return None

    with ThreadPoolExecutor(max_workers=6) as pool:
        cache = pool.submit(attempt, "BuildKit cache", buildkit_cache_bytes)
        apps = attempt("Coolify apps", coolify, "app", "list") or []
        uuids = {}
        for name in APPS if apps else ():
            app = attempt(name, find_app, apps, name)
            if app:
                uuids[name] = app["uuid"]
        layers = pool.submit(attempt, "Docker layers", layer_report, uuids) if uuids else None
        histories = {
            name: pool.submit(attempt, f"{name} deployments", coolify, "app", "deployments", "list", uuid)
            for name, uuid in uuids.items()
        }
        reuse = (layers.result() if layers else None) or {}
        app_reports = {
            name: {**duration_report(history.result() or [], limit), "layer_reuse": reuse.get(name)}
            for name, history in histories.items()
        }
        host = attempt("Host disk", disk_report) or {}
        host["buildkit_cache_bytes"] = cache.result()
    return {"apps": app_reports, "host": host, "errors": errors}


def show(metric, unit):
    if metric["value"] is None:
        return "n/a"
    return f"{metric['value']:g}{unit} {'ok' if metric['ok'] else 'MISS'}"


def render(report):
    lines = [
        f"Deploys (target {DEPLOY_TARGET_SECONDS}s, queue time included)",
        f"  {'APP':<10} {'RUNS':>4} {'P50':>14} {'LATEST':>14}  SHARED LAYERS",
    ]
    for name, app in report["apps"].items():
        reuse = app["layer_reuse"]
        shared = "n/a"
        if reuse and reuse["ratio"] is not None:
            shared = f"{reuse['shared_layers']}/{reuse['total_layers']} ({reuse['ratio']:.0%})"
        lines.append(
            f"  {name:<10} {app['samples']:>4} {show(app['p50_seconds'], 's'):>14} "
            f"{show(app['latest_seconds'], 's'):>14}  {shared}"
        )
    host = report["host"]
    lines += ["", "Host"]
    for key, label, unit, bound in (
        ("root_used_percent", "Root used", "%", "at most"),
        ("root_free_gib", "Root free", " GiB", "at least"),
        ("fridge_used_percent", "Fridge used", "%", "at most"),
    ):
        if key in host:
            lines.append(f"  {label:<15} {show(host[key], unit)} (target {bound} {host[key]['target']}{unit})")
    cache = host["buildkit_cache_bytes"]
    lines.append(f"  {'BuildKit cache':<15} {'n/a' if cache is None else f'{cache / GIB:.1f} GiB'}")
    if report["errors"]:
        lines += ["", "Not measured"] + [f"  {error}" for error in report["errors"]]
    return "\n".join(lines)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", action="store_true", help="print JSON instead of a table")
    parser.add_argument("--limit", type=int, default=10, help="recent successful deployments per app")
    args = parser.parse_args(argv)
    if args.limit < 1:
        parser.error("--limit must be at least 1")
    report = collect(args.limit)
    print(json.dumps(report, indent=2) if args.json else render(report))
    return 1 if report["errors"] else 0


if __name__ == "__main__":
    sys.exit(main())
