"""Unit tests for the `MDFR1` tiny distilled fast rollout policy.

From `projects/monopoly-deal`:
    python -m unittest python.suphx.test_fast_rollout
"""

from __future__ import annotations

import argparse
import json
import struct
import tempfile
import unittest
from pathlib import Path
from typing import List
from unittest import mock

import numpy as np
import torch

from . import fast_rollout as fr
from . import v2_layout as v2
from . import v2_train
from .layout import ACT_DIM, OBS_DIM
from .model import MASKED
from .v2_dataset import ShardDataset, pack_record, write_shard
from .v2_model import DealSuphxNetV2, ModelConfigV2, save_checkpoint

CPU = torch.device("cpu")


def _make_decision_shard(
    path: Path,
    ruleset: str = "no_mercy",
    num_players: int = 4,
    games: int = 40,
    seed: int = 19,
    obs_dim: int = OBS_DIM,
) -> Path:
    """Writes a synthetic `MDSX2`/`MDSX3` shard spanning MainTurn, RespondJsn, PayDebt, DebtCardPlay, and Discard.

    The optimal action is learnable from `obs[FAST_OBS_INDICES]`, `acts`, and `codes` (including twins,
    JSN polarity, debt-payment flags, and unsearched legal moves).
    """
    rng = np.random.default_rng(seed)
    records: List[bytes] = []
    # Decision slots in obs[8:16]: 0=MainTurn, 1=RespondJsn, 2=PayDebt, 6=DebtCardPlay, 7=Discard
    decision_slots = (0, 1, 2, 6, 7)

    for game in range(games):
        winner = int(rng.integers(num_players))
        for step in range(10):
            seat = step % num_players
            dec_slot = decision_slots[step % len(decision_slots)]
            n = 2 if dec_slot == 1 else int(rng.integers(4, 10))

            obs = np.zeros(obs_dim, dtype=np.float32)
            if obs_dim > OBS_DIM:
                obs[OBS_DIM:] = rng.normal(0.0, 0.5, size=obs_dim - OBS_DIM).astype(np.float32)
            obs[0] = 1.0 if ruleset == "no_mercy" else 0.0
            obs[1] = num_players / 5.0
            obs[2] = (step + 1) / 60.0
            obs[3] = 2.0 / 3.0
            obs[7] = 1.0 if dec_slot in (0, 6, 7) else 0.0
            obs[8 + dec_slot] = 1.0
            obs[64] = (step % 3) / 3.0  # my complete sets
            obs[65] = float(rng.uniform(0.0, 1.2))  # my bank
            obs[68] = float(rng.uniform(0.3, 1.0))  # my hand size
            obs[69] = 1.0  # my debt chips available
            # Rivals
            for r in range(num_players - 1):
                base = v2.OPPONENT_AT + r * v2.OPPONENT_WIDTH
                obs[base] = 1.0
                obs[base + 1] = float(rng.integers(0, 3)) / 3.0
                obs[base + 2] = float(rng.uniform(0.0, 1.0))
                obs[base + 5] = float(rng.uniform(0.2, 1.0))
            obs[220] = float(rng.uniform(0.0, 0.8))  # JSN prior

            jsn_threat = bool(rng.random() < 0.5)
            if dec_slot == 1:
                obs[230] = 1.0  # defender
                obs[231] = 1.0  # effect stands
                obs[232 if jsn_threat else 237] = 1.0  # DealBreaker vs fixed charge

            acts = rng.normal(0.0, 0.15, size=(n, ACT_DIM)).astype(np.float32)
            codes = np.zeros((n, v2.CODE_WIDTH), dtype=np.uint8)
            codes[:, 0] = rng.integers(0, 1 << (num_players - 1), size=n)
            codes[:, 1] = rng.integers(0, v2.NUM_COLOR_CODES, size=n)
            codes[:, 2] = rng.integers(0, v2.NUM_COLOR_CODES, size=n)
            codes[:, 3] = rng.integers(0, v2.NUM_CARD_BUCKETS, size=n)
            codes[:, 4] = rng.integers(0, 256, size=n)

            # Construct clear signal aligned with decision type:
            signal = np.zeros(n, dtype=np.float32)
            if dec_slot == 1:
                # RespondJsn: action 0 = AcceptEffect (slot 25), action 1 = PlayJSN (slot 26)
                acts[0, 25] = 1.0
                acts[1, 26] = 1.0
                signal[1] = 1.0 if jsn_threat else -1.0
                signal[0] = -signal[1]
            elif dec_slot == 2:
                # PayDebt: prefer actions with COVERS_DEBT (flag bit 0) and not BREAKS_MY_SET (bit 4)
                acts[:, 27] = 1.0
                codes[0, 4] = 0b0000_0001  # covers debt cleanly
                codes[1:, 4] = 0b0001_0000  # breaks my set
                signal[0] = 1.0
                signal[1:] = -0.5
            else:
                # MainTurn / DebtCardPlay / Discard: action feature 35 (completes set) + 41 (cash gain)
                best_idx = int(rng.integers(0, n))
                acts[:, 35] = 0.0
                acts[best_idx, 35] = 1.0
                acts[best_idx, 41] = 0.8
                signal[best_idx] = 1.0

            search = np.zeros(n, v2.SEARCH)
            search["twin"] = np.arange(n, dtype=np.uint16)
            # Add a twin pair on MainTurn / PayDebt when n >= 4
            if n >= 4 and dec_slot in (0, 2):
                acts[1] = acts[0]
                codes[1] = codes[0]
                signal[1] = signal[0]
                search["twin"][1] = 0

            # Leave last action unsearched occasionally to exercise --unsearched-floor
            searched_count = n - 1 if (n >= 5 and step % 2 == 0) else n
            q_vals = 0.45 + 0.25 * signal
            search["q"][:searched_count] = q_vals[:searched_count]
            search["se"][:searched_count] = 0.015
            search["worlds"][:searched_count] = 64

            chosen = int(np.argmax(q_vals))
            root = np.full(4, 0.0, dtype=np.float32)
            root[:num_players] = 1.0 / num_players
            records.append(
                pack_record(
                    obs,
                    acts,
                    codes,
                    search,
                    np.full(n, 1.0 / n, dtype=np.float32),
                    game_id=game,
                    chosen=chosen,
                    seat=seat,
                    winner=winner,
                    my_sets=step % 3,
                    max_opp_sets=1,
                    turn=step + 1,
                    flags=v2.SEARCHED,
                    belief=0,
                    belief_mask=(1 << (16 * (num_players - 1))) - 1,
                    root_value=root,
                )
            )
    return write_shard(path, ruleset, num_players, records, obs_dim=obs_dim)


