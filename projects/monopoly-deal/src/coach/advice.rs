//! What the coach says about a move in a few words: its tag, the rest of the turn, and why the runner-up
//! is worse.

use super::{color_name, empties_hand, join, one_short, pct, Coach, MoveLine};
use crate::apex::{attack_targets, ApexBot, Phase};
use crate::cards::{CardCategory, CardKind, Color};
use crate::describe::{card_display_name, card_for_hand_slot, describe_action};
use crate::features::{encode_action, ACT_DIM};
use crate::state::{Action, GameState, PendingDecision};

const PLAN_STEPS: usize = 3;
/// A win this likely is what the move is about.
const WINNING: f64 = 0.7;
/// Settling a debt with a card that loses this much of the win odds is never safe.
const COSTLY_GIVE: f64 = -0.06;

/// What a move charges each player it hits.
pub(super) fn bill(state: &GameState, a: Action) -> Option<u32> {
    match a {
        Action::PlayRent { hand_idx, color, double_count, .. } => {
            let seat = state.decision_player();
            let base = state.players[seat].rent_for_color(color, state.ruleset, &state.catalog) as u32;
            let kind = card_for_hand_slot(state, seat, hand_idx).map(|id| state.catalog[id as usize].kind);
            let doubles = match kind {
                Some(CardKind::DualDoubleRent(..) | CardKind::WildDoubleRent) => 1,
                _ => double_count.min(2),
            };
            Some(base << doubles)
        }
        Action::PlayDebtCollector { .. } => Some(5),
        Action::PlayYoink { .. } => Some(10),
        Action::PlayBirthday { .. } => Some(2),
        _ => None,
    }
}

