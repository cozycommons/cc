//! Post-Game Blunder & Disagreement Analyzer (`md-arena analyze`).
//!
//! Plays duplicate-deal paired matches between champion bots (`ppo_v2`, `apex_v2`) and
//! baseline/human-like bots (`grandmaster`, `no_mercy_predator`), records every decision where
//! the two bots disagree, classifies each disagreement into a tactical motif, evaluates exact
//! paired counterfactual win-rate swings via twin-branch continuations, and extracts 5 concrete
//! annotated example positions explaining *how* the champions beat the baselines.

use crate::apex::{ApexBot, ApexProfile};
use crate::bots::{Bot, GenomeBot, MlpPolicyBot, StrategyGenome};
use crate::cards::{CardCategory, CardKind, Color, Ruleset};
use crate::rng::Rng;
use crate::search_pro::GrandmasterBot;
use crate::state::{Action, GameState, PendingDecision, PendingEffect};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const MAX_STEPS: u32 = 3000;
const Z95: f64 = 1.959_963_985;

// ---------------------------------------------------------------------------
// Tactical Motif Taxonomy
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Motif {
    JsnDecision,
    ToughLuckCall,
    DebtSettlementGift,
    BankVsPlayAction,
    EarlyEndTurn,
    TargetSelection,
    WildPlacement,
    PaymentChoice,
    Other,
}

impl Motif {
    pub const ALL: [Motif; 9] = [
        Motif::JsnDecision,
        Motif::ToughLuckCall,
        Motif::DebtSettlementGift,
        Motif::BankVsPlayAction,
        Motif::EarlyEndTurn,
        Motif::TargetSelection,
        Motif::WildPlacement,
        Motif::PaymentChoice,
        Motif::Other,
    ];

    pub const CORE_EIGHT: [Motif; 8] = [
        Motif::JsnDecision,
        Motif::ToughLuckCall,
        Motif::DebtSettlementGift,
        Motif::BankVsPlayAction,
        Motif::EarlyEndTurn,
        Motif::TargetSelection,
        Motif::WildPlacement,
        Motif::PaymentChoice,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Motif::JsnDecision => "jsn_decision",
            Motif::ToughLuckCall => "tough_luck_call",
            Motif::DebtSettlementGift => "debt_settlement_gift",
            Motif::BankVsPlayAction => "bank_vs_play_action",
            Motif::EarlyEndTurn => "early_end_turn",
            Motif::TargetSelection => "target_selection",
            Motif::WildPlacement => "wild_placement",
            Motif::PaymentChoice => "payment_choice",
            Motif::Other => "other",
        }
    }

    pub fn title(self) -> &'static str {
        match self {
            Motif::JsnDecision => "Just Say No (Hold vs Fire / Counter)",
            Motif::ToughLuckCall => "Tough Luck Category Call",
            Motif::DebtSettlementGift => "Debt Settlement Gift Choice",
            Motif::BankVsPlayAction => "Bank Card vs Play Action/Asset",
            Motif::EarlyEndTurn => "Early End Turn / Tempo Hold",
            Motif::TargetSelection => "Attack & Asset Target Selection",
            Motif::WildPlacement => "Wildcard Placement & Flipping",
            Motif::PaymentChoice => "Debt Payment & Asset Retention",
            Motif::Other => "Card Sequencing & Discard",
        }
    }
}

/// Resolves the card ID referenced by `hand_idx` (handling `DebtCardPlay` where the
/// gifted card is stored inside `PendingDecision::DebtCardPlay` rather than `hand`).
fn card_for_hand_slot(state: &GameState, player: usize, hand_idx: u8) -> Option<u16> {
    if let PendingDecision::DebtCardPlay { card_id, .. } = state.decision {
        return Some(card_id);
    }
    state.players[player].hand.get(hand_idx as usize).copied()
}

fn is_wild_property_play(state: &GameState, player: usize, action: Action) -> bool {
    match action {
        Action::FlipWild { .. } => true,
        Action::PlayProperty { hand_idx, .. } => card_for_hand_slot(state, player, hand_idx)
            .map(|id| {
                matches!(
                    state.catalog[id as usize].kind,
                    CardKind::DualWild(_, _) | CardKind::RainbowWild
                )
            })
            .unwrap_or(false),
        _ => false,
    }
}

fn is_targeted_or_attack_action(action: Action) -> bool {
    matches!(
        action,
        Action::PlayRent { .. }
            | Action::PlayDebtCollector { .. }
            | Action::PlayBirthday { .. }
            | Action::PlaySlyDeal { .. }
            | Action::PlayForcedDeal { .. }
            | Action::PlayDealBreaker { .. }
            | Action::PlayYoink { .. }
            | Action::PlayForcedDebt { .. }
            | Action::PlayHeist { .. }
            | Action::PlayUnfairTrade { .. }
            | Action::PlayTaxCollector { .. }
            | Action::PlayMarketCrash { .. }
            | Action::PlaySuperSlyDeal { .. }
            | Action::PlayRepossession { .. }
            | Action::PlayToughLuck { .. }
            | Action::PickMarketCrashProp { .. }
            | Action::PickHeistCard { .. }
            | Action::AssignToPlayer { .. }
            | Action::AssignWithoutShack { .. }
    )
}

fn is_bank_action_card(state: &GameState, player: usize, action: Action) -> bool {
    match action {
        Action::BankCard { hand_idx } => card_for_hand_slot(state, player, hand_idx)
            .map(|id| state.catalog[id as usize].kind.category() == CardCategory::Action)
            .unwrap_or(false),
        _ => false,
    }
}

/// Classifies a disagreement between two distinct legal actions `a` and `b` at `state`.
pub fn classify_disagreement(state: &GameState, a: Action, b: Action) -> Motif {
    let me = state.decision_player();

    // 1. Reaction stack: Just Say No vs Accept
    if matches!(state.decision, PendingDecision::RespondJsn { .. })
        || matches!(a, Action::PlayJsn { .. } | Action::AcceptEffect)
        || matches!(b, Action::PlayJsn { .. } | Action::AcceptEffect)
    {
        return Motif::JsnDecision;
    }

    // 2. Payment / asset-retention choices (PayDebt, TaxCollector keep, Repossession keep)
    if matches!(
        state.decision,
        PendingDecision::PayDebt { .. }
            | PendingDecision::ChooseTaxKeep { .. }
            | PendingDecision::ChooseRepossessionKeep { .. }
    ) || matches!(
        a,
        Action::PayBank { .. }
            | Action::PayProp { .. }
            | Action::PayBuilding { .. }
            | Action::KeepTaxBank { .. }
            | Action::KeepRepossessionProp { .. }
    ) || matches!(
        b,
        Action::PayBank { .. }
            | Action::PayProp { .. }
            | Action::PayBuilding { .. }
            | Action::KeepTaxBank { .. }
            | Action::KeepRepossessionProp { .. }
    ) {
        return Motif::PaymentChoice;
    }

    // 3. No Mercy debt-chip settlement gift choice
    if matches!(a, Action::SettleDebt { .. }) || matches!(b, Action::SettleDebt { .. }) {
        return Motif::DebtSettlementGift;
    }

    // 4. Early end turn (holding cards/plays vs spending them)
    if matches!(a, Action::EndTurn) || matches!(b, Action::EndTurn) {
        return Motif::EarlyEndTurn;
    }

    // 5. Tough Luck category call (both choose ToughLuck with different categories)
    if let (
        Action::PlayToughLuck {
            target: t1,
            category: c1,
            ..
        },
        Action::PlayToughLuck {
            target: t2,
            category: c2,
            ..
        },
    ) = (a, b)
    {
        if c1 != c2 {
            return Motif::ToughLuckCall;
        }
        if t1 != t2 {
            return Motif::TargetSelection;
        }
        return Motif::ToughLuckCall;
    }

    // 6. Bank vs Play Action (one banks a card while the other plays, OR one banks an
    //    action card while the other banks pure money)
    match (a, b) {
        (Action::BankCard { .. }, Action::BankCard { .. }) => {
            if is_bank_action_card(state, me, a) != is_bank_action_card(state, me, b) {
                return Motif::BankVsPlayAction;
            }
        }
        (Action::BankCard { .. }, _) | (_, Action::BankCard { .. }) => {
            return Motif::BankVsPlayAction;
        }
        _ => {}
    }

    // 7. Single-sided Tough Luck play vs another play
    if matches!(a, Action::PlayToughLuck { .. }) || matches!(b, Action::PlayToughLuck { .. }) {
        return Motif::ToughLuckCall;
    }

    // 8. Wildcard placement or flipping
    if is_wild_property_play(state, me, a) || is_wild_property_play(state, me, b) {
        return Motif::WildPlacement;
    }

    // 9. Target selection (both attack/pick/assign on different targets/colors/assets,
    //    or MarketCrash pick / 3P+ assignment)
    if matches!(
        state.decision,
        PendingDecision::ChooseMarketCrashPick { .. }
            | PendingDecision::ChooseHeistPick { .. }
            | PendingDecision::AssignTaxCard { .. }
            | PendingDecision::AssignRepossessionCard { .. }
    ) || (is_targeted_or_attack_action(a) && is_targeted_or_attack_action(b))
    {
        return Motif::TargetSelection;
    }

    Motif::Other
}

// ---------------------------------------------------------------------------
// Action & State Human-Readable Formatting
// ---------------------------------------------------------------------------

fn cat_name(c: CardCategory) -> &'static str {
    match c {
        CardCategory::Money => "Money",
        CardCategory::Property => "Property",
        CardCategory::Action => "Action",
    }
}

