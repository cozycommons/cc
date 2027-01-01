# DealFish model audit

**Playing close moves out against sampled opponent hands made DealFish stronger in every format.** Head to head against the previous version it gained about 4 points in No Mercy 2P, No Mercy 4P and Classic 4P, and 2 points in Classic 2P. Single decisions stay under 35 ms in the browser at p95. Full rounds of rival turns are slower than the 60 ms target. Gen 1 adds a small further gain on top. Gen 2A, the second section, passed its held-out test and is the default. The section before it covers eight repairs that did not help and the odds it now shows. The section after Gen 1 covers all six shipped networks. The sections from "What drives a move" onward describe the version before that search, which the benchmark calls `previous`.

## Can a player exploit DealFish?

**We found no habit or playing style that beats the shipped bot, so the bot is unchanged.** One seat kept DealFish's own play and bent it one way. The shipped bot held every other seat. Figures are paired edges over even in pp, a deal is one observation, and bold means the 95% interval excludes zero. A person can still win by other means: this rules out only what is listed here.

### Habits taken from the bot's blind spots

The bot assumes you would have laid a property that fits your table, almost always names Action with Tough Luck, and seldom blocks Heist, Forced Debt or Market Crash. Playing around that costs more than it gains.

| Habit | `h2h` switch | Classic 2P / 3P / 4P | No Mercy 2P / 3P / 4P |
|---|---|---:|---:|
| Never lay a property that completes nothing | `hide=0` | **−11.9** / **−5.6** / **−8.8** | **−18.8** / **−10.6** / **−11.3** |
| The same, once you hold a full set | `hide=1` | **−8.2** / −0.6 / **−2.2** | **−4.3** / −1.7 / +0.2 |
| Hold every property for one winning turn | `ambush` | **−18.4** / **−6.9** / **−10.0** | **−19.1** / **−10.8** / **−11.0** |
| Let a set breaker through to look unarmed | `bluff=0.5` | 0.0 / +0.2 / −0.2 | 0.0 / +0.2 / +0.1 |
| Lean to attacks it seldom blocks | `unblocked=0.3` | n/a | +0.2 / −0.4 / −1.1 |
| Use up action cards before Tough Luck | `strip=0.3` | n/a | −2.0 / **−5.6** / **−2.9** |
| Lean to stealing from a rival with two sets | `pounce=0.3` | +0.2 / +0.1 / −0.4 | 0.0 / −0.1 / **−0.6** |

These used 160 to 512 development deals per format from seeds 1500000 and 1510000. `hide=0` is a blanket rule. It does not say that holding a given card is wrong.

### Repairs that did not help

- **Quicker Just Say No with two sets (`shield=0.3`):** **−0.5** in Classic 2P and between −0.1 and +0.1 elsewhere. The stronger `shield=1` lost **−0.8** in Classic 2P and 3P. The Classic rule below holds in contested positions, but a blanket lean overshoots.
- **Last-play Go Again (`a4`) outside No Mercy 2P:** +0.2 in 3P and **−0.8** in 4P.
- **Two-set guard (`j7big4`) outside No Mercy 2P:** +0.1 in 3P and 4P.

### Playing styles

Thirteen reweighted planners and three search settings played 192 to 320 deals per format from seed 1520000. Of 92 results, five were clearly positive, where chance alone should give two or three. The leads went to 512 to 1,024 new deals from seed 1530000, alone and combined, and none was clear there. Caring less about rival boards (`style=solo`) had led in all six formats and fell to between −1.1 and +0.3. Valuing one's own hand more (`style=keeper`) stayed near +1 in all three No Mercy formats, so it alone went to a locked test.

### The locked test: failed

The rules were committed before any of its deals were played.

- **Candidate:** `live+style=keeper` in No Mercy only. DealFish values the cards in its own hand 1.25 times as much (`hand_value_scale`, capped at 1.8). Nothing else changes.
- **Deals:** 4,096 per table size from seed 1700000, one look, against the shipped bot in every other seat.
- **Pass:** the mean edge over the three tables has a 95% interval above zero. It then ships at each table whose own edge is above zero.
- **Odds:** refit a table if its Brier score rises by more than .002.