class FastRolloutCase(unittest.TestCase):
    def setUp(self) -> None:
        torch.set_num_threads(2)
        torch.manual_seed(0)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)

    def _target_args(self, *, tau: float = 0.02, unsearched_floor: float = 0.05) -> argparse.Namespace:
        parser = argparse.ArgumentParser()
        v2_train.add_target_args(parser)
        parser.add_argument("--unsearched-weight", type=float, default=0.25)
        return parser.parse_args(["--tau", str(tau), "--unsearched-floor", str(unsearched_floor)])


class FastObsIndicesTest(FastRolloutCase):
    def test_indices_length_uniqueness_range_and_groups(self) -> None:
        self.assertEqual(len(fr.FAST_OBS_INDICES), fr.FAST_OBS_DIM)
        self.assertEqual(fr.FAST_OBS_DIM, 96)
        self.assertEqual(len(set(fr.FAST_OBS_INDICES)), 96)
        self.assertTrue(all(0 <= idx < OBS_DIM for idx in fr.FAST_OBS_INDICES))
        # Strictly ascending for cache-friendly gather in Rust/WASM.
        self.assertEqual(list(fr.FAST_OBS_INDICES), sorted(fr.FAST_OBS_INDICES))
        # Never includes the 4 unused padding slots 18..21 from encode_obs.
        self.assertTrue(set(fr.FAST_OBS_INDICES).isdisjoint({18, 19, 20, 21}))
        # Covers decision one-hots, JSN polarity, effect family, debt numerics, rivals, and unseen bombs.
        for required in (0, 2, 3, 8, 9, 10, 15, 45, 46, 64, 65, 69, 95, 123, 151, 206, 207, 220, 230, 231, 232, 244, 255):
            self.assertIn(required, fr.FAST_OBS_INDICES)

    def test_validate_obs_indices_rejects_bad_inputs(self) -> None:
        with self.assertRaises(ValueError):
            fr.validate_obs_indices([0, 1, 1], obs_dim=OBS_DIM)
        with self.assertRaises(ValueError):
            fr.validate_obs_indices([0, -1, 2], obs_dim=OBS_DIM)
        with self.assertRaises(ValueError):
            fr.validate_obs_indices([0, OBS_DIM], obs_dim=OBS_DIM)
        with self.assertRaises(ValueError):
            fr.validate_obs_indices([0, 1, 2], obs_dim=OBS_DIM, expected_len=4)


