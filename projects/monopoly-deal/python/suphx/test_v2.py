"""Fast CPU tests of the v2 suite. From `projects/monopoly-deal`: `python -m unittest python.suphx.test_v2`."""

from __future__ import annotations

import argparse
import json
import struct
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
import torch
import torch.nn.functional as F

from . import cli, export_weights, v2_dataset, v2_export, v2_layout as v2, v2_train
from .model import MASKED, DealSuphxNet, ModelConfig
from .model import save_checkpoint as save_v1
from .v2_check import check_shards, compare, probe_batch
from .v2_dataset import ShardDataset, pack_record, write_shard, write_synthetic
from .v2_model import FUSION, DealSuphxNetV2, ModelConfigV2, load_checkpoint, save_checkpoint, warm_start

CPU = torch.device("cpu")
SMALL = {"hidden": 32, "num_blocks": 1, "act_hidden": 16}


class Case(unittest.TestCase):
    def setUp(self) -> None:
        torch.set_num_threads(2)
        torch.manual_seed(0)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)

    def args(self, *extra: str) -> argparse.Namespace:
        parser = argparse.ArgumentParser()
        v2_train.add_args(parser)
        return parser.parse_args([
            "--out", str(self.dir / "run"), "--device", "cpu", "--hidden", "32", "--blocks", "1", "--act-hidden", "16",
            "--batch-size", "128", *extra])


def random_fusion(model: DealSuphxNetV2) -> DealSuphxNetV2:
    with torch.no_grad():
        for name in FUSION:
            for parameter in getattr(model, name).parameters():
                parameter.normal_(std=0.3)
    return model.eval()


