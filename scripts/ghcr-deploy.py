#!/usr/bin/env python3
"""Deploy a Commons app from a verified GHCR image, with health-gated rollback.

Exits 1 when a deployment failed after it started, and 3 when a check failed before
anything changed.
"""

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

IMAGES = {
    "backend": "ghcr.io/cozycommons/commons-backend",
    "frontend": "ghcr.io/cozycommons/commons-web",
    "Compute": "ghcr.io/cozycommons/commons-compute",
    "Crowdset": "ghcr.io/cozycommons/commons-crowdset",
}
TAG_RE = re.compile(r"sha-[0-9a-f]{7,40}|main")
DIGEST_RE = re.compile(r"sha256:[0-9a-f]{64}")
UUID_RE = re.compile(r"(?<![a-z0-9])[a-z0-9]{24}(?![a-z0-9])")
REPO = "cozycommons/cc"
SIGNER_WORKFLOW = f"{REPO}/.github/workflows/publish-commons-images.yml"
SOURCE_REF = "refs/heads/main"
UNCHANGED = 3
FINAL_STATUSES = {"finished", "failed", "cancelled-by-user", "skipped"}
HEALTH_TIMEOUT = 90
QOS_SCRIPT = "/usr/local/sbin/cozy-qos-apply.sh"
QOS_TIMEOUT = 60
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


def redact(text):
    return UUID_RE.sub("<uuid>", text)


def run(args, timeout=60):
    """Return (exit code, stdout, stderr). The two streams stay apart so warnings never look like data."""
    try:
        result = subprocess.run(
            args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=timeout
        )
    except FileNotFoundError:
        raise Failure(f"{args[0]} is not installed") from None
    except subprocess.TimeoutExpired:
        raise Failure(f"{redact(' '.join(args[:4]))} timed out") from None
    return result.returncode, result.stdout, result.stderr


def checked(args, problem, timeout=60):
    """Return stdout, or raise with the last line the command printed."""
    code, output, errors = run(args, timeout)
    if code:
        lines = (errors.strip() or output.strip()).splitlines()
        raise Failure(redact(f"{problem}: {lines[-1] if lines else f'exit code {code}'}"))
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
    digest = output.strip()
    if not DIGEST_RE.fullmatch(digest):
        raise Failure(f"GHCR returned no digest for {image}:{tag}")
    checked(
        root_command("docker", "manifest", "inspect", f"{image}@{digest}"),
        f"cannot pull {image}@{digest}",
    )
    return digest


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise Failure("unexpected redirect fetching attestation bundle")


_HTTP = urllib.request.build_opener(_NoRedirect)


def fetch_attestation_bundles(digest):
    """Fetch public GitHub attestation bundles for a digest without requiring gh auth."""
    url = f"https://api.github.com/repos/{REPO}/attestations/{digest}"
    headers = {
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "cozy-ghcr-deploy/1",
    }
    token = os.environ.get("GH_TOKEN", "").strip()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    try:
        with _HTTP.open(urllib.request.Request(url, headers=headers), timeout=30) as resp:
            payload = json.loads(resp.read(2 * MIB))
    except urllib.error.HTTPError as err:
        raise Failure(f"could not fetch attestation for {digest} (HTTP {err.code})") from None
    except (urllib.error.URLError, TimeoutError, ValueError):
        raise Failure(f"could not fetch attestation for {digest}") from None
    bundles = [row["bundle"] for row in payload.get("attestations") or [] if isinstance(row.get("bundle"), dict)]
    if not bundles:
        raise Failure(f"no build provenance attestation found for {digest}")
    return bundles