| Format | Deals | Edge over even, pp [95% CI] |
|---|---:|---:|
| No Mercy 2P | 4,096 | −0.16 [−0.91, +0.59] |
| No Mercy 3P | 4,096 | −0.09 [−0.73, +0.55] |
| No Mercy 4P | 4,096 | −0.24 [−0.73, +0.25] |
| **Mean** | | **−0.16 [−0.53, +0.20]** |

The style does not ship. Two rounds near +1 were luck, so judge any style by a locked run.

To test another, add it to `h2h`. `live` is the shipped engine, `style=NAME` a preset and `tune=FIELD*TIMES` scales one planner weight:

```sh
target/release/md-arena h2h no_mercy 2 512 4 --model "$MODEL" --base live --champ live+hide=1 --champ live+tune=opp_table_weight*0.65 --seed 1800000
```

## Eight planner repairs and a new fit for the odds

**The repairs did not make Gen 2A stronger, so they stay off. The odds it shows are now fitted to equal opponents, and every format forecasts better.**

### The repairs

Eight faults in the planner and its playouts were repaired behind four switches. Each one plays its position correctly in a unit test. We then asked whether any switch wins more games against Gen 2A: 512 development deals per format from seed 430000, paired edge over even in pp with 95% intervals.

| Switch | Classic 2P | Classic 4P | No Mercy 2P | No Mercy 4P | Mean | Brier change, Classic 2P / 4P / No Mercy 2P / 4P | Time per decision |
|---|---:|---:|---:|---:|---:|---:|---:|
| `last_block` | 0.00 ± 0.00 | 0.00 ± 0.00 | +0.59 ± 0.86 | +0.29 ± 0.61 | **+0.22 ± 0.26** | .0000 / .0000 / −.0031 / +.0009 | 0% to +1% |
| `plan_cards` | 0.00 ± 0.00 | 0.00 ± 0.14 | 0.00 ± 0.90 | +0.54 ± 1.64 | +0.13 ± 0.47 | .0000 / −.0002 / −.0019 / +.0010 | −1% to 0% |
| `false_wins` | −0.98 ± 1.46 | −0.20 ± 1.56 | +0.49 ± 1.89 | −0.10 ± 1.58 | −0.20 ± 0.81 | +.0020 / +.0010 / +.0021 / −.0064 | −9% to +2% |
| `go_again` | | | −0.59 ± 1.21 | −0.24 ± 0.80 | −0.42 ± 0.72 | −.0014 / +.0005 (No Mercy) | +1% |
| `last_block` + `plan_cards` | 0.00 ± 0.00 | 0.00 ± 0.14 | +0.39 ± 1.15 | +0.44 ± 1.59 | +0.21 ± 0.49 | .0000 / −.0002 / −.0045 / +.0009 | −1% to +1% |

No interval clears zero. `last_block` had the best mean and never lost, and adding `plan_cards` gained nothing, so we locked `last_block` alone before playing any held-out deal: 2,048 deals per format from seed 630000.

| Format | Win rate | Edge over even, pp [95% CI] | Games changed | Brier, Gen 2A → `last_block` | Native ms per decision |
|---|---:|---:|---:|---:|---:|
| Classic 2P | 50.00% | +0.00 [+0.00, +0.00] | 0.0% | .1859 → .1859 | 5.49 → 5.51 |
| Classic 3P | 33.32% | −0.02 [−0.05, +0.02] | 0.3% | .1864 → .1863 | 6.63 → 6.66 |
| Classic 4P | 24.98% | −0.02 [−0.10, +0.05] | 0.8% | .1614 → .1613 | 4.86 → 4.86 |
| No Mercy 2P | 49.63% | −0.37 [−0.91, +0.18] | 13.1% | .2108 → .2134 | 4.87 → 4.88 |
| No Mercy 3P | 33.50% | +0.16 [−0.48, +0.80] | 22.2% | .2074 → .2080 | 3.13 → 3.12 |
| No Mercy 4P | 24.79% | −0.21 [−0.49, +0.08] | 6.5% | .1741 → .1738 | 3.62 → 3.63 |
| **Mean** | | **−0.08 [−0.23, +0.06]** | | | |

