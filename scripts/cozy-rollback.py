#!/usr/bin/env python3
"""Health-gated verification and automated rollback helper for Coolify apps."""

import argparse
import json
import subprocess
import sys
import time
import urllib.error
import urllib.request

HEALTH_ENDPOINTS = {
    "backend": ("https://api.cozycommons.dev/ready", "json_ready"),
    "frontend": ("https://cozycommons.dev/healthz", "status_200"),
    "compute": ("https://compute.cozycommons.dev/compute/health", "json_ok"),
    "crowdset": ("https://cozycommons.dev/crowd-set/health", "status_200"),
}


def run_coolify(*args):
    out = subprocess.check_output(["coolify", *args], text=True, stderr=subprocess.DEVNULL)
    # Strip coolify CLI update banner lines before JSON payload
    start = min((i for i in (out.find("{"), out.find("[")) if i != -1), default=0)
    return json.loads(out[start:])


def resolve_app(name_or_uuid):
    apps = run_coolify("app", "list", "--format", "json")
    wanted = name_or_uuid.lower()
    matches = [
        app
        for app in apps
        if app.get("uuid") == name_or_uuid or (app.get("name") or "").lower() == wanted
    ]
    if len(matches) != 1:
        names = ", ".join(sorted(app.get("name", "") for app in apps))
        raise RuntimeError(f"Expected 1 app matching {name_or_uuid!r}, found {len(matches)} ({names})")
    return matches[0]


def pick_rollback_commit(rollback_data, explicit_commit=None):
    images = rollback_data.get("images") or []
    current = rollback_data.get("current")
    if explicit_commit:
        for img in images:
            tag = img.get("tag") or ""
            if tag == explicit_commit or tag.startswith(explicit_commit):
                return tag
        raise RuntimeError(f"Commit {explicit_commit!r} not found in local rollback images")
    for img in images:
        tag = img.get("tag") or ""
        if tag and not img.get("is_current") and tag != current:
            return tag
    raise RuntimeError("No previous rollback image available")


def check_health(app_name, timeout=5):
    spec = HEALTH_ENDPOINTS.get(app_name.lower())
    if not spec:
        return True, "no health endpoint registered"
    url, kind = spec
    req = urllib.request.Request(url, headers={"User-Agent": "cozy-rollback/1"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read(64 * 1024)
            if resp.status != 200:
                return False, f"HTTP {resp.status}"
            if kind == "status_200":
                return True, "HTTP 200"
            data = json.loads(body)
            if kind == "json_ready":
                return (data.get("status") == "ready"), f"status={data.get('status')}"
            if kind == "json_ok":
                return (data.get("ok") is True), f"ok={data.get('ok')}"
            return True, "ok"
    except urllib.error.HTTPError as err:
        return False, f"HTTP {err.code}"
    except Exception as exc:
        return False, type(exc).__name__


def wait_for_health(app_name, deadline_seconds=90, interval=5):
    deadline = time.monotonic() + deadline_seconds
    last_detail = "unverified"
    while True:
        ok, detail = check_health(app_name)
        last_detail = detail
        if ok:
            return True, detail
        if time.monotonic() >= deadline:
            return False, last_detail
        time.sleep(interval)


def execute_rollback(uuid, commit):
    subprocess.check_call(
        ["coolify", "app", "rollback", "run", uuid, "--commit", commit],
        stdout=subprocess.DEVNULL,
    )


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", action="store_true", help="Inspect health and rollback readiness for all core apps")
    mode.add_argument("--rollback", metavar="APP", help="Rollback an app to its previous image (preview unless --apply)")
    mode.add_argument("--guard", metavar="APP", help="Wait for health; rollback automatically on failure with --auto-rollback")
    parser.add_argument("--commit", default=None, help="Explicit commit SHA for --rollback")
    parser.add_argument("--apply", action="store_true", help="Execute rollback instead of previewing")
    parser.add_argument("--auto-rollback", action="store_true", help="Automatically trigger rollback if --guard times out")
    parser.add_argument("--timeout", type=int, default=90, help="Seconds to wait for health in --guard or post-rollback")
    args = parser.parse_args(argv)

    try:
        if args.check:
            results = []
            all_ok = True
            for name in ("backend", "frontend", "Compute", "Crowdset"):
                app = resolve_app(name)
                rb = run_coolify("app", "rollback", "images", app["uuid"])
                ok, detail = check_health(name)
                try:
                    prev = pick_rollback_commit(rb)
                except RuntimeError:
                    prev = None
                if not ok:
                    all_ok = False
                results.append({
                    "app": app["name"],
                    "healthy": ok,
                    "detail": detail,
                    "current": (rb.get("current") or "")[:12] or None,
                    "rollback_candidate": prev[:12] if prev else None,
                    "local_images": len(rb.get("images") or []),
                })
            print(json.dumps(results, indent=2))
            return 0 if all_ok else 1

        target_name = args.rollback or args.guard
        app = resolve_app(target_name)
        rb = run_coolify("app", "rollback", "images", app["uuid"])

        if args.rollback:
            commit = pick_rollback_commit(rb, args.commit)
            print(f"{app['name']} ({app['uuid']}): rollback target {commit[:12]} (current={(rb.get('current') or 'none')[:12]})")
            if not args.apply:
                print("Preview only. Re-run with --apply to execute.")
                return 0
            execute_rollback(app["uuid"], commit)
            ok, detail = wait_for_health(app["name"], deadline_seconds=args.timeout)
            print(f"Post-rollback health: {'ok' if ok else 'failed'} ({detail})")
            return 0 if ok else 1

        # --guard mode
        ok, detail = wait_for_health(app["name"], deadline_seconds=args.timeout)
        if ok:
            print(f"{app['name']}: healthy ({detail})")
            return 0
        print(f"{app['name']}: unhealthy after {args.timeout}s ({detail})", file=sys.stderr)
        if not args.auto_rollback:
            return 1
        commit = pick_rollback_commit(rb)
        print(f"{app['name']}: triggering automatic rollback to {commit[:12]}", file=sys.stderr)
        execute_rollback(app["uuid"], commit)
        recovered, rec_detail = wait_for_health(app["name"], deadline_seconds=args.timeout)
        print(f"{app['name']}: rollback recovery {'ok' if recovered else 'failed'} ({rec_detail})", file=sys.stderr)
        return 0 if recovered else 2
    except Exception as exc:
        print(f"cozy-rollback: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