class ModelAndDistillationTest(FastRolloutCase):
    def test_forward_masking_and_size_budgets(self) -> None:
        config = fr.FastRolloutConfig(num_players=4)
        model = fr.FastRolloutNet(config).eval()

        self.assertLessEqual(model.fp32_param_bytes(), fr.MAX_FP32_BYTES)
        self.assertLessEqual(model.estimate_macs(1), 12_000)

        rng = np.random.default_rng(1)
        b, a = 8, 10
        obs = torch.from_numpy(rng.normal(size=(b, OBS_DIM)).astype(np.float32))
        acts = torch.from_numpy(rng.normal(size=(b, a, ACT_DIM)).astype(np.float32))
        codes = torch.stack([torch.randint(limit, (b, a)) for limit in v2.CODE_LIMITS], dim=-1)
        counts = torch.tensor([1, 2, 3, 5, 7, 10, 4, 6])
        mask = torch.arange(a)[None, :] < counts[:, None]

        logits = model(obs, acts, codes, mask)
        self.assertEqual(logits.shape, (b, a))
        self.assertTrue(torch.isfinite(logits[mask]).all())
        self.assertTrue((logits[~mask] == MASKED).all())

        # Changing any observation slot outside FAST_OBS_INDICES must have zero effect on logits.
        obs_perturbed = obs.clone()
        unused = sorted(set(range(OBS_DIM)) - set(fr.FAST_OBS_INDICES))
        obs_perturbed[:, unused] += 99.0
        logits_perturbed = model(obs_perturbed, acts, codes, mask)
        self.assertTrue(torch.equal(logits, logits_perturbed))

    def test_twin_kl_distillation_decreases_across_decision_types(self) -> None:
        shard_path = _make_decision_shard(self.dir / "decisions.mdsx2", ruleset="no_mercy", num_players=4, games=50)
        data = ShardDataset.open([shard_path], self.dir / "cache")
        train_rows, val_rows = data.split(0.2, seed=0)

        model = fr.FastRolloutNet(fr.FastRolloutConfig(num_players=4))
        args = self._target_args(tau=0.05, unsearched_floor=0.02)
        args.batch_size = 64

        before = fr.evaluate_rollout(model, data, val_rows, args, CPU)
        assert before is not None
        # Confirm synthetic shard covers MainTurn, RespondJsn, PayDebt, DebtCardPlay, and Discard.
        for dec in ("main turn", "respond", "pay", "debt card", "discard"):
            self.assertIn(dec, before["by_decision"])

        opt = torch.optim.AdamW(model.parameters(), lr=8e-3, weight_decay=0.01)
        model.train()
        for epoch in range(20):
            for batch in data.plan(train_rows, 64, (0, epoch)).batches(CPU):
                logits = model(batch.obs, batch.acts, batch.codes, batch.act_mask)
                loss_sum, loss_w, _ = fr.distillation_loss(logits, batch, args)
                loss = loss_sum / loss_w.clamp(min=1e-9)
                opt.zero_grad(set_to_none=True)
                loss.backward()
                opt.step()

        after = fr.evaluate_rollout(model, data, val_rows, args, CPU)
        assert after is not None
        self.assertLess(after["val_policy"], before["val_policy"] * 0.5)
        self.assertLess(after["val_policy_kl"], before["val_policy_kl"] * 0.5)
        self.assertGreater(after["val_top1"], 0.9)
        # Verify JSN and PayDebt decisions specifically improved.
        self.assertGreater(after["by_decision"]["respond"]["top1"], 0.85)
        self.assertGreater(after["by_decision"]["pay"]["top1"], 0.9)

    def test_tau_and_unsearched_floor_affect_distillation_target(self) -> None:
        shard_path = _make_decision_shard(self.dir / "targets.mdsx2", ruleset="no_mercy", num_players=4, games=12)
        data = ShardDataset.open([shard_path], self.dir / "cache")
        batch = next(data.plan(np.arange(len(data)), len(data)).batches(CPU))
        model = fr.FastRolloutNet(fr.FastRolloutConfig(num_players=4)).eval()
        with torch.no_grad():
            logits = model(batch.obs, batch.acts, batch.codes, batch.act_mask)
            sharp_sum, _, _ = fr.distillation_loss(logits, batch, self._target_args(tau=0.01, unsearched_floor=0.0))
            smooth_sum, _, _ = fr.distillation_loss(logits, batch, self._target_args(tau=0.20, unsearched_floor=0.0))
            floor_sum, _, _ = fr.distillation_loss(logits, batch, self._target_args(tau=0.01, unsearched_floor=0.15))
        self.assertNotAlmostEqual(float(sharp_sum), float(smooth_sum), places=2)
        self.assertNotAlmostEqual(float(sharp_sum), float(floor_sum), places=2)

    def test_hit_mask_popcount_clamping_parity(self) -> None:
        config = fr.FastRolloutConfig(num_players=4)
        model = fr.FastRolloutNet(config).eval()
        obs = torch.zeros((2, OBS_DIM), dtype=torch.float32)
        acts = torch.zeros((2, 3, ACT_DIM), dtype=torch.float32)
        codes = torch.zeros((2, 3, v2.CODE_WIDTH), dtype=torch.long)
        # 4 set bits (0b00001111) and 8 set bits (0b11111111) both clamp to hit_count = 4.
        codes[0, 0, 0] = 0b0000_1111
        codes[0, 1, 0] = 0b1111_1111
        codes[0, 2, 0] = 0b0000_0001
        mask = torch.tensor([[True, True, True], [True, False, False]])

        logits_pt = model(obs, acts, codes, mask)
        self.assertTrue(torch.allclose(logits_pt[0, 0], logits_pt[0, 1], atol=1e-6))

        blob = fr.pack_mdfr1(model.state_dict(), config, "no_mercy", quant="fp32")
        report = fr.verify_mdfr1_export(model, blob, obs, acts, codes, mask, max_abs_tol=1e-5, min_top1_agreement=1.0)
        self.assertTrue(report["passed"])

    def test_categorical_code_clamping_and_flag_bits_validation(self) -> None:
        with self.assertRaises(ValueError):
            fr.FastRolloutConfig(num_players=2, num_flag_bits=9)

        config = fr.FastRolloutConfig(num_players=4)
        model = fr.FastRolloutNet(config).eval()
        obs = torch.ones((2, OBS_DIM), dtype=torch.float32) * 0.25
        acts = torch.ones((2, 2, ACT_DIM), dtype=torch.float32) * 0.1
        # Row 0: negative and out-of-range categorical codes; Row 1: exact clamped equivalents.
        codes = torch.tensor(
            [
                [[0, -5, 99, -2, 0xFF], [0, 50, -3, 128, 0x05]],
                [[0, 0, config.num_color_codes - 1, 0, 0xFF], [0, config.num_color_codes - 1, 0, config.num_card_buckets - 1, 0x05]],
            ],
            dtype=torch.long,
        )
        mask = torch.ones((2, 2), dtype=torch.bool)

        logits_pt = model(obs, acts, codes, mask)
        self.assertTrue(torch.allclose(logits_pt[0], logits_pt[1], atol=1e-6))

        blob = fr.pack_mdfr1(model.state_dict(), config, "no_mercy", quant="fp32")
        decoded = fr.read_mdfr1(blob)
        logits_np = fr.mdfr1_forward_numpy(decoded, obs.numpy(), acts.numpy(), codes.numpy(), mask.numpy())
        self.assertTrue(np.allclose(logits_np[0], logits_np[1], atol=1e-6))
        self.assertTrue(np.allclose(logits_pt.detach().numpy(), logits_np, atol=1e-5))


