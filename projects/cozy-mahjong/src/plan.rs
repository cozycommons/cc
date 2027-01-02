//! Faan-aware planning: which legal hands are in reach, how far away, and how dangerous a discard is.
//!
//! Everything here reads only what the seat can see: its own hand and the public table.

use crate::score::*;
use crate::shape::{self, join, Shape, Style, Vector, FAR};
use crate::state::*;
use crate::tiles::*;
use std::sync::OnceLock;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Melds,
    SevenPairs,
    Orphans,
}

/// A family of hands worth at least `faan`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Route {
    pub kind: Kind,
    /// Bit `s` allows suit `s`.
    pub suits: u8,
    pub honors: bool,
    pub style: Style,
    /// Bit `n` requires a pong of honor `27 + n`.
    pub forced: u32,
    pub faan: u8,
}

/// What a seat's planning depends on besides its concealed tiles.
#[derive(Clone, Copy)]
pub struct Outlook {
    pub rules: Rules,
    brain: &'static Brain,
    /// Melds still to make.
    pub need: usize,
    closed: bool,
    meld_suits: u8,
    meld_honors: bool,
    pungs: usize,
    chows: usize,
    /// Honors already melded.
    honor_melds: u32,
    /// Honors whose pong is worth faan, and how much.
    honor_faan: [u8; 7],
    bonus: u8,
    /// Own draws left.
    pub turns: usize,
    pub unseen: Counts,
}

impl Outlook {
    pub fn new(h: &Hand, seat: usize) -> Self {
        Self::with(h, seat, h.melds(seat), h.unseen(seat), brain(&h.rules))
    }

    /// The outlook if the seat had these melds.
    pub fn with(h: &Hand, seat: usize, melds: &[Meld], unseen: Counts, brain: &'static Brain) -> Self {
        let wind = h.seat_wind(seat);
        let mut honor_faan = [0, 0, 0, 0, 1, 1, 1];
        honor_faan[wind as usize] += 1;
        honor_faan[h.round_wind as usize] += 1;
        let bonus = if h.rules.flower_faan() {
            let (own, sets) = bonus_faan(h.flowers[seat], wind);
            own + 2 * sets + u8::from(h.flowers[seat] == 0)
        } else {
            0
        };
        let mut o = Outlook {
            rules: h.rules,
            brain,
            need: 4 - melds.len(),
            closed: true,
            meld_suits: 0,
            meld_honors: false,
            pungs: 0,
            chows: 0,
            honor_melds: 0,
            honor_faan,
            bonus,
            turns: (h.wall_left() as usize + 3) / 4,
            unseen,
        };
        for m in melds {
            o.closed &= !m.is_open();
            if m.tile < EAST {
                o.meld_suits |= 1 << suit(m.tile);
            } else {
                o.meld_honors = true;
                o.honor_melds |= 1 << (m.tile - EAST);
            }
            if m.kind == MeldKind::Chow {
                o.chows += 1;
            } else {
                o.pungs += 1;
            }
        }
        o
    }

    fn honor_value(&self, set: u32) -> u8 {
        let dragons = (set >> 4).count_ones();
        let winds: u8 = (0..4).filter(|i| set >> i & 1 == 1).map(|i| self.honor_faan[i]).sum();
        winds + if dragons == 3 { 8 } else { dragons as u8 }
    }

    /// Every route worth considering for a hand, legal or not.
    pub fn routes(&self, hand: &Counts) -> Vec<Route> {
        let mut out = Vec::with_capacity(40);
        let base = self.bonus + u8::from(self.closed);
        // Value pongs to aim for: pairs or better that can still grow.
        let mut wanted: Vec<u32> = vec![0];
        let mut all = 0u32;
        for i in 0..7 {
            let held = hand[27 + i];
            if self.honor_faan[i] > 0 && held >= 2 && held + self.unseen[27 + i] >= 3 && self.honor_melds >> i & 1 == 0 {
                wanted.push(1 << i);
                all |= 1 << i;
            }
        }
        if all.count_ones() > 1 {
            wanted.push(all);
        }
        for (suits, honors, faan) in
            [(7, true, 0), (1, true, 3), (2, true, 3), (4, true, 3), (1, false, 7), (2, false, 7), (4, false, 7), (0, true, 0)]
        {
            if self.meld_suits & !suits != 0 || self.meld_honors && !honors {
                continue;
            }
            for (style, style_faan) in [(Style::Any, 0), (Style::Pungs, 3), (Style::Chows, 1)] {
                let fits = match style {
                    Style::Any => true,
                    Style::Pungs => self.chows == 0,
                    Style::Chows => self.pungs == 0,
                };
                if !fits || suits == 0 && style != Style::Pungs {
                    continue;
                }
                for &forced in &wanted {
                    if forced.count_ones() as usize > self.need || forced != 0 && (!honors || style == Style::Chows) {
                        continue;
                    }
                    let faan = base + faan + style_faan + self.honor_value(self.honor_melds | forced);
                    // All Honors is a limit hand: 10 faan instead of the sum, unless the sum is higher.
                    let faan = if suits == 0 { faan.max(10) } else { faan };
                    out.push(Route { kind: Kind::Melds, suits, honors, style, forced, faan });
                }
            }
        }
        if self.need == 4 {
            let plain = Route { kind: Kind::SevenPairs, suits: 7, honors: true, style: Style::Any, forced: 0, faan: 0 };
            if self.rules.seven_pairs {
                out.push(Route { faan: self.bonus + 4, ..plain });
            }
            out.push(Route { kind: Kind::Orphans, faan: 13, ..plain });
        }
        out
    }

