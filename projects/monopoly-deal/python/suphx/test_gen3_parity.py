"""Unit tests for Gen 3 P3 (`MDFR1`) + P5 (`ClassicJsnSubgame` DCFR) cross-language parity vectors.

Run from `projects/monopoly-deal`:
    /private/tmp/suphx-v2/venv/bin/python -m unittest python.suphx.test_gen3_parity -v
"""

from __future__ import annotations

import base64
import copy
import hashlib
import json
import tempfile
import unittest
from pathlib import Path

import numpy as np
import torch

from . import fast_rollout as fr
from . import gen3_parity as gp
from .layout import ACT_DIM, OBS_DIM
from .model import MASKED


class Gen3ParityDeterminismAndCliTest(unittest.TestCase):
    def setUp(self) -> None:
        torch.set_num_threads(2)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)

    def test_deterministic_byte_identical_json_output(self) -> None:
        v1 = gp.build_parity_vectors()
        v2 = gp.build_parity_vectors()
        s1 = gp.serialize_vectors(v1)
        s2 = gp.serialize_vectors(v2)
        self.assertEqual(s1.encode("utf-8"), s2.encode("utf-8"))
        self.assertEqual(hashlib.sha256(s1.encode("utf-8")).hexdigest(), hashlib.sha256(s2.encode("utf-8")).hexdigest())

        # Must be valid strict JSON with zero NaN/Infinity tokens and compact size (< 100 KiB).
        self.assertNotIn("NaN", s1)
        self.assertNotIn("Infinity", s1)
        self.assertLess(len(s1.encode("utf-8")), 100 * 1024)
        parsed = json.loads(
            s1,
            parse_constant=lambda c: (_ for _ in ()).throw(ValueError(f"non-finite constant {c}")),
        )
        report = gp.verify_vectors(parsed, check_determinism=True)
        self.assertTrue(report["passed"])
        self.assertTrue(report["deterministic"])
        self.assertEqual(report["mdfr1"]["cases_verified"], 4)
        self.assertLess(report["mdfr1"]["max_abs_diff"], gp.MDFR1_PARITY_TOL)
        self.assertEqual(report["dcfr"]["fixtures_verified"], 4)
        self.assertLess(report["dcfr"]["max_exploitability"], gp.DCFR_MAX_EXPLOITABILITY)

    def test_cli_out_and_verify_roundtrip_byte_identical(self) -> None:
        out_a = self.dir / "sub" / "parity_a.json"
        out_b = self.dir / "sub" / "parity_b.json"

        self.assertEqual(gp.main(["--out", str(out_a)]), 0)
        self.assertEqual(gp.main(["--out", str(out_b)]), 0)
        self.assertTrue(out_a.exists())
        self.assertTrue(out_b.exists())
        self.assertEqual(out_a.read_bytes(), out_b.read_bytes())

        self.assertEqual(gp.main(["--verify", str(out_a)]), 0)
        self.assertEqual(gp.main([]), 0)


