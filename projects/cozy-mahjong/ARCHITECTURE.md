# Cozy Mahjong architecture

One deterministic Rust crate with no dependencies. It builds natively for tests, self-play and data export, and to
`wasm32-unknown-unknown` for the browser. [RULES_SPEC.md](RULES_SPEC.md) is the rules contract. The Arcade page that
uses it lives in a private repository.

## Modules

| Module | Job |
|---|---|
| `tiles`, `rng`, `json` | Tile codes and names, seeded generator, small JSON reader and writer |
| `shape` | Distance to a complete hand, exact and cached per suit |
| `score` | Best reading of a complete hand, faan items, payments |
| `state` | One hand: deal, legal actions, transitions. `Copy`, no heap. Events go to a sink the caller passes |
| `game` | A match: dealer, winds, scores |
| `plan` | Faan-aware routes, ukeire, danger reads, opponent reads |
| `bots` | Five tiers behind one trait |
| `rollout` | Sampled hidden hands and playouts, for search and coaching |
| `features`, `net` | Observation planes and int8 inference |
| `coach`, `puzzles`, `wasm_api` | Advice, drills, the browser bridge |
| `arena`, `export`, `belief`, `stats`, `main` | Native only: head-to-head matches, training data, checks of the imagined hands, strategy tables, command line |

## Actions

Every decision is one of 111 fixed codes, so the policy head has a fixed size.

| Codes | Action |
|---|---|
| 0-33 | Discard tile `t` |
| 34-67 | Concealed kong of `t - 34` |
| 68-101 | Added kong of `t - 68` |
| 102, 103 | Self-draw win, win on a discard or a robbed kong |
| 104 | Pass |
| 105, 106 | Pong, exposed kong |
| 107, 108, 109 | Chow with the claimed tile lowest, middle, highest |
| 110 | Flower win |

Claims are simultaneous. The engine asks each eligible seat in turn and keeps the answers hidden. A seat's
observation never shows that another seat has been asked or what it answered.

## Distance and routes

For each suit, `shape` computes the fewest tiles to add to hold `m` melds and `p` pairs, in three styles: any, pongs
only and chows only. It is a dynamic program over nine ranks that respects the four-copy limit, memoized by the
suit's counts. Combining four suits is a small min-plus product. Distance 0 is complete, 1 is ready. Shanten is
distance minus 1.

Plain shanten misleads under a faan minimum, so `plan` scores **routes**. A route is a set of suits, a style and a
list of required value pongs, with the faan it guarantees. The distance to a *legal* win is the smallest distance
over routes that reach the minimum, counting faan already locked in by flowers, exposed melds and a concealed hand.
Seven Pairs and Thirteen Orphans have their own distances. A pong that needs more copies than are left unseen is
impossible. Ukeire counts unseen tiles that shorten the distance.

## Bots

| Tier | Name | Method |
|---|---|---|
| 0 | Beginner | Plain shape, frequent random mistakes |
| 1 | Casual | Plain shape and ukeire, claims eagerly |
| 2 | Intermediate | Faan-aware routes, a rare careless discard, no defense |
| 3 | Tactical | Routes weighed by value, plus danger and folding |
| 4 | Neural | Tier 3 corrected by an int8 network, or plain tier 3 without weights |

Ratings are fitted from arena results. The page must not show a rating the arena has not measured.

## Playouts

`rollout` deals the unseen tiles at random, as seen from one seat, and plays the hand out with a fast bot. Every action
is compared with the planner's favorite **in the same worlds**, so luck in the deal mostly cancels. The planner's own
opinion counts as evidence too, with a weight fitted by `python/calibrate.py`. A handful of worlds can therefore not
overrule it by chance. Coach grades and puzzle checks come from here. Training labels use the same playouts, but from the
real hidden hands.

Playouts deal opponents random hands that fit the public information, then improve them by swapping tiles with the wall
for about as long as the opponents have played. They do not model what a discard says about a
hand, so the coach's danger reads come from `plan` instead. `mj-arena belief` measures how close the imagined hands are
to real ones: opponents are as often ready, and cost about 70% as much to deal into.

## Learning pipeline

The network does not learn to play from nothing. It learns **where the planner is wrong**: its score for an action is
the planner's value plus a learned correction, and it starts out as an exact copy of tier 3.

1. `mj-arena export` plays independent single hands with random dealer, prevailing wind and rules. It writes each
   decision: what the seat sees, the candidate actions, the planner's value, the playout gain over the planner's
   favorite with its error, and how the hand ended.
   Playouts start from the hands the opponents really held, with the wall reshuffled. The network never sees those
   hands, so what it learns is the average over them, without the bias of imagined hands.
2. `python/train.py` fits one network for every mode, with the rules as inputs. Each suit goes through the same
   convolutions over its nine ranks, never across suits, so renaming the suits cannot change an answer. Gains are fitted
   by plain squared error, because weighting by the noise of a label would favor quiet outcomes. Small extra heads
   predict wins, deal-ins, chips and which opponents are ready.