**It failed the rule we had set, an overall interval above zero, so the switches were not merged onto `main`.** The faults are real but rare: `last_block` changes under 1% of Classic games and 7% to 22% of No Mercy games, and those changes do not add up to wins.

### The odds shown

The old odds were fitted on games against the weaker Apex bot. The new slope and offset come from 512 deals per format from seed 620000 with Gen 2A in every seat. They were picked on a grid with steps of 0.05 to give the lowest Brier. We scored them on the 2,048 held-out deals above, which the fit never saw.

| Format | Slope, offset | Forecast, old → new | Won | Brier, old → new | Change [95% CI] |
|---|---:|---:|---:|---:|---:|
| Classic 2P | 0.95, 0.00 | 55.6% → 51.3% | 51.8% | .1859 → .1840 | −.0019 [−.0023, −.0015] |
| Classic 3P | 1.20, 0.20 | 43.1% → 33.6% | 33.8% | .1863 → .1764 | −.0099 [−.0106, −.0092] |
| Classic 4P | 1.00, 0.40 | 35.4% → 25.2% | 25.3% | .1613 → .1507 | −.0106 [−.0112, −.0100] |
| No Mercy 2P | 1.20, −0.05 | 62.1% → 51.5% | 50.7% | .2134 → .2003 | −.0132 [−.0149, −.0115] |
| No Mercy 3P | 1.20, 0.10 | 47.4% → 35.1% | 35.0% | .2080 → .1914 | −.0166 [−.0185, −.0147] |
| No Mercy 4P | 0.95, −0.05 | 36.5% → 27.6% | 27.4% | .1738 → .1651 | −.0087 [−.0096, −.0078] |
| **Mean** | | | | | **−.0102 [−.0107, −.0097]** |

- **Forecasts and win rates are weighted by decision,** so longer games count more.
- **The held-out forecasts are the `last_block` engine's,** since `h2h` exports only the challenger. It plays exactly like Gen 2A in over 99% of Classic games and 78% to 94% of No Mercy games.
- **Settled lines keep their own odds.** They skip the fit.
- **Moves do not change.** Against a weaker player the new odds will read low.

## Gen 2A: a fairer bar for the reply search

**Gen 2A beats Gen 1 by 0.33 points [+0.04, +0.63], averaged over the six formats.** That clears the bar we set, but only just, and no single format is conclusive. The networks are unchanged. It is now the default. Its odds have since been refitted, as the section above shows.

Gen 2A changes one rule: when the reply search may overrule the first choice. Gen 1 asked a rival move to lead by 1 point, plus one standard error, plus 5% of the score gap. Gen 2A asks only that its lead beat 0.38 of the score gap, measured in win chance. It runs as `gen2` in `h2h`, `audit` and `mine-alpha`.

### Held-out result

The engine, sample size and pass rule were written down before any of these deals were played: 4,096 deals per format from seed 600000, one engine, no early look. Gen 2A takes one seat, Gen 1 the rest, and the seat rotates. Each deal counts as one observation.

| Format | Gen 2A win rate | Edge over even, pp [95% CI] | Brier, Gen 1 → Gen 2A | Brier change [95% CI] |
|---|---:|---:|---:|---:|
| Classic 2P | 50.45% | +0.45 [−0.29, +1.19] | .1762 → .1772 | +.0011 [−.0030, +.0051] |
| Classic 3P | 33.46% | +0.13 [−0.59, +0.85] | .1843 → .1906 | +.0063 [+.0033, +.0093] |
| Classic 4P | 25.27% | +0.27 [−0.32, +0.87] | .1616 → .1645 | +.0029 [+.0003, +.0054] |
| No Mercy 2P | 49.90% | −0.10 [−0.98, +0.79] | .2115 → .2132 | +.0017 [−.0023, +.0058] |
| No Mercy 3P | 34.09% | +0.76 [−0.02, +1.53] | .2066 → .2057 | −.0009 [−.0035, +.0018] |
| No Mercy 4P | 25.48% | +0.48 [−0.13, +1.09] | .1767 → .1779 | +.0013 [−.0013, +.0038] |
| **Mean** | | **+0.33 [+0.04, +0.63]** | | +.0021 [+.0008, +.0034] |

