//! A match: several hands with a rotating dealer and prevailing wind. See RULES_SPEC.md section 8.

use crate::rng::Rng;
use crate::score::Rules;
use crate::state::{Hand, Sink};

const MOST_REPEATS: u8 = 8;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Match {
    pub rules: Rules,
    seed: u64,
    /// Hands played before this one.
    pub hand_no: u32,
    /// Times the deal has passed.
    pub passes: u8,
    /// Extra deals the current dealer has kept 連莊.
    pub repeats: u8,
    first_dealer: u8,
    /// Scores before the current hand.
    base: [i32; 4],
    pub hand: Hand,
}

impl Match {
    pub fn new(rules: Rules, seed: u64, first_dealer: u8, sink: &mut impl Sink) -> Self {
        let hand = Self::deal(&rules, seed, 0, first_dealer, 0, sink);
        Match { rules, seed, hand_no: 0, passes: 0, repeats: 0, first_dealer, base: [0; 4], hand }
    }

    fn deal(rules: &Rules, seed: u64, hand_no: u32, dealer: u8, round_wind: u8, sink: &mut impl Sink) -> Hand {
        let mut rng = Rng::from_seed(seed ^ (hand_no as u64 + 1).wrapping_mul(0xA24B_AED4_963E_E407));
        Hand::deal(*rules, dealer, round_wind, &mut rng, sink)
    }

    /// Scores before the current hand.
    pub fn base(&self) -> [i32; 4] {
        self.base
    }

    /// Wraps a single composed hand, for puzzles.
    pub fn single(hand: Hand) -> Self {
        let rules = Rules { length: 1, ..hand.rules };
        Match { rules, seed: 0, hand_no: 0, passes: hand.round_wind * 4, repeats: 0, first_dealer: hand.dealer, base: [0; 4], hand }
    }

    pub fn scores(&self) -> [i32; 4] {
        std::array::from_fn(|s| self.base[s] + self.hand.chips[s])
    }

    fn dealer_stays(&self) -> bool {
        let won = self.hand.wins().any(|w| w.seat == self.hand.dealer);
        (won || self.hand.wins().next().is_none()) && self.repeats < MOST_REPEATS
    }

    pub fn is_over(&self) -> bool {
        // A match of length 1 is a single hand, whoever wins it.
        self.hand.is_over()
            && (self.rules.length == 1 || !self.dealer_stays() && self.passes + 1 >= self.rules.length)
    }

    /// Deals the next hand. The current one must be over, and the match must not be.
    pub fn next_hand(&mut self, sink: &mut impl Sink) {
        assert!(self.hand.is_over() && !self.is_over());
        let scores = self.scores();
        if self.dealer_stays() {
            self.repeats += 1;
        } else {
            self.repeats = 0;
            self.passes += 1;
        }
        self.base = scores;
        self.hand_no += 1;
        let dealer = (self.first_dealer + self.passes) % 4;
        self.hand = Self::deal(&self.rules, self.seed, self.hand_no, dealer, self.passes / 4, sink);
    }

    /// Each seat's place, 1 to 4. Equal scores share a place.
    pub fn places(&self) -> [u8; 4] {
        let scores = self.scores();
        scores.map(|s| 1 + scores.iter().filter(|&&o| o > s).count() as u8)
    }
}
