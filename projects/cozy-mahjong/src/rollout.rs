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

/// The real hidden hands with a fresh wall. Only for training labels, which may know more than the player.
pub fn reveal(h: &Hand, _: usize, rng: &mut Rng) -> Hand {
    let mut world = *h;
    world.shuffle_wall(rng);
    world
}

type Dealer = fn(&Hand, usize, &mut Rng) -> Hand;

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
    // Rounds and the pull of live tiles are fitted with `mj-arena belief`, so that imagined hands are as far along and
    // as dangerous as real ones.
    let rounds = (0.8 * turns as f32 + 1.5 * h.melds(seat).len() as f32).round() as usize;
    for _ in 0..rounds {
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
            let value = value * (1.0 - 0.005 * company(hand, loose, t));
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

/// How many live copies and neighbors a tile has. Players drop the lonely ones first.
fn company(hand: &Counts, loose: &Counts, t: u8) -> f32 {
    let mut live = 3.0 * (hand[t as usize] as f32) + loose[t as usize] as f32;
    if !is_honor(t) {
        let r = rank(t) as i32;
        for d in [-2i32, -1, 1, 2] {
            if (0..9).contains(&(r + d)) {
                let u = (t as i32 + d) as usize;
                live += (if d.abs() == 1 { 1.0 } else { 0.5 }) * (hand[u] as f32 * 2.0 + loose[u] as f32 * 0.5);
            }
        }
    }
    live
}

/// What playouts say about one action.
#[derive(Clone, Copy, Debug)]
pub struct Estimate {
    pub action: Action,
    pub worlds: u32,
    chips: f64,
    squares: f64,
    /// Chips above the planner's favorite in the same worlds.
    gain: f64,
    gain_squares: f64,
    pub wins: u32,
    pub deal_ins: u32,
    /// What the planner expects, in chips above its favorite.
    pub planned: f64,
    /// Likely chips over the rest of the hand, given the planner's opinion and the playouts.
    pub value: f64,
}

impl Estimate {
    pub fn mean(&self) -> f64 {
        self.chips / self.worlds.max(1) as f64
    }

    pub fn standard_error(&self) -> f64 {
        spread(self.chips, self.squares, self.worlds, 0.0, 0.0)
    }

    pub fn win_rate(&self) -> f64 {
        self.wins as f64 / self.worlds.max(1) as f64
    }

    pub fn deal_in_rate(&self) -> f64 {
        self.deal_ins as f64 / self.worlds.max(1) as f64
    }

    pub fn mean_gain(&self) -> f64 {
        self.gain / self.worlds.max(1) as f64
    }

    /// Standard error of the mean gain. A few playouts say little about the noise, so a typical amount is mixed in.
    pub fn gain_error(&self, h: &Hand) -> f64 {
        spread(self.gain, self.gain_squares, self.worlds, 6.0, trust(h).noise)
    }

    /// The gain after weighing the planner's opinion against the playouts.
    fn likely_gain(&self, h: &Hand) -> f64 {
        let (gain, error) = (self.mean_gain(), self.gain_error(h));
        if !self.planned.is_finite() {
            return gain;
        }
        let doubt = trust(h).doubt.powi(2);
        self.planned + doubt / (doubt + error * error) * (gain - self.planned)
    }
}

/// Standard error of a mean, as if `extra` more samples had shown a spread of `typical`.
fn spread(sum: f64, squares: f64, n: u32, extra: f64, typical: f64) -> f64 {
    let n = n.max(1) as f64;
    let around = (squares - sum * sum / n).max(0.0) + extra * typical * typical;
    (around / (n - 1.0 + extra).max(1.0) / n).sqrt()
}

/// How planner values relate to chips, fitted to deep playouts with `python/calibrate.py`.
pub struct Trust {
    /// Chips per unit of planner value.
    pub scale: f64,
    /// How far the planner is usually off, in chips.
    pub doubt: f64,
    /// Typical spread of a gain over single worlds, in chips.
    pub noise: f64,
}

pub fn trust(h: &Hand) -> &'static Trust {
    const CLASSIC: Trust = Trust { scale: 1.0, doubt: 1.3, noise: 26.0 };
    const CASUAL: Trust = Trust { scale: 2.6, doubt: 1.5, noise: 13.0 };
    if h.rules.casual { &CASUAL } else { &CLASSIC }
}

