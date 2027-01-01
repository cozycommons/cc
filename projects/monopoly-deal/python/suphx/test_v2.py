"""Fast CPU tests of the v2 suite. From `projects/monopoly-deal`: `python -m unittest python.suphx.test_v2`."""

from __future__ import annotations

import argparse
import contextlib
import ctypes
import dataclasses
import http.server
import io
import itertools
import json
import os
import re
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import time
import tracemalloc
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import numpy as np
import torch
import torch.nn.functional as F

from . import cli, export_weights, v2_dataset, v2_export, v2_scorecard, v2_train
from . import v2_fleet_export as fleet
from . import v2_layout as v2
from .model import MASKED, DealSuphxNet, ModelConfig
from .model import save_checkpoint as save_v1
from .v2_check import check_shards, compare, probe_batch
from .v2_dataset import ShardDataset, pack_record, write_shard, write_synthetic
from .v2_model import (
    AUX,
    FUSION,
    DealSuphxNetV2,
    ModelConfigV2,
    load_checkpoint,
    load_state_compat,
    save_checkpoint,
    warm_start,
)

CPU = torch.device("cpu")
SMALL = {"hidden": 32, "num_blocks": 1, "act_hidden": 16}
PROJECT = Path(__file__).resolve().parents[2]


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

    def _records(self, rng: np.random.Generator, games: int, players: int = 3, first_game: int = 1000) -> tuple:
        """Written with `struct` from the documented layout, not with the package's own writer."""
        blobs, truth = [], []
        for game in range(games):
            for turn in range(1, int(rng.integers(2, 6))):
                n = int(rng.integers(1, 9))
                row = {
                    "game": first_game + game, "chosen": int(rng.integers(n)), "seat": int(rng.integers(players)),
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
        (one, left), (two, right) = self._records(rng, 40, first_game=1000), self._records(rng, 25, first_game=1040)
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
        a = write_synthetic(self.dir / "a.mdsx2", games=60, seed=1, first_game=0)
        b = write_synthetic(self.dir / "b.mdsx2", games=90, seed=2, first_game=60)
        data = ShardDataset.open([a, b], self.dir)
        train, val = data.split(0.2)
        self.assertEqual(len(train) + len(val), len(data))
        self.assertFalse(set(data.game[train]) & set(data.game[val]))
        self.assertGreater(len(val), 0)
        alone = ShardDataset.open([a], self.dir)
        held = set(alone.game[alone.split(0.2)[1]])
        self.assertLessEqual(held, set(data.game[val]))

    def test_check_refuses_a_game_in_two_shards(self) -> None:
        def shard(name: str, ids: range) -> Path:
            blob = [pack_record(np.zeros(256), np.zeros((1, 64)), np.zeros((1, 5)), np.zeros(1, v2.SEARCH), np.ones(1),
                                game_id=i) for i in ids for _ in range(2)]
            return write_shard(self.dir / name, "no_mercy", 2, blob)

        a, b, c = shard("a.mdsx2", range(5)), shard("b.mdsx2", range(5, 9)), shard("c.mdsx2", range(8, 12))
        self.assertEqual(check_shards(ShardDataset.open([a, b], self.dir))["games"], 9)
        for paths, message in (([a, b, c], r"^1 game ids .* such as 8, in b\.mdsx2, c\.mdsx2\."),
                               ([a, b, a], r"^5 game ids .* such as 0, in a\.mdsx2, a\.mdsx2\.")):
            with self.subTest(message), self.assertRaisesRegex(ValueError, message):
                cli.main(["check-v2", "--data", *map(str, paths)])

    def test_an_unfinished_shard_is_rejected(self) -> None:
        good = write_synthetic(self.dir / "a.mdsx2", games=5)
        raw = good.read_bytes()
        cut, empty = self.dir / "cut.mdsx2", self.dir / "empty.mdsx2"
        cut.write_bytes(raw[:24] + bytes(8) + raw[32:])
        empty.write_bytes(raw[:24] + bytes(8))
        with self.assertRaisesRegex(ValueError, "cut.mdsx2 is unfinished"):
            ShardDataset.open([good, cut], self.dir)
        self.assertEqual(len(ShardDataset.open([good, empty], self.dir).shards), 1)

    def test_a_searched_q_must_be_a_win_chance(self) -> None:
        def check(q: float, worlds: int) -> None:
            search = np.array([(q, 0.1, worlds, 0), (0.5, 0.1, 9, 1)], v2.SEARCH)
            blobs = [pack_record(np.zeros(256), np.zeros((2, 64)), np.zeros((2, 5)), search, np.full(2, 0.5), game_id=i)
                     for i in range(2)]
            check_shards(ShardDataset.open([write_shard(self.dir / "q.mdsx2", "classic", 2, blobs)], self.dir))

        for q in (7.0, 2.5, 2.06, -1.06, -1.5, np.nan, np.inf):
            message = "not a win chance" if np.isfinite(q) else "not a usable number"
            with self.subTest(q), self.assertRaisesRegex(ValueError, message):
                check(q, 9)
        for q, worlds in ((1.2, 9), (2.0, 9), (-1.0, 9), (7.0, 0)):
            with self.subTest(q, worlds=worlds):
                check(q, worlds)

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

    def test_processes_share_the_cache_safely(self) -> None:
        packed, cache, written = self.dir / "b.mdsx2.zst", self.dir / "cache", []
        packed.write_bytes(b"packed")

        def unpack(_: object, handle: object, *__: object) -> None:
            written.append(Path(handle.name).name)
            if os.getpid() == 1:
                with mock.patch.object(os, "getpid", return_value=2):
                    v2_dataset.plain_shard(packed, cache)
            handle.write(b"unpacked")

        with mock.patch.dict(sys.modules, zstandard=mock.MagicMock()), \
                mock.patch.object(v2_dataset.shutil, "copyfileobj", unpack), \
                mock.patch.object(os, "getpid", return_value=1):
            out = v2_dataset.plain_shard(packed, cache)
        self.assertEqual(written, [f"{out.name}.{pid}.partial" for pid in (1, 2)])
        self.assertEqual((out.read_bytes(), list(cache.iterdir())), (b"unpacked", [out]))

        out.unlink()
        with mock.patch.dict(sys.modules, zstandard=mock.MagicMock()), \
                mock.patch.object(v2_dataset.shutil, "copyfileobj", side_effect=v2_train.Stopped), \
                self.assertRaises(v2_train.Stopped):
            v2_dataset.plain_shard(packed, cache)
        self.assertEqual(list(cache.iterdir()), [])

    def test_streaming_many_shards_stays_within_the_buffers(self) -> None:
        paths = [write_synthetic(self.dir / f"{i}.mdsx2", games=250, seed=i, first_game=i * 250) for i in range(4)]
        total = sum(p.stat().st_size for p in paths)
        buffer = 2 << 20
        self.assertGreater(total, 8 * buffer)
        with mock.patch.object(v2_dataset, "_SCAN_BYTES", 1 << 18), \
                mock.patch.object(v2_dataset, "_PARSE_BYTES", 1 << 18):
            tracemalloc.start()
            self.addCleanup(tracemalloc.stop)
            data = ShardDataset.open(paths, self.dir)
            self.assertLess(tracemalloc.get_traced_memory()[1], 2 << 20)
            index = sum(a.nbytes for a in (
                data.starts, data.game, data.num_actions, data.flags, data.relative_winner,
                data.spoiled_outcome, data.aux_turns_left, data.aux_set_swing, data.aux_set_swing_mask))
            self.assertEqual(index, 27 * len(data))
            data.buffer_bytes = buffer
            plan = data.plan(np.arange(len(data)), 64, seed=(1,))
            tracemalloc.reset_peak()
            seen = sum(len(batch.index) for batch in plan.batches(CPU))
            peak = tracemalloc.get_traced_memory()[1]
        self.assertEqual(seen, len(data))
        self.assertLess(peak, 2 * buffer + (2 << 20))

    def test_a_stop_ends_loading_early(self) -> None:
        data = ShardDataset.open([write_synthetic(self.dir / "a.mdsx2")], self.dir)
        rows = np.arange(len(data))
        self.assertIsNone(data.load(rows, lambda: True))
        self.assertEqual(list(data.plan(rows, 100).batches(CPU, stopping=lambda: True)), [])

    def test_spoiled_outcome_and_aux_targets(self) -> None:
        def rec(game: int, turn: int, seat: int, my_sets: int, opp_sets: int, flags: int = 0) -> bytes:
            return pack_record(
                np.zeros(256), np.zeros((2, 64)), np.zeros((2, 5)), np.zeros(2, v2.SEARCH), np.full(2, 0.5),
                game_id=game, chosen=0, seat=seat, winner=0, my_sets=my_sets, max_opp_sets=opp_sets, turn=turn,
                flags=flags, root_value=[0.5, 0.5, 0, 0])

        # Game 10: explored on turn 3 (and a second ply on turn 3 after it, plus turns 4-5 clean tail).
        # Game 20: clean game (0 explored moves); seat 1 only acts once -> swing masked for seat 1.
        # Game 30: two explored moves (turns 2 and 4) -> turns 1..4 spoiled, turn 5 clean; large turn gap clamped to 2.0.
        blobs = [
            rec(10, 1, 0, 0, 0, 0),
            rec(10, 2, 1, 0, 1, 0),
            rec(10, 3, 0, 1, 1, v2.EXPLORED),
            rec(10, 3, 1, 1, 2, 0),
            rec(10, 4, 0, 2, 1, 0),
            rec(10, 5, 1, 2, 2, 0),
            rec(20, 1, 0, 0, 2, 0),
            rec(20, 2, 1, 2, 0, 0),
            rec(20, 4, 0, 3, 0, 0),
            rec(30, 1, 0, 0, 0, 0),
            rec(30, 2, 1, 0, 0, v2.EXPLORED),
            rec(30, 3, 0, 1, 0, 0),
            rec(30, 4, 1, 0, 1, v2.EXPLORED),
            rec(30, 80, 0, 2, 0, 0),
        ]
        data = ShardDataset.open([write_shard(self.dir / "tail.mdsx2", "no_mercy", 2, blobs)], self.dir)
        self.assertEqual(data.spoiled_outcome.tolist(), [
            True, True, True, False, False, False,
            False, False, False,
            True, True, True, True, False,
        ])
        want_turns = [
            4 / 30, 3 / 30, 2 / 30, 2 / 30, 1 / 30, 0.0,
            3 / 30, 2 / 30, 0.0,
            2.0, 2.0, 2.0, 2.0, 0.0,
        ]
        np.testing.assert_allclose(data.aux_turns_left, want_turns, atol=1e-6)
        self.assertEqual(data.aux_set_swing_mask.tolist(), [
            False, False, False, True, False, False,
            True, False, False,
            False, False, False, False, False,
        ])
        want_swing = [
            0.0, 0.0, 0.0, 1 / 3, 0.0, 0.0,
            1.0, 0.0, 0.0,
            0.0, 0.0, 0.0, 0.0, 0.0,
        ]
        np.testing.assert_allclose(data.aux_set_swing, want_swing, atol=1e-6)

        batch = next(data.plan(np.arange(len(data)), 99).batches(CPU))
        self.assertEqual(batch.spoiled_outcome.tolist(), data.spoiled_outcome.tolist())
        np.testing.assert_allclose(batch.aux_turns_left.numpy(), data.aux_turns_left, atol=1e-6)
        np.testing.assert_allclose(batch.aux_set_swing.numpy(), data.aux_set_swing, atol=1e-6)
        self.assertEqual(batch.aux_set_swing_mask.tolist(), data.aux_set_swing_mask.tolist())

    def test_max_samples_mid_game_reads_tail_metadata(self) -> None:
        def rec(game: int, turn: int, seat: int, my_sets: int, opp_sets: int, flags: int = 0) -> bytes:
            return pack_record(
                np.zeros(256), np.zeros((2, 64)), np.zeros((2, 5)), np.zeros(2, v2.SEARCH), np.full(2, 0.5),
                game_id=game, chosen=0, seat=seat, winner=0, my_sets=my_sets, max_opp_sets=opp_sets, turn=turn,
                flags=flags, root_value=[0.5, 0.5, 0, 0])

        # 3-decision game where decision 3 (beyond --max-samples 2) is EXPLORED on turn 5, followed by another game.
        explored_shard = write_shard(self.dir / "exp_trunc.mdsx2", "no_mercy", 2, [
            rec(1, 1, 0, 0, 0, 0),
            rec(1, 2, 1, 0, 0, 0),
            rec(1, 5, 0, 2, 0, v2.EXPLORED),
            rec(2, 1, 0, 0, 0, 0),
        ])
        with mock.patch.object(v2_dataset, "_SCAN_BYTES", 1024):
            data = ShardDataset.open([explored_shard], self.dir, max_samples=2)
        self.assertEqual(len(data), 2)
        self.assertEqual(data.spoiled_outcome.tolist(), [True, True])
        np.testing.assert_allclose(data.aux_turns_left, [4 / 30, 3 / 30], atol=1e-6)
        self.assertEqual(data.aux_set_swing_mask.tolist(), [False, False])

        # Clean 3-decision game cut at --max-samples 2: decision 1 (seat 0) sees true future set swing from decision 3.
        clean_shard = write_shard(self.dir / "clean_trunc.mdsx2", "no_mercy", 2, [
            rec(1, 1, 0, 0, 0, 0),
            rec(1, 2, 1, 0, 0, 0),
            rec(1, 5, 0, 2, 0, 0),
        ])
        with mock.patch.object(v2_dataset, "_SCAN_BYTES", 1024):
            clean = ShardDataset.open([clean_shard], self.dir, max_samples=2)
        self.assertEqual(len(clean), 2)
        self.assertEqual(clean.spoiled_outcome.tolist(), [False, False])
        np.testing.assert_allclose(clean.aux_turns_left, [4 / 30, 3 / 30], atol=1e-6)
        self.assertEqual(clean.aux_set_swing_mask.tolist(), [True, False])
        np.testing.assert_allclose(clean.aux_set_swing, [2 / 3, 0.0], atol=1e-6)

    def test_peak_memory(self) -> None:
        self.assertGreater(v2_dataset.peak_ram_gb(), 0.01)
        self.assertEqual(ctypes.sizeof(v2_dataset._ProcessMemory), 72)

        def query(_: object, counters: object, size: int) -> int:
            self.assertEqual(size, 72)
            counters._obj.PeakWorkingSetSize = 3 << 30
            return 1

        kernel32 = SimpleNamespace(GetCurrentProcess=mock.Mock(return_value=-1), K32GetProcessMemoryInfo=query)
        self.assertEqual(v2_dataset._windows_peak(kernel32), 3 << 30)

    def test_mdsx3_round_trip_and_mixed_obs_dim_rejection(self) -> None:
        rng = np.random.default_rng(11)
        blobs, truth = [], []
        for game in range(25):
            for turn in range(1, int(rng.integers(3, 7))):
                n = int(rng.integers(2, 8))
                obs = rng.normal(size=v2.OBS_DIM_V3).astype("<f2")
                acts = rng.normal(size=(n, 64)).astype("<f2")
                codes = np.stack([rng.integers(k, size=n) for k in v2.CODE_LIMITS], 1).astype(np.uint8)
                search = np.zeros(n, v2.SEARCH)
                search["q"] = rng.random(n).astype("<f4")
                search["se"] = rng.random(n).astype("<f4")
                search["worlds"] = rng.integers(0, 3, n)
                search["twin"] = np.arange(n)
                prior = rng.dirichlet(np.ones(n)).astype("<f2")
                blobs.append(pack_record(
                    obs, acts, codes, search, prior, game_id=2000 + game, chosen=0, seat=turn % 2, winner=game % 2,
                    my_sets=turn // 3, max_opp_sets=turn // 4, turn=turn, flags=0, belief=0x55, belief_mask=0xFFFF,
                    root_value=[0.6, 0.4, 0.0, 0.0]))
                truth.append((obs, acts, codes))
        s3 = write_shard(self.dir / "v3.mdsx3", "no_mercy", 2, blobs, obs_dim=v2.OBS_DIM_V3)
        self.assertEqual(struct.unpack_from("<5sBBBIIIIQ", s3.read_bytes()),
                         (b"MDSX3", 3, 1, 2, 304, 64, 64, 0, len(blobs)))
        with mock.patch.object(v2_dataset, "_SCAN_BYTES", 4096), mock.patch.object(v2_dataset, "_BLOCK_ROWS", 8):
            data = ShardDataset.open([s3], self.dir)
            data.buffer_bytes = 32_000
            batches = list(data.plan(np.arange(len(data)), 11, seed=(4, 1, 0)).batches(CPU))
        self.assertEqual(data.obs_dim, v2.OBS_DIM_V3)
        self.assertEqual(sum(len(b.index) for b in batches), len(truth))
        for batch in batches:
            self.assertEqual(batch.obs.shape[1], v2.OBS_DIM_V3)
            for i, at in enumerate(batch.index.tolist()):
                obs, acts, codes = truth[at]
                n = len(acts)
                np.testing.assert_array_equal(batch.obs[i].numpy(), obs)
                np.testing.assert_array_equal(batch.acts[i, :n].numpy(), acts)
                np.testing.assert_array_equal(batch.codes[i, :n].numpy(), codes)

        # Mid-game max_samples tail scan on MDSX3 must step by 304-dim record sizes.
        with mock.patch.object(v2_dataset, "_SCAN_BYTES", 2048):
            cut = ShardDataset.open([s3], self.dir, max_samples=2)
        self.assertEqual((len(cut), cut.obs_dim), (2, v2.OBS_DIM_V3))

        # Mixed 256-dim and 304-dim shards in one ShardDataset must be rejected cleanly.
        s2 = write_synthetic(self.dir / "v2.mdsx2", games=10, seed=1)
        with self.assertRaisesRegex(ValueError, "obs_dim"):
            ShardDataset.open([s2, s3], self.dir)
        with self.assertRaisesRegex(ValueError, "obs_dim"):
            ShardDataset.open([s3, s2], self.dir)

        # Invalid (magic, version, obs_dim) header combinations must be rejected.
        raw3 = s3.read_bytes()
        for label, bad_head in (
            ("v3_magic_v2_ver", struct.pack("<5sBBBIIIIQ", b"MDSX3", 2, 1, 2, 256, 64, 64, 0, len(blobs))),
            ("v3_magic_256_obs", struct.pack("<5sBBBIIIIQ", b"MDSX3", 3, 1, 2, 256, 64, 64, 0, len(blobs))),
            ("v2_magic_304_obs", struct.pack("<5sBBBIIIIQ", b"MDSX2", 2, 1, 2, 304, 64, 64, 0, len(blobs))),
            ("v2_magic_v3_ver", struct.pack("<5sBBBIIIIQ", b"MDSX2", 3, 1, 2, 304, 64, 64, 0, len(blobs))),
        ):
            with self.subTest(label), self.assertRaises(ValueError):
                bad = self.dir / f"{label}.mdsx3"
                bad.write_bytes(bad_head + raw3[v2.SHARD_HEADER.size:])
                ShardDataset.open([bad], self.dir)

    def test_mdsx3_max_samples_mid_game_tail_scan_parity(self) -> None:
        rng = np.random.default_rng(29)

        def rec(game: int, turn: int, seat: int, my_sets: int, opp_sets: int, flags: int = 0) -> bytes:
            obs = np.zeros(v2.OBS_DIM_V3, dtype=np.float32)
            obs[256:304] = rng.normal(size=48)
            return pack_record(
                obs, np.zeros((2, 64)), np.zeros((2, 5)), np.zeros(2, v2.SEARCH), np.full(2, 0.5),
                game_id=game, chosen=0, seat=seat, winner=0, my_sets=my_sets, max_opp_sets=opp_sets, turn=turn,
                flags=flags, root_value=[0.5, 0.5, 0, 0])

        cases = (
            ("explored_tail", [
                rec(1, 1, 0, 0, 0, 0),
                rec(1, 2, 1, 0, 0, 0),
                rec(1, 5, 0, 2, 0, v2.EXPLORED),
                rec(2, 1, 0, 0, 0, 0),
            ], [True, True], [4 / 30, 3 / 30], [0.0, 0.0], [False, False]),
            ("clean_tail", [
                rec(1, 1, 0, 0, 0, 0),
                rec(1, 2, 1, 0, 0, 0),
                rec(1, 5, 0, 2, 0, 0),
                rec(2, 1, 0, 0, 0, 0),
            ], [False, False], [4 / 30, 3 / 30], [2 / 3, 0.0], [True, False]),
        )
        for label, blobs, want_spoiled, want_turns, want_swing, want_mask in cases:
            with self.subTest(label):
                shard = write_shard(self.dir / f"{label}.mdsx3", "no_mercy", 2, blobs, obs_dim=v2.OBS_DIM_V3)
                full = ShardDataset.open([shard], self.dir)
                with mock.patch.object(v2_dataset, "_SCAN_BYTES", 1024):
                    cut = ShardDataset.open([shard], self.dir, max_samples=2)
                self.assertEqual((len(cut), cut.obs_dim), (2, v2.OBS_DIM_V3))
                self.assertEqual(cut.spoiled_outcome.tolist(), full.spoiled_outcome[:2].tolist())
                self.assertEqual(cut.spoiled_outcome.tolist(), want_spoiled)
                np.testing.assert_allclose(cut.aux_turns_left, full.aux_turns_left[:2], atol=0.0)
                np.testing.assert_allclose(cut.aux_turns_left, want_turns, atol=1e-6)
                np.testing.assert_allclose(cut.aux_set_swing, full.aux_set_swing[:2], atol=0.0)
                np.testing.assert_allclose(cut.aux_set_swing, want_swing, atol=1e-6)
                self.assertEqual(cut.aux_set_swing_mask.tolist(), full.aux_set_swing_mask[:2].tolist())
                self.assertEqual(cut.aux_set_swing_mask.tolist(), want_mask)


class ModelTest(Case):
    def test_shapes_for_every_table(self) -> None:
        for players in (2, 3, 4):
            model = random_fusion(DealSuphxNetV2(ModelConfigV2(players, **SMALL)))
            batch = probe_batch(players)
            out = model(batch.obs, batch.acts, batch.codes, batch.act_mask)
            self.assertEqual(tuple(out.logits.shape), (64, 12))
            self.assertEqual(tuple(out.belief_logits.shape), (64, 64))
            self.assertEqual(tuple(out.win_logits.shape), (64, players))
            self.assertEqual(tuple(out.aux.shape), (64, 2))
            self.assertTrue(torch.equal(out.aux, torch.zeros(64, 2)))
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
            self.assertEqual(model.config.oracle_dim, 0)
            self.assertEqual(int(model.trunk[0].weight[:, 226:256].count_nonzero()), 0)
            self.assertTrue(torch.equal(model.trunk[0].weight[:, :226], old.trunk[0].weight[:, :226]))
            self.assertEqual(int(model.aux_head[-1].weight.count_nonzero()), 0)
            self.assertEqual(int(model.aux_head[-1].bias.count_nonzero()), 0)
            out = model(batch.obs, batch.acts, batch.codes, batch.act_mask)
            torch.testing.assert_close(out.logits, want.logits)
            torch.testing.assert_close(out.win_logits, old.win_logits(want.trunk))
            self.assertTrue(torch.equal(out.aux, torch.zeros(len(batch.obs), 2)))

    def test_legacy_supervised_checkpoint_has_no_critic_keys(self) -> None:
        for width in (v2.OBS_DIM_V2, v2.OBS_DIM_V3):
            base = DealSuphxNetV2(ModelConfigV2(2, **SMALL, obs_dim=width))
            path = self.dir / "supervised.pt"
            save_checkpoint(path, base, {"ruleset": "no_mercy"}, {})
            payload = torch.load(path, map_location=CPU, weights_only=True)
            del payload["config"]["oracle_dim"]
            torch.save(payload, path)
            loaded, _ = load_checkpoint(path, CPU)
            self.assertFalse(hasattr(loaded, "oracle_critic"))
            loaded.load_state_dict(payload["state"], strict=True)
            ppo, _ = warm_start(path, oracle_dim=7)
            for name, tensor in base.state_dict().items():
                self.assertTrue(torch.equal(ppo.state_dict()[name], tensor), name)

    def test_oracle_critic_is_optional_private_and_dropped_at_export(self) -> None:
        base = random_fusion(DealSuphxNetV2(ModelConfigV2(2, **SMALL, obs_dim=v2.OBS_DIM_V3)))
        self.assertFalse(hasattr(base, "oracle_critic"))
        path = self.dir / "base.mdsw3"
        path.write_bytes(v2_export.pack(base.state_dict(), base.config, "no_mercy", "fp32"))
        model, meta = warm_start(path, oracle_dim=7)
        model.eval()
        batch = probe_batch(2, size=8, obs_dim=v2.OBS_DIM_V3)
        inputs = batch.obs, batch.acts, batch.codes, batch.act_mask
        oracle = torch.randn(8, 7)
        public, value = model.forward_with_critic(*inputs, oracle)
        torch.testing.assert_close(public, base(*inputs))
        torch.testing.assert_close(value, model.critic_value(batch.obs, oracle))
        self.assertEqual(value.shape, (8,))
        self.assertFalse(torch.equal(value, model.critic_value(batch.obs, -oracle)))
        with self.assertRaisesRegex(ValueError, "oracle_dim"):
            base.critic_value(batch.obs, oracle)
        with self.assertRaisesRegex(ValueError, "oracle shape"):
            model.critic_value(batch.obs, oracle[:, :-1])

        ckpt = self.dir / "ppo.pt"
        save_checkpoint(ckpt, model, meta, {})
        loaded, payload = load_checkpoint(ckpt, CPU)
        loaded.load_state_dict(payload["state"], strict=True)
        torch.testing.assert_close(loaded.critic_value(batch.obs, oracle), value)
        partial = dict(payload["state"])
        del partial["oracle_critic.0.bias"]
        with self.assertRaisesRegex(ValueError, "partial oracle_critic"):
            load_state_compat(model, partial)
        with torch.no_grad():
            loaded.oracle_critic[-1].bias.add_(100)
        exported = self.dir / "ppo.mdsw3"
        v2_export.run(argparse.Namespace(checkpoint=ckpt, out=exported, quant="fp32"))
        self.assertEqual(exported.read_bytes(), path.read_bytes())
        self.assertEqual(v2_export.pack(loaded.state_dict(), loaded.config, "no_mercy", "fp32"), path.read_bytes())
        config, _, state = v2_export.read_weights(exported.read_bytes())
        self.assertEqual(config.oracle_dim, 0)
        self.assertFalse(any(k.startswith("oracle_critic.") for k in state))

        loaded.freeze_for_policy()
        self.assertFalse(any(p.requires_grad for p in loaded.oracle_critic.parameters()))
        loaded.train()
        self.assertFalse(loaded.oracle_critic.training)

        stripped, _ = warm_start(ckpt, oracle_dim=0)
        self.assertFalse(hasattr(stripped, "oracle_critic"))
        stripped.eval()
        torch.testing.assert_close(stripped(*inputs), base(*inputs))

    def test_warm_start_from_mdsw2_and_legacy_v2_zero_inits_aux(self) -> None:
        model = random_fusion(DealSuphxNetV2(ModelConfigV2(2, **SMALL)))
        with torch.no_grad():
            model.aux_head[-1].weight.fill_(0.5)
            model.aux_head[-1].bias.fill_(0.25)
        mdsw2 = self.dir / "v2.mdsw2"
        mdsw2.write_bytes(v2_export.pack(model.state_dict(), model.config, "no_mercy", "fp32"))
        legacy_pt = self.dir / "legacy_v2.pt"
        save_checkpoint(legacy_pt, model, {"ruleset": "no_mercy"}, {})
        payload = torch.load(legacy_pt, map_location="cpu", weights_only=True)
        payload["state"] = {k: v for k, v in payload["state"].items() if k.split(".")[0] not in AUX}
        torch.save(payload, legacy_pt)

        batch = probe_batch(2)
        want = model.eval()(batch.obs, batch.acts, batch.codes, batch.act_mask)
        for source in (mdsw2, legacy_pt):
            loaded, _ = warm_start(source)
            loaded.eval()
            self.assertEqual(int(loaded.aux_head[-1].weight.count_nonzero()), 0)
            self.assertEqual(int(loaded.aux_head[-1].bias.count_nonzero()), 0)
            out = loaded(batch.obs, batch.acts, batch.codes, batch.act_mask)
            torch.testing.assert_close(out.logits, want.logits)
            torch.testing.assert_close(out.win_logits, want.win_logits)
            self.assertTrue(torch.equal(out.aux, torch.zeros(len(batch.obs), 2)))

        reloaded, _ = load_checkpoint(legacy_pt, CPU)
        self.assertEqual(int(reloaded.aux_head[-1].weight.count_nonzero()), 0)
        # Partial aux_head weights (some keys present, some missing) must be rejected everywhere.
        partial_pt = self.dir / "partial_aux_v2.pt"
        full_payload = torch.load(legacy_pt, map_location="cpu", weights_only=True)
        full_payload["state"] = {k: v for k, v in model.state_dict().items() if k != "aux_head.2.weight"}
        torch.save(full_payload, partial_pt)
        with self.assertRaisesRegex(ValueError, "partial aux_head"):
            load_checkpoint(partial_pt, CPU)
        with self.assertRaisesRegex(ValueError, "partial aux_head"):
            warm_start(partial_pt)
        with self.assertRaisesRegex(ValueError, "partial aux_head"):
            load_state_compat(DealSuphxNetV2(ModelConfigV2(2, **SMALL)), full_payload["state"])
        # Missing any non-aux weight must still fail strictly.
        broken = self.dir / "broken_v2.pt"
        payload["state"].pop("value_head.0.weight")
        torch.save(payload, broken)
        with self.assertRaises(ValueError):
            load_checkpoint(broken, CPU)
        with self.assertRaises(ValueError):
            warm_start(broken)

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

    def test_warm_start_v2_to_v3_preserves_weights_and_step0_parity(self) -> None:
        parent = random_fusion(DealSuphxNetV2(ModelConfigV2(2, **SMALL)))
        with torch.no_grad():
            parent.trunk[0].weight.normal_()
        self.assertGreater(int(parent.trunk[0].weight[:, 226:256].count_nonzero()), 0)
        parent.eval()

        v2_pt = self.dir / "parent.pt"
        save_checkpoint(v2_pt, parent, {"ruleset": "no_mercy"}, {})
        v2_mdsw = self.dir / "parent.mdsw2"
        v2_mdsw.write_bytes(v2_export.pack(parent.state_dict(), parent.config, "no_mercy", "fp32"))

        batch = probe_batch(2, obs_dim=v2.OBS_DIM_V3, seed=42)
        self.assertGreater(float(batch.obs[:, 256:304].abs().max()), 0.5)
        with torch.no_grad():
            want = parent(batch.obs[:, :256], batch.acts, batch.codes, batch.act_mask)

        for source in (v2_pt, v2_mdsw):
            with self.subTest(source=source.name):
                upgraded, meta = warm_start(source, obs_dim=v2.OBS_DIM_V3)
                upgraded.eval()
                self.assertEqual(meta["ruleset"], "no_mercy")
                self.assertEqual(upgraded.config.obs_dim, v2.OBS_DIM_V3)
                self.assertEqual(tuple(upgraded.trunk[0].weight.shape), (SMALL["hidden"], v2.OBS_DIM_V3))
                self.assertTrue(torch.equal(upgraded.trunk[0].weight[:, :256], parent.trunk[0].weight))
                self.assertGreater(int(upgraded.trunk[0].weight[:, 226:256].count_nonzero()), 0)
                self.assertEqual(int(upgraded.trunk[0].weight[:, 256:304].count_nonzero()), 0)
                with torch.no_grad():
                    got = upgraded(batch.obs, batch.acts, batch.codes, batch.act_mask)
                self.assertTrue(torch.equal(got.logits, want.logits))
                self.assertTrue(torch.equal(got.win_logits, want.win_logits))
                self.assertTrue(torch.equal(got.belief_logits, want.belief_logits))

        # zero_obs_tail zeroes only the requested suffix; shrinking obs_dim is rejected.
        v3_pt = self.dir / "v3.pt"
        v3_model = DealSuphxNetV2(ModelConfigV2(2, obs_dim=v2.OBS_DIM_V3, **SMALL))
        with torch.no_grad():
            v3_model.trunk[0].weight.fill_(1.0)
        v3_model.zero_obs_tail(256)
        self.assertEqual(int(v3_model.trunk[0].weight[:, :256].count_nonzero()), SMALL["hidden"] * 256)
        self.assertEqual(int(v3_model.trunk[0].weight[:, 256:].count_nonzero()), 0)
        save_checkpoint(v3_pt, v3_model, {"ruleset": "no_mercy"}, {})
        with self.assertRaises(ValueError):
            warm_start(v3_pt, obs_dim=v2.OBS_DIM_V2)

    def test_warm_start_v1_to_v3_zeroes_tail_and_rejects_mdsw3_shrink(self) -> None:
        old = DealSuphxNet(ModelConfig(2, **SMALL)).eval()
        with torch.no_grad():
            old.trunk[0].weight.normal_()
            for head in (old.scorer, old.value_head, old.belief_head):
                head[-1].weight.normal_(std=0.2)
        self.assertGreater(int(old.trunk[0].weight[:, 226:256].count_nonzero()), 0)

        v1_pt = self.dir / "v1.pt"
        save_v1(v1_pt, old, {"ruleset": "no_mercy"}, {})
        v1_mdsw = self.dir / "v1.mdsw"
        v1_mdsw.write_bytes(export_weights.pack(old.state_dict(), old.config, "no_mercy", "fp32"))

        batch = probe_batch(2, obs_dim=v2.OBS_DIM_V3, seed=55)
        v1_obs = batch.obs[:, :256].clone()
        v1_obs[:, 226:] = 0.0
        with torch.no_grad():
            want = old(v1_obs, batch.acts, batch.act_mask)

        for source in (v1_pt, v1_mdsw):
            with self.subTest(source=source.name):
                upgraded, meta = warm_start(source, obs_dim=v2.OBS_DIM_V3)
                upgraded.eval()
                self.assertEqual(meta["ruleset"], "no_mercy")
                self.assertEqual(upgraded.config.obs_dim, v2.OBS_DIM_V3)
                self.assertEqual(tuple(upgraded.trunk[0].weight.shape), (SMALL["hidden"], v2.OBS_DIM_V3))
                self.assertTrue(torch.equal(upgraded.trunk[0].weight[:, :226], old.trunk[0].weight[:, :226]))
                self.assertEqual(int(upgraded.trunk[0].weight[:, 226:304].count_nonzero()), 0)
                with torch.no_grad():
                    got = upgraded(batch.obs, batch.acts, batch.codes, batch.act_mask)
                torch.testing.assert_close(got.logits, want.logits)
                torch.testing.assert_close(got.win_logits, old.win_logits(want.trunk))
                torch.testing.assert_close(got.belief_logits, want.belief_logits)

        v3_mdsw = self.dir / "v3.mdsw3"
        v3_mdsw.write_bytes(v2_export.pack(upgraded.state_dict(), upgraded.config, "no_mercy", "fp32"))
        cfg, meta, _ = v2_export.read_weights(v3_mdsw.read_bytes())
        self.assertEqual((meta["version"], cfg.obs_dim), (3, v2.OBS_DIM_V3))
        with self.assertRaisesRegex(ValueError, "cannot shrink"):
            warm_start(v3_mdsw, obs_dim=v2.OBS_DIM_V2)

    def test_warm_start_expansion_missing_trunk_weight_raises_value_error(self) -> None:
        model = DealSuphxNetV2(ModelConfigV2(2, **SMALL))
        corrupt = self.dir / "corrupt.pt"
        save_checkpoint(corrupt, model, {"ruleset": "no_mercy"}, {})
        payload = torch.load(corrupt, map_location="cpu", weights_only=True)
        payload["state"].pop("trunk.0.weight")
        torch.save(payload, corrupt)
        with self.assertRaisesRegex(ValueError, r"trunk\.0\.weight"):
            warm_start(corrupt, obs_dim=v2.OBS_DIM_V3)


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
        floor = v2_train.policy_target(batch, self.args("--unsearched-floor", "0.05"))
        self.assertAlmostEqual(float(floor.pi[0, 3]), 0.05, places=6)
        self.assertAlmostEqual(float(floor.pi[0].sum()), 1.0, places=6)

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

    def test_a_prior_of_zero_leaves_finite_targets(self) -> None:
        rows = [[(0.6, 0.01, 9, 0, 0.0), (0.5, 0.01, 9, 1, 0.0), (0, 0, 0, 2, 1.0)],
                [(0.6, 0.01, 9, 0, 0.125), (0.5, 0.01, 9, 1, 0.375), (0, 0, 0, 2, 0.5)],
                [(0, 0, 0, 0, 0.0), (0, 0, 0, 1, 0.0), (0, 0, 0, 2, 0.0)]]
        batch = self.batch(rows)
        args = self.args("--prior-mix", "1.0")
        target = v2_train.policy_target(batch, args)
        torch.testing.assert_close(target.pi, torch.tensor([[0.5, 0.5, 0.0], [0.25, 0.75, 0.0], [1.0, 0.0, 0.0]]))
        logits = torch.randn(3, 3, requires_grad=True)
        out = v2_train.OutputV2(logits, torch.zeros(3, 64), torch.zeros(3, 2))
        loss = v2_train.losses(out, batch, args)["policy"][0]
        loss.backward()
        self.assertTrue(torch.isfinite(loss) and torch.isfinite(logits.grad).all())
        # Below 1 the search still decides, so the fallback stays out of the way.
        mixed = v2_train.policy_target(batch, self.args("--prior-mix", "0.5"))
        self.assertGreater(float(mixed.pi[0, 0]), 0.9)

    def test_unsearched_floor_keeps_unsearched_moves_positive_and_sums_to_one(self) -> None:
        # Row 0: 2 searched twin groups (actions 0 & 2 are twins, action 1) + 2 unsearched moves with 0 prior!
        # Row 1: all legal moves searched (floor does not alter sum=1).
        rows = [
            [(0.60, 0.01, 9, 0, 0.5), (0.50, 0.01, 9, 1, 0.5), (0.60, 0.01, 9, 0, 0.0),
             (0.0, 0.0, 0, 3, 0.0), (0.0, 0.0, 0, 4, 0.0)],
            [(0.60, 0.01, 9, 0, 0.5), (0.40, 0.01, 9, 1, 0.5)],
        ]
        batch = self.batch(rows, chosen=[0, 0])
        target = v2_train.policy_target(batch, self.args("--unsearched-floor", "0.05"))
        self.assertAlmostEqual(float(target.pi[0, 3]), 0.025, places=6)
        self.assertAlmostEqual(float(target.pi[0, 4]), 0.025, places=6)
        self.assertEqual(float(target.pi[0, 2]), 0.0)
        self.assertGreater(float(target.pi[0, 0]), 0.0)
        self.assertGreater(float(target.pi[0, 1]), 0.0)
        torch.testing.assert_close(target.pi.sum(1), torch.ones(2))
        self.assertEqual(target.pi[1, 2:].tolist(), [0.0, 0.0, 0.0])
        logits = torch.randn(2, 5, requires_grad=True)
        out = v2_train.OutputV2(logits, torch.zeros(2, 64), torch.zeros(2, 2))
        loss = v2_train.losses(out, batch, self.args("--unsearched-floor", "0.05"))["policy"][0]
        loss.backward()
        self.assertTrue(torch.isfinite(loss) and torch.isfinite(logits.grad).all())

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

    def test_value_loss_masks_spoiled_outcomes_and_keeps_root(self) -> None:
        # One game of 3 turns: turn 1 (before explored), turn 2 (explored), turn 3 (clean tail).
        blobs = [
            pack_record(np.zeros(256), np.zeros((1, 64)), np.zeros((1, 5)), np.array([(0, 0, 0, 0)], v2.SEARCH),
                        np.ones(1), game_id=7, turn=t, seat=0, winner=0, flags=f, root_value=[0.7, 0.3, 0, 0])
            for t, f in ((1, 0), (2, v2.EXPLORED), (3, 0))
        ]
        data = ShardDataset.open([write_shard(self.dir / "spoil.mdsx2", "classic", 2, blobs)], self.dir)
        batch = next(data.plan(np.arange(3), 10).batches(CPU))
        logits = torch.randn(3, 2)
        logp = logits.log_softmax(-1)
        from_root = -(torch.tensor([0.7, 0.3]) * logp).sum(1)
        # Default mask_spoiled_outcomes=True: turns 1 and 2 drop winner CE, keep root CE; turn 3 keeps both.
        total_masked, w_masked = v2_train.value_loss(logits, batch, 0.6, mask_spoiled_outcomes=True)
        want_masked = 0.6 * from_root.sum() - 0.4 * logp[2, 0]
        torch.testing.assert_close(total_masked, want_masked)
        self.assertAlmostEqual(float(w_masked), 3 * 0.6 + 0.4, places=6)
        # --no-mask-spoiled-outcomes: turn 1 also keeps winner CE.
        total_unmasked, w_unmasked = v2_train.value_loss(logits, batch, 0.6, mask_spoiled_outcomes=False)
        want_unmasked = 0.6 * from_root.sum() - 0.4 * (logp[0, 0] + logp[2, 0])
        torch.testing.assert_close(total_unmasked, want_unmasked)
        self.assertAlmostEqual(float(w_unmasked), 3 * 0.6 + 2 * 0.4, places=6)

    def test_aux_loss_and_policy_entropy(self) -> None:
        # Same game (id=5) with 2 rows for seat 0 (clean) and 1 row for seat 1 (single-record -> swing masked).
        blobs = [
            pack_record(np.zeros(256), np.zeros((2, 64)), np.zeros((2, 5)),
                        np.array([(0.6, 0.01, 9, 0), (0.5, 0.01, 9, 1)], v2.SEARCH), np.full(2, 0.5),
                        game_id=5, turn=1, seat=0, winner=0, my_sets=0, max_opp_sets=1, flags=0),
            pack_record(np.zeros(256), np.zeros((1, 64)), np.zeros((1, 5)),
                        np.array([(0.6, 0.01, 9, 0)], v2.SEARCH), np.ones(1),
                        game_id=5, turn=2, seat=1, winner=0, my_sets=1, max_opp_sets=0, flags=0),
            pack_record(np.zeros(256), np.zeros((2, 64)), np.zeros((2, 5)),
                        np.array([(0.6, 0.01, 9, 0), (0.5, 0.01, 9, 1)], v2.SEARCH), np.full(2, 0.5),
                        game_id=5, turn=4, seat=0, winner=0, my_sets=2, max_opp_sets=1, flags=0),
        ]
        data = ShardDataset.open([write_shard(self.dir / "aux.mdsx2", "classic", 2, blobs)], self.dir)
        batch = next(data.plan(np.arange(3), 10).batches(CPU))
        # Uniform logits on contested rows 0 and 2 -> entropy == ln(2); forced row 1 excluded.
        logits = torch.tensor([[0.0, 0.0], [0.0, MASKED], [0.0, 0.0]])
        aux = torch.tensor([[0.25, -0.5], [0.1, 0.2], [-0.1, 0.3]], requires_grad=True)
        out = v2_train.OutputV2(logits, torch.zeros(3, 64), torch.zeros(3, 2), aux)
        scores = v2_train.decision_scores(out, batch, self.args())
        ent_vals, ent_weights = scores["policy_entropy"]
        self.assertEqual(ent_weights.tolist(), [1.0, 0.0, 1.0])
        self.assertAlmostEqual(float(ent_vals[0]), float(np.log(2.0)), places=6)
        self.assertAlmostEqual(float(ent_vals[2]), float(np.log(2.0)), places=6)
        aux_total, aux_weight = v2_train.losses(out, batch, self.args())["aux"]
        self.assertEqual(float(aux_weight), 4.0)  # 3 turns_left + 1 non-final seat-0 swing row (row 0)
        want_aux = (F.huber_loss(aux[:, 0], batch.aux_turns_left, reduction="sum")
                    + F.huber_loss(aux[0, 1], torch.tensor(2 / 3)))
        torch.testing.assert_close(aux_total, want_aux)
        aux_total.backward()
        self.assertTrue(torch.isfinite(aux.grad).all())
        self.assertEqual(float(aux.grad[1, 1]), 0.0)
        self.assertEqual(float(aux.grad[2, 1]), 0.0)

    def test_belief_loss_uses_the_mask(self) -> None:
        batch = self.batch([[(0, 0, 0, 0, 1.0)]], belief=[0b101], belief_mask=[0b011])
        logits = torch.randn(1, 64)
        out = v2_train.OutputV2(torch.zeros(1, 1), logits, torch.zeros(1, 2))
        total, weight = v2_train.losses(out, batch, self.args())["belief"]
        torch.testing.assert_close(total, F.softplus(-logits[0, 0]) + F.softplus(logits[0, 1]))
        self.assertEqual(float(weight), 2.0)

    def test_game_length_inv_sqrt_multi_shard_and_max_samples(self) -> None:
        def make_shard(name: str, lengths: list[int], start_gid: int, obs_dim: int = v2.OBS_DIM_V2) -> Path:
            blobs = []
            for idx, length in enumerate(lengths):
                gid = start_gid + idx
                for t in range(1, length + 1):
                    blobs.append(pack_record(
                        np.zeros(obs_dim), np.zeros((2, 64)), np.zeros((2, 5)),
                        np.array([(0.6, 0.01, 9, 0), (0.5, 0.01, 9, 1)], v2.SEARCH), np.full(2, 0.5),
                        game_id=gid, turn=t, seat=t % 2, winner=0, flags=v2.SEARCHED,
                        belief=0b1, belief_mask=0b1, root_value=[0.6, 0.4, 0, 0]))
            return write_shard(self.dir / name, "no_mercy", 2, blobs, obs_dim=obs_dim)

        # Shard 1: games of length 1 and 4; Shard 2: game of length 25 -> exact mean_game_len = (1+4+25)/3 = 10.0.
        s1 = make_shard("gl1.mdsx2", [1, 4], 10)
        s2 = make_shard("gl2.mdsx2", [25], 20)
        data = ShardDataset.open([s1, s2], self.dir)
        self.assertEqual(data.game_len.dtype, np.uint16)
        self.assertEqual(data.game_len.nbytes, 2 * len(data))
        self.assertEqual(data.game_len.tolist(), [1] + [4] * 4 + [25] * 25)
        self.assertAlmostEqual(data.mean_game_len, 10.0, places=6)

        # Mid-game --max-samples cut on MDSX3 must recover full game_len and mean_game_len via tail scan.
        s3 = make_shard("gl3.mdsx3", [3, 9], 30, obs_dim=v2.OBS_DIM_V3)
        with mock.patch.object(v2_dataset, "_SCAN_BYTES", 1024):
            cut = ShardDataset.open([s3], self.dir, max_samples=5)
        self.assertEqual(cut.game_len.tolist(), [3, 3, 3, 9, 9])
        self.assertAlmostEqual(cut.mean_game_len, 6.0, places=6)

        # Verify clamping [0.35, 2.0], normalization to dataset mean 1.0, and weighting across all 4 losses.
        # 9 short games of length 1 + 1 long game of length 100 -> mean_game_len = 10.9:
        # sqrt(10.9 / 1) = 3.30 -> upper clamp 2.0; sqrt(10.9 / 100) = 0.33 -> lower clamp 0.35.
        s_ext = make_shard("glext.mdsx2", [1] * 9 + [100], 50)
        ext = ShardDataset.open([s_ext], self.dir)
        batch = next(ext.plan(np.arange(len(ext)), len(ext)).batches(CPU))
        w = v2_train.game_length_weights(batch, "inv_sqrt", ext.mean_game_len, ext.inv_sqrt_weight_mean)
        self.assertAlmostEqual(float(w.mean()), 1.0, places=6)
        expected_raw = torch.clamp((ext.mean_game_len / batch.game_len.float()).sqrt(), 0.35, 2.0)
        self.assertAlmostEqual(float(expected_raw[0]), 2.0, places=6)
        self.assertAlmostEqual(float(expected_raw[-1]), 0.35, places=6)
        torch.testing.assert_close(w, expected_raw / ext.inv_sqrt_weight_mean)
        self.assertAlmostEqual(float(w[0] / w[-1]), 2.0 / 0.35, places=5)

        n = len(batch.obs)
        # Give short games (rows 0..8) higher logits/errors than the long game (rows 9..108) so weighted mean shifts up.
        pol_logits = torch.zeros(n, 2)
        pol_logits[:9, 1] = 3.0
        bel_logits = torch.zeros(n, 64)
        bel_logits[:9, 0] = -3.0
        val_logits = torch.zeros(n, 2)
        val_logits[:9, 1] = 3.0
        aux_pred = torch.zeros(n, 2)
        aux_pred[:9, 0] = 2.0
        out = v2_train.OutputV2(pol_logits, bel_logits, val_logits, aux_pred)
        parts_none = v2_train.losses(out, batch, self.args("--game-length-weight", "none"),
                                     mean_game_len=ext.mean_game_len, game_len_norm=ext.inv_sqrt_weight_mean)
        parts_inv = v2_train.losses(out, batch, self.args("--game-length-weight", "inv_sqrt"),
                                    mean_game_len=ext.mean_game_len, game_len_norm=ext.inv_sqrt_weight_mean)
        for key in ("policy", "value", "belief", "aux"):
            mean_none = float(parts_none[key][0] / parts_none[key][1])
            mean_inv = float(parts_inv[key][0] / parts_inv[key][1])
            self.assertGreater(mean_inv, mean_none, msg=key)

    def test_value_label_smoothing_and_dropout_strict_compat(self) -> None:
        # Label smoothing analytical check on 4P.
        blobs = [pack_record(
            np.zeros(256), np.zeros((2, 64)), np.zeros((2, 5)), np.zeros(2, v2.SEARCH), np.full(2, 0.5),
            game_id=i, seat=1, winner=2, flags=0, root_value=[0.0, 0.0, 0.0, 0.0]) for i in range(2)]
        data = ShardDataset.open([write_shard(self.dir / "ls4.mdsx2", "no_mercy", 4, blobs)], self.dir)
        batch = next(data.plan(np.arange(2), 10).batches(CPU))
        logits = torch.tensor([[0.2, 1.5, -0.3, 0.7], [-0.4, 0.1, 0.9, -0.2]])
        logp = logits.log_softmax(-1)
        # Relative winner for seat=1, winner=2 in 4P is (2 - 1) % 4 = 1.
        eps = 0.04
        smooth = torch.full((2, 4), eps / 4.0)
        smooth[:, 1] += 1.0 - eps
        want = -(smooth * logp).sum()
        got, w = v2_train.value_loss(logits, batch, root_weight=0.0, label_smoothing=eps)
        torch.testing.assert_close(got, want)
        self.assertAlmostEqual(float(w), 2.0, places=6)

        # value_dropout adds ZERO state_dict keys and loads old checkpoints (no value_dropout in config) with strict=True.
        old = DealSuphxNetV2(ModelConfigV2(2, **SMALL))
        drop_net = DealSuphxNetV2(ModelConfigV2(2, value_dropout=0.5, **SMALL))
        self.assertEqual(list(old.state_dict().keys()), list(drop_net.state_dict().keys()))
        ckpt = self.dir / "old_no_vdrop.pt"
        save_checkpoint(ckpt, old, {"ruleset": "no_mercy"}, {})
        payload = torch.load(ckpt, map_location="cpu", weights_only=True)
        payload["config"].pop("value_dropout", None)
        torch.save(payload, ckpt)
        reloaded, _ = load_checkpoint(ckpt, CPU)
        self.assertEqual(reloaded.config.value_dropout, 0.0)
        drop_net.load_state_dict(payload["state"], strict=True)

        # Stochastic in Stage 1 train(), deterministic in eval() and after freeze_for_policy() + train().
        probe = probe_batch(2, size=16)
        drop_net.train()
        torch.manual_seed(1)
        a = drop_net(probe.obs, probe.acts, probe.codes, probe.act_mask).win_logits
        torch.manual_seed(2)
        b = drop_net(probe.obs, probe.acts, probe.codes, probe.act_mask).win_logits
        self.assertFalse(torch.equal(a, b))

        drop_net.eval()
        c = drop_net(probe.obs, probe.acts, probe.codes, probe.act_mask).win_logits
        d = drop_net(probe.obs, probe.acts, probe.codes, probe.act_mask).win_logits
        self.assertTrue(torch.equal(c, d))

        drop_net.freeze_for_policy()
        drop_net.train()
        e = drop_net(probe.obs, probe.acts, probe.codes, probe.act_mask).win_logits
        self.assertTrue(torch.equal(c, e))

    def test_seat_rotated_td_lambda_2p_4p_explored_and_identity(self) -> None:
        def rec(game: int, turn: int, seat: int, winner: int, root: list[float], flags: int = 0) -> bytes:
            padded = [*root, *([0.0] * (4 - len(root)))]
            return pack_record(
                np.zeros(256), np.zeros((2, 64)), np.zeros((2, 5)), np.zeros(2, v2.SEARCH), np.full(2, 0.5),
                game_id=game, turn=turn, seat=seat, winner=winner, flags=flags, root_value=padded)

        # Clean 4P game with rotating seats [0, 1, 2, 3, 0], abs_winner = 2.
        # Stored root_value is relative to acting seat: root_rel[k] = P(abs seat (seat + k) % 4 wins).
        r0 = [0.40, 0.20, 0.30, 0.10]  # seat 0 -> abs [0.40, 0.20, 0.30, 0.10]
        r1 = [0.50, 0.20, 0.20, 0.10]  # seat 1 -> abs [0.10, 0.50, 0.20, 0.20]
        r2 = [0.60, 0.10, 0.20, 0.10]  # seat 2 -> abs [0.20, 0.10, 0.60, 0.10]
        r3 = [0.15, 0.15, 0.20, 0.50]  # seat 3 -> abs [0.15, 0.20, 0.50, 0.15]
        r4 = [0.10, 0.10, 0.70, 0.10]  # seat 0 -> abs [0.10, 0.10, 0.70, 0.10]
        blobs_4p = [
            rec(1, 1, 0, 2, r0),
            rec(1, 2, 1, 2, r1),
            rec(1, 3, 2, 2, r2),
            rec(1, 4, 3, 2, r3),
            rec(1, 5, 0, 2, r4),
        ]
        # Explored 4P game: ply 2 (seat 2) is explored; winner=3 is spoiled for plies 0,1.
        blobs_4p += [
            rec(2, 1, 0, 3, [0.5, 0.2, 0.2, 0.1]),
            rec(2, 2, 1, 3, [0.4, 0.3, 0.2, 0.1]),  # seat 1 -> abs [0.1, 0.4, 0.3, 0.2]
            rec(2, 3, 2, 3, [0.5, 0.1, 0.3, 0.1], v2.EXPLORED),  # seat 2 -> abs [0.3, 0.1, 0.5, 0.1]
            rec(2, 4, 3, 3, [0.7, 0.1, 0.1, 0.1]),  # seat 3 -> abs [0.1, 0.1, 0.1, 0.7]
            rec(2, 5, 0, 3, [0.05, 0.05, 0.1, 0.8]),  # seat 0 -> abs [0.05, 0.05, 0.1, 0.8]
        ]
        path_4p = write_shard(self.dir / "td4.mdsx2", "no_mercy", 4, blobs_4p)

        lam = 0.8
        data4 = ShardDataset.open([path_4p], self.dir, td_lambda=lam)
        self.assertIsNotNone(data4.td_target)
        self.assertEqual(data4.td_target.dtype, np.float16)

        # Analytical solution for clean 4P game 1:
        abs_roots = [
            np.array([0.40, 0.20, 0.30, 0.10]),
            np.array([0.10, 0.50, 0.20, 0.20]),
            np.array([0.20, 0.10, 0.60, 0.10]),
            np.array([0.15, 0.20, 0.50, 0.15]),
            np.array([0.10, 0.10, 0.70, 0.10]),
        ]
        seats = [0, 1, 2, 3, 0]
        g = [None] * 5
        g[4] = np.array([0.0, 0.0, 1.0, 0.0])
        for t in range(3, -1, -1):
            g[t] = (1.0 - lam) * abs_roots[t + 1] + lam * g[t + 1]
        for t in range(5):
            self.assertTrue(bool(data4.td_valid[t]))
            want_rel = np.roll(g[t], -seats[t])
            np.testing.assert_allclose(data4.td_target[t].astype(np.float32), want_rel, atol=2e-3)

        # Analytical solution for explored 4P game 2 (rows 5..9):
        # Pre-exploration rows 5 (t=0, seat=0) and 6 (t=1, seat=1) bootstrap from abs_root[2] = [0.3, 0.1, 0.5, 0.1].
        abs_r2 = np.array([0.3, 0.1, 0.5, 0.1])
        abs_r1 = np.array([0.1, 0.4, 0.3, 0.2])
        g2_1 = abs_r2
        g2_0 = (1.0 - lam) * abs_r1 + lam * g2_1
        # Post-exploration tail rows 8 (t=3, seat=3) and 9 (t=4, seat=0) anchor at abs_winner=3.
        g2_4 = np.array([0.0, 0.0, 0.0, 1.0])
        g2_3 = (1.0 - lam) * np.array([0.05, 0.05, 0.1, 0.8]) + lam * g2_4
        self.assertEqual(data4.td_valid[5:10].tolist(), [True, True, False, True, True])
        np.testing.assert_allclose(data4.td_target[5].astype(np.float32), np.roll(g2_0, 0), atol=2e-3)
        np.testing.assert_allclose(data4.td_target[6].astype(np.float32), np.roll(g2_1, -1), atol=2e-3)
        np.testing.assert_allclose(data4.td_target[8].astype(np.float32), np.roll(g2_3, -3), atol=2e-3)
        np.testing.assert_allclose(data4.td_target[9].astype(np.float32), np.roll(g2_4, 0), atol=2e-3)

        # Verify zero outcome leakage on pre-exploration rows in 2P when flipping terminal winner.
        def build_2p(winner: int) -> ShardDataset:
            blobs = [
                rec(1, 1, 0, winner, [0.5, 0.5]),
                rec(1, 2, 1, winner, [0.4, 0.6]),  # seat 1 -> abs [0.6, 0.4]
                rec(1, 3, 0, winner, [0.7, 0.3], v2.EXPLORED),  # abs [0.7, 0.3]
                rec(1, 4, 1, winner, [0.8, 0.2]),
                rec(1, 5, 0, winner, [0.1, 0.9]),
            ]
            p = write_shard(self.dir / f"td2_w{winner}.mdsx2", "classic", 2, blobs)
            return ShardDataset.open([p], self.dir, td_lambda=0.8)

        d2_w0, d2_w1 = build_2p(0), build_2p(1)
        np.testing.assert_array_equal(d2_w0.td_target[:2], d2_w1.td_target[:2])
        self.assertEqual(d2_w0.td_valid.tolist(), [True, True, False, True, True])
        # Tail DOES reflect the true winner.
        self.assertFalse(np.allclose(d2_w0.td_target[3:], d2_w1.td_target[3:]))

        # --max-samples mid-game tail scan must match full-game td_target identically.
        with mock.patch.object(v2_dataset, "_SCAN_BYTES", 1024):
            cut4 = ShardDataset.open([path_4p], self.dir, max_samples=7, td_lambda=lam)
        self.assertEqual(cut4.td_valid.tolist(), data4.td_valid[:7].tolist())
        np.testing.assert_array_equal(cut4.td_target, data4.td_target[:7])

        # td_lambda == 1.0 allocates ZERO td arrays and matches legacy value_loss bit-for-bit.
        d_one = ShardDataset.open([path_4p], self.dir, td_lambda=1.0)
        self.assertIsNone(d_one.td_target)
        self.assertIsNone(d_one.td_valid)
        b_one = next(d_one.plan(np.arange(len(d_one)), 20).batches(CPU))
        self.assertIsNone(b_one.td_target)
        logits4 = torch.randn(len(d_one), 4)
        v_def = v2_train.value_loss(logits4, b_one, 0.6, mask_spoiled_outcomes=True)
        # Compare clean game 1 with td_lambda approaching 1.0.
        d_almost = ShardDataset.open([path_4p], self.dir, td_lambda=1.0 - 1e-6)
        b_clean_one = next(d_one.plan(np.arange(5), 10).batches(CPU))
        b_clean_almost = next(d_almost.plan(np.arange(5), 10).batches(CPU))
        v_a = v2_train.value_loss(logits4[:5], b_clean_one, 0.6)
        v_b = v2_train.value_loss(logits4[:5], b_clean_almost, 0.6)
        torch.testing.assert_close(v_a[0], v_b[0], atol=1e-4, rtol=1e-4)
        torch.testing.assert_close(v_a[1], v_b[1])
        self.assertTrue(torch.isfinite(v_def[0]))

    def test_cosine_tau_annealing_and_adv_weight_scale(self) -> None:
        args = self.args("--tau", "0.02", "--tau-start", "0.04", "--tau-end", "0.01")
        self.assertAlmostEqual(v2_train.current_tau(args, stage=1, progress=0.0), 0.04, places=7)
        self.assertAlmostEqual(v2_train.current_tau(args, stage=1, progress=0.5), 0.025, places=7)
        self.assertAlmostEqual(v2_train.current_tau(args, stage=1, progress=1.0), 0.01, places=7)
        self.assertAlmostEqual(v2_train.current_tau(args, stage=2, progress=0.0), 0.01, places=7)
        self.assertAlmostEqual(v2_train.current_tau(self.args("--tau", "0.03"), stage=1, progress=0.5), 0.03, places=7)

        # Partial tau-start without tau-end must raise ValueError.
        with self.assertRaisesRegex(ValueError, "tau-start"):
            v2_train._check_args(self.args("--data", str(self.dir / "x.mdsx2"), "--tau-start", "0.04"))

        # adv_weight_scale on: high spread (clamped 3.0), moderate spread, zero spread (0.35),
        # 1-searched-action (keeps unsearched_weight), 0-searched-action (keeps unsearched_weight).
        rows = [
            [(0.90, 0.0, 64, 0, 0.5), (0.30, 0.0, 64, 1, 0.5)],  # spread 0.60 -> 0.35 + 15 = clamp 3.0
            [(0.54, 0.0, 64, 0, 0.5), (0.50, 0.0, 64, 1, 0.5)],  # spread 0.04 -> 0.35 + 1.0 = 1.35
            [(0.50, 0.0, 64, 0, 0.5), (0.50, 0.0, 64, 1, 0.5)],  # spread 0.00 -> 0.35
            [(0.60, 0.0, 64, 0, 1.0)],                           # 1 legal/searched action -> unsearched_weight (0.25)
            [(0.00, 0.0, 0, 0, 0.5), (0.00, 0.0, 0, 1, 0.5)],    # unsearched -> unsearched_weight (0.25)
        ]
        batch = self.batch(rows, chosen=[0, 0, 0, 0, 0])
        out = v2_train.OutputV2(torch.zeros(5, 2), torch.zeros(5, 64), torch.zeros(5, 2))
        _, total_w = v2_train.losses(out, batch, self.args("--adv-weight-scale", "0.04", "--unsearched-weight", "0.25"))["policy"]
        self.assertAlmostEqual(float(total_w), 3.0 + 1.35 + 0.35 + 0.25 + 0.25, places=5)

    def test_teacher_policy_kl_zero_nan_on_single_legal_action(self) -> None:
        student = torch.tensor([[0.7, MASKED, MASKED], [0.2, -0.5, 0.4]], requires_grad=True)
        teacher = torch.tensor([[1.3, MASKED, MASKED], [0.8, 0.1, -0.3]])
        mask = torch.tensor([[True, False, False], [True, True, True]])
        kl = v2_train.teacher_policy_kl(student, teacher, mask, temp=1.5)
        self.assertEqual(float(kl[0]), 0.0)
        self.assertGreater(float(kl[1]), 0.0)
        kl.sum().backward()
        self.assertTrue(torch.isfinite(student.grad).all())
        self.assertEqual(float(student.grad[0, 0]), 0.0)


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
            frozen = name.split(".")[0] in ("trunk", "value_head", "belief_head", "aux_head")
            for model in (ship, last):
                if frozen:
                    self.assertTrue(torch.equal(before, model.state_dict()[name]), name)
            if not torch.equal(before, last.state_dict()[name]):
                changed.add(name.split(".")[0])
        self.assertEqual(changed, {"state_proj", "act_proj", "scorer", *FUSION})
        rows = [json.loads(line) for line in (args.out / "train-v2.jsonl").read_text().splitlines()
                if '"stage1"' in line]
        self.assertEqual(len(rows), 5)
        self.assertEqual(first["metrics"]["val_brier"], min(row["val_brier"] for row in rows))
        for row in rows:
            self.assertIn("val_brier_clean", row)
            self.assertIn("val_policy_entropy", row)
            self.assertIsNotNone(row["val_policy_entropy"])
            self.assertGreaterEqual(row["val_policy_entropy"], 0.0)
        with self.assertRaisesRegex(ValueError, "--resume"):
            v2_train.run(args)

    def test_aux_weight_zero_disables_aux_head_and_clean_brier_logged(self) -> None:
        args = self.args(*self.data(40), "--epochs", "1", "--aux-weight", "0.0")
        v2_train.run(args)
        model, _ = load_checkpoint(args.out / "last.pt", CPU)
        # With --aux-weight 0.0, aux_head never receives a gradient so its output layer stays zero.
        self.assertEqual(int(model.aux_head[-1].weight.count_nonzero()), 0)
        self.assertEqual(int(model.aux_head[-1].bias.count_nonzero()), 0)
        rows = self._rows(args.out, "stage1")
        self.assertTrue(all("val_brier_clean" in r and "val_policy_entropy" in r for r in rows))
        self.assertTrue(all("train_aux" not in r for r in rows))

    def test_val_brier_clean_excludes_spoiled_prefixes(self) -> None:
        # 20 games: half clean (winner=0), half explored on turn 2 (winner=1, turn 1 spoiled, turn 3 clean tail).
        blobs = []
        for g in range(20):
            if g % 2 == 0:
                for t in (1, 2, 3):
                    blobs.append(pack_record(
                        np.zeros(256), np.zeros((2, 64)), np.zeros((2, 5)), np.zeros(2, v2.SEARCH),
                        np.full(2, 0.5), game_id=g, turn=t, seat=0, winner=0, flags=0, root_value=[0.5, 0.5, 0, 0]))
            else:
                for t, f in ((1, 0), (2, v2.EXPLORED), (3, 0)):
                    blobs.append(pack_record(
                        np.zeros(256), np.zeros((2, 64)), np.zeros((2, 5)), np.zeros(2, v2.SEARCH),
                        np.full(2, 0.5), game_id=g, turn=t, seat=0, winner=1, flags=f, root_value=[0.5, 0.5, 0, 0]))
        path = write_shard(self.dir / "clean_brier.mdsx2", "no_mercy", 2, blobs)
        data = ShardDataset.open([path], self.dir)
        model = DealSuphxNetV2(ModelConfigV2(2, **SMALL)).eval()
        with torch.no_grad():
            model.value_head[-1].weight.zero_()
            model.value_head[-1].bias.copy_(torch.tensor([2.0, 0.0]))
        row = v2_train.validate(model, data, np.arange(len(data)), self.args("--data", str(path)), CPU)
        p0 = float(torch.tensor([2.0, 0.0]).softmax(0)[0])
        # All non-explored rows: 30 clean winner=0 + 20 (turns 1 & 3) winner=1.
        want_all = (30 * (p0 - 1.0) ** 2 + 20 * (p0 - 0.0) ** 2) / 50
        # Unspoiled rows only: 30 clean winner=0 + 10 (turn 3 clean tails) winner=1.
        want_clean = (30 * (p0 - 1.0) ** 2 + 10 * (p0 - 0.0) ** 2) / 40
        self.assertAlmostEqual(row["val_brier"], want_all, places=6)
        self.assertAlmostEqual(row["val_brier_clean"], want_clean, places=6)
        self.assertNotAlmostEqual(row["val_brier"], row["val_brier_clean"], places=3)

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

    def test_resume_rejects_legacy_checkpoint_schema(self) -> None:
        data = self.data(30)
        args = self.args(*data, "--epochs", "1", "--stage2-policy-epochs", "1", "--out", str(self.dir / "legacy"))
        v2_train.run(args)
        last = args.out / "last.pt"
        for stage in (1, 2):
            with self.subTest(stage=stage):
                payload = torch.load(last, map_location="cpu", weights_only=True)
                payload["training"]["state"]["stage"] = stage
                payload["training"]["fingerprint"].pop("trainer_schema_version", None)
                payload["training"]["fingerprint"].pop("aux_weight", None)
                payload["training"]["fingerprint"].pop("mask_spoiled_outcomes", None)
                if stage == 1:
                    payload["state"] = {k: v for k, v in payload["state"].items() if k.split(".")[0] not in AUX}
                torch.save(payload, last)
                resume_args = self.args(*data, "--epochs", "1", "--stage2-policy-epochs", "1",
                                        "--out", str(self.dir / "legacy"), "--resume")
                with self.assertRaisesRegex(ValueError, "trainer_schema_version"):
                    v2_train.run(resume_args)

    def test_resume_needs_the_same_shards_in_order(self) -> None:
        def shard(name: str, winner: int, first_game: int = 0) -> Path:
            blobs = [pack_record(np.zeros(256), np.zeros((2, 64)), np.zeros((2, 5)), np.zeros(2, v2.SEARCH),
                                 np.full(2, 0.5), game_id=first_game + i, winner=winner) for i in range(40)]
            return write_shard(self.dir / name, "no_mercy", 2, blobs)

        a, b = shard("a.mdsx2", 0, first_game=0), shard("b.mdsx2", 1, first_game=40)
        self.assertEqual(a.stat().st_size, b.stat().st_size)

        def train(*paths: Path) -> None:
            v2_train.run(self.args("--data", *map(str, paths), "--epochs", "1", "--resume"))

        train(a, b)
        with self.assertRaisesRegex(ValueError, "changed: shards$"):
            train(b, a)
        with self.assertRaisesRegex(ValueError, "changed: shards$"):
            train(a, shard("c.mdsx2", 1, first_game=40))
        moved = self.dir / "moved"
        moved.mkdir()
        train(shutil.copy(a, moved), shutil.copy(b, moved))
        shard("b.mdsx2", 0, first_game=40)
        with self.assertRaisesRegex(ValueError, "changed: shards$"):
            train(a, b)

    def _assert_same_weights(self, one: Path, two: Path) -> None:
        for name in ("last", "best_value", "best_ship"):
            a, b = (load_checkpoint(out / f"{name}.pt", CPU)[0].state_dict() for out in (one, two))
            for key, value in a.items():
                self.assertTrue(torch.equal(value, b[key]), f"{name} {key}")

    def _rows(self, out: Path, kind: str) -> list:
        rows = [json.loads(line) for line in (out / "train-v2.jsonl").read_text().splitlines()]
        return [row for row in rows if row["kind"] == kind]

    def test_signals_save_and_resume_changes_nothing(self) -> None:
        common = [*self.data(), "--epochs", "2", "--stage2-policy-epochs", "1"]
        whole = self.args(*common, "--out", str(self.dir / "whole"))
        v2_train.run(whole)
        step, validate = v2_train.Trainer._step, v2_train.validate
        for name in ("SIGINT", "SIGTERM", "SIGBREAK"):
            if not hasattr(signal, name):
                continue
            number = getattr(signal, name)
            with self.subTest(name):
                before = signal.getsignal(number)
                parts = self.args(*common, "--out", str(self.dir / name), "--resume")

                def step_then_signal(trainer: v2_train.Trainer, *args: object) -> None:
                    step(trainer, *args)
                    if trainer.steps == 3:
                        signal.raise_signal(number)
                        signal.raise_signal(number)

                with mock.patch.object(v2_train.Trainer, "_step", step_then_signal):
                    self.assertEqual(v2_train.run(parts), parts.out / "last.pt")
                paused = self._rows(parts.out, "paused")
                self.assertEqual([(row["step"], row["reason"]) for row in paused], [(3, name)])
                self.assertIs(signal.getsignal(number), before)

                def signal_in_validation(*args: object) -> object:
                    signal.raise_signal(number)
                    return validate(*args)

                with mock.patch.object(v2_train, "validate", signal_in_validation):
                    v2_train.run(parts)
                self.assertEqual(len(self._rows(parts.out, "paused")), 2)
                self.assertFalse(load_checkpoint(parts.out / "last.pt", CPU)[1]["training"]["state"]["evaluated"])
                v2_train.run(parts)
                self.assertEqual(len(self._rows(parts.out, "done")), 1)
                self._assert_same_weights(whole.out, parts.out)

    def test_timed_saves_survive_a_kill(self) -> None:
        common = [*self.data(), "--epochs", "2", "--stage2-policy-epochs", "1"]
        whole = self.args(*common, "--out", str(self.dir / "whole"))
        v2_train.run(whole)
        parts = self.args(*common, "--out", str(self.dir / "parts"), "--resume", "--save-every-minutes", "1e-9")
        step = v2_train.Trainer._step

        def die(trainer: v2_train.Trainer, *args: object) -> None:
            if trainer.steps == 4:
                raise MemoryError
            step(trainer, *args)

        # On Windows a whole step can fit inside one monotonic clock tick.
        clock = SimpleNamespace(monotonic=time.perf_counter)
        with (mock.patch.object(v2_train, "time", clock), mock.patch.object(v2_train.Trainer, "_step", die),
              self.assertRaises(MemoryError)):
            v2_train.run(parts)
        self.assertEqual(load_checkpoint(parts.out / "last.pt", CPU)[1]["training"]["state"]["batch"], 4)
        v2_train.run(parts)
        self._assert_same_weights(whole.out, parts.out)

    def test_a_signal_while_loading_exits_cleanly(self) -> None:
        def scan(*_: object) -> None:
            signal.raise_signal(signal.SIGINT)

        args = self.args(*self.data(10))
        with mock.patch.object(v2_dataset, "_scan", scan):
            v2_train.run(args)
        self.assertFalse((args.out / "last.pt").exists())

    def test_a_real_signal_ends_the_process_with_code_0(self) -> None:
        out = self.dir / "run"
        command = [sys.executable, "-m", "python.suphx.cli", "train-v2", *self.data(200), "--out", str(out),
                   "--device", "cpu", "--epochs", "100000", "--batch-size", "32", "--resume"]
        group = {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == "nt" else {}
        child = subprocess.Popen(command, cwd=PROJECT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                 **group)
        self.addCleanup(child.stdout.close)
        self.addCleanup(child.kill)
        deadline = time.monotonic() + 60
        while not (out / "last.pt").exists() and child.poll() is None and time.monotonic() < deadline:
            time.sleep(0.05)
        time.sleep(0.3)
        sent = time.monotonic()
        child.send_signal(signal.CTRL_BREAK_EVENT if os.name == "nt" else signal.SIGTERM)
        text = child.communicate(timeout=30)[0]
        self.assertEqual(child.returncode, 0, text)
        self.assertLess(time.monotonic() - sent, 5.0)
        row = self._rows(out, "paused")[0]
        self.assertEqual(row["reason"], "SIGBREAK" if os.name == "nt" else "SIGTERM")
        self.assertGreater(row["step"], 0)
        state = load_checkpoint(out / "last.pt", CPU)[1]["training"]["state"]
        self.assertEqual((state["epoch"], state["batch"]), (row["epoch"], row["step"]))

    def test_saving_waits_for_a_locked_file(self) -> None:
        model, path = DealSuphxNetV2(ModelConfigV2(2, **SMALL)), self.dir / "a.pt"
        replace, tries = os.replace, itertools.count()

        def locked(*args: object) -> None:
            if next(tries) < 2:
                raise PermissionError
            replace(*args)

        with mock.patch.object(os, "replace", locked):
            save_checkpoint(path, model, {}, {})
        load_checkpoint(path, CPU)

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
                missing, unexpected = rust_view.load_state_dict(state, strict=False)
                self.assertEqual(unexpected, [])
                self.assertTrue(all(k.split(".")[0] in AUX for k in missing))
                gaps = compare(rust_view, model)
                self.assertLess(max(gaps.values()), 1e-6)

    def test_it_learns(self) -> None:
        args = self.args(*self.data(150), "--epochs", "8", "--lr", "3e-3")
        v2_train.run(args)
        rows = [json.loads(line) for line in (args.out / "train-v2.jsonl").read_text().splitlines()]
        rows = [row for row in rows if row["kind"] == "stage1"]
        self.assertLess(rows[-1]["val_policy"], 0.8 * rows[0]["val_policy"])
        self.assertLess(min(row["val_brier"] for row in rows), 0.8 * rows[0]["val_brier"])

    def test_mdsx3_two_stage_warm_start_resume_and_obs_dim_mismatch(self) -> None:
        s3 = write_synthetic(self.dir / "d3.mdsx3", games=60, seed=9, obs_dim=v2.OBS_DIM_V3)
        parent = random_fusion(DealSuphxNetV2(ModelConfigV2(2, **SMALL)))
        with torch.no_grad():
            parent.trunk[0].weight.normal_()
        init = self.dir / "parent.mdsw2"
        init.write_bytes(v2_export.pack(parent.state_dict(), parent.config, "no_mercy", "fp32"))

        common = ["--data", str(s3), "--init", str(init), "--epochs", "2", "--stage2-policy-epochs", "1"]
        whole = self.args(*common, "--out", str(self.dir / "whole3"))
        self.assertEqual(v2_train.run(whole), whole.out / "best_ship.pt")

        value, _ = load_checkpoint(whole.out / "best_value.pt", CPU)
        ship, _ = load_checkpoint(whole.out / "best_ship.pt", CPU)
        last, payload = load_checkpoint(whole.out / "last.pt", CPU)
        self.assertEqual((value.config.obs_dim, ship.config.obs_dim, last.config.obs_dim), (304, 304, 304))
        self.assertEqual(payload["training"]["state"]["stage"], 2)
        self.assertEqual(payload["training"]["fingerprint"]["obs_dim"], v2.OBS_DIM_V3)
        for name, before in value.state_dict().items():
            if name.split(".")[0] in ("trunk", "value_head", "belief_head", "aux_head"):
                self.assertTrue(torch.equal(before, ship.state_dict()[name]), name)

        # Pause/resume on MDSX3 produces identical weights.
        parts = self.args(*common, "--out", str(self.dir / "parts3"), "--resume")

        def tired(trainer: v2_train.Trainer, needed: float = 0.0) -> bool:
            return trainer.steps >= 3

        with mock.patch.object(v2_train.Trainer, "_out_of_time", tired):
            for _ in range(40):
                v2_train.run(parts)
                if '"done"' in (parts.out / "train-v2.jsonl").read_text():
                    break
        self._assert_same_weights(whole.out, parts.out)

        # Resuming a 256-dim checkpoint on 304-dim shards must fail fast mentioning obs_dim.
        s2 = write_synthetic(self.dir / "d2.mdsx2", games=40, seed=5, obs_dim=v2.OBS_DIM_V2)
        run2 = self.args("--data", str(s2), "--epochs", "1", "--out", str(self.dir / "run2"))
        v2_train.run(run2)
        bad_resume = self.args("--data", str(s3), "--epochs", "1", "--out", str(self.dir / "run2"), "--resume")
        with self.assertRaisesRegex(ValueError, "obs_dim"):
            v2_train.run(bad_resume)

        # Pre-v3 256-dim checkpoint (no obs_dim in saved fingerprint) still resumes on 256-dim shards, fails on 304-dim.
        last2 = self.dir / "run2" / "last.pt"
        p2 = torch.load(last2, map_location="cpu", weights_only=True)
        p2["training"]["fingerprint"].pop("obs_dim", None)
        torch.save(p2, last2)
        v2_train.run(self.args("--data", str(s2), "--epochs", "1", "--out", str(self.dir / "run2"), "--resume"))
        p2 = torch.load(last2, map_location="cpu", weights_only=True)
        p2["training"]["fingerprint"].pop("obs_dim", None)
        torch.save(p2, last2)
        with self.assertRaisesRegex(ValueError, "obs_dim"):
            v2_train.run(bad_resume)

    def test_ema_tracking_eval_save_and_resume_continuity(self) -> None:
        data = self.data(50)
        common = [*data, "--epochs", "2", "--stage2-policy-epochs", "1", "--ema-decay", "0.95", "--lr", "3e-3"]
        whole = self.args(*common, "--out", str(self.dir / "ema_whole"))
        v2_train.run(whole)

        last, last_payload = load_checkpoint(whole.out / "last.pt", CPU)
        best_val, _ = load_checkpoint(whole.out / "best_value.pt", CPU)
        best_ship, _ = load_checkpoint(whole.out / "best_ship.pt", CPU)
        ema_state = last_payload["training"]["ema_state"]
        ema_steps = last_payload["training"]["ema_steps"]
        self.assertIsNotNone(ema_state)
        self.assertGreater(ema_steps, 0)
        # Live weights in last.pt must differ from EMA shadow weights on trained policy layers.
        self.assertFalse(torch.equal(last.state_dict()["scorer.4.weight"], ema_state["scorer.4.weight"]))
        # Frozen layers in best_ship.pt must match best_value.pt exactly (zero EMA drift on frozen params).
        for name, before in best_val.state_dict().items():
            if name.split(".")[0] in ("trunk", "value_head", "belief_head", "aux_head"):
                self.assertTrue(torch.equal(before, best_ship.state_dict()[name]), name)

        # Verify analytical EMA warmup ramp mu_t = min(decay, (1 + step) / (10 + step)) and validate() using EMA.
        shard = ShardDataset.open([Path(data[1])], self.dir / "cache")
        model = DealSuphxNetV2(ModelConfigV2(2, **SMALL))
        args = self.args(*data, "--epochs", "1", "--ema-decay", "0.9", "--lr", "1e-2", "--out", str(self.dir / "ema_unit"))
        trainer = v2_train.Trainer(args, shard, model, {"ruleset": "no_mercy"}, CPU, time.monotonic(),
                                   v2_train.StopSignals())
        batch = next(shard.plan(trainer.train_rows, 64, (0,)).batches(CPU))
        expected_ema = {k: v.detach().clone() for k, v in model.state_dict().items()}
        for step_idx in range(1, 4):
            trainer._step(batch, 0.1 * step_idx)
            mu = min(0.9, (1.0 + step_idx) / (10.0 + step_idx))
            for k, v in model.state_dict().items():
                if v.is_floating_point():
                    expected_ema[k].lerp_(v.detach(), 1.0 - mu)
                else:
                    expected_ema[k].copy_(v.detach())
        self.assertEqual(trainer.ema_steps, 3)
        for k in expected_ema:
            torch.testing.assert_close(trainer.ema_state[k], expected_ema[k], atol=1e-6, rtol=1e-6)
        # _evaluate() must evaluate EMA weights and restore live weights afterward.
        live_before_eval = {k: v.detach().clone() for k, v in model.state_dict().items()}
        seen_weights: list[torch.Tensor] = []
        real_val = v2_train.validate

        def spy_val(m: DealSuphxNetV2, *a: object, **kw: object) -> object:
            seen_weights.append(m.state_dict()["scorer.4.weight"].detach().clone())
            return real_val(m, *a, **kw)

        with mock.patch.object(v2_train, "validate", spy_val):
            self.assertTrue(trainer._evaluate())
        self.assertTrue(torch.equal(seen_weights[0], trainer.ema_state["scorer.4.weight"]))
        self.assertTrue(torch.equal(model.state_dict()["scorer.4.weight"], live_before_eval["scorer.4.weight"]))
        saved_best, _ = load_checkpoint(args.out / "best_joint.pt", CPU)
        self.assertTrue(torch.equal(saved_best.state_dict()["scorer.4.weight"], trainer.ema_state["scorer.4.weight"]))

        # Pause and --resume across Stage 1 and Stage 2 must match whole EMA run bit-for-bit.
        parts = self.args(*common, "--out", str(self.dir / "ema_parts"), "--resume")

        def tired(tr: v2_train.Trainer, needed: float = 0.0) -> bool:
            return tr.steps >= 3

        with mock.patch.object(v2_train.Trainer, "_out_of_time", tired):
            for _ in range(40):
                v2_train.run(parts)
                if '"done"' in (parts.out / "train-v2.jsonl").read_text():
                    break
        self._assert_same_weights(whole.out, parts.out)
        p_whole = load_checkpoint(whole.out / "last.pt", CPU)[1]["training"]
        p_parts = load_checkpoint(parts.out / "last.pt", CPU)[1]["training"]
        self.assertEqual(p_whole["ema_steps"], p_parts["ema_steps"])
        for k, v in p_whole["ema_state"].items():
            self.assertTrue(torch.equal(v, p_parts["ema_state"][k]), k)

    def test_value_head_optimizer_group_stage1_and_stage2(self) -> None:
        data = self.data(30)
        shard = ShardDataset.open([Path(data[1])], self.dir / "cache")
        model = DealSuphxNetV2(ModelConfigV2(2, **SMALL))
        args = self.args(*data, "--lr", "2e-3", "--weight-decay", "0.02",
                         "--value-weight-decay", "0.10", "--value-lr-scale", "0.5",
                         "--out", str(self.dir / "vopt"))
        trainer = v2_train.Trainer(args, shard, model, {"ruleset": "no_mercy"}, CPU, time.monotonic(),
                                   v2_train.StopSignals())
        self.assertEqual(len(trainer.optimizer.param_groups), 2)
        by_name = {g["group_name"]: g for g in trainer.optimizer.param_groups}
        self.assertAlmostEqual(by_name["main"]["weight_decay"], 0.02)
        self.assertAlmostEqual(by_name["value_head"]["weight_decay"], 0.10)
        self.assertAlmostEqual(by_name["value_head"]["lr"], 1e-3)
        self.assertEqual(len(by_name["value_head"]["params"]), len(list(model.value_head.parameters())))

        batch = next(shard.plan(trainer.train_rows, 32, (0,)).batches(CPU))
        trainer._step(batch, 0.5)
        self.assertAlmostEqual(by_name["value_head"]["lr"], 0.5 * by_name["main"]["lr"], places=9)

        # Stage 2 freezes value_head -> only 1 optimizer param group remains.
        model.freeze_for_policy()
        trainer.state["stage"] = 2
        opt2 = trainer._optimizer()
        self.assertEqual(len(opt2.param_groups), 1)
        self.assertEqual(opt2.param_groups[0]["group_name"], "main")

    def test_teacher_to_student_distillation_on_mdsx3(self) -> None:
        s3 = write_synthetic(self.dir / "distill3.mdsx3", games=80, seed=31, obs_dim=v2.OBS_DIM_V3)
        # Build a larger teacher (hidden=64, blocks=2, act_hidden=32, obs_dim=304) with non-trivial weights.
        teacher_cfg = ModelConfigV2(2, hidden=64, num_blocks=2, act_hidden=32, obs_dim=v2.OBS_DIM_V3)
        teacher = random_fusion(DealSuphxNetV2(teacher_cfg))
        with torch.no_grad():
            for head in (teacher.scorer, teacher.value_head, teacher.belief_head):
                head[-1].weight.normal_(std=0.2)
        teacher_pt = self.dir / "teacher_v3.pt"
        save_checkpoint(teacher_pt, teacher, {"ruleset": "no_mercy"}, {})
        teacher_before = {k: v.clone() for k, v in teacher.state_dict().items()}

        # Train a smaller student (hidden=32, blocks=1, act_hidden=16) with distillation + Gen 3 flags.
        args = self.args(
            "--data", str(s3), "--out", str(self.dir / "student_run"),
            "--teacher-ckpt", str(teacher_pt), "--distill-alpha", "0.6", "--distill-temp", "1.5",
            "--td-lambda", "0.85", "--game-length-weight", "inv_sqrt",
            "--value-dropout", "0.1", "--value-weight-decay", "0.05", "--value-lr-scale", "0.5",
            "--value-label-smoothing", "0.03", "--tau-start", "0.04", "--tau-end", "0.02",
            "--adv-weight-scale", "0.04", "--ema-decay", "0.95",
            "--epochs", "4", "--lr", "5e-3",
        )
        v2_train.run(args)
        rows = self._rows(args.out, "stage1")
        self.assertGreaterEqual(len(rows), 4)
        self.assertLess(rows[-1]["val_policy"], rows[0]["val_policy"])
        self.assertLess(rows[-1]["val_total"], rows[0]["val_total"])

        # Teacher checkpoint must never be modified and obs_dim mismatch must be rejected.
        reloaded_teacher, _ = load_checkpoint(teacher_pt, CPU)
        for k, v in teacher_before.items():
            self.assertTrue(torch.equal(v, reloaded_teacher.state_dict()[k]))

        s2 = write_synthetic(self.dir / "mismatch2.mdsx2", games=20, seed=3, obs_dim=v2.OBS_DIM_V2)
        with self.assertRaisesRegex(ValueError, "obs_dim"):
            v2_train.run(self.args("--data", str(s2), "--out", str(self.dir / "bad_distill"),
                                   "--teacher-ckpt", str(teacher_pt), "--epochs", "1"))

    def test_compile_unwrapped_checkpoint_save_and_fallback(self) -> None:
        class FakeCompiled(torch.nn.Module):
            def __init__(self, inner: DealSuphxNetV2) -> None:
                super().__init__()
                self._orig_mod = inner

            def forward(self, *a: object, **kw: object) -> object:
                return self._orig_mod(*a, **kw)

        raw = DealSuphxNetV2(ModelConfigV2(2, **SMALL))
        wrapped = FakeCompiled(raw)
        self.assertTrue(all(k.startswith("_orig_mod.") for k in wrapped.state_dict()))

        ckpt = self.dir / "unwrapped.pt"
        save_checkpoint(ckpt, wrapped, {"ruleset": "no_mercy"}, {})
        payload = torch.load(ckpt, map_location="cpu", weights_only=True)
        self.assertFalse(any(k.startswith("_orig_mod.") for k in payload["state"]))
        loaded, _ = load_checkpoint(ckpt, CPU)
        for k, v in raw.state_dict().items():
            self.assertTrue(torch.equal(v, loaded.state_dict()[k]), k)

        # Trainer with --compile mocked to FakeCompiled must save clean checkpoints and load them back.
        data = self.data(30)
        args = self.args(*data, "--epochs", "1", "--compile", "--out", str(self.dir / "compiled_run"))
        with mock.patch.object(v2_train, "maybe_compile", side_effect=lambda m, en, dev: FakeCompiled(m)):
            v2_train.run(args)
        for name in ("last.pt", "best_joint.pt", "best_value.pt"):
            p = torch.load(args.out / name, map_location="cpu", weights_only=True)
            self.assertFalse(any(k.startswith("_orig_mod.") for k in p["state"]), name)
            load_checkpoint(args.out / name, CPU)

        # Fallback when torch.compile raises on CUDA.
        with mock.patch.object(torch, "compile", side_effect=RuntimeError("no triton")):
            got = v2_train.maybe_compile(raw, True, torch.device("cuda"))
        self.assertIs(got, raw)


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
            self.assertFalse(any(k.split(".")[0] in AUX for k in state))
            for name, value in state.items():
                orig = model.state_dict()[name]
                step = orig.abs().amax(-1, keepdim=True) / 127 if orig.dim() == 2 else torch.zeros(1)
                limit = {"fp32": 0.0, "fp16": 1e-3, "int8": float(step.max()) * 0.501}[quant]
                self.assertLessEqual(float((value - orig).abs().max()), limit, name)
            again = DealSuphxNetV2(config)
            missing, unexpected = again.load_state_dict(state, strict=False)
            self.assertEqual(unexpected, [])
            self.assertTrue(all(k.split(".")[0] in AUX for k in missing))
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

    def test_cli_fast_rollout_and_cfr_lab_dispatch(self) -> None:
        with contextlib.redirect_stdout(io.StringIO()) as help_out:
            with self.assertRaises(SystemExit) as exited:
                cli.main(["fast-rollout", "--help"])
        self.assertEqual(exited.exception.code, 0)
        self.assertIn("--shards", help_out.getvalue())
        self.assertIn("--state-hidden", help_out.getvalue())

        with mock.patch.object(cli.fast_rollout, "main", return_value=0) as mocked_fr:
            self.assertEqual(cli.main(["fast-rollout", "--smoke", "--out", str(self.dir / "fr")]), 0)
        mocked_fr.assert_called_once_with(["--smoke", "--out", str(self.dir / "fr")])

        with contextlib.redirect_stdout(io.StringIO()) as cfr_help:
            with self.assertRaises(SystemExit) as exited:
                cli.main(["cfr-lab", "--help"])
        self.assertEqual(exited.exception.code, 0)
        self.assertIn("--iterations", cfr_help.getvalue())
        self.assertIn("--json", cfr_help.getvalue())

        @dataclasses.dataclass(frozen=True)
        class FakeRegime:
            name: str
            dcfr_exploitability: float
            ev_gain_vs_br_pp: float

        @dataclasses.dataclass(frozen=True)
        class FakeSummary:
            regimes: tuple[FakeRegime, ...]
            mean_ev_gain_vs_br_pp: float
            max_dcfr_exploitability: float

        fake_summary = FakeSummary(
            regimes=(FakeRegime(name="1-JSN bait", dcfr_exploitability=1e-4, ev_gain_vs_br_pp=4.25),),
            mean_ev_gain_vs_br_pp=4.25,
            max_dcfr_exploitability=1e-4,
        )
        seen_iters: list[int] = []

        def fake_compare(*, iterations: int = 200) -> FakeSummary:
            seen_iters.append(iterations)
            return fake_summary

        fake_lab = SimpleNamespace(
            compare_determinized_vs_dcfr=fake_compare,
            format_benchmark_report=lambda s: f"DCFR report: +{s.mean_ev_gain_vs_br_pp:.2f} pp",
        )
        with mock.patch.object(cli, "_load_cfr_subgame_lab", return_value=fake_lab):
            with contextlib.redirect_stdout(io.StringIO()) as json_stdout:
                self.assertEqual(cli.main(["cfr-lab", "--json"]), 0)
            parsed = json.loads(json_stdout.getvalue())
            self.assertEqual(parsed["mean_ev_gain_vs_br_pp"], 4.25)
            self.assertEqual(parsed["regimes"][0]["name"], "1-JSN bait")

            out_json = self.dir / "cfr_summary.json"
            with contextlib.redirect_stdout(io.StringIO()) as report_stdout:
                self.assertEqual(cli.main(["cfr-lab", "--iterations", "25", "--json", str(out_json)]), 0)
            self.assertIn("DCFR report: +4.25 pp", report_stdout.getvalue())
            self.assertEqual(json.loads(out_json.read_text()), parsed)
        self.assertEqual(seen_iters, [200, 25])

        missing = ModuleNotFoundError("no module", name=f"{cli.__package__}.cfr_subgame_lab")
        with mock.patch.object(cli.importlib, "import_module", side_effect=missing):
            with self.assertRaisesRegex(RuntimeError, "cfr_subgame_lab"):
                cli.main(["cfr-lab", "--json"])

    def test_mdsw3_export_read_and_check_parity(self) -> None:
        model = random_fusion(DealSuphxNetV2(ModelConfigV2(2, obs_dim=v2.OBS_DIM_V3)))
        with torch.no_grad():
            model.trunk[0].weight.normal_(std=0.05)
        d, h = 192, 384
        extra = 4 * (d * 44 + d + 11 * d + 11 * d + 32 * d + d * 8 + d)
        sizes = {}
        for quant, code in (("fp32", 0), ("fp16", 1), ("int8", 2)):
            with self.subTest(quant=quant):
                data = v2_export.pack(model.state_dict(), model.config, "no_mercy", quant)
                self.assertEqual(struct.unpack_from("<5s4B3x6I", data),
                                 (b"MDSW3", 3, 1, 2, code, 304, 64, 64, h, 4, d))
                sizes[quant] = len(data)
                config, meta, state = v2_export.read_weights(data)
                self.assertEqual((config.num_players, config.obs_dim, meta["version"], meta["ruleset"], meta["quant"]),
                                 (2, 304, 3, "no_mercy", quant))
                self.assertFalse(any(k.split(".")[0] in AUX for k in state))
                self.assertEqual(tuple(state["trunk.0.weight"].shape), (h, 304))
                for name, value in state.items():
                    orig = model.state_dict()[name]
                    step = orig.abs().amax(-1, keepdim=True) / 127 if orig.dim() == 2 else torch.zeros(1)
                    limit = {"fp32": 0.0, "fp16": 1e-3, "int8": float(step.max()) * 0.501}[quant]
                    self.assertLessEqual(float((value - orig).abs().max()), limit, name)
                again = DealSuphxNetV2(config)
                load_state_compat(again, state)
                gaps = compare(again, model)
                self.assertLess(max(gaps.values()), {"fp32": 1e-7, "fp16": 1e-3, "int8": 2e-2}[quant])
                # Mismatched (magic, version, obs_dim) headers must be rejected.
                bad_v2_magic = struct.pack("<5s4B3x6I", b"MDSW2", 2, 1, 2, code, 304, 64, 64, h, 4, d) + data[36:]
                bad_v3_obs = struct.pack("<5s4B3x6I", b"MDSW3", 3, 1, 2, code, 256, 64, 64, h, 4, d) + data[36:]
                bad_v3_ver = struct.pack("<5s4B3x6I", b"MDSW3", 2, 1, 2, code, 304, 64, 64, h, 4, d) + data[36:]
                for broken in (data[:-1], data + b"\0", bad_v2_magic, bad_v3_obs, bad_v3_ver):
                    with self.assertRaises(ValueError):
                        v2_export.read_weights(broken)
        linear = [(304, h), *[(h, h)] * 8, (h, h // 2), (h // 2, 64), (h + 64, d), (d, d), (64, d), (d, d),
                  (3 * d, d // 2), (d // 2, 1), (h, h // 2), (h // 2, 2)]
        norms = 2 * 4 * (h * 6 + 3 * d)
        self.assertEqual(sizes["int8"], 36 + sum(a * b + 8 * b for a, b in linear) + norms + extra)
        self.assertEqual(sizes["fp32"], 36 + sum(4 * (a * b + b) for a, b in linear) + norms + extra)

        # CLI export-v2 + check-v2 round-trip on MDSX3 + 304-dim checkpoint + MDSW3.
        s3 = write_synthetic(self.dir / "c3.mdsx3", games=30, seed=13, obs_dim=v2.OBS_DIM_V3)
        ckpt = self.dir / "v3_small.pt"
        small = random_fusion(DealSuphxNetV2(ModelConfigV2(2, obs_dim=v2.OBS_DIM_V3, **SMALL)))
        save_checkpoint(ckpt, small, {"ruleset": "no_mercy"}, {})
        weights = self.dir / "v3_small.mdsw3"
        self.assertEqual(cli.main(["export-v2", str(ckpt), str(weights), "--quant", "int8"]), 0)
        self.assertEqual(cli.main(["check-v2", "--data", str(s3), "--weights", str(weights),
                                   "--checkpoint", str(ckpt)]), 0)


class ScorecardTest(Case):
    def shard(self, name: str = "s.mdsx2", games: int = 40) -> Path:
        """Every phase in turn: main, respond, pay, settle (a main turn with a debt), discard, pick a card."""
        rng, records = np.random.default_rng(5), []
        for game in range(games):
            for i, slot in enumerate((0, 1, 2, 0, 7, 3)):
                obs, acts = rng.random(256), rng.random((3, 64)) * 0.4
                obs[8:16] = np.arange(8) == slot
                acts[1, v2_scorecard.SETTLE_DEBT] = float(i == 3)
                search = np.array([(q, 0.02, 32, k) for k, q in enumerate(rng.random(3))], v2.SEARCH)
                records.append(pack_record(
                    obs, acts, np.zeros((3, 5)), search, np.full(3, 1 / 3), game_id=game, chosen=0, winner=game % 2,
                    flags=v2.SEARCHED | v2.TIGHT_RACE * (i == 1), belief=int(rng.integers(2**32)),
                    belief_mask=0xFFFF, root_value=[0.5, 0.5, 0, 0]))
        return write_shard(self.dir / name, "no_mercy", 2, records)

    def score(self, *extra: str) -> dict:
        parser = argparse.ArgumentParser()
        v2_scorecard.add_args(parser)
        with contextlib.redirect_stdout(io.StringIO()) as text:
            result = v2_scorecard.run(parser.parse_args([*extra, "--device", "cpu"]))
        self.text = text.getvalue()
        return result

    def models(self) -> list:
        old = DealSuphxNet(ModelConfig(2, **SMALL)).eval()
        base, new = self.dir / "v1.mdsw", self.dir / "run" / "best_ship.pt"
        base.write_bytes(export_weights.pack(old.state_dict(), old.config, "no_mercy", "fp32"))
        model = random_fusion(DealSuphxNetV2(ModelConfigV2(2, **SMALL)))
        with torch.no_grad():
            for head in (model.scorer, model.value_head, model.belief_head):
                head[-1].weight.normal_(std=0.5)
        save_checkpoint(new, model, {"ruleset": "no_mercy", "val_fraction": 0.1, "split_seed": 0}, {})
        return [str(base), str(new)]

    def fixed_model(self) -> str:
        """Predict 75% wins and tie all moves, so top-1 picks the first distinct action."""
        model = DealSuphxNetV2(ModelConfigV2(2, obs_dim=v2.OBS_DIM_V3, **SMALL))
        with torch.no_grad():
            model.value_head[-1].weight.zero_()
            model.value_head[-1].bias.copy_(torch.tensor([3.0, 1.0]).log())
            model.scorer[-1].weight.zero_()
        path = self.dir / "fixed.mdsw3"
        path.write_bytes(v2_export.pack(model.state_dict(), model.config, "no_mercy", "fp32"))
        return str(path)

    def test_clean_and_spoiled_calibration(self) -> None:
        def record(game, turn, winner, flags=0):
            return pack_record(np.zeros(v2.OBS_DIM_V3), np.zeros((1, 64)), np.zeros((1, 5)),
                               np.zeros(1, v2.SEARCH), np.ones(1), game_id=game, turn=turn, winner=winner, flags=flags)

        path = write_shard(self.dir / "clean.mdsx3", "no_mercy", 2, [
            record(1, 1, 0), record(1, 2, 0),
            record(2, 1, 1), record(2, 2, 1, v2.EXPLORED), record(2, 3, 1),
            record(3, 1, -1, v2.TIGHT_RACE),
        ], obs_dim=v2.OBS_DIM_V3)
        output = self.dir / "report.json"
        self.score("--data", str(path), "--models", self.fixed_model(), "--all-rows", "--batch-size", "1",
                   "--json", str(output))
        table = json.loads(output.read_text())["phases"]
        got = table["overall"]["models"]["fixed.mdsw3"]
        p = float(torch.tensor([3.0, 1.0]).log().softmax(0)[0])
        self.assertEqual((got["clean_rows"], got["fully_clean_rows"], got["spoiled_rows"]), (3, 2, 1))
        self.assertAlmostEqual(got["brier_clean"], (2 * (1 - p)**2 + p**2) / 3)
        self.assertAlmostEqual(got["ece_clean"], p - 2 / 3)
        self.assertAlmostEqual(got["brier_fully_clean"], (1 - p)**2)
        self.assertAlmostEqual(got["ece_fully_clean"], 1 - p)
        self.assertAlmostEqual(got["brier_spoiled"], p**2)
        self.assertIsNone(got["regret_coverage"])
        draw = table["tight_race"]["models"]["fixed.mdsw3"]
        for metric in v2_scorecard.CALIBRATION:
            self.assertIn(metric, self.text)
            self.assertEqual(draw[metric], 0 if metric.endswith("_rows") else None, metric)
        self.assertIn("0.2292", self.text)

    def test_policy_targets_and_regret_coverage(self) -> None:
        def record(game, worlds, flags):
            search = np.array([(q, 0.05, worlds[i], i) for i, q in enumerate((0.5, 0.55, 0.5))], v2.SEARCH)
            return pack_record(np.zeros(v2.OBS_DIM_V3), np.zeros((3, 64)), np.zeros((3, 5)), search,
                               np.array([0.25, 0.5, 0.25]), game_id=game, flags=flags)

        path = write_shard(self.dir / "partial.mdsx3", "no_mercy", 2, [
            record(1, [32, 32, 0], v2.SEARCHED),
            record(2, [0, 32, 32], v2.SEARCHED | v2.TIGHT_RACE),
            record(3, [0, 0, 0], 0),
        ], obs_dim=v2.OBS_DIM_V3)
        args = ["--data", str(path), "--models", self.fixed_model(), "--all-rows"]
        defaults = self.score(*args)
        self.assertEqual(defaults["targets"],
                         {"tau": 0.02, "unsearched_floor": 0.0, "eb_s2": 0.0025, "prior_mix": 0.05})
        output = self.dir / "aligned.json"
        self.score(*args, "--tau", "0.015", "--unsearched-floor", "0.05", "--eb-s2", "0.01", "--prior-mix", "0.2",
                   "--json", str(output))
        result = json.loads(output.read_text())
        self.assertEqual(result["targets"], {"tau": 0.015, "unsearched_floor": 0.05, "eb_s2": 0.01, "prior_mix": 0.2})
        got = result["phases"]["overall"]["models"]["fixed.mdsw3"]
        # Both searches have the same shrunk gap, prior and floor up to action order.
        gap = 0.05 * 0.01 / (0.01 + 0.05**2)
        soft = torch.tensor([-gap / 0.015, 0.0]).softmax(0)
        mixed = 0.8 * soft + 0.2 * torch.tensor([0.25, 0.5])
        pi = torch.cat([0.95 * mixed / mixed.sum(), torch.tensor([0.05])])
        self.assertAlmostEqual(got["val_policy_kl"], float((pi * (3 * pi).log()).sum()), places=6)
        self.assertEqual(got["regret_coverage"], 0.5)
        self.assertAlmostEqual(got["val_regret_pp"], 5.0, places=5)
        unrated = result["phases"]["tight_race"]["models"]["fixed.mdsw3"]
        self.assertEqual(unrated["regret_coverage"], 0.0)
        self.assertIsNone(unrated["val_regret_pp"])

    def test_phases_and_metrics_by_hand(self) -> None:
        path, models = self.shard(), self.models()
        result = self.score("--data", str(path), "--models", *models, "--all-rows", "--batch-size", "50",
                            "--json", str(self.dir / "out.json"))
        table = result["phases"]
        self.assertEqual(result["obs_dim"], v2.OBS_DIM_V2)
        self.assertEqual(result["baseline"], "v1.mdsw")
        self.assertEqual({name: row["decisions"] for name, row in table.items()},
                         {"overall": 240, **{name: 40 for name in v2_scorecard.PHASES}, "tight_race": 40})
        self.assertEqual(table["tight_race"]["models"], table["RespondJsn"]["models"])

        data = ShardDataset.open([path], self.dir)
        batch = next(data.plan(np.arange(240), 240).batches(CPU))
        model, _ = load_checkpoint(Path(models[1]), CPU)
        out = model(batch.obs, batch.acts, batch.codes, batch.act_mask)
        on = np.arange(240) % 6 == 3
        got = table["SettleDebt"]["models"]["run/best_ship"]
        chance = out.win_logits.softmax(-1)[:, 0].detach().numpy()[on].astype(np.float64)
        won = (np.arange(40) % 2 == 0).astype(float)
        self.assertAlmostEqual(got["val_brier"], float(np.mean((chance - won) ** 2)), places=6)
        q, pick = batch.q.numpy()[on], out.logits.argmax(1).numpy()[on]
        self.assertAlmostEqual(got["val_regret_pp"], 100 * float((q.max(1) - q[np.arange(40), pick]).mean()), places=4)
        self.assertAlmostEqual(got["val_top1_search"], float((pick == q.argmax(1)).mean()), places=6)
        bits = min(int(p * 10) for p in chance), max(int(p * 10) for p in chance)
        want = sum(abs((chance[s] - won[s]).sum()) / 40 for s in
                   ((chance * 10).astype(int) == b for b in range(bits[0], bits[1] + 1)))
        self.assertAlmostEqual(got["val_ece"], float(want), places=5)
        bce = F.binary_cross_entropy_with_logits(out.belief_logits, batch.belief, reduction="none")[on, :16].mean()
        self.assertAlmostEqual(got["val_belief_bce"], float(bce), places=5)

        delta = table["overall"]["gaps"]["run/best_ship"]["val_brier"]["mean"]
        a, b = (table["overall"]["models"][name]["val_brier"] for name in ("run/best_ship", "v1.mdsw"))
        self.assertAlmostEqual(delta, a - b, places=6)
        self.assertEqual(json.loads((self.dir / "out.json").read_text()), result)
        for word in (*v2_scorecard.ROWS, *v2_scorecard.METRICS):
            self.assertIn(word, self.text)

    def test_overall_matches_training_validation(self) -> None:
        path = write_synthetic(self.dir / "d.mdsx2", games=80)
        args = self.args("--data", str(path), "--epochs", "1")
        v2_train.run(args)
        _, payload = load_checkpoint(args.out / "best_value.pt", CPU)
        got = self.score("--data", str(path), "--models", str(args.out / "best_value.pt"))["phases"]["overall"]
        values = got["models"]["run/best_value"]
        for name in ("val_brier", "val_ece", "val_policy_kl", "val_top1_search"):
            self.assertAlmostEqual(values[name], payload["metrics"][name], places=5)
        for name in ("brier_clean", "ece_clean", "brier_fully_clean", "clean_rows", "fully_clean_rows"):
            self.assertAlmostEqual(values[name], payload["metrics"][f"val_{name}"], places=6)
        self.assertAlmostEqual(values["val_regret_pp"], 100 * payload["metrics"]["val_regret"], places=3)
        self.assertAlmostEqual(values["val_belief_bce"], payload["metrics"]["val_belief"], places=5)

    def test_it_refuses_rows_a_network_was_trained_on(self) -> None:
        path, models = self.shard(), self.models()
        with self.assertRaisesRegex(ValueError, "--split-seed 0"):
            self.score("--data", str(path), "--models", *models, "--split-seed", "3")
        with self.assertRaisesRegex(ValueError, "another table"):
            classic = write_shard(self.dir / "c.mdsx2", "classic", 2, [])
            classic.write_bytes(path.read_bytes()[:6] + b"\0" + path.read_bytes()[7:])
            self.score("--data", str(classic), "--models", *models)

    def test_mixed_width_scorecard_uses_identical_held_out_rows(self) -> None:
        shard = write_synthetic(self.dir / "held.mdsx3", games=45, obs_dim=v2.OBS_DIM_V3)
        legacy, _ = self.models()
        expanded, meta = warm_start(Path(legacy), obs_dim=v2.OBS_DIM_V3, oracle_dim=7)
        ckpt, weights = self.dir / "run" / "ppo.pt", self.dir / "ppo.mdsw3"
        save_checkpoint(ckpt, expanded, meta, {})
        weights.write_bytes(v2_export.pack(expanded.state_dict(), expanded.config, "no_mercy", "fp32"))
        result = self.score("--data", str(shard), "--models", legacy, str(weights), str(ckpt),
                            "--batch-size", "7")
        overall = result["phases"]["overall"]
        _, held = ShardDataset.open([shard], self.dir).split(0.1, 0)
        self.assertEqual(overall["decisions"], len(held))
        self.assertEqual(set(overall["models"]), {"v1.mdsw", "ppo.mdsw3", "run/ppo"})
        for name in ("ppo.mdsw3", "run/ppo"):
            for metric in v2_scorecard.METRICS:
                self.assertAlmostEqual(overall["models"][name][metric], overall["models"]["v1.mdsw"][metric],
                                       places=6, msg=metric)

    def test_scorecard_head_to_head_v1_v2_v3_on_mdsx3(self) -> None:
        s3 = write_synthetic(self.dir / "eval3.mdsx3", games=40, seed=17, obs_dim=v2.OBS_DIM_V3)
        old = DealSuphxNet(ModelConfig(2, **SMALL)).eval()
        v1_path = self.dir / "v1.mdsw"
        v1_path.write_bytes(export_weights.pack(old.state_dict(), old.config, "no_mercy", "fp32"))

        v2_model = random_fusion(DealSuphxNetV2(ModelConfigV2(2, **SMALL)))
        with torch.no_grad():
            v2_model.trunk[0].weight.normal_(std=0.2)
            for head in (v2_model.scorer, v2_model.value_head, v2_model.belief_head):
                head[-1].weight.normal_(std=0.3)
        v2_path = self.dir / "v2.mdsw2"
        v2_path.write_bytes(v2_export.pack(v2_model.state_dict(), v2_model.config, "no_mercy", "fp32"))

        v3_step0, _ = warm_start(v2_path, obs_dim=v2.OBS_DIM_V3)
        v3_step0_path = self.dir / "v3_step0.mdsw3"
        v3_step0_path.write_bytes(v2_export.pack(v3_step0.state_dict(), v3_step0.config, "no_mercy", "fp32"))

        v3_trained, _ = warm_start(v2_path, obs_dim=v2.OBS_DIM_V3)
        with torch.no_grad():
            v3_trained.trunk[0].weight[:, 256:304].normal_(std=0.2)
        v3_trained_path = self.dir / "v3_trained.mdsw3"
        v3_trained_path.write_bytes(v2_export.pack(v3_trained.state_dict(), v3_trained.config, "no_mercy", "fp32"))

        result = self.score(
            "--data", str(s3),
            "--models", str(v2_path), str(v1_path), str(v3_step0_path), str(v3_trained_path),
            "--all-rows", "--batch-size", "64",
        )
        overall = result["phases"]["overall"]["models"]
        self.assertEqual(result["obs_dim"], v2.OBS_DIM_V3)
        self.assertEqual(set(overall), {"v2.mdsw2", "v1.mdsw", "v3_step0.mdsw3", "v3_trained.mdsw3"})
        # Step-0 warm-started MDSW3 matches parent MDSW2 identically on the exact same 304-dim shard.
        for metric in v2_scorecard.METRICS:
            self.assertAlmostEqual(overall["v3_step0.mdsw3"][metric], overall["v2.mdsw2"][metric], places=7, msg=metric)
        self.assertNotAlmostEqual(overall["v3_trained.mdsw3"]["val_brier"], overall["v2.mdsw2"]["val_brier"], places=4)

        # Scoring a 304-dim model on a 256-dim shard must fail cleanly.
        s2 = write_synthetic(self.dir / "eval2.mdsx2", games=20, seed=19, obs_dim=v2.OBS_DIM_V2)
        with self.assertRaisesRegex(ValueError, "obs_dim"):
            self.score("--data", str(s2), "--models", str(v3_step0_path), "--all-rows")


FAKE_BOAT = """
import hashlib, json, os, re, sys, time
from pathlib import Path
root, args = Path(sys.argv[1]), sys.argv[3:]
faults = json.loads((root / "faults.json").read_text())

def claim(name):
    for i in range(faults.get(name, 0)):
        try:
            os.close(os.open(root / f"{name}.{i}", os.O_CREAT | os.O_EXCL))
            return True
        except FileExistsError:
            pass

def fail(**said):
    print(json.dumps({"event": "error", **said}))
    sys.exit(1)

def disk(vm, path):
    if not (root / "vms" / vm).exists():
        fail(code="not_found")
    return root / "vms" / vm / Path(path).name

assert sys.argv[2] == "--json"
with open(root / "calls.jsonl", "a") as handle:
    handle.write(json.dumps(args) + "\\n")
command = args[0]
if command == "fork":
    if claim("rate_limited"):
        fail(code="rate_limited", retryAfterSeconds=0.01)
    vm = "bx_" + os.urandom(6).hex()
    (root / "vms" / vm).mkdir(parents=True)
    print(json.dumps({"event": "created", "id": vm}), flush=True)
    if claim("never_ready"):
        fail(code="no_machine")
    print(json.dumps({"event": "ready", "id": vm}))
elif command == "stop":
    if claim("stop_fails"):
        fail(code="busy")
    (root / "vms" / args[1]).rename(root / "erased" / args[1])
elif command == "list":
    print(json.dumps({"sandboxes": [{"id": p.name} for p in (root / "vms").iterdir()]}))
elif command == "exec":
    if faults.get("hang"):
        time.sleep(60)
    vm = args[3]
    for line in disk(vm, "inputs.sha256").read_text().splitlines():
        want, name = line.split()
        assert hashlib.sha256(disk(vm, name).read_bytes()).hexdigest() == want
    script = disk(vm, "run.sh").read_text()
    games, first = re.search(r"no_mercy 2 (\\d+) .*--first-game (\\d+)", script).groups()
    if first in faults.get("broken_games", []) or claim("exec_fails"):
        fail(exitCode=1)
    out_zst = "shard.mdsx3.zst" if "shard.mdsx3.zst" in script else "shard.mdsx2.zst"
    data = f"shard {first} {games}".encode()
    disk(vm, out_zst).write_bytes(data)
    disk(vm, "shard.sha256").write_text(hashlib.sha256(data).hexdigest() + f"  {out_zst}\\n")
    disk(vm, "report.txt").write_text(json.dumps({"games": int(games), "samples": 7}) + "\\n")
elif args[1] == "put":
    disk(args[2], args[4]).write_bytes(Path(args[3]).read_bytes())
elif args[1] == "get":
    data = disk(args[2], args[3]).read_bytes()
    if args[3].endswith(".zst") and claim("corrupt"):
        data = data[:-1] + b"?"
    Path(args[4]).write_bytes(data)
"""


class FleetTest(Case):
    def setUp(self) -> None:
        super().setUp()
        for name in ("vms", "erased"):
            (self.dir / name).mkdir()
        (self.dir / "boat.py").write_text(FAKE_BOAT)
        (self.dir / "md-arena").write_bytes(b"\x7fELF" + bytes(14) + b"\x3e\0" + bytes(40))
        (self.dir / "m.mdsw").write_bytes(b"MDSW1" + bytes([1, 1, 2, 2]))
        self.faults()
        self.answers, self.asked = [], []
        test = self

        class Rig(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                test.asked.append((self.path, len(test.calls("fork"))))
                answer = test.answers.pop(0) if test.answers else {"admit": True, "fork_admit": True}
                self.send_response(200 if isinstance(answer, dict) else 500)
                self.end_headers()
                self.wfile.write(json.dumps(answer).encode())

            def log_message(self, *_: object) -> None:
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Rig)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.rig = f"http://127.0.0.1:{server.server_port}"

    def faults(self, **faults: object) -> None:
        for name in faults:
            for used in self.dir.glob(f"{name}.*"):
                used.unlink()
        (self.dir / "faults.json").write_text(json.dumps(faults))

    def calls(self, command: str = "") -> list:
        log = self.dir / "calls.jsonl"
        rows = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
        return [row for row in rows if command in ("", row[0])]

    def run_fleet(self, *extra: str, games: int = 10, shards: int = 3) -> int:
        parser = argparse.ArgumentParser()
        fleet.add_args(parser)
        args = parser.parse_args([
            "no_mercy", "2", str(games), "--shards", str(shards), "--binary", str(self.dir / "md-arena"),
            "--model", str(self.dir / "m.mdsw"), "--out", str(self.dir / "out"), "--template", "bx_template",
            "--rig-url", self.rig, *extra])
        with contextlib.redirect_stdout(io.StringIO()) as text:
            try:
                return fleet.run(args, (sys.executable, str(self.dir / "boat.py"), str(self.dir)))
            finally:
                self.text = text.getvalue()

    def assert_no_vm_left(self) -> None:
        self.assertEqual(list((self.dir / "vms").iterdir()), [], self.text)

    def shards(self) -> dict:
        return json.loads((self.dir / "out" / "manifest.json").read_text())["shards"]

    def test_shards_never_share_a_game(self) -> None:
        for games, shards, first in ((10, 3, 0), (15_000, 12, 40_000), (16, 16, 7)):
            plan = fleet.plan_shards("no_mercy", 2, games, shards, 5, first)
            ids = [i for s in plan for i in range(s.first_game, s.first_game + s.games)]
            self.assertEqual(ids, list(range(first, first + games)))
            self.assertEqual(len({s.name for s in plan}), shards)
            self.assertLessEqual(max(s.games for s in plan) - min(s.games for s in plan), 1)
        for bad in ((2, 3, 0), (10, 0, 0), (10, 2, 2**32 - 5), (10, 2, -1)):
            with self.assertRaises(ValueError):
                fleet.plan_shards("no_mercy", 2, *bad[:2], 5, bad[2])

    def test_the_default_seed_is_not_the_one_of_v1(self) -> None:
        self.assertEqual(self.run_fleet("--dry-run"), 0)
        self.assertIn("--seed 20261228 ", self.text)
        self.assertNotIn("20261226", self.text)

    def test_a_whole_run(self) -> None:
        self.assertEqual(self.run_fleet(), 0, self.text)
        ranges = sorted((s["first_game"], s["games"]) for s in self.shards().values())
        self.assertEqual(ranges, [(0, 4), (4, 3), (7, 3)])
        for name, facts in self.shards().items():
            path = self.dir / "out" / name
            self.assertEqual(path.read_text(), f"shard {facts['first_game']} {facts['games']}")
            self.assertEqual(fleet.file_sha256(path), facts["sha256"])
        self.assert_no_vm_left()
        self.assertEqual(len(self.calls("stop")), 3)
        self.assertEqual(self.calls("delete"), [])
        for fork in self.calls("fork"):
            self.assertEqual(fork[:5], ["fork", "bx_template", "--no-snapshots", "--ttl", "3600"])
            self.assertIn("ephemeral=1", fork)
            self.assertIn("job=md-export-v2", fork)
            self.assertEqual(fork[-1], "--wait")
        self.assertEqual([n for _, n in self.asked], [0, 1, 2])
        self.assertIn("project=cozy-commons&kind=dev&need_vms=1", self.asked[0][0])
        for row in self.calls():
            self.assertNotIn("-", row)

        self.assertEqual(self.run_fleet(), 0)
        self.assertEqual(len(self.calls("fork")), 3)
        next((self.dir / "out").glob("*g000000004*")).write_text("damaged")
        self.assertEqual(self.run_fleet(), 0)
        self.assertEqual(len(self.calls("fork")), 4)
        with self.assertRaisesRegex(ValueError, "seed"):
            self.run_fleet("--seed", "9")

    def test_it_never_forks_when_rig_says_no(self) -> None:
        for answer in ({"admit": False, "fork_admit": False, "reason": "46 of 48 VM-hours"},
                       {"admit": True, "fork_admit": False, "fork_reason": "use a running one"},
                       {"admit": "yes"}, {}, None):
            with self.subTest(answer):
                self.answers = [answer] * 9
                self.asked.clear()
                self.assertEqual(self.run_fleet(), fleet.NOT_ADMITTED)
                self.assertEqual(len(self.asked), 1)
                self.assertIn("Rig refuses new VMs", self.text)
        self.rig = "http://127.0.0.1:1"
        self.assertEqual(self.run_fleet(), fleet.NOT_ADMITTED)
        self.rig = ""
        with self.assertRaisesRegex(ValueError, "--rig-url"):
            self.run_fleet()
        self.assertEqual(self.calls(), [])

    def test_a_late_no_keeps_what_already_runs(self) -> None:
        self.answers = [{"admit": True}, {"admit": False, "reason": "enough"}]
        self.assertEqual(self.run_fleet(), fleet.NOT_ADMITTED)
        self.assertEqual((len(self.calls("fork")), len(self.shards())), (1, 1))
        self.assert_no_vm_left()
        self.assertEqual(self.run_fleet(), 0)
        self.assertEqual(len(self.shards()), 3)

    def test_a_damaged_download_is_fetched_again(self) -> None:
        self.faults(corrupt=2)
        self.assertEqual(self.run_fleet(shards=1), 0, self.text)
        self.assertEqual((len(self.calls("fork")), self.text.count("SHA-256 mismatch")), (1, 2))
        self.faults(corrupt=99)
        shutil.rmtree(self.dir / "out")
        self.assertEqual(self.run_fleet("--retries", "1", shards=1), fleet.FAILED)
        self.assertEqual(len(self.calls("fork")), 3)
        self.assertEqual([p.name for p in (self.dir / "out").iterdir()], [])
        self.assert_no_vm_left()

    def test_one_broken_shard_does_not_spoil_the_rest(self) -> None:
        self.faults(broken_games=["4"])
        self.assertEqual(self.run_fleet("--retries", "2"), fleet.FAILED)
        self.assertEqual(sorted(s["first_game"] for s in self.shards().values()), [0, 7])
        self.assertEqual(len(self.calls("fork")), 5)
        self.assert_no_vm_left()

    def test_trouble_with_starting_and_stopping(self) -> None:
        self.faults(rate_limited=1, never_ready=1, stop_fails=1, exec_fails=1)
        with mock.patch.object(fleet.time, "sleep", lambda _, nap=time.sleep: nap(0.02)):
            self.assertEqual(self.run_fleet(), 0, self.text)
        self.assertEqual(len(self.shards()), 3)
        self.assertEqual((len(self.calls("fork")), len(self.asked)), (6, 6))
        self.assert_no_vm_left()

    def test_a_signal_stops_every_vm(self) -> None:
        self.faults(hang=True)

        def wait_or_interrupt(jobs: object, timeout: float, wait: object = fleet.wait) -> object:
            if len(self.calls("exec")) == 3:
                signal.raise_signal(signal.SIGINT)
            return wait(jobs, timeout)

        with mock.patch.object(fleet, "wait", wait_or_interrupt):
            self.assertEqual(self.run_fleet(), fleet.INTERRUPTED)
        self.assertEqual(len(list((self.dir / "erased").iterdir())), 3)
        self.assert_no_vm_left()
        self.assertEqual(len(self.calls("fork")), 3)

    def test_the_sweep_finds_a_vm_that_never_told_its_id(self) -> None:
        def quiet(boat: fleet.Boat, *args: str, call: object = fleet.Boat.call, **kwargs: object) -> str:
            if args[0] == "fork":
                kwargs["watch"] = None
            return call(boat, *args, **kwargs)

        with mock.patch.object(fleet.Boat, "call", quiet):
            self.assertEqual(self.run_fleet("--retries", "0", shards=1), fleet.FAILED)
        self.assertEqual(len(self.calls("stop")), 1)
        self.assert_no_vm_left()

    def test_start_limits(self) -> None:
        now = [0.0]
        limiter = fleet.StartLimiter({60.0: 2, 3600.0: 5}, lambda: now[0])
        starts = []
        for _ in range(12):
            now[0] += limiter.delay()
            limiter.note()
            starts.append(now[0])
        self.assertEqual(starts[:6], [0, 0, 60, 60, 120, 3600])
        for window, most in ((60, 2), (3600, 5)):
            self.assertTrue(all(b - a >= window for a, b in zip(starts, starts[most:])))

    def test_bad_inputs_start_nothing(self) -> None:
        (self.dir / "md-arena").write_bytes(b"\xcf\xfa\xed\xfe" + bytes(60))
        with self.assertRaisesRegex(ValueError, "Linux"):
            self.run_fleet()
        with self.assertRaisesRegex(ValueError, "placeholder"):
            self.run_fleet("--export-command", "export-gen3 {rules}")
        with self.assertRaisesRegex(ValueError, "4-player"):
            fleet.check_model(self.dir / "m.mdsw", "no_mercy", 4)
        self.assertEqual((self.calls(), self.asked), ([], []))

    def test_dry_run_touches_nothing(self) -> None:
        with mock.patch.object(subprocess, "Popen", side_effect=AssertionError):
            self.assertEqual(self.run_fleet("--dry-run", "--export-flags", "--engine gen2", games=1200, shards=12), 0)
        self.assertEqual((self.calls(), self.asked, (self.dir / "out").exists()), ([], [], False))
        self.assertIn("boat --json fork bx_template --no-snapshots --ttl 3600", self.text)
        self.assertIn("export-gen2 no_mercy 2 100", self.text)
        self.assertEqual([int(n) for n in re.findall(r"games (\d+) to", self.text)], list(range(0, 1200, 100)))

    @unittest.skipUnless(shutil.which("bash") and os.name != "nt", "needs bash")
    def test_the_remote_scripts_parse(self) -> None:
        parser = argparse.ArgumentParser()
        fleet.add_args(parser)
        for obs_ver in ("2", "3"):
            for source in ("--binary", "--source"):
                args = parser.parse_args([
                    "no_mercy", "2", "9", "--obs-version", obs_ver, source, "x", "--model", "m", "--out", "o"])
                text = fleet.run_script(args, fleet.Shard("s", 0, 9))
                subprocess.run(["bash", "-n"], input=text, text=True, check=True)
                self.assertIn(f"{'./source/target/release/' if source == '--source' else './'}md-arena", text)
                self.assertIn(f"shard.mdsx{obs_ver}.zst", text)

    def test_obs_version_3_seed_flags_and_full_run(self) -> None:
        # Dry-run defaults to disjoint Gen 3 seed 20261229, passes --v3, and names .mdsx3.zst shards.
        self.assertEqual(self.run_fleet("--dry-run", "--obs-version", "3"), 0)
        self.assertIn("--seed 20261229 ", self.text)
        self.assertIn("--v3", self.text)
        self.assertIn("shard.mdsx3", self.text)
        self.assertIn("shard.mdsx3.zst", self.text)
        self.assertIn("job=md-export-v3", self.text)
        self.assertIn("no_mercy-2p-s20261229-g000000000-n4.mdsx3.zst", self.text)
        self.assertNotIn("20261226", self.text)
        self.assertNotIn("20261228", self.text)
        self.assertNotIn(".mdsx2", self.text)

        # Explicit --seed overrides 20261229, and --v3 is not duplicated when already in --export-flags.
        self.assertEqual(self.run_fleet("--dry-run", "--obs-version", "3", "--seed", "20270001",
                                        "--export-flags", "--v3 --engine gen2"), 0)
        self.assertIn("--seed 20270001 ", self.text)
        self.assertEqual(self.text.count("--v3"), 1)

        # Full mocked run with --obs-version 3 preserves Rig /api/boat/admit and boat stop.
        self.assertEqual(self.run_fleet("--obs-version", "3"), 0, self.text)
        manifest = json.loads((self.dir / "out" / "manifest.json").read_text())
        self.assertEqual(manifest["plan"]["obs_version"], 3)
        self.assertEqual(manifest["plan"]["seed"], fleet.DEFAULT_SEED_V3)
        self.assertIn("--v3", manifest["plan"]["command"])
        self.assertEqual(len(manifest["shards"]), 3)
        self.assertTrue(all(name.endswith(".mdsx3.zst") for name in manifest["shards"]))
        self.assert_no_vm_left()
        self.assertEqual(len(self.calls("stop")), 3)
        self.assertEqual(len(self.asked), 3)
        self.assertIn("project=cozy-commons&kind=dev&need_vms=1", self.asked[0][0])
        for fork in self.calls("fork"):
            self.assertIn("job=md-export-v3", fork)

        # Reusing a v3 output directory for v2 must fail fast.
        with self.assertRaisesRegex(ValueError, "obs_version"):
            self.run_fleet("--obs-version", "2")

        # Legacy v2 manifest without an obs_version key still resumes cleanly under default --obs-version 2.
        shutil.rmtree(self.dir / "out")
        self.assertEqual(self.run_fleet(), 0, self.text)
        mpath = self.dir / "out" / "manifest.json"
        legacy = json.loads(mpath.read_text())
        legacy["plan"].pop("obs_version", None)
        mpath.write_text(json.dumps(legacy, indent=2) + "\n")
        forks_before = len(self.calls("fork"))
        self.assertEqual(self.run_fleet(), 0, self.text)
        self.assertEqual(len(self.calls("fork")), forks_before)


if __name__ == "__main__":
    unittest.main()