pub fn describe_action(state: &GameState, action: Action) -> String {
    let me = state.decision_player();
    let cat = &state.catalog;
    let card_str = |h: u8| -> (String, u8) {
        if let Some(id) = card_for_hand_slot(state, me, h) {
            let def = &cat[id as usize];
            let name = match def.kind {
                CardKind::DualWild(c1, c2) => format!("DualWild({}/{})", c1.name(), c2.name()),
                CardKind::DualRent(c1, c2) => format!("DualRent({}/{})", c1.name(), c2.name()),
                CardKind::DualDoubleRent(c1, c2) => {
                    format!("Dual2xRent({}/{})", c1.name(), c2.name())
                }
                k => k.short_name().to_string(),
            };
            (name, def.bank_value)
        } else {
            (format!("Card#{h}"), 0)
        }
    };

    match action {
        Action::EndTurn => format!("EndTurn ({} plays left)", state.plays_left),
        Action::BankCard { hand_idx } => {
            let (name, val) = card_str(hand_idx);
            format!("Bank {name} (+${val}M)")
        }
        Action::PlayProperty { hand_idx, color } => {
            let (name, _) = card_str(hand_idx);
            let cur = state.players[me].sets[color.idx()].len();
            format!(
                "Play {name} -> {} ({}/{})",
                color.name(),
                cur + 1,
                color.set_size()
            )
        }
        Action::FlipWild {
            from_color,
            to_color,
            ..
        } => format!("FlipWild {} -> {}", from_color.name(), to_color.name()),
        Action::PlayPassGo { hand_idx } => {
            let (name, _) = card_str(hand_idx);
            format!("Play {name}")
        }
        Action::PlayGoAgain { .. } => "Play GoAgain".to_string(),
        Action::PlayHouse { color, .. } => format!("Build House on {}", color.name()),
        Action::PlayHotel { color, .. } => format!("Build Hotel on {}", color.name()),
        Action::PlayShack { color, .. } => format!("Build Shack on {}", color.name()),
        Action::PlayRent {
            hand_idx,
            color,
            target,
            double_count,
        } => {
            let base = state.players[me].rent_for_color(color, state.ruleset, cat);
            let is_2x = card_for_hand_slot(state, me, hand_idx).is_some_and(|id| {
                matches!(
                    cat[id as usize].kind,
                    CardKind::DualDoubleRent(_, _) | CardKind::WildDoubleRent
                )
            });
            let mult = if is_2x { 2u16 } else { 1u16 << double_count.min(2) };
            let amt = base as u16 * mult;
            let tgt = match target {
                Some(t) => format!("P{t}"),
                None => "All".to_string(),
            };
            if mult > 1 {
                format!("{mult}x Rent {} (${amt}M -> {tgt})", color.name())
            } else {
                format!("Rent {} (${amt}M -> {tgt})", color.name())
            }
        }
        Action::PlayDebtCollector { target, .. } => format!("DebtCollector ($5M -> P{target})"),
        Action::PlayBirthday { .. } => "Birthday ($2M -> All)".to_string(),
        Action::PlaySlyDeal {
            target,
            color,
            card_idx,
            ..
        } => {
            let stolen = state.players[target as usize].sets[color.idx()]
                .get(card_idx as usize)
                .map(|&id| cat[id as usize].kind.short_name())
                .unwrap_or("Prop");
            format!("SlyDeal {stolen} ({}) from P{target}", color.name())
        }
        Action::PlayForcedDeal {
            my_color,
            target,
            target_color,
            ..
        } => format!(
            "ForcedDeal give {} for {} (P{target})",
            my_color.name(),
            target_color.name()
        ),
        Action::PlayDealBreaker { target, color, .. } => {
            format!("DealBreaker {} set from P{target}", color.name())
        }
        Action::PlayYoink { target, .. } => format!("Yoink! ($10M -> P{target})"),
        Action::PlayForcedDebt { target, .. } => format!("ForcedDebt -> P{target}"),
        Action::PlayHeist { .. } => "Heist (1 bank card vs All)".to_string(),
        Action::PlayUnfairTrade { target, .. } => format!(
            "UnfairTrade swap banks (${}M <-> P{target} ${}M)",
            state.players[me].bank_value(cat),
            state.players[target as usize].bank_value(cat)
        ),
        Action::PlayTaxCollector { target, .. } => format!("TaxCollector -> P{target}"),
        Action::PlayMarketCrash { .. } => "MarketCrash".to_string(),
        Action::PlaySuperSlyDeal { color, .. } => format!("SuperSlyDeal sweep {}", color.name()),
        Action::PlayRepossession { target, .. } => format!("Repossession -> P{target}"),
        Action::PlayToughLuck {
            target, category, ..
        } => format!("ToughLuck({}) -> P{target}", cat_name(category)),
        Action::SettleDebt { hand_idx, debt_idx } => {
            let (name, val) = card_str(hand_idx);
            let cred = state.players[me]
                .debt_owed_to
                .get(debt_idx as usize)
                .copied()
                .unwrap_or(1);
            format!("SettleDebt gift {name} (${val}M) to P{cred}")
        }
        Action::AcceptEffect => "AcceptEffect (Hold JSN)".to_string(),
        Action::PlayJsn { .. } => "Play JustSayNo!".to_string(),
        Action::PayBank { bank_idx } => {
            let (name, val) = state.players[me]
                .bank
                .get(bank_idx as usize)
                .map(|&id| {
                    let d = &cat[id as usize];
                    (d.kind.short_name(), d.bank_value)
                })
                .unwrap_or(("Bank", 0));
            format!("PayBank {name} (${val}M)")
        }
        Action::PayProp { color, prop_idx } => {
            let (name, val) = state.players[me].sets[color.idx()]
                .get(prop_idx as usize)
                .map(|&id| {
                    let d = &cat[id as usize];
                    (d.kind.short_name(), d.bank_value)
                })
                .unwrap_or(("Prop", 0));
            format!("PayProp {name} (${val}M from {})", color.name())
        }
        Action::PayBuilding { color, bld_idx } => {
            let (name, val) = state.players[me].buildings[color.idx()]
                .get(bld_idx as usize)
                .map(|&id| {
                    let d = &cat[id as usize];
                    (d.kind.short_name(), d.bank_value)
                })
                .unwrap_or(("Bld", 0));
            format!("PayBuilding {name} (${val}M from {})", color.name())
        }
        Action::PickMarketCrashProp { color, prop_idx } => {
            let victim = match state.decision {
                PendingDecision::ChooseMarketCrashPick { victim, .. } => victim,
                _ => (me + 1) % state.num_players,
            };
            let name = state.players[victim].sets[color.idx()]
                .get(prop_idx as usize)
                .map(|&id| cat[id as usize].kind.short_name())
                .unwrap_or("Prop");
            format!("PickMarketCrash {name} ({})", color.name())
        }
        Action::KeepTaxBank { bank_idx } => {
            let (name, val) = state.players[me]
                .bank
                .get(bank_idx as usize)
                .map(|&id| {
                    let d = &cat[id as usize];
                    (d.kind.short_name(), d.bank_value)
                })
                .unwrap_or(("Bank", 0));
            format!("KeepTaxBank {name} (${val}M)")
        }
        Action::KeepRepossessionProp { color, prop_idx } => {
            let name = state.players[me].sets[color.idx()]
                .get(prop_idx as usize)
                .map(|&id| cat[id as usize].kind.short_name())
                .unwrap_or("Prop");
            format!("KeepRepossession {name} ({})", color.name())
        }
        Action::AssignToPlayer { target } => format!("AssignToPlayer P{target}"),
        Action::AssignWithoutShack { target } => format!("AssignToPlayer P{target} (keep Shack back)"),
        Action::PickHeistCard { bank_idx } => {
            let PendingDecision::ChooseHeistPick { victim, .. } = state.decision else {
                return "PickHeistCard".into();
            };
            let def = &cat[state.players[victim].bank[bank_idx as usize] as usize];
            format!("PickHeistCard {} (${}M)", def.kind.short_name(), def.bank_value)
        }
        Action::DiscardCard { hand_idx } => {
            let (name, _) = card_str(hand_idx);
            format!("Discard {name}")
        }
    }
}

fn short_action_tag(state: &GameState, action: Action) -> String {
    let me = state.decision_player();
    match action {
        Action::EndTurn => "EndTurn".into(),
        Action::BankCard { hand_idx } => {
            let is_act = card_for_hand_slot(state, me, hand_idx)
                .map(|id| state.catalog[id as usize].kind.category() == CardCategory::Action)
                .unwrap_or(false);
            if is_act {
                "Bank(Action)".into()
            } else {
                "Bank(Money)".into()
            }
        }
        Action::PlayProperty { hand_idx, .. } => {
            if is_wild_property_play(state, me, action) {
                "PlayWild".into()
            } else {
                let _ = hand_idx;
                "PlayProp".into()
            }
        }
        Action::FlipWild { .. } => "FlipWild".into(),
        Action::PlayPassGo { .. } => "PassGo".into(),
        Action::PlayGoAgain { .. } => "GoAgain".into(),
        Action::PlayHouse { .. } => "House".into(),
        Action::PlayHotel { .. } => "Hotel".into(),
        Action::PlayShack { .. } => "Shack".into(),
        Action::PlayRent { double_count, .. } => {
            if double_count > 0 {
                "DoubleRent".into()
            } else {
                "Rent".into()
            }
        }
        Action::PlayDebtCollector { .. } => "DebtCollector".into(),
        Action::PlayBirthday { .. } => "Birthday".into(),
        Action::PlaySlyDeal { .. } => "SlyDeal".into(),
        Action::PlayForcedDeal { .. } => "ForcedDeal".into(),
        Action::PlayDealBreaker { .. } => "DealBreaker".into(),
        Action::PlayYoink { .. } => "Yoink!".into(),
        Action::PlayForcedDebt { .. } => "ForcedDebt".into(),
        Action::PlayHeist { .. } => "Heist".into(),
        Action::PlayUnfairTrade { .. } => "UnfairTrade".into(),
        Action::PlayTaxCollector { .. } => "TaxCollector".into(),
        Action::PlayMarketCrash { .. } => "MarketCrash".into(),
        Action::PlaySuperSlyDeal { .. } => "SuperSlyDeal".into(),
        Action::PlayRepossession { .. } => "Repossession".into(),
        Action::PlayToughLuck { category, .. } => format!("ToughLuck({})", cat_name(category)),
        Action::SettleDebt { hand_idx, .. } => {
            let kind = card_for_hand_slot(state, me, hand_idx)
                .map(|id| state.catalog[id as usize].kind.category())
                .unwrap_or(CardCategory::Money);
            format!("Gift({})", cat_name(kind))
        }
        Action::AcceptEffect => "HoldJSN".into(),
        Action::PlayJsn { .. } => "PlayJSN".into(),
        Action::PayBank { .. } => "PayBank".into(),
        Action::PayProp { .. } => "PayProp".into(),
        Action::PayBuilding { .. } => "PayBld".into(),
        Action::PickMarketCrashProp { .. } => "PickCrashProp".into(),
        Action::KeepTaxBank { .. } => "KeepTaxBank".into(),
        Action::KeepRepossessionProp { .. } => "KeepRepoProp".into(),
        Action::AssignToPlayer { .. } => "AssignPlayer".into(),
        Action::AssignWithoutShack { .. } => "AssignNoShack".into(),
        Action::PickHeistCard { .. } => "PickHeist".into(),
        Action::DiscardCard { .. } => "Discard".into(),
    }
}

