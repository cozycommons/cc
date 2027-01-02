//! Head-to-head matches on rotated deals. See ARCHITECTURE.md, learning pipeline step 5.

use crate::game::Match;
use crate::rng::Rng;
use crate::score::Rules;
use crate::state::*;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

pub type Player<'a> = dyn Fn(&Hand, &mut Rng) -> Action + Sync + 'a;

#[derive(Clone, Copy, Default, Debug)]
pub struct Tally {
    pub deals: u64,
    /// Challenger chips per hand: sum and sum of squares over deals.
    sum: f64,
    squares: f64,
    hands: u64,
    pub wins: [u64; 2],
    pub deal_ins: [u64; 2],
    pub self_draws: [u64; 2],
    pub faan: [u64; 2],
    pub draws: u64,
    pub decisions: u64,
}

impl Tally {
    pub fn mean(&self) -> f64 {
        self.sum / self.deals as f64
    }

    pub fn standard_error(&self) -> f64 {
        let n = self.deals as f64;
        ((self.squares / n - self.mean().powi(2)).max(0.0) / (n - 1.0).max(1.0)).sqrt()
    }

    fn add(&mut self, o: &Tally) {
        self.deals += o.deals;
        self.sum += o.sum;
        self.squares += o.squares;
        self.hands += o.hands;
        self.draws += o.draws;
        self.decisions += o.decisions;
        for i in 0..2 {
            self.wins[i] += o.wins[i];
            self.deal_ins[i] += o.deal_ins[i];
            self.self_draws[i] += o.self_draws[i];
            self.faan[i] += o.faan[i];
        }
    }

    pub fn report(&self, z: f64, challengers: usize) -> String {
        let (m, e) = (self.mean(), self.standard_error() * z);
        let seats = [self.hands * challengers as u64, self.hands * (4 - challengers) as u64];
        let pct = |n: u64, i: usize| 100.0 * n as f64 / seats[i] as f64;
        let row = |i: usize| {
            format!(
                "win {:.1}% deal-in {:.1}% self-draw {:.0}% faan {:.2}",
                pct(self.wins[i], i),
                pct(self.deal_ins[i], i),
                100.0 * self.self_draws[i] as f64 / self.wins[i].max(1) as f64,
                self.faan[i] as f64 / self.wins[i].max(1) as f64
            )
        };
        format!(
            "chips/hand {m:+.3} [{:+.3}, {:+.3}] over {} deals\n  challenger: {}\n  incumbent:  {}\n  drawn {:.1}%, {:.0} decisions a hand",
            m - e,
            m + e,
            self.deals,
            row(0),
            row(1),
            100.0 * self.draws as f64 / self.hands as f64,
            self.decisions as f64 / self.hands as f64
        )
    }
}

/// Plays one deal once per seat rotation. `challengers` seats (1 or 3) use the first player.
fn deal(rules: &Rules, seed: u64, challengers: usize, players: [&Player; 2]) -> Tally {
    let mut t = Tally { deals: 1, ..Default::default() };
    let mut total = 0.0;
    let round_wind = (seed % 4) as u8;
    for odd in 0..4 {
        // The odd seat out is the lone challenger, or the lone incumbent.
        let side = |seat: usize| usize::from((seat == odd) != (challengers == 1));
        let mut h = Hand::deal(*rules, 0, round_wind, &mut Rng::from_seed(seed), &mut ());
        let mut rng = Rng::from_seed(seed ^ 0x5EED ^ odd as u64);
        while !h.is_over() {
            let action = players[side(h.to_move())](&h, &mut rng);
            h.apply(action, &mut ());
            t.decisions += 1;
        }
        let mut won = false;
        for w in h.wins() {
            won = true;
            let i = side(w.seat as usize);
            t.wins[i] += 1;
            t.faan[i] += w.score.faan as u64;
            if w.from < 4 {
                t.deal_ins[side(w.from as usize)] += 1;
            } else {
                t.self_draws[i] += 1;
            }
        }
        t.draws += u64::from(!won);
        let chips: i32 = (0..4).filter(|&s| side(s) == 0).map(|s| h.chips[s]).sum();
        total += chips as f64 / challengers as f64;
        t.hands += 1;
    }
    t.sum = total / 4.0;
    t.squares = t.sum * t.sum;
    t
}

pub fn run(rules: &Rules, first_seed: u64, deals: u64, challengers: usize, players: [&Player; 2], threads: usize) -> Tally {
    let next = AtomicU64::new(0);
    let total = Mutex::new(Tally::default());
    std::thread::scope(|scope| {
        for _ in 0..threads {
            scope.spawn(|| {
                let mut mine = Tally::default();
                loop {
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    if i >= deals {
                        break;
                    }
                    mine.add(&deal(rules, first_seed + i, challengers, players));
                }
                total.lock().unwrap().add(&mine);
            });
        }
    });
    total.into_inner().unwrap()
}

/// Plays matches with one odd seat and returns how often it finishes first. Shared first places count in part.
fn first_places(rules: &Rules, first_seed: u64, matches: u64, odd: &Player, rest: &Player, threads: usize) -> f64 {
    let next = AtomicU64::new(0);
    let total = Mutex::new(0.0);
    std::thread::scope(|scope| {
        for _ in 0..threads {
            scope.spawn(|| loop {
                let i = next.fetch_add(1, Ordering::Relaxed);
                if i >= matches {
                    break;
                }
                let seat = (i % 4) as usize;
                let mut rng = Rng::from_seed(first_seed ^ i.wrapping_mul(0x9E37_79B9));
                let mut m = Match::new(*rules, first_seed + i / 4, 0, &mut ());
                loop {
                    while !m.hand.is_over() {
                        let action = if m.hand.to_move() == seat { odd } else { rest }(&m.hand, &mut rng);
                        m.hand.apply(action, &mut ());
                    }
                    if m.is_over() {
                        break;
                    }
                    m.next_hand(&mut ());
                }
                let places = m.places();
                if places[seat] == 1 {
                    *total.lock().unwrap() += 1.0 / places.iter().filter(|&&p| p == 1).count() as f64;
                }
            });
        }
    });
    total.into_inner().unwrap() / matches as f64
}

/// How many rating points `a` is above `b`, and the standard error. First places follow strength odds, which is
/// how the page rates players too. Each side takes a turn as the odd seat out.
pub fn rating_gap(rules: &Rules, first_seed: u64, matches: u64, a: &Player, b: &Player, threads: usize) -> (f64, f64) {
    let points = |p: f64| 400.0 * (3.0 * p / (1.0 - p)).log10();
    // The slope of `points` times the standard error of a proportion.
    let error = |p: f64| 400.0 / std::f64::consts::LN_10 / (p * (1.0 - p) * matches as f64).sqrt();
    let up = first_places(rules, first_seed, matches, a, b, threads);
    let down = first_places(rules, first_seed + matches, matches, b, a, threads);
    ((points(up) - points(down)) / 2.0, error(up).hypot(error(down)) / 2.0)
}
