# Tetris engine

A deterministic rules kernel for bots, coaches and simulations. It has no dependencies, clock,
I/O or UI. A game advances only through `GameState::apply(Action)`.

- `Rules::tetris_friends()` plays the full Friends battle rules. `TetrioLeague` has types and state
  fields only: every League action returns `UnsupportedRuleset`.
- The caller owns time and unrevealed pieces. Pass milliseconds with `Elapse` and pieces with
  `Reveal`. A line clear settles at once, so leave its animation out of `Elapse`.
- In local battles a fully cancelled attack still restarts the opponent's 500 ms grace, so when a
  lock's `attack` is positive deliver `Receive { lines: sent, .. }` even if `sent` is 0. Live rooms
  suppress zero-line attacks: deliver those only when `sent` is positive.
- A top-out ends the state. Removing garbage after a knockout is left to the match layer.

```sh
cargo test --locked
cargo build --release --target wasm32-unknown-unknown
```

`tests/differential.rs` plays 100,000 placements against a separate row-grid implementation in
`tests/oracle/` and compares the full state after every action.
