# Monopoly Deal Mastery: Classic ("With Mercy") vs. No Mercy (G3071)

*Post-rule-fix empirical strategy guide and AI benchmark across all six formats (**Classic 2P / 3P / 4P** and **No Mercy 2P / 3P / 4P**), verified against an independent rules referee (`1,040` full games / `~170,000` steps, `0` violations, `135/135` unit & rules tests passing), multi-lineage hill climbing (`~15M+` paired games), `--rollouts 48` IS-MCTS confirmations, and **DealSuphx** deep RL (asymmetric omniscient-critic PPO + hidden-hand belief network).*

---

## 1. Quick-Reference Cheat Sheet: What Changes by Ruleset & Table Size

| Dimension | Classic 2P | Classic 3P | Classic 4P | No Mercy 2P | No Mercy 3P | No Mercy 4P |
| --- | --- | --- | --- | --- | --- | --- |
| **Play Down vs. Wait/Hold** | **Lay down wins** (`play +1.87%`, `wait -2.20%`) | **Waiting wins** (`wait +1.83%`, `play -2.19%`) | **Waiting wins** (`wait +1.82%`, `play -2.35%`) | **Too close to call** (`play +1.03%`, `wait -0.53%`) | **Mild wait / even** (`wait +0.94%`, `play -1.17%`) | **Laying down holds** (`wait -1.50%`, `play -0.90%`) |
| **48-Rollout IS-MCTS Check** | Lay down (`+4.75%` / `-1.50%`) | Wait (`+2.83%` / `-4.50%`) | Wait (`+1.88%` / `-1.88%`) | Tie (`-0.75%` / `-2.00%`) | Lay down loses (`-3.33%`) | Wait loses (`-1.75%` / `0.00%`) |
| **Champion Avg Hand / Turns** | `3.67` cards / `15.5` turns | `5.91` cards / `24.2` turns | `5.86` cards / `30.2` turns | `3.44` cards / `16.3` turns | `3.67` cards / `22.0` turns | `3.69` cards / `20.2` turns |
| **First-Player Win Rate (vs Fair)** | **57.1%** (`+7.1`) | **38.0%** (`+4.7`) | **29.2%** (`+4.2`) | **52.5%** (`+2.5`) | **34.6%** (`+1.3`) | **26.8%** (`+1.8`) |
| **First to 2 Sets Wins Game** | **79.5%** | **60.5%** | **48.9%** | **70.0%** | **52.4%** | **38.3%** |
| **Winner's Avg Bank** | **$14.7M** | **$13.6M** | **$15.8M** | **$18.4M** | **$18.0M** | **$17.1M** |
| **Comeback WR When Behind (`0–1 vs 2`)** | **21.6%** (`1v2`: `35.1%`) | **18.9%** (`1v2`: `36.9%`) | **17.0%** (`1v2`: `35.2%`) | **30.8%** (`1v2`: `53.0%`) | **22.8%** (`1v2`: `41.8%`) | **21.2%** (`1v2`: `39.2%`) |
| **#1 Opening Card (True Swap-In)** | `DealBreaker` (`+21.7%`) | `DealBreaker` (`+11.6%`) | `DealBreaker` (`+7.2%`) | `JustSayNo` (`+8.0%`) | `ToughLuck` (`+3.4%`) | `ToughLuck` (`+6.4%`) |
| **#2–#3 Opening Cards** | `JSN` (`+11.3%`), `DebtCollector` (`+8.1%`) | `Green/DB Wild` (`+3.4%`), `PassGo` (`+3.3%`) | `Birthday` (`+4.2%`), `PassGo` (`+3.4%`) | `ToughLuck` (`+7.4%`), `GoAgain` (`+4.9%`) | `GoAgain` (`+3.1%`), `JSN` (`+3.0%`) | `SuperSlyDeal` (`+5.3%`), `MarketCrash` (`+4.9%`) |
| **Champion Lift vs Untuned** | **+5.84 ± 0.72%** | **+6.86 ± 0.90%** | **+7.65 ± 0.84%** | **+9.96 ± 0.85%** | **+7.04 ± 0.96%** | **+6.09 ± 0.89%** |

