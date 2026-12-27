//! A slow second implementation of the Friends rules. It shares only the public action and
//! outcome types with the kernel: rows of booleans, boxed shapes, the guideline kick tables,
//! one queue entry per garbage line, and time counted up. `rules.rs` checks the shared generator.
use std::collections::VecDeque;

use tetris_engine::{Action, LockOutcome, PendingBatch, Piece, Spin, TapRng, TopOut, Transition};

type Cells = Vec<(i32, i32)>;

pub struct Falling {
    pub piece: Piece,
    pub turn: usize,
    x: i32,
    y: i32,
    pub spin: Spin,
    pub fifth: bool,
}

impl Falling {
    pub fn cells(&self) -> Cells {
        let (size, mut cells): (i32, Cells) = match self.piece {
            Piece::I => (4, vec![(0, 2), (1, 2), (2, 2), (3, 2)]),
            Piece::O => (4, vec![(1, 1), (2, 1), (1, 2), (2, 2)]),
            Piece::T => (3, vec![(0, 1), (1, 1), (2, 1), (1, 2)]),
            Piece::S => (3, vec![(0, 1), (1, 1), (1, 2), (2, 2)]),
            Piece::Z => (3, vec![(0, 2), (1, 2), (1, 1), (2, 1)]),
            Piece::J => (3, vec![(0, 2), (0, 1), (1, 1), (2, 1)]),
            Piece::L => (3, vec![(2, 2), (0, 1), (1, 1), (2, 1)]),
        };
        for _ in 0..if self.piece == Piece::O { 0 } else { self.turn } {
            cells = cells.iter().map(|&(x, y)| (y, size - 1 - x)).collect();
        }
        cells.sort_unstable();
        cells.iter().map(|&(x, y)| (x + self.x, y + self.y)).collect()
    }
}

fn kicks(piece: Piece, from: usize, to: usize) -> Cells {
    let (sign, table) = match (piece, from, to) {
        (Piece::O, _, _) => return vec![(0, 0)],
        (Piece::I, 0, 1) | (Piece::I, 3, 2) => (1, [(-2, 0), (1, 0), (-2, -1), (1, 2)]),
        (Piece::I, 1, 0) | (Piece::I, 2, 3) => (-1, [(-2, 0), (1, 0), (-2, -1), (1, 2)]),
        (Piece::I, 1, 2) | (Piece::I, 0, 3) => (1, [(-1, 0), (2, 0), (-1, 2), (2, -1)]),
        (Piece::I, _, _) => (-1, [(-1, 0), (2, 0), (-1, 2), (2, -1)]),
        (_, _, 1) => (1, [(-1, 0), (-1, 1), (0, -2), (-1, -2)]),
        (_, 1, _) => (-1, [(-1, 0), (-1, 1), (0, -2), (-1, -2)]),
        (_, _, 3) => (1, [(1, 0), (1, 1), (0, -2), (1, -2)]),
        _ => (-1, [(1, 0), (1, 1), (0, -2), (1, -2)]),
    };
    let rest = table.iter().map(|&(x, y)| (sign * x, sign * y));
    std::iter::once((0, 0)).chain(rest).collect()
}

pub struct Oracle {
    pub grid: [[bool; 10]; 64],
    pub garbage: [bool; 64],
    pub falling: Option<Falling>,
    pub hold: Option<Piece>,
    pub held: bool,
    /// Every piece revealed so far. The first `taken` have spawned.
    pub revealed: Vec<Piece>,
    pub taken: usize,
    /// One entry per line: its attack's number and hole hint.
    pending: VecDeque<(u32, Option<u8>)>,
    attacks: u32,
    /// Milliseconds since the grace began, times the speed in thousandths.
    waited: u64,
    pub speed_milli: u64,
    pub random: TapRng,
    pub hole: Option<u8>,
    pub combo: i16,
    pub b2b: u16,
    pub over: Option<TopOut>,
}