fn describe_effect(effect: &PendingEffect) -> String {
    match effect {
        PendingEffect::ChargeRent { amount } => format!("Rent ${amount}M"),
        PendingEffect::DebtCollector { amount } => format!("DebtCollector ${amount}M"),
        PendingEffect::Birthday { amount } => format!("Birthday ${amount}M"),
        PendingEffect::SlyDeal { color, .. } => format!("SlyDeal({})", color.name()),
        PendingEffect::ForcedDeal { target_color, .. } => {
            format!("ForcedDeal({})", target_color.name())
        }
        PendingEffect::DealBreaker { color } => format!("DealBreaker({})", color.name()),
        PendingEffect::Yoink { amount } => format!("Yoink! ${amount}M"),
        PendingEffect::ForcedDebt => "ForcedDebt".into(),
        PendingEffect::Heist => "Heist".into(),
        PendingEffect::UnfairTrade => "UnfairTrade".into(),
        PendingEffect::TaxCollector => "TaxCollector".into(),
        PendingEffect::MarketCrash => "MarketCrash".into(),
        PendingEffect::SuperSlyDeal { color } => format!("SuperSlyDeal({})", color.name()),
        PendingEffect::Repossession => "Repossession".into(),
        PendingEffect::ToughLuck { category } => format!("ToughLuck({})", cat_name(*category)),
    }
}

fn describe_decision_phase(state: &GameState) -> String {
    match &state.decision {
        PendingDecision::MainTurn => {
            let me = state.active_player;
            if !state.players[me].debt_owed_to.is_empty() {
                format!(
                    "MainTurn (Must Settle {} Debt Chip(s))",
                    state.players[me].debt_owed_to.len()
                )
            } else {
                format!("MainTurn ({} plays left)", state.plays_left)
            }
        }
        PendingDecision::RespondJsn {
            jsn_count, effect, ..
        } => {
            let stack = if *jsn_count == 0 {
                "Defend"
            } else if jsn_count % 2 == 1 {
                "Counter-JSN"
            } else {
                "Re-Defend JSN"
            };
            format!("RespondJsn [{stack}] vs {}", describe_effect(effect))
        }
        PendingDecision::PayDebt { amount, paid, .. } => {
            let rem = amount.saturating_sub(*paid);
            format!("PayDebt (${rem}M remaining of ${amount}M)")
        }
        PendingDecision::ChooseMarketCrashPick { .. } => "ChooseMarketCrashPick".into(),
        PendingDecision::ChooseHeistPick { .. } => "ChooseHeistPick".into(),
        PendingDecision::ChooseTaxKeep { .. } => "ChooseTaxKeep".into(),
        PendingDecision::AssignTaxCard { .. } => "AssignTaxCard".into(),
        PendingDecision::ChooseRepossessionKeep { .. } => "ChooseRepossessionKeep".into(),
        PendingDecision::AssignRepossessionCard { .. } => "AssignRepossessionCard".into(),
        PendingDecision::DebtCardPlay { card_id, .. } => format!(
            "DebtCardPlay ({})",
            state.catalog[*card_id as usize].kind.short_name()
        ),
        PendingDecision::Discard { .. } => "Discard (>7 cards)".into(),
    }
}

fn summarize_sets(state: &GameState, player: usize) -> Vec<String> {
    let ps = &state.players[player];
    let cat = &state.catalog;
    let mut out = Vec::new();
    for c in Color::ALL {
        let cnt = ps.sets[c.idx()].len();
        if cnt == 0 {
            continue;
        }
        let sz = c.set_size();
        let complete = ps.is_complete_set(c, cat);
        let blds = ps.buildings[c.idx()].len();
        let mut s = format!("{} {cnt}/{sz}", c.name());
        if complete {
            s.push_str(" [COMPLETE]");
        }
        if blds > 0 {
            s.push_str(&format!(" +{blds}bld"));
        }
        out.push(s);
    }
    out
}

fn summarize_hand(state: &GameState, player: usize) -> Vec<String> {
    state.players[player]
        .hand
        .iter()
        .map(|&id| state.catalog[id as usize].kind.short_name().to_string())
        .collect()
}

fn generate_annotation(
    state: &GameState,
    motif: Motif,
    champ_bot: &str,
    base_bot: &str,
    champ_act: Action,
    base_act: Action,
    champ_wp: f64,
    base_wp: f64,
) -> String {
    let me = state.decision_player();
    let opp = (me + 1) % state.num_players;
    let cat = &state.catalog;
    let my_sets = state.players[me].complete_sets_count(cat);
    let opp_sets = state.players[opp].complete_sets_count(cat);
    let my_bank = state.players[me].bank_value(cat);
    let opp_bank = state.players[opp].bank_value(cat);
    let swing_pp = (champ_wp - base_wp) * 100.0;
    let champ_desc = describe_action(state, champ_act);
    let base_desc = describe_action(state, base_act);

    match motif {
        Motif::JsnDecision => {
            let eff = match &state.decision {
                PendingDecision::RespondJsn { effect, .. } => describe_effect(effect),
                _ => "effect".into(),
            };
            match (champ_act, base_act) {
                (Action::AcceptEffect, Action::PlayJsn { .. }) => format!(
                    "{champ_bot} holds Just Say No against {eff} (sets {my_sets}-{opp_sets}, bank ${my_bank}M) instead of burning it like {base_bot}, preserving JSN for a game-deciding threat ({swing_pp:+.1}pp win-rate swing)."
                ),
                (Action::PlayJsn { .. }, Action::AcceptEffect) => format!(
                    "{champ_bot} fires Just Say No to stop {eff} (sets {my_sets}-{opp_sets}, bank ${my_bank}M) where {base_bot} concedes it, preventing a major tempo/board collapse ({swing_pp:+.1}pp win-rate swing)."
                ),
                _ => format!(
                    "{champ_bot} picks {champ_desc} over {base_bot}'s {base_desc} on the JSN stack ({swing_pp:+.1}pp swing)."
                ),
            }
        }
        Motif::ToughLuckCall => format!(
            "{champ_bot} chooses {champ_desc} vs {base_bot}'s {base_desc} (opp hand={}, sets {my_sets}-{opp_sets}, bank ${my_bank}M vs ${opp_bank}M), extracting stronger hand disruption ({swing_pp:+.1}pp swing).",
            state.players[opp].hand.len()
        ),
        Motif::DebtSettlementGift => format!(
            "Under debt-chip pressure ({} owed), {champ_bot} plays {champ_desc} instead of {base_bot}'s {base_desc}, minimizing the free-play value handed to P{opp} ({swing_pp:+.1}pp swing).",
            state.players[me].debt_owed_to.len()
        ),
        Motif::BankVsPlayAction => {
            if matches!(champ_act, Action::BankCard { .. }) {
                format!(
                    "{champ_bot} banks ({champ_desc}) at ${my_bank}M bank rather than {base_bot}'s {base_desc}, reinforcing cash cushion/efficiency over a lower-EV play ({swing_pp:+.1}pp swing)."
                )
            } else {
                format!(
                    "{champ_bot} deploys {champ_desc} instead of banking like {base_bot} ({base_desc}) at ${my_bank}M bank, keeping bank lean and pressing board/tempo advantage ({swing_pp:+.1}pp swing)."
                )
            }
        }
        Motif::EarlyEndTurn => {
            if matches!(champ_act, Action::EndTurn) {
                format!(
                    "{champ_bot} ends turn early with {} play(s) left (sets {my_sets}-{opp_sets}, bank ${my_bank}M) instead of {base_bot}'s {base_desc}, avoiding over-exposure or keeping combo cards concealed ({swing_pp:+.1}pp swing).",
                    state.plays_left
                )
            } else {
                format!(
                    "{champ_bot} presses tempo with {champ_desc} instead of ending early like {base_bot}, capitalizing on open plays (sets {my_sets}-{opp_sets}, {swing_pp:+.1}pp swing)."
                )
            }
        }
        Motif::WildPlacement => format!(
            "{champ_bot} chooses {champ_desc} over {base_bot}'s {base_desc} (sets {my_sets}-{opp_sets}), optimizing set completion geometry and wild flexibility ({swing_pp:+.1}pp swing)."
        ),
        Motif::TargetSelection => format!(
            "{champ_bot} targets {champ_desc} over {base_bot}'s {base_desc} (sets {my_sets}-{opp_sets}, banks ${my_bank}M vs ${opp_bank}M), hitting the higher-leverage asset ({swing_pp:+.1}pp swing)."
        ),
        Motif::PaymentChoice => format!(
            "{champ_bot} settles via {champ_desc} instead of {base_bot}'s {base_desc} (sets {my_sets}-{opp_sets}, bank ${my_bank}M), preserving higher-equity table assets ({swing_pp:+.1}pp swing)."
        ),
        Motif::Other => format!(
            "{champ_bot} prefers {champ_desc} over {base_bot}'s {base_desc} (Turn {}, sets {my_sets}-{opp_sets}, {swing_pp:+.1}pp swing).",
            state.turn_number
        ),
    }
}

// ---------------------------------------------------------------------------
// Data Structures for Analysis & Reports
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct AnalyzerConfig {
    pub ruleset: Ruleset,
    pub num_players: usize,
    pub games_per_matchup: usize,
    pub base_seed: u64,
    pub threads: usize,
    pub apex_sims: usize,
    pub counterfactual_rollouts: usize,
    pub verify_example_rollouts: usize,
    pub checkpoints_dir: Option<PathBuf>,
}

impl AnalyzerConfig {
    pub fn new(ruleset: Ruleset, games_per_matchup: usize) -> Self {
        Self {
            ruleset,
            num_players: 2,
            games_per_matchup: games_per_matchup.max(2),
            base_seed: 20261225,
            threads: 2,
            apex_sims: 16,
            counterfactual_rollouts: 4,
            verify_example_rollouts: 12,
            checkpoints_dir: None,
        }
    }
}

#[derive(Clone, Debug, Default)]
struct MotifAccum {
    count: u32,
    sum_champ_wr: f64,
    sum_base_wr: f64,
    sum_swing: f64,
    sum_swing_sq: f64,
    champ_better: u32,
    base_better: u32,
    ties: u32,
    followed_champ_games: u32,
    followed_champ_wins: f64,
    followed_base_games: u32,
    followed_base_wins: f64,
    pattern_counts: BTreeMap<String, u32>,
}