All gains are paired-deal win-rate points with 95% confidence intervals (`± 1.96 × SE`). Card power is measured by **swapping** one copy into the opening hand (constant hand size, never adding an extra card).

---

## 2. The Unified Theory of Play Down vs. Wait & Hold (Causal Deck Ablations)

To settle the biggest debate in Monopoly Deal — *should you slam properties onto the table or hold cards in hand and ambush?* — we separately hill-climbed both `play_down` and `wait_ambush` lineages to equal strength in every format, then ran **paired invasion tests** (`1 waiter among players` and `1 player among waiters`) on the full deck and with specific card families removed.

| Deck Ablation | Classic 2P (`wait` / `play`) | Classic 3P (`wait` / `play`) | Classic 4P (`wait` / `play`) | No Mercy 2P (`wait` / `play`) | No Mercy 3P (`wait` / `play`) | No Mercy 4P (`wait` / `play`) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Full deck** | `-2.20` / **`+1.87`** | **`+1.83`** / `-2.19` | **`+1.82`** / `-2.35` | `-0.53` / `+1.03` | `+0.94` / `-1.17` | `-1.50` / `-0.90` |
| **No Deal Breaker** | `-5.40` / `+4.27` | `-0.92` / `-0.44` | `-0.07` / `+0.35` | `-0.20` / `+0.53` | `+1.97` / `-1.67` | `-1.40` / `+0.20` |
| **No steals at all** | `-6.90` / **`+6.93`** | `-3.81` / **`+2.11`** | `-0.53` / **`+2.27`** | `-1.70` / **`+2.67`** | `+0.14` / `+0.31` | `-5.08` / **`+5.90`** |
| **No rent cards** | `+0.63` / `+0.27` | **`+2.31`** / `-5.11` | `+0.72` / **`-2.45`** | `-0.47` / `+1.23` | **`+2.92`** / `-3.00` | `-0.33` / **`-2.77`** |
| **No draw cards** (`Pass Go` / `Go Go Go` / `Go Again`) | `-11.17` / **`+10.13`** | `-6.08` / **`+4.03`** | `-3.17` / **`+1.80`** | `-1.43` / `+1.73` | `-0.83` / `+0.22` | `-2.85` / `-0.65` |
| **No `Tough Luck`** (No Mercy only) | — | — | — | `+0.23` / `+0.10` | **`+2.03`** / **`-2.72`** | **`+1.50`** / **`-2.38`** |

### Why the Optimal Style Flips
1. **Steal cards create the incentive to wait, and `Pass Go` powers it.** In Classic 3P and 4P, waiting wins cleanly (`+1.83% / -2.19%` in 3P; `+1.82% / -2.35%` in 4P; confirmed with 48 IS-MCTS rollouts). Strip out steals (`Sly Deal`, `Forced Deal`, `Deal Breaker`) or `Pass Go`, and both 3P and 4P Classic **flip back to laying down**.
2. **Rent is NOT why you wait — rent actually pushes you to play down.** Removing rent cards strengthens waiting in Classic 3P (`play -5.11%`), Classic 4P (`play -2.45%`), No Mercy 3P (`wait +2.92% / play -3.00%`), and No Mercy 4P (`play -2.77%`).
3. **`Tough Luck` is the exact brake that stops No Mercy 3P/4P from becoming a holding game.** On the full deck, No Mercy 4P rewards laying loose properties down while hiding your 2nd set (`second_set_exposure: 2.025`, `hold_property: 0.67`) and holding action cards (`wait_ambush` loses `-1.50 ± 1.22%` into `play_down`, and `-2.50 ± 1.70%` in the gauntlet). **Remove `Tough Luck` from No Mercy 3P or 4P and both immediately flip to waiting wins** (`+2.03% / -2.72%` in 3P; `+1.50% / -2.38%` in 4P)!
4. **Classic 2P is a pure tempo race.** With only one opponent, laying down beats waiting (`+1.87%` / `-2.20%`; `+4.75%` at 48 rollouts), first-player advantage is a massive **57.1%**, and `hold_properties` loses **-10.00 ± 1.36%**.

