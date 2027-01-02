//! Drills. `mj-arena puzzles` checks every answer with deep playouts.

use crate::rng::Rng;
use crate::rollout;
use crate::score::*;
use crate::state::*;
use crate::tiles::*;

pub struct Puzzle {
    pub id: &'static str,
    pub title: &'static str,
    pub category: &'static str,
    pub level: u8,
    pub prompt: &'static str,
    pub hint: &'static str,
    pub explanation: &'static str,
    /// The first is the model answer.
    pub answers: &'static [Action],
    rules: Rules,
    hand: &'static str,
    drawn: &'static str,
    offer: Option<(u8, &'static str)>,
    /// Exposed melds: seat and tiles.
    melds: &'static [(usize, &'static str)],
    rivers: [&'static str; 4],
    dealer: u8,
}

const OPEN: Rules = Rules { min_faan: 0, flowers: false, ..Rules::CLASSIC };
const THREE: Rules = Rules { flowers: false, ..Rules::CLASSIC };
const CHIPS: Rules = Rules { flowers: false, ..Rules::CASUAL };

const QUIET: [&str; 4] = ["N9m", "W1m", "9mN", "1sW"];

const BASE: Puzzle = Puzzle {
    id: "",
    title: "",
    category: "",
    level: 1,
    prompt: "",
    hint: "",
    explanation: "",
    answers: &[],
    rules: OPEN,
    hand: "",
    drawn: "",
    offer: None,
    melds: &[],
    rivers: QUIET,
    dealer: 0,
};

