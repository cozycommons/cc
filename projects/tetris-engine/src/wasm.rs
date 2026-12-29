//! JSON in, JSON out. The browser and Node load the `.wasm` directly through
//! `tetris-engine.mjs` in the Arcade coach.
//!
//! The caller gets a buffer from `alloc`, writes a UTF-8 request into it and passes pointer and
//! length to a call. The reply is a new buffer, packed as `pointer << 32 | length`. The caller
//! frees both with `dealloc`. Replies are `{"ok": ...}` or `{"error": "..."}`.

use std::num::NonZeroU32;

use serde::{Deserialize, Serialize};

use crate::board::{Board, BOARD_HEIGHT, WIDTH};
use crate::explain::{explain_move, RankTier};
use crate::garbage::{GarbageQueue, PendingBatch};
use crate::piece::{ActivePiece, Piece};
use crate::reach::Move;
use crate::ruleset::{league_surge, RuleError, Rules, Ruleset};
use crate::search::{analyze_choice, search, SearchConfig};
use crate::state::{Action, GameState, LockOutcome, TopOut, Transition};

/// The most inputs `play_json` takes for one piece.
const MAX_INPUTS: usize = 2048;

/// What a player can see when a piece spawns. Whatever is left out has its value at the start of
/// a game. `combo` is the number of clears in a row minus one.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Position {
    ruleset: Ruleset,
    /// Needed for `tetrio_league`, whose rules change with the season: 2 for Season 2.
    ruleset_version: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    speed_milli: Option<NonZeroU32>,
    /// Rows from the top, `#` for filled and `.` for empty. Empty rows above may be left out.
    board: Vec<String>,
    garbage_rows: Option<u8>,
    /// Always needed in a request. A reply has none once there is nothing left to place.
    active: Option<Piece>,
    hold: Option<Piece>,
    hold_available: Option<bool>,
    queue: Vec<Piece>,
    combo: Option<i16>,
    b2b: Option<u16>,
    #[serde(default)]
    garbage: Vec<PendingBatch>,
    /// The hole column of the last garbage that rose, counting from zero.
    last_hole: Option<u8>,
    /// League only, for the opener: pieces placed and lines sent so far.
    #[serde(skip_serializing_if = "Option::is_none")]
    pieces_placed: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    lines_sent: Option<u16>,
}