3. Validation deals are never trained on. The log reports the chips per decision that the network's choices add to the
   planner's, which is fair because those playouts did not pick the choices.
4. `python/export_weights.py` writes int8 weights. `mj-arena parity` compares Rust with PyTorch on recorded positions.
5. `mj-arena h2h` judges the int8 file, not the PyTorch model, in two lineups: one challenger against three of the old
   bot, and three against one. Each deal is played once per seat rotation and the four results are averaged before the
   interval is computed.

At play time the network only reranks the planner's top six discards, kongs and claims. A legal win is always taken.

A network ships when, in each mode, both lineups beat tier 3 in chips per hand with 99% intervals above zero. The four
tests share the error by a Bonferroni correction (`--z 3.023`), and one network, 10,000 Classic and 20,000 Casual deals
per lineup are fixed before the final seeds are touched. `python/check_odds.py` then checks the int8 network's win and
deal-in odds on 1500 fresh deals against the base rate for the same stage of the hand in the training data. In each mode
the win odds must have a lower Brier score, and the deal-in odds one at most 0.002 higher, each with its whole 99%
interval, again with `z` 3.023 for four tests.

Seeds are split for good: training, validation, tuning, model selection and final evaluation each have their own range.

## Browser bridge

Exports: `mj_wasm_alloc(len)`, `mj_wasm_free(ptr, len)`, `mj_wasm_load_model(ptr, len) -> i32` (0 is success, one
model serves every mode) and
`mj_wasm_call(ptr, len) -> u64`, which packs a reply pointer (high 32 bits) and length. Requests and replies are
UTF-8 JSON. Errors are `{"ok":false,"error":"..."}` and change nothing.

| Command | Fields | Reply |
|---|---|---|
| `info` | | `version`, `tiers` (five of `name` and `ratings`, a number for `classic` and `casual`), `tiles` (42 rows: `code`, `en`, `zh`, `jyut`), `faan` (the score table), `model_loaded` |
| `new_game` | see below | snapshot |
| `step` | `action` (code) | snapshot with `beats` |
| `next_hand` | | snapshot with `beats` |
| `analyze` | | snapshot with `coach` filled, even if `coach` was off |
| `resign` | | snapshot with the match over |
| `review` | | graded moves of every finished hand |
| `branch_from` | `ply` | snapshot in `branch` mode, replaying a finished hand from that move |
| `resume` | | back to the game left by `branch_from`, `start_puzzle` or `watch_game` |
| `watch_game`, `watch_step`, `take_over` | as `new_game`; `until_fork` (bool) for `watch_step` | bots play seat 0 too, or hand it to you |
| `list_puzzles` | | `puzzles`: `id`, `title`, `category`, `level` |
| `start_puzzle` | `id` | snapshot in `puzzle` mode with `puzzle` filled |
| `solve_puzzle` | `action` | `correct`, `played`, `message`. Wrong answers may be tried again |
| `reveal_puzzle` | | `solution` (action), `label`, `explanation`, `moves` |

`new_game` takes `preset` (`classic` or `casual`) and optional overrides `flowers`, `min_faan`, `max_faan`,
`seven_pairs`, `multi_win` and `length`, plus `bot_tier` (0-4), `seed` (whole number below 2^53), `rated` and `coach`.
A seed, the options and the list of actions replay a match exactly, which is how the page restores a saved game.

### Snapshot

The player is always seat 0. Seats 1, 2, 3 follow in turn order, so seat 1 plays next (right), 2 sits opposite and 3
is on the left. Tiles are integer codes from 0 to 41. Winds are 0 to 3 for East, South, West, North.

```jsonc
{
  "ok": true,
  "mode": "play",                  // play | watch | branch | puzzle
  "rated": false, "coach_enabled": true, "resigned": false, "bot_tier": 3, "seed": 12345,
  "ply": 12,                       // decisions made by seat 0 in this match
  "rules": { "preset": "classic", "flowers": true, "min_faan": 3, "max_faan": 10, "seven_pairs": false, "multi_win": true, "length": 4 },
  "match": { "round_wind": 0, "dealer": 2, "hand": 3, "passes": 2, "repeats": 0, "scores": [8, -8, 0, 0], "over": false, "places": null },
  "wall_left": 61, "turn": 0,
  "phase": "turn",                 // turn | claim | rob | hand_over | match_over
  "decision": { "kind": "claim", "tile": 31, "from": 1 },   // turn | claim | rob. Null when it is not yours
  "me": {
    "seat": 0, "name": "You", "wind": 1, "score": 8, "hand_count": 13,
    "hand": [0, 1, 2],             // sorted, without the drawn tile
    "drawn": 5,                    // null unless you just drew
    "melds": [{ "kind": "pong", "tiles": [31, 31, 31], "from": 3, "claimed": 31 }],
    "flowers": [34], "river": [{ "tile": 27, "claimed_by": null }],
    "passed_win": false,           // true while 過水 blocks wins on other players' tiles
    "liable": null                 // seat that would pay for your self-draw 包
  },
  "opponents": [{ "seat": 1, "name": "Ah Fai", "wind": 2, "score": -8, "hand_count": 13, "hand": null, "melds": [], "flowers": [], "river": [], "liable": null }],
  "last_discard": { "seat": 1, "tile": 31 },
  "legal_actions": [{ "action": 105, "kind": "pong", "tile": 31, "tiles": [31, 31, 31], "label": "Pong Red Dragon", "zh": "碰", "faan": null }],
  "beats": [{ "kind": "discard", "seat": 1, "tile": 31, "tiles": [], "from": null, "text": "Ah Fai discards Red Dragon", "zh": "中", "amounts": null, "table": {} }],
  "result": null, "coach": null, "last_move": null, "puzzle": null
}
```