impl Coach<'_> {
    pub(super) fn features(&self, a: Action) -> [f32; ACT_DIM] {
        let mut f = [0.0; ACT_DIM];
        encode_action(self.state, self.me, a, &mut f);
        f
    }

    fn kind_in_hand(&self, h: u8) -> CardKind {
        let id = card_for_hand_slot(self.state, self.me, h).expect("a card in hand");
        self.state.catalog[id as usize].kind
    }

    fn card_name(&self, a: Action) -> String {
        let id = describe_action(self.state, a).card_id;
        id.map_or("that card".into(), |id| card_display_name(self.state.catalog[id as usize].kind))
    }

    fn targets(&self, a: Action) -> Vec<usize> {
        let hits = attack_targets(self.state, a);
        (0..self.state.num_players).filter(|&seat| hits[seat]).collect()
    }

    /// Odds that someone a move hits can cancel it.
    fn shield(&self, a: Action) -> f64 {
        1.0 - self.targets(a).iter().map(|&t| 1.0 - self.read(t).jsn).product::<f64>()
    }

    fn wins(&self, i: usize) -> Option<f64> {
        if self.features(self.legal[i])[36] > 0.5 && self.targets(self.legal[i]).is_empty() {
            return Some(1.0);
        }
        self.rating.lethal.filter(|&(j, _)| j == self.rating.twin[i]).map(|(_, p)| p)
    }

    pub(super) fn bill(&self, a: Action) -> Option<u32> {
        bill(self.state, a)
    }

    /// Whether settling with move `i` hands over something worth keeping.
    pub(super) fn costly_give(&self, i: usize) -> bool {
        let Action::SettleDebt { hand_idx, .. } = self.legal[i] else { return false };
        let kind = self.kind_in_hand(hand_idx);
        self.rating.move_wp[i] - self.rating.win_prob <= COSTLY_GIVE
            || self.bank_value_of(kind) >= 4
            || matches!(kind, CardKind::DealBreaker | CardKind::JustSayNo | CardKind::SuperSlyDeal | CardKind::Repossession | CardKind::ToughLuck)
    }

    pub(super) fn tag(&self, i: usize) -> &'static str {
        let a = self.legal[i];
        let f = self.features(a);
        let targets = self.targets(a);
        if self.wins(i).is_some_and(|p| p >= WINNING) {
            return "Win Now";
        }
        if self.hides_set(i) {
            return "Hides Set";
        }
        if f[35] >= 1.0 {
            return "Complete Set";
        }
        if !targets.is_empty() {
            return self.attack_tag(a, &targets);
        }
        match a {
            Action::EndTurn if self.state.plays_left == 0 => "End Turn",
            Action::EndTurn if self.holds(CardKind::JustSayNo) > 0 && self.sets_of(self.me) > 0 => "Keep Shield",
            Action::EndTurn => "Hold Cards",
            _ if empties_hand(self.state, a) => "Draw 5",
            Action::BankCard { hand_idx } => match self.kind_in_hand(hand_idx) {
                CardKind::Money(_) if self.mine().bank_value(&self.state.catalog) < 5 => "Bank Shield",
                CardKind::Money(_) => "Safe Cash",
                _ => "Cash In",
            },
            Action::FlipWild { .. } => "Free Flip",
            Action::PlayPassGo { .. } => "Fresh Cards",
            Action::PlayGoAgain { .. } => "Extra Turn",
            Action::PlayHouse { .. } | Action::PlayHotel { .. } | Action::PlayShack { .. } => "Raise Rent",
            Action::SettleDebt { hand_idx, .. } => match self.kind_in_hand(hand_idx) {
                _ if self.gift(a).is_some_and(|g| g.hits_you) => "Attacks You",
                _ if self.gift(a).is_some_and(|g| g.finishes_set) => "Feeds a Set",
                k if k.is_property_like() => "Gives Property",
                _ if self.gift(a).is_some_and(|g| !g.must_bank) => "Helps Them",
                _ if self.costly_give(i) => "Costly Give",
                _ => "Safe Give",
            },
            Action::PlayJsn { .. } => match self.pending() {
                Some((_, defender, stack, effect))
                    if stack % 2 == 0 && self.state.is_catastrophic_bomb(defender, effect) =>
                {
                    "Block Threat"
                }
                Some((_, _, stack, _)) if stack % 2 == 1 => "Counter",
                _ => "Use Shield",
            },
            Action::AcceptEffect if self.holds(CardKind::JustSayNo) > 0 => "Save Shield",
            Action::AcceptEffect => "Accept",
            Action::PayBank { .. } => "Pay Cash",
            Action::PayBuilding { .. } => "Keep Set",
            Action::PayProp { color, prop_idx } if self.breaks_set(color, prop_idx) => "Breaks Set",
            Action::PayProp { .. } => "Spare Card",
            Action::PickMarketCrashProp { .. } | Action::PickHeistCard { .. } => "Best Loot",
            Action::KeepTaxBank { .. } | Action::KeepRepossessionProp { .. } => "Keep Best",
            Action::AssignToPlayer { .. } | Action::AssignWithoutShack { .. } => "Least Harm",
            Action::DiscardCard { .. } if i == self.rating.best => "Least Useful",
            Action::DiscardCard { .. } => "Discard",
            _ => "Build Set",
        }
    }

    fn attack_tag(&self, a: Action, targets: &[usize]) -> &'static str {
        let cat = &self.state.catalog;
        let stops_leader = |color: Color| {
            targets.iter().any(|&t| {
                let ps = &self.state.players[t];
                self.sets_of(t) >= 2 && (ps.is_complete_set(color, cat) || one_short(ps, self.state) == Some(color))
            })
        };
        let taken = match a {
            Action::PlaySlyDeal { color, .. } | Action::PlayDealBreaker { color, .. } => Some(color),
            Action::PlayForcedDeal { target_color, .. } => Some(target_color),
            _ => None,
        };
        let strips = matches!(
            a,
            Action::PlayMarketCrash { .. } | Action::PlayRepossession { .. } | Action::PlaySuperSlyDeal { .. }
        );
        if taken.is_some_and(stops_leader) || (strips && targets.iter().any(|&t| self.sets_of(t) >= 2)) {
            return "Block Threat";
        }
        if self.shield(a) >= 0.15 && self.bigger_attack(a).is_some() {
            return "Bait JSN";
        }
        if let Some(bill) = self.bill(a) {
            let short = |&t: &usize| self.state.players[t].total_payable_value(cat) < bill;
            let dips = |&t: &usize| self.state.players[t].bank_value(cat) < bill;
            return match () {
                _ if self.no_mercy() && targets.iter().any(short) => "Debt Chip",
                _ if targets.iter().any(dips) => "Force Cards",
                _ => "Drain Bank",
            };
        }
        match a {
            Action::PlayForcedDebt { .. } => "Debt Chip",
            Action::PlayToughLuck { .. } => "Strip Hand",
            Action::PlayHeist { .. } | Action::PlayUnfairTrade { .. } | Action::PlayTaxCollector { .. } => "Take Cash",
            Action::PlayDealBreaker { .. } => "Steal Set",
            _ => "Steal Card",
        }
    }

    /// The strongest attack still in hand, if `a` could draw out a Just Say No for it.
    fn bigger_attack(&self, a: Action) -> Option<CardKind> {
        let big = [CardKind::DealBreaker, CardKind::SuperSlyDeal, CardKind::Repossession, CardKind::MarketCrash];
        let is_big = matches!(
            a,
            Action::PlayDealBreaker { .. }
                | Action::PlaySuperSlyDeal { .. }
                | Action::PlayRepossession { .. }
                | Action::PlayMarketCrash { .. }
        );
        big.into_iter().find(|&b| !is_big && self.holds(b) > 0)
    }

    /// The best move and what follows it this turn, up to the first draw or answer from someone else.
    pub(super) fn plan(&self, i: usize) -> Vec<String> {
        let mut steps = ApexBot::new("coach", 0).plan(self.state, self.legal[i]);
        if steps.len() > 1 && steps.last().is_some_and(|(s, a)| *a == Action::EndTurn && s.plays_left == 0) {
            steps.pop();
        }
        let label = |(s, a): &(GameState, Action)| super::action_label(s, *a, self.names);
        steps.iter().take(PLAN_STEPS).map(label).collect()
    }

    /// "to ..." for a move.
    pub(super) fn aim(&self, a: Action) -> String {
        let f = self.features(a);
        let cat = &self.state.catalog;
        let card = self.card_name(a);
        let named = |t: u8| self.name(t as usize);
        let who = |targets: &[usize]| match targets {
            [one] => self.name(*one).to_string(),
            _ => "everyone".into(),
        };
        match a {
            Action::EndTurn => "stop here".into(),
            Action::BankCard { hand_idx } => match self.kind_in_hand(hand_idx) {
                CardKind::Money(v) => format!("bank ${v}M"),
                k => format!("bank {card} for ${}M", self.bank_value_of(k)),
            },
            Action::PlayProperty { color, .. } | Action::FlipWild { to_color: color, .. } => {
                let (have, size) = (self.mine().sets[color.idx()].len() + 1, color.set_size());
                let flip = matches!(a, Action::FlipWild { .. });
                match () {
                    _ if f[35] >= 1.0 => format!("complete {}", color_name(color)),
                    _ if flip => format!("flip a wild to {}", color_name(color)),
                    _ if self.mine().is_complete_set(color, cat) => format!("add a spare {}", color_name(color)),
                    _ if have == 1 => format!("start {}", color_name(color)),
                    _ => format!("take {} to {have} of {size}", color_name(color)),
                }
            }
            Action::PlayPassGo { .. } => format!("draw {}", self.draws()),
            Action::PlayGoAgain { .. } => "start another turn".into(),
            Action::PlayHouse { color, .. } | Action::PlayHotel { color, .. } | Action::PlayShack { color, .. } => {
                format!("put a {card} on {}", color_name(color))
            }
            Action::PlayRent { .. } | Action::PlayDebtCollector { .. } | Action::PlayYoink { .. } | Action::PlayBirthday { .. } => {
                format!("charge {} ${}M", who(&self.targets(a)), self.bill(a).unwrap_or(0))
            }
            Action::PlaySlyDeal { target, color, .. } => {
                let end = if f[35] >= 1.0 { " and complete the set" } else { "" };
                format!("take {} from {}{end}", color_name(color), named(target))
            }
            Action::PlayForcedDeal { my_color, target, target_color, .. } => {
                format!("trade {} for {}'s {}", color_name(my_color), named(target), color_name(target_color))
            }
            Action::PlayDealBreaker { target, color, .. } => format!("take {}'s {} set", named(target), color_name(color)),
            Action::PlayForcedDebt { target, .. } => format!("put {} in debt", named(target)),
            Action::PlayHeist { .. } => "raid every Bank".into(),
            Action::PlayUnfairTrade { target, .. } => format!("swap Banks with {}", named(target)),
            Action::PlayTaxCollector { target, .. } => format!("empty {}'s Bank", named(target)),
            Action::PlayMarketCrash { .. } => "take a property from everyone".into(),
            Action::PlaySuperSlyDeal { color, .. } => format!("sweep up {}", color_name(color)),
            Action::PlayRepossession { target, .. } => format!("clear {}'s board", named(target)),
            Action::PlayToughLuck { target, category, .. } => {
                let what = match category {
                    CardCategory::Action => "Action cards",
                    CardCategory::Property => "properties",
                    CardCategory::Money => "cash",
                };
                format!("strip the {what} from {}'s hand", named(target))
            }
            Action::SettleDebt { debt_idx, .. } => {
                format!("give {} your {card}", self.name(self.mine().debt_owed_to[debt_idx as usize] as usize))
            }
            Action::AcceptEffect => "let it happen".into(),
            Action::PlayJsn { .. } => "play Just Say No".into(),
            Action::PayBank { .. } | Action::PayProp { .. } | Action::PayBuilding { .. } => format!("pay with {card}"),
            Action::PickMarketCrashProp { .. } | Action::PickHeistCard { .. } => format!("take {card}"),
            Action::KeepTaxBank { .. } | Action::KeepRepossessionProp { .. } => format!("keep {card}"),
            Action::AssignToPlayer { target } | Action::AssignWithoutShack { target } => format!("give it to {}", named(target)),
            Action::DiscardCard { .. } => format!("discard {card}"),
        }
    }

    fn draws(&self) -> String {
        let n = self.pass_go_draw();
        format!("{n} card{}", if n == 1 { "" } else { "s" })
    }

    /// Why the runner-up is worse, in one sentence.
    pub(super) fn contrast(&self, moves: &[MoveLine]) -> Option<String> {
        let [best, next, ..] = moves else { return None };
        let (a, b) = (self.legal[best.action_idx], self.legal[next.action_idx]);
        let reason = match self.wins(best.action_idx) {
            Some(p) if p >= 1.0 - 1e-9 => "this wins the game now".into(),
            Some(p) if p >= 0.2 => format!("this line wins this turn about {} of the time", pct(p)),
            _ => self.trade_off(a, b),
        };
        let opening = if next.delta_wp > -0.01 { "It is close: you could" } else { "You could" };
        Some(super::humanize(&format!("{opening} {}, but {reason}.", self.aim(b)), &[]))
    }

    fn trade_off(&self, a: Action, b: Action) -> String {
        let cat = &self.state.catalog;
        match &self.state.decision {
            PendingDecision::PayDebt { amount, paid, .. } => return self.payment_trade_off(a, b, (amount - paid) as u32),
            PendingDecision::RespondJsn { .. } => return self.shield_trade_off(b),
            PendingDecision::Discard { .. } => return format!("{} has less left to offer", self.card_name(a)),
            PendingDecision::MainTurn | PendingDecision::DebtCardPlay { .. } => {}
            _ => return format!("it helps you more to {}", self.aim(a)),
        }
        if self.aim(a) == self.aim(b) && !matches!(a, Action::PlayProperty { .. }) {
            return "the two come to the same thing".into();
        }
        let (fa, fb) = (self.features(a), self.features(b));
        if let (Action::SettleDebt { debt_idx, .. }, Action::SettleDebt { .. }) = (a, b) {
            let to = self.name(self.mine().debt_owed_to[debt_idx as usize] as usize);
            let hot = |x: Action| self.gift(x).is_some_and(|g| g.hits_you || g.finishes_set);
            return match () {
                _ if hot(b) && !hot(a) => format!("{} does {to} far less good", self.card_name(a)),
                _ => format!("you will miss {} less", self.card_name(a)),
            };
        }

        let same_card = describe_action(self.state, a).card_id == describe_action(self.state, b).card_id;
        let bank = self.mine().bank_value(cat);
        if self.flip_breaks_set(b) && !self.flip_breaks_set(a) {
            return "that breaks a full set you already have".into();
        }
        if a == Action::EndTurn {
            return self.holding_reason(b);
        }
        if matches!(b, Action::FlipWild { .. }) {
            return "a flip is free, so it can wait until you need it".into();
        }
        if matches!(a, Action::FlipWild { .. }) {
            return format!("the flip to {} is free, so do it first", self.color_of(a));
        }
        if b == Action::EndTurn {
            return format!("that wastes a play you can use to {}", self.aim(a));
        }
        if same_card {
            if let ([ta], [tb]) = (&self.targets(a)[..], &self.targets(b)[..]) {
                return self.target_trade_off(a, *ta, *tb);
            }
            if let Action::BankCard { hand_idx } = a {
                return format!("your ${bank}M Bank needs the ${}M more", self.bank_value_of(self.kind_in_hand(hand_idx)));
            }
        }
        if fa[35] >= 1.0 && fb[35] < 1.0 {
            return format!("a full {} set is worth more", self.color_of(a));
        }
        if matches!(a, Action::PlayPassGo { .. }) && self.state.plays_left > 1 {
            return format!("it is better to draw {} first and choose with more in hand", self.draws());
        }
        let (shield, mine) = (self.shield(b), self.shield(a));
        if shield >= 0.25 && shield > mine + 0.1 {
            return format!("a Just Say No stops that about {} of the time", pct(shield));
        }
        if self.shield(a) >= 0.15 {
            if let Some(big) = self.bigger_attack(a) {
                return format!("this can draw out a Just Say No before your {}", card_display_name(big));
            }
        }
        match (a, b) {
            (Action::PlayProperty { color: x, .. }, Action::PlayProperty { color: y, .. }) => self.color_trade_off(x, y, b),
            (_, Action::BankCard { hand_idx }) if self.wasted_as_cash(self.kind_in_hand(hand_idx)) => {
                format!("{} is worth far more played than banked", self.card_name(b))
            }
            (Action::PlayProperty { .. } | Action::PlayPassGo { .. }, Action::BankCard { .. }) if bank >= 8 => {
                format!("your ${bank}M Bank already covers most bills")
            }
            _ => self.payoff(a),
        }
    }

    fn wasted_as_cash(&self, kind: CardKind) -> bool {
        super::is_steal(kind) || super::is_tempo(kind) || matches!(kind, CardKind::DealBreaker | CardKind::JustSayNo)
    }

    fn color_of(&self, a: Action) -> &'static str {
        describe_action(self.state, a).color.map_or("new", color_name)
    }

    pub(super) fn wild_trade_off(&self, a: Action, b: Action) -> Option<String> {
        let Action::PlayProperty { hand_idx, color: x } = a else { return None };
        let Action::PlayProperty { hand_idx: other, color: y } = b else { return None };
        if !super::is_wild(self.kind_in_hand(hand_idx)) {
            return None;
        }
        if hand_idx == other && x != y {
            return Some(format!(
                "you can flip this wild for free on your turn. Parking it on {} or {} only matters while rivals act",
                color_name(x), color_name(y)
            ));
        }
        let i = self.legal.iter().position(|&action| action == b)?;
        if !matches!(self.kind_in_hand(other), CardKind::Property(_))
            || self.rating.move_wp[i] < self.rating.win_prob - 0.015
            || self.steal_odds() < 0.25
        {
            return None;
        }
        let need = |c: Color| c.set_size().saturating_sub(self.held_in(self.me, c));
        let progress = if need(x) < need(y) {
            format!("the wild pushes your shorter {} set closer to completion", color_name(x))
        } else {
            format!("the wild {}", self.reach(x))
        };
        Some(format!("{progress}. The plain {} property is safer against a steal because you keep the wild in hand", color_name(y)))
    }

    fn color_trade_off(&self, x: Color, y: Color, b: Action) -> String {
        let needs = |c: Color| c.set_size().saturating_sub(self.mine().sets[c.idx()].len() + 1);
        let full = |c: Color| c.base_rent(c.set_size());
        let held = |c: Color| {
            let hand = self.mine().hand.iter();
            hand.filter(|&&id| self.state.catalog[id as usize].kind.can_sit_on_color(c)).count()
        };
        match () {
            _ if x == y && self.card_name(b).contains("Wild") => "a wild is worth keeping loose for a color you need later".into(),
            _ if x == y => format!("either card builds {} the same way", color_name(x)),
            _ if needs(x) < needs(y) => {
                format!("{} is {} away from full and {} is {}", color_name(x), needs(x), color_name(y), needs(y))
            }
            _ if held(x) > held(y) => format!("your hand has more {} to follow it", color_name(x)),
            _ if needs(x) > needs(y) => format!("{} is a smaller loss if someone steals it", color_name(x)),
            _ if full(x) > full(y) => {
                format!("a full {} set charges ${}M against ${}M", color_name(x), full(x), full(y))
            }
            _ => self.build_payoff(x),
        }
    }

    fn build_payoff(&self, color: Color) -> String {
        let cat = &self.state.catalog;
        let mut after = self.mine().clone();
        let now = after.rent_for_color(color, self.state.ruleset, cat);
        let natural = cat.iter().find(|d| d.kind == CardKind::Property(color)).expect("every color has a natural card");
        after.sets[color.idx()].push(natural.id);
        let then = after.rent_for_color(color, self.state.ruleset, cat);
        if then > now && now > 0 {
            return format!("{} rent goes from ${now}M to ${then}M", color_name(color));
        }
        let left = color.set_size().saturating_sub(after.sets[color.idx()].len());
        match left {
            0 => format!("a spare {} can pay a bill without breaking the set", color_name(color)),
            _ => format!("{} then needs only {left} more", color_name(color)),
        }
    }

    /// What a move gets you, as a clause.
    fn payoff(&self, a: Action) -> String {
        let cat = &self.state.catalog;
        let bank = self.mine().bank_value(cat);
        let steal = self.any(|r| r.steal_bomb.max(r.deal_breaker));
        let worth = |seat: usize| self.state.players[seat].bank_value(cat);
        if let Some(bill) = self.bill(a) {
            let targets = self.targets(a);
            let payable = |&t: &usize| self.state.players[t].total_payable_value(cat);
            let broke: Vec<&str> = targets.iter().filter(|t| payable(t) < bill).map(|&t| self.name(t)).collect();
            if self.no_mercy() && !broke.is_empty() {
                return format!("{} cannot cover ${bill}M and would owe you a card", join(&broke));
            }
            let total: u32 = targets.iter().map(|t| payable(t).min(bill)).sum();
            return format!("there is ${total}M to collect right now");
        }
        match a {
            Action::BankCard { .. } if bank < 5 && self.mine().total_properties() > 0 => {
                format!("with ${bank}M in the Bank the next bill would take your properties")
            }
            Action::BankCard { .. } if steal >= 0.3 => {
                format!("cash is safe, and someone holds a property steal {} of the time", pct(steal))
            }
            Action::BankCard { .. } if bank < 5 => format!("you only have ${bank}M to pay the next bill"),
            Action::BankCard { .. } => format!("more than ${bank}M in the Bank keeps your sets out of the next bill"),
            Action::PlayProperty { color, .. } | Action::FlipWild { to_color: color, .. } => self.build_payoff(color),
            Action::PlayPassGo { .. } => format!("{} for one play is the better deal", self.draws()),
            Action::PlayGoAgain { .. } => "a new turn brings 2 cards and 3 more plays".into(),
            Action::PlayHouse { color, .. } => format!("every {} rent grows by $3M", color_name(color)),
            Action::PlayHotel { color, .. } => format!("every {} rent grows by $4M", color_name(color)),
            Action::PlayShack { color, .. } => format!("every {} rent grows by $5M", color_name(color)),
            Action::PlaySlyDeal { target, color, .. } | Action::PlayForcedDeal { target, target_color: color, .. } => {
                let victim = &self.state.players[target as usize];
                match one_short(victim, self.state) == Some(color) {
                    true => format!("this stops {} one card short of {}", self.name(target as usize), color_name(color)),
                    false => {
                        let have = (self.mine().sets[color.idx()].len() + 1).min(color.set_size());
                        format!("this takes {} to {have} of {} at a rival's cost", color_name(color), color.set_size())
                    }
                }
            }
            Action::PlayDealBreaker { target, .. } => format!("{} loses a whole set", self.name(target as usize)),
            Action::PlayForcedDebt { target, .. } => format!("{} would have to hand you a card next turn", self.name(target as usize)),
            Action::PlayUnfairTrade { target, .. } => {
                format!("this swaps your ${bank}M for {}'s ${}M", self.name(target as usize), worth(target as usize))
            }
            Action::PlayTaxCollector { target, .. } => {
                format!("{} has ${}M in the Bank and keeps one card of it", self.name(target as usize), worth(target as usize))
            }
            Action::PlayHeist { .. } => "this takes a card out of every rival Bank".into(),
            Action::PlayMarketCrash { .. } => "every rival loses the property you pick".into(),
            Action::PlaySuperSlyDeal { color, .. } => {
                let owned = |seat: usize| self.state.players[seat].sets.iter().flatten();
                let hit = |&&id: &&u16| cat[id as usize].kind.can_sit_on_color(color);
                let cards: usize = self.opponents().into_iter().map(|seat| owned(seat).filter(hit).count()).sum();
                format!("this sweeps up {cards} card{} at once", if cards == 1 { "" } else { "s" })
            }
            Action::PlayRepossession { target, .. } => {
                let cards = self.state.players[target as usize].total_properties();
                format!("{} drops from {cards} properties to one", self.name(target as usize))
            }
            Action::PlayToughLuck { target, category: CardCategory::Action, .. } => {
                let t = target as usize;
                format!("this strips {}'s steals and a Just Say No held {} of the time", self.name(t), pct(self.read(t).jsn))
            }
            Action::PlayToughLuck { target, .. } => format!("this thins {}'s hand before it is played", self.name(target as usize)),
            _ => format!("it is better to {}", self.aim(a)),
        }
    }

    fn holding_reason(&self, b: Action) -> String {
        let steal = self.any(|r| r.steal_bomb.max(r.deal_breaker));
        match b {
            Action::PlayProperty { .. } if steal >= 0.25 => {
                format!("on the table it can be stolen, and someone holds a steal {} of the time", pct(steal))
            }
            Action::BankCard { hand_idx } if !matches!(self.kind_in_hand(hand_idx), CardKind::Money(_)) => {
                format!("{} is worth more in hand than as cash", self.card_name(b))
            }
            _ if self.shield(b) >= 0.25 => format!("a Just Say No stops that about {} of the time", pct(self.shield(b))),
            Action::FlipWild { from_color, .. } => format!("the wild does more on {}", color_name(from_color)),
            _ => format!("{} is worth more on a later turn", self.card_name(b)),
        }
    }

    fn target_trade_off(&self, a: Action, ta: usize, tb: usize) -> String {
        let cat = &self.state.catalog;
        let (ja, jb) = (self.read(ta).jsn, self.read(tb).jsn);
        let (sa, sb) = (self.sets_of(ta), self.sets_of(tb));
        let (na, nb) = (self.name(ta), self.name(tb));
        let cash = |t: usize| self.state.players[t].bank_value(cat);
        match () {
            _ if ta == tb => self.payoff(a),
            _ if sa > sb => format!("{na} has {sa} full set{} and is the bigger threat", if sa == 1 { "" } else { "s" }),
            _ if jb > ja + 0.08 => format!("{nb} holds a Just Say No {} of the time, against {} for {na}", pct(jb), pct(ja)),
            _ if self.bill(a).is_some_and(|bill| cash(ta) < bill && cash(tb) >= bill) => {
                format!("{na} cannot cover it with cash and {nb} can")
            }
            _ => self.payoff(a),
        }
    }

    fn payment_trade_off(&self, a: Action, b: Action, due: u32) -> String {
        let value = |x: Action| describe_action(self.state, x).pay_value.unwrap_or(0);
        let (va, vb) = (value(a), value(b));
        let broken = |x: Action| match x {
            Action::PayProp { color, prop_idx } => Some(color).filter(|&c| self.breaks_set(c, prop_idx)),
            _ => None,
        };
        match (broken(a), broken(b)) {
            (None, Some(color)) => return format!("that breaks your full {} set", color_name(color)),
            _ if vb > due && va < vb => return format!("that overpays by ${}M and you get no change", vb - due),
            _ => {}
        }
        match (a, b) {
            (Action::PayBank { .. }, Action::PayProp { .. }) => "cash is easier to replace than a property".into(),
            (Action::PayProp { .. }, Action::PayBank { .. }) => format!("your Bank matters more here than {}", self.card_name(a)),
            _ if va > vb => format!("{} covers more of the bill at once", self.card_name(a)),
            _ => format!("you will miss {} less", self.card_name(a)),
        }
    }

    fn shield_trade_off(&self, b: Action) -> String {
        let Some((_, defender, stack, effect)) = self.pending() else { return "the other answer is safer".into() };
        let name = self.effect_name(effect);
        let what = name.split(" (").next().unwrap();
        let wrecks = defender == self.me && self.state.is_catastrophic_bomb(defender, effect);
        match b {
            Action::AcceptEffect if stack % 2 == 1 => format!("a counter still gets you {what}"),
            Action::AcceptEffect if wrecks => format!("{what} would wreck your board"),
            Action::AcceptEffect if Phase::of(self.state, self.me).behind => "you are behind and cannot afford the hit".into(),
            Action::AcceptEffect => format!("{what} costs you more than the shield does"),
            _ if defender != self.me && stack % 2 == 0 => "it is not aimed at you".into(),
            _ => format!("the shield is worth more later than stopping {what}"),
        }
    }
}