impl Oracle {
    pub fn new(grid: [[bool; 10]; 64], speed_milli: u32, seed: u32) -> Self {
        Self {
            grid,
            garbage: [false; 64],
            falling: None,
            hold: None,
            held: false,
            revealed: vec![],
            taken: 0,
            pending: VecDeque::new(),
            attacks: 0,
            waited: 0,
            speed_milli: speed_milli.into(),
            random: TapRng::new(seed),
            hole: None,
            combo: -1,
            b2b: 0,
            over: None,
        }
    }

    pub fn batches(&self) -> Vec<PendingBatch> {
        let lines: Vec<_> = self.pending.iter().collect();
        let grace_ms = self.grace_left();
        let batches = lines.chunk_by(|a, b| a.0 == b.0);
        batches
            .map(|b| PendingBatch { lines: b.len() as u16, grace_ms, hole_hint: b[0].1 })
            .collect()
    }

    fn grace_left(&self) -> u32 {
        500_000u64.saturating_sub(self.waited).div_ceil(self.speed_milli) as u32
    }

    fn solid(&self, x: i32, y: i32) -> bool {
        !(0..10).contains(&x) || !(0..64).contains(&y) || self.grid[y as usize][x as usize]
    }

    fn free(&self, piece: &Falling) -> bool {
        piece.cells().iter().all(|&(x, y)| !self.solid(x, y))
    }

    fn shift(&mut self, dx: i32, dy: i32) -> bool {
        let p = self.falling.as_ref().unwrap();
        let moved = Falling { x: p.x + dx, y: p.y + dy, spin: Spin::None, fifth: false, ..*p };
        let free = self.free(&moved);
        if free {
            self.falling = Some(moved);
        }
        free
    }

    fn rotate(&mut self, by: usize) -> bool {
        let p = self.falling.as_ref().unwrap();
        let turn = (p.turn + by) % 4;
        for (i, (dx, dy)) in kicks(p.piece, p.turn, turn).into_iter().enumerate() {
            let mut q = Falling { turn, x: p.x + dx, y: p.y + dy, ..*p };
            if self.free(&q) {
                if q.piece == Piece::T {
                    q.fifth = i == 4 || (i == 0 && p.fifth);
                    let corners =
                        [(0, 2), (2, 2), (2, 0), (0, 0)].map(|(x, y)| self.solid(q.x + x, q.y + y));
                    let front = corners[turn] && corners[(turn + 1) % 4];
                    q.spin = match corners.iter().filter(|&&c| c).count() {
                        3 | 4 if front || q.fifth => Spin::Full,
                        3 | 4 => Spin::Mini,
                        _ => Spin::None,
                    };
                }
                self.falling = Some(q);
                return true;
            }
        }
        false
    }

    fn enter(&mut self, held: Option<Piece>) {
        let Some(piece) = held.or(self.revealed.get(self.taken).copied()) else { return };
        self.taken += usize::from(held.is_none());
        let y = if piece == Piece::I { 18 } else { 19 };
        self.falling = Some(Falling { piece, turn: 0, x: 3, y, spin: Spin::None, fifth: false });
        if !self.free(self.falling.as_ref().unwrap()) {
            self.over = Some(TopOut::BlockOut);
        } else {
            self.shift(0, -1);
        }
    }

    pub fn step(&mut self, action: Action) -> Transition {
        let mut moved = true;
        match action {
            Action::Reveal(piece) => {
                self.revealed.push(piece);
                if self.falling.is_none() {
                    self.enter(None);
                }
            }
            Action::Elapse { ms } => self.waited += u64::from(ms) * self.speed_milli,
            Action::Receive { lines, hole_hint } => {
                self.attacks += 1;
                self.pending.extend((0..lines).map(|_| (self.attacks, hole_hint)));
                self.waited = 0;
            }
            Action::Left => moved = self.shift(-1, 0),
            Action::Right => moved = self.shift(1, 0),
            Action::SoftDrop => moved = self.shift(0, -1),
            Action::RotateCw => moved = self.rotate(1),
            Action::RotateCcw => moved = self.rotate(3),
            Action::Hold if self.held => moved = false,
            Action::Hold => {
                self.held = true;
                let out = self.hold.replace(self.falling.take().unwrap().piece);
                self.enter(out);
            }
            Action::HardDrop => return Transition::Locked(self.lock()),
            Action::Rotate180 => unreachable!(),
        }
        [Transition::Blocked, Transition::Done][usize::from(moved)]
    }

