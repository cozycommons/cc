//! How well imagined hidden hands match the real ones. Playouts are only as good as this.

use crate::bots;
use crate::plan::{brain, legal_distance, Outlook};
use crate::rng::Rng;
use crate::rollout;
use crate::score::Rules;
use crate::shape::Shape;
use crate::state::*;
use crate::tiles::*;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

const STEPS: usize = 5;
/// Discards an opponent has made, in threes.
const AGES: usize = 6;

#[derive(Clone, Copy, Default)]
struct Cell {
    hands: u64,
    steps: [u64; STEPS],
    /// Tiles in the watcher's hand, and how many of them this opponent would win on.
    tiles: u64,
    deadly: u64,
}

impl Cell {
    fn note(&mut self, h: &Hand, watcher: usize, seat: usize) {
        let o = Outlook::with(h, seat, h.melds(seat), h.unseen(seat), brain(&h.rules));
        let hand = &h.hands[seat];
        let steps = legal_distance(&o, hand, &Shape::new(hand)) as usize;
        self.hands += 1;
        self.steps[steps.clamp(1, STEPS) - 1] += 1;
        for t in (0..KINDS).filter(|&t| h.hands[watcher][t] > 0) {
            self.tiles += 1;
            if steps == 1 {
                let mut full = *hand;
                full[t] += 1;
                self.deadly += u64::from(legal_distance(&o, &full, &Shape::new(&full)) == 0);
            }
        }
    }

    fn add(&mut self, o: &Cell) {
        self.hands += o.hands;
        self.steps.iter_mut().zip(o.steps).for_each(|(a, b)| *a += b);
        self.tiles += o.tiles;
        self.deadly += o.deadly;
    }
}

type Table = [[Cell; 2]; AGES];

fn watch(mut h: Hand, rng: &mut Rng, table: &mut Table) {
    while !h.is_over() {
        let seat = h.to_move();
        if h.phase == Phase::Turn && rng.gen_range(8) == 0 {
            let world = rollout::imagine(&h, seat, rng);
            for s in (0..4).filter(|&s| s != seat) {
                let age = h.discards().iter().filter(|d| d.seat as usize == s).count() / 3;
                let row = &mut table[age.min(AGES - 1)];
                row[0].note(&h, seat, s);
                row[1].note(&world, seat, s);
            }
        }
        let action = bots::choose(&h, &bots::style(3), rng);
        h.apply(action, &mut ());
    }
}

pub fn run(rules: &Rules, first_seed: u64, hands: u64, threads: usize) -> String {
    let next = AtomicU64::new(0);
    let total = Mutex::new(Table::default());
    std::thread::scope(|scope| {
        for _ in 0..threads {
            scope.spawn(|| {
                let mut mine = Table::default();
                loop {
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    if i >= hands {
                        break;
                    }
                    let mut rng = Rng::from_seed(first_seed + i);
                    let h = Hand::deal(*rules, (i % 4) as u8, (i / 4 % 4) as u8, &mut rng, &mut ());
                    watch(h, &mut rng, &mut mine);
                }
                let mut all = total.lock().unwrap();
                all.iter_mut().flatten().zip(mine.iter().flatten()).for_each(|(a, b)| a.add(b));
            });
        }
    });
    let mut s = String::from("discards           1 step   2      3      4      5+    a tile you hold is deadly\n");
    for (age, row) in total.into_inner().unwrap().iter().enumerate() {
        for (name, c) in ["real", "imagined"].iter().zip(row) {
            let steps: String = c.steps.iter().map(|&n| format!("{:6.1}%", 100.0 * n as f64 / c.hands.max(1) as f64)).collect();
            s += &format!("{:2}+ {name:10} {steps}   {:5.2}%   {} hands\n", age * 3, 100.0 * c.deadly as f64 / c.tiles.max(1) as f64, c.hands);
        }
    }
    s
}
