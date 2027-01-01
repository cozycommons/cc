#!/usr/bin/env python3
"""Publish an Arcade package to a Commons API without a browser.

    ARCADE_TOKEN=<Commons access token> scripts/arcade-publish.py PACKAGE --api https://api.cozycommons.dev

PACKAGE is a prepared directory (manifest.json, files/, player/) or a .tar.gz of
one. A directory is archived deterministically, so publishing the same files
twice sends identical bytes and the server records one version. The server runs
the same validation and activation as the admin upload control; the token must
belong to a verified Commons admin. The token is read from the environment so it
stays out of shell history and process listings.
"""
import argparse
import gzip
import io
import json
import os
import sys
import tarfile
import urllib.error
import urllib.request
from pathlib import Path


def archive(directory: Path) -> bytes:
    if not (directory / "manifest.json").is_file():
        raise SystemExit(f"{directory} has no manifest.json")
    buffer = io.BytesIO()
    # Fixed gzip and tar metadata: the bytes depend only on names and contents.
    with gzip.GzipFile(fileobj=buffer, mode="wb", mtime=0) as compressed, \
            tarfile.open(fileobj=compressed, mode="w", format=tarfile.PAX_FORMAT) as tar:
        paths = [directory / "manifest.json"] + sorted(
            path for top in ("files", "player") for path in (directory / top).rglob("*") if path.is_file())
        for path in paths:
            info = tarfile.TarInfo(path.relative_to(directory).as_posix())
            info.size, info.mode, info.mtime = path.stat().st_size, 0o644, 0
            with path.open("rb") as content:
                tar.addfile(info, content)
    return buffer.getvalue()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("package", type=Path)
    parser.add_argument("--api", required=True, help="Commons API origin, e.g. http://127.0.0.1:8000")
    parser.add_argument("--dry-run", action="store_true", help="Build the archive and print its size, do not upload")
    args = parser.parse_args()
    body = archive(args.package) if args.package.is_dir() else args.package.read_bytes()
    if args.dry_run:
        print(json.dumps({"bytes": len(body)}))
        return
    token = os.environ.get("ARCADE_TOKEN")
    if not token:
        raise SystemExit("Set ARCADE_TOKEN to a Commons admin access token")
    request = urllib.request.Request(args.api.rstrip("/") + "/arcade/package", data=body, method="POST", headers={
        "Authorization": "Bearer " + token, "Content-Type": "application/gzip"})
    try:
        with urllib.request.urlopen(request, timeout=300) as response:
            print(response.read().decode())
    except urllib.error.HTTPError as error:
        print(f"Publish failed ({error.code}): {error.read().decode(errors='replace')[:500]}", file=sys.stderr)
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
