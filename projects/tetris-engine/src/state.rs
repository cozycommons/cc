use std::collections::VecDeque;
use std::hash::{Hash, Hasher};

use serde::{Deserialize, Serialize};

use crate::board::{Board, VISIBLE_HEIGHT, WIDTH};
use crate::garbage::GarbageQueue;
use crate::piece::{ActivePiece, Piece, Spin};
use crate::queue::BagBelief;
use crate::ruleset::{friends_attack, RuleError, Rules};
use crate::ruleset::{league_attack, league_surge, split_surge, LEAGUE_PERFECT_CLEAR};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    /// Appends one known piece to the preview, and spawns it if the well is waiting for one.
    Reveal(Piece),
    Left,
    Right,
    /// One row down.
    SoftDrop,
    RotateCw,
    RotateCcw,
    Rotate180,
    Hold,
    /// Drops to the floor and locks. On a grounded piece this is a plain lock.
    HardDrop,
    Elapse {
        ms: u32,
    },
    /// An opponent's attack arrives after they cancelled their own queue with it. In a local
    /// battle deliver it even when nothing is left: zero lines still restart the grace. A League
    /// attack arrives as one `Receive` for each positive entry of `LockOutcome::packets`.
    Receive {
        lines: u16,
        hole_hint: Option<u8>,
    },
}