---

## 3. Seven Empirical Rules of Thumb (and Myths Overturned)

### 1. Build a Real Bank in BOTH Editions — the "$4M No Mercy Bank Cap" Myth is Dead
Earlier pre-rule-fix tests suggested capping your No Mercy 2P bank at `$4M` to dodge `Unfair Trade` and `Tax Collector`. **On the corrected rules, that loses badly everywhere:**
- Capping bank at **`$4M`** loses **`-7.37 ± 1.11%`** (Classic 2P), **`-5.90 ± 1.33%`** (No Mercy 2P), **`-4.93 ± 1.36%`** (No Mercy 3P), **`-2.10 ± 1.07%`** (Classic 4P), and **`-1.50 ± 1.02%`** (Classic 3P).
- Capping bank at **`$10M`** still loses **`-3.30%`** (Classic 2P), **`-3.40%`** (No Mercy 2P), and **`-2.73%`** (No Mercy 3P).
- **Winners actually finish with LARGER banks in No Mercy (`$17.1M–$18.4M`) than in Classic (`$13.6M–$15.8M`)** because avoiding **Debt Chips** (`$10M` `Yoink!`, `Shack + Double Rent`) matters far more than fearing `Unfair Trade`.
- **Bank first beats properties first:** Forcing `bank_first` / `opening_bank_first` is positive in Classic 2P (`+0.93%`), Classic 3P (`+0.57%`), Classic 4P (`+0.50%`), No Mercy 2P (`+0.70%`), and No Mercy 4P (`+1.00%`), while `property_first` loses across all six formats (up to **`-11.03 ± 1.27%`** in Classic 3P and **`-6.50 ± 1.22%`** in Classic 4P).

### 2. Don't Hoard `Just Say No` Strictly for Bombs
Forcing `jsn_only_bombs` (saving JSN exclusively for Deal Breaker / board-wipes) loses in every single format:
- **Classic:** `-3.57 ± 0.95%` (2P), `-0.73 ± 0.79%` (3P), `-1.30 ± 0.72%` (4P).
- **No Mercy:** **`-6.10 ± 1.07%`** (2P), **`-3.33 ± 1.02%`** (3P), **`-4.33 ± 0.90%`** (4P).
- **What the champions actually JSN in No Mercy:**
  - **2P:** `DealBreaker` **99%**, `SuperSlyDeal` **84%**, **`ToughLuck` 66% (75% in the opening!)**, `WildRent` **26% (51% when behind)**, `DualRent` **16% (28% behind)**, `ForcedDebt` **1% overall — jumping to 23% when behind**.
  - **4P:** `SuperSlyDeal` **41% (46% behind)**, `MarketCrash` **20% (35% behind)**, `WildRent` **18% (23% behind)**, `Heist` **0%**, `ForcedDebt` **0%**.
- **Rule interaction to abuse:** Using JSN on your own turn costs one of your 3 plays — so an attacker on their **3rd play** cannot counter your JSN (though a 3rd player at a 3P/4P table still can).

### 3. `Tough Luck` Should Call **ACTION** Almost 100% of the Time
- Champions call **Action 97% (2P), 97% (3P), and 100% (4P)** of the time (only switching to Property 3–12% of the time late when ahead and closing).
- Forcing `tough_luck_property` loses **`-7.30 ± 1.36%`** (2P), **`-4.53 ± 1.35%`** (3P), and **`-5.03 ± 1.00%`** (4P).
- Forcing `tough_luck_money` is catastrophic: **`-11.10 ± 1.37%`** (2P), **`-10.10 ± 1.29%`** (3P), and **`-5.73 ± 0.99%`** (4P).
- Why: Action steals every `Just Say No` shield *plus* `Deal Breaker`, `Super Sly Deal`, `Repossession`, `Go Again`, and `Double Rent`.

