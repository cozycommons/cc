# DealFish model audit

The clearest gain is better win forecasting in all four formats. The games do **not** establish an overall playing-strength increase. In 4P Classic the hybrid gained two wins across 1,280 games, and the other three formats matched the original win counts.

## What drives a move

Across 6,073 decisions, **rival set progress was the strongest win signal when behind in every model**. When ahead, own progress dominated three models. No Mercy 4P instead relied most on the unseen-card tracker, which shifted the win estimate by 35.195 percentage points, versus 26.184 for own sets. In that format, removing debt information moved the estimate by 14.618 points when ahead and 5.946 when behind.

| Model | Choices (ahead / behind) | Largest win shift ahead, pp | Largest win shift behind, pp | Most top-choice changes ahead | Most top-choice changes behind |
|---|---:|---:|---:|---|---|
| Classic 2P | 1,081 (125 / 135) | Own sets 65.839 | Rival sets 60.551 | Set and wild tactics 51.20% | Rival sets 55.56% |
| Classic 4P | 2,157 (61 / 124) | Own sets 35.015 | Rival sets 26.160 | Set and wild tactics 59.02% | Set and wild tactics 48.39% |
| No Mercy 2P | 1,120 (90 / 80) | Own sets 32.352 | Rival sets 41.808 | Set and wild tactics 48.89% | Action type 47.50% |
| No Mercy 4P | 1,715 (58 / 110) | Unseen threats 35.195 | Rival sets 10.330 | Set and wild tactics 39.66% | Money and payments 34.55% |

**The JSN prediction has little direct influence on the neural policy.** Zeroing the two JSN belief channels per opponent never changed the top action in the ahead or behind samples. In No Mercy 2P, masking JSN card counts instead changed 16.67% of choices ahead and 3.75% behind. The win head reads the trunk directly, so belief-only and action-only masks have exactly zero direct win impact. The hybrid uses the beliefs explicitly in its risk adjustment.

## Do disagreements pay off?

The raw neural pick differed from Apex on 2,935 choices. After planning, 2,389 disagreements remained. We sampled one disagreement uniformly per type per game, cloned the original deal, changed only the first move and used Apex at every seat thereafter. Of 593 pairs, **26 favored the hybrid and 28 favored Apex**. Both branches won 178 times and neither won 361 times. The sample weights rare motifs more heavily than their frequency in play.

| Model | Hybrid disagreements | Pairs | Hybrid wins | Apex wins | Hybrid only / Apex only |
|---|---:|---:|---:|---:|---:|
| Classic 2P | 375 | 112 | 51 | 52 | 2 / 3 |
| Classic 4P | 925 | 155 | 44 | 47 | 7 / 10 |
| No Mercy 2P | 481 | 152 | 74 | 73 | 6 / 5 |
| No Mercy 4P | 608 | 174 | 35 | 34 | 11 / 10 |

Of 826 disagreements involving a wild flip, only one of 64 sampled pairs changed the actor's win result. Counting only changes in the actor’s result, banking instead of laying went 1–0 on 42 pairs. Laying instead of banking went 3–4 on 44 pairs. Attacking into at least 20% predicted JSN risk went 1–3 on 55 pairs, possible bait 0–0 on 3, holding a wild 2–2 on 45, debt settlement 3–1 on 20 and pushing for a five-card refill 0–1 on 4. These samples are too small to prescribe a strategy.

## Seat-rotated matches against Apex Champion

Each pair of numbers runs from original to retained hybrid. Alpha and beta below identify disjoint batches. Alpha starts at seed 90000 with 192 deals. Beta starts at 130000 with 192 deals in 2P and 128 deals in 4P. There were no draws.

| Format and batch | Wins | Win % ± 95% half-width, pp | Estimated ΔElo | Salvage wins | Brier | Native ms |
|---|---:|---:|---:|---:|---:|---:|
| Classic 2P alpha | 189 → 189 /384 | 49.22 ± 3.35 → 49.22 ± 3.35 | −5.4 → −5.4 | 46 → 46 /201 | .16418 → .16340 | 1.011 → 1.090 |
| Classic 2P beta | 206 → 206 /384 | 53.65 ± 3.28 → 53.65 ± 3.28 | +25.4 → +25.4 | 38 → 38 /184 | .16246 → .16143 | 1.225 → 1.124 |
| Classic 4P alpha | 253 → 252 /768 | 32.94 ± 3.09 → 32.81 ± 3.10 | +67.4 → +66.3 | 64 → 63 /316 | .21219 → .18821 | 1.079 → 1.299 |
| Classic 4P beta | 168 → 171 /512 | 32.81 ± 3.43 → 33.40 ± 3.53 | +66.3 → +70.9 | 36 → 39 /188 | .19780 → .18510 | 1.233 → 1.212 |
| No Mercy 2P alpha | 217 → 217 /384 | 56.51 ± 4.27 → 56.51 ± 4.27 | +45.5 → +45.5 | 62 → 62 /171 | .19901 → .19620 | .654 → .902 |
| No Mercy 4P alpha | 236 → 236 /768 | 30.73 ± 2.94 → 30.73 ± 2.89 | +49.6 → +49.6 | 68 → 68 /259 | .19220 → .19110 | .634 → .815 |

