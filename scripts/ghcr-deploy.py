#!/usr/bin/env python3
"""Deploy a Commons app from a verified GHCR image, with health-gated rollback."""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time

IMAGES = {
    "backend": "ghcr.io/cozycommons/commons-backend",
    "frontend": "ghcr.io/cozycommons/commons-web",
    "Compute": "ghcr.io/cozycommons/commons-compute",
    "Crowdset": "ghcr.io/cozycommons/commons-crowdset",
}
TAG_RE = re.compile(r"sha-[0-9a-f]{7,40}|main")
DIGEST_RE = re.compile(r"sha256:[0-9a-f]{64}")
FINAL_STATUSES = {"finished", "failed", "cancelled-by-user", "skipped"}
HEALTH_TIMEOUT = 90
MIB = 1 << 20


class Failure(Exception):
    pass


def app_name(value):
    for name in IMAGES:
        if name.lower() == value.lower():
            return name
    raise argparse.ArgumentTypeError(f"choose one of {', '.join(IMAGES)}")


def root_command(*args):
    return [*([] if os.geteuid() == 0 else ["sudo", "-n"]), *args]


def run(args, timeout=60):
    try:
        result = subprocess.run(
            args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, universal_newlines=True, timeout=timeout
        )
    except FileNotFoundError:
        raise Failure(f"{args[0]} is not installed") from None
    except subprocess.TimeoutExpired:
        raise Failure(f"{' '.join(args[:4])} timed out") from None
    return result.returncode, result.stdout


def checked(args, problem, timeout=60):
    code, output = run(args, timeout)
    if code:
        detail = output.strip().splitlines()[-1:] or [f"exit code {code}"]
        raise Failure(f"{problem}: {detail[0]}")
    return output


def coolify(*args):
    output = checked(["coolify", *args, "--format", "json"], f"coolify {' '.join(args[:2])} failed")
    decoder = json.JSONDecoder()
    # The CLI can print an update banner before the JSON.
    for match in re.finditer(r"^\s*([\[{])", output, re.MULTILINE):
        try:
            return decoder.raw_decode(output, match.start(1))[0]
        except ValueError:
            continue
    raise Failure(f"coolify {' '.join(args[:2])} did not return JSON")


def resolve_digest(image, tag):
    """Return the registry digest behind a tag after confirming this host can pull it."""
    output = checked(
        root_command("docker", "buildx", "imagetools", "inspect", f"{image}:{tag}",
                     "--format", "{{.Manifest.Digest}}"),
        f"cannot read {image}:{tag} from GHCR",
    )
    match = DIGEST_RE.search(output)
    if not match:
        raise Failure(f"GHCR returned no digest for {image}:{tag}")
    digest = match.group()
    checked(
        root_command("docker", "manifest", "inspect", f"{image}@{digest}"),
        f"cannot pull {image}@{digest}",
    )
    return digest


def find_app(name):
    matches = [app for app in coolify("app", "list") if (app.get("name") or "").lower() == name.lower()]
    if len(matches) != 1:
        raise Failure(f"expected one Coolify app named {name}, found {len(matches)}")
    return matches[0]


def local_release_tags(image, tag):
    output = checked(
        root_command("docker", "image", "ls", "--format", "{{.Tag}}", image), "cannot list local images"
    )
    return [row for row in output.split() if row not in (tag, "<none>")]


def free_mib():
    return shutil.disk_usage("/").free // MIB


def start_deployment(uuid):
    deployments = coolify("deploy", "uuid", uuid).get("deployments") or []
    deployment = deployments[0].get("deployment_uuid") if deployments else None
    if not deployment:
        raise Failure("Coolify did not start a deployment")
    return deployment


def wait_for_deployment(app_uuid, deployment, timeout, interval=5):
    """Wait for a final status. The old release stays healthy until then, so health proves nothing yet."""
    deadline = time.monotonic() + timeout
    while True:
        try:
            rows = coolify("app", "deployments", "list", app_uuid)
        except Failure:
            rows = []  # One failed poll says nothing about the deployment.
        status = next((row.get("status") for row in rows if row.get("deployment_uuid") == deployment), None)
        if status in FINAL_STATUSES:
            return status
        if time.monotonic() >= deadline:
            return f"still {status or 'unknown'} after {timeout}s"
        time.sleep(interval)


def verify_local_digest(image, tag, digest):
    output = checked(
        root_command("docker", "image", "inspect", "--format", "{{json .RepoDigests}}", f"{image}:{tag}"),
        f"{image}:{tag} is not on this host",
    )
    if f"{image}@{digest}" not in output:
        raise Failure(f"{image}:{tag} no longer matches {digest}")


