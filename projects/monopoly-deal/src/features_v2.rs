//! Inputs that `MDSW2` networks read on top of `features.rs`: slots 226..256 of the observation, and five
//! codes per action that name its targets, colors and card. Public knowledge and the player's own hand only.
//!
//! `MDSW1` networks must keep getting zeros in those slots, because their weights there were never trained.
//!
//! | slot | content |
//! | --- | --- |
//! | 226..230 | the other side of the pending reaction, payment or pick, by opponent slot |
//! | 230, 231 | I am the defender; the effect stands right now |
//! | 232..240 | effect: Deal Breaker, mass theft, steal, swap, rent, fixed charge, bank attack, hand or tempo |
//! | 240..244 | I have two sets; I am a card from winning; a rival is; both sides have two sets |
//! | 244..248 | debt left / my bank, at most 2; one bill covers it; least overpay / 10; assets left / 35 |
//! | 248..252 | my debt chips held by each opponent slot / 3 |
//! | 252..256 | debts due / 3; cards short of my next set / 4; worst rent beyond my bank / 15; odds a rival holds Deal Breaker |
//!
//! Opponent slot `s` is the seat `s + 1` places after the player.

use crate::apex::{action_card, attack_targets, one_card_short};
use crate::cards::{CardKind, Color};
use crate::coach::{cards_spent, empties_hand};
use crate::features::{completes_with, encode_obs, public_table, OBS_DIM};
use crate::state::{Action, GameState, PendingDecision, PendingEffect};

pub const OBS_V1_USED: usize = 226;
/// `[hit_mask, color_from, color_to, card_bucket, flags]`. Colors are `Color::idx() + 1`, 0 for none.
pub const CODE_DIM: usize = 5;
pub const COLOR_CODES: usize = 11;
pub const CARD_BUCKETS: usize = 32;
pub const FLAG_BITS: usize = 8;

pub const COVERS_DEBT: u8 = 1;
pub const LONE_PROPERTY: u8 = 1 << 1;
pub const COMPLETES_PAYEE_SET: u8 = 1 << 2;
pub const GIVES_PAYEE_WIN: u8 = 1 << 3;
pub const BREAKS_MY_SET: u8 = 1 << 4;
pub const EMPTIES_HAND: u8 = 1 << 5;
pub const LAST_PLAY: u8 = 1 << 6;
pub const COUNTERS_JSN: u8 = 1 << 7;

/// Who `me` is dealing with in the pending decision.
fn counterparty(s: &GameState, me: usize) -> Option<usize> {
    let other = match s.decision {
        PendingDecision::RespondJsn { attacker, defender, .. } => Some(if me == attacker { defender } else { attacker }),
        PendingDecision::PayDebt { creditor, .. } => Some(creditor),
        PendingDecision::ChooseMarketCrashPick { victim, .. } | PendingDecision::ChooseHeistPick { victim, .. } => Some(victim),
        PendingDecision::ChooseTaxKeep { attacker, .. } | PendingDecision::ChooseRepossessionKeep { attacker, .. } => Some(attacker),
        PendingDecision::DebtCardPlay { debtor, .. } => Some(debtor),
        _ => None,
    };
    other.filter(|&o| o != me)
}

fn effect_family(s: &GameState) -> Option<usize> {
    match &s.decision {
        PendingDecision::RespondJsn { effect, .. } => Some(match effect {
            PendingEffect::DealBreaker { .. } => 0,
            PendingEffect::MarketCrash | PendingEffect::SuperSlyDeal { .. } | PendingEffect::Repossession => 1,
            PendingEffect::SlyDeal { .. } => 2,
            PendingEffect::ForcedDeal { .. } => 3,
            PendingEffect::ChargeRent { .. } => 4,
            PendingEffect::DebtCollector { .. } | PendingEffect::Birthday { .. } | PendingEffect::Yoink { .. } => 5,
            PendingEffect::Heist | PendingEffect::UnfairTrade | PendingEffect::TaxCollector => 6,
            PendingEffect::ToughLuck { .. } | PendingEffect::ForcedDebt => 7,
        }),
        PendingDecision::ChooseMarketCrashPick { .. } | PendingDecision::ChooseRepossessionKeep { .. } => Some(1),
        PendingDecision::ChooseHeistPick { .. } | PendingDecision::ChooseTaxKeep { .. } => Some(6),
        _ => None,
    }
}

