use std::num::NonZeroU32;

use serde::Deserialize;

use crate::piece::{Piece, Spin};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Ruleset {
    TetrisFriends,
    TetrioLeague,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Rules {
    pub ruleset: Ruleset,
    pub ruleset_version: u16,
    /// Game speed in thousandths. The garbage grace is 500 ms divided by the speed.
    pub speed_milli: NonZeroU32,
    /// League only: every piece can score a mini spin.
    pub all_mini_plus: bool,
}

impl Rules {
    pub const FRIENDS_VERSION: u16 = 1;
    /// The most rows that rise at one lock.
    pub const RISE_CAP: u8 = 8;
    /// The most garbage rows in the well.
    pub const WELL_CAP: u8 = 20;

    pub fn tetris_friends() -> Self {
        Self {
            ruleset: Ruleset::TetrisFriends,
            ruleset_version: Self::FRIENDS_VERSION,
            speed_milli: NonZeroU32::new(1000).unwrap(),
            all_mini_plus: false,
        }
    }

    /// Configuration only. Every League transition returns `UnsupportedRuleset`.
    pub fn tetrio_league(ruleset_version: u16) -> Self {
        Self {
            ruleset: Ruleset::TetrioLeague,
            ruleset_version,
            all_mini_plus: true,
            ..Self::tetris_friends()
        }
    }

    /// Whole milliseconds until `elapsed >= 500 / speed`.
    pub fn grace_ms(&self) -> u32 {
        500_000u32.div_ceil(self.speed_milli.get())
    }

    pub fn check_supported(&self) -> Result<(), RuleError> {
        match (self.ruleset, self.ruleset_version, self.all_mini_plus) {
            (Ruleset::TetrisFriends, Self::FRIENDS_VERSION, false) => Ok(()),
            (ruleset, version, _) => Err(RuleError::UnsupportedRuleset(ruleset, version)),
        }
    }
}

/// Lines one clear sends before it cancels anything. `combo` is 0 for the first clear of a run.
pub fn friends_attack(lines: u8, spin: Spin, b2b: bool, combo: i16, perfect_clear: bool) -> u16 {
    const COMBO: [u16; 8] = [0, 1, 1, 2, 2, 3, 3, 4];
    let (plain, back_to_back) = match (spin, lines) {
        (_, 0) => return 0,
        (Spin::None, 2) => (1, 1),
        (Spin::None, 3) => (2, 2),
        (Spin::None, 4) => (4, 6),
        (Spin::Mini, 1) => (1, 2),
        (Spin::Full, 1) => (2, 3),
        (Spin::Full, 2) => (4, 6),
        (Spin::Mini | Spin::Full, 3) => (6, 9),
        _ => (0, 0),
    };
    let base = if b2b { back_to_back } else { plain };
    let perfect = if perfect_clear { 10 } else { 0 };
    base + perfect + COMBO[combo.clamp(0, 7) as usize]
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RuleError {
    /// The ruleset and version that this build cannot play.
    UnsupportedRuleset(Ruleset, u16),
    GameOver,
    NoActivePiece,
    /// Holding into an empty slot needs a revealed next piece.
    QueueEmpty,
    PieceNotInBag(Piece),
    /// The ruleset has no 180-degree turn.
    No180,
    HoleOutOfRange(u8),
}