impl Position {
    /// Refuses whatever the kernel could never reach and might not survive.
    fn state(&self) -> Result<GameState, String> {
        let league = self.ruleset == Ruleset::TetrioLeague;
        let mut rules = Rules::of(self.ruleset);
        rules.ruleset_version =
            self.ruleset_version.unwrap_or(if league { 0 } else { rules.ruleset_version });
        rules.check_supported().map_err(|_| "unsupported ruleset or ruleset_version")?;
        rules.speed_milli = self.speed_milli.unwrap_or(rules.speed_milli);
        let mut columns = [0u64; WIDTH];
        for (y, row) in self.board.iter().rev().take(BOARD_HEIGHT).enumerate() {
            if row.len() != WIDTH || row.bytes().any(|cell| cell != b'#' && cell != b'.') {
                return Err(format!("row {} is not ten of `#` and `.`", y + 1));
            }
            for (column, cell) in columns.iter_mut().zip(row.bytes()) {
                *column |= u64::from(cell == b'#') << y;
            }
        }
        let mut state = GameState::new(rules, 0);
        state.board = Board::from_columns(columns);
        let mut holes = self.garbage.iter().filter_map(|b| b.hole_hint).chain(self.last_hole);
        let garbage_rows = self.garbage_rows.unwrap_or(0);
        let most_garbage = self.board.len().min(rules.spawn_row() as usize);
        let opener = self.pieces_placed.is_some() || self.lines_sent.is_some();
        let chain = self.b2b.max(self.combo.map(|combo| combo.max(0) as u16));
        let problems = [
            (league && self.speed_milli.is_some(), "speed_milli is for tetris_friends"),
            (league && chain > Some(Rules::LEAGUE_CHAIN_CAP), "combo or b2b is too high"),
            (!league && opener, "pieces_placed and lines_sent are for tetrio_league"),
            (self.board.len() > BOARD_HEIGHT, "the board has more than 64 rows"),
            (state.board.clear_full_rows() != 0, "the board has a full row"),
            (garbage_rows as usize > most_garbage, "garbage_rows is too high"),
            (holes.any(|hole| hole as usize >= WIDTH), "a garbage hole is outside the well"),
            (self.garbage.iter().any(|batch| batch.lines == 0), "a garbage batch is empty"),
            (self.combo.is_some_and(|combo| combo < -1), "combo is below -1"),
            (self.active.is_none(), "active is missing"),
        ];
        if let Some((_, problem)) = problems.iter().find(|problem| problem.0) {
            return Err((*problem).into());
        }
        state.garbage_rows = garbage_rows;
        state.hold = self.hold;
        state.hold_available = self.hold_available != Some(false);
        state.queue = self.queue.iter().copied().collect();
        state.combo = self.combo.unwrap_or(-1);
        state.b2b = self.b2b.unwrap_or(0);
        state.garbage = GarbageQueue::seen(self.garbage.iter().copied(), self.last_hole);
        if league {
            state.surge_charge = league_surge(state.b2b);
            state.opener_pieces_placed = self.pieces_placed.unwrap_or(0).min(Rules::OPENER_PIECES);
            if state.opener_pieces_placed < Rules::OPENER_PIECES {
                state.garbage.opener_sent = self.lines_sent.unwrap_or(0);
            }
        }
        state.spawn(self.active.ok_or("active is missing")?);
        state.top_out.map_or(Ok(state), |_| Err("the game is already lost".into()))
    }