In Classic 2P the development winner fell to 186 wins on alpha. Restricting tactical changes to comeback positions yielded 205 wins on beta. We therefore keep the original choice in Classic 2P whenever the tactical reranking disagrees. The final Classic 2P figures are rechecks on those batches after that decision. In Classic 4P both batches used the same comeback adjustment. The intervals describe performance against Apex, not the difference between versions.

## How to reproduce the measurements

Build with `cargo build --release --bin md-arena`. Set `MODEL` to a matching local MDSW1 export. The four int8 exports have 384 hidden units, four residual blocks and a 192-wide action projection.

```sh
target/release/md-arena dealfish-bench no_mercy 2 192 2 --model "$MODEL" --seed 90000 --baseline
target/release/md-arena dealfish-bench no_mercy 2 192 2 --model "$MODEL" --seed 90000
target/release/md-arena dealfish-explain no_mercy 2 16 --model "$MODEL" --seed 51000 --out report.md
```

Each deal rotates DealFish through every seat against the same tuned Apex Champion opponents. The 95% intervals use the standard error across independent deal averages. Elo is an approximate field-relative conversion of win odds, `400 log10((players − 1) × wins / losses)`. Draws count as non-wins. Salvage counts a game once if the bot faced a choice below two sets while a rival had two. Brier is mean squared error across all non-forced DealFish decisions against the eventual binary result. Long games and repeated free flips carry more weight here. Latency times the rating call only, with machine load varying between runs.

## Development sweep

Each entry counts wins in 64 seat-rotated deals from seed 20000.

| Variant | Classic 2P /128 | Classic 4P /256 | No Mercy 2P /128 | No Mercy 4P /256 |
|---|---:|---:|---:|---:|
| Original policy blend | 63 | 99 | 76 | 89 |
| Full tactical weight, including a repeated-flip penalty | 63 | 76 | 70 | 79 |
| 35% tactical weight | 64 | 84 | 72 | 89 |
| Skip flips, favor draws and refills | 65 | 87 | 72 | 85 |
| Same adjustment only from behind, half strength | 63 | 99 | 76 | 90 |

The retained search evaluates up to three close plays before free flips, from behind. Candidates share one world sampled from public evidence. Only successors where the same seat still decides receive a neural value adjustment. A different player taking control leaves the evaluation to Apex. Value changes are capped at one logit before weighting. The risk terms use predicted blocks, steals, set theft, tempo and wild cards. Tempo and wilds proxy pressure on a small bank. There is no dedicated charge head. The lethal override remains in force.

We fitted a coarse logit calibration grid on the development decisions, with slopes 0.5, 0.75 and 1 and offsets from −0.75 through +0.75 in steps of 0.25. Settled lines bypass calibration.

## Reading the probes

Each model played 16 games starting at seed 51000, rotating the hybrid seat against Apex. Both policies were queried at each seat. The sample excludes forced actions and main-turn choices after a free flip until the play budget resets the flip allowance. Ahead means only the actor has two sets. Behind means the actor has fewer than two while a rival has two.

The tool zeroes one group at a time across 226 populated observation slots (30 trailing slots are reserved), 64 belief channels and 64 action features. It reports mean absolute win shift, changes in the top policy choice with identical cards treated as equivalent, and total variation across the full policy. Zeroing can produce unfamiliar inputs. A large shift measures model sensitivity and does not estimate the benefit of acquiring a card.

## Live coaching

| Model | Native coach construction, mean ms | WASM opening, mean / p95 ms |
|---|---:|---:|
| Classic 2P | .729 | 1.785 / 2.882 |
| Classic 4P | .834 | 1.858 / 2.617 |
| No Mercy 2P | .740 | 1.662 / 2.273 |
| No Mercy 4P | .812 | 1.992 / 2.717 |

Coach construction was timed after rating in the explanation games. The WASM test used Node with SIMD enabled and timed the full new-game call with coaching, excluding model loading and JavaScript parsing. Each format used seeds 1–20 to warm up and 21–120 to measure. These opening timings do not bound complex late turns.

Four group masks rescore the top two choices and their identical copies. Unshown action logits and the planner and tactical terms stay fixed. The coach recomputes the pooled policy and calibrated move odds. Each signed impact is the original probability minus the masked probability. These overlapping effects need not add up. Other moves, settled positions and games without a matching model show the planner difference against the strongest alternative, or against even odds for a forced play.

Blocked odds use the planner's cancelled-action branch with cards and plays spent. For a multi-target effect this models losing the whole effect. It is a stress case, since individual targets can block separately. Tags describe exposure, and a predicted shield does not establish that anyone holds one.
