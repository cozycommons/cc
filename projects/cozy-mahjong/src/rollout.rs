//! Playouts over sampled hidden hands. They use only what the acting seat can see.

use crate::bots::{self, QUICK};
use crate::plan::*;
use crate::rng::Rng;
use crate::shape::Shape;
use crate::state::*;
use crate::tiles::*;

/// The same table as `seat` sees it, with plausible hidden hands and a fresh wall.
pub fn imagine(h: &Hand, seat: usize, rng: &mut Rng) -> Hand {
    let mut world = *h;
    world.resample(seat, rng, settle_hand);
    world
}

/// Random hands are too weak. Lets a sampled opponent draw and discard toward a real hand, as often as it has played.
fn settle_hand(h: &Hand, seat: usize, hand: &mut Counts, loose: &mut Counts, rng: &mut Rng) {
    let turns = h.discards().iter().filter(|d| d.seat as usize == seat).count();
    if turns == 0 || h.hand_len(seat) < 4 {
        return;
    }
    let o = Outlook::with(h, seat, h.melds(seat), *loose, brain(&h.rules));
    let mut shape = Shape::new(hand);
    let mut rated: Vec<(f32, Route)> =
        o.routes(hand).into_iter().map(|r| (o.worth(&r, o.distance(&r, &shape, hand)), r)).collect();
    rated.sort_by(|a, b| b.0.total_cmp(&a.0));
    rated.truncate(3);
    let mut pool = [0u8; 144];
    let mut n = 0;
    for t in 0..KINDS {
        for _ in 0..loose[t] {
            pool[n] = t as u8;
            n += 1;
        }
    }
    if n == 0 {
        return;
    }
    for _ in 0..(turns * 2).div_ceil(3) {
        let slot = rng.gen_range(n);
        let drawn = pool[slot];
        hand[drawn as usize] += 1;
        shape.update(hand, drawn);
        let mut best = (drawn, -1.0);
        for t in 0..KINDS as u8 {
            if hand[t as usize] == 0 {
                continue;
            }
            hand[t as usize] -= 1;
            let mut next = shape;
            next.update(hand, t);
            let value = rated.iter().map(|(_, r)| o.worth(r, o.distance(r, &next, hand))).fold(0.0, f32::max);
            hand[t as usize] += 1;
            let value = value * (1.0 + 0.02 * rng.next_f32());
            if value > best.1 {
                best = (t, value);
            }
        }
        hand[best.0 as usize] -= 1;
        shape.update(hand, best.0);
        loose[drawn as usize] -= 1;
        loose[best.0 as usize] += 1;
        pool[slot] = best.0;
    }
}

/// What playouts say about one action.
#[derive(Clone, Copy, Debug)]
pub struct Estimate {
    pub action: Action,
    pub worlds: u32,
    pub chips: f64,
    squares: f64,
    pub wins: u32,
    pub deal_ins: u32,
}

impl Estimate {
    pub fn mean(&self) -> f64 {
        self.chips / self.worlds.max(1) as f64
    }

    pub fn standard_error(&self) -> f64 {
        let n = self.worlds.max(2) as f64;
        ((self.squares / n - self.mean().powi(2)).max(0.0) / (n - 1.0)).sqrt()
    }

    pub fn win_rate(&self) -> f64 {
        self.wins as f64 / self.worlds.max(1) as f64
    }

    pub fn deal_in_rate(&self) -> f64 {
        self.deal_ins as f64 / self.worlds.max(1) as f64
    }
}

/// Plays every action in the same sampled worlds, then spends more worlds on the better half, and so on.
/// Returns the estimates, best first. Chips are for the rest of the hand.
pub fn search(h: &Hand, actions: &[Action], first_round: usize, rng: &mut Rng) -> Vec<Estimate> {
    let seat = h.to_move();
    let fresh = |&action| Estimate { action, worlds: 0, chips: 0.0, squares: 0.0, wins: 0, deal_ins: 0 };
    let mut all: Vec<Estimate> = actions.iter().map(fresh).collect();
    let (mut live, mut worlds) = (all.len(), first_round);
    loop {
        for _ in 0..worlds {
            let world = imagine(h, seat, rng);
            let seed = rng.next_u64();
            for e in &mut all[..live] {
                let (chips, won, dealt_in) = playout(world, seat, e.action, seed);
                let chips = (chips - h.chips[seat]) as f64;
                e.worlds += 1;
                e.chips += chips;
                e.squares += chips * chips;
                e.wins += u32::from(won);
                e.deal_ins += u32::from(dealt_in);
            }
        }
        all[..live].sort_by(|a, b| b.mean().total_cmp(&a.mean()));
        if live <= 2 {
            return all;
        }
        live = live.div_ceil(2);
        worlds = worlds * 3 / 2;
    }
}

/// Playout estimates and values for `actions`, in their order. Playouts are noisy, so the value of a discard leans on
/// the planner when few were played and on the playouts when many were.
pub fn judge(h: &Hand, actions: &[Action], first_round: usize, rng: &mut Rng) -> (Vec<Estimate>, Vec<f64>) {
    const TRUST: f64 = 24.0;
    let found = search(h, actions, first_round, rng);
    let seat = h.to_move();
    let planned = if h.phase == Phase::Turn {
        bots::rank_discards(h, seat, &h.hands[seat], h.melds(seat), &bots::style(3))
    } else {
        Vec::new()
    };
    let prior = |a: Action| planned.iter().find(|c| c.action == a).map(|c| c.value as f64);
    let top = planned.iter().map(|c| c.value as f64).fold(f64::MIN, f64::max);
    let leader = found.iter().find(|e| prior(e.action).is_some()).map_or(0.0, Estimate::mean);
    let ordered: Vec<Estimate> = actions.iter().map(|&a| *found.iter().find(|e| e.action == a).unwrap()).collect();
    let values = ordered.iter().map(|e| match prior(e.action) {
        Some(p) => (e.chips + TRUST * (leader - top + p)) / (e.worlds as f64 + TRUST),
        None => e.mean(),
    });
    let values = values.collect();
    (ordered, values)
}

fn playout(mut h: Hand, seat: usize, action: Action, seed: u64) -> (i32, bool, bool) {
    let mut rng = Rng::from_seed(seed);
    h.apply(action, &mut ());
    while !h.is_over() {
        let action = bots::choose(&h, &QUICK, &mut rng);
        h.apply(action, &mut ());
    }
    let won = h.wins().any(|w| w.seat as usize == seat);
    (h.chips[seat], won, h.wins().any(|w| w.from as usize == seat))
}
