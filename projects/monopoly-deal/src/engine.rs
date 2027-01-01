//! Legal move generation and exact state transitions for Classic and No Mercy.

use crate::apex::mix;
use crate::card_list::CardList;
use crate::cards::{CardCategory, CardKind, Color, Ruleset};
use crate::state::{
    Action, Continuation, Flip, GameState, PendingDecision, PendingEffect, MAX_FLIPS_PER_TURN, MAX_TURNS,
};

impl GameState {
    /// Generates all legal actions for `self.decision_player()`.
    pub fn legal_actions(&self) -> Vec<Action> {
        if self.is_terminal() {
            return Vec::new();
        }
        let mut out = Vec::with_capacity(32);
        self.legal_actions_into(&mut out);
        out
    }

    /// `legal_actions` written over `out`, so a playout can reuse one list.
    pub(crate) fn legal_actions_into(&self, out: &mut Vec<Action>) {
        out.clear();
        if self.is_terminal() {
            return;
        }
        match &self.decision {
            PendingDecision::MainTurn => self.gen_main_turn_actions(out),
            PendingDecision::RespondJsn { whose_turn, .. } => {
                out.push(Action::AcceptEffect);
                if let Some(idx) = self.players[*whose_turn]
                    .hand
                    .iter()
                    .position(|&id| self.catalog[id as usize].kind == CardKind::JustSayNo)
                {
                    out.push(Action::PlayJsn {
                        hand_idx: idx as u8,
                    });
                }
            }
            PendingDecision::PayDebt { payer, .. } => {
                let ps = &self.players[*payer];
                for (i, _) in ps.bank.iter().enumerate() {
                    out.push(Action::PayBank { bank_idx: i as u8 });
                }
                for c in Color::ALL {
                    for (i, &id) in ps.sets[c.idx()].iter().enumerate() {
                        if self.catalog[id as usize].bank_value > 0 {
                            out.push(Action::PayProp {
                                color: c,
                                prop_idx: i as u8,
                            });
                        }
                    }
                    let has_hotel = self.ruleset == Ruleset::Classic
                        && ps.count_buildings(c, CardKind::House, &self.catalog)
                            <= ps.count_buildings(c, CardKind::Hotel, &self.catalog);
                    for (i, &bid) in ps.buildings[c.idx()].iter().enumerate() {
                        if has_hotel && self.catalog[bid as usize].kind == CardKind::House {
                            continue;
                        }
                        out.push(Action::PayBuilding {
                            color: c,
                            bld_idx: i as u8,
                        });
                    }
                }
            }
            PendingDecision::ChooseMarketCrashPick { victim, .. } => {
                let v = &self.players[*victim];
                for c in Color::ALL {
                    for (i, _) in v.sets[c.idx()].iter().enumerate() {
                        out.push(Action::PickMarketCrashProp {
                            color: c,
                            prop_idx: i as u8,
                        });
                    }
                }
            }
            PendingDecision::ChooseHeistPick { victim, .. } => {
                let bank = &self.players[*victim].bank;
                let value = |id: u16| self.catalog[id as usize].bank_value;
                for (i, &id) in bank.iter().enumerate() {
                    if !bank[..i].iter().any(|&earlier| value(earlier) == value(id)) {
                        out.push(Action::PickHeistCard { bank_idx: i as u8 });
                    }
                }
            }
            PendingDecision::ChooseTaxKeep { victim, .. } => {
                let v = &self.players[*victim];
                for (i, _) in v.bank.iter().enumerate() {
                    out.push(Action::KeepTaxBank { bank_idx: i as u8 });
                }
            }
            PendingDecision::AssignTaxCard { victim, .. }
            | PendingDecision::AssignRepossessionCard { victim, .. } => {
                for p in 0..self.num_players {
                    if p != *victim {
                        out.push(Action::AssignToPlayer { target: p as u8 });
                    }
                }
                if let PendingDecision::AssignRepossessionCard { from_color, remaining, shacks, .. } =
                    &self.decision
                {
                    let shacks_left = shacks.iter().filter(|(c, _)| c == from_color).count();
                    let cards_left = remaining.iter().filter(|(c, _)| c == from_color).count();
                    if shacks_left > 0 && cards_left >= shacks_left {
                        for p in (0..self.num_players).filter(|p| p != victim) {
                            out.push(Action::AssignWithoutShack { target: p as u8 });
                        }
                    }
                }
            }
            PendingDecision::ChooseRepossessionKeep { victim, .. } => {
                let v = &self.players[*victim];
                for c in Color::ALL {
                    for (i, _) in v.sets[c.idx()].iter().enumerate() {
                        out.push(Action::KeepRepossessionProp {
                            color: c,
                            prop_idx: i as u8,
                        });
                    }
                }
            }
            PendingDecision::DebtCardPlay {
                creditor, card_id, ..
            } => {
                self.gen_single_card_play_actions(*creditor, *card_id, 0, true, out);
                // Fallback: if no specific action was legal (e.g. DealBreaker when no complete sets),
                // banking is always legal for non-properties, and properties always have PlayProperty.
                if out.is_empty() {
                    out.push(Action::BankCard { hand_idx: 0 });
                }
            }
            PendingDecision::Discard { player } => {
                let hand = &self.players[*player].hand;
                for i in 0..hand.len() {
                    out.push(Action::DiscardCard { hand_idx: i as u8 });
                }
            }
        }
    }

    fn gen_main_turn_actions(&self, out: &mut Vec<Action>) {
        let p = self.active_player;
        let ps = &self.players[p];

        // No Mercy mandatory debt settlement BEFORE any normal plays!
        if self.ruleset == Ruleset::NoMercy
            && self.debts_due > 0
            && self.plays_left > 0
            && !ps.hand.is_empty()
        {
            // Deduplicate by unique creditor to keep branching tight while preserving full choice
            let mut seen_cred = [false; 5];
            for (d_idx, &cred) in ps.debt_owed_to.iter().take(self.debts_due as usize).enumerate() {
                if seen_cred[cred as usize] {
                    continue;
                }
                seen_cred[cred as usize] = true;
                for h_idx in 0..ps.hand.len() {
                    out.push(Action::SettleDebt {
                        hand_idx: h_idx as u8,
                        debt_idx: d_idx as u8,
                    });
                }
            }
            // Moving a wild is not playing a card, so a debt does not stop it.
            self.gen_flips(out);
            return;
        }

        // Ending turn is always legal once debt obligations are settled (or no hand/plays left).
        out.push(Action::EndTurn);

        self.gen_flips(out);

        if self.plays_left == 0 {
            return;
        }

        for (h_idx, &card_id) in ps.hand.iter().enumerate() {
            self.gen_single_card_play_actions(p, card_id, h_idx as u8, false, out);
        }
    }

    /// Free wild moves, to any color the card may stand for.
    fn gen_flips(&self, out: &mut Vec<Action>) {
        if self.flips_left == 0 {
            return;
        }
        let p = self.active_player;
        for from_color in Color::ALL {
            for (idx, &id) in self.players[p].sets[from_color.idx()].iter().enumerate() {
                let kind = self.catalog[id as usize].kind;
                if !matches!(kind, CardKind::DualWild(_, _) | CardKind::RainbowWild) {
                    continue;
                }
                for to_color in Color::ALL {
                    if to_color != from_color
                        && kind.can_sit_on_color(to_color)
                        && self.flip_keeps_shacks(p, from_color, to_color)
                    {
                        out.push(Action::FlipWild { from_color, card_idx: idx as u8, to_color });
                    }
                }
            }
        }
    }

    /// Same value for the same kinds of cards on the same colors, in any order.
    pub(crate) fn layout_key(&self, p: usize) -> u64 {
        let ps = &self.players[p];
        let on = |c: Color| ps.sets[c.idx()].iter().chain(&ps.buildings[c.idx()]).map(move |&id| self.place_key(id, c));
        Color::ALL.into_iter().flat_map(on).fold(0, u64::wrapping_add)
    }

