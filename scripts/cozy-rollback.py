#!/usr/bin/env python3
"""Health-gated verification and automated rollback helper for Coolify apps."""

import argparse
import json
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

HEALTH_ENDPOINTS = {
    "backend": ("https://api.cozycommons.dev/ready", "json_ready"),
    "frontend": ("https://cozycommons.dev/healthz", "text_ok"),
    "compute": ("https://compute.cozycommons.dev/compute/health", "json_ok"),
    "crowdset": ("https://cozycommons.dev/crowd-set/health", "json_status_ok"),
}
COMMAND_TIMEOUT = 60
UUID_RE = re.compile(r"[a-z0-9]{24}")
EMBEDDED_UUID_RE = re.compile(r"(?<![a-z0-9])[a-z0-9]{24}(?![a-z0-9])")
# Source-built images are tagged with a commit, GHCR images with sha-<commit>. Moving tags never match.
COMMIT_RE = re.compile(r"(?:sha-)?[0-9a-f]{7,40}")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


HTTP = urllib.request.build_opener(NoRedirect())


def redact(text):
    return EMBEDDED_UUID_RE.sub("<uuid>", text)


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
    """Run the CLI and return stdout. Errors name the subcommand only, because arguments hold live UUIDs."""
    label = f"coolify {' '.join(args[:3])}"
    try:
        result = subprocess.run(
            ["coolify", *args], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            universal_newlines=True, timeout=COMMAND_TIMEOUT,
        )
    except FileNotFoundError:
        raise RuntimeError("coolify is not installed") from None
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"{label} timed out after {COMMAND_TIMEOUT}s") from None
    if result.returncode:
        raise RuntimeError(f"{label} failed with exit code {result.returncode}")
    return result.stdout


def resolve_app(name_or_uuid):
    apps = parse_cli_json(coolify("app", "list", "--format", "json"))
    wanted = name_or_uuid.lower()
    matches = [
        app
        for app in apps
        if app.get("uuid") == name_or_uuid or (app.get("name") or "").lower() == wanted
    ]
    if len(matches) != 1:
        names = ", ".join(sorted(app.get("name") or "" for app in apps))
        raise RuntimeError(f"Expected 1 app matching {name_or_uuid!r}, found {len(matches)} ({names})")
    if not UUID_RE.fullmatch(matches[0].get("uuid") or ""):
        raise RuntimeError(f"Coolify returned an invalid id for {matches[0].get('name')}")
    return matches[0]


def rollback_images(uuid):
    return parse_cli_json(coolify("app", "rollback", "images", uuid, "--format", "json"))


def pick_rollback_commit(rollback_data, explicit_commit=None):
    images = rollback_data.get("images") or []
    current = rollback_data.get("current")
    candidates = [
        img["tag"]
        for img in images
        if COMMIT_RE.fullmatch(img.get("tag") or "") and not img.get("is_current") and img["tag"] != current
    ]
    if explicit_commit:
        if not COMMIT_RE.fullmatch(explicit_commit):
            raise RuntimeError("--commit must be a full image tag: a commit or sha-<commit>")
        if explicit_commit == current:
            raise RuntimeError(f"{explicit_commit} is already the current release")
        if candidates.count(explicit_commit) != 1:
            raise RuntimeError(f"Commit {explicit_commit!r} does not match exactly one local rollback image")
        return explicit_commit
    if not candidates:
        raise RuntimeError("No previous rollback image available")
    return candidates[0]


