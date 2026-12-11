"""Report median VITAL Brooklyn occupancy by weekday and hour."""
import argparse
from collections import defaultdict
import csv
import json
from datetime import datetime, timedelta
from pathlib import Path
from statistics import median

from .recorder import DATA_DIR, NEW_YORK

DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
WEEK = Path(__file__).resolve().parents[1] / 'src' / 'week.json'
MIN_SAMPLES = 5


def read_recorded(path):
    with open(path, newline='') as file:
        for row in csv.DictReader(file):
            yield datetime.fromtimestamp(int(row['recorded_at']), NEW_YORK).replace(tzinfo=None), int(row['people'])


def read_scrape(path):
    with open(path) as file:
        for line in file:
            people, _, stamp = line.partition(',')
            people = people.strip()
            parts = stamp.split()
            if len(parts) != 6 or not people.isascii() or not people.isdigit():
                continue
            try:
                at = datetime.strptime(' '.join(parts[1:4] + parts[5:]), '%b %d %H:%M:%S %Y')
            except ValueError:
                continue
            yield at, int(people)


def hourly(samples, since):
    cells = defaultdict(list)
    for at, people in samples:
        if at.date() >= since:
            cells[at.weekday(), at.hour].append(people)
    return {cell: median(counts) for cell, counts in cells.items() if len(counts) >= MIN_SAMPLES}


def week(samples, since):
    kept = [(at, people) for at, people in samples if at.date() >= since]
    medians = hourly(kept, since)
    return {'from': min(at for at, _ in kept).date().isoformat(), 'to': max(at for at, _ in kept).date().isoformat(),
            'samples': len(kept),
            'hours': [[None if (day, hour) not in medians else round(medians[day, hour]) for hour in range(24)]
                      for day in range(7)]}


def report(medians):
    lines = ['hour ' + ''.join(f'{d:>6}' for d in DAYS)]
    for hour in range(24):
        cells = (medians.get((day, hour)) for day in range(7))
        lines.append(f'{hour:>4} ' + ''.join(f'{"." if m is None else round(m):>6}' for m in cells))
    for day in range(7):
        day_cells = {hour: m for (d, hour), m in medians.items() if d == day}
        if not day_cells:
            continue
        peak = max(day_cells, key=day_cells.get)
        open_hours = {hour: m for hour, m in day_cells.items() if m >= day_cells[peak] / 10}
        quiet = min(open_hours, key=open_hours.get)
        lines.append(f'{DAYS[day]}: busiest {peak}:00 ({round(day_cells[peak])}), '
                     f'quietest open hour {quiet}:00 ({round(open_hours[quiet])})')
    return '\n'.join(lines)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--data-dir', type=Path, default=DATA_DIR, help='directory containing recorder occupancy.csv')
    parser.add_argument('--out', type=Path, default=WEEK, help='output JSON path when using --write')
    parser.add_argument('--scrape', type=Path, help="the community scrape's occupancy.csv")
    parser.add_argument('--days', type=int, default=365, help='use only the last this many days')
    parser.add_argument('--write', action='store_true', help='write the weekly baseline as JSON')
    args = parser.parse_args(argv)
    samples = []
    recorded = args.data_dir / 'occupancy.csv'
    if recorded.exists():
        samples.extend(read_recorded(recorded))
    if args.scrape:
        samples.extend(read_scrape(args.scrape))
    since = datetime.now(NEW_YORK).date() - timedelta(days=args.days)
    print(report(hourly(samples, since)))
    if args.write:
        if not any(at.date() >= since for at, _ in samples):
            parser.error('no readings in the selected date range')
        args.out.write_text(json.dumps(week(samples, since), separators=(',', ':')) + '\n')


if __name__ == '__main__':
    main()