### 4. Know Which Action Cards Are Disguised Cash (Empirical Bank Rates)
Never blindly follow `never_bank_actions` (loses `-3.10%` Classic 2P, `-3.43%` Classic 3P, `-2.23%` Classic 4P, `-1.97%` No Mercy 2P):

| Format | Bank Almost Always Early | Bank Situationally | Almost Never Bank (`0–1%`) |
| --- | --- | --- | --- |
| **Classic 2P / 4P** | **`Hotel` (`$4M`):** banked **87% / 93%** (97–99% opening)<br>**`House` (`$3M`):** banked **88–93% opening** (drops to **3–5%** once ahead with a set) | **`DoubleTheRent`:** 27–29%<br>**`DualRent`:** 19–25% in 2P, only **4–5%** in 4P | `PassGo`, `DealBreaker`, `SlyDeal`, `JustSayNo`, `DebtCollector`, `Birthday` |
| **No Mercy 2P / 4P** | **`TaxCollector` (`$5M`):** banked **82–83% opening** (35–43% overall)<br>**`UnfairTrade` (`$4M`):** banked **67% (2P) / 48% (4P) opening** | **`DualRent` / `DualDoubleRent`:** 19–30% in 2P (34–43% when behind), only **7–8%** in 4P | `JustSayNo`, `ToughLuck`, `GoAgain`, `PassGoGoGo`, `SuperSlyDeal`, `MarketCrash`, `Repossession`, `DealBreaker`, `Yoink`, `Shack` |

### 5. Target Selection in 3P/4P: Never Blindly Tunnel the Leader
Forcing `focus_leader` (aiming every attack at the leader) loses in **every** multiplayer format:
- **Classic 3P:** `-3.00 ± 1.04%` | **Classic 4P:** `-3.57 ± 1.14%`
- **No Mercy 3P:** `-3.27 ± 1.24%` | **No Mercy 4P:** `-1.80 ± 1.07%`
- Even while behind, `salvage_attack_leader` loses `-0.40 ± 0.31%` in Classic 4P. Spending your plays to police a leader often just hands the game to the third player ("kingmaking"). Hit the target that maximizes *your* win path, and only spend plays to stop a leader who threatens to win before your next turn.

### 6. Color Priority & How Games Actually Finish
- **The 2-Card Trinity dominates every format:** **Dark Blue** (`48–58%` of winners), **Brown** (`43–48%`), and **Utility** (`40–48%`) appear roughly **2× more often** in winning boards than 3-card colors (`19–27%`), while **Railroad** (4 cards) is dead last (`7.1–16.2%`).
- **Don't tunnel 2-card sets blindly (`duos_first`):** Forcing 2-card sets first loses `-4.33%` in Classic 3P and `-3.97%` in Classic 4P when it ignores hand synergy and rent.
- **Wildcards:** `hold_wilds` loses `-3.27%` (Classic 2P), `-7.47%` (No Mercy 2P), `-2.70%` (No Mercy 3P), and `-1.70%` (No Mercy 4P). Remember **free wildcard flips** win **14.4%** of Classic 2P games, **18.3%** of No Mercy 2P games, and **25.8%** of No Mercy 4P games — and in No Mercy 4P, **10.6% of all games end from receiving a property in a rent payment!**

### 7. First-Player Advantage Collapses in No Mercy
Going first is a major edge in **Classic** (`57.1%` in 2P, `38.0%` in 3P, `29.2%` in 4P), but shrinks to almost noise in **No Mercy** (`52.5%` in 2P, `34.6%` in 3P, `26.8%` in 4P) because putting early sets down absorbs `Super Sly Deal`, `Market Crash`, `Repossession`, and `Tough Luck`.

---

## 4. How to Salvage a Likely-to-Lose Game (`0–1` Sets vs. a `2`-Set Leader)

