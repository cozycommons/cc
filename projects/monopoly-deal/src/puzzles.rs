//! Thirty-seven fixed positions, at least three per theme, each with one right idea.
//!
//! A test holds every answer to the engine's own judgment: the solution has to beat all other moves
//! by a clear margin, with the planner alone and with the shipped networks.

use crate::cards::CardKind::{self, *};
use crate::cards::Color::{self, *};
use crate::cards::Ruleset::{self, Classic, NoMercy};
use crate::cards::CardCategory;
use crate::describe::card_for_hand_slot;
use crate::rng::Rng;
use crate::state::{Action, GameState, PendingDecision, PendingEffect, PlayerState};

pub struct Puzzle {
    pub id: &'static str,
    pub title: &'static str,
    /// Estimated difficulty, from direct plays (1050) to multi-rival strategy (1700).
    pub rating: u16,
    pub category: &'static str,
    pub ruleset: Ruleset,
    pub players: usize,
    pub prompt: &'static str,
    pub hint: &'static str,
    pub explanation: &'static str,
    build: fn(Board) -> Board,
    solves: fn(&GameState, Action) -> bool,
}

impl Puzzle {
    pub fn find(id: &str) -> Option<&'static Puzzle> {
        PUZZLES.iter().find(|p| p.id == id)
    }

    /// The position, with seat 0 to decide.
    pub fn state(&self) -> GameState {
        (self.build)(Board::new(self.ruleset, self.players)).done()
    }

    pub fn is_solution(&self, state: &GameState, action: Action) -> bool {
        (self.solves)(state, action)
    }
}

/// Sets up a position from an undealt deck, so cards can never be duplicated.
pub(crate) struct Board {
    s: GameState,
    /// Hidden cards to deal to each seat once every named card is placed.
    blanks: Vec<usize>,
}

impl Board {
    pub(crate) fn new(ruleset: Ruleset, players: usize) -> Self {
        let mut s = GameState::new(ruleset, players, 1);
        s.players.fill(PlayerState::new(ruleset));
        s.draw_pile = (0..s.catalog.len() as u16).collect();
        s.turn_number = 12;
        s.plays_left = 1;
        Self { s, blanks: vec![0; players] }
    }

    fn take(&mut self, kind: CardKind) -> u16 {
        let cat = &self.s.catalog;
        let at = self.s.draw_pile.iter().position(|&id| cat[id as usize].kind == kind);
        self.s.draw_pile.remove(at.unwrap_or_else(|| panic!("no {kind:?} left in the deck")))
    }

    pub(crate) fn hand(mut self, seat: usize, kinds: &[CardKind]) -> Self {
        for &kind in kinds {
            let id = self.take(kind);
            self.s.players[seat].hand.push(id);
        }
        self
    }

    pub(crate) fn hidden(mut self, seat: usize, cards: usize) -> Self {
        self.blanks[seat] = cards;
        self
    }

    /// Cards in `seat`'s hand that the table has seen.
    fn known(mut self, seat: usize, kinds: &[CardKind]) -> Self {
        for &kind in kinds {
            let id = self.take(kind);
            self.s.players[seat].hand.push(id);
            self.s.public_memory.reveal_in_hand(seat, id);
        }
        self
    }

    pub(crate) fn bank(mut self, seat: usize, kinds: &[CardKind]) -> Self {
        for &kind in kinds {
            let id = self.take(kind);
            self.s.players[seat].bank.push(id);
        }
        self
    }

    pub(crate) fn group(mut self, seat: usize, color: Color, kinds: &[CardKind]) -> Self {
        for &kind in kinds {
            let id = self.take(kind);
            self.s.players[seat].sets[color.idx()].push(id);
        }
        self
    }

    /// `count` natural cards of `color`.
    pub(crate) fn props(self, seat: usize, color: Color, count: usize) -> Self {
        self.group(seat, color, &vec![Property(color); count])
    }

    pub(crate) fn shack(mut self, seat: usize, color: Color) -> Self {
        let id = self.take(Shack);
        self.s.players[seat].buildings[color.idx()].push(id);
        self
    }

    fn discard(mut self, kinds: &[CardKind]) -> Self {
        for &kind in kinds {
            let id = self.take(kind);
            self.s.discard_pile.push(id);
        }
        self
    }

    pub(crate) fn turn(mut self, turn: u32, plays: u8) -> Self {
        self.s.turn_number = turn;
        self.s.plays_left = plays;
        self
    }

    /// You owe `creditor` one Debt Chip from an earlier turn.
    pub(crate) fn owing(mut self, creditor: u8) -> Self {
        let me = &mut self.s.players[0];
        me.debt_chips_available -= 1;
        me.debt_owed_to.push(creditor);
        self.s.debts_due += 1;
        self
    }

    /// Tough Luck stripped `seat`'s Action cards, and nothing was drawn since.
    fn disarmed(mut self, seat: usize) -> Self {
        self.s.public_memory.record_empty_category(seat, CardCategory::Action);
        self
    }

    /// Seat 1 aims `effect` at you with `plays` plays left, using a card already discarded.
    fn attacked(mut self, effect: PendingEffect, plays: u8) -> Self {
        self.s.active_player = 1;
        self.s.plays_left = plays;
        self.s.decision = PendingDecision::RespondJsn {
            attacker: 1,
            defender: 0,
            whose_turn: 0,
            jsn_count: 0,
            passed: 0,
            effect,
        };
        self
    }

    /// Seat 1 is collecting `amount` from you, with nothing paid yet.
    fn billed(mut self, amount: u8) -> Self {
        self.s.active_player = 1;
        self.s.decision = PendingDecision::PayDebt { payer: 0, creditor: 1, amount, paid: 0 };
        self
    }

    pub(crate) fn done(mut self) -> GameState {
        let mut rng = Rng::from_seed(0x9E1D);
        rng.shuffle(&mut self.s.draw_pile);
        for seat in 0..self.s.num_players {
            for _ in 0..self.blanks[seat] {
                // Hidden cards agree with what the table knows about the hand.
                let stripped = self.s.public_memory.hard_no_jsn[seat];
                let cat = &self.s.catalog;
                let fits = |id: &u16| !stripped || cat[*id as usize].kind.category() != CardCategory::Action;
                let at = self.s.draw_pile.iter().rposition(fits).expect("enough cards");
                let id = self.s.draw_pile.remove(at);
                self.s.players[seat].hand.push(id);
            }
        }
        self.s.rng = rng;
        self.s
    }
}

fn card(s: &GameState, a: Action) -> Option<CardKind> {
    let hand_idx = match a {
        Action::BankCard { hand_idx }
        | Action::PlayProperty { hand_idx, .. }
        | Action::PlayRent { hand_idx, .. }
        | Action::SettleDebt { hand_idx, .. } => hand_idx,
        _ => return None,
    };
    card_for_hand_slot(s, s.decision_player(), hand_idx).map(|id| s.catalog[id as usize].kind)
}

fn banks(s: &GameState, a: Action, kind: CardKind) -> bool {
    matches!(a, Action::BankCard { .. }) && card(s, a) == Some(kind)
}