    /// One card's share of the `layout_key`.
    fn place_key(&self, id: u16, on: Color) -> u64 {
        let kind = self.catalog[id as usize].kind;
        let [a, b] = kind.valid_colors().map(|v| v.map_or(15, |v| v.idx() as u64));
        mix((on.idx() as u64) << 16 | (kind.bucket() as u64) << 8 | a << 4 | b)
    }

    /// Whether this wild move is wasted motion: it brings back a layout the player has already left, or moves
    /// on a wild that could have gone straight there. Making a set the player has not had since is never waste.
    pub fn retraces(&self, a: Action) -> bool {
        let Action::FlipWild { from_color, card_idx, .. } = a else { return false };
        let Some(most) = self.flip_trail.iter().map(|f| f.sets).max() else { return false };
        let p = self.active_player;
        let mut next = self.clone();
        next.step(a);
        let sets = |s: &GameState| s.players[p].complete_sets_count(&s.catalog);
        if sets(&next) > sets(self).max(most) {
            return false;
        }
        let here = self.place_key(self.players[p].sets[from_color.idx()][card_idx as usize], from_color);
        let there = next.layout_key(p);
        self.flip_trail.iter().any(|f| f.left == there || f.placed == here)
    }

    /// First move of a line of wild moves alone that wins on the spot.
    pub fn winning_flip(&self) -> Option<Action> {
        fn wins(s: &GameState, depth: usize) -> Option<Action> {
            let mut flips = Vec::new();
            s.gen_flips(&mut flips);
            let after = |a: Action| {
                let mut next = s.clone();
                next.step(a);
                next
            };
            flips.iter().copied().find(|&a| after(a).winner == Some(s.active_player)).or_else(|| {
                (depth > 1)
                    .then(|| flips.iter().copied().find(|&a| wins(&after(a), depth - 1).is_some()))
                    .flatten()
            })
        }
        let sets = self.players[self.active_player].complete_sets_count(&self.catalog);
        if sets == 0 {
            return None;
        }
        wins(self, 2)
    }

    fn gen_single_card_play_actions(
        &self,
        p: usize,
        card_id: u16,
        hand_idx: u8,
        is_debt_gift: bool,
        out: &mut Vec<Action>,
    ) {
        let def = self.catalog[card_id as usize];
        let ps = &self.players[p];

        // Any non-property card can be banked.
        if def.kind.can_bank() {
            out.push(Action::BankCard { hand_idx });
        }

        match def.kind {
            CardKind::Money(_) => {}
            CardKind::Property(c) => {
                out.push(Action::PlayProperty { hand_idx, color: c });
            }
            CardKind::DualWild(a, b) => {
                out.push(Action::PlayProperty { hand_idx, color: a });
                out.push(Action::PlayProperty { hand_idx, color: b });
            }
            CardKind::RainbowWild => {
                out.extend(Color::ALL.map(|color| Action::PlayProperty { hand_idx, color }));
            }
            CardKind::PassGo | CardKind::PassGoGoGo => {
                out.push(Action::PlayPassGo { hand_idx });
            }
            CardKind::GoAgain => {
                if !is_debt_gift {
                    out.push(Action::PlayGoAgain { hand_idx });
                }
            }
            CardKind::House => {
                for c in Color::ALL {
                    if c.allows_classic_buildings()
                        && ps.has_room_for(c, CardKind::House, &self.catalog)
                    {
                        out.push(Action::PlayHouse { hand_idx, color: c });
                    }
                }
            }
            CardKind::Hotel => {
                for c in Color::ALL {
                    if c.allows_classic_buildings()
                        && ps.is_complete_set(c, &self.catalog)
                        && ps.count_buildings(c, CardKind::Hotel, &self.catalog)
                            < ps.count_buildings(c, CardKind::House, &self.catalog)
                    {
                        out.push(Action::PlayHotel { hand_idx, color: c });
                    }
                }
            }
            CardKind::Shack => {
                for c in Color::ALL {
                    if ps.has_room_for(c, CardKind::Shack, &self.catalog) {
                        out.push(Action::PlayShack { hand_idx, color: c });
                    }
                }
            }
            CardKind::DualRent(a, b) => {
                let dtr_avail = if !is_debt_gift && self.ruleset == Ruleset::Classic {
                    let count = ps
                        .hand
                        .iter()
                        .filter(|&&id| self.catalog[id as usize].kind == CardKind::DoubleTheRent)
                        .count();
                    count.min((self.plays_left.saturating_sub(1)) as usize).min(2) as u8
                } else {
                    0
                };
                for c in [a, b] {
                    if ps.rent_for_color(c, self.ruleset, &self.catalog) > 0 {
                        for d in 0..=dtr_avail {
                            out.push(Action::PlayRent {
                                hand_idx,
                                color: c,
                                target: None,
                                double_count: d,
                            });
                        }
                    }
                }
            }
            CardKind::DualDoubleRent(a, b) => {
                for c in [a, b] {
                    if ps.rent_for_color(c, self.ruleset, &self.catalog) > 0 {
                        out.push(Action::PlayRent {
                            hand_idx,
                            color: c,
                            target: None,
                            double_count: 1,
                        });
                    }
                }
            }
            CardKind::WildRent | CardKind::WildDoubleRent => {
                let is_builtin_double = def.kind == CardKind::WildDoubleRent;
                let dtr_avail = if !is_debt_gift && self.ruleset == Ruleset::Classic {
                    let count = ps
                        .hand
                        .iter()
                        .filter(|&&id| self.catalog[id as usize].kind == CardKind::DoubleTheRent)
                        .count();
                    count.min((self.plays_left.saturating_sub(1)) as usize).min(2) as u8
                } else {
                    0
                };
                for c in Color::ALL {
                    if ps.rent_for_color(c, self.ruleset, &self.catalog) > 0 {
                        if self.ruleset == Ruleset::NoMercy {
                            out.push(Action::PlayRent {
                                hand_idx,
                                color: c,
                                target: None,
                                double_count: is_builtin_double as u8,
                            });
                            continue;
                        }
                        for t in 0..self.num_players {
                            if t == p {
                                continue;
                            }
                            for d in 0..=dtr_avail {
                                out.push(Action::PlayRent {
                                    hand_idx,
                                    color: c,
                                    target: Some(t as u8),
                                    double_count: d,
                                });
                            }
                        }
                    }
                }
            }
            CardKind::DebtCollector => {
                for t in 0..self.num_players {
                    if t != p {
                        out.push(Action::PlayDebtCollector {
                            hand_idx,
                            target: t as u8,
                        });
                    }
                }
            }
            CardKind::ItsMyBirthday => {
                out.push(Action::PlayBirthday { hand_idx });
            }
            CardKind::SlyDeal => {
                for t in 0..self.num_players {
                    if t == p {
                        continue;
                    }
                    let ts = &self.players[t];
                    for c in Color::ALL {
                        // Deduplicate identical card kinds within same color group
                        let mut seen_kind: Vec<CardKind> = Vec::new();
                        for ci in ts.loose_indices(c, &self.catalog) {
                            let id = ts.sets[c.idx()][ci];
                            let k = self.catalog[id as usize].kind;
                            if !seen_kind.contains(&k) {
                                seen_kind.push(k);
                                out.push(Action::PlaySlyDeal {
                                    hand_idx,
                                    target: t as u8,
                                    color: c,
                                    card_idx: ci as u8,
                                });
                            }
                        }
                    }
                }
            }
            CardKind::ForcedDeal => {
                let mut my_props: Vec<(Color, u8, CardKind)> = Vec::new();
                for mc in Color::ALL {
                    let mut seen_kind: Vec<CardKind> = Vec::new();
                    for (mi, &id) in ps.sets[mc.idx()].iter().enumerate() {
                        let k = self.catalog[id as usize].kind;
                        if !seen_kind.contains(&k) {
                            seen_kind.push(k);
                            my_props.push((mc, mi as u8, k));
                        }
                    }
                }
                if !my_props.is_empty() {
                    for t in 0..self.num_players {
                        if t == p {
                            continue;
                        }
                        let ts = &self.players[t];
                        for tc in Color::ALL {
                            let mut seen_kind: Vec<CardKind> = Vec::new();
                            for ti in ts.loose_indices(tc, &self.catalog) {
                                let id = ts.sets[tc.idx()][ti];
                                let k = self.catalog[id as usize].kind;
                                if !seen_kind.contains(&k) {
                                    seen_kind.push(k);
                                    for &(mc, mi, mk) in &my_props {
                                        if mk == k && mc == tc {
                                            continue;
                                        }
                                        out.push(Action::PlayForcedDeal {
                                            hand_idx,
                                            my_color: mc,
                                            my_card_idx: mi,
                                            target: t as u8,
                                            target_color: tc,
                                            target_card_idx: ti as u8,
                                        });
                                    }
                                }
                            }
                        }
                    }
                }
            }
            CardKind::DealBreaker => {
                for t in 0..self.num_players {
                    if t == p {
                        continue;
                    }
                    for c in Color::ALL {
                        if self.players[t].is_complete_set(c, &self.catalog) {
                            out.push(Action::PlayDealBreaker {
                                hand_idx,
                                target: t as u8,
                                color: c,
                            });
                        }
                    }
                }
            }
            CardKind::JustSayNo | CardKind::DoubleTheRent => {
                // Only played reactively or bundled with Rent (or banked, already added).
            }
            // No Mercy Actions
            CardKind::Yoink => {
                for t in 0..self.num_players {
                    if t != p {
                        out.push(Action::PlayYoink {
                            hand_idx,
                            target: t as u8,
                        });
                    }
                }
            }
            CardKind::ForcedDebt => {
                for (t, opp) in self.players.iter().enumerate() {
                    if t != p && opp.debt_chips_available > 0 {
                        out.push(Action::PlayForcedDebt {
                            hand_idx,
                            target: t as u8,
                        });
                    }
                }
            }
            CardKind::Heist => {
                if (0..self.num_players).any(|t| t != p && !self.players[t].bank.is_empty()) {
                    out.push(Action::PlayHeist { hand_idx });
                }
            }
            CardKind::UnfairTrade => {
                for t in 0..self.num_players {
                    if t != p && !ps.bank.is_empty() {
                        out.push(Action::PlayUnfairTrade {
                            hand_idx,
                            target: t as u8,
                        });
                    }
                }
            }
            CardKind::TaxCollector => {
                for (t, opp) in self.players.iter().enumerate() {
                    if t != p && opp.bank.len() >= 2 {
                        out.push(Action::PlayTaxCollector {
                            hand_idx,
                            target: t as u8,
                        });
                    }
                }
            }
            CardKind::MarketCrash => {
                if (0..self.num_players).any(|t| t != p && self.players[t].total_properties() > 0) {
                    out.push(Action::PlayMarketCrash { hand_idx });
                }
            }
            CardKind::SuperSlyDeal => {
                for c in Color::ALL {
                    let any_opp_has = (0..self.num_players)
                        .any(|t| t != p && self.player_has_super_sly_match(t, c));
                    if any_opp_has {
                        out.push(Action::PlaySuperSlyDeal { hand_idx, color: c });
                    }
                }
            }
            CardKind::Repossession => {
                for (t, opp) in self.players.iter().enumerate() {
                    if t != p && opp.total_properties() >= 2 {
                        out.push(Action::PlayRepossession {
                            hand_idx,
                            target: t as u8,
                        });
                    }
                }
            }
            CardKind::ToughLuck => {
                for (t, opp) in self.players.iter().enumerate() {
                    if t != p && !opp.hand.is_empty() {
                        for cat in [
                            CardCategory::Property,
                            CardCategory::Action,
                            CardCategory::Money,
                        ] {
                            out.push(Action::PlayToughLuck {
                                hand_idx,
                                target: t as u8,
                                category: cat,
                            });
                        }
                    }
                }
            }
        }
    }