Being down against a 2-set leader is far more recoverable than most players think — especially in **No Mercy**, where the first player to reach 2 sets loses **30% of the time in 2P, 48% in 3P, and 62% in 4P**!

### Exact Comeback Win Rates When First Falling Behind (`6,000` Deals/Format)

| Behind Condition | Classic 2P | Classic 3P | Classic 4P | No Mercy 2P | No Mercy 3P | No Mercy 4P |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **All behind (`0–1 vs 2`)** | **21.6%** | **18.9%** | **17.0%** | **30.8%** | **22.8%** | **21.2%** |
| Down `0 vs 2` / Down `1 vs 2` | `14.4%` / **`35.1%`** | `15.6%` / **`36.9%`** | `13.5%` / **`35.2%`** | `27.5%` / **`53.0%`** | `21.3%` / **`41.8%`** | `19.9%` / **`39.2%`** |
| **Has Bomb** (`DB`/`SuperSly`/`Repo`/`Crash`) vs **No Bomb** | **`57.1%`** vs `17.5%` | **`32.7%`** vs `16.5%` | **`27.4%`** vs `15.0%` | **`43.3%`** vs `18.7%` | **`29.4%`** vs `15.2%` | **`26.2%`** vs `13.3%` |
| **Has `JSN`** vs **No `JSN`** | `30.3%` vs `19.7%` | `23.7%` vs `18.1%` | `21.6%` vs `16.0%` | `39.4%` vs `29.0%` | `29.4%` vs `21.4%` | `24.8%` vs `20.4%` |
| **Bank `$0–$3M`** vs **`$10M+`** | `15.4%` vs **`23.8%`** | `11.0%` vs **`21.5%`** | **`5.2%`** vs **`21.6%`** | `23.5%` vs **`36.7%`** | `18.1%` vs **`26.9%`** | `17.7%` vs **`26.9%`** |
| **Hand `0–2`** vs **`6+` cards** | `23.0%` vs `24.0%` | `15.6%` vs `20.1%` | **`6.7%`** vs **`18.3%`** | `28.1%` vs **`37.5%`** | `19.8%` vs **`30.9%`** | `17.5%` vs **`33.3%`** |
| **Owes Debt Chip** vs **Debt-Free** | — | — | — | **`18.0%`** vs **`33.3%`** | **`14.5%`** vs **`24.5%`** | **`12.9%`** vs **`25.0%`** |

### The Five Comeback Laws
1. **Stay debt-free above all else in No Mercy.** Falling behind *while owing a Debt Chip* slashes your comeback odds nearly in half across every table size (`33.3% → 18.0%` in 2P, `24.5% → 14.5%` in 3P, `25.0% → 12.9%` in 4P). Keep enough bank (`$10M+`) to absorb `Yoink!` and doubled rents without chipping out.
2. **Don't go broke in Classic 4P.** Dropping to `$0–$3M` bank while behind in Classic 4P collapses your win rate to **`5.2%`** (vs **`21.6%`** at `$10M+` — a **4.1×** survival cliff), because three rivals' `Birthday` and `DualRent` cards strip your board clean. That's why Classic 4P hill-climbing explicitly kept `bank_shield = 1.0`.
3. **Loosen `Just Say No` when behind (`behind_jsn_delta: -5.0`).** Both **No Mercy 2P** (`+0.24 ± 0.22%` comeback lift) and **Classic 3P** kept looser behind-state JSN thresholds in Stage 3 salvage tuning, and **DealSuphx** independently discovered the same adjustment (beating `ApexBot` `35.0%` vs `16.4%` when behind in No Mercy 2P). When you're behind, protect your live win path and avoid taking a Debt Chip rather than dying with JSN in hand.
4. **Play looser and race when behind in Classic 3P, don't empty your hand blindly in No Mercy.** In Classic 3P, the champion shifts to `behind_opp_mult: 1.5`, `behind_hand_scale: 0.67` (stop hoarding, accelerate onto the board, weigh leader threats 1.5×). In No Mercy, keeping a fuller hand (`6+` cards = `30.9–37.5%` comeback WR vs `0–2` = `17.5–28.1%`) gives you the bombs and `JSN` needed to break the leader; dumping to 0 cards mid-collapse (`emptied_hand_this_turn`) only wins `13.2–22.9%`.
5. **Poison-gift properly when settling Debt Chips.** Champions almost exclusively repay Debt Chips with `$1M–$4M` bills, loose `Railroad` cards, `Heist`, or dead `DualRent`s — and almost never gift `ToughLuck`, `SuperSlyDeal`, `Yoink`, `WildDoubleRent`, `Repossession`, or 2-card color properties (`DarkBlue`, `Brown`, `Utility`).