fn gives(s: &GameState, a: Action, kind: CardKind) -> bool {
    matches!(a, Action::SettleDebt { .. }) && card(s, a) == Some(kind)
}

fn pays_bill(s: &GameState, a: Action, value: u8) -> bool {
    let Action::PayBank { bank_idx } = a else { return false };
    let id = s.players[s.decision_player()].bank[bank_idx as usize];
    s.catalog[id as usize].kind == Money(value)
}

pub static PUZZLES: [Puzzle; 37] = [
    // Comeback
    Puzzle {
        id: "salvage-repossess",
        rating: 1150,
        title: "Two Sets Down",
        category: "salvage",
        ruleset: NoMercy,
        players: 2,
        prompt: "Your opponent is one set from winning and you have one play left. What saves the game?",
        hint: "Finishing your own set does not slow them down.",
        explanation: "Repossession leaves them one property, so both full sets are gone at once. Finishing Orange looks good but you would still lose to one more set. When you are behind, holding a big steal more than doubles your comeback odds. Use it.",
        build: |b| {
            b.props(1, Brown, 2).props(1, DarkBlue, 2).props(1, Red, 2).bank(1, &[Money(5), Money(3)]).hidden(1, 4)
                .props(0, Orange, 2).bank(0, &[Money(5), Money(2)])
                .hand(0, &[Property(Orange), Repossession, Yoink, Money(4)])
        },
        solves: |_, a| matches!(a, Action::PlayRepossession { .. }),
    },
    Puzzle {
        id: "salvage-right-target",
        rating: 1175,
        title: "Pick Your Target",
        category: "salvage",
        ruleset: Classic,
        players: 3,
        prompt: "One play left, and Deal Breaker can take a set from either rival. Who do you hit?",
        hint: "Count full sets on each side of the table.",
        explanation: "Seat 1 has two full sets and could end the game next turn. Taking one gives you a set and buys everybody time. Hitting seat 2 gains you the same set but leaves the winner in place. You need not always chase the leader, but you must when they are about to win.",
        build: |b| {
            b.props(1, Green, 3).props(1, Utility, 2).props(1, Pink, 2).bank(1, &[Money(4), Money(3)]).hidden(1, 5)
                .props(2, Red, 3).bank(2, &[Money(2)]).hidden(2, 5)
                .props(0, LightBlue, 2).bank(0, &[Money(5), Money(1)])
                .hand(0, &[DealBreaker, DebtCollector, Money(3)])
        },
        solves: |_, a| matches!(a, Action::PlayDealBreaker { target: 1, .. }),
    },
    Puzzle {
        id: "salvage-one-sweep",
        rating: 1575,
        title: "One Call, Two Sets",
        category: "salvage",
        ruleset: NoMercy,
        players: 2,
        prompt: "You hold Super Sly Deal and one play. Which color do you call?",
        hint: "A two-color wild answers to both of its colors, wherever it sits.",
        explanation: "Call Dark Blue. You take both Dark Blues and the Green/Dark Blue wild that was holding their Green set together, so both sets break and you gain a full one. Calling Green would leave Dark Blue untouched.",
        build: |b| {
            b.props(1, DarkBlue, 2).group(1, Green, &[Property(Green), Property(Green), DualWild(Green, DarkBlue)])
                .props(1, Railroad, 1).bank(1, &[Money(4), Money(2)]).hidden(1, 4)
                .props(0, Pink, 2).bank(0, &[Money(5)])
                .hand(0, &[SuperSlyDeal, Money(3), Property(Yellow)])
        },
        solves: |_, a| matches!(a, Action::PlaySuperSlyDeal { color: DarkBlue, .. }),
    },
    // Just Say No
    Puzzle {
        id: "jsn-tough-luck",
        rating: 1075,
        title: "Use It or Lose It",
        category: "jsn",
        ruleset: NoMercy,
        players: 2,
        prompt: "Tough Luck is coming for every Action card you hold. Do you spend your Just Say No?",
        hint: "Where does the Just Say No go if you accept?",
        explanation: "If you accept, they take the Just Say No anyway, along with Deal Breaker and Super Sly Deal, and use all three on you. Champions block Tough Luck about two times in three, more in the opening.",
        build: |b| {
            b.props(0, Brown, 2).props(0, Red, 2).bank(0, &[Money(5), Money(3)])
                .hand(0, &[JustSayNo, DealBreaker, SuperSlyDeal, Property(Pink)])
                .props(1, Utility, 2).props(1, Orange, 1).bank(1, &[Money(4), Money(4)]).hidden(1, 4)
                .discard(&[ToughLuck])
                .attacked(PendingEffect::ToughLuck { category: CardCategory::Action }, 1)
        },
        solves: |_, a| matches!(a, Action::PlayJsn { .. }),
    },
    Puzzle {
        id: "jsn-let-it-go",
        rating: 1200,
        title: "Cheap Party",
        category: "jsn",
        ruleset: Classic,
        players: 2,
        prompt: "It is their birthday and they want $2M. You hold one Just Say No. Do you play it?",
        hint: "What does $2M cost you with this Bank, and what does the shield protect?",
        explanation: "Pay the $2M. Your Bank covers it, and the shield is what keeps Deal Breaker away from your two full sets. Do not hoard shields for the biggest steals alone, but do not swap one for small change either.",
        build: |b| {
            b.props(0, DarkBlue, 2).props(0, Orange, 3).bank(0, &[Money(5), Money(4), Money(2), Money(2)])
                .hand(0, &[JustSayNo, Property(Green), Money(1)])
                .props(1, Red, 3).props(1, Brown, 1).bank(1, &[Money(3)]).hidden(1, 5)
                .discard(&[ItsMyBirthday])
                .attacked(PendingEffect::Birthday { amount: 2 }, 1)
        },
        solves: |_, a| a == Action::AcceptEffect,
    },
    Puzzle {
        id: "jsn-bait",
        rating: 1650,
        title: "Bait the Shield",
        category: "jsn",
        ruleset: NoMercy,
        players: 2,
        prompt: "Deal Breaker wins the game, but you know they hold a Just Say No. You have two plays. What goes first?",
        hint: "Make them choose between their shield now and their shield later.",
        explanation: "Charge first. The doubled rent takes almost everything they own, so they either burn the shield on it or pay and fall apart. After that, Deal Breaker has a clear road. Leading with Deal Breaker just hands them the block.",
        build: |b| {
            b.props(0, Brown, 2).props(0, Red, 3).shack(0, Red).bank(0, &[Money(5), Money(4)])
                .hand(0, &[DealBreaker, DualDoubleRent(Red, Yellow), Money(1)])
                .props(1, Utility, 2).props(1, Green, 1).bank(1, &[Money(10), Money(5), Money(3)])
                .known(1, &[JustSayNo]).hidden(1, 1)
                .turn(14, 2)
        },
        solves: |_, a| matches!(a, Action::PlayRent { .. }),
    },
    // Debt Chips
    Puzzle {
        id: "debt-poison-gift",
        rating: 1375,
        title: "The Safest Gift",
        category: "debt",
        ruleset: NoMercy,
        players: 2,
        prompt: "You owe a Debt Chip and must hand over a card. They have to play it at once. Which card?",
        hint: "Look at their table. Which card does nothing for them?",
        explanation: "They own no Brown and no Light Blue, so that rent charges nothing and becomes $1M in their Bank. Yoink!, Market Crash and Super Sly Deal would all be fired straight back at you.",
        build: |b| {
            b.props(0, Orange, 2).props(0, Utility, 2).bank(0, &[Money(4)])
                .hand(0, &[Yoink, MarketCrash, DualRent(Brown, LightBlue), SuperSlyDeal])
                .props(1, Green, 2).props(1, Railroad, 1).bank(1, &[Money(5), Money(5)]).hidden(1, 4)
                .owing(1).turn(12, 3)
        },
        solves: |s, a| gives(s, a, DualRent(Brown, LightBlue)),
    },
    Puzzle {
        id: "debt-no-finishers",
        rating: 1250,
        title: "Do Not Finish Their Set",
        category: "debt",
        ruleset: NoMercy,
        players: 2,
        prompt: "All you hold is property, and one card must go to pay your Debt Chip. Which one is safe?",
        hint: "Check each color against what they already have.",
        explanation: "The Railroad gives them one card of a four-card color. Utility and Dark Blue would each finish a full set for them, and with one set down already that puts them on match point.",
        build: |b| {
            b.props(0, Pink, 2).bank(0, &[Money(3)])
                .hand(0, &[Property(Utility), Property(Railroad), Property(DarkBlue)])
                .props(1, Utility, 1).props(1, DarkBlue, 1).props(1, Brown, 2).bank(1, &[Money(4), Money(2)]).hidden(1, 4)
                .owing(1).turn(12, 3)
        },
        solves: |s, a| gives(s, a, Property(Railroad)),
    },
    Puzzle {
        id: "debt-force-a-chip",
        rating: 1450,
        title: "More Than They Own",
        category: "debt",
        ruleset: NoMercy,
        players: 2,
        prompt: "One play left and a doubled rent in hand. Which color do you charge?",
        hint: "Add up everything they own, then look for a bill that is bigger.",
        explanation: "Red with a Shack is $8M, doubled to $16M. They own less than that, so you take all of it and a Debt Chip too. A player who owes a chip while behind comes back about half as often.",
        build: |b| {
            b.props(0, Red, 2).shack(0, Red).props(0, Brown, 2).props(0, Green, 1).bank(0, &[Money(5), Money(3)])
                .hand(0, &[WildDoubleRent, Money(4), Property(Pink)])
                .props(1, Yellow, 2).props(1, LightBlue, 1).bank(1, &[Money(4), Money(2)]).hidden(1, 4)
        },
        solves: |_, a| matches!(a, Action::PlayRent { color: Red, .. }),
    },
    // Lethal
    Puzzle {
        id: "lethal-free-flip",
        rating: 1125,
        title: "The Free Move",
        category: "lethal",
        ruleset: Classic,
        players: 2,
        prompt: "You are out of plays. Or are you finished?",
        hint: "Moving a wild on your own table never costs a play.",
        explanation: "Light Blue has four cards and needs only three. Move the wild across to Brown and you have a third full set. Free wild moves decide 14% of Classic duels and 18% of No Mercy duels, so check for one before you end any turn.",
        build: |b| {
            b.props(0, LightBlue, 3).group(0, LightBlue, &[DualWild(LightBlue, Brown)]).props(0, Brown, 1).props(0, Utility, 2)
                .bank(0, &[Money(3)]).hand(0, &[Property(Red), Money(2)])
                .props(1, Green, 3).props(1, Orange, 3).props(1, Red, 2).bank(1, &[Money(5)]).hidden(1, 5)
                .turn(15, 0)
        },
        solves: |_, a| matches!(a, Action::FlipWild { to_color: Brown, .. }),
    },
    Puzzle {
        id: "lethal-two-step",
        rating: 1350,
        title: "Two Cards From Home",
        category: "lethal",
        ruleset: Classic,
        players: 2,
        prompt: "Two plays left and one full set down. Find a line that wins right now.",
        hint: "Two groups are each missing one card.",
        explanation: "Dark Blue and Utility are both one card short, and you hold a finisher for each. Lay both and the game is over before they can answer. Collecting $5M first would leave you a play short.",
        build: |b| {
            b.props(0, Orange, 3).props(0, DarkBlue, 1).props(0, Utility, 1).bank(0, &[Money(4)])
                .hand(0, &[DebtCollector, Property(DarkBlue), Money(5), DualWild(Railroad, Utility), SlyDeal])
                .props(1, Green, 3).props(1, Red, 2).bank(1, &[Money(5), Money(3)]).hidden(1, 5)
                .turn(14, 2)
        },
        solves: |s, a| {
            matches!(a, Action::PlayProperty { .. })
                && matches!(card(s, a), Some(Property(DarkBlue) | DualWild(Railroad, Utility)))
        },
    },
    Puzzle {
        id: "lethal-sweep",
        rating: 1600,
        title: "Sweep for the Win",
        category: "lethal",
        ruleset: NoMercy,
        players: 2,
        prompt: "All five Just Say Nos are gone. One play, one Super Sly Deal. Call the winning color.",
        hint: "You need two cards for your third set. One of theirs is hiding under another color.",
        explanation: "Call Pink. You get their Pink card and the Pink/Orange wild parked in Orange, which makes three with yours. Calling Orange takes just as many cards but finishes nothing.",
        build: |b| {
            b.props(0, Brown, 2).props(0, DarkBlue, 2).props(0, Pink, 1).bank(0, &[Money(5)])
                .hand(0, &[SuperSlyDeal, Money(4), Property(Green)])
                .props(1, Pink, 1).group(1, Orange, &[Property(Orange), DualWild(Pink, Orange)])
                .props(1, Railroad, 2).bank(1, &[Money(10)]).hidden(1, 5)
                .discard(&[JustSayNo; 5])
        },
        solves: |_, a| matches!(a, Action::PlaySuperSlyDeal { color: Pink, .. }),
    },
    // Hidden hands
    Puzzle {
        id: "reads-unarmed",
        rating: 1400,
        title: "The Unarmed Rival",
        category: "reads",
        ruleset: NoMercy,
        players: 3,
        prompt: "Deal Breaker wins the game if it lands. Tough Luck just moved every Action card from seat 2 to seat 1. Who do you hit?",
        hint: "One of them cannot say no.",
        explanation: "Seat 2 lost every Action card and has not drawn since, so nothing can stop you there. Seat 1 is known to hold a Just Say No and would simply block it. Either set wins, so take the one that is certain to land.",
        build: |b| {
            b.props(0, Brown, 2).props(0, Utility, 2).bank(0, &[Money(5), Money(3)]).hand(0, &[DealBreaker, Money(2)])
                .props(1, Red, 3).bank(1, &[Money(4)]).known(1, &[JustSayNo, PassGoGoGo]).hidden(1, 3)
                .props(2, Yellow, 3).bank(2, &[Money(4)]).hidden(2, 3).disarmed(2)
        },
        solves: |_, a| matches!(a, Action::PlayDealBreaker { target: 2, .. }),
    },
    Puzzle {
        id: "reads-count-the-hand",
        rating: 1325,
        title: "Count the Hand",
        category: "reads",
        ruleset: Classic,
        players: 3,
        prompt: "Deal Breaker wins the game if it lands, and no Just Say No has been seen yet. Which rival do you hit?",
        hint: "A shield has to be in a hand. How many cards does each of them hold?",
        explanation: "Three shields are still out there. A seven-card hand holds one more than one time in four, a single card almost never does. Either set wins it for you, so attack the short hand.",
        build: |b| {
            b.props(0, Pink, 3).props(0, Utility, 2).bank(0, &[Money(5), Money(3)]).hand(0, &[DealBreaker, Money(2)])
                .props(1, Red, 3).bank(1, &[Money(4)]).hidden(1, 7)
                .props(2, Yellow, 3).bank(2, &[Money(4)]).hidden(2, 1)
        },
        solves: |_, a| matches!(a, Action::PlayDealBreaker { target: 2, .. }),
    },
    Puzzle {
        id: "reads-name-the-category",
        rating: 1500,
        title: "Name the Category",
        category: "reads",
        ruleset: NoMercy,
        players: 2,
        prompt: "Tough Luck takes every card of one type. They hold seven cards. What do you call?",
        hint: "What are you most afraid of seeing next turn?",
        explanation: "Call Action. It takes every shield, steal and rent, so your next attack lands and their next one never comes. Champions call Action 97% of the time. Calling Money by habit costs 11 points of win rate in a duel.",
        build: |b| {
            b.props(0, DarkBlue, 2).props(0, Orange, 2).bank(0, &[Money(5), Money(4)]).hand(0, &[ToughLuck, Money(1)])
                .props(1, Green, 3).props(1, Railroad, 2).bank(1, &[Money(4), Money(3)]).hidden(1, 7)
        },
        solves: |_, a| matches!(a, Action::PlayToughLuck { category: CardCategory::Action, .. }),
    },
    // Opening
    Puzzle {
        id: "opening-hotel-cash",
        rating: 1100,
        title: "The Hotel Is Money",
        category: "opening",
        ruleset: Classic,
        players: 2,
        prompt: "First turn, one play left. What is the most useful thing in this hand right now?",
        hint: "A Hotel needs a full set with a House on it.",
        explanation: "Bank the Hotel. It would need a full set and a House before it does anything, and $4M now protects every property you lay later. Champions bank it in 97% of openings.",
        build: |b| {
            b.hand(0, &[Hotel, JustSayNo, SlyDeal, DoubleTheRent, DealBreaker]).hidden(1, 5).turn(1, 1)
        },
        solves: |s, a| banks(s, a, Hotel),
    },
    Puzzle {
        id: "opening-tax-cash",
        rating: 1225,
        title: "Nothing to Tax",
        category: "opening",
        ruleset: NoMercy,
        players: 2,
        prompt: "Opening turn, two plays left, and nobody has a Bank yet. What do you play?",
        hint: "Which card is worth less every turn you hold it?",
        explanation: "Bank Tax Collector for $5M. There is nothing to tax this early, and cash keeps you out of Debt Chips. Champions bank it in more than 8 openings out of 10.",
        build: |b| {
            b.hand(0, &[TaxCollector, JustSayNo, Repossession, MarketCrash, SuperSlyDeal]).hidden(1, 5).turn(1, 2)
        },
        solves: |s, a| banks(s, a, TaxCollector),
    },
    Puzzle {
        id: "opening-draw-first",
        rating: 1140,
        title: "Look Before You Leap",
        category: "opening",
        ruleset: Classic,
        players: 2,
        prompt: "One play left on your first turn. What do you do with it?",
        hint: "The table is empty, so what can your attacks take?",
        explanation: "Play Pass Go for two new cards. Debt Collector collects nothing from an empty table, and your steals and shield are worth far more held than banked. With more than one play left, draw first too, so you choose with more to pick from.",
        build: |b| {
            b.hand(0, &[PassGo, JustSayNo, SlyDeal, DealBreaker, DebtCollector]).hidden(1, 5).turn(1, 1)
        },
        solves: |_, a| matches!(a, Action::PlayPassGo { .. }),
    },
    // Two sets down
    Puzzle {
        id: "classic-jsn-two-sets",
        rating: 1275,
        title: "Two Sets Each",
        category: "jsn",
        ruleset: Classic,
        players: 2,
        prompt: "You both have two full sets. Their last play is Debt Collector for $5M, and your Bank holds $3M. Do you spend your only Just Say No?",
        hint: "What has to leave your table if you pay?",
        explanation: "Play it now. Your $3M does not cover the bill, so a property goes too, right when you are one set from winning. With two sets down, blocking close calls wins about 7 more Classic duels in 100 than saving the shield.",
        build: |b| {
            b.props(0, Brown, 2).props(0, Orange, 3).props(0, Green, 2).bank(0, &[Money(3)])
                .hand(0, &[JustSayNo, Property(Red), Money(1)])
                .props(1, LightBlue, 3).props(1, Utility, 2).props(1, Pink, 2).bank(1, &[Money(5), Money(2)]).hidden(1, 4)
                .discard(&[DebtCollector])
                .attacked(PendingEffect::DebtCollector { amount: 5 }, 0)
        },
        solves: |_, a| matches!(a, Action::PlayJsn { .. }),
    },
    Puzzle {
        id: "classic-jsn-double-shield",
        rating: 1050,
        title: "Two Shields, One Big Threat",
        category: "jsn",
        ruleset: Classic,
        players: 4,
        prompt: "You have two full sets and two Just Say Nos. Seat 1 plays Deal Breaker on your Dark Blue set. Do you block or let it through?",
        hint: "How many shields are left after you use one?",
        explanation: "Block it. Letting it through takes you from two sets to one and gives seat 1 a second set. You still hold another Just Say No for the next attack, so there is nothing to save this one for.",
        build: |b| {
            b.props(0, DarkBlue, 2).props(0, Pink, 3).props(0, Red, 2).bank(0, &[Money(5), Money(3)])
                .hand(0, &[JustSayNo, JustSayNo, Money(1)])
                .props(1, Orange, 3).props(1, Green, 2).bank(1, &[Money(4)]).hidden(1, 4)
                .props(2, LightBlue, 3).props(2, Yellow, 1).bank(2, &[Money(3)]).hidden(2, 5)
                .props(3, Railroad, 2).props(3, Utility, 1).bank(3, &[Money(2), Money(2)]).hidden(3, 5)
                .discard(&[DealBreaker])
                .attacked(PendingEffect::DealBreaker { color: DarkBlue }, 0)
        },
        solves: |_, a| matches!(a, Action::PlayJsn { .. }),
    },
    // Paying a bill
    Puzzle {
        id: "classic-pay-one-big-bill",
        rating: 1300,
        title: "One Bill Covers It",
        category: "debt",
        ruleset: Classic,
        players: 3,
        prompt: "You owe seat 1 $5M. Your Bank holds a $10M and a $4M, and nobody gives change. What do you pay with first?",
        hint: "If you start with the $4M, what pays the last $1M?",
        explanation: "Pay the $10M and you are done with one card. Starting with the $4M still leaves $1M due, so the $10M or a property goes as well. In Classic, one big bill beats starting smaller by almost 4 points of win rate.",
        build: |b| {
            b.props(0, Orange, 3).props(0, Utility, 2).bank(0, &[Money(10), Money(4)])
                .hand(0, &[Property(Pink), SlyDeal, Money(1)])
                .props(1, Red, 3).props(1, Brown, 1).bank(1, &[Money(3)]).hidden(1, 4)
                .props(2, LightBlue, 2).bank(2, &[Money(2), Money(2)]).hidden(2, 5)
                .billed(5)
        },
        solves: |s, a| pays_bill(s, a, 10),
    },
    Puzzle {
        id: "classic-pay-preserve-bills",
        rating: 1525,
        title: "Keep Your Small Bills",
        category: "debt",
        ruleset: Classic,
        players: 4,
        prompt: "You owe seat 1 $5M. Your Bank is one $10M and three $2M bills. What do you pay with first?",
        hint: "Count how many bills you have left each way.",
        explanation: "Pay the $10M. Two small bills only make $4M, so paying small takes all three and leaves you one card in the Bank. Keep the three $2M bills and you can settle several small charges without touching your two full sets.",
        build: |b| {
            b.props(0, Green, 3).props(0, Brown, 2).bank(0, &[Money(10), Money(2), Money(2), Money(2)])
                .hand(0, &[Property(Red), JustSayNo, SlyDeal])
                .props(1, Orange, 2).bank(1, &[Money(3)]).hidden(1, 4)
                .props(2, LightBlue, 3).props(2, Utility, 2).hidden(2, 5)
                .props(3, Railroad, 2).hidden(3, 5)
                .billed(5)
        },
        solves: |s, a| pays_bill(s, a, 10),
    },
    Puzzle {
        id: "classic-pay-lone-property",
        rating: 1475,
        title: "The Lonely Railroad",
        category: "debt",
        ruleset: Classic,
        players: 3,
        prompt: "You owe seat 1 $2M. Your only bill is a $5M, and nobody gives change. What do you hand over?",
        hint: "Which card on your table is furthest from being part of a set?",
        explanation: "Give the Railroad. It is worth exactly $2M and is one card of a four-card color, while the $5M is all the cash protecting your two full sets. In Classic, a lone property that covers the whole bill is usually the cheaper way to pay.",
        build: |b| {
            b.props(0, Pink, 3).props(0, DarkBlue, 2).props(0, Railroad, 1).bank(0, &[Money(5)])
                .hand(0, &[JustSayNo, SlyDeal, Property(Yellow)])
                .props(1, Orange, 3).props(1, Brown, 1).bank(1, &[Money(3)]).hidden(1, 4)
                .props(2, LightBlue, 2).bank(2, &[Money(2), Money(2)]).hidden(2, 5)
                .billed(2)
        },
        solves: |_, a| matches!(a, Action::PayProp { color: Railroad, .. }),
    },
    Puzzle {
        id: "classic-pay-cash-not-partial-prop",
        rating: 1190,
        title: "Not Enough Railroad",
        category: "debt",
        ruleset: Classic,
        players: 2,
        prompt: "You owe $5M. You have a $5M bill and a lone Railroad worth $2M. What do you pay with first?",
        hint: "Does the Railroad finish the job?",
        explanation: "Pay the $5M. The Railroad leaves $3M still due, so you would lose it and then the $5M or more property on top. Giving up a lone property only works when that one card covers the whole bill.",
        build: |b| {
            b.props(0, Pink, 3).props(0, DarkBlue, 1).props(0, Railroad, 1).bank(0, &[Money(5)])
                .hand(0, &[SlyDeal, Property(Railroad), Money(1)])
                .props(1, Orange, 3).props(1, Brown, 1).bank(1, &[Money(3), Money(2)]).hidden(1, 4)
                .billed(5)
        },
        solves: |s, a| pays_bill(s, a, 5),
    },
    Puzzle {
        id: "nomercy-settle-banked-action",
        rating: 1550,
        title: "Nothing but a Dollar",
        category: "debt",
        ruleset: NoMercy,
        players: 2,
        prompt: "You owe a Debt Chip and must hand over a card, which they play at once. Which one hurts you least?",
        hint: "One of these gives no extra turn when it is a gift.",
        explanation: "Hand over Go Again. As a gift it gives no extra turn, so all they can do is bank it for $1M. Orange would finish their winning third set on the spot, and Super Sly Deal or Yoink! would be aimed straight at you.",
        build: |b| {
            b.props(0, Red, 2).props(0, Brown, 1).bank(0, &[Money(3)])
                .hand(0, &[GoAgain, SuperSlyDeal, Property(Orange), Yoink])
                .props(1, Orange, 2).props(1, DarkBlue, 2).props(1, Utility, 2).bank(1, &[Money(4), Money(2)]).hidden(1, 4)
                .owing(1).turn(12, 3)
        },
        solves: |s, a| gives(s, a, GoAgain),
    },
    // Lay it down or hold it
    Puzzle {
        id: "classic-4p-wait-not-lay",
        rating: 1625,
        title: "Keep the Pair Hidden",
        category: "opening",
        ruleset: Classic,
        players: 4,
        prompt: "One play left, three rivals. You hold both Dark Blues. What do you play?",
        hint: "What can three rivals do to one Dark Blue sitting alone?",
        explanation: "Bank the $10M and keep both Dark Blues in hand. One alone on the table can be stolen by any of three rivals, but next turn you can lay both and finish the set at once. At a Classic table of four, waiting beats laying cards down early.",
        build: |b| {
            b.hand(0, &[Property(DarkBlue), Property(DarkBlue), Money(10), JustSayNo, DealBreaker])
                .hidden(1, 5).hidden(2, 5).hidden(3, 5).turn(1, 1)
        },
        solves: |s, a| banks(s, a, Money(10)),
    },
    Puzzle {
        id: "nomercy-4p-lay-loose",
        rating: 1675,
        title: "Too Many Eggs in Hand",
        category: "opening",
        ruleset: NoMercy,
        players: 4,
        prompt: "One play left. You hold four single properties and a Just Say No, and three rivals could be holding Tough Luck. Lay a property or keep them all hidden?",
        hint: "Tough Luck can take every property in your hand at once.",
        explanation: "Lay one down. Tough Luck can strip a whole type of card from your hand, and no single property here is close to a set worth hiding. Waiting works at a Classic table of four, but in No Mercy it costs you.",
        build: |b| {
            b.hand(0, &[Property(DarkBlue), Property(Yellow), Property(Pink), Property(Railroad), JustSayNo])
                .hidden(1, 5).hidden(2, 5).hidden(3, 5).turn(6, 1)
                .bank(0, &[Money(5), Money(4)])
                .props(1, Orange, 1).bank(1, &[Money(4)])
                .props(2, Red, 1).bank(2, &[Money(3)])
                .props(3, Green, 1).bank(3, &[Money(3)])
        },
        solves: |_, a| matches!(a, Action::PlayProperty { .. }),
    },
    Puzzle {
        id: "nomercy-go-again-tempo",
        rating: 1425,
        title: "Empty Your Hand First",
        category: "opening",
        ruleset: NoMercy,
        players: 2,
        prompt: "Two plays left and two cards in hand: Go Again and $4M. What goes first?",
        hint: "How many cards do you draw when a turn starts with an empty hand?",
        explanation: "Bank the $4M, then play Go Again. Your new turn starts with an empty hand, so you draw five cards instead of two. Playing Go Again first leaves the $4M in hand and costs you three cards.",
        build: |b| {
            b.props(0, Brown, 2).props(0, Orange, 1).bank(0, &[Money(5), Money(2)])
                .hand(0, &[GoAgain, Money(4)])
                .props(1, Red, 3).props(1, Utility, 1).bank(1, &[Money(4), Money(3)]).hidden(1, 4)
                .turn(12, 2)
        },
        solves: |s, a| banks(s, a, Money(4)),
    },
    // Win from the weaker seat
    Puzzle {
        id: "nomercy-super-sly-rainbow",
        rating: 1590,
        title: "Follow the Rainbows",
        category: "lethal",
        ruleset: NoMercy,
        players: 3,
        prompt: "One play left. Each rival has a Rainbow Wild on the table. Do you play Super Sly Deal or Market Crash, and how?",
        hint: "A Rainbow Wild counts as every color you could call.",
        explanation: "Play Super Sly Deal and call Green, Red or Dark Blue. Both Rainbow Wilds come along with that color, so one completes the new set, the other completes Utility, and you win if nobody says no. Market Crash takes just one card from each rival.",
        build: |b| {
            b.props(0, Brown, 2).bank(0, &[Money(5), Money(2)]).hand(0, &[SuperSlyDeal, MarketCrash])
                .props(0, Utility, 1)
                .group(1, Green, &[Property(Green), Property(Green), RainbowWild]).props(1, Orange, 1)
                .group(2, DarkBlue, &[Property(DarkBlue), RainbowWild]).props(2, Red, 2)
                .bank(1, &[Money(4)]).hidden(1, 4).bank(2, &[Money(3)]).hidden(2, 4)
        },
        solves: |_, a| matches!(a, Action::PlaySuperSlyDeal { color: Green | Red | DarkBlue, .. }),
    },
    Puzzle {
        id: "classic-3p-race-not-police",
        rating: 1700,
        title: "Win, Do Not Police",
        category: "lethal",
        ruleset: Classic,
        players: 3,
        prompt: "One play left and a Sly Deal in hand. Seat 1 has two full sets and a lone Dark Blue. Seat 2 is far behind. Whose card do you take?",
        hint: "Look at your own table before theirs.",
        explanation: "Take the Red from seat 2. It is your third Red and your third full set, so you win on the spot unless they say no. Taking the Dark Blue slows seat 1 down but gives them another turn. Chase your own win first, and stop the leader only when you cannot.",
        build: |b| {
            b.props(0, Utility, 2).props(0, Brown, 2).props(0, Red, 2).bank(0, &[Money(4)])
                .hand(0, &[SlyDeal, WildRent, Money(2)])
                .props(1, Green, 3).props(1, LightBlue, 3).props(1, DarkBlue, 1).bank(1, &[Money(5), Money(3)]).hidden(1, 5)
                .props(2, Red, 1).props(2, Railroad, 1).bank(2, &[Money(2)]).hidden(2, 4)
        },
        solves: |_, a| matches!(a, Action::PlaySlyDeal { target: 2, color: Red, .. }),
    },
    // Confirmed No Mercy rules
    Puzzle {
        id: "nomercy-jsn-two-sets",
        rating: 1335,
        title: "Guard Two Sets",
        category: "jsn",
        ruleset: NoMercy,
        players: 2,
        prompt: "You have two full sets and $4M in the Bank. Your rival plays Repossession to strip your table down to one card. Do you spend your Just Say No?",
        hint: "Count how many full sets survive if you let Repossession land.",
        explanation: "Play Just Say No. With two full sets already down, you are one step from winning and cannot afford to have your board wiped. In No Mercy, blocking set threats and Tough Luck (Action) at two full sets adds +17.4 points of win rate, while letting bank and debt-chip attacks through saves your shield for a real set breaker.",
        build: |b| {
            b.group(0, DarkBlue, &[Property(DarkBlue), DualWild(Green, DarkBlue)])
                .group(0, Utility, &[Property(Utility), DualWild(Railroad, Utility)])
                .props(0, Red, 1).group(0, Railroad, &[Property(Railroad), DualWild(Green, Railroad)])
                .bank(0, &[Money(4)])
                .hand(0, &[JustSayNo, DealBreaker, PassGoGoGo, Money(4), Property(Orange)])
                .props(1, LightBlue, 2).props(1, Red, 1).props(1, Green, 1).props(1, Utility, 1)
                .group(1, Yellow, &[DualWild(Red, Yellow)])
                .group(1, Railroad, &[DualWild(LightBlue, Railroad)])
                .bank(1, &[Money(15), Money(5), Money(4), Money(3), Money(1), TaxCollector, Shack, UnfairTrade])
                .hidden(1, 3)
                .discard(&[Repossession])
                .attacked(PendingEffect::Repossession, 1)
                .turn(13, 1)
        },
        solves: |_, a| matches!(a, Action::PlayJsn { .. }),
    },
    Puzzle {
        id: "nomercy-jsn-pay-rent",
        rating: 1360,
        title: "Pay the Small Rent",
        category: "jsn",
        ruleset: NoMercy,
        players: 4,
        prompt: "You have two full sets and $4M in the Bank. Seat 1 charges $4M rent while you hold one Just Say No. Do you block or pay?",
        hint: "Your Bank covers the bill, so what leaves your table if you pay?",
        explanation: "Accept and pay the $4M from your Bank. None of your properties move, you take no Debt Chip, and you keep Just Say No for a real set breaker. In No Mercy, letting covered bills of $5M or less through instead of spending a shield adds over 5 points of win rate.",
        build: |b| {
            b.group(0, Red, &[Property(Red), DualWild(Red, Yellow), DualWild(Red, Yellow)]).shack(0, Red)
                .props(0, DarkBlue, 2).props(0, Green, 2).props(0, Yellow, 1).props(0, Railroad, 1).props(0, Utility, 1)
                .group(0, Orange, &[Property(Orange), DualWild(Pink, Orange)])
                .group(0, Brown, &[DualWild(LightBlue, Brown)])
                .bank(0, &[Money(4)])
                .hand(0, &[Repossession, JustSayNo, TaxCollector])
                .props(1, Red, 1).hidden(1, 5)
                .bank(2, &[Money(5), Money(4), Money(4), Money(2), Money(2), Money(1), Money(1), DualRent(Railroad, Utility)]).hidden(2, 2)
                .bank(3, &[WildDoubleRent]).hidden(3, 1)
                .discard(&[WildRent])
                .attacked(PendingEffect::ChargeRent { amount: 4 }, 1)
                .turn(13, 1)
        },
        solves: |_, a| a == Action::AcceptEffect,
    },
    Puzzle {
        id: "nomercy-jsn-pay-yoink",
        rating: 1460,
        title: "Pay the Big Yoink",
        category: "jsn",
        ruleset: NoMercy,
        players: 2,
        prompt: "Your rival has two full sets and plays Yoink! for $10M. Your Bank holds $14M, and you have one Just Say No. Block it or pay?",
        hint: "Can you cover all $10M in cash without losing a property or taking a Debt Chip?",
        explanation: "Accept and pay the $10M from your Bank. Cash can be rebuilt, while Just Say No protects your comeback and stops a winning steal. Even on charges of $6M or more in No Mercy, paying when your Bank covers the whole bill adds nearly 4 points of win rate.",
        build: |b| {
            b.props(0, DarkBlue, 2).props(0, Brown, 1).props(0, Utility, 1)
                .bank(0, &[Money(3), Money(3), Money(2), Money(2), Money(1), Money(1), Money(1), DualDoubleRent(Red, Yellow)])
                .hand(0, &[DealBreaker, UnfairTrade, JustSayNo])
                .group(1, Pink, &[Property(Pink), DualWild(Pink, Orange), RainbowWild])
                .group(1, Green, &[Property(Green), Property(Green), DualWild(Green, DarkBlue)])
                .props(1, Yellow, 2).shack(1, Yellow).props(1, Railroad, 2).props(1, LightBlue, 1).props(1, Utility, 1)
                .bank(1, &[Money(10), Money(5), UnfairTrade])
                .hidden(1, 3)
                .discard(&[Yoink])
                .attacked(PendingEffect::Yoink { amount: 10 }, 1)
                .turn(14, 1)
        },
        solves: |_, a| a == Action::AcceptEffect,
    },
    Puzzle {
        id: "nomercy-settle-keep-go-again",
        rating: 1485,
        title: "Keep Your Extra Turn",
        category: "debt",
        ruleset: NoMercy,
        players: 4,
        prompt: "You owe a Debt Chip to seat 1 and must hand over a card from your hand. Go Again only banks for $1M as a gift. What do you give?",
        hint: "Think about what Go Again is worth in your own hand on your turn, not just what it gives them.",
        explanation: "Give the $2M bill and keep Go Again. Even though a gifted Go Again only gives them $1M in the Bank, giving up an extra turn costs you far more than $2M. In No Mercy, paying a Debt Chip with a small bill instead of Go Again adds almost 7 points of win rate.",
        build: |b| {
            b.props(0, Pink, 1).props(0, Yellow, 1).props(0, Green, 1).props(0, Railroad, 1).props(0, Utility, 1)
                .hand(0, &[MarketCrash, GoAgain, Money(2)])
                .props(1, LightBlue, 1).props(1, Pink, 1).props(1, DarkBlue, 1).props(1, Railroad, 2)
                .bank(1, &[Money(5), Money(4), Money(4), Money(2), Money(2), Money(1), Money(1), Shack, DualRent(Pink, Orange), DualDoubleRent(Brown, LightBlue), JustSayNo])
                .hidden(1, 6)
                .props(2, Brown, 1).group(2, LightBlue, &[Property(LightBlue), DualWild(LightBlue, Brown)])
                .props(2, Orange, 1).props(2, Red, 1).props(2, Yellow, 1).props(2, Railroad, 1).props(2, Utility, 1)
                .bank(2, &[Money(15), Money(5), DualRent(Railroad, Utility), DualRent(Green, DarkBlue)])
                .hidden(2, 4)
                .props(3, Red, 1).props(3, Green, 1).props(3, DarkBlue, 1)
                .hidden(3, 3)
                .owing(1).turn(21, 3)
        },
        solves: |s, a| gives(s, a, Money(2)),
    },
    Puzzle {
        id: "nomercy-settle-keep-breaker",
        rating: 1510,
        title: "Keep the Deal Breaker",
        category: "debt",
        ruleset: NoMercy,
        players: 2,
        prompt: "You owe a Debt Chip and have no full sets, so your rival cannot use Deal Breaker on you right now. Which card do you hand over?",
        hint: "A card that looks safe to give away can still be the strongest card in your own hand.",
        explanation: "Give the $2M bill and keep Deal Breaker. Even when they have no full set to steal from you, handing over Deal Breaker gives them $3M and throws away a set breaker you can use on them. In No Mercy, paying a Debt Chip with a small bill instead of Deal Breaker adds over 4 points of win rate.",
        build: |b| {
            b.props(0, Green, 2).props(0, Yellow, 1).props(0, Railroad, 1)
                .bank(0, &[TaxCollector, Money(4), Money(3), Money(2)])
                .hand(0, &[DualDoubleRent(Railroad, Utility), DualWild(Pink, Orange), Property(Railroad), RainbowWild, Money(2), Property(Utility), DealBreaker, Shack])
                .group(1, LightBlue, &[Property(LightBlue), Property(LightBlue), DualWild(LightBlue, Railroad)])
                .props(1, Brown, 1).props(1, Pink, 1).props(1, Orange, 1).props(1, Red, 2).props(1, Yellow, 1).props(1, DarkBlue, 1).props(1, Railroad, 2)
                .group(1, Utility, &[DualWild(Railroad, Utility)])
                .bank(1, &[Money(10), Money(2), Money(1), Money(1), DualRent(Red, Yellow)])
                .hidden(1, 2)
                .owing(1).turn(18, 3)
        },
        solves: |s, a| gives(s, a, Money(2)),
    },
    Puzzle {
        id: "nomercy-go-again-last-play",
        rating: 1385,
        title: "Take the Extra Turn",
        category: "opening",
        ruleset: NoMercy,
        players: 2,
        prompt: "One play left on your turn. You hold Go Again alongside properties and cash. Do you play Go Again or make a quiet play?",
        hint: "Spending your last play on Go Again starts a fresh turn with new cards and three plays.",
        explanation: "Play Go Again right now. Trading your last play for Go Again gives you a fresh draw and three new plays before your rival acts, instead of ending your turn on one quiet card. In No Mercy, playing Go Again on your last play adds almost 5 points of win rate overall and over 15 points once you have a full set.",
        build: |b| {
            b.props(0, Brown, 2)
                .props(0, Orange, 1).props(0, Red, 1).props(0, Green, 1).props(0, Railroad, 1)
                .bank(0, &[Money(5), Money(2), Money(2), Money(1), Money(1), TaxCollector])
                .hand(0, &[GoAgain, Property(Pink), Property(LightBlue), Property(Railroad), Money(5)])
                .props(1, Yellow, 3).props(1, LightBlue, 2).props(1, Pink, 1)
                .group(1, Orange, &[Property(Orange), DualWild(Pink, Orange)]).shack(1, Orange)
                .props(1, Green, 1).props(1, Railroad, 2)
                .bank(1, &[Money(10), Money(4), Money(4), Money(2), Money(2), Money(1), Money(1), Shack, TaxCollector])
                .hidden(1, 3)
                .turn(14, 1)
        },
        solves: |_, a| matches!(a, Action::PlayGoAgain { .. }),
    },
    Puzzle {
        id: "nomercy-unfair-trade-swap",
        rating: 1260,
        title: "Swap the Bigger Bank",
        category: "salvage",
        ruleset: NoMercy,
        players: 4,
        prompt: "Your Bank holds $4M while seat 1 is sitting on $43M. You hold Unfair Trade alongside properties and cash. What is your first play?",
        hint: "Banking Unfair Trade gives you $4M, while playing it swaps the two Banks.",
        explanation: "Play Unfair Trade on seat 1. Swapping a $4M Bank for $43M flips who can absorb Yoink! and doubled rents while locking down your two full sets. In No Mercy, swapping whenever a rival leads your Bank by $5M or more beats banking Unfair Trade by over 4 points of win rate.",
        build: |b| {
            b.group(0, Red, &[Property(Red), DualWild(Red, Yellow), RainbowWild])
                .group(0, Green, &[Property(Green), Property(Green), DualWild(Green, Railroad)])
                .props(0, Orange, 1)
                .bank(0, &[Money(3), DualDoubleRent(Brown, LightBlue)])
                .hand(0, &[UnfairTrade, Property(Railroad), DualDoubleRent(Pink, Orange), Property(Brown), Money(10)])
                .props(1, LightBlue, 2).props(1, Pink, 2).group(1, Orange, &[Property(Orange), DualWild(Pink, Orange)])
                .props(1, Red, 1).props(1, Yellow, 2).props(1, DarkBlue, 1).props(1, Railroad, 2).props(1, Utility, 1)
                .bank(1, &[Money(15), Money(5), Money(4), Money(4), Money(3), Money(3), Money(2), Money(2), Money(2), Money(1), Money(1), GoAgain])
                .hidden(1, 3)
                .bank(2, &[Money(5)]).hidden(2, 6)
                .group(3, Orange, &[DualWild(Pink, Orange)])
                .group(3, Yellow, &[DualWild(Red, Yellow)])
                .group(3, Utility, &[DualWild(Railroad, Utility)])
                .bank(3, &[Money(2)]).hidden(3, 1)
                .turn(22, 3)
        },
        solves: |_, a| matches!(a, Action::PlayUnfairTrade { target: 1, .. }),
    },
];