    /// Applies a legal action and advances the state machine until the next decision or terminal state.
    pub fn step(&mut self, action: Action) {
        if self.is_terminal() {
            return;
        }
        let dec = std::mem::replace(&mut self.decision, PendingDecision::MainTurn);
        match dec {
            PendingDecision::MainTurn => self.step_main_turn(action),
            PendingDecision::DebtCardPlay {
                creditor,
                debtor: _,
                card_id,
            } => self.step_debt_card_play(creditor, card_id, action),
            PendingDecision::RespondJsn {
                attacker,
                defender,
                whose_turn,
                jsn_count,
                passed,
                effect,
            } => match action {
                Action::PlayJsn { hand_idx } => {
                    let id = self.players[whose_turn].hand.remove(hand_idx as usize);
                    self.public_memory.record_jsn_played(whose_turn, id);
                    self.discard_pile.push(id);
                    self.telemetry.jsn_played += 1;
                    self.charge_jsn_play(whose_turn);
                    self.offer_jsn(attacker, defender, jsn_count + 1, 1 << whose_turn, effect);
                }
                _ => self.offer_jsn(attacker, defender, jsn_count, passed | 1 << whose_turn, effect),
            },
            PendingDecision::PayDebt {
                payer,
                creditor,
                amount,
                paid,
            } => self.step_pay_debt(payer, creditor, amount, paid, action),
            PendingDecision::ChooseMarketCrashPick { attacker, victim } => {
                if let Action::PickMarketCrashProp { color, prop_idx } = action {
                    self.transfer_property(victim, color, prop_idx as usize, attacker);
                    self.check_win_and_continue();
                }
            }
            PendingDecision::ChooseHeistPick { attacker, victim } => {
                if let Action::PickHeistCard { bank_idx } = action {
                    let stolen = self.players[victim].bank.remove(bank_idx as usize);
                    self.players[attacker].bank.push(stolen);
                    self.check_win_and_continue();
                }
            }
            PendingDecision::ChooseTaxKeep { attacker, victim } => {
                if let Action::KeepTaxBank { bank_idx } = action {
                    let kept = self.players[victim].bank.remove(bank_idx as usize);
                    let mut rest = std::mem::take(&mut self.players[victim].bank);
                    self.players[victim].bank.push(kept);
                    if self.num_players == 2 {
                        self.players[attacker].bank.append(&mut rest);
                        self.check_win_and_continue();
                    } else if let Some(first) = rest.pop() {
                        self.decision = PendingDecision::AssignTaxCard {
                            victim,
                            card_id: first,
                            remaining: rest,
                        };
                    } else {
                        self.check_win_and_continue();
                    }
                }
            }
            PendingDecision::AssignTaxCard {
                victim,
                card_id,
                mut remaining,
            } => {
                if let Action::AssignToPlayer { target } = action {
                    self.players[target as usize].bank.push(card_id);
                    if let Some(next_id) = remaining.pop() {
                        self.decision = PendingDecision::AssignTaxCard {
                            victim,
                            card_id: next_id,
                            remaining,
                        };
                    } else {
                        self.check_win_and_continue();
                    }
                }
            }
            PendingDecision::ChooseRepossessionKeep { attacker, victim } => {
                if let Action::KeepRepossessionProp { color, prop_idx } = action {
                    let kept = self.players[victim].sets[color.idx()].remove(prop_idx as usize);
                    let mut rest_props: Vec<(Color, u16)> = Vec::new();
                    let mut shacks: Vec<(Color, u16)> = Vec::new();
                    for c in Color::ALL {
                        let cards = std::mem::take(&mut self.players[victim].sets[c.idx()]);
                        if !cards.is_empty() {
                            shacks.extend(
                                std::mem::take(&mut self.players[victim].buildings[c.idx()]).into_iter().map(|id| (c, id)),
                            );
                        }
                        rest_props.extend(cards.into_iter().map(|id| (c, id)));
                    }
                    self.players[victim].sets[color.idx()].push(kept);

                    if self.num_players == 2 {
                        for (c, id) in rest_props {
                            self.give_repossessed(attacker, c, id, &mut shacks, true);
                        }
                        self.check_win_and_continue();
                    } else if let Some((from_color, card_id)) = rest_props.pop() {
                        self.decision = PendingDecision::AssignRepossessionCard {
                            victim,
                            card_id,
                            from_color,
                            remaining: rest_props,
                            shacks,
                        };
                    } else {
                        self.check_win_and_continue();
                    }
                }
            }
            PendingDecision::AssignRepossessionCard {
                victim,
                card_id,
                from_color,
                mut remaining,
                mut shacks,
            } => {
                if let Action::AssignToPlayer { target } | Action::AssignWithoutShack { target } = action {
                    let with_shack = matches!(action, Action::AssignToPlayer { .. });
                    self.give_repossessed(target as usize, from_color, card_id, &mut shacks, with_shack);
                    if let Some((from_color, card_id)) = remaining.pop() {
                        self.decision = PendingDecision::AssignRepossessionCard {
                            victim,
                            card_id,
                            from_color,
                            remaining,
                            shacks,
                        };
                        // Keep undistributed properties and Shacks accounted for even on a win.
                        self.check_immediate_win();
                    } else {
                        self.check_win_and_continue();
                    }
                }
            }
            PendingDecision::Discard { player } => {
                if let Action::DiscardCard { hand_idx } = action {
                    let id = self.players[player].hand.remove(hand_idx as usize);
                    self.public_memory.forget_card(player, id);
                    self.discard_pile.push(id);
                    if self.players[player].hand.len() <= 7 {
                        if matches!(
                            self.continuations.last(),
                            Some(Continuation::GoAgain { .. })
                        ) {
                            if let Some(Continuation::GoAgain { player: next_p }) =
                                self.continuations.pop()
                            {
                                self.start_turn_for(next_p);
                            }
                        } else {
                            self.advance_to_next_player();
                        }
                    } else {
                        self.decision = PendingDecision::Discard { player };
                    }
                }
            }
        }
    }

