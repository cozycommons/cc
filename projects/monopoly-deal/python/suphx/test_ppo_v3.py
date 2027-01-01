"""CPU-only coverage of the Gen 3 update and vector environment contract."""

from __future__ import annotations

import argparse
import copy
import json
import math
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
import torch

from . import cli, train_ppo_v3 as ppo, v2_export, vec_env
from .batching import ActionStore
from .layout import ACT_DIM, BELIEF_DIM, OBS_DIM, ORACLE_DIM
from .model import DealSuphxNet, ModelConfig
from .rollout import Collector, GameLog, League, Rollout, require_v3_env
from .v2_check import probe_batch
from .v2_dataset import ShardDataset, write_synthetic
from .v2_layout import CODE_WIDTH, NUM_CARD_BUCKETS, NUM_COLOR_CODES, OBS_DIM_V3
from .v2_model import DealSuphxNetV2, ModelConfigV2, load_checkpoint, save_checkpoint
from .vec_env import SELF_PLAY, SuphxVecEnv, find_library, load_library

CPU = torch.device("cpu")


class FakeEnv:
    """Two seats alternate. Every fourth step completes the game and reuses the buffers."""

    def __init__(self, n_envs: int = 4):
        self.n_envs, self.num_players, self.max_actions = n_envs, 2, 3
        self.tick = 0
        self.obs = np.zeros((n_envs, OBS_DIM_V3), np.float32)
        self.act = np.zeros((n_envs, 3, ACT_DIM), np.float32)
        self.codes = np.zeros((n_envs, 3, CODE_WIDTH), np.uint8)
        self.oracle = np.zeros((n_envs, ORACLE_DIM), np.float32)
        self.belief = np.zeros((n_envs, BELIEF_DIM), np.float32)
        self.belief_mask = np.ones_like(self.belief)
        self.act_counts = 1 + np.arange(n_envs) % 3
        self.legal = np.arange(3) < self.act_counts[:, None]
        self.winners = np.arange(n_envs) % 2

    def observe(self) -> None:
        self.players = (np.arange(self.n_envs) + self.tick) % 2
        self.obs[:, -1] = self.tick
        self.oracle[:, 0] = self.tick
        if not hasattr(self, "codes"):
            return
        self.codes[:, :, 1] = np.arange(3)
        self.codes[:, :, 3] = self.tick % 32
        self.codes[~self.legal] = 255  # Poison padding in the native buffers.
        self.act[:, :, 0] = self.codes[:, :, 1]

    def packed_actions(self) -> tuple[np.ndarray, np.ndarray]:
        return self.act[self.legal], np.r_[0, self.act_counts.cumsum()]

    def step(self, actions: np.ndarray) -> None:
        if not ((actions >= 0) & (actions < self.act_counts)).all():
            raise AssertionError("illegal action")
        self.tick += 1
        self.dones = np.full(self.n_envs, self.tick % 4 == 0)


