use std::collections::VecDeque;

use serde::Deserialize;

use crate::board::WIDTH;
use crate::queue::TapRng;

/// One attack waiting to rise, or what is left of it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PendingBatch {
    pub lines: u16,
    /// Zero once the batch can rise. Friends keeps one clock, so all its batches agree.
    pub grace_ms: u32,
    /// A known hole column. Without one the column is drawn when the batch rises.
    pub hole_hint: Option<u8>,
}

/// Attacks waiting to rise into one well, oldest first.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct GarbageQueue {
    batches: VecDeque<PendingBatch>,
    last_hole: Option<u8>,
    rng: TapRng,
}

impl GarbageQueue {
    /// Friends seeds player `n`'s holes with the game seed plus `n + 1`.
    pub fn new(seed: u32) -> Self {
        Self { batches: VecDeque::new(), last_hole: None, rng: TapRng::new(seed) }
    }

    /// A queue as an onlooker sees it, without the generator that draws the holes.
    pub fn seen(batches: impl IntoIterator<Item = PendingBatch>, last_hole: Option<u8>) -> Self {
        Self { batches: batches.into_iter().collect(), last_hole, rng: TapRng::new(0) }
    }

    pub fn batches(&self) -> impl ExactSizeIterator<Item = &PendingBatch> {
        self.batches.iter()
    }

    pub fn lines(&self) -> u32 {
        self.batches.iter().map(|b| u32::from(b.lines)).sum()
    }

    /// The last hole column and the generator that draws the next one.
    pub fn hole_history(&self) -> (Option<u8>, TapRng) {
        (self.last_hole, self.rng)
    }

    /// Replaces the hole generator with a fixed one, so nothing can be learned from it.
    pub(crate) fn conceal(&mut self) {
        self.rng = TapRng::new(0);
    }

    /// Whether the next `rows` rows to rise have a hole nobody knows yet.
    pub(crate) fn is_unknown(&self, rows: u8) -> bool {
        let mut left = u16::from(rows);
        self.batches.iter().any(|batch| {
            let rises = left > 0;
            left = left.saturating_sub(batch.lines);
            rises && batch.hole_hint.is_none()
        })
    }

    /// Fills in the unknown holes with one of `guesses` evenly spread guesses. Ten guesses try
    /// every column once.
    pub(crate) fn guess_holes(&mut self, guess: usize, guesses: usize) {
        let mut last = self.last_hole.map(usize::from);
        for (index, batch) in self.batches.iter_mut().enumerate() {
            let percent = ((guess + index) % guesses * 100 + 50) / guesses;
            let repeat = usize::from(repeat_percent(batch.lines));
            let hole = match (batch.hole_hint, last) {
                (Some(hole), _) => hole.into(),
                (None, None) => percent * WIDTH / 100,
                (None, Some(last)) if percent < repeat => last,
                (None, Some(last)) => {
                    (last + 1 + (percent - repeat) * (WIDTH - 1) / (100 - repeat)) % WIDTH
                }
            };
            batch.hole_hint = Some(hole as u8);
            last = Some(hole);
        }
    }

    /// Undoes `guess_holes` for what is left of the queue `before` it.
    pub(crate) fn forget_guesses(&mut self, before: &Self) {
        let gone = before.batches.len() - self.batches.len();
        for (batch, old) in self.batches.iter_mut().zip(before.batches.iter().skip(gone)) {
            batch.hole_hint = old.hole_hint;
        }
    }

    /// Restarts the clock for everything queued. A fully cancelled attack arrives as zero
    /// lines, which queues nothing but still restarts the clock.
    pub(crate) fn receive(&mut self, lines: u16, hole_hint: Option<u8>, grace_ms: u32) {
        if lines > 0 {
            self.batches.push_back(PendingBatch { lines, grace_ms, hole_hint });
        }
        self.renew_grace(grace_ms);
    }

    pub(crate) fn renew_grace(&mut self, grace_ms: u32) {
        for batch in &mut self.batches {
            batch.grace_ms = grace_ms;
        }
    }

    pub(crate) fn elapse(&mut self, ms: u32) {
        for batch in &mut self.batches {
            batch.grace_ms = batch.grace_ms.saturating_sub(ms);
        }
    }

    /// Cancels the oldest lines first and returns the attack that is left over.
    pub(crate) fn cancel(&mut self, mut attack: u16) -> u16 {
        while let Some((taken, _)) = self.take_front(attack) {
            attack -= taken;
        }
        attack
    }

    /// Takes up to `limit` ready lines, oldest first, as `(rows, hole column)` groups. What
    /// stays behind waits a new grace.
    pub(crate) fn rise(&mut self, limit: u8, grace_ms: u32) -> Vec<(u8, u8)> {
        let mut rises = Vec::new();
        let ready = self.batches.front().is_some_and(|batch| batch.grace_ms == 0);
        let mut left = if ready { u16::from(limit) } else { 0 };
        while let Some((taken, hole_hint)) = self.take_front(left) {
            left -= taken;
            rises.push((taken as u8, self.next_hole(taken, hole_hint)));
        }
        if !rises.is_empty() {
            self.renew_grace(grace_ms);
        }
        rises
    }

    fn take_front(&mut self, limit: u16) -> Option<(u16, Option<u8>)> {
        let front = self.batches.front_mut().filter(|_| limit > 0)?;
        let taken = front.lines.min(limit);
        let hole_hint = front.hole_hint;
        front.lines -= taken;
        if front.lines == 0 {
            self.batches.pop_front();
        }
        Some((taken, hole_hint))
    }

    fn next_hole(&mut self, rows: u16, hole_hint: Option<u8>) -> u8 {
        let width = WIDTH as u16;
        let hole = match (hole_hint, self.last_hole) {
            (Some(hole), _) => hole,
            (None, None) => (self.rng.draw() % width) as u8,
            (None, Some(last)) if self.rng.draw() % 100 < repeat_percent(rows) => last,
            (None, Some(last)) => {
                ((u16::from(last) + 1 + self.rng.draw() % (width - 1)) % width) as u8
            }
        };
        self.last_hole = Some(hole);
        hole
    }
}

/// How often a new hole lines up with the last one.
fn repeat_percent(rows: u16) -> u16 {
    [28, 15][usize::from(rows > 2)]
}
