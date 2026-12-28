//! Why a rival made a move the table saw. Reads the played card and the public table, never the rest of a hand.

use super::{action_label, color_name, humanize, is_tempo, one_short, ordinal};
use super::advice::bill;
use crate::apex::attack_targets;
use crate::cards::{CardCategory, CardKind, Color, Ruleset};
use crate::describe::{card_display_name, card_for_hand_slot, describe_effect};
use crate::json::json_str;
use crate::state::{Action, GameState, PendingDecision, PlayerState};
use crate::suphx::is_steal;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BotNote {
    pub actor: String,
    pub label: String,
    pub tag: &'static str,
    pub why: String,
}

impl BotNote {
    pub fn to_json(&self) -> String {
        let [actor, label, tag, why] = [&self.actor, &self.label, self.tag, &self.why].map(json_str);
        format!(r#"{{"actor":{actor},"label":{label},"tag":{tag},"why":{why}}}"#)
    }
}

/// `None` for routine steps: ending the turn, paying, picking, discarding, and letting something happen.
pub fn bot_note(state: &GameState, action: Action, names: &[String]) -> Option<BotNote> {
    let seat = state.decision_player();
    let (tag, why) = Table { state, seat, names }.explain(action)?;
    let why = match state.decision {
        PendingDecision::DebtCardPlay { .. } => "A card handed over for a Debt Chip has to be played at once.".into(),
        _ => humanize(&why, names),
    };
    Some(BotNote { actor: names[seat].clone(), label: action_label(state, action, names), tag, why })
}

struct Table<'a> {
    state: &'a GameState,
    seat: usize,
    names: &'a [String],
}

