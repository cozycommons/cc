#!/usr/bin/env python3
"""Poll public GHCR :main digests and trigger cozy-ghcr-deploy on new releases."""

import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import time
import urllib.request

PACKAGES = {
    "backend": "commons-backend",
    "frontend": "commons-web",
    "Compute": "commons-compute",
    "Crowdset": "commons-crowdset",
}
ACCEPT_MANIFEST = (
    "application/vnd.oci.image.manifest.v1+json, "
    "application/vnd.docker.distribution.manifest.v2+json, "
    "application/vnd.oci.image.index.v1+json"
)
HEX_SHA_RE = re.compile(r"^[0-9a-f]{12,40}$")
DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
DEFAULT_STATE_DIR = Path.home() / ".local/state/cozy-ghcr-sync"
# cozy-ghcr-deploy exits with this when a check failed before it changed anything.
DEPLOY_UNCHANGED = 3
UNCHANGED_BASE_BACKOFF = 60
UNCHANGED_MAX_BACKOFF = 900
DEFAULT_ALERT_TOPIC_FILE = "/etc/cozy-alerts/ntfy-topic"
NTFY_URL = "https://ntfy.sh/"
TOPIC_RE = re.compile(r"[A-Za-z0-9_-]{1,64}")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


# The request body holds the private topic, so never resend it to another host.
ALERT_HTTP = urllib.request.build_opener(NoRedirect)


def canonical_app(name):
    for key in PACKAGES:
        if key.lower() == name.lower():
            return key
    raise argparse.ArgumentTypeError(f"choose from {', '.join(PACKAGES)}")


def ghcr_json(url, token=None, accept=None):
    headers = {"User-Agent": "cozy-ghcr-sync/1"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if accept:
        headers["Accept"] = accept
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=15) as resp:
        return resp.headers, json.loads(resp.read(256 * 1024))


def checked_digest(value, what):
    if not isinstance(value, str) or not DIGEST_RE.fullmatch(value):
        raise RuntimeError(f"GHCR returned an invalid {what} digest")
    return value


def latest_release(package):
    """Return (sha- tag, digest) for the published :main image without pulling image layers.

    Raises instead of returning the moving main tag, which could not be rolled back to.
    """
    _, token_body = ghcr_json(f"https://ghcr.io/token?scope=repository:cozycommons/{package}:pull")
    token = token_body.get("token")
    if not token:
        raise RuntimeError(f"GHCR did not return a pull token for {package}")

    headers, manifest = ghcr_json(
        f"https://ghcr.io/v2/cozycommons/{package}/manifests/main",
        token=token,
        accept=ACCEPT_MANIFEST,
    )
    digest = checked_digest((headers.get("Docker-Content-Digest") or "").strip(), f"{package} manifest")

    if "manifests" in manifest:
        amd64 = next(
            (m for m in manifest["manifests"] if m.get("platform", {}).get("architecture") == "amd64"),
            None,
        )
        if not amd64:
            raise RuntimeError(f"no linux/amd64 manifest for {package}")
        child = checked_digest(amd64.get("digest"), f"{package} linux/amd64 manifest")
        _, manifest = ghcr_json(
            f"https://ghcr.io/v2/cozycommons/{package}/manifests/{child}",
            token=token,
            accept=ACCEPT_MANIFEST,
        )

    config_digest = checked_digest((manifest.get("config") or {}).get("digest"), f"{package} config")
    _, cfg = ghcr_json(
        f"https://ghcr.io/v2/cozycommons/{package}/blobs/{config_digest}",
        token=token,
    )
    image_cfg = cfg.get("config") or {}
    envs = dict(e.split("=", 1) for e in image_cfg.get("Env") or [] if "=" in e)
    labels = image_cfg.get("Labels") or {}
    raw_sha = (
        envs.get("IMAGE_SHA")
        or envs.get("GIT_SHA")
        or labels.get("org.opencontainers.image.revision")
        or ""
    ).strip().lower()
    if not HEX_SHA_RE.fullmatch(raw_sha):
        raise RuntimeError(f"{package}:main does not name the commit it was built from")
    tag = f"sha-{raw_sha[:12]}"
    # Confirm the immutable sha- tag resolves to the same digest
    tag_hdrs, _ = ghcr_json(
        f"https://ghcr.io/v2/cozycommons/{package}/manifests/{tag}",
        token=token,
        accept=ACCEPT_MANIFEST,
    )
    if (tag_hdrs.get("Docker-Content-Digest") or "").strip() != digest:
        raise RuntimeError(f"{package}:{tag} does not match the digest of {package}:main")
    return tag, digest