class DatasetTest(Case):
    def test_struct_sizes(self) -> None:
        self.assertEqual(v2.SHARD_HEADER.size, 32)
        self.assertEqual(v2.RECORD.itemsize, struct.calcsize("<IHHBbBBHHQQ4f"))
        self.assertEqual(v2.RECORD.itemsize, 48)
        self.assertEqual(v2.SEARCH.itemsize, struct.calcsize("<ffHH"))

    def _records(self, rng: np.random.Generator, games: int, players: int = 3) -> tuple:
        """Written with `struct` from the documented layout, not with the package's own writer."""
        blobs, truth = [], []
        for game in range(games):
            for turn in range(1, int(rng.integers(2, 6))):
                n = int(rng.integers(1, 9))
                row = {
                    "game": 1000 + game, "chosen": int(rng.integers(n)), "seat": int(rng.integers(players)),
                    "winner": int(rng.integers(-1, players)), "turn": turn, "flags": int(rng.integers(8)),
                    "belief": int(rng.integers(2**64, dtype=np.uint64)),
                    "mask": int(rng.integers(2**64, dtype=np.uint64)),
                    "root": np.array([*rng.dirichlet(np.ones(players)), 0.0], np.float32),
                    "obs": rng.normal(size=256).astype("<f2"), "acts": rng.normal(size=(n, 64)).astype("<f2"),
                    "codes": np.stack([rng.integers(k, size=n) for k in v2.CODE_LIMITS], 1).astype(np.uint8),
                    "q": rng.random(n).astype("<f4"), "se": rng.random(n).astype("<f4"),
                    "worlds": rng.integers(0, 3, n), "twin": rng.choice([7, 300, 65535, 0], n),
                    "prior": rng.dirichlet(np.ones(n)).astype("<f2"),
                }
                blob = struct.pack("<IHHBbBBHHQQ4f", row["game"], n, row["chosen"], row["seat"], row["winner"], 1, 2,
                                   turn, row["flags"], row["belief"], row["mask"], *row["root"])
                blob += row["obs"].tobytes() + row["acts"].tobytes() + row["codes"].tobytes()
                blob += b"".join(struct.pack("<ffHH", *item) for item in
                                 zip(row["q"], row["se"], row["worlds"], row["twin"]))
                blobs.append(blob + row["prior"].tobytes())
                truth.append(row)
        return blobs, truth

    def _shard(self, name: str, blobs: list, players: int = 3) -> Path:
        path = self.dir / name
        path.write_bytes(struct.pack("<5sBBBIIIIQ", b"MDSX2", 2, 1, players, 256, 64, 64, 0, len(blobs))
                         + b"".join(blobs))
        return path

    def test_round_trip_is_exact(self) -> None:
        rng = np.random.default_rng(1)
        (one, left), (two, right) = self._records(rng, 40), self._records(rng, 25)
        truth = left + right
        with mock.patch.object(v2_dataset, "_SCAN_BYTES", 5000), mock.patch.object(v2_dataset, "_BLOCK_ROWS", 16):
            data = ShardDataset.open([self._shard("a.mdsx2", one), self._shard("b.mdsx2", two)], self.dir)
            data.buffer_bytes = 60_000
            plan = data.plan(np.arange(len(data)), 13, seed=(3, 1, 0))
            self.assertGreater(len(plan.buffers), 2)
            batches = list(plan.batches(CPU))
        self.assertEqual((data.ruleset, data.num_players, len(data)), ("no_mercy", 3, len(truth)))
        self.assertEqual(len(batches), len(plan))
        seen = torch.cat([b.index for b in batches])
        self.assertEqual(sorted(seen.tolist()), list(range(len(truth))))
        self.assertNotEqual(seen.tolist(), sorted(seen.tolist()))
        for batch in batches:
            for i, at in enumerate(batch.index.tolist()):
                row, n = truth[at], len(truth[at]["q"])
                self.assertEqual(int(batch.act_mask[i].sum()), n)
                self.assertTrue(batch.act_mask[i, :n].all())
                for name, got in (("obs", batch.obs[i]), ("acts", batch.acts[i, :n]), ("codes", batch.codes[i, :n]),
                                  ("prior", batch.prior[i, :n]), ("worlds", batch.worlds[i, :n]),
                                  ("root", batch.root[i])):
                    want = row[name][:3] if name == "root" else row[name]
                    np.testing.assert_array_equal(got.numpy(), want)
                on = row["worlds"] > 0
                np.testing.assert_array_equal(batch.q[i, :n].numpy(), np.where(on, row["q"], 0))
                np.testing.assert_array_equal(batch.se[i, :n].numpy(), np.where(on, row["se"], 0))
                twin = row["twin"].tolist()
                self.assertEqual(batch.twin[i, :n].tolist(), [twin.index(t) for t in twin])
                self.assertEqual(sum(int(b) << k for k, b in enumerate(batch.belief[i])), row["belief"])
                self.assertEqual(sum(int(b) << k for k, b in enumerate(batch.belief_mask[i])), row["mask"])
                self.assertEqual(int(batch.chosen[i]), row["chosen"])
                self.assertEqual(bool(batch.explored[i]), bool(row["flags"] & 1))
                want = (row["winner"] - row["seat"]) % 3 if row["winner"] >= 0 else -1
                self.assertEqual(int(batch.winner[i]), want)

    def test_split_never_shares_a_game(self) -> None:
        a = write_synthetic(self.dir / "a.mdsx2", games=60, seed=1)
        b = write_synthetic(self.dir / "b.mdsx2", games=90, seed=2)
        data = ShardDataset.open([a, b], self.dir)
        train, val = data.split(0.2)
        self.assertEqual(len(train) + len(val), len(data))
        self.assertFalse(set(data.game[train]) & set(data.game[val]))
        self.assertGreater(len(val), 0)
        alone = ShardDataset.open([a], self.dir)
        held = set(alone.game[alone.split(0.2)[1]])
        self.assertLessEqual(held, set(data.game[val]))
        self.assertEqual(check_shards(data)["shared_games"], 0)

    def test_skip_resumes_the_same_batches(self) -> None:
        data = ShardDataset.open([write_synthetic(self.dir / "a.mdsx2")], self.dir)
        data.buffer_bytes = 700_000
        plan = data.plan(np.arange(len(data)), 100, seed=(0, 1, 2))
        every = [b.index.tolist() for b in plan.batches(CPU)]
        for skip in (0, 3, len(plan) - 1, len(plan)):
            self.assertEqual([b.index.tolist() for b in plan.batches(CPU, skip)], every[skip:])

    def test_bad_files_are_rejected(self) -> None:
        path = write_synthetic(self.dir / "a.mdsx2", games=5)
        raw = path.read_bytes()
        bad = {"cut": raw[:-10], "extra": raw + b"x", "magic": b"MDSX1" + raw[5:],
               "chosen": raw[:38] + b"\xff\xff" + raw[40:], "seat": raw[:40] + b"\x02" + raw[41:]}
        for name, data in bad.items():
            with self.subTest(name), self.assertRaises(ValueError):
                (self.dir / name).write_bytes(data)
                ShardDataset.open([self.dir / name], self.dir)
        code = bytearray(raw)
        code[32 + 48 + 512 + 128 * struct.unpack_from("<H", raw, 36)[0] + 1] = 11
        (self.dir / "code").write_bytes(code)
        with self.assertRaisesRegex(ValueError, "action code"):
            check_shards(ShardDataset.open([self.dir / "code"], self.dir))

    def test_zst(self) -> None:
        try:
            import zstandard
        except ImportError:
            self.skipTest("zstandard is not installed")
        path = write_synthetic(self.dir / "a.mdsx2", games=10)
        packed = self.dir / "b.mdsx2.zst"
        packed.write_bytes(zstandard.ZstdCompressor().compress(path.read_bytes()))
        for _ in range(2):
            data = ShardDataset.open([packed], self.dir / "cache")
        self.assertEqual(len(data), len(ShardDataset.open([path], self.dir)))
        self.assertEqual(len(list((self.dir / "cache").iterdir())), 1)