def verify_attestation(image, digest):
    """Prove that the publish workflow built this digest from main (works without gh auth)."""
    bundles = fetch_attestation_bundles(digest)
    with tempfile.TemporaryDirectory(prefix="cozy-attest-") as tmpdir:
        bundle_path = Path(tmpdir) / "bundle.jsonl"
        fd = os.open(bundle_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            for bundle in bundles:
                handle.write(json.dumps(bundle) + "\n")
        checked(
            ["gh", "attestation", "verify", f"oci://{image}@{digest}",
             "--bundle", str(bundle_path), "--repo", REPO,
             "--signer-workflow", SIGNER_WORKFLOW, "--source-ref", SOURCE_REF],
            f"no valid build provenance for {image}@{digest}",
            timeout=120,
        )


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
    code, output, errors = run(
        ["cozy-rollback", "--guard", name, "--auto-rollback", "--timeout", str(HEALTH_TIMEOUT)],
        timeout=2 * HEALTH_TIMEOUT + 240,
    )
    output += errors
    print(output.strip())
    # The guard also exits 0 when a rollback restored the previous release.
    return code, "triggering automatic rollback" in output


def configure_registry(name, image, tag):
    checked(
        root_command("cozy-env", "configure-registry", name, "--image", image, "--tag", tag, "--apply"),
        "cozy-env could not set the image",
    )


def roll_back(name, previous_tag, tag):
    """Replace a healthy release that is not the one we verified. Return a description of the outcome."""
    # Without an immutable previous tag, let cozy-rollback pick the newest other release.
    known = previous_tag and previous_tag not in (tag, "main") and TAG_RE.fullmatch(previous_tag)
    target = ["--commit", previous_tag] if known else []
    try:
        code, output, errors = run(
            ["cozy-rollback", "--rollback", name, *target, "--apply", "--timeout", str(HEALTH_TIMEOUT)],
            timeout=HEALTH_TIMEOUT + 240,
        )
    except Failure as err:
        return f"rollback failed: {err}"
    print((output + errors).strip())
    return "rollback failed" if code else "rollback recovered"


def restore_reference(app, image, tag):
    """Point Coolify back at the previous release so a later redeploy cannot start the failed one."""
    previous = app.get("docker_registry_image_name"), app.get("docker_registry_image_tag")
    if not all(previous) or previous == (image, tag):
        print(f"Coolify still points at {image}:{tag}. Review it before the next deploy.", file=sys.stderr)
        return
    try:
        configure_registry(app["name"], *previous)
    except Failure as err:
        print(
            f"Coolify may still point at {tag} ({err}). To restore the previous reference: sudo cozy-env "
            f"configure-registry {app['name']} --image {previous[0]} --tag {previous[1]} --apply",
            file=sys.stderr,
        )
    else:
        print(f"Restored the previous reference {previous[0]}:{previous[1]} in Coolify.", file=sys.stderr)


def reapply_qos():
    """Give the new container its CPU and memory tier now. The release is healthy, so only warn on failure."""
    if not (os.path.isfile(QOS_SCRIPT) and os.access(QOS_SCRIPT, os.X_OK)):
        return
    try:
        # timeout runs as root because this user cannot kill a command started by sudo.
        checked(
            root_command("timeout", str(QOS_TIMEOUT), QOS_SCRIPT, "--apply"),
            "cozy-qos-apply.sh failed",
            timeout=QOS_TIMEOUT + 15,
        )
    except Exception as err:
        reason = err if isinstance(err, Failure) else type(err).__name__
        print(f"Warning: container QoS was not reapplied: {reason}", file=sys.stderr)


def deploy(name, app, image, tag, digest, timeout):
    problems = []
    before, started = free_mib(), time.monotonic()
    try:
        configure_registry(app["name"], image, tag)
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
            try:
                verify_local_digest(image, tag, digest)
            except Failure as err:
                problems.append(str(err))
                problems.append(roll_back(name, app.get("docker_registry_image_tag"), tag))
    except Failure as err:
        problems.append(str(err))
    except (Exception, KeyboardInterrupt) as err:
        # Coolify already points at the new image, so every way out must restore it.
        problems.append(type(err).__name__)
    after = free_mib()
    print(f"Elapsed: {time.monotonic() - started:.0f}s")
    print(f"Root disk free: {before} -> {after} MiB ({after - before:+d} MiB)")
    if problems:
        print(f"ghcr-deploy: {name} failed: {'; '.join(problems)}", file=sys.stderr)
        restore_reference(app, image, tag)
        return 1
    print(f"{name}: healthy on {image}@{digest}")
    reapply_qos()
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(prog="ghcr-deploy", description=__doc__.splitlines()[0])
    parser.add_argument("app", type=app_name, help=", ".join(IMAGES))
    parser.add_argument("--tag", required=True, help="sha-<hex> from the publish workflow, or main")
    parser.add_argument("--image", help="image reference; must be the app's own GHCR image")
    parser.add_argument("--digest", help="refuse to deploy unless the tag resolves to this sha256 digest")
    parser.add_argument("--deploy-timeout", type=int, default=600, help="seconds to wait for Coolify")
    parser.add_argument("--skip-attestation", action="store_true",
                        help="emergency manual use only: deploy without proof of where the image was built")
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
        if args.skip_attestation:
            print("Warning: build provenance was NOT checked (--skip-attestation).", file=sys.stderr)
        else:
            verify_attestation(image, digest)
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
        return UNCHANGED


if __name__ == "__main__":
    sys.exit(main())