    /// Tiles the concealed hand needs to complete the route.
    #[inline]
    pub fn distance(&self, r: &Route, shape: &Shape, hand: &Counts) -> u8 {
        match r.kind {
            Kind::SevenPairs => shape::seven_pairs(hand),
            Kind::Orphans => shape::thirteen_orphans(hand),
            Kind::Melds => {
                const NOTHING: Vector = [0, FAR, FAR, FAR, FAR, FAR, FAR, FAR, FAR, FAR];
                let mut v = if r.honors { shape.honor_vector(r.style, r.forced) } else { NOTHING };
                for s in 0..3 {
                    if r.suits >> s & 1 == 1 {
                        v = join(&v, &shape.suits[s][r.style as usize]);
                    }
                }
                v[self.need + 5]
            }
        }
    }

    /// Rough chips won by finishing the route, times the chance to get there.
    #[inline]
    pub fn worth(&self, r: &Route, distance: u8) -> f32 {
        let Some(only_self) = self.only_self(r) else { return 0.0 };
        let (d, t) = ((distance as usize).min(STEPS - 1), self.turns.min(DRAWS - 1));
        self.brain.table[usize::from(only_self)][d][t] * self.prize(r.faan.max(self.rules.min_faan))
    }

    /// Like `worth`, with the next step's chance taken from the tiles that really help.
    pub fn worth_with(&self, r: &Route, distance: u8, helpful: u8) -> f32 {
        let Some(only_self) = self.only_self(r) else { return 0.0 };
        if distance == 0 || distance as usize >= STEPS {
            return self.worth(r, distance);
        }
        let d = distance as usize;
        let unseen: u32 = self.unseen.iter().map(|&n| n as u32).sum();
        let step = (self.brain.boost(d, only_self) * helpful as f32 / unseen.max(1) as f32).min(0.9);
        let next = &self.brain.table[usize::from(only_self)][d - 1];
        let mut chance = 0.0;
        for t in 1..=self.turns.min(DRAWS - 1) {
            chance = self.brain.survive() * (step * next[t - 1] + (1.0 - step) * chance);
        }
        chance * self.prize(r.faan.max(self.rules.min_faan))
    }

    /// Whether the route wins only by self-draw because it is one faan short. `None` if it cannot win at all.
    fn only_self(&self, r: &Route) -> Option<bool> {
        match r.faan {
            f if f >= self.rules.min_faan => Some(false),
            f if f + 1 == self.rules.min_faan => Some(true),
            _ => None,
        }
    }

    fn prize(&self, faan: u8) -> f32 {
        let faan = faan.min(self.rules.max_faan);
        let chips: f32 = if self.rules.casual {
            (4.0 + 2.0 * faan as f32) * 2.3 * if faan == self.rules.max_faan { 2.0 } else { 1.0 }
        } else {
            [1.0, 2.0, 4.0, 8.0, 16.0, 24.0, 32.0, 48.0, 64.0, 96.0, 128.0, 192.0, 256.0, 384.0][faan as usize] * 1.2
        };
        // Anchored at a common win, so modest values stay in chips.
        10.0 * (chips / 10.0).powf(self.brain.greed())
    }
}

const STEPS: usize = 12;
const DRAWS: usize = 37;
pub const KNOBS: usize = 14;

/// The planner's tunable numbers. `mj-arena tune` fits them by self-play.
pub struct Brain {
    pub knobs: [f32; KNOBS],
    /// Chance to finish by distance and draws left: for any win, and for a win by self-draw only.
    table: [[[f32; DRAWS]; STEPS]; 2],
}

impl Brain {
    pub fn new(knobs: [f32; KNOBS]) -> Brain {
        let mut b = Brain { knobs, table: [[[0.0; DRAWS]; STEPS]; 2] };
        for only_self in 0..2 {
            b.table[only_self][0] = [1.0; DRAWS];
            for d in 1..STEPS {
                let step = if d == 1 { knobs[only_self] } else { knobs[d.min(5)] };
                for t in 1..DRAWS {
                    b.table[only_self][d][t] =
                        b.survive() * (step * b.table[only_self][d - 1][t - 1] + (1.0 - step) * b.table[only_self][d][t - 1]);
                }
            }
        }
        b
    }

