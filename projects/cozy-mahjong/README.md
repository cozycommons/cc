# Cozy Mahjong engine

Hong Kong (Cantonese) Mahjong 廣東麻雀 for four players: rules, five computer opponents, a coach, puzzles and the
training code for the strongest opponent. It is one Rust crate without dependencies that also builds to WebAssembly.
The page that people play on lives in Cozy Arcade, outside this repository.

| Read | For |
|---|---|
| [RULES_SPEC.md](RULES_SPEC.md) | the exact rules, faan table and payments |
| [ARCHITECTURE.md](ARCHITECTURE.md) | modules, action codes, the JSON bridge and how the network learns |
| [STRATEGY_GUIDE.md](STRATEGY_GUIDE.md) | how to play well, with the numbers measured by self-play |

Two presets share the engine. **Classic** needs 3 faan (0 or 1 by option) and pays by doubling. **Casual** lets any
complete hand win and pays flowers and kongs at once. Both can drop the flowers.

## Build and test

```sh
cargo test
cargo build --release
RUSTFLAGS="-C target-feature=+simd128" cargo build --release --lib --target wasm32-unknown-unknown
```

The tests play thousands of random hands and check tile counts, chips, legality and hidden information after every
step.

## Command line

`target/release/mj-arena` prints its options when run alone.

```sh
mj-arena h2h --a 3 --b 2 --rules classic --deals 2000   # every deal is played from all four seats
mj-arena tune --rules casual --minutes 8                # fits the planner by self-play
mj-arena puzzles                                        # checks puzzle answers with deep playouts
mj-arena export --out train.mjds --deals 20000          # writes labeled decisions
```

## Train the network

`python/` needs PyTorch and NumPy. Training stops after `--minutes` and continues when run again.

```sh
python python/train.py run --train "data/train_*.mjds" --val data/val.mjds
python python/export_weights.py run/best.pt model.mjnn --data data/val.mjds --cases cases.bin
mj-arena parity --model model.mjnn --cases cases.bin
mj-arena h2h --a net:model.mjnn --b 3
python python/check_odds.py run/best.pt --base data/train_0.mjds data/train_1.mjds --fresh fresh.mjds
```

Weights and datasets stay out of Git.

### Results

The shipped network has 1,055,637 weights (1.09 MB as int8). It trained for 16,000 steps on 13.5 million decisions and
had the best validation fit of four runs, one of which was stopped at two thirds. It then passed the gate in
[ARCHITECTURE.md](ARCHITECTURE.md), on deals that nothing had touched before. Intervals are 99% with the Bonferroni
correction.

| Against tier 3 | Deals | Chips per hand, one network against three | Chips per hand, three networks against one |
|---|---|---|---|
| Classic, 3 faan | 10,000 each | +2.14 [+1.71, +2.57] | +0.63 [+0.50, +0.77] |
| Casual | 20,000 each | +0.48 [+0.37, +0.59] | +0.17 [+0.13, +0.21] |

It mostly gains by dealing into fewer hands and by building dearer ones in Classic.

`mj-arena ladder` rates each tier against the one below it over 5,000 matches, and Beginner is 1000 by definition:

| | Beginner | Casual | Intermediate | Tactical | Neural AI |
|---|---|---|---|---|---|
| Classic | 1000 | 1388 | 1518 | 1577 | 1635 |
| Casual | 1000 | 1074 | 1170 | 1218 | 1242 |

| Brier score, 1500 deals | Network | Base rate | Gain |
|---|---|---|---|
| Classic, win | 0.1345 | 0.1577 | 0.0232 ± 0.0047 |
| Classic, deal-in | 0.1161 | 0.1172 | 0.0011 ± 0.0008 |
| Casual, win | 0.1617 | 0.1797 | 0.0180 ± 0.0047 |
| Casual, deal-in | 0.1334 | 0.1357 | 0.0023 ± 0.0015 |

The win odds are useful. The deal-in odds are barely better than the base rate. The coach uses neither: its odds come
from playouts and its danger reads from the planner.