#[cfg(test)]
mod tests {
    use super::*;
    use crate::apex::ApexBot;
    use crate::suphx_net::{DealFishBot, SuphxNet};
    use std::sync::Arc;

    /// Win odds of the best answer and of the best other move, with a listing when the gap is too small.
    fn judge(engine: &DealFishBot, p: &Puzzle) -> (f64, f64, Option<String>) {
        let s = p.state();
        let legal = s.legal_actions();
        let r = engine.rate(&s, &legal, &legal);
        let top = |want: bool| {
            let odds = (0..legal.len()).filter(|&i| p.is_solution(&s, legal[i]) == want).map(|i| r.move_wp[i]);
            odds.fold(0.0, f64::max)
        };
        let (right, other) = (top(true), top(false));
        let wrong = (right < other + 0.005).then(|| {
            let mut order: Vec<usize> = (0..legal.len()).filter(|&i| r.twin[i] == i).collect();
            order.sort_by(|&a, &b| r.move_wp[b].total_cmp(&r.move_wp[a]));
            let shown: Vec<String> =
                order.iter().take(5).map(|&i| format!("{:.3} {:?}", r.move_wp[i], legal[i])).collect();
            format!("{}: {right:.3} against {other:.3}\n    {}", p.id, shown.join("\n    "))
        });
        (right, other, wrong)
    }

