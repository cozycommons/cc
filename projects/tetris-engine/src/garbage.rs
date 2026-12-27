use std::collections::VecDeque;

use crate::board::WIDTH;
use crate::queue::TapRng;

/// One attack waiting to rise, or what is left of it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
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

    /// Swaps the hidden hole generator for a made-up one, so a search cannot see real holes.
    pub(crate) fn conceal(&mut self, sample: u32) {
        self.rng = TapRng::new(sample);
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
        let repeat_percent = if rows <= 2 { 28 } else { 15 };
        let hole = match (hole_hint, self.last_hole) {
            (Some(hole), _) => hole,
            (None, None) => (self.rng.draw() % width) as u8,
            (None, Some(last)) if self.rng.draw() % 100 < repeat_percent => last,
            (None, Some(last)) => {
                ((u16::from(last) + 1 + self.rng.draw() % (width - 1)) % width) as u8
            }
        };
        self.last_hole = Some(hole);
        hole
    }
}
