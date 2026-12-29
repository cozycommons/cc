"""CPU regressions for Gen 3 targets, validation, checkpoint selection and distillation."""

from __future__ import annotations

import argparse
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
import torch

from . import v2_layout as v2
from . import v2_train
from .v2_dataset import ShardDataset, pack_record, write_shard, write_synthetic
from .v2_model import DealSuphxNetV2, ModelConfigV2, load_checkpoint, save_checkpoint

CPU = torch.device("cpu")


def record(game, turn, winner=0, explored=False, seat=0, root=()):
    return pack_record(
        np.zeros(v2.OBS_DIM_V3), np.zeros((2, 64)), np.zeros((2, 5)), np.zeros(2, v2.SEARCH), np.full(2, 0.5),
        game_id=game, turn=turn, seat=seat, winner=winner, flags=v2.EXPLORED if explored else 0,
        root_value=[*root, *([0.0] * (4 - len(root)))])


class Pre60KTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        torch.manual_seed(17)

    def shard(self, name, records, players=2):
        return write_shard(self.dir / name, "no_mercy", players, records, obs_dim=v2.OBS_DIM_V3)

    def args(self, path, *extra):
        parser = argparse.ArgumentParser()
        v2_train.add_args(parser)
        return parser.parse_args([
            "--data", str(path), "--out", str(self.dir / "run"), "--device", "cpu",
            "--hidden", "32", "--blocks", "1", "--act-hidden", "16", "--epochs", "0", *extra])

    def test_intervals_rotate_and_never_use_spoiled_winner(self):
        for players in (2, 4):
            with self.subTest(players=players):
                seats = np.arange(12) % players
                roots = np.random.default_rng(23).dirichlet(np.ones(players), size=len(seats))
                boundaries = (1, 5, 6, 9)
                for winner in (0, players - 1, -1):
                    records = [record(7, t, winner, t in boundaries, seats[t], np.roll(roots[t], -seats[t]))
                               for t in range(len(seats))]
                    path = self.shard("intervals.mdsx3", records, players)
                    data = ShardDataset.open([path], self.dir, td_lambda=0.75)
                    valid = [t not in boundaries and (t < 9 or winner >= 0) for t in range(len(seats))]
                    np.testing.assert_array_equal(data.td_valid, valid)
                    for start, stop in ((0, 1), (2, 5), (7, 9), (10, 12)):
                        if stop == 12 and winner < 0:
                            continue
                        target = roots[stop] if stop < 12 else np.eye(players)[winner]
                        for t in reversed(range(start, stop)):
                            if t < stop - 1:
                                target = 0.25 * roots[t + 1] + 0.75 * target
                            np.testing.assert_allclose(data.td_target[t], np.roll(target, -seats[t]), atol=3e-4)
                    if winner == 0:
                        reference = data.td_target[:10].copy()
                        cut = ShardDataset.open([path], self.dir, max_samples=4, td_lambda=0.75)
                        np.testing.assert_array_equal(cut.td_target, reference[:4])
                    else:
                        np.testing.assert_array_equal(data.td_target[:10], reference)

    def test_missing_boundary_root_stays_in_its_own_interval(self):
        path = self.shard("missing.mdsx3", [
            record(1, 0, explored=True, root=(1, 0)), record(1, 1), record(1, 2, root=(0.25, 0.75)),
            record(1, 3), record(1, 4, explored=True), record(1, 5), record(1, 6, explored=True),
            record(2, 0, winner=-1), record(3, 0, winner=1)])
        data = ShardDataset.open([path], self.dir, td_lambda=0.5)
        np.testing.assert_array_equal(np.flatnonzero(data.td_valid), [1, 8])
        np.testing.assert_array_equal(data.td_target[[1, 8]], [[0.25, 0.75], [0, 1]])

    def test_lambda_one_keeps_exact_outcome_loss_without_td_storage(self):
        path = self.shard("one.mdsx3", [record(1, t, explored=t in (1, 3)) for t in range(5)])
        data = ShardDataset.open([path], self.dir, td_lambda=1.0)
        batch = next(data.plan(np.arange(5), 5).batches(CPU))
        for source in (data, batch):
            self.assertIsNone(source.td_target)
            self.assertIsNone(source.td_valid)
        logits = torch.randn(5, 2)
        loss, weight = v2_train.value_loss(logits, batch, root_weight=0.0)
        self.assertTrue(torch.equal(loss, -logits.log_softmax(-1)[4, 0]))
        self.assertEqual(weight.item(), 1)

    def test_duplicate_game_ids_rejected_across_shards_only(self):
        a = self.shard("a.mdsx3", [record(1, 0), record(1, 1), record(9, 0)])
        b = self.shard("b.mdsx3", [record(2, 0), record(9, 1)])
        c = self.shard("c.mdsx3", [record(2, 0), record(2, 1)])
        self.assertEqual(len(ShardDataset.open([a, c], self.dir)), 5)
        for other, game in ((a, 1), (b, 9)):
            with self.assertRaisesRegex(ValueError, f"more than one shard.*{game}.*a.mdsx3.*{other.name}"):
                ShardDataset.open([a, other], self.dir)

    def test_validation_populations_and_empty_subsets(self):
        path = self.shard("validation.mdsx3", [
            record(0, 0), record(0, 1), record(1, 0, 1), record(1, 1, 1, True),
            record(1, 2, 1), record(2, 0, -1)])
        data = ShardDataset.open([path], self.dir)
        args = self.args(path, "--batch-size", "2")
        model = v2_train._build(args, data)
        with torch.no_grad():
            model.value_head[-1].weight.zero_()
            model.value_head[-1].bias.copy_(torch.tensor([3.0, 1.0]).log())
        row = v2_train.validate(model, data, np.arange(len(data)), args, CPU)
        self.assertEqual((row["val_clean_rows"], row["val_fully_clean_rows"]), (3, 2))
        self.assertAlmostEqual(row["val_brier"], (0.25**2 + 0.75**2) / 2)
        self.assertAlmostEqual(row["val_brier_clean"], (2 * 0.25**2 + 0.75**2) / 3)
        self.assertAlmostEqual(row["val_brier_fully_clean"], 0.25**2)
        self.assertAlmostEqual(row["val_ece_clean"], 0.75 - 2 / 3, places=6)
        tail = v2_train.validate(model, data, np.array([4]), args, CPU)
        self.assertEqual(tail["val_fully_clean_rows"], 0)
        self.assertIsNone(tail["val_brier_fully_clean"])
        empty = v2_train.validate(model, data, np.array([2, 3, 5]), args, CPU)
        self.assertEqual(empty["val_clean_rows"], 0)
        self.assertIsNone(empty["val_brier_clean"])
        self.assertIsNone(empty["val_ece_clean"])

    def test_value_and_ship_selection(self):
        path = write_synthetic(self.dir / "select.mdsx3", games=8, obs_dim=v2.OBS_DIM_V3)

        def scores(policy, total, mixed, clean):
            return {"val_policy": policy, "val_total": total, "val_brier": mixed, "val_brier_clean": clean,
                    "val_clean_rows": 10 if clean is not None else 0}

        for name, policy, clean, expected in (
            ("policy_tie", 0.5, 0.1, "best_stage1_joint"),
            ("value_worse", 0.4, 0.21, "best_stage1_joint"),
            ("policy_wins", 0.4, 0.2, "best_stage2_policy"),
        ):
            with self.subTest(name=name):
                args = self.args(path, "--out", str(self.dir / name), "--epochs", "1", "--evals-per-epoch", "1",
                                 "--stage2-policy-epochs", "1", "--mask-spoiled-outcomes")
                rows = [scores(0.5, 1, 0.1, 0.2), scores(0.6, 2, 0.2, 0.1),
                        scores(policy, 1, 0.2, clean), scores(0.7, 2, 0.2, clean)]
                with mock.patch.object(v2_train, "validate", side_effect=rows):
                    ship = v2_train.run(args)
                value = load_checkpoint(args.out / "best_value.pt", CPU)[1]
                self.assertEqual(value["metrics"]["val_brier_clean"], 0.1)
                self.assertEqual(ship.read_bytes(), (args.out / f"{expected}.pt").read_bytes())
                self.assertEqual((args.out / "best_stage1_joint.pt").read_bytes(), (args.out / "best_joint.pt").read_bytes())
                done = json.loads((args.out / "train-v2.jsonl").read_text().splitlines()[-1])
                self.assertEqual(done["ship_source"], f"{expected}.pt")

    def test_mixed_selection_when_unmasked_or_no_clean_rows(self):
        path = write_synthetic(self.dir / "mixed.mdsx3", games=8, obs_dim=v2.OBS_DIM_V3)
        for flag, clean in (("--no-mask-spoiled-outcomes", [0.1, 0.2]), ("--mask-spoiled-outcomes", [None, None])):
            args = self.args(path, "--out", str(self.dir / flag), "--epochs", "1", "--evals-per-epoch", "1", flag)
            rows = [dict(val_policy=0.5, val_total=1, val_brier=b, val_brier_clean=c, val_clean_rows=int(c is not None))
                    for b, c in zip([0.2, 0.1], clean)]
            with mock.patch.object(v2_train, "validate", side_effect=rows):
                v2_train.run(args)
            self.assertEqual(load_checkpoint(args.out / "best_value.pt", CPU)[1]["metrics"]["val_brier"], 0.1)

    def test_split_metadata_and_validation_log(self):
        path = self.shard("teacher.mdsx3", [record(g, t, g % 2) for g in reversed(range(50)) for t in (0, 1)])
        args = self.args(path, "--split-seed", "9", "--val-fraction", "0.4")
        checkpoint = v2_train.run(args)
        row = json.loads((args.out / "train-v2.jsonl").read_text().splitlines()[0])
        for key in ("val_brier", "val_brier_clean", "val_brier_fully_clean", "val_ece_clean",
                    "val_clean_rows", "val_fully_clean_rows"):
            self.assertIn(key, row)
        data = ShardDataset.open([path], self.dir)
        ids = sorted(set(data.game[data.split(0.4, 9)[1]].tolist()))
        digest = hashlib.sha256(b"".join(g.to_bytes(4, "little") for g in ids)).hexdigest()
        split = {"split_seed": 9, "val_fraction": 0.4, "val_games_sha256": digest}
        for name in ("last.pt", "best_value.pt", "best_joint.pt"):
            meta = load_checkpoint(args.out / name, CPU)[1]["meta"]
            self.assertEqual({key: meta[key] for key in split}, split)
        teacher = v2_train.load_teacher(checkpoint, data, CPU, student_split=split)
        self.assertFalse(teacher.training or any(p.requires_grad for p in teacher.parameters()))
        for key, value in (("split_seed", 7), ("val_fraction", 0.5), ("val_games_sha256", "0" * 64)):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, key):
                v2_train.load_teacher(checkpoint, data, CPU, student_split={**split, key: value})
        student = self.args(path, "--teacher-ckpt", str(checkpoint), "--out", str(self.dir / "student"))
        with self.assertRaisesRegex(ValueError, "--allow-mismatched-teacher-split"):
            v2_train.run(student)
        with self.assertWarnsRegex(UserWarning, "split mismatch"):
            v2_train.run(self.args(path, "--teacher-ckpt", str(checkpoint), "--out", str(self.dir / "override"),
                                   "--allow-mismatched-teacher-split"))

    def test_legacy_and_partial_teacher_metadata(self):
        data = ShardDataset.open([self.shard("legacy.mdsx3", [record(1, 0), record(2, 0)])], self.dir)
        teacher = DealSuphxNetV2(ModelConfigV2(2, 32, 1, 16, obs_dim=v2.OBS_DIM_V3))
        path = self.dir / "legacy.pt"
        split = {"split_seed": 9, "val_fraction": 0.4, "val_games_sha256": "a" * 64}
        save_checkpoint(path, teacher, {"ruleset": "no_mercy"}, {})
        with self.assertWarnsRegex(UserWarning, "legacy teacher"):
            frozen = v2_train.load_teacher(path, data, CPU, student_split=split)
        self.assertFalse(frozen.training)
        save_checkpoint(path, teacher, {"split_seed": 8}, {})
        with self.assertRaisesRegex(ValueError, "split_seed"):
            v2_train.load_teacher(path, data, CPU, student_split=split)