/// Least a debt of `due` can be overpaid by with whole bills, or 0 if they do not cover it.
fn least_overpay(due: u32, values: impl Iterator<Item = u32>) -> u32 {
    let sums = values.fold(1u128, |sums, v| sums | sums << v.min(127)) >> due.min(127);
    if sums == 0 { 0 } else { sums.trailing_zeros() }
}

pub fn encode_obs_v2(s: &GameState, me: usize, out: &mut [f32; OBS_DIM]) {
    encode_obs(s, me, out);
    let cat = &s.catalog;
    let mine = &s.players[me];
    let n = s.num_players;
    let slot = |o: usize| (o + n - me - 1) % n;
    let rivals = || (0..n).filter(|&o| o != me).map(|o| &s.players[o]);
    let flag = |b: bool| b as u8 as f32;

    if let Some(o) = counterparty(s, me) {
        out[226 + slot(o)] = 1.0;
    }
    if let PendingDecision::RespondJsn { defender, jsn_count, .. } = s.decision {
        out[230] = flag(defender == me);
        out[231] = flag(jsn_count % 2 == 0);
    }
    if let Some(family) = effect_family(s) {
        out[232 + family] = 1.0;
    }

    let two = |p: &crate::state::PlayerState| p.complete_sets_count(cat) >= 2;
    out[240] = flag(two(mine));
    out[241] = flag(two(mine) && one_card_short(mine, cat));
    out[242] = flag(rivals().any(|p| two(p) && one_card_short(p, cat)));
    out[243] = flag(two(mine) && rivals().any(two));

    let bank = mine.bank_value(cat);
    if let PendingDecision::PayDebt { payer, amount, paid, .. } = s.decision {
        if payer == me {
            let due = amount.saturating_sub(paid) as u32;
            let value = |&id: &u16| cat[id as usize].bank_value as u32;
            let assets = mine.total_payable_value(cat);
            out[244] = (due as f32 / bank.max(1) as f32).min(2.0);
            out[245] = flag(mine.bank.iter().any(|id| value(id) >= due));
            let table = mine.sets.iter().chain(&mine.buildings).flatten().filter(|_| bank < due);
            out[246] = least_overpay(due, mine.bank.iter().chain(table).map(value)) as f32 / 10.0;
            out[247] = assets.saturating_sub(due) as f32 / 35.0;
        }
    }
    for &creditor in &mine.debt_owed_to {
        out[248 + slot(creditor as usize)] += 1.0 / 3.0;
    }

    out[252] = if s.active_player == me { s.debts_due as f32 / 3.0 } else { 0.0 };
    let short = |c: Color| c.set_size().saturating_sub(mine.sets[c.idx()].len());
    let next = Color::ALL.into_iter().filter(|&c| !mine.is_complete_set(c, cat)).map(short).min();
    out[253] = next.unwrap_or(0) as f32 / 4.0;
    let rent = rivals().flat_map(|p| Color::ALL.map(|c| p.rent_for_color(c, s.ruleset, cat))).max().unwrap_or(0) as u32;
    out[254] = rent.saturating_sub(bank) as f32 / 15.0;
    out[255] = rival_deal_breaker(s, me);
}

/// As if every unseen card were equally likely to be in a rival's hand.
fn rival_deal_breaker(s: &GameState, me: usize) -> f32 {
    let mut seen = vec![false; s.catalog.len()];
    let tables = s.players.iter().flat_map(|p| p.bank.iter().chain(p.sets.iter().chain(&p.buildings).flatten()));
    s.discard_pile.iter().chain(&s.players[me].hand).chain(tables).for_each(|&id| seen[id as usize] = true);
    let hidden = |keep: &dyn Fn(CardKind) -> bool| s.catalog.iter().filter(|d| !seen[d.id as usize] && keep(d.kind)).count();
    let share = hidden(&|k| k == CardKind::DealBreaker) as f32 / hidden(&|_| true).max(1) as f32;
    let held: usize = (0..s.num_players).filter(|&o| o != me).map(|o| s.players[o].hand.len()).sum();
    1.0 - (1.0 - share).powi(held as i32)
}