class MDFR1ExportTest(FastRolloutCase):
    def test_mdfr1_size_header_roundtrip_and_quantization_parity(self) -> None:
        config = fr.FastRolloutConfig(num_players=4)
        model = fr.FastRolloutNet(config).eval()
        # Give realistic trained-magnitude weights.
        with torch.no_grad():
            for name, p in model.named_parameters():
                if "bias" in name:
                    p.normal_(0.0, 0.05)
                else:
                    p.normal_(0.0, 0.15)

        int8_blob = fr.pack_mdfr1(model.state_dict(), config, "no_mercy", quant="int8")
        self.assertEqual(int8_blob[:8], fr.MDFR_MAGIC)
        self.assertLessEqual(len(int8_blob), fr.MAX_INT8_BYTES)
        self.assertLessEqual(len(int8_blob), 15_000)

        decoded = fr.read_mdfr1(int8_blob)
        self.assertEqual(decoded.version, fr.MDFR_VERSION)
        self.assertEqual(decoded.ruleset, "no_mercy")
        self.assertEqual(decoded.quant, "int8")
        self.assertEqual(decoded.config, config)
        self.assertEqual(tuple(decoded.obs_indices.tolist()), fr.FAST_OBS_INDICES)

        rng = np.random.default_rng(42)
        b, a = 128, 12
        obs = torch.from_numpy(rng.uniform(0.0, 1.0, size=(b, OBS_DIM)).astype(np.float32))
        acts = torch.from_numpy(rng.uniform(0.0, 0.5, size=(b, a, ACT_DIM)).astype(np.float32))
        codes = torch.stack([torch.randint(limit, (b, a)) for limit in v2.CODE_LIMITS], dim=-1)
        counts = torch.from_numpy(rng.integers(2, a + 1, size=b))
        mask = torch.arange(a)[None, :] < counts[:, None]

        report = fr.verify_mdfr1_export(model, int8_blob, obs, acts, codes, mask, max_abs_tol=0.08, min_top1_agreement=0.95)
        self.assertTrue(report["passed"])
        self.assertLess(report["max_abs_diff"], 0.08)
        self.assertGreaterEqual(report["top1_agreement"], 0.95)
        self.assertTrue(report["masked_ok"])

        # FP32 export must match PyTorch FP32 to float32 machine precision.
        fp32_blob = fr.pack_mdfr1(model.state_dict(), config, "classic", quant="fp32")
        fp32_report = fr.verify_mdfr1_export(
            model, fp32_blob, obs, acts, codes, mask, max_abs_tol=1e-4, min_top1_agreement=1.0
        )
        self.assertTrue(fp32_report["passed"])
        self.assertLess(fp32_report["max_abs_diff"], 1e-4)

    def test_read_mdfr1_rejects_corrupt_files(self) -> None:
        config = fr.FastRolloutConfig(num_players=3)
        model = fr.FastRolloutNet(config).eval()
        blob = fr.pack_mdfr1(model.state_dict(), config, "classic", quant="int8")

        # Bad magic
        with self.assertRaises(ValueError):
            fr.read_mdfr1(b"BADMAGIC" + blob[8:])
        # Truncated
        with self.assertRaises(ValueError):
            fr.read_mdfr1(blob[:-1])
        # Trailing bytes
        with self.assertRaises(ValueError):
            fr.read_mdfr1(blob + b"\x00")
        # Bad version
        bad_ver = bytearray(blob)
        bad_ver[8] = 99
        with self.assertRaises(ValueError):
            fr.read_mdfr1(bytes(bad_ver))
        # Duplicate obs index
        bad_idx = bytearray(blob)
        struct.pack_into("<HH", bad_idx, fr.MDFR_HEADER.size, 7, 7)
        with self.assertRaises(ValueError):
            fr.read_mdfr1(bytes(bad_idx))

    def test_verify_mdfr1_detects_corrupted_weights(self) -> None:
        config = fr.FastRolloutConfig(num_players=2)
        model = fr.FastRolloutNet(config).eval()
        blob = bytearray(fr.pack_mdfr1(model.state_dict(), config, "classic", quant="int8"))
        # Flip sign on the last act_bias f32 entries after forcing a nonzero bias.
        with torch.no_grad():
            model.act_bias.weight.fill_(1.0)
        blob = bytearray(fr.pack_mdfr1(model.state_dict(), config, "classic", quant="int8"))
        struct.pack_into("<f", blob, len(blob) - 4, -5.0)

        obs = torch.ones((4, OBS_DIM), dtype=torch.float32) * 0.1
        acts = torch.ones((4, 3, ACT_DIM), dtype=torch.float32)
        codes = torch.zeros((4, 3, v2.CODE_WIDTH), dtype=torch.long)
        mask = torch.ones((4, 3), dtype=torch.bool)

        report = fr.verify_mdfr1_export(model, bytes(blob), obs, acts, codes, mask, strict=False)
        self.assertFalse(report["passed"])
        self.assertGreater(report["max_abs_diff"], 1.0)
        with self.assertRaises(ValueError):
            fr.verify_mdfr1_export(model, bytes(blob), obs, acts, codes, mask, strict=True)

    def test_checkpoint_roundtrip(self) -> None:
        config = fr.FastRolloutConfig(num_players=2)
        model = fr.FastRolloutNet(config).eval()
        ckpt = self.dir / "fast.pt"
        fr.save_fast_checkpoint(ckpt, model, {"ruleset": "classic"}, {"val_policy": 0.42})
        loaded, payload = fr.load_fast_checkpoint(ckpt, CPU)
        self.assertEqual(loaded.config, config)
        self.assertEqual(payload["meta"]["ruleset"], "classic")
        for key, tensor in model.state_dict().items():
            self.assertTrue(torch.equal(tensor, loaded.state_dict()[key]))


