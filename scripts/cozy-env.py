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


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


# The token must only ever reach loopback, so ignore proxy settings and never follow a redirect.
HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())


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
        with HTTP.open(request, timeout=30) as response:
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


def single_line(**values):
    """Refuse control characters, which could forge a second line in the audit log."""
    for name, value in values.items():
        if value and not value.isprintable():
            raise Failure(f"--{name.replace('_', '-')} must be a single line of printable text, nothing changed")


def record(message):
    import syslog

    message = "".join(char if char.isprintable() else "?" for char in message)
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
    "packages/apartment-3d/**", "packages/cozy-perf/**", "projects/workout/frontend/src/**",
    "projects/commons/backend/arcade/bo1_web/**",
    "projects/commons/backend/arcade/game_web/cozy-cs-sens.mjs",
    "projects/commons/backend/arcade/game_web/cozy-load.css",
    "projects/commons/backend/arcade/game_web/cozy-toy.mjs",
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


APP_LIMITS = {
    "/projects/commons/backend/compute/Dockerfile": {
        "limits_memory": "512m",
        "limits_cpus": "1",
        "docker_images_to_keep": 2,
    },
    "/projects/commons/backend/crowdset/Dockerfile": {
        "limits_memory": "2g",
        "limits_cpus": "2",
        "docker_images_to_keep": 2,
    },
    "/projects/commons/backend/Dockerfile": {
        "docker_images_to_keep": 2,
    },
    "/projects/commons/web/Dockerfile": {
        "docker_images_to_keep": 2,
    },
}
# Image-based apps have no Dockerfile path, so the image name selects their profile.
REGISTRY_LIMITS = {
    "ghcr.io/cozycommons/commons-web": {
        "limits_memory": "256m",
        "limits_cpus": "1",
        "docker_images_to_keep": 2,
    },
    "ghcr.io/cozycommons/commons-compute": {
        "limits_memory": "512m",
        "limits_cpus": "1",
        "docker_images_to_keep": 2,
    },
    "ghcr.io/cozycommons/commons-crowdset": {
        "limits_memory": "2g",
        "limits_cpus": "2",
        "docker_images_to_keep": 2,
    },
    "ghcr.io/cozycommons/commons-backend": {
        "docker_images_to_keep": 2,
    },
}
CLEANUP_PROFILE = {
    "force_docker_cleanup": False,
    "docker_cleanup_threshold": 80,
    "delete_unused_volumes": False,
    "delete_unused_networks": False,
    "disable_application_image_retention": False,
}
GHCR_IMAGE_RE = re.compile(r"ghcr\.io/cozycommons/commons-(?:backend|web|compute|crowdset)")
IMAGE_TAG_RE = re.compile(r"sha-[0-9a-f]{7,40}|main")


def find_server(token, wanted):
    servers = call(token, "GET", "/servers")
    matches = [srv for srv in servers if wanted in (srv["uuid"], srv["name"])]
    if len(matches) != 1:
        names = ", ".join(sorted(srv["name"] for srv in servers))
        problem = "no server is" if not matches else "more than one server is"
        raise Failure(f"{problem} called {wanted!r}. Servers: {names}")
    return matches[0]


def configure_cleanup(args):
    token = load_token()
    server = find_server(token, args.server)
    path = f"/servers/{urllib.parse.quote(server['uuid'], safe='')}/docker-cleanup"
    current = call(token, "GET", path)
    changes = {
        key: value for key, value in CLEANUP_PROFILE.items() if current.get(key) != value
    }
    print(f"{server['name']} ({server['uuid']}) docker-cleanup:")
    for key, value in CLEANUP_PROFILE.items():
        marker = f"{current.get(key)!r} -> {value!r}" if key in changes else f"{value!r} (unchanged)"
        print(f"  {key}: {marker}")
    if not args.apply:
        return
    if changes:
        call(token, "PATCH", path, CLEANUP_PROFILE)
        record(f"action=configure-cleanup server={server['uuid']}")
    result = call(token, "GET", path)
    if any(result.get(key) != value for key, value in CLEANUP_PROFILE.items()):
        raise Failure("server docker-cleanup settings did not match after update")
    print("Verified server docker-cleanup settings.")


def configure_limits(args):
    token = load_token()
    app = find_app(token, args.app)
    path = f"/applications/{urllib.parse.quote(app['uuid'], safe='')}"
    current = call(token, "GET", path)
    if current.get("build_pack") == "dockerimage":
        source, profiles = current.get("docker_registry_image_name"), REGISTRY_LIMITS
    else:
        source, profiles = current.get("dockerfile_location"), APP_LIMITS
    if source not in profiles:
        raise Failure("unsupported Dockerfile or image for resource limits profile")
    desired = profiles[source]
    print(f"{app['name']} {source}: apply resource guardrails")
    for key, value in desired.items():
        cur = current.get("settings", {}).get(key) if key == "docker_images_to_keep" else current.get(key)
        print(f"  {key}: {cur!r} -> {value!r}")
    if not args.apply:
        return
    call(token, "PATCH", path, desired)
    record(f"action=configure-limits app={app['uuid']}")
    result = call(token, "GET", path)
    for key, value in desired.items():
        actual = result.get("settings", {}).get(key) if key == "docker_images_to_keep" else result.get(key)
        if str(actual) != str(value):
            raise Failure(f"resource limit {key} did not match after update")
    print("Verified resource limits. Restart or redeploy the app to enforce new container limits.")


