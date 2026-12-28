# DealFish model audit

**Playing close moves out against sampled opponent hands made DealFish stronger in every format.** Head to head against the previous version it gained about 4 points in No Mercy 2P, No Mercy 4P and Classic 4P, and 2 points in Classic 2P. Single decisions stay under 35 ms in the browser at p95. Full rounds of rival turns are slower than the 60 ms target. The first section covers all six shipped networks. The sections from "What drives a move" onward describe the version before that search, which the benchmark calls `previous`.

## The six shipped networks

Every number is on seeds that no fit or choice used. DealFish takes one seat and the tuned Apex Champion the rest, so even is 50% in 2P, 33.3% in 3P and 25% in 4P. Intervals treat each deal as one observation. Brier is for the win odds the player sees, over every real choice.

| Format | Deals (seeds from) | Win rate | Edge over even, pp [95% CI] | Brier (seeds from) |
|---|---:|---:|---:|---:|
| Classic 2P | 1,024 (360000) | 53.27% | +3.27 [+1.82, +4.72] | .175 (360000) |
| Classic 3P | 512 (380000) | 45.96% | +12.63 [+10.54, +14.72] | .195 (380000) |
| Classic 4P | 640 (300000) | 37.03% | +12.03 [+10.41, +13.66] | .182 (320000) |
| No Mercy 2P | 1,024 (360000) | 60.06% | +10.06 [+8.19, +11.93] | .190 (360000) |
| No Mercy 3P | 512 (380000) | 46.09% | +12.76 [+10.29, +15.23] | .208 (380000) |
| No Mercy 4P | 640 (300000) | 37.46% | +12.46 [+10.76, +14.16] | .193 (320000) |

The 4P rows predate the wild-flip rule below, which changed neither format measurably.

### 3P networks

The 3P networks first ran on 512 deals from seed 350000, before their odds were fitted: Classic won 48.89%, +15.56 [+13.32, +17.80], and No Mercy 48.50%, +15.17 [+12.74, +17.60]. The second run above came out lower, so expect an edge of 12 to 15 points. Played alone, without planner or search, both networks only match Apex, at 33.4% and 32.9%. The planner and search supply the edge. On the same deals from 380000 the version before the reply search won less: the search adds 4.49 points in Classic [+1.96, +7.03] and 4.23 in No Mercy [+1.34, +7.12].

They shipped without fitted odds and were too modest: on seeds from 380000 the Classic bot forecast 35.0% on average and won 46.3% of the time, No Mercy 36.9% against 46.1%. We fitted a slope of 1.25 and an offset of 0.75 on 480 development deals per edition from seed 620000. Both editions picked the same pair. The change below is on the untouched deals. It moves the odds shown, never the move.

| Format | Brier, before → after | Change [95% CI] | First look, before → after | Change [95% CI] |
|---|---:|---:|---:|---:|
| Classic 3P | .21054 → .19522 | −.0153 [−.0203, −.0105] | .21519 → .19867 | −.0165 [−.0216, −.0116] |
| No Mercy 3P | .21773 → .20807 | −.0097 [−.0159, −.0037] | .22147 → .21084 | −.0106 [−.0170, −.0048] |

### Retrained 2P networks, rejected

We trained a second version of both 2P networks on DealFish's own games. Neither earned its place, so the first versions still ship.

| Network | Against | Deals (seeds from) | Paired difference, pp [95% CI] |
|---|---|---:|---:|
| No Mercy 2P v2 | v1 | 1,024 (360000) | +1.90 [+0.08, +3.73] |
| No Mercy 2P v2, confirmation | v1 | 1,024 (370000) | +0.88 [−0.88, +2.63] |
| Classic 2P v2 | v1 | 1,024 (360000) | +0.29 [−1.14, +1.73] |

No Mercy v2 looked better on its first run by a hair, so we fixed one confirmation run in advance. It won 1042 of 2,048 games (50.88%), which is no evidence of a gain. Brier scores were level: .189 for v2 against .190 for v1 in No Mercy, .176 against .175 in Classic.

## Just Say No decisions

DealFish already looks ahead when it decides whether to play Just Say No: the search below treats it like any other close choice. Only debt payments skip it. We tested whether a different rule does better, and **nothing did, so the bot is unchanged**.

Each rule replaced DealFish's own on these decisions alone, in one seat at a time, against the current DealFish in the others. Figures are paired differences in pp with 95% intervals, on seeds from 390000 that nothing else had used.