fn prepare(h: &Hand, actions: &[Action]) -> (Action, Vec<Estimate>) {
    let values = bots::rate(h, actions, &bots::style(3));
    let lead = bots::favorite(actions, &values);
    let top = values.iter().copied().fold(f32::MIN, f32::max);
    let blank = |(&action, &value): (&Action, &f32)| {
        let planned = trust(h).scale * (value - top) as f64;
        Estimate { action, worlds: 0, chips: 0.0, squares: 0.0, gain: 0.0, gain_squares: 0.0, wins: 0, deal_ins: 0, planned, value: 0.0 }
    };
    (lead, actions.iter().zip(&values).map(blank).collect())
}

/// Plays every action in the same sampled worlds, then spends more worlds on the better half, and so on.
/// Best first.
pub fn search(h: &Hand, actions: &[Action], first_round: usize, rng: &mut Rng) -> Vec<Estimate> {
    let (lead, mut all) = prepare(h, actions);
    let (mut live, mut worlds) = (all.len(), first_round);
    loop {
        play_worlds(h, lead, &mut all[..live], worlds, imagine, rng);
        if live <= 2 {
            break;
        }
        live = live.div_ceil(2);
        worlds = worlds * 3 / 2;
        // The others are measured against the favorite, so it always stays.
        let at = all.iter().position(|e| e.action == lead).unwrap();
        if at >= live {
            all.swap(at, live - 1);
        }
    }
    // Actions that dropped out early were valued against the favorite's average at that time. Use its final one for all.
    let par = all.iter().find(|e| e.action == lead).unwrap().mean();
    for e in &mut all {
        e.value = par + if e.action == lead { 0.0 } else { e.likely_gain(h) };
    }
    // An action that dropped out after a few worlds cannot beat the ones that played on.
    let most = all.iter().map(|e| e.worlds).max().unwrap();
    let best = all.iter().filter(|e| e.worlds == most).map(|e| e.value).fold(f64::MIN, f64::max);
    for e in all.iter_mut().filter(|e| e.worlds < most) {
        e.value = e.value.min(best);
    }
    all.sort_by(|a, b| b.value.total_cmp(&a.value).then(b.worlds.cmp(&a.worlds)));
    all
}

/// Plays every action in the same `worlds` from `dealer`, all of them equally often. Best first.
pub fn compare(h: &Hand, actions: &[Action], worlds: usize, dealer: Dealer, rng: &mut Rng) -> Vec<Estimate> {
    let (lead, mut all) = prepare(h, actions);
    play_worlds(h, lead, &mut all, worlds, dealer, rng);
    all
}

fn play_worlds(h: &Hand, lead: Action, options: &mut [Estimate], worlds: usize, dealer: Dealer, rng: &mut Rng) {
    let seat = h.to_move();
    let at = options.iter().position(|e| e.action == lead).expect("the favorite plays along");
    options.swap(0, at);
    for _ in 0..worlds {
        let world = dealer(h, seat, rng);
        let seed = rng.next_u64();
        let mut par = 0.0;
        for (i, e) in options.iter_mut().enumerate() {
            let (chips, won, dealt_in) = playout(world, seat, e.action, seed);
            let chips = (chips - h.chips[seat]) as f64;
            if i == 0 {
                par = chips;
            }
            e.worlds += 1;
            e.chips += chips;
            e.squares += chips * chips;
            e.gain += chips - par;
            e.gain_squares += (chips - par).powi(2);
            e.wins += u32::from(won);
            e.deal_ins += u32::from(dealt_in);
        }
    }
    let par = options[0].mean();
    for (i, e) in options.iter_mut().enumerate() {
        e.value = par + if i == 0 { 0.0 } else { e.likely_gain(h) };
    }
    options.sort_by(|a, b| b.value.total_cmp(&a.value));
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
