//! Eighteen fixed positions, three per theme, each with one right idea.
//!
//! A test holds every answer to the engine's own judgment: the solution has to beat all other moves
//! by a clear margin.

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

pub static PUZZLES: [Puzzle; 18] = [
    // Comeback
    Puzzle {
        id: "salvage-repossess",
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
        title: "Nothing to Tax",
        category: "opening",
        ruleset: NoMercy,
        players: 2,
        prompt: "Opening turn, one play left, and nobody has a Bank yet. What do you play?",
        hint: "Which card is worth less every turn you hold it?",
        explanation: "Bank Tax Collector for $5M. There is nothing to tax this early, and cash keeps you out of Debt Chips. Champions bank it in more than 8 openings out of 10.",
        build: |b| {
            b.hand(0, &[TaxCollector, JustSayNo, Repossession, MarketCrash, GoAgain]).hidden(1, 5).turn(1, 2)
        },
        solves: |s, a| banks(s, a, TaxCollector),
    },
    Puzzle {
        id: "opening-draw-first",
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
];

#[cfg(test)]
mod tests {
    use super::*;
    use crate::apex::ApexBot;
    use crate::suphx_net::DealFishBot;

    #[test]
    fn puzzles_are_legal_and_the_engine_agrees_with_every_answer() {
        let engine = DealFishBot::new("judge", None, ApexBot::new("apex", 0));
        let mut wrong = Vec::new();
        for p in &PUZZLES {
            let s = p.state();
            s.verify_invariants().unwrap_or_else(|e| panic!("{}: {e}", p.id));
            assert_eq!(s.decision_player(), 0, "{}", p.id);
            assert!(!s.is_terminal());
            let legal = s.legal_actions();
            let r = engine.rate(&s, &legal, &legal);
            let top = |want: bool| {
                let odds = (0..legal.len()).filter(|&i| p.is_solution(&s, legal[i]) == want).map(|i| r.move_wp[i]);
                odds.fold(0.0, f64::max)
            };
            let (right, other) = (top(true), top(false));
            if right < other + 0.005 {
                let mut order: Vec<usize> = (0..legal.len()).filter(|&i| r.twin[i] == i).collect();
                order.sort_by(|&a, &b| r.move_wp[b].total_cmp(&r.move_wp[a]));
                let shown: Vec<String> =
                    order.iter().take(5).map(|&i| format!("{:.3} {:?}", r.move_wp[i], legal[i])).collect();
                wrong.push(format!("{}: {right:.3} against {other:.3}\n    {}", p.id, shown.join("\n    ")));
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    #[test]
    fn three_puzzles_per_theme_with_unique_ids() {
        for theme in ["salvage", "jsn", "debt", "lethal", "reads", "opening"] {
            assert_eq!(PUZZLES.iter().filter(|p| p.category == theme).count(), 3, "{theme}");
        }
        for (i, p) in PUZZLES.iter().enumerate() {
            assert!(PUZZLES[..i].iter().all(|q| q.id != p.id));
            assert_eq!(format!("{:?}", p.state().players), format!("{:?}", p.state().players));
        }
    }
}