impl Table<'_> {
    fn ps(&self, seat: usize) -> &PlayerState {
        &self.state.players[seat]
    }

    fn who(&self, seat: usize) -> &str {
        if seat == 0 { "you" } else { &self.names[seat] }
    }

    fn whose(&self, seat: usize) -> String {
        if seat == 0 { "your".into() } else { format!("{}'s", self.names[seat]) }
    }

    fn sets(&self, seat: usize) -> u8 {
        self.ps(seat).complete_sets_count(&self.state.catalog)
    }

    fn bank(&self, seat: usize) -> u32 {
        self.ps(seat).bank_value(&self.state.catalog)
    }

    fn no_mercy(&self) -> bool {
        self.state.ruleset == Ruleset::NoMercy
    }

    fn explain(&self, action: Action) -> Option<(&'static str, String)> {
        let cat = &self.state.catalog;
        if let Some(amount) = bill(self.state, action) {
            return Some(self.charge(action, amount));
        }
        Some(match action {
            Action::BankCard { hand_idx } => self.banking(hand_idx),
            Action::PlayProperty { hand_idx, color } => {
                let id = card_for_hand_slot(self.state, self.seat, hand_idx)?;
                let mut after = self.ps(self.seat).clone();
                after.sets[color.idx()].push(id);
                self.building(color, &after)
            }
            Action::FlipWild { from_color, card_idx, to_color } => {
                let mut after = self.ps(self.seat).clone();
                let id = after.sets[from_color.idx()].remove(card_idx as usize);
                after.sets[to_color.idx()].push(id);
                if after.complete_sets_count(cat) <= self.sets(self.seat) {
                    return None;
                }
                let (tag, why) = self.building(to_color, &after);
                (tag, format!("Moving a wild is free. {why}"))
            }
            Action::PlayHouse { color, .. } | Action::PlayHotel { color, .. } | Action::PlayShack { color, .. } => {
                let rent = self.ps(self.seat).rent_for_color(color, self.state.ruleset, cat) as u32;
                let more = match action {
                    Action::PlayHouse { .. } => 3,
                    Action::PlayHotel { .. } => 4,
                    _ => 5,
                };
                ("Raise Rent", format!("Raises {} rent from ${rent}M to ${}M for the next charge.", color_name(color), rent + more))
            }
            Action::PlayPassGo { .. } if self.state.plays_left > 1 => {
                ("Fresh Cards", "Draws fresh cards early on the turn to widen options.".into())
            }
            Action::PlayPassGo { .. } => ("Fresh Cards", "Uses the last play to refill the hand for next turn.".into()),
            Action::PlayGoAgain { .. } => ("Extra Turn", "Buys 2 more cards and 3 more plays before anyone can answer.".into()),
            Action::PlaySlyDeal { target, color, .. } | Action::PlayForcedDeal { target, target_color: color, .. } => {
                self.theft(target as usize, color)
            }
            Action::PlayDealBreaker { target, color, .. } => {
                let t = target as usize;
                let (mine, theirs) = (self.sets(self.seat) + 1, self.sets(t).saturating_sub(1));
                let why = format!(
                    "Breaks {} set progress while shifting the race: the full {} set changes hands, {mine} of 3 against {theirs}.",
                    self.whose(t), color_name(color)
                );
                ("Steal Set", why)
            }
            Action::PlaySuperSlyDeal { color, .. } => {
                let hit = |ps: &PlayerState| ps.sets.iter().flatten().filter(|&&id| cat[id as usize].kind.can_sit_on_color(color)).count();
                let cards: usize = (0..self.state.num_players).filter(|&s| s != self.seat).map(|s| hit(self.ps(s))).sum();
                let s = if cards == 1 { "" } else { "s" };
                ("Steal Sweep", format!("Breaks set progress while shifting the race: {cards} card{s} that can be {} move at once.", color_name(color)))
            }
            Action::PlayRepossession { target, .. } => {
                let t = target as usize;
                let why = format!("Clears {} board from {} properties down to one.", self.whose(t), self.ps(t).total_properties());
                ("Clear Board", why)
            }
            Action::PlayMarketCrash { .. } => ("Steal Card", "Takes the best property from every rival, even out of a full set.".into()),
            Action::PlayForcedDebt { target, .. } => {
                let why = format!("A Debt Chip costs {} a card at the start of the next turn.", self.who(target as usize));
                ("Debt Chip", why)
            }
            Action::PlayHeist { .. } => ("Take Cash", "Takes a card from every rival Bank, so the next charge is harder to cover.".into()),
            Action::PlayUnfairTrade { target, .. } => {
                let t = target as usize;
                ("Take Cash", format!("Swaps a ${}M Bank for {} ${}M.", self.bank(self.seat), self.whose(t), self.bank(t)))
            }
            Action::PlayTaxCollector { target, .. } => {
                let t = target as usize;
                ("Take Cash", format!("Empties {} ${}M Bank down to one card, so the next charge hits properties.", self.whose(t), self.bank(t)))
            }
            Action::PlayToughLuck { target, category, .. } => ("Strip Hand", self.strip(target as usize, category)),
            Action::PlayJsn { .. } => return self.shield(),
            Action::SettleDebt { debt_idx, .. } => {
                let creditor = self.ps(self.seat).debt_owed_to[debt_idx as usize] as usize;
                ("Settle Debt", format!("Owes {} a Debt Chip, and clearing it comes before any other play.", self.who(creditor)))
            }
            _ => return None,
        })
    }

    fn charge(&self, action: Action, amount: u32) -> (&'static str, String) {
        let cat = &self.state.catalog;
        let hits = attack_targets(self.state, action);
        let weakest = (0..self.state.num_players).filter(|&s| hits[s]).min_by_key(|&s| self.bank(s));
        let Some(t) = weakest else { return ("Charge", "Turns the card into cash now.".into()) };
        let (who, bank) = (self.whose(t), self.bank(t));
        let all = self.ps(t).total_payable_value(cat);
        match () {
            _ if all == 0 && !self.no_mercy() => ("Charge", format!("Keeps up the pressure, though {} table is empty.", who)),
            _ if all < amount && self.no_mercy() => {
                ("Debt Chip", format!("Pressures a low bank to drain cash or force a Debt Chip: {who} whole table is worth ${all}M."))
            }
            _ if bank < amount => {
                ("Force Cards", format!("Pressures a low bank: {who} ${bank}M cannot cover ${amount}M, so properties have to move."))
            }
            _ => ("Drain Bank", format!("Takes ${amount}M out of {who} ${bank}M Bank, so a later charge can reach properties.")),
        }
    }

    fn banking(&self, hand_idx: u8) -> (&'static str, String) {
        let card = card_for_hand_slot(self.state, self.seat, hand_idx).map(|id| &self.state.catalog[id as usize]);
        let Some(card) = card else { return ("Build Bank", "Builds cash for the next bill.".into()) };
        let after = self.bank(self.seat) + card.bank_value as u32;
        let buffer = match () {
            _ if self.no_mercy() && after >= 10 => format!("At ${after}M even a $10M Yoink! is covered."),
            _ if self.no_mercy() => format!("Builds cash buffer to ${after}M so rent won't force property payments or a Debt Chip."),
            _ if after >= 8 => format!("At ${after}M most bills stay away from the properties."),
            _ => format!("Builds cash buffer to ${after}M so rent won't force property payments."),
        };
        match card.kind {
            CardKind::Money(_) => ("Build Bank", buffer),
            k => {
                let strong = is_steal(k) || is_tempo(k) || matches!(k, CardKind::DealBreaker | CardKind::JustSayNo);
                let gave_up = if strong { ", giving up a strong card" } else { "" };
                ("Cash In", format!("Uses {} as ${}M cash{gave_up}. {buffer}", card_display_name(k), card.bank_value))
            }
        }
    }

    fn building(&self, color: Color, after: &PlayerState) -> (&'static str, String) {
        let cat = &self.state.catalog;
        let before = self.ps(self.seat);
        let (name, size, have) = (color_name(color), color.set_size(), after.sets[color.idx()].len());
        if after.is_complete_set(color, cat) && !before.is_complete_set(color, cat) {
            let sets = after.complete_sets_count(cat);
            let next = if sets == 2 { " One more wins the game." } else { "" };
            return ("Complete Set", format!("Completes {name}, a {} full set.{next}", ordinal(sets)));
        }
        if before.is_complete_set(color, cat) {
            return ("Spare Card", format!("{name} is already full, so a spare can pay a bill without breaking it."));
        }
        if have == 1 {
            return ("Build Set", format!("Starts {name}, which needs {size} cards."));
        }
        let rent = |ps: &PlayerState| ps.rent_for_color(color, self.state.ruleset, cat);
        let left = size.saturating_sub(have);
        let need = if left == 0 { "it still needs a real card of the color".into() } else { format!("{left} more completes it") };
        ("Build Set", format!("Advances {name} to {have} of {size} and raises its rent from ${}M to ${}M. For a full set, {need}.", rent(before), rent(after)))
    }

    fn theft(&self, target: usize, color: Color) -> (&'static str, String) {
        let have = self.ps(self.seat).sets[color.idx()].len() + 1;
        let mut out = match have {
            h if h >= color.set_size() => format!("Takes the {} card that finishes a set.", color_name(color)),
            h => format!("Takes {} to {h} of {} at {} cost.", color_name(color), color.set_size(), self.whose(target)),
        };
        if one_short(self.ps(target), self.state) == Some(color) {
            out += &format!(" It also stops {} one card short.", self.who(target));
        }
        ("Steal Card", out)
    }

    fn strip(&self, target: usize, category: CardCategory) -> String {
        let cards = self.ps(target).hand.len();
        match category {
            CardCategory::Action if cards >= 5 => "Strips shields and attack cards from a full hand before going for sets.".into(),
            CardCategory::Action => format!("Strips any shield or attack card from {} {cards}-card hand.", self.whose(target)),
            CardCategory::Property => format!("Takes every property in {} {cards}-card hand before it reaches the table.", self.whose(target)),
            CardCategory::Money => format!("Takes the loose cash in {} {cards}-card hand before it is banked.", self.whose(target)),
        }
    }

    fn shield(&self) -> Option<(&'static str, String)> {
        let PendingDecision::RespondJsn { defender, jsn_count, effect, .. } = &self.state.decision else { return None };
        let name = describe_effect(effect, &self.state.catalog);
        let what = name.split(" (").next().unwrap_or(&name);
        Some(match () {
            _ if jsn_count % 2 == 1 => ("Counter", format!("Cancels the block, so {what} goes through after all.")),
            _ if self.state.is_catastrophic_bomb(*defender, effect) => {
                ("Block Threat", format!("{what} would have cost a set or most of the board."))
            }
            _ => {
                let count = self.ps(self.seat).total_properties();
                let cards = if count == 1 { "property" } else { "properties" };
                ("Use Shield", format!("Stops {what}, keeping ${}M in the Bank and {count} {cards} safe.", self.bank(self.seat)))
            }
        })
    }
}
