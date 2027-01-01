# Monopoly Deal Grandmaster Playbook: Classic and No Mercy

**Bank real money, use your Just Say No before it is too late, and pay each debt with one card that covers it.** Those habits carry across most tables. Almost everything else, including your best opening card and whether to hide your properties, changes with the edition and the number of players.

This guide covers six formats: Classic and No Mercy (G3071), each with 2, 3 or 4 players (2P, 3P, 4P).

- [1. Quick-start cheat sheet](#1-quick-start-cheat-sheet)
- [2. How sure is each claim?](#2-how-sure-is-each-claim)
- [3. Three confirmed rules for Classic endgames and debts](#3-three-confirmed-rules-for-classic-endgames-and-debts)
- [3B. Eight confirmed rules for No Mercy](#3b-eight-confirmed-rules-for-no-mercy)
- [4. Busted myths and unproven advice](#4-busted-myths-and-unproven-advice)
- [5. Lay it down or hold it](#5-lay-it-down-or-hold-it)
- [6. Playing your cards well](#6-playing-your-cards-well)
- [7. Coming back from behind](#7-coming-back-from-behind)
- [8. Best opening cards](#8-best-opening-cards)
- [9. Practice: 37 puzzles](#9-practice-37-puzzles)
- [10. Open questions](#10-open-questions)
- [Appendix A. How strong are the AIs?](#appendix-a-how-strong-are-the-ais)
- [Appendix B. Running it yourself](#appendix-b-running-it-yourself)

---

## 1. Quick-start cheat sheet

| Format | Opening posture | Bank target | #1 opening card | Comeback rate | Biggest trap |
| --- | --- | --- | --- | ---: | --- |
| **Classic 2P** | Bank, then lay properties. It is a race. | `$10M+` (winners average `$14.7M`) | Deal Breaker (`+21.7`) | `21.6%` | Hoarding properties in hand (`-10.00`) |
| **Classic 3P** | Bank, lay loose properties, hide the card that finishes a set | `$10M+` (winners average `$13.6M`) | Deal Breaker (`+11.6`) | `18.9%` | Laying properties before you bank (`-11.17`) |
| **Classic 4P** | Bank, lay loose properties, hide the card that finishes a set | `$10M+` (winners average `$15.8M`) | Deal Breaker (`+7.2`) | `17.0%` | Laying properties before you bank (`-8.02`) |
| **No Mercy 2P** | Lay loose properties down. Never hoard. | `$10M+` (winners average `$18.4M`) | Just Say No (`+8.0`) | `30.8%` | Naming Money with Tough Luck (`-11.10`) |
| **No Mercy 3P** | Lay loose properties, hide the card that finishes a set | `$10M+` (winners average `$18.0M`) | Tough Luck (`+3.4`) | `22.8%` | Naming Money with Tough Luck (`-10.10`) |
| **No Mercy 4P** | Bank, lay loose properties, hide the card that finishes a set | `$10M+` (winners average `$17.1M`) | Tough Luck (`+6.4`) | `21.2%` | Naming Money with Tough Luck (`-5.73`) |

**How to read it**

- **Points** are percentage points of win rate. `+4` means about 4 more wins in every 100 games. Every signed number in this guide is in points unless it says otherwise.
- **Bank target** is a guide, not a tested threshold. It rests on three things: a `$4M` cap loses, a `$10M` cap still loses in three formats, and players who are behind come back more often with `$10M+`.
- **Opening card** value comes from swapping one copy into a starting hand of the same size.
- **Comeback rate** is how often a player with 0 or 1 sets still wins after a rival reaches two.
- **Biggest trap** is the costliest habit for that format among those with a figure in this guide.

### More numbers by format

| | Classic 2P | Classic 3P | Classic 4P | No Mercy 2P | No Mercy 3P | No Mercy 4P |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| First player wins | `57.1%` | `38.0%` | `29.2%` | `52.5%` | `34.6%` | `26.8%` |
| Edge over an even share | `+7.1` | `+4.7` | `+4.2` | `+2.5` | `+1.3` | `+1.8` |
| First to reach two sets wins | `82.3%` | `76.7%` | `72.2%` | `77.0%` | `78.9%` | `72.0%` |
| ...if it does not win that same turn | `80.1%` | `61.7%` | `49.1%` | `71.3%` | `53.2%` | `38.9%` |
| Average hand | `3.67` cards | `5.91` cards | `5.86` cards | `3.44` cards | `3.67` cards | `3.69` cards |
| Average game | `15.5` turns | `24.2` turns | `30.2` turns | `16.3` turns | `22.0` turns | `20.2` turns |

**Two sets on the table are worth far less if you have to wait a turn.** At three and four players, most of the players who reach two sets first and win do it in one burst: they lay the third set in the same turn. The ones who stop at two and pass the turn win much less often.

**Going first matters much less in No Mercy.** Our reading is that early sets there run straight into Super Sly Deal, Market Crash, Repossession and Tough Luck.

---

## 2. How sure is each claim?

| Label | What it means | How to use it |
| --- | --- | --- |
| **Confirmed** | We fixed the rule first, then tested it once on fresh deals. Its 99% interval stayed above zero. | Follow it |
| **Benchmark** | Two styles played the same deals. `±` is a 95% interval. | Follow it when the interval excludes zero. Where no interval is shown, treat a small number as a lean. |
| **Observed** | What the strongest AI players did, or how often a position was won. | A clue, not proof. Rich players win more, but part of that is that winning players get rich. |
| **Not confirmed** | It looked good at first, then its interval on fresh deals included zero. | Your choice |
| **Queued** | A question we have written down and not yet tested. | Do not treat it as advice |

Only the three Classic rules in section 3 and the eight No Mercy rules in section 3B are **Confirmed**. All results come from AI players, and people may play differently.

Explanations of *why* something works are our reading unless a test is named.

---

## 3. Three confirmed rules for Classic endgames and debts

We found these on one batch of 7,200 games, fixed the wording, then tested each once on **7,200 fresh games**. The clear gains are all in Classic.

| Rule | Fresh positions | Lift [99% interval] | Classic only |
| --- | ---: | ---: | ---: |
| 1. With two sets down, say no in a close call | 53 | **`+4.63` [`+1.27`, `+7.99`]** | Tested in Classic only |
| 2. Pay with one bill that covers the debt, not a smaller one that does not | 303 | **`+2.46` [`+1.64`, `+3.29`]** | `+3.84` [`+3.07`, `+4.61`] |
| 3. Pay with a lone property that covers the debt, not cash | 629 | **`+1.04` [`+0.35`, `+1.72`]** | `+1.30` [`+0.73`, `+1.87`] |

Lift is the gain in win rate at the moments when the rule applies, not over a whole game. The separate Classic and No Mercy figures were split out after the test and use ordinary 95% intervals, so treat them as guidance.

### Rule 1. With two sets down, spend your Just Say No

**In a close call, block now.** Saving the shield for something worse costs games. The lift was largest in Classic 2P, at `+7.0`. That split has no interval of its own.

A "close call" here is a position where two strong versions of the AI disagreed. It does not mean every charge. If your bank easily covers a `$2M` birthday, pay it and keep the shield.

**Example:** in Classic 2P, seed `513395`, ply `85`, both players have two sets. Saying no wins `84%` of the time, against `58%` for letting it through.

### Rule 2. Pay with one big bill that covers the whole debt

**You owe `$5M` and your bank holds a `$10M` and a `$4M`. Pay the `$10M`.** Nobody gives change, so it feels wasteful. But if you start with the `$4M`, you still owe `$1M`, and the `$10M` goes too.

**Why it works:** you lose one card instead of several, which leaves more cards to pay the next debt with.

**It holds even when small bills would cost less in total:** `+2.38` [`+1.22`, `+3.55`] on 97 fresh positions.

**No Mercy shows no such edge:** `+0.22` [`-0.71`, `+1.14`]. That is no evidence either way. Our guess is that big bills and small bills are worth different amounts there:

- Tax Collector lets you keep one bank card of your choice, so a big bill can survive it.
- Heist takes one bank card of the attacker's choice, so a big bill is also a target.
- Being short costs one Debt Chip, however short you are.

### Rule 3. Pay with a lone property when it covers the whole debt

**If one property is the only card you have in its color and it covers the bill, give it up and keep your cash.** One card is far from a set, while cash protects the sets you already have.

**The boundary matters:**

- **Only when that single card covers the full debt.** Where it did not, the lift on the first batch of games was negative. You lose the property and still have to pay.
- **Only in Classic.** No Mercy showed no edge: `-0.11` [`-1.36`, `+1.15`]. No Mercy 2P was left out of this rule.
- **Check the creditor's table first.** Do not hand over the card that finishes their set.

### Positions to replay

These come from the fresh games. We picked them because the gap is large, so they illustrate the rules and do not measure them. `Ply` counts moves from the start of the game.

| Rule | Format | Seed, ply | Situation | Better move | Better against other |
| ---: | --- | --- | --- | --- | ---: |
| 1 | Classic 2P | `513395`, `85` | Both players have two sets | Say no | `84%` vs `58%` |
| 1 | Classic 4P | `512770`, `146` | Two sets, two Just Say Nos in hand | Say no | `64%` vs `34%` |
| 1 | Classic 3P | `513817`, `149` | Two sets, and a rival also has two | Say no | `36%` vs `9%` |
| 2 | Classic 4P | `513065`, `129` | Owes `$5M`, banks `$10M`, `$3M`, `$2M`, `$2M` | Pay the `$10M`, not the `$3M` | `83%` vs `64%` |
| 2 | Classic 3P | `513806`, `68` | Owes `$5M`, banks `$10M`, `$4M` | Pay the `$10M`, not the `$4M` | `86%` vs `67%` |
| 2 | Classic 2P | `513333`, `10` | Owes `$5M`, banks `$10M`, `$4M` | Pay the `$10M`, not the `$4M` | `33%` vs `19%` |
| 3 | Classic 3P | `512860`, `62` | Owes `$1M`, banks only a `$5M` | Give the lone Green | `56%` vs `25%` |
| 3 | Classic 4P | `513063`, `190` | Owes `$2M`, banks only a `$4M` | Give the lone Railroad | `91%` vs `67%` |
| 3 | Classic 2P | `513669`, `20` | Owes `$2M`, banks only `$1M` | Give the lone Green | `70%` vs `52%` |

### Two payment tips that did not pass

| Tip | Fresh positions | Lift [99% interval] | Verdict |
| --- | ---: | ---: | --- |
| Give up a railroad before any other plain property | 198 | `+1.10` [`-0.10`, `+2.29`] | **Not confirmed** |
| Give up any plain property before a wild | 368 | `+1.11` [`-0.21`, `+2.44`] | **Not confirmed** |

Both lean positive, so they may still be right. We cannot rule out that they do nothing.

**Limit of the test:** the 1-Turn Planner finished every game, so these lifts are for games finished at its level. The method is in [NEURAL_INSIGHTS.md](NEURAL_INSIGHTS.md#what-the-disagreements-teach-a-human-player).

---

## 3B. Eight confirmed rules for No Mercy

We discovered eight No Mercy rules on one set of deals, locked their directions first, and then tested all eight once on **4,000 fresh held-out games** covering **11,160 positions** across No Mercy 2P and 4P. All eight passed with their 99% confidence intervals cleanly above zero.

| Rule | Fork | Fresh positions | Lift [99% interval] | 2P / 4P split |
| --- | --- | ---: | ---: | --- |
| 1. Always say no to Tough Luck naming Action | J1 | 1,289 | **`+26.12` [`+24.66`, `+27.58`]** | `+35.17` / `+18.77` |
| 2. With two full sets, block set threats and Tough Luck (Action); let bank and debt-chip attacks through | J7 | 742 | **`+8.67` [`+6.54`, `+10.81`]** | `+11.16` / `+4.25` |
| 3. Settle a Debt Chip with a `$1M` to `$3M` bill, not Go Again | D4 | 486 | **`+6.65` [`+5.51`, `+7.78`]** | `+7.59` / `+6.22` |
| 4. Let `$1M` to `$5M` charges through when your Bank covers them | J3 | 1,638 | **`+5.35` [`+4.79`, `+5.91`]** | `+7.92` / `+3.89` |
| 5. On your last play, play Go Again instead of a quiet play | A4 | 3,429 | **`+4.93` [`+4.32`, `+5.53`]** | `+4.84` / `+5.00` |
| 6. Swap Banks with Unfair Trade when a rival leads yours by `$5M+` | A5 | 1,733 | **`+4.18` [`+3.63`, `+4.72`]** | `+6.36` / `+2.58` |
| 7. Settle a Debt Chip with a `$1M` to `$3M` bill, not a "dead" Deal Breaker | D2 | 866 | **`+4.06` [`+3.40`, `+4.72`]** | `+6.11` / `+2.89` |
| 8. Even on `$6M+` charges, pay from your Bank if it covers the whole bill | J4 | 1,090 | **`+3.89` [`+3.16`, `+4.63`]** | `+5.99` / `+2.33` |

Every lift is in percentage points of win rate at the moments when that choice comes up. The 2P and 4P columns and full-set breakdowns are post-hoc splits shown for guidance. On 2,000 fresh No Mercy 2P games finished by live v1, J7 splits cleanly by attack type: blocking set threats and Tough Luck naming Action adds `+17.42` [`+15.49`, `+19.36`], while letting bank and debt-chip attacks (Heist, Tax Collector, Unfair Trade and Forced Debt) through adds `+8.63` [`+7.45`, `+9.81`].

### Always block Tough Luck naming Action (J1)

**If you hold Just Say No and someone plays Tough Luck naming Action, say no every time.** Letting it through hands them your Just Say No anyway, along with every steal, rent and extra-turn card in your hand. The lift is huge at every stage of the game: `+24.55` with 0 full sets, `+32.02` with 1 full set, and `+37.59` with 2 full sets.

### Protect two full sets, but pay bills your Bank covers (J7, J3 and J4)

Together, these three rules draw a clean line for Just Say No in No Mercy:

- **With two full sets down, block threats to your sets or Action cards, not bank or debt-chip attacks (J7).** Once you are one set from winning, block Deal Breaker, Super Sly Deal, Repossession, Market Crash, Tough Luck naming Action, or any charge that would break a full set (+17.42 pp [+15.49, +19.36] on 2,000 fresh No Mercy 2P games finished by live v1; +8.67 overall in the planner confirmation). **Confirmed exception:** let bank and debt-chip attacks through (Heist, Tax Collector, Unfair Trade and Forced Debt). Saving Just Say No against those four wins +8.63 pp [+7.45, +9.81] on 2,000 fresh games, because keeping your shield for a real set breaker matters more than protecting cash.
- **Let `$1M` to `$5M` bills through when your Bank covers them (J3).** Spending Just Say No on a small bill your cash already covers wastes your best defense (`+5.35` overall, and `+8.81` when you hold two full sets).
- **Even on `$6M+` bills such as `$10M` Yoink!, pay in cash if your Bank covers the full bill (J4).** Paying `$10M` feels painful, but keeping your shield intact for a real set breaker wins more games (`+3.89` overall, `+6.33` with two full sets).

### Settle Debt Chips with small bills, not Go Again or Deal Breaker (D4 and D2)

It is tempting to pay off a Debt Chip with an action card the creditor cannot fire back at you. Both tests showed that small cash (`$1M` to `$3M`) is the cheaper payment:

- **Keep Go Again (D4).** A gifted Go Again only banks for `$1M` for your creditor, which looks harmless. Throwing away an extra turn still costs you far more than handing over a `$1M` to `$3M` bill (`+6.65`).
- **Keep Deal Breaker even when you have no full set to steal (D2).** Even if the creditor can only bank it for `$3M`, giving up a set breaker of your own loses to paying with a `$1M` to `$3M` bill (`+4.06`).

### Use Go Again on your last play (A4)

**When you have one play left, spend it on Go Again instead of a quiet property or bank play.** One play turns into a fresh draw and three new plays before the table moves on (`+4.93` overall). The gain jumps sharply once sets are on the board: `+2.69` with 0 full sets, `+15.97` with 1 full set, and `+15.89` with 2 full sets.

### Swap Banks with Unfair Trade when a rival is `$5M+` ahead (A5)

**Do not bank Unfair Trade for `$4M` if any rival has at least `$5M` more in their Bank than you do.** Swapping swings the cash race in both directions at once and protects you from Yoink! and doubled rents (`+4.18` overall, `+6.36` in 2P).

### Positions to replay (No Mercy)

Each example comes from the fresh confirmation deals, replayed across 128 worlds. Positions were selected on the first 64 worlds and evaluated on the held-out worlds 65 to 128 so the gap is not inflated by selection.

| Rule | Format | Seed, ply | Situation | Better move | Held-out wins (65 to 128) |
| --- | --- | --- | --- | --- | ---: |
| J1 | No Mercy 2P | `720415`, `39` | Tough Luck naming Action | Play Just Say No | `55/64` vs `1/64` |
| J7 | No Mercy 2P | `721380`, `73` | Two full sets, `$4M` Bank, non-cash threat | Play Just Say No | `59/64` vs `2/64` |
| D4 | No Mercy 4P | `720730`, `127` | Owes Debt Chip, holds `$2M` and Go Again | Give `$2M` Cash | `37/64` vs `10/64` |
| J3 | No Mercy 4P | `720939`, `67` | Two full sets, `$4M` Bank, `$4M` Rent | Accept and pay | `55/64` vs `30/64` |
| A4 | No Mercy 2P | `721970`, `124` | One play left, holds Go Again and Rainbow Wild | Play Go Again | `63/64` vs `0/64` |
| A5 | No Mercy 4P | `720573`, `162` | Your `$4M` Bank vs rival's `$43M` Bank | Swap Banks | `64/64` vs `3/64` |
| D2 | No Mercy 2P | `720065`, `104` | Owes Debt Chip, 0 full sets, holds `$2M` and Deal Breaker | Give `$2M` Cash | `34/64` vs `1/64` |
| J4 | No Mercy 2P | `721307`, `72` | Rival plays `$10M` Yoink!, your Bank holds `$14M` | Accept and pay | `39/64` vs `8/64` |

---

## 4. Busted myths and unproven advice

### Busted: these cost you games

| Myth | What the benchmarks say | Do this instead |
| --- | --- | --- |
| **"Keep your bank under `$4M` so there is nothing to steal."** | Classic: `-7.37 ± 1.11` (2P), `-1.50 ± 1.02` (3P), `-2.10 ± 1.07` (4P). No Mercy: `-5.90 ± 1.33` (2P), `-4.93 ± 1.36` (3P). | Build a real bank in both editions |
| **"Save Just Say No for the biggest steals."** | Classic: `-3.57 ± 0.95` (2P), `-0.73 ± 0.79` (3P, too close to call), `-1.30 ± 0.72` (4P). No Mercy: `-6.10 ± 1.07` (2P), `-3.33 ± 1.02` (3P), `-4.33 ± 0.90` (4P). | Block whatever threatens your path to winning |
| **"Always attack the leader."** | Classic: `-3.00 ± 1.04` (3P), `-3.57 ± 1.14` (4P). No Mercy: `-3.27 ± 1.24` (3P), `-1.80 ± 1.07` (4P). | Win if you can. Stop the leader only when they are about to win and you cannot. |
| **"A great Classic hand is a great No Mercy hand."** | In 2P, Deal Breaker falls from `+21.7` in Classic to `+2.0` in No Mercy. Rainbow Wild goes from `+6.7` to `-1.6`. | Use the [opening card table](#8-best-opening-cards) for your edition |
| **"Never bank an action card."** | Classic: `-3.10` (2P), `-3.43` (3P), `-2.23` (4P). No Mercy 2P: `-1.97`. | Bank the ones that are [really cash](#which-action-cards-are-really-cash) |

There is no `$4M` cap figure here for No Mercy 4P.

### Unproven: do not treat these as rules

| Advice | Where it stands |
| --- | --- |
| **"Always give up railroads first when you pay."** | Not confirmed: `+1.10` [`-0.10`, `+2.29`] |
| **"Always keep your wilds when you pay."** | Not confirmed: `+1.11` [`-0.21`, `+2.44`] |

---

## 5. Lay it down or hold it

**It depends on the card. Lay loose properties. With three or four players, hold the card that would finish a set until it is safe or you can win in a burst.**

"Hold" and "lay" as whole styles both lose. The strongest rule-based player does some of each, and which card it holds is what matters.

### Which card to hold

We stopped real games between 1-Turn Planners at a random turn and played the future twice from the same deck: once making the play this turn, once putting it off for a turn. Above zero means play it now.

| Card you could lay | Classic 2P | Classic 3P | Classic 4P | No Mercy 2P | No Mercy 3P | No Mercy 4P |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Finishes a set | `+1.1 ± 1.0` | `-5.2 ± 0.7` | `-6.0 ± 0.9` | `-1.7 ± 0.8` | `-4.4 ± 1.0` | `-3.9 ± 0.9` |
| Leaves a set one short | `-0.1 ± 0.6` | `-0.2 ± 0.5` | `-0.5 ± 0.6` | `+0.6 ± 0.6` | `-0.1 ± 0.8` | `+0.1 ± 0.8` |
| Loose, set still far off | `+0.5 ± 0.4` | `+0.3 ± 0.4` | `+0.3 ± 0.5` | `+0.9 ± 0.5` | `+1.1 ± 0.7` | `+0.3 ± 0.5` |
| Wild on a two-card color | `-1.4 ± 1.3` | `-4.4 ± 1.0` | `-3.8 ± 1.2` | `+0.2 ± 1.1` | `-1.3 ± 1.4` | `-2.5 ± 1.3` |

A wild counts in the last row unless it finishes the set.

### When to finish a set

| Situation | Classic 2P | Classic 3P | Classic 4P | No Mercy 2P | No Mercy 3P | No Mercy 4P |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| First set, big steal still out, no Just Say No | `+0.7 ± 1.8` | `-12.2 ± 1.3` | `-12.9 ± 1.6` | `-2.4 ± 1.2` | `-4.9 ± 1.3` | `-5.1 ± 1.3` |
| The same, holding Just Say No | `+3.7 ± 3.6` | `-1.9 ± 2.2` | `-4.2 ± 2.6` | `-0.1 ± 2.0` | `-4.4 ± 2.4` | `-1.0 ± 1.7` |
| First set, both Deal Breakers seen, no Just Say No | | `+2.8 ± 3.1` | `+2.8 ± 3.2` | | | |
| Second set | `+1.4 ± 1.5` | `+1.8 ± 1.7` | `-0.6 ± 2.7` | `+0.8 ± 1.3` | `-2.2 ± 2.7` | `-1.6 ± 1.8` |
| A rival already has two sets | `+1.2 ± 1.8` | `+1.1 ± 1.4` | `+0.2 ± 1.7` | `-2.3 ± 1.7` | `-2.7 ± 2.8` | `-3.3 ± 2.6` |

The first four rows are spots where no rival has two sets. "Big steal still out" means two or more copies of Deal Breaker, Super Sly Deal, Market Crash or Repossession that you have not seen.

1. **Count the Deal Breakers in Classic.** There are two. While both are unseen, your first full set is the best target at the table. Once both are gone, the cost disappears.
2. **A Just Say No removes most of the danger in Classic 3P**, and some of it in 4P.
3. **Your second set is different.** By then the cost is too small for us to measure, and in Classic 2P and 3P the lean is to lay it.
4. **In Classic 2P, just finish it.** It is a race, and one rival is less likely to hold the steal.

### How much to hold

We changed only how much one Planner values properties in its hand, and sat it with normal Planners.

| | Classic 2P | Classic 3P | Classic 4P | No Mercy 2P | No Mercy 3P | No Mercy 4P |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Properties the best version keeps at turn end | `1.5` | `3.3` | `3.4` | `1.0` | `1.5` | `1.0` |
| Lays almost everything | `-6.6 ± 1.1` | `-16.1 ± 0.9` | `-8.0 ± 0.8` | `-0.4 ± 1.1` | `-2.3 ± 1.1` | `-1.4 ± 0.8` |
| Never lays until it wins or must discard | `-13.0 ± 1.0` | `-3.2 ± 0.9` | `-3.2 ± 0.8` | `-14.8 ± 1.2` | `-7.2 ± 1.1` | `-4.2 ± 0.8` |

### Why hoarding loses

We played the same deals with a hoarder and a normal Planner in the same seat, and counted what changed.

- **It wastes plays.** In Classic 2P a hoarder leaves `5.7` plays unused each game against `0.6`. In No Mercy 2P it is `8.9` against `1.7`.
- **It collects less and pays more.** In Classic 2P it takes in about `$2M` less and pays out about `$2.4M` more. Cards in hand earn no rent.
- **It is ready but too slow.** Three plays a turn is not enough to lay three sets at once. A hoarder loses with three sets' worth of cards already in hand in `4%` to `5%` of Classic games. A normal player does in `0.2%` (2P) to `2.5%` (3P).
- **It saves less than you would think.** In Classic it avoids about `0.1` to `0.2` stolen properties a game. In No Mercy it saves about `1` or more, but still finishes later and loses more games.

Steals are what make holding worth anything. With every steal removed from a No Mercy deck, the hoarder loses `13` to `26` points instead of `5` to `15`.

### Does it work as a habit?

Only if you plan the finish. We gave plain habits to players of different strength over fresh full games.

| Habit | Player | Classic 2P | Classic 3P | Classic 4P | No Mercy 2P | No Mercy 3P | No Mercy 4P |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Always finish a set at once | Planner | `-0.1 ± 0.5` | `-4.6 ± 0.8` | `-5.4 ± 0.7` | `-1.7 ± 0.8` | `-4.5 ± 0.9` | `-3.2 ± 0.6` |
| Always finish a set at once | Neural AI | `+0.8 ± 1.1` | `-7.7 ± 2.9` | `-7.5 ± 3.4` | `-3.9 ± 2.0` | `-4.7 ± 2.7` | `-5.2 ± 2.7` |
| Always finish a set at once | Casual | `+1.0 ± 1.0` | `+1.3 ± 0.9` | `+1.3 ± 0.8` | `+1.2 ± 1.0` | `+1.2 ± 0.9` | `+0.7 ± 0.7` |
| Hide the finisher, change nothing else | Casual | `-0.6 ± 0.9` | `+0.3 ± 0.7` | `-0.4 ± 0.6` | `-1.3 ± 0.9` | `0.0 ± 0.7` | `-0.4 ± 0.6` |
| Hide the finisher, and never end a turn while a loose property can be laid | Casual | `+1.9 ± 1.0` | `+1.7 ± 0.9` | `+1.2 ± 0.8` | `+1.9 ± 1.1` | `+1.8 ± 0.9` | `+1.6 ± 0.8` |

The Planner and Neural AI rows are against Planners. The Casual rows are against other Casual players.

- **New players: use all your plays first.** Hiding a card gains nothing if you do not use it for a big turn later. Laying every loose property gains at every table.
- **Stronger players: hide the finisher.** The better you plan, the more it costs you to show a full set early.

These are bots. No human games have been recorded yet, so we cannot say where most people fall between those rows.

### What holding depends on

An earlier test tuned a player who leans toward holding and one who leans toward laying to equal strength, then put one of each into a table full of the other. The "holder" is selective, not a hoarder. Each cell shows how the lone **holder** did, then how the lone **layer** did.

| Deck | Classic 2P | Classic 3P | Classic 4P | No Mercy 2P | No Mercy 3P | No Mercy 4P |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Full deck** | `-2.20` / `+1.87` | `+1.83` / `-2.19` | `+1.82` / `-2.35` | `-0.53` / `+1.03` | `+0.94` / `-1.17` | `-1.50` / `-0.90` |
| No Deal Breaker | `-5.40` / `+4.27` | `-0.92` / `-0.44` | `-0.07` / `+0.35` | `-0.20` / `+0.53` | `+1.97` / `-1.67` | `-1.40` / `+0.20` |
| No steals at all | `-6.90` / `+6.93` | `-3.81` / `+2.11` | `-0.53` / `+2.27` | `-1.70` / `+2.67` | `+0.14` / `+0.31` | `-5.08` / `+5.90` |
| No rent cards | `+0.63` / `+0.27` | `+2.31` / `-5.11` | `+0.72` / `-2.45` | `-0.47` / `+1.23` | `+2.92` / `-3.00` | `-0.33` / `-2.77` |
| No draw cards | `-11.17` / `+10.13` | `-6.08` / `+4.03` | `-3.17` / `+1.80` | `-1.43` / `+1.73` | `-0.83` / `+0.22` | `-2.85` / `-0.65` |
| No Tough Luck | n/a | n/a | n/a | `+0.23` / `+0.10` | `+2.03` / `-2.72` | `+1.50` / `-2.38` |

Draw cards are Pass Go, Pass Go, Go Go! and Go Again.

1. **Steals are the reason to hold.** Take out every steal, or every draw card, and Classic 3P and 4P both flip to laying down.
2. **Rent is not the reason to hold.** Take out rent and laying down does worse in Classic 3P and in No Mercy 3P and 4P.
3. **Tough Luck punishes full hands in No Mercy.** Take it out and leaning toward holding wins at both 3P and 4P.

### Bank before you lay

Choosing to lay properties early is not the same as laying them before you have any cash.

| Habit | Classic 2P | Classic 3P | Classic 4P | No Mercy 2P | No Mercy 3P | No Mercy 4P |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Always bank first | `+0.7` | `+0.4` | `-0.1` | `-0.2` | `0.0` | `-0.1` |

**Banking before every property is not a proven gain.** An earlier run showed `+0.5` to `+1.0`. A recheck on fresh deals put it at about zero, and at Classic tables where everyone is the Neural AI it lost `3.1 ± 2.1` (3P) and `5.0 ± 2.8` (4P). Bank early because cash keeps you out of trouble, not because the order itself wins games.

Always laying properties before you bank is worse. It loses `6.0 ± 0.9`, `11.2 ± 0.9` and `8.0 ± 0.8` in Classic 2P, 3P and 4P, and `2.6 ± 1.0` in No Mercy 3P. In No Mercy 2P and 4P the recheck could not tell it from zero.

---

## 6. Playing your cards well

### How big a bank?

**Bigger than feels safe, even in No Mercy.** Winners finish with more cash there (`$17.1M` to `$18.4M`) than in Classic (`$13.6M` to `$15.8M`). A cap of `$10M` still loses `-3.30` in Classic 2P, `-3.40` in No Mercy 2P and `-2.73` in No Mercy 3P.

Unfair Trade and Tax Collector can take a big bank. Running out hurts more, because `$10M` from Yoink! or a doubled rent on a Shack leaves you owing a Debt Chip.

### Just Say No

Champions, meaning the strongest tuned AI players, do not wait for the biggest steal. How often they blocked each card in No Mercy (**Observed**):

| Attack | No Mercy 2P | No Mercy 4P |
| --- | --- | --- |
| Deal Breaker | `99%` | |
| Super Sly Deal | `84%` | `41%` (`46%` when behind) |
| Tough Luck | `66%` (`75%` in the opening) | |
| Market Crash | | `20%` (`35%` when behind) |
| Any-color Rent | `26%` (`51%` when behind) | `18%` (`23%` when behind) |
| Two-color Rent | `16%` (`28%` when behind) | |
| Forced Debt | `1%` (`23%` when behind) | `0%` |
| Heist | | `0%` |

Blank cells have no figure here.

**Count their plays.** Using a Just Say No on your own turn costs one of your three plays. An attacker on their last play cannot answer yours. At a bigger table, another player still can.

### Tough Luck: name Action

Champions name Action `97%` of the time in 2P, `97%` in 3P and `100%` in 4P. It takes shields, steals and rent in one go.

| Always naming | No Mercy 2P | No Mercy 3P | No Mercy 4P |
| --- | ---: | ---: | ---: |
| Property | `-7.30 ± 1.36` | `-4.53 ± 1.35` | `-5.03 ± 1.00` |
| Money | `-11.10 ± 1.37` | `-10.10 ± 1.29` | `-5.73 ± 0.99` |

### Which action cards are really cash

How often champions bank each card (**Observed**):

| Format | Usually bank early | Sometimes bank | Almost never bank (`0%` to `1%`) |
| --- | --- | --- | --- |
| **Classic 2P and 4P** | **Hotel (`$4M`):** `87%` in 2P, `93%` in 4P, and `97%` to `99%` in the opening<br>**House (`$3M`):** `88%` to `93%` in the opening, then `3%` to `5%` once ahead with a set | **Double The Rent:** `27%` to `29%`<br>**Two-color Rent:** `19%` to `25%` in 2P, `4%` to `5%` in 4P | Pass Go, Deal Breaker, Sly Deal, Just Say No, Debt Collector, It's My Birthday |
| **No Mercy 2P and 4P** | **Tax Collector (`$5M`):** `82%` to `83%` in the opening<br>**Unfair Trade (`$4M`):** `67%` in 2P and `48%` in 4P in the opening | **Two-color Rent, plain or double:** `19%` to `30%` in 2P (`34%` to `43%` when behind), `7%` to `8%` in 4P | Just Say No, Tough Luck, Go Again, Pass Go, Go Go!, Super Sly Deal, Market Crash, Repossession, Deal Breaker, Yoink!, Shack |

### Picking a target at 3P and 4P

1. **Can you win this turn?** Take that line, whoever it hits.
2. **Will someone win before your next turn?** Stop them if you can.
3. **Otherwise, hit whoever helps your own sets most.** Spending your plays on the leader often hands the game to the third player.

Even when you are behind in Classic 4P, always chasing the leader loses `-0.40 ± 0.31`.

### Colors and wilds

- **Two-card colors show up most in winning boards:** Dark Blue in `48%` to `58%`, Brown in `43%` to `48%` and Utility in `40%` to `48%`. Three-card colors appear in `19%` to `27%`, and Railroad in `7.1%` to `16.2%`.
- **Do not force them.** Always building two-card sets first loses `-4.33` in Classic 3P and `-3.97` in Classic 4P.
- **Lay your wilds.** Keeping them in hand loses `-3.27` in Classic 2P, `-7.47` in No Mercy 2P, `-2.70` in No Mercy 3P and `-1.70` in No Mercy 4P.
- **Look for a free flip before you end your turn.** Moving a wild costs no play. Free flips win `14.4%` of Classic 2P games, `18.3%` of No Mercy 2P games and `25.8%` of No Mercy 4P games.
- **Watch what you pay with.** In No Mercy 4P, `10.6%` of games end when a player receives a property as a rent payment.

---

## 7. Coming back from behind

**Being behind is far from lost, above all in No Mercy.** The first player to reach two sets there still loses about `30%` of the time in 2P, `48%` in 3P and `62%` in 4P.

Win rates after first falling behind, from 6,000 deals per format (**Observed**):

| Situation | Classic 2P | Classic 3P | Classic 4P | No Mercy 2P | No Mercy 3P | No Mercy 4P |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **0 or 1 sets against 2** | **`21.6%`** | **`18.9%`** | **`17.0%`** | **`30.8%`** | **`22.8%`** | **`21.2%`** |
| 0 against 2 | `14.4%` | `15.6%` | `13.5%` | `27.5%` | `21.3%` | `19.9%` |
| 1 against 2 | `35.1%` | `36.9%` | `35.2%` | `53.0%` | `41.8%` | `39.2%` |
| Holding a big steal, or not | `57.1%` / `17.5%` | `32.7%` / `16.5%` | `27.4%` / `15.0%` | `43.3%` / `18.7%` | `29.4%` / `15.2%` | `26.2%` / `13.3%` |
| Holding Just Say No, or not | `30.3%` / `19.7%` | `23.7%` / `18.1%` | `21.6%` / `16.0%` | `39.4%` / `29.0%` | `29.4%` / `21.4%` | `24.8%` / `20.4%` |
| Bank of `$0M` to `$3M`, or `$10M+` | `15.4%` / `23.8%` | `11.0%` / `21.5%` | `5.2%` / `21.6%` | `23.5%` / `36.7%` | `18.1%` / `26.9%` | `17.7%` / `26.9%` |
| Hand of 0 to 2 cards, or 6+ | `23.0%` / `24.0%` | `15.6%` / `20.1%` | `6.7%` / `18.3%` | `28.1%` / `37.5%` | `19.8%` / `30.9%` | `17.5%` / `33.3%` |
| Owing a Debt Chip, or not | n/a | n/a | n/a | `18.0%` / `33.3%` | `14.5%` / `24.5%` | `12.9%` / `25.0%` |

A big steal is Deal Breaker, Super Sly Deal, Repossession or Market Crash.

### Five comeback laws

1. **In No Mercy, stay out of debt.** Owing a Debt Chip while behind goes with a comeback rate close to half as high. Keep `$10M+` in the bank to absorb Yoink! and doubled rent.
2. **In Classic 4P, never go broke.** With `$0M` to `$3M` you come back `5.2%` of the time, against `21.6%` with `$10M+`.
3. **Use Just Say No a little sooner when behind.** The tuned players for No Mercy 2P and Classic 3P both do. The measured gain is small: `+0.24 ± 0.22` in No Mercy 2P.
4. **Speed up in Classic 3P, but keep cards in No Mercy.** The tuned Classic 3P player stops hoarding and races when behind. In No Mercy, a hand of six or more goes with better odds at every table size, while emptying your hand goes with only `13.2%` to `22.9%`.
5. **Settle Debt Chips with a safe gift.** The creditor plays your card at once, so give one that does little for them. Champions mostly give `$1M` to `$4M` bills, loose Railroads, Heist or a two-color Rent that charges nothing. Costly gives are Tough Luck, Super Sly Deal, Yoink!, any-color Double Rent, Repossession, and Dark Blue, Brown or Utility properties.

---

## 8. Best opening cards

**The best card in one edition can be ordinary in the other.** Each value is the gain from swapping one copy into an opening hand of the same size.

| Rank | Classic 2P | Classic 3P | Classic 4P | No Mercy 2P | No Mercy 3P | No Mercy 4P |
| ---: | --- | --- | --- | --- | --- | --- |
| **1** | Deal Breaker (`+21.7`) | Deal Breaker (`+11.6`) | Deal Breaker (`+7.2`) | Just Say No (`+8.0`) | Tough Luck (`+3.4`) | Tough Luck (`+6.4`) |
| **2** | Just Say No (`+11.3`) | Green/Dark Blue Wild (`+3.4`) | It's My Birthday (`+4.2`) | Tough Luck (`+7.4`) | Go Again (`+3.1`) | Super Sly Deal (`+5.3`) |
| **3** | Debt Collector (`+8.1`) | Pass Go (`+3.3`) | Pass Go (`+3.4`) | Go Again (`+4.9`) | Just Say No (`+3.0`) | Market Crash (`+4.9`) |
| **4** | Rainbow Wild (`+6.7`) | Debt Collector (`+3.3`) | Debt Collector (`+2.9`) | Super Sly Deal (`+4.0`) | Super Sly Deal (`+2.6`) | Any-color Double Rent (`+3.6`) |
| **5** | Sly Deal (`+5.8`) | Just Say No (`+2.9`) | Red/Yellow Rent (`+2.8`) | Repossession (`+3.7`) | Pass Go, Go Go! (`+2.2`) | Go Again (`+3.1`) |
| **6** | It's My Birthday (`+2.3`) | Rainbow Wild (`+2.9`) | Rainbow Wild (`+2.6`) | Yoink! (`+2.5`) | Any-color Double Rent (`+2.0`) | Just Say No (`+2.7`) |
| **7** | Light Blue/Brown Wild (`+2.2`) | Sly Deal (`+2.4`) | Pink/Orange Rent (`+2.5`) | Market Crash (`+2.3`) | Yoink! (`+1.6`) | Any-color Rent (`+2.3`) |
| **Also** | `$1M` is worst (`-4.1`) | House is worst (`-3.9`) | Just Say No `+1.1`, any-color Rent `-3.1` | Deal Breaker is 8th (`+2.0`), Rainbow Wild `-1.6` | Utility `-2.9` | |

**Why the values flip**

- **Deal Breaker** is the only card that takes a full set in Classic. No Mercy has several set-breakers and more Just Say Nos to stop yours.
- **Rainbow Wild** is a liability in No Mercy because Super Sly Deal sweeps up every Rainbow Wild, whichever color is called.
- **Any-color Rent** charges one player in Classic and every opponent in No Mercy. In 4P it goes from `-3.1` to `+2.3`.
- **Just Say No** drops from `+11.3` in Classic 2P to `+1.1 ± 0.7` in Classic 4P. One shield stops one of three rivals.

---

## 9. Practice: 37 puzzles

**Solve each puzzle before reading its row, because the last column gives the idea away.** The IDs match [src/puzzles.rs](src/puzzles.rs).

The project's tests check that the AI rates each answer clearly above every other move. That vouches for the answer in that position. It does not prove the general rule, so each row says what the evidence is.

**Short on time?** Start with these five. They cover confirmed rules in both editions and where shields stop:

1. `classic-jsn-two-sets` and `nomercy-jsn-two-sets`, then `nomercy-jsn-pay-yoink`: when to block, and when to pay from your Bank.
2. `classic-pay-one-big-bill`: one bill that covers the debt.
3. `classic-pay-lone-property`, then `classic-pay-cash-not-partial-prop`: when a property is the right payment, and when it is not.
4. `nomercy-settle-keep-go-again`: settle a Debt Chip with a small bill, not an extra turn.
5. `nomercy-go-again-last-play`: spend your last play on Go Again.

### Opening & Cash

| Puzzle ID | Title | Format | What it drills |
| --- | --- | --- | --- |
| `opening-hotel-cash` | The Hotel Is Money | Classic 2P | Bank the Hotel early. Observed: champions do in `97%` of 2P openings. |
| `opening-tax-cash` | Nothing to Tax | No Mercy 2P | Bank Tax Collector early. Observed: `82%` to `83%` of openings. |
| `opening-draw-first` | Look Before You Leap | Classic 2P | Draw before you commit. Observed: champions bank Pass Go `0%` to `1%` of the time. |
| `classic-4p-wait-not-lay` | Keep the Pair Hidden | Classic 4P | Hold properties at a Classic table of four. Benchmark: holding `+1.82`, laying `-2.35`. |
| `nomercy-4p-lay-loose` | Too Many Eggs in Hand | No Mercy 4P | Lay loose properties in No Mercy. Benchmark: holding loses `-1.50 ± 1.22`. |
| `nomercy-go-again-tempo` | Empty Your Hand First | No Mercy 2P | Start the extra turn with an empty hand and draw five, not two. Benchmark: Go Again is the #3 opening card (`+4.9`). |
| `nomercy-go-again-last-play` | Take the Extra Turn | No Mercy 2P | Rule A4. **Confirmed:** `+4.93` [`+4.32`, `+5.53`] overall (`+15.97` with one full set). |

### Just Say No & Tempo

| Puzzle ID | Title | Format | What it drills |
| --- | --- | --- | --- |
| `classic-jsn-two-sets` | Two Sets Each | Classic 2P | Classic Rule 1. **Confirmed:** `+4.63` in Classic, with the largest lift in 2P (`+7.0`). |
| `classic-jsn-double-shield` | Two Shields, One Big Threat | Classic 4P | Classic Rule 1 with a spare shield. **Confirmed:** `+4.63`. Compare the replay at seed `512770`, ply `146`. |
| `jsn-let-it-go` | Cheap Party | Classic 2P | The limit of Classic Rule 1: do not block small change your bank covers. Tactic, no measured rate. |
| `jsn-tough-luck` | Use It or Lose It | No Mercy 2P | Rule J1. **Confirmed:** `+26.12` [`+24.66`, `+27.58`] across 1,289 fresh positions (`+35.17` in 2P). |
| `nomercy-jsn-two-sets` | Guard Two Sets | No Mercy 2P | Rule J7. **Confirmed:** block set threats and Tough Luck naming Action (`+17.42` [`+15.49`, `+19.36`] on 2,000 fresh live-v1 2P games; `+8.67` [`+6.54`, `+10.81`] overall in planner confirmation), while letting bank and debt-chip attacks (Heist, Tax Collector, Unfair Trade, Forced Debt) through (`+8.63` [`+7.45`, `+9.81`]). |
| `nomercy-jsn-pay-rent` | Pay the Small Rent | No Mercy 4P | Rule J3. **Confirmed:** `+5.35` [`+4.79`, `+5.91`] (`+8.81` with two full sets). |
| `nomercy-jsn-pay-yoink` | Pay the Big Yoink | No Mercy 2P | Rule J4. **Confirmed:** `+3.89` [`+3.16`, `+4.63`] (`+5.99` in 2P). |
| `jsn-bait` | Bait the Shield | No Mercy 2P | Draw out a known shield before your winning steal. Tactic, no measured rate. |

### Debt & Gifts

| Puzzle ID | Title | Format | What it drills |
| --- | --- | --- | --- |
| `classic-pay-one-big-bill` | One Bill Covers It | Classic 3P | Classic Rule 2. **Confirmed:** `+2.46` overall, `+3.84` in Classic. |
| `classic-pay-preserve-bills` | Keep Your Small Bills | Classic 4P | Classic Rule 2 with several small bills. **Confirmed:** `+2.46` overall, `+3.84` in Classic. |
| `classic-pay-lone-property` | The Lonely Railroad | Classic 3P | Classic Rule 3. **Confirmed:** `+1.04` overall, `+1.30` in Classic. |
| `classic-pay-cash-not-partial-prop` | Not Enough Railroad | Classic 2P | The limit of Classic Rule 3: a property that leaves you short had a negative lift in the first batch. |
| `debt-poison-gift` | The Safest Gift | No Mercy 2P | Give a rent card that charges nothing. Observed: a usual champion gift. |
| `debt-no-finishers` | Do Not Finish Their Set | No Mercy 2P | Give a loose Railroad, not a two-card color. Observed: a usual champion gift. |
| `nomercy-settle-banked-action` | Nothing but a Dollar | No Mercy 2P | With no small bill to give, pick Go Again because they can only bank it. Compare Rule D4 (**Confirmed:** when you do hold a small bill, pay cash instead). |
| `nomercy-settle-keep-go-again` | Keep Your Extra Turn | No Mercy 4P | Rule D4. **Confirmed:** `+6.65` [`+5.51`, `+7.78`] (`+6.22` in 4P). |
| `nomercy-settle-keep-breaker` | Keep the Deal Breaker | No Mercy 2P | Rule D2. **Confirmed:** `+4.06` [`+3.40`, `+4.72`] (`+6.11` in 2P). |
| `debt-force-a-chip` | More Than They Own | No Mercy 2P | Charge more than they own. Observed: owing a chip while behind, `18.0%` come back, against `33.3%` debt-free. |

### Lethal & Free Flips

| Puzzle ID | Title | Format | What it drills |
| --- | --- | --- | --- |
| `lethal-free-flip` | The Free Move | Classic 2P | Check for a free flip before ending your turn. Observed: flips win `14.4%` of Classic 2P games. |
| `lethal-two-step` | Two Cards From Home | Classic 2P | Count your finishing cards before collecting money. Tactic, no measured rate. |
| `lethal-sweep` | Sweep for the Win | No Mercy 2P | A two-color wild answers to both of its colors. Tactic, no measured rate. |
| `nomercy-super-sly-rainbow` | Follow the Rainbows | No Mercy 3P | Rainbow Wilds go with any color called. Benchmark: Super Sly Deal is the #4 opening card (`+2.6`). |
| `classic-3p-race-not-police` | Win, Do Not Police | Classic 3P | Take your own win first. Benchmark: always attacking the leader loses `-3.00 ± 1.04`. |

### Reads & Table Targeting

| Puzzle ID | Title | Format | What it drills |
| --- | --- | --- | --- |
| `reads-unarmed` | The Unarmed Rival | No Mercy 3P | Attack the player who cannot hold a shield. Tactic, no measured rate. |
| `reads-count-the-hand` | Count the Hand | Classic 3P | Attack the shorter hand. In this position, a seven-card hand holds a shield more than one time in four. |
| `reads-name-the-category` | Name the Category | No Mercy 2P | Name Action with Tough Luck. Benchmark: always naming Money loses `-11.10 ± 1.37`. |

### Comebacks & Salvage

| Puzzle ID | Title | Format | What it drills |
| --- | --- | --- | --- |
| `salvage-repossess` | Two Sets Down | No Mercy 2P | Break their sets before building yours. Observed: `43.3%` come back with a big steal, `18.7%` without. |
| `salvage-one-sweep` | One Call, Two Sets | No Mercy 2P | Pick the color that breaks two sets at once. Observed: the same `43.3%` against `18.7%`. |
| `nomercy-unfair-trade-swap` | Swap the Bigger Bank | No Mercy 4P | Rule A5. **Confirmed:** `+4.18` [`+3.63`, `+4.72`] (`+6.36` in 2P, `+2.58` in 4P). |
| `salvage-right-target` | Pick Your Target | Classic 3P | The exception to "do not police": hit the leader when they are about to win. Tactic, no measured rate. |

---

## 10. Open questions

**Nothing in this section is advice yet.** Eight No Mercy forks (J1, J3, J4, J7, D2, D4, A4 and A5) have now passed fresh confirmation and moved into [section 3B](#3b-eight-confirmed-rules-for-no-mercy). The remaining questions from [ALPHA_DISCOVERIES.md](ALPHA_DISCOVERIES.md#the-forks) are still unconfirmed.

| Topic | The question | Status |
| --- | --- | --- |
| **1. Other Debt Chip gifts** (D1, D3, D5) | Is a rent card the creditor cannot use (D1), a property nobody collects (D3), or a Just Say No when you have no small bill (D5) better than the alternative? | **Not yet confirmed** |
| **2. Paying with a Shack** (P2) | If a Shack covers the bill, should you give it up instead of cash? The guess is no. | **Not yet confirmed** |
| **3. Fire a big steal now or keep it** (A2) | On your last play, should you use a sweep such as Super Sly Deal or Repossession, or hold it? | **Not yet confirmed** |
| **4. Who to hit at bigger tables** (T1 to T3) | When one rival alone has two sets, should your steals and charges go to them? Should you attack them instead of laying a property? This covers 3P and 4P in both editions. | **Not yet confirmed** |

A question becomes a rule only by passing [the fixed test](ALPHA_DISCOVERIES.md#the-test): discovery on one set of deals, a locked list, then one run on fresh deals with a 99% interval above zero.

---

## Appendix A. How strong are the AIs?

The numbers above come from two kinds of AI player:

- **The 1-Turn Planner** plans its whole turn. Its "champion" settings were tuned separately for each format over about 15 million or more paired games.
- **The Neural AI** adds a trained network to that planner and plays close moves out against sampled opponent hands.

An independent referee checked the rules over `1,040` full games and about `170,000` steps and found `0` violations.

### Neural AI against the tuned 1-Turn Planner

One Neural AI seat plays against planners in every other seat, on deals that no tuning or choice had used.

| Format | Deals | Win rate | Even share | Edge [95% interval] |
| --- | ---: | ---: | ---: | ---: |
| Classic 2P | 1,024 | `53.27%` | `50%` | `+3.27` [`+1.82`, `+4.72`] |
| Classic 3P | 512 | `45.96%` | `33.3%` | `+12.63` [`+10.54`, `+14.72`] |
| Classic 4P | 640 | `37.03%` | `25%` | `+12.03` [`+10.41`, `+13.66`] |
| No Mercy 2P | 1,024 | `60.06%` | `50%` | `+10.06` [`+8.19`, `+11.93`] |
| No Mercy 3P | 512 | `46.09%` | `33.3%` | `+12.76` [`+10.29`, `+15.23`] |
| No Mercy 4P | 640 | `37.46%` | `25%` | `+12.46` [`+10.76`, `+14.16`] |

The current version also searches its payments and looks further ahead in tight races. That adds `+0.33` [`+0.19`, `+0.46`], averaged over the six formats. [NEURAL_INSIGHTS.md](NEURAL_INSIGHTS.md) has the full record.

### Can you exploit the Neural AI?

**We have not found a way.** We bent the bot's own play seven ways that target its blind spots, tried thirteen playing styles, and none beat it on fresh deals. People have not been measured against it.

- **Do not hoard to surprise it.** Never laying a property until it completes a set loses `5.6` to `18.8` points across the six formats. Section 5 compares milder holding styles, between 1-Turn Planners.
- **Do not dump your action cards to dodge Tough Luck.** That loses `2.0` to `5.6` points.
- **Bluffing that you have no Just Say No** neither gains nor loses anything we could measure.

[NEURAL_INSIGHTS.md](NEURAL_INSIGHTS.md#can-a-player-exploit-dealfish) has every result.

### What tuning gave the 1-Turn Planner

| Format | Gain over untuned settings | What changed |
| --- | ---: | --- |
| Classic 2P | `+5.84 ± 0.72` | Pays debts with its hand in mind, values Just Say No more |
| Classic 3P | `+6.86 ± 0.90` | The same payment fix, plus faster play and earlier blocks when behind |
| Classic 4P | `+7.65 ± 0.84` | Protects its bank |
| No Mercy 2P | `+9.96 ± 0.85` | Uses Go Again better, builds a deeper bank, blocks earlier when behind |
| No Mercy 3P | `+7.04 ± 0.96` | Judges big turns better |
| No Mercy 4P | `+6.09 ± 0.89` | Hides its second set, values its hand more, holds loose properties less |

### Earlier networks that played without search

These came before the current Neural AI. They picked moves from the network alone.

| Format | Opponent | Games | Win rate | Edge over even |
| --- | --- | ---: | ---: | ---: |
| No Mercy 2P | Planner before final tuning | 2,000 | `54.15%` | `+4.15 ± 2.00` |
| No Mercy 2P | Tuned planner | 2,000 | `52.5%` | `+2.5 ± 2.0` |
| No Mercy 4P | Planner before final tuning | 2,000 | `24.1%` | `-0.9 ± 1.8` |
| No Mercy 4P | Tuned planner | 2,000 | `20.6%` | `-4.3 ± 1.7` |
| Classic 2P | Tuned planner | 2,000 | `44.8%` | `-5.2 ± 1.5` |

They read hidden hands better than plain card counting. On a scale where `0.5` is guessing and `1.0` is perfect, spotting a Just Say No scored `0.737` against `0.665` in No Mercy 2P, `0.713` against `0.660` in No Mercy 4P and `0.712` against `0.600` in Classic 2P.

---

## Appendix B. Running it yourself

```bash
cd projects/monopoly-deal
cargo test --release && cargo build --release

# Play against the AI with live coaching
./target/release/md-arena serve 8787

# Check the rules engine, then rerun the strategy studies
./target/release/md-arena verify
./target/release/md-arena study format no_mercy 2 6000 4 out.jsonl
./target/release/md-arena study situations classic 4 6000 4 out.jsonl
./target/release/md-arena study challenge classic 3 200 4 out.jsonl --rollouts 48 --only profile.json

# Tune the planner again (resumable)
python3 -m python.hillclimb.cli all --passes 1 --threads 4 --bin target/release/md-arena --workdir ./hillclimb_out
python3 -m python.hillclimb.cli report --workdir ./hillclimb_out

# Train and test a network: export, pretrain, self-play, evaluate
./target/release/md-arena export-suphx no_mercy 2 15000 8 ./suphx_out/nm2.suphx --max-actions 128
python3 -m python.suphx.cli pretrain --data ./suphx_out/nm2.suphx --out ./suphx_out/nm2-pretrain
python3 -m python.suphx.cli ppo --init ./suphx_out/nm2-pretrain/best.pt --out ./suphx_out/nm2-ppo
python3 -m python.suphx.cli eval --checkpoint ./suphx_out/nm2-ppo/best.pt --data ./suphx_out/nm2.suphx --out ./suphx_out/nm2-eval
```

To replay a position from section 3, see [how to reproduce the measurements](NEURAL_INSIGHTS.md#how-to-reproduce-the-measurements). You need the network file for that format. Full rules are in [RULES_SPEC.md](RULES_SPEC.md).
