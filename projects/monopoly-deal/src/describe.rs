//! Human-readable names for cards, actions and decisions, shared by the web server and the WASM API.

use crate::cards::{CardCategory, CardDef, CardKind, Color, Ruleset};
use crate::state::{Action, GameState, PendingDecision, PendingEffect};

pub(crate) struct ActionMeta {
    pub category: &'static str,
    pub label: String,
    pub detail: String,
    pub card_id: Option<u16>,
    pub hand_idx: Option<u8>,
    pub color: Option<Color>,
    pub target: Option<u8>,
    /// What paying with this card takes off the bill, with any Shack that leaves with it.
    pub pay_value: Option<u32>,
}

pub(crate) fn card_for_hand_slot(state: &GameState, seat: usize, hand_idx: u8) -> Option<u16> {
    if let PendingDecision::DebtCardPlay { card_id, .. } = state.decision {
        return Some(card_id);
    }
    state
        .players
        .get(seat)
        .and_then(|ps| ps.hand.get(hand_idx as usize).copied())
}

pub(crate) fn card_display_name(kind: CardKind) -> String {
    match kind {
        CardKind::Money(v) => format!("${v}M Cash"),
        CardKind::Property(c) => format!("{} Property", c.name()),
        CardKind::DualWild(a, b) => format!("{}/{} Wild", a.name(), b.name()),
        CardKind::RainbowWild => "Rainbow Wild".into(),
        CardKind::DualRent(a, b) => format!("{}/{} Rent", a.name(), b.name()),
        CardKind::WildRent => "Wild Rent".into(),
        CardKind::DualDoubleRent(a, b) => format!("{}/{} 2x Rent", a.name(), b.name()),
        CardKind::WildDoubleRent => "Wild 2x Rent".into(),
        CardKind::DealBreaker => "Deal Breaker".into(),
        CardKind::JustSayNo => "Just Say No".into(),
        CardKind::PassGo => "Pass Go".into(),
        CardKind::DebtCollector => "Debt Collector".into(),
        CardKind::ItsMyBirthday => "It's My Birthday".into(),
        CardKind::SlyDeal => "Sly Deal".into(),
        CardKind::ForcedDeal => "Forced Deal".into(),
        CardKind::House => "House".into(),
        CardKind::Hotel => "Hotel".into(),
        CardKind::DoubleTheRent => "Double The Rent".into(),
        CardKind::PassGoGoGo => "Pass Go Go Go".into(),
        CardKind::GoAgain => "Go Again".into(),
        CardKind::Shack => "Shack".into(),
        CardKind::Yoink => "Yoink!".into(),
        CardKind::ForcedDebt => "Forced Debt".into(),
        CardKind::Heist => "Heist".into(),
        CardKind::UnfairTrade => "Unfair Trade".into(),
        CardKind::TaxCollector => "Tax Collector".into(),
        CardKind::MarketCrash => "Market Crash".into(),
        CardKind::SuperSlyDeal => "Super Sly Deal".into(),
        CardKind::Repossession => "Repossession".into(),
        CardKind::ToughLuck => "Tough Luck".into(),
    }
}

fn pay_value(state: &GameState, action: Action) -> Option<u32> {
    let PendingDecision::PayDebt { payer, creditor, .. } = state.decision else { return None };
    Some(state.clone().hand_over(payer, creditor, action))
}

pub(crate) fn seat_label(seat: usize) -> String {
    if seat == 0 {
        "You".into()
    } else {
        format!("Seat {seat}")
    }
}