class ModelTest(Case):
    def test_shapes_for_every_table(self) -> None:
        for players in (2, 3, 4):
            model = random_fusion(DealSuphxNetV2(ModelConfigV2(players, **SMALL)))
            batch = probe_batch(players)
            out = model(batch.obs, batch.acts, batch.codes, batch.act_mask)
            self.assertEqual(tuple(out.logits.shape), (64, 12))
            self.assertEqual(tuple(out.belief_logits.shape), (64, 64))
            self.assertEqual(tuple(out.win_logits.shape), (64, players))
            self.assertTrue((out.logits[~batch.act_mask] == MASKED).all())
            self.assertTrue(torch.isfinite(out.logits).all())
        with self.assertRaises(ValueError):
            DealSuphxNetV2(ModelConfigV2(5))

    def test_targets_take_max_belief_and_mean_board(self) -> None:
        model = DealSuphxNetV2(ModelConfigV2(4, **SMALL))
        obs, belief = torch.rand(5, 256), torch.rand(5, 64)
        hits = torch.arange(16).expand(5, 16)
        b_t, p_t = model.targets(obs, belief, hits)
        for b in range(5):
            for a in range(16):
                slots = [s for s in range(3) if a >> s & 1]
                want_b, want_p = torch.zeros(16), torch.zeros(28)
                if slots:
                    want_b = torch.stack([belief[b, 16 * s:16 * (s + 1)] for s in slots]).amax(0)
                    want_p = torch.stack([obs[b, 94 + 28 * s:94 + 28 * (s + 1)] for s in slots]).mean(0)
                self.assertTrue(torch.equal(b_t[b, a], want_b))
                torch.testing.assert_close(p_t[b, a], want_p)

    def test_forward_follows_the_written_formula(self) -> None:
        model = random_fusion(DealSuphxNetV2(ModelConfigV2(3, **SMALL)))
        batch = probe_batch(3, size=4, actions=5)
        out = model(batch.obs, batch.acts, batch.codes, batch.act_mask)
        trunk = model.trunk(batch.obs)
        belief = torch.sigmoid(model.belief_head(trunk)) * model.opponent_slots
        q = model.state_proj(torch.cat([trunk, belief], -1))
        b_t, p_t = model.targets(batch.obs, belief, batch.codes[..., 0])
        for b in range(4):
            for a in range(int(batch.act_mask[b].sum())):
                _, cf, ct, bucket, flags = batch.codes[b, a].tolist()
                bits = torch.tensor([float(flags >> i & 1) for i in range(8)])
                k0 = (model.act_proj[0](batch.acts[b, a]) + model.target_proj(torch.cat([b_t[b, a], p_t[b, a]]))
                      + model.emb_color_from.weight[cf] + model.emb_color_to.weight[ct]
                      + model.emb_card_bucket.weight[bucket] + model.flags_proj(bits))
                k = model.act_proj[2](F.silu(k0))
                torch.testing.assert_close(out.logits[b, a], model.scorer(torch.cat([q[b], k, q[b] * k]))[0],
                                           atol=1e-5, rtol=1e-5)

    def _v1(self) -> tuple:
        old = DealSuphxNet(ModelConfig(2, **SMALL)).eval()
        path = self.dir / "v1.pt"
        save_v1(path, old, {"ruleset": "no_mercy"}, {})
        return old, path

    def test_warm_start_plays_like_v1(self) -> None:
        old, path = self._v1()
        exported = self.dir / "v1.mdsw"
        exported.write_bytes(export_weights.pack(old.state_dict(), old.config, "no_mercy", "fp32"))
        self.assertGreater(int(old.trunk[0].weight[:, 226:].count_nonzero()), 0)
        batch = probe_batch(2)
        seen = batch.obs.clone()
        seen[:, 226:] = 0
        want = old(seen, batch.acts, batch.act_mask)
        for source in (path, exported):
            model, meta = warm_start(source)
            model.eval()
            self.assertEqual(meta["ruleset"], "no_mercy")
            self.assertEqual(int(model.trunk[0].weight[:, 226:256].count_nonzero()), 0)
            self.assertTrue(torch.equal(model.trunk[0].weight[:, :226], old.trunk[0].weight[:, :226]))
            out = model(batch.obs, batch.acts, batch.codes, batch.act_mask)
            torch.testing.assert_close(out.logits, want.logits)
            torch.testing.assert_close(out.win_logits, old.win_logits(want.trunk))

    def test_warm_start_from_v2_keeps_new_weights(self) -> None:
        model = random_fusion(DealSuphxNetV2(ModelConfigV2(2, **SMALL)))
        model.trunk[0].weight.data.normal_()
        save_checkpoint(self.dir / "v2.pt", model, {"ruleset": "classic"}, {})
        again, _ = warm_start(self.dir / "v2.pt")
        for name, value in model.state_dict().items():
            self.assertTrue(torch.equal(value, again.state_dict()[name]), name)
        reduced, _ = warm_start(self.dir / "v2.pt", features=False, fusion=False)
        self.assertEqual(int(reduced.trunk[0].weight[:, 226:].count_nonzero()), 0)
        self.assertEqual(int(reduced.target_proj.weight.count_nonzero()), 0)


