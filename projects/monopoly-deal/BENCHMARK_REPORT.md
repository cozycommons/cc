# Monopoly Deal Quantitative Benchmark & Card-Science Reference

> **These results are out of date.** Every game here was played before the December 25 rule fixes (card values, Shack, Just Say No, Classic House and Hotel, any-color rent and others; see [RULES_SPEC.md](RULES_SPEC.md#5-sources-and-open-questions)). Treat the numbers as provisional until the bots are retrained and the tournaments rerun.

*A publication-grade empirical synthesis of all committed evaluation artifacts under `projects/monopoly-deal/results/` (**97,728 zero-leak games** across 21 JSON datasets + **20,000-iteration CFR+ equilibria**) and training checkpoints under `projects/monopoly-deal/checkpoints/` (**55.2M PPO/distillation environment steps**, **921,600 state-gated Linear-ES games**, **4 co-evolved StrategyGenomes**, and **2 evolved `ApexProfile` tables**).*

---

## Corpus & Methodology Summary

Every tournament game enforces strict **information-set redaction** (no bot observes opponent hands or draw-pile order), uses **duplicate-deal rotated seats** across fixed deterministic seeds (`104,729` stride), and reports order-invariant **Bradley-Terry MLE Elo** (anchored to `1500` per tournament, plus a pooled 13,440-game 2P anchor below) with **95% Wilson score confidence intervals**.

| Artifact Group | Files | Games / Compute | Scope |
| --- | ---: | ---: | --- |
| Grand Championship Round-Robins (`champ_*_2p/4p.json`) | 4 | 24,288 games | 13–15 bots, Classic & No Mercy, 2P & 4P |
| 3P & 5P Scaling Round-Robins (`champ_3p_5p_*.json`) | 4 | 3,360 games | 7 bots, Classic & No Mercy, 3P & 5P |
| Wave 3 Elite Showdowns (`final_showdown_*_2p.json`) | 2 | 6,720 games | 8 elite bots, 60 duplicate pairs/matchup |
| AlphaZero Distillation Evals (`az_distill_eval_*_2p.json`) | 2 | 3,360 games | 7 bots, distilled MLP vs PPO vs IS-MCTS |
| Pre-RL Baselines & Micro A/Bs (`matrix_pre_rl_*`, `ab_belief_v2_*`, `cfr_vs_gm_*`) | 7 | 16,160 games | Historical baselines + Belief v2 & CFR A/Bs |
| Controlled Single-Factor Ablations (`ablations_2p/4p.json`) | 2 | 43,840 games | 38,720 ablation arms + 5,120 seat-order games |
| **Total Evaluation Corpus** | **21** | **97,728 games** | **Zero draws across all 97,728 games** |
| Exact CFR+ Imperfect-Info Equilibria (`cfr_equilibria.json`) | 1 | 20,000 iters/subgame | 8 subgame instances, max exploitability `4.89e-5` |
| Neural RL & ES Checkpoints (`checkpoints/*`) | 26 | 55.2M PPO steps + 921.6k Linear-ES games | PPO v1/v2, AZ-Distill, Linear-ES, Genome-ES, Apex-ES |

---

## 1. Play-vs-Bank Card Value Tables (Classic vs. No Mercy)

> **Measurement Note:** `src/analytics.rs` records `times_used`, `times_banked`, and conditional `when_used` win rate (`win_rate`, `lift = win_rate - 1/P`, 95% Wilson CI) for every non-money card; it does not log a separate `when_banked` win-rate counter. Accordingly, the tables below synthesize four independent signals from the real artifacts:
> 1. **Empirical Bank Rate** (`times_banked / (times_used + times_banked)`) in the **Broad Field** (`champ_*_2p`, 8,400g) vs. the **Elite 8-Bot Field** (`final_showdown_*_2p`, 3,360g) and **4P Field** (`champ_*_4p`, 3,744g).
> 2. **Play Win-Rate Lift (`when_used`)** vs. the **Equivalent Face-Value Money-Bill Baseline** (e.g., banking a `$3M` action card is structurally equivalent to playing a `$3M` bill).
> 3. **Selection-Bias Diagnosis:** Cards requiring an existing winning board (`Hotel`, `House`) show positive `when_used` lift *and* massive elite bank rates because strong bots liquidate them whenever the prerequisite board is absent.
> 4. **Evolved `bank_action_reluctance`:** Co-evolution (`genome_*_genome.json`) drove action-banking reluctance down **4.6x–7.8x** in No Mercy (`0.136` in 2P, `0.103` in 4P) relative to Classic (`0.624` in 2P, `0.808` in 4P).

### 1A. Classic ("With Mercy") — All 12 Bankable Action & Rent Cards

*Money-bill play lift baselines in Classic 2P (`champ_classic_2p` / `final_showdown_classic_2p`): `$1M` `-3.75 / -3.60 pp`, `$2M` `-1.88 / -2.91 pp`, `$3M` `-4.69 / -4.69 pp`, `$4M` `-6.34 / -2.00 pp`, `$5M` `-2.07 / -5.04 pp`, `$10M` `-2.47 / -2.33 pp`. (Negative raw lifts on money bills reflect tempo: players forced to spend actions banking cash instead of laying properties win slightly less often than players drawing properties/bombs.)*

| Card | Deck Qty | Bank `$M` | 2P Field Used / Banked | 2P Field Bank % | 2P Elite Bank % | 4P Bank % | 2P Field Play Lift (95% CI) | 2P Elite Play Lift | 4P Play Lift | Play vs. Bank Verdict |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **Hotel** | 2 | `$4M` | 1,227 / 4,378 | **78.1%** | **90.1%** | **80.6%** | +8.60 pp [55.8, 61.3%] | **+17.07 pp** | +2.80 pp | **Bank by default** (`90.1%` elite); play *only* with House already down (`-3.72 pp` in 5P) |
| **House** | 3 | `$3M` | 6,486 / 2,101 | **24.5%** | **46.0%** | **36.8%** | +5.20 pp [53.9, 56.5%] | +8.91 pp | +0.08 pp | **Bank almost half the time** in elite 2P; play only on safe complete set with rent synergy |
| **DoubleRent** | 2 | `$1M` | 2,612 / 239 | **8.4%** | **15.2%** | 5.6% | +2.01 pp [50.0, 54.0%] | **-3.83 pp** | +8.28 pp | **Bank when un-paired** in 2P (`-3.83 pp` elite); **hold/play in 4P–5P** (`+8.28 / +13.41 pp`) |
| **ForcedDeal** | 3 | `$3M` | 10,933 / 783 | **6.7%** | **12.6%** | 3.7% | +0.15 pp [49.1, 51.2%] | +4.53 pp | +3.89 pp | **Bank (`$3M`) if no set-completing swap**; elite selectivity lifts play WR by `+4.38 pp` |
| **DualRent** | 10 | `$1M` | 26,877 / 1,838 | **6.4%** | **11.2%** | 2.9% | +3.32 pp [52.5, 54.2%] | +0.90 pp | +3.58 pp | **Bank off-color** in 2P (`11.2%` elite); **play in 4P–5P** (`+3.58 / +6.55 pp`, hits 3–4 rivals) |
| **WildRent** | 3 | `$3M` | 11,437 / 116 | 1.0% | 1.1% | 0.6% | **-0.44 pp** [48.6, 50.6%] | +1.36 pp | +3.06 pp | **Play** on high-rent sets; bank `$3M` only early with empty table |
| **Birthday** | 3 | `$2M` | 10,557 / 101 | 0.9% | 1.7% | 0.5% | +4.43 pp [53.4, 55.5%] | +3.97 pp | +5.49 pp | **Always play** (`+5.49 / +5.86 pp` in 4P–5P: `$6M–$8M` table swing) |
| **DealBreaker** | 2 | `$5M` | 8,339 / 76 | 0.9% | **0.1%** | 0.2% | **+21.89 pp** [70.8, 72.9%] | **+25.72 pp** | **+19.95 pp** | **Never bank** (`0.1%` elite); strongest single card in Classic across all player counts |
| **DebtCollector** | 3 | `$3M` | 12,161 / 48 | 0.4% | 0.5% | 0.0% | +2.40 pp [51.4, 53.4%] | +5.47 pp | +3.47 pp | **Play** (`$5M` net swing > `$3M` self-bank unless opponent is broke and you need liquidity) |
| **JustSayNo** | 3 | `$4M` | 7,568 / 4 | 0.1% | 0.1% | 0.2% | +7.75 pp [56.6, 59.0%] | +5.00 pp | -2.89 pp | **Never bank** (`-2.89 pp` in 4P reflects being targeted as leader, not weak card value) |
| **SlyDeal** | 3 | `$3M` | 13,586 / 7 | 0.1% | **0.0%** | 0.0% | +5.07 pp [54.1, 56.0%] | +7.56 pp | +4.42 pp | **Never bank** (`0.0%` elite) |
| **PassGo** | 10 | `$1M` | 38,140 / 12 | 0.0% | 0.1% | 0.1% | +0.17 pp [49.4, 51.0%] | +0.97 pp | +1.90 pp | **Never bank** (card velocity dominates `$1M`) |

### 1B. No Mercy (G3071) — All 18 Bankable Action & Rent Cards

*Money-bill play lift baselines in No Mercy 2P (`champ_nomercy_2p` / `final_showdown_nomercy_2p`): `$1M` `+2.78 / +0.62 pp`, `$2M` **`+3.80 / +1.96 pp`**, `$3M` **`+3.55 / +0.54 pp`**, `$4M` `-0.26 / +1.15 pp`, `$5M` `-3.15 / -3.41 pp`, `$10M` `+4.62 / -1.88 pp`, **`$15M` `-5.94 / -2.98 pp`**. Note the **Small-Bill Premium & `$15M` Trap**: small bills (`$1M–$3M`) absorb exact rent without overpaying and avoid fattening your bank for `UnfairTrade`/`TaxCollector`/`Heist`, whereas banking `$15M` creates a catastrophic theft/overpay liability!*

| Card | Deck Qty | Bank `$M` | 2P Field Used / Banked | 2P Field Bank % | 2P Elite Bank % | 4P Bank % | 2P Field Play Lift (95% CI) | 2P Elite Play Lift | 4P Play Lift | Play vs. Bank Verdict |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **DualRent** | 5 | `$1M` | 11,693 / 3,786 | **24.5%** | **35.3%** | **31.6%** | +6.63 pp [55.5, 57.7%] | +6.48 pp | +6.02 pp | **Bank off-color (`35.3%` elite)**; `$1M` bills have `+2.78 pp` lift & act as debt-chip poison |
| **UnfairTrade** | 2 | `$2M` | 4,066 / 1,026 | **20.1%** | **23.5%** | 7.9% | **-0.46 pp** [48.0, 51.1%] | **-2.22 pp** | +0.37 pp | **Bank (`$2M`, `+3.80 pp` bill value) unless rival bank >> yours**; elite play is `-2.22 pp`! |
| **TaxCollector** | 2 | `$3M` | 4,178 / 981 | **19.0%** | **30.1%** | **14.7%** | +2.38 pp [50.8, 53.9%] | +5.29 pp | **-7.21 pp** | **Bank (`$3M`) in 4P–5P (`-7.21 / -4.60 pp`, worst card in 4P!)** and `30.1%` in elite 2P |
| **Dual2xRent** | 5 | `$1M` | 11,639 / 2,358 | **16.8%** | **23.0%** | **20.1%** | **+10.31 pp** [59.3, 61.4%] | +8.28 pp | +8.16 pp | **Bimodal:** S-tier when matching your color (`+10.31 pp`), **bank (`23.0%` elite)** when dead |
| **Heist** | 3 | `$3M` | 9,824 / 1,131 | **10.3%** | **17.2%** | 3.5% | **-3.85 pp** [45.0, 47.3%] | **-0.11 pp** | **-1.59 pp** | **Bank (`$3M`, `+3.55 pp` bill value) whenever rival bank < `$6M`**; worst 2P action play |
| **DealBreaker** | 3 | `$5M` | 7,949 / 494 | **5.9%** | **4.0%** | **5.4%** | +9.89 pp [58.7, 61.1%] | +8.03 pp | +8.67 pp | **Play**, but banked **6.5x–40x more often** than Classic (`$5M` dodges lethal debt chains) |
| **WildRent** | 3 | `$3M` | 8,189 / 361 | 4.2% | **5.7%** | 2.9% | +6.42 pp [55.3, 57.6%] | **+10.14 pp** | +5.38 pp | **Play** on big sets (`+10.14 pp` elite); bank `$3M` if table is wiped |
| **JustSayNo** | 5 | `$4M` | 14,353 / 398 | 2.7% | 1.9% | 3.3% | +6.30 pp [55.3, 57.3%] | +4.98 pp | +1.79 pp | **Hold**, except as forced `$4M` debt-chip poison gift (cannot be held by creditor) |
| **GoAgain** | 3 | `$2M` | 9,949 / 260 | 2.5% | 1.6% | **6.6%** | **+10.05 pp** [59.0, 61.1%] | +7.05 pp | +6.41 pp | **Play strictly 3rd**; 4P/5P bank rate (`6.6%`/`8.1%`) reflects creditor-forced banking on debt gifts |
| **Shack** | 3 | `$3M` | 10,850 / 231 | 2.1% | 3.1% | 2.4% | +0.08 pp [49.0, 51.1%] | -0.05 pp | -1.33 pp | **Play onto rent-bearing color** (adds `+$5M` *before* 2x rent!); bank `$3M` if no properties |
| **MarketCrash** | 3 | `$4M` | 10,936 / 175 | 1.6% | 2.7% | 0.6% | +3.11 pp [52.1, 54.2%] | +3.50 pp | +6.84 pp | **Play** (scales to **#1 card in 5P at `+12.30 pp`**); bank `$4M` only if you lead on properties |
| **Repossession** | 2 | `$4M` | 7,542 / 74 | 1.0% | 2.4% | 1.8% | **+11.23 pp** [60.1, 62.4%] | **+15.10 pp** | +2.09 pp | **Never bank in 2P** (**#1 2P card: `+15.10 pp` elite!**); weakens in 4P (`+2.09 pp`, redistributes to rivals) |
| **Wild2xRent** | 3 | `$3M` | 10,579 / 70 | 0.7% | 1.5% | 1.7% | +4.07 pp [53.0, 55.2%] | +5.44 pp | +7.77 pp | **Play** (devastating with `Shack` + complete set; scales strongly in 4P) |
| **ToughLuck** | 3 | `$3M` | 9,069 / 56 | 0.6% | 0.4% | 0.1% | +4.20 pp [53.1, 55.3%] | +7.01 pp | +3.30 pp | **Never bank**; call **Action** `77%→57%` per CFR+ Nash equilibrium |
| **SuperSlyDeal** | 3 | `$3M` | 10,547 / 59 | 0.6% | 0.9% | 0.1% | **+10.64 pp** [59.6, 61.7%] | **+11.96 pp** | **+13.50 pp** | **Never bank** (#1 card in 3P/4P: sweeps off-color dual-wilds & all Rainbow Wilds!) |
| **Yoink!** | 3 | `$3M` | 10,616 / 34 | 0.3% | 0.7% | 0.0% | +3.69 pp [52.6, 54.8%] | +8.01 pp | +3.32 pp | **Never bank** (`$10M` single-target debt-chip hammer) |
| **ForcedDebt** | 3 | `$3M` | 11,170 / 17 | 0.2% | 0.3% | 0.0% | +2.83 pp [51.8, 53.9%] | +3.37 pp | +0.31 pp | **Play** in 2P (`+3.37 pp` elite); marginal tempo in 4P (`+0.31 pp`) |
| **PassGoGoGo** | 4 | `$1M` | 12,947 / 9 | 0.1% | 0.5% | 0.2% | +3.80 pp [52.8, 54.8%] | +5.61 pp | +6.68 pp | **Never bank** (draw-3 engine) |

**Three Quantitative Play-vs-Bank Laws:**
1. **Elite Bots Bank *More* Selectively, Not Less:** Moving from the 15-bot field to the 8-bot elite showdown increases bank rates on *every* situational card: Classic `Hotel` (`78.1% → 90.1%`), `House` (`24.5% → 46.0%`), `DoubleRent` (`8.4% → 15.2%`), `ForcedDeal` (`6.7% → 12.6%`); No Mercy `DualRent` (`24.5% → 35.3%`), `TaxCollector` (`19.0% → 30.1%`), `Dual2xRent` (`16.8% → 23.0%`), `UnfairTrade` (`20.1% → 23.5%`), `Heist` (`10.3% → 17.2%`).
2. **Clear Negative-EV Action Plays Where Banking Strictly Wins:** Playing `Heist` in 2P No Mercy (`-3.85 pp`), `UnfairTrade` in elite 2P (`-2.22 pp`), `TaxCollector` in 4P/5P No Mercy (`-7.21 pp / -4.60 pp`), and un-paired `DoubleRent` in elite 2P Classic (`-3.83 pp`) underperforms banking them as liquid `$1M–$3M` bills.
3. **Why No Mercy Banks `DealBreaker` 6.5x–40x More Often Than Classic:** In Classic, losing a rent check with `$0M` bank simply forgives the shortfall ("With Mercy"); in No Mercy, falling `$1M` short inflicts a **Debt Chip** costing **14.63–69.91 EV points** (Section 4D). Liquidating an unplayable `$5M` `DealBreaker` to dodge chip #2 or #3 is routinely optimal.

---

## 2. Complete 2P → 3P → 4P → 5P Scaling Table

Data synthesized from `champ_classic_2p.json`, `champ_3p_5p_classic_3p.json`, `champ_classic_4p.json`, `champ_3p_5p_classic_5p.json`, `champ_nomercy_2p.json`, `champ_3p_5p_nomercy_3p.json`, `champ_nomercy_4p.json`, and `champ_3p_5p_nomercy_5p.json` (27,648 games total).

### 2A. Tempo, Seat-0 Advantage & Event Density

| Format | Games | Avg Turns | Seat-0 WR (95% CI) | Seat-0 Edge vs. `1/P` | Winner / Loser Bank | JSN /g | Debt Given / Settled | DB /g | SuperSly /g | MktCrash /g | Repo /g | ToughLuck /g | GoAgain /g | 2xRent /g | Reshuf /g |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Classic 2P** | 8,400 | 15.75 | 59.15% [58.1, 60.2] | **+9.15 pp** | `$13.7 / $14.9` | 0.90 | — | 0.74 | — | — | — | — | — | 0.31 | 0.000 |
| **Classic 3P** | 840 | 20.18 | 43.93% [40.6, 47.3] | **+10.60 pp** | `$12.6 / $12.0` | 1.26 | — | 0.98 | — | — | — | — | — | 0.41 | 0.001 |
| **Classic 4P** | 3,744 | 22.78 | 30.24% [28.8, 31.7] | **+5.24 pp** | `$13.2 / $9.3` | 1.49 | — | 1.28 | — | — | — | — | — | 0.54 | 0.054 |
| **Classic 5P** | 840 | 24.81 | 26.55% [23.7, 29.6] | **+6.55 pp** | `$14.5 / $7.7` | 1.77 | — | 1.45 | — | — | — | — | — | 0.54 | 0.218 |
| **No Mercy 2P** | 8,400 | 15.47 | 55.32% [54.3, 56.4] | **+5.32 pp** | `$17.2 / $11.8` | 1.71 | **3.21 / 3.10** | 0.81 | 1.03 | 1.11 | 0.68 | 0.71 | 1.18 | 2.65 | 0.000 |
| **No Mercy 3P** | 840 | 18.86 | 33.69% [30.6, 37.0] | **+0.36 pp** | `$13.5 / $10.9` | 2.07 | **5.37 / 5.07** | 1.03 | 2.19 | 2.29 | 0.81 | 1.05 | 1.56 | 3.35 | 0.002 |
| **No Mercy 4P** | 3,744 | 21.18 | 25.35% [24.0, 26.8] | **+0.35 pp** | `$13.3 / $9.3` | 2.46 | **7.57 / 7.03** | 1.34 | 2.81 | 4.22 | 0.94 | 1.27 | 1.76 | 3.78 | 0.011 |
| **No Mercy 5P** | 840 | 23.45 | **18.10%** [15.6, 20.8] | **-1.90 pp** | `$13.2 / $8.3` | 2.79 | **11.04 / 10.17** | 1.49 | 3.49 | **5.55** | 1.07 | 1.61 | 1.93 | 4.36 | 0.054 |

*Independent Seat-Order Confirmation (`ablations_2p.json`, 400 mirror games/format with identical reference bots): Classic Seat-0 edge stays strongly positive across all table sizes (`+8.00 pp` 2P, `+6.42 pp` 3P, `+6.75 pp` 4P, `+9.00 pp` 5P), whereas No Mercy collapses from `+8.50 pp` (2P) to `-1.58 pp` (3P) and `-0.75 pp` (4P, with Seats 2–3 tying for #1 at `26.75%`).*

### 2B. Winning Color Shares, Completion Survival & #1 Card Regime Shift

| Format | #1 Color (Win Share) | #2 Color (Win Share) | #3 Color (Win Share) | #4 Color (Win Share) | Railroad (4-card) | Completed-Set Win Rate Range | #1 Action Card (Lift) |
| --- | --- | --- | --- | --- | ---: | ---: | --- |
| **Classic 2P** | **DarkBlue** (48.9%) | Brown (48.6%) | Utility (39.0%) | Red (32.4%) | 15.1% | 75.5% – 85.0% | `DealBreaker` (+21.89 pp) |
| **Classic 3P** | **DarkBlue** (50.6%) | Brown (44.5%) | Utility (41.0%) | Red (33.6%) | 10.7% | 62.1% – 75.4% | `DealBreaker` (+19.55 pp) |
| **Classic 4P** | **DarkBlue** (55.4%) | Utility (47.6%) | Brown (46.4%) | Red (28.5%) | 12.3% | 56.1% – 65.4% | `DealBreaker` (+19.95 pp) |
| **Classic 5P** | **DarkBlue** (56.7%) | Brown (47.0%) | Utility (40.0%) | LightBlue (28.3%) | 11.0% | 47.7% – 68.2% | `DealBreaker` (+16.90 pp) |
| **No Mercy 2P** | **DarkBlue** (50.6%) | Brown (46.2%) | Utility (44.6%) | Orange (29.2%) | 13.0% | **92.2% – 95.9%** | **`Repossession`** (+11.23 pp) |
| **No Mercy 3P** | **DarkBlue** (51.3%) | Brown (51.1%) | Utility (48.5%) | Red (25.8%) | 11.1% | **80.5% – 91.2%** | **`SuperSlyDeal`** (+13.40 pp) |
| **No Mercy 4P** | **Brown** (50.0%) | DarkBlue (49.9%) | Utility (48.2%) | Red (26.8%) | 13.4% | **79.0% – 84.6%** | **`SuperSlyDeal`** (+13.50 pp) |
| **No Mercy 5P** | **Brown** (55.8%) | DarkBlue (51.5%) | Utility (50.5%) | Green (25.2%) | 9.9% | **73.8% – 82.9%** | **`MarketCrash`** (+12.30 pp) |

**Key Scaling Dynamics:**
- **Board-Wipe Attrition (`when_completed` Survival Gap):** In Classic 4P, losers frequently finish with intact complete sets (`56%–65%` win rate per completed color). In No Mercy, mass wipes (`5.55` `MarketCrash` + `3.49` `SuperSlyDeal` + `1.49` `DealBreaker` + `1.07` `Repossession` per 5P game) strip losers' boards bare — ending a No Mercy game with *any* complete set implies a **92%–96%** (2P) or **79%–85%** (4P) win probability.
- **The Stealth-Brown Inversion in 4P–5P No Mercy:** `DarkBlue` climbs steadily in Classic (`48.9% → 56.7%`) because its `$8M` rent dominates unpunished. In 4P–5P No Mercy, `DarkBlue` becomes the table's #1 magnet for `SuperSlyDeal`/`DealBreaker`, allowing low-profile `Brown` (`$1M/card`, `$2M` rent) to overtake it (`50.0%` in 4P, **`55.8%`** in 5P).
- **Three Distinct No Mercy Card Regimes:** 2P is a 1v1 board-reset duel (**`Repossession`** #1, `+11.23 pp` field / `+15.10 pp` elite); 3P–4P favors asymmetric multi-target theft (**`SuperSlyDeal`** #1, `+13.40 / +13.50 pp`); 5P flips to full-table board clears (**`MarketCrash`** #1, `+12.30 pp`, scaling **5.0x** in frequency from `1.11/g` in 2P to `5.55/g` in 5P).
- **Superlinear Debt-Chip Scaling:** Debt chips given scale `3.21 → 5.37 → 7.57 → 11.04` per game (`3.44x` from 2P to 5P), while deck reshuffles stay 4x lower in No Mercy (`0.054/g` vs. `0.218/g` in Classic 5P) thanks to the 115-card deck and faster games (`23.45` vs. `24.81` turns).

---

## 3. 576-Weight State-Gated Linear-ES Deep Dive

`LinearPolicyBot` (`src/rl_trainer.rs`) scores every legal action via a bilinear state-gated linear model:

$$\text{score}(a \mid s) = f(a) \cdot \left(w_0 + \sum_{g=1}^{8} \text{gate}_g(s)\, w_g\right), \quad f(a) \in \mathbb{R}^{64},\quad 64 \times 9 = 576 \text{ floats } (2{,}316\text{ B `.mdl1`})$$

The 8 state gates are `my_sets` (`sets/3`), `opp_max_sets` (`max_opp_sets/3`), `bank_depth` (`min(bank/15, 1)`), `holding_jsn` (`0/1`), `debt_owed` (`chips/3`), `last_play` (`plays_left<=1`), `response_severity`, and `response_stakes`. Each ruleset was evolved from `greedy_prior` over **200 generations × 2,304 games = 460,800 self-play games** (`linear_classic_2p_best.mdl1`, `linear_no_mercy_2p_best.mdl1`).

> **Hygiene Catch on Raw `.mdl1` Weights:** Because OpenAI-ES perturbs all 576 coordinates jointly without masking ruleset-absent features, Classic's raw binary contains zero-gradient random-walk drift on No Mercy-only slots (e.g., `debt_owed` gate, `is_heist`, `tough_luck_action`). All interaction rankings below **strictly filter to ruleset-active gates and features**, paired with empirical decision-spread importance from `linear_*_importance.json`.

### 3A. Empirical Decision-Spread Feature Importance (Top 12 Active Features)

| Rank | Classic 2P Feature | Importance | Base `w_0` | No Mercy 2P Feature | Importance | Base `w_0` |
| ---: | --- | ---: | ---: | --- | ---: | ---: |
| 1 | `sets_gained` | **0.23098** | +1.4539 | **`card_keep_value`** | **0.26598** | **-1.1490** |
| 2 | `is_bank_card` | **0.19763** | +0.8529 | **`is_end_turn`** | **0.25470** | **-0.5271** |
| 3 | `banks_action_card` | **0.14514** | -0.5048 | `is_bank_card` | 0.20072 | +0.9713 |
| 4 | `is_flip_wild` | 0.11801 | +0.1286 | `sets_gained` | 0.13621 | +1.2729 |
| 5 | `card_keep_value` | 0.10894 | -0.4596 | `banks_action_card` | 0.12987 | -0.5917 |
| 6 | `is_play_property` | 0.10145 | +0.8346 | `is_flip_wild` | 0.09994 | -0.1743 |
| 7 | `set_progress_after` | 0.09241 | +0.2473 | `set_progress_after` | 0.09919 | +0.4144 |
| 8 | `expected_cash_gain` | 0.07119 | +1.2428 | `expected_cash_gain` | 0.09736 | +1.2127 |
| 9 | `payment_breaks_partial_set` | 0.04705 | -0.9050 | `is_play_property` | 0.06958 | +0.7951 |
| 10 | `is_rent` | 0.04100 | +0.8183 | `is_wild_card` | 0.05266 | +0.1779 |
| 11 | `is_end_turn` | 0.03625 | -0.0143 | `is_rent` | 0.04999 | +0.6844 |
| 12 | `is_wild_card` | 0.03166 | -0.0007 | `plays_left_after` | 0.03570 | +0.5643 |

*Structural Contrast:* Classic 2P is a pure **set-racing & banking** problem (`sets_gained` #1 at `0.231`). In No Mercy 2P, **card preservation (`card_keep_value`, `0.266`, base `-1.149` vs. `-0.460`)** and **action-tempo utilization (`is_end_turn`, `0.255`, base `-0.527` vs. `-0.014`)** leapfrog `sets_gained` (#4, `0.136`) — ending a turn with unused plays or discarding/gifting a key action card is dramatically costlier under No Mercy's debt-chip and `Tough Luck` economy.

### 3B. Strongest Learned Active `State × Action` Interaction Terms (Decoded from `.mdl1`)

| Classic 2P (`Gate × Action`) | Weight | Base `w_0` | Strategic Interpretation | No Mercy 2P (`Gate × Action`) | Weight | Base `w_0` | Strategic Interpretation |
| --- | ---: | ---: | --- | --- | ---: | ---: | --- |
| `response_stakes × is_just_say_no` | **+2.325** | -1.337 | JSN trigger threshold (`stakes > 0.58`) | `response_stakes × is_just_say_no` | **+2.340** | -1.403 | Slightly stricter JSN gate (`stakes > 0.60`) |
| `response_severity × immediate_win` | **+0.421** | +0.181 | Prioritize lethal counter-lines | `last_play × is_go_again` | **+1.381** | +0.068 | Strict last-play discipline (up from `+1.0` prior!) |
| `bank_depth × is_pay_bank` | **-0.377** | +0.639 | Diminishing marginal penalty when rich | `response_stakes × target_hand_size` | **+0.852** | -0.234 | Punish fat hands under high-stakes counterplay |
| `holding_jsn × payment_breaks_partial_set` | **+0.366** | -0.905 | Tolerates partial-set sacrifice if shielded | `response_stakes × payment_overpay` | **+0.754** | -0.901 | **Overpay cash to avoid debt chips / set loss!** |
| `opp_max_sets × target_sets_broken` | **+0.359** | +0.836 | Escalate disruption as rival nears 3 sets | `last_play × is_tax_collector` | **-0.724** | +0.716 | Play `TaxCollector` early in turn, never 3rd |
| `holding_jsn × card_keep_value` | **-0.351** | -0.460 | Protect high-value hand cards when shielded | `last_play × color_rent_max` | **-0.717** | +0.182 | Set up high-rent colors on plays 1–2, not 3 |
| `last_play × is_flip_wild` | **+0.335** | +0.129 | Free defensive wild-flip at end of turn | `holding_jsn × card_keep_value` | **-0.710** | -1.149 | **Total `-1.859`:** fiercely guard bombs w/ JSN |
| `my_sets × is_sly_deal` | **-0.320** | +0.842 | Less need for single steals near 3 sets | `opp_max_sets × is_go_again` | **+0.697** | +0.068 | Deploy `GoAgain` bursts to close out vs. leader |
| `opp_max_sets × is_just_say_no` | **-0.314** | -1.337 | Save JSN vs. imminent `DealBreaker` | `last_play × bank_safety_ratio` | **+0.687** | +0.138 | End turn above rent/debt safety threshold |
| `holding_jsn × is_rent` | **+0.284** | +0.818 | Push rent tempo aggressively with JSN backup | `opp_max_sets × is_pick_market_crash` | **+0.674** | -0.029 | Target rival's near-complete sets in crash |
| `bank_depth × card_bank_value` | **+0.297** | +0.099 | Bank large denominations into Classic fortress | `debt_owed × payment_breaks_complete_set` | **-0.609** | -1.361 | **Total `-1.970`:** never shatter sets while in debt |
| `opp_max_sets × expected_cash_gain` | **+0.275** | +1.243 | Drain rival's bank when they threaten win | `opp_max_sets × tough_luck_action` | **-0.581** | +0.484 | **Independently matches CFR+ late shift to Property!** |

### 3C. Largest Cross-Ruleset Divergences (`No Mercy − Classic`) on Shared Active Terms

1. **`bank_depth × is_discard` (`+0.605` NM vs. `-0.238` CL, $\Delta = +0.843$):** Rich No Mercy banks stop banking excess bills and prefer shedding dead cards at the 7-card cap (avoiding `UnfairTrade`/`Heist` bloat).
2. **`response_stakes × payment_overpay` (`+0.754` NM vs. `-0.003` CL, $\Delta = +0.757$):** In Classic, overpaying a `$5M` bill on a `$2M` rent is pure waste; in No Mercy, paying `$5M` to dodge a Debt Chip or avoid liquidating a property is strongly rewarded.
3. **`last_play × bank_safety_ratio` (`+0.687` NM vs. `-0.052` CL, $\Delta = +0.738$) & `my_sets × bank_safety_ratio` (`-0.607` NM vs. `+0.005` CL):** No Mercy wants a *minimum* safety floor on play 3 (`$3M–$6M`), then *stops* valuing extra bank once ahead on sets!
4. **`response_stakes × banks_action_card` (`-0.502` NM vs. `+0.117` CL, $\Delta = -0.619$) & `holding_jsn × is_rent` (`-0.333` NM vs. `+0.284` CL, $\Delta = -0.617$):** Holding JSN in Classic invites aggressive rent tempo; in No Mercy it shifts toward protective setup and bomb conservation.
5. **Cross-Method Convergence (`Linear-ES` $\leftrightarrow$ `CFR+`):** In No Mercy `Tough Luck`, Linear-ES evolved base weights `tough_luck_action = +0.484`, `tough_luck_property = -0.502`, `tough_luck_money = -0.389` **plus** the late-game interaction `opp_max_sets × tough_luck_action = -0.581` — independently rediscovering the exact late-game shift from Action (`76.9%`) toward Property (`23.1% → 43.2%`) proved by exact CFR+ Nash computation (`cfr_equilibria.json`)!

---

## 4. Compute & Speed Pareto Frontier

To place every architecture on one apples-to-apples scale without distorting raw tournament ratings, we compute a **Unified Pooled 2P Bradley-Terry MLE Elo** combining all pairwise games across `champ_*_2p.json` (8,400g), `final_showdown_*_2p.json` (3,360g), and `az_distill_eval_*_2p.json` (1,680g) — **13,440 games per ruleset** (aliasing identical binaries `apex_v1 == apex_48`, `apex_rl_v1 == apex_rl_48`, `ppo_v1 == ppo_pfsp`) — anchored to `greedy = +0.0 Elo`.

### 4A. Unified 2P Compute-vs-Strength Pareto Table (Classic & No Mercy)

| Bot | Architecture & Params / Search | Training Compute (per 2P ruleset) | Decision Latency | Classic 2P Pooled Elo ($\Delta$ vs. Greedy) | No Mercy 2P Pooled Elo ($\Delta$ vs. Greedy) | Raw Elite Showdown / Distill Eval WR | Pareto Status |
| --- | --- | --- | ---: | ---: | ---: | --- | --- |
| `greedy` | 1-ply hand-tuned heuristic | 0 | `<0.01 ms` | 1374.9 (+0.0) | 1403.2 (+0.0) | 33.8% / 38.4% *(Champ)* | Baseline |
| `linear_es` | 576-float gated linear (`2.3 KB`) | 460.8k ES games (`26–34 s`) | `~0.01 ms` | 1461.5 (+86.7) | 1475.2 (+72.1) | 46.3% / 49.0% *(Champ)* | Interpretability |
| `evolved_genome` | 24-param 1-ply ES evaluator | 140 ES gens, 215k g (`50–54 s`) | `~0.01 ms` | **1481.0 (+106.2)** | **1512.8 (+109.6)** | 49.3% / 54.6% *(Champ)* | **Pareto (`0.01 ms`)** |
| `az_distilled` | MLP `h=192` (`247 KB`), pure BC | 800 teacher g (`~6.5 s` total!) | `~0.05 ms` | 1467.3 (+92.5) | 1477.4 (+74.2) | 39.2% / 40.0% *(Distill)* | Warm-start seed |
| `ppo_v1` (`ppo_pfsp`) | MLP `h=128` (`165 KB`), PPO+PFSP | 360 iters, 6.2–6.5M steps (~74 s) | `~0.04 ms` | 1516.8 (+141.9) | 1535.5 (+132.4) | 44.8% / 44.4% *(Showdown)* | Dominated by v2 |
| `az_distill_ppo` | MLP `h=192` (`247 KB`), BC → PPO | 800g BC + 140 iters, 3.5M steps (**~43 s**) | `~0.05 ms` | 1525.5 (+150.7) | 1547.9 (+144.7) | 48.8% / 51.7% *(Distill)* | **Best train-compute ROI** |
| **`ppo_v2`** | MLP `h=192` (`247 KB`), PPO+GM/Beam PFSP | 600–650 iters, 12.3–13.3M steps (~310 s) | **`~0.05 ms`** | **1541.8 (+166.9)** | **1570.2 (+167.0)** | 48.9% / **53.2% (#2 tie!)** | **Pareto (`0.05 ms`, 300x faster!)** |
| `turn_beam_4` | 1-turn beam search (width 4) | 0 | `~0.10 ms` | 1497.0 (+122.1) | 1498.4 (+95.3) | 51.7% / 52.5% *(Champ)* | Dominated by `ppo_v2` |
| **`grandmaster`** | Exact 3-play turn planner + belief | 0 | **`~0.40 ms`** | **1549.9 (+175.0)** | 1516.2 (+113.0) | 50.5% / 45.6% *(Showdown)* | **Pareto in Classic only** |
| `alphadeal_48` | 48-sim IS-MCTS + GM heuristic | 0 | `~15 ms` | 1547.7 (+172.9) | 1549.8 (+146.7) | 50.5% / 50.5% *(Showdown)* | Dominated by `apex_*` |
| `apex_48` (`apex_v1`) | 48-sim Bayesian IS-MCTS + baseline profile | 0 | `~15 ms` | 1554.9 (+180.0) | 1545.2 (+142.1) | 50.6% / 51.1% *(Showdown)* | Strong search base |
| `apex_v2_rl_v2` | 48-sim IS-MCTS + evolved profile + `ppo_v2` | Apex-ES + PPO v2 | `~15 ms` | 1556.3 (+181.4) | 1559.3 (+156.1) | 51.3% / 51.4% *(Showdown)* | #2 Classic / #3 NM Showdown |
| **`apex_az_48`** | 48-sim IS-MCTS + `az_distill_ppo` + LinES | 43 s distill-PPO + LinES | **`~15 ms`** | **1560.5 (+185.7)** | **1567.9 (+164.8)** | **54.6% (#1) / 55.0% (#2)** *(Distill)* | **Pareto (`15 ms` fast-train)** |
| **`apex_v2_48`** | 48-sim IS-MCTS + evolved `ApexProfile` | 20 gens Apex-ES | **`~15 ms`** | **1563.5 (+188.7)** | 1553.5 (+150.3) | **52.5% (#1)** / 50.5% *(Showdown)* | **#1 Classic 2P Overall** |
| **`apex_rl_48`** (`apex_rl_v1`) | 48-sim IS-MCTS + `ppo_v1` + Linear-ES | PPO v1 + Linear-ES | **`~15 ms`** | 1555.9 (+181.1) | **1575.2 (+172.0)** | 51.0% / **53.3% (#1)** *(Showdown)* | **#1 No Mercy 2P Overall** |

**Key Pareto Frontier Findings:**
1. **`ppo_v2` Shatters the Search Barrier in No Mercy 2P (`0.05 ms` vs. `15 ms`):** In `final_showdown_nomercy_2p.json`, pure zero-search `ppo_v2` scored **447/840 (53.21%, 1519.6 Elo)** — just **1 single win** behind #1 `apex_rl_v1` (448/840, 53.33%, 1520.3 Elo) at **~300x lower latency**, beating `apex_v2_48` (`53.3%` H2H), `apex_v1` (`51.7%`), `apex_rl_v1` (`50.8%`), `grandmaster` (`56.7%`, `+46.5 Elo`), and `ppo_v1` (`60.0%`, `+53.8 Elo`).
2. **AlphaZero Distillation Delivers 7.5x–9x Training Speedup (`~43 s` vs. `~310 s`):** Distilling 800 teacher games (`45,356` Classic / `46,298` No Mercy states, `70.4%` / `65.4%` val top-1 accuracy in `6.3–6.7 s`) followed by just 140 PPO iterations (`36.9 s`) produces `az_distill_ppo`, which beats `grandmaster` **63.7% H2H** and `apex_48` **57.5% H2H** in `az_distill_eval_no_mercy_2p.json`, and lifts `apex_az_48` to **#1 in `az_distill_eval_classic_2p` (54.58%)**.
3. **Why `grandmaster` (`0.4 ms`) Holds Its Own in Classic (`+175.0` 2P, #1 in 4P at `66.49%`) Yet Collapses in No Mercy (`+113.0` 2P, `#10` Pooled):** Exact 1-turn combo planning captures almost all of Classic's tactical depth (`13.6 Elo` behind #1), whereas No Mercy's multi-turn counter-swings (`Repossession`, `SuperSlyDeal`, debt-chip cascades) require either implicit multi-turn value functions (`ppo_v2`) or multi-turn rollouts (`apex_*`).
4. **4P & 5P Dominance of Search (`champ_*_4p`, `champ_3p_5p_*`):** As opponent count grows, search advantage expands dramatically — `apex_ppo_48` reaches **68.92% / +285.1 Elo over `greedy`** in No Mercy 4P, and `apex_48` hits **70.83% / +344.8 Elo over `greedy`** in No Mercy 5P (`1642.1` vs. `1297.4`).

### 4B. Controlled A/B Micro-Studies & CFR+ Verification Summary

- **Public-Memory Belief v2 (`ab_belief_v2_nomercy_2p/4p.json`, 60 pairs each):** `apex_belief_v2` vs. `apex_v1` scored **62–58 (51.67%)** in No Mercy 2P and **58–62 (48.33%)** in No Mercy 4P (both within 95% CI `[39.6%, 60.4%]`, neutral effect size).
- **CFR Micro-Policy Overlay on `GrandmasterBot` (`cfr_vs_gm_nomercy_2p.json`, 40 pairs):** `cfr_grandmaster` tied `grandmaster` **40–40 (50.00%)** in No Mercy 2P.
- **Exact CFR+ Nash Equilibria (`cfr_equilibria.json`, 20,000 iters, max exploitability `4.89e-5`):**
  - *Subgame 1 (JSN Stack & Baiting):* Bait-first is **100%** dominant in both editions. Classic Defender (`3` JSNs) stops bait `2.2%` (1 JSN) / `100%` (2 JSNs), and a 0-JSN Attacker mixes `27.7%` fire-bomb / `72.3%` hold if baited; No Mercy Defender (`5` JSNs) lets bait through **`0.0%` even with 2 JSNs** to preserve counter-JSN wars (`96.9%` follow-up by 0-JSN Attacker).
  - *Subgame 2 (`Tough Luck` Nash):* Calling Money is strictly `0.0%` dominated. Attacker optimal Action/Property call shifts monotonically across game phases: **Early `76.9% / 23.1%`** (EV `4.21`, `1.16` cards stolen) $\rightarrow$ **Mid `60.9% / 39.1%`** (EV `7.03`) $\rightarrow$ **Late `56.8% / 43.2%`** (EV `9.91`, `1.17` cards stolen).
  - *Subgame 3 (No Mercy Debt-Chip Convexity):* Debtor total EV cost is superlinear: **1 chip = `14.63`** (`7.50` tempo + `7.13` gift) $\rightarrow$ **2 chips = `38.55` (`2.63x`)** $\rightarrow$ **3 chips = `69.91` (`4.78x`)**. Poison-rich debtors accept chips 1–2 (`0%` JSN) and MUST JSN chip #3 (`100%`); borderline debtors gift a spare JSN (`100%` `shield_as_poison`) over any Property (`0%`) or Live Action (`0%`).
- **Statistically Significant Single-Factor Ablations (`ablations_2p.json` / `ablations_4p.json`, $p < 0.05$):**
  - Classic 2P `bank_cap = $4M`: **`-3.75%*`** (`[-6.61, -0.89]`); `$8M`: **`-2.25%*`** (`[-4.37, -0.13]`).
  - Classic 2P `stealth_ambush = 22`: **`-3.25%*`** (`[-5.22, -1.28]`); No Mercy 2P `stealth_ambush = 22`: **`-2.00%*`** (`[-3.82, -0.18]`).
  - Classic 2P `jsn_conservation = 0.80`: **`-3.00%*`** (`[-4.65, -1.35]`); No Mercy 2P `jsn_conservation = 0.65`: **`+1.75%*`** (`[+0.30, +3.20]`).
  - No Mercy 4P `debt_chip_aggression = 18`: **`-2.50%*`** (`[-4.70, -0.30]`); `= 30`: **`-3.12%*`** (`[-5.48, -0.77]`).

---

## 5. Exact Evolved `ApexProfile` Parameter Diffs (Classic 2P & No Mercy 2P)

`ApexProfile` (`src/apex.rs`, 20 continuous evaluator weights + 4 search hyperparameters) was co-evolved for 20 antithetic OpenAI-ES generations (`pop=16`, `32` games/eval, `seed=20261225`, planner-only `sims=0` against `apex_base_0`, `grandmaster`, `turn_beam_4`, and `ppo_pfsp`) to produce `checkpoints/apex_profile_classic_2p.json` and `checkpoints/apex_profile_no_mercy_2p.json`.

### 5A. Complete 24-Parameter Baseline vs. Evolved Diff Table

| Parameter | Classic 2P Base | Classic 2P Evolved | Classic $\Delta$ (% $\Delta$) | No Mercy 2P Base | No Mercy 2P Evolved | No Mercy $\Delta$ (% $\Delta$) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `bank_limit_0` (`$M`) | 4.000 | **4.653** | +0.653 (+16.3%) | 3.000 | **2.167** | **-0.833 (-27.8%)** |
| `bank_slope_0` (`pts/$M`) | 1.700 | 1.717 | +0.017 (+1.0%) | 1.700 | 1.662 | -0.038 (-2.2%) |
| `bank_limit_1` (`$M`) | 14.000 | 13.481 | -0.519 (-3.7%) | 6.000 | **7.232** | **+1.232 (+20.5%)** |
| `bank_slope_1` (`pts/$M`) | 1.200 | 1.193 | -0.007 (-0.6%) | 1.100 | **0.895** | **-0.205 (-18.6%)** |
| `bank_limit_2` (`$M`) | 26.000 | 25.831 | -0.169 (-0.6%) | 9.000 | **10.057** | **+1.057 (+11.7%)** |
| `bank_slope_2` (`pts/$M`) | 0.550 | **0.672** | **+0.122 (+22.2%)** | 0.450 | 0.462 | +0.012 (+2.7%) |
| `bank_tail` (`pts/$M`) | 0.150 | **0.169** | +0.019 (+12.6%) | 0.050 | **0.016** | **-0.034 (-68.5%)** |
| `jsn_hold` | 8.000 | 8.387 | +0.387 (+4.8%) | 11.000 | **8.649** | **-2.351 (-21.4%)** |
| `jsn_reserve` | 0.000 | **0.479** | +0.479 (—) | 5.000 | **4.274** | -0.726 (-14.5%) |
| `debt_held` | 0.000 *(masked)* | 0.000 | — | 13.000 | **10.801** | **-2.199 (-16.9%)** |
| `debt_held_leader` | 0.000 *(masked)* | 0.000 | — | 13.000 | **13.828** | +0.828 (+6.4%) |
| `debt_owed` | 0.000 *(masked)* | 0.000 | — | 13.000 | 12.888 | -0.112 (-0.9%) |
| `second_set_exposure` | 1.000 | 0.972 | -0.028 (-2.8%) | 1.000 | **1.067** | +0.067 (+6.7%) |
| `duo_bonus` | 4.000 | 4.035 | +0.035 (+0.9%) | 4.000 | **3.236** | **-0.764 (-19.1%)** |
| `leader_focus` | 0.720 *(masked)* | 0.720 | — | 0.720 *(masked)* | 0.720 | — |
| `second_set_bonus` | 18.000 | **16.151** | **-1.849 (-10.3%)** | 18.000 | **19.258** | +1.258 (+7.0%) |
| `burst_bonus` | 20.000 | 20.035 | +0.035 (+0.2%) | 20.000 | **23.312** | **+3.312 (+16.6%)** |
| `opp_table_weight` | 0.850 | **0.897** | +0.047 (+5.6%) | 0.850 | 0.814 | -0.036 (-4.3%) |
| `opp_two_sets_alarm` | 14.000 | 14.077 | +0.077 (+0.6%) | 14.000 | **11.728** | **-2.272 (-16.2%)** |
| `hand_value_scale` | 1.000 | 0.993 | -0.007 (-0.7%) | 1.000 | **1.130** | **+0.130 (+13.0%)** |
| *Search:* `rollout_turns` / `trust_planner` | `3` / `true` | `3` / `true` | unchanged | `4` / `false` | `4` / `false` | unchanged |
| *Search:* `override_margin` / `override_z` | `0.030` / `1.5` | `0.030` / `1.5` | unchanged | `0.012` / `0.5` | `0.012` / `0.5` | unchanged |
| **Planner-Only Val WR (`sims=0`)** | **53.75%** | **54.69%** | **+0.94 pp** | **48.13%** | **51.25%** | **+3.13 pp** |
| **Heldout WR (`apex_base_0 / GM / beam / ppo`)** | `50.0 / 48.8 / 52.5 / 46.3` | **`52.5 / 51.3 / 57.5 / 48.8`** | **+3.1 pp mean** | `50.0 / 52.5 / 55.0 / 53.8` | **`56.3 / 51.3 / 55.0 / 52.5`** | **+6.3 pp vs base** |

### 5B. Resulting Concave `BankCurve::points(v)` Valuation Shift (`$2M` – `$30M`)

| Bank Size | Classic Base | Classic Evolved | Classic Shift | No Mercy Base | No Mercy Evolved | No Mercy Shift |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `$2M` | 3.40 | 3.43 | +0.03 | 3.40 | 3.32 | -0.08 |
| `$4M` | 6.80 | 6.87 | +0.07 | 6.20 | **5.24** | **-0.96** |
| `$6M` | 9.20 | 9.60 | +0.40 | 8.40 | **7.03** | **-1.37** |
| `$8M` | 11.60 | 11.98 | +0.38 | 9.30 | **8.49** | **-0.81** |
| `$10M` | 14.00 | 14.37 | +0.37 | 9.80 | 9.42 | -0.38 |
| `$14M` | 18.80 | 18.87 | +0.07 | 10.00 | 9.50 | -0.50 |
| `$18M` | 21.00 | 21.56 | +0.56 | 10.20 | 9.57 | -0.63 |
| `$26M` | 25.40 | **26.85** | **+1.45** | 10.60 | **9.69** | **-0.91** |
| `$30M` | 26.00 | **27.52** | **+1.52** | 10.80 | **9.76** | **-1.04** |

**Why Evolved `ApexProfile` Swept Classic 2P Yet Plateaued Under 48-Sim Search in No Mercy 2P:**
1. **Classic 2P (`apex_v2_48` = #1 Overall, `1563.5` Pooled Elo / `52.50%` Elite Showdown):** Evolution reinforced Classic's cash-fortress economics (`bank_slope_2 +22.2%`, `bank_tail +12.6%`, `+1.45 pts` at `$26M`), added a tiny `jsn_reserve` (`0.0 → 0.48`), raised `opp_table_weight` (`+5.6%`), and trimmed `second_set_bonus` (`-10.3%`) to prevent over-exposing a fragile 2nd set to `DealBreaker`. Because Classic's `trust_planner = true` relies heavily on the planner's leaf evaluator, every single one of those planner-evolved refinements transferred directly to 48-sim `apex_v2_48` (`+11.6 Elo` over `apex_v1`).
2. **No Mercy 2P (`apex_v2_48` = `50.48%` vs. `apex_v1` `51.07%`, `apex_rl_v1` `53.33%`):** Planner-only evolution sharply deflated mid/tail bank utility (`-1.37 pts` at `$6M`, `bank_tail -68.5%`) and aggressively boosted hand/burst heuristics (`burst_bonus +16.6%`, `hand_value_scale +13.0%`) while cutting `jsn_hold` (`-21.4%`) and `debt_held` (`-16.9%`). That yielded a large **+6.25 pp** planner-only gain (`56.25%` vs. `apex_base_0`), but under 48-sim 4-turn IS-MCTS rollouts (`trust_planner = false`), the tree search *already* evaluates multi-turn burst wins and hand utility explicitly — causing the inflated `burst_bonus` + `hand_value_scale` leaf terms to slightly double-count compared to `apex_rl_v1`'s neural policy prior. Future No Mercy `ApexProfile` evolution should tune directly *with* rollouts active (`sims >= 16`) rather than `sims = 0`.