pub(crate) fn describe_action(state: &GameState, action: Action) -> ActionMeta {
    let me = state.decision_player();
    let cat = &state.catalog;
    let mut meta = ActionMeta {
        category: "action",
        label: String::new(),
        detail: String::new(),
        card_id: None,
        hand_idx: None,
        color: None,
        target: None,
        pay_value: pay_value(state, action),
    };

    let card_info = |h: u8| -> (Option<u16>, String, u8) {
        if let Some(id) = card_for_hand_slot(state, me, h) {
            let def = &cat[id as usize];
            (Some(id), card_display_name(def.kind), def.bank_value)
        } else {
            (None, format!("Card #{h}"), 0)
        }
    };

    match action {
        Action::EndTurn => {
            meta.category = "turn";
            meta.label = "End Turn".into();
            meta.detail = if state.plays_left > 0 {
                format!("{} play(s) left", state.plays_left)
            } else {
                "No plays left".into()
            };
        }
        Action::BankCard { hand_idx } => {
            let (id, name, val) = card_info(hand_idx);
            meta.category = "bank";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.label = format!("Bank {name} (+${val}M)");
            meta.detail = "Add to bank".into();
        }
        Action::PlayProperty { hand_idx, color } => {
            let (id, name, _) = card_info(hand_idx);
            let cur = state.players[me].sets[color.idx()].len();
            let sz = color.set_size();
            meta.category = "property";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.color = Some(color);
            meta.label = format!("Play {name} -> {}", color.name());
            meta.detail = format!("{}/{} set", cur + 1, sz);
        }
        Action::FlipWild {
            from_color,
            card_idx,
            to_color,
        } => {
            let id = state.players[me].sets[from_color.idx()]
                .get(card_idx as usize)
                .copied();
            meta.category = "property";
            meta.card_id = id;
            meta.color = Some(to_color);
            meta.label = format!("Flip Wild: {} -> {}", from_color.name(), to_color.name());
            meta.detail = "Free wild re-assign".into();
        }
        Action::PlayPassGo { hand_idx } => {
            let (id, name, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.label = format!("Play {name}");
            meta.detail = if state.ruleset == Ruleset::NoMercy {
                "Draw up to 7 cards".into()
            } else {
                "Draw 2 cards".into()
            };
        }
        Action::PlayGoAgain { hand_idx } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.label = "Play Go Again".into();
            meta.detail = "Draw 2 & start an extra turn".into();
        }
        Action::PlayHouse { hand_idx, color } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "property";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.color = Some(color);
            meta.label = format!("Build House on {}", color.name());
            meta.detail = "+$3M rent".into();
        }
        Action::PlayHotel { hand_idx, color } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "property";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.color = Some(color);
            meta.label = format!("Build Hotel on {}", color.name());
            meta.detail = "+$4M rent".into();
        }
        Action::PlayShack { hand_idx, color } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "property";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.color = Some(color);
            meta.label = format!("Build Shack on {}", color.name());
            meta.detail = "+$5M rent".into();
        }
        Action::PlayRent {
            hand_idx,
            color,
            target,
            double_count,
        } => {
            let (id, _, _) = card_info(hand_idx);
            let base = state.players[me].rent_for_color(color, state.ruleset, cat);
            let is_built_in_2x = id.is_some_and(|cid| {
                matches!(
                    cat[cid as usize].kind,
                    CardKind::DualDoubleRent(_, _) | CardKind::WildDoubleRent
                )
            });
            let mult = if is_built_in_2x {
                2u16
            } else {
                1u16 << double_count.min(2)
            };
            let total = base as u16 * mult;
            meta.category = "rent";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.color = Some(color);
            meta.target = target;
            let mult_tag = if mult > 1 { format!("{mult}x ") } else { String::new() };
            let tgt_tag = match target {
                Some(t) => format!("vs {}", seat_label(t as usize)),
                None => "vs All".into(),
            };
            meta.label = format!("{mult_tag}Rent {} (${total}M) {tgt_tag}", color.name());
            meta.detail = if double_count > 0 {
                format!("Uses +{double_count} Double Rent")
            } else {
                format!("Base ${base}M")
            };
        }
        Action::PlayDebtCollector { hand_idx, target } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.target = Some(target);
            meta.label = format!("Debt Collector ($5M) -> {}", seat_label(target as usize));
            meta.detail = "Collect $5M".into();
        }
        Action::PlayBirthday { hand_idx } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.label = "It's My Birthday ($2M vs All)".into();
            meta.detail = "Collect $2M each".into();
        }
        Action::PlaySlyDeal {
            hand_idx,
            target,
            color,
            card_idx,
        } => {
            let (id, _, _) = card_info(hand_idx);
            let stolen = state.players[target as usize].sets[color.idx()]
                .get(card_idx as usize)
                .map(|&cid| cat[cid as usize].kind.short_name())
                .unwrap_or("Prop");
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.color = Some(color);
            meta.target = Some(target);
            meta.label = format!(
                "Sly Deal: steal {stolen} ({}) from {}",
                color.name(),
                seat_label(target as usize)
            );
            meta.detail = "Steal 1 incomplete property".into();
        }
        Action::PlayForcedDeal {
            hand_idx,
            my_color,
            my_card_idx,
            target,
            target_color,
            target_card_idx,
        } => {
            let (id, _, _) = card_info(hand_idx);
            let mine = state.players[me].sets[my_color.idx()]
                .get(my_card_idx as usize)
                .map(|&cid| cat[cid as usize].kind.short_name())
                .unwrap_or("Prop");
            let theirs = state.players[target as usize].sets[target_color.idx()]
                .get(target_card_idx as usize)
                .map(|&cid| cat[cid as usize].kind.short_name())
                .unwrap_or("Prop");
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.color = Some(target_color);
            meta.target = Some(target);
            meta.label = format!(
                "Forced Deal: give {mine} ({}) for {theirs} ({}) from {}",
                my_color.name(),
                target_color.name(),
                seat_label(target as usize)
            );
            meta.detail = "Swap properties".into();
        }
        Action::PlayDealBreaker {
            hand_idx,
            target,
            color,
        } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.color = Some(color);
            meta.target = Some(target);
            meta.label = format!(
                "Deal Breaker: steal {} set from {}",
                color.name(),
                seat_label(target as usize)
            );
            meta.detail = "Steals complete set + buildings".into();
        }
        Action::PlayYoink { hand_idx, target } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.target = Some(target);
            meta.label = format!("Yoink! ($10M) -> {}", seat_label(target as usize));
            meta.detail = "Charge $10M".into();
        }
        Action::PlayForcedDebt { hand_idx, target } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.target = Some(target);
            meta.label = format!("Forced Debt -> {}", seat_label(target as usize));
            meta.detail = "Force opponent to hand you a Debt Chip".into();
        }
        Action::PlayHeist { hand_idx } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.label = "Heist (1 bank card from each opponent)".into();
            meta.detail = "Bank raid".into();
        }
        Action::PlayUnfairTrade { hand_idx, target } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.target = Some(target);
            meta.label = format!("Unfair Trade: swap banks with {}", seat_label(target as usize));
            meta.detail = format!(
                "Your ${}M <-> their ${}M",
                state.players[me].bank_value(cat),
                state.players[target as usize].bank_value(cat)
            );
        }
        Action::PlayTaxCollector { hand_idx, target } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.target = Some(target);
            meta.label = format!("Tax Collector -> {}", seat_label(target as usize));
            meta.detail = "Target keeps 1 bank card, surrenders rest".into();
        }
        Action::PlayMarketCrash { hand_idx } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.label = "Market Crash (take 1 prop from each opp)".into();
            meta.detail = "Works even on complete sets".into();
        }
        Action::PlaySuperSlyDeal { hand_idx, color } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.color = Some(color);
            meta.label = format!("Super Sly Deal: sweep all {}", color.name());
            meta.detail = "Steals matching cards + wilds from every opp".into();
        }
        Action::PlayRepossession { hand_idx, target } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.target = Some(target);
            meta.label = format!("Repossession -> {}", seat_label(target as usize));
            meta.detail = "Target keeps 1 property, surrenders rest".into();
        }
        Action::PlayToughLuck {
            hand_idx,
            target,
            category,
        } => {
            let (id, _, _) = card_info(hand_idx);
            let cat_name = match category {
                CardCategory::Money => "Money",
                CardCategory::Property => "Property",
                CardCategory::Action => "Action",
            };
            meta.category = "action";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.target = Some(target);
            meta.label = format!(
                "Tough Luck ({cat_name}) -> {}",
                seat_label(target as usize)
            );
            meta.detail = format!("Steal all {cat_name} cards from hand");
        }
        Action::SettleDebt { hand_idx, debt_idx } => {
            let (id, name, _) = card_info(hand_idx);
            let cred = state.players[me]
                .debt_owed_to
                .get(debt_idx as usize)
                .copied()
                .unwrap_or(1);
            meta.category = "settle";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.target = Some(cred);
            meta.label = format!("Give {name} to {} (settle debt chip)", seat_label(cred as usize));
            meta.detail = "Creditor must immediately play this card".into();
        }
        Action::AcceptEffect => {
            meta.category = "jsn";
            meta.label = "Accept Effect (Hold JSN)".into();
            meta.detail = "Allow action to resolve".into();
        }
        Action::PlayJsn { hand_idx } => {
            let (id, _, _) = card_info(hand_idx);
            meta.category = "jsn";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.label = "Play Just Say No!".into();
            meta.detail = "Cancel or counter the effect".into();
        }
        Action::PayBank { bank_idx } => {
            let id = state.players[me].bank.get(bank_idx as usize).copied();
            let (name, val) = id
                .map(|cid| {
                    let d = &cat[cid as usize];
                    (card_display_name(d.kind), d.bank_value)
                })
                .unwrap_or_else(|| (format!("Bank #{bank_idx}"), 0));
            meta.category = "pay";
            meta.card_id = id;
            meta.label = format!("Pay {name} (${val}M) from Bank");
            meta.detail = "Bank payment".into();
        }
        Action::PayProp { color, prop_idx } => {
            let id = state.players[me].sets[color.idx()]
                .get(prop_idx as usize)
                .copied();
            let (name, val) = id
                .map(|cid| {
                    let d = &cat[cid as usize];
                    (card_display_name(d.kind), d.bank_value)
                })
                .unwrap_or_else(|| ("Property".into(), 0));
            meta.category = "pay";
            meta.card_id = id;
            meta.color = Some(color);
            meta.label = format!("Pay {name} (${val}M) from {}", color.name());
            meta.detail = "Property payment".into();
        }
        Action::PayBuilding { color, bld_idx } => {
            let id = state.players[me].buildings[color.idx()]
                .get(bld_idx as usize)
                .copied();
            let (name, val) = id
                .map(|cid| {
                    let d = &cat[cid as usize];
                    (card_display_name(d.kind), d.bank_value)
                })
                .unwrap_or_else(|| ("Building".into(), 0));
            meta.category = "pay";
            meta.card_id = id;
            meta.color = Some(color);
            meta.label = format!("Pay {name} (${val}M) from {}", color.name());
            meta.detail = "Building payment".into();
        }
        Action::PickMarketCrashProp { color, prop_idx } => {
            let victim = match state.decision {
                PendingDecision::ChooseMarketCrashPick { victim, .. } => victim,
                _ => 0,
            };
            let id = state.players[victim].sets[color.idx()]
                .get(prop_idx as usize)
                .copied();
            let name = id
                .map(|cid| card_display_name(cat[cid as usize].kind))
                .unwrap_or_else(|| "Property".into());
            meta.category = "choice";
            meta.card_id = id;
            meta.color = Some(color);
            meta.label = format!("Take {name} ({}) from {}", color.name(), seat_label(victim));
            meta.detail = "Market Crash pick".into();
        }
        Action::PickHeistCard { bank_idx } => {
            if let PendingDecision::ChooseHeistPick { victim, .. } = state.decision {
                let id = state.players[victim].bank[bank_idx as usize];
                let def = &cat[id as usize];
                meta.card_id = Some(id);
                meta.label =
                    format!("Take {} (${}M) from {}", card_display_name(def.kind), def.bank_value, seat_label(victim));
            }
            meta.category = "choice";
            meta.detail = "Heist pick".into();
        }
        Action::AssignWithoutShack { target } => {
            meta.category = "choice";
            meta.target = Some(target);
            meta.label = format!("Give card to {} without its Shack", seat_label(target as usize));
            meta.detail = "The Shack goes with a later card of this set".into();
        }
        Action::KeepTaxBank { bank_idx } => {
            let id = state.players[me].bank.get(bank_idx as usize).copied();
            let (name, val) = id
                .map(|cid| {
                    let d = &cat[cid as usize];
                    (card_display_name(d.kind), d.bank_value)
                })
                .unwrap_or_else(|| ("Bank card".into(), 0));
            meta.category = "choice";
            meta.card_id = id;
            meta.label = format!("Keep {name} (${val}M)");
            meta.detail = "Tax Collector: surrender all other bank cards".into();
        }
        Action::KeepRepossessionProp { color, prop_idx } => {
            let id = state.players[me].sets[color.idx()]
                .get(prop_idx as usize)
                .copied();
            let name = id
                .map(|cid| card_display_name(cat[cid as usize].kind))
                .unwrap_or_else(|| "Property".into());
            meta.category = "choice";
            meta.card_id = id;
            meta.color = Some(color);
            meta.label = format!("Keep {name} ({})", color.name());
            meta.detail = "Repossession: surrender all other properties".into();
        }
        Action::AssignToPlayer { target } => {
            meta.category = "choice";
            meta.target = Some(target);
            meta.label = format!("Give card to {}", seat_label(target as usize));
            meta.detail = "Assign surrendered card".into();
        }
        Action::DiscardCard { hand_idx } => {
            let (id, name, val) = card_info(hand_idx);
            meta.category = "discard";
            meta.card_id = id;
            meta.hand_idx = Some(hand_idx);
            meta.label = format!("Discard {name} (${val}M)");
            meta.detail = "Trim hand down to 7 cards".into();
        }
    }
    meta
}