class LossTest(Case):
    def batch(self, rows: list, **head: dict) -> v2_dataset.BatchV2:
        """`rows` lists `(q, se, worlds, twin, prior)` per action for each decision."""
        blobs = []
        for i, actions in enumerate(rows):
            n = len(actions)
            search = np.array([a[:4] for a in actions], v2.SEARCH)
            blobs.append(pack_record(np.zeros(256), np.zeros((n, 64)), np.zeros((n, 5)), search,
                                     np.array([a[4] for a in actions]), game_id=i,
                                     **{k: values[i] for k, values in head.items()}))
        data = ShardDataset.open([write_shard(self.dir / "t.mdsx2", "classic", 2, blobs)], self.dir)
        return next(data.plan(np.arange(len(rows)), 99).batches(CPU))

    def test_shrinkage_and_twin_pooling(self) -> None:
        rows = [[(0.60, 0.00, 9, 5, 0.25), (0.50, 0.05, 9, 8, 0.25), (0.60, 0.00, 9, 5, 0.25), (0, 0, 0, 2, 0.25)],
                [(0.60, 0.01, 9, 1, 0.50), (0.00, 0.00, 0, 2, 0.50)]]
        batch = self.batch(rows, chosen=[1, 1])
        target = v2_train.policy_target(batch, self.args())
        self.assertEqual(target.soft.tolist(), [True, False])
        # A gap of -0.10 with SE 0.05 and s2 0.05^2 is halved.
        soft = torch.tensor([0.0, -0.05 / 0.02]).softmax(0)
        want = torch.tensor([0.95 * soft[0] + 0.05 * 0.5, 0.95 * soft[1] + 0.05 * 0.25, 0.0, 0.0])
        torch.testing.assert_close(target.pi[0], want / want.sum())
        self.assertEqual(target.pi[1].tolist(), [0.0, 1.0, 0.0, 0.0])
        floor = v2_train.policy_target(batch, self.args("--unsearched-floor", "1"))
        self.assertAlmostEqual(float(floor.pi[0, 3]), 0.05 * 0.25, places=6)

        logits = torch.tensor([[1.0, 0.5, 2.0, -1.0], [0.3, 0.1, MASKED, MASKED]], requires_grad=True)
        pooled = v2_train.pool_logits(logits, batch.twin, batch.act_mask)
        torch.testing.assert_close(pooled[0, 0], torch.logsumexp(torch.tensor([1.0, 2.0]), 0))
        self.assertEqual(float(pooled[0, 2]), MASKED)
        net = torch.stack([pooled[0, 0], pooled[0, 1], pooled[0, 3]]).log_softmax(0)
        pi = torch.stack([target.pi[0, 0], target.pi[0, 1]])
        kl = v2_train.policy_kl(target.pi, pooled)
        torch.testing.assert_close(kl[0], (pi * (pi.log() - net[:2])).sum())
        torch.testing.assert_close(kl[1], -logits[1, :2].log_softmax(0)[1])
        kl.sum().backward()
        grad = logits.grad[0]
        self.assertTrue(torch.isfinite(logits.grad).all())
        torch.testing.assert_close(grad[0] / grad[2], torch.tensor(float(np.exp(-1.0))))

        # Splitting a move into twins of equal total weight must not change the loss.
        single = torch.tensor([[float(torch.logsumexp(torch.tensor([1.0, 2.0]), 0)), 0.5, MASKED, -1.0]])
        merged = v2_train.pool_logits(single, torch.tensor([[0, 1, 0, 3]]), torch.tensor([[True, True, False, True]]))
        torch.testing.assert_close(v2_train.policy_kl(target.pi[:1], merged)[0], kl[0].detach())

    def test_policy_weights(self) -> None:
        rows = [[(0.6, 0.01, 9, 0, 0.5), (0.5, 0.01, 9, 1, 0.5)], [(0, 0, 0, 0, 0.5), (0, 0, 0, 1, 0.5)]]
        batch = self.batch(rows)
        out = v2_train.OutputV2(torch.tensor([[0.0, 1.0], [2.0, 0.0]]), torch.zeros(2, 64), torch.zeros(2, 2))
        self.assertAlmostEqual(float(v2_train.losses(out, batch, self.args())["policy"][1]), 1.25)
        total, weight = v2_train.losses(out, batch, self.args("--ablation", "value_only"))["policy"]
        torch.testing.assert_close(total, -out.logits.log_softmax(-1)[:, 0].sum())
        self.assertEqual(float(weight), 2.0)

    def test_value_loss_masks_the_winner(self) -> None:
        one = [(0, 0, 0, 0, 1.0)]
        root = [[0.7, 0.3, 0, 0], [0.7, 0.3, 0, 0], [0, 0, 0, 0], [0.7, 0.3, 0, 0], [0, 0, 0, 0]]
        batch = self.batch([one] * 5, seat=[1] * 5, winner=[0, 0, 0, -1, -1], flags=[0, 1, 0, 0, 0], root_value=root)
        logits = torch.randn(5, 2)
        logp = logits.log_softmax(-1)
        from_root = -(torch.tensor([0.7, 0.3]) * logp).sum(1)
        want = (0.6 * from_root[0] - 0.4 * logp[0, 1] + 0.6 * from_root[1] - 0.4 * logp[2, 1] + 0.6 * from_root[3])
        total, weight = v2_train.value_loss(logits, batch, 0.6)
        torch.testing.assert_close(total, want)
        self.assertAlmostEqual(float(weight), 1.0 + 0.6 + 0.4 + 0.6, places=6)

    def test_belief_loss_uses_the_mask(self) -> None:
        batch = self.batch([[(0, 0, 0, 0, 1.0)]], belief=[0b101], belief_mask=[0b011])
        logits = torch.randn(1, 64)
        out = v2_train.OutputV2(torch.zeros(1, 1), logits, torch.zeros(1, 2))
        total, weight = v2_train.losses(out, batch, self.args())["belief"]
        torch.testing.assert_close(total, F.softplus(-logits[0, 0]) + F.softplus(logits[0, 1]))
        self.assertEqual(float(weight), 2.0)


