"""Lightweight checks for the paired MDSW3 experiment."""

import tempfile
import unittest
from pathlib import Path

import numpy as np
import torch

from . import v2_export
from .scale_audit import inference_cost
from .v2_dataset import ShardDataset, write_synthetic
from .v2_model import DealSuphxNetV2, ModelConfigV2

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


class LayoutTest(unittest.TestCase):
    def test_all_slots_survive_at_shard_precision(self):
        with tempfile.TemporaryDirectory() as scratch:
            path = write_synthetic(Path(scratch) / "one", games=2, obs_dim=304)
            live = np.linspace(0, 1, 304, dtype="<f4")
            live[277] = 1 / 3
            with path.open("r+b") as handle:
                handle.seek(32 + 48)
                handle.write(live.astype("<f2").tobytes())
            data = ShardDataset.open([path], Path(scratch))
            batch = next(data.plan(np.array([0]), 1).batches(torch.device("cpu")))
            obs = batch.obs[0].numpy()
            self.assertEqual(obs.tobytes(), live.astype("<f2").astype("<f4").tobytes())
            self.assertNotEqual(obs[277], live[277])

    def test_actual_int8_packing(self):
        for h, b, size in [(384, 4, 1828124), (512, 6, 4017564), (640, 6, 6024732)]:
            config = ModelConfigV2(2, h, b, obs_dim=304)
            net = DealSuphxNetV2(config)
            self.assertTrue(net.obs_keep.bool().all())
            blob = v2_export.pack(net.state_dict(), config, "no_mercy", "int8")
            self.assertEqual(len(blob), size)
            self.assertEqual(inference_cost(h, b)["int8_bytes"], size)
            restored, meta, state = v2_export.read_weights(blob)
            self.assertEqual((restored, meta["version"], state["trunk.0.weight"].shape), (config, 3, (h, 304)))