    fn step_main_turn(&mut self, action: Action) {
        let p = self.active_player;
        match action {
            Action::EndTurn => {
                if self.players[p].hand.len() > 7 {
                    self.decision = PendingDecision::Discard { player: p };
                } else {
                    self.advance_to_next_player();
                }
            }
            Action::FlipWild {
                from_color,
                card_idx,
                to_color,
            } => {
                let id = self.players[p].sets[from_color.idx()][card_idx as usize];
                self.flip_trail.push(Flip {
                    left: self.layout_key(p),
                    sets: self.players[p].complete_sets_count(&self.catalog),
                    placed: self.place_key(id, to_color),
                });
                self.players[p].sets[from_color.idx()].remove(card_idx as usize);
                self.players[p].sets[to_color.idx()].push(id);
                self.move_shack(p, from_color, p, to_color);
                self.discard_stranded_buildings();
                self.flips_left = self.flips_left.saturating_sub(1);
                self.check_immediate_win();
            }
            Action::SettleDebt { hand_idx, debt_idx } => {
                let card_id = self.players[p].hand.remove(hand_idx as usize);
                self.public_memory.forget_card(p, card_id);
                let creditor = self.players[p].debt_owed_to[debt_idx as usize] as usize;
                self.debts_due = self.debts_due.saturating_sub(1);
                self.flips_left = MAX_FLIPS_PER_TURN;
                self.flip_trail.clear();
                self.plays_left = self.plays_left.saturating_sub(1);
                self.telemetry.debt_chips_settled += 1;
                // Save continuation to return to `p`'s turn after `creditor` plays `card_id`.
                self.continuations.push(Continuation::ResumeMainTurn {
                    active_player: p,
                    creditor,
                    plays_left: self.plays_left,
                    flips_left: self.flips_left,
                });
                self.decision = PendingDecision::DebtCardPlay {
                    creditor,
                    debtor: p,
                    card_id,
                };
            }
            other => {
                // Normal card play from hand
                let hand_idx = action_hand_idx(other).expect("expected hand card action");
                let card_id = self.players[p].hand.remove(hand_idx as usize);
                self.public_memory.forget_card(p, card_id);
                self.plays_left = self.plays_left.saturating_sub(1);
                self.flips_left = MAX_FLIPS_PER_TURN;
                // Banking or laying a card uses nothing on the table, so it is no reason to flip a wild back.
                match other {
                    Action::BankCard { .. } => {}
                    Action::PlayProperty { color, .. } => {
                        let laid = self.place_key(card_id, color);
                        self.flip_trail.iter_mut().for_each(|f| f.left = f.left.wrapping_add(laid));
                    }
                    _ => self.flip_trail.clear(),
                }
                self.telemetry.total_actions_played += 1;
                let kind = self.catalog[card_id as usize].kind;
                self.telemetry.card_played_by_player.push((p as u8, kind));
                self.execute_card_action(p, card_id, other, false);
            }
        }
    }

    fn step_debt_card_play(&mut self, creditor: usize, card_id: u16, action: Action) {
        self.telemetry.total_actions_played += 1;
        let kind = self.catalog[card_id as usize].kind;
        self.telemetry
            .card_played_by_player
            .push((creditor as u8, kind));
        self.execute_card_action(creditor, card_id, action, true);
    }

