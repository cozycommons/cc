# Monopoly Deal Mastery: Classic ("With Mercy") vs. No Mercy (G3071)

> **These results are out of date.** Every game here was played before the December 25 rule fixes (card values, Shack, Just Say No, Classic House and Hotel, any-color rent and others; see [RULES_SPEC.md](RULES_SPEC.md#5-sources-and-open-questions)). Treat the numbers as provisional until the bots are retrained and the tournaments rerun.

*Empirical strategy playbook & bot benchmark report synthesized from **2+ million self-play RL/evolution training games**, **30,000+ controlled A/B ablation games**, and **24,288 zero-leak Grand Championship games** across 15 distinct AI architectures.*

---

## 1. Grand Championship Standings (24,288 Games, Zero Hidden-Info Leakage)

Every bot plays strictly from its own imperfect-information set (own hand + public board + public discard pile; hidden opponent hands and draw-pile order are redacted before any lookahead). Ratings are order-invariant **Bradley-Terry MLE Elo** over duplicate-deal rotated-seat round-robins.

| Format | #1 Champion | Win Rate (95% CI) | BT-Elo | Nash Weight | Best Pure RL (`ppo_pfsp`) | Baseline (`greedy`) | Champion Edge vs Greedy |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Classic 2P** | **`apex_rl_48`** (Hybrid RL + IS-MCTS) | **61.0%** [58.1%, 63.8%] | **1573.7** | 45.2% (unbeaten H2H) | 53.8% (1525.5) | 33.8% (1389.1) | **+184.6 Elo** |
| **No Mercy 2P** | **`apex_rl_48`** (Hybrid RL + IS-MCTS) | **64.2%** [61.3%, 67.0%] | **1597.0** | **99.9% pure Nash** | **60.5% (1571.3, #2!)** | 38.4% (1421.5) | **+175.5 Elo** |
| **Classic 4P** | **`grandmaster`** / **`apex_ppo_48`** (tie) | **66.5% / 66.1%** | **1614.0 / 1611.4** | 34.2% / 49.8% `alphadeal` | 54.5% (1530.0) | 32.8% (1380.4) | **+233.6 Elo** |
| **No Mercy 4P** | **`apex_ppo_48`** (Hybrid RL + IS-MCTS) | **68.9%** [65.0%, 72.6%] | **1633.0** | **98.7% pure Nash** | 56.9% (1547.0) | 28.6% (1347.9) | **+285.1 Elo** |

### Why Hybrid RL + Bayesian IS-MCTS (`apex_rl_48` / `apex_ppo_48`) Won
- **True AlphaZero Synergy:** In No Mercy 2P, pure PPO+PFSP self-play (`ppo_pfsp`, zero tree search) reached **60.5% WR / 1571.3 Elo (#2 overall)**, beating pure `apex_48` (57.4%) and `grandmaster` (54.6%). Fusing that exact neural policy + 576-weight Linear-ES prior into `ApexBot`'s Bayesian IS-MCTS jumped **another +25.7 Elo to 1597.0 (64.2% WR)**, beating `apex_48` **62.5%**, `alphadeal_48` **58.8%**, and `ppo_pfsp` **53.8%** head-to-head!
- **Why Search Matters More in No Mercy & 4P:** Classic 2P is a cleaner tempo race where exact single-turn combo planning (`GrandmasterBot`) nearly matches MCTS. No Mercy (2P & 4P) has violent multi-turn counter-swings (`Super Sly Deal`, `Market Crash`, `Repossession`, `Tough Luck`, debt-chip chains) where multi-turn Bayesian determinized rollouts anticipate opponent counter-punches.

---

## 2. The 8 Empirical Laws of Winning Monopoly Deal

### Law 1 — Bank Sizing Inverts Between Classic and No Mercy 2P (Statistically Significant)
- **Classic ("With Mercy") 2P:** Capping your bank at `$4M` loses **`-3.8%*`** (`p < 0.05`) and `$8M` loses **`-2.2%*`**. Your bank is untouchable except via rent/debt-collector, so building a **$12M–$24M cash fortress** protects your sets from forced liquidation.
- **No Mercy 2P:** The curve **completely inverts** — evolved optimal bank cap collapsed to **`$4.38M`** (ablation best `$4M` = `+1.2%` vs `$26M` = `-0.8%`). Fat banks are magnets for **`Unfair Trade`**, **`Tax Collector`**, and **`Heist`**.
- **No Mercy 4P:** Optimal bank cap rebounds to **`$8M–$16M`** (`$4M` loses `-2.1%`) because three opponents firing `Dual 2x Rent` and `Yoink!` will drain a tiny bank into fatal debt chips.

### Law 2 — `Just Say No` Discipline Flips Opposite Between Rulesets (`p < 0.05`)
- **Classic 2P:** Hoarding JSN strictly for `Deal Breaker` (`threshold = 0.80`) loses **`-3.0%*`**. Only 2 Deal Breakers exist in the 106-card deck — spend JSN proactively to stop big tempo swings (a `$6M+` `Wild Rent`, a set-completing `Sly Deal`, or `Debt Collector`).
- **No Mercy 2P & 4P:** Trigger-happy JSN (`0.35`) loses `-1.8%`, whereas holding JSN strictly for board-wiping bombs (`threshold = 0.65`) wins **`+1.8%*`** in 2P and peaks at **`0.80` (`+1.5%`)** in 4P! Save JSN exclusively for `Deal Breaker`, `Super Sly Deal`, `Repossession`, `Market Crash` breaking a set, or lethal rent.

### Law 3 — `Tough Luck` Should Almost Always Call **ACTION** Cards
- Most human players instinctively call "Properties" with `Tough Luck`.
- Across 2M+ self-play evolution games, `tough_luck_action_bias` surged to **2.61** (vs Property 1.47) in 2P No Mercy and **2.67** (vs Property **0.81** — a **3.3× ratio!**) in 4P No Mercy.
- **Why:** Calling **Action** simultaneously strips every `Just Say No` shield out of their hand AND hands you their `Deal Breaker`, `Super Sly Deal`, `Repossession`, `Market Crash`, `Go Again`, and `Double Rent` bombs!

### Law 4 — No Mercy Debt Chips: Weapon in 2P, Trap to Farm in 4P (`p < 0.05`)
- **2P No Mercy:** Holding your opponent's Debt Chip evolved a massive **`27.16`** weight (nearly 2× a complete set!) — forcing a chip steals 1 of their 3 plays AND gifts you an immediate free card play. Pair **`Shack` (+$5M)** with **`Double Rent`** (`+10M` swing!) and **`Yoink!`** (`$10M`) to put low-bank opponents in debt.
- **4P No Mercy:** Over-weighting debt-chip chasing loses **`-2.5%*` to `-3.1%*`** (evolution slashed `w_debt_held_bonus` **6× down to 4.40** while doubling `w_debt_owed_penalty` to **27.01**!). Spending plays to farm chips off one opponent lets the other two race to 3 sets.
- **Optimal Debt Repayment (Poison Gifting):** When settling a Debt Chip, NEVER hand over properties that advance the creditor's sets or live attack cards. Gift **dead Dual-Color Rents** (colors they don't own → forced to bank for `$1M`), **`Go Again`** (cannot trigger extra turn on someone else's turn → `$1M` bank), **`$1M/$2M` bills**, or a spare **`Just Say No`** (creditor can only bank it for `$4M`, never keep it in hand!).

### Law 5 — First-Player Advantage Disappears (and Reverses!) in Multiplayer No Mercy
- **Classic ("With Mercy"):** Going first is a huge advantage — **59.2%** in 2P (`+9.2%`), **39.8%** in 3P (`+6.5%`), **30.2%–31.8%** in 4P (`+5.2% to +6.8%`).
- **No Mercy (G3071):** Seat-0 edge drops in half in 2P (**55.3%**), vanishes in 3P (**31.8%** vs Seat 1 **34.2%**, Seat 2 **34.0%**), and **reverses in 4P** (**24.2%–25.3%** vs Seat 2/3 **26.8%**)! Putting properties down first in 3P/4P No Mercy absorbs the table's opening `Market Crash`, `Super Sly Deal`, and `Repossession` volleys.

### Law 6 — Passive "Stealth Hoarding" Loses in Both Games (`p < 0.05`)
- Holding completing sets passively in hand (`w_stealth = 22`) loses **`-3.2%*`** in Classic 2P and **`-2.0%*`** in No Mercy 2P; self-play evolution drove `w_stealth_hold_set` **negative across all 4 formats** (`-0.03` to `-0.26`).
- In Classic, holding forfeits rent and loses the tempo race. In No Mercy, holding gets obliterated by `Tough Luck` and forced debt-chip repayment. Only pause a 2nd complete set briefly when you have 0 JSN, high unseen `Deal Breaker`/`Super Sly` counts, and can close next turn.

### Law 7 — Exact Play Ordering Every Turn
1. **Draw / Info First:** Play `Pass Go` / `Pass Go, Go Go!` / `Tough Luck` **before** committing plays 2–3.
2. **Build Before Rent:** Lay properties, flip wildcards (free!), and attach `Shack`/`House`/`Hotel` **before** playing Rent. Remember: in No Mercy, `Shack` (`+5M`) is added **before** `Double Rent` doubles it!
3. **JSN Baiting:** When holding a lethal `Deal Breaker` or `Super Sly Deal` AND a secondary threat (`Sly Deal`, `Market Crash`, `Yoink!`), fire the secondary threat **first** to bait out their `Just Say No`, then drop the killer on play 2–3.
4. **`Go Again` Strictly Last:** Play `Go Again` ONLY as your **3rd play** (or when nothing else in hand is playable) — evolved bonus **+37.85** in 2P and **+27.92** in 4P!
5. **`Super Sly Deal` Wild Sweep (G3071 Official Rule):** Remember that `Super Sly Deal` steals **off-color Two-Color Wilds** that list your chosen color AND steals **every opponent's Rainbow Wild** regardless of color! Always pick a color that sweeps an opponent's hidden dual-wilds or rainbow wilds along with a set.

### Law 8 — Card Power Tier Lists & The 2-Card Set Trinity
- **Property Color Trinity (All 4 Formats):** **Dark Blue (#1)**, **Utility (#2)**, and **Brown (#3)** appear nearly **2× more often** in winning boards than any 3-card color.
- **Classic ("With Mercy") S-Tier Cards (Win-Rate Lift When Used):**
  - **2P:** `Deal Breaker` (**+21.9%**), `Rainbow Wild` (**+10.5%**), `Hotel` (+8.6%), `Just Say No` (+7.8%), `House` (+5.2%), `Sly Deal` (+5.1%).
  - **4P:** `Deal Breaker` (**+19.9%**), `Rainbow Wild` (**+10.0%**), `Double Rent` (**+8.3%**), `Birthday` (**+5.5%** — hits 3 players!), `Sly Deal` (+4.4%).
- **No Mercy (G3071) S-Tier Cards (Win-Rate Lift When Used):**
  - **2P:** `Repossession` (**+11.2%** — #1!), `Super Sly Deal` (**+10.6%**), `Dual 2x Rent` (**+10.3%**), `Go Again` (**+10.0%**), `Deal Breaker` (**+9.9%**), `Dual Rent` (+6.6%), `Wild Rent` (+6.4%), `Just Say No` (+6.3%).
  - **4P:** `Super Sly Deal` (**+13.5%** — #1, sweeps ALL 3 opponents + wilds!), `Deal Breaker` (**+8.7%**), `Dual 2x Rent` (**+8.2%**), `Wild 2x Rent` (**+7.8%**), `Market Crash` (**+6.8%**), `Pass Go, Go Go!` (**+6.7%**), `Go Again` (**+6.4%**).

---

## 3. Wave 3 & 3.5 Upgrades: PPO v2, ApexV2, AlphaZero Distillation, 3P/5P Sweep & Exact CFR+ Equilibria

### Elite 8-Bot Showdown (60 Duplicate Pairs = 840 Games/Bot, Zero Hidden-Info Leakage)
- **No Mercy 2P:** `apex_rl_v1` (**53.3% / 1520.3 Elo**) and **`ppo_v2` (53.2% / 1519.6 Elo — pure 0.05ms neural net, ZERO tree search!)** tied for #1 (448 vs 447 wins), followed by `apex_v2_rl_v2` (51.4%), `apex_v1` (51.1%), `alphadeal_48` & `apex_v2_48` (50.5%), `grandmaster` (45.6%), and `ppo_v1` (44.4%). Training `ppo_v2` (`hidden=192`) directly against `GrandmasterBot` + `TurnBeamBot` in PFSP delivered a **+53.8 Elo jump** over `ppo_v1` and **+46.5 Elo** over `grandmaster` with zero search!
- **Classic 2P:** Evolved **`apex_v2_48` (#1: 52.5% / 1515.2 Elo)** and **`apex_v2_rl_v2` (#2: 51.3% / 1508.0 Elo)** swept the top two spots ahead of `apex_rl_v1` (51.0%), `apex_v1` (50.6%), `grandmaster` & `alphadeal_48` (50.5%), `ppo_v2` (48.9%, +25.4 Elo over `ppo_v1`), and `ppo_v1` (44.8%).

### Wave 3.5 AlphaZero Teacher Distillation (`train-distill`, 40 Duplicate Pairs = 1,680 Games/Format)
Pure-Rust 3-stage pipeline (`ApexBot(24)` + `GrandmasterBot` 800-game teacher generation -> 20-epoch AdamW label-smoothed policy distillation + value MSE -> 140-iter warm-started PPO+PFSP RL) trained end-to-end in **44.9s** on CPU:
- **Classic 2P (`results/az_distill_eval_classic_2p.json`):** Distilled-then-RL **`apex_az_48`** finished **#1 overall at 1527.6 Elo (54.6% WR)** ahead of `apex_48` (1526.3), `apex_rl_48` (1518.8), and `grandmaster` (1503.8). Stage 2 imitation hit **70.4% val top-1** teacher agreement (45,356 samples, `az_distilled` 1434.5 Elo), and Stage 3 PPO lifted the standalone zero-search policy **+58.1 Elo** to `az_distill_ppo` (1492.6 Elo, 48.8% WR).
- **No Mercy 2P (`results/az_distill_eval_no_mercy_2p.json`):** Stage 2 imitation reached **65.4% val top-1** (46,298 samples, `az_distilled` 1439.5 Elo), and Stage 3 PPO delivered a **+70.6 Elo lift** in **44.9s** to **`az_distill_ppo` (1510.1 Elo, 51.7% WR)** — beating `grandmaster` **63.8%** (51–29), `apex_48` **57.5%** (46–34), and `ppo_pfsp` **51.3%** (41–39) with zero search. Fusing that policy into **`apex_az_48`** reached **1530.1 Elo (#2, 55.0% WR)**, splitting 40–40 head-to-head with `apex_rl_48` (1537.7 Elo).

### Full 2P–5P Scaling (`apex_48` #1 in All 3P & 5P Formats, 840 Games/Format)
| Format | #1 Champion | Win Rate | BT-Elo | Seat-0 WR (vs Fair) | Key Shift |
| --- | --- | ---: | ---: | --- | --- |
| **Classic 3P** | `apex_48` | 59.6% | 1558.4 | **43.9%** (+10.6 pp) | Huge first-mover tempo edge |
| **No Mercy 3P** | `apex_48` | 64.2% | 1590.0 | **33.7%** (+0.4 pp) | First-mover edge completely neutralized |
| **Classic 5P** | `apex_48` | 65.0% | 1595.3 | **26.6%** (+6.6 pp) | `DarkBlue` 56.7% top winning color |
| **No Mercy 5P** | `apex_48` | **70.8%** | **1642.1** | **18.1%** (**-1.9 pp**) | Going first is a *disadvantage* (`5.55` MarketCrash, `11.04` debt chips/game); `MarketCrash` is #1 card (+12.3%), `Brown` (55.8%) overtakes `DarkBlue` (51.5%) |

### Exact CFR+ Imperfect-Information Nash Equilibria (`20,000` iters, exploitability `< 5e-5`)
1. **JSN Stack & Baiting Equilibrium:** Baiting first with Bomb+Bait is **100% dominant** in both editions.
   - **Classic (3 JSNs in deck):** Defender with 2 JSNs stops the bait **100%**; with 1 JSN saves it **97.8%** for the Bomb. If Defender JSNs the bait, a 0-JSN Attacker mixes (**27.7%** fire bomb / **72.3%** hold).
   - **No Mercy (5 JSNs in deck):** Defender lets the bait through **100% even when holding 2 JSNs (`0.0%` JSN on bait!)** to survive counter-JSN wars on `Deal Breaker` / `Super Sly Deal`.
2. **`Tough Luck` Mixed Nash Equilibrium:** Calling **Money is strictly dominated (`0.0%`)** in every phase. Optimal Attacker mix shifts smoothly from **`76.9% Action / 23.1% Property`** (early) → **`60.9% / 39.1%`** (mid) → **`56.8% / 43.2%`** (late).
3. **No Mercy Debt-Chip Convexity Equilibrium:** Exact debtor EV cost is **strongly superlinear**: **1 chip = `14.63`** → **2 chips = `38.55` (`2.63×`)** → **3 chips = `69.91` (`4.78×`)**. Poison-rich debtors take 1–2 chips (`0%` JSN) and feed dead cards, but MUST JSN the **3rd chip (`100%`)** to avoid a full turn lockout. Without dead cards, gifting a spare `Just Say No` (`$4M` forced bank) **100% strictly dominates** gifting a Property or live Action.

---

## 4. Play Against ApexBot & Run the Live Coach

```bash
cd projects/monopoly-deal
cargo test --release && cargo build --release
./target/release/md-arena verify                # 2,000-game conservation fuzzer
./target/release/md-arena serve 8787            # Open http://127.0.0.1:8787 — playable 2P–4P Classic & No Mercy + "Ask Apex Coach"
./target/release/md-arena cfr-study results/cfr_equilibria.json
./target/release/md-arena train-distill classic 2 800 20 140 192 4 checkpoints az_distill_classic_2p

# Run the Elite V2 Showdown (Classic or No Mercy 2P):
./target/release/md-arena matrix no_mercy 2 60 4 results/check.json --no-base \
  --gm --alphadeal 48 --mlp ppo_v2:checkpoints/ppo_v2_no_mercy_2p_best.mdn1 \
  --apex-profile-hybrid 48:apex_v2_rl_v2:checkpoints/apex_profile_no_mercy_2p.json:checkpoints/ppo_v2_no_mercy_2p_best.mdn1:checkpoints/linear_no_mercy_2p_best.mdl1
```
