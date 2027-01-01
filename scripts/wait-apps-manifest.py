#!/usr/bin/env python3

import argparse
from contextlib import closing
import hashlib
import http.client
import json
import math
from pathlib import Path
import sys
import time


DEFAULT_MANIFEST = Path(__file__).resolve().parents[1] / "infra/apps/edge/apps.json"


def fetch_health(timeout):
    with closing(http.client.HTTPSConnection("apps.cozycommons.dev", timeout=timeout)) as connection:
        connection.request("GET", "/health", headers={"Accept": "application/json", "Cache-Control": "no-cache"})
        with connection.getresponse() as response:
            if response.status != 200:
                raise http.client.HTTPException(f"HTTP {response.status}")
            body = response.read(4097)
            if len(body) > 4096:
                raise http.client.HTTPException("response too large")
            return json.loads(body)


def wait_for_manifest(expected_sha256, timeout_seconds, interval_seconds, request_timeout_seconds, fetch_json=fetch_health):
    deadline = time.monotonic() + timeout_seconds
    print(f"Waiting for Apps Pilot to reconcile manifest {expected_sha256}", flush=True)
    while (remaining := deadline - time.monotonic()) > 0:
        try:
            payload = fetch_json(min(request_timeout_seconds, remaining))
        except (OSError, http.client.HTTPException, ValueError, RecursionError) as exc:
            detail = str(exc) if type(exc) is http.client.HTTPException else type(exc).__name__
            print(f"Apps Pilot health request failed ({detail})", flush=True)
        else:
            if not isinstance(payload, dict) or payload.get("ok") is not True:
                print("Apps Pilot did not report ok", flush=True)
            elif payload.get("manifest_sha256") != expected_sha256:
                print("Apps Pilot reported a missing or mismatched manifest digest", flush=True)
            elif time.monotonic() < deadline:
                print("Apps Pilot reconciled the expected manifest", flush=True)
                return 0
        remaining = deadline - time.monotonic()
        if remaining > 0:
            time.sleep(min(interval_seconds, remaining))

    print(f"Timed out after {timeout_seconds:g}s waiting for Apps Pilot to reconcile manifest {expected_sha256}",
          file=sys.stderr)
    return 1


def positive_seconds(value):
    seconds = float(value)
    if not math.isfinite(seconds) or seconds <= 0:
        raise argparse.ArgumentTypeError("must be a positive finite number of seconds")
    return seconds


def main(argv=None):
    parser = argparse.ArgumentParser(description="Wait for the hosted Apps Pilot to reconcile the edge manifest.")
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument("--timeout-seconds", type=positive_seconds, default=480)
    parser.add_argument("--interval-seconds", type=positive_seconds, default=5)
    parser.add_argument("--request-timeout-seconds", type=positive_seconds, default=5)
    args = parser.parse_args(argv)
    try:
        expected_sha256 = hashlib.sha256(args.manifest.read_bytes()).hexdigest()
    except OSError as exc:
        parser.exit(1, f"Could not read the Apps manifest: {exc}\n")
    return wait_for_manifest(expected_sha256, args.timeout_seconds, args.interval_seconds, args.request_timeout_seconds)


if __name__ == "__main__":
    sys.exit(main())