- **Action kinds:** `discard`, `kong_concealed`, `kong_added`, `self_draw`, `win`, `pass`, `pong`, `kong`, `chow`,
  `flower_win`. Win actions carry `faan`. `tiles` shows the meld that would result.
- **Meld kinds:** `chow`, `pong`, `kong`, `kong_added`, `kong_concealed`. An opponent's concealed kong has
  `"tiles": []` until the hand is over, because it lies face down.
- **Beats** list every public event since your last action, oldest first. Kinds: `deal`, `draw`, `flower`, `discard`,
  `chow`, `pong`, `kong`, `kong_added`, `kong_concealed`, `rob_kong`, `win`, `self_draw`, `flower_win`, `draw_game`,
  `bonus`. `table` is the public table after the beat: `wall_left`, `turn`, `scores` and `seats`, four rows of
  `hand_count`, `melds`, `flowers` and `river`. Your own draws show their `tile`. Other draws have `tile: null`.
  `bonus` has `amounts`, four chip changes. Nothing is said when a player passes.
- **Result** appears when a hand ends: `{ "kind": "win", "wins": [...], "deltas": [4], "hands": [4 hands] }`, with
  `kind` `draw` and no wins if the wall ran out. Each win has `seat`, `from` (null on a self-draw), `self_draw`, `tile`,
  `hand` (without the winning tile), `melds`, `flowers`, `faan`, `raw_faan`, `limit`, `pays` (4 chip changes), `liable`
  (seat or null) and `items` of `id`, `en`, `zh`, `jyut`, `faan`.
- **Hidden information:** opponents' hands stay null until the hand is over.
- **Rated matches** refuse `analyze`, `review` and `branch_from`, and keep `coach` and `last_move` null, until the match
  ends or is resigned. They also use the preset's rules without overrides, except `flowers` and `length`.

### Coach

```jsonc
{
  "distance": 2,                   // tiles to a legal win. 1 is ready 叫糊
  "summary": "1 step from ready.",
  "plan": { "en": "Mixed One Suit in Bamboo", "zh": "混一色", "faan": 3, "legal": true },
  "moves": [{                      // best first, every legal action
    "action": 4, "label": "Discard 5 Characters", "zh": "五萬", "grade": "Best",
    "ev": 2.4, "win_pct": 24.1, "deal_in_pct": 6.0,
    "distance_before": 2, "distance_after": 2, "ukeire": 17, "improves": [{ "tile": 18, "left": 3 }],
    "waits": [{ "tile": 18, "left": 3, "faan": 4, "self_draw_only": false }],      // only when the move leaves you ready
    "danger": { "level": "low", "pct": 2.1, "reasons": ["Already in West's river"] },   // null unless a discard
    "chips": [{ "tone": "good", "text": "17 tiles improve you" }],
    "why": "Two or three plain sentences."
  }],
  "opponents": [{ "seat": 1, "ready_pct": 35, "threat": "high", "suit": "bamboo", "cues": ["Three exposed Bamboo melds"] }]
}
```

Chip tones are `good`, `warn`, `bad` and `info`. Danger and threat levels are `safe`, `low`, `medium`, `high`.
`last_move` is `{ "played": move, "best": move, "grade": "Good", "ev_loss": 0.4, "text": "..." }`. Grades are Best, Good,
Inaccuracy, Mistake and Blunder. `ev` is in chips for the hand, estimated by playouts over sampled hidden hands.
Advice only ever uses what seat 0 can see.

`review` grades up to four moves per call, so the page stays responsive. Call it again until `pending` is 0. It replies
`{ "pending", "accuracy_pct", "counts": { "Best": 12 }, "decisions": [{ "ply", "hand", "forced", "played", "best",
"grade", "ev_loss", "why" }] }`. Forced moves do not count toward accuracy.

`puzzle` is `{ "id", "title", "category", "level", "prompt", "hint", "solved" }`.
