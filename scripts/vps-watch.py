#!/usr/bin/env python3
"""External uptime watchdog for Cozy Commons production services."""

import argparse
import json
import os
from pathlib import Path
import plistlib
import re
import signal
import stat
import sys
import time
from urllib.parse import urlsplit
import urllib.error
import urllib.request

SCRIPT = Path(__file__).resolve()
ONLINE_URL = "https://www.gstatic.com/generate_204"
NTFY_URL = "https://ntfy.sh/"
DEFAULT_TOPIC_FILE = Path.home() / ".config/cozy-commons/arcade-watch.topic"
DEFAULT_STATE_FILE = Path.home() / ".local/state/cozy-commons/vps-watch.json"
INTERVAL = 300
COOLDOWN = 3600
TOPIC_RE = re.compile(r"[A-Za-z0-9_-]{1,64}")

PROBES = (
    ("api_ready", "https://api.cozycommons.dev/ready", "json_ready"),
    ("web_healthz", "https://cozycommons.dev/healthz", "text_ok"),
    ("web_version", "https://cozycommons.dev/version.json", "json_sha"),
    ("compute_health", "https://compute.cozycommons.dev/compute/health", "json_ok"),
    ("crowdset_health", "https://cozycommons.dev/crowd-set/health", "status_200"),
)


class Failure(Exception):
    """Safe-to-display probe failure."""


def origin(url):
    parts = urlsplit(url)
    return f"{parts.scheme}://{parts.netloc}"


class SameOrigin(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if req.get_method() != "GET" or origin(newurl) != origin(req.full_url):
            raise Failure("unexpected redirect")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


HTTP = urllib.request.build_opener(SameOrigin)
HTTP.addheaders = [("User-Agent", "cozy-vps-watch/1")]


def probe_url(url, kind, timeout=10):
    with HTTP.open(urllib.request.Request(url), timeout=timeout) as response:
        status = response.status
        if kind == "online":
            if status != 204:
                raise Failure(f"HTTP {status}")
            return
        body = response.read(64 * 1024)
        if status != 200:
            raise Failure(f"HTTP {status}")
        if kind == "status_200":
            return
        if kind == "text_ok":
            if not body.strip():
                raise Failure("empty body")
            return
        data = json.loads(body)
        if kind == "json_ready":
            if data.get("status") != "ready":
                raise Failure("not ready")
        elif kind == "json_ok":
            if data.get("ok") is not True:
                raise Failure("not ok")
        elif kind == "json_sha":
            sha = str(data.get("git_sha") or "").strip()
            if not sha or sha == "unknown":
                raise Failure("missing git_sha")


def sample(retries=1, retry_delay=2):
    checks = {}

    def run(name, url, kind, attempts=1):
        report = checks[name] = {"status": "failed", "ms": 0}
        start = time.monotonic()
        last_err = None
        for attempt in range(attempts):
            try:
                probe_url(url, kind)
                report["status"] = "ok"
                report["ms"] = round((time.monotonic() - start) * 1000)
                return
            except Failure as exc:
                last_err = str(exc)
            except urllib.error.HTTPError as exc:
                last_err = f"HTTP {exc.code}"
            except Exception:
                last_err = "request or response error"
            if attempt + 1 < attempts:
                time.sleep(retry_delay)
        report["error"] = last_err or "failed"
        report["ms"] = round((time.monotonic() - start) * 1000)

    run("connectivity", ONLINE_URL, "online", attempts=1)
    if checks["connectivity"]["status"] == "ok":
        for name, url, kind in PROBES:
            run(name, url, kind, attempts=retries)
        if any(r["status"] == "failed" for r in checks.values()):
            run("connectivity", ONLINE_URL, "online", attempts=1)
    return checks


def decide(state, checks, now, finished=None):
    active = set(state.get("active", []))
    elapsed = (time.time() if finished is None else finished) - now
    if checks["connectivity"]["status"] != "ok" or elapsed >= INTERVAL:
        state.pop("pending", None)
        return "unknown", None
    failed = {k for k, r in checks.items() if k != "connectivity" and r["status"] == "failed"}
    consecutive = 0 <= now - state.get("at", 0) < 2 * INTERVAL
    confirmed = failed.intersection(state.get("pending", [])) if consecutive else set()
    state.update(at=now, pending=sorted(failed))
    if confirmed and (not active or now - state.get("sent", 0) >= COOLDOWN):
        reasons = [f"{k} ({checks[k].get('error', 'failed')})" for k in sorted(confirmed)]
        return "failed", "Cozy VPS uptime alert: " + ", ".join(reasons)
    if active and not failed:
        return "ok", "Cozy VPS uptime recovered: all production probes passed"
    if failed:
        return "failed", None
    return "ok", None


def read_topic(topic_file=None, topic_env=None):
    if topic_env:
        raw = os.environ.get(topic_env, "").strip()
        if not raw:
            return None
        if not TOPIC_RE.fullmatch(raw):
            raise Failure("invalid topic")
        return raw
    if not topic_file:
        return None
    path = Path(topic_file)
    if not path.exists():
        return None
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW)) as handle:
        info = os.fstat(handle.fileno())
        if (
            not stat.S_ISREG(info.st_mode)
            or stat.S_IMODE(info.st_mode) != 0o600
            or info.st_uid != os.getuid()
        ):
            raise Failure("expected private topic file")
        topic = handle.read().strip()
    if not TOPIC_RE.fullmatch(topic):
        raise Failure("invalid topic")
    return topic


