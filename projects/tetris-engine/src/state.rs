use std::collections::VecDeque;

use serde::Serialize;

use crate::board::{Board, VISIBLE_HEIGHT, WIDTH};
use crate::garbage::GarbageQueue;
use crate::piece::{ActivePiece, Piece, Spin};
use crate::queue::BagBelief;
use crate::ruleset::{friends_attack, RuleError, Rules};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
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
    /// battle deliver it even when nothing is left: zero lines still restart the grace.
    Receive {
        lines: u16,
        hole_hint: Option<u8>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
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
    /// League only.
    pub surge_charge: u16,
    /// League only.
    pub opener_pieces_placed: u16,
    pub top_out: Option<TopOut>,
}

/// A cache key that owns the whole state, so equal hashes alone never make two keys equal.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct TranspositionKey(GameState);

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
                self.garbage.receive(lines, hole_hint, self.rules.grace_ms());
            }
            Action::Rotate180 => return Err(RuleError::No180),
            _ => return self.steer(action),
        }
        Ok(Transition::Done)
    }

    fn steer(&mut self, action: Action) -> Result<Transition, RuleError> {
        let active = self.active.ok_or(RuleError::NoActivePiece)?;
        let next = match action {
            Action::Left => active.moved(&self.board, -1, 0),
            Action::Right => active.moved(&self.board, 1, 0),
            Action::SoftDrop => active.moved(&self.board, 0, -1),
            Action::RotateCw => active.rotated(&self.board, true),
            Action::RotateCcw => active.rotated(&self.board, false),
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
    pub(crate) fn spawn(&mut self, piece: Piece) {
        let spawned = ActivePiece::new(piece, WIDTH as i8 / 2 - 1, VISIBLE_HEIGHT as i8);
        self.active = Some(spawned);
        if !self.board.fits(&spawned.cells()) {
            self.top_out = Some(TopOut::BlockOut);
        } else if let Some(lower) = spawned.moved(&self.board, 0, -1) {
            self.active = Some(lower);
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
        if cells.iter().all(|&(_, y)| y >= VISIBLE_HEIGHT as i8) {
            self.top_out = Some(TopOut::LockOut);
            return outcome;
        }

        let cleared = self.board.clear_full_rows();
        outcome.lines = cleared.count_ones() as u8;
        if outcome.lines > 0 {
            let dug = cleared & ((1 << self.garbage_rows) - 1);
            self.garbage_rows -= dug.count_ones() as u8;
            self.score_clear(&mut outcome);
        } else {
            self.combo = -1;
            self.raise_garbage(&mut outcome);
        }
        if self.top_out.is_none() {
            self.spawn_next();
        }
        outcome
    }

    fn score_clear(&mut self, outcome: &mut LockOutcome) {
        let difficult = outcome.lines == 4 || outcome.spin != Spin::None;
        self.combo = self.combo.saturating_add(1);
        outcome.back_to_back = difficult && self.b2b > 0;
        self.b2b = if difficult { self.b2b.saturating_add(1) } else { 0 };
        outcome.perfect_clear = self.board.is_empty();
        let LockOutcome { lines, spin, back_to_back, perfect_clear, .. } = *outcome;
        outcome.attack = friends_attack(lines, spin, back_to_back, self.combo, perfect_clear);
        outcome.sent = self.garbage.cancel(outcome.attack);
        self.garbage.renew_grace(self.rules.grace_ms());
    }

    fn raise_garbage(&mut self, outcome: &mut LockOutcome) {
        let room = Rules::WELL_CAP.saturating_sub(self.garbage_rows);
        for (rows, hole) in self.garbage.rise(room.min(Rules::RISE_CAP), self.rules.grace_ms()) {
            if self.board.raise(rows, 1 << hole) {
                self.top_out = Some(TopOut::PushedOut);
            }
            self.garbage_rows += rows;
            outcome.garbage_risen += rows;
        }
    }
}