def check_image(image, tag):
    if not GHCR_IMAGE_RE.fullmatch(image):
        raise Failure("image must be ghcr.io/cozycommons/commons-{backend,web,compute,crowdset}")
    if not IMAGE_TAG_RE.fullmatch(tag):
        raise Failure("tag must be sha-<7 to 40 hex digits> or main")


def configure_registry(args):
    check_image(args.image, args.tag)
    token = load_token()
    app = find_app(token, args.app)
    path = f"/applications/{urllib.parse.quote(app['uuid'], safe='')}"
    current = call(token, "GET", path)
    desired = {
        "docker_registry_image_name": args.image,
        "docker_registry_image_tag": args.tag,
        "docker_images_to_keep": 2,
        "include_coolify_default_variables": False,
    }
    print(f"{app['name']} ({app['uuid']}): switch registry image reference")
    print(f"  build_pack: {current.get('build_pack')!r}")
    print(f"  docker_registry_image_name: {current.get('docker_registry_image_name')!r} -> {args.image!r}")
    print(f"  docker_registry_image_tag: {current.get('docker_registry_image_tag')!r} -> {args.tag!r}")
    if not args.apply:
        return
    call(token, "PATCH", path, desired)
    record(f"action=configure-registry app={app['uuid']} image={args.image}:{args.tag}")
    result = call(token, "GET", path)
    if (result.get("docker_registry_image_name") != args.image
            or result.get("docker_registry_image_tag") != args.tag):
        raise Failure("registry image settings did not match after update")
    print(f"Verified registry reference. Deploy with: coolify deploy uuid {app['uuid']}")


def find_project(token, wanted):
    projects = call(token, "GET", "/projects")
    matches = [p for p in projects if wanted in (p["uuid"], p["name"])]
    if len(matches) != 1:
        names = ", ".join(sorted(p["name"] for p in projects))
        problem = "no project is" if not matches else "more than one project is"
        raise Failure(f"{problem} called {wanted!r}. Projects: {names}")
    return matches[0]


def create_dockerimage(args):
    check_image(args.image, args.tag)
    single_line(name=args.name, environment=args.environment, ports_exposes=args.ports_exposes,
                domains=args.domains)
    token = load_token()
    project = find_project(token, args.project)
    server = find_server(token, args.server)
    payload = {
        "project_uuid": project["uuid"],
        "server_uuid": server["uuid"],
        "environment_name": args.environment,
        "name": args.name,
        "docker_registry_image_name": args.image,
        "docker_registry_image_tag": args.tag,
        "ports_exposes": args.ports_exposes,
        "instant_deploy": False,
    }
    if args.domains:
        payload["domains"] = args.domains
    print(f"Create dockerimage app {args.name!r} in {project['name']}/{args.environment} on {server['name']}:")
    print(f"  image: {args.image}:{args.tag} ports={args.ports_exposes} domains={args.domains or '(none)'}")
    if not args.apply:
        return
    created = call(token, "POST", "/applications/dockerimage", payload)
    uuid = created.get("uuid")
    if not uuid:
        raise Failure("Coolify did not return a new application UUID")
    call(
        token,
        "PATCH",
        f"/applications/{urllib.parse.quote(uuid, safe='')}",
        {
            "is_gzip_enabled": True,
            "is_log_drain_enabled": True,
            "is_force_https_enabled": True,
            "redirect": "both",
            "docker_images_to_keep": 2,
            "include_coolify_default_variables": False,
        },
    )
    record(f"action=create-dockerimage app={uuid} name={args.name} image={args.image}:{args.tag}")
    print(f"Created {args.name} ({uuid}). Deploy with: coolify deploy uuid {uuid}")


def domain_set(text):
    return {part.strip().rstrip("/").lower() for part in (text or "").split(",") if part.strip()}


def app_setting(app, key):
    return (app.get("settings") or {}).get(key, app.get(key))


