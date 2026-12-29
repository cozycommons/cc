"""Lightweight checks for the paired MDSW3 experiment."""

import unittest

from .v2_train import composite, policy_temperature


class SelectorTest(unittest.TestCase):
    def test_policy_breaks_pilot_brier_tie(self):
        value_only = composite(0.12, 1.022, 0.48, 0.01)
        full = composite(0.12005, 0.424, 0.20, 0.01)
        self.assertLess(full, value_only)
        self.assertGreater(composite(0.14, 0.424, 0.20, 0.01), value_only)
        self.assertIsNone(composite(None, 0.424, 0.20, 0.01))
        self.assertIsNone(composite(0.12, 0.4, float("nan"), 0.01))
        self.assertEqual(policy_temperature({1: 0.15, 2: 0.04, 4: 0.08}), 2)
