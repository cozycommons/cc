//! Core game state, action enum, and continuation stack for both Classic and No Mercy.

use crate::card_list::CardList;
use crate::cards::{build_catalog, CardCategory, CardDef, CardKind, Color, Ruleset, NUM_COLORS};
use crate::rng::Rng;
use std::sync::Arc;

pub const MAX_PLAYERS: usize = 5;
pub const MAX_TURNS: u32 = 200;
/// Wild moves allowed between two card plays. It equals the number of wilds in a deck, so every
/// arrangement stays reachable and searches stay finite.
pub const MAX_FLIPS_PER_TURN: u8 = 11;

/// `Color::set_size` of every color, in order.
const SET_SIZES: [usize; NUM_COLORS] = {
    let mut sizes = [0; NUM_COLORS];
    let mut c = 0;
    while c < NUM_COLORS {
        sizes[c] = Color::ALL[c].set_size();
        c += 1;
    }
    sizes
};

/// Clones a struct field by field. `clone_from` keeps the lists the target already has, so a search that
/// overwrites one state again and again stops allocating.
macro_rules! clone_into_place {
    ($name:ident { $($field:ident),* $(,)? }) => {
        impl Clone for $name {
            fn clone(&self) -> Self {
                Self { $($field: self.$field.clone()),* }
            }

            fn clone_from(&mut self, source: &Self) {
                $(self.$field.clone_from(&source.$field);)*
            }
        }
    };
}

clone_into_place!(PlayerState { hand, bank, sets, buildings, debt_chips_available, debt_owed_to });
clone_into_place!(PublicMemory { known_hand, draws_since_no_jsn, hard_no_jsn, draws_since_empty_category });
clone_into_place!(GameState {
    ruleset, catalog, num_players, players, draw_pile, discard_pile, active_player, plays_left, flips_left, flip_trail,
    debts_due, turn_number, decision, continuations, winner, is_draw, rng, telemetry, public_memory,
});

#[derive(Debug)]
pub struct PlayerState {
    pub hand: Vec<u16>,
    pub bank: Vec<u16>,
    /// Properties & wildcards currently assigned to each color group.
    pub sets: [CardList; NUM_COLORS],
    /// Buildings (House, Hotel, Shack) attached to each color group.
    pub buildings: [CardList; NUM_COLORS],
    /// No Mercy: remaining debt chips in front of this player (starts at 3).
    pub debt_chips_available: u8,
    /// No Mercy: list of creditor player indices currently holding one of this player's chips.
    pub debt_owed_to: Vec<u8>,
}

impl PlayerState {
    pub fn new(ruleset: Ruleset) -> Self {
        Self {
            hand: Vec::with_capacity(10),
            bank: Vec::with_capacity(12),
            sets: [CardList::new(); NUM_COLORS],
            buildings: [CardList::new(); NUM_COLORS],
            debt_chips_available: if ruleset == Ruleset::NoMercy { 3 } else { 0 },
            debt_owed_to: Vec::new(),
        }
    }

    pub fn bank_value(&self, catalog: &[CardDef]) -> u32 {
        self.bank.iter().map(|&id| catalog[id as usize].bank_value as u32).sum()
    }

    pub fn has_non_rainbow_in(&self, color: Color, catalog: &[CardDef]) -> bool {
        self.sets[color.idx()]
            .iter()
            .any(|&id| !catalog[id as usize].kind.is_rainbow_wild())
    }

    pub fn is_complete_set(&self, color: Color, catalog: &[CardDef]) -> bool {
        self.sets[color.idx()].len() >= color.set_size() && self.has_non_rainbow_in(color, catalog)
    }

    /// Whether losing card `idx` of `color` turns a full set into an incomplete one.
    pub fn breaks_set(&self, color: Color, idx: usize, catalog: &[CardDef]) -> bool {
        let mut after = self.sets[color.idx()];
        after.remove(idx);
        let solid = after.iter().any(|&id| !catalog[id as usize].kind.is_rainbow_wild());
        self.is_complete_set(color, catalog) && (after.len() < color.set_size() || !solid)
    }

