# Tetris engine

A deterministic rules kernel and placement search for bots, coaches and simulations. It has no
clock, I/O or UI, and only `serde` and `serde_json` as dependencies. A game advances only through
`GameState::apply(Action)`.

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
  first moves less of the beam. The budget must cover at least one whole depth, or the result is
  `None`.
- `evaluate` returns the count and points of every feature, and the score is exactly their sum. The
  weights are set by hand, not trained.
- The search uses only revealed pieces. When unknown garbage rises it averages over `hole_samples`
  holes, and moves before the rise are chosen without knowing which. Ten samples try every column.
- `ms_per_piece` decides when queued garbage rises, so set it to the player's real pace.

## Coaching

`explain_move` says why the best move beats the one played, for a rank (`DC`, `BA`, `S` or `SSU`).
Both lines are replayed through the kernel first, and the report keeps three things apart:

- `proven_facts` are measured on the boards right after each move, as `played - best`.
- `verified_continuations` happen when the search's line is replayed with the visible pieces.
- `estimated_advantage` is the search's opinion, and `unexplained` is the part no fact covers.

A fact or line that would depend on a hidden garbage hole is left out. Near-equal moves get no advice.
`src/wasm.rs` documents the requests. The Arcade coach in `projects/commons/web/src/arcade/coach/` ships
the built `.wasm` and `tetris-engine.mjs`, which loads it in a browser worker or Node.

```sh
cargo test --locked
cargo run --release --example bench
node --test js/wasm.test.mjs   # builds the .wasm; needs the wasm32-unknown-unknown target
scripts/build-wasm.sh          # rebuilds the copy the Arcade ships; --check only compares it
```

Run `scripts/build-wasm.sh` with Rust 1.99.1 after any change to `src/`: CI has no Rust and tests the
committed file.

`tests/differential.rs` plays 100,000 placements against a separate row-grid implementation in
`tests/oracle/` and compares the full state after every action.
