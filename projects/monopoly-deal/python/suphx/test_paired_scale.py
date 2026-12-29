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


class ProtocolTest(unittest.TestCase):
    def setUp(self):
        import argparse
        from . import export_weights, paired_scale
        from .model import DealSuphxNet, ModelConfig

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        live = self.root / "live.mdsw"
        model = DealSuphxNet(ModelConfig(2, hidden=16, num_blocks=1, act_hidden=8))
        live.write_bytes(export_weights.pack(model.state_dict(), model.config, "no_mercy", "int8"))
        shards = [write_synthetic(self.root / f"s{i}", games=12, first_game=12*i, obs_dim=304) for i in (1, 0)]
        parser = argparse.ArgumentParser()
        paired_scale.add_args(parser)
        self.args = parser.parse_args(["prepare", "--ruleset", "no_mercy", "--players", "2", "--search", "gen3",
                                       "--data-shards", *map(str, shards), "--games-target", "24", "--out",
                                       str(self.root / "run"), "--live", str(live)])

    def test_lock_and_split(self):
        from . import paired_scale as p

        plan = p.prepare(self.args)
        self.args.data_shards.reverse()
        self.assertEqual(p.prepare(self.args), plan)
        self.assertEqual(plan["h2h"], {"seed_start": 790000, "deals": 2048})
        small, large = [plan["commands"][k]["hyperparameters"] for k in p.ARMS]
        self.assertEqual({k for k in small if small[k] != large[k]}, {"hidden", "blocks", "out"})
        self.assertEqual(small["select_metric"], "composite")
        data = ShardDataset.open(self.args.data_shards, self.root)
        from .v2_train import _split_meta
        import argparse
        val = data.split(0.1, 0)[1]
        self.assertEqual(_split_meta(data, val, argparse.Namespace(**small))["val_games_sha256"],
                         plan["dataset"]["split"]["val_games_sha256"])
        self.args.search = "gen2"
        with self.assertRaisesRegex(ValueError, "already locked"):
            p.prepare(self.args)
        with self.args.data_shards[0].open("r+b") as shard:
            shard.seek(80)
            shard.write(b"ab")
        with self.assertRaisesRegex(ValueError, "differ"):
            p.validate_dataset(plan, self.args.data_shards, data)

    def test_boat_caps_and_export_parser(self):
        import argparse
        from . import paired_scale as p

        self.args.games_target = 60000
        plan = p.boat_plan(self.args)
        parser = argparse.ArgumentParser()
        p.fleet.add_args(parser)
        args = parser.parse_args(plan["command"][3:])
        command = p.fleet.export_command(args)
        self.assertIn("--v3 --engine gen3", command)
        self.assertIn("--opponents " + p.OPPONENTS, command)
        self.assertEqual((args.parallel, args.retries, args.ttl * args.shards), (2, 0, 36000))
        self.assertEqual([s["first_game"] for s in plan["shards"]], list(range(1000000, 1060000, 6000)))
        self.args.boat_parallel = 3
        with self.assertRaises(ValueError):
            p.boat_plan(self.args)
        self.args.boat_parallel = 2
        self.args.boat_ttl = 3601
        with self.assertRaises(ValueError):
            p.boat_plan(self.args)

    def test_resumed_export_cannot_buy_more_hours(self):
        from types import SimpleNamespace
        from .v2_fleet_export import Fleet, Refused

        worker = SimpleNamespace(args=SimpleNamespace(out=self.root, ttl=3600), live={}, say=lambda _: None)
        for _ in range(10):
            Fleet._reserve_budget(worker)
        with self.assertRaises(Refused):
            Fleet._reserve_budget(worker)

    def test_gpu_claim_and_release_on_failure_without_running_any_job(self):
        import subprocess
        from unittest.mock import Mock, patch
        from .scale_runner import gpu_chunk

        bid = Mock(stdout='{"bid":{"id":"gpu-1"}}', returncode=0)
        with patch("subprocess.run", side_effect=[bid, None, subprocess.CalledProcessError(75, "lane"), None]) as run:
            with self.assertRaises(subprocess.CalledProcessError):
                gpu_chunk(Path("fleet_queue.py"), "small", ["python", "train"])
            calls = [call.args[0] for call in run.call_args_list]
            self.assertIn("bid", calls[0])
            self.assertIn("claim", calls[1])
            self.assertEqual(calls[2][:2], ["lane", "run"])
            self.assertIn("20", calls[2])
            self.assertEqual(calls[3][-3:], ["release", "--id", "gpu-1"])
        with patch("subprocess.run", return_value=Mock(stdout="no", returncode=3)) as run:
            with self.assertRaises(SystemExit):
                gpu_chunk(Path("fleet_queue.py"), "small", ["python", "train"])
            run.assert_called_once()