impl MotifAccum {
    fn record(
        &mut self,
        champ_wr: f64,
        base_wr: f64,
        actual_followed_champ: bool,
        actual_seat_score: f64,
        pattern: String,
    ) {
        let swing = champ_wr - base_wr;
        self.count += 1;
        self.sum_champ_wr += champ_wr;
        self.sum_base_wr += base_wr;
        self.sum_swing += swing;
        self.sum_swing_sq += swing * swing;
        if swing > 1e-9 {
            self.champ_better += 1;
        } else if swing < -1e-9 {
            self.base_better += 1;
        } else {
            self.ties += 1;
        }
        if actual_followed_champ {
            self.followed_champ_games += 1;
            self.followed_champ_wins += actual_seat_score;
        } else {
            self.followed_base_games += 1;
            self.followed_base_wins += actual_seat_score;
        }
        *self.pattern_counts.entry(pattern).or_insert(0) += 1;
    }

    fn merge(&mut self, other: &MotifAccum) {
        self.count += other.count;
        self.sum_champ_wr += other.sum_champ_wr;
        self.sum_base_wr += other.sum_base_wr;
        self.sum_swing += other.sum_swing;
        self.sum_swing_sq += other.sum_swing_sq;
        self.champ_better += other.champ_better;
        self.base_better += other.base_better;
        self.ties += other.ties;
        self.followed_champ_games += other.followed_champ_games;
        self.followed_champ_wins += other.followed_champ_wins;
        self.followed_base_games += other.followed_base_games;
        self.followed_base_wins += other.followed_base_wins;
        for (k, &v) in &other.pattern_counts {
            *self.pattern_counts.entry(k.clone()).or_insert(0) += v;
        }
    }

    fn finalize(&self, motif: Motif, total_disagreements: u32) -> MotifStats {
        let n = self.count as f64;
        let (champ_branch_wr, base_branch_wr, mean_swing, ci_lo, ci_hi) = if self.count > 0 {
            let cw = self.sum_champ_wr / n;
            let bw = self.sum_base_wr / n;
            let m = self.sum_swing / n;
            let var = if self.count > 1 {
                ((self.sum_swing_sq - n * m * m) / (n - 1.0)).max(0.0)
            } else {
                0.0
            };
            let se = (var / n).sqrt();
            (cw, bw, m, m - Z95 * se, m + Z95 * se)
        } else {
            (0.0, 0.0, 0.0, 0.0, 0.0)
        };
        let game_wr_champ = if self.followed_champ_games > 0 {
            self.followed_champ_wins / self.followed_champ_games as f64
        } else {
            0.0
        };
        let game_wr_base = if self.followed_base_games > 0 {
            self.followed_base_wins / self.followed_base_games as f64
        } else {
            0.0
        };
        let game_wr_swing = if self.followed_champ_games > 0 && self.followed_base_games > 0 {
            game_wr_champ - game_wr_base
        } else {
            0.0
        };
        let top_pattern = self
            .pattern_counts
            .iter()
            .max_by_key(|(_, &c)| c)
            .map(|(k, &c)| format!("{k} ({c}x)"))
            .unwrap_or_else(|| "none".to_string());

        MotifStats {
            motif,
            count: self.count,
            share_of_disagreements: if total_disagreements > 0 {
                self.count as f64 / total_disagreements as f64
            } else {
                0.0
            },
            champ_branch_win_rate: champ_branch_wr,
            base_branch_win_rate: base_branch_wr,
            win_rate_swing: mean_swing,
            win_rate_swing_ci95: (ci_lo, ci_hi),
            champ_better: self.champ_better,
            base_better: self.base_better,
            ties: self.ties,
            followed_champ_games: self.followed_champ_games,
            game_wr_followed_champ: game_wr_champ,
            followed_base_games: self.followed_base_games,
            game_wr_followed_base: game_wr_base,
            game_wr_swing,
            top_pattern,
        }
    }
}

#[derive(Clone, Debug)]
pub struct MotifStats {
    pub motif: Motif,
    pub count: u32,
    pub share_of_disagreements: f64,
    pub champ_branch_win_rate: f64,
    pub base_branch_win_rate: f64,
    pub win_rate_swing: f64,
    pub win_rate_swing_ci95: (f64, f64),
    pub champ_better: u32,
    pub base_better: u32,
    pub ties: u32,
    pub followed_champ_games: u32,
    pub game_wr_followed_champ: f64,
    pub followed_base_games: u32,
    pub game_wr_followed_base: f64,
    pub game_wr_swing: f64,
    pub top_pattern: String,
}

#[derive(Clone, Debug)]
pub struct MatchupSummary {
    pub champ_bot: String,
    pub base_bot: String,
    pub games: u32,
    pub wins_champ: u32,
    pub wins_base: u32,
    pub draws: u32,
    pub champ_win_rate: f64,
    pub total_decisions: u32,
    pub disagreements: u32,
    pub disagreement_rate: f64,
    pub motifs: Vec<MotifStats>,
}

#[derive(Clone, Debug)]
struct CandidatePosition {
    motif: Motif,
    vs_grandmaster: bool,
    champ_bot: String,
    base_bot: String,
    seed: u64,
    state: GameState,
    champ_action: Action,
    base_action: Action,
    actual_followed_champ: bool,
    actual_seat_won: bool,
    initial_champ_wp: f64,
    initial_base_wp: f64,
    initial_swing: f64,
}

#[derive(Clone, Debug)]
pub struct AnnotatedExample {
    pub rank: usize,
    pub motif: Motif,
    pub matchup: String,
    pub seed: u64,
    pub turn: u32,
    pub plays_left: u8,
    pub decision_phase: String,
    pub player_seat: usize,
    pub champ_bot: String,
    pub base_bot: String,
    pub champ_action: String,
    pub base_action: String,
    pub champ_win_prob: f64,
    pub base_win_prob: f64,
    pub win_rate_swing: f64,
    pub actual_followed: String,
    pub actual_seat_won: bool,
    pub my_hand: Vec<String>,
    pub my_sets: Vec<String>,
    pub my_bank: u32,
    pub my_debt_owed: usize,
    pub opp_sets: Vec<String>,
    pub opp_bank: u32,
    pub opp_hand_size: usize,
    pub opp_debt_owed: usize,
    pub annotation: String,
}

#[derive(Clone, Debug)]
pub struct AnalysisReport {
    pub ruleset: Ruleset,
    pub num_players: usize,
    pub games_per_matchup: usize,
    pub base_seed: u64,
    pub counterfactual_rollouts: usize,
    pub loaded_artifacts: Vec<String>,
    pub matchups: Vec<MatchupSummary>,
    pub motifs_vs_grandmaster: Vec<MotifStats>,
    pub motifs_all: Vec<MotifStats>,
    pub examples: Vec<AnnotatedExample>,
}

// ---------------------------------------------------------------------------
// Counterfactual Twin-Branch Evaluation
// ---------------------------------------------------------------------------

fn playout_to_end(mut state: GameState, eval_bot: &dyn Bot, seed: u64) -> Option<usize> {
    let mut rngs: Vec<Rng> = (0..state.num_players)
        .map(|i| Rng::from_seed(seed ^ ((i as u64 + 1).wrapping_mul(0x9E37_79B9_7F4A_7C15))))
        .collect();
    let mut steps = 0u32;
    while !state.is_terminal() && steps < MAX_STEPS {
        steps += 1;
        let p = state.decision_player();
        let legal = state.legal_actions();
        if legal.is_empty() {
            state.is_draw = true;
            break;
        }
        let act = eval_bot.choose_action(&state, &legal, &mut rngs[p]);
        state.step(act);
    }
    state.winner
}

/// Evaluates `champ_action` vs `base_action` from the exact same `state` using `rollouts`
/// paired common-random-number continuations. Even rollouts use `eval_bots[0]` symmetrically
/// on all seats and odd rollouts use `eval_bots[1]` symmetrically on all seats to avoid
/// continuation-policy bias. Rollout 0 preserves the exact draw pile; rollouts >= 1 shuffle
/// the remaining draw pile identically for both branches.
fn evaluate_counterfactual_pair(
    state: &GameState,
    champ_action: Action,
    base_action: Action,
    eval_bots: &[Arc<dyn Bot>],
    rollouts: usize,
    seed: u64,
) -> (f64, f64) {
    let me = state.decision_player();
    let n = rollouts.max(1);
    let mut champ_sum = 0.0;
    let mut base_sum = 0.0;

    for r in 0..n {
        let r_seed = seed
            .wrapping_add((r as u64).wrapping_mul(0x517C_C1B7_2722_0A95))
            ^ 0xA5A5_5A5A_1234_5678;
        let mut world = state.clone();
        if r > 0 && world.draw_pile.len() > 1 {
            let mut shuf_rng = Rng::from_seed(r_seed ^ 0xDEAD_BEEF_CAFE_BABE);
            shuf_rng.shuffle(&mut world.draw_pile);
        }
        world.rng = Rng::from_seed(r_seed ^ 0x1357_9BDF_2468_ACE0);

        let mut branch_a = world.clone();
        branch_a.step(champ_action);
        let mut branch_b = world;
        branch_b.step(base_action);

        let bot = eval_bots[r % eval_bots.len()].as_ref();
        let wa = playout_to_end(branch_a, bot, r_seed);
        let wb = playout_to_end(branch_b, bot, r_seed);

        champ_sum += match wa {
            Some(w) if w == me => 1.0,
            Some(_) => 0.0,
            None => 0.5,
        };
        base_sum += match wb {
            Some(w) if w == me => 1.0,
            Some(_) => 0.0,
            None => 0.5,
        };
    }

    (champ_sum / n as f64, base_sum / n as f64)
}

// ---------------------------------------------------------------------------
// Single Game & Paired Match Runner
// ---------------------------------------------------------------------------

struct GameDisagreementLog {
    winner: Option<usize>,
    total_decisions: u32,
    disagreements: u32,
    motifs: BTreeMap<Motif, MotifAccum>,
    candidates: Vec<CandidatePosition>,
}

