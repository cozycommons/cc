"""GPU-accelerated PPO + Self-Play League trainer for Monopoly Deal (Classic & No Mercy).

Uses State+Action joint scoring (`Linear(OBS_DIM + ACT_DIM, H) -> ReLU -> Linear(H, 1)`)
so trained policies export BIT-EXACTLY to `MDN1` binary checkpoints loadable directly
by the Rust `md-arena` tournament & IS-MCTS engine!
"""

from __future__ import annotations

import argparse
import json
import struct
import time
from pathlib import Path
from typing import List

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

from env import MonopolyDealEnv, MonopolyDealLib


class PolicyValueNet(nn.Module):
    """Factorized State+Action Actor-Critic whose Actor exports bit-exactly to Rust MDN1."""

    def __init__(self, obs_dim: int, act_dim: int, hidden: int = 192):
        super().__init__()
        self.obs_dim = obs_dim
        self.act_dim = act_dim
        self.hidden = hidden
        # Actor: single-hidden-layer ReLU MLP over concat(obs, act) -> bit-exact MDN1 export!
        self.actor_fc1 = nn.Linear(obs_dim + act_dim, hidden)
        self.actor_fc2 = nn.Linear(hidden, 1)
        # Deeper Value critic (used during PPO training only, zero inference overhead in Rust!)
        self.critic = nn.Sequential(
            nn.Linear(obs_dim, hidden),
            nn.LayerNorm(hidden),
            nn.SiLU(),
            nn.Linear(hidden, hidden // 2),
            nn.SiLU(),
            nn.Linear(hidden // 2, 1),
        )
        nn.init.orthogonal_(self.actor_fc1.weight, gain=np.sqrt(2))
        nn.init.zeros_(self.actor_fc1.bias)
        nn.init.orthogonal_(self.actor_fc2.weight, gain=0.1)
        nn.init.zeros_(self.actor_fc2.bias)

    def score_actions(self, obs: torch.Tensor, act_feats: torch.Tensor) -> torch.Tensor:
        """
        obs: [OBS_DIM]
        act_feats: [N_legal, ACT_DIM]
        returns: logits [N_legal]
        """
        # Split actor_fc1 weight for fast single-obs projection!
        w_obs = self.actor_fc1.weight[:, : self.obs_dim]  # [H, OBS]
        w_act = self.actor_fc1.weight[:, self.obs_dim :]  # [H, ACT]
        h_obs = F.linear(obs, w_obs, self.actor_fc1.bias)  # [H]
        h_act = F.linear(act_feats, w_act)  # [N_legal, H]
        h = F.relu(h_act + h_obs.unsqueeze(0))
        return self.actor_fc2(h).squeeze(-1)

    def value(self, obs: torch.Tensor) -> torch.Tensor:
        return self.critic(obs).squeeze(-1)

    def export_mdn1(self, path: Path) -> None:
        """Bit-exact export to Rust MlpPolicyBot MDN1 binary format."""
        path.parent.mkdir(parents=True, exist_ok=True)
        b2 = float(self.actor_fc2.bias.detach().cpu().numpy()[0])
        b1 = self.actor_fc1.bias.detach().cpu().numpy().astype(np.float32)
        w2 = self.actor_fc2.weight.detach().cpu().numpy().reshape(-1).astype(np.float32)
        w1 = self.actor_fc1.weight.detach().cpu().numpy().reshape(-1).astype(np.float32)
        with open(path, "wb") as f:
            f.write(b"MDN1")
            f.write(struct.pack("<If", self.hidden, b2))
            f.write(b1.tobytes())
            f.write(w2.tobytes())
            f.write(w1.tobytes())


def heuristic_greedy_idx(act_feats: np.ndarray) -> int:
    """Fast vectorized opponent fallback for early curriculum."""
    # Prioritize immediate win (36), set completion (35), dealbreaker/supersly/repo, cash gain (41), low debt danger (47)
    score = (
        act_feats[:, 36] * 500.0
        + act_feats[:, 35] * 40.0
        + act_feats[:, 14] * 30.0
        + act_feats[:, 21] * 28.0
        + act_feats[:, 22] * 25.0
        + act_feats[:, 20] * 20.0
        + act_feats[:, 2] * 14.0
        + act_feats[:, 4] * 15.0
        + act_feats[:, 41] * 12.0
        + act_feats[:, 37] * 14.0
        + act_feats[:, 52] * 22.0 * act_feats[:, 26]
        - act_feats[:, 47] * 30.0 * act_feats[:, 24]
        - act_feats[:, 49] * 35.0 * act_feats[:, 28]
        - act_feats[:, 53] * 18.0 * act_feats[:, 34]
        - act_feats[:, 54] * 8.0 * act_feats[:, 1]
    )
    return int(np.argmax(score))


def collect_episodes(
    lib: MonopolyDealLib,
    model: PolicyValueNet,
    opponent_pool: List[PolicyValueNet],
    device: torch.device,
    ruleset: str,
    num_players: int,
    num_episodes: int,
    seed_base: int,
    shaping_coef: float = 0.08,
    gamma: float = 0.99,
    gae_lambda: float = 0.95,
):
    model.eval()
    env = MonopolyDealEnv(lib, ruleset=ruleset, num_players=num_players, seed=seed_base)
    rng = np.random.default_rng(seed_base)

    all_obs: List[np.ndarray] = []
    all_acts: List[np.ndarray] = []
    all_chosen: List[int] = []
    all_logp: List[float] = []
    all_adv: List[float] = []
    all_ret: List[float] = []

    wins = 0
    total_turns = 0

    with torch.no_grad():
        for ep in range(num_episodes):
            env.reset(seed_base + ep * 97 + 1)
            learner_seat = ep % num_players
            # Mix opponents: 65% self-play / historical league snapshots, 35% strong heuristic curriculum
            use_heuristic_opp = (len(opponent_pool) == 0 and rng.random() < 0.35) or (
                len(opponent_pool) > 0 and rng.random() < 0.25
            )
            opp_model = (
                None
                if use_heuristic_opp
                else (
                    opponent_pool[int(rng.integers(0, len(opponent_pool)))]
                    if (len(opponent_pool) > 0 and rng.random() < 0.5)
                    else model
                )
            )

            ep_obs: List[np.ndarray] = []
            ep_acts: List[np.ndarray] = []
            ep_chosen: List[int] = []
            ep_logp: List[float] = []
            ep_vals: List[float] = []
            ep_rews: List[float] = []

            prev_phi = env.heuristic_value(learner_seat)
            steps = 0
            while not env.is_done and steps < 1800:
                steps += 1
                p = env.decision_player
                obs, act_feats = env.observe()
                n_legal = act_feats.shape[0]
                if n_legal == 0:
                    break

                if p == learner_seat:
                    if n_legal == 1:
                        env.step(0)
                        continue
                    # Immediate win shortcut during rollout speeds up credit assignment
                    win_idxs = np.where(act_feats[:, 36] > 0.5)[0]
                    obs_t = torch.from_numpy(obs).to(device)
                    act_t = torch.from_numpy(act_feats).to(device)
                    logits = model.score_actions(obs_t, act_t)
                    val = float(model.value(obs_t).item())
                    dist = torch.distributions.Categorical(logits=logits)
                    if len(win_idxs) > 0:
                        chosen = int(win_idxs[0])
                        logp = float(dist.log_prob(torch.tensor(chosen, device=device)).item())
                    else:
                        a_t = dist.sample()
                        chosen = int(a_t.item())
                        logp = float(dist.log_prob(a_t).item())

                    ep_obs.append(obs)
                    ep_acts.append(act_feats)
                    ep_chosen.append(chosen)
                    ep_logp.append(logp)
                    ep_vals.append(val)

                    env.step(chosen)
                    new_phi = env.heuristic_value(learner_seat)
                    ep_rews.append(shaping_coef * (gamma * new_phi - prev_phi))
                    prev_phi = new_phi
                else:
                    if n_legal == 1:
                        env.step(0)
                        continue
                    win_idxs = np.where(act_feats[:, 36] > 0.5)[0]
                    if len(win_idxs) > 0:
                        env.step(int(win_idxs[0]))
                    elif opp_model is None:
                        env.step(heuristic_greedy_idx(act_feats))
                    else:
                        obs_t = torch.from_numpy(obs).to(device)
                        act_t = torch.from_numpy(act_feats).to(device)
                        logits = opp_model.score_actions(obs_t, act_t)
                        dist = torch.distributions.Categorical(logits=logits)
                        env.step(int(dist.sample().item()))

            total_turns += env.turn
            w = env.winner
            if w == learner_seat:
                wins += 1
                term_rew = 1.0
            elif w == -1:
                term_rew = 0.0
            else:
                term_rew = -1.0

            if len(ep_rews) > 0:
                ep_rews[-1] += term_rew
                # Compute GAE
                T = len(ep_rews)
                advs = np.zeros(T, dtype=np.float32)
                last_gae = 0.0
                for t in reversed(range(T)):
                    next_v = 0.0 if t == T - 1 else ep_vals[t + 1]
                    delta = ep_rews[t] + gamma * next_v - ep_vals[t]
                    last_gae = delta + gamma * gae_lambda * last_gae
                    advs[t] = last_gae
                rets = advs + np.array(ep_vals, dtype=np.float32)

                all_obs.extend(ep_obs)
                all_acts.extend(ep_acts)
                all_chosen.extend(ep_chosen)
                all_logp.extend(ep_logp)
                all_adv.extend(advs.tolist())
                all_ret.extend(rets.tolist())

    env.close()
    return (
        all_obs,
        all_acts,
        all_chosen,
        all_logp,
        all_adv,
        all_ret,
        wins / max(1, num_episodes),
        total_turns / max(1, num_episodes),
    )


def train_ppo(args: argparse.Namespace) -> None:
    device = torch.device(
        "cuda"
        if torch.cuda.is_available() and not args.cpu
        else ("mps" if torch.backends.mps.is_available() and not args.cpu else "cpu")
    )
    lib = MonopolyDealLib()
    model = PolicyValueNet(lib.obs_dim, lib.act_dim, hidden=args.hidden).to(device)
    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=1e-4)

    opponent_pool: List[PolicyValueNet] = []
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    log_rows = []
    t0 = time.time()

    print(
        f"[PPO] Starting training on {device} | ruleset={args.ruleset} {args.players}P | "
        f"iters={args.iters} eps/iter={args.episodes} hidden={args.hidden}",
        flush=True,
    )

    for it in range(1, args.iters + 1):
        shaping = args.shaping * max(0.0, 1.0 - it / (args.iters * 0.85))
        ent_coef = args.entropy * max(0.2, 1.0 - it / args.iters)

        obs_list, act_list, chosen_list, old_logp_list, adv_list, ret_list, wr, avg_t = (
            collect_episodes(
                lib=lib,
                model=model,
                opponent_pool=opponent_pool,
                device=device,
                ruleset=args.ruleset,
                num_players=args.players,
                num_episodes=args.episodes,
                seed_base=args.seed + it * 10007,
                shaping_coef=shaping,
            )
        )

        N = len(obs_list)
        if N < 16:
            continue

        adv_arr = np.array(adv_list, dtype=np.float32)
        adv_arr = (adv_arr - adv_arr.mean()) / (adv_arr.std() + 1e-6)
        ret_arr = np.array(ret_list, dtype=np.float32)
        old_lp_arr = np.array(old_logp_list, dtype=np.float32)

        # Batched padded tensors for blazing-fast GPU PPO epochs!
        max_a = max(a.shape[0] for a in act_list)
        obs_pad = torch.from_numpy(np.stack(obs_list)).to(device)  # [N, OBS]
        act_pad = np.zeros((N, max_a, lib.act_dim), dtype=np.float32)
        mask_pad = np.zeros((N, max_a), dtype=np.bool_)
        for i, a in enumerate(act_list):
            k = a.shape[0]
            act_pad[i, :k] = a
            mask_pad[i, :k] = True
        act_pad_t = torch.from_numpy(act_pad).to(device)
        mask_pad_t = torch.from_numpy(mask_pad).to(device)
        chosen_t = torch.tensor(chosen_list, dtype=torch.long, device=device)
        old_lp_t = torch.from_numpy(old_lp_arr).to(device)
        adv_t = torch.from_numpy(adv_arr).to(device)
        ret_t = torch.from_numpy(ret_arr).to(device)

        model.train()
        total_pi_loss = 0.0
        total_v_loss = 0.0
        total_ent = 0.0
        n_batches = 0

        for _ in range(args.epochs):
            perm = torch.randperm(N, device=device)
            for start in range(0, N, args.batch_size):
                idx = perm[start : start + args.batch_size]
                b_obs = obs_pad[idx]  # [B, OBS]
                b_act = act_pad_t[idx]  # [B, A, ACT]
                b_mask = mask_pad_t[idx]  # [B, A]
                b_ch = chosen_t[idx]
                b_old_lp = old_lp_t[idx]
                b_adv = adv_t[idx]
                b_ret = ret_t[idx]

                w_obs = model.actor_fc1.weight[:, : lib.obs_dim]
                w_act = model.actor_fc1.weight[:, lib.obs_dim :]
                h_obs = F.linear(b_obs, w_obs, model.actor_fc1.bias).unsqueeze(1)  # [B, 1, H]
                h_act = F.linear(b_act, w_act)  # [B, A, H]
                logits = model.actor_fc2(F.relu(h_obs + h_act)).squeeze(-1)  # [B, A]
                logits = logits.masked_fill(~b_mask, -1e9)

                log_probs = F.log_softmax(logits, dim=-1)
                probs = log_probs.exp()
                new_lp = log_probs.gather(1, b_ch.unsqueeze(1)).squeeze(1)
                entropy = -(probs * log_probs.clamp(min=-20.0)).sum(dim=-1).mean()

                ratio = (new_lp - b_old_lp).exp()
                surr1 = ratio * b_adv
                surr2 = torch.clamp(ratio, 0.8, 1.2) * b_adv
                pi_loss = -torch.min(surr1, surr2).mean()

                v_pred = model.value(b_obs)
                v_loss = F.mse_loss(v_pred, b_ret)

                loss = pi_loss + 0.5 * v_loss - ent_coef * entropy
                optimizer.zero_grad()
                loss.backward()
                nn.utils.clip_grad_norm_(model.parameters(), 1.0)
                optimizer.step()

                total_pi_loss += float(pi_loss.item())
                total_v_loss += float(v_loss.item())
                total_ent += float(entropy.item())
                n_batches += 1

        if it % args.snapshot_every == 0:
            snap = PolicyValueNet(lib.obs_dim, lib.act_dim, hidden=args.hidden).to(device)
            snap.load_state_dict(model.state_dict())
            snap.eval()
            opponent_pool.append(snap)
            if len(opponent_pool) > 8:
                opponent_pool.pop(0)

        if it % max(1, args.iters // 10) == 0 or it == args.iters:
            model.export_mdn1(out_path)
            elapsed = time.time() - t0
            row = {
                "iter": it,
                "steps": N,
                "train_wr": round(wr, 4),
                "avg_turns": round(avg_t, 2),
                "pi_loss": round(total_pi_loss / max(1, n_batches), 4),
                "v_loss": round(total_v_loss / max(1, n_batches), 4),
                "entropy": round(total_ent / max(1, n_batches), 4),
                "elapsed_s": round(elapsed, 1),
            }
            log_rows.append(row)
            print(f"[PPO iter {it}/{args.iters}] {json.dumps(row)}", flush=True)

    model.export_mdn1(out_path)
    meta_path = out_path.with_suffix(".json")
    meta_path.write_text(
        json.dumps(
            {
                "ruleset": args.ruleset,
                "players": args.players,
                "hidden": args.hidden,
                "iters": args.iters,
                "episodes_per_iter": args.episodes,
                "device": str(device),
                "history": log_rows,
            },
            indent=2,
        )
    )
    print(f"[PPO] Saved MDN1 weights -> {out_path} and log -> {meta_path}", flush=True)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--ruleset", choices=["classic", "no_mercy"], default="no_mercy")
    p.add_argument("--players", type=int, default=2)
    p.add_argument("--iters", type=int, default=60)
    p.add_argument("--episodes", type=int, default=80)
    p.add_argument("--hidden", type=int, default=192)
    p.add_argument("--epochs", type=int, default=4)
    p.add_argument("--batch-size", type=int, default=256)
    p.add_argument("--lr", type=float, default=3e-4)
    p.add_argument("--shaping", type=float, default=0.08)
    p.add_argument("--entropy", type=float, default=0.025)
    p.add_argument("--snapshot-every", type=int, default=8)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--cpu", action="store_true")
    p.add_argument("--out", type=str, default="checkpoints/ppo_nomercy_2p.mdn1")
    train_ppo(p.parse_args())