impl Action {
    /// Whether a player can press it. The rest comes from the match around the well.
    pub fn is_input(self) -> bool {
        !matches!(self, Self::Reveal(_) | Self::Elapse { .. } | Self::Receive { .. })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TopOut {
    /// A new piece overlaps the stack.
    BlockOut,
    /// A piece locked entirely above the visible rows.
    LockOut,
    /// Rising garbage pushed cells out of the top of the well.
    PushedOut,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct LockOutcome {
    pub lines: u8,
    pub spin: Spin,
    /// The clear scored its back-to-back value.
    pub back_to_back: bool,
    pub perfect_clear: bool,
    /// Lines sent before cancelling. When positive, a local opponent must `Receive` `sent`.
    pub attack: u16,
    pub sent: u16,
    pub garbage_risen: u8,
    /// League only: the part of `attack` that a broken back-to-back chain had stored.
    #[serde(skip_serializing_if = "is_default")]
    pub surge: u16,
    /// League only: `sent` as it arrives: up to three from a surge, the clear, the perfect clear.
    #[serde(skip_serializing_if = "is_default")]
    pub packets: [u16; 5],
    /// League only: extra lines cancelled because the attack counted double in the opener.
    #[serde(skip_serializing_if = "is_default")]
    pub opener_cancelled: u16,
    /// League only: the next piece had no room at its usual place and appeared above the stack.
    #[serde(skip_serializing_if = "is_default")]
    pub clutch: bool,
}

fn is_default<T: Default + PartialEq>(value: &T) -> bool {
    *value == T::default()
}

impl LockOutcome {
    /// Incoming lines this attack cancelled.
    pub fn cancelled(&self) -> u16 {
        self.attack - self.sent + self.opener_cancelled
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Transition {
    Done,
    /// A legal input that moved nothing.
    Blocked,
    Locked(LockOutcome),
}

/// Everything that decides how one player's game continues, apart from unrevealed pieces.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct GameState {
    pub rules: Rules,
    pub board: Board,
    /// `None` until a next piece is revealed.
    pub active: Option<ActivePiece>,
    pub hold: Option<Piece>,
    pub hold_available: bool,
    /// Revealed pieces that have not spawned, next first.
    pub queue: VecDeque<Piece>,
    /// How many pieces have left the queue.
    pub queue_cursor: u32,
    pub bag: BagBelief,
    /// Clears in a row minus one, so -1 is no combo.
    pub combo: i16,
    /// Difficult clears in a row.
    pub b2b: u16,
    pub garbage: GarbageQueue,
    /// The bottom rows of the well that are garbage.
    pub garbage_rows: u8,
    /// League only: lines sent once a clear breaks the back-to-back chain. Always follows `b2b`.
    pub surge_charge: u16,
    /// League only: counts up to `Rules::OPENER_PIECES`.
    pub opener_pieces_placed: u16,
    pub top_out: Option<TopOut>,
}

/// A cache key that owns the whole state, so equal hashes alone never make two keys equal.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TranspositionKey(GameState);

/// Hashes only what usually differs between the states of one search.
impl Hash for TranspositionKey {
    fn hash<H: Hasher>(&self, hasher: &mut H) {
        let GameState { board, hold, queue_cursor, combo, .. } = &self.0;
        (board, hold, queue_cursor, combo).hash(hasher);
    }
}

impl GameState {
    pub fn new(rules: Rules, garbage_seed: u32) -> Self {
        Self {
            rules,
            board: Board::default(),
            active: None,
            hold: None,
            hold_available: true,
            queue: VecDeque::new(),
            queue_cursor: 0,
            bag: BagBelief::default(),
            combo: -1,
            b2b: 0,
            garbage: GarbageQueue::new(garbage_seed),
            garbage_rows: 0,
            surge_charge: 0,
            opener_pieces_placed: 0,
            top_out: None,
        }
    }

    pub fn key(&self) -> TranspositionKey {
        TranspositionKey(self.clone())
    }

    /// The back-to-back level as the game shows it: the first difficult clear only starts a chain.
    pub fn b2b_level(&self) -> u16 {
        self.b2b.saturating_sub(1)
    }

    /// Garbage rows that would rise if the active piece locked after `ms` without a clear.
    pub fn rise_if_no_clear(&self, ms: u32) -> u8 {
        if self.top_out.is_some() || self.active.is_none() {
            return 0;
        }
        let mut garbage = self.garbage.clone();
        garbage.elapse(ms);
        garbage.rise(self.rise_limit(), &self.rules).into_iter().map(|(rows, _)| rows).sum()
    }

    fn rise_limit(&self) -> u8 {
        let cap = if self.rules.is_league() { u8::MAX } else { Rules::WELL_CAP };
        cap.saturating_sub(self.garbage_rows).min(Rules::RISE_CAP)
    }

    /// Queued garbage that still fits. In Friends that is up to `Rules::WELL_CAP` garbage rows.
    pub(crate) fn queued_rows(&self) -> i32 {
        let room = if self.rules.is_league() {
            self.board.columns().iter().fold(0, |rows, column| rows | column).leading_zeros()
        } else {
            Rules::WELL_CAP.saturating_sub(self.garbage_rows).into()
        };
        self.garbage.lines().min(room) as i32
    }

    /// The only way a game advances. An error leaves the state unchanged.
    pub fn apply(&mut self, action: Action) -> Result<Transition, RuleError> {
        self.rules.check_supported()?;
        if self.top_out.is_some() {
            return Err(RuleError::GameOver);
        }
        match action {
            Action::Reveal(piece) => {
                self.bag.reveal(piece)?;
                self.queue.push_back(piece);
                if self.active.is_none() {
                    self.spawn_next();
                }
            }
            Action::Elapse { ms } => self.garbage.elapse(ms),
            Action::Receive { lines, hole_hint } => {
                if let Some(hole) = hole_hint.filter(|&hole| hole as usize >= WIDTH) {
                    return Err(RuleError::HoleOutOfRange(hole));
                }
                self.garbage.receive(lines, hole_hint, &self.rules);
            }
            Action::Rotate180 if !self.rules.is_league() => return Err(RuleError::No180),
            _ => return self.steer(action),
        }
        Ok(Transition::Done)
    }

    fn steer(&mut self, action: Action) -> Result<Transition, RuleError> {
        let active = self.active.ok_or(RuleError::NoActivePiece)?;
        let turn = |quarter_turns| active.turned(&self.rules, &self.board, quarter_turns);
        let next = match action {
            Action::Left => active.moved(&self.board, -1, 0),
            Action::Right => active.moved(&self.board, 1, 0),
            Action::SoftDrop => active.moved(&self.board, 0, -1),
            Action::RotateCw => turn(1),
            Action::Rotate180 => turn(2),
            Action::RotateCcw => turn(3),
            Action::Hold => return self.swap_hold(active.piece),
            _ => return Ok(Transition::Locked(self.lock(active))),
        };
        self.active = next.or(self.active);
        Ok(next.map_or(Transition::Blocked, |_| Transition::Done))
    }

    fn spawn_next(&mut self) {
        if let Some(piece) = self.queue.pop_front() {
            self.queue_cursor += 1;
            self.spawn(piece);
        }
    }

    /// Pieces appear on the row above the visible well, then step down one row if they can.
    /// League pieces appear one row higher and stay, or after a clear as high as they need.
    pub(crate) fn spawn(&mut self, piece: Piece) {
        let league = self.rules.is_league();
        let mut spawned = ActivePiece::new(piece, WIDTH as i8 / 2 - 1, self.rules.spawn_row());
        if league && self.combo >= 0 {
            let top = 2 * VISIBLE_HEIGHT as i8;
            let mut higher = (spawned.y..top).map(|y| ActivePiece { y, ..spawned });
            let free = higher.find(|piece| self.board.fits(&piece.cells()));
            let inside = |piece: &ActivePiece| piece.cells().iter().all(|cell| cell.1 < top);
            spawned = free.filter(inside).unwrap_or(spawned);
        }
        self.active = Some(spawned);
        if !self.board.fits(&spawned.cells()) {
            self.top_out = Some(TopOut::BlockOut);
        } else if !league {
            self.active = spawned.moved(&self.board, 0, -1).or(self.active);
        }
    }

    fn swap_hold(&mut self, piece: Piece) -> Result<Transition, RuleError> {
        if !self.hold_available {
            return Ok(Transition::Blocked);
        }
        if self.hold.is_none() && self.queue.is_empty() {
            return Err(RuleError::QueueEmpty);
        }
        self.hold_available = false;
        match self.hold.replace(piece) {
            Some(held) => self.spawn(held),
            None => self.spawn_next(),
        }
        Ok(Transition::Done)
    }

    fn lock(&mut self, mut piece: ActivePiece) -> LockOutcome {
        while let Some(lower) = piece.moved(&self.board, 0, -1) {
            piece = lower;
        }
        let mut outcome = LockOutcome { spin: piece.spin, ..LockOutcome::default() };
        let cells = piece.cells();
        self.board.place(&cells);
        self.active = None;
        self.hold_available = true;
        let league = self.rules.is_league();
        if !league && cells.iter().all(|&(_, y)| y >= VISIBLE_HEIGHT as i8) {
            self.top_out = Some(TopOut::LockOut);
            return outcome;
        }

        let cleared = self.board.clear_full_rows();
        outcome.lines = cleared.count_ones() as u8;
        if outcome.lines > 0 {
            let dug = cleared & ((1 << self.garbage_rows) - 1);
            self.garbage_rows -= dug.count_ones() as u8;
            self.score_clear(&mut outcome, dug != 0);
        } else {
            self.combo = -1;
            self.raise_garbage(&mut outcome);
        }
        if league {
            self.opener_pieces_placed = Rules::OPENER_PIECES.min(self.opener_pieces_placed + 1);
            if self.opener_pieces_placed == Rules::OPENER_PIECES {
                self.garbage.opener_sent = 0;
            }
        }
        if self.top_out.is_none() {
            self.spawn_next();
            outcome.clutch = self.active.is_some_and(|next| next.y > self.rules.spawn_row());
        }
        outcome
    }

    fn score_clear(&mut self, outcome: &mut LockOutcome, dug: bool) {
        outcome.perfect_clear = self.board.is_empty();
        let difficult = outcome.lines == 4
            || outcome.spin != Spin::None
            || (outcome.perfect_clear && self.rules.is_league());
        self.combo = self.combo.saturating_add(1);
        outcome.back_to_back = difficult && self.b2b > 0;
        outcome.surge = if difficult { 0 } else { std::mem::take(&mut self.surge_charge) };
        self.b2b = if difficult { self.b2b.saturating_add(1) } else { 0 };
        if self.rules.is_league() {
            self.combo = self.combo.min(Rules::LEAGUE_CHAIN_CAP as i16);
            self.b2b = self.b2b.min(Rules::LEAGUE_CHAIN_CAP);
            self.surge_charge = league_surge(self.b2b);
            return self.send_league(outcome, dug);
        }
        let LockOutcome { lines, spin, back_to_back, perfect_clear, .. } = *outcome;
        outcome.attack = friends_attack(lines, spin, back_to_back, self.combo, perfect_clear);
        outcome.sent = self.garbage.cancel(outcome.attack);
        self.garbage.renew_grace(self.rules.grace_ms());
    }

    fn send_league(&mut self, outcome: &mut LockOutcome, dug: bool) {
        let LockOutcome { lines, spin, back_to_back, perfect_clear, .. } = *outcome;
        let clear = league_attack(lines, spin, back_to_back, self.combo, dug);
        let perfect = if perfect_clear { LEAGUE_PERFECT_CLEAR } else { 0 };
        let [first, second, third] = split_surge(outcome.surge);
        let opener = self.opener_pieces_placed < Rules::OPENER_PIECES;
        outcome.packets = [first, second, third, clear, perfect].map(|attack| {
            let (sent, extra) = self.garbage.cancel_league(attack, opener);
            outcome.attack += attack;
            outcome.sent += sent;
            outcome.opener_cancelled += extra;
            sent
        });
    }

    fn raise_garbage(&mut self, outcome: &mut LockOutcome) {
        for (rows, hole) in self.garbage.rise(self.rise_limit(), &self.rules) {
            if self.board.raise(rows, 1 << hole) {
                self.top_out = Some(TopOut::PushedOut);
            }
            self.garbage_rows += rows;
            outcome.garbage_risen += rows;
        }
    }
}