    /// Chance that nobody else ends the hand before the next own turn.
    fn survive(&self) -> f32 {
        self.knobs[6]
    }

    /// How much the discards of others speed up each step, as a multiple of drawing alone.
    fn boost(&self, d: usize, only_self: bool) -> f32 {
        match d {
            1 if only_self => 1.0,
            1 => self.knobs[7],
            2 => self.knobs[8],
            _ => self.knobs[9],
        }
    }

    /// Credit for the second best route.
    fn spare(&self) -> f32 {
        self.knobs[10]
    }

    /// Below 1 makes big hands worth less than their chips, and the planner more modest.
    fn greed(&self) -> f32 {
        self.knobs[11]
    }

    pub fn claim_at(&self) -> f32 {
        self.knobs[12]
    }

    pub fn fear(&self) -> f32 {
        self.knobs[13]
    }
}

const CLASSIC_KNOBS: [f32; KNOBS] = [0.176, 0.064, 0.308, 0.294, 0.534, 0.532, 0.829, 5.08, 2.37, 2.03, 0.242, 0.406, 1.0, 0.674];
const CASUAL_KNOBS: [f32; KNOBS] = [0.101, 0.075, 0.286, 0.425, 0.47, 0.873, 0.642, 2.3, 3.0, 2.42, 0.17, 0.55, 1.046, 0.509];

/// The tuned planner for a rule set.
pub fn brain(rules: &Rules) -> &'static Brain {
    static BRAINS: OnceLock<[Brain; 2]> = OnceLock::new();
    &BRAINS.get_or_init(|| [Brain::new(CLASSIC_KNOBS), Brain::new(CASUAL_KNOBS)])[usize::from(rules.casual)]
}

/// The best route for a 13-tile hand and the value of the position.
#[derive(Clone, Copy, Debug)]
pub struct Reading {
    pub route: Route,
    pub distance: u8,
    pub value: f32,
}

/// Values a hand by its best route, with some credit for the runner-up.
pub fn read(o: &Outlook, routes: &[Route], hand: &Counts, shape: &Shape) -> Reading {
    let all = routes.iter().map(|r| {
        let distance = o.distance(r, shape, hand);
        Reading { route: *r, distance, value: o.worth(r, distance) }
    });
    pick(o, all)
}

/// Like `read`, but counts the tiles that help the most promising routes.
pub fn read_closely(o: &Outlook, routes: &[Route], hand: &Counts, shape: &Shape) -> Reading {
    const CLOSE: usize = 4;
    let mut all: Vec<Reading> = routes
        .iter()
        .map(|r| {
            let distance = o.distance(r, shape, hand);
            Reading { route: *r, distance, value: o.worth(r, distance) }
        })
        .collect();
    all.sort_by(|a, b| b.value.total_cmp(&a.value).then(a.distance.cmp(&b.distance)));
    all.truncate(CLOSE);
    for r in all.iter_mut().filter(|r| r.value > 0.0) {
        let helpful = total(&improving(o, &r.route, hand, shape));
        r.value = o.worth_with(&r.route, r.distance, helpful);
    }
    pick(o, all.into_iter())
}

fn pick(o: &Outlook, all: impl Iterator<Item = Reading>) -> Reading {
    let mut best: Option<Reading> = None;
    let mut second = 0.0f32;
    for r in all {
        match &best {
            Some(b) if r.value < b.value || r.value == b.value && r.distance >= b.distance => second = second.max(r.value),
            _ => {
                second = second.max(best.map_or(0.0, |b| b.value));
                best = Some(r);
            }
        }
    }
    let mut best = best.expect("at least one route");
    best.value += o.brain.spare() * second;
    best
}

/// Unseen tiles that bring the hand one step closer to the route: each kind and how many are left.
pub fn improving(o: &Outlook, r: &Route, hand: &Counts, shape: &Shape) -> Vec<(u8, u8)> {
    let now = o.distance(r, shape, hand);
    let mut out = Vec::new();
    let mut hand = *hand;
    for t in 0..KINDS as u8 {
        let allowed = if t < 27 { r.suits >> suit(t) & 1 == 1 } else { r.honors };
        if !allowed || o.unseen[t as usize] == 0 || hand[t as usize] == 4 {
            continue;
        }
        hand[t as usize] += 1;
        let mut next = *shape;
        next.update(&hand, t);
        if o.distance(r, &next, &hand) < now {
            out.push((t, o.unseen[t as usize]));
        }
        hand[t as usize] -= 1;
    }
    out
}