| Format | Deals | Look-ahead off | 32 deals, looser bar | CFR+ on top |
|---|---:|---:|---:|---:|
| Classic 2P | 1,024 | −1.32 [−1.96, −0.68] | −0.29 [−0.87, +0.28] | −0.34 [−0.71, +0.03] |
| Classic 3P | 512 | −1.37 [−2.20, −0.54] | +0.13 [−0.74, +1.00] | −0.59 [−1.17, −0.00] |
| Classic 4P | 512 | −0.54 [−1.21, +0.13] | −0.39 [−1.17, +0.39] | −0.05 [−0.14, +0.05] |
| No Mercy 2P | 1,024 | −1.81 [−2.66, −0.95] | +0.34 [−0.44, +1.12] | −1.61 [−2.51, −0.71] |
| No Mercy 3P | 512 | −1.04 [−1.94, −0.14] | +0.13 [−1.03, +1.29] | −1.30 [−2.16, −0.44] |
| No Mercy 4P | 512 | −0.88 [−1.70, −0.06] | −0.10 [−0.95, +0.76] | −0.44 [−1.02, +0.14] |

- **Look-ahead off** plays the planner's and network's first choice. It lost in every format, clearly in five of six. That is what the current search is worth.
- **32 deals, looser bar** samples twice as many deals and lets a rival choice win on half a standard error plus 2% of the score gap. Every interval includes zero.
- **CFR+ on top** lets the small equilibrium solver in `cfr_micro.rs` overrule DealFish. It never helped, and clearly lost in Classic 3P, No Mercy 2P and No Mercy 3P. It knows the Just Say No stack but not the rest of the table.

Win forecasts at these decisions do not change the verdict. The table gives the Brier score, current → variant. The current score differs between columns because a game stops counting towards it once the two rules part ways. Turning look-ahead off and adding CFR+ sometimes forecast slightly better, but each comes with a loss of strength.

| Format | Look-ahead off | 32 deals, looser bar | CFR+ on top |
|---|---:|---:|---:|
| Classic 2P | .1656 → .1702 | .1703 → .1711 | .1685 → .1728 |
| Classic 3P | .2007 → .1969 | .2048 → .2066 | .1994 → .1956 |
| Classic 4P | .1792 → .1756 | .1893 → .1898 | .1807 → .1809 |
| No Mercy 2P | .2113 → .2138 | .2060 → .2046 | .2071 → .2114 |
| No Mercy 3P | .2072 → .2050 | .2094 → .2139 | .2065 → .2042 |
| No Mercy 4P | .1921 → .1852 | .1896 → .1881 | .1942 → .1921 |

On development seeds from 655000 (512 deals in 2P, 256 in 3P and 4P) we also tried two other ideas. Searching even when the choice is not close changed at most 14 games in any format and gained nothing. Playing the whole Just Say No stack out as a minimax, with the network judging each end, also gained nothing we could measure and took about three times as long or more. CFR+ had already lost there in No Mercy. We ran it on the untouched seeds anyway to settle the question.

## Opponent-reply search

When the leading move has close rivals, DealFish plays up to four of them out in 16 sampled deals until its own next turn, then asks the network's win head who is ahead. Every candidate meets the same sampled hands and the same reply noise, so the comparison is paired. The planner's choice stands unless a rival leads by 1 point plus one standard error plus 5% of its score gap. Samples use public information only, with a seed taken from the visible table. Payments skip the search. A leading wild flip does not: it meets the closest real plays, and always at least the best one, in the same deals. The Classic 2P veto and the one-world tactical bonus are gone.

### Held-out strength

These runs predate the wild-flip rule below.

The search settings were fixed on development seeds, then run once on seeds from 300000. Each deal rotates DealFish through every seat. Intervals treat each deal as one observation.

| Format | Deals | Against | Wins | Paired difference, pp [95% CI] | ΔElo |
|---|---:|---|---:|---:|---:|
| Classic 2P | 1,024 | previous | 1036/2048 | +0.59 [−0.86, +2.03] | +4 |
| Classic 4P | 640 | previous | 742/2560 | +3.98 [+2.51, +5.46] | +35 |
| No Mercy 2P | 1,024 | previous | 1106/2048 | +4.00 [+2.29, +5.72] | +28 |
| No Mercy 4P | 640 | previous | 745/2560 | +4.10 [+2.59, +5.61] | +36 |
| Classic 2P | 1,024 | Apex | 1101/2048 | +3.76 [+2.25, +5.27] | +26 |
| Classic 4P | 640 | Apex | 948/2560 | +12.03 [+10.41, +13.66] | +99 |
| No Mercy 2P | 1,024 | Apex | 1247/2048 | +10.89 [+9.07, +12.71] | +77 |
| No Mercy 4P | 640 | Apex | 959/2560 | +12.46 [+10.76, +14.16] | +102 |