#[allow(clippy::too_many_arguments)]
fn play_analyzed_game(
    ruleset: Ruleset,
    num_players: usize,
    champ_bot: &dyn Bot,
    base_bot: &dyn Bot,
    champ_seat: usize,
    vs_grandmaster: bool,
    eval_bots: &[Arc<dyn Bot>],
    counterfactual_rollouts: usize,
    seed: u64,
) -> GameDisagreementLog {
    let mut state = GameState::new(ruleset, num_players, seed);
    let mut bot_rngs: Vec<Rng> = (0..num_players)
        .map(|i| Rng::from_seed(seed ^ ((i as u64 + 1).wrapping_mul(0x9E37_79B9_7F4A_7C15))))
        .collect();

    struct PendingRecord {
        motif: Motif,
        seat: usize,
        state: GameState,
        champ_action: Action,
        base_action: Action,
        actual_followed_champ: bool,
        champ_wp: f64,
        base_wp: f64,
        pattern: String,
    }

    let mut records: Vec<PendingRecord> = Vec::new();
    let mut total_decisions = 0u32;
    let mut steps = 0u32;

    while !state.is_terminal() && steps < MAX_STEPS {
        steps += 1;
        let p = state.decision_player();
        let legal = state.legal_actions();
        if legal.is_empty() {
            state.is_draw = true;
            break;
        }

        let is_champ_turn = p == champ_seat;
        if legal.len() == 1 {
            state.step(legal[0]);
            continue;
        }

        total_decisions += 1;
        let shadow_seed = seed
            ^ ((steps as u64).wrapping_mul(0xD1B5_4A32_D192_ED03))
            ^ ((p as u64 + 1).wrapping_mul(0x94D0_49BB_1331_11EB));
        let mut shadow_rng = Rng::from_seed(shadow_seed);

        let (actual_act, champ_act, base_act) = if is_champ_turn {
            let ca = champ_bot.choose_action(&state, &legal, &mut bot_rngs[p]);
            let ba = base_bot.choose_action(&state, &legal, &mut shadow_rng);
            (ca, ca, ba)
        } else {
            let ba = base_bot.choose_action(&state, &legal, &mut bot_rngs[p]);
            let ca = champ_bot.choose_action(&state, &legal, &mut shadow_rng);
            (ba, ca, ba)
        };

        if champ_act != base_act {
            let motif = classify_disagreement(&state, champ_act, base_act);
            let (champ_wp, base_wp) = evaluate_counterfactual_pair(
                &state,
                champ_act,
                base_act,
                eval_bots,
                counterfactual_rollouts,
                shadow_seed,
            );
            let pattern = format!(
                "{} vs {}",
                short_action_tag(&state, champ_act),
                short_action_tag(&state, base_act)
            );
            records.push(PendingRecord {
                motif,
                seat: p,
                state: state.clone(),
                champ_action: champ_act,
                base_action: base_act,
                actual_followed_champ: is_champ_turn,
                champ_wp,
                base_wp,
                pattern,
            });
        }

        state.step(actual_act);
    }

    let mut motifs: BTreeMap<Motif, MotifAccum> = BTreeMap::new();
    let mut candidates: Vec<CandidatePosition> = Vec::new();
    let disagreements = records.len() as u32;

    for rec in records {
        let actual_score = match state.winner {
            Some(w) if w == rec.seat => 1.0,
            Some(_) => 0.0,
            None => 0.5,
        };
        let actual_won = state.winner == Some(rec.seat);
        motifs.entry(rec.motif).or_default().record(
            rec.champ_wp,
            rec.base_wp,
            rec.actual_followed_champ,
            actual_score,
            rec.pattern,
        );

        let swing = rec.champ_wp - rec.base_wp;
        if swing > 0.05 || candidates.len() < 6 {
            candidates.push(CandidatePosition {
                motif: rec.motif,
                vs_grandmaster,
                champ_bot: champ_bot.name().to_string(),
                base_bot: base_bot.name().to_string(),
                seed,
                state: rec.state,
                champ_action: rec.champ_action,
                base_action: rec.base_action,
                actual_followed_champ: rec.actual_followed_champ,
                actual_seat_won: actual_won,
                initial_champ_wp: rec.champ_wp,
                initial_base_wp: rec.base_wp,
                initial_swing: swing,
            });
        }
    }

    // Keep only top candidates per game to keep memory small
    candidates.sort_by(|a, b| {
        b.initial_swing
            .partial_cmp(&a.initial_swing)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.state.turn_number.cmp(&b.state.turn_number))
    });
    candidates.truncate(6);

    GameDisagreementLog {
        winner: state.winner,
        total_decisions,
        disagreements,
        motifs,
        candidates,
    }
}

#[allow(clippy::too_many_arguments)]
fn run_matchup_analysis(
    ruleset: Ruleset,
    num_players: usize,
    champ_bot: Arc<dyn Bot>,
    base_bot: Arc<dyn Bot>,
    vs_grandmaster: bool,
    eval_bots: &[Arc<dyn Bot>],
    games: usize,
    counterfactual_rollouts: usize,
    threads: usize,
    base_seed: u64,
) -> (MatchupSummary, BTreeMap<Motif, MotifAccum>, Vec<CandidatePosition>) {
    let pairs = (games + 1) / 2;
    let total_games = pairs * 2;
    let worker_count = threads.max(1).min(pairs.max(1));
    let chunk = (pairs + worker_count - 1) / worker_count;

    let per_pair: Vec<(usize, GameDisagreementLog, GameDisagreementLog)> = std::thread::scope(|s| {
        let mut handles = Vec::new();
        for t in 0..worker_count {
            let start = t * chunk;
            let end = ((t + 1) * chunk).min(pairs);
            if start >= end {
                continue;
            }
            let cb = Arc::clone(&champ_bot);
            let bb = Arc::clone(&base_bot);
            let eb: Vec<Arc<dyn Bot>> = eval_bots.to_vec();
            handles.push(s.spawn(move || {
                let mut local = Vec::with_capacity(end - start);
                for pair_idx in start..end {
                    let deal_seed = base_seed.wrapping_add((pair_idx as u64).wrapping_mul(104729));
                    let g0 = play_analyzed_game(
                        ruleset,
                        num_players,
                        cb.as_ref(),
                        bb.as_ref(),
                        0,
                        vs_grandmaster,
                        &eb,
                        counterfactual_rollouts,
                        deal_seed,
                    );
                    let g1 = play_analyzed_game(
                        ruleset,
                        num_players,
                        cb.as_ref(),
                        bb.as_ref(),
                        1,
                        vs_grandmaster,
                        &eb,
                        counterfactual_rollouts,
                        deal_seed,
                    );
                    local.push((pair_idx, g0, g1));
                }
                local
            }));
        }
        let mut all = Vec::with_capacity(pairs);
        for h in handles {
            all.extend(h.join().unwrap());
        }
        all.sort_by_key(|(idx, _, _)| *idx);
        all
    });

    let mut wins_champ = 0u32;
    let mut wins_base = 0u32;
    let mut draws = 0u32;
    let mut total_decisions = 0u32;
    let mut disagreements = 0u32;
    let mut merged_motifs: BTreeMap<Motif, MotifAccum> = BTreeMap::new();
    let mut candidates: Vec<CandidatePosition> = Vec::new();

    for (_, g0, g1) in per_pair {
        // g0: champ at seat 0
        match g0.winner {
            Some(0) => wins_champ += 1,
            Some(_) => wins_base += 1,
            None => draws += 1,
        }
        // g1: champ at seat 1
        match g1.winner {
            Some(1) => wins_champ += 1,
            Some(_) => wins_base += 1,
            None => draws += 1,
        }
        for g in [g0, g1] {
            total_decisions += g.total_decisions;
            disagreements += g.disagreements;
            for (m, acc) in &g.motifs {
                merged_motifs.entry(*m).or_default().merge(acc);
            }
            candidates.extend(g.candidates);
        }
    }

    let motif_stats = build_motif_stats(&merged_motifs, disagreements);
    let summary = MatchupSummary {
        champ_bot: champ_bot.name().to_string(),
        base_bot: base_bot.name().to_string(),
        games: total_games as u32,
        wins_champ,
        wins_base,
        draws,
        champ_win_rate: (wins_champ as f64 + 0.5 * draws as f64) / total_games.max(1) as f64,
        total_decisions,
        disagreements,
        disagreement_rate: if total_decisions > 0 {
            disagreements as f64 / total_decisions as f64
        } else {
            0.0
        },
        motifs: motif_stats,
    };

    (summary, merged_motifs, candidates)
}

