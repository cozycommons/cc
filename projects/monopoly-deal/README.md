# Monopoly Deal AI & RL Arena (Classic "With Mercy" + No Mercy G3071)

Zero-dependency, high-speed Rust dual-ruleset Monopoly Deal engine, Bayesian information-set search (`ApexBot` / `GrandmasterBot` / `AlphaDealMctsBot`), pure-Rust RL/ES/AlphaZero-distillation training stack, exact CFR+ micro-game Nash equilibrium solvers, interactive local web table + Coach, and optional PyTorch GPU C-ABI bridge.

- **Classic Monopoly Deal ("With Mercy")**: Official 106-card deck, 2–5 players.
- **Monopoly Deal: No Mercy (G3071)**: Official 115 playable cards + 15 Debt Chips (3 per player), 2–5 players.
- **Zero Hidden-Info Leakage**: Every planner, MCTS determinizer, and neural/linear feature extractor observes strictly the acting player's information set (own hand + public board + public discard pile); hidden opponent hands and draw-pile order are redacted before any lookahead.
- **Zero External Rust Crates**: Pure Rust 2021 standard library (`rlib` + `cdylib` + `md-arena` CLI).

See [STRATEGY_GUIDE.md](STRATEGY_GUIDE.md) for the empirical strategy playbook, Grand Championship standings (24,288 games), Wave 3 / 3.5 showdowns, and exact CFR+ Nash equilibria, and open [results/championship_dashboard.html](results/championship_dashboard.html) or [results/wave3_showdown_dashboard.html](results/wave3_showdown_dashboard.html) for visual dashboards.

---

## Architecture

```text
                        ┌──────────────────────────────────────────────┐
                        │           Core Engine (Zero Deps)            │
                        │  cards.rs -> state.rs -> engine.rs + rng.rs  │
                        └──────────────────────┬───────────────────────┘
                                               │
                 ┌─────────────────────────────┼─────────────────────────────┐
                 ▼                             ▼                             ▼
   ┌──────────────────────────┐  ┌───────────────────────────┐  ┌──────────────────────────┐
   │  Imperfect-Info Features │  │   Search, Bots & CFR+     │  │     Python / GPU FFI     │
   │  features.rs (256 + 64)  │  │  bots.rs (Greedy/Genome/  │  │  ffi.rs (cdylib C-ABI)   │
   │  PublicMemory belief     │  │    TurnBeam/IS-MCTS/MLP)  │  │  python/env.py           │
   └────────────┬─────────────┘  │  search_pro.rs (GM/AD)    │  │  python/ppo_selfplay.py  │
                │                │  apex.rs (ApexBot Hybrid) │  │  python/nash_meta.py     │
                │                │  cfr_micro.rs (CFR+ Nash) │  └──────────────────────────┘
                │                └─────────────┬─────────────┘
                ▼                              ▼
   ┌─────────────────────────────────────────────────────────┐
   │                Pure-Rust Training Stack                 │
   │  rl_trainer.rs (PPO+PFSP, Linear-ES, Genome-ES)         │
   │  distill.rs    (Wave 3.5 AlphaZero Distill -> PPO+PFSP) │
   │  apex_tune.rs  (ApexProfile OpenAI-ES co-evolution)     │
   └────────────────────────────┬────────────────────────────┘
                                ▼
   ┌─────────────────────────────────────────────────────────┐
   │         Evaluation, Analytics & Interactive App         │
   │  arena.rs      (Duplicate-deal league + telemetry)      │
   │  analytics.rs  (Pairwise BT-Elo matrices & ablations)   │
   │  web_server.rs (HTTP API + embedded web/index.html)     │
   │  main.rs       (`md-arena` unified CLI)                 │
   └─────────────────────────────────────────────────────────┘
```

### Rust Crate Modules (`src/`)