    /// Cards forming the one full set of `color`: the earliest ones laid. A wild may not push a set
    /// past its size, so later cards belong to a separate, second set.
    pub fn full_set_indices(&self, color: Color, catalog: &[CardDef]) -> Vec<usize> {
        let cards = &self.sets[color.idx()];
        let mut order: Vec<usize> = (0..cards.len()).collect();
        if cards.len() <= color.set_size() {
            return order;
        }
        let solid = |&i: &usize| !catalog[cards[i] as usize].kind.is_rainbow_wild();
        let late = order.split_off(color.set_size());
        if !order.iter().any(solid) {
            order.pop();
            order.extend(late.into_iter().find(solid));
        }
        order
    }

    /// Cards of `color` that Sly Deal and Forced Deal may touch: everything outside a full set.
    pub fn loose_indices(&self, color: Color, catalog: &[CardDef]) -> Vec<usize> {
        let cards = &self.sets[color.idx()];
        let count = cards.len();
        let size = color.set_size();
        if count <= size {
            // The usual case, without a look at which cards make the set.
            return if self.is_complete_set(color, catalog) { Vec::new() } else { (0..count).collect() };
        }
        let mut loose: Vec<_> = (0..count).collect();
        for _ in 0..self.full_sets_of(color, catalog) {
            // Keep the earliest cards, skipping ahead for the last slot only if all are rainbows.
            let solid = loose
                .iter()
                .position(|&i| !catalog[cards[i] as usize].kind.is_rainbow_wild())
                .expect("a full set contains a non-rainbow card");
            loose.remove(solid.max(size - 1));
            loose.drain(..size - 1);
        }
        loose
    }

    /// Full sets of one color, counting a second one built from the extra cards.
    pub fn full_sets_of(&self, color: Color, catalog: &[CardDef]) -> usize {
        if !self.is_complete_set(color, catalog) {
            return 0;
        }
        let cards = &self.sets[color.idx()];
        if cards.len() < 2 * color.set_size() {
            return 1;
        }
        let full = self.full_set_indices(color, catalog);
        let second = (0..cards.len())
            .any(|i| !full.contains(&i) && !catalog[cards[i] as usize].kind.is_rainbow_wild());
        1 + second as usize
    }

    /// How many buildings of `kind` the groups of `color` can hold, at one per set.
    pub fn building_slots(&self, color: Color, kind: CardKind, catalog: &[CardDef]) -> usize {
        match kind {
            CardKind::Shack => self.sets[color.idx()].len().div_ceil(color.set_size()),
            _ => self.full_sets_of(color, catalog),
        }
    }

    pub fn count_buildings(&self, color: Color, kind: CardKind, catalog: &[CardDef]) -> usize {
        self.buildings[color.idx()].iter().filter(|&&id| catalog[id as usize].kind == kind).count()
    }

    pub fn has_room_for(&self, color: Color, kind: CardKind, catalog: &[CardDef]) -> bool {
        self.count_buildings(color, kind, catalog) < self.building_slots(color, kind, catalog)
    }

    pub fn complete_sets_count(&self, catalog: &[CardDef]) -> u8 {
        let full = |(cards, &size): (&CardList, &usize)| {
            cards.len() >= size && cards.iter().any(|&id| !catalog[id as usize].kind.is_rainbow_wild())
        };
        self.sets.iter().zip(&SET_SIZES).filter(|&group| full(group)).count() as u8
    }

    pub fn has_house(&self, color: Color, catalog: &[CardDef]) -> bool {
        self.buildings[color.idx()]
            .iter()
            .any(|&id| catalog[id as usize].kind == CardKind::House)
    }

    pub fn has_hotel(&self, color: Color, catalog: &[CardDef]) -> bool {
        self.buildings[color.idx()]
            .iter()
            .any(|&id| catalog[id as usize].kind == CardKind::Hotel)
    }

    pub fn has_shack(&self, color: Color, catalog: &[CardDef]) -> bool {
        self.buildings[color.idx()]
            .iter()
            .any(|&id| catalog[id as usize].kind == CardKind::Shack)
    }

    /// Rent value for a single color set (before Double Rent multiplier).
    pub fn rent_for_color(&self, color: Color, ruleset: Ruleset, catalog: &[CardDef]) -> u8 {
        let count = self.sets[color.idx()].len();
        if count == 0 || !self.has_non_rainbow_in(color, catalog) {
            return 0;
        }
        let mut rent = color.base_rent(count);
        if self.buildings[color.idx()].is_empty() {
            return rent;
        }
        match ruleset {
            Ruleset::Classic => {
                if self.is_complete_set(color, catalog) {
                    if self.has_house(color, catalog) {
                        rent += 3;
                    }
                    if self.has_hotel(color, catalog) {
                        rent += 4;
                    }
                }
            }
            Ruleset::NoMercy => {
                if self.has_shack(color, catalog) {
                    rent += 5;
                }
            }
        }
        rent
    }