def notify(topic, message, title="Cozy VPS Uptime"):
    payload = json.dumps({"topic": topic, "title": title, "message": message}).encode()
    req = urllib.request.Request(
        NTFY_URL,
        data=payload,
        headers={"Content-Type": "application/json", "User-Agent": "cozy-vps-watch/1"},
    )
    with HTTP.open(req, timeout=10) as response:
        data = json.loads(response.read(64 * 1024))
    if data.get("event") != "message":
        raise Failure("publish rejected")


def run_watch(dry, once, topic_file, topic_env, state_file):
    now = int(time.time())
    if once:
        checks = sample(retries=2, retry_delay=3)
        if checks["connectivity"]["status"] != "ok":
            return {"status": "unknown", "checks": checks, "dry_run": dry, "message": None}
        failed = {k for k, r in checks.items() if k != "connectivity" and r["status"] == "failed"}
        if not failed:
            return {"status": "ok", "checks": checks, "dry_run": dry, "message": None}
        reasons = [f"{k} ({checks[k].get('error', 'failed')})" for k in sorted(failed)]
        message = "Cozy VPS uptime alert: " + ", ".join(reasons)
        result = {"status": "failed", "checks": checks, "dry_run": dry, "message": message}
        if not dry:
            try:
                topic = read_topic(topic_file=topic_file, topic_env=topic_env)
                if topic:
                    notify(topic, message)
                    result["notification"] = "sent"
            except Exception:
                result["notification"] = "failed"
        return result

    state_path = Path(state_file)
    state = json.loads(state_path.read_text()) if state_path.exists() else {}
    checks = sample(retries=1)
    status, message = decide(state, checks, now)
    result = {"status": status, "checks": checks, "dry_run": dry, "message": message}
    if not dry:
        if message:
            try:
                topic = read_topic(topic_file=topic_file, topic_env=topic_env)
                if topic:
                    notify(topic, message)
                    result["notification"] = "sent"
            except Exception:
                result["notification"] = "failed"
            if result.get("notification") != "failed":
                active = set(state.get("active", []))
                state["active"] = sorted(active.union(state["pending"])) if status == "failed" else []
                state["sent"] = now
        state_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        temp = state_path.with_suffix(".tmp")
        temp.write_text(json.dumps(state))
        temp.replace(state_path)
    return result


class RunExpired(BaseException):
    pass


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--print-launchd", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--once", action="store_true", help="Stateless check with retries (for CI)")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--ntfy-topic-file", default=str(DEFAULT_TOPIC_FILE))
    parser.add_argument("--ntfy-topic-env", default=None)
    parser.add_argument("--state-file", default=str(DEFAULT_STATE_FILE))
    args = parser.parse_args(argv)
    if args.print_launchd:
        print(
            plistlib.dumps(
                {
                    "Label": "dev.cozycommons.vps-watch",
                    "StartInterval": INTERVAL,
                    "ProgramArguments": [sys.executable, str(SCRIPT), "--json"],
                }
            ).decode()
        )
        return 0
    os.umask(0o077)
    signal.signal(signal.SIGALRM, lambda *_: (_ for _ in ()).throw(RunExpired()))
    signal.alarm(120)
    try:
        result = run_watch(
            dry=args.dry_run,
            once=args.once,
            topic_file=args.ntfy_topic_file,
            topic_env=args.ntfy_topic_env,
            state_file=args.state_file,
        )
    except RunExpired:
        result = {"status": "unknown", "error": "run timed out"}
    except Exception:
        result = {"status": "unknown", "error": "watchdog or state error"}
    finally:
        signal.alarm(0)
    print(json.dumps(result, indent=None if args.json else 2))
    return int(result["status"] != "ok" or result.get("notification") == "failed")


if __name__ == "__main__":
    sys.exit(main())
