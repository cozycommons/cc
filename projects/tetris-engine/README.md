# Tetris engine

A deterministic rules kernel and placement search for bots, coaches and simulations. It has no
dependencies, clock, I/O or UI. A game advances only through `GameState::apply(Action)`.

- `Rules::tetris_friends()` plays the full Friends battle rules. `TetrioLeague` has types and state
  fields only: every League action returns `UnsupportedRuleset`.
- The caller owns time and unrevealed pieces. Pass milliseconds with `Elapse` and pieces with
  `Reveal`. A line clear settles at once, so leave its animation out of `Elapse`.
- In local battles a fully cancelled attack still restarts the opponent's 500 ms grace, so when a
  lock's `attack` is positive deliver `Receive { lines: sent, .. }` even if `sent` is 0. Live rooms
  suppress zero-line attacks: deliver those only when `sent` is positive.
- A top-out ends the state. Removing garbage after a knockout is left to the match layer.

## Search

- `placements(&state)` lists every legal placement, holds and spins included, with the fewest
  inputs that make it. One `SoftDrop` is one row.
- `search(&state, &config, stop)` runs a beam search one depth at a time and ranks every first
  move. The caller supplies any deadline through `stop`, and a depth that was cut short is dropped.
- `analyze_choice(&state, &played, &config, stop)` searches the played move and the best move
  separately with the same budget and depth. Use it to compare moves: `search` alone gives weak
  first moves less of the beam.
- `evaluate` returns the count and points of every feature, and the score is exactly their sum. The
  weights are set by hand, not trained.
- The search uses only revealed pieces and guesses unknown garbage holes, averaging over
  `hole_samples` guesses. The real hole generator never affects the result.
- `ms_per_piece` decides when queued garbage rises, so set it to the player's real pace.

```sh
cargo test --locked
cargo run --release --example bench
cargo build --release --target wasm32-unknown-unknown
```

`tests/differential.rs` plays 100,000 placements against a separate row-grid implementation in
`tests/oracle/` and compares the full state after every action.

`tests/search.rs` checks the placements and their input counts against a flood of the kernel
itself, and the beam against exhaustive search.