pub(crate) fn describe_effect(effect: &PendingEffect, cat: &[CardDef]) -> String {
    match effect {
        PendingEffect::ChargeRent { amount } => format!("${amount}M Rent"),
        PendingEffect::DebtCollector { amount } => format!("Debt Collector (${amount}M)"),
        PendingEffect::Birthday { amount } => format!("It's My Birthday (${amount}M)"),
        PendingEffect::SlyDeal { color, card_id } => format!(
            "Sly Deal on {} ({})",
            cat[*card_id as usize].kind.short_name(),
            color.name()
        ),
        PendingEffect::ForcedDeal {
            my_color,
            target_color,
            ..
        } => format!("Forced Deal ({} <-> {})", my_color.name(), target_color.name()),
        PendingEffect::DealBreaker { color } => format!("Deal Breaker on {} set", color.name()),
        PendingEffect::Yoink { amount } => format!("Yoink! (${amount}M)"),
        PendingEffect::ForcedDebt => "Forced Debt (hand over Debt Chip)".into(),
        PendingEffect::Heist => "Heist (1 bank card)".into(),
        PendingEffect::UnfairTrade => "Unfair Trade (swap banks)".into(),
        PendingEffect::TaxCollector => "Tax Collector (keep only 1 bank card)".into(),
        PendingEffect::MarketCrash => "Market Crash (lose 1 property)".into(),
        PendingEffect::SuperSlyDeal { color } => format!("Super Sly Deal ({})", color.name()),
        PendingEffect::Repossession => "Repossession (keep only 1 property)".into(),
        PendingEffect::ToughLuck { category } => format!("Tough Luck ({category:?})"),
    }
}