| Module | Lines | Responsibility |
| --- | ---: | --- |
| `cards.rs` | 431 | Card definitions, rent schedules, and official decks for Classic (106 cards) and No Mercy G3071 (115 cards + 15 Debt Chips). |
| `card_list.rs` | 159 | Fixed-capacity inline card list, so cloning a `GameState` in search does not allocate. |
| `state.rs` | 867 | `GameState`, `Action`, continuation stack, `PendingDecision`/`PendingEffect`, and full card-conservation invariant checker. |
| `engine.rs` | 1,820 | Legal move generation and exact rules transitions for Classic & No Mercy (including `Super Sly Deal` wild sweeps, `Shack` pre-double rent, `Tough Luck`, `Market Crash`, `Repossession`, `Unfair Trade`, `Tax Collector`, Debt Chips, and JSN chains). |
| `rng.rs` | 77 | Deterministic Xoshiro256++ PRNG (zero external dependencies) for reproducible deals, search, and training. |
| `features.rs` | 931 | Strictly information-set-safe state observation (`OBS_DIM = 256`) and per-legal-action (`ACT_DIM = 64`) feature extraction for Rust ML/RL and Python C-ABI. |
| `features_v2.rs` | 412 | What `MDSW2` networks see on top of `features.rs`: thirty more position inputs and five small codes per action. |
| `ffi.rs` | 273 | C-ABI (`cdylib`) bridge exposing `md_env_*` functions for zero-drift Python / PyTorch stepping. |
| `bots.rs` | 1,124 | `Bot` trait, `RandomBot`, `GreedyBot`, 24-weight `StrategyGenome` & `GenomeBot` archetypes, `TurnBeamBot`, determinized `IsMctsBot`, and `MlpPolicyBot` (`MDN1` loader/evaluator). |
| `linear_policy.rs` | 182 | Gated linear policy scoring (`MDL1`), without the trainer. |
| `arena.rs` | 564 | Multi-threaded tournament runner, duplicate-deal seat rotation, Elo/win-rate stats, game telemetry, and lightweight `train-es` helper. |
| `analytics.rs` | 1,269 | Thread-count-independent pairwise round-robin matrices, Bradley-Terry MLE Elo with Wilson/paired 95% CIs, card/color lift tables, and controlled strategy ablations. |
| `search_pro.rs` | 2,714 | Zero-leak belief search: `GrandmasterBot` (full-turn expectimax planner on redacted states) and `AlphaDealMctsBot` (belief-determinized IS-MCTS). |
| `apex.rs` | 5,564 | `ApexBot` hybrid turn planner + Bayesian IS-MCTS with `PublicMemory` card-tracking belief v2, tunable 24-field `ApexProfile`, optional `MDN1` MLP + `MDL1` linear policy priors, and live coaching (`ApexAdvice`). |
| `apex_tune.rs` | 730 | Antithetic OpenAI-ES co-evolution (`train-apex`) for `ApexProfile` weights against `ApexBot(0)`, `GrandmasterBot`, `TurnBeamBot`, optional PPO, and self-snapshots. |
| `rl_trainer.rs` | 2,730 | Deterministic pure-Rust training stack: sparse actor-critic PPO + PFSP (`train-ppo`, `train-ppo-pro`), 8-gate `LinearPolicyBot` (`MDL1`, 576 weights) OpenAI-ES (`train-linear`), and `StrategyGenome` Hall-of-Fame co-evolution (`train-genome`). |
| `distill.rs` | 1,227 | Wave 3.5 pure-Rust AlphaZero teacher-distillation pipeline (`train-distill`): Stage 1 `ApexBot`+`GrandmasterBot` trajectory generation -> Stage 2 AdamW label-smoothed policy distillation + value MSE -> Stage 3 warm-started PPO+PFSP RL. |
| `cfr_micro.rs` | 2,496 | Exact Counterfactual Regret Minimization (`CFR+`) solvers for Monopoly Deal's 3 canonical imperfect-information subgames (JSN Stack/Baiting, `Tough Luck` Category Nash, No Mercy Debt-Chip Leverage) plus `CfrReactionBot<B>`. |
| `web_server.rs` | 3,175 | Pure-stdlib multi-session HTTP server (`md-arena serve`) serving the embedded local UI (`web/index.html`): both the playable table and the real-world **Tabletop Advisor** (`POST /api/advise-custom` with ApexBot + PPO v2 + CFR+). |
| `suphx_net.rs` | 1,694 | Runs exported DealSuphx networks (`MDSW1` and `MDSW2`, layouts documented in the file) in pure Rust, and `DealFishBot`, which steers the Apex planner with one and plays close moves out against sampled hands. `md-arena dealfish-bench` measures it against `apex` or the `previous` version. |
| `suphx_net/audit.rs` | 116 | Compares the first guess, the reply search and long playouts on one contested decision of every kind per game. |
| `suphx_net/experiments.rs` | 452 | `dealfish-bench`, `dealfish-explain`, `h2h`, `mine-alpha` and `audit`: held-out matches, calibration and disagreement tests. |
| `suphx_net/export.rs` | 347 | `export-gen2`, the `MDSX2` dataset exporter. The byte layout is documented in the file. |
| `suphx_net/head_to_head.rs` | 263 | Two engines on the same seat-rotated deals, with paired edges and intervals. |
| `suphx_net/kernels.rs` | 385 | Matrix, `LayerNorm` and SiLU kernels for WASM `simd128`, AVX2 and plain Rust. All three give the same bits. |
| `suphx_net/mine.rs` | 278 | Finds positions where two engines disagree and plays both moves out to the end in shared deals. |
| `suphx_net/probes.rs` | 209 | Input groups that the coach and the audit switch off one at a time. |
| `suphx.rs` | 616 | Oracle critic features and hidden-hand belief targets for the DealSuphx trainer. |
| `suphx_env.rs` | 570 | Batched training environment and the `MDSX1` dataset exporter. |
| `coach.rs` | 2,263 | Move grades, plain-English reasons and opponent hand reads. |
| `coach/advice.rs` | 552 | Tactical tags, the planned turn and "Why not #2?". |
| `coach/notes.rs` | 251 | Why a rival played a card, told from the public table only. |
| `describe.rs` | 722 | Readable names for cards, actions and decisions, shared by the web server and the WASM API. |
| `puzzles.rs` | 836 | Thirty fixed puzzles, each checked against the engine. |
| `wasm_api.rs` | 1,836 | JSON API for the browser over a small C ABI: games, coaching, review, branches, puzzles and AI games to watch. |
| `json.rs` | 302 | Small JSON reader and writer. |
| `cli_play.rs` | 1,546 | Interactive terminal tabletop & live Apex Coach (`md-arena play <classic\|no_mercy> [players] [bot]`). |
| `analyzer.rs` | 2,322 | Post-game blunder & bot-disagreement forensic analyzer (`md-arena analyze`) comparing `apex_rl_48`, `ppo_v2`, `grandmaster`, and `greedy` on shared duplicate deals. |
| `study.rs` | 1,710 | Meta-game experiments: strong-bot self-play, single-rule deviations and altered decks. |
| `trace.rs` | 291 | Writes whole games as JSON lines for an independent rules check. |
| `main.rs` | 1,258 | Unified `md-arena` CLI wiring verification, benchmarks, leagues, matrices, ablations, all trainers, CFR study, blunder analyzer, terminal CLI, and live web server. |