The development screen had shown +1.22, so most of that was luck of the pick. The two engines part ways in 96% to 100% of games, which is why the intervals are about twice as wide as in Gen 1's test.

**The odds shown are too high at a table of equals.** Gen 2A forecast 36% on average in Classic 4P and won 26% of the time, weighted by decision. No Mercy 2P forecast 62% and won 50%. All six formats lean the same way, because the odds were fitted on games against the weaker Apex bot. Classic 3P and 4P also got worse than Gen 1 by more than the .002 we allow, so they need a new fit. As a check, we fitted new odds on half of these deals and scored them on the other half: Brier fell by .010 in Classic 3P and .011 in Classic 4P. The real fit used seeds from 620000 and is in the section above.

### Why Gen 1 let good Just Say Nos go

We replayed the 53 Classic positions behind the first rule below and played both answers out in 256 shared deals. Saying no was worth +5.26 points [+2.81, +7.71], yet Gen 1 was on the wrong side in 28 of them.

- **The first round of search was right more often than Gen 1.** It favored the better answer in 74% of the positions, with a mean lead of 3.5 points for saying no.
- **The second round then replaced that verdict with a much noisier one.** All 53 positions are tight races, so Gen 1 used only its second round there. With 16 deals the standard error of the difference is 2.5 points after one round and 6.7 after two.
- **The bar turned that noise into a veto.** It subtracts a whole standard error, so the noisier estimate had to show a larger lead, and good answers failed. In seed 513395, ply 85, the lead was 10.0 ± 4.5 points after one round and 10.5 ± 11.6 after two. Saying no was really worth 20.7.

| Engine | Better answer | Win chance gained, of 6.51 possible |
|---|---:|---:|
| Gen 1 | 47% | +2.08 |
| **Gen 2A** | 62% | +4.08 |
| Gen 2A with both rounds averaged in tight races | 72% | +5.20 |

These positions suggested the fix, so they show how it works and do not measure its strength. Averaging the rounds helps here but was worth only +0.07 points over whole games, so it is not in Gen 2A.

The veto is not special to Just Say No. In 5,016 contested decisions of every kind, from seeds 430000 and 432000, dropping the standard error found better moves on average. One round of search shows least about which debt chip to pay off in No Mercy.

### Every idea we screened

Each engine played Gen 1 on 1,024 development deals per format from seed 410000. Figures are the edge over even in pp with 95% intervals.

| Idea | Classic 2P | Classic 3P | Classic 4P | No Mercy 2P | No Mercy 3P | No Mercy 4P | Mean |
|---|---:|---:|---:|---:|---:|---:|---:|
| **New bar (Gen 2A)** | +2.10 ± 1.51 | +0.46 ± 1.41 | +0.76 ± 1.20 | +2.88 ± 1.79 | −0.16 ± 1.54 | +1.32 ± 1.19 | **+1.22 ± 0.59** |
| Up to 32 deals, beaten moves drop out | +1.07 ± 1.16 | +0.98 ± 1.29 | +0.81 ± 1.05 | +1.56 ± 1.57 | +1.30 ± 1.36 | +0.68 ± 1.06 | **+1.07 ± 0.52** |
| Search moves further behind | +0.10 ± 0.30 | +0.16 ± 0.23 | +0.07 ± 0.20 | +0.98 ± 1.12 | +0.10 ± 0.76 | +0.22 ± 0.70 | +0.27 ± 0.26 |
| Average both rounds in tight races | +0.15 ± 0.37 | −0.10 ± 0.31 | +0.07 ± 0.23 | +0.20 ± 0.33 | −0.10 ± 0.25 | +0.17 ± 0.21 | +0.07 ± 0.12 |
| Combination, rejected | +0.59 ± 1.60 | −0.49 ± 1.39 | +0.85 ± 1.20 | +2.15 ± 1.88 | −0.23 ± 1.58 | −0.49 ± 1.20 | +0.40 ± 0.61 |

