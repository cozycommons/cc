use std::num::NonZeroU32;

use serde::{Deserialize, Serialize};

use crate::board::VISIBLE_HEIGHT;
use crate::piece::{Piece, Spin};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Ruleset {
    TetrisFriends,
    TetrioLeague,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Rules {
    pub ruleset: Ruleset,
    pub ruleset_version: u16,
    /// Game speed in thousandths. The garbage grace is 500 ms divided by the speed. Friends only.
    pub speed_milli: NonZeroU32,
    /// League only: every piece can score a mini spin.
    pub all_mini_plus: bool,
}

impl Rules {
    pub const FRIENDS_VERSION: u16 = 1;
    /// TETRA LEAGUE Season 2.
    pub const LEAGUE_VERSION: u16 = 2;
    /// The most rows that rise at one lock.
    pub const RISE_CAP: u8 = 8;
    /// The most garbage rows in the well. League has no limit.
    pub const WELL_CAP: u8 = 20;
    /// League only: while this many pieces are being placed, attacks can cancel double.
    pub const OPENER_PIECES: u16 = 14;

    pub fn tetris_friends() -> Self {
        Self {
            ruleset: Ruleset::TetrisFriends,
            ruleset_version: Self::FRIENDS_VERSION,
            speed_milli: NonZeroU32::new(1000).unwrap(),
            all_mini_plus: false,
        }
    }

    /// The version is the season. Only `LEAGUE_VERSION` can be played.
    pub fn tetrio_league(ruleset_version: u16) -> Self {
        Self {
            ruleset: Ruleset::TetrioLeague,
            ruleset_version,
            all_mini_plus: true,
            ..Self::tetris_friends()
        }
    }

    /// The newest version of a ruleset that can be played.
    pub fn of(ruleset: Ruleset) -> Self {
        match ruleset {
            Ruleset::TetrisFriends => Self::tetris_friends(),
            Ruleset::TetrioLeague => Self::tetrio_league(Self::LEAGUE_VERSION),
        }
    }

    pub fn is_league(&self) -> bool {
        self.ruleset == Ruleset::TetrioLeague
    }

    /// Whole milliseconds until `elapsed >= 500 / speed`, or until League's 20 frames have passed.
    pub fn grace_ms(&self) -> u32 {
        match self.ruleset {
            Ruleset::TetrisFriends => 500_000u32.div_ceil(self.speed_milli.get()),
            Ruleset::TetrioLeague => 334,
        }
    }

    /// The row a new piece's pivot appears on.
    pub fn spawn_row(&self) -> i8 {
        VISIBLE_HEIGHT as i8 + i8::from(self.is_league())
    }

    pub fn check_supported(&self) -> Result<(), RuleError> {
        match (self.ruleset, self.ruleset_version, self.all_mini_plus) {
            (Ruleset::TetrisFriends, Self::FRIENDS_VERSION, false)
            | (Ruleset::TetrioLeague, Self::LEAGUE_VERSION, true) => Ok(()),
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

/// What a League perfect clear sends on top of the clear itself.
pub const LEAGUE_PERFECT_CLEAR: u16 = 5;

/// Lines one League clear sends before it cancels anything, without its surge or perfect clear.
/// `combo` is 0 for the first clear of a run, and `dug` says that a garbage row was cleared.
pub fn league_attack(lines: u8, spin: Spin, b2b: bool, combo: i16, dug: bool) -> u16 {
    let base = match (spin, lines) {
        (_, 0) => return 0,
        (Spin::Full, _) => 2 * u16::from(lines),
        (_, 4) => 4,
        _ => u16::from(lines) - 1,
    };
    let combo = combo.max(0) as u16;
    let scaled = (u32::from(base) + u32::from(b2b)) * (4 + u32::from(combo)) / 4;
    // Combos on clears worth nothing still send a little: ln(1 + 1.25 combo), rounded down.
    let least = if combo > 1 { (1.25 * f64::from(combo)).ln_1p() as u32 } else { 0 };
    let bonus = dug && (lines == 4 || spin != Spin::None);
    (scaled.max(least) + u32::from(bonus)) as u16
}

/// Lines stored by `b2b` difficult clears in a row. The game shows such a chain as B2B x`b2b - 1`,
/// and it starts storing at B2B x4.
pub fn league_surge(b2b: u16) -> u16 {
    [0, b2b.saturating_sub(1)][usize::from(b2b > 4)]
}

/// A surge is sent as three attacks.
pub fn split_surge(surge: u16) -> [u16; 3] {
    let third = ((2 * u32::from(surge) + 3) / 6) as u16;
    [third, third, surge - 2 * third]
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