    fn execute_card_action(
        &mut self,
        p: usize,
        card_id: u16,
        action: Action,
        is_debt_gift: bool,
    ) {
        match action {
            Action::BankCard { .. } => {
                self.players[p].bank.push(card_id);
                self.check_win_and_continue();
            }
            Action::PlayProperty { color, .. } => {
                self.players[p].sets[color.idx()].push(card_id);
                self.check_win_and_continue();
            }
            Action::PlayPassGo { .. } => {
                match self.catalog[card_id as usize].kind {
                    CardKind::PassGo => self.draw_cards(p, 2),
                    CardKind::PassGoGoGo => {
                        let cur = self.players[p].hand.len();
                        if cur < 7 {
                            self.draw_cards(p, 7 - cur);
                        }
                    }
                    _ => {}
                }
                // Discarded only when done, so its own draw cannot bring it back.
                self.discard_pile.push(card_id);
                self.check_win_and_continue();
            }
            Action::PlayGoAgain { .. } => {
                self.discard_pile.push(card_id);
                self.telemetry.go_again_played += 1;
                // Ends current turn (discarding down to 7 first if needed), then starts a fresh turn for `p`.
                if !is_debt_gift {
                    if self.players[p].hand.len() > 7 {
                        self.continuations
                            .push(Continuation::GoAgain { player: p });
                        self.decision = PendingDecision::Discard { player: p };
                    } else {
                        self.start_turn_for(p);
                    }
                } else {
                    self.check_win_and_continue();
                }
            }
            Action::PlayHouse { color, .. }
            | Action::PlayHotel { color, .. }
            | Action::PlayShack { color, .. } => {
                self.players[p].buildings[color.idx()].push(card_id);
                self.check_win_and_continue();
            }
            Action::PlayRent {
                color,
                target,
                double_count,
                ..
            } => {
                self.discard_pile.push(card_id);
                let mut mult = 1u8;
                let kind = self.catalog[card_id as usize].kind;
                if matches!(kind, CardKind::DualDoubleRent(_, _) | CardKind::WildDoubleRent) {
                    mult = 2;
                    self.telemetry.double_rents_played += 1;
                } else if self.ruleset == Ruleset::Classic && !is_debt_gift && double_count > 0 {
                    for _ in 0..double_count {
                        if let Some(d_pos) = self.players[p]
                            .hand
                            .iter()
                            .position(|&id| self.catalog[id as usize].kind == CardKind::DoubleTheRent)
                        {
                            let d_id = self.players[p].hand.remove(d_pos);
                            self.public_memory.forget_card(p, d_id);
                            self.discard_pile.push(d_id);
                            self.plays_left = self.plays_left.saturating_sub(1);
                            mult = mult.saturating_mul(2);
                            self.telemetry.double_rents_played += 1;
                        }
                    }
                }
                let base = self.players[p].rent_for_color(color, self.ruleset, &self.catalog);
                let amount = base.saturating_mul(mult);
                let targets = match target {
                    Some(t) => vec![t as usize],
                    None => self.clockwise_opponents(p),
                };
                self.start_targeted_effect(p, targets, PendingEffect::ChargeRent { amount });
            }
            Action::PlayDebtCollector { target, .. } => {
                self.discard_pile.push(card_id);
                self.start_targeted_effect(
                    p,
                    vec![target as usize],
                    PendingEffect::DebtCollector { amount: 5 },
                );
            }
            Action::PlayBirthday { .. } => {
                self.discard_pile.push(card_id);
                let targets = self.clockwise_opponents(p);
                self.start_targeted_effect(p, targets, PendingEffect::Birthday { amount: 2 });
            }
            Action::PlaySlyDeal {
                target,
                color,
                card_idx,
                ..
            } => {
                self.discard_pile.push(card_id);
                let stolen_id = self.players[target as usize].sets[color.idx()][card_idx as usize];
                self.start_targeted_effect(
                    p,
                    vec![target as usize],
                    PendingEffect::SlyDeal {
                        color,
                        card_id: stolen_id,
                    },
                );
            }
            Action::PlayForcedDeal {
                my_color,
                my_card_idx,
                target,
                target_color,
                target_card_idx,
                ..
            } => {
                self.discard_pile.push(card_id);
                let my_id = self.players[p].sets[my_color.idx()][my_card_idx as usize];
                let tgt_id =
                    self.players[target as usize].sets[target_color.idx()][target_card_idx as usize];
                self.start_targeted_effect(
                    p,
                    vec![target as usize],
                    PendingEffect::ForcedDeal {
                        my_color,
                        my_card_id: my_id,
                        target_color,
                        target_card_id: tgt_id,
                    },
                );
            }
            Action::PlayDealBreaker { target, color, .. } => {
                self.discard_pile.push(card_id);
                self.start_targeted_effect(
                    p,
                    vec![target as usize],
                    PendingEffect::DealBreaker { color },
                );
            }
            Action::PlayYoink { target, .. } => {
                self.discard_pile.push(card_id);
                self.start_targeted_effect(
                    p,
                    vec![target as usize],
                    PendingEffect::Yoink { amount: 10 },
                );
            }
            Action::PlayForcedDebt { target, .. } => {
                self.discard_pile.push(card_id);
                self.start_targeted_effect(p, vec![target as usize], PendingEffect::ForcedDebt);
            }
            Action::PlayHeist { .. } => {
                self.discard_pile.push(card_id);
                let targets: Vec<usize> = self
                    .clockwise_opponents(p)
                    .into_iter()
                    .filter(|&t| !self.players[t].bank.is_empty())
                    .collect();
                self.start_targeted_effect(p, targets, PendingEffect::Heist);
            }
            Action::PlayUnfairTrade { target, .. } => {
                self.discard_pile.push(card_id);
                self.start_targeted_effect(p, vec![target as usize], PendingEffect::UnfairTrade);
            }
            Action::PlayTaxCollector { target, .. } => {
                self.discard_pile.push(card_id);
                self.start_targeted_effect(p, vec![target as usize], PendingEffect::TaxCollector);
            }
            Action::PlayMarketCrash { .. } => {
                self.discard_pile.push(card_id);
                let targets: Vec<usize> = self
                    .clockwise_opponents(p)
                    .into_iter()
                    .filter(|&t| self.players[t].total_properties() > 0)
                    .collect();
                self.start_targeted_effect(p, targets, PendingEffect::MarketCrash);
            }
            Action::PlaySuperSlyDeal { color, .. } => {
                self.discard_pile.push(card_id);
                let targets: Vec<usize> = self
                    .clockwise_opponents(p)
                    .into_iter()
                    .filter(|&t| self.player_has_super_sly_match(t, color))
                    .collect();
                self.start_targeted_effect(p, targets, PendingEffect::SuperSlyDeal { color });
            }
            Action::PlayRepossession { target, .. } => {
                self.discard_pile.push(card_id);
                self.start_targeted_effect(p, vec![target as usize], PendingEffect::Repossession);
            }
            Action::PlayToughLuck {
                target, category, ..
            } => {
                self.discard_pile.push(card_id);
                self.start_targeted_effect(
                    p,
                    vec![target as usize],
                    PendingEffect::ToughLuck { category },
                );
            }
            _ => {
                self.players[p].bank.push(card_id);
                self.check_win_and_continue();
            }
        }
    }

    fn player_has_super_sly_match(&self, p: usize, color: Color) -> bool {
        if !self.players[p].sets[color.idx()].is_empty() {
            return true;
        }
        for c in Color::ALL {
            for &id in &self.players[p].sets[c.idx()] {
                if self.catalog[id as usize].kind.can_sit_on_color(color) {
                    return true;
                }
            }
        }
        false
    }

    fn clockwise_opponents(&self, p: usize) -> Vec<usize> {
        (1..self.num_players)
            .map(|offset| (p + offset) % self.num_players)
            .collect()
    }

    fn start_targeted_effect(
        &mut self,
        attacker: usize,
        mut targets: Vec<usize>,
        effect: PendingEffect,
    ) {
        if targets.is_empty() {
            self.check_win_and_continue();
            return;
        }
        let first = targets.remove(0);
        if !targets.is_empty() {
            self.continuations.push(Continuation::NextTarget {
                attacker,
                targets,
                effect: effect.clone(),
            });
        }
        self.begin_single_target(attacker, first, effect);
    }

    fn begin_single_target(&mut self, attacker: usize, defender: usize, effect: PendingEffect) {
        self.offer_jsn(attacker, defender, 0, 0, effect);
    }

    /// Asks the next player who can answer the top of the stack, or resolves it if nobody is left.
    fn offer_jsn(
        &mut self,
        attacker: usize,
        defender: usize,
        jsn_count: u8,
        passed: u8,
        effect: PendingEffect,
    ) {
        let blocked = jsn_count % 2 == 1;
        let first = if blocked { attacker } else { defender };
        let seats = if jsn_count == 0 { 1 } else { self.num_players };
        let next = std::iter::once(first)
            .chain((1..seats).map(|offset| (first + offset) % self.num_players))
            .find(|&p| passed >> p & 1 == 0 && self.can_play_jsn(p));
        if let Some(whose_turn) = next {
            self.decision = PendingDecision::RespondJsn {
                attacker,
                defender,
                whose_turn,
                jsn_count,
                passed,
                effect,
            };
        } else if blocked {
            self.check_win_and_continue();
        } else {
            self.resolve_unblocked_effect(attacker, defender, effect);
        }
    }

    fn charge_jsn_play(&mut self, p: usize) {
        if p != self.active_player {
            return;
        }
        self.plays_left = self.plays_left.saturating_sub(1);
        // While a creditor plays a debt card, the debtor's play count is parked here.
        for cont in &mut self.continuations {
            if let Continuation::ResumeMainTurn { active_player, plays_left, .. } = cont {
                if *active_player == p {
                    *plays_left = plays_left.saturating_sub(1);
                }
            }
        }
    }

    /// Strictly public check (never reads any player's hand): whether `effect` landing
    /// unblocked on `defender` is a catastrophic bomb that a player holding Just Say No
    /// would almost always block.
    pub fn is_catastrophic_bomb(&self, defender: usize, effect: &PendingEffect) -> bool {
        let def = &self.players[defender];
        let cat = &self.catalog;
        match effect {
            PendingEffect::DealBreaker { color } => def.is_complete_set(*color, cat),
            PendingEffect::SuperSlyDeal { color } => {
                let mut taken = 0usize;
                let mut breaks_complete = false;
                for c in Color::ALL {
                    let hits = def.sets[c.idx()]
                        .iter()
                        .filter(|&&id| cat[id as usize].kind.can_sit_on_color(*color))
                        .count();
                    taken += hits;
                    if hits > 0 && def.is_complete_set(c, cat) {
                        breaks_complete = true;
                    }
                }
                breaks_complete || taken >= 3
            }
            PendingEffect::Repossession => {
                def.complete_sets_count(cat) > 0 || def.total_properties() >= 3
            }
            PendingEffect::MarketCrash => def.complete_sets_count(cat) > 0,
            _ => false,
        }
    }