- **The combination lost to its own best part.** It joined the new bar at a gap weight of 0.3, the wider search, averaged rounds and an early stop after 8 of 16 deals, and kept Gen 1's bar for paying off debt chips. On the same deals it scored 0.83 points [0.20, 1.46] less than the new bar alone. After 2,304 deals it had stood at +1.75, and we briefly picked it on that look. The other 3,840 came out at −0.41 ± 0.77.
- **32 deals is the runner-up.** It is level with the new bar (0.16 ± 0.76 behind) and positive in every format, but each decision takes 30% longer. The two have not been tested together on a full sample.
- **Three more combinations stopped early** after 2,240 deals because machine time ran out: +0.93 to +1.43, each ± 1.0. That is too few to rank them.
- **How the playouts err makes no difference.** Four kinds of noise in the guessed replies, from none to Gen 1's, picked equally good moves in 1,906 audited positions. It never reached a full match.

### Browser speed

All three builds ran side by side on one Linux virtual machine, 12 games per format. Each cell is Gen 1 → Gen 1 with the faster network code → Gen 2A, in ms.

| Format | Midgame p95 | Late game p95 | Reaction p95 | Coached step p95 | Full round p95 | Full round mean |
|---|---:|---:|---:|---:|---:|---:|
| Classic 2P | 14.7 → 12.9 → 12.4 | 16.6 → 16.3 → 15.7 | 7.2 → 7.3 → 7.1 | 36.7 → 33.4 → 33.8 | 65.1 → 63.9 → 61.0 | 24.5 → 22.8 → 25.1 |
| Classic 3P | 15.2 → 15.3 → 15.6 | 15.5 → 14.9 → 34.4 | 8.8 → 8.9 → 9.5 | 68.6 → 69.2 → 58.1 | 89.8 → 92.4 → 81.7 | 41.0 → 40.4 → 37.4 |
| Classic 4P | 16.0 → 14.6 → 16.2 | 9.7 → 10.7 → 19.5 | 7.1 → 7.4 → 6.8 | 88.1 → 80.5 → 76.6 | 141.5 → 133.1 → 107.0 | 58.4 → 54.1 → 50.4 |
| No Mercy 2P | 24.5 → 25.8 → 26.9 | 23.0 → 21.2 → 26.8 | 6.1 → 7.2 → 5.2 | 30.4 → 28.1 → 30.4 | 55.2 → 53.0 → 56.3 | 18.7 → 17.0 → 18.3 |
| No Mercy 3P | 13.4 → 12.2 → 10.9 | 12.0 → 11.6 → 9.2 | 6.5 → 6.0 → 6.4 | 43.0 → 41.4 → 40.6 | 60.2 → 55.1 → 60.7 | 26.5 → 25.0 → 25.9 |
| No Mercy 4P | 12.8 → 10.6 → 12.8 | 5.6 → 5.1 → 10.7 | 8.7 → 8.7 → 6.9 | 60.0 → 58.1 → 64.4 | 91.4 → 95.3 → 98.7 | 36.4 → 35.4 → 37.5 |

Opening p95 stays between 6.6 and 11.5 ms in every build. **The faster network code saves only 1% to 9% of a mean round in the browser**, against several times faster in the native tools, because the browser's 128-bit SIMD was already well used. Compare the first two numbers in each cell, which come from the same games. Gen 2A plays different games, so its last number also reflects longer or shorter rounds. Full 3P and 4P rounds still miss 60 ms in most formats. The rest of the time goes to the playouts themselves, so only fewer or shorter playouts will help.

### Still to do

- Mine new rules for human players. No disagreement between Gen 2A and Gen 1 has been measured yet.

## Gen 1: searched payments and a second round in tight races

**Gen 1 beats the version before it (Gen 0) by 0.33 points [+0.19, +0.46], averaged over the six formats.** The networks are the same. Two things changed in how DealFish thinks:

- **Payments are searched.** Choosing what to hand over for a debt now goes through the opponent-reply search below. Before, the planner and network settled it alone.
- **Tight races run twice as long.** When you and a rival both have two sets, or anyone with two sets is one card short of a third, the leading move and its best challenger are played out for two rounds instead of one, in the same sampled deals.

### Held-out result

Engine and sample size were written down before any of these deals were played: 4,096 deals per format from seed 500000. Gen 1 takes one seat, Gen 0 the rest, and the seat rotates through every position. Each deal counts as one observation and is compared with the same deal played by Gen 0 alone.

