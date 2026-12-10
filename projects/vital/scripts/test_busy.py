from datetime import date, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from . import busy, recorder


class OccupancyTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        self.csv = self.directory / 'occupancy.csv'

    def test_record_writes_header_once(self):
        recorder.record(self.directory, 31, now=1_700_000_000)
        recorder.record(self.directory, 29, now=1_700_000_300)
        self.assertEqual(self.csv.read_text(), 'recorded_at,people\n1700000000,31\n1700000300,29\n')

    def test_recorded_times_are_local_to_new_york(self):
        recorder.record(self.directory, 191, now=datetime.fromisoformat('2026-11-07T01:00:00+00:00').timestamp())
        self.assertEqual(list(busy.read_recorded(self.csv)), [(datetime(2026, 11, 6, 20), 191)])

    def test_scrape_skips_headers_and_malformed_rows_and_keeps_zero(self):
        self.csv.write_text(
            'People at Gym, Timestamp\n'
            '31, Tue Mar 22 23:14:49 EDT 2022\n'
            ', Tue Mar 22 23:19:25 EDT 2022\n'
            '22, Tue Mar 32 23:19:25 EDT 2022\n'
            '0, Fri Nov 6 04:30:58 EST 2026\n'
        )
        self.assertEqual(list(busy.read_scrape(self.csv)), [
            (datetime(2022, 3, 22, 23, 14, 49), 31), (datetime(2026, 11, 6, 4, 30, 58), 0),
        ])

    def test_hourly_medians_require_five_recent_readings_and_exclude_closed_hours_from_suggestions(self):
        friday = [(datetime(2026, 11, 6, hour, minute), people)
                  for hour, people in [(2, 0), (9, 80), (19, 300)] for minute in range(0, 50, 10)]
        friday.extend((datetime(2026, 11, 6, 12, minute), people)
                      for minute, people in enumerate([10, 30, 40, 60, 200]))
        friday.extend([(datetime(2025, 1, 3, 12), 999), (datetime(2026, 11, 6, 10), 25)])
        since = date(2026, 1, 1)
        medians = busy.hourly(friday, since)
        self.assertEqual(medians[4, 12], 40)
        self.assertNotIn((4, 10), medians)
        self.assertIn('Fri: busiest 19:00 (300), quietest open hour 12:00 (40)', busy.report(medians))
        self.assertEqual(busy.week(friday, since)['samples'], 21)