The first Classic 2P run could not tell the two versions apart. Development runs pointed to a gain near 2 points, too small for 1,024 deals to show. We therefore fixed one larger run in advance, 4,096 unused deals from seed 310000, with the same playing code. It gave 4265/8192 wins, **+2.06 [+1.36, +2.76]**. Both runs together give about +1.8 [+1.1, +2.4]. The larger run was chosen after seeing the first, so read the pooled figure with that in mind.

### Wild flips

DealFish used to flip wilds back and forth until its 11 free moves ran out. In one Classic 4P game (seed 700003) 54 of its 83 moves were flips, 49 of them back to a layout it had just left. Now a wild that has moved stays put until a play uses the table, unless moving it makes a set the player has not had since. Bots, coaching and the planned turn all follow this. The same game has 8 flips in 44 moves and none go back.

Pinning wilds this way cost No Mercy 2P 1.86 points [−3.32, −0.39] on 1,024 held-out deals. There the bot now flips freely in thought until a real play leads, then moves straight to that layout. The table shows the current version head to head with the one before the rule.

| Format | Deals | Seeds from | Wins | Paired difference, pp [95% CI] |
|---|---:|---:|---:|---:|
| Classic 2P | 1,024 | 330000 | 1033/2048 | +0.44 [−0.22, +1.10] |
| Classic 4P | 640 | 330000 | 629/2560 | −0.43 [−1.71, +0.85] |
| No Mercy 2P | 1,024 | 340000 | 1013/2048 | −0.54 [−1.70, +0.62] |
| No Mercy 4P | 640 | 330000 | 653/2560 | +0.51 [−0.60, +1.61] |

No format shows a measurable loss, though a loss of about a point in No Mercy 2P or Classic 4P is still possible. Against fixed opponents on the same seeds, with 512 deals in 2P and 320 in 4P, paired difference in pp:

| Format | Against `previous`, before → after | Against Apex, before → after |
|---|---:|---:|
| Classic 2P | +2.25 → +2.64 | +0.98 → +2.25 |
| Classic 4P | +5.00 → +4.30 | +12.34 → +10.70 |
| No Mercy 2P | +3.03 → +2.44 | +12.60 → +12.11 |
| No Mercy 4P | +3.98 → +3.52 | +12.34 → +12.81 |

Each of these has a 95% interval of about ±2 to ±2.6.

### Win forecasts

The stronger bot wins more often than the old calibration assumed, which raised its Brier score by up to 0.012 on the first held-out seeds. We refitted slope and offset on development seeds from 620000. This changes the odds shown and never the move. The table uses untouched seeds from 320000 against Apex, with 512 deals in 2P and 256 in 4P. "First look" counts each position once, so repeated wild flips do not pile up.

| Format | Brier, previous → new | First look, previous → new |
|---|---:|---:|
| Classic 2P | .17540 → .17865 | .18953 → .18056 |
| Classic 4P | .18024 → .18183 | .18247 → .18453 |
| No Mercy 2P | .19445 → .19237 | .18908 → .18203 |
| No Mercy 4P | .19630 → .19277 | .20192 → .19905 |

### Browser speed

Measured with `engine_latency.mjs` in Node on an idle Mac, 12 games per format, p95 in ms. The first four columns time one coached look. A coached step is what the page waits for: grading the move, the rivals' replies and the next look. A full round is a coached step in which rivals play whole turns. Arrows run from the engine before the flip rule to the current one.

| Format | Opening | Midgame | Late game | Reaction | Every coached step | Full round |
|---|---:|---:|---:|---:|---:|---:|
| Classic 2P | 9.1 | 15.9 | 18.0 | 4.0 | 44.5 → 41.3 | 96.0 → 67.5 |
| Classic 4P | 10.5 | 16.1 | 10.0 | 4.2 | 38.2 → 88.3 | 201.4 → 151.1 |
| No Mercy 2P | 8.3 | 22.7 | 18.0 | 6.4 | 19.4 → 29.1 | 34.4 → 61.0 |
| No Mercy 4P | 10.8 | 12.4 | 6.1 | 6.5 | 52.7 → 66.0 | 92.5 → 95.2 |

Classic 4P steps look slower only because the quick ones are gone: the same 12 games went from 1,741 steps to 537, and rounds got faster. No Mercy 2P did get slower, because it thinks several layouts through before it moves a wild. Every format now misses 60 ms for a full round. The engine runs in a worker, so the page stays responsive.