def cutover_domain(args):
    single_line(domains=args.domains, archive_name=args.archive_name, canonical_name=args.canonical_name)
    token = load_token()
    old_app = find_app(token, args.old_app)
    new_app = find_app(token, args.new_app)
    if old_app["uuid"] == new_app["uuid"]:
        raise Failure("old and new apps must be distinct")
    old_path = f"/applications/{urllib.parse.quote(old_app['uuid'], safe='')}"
    new_path = f"/applications/{urllib.parse.quote(new_app['uuid'], safe='')}"
    old_detail = call(token, "GET", old_path)
    new_detail = call(token, "GET", new_path)
    if new_detail.get("build_pack") != "dockerimage":
        raise Failure(f"new app {new_app['name']!r} build_pack is {new_detail.get('build_pack')!r}, expected 'dockerimage'")
    domains = args.domains or old_detail.get("fqdn")
    if not domains:
        raise Failure("no domains specified and old app has no fqdn")
    old_new_name = args.archive_name or f"{old_app['name']}-legacy-dockerfile"
    new_final_name = args.canonical_name or old_app["name"]
    print(f"Cut over {domains}:")
    print(f"  old: {old_app['name']} ({old_app['uuid']}) -> rename={old_new_name!r}, domains='', auto_deploy=False")
    print(f"  new: {new_app['name']} ({new_app['uuid']}) -> rename={new_final_name!r}, domains={domains!r}")
    if args.force_domain_override:
        print("  domain conflicts with other apps will be overridden (--force-domain-override)")
    if not args.apply:
        return
    call(token, "PATCH", old_path, {"name": old_new_name, "domains": "", "is_auto_deploy_enabled": False})
    record(f"action=cutover-domain-release old={old_app['uuid']} domains={domains}")
    result = call(token, "GET", old_path)
    if (result.get("name") != old_new_name or domain_set(result.get("fqdn"))
            or app_setting(result, "is_auto_deploy_enabled") is not False):
        raise Failure("the old app's settings did not match after update, the new app was not changed")
    body = {
        "name": new_final_name,
        "domains": domains,
        "redirect": "both",
        "is_force_https_enabled": True,
    }
    if args.force_domain_override:
        body["force_domain_override"] = True
    try:
        call(token, "PATCH", new_path, body)
        record(f"action=cutover-domain old={old_app['uuid']} new={new_app['uuid']} domains={domains}")
        result = call(token, "GET", new_path)
        if result.get("name") != new_final_name or domain_set(result.get("fqdn")) != domain_set(domains):
            raise Failure("its settings did not match after update")
    except Failure as err:
        raise Failure(
            f"the old app has released {domains} but the new app may not hold it: {err}. "
            "Fix the domains in Coolify before deploying either app"
        ) from None
    print(f"Verified cutover settings. Deploy {new_app['uuid']} then stop {old_app['uuid']}.")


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
    cleanup = commands.add_parser("configure-cleanup", help="reconcile Coolify server Docker cleanup with cozy-disk")
    cleanup.add_argument("server")
    cleanup.add_argument("--apply", action="store_true", help="apply and verify the cleanup settings")
    limits = commands.add_parser("configure-limits", help="apply recommended memory/CPU/image retention guardrails")
    limits.add_argument("app")
    limits.add_argument("--apply", action="store_true", help="apply and verify the limits")
    registry = commands.add_parser("configure-registry", help="set GHCR image name and tag for a registry-backed app")
    registry.add_argument("app")
    registry.add_argument("--image", required=True)
    registry.add_argument("--tag", required=True)
    registry.add_argument("--apply", action="store_true", help="apply and verify the image reference")
    create_img = commands.add_parser("create-dockerimage", help="create a GHCR dockerimage app in Coolify")
    create_img.add_argument("--project", required=True)
    create_img.add_argument("--server", required=True)
    create_img.add_argument("--environment", default="production")
    create_img.add_argument("--name", required=True)
    create_img.add_argument("--image", required=True)
    create_img.add_argument("--tag", required=True)
    create_img.add_argument("--ports-exposes", default="80")
    create_img.add_argument("--domains", default="")
    create_img.add_argument("--apply", action="store_true")
    cutover = commands.add_parser("cutover-domain", help="move domains from a legacy dockerfile app to a dockerimage app")
    cutover.add_argument("--old-app", required=True)
    cutover.add_argument("--new-app", required=True)
    cutover.add_argument("--domains", default="")
    cutover.add_argument("--archive-name", default="")
    cutover.add_argument("--canonical-name", default="")
    cutover.add_argument("--force-domain-override", action="store_true",
                         help="take the domains even if Coolify says another app still uses them")
    cutover.add_argument("--apply", action="store_true")
    args = parser.parse_args(argv)
    try:
        if args.command == "login":
            login()
        elif args.command == "list":
            list_settings(args)
        elif args.command == "configure-build":
            configure_build(args)
        elif args.command == "configure-cleanup":
            configure_cleanup(args)
        elif args.command == "configure-limits":
            configure_limits(args)
        elif args.command == "configure-registry":
            configure_registry(args)
        elif args.command == "create-dockerimage":
            create_dockerimage(args)
        elif args.command == "cutover-domain":
            cutover_domain(args)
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