    fn resolve_unblocked_effect(
        &mut self,
        attacker: usize,
        defender: usize,
        effect: PendingEffect,
    ) {
        let could_answer = defender != self.active_player || self.plays_left > 0;
        if could_answer && self.is_catastrophic_bomb(defender, &effect) {
            self.public_memory.record_no_jsn(defender, false);
        }
        match effect {
            PendingEffect::ChargeRent { amount }
            | PendingEffect::DebtCollector { amount }
            | PendingEffect::Birthday { amount }
            | PendingEffect::Yoink { amount } => {
                if amount == 0 {
                    self.check_win_and_continue();
                    return;
                }
                self.start_payment(defender, attacker, amount);
            }
            PendingEffect::SlyDeal { color, card_id } => {
                if let Some(pos) = self.players[defender].sets[color.idx()]
                    .iter()
                    .position(|&id| id == card_id)
                {
                    self.transfer_property(defender, color, pos, attacker);
                }
                self.check_win_and_continue();
            }
            PendingEffect::ForcedDeal {
                my_color,
                my_card_id,
                target_color,
                target_card_id,
            } => {
                let my_pos = self.players[attacker].sets[my_color.idx()]
                    .iter()
                    .position(|&id| id == my_card_id);
                let tgt_pos = self.players[defender].sets[target_color.idx()]
                    .iter()
                    .position(|&id| id == target_card_id);
                if let (Some(mp), Some(tp)) = (my_pos, tgt_pos) {
                    let mid = self.players[attacker].sets[my_color.idx()].remove(mp);
                    let tid = self.players[defender].sets[target_color.idx()].remove(tp);
                    self.place_property_for(defender, mid, Some(my_color));
                    self.place_property_for(attacker, tid, Some(target_color));
                }
                self.check_win_and_continue();
            }
            PendingEffect::DealBreaker { color } => {
                if self.players[defender].is_complete_set(color, &self.catalog) {
                    let full = self.players[defender].full_set_indices(color, &self.catalog);
                    let mut stolen: Vec<u16> = Vec::with_capacity(full.len());
                    for i in full.into_iter().rev() {
                        stolen.push(self.players[defender].sets[color.idx()].remove(i));
                    }
                    stolen.reverse();
                    // One building of each kind belongs to the stolen set.
                    let mut taken: Vec<u16> = Vec::new();
                    let catalog = &self.catalog;
                    let same_kind =
                        |a: u16, b: u16| catalog[a as usize].kind == catalog[b as usize].kind;
                    self.players[defender].buildings[color.idx()].retain(|&id| {
                        let first = !taken.iter().any(|&t| same_kind(t, id));
                        if first {
                            taken.push(id);
                        }
                        !first
                    });
                    // The set arrives whole, so it goes ahead of the thief's own loose cards.
                    let mine = &self.players[attacker].sets[color.idx()];
                    let whole = self.players[attacker].full_sets_of(color, &self.catalog) * color.set_size();
                    let (sets, loose) = mine.split_at(whole.min(mine.len()));
                    let merged = sets.iter().chain(&stolen).chain(loose).copied().collect();
                    self.players[attacker].sets[color.idx()] = merged;
                    for id in taken {
                        self.attach_building(attacker, color, id);
                    }
                    self.telemetry.deal_breakers_landed += 1;
                }
                self.check_win_and_continue();
            }
            PendingEffect::ForcedDebt => {
                if self.players[defender].debt_chips_available > 0 {
                    self.players[defender].debt_chips_available -= 1;
                    self.players[defender].debt_owed_to.push(attacker as u8);
                    self.telemetry.debt_chips_given += 1;
                }
                self.check_win_and_continue();
            }
            PendingEffect::Heist => {
                let value = |id: u16| self.catalog[id as usize].bank_value;
                let bank = &self.players[defender].bank;
                if bank.iter().any(|&id| value(id) != value(bank[0])) {
                    self.decision = PendingDecision::ChooseHeistPick { attacker, victim: defender };
                    return;
                }
                if let Some(stolen) = self.players[defender].bank.pop() {
                    self.players[attacker].bank.push(stolen);
                }
                self.check_win_and_continue();
            }
            PendingEffect::UnfairTrade => {
                let mut a_bank = std::mem::take(&mut self.players[attacker].bank);
                let mut d_bank = std::mem::take(&mut self.players[defender].bank);
                self.players[attacker].bank.append(&mut d_bank);
                self.players[defender].bank.append(&mut a_bank);
                self.check_win_and_continue();
            }
            PendingEffect::TaxCollector => {
                if self.players[defender].bank.len() >= 2 {
                    self.decision = PendingDecision::ChooseTaxKeep {
                        attacker,
                        victim: defender,
                    };
                } else {
                    self.check_win_and_continue();
                }
            }
            PendingEffect::MarketCrash => {
                if self.players[defender].total_properties() > 0 {
                    self.telemetry.market_crash_landed += 1;
                    self.decision = PendingDecision::ChooseMarketCrashPick {
                        attacker,
                        victim: defender,
                    };
                } else {
                    self.check_win_and_continue();
                }
            }
            PendingEffect::SuperSlyDeal { color } => {
                // Official G3071 No Mercy rule:
                // Steal ALL properties in `color`, PLUS any Two-Color Wild containing `color`
                // even if currently flipped to its other color, PLUS any Every-Color (Rainbow) Wild!
                let mut any_stolen = false;
                let direct = std::mem::take(&mut self.players[defender].sets[color.idx()]);
                if !direct.is_empty() {
                    any_stolen = true;
                    // Wilds go last, so they can land where the thief needs them.
                    let is_fixed = |id: &u16| {
                        matches!(self.catalog[*id as usize].kind, CardKind::Property(_))
                    };
                    let (fixed, wilds): (Vec<u16>, Vec<u16>) = direct.into_iter().partition(is_fixed);
                    let mut landed = if fixed.is_empty() { None } else { Some(color) };
                    self.players[attacker].sets[color.idx()].extend(fixed);
                    for id in wilds {
                        let to = self.place_property_for(attacker, id, Some(color));
                        landed.get_or_insert(to);
                    }
                    let shacks = std::mem::take(&mut self.players[defender].buildings[color.idx()]);
                    for id in shacks {
                        self.attach_building(attacker, landed.unwrap_or(color), id);
                    }
                }
                for other_c in Color::ALL {
                    if other_c == color {
                        continue;
                    }
                    let mut keep = CardList::new();
                    let mut taken = Vec::new();
                    for id in std::mem::take(&mut self.players[defender].sets[other_c.idx()]) {
                        let k = self.catalog[id as usize].kind;
                        if k.can_sit_on_color(color) {
                            taken.push(id);
                        } else {
                            keep.push(id);
                        }
                    }
                    self.players[defender].sets[other_c.idx()] = keep;
                    if !taken.is_empty() {
                        any_stolen = true;
                        let mut landed = color;
                        for id in taken {
                            landed = self.place_property_for(attacker, id, Some(color));
                        }
                        self.move_shack(defender, other_c, attacker, landed);
                    }
                }
                if any_stolen {
                    self.telemetry.super_sly_landed += 1;
                }
                self.check_win_and_continue();
            }
            PendingEffect::Repossession => {
                if self.players[defender].total_properties() >= 2 {
                    self.telemetry.repossession_landed += 1;
                    self.decision = PendingDecision::ChooseRepossessionKeep {
                        attacker,
                        victim: defender,
                    };
                } else {
                    self.check_win_and_continue();
                }
            }
            PendingEffect::ToughLuck { category } => {
                let mut kept = Vec::new();
                let mut stolen = Vec::new();
                for id in self.players[defender].hand.drain(..) {
                    if self.catalog[id as usize].kind.category() == category {
                        stolen.push(id);
                    } else {
                        kept.push(id);
                    }
                }
                self.players[defender].hand = kept;
                self.public_memory.record_empty_category(defender, category);
                if !stolen.is_empty() {
                    self.telemetry.tough_luck_landed += 1;
                    for &id in &stolen {
                        self.public_memory.forget_card(defender, id);
                        self.public_memory.reveal_in_hand(attacker, id);
                    }
                    self.players[attacker].hand.append(&mut stolen);
                }
                self.check_win_and_continue();
            }
        }
    }