/// One code per kind of card within each ruleset. The kinds only one ruleset has share codes with the other's.
pub fn card_bucket(kind: CardKind) -> u8 {
    match kind {
        CardKind::Property(_) => 1,
        CardKind::DualWild(..) => 2,
        CardKind::RainbowWild => 3,
        CardKind::Money(v @ 0..=5) => 3 + v.max(1),
        CardKind::Money(6..=10) => 9,
        CardKind::Money(_) => 10,
        CardKind::DualRent(..) => 11,
        CardKind::WildRent => 12,
        CardKind::DealBreaker => 13,
        CardKind::JustSayNo => 14,
        CardKind::PassGo | CardKind::PassGoGoGo => 15,
        CardKind::DebtCollector | CardKind::DualDoubleRent(..) => 16,
        CardKind::ItsMyBirthday | CardKind::WildDoubleRent => 17,
        CardKind::SlyDeal | CardKind::GoAgain => 18,
        CardKind::ForcedDeal | CardKind::Shack => 19,
        CardKind::House | CardKind::Yoink => 20,
        CardKind::Hotel | CardKind::ForcedDebt => 21,
        CardKind::DoubleTheRent | CardKind::Heist => 22,
        CardKind::UnfairTrade => 23,
        CardKind::TaxCollector => 24,
        CardKind::MarketCrash => 25,
        CardKind::SuperSlyDeal => 26,
        CardKind::Repossession => 27,
        CardKind::ToughLuck => 28,
    }
}

