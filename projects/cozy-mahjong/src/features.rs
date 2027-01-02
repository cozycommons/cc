//! What the network sees: 34 tile columns, a few numbers about the table, and the planner's own opinion.
//! `python/model.py` mirrors these sizes.

use crate::bots;
use crate::plan::*;
use crate::score::*;
use crate::shape::{Shape, Style};
use crate::state::*;
use crate::tiles::*;

pub const PLANES: usize = 48;
pub const GLOBALS: usize = 64;

/// Values are kept between 0 and 1 and stored in bytes, so a dataset stays small and matches play exactly.
#[derive(Clone)]
pub struct Observation {
    pub planes: [[u8; KINDS]; PLANES],
    pub globals: [u8; GLOBALS],
}

fn byte(x: f32) -> u8 {
    (x.clamp(0.0, 1.0) * 255.0).round() as u8
}

struct Writer {
    o: Observation,
    plane: usize,
    global: usize,
}

impl Writer {
    fn plane(&mut self, f: impl Fn(u8) -> f32) {
        for t in 0..KINDS as u8 {
            self.o.planes[self.plane][t as usize] = byte(f(t));
        }
        self.plane += 1;
    }

    fn global(&mut self, x: f32) {
        self.o.globals[self.global] = byte(x);
        self.global += 1;
    }

    fn one_hot(&mut self, n: usize, at: usize) {
        (0..n).for_each(|i| self.global(f32::from(i == at)));
    }

    fn at_least(&mut self, c: &Counts) {
        (1..=4).for_each(|n| self.plane(|t| f32::from(c[t as usize] >= n)));
    }
}