    fn start_payment(&mut self, payer: usize, creditor: usize, amount: u8) {
        let avail = self.players[payer].total_payable_value(&self.catalog);
        if avail == 0 {
            if self.ruleset == Ruleset::NoMercy && self.players[payer].debt_chips_available > 0 {
                self.players[payer].debt_chips_available -= 1;
                self.players[payer].debt_owed_to.push(creditor as u8);
                self.telemetry.debt_chips_given += 1;
            }
            self.check_win_and_continue();
            return;
        }
        // Owing everything leaves nothing to choose, except whether a Shack goes to the Bank or
        // along with its property.
        let has_shack = self.ruleset == Ruleset::NoMercy
            && self.players[payer].buildings.iter().any(|b| !b.is_empty());
        if avail <= amount as u32 && !has_shack {
            let mut bank_cards = std::mem::take(&mut self.players[payer].bank);
            self.players[creditor].bank.append(&mut bank_cards);
            for c in Color::ALL {
                let buildings = std::mem::take(&mut self.players[payer].buildings[c.idx()]);
                self.players[creditor].bank.extend(buildings);
                for i in (0..self.players[payer].sets[c.idx()].len()).rev() {
                    let id = self.players[payer].sets[c.idx()][i];
                    if self.catalog[id as usize].bank_value > 0 {
                        self.transfer_property(payer, c, i, creditor);
                    }
                }
            }
            if avail < amount as u32
                && self.ruleset == Ruleset::NoMercy
                && self.players[payer].debt_chips_available > 0
            {
                self.players[payer].debt_chips_available -= 1;
                self.players[payer].debt_owed_to.push(creditor as u8);
                self.telemetry.debt_chips_given += 1;
            }
            self.check_win_and_continue();
            return;
        }

        // Payer has strictly more payable value than owed -> player chooses which cards to pay.
        self.decision = PendingDecision::PayDebt {
            payer,
            creditor,
            amount,
            paid: 0,
        };
    }

    fn step_pay_debt(
        &mut self,
        payer: usize,
        creditor: usize,
        amount: u8,
        paid: u8,
        action: Action,
    ) {
        let val = self.hand_over(payer, creditor, action);
        let new_paid = paid.saturating_add(val as u8);
        if new_paid >= amount {
            self.check_win_and_continue();
        } else if !self.check_immediate_win() {
            let rem_avail = self.players[payer].total_payable_value(&self.catalog);
            if rem_avail == 0 {
                if self.ruleset == Ruleset::NoMercy && self.players[payer].debt_chips_available > 0
                {
                    self.players[payer].debt_chips_available -= 1;
                    self.players[payer].debt_owed_to.push(creditor as u8);
                    self.telemetry.debt_chips_given += 1;
                }
                self.check_win_and_continue();
            } else {
                self.decision = PendingDecision::PayDebt {
                    payer,
                    creditor,
                    amount,
                    paid: new_paid,
                };
            }
        }
    }

    /// Moves one card of a payment and returns what it is worth. Everything handed over counts, including
    /// a Shack that leaves with its last property.
    pub(crate) fn hand_over(&mut self, payer: usize, creditor: usize, action: Action) -> u32 {
        let before = self.players[payer].total_payable_value(&self.catalog);
        match action {
            Action::PayBank { bank_idx } => {
                let id = self.players[payer].bank.remove(bank_idx as usize);
                self.players[creditor].bank.push(id);
            }
            Action::PayProp { color, prop_idx } => {
                self.transfer_property(payer, color, prop_idx as usize, creditor);
            }
            Action::PayBuilding { color, bld_idx } => {
                let id = self.players[payer].buildings[color.idx()].remove(bld_idx as usize);
                self.players[creditor].bank.push(id);
            }
            _ => {}
        }
        before - self.players[payer].total_payable_value(&self.catalog)
    }

    /// Places a received property on the best matching color for `recipient` and returns that color.
    fn place_property_for(
        &mut self,
        recipient: usize,
        card_id: u16,
        preferred: Option<Color>,
    ) -> Color {
        let color = match self.catalog[card_id as usize].kind {
            CardKind::Property(c) => c,
            CardKind::DualWild(a, b) => {
                let ps = &self.players[recipient];
                let score = |c: Color| -> i32 {
                    let cur = ps.sets[c.idx()].len();
                    let need = c.set_size();
                    let points = if ps.is_complete_set(c, &self.catalog) {
                        -10
                    } else if cur + 1 >= need {
                        100
                    } else {
                        (cur as i32) * 10 + (10 - need as i32)
                    };
                    2 * points + (preferred == Some(c)) as i32
                };
                if score(a) >= score(b) {
                    a
                } else {
                    b
                }
            }
            CardKind::RainbowWild => {
                // Place on the closest-to-complete non-empty set (or preferred/DarkBlue)
                let ps = &self.players[recipient];
                Color::ALL
                    .iter()
                    .copied()
                    .filter(|&c| {
                        let cur = ps.sets[c.idx()].len();
                        cur > 0 && cur < c.set_size() && ps.has_non_rainbow_in(c, &self.catalog)
                    })
                    .max_by_key(|&c| (10 - (c.set_size() - ps.sets[c.idx()].len()), c.base_rent(c.set_size())))
                    .or(preferred.filter(|&c| !ps.is_complete_set(c, &self.catalog)))
                    .unwrap_or_else(|| self.rainbow_parking(recipient))
            }
            _ => unreachable!("only properties are placed on the table"),
        };
        self.players[recipient].sets[color.idx()].push(card_id);
        color
    }

    /// Moves one table property to `to`. A Shack goes with the last property under it.
    fn transfer_property(&mut self, from: usize, color: Color, idx: usize, to: usize) {
        let id = self.players[from].sets[color.idx()].remove(idx);
        let landed = self.place_property_for(to, id, Some(color));
        self.move_shack(from, color, to, landed);
    }

    fn move_shack(&mut self, from: usize, color: Color, to: usize, landed: Color) {
        if self.ruleset != Ruleset::NoMercy {
            return;
        }
        while self.players[from].count_buildings(color, CardKind::Shack, &self.catalog)
            > self.players[from].building_slots(color, CardKind::Shack, &self.catalog)
        {
            let Some(id) = self.players[from].buildings[color.idx()].pop() else {
                return;
            };
            self.attach_building(to, landed, id);
        }
    }

    /// Puts a building on `color`, or in the Bank if every set there already has one.
    fn attach_building(&mut self, p: usize, color: Color, id: u16) {
        let kind = self.catalog[id as usize].kind;
        if self.players[p].has_room_for(color, kind, &self.catalog) {
            self.players[p].buildings[color.idx()].push(id);
        } else {
            self.players[p].bank.push(id);
        }
    }

    fn give_repossessed(
        &mut self,
        to: usize,
        from_color: Color,
        id: u16,
        shacks: &mut Vec<(Color, u16)>,
        with_shack: bool,
    ) {
        let landed = self.place_property_for(to, id, Some(from_color));
        if let Some(i) = shacks.iter().position(|&(c, _)| with_shack && c == from_color) {
            let (_, shack) = shacks.remove(i);
            self.attach_building(to, landed, shack);
        }
    }