/// Codes for `me`'s action `a` in the pending decision.
///
/// `color_from` is the color a card leaves or a charge is based on, `color_to` the color it joins. A property in
/// hand that the action does not place shows its own colors.
pub fn encode_action_codes(s: &GameState, me: usize, a: Action) -> [u8; CODE_DIM] {
    let cat = &s.catalog;
    let mine = &s.players[me];
    let other = counterparty(s, me);
    let at = |ids: &[u16], i: u8| ids.get(i as usize).copied();
    let owned = |c: Color, i: u8| at(&mine.sets[c.idx()], i);
    let theirs = |c: Color, i: u8| other.and_then(|o| at(&s.players[o].sets[c.idx()], i));
    let mut card = action_card(s, a);
    let (mut from, mut to) = (None, None);
    let mut hits = attack_targets(s, a);
    let mut payee = None;
    let mut flags = 0u8;
    let mut raise = |on: bool, bit: u8| flags |= if on { bit } else { 0 };

    match a {
        Action::PlayProperty { color, .. }
        | Action::PlayHouse { color, .. }
        | Action::PlayHotel { color, .. }
        | Action::PlayShack { color, .. } => to = Some(color),
        Action::PlayRent { color, .. }
        | Action::PlaySlyDeal { color, .. }
        | Action::PlayDealBreaker { color, .. }
        | Action::PlaySuperSlyDeal { color, .. } => from = Some(color),
        Action::FlipWild { from_color, card_idx, to_color } => {
            card = owned(from_color, card_idx);
            (from, to) = (Some(from_color), Some(to_color));
            raise(mine.breaks_set(from_color, card_idx as usize, cat), BREAKS_MY_SET);
        }
        Action::PlayForcedDeal { my_color, target, target_color, .. } => {
            (from, to) = (Some(target_color), Some(my_color));
            payee = Some(target as usize);
            raise(mine.sets[my_color.idx()].len() == 1, LONE_PROPERTY);
        }
        Action::SettleDebt { debt_idx, .. } => payee = mine.debt_owed_to.get(debt_idx as usize).map(|&c| c as usize),
        Action::PayBank { bank_idx } => (payee, card) = (other, at(&mine.bank, bank_idx)),
        Action::PayBuilding { color, bld_idx } => {
            (payee, card, from) = (other, at(&mine.buildings[color.idx()], bld_idx), Some(color));
        }
        Action::PayProp { color, prop_idx } => {
            card = owned(color, prop_idx);
            (payee, from) = (other, Some(color));
            raise(mine.sets[color.idx()].len() == 1, LONE_PROPERTY);
            raise(mine.breaks_set(color, prop_idx as usize, cat), BREAKS_MY_SET);
        }
        Action::PickMarketCrashProp { color, prop_idx } => (card, from) = (theirs(color, prop_idx), Some(color)),
        Action::PickHeistCard { bank_idx } => card = other.and_then(|o| at(&s.players[o].bank, bank_idx)),
        Action::KeepTaxBank { bank_idx } => card = at(&mine.bank, bank_idx),
        Action::KeepRepossessionProp { color, prop_idx } => (card, from) = (owned(color, prop_idx), Some(color)),
        Action::AssignToPlayer { target } | Action::AssignWithoutShack { target } => {
            payee = Some(target as usize);
            match s.decision {
                PendingDecision::AssignTaxCard { card_id, .. } => card = Some(card_id),
                PendingDecision::AssignRepossessionCard { card_id, from_color, .. } => {
                    (card, from) = (Some(card_id), Some(from_color));
                }
                _ => {}
            }
        }
        _ => {}
    }

    let kind = card.map(|id| cat[id as usize].kind);
    if (from, to) == (None, None) {
        (from, to) = match kind {
            Some(CardKind::Property(c)) => (Some(c), None),
            Some(CardKind::DualWild(a, b) | CardKind::DualRent(a, b) | CardKind::DualDoubleRent(a, b)) => (Some(a), Some(b)),
            _ => (None, None),
        };
    }
    let reaction = matches!(a, Action::AcceptEffect | Action::PlayJsn { .. } | Action::PickMarketCrashProp { .. } | Action::PickHeistCard { .. });
    if let Some(o) = payee.or(other.filter(|_| reaction)) {
        hits[o] = true;
    }
    if let PendingDecision::PayDebt { payer, creditor, amount, paid } = s.decision {
        let mut after = public_table(s, me);
        // A Shack leaves with its last property and counts toward the bill.
        let value = after.hand_over(payer, creditor, a);
        raise(value >= amount.saturating_sub(paid) as u32, COVERS_DEBT);
        let sets = after.players[creditor].complete_sets_count(cat);
        let fills = sets > s.players[creditor].complete_sets_count(cat);
        raise(fills, COMPLETES_PAYEE_SET);
        raise(fills && sets >= 3, GIVES_PAYEE_WIN);
    } else if let Some(o) = payee {
        let ps = &s.players[o];
        if matches!(a, Action::SettleDebt { .. }) {
            // The creditor chooses the color when playing a debt gift.
            let fills = kind.is_some_and(|k| Color::ALL.into_iter().any(|c| {
                k.can_sit_on_color(c) && completes_with(ps, c, k, cat)
            }));
            raise(fills, COMPLETES_PAYEE_SET);
            raise(fills && ps.complete_sets_count(cat) >= 2, GIVES_PAYEE_WIN);
        } else if matches!(a, Action::PlayForcedDeal { .. })
            || matches!(s.decision, PendingDecision::AssignRepossessionCard { .. })
        {
            let mut after = public_table(s, me);
            after.step(a);
            if let Action::PlayForcedDeal { my_color, .. } = a {
                let broken = mine.is_complete_set(my_color, cat) && !after.players[me].is_complete_set(my_color, cat);
                raise(broken, BREAKS_MY_SET);
            }
            raise(after.players[o].complete_sets_count(cat) > ps.complete_sets_count(cat), COMPLETES_PAYEE_SET);
            raise(after.winner == Some(o), GIVES_PAYEE_WIN);
        }
    }
    raise(empties_hand(s, a), EMPTIES_HAND);
    let plays = matches!(s.decision, PendingDecision::MainTurn) && !matches!(a, Action::SettleDebt { .. }) && action_card(s, a).is_some();
    raise(plays && s.plays_left as usize <= cards_spent(s, a), LAST_PLAY);
    let answers = matches!(s.decision, PendingDecision::RespondJsn { jsn_count: 1.., .. });
    raise(answers && matches!(a, Action::PlayJsn { .. }), COUNTERS_JSN);

    let n = s.num_players;
    let mask = (0..n - 1).filter(|slot| hits[(me + slot + 1) % n]).fold(0u8, |m, slot| m | 1 << slot);
    let code = |c: Option<Color>| c.map_or(0, |c| c.idx() as u8 + 1);
    [mask, code(from), code(to), kind.map_or(0, card_bucket), flags]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cards::Ruleset;
    use crate::puzzles::Board;
    use crate::rng::Rng;
    use std::collections::HashMap;

    const TABLES: [(Ruleset, usize); 4] =
        [(Ruleset::Classic, 2), (Ruleset::Classic, 4), (Ruleset::NoMercy, 3), (Ruleset::NoMercy, 4)];

    fn walk(ruleset: Ruleset, players: usize, seed: u64, mut visit: impl FnMut(&GameState, &[Action], &mut Rng)) {
        let mut s = GameState::new(ruleset, players, seed);
        let mut rng = Rng::from_seed(seed + 100);
        for _ in 0..600 {
            let legal = s.legal_actions();
            if legal.is_empty() {
                return;
            }
            visit(&s, &legal, &mut rng);
            s.step(legal[rng.gen_range(legal.len())]);
        }
    }

    #[test]
    fn v2_inputs_extend_v1_and_never_read_hidden_cards() {
        for (ruleset, players) in TABLES {
            for seed in 1..=4 {
                walk(ruleset, players, seed, |s, legal, rng| {
                    let me = s.decision_player();
                    let (mut old, mut new, mut blind) = ([0.0; OBS_DIM], [0.0; OBS_DIM], [0.0; OBS_DIM]);
                    encode_obs(s, me, &mut old);
                    encode_obs_v2(s, me, &mut new);
                    let other = s.determinize(me, rng);
                    encode_obs_v2(&other, me, &mut blind);
                    assert_eq!(old[..OBS_V1_USED], new[..OBS_V1_USED]);
                    assert!(old[OBS_V1_USED..].iter().all(|&x| x == 0.0));
                    assert_eq!(new, blind);
                    assert!(new.iter().all(|x| x.is_finite() && x.abs() <= 8.0), "{new:?}");
                    for &a in legal {
                        let code = encode_action_codes(s, me, a);
                        assert_eq!(code, encode_action_codes(&other, me, a));
                        assert!((code[0] as usize) < 1 << (players - 1), "{a:?} {code:?}");
                        assert!((code[1] as usize) < COLOR_CODES && (code[2] as usize) < COLOR_CODES);
                        assert!((code[3] as usize) < CARD_BUCKETS);
                    }
                });
            }
        }
    }

    #[test]
    fn swap_flags_match_both_boards_after_the_exchange() {
        use CardKind::{DualWild, ForcedDeal};
        use Color::*;
        for (browns, target_color) in [(1, Brown), (2, Brown), (2, Green)] {
            let swap = Action::PlayForcedDeal {
                hand_idx: 0, my_color: Brown, my_card_idx: 0, target: 1,
                target_color, target_card_idx: 0,
            };
            let mut s = Board::new(Ruleset::Classic, 2)
                .hand(0, &[ForcedDeal]).props(0, Brown, browns)
                .props(1, Red, 3).props(1, Yellow, 3).props(1, Green, 1)
                .group(1, Brown, &[DualWild(LightBlue, Brown)]).done();
            assert!(s.legal_actions().contains(&swap));
            let code = encode_action_codes(&s, 0, swap)[4];
            let full = s.players[0].is_complete_set(Brown, &s.catalog);
            let sets = s.players[1].complete_sets_count(&s.catalog);
            s.step(swap);
            let broken = full && !s.players[0].is_complete_set(Brown, &s.catalog);
            assert_eq!(code & BREAKS_MY_SET != 0, broken);
            assert_eq!(code & COMPLETES_PAYEE_SET != 0, s.players[1].complete_sets_count(&s.catalog) > sets);
            assert_eq!(code & GIVES_PAYEE_WIN != 0, s.winner == Some(1));
        }
    }

    #[test]
    fn transferred_wild_can_give_the_payee_a_win_in_another_color() {
        use CardKind::{DualWild, ForcedDeal};
        use Color::*;
        let mut s = Board::new(Ruleset::Classic, 2)
            .hand(0, &[ForcedDeal]).group(0, LightBlue, &[DualWild(LightBlue, Brown)])
            .props(1, Red, 3).props(1, Yellow, 3).props(1, Brown, 1).props(1, Green, 1).done();
        let swap = Action::PlayForcedDeal {
            hand_idx: 0, my_color: LightBlue, my_card_idx: 0, target: 1,
            target_color: Green, target_card_idx: 0,
        };
        assert!(s.legal_actions().contains(&swap));
        let code = encode_action_codes(&s, 0, swap)[4];
        s.step(swap);
        assert!(s.players[1].is_complete_set(Brown, &s.catalog));
        assert_eq!(s.winner, Some(1));
        assert_eq!(code & (COMPLETES_PAYEE_SET | GIVES_PAYEE_WIN), COMPLETES_PAYEE_SET | GIVES_PAYEE_WIN);
    }

    #[test]
    fn only_flips_that_leave_the_source_incomplete_break_a_set() {
        use Color::*;
        for count in [1, 2] {
            let mut s = Board::new(Ruleset::Classic, 2)
                .group(0, Brown, &[CardKind::RainbowWild]).props(0, Brown, count)
                .props(0, Utility, 1).done();
            let a = Action::FlipWild { from_color: Brown, card_idx: 0, to_color: Utility };
            assert!(s.legal_actions().contains(&a));
            let code = encode_action_codes(&s, 0, a)[4];
            s.step(a);
            assert_eq!(code & BREAKS_MY_SET != 0, !s.players[0].is_complete_set(Brown, &s.catalog));
        }
    }

    #[test]
    fn a_hidden_counter_never_changes_the_unblocked_prediction() {
        use crate::features::{encode_action, ACT_DIM};
        use CardKind::*;
        use Color::*;
        let mut s = Board::new(Ruleset::Classic, 3)
            .hand(0, &[SlyDeal, ForcedDeal]).props(0, DarkBlue, 2).props(0, Utility, 2)
            .props(0, Brown, 1).props(0, Green, 1)
            .group(1, LightBlue, &[DualWild(LightBlue, Brown)])
            .hand(1, &[Money(1)]).hand(2, &[JustSayNo]).done();
        let view = |s: &GameState| {
            let mut obs = [0.0; OBS_DIM];
            encode_obs_v2(s, 0, &mut obs);
            let actions: Vec<_> = s.legal_actions().into_iter().map(|a| {
                let mut features = [0.0; ACT_DIM];
                encode_action(s, 0, a, &mut features);
                (features, encode_action_codes(s, 0, a))
            }).collect();
            (obs, actions)
        };
        let before = view(&s);
        let (left, right) = s.players.split_at_mut(2);
        std::mem::swap(&mut left[1].hand, &mut right[0].hand);
        assert_eq!(before, view(&s));
    }

    #[test]
    fn every_kind_of_card_has_its_own_bucket() {
        for ruleset in [Ruleset::Classic, Ruleset::NoMercy] {
            let mut seen: HashMap<u8, std::mem::Discriminant<CardKind>> = HashMap::new();
            let mut money = HashMap::new();
            for def in GameState::new(ruleset, 2, 1).catalog.iter() {
                let bucket = card_bucket(def.kind);
                assert!((1..CARD_BUCKETS as u8).contains(&bucket));
                assert_eq!(*seen.entry(bucket).or_insert(std::mem::discriminant(&def.kind)), std::mem::discriminant(&def.kind));
                if let CardKind::Money(v) = def.kind {
                    assert_eq!(*money.entry(bucket).or_insert(v), v);
                }
            }
        }
    }

    #[test]
    fn payments_name_the_payee_and_what_the_card_does() {
        let mut s = GameState::new(Ruleset::Classic, 3, 4);
        let mut take = |kind: CardKind| {
            let id = s.catalog.iter().find(|d| d.kind == kind).unwrap().id;
            s.draw_pile.retain(|&x| x != id);
            s.players.iter_mut().for_each(|p| p.hand.retain(|&x| x != id));
            id
        };
        let (brown, five, one) = (take(CardKind::Property(Color::Brown)), take(CardKind::Money(5)), take(CardKind::Money(1)));
        let blue = take(CardKind::Property(Color::DarkBlue));
        s.players[1].sets[Color::Brown.idx()].push(brown);
        s.players[1].bank = vec![one, five];
        s.players[1].sets[Color::DarkBlue.idx()].push(blue);
        let second = s.catalog.iter().find(|d| d.kind == CardKind::Property(Color::Brown) && d.id != brown).unwrap().id;
        s.players.iter_mut().for_each(|p| p.hand.retain(|&x| x != second));
        s.draw_pile.retain(|&x| x != second);
        s.players[0].sets[Color::Brown.idx()].push(second);
        s.decision = PendingDecision::PayDebt { payer: 1, creditor: 0, amount: 3, paid: 0 };

        let code = |a| encode_action_codes(&s, 1, a);
        let brown_code = Color::Brown.idx() as u8 + 1;
        assert_eq!(code(Action::PayBank { bank_idx: 0 }), [2, 0, 0, 4, 0]);
        assert_eq!(code(Action::PayBank { bank_idx: 1 }), [2, 0, 0, 8, COVERS_DEBT]);
        assert_eq!(code(Action::PayProp { color: Color::Brown, prop_idx: 0 }), [2, brown_code, 0, 1, LONE_PROPERTY | COMPLETES_PAYEE_SET]);
        let mut obs = [0.0; OBS_DIM];
        encode_obs_v2(&s, 1, &mut obs);
        assert_eq!(obs[226..230], [0.0, 1.0, 0.0, 0.0]);
        assert_eq!(obs[244..247], [0.5, 1.0, 0.2]);
        assert_eq!(least_overpay(3, [2, 2].into_iter()), 1);
        assert_eq!(least_overpay(9, [2, 2].into_iter()), 0);
    }

    /// Your code for the first legal move that `pick` accepts.
    fn flags(s: &GameState, pick: impl Fn(Action) -> bool) -> u8 {
        let a = s.legal_actions().into_iter().find(|&a| pick(a)).expect("a legal move");
        encode_action_codes(s, 0, a)[4]
    }

    #[test]
    fn a_shack_that_leaves_with_its_property_helps_cover_the_debt() {
        for (amount, cards, covers) in [(5, 1, true), (7, 1, true), (8, 1, false), (5, 2, false), (4, 2, true)] {
            let board = Board::new(Ruleset::NoMercy, 2).props(0, Color::Green, cards).shack(0, Color::Green);
            let mut s = board.bank(0, &[CardKind::Money(10)]).done();
            s.active_player = 1;
            s.decision = PendingDecision::PayDebt { payer: 0, creditor: 1, amount, paid: 0 };
            let code = flags(&s, |a| matches!(a, Action::PayProp { .. }));
            assert_eq!(code & COVERS_DEBT != 0, covers, "{amount} {cards}");
        }
    }

    #[test]
    fn only_a_classic_double_takes_a_second_card_and_a_second_play() {
        let rent = |double: u8| move |a: Action| matches!(a, Action::PlayRent { double_count, .. } if double_count == double);
        let (pair, both) = (CardKind::DualRent(Color::Red, Color::Yellow), LAST_PLAY | EMPTIES_HAND);
        for (plays, plain, doubled) in [(3, 0, EMPTIES_HAND), (2, 0, both), (1, LAST_PLAY, 0)] {
            let s = Board::new(Ruleset::Classic, 2).props(0, Color::Red, 1).hand(0, &[pair, CardKind::DoubleTheRent]).turn(12, plays).done();
            assert_eq!(flags(&s, rent(0)) & both, plain, "{plays}");
            if plays > 1 {
                assert_eq!(flags(&s, rent(1)) & both, doubled, "{plays}");
            }
        }
        for (plays, spare, want) in [(2, 0, EMPTIES_HAND), (1, 0, both), (2, 1, 0), (1, 1, LAST_PLAY)] {
            let board = Board::new(Ruleset::NoMercy, 2).props(0, Color::Red, 1).hand(0, &[CardKind::WildDoubleRent]);
            let s = board.hand(0, &vec![CardKind::JustSayNo; spare]).turn(12, plays).done();
            assert_eq!(flags(&s, rent(1)) & both, want, "{plays} {spare}");
        }
    }
}