pub fn total(tiles: &[(u8, u8)]) -> u8 {
    tiles.iter().map(|&(_, n)| n).sum()
}

/// The smallest distance to a hand that may legally win, self-draw included. `FAR` if there is none.
pub fn legal_distance(o: &Outlook, hand: &Counts, shape: &Shape) -> u8 {
    let routes = o.routes(hand);
    let legal = routes.iter().filter(|r| r.faan + 1 >= o.rules.min_faan);
    legal.map(|r| o.distance(r, shape, hand)).min().unwrap_or(FAR)
}

/// What the table shows about one opponent.
#[derive(Clone, Copy, Debug)]
pub struct Read {
    pub seat: usize,
    /// Chance that this player is one tile away.
    pub ready: f32,
    /// The suit their exposed melds point to.
    pub suit: Option<usize>,
    /// Likely chips lost to them on a discard.
    pub loss: f32,
    /// Bit `t` is set for tiles in their river.
    pub river: u64,
    /// Tiles discarded and let go since their last turn. Nobody wins on one without passing it up first 過水.
    pub let_go: u64,
}

pub fn read_opponent(h: &Hand, seat: usize) -> Read {
    let melds = h.melds(seat);
    let open = melds.iter().filter(|m| m.is_open()).count();
    let turns = h.discards().iter().filter(|d| d.seat as usize == seat).count() as f32;
    // Fitted by eye to tier 3 self-play: more melds and more discards mean a hand closer to ready.
    let score = -4.6 + 0.20 * turns + [0.0, 0.5, 1.2, 2.3, 4.5][open];
    let ready = 1.0 / (1.0 + (-score).exp());
    let mut suits = [0; 3];
    let mut faan = 0.0;
    let mut pungs = 0;
    for m in melds.iter().filter(|m| m.is_open()) {
        if m.tile < EAST {
            suits[suit(m.tile)] += 1;
        } else if m.tile >= RED || m.tile - EAST == h.seat_wind(seat) || m.tile - EAST == h.round_wind {
            faan += 1.0;
        }
        pungs += usize::from(m.kind != MeldKind::Chow);
    }
    let used = suits.iter().filter(|&&n| n > 0).count();
    let honor_melds = open - suits.iter().sum::<usize>();
    let suit = (used == 1 && open >= 2).then(|| suits.iter().position(|&n| n > 0).unwrap());
    faan += match (suit, open) {
        (Some(_), 2) => 1.5,
        (Some(_), 3) => 3.0,
        (Some(_), 4) => 3.5,
        _ if used == 0 && honor_melds >= 2 => 2.0,
        _ => 0.0,
    };
    if pungs == open && open >= 3 {
        faan += 2.0;
    }
    if h.rules.flower_faan() {
        let (own, sets) = bonus_faan(h.flowers[seat], h.seat_wind(seat));
        faan += (own + 2 * sets) as f32 + f32::from(h.flowers[seat] == 0);
    }
    let faan = (faan + 0.7).max(h.rules.min_faan as f32).min(h.rules.max_faan as f32);
    let loss = if h.rules.casual {
        2.0 * (4.0 + 2.0 * faan)
    } else {
        let f = faan as usize;
        let pay = [1.0, 2.0, 4.0, 8.0, 16.0, 24.0, 32.0, 48.0, 64.0, 96.0, 128.0, 192.0, 256.0, 384.0, 384.0];
        pay[f] + (faan - f as f32) * (pay[f + 1] - pay[f])
    };
    let river = h.discards().iter().filter(|d| d.seat as usize == seat).fold(0, |m, d| m | 1 << d.tile);
    Read { seat, ready, suit, loss, river, let_go: let_go(h, seat) }
}

fn let_go(h: &Hand, seat: usize) -> u64 {
    let mut tiles = 0;
    for d in h.discards().iter().rev() {
        tiles |= 1 << d.tile;
        if d.seat as usize == seat {
            break;
        }
    }
    tiles
}

/// Chance that discarding `t` gives this opponent the win.
pub fn danger(read: &Read, unseen: &Counts, t: u8) -> f32 {
    if read.let_go >> t & 1 == 1 {
        return 0.0;
    }
    // Share of ready hands that wait on this tile.
    let mut wait: f32 = if t >= EAST {
        // Copies others may still hold, not counting the one being discarded.
        [0.0, 0.03, 0.06, 0.05, 0.05][unseen[t as usize] as usize]
    } else {
        match rank(t) {
            0 | 8 => 0.055,
            1 | 7 => 0.075,
            _ => 0.095,
        }
    };
    if let Some(s) = read.suit {
        wait *= if t < EAST && suit(t) == s {
            2.2
        } else if t >= EAST {
            1.5
        } else {
            0.25
        };
    }
    if read.river >> t & 1 == 1 {
        wait *= 0.35;
    }
    read.ready * wait
}
