//! What self-play says about the game, for STRATEGY_GUIDE.md.

use crate::arena::Player;
use crate::plan::{brain, legal_distance, Outlook};
use crate::rng::Rng;
use crate::score::{Item, Rules};
use crate::shape::Shape;
use crate::state::*;
use crate::tiles::*;
use std::fmt::Write;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

const STAGES: [&str; 3] = ["early", "middle", "late"];
const CLASSES: [&str; 7] =
    ["honor, none seen", "honor, 1 seen", "honor, 2+ seen", "1 or 9", "2 or 8", "3 to 7", "just discarded by the next player"];
const STEPS: usize = 5;

/// A count of trials and how many came true.
type Rate = [u64; 2];

#[derive(Clone)]
struct Stats {
    hands: u64,
    draws: u64,
    wins: u64,
    self_draws: u64,
    faan: [u64; 14],
    items: Vec<u64>,
    /// Discards by stage and class, and how many lost the hand.
    danger: [[Rate; 7]; 3],
    /// Discards by stage and tiles still needed, and how often that seat went on to win.
    progress: [[Rate; STEPS]; 3],
    /// Hands by number of exposed melds at the end, and how many won.
    exposed: [Rate; 5],
}

impl Stats {
    fn new() -> Self {
        Stats {
            hands: 0,
            draws: 0,
            wins: 0,
            self_draws: 0,
            faan: [0; 14],
            items: vec![0; Item::ALL.len()],
            danger: [[[0; 2]; 7]; 3],
            progress: [[[0; 2]; STEPS]; 3],
            exposed: [[0; 2]; 5],
        }
    }

    fn add(&mut self, o: &Stats) {
        let sum = |a: &mut [u64], b: &[u64]| a.iter_mut().zip(b).for_each(|(a, b)| *a += b);
        self.hands += o.hands;
        self.draws += o.draws;
        self.wins += o.wins;
        self.self_draws += o.self_draws;
        sum(&mut self.faan, &o.faan);
        sum(&mut self.items, &o.items);
        sum(self.danger.as_flattened_mut().as_flattened_mut(), o.danger.as_flattened().as_flattened());
        sum(self.progress.as_flattened_mut().as_flattened_mut(), o.progress.as_flattened().as_flattened());
        sum(self.exposed.as_flattened_mut(), o.exposed.as_flattened());
    }

    fn play(&mut self, mut h: Hand, player: &Player, rng: &mut Rng) {
        let mut followed: Vec<(usize, usize, usize)> = Vec::new();
        while !h.is_over() {
            let seat = h.to_move();
            let action = player(&h, rng);
            if h.phase == Phase::Turn && action < CONCEALED_KONG {
                let stage = match h.wall_left() {
                    60.. => 0,
                    30.. => 1,
                    _ => 2,
                };
                let class = class_of(&h, seat, action);
                let before = h;
                h.apply(action, &mut ());
                let mut left = before.hands[seat];
                left[action as usize] -= 1;
                let o = Outlook::with(&before, seat, before.melds(seat), before.unseen(seat), brain(&before.rules));
                let steps = legal_distance(&o, &left, &Shape::new(&left)) as usize;
                followed.push((seat, stage, steps.clamp(1, STEPS) - 1));
                // The claims that follow decide whether this tile lost the hand.
                while !h.is_over() && h.phase == Phase::Claim {
                    let answer = player(&h, rng);
                    h.apply(answer, &mut ());
                }
                let lost = h.is_over() && h.wins().any(|w| w.from as usize == seat);
                let cell = &mut self.danger[stage][class];
                cell[0] += 1;
                cell[1] += u64::from(lost);
            } else {
                h.apply(action, &mut ());
            }
        }
        let won = |seat: usize| h.wins().any(|w| w.seat as usize == seat);
        for (seat, stage, steps) in followed {
            self.progress[stage][steps][0] += 1;
            self.progress[stage][steps][1] += u64::from(won(seat));
        }
        for seat in 0..4 {
            let open = h.melds(seat).iter().filter(|m| m.is_open()).count();
            self.exposed[open][0] += 1;
            self.exposed[open][1] += u64::from(won(seat));
        }
        self.hands += 1;
        self.draws += u64::from(h.wins().next().is_none());
        for w in h.wins() {
            self.wins += 1;
            self.self_draws += u64::from(w.from == NONE);
            self.faan[w.score.faan.min(13) as usize] += 1;
            for (item, _) in w.score.items() {
                self.items[*item as usize] += 1;
            }
        }
    }

