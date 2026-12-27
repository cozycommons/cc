# Monopoly Deal engine

Rules, bots and a browser API for Monopoly Deal in Rust, with no dependencies. It plays Classic (106 cards)
and No Mercy (G3071, 115 cards plus Debt Chips) with 2 to 5 players. [RULES_SPEC.md](RULES_SPEC.md) lists the
exact rules and their sources.

It is a library, because the browser needs the same rules, search and network code that the benchmark
measures. It runs in the player's browser, so it needs no server.

## Commands

Run from `projects/monopoly-deal/`. CI does not build Rust, so run the first two before you open a PR.

```sh
cargo test --release --locked
cargo clippy --locked --all-targets -- -D warnings
cargo run --release --locked -- verify   # 2,000 random games against the rules invariants
RUSTFLAGS="-C target-feature=+simd128" \
  cargo build --release --locked --lib --target wasm32-unknown-unknown
```

The last command needs `rustup target add wasm32-unknown-unknown`. `src/wasm_api.rs` documents the JSON
commands and who frees which buffer.

## Bots

| Bot | How it plays |
| --- | --- |
| `GreedyBot`, `GenomeBot`, `TurnBeamBot` | Hand-written scoring with tunable weights |
| `GrandmasterBot` | Plans whole turns over the cards it cannot see |
| `ApexBot` | Plans turns with card tracking and weights tuned per ruleset and table size. Shown as Apex Champion |
| `DealFishBot` | `ApexBot` steered by a trained network. Without a network it falls back to a deeper `ApexBot` search |

Bots see only what their seat may know. Tests swap the hidden cards and check that nothing changes.

The networks are `MDSW1` files (int8, 1.7 MB each) for 2 and 4 players in both rulesets. `src/suphx_net.rs`
documents the format. They are not in Git. The 3 and 5 player tables have none.

## DealFish benchmark

DealFish against `ApexBot` in every other seat, on a CPU, 500 games per format. Each deal is played once from
every seat. The deals start at seed 400000, which no earlier tuning or test used.

| Format | DealFish wins | Win rate, 95% CI | Even share | Mean ms per move |
| --- | ---: | ---: | ---: | ---: |
| No Mercy, 2 players | 302 / 500 | 60.4% ± 3.7 | 50% | 1.5 |
| No Mercy, 4 players | 164 / 500 | 32.8% ± 3.9 | 25% | 1.8 |
| Classic, 4 players | 151 / 500 | 30.2% ± 3.8 | 25% | 2.5 |
| Classic, 2 players | 236 / 500 | 47.2% ± 3.1 | 50% | 3.2 |

The network helps in three formats. In Classic with 2 players it does not beat `ApexBot`. The intervals use the
spread between deals. The times are from an Apple M2 with 2 threads while other jobs kept it busy, so expect
faster moves on an idle machine.

```sh
cargo run --release --locked -- dealfish-bench no_mercy 2 250 2 --model no_mercy_2p.mdsw --seed 400000
cargo run --release --locked -- dealfish-bench classic 4 125 2 --model classic_4p.mdsw --seed 400000
```