A later run covered all six networks, again 12 games each, but on a Mac that was busy with other work. Coached steps were slower across the board and the previous build was just as slow side by side, so compare within this table only. Reactions stay under 15 ms.

| Format, p95 ms | Opening | Midgame | Late game | Reaction | Every coached step | Full round |
|---|---:|---:|---:|---:|---:|---:|
| Classic 2P | 12.2 | 22.3 | 22.2 | 5.5 | 55.8 | 104.1 |
| Classic 3P | 15.5 | 23.7 | 21.3 | 8.9 | 110.6 | 140.3 |
| Classic 4P | 15.1 | 24.8 | 13.7 | 6.0 | 128.7 | 205.2 |
| No Mercy 2P | 14.0 | 31.5 | 27.6 | 8.5 | 44.0 | 80.3 |
| No Mercy 3P | 13.0 | 18.5 | 17.3 | 9.4 | 62.3 | 93.9 |
| No Mercy 4P | 15.9 | 18.3 | 8.7 | 10.2 | 100.7 | 139.2 |

### What did not work

- **Rating plays as if no wild could move, in every format.** Classic 2P keeps this. In No Mercy 2P it scored −3.00 [−5.91, −0.09] against the version with free flipping on 300 development deals.
- **Looser flip rules.** Letting a wild move on once, or anywhere it had not been, scored the same as not letting it move on at all: −0.50, −0.42 and −0.33 against free flipping, each ±1.9, on 600 development deals of No Mercy 2P. We kept the strictest rule because it is the easiest to follow, and added the look-ahead described above.
- **More sampled hands.** In Classic 2P, 32 worlds scored +2.57 against +1.97 for 16 on 1,500 development deals. The difference is within noise and costs about 40% more time.
- **Fewer sampled hands.** Eight worlds still missed the 60 ms target for a full round of rivals in three formats.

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

## Seat-rotated matches before the search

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
target/release/md-arena dealfish-bench no_mercy 2 1024 2 --model "$MODEL" --seed 300000 --opponent previous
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

The retained adjustment evaluated up to three close plays before free flips, from behind. Candidates share one world sampled from public evidence. Only successors where the same seat still decides receive a neural value adjustment. A different player taking control leaves the evaluation to Apex. Value changes are capped at one logit before weighting. The risk terms use predicted blocks, steals, set theft, tempo and wild cards. Tempo and wilds proxy pressure on a small bank. There is no dedicated charge head. The lethal override remains in force.

We fitted a coarse logit calibration grid on the development decisions, with slopes 0.5, 0.75 and 1 and offsets from −0.75 through +0.75 in steps of 0.25. Settled lines bypass calibration.

## Reading the probes

Each model played 16 games starting at seed 51000, rotating the hybrid seat against Apex. Both policies were queried at each seat. The sample excludes forced actions and main-turn choices after a free flip until the play budget resets the flip allowance. Ahead means only the actor has two sets. Behind means the actor has fewer than two while a rival has two.

The tool zeroes one group at a time across 226 populated observation slots (30 trailing slots are reserved), 64 belief channels and 64 action features. It reports mean absolute win shift, changes in the top policy choice with identical cards treated as equivalent, and total variation across the full policy. Zeroing can produce unfamiliar inputs. A large shift measures model sensitivity and does not estimate the benefit of acquiring a card.

## Live coaching

These timings predate the search.

| Model | Native coach construction, mean ms | WASM opening, mean / p95 ms |
|---|---:|---:|
| Classic 2P | .729 | 1.785 / 2.882 |
| Classic 4P | .834 | 1.858 / 2.617 |
| No Mercy 2P | .740 | 1.662 / 2.273 |
| No Mercy 4P | .812 | 1.992 / 2.717 |

Coach construction was timed after rating in the explanation games. The WASM test used Node with SIMD enabled and timed the full new-game call with coaching, excluding model loading and JavaScript parsing. Each format used seeds 1–20 to warm up and 21–120 to measure. These opening timings do not bound complex late turns.

Four group masks rescore the top two choices and their identical copies. Unshown action logits and the planner and tactical terms stay fixed. The coach recomputes the pooled policy and calibrated move odds. Each signed impact is the original probability minus the masked probability. These overlapping effects need not add up. Other moves, settled positions and games without a matching model show the planner difference against the strongest alternative, or against even odds for a forced play.

Blocked odds use the planner's cancelled-action branch with cards and plays spent. For a multi-target effect this models losing the whole effect. It is a stress case, since individual targets can block separately. Tags describe exposure, and a predicted shield does not establish that anyone holds one.
