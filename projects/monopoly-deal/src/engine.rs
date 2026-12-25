//! Legal move generation and exact state transitions for Classic and No Mercy.

use crate::cards::{CardCategory, CardKind, Color, Ruleset};
use crate::state::{
    Action, Continuation, GameState, PendingDecision, PendingEffect, MAX_FLIPS_PER_TURN, MAX_TURNS,
};

impl GameState {
    /// Generates all legal actions for `self.decision_player()`.
    pub fn legal_actions(&self) -> Vec<Action> {
        if self.is_terminal() {
            return Vec::new();
        }
        let mut out = Vec::with_capacity(32);
        match &self.decision {
            PendingDecision::MainTurn => self.gen_main_turn_actions(&mut out),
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
                        && ps.has_hotel(c, &self.catalog);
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
                self.gen_single_card_play_actions(*creditor, *card_id, 0, true, &mut out);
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
        out
    }

    fn gen_main_turn_actions(&self, out: &mut Vec<Action>) {
        let p = self.active_player;
        let ps = &self.players[p];

        // No Mercy mandatory debt settlement BEFORE any normal plays!
        if self.ruleset == Ruleset::NoMercy
            && !ps.debt_owed_to.is_empty()
            && self.plays_left > 0
            && !ps.hand.is_empty()
        {
            // Deduplicate by unique creditor to keep branching tight while preserving full choice
            let mut seen_cred = [false; 5];
            for (d_idx, &cred) in ps.debt_owed_to.iter().enumerate() {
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
            return;
        }

        // Ending turn is always legal once debt obligations are settled (or no hand/plays left).
        out.push(Action::EndTurn);

        // Free wildcard rearrangements (only while flips_left > 0)
        if self.flips_left > 0 {
            for c in Color::ALL {
                for (idx, &id) in ps.sets[c.idx()].iter().enumerate() {
                    match self.catalog[id as usize].kind {
                        CardKind::DualWild(a, b) => {
                            let other = if c == a { b } else { a };
                            if ps.sets[other.idx()].len() < other.set_size() {
                                out.push(Action::FlipWild {
                                    from_color: c,
                                    card_idx: idx as u8,
                                    to_color: other,
                                });
                            }
                        }
                        CardKind::RainbowWild => {
                            for target_c in Color::ALL {
                                if target_c != c
                                    && ps.sets[target_c.idx()].len() < target_c.set_size()
                                    && (!ps.sets[target_c.idx()].is_empty()
                                        || ps.sets[c.idx()].len() > 1)
                                {
                                    out.push(Action::FlipWild {
                                        from_color: c,
                                        card_idx: idx as u8,
                                        to_color: target_c,
                                    });
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
        }

        if self.plays_left == 0 {
            return;
        }

        for (h_idx, &card_id) in ps.hand.iter().enumerate() {
            self.gen_single_card_play_actions(p, card_id, h_idx as u8, false, out);
        }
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
                if ps.sets[a.idx()].len() < a.set_size() {
                    out.push(Action::PlayProperty { hand_idx, color: a });
                }
                if ps.sets[b.idx()].len() < b.set_size() {
                    out.push(Action::PlayProperty { hand_idx, color: b });
                }
                // Fallback if both sets full: allow placing on either so card isn't dead
                if ps.sets[a.idx()].len() >= a.set_size() && ps.sets[b.idx()].len() >= b.set_size()
                {
                    out.push(Action::PlayProperty { hand_idx, color: a });
                }
            }
            CardKind::RainbowWild => {
                let mut added = false;
                for c in Color::ALL {
                    if !ps.sets[c.idx()].is_empty() && ps.sets[c.idx()].len() < c.set_size() {
                        added = true;
                        out.push(Action::PlayProperty { hand_idx, color: c });
                    }
                }
                if !added {
                    out.push(Action::PlayProperty {
                        hand_idx,
                        color: Color::DarkBlue,
                    });
                }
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
                        && ps.is_complete_set(c, &self.catalog)
                        && !ps.has_house(c, &self.catalog)
                    {
                        out.push(Action::PlayHouse { hand_idx, color: c });
                    }
                }
            }
            CardKind::Hotel => {
                for c in Color::ALL {
                    if c.allows_classic_buildings()
                        && ps.is_complete_set(c, &self.catalog)
                        && ps.has_house(c, &self.catalog)
                        && !ps.has_hotel(c, &self.catalog)
                    {
                        out.push(Action::PlayHotel { hand_idx, color: c });
                    }
                }
            }
            CardKind::Shack => {
                for c in Color::ALL {
                    if !ps.sets[c.idx()].is_empty()
                        && ps.has_non_rainbow_in(c, &self.catalog)
                        && !ps.has_shack(c, &self.catalog)
                    {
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
                        for t in 0..self.num_players {
                            if t == p {
                                continue;
                            }
                            if is_builtin_double {
                                out.push(Action::PlayRent {
                                    hand_idx,
                                    color: c,
                                    target: Some(t as u8),
                                    double_count: 1,
                                });
                            } else {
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
                        if ts.is_complete_set(c, &self.catalog) || ts.sets[c.idx()].is_empty() {
                            continue;
                        }
                        // Deduplicate identical card kinds within same color group
                        let mut seen_kind: Vec<CardKind> = Vec::new();
                        for (ci, &id) in ts.sets[c.idx()].iter().enumerate() {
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
                // Collect my non-complete-set properties (or any property if allowed; using non-complete keeps sensible & fast)
                let mut my_props: Vec<(Color, u8)> = Vec::new();
                for mc in Color::ALL {
                    if ps.sets[mc.idx()].is_empty() {
                        continue;
                    }
                    if ps.is_complete_set(mc, &self.catalog) {
                        continue;
                    }
                    let mut seen_kind: Vec<CardKind> = Vec::new();
                    for (mi, &id) in ps.sets[mc.idx()].iter().enumerate() {
                        let k = self.catalog[id as usize].kind;
                        if !seen_kind.contains(&k) {
                            seen_kind.push(k);
                            my_props.push((mc, mi as u8));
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
                            if ts.is_complete_set(tc, &self.catalog) || ts.sets[tc.idx()].is_empty()
                            {
                                continue;
                            }
                            let mut seen_kind: Vec<CardKind> = Vec::new();
                            for (ti, &id) in ts.sets[tc.idx()].iter().enumerate() {
                                let k = self.catalog[id as usize].kind;
                                if !seen_kind.contains(&k) {
                                    seen_kind.push(k);
                                    for &(mc, mi) in &my_props {
                                        if mc == tc {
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
                for t in 0..self.num_players {
                    if t != p && self.players[t].debt_chips_available > 0 {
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
                    if t != p && (!self.players[t].bank.is_empty() || !ps.bank.is_empty()) {
                        out.push(Action::PlayUnfairTrade {
                            hand_idx,
                            target: t as u8,
                        });
                    }
                }
            }
            CardKind::TaxCollector => {
                for t in 0..self.num_players {
                    if t != p && self.players[t].bank.len() >= 2 {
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
                for t in 0..self.num_players {
                    if t != p && self.players[t].total_properties() >= 2 {
                        out.push(Action::PlayRepossession {
                            hand_idx,
                            target: t as u8,
                        });
                    }
                }
            }
            CardKind::ToughLuck => {
                for t in 0..self.num_players {
                    if t != p && !self.players[t].hand.is_empty() {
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
                effect,
            } => self.step_respond_jsn(attacker, defender, whose_turn, jsn_count, effect, action),
            PendingDecision::PayDebt {
                payer,
                creditor,
                amount,
                paid,
            } => self.step_pay_debt(payer, creditor, amount, paid, action),
            PendingDecision::ChooseMarketCrashPick { attacker, victim } => {
                if let Action::PickMarketCrashProp { color, prop_idx } = action {
                    let id = self.players[victim].sets[color.idx()].remove(prop_idx as usize);
                    self.detach_orphan_buildings(victim, color);
                    self.place_property_for(attacker, id, Some(color));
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
                    let mut orphan_shacks: Vec<u16> = Vec::new();
                    for c in Color::ALL {
                        let cards = std::mem::take(&mut self.players[victim].sets[c.idx()]);
                        for id in cards {
                            rest_props.push((c, id));
                        }
                        if c != color {
                            let mut blds =
                                std::mem::take(&mut self.players[victim].buildings[c.idx()]);
                            orphan_shacks.append(&mut blds);
                        }
                    }
                    self.players[victim].sets[color.idx()].push(kept);
                    // Keep shack on `color` only if `kept` is non-rainbow; otherwise bank/transfer it.
                    if !self.players[victim].has_non_rainbow_in(color, &self.catalog) {
                        let mut blds =
                            std::mem::take(&mut self.players[victim].buildings[color.idx()]);
                        orphan_shacks.append(&mut blds);
                    }

                    if self.num_players == 2 {
                        for (c, id) in rest_props {
                            self.place_property_for(attacker, id, Some(c));
                        }
                        for sid in orphan_shacks {
                            self.players[attacker].bank.push(sid);
                        }
                        self.check_win_and_continue();
                    } else if let Some((fc, first_id)) = rest_props.pop() {
                        self.decision = PendingDecision::AssignRepossessionCard {
                            victim,
                            card_id: first_id,
                            from_color: fc,
                            remaining: rest_props,
                            orphan_shacks,
                        };
                    } else {
                        for sid in orphan_shacks {
                            self.players[attacker].bank.push(sid);
                        }
                        self.check_win_and_continue();
                    }
                }
            }
            PendingDecision::AssignRepossessionCard {
                victim,
                card_id,
                from_color,
                mut remaining,
                mut orphan_shacks,
            } => {
                if let Action::AssignToPlayer { target } = action {
                    self.place_property_for(target as usize, card_id, Some(from_color));
                    if let Some((fc, next_id)) = remaining.pop() {
                        self.decision = PendingDecision::AssignRepossessionCard {
                            victim,
                            card_id: next_id,
                            from_color: fc,
                            remaining,
                            orphan_shacks,
                        };
                    } else {
                        // Any detached shacks go to target's bank (or next opponent)
                        let recip = target as usize;
                        for sid in orphan_shacks.drain(..) {
                            self.players[recip].bank.push(sid);
                        }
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
                let id = self.players[p].sets[from_color.idx()].remove(card_idx as usize);
                self.detach_orphan_buildings(p, from_color);
                self.players[p].sets[to_color.idx()].push(id);
                self.flips_left = self.flips_left.saturating_sub(1);
                self.check_immediate_win();
            }
            Action::SettleDebt { hand_idx, debt_idx } => {
                let card_id = self.players[p].hand.remove(hand_idx as usize);
                self.public_memory.forget_card(p, card_id);
                let creditor = self.players[p].debt_owed_to.remove(debt_idx as usize) as usize;
                self.players[p].debt_chips_available += 1;
                self.plays_left = self.plays_left.saturating_sub(1);
                self.telemetry.debt_chips_settled += 1;
                // Save continuation to return to `p`'s turn after `creditor` plays `card_id`.
                self.continuations.push(Continuation::ResumeMainTurn {
                    active_player: p,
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
                self.discard_pile.push(card_id);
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
        if self.players[defender].has_jsn(&self.catalog) {
            self.decision = PendingDecision::RespondJsn {
                attacker,
                defender,
                whose_turn: defender,
                jsn_count: 0,
                effect,
            };
        } else {
            self.resolve_unblocked_effect(attacker, defender, effect);
        }
    }

    fn step_respond_jsn(
        &mut self,
        attacker: usize,
        defender: usize,
        whose_turn: usize,
        jsn_count: u8,
        effect: PendingEffect,
        action: Action,
    ) {
        match action {
            Action::AcceptEffect => {
                if jsn_count % 2 == 0 {
                    // Effect proceeds!
                    self.resolve_unblocked_effect(attacker, defender, effect);
                } else {
                    // Effect blocked by JSN!
                    self.check_win_and_continue();
                }
            }
            Action::PlayJsn { hand_idx } => {
                let id = self.players[whose_turn].hand.remove(hand_idx as usize);
                self.public_memory.record_jsn_played(whose_turn, id);
                self.discard_pile.push(id);
                self.telemetry.jsn_played += 1;
                let next_count = jsn_count + 1;
                let other = if whose_turn == defender {
                    attacker
                } else {
                    defender
                };
                if self.players[other].has_jsn(&self.catalog) {
                    self.decision = PendingDecision::RespondJsn {
                        attacker,
                        defender,
                        whose_turn: other,
                        jsn_count: next_count,
                        effect,
                    };
                } else if next_count % 2 == 0 {
                    self.resolve_unblocked_effect(attacker, defender, effect);
                } else {
                    self.check_win_and_continue();
                }
            }
            _ => {}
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
        if self.is_catastrophic_bomb(defender, &effect) {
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
                    let id = self.players[defender].sets[color.idx()].remove(pos);
                    self.detach_orphan_buildings(defender, color);
                    self.place_property_for(attacker, id, Some(color));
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
                    self.detach_orphan_buildings(attacker, my_color);
                    self.detach_orphan_buildings(defender, target_color);
                    self.place_property_for(defender, mid, Some(my_color));
                    self.place_property_for(attacker, tid, Some(target_color));
                }
                self.check_win_and_continue();
            }
            PendingEffect::DealBreaker { color } => {
                if self.players[defender].is_complete_set(color, &self.catalog) {
                    let mut stolen_props =
                        std::mem::take(&mut self.players[defender].sets[color.idx()]);
                    let stolen_blds =
                        std::mem::take(&mut self.players[defender].buildings[color.idx()]);
                    self.players[attacker].sets[color.idx()].append(&mut stolen_props);
                    for bid in stolen_blds {
                        let duplicate = match self.catalog[bid as usize].kind {
                            CardKind::House => self.players[attacker].has_house(color, &self.catalog),
                            CardKind::Hotel => self.players[attacker].has_hotel(color, &self.catalog),
                            CardKind::Shack => self.players[attacker].has_shack(color, &self.catalog),
                            _ => true,
                        };
                        if duplicate {
                            self.players[attacker].bank.push(bid);
                        } else {
                            self.players[attacker].buildings[color.idx()].push(bid);
                        }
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
                if !self.players[defender].bank.is_empty() {
                    let best_idx = self.players[defender]
                        .bank
                        .iter()
                        .enumerate()
                        .max_by_key(|&(_, &id)| self.catalog[id as usize].bank_value)
                        .map(|(i, _)| i)
                        .unwrap();
                    let stolen = self.players[defender].bank.remove(best_idx);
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
                let mut direct = std::mem::take(&mut self.players[defender].sets[color.idx()]);
                if !direct.is_empty() {
                    any_stolen = true;
                    for id in direct.drain(..) {
                        self.players[attacker].sets[color.idx()].push(id);
                    }
                    let mut stolen_blds =
                        std::mem::take(&mut self.players[defender].buildings[color.idx()]);
                    for bid in stolen_blds.drain(..) {
                        if self.catalog[bid as usize].kind == CardKind::Shack
                            && !self.players[attacker].has_shack(color, &self.catalog)
                        {
                            self.players[attacker].buildings[color.idx()].push(bid);
                        } else {
                            self.players[attacker].bank.push(bid);
                        }
                    }
                }
                for other_c in Color::ALL {
                    if other_c == color {
                        continue;
                    }
                    let mut keep = Vec::new();
                    let mut taken = Vec::new();
                    for id in self.players[defender].sets[other_c.idx()].drain(..) {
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
                        self.detach_orphan_buildings(defender, other_c);
                        for id in taken {
                            self.place_property_for(attacker, id, Some(color));
                        }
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
        if avail <= amount as u32 {
            // Must pay EVERYTHING payable on the table — resolve deterministically in one step!
            let mut bank_cards = std::mem::take(&mut self.players[payer].bank);
            self.players[creditor].bank.append(&mut bank_cards);
            for c in Color::ALL {
                let mut keep_zero = Vec::new();
                let cards = std::mem::take(&mut self.players[payer].sets[c.idx()]);
                for id in cards {
                    if self.catalog[id as usize].bank_value == 0 {
                        keep_zero.push(id);
                    } else {
                        self.place_property_for(creditor, id, Some(c));
                    }
                }
                self.players[payer].sets[c.idx()] = keep_zero;
                let mut blds = std::mem::take(&mut self.players[payer].buildings[c.idx()]);
                self.players[creditor].bank.append(&mut blds);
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
        let val = match action {
            Action::PayBank { bank_idx } => {
                let id = self.players[payer].bank.remove(bank_idx as usize);
                let v = self.catalog[id as usize].bank_value;
                self.players[creditor].bank.push(id);
                v
            }
            Action::PayProp { color, prop_idx } => {
                let id = self.players[payer].sets[color.idx()].remove(prop_idx as usize);
                let v = self.catalog[id as usize].bank_value;
                self.detach_orphan_buildings(payer, color);
                self.place_property_for(creditor, id, Some(color));
                v
            }
            Action::PayBuilding { color, bld_idx } => {
                let id = self.players[payer].buildings[color.idx()].remove(bld_idx as usize);
                let v = self.catalog[id as usize].bank_value;
                self.players[creditor].bank.push(id);
                v
            }
            _ => 0,
        };

        let new_paid = paid.saturating_add(val);
        if self.check_immediate_win() {
            return;
        }
        if new_paid >= amount {
            self.check_win_and_continue();
        } else {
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

    /// Places a received property/wildcard onto the best matching color set for `recipient`.
    fn place_property_for(&mut self, recipient: usize, card_id: u16, preferred: Option<Color>) {
        match self.catalog[card_id as usize].kind {
            CardKind::Property(c) => {
                self.players[recipient].sets[c.idx()].push(card_id);
            }
            CardKind::DualWild(a, b) => {
                let ps = &self.players[recipient];
                let score = |c: Color| -> i32 {
                    let cur = ps.sets[c.idx()].len();
                    let need = c.set_size();
                    if cur + 1 == need && ps.has_non_rainbow_in(c, &self.catalog) {
                        100
                    } else if cur < need {
                        (cur as i32) * 10 + (10 - need as i32)
                    } else {
                        -10
                    }
                };
                let chosen = if score(a) >= score(b) { a } else { b };
                self.players[recipient].sets[chosen.idx()].push(card_id);
            }
            CardKind::RainbowWild => {
                // Place on the closest-to-complete non-empty set (or preferred/DarkBlue)
                let ps = &self.players[recipient];
                let best = Color::ALL
                    .iter()
                    .copied()
                    .filter(|&c| {
                        let cur = ps.sets[c.idx()].len();
                        cur > 0 && cur < c.set_size() && ps.has_non_rainbow_in(c, &self.catalog)
                    })
                    .max_by_key(|&c| (10 - (c.set_size() - ps.sets[c.idx()].len()), c.base_rent(c.set_size())))
                    .or(preferred)
                    .unwrap_or(Color::DarkBlue);
                self.players[recipient].sets[best.idx()].push(card_id);
            }
            _ => {
                self.players[recipient].bank.push(card_id);
            }
        }
    }

    /// If a color group loses all non-rainbow properties, move any attached Shack/House/Hotel to bank
    /// so buildings never float on an empty/rainbow-only slot.
    fn detach_orphan_buildings(&mut self, p: usize, color: Color) {
        if self.players[p].buildings[color.idx()].is_empty() {
            return;
        }
        let keep = match self.ruleset {
            Ruleset::Classic => self.players[p].is_complete_set(color, &self.catalog),
            Ruleset::NoMercy => self.players[p].has_non_rainbow_in(color, &self.catalog),
        };
        if !keep {
            let mut blds = std::mem::take(&mut self.players[p].buildings[color.idx()]);
            self.players[p].bank.append(&mut blds);
        }
    }

    fn check_immediate_win(&mut self) -> bool {
        if self.winner.is_some() {
            return true;
        }
        // Check active player first, then clockwise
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
                    plays_left,
                    flips_left,
                } => {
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
        self.turn_number += 1;
        if self.turn_number > MAX_TURNS {
            self.is_draw = true;
            return;
        }
        let draw_n = if self.players[p].hand.is_empty() { 5 } else { 2 };
        self.draw_cards(p, draw_n);
        self.plays_left = 3;
        self.flips_left = MAX_FLIPS_PER_TURN;
        self.decision = PendingDecision::MainTurn;
    }

    fn advance_to_next_player(&mut self) {
        let next = (self.active_player + 1) % self.num_players;
        self.start_turn_for(next);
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