    fn lock(&mut self) -> LockOutcome {
        while self.shift(0, -1) {}
        let piece = self.falling.take().unwrap();
        self.held = false;
        let mut outcome = LockOutcome { spin: piece.spin, ..Default::default() };
        for (x, y) in piece.cells() {
            self.grid[y as usize][x as usize] = true;
        }
        if piece.cells().iter().all(|&(_, y)| y >= 20) {
            self.over = Some(TopOut::LockOut);
            return outcome;
        }
        let kept: Vec<usize> = (0..64).filter(|&y| self.grid[y].contains(&false)).collect();
        outcome.lines = 64 - kept.len() as u8;
        if outcome.lines > 0 {
            self.grid = std::array::from_fn(|y| kept.get(y).map_or([false; 10], |&k| self.grid[k]));
            self.garbage = std::array::from_fn(|y| kept.get(y).is_some_and(|&k| self.garbage[k]));
            self.clear(&mut outcome);
        } else {
            self.combo = -1;
            self.rise(&mut outcome);
        }
        if self.over.is_none() {
            self.enter(None);
        }
        outcome
    }

    fn clear(&mut self, outcome: &mut LockOutcome) {
        let hard = outcome.lines == 4 || outcome.spin != Spin::None;
        let chained = hard && self.b2b > 0;
        self.b2b = if hard { self.b2b + 1 } else { 0 };
        self.combo += 1;
        outcome.back_to_back = chained;
        outcome.perfect_clear = self.grid == [[false; 10]; 64];
        outcome.attack = match (outcome.lines, outcome.spin) {
            (1, Spin::None) | (2, Spin::Mini) => 0,
            (2, Spin::None) => 1,
            (3, Spin::None) => 2,
            (4, _) => 4 + 2 * u16::from(chained),
            (1, Spin::Mini) => 1 + u16::from(chained),
            (lines, _) => u16::from(lines) * if chained { 3 } else { 2 },
        };
        outcome.attack += ((self.combo + 1) / 2).min(4) as u16;
        outcome.attack += if outcome.perfect_clear { 10 } else { 0 };
        let uncancelled = (0..outcome.attack).filter(|_| self.pending.pop_front().is_none());
        outcome.sent = uncancelled.count() as u16;
        self.waited = 0;
    }

    fn rise(&mut self, outcome: &mut LockOutcome) {
        if self.grace_left() > 0 {
            return;
        }
        let room = 20 - self.garbage.iter().filter(|&&g| g).count();
        let mut rows: Vec<_> = self.pending.drain(..room.min(8).min(self.pending.len())).collect();
        while let Some(&(attack, hint)) = rows.first() {
            let count = rows.iter().filter(|row| row.0 == attack).count();
            rows.drain(..count);
            let mut draw = |below| (self.random.draw() % below) as u8;
            let hole = match (hint, self.hole) {
                (Some(hint), _) => hint,
                (None, None) => draw(10),
                (None, Some(last)) if draw(100) < if count > 2 { 15 } else { 28 } => last,
                (None, Some(last)) => (last + 1 + draw(9)) % 10,
            };
            self.hole = Some(hole);
            for _ in 0..count {
                if self.grid[63].contains(&true) {
                    self.over = Some(TopOut::PushedOut);
                }
                self.grid.rotate_right(1);
                self.garbage.rotate_right(1);
                self.grid[0] = std::array::from_fn(|x| x != hole as usize);
                self.garbage[0] = true;
            }
            outcome.garbage_risen += count as u8;
            self.waited = 0;
        }
    }
}
