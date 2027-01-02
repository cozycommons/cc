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
```

Weights and datasets stay out of Git.