| Format | Gen 1 win rate | Edge over even, pp [95% CI] | Brier, Gen 0 → Gen 1 | Payments alone, pp [95% CI] |
|---|---:|---:|---:|---:|
| Classic 2P | 50.07% | +0.07 [−0.26, +0.41] | .1792 → .1786 | +0.16 [−0.10, +0.42] |
| Classic 3P | 33.46% | +0.13 [−0.21, +0.47] | .1829 → .1835 | +0.14 [−0.17, +0.44] |
| Classic 4P | 25.33% | +0.33 [+0.02, +0.64] | .1619 → .1626 | +0.27 [−0.01, +0.55] |
| No Mercy 2P | 50.45% | +0.45 [+0.02, +0.89] | .2102 → .2085 | +0.12 [−0.26, +0.50] |
| No Mercy 3P | 33.71% | +0.37 [+0.08, +0.67] | .2048 → .2045 | +0.20 [−0.06, +0.46] |
| No Mercy 4P | 25.59% | +0.59 [+0.31, +0.88] | .1746 → .1764 | +0.40 [+0.14, +0.65] |
| **Mean** | | **+0.33 [+0.19, +0.46]** | | +0.21 [+0.09, +0.33] |

Classic 2P and 3P are too close to call on their own. The two engines played differently in only 18% to 27% of games, which is why the edge is small and the intervals are tight. The odds shown needed no refit, since no Brier score moved by more than .002. Payments alone ran beside Gen 1 to show where the gain comes from and was never a candidate.

### Every idea we screened

Each ran alone against Gen 0 on 1,024 development deals per format from seed 400000. Figures are the edge over even in pp with 95% intervals. The first three rejected ideas ran in 2P and 4P only.

| Idea | Classic 2P | Classic 3P | Classic 4P | No Mercy 2P | No Mercy 3P | No Mercy 4P | Mean | Kept |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| Search payments | +0.44 [−0.11, +0.99] | +0.39 [−0.25, +1.03] | +0.42 [−0.13, +0.96] | +1.22 [+0.55, +1.89] | +0.36 [−0.15, +0.86] | +0.07 [−0.44, +0.58] | **+0.48 [+0.25, +0.72]** | yes |
| Second round in tight races | +0.24 [−0.15, +0.64] | 0.00 [−0.38, +0.38] | +0.17 [−0.19, +0.53] | +0.20 [−0.33, +0.72] | −0.13 [−0.48, +0.22] | +0.24 [+0.02, +0.47] | +0.12 [−0.04, +0.28] | yes |
| Exact search for a winning turn | 0.00 [−0.33, +0.33] | | −0.17 [−0.67, +0.32] | −0.05 [−0.49, +0.39] | | +0.49 [−0.10, +1.08] | +0.07 [−0.17, +0.30] | no |
| Rescue candidates and narrowing worlds | −0.20 [−1.16, +0.77] | | −0.29 [−1.20, +0.61] | +0.05 [−1.07, +1.17] | | −0.12 [−0.91, +0.67] | −0.14 [−0.62, +0.34] | no |
| Hands weighted by the network's beliefs | +0.44 [−0.83, +1.71] | | +0.12 [−0.95, +1.20] | −0.24 [−1.88, +1.39] | | −0.68 [−1.76, +0.40] | −0.09 [−0.73, +0.55] | no |
| Second round for every close choice | −1.22 [−2.59, +0.15] | −1.24 [−2.65, +0.17] | +0.10 [−1.03, +1.23] | −0.54 [−2.20, +1.13] | −1.07 [−2.46, +0.32] | −0.81 [−1.93, +0.32] | **−0.80 [−1.35, −0.24]** | no |
| **Gen 1: the first two together** | +0.78 [+0.13, +1.43] | +0.36 [−0.37, +1.08] | +0.71 [+0.06, +1.35] | +1.22 [+0.42, +2.02] | +0.23 [−0.38, +0.84] | +0.32 [−0.23, +0.87] | **+0.60 [+0.33, +0.88]** | |