    fn report(&self) -> String {
        let pct = |a: u64, b: u64| 100.0 * a as f64 / b.max(1) as f64;
        let cells = |rates: &[Rate]| rates.iter().map(|r| format!("{:7.2}% of {:<8}", pct(r[1], r[0]), r[0])).collect::<String>();
        let mut s = String::new();
        let _ = writeln!(s, "{} hands, {:.1}% drawn, {:.1}% of wins by self-draw", self.hands, pct(self.draws, self.hands), pct(self.self_draws, self.wins));
        let _ = writeln!(s, "\nFaan of winning hands");
        for (faan, &n) in self.faan.iter().enumerate().filter(|(_, n)| **n > 0) {
            let _ = writeln!(s, "  {faan:2}  {:5.1}%", pct(n, self.wins));
        }
        let _ = writeln!(s, "\nPatterns in winning hands");
        let mut items: Vec<(u64, Item)> = self.items.iter().copied().zip(Item::ALL.iter().copied()).filter(|i| i.0 > 0).collect();
        items.sort_by_key(|i| std::cmp::Reverse(i.0));
        for (n, item) in items {
            let _ = writeln!(s, "  {:5.1}%  {}", pct(n, self.wins), item.text().3);
        }
        let _ = writeln!(s, "\nDiscards that lost the hand: {}", STAGES.join(", "));
        for (class, name) in CLASSES.iter().enumerate() {
            let _ = writeln!(s, "  {name:34} {}", cells(&[0, 1, 2].map(|stage| self.danger[stage][class])));
        }
        let _ = writeln!(s, "\nWins by tiles still needed for a legal hand: {}", STAGES.join(", "));
        for steps in 0..STEPS {
            let more = if steps + 1 == STEPS { " or more" } else { "" };
            let _ = writeln!(s, "  {}{more:33} {}", steps + 1, cells(&[0, 1, 2].map(|stage| self.progress[stage][steps])));
        }
        let _ = writeln!(s, "\nWins by exposed melds, 0 to 4\n  {}", cells(&self.exposed));
        s
    }
}

fn class_of(h: &Hand, seat: usize, t: u8) -> usize {
    let next = (seat + 1) % 4;
    if h.discards().iter().rev().take(4).any(|d| d.seat as usize == next && d.tile == t) {
        return 6;
    }
    if is_honor(t) {
        // Copies on the table, not counting those in hand.
        let seen = 4 - h.hands[seat][t as usize] - h.unseen(seat)[t as usize];
        return seen.min(2) as usize;
    }
    match rank(t) {
        0 | 8 => 3,
        1 | 7 => 4,
        _ => 5,
    }
}

pub fn run(rules: &Rules, first_seed: u64, hands: u64, player: &Player, threads: usize) -> String {
    let next = AtomicU64::new(0);
    let total = Mutex::new(Stats::new());
    std::thread::scope(|scope| {
        for _ in 0..threads {
            scope.spawn(|| {
                let mut mine = Stats::new();
                loop {
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    if i >= hands {
                        break;
                    }
                    let mut rng = Rng::from_seed(first_seed + i);
                    let h = Hand::deal(*rules, (i % 4) as u8, (i / 4 % 4) as u8, &mut rng, &mut ());
                    mine.play(h, player, &mut rng);
                }
                total.lock().unwrap().add(&mine);
            });
        }
    });
    total.into_inner().unwrap().report()
}
