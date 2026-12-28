"""Container health probe: the queue API over loopback, or a worker's liveness file."""
import argparse
import json
import math
import os
from pathlib import Path
import stat
import sys
import time
from urllib.request import ProxyHandler, build_opener

DEFAULT_HEALTH_FILE = '/tmp/compute-worker.alive'
DEFAULT_MAX_AGE = 90


def check_api(port, timeout=3):
    # Never send a loopback probe through a proxy from the environment.
    with build_opener(ProxyHandler({})).open(f'http://127.0.0.1:{port}/compute/health', timeout=timeout) as response:
        if json.load(response) != {'ok': True}:
            raise ValueError('unexpected health response')


def check_worker(path, max_age):
    status = Path(path).lstat()  # Not stat(): a symlink could point at any fresh file.
    if not stat.S_ISREG(status.st_mode):
        raise ValueError('heartbeat is not a regular file')
    age = time.time() - status.st_mtime
    if abs(age) > max_age:  # A far-future time means the clock moved, so it proves nothing.
        raise ValueError(f'heartbeat is {age:.0f}s old, limit {max_age:g}s')


def positive_seconds(value):
    seconds = float(value)
    if not (math.isfinite(seconds) and seconds > 0):
        raise ValueError('must be positive and finite')
    return seconds


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--mode', choices=('api', 'worker'), default='api')
    parser.add_argument('--max-age', type=positive_seconds, default=DEFAULT_MAX_AGE,
                        help='oldest acceptable worker heartbeat, in seconds')
    args = parser.parse_args(argv)
    try:
        if args.mode == 'api':
            check_api(os.environ.get('PORT') or 8011)
        else:
            check_worker(os.environ.get('CC_WORKER_HEALTH_FILE', '').strip() or DEFAULT_HEALTH_FILE, args.max_age)
    except (OSError, ValueError) as exc:
        print(f'Unhealthy {args.mode}: {type(exc).__name__}: {exc}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