fn build_motif_stats(map: &BTreeMap<Motif, MotifAccum>, total_disagreements: u32) -> Vec<MotifStats> {
    Motif::ALL
        .iter()
        .map(|&m| {
            map.get(&m)
                .cloned()
                .unwrap_or_default()
                .finalize(m, total_disagreements)
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Checkpoint Discovery & Full Analysis Orchestration
// ---------------------------------------------------------------------------

fn find_checkpoints_dir(explicit: Option<&Path>) -> Option<PathBuf> {
    if let Some(p) = explicit {
        if p.is_dir() {
            return Some(p.to_path_buf());
        }
    }
    let candidates = [
        PathBuf::from("checkpoints"),
        PathBuf::from("projects/monopoly-deal/checkpoints"),
        Path::new(env!("CARGO_MANIFEST_DIR")).join("checkpoints"),
    ];
    candidates.into_iter().find(|p| p.is_dir())
}

fn build_default_bots(
    cfg: &AnalyzerConfig,
) -> (
    Vec<(Arc<dyn Bot>, Arc<dyn Bot>, bool)>,
    Vec<Arc<dyn Bot>>,
    Vec<String>,
) {
    let ckpt_dir = find_checkpoints_dir(cfg.checkpoints_dir.as_deref());
    let mut loaded = Vec::new();
    let tag = cfg.ruleset.name();

    // Load ppo_v2 checkpoint (fallback to ppo v1, then GenomeBot if absent)
    let ppo_bot: Arc<dyn Bot> = {
        let mut found: Option<MlpPolicyBot> = None;
        if let Some(dir) = &ckpt_dir {
            for fname in [
                format!("ppo_v2_{tag}_2p_best.mdn1"),
                format!("ppo_{tag}_2p_best.mdn1"),
            ] {
                let p = dir.join(&fname);
                if p.is_file() {
                    if let Ok(mlp) = MlpPolicyBot::load_bin("ppo_v2", &p) {
                        loaded.push(fname);
                        found = Some(mlp);
                        break;
                    }
                }
            }
        }
        match found {
            Some(mlp) => Arc::new(mlp),
            None => {
                loaded.push("ppo_v2(fallback:stealth_ambush)".into());
                Arc::new(GenomeBot::new(
                    "ppo_v2_fallback",
                    StrategyGenome::stealth_ambush(),
                ))
            }
        }
    };

    // Load apex_v2 with evolved profile (and fallback to default table profile if absent)
    let apex_bot: Arc<dyn Bot> = {
        let mut bot = ApexBot::new("apex_v2", cfg.apex_sims);
        if let Some(dir) = &ckpt_dir {
            let prof_name = format!("apex_profile_{tag}_2p.json");
            let prof_path = dir.join(&prof_name);
            if prof_path.is_file() {
                if let Ok(prof) = ApexProfile::load_json(&prof_path) {
                    bot = bot.with_profile(prof);
                    loaded.push(prof_name);
                }
            }
        }
        Arc::new(bot)
    };

    let gm_bot: Arc<dyn Bot> = Arc::new(GrandmasterBot::new("grandmaster"));
    let predator_bot: Arc<dyn Bot> = Arc::new(GenomeBot::new(
        "no_mercy_predator",
        StrategyGenome::no_mercy_predator(),
    ));

    let matchups = vec![
        (Arc::clone(&ppo_bot), Arc::clone(&gm_bot), true),
        (Arc::clone(&apex_bot), Arc::clone(&gm_bot), true),
        (Arc::clone(&ppo_bot), Arc::clone(&predator_bot), false),
        (Arc::clone(&apex_bot), Arc::clone(&predator_bot), false),
    ];

    // Fast, balanced symmetric continuation evaluators for per-disagreement rollouts
    let balanced_genome: Arc<dyn Bot> = Arc::new(GenomeBot::new(
        "balanced_eval",
        if cfg.ruleset == Ruleset::NoMercy {
            StrategyGenome::no_mercy_predator()
        } else {
            StrategyGenome::balanced()
        },
    ));
    let eval_bots = vec![Arc::clone(&ppo_bot), balanced_genome];

    (matchups, eval_bots, loaded)
}

fn select_and_verify_examples(
    mut candidates: Vec<CandidatePosition>,
    verify_bots: &[Arc<dyn Bot>],
    verify_rollouts: usize,
    max_examples: usize,
) -> Vec<AnnotatedExample> {
    if candidates.is_empty() {
        return Vec::new();
    }

    // Prioritize vs_grandmaster + positive swing + core tactical motifs
    candidates.sort_by(|a, b| {
        let a_core = a.motif != Motif::Other;
        let b_core = b.motif != Motif::Other;
        b.vs_grandmaster
            .cmp(&a.vs_grandmaster)
            .then_with(|| b_core.cmp(&a_core))
            .then_with(|| {
                b.initial_swing
                    .partial_cmp(&a.initial_swing)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| a.seed.cmp(&b.seed))
            .then_with(|| a.state.turn_number.cmp(&b.state.turn_number))
    });

    // Gather up to 24 diverse shortlist candidates (max 3 per motif) to re-verify with
    // higher-precision symmetric rollouts (including GrandmasterBot!)
    let mut per_motif: BTreeMap<Motif, usize> = BTreeMap::new();
    let mut shortlist: Vec<CandidatePosition> = Vec::new();
    for c in candidates {
        let entry = per_motif.entry(c.motif).or_insert(0);
        if *entry < 3 {
            *entry += 1;
            shortlist.push(c);
            if shortlist.len() >= 24 {
                break;
            }
        }
    }

    let mut verified: Vec<(CandidatePosition, f64, f64, f64)> = shortlist
        .into_iter()
        .enumerate()
        .map(|(i, c)| {
            let vseed = c
                .seed
                .wrapping_add((i as u64 + 1).wrapping_mul(0x9E37_79B9_7F4A_7C15));
            let (cwp, bwp) = if verify_rollouts > 0 {
                evaluate_counterfactual_pair(
                    &c.state,
                    c.champ_action,
                    c.base_action,
                    verify_bots,
                    verify_rollouts,
                    vseed,
                )
            } else {
                (c.initial_champ_wp, c.initial_base_wp)
            };
            let swing = cwp - bwp;
            (c, cwp, bwp, swing)
        })
        .collect();

    verified.sort_by(|a, b| {
        let a_core = a.0.motif != Motif::Other;
        let b_core = b.0.motif != Motif::Other;
        let a_pos = a.3 > 0.0;
        let b_pos = b.3 > 0.0;
        b_pos
            .cmp(&a_pos)
            .then_with(|| b.0.vs_grandmaster.cmp(&a.0.vs_grandmaster))
            .then_with(|| b_core.cmp(&a_core))
            .then_with(|| b.3.partial_cmp(&a.3).unwrap_or(std::cmp::Ordering::Equal))
            .then_with(|| a.0.seed.cmp(&b.0.seed))
    });

    // Pass 1: pick highest-swing position from distinct motifs (up to max_examples)
    let mut chosen: Vec<(CandidatePosition, f64, f64, f64)> = Vec::new();
    let mut used_motifs: HashSet<Motif> = HashSet::new();
    let mut used_indices: HashSet<usize> = HashSet::new();

    for (idx, item) in verified.iter().enumerate() {
        if chosen.len() >= max_examples {
            break;
        }
        if used_motifs.insert(item.0.motif) {
            chosen.push(item.clone());
            used_indices.insert(idx);
        }
    }

    // Pass 2: fill any remaining slots by highest swing
    for (idx, item) in verified.into_iter().enumerate() {
        if chosen.len() >= max_examples {
            break;
        }
        if !used_indices.contains(&idx) {
            chosen.push(item);
        }
    }

    chosen
        .into_iter()
        .enumerate()
        .map(|(i, (c, cwp, bwp, swing))| {
            let me = c.state.decision_player();
            let opp = (me + 1) % c.state.num_players;
            let cat = &c.state.catalog;
            let annotation = generate_annotation(
                &c.state,
                c.motif,
                &c.champ_bot,
                &c.base_bot,
                c.champ_action,
                c.base_action,
                cwp,
                bwp,
            );
            AnnotatedExample {
                rank: i + 1,
                motif: c.motif,
                matchup: format!("{} vs {}", c.champ_bot, c.base_bot),
                seed: c.seed,
                turn: c.state.turn_number,
                plays_left: c.state.plays_left,
                decision_phase: describe_decision_phase(&c.state),
                player_seat: me,
                champ_bot: c.champ_bot.clone(),
                base_bot: c.base_bot.clone(),
                champ_action: describe_action(&c.state, c.champ_action),
                base_action: describe_action(&c.state, c.base_action),
                champ_win_prob: cwp,
                base_win_prob: bwp,
                win_rate_swing: swing,
                actual_followed: if c.actual_followed_champ {
                    c.champ_bot.clone()
                } else {
                    c.base_bot.clone()
                },
                actual_seat_won: c.actual_seat_won,
                my_hand: summarize_hand(&c.state, me),
                my_sets: summarize_sets(&c.state, me),
                my_bank: c.state.players[me].bank_value(cat),
                my_debt_owed: c.state.players[me].debt_owed_to.len(),
                opp_sets: summarize_sets(&c.state, opp),
                opp_bank: c.state.players[opp].bank_value(cat),
                opp_hand_size: c.state.players[opp].hand.len(),
                opp_debt_owed: c.state.players[opp].debt_owed_to.len(),
                annotation,
            }
        })
        .collect()
}

/// Runs the full paired disagreement & blunder analysis across `ppo_v2`/`apex_v2`
/// vs `grandmaster`/`no_mercy_predator`.
pub fn run_disagreement_analysis(cfg: &AnalyzerConfig) -> AnalysisReport {
    let (matchup_specs, eval_bots, loaded_artifacts) = build_default_bots(cfg);
    let verify_bots: Vec<Arc<dyn Bot>> = vec![
        Arc::clone(&eval_bots[0]),
        Arc::new(GrandmasterBot::new("grandmaster_verify")),
    ];

    run_custom_analysis(cfg, &matchup_specs, &eval_bots, &verify_bots, loaded_artifacts)
}

/// Runs analysis over caller-supplied `(champ_bot, base_bot, vs_grandmaster)` pairings.
pub fn run_custom_analysis(
    cfg: &AnalyzerConfig,
    matchup_specs: &[(Arc<dyn Bot>, Arc<dyn Bot>, bool)],
    eval_bots: &[Arc<dyn Bot>],
    verify_bots: &[Arc<dyn Bot>],
    loaded_artifacts: Vec<String>,
) -> AnalysisReport {
    let mut matchups = Vec::with_capacity(matchup_specs.len());
    let mut gm_motifs: BTreeMap<Motif, MotifAccum> = BTreeMap::new();
    let mut gm_disagreements = 0u32;
    let mut all_motifs: BTreeMap<Motif, MotifAccum> = BTreeMap::new();
    let mut all_disagreements = 0u32;
    let mut all_candidates: Vec<CandidatePosition> = Vec::new();

    for (idx, (champ, base, vs_gm)) in matchup_specs.iter().enumerate() {
        let seed = cfg
            .base_seed
            .wrapping_add((idx as u64).wrapping_mul(1_000_003));
        let (summary, motif_map, cands) = run_matchup_analysis(
            cfg.ruleset,
            cfg.num_players,
            Arc::clone(champ),
            Arc::clone(base),
            *vs_gm,
            eval_bots,
            cfg.games_per_matchup,
            cfg.counterfactual_rollouts,
            cfg.threads,
            seed,
        );
        for (m, acc) in &motif_map {
            all_motifs.entry(*m).or_default().merge(acc);
            if *vs_gm {
                gm_motifs.entry(*m).or_default().merge(acc);
            }
        }
        all_disagreements += summary.disagreements;
        if *vs_gm {
            gm_disagreements += summary.disagreements;
        }
        all_candidates.extend(cands);
        matchups.push(summary);
    }

    let motifs_vs_grandmaster = build_motif_stats(&gm_motifs, gm_disagreements);
    let motifs_all = build_motif_stats(&all_motifs, all_disagreements);
    let examples = select_and_verify_examples(
        all_candidates,
        verify_bots,
        cfg.verify_example_rollouts,
        5,
    );

    AnalysisReport {
        ruleset: cfg.ruleset,
        num_players: cfg.num_players,
        games_per_matchup: cfg.games_per_matchup,
        base_seed: cfg.base_seed,
        counterfactual_rollouts: cfg.counterfactual_rollouts,
        loaded_artifacts,
        matchups,
        motifs_vs_grandmaster,
        motifs_all,
        examples,
    }
}

// ---------------------------------------------------------------------------
// Human-Readable Summary & Pretty JSON Rendering
// ---------------------------------------------------------------------------

impl AnalysisReport {
    pub fn format_summary(&self) -> String {
        let mut out = String::new();
        out.push_str(&format!(
            "\n=== POST-GAME BLUNDER & DISAGREEMENT ANALYZER ({} {}P, {} paired games/matchup) ===\n",
            self.ruleset.name(),
            self.num_players,
            self.games_per_matchup
        ));
        if !self.loaded_artifacts.is_empty() {
            out.push_str(&format!(
                "Loaded checkpoints: {}\n",
                self.loaded_artifacts.join(", ")
            ));
        }

        out.push_str("\n[Paired Matchup Head-to-Head]\n");
        out.push_str(&format!(
            "  {:<28} {:>6} {:>9} {:>8} {:>10} {:>10}\n",
            "Matchup", "Games", "W-L-D", "ChampWR", "Disagree", "Rate"
        ));
        for m in &self.matchups {
            let label = format!("{} vs {}", m.champ_bot, m.base_bot);
            let wld = format!("{}-{}-{}", m.wins_champ, m.wins_base, m.draws);
            out.push_str(&format!(
                "  {:<28} {:>6} {:>9} {:>7.1}% {:>10} {:>9.1}%\n",
                label,
                m.games,
                wld,
                m.champ_win_rate * 100.0,
                m.disagreements,
                m.disagreement_rate * 100.0
            ));
        }

        let print_motif_table = |out: &mut String, heading: &str, stats: &[MotifStats]| {
            let mut ranked: Vec<&MotifStats> = stats.iter().filter(|s| s.count > 0).collect();
            ranked.sort_by(|a, b| {
                b.win_rate_swing
                    .partial_cmp(&a.win_rate_swing)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| b.count.cmp(&a.count))
            });
            out.push_str(&format!("\n[{heading}]\n"));
            out.push_str(&format!(
                "  {:<22} {:>6} {:>7} {:>8} {:>8} {:>9} {:>17}  {}\n",
                "Motif", "Count", "Share", "ChampWR", "BaseWR", "Swing", "95% CI", "Top Pattern"
            ));
            for s in ranked {
                let ci = format!(
                    "[{:+.1}%, {:+.1}%]",
                    s.win_rate_swing_ci95.0 * 100.0,
                    s.win_rate_swing_ci95.1 * 100.0
                );
                out.push_str(&format!(
                    "  {:<22} {:>6} {:>6.1}% {:>7.1}% {:>7.1}% {:>+8.2}% {:>17}  {}\n",
                    s.motif.as_str(),
                    s.count,
                    s.share_of_disagreements * 100.0,
                    s.champ_branch_win_rate * 100.0,
                    s.base_branch_win_rate * 100.0,
                    s.win_rate_swing * 100.0,
                    ci,
                    s.top_pattern
                ));
            }
        };

        print_motif_table(
            &mut out,
            "Motif Win-Rate Swing: ppo_v2 / apex_v2 vs grandmaster (Paired Counterfactual)",
            &self.motifs_vs_grandmaster,
        );
        print_motif_table(
            &mut out,
            "Motif Win-Rate Swing: All Matchups Combined (incl. no_mercy_predator)",
            &self.motifs_all,
        );

        out.push_str(&format!(
            "\n[Top {} Concrete Annotated Disagreement Positions]\n",
            self.examples.len()
        ));
        for ex in &self.examples {
            out.push_str(&format!(
                "\n  #{rank} [{motif}] {matchup} | Seed {seed} | Turn {turn} | {phase}\n",
                rank = ex.rank,
                motif = ex.motif.as_str(),
                matchup = ex.matchup,
                seed = ex.seed,
                turn = ex.turn,
                phase = ex.decision_phase,
            ));
            out.push_str(&format!(
                "     Board P{seat}: sets=[{ms}] bank=${mb}M debt={md} | Hand=[{hand}]\n",
                seat = ex.player_seat,
                ms = if ex.my_sets.is_empty() {
                    "none".into()
                } else {
                    ex.my_sets.join(", ")
                },
                mb = ex.my_bank,
                md = ex.my_debt_owed,
                hand = ex.my_hand.join(", "),
            ));
            out.push_str(&format!(
                "     Opp:      sets=[{os}] bank=${ob}M debt={od} | Hand={oh} cards\n",
                os = if ex.opp_sets.is_empty() {
                    "none".into()
                } else {
                    ex.opp_sets.join(", ")
                },
                ob = ex.opp_bank,
                od = ex.opp_debt_owed,
                oh = ex.opp_hand_size,
            ));
            out.push_str(&format!(
                "     {champ:<12}: {ca:<44} -> {cwp:5.1}% win prob\n",
                champ = ex.champ_bot,
                ca = ex.champ_action,
                cwp = ex.champ_win_prob * 100.0
            ));
            out.push_str(&format!(
                "     {base:<12}: {ba:<44} -> {bwp:5.1}% win prob\n",
                base = ex.base_bot,
                ba = ex.base_action,
                bwp = ex.base_win_prob * 100.0
            ));
            out.push_str(&format!(
                "     Swing: {:+.1}pp (in-game followed {}, seat {})\n",
                ex.win_rate_swing * 100.0,
                ex.actual_followed,
                if ex.actual_seat_won { "WON" } else { "LOST" }
            ));
            out.push_str(&format!("     Lesson: {}\n", ex.annotation));
        }

        out
    }

    pub fn to_json(&self) -> String {
        let mut out = String::with_capacity(16 * 1024);
        out.push_str("{\n");
        out.push_str(&format!("  \"ruleset\": {},\n", json_str(self.ruleset.name())));
        out.push_str(&format!("  \"num_players\": {},\n", self.num_players));
        out.push_str(&format!(
            "  \"games_per_matchup\": {},\n",
            self.games_per_matchup
        ));
        out.push_str(&format!("  \"base_seed\": {},\n", self.base_seed));
        out.push_str(&format!(
            "  \"counterfactual_rollouts\": {},\n",
            self.counterfactual_rollouts
        ));
        out.push_str(&format!(
            "  \"loaded_artifacts\": {},\n",
            json_str_array(&self.loaded_artifacts)
        ));

        out.push_str("  \"matchups\": [\n");
        for (i, m) in self.matchups.iter().enumerate() {
            out.push_str("    {\n");
            out.push_str(&format!("      \"champ_bot\": {},\n", json_str(&m.champ_bot)));
            out.push_str(&format!("      \"base_bot\": {},\n", json_str(&m.base_bot)));
            out.push_str(&format!("      \"games\": {},\n", m.games));
            out.push_str(&format!("      \"wins_champ\": {},\n", m.wins_champ));
            out.push_str(&format!("      \"wins_base\": {},\n", m.wins_base));
            out.push_str(&format!("      \"draws\": {},\n", m.draws));
            out.push_str(&format!(
                "      \"champ_win_rate\": {},\n",
                round5(m.champ_win_rate)
            ));
            out.push_str(&format!(
                "      \"total_decisions\": {},\n",
                m.total_decisions
            ));
            out.push_str(&format!("      \"disagreements\": {},\n", m.disagreements));
            out.push_str(&format!(
                "      \"disagreement_rate\": {},\n",
                round5(m.disagreement_rate)
            ));
            out.push_str("      \"motifs\": [\n");
            write_motif_list(&mut out, &m.motifs, "        ");
            out.push_str("      ]\n");
            out.push_str(if i + 1 < self.matchups.len() {
                "    },\n"
            } else {
                "    }\n"
            });
        }
        out.push_str("  ],\n");

        out.push_str("  \"motifs_vs_grandmaster\": [\n");
        write_motif_list(&mut out, &self.motifs_vs_grandmaster, "    ");
        out.push_str("  ],\n");

        out.push_str("  \"motifs_all\": [\n");
        write_motif_list(&mut out, &self.motifs_all, "    ");
        out.push_str("  ],\n");

        out.push_str("  \"examples\": [\n");
        for (i, ex) in self.examples.iter().enumerate() {
            out.push_str("    {\n");
            out.push_str(&format!("      \"rank\": {},\n", ex.rank));
            out.push_str(&format!("      \"motif\": {},\n", json_str(ex.motif.as_str())));
            out.push_str(&format!("      \"matchup\": {},\n", json_str(&ex.matchup)));
            out.push_str(&format!("      \"seed\": {},\n", ex.seed));
            out.push_str(&format!("      \"turn\": {},\n", ex.turn));
            out.push_str(&format!("      \"plays_left\": {},\n", ex.plays_left));
            out.push_str(&format!(
                "      \"decision_phase\": {},\n",
                json_str(&ex.decision_phase)
            ));
            out.push_str(&format!("      \"player_seat\": {},\n", ex.player_seat));
            out.push_str(&format!("      \"champ_bot\": {},\n", json_str(&ex.champ_bot)));
            out.push_str(&format!("      \"base_bot\": {},\n", json_str(&ex.base_bot)));
            out.push_str(&format!(
                "      \"champ_action\": {},\n",
                json_str(&ex.champ_action)
            ));
            out.push_str(&format!(
                "      \"base_action\": {},\n",
                json_str(&ex.base_action)
            ));
            out.push_str(&format!(
                "      \"champ_win_prob\": {},\n",
                round5(ex.champ_win_prob)
            ));
            out.push_str(&format!(
                "      \"base_win_prob\": {},\n",
                round5(ex.base_win_prob)
            ));
            out.push_str(&format!(
                "      \"win_rate_swing\": {},\n",
                round5(ex.win_rate_swing)
            ));
            out.push_str(&format!(
                "      \"actual_followed\": {},\n",
                json_str(&ex.actual_followed)
            ));
            out.push_str(&format!(
                "      \"actual_seat_won\": {},\n",
                ex.actual_seat_won
            ));
            out.push_str(&format!(
                "      \"my_hand\": {},\n",
                json_str_array(&ex.my_hand)
            ));
            out.push_str(&format!(
                "      \"my_sets\": {},\n",
                json_str_array(&ex.my_sets)
            ));
            out.push_str(&format!("      \"my_bank\": {},\n", ex.my_bank));
            out.push_str(&format!("      \"my_debt_owed\": {},\n", ex.my_debt_owed));
            out.push_str(&format!(
                "      \"opp_sets\": {},\n",
                json_str_array(&ex.opp_sets)
            ));
            out.push_str(&format!("      \"opp_bank\": {},\n", ex.opp_bank));
            out.push_str(&format!("      \"opp_hand_size\": {},\n", ex.opp_hand_size));
            out.push_str(&format!("      \"opp_debt_owed\": {},\n", ex.opp_debt_owed));
            out.push_str(&format!(
                "      \"annotation\": {}\n",
                json_str(&ex.annotation)
            ));
            out.push_str(if i + 1 < self.examples.len() {
                "    },\n"
            } else {
                "    }\n"
            });
        }
        out.push_str("  ]\n");
        out.push_str("}\n");
        out
    }
}

fn write_motif_list(out: &mut String, stats: &[MotifStats], indent: &str) {
    for (i, s) in stats.iter().enumerate() {
        out.push_str(&format!("{indent}{{\n"));
        out.push_str(&format!(
            "{indent}  \"motif\": {},\n",
            json_str(s.motif.as_str())
        ));
        out.push_str(&format!(
            "{indent}  \"title\": {},\n",
            json_str(s.motif.title())
        ));
        out.push_str(&format!("{indent}  \"count\": {},\n", s.count));
        out.push_str(&format!(
            "{indent}  \"share_of_disagreements\": {},\n",
            round5(s.share_of_disagreements)
        ));
        out.push_str(&format!(
            "{indent}  \"champ_branch_win_rate\": {},\n",
            round5(s.champ_branch_win_rate)
        ));
        out.push_str(&format!(
            "{indent}  \"base_branch_win_rate\": {},\n",
            round5(s.base_branch_win_rate)
        ));
        out.push_str(&format!(
            "{indent}  \"win_rate_swing\": {},\n",
            round5(s.win_rate_swing)
        ));
        out.push_str(&format!(
            "{indent}  \"win_rate_swing_ci95\": [{}, {}],\n",
            round5(s.win_rate_swing_ci95.0),
            round5(s.win_rate_swing_ci95.1)
        ));
        out.push_str(&format!("{indent}  \"champ_better\": {},\n", s.champ_better));
        out.push_str(&format!("{indent}  \"base_better\": {},\n", s.base_better));
        out.push_str(&format!("{indent}  \"ties\": {},\n", s.ties));
        out.push_str(&format!(
            "{indent}  \"followed_champ_games\": {},\n",
            s.followed_champ_games
        ));
        out.push_str(&format!(
            "{indent}  \"game_wr_followed_champ\": {},\n",
            round5(s.game_wr_followed_champ)
        ));
        out.push_str(&format!(
            "{indent}  \"followed_base_games\": {},\n",
            s.followed_base_games
        ));
        out.push_str(&format!(
            "{indent}  \"game_wr_followed_base\": {},\n",
            round5(s.game_wr_followed_base)
        ));
        out.push_str(&format!(
            "{indent}  \"game_wr_swing\": {},\n",
            round5(s.game_wr_swing)
        ));
        out.push_str(&format!(
            "{indent}  \"top_pattern\": {}\n",
            json_str(&s.top_pattern)
        ));
        out.push_str(if i + 1 < stats.len() {
            format!("{indent}}},\n")
        } else {
            format!("{indent}}}\n")
        }
        .as_str());
    }
}

fn round5(x: f64) -> f64 {
    if !x.is_finite() {
        0.0
    } else {
        (x * 100_000.0).round() / 100_000.0
    }
}

fn json_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn json_str_array(items: &[String]) -> String {
    let mut out = String::from("[");
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            out.push_str(", ");
        }
        out.push_str(&json_str(item));
    }
    out.push(']');
    out
}

// ---------------------------------------------------------------------------
// Fast Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bots::GreedyBot;

    #[test]
    fn test_motif_classification_all_eight() {
        let mut st = GameState::new(Ruleset::NoMercy, 2, 42);

        // Find card IDs for deterministic synthetic motif checks
        let find_card = |pred: fn(CardKind) -> bool| -> u16 {
            st.catalog
                .iter()
                .find(|c| pred(c.kind))
                .expect("card in catalog")
                .id
        };
        let dual_wild_id = find_card(|k| matches!(k, CardKind::DualWild(_, _)));
        let money_id = find_card(|k| matches!(k, CardKind::Money(1)));
        let pass_go_id = find_card(|k| matches!(k, CardKind::PassGoGoGo));
        st.players[0].hand = vec![dual_wild_id, money_id, pass_go_id];

        // 1. jsn_decision
        st.decision = PendingDecision::RespondJsn {
            attacker: 1,
            defender: 0,
            whose_turn: 0,
            jsn_count: 0,
            passed: 0,
            effect: PendingEffect::DealBreaker {
                color: Color::Brown,
            },
        };
        assert_eq!(
            classify_disagreement(&st, Action::AcceptEffect, Action::PlayJsn { hand_idx: 0 }),
            Motif::JsnDecision
        );

        // 2. payment_choice
        st.decision = PendingDecision::PayDebt {
            payer: 0,
            creditor: 1,
            amount: 5,
            paid: 0,
        };
        assert_eq!(
            classify_disagreement(
                &st,
                Action::PayBank { bank_idx: 0 },
                Action::PayProp {
                    color: Color::Brown,
                    prop_idx: 0
                }
            ),
            Motif::PaymentChoice
        );

        // Reset to MainTurn for remaining motifs
        st.decision = PendingDecision::MainTurn;

        // 3. debt_settlement_gift
        assert_eq!(
            classify_disagreement(
                &st,
                Action::SettleDebt {
                    hand_idx: 1,
                    debt_idx: 0
                },
                Action::SettleDebt {
                    hand_idx: 2,
                    debt_idx: 0
                }
            ),
            Motif::DebtSettlementGift
        );

        // 4. early_end_turn
        assert_eq!(
            classify_disagreement(&st, Action::EndTurn, Action::PlayPassGo { hand_idx: 2 }),
            Motif::EarlyEndTurn
        );

        // 5. tough_luck_call
        assert_eq!(
            classify_disagreement(
                &st,
                Action::PlayToughLuck {
                    hand_idx: 0,
                    target: 1,
                    category: CardCategory::Action
                },
                Action::PlayToughLuck {
                    hand_idx: 0,
                    target: 1,
                    category: CardCategory::Property
                }
            ),
            Motif::ToughLuckCall
        );

        // 6. bank_vs_play_action
        assert_eq!(
            classify_disagreement(
                &st,
                Action::BankCard { hand_idx: 2 },
                Action::PlayPassGo { hand_idx: 2 }
            ),
            Motif::BankVsPlayAction
        );
        assert_eq!(
            classify_disagreement(
                &st,
                Action::BankCard { hand_idx: 2 },
                Action::BankCard { hand_idx: 1 }
            ),
            Motif::BankVsPlayAction
        );

        // 7. wild_placement
        assert_eq!(
            classify_disagreement(
                &st,
                Action::PlayProperty {
                    hand_idx: 0,
                    color: Color::Brown
                },
                Action::PlayProperty {
                    hand_idx: 0,
                    color: Color::LightBlue
                }
            ),
            Motif::WildPlacement
        );
        assert_eq!(
            classify_disagreement(
                &st,
                Action::FlipWild {
                    from_color: Color::Brown,
                    card_idx: 0,
                    to_color: Color::LightBlue
                },
                Action::PlayPassGo { hand_idx: 2 }
            ),
            Motif::WildPlacement
        );

        // 8. target_selection
        assert_eq!(
            classify_disagreement(
                &st,
                Action::PlaySuperSlyDeal {
                    hand_idx: 0,
                    color: Color::Brown
                },
                Action::PlaySuperSlyDeal {
                    hand_idx: 0,
                    color: Color::DarkBlue
                }
            ),
            Motif::TargetSelection
        );
    }

    #[test]
    fn test_paired_analysis_pipeline_and_json() {
        let champ: Arc<dyn Bot> = Arc::new(GenomeBot::new(
            "test_champ",
            StrategyGenome::no_mercy_predator(),
        ));
        let base_balanced: Arc<dyn Bot> = Arc::new(GenomeBot::new(
            "grandmaster_fast",
            StrategyGenome::balanced(),
        ));
        let base_greedy: Arc<dyn Bot> = Arc::new(GreedyBot);
        let eval_bots: Vec<Arc<dyn Bot>> = vec![Arc::clone(&base_greedy)];

        for ruleset in [Ruleset::NoMercy, Ruleset::Classic] {
            let mut cfg = AnalyzerConfig::new(ruleset, 2);
            cfg.threads = 1;
            cfg.counterfactual_rollouts = 1;
            cfg.verify_example_rollouts = 1;
            cfg.base_seed = 777;

            let matchups = vec![
                (Arc::clone(&champ), Arc::clone(&base_balanced), true),
                (Arc::clone(&champ), Arc::clone(&base_greedy), false),
            ];

            let report = run_custom_analysis(
                &cfg,
                &matchups,
                &eval_bots,
                &eval_bots,
                vec!["unit_test_synthetic".into()],
            );

            assert_eq!(report.matchups.len(), 2);
            assert_eq!(report.matchups[0].games, 2);
            assert_eq!(report.matchups[1].games, 2);

            let total_disagree: u32 = report.matchups.iter().map(|m| m.disagreements).sum();
            assert!(total_disagree > 0, "expected disagreements in {ruleset:?}");

            let sum_motifs: u32 = report.motifs_all.iter().map(|m| m.count).sum();
            assert_eq!(sum_motifs, total_disagree);

            for m in &report.motifs_all {
                assert!(m.win_rate_swing.is_finite());
                assert!(m.win_rate_swing >= -1.0001 && m.win_rate_swing <= 1.0001);
            }

            assert!(
                !report.examples.is_empty() && report.examples.len() <= 5,
                "expected 1..=5 examples"
            );
            for ex in &report.examples {
                assert!(!ex.champ_action.is_empty());
                assert!(!ex.base_action.is_empty());
                assert!(!ex.annotation.is_empty());
            }

            let json = report.to_json();
            assert!(json.contains("\"motifs_vs_grandmaster\""));
            assert!(json.contains("\"motifs_all\""));
            assert!(json.contains("\"examples\""));
            assert!(json.contains("\"jsn_decision\""));
            assert!(json.contains("\"bank_vs_play_action\""));

            let summary = report.format_summary();
            assert!(summary.contains("POST-GAME BLUNDER & DISAGREEMENT ANALYZER"));
            assert!(summary.contains("Concrete Annotated Disagreement Positions"));
        }
    }
}
