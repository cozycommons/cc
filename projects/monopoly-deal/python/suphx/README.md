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

## Version 2: learning from search

`train-v2` learns from `MDSX2` shards, where many decisions carry searched move values, and writes the
`MDSW2` network. Add `zstandard` to read `.zst` shards, which it unpacks once into `<out>/cache`.

```sh
python -m python.suphx.cli train-v2 --smoke --out ~/md-suphx/smoke-v2
python -m python.suphx.cli check-v2 --data ~/md-suphx/nm2.mdsx2

python -m python.suphx.cli train-v2 --data ~/md-suphx/nm2.mdsx2 --init ~/md-suphx/nm2-ppo/best.pt \
  --out ~/md-suphx/nm2-v2 --lr 3e-4 --stage2-policy-epochs 3 --max-minutes 18 --resume

python -m python.suphx.cli export-v2 ~/md-suphx/nm2-v2/best_ship.pt nm2.mdsw2
python -m python.suphx.cli check-v2 --weights nm2.mdsw2 --checkpoint ~/md-suphx/nm2-v2/best_ship.pt
python -m unittest python.suphx.test_v2
```

- With `--max-minutes` the run saves and stops in time. Repeat the same command until it logs `done`.
- Ctrl-C, Ctrl-Break and SIGTERM save `last.pt` after the current step and exit with code 0. For kills that
  cannot be caught, `--save-every-minutes` (default 5) limits the loss. `--resume` gives the same weights as
  a run that was never stopped.
- Host memory is about two `--buffer-mb` buffers and 17 bytes per decision, however many shards there are.
  Lower `--buffer-mb` if RAM is short, but keep it fixed within a run. `peak_ram_gb` is in the log.
- Stage 1 keeps `best_value.pt` (win-odds Brier), `best_policy.pt` and `best_joint.pt` apart. Stage 2
  freezes the trunk, win odds and belief of `best_value.pt` and finishes the policy into `best_ship.pt`.
- `--init` also takes an exported `MDSW1` file. The new network then starts out playing exactly like v1.
- `--ablation` adds one idea at a time: `value_only`, `soft_policy`, `features`, `full`. Compare runs by
  `val_brier`, `val_policy_kl`, `val_top1_search` and `val_regret`. `val_policy` differs in meaning between
  `value_only` and the rest.
- `val_regret` is the searched value lost by the network's favourite move, over decisions where that move
  was searched.
- Games are held out by a hash of their id, so shards may be added without moving old games. `check-v2` fails
  if two shards share a game id. `--resume` needs the same shards in the same order.

### Comparing networks

`scorecard-v2` scores checkpoints and `MDSW1` or `MDSW2` files on the same held-out games. It splits every metric by
kind of decision and gives each network's gap to the first one with a 95% interval over games.

```sh
python -m python.suphx.cli scorecard-v2 --data ~/md-suphx/nm2.mdsx2 --models nm2.mdsw ~/md-suphx/nm2-v2/best_ship.pt
```

- `SettleDebt` is a main turn that must first pay off a debt. `Other` holds the card, tax and repossession picks and
  the play of a card received for a debt. `tight_race` uses the exporter's flag and overlaps the other rows.
- `--val-fraction` and `--split-seed` must match training. `--all-rows` is only right for shards that no compared
  network was trained on.
- `val_regret_pp` covers decisions where the network's favourite was searched, which differ between networks. The gap
  table uses only decisions that count for both.

### Exporting on Boat VMs

`v2_fleet_export` runs `md-arena export-gen2` on many short-lived Boat VMs. It needs Python alone, not PyTorch.
Set `RIG_URL` to the Rig address and `MD_BOAT_TEMPLATE` to the VM to fork. Look at `--dry-run` first.

```sh
python -m python.suphx.v2_fleet_export no_mercy 2 12000 --shards 12 --binary md-arena-linux --model nm2.mdsw \
  --out ~/md-suphx/nm2-shards --export-flags "--engine gen2" --dry-run
```

- Rig must admit every single fork. A refusal or no answer means no fork.
- Shards use one seed and separate ranges of game ids. For more games later, pass a higher `--first-game`.
  The default seed differs from v1's 20261226, which would repeat deals that the v1 network was trained on.
- A VM is stopped, which erases it, once its shard has arrived and its SHA-256 matches. Ctrl-C stops them all, and
  `--ttl` ends any that are left if this machine dies.
- The exit code is 0 when all shards are there, 75 if Rig refused some, 1 if some failed and 130 after a signal. Run the
  same command again to fetch only the missing ones.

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
| `v2_layout.py` | `MDSX2` and `MDSW2` byte layouts |
| `v2_dataset.py` | Streaming shard reader, game split and synthetic shards |
| `v2_model.py` | `DealSuphxNetV2`, checkpoints and warm start |
| `v2_train.py` | Soft-Q targets, losses, ablations and the two training stages |
| `v2_export.py`, `v2_check.py` | `MDSW2` packing and reading, shard and weight checks |
| `v2_scorecard.py` | Metrics per kind of decision for several networks |
| `v2_fleet_export.py` | `MDSX2` export on many Boat VMs |
| `test_v2.py` | Fast CPU tests of the v2 files |