class TrainTest(Case):
    def data(self, games: int = 60) -> list:
        return ["--data", str(write_synthetic(self.dir / "d.mdsx2", games=games))]

    def test_two_stages(self) -> None:
        args = self.args(*self.data(), "--epochs", "2", "--stage2-policy-epochs", "2")
        self.assertEqual(v2_train.run(args), args.out / "best_ship.pt")
        value, first = load_checkpoint(args.out / "best_value.pt", CPU)
        ship, _ = load_checkpoint(args.out / "best_ship.pt", CPU)
        last, payload = load_checkpoint(args.out / "last.pt", CPU)
        self.assertEqual(payload["training"]["state"]["stage"], 2)
        for name in ("best_policy.pt", "best_joint.pt"):
            self.assertTrue((args.out / name).exists())
        changed = set()
        for name, before in value.state_dict().items():
            frozen = name.split(".")[0] in ("trunk", "value_head", "belief_head")
            for model in (ship, last):
                if frozen:
                    self.assertTrue(torch.equal(before, model.state_dict()[name]), name)
            if not torch.equal(before, last.state_dict()[name]):
                changed.add(name.split(".")[0])
        self.assertEqual(changed, {"state_proj", "act_proj", "scorer", *FUSION})
        rows = [line for line in (args.out / "train-v2.jsonl").read_text().splitlines() if '"stage1"' in line]
        self.assertEqual(len(rows), 5)
        self.assertEqual(first["metrics"]["val_brier"],
                         min(json.loads(line)["val_brier"] for line in rows))
        with self.assertRaisesRegex(ValueError, "--resume"):
            v2_train.run(args)

    def test_pause_and_resume_change_nothing(self) -> None:
        data = self.data()
        common = [*data, "--epochs", "2", "--stage2-policy-epochs", "1"]
        whole = self.args(*common, "--out", str(self.dir / "whole"))
        v2_train.run(whole)
        parts = self.args(*common, "--out", str(self.dir / "parts"), "--resume")

        def tired(trainer: v2_train.Trainer, needed: float = 0.0) -> bool:
            return trainer.steps >= 3

        with mock.patch.object(v2_train.Trainer, "_out_of_time", tired):
            for turns in range(1, 40):
                v2_train.run(parts)
                if '"done"' in (parts.out / "train-v2.jsonl").read_text():
                    break
        self.assertGreater(turns, 3)
        for name in ("last", "best_value", "best_ship"):
            a, b = (load_checkpoint(run.out / f"{name}.pt", CPU)[0].state_dict() for run in (whole, parts))
            for key, value in a.items():
                self.assertTrue(torch.equal(value, b[key]), f"{name} {key}")
        parts.tau = 0.5
        with self.assertRaisesRegex(ValueError, "tau"):
            v2_train.run(parts)

    def test_ablations_export_without_the_inputs_they_never_saw(self) -> None:
        data = self.data(20)
        for name, (_, features, fusion) in v2_train.ABLATIONS.items():
            with self.subTest(name):
                args = self.args(*data, "--epochs", "1", "--ablation", name, "--out", str(self.dir / name))
                v2_train.run(args)
                model, _ = load_checkpoint(args.out / "last.pt", CPU)
                self.assertEqual(bool(model.trunk[0].weight[:, 226:].count_nonzero()), features)
                self.assertEqual(bool(model.target_proj.weight.count_nonzero()), fusion)
                config, _, state = v2_export.read_weights(
                    v2_export.pack(model.state_dict(), model.config, "no_mercy", "fp32"))
                rust_view = DealSuphxNetV2(config)
                rust_view.load_state_dict(state)
                gaps = compare(rust_view, model)
                self.assertLess(max(gaps.values()), 1e-6)

    def test_it_learns(self) -> None:
        args = self.args(*self.data(150), "--epochs", "8", "--lr", "3e-3")
        v2_train.run(args)
        rows = [json.loads(line) for line in (args.out / "train-v2.jsonl").read_text().splitlines()]
        rows = [row for row in rows if row["kind"] == "stage1"]
        self.assertLess(rows[-1]["val_policy"], 0.8 * rows[0]["val_policy"])
        self.assertLess(min(row["val_brier"] for row in rows), 0.8 * rows[0]["val_brier"])