Additional reports: [STRATEGY_GUIDE.md](STRATEGY_GUIDE.md) (human-actionable strategy & rules guide), [BENCHMARK_REPORT.md](BENCHMARK_REPORT.md) (97,728-game quantitative synthesis & card-science report), [RULES_SPEC.md](RULES_SPEC.md), and [NEURAL_INSIGHTS.md](NEURAL_INSIGHTS.md) (held-out strength, win forecasts and probes of the six browser networks).

Build the browser engine with `RUSTFLAGS="-C target-feature=+simd128" cargo build --release --lib --target
wasm32-unknown-unknown`. Without the flag it is about three times slower. Commands and buffer rules are at the
top of `src/wasm_api.rs`.

### Python Tools (`python/`)

| Script | Lines | Responsibility |
| --- | ---: | --- |
| `python/env.py` | 143 | `ctypes` wrapper (`MonopolyDealLib`, `MonopolyDealEnv`) loading `libmonopoly_deal.{dylib,so,dll}` directly from `target/release/`. |
| `python/ppo_selfplay.py` | 428 | PyTorch GPU/CPU factorized State+Action PPO + self-play trainer that exports bit-exact `MDN1` checkpoints loadable by Rust `MlpPolicyBot` and `ApexBot`. |
| `python/nash_meta.py` | 89 | Empirical Game-Theoretic Analysis (EGTA): replicator-dynamics mixed Nash equilibrium, Bradley-Terry MLE Elo, and exploitability from any `matrix` JSON report. |

---

## Quickstart Commands

All commands run from `projects/monopoly-deal/`:

```bash
cd projects/monopoly-deal
```

### 1. Build, Test & Verify Rules

```bash
# Run Rust unit & official rules test suite (Classic + No Mercy + CFR + Distill + Web API)
cargo test --release

# Build optimized `md-arena` binary and `cdylib`
cargo build --release

# Run 2,000-game exhaustive rule & card-conservation invariant fuzzer (Classic + No Mercy, 2P-5P)
./target/release/md-arena verify

# Engine throughput & GrandmasterBot speed benchmark
./target/release/md-arena bench
```

### 2. Play Live, Ask the Tabletop Advisor, or Play in Terminal

```bash
# Launch the local web table + Real-Tabletop Custom Position Advisor
./target/release/md-arena serve 8787
# Open http://127.0.0.1:8787: Play Table (2P-4P Classic & No Mercy) + Tabletop Advisor tab

# Or play directly in your terminal with live [a] Apex Coach reads
./target/release/md-arena play no_mercy 2 apex_rl

# Run post-game blunder & bot-disagreement forensic analysis
./target/release/md-arena analyze no_mercy 40 results/disagreements_nomercy.json --threads 4
```

Optional flags: `md-arena serve --port 8787 --checkpoints checkpoints`.

### 3. Run Tournaments, Pairwise Matrices, Ablations & Nash Analysis

```bash
# Quick multi-bot league (Classic or No Mercy, 2-5 players)
./target/release/md-arena tournament no_mercy 2 200 --gm --apex 48
./target/release/md-arena tournament classic 2 200 --gm --apex 48

# Full deterministic pairwise matrix with BT-Elo, Wilson/paired 95% CIs, and card/color telemetry
./target/release/md-arena matrix no_mercy 2 60 4 results/showdown.json --no-base \
  --gm \
  --alphadeal 48 \
  --mlp ppo_v2:checkpoints/ppo_v2_no_mercy_2p_best.mdn1 \
  --apex-mlp 48:apex_az_48:checkpoints/az_distill_no_mercy_2p_best.mdn1 \
  --apex-profile-hybrid 48:apex_v2_rl_v2:checkpoints/apex_profile_no_mercy_2p.json:checkpoints/ppo_v2_no_mercy_2p_best.mdn1:checkpoints/linear_no_mercy_2p_best.mdl1

# Controlled A/B strategy ablations (bank sizing, JSN threshold, debt-chip weight, stealth hoarding)
./target/release/md-arena ablations 100 4 results/ablations_2p.json 2

# Compute mixed-strategy Nash equilibrium & exploitability from any matrix JSON
python3 python/nash_meta.py results/champ_nomercy_2p.json
```

Useful bot flags for `tournament` and `matrix`: `--no-base`, `--random`, `--greedy`, `--balanced`, `--predator`, `--beam4`, `--mcts <sims>`, `--gm`, `--cfr-gm`, `--cfr-apex <sims>`, `--alphadeal <sims>`, `--alphadeal-mlp <sims>:<label>:<mdn1>`, `--apex <sims>`, `--apex-mlp <sims>:<label>:<mdn1>`, `--apex-hybrid <sims>:<label>:<mdn1>:<mdl1>`, `--apex-profile <sims>:<label>:<profile.json>`, `--apex-profile-mlp <sims>:<label>:<profile.json>:<mdn1>`, `--apex-profile-hybrid <sims>:<label>:<profile.json>:<mdn1>:<mdl1>`, `--mlp <label>:<mdn1>`, `--linear <label>:<mdl1>`, `--genome <label>:<genome.json>`, `--beam-genome <label>:<genome.json>`.

### 4. Training Pipelines (Pure Rust)