    /// What `state` reads back as the same game, at a spawn.
    fn of(state: &GameState) -> Self {
        let league = state.rules.is_league();
        let columns = state.board.columns();
        let height = u64::BITS - columns.iter().fold(0, |rows, c| rows | c).leading_zeros();
        let cell = |column: &u64, y: u32| if column >> y & 1 == 1 { '#' } else { '.' };
        let row = |y| columns.iter().map(|column| cell(column, y)).collect();
        Self {
            ruleset: state.rules.ruleset,
            ruleset_version: Some(state.rules.ruleset_version),
            speed_milli: (!league).then_some(state.rules.speed_milli),
            board: (0..height).rev().map(row).collect(),
            garbage_rows: Some(state.garbage_rows),
            active: state.active.filter(|_| state.top_out.is_none()).map(|active| active.piece),
            hold: state.hold,
            hold_available: Some(state.hold_available),
            queue: state.queue.iter().copied().collect(),
            combo: Some(state.combo),
            b2b: Some(state.b2b),
            garbage: state.garbage.batches().copied().collect(),
            last_hole: state.garbage.hole_history().0,
            pieces_placed: league.then_some(state.opener_pieces_placed),
            lines_sent: league.then_some(state.garbage.opener_sent),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    state: Position,
    #[serde(default)]
    config: SearchConfig,
    /// Where the piece locked: `hold`, `piece`, `rotation`, the pivot `x` and `y`, and `spin`.
    played: Option<Move>,
    rank: Option<RankTier>,
    /// For `play_json`: everything the player pressed since the piece appeared, oldest first.
    #[serde(default)]
    inputs: Vec<Action>,
    /// `search_json` returns this many moves, 8 if left out.
    top: Option<usize>,
}

/// The well after the inputs. `active`, its `cells` and the `landing` a hard drop would fill are
/// missing once the piece has locked or a hold has lost the game.
#[derive(Serialize)]
struct Play {
    active: Option<ActivePiece>,
    cells: Option<[(i8, i8); 4]>,
    landing: Option<[(i8, i8); 4]>,
    /// The piece came in with a hold.
    held: bool,
    /// The last input did nothing.
    blocked: bool,
    /// The back-to-back level as the game shows it, and the lines it has stored for a surge.
    b2b_level: u16,
    surge_charge: u16,
    /// Garbage rows that would rise if the active piece locked after `ms_per_piece` without a clear.
    rise_if_no_clear: u8,
    lock: Option<Lock>,
    top_out: Option<TopOut>,
}

#[derive(Serialize)]
struct Lock {
    /// What `explain_move_json` takes as `played`.
    played: Move,
    outcome: LockOutcome,
    /// Can be sent back as `state` while it has an `active` piece.
    position: Position,
}

/// Plays one piece from its spawn. `ms` pass before it locks, as they do in the search.
fn play(state: &GameState, inputs: &[Action], ms: u32) -> Result<Play, String> {
    if inputs.len() > MAX_INPUTS {
        return Err(format!("more than {MAX_INPUTS} inputs"));
    }
    let mut now = state.clone();
    let (mut held, mut blocked, mut lock) = (false, false, None);
    for &input in inputs {
        if !input.is_input() {
            return Err("only a player's inputs can be played".into());
        }
        let Some(active) = now.active.filter(|_| lock.is_none() && now.top_out.is_none()) else {
            return Err("there are inputs after the last one that counts".into());
        };
        if input == Action::HardDrop {
            now.apply(Action::Elapse { ms }).map_err(|error| format!("{error:?}"))?;
        }
        let before = now.garbage.clone();
        let piece = active.landed(&now.board);
        blocked = match now.apply(input) {
            Ok(Transition::Done) => false,
            Ok(Transition::Blocked) | Err(RuleError::QueueEmpty) => true,
            Ok(Transition::Locked(outcome)) => {
                if before.is_unknown(outcome.garbage_risen) {
                    return Err("garbage without a hole_hint rises at this lock".into());
                }
                let played = Move { hold: held, piece };
                lock = Some(Lock { played, outcome, position: Position::of(&now) });
                false
            }
            Err(RuleError::No180) => return Err("rotate180 is for tetrio_league".into()),
            Err(error) => return Err(format!("{error:?}")),
        };
        held |= input == Action::Hold && !blocked;
    }
    let active = now.active.filter(|_| lock.is_none() && now.top_out.is_none());
    Ok(Play {
        active,
        cells: active.map(|piece| piece.cells()),
        landing: active.map(|piece| piece.landed(&now.board).cells()),
        held,
        blocked,
        b2b_level: now.b2b_level(),
        surge_charge: now.surge_charge,
        rise_if_no_clear: now.rise_if_no_clear(ms),
        lock,
        top_out: now.top_out,
    })
}

fn answer<T: Serialize>(
    request: &str,
    run: impl FnOnce(&Request, &GameState) -> Result<T, String>,
) -> String {
    let reply = serde_json::from_str(request).map_err(|error| error.to_string());
    let reply = reply.and_then(|request: Request| {
        request.config.check()?;
        run(&request, &request.state.state()?)
    });
    let reply = match reply {
        Ok(value) => serde_json::json!({ "ok": value }),
        Err(error) => serde_json::json!({ "error": error }),
    };
    reply.to_string()
}

pub fn search_json(request: &str) -> String {
    answer(request, |request, state| {
        let mut report = search(state, &request.config, &mut || false).ok_or("SearchTooShort")?;
        report.moves.truncate(request.top.unwrap_or(8));
        Ok(report)
    })
}

pub fn analyze_choice_json(request: &str) -> String {
    answer(request, |request, state| {
        let played = request.played.ok_or("played is missing")?;
        analyze_choice(state, &played, &request.config, &mut || false)
            .ok_or_else(|| "IllegalMove or SearchTooShort".into())
    })
}

/// `explain_move` for `played` at `rank`. An `ExplainError` is reported by its name.
pub fn explain_move_json(request: &str) -> String {
    answer(request, |request, state| {
        let played = request.played.ok_or("played is missing")?;
        let rank = request.rank.ok_or("rank is missing")?;
        explain_move(state, &played, &request.config, rank, &mut || false)
            .map_err(|error| format!("{error:?}"))
    })
}

/// Plays `inputs` for the active piece and returns a `Play`. `hard_drop` can only come last. Time is
/// `config.ms_per_piece`, so the lock is the one that `explain_move_json` judges.
pub fn play_json(request: &str) -> String {
    answer(request, |request, state| play(state, &request.inputs, request.config.ms_per_piece))
}

#[cfg(target_arch = "wasm32")]
#[allow(unsafe_code)]
mod abi {
    fn leak(bytes: Vec<u8>) -> *mut u8 {
        Box::into_raw(bytes.into_boxed_slice()).cast()
    }

    #[no_mangle]
    pub extern "C" fn alloc(len: usize) -> *mut u8 {
        leak(vec![0; len])
    }

    /// # Safety
    /// `ptr` and `len` must be a buffer from `alloc` or a reply, not freed before.
    #[no_mangle]
    pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
        drop(unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)) });
    }

    macro_rules! export {
        ($($name:ident)+) => {$(
            /// # Safety
            /// `ptr` and `len` must be a live buffer from `alloc`.
            #[no_mangle]
            pub unsafe extern "C" fn $name(ptr: *const u8, len: usize) -> u64 {
                let request = unsafe { std::slice::from_raw_parts(ptr, len) };
                let reply = super::$name(&String::from_utf8_lossy(request)).into_bytes();
                let len = reply.len() as u64;
                (leak(reply) as u64) << 32 | len
            }
        )+};
    }

    export!(search_json analyze_choice_json explain_move_json play_json);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn play(state: &Value, inputs: &[&str]) -> Result<Value, String> {
        let request = json!({"state": state, "inputs": inputs}).to_string();
        let mut reply: Value = serde_json::from_str(&play_json(&request)).unwrap();
        reply["error"].as_str().map_or(Ok(()), |error| Err(error.to_owned()))?;
        Ok(reply["ok"].take())
    }

    #[test]
    fn chains_at_their_cap_play_on_from_every_returned_position() {
        let cap = Rules::LEAGUE_CHAIN_CAP;
        let mut board = vec!["#########."; 12];
        board.insert(0, "#.........");
        let quad = ["rotate_cw", "right", "right", "right", "right", "right", "hard_drop"];
        for (combo, b2b) in [(cap, cap), (cap - 1, cap - 1), (cap, 0), (0, cap)] {
            let mut state = json!({
                "ruleset": "tetrio_league", "ruleset_version": 2, "board": board, "active": "I",
                "queue": ["I", "I", "O"], "combo": combo, "b2b": b2b, "pieces_placed": 14,
            });
            for clears in 1..=3 {
                let after = play(&state, &quad).unwrap();
                state = after["lock"]["position"].clone();
                let counts = [combo, b2b].map(|count| json!(cap.min(count + clears)));
                assert_eq!([&state["combo"], &state["b2b"]], [&counts[0], &counts[1]]);
                let again = play(&state, &[]).unwrap();
                for level in ["b2b_level", "surge_charge", "rise_if_no_clear"] {
                    assert_eq!(again[level], after[level], "{level} survives the round trip");
                }
            }
            assert_eq!(state["active"], "O");
        }
        for chain in ["combo", "b2b"] {
            let mut state = json!({"ruleset": "tetrio_league", "ruleset_version": 2, "board": [],
                "active": "I", "queue": []});
            state[chain] = json!(cap + 1);
            assert_eq!(play(&state, &[]).unwrap_err(), "combo or b2b is too high");
        }
    }
}
