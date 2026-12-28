# DealSuphx

Trains a neural Monopoly Deal player from the tuned `ApexBot`, then improves it by playing ApexBot and
its own past versions. The design follows Suphx, Microsoft's Mahjong AI: a critic that sees every card
trains a policy that sees only its own hand and the table.

It needs Python 3.10 or newer, NumPy, PyTorch 2.4 or newer and a release build of this crate. Run
everything from `projects/monopoly-deal`, and keep `~/md-suphx` outside the repository.

```sh
cargo build --release

# About ten seconds each. The numbers mean nothing, only that it runs.
python -m python.suphx.cli pretrain --smoke --out ~/md-suphx/smoke
python -m python.suphx.cli ppo --smoke --out ~/md-suphx/smoke
python -m python.suphx.cli eval --smoke --out ~/md-suphx/smoke

# 1. Record the champion. Leave out --profile for the compiled one.
target/release/md-arena export-suphx no_mercy 2 15000 8 ~/md-suphx/nm2.suphx --max-actions 128 --profile champion.json

# 2. Learn its moves, the odds of winning and the hidden hands
python -m python.suphx.cli pretrain --data ~/md-suphx/nm2.suphx --out ~/md-suphx/nm2-pretrain

# 3. Improve by playing
python -m python.suphx.cli ppo --init ~/md-suphx/nm2-pretrain/best.pt --out ~/md-suphx/nm2-ppo --profile champion.json

# 4. Final numbers, on deals the training never used
python -m python.suphx.cli eval --checkpoint ~/md-suphx/nm2-ppo/best.pt --data ~/md-suphx/nm2.suphx \
  --out ~/md-suphx/nm2-eval --profile champion.json
```

One network covers one ruleset and one player count. A dataset takes about 0.4 MB of memory and disk
per 2-player game, so 15,000 games need about 6 GB. Too few games overfit the win odds: `val_brier`
then rises above `val_brier_base`.

`ppo` continues after an interruption with `--resume <out>/last.pt`. It saves at every evaluation, and
`--time-limit` makes it stop cleanly.

## What the network sees

| Part | Input | Used in play |
| --- | --- | --- |
| Policy | Own observation, legal actions and its own belief | Yes |
| Belief head: what each rival holds | Own observation | Yes |
| Win odds per seat | Own observation | Yes |
| Critic | Own observation and all hidden cards | No, training only |

Seats are relative in every head: 0 is the player to move, then clockwise.

Oracle guiding, where the policy sees hidden cards early on and loses them gradually, is off by
default. `--guide-iters` turns it on for PPO and `--guide-epochs` for pretraining. The hidden cards
reach the action scorer only, never the belief or win odds, and evaluation never uses them.

## Reading the results

- `gain` is the share of wins above an equal player. Each deal is played from every seat, so an
  exact copy of ApexBot scores 0.
- "Behind" means a rival has two or more full sets and the player has fewer than two.
- PPO picks `best.pt` on the same 500 deals each time, which flatters it. Quote `eval`, which uses
  other deals.
- `gain_over_start` compares with the network this run started from, on the same deals.
- `jsn_auroc_counting` is what card counting alone achieves. The belief head only reads hands if
  `jsn_auroc` beats it.
- `steal_bomb` covers Sly Deal, Forced Deal, Super Sly Deal, Market Crash and Repossession.
- The disagreement list needs `--data`, because the batched environment does not report ApexBot's
  moves. Treat it as leads: confirm one with a rule study in `python/hillclimb` before believing it.
- `actions_at_cap` above 0 means some moves may have been hidden. Raise `--max-actions`.

## Files

| File | Purpose |
| --- | --- |
| `layout.py` | Tensor sizes and slot names. Must match `src/features.rs` and `src/suphx.rs` |
| `vec_env.py` | Rust environment and `MDSX1` reader |
| `batching.py` | Device transfer and padding of action lists |
| `model.py` | `DealSuphxNet` and checkpoints |
| `losses.py`, `metrics.py` | Losses, AUROC, calibration and paired statistics |
| `pretrain.py` | Stage A |
| `rollout.py`, `train_ppo.py` | Stage B: collection, league, advantages and updates |
| `arena.py`, `evaluate.py` | Stage C: duplicate deals and the report |
| `export_weights.py` | Packs a checkpoint into the `MDSW1` file that `src/suphx_net.rs` runs without PyTorch |
| `smoke.py` | Synthetic dataset for `pretrain --smoke` |