---

## 5. True Opening-Card Power Rankings (Constant-Hand Swap-In)

The most dramatic shift between editions and player counts is **card value inversion**:

| Rank | Classic 2P | Classic 3P | Classic 4P | No Mercy 2P | No Mercy 3P | No Mercy 4P |
| --- | --- | --- | --- | --- | --- | --- |
| **#1** | `DealBreaker` (`+21.7%`) | `DealBreaker` (`+11.6%`) | `DealBreaker` (`+7.2%`) | **`JustSayNo`** (`+8.0%`) | **`ToughLuck`** (`+3.4%`) | **`ToughLuck`** (`+6.4%`) |
| **#2** | `JustSayNo` (`+11.3%`) | `Wild(G/DB)` (`+3.4%`) | **`ItsMyBirthday`** (`+4.2%`) | **`ToughLuck`** (`+7.4%`) | **`GoAgain`** (`+3.1%`) | **`SuperSlyDeal`** (`+5.3%`) |
| **#3** | `DebtCollector` (`+8.1%`) | `PassGo` (`+3.3%`) | `PassGo` (`+3.4%`) | **`GoAgain`** (`+4.9%`) | `JustSayNo` (`+3.0%`) | **`MarketCrash`** (`+4.9%`) |
| **#4** | `RainbowWild` (`+6.7%`) | `DebtCollector` (`+3.3%`) | `DebtCollector` (`+2.9%`) | `SuperSlyDeal` (`+4.0%`) | `SuperSlyDeal` (`+2.6%`) | **`WildDoubleRent`** (`+3.6%`) |
| **#5** | `SlyDeal` (`+5.8%`) | `JustSayNo` (`+2.9%`) | `DualRent(R/Y)` (`+2.8%`) | `Repossession` (`+3.7%`) | `PassGoGoGo` (`+2.2%`) | `GoAgain` (`+3.1%`) |
| **#6** | `ItsMyBirthday` (`+2.3%`) | `RainbowWild` (`+2.9%`) | `RainbowWild` (`+2.6%`) | `Yoink` (`+2.5%`) | `WildDoubleRent` (`+2.0%`) | `JustSayNo` (`+2.7%`) |
| **#7** | `Wild(LB/Br)` (`+2.2%`) | `SlyDeal` (`+2.4%`) | `DualRent(P/O)` (`+2.5%`) | `MarketCrash` (`+2.3%`) | `Yoink` (`+1.6%`) | **`WildRent`** (`+2.3%`) |
| **Notable Flip** | `Money(1)` worst (`-4.1%`) | `House` worst (`-3.9%`) | **`JustSayNo` drops to `-0.9%`**, `WildRent` `-3.1%` | **`DealBreaker` #8 (`+2.0%`)**, **`RainbowWild` `-1.6%`** | `Property(Util)` `-2.9%` | **`WildRent` flips to `+2.3%`** (hits all 3!) |