```bash
# Pure-Rust PPO + PFSP (v1 baseline, hidden=128)
./target/release/md-arena train-ppo no_mercy 2 360 128 128 4 checkpoints ppo_no_mercy_2p

# Pure-Rust Strong-Pool PPO v2 (hidden=192 vs GrandmasterBot + TurnBeamBot + PFSP)
./target/release/md-arena train-ppo-pro no_mercy 2 600 128 192 4 checkpoints ppo_v2_no_mercy_2p

# Wave 3.5 AlphaZero Distillation -> PPO+PFSP (800 teacher games -> 20 epochs -> 140 PPO iters)
./target/release/md-arena train-distill classic 2 800 20 140 192 4 checkpoints az_distill_classic_2p
./target/release/md-arena train-distill no_mercy 2 800 20 140 192 4 checkpoints az_distill_no_mercy_2p

# ApexV2 Profile OpenAI-ES Co-Evolution (24 evaluator/search weights)
./target/release/md-arena train-apex classic 2 20 16 32 4 checkpoints/apex_profile_classic_2p.json checkpoints/ppo_classic_2p_best.mdn1 80

# 8-Gate Linear Policy OpenAI-ES (576 interpretable weights -> .mdl1 + importance JSON)
./target/release/md-arena train-linear no_mercy 2 200 48 48 4 checkpoints linear_no_mercy_2p

# 24-Weight StrategyGenome Hall-of-Fame League ES
./target/release/md-arena train-genome no_mercy 2 40 32 48 4 checkpoints genome_no_mercy_2p
```

### 5. DealFish Experiments and Search-Labelled Data

```bash
# Gen 2A, the default, against Gen 1 on the same seat-rotated deals. Engines take settings, such as gen1+worlds=32+pass=8
./target/release/md-arena h2h classic 2 1024 4 --model classic_2p.mdsw --seed 410000 --base gen1 --champ gen2

# Compare paired sequential halving with the unchanged Gen 2A search
./target/release/md-arena h2h classic 4 20 4 --model classic_4p.mdsw --base gen2 --champ gen3+halving

# What the search gets right and wrong, one contested decision of every kind per game
./target/release/md-arena audit no_mercy 3 24 4 --model no_mercy_3p.mdsw --seed 430000 --champ gen2 --worlds 96 --out audit.jsonl

# Decisions with the search's verdict on every move it tried, for the PyTorch trainer
./target/release/md-arena export-gen2 classic 4 2000 4 classic_4p.mdsx2 --model classic_4p.mdsw --seed 20261228 --first-game 0
```

Networks (`.mdsw`) are not in this repository. To split an export over several machines, keep the seed and give each one its own `--first-game`.

`gen3+halving` (also `gen2+halving`) adds up to three distinct policy favorites to the planner's shortlist, capped at six moves. The leader stays in every round. All candidates share the first four worlds, up to three reach 12 worlds and the last two reach 24. A tight race or a final win probability gap under 0.04 triggers another round in those same worlds, weighted 55% first round and 45% second. The schedule is fixed and uses 72 first-round playouts at six candidates. For paired training data, use `export-gen2 --engine gen3+halving` with `--max-actions` of at least 6.

### 6. Exact CFR+ Micro-Game Nash Equilibria

```bash
# Solve all 8 imperfect-information subgames (20,000 CFR+ iterations, max exploitability < 5e-5)
./target/release/md-arena cfr-study results/cfr_equilibria.json 20000
```

### 7. Optional PyTorch GPU PPO Self-Play (`python/ppo_selfplay.py`)

```bash
cargo build --release
uv venv && source .venv/bin/activate
uv pip install torch numpy
python python/ppo_selfplay.py --ruleset no_mercy --players 2 --iters 80 --episodes 80 --out checkpoints/ppo_gpu_nomercy_2p.mdn1
./target/release/md-arena tournament no_mercy 2 400 --mlp ppo_gpu:checkpoints/ppo_gpu_nomercy_2p.mdn1
```

---

## Checkpoint Inventory (`checkpoints/`)

Every committed model checkpoint is deterministic, versioned, and directly loadable by `md-arena` (and automatically discovered by `md-arena serve`). Companion `*_history.json`, `*_distill_history.json`, and `*_importance.json` files store per-iteration training curves and feature attributions alongside each checkpoint.

> **Note on Elo scales:** Bradley-Terry MLE Elo is zero-centered at `1500` **within each evaluation pool**:
> - **Champ** = 15-bot (2P) or 13-bot (4P) Grand Championship (`results/champ_*.json`, includes `greedy` and baseline genomes).
> - **V2 Showdown** = 8-bot all-elite pool (`results/final_showdown_*_2p.json`, 840 games/bot).
> - **AZ Eval** = 7-bot all-elite pool (`results/az_distill_eval_*_2p.json`, 480 games/bot).