pub fn observe(h: &Hand) -> Observation {
    let seat = h.to_move();
    let unseen = h.unseen(seat);
    let hand = &h.hands[seat];
    let mut w = Writer { o: Observation { planes: [[0; KINDS]; PLANES], globals: [0; GLOBALS] }, plane: 0, global: 0 };
    let bit = |on: bool| f32::from(on);

    w.at_least(hand);
    w.at_least(&unseen);
    let claiming = h.phase != Phase::Turn;
    w.plane(|t| bit(claiming && h.offer == t));
    w.plane(|t| bit(!claiming && h.drawn == t));
    w.plane(|t| bit(t >= RED || t == EAST + h.seat_wind(seat)));
    w.plane(|t| bit(t == EAST + h.round_wind));
    let reads: Vec<Read> = (1..4).map(|i| read_opponent(h, (seat + i) % 4)).collect();
    for i in 0..4 {
        let s = (seat + i) % 4;
        let pong = |t: u8| h.melds(s).iter().any(|m| m.tile == t && m.kind != MeldKind::Chow && (i == 0 || m.is_open()));
        let chow = |t: u8| h.melds(s).iter().filter(|m| m.kind == MeldKind::Chow && (m.tile..m.tile + 3).contains(&t)).count();
        w.plane(|t| bit(pong(t)));
        w.plane(|t| chow(t) as f32 / 4.0);
        // Recent discards fade out over about 20 tiles.
        let mut river = [0.0f32; KINDS];
        for (age, d) in h.discards().iter().rev().enumerate().filter(|(_, d)| d.seat as usize == s) {
            let slot = &mut river[d.tile as usize];
            *slot = slot.max((-(age as f32) / 20.0).exp());
        }
        w.plane(|t| river[t as usize]);
        if i > 0 {
            let r = reads[i - 1];
            w.plane(|t| bit(r.let_go >> t & 1 == 1));
            w.plane(|t| (6.0 * danger(&r, &unseen, t)).min(1.0));
        }
    }

    // The planner's view of each discard.
    let o = Outlook::new(h, seat);
    let routes = o.routes(hand);
    let shape = Shape::new(hand);
    let mut discards = [(0.0f32, 1.0f32, 0.0f32); KINDS];
    let mut claims = [(0.0f32, 0.0f32); 7];
    let legal = h.legal();
    if claiming {
        for &a in legal.iter().filter(|&&a| a >= WIN) {
            let worth = bots::claim_worth(h, seat, a);
            claims[(a - WIN) as usize] = (1.0, squash(worth));
        }
    } else {
        let mut left = *hand;
        for t in 0..KINDS as u8 {
            if hand[t as usize] == 0 {
                continue;
            }
            left[t as usize] -= 1;
            let mut next = shape;
            next.update(&left, t);
            let r = read_closely(&o, &routes, &left, &next);
            let tiles = total(&improving(&o, &r.route, &left, &next));
            discards[t as usize] = (squash(r.value), r.distance as f32 / 10.0, tiles as f32 / 60.0);
            left[t as usize] += 1;
        }
    }
    let top = discards.iter().map(|d| d.0).fold(0.0, f32::max);
    w.plane(|t| discards[t as usize].0);
    w.plane(|t| if hand[t as usize] > 0 && !claiming { 1.0 - (8.0 * (top - discards[t as usize].0)).min(1.0) } else { 0.0 });
    w.plane(|t| discards[t as usize].1);
    w.plane(|t| discards[t as usize].2);

    // What the best routes of each kind need: one plane per way of playing the hand.
    for style in [Style::Any, Style::Pungs, Style::Chows] {
        let best = routes.iter().filter(|r| r.kind == Kind::Melds && r.style == style);
        let best = best.map(|r| (o.worth(r, o.distance(r, &shape, hand)), r)).max_by(|a, b| a.0.total_cmp(&b.0));
        let useful = best.map_or(Vec::new(), |(_, r)| improving(&o, r, hand, &shape));
        w.plane(|t| useful.iter().find(|u| u.0 == t).map_or(0.0, |u| u.1 as f32 / 4.0));
    }
    let flush = routes.iter().filter(|r| r.kind == Kind::Melds && r.suits.count_ones() == 1);
    let flush = flush.map(|r| (o.worth(r, o.distance(r, &shape, hand)), r)).max_by(|a, b| a.0.total_cmp(&b.0));
    w.plane(|t| flush.map_or(0.0, |(v, r)| if t >= EAST && r.honors || t < EAST && r.suits >> suit(t) & 1 == 1 { squash(v) } else { 0.0 }));
    debug_assert!(w.plane <= PLANES);

    let r = &h.rules;
    w.global(bit(r.casual));
    w.global(bit(r.flowers));
    w.global(bit(r.seven_pairs));
    w.global(bit(r.multi_win));
    w.global(r.min_faan as f32 / 3.0);
    w.global((r.max_faan - 8) as f32 / 5.0);
    w.one_hot(3, match h.phase {
        Phase::Claim => 1,
        Phase::Rob => 2,
        _ => 0,
    });
    w.global(h.wall_left() as f32 / 92.0);
    w.one_hot(4, h.seat_wind(seat) as usize);
    w.one_hot(4, h.round_wind as usize);
    w.global(bit(h.is_closed(seat)));
    w.global(bit(h.passed[seat]));
    for i in 0..4 {
        let s = (seat + i) % 4;
        let (own, sets) = bonus_faan(h.flowers[s], h.seat_wind(s));
        w.global(h.melds(s).len() as f32 / 4.0);
        w.global(h.flowers[s].count_ones() as f32 / 8.0);
        w.global((own + 2 * sets) as f32 / 4.0);
        if i > 0 {
            w.global(reads[i - 1].ready);
            w.global(reads[i - 1].loss / 128.0);
            w.global(bit(h.liability(s) == Some(seat)));
        }
    }
    for (legal, worth) in claims {
        w.global(legal);
        w.global(worth);
    }
    w.global(if claiming { squash(bots::claim_worth(h, seat, PASS)) } else { top });
    debug_assert!(w.global <= GLOBALS);
    w.o
}

/// Planner values are chips times odds. This keeps small ones apart and big ones bounded.
fn squash(value: f32) -> f32 {
    let v = value.max(0.0);
    (v / (v + 6.0)).sqrt()
}