class Mdfr1ParityVectorTest(unittest.TestCase):
    def setUp(self) -> None:
        torch.set_num_threads(2)
        self.vec = gp.build_mdfr1_vector()

    def test_tiny_config_binary_encoding_and_zero_weight_rows(self) -> None:
        cfg = self.vec["config"]
        self.assertEqual(cfg["state_hidden"], 8)
        self.assertEqual(cfg["emb_dim"], 8)
        self.assertEqual(cfg["obs_dim"], OBS_DIM)
        self.assertEqual(cfg["fast_obs_dim"], fr.FAST_OBS_DIM)
        self.assertEqual(cfg["act_dim"], ACT_DIM)
        self.assertEqual(tuple(cfg["obs_indices"]), fr.FAST_OBS_INDICES)

        for key, quant in (("mdfr1_int8", "int8"), ("mdfr1_fp32", "fp32")):
            payload = self.vec[key]
            raw_b64 = base64.b64decode(payload["base64"], validate=True)
            raw_hex = bytes.fromhex(payload["hex"])
            self.assertEqual(raw_b64, raw_hex)
            self.assertEqual(len(raw_b64), payload["byte_len"])
            self.assertEqual(hashlib.sha256(raw_b64).hexdigest(), payload["sha256"])
            self.assertEqual(raw_b64[:8], fr.MDFR_MAGIC)

            decoded = fr.read_mdfr1(raw_b64)
            self.assertEqual(decoded.quant, quant)
            self.assertEqual(decoded.ruleset, self.vec["ruleset"])
            self.assertEqual(decoded.config.state_hidden, 8)
            self.assertEqual(decoded.config.emb_dim, 8)

        # Verify every declared zero weight row has exact scale=0.0 and zero steps in packed int8 bytes.
        int8_blob = base64.b64decode(self.vec["mdfr1_int8"]["base64"], validate=True)
        decoded_int8 = fr.read_mdfr1(int8_blob)
        self.assertEqual(len(self.vec["zero_weight_rows"]), len(gp.MDFR1_MATRIX_ORDER))
        for entry in self.vec["zero_weight_rows"]:
            scale, steps = gp._inspect_int8_row(int8_blob, decoded_int8.config, entry["matrix"], entry["row"])
            self.assertEqual(scale, 0.0)
            self.assertTrue(np.all(steps == 0))
            self.assertTrue(np.all(decoded_int8.weights[entry["matrix"]][entry["row"]] == 0.0))

    def test_mdfr1_four_diverse_cases_roundtrip_and_pytorch_fp32_parity(self) -> None:
        cases_by_name = {c["name"]: c for c in self.vec["cases"]}
        self.assertEqual(
            set(cases_by_name),
            {"main_turn_normal", "respond_jsn", "out_of_range_clamped_codes", "all_zero_weight_row"},
        )

        int8_blob = base64.b64decode(self.vec["mdfr1_int8"]["base64"], validate=True)
        fp32_blob = base64.b64decode(self.vec["mdfr1_fp32"]["base64"], validate=True)
        decoded_int8 = fr.read_mdfr1(int8_blob)
        decoded_fp32 = fr.read_mdfr1(fp32_blob)
        pt_model, _ = gp._build_seeded_mdfr1_model(seed=self.vec["seed"])

        for name, case in cases_by_name.items():
            obs = np.asarray(case["obs"], dtype=np.float32)[None, :]
            acts = np.asarray(case["acts"], dtype=np.float32)[None, :, :]
            codes = np.asarray(case["codes"], dtype=np.int64)[None, :, :]
            mask = np.asarray(case["act_mask"], dtype=bool)[None, :]

            # All code entries fit in u8 for direct Rust deserialization.
            self.assertTrue(np.all((codes >= 0) & (codes <= 255)), msg=name)

            got_int8 = fr.mdfr1_forward_numpy(decoded_int8, obs, acts, codes, mask)[0]
            exp_int8 = np.asarray(case["expected_int8"]["logits"], dtype=np.float32)
            diff_int8 = float(np.abs(got_int8[mask[0]] - exp_int8[mask[0]]).max())
            self.assertLess(diff_int8, 1e-6, msg=f"{name} int8 diff={diff_int8}")
            self.assertEqual(int(np.argmax(got_int8)), case["expected_int8"]["argmax"], msg=name)
            self.assertTrue((got_int8[~mask[0]] == MASKED).all(), msg=name)

            got_fp32 = fr.mdfr1_forward_numpy(decoded_fp32, obs, acts, codes, mask)[0]
            exp_fp32 = np.asarray(case["expected_fp32"]["logits"], dtype=np.float32)
            diff_fp32 = float(np.abs(got_fp32[mask[0]] - exp_fp32[mask[0]]).max())
            self.assertLess(diff_fp32, 1e-6, msg=f"{name} fp32 diff={diff_fp32}")
            self.assertEqual(int(np.argmax(got_fp32)), case["expected_fp32"]["argmax"], msg=name)

            # Confirm PyTorch FastRolloutNet matches pure-NumPy fp32 export to < 1e-6.
            with torch.no_grad():
                pt_logits = pt_model(
                    torch.from_numpy(obs),
                    torch.from_numpy(acts),
                    torch.from_numpy(codes),
                    torch.from_numpy(mask),
                )[0].numpy()
            pt_diff = float(np.abs(pt_logits[mask[0]] - got_fp32[mask[0]]).max())
            self.assertLess(pt_diff, 1e-6, msg=f"{name} torch vs numpy fp32 diff={pt_diff}")

        # Out-of-range clamped codes: action 0 and action 1 must produce identical logits.
        clamped = cases_by_name["out_of_range_clamped_codes"]
        for exp_key in ("expected_int8", "expected_fp32"):
            logits = clamped[exp_key]["logits"]
            self.assertLess(abs(logits[0] - logits[1]), 1e-6)
            self.assertEqual(clamped[exp_key]["argmax"], 2)


class DcfrParityVectorsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.fixtures = gp.build_dcfr_vectors()

    def test_four_canonical_fixtures_leaf_budgets_and_exact_dcfr_parity(self) -> None:
        expected_names = ["1-JSN bait", "double-JSN duel", "0-plays-left post-bait", "high JSN prior"]
        self.assertEqual([f["name"] for f in self.fixtures], expected_names)

        for fixture in self.fixtures:
            name = fixture["name"]
            sc = fixture["subgame_config"]
            stats = fixture["tree_stats"]
            exp = fixture["expected"]

            self.assertIn(sc["a_jsn"], (0, 1, 2), msg=name)
            self.assertIn(sc["plays_left"], (1, 2, 3), msg=name)
            self.assertEqual(len(sc["prior"]), 3, msg=name)
            self.assertAlmostEqual(sum(sc["prior"]), 1.0, places=12, msg=name)

            # Classic 2P leaf budgets: <= 14 unique public BoardOutcome leaves, <= 28 terminal leaves.
            self.assertLessEqual(stats["num_unique_board_leaves"], gp.MAX_PUBLIC_BOARD_LEAVES, msg=name)
            self.assertLessEqual(stats["num_terminal_leaves"], gp.MAX_TERMINAL_LEAVES, msg=name)
            self.assertEqual(len(fixture["unique_board_outcomes"]), stats["num_unique_board_leaves"], msg=name)
            self.assertEqual(len(fixture["terminal_leaves"]), stats["num_terminal_leaves"], msg=name)

            # Reconstruct ClassicJsnSubgame strictly from serialized JSON leaf table and re-solve.
            sg = gp._reconstruct_subgame_from_fixture(fixture)
            sg.game.validate_perfect_recall()
            dc = fixture["dcfr_config"]
            sol = sg.solve_dcfr(
                iterations=dc["iterations"],
                alpha=dc["alpha"],
                beta=dc["beta"],
                gamma=dc["gamma"],
                predictive=dc["predictive"],
            )

            self.assertLess(sol.exploitability, 1e-4, msg=f"{name} exp={sol.exploitability:.3e}")
            self.assertAlmostEqual(sol.exploitability, exp["exploitability"], places=12, msg=name)
            self.assertAlmostEqual(sol.game_value_p0, exp["root_ev"], places=12, msg=name)

            root_actions, root_probs = sol.strategy_by_key["A:root"]
            self.assertEqual(list(root_actions), exp["root_actions"], msg=name)
            self.assertAlmostEqual(sum(root_probs), 1.0, places=12, msg=name)
            for p_got, p_exp in zip(root_probs, exp["root_strategy"], strict=True):
                self.assertAlmostEqual(p_got, p_exp, places=12, msg=name)

            # Verify every single infoset strategy matches exactly.
            self.assertEqual(len(exp["infoset_strategies"]), sg.game.num_infosets, msg=name)
            for i, rec in enumerate(exp["infoset_strategies"]):
                self.assertEqual(rec["key"], sg.game.infosets[i].key, msg=name)
                self.assertAlmostEqual(sum(rec["probs"]), 1.0, places=12, msg=name)
                for p_got, p_exp in zip(sol.strategies[i], rec["probs"], strict=True):
                    self.assertAlmostEqual(p_got, p_exp, places=12, msg=name)


class ParityVerifierTamperDetectionTest(unittest.TestCase):
    def setUp(self) -> None:
        self.base = gp.build_parity_vectors()

    def test_verify_vectors_catches_mdfr1_sha256_logit_and_argmax_tampering(self) -> None:
        bad_sha = copy.deepcopy(self.base)
        bad_sha["mdfr1"]["mdfr1_int8"]["sha256"] = "0" * 64
        with self.assertRaises(ValueError):
            gp.verify_vectors(bad_sha, check_determinism=False)

        bad_logit = copy.deepcopy(self.base)
        bad_logit["mdfr1"]["cases"][0]["expected_int8"]["logits"][0] += 5e-5
        with self.assertRaises(ValueError):
            gp.verify_vectors(bad_logit, check_determinism=False)

        bad_argmax = copy.deepcopy(self.base)
        cur = bad_argmax["mdfr1"]["cases"][1]["expected_int8"]["argmax"]
        bad_argmax["mdfr1"]["cases"][1]["expected_int8"]["argmax"] = 1 - cur
        with self.assertRaises(ValueError):
            gp.verify_vectors(bad_argmax, check_determinism=False)

    def test_verify_vectors_catches_dcfr_strategy_ev_and_exploitability_tampering(self) -> None:
        bad_strat = copy.deepcopy(self.base)
        bad_strat["dcfr_subgames"][0]["expected"]["root_strategy"][0] += 1e-4
        with self.assertRaises(ValueError):
            gp.verify_vectors(bad_strat, check_determinism=False)

        bad_ev = copy.deepcopy(self.base)
        bad_ev["dcfr_subgames"][1]["expected"]["root_ev"] += 1e-4
        with self.assertRaises(ValueError):
            gp.verify_vectors(bad_ev, check_determinism=False)

        bad_exp = copy.deepcopy(self.base)
        bad_exp["dcfr_subgames"][2]["expected"]["exploitability"] = 5e-4
        with self.assertRaises(ValueError):
            gp.verify_vectors(bad_exp, check_determinism=False)

        bad_action_map = copy.deepcopy(self.base)
        bad_action_map["dcfr_subgames"][3]["expected"]["root_action_probs"]["FireBaitFirst"] -= 1e-3
        with self.assertRaises(ValueError):
            gp.verify_vectors(bad_action_map, check_determinism=False)


if __name__ == "__main__":
    unittest.main()