    #[test]
    fn puzzles_are_legal_and_the_engine_agrees_with_every_answer() {
        let engine = DealFishBot::new("judge", None, ApexBot::new("apex", 0));
        let mut wrong = Vec::new();
        for p in &PUZZLES {
            let s = p.state();
            s.verify_invariants().unwrap_or_else(|e| panic!("{}: {e}", p.id));
            assert_eq!(s.decision_player(), 0, "{}", p.id);
            assert!(!s.is_terminal());
            wrong.extend(judge(&engine, p).2);
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// The networks ship outside this repository. Point `MD_MODELS` at a folder of `.mdsw` files.
    #[test]
    #[ignore = "needs MD_MODELS"]
    fn the_shipped_networks_agree_with_every_answer() {
        let dir = std::env::var("MD_MODELS").expect("MD_MODELS is not set");
        let planner = DealFishBot::new("judge", None, ApexBot::new("apex", 0));
        let mut wrong = Vec::new();
        for p in &PUZZLES {
            let data = std::fs::read(format!("{dir}/{}_{}p.mdsw", p.ruleset.name(), p.players)).unwrap();
            let net = Arc::new(SuphxNet::from_bytes(&data).unwrap());
            assert!(net.fits(&p.state()), "{}", p.id);
            let (a, b, _) = judge(&planner, p);
            let (right, other, miss) = judge(&DealFishBot::new("judge", Some(net), ApexBot::new("apex", 0)), p);
            println!("{:34} planner {:+.4}  network {:+.4}", p.id, a - b, right - other);
            wrong.extend(miss);
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    #[test]
    fn three_puzzles_or_more_per_theme_with_unique_ids() {
        let themes = ["salvage", "jsn", "debt", "lethal", "reads", "opening"];
        for theme in themes {
            assert!(PUZZLES.iter().filter(|p| p.category == theme).count() >= 3, "{theme}");
        }
        for (i, p) in PUZZLES.iter().enumerate() {
            assert!(themes.contains(&p.category), "{}", p.id);
            assert!(PUZZLES[..i].iter().all(|q| q.id != p.id));
            assert_eq!(format!("{:?}", p.state().players), format!("{:?}", p.state().players));
            for text in [p.title, p.prompt, p.hint, p.explanation] {
                assert!(!text.contains(['\u{2013}', '\u{2014}']), "{}: {text}", p.id);
            }
        }
    }

    /// Plays `a` with nobody saying no, then any free wild move that wins.
    fn wins_unblocked(mut s: GameState, a: Action) -> bool {
        s.step(a);
        while matches!(s.decision, PendingDecision::RespondJsn { .. }) {
            s.step(Action::AcceptEffect);
        }
        if let Some(flip) = s.winner.is_none().then(|| s.winning_flip()).flatten() {
            s.step(flip);
            if let Some(next) = s.winner.is_none().then(|| s.winning_flip()).flatten() {
                s.step(next);
            }
        }
        s.winner == Some(0)
    }

    #[test]
    fn the_puzzles_that_promise_a_win_accept_exactly_the_winning_moves() {
        for id in ["nomercy-super-sly-rainbow", "classic-3p-race-not-police"] {
            let p = Puzzle::find(id).unwrap();
            let s = p.state();
            for a in s.legal_actions() {
                let steals = matches!(a, Action::PlaySuperSlyDeal { .. } | Action::PlaySlyDeal { .. });
                assert_eq!(steals && wins_unblocked(s.clone(), a), p.is_solution(&s, a), "{id}: {a:?}");
            }
        }
    }
}
