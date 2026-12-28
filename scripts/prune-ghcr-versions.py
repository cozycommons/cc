#!/usr/bin/env python3
"""Prune old GHCR container package versions while keeping protected tags and recent releases."""

import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

API = "https://api.github.com"


def select_for_deletion(versions, keep=10, protected_tags=("main",), keep_digest=None):
    """Return version dicts eligible for deletion, oldest-first."""
    ordered = sorted(
        versions,
        key=lambda v: (v.get("updated_at") or v.get("created_at") or "", int(v.get("id", 0))),
        reverse=True,
    )
    protected_set = set(protected_tags)
    kept_tagged = 0
    to_delete = []
    for version in ordered:
        name = version.get("name") or ""
        tags = version.get("metadata", {}).get("container", {}).get("tags") or []
        if keep_digest and name == keep_digest:
            continue
        if protected_set.intersection(tags):
            continue
        if tags:
            if kept_tagged < keep:
                kept_tagged += 1
                continue
        to_delete.append(version)
    return list(reversed(to_delete))


def api_request(token, method, path):
    req = urllib.request.Request(
        API + path,
        method=method,
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "cozy-ghcr-prune/1",
        },
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        raw = resp.read()
        return json.loads(raw) if raw else None


def list_versions(token, org, package):
    encoded = urllib.parse.quote(package, safe="")
    versions = []
    page = 1
    while page <= 10:
        batch = api_request(
            token,
            "GET",
            f"/orgs/{org}/packages/container/{encoded}/versions?per_page=100&page={page}",
        )
        if not batch:
            break
        versions.extend(batch)
        if len(batch) < 100:
            break
        page += 1
    return versions


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--org", default="cozycommons")
    parser.add_argument("--package", required=True)
    parser.add_argument("--keep", type=int, default=10)
    parser.add_argument("--keep-digest", default=None)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--soft-fail", action="store_true", help="Exit 0 on 403/404 permissions limits")
    args = parser.parse_args(argv)

    token = os.environ.get("GHCR_TOKEN") or os.environ.get("GITHUB_TOKEN") or ""
    if not token:
        print("prune-ghcr-versions: missing GHCR_TOKEN/GITHUB_TOKEN", file=sys.stderr)
        return 0 if args.soft_fail else 1

    try:
        versions = list_versions(token, args.org, args.package)
    except urllib.error.HTTPError as err:
        print(f"prune-ghcr-versions: list failed for {args.package} (HTTP {err.code})", file=sys.stderr)
        return 0 if (args.soft_fail and err.code in (403, 404)) else 1

    stale = select_for_deletion(versions, keep=args.keep, keep_digest=args.keep_digest)
    print(f"{args.package}: {len(versions)} total versions, {len(stale)} eligible for pruning (keep={args.keep})")
    if not args.apply or not stale:
        return 0

    encoded = urllib.parse.quote(args.package, safe="")
    deleted = 0
    for version in stale:
        vid = version["id"]
        try:
            api_request(token, "DELETE", f"/orgs/{args.org}/packages/container/{encoded}/versions/{vid}")
            deleted += 1
        except urllib.error.HTTPError as err:
            print(f"prune-ghcr-versions: delete {vid} failed (HTTP {err.code})", file=sys.stderr)
            if not (args.soft_fail and err.code in (403, 404)):
                return 1
    print(f"{args.package}: deleted {deleted} old versions")
    return 0


if __name__ == "__main__":
    sys.exit(main())
