"""Save VITAL Brooklyn headcounts to a local CSV."""
import argparse
from datetime import datetime
import os
from pathlib import Path
import time
from zoneinfo import ZoneInfo

from .feed import FeedError, fetch

NEW_YORK = ZoneInfo('America/New_York')
COLUMNS = 'recorded_at,people'
DATA_DIR = Path(os.environ.get('COZY_VITAL_DATA', Path.home() / '.local/share/cozy-vital'))


def record(out, people, now=None):
    path = Path(out) / 'occupancy.csv'
    new = not path.exists()
    with path.open('a') as file:
        if new:
            file.write(COLUMNS + '\n')
        file.write(f'{int(time.time() if now is None else now)},{people}\n')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path, default=DATA_DIR)
    parser.add_argument('--interval', type=float, default=60.0, help='seconds between polls')
    parser.add_argument('--once', action='store_true', help='poll once, for cron')
    args = parser.parse_args(argv)
    if args.interval <= 0:
        parser.error('--interval must be positive')
    args.out.mkdir(parents=True, exist_ok=True)
    while True:
        started = time.monotonic()
        try:
            people = fetch()
            record(args.out, people)
            print(f'{datetime.now(NEW_YORK):%H:%M:%S} {people} people', flush=True)
        except FeedError as error:
            print(f'{datetime.now(NEW_YORK):%H:%M:%S} occupancy unavailable: {error}', flush=True)
        if args.once:
            return
        time.sleep(max(0.0, args.interval - (time.monotonic() - started)))


if __name__ == '__main__':
    main()