class CliSmokeTest(FastRolloutCase):
    def test_cli_run_on_synthetic_shard_writes_and_verifies_mdfr1(self) -> None:
        shard_path = _make_decision_shard(self.dir / "tiny.mdsx2", ruleset="classic", num_players=3, games=24, seed=5)
        out_mdfr = self.dir / "out" / "classic_3p.mdfr"

        rc = fr.main([
            "--shards", str(shard_path),
            "--out", str(out_mdfr),
            "--device", "cpu",
            "--epochs", "3",
            "--evals-per-epoch", "1",
            "--batch-size", "64",
            "--lr", "5e-3",
            "--tau", "0.05",
            "--unsearched-floor", "0.02",
        ])
        self.assertEqual(rc, 0)
        self.assertTrue(out_mdfr.exists())
        blob = out_mdfr.read_bytes()
        self.assertLessEqual(len(blob), fr.MAX_INT8_BYTES)
        decoded = fr.read_mdfr1(blob)
        self.assertEqual(decoded.ruleset, "classic")
        self.assertEqual(decoded.config.num_players, 3)

        log_path = out_mdfr.parent / f"{out_mdfr.stem}.jsonl"
        self.assertTrue(log_path.exists())
        self.assertTrue((out_mdfr.parent / f"{out_mdfr.stem}.best.pt").exists())
        self.assertTrue((out_mdfr.parent / f"{out_mdfr.stem}.last.pt").exists())
        rows = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines() if line.strip()]
        kinds = {r["kind"] for r in rows}
        self.assertTrue({"eval", "export", "done"}.issubset(kinds))
        export_row = next(r for r in rows if r["kind"] == "export")
        self.assertTrue(export_row["passed"])
        self.assertLess(export_row["max_abs_diff"], 0.08)
        self.assertIn("peak_ram_gb", export_row)

    def test_cli_smoke_flag_with_directory_out(self) -> None:
        out_dir = self.dir / "smoke_dir"
        rc = fr.main(["--smoke", "--out", str(out_dir), "--device", "cpu", "--epochs", "1"])
        self.assertEqual(rc, 0)
        mdfr_path = out_dir / "fast_rollout.mdfr"
        self.assertTrue(mdfr_path.exists())
        self.assertLessEqual(mdfr_path.stat().st_size, fr.MAX_INT8_BYTES)

    def test_cli_graceful_pause_on_time_limit_still_saves_and_exports(self) -> None:
        shard_path = _make_decision_shard(self.dir / "pause.mdsx2", ruleset="no_mercy", num_players=4, games=16)
        out_dir = self.dir / "pause_run"
        rc = fr.main([
            "--shards", str(shard_path),
            "--out", str(out_dir),
            "--device", "cpu",
            "--epochs", "5",
            "--batch-size", "32",
            "--max-minutes", "0.0",
        ])
        self.assertEqual(rc, 0)
        self.assertTrue((out_dir / "last.pt").exists())
        self.assertTrue((out_dir / "fast_rollout.mdfr").exists())
        rows = [json.loads(line) for line in (out_dir / "fast-rollout.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
        paused = [r for r in rows if r["kind"] == "paused"]
        self.assertEqual(len(paused), 1)
        self.assertEqual(paused[0]["reason"], "time limit")
        self.assertIn("peak_ram_gb", paused[0])

    def test_stale_checkpoint_is_never_exported_by_paused_second_run(self) -> None:
        shared_dir = self.dir / "shared_runs"
        shared_dir.mkdir()
        # Plant BOTH a legacy unscoped best.pt AND a stem-matching stale c2.best.pt from a different 4p model.
        stale_model = fr.FastRolloutNet(fr.FastRolloutConfig(num_players=4)).eval()
        with torch.no_grad():
            stale_model.act_bias.weight.fill_(7.5)
        fr.save_fast_checkpoint(shared_dir / "best.pt", stale_model, {"ruleset": "no_mercy"}, {"val_policy": 0.01})
        fr.save_fast_checkpoint(shared_dir / "c2.best.pt", stale_model, {"ruleset": "no_mercy"}, {"val_policy": 0.01})

        shard_c2 = _make_decision_shard(self.dir / "c2.mdsx2", ruleset="classic", num_players=2, games=12, seed=11)
        out_c2 = shared_dir / "c2.mdfr"
        rc = fr.main([
            "--shards", str(shard_c2),
            "--out", str(out_c2),
            "--device", "cpu",
            "--epochs", "3",
            "--batch-size", "32",
            "--max-minutes", "0.0",
        ])
        self.assertEqual(rc, 0)
        decoded = fr.read_mdfr1(out_c2.read_bytes())
        # Must export THIS run's 2p classic model (zero-init act_bias), never the stale 4p checkpoint (7.5 act_bias).
        self.assertEqual(decoded.ruleset, "classic")
        self.assertEqual(decoded.config.num_players, 2)
        self.assertLess(float(np.abs(decoded.weights["act_bias.weight"]).max()), 1e-3)
        self.assertTrue((shared_dir / "c2.last.pt").exists())
        self.assertTrue((shared_dir / "c2.jsonl").exists())

    def test_arg_validation_and_finite_json_when_no_eval_occurs(self) -> None:
        shard_path = _make_decision_shard(self.dir / "args.mdsx2", ruleset="classic", num_players=2, games=8)
        bad_cases = [
            ["--epochs=-1"],
            ["--lr=0"],
            ["--lr=-1e-3"],
            ["--weight-decay=-0.01"],
            ["--warmup=-0.1"],
            ["--unsearched-weight=-0.25"],
        ]
        for extra in bad_cases:
            with self.assertRaises(ValueError, msg=f"expected ValueError for {extra}"):
                fr.main(["--shards", str(shard_path), "--out", str(self.dir / "bad"), "--device", "cpu", *extra])

        # Verify no Infinity is emitted to JSONL even if best_val_policy remains unset.
        out_dir = self.dir / "no_eval_done"
        with mock.patch.object(fr, "evaluate_rollout", return_value={"val_policy": None, "by_decision": {}}):
            rc = fr.main([
                "--shards", str(shard_path),
                "--out", str(out_dir),
                "--device", "cpu",
                "--epochs", "0",
            ])
        self.assertEqual(rc, 0)
        raw = (out_dir / "fast-rollout.jsonl").read_text(encoding="utf-8")
        self.assertNotIn("Infinity", raw)
        rows = [json.loads(line, parse_constant=lambda c: (_ for _ in ()).throw(ValueError(c)))
                for line in raw.splitlines() if line.strip()]
        done = next(r for r in rows if r["kind"] == "done")
        self.assertIsNone(done["best_val_policy"])

    def test_replace_atomic_retries_permission_error(self) -> None:
        src = self.dir / "tmp.partial"
        dst = self.dir / "final.bin"
        src.write_bytes(b"ok")
        real_replace = fr.os.replace
        calls = {"n": 0}

        def flaky_replace(a: Path, b: Path) -> None:
            calls["n"] += 1
            if calls["n"] < 3:
                raise PermissionError("locked by reader")
            real_replace(a, b)

        with mock.patch.object(fr.os, "replace", side_effect=flaky_replace), mock.patch.object(fr.time, "sleep"):
            fr._replace_atomic(src, dst)
        self.assertEqual(calls["n"], 3)
        self.assertEqual(dst.read_bytes(), b"ok")

    def test_teacher_distillation_on_mdsx3_and_mdfr1_parity(self) -> None:
        shard_v3 = _make_decision_shard(
            self.dir / "v3_4p.mdsx3", ruleset="no_mercy", num_players=4, games=30, seed=23, obs_dim=v2.OBS_DIM_V3
        )
        # Build a 304-dim teacher with structured action logits learnable by FastRolloutNet.
        teacher_cfg = ModelConfigV2(num_players=4, hidden=64, num_blocks=2, act_hidden=32, obs_dim=v2.OBS_DIM_V3)
        teacher = DealSuphxNetV2(teacher_cfg).eval()
        with torch.no_grad():
            for head in (teacher.scorer, teacher.value_head, teacher.belief_head):
                head[-1].weight.normal_(std=0.25)
        teacher_pt = self.dir / "teacher_4p_v3.pt"
        save_checkpoint(teacher_pt, teacher, {"ruleset": "no_mercy"}, {})

        # 1. Pure teacher KL distillation (--distill-alpha 1.0) on MDSX3 (304-dim).
        out_pure = self.dir / "pure_v3" / "rollout.mdfr"
        rc = fr.main([
            "--shards", str(shard_v3),
            "--out", str(out_pure),
            "--teacher-ckpt", str(teacher_pt),
            "--distill-temp", "1.5",
            "--distill-alpha", "1.0",
            "--device", "cpu",
            "--epochs", "4",
            "--evals-per-epoch", "1",
            "--batch-size", "64",
            "--lr", "8e-3",
        ])
        self.assertEqual(rc, 0)
        self.assertTrue(out_pure.exists())
        blob = out_pure.read_bytes()
        self.assertLessEqual(len(blob), fr.MAX_INT8_BYTES)
        decoded = fr.read_mdfr1(blob)
        self.assertEqual(decoded.ruleset, "no_mercy")
        self.assertEqual(decoded.config.num_players, 4)
        self.assertEqual(decoded.config.obs_dim, OBS_DIM)

        log_rows = [
            json.loads(line)
            for line in (out_pure.parent / "rollout.jsonl").read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]
        eval_rows = [r for r in log_rows if r["kind"] == "eval"]
        self.assertGreaterEqual(len(eval_rows), 2)
        self.assertIn("val_teacher_kl", eval_rows[0])
        self.assertLess(eval_rows[-1]["val_teacher_kl"], eval_rows[0]["val_teacher_kl"])
        export_row = next(r for r in log_rows if r["kind"] == "export")
        self.assertTrue(export_row["passed"])

        # 2. Blended teacher + search distillation (--distill-alpha 0.5) on MDSX3.
        out_blend = self.dir / "blend_v3" / "rollout.mdfr"
        rc_blend = fr.main([
            "--shards", str(shard_v3),
            "--out", str(out_blend),
            "--teacher-ckpt", str(teacher_pt),
            "--distill-temp", "1.5",
            "--distill-alpha", "0.5",
            "--device", "cpu",
            "--epochs", "2",
            "--evals-per-epoch", "1",
            "--batch-size", "64",
        ])
        self.assertEqual(rc_blend, 0)
        self.assertTrue(out_blend.exists())

        # 3. Mismatched teacher obs_dim (256 teacher on 304 shard) must fail fast.
        teacher_v2 = DealSuphxNetV2(ModelConfigV2(num_players=4, hidden=32, num_blocks=1, act_hidden=16, obs_dim=OBS_DIM))
        teacher_v2_pt = self.dir / "teacher_4p_v2.pt"
        save_checkpoint(teacher_v2_pt, teacher_v2, {"ruleset": "no_mercy"}, {})
        with self.assertRaisesRegex(ValueError, "obs_dim"):
            fr.main([
                "--shards", str(shard_v3),
                "--out", str(self.dir / "bad_v2_teacher"),
                "--teacher-ckpt", str(teacher_v2_pt),
                "--device", "cpu",
                "--epochs", "1",
            ])

    def test_compile_unwrapped_fast_checkpoint_save_and_load(self) -> None:
        class FakeCompiled(torch.nn.Module):
            def __init__(self, inner: fr.FastRolloutNet) -> None:
                super().__init__()
                self._orig_mod = inner

            def forward(self, *a: object, **kw: object) -> object:
                return self._orig_mod(*a, **kw)

        raw = fr.FastRolloutNet(fr.FastRolloutConfig(num_players=2))
        wrapped = FakeCompiled(raw)
        self.assertTrue(all(k.startswith("_orig_mod.") for k in wrapped.state_dict()))

        ckpt = self.dir / "unwrapped_fast.pt"
        fr.save_fast_checkpoint(ckpt, wrapped, {"ruleset": "classic"}, {"val_policy": 0.5})
        payload = torch.load(ckpt, map_location="cpu", weights_only=True)
        self.assertFalse(any(k.startswith("_orig_mod.") for k in payload["state"]))
        loaded, _ = fr.load_fast_checkpoint(ckpt, CPU)
        for k, v in raw.state_dict().items():
            self.assertTrue(torch.equal(v, loaded.state_dict()[k]), k)

        shard = _make_decision_shard(self.dir / "comp.mdsx2", ruleset="classic", num_players=2, games=16, seed=7)
        out_dir = self.dir / "comp_run"
        with mock.patch.object(v2_train, "maybe_compile", side_effect=lambda m, en, dev: FakeCompiled(m)):
            rc = fr.main([
                "--shards", str(shard),
                "--out", str(out_dir),
                "--device", "cpu",
                "--epochs", "1",
                "--batch-size", "64",
                "--compile",
            ])
        self.assertEqual(rc, 0)
        for name in ("best.pt", "last.pt"):
            p = torch.load(out_dir / name, map_location="cpu", weights_only=True)
            self.assertFalse(any(k.startswith("_orig_mod.") for k in p["state"]), name)
            fr.load_fast_checkpoint(out_dir / name, CPU)


if __name__ == "__main__":
    unittest.main()