pub(crate) fn describe_decision(state: &GameState) -> (&'static str, String) {
    if let Some(w) = state.winner {
        return (
            "GameOver",
            if w == 0 {
                "Victory! You completed 3 full property sets!".into()
            } else {
                format!("Seat {w} completed 3 full property sets and won the match.")
            },
        );
    }
    if state.is_draw {
        return ("GameOver", "Draw: turn limit reached.".into());
    }
    match &state.decision {
        PendingDecision::MainTurn => {
            if state.ruleset == Ruleset::NoMercy
                && state.active_player == 0
                && state.debts_due > 0
                && state.plays_left > 0
                && !state.players[0].hand.is_empty()
            {
                (
                    "SettleDebt",
                    format!(
                        "Mandatory No Mercy Debt Settlement: hand 1 card to settle a debt chip ({} play(s) left).",
                        state.plays_left
                    ),
                )
            } else {
                (
                    "MainTurn",
                    format!(
                        "Your Turn (Turn {}): {} play(s) remaining.",
                        state.turn_number, state.plays_left
                    ),
                )
            }
        }
        PendingDecision::RespondJsn {
            attacker,
            defender,
            jsn_count,
            effect,
            ..
        } => {
            let eff = describe_effect(effect, &state.catalog);
            if *jsn_count % 2 == 0 {
                (
                    "RespondJsn",
                    format!(
                        "{} played {eff} against {}. Play Just Say No or Accept?",
                        seat_label(*attacker),
                        seat_label(*defender)
                    ),
                )
            } else {
                (
                    "RespondJsn",
                    format!(
                        "{} blocked {eff} with Just Say No (stack={jsn_count}). Counter with Just Say No?",
                        seat_label(*defender)
                    ),
                )
            }
        }
        PendingDecision::PayDebt {
            creditor,
            amount,
            paid,
            ..
        } => {
            let rem = amount.saturating_sub(*paid);
            (
                "PayDebt",
                format!(
                    "Pay Debt: You owe ${rem}M remaining (of ${amount}M) to {}.",
                    seat_label(*creditor)
                ),
            )
        }
        PendingDecision::ChooseMarketCrashPick { victim, .. } => (
            "ChooseMarketCrashPick",
            format!("Market Crash: pick 1 property to take from {}.", seat_label(*victim)),
        ),
        PendingDecision::ChooseHeistPick { victim, .. } => (
            "ChooseHeistPick",
            format!("Heist: pick 1 bank card to take from {}.", seat_label(*victim)),
        ),
        PendingDecision::ChooseTaxKeep { attacker, .. } => (
            "ChooseTaxKeep",
            format!(
                "Tax Collector ({}): choose 1 bank card to keep; the rest are surrendered.",
                seat_label(*attacker)
            ),
        ),
        PendingDecision::AssignTaxCard { card_id, .. } => (
            "AssignTaxCard",
            format!(
                "Tax Collector: choose which opponent receives {}.",
                card_display_name(state.catalog[*card_id as usize].kind)
            ),
        ),
        PendingDecision::ChooseRepossessionKeep { attacker, .. } => (
            "ChooseRepossessionKeep",
            format!(
                "Repossession ({}): choose 1 property to keep; the rest are surrendered.",
                seat_label(*attacker)
            ),
        ),
        PendingDecision::AssignRepossessionCard { card_id, .. } => (
            "AssignRepossessionCard",
            format!(
                "Repossession: choose which opponent receives {}.",
                card_display_name(state.catalog[*card_id as usize].kind)
            ),
        ),
        PendingDecision::DebtCardPlay {
            debtor, card_id, ..
        } => (
            "DebtCardPlay",
            format!(
                "Debt Settled! {} gave you {}. Play it immediately!",
                seat_label(*debtor),
                card_display_name(state.catalog[*card_id as usize].kind)
            ),
        ),
        PendingDecision::Discard { player } => (
            "Discard",
            format!(
                "Hand limit (7): discard {} card(s) to end your turn.",
                state.players[*player].hand.len().saturating_sub(7)
            ),
        ),
    }
}