pub const ALL: &[Puzzle] = &[
    Puzzle {
        id: "open-wait",
        title: "Two doors or one",
        category: "Waits",
        prompt: "Any complete hand may win. Which discard leaves you ready on the most tiles?",
        hint: "Compare 6-7 of Dots with 7-9 of Dots.",
        explanation: "Discard 9 Dots. 6-7 wins on both 5 and 8 Dots. Keeping 7-9 would leave only the 8.",
        answers: &[17],
        rules: CHIPS,
        hand: "234678m55679p345s",
        drawn: "9p",
        ..BASE
    },
    Puzzle {
        id: "six-blocks",
        title: "One block too many",
        category: "Efficiency",
        prompt: "You need four melds and a pair, but you hold six groups. Which one goes?",
        hint: "An edge shape waits on one tile. An open shape waits on two.",
        explanation: "Break up 1-2 of Characters. It only accepts a 3, while 4-5 of Dots accepts both 3 and 6, and the two pairs can become a pong and a pair.",
        answers: &[0, 1],
        rules: CHIPS,
        hand: "1299m45678p34599s",
        drawn: "2m",
        rivers: ["NW", "WE", "EN", "1sW"],
        ..BASE
    },
    Puzzle {
        id: "count-faan",
        title: "Fast but worthless",
        category: "Faan",
        prompt: "You need 3 faan to win. Where is this hand going?",
        hint: "Count the faan in the quick hand first.",
        explanation: "Let the Characters go. Keeping 4-5 of Characters is quick, but a Red Dragon pong alone is 1 faan. Bamboo and honors make Mixed One Suit 混一色, 3 faan before you count the dragons.",
        answers: &[3, 4],
        rules: THREE,
        hand: "45m12367899sRRWW",
        drawn: "7s",
        rivers: ["N9m", "N1m", "9mN", "1sE"],
        ..BASE
    },
    Puzzle {
        id: "keep-pongs",
        title: "Say no to the chow",
        category: "Claims",
        level: 2,
        prompt: "You need 3 faan. Uncle Keung discards 7 Bamboo. Do you chow it?",
        hint: "What is this hand worth after a chow?",
        explanation: "Pass. Three pairs and two pongs are heading for All Pongs 對對糊, 3 faan. A chow makes that impossible and leaves no way to reach the minimum.",
        answers: &[PASS],
        rules: THREE,
        hand: "222m33888p556sNN",
        offer: Some((3, "7s")),
        rivers: ["1m9s", "9mE", "W1s", "9mW"],
        ..BASE
    },
    Puzzle {
        id: "take-the-dragon",
        title: "The dragon arrives",
        category: "Claims",
        prompt: "You need 3 faan. Auntie Mei discards a Red Dragon. What now?",
        hint: "Dots and honors only.",
        explanation: "Pong, then let the 5 of Characters go. You are ready on 9 Dots and West with Mixed One Suit 混一色 and the dragon, 4 faan, so the hand clears the minimum even with an exposed meld.",
        answers: &[PONG],
        rules: THREE,
        hand: "5m12367899pRRWW",
        offer: Some((2, "R")),
        rivers: ["9m1s", "9mN", "E1s", "9mN"],
        ..BASE
    },
    Puzzle {
        id: "fold",
        title: "Three Bamboo melds",
        category: "Defense",
        level: 2,
        prompt: "Ah Fai shows three Bamboo melds and the wall is short. Your hand is far from ready. What is safe?",
        hint: "Look at what was just discarded.",
        explanation: "Discard West. It was let go a moment ago, so nobody can win on it now. Any Bamboo could complete a hand worth a lot of chips.",
        answers: &[29],
        rules: THREE,
        hand: "147m258p4667sEWBG",
        drawn: "6s",
        melds: &[(1, "123s"), (1, "555s"), (1, "789s")],
        rivers: ["9m1p9pN1m9p2mN3m", "1m9p4p6m2p8m3p9mW", "9s1mNN7p8p2p2m9p", "EE1p9m3p8m8p1pW"],
        ..BASE
    },
    Puzzle {
        id: "third-dragon",
        title: "Do not feed the third dragon",
        category: "Defense",
        level: 2,
        prompt: "Auntie Mei shows pongs of Red and Green. Your hand is going nowhere and you just drew a White Dragon. What do you let go?",
        hint: "Who pays for Big Three Dragons 大三元?",
        explanation: "Let North go: one was discarded a moment ago and nobody wanted it. Hold the White Dragon. If you feed the third dragon pong you alone pay for Big Three Dragons, even on a self-draw 包.",
        answers: &[30],
        rules: THREE,
        hand: "2358m2589p2369sNB",
        drawn: "B",
        melds: &[(2, "RRR"), (2, "GGG")],
        rivers: ["1m9m1p9p1sESW4m7p7m1s", "9m1m1p9p9sSEW4p7m7s4s", "1m9p1p9s4mES7p4p7s9mW", "9s1m1s4m1pSEW4s7m7sN"],
        ..BASE
    },
    Puzzle {
        id: "cash-kong",
        title: "Kong for chips",
        category: "Kongs",
        prompt: "Casual rules pay for kongs at once. You hold four 9 Characters. Now what?",
        hint: "Does the fourth 9 help any other meld?",
        explanation: "Declare the concealed kong. Every opponent pays you 2 chips now, you keep the same number of steps to go, and you draw a free tile.",
        answers: &[CONCEALED_KONG + 8],
        rules: CHIPS,
        hand: "9999m23467p3455sE",
        drawn: "9m",
        rivers: ["NW", "W1m", "1mN", "1sW"],
        ..BASE
    },
    Puzzle {
        id: "no-kong",
        title: "Four of a kind, two melds",
        category: "Kongs",
        level: 3,
        prompt: "Any complete hand may win and kongs pay nothing. Do you kong the 3 Bamboo?",
        hint: "Try to read 2-3-3-3-3-4 as two melds.",
        explanation: "Discard East and stay ready. 2-3-3-3-3-4 is a chow and a pong. A kong would tear the chow apart and lose the wait on 5 and 8 Dots.",
        answers: &[27],
        hand: "456m6799p233334sE",
        drawn: "3s",
        ..BASE
    },
    Puzzle {
        id: "self-draw-gap",
        title: "One faan short",
        category: "Faan",
        level: 2,
        prompt: "You need 3 faan. Four melds are done, and you only lack the pair. Which tile do you keep?",
        hint: "Count the faan for each pair, without a self-draw.",
        explanation: "Discard 4 Characters and wait for South. Mixed One Suit 混一色, the Red Dragon and a concealed hand are 5 faan, so any player's South wins. Waiting for 4 Characters is only 2 faan, and you would have to draw it yourself.",
        answers: &[3],
        rules: THREE,
        hand: "4m123456789pRRRS",
        drawn: "S",
        ..BASE
    },
];

impl Puzzle {
    pub fn position(&self) -> Hand {
        let mut melds: [Vec<Meld>; 4] = Default::default();
        for &(seat, text) in self.melds {
            let t = parse(text);
            let kind = if t[0] == t[1] { MeldKind::Pong } else { MeldKind::Chow };
            melds[seat].push(Meld { kind, tile: t[0], claimed: t[0], from: (seat as u8 + 3) % 4 });
        }
        let one = |text: &str| parse(text)[0];
        let mut rng = Rng::from_seed(7);
        let setup = Setup {
            rules: self.rules,
            dealer: self.dealer,
            round_wind: 0,
            hand: self.hand,
            drawn: if self.drawn.is_empty() { NONE } else { one(self.drawn) },
            offer: self.offer.map(|(seat, tile)| (seat, one(tile))),
            melds,
            rivers: self.rivers,
            flowers: [0; 4],
        };
        rollout::imagine(&Hand::compose(&setup, &mut rng), 0, &mut rng)
    }
}