| Checkpoint File | Format & Size | Params / Arch | Training Method | Format | Benchmark BT-Elo (Pool) |
| --- | --- | --- | --- | --- | --- |
| `az_distill_classic_2p_best.mdn1` | `MDN1`, 241.5 KiB | 61,825 (`H=192`) | `train-distill`: 800 teacher games -> 20ep AdamW -> 140-iter PPO+PFSP | Classic 2P | `az_distill_ppo`: 1492.6 (+58.1 vs imit.); `apex_az_48`: **1527.6 (#1)** *(AZ Eval)* |
| `az_distill_classic_2p_distilled.mdn1` | `MDN1`, 241.5 KiB | 61,825 (`H=192`) | `train-distill` Stage 2 supervised imitation (70.4% val top-1) | Classic 2P | `az_distilled`: 1434.5 *(AZ Eval)* |
| `az_distill_no_mercy_2p_best.mdn1` | `MDN1`, 241.5 KiB | 61,825 (`H=192`) | `train-distill`: 800 teacher games -> 20ep AdamW -> 140-iter PPO+PFSP | No Mercy 2P | `az_distill_ppo`: **1510.1 (+70.6 vs imit.)**; `apex_az_48`: **1530.1 (#2)** *(AZ Eval)* |
| `az_distill_no_mercy_2p_distilled.mdn1` | `MDN1`, 241.5 KiB | 61,825 (`H=192`) | `train-distill` Stage 2 supervised imitation (65.4% val top-1) | No Mercy 2P | `az_distilled`: 1439.5 *(AZ Eval)* |
| `ppo_v2_classic_2p_best.mdn1` | `MDN1`, 241.5 KiB | 61,825 (`H=192`) | `train-ppo-pro`: 650-iter strong-pool PPO+PFSP | Classic 2P | `ppo_v2`: 1493.5 (+25.4 vs v1); `apex_v2_rl_v2`: **1508.0 (#2)** *(V2 Showdown)* |
| `ppo_v2_no_mercy_2p_best.mdn1` | `MDN1`, 241.5 KiB | 61,825 (`H=192`) | `train-ppo-pro`: 600-iter strong-pool PPO+PFSP | No Mercy 2P | `ppo_v2`: **1519.6 (#1-tie, +53.8 vs v1)**; `apex_v2_rl_v2`: 1508.7 *(V2 Showdown)* |
| `ppo_classic_2p_best.mdn1` | `MDN1`, 161.0 KiB | 41,217 (`H=128`) | `train-ppo`: 360-iter PPO+PFSP | Classic 2P | `ppo_pfsp`: 1525.5; `apex_rl_48`: **1573.7 (#1)** *(Champ)* / 1505.8 *(V2 Showdown)* |
| `ppo_classic_4p_best.mdn1` | `MDN1`, 161.0 KiB | 41,217 (`H=128`) | `train-ppo`: 240-iter PPO+PFSP | Classic 4P | `ppo_pfsp`: 1530.0; `apex_ppo_48`: **1611.4 (#2-tie)** *(Champ)* |
| `ppo_no_mercy_2p_best.mdn1` | `MDN1`, 161.0 KiB | 41,217 (`H=128`) | `train-ppo`: 360-iter PPO+PFSP | No Mercy 2P | `ppo_pfsp`: **1571.3 (#2)**; `apex_rl_48`: **1597.0 (#1)** *(Champ)* / **1520.3 (#1)** *(V2)* |
| `ppo_no_mercy_4p_best.mdn1` | `MDN1`, 161.0 KiB | 41,217 (`H=128`) | `train-ppo`: 240-iter PPO+PFSP | No Mercy 4P | `ppo_pfsp`: 1547.0; `apex_ppo_48`: **1633.0 (#1)** *(Champ)* |
| `linear_classic_2p_best.mdl1` | `MDL1`, 2.3 KiB | 576 (8-gate × 64) | `train-linear`: 200-gen antithetic OpenAI-ES | Classic 2P | `linear_es`: 1475.8 *(Champ)*; fused into `apex_rl_48` hybrid prior |
| `linear_no_mercy_2p_best.mdl1` | `MDL1`, 2.3 KiB | 576 (8-gate × 64) | `train-linear`: 200-gen antithetic OpenAI-ES | No Mercy 2P | `linear_es`: 1493.6 *(Champ)*; fused into `apex_rl_48` hybrid prior |
| `apex_profile_classic_2p.json` | JSON, 2.2 KiB | 24 `ApexProfile` fields | `train-apex`: 20-gen × 16-pop OpenAI-ES co-evolution | Classic 2P | `apex_v2_48`: **1515.2 (#1)**; `apex_v2_rl_v2`: **1508.0 (#2)** *(V2 Showdown)* |
| `apex_profile_no_mercy_2p.json` | JSON, 2.4 KiB | 24 `ApexProfile` fields | `train-apex`: 20-gen × 16-pop OpenAI-ES co-evolution | No Mercy 2P | `apex_v2_48`: 1502.9; `apex_v2_rl_v2`: 1508.7 *(V2 Showdown)* |
| `genome_classic_2p_genome.json` | JSON, 34.8 KiB | 24 `StrategyGenome` + HoF | `train-genome`: Hall-of-Fame league ES | Classic 2P | `evolved_genome`: 1495.3; `beam_evolved`: 1501.8 *(Champ)* |
| `genome_classic_4p_genome.json` | JSON, 28.7 KiB | 24 `StrategyGenome` + HoF | `train-genome`: Hall-of-Fame league ES | Classic 4P | `evolved_genome`: 1452.8 *(Champ)* |
| `genome_no_mercy_2p_genome.json` | JSON, 34.8 KiB | 24 `StrategyGenome` + HoF | `train-genome`: Hall-of-Fame league ES | No Mercy 2P | `evolved_genome`: **1531.2 (#5-tie w/ GM)**; `beam_evolved`: 1525.2 *(Champ)* |
| `genome_no_mercy_4p_genome.json` | JSON, 29.0 KiB | 24 `StrategyGenome` + HoF | `train-genome`: Hall-of-Fame league ES | No Mercy 4P | `evolved_genome`: 1470.5 *(Champ)* |

---

## Repository Layout

- `src/`: Rust library modules + `main.rs` (`md-arena` CLI).
- `tests/rules_tests.rs`: Official Classic & No Mercy rule-edge regression tests.
- `web/index.html`: Single-file local playable table & Coach UI (embedded via `include_str!`).
- `python/`: C-ABI bridge (`env.py`), PyTorch GPU trainer (`ppo_selfplay.py`), and Nash EGTA analyzer (`nash_meta.py`).
- `checkpoints/`: 18 trained RL/ES/distilled/profile checkpoints + training histories & feature importance reports.
- `results/`: Reproducible JSON tournament matrices, strategy ablations, CFR+ equilibria, and HTML dashboards.
- `STRATEGY_GUIDE.md`: Full empirical Monopoly Deal playbook and benchmark analysis.

## Offline research series

Build the release CLI first. Keep model inputs and output directories outside Git.
Supply the six existing network files named like `classic_2p.mdsw` and
`no_mercy_4p.mdsw`. Run one job at a time against the same output directory.

```sh
python3 python/research.py --models "$MD_MODELS" --out "$MD_OUT" --smoke
python3 python/research.py --models "$MD_MODELS" --out "$MD_OUT"
python3 -m unittest discover -s python -p test_research.py
```

Each invocation advances one format. The reports are `smoke/index.html` and
`experiments/index.html` under the output directory. Smoke runs use one deal
and skip critic warmup. Use them only to check wiring. Real runs start at 1,024
episodes per width and double every 30 jobs up to 16,384. Three PPO actors
per format carry their own validation winners into the next pass. The critic,
optimizer and league restart between passes. Within a pass the Rust trainer
resumes from its latest checkpoint. Held-out scores use fresh deals against
the same opponent pool. MDN1 actors are research artifacts and cannot replace
the game's MDSW networks directly.

Separately, four search settings each play 32 deals against the supplied
network with its default search. Every seat plays the challenger once per deal.
The highest mean edge advances to 128 new deals, with ties broken by list order.
Screening uses different deals per setting, so the repeat can reverse the ranking.
The report estimates standard error across deals. For a release decision,
replicate across independent seeds and measure latency on the target device.

Keep the binary and networks fixed for a series. Use a new output root when
changing inputs. Each job records hashes, seeds, logs and raw paired outcomes.
The runner stops starting jobs above 4 GiB per series. Archive completed series
before starting a new one. No job writes to the game or deploys weights.
