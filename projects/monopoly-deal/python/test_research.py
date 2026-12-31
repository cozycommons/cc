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
        for incorrect in (rows[:1], rows[::-1], rows[:1] * 2, [rows[0], dict(rows[1], edge='nan')],
                          [rows[0], dict(rows[1], engine='other')]):
            with self.assertRaises(ValueError):
                research.paired(incorrect, spec)