**Why three huge inversions happen:**
- **`DealBreaker` (`+21.7%` Classic 2P → `+2.0%` No Mercy 2P):** Classic has only 2 Deal Breakers and no other full-set wipes; No Mercy is saturated with board-breakers (`SuperSlyDeal`, `Repossession`, `MarketCrash`) and 5 `JustSayNo`s, so tempo/disruption (`JSN`, `ToughLuck`, `GoAgain`) rules No Mercy.
- **`RainbowWild` (`+6.7%` Classic 2P → `-1.6%` No Mercy 2P):** In No Mercy, `SuperSlyDeal` sweeps every opponent's Rainbow Wild regardless of which color is called, turning an early Rainbow Wild into a free gift for the opponent.
- **`WildRent` (`-3.1%` Classic 4P → `+2.3%` No Mercy 4P) & `JustSayNo` (`+11.3%` Classic 2P → `-0.9%` Classic 4P):** In Classic, any-color `WildRent` charges only **one** player (so multi-target `DualRent` and `Birthday` crush it in 4P), whereas in No Mercy, `WildRent` and `WildDoubleRent` charge **all opponents**! And in Classic 4P, a single `JustSayNo` only blocks one of three rivals.

---

## 6. AI Architecture Results: Hill-Climbed `ApexBot` + DealSuphx Deep RL

### Track 1 — Post-Rule-Fix Multi-Lineage Hill-Climbed `ApexBot` (Baked into `ApexProfile::for_table`)
Every champion was hill-climbed on the verified rules across 3 lineages (`unconstrained`, `play_down`, `wait_ambush`) + Stage 3 salvage tuning, then verified against the previous compiled defaults with **48 IS-MCTS rollouts**:

| Format | Key Structural & Weight Upgrades Kept | vs Untuned (0-rollout) | vs Prev Compiled (`--rollouts 48`) |
| --- | --- | ---: | ---: |
| **Classic 2P** | `fix_hand_aware_pay` (`4096`), `jsn_hold: 12.0` | **+5.84 ± 0.72%** | `0.00 ± 2.30%` |
| **Classic 3P** | `fix_hand_aware_pay` + `fix_burst_no_shrink` (`4608`), `behind_opp_mult: 1.5`, `behind_jsn_delta: -5.0`, `behind_hand_scale: 0.67` | **+6.86 ± 0.90%** | `+0.33 ± 3.04%` |
| **Classic 4P** | `bank_shield: 1.0`, `fix_burst_no_shrink` + `fix_burst_not_rainbow` (`514`) | **+7.65 ± 0.84%** | **`+1.75 ± 2.70%`** |
| **No Mercy 2P** | `fix_go_again` (`256`), deeper bank curve (`$13.5M`), `debt_held_leader: 8`, `behind_jsn_delta: -5.0` | **+9.96 ± 0.85%** | `+0.50 ± 4.17%` |
| **No Mercy 3P** | `fix_burst_no_shrink` (`512`) | **+7.04 ± 0.96%** | **`+2.33 ± 2.20%`** |
| **No Mercy 4P** | `second_set_exposure: 2.025`, `hand_value_scale: 1.5`, `hold_property: 0.67`, `jsn_reserve: 6` | **+6.09 ± 0.89%** | `+0.13 ± 2.83%` |

### Track 2 — DealSuphx (Mahjong-Style Deep RL: Pre-Norm ResNet + Belief Head + Omniscient Critic PPO)
Trained in PyTorch CUDA (`python/suphx/`) on top of the multi-threaded Rust `SuphxVecEnv` (`src/suphx.rs`, `src/ffi.rs`; `OBS_DIM = 256` actor, `ORACLE_DIM = 224` critic-only, `BELIEF_DIM = 64` hidden-hand head, zero information leakage):