- **Development flattered Gen 1.** The mean fell from +0.60 to +0.33 on fresh deals, so judge the engine by the held-out table.
- **The second round is the weaker half, and it helps only in No Mercy.** It entered on a positive mean its interval did not back. On the held-out deals Gen 1 beats payments alone by 0.11 points [+0.03, +0.20], compared deal by deal: +0.33, +0.18 and +0.20 in No Mercy 2P, 3P and 4P, and about zero in Classic. We looked at that split after the fact.
- **Looking further ahead everywhere made play worse.** A second round of guessed replies adds more noise than insight unless the game is about to end.
- **The exact winning-turn search** found almost nothing the planner had missed and made decisions 25% to 100% slower.

### Browser speed

Gen 0 and Gen 1 ran side by side on the same Linux virtual machine, 12 games per format, p95 in ms, Gen 0 → Gen 1. Compare within this table only. Reactions include payments, so they cost more now, but stay under the 15 ms target.

| Format | Opening | Midgame | Late game | Reaction | Every coached step | Full round |
|---|---:|---:|---:|---:|---:|---:|
| Classic 2P | 7.8 → 7.5 | 14.0 → 13.7 | 14.9 → 17.1 | 3.0 → 7.4 | 32.7 → 36.4 | 60.4 → 64.1 |
| Classic 3P | 9.1 → 8.9 | 13.8 → 15.2 | 13.0 → 15.2 | 5.1 → 9.7 | 62.1 → 67.3 | 82.6 → 88.4 |
| Classic 4P | 10.2 → 10.4 | 15.5 → 16.5 | 10.5 → 11.0 | 3.6 → 8.4 | 80.8 → 90.4 | 122.8 → 150.4 |
| No Mercy 2P | 6.9 → 7.5 | 20.9 → 21.4 | 15.4 → 22.0 | 4.8 → 6.5 | 26.5 → 26.8 | 51.5 → 53.8 |
| No Mercy 3P | 8.3 → 8.4 | 11.8 → 11.9 | 12.1 → 12.6 | 5.3 → 6.3 | 38.0 → 40.7 | 60.2 → 56.5 |
| No Mercy 4P | 9.6 → 9.3 | 11.3 → 11.2 | 5.6 → 6.0 | 5.3 → 6.7 | 53.0 → 62.2 | 85.1 → 94.0 |

Full rounds still miss the 60 ms target in four formats.

### What the disagreements teach a human player

**Three rules held up on fresh deals, all of them in Classic.** We played 7,200 games from seed 510000, stopped wherever Gen 1 and Gen 0 chose differently, and played both moves out to the end in 64 shared deals. Five rules looked good there. We fixed them, then tested each once on 7,200 new games from seed 512700. A rule passed if its 99% interval stayed above zero, with positions from one game counted together.

Lift is the change in win chance from following the rule, whichever engine followed it.

| Rule | Found: positions, lift | Fresh deals: positions, lift [99% CI] | Verdict |
|---|---:|---:|---|
| Classic: with two sets already, say no in a close call | 60, +9.56 | 53, **+4.63 [+1.27, +7.99]** | passed |
| Pay with one bill that covers the debt, not a smaller one that does not | 325, +2.63 | 303, **+2.46 [+1.64, +3.29]** | passed |
| Pay with a lone property that covers the debt, not cash (No Mercy 2P left out) | 631, +1.67 | 629, **+1.04 [+0.35, +1.72]** | passed |
| Give up a railroad before any other plain property | 216, +1.92 | 198, +1.10 [−0.10, +2.29] | not confirmed |
| Give up any plain property before a wild | 371, +1.82 | 368, +1.11 [−0.21, +2.44] | not confirmed |

1. **With two sets down, use your Just Say No.** Holding it for something worse costs games. The lift was largest in Classic 2P, at +7.0 points. Gen 1 itself was on the wrong side in 28 of the 53 positions, so this is also something to fix in the next version.
2. **Pay with one big bill, even if it overpays.** Owing $5M with a $10M and a $4M, hand over the $10M. Starting with the $4M still leaves $1M to pay, so the $10M goes too. It also held on fresh deals where several small bills would have cost less in total: +2.38 [+1.22, +3.55] on 97 positions. One bill gone leaves more cards to pay the next debt with. In Classic the lift was +3.84 [+3.07, +4.61]. In No Mercy it was +0.22 [−0.71, +1.14], which is no evidence either way.
3. **A lone property is often cheaper to lose than cash.** One card of a color you have barely started is far from a set, while cash protects the sets you do have. In Classic the lift was +1.30 [+0.73, +1.87]. In No Mercy it was −0.11 [−1.36, +1.15]. Do this only when the property covers the whole debt. Where it did not, the lift on the first set of games was negative.

