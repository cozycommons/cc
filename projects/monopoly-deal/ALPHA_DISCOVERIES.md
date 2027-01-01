# Strategy forks: design and status

**No rule here is confirmed yet, and there are no new replay positions.** The compute budget ran out before discovery started. What exists is a tool that measures strategy forks, 29 forks to test, and a fixed test for them. Nothing below is advice for a player until the confirmation table is filled in.

| Part | Status |
|---|---|
| Fork miner (`mine-alpha --forks`) | First version built and ran a 16-game pilot. `--scout`, `--only`, `--topics` and per-target options came after it and are only type-checked. |
| Fork rules and test (`python/alpha_forks.py`) | Runs on the pilot file and on simulated results. |
| Discovery, seeds from 710000 | Not run |
| Confirmation, seeds from 720000 | Not run. No game from these seeds has been looked at. |
| Replay positions | None. They come from confirmed rules only. |

The three rules that did pass a fresh test are in [NEURAL_INSIGHTS.md](NEURAL_INSIGHTS.md#what-the-disagreements-teach-a-human-player).

## Why a new miner

Gen 1's miner only looks where two engines disagree. If both make the same mistake, it sees nothing. The fork miner instead takes the engine's top rated move of each kind, such as "say no" and "let it through", and plays both out in the same sampled deals. The moves are chosen by rating, before any result is known.

## What the engine's rules already settle

These come from reading `src/engine.rs`. They are facts about the rules as coded, not measured advice. They shaped the forks.

- **Tough Luck naming Action takes your Just Say No either way.** The card counts as an Action, so letting the effect through hands it to the attacker. `STRATEGY_GUIDE.md` reports that champions block Tough Luck only 66% of the time in No Mercy 2P. Fork J1 tests this.
- **A creditor can only bank a Go Again or a Just Say No you settle with.** They are worth $1M and $4M to the creditor. Most other attack cards can be played at you on the spot. Forks D4 and D5 test this.
- **Being short costs one Debt Chip, however short you are.** With all three chips out, a further shortfall costs nothing more.
- **An attacker with no plays left cannot answer a Just Say No on their own turn.** An attack on the last play therefore gives up the option to force it through. Fork A3 tests this.
- **Tax Collector leaves you one bank card of your choice, and Heist takes one of the attacker's choice.** Both change what a single big bill is worth.

That last point, together with the chip for a short payment, is our guess at why Gen 1's one-big-bill rule showed no gain in No Mercy (+0.22 points [−0.71, +1.14]). Fork P1 tests the sharper version: cases where small bills would cost less in total.

## The forks

Side a is stated. Side b is what it is compared with. "Guess" was written before any discovery data and has no weight in the test: discovery picks the direction. `python/alpha_forks.py` holds the exact definitions.

| Fork | Editions | Side a against side b | Guess |
|---|---|---|---|
| D1 | No Mercy | Settle with a rent card the creditor cannot use, not a $1M to $3M bill | a |
| D2 | No Mercy | Settle with a Deal Breaker nobody can be hit with, not a $1M to $3M bill | a |
| D3 | No Mercy | Settle with a property neither of you collects, not a $1M to $3M bill | open |
| D4 | No Mercy | Settle with Go Again, not a $1M to $3M bill | b |
| D5 | No Mercy | With no small bill, settle with Just Say No, not an attack card | a |
| J1 | No Mercy | Say no to a Tough Luck that names Action | a |
| J2 | No Mercy | Say no to a charge you cannot pay in full | a |
| J3 | No Mercy | Say no to a charge of $5M or less that your bank covers | b |
| J4 | No Mercy | Say no to a charge of $6M or more that your bank covers | open |
| J5 | No Mercy | With no full set, say no to Repossession, Market Crash or Super Sly Deal | a |
| J6 | No Mercy | With $10M or more banked, say no to Unfair Trade or Tax Collector | open |
| J7 | No Mercy | With two full sets, say no to anything but a charge your bank covers | a |
| J8 | No Mercy | Answer a Just Say No to force your own sweep or Deal Breaker through | a |
| A1 | No Mercy | Play Tough Luck before your other attack | a |
| A2 | No Mercy | On your last play, fire a sweep instead of keeping it | open |
| A3 | No Mercy | Holding Just Say No with two plays left, attack before anything else | a |
| A4 | No Mercy | On your last play, use Go Again instead of keeping it | a |
| A5 | No Mercy | Swap banks with a rival who has $5M or more on you, instead of banking Unfair Trade | a |
| A6 | No Mercy | Play Tax Collector instead of banking it | open |
| P1 | No Mercy | Cover the bill with one big bill although small ones would cost less | b |
| P2 | No Mercy | Give up a Shack that covers the bill, not cash that does | b |
| P3 | No Mercy | Give up a lone property that covers the bill, not cash that does | open |
| T1 | Both, 3P and 4P | Take property from the only rival with two sets, not from another rival | a |
| T2 | Both, 3P and 4P | Take cash from the only rival with two sets, not from another rival | open |
| T3 | Both, 3P and 4P | Attack the only rival with two sets instead of laying property | b |
| C1 | Classic | With at most one set, say no to a Sly Deal or Forced Deal | open |
| C2 | Classic | Double the rent now instead of charging it plain | open |
| C3 | Classic | Open the turn with Pass Go, not a property | a |
| C4 | Classic | Build a House instead of banking it | a |

J7 overlaps J1, J2 and J5, so passes among them are not independent evidence.

## The test

1. **Discovery, seeds 710000 to 719999.** Each game gives at most one position per fork, picked at random without seeing results. A game is one observation.
2. **Lock.** Keep forks with at least 200 games whose 99% interval excludes zero, at most ten, strongest first. Write down the direction. Commit the lock file before the next step.
3. **Confirmation, seeds from 720000.** Run each locked fork once. It passes if its 99% interval stays above zero in the locked direction. Report every locked fork, passed or failed. Splits by format and by full sets are guidance, not extra tests.
4. **Replay positions.** Replay confirmed forks in 128 deals. Choose the widest gap on the first 64 and report the win rates from the other 64, because the gap that chose a position overstates it.

The script refuses discovery seeds outside their range and confirmation seeds below 720000. With ten locked forks and no real effect anywhere, the chance of any false pass is at most about 5%.

On simulated results with 400 games each, the test passed 2 of 200 forks with no true effect and 171 of 200 with a true lift of 4 points.

## Sample size and cost

The pilot played 16 No Mercy 2P games from seed 990000, outside both ranges, with 16 deals per move. It measured 89 positions. It is far too small to say anything about strategy, so its lifts are not reported. It does show how much results vary:

| Decision | Spread of lift between positions, pp | Games to detect | For a true lift of |
|---|---:|---:|---:|
| Settle a debt | 17 | 1,130 | 2 points |
| Just Say No | 33 | 980 | 4 points |
| Pay a debt | 12 | 2,000 | 1 point |
| Main turn | 11 | 480 | 2 points |

Games means games in which the fork arises, for a 90% chance of passing at 99%. The spreads compare the engine's choice with every other option, so treat them as rough.

**Measuring every option in 64 deals would cost about 42 VM-hours.** That is 2,000 discovery games in each of six formats plus 9,000 confirmation games, at the pilot's cost of at most 17 ms per playout on a 4-core VM. The pilot was a 2P table, and larger tables should cost more. Three changes cut this:

- **Scout first.** Write positions down without playing them out, then pick where a fork arises.
- **Play out only the options a fork needs**, not every option.
- **Use 16 deals, not 64.** Differences between positions limit most of these forks, so more games help more than more deals.

If five forks arise per game and self-play takes 1 to 2 seconds, discovery would take 4 to 6 VM-hours. Neither figure has been measured, so time one scout batch before starting the rest.

## Running it

Run this on a VM, once per format. `$M` is the format's network file.

```sh
cargo build --release
B=target/release/md-arena

# Discovery
$B mine-alpha no_mercy 2 2000 4 --model $M --champ gen1 --seed 710000 --forks 1000 --scout --out scout_nm2.jsonl
python3 python/alpha_forks.py pick scout_nm2.jsonl > only_nm2.txt
$B mine-alpha no_mercy 2 2000 4 --model $M --champ gen1 --seed 710000 --forks 1 --only only_nm2.txt --worlds 16 --out found_nm2.jsonl

# Once every format is done: lock, then commit the lock file
python3 python/alpha_forks.py lock lock.json found_*.jsonl

# Confirmation: scout from 720000, then
python3 python/alpha_forks.py pick --lock lock.json fresh_scout_nm2.jsonl > fresh_only_nm2.txt
$B mine-alpha no_mercy 2 2000 4 --model $M --champ gen1 --seed 720000 --forks 1 --only fresh_only_nm2.txt --worlds 16 --out fresh_nm2.jsonl
python3 python/alpha_forks.py confirm lock.json fresh_*.jsonl
```

For replay positions, run the last `mine-alpha` line again with `--worlds 128`, then `alpha_forks.py replays lock.json FILES`. Use the confirmed forks only.

Before the full run:

1. Build, run `cargo test --release`, and time a 50-game scout batch.
2. Check that a position measured through `--only` gives the same wins as the same position measured directly.

## Limits

- **The Apex planner finishes every game**, as in Gen 1's test, so a lift is for games finished at its level. If a rule depends on using a kept card well later, Apex may undervalue keeping it. That matters most for the Just Say No and "keep it" forks. `--blend` finishes games with planner and network together. It had not finished the pilot's 16 games after 100 seconds, when Apex took 58, so use it as a second opinion on locked forks only.
- **Positions come from Gen 1 playing itself.** Human games reach some positions more often than these do.
- **A fork compares the engine's best move of each kind.** It does not say that any move of that kind is good.
