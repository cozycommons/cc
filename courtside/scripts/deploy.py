#!/usr/bin/env python3
"""LaunchAgent entrypoint, always invoked from the main checkout."""
import argparse
import json
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO / 'backend'))
from courtside.deploy import run
from courtside.log_rotate import rotate
from courtside.storage import data_dir

if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--skip-ops-gate', action='store_true', help='explicit owner emergency override')
    args = parser.parse_args()
    # The every-minute deploy job also caps the job logs; rotation never blocks a deploy.
    rotated = rotate(data_dir())
    result = run(REPO, skip_ops_gate=args.skip_ops_gate)
    if rotated:
        result = {**result, 'rotated_logs': rotated}
    print(json.dumps(result), flush=True)
    raise SystemExit(1 if result.get('error') else 0)