    pub fn total_payable_value(&self, catalog: &[CardDef]) -> u32 {
        let mut total = self.bank_value(catalog);
        for c in Color::ALL {
            for &id in &self.sets[c.idx()] {
                total += catalog[id as usize].bank_value as u32;
            }
            for &id in &self.buildings[c.idx()] {
                total += catalog[id as usize].bank_value as u32;
            }
        }
        total
    }

    pub fn total_properties(&self) -> usize {
        self.sets.iter().map(|v| v.len()).sum()
    }

    pub fn has_jsn(&self, catalog: &[CardDef]) -> bool {
        self.hand
            .iter()
            .any(|&id| catalog[id as usize].kind == CardKind::JustSayNo)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PendingEffect {
    ChargeRent { amount: u8 },
    DebtCollector { amount: u8 },
    Birthday { amount: u8 },
    SlyDeal { color: Color, card_id: u16 },
    ForcedDeal { my_color: Color, my_card_id: u16, target_color: Color, target_card_id: u16 },
    DealBreaker { color: Color },
    Yoink { amount: u8 },
    ForcedDebt,
    Heist,
    UnfairTrade,
    TaxCollector,
    MarketCrash,
    SuperSlyDeal { color: Color },
    Repossession,
    ToughLuck { category: CardCategory },
}

#[derive(Clone, Debug)]
pub enum PendingDecision {
    /// Active player's main turn decision (or forced debt settlement if in debt).
    MainTurn,
    /// Pending JSN response stack.
    /// `whose_turn` can either Accept (if `jsn_count % 2 == 0` -> effect proceeds; if odd -> effect blocked)
    /// or PlayJsn (flips `jsn_count`). Only the defender may answer the action itself, but any other
    /// player may cancel a JSN. `passed` is a seat bitmask of who can no longer answer the top card.
    RespondJsn {
        attacker: usize,
        defender: usize,
        whose_turn: usize,
        jsn_count: u8,
        passed: u8,
        effect: PendingEffect,
    },
    /// `payer` owes `amount` to `creditor` and has paid `paid` so far.
    PayDebt {
        payer: usize,
        creditor: usize,
        amount: u8,
        paid: u8,
    },
    /// Market Crash resolved against `victim`: `attacker` picks 1 property from `victim`.
    ChooseMarketCrashPick {
        attacker: usize,
        victim: usize,
    },
    /// Heist resolved against `victim`: `attacker` picks 1 bank card.
    ChooseHeistPick {
        attacker: usize,
        victim: usize,
    },
    /// Tax Collector resolved against `victim`: `victim` chooses 1 bank card to keep.
    ChooseTaxKeep {
        attacker: usize,
        victim: usize,
    },
    /// Tax Collector (3P+): `victim` assigns each remaining bank card to an opponent.
    AssignTaxCard {
        victim: usize,
        card_id: u16,
        remaining: Vec<u16>,
    },
    /// Repossession resolved against `victim`: `victim` chooses 1 property to keep.
    ChooseRepossessionKeep {
        attacker: usize,
        victim: usize,
    },
    /// Repossession (3P+): `victim` assigns each remaining property to an opponent.
    AssignRepossessionCard {
        victim: usize,
        card_id: u16,
        from_color: Color,
        remaining: Vec<(Color, u16)>,
        shacks: Vec<(Color, u16)>,
    },
    /// No Mercy: debtor handed `card_id` to `creditor`, who must immediately play it.
    DebtCardPlay {
        creditor: usize,
        debtor: usize,
        card_id: u16,
    },
    /// Active player ended turn with >7 cards and must discard down to 7.
    Discard {
        player: usize,
    },
}

#[derive(Clone, Debug)]
pub enum Continuation {
    /// Continue resolving a multi-target action for the remaining targets.
    NextTarget {
        attacker: usize,
        targets: Vec<usize>,
        effect: PendingEffect,
    },
    /// Return to the original active player's turn after a DebtCardPlay completes.
    /// The debtor's chip comes back from `creditor` now that the card is resolved.
    ResumeMainTurn {
        active_player: usize,
        creditor: usize,
        plays_left: u8,
        flips_left: u8,
    },
    /// No Mercy: start an extra turn for `player` after mandatory >7-card discard.
    GoAgain {
        player: usize,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Action {
    EndTurn,
    BankCard { hand_idx: u8 },
    PlayProperty { hand_idx: u8, color: Color },
    FlipWild { from_color: Color, card_idx: u8, to_color: Color },
    PlayPassGo { hand_idx: u8 },
    PlayGoAgain { hand_idx: u8 },
    PlayHouse { hand_idx: u8, color: Color },
    PlayHotel { hand_idx: u8, color: Color },
    PlayShack { hand_idx: u8, color: Color },
    PlayRent {
        hand_idx: u8,
        color: Color,
        /// `None` for dual-color rent (all opponents); `Some(t)` for wild rent.
        target: Option<u8>,
        /// Classic: number of DoubleTheRent cards bundled (0, 1, or 2).
        double_count: u8,
    },
    PlayDebtCollector { hand_idx: u8, target: u8 },
    PlayBirthday { hand_idx: u8 },
    PlaySlyDeal { hand_idx: u8, target: u8, color: Color, card_idx: u8 },
    PlayForcedDeal {
        hand_idx: u8,
        my_color: Color,
        my_card_idx: u8,
        target: u8,
        target_color: Color,
        target_card_idx: u8,
    },
    PlayDealBreaker { hand_idx: u8, target: u8, color: Color },
    // No Mercy actions
    PlayYoink { hand_idx: u8, target: u8 },
    PlayForcedDebt { hand_idx: u8, target: u8 },
    PlayHeist { hand_idx: u8 },
    PlayUnfairTrade { hand_idx: u8, target: u8 },
    PlayTaxCollector { hand_idx: u8, target: u8 },
    PlayMarketCrash { hand_idx: u8 },
    PlaySuperSlyDeal { hand_idx: u8, color: Color },
    PlayRepossession { hand_idx: u8, target: u8 },
    PlayToughLuck { hand_idx: u8, target: u8, category: CardCategory },
    // No Mercy debt settlement
    SettleDebt { hand_idx: u8, debt_idx: u8 },
    // Reactions
    AcceptEffect,
    PlayJsn { hand_idx: u8 },
    // Payment
    PayBank { bank_idx: u8 },
    PayProp { color: Color, prop_idx: u8 },
    PayBuilding { color: Color, bld_idx: u8 },
    // Choice sub-decisions
    PickMarketCrashProp { color: Color, prop_idx: u8 },
    PickHeistCard { bank_idx: u8 },
    KeepTaxBank { bank_idx: u8 },
    KeepRepossessionProp { color: Color, prop_idx: u8 },
    AssignToPlayer { target: u8 },
    /// Repossession: give the property but leave its Shack for a later card of the same set.
    AssignWithoutShack { target: u8 },
    // Discard
    DiscardCard { hand_idx: u8 },
}

#[derive(Clone, Debug)]
pub struct Telemetry {
    pub total_actions_played: u32,
    pub jsn_played: u32,
    pub debt_chips_given: u32,
    pub debt_chips_settled: u32,
    pub deal_breakers_landed: u32,
    pub super_sly_landed: u32,
    pub market_crash_landed: u32,
    pub repossession_landed: u32,
    pub tough_luck_landed: u32,
    pub go_again_played: u32,
    pub double_rents_played: u32,
    pub deck_reshuffles: u32,
    pub card_played_by_player: Vec<(u8, CardKind)>,
}

impl Telemetry {
    pub fn new() -> Self {
        Self {
            total_actions_played: 0,
            jsn_played: 0,
            debt_chips_given: 0,
            debt_chips_settled: 0,
            deal_breakers_landed: 0,
            super_sly_landed: 0,
            market_crash_landed: 0,
            repossession_landed: 0,
            tough_luck_landed: 0,
            go_again_played: 0,
            double_rents_played: 0,
            deck_reshuffles: 0,
            card_played_by_player: Vec::new(),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct PublicMemory {
    /// Exact card IDs publicly known to sit in each player's hand (e.g. stolen via ToughLuck).
    /// Removed as soon as the card leaves that player's hand.
    pub known_hand: [Vec<u16>; MAX_PLAYERS],
    /// Cards drawn by player `p` since their last public negative-JSN event.
    /// `None` means no negative-JSN evidence is active.
    pub draws_since_no_jsn: [Option<u8>; MAX_PLAYERS],
    /// True when the active negative-JSN evidence is a hard certainty (e.g. `ToughLuck(Action)`
    /// stripped all Action cards from `p`), false for strong Bayesian evidence (declining a bomb).
    pub hard_no_jsn: [bool; MAX_PLAYERS],
    /// Cards drawn by player `p` since `ToughLuck` stripped all cards of category `c` (0..3).
    pub draws_since_empty_category: [[Option<u8>; 3]; MAX_PLAYERS],
}

impl Default for PublicMemory {
    fn default() -> Self {
        Self::new()
    }
}

impl PublicMemory {
    pub fn new() -> Self {
        Self {
            known_hand: std::array::from_fn(|_| Vec::new()),
            draws_since_no_jsn: [None; MAX_PLAYERS],
            hard_no_jsn: [false; MAX_PLAYERS],
            draws_since_empty_category: [[None; 3]; MAX_PLAYERS],
        }
    }

    pub fn reveal_in_hand(&mut self, player: usize, card_id: u16) {
        if !self.known_hand[player].contains(&card_id) {
            self.known_hand[player].push(card_id);
        }
    }

    pub fn forget_card(&mut self, player: usize, card_id: u16) {
        if let Some(pos) = self.known_hand[player].iter().position(|&id| id == card_id) {
            self.known_hand[player].swap_remove(pos);
        }
    }

    pub fn record_draw(&mut self, player: usize) {
        if let Some(d) = &mut self.draws_since_no_jsn[player] {
            *d = d.saturating_add(1);
        }
        for slot in &mut self.draws_since_empty_category[player] {
            if let Some(d) = slot {
                *d = d.saturating_add(1);
            }
        }
    }

    pub fn record_no_jsn(&mut self, player: usize, hard: bool) {
        if hard {
            self.draws_since_no_jsn[player] = Some(0);
            self.hard_no_jsn[player] = true;
        } else if !(self.hard_no_jsn[player] && self.draws_since_no_jsn[player] == Some(0)) {
            self.draws_since_no_jsn[player] = Some(0);
            self.hard_no_jsn[player] = false;
        }
    }

    pub fn record_empty_category(&mut self, player: usize, category: CardCategory) {
        self.draws_since_empty_category[player][category as usize] = Some(0);
        if category == CardCategory::Action {
            self.record_no_jsn(player, true);
        }
    }

    pub fn record_jsn_played(&mut self, player: usize, card_id: u16) {
        self.forget_card(player, card_id);
        self.draws_since_no_jsn[player] = None;
        self.hard_no_jsn[player] = false;
    }
}

/// One wild move, as `GameState::retraces` remembers it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Flip {
    /// The layout it left, counting properties laid since, and the sets complete in it.
    pub(crate) left: u64,
    pub(crate) sets: u8,
    /// The kind of wild and the color it went to.
    pub(crate) placed: u64,
}

#[derive(Debug)]
pub struct GameState {
    pub ruleset: Ruleset,
    pub catalog: Arc<Vec<CardDef>>,
    pub num_players: usize,
    pub players: Vec<PlayerState>,
    pub draw_pile: Vec<u16>,
    pub discard_pile: Vec<u16>,
    pub active_player: usize,
    pub plays_left: u8,
    pub flips_left: u8,
    /// The active player's wild moves since the last play that could give a reason to undo one. The rules
    /// ignore it. Bots and the coach use it to never go in circles.
    pub flip_trail: Vec<Flip>,
    /// Debts the active player already had when the turn began. Later ones wait a turn.
    pub debts_due: u8,
    pub turn_number: u32,
    pub decision: PendingDecision,
    pub continuations: Vec<Continuation>,
    pub winner: Option<usize>,
    pub is_draw: bool,
    pub rng: Rng,
    pub telemetry: Telemetry,
    pub public_memory: PublicMemory,
}

impl GameState {
    pub fn new(ruleset: Ruleset, num_players: usize, seed: u64) -> Self {
        Self::new_without(ruleset, num_players, seed, &[])
    }

    /// Like `new`, minus one card for each entry in `removed`. The other cards keep the order
    /// they have in the full deck for the same seed.
    pub fn new_without(ruleset: Ruleset, num_players: usize, seed: u64, removed: &[CardKind]) -> Self {
        assert!((2..=MAX_PLAYERS).contains(&num_players));
        let mut catalog = build_catalog(ruleset);
        let mut draw_pile: Vec<u16> = (0..catalog.len() as u16).collect();
        let mut rng = Rng::from_seed(seed);
        rng.shuffle(&mut draw_pile);
        for &kind in removed {
            let gone = catalog
                .iter()
                .position(|def| def.kind == kind)
                .unwrap_or_else(|| panic!("{kind:?} is not in the {} deck", ruleset.name()));
            catalog.remove(gone);
            catalog[gone..].iter_mut().for_each(|def| def.id -= 1);
            draw_pile.retain(|&id| id != gone as u16);
            draw_pile.iter_mut().filter(|id| **id > gone as u16).for_each(|id| *id -= 1);
        }
        let catalog = Arc::new(catalog);

        let mut players: Vec<PlayerState> = (0..num_players)
            .map(|_| PlayerState::new(ruleset))
            .collect();

        // Deal 5 cards to each player
        for p in 0..num_players {
            for _ in 0..5 {
                if let Some(id) = draw_pile.pop() {
                    players[p].hand.push(id);
                }
            }
        }

        let mut state = Self {
            ruleset,
            catalog,
            num_players,
            players,
            draw_pile,
            discard_pile: Vec::with_capacity(64),
            active_player: 0,
            plays_left: 3,
            flips_left: MAX_FLIPS_PER_TURN,
            flip_trail: Vec::new(),
            debts_due: 0,
            turn_number: 1,
            decision: PendingDecision::MainTurn,
            continuations: Vec::new(),
            winner: None,
            is_draw: false,
            rng,
            telemetry: Telemetry::new(),
            public_memory: PublicMemory::new(),
        };
        // Player 0 draws 2 cards at start of Turn 1.
        state.draw_cards(0, 2);
        state
    }

    #[inline]
    pub fn is_terminal(&self) -> bool {
        self.winner.is_some() || self.is_draw
    }

    /// A Just Say No played on your own turn uses one of your three plays.
    pub fn can_play_jsn(&self, p: usize) -> bool {
        (p != self.active_player || self.plays_left > 0) && self.players[p].has_jsn(&self.catalog)
    }

    /// Whether the player answering a Just Say No is neither the attacker nor the defender.
    pub fn is_jsn_bystander(&self) -> bool {
        matches!(&self.decision, PendingDecision::RespondJsn { attacker, defender, whose_turn, .. }
            if whose_turn != attacker && whose_turn != defender)
    }

    pub fn decision_player(&self) -> usize {
        match &self.decision {
            PendingDecision::MainTurn => self.active_player,
            PendingDecision::RespondJsn { whose_turn, .. } => *whose_turn,
            PendingDecision::PayDebt { payer, .. } => *payer,
            PendingDecision::ChooseMarketCrashPick { attacker, .. } => *attacker,
            PendingDecision::ChooseHeistPick { attacker, .. } => *attacker,
            PendingDecision::ChooseTaxKeep { victim, .. } => *victim,
            PendingDecision::AssignTaxCard { victim, .. } => *victim,
            PendingDecision::ChooseRepossessionKeep { victim, .. } => *victim,
            PendingDecision::AssignRepossessionCard { victim, .. } => *victim,
            PendingDecision::DebtCardPlay { creditor, .. } => *creditor,
            PendingDecision::Discard { player } => *player,
        }
    }

    pub fn draw_cards(&mut self, player: usize, count: usize) {
        for _ in 0..count {
            if self.draw_pile.is_empty() {
                if self.discard_pile.is_empty() {
                    break;
                }
                self.draw_pile.append(&mut self.discard_pile);
                self.rng.shuffle(&mut self.draw_pile);
                self.telemetry.deck_reshuffles += 1;
            }
            if let Some(id) = self.draw_pile.pop() {
                self.players[player].hand.push(id);
                self.public_memory.record_draw(player);
            }
        }
    }

    /// Strict card conservation verification (used by unit & fuzz tests).
    pub fn verify_invariants(&self) -> Result<(), String> {
        let n = self.catalog.len();
        let mut seen = vec![0u8; n];
        let mut mark = |id: u16, loc: &str| -> Result<(), String> {
            let idx = id as usize;
            if idx >= n {
                return Err(format!("Card id {id} out of range at {loc}"));
            }
            seen[idx] += 1;
            if seen[idx] > 1 {
                return Err(format!("Card id {id} duplicated at {loc}"));
            }
            Ok(())
        };

        for &id in &self.draw_pile {
            mark(id, "draw_pile")?;
        }
        for &id in &self.discard_pile {
            mark(id, "discard_pile")?;
        }
        for (p, ps) in self.players.iter().enumerate() {
            for &id in &ps.hand {
                mark(id, &format!("p{p}.hand"))?;
            }
            for &id in &ps.bank {
                mark(id, &format!("p{p}.bank"))?;
            }
            for c in 0..NUM_COLORS {
                for &id in &ps.sets[c] {
                    mark(id, &format!("p{p}.sets[{c}]"))?;
                }
                for &id in &ps.buildings[c] {
                    mark(id, &format!("p{p}.buildings[{c}]"))?;
                }
            }
            if self.ruleset == Ruleset::NoMercy {
                let total_chips = ps.debt_chips_available as usize + ps.debt_owed_to.len();
                if total_chips != 3 {
                    return Err(format!(
                        "Player {p} debt chip conservation violated: avail={} owed={}",
                        ps.debt_chips_available,
                        ps.debt_owed_to.len()
                    ));
                }
            }
        }

        // In-flight cards in pending decisions
        match &self.decision {
            PendingDecision::DebtCardPlay { card_id, .. } => {
                mark(*card_id, "DebtCardPlay")?;
            }
            PendingDecision::AssignTaxCard {
                card_id,
                remaining,
                ..
            } => {
                mark(*card_id, "AssignTaxCard.card")?;
                for &id in remaining {
                    mark(id, "AssignTaxCard.remaining")?;
                }
            }
            PendingDecision::AssignRepossessionCard {
                card_id,
                remaining,
                shacks,
                ..
            } => {
                mark(*card_id, "AssignRepossessionCard.card")?;
                for &(_, id) in remaining {
                    mark(id, "AssignRepossessionCard.remaining")?;
                }
                for &(_, id) in shacks {
                    mark(id, "AssignRepossessionCard.shack")?;
                }
            }
            _ => {}
        }

        for p in 0..self.num_players {
            for (i, &kid) in self.public_memory.known_hand[p].iter().enumerate() {
                if !self.players[p].hand.contains(&kid) {
                    return Err(format!(
                        "PublicMemory known_hand[{p}] references card {kid} not in p{p}.hand"
                    ));
                }
                if self.public_memory.known_hand[p][..i].contains(&kid) {
                    return Err(format!(
                        "PublicMemory known_hand[{p}] contains duplicate card {kid}"
                    ));
                }
            }
        }

        let missing: Vec<usize> = seen
            .iter()
            .enumerate()
            .filter(|&(_, &c)| c == 0)
            .map(|(i, _)| i)
            .collect();
        if !missing.is_empty() {
            return Err(format!("Missing cards: {missing:?}"));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cards::Color::*;
    use crate::puzzles::Board;
    use CardKind::*;

    #[test]
    fn a_set_breaks_only_when_it_is_incomplete_afterwards() {
        let breaks = |color: Color, cards: &[CardKind]| {
            let s = Board::new(Ruleset::Classic, 2).group(0, color, cards).done();
            (0..cards.len()).map(|i| s.players[0].breaks_set(color, i, &s.catalog)).collect::<Vec<_>>()
        };
        let orange = Property(Orange);
        assert_eq!(breaks(Orange, &[orange, orange, orange]), [true; 3]);
        assert_eq!(breaks(Orange, &[orange, orange, orange, DualWild(Pink, Orange)]), [false; 4]);
        assert_eq!(breaks(Orange, &[orange, orange]), [false; 2]);
        // Rainbow Wilds alone are not a set, so the one real card holds it together.
        assert_eq!(breaks(Brown, &[Property(Brown), RainbowWild, RainbowWild]), [true, false, false]);
    }

    fn assert_only_theft_target(color: Color, cards: &[CardKind], loose: usize) {
        let s = Board::new(Ruleset::Classic, 2)
            .hand(0, &[SlyDeal, ForcedDeal])
            .props(0, Red, 1)
            .group(1, color, cards)
            .done();
        let defender = &s.players[1];
        assert!(defender.is_complete_set(color, &s.catalog));
        assert_eq!(defender.full_sets_of(color, &s.catalog), 2);
        assert_eq!(defender.complete_sets_count(&s.catalog), 1);
        assert_eq!(defender.loose_indices(color, &s.catalog), [loose], "{cards:?}");

        let thefts: Vec<_> = s
            .legal_actions()
            .into_iter()
            .filter(|a| matches!(a, Action::PlaySlyDeal { .. } | Action::PlayForcedDeal { .. }))
            .collect();
        let card_idx = loose as u8;
        assert_eq!(thefts.len(), 2, "{cards:?}: {thefts:?}");
        assert!(thefts.contains(&Action::PlaySlyDeal { hand_idx: 0, target: 1, color, card_idx }));
        assert!(thefts.contains(&Action::PlayForcedDeal {
            hand_idx: 1,
            my_color: Red,
            my_card_idx: 0,
            target: 1,
            target_color: color,
            target_card_idx: card_idx,
        }));
    }

    #[test]
    fn only_the_extra_card_can_be_stolen_after_two_full_sets() {
        for (color, other) in [(Brown, LightBlue), (DarkBlue, Green), (Utility, Railroad)] {
            let p = Property(color);
            let wild = DualWild(other, color);
            assert_only_theft_target(color, &[p, p, wild, RainbowWild, RainbowWild], 4);
            assert_only_theft_target(color, &[RainbowWild, RainbowWild, p, p, wild], 4);
            assert_only_theft_target(color, &[wild, RainbowWild, p, RainbowWild, p], 4);
            // The second pair needs the late dual wild, leaving the second rainbow loose.
            assert_only_theft_target(color, &[p, p, RainbowWild, RainbowWild, wild], 3);
        }
    }

    #[test]
    fn two_trailing_rainbows_are_not_a_second_set() {
        let cards = [Property(Brown), Property(Brown), RainbowWild, RainbowWild];
        let s = Board::new(Ruleset::Classic, 2).group(1, Brown, &cards).done();
        assert_eq!(s.players[1].full_sets_of(Brown, &s.catalog), 1);
        assert_eq!(s.players[1].loose_indices(Brown, &s.catalog), [2, 3]);
    }

    fn flip(from_color: Color, card_idx: u8, to_color: Color) -> Action {
        Action::FlipWild { from_color, card_idx, to_color }
    }

    #[test]
    fn a_flip_retraces_until_a_play_uses_the_table() {
        let mut s = Board::new(Ruleset::Classic, 2)
            .group(0, Green, &[DualWild(Green, DarkBlue)])
            .hand(0, &[Money(1), Property(Red), DualRent(Green, DarkBlue)])
            .hidden(1, 5)
            .turn(12, 3)
            .done();
        let back = flip(DarkBlue, 0, Green);
        assert!(!s.retraces(flip(Green, 0, DarkBlue)));
        s.step(flip(Green, 0, DarkBlue));
        assert!(s.legal_actions().contains(&back) && s.retraces(back));
        s.step(Action::BankCard { hand_idx: 0 });
        assert!(s.retraces(back));
        s.step(Action::PlayProperty { hand_idx: 0, color: Red });
        assert!(s.retraces(back));
        let rent = s.legal_actions().into_iter().find(|a| matches!(a, Action::PlayRent { .. })).unwrap();
        s.step(rent);
        assert!(!s.retraces(back));
    }

    #[test]
    fn a_wild_moves_on_only_to_make_a_new_set() {
        let mut s = Board::new(Ruleset::Classic, 2)
            .group(0, Green, &[RainbowWild, DualWild(Green, DarkBlue)])
            .group(0, Brown, &[Property(Brown)])
            .group(0, Red, &[Property(Red)])
            .hidden(1, 5)
            .turn(12, 3)
            .done();
        s.step(flip(Green, 0, Red));
        assert!(!s.retraces(flip(Green, 0, DarkBlue)));
        s.step(flip(Green, 0, DarkBlue));
        assert!(s.retraces(flip(Red, 1, Orange)) && s.retraces(flip(Red, 1, Green)));
        assert!(!s.retraces(flip(Red, 1, Brown)));
        s.step(flip(Red, 1, Brown));
        assert!(s.retraces(flip(Brown, 1, Red)));
    }

    #[test]
    fn a_winning_flip_never_retraces() {
        let mut s = Board::new(Ruleset::Classic, 2)
            .props(0, Red, 3)
            .props(0, Yellow, 3)
            .group(0, Brown, &[RainbowWild])
            .hand(0, &[Property(Brown), Money(1)])
            .hidden(1, 5)
            .turn(12, 3)
            .done();
        s.step(flip(Brown, 0, Orange));
        s.step(Action::PlayProperty { hand_idx: 0, color: Brown });
        let win = flip(Orange, 0, Brown);
        assert!(!s.retraces(win));
        s.step(win);
        assert_eq!(s.winner, Some(0));
    }
}