class ExportTest(Case):
    def test_header_size_and_error(self) -> None:
        model = random_fusion(DealSuphxNetV2(ModelConfigV2(2)))
        d, h, sizes = 192, 384, {}
        extra = 4 * (d * 44 + d + 11 * d + 11 * d + 32 * d + d * 8 + d)
        for quant, code in (("fp32", 0), ("fp16", 1), ("int8", 2)):
            data = v2_export.pack(model.state_dict(), model.config, "no_mercy", quant)
            old = export_weights.pack(model.state_dict(), model.config, "no_mercy", quant)
            self.assertEqual(struct.unpack_from("<5s4B3x6I", data), (b"MDSW2", 2, 1, 2, code, 256, 64, 64, h, 4, d))
            self.assertEqual(data[6:len(old)], old[6:])
            self.assertEqual(len(data), len(old) + extra)
            sizes[quant] = len(data)
            fusion = np.frombuffer(data[len(old):], "<f4")
            want = [model.state_dict()[n].numpy().ravel() for n, _ in v2_export.fusion_tensors(d)]
            np.testing.assert_array_equal(fusion, np.concatenate(want))
            config, meta, state = v2_export.read_weights(data)
            self.assertEqual((config.num_players, meta["ruleset"], meta["quant"]), (2, "no_mercy", quant))
            for name, value in model.state_dict().items():
                step = value.abs().amax(-1, keepdim=True) / 127 if value.dim() == 2 else torch.zeros(1)
                limit = {"fp32": 0.0, "fp16": 1e-3, "int8": float(step.max()) * 0.501}[quant]
                self.assertLessEqual(float((state[name] - value).abs().max()), limit, name)
            again = DealSuphxNetV2(config)
            again.load_state_dict(state)
            self.assertLess(max(compare(again, model).values()), {"fp32": 1e-7, "fp16": 1e-3, "int8": 2e-2}[quant])
            for broken in (data[:-1], data + b"\0", b"MDSW3" + data[5:]):
                with self.assertRaises(ValueError):
                    v2_export.read_weights(broken)
        linear = [(256, h), *[(h, h)] * 8, (h, h // 2), (h // 2, 64), (h + 64, d), (d, d), (64, d), (d, d),
                  (3 * d, d // 2), (d // 2, 1), (h, h // 2), (h // 2, 2)]
        norms = 2 * 4 * (h * 6 + 3 * d)
        self.assertEqual(sizes["int8"], 36 + sum(a * b + 8 * b for a, b in linear) + norms + extra)
        self.assertEqual(sizes["fp32"], 36 + sum(4 * (a * b + b) for a, b in linear) + norms + extra)
        self.assertAlmostEqual(sizes["int8"] / 1e6, 1.75, delta=0.15)

    def test_cli(self) -> None:
        out = self.dir / "cli"
        self.assertEqual(cli.main(["train-v2", "--smoke", "--out", str(out), "--device", "cpu"]), 0)
        weights = str(self.dir / "net.mdsw2")
        self.assertEqual(cli.main(["export-v2", str(out / "best_ship.pt"), weights]), 0)
        self.assertEqual(cli.main(["check-v2", "--data", str(out / "synthetic.mdsx2"), "--weights", weights,
                                   "--checkpoint", str(out / "best_ship.pt")]), 0)


if __name__ == "__main__":
    unittest.main()