def check_health(app_name, timeout=5):
    spec = HEALTH_ENDPOINTS.get(app_name.lower())
    if not spec:
        return False, "no health endpoint registered"
    url, kind = spec
    req = urllib.request.Request(url, headers={"User-Agent": "cozy-rollback/1"})
    try:
        with HTTP.open(req, timeout=timeout) as resp:
            body = resp.read(64 * 1024)
            if resp.status != 200:
                return False, f"HTTP {resp.status}"
            # The web app answers unknown paths with a 200 page, so a status alone proves nothing.
            media_type = (resp.headers.get("Content-Type") or "").split(";")[0].strip().lower()
            expected = "text/plain" if kind == "text_ok" else "application/json"
            if media_type != expected:
                return False, f"expected {expected}"
            if kind == "text_ok":
                healthy = body.strip() == b"ok"
                return healthy, "ok" if healthy else "unexpected body"
            data = json.loads(body)
            if kind == "json_ready":
                return (data.get("status") == "ready"), f"status={data.get('status')}"
            if kind == "json_status_ok":
                return (data.get("status") == "ok"), f"status={data.get('status')}"
            if kind == "json_ok":
                return (data.get("ok") is True), f"ok={data.get('ok')}"
            return False, "unknown health check"
    except urllib.error.HTTPError as err:
        return False, f"HTTP {err.code}"
    except Exception as exc:
        return False, type(exc).__name__


def wait_for_health(app_name, deadline_seconds=90, interval=5):
    deadline = time.monotonic() + deadline_seconds
    while True:
        ok, detail = check_health(app_name)
        if ok or time.monotonic() >= deadline:
            return ok, detail
        time.sleep(interval)


def execute_rollback(uuid, commit):
    if not UUID_RE.fullmatch(uuid) or not COMMIT_RE.fullmatch(commit):
        raise RuntimeError("Refusing to roll back with an invalid app id or commit")
    coolify("app", "rollback", "run", uuid, "--commit", commit)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", action="store_true", help="Inspect health and rollback readiness for all core apps")
    mode.add_argument("--rollback", metavar="APP", help="Rollback an app to its previous image (preview unless --apply)")
    mode.add_argument("--guard", metavar="APP", help="Wait for health; rollback automatically on failure with --auto-rollback")
    parser.add_argument("--commit", default=None, help="Full image tag for --rollback, as shown by --check")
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
                rb = rollback_images(app["uuid"])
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
                    "current": rb.get("current") or None,
                    "rollback_candidate": prev,
                    "local_images": len(rb.get("images") or []),
                })
            print(json.dumps(results, indent=2))
            return 0 if all_ok else 1

        app = resolve_app(args.rollback or args.guard)
        name = app.get("name") or ""
        # Without a health check, a guard would always roll back and a rollback could not be judged.
        if name.lower() not in HEALTH_ENDPOINTS:
            raise RuntimeError(f"No health endpoint is registered for {name!r}, nothing changed")

        if args.rollback:
            rb = rollback_images(app["uuid"])
            commit = pick_rollback_commit(rb, args.commit)
            print(f"{name}: rollback target {commit} (current={rb.get('current') or 'none'})")
            if not args.apply:
                print("Preview only. Re-run with --apply to execute.")
                return 0
            execute_rollback(app["uuid"], commit)
            ok, detail = wait_for_health(name, deadline_seconds=args.timeout)
            print(f"Post-rollback health: {'ok' if ok else 'failed'} ({detail})")
            return 0 if ok else 1

        # --guard mode
        ok, detail = wait_for_health(name, deadline_seconds=args.timeout)
        if ok:
            print(f"{name}: healthy ({detail})")
            return 0
        print(f"{name}: unhealthy after {args.timeout}s ({detail})", file=sys.stderr)
        if not args.auto_rollback:
            return 1
        # Read the images only now. A list from before the wait can predate the release being guarded.
        commit = pick_rollback_commit(rollback_images(app["uuid"]))
        print(f"{name}: triggering automatic rollback to {commit}", file=sys.stderr)
        execute_rollback(app["uuid"], commit)
        recovered, rec_detail = wait_for_health(name, deadline_seconds=args.timeout)
        print(f"{name}: rollback recovery {'ok' if recovered else 'failed'} ({rec_detail})", file=sys.stderr)
        return 0 if recovered else 2
    except Exception as exc:
        print(f"cozy-rollback: {redact(str(exc))}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
