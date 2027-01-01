import csv
import json
from pathlib import Path
import tempfile
import unittest

import research


class ResearchTests(unittest.TestCase):
    def test_rotation_and_repeat(self):
        runs = [research.experiment(i) for i in range(60)]
        self.assertEqual(len({r['seed'] for r in runs}), len(runs))
        for i, table in enumerate(research.TABLES):
            block = runs[i:30:6]
            self.assertEqual([(r['rules'], r['players']) for r in block], [table] * 5)
            self.assertEqual([r['search'] for r in block], [*research.SEARCH, None])
        self.assertEqual(runs[30]['iterations'], 2 * runs[0]['iterations'])

    def test_confirmation_uses_just_one_table_and_frozen_inputs(self):
        records = [dict(spec=research.experiment(i), binary='one', model=str(i % 6),
                        paired=dict(edge=10 if i == 8 else i)) for i in range(24)]
        records[8]['paired']['edge'] = 50
        self.assertEqual(research.confirmation(records[:24] + records[:2], 'one', '2'), research.SEARCH[1])
        with self.assertRaises(ValueError):
            research.confirmation(records, 'two', '0')

    def test_confirmation_prefers_calibrated_over_regressed(self):
        records = [dict(spec=research.experiment(i), binary='one', model=str(i % 6),
                        paired=dict(edge=0.0, brier_delta=0.0)) for i in range(24)]
        # Table 0 indices in block: 0, 6, 12, 18.
        records[0]['paired'] = dict(edge=9.5, brier_delta=0.013)   # regressed, highest edge
        records[6]['paired'] = dict(edge=2.0, brier_delta=0.001)   # calibrated, best calibrated edge
        records[12]['paired'] = dict(edge=4.0, brier_delta=0.005)  # regressed
        records[18]['paired'] = dict(edge=1.0, brier_delta=-0.002) # calibrated
        self.assertEqual(research.confirmation(records, 'one', '0'), research.SEARCH[1])

        # Fallback to best raw edge when every challenger regressed.
        for idx in (0, 6, 12, 18):
            records[idx]['paired']['brier_delta'] = 0.01
        self.assertEqual(research.confirmation(records, 'one', '0'), research.SEARCH[0])

    def test_inputs_are_frozen_across_passes(self):
        records = [dict(binary='one', model=str(i)) for i in range(6)]
        research.check_series(records, 'one', '0')
        for engine, model in [('two', '0'), ('one', '1')]:
            with self.assertRaises(ValueError):
                research.check_series(records, engine, model)

    def test_seats_are_not_independent_samples(self):
        spec = dict(seed=41, deals=2, players=4, search='live')
        rows = [dict(seed=41, engine='live', edge=-.25, changed=1),
                dict(seed=42, engine='live', edge=.25, changed=2)]
        for i, row in enumerate(rows):
            row.update(ms=6, looks=i + 1, base_ms=2, base_looks=1)
        result = research.paired(rows, spec)
        self.assertEqual((result['ms'], result['base_ms']), (4, 2))
        self.assertEqual(result['games'], 8)
        self.assertEqual(result['edge'], 0)
        self.assertAlmostEqual(result['standard_error'], 25)
        self.assertIsNone(result['brier'])
        self.assertIsNone(result['base_brier'])
        self.assertIsNone(result['brier_delta'])
        for incorrect in (rows[:1], rows[::-1], rows[:1] * 2, [rows[0], dict(rows[1], edge='nan')],
                          [rows[0], dict(rows[1], engine='other')]):
            with self.assertRaises(ValueError):
                research.paired(incorrect, spec)

    def test_paired_brier_computation_and_validation(self):
        spec = dict(seed=100, deals=2, players=2, search='live+pw=0.20')
        rows = [
            dict(seed=100, engine='live+pw=0.20', edge=0.0, changed=1,
                 miss='1.5', looks='10', ms='20', base_miss='1.0', base_looks='10', base_ms='25'),
            dict(seed=101, engine='live+pw=0.20', edge=0.5, changed=2,
                 miss='4.5', looks='30', ms='60', base_miss='3.0', base_looks='30', base_ms='55'),
        ]
        result = research.paired(rows, spec)
        # sum(miss)/sum(looks) = 6.0 / 40 = 0.15; base = 4.0 / 40 = 0.10; delta = +0.05
        self.assertAlmostEqual(result['brier'], 0.15)
        self.assertAlmostEqual(result['base_brier'], 0.10)
        self.assertAlmostEqual(result['brier_delta'], 0.05)

        zero_looks = [dict(r, miss='0', looks='0', base_miss='0', base_looks='0') for r in rows]
        zero_result = research.paired(zero_looks, spec)
        self.assertIsNone(zero_result['brier'])
        self.assertIsNone(zero_result['base_brier'])
        self.assertIsNone(zero_result['brier_delta'])

        invalid_cases = [
            [dict(rows[0], miss='-0.01'), rows[1]],
            [rows[0], dict(rows[1], base_miss='-1.0')],
            [dict(rows[0], miss='nan'), rows[1]],
            [rows[0], dict(rows[1], base_miss='inf')],
            [dict(rows[0], miss=''), rows[1]],
            [{k: v for k, v in rows[0].items() if k != 'miss'}, rows[1]],
            [dict(rows[0], looks='-1'), rows[1]],
        ]
        for bad_rows in invalid_cases:
            with self.assertRaises(ValueError):
                research.paired(bad_rows, spec)

    def test_verdict_all_cases(self):
        # 1. Calibration regressed rejects even when raw edge strongly beats live on a full repeat.
        self.assertEqual(
            research.verdict(dict(edge=12.0, standard_error=1.0, deals=128, brier_delta=0.0021), 'repeat'),
            'Calibration regressed',
        )
        # 2. Candidate passes on repeat with >= 128 deals, edge - 2.2414 * SE > 0, and brier_delta <= 0.002.
        self.assertEqual(
            research.verdict(dict(edge=5.0, standard_error=2.0, deals=128, brier_delta=0.002), 'repeat'),
            'Candidate passes',
        )
        # 3. Promising (needs repeat) during screen or when repeat has fewer than 128 deals.
        self.assertEqual(
            research.verdict(dict(edge=5.0, standard_error=2.0, deals=32, brier_delta=-0.001), 'screen'),
            'Promising (needs repeat)',
        )
        self.assertEqual(
            research.verdict(dict(edge=5.0, standard_error=2.0, deals=64, brier_delta=0.0), 'repeat'),
            'Promising (needs repeat)',
        )
        # 4. Lost to live when edge + 2.2414 * SE < 0 and calibrated.
        self.assertEqual(
            research.verdict(dict(edge=-5.0, standard_error=2.0, deals=32, brier_delta=0.0), 'screen'),
            'Lost to live',
        )
        # 5. Inconclusive when within confidence interval or missing SE.
        self.assertEqual(
            research.verdict(dict(edge=1.5, standard_error=3.5, deals=32, brier_delta=0.001), 'screen'),
            'Inconclusive',
        )
        self.assertEqual(
            research.verdict(dict(edge=10.0, standard_error=None, deals=1, brier_delta=None), 'screen'),
            'Inconclusive',
        )

    def test_render_only_hydrates_legacy_records_without_mutating_result_json(self):
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / 'lab'
            exp_dir = out_dir / 'experiments' / '00000000'
            exp_dir.mkdir(parents=True)
            models_dir = Path(tmp) / 'models'
            models_dir.mkdir()

            model_bytes = b'mock-mdsw-payload' * 1024
            for rules, players in research.TABLES:
                (models_dir / f'{rules}_{players}p.mdsw').write_bytes(model_bytes + f'{rules}_{players}'.encode())

            legacy_result = {
                'spec': {
                    'rules': 'classic',
                    'players': 2,
                    'seed': 90000000,
                    'iterations': 16,
                    'episodes': 64,
                    'evaluation': 48,
                    'deals': 2,
                    'search': 'live+pw=0.20',
                    'phase': 'screen',
                },
                'binary': 'abc123',
                'model': 'def456',
                'actors': {
                    '128': {'greedy': 0.5},
                    '256': {'greedy': 0.55},
                    '384': {'greedy': 0.6},
                },
                'weights': {'128': 'w1', '256': 'w2', '384': 'w3'},
                'paired': {
                    'edge': 1.5625,
                    'deals': 2,
                    'standard_error': 3.5387,
                    'ms': 4.9,
                    'base_ms': 7.2,
                    'changed': 4,
                    'games': 4,
                },
                'finished': 1700000000.0,
            }
            result_path = exp_dir / 'result.json'
            original_json = json.dumps(legacy_result, indent=2)
            result_path.write_text(original_json)

            csv_path = exp_dir / 'paired.csv'
            with csv_path.open('w', newline='') as f:
                writer = csv.DictWriter(
                    f,
                    fieldnames=['seed', 'engine', 'edge', 'changed', 'miss', 'looks', 'ms',
                                'base_miss', 'base_looks', 'base_ms'],
                )
                writer.writeheader()
                writer.writerow(dict(seed=90000000, engine='live+pw=0.20', edge=0.0, changed=2,
                                     miss=3.0, looks=20, ms=98.0, base_miss=2.0, base_looks=20, base_ms=144.0))
                writer.writerow(dict(seed=90000001, engine='live+pw=0.20', edge=0.03125, changed=2,
                                     miss=5.0, looks=20, ms=98.0, base_miss=3.0, base_looks=20, base_ms=144.0))

            research.main(['--render-only', '--out', str(out_dir), '--models', str(models_dir)])

            # Historical result.json must be byte-for-byte unchanged.
            self.assertEqual(result_path.read_text(), original_json)

            rendered = (out_dir / 'experiments' / 'index.html').read_text()
            self.assertIn('Base Brier', rendered)
            self.assertIn('Search Brier', rendered)
            self.assertIn('&Delta; Brier', rendered)
            self.assertIn('Verdict', rendered)
            # base_brier = 5/40 = 0.1250, brier = 8/40 = 0.2000, delta = +0.0750 -> Calibration regressed
            self.assertIn('0.1250', rendered)
            self.assertIn('0.2000', rendered)
            self.assertIn('+0.0750', rendered)
            self.assertIn('Calibration regressed', rendered)
            self.assertIn('Current Live Models', rendered)
            self.assertIn('Classic 2P', rendered)
            self.assertIn('No Mercy 4P', rendered)
            self.assertIn('MiB', rendered)
            expected_sha = research.digest(models_dir / 'classic_2p.mdsw')[:12]
            self.assertIn(expected_sha, rendered)

            # Backwards compatibility: page() works with legacy record dict directly and without models_dir.
            legacy_html = research.page([legacy_result])
            self.assertIn('Inconclusive', legacy_html)
            self.assertNotIn('Current Live Models', legacy_html)
