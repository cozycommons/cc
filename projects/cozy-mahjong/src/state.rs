//! One hand from the deal to the win or the drawn wall. `Copy` and free of heap data, so searches can clone it.

use crate::rng::Rng;
use crate::score::*;
use crate::shape::{self, Shape};
use crate::tiles::*;

pub type Action = u8;

pub const DISCARD: u8 = 0;
pub const CONCEALED_KONG: u8 = 34;
pub const ADDED_KONG: u8 = 68;
pub const SELF_DRAW: u8 = 102;
pub const WIN: u8 = 103;
pub const PASS: u8 = 104;
pub const PONG: u8 = 105;
pub const KONG: u8 = 106;
pub const CHOW_LOW: u8 = 107;
pub const CHOW_MID: u8 = 108;
pub const CHOW_HIGH: u8 = 109;
pub const FLOWER_WIN: u8 = 110;
pub const ACTIONS: usize = 111;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Phase {
    Turn,
    /// Others may claim the discard.
    Claim,
    /// Others may win on the tile of a kong being declared.
    Rob,
    Over,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Discard {
    pub seat: u8,
    pub tile: u8,
    /// Seat that claimed it, or `NONE`.
    pub claimed: u8,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Win {
    pub seat: u8,
    /// Who discarded, or `NONE` on a self-draw.
    pub from: u8,
    pub tile: u8,
    pub score: Score,
    pub liable: u8,
    pub pays: [i32; 4],
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Event {
    Draw { seat: u8, tile: u8 },
    Flower { seat: u8, tile: u8 },
    Bonus { seat: u8, amounts: [i32; 4] },
    Discard { seat: u8, tile: u8 },
    Meld { seat: u8, meld: Meld },
    Robbed { seat: u8, tile: u8 },
    Win(Win),
    Drawn,
}

/// Receives each event along with the table right after it.
pub trait Sink {
    fn event(&mut self, hand: &Hand, event: Event);
}

impl Sink for () {
    #[inline]
    fn event(&mut self, _: &Hand, _: Event) {}
}

#[derive(Clone, Copy)]
pub struct Legal {
    actions: [Action; 48],
    len: usize,
}

impl Legal {
    fn new() -> Self {
        Legal { actions: [0; 48], len: 0 }
    }
    fn push(&mut self, a: Action) {
        self.actions[self.len] = a;
        self.len += 1;
    }
}

impl std::ops::Deref for Legal {
    type Target = [Action];
    fn deref(&self) -> &[Action] {
        &self.actions[..self.len]
    }
}

const MOST_DISCARDS: usize = 144;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Hand {
    pub rules: Rules,
    pub wall: [u8; 144],
    pub head: u8,
    pub tail: u8,
    pub hands: [Counts; 4],
    melds: [[Meld; 4]; 4],
    meld_count: [u8; 4],
    /// Bit `n` is bonus tile `34 + n`.
    pub flowers: [u8; 4],
    discards: [Discard; MOST_DISCARDS],
    discard_count: u8,
    pub dealer: u8,
    pub round_wind: u8,
    pub phase: Phase,
    /// Whose turn it is. During claims, the player who discarded or declared the kong.
    pub turn: u8,
    /// The tile just drawn, or `NONE` after a claim.
    pub drawn: u8,
    /// Kong replacements in a row that led to the current tile.
    kongs_in_row: u8,
    /// Nobody has claimed, declared a kong or discarded twice yet.
    untouched: bool,
    /// The tile others may claim or rob.
    pub offer: u8,
    rob_concealed: bool,
    /// The hand ended by robbing a kong.
    robbed: bool,
    asking: u8,
    answers: [u8; 4],
    /// Seats that declined a win and must draw or claim before winning on another player's tile 過水.
    pub passed: [bool; 4],
    /// Who must pay for a self-draw, and the hand it applies to.
    liable: [(u8, Liability); 4],
    /// Who discarded the exposed kong that led to the current replacement, or `NONE`.
    kong_feeder: u8,
    /// Chips won and lost in this hand.
    pub chips: [i32; 4],
    wins: [Option<Win>; 3],
}

/// A position to compose. Tiles are in the notation of `tiles::parse`.
pub struct Setup<'a> {
    pub rules: Rules,
    pub dealer: u8,
    pub round_wind: u8,
    /// Seat 0's concealed tiles, including the one just drawn.
    pub hand: &'a str,
    pub drawn: u8,
    /// A discard seat 0 may claim: who and what.
    pub offer: Option<(u8, u8)>,
    pub melds: [Vec<Meld>; 4],
    pub rivers: [&'a str; 4],
    pub flowers: [u8; 4],
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Liability {
    FourthMeld,
    Dragons,
    Winds,
}

const UNASKED: u8 = 255;

impl Hand {
    pub fn deal(rules: Rules, dealer: u8, round_wind: u8, rng: &mut Rng, sink: &mut impl Sink) -> Hand {
        let mut wall = [NONE; 144];
        let n = rules.wall_len();
        for (i, slot) in wall[..n].iter_mut().enumerate() {
            *slot = if i < 136 { (i / 4) as u8 } else { FIRST_BONUS + (i - 136) as u8 };
        }
        rng.shuffle(&mut wall[..n]);
        Self::from_wall(rules, dealer, round_wind, wall, sink)
    }

    fn blank(rules: Rules, dealer: u8, round_wind: u8, wall: [u8; 144]) -> Hand {
        Hand {
            rules,
            wall,
            head: 0,
            tail: rules.wall_len() as u8,
            hands: [[0; KINDS]; 4],
            melds: [[NO_MELD; 4]; 4],
            meld_count: [0; 4],
            flowers: [0; 4],
            discards: [Discard { seat: NONE, tile: NONE, claimed: NONE }; MOST_DISCARDS],
            discard_count: 0,
            dealer,
            round_wind,
            phase: Phase::Turn,
            turn: dealer,
            drawn: NONE,
            kongs_in_row: 0,
            untouched: true,
            offer: NONE,
            rob_concealed: false,
            robbed: false,
            asking: NONE,
            answers: [UNASKED; 4],
            passed: [false; 4],
            liable: [(NONE, Liability::FourthMeld); 4],
            kong_feeder: NONE,
            chips: [0; 4],
            wins: [None; 3],
        }
    }

    /// Sets up seat 0's decision in the middle of a hand. Hidden tiles are random.
    pub fn compose(s: &Setup, rng: &mut Rng) -> Hand {
        let mut h = Self::blank(s.rules, s.dealer, s.round_wind, [NONE; 144]);
        h.untouched = false;
        h.hands[0] = counts(&parse(s.hand));
        for (seat, melds) in s.melds.iter().enumerate() {
            melds.iter().for_each(|m| h.add_meld(seat, *m));
            if seat > 0 {
                // Only the number matters: the tiles are dealt again below.
                h.hands[seat][0] = 13 - 3 * melds.len() as u8;
            }
        }
        h.flowers = s.flowers;
        let rivers = s.rivers.map(parse);
        for turn in 0..rivers.iter().map(Vec::len).max().unwrap() {
            for i in 0..4 {
                let seat = (s.dealer as usize + i) % 4;
                if let Some(&tile) = rivers[seat].get(turn) {
                    h.discards[h.discard_count as usize] = Discard { seat: seat as u8, tile, claimed: NONE };
                    h.discard_count += 1;
                }
            }
        }
        if let Some((from, tile)) = s.offer {
            h.discards[h.discard_count as usize] = Discard { seat: from, tile, claimed: NONE };
            h.discard_count += 1;
            (h.turn, h.offer, h.phase, h.asking) = (from, tile, Phase::Claim, 0);
        } else {
            h.turn = 0;
            h.drawn = s.drawn;
        }
        let mut shown = h.hands[0];
        h.discards().iter().for_each(|d| shown[d.tile as usize] += 1);
        s.melds.iter().flatten().flat_map(Meld::tiles).for_each(|t| shown[t as usize] += 1);
        assert!(shown.iter().all(|&n| n <= 4), "five of a kind in {}", s.hand);
        assert_eq!(h.hand_len(0) % 3, if s.offer.is_some() { 1 } else { 2 }, "wrong number of tiles in {}", s.hand);
        let hidden: u8 = h.unseen(0).iter().sum();
        let bonus = if s.rules.flowers { 8 - h.flowers.iter().map(|f| f.count_ones() as u8).sum::<u8>() } else { 0 };
        h.head = h.tail - (hidden + bonus - (1..4).map(|o| h.hand_len(o)).sum::<u8>());
        h.resample(0, rng, |_, _, _, _, _| {});
        h
    }

    pub fn from_wall(rules: Rules, dealer: u8, round_wind: u8, wall: [u8; 144], sink: &mut impl Sink) -> Hand {
        let mut h = Self::blank(rules, dealer, round_wind, wall);
        // Everyone holds their dealt tiles before the first flower is replaced.
        let mut dealt = [[0u8; 14]; 4];
        for i in 0..4 {
            let seat = (dealer as usize + i) % 4;
            for slot in dealt[seat][..if i == 0 { 14 } else { 13 }].iter_mut() {
                *slot = h.wall[h.head as usize];
                h.head += 1;
                if *slot < FIRST_BONUS {
                    h.hands[seat][*slot as usize] += 1;
                }
            }
        }
        for i in 0..4 {
            let seat = (dealer as usize + i) % 4;
            for tile in dealt[seat] {
                if tile >= FIRST_BONUS {
                    h.expose(seat, tile, sink);
                    if h.phase == Phase::Over || !h.replace(seat, sink) {
                        return h;
                    }
                }
            }
        }
        // The dealer's last tile counts as the draw. It only matters for display and the winning tile.
        h.drawn = dealt[dealer as usize].into_iter().rev().find(|&t| t < FIRST_BONUS).unwrap_or(NONE);
        h
    }

    #[inline]
    pub fn wall_left(&self) -> u8 {
        self.tail - self.head
    }

    #[inline]
    pub fn melds(&self, seat: usize) -> &[Meld] {
        &self.melds[seat][..self.meld_count[seat] as usize]
    }

    #[inline]
    pub fn discards(&self) -> &[Discard] {
        &self.discards[..self.discard_count as usize]
    }

    #[inline]
    pub fn seat_wind(&self, seat: usize) -> u8 {
        ((seat + 4 - self.dealer as usize) % 4) as u8
    }

    pub fn is_closed(&self, seat: usize) -> bool {
        self.melds(seat).iter().all(|m| !m.is_open())
    }

    pub fn hand_len(&self, seat: usize) -> u8 {
        self.hands[seat].iter().sum()
    }

    pub fn wins(&self) -> impl Iterator<Item = &Win> {
        self.wins.iter().flatten()
    }

    pub fn is_over(&self) -> bool {
        self.phase == Phase::Over
    }

    /// The seat that must choose now.
    #[inline]
    pub fn to_move(&self) -> usize {
        match self.phase {
            Phase::Claim | Phase::Rob => self.asking as usize,
            _ => self.turn as usize,
        }
    }

    /// Tiles of each kind that `seat` cannot see: in other hands, face-down kongs or the wall.
    pub fn unseen(&self, seat: usize) -> Counts {
        let mut left = [4u8; KINDS];
        for t in 0..KINDS {
            left[t] -= self.hands[seat][t];
        }
        for s in 0..4 {
            for m in self.melds(s) {
                match m.kind {
                    // Laid face down until the hand ends.
                    MeldKind::ConcealedKong if s != seat => {}
                    MeldKind::Chow => (0..3).for_each(|k| left[m.tile as usize + k] -= 1),
                    MeldKind::Pong => left[m.tile as usize] -= 3,
                    _ => left[m.tile as usize] = 0,
                }
            }
        }
        // A claimed discard is counted in the meld that took it.
        for d in self.discards() {
            if d.claimed == NONE {
                left[d.tile as usize] -= 1;
            }
        }
        // A tile being added to a pong is on show while others may rob it.
        if self.phase == Phase::Rob && !self.rob_concealed && self.turn as usize != seat {
            left[self.offer as usize] = left[self.offer as usize].saturating_sub(1);
        }
        left
    }

    fn context(&self, seat: usize, self_draw: bool) -> WinContext {
        let first_go = self.untouched;
        WinContext {
            self_draw,
            seat_wind: self.seat_wind(seat),
            round_wind: self.round_wind,
            flowers: self.flowers[seat],
            rob_kong: self.phase == Phase::Rob,
            kong_draw: self_draw && self.kongs_in_row > 0,
            double_kong: self_draw && self.kongs_in_row > 1,
            last_tile: self.wall_left() == 0,
            heavenly: self_draw && first_go && self.discard_count == 0 && seat == self.dealer as usize,
            earthly: !self_draw && first_go && self.discard_count == 1 && self.phase == Phase::Claim,
        }
    }

    /// The score `seat` would win with right now, ignoring the faan minimum.
    pub fn score_now(&self, seat: usize, self_draw: bool) -> Option<Score> {
        let mut hand = self.hands[seat];
        let tile = if self_draw {
            self.drawn
        } else {
            hand[self.offer as usize] += 1;
            self.offer
        };
        let shape = Shape::new(&hand);
        let closed = self.meld_count[seat] == 0;
        let complete = shape.distance(4 - self.meld_count[seat] as usize) == 0
            || closed && self.rules.seven_pairs && shape::seven_pairs(&hand) == 0
            || closed && shape::thirteen_orphans(&hand) == 0;
        if !complete {
            return None;
        }
        score(&hand, self.melds(seat), tile, &self.context(seat, self_draw), &self.rules)
    }

    fn can_win(&self, seat: usize, self_draw: bool) -> bool {
        if !self_draw && self.passed[seat] {
            return false;
        }
        if self.phase == Phase::Rob && self.rob_concealed {
            let mut hand = self.hands[seat];
            hand[self.offer as usize] += 1;
            return self.meld_count[seat] == 0 && shape::thirteen_orphans(&hand) == 0;
        }
        self.score_now(seat, self_draw).is_some_and(|s| s.raw >= self.rules.min_faan)
    }

    pub fn legal(&self) -> Legal {
        let mut out = Legal::new();
        match self.phase {
            Phase::Over => {}
            Phase::Turn => self.turn_actions(&mut out),
            Phase::Claim | Phase::Rob => self.claim_actions(self.asking as usize, &mut out),
        }
        out
    }

    fn turn_actions(&self, out: &mut Legal) {
        let seat = self.turn as usize;
        let hand = &self.hands[seat];
        if self.drawn != NONE {
            if self.can_win(seat, true) {
                out.push(SELF_DRAW);
            }
            if self.flowers[seat].count_ones() == 7 {
                out.push(FLOWER_WIN);
            }
            if self.wall_left() > 0 {
                for t in 0..KINDS as u8 {
                    if hand[t as usize] == 4 {
                        out.push(CONCEALED_KONG + t);
                    }
                }
                for m in self.melds(seat) {
                    if m.kind == MeldKind::Pong && hand[m.tile as usize] > 0 {
                        out.push(ADDED_KONG + m.tile);
                    }
                }
            }
        }
        for t in 0..KINDS as u8 {
            if hand[t as usize] > 0 {
                out.push(DISCARD + t);
            }
        }
    }

    /// Empty when the seat has nothing to claim.
    fn claim_actions(&self, seat: usize, out: &mut Legal) {
        if self.can_win(seat, false) {
            out.push(WIN);
        }
        if self.phase == Phase::Claim {
            let t = self.offer as usize;
            let hand = &self.hands[seat];
            // The last discard can only be won: there is nothing left to draw, so the hand would be a draw.
            if self.wall_left() > 0 {
                if hand[t] == 3 {
                    out.push(KONG);
                }
                if hand[t] >= 2 {
                    out.push(PONG);
                }
                if seat == (self.turn as usize + 1) % 4 && t < 27 {
                    let r = t % 9;
                    if r < 7 && hand[t + 1] > 0 && hand[t + 2] > 0 {
                        out.push(CHOW_LOW);
                    }
                    if r > 0 && r < 8 && hand[t - 1] > 0 && hand[t + 1] > 0 {
                        out.push(CHOW_MID);
                    }
                    if r > 1 && hand[t - 1] > 0 && hand[t - 2] > 0 {
                        out.push(CHOW_HIGH);
                    }
                }
            }
        }
        if out.len > 0 {
            out.push(PASS);
        }
    }

    /// Plays a legal action for the seat to move.
    pub fn apply(&mut self, action: Action, sink: &mut impl Sink) {
        debug_assert!(self.legal().contains(&action), "illegal {action} in {:?}", self.phase);
        match self.phase {
            Phase::Turn => self.play_turn(action, sink),
            Phase::Claim | Phase::Rob => {
                let seat = self.asking as usize;
                if action != WIN && self.can_win(seat, false) {
                    self.passed[seat] = true;
                }
                self.answers[seat] = action;
                self.ask_next(seat, sink);
            }
            Phase::Over => panic!("the hand is over"),
        }
    }

    fn play_turn(&mut self, action: Action, sink: &mut impl Sink) {
        let seat = self.turn as usize;
        match action {
            SELF_DRAW => {
                let score = self.score_now(seat, true).expect("a complete hand");
                self.win_by_draw(seat, self.drawn, score, sink);
            }
            FLOWER_WIN => {
                let score = flower_win(self.flowers[seat], &self.rules);
                self.win_by_draw(seat, NONE, score, sink);
            }
            CONCEALED_KONG..=67 => self.offer_kong(seat, action - CONCEALED_KONG, true, sink),
            ADDED_KONG..=101 => self.offer_kong(seat, action - ADDED_KONG, false, sink),
            t => {
                self.hands[seat][t as usize] -= 1;
                self.discards[self.discard_count as usize] = Discard { seat: seat as u8, tile: t, claimed: NONE };
                self.discard_count += 1;
                self.untouched &= self.discard_count == 1;
                self.drawn = NONE;
                self.kongs_in_row = 0;
                self.kong_feeder = NONE;
                self.offer = t;
                self.phase = Phase::Claim;
                sink.event(self, Event::Discard { seat: seat as u8, tile: t });
                self.answers = [UNASKED; 4];
                self.ask_next(seat, sink);
            }
        }
    }

    fn offer_kong(&mut self, seat: usize, t: u8, concealed: bool, sink: &mut impl Sink) {
        self.offer = t;
        self.rob_concealed = concealed;
        self.phase = Phase::Rob;
        self.answers = [UNASKED; 4];
        // The tile is on the table while the others decide.
        if !concealed {
            self.hands[seat][t as usize] -= 1;
        }
        self.ask_next(seat, sink);
    }

    /// Finds the next seat after `from` that has a choice that still matters, or settles the claim.
    fn ask_next(&mut self, from: usize, sink: &mut impl Sink) {
        let turn = self.turn as usize;
        let strength = |a: u8| match a {
            WIN => 3,
            PONG | KONG => 2,
            CHOW_LOW..=CHOW_HIGH => 1,
            _ => 0,
        };
        let taken = (0..4).filter(|&s| self.answers[s] != UNASKED).map(|s| strength(self.answers[s])).max().unwrap_or(0);
        let mut seat = (from + 1) % 4;
        while seat != turn {
            let mut options = Legal::new();
            self.claim_actions(seat, &mut options);
            let best = options.iter().map(|&a| strength(a)).max().unwrap_or(0);
            // A win can be shared, or kept by the nearer seat.
            if best > taken || best == 3 && self.rules.multi_win {
                self.asking = seat as u8;
                return;
            }
            seat = (seat + 1) % 4;
        }
        self.settle(sink);
    }

    fn settle(&mut self, sink: &mut impl Sink) {
        let turn = self.turn as usize;
        let order = [(turn + 1) % 4, (turn + 2) % 4, (turn + 3) % 4];
        self.asking = NONE;
        if order.iter().any(|&s| self.answers[s] == WIN) {
            return self.win_by_claim(order, sink);
        }
        if self.phase == Phase::Rob {
            return self.finish_kong(turn, sink);
        }
        let claim = order.into_iter().filter(|&s| self.answers[s] != UNASKED && self.answers[s] != PASS);
        // Pongs and kongs beat chows.
        let Some(seat) = claim.min_by_key(|&s| self.answers[s] >= CHOW_LOW) else {
            self.turn = order[0] as u8;
            self.phase = Phase::Turn;
            self.draw(order[0], false, sink);
            return;
        };
        self.take(seat, self.answers[seat], sink);
    }

    fn take(&mut self, seat: usize, action: Action, sink: &mut impl Sink) {
        let (t, from) = (self.offer, self.turn as usize);
        let last = self.discard_count as usize - 1;
        self.discards[last].claimed = seat as u8;
        self.untouched = false;
        let hand = &mut self.hands[seat];
        let (kind, tile) = match action {
            PONG => {
                hand[t as usize] -= 2;
                (MeldKind::Pong, t)
            }
            KONG => {
                hand[t as usize] -= 3;
                (MeldKind::Kong, t)
            }
            _ => {
                let low = t - (action - CHOW_LOW);
                for k in low..low + 3 {
                    if k != t {
                        hand[k as usize] -= 1;
                    }
                }
                (MeldKind::Chow, low)
            }
        };
        let meld = Meld { kind, tile, claimed: t, from: from as u8 };
        self.add_meld(seat, meld);
        self.note_liability(seat, t, from);
        self.passed[seat] = false;
        self.turn = seat as u8;
        self.phase = Phase::Turn;
        self.drawn = NONE;
        sink.event(self, Event::Meld { seat: seat as u8, meld });
        if kind == MeldKind::Kong {
            let mut amounts = [0; 4];
            amounts[from] = -3;
            amounts[seat] = 3;
            self.bonus(seat, amounts, sink);
            self.kongs_in_row = 1;
            if !self.rules.casual {
                self.kong_feeder = from as u8;
            }
            self.draw(seat, true, sink);
        }
    }

    fn add_meld(&mut self, seat: usize, meld: Meld) {
        self.melds[seat][self.meld_count[seat] as usize] = meld;
        self.meld_count[seat] += 1;
    }

    fn note_liability(&mut self, seat: usize, tile: u8, from: usize) {
        if self.rules.casual {
            return;
        }
        let pungs = |range: std::ops::Range<u8>| {
            self.melds(seat).iter().filter(|m| m.is_open() && m.kind != MeldKind::Chow && range.contains(&m.tile)).count()
        };
        // Only open melds count: naming a payer must not give away a face-down kong. A fourth meld covers every hand.
        if self.melds(seat).iter().filter(|m| m.is_open()).count() == 4 {
            self.liable[seat] = (from as u8, Liability::FourthMeld);
        } else if (RED..34).contains(&tile) && pungs(RED..34) == 3 {
            self.liable[seat] = (from as u8, Liability::Dragons);
        } else if (EAST..RED).contains(&tile) && pungs(EAST..RED) == 4 {
            self.liable[seat] = (from as u8, Liability::Winds);
        }
    }

    fn finish_kong(&mut self, seat: usize, sink: &mut impl Sink) {
        let t = self.offer;
        let each = if self.rob_concealed {
            self.hands[seat][t as usize] = 0;
            self.add_meld(seat, Meld { kind: MeldKind::ConcealedKong, tile: t, claimed: NONE, from: NONE });
            2
        } else {
            let n = self.meld_count[seat] as usize;
            let meld = self.melds[seat][..n].iter_mut().find(|m| m.tile == t && m.kind == MeldKind::Pong);
            meld.expect("a pong to add to").kind = MeldKind::AddedKong;
            1
        };
        self.untouched = false;
        self.phase = Phase::Turn;
        self.drawn = NONE;
        let meld = *self.melds(seat).iter().find(|m| m.tile == t && m.is_kong()).expect("the new kong");
        sink.event(self, Event::Meld { seat: seat as u8, meld });
        self.collect(seat, each, sink);
        self.kongs_in_row += 1;
        // The feeder pays for a win on the replacement of their own tile, not for what follows another kong.
        self.kong_feeder = NONE;
        self.draw(seat, true, sink);
    }

    /// Draws for `seat`, replacing flowers. Ends the hand when the wall runs out.
    fn draw(&mut self, seat: usize, replacement: bool, sink: &mut impl Sink) {
        if self.head == self.tail {
            // Seven flowers with nothing left to draw: take the win rather than lose it.
            if replacement && self.flowers[seat].count_ones() == 7 {
                let score = flower_win(self.flowers[seat], &self.rules);
                return self.win_by_draw(seat, NONE, score, sink);
            }
            return self.end_drawn(sink);
        }
        self.passed[seat] = false;
        let tile = if replacement {
            self.tail -= 1;
            self.wall[self.tail as usize]
        } else {
            self.head += 1;
            self.wall[self.head as usize - 1]
        };
        if tile >= FIRST_BONUS {
            self.expose(seat, tile, sink);
            if self.phase != Phase::Over {
                self.draw(seat, true, sink);
            }
            return;
        }
        self.hands[seat][tile as usize] += 1;
        self.drawn = tile;
        sink.event(self, Event::Draw { seat: seat as u8, tile });
    }

    /// Replaces one dealt flower. Returns false if the hand ended.
    fn replace(&mut self, seat: usize, sink: &mut impl Sink) -> bool {
        loop {
            self.tail -= 1;
            let tile = self.wall[self.tail as usize];
            if tile < FIRST_BONUS {
                self.hands[seat][tile as usize] += 1;
                return true;
            }
            self.expose(seat, tile, sink);
            if self.phase == Phase::Over {
                return false;
            }
        }
    }

    fn expose(&mut self, seat: usize, tile: u8, sink: &mut impl Sink) {
        let bit = tile - FIRST_BONUS;
        self.flowers[seat] |= 1 << bit;
        sink.event(self, Event::Flower { seat: seat as u8, tile });
        let family = self.flowers[seat] >> (bit & 4) & 15;
        let own = bonus_seat(tile) == self.seat_wind(seat);
        self.collect(seat, if own { 2 } else { 1 } + if family == 15 { 4 } else { 0 }, sink);
        if self.flowers[seat] == 0xFF {
            let score = flower_win(0xFF, &self.rules);
            self.win_by_draw(seat, tile, score, sink);
        }
    }

    fn collect(&mut self, seat: usize, each: i32, sink: &mut impl Sink) {
        let mut amounts = [-each; 4];
        amounts[seat] = 3 * each;
        self.bonus(seat, amounts, sink);
    }

    fn bonus(&mut self, seat: usize, amounts: [i32; 4], sink: &mut impl Sink) {
        if self.rules.casual {
            (0..4).for_each(|s| self.chips[s] += amounts[s]);
            sink.event(self, Event::Bonus { seat: seat as u8, amounts });
        }
    }

    fn win_by_draw(&mut self, seat: usize, tile: u8, score: Score, sink: &mut impl Sink) {
        let liable = self.payer(seat, &score);
        let pays = payments(&score, seat, None, liable, &self.rules);
        let win = Win { seat: seat as u8, from: NONE, tile, score, liable: liable.map_or(NONE, |p| p as u8), pays };
        self.record(win, sink);
        self.phase = Phase::Over;
    }

    /// Who pays for everyone on a self-draw 包.
    fn payer(&self, seat: usize, score: &Score) -> Option<usize> {
        if score.has(Item::SevenFlowers) || score.has(Item::EightFlowers) {
            return None;
        }
        if self.kong_feeder != NONE {
            return Some(self.kong_feeder as usize);
        }
        self.liability(seat).filter(|_| match self.liable[seat].1 {
            Liability::FourthMeld => true,
            Liability::Dragons => score.has(Item::BigDragons),
            Liability::Winds => score.has(Item::BigWinds),
        })
    }

    /// The player who fed a fourth exposed meld, third dragon or fourth wind to `seat`. Public knowledge.
    pub fn liability(&self, seat: usize) -> Option<usize> {
        let (payer, _) = self.liable[seat];
        (payer != NONE).then_some(payer as usize)
    }

    fn win_by_claim(&mut self, order: [usize; 3], sink: &mut impl Sink) {
        let from = self.turn as usize;
        if self.phase == Phase::Rob {
            if self.rob_concealed {
                self.hands[from][self.offer as usize] -= 1;
            }
            self.robbed = true;
            sink.event(self, Event::Robbed { seat: from as u8, tile: self.offer });
        } else {
            let last = self.discard_count as usize - 1;
            self.discards[last].claimed = order.into_iter().find(|&s| self.answers[s] == WIN).unwrap() as u8;
        }
        let wins = order.map(|seat| {
            (self.answers[seat] == WIN).then(|| {
                let score = self.score_now(seat, false).expect("a complete hand");
                let pays = payments(&score, seat, Some(from), None, &self.rules);
                Win { seat: seat as u8, from: from as u8, tile: self.offer, score, liable: NONE, pays }
            })
        });
        for win in wins.into_iter().flatten() {
            self.record(win, sink);
            if !self.rules.multi_win {
                break;
            }
        }
        self.phase = Phase::Over;
    }

    fn record(&mut self, win: Win, sink: &mut impl Sink) {
        (0..4).for_each(|s| self.chips[s] += win.pays[s]);
        let slot = self.wins.iter_mut().find(|w| w.is_none()).expect("at most three winners");
        *slot = Some(win);
        sink.event(self, Event::Win(win));
    }

    fn end_drawn(&mut self, sink: &mut impl Sink) {
        self.phase = Phase::Over;
        self.drawn = NONE;
        sink.event(self, Event::Drawn);
    }

    /// Forgets everything `seat` cannot see and deals it again: the other hands, face-down kongs, private claim
    /// answers and the wall. `improve` gets each new hand and the tiles still loose, and may trade between them.
    pub fn resample(&mut self, seat: usize, rng: &mut Rng, mut improve: impl FnMut(&Hand, usize, &mut Counts, &mut Counts, &mut Rng)) {
        let mut loose = self.unseen(seat);
        let sizes: [u8; 4] = std::array::from_fn(|s| self.hand_len(s));
        let robbed = (self.phase == Phase::Rob && self.rob_concealed).then_some(self.offer as usize);
        for s in (0..4).filter(|&s| s != seat) {
            self.hands[s] = [0; KINDS];
            self.passed[s] = false;
            if s == self.turn as usize {
                self.drawn = NONE;
            }
            if let Some(t) = robbed.filter(|_| s == self.turn as usize) {
                self.hands[s][t] = 4;
                loose[t] = 0;
            }
        }
        for s in (0..4).filter(|&s| s != seat) {
            for i in 0..self.meld_count[s] as usize {
                if self.melds[s][i].kind == MeldKind::ConcealedKong {
                    let whole: Vec<u8> = (0..KINDS as u8).filter(|&t| loose[t as usize] == 4).collect();
                    let t = whole[rng.gen_range(whole.len())];
                    loose[t as usize] = 0;
                    self.melds[s][i].tile = t;
                }
            }
        }
        // Seats asked before this one may have answered, but the player only knows that they were able to.
        let turn = self.turn as usize;
        if matches!(self.phase, Phase::Claim | Phase::Rob) {
            for i in 1..4 {
                let s = (turn + i) % 4;
                if s == seat {
                    break;
                }
                self.answers[s] = PASS;
            }
        }
        let mut pool = [0u8; 144];
        let mut n = 0;
        for t in 0..KINDS {
            for _ in 0..loose[t] {
                pool[n] = t as u8;
                n += 1;
            }
        }
        rng.shuffle(&mut pool[..n]);
        for s in (0..4).filter(|&s| s != seat) {
            for _ in self.hand_len(s)..sizes[s] {
                n -= 1;
                self.hands[s][pool[n] as usize] += 1;
                loose[pool[n] as usize] -= 1;
            }
        }
        if robbed.is_none() {
            for s in (0..4).filter(|&s| s != seat) {
                let mut hand = self.hands[s];
                improve(self, s, &mut hand, &mut loose, rng);
                self.hands[s] = hand;
            }
        }
        let mut at = self.head as usize;
        for t in 0..KINDS {
            for _ in 0..loose[t] {
                self.wall[at] = t as u8;
                at += 1;
            }
        }
        if self.rules.flowers {
            let shown = self.flowers.iter().fold(0, |a, f| a | f);
            for bit in (0..8).filter(|b| shown >> b & 1 == 0) {
                self.wall[at] = FIRST_BONUS + bit;
                at += 1;
            }
        }
        debug_assert_eq!(at, self.tail as usize);
        self.shuffle_wall(rng);
    }

    pub fn shuffle_wall(&mut self, rng: &mut Rng) {
        rng.shuffle(&mut self.wall[self.head as usize..self.tail as usize]);
    }

    /// Every tile in the game, by kind. Used by tests.
    pub fn census(&self) -> [u8; ALL_KINDS] {
        let mut all = [0u8; ALL_KINDS];
        for &t in &self.wall[self.head as usize..self.tail as usize] {
            all[t as usize] += 1;
        }
        for s in 0..4 {
            (0..KINDS).for_each(|t| all[t] += self.hands[s][t]);
            for m in self.melds(s) {
                m.tiles().into_iter().for_each(|t| all[t as usize] += 1);
            }
            (0..8).for_each(|b| all[34 + b] += self.flowers[s] >> b & 1);
        }
        let won = !self.robbed && self.wins().any(|w| w.from != NONE);
        let last = self.discards().len().wrapping_sub(1);
        for (i, d) in self.discards().iter().enumerate() {
            // A discard claimed for a meld is counted there. One that was won on stays on the table.
            if d.claimed == NONE || won && i == last {
                all[d.tile as usize] += 1;
            }
        }
        // A tile robbed from a kong, or still on offer, sits on the table.
        if self.robbed || self.phase == Phase::Rob && !self.rob_concealed {
            all[self.offer as usize] += 1;
        }
        all
    }
}