def guard(name):
    """Run the health gate. Return (exit code, whether it started a rollback)."""
    code, output = run(
        ["cozy-rollback", "--guard", name, "--auto-rollback", "--timeout", str(HEALTH_TIMEOUT)],
        timeout=2 * HEALTH_TIMEOUT + 120,
    )
    print(output.strip())
    # The guard also exits 0 when a rollback restored the previous release.
    return code, "triggering automatic rollback" in output


def deploy(name, app, image, tag, digest, timeout):
    problems = []
    before, started = free_mib(), time.monotonic()
    checked(
        root_command("cozy-env", "configure-registry", app["name"], "--image", image, "--tag", tag, "--apply"),
        "cozy-env could not set the image",
    )
    try:
        deployment = start_deployment(app["uuid"])
        try:
            status = wait_for_deployment(app["uuid"], deployment, timeout)
            if status != "finished":
                problems.append(f"deployment {status}")
        except Failure as err:
            problems.append(str(err))
        code, rolled_back = guard(name)
        if rolled_back:
            problems.append("new release was unhealthy, rollback " + ("recovered" if code == 0 else "failed"))
        elif code:
            problems.append("health check failed")
        elif not problems:
            verify_local_digest(image, tag, digest)
    except Failure as err:
        problems.append(str(err))
    after = free_mib()
    print(f"Elapsed: {time.monotonic() - started:.0f}s")
    print(f"Root disk free: {before} -> {after} MiB ({after - before:+d} MiB)")
    if problems:
        print(f"ghcr-deploy: {name} failed: {'; '.join(problems)}", file=sys.stderr)
        previous = app.get("docker_registry_image_name"), app.get("docker_registry_image_tag")
        if all(previous) and previous != (image, tag):
            print(
                f"Coolify still points at {tag}. To restore the previous reference: sudo cozy-env "
                f"configure-registry {app['name']} --image {previous[0]} --tag {previous[1]} --apply",
                file=sys.stderr,
            )
        else:
            print(f"Coolify still points at {image}:{tag}. Review it before the next deploy.", file=sys.stderr)
        return 1
    print(f"{name}: healthy on {image}@{digest}")
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(prog="ghcr-deploy", description=__doc__)
    parser.add_argument("app", type=app_name, help=", ".join(IMAGES))
    parser.add_argument("--tag", required=True, help="sha-<hex> from the publish workflow, or main")
    parser.add_argument("--image", help="image reference; must be the app's own GHCR image")
    parser.add_argument("--digest", help="refuse to deploy unless the tag resolves to this sha256 digest")
    parser.add_argument("--deploy-timeout", type=int, default=600, help="seconds to wait for Coolify")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--preview", action="store_true", help="check everything and change nothing (default)")
    mode.add_argument("--apply", action="store_true", help="deploy")
    args = parser.parse_args(argv)
    image = IMAGES[args.app]
    try:
        if args.image not in (None, image):
            raise Failure(f"{args.app} deploys only {image}")
        if not TAG_RE.fullmatch(args.tag):
            raise Failure("tag must be sha-<7 to 40 hex digits> or main")
        if args.digest and not DIGEST_RE.fullmatch(args.digest):
            raise Failure("digest must be sha256:<64 hex digits>")
        digest = resolve_digest(image, args.tag)
        if args.digest not in (None, digest):
            raise Failure(f"{image}:{args.tag} is {digest}, not the expected digest")
        app = find_app(args.app)
        current = app.get("docker_registry_image_name"), app.get("docker_registry_image_tag")
        candidates = local_release_tags(image, args.tag)
        print(f"{args.app}: {':'.join(current) if all(current) else 'no registry image'} -> {image}:{args.tag}")
        print(f"Digest: {digest}")
        print(f"Root disk free: {free_mib()} MiB")
        print(f"Local GHCR releases to roll back to: {', '.join(candidates) or 'none, automatic rollback will fail'}")
        if args.tag == "main":
            print("Warning: main moves with every publish. Prefer the sha- tag so this release can be restored.")
        # Coolify pulls a configured tag only for this build pack. For any other it builds from source.
        ready = app.get("build_pack") == "dockerimage"
        if not ready:
            print(f"Not ready: Coolify build pack is {app.get('build_pack')!r}, it must be 'dockerimage'.")
        if not args.apply:
            print("Preview only. Re-run with --apply to deploy.")
            return 0
        if not ready:
            raise Failure("this app has not been cut over to registry images, nothing changed")
        return deploy(args.app, app, image, args.tag, digest, args.deploy_timeout)
    except Failure as err:
        print(f"ghcr-deploy: {err}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
