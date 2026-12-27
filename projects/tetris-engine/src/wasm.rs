//! JSON in, JSON out. The browser and Node load the `.wasm` directly through
//! `tetris-engine.mjs` in the Arcade coach.
//!
//! The caller gets a buffer from `alloc`, writes a UTF-8 request into it and passes pointer and
//! length to a call. The reply is a new buffer, packed as `pointer << 32 | length`. The caller
//! frees both with `dealloc`. Replies are `{"ok": ...}` or `{"error": "..."}`.

use std::num::NonZeroU32;

use serde::{Deserialize, Serialize};

use crate::board::{Board, WIDTH};
use crate::explain::{explain_move, RankTier};
use crate::garbage::{GarbageQueue, PendingBatch};
use crate::piece::Piece;
use crate::reach::Move;
use crate::ruleset::{league_surge, Rules, Ruleset};
use crate::search::{analyze_choice, search, SearchConfig};
use crate::state::GameState;

/// What a player can see when a piece spawns. Whatever is left out has its value at the start of
/// a game. `combo` is the number of clears in a row minus one.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Position {
    ruleset: Ruleset,
    /// Needed for `tetrio_league`, whose rules change with the season: 2 for Season 2.
    ruleset_version: Option<u16>,
    /// Friends only.
    speed_milli: Option<NonZeroU32>,
    /// Rows from the top, `#` for filled and `.` for empty. Empty rows above may be left out.
    board: Vec<String>,
    garbage_rows: Option<u8>,
    active: Piece,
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
    pieces_placed: Option<u16>,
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
        for (y, row) in self.board.iter().rev().take(40).enumerate() {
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
        let problems = [
            (league && self.speed_milli.is_some(), "speed_milli is for tetris_friends"),
            (league && self.b2b.max(self.combo.map(|n| n.max(0) as u16)) > Some(1000), "too high"),
            (!league && opener, "pieces_placed and lines_sent are for tetrio_league"),
            (self.board.len() > 40, "the board has more than 40 rows"),
            (state.board.clear_full_rows() != 0, "the board has a full row"),
            (garbage_rows as usize > most_garbage, "garbage_rows is too high"),
            (holes.any(|hole| hole as usize >= WIDTH), "a garbage hole is outside the well"),
            (self.garbage.iter().any(|batch| batch.lines == 0), "a garbage batch is empty"),
            (self.combo.is_some_and(|combo| combo < -1), "combo is below -1"),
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
                state.garbage.set_opener_sent(self.lines_sent.unwrap_or(0));
            }
        }
        state.spawn(self.active);
        state.top_out.map_or(Ok(state), |_| Err("the game is already lost".into()))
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
    /// `search_json` returns this many moves, 8 if left out.
    top: Option<usize>,
}

fn answer<T: Serialize>(
    request: &str,
    run: impl FnOnce(&Request, &GameState) -> Result<T, String>,
) -> String {
    let reply = serde_json::from_str(request).map_err(|error| error.to_string());
    let reply = reply.and_then(|request: Request| {
        let config = &request.config;
        if config.depth > 32 || config.extension > 32 || config.hole_samples > WIDTH as u8 {
            return Err("depth or extension above 32, or hole_samples above 10".into());
        }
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

    export!(search_json analyze_choice_json explain_move_json);
}