| Model (Zero Search!) | Opponent (`ApexBot` Champion) | Held-Out Games | Win Rate (vs Fair) | Implied Elo | Comeback WR Behind (Net vs Apex) | Hidden-Hand `JSN` AUROC (vs Card Counting) | Top Belief AUROCs |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| **`nm2-ppo`** | `unconstrained_no_mercy2` (`+8.5%`) | `2,000` (`1,000` deals) | **54.15%** (`+4.15 ± 2.00%`) | **+29 Elo** | **35.0%** vs `16.4%` | **0.737** (vs `0.665`, `+0.072`) | `steal_bomb 0.851`, `tempo_bomb 0.838`, `2+ JSN 0.828` |
| **`nm2-ppo`** | **`champion_no_mercy2` (`+9.96%`)** | `2,000` (`1,000` deals) | **52.5%** (`+2.5 ± 2.0%`) | **+17 Elo** | **32.6%** | **0.737** | `ECE 5.4%` (`2.5%` on champion self-play) |
| **`nm4-ppo`** | Previous compiled `ApexBot` No Mercy 4P | `2,000` (`500` deals) | **24.1%** (`-0.9 ± 1.8%`) | `-8 Elo` | **17.8%** vs `15.7%` | **0.713** (vs `0.660`, `+0.053`) | `tempo_bomb 0.855`, `2+ JSN 0.810`, `steal_bomb 0.763` |
| **`nm4-ppo-v2`** | **`champion_no_mercy4` (`+6.09%`)** | `2,000` (`500` deals) | **20.6%** (`-4.3 ± 1.7%`) | `-43 Elo` | `13.9%` | **0.713** | Shows real strength jump of hill-climbed `champion_no_mercy4` |
| **`c2-ppo`** | `champion_classic2` (`+5.84%`) | `2,000` (`1,000` deals) | **44.8%** (`-5.2 ± 1.5%`) | `-37 Elo` | `19.3%` vs `22.5%` | **0.712** (vs `0.600`, **`+0.112`**) | `PassGo 0.887`, `2+ JSN 0.865`, `DealBreaker 0.800` |

**Why DealSuphx beat `ApexBot` outright in No Mercy 2P (`54.15%` / `52.5%`, >2× comeback WR when behind!) while trailing in Classic 2P (`44.8%`):**
- **No Mercy 2P** is dominated by messy multi-turn swings, hidden-hand reads (`JSN`, `ToughLuck`, `SuperSlyDeal`), Debt Chip avoidance, and behind-state crisis play — where a deep belief-conditioned policy + omniscient-critic PPO learns holistic valuation that beats fixed heuristic weights with zero search.
- **Classic 2P** is a sharp 3-play tactical combo race where `ApexBot`'s exact turn planner & lethal tree search still have an edge over a pure zero-search network. Even there, DealSuphx's hidden-hand belief network crushes pure card counting (`+0.112` AUROC lift on `JSN`, `0.887` on `Pass Go`, `0.800` on `Deal Breaker`).

---

## 7. Running the Engine, Benchmarks & DealSuphx Locally

```bash
cd projects/monopoly-deal
cargo test --release && cargo build --release

# 1. Play against the updated 6-format champions + live Coach UI
./target/release/md-arena serve 8787

# 2. Verify rules conservation (2,000-game fuzzer) & run post-rule-fix studies
./target/release/md-arena verify
./target/release/md-arena study format no_mercy 2 6000 4 out.jsonl
./target/release/md-arena study situations classic 4 6000 4 out.jsonl
./target/release/md-arena study challenge classic 3 200 4 out.jsonl --rollouts 48 --only profile.json

# 3. Run the resumable multi-lineage hill climb + 33/39-job player suite
python3 -m python.hillclimb.cli all --passes 1 --threads 4 --bin target/release/md-arena --workdir ./hillclimb_out
python3 -m python.hillclimb.cli report --workdir ./hillclimb_out

# 4. DealSuphx (PyTorch CUDA / CPU): export -> pretrain -> omniscient-critic PPO -> held-out eval
./target/release/md-arena export-suphx no_mercy 2 15000 8 ./suphx_out/nm2.suphx --max-actions 128
python3 -m python.suphx.cli pretrain --data ./suphx_out/nm2.suphx --out ./suphx_out/nm2-pretrain
python3 -m python.suphx.cli ppo --init ./suphx_out/nm2-pretrain/best.pt --out ./suphx_out/nm2-ppo
python3 -m python.suphx.cli eval --checkpoint ./suphx_out/nm2-ppo/best.pt --data ./suphx_out/nm2.suphx --out ./suphx_out/nm2-eval
```
