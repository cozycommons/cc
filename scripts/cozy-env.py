#!/usr/bin/env python3
import argparse
import getpass
import json
import os
from pathlib import Path
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

API = "http://127.0.0.1:8000/api/v1"
TOKEN_PATH = Path("/etc/cozy-env/token")
KEY_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")


class Failure(Exception):
    pass


def call(token, method, path, body=None):
    request = urllib.request.Request(
        API + path,
        method=method,
        data=None if body is None else json.dumps(body).encode(),
        headers={
            "Authorization": "Bearer " + token,
            "Accept": "application/json",
            "Content-Type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.load(response)
    except urllib.error.HTTPError as err:
        hints = {401: "Coolify rejected the token", 403: "the token lacks a permission it needs"}
        raise Failure(f"{hints.get(err.code, 'Coolify refused the request')} (HTTP {err.code})") from None
    except (urllib.error.URLError, TimeoutError, ValueError):
        raise Failure("Coolify did not give a usable answer") from None


def read_private(prompt):
    text = getpass.getpass(prompt) if sys.stdin.isatty() else sys.stdin.read()
    text = text.rstrip("\r\n")
    if not text.strip():
        raise Failure("no value given, nothing changed")
    if any(ord(char) < 32 or ord(char) == 127 for char in text):
        raise Failure("the value must be a single line of text, nothing changed")
    return text


def load_token():
    try:
        token = TOKEN_PATH.read_text().strip()
    except FileNotFoundError:
        raise Failure("no Coolify token saved yet, run: sudo cozy-env login") from None
    except PermissionError:
        raise Failure("run this with sudo") from None
    if not token:
        raise Failure("the saved Coolify token is empty, run: sudo cozy-env login")
    return token


def save_token(token):
    TOKEN_PATH.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    pending = TOKEN_PATH.with_name("token.new")
    pending.unlink(missing_ok=True)
    fd = os.open(pending, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as handle:
        handle.write(token + "\n")
    os.replace(pending, TOKEN_PATH)


def record(message):
    import syslog

    syslog.openlog("cozy-env", 0, syslog.LOG_AUTH)
    syslog.syslog(syslog.LOG_NOTICE, f"{message} by={os.environ.get('SUDO_USER', 'root')}")


def find_app(token, wanted):
    apps = call(token, "GET", "/applications")
    matches = [app for app in apps if wanted in (app["uuid"], app["name"])]
    if len(matches) != 1:
        names = ", ".join(sorted(app["name"] for app in apps))
        problem = "no app is" if not matches else "more than one app is"
        raise Failure(f"{problem} called {wanted!r}. Apps: {names}")
    return matches[0]


def envs_path(app):
    return f"/applications/{urllib.parse.quote(app['uuid'], safe='')}/envs"


def live_settings(token, app):
    return [row for row in call(token, "GET", envs_path(app)) if not row.get("is_preview")]


def login():
    token = read_private("Coolify token (read + write only): ")
    apps = call(token, "GET", "/applications")
    for app in apps:
        if any(row.get("value") is not None for row in call(token, "GET", envs_path(app))):
            raise Failure("this token can read secret values. Create one with only read and write. Nothing saved")
    save_token(token)
    record("action=login")
    print(f"Token saved. It can see {len(apps)} apps.")


def list_settings(args):
    token = load_token()
    for row in sorted(live_settings(token, find_app(token, args.app)), key=lambda row: row["key"]):
        print(row["key"])


def set_setting(args):
    if not KEY_RE.fullmatch(args.key):
        raise Failure("setting names use only letters, numbers and underscores")
    token = load_token()
    app = find_app(token, args.app)
    exists = any(row["key"] == args.key for row in live_settings(token, app))
    if exists and not args.replace:
        if not sys.stdin.isatty():
            raise Failure(f"{args.key} already exists on {app['name']}, add --replace to change it")
        if input(f"{args.key} already exists on {app['name']}. Replace it? [y/N] ").strip().lower() != "y":
            raise Failure("nothing changed")
    body = {"key": args.key, "value": read_private(f"Value for {args.key} on {app['name']}: ")}
    if not exists:
        body.update(is_preview=False, is_literal=True, is_runtime=True, is_buildtime=args.build_time)
    call(token, "PATCH" if exists else "POST", envs_path(app), body)
    action = "replaced" if exists else "added"
    record(f"action={action} app={app['uuid']} key={args.key}")
    print(f"{action.capitalize()} {args.key} on {app['name']}. The running app still has the old settings.")
    if args.build_time:
        print(f"To apply it: coolify deploy uuid {app['uuid']}")
    else:
        print(f"To apply it: coolify app restart {app['uuid']}")


WEB_INPUTS = (
    "projects/commons/web/**", "packages/design-system/**", "packages/canvas/**",
    "packages/cozy-perf/**", "projects/workout/frontend/src/**",
    "projects/commons/backend/arcade/bo1_web/**",
    "projects/commons/backend/arcade/game_web/cozy-cs-sens.mjs",
    "projects/commons/backend/arcade/game_web/cozy-load.css",
    "projects/commons/backend/fridge/share_games.json",
)
BACKEND_INPUTS = (
    "projects/commons/backend/**", "packages/design-system/commons/**",
    "projects/commons/web/package.json", "projects/commons/web/package-lock.json",
    "projects/commons/web/mcp-view.html", "projects/commons/web/vite.mcp-app.config.js",
    "projects/commons/web/postcss.config.js",
    *(f"projects/commons/web/src/{folder}/**" for folder in ("mcp-app", "json-render", "components/ui", "lib", "design")),
)
BUILD_INPUTS = {
    "/projects/commons/backend/Dockerfile": BACKEND_INPUTS,
    "/projects/commons/web/Dockerfile": WEB_INPUTS,
    "/projects/commons/backend/compute/Dockerfile": ("projects/commons/backend/**",),
    "/projects/commons/backend/crowdset/Dockerfile": WEB_INPUTS + (
        "projects/commons/backend/crowdset/**", "projects/commons/backend/compute/**",
        "projects/commons/backend/requirements-crowdset.txt",
    ),
}


def configure_build(args):
    token = load_token()
    app = find_app(token, args.app)
    path = f"/applications/{urllib.parse.quote(app['uuid'], safe='')}"
    current = call(token, "GET", path)
    location = current.get("dockerfile_location")
    if location not in BUILD_INPUTS or current.get("base_directory") != "/":
        raise Failure("unsupported Dockerfile or build context")
    patterns = dict.fromkeys([".dockerignore", *BUILD_INPUTS[location]])
    patterns.update(dict.fromkeys((current.get("watch_paths") or "").splitlines()))
    settings = {
        "include_source_commit_in_build": False,
        "inject_build_args_to_dockerfile": False,
        "watch_paths": "\n".join(patterns),
    }
    keys = []
    for row in live_settings(token, app):
        key = row["key"]
        if row.get("is_buildtime") and not key.startswith("VITE_") and key != "BUILD_MODE":
            if not row.get("is_runtime") or not KEY_RE.fullmatch(key):
                raise Failure("review build-only settings first")
            keys.append(key)
    print(f"{app['name']} {location}: disable commit and ARG injection, watch these paths")
    print(settings["watch_paths"])
    print("Make runtime-only:", ", ".join(sorted(keys)) or "none")
    if not args.apply:
        return
    for key in keys:
        call(token, "PATCH", envs_path(app), {"key": key, "is_preview": False, "is_buildtime": False})
        record(f"action=runtime-only app={app['uuid']} key={key}")
    call(token, "PATCH", path, settings)
    record(f"action=configure-build app={app['uuid']}")
    result = call(token, "GET", path)
    flags = result.get("settings", {})
    if (flags.get("include_source_commit_in_build") is not False
            or flags.get("inject_build_args_to_dockerfile") is not False
            or result.get("watch_paths") != settings["watch_paths"]):
        raise Failure("build settings did not match after update")
    runtime = {row["key"] for row in live_settings(token, app)
               if row.get("is_runtime") and row.get("is_buildtime") is False}
    if not runtime.issuperset(keys):
        raise Failure("runtime settings did not match after update")
    print("Verified settings. The next automatic deployment will use them.")


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="cozy-env", description="Add or replace one Coolify setting without showing any values."
    )
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("login", help="save the Coolify token")
    listing = commands.add_parser("list", help="show an app's setting names")
    listing.add_argument("app")
    setting = commands.add_parser("set", help="add or replace a setting; the value is prompted for or read from stdin")
    setting.add_argument("app")
    setting.add_argument("key")
    setting.add_argument("--replace", action="store_true", help="replace an existing value without asking")
    setting.add_argument("--build-time", action="store_true", help="also give a new setting to the image build")
    build = commands.add_parser("configure-build", help="preview the Commons Docker build settings")
    build.add_argument("app")
    build.add_argument("--apply", action="store_true", help="apply and verify the settings")
    args = parser.parse_args(argv)
    try:
        if args.command == "login":
            login()
        elif args.command == "list":
            list_settings(args)
        elif args.command == "configure-build":
            configure_build(args)
        else:
            set_setting(args)
    except Failure as err:
        print(f"cozy-env: {err}", file=sys.stderr)
        return 1
    except (KeyboardInterrupt, EOFError):
        print("\ncozy-env: cancelled", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