class PPOTest(unittest.TestCase):
    def setUp(self) -> None:
        torch.set_num_threads(1)
        torch.manual_seed(12)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.init = self.root / "init.mdsw3"
        self.shard = self.root / "train.mdsx3"
        self.argv = ["--init", str(self.init), "--out", str(self.root / "run"), "--device", "cpu",
                     "--reanalyze-data", str(self.shard)]
        parser = argparse.ArgumentParser()
        ppo.add_args(parser)
        self.args = parser.parse_args(self.argv)
        self.args.ruleset, self.args.players = "no_mercy", 2
        self.args.val_fraction, self.args.split_seed = 0.2, 3
        config = ModelConfigV2(2, 32, 1, 16, obs_dim=OBS_DIM_V3, oracle_dim=ORACLE_DIM)
        self.model = DealSuphxNetV2(config).eval()
        with torch.no_grad():
            self.model.emb_color_from.weight.normal_()
            self.model.scorer[-1].weight.normal_(std=0.2)
        self.anchor = copy.deepcopy(self.model).requires_grad_(False)
        self.ema = copy.deepcopy(self.anchor)
        self.optimizer = torch.optim.AdamW(self.model.parameters(), lr=1e-3)

    def replay(self) -> ppo.Replay:
        write_synthetic(self.shard, games=15, obs_dim=OBS_DIM_V3)
        return ppo.Replay(ShardDataset.open([self.shard], self.root), self.args)

    @torch.no_grad()
    def rollout(self, size: int = 32) -> Rollout:
        batch = probe_batch(2, size=size, actions=5, obs_dim=OBS_DIM_V3)
        mask = batch.act_mask
        oracle = torch.randn(size, ORACLE_DIM)
        out, value = self.model.forward_with_critic(batch.obs, batch.acts, batch.codes, mask, oracle)
        chosen = out.logits.argmax(-1)
        logp = out.logits.log_softmax(-1).gather(1, chosen[:, None]).squeeze(1)
        adv = torch.linspace(-1, 1, size)
        return Rollout(obs=batch.obs, oracle=oracle, belief=batch.belief, belief_mask=batch.belief_mask,
                       actions=ActionStore.join([(batch.acts[mask], mask.sum(1))]), codes=batch.codes[mask],
                       chosen=chosen, logp=logp, value=value, guide=None, advantage=adv, target=value + adv,
                       keep=torch.ones(size, dtype=torch.bool), game=np.arange(size), seat=np.zeros(size, int))

    def update(self, data: Rollout, replay: ppo.Replay | None = None) -> dict:
        return ppo.ppo_v3_update_step(self.model, self.anchor, self.ema, self.optimizer,
                                      data, self.args, self.args.iters, replay)

    def test_defaults_cosine_and_positive_floor(self) -> None:
        args = self.args
        self.assertEqual((args.clip, args.target_kl, args.gamma, args.lam, args.critic_coef),
                         (0.15, 0.02, 0.995, 0.95, 0.5))
        self.assertEqual((args.ema_decay, args.reanalyze_fraction, args.reanalyze_coef), (0.995, 0.2, 0.25))
        args.iters = 5
        for i in range(1, 9):
            weight = (1 + math.cos(math.pi * min(1, (i - 1) / 4))) / 2
            plan = ppo.Schedule.at(i, args)
            self.assertAlmostEqual(plan.lr, 1.5e-5 + 6.5e-5 * weight)
            self.assertAlmostEqual(plan.entropy, 0.002 + 0.006 * weight)
            self.assertAlmostEqual(plan.kl, 0.03 + 0.09 * weight)
            self.assertGreaterEqual(plan.kl, 0.03)
        for name, value in (("kl_floor", 0), ("kl_coef", 0.01), ("reanalyze_fraction", 1),
                            ("ema_decay", 1), ("reanalyze_data", None), ("epochs", 0)):
            with self.subTest(name=name), mock.patch.object(args, name, value), self.assertRaises(ValueError):
                ppo.run(args)

    def test_pfsp_anchor_is_frozen_retired_opponents_finish_their_games(self) -> None:
        league = League(2, 2, pin_anchor=True)
        league.add(self.model, "iter0")
        frozen = league.members[0].model
        with torch.no_grad():
            self.model.trunk[0].bias.add_(1)
        self.assertFalse(frozen.training)
        self.assertFalse(any(p.requires_grad for p in frozen.parameters()))
        torch.testing.assert_close(frozen.trunk[0].bias, self.anchor.trunk[0].bias)
        for i in range(1, 6):
            league.add(self.model, f"iter{i}")
            league.drop_retired({1})
        self.assertEqual(set(league.report()), {"iter0", "iter5"})
        self.assertFalse(league.members[1].active)
        league.drop_retired(set())
        self.assertEqual(set(league.members), {0, 5})
        for _ in range(100):
            league.record(0, 0.0)
            league.record(5, 1.0)
        draws = league.sample(1000, np.random.default_rng(42))
        self.assertGreater((draws == 0).sum(), 900)
        for pin in (True, False):
            small = League(1, 2, pin_anchor=pin)
            small.add(self.anchor, "iter0")
            small.add(self.model, "iter1")
            self.assertEqual(list(small.report()), ["iter0" if pin else "iter1"])

    def test_replay_excludes_validation_and_rejects_incompatible_shards(self) -> None:
        replay = self.replay()
        _, held = replay.data.split(0.2, 3)
        batch = replay.draw(2 * len(replay.rows), CPU)
        self.assertFalse(np.intersect1d(replay.data.game[batch.index.numpy()], replay.data.game[held]).size)
        self.assertEqual(batch.obs.shape, (2 * len(replay.rows), 304))
        for width, players, rules in ((256, 2, "no_mercy"), (304, 3, "no_mercy"), (304, 2, "classic")):
            write_synthetic(self.shard, rules, players, games=5, obs_dim=width)
            with self.assertRaisesRegex(ValueError, "MDSX3"):
                ppo.Replay(ShardDataset.open([self.shard], self.root), self.args)

    def test_joint_loss_actor_ema_and_frozen_anchor(self) -> None:
        self.args.epochs = 1
        data = self.rollout()
        with torch.no_grad():
            self.anchor.scorer[-1].weight.mul_(2)
        saved = copy.deepcopy(self.anchor.state_dict())
        before = copy.deepcopy(self.model.state_dict())
        stats = self.update(data, self.replay())
        self.assertEqual((stats["updates"], stats["online_rows"], stats["replay_rows"]), (1, 32, 8))
        self.assertAlmostEqual(self.optimizer.param_groups[0]["lr"], 1.5e-5)
        self.assertGreater(stats["anchor_kl"], 0)
        self.assertAlmostEqual(stats["approx_kl"], 0, places=6)
        extra = sum(stats[f"reanalyze_{key}"] for key in ("policy", "value", "belief"))
        self.assertAlmostEqual(stats["loss"], stats["policy_loss"] + 0.5 * stats["critic_loss"]
                               - 0.002 * stats["entropy"] + 0.03 * stats["anchor_kl"] + 0.25 * extra, places=6)
        for part in ("scorer", "oracle_critic", "value_head", "belief_head"):
            self.assertGreater(float(getattr(self.model, part)[-1].weight.grad.norm()), 0.0)
        for name, param in self.model.named_parameters():
            torch.testing.assert_close(self.ema.state_dict()[name], before[name].lerp(param.detach(), 0.005),
                                       rtol=0, atol=1e-9)
            self.assertTrue(torch.equal(self.anchor.state_dict()[name], saved[name]))
        self.assertFalse(any(p.grad is not None for p in self.anchor.parameters()))

    def test_each_step_replays_and_ignores_unknown_bootstraps(self) -> None:
        self.args.epochs, self.args.minibatch = 2, 8
        data = self.rollout(27)
        data.keep[-3:] = False
        data.target[-3:] = math.nan
        replay = self.replay()
        with mock.patch.object(replay, "draw", wraps=replay.draw) as draw:
            stats = self.update(data, replay)
        self.assertEqual((stats["updates"], stats["online_rows"], stats["replay_rows"]), (6, 48, 12))
        self.assertEqual(draw.call_args_list, [mock.call(2, CPU)] * 6)
        self.assertTrue(math.isfinite(stats["loss"]))

    def test_clip_and_early_stop_are_separate_from_anchor_kl(self) -> None:
        self.args.reanalyze_fraction = 0
        self.args.epochs = 1
        data = self.rollout()
        data.logp[-1] -= math.log(1.3)
        stats = self.update(data)
        self.assertEqual(stats["clip_fraction"], 1 / 32)
        normalized = data.advantage / data.advantage.std()
        self.assertAlmostEqual(stats["policy_loss"], -0.15 * float(normalized[-1]) / 32, places=6)
        self.assertEqual(stats["replay_rows"], 0)
        stale = self.rollout()
        stale.logp -= 1
        before = copy.deepcopy(self.model.state_dict())
        stats = self.update(stale)
        self.assertTrue(stats["stopped_early"])
        self.assertEqual(stats["updates"], 0)
        self.assertGreater(stats["approx_kl"], self.args.target_kl)
        for name, tensor in self.model.state_dict().items():
            self.assertTrue(torch.equal(tensor, before[name]))

    def test_collect_codes_gae_and_v1_compatibility(self) -> None:
        env = FakeEnv()
        collector = Collector(env, SELF_PLAY, GameLog(), CPU, np.random.default_rng(17))
        data, stats = collector.collect(self.model, 5, 0.995, 0.95)
        self.assertEqual(stats["games"], 4)
        self.assertEqual(int(data.keep.sum()), 16)
        self.assertEqual(data.obs[:, -1].tolist(), np.repeat(np.arange(5), 4).tolist())
        self.assertTrue(torch.equal(data.codes[:, 1], data.actions.feats[:, 0].long()))
        ticks = data.obs[:, -1].long().repeat_interleave(data.actions.offsets.diff())
        self.assertTrue(torch.equal(data.codes[:, 3], ticks))
        torch.testing.assert_close(data.target[8:12], torch.ones(4))
        torch.testing.assert_close(data.target[12:16], -torch.ones(4))
        torch.testing.assert_close(data.advantage[:8], 0.995 * (data.value[8:16] + 0.95 * data.advantage[8:16])
                                   - data.value[:8])
        del env.codes
        with self.assertRaisesRegex(ValueError, "304.*codes"):
            collector.collect(self.model, 4, 0.995, 0.95)
        env.obs = env.obs[:, :256]
        with self.assertRaisesRegex(ValueError, "304.*codes"):
            collector.collect(self.model, 4, 0.995, 0.95)
        old = DealSuphxNet(ModelConfig(2, 32, 1, 16)).eval()
        legacy, _ = collector.collect(old, 4, 0.995, 0.95, 1.0)
        self.assertIsNone(legacy.codes)

    def test_cli_mdsw3_and_pt_train_with_mock_pool(self) -> None:
        self.replay()
        self.init.write_bytes(v2_export.pack(self.model.state_dict(), self.model.config, "no_mercy", "fp32"))
        for init in (self.init, self.root / "run" / "ema.pt"):
            env = FakeEnv()
            with mock.patch.object(ppo, "SuphxVecEnv") as pool:
                pool.return_value.__enter__.return_value = env
                result = cli.main(["ppo-v3", *self.argv, "--init", str(init), "--n-envs", "4",
                                   "--iters", "2", "--snapshot-every", "1", "--league-size", "2",
                                   "--rollout", "8", "--mirror-fraction", "0", "--epochs", "1"])
                self.assertEqual(result, 0)
                pool.assert_called_once()
                self.assertEqual(pool.call_args.kwargs.get("obs_version"), 3)
                pool.return_value.__exit__.assert_called_once()
            actor, payload = load_checkpoint(self.root / "run" / "ema.pt", CPU)
            self.assertEqual(actor.config.oracle_dim, ORACLE_DIM)
            self.assertEqual(payload["meta"]["iteration"], 2)
            self.assertEqual(set(payload["metrics"]["league"]), {"iter0", "iter2"})
            self.assertGreater(payload["metrics"]["replay_rows"], 0)
            self.assertEqual(payload["metrics"]["kl_coef"], 0.03)
            log = (self.root / "run" / "ppo-v3.jsonl").read_text().splitlines()
            self.assertEqual(json.loads(log[-1])["games"], 8)
            live, _ = load_checkpoint(self.root / "run" / "last.pt", CPU)
            self.assertFalse(torch.equal(live.scorer[-1].weight, actor.scorer[-1].weight))

    def test_refuses_wrong_model_and_changed_holdout_before_native_init(self) -> None:
        with mock.patch.object(ppo, "SuphxVecEnv") as pool:
            save_checkpoint(self.init, DealSuphxNetV2(ModelConfigV2(2, 32, 1, 16)), {}, {})
            with self.assertRaisesRegex(ValueError, "304"):
                ppo.run(self.args)
            save_checkpoint(self.init, self.model, {"split_seed": 100}, {})
            with self.assertRaisesRegex(ValueError, "validation split"):
                ppo.run(self.args)
            pool.assert_not_called()

    def test_vec_env_obs_version_validation_and_stale_library_error(self) -> None:
        from types import SimpleNamespace

        for bad in (0, 2, 4, -1):
            with self.assertRaises(ValueError):
                SuphxVecEnv(1, "no_mercy", 2, obs_version=bad)
            with self.assertRaises(ValueError):
                load_library(obs_version=bad)

        stale = SimpleNamespace(
            _name="stale.so",
            md_obs_dim=lambda: OBS_DIM,
            md_act_dim=lambda: ACT_DIM,
            md_oracle_dim=lambda: ORACLE_DIM,
            md_belief_dim=lambda: BELIEF_DIM,
            md_vec_new=lambda *_: 1,
            md_vec_free=lambda *_: None,
            md_vec_observe=lambda *_: None,
            md_vec_step=lambda *_: None,
            md_vec_reset_deals=lambda *_: None,
        )

        with (
            mock.patch.object(vec_env, "find_library", return_value=Path("stale.so")),
            mock.patch.object(vec_env.ctypes, "CDLL", return_value=stale),
        ):
            self.assertIs(load_library(obs_version=1), stale)
            with self.assertRaisesRegex(RuntimeError, "rebuild library"):
                load_library(obs_version=3)

        called: list[str] = []
        v3_lib = SimpleNamespace(
            _name="fresh.so",
            md_obs_dim=lambda: OBS_DIM,
            md_act_dim=lambda: ACT_DIM,
            md_oracle_dim=lambda: ORACLE_DIM,
            md_belief_dim=lambda: BELIEF_DIM,
            md_obs_v3_dim=lambda: OBS_DIM_V3,
            md_code_dim=lambda: CODE_WIDTH,
            md_vec_new=lambda *_: 1,
            md_vec_free=lambda *_: None,
            md_vec_observe=lambda *_: called.append("v1"),
            md_vec_observe_v3=lambda *_: called.append("v3"),
            md_vec_step=lambda *_: None,
            md_vec_reset_deals=lambda *_: None,
        )
        with (
            mock.patch.object(vec_env, "find_library", return_value=Path("fresh.so")),
            mock.patch.object(vec_env.ctypes, "CDLL", return_value=v3_lib),
        ):
            with SuphxVecEnv(3, "no_mercy", 2, max_actions=12, obs_version=3) as env3:
                require_v3_env(env3)
                self.assertEqual(env3.obs.shape, (3, OBS_DIM_V3))
                self.assertEqual(env3.codes.shape, (3, 12, CODE_WIDTH))
                self.assertEqual(env3.codes.dtype, np.uint8)
                env3.observe()
            with SuphxVecEnv(3, "no_mercy", 2, max_actions=12, obs_version=1) as env1:
                self.assertFalse(hasattr(env1, "codes"))
                self.assertEqual(env1.obs.shape, (3, OBS_DIM))
                env1.observe()
        self.assertEqual(called, ["v3", "v1"])

    def test_oracle_information_isolation_and_critic_stripping(self) -> None:
        batch = probe_batch(2, size=8, actions=5, obs_dim=OBS_DIM_V3)
        oracle_a = torch.randn(8, ORACLE_DIM)
        oracle_b = oracle_a + 1.75

        trunks: list[torch.Tensor] = []
        hook = self.model.trunk.register_forward_hook(lambda _mod, _inp, out: trunks.append(out.detach().clone()))
        try:
            self.model.zero_grad(set_to_none=True)
            out_a, val_a = self.model.forward_with_critic(
                batch.obs, batch.acts, batch.codes, batch.act_mask, oracle_a)
            val_a.sum().backward()
            grads_a = [p.grad.detach().clone() for p in self.model.oracle_critic.parameters()]

            self.model.zero_grad(set_to_none=True)
            out_b, val_b = self.model.forward_with_critic(
                batch.obs, batch.acts, batch.codes, batch.act_mask, oracle_b)
            val_b.sum().backward()
            grads_b = [p.grad.detach().clone() for p in self.model.oracle_critic.parameters()]
        finally:
            hook.remove()
            self.model.zero_grad(set_to_none=True)

        self.assertFalse(torch.equal(val_a, val_b))
        self.assertFalse(torch.equal(grads_a[0], grads_b[0]))
        self.assertTrue(torch.equal(out_a.logits, out_b.logits))
        self.assertTrue(torch.equal(out_a.win_logits, out_b.win_logits))
        self.assertTrue(torch.equal(out_a.belief_logits, out_b.belief_logits))
        self.assertIsNotNone(out_a.aux)
        self.assertIsNotNone(out_b.aux)
        self.assertTrue(torch.equal(out_a.aux, out_b.aux))
        self.assertEqual(len(trunks), 2)
        self.assertTrue(torch.equal(trunks[0], trunks[1]))

        before_fp32 = v2_export.pack(self.model.state_dict(), self.model.config, "no_mercy", "fp32")
        before_int8 = v2_export.pack(self.model.state_dict(), self.model.config, "no_mercy", "int8")
        with torch.no_grad():
            for param in self.model.oracle_critic.parameters():
                param.add_(10.0)
        after_fp32 = v2_export.pack(self.model.state_dict(), self.model.config, "no_mercy", "fp32")
        after_int8 = v2_export.pack(self.model.state_dict(), self.model.config, "no_mercy", "int8")
        self.assertEqual(before_fp32, after_fp32)
        self.assertEqual(before_int8, after_int8)
        for packed in (after_fp32, after_int8):
            _, _, state = v2_export.read_weights(packed)
            self.assertFalse(any(key.startswith("oracle_critic.") for key in state))

    def test_native_v3_vec_env_end_to_end_if_library_present(self) -> None:
        try:
            lib_path = find_library()
        except FileNotFoundError as exc:
            if os.environ.get("MD_REQUIRE_NATIVE_LIB") == "1":
                raise
            self.skipTest(str(exc))

        with SuphxVecEnv(
            n_envs=4,
            ruleset="no_mercy",
            num_players=2,
            obs_version=3,
            threads=1,
            seed=42,
            lib_path=str(lib_path),
        ) as env:
            require_v3_env(env)
            env.observe()
            self.assertEqual(env.obs.shape, (4, OBS_DIM_V3))
            self.assertEqual(env.codes.shape, (4, env.max_actions, CODE_WIDTH))
            self.assertEqual(env.codes.dtype, np.uint8)
            self.assertTrue(np.isfinite(env.obs).all())
            self.assertTrue(np.isfinite(env.oracle).all())
            self.assertTrue(np.isfinite(env.act).all())
            self.assertTrue((env.codes[:, :, 1] < NUM_COLOR_CODES).all())
            self.assertTrue((env.codes[:, :, 2] < NUM_COLOR_CODES).all())
            self.assertTrue((env.codes[:, :, 3] < NUM_CARD_BUCKETS).all())
            for i in range(env.n_envs):
                count = int(env.act_counts[i])
                self.assertGreater(count, 0)
                if count < env.max_actions:
                    self.assertTrue((env.codes[i, count:] == 0).all())
                    self.assertTrue((env.act[i, count:] == 0.0).all())

            collector = Collector(env, SELF_PLAY, GameLog(), CPU, np.random.default_rng(7))
            rollout, _ = collector.collect(self.model, steps=16, gamma=0.995, lam=0.95)
            self.assertIsNotNone(rollout.codes)
            self.assertEqual(rollout.obs.shape[1], OBS_DIM_V3)
            self.assertGreaterEqual(int(rollout.keep.sum()), 2)
            self.args.epochs = 1
            self.args.reanalyze_fraction = 0
            metrics = ppo.ppo_v3_update_step(
                self.model, self.anchor, self.ema, self.optimizer, rollout, self.args, 1, None)
            self.assertGreaterEqual(metrics["updates"], 1)
            self.assertTrue(math.isfinite(metrics["loss"]))

        with SuphxVecEnv(
            n_envs=2,
            ruleset="classic",
            num_players=2,
            obs_version=1,
            threads=1,
            seed=42,
            lib_path=str(lib_path),
        ) as env_v1:
            self.assertFalse(hasattr(env_v1, "codes"))
            self.assertEqual(env_v1.obs.shape, (2, OBS_DIM))
            env_v1.observe()
            self.assertTrue(np.isfinite(env_v1.obs).all())
            self.assertTrue((env_v1.act_counts > 0).all())


if __name__ == "__main__":
    unittest.main()
