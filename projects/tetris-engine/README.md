# Tetris engine

A deterministic rules kernel and placement search for bots, coaches and simulations. It has no
clock, I/O or UI, and only `serde` and `serde_json` as dependencies. A game advances only through
`GameState::apply(Action)`.

- `Rules::tetris_friends()` plays the full Friends battle rules, and `Rules::tetrio_league(2)` plays
  TETRA LEAGUE Season 2. JSON callers send `"ruleset":"tetrio_league","ruleset_version":2`.
- The caller owns time and unrevealed pieces. Pass milliseconds with `Elapse` and pieces with
  `Reveal`. A line clear settles at once, so leave its animation out of `Elapse`.
- In local battles a fully cancelled attack still restarts the opponent's 500 ms grace, so when a
  lock's `attack` is positive deliver `Receive { lines: sent, .. }` even if `sent` is 0. Live rooms
  suppress zero-line attacks: deliver those only when `sent` is positive.
- A top-out ends the state. Removing garbage after a knockout is left to the match layer.

## TETRA LEAGUE Season 2

- SRS+ kicks with `Rotate180`, and All-Mini+: a piece that cannot move after a turn is a mini spin.
- Every Quad, spin and perfect clear extends the back-to-back chain. From B2B x4 the chain stores as
  many lines as its level, and the clear that breaks it sends them as a surge of three attacks.
  `b2b` counts clears, so B2B x4 is `b2b == 5`; `b2b_level()` gives the game's number.
- A combo multiplies the attack by `1 + 0.25 * combo`. A perfect clear adds 5 lines, and a Quad or
  spin through garbage 1. In the first 14 pieces an attack can cancel double.
- Combo and `b2b` stop counting at 1,000, the most that a JSON request can hold.
- Deliver one `Receive` for each positive entry of `LockOutcome::packets`: each has its own hole and
  a 20-frame trip. `clutch` says that the next piece only fitted above the stack.
- Not modelled: gravity, margin time and the game's own piece and hole generators. The rules follow
  [Triangle](https://github.com/halp1/triangle), except that a mini Quad sends 4.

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
  weights were tuned by self-play under both rulesets at once. A line of attack stays worth 100,
  because the coach's grades are measured in it.
- The search uses only revealed pieces. When unknown garbage rises it averages over `hole_samples`
  holes, and moves before the rise are chosen without knowing which. Ten samples try every column.
- `ms_per_piece` decides when queued garbage rises, so set it to the player's real pace.
- `SearchConfig::check` refuses a depth outside 1 to 32, a width of zero, an extension above 32 and more
  than 10 hole samples. The JSON calls and the tuner apply it. Native callers of `search` do so themselves.

## Tuning

`cargo run --release --example spsa_tune -- --steps 50 --eval_games 1000 --threads 4` tunes the
weights with SPSA and prints a JSON summary, always the same for the same options. Both sides get the
same pieces, attacks and holes. The final comparison uses fresh games, and `beats_baseline` needs at
least 1,000 pairs and a 95% interval above zero. Nothing changes `WEIGHTS`.

A run tunes for one `--ruleset`, but both share `WEIGHTS`, so new weights must beat the old ones under
each. `top_out` and `attack_sent` never move. Then run the Arcade coach tests too: new weights can
change the best move of a drill in `drills.js`, and with it what the drill teaches.

The default search here is small and quick. `--preset live` and `--preset review` search as the coach
does in the browser: 3 placements deep and 60 wide during play and in drills, 5 deep and 200 wide in
the game review. Compare new weights under both before shipping them, for example:

```sh
cargo run --release --example spsa_tune -- --steps 0 --candidate weights.json --preset live \
  --eval_games 1000 --threads 4
```

`--width`, `--depth` and `--extension` change single settings. With `--candidate weights.json`
nothing is tuned and the weights in that file play the baseline on the same held-out games that a
tuning run with these `first_game`, `steps` and `games` would end with. Wins, losses and ties, the
win rate of the decided pairs with its 95% Wilson interval, and pieces per second also go to stderr.

The shipped weights beat the hand-tuned ones they replaced at both widths under both rulesets. Each pair
is two games of up to 100 pieces on held-out seeds, and the win rate leaves out ties:

| Search | Ruleset | Pairs | Win rate (95% Wilson) | Score per pair (95% interval) |
| --- | --- | ---: | ---: | ---: |
| `live` | League | 112 | 73.4% (64.4% to 80.8%) | +20.76 (+13.69 to +27.83) |
| `live` | Friends | 140 | 63.0% (54.6% to 70.6%) | +10.34 (+4.38 to +16.29) |
| `review` | League | 985 | 62.1% (59.0% to 65.1%) | +5.09 (+3.63 to +6.55) |
| `review` | Friends | 162 | 60.1% (52.3% to 67.4%) | +6.62 (+2.94 to +10.31) |

## Coaching

`explain_move` says why the best move beats the one played, for a rank (`DC`, `BA`, `S` or `SSU`).
Both lines are replayed through the kernel first, and the report keeps three things apart:

- `proven_facts` are measured on the boards right after each move, as `played - best`.
- `verified_continuations` happen when the search's line is replayed with the visible pieces.
- `estimated_advantage` is the search's opinion, and `unexplained` is the part no fact covers.

A fact or line that would depend on a hidden garbage hole is left out. Near-equal moves get no advice.
In League it also explains Surges, All-Mini+ spins, moves that need a 180-degree turn, garbage held back
by a clear and the opener's double cancelling. Friends reports never contain these.

## Playing through JSON

`play_json` takes a position and every input since the piece appeared, such as
`{"state": {...}, "inputs": ["left", "rotate180", "hard_drop"]}`, and replays them through
`GameState::apply`. It returns the active piece and its cells, the landing preview and whether the last
input was blocked. After a `hard_drop` it also returns `lock`: the exact move for `explain_move_json`,
its outcome and the next position to send back.

- `config.ms_per_piece` passes before each lock, 600 ms by default, so batches still on their way wait.
- The caller chooses garbage holes. A lock where garbage without a `hole_hint` would rise is refused.
- One piece takes at most 2,048 inputs. There is no gravity, lock delay or opponent.

`src/wasm.rs` documents the requests. The Arcade coach in `projects/commons/web/src/arcade/coach/` ships
the built `.wasm` and `tetris-engine.mjs`, which loads it in a browser worker or Node.

```sh
cargo test --locked
cargo run --release --example bench -- --preset live   # or review, or --depth N --width N
node --test js/wasm.test.mjs   # tests the .wasm the Arcade ships; needs no Rust
ENGINE_WASM=build node --test js/wasm.test.mjs   # builds src/ first; needs the wasm32-unknown-unknown target
scripts/build-wasm.sh          # rebuilds the copy the Arcade ships; --check only compares it
```

Run `scripts/build-wasm.sh` with Rust 1.99.1 after any change to `src/`: CI has no Rust and tests the
committed file. `--check` needs the same host platform as the last build, so far Linux on x86-64. Keep
the file under 200,000 bytes after `gzip -9`.

`tests/differential.rs` plays 100,000 placements against a separate row-grid implementation in
`tests/oracle/` and compares the full state after every action.