def parse_cli_json(text):
    """Decode the JSON payload, skipping any update banner the CLI prints before it."""
    decoder = json.JSONDecoder()
    for match in re.finditer(r"^\s*([\[{])", text, re.MULTILINE):
        try:
            return decoder.raw_decode(text, match.start(1))[0]
        except ValueError:
            continue
    raise RuntimeError("Coolify CLI did not return JSON")


def coolify_app(name):
    apps = parse_cli_json(subprocess.check_output(
        ["coolify", "app", "list", "--format", "json"], text=True, stderr=subprocess.DEVNULL, timeout=60
    ))
    matches = [a for a in apps if (a.get("name") or "").lower() == name.lower()]
    if len(matches) != 1:
        raise RuntimeError(f"expected one Coolify app named {name}, found {len(matches)}")
    return matches[0]


def run_deploy(app_name, tag, digest):
    return subprocess.run(
        ["cozy-ghcr-deploy", app_name, "--tag", tag, "--digest", digest, "--apply"],
        check=False,
    ).returncode


def save_state(state_file, state):
    state_file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp = state_file.with_suffix(".tmp")
    tmp.write_text(json.dumps(state))
    tmp.replace(state_file)


def read_private_topic(path):
    """Return the ntfy topic, or None when the file does not exist."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, encoding="utf-8") as handle:
        info = os.fstat(handle.fileno())
        if (
            not stat.S_ISREG(info.st_mode)
            or stat.S_IMODE(info.st_mode) != 0o600
            or info.st_uid != os.getuid()
        ):
            raise ValueError("topic file must be a mode-0600 regular file owned by the current user")
        topic = handle.read(256).strip()
    if not TOPIC_RE.fullmatch(topic):
        raise ValueError("invalid ntfy topic")
    return topic


def send_ntfy(topic, title, message, priority):
    payload = json.dumps({"topic": topic, "title": title, "message": message, "priority": priority}).encode()
    request = urllib.request.Request(
        NTFY_URL,
        data=payload,
        headers={"Content-Type": "application/json", "User-Agent": "cozy-ghcr-sync/1"},
    )
    with ALERT_HTTP.open(request, timeout=10) as resp:
        body = json.loads(resp.read(64 * 1024))
    if body.get("event") != "message":
        raise RuntimeError("ntfy publish rejected")


def alert(topic_file, title, message, priority=3):
    """Try once to send an alert. A problem here must never change the result of a sync."""
    if not topic_file:
        return
    try:
        topic = read_private_topic(topic_file)
    except Exception as exc:
        reason = exc.strerror if isinstance(exc, OSError) else exc
        print(f"ghcr-sync: alerting disabled, cannot use the topic file: {reason}", file=sys.stderr)
        return
    if topic is None:
        return
    try:
        send_ntfy(topic, title, message, priority)
    except Exception as exc:
        print(f"ghcr-sync: alert not delivered: {type(exc).__name__}", file=sys.stderr)


def sync_app(app_name, state_dir, apply=False, now=None, alert_topic_file=None):
    app = coolify_app(app_name)
    if app.get("build_pack") != "dockerimage":
        print(f"{app_name}: skipped (build_pack={app.get('build_pack')!r}, not 'dockerimage')")
        return 0
    package = PACKAGES[app_name]
    tag, digest = latest_release(package)
    current_tag = app.get("docker_registry_image_tag") or ""
    state_file = Path(state_dir) / f"{app_name.lower()}.json"
    state = json.loads(state_file.read_text()) if state_file.exists() else {}
    now = time.time() if now is None else now

    if current_tag == tag and state.get("digest") == digest:
        print(f"{app_name}: up to date ({tag} @ {digest[:19]}..)")
        return 0
    if state.get("failed_digest") == digest:
        print(f"{app_name}: skipped, {tag} ({digest[:19]}..) already failed to deploy. Waiting for a newer release.")
        return 0
    if state.get("unchanged_digest") == digest and now < state.get("unchanged_until", 0):
        remaining = max(1, int(state["unchanged_until"] - now))
        print(f"{app_name}: backing off {tag} ({digest[:19]}..) after pre-deploy check failure; retry in {remaining}s.")
        return 0

    print(f"{app_name}: update available {current_tag or 'none'} -> {tag} ({digest[:19]}..)")
    if not apply:
        return 0

    code = run_deploy(app_name, tag, digest)
    if code == 0:
        save_state(state_file, {"tag": tag, "digest": digest})
        if state.get("failed_digest"):
            alert(alert_topic_file, "Cozy deploy recovered", f"{app_name}: {tag} is live after an earlier failed deploy.")
    elif code == DEPLOY_UNCHANGED:
        attempts = (state.get("unchanged_attempts", 0) if state.get("unchanged_digest") == digest else 0) + 1
        delay = min(UNCHANGED_BASE_BACKOFF * (2 ** (attempts - 1)), UNCHANGED_MAX_BACKOFF)
        save_state(
            state_file,
            {
                **state,
                "unchanged_digest": digest,
                "unchanged_attempts": attempts,
                "unchanged_until": int(now + delay),
            },
        )
    else:
        # Each retry replaces the running release, so never repeat one that already failed.
        cleaned = {k: v for k, v in state.items() if not k.startswith("unchanged_")}
        # Saving first means later runs skip this digest, so it alerts once at most.
        save_state(state_file, {**cleaned, "failed_digest": digest})
        alert(
            alert_topic_file,
            "Cozy deploy failed",
            f"{app_name}: deploying {tag} failed. Automatic deploys wait for a newer release.",
            priority=4,
        )
    return code


def take_lock(state_dir):
    """Return a held lock file, or None when another sync is already running."""
    state_dir = Path(state_dir)
    state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(state_dir / "lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        return None
    except BaseException:
        os.close(fd)
        raise
    return os.fdopen(fd, "w")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("apps", nargs="+", type=canonical_app, help="One or more apps to sync")
    parser.add_argument("--state-dir", default=str(DEFAULT_STATE_DIR))
    parser.add_argument("--apply", action="store_true", help="Deploy updates via cozy-ghcr-deploy")
    parser.add_argument(
        "--alert-topic-file",
        default=os.environ.get("COZY_ALERT_TOPIC_FILE") or DEFAULT_ALERT_TOPIC_FILE,
        help="private file with the ntfy topic for deploy alerts (default: %(default)s)",
    )
    args = parser.parse_args(argv)

    lock = take_lock(args.state_dir)
    if lock is None:
        print("ghcr-sync: another run holds the lock, nothing to do")
        return 0
    rc = 0
    with lock:
        for app_name in args.apps:
            try:
                code = sync_app(
                    app_name, args.state_dir, apply=args.apply, alert_topic_file=args.alert_topic_file
                )
                if code:
                    rc = code
            except Exception as exc:
                print(f"ghcr-sync: {app_name}: {exc}", file=sys.stderr)
                rc = 1
    return rc


if __name__ == "__main__":
    sys.exit(main())
