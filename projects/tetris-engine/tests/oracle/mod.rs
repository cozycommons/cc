//! A slow second implementation of the Friends rules. It shares only the public action and
//! outcome types with the kernel: rows of booleans, boxed shapes, the guideline kick tables,
//! one queue entry per garbage line, and timestamps instead of countdowns. The random
//! generator is shared; `rules.rs` checks it against piece orders from the real game.
use std::collections::VecDeque;

use tetris_engine::{Action, LockOutcome, Piece, Spin, TapRng, TopOut, Transition};

type Cells = Vec<(i32, i32)>;

pub struct Falling {
    pub piece: Piece,
    turn: usize,
    x: i32,
    y: i32,
    pub spin: Spin,
    fifth: bool,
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
    pub grid: [[bool; 10]; 40],
    pub garbage: [bool; 40],
    pub falling: Option<Falling>,
    pub hold: Option<Piece>,
    pub held: bool,
    pub next: VecDeque<Piece>,
    /// One entry per line: its attack's number and hole hint.
    pub pending: VecDeque<(u32, Option<u8>)>,
    attacks: u32,
    now: u64,
    clock_start: u64,
    speed_milli: u64,
    random: TapRng,
    hole: Option<u32>,
    pub combo: i16,
    pub b2b: u16,
    pub over: Option<TopOut>,
}

impl Oracle {
    pub fn new(grid: [[bool; 10]; 40], speed_milli: u32, seed: u32) -> Self {
        Self {
            grid,
            garbage: [false; 40],
            falling: None,
            hold: None,
            held: false,
            next: VecDeque::new(),
            pending: VecDeque::new(),
            attacks: 0,
            now: 0,
            clock_start: 0,
            speed_milli: speed_milli.into(),
            random: TapRng::new(seed),
            hole: None,
            combo: -1,
            b2b: 0,
            over: None,
        }
    }

    pub fn grace_left(&self) -> u64 {
        let served = (self.now - self.clock_start) * self.speed_milli;
        500_000u64.saturating_sub(served).div_ceil(self.speed_milli)
    }

    fn solid(&self, x: i32, y: i32) -> bool {
        !(0..10).contains(&x) || !(0..40).contains(&y) || self.grid[y as usize][x as usize]
    }

    fn free(&self, piece: &Falling) -> bool {
        piece.cells().iter().all(|&(x, y)| !self.solid(x, y))
    }

    fn shift(&mut self, dx: i32, dy: i32) -> bool {
        let p = self.falling.as_ref().unwrap();
        let (x, y) = (p.x + dx, p.y + dy);
        let moved = Falling { x, y, spin: Spin::None, fifth: false, ..*p };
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
        let Some(piece) = held.or_else(|| self.next.pop_front()) else { return };
        let y = if piece == Piece::I { 18 } else { 19 };
        self.falling = Some(Falling { piece, turn: 0, x: 3, y, spin: Spin::None, fifth: false });
        if !self.free(self.falling.as_ref().unwrap()) {
            self.over = Some(TopOut::BlockOut);
        } else {
            self.shift(0, -1);
        }
    }

    pub fn step(&mut self, action: Action) -> Transition {
        let moved = match action {
            Action::Reveal(piece) => {
                self.next.push_back(piece);
                if self.falling.is_none() {
                    self.enter(None);
                }
                true
            }
            Action::Elapse { ms } => {
                self.now += u64::from(ms);
                true
            }
            Action::Receive { lines, hole_hint } => {
                self.attacks += 1;
                self.pending.extend((0..lines).map(|_| (self.attacks, hole_hint)));
                self.clock_start = self.now;
                true
            }
            Action::Left => self.shift(-1, 0),
            Action::Right => self.shift(1, 0),
            Action::SoftDrop => self.shift(0, -1),
            Action::RotateCw => self.rotate(1),
            Action::RotateCcw => self.rotate(3),
            Action::Hold if self.held => false,
            Action::Hold => {
                self.held = true;
                let out = self.hold.replace(self.falling.take().unwrap().piece);
                self.enter(out);
                true
            }
            Action::HardDrop => return Transition::Locked(self.lock()),
            Action::Rotate180 => unreachable!(),
        };
        if moved {
            Transition::Done
        } else {
            Transition::Blocked
        }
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
        let kept: Vec<usize> = (0..40).filter(|&y| self.grid[y].contains(&false)).collect();
        outcome.lines = 40 - kept.len() as u8;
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
        outcome.perfect_clear = self.grid == [[false; 10]; 40];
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
        self.clock_start = self.now;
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
            let mut draw = |below| u32::from(self.random.draw()) % below;
            let hole = match (hint, self.hole) {
                (Some(hint), _) => hint.into(),
                (None, None) => draw(10),
                (None, Some(last)) if draw(100) < if count > 2 { 15 } else { 28 } => last,
                (None, Some(last)) => (last + 1 + draw(9)) % 10,
            };
            self.hole = Some(hole);
            for _ in 0..count {
                if self.grid[39].contains(&true) {
                    self.over = Some(TopOut::PushedOut);
                }
                self.grid.rotate_right(1);
                self.garbage.rotate_right(1);
                self.grid[0] = std::array::from_fn(|x| x != hole as usize);
                self.garbage[0] = true;
            }
            outcome.garbage_risen += count as u8;
            self.clock_start = self.now;
        }
    }
}
