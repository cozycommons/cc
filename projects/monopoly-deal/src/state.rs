//! Core game state, action enum, and continuation stack for both Classic and No Mercy.

use crate::cards::{build_catalog, CardCategory, CardDef, CardKind, Color, Ruleset, NUM_COLORS};
use crate::rng::Rng;

pub const MAX_PLAYERS: usize = 5;
pub const MAX_TURNS: u32 = 200;
pub const MAX_FLIPS_PER_TURN: u8 = 4;

#[derive(Clone, Debug)]
pub struct PlayerState {
    pub hand: Vec<u16>,
    pub bank: Vec<u16>,
    /// Properties & wildcards currently assigned to each color group.
    pub sets: [Vec<u16>; NUM_COLORS],
    /// Buildings (House, Hotel, Shack) attached to each color group.
    pub buildings: [Vec<u16>; NUM_COLORS],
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
            sets: std::array::from_fn(|_| Vec::new()),
            buildings: std::array::from_fn(|_| Vec::new()),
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

    pub fn complete_sets_count(&self, catalog: &[CardDef]) -> u8 {
        let mut n = 0u8;
        for c in Color::ALL {
            if self.is_complete_set(c, catalog) {
                n += 1;
            }
        }
        n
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
    /// or PlayJsn (flips `jsn_count`, switches `whose_turn` between attacker and defender).
    RespondJsn {
        attacker: usize,
        defender: usize,
        whose_turn: usize,
        jsn_count: u8,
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
        orphan_shacks: Vec<u16>,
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
    ResumeMainTurn {
        active_player: usize,
        plays_left: u8,
        flips_left: u8,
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
    KeepTaxBank { bank_idx: u8 },
    KeepRepossessionProp { color: Color, prop_idx: u8 },
    AssignToPlayer { target: u8 },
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

#[derive(Clone, Debug)]
pub struct GameState {
    pub ruleset: Ruleset,
    pub catalog: Vec<CardDef>,
    pub num_players: usize,
    pub players: Vec<PlayerState>,
    pub draw_pile: Vec<u16>,
    pub discard_pile: Vec<u16>,
    pub active_player: usize,
    pub plays_left: u8,
    pub flips_left: u8,
    pub turn_number: u32,
    pub decision: PendingDecision,
    pub continuations: Vec<Continuation>,
    pub winner: Option<usize>,
    pub is_draw: bool,
    pub rng: Rng,
    pub telemetry: Telemetry,
}

impl GameState {
    pub fn new(ruleset: Ruleset, num_players: usize, seed: u64) -> Self {
        assert!((2..=MAX_PLAYERS).contains(&num_players));
        let catalog = build_catalog(ruleset);
        let mut draw_pile: Vec<u16> = (0..catalog.len() as u16).collect();
        let mut rng = Rng::from_seed(seed);
        rng.shuffle(&mut draw_pile);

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
            turn_number: 1,
            decision: PendingDecision::MainTurn,
            continuations: Vec::new(),
            winner: None,
            is_draw: false,
            rng,
            telemetry: Telemetry::new(),
        };
        // Player 0 draws 2 cards at start of Turn 1.
        state.draw_cards(0, 2);
        state
    }

    #[inline]
    pub fn is_terminal(&self) -> bool {
        self.winner.is_some() || self.is_draw
    }

    pub fn decision_player(&self) -> usize {
        match &self.decision {
            PendingDecision::MainTurn => self.active_player,
            PendingDecision::RespondJsn { whose_turn, .. } => *whose_turn,
            PendingDecision::PayDebt { payer, .. } => *payer,
            PendingDecision::ChooseMarketCrashPick { attacker, .. } => *attacker,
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
                orphan_shacks,
                ..
            } => {
                mark(*card_id, "AssignRepossessionCard.card")?;
                for &(_, id) in remaining {
                    mark(id, "AssignRepossessionCard.remaining")?;
                }
                for &id in orphan_shacks {
                    mark(id, "AssignRepossessionCard.shack")?;
                }
            }
            _ => {}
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
