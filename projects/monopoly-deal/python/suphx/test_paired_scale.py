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

    def test_live_reference_size(self):
        from . import export_weights
        from .model import DealSuphxNet, ModelConfig
        live = DealSuphxNet(ModelConfig(2, hidden=384, num_blocks=4, act_hidden=192))
        self.assertEqual(len(export_weights.pack(live.state_dict(), live.config, "no_mercy", "int8")), 1726748)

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

        admit = patch("urllib.request.urlopen")
        response = admit.start()
        self.addCleanup(admit.stop)
        response.return_value.__enter__.return_value.read.return_value = b'{"admit":true}'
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

    def test_int8_scorecard_csv_pairing_and_shelf(self):
        import contextlib
        import io
        import json
        from types import SimpleNamespace
        from . import cli, paired_scale as p, scale_verdict as verdict

        out = self.args.out
        plan = p.prepare(self.args)
        for arm in p.ARMS:
            config = ModelConfigV2(2, plan["arms"][arm]["hidden"], plan["arms"][arm]["blocks"], obs_dim=304)
            net = DealSuphxNetV2(config)
            (out / f"{arm}.mdsw3").write_bytes(v2_export.pack(net.state_dict(), config, "no_mercy", "int8"))
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(cli.main(plan["commands"]["scorecard"][3:]), 0)
        scorecard = out / "scorecard.json"
        scores = json.loads(scorecard.read_text())
        timings = {"protocol_sha256": plan["sha256"],
                   "weights_sha256": {k: v["sha256"] for k, v in scores["weights"].items()},
                   "browser_p95_ms": {"live": 10, "small": 9, "large": 10}}
        timing = out / "timing.json"
        timing.write_text(json.dumps(timings))
        h2h = out / "h2h.json"
        for match in ("vs_live", "direct"):
            cmd = plan["commands"][match]
            engines = [cmd[i+1] for i, arg in enumerate(cmd) if arg == "--champ"]
            with Path(cmd[-1]).open("w") as handle:
                handle.write("seed,engine,edge\n")
                for seed in reversed(verdict.seeds(plan)):
                    for i, engine in enumerate(engines):
                        period = 8 if match == "direct" else (8, 4, 16)[i]
                        handle.write(f"{seed},{engine},{0.5 if seed % period == 0 else 0}\n")
        protocol = out / "protocol.json"
        verdict.collect(SimpleNamespace(protocol=protocol, timing=timing, out=h2h))
        args = SimpleNamespace(protocol=protocol, scorecard=scorecard, h2h=h2h, out=out / "rehearsal")
        record = verdict.evaluate(args)
        self.assertEqual(record["verdict"], "SHELVE")
        self.assertEqual(record["effects"]["small"]["mean_pp"], 6.25)
        self.assertEqual(record["effects"]["small_at_fixed_search"]["mean_pp"], 3.125)
        self.assertEqual(record["effects"]["parameter_scale"]["mean_pp"], 6.25)
        self.assertEqual(record["effects"]["direct"]["mean_pp"], 6.25)
        self.assertEqual(record["effects"]["small"]["z"], 2.2414)
        self.assertTrue((args.out / "report.md").is_file())
        self.assertEqual(p.read_lock(args.out / "shelf_record.json")["verdict"], "SHELVE")

        # A synthetic full-size summary exercises the same evaluator without generating 60K games.
        plan.pop("sha256")
        plan["dataset"]["games"] = 60000
        plan["dataset"]["split"]["train_games"] = 60000 - plan["dataset"]["split"]["val_games"]
        args.protocol = out / "full.json"
        full = p.lock(args.protocol, plan)
        evidence = p.read_lock(h2h)
        evidence.pop("sha256")
        scores["protocol_sha256"] = evidence["protocol_sha256"] = full["sha256"]
        args.scorecard, args.h2h, args.out = out / "full-scores.json", out / "full-h2h.json", out / "win"
        args.scorecard.write_text(json.dumps(scores))
        args.h2h.write_text(json.dumps(evidence))
        record = verdict.evaluate(args)
        self.assertEqual((record["verdict"], record["winner"]), ("SHIP", "large"))
        self.assertEqual(p.read_lock(args.out / "shelf_record.json")["arms"]["small"]["verdict"], "SHELVE")
        for k in p.ARMS:
            evidence["browser_p95_ms"][k] = 12
        args.h2h.write_text(json.dumps(evidence))
        args.out = out / "slow"
        self.assertEqual(verdict.evaluate(args)["verdict"], "SHELVE")
        evidence["weights_sha256"]["large"] = "wrong"
        with self.assertRaisesRegex(ValueError, "weights"):
            verdict.adjudicate(full, scores, evidence, record["weights"])
        evidence["deals"][0] = evidence["deals"][1]
        with self.assertRaisesRegex(ValueError, "exactly once"):
            verdict.paired_rows(full, evidence)

    def test_zero_and_adjusted_interval(self):
        from .scale_verdict import interval
        self.assertEqual(interval([0.0]*2048, 2.2414)["lower_pp"], 0)
        values = [0.5]*1070 + [-0.5]*978
        self.assertLess(interval(values, 2.2414)["lower_pp"], 0)
        self.assertGreater(interval(values, 1.96)["lower_pp"], 0)

    def test_opt_in_selects_best_ship_without_stage_two(self):
        import contextlib
        import io
        import json
        from . import cli
        from .v2_model import load_checkpoint

        out = self.root / "selection"
        with contextlib.redirect_stdout(io.StringIO()):
            cli.main(["train-v2", "--select-metric", "composite", "--epochs", "0", "--device", "cpu",
                      "--hidden", "16", "--blocks", "1", "--act-hidden", "8", "--out", str(out),
                      "--data", *map(str, self.args.data_shards)])
        chosen = out / "best_ship.pt"
        self.assertEqual(chosen.read_bytes(), (out / "best_composite.pt").read_bytes())
        metrics = load_checkpoint(chosen, torch.device("cpu"))[1]["metrics"]
        self.assertGreaterEqual(metrics["val_logit_margin"], 0)
        self.assertIn(metrics["val_policy_temperature"], (0.5, 1.0, 2.0, 4.0, 8.0))
        last = json.loads((out / "train-v2.jsonl").read_text().splitlines()[-1])
        self.assertEqual(last["best_ship"], metrics["val_composite"])

    def test_changed_shape_or_arguments_never_reach_training(self):
        from unittest.mock import patch
        from . import cli, paired_scale as p

        protocol = p.prepare(self.args)
        with patch("python.suphx.v2_train.Trainer") as trainer:
            for arm in p.ARMS:
                command = protocol["commands"][arm]["train"][3:]
                with self.assertRaisesRegex(ValueError, "settings differ"):
                    cli.main([*command, "--device", "cpu", "--epochs", "0"])
            trainer.assert_not_called()