    /// A Shack stays with its property. A lone wild takes its Shack along to the new color, which
    /// needs a free place for it. A wild may not leave a set that would then hold too many.
    fn flip_keeps_shacks(&self, p: usize, from: Color, to: Color) -> bool {
        let ps = &self.players[p];
        let shacks = |c: Color| ps.count_buildings(c, CardKind::Shack, &self.catalog);
        let slots = |c: Color, cards: usize| cards.div_ceil(c.set_size());
        let left = ps.sets[from.idx()].len() - 1;
        shacks(from) <= slots(from, left)
            || (left == 0 && shacks(to) < slots(to, ps.sets[to.idx()].len() + 1))
    }

    fn rainbow_parking(&self, p: usize) -> Color {
        let sets = &self.players[p].sets;
        std::iter::once(Color::DarkBlue)
            .chain(Color::ALL)
            .find(|c| sets[c.idx()].is_empty())
            .unwrap_or(Color::DarkBlue)
    }

    /// Classic: a House or Hotel is discarded once its set is no longer complete.
    fn discard_stranded_buildings(&mut self) {
        if self.ruleset != Ruleset::Classic {
            return;
        }
        for ps in &mut self.players {
            if ps.buildings.iter().all(|group| group.is_empty()) {
                continue;
            }
            for c in Color::ALL {
                if ps.buildings[c.idx()].is_empty() {
                    continue;
                }
                for kind in [CardKind::House, CardKind::Hotel] {
                    while ps.count_buildings(c, kind, &self.catalog)
                        > ps.building_slots(c, kind, &self.catalog)
                    {
                        let at = ps.buildings[c.idx()]
                            .iter()
                            .rposition(|&id| self.catalog[id as usize].kind == kind)
                            .expect("a counted building");
                        self.discard_pile.push(ps.buildings[c.idx()].remove(at));
                    }
                }
            }
        }
    }

    fn check_immediate_win(&mut self) -> bool {
        if self.winner.is_some() {
            return true;
        }
        for offset in 0..self.num_players {
            let p = (self.active_player + offset) % self.num_players;
            if self.players[p].complete_sets_count(&self.catalog) >= 3 {
                self.winner = Some(p);
                return true;
            }
        }
        false
    }

    fn check_win_and_continue(&mut self) {
        self.discard_stranded_buildings();
        if self.check_immediate_win() {
            return;
        }
        while let Some(cont) = self.continuations.pop() {
            match cont {
                Continuation::NextTarget {
                    attacker,
                    mut targets,
                    effect,
                } => {
                    if targets.is_empty() {
                        continue;
                    }
                    let next = targets.remove(0);
                    if !targets.is_empty() {
                        self.continuations.push(Continuation::NextTarget {
                            attacker,
                            targets,
                            effect: effect.clone(),
                        });
                    }
                    self.begin_single_target(attacker, next, effect);
                    return;
                }
                Continuation::ResumeMainTurn {
                    active_player,
                    creditor,
                    plays_left,
                    flips_left,
                } => {
                    let debtor = &mut self.players[active_player];
                    if let Some(i) = debtor.debt_owed_to.iter().position(|&c| c as usize == creditor) {
                        debtor.debt_owed_to.remove(i);
                        debtor.debt_chips_available += 1;
                    }
                    self.active_player = active_player;
                    self.plays_left = plays_left;
                    self.flips_left = flips_left;
                    self.decision = PendingDecision::MainTurn;
                    return;
                }
                Continuation::GoAgain { player } => {
                    self.start_turn_for(player);
                    return;
                }
            }
        }
        self.decision = PendingDecision::MainTurn;
    }

    fn start_turn_for(&mut self, p: usize) {
        self.active_player = p;
        if self.check_immediate_win() {
            return;
        }
        self.turn_number += 1;
        if self.turn_number > MAX_TURNS {
            self.is_draw = true;
            return;
        }
        let draw_n = if self.players[p].hand.is_empty() { 5 } else { 2 };
        self.draw_cards(p, draw_n);
        self.plays_left = 3;
        self.flips_left = MAX_FLIPS_PER_TURN;
        self.flip_trail.clear();
        self.debts_due = self.players[p].debt_owed_to.len() as u8;
        self.decision = PendingDecision::MainTurn;
    }

    fn advance_to_next_player(&mut self) {
        let next = (self.active_player + 1) % self.num_players;
        self.start_turn_for(next);
    }

    /// What a creditor may do with `card_id` if `debtor` settles a Debt Chip with it, and the position they
    /// would do it in. Follows public information only.
    pub fn gift_plays(&self, debtor: usize, creditor: usize, card_id: u16) -> (GameState, Vec<Action>) {
        let mut after = self.clone();
        after.players[debtor].hand.retain(|&id| id != card_id);
        after.decision = PendingDecision::DebtCardPlay { creditor, debtor, card_id };
        let plays = after.legal_actions();
        (after, plays)
    }

    /// Creates a determinized clone of the game state from `observer`'s information set!
    /// All hidden cards (other players' unknown hand cards + draw pile) are pooled and randomly
    /// redistributed while preserving exact hand sizes, publicly-known hand cards, and all public
    /// information (banks, sets, discard, own hand).
    pub fn determinize(&self, observer: usize, rng: &mut crate::rng::Rng) -> GameState {
        let mut clone = self.clone();
        let mut hidden_pool: Vec<u16> = Vec::with_capacity(clone.draw_pile.len() + 30);
        hidden_pool.append(&mut clone.draw_pile);

        let mut unknown_sizes = [0usize; 5];
        for p in 0..clone.num_players {
            if p != observer {
                let known = &self.public_memory.known_hand[p];
                let mut pinned = Vec::with_capacity(known.len());
                for id in clone.players[p].hand.drain(..) {
                    if known.contains(&id) {
                        pinned.push(id);
                    } else {
                        hidden_pool.push(id);
                    }
                }
                unknown_sizes[p] = self.players[p].hand.len().saturating_sub(pinned.len());
                clone.players[p].hand = pinned;
            }
        }
        hidden_pool.sort_unstable();
        rng.shuffle(&mut hidden_pool);
        for p in 0..clone.num_players {
            if p != observer {
                for _ in 0..unknown_sizes[p] {
                    if let Some(id) = hidden_pool.pop() {
                        clone.players[p].hand.push(id);
                    }
                }
            }
        }
        clone.draw_pile = hidden_pool;
        clone.rng = crate::rng::Rng::from_seed(rng.next_u64());
        clone
    }
}

fn action_hand_idx(a: Action) -> Option<u8> {
    match a {
        Action::BankCard { hand_idx }
        | Action::PlayProperty { hand_idx, .. }
        | Action::PlayPassGo { hand_idx }
        | Action::PlayGoAgain { hand_idx }
        | Action::PlayHouse { hand_idx, .. }
        | Action::PlayHotel { hand_idx, .. }
        | Action::PlayShack { hand_idx, .. }
        | Action::PlayRent { hand_idx, .. }
        | Action::PlayDebtCollector { hand_idx, .. }
        | Action::PlayBirthday { hand_idx }
        | Action::PlaySlyDeal { hand_idx, .. }
        | Action::PlayForcedDeal { hand_idx, .. }
        | Action::PlayDealBreaker { hand_idx, .. }
        | Action::PlayYoink { hand_idx, .. }
        | Action::PlayForcedDebt { hand_idx, .. }
        | Action::PlayHeist { hand_idx }
        | Action::PlayUnfairTrade { hand_idx, .. }
        | Action::PlayTaxCollector { hand_idx, .. }
        | Action::PlayMarketCrash { hand_idx }
        | Action::PlaySuperSlyDeal { hand_idx, .. }
        | Action::PlayRepossession { hand_idx, .. }
        | Action::PlayToughLuck { hand_idx, .. } => Some(hand_idx),
        _ => None,
    }
}