The Classic and No Mercy splits use ordinary 95% intervals and were made after the test, so treat them as guidance. The reasons given are our reading of the positions and were not tested.

Positions to replay, all from the fresh deals. They were picked because the gap is large, so they illustrate the rules and do not measure them. `ply` counts moves from the start of the game.

| Rule | Format | Seed, ply | Situation | Better move | Win rate, better against other |
|---|---|---|---|---|---:|
| 1 | Classic 2P | 513395, 85 | Both players have two sets | Say no | 84% against 58% |
| 1 | Classic 4P | 512770, 146 | Two sets, two Just Say Nos in hand | Say no | 64% against 34% |
| 1 | Classic 3P | 513817, 149 | Two sets, and a rival also has two | Say no | 36% against 9% |
| 2 | Classic 4P | 513065, 129 | Owes $5M, banks $10M, $3M, $2M, $2M | Pay the $10M, not the $3M | 83% against 64% |
| 2 | Classic 3P | 513806, 68 | Owes $5M, banks $10M, $4M | Pay the $10M, not the $4M | 86% against 67% |
| 2 | Classic 2P | 513333, 10 | Owes $5M, banks $10M, $4M | Pay the $10M, not the $4M | 33% against 19% |
| 3 | Classic 3P | 512860, 62 | Owes $1M, banks only a $5M | Give the lone Green | 56% against 25% |
| 3 | Classic 4P | 513063, 190 | Owes $2M, banks only a $4M | Give the lone Railroad | 91% against 67% |
| 3 | Classic 2P | 513669, 20 | Owes $2M, banks only $1M | Give the lone Green | 70% against 52% |

**What limits these numbers.** The older Apex planner plays every game out, so the lift is for games finished at its level. An earlier version of this test also let the planner finish the debt being measured. It sometimes paid the last part with a property that won a rival the game, which made settling at once look too good: one move in seed 511414 seemed to gain 94 points and really gained 5. We threw that test out, let Gen 1 settle the current turn's debts on both sides, and ran everything above again on seeds the first test had not used. Later debts are still paid by the planner.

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

DealFish already looks ahead when it decides whether to play Just Say No: the search below treats it like any other close choice. Debt payments skipped it when these tests ran; Gen 1 searches them too. We tested whether a different rule does better, and **nothing did, so the bot is unchanged**.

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

When the leading move has close rivals, DealFish plays up to four of them out in 16 sampled deals until its own next turn, then asks the network's win head who is ahead. Every candidate meets the same sampled hands and the same reply noise, so the comparison is paired. The planner's choice stands unless a rival leads by 1 point plus one standard error plus 5% of its score gap. Samples use public information only, with a seed taken from the visible table. Payments skipped the search until Gen 1. A leading wild flip does not: it meets the closest real plays, and always at least the best one, in the same deals. The Classic 2P veto and the one-world tactical bonus are gone.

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
target/release/md-arena h2h no_mercy 2 4096 4 --model "$MODEL" --champ gen1 --champ payments --base gen0 --seed 500000 --out deals.csv
target/release/md-arena mine-alpha no_mercy 2 1200 4 --model "$MODEL" --champ gen1 --base gen0 --seed 510000 --worlds 64 --out finds.jsonl
```

To see one position from the Gen 1 tables, run `mine-alpha` on a single game: `mine-alpha classic 4 1 1 --model "$MODEL" --champ gen1 --base gen0 --seed 513065 --out one.jsonl`. Each line holds the table, the hand, both moves and their results.

`h2h` takes `gen0`, `gen1`, `payments`, `endgame` or `endgame+payments`, each with an optional `@FILE` for another network. The rejected ideas are not in the current code. Commit `7eecab1b` has every one behind a flag: `lethal`, `rescue`, `belief` and `horizon`.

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
