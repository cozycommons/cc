//! Meta-game experiments: strong-bot self-play, single-rule deviations, and altered decks.
//!
//! Every experiment writes one JSON object per line. Differences are paired: both arms play the
//! same shuffles from the same seats, and standard errors treat each deal as one observation.

use crate::apex::{action_kind, standing, ApexBot, Phase};
use crate::apex_tune::{mix_seed, parallel_map};
use crate::bots::Bot;
use crate::cards::{build_catalog, CardCategory, CardKind, Color, Ruleset};
use crate::rng::Rng;
use crate::state::{Action, GameState, PendingDecision, PendingEffect, MAX_PLAYERS};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::Path;

const DEAL_STREAM: u64 = 0x5354_5544;

/// One restriction laid over a strong bot. Whatever it forbids, the bot still takes a win it can
/// reach this turn, because `ApexBot` checks for one before it looks at the offered actions.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Rule {
    /// Never play more than this many cards in a turn.
    PlayCap(u8),
    /// Never stop while a play is left and any card can be played or banked.
    DumpHand,
    /// Lay no property in the first two turns.
    SlowOpening,
    /// Lay no property unless it wins now or the hand is over seven cards.
    HoldProperties,
    /// Do not finish a second full set from hand unless it wins now.
    HideSecondSet,
    /// Lay no property while the hand has money and the bank is under $5M.
    BankFirst,
    /// Bank nothing while a property can be laid.
    PropertyFirst,
    /// Bank only money cards.
    NeverBankActions,
    /// Charge no rent under $3M.
    WaitForBigRent,
    /// Use a Deal Breaker only when it wins now.
    SaveDealBreaker,
    /// Use a Deal Breaker the first time it can take a set.
    FireDealBreaker,
    /// Answer only property theft with Just Say No.
    SaveJustSayNo,
    /// Answer the first action with Just Say No, whatever it is.
    FireJustSayNo,
    // The Salvage rules apply only while behind: a rival has two full sets and this seat has fewer.
    /// Never stop while a play is left and any card can be played or banked.
    SalvageDumpHand,
    /// Bank nothing unless banking is the only way to use a card.
    SalvageNeverBank,
    /// Aim targeted attacks at a rival with two full sets whenever one can be hit.
    SalvageAttackLeader,
    /// Neither bank nor stop while a property can be laid.
    SalvageRaceProperties,
    /// Play a steal whenever one is legal.
    SalvageFireSteal,
    /// Answer only property theft with Just Say No.
    SalvageSaveJustSayNo,
    // The Opening rules apply only in the first two rounds.
    /// Never stop while a play is left and any card can be played or banked.
    OpeningDumpHand,
    /// Lay no property while the hand has money and the bank is under $6M.
    OpeningBankFirst,
    /// Bank nothing while a property can be laid.
    OpeningPropertyFirst,
    /// Play every draw card before anything else.
    DrawFirst,
    /// With Go Again in hand, use the other plays first and spend the last one on it.
    GoAgainLast,
    /// Lay no wild unless it finishes a set or the hand is over seven cards.
    HoldWilds,
    /// Lay nothing on a larger color while a card can go on an unfinished two-card color.
    DuosFirst,
    /// Bank nothing once the bank holds this much, unless the hand is over seven cards.
    BankCap(u32),
    /// Name only this category with Tough Luck.
    ToughLuck(CardCategory),
    /// Answer only Deal Breaker, Super Sly Deal, Repossession and Market Crash with Just Say No.
    JsnOnlyBombs,
    /// Aim targeted attacks at the strongest rival, with three or more players.
    FocusLeader,
    /// With two full sets and money in hand, bank $10M before laying more, unless it wins now.
    AheadBankFortress,
}

/// The first rules in `RULES`. They filter what the bot is offered, and stay as they were so old
/// results still reproduce. Later rules go through `RuleBot::steer`.
const ORIGINAL_RULES: usize = 14;

pub const RULES: [(&str, Rule); 36] = [
    ("play_cap_1", Rule::PlayCap(1)),
    ("play_cap_2", Rule::PlayCap(2)),
    ("dump_hand", Rule::DumpHand),
    ("slow_opening", Rule::SlowOpening),
    ("hold_properties", Rule::HoldProperties),
    ("hide_second_set", Rule::HideSecondSet),
    ("bank_first", Rule::BankFirst),
    ("property_first", Rule::PropertyFirst),
    ("never_bank_actions", Rule::NeverBankActions),
    ("wait_for_big_rent", Rule::WaitForBigRent),
    ("save_deal_breaker", Rule::SaveDealBreaker),
    ("fire_deal_breaker", Rule::FireDealBreaker),
    ("save_just_say_no", Rule::SaveJustSayNo),
    ("fire_just_say_no", Rule::FireJustSayNo),
    ("salvage_dump_hand", Rule::SalvageDumpHand),
    ("salvage_never_bank", Rule::SalvageNeverBank),
    ("salvage_attack_leader", Rule::SalvageAttackLeader),
    ("salvage_race_properties", Rule::SalvageRaceProperties),
    ("salvage_fire_steal", Rule::SalvageFireSteal),
    ("salvage_save_jsn", Rule::SalvageSaveJustSayNo),
    ("opening_dump_hand", Rule::OpeningDumpHand),
    ("opening_bank_first", Rule::OpeningBankFirst),
    ("opening_props_first", Rule::OpeningPropertyFirst),
    ("play_draw_first", Rule::DrawFirst),
    ("go_again_last", Rule::GoAgainLast),
    ("hold_wilds", Rule::HoldWilds),
    ("duos_first", Rule::DuosFirst),
    ("bank_cap_4", Rule::BankCap(4)),
    ("bank_cap_10", Rule::BankCap(10)),
    ("bank_cap_20", Rule::BankCap(20)),
    ("tough_luck_action", Rule::ToughLuck(CardCategory::Action)),
    ("tough_luck_property", Rule::ToughLuck(CardCategory::Property)),
    ("tough_luck_money", Rule::ToughLuck(CardCategory::Money)),
    ("jsn_only_bombs", Rule::JsnOnlyBombs),
    ("focus_leader", Rule::FocusLeader),
    ("ahead_bank_fortress", Rule::AheadBankFortress),
];

pub struct RuleBot<'a> {
    pub base: &'a dyn Bot,
    pub rule: Rule,
}

fn takes_property(effect: &PendingEffect) -> bool {
    matches!(
        effect,
        PendingEffect::SlyDeal { .. }
            | PendingEffect::ForcedDeal { .. }
            | PendingEffect::DealBreaker { .. }
            | PendingEffect::MarketCrash
            | PendingEffect::SuperSlyDeal { .. }
            | PendingEffect::Repossession
    )
}

fn is_play(action: &Action) -> bool {
    !matches!(action, Action::EndTurn | Action::FlipWild { .. })
}

/// The one opponent `action` is aimed at, if it is aimed at one.
fn aimed_at(action: Action) -> Option<usize> {
    match action {
        Action::PlayRent { target, .. } => target.map(usize::from),
        Action::PlayDebtCollector { target, .. }
        | Action::PlaySlyDeal { target, .. }
        | Action::PlayForcedDeal { target, .. }
        | Action::PlayDealBreaker { target, .. }
        | Action::PlayYoink { target, .. }
        | Action::PlayForcedDebt { target, .. }
        | Action::PlayUnfairTrade { target, .. }
        | Action::PlayTaxCollector { target, .. }
        | Action::PlayRepossession { target, .. }
        | Action::PlayToughLuck { target, .. } => Some(target as usize),
        _ => None,
    }
}

impl RuleBot<'_> {
    /// Actions the rule insists on. The bot chooses freely when there are none.
    fn forced(&self, s: &GameState, legal: &[Action]) -> Vec<Action> {
        let wanted = |a: &Action| match self.rule {
            Rule::DrawFirst => matches!(a, Action::PlayPassGo { .. }),
            Rule::SalvageFireSteal => {
                matches!(
                    a,
                    Action::PlayDealBreaker { .. }
                        | Action::PlaySuperSlyDeal { .. }
                        | Action::PlayMarketCrash { .. }
                        | Action::PlayRepossession { .. }
                        | Action::PlaySlyDeal { .. }
                ) && Phase::of(s, s.active_player).behind
            }
            _ => false,
        };
        legal.iter().copied().filter(wanted).collect()
    }

    fn allows(&self, s: &GameState, legal: &[Action], action: Action) -> bool {
        let me = s.active_player;
        let ps = &s.players[me];
        let cat = &s.catalog;
        let lays_property = matches!(action, Action::PlayProperty { .. });
        let banks = matches!(action, Action::BankCard { .. });
        let stops_early = || action == Action::EndTurn && s.plays_left > 0 && legal.iter().any(is_play);
        let can_lay = || legal.iter().any(|a| matches!(a, Action::PlayProperty { .. }));
        let holds_money = || ps.hand.iter().any(|&id| matches!(cat[id as usize].kind, CardKind::Money(_)));
        let after = || {
            let mut next = s.clone();
            next.step(action);
            next
        };
        match self.rule {
            Rule::PlayCap(_) | Rule::FireDealBreaker => true,
            Rule::DumpHand => {
                let playable = legal
                    .iter()
                    .any(|a| !matches!(a, Action::EndTurn | Action::FlipWild { .. }));
                !(action == Action::EndTurn && s.plays_left > 0 && playable)
            }
            Rule::SlowOpening => !lays_property || s.turn_number > 2 * s.num_players as u32,
            Rule::HoldProperties => !lays_property || ps.hand.len() > 7,
            Rule::HideSecondSet => {
                let sets = ps.complete_sets_count(cat);
                if !lays_property || sets != 1 {
                    return true;
                }
                let mut next = s.clone();
                next.step(action);
                next.players[me].complete_sets_count(cat) <= sets
            }
            Rule::BankFirst => {
                let has_money =
                    ps.hand.iter().any(|&id| matches!(cat[id as usize].kind, CardKind::Money(_)));
                !(lays_property && has_money && ps.bank_value(cat) < 5)
            }
            Rule::PropertyFirst => {
                !(matches!(action, Action::BankCard { .. })
                    && legal.iter().any(|a| matches!(a, Action::PlayProperty { .. })))
            }
            Rule::NeverBankActions => match action {
                Action::BankCard { hand_idx } => {
                    matches!(cat[ps.hand[hand_idx as usize] as usize].kind, CardKind::Money(_))
                }
                _ => true,
            },
            Rule::WaitForBigRent => match action {
                Action::PlayRent { color, .. } => ps.rent_for_color(color, s.ruleset, cat) >= 3,
                _ => true,
            },
            Rule::SaveDealBreaker => !matches!(action, Action::PlayDealBreaker { .. }),
            Rule::SaveJustSayNo | Rule::FireJustSayNo => true,
            Rule::SalvageFireSteal | Rule::SalvageSaveJustSayNo | Rule::JsnOnlyBombs | Rule::DrawFirst => true,
            Rule::SalvageDumpHand => !(stops_early() && Phase::of(s, me).behind),
            Rule::SalvageNeverBank => {
                let other_play = || legal.iter().any(|a| is_play(a) && !matches!(a, Action::BankCard { .. }));
                !(banks && other_play() && Phase::of(s, me).behind)
            }
            Rule::SalvageAttackLeader => {
                let at_two = |a: Action| aimed_at(a).is_some_and(|t| s.players[t].complete_sets_count(cat) >= 2);
                aimed_at(action).is_none()
                    || at_two(action)
                    || !legal.iter().any(|&a| at_two(a))
                    || !Phase::of(s, me).behind
            }
            Rule::SalvageRaceProperties => {
                !((banks || action == Action::EndTurn) && can_lay() && Phase::of(s, me).behind)
            }
            Rule::OpeningDumpHand => !(stops_early() && Phase::of(s, me).opening),
            Rule::OpeningBankFirst => {
                !(lays_property && Phase::of(s, me).opening && holds_money() && ps.bank_value(cat) < 6)
            }
            Rule::OpeningPropertyFirst => !(banks && Phase::of(s, me).opening && can_lay()),
            Rule::GoAgainLast => {
                let spends_go_again = |a: Action| action_kind(s, a) == Some(CardKind::GoAgain);
                let waits = s.plays_left > 1
                    && legal.iter().any(|&a| spends_go_again(a))
                    && legal.iter().any(|&a| is_play(&a) && !spends_go_again(a));
                !(waits && (action == Action::EndTurn || spends_go_again(action)))
            }
            Rule::HoldWilds => {
                let wild = matches!(
                    action_kind(s, action),
                    Some(CardKind::DualWild(_, _) | CardKind::RainbowWild)
                );
                !(lays_property && wild)
                    || ps.hand.len() > 7
                    || after().players[me].complete_sets_count(cat) > ps.complete_sets_count(cat)
            }
            Rule::DuosFirst => {
                let feeds_duo = |a: &Action| match *a {
                    Action::PlayProperty { color, .. } => {
                        color.set_size() == 2
                            && !ps.is_complete_set(color, cat)
                            && action_kind(s, *a) != Some(CardKind::RainbowWild)
                    }
                    _ => false,
                };
                match action {
                    Action::PlayProperty { color, .. } if color.set_size() > 2 => !legal.iter().any(feeds_duo),
                    _ => true,
                }
            }
            Rule::BankCap(cap) => !(banks && ps.bank_value(cat) >= cap && ps.hand.len() <= 7),
            Rule::ToughLuck(only) => match action {
                Action::PlayToughLuck { category, .. } => category == only,
                _ => true,
            },
            Rule::FocusLeader => {
                let Some(target) = aimed_at(action).filter(|_| s.num_players > 2) else {
                    return true;
                };
                (0..s.num_players).all(|o| o == me || standing(s, o) <= standing(s, target))
            }
            Rule::AheadBankFortress => {
                !(lays_property
                    && ps.complete_sets_count(cat) == 2
                    && holds_money()
                    && ps.bank_value(cat) < 10
                    && after().winner != Some(me))
            }
        }
    }
}

impl RuleBot<'_> {
    /// Plays the base bot's own choice unless the rule objects, so games differ only where it binds.
    fn steer(&self, s: &GameState, legal: &[Action], rng: &mut Rng) -> Action {
        let mut offered = self.forced(s, legal);
        if offered.is_empty() {
            let free = self.base.choose_action(s, legal, rng);
            if self.allows(s, legal, free) {
                return free;
            }
            // A bot told to keep playing must use a card, not shuffle its wilds.
            let may_stop = self.allows(s, legal, Action::EndTurn);
            offered.extend(
                legal.iter().copied().filter(|a| (may_stop || is_play(a)) && self.allows(s, legal, *a)),
            );
            if offered.is_empty() {
                return free;
            }
        }
        // `ApexBot` plays a lone offer without looking for a win, so a lone offer is made twice.
        if offered.len() == 1 {
            offered.push(offered[0]);
        }
        self.base.choose_action(s, &offered, rng)
    }
}

impl Bot for RuleBot<'_> {
    fn name(&self) -> &str {
        "rule"
    }

    fn choose_action(&self, s: &GameState, legal: &[Action], rng: &mut Rng) -> Action {
        match &s.decision {
            PendingDecision::MainTurn if !matches!(legal[0], Action::SettleDebt { .. }) => {
                if let Rule::PlayCap(cap) = self.rule {
                    let mut view = s.clone();
                    view.plays_left = s.plays_left.saturating_sub(3 - cap);
                    let allowed = view.legal_actions();
                    return self.base.choose_action(&view, &allowed, rng);
                }
                if self.rule == Rule::FireDealBreaker {
                    let breakers: Vec<Action> = legal
                        .iter()
                        .copied()
                        .filter(|a| matches!(a, Action::PlayDealBreaker { .. }))
                        .collect();
                    if !breakers.is_empty() {
                        return self.base.choose_action(s, &breakers, rng);
                    }
                }
                if !RULES[..ORIGINAL_RULES].iter().any(|&(_, rule)| rule == self.rule) {
                    return self.steer(s, legal, rng);
                }
                let allowed: Vec<Action> =
                    legal.iter().copied().filter(|&a| self.allows(s, legal, a)).collect();
                let offered = if allowed.is_empty() { legal } else { &allowed };
                self.base.choose_action(s, offered, rng)
            }
            PendingDecision::RespondJsn { defender, whose_turn, jsn_count: 0, effect, .. }
                if defender == whose_turn =>
            {
                match self.rule {
                    Rule::SaveJustSayNo if !takes_property(effect) => Action::AcceptEffect,
                    Rule::SalvageSaveJustSayNo
                        if !takes_property(effect) && Phase::of(s, *defender).behind =>
                    {
                        Action::AcceptEffect
                    }
                    Rule::JsnOnlyBombs
                        if !matches!(
                            effect,
                            PendingEffect::DealBreaker { .. }
                                | PendingEffect::SuperSlyDeal { .. }
                                | PendingEffect::Repossession
                                | PendingEffect::MarketCrash
                        ) =>
                    {
                        Action::AcceptEffect
                    }
                    Rule::FireJustSayNo => legal
                        .iter()
                        .copied()
                        .find(|&a| a != Action::AcceptEffect)
                        .unwrap_or(Action::AcceptEffect),
                    _ => self.base.choose_action(s, legal, rng),
                }
            }
            _ => self.base.choose_action(s, legal, rng),
        }
    }
}

/// Plays `before` until turn `from`, then `after`.
struct SwitchBot<'a> {
    before: &'a dyn Bot,
    after: &'a dyn Bot,
    from: u32,
}

impl Bot for SwitchBot<'_> {
    fn name(&self) -> &str {
        "switch"
    }

    fn choose_action(&self, s: &GameState, legal: &[Action], rng: &mut Rng) -> Action {
        let bot = if s.turn_number < self.from { self.before } else { self.after };
        bot.choose_action(s, legal, rng)
    }
}

/// How the winning turn's last main action completed the third set.
const FINISHES: [&str; 5] = ["property", "wild_move", "steal", "payment", "other"];

#[derive(Clone, Debug, Default)]
struct Game {
    winner: Option<usize>,
    turns: u32,
    /// First seat to end any turn with two full sets.
    first_to_two: Option<usize>,
    /// Full sets the winner had on the table when the winning turn began.
    sets_before: u8,
    finish: usize,
    winner_bank: u32,
    colors: Vec<Color>,
    cards_per_turn: f64,
    /// Cards kept in hand, after the discard to seven, each time a player ended a turn.
    kept: Vec<usize>,
    /// First turn each seat began behind.
    behind_from: [Option<u32>; MAX_PLAYERS],
}

/// What one seat got out of one game.
#[derive(Clone, Copy, Debug)]
struct Seat {
    won: bool,
    /// First turn this seat began behind.
    behind_from: Option<u32>,
    /// Whether it was the first to end a turn with two full sets.
    led: bool,
}

impl Game {
    fn seat(&self, seat: usize) -> Seat {
        Seat {
            won: self.winner == Some(seat),
            behind_from: self.behind_from[seat],
            led: self.first_to_two == Some(seat),
        }
    }
}

fn play(s: GameState, bots: &[&dyn Bot], seed: u64) -> Game {
    play_watched(s, bots, seed, |_, _| {})
}

/// `play` that shows `watch` every position with the player and action about to change it, then the
/// final position with neither.
fn play_watched(
    mut s: GameState,
    bots: &[&dyn Bot],
    seed: u64,
    mut watch: impl FnMut(&GameState, Option<(usize, Action)>),
) -> Game {
    let n = bots.len();
    let mut rngs: Vec<Rng> = (0..n).map(|p| Rng::from_seed(mix_seed(seed, 7, p as u64))).collect();
    let mut game = Game::default();
    let mut turn = 0;
    let mut sets_at_start = vec![0u8; n];
    let mut last_main = Action::EndTurn;
    for _ in 0..4000 {
        if s.is_terminal() {
            break;
        }
        if s.turn_number != turn {
            turn = s.turn_number;
            for p in 0..n {
                sets_at_start[p] = s.players[p].complete_sets_count(&s.catalog);
            }
            if game.first_to_two.is_none() {
                game.first_to_two = sets_at_start.iter().position(|&k| k >= 2);
            }
            let p = s.active_player;
            if game.behind_from[p].is_none() && Phase::of(&s, p).behind {
                game.behind_from[p] = Some(turn);
            }
        }
        let legal = s.legal_actions();
        if legal.is_empty() {
            break;
        }
        let p = s.decision_player();
        let action = bots[p].choose_action(&s, &legal, &mut rngs[p]);
        if matches!(s.decision, PendingDecision::MainTurn) {
            last_main = action;
            if action == Action::EndTurn {
                game.kept.push(s.players[p].hand.len().min(7));
            }
        }
        watch(&s, Some((p, action)));
        s.step(action);
    }
    watch(&s, None);
    game.winner = s.winner;
    game.turns = s.turn_number;
    game.cards_per_turn = s.telemetry.total_actions_played as f64 / s.turn_number as f64;
    if let Some(w) = s.winner {
        game.sets_before = sets_at_start[w];
        game.winner_bank = s.players[w].bank_value(&s.catalog);
        game.colors =
            Color::ALL.into_iter().filter(|&c| s.players[w].is_complete_set(c, &s.catalog)).collect();
        game.finish = match last_main {
            Action::PlayProperty { .. } => 0,
            Action::FlipWild { .. } => 1,
            Action::PlayDealBreaker { .. }
            | Action::PlaySlyDeal { .. }
            | Action::PlayForcedDeal { .. }
            | Action::PlaySuperSlyDeal { .. }
            | Action::PlayMarketCrash { .. }
            | Action::PlayRepossession { .. } => 2,
            Action::PlayRent { .. }
            | Action::PlayDebtCollector { .. }
            | Action::PlayBirthday { .. }
            | Action::PlayYoink { .. } => 3,
            _ => 4,
        };
    }
    game
}

/// Mean and standard error.
fn mean_se(xs: &[f64]) -> (f64, f64) {
    let n = xs.len() as f64;
    let mean = xs.iter().sum::<f64>() / n.max(1.0);
    let var = xs.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / (n - 1.0).max(1.0);
    (mean, (var / n.max(1.0)).sqrt())
}

/// Mean and standard error, in points, of per-seat differences that share a deal in runs of
/// `seats`, and the number of deals that had any.
fn paired(diffs: &[Option<f64>], seats: usize) -> (f64, f64, usize) {
    let per_deal: Vec<f64> = diffs
        .chunks(seats)
        .filter_map(|deal| {
            let known: Vec<f64> = deal.iter().copied().flatten().collect();
            (!known.is_empty()).then(|| 100.0 * known.iter().sum::<f64>() / known.len() as f64)
        })
        .collect();
    let (mean, se) = mean_se(&per_deal);
    (mean, se, per_deal.len())
}

/// Win rate in percent, or `null` without observations.
fn rate(wins: usize, n: usize) -> String {
    if n == 0 {
        "null".into()
    } else {
        format!("{:.3}", 100.0 * wins as f64 / n as f64)
    }
}

/// Count and win rate of the seats that pass `keep`.
fn win_rate(seats: &[Seat], keep: impl Fn(&Seat) -> bool) -> (usize, String) {
    let kept: Vec<&Seat> = seats.iter().filter(|s| keep(s)).collect();
    (kept.len(), rate(kept.iter().filter(|s| s.won).count(), kept.len()))
}

struct Study {
    ruleset: Ruleset,
    players: usize,
    deals: usize,
    threads: usize,
    seed: u64,
    rollouts: usize,
    without: Vec<CardKind>,
    bot: ApexBot,
}

impl Study {
    fn seed(&self, deal: usize) -> u64 {
        mix_seed(self.seed, DEAL_STREAM, deal as u64)
    }

    fn deal(&self, deal: usize, removed: &[CardKind]) -> GameState {
        GameState::new_without(self.ruleset, self.players, self.seed(deal), removed)
    }

    fn load(&self, label: &str, path: &str) -> Result<ApexBot, String> {
        ApexBot::new(label, self.rollouts)
            .with_plan_budget(self.bot.plan_budget)
            .with_profile_file(Path::new(path))
            .map_err(|e| format!("{path}: {e}"))
    }

    fn self_play(&self, removed: &[CardKind]) -> Vec<Game> {
        self.self_play_of(&self.bot, removed)
    }

    fn self_play_of(&self, bot: &ApexBot, removed: &[CardKind]) -> Vec<Game> {
        let bots: Vec<&dyn Bot> = vec![bot; self.players];
        parallel_map(self.deals, self.threads, |d| play(self.deal(d, removed), &bots, self.seed(d)))
    }

    /// Paired win-rate gain, in points, of `trial(deal, seat)` over unmodified self-play.
    fn gain(&self, base: &[Game], trial: impl Fn(usize, usize) -> Option<Option<usize>> + Sync) -> (f64, f64, usize) {
        let n = self.players;
        let diffs = parallel_map(self.deals * n, self.threads, |job| {
            let (d, seat) = (job / n, job % n);
            let won = |w: Option<usize>| (w == Some(seat)) as u8 as f64;
            trial(d, seat).map(|w| won(w) - won(base[d].winner))
        });
        paired(&diffs, n)
    }

    /// `bot` in one seat of a `resident` table: each deal in turn, from every seat.
    fn invade(&self, bot: &dyn Bot, resident: &dyn Bot) -> Vec<Seat> {
        let n = self.players;
        parallel_map(self.deals * n, self.threads, |job| {
            let (d, seat) = (job / n, job % n);
            let mut bots = vec![resident; n];
            bots[seat] = bot;
            play(self.deal(d, &self.without), &bots, self.seed(d)).seat(seat)
        })
    }

    /// What `challenger` gains over the study's bot, overall and from behind.
    ///
    /// Deals where the base run fell behind are unlucky ones, so any challenger that plays them
    /// differently from the start tends to look better there. The `fork` numbers avoid that: the
    /// base bot plays up to the turn it falls behind, and the challenger takes over from there.
    fn salvage(&self, base: &[Seat], challenger: &ApexBot) -> String {
        let n = self.players;
        let trial = self.invade(challenger, &self.bot);
        let gap = |a: &Seat, b: &Seat| a.won as u8 as f64 - b.won as u8 as f64;
        let all: Vec<Option<f64>> = trial.iter().zip(base).map(|(t, b)| Some(gap(t, b))).collect();
        let behind: Vec<Option<f64>> = trial
            .iter()
            .zip(base)
            .map(|(t, b)| b.behind_from.map(|_| gap(t, b)))
            .collect();
        let fork = parallel_map(self.deals * n, self.threads, |job| -> Option<f64> {
            let (d, seat) = (job / n, job % n);
            let from = base[job].behind_from?;
            let switch = SwitchBot { before: &self.bot, after: challenger, from };
            let mut bots: Vec<&dyn Bot> = vec![&self.bot; n];
            bots[seat] = &switch;
            let forked = play(self.deal(d, &self.without), &bots, self.seed(d)).seat(seat);
            Some(gap(&forked, &base[job]))
        });
        let (gain, se, deals) = paired(&all, n);
        let (behind_gain, behind_se, behind_deals) = paired(&behind, n);
        let (fork_gain, fork_se, _) = paired(&fork, n);
        let fell = |s: &Seat| s.behind_from.is_some();
        let (base_behind, base_comeback) = win_rate(base, fell);
        let (cand_behind, cand_comeback) = win_rate(&trial, fell);
        let (base_ahead, base_hold) = win_rate(base, |s| s.led);
        let (cand_ahead, cand_hold) = win_rate(&trial, |s| s.led);
        let either = trial.iter().zip(base).filter(|(t, b)| fell(t) || fell(b)).count();
        format!(
            "\"gain\":{gain:.3},\"se\":{se:.3},\"deals\":{deals},\
             \"fork_gain\":{fork_gain:.3},\"fork_se\":{fork_se:.3},\
             \"base_behind_gain\":{behind_gain:.3},\"base_behind_se\":{behind_se:.3},\"base_behind_deals\":{behind_deals},\
             \"base_behind_n\":{base_behind},\"cand_behind_n\":{cand_behind},\"either_behind_n\":{either},\
             \"base_comeback_wr\":{base_comeback},\"cand_comeback_wr\":{cand_comeback},\
             \"base_ahead_n\":{base_ahead},\"cand_ahead_n\":{cand_ahead},\
             \"base_ahead_hold_wr\":{base_hold},\"cand_ahead_hold_wr\":{cand_hold}"
        )
    }

    /// Tables of distinct bots drawn at random, each deal played once from every seating rotation.
    /// Returns games played, win rate and standard error for each bot. With fewer bots than seats
    /// some sit twice, and rates are per seat.
    fn mixed_tables(&self, bots: &[ApexBot]) -> Vec<(usize, f64, f64)> {
        let n = self.players;
        let tables = self.deals.div_ceil(n);
        let lineup = |table: usize| -> Vec<usize> {
            let mut order: Vec<usize> = (0..bots.len()).collect();
            Rng::from_seed(mix_seed(self.seed(table), 13, 0)).shuffle(&mut order);
            order.into_iter().cycle().take(n).collect()
        };
        let winners = parallel_map(tables * n, self.threads, |job| {
            let (table, turn) = (job / n, job % n);
            let line = lineup(table);
            let seated: Vec<usize> = (0..n).map(|p| line[(p + turn) % n]).collect();
            let seats: Vec<&dyn Bot> = seated.iter().map(|&i| &bots[i] as &dyn Bot).collect();
            let game = play(self.deal(table, &self.without), &seats, self.seed(table));
            game.winner.map(|w| seated[w])
        });
        (0..bots.len())
            .map(|i| {
                let mut games = 0;
                let mut shares = Vec::new();
                for (table, won) in winners.chunks(n).enumerate() {
                    let seats = n * lineup(table).iter().filter(|&&j| j == i).count();
                    if seats > 0 {
                        games += seats;
                        shares.push(100.0 * won.iter().filter(|&&w| w == Some(i)).count() as f64 / seats as f64);
                    }
                }
                let (wr, se) = mean_se(&shares);
                (games, wr, se)
            })
            .collect()
    }

    /// Reads every game of the bot's self-play into one `Tally`.
    fn situations(&self, kinds: &[(CardKind, usize)]) -> Tally {
        const BATCH: usize = 16;
        let bots: Vec<&dyn Bot> = vec![&self.bot; self.players];
        let batches = parallel_map(self.deals.div_ceil(BATCH), self.threads, |batch| {
            let mut tally = Tally::default();
            for d in batch * BATCH..((batch + 1) * BATCH).min(self.deals) {
                let mut watch = Watch::new(&mut tally, kinds);
                play_watched(self.deal(d, &self.without), &bots, self.seed(d), |s, step| watch.see(s, step));
            }
            tally
        });
        let mut total = Tally::default();
        batches.into_iter().for_each(|tally| total.merge(tally));
        total
    }

    fn summary(&self, games: &[Game]) -> String {
        let n = games.len() as f64;
        let won: Vec<&Game> = games.iter().filter(|g| g.winner.is_some()).collect();
        let w = won.len().max(1) as f64;
        let share = |f: &dyn Fn(&Game) -> bool| 100.0 * won.iter().filter(|g| f(g)).count() as f64 / w;
        let list = |xs: Vec<f64>| {
            xs.iter().map(|x| format!("{x:.2}")).collect::<Vec<_>>().join(",")
        };
        let seats = (0..self.players)
            .map(|p| 100.0 * games.iter().filter(|g| g.winner == Some(p)).count() as f64 / n)
            .collect();
        let (turns, turns_se) = mean_se(&games.iter().map(|g| g.turns as f64).collect::<Vec<_>>());
        let led: Vec<&&Game> = won.iter().filter(|g| g.first_to_two.is_some()).collect();
        let held = led.iter().filter(|g| g.first_to_two == g.winner).count() as f64;
        let kept: Vec<usize> = games.iter().flat_map(|g| g.kept.iter().copied()).collect();
        let ends = kept.len().max(1) as f64;
        let named = |rows: Vec<(String, f64)>| {
            rows.iter().map(|(k, v)| format!("\"{k}\":{v:.2}")).collect::<Vec<_>>().join(",")
        };
        format!(
            "\"games\":{},\"turns\":{turns:.3},\"turns_se\":{turns_se:.3},\"draws\":{},\"seat_wins\":[{}],\
             \"cards_per_turn\":{:.3},\"cards_kept\":{:.3},\"ended_empty\":{:.2},\"winner_bank\":{:.2},\"two_set_reached\":{:.2},\"two_set_leader_wins\":{:.2},\
             \"sets_before_win\":[{}],\"finish\":{{{}}},\"winning_colors\":{{{}}}",
            games.len(),
            games.len() - won.len(),
            list(seats),
            games.iter().map(|g| g.cards_per_turn).sum::<f64>() / n,
            kept.iter().sum::<usize>() as f64 / ends,
            100.0 * kept.iter().filter(|&&k| k == 0).count() as f64 / ends,
            won.iter().map(|g| g.winner_bank as f64).sum::<f64>() / w,
            100.0 * led.len() as f64 / w,
            100.0 * held / led.len().max(1) as f64,
            list((0..3).map(|k| share(&|g| g.sets_before == k)).collect()),
            named(FINISHES.iter().enumerate().map(|(i, f)| (f.to_string(), share(&|g| g.finish == i))).collect()),
            named(Color::ALL.iter().map(|c| (c.name().to_string(), share(&|g| g.colors.contains(c)))).collect()),
        )
    }
}

fn kinds_in(ruleset: Ruleset) -> Vec<(CardKind, usize)> {
    let mut kinds: Vec<(CardKind, usize)> = Vec::new();
    for def in build_catalog(ruleset) {
        match kinds.iter_mut().find(|(k, _)| *k == def.kind) {
            Some((_, count)) => *count += 1,
            None => kinds.push((def.kind, 1)),
        }
    }
    kinds
}

fn kind_name(kind: CardKind) -> String {
    format!("{kind:?}").replace(", ", "/")
}

const SCOPES: [&str; 4] = ["overall", "opening", "behind", "ahead"];

fn scopes(phase: Phase) -> [bool; SCOPES.len()] {
    [true, phase.opening, phase.behind, phase.ahead]
}

const EFFECTS: [&str; 16] = [
    "DealBreaker",
    "SuperSlyDeal",
    "Repossession",
    "MarketCrash",
    "SlyDeal",
    "ForcedDeal",
    "ToughLuck",
    "WildRent",
    "DualRent",
    "DebtCollector",
    "Birthday",
    "Yoink",
    "ForcedDebt",
    "Heist",
    "UnfairTrade",
    "TaxCollector",
];

/// Name of `effect` in `EFFECTS`. A rent charge does not say which card made it.
fn effect_name(effect: &PendingEffect, wild_rent: bool) -> &'static str {
    match effect {
        PendingEffect::ChargeRent { .. } if wild_rent => "WildRent",
        PendingEffect::ChargeRent { .. } => "DualRent",
        PendingEffect::DebtCollector { .. } => "DebtCollector",
        PendingEffect::Birthday { .. } => "Birthday",
        PendingEffect::SlyDeal { .. } => "SlyDeal",
        PendingEffect::ForcedDeal { .. } => "ForcedDeal",
        PendingEffect::DealBreaker { .. } => "DealBreaker",
        PendingEffect::Yoink { .. } => "Yoink",
        PendingEffect::ForcedDebt => "ForcedDebt",
        PendingEffect::Heist => "Heist",
        PendingEffect::UnfairTrade => "UnfairTrade",
        PendingEffect::TaxCollector => "TaxCollector",
        PendingEffect::MarketCrash => "MarketCrash",
        PendingEffect::SuperSlyDeal { .. } => "SuperSlyDeal",
        PendingEffect::Repossession => "Repossession",
        PendingEffect::ToughLuck { .. } => "ToughLuck",
    }
}

const SALVAGE_BUCKETS: [&str; 21] = [
    "all",
    "my_sets_0",
    "my_sets_1",
    "has_jsn",
    "no_jsn",
    "has_bomb",
    "no_bomb",
    "bank_0_3",
    "bank_4_9",
    "bank_10_plus",
    "hand_0_2",
    "hand_3_5",
    "hand_6_plus",
    "emptied_hand_this_turn",
    "kept_cards_this_turn",
    "game_over_this_turn",
    "owes_debt",
    "no_debt",
    "turn_early",
    "turn_mid",
    "turn_late",
];

/// A player's position at the start of the first turn they began behind.
#[derive(Clone, Copy, Debug)]
struct Salvage {
    turn: u32,
    sets: u8,
    jsn: bool,
    bomb: bool,
    bank: u32,
    /// Cards held before the turn's draw, which tops every hand up to at least three.
    hand: usize,
    owes: bool,
    round: u32,
    /// Whether the turn ended with an empty hand. `None` if the game ended first.
    emptied: Option<bool>,
}

impl Salvage {
    /// Which of `SALVAGE_BUCKETS` this belongs to.
    fn buckets(&self) -> [bool; SALVAGE_BUCKETS.len()] {
        [
            true,
            self.sets == 0,
            self.sets == 1,
            self.jsn,
            !self.jsn,
            self.bomb,
            !self.bomb,
            self.bank <= 3,
            (4..=9).contains(&self.bank),
            self.bank >= 10,
            self.hand <= 2,
            (3..=5).contains(&self.hand),
            self.hand >= 6,
            self.emptied == Some(true),
            self.emptied == Some(false),
            self.emptied.is_none(),
            self.owes,
            !self.owes,
            self.round <= 3,
            (4..=7).contains(&self.round),
            self.round >= 8,
        ]
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Section {
    /// Players and wins by own and best rival full sets.
    Matrix,
    /// Players and wins by salvage bucket.
    Salvage,
    /// Times played, banked and discarded, by card kind and scope.
    Card,
    /// Times blocked and accepted, by effect and scope.
    Jsn,
    /// Action, property and money calls, by scope.
    ToughLuck,
    /// Players and wins by first full set.
    FirstSet,
    /// Times given to a creditor, by card kind.
    Gift,
}

/// Counts from many games, keyed by section, row and scope.
#[derive(Clone, Debug, Default)]
struct Tally(BTreeMap<(Section, usize, usize), [usize; 3]>);

impl Tally {
    fn add(&mut self, section: Section, row: usize, scope: usize, slot: usize) {
        self.0.entry((section, row, scope)).or_default()[slot] += 1;
    }

    fn add_scoped(&mut self, section: Section, row: usize, phase: Phase, slot: usize) {
        for (scope, _) in scopes(phase).into_iter().enumerate().filter(|&(_, inside)| inside) {
            self.add(section, row, scope, slot);
        }
    }

    fn add_player(&mut self, section: Section, row: usize, won: bool) {
        self.add(section, row, 0, 0);
        if won {
            self.add(section, row, 0, 1);
        }
    }

    fn merge(&mut self, other: Tally) {
        for (key, counts) in other.0 {
            let mine = self.0.entry(key).or_default();
            for (total, count) in mine.iter_mut().zip(counts) {
                *total += count;
            }
        }
    }

    fn get(&self, section: Section, row: usize, scope: usize) -> [usize; 3] {
        self.0.get(&(section, row, scope)).copied().unwrap_or_default()
    }

    fn players(&self, section: Section, row: usize) -> String {
        let [n, wins, _] = self.get(section, row, 0);
        format!("\"n\":{n},\"wins\":{wins},\"wr\":{}", rate(wins, n))
    }

    /// `"overall":[..],"opening":[..],...` with the first `slots` counts of each scope.
    fn scoped(&self, section: Section, row: usize, slots: usize) -> String {
        let cells: Vec<String> = SCOPES
            .iter()
            .enumerate()
            .map(|(scope, name)| format!("\"{name}\":{:?}", &self.get(section, row, scope)[..slots]))
            .collect();
        cells.join(",")
    }

    /// One JSON body per section.
    fn records(&self, ruleset: Ruleset, kinds: &[(CardKind, usize)]) -> Vec<(&'static str, String)> {
        let no_mercy = ruleset == Ruleset::NoMercy;
        let cells: Vec<String> = (0..9)
            .map(|cell| {
                format!(
                    "{{\"my_sets\":{},\"max_opp_sets\":{},{}}}",
                    cell / 3,
                    cell % 3,
                    self.players(Section::Matrix, cell)
                )
            })
            .collect();
        let buckets: Vec<String> = SALVAGE_BUCKETS
            .iter()
            .enumerate()
            .filter(|(_, name)| no_mercy || !name.contains("debt"))
            .map(|(i, name)| format!("\"{name}\":{{{}}}", self.players(Section::Salvage, i)))
            .collect();
        let cards: Vec<String> = kinds
            .iter()
            .enumerate()
            .map(|(i, &(kind, _))| format!("\"{}\":{{{}}}", kind_name(kind), self.scoped(Section::Card, i, 3)))
            .collect();
        let effects: Vec<String> = EFFECTS
            .iter()
            .enumerate()
            .map(|(i, name)| format!("\"{name}\":{{{}}}", self.scoped(Section::Jsn, i, 2)))
            .collect();
        let colors: Vec<String> = Color::ALL
            .iter()
            .map(|c| format!("\"{}\":{{{}}}", c.name(), self.players(Section::FirstSet, c.idx())))
            .collect();
        let mut out = vec![
            ("state_matrix", format!("\"cells\":[{}]", cells.join(","))),
            ("salvage_buckets", format!("\"buckets\":{{{}}}", buckets.join(","))),
            ("card_usage", format!("\"columns\":[\"played\",\"banked\",\"discarded\"],\"cards\":{{{}}}", cards.join(","))),
            ("jsn_usage", format!("\"columns\":[\"blocked\",\"accepted\"],\"effects\":{{{}}}", effects.join(","))),
            ("first_set_color", format!("\"colors\":{{{}}}", colors.join(","))),
        ];
        if no_mercy {
            let mut gifts: Vec<(usize, CardKind)> = kinds
                .iter()
                .enumerate()
                .map(|(i, &(kind, _))| (self.get(Section::Gift, i, 0)[0], kind))
                .filter(|&(count, _)| count > 0)
                .collect();
            gifts.sort_by_key(|&(count, _)| std::cmp::Reverse(count));
            let gifts: Vec<String> =
                gifts.iter().map(|&(count, kind)| format!("\"{}\":{count}", kind_name(kind))).collect();
            out.push((
                "tough_luck_calls",
                format!(
                    "\"columns\":[\"action\",\"property\",\"money\"],\"calls\":{{{}}}",
                    self.scoped(Section::ToughLuck, 0, 3)
                ),
            ));
            out.push(("debt_gifts", format!("\"gifts\":{{{}}}", gifts.join(","))));
        }
        out
    }
}

/// Reads one game into a `Tally`.
struct Watch<'a> {
    tally: &'a mut Tally,
    kinds: &'a [(CardKind, usize)],
    turn: u32,
    active: usize,
    /// Hand sizes once the last action seen is done, exact for actions that end a turn.
    hands: [usize; MAX_PLAYERS],
    /// Whether the last rent card played was a wild one.
    wild_rent: bool,
    /// State matrix cells each player began a turn in.
    visited: [[bool; 9]; MAX_PLAYERS],
    salvage: [Option<Salvage>; MAX_PLAYERS],
    first_set: [Option<Color>; MAX_PLAYERS],
}

impl<'a> Watch<'a> {
    fn new(tally: &'a mut Tally, kinds: &'a [(CardKind, usize)]) -> Self {
        Self {
            tally,
            kinds,
            turn: 0,
            active: 0,
            hands: [0; MAX_PLAYERS],
            wild_rent: false,
            visited: [[false; 9]; MAX_PLAYERS],
            salvage: [None; MAX_PLAYERS],
            first_set: [None; MAX_PLAYERS],
        }
    }

    fn see(&mut self, s: &GameState, step: Option<(usize, Action)>) {
        for (first, ps) in self.first_set.iter_mut().zip(&s.players) {
            if first.is_none() {
                *first = Color::ALL.into_iter().find(|&c| ps.is_complete_set(c, &s.catalog));
            }
        }
        if s.turn_number != self.turn {
            self.end_turn();
            if !s.is_terminal() {
                self.begin_turn(s);
            }
        }
        match step {
            Some((p, action)) => self.record(s, p, action),
            None => self.finish(s),
        }
    }

    fn end_turn(&mut self) {
        let (turn, left) = (self.turn, self.hands[self.active]);
        if let Some(salvage) = self.salvage[self.active].as_mut().filter(|salvage| salvage.turn == turn) {
            salvage.emptied = Some(left == 0);
        }
    }

    fn begin_turn(&mut self, s: &GameState) {
        let cat = &s.catalog;
        let p = s.active_player;
        let ps = &s.players[p];
        self.turn = s.turn_number;
        self.active = p;
        let sets = ps.complete_sets_count(cat);
        let rival = (0..s.num_players)
            .filter(|&o| o != p)
            .map(|o| s.players[o].complete_sets_count(cat))
            .max()
            .unwrap_or(0);
        self.visited[p][3 * sets.min(2) as usize + rival.min(2) as usize] = true;
        if self.salvage[p].is_none() && Phase::of(s, p).behind {
            let bomb = |kind: CardKind| {
                matches!(
                    kind,
                    CardKind::DealBreaker
                        | CardKind::SuperSlyDeal
                        | CardKind::MarketCrash
                        | CardKind::Repossession
                        | CardKind::ToughLuck
                )
            };
            self.salvage[p] = Some(Salvage {
                turn: s.turn_number,
                sets,
                jsn: ps.has_jsn(cat),
                bomb: ps.hand.iter().any(|&id| bomb(cat[id as usize].kind)),
                bank: ps.bank_value(cat),
                hand: self.hands[p],
                owes: !ps.debt_owed_to.is_empty(),
                round: (s.turn_number - 1) / s.num_players as u32 + 1,
                emptied: None,
            });
        }
    }

    fn record(&mut self, s: &GameState, p: usize, action: Action) {
        for (size, ps) in self.hands.iter_mut().zip(&s.players) {
            *size = ps.hand.len();
        }
        if matches!(action, Action::DiscardCard { .. } | Action::PlayGoAgain { .. }) {
            self.hands[p] = self.hands[p].saturating_sub(1);
        }
        let phase = Phase::of(s, p);
        if let PendingDecision::RespondJsn { defender, jsn_count: 0, effect, .. } = &s.decision {
            if *defender == p {
                let name = effect_name(effect, self.wild_rent);
                let row = EFFECTS.iter().position(|&e| e == name).expect("a listed effect");
                self.tally.add_scoped(Section::Jsn, row, phase, (action == Action::AcceptEffect) as usize);
            }
        }
        let Some(kind) = action_kind(s, action) else {
            return;
        };
        let kinds = self.kinds;
        let row_of = |kind: CardKind| kinds.iter().position(|&(k, _)| k == kind).expect("a card of this deck");
        match action {
            Action::PlayRent { double_count, .. } => {
                self.wild_rent = matches!(kind, CardKind::WildRent | CardKind::WildDoubleRent);
                if s.ruleset == Ruleset::Classic {
                    for _ in 0..double_count {
                        self.tally.add_scoped(Section::Card, row_of(CardKind::DoubleTheRent), phase, 0);
                    }
                }
            }
            Action::PlayToughLuck { category, .. } => {
                let slot = match category {
                    CardCategory::Action => 0,
                    CardCategory::Property => 1,
                    CardCategory::Money => 2,
                };
                self.tally.add_scoped(Section::ToughLuck, 0, phase, slot);
            }
            Action::SettleDebt { .. } => {
                self.tally.add(Section::Gift, row_of(kind), 0, 0);
                return;
            }
            _ => {}
        }
        // A card received as a debt payment never sat in this player's hand.
        if matches!(s.decision, PendingDecision::DebtCardPlay { .. }) {
            return;
        }
        let slot = match action {
            Action::BankCard { .. } => 1,
            Action::DiscardCard { .. } => 2,
            _ => 0,
        };
        self.tally.add_scoped(Section::Card, row_of(kind), phase, slot);
    }

    fn finish(&mut self, s: &GameState) {
        for p in 0..s.num_players {
            let won = s.winner == Some(p);
            for cell in (0..9).filter(|&cell| self.visited[p][cell]) {
                self.tally.add_player(Section::Matrix, cell, won);
            }
            if let Some(salvage) = self.salvage[p] {
                for (i, _) in salvage.buckets().into_iter().enumerate().filter(|&(_, inside)| inside) {
                    self.tally.add_player(Section::Salvage, i, won);
                }
            }
            if let Some(color) = self.first_set[p] {
                self.tally.add_player(Section::FirstSet, color.idx(), won);
            }
        }
    }
}

/// Swaps a random card of `seat`'s opening five for a copy of `kind` from the draw pile.
fn swap_in(mut s: GameState, seat: usize, kind: CardKind, seed: u64) -> Option<GameState> {
    let at = s.draw_pile.iter().position(|&id| s.catalog[id as usize].kind == kind)?;
    let slot = Rng::from_seed(mix_seed(seed, 11, seat as u64)).gen_range(5);
    std::mem::swap(&mut s.draw_pile[at], &mut s.players[seat].hand[slot]);
    Some(s)
}

pub fn run_cli(args: &[String]) -> Result<(), String> {
    let usage = "study <format|rules|challenge|salvage-challenge|situations|matrix|power|remove-one|remove-all> <classic|no_mercy> <2..5> <deals> <threads> <out.jsonl> [--profile p.json] [--budget plays] [--rollouts n] [--seed n] [--without Kind,...] [--only name,... | p.json,... | name=p.json,...]";
    let [experiment, ruleset, players, deals, threads, out, flags @ ..] = args else {
        return Err(usage.into());
    };
    let ruleset = Ruleset::from_str(ruleset).ok_or(usage)?;
    let count = |text: &String| text.parse::<usize>().map_err(|_| usage.to_string());
    let (players, deals, threads) = (count(players)?, count(deals)?, count(threads)?);
    if !(2..=5).contains(&players) || deals == 0 {
        return Err(usage.into());
    }
    let kinds = kinds_in(ruleset);
    let mut rollouts = 0usize;
    let mut profile_path: Option<String> = None;
    let mut plan_budget: Option<usize> = None;
    let mut without = Vec::new();
    let mut seed = 20_261_225;
    let mut only: Vec<String> = Vec::new();
    for pair in flags.chunks(2) {
        let [flag, value] = pair else {
            return Err(usage.into());
        };
        match flag.as_str() {
            "--profile" => profile_path = Some(value.clone()),
            "--without" => {
                for name in value.split(',') {
                    let &(kind, copies) = kinds
                        .iter()
                        .find(|(k, _)| kind_name(*k) == name)
                        .ok_or(format!("unknown card {name}"))?;
                    without.extend(std::iter::repeat_n(kind, copies));
                }
            }
            "--seed" => seed = value.parse().map_err(|_| usage.to_string())?,
            "--budget" => plan_budget = Some(count(value)?),
            "--rollouts" => rollouts = count(value)?,
            "--only" => only = value.split(',').map(str::to_string).collect(),
            _ => return Err(usage.into()),
        }
    }
    let mut bot = ApexBot::new("apex", rollouts);
    if let Some(budget) = plan_budget {
        bot = bot.with_plan_budget(budget);
    }
    if let Some(ref value) = profile_path {
        bot = bot.with_profile_file(Path::new(value)).map_err(|e| format!("{value}: {e}"))?;
    }
    let study = Study { ruleset, players, deals, threads, seed, rollouts, without, bot };
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(out)
        .map_err(|e| format!("{out}: {e}"))?;
    let removed_names: Vec<String> = study.without.iter().map(|&k| kind_name(k)).collect();
    let mut emit_as = |experiment: &str, name: &str, body: String| {
        writeln!(
            file,
            "{{\"experiment\":\"{experiment}\",\"ruleset\":\"{}\",\"players\":{players},\"without\":\"{}\",\"name\":\"{name}\",{body}}}",
            ruleset.name(),
            removed_names.join(","),
        )
        .map_err(|e| format!("{out}: {e}"))
    };
    let mut emit = |name: &str, body: String| emit_as(experiment, name, body);
    let wanted = |name: &str| only.is_empty() || only.iter().any(|o| o == name);

    match experiment.as_str() {
        "format" => emit("self_play", study.summary(&study.self_play(&study.without)))?,
        "rules" => {
            let base = study.self_play(&study.without);
            for (name, rule) in RULES.into_iter().filter(|(name, _)| wanted(name)) {
                let ruled = RuleBot { base: &study.bot, rule };
                let (gain, se, used) = study.gain(&base, |d, seat| {
                    let mut bots: Vec<&dyn Bot> = vec![&study.bot; players];
                    bots[seat] = &ruled;
                    Some(play(study.deal(d, &study.without), &bots, study.seed(d)).winner)
                });
                emit(name, format!("\"gain\":{gain:.3},\"se\":{se:.3},\"deals\":{used}"))?;
            }
        }
        "challenge" => {
            let base = study.self_play(&study.without);
            for path in &only {
                let challenger = study.load("challenger", path)?;
                let (gain, se, used) = study.gain(&base, |d, seat| {
                    let mut bots: Vec<&dyn Bot> = vec![&study.bot; players];
                    bots[seat] = &challenger;
                    Some(play(study.deal(d, &study.without), &bots, study.seed(d)).winner)
                });
                emit(path, format!("\"gain\":{gain:.3},\"se\":{se:.3},\"deals\":{used}"))?;
            }
        }
        "salvage-challenge" => {
            if only.is_empty() {
                return Err(usage.into());
            }
            let base: Vec<Seat> = study
                .self_play(&study.without)
                .iter()
                .flat_map(|game| (0..players).map(move |seat| game.seat(seat)))
                .collect();
            for path in &only {
                let challenger = study.load("challenger", path)?;
                emit(path, study.salvage(&base, &challenger))?;
            }
        }
        "situations" => {
            for (name, body) in study.situations(&kinds).records(ruleset, &kinds) {
                emit(name, format!("\"games\":{deals},{body}"))?;
            }
        }
        "matrix" => {
            if only.len() < 2 || study.bot.profile.is_some() {
                return Err(usage.into());
            }
            let mut names: Vec<&str> = Vec::new();
            let mut bots: Vec<ApexBot> = Vec::new();
            for entry in &only {
                let (name, path) =
                    entry.split_once('=').ok_or_else(|| format!("expected name=profile.json, got {entry}"))?;
                if names.contains(&name) {
                    return Err(format!("{name} is named twice"));
                }
                names.push(name);
                bots.push(study.load(name, path)?);
            }
            for (resident, resident_bot) in names.iter().zip(&bots) {
                let base = study.self_play_of(resident_bot, &study.without);
                for (invader, invader_bot) in names.iter().zip(&bots).filter(|(name, _)| *name != resident) {
                    let trial = study.invade(invader_bot, resident_bot);
                    let won = |seat: &Seat| seat.won as u8 as f64;
                    let wins: Vec<Option<f64>> = trial.iter().map(|t| Some(won(t))).collect();
                    let gains: Vec<Option<f64>> = trial
                        .iter()
                        .enumerate()
                        .map(|(job, t)| Some(won(t) - won(&base[job / players].seat(job % players))))
                        .collect();
                    let (wr, ..) = paired(&wins, players);
                    let (gain, se, used) = paired(&gains, players);
                    emit_as(
                        "matrix_invasion",
                        &format!("{invader}_vs_{resident}"),
                        format!(
                            "\"invader\":\"{invader}\",\"resident\":\"{resident}\",\"wr\":{wr:.3},\"gain\":{gain:.3},\"se\":{se:.3},\"deals\":{used}"
                        ),
                    )?;
                }
            }
            for (name, (games, wr, se)) in names.iter().zip(study.mixed_tables(&bots)) {
                emit_as("matrix_mixed", name, format!("\"wr\":{wr:.3},\"se\":{se:.3},\"games\":{games}"))?;
            }
        }
        "power" => {
            let base = study.self_play(&study.without);
            let bots: Vec<&dyn Bot> = vec![&study.bot; players];
            for &(kind, copies) in kinds.iter().filter(|(k, _)| wanted(&kind_name(*k))) {
                let (gain, se, used) = study.gain(&base, |d, seat| {
                    let s = swap_in(study.deal(d, &study.without), seat, kind, study.seed(d))?;
                    Some(play(s, &bots, study.seed(d)).winner)
                });
                emit(
                    &kind_name(kind),
                    format!("\"copies\":{copies},\"gain\":{gain:.3},\"se\":{se:.3},\"deals\":{used}"),
                )?;
            }
        }
        "remove-one" | "remove-all" => {
            let base = study.self_play(&[]);
            for &(kind, copies) in kinds.iter().filter(|(k, _)| wanted(&kind_name(*k))) {
                let gone = if experiment == "remove-one" { 1 } else { copies };
                let games = study.self_play(&vec![kind; gone]);
                let first = |g: &Game| 100.0 * (g.winner == Some(0)) as u8 as f64;
                let shift: Vec<f64> = games.iter().zip(&base).map(|(g, b)| first(g) - first(b)).collect();
                let (gain, se) = mean_se(&shift);
                emit(
                    &kind_name(kind),
                    format!(
                        "\"copies\":{copies},\"first_seat_shift\":{gain:.3},\"first_seat_shift_se\":{se:.3},{}",
                        study.summary(&games)
                    ),
                )?;
            }
        }
        _ => return Err(usage.into()),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removing_cards_keeps_ids_contiguous_and_the_rest_of_the_order() {
        let full = GameState::new(Ruleset::NoMercy, 2, 11);
        let less = GameState::new_without(Ruleset::NoMercy, 2, 11, &[CardKind::DealBreaker; 3]);
        assert_eq!(less.catalog.len() + 3, full.catalog.len());
        assert!(less.catalog.iter().enumerate().all(|(i, def)| def.id as usize == i));
        let order = |s: &GameState| -> Vec<CardKind> {
            let mut ids = s.draw_pile.clone();
            ids.extend(s.players[0].hand[5..].iter().rev());
            for p in (0..2).rev() {
                ids.extend(s.players[p].hand[..5].iter().rev());
            }
            ids.iter().map(|&id| s.catalog[id as usize].kind).collect()
        };
        let mut expected = order(&full);
        expected.retain(|&k| k != CardKind::DealBreaker);
        assert_eq!(order(&less), expected);
    }

    #[test]
    fn a_rule_that_changes_nothing_gains_nothing() {
        let study = Study {
            ruleset: Ruleset::Classic,
            players: 2,
            deals: 3,
            threads: 2,
            seed: 1,
            rollouts: 0,
            without: Vec::new(),
            bot: ApexBot::new("apex", 0),
        };
        let base = study.self_play(&[]);
        let same = RuleBot { base: &study.bot, rule: Rule::PlayCap(3) };
        let (gain, se, used) = study.gain(&base, |d, seat| {
            let mut bots: Vec<&dyn Bot> = vec![&study.bot; 2];
            bots[seat] = &same;
            Some(play(study.deal(d, &[]), &bots, study.seed(d)).winner)
        });
        assert_eq!((gain, se, used), (0.0, 0.0, 3));
    }

    #[test]
    fn the_empty_hand_bonus_reaches_the_decision_under_tuned_weights() {
        let mut s = GameState::new(Ruleset::Classic, 3, 5);
        let jsn = s.catalog.iter().find(|d| d.kind == CardKind::JustSayNo).unwrap().id;
        for ps in &mut s.players {
            ps.hand.retain(|&id| id != jsn);
        }
        s.draw_pile.retain(|&id| id != jsn);
        let spare = std::mem::replace(&mut s.players[0].hand, vec![jsn]);
        s.draw_pile.extend(spare);
        s.plays_left = 1;
        let pick = |bonus: f64| {
            let mut profile = crate::apex::ApexProfile::for_table(Ruleset::Classic, 3);
            profile.hand_value_scale = 1.5;
            profile.empty_hand_bonus = bonus;
            let bot = ApexBot::new("apex", 0).with_profile(profile);
            bot.choose_action(&s, &s.legal_actions(), &mut Rng::from_seed(1))
        };
        assert_eq!(pick(0.0), Action::EndTurn);
        assert!(matches!(pick(40.0), Action::BankCard { .. }));
    }

    #[test]
    fn swapping_a_card_in_keeps_the_hand_size() {
        let s = GameState::new(Ruleset::NoMercy, 3, 5);
        for seat in 0..3 {
            let t = swap_in(s.clone(), seat, CardKind::DealBreaker, 9).unwrap();
            t.verify_invariants().unwrap();
            let count = |s: &GameState| {
                s.players[seat].hand.iter().filter(|&&id| s.catalog[id as usize].kind == CardKind::DealBreaker).count()
            };
            assert_eq!(t.players[seat].hand.len(), s.players[seat].hand.len());
            assert!(count(&t) >= count(&s));
            assert_eq!(t.draw_pile.len(), s.draw_pile.len());
        }
    }

    #[test]
    fn hold_properties_lays_none_until_it_must() {
        let base = ApexBot::new("apex", 0);
        let bot = RuleBot { base: &base, rule: Rule::HoldProperties };
        let s = GameState::new(Ruleset::Classic, 2, 5);
        let mut rng = Rng::from_seed(1);
        let action = bot.choose_action(&s, &s.legal_actions(), &mut rng);
        assert!(!matches!(action, Action::PlayProperty { .. }), "{action:?}");
    }

    /// A table with every card in the draw pile, past the opening.
    fn bare_table(ruleset: Ruleset, players: usize) -> GameState {
        let mut s = GameState::new(ruleset, players, 3);
        for p in 0..players {
            let hand = std::mem::take(&mut s.players[p].hand);
            s.draw_pile.extend(hand);
        }
        s.turn_number = 50;
        s
    }

    fn take(s: &mut GameState, kind: CardKind) -> u16 {
        let at = s.draw_pile.iter().position(|&id| s.catalog[id as usize].kind == kind).unwrap();
        s.draw_pile.remove(at)
    }

    fn give(s: &mut GameState, p: usize, kinds: &[CardKind]) {
        for &kind in kinds {
            let id = take(s, kind);
            s.players[p].hand.push(id);
        }
    }

    fn lay_sets(s: &mut GameState, p: usize, colors: &[Color]) {
        for &color in colors {
            for _ in 0..color.set_size() {
                let id = take(s, CardKind::Property(color));
                s.players[p].sets[color.idx()].push(id);
            }
        }
    }

    /// Plays one action whenever it is offered, and the first offer otherwise.
    struct Wants(Action);

    impl Bot for Wants {
        fn name(&self) -> &str {
            "wants"
        }

        fn choose_action(&self, _: &GameState, legal: &[Action], _: &mut Rng) -> Action {
            if legal.contains(&self.0) { self.0 } else { legal[0] }
        }
    }

    fn ruled(rule: Rule, wants: Action, s: &GameState) -> Action {
        RuleBot { base: &Wants(wants), rule }.choose_action(s, &s.legal_actions(), &mut Rng::from_seed(1))
    }

    #[test]
    fn rule_names_are_unique_and_the_originals_come_first() {
        for (i, (name, _)) in RULES.iter().enumerate() {
            assert!(RULES[..i].iter().all(|(other, _)| other != name), "{name}");
        }
        assert_eq!(RULES[ORIGINAL_RULES - 1].0, "fire_just_say_no");
        assert_eq!(RULES[ORIGINAL_RULES].0, "salvage_dump_hand");
    }

    #[test]
    fn salvage_rules_bind_only_while_behind() {
        let red = CardKind::Property(Color::Red);
        let mut level = bare_table(Ruleset::NoMercy, 3);
        give(&mut level, 0, &[CardKind::Money(1), red, CardKind::DealBreaker]);
        lay_sets(&mut level, 1, &[Color::Brown]);
        let mut behind = level.clone();
        lay_sets(&mut behind, 1, &[Color::DarkBlue]);
        for s in [&level, &behind] {
            s.verify_invariants().unwrap();
        }
        let bank = Action::BankCard { hand_idx: 0 };
        for (rule, wants) in [
            (Rule::SalvageDumpHand, Action::EndTurn),
            (Rule::SalvageRaceProperties, Action::EndTurn),
            (Rule::SalvageRaceProperties, bank),
            (Rule::SalvageNeverBank, bank),
            (Rule::SalvageFireSteal, Action::EndTurn),
        ] {
            assert_eq!(ruled(rule, wants, &level), wants, "{rule:?}");
            assert_ne!(ruled(rule, wants, &behind), wants, "{rule:?}");
        }
        let steal = ruled(Rule::SalvageFireSteal, Action::EndTurn, &behind);
        assert!(matches!(steal, Action::PlayDealBreaker { target: 1, .. }), "{steal:?}");
    }

    #[test]
    fn aimed_attacks_turn_to_the_leader() {
        let mut s = bare_table(Ruleset::NoMercy, 3);
        give(&mut s, 0, &[CardKind::Yoink]);
        lay_sets(&mut s, 2, &[Color::Brown, Color::DarkBlue]);
        let wrong = Action::PlayYoink { hand_idx: 0, target: 1 };
        for rule in [Rule::SalvageAttackLeader, Rule::FocusLeader] {
            let action = ruled(rule, wrong, &s);
            assert_ne!(action, wrong, "{rule:?}");
            let right = Action::PlayYoink { hand_idx: 0, target: 2 };
            assert_eq!(ruled(rule, right, &s), right, "{rule:?}");
        }
    }

    #[test]
    fn go_again_waits_for_the_last_play() {
        let mut s = bare_table(Ruleset::NoMercy, 2);
        give(&mut s, 0, &[CardKind::GoAgain, CardKind::Money(1)]);
        let again = Action::PlayGoAgain { hand_idx: 0 };
        assert_eq!(ruled(Rule::GoAgainLast, again, &s), Action::BankCard { hand_idx: 1 });
        s.plays_left = 1;
        assert_eq!(ruled(Rule::GoAgainLast, again, &s), again);
    }

    #[test]
    fn just_say_no_rules_read_the_effect_and_the_phase() {
        let facing = |sets: &[Color], effect: PendingEffect| {
            let mut s = bare_table(Ruleset::NoMercy, 2);
            give(&mut s, 0, &[CardKind::JustSayNo]);
            lay_sets(&mut s, 1, sets);
            s.active_player = 1;
            s.decision = PendingDecision::RespondJsn {
                attacker: 1,
                defender: 0,
                whose_turn: 0,
                jsn_count: 0,
                passed: 0,
                effect,
            };
            s
        };
        let block = Action::PlayJsn { hand_idx: 0 };
        let two = [Color::Brown, Color::DarkBlue];
        let heist = |sets: &[Color]| facing(sets, PendingEffect::Heist);
        assert_eq!(ruled(Rule::SalvageSaveJustSayNo, block, &heist(&two)), Action::AcceptEffect);
        assert_eq!(ruled(Rule::SalvageSaveJustSayNo, block, &heist(&two[..1])), block);
        assert_eq!(ruled(Rule::JsnOnlyBombs, block, &heist(&[])), Action::AcceptEffect);
        assert_eq!(ruled(Rule::JsnOnlyBombs, block, &facing(&[], PendingEffect::Repossession)), block);
    }

    fn small_study(ruleset: Ruleset, players: usize, deals: usize) -> Study {
        Study {
            ruleset,
            players,
            deals,
            threads: 2,
            seed: 1,
            rollouts: 0,
            without: Vec::new(),
            bot: ApexBot::new("apex", 0).with_plan_budget(40),
        }
    }

    #[test]
    fn a_challenger_equal_to_the_base_gains_nothing_from_behind() {
        let study = small_study(Ruleset::NoMercy, 3, 6);
        let games = study.self_play(&[]);
        let base: Vec<Seat> = games.iter().flat_map(|g| (0..3).map(move |p| g.seat(p))).collect();
        assert!(base.iter().any(|seat| seat.behind_from.is_some()));
        let same = ApexBot::new("same", 0).with_plan_budget(40);
        let text = study.salvage(&base, &same);
        for key in ["gain", "se", "fork_gain", "fork_se", "base_behind_gain", "base_behind_se"] {
            assert!(text.contains(&format!("\"{key}\":0.000")), "{key} in {text}");
        }
    }

    #[test]
    fn mixed_tables_seat_every_bot_and_account_for_every_game() {
        let study = small_study(Ruleset::Classic, 2, 6);
        let bots: Vec<ApexBot> =
            (0..3).map(|i| ApexBot::new(format!("bot{i}"), 0).with_plan_budget(20)).collect();
        for few in [1, 3] {
            let rows = study.mixed_tables(&bots[..few]);
            assert_eq!(rows.iter().map(|r| r.0).sum::<usize>(), 12);
            let wins: f64 = rows.iter().map(|&(games, wr, _)| games as f64 * wr / 100.0).sum();
            assert!(wins > 0.0 && wins < 6.0 + 1e-9, "{wins}");
        }
    }

    #[test]
    fn salvage_buckets_split_each_question_once() {
        let mut salvage = Salvage {
            turn: 9,
            sets: 1,
            jsn: true,
            bomb: false,
            bank: 9,
            hand: 2,
            owes: true,
            round: 4,
            emptied: None,
        };
        for (hand, bank, round, emptied) in
            [(0, 0, 1, None), (3, 4, 3, Some(true)), (5, 10, 7, Some(false)), (6, 3, 8, None)]
        {
            salvage = Salvage { hand, bank, round, emptied, ..salvage };
            let inside = salvage.buckets();
            for group in [0..1, 1..3, 3..5, 5..7, 7..10, 10..13, 13..16, 16..18, 18..21] {
                assert_eq!(inside[group].iter().filter(|&&x| x).count(), 1, "{salvage:?}");
            }
        }
    }

    #[test]
    fn situations_count_every_player_and_write_valid_numbers() {
        let study = small_study(Ruleset::NoMercy, 3, 20);
        let kinds = kinds_in(study.ruleset);
        let tally = study.situations(&kinds);
        let seats: usize = (0..9).map(|cell| tally.get(Section::Matrix, cell, 0)[0]).sum();
        assert!(seats >= 20);
        let firsts = (0..10).map(|c| tally.get(Section::FirstSet, c, 0));
        let (reached, won) = firsts.fold((0, 0), |sum, c| (sum.0 + c[0], sum.1 + c[1]));
        let decided = study.self_play(&[]).iter().filter(|g| g.winner.is_some()).count();
        assert_eq!(won, decided);
        assert!(reached <= 60);
        let records = tally.records(study.ruleset, &kinds);
        assert_eq!(records.len(), 7);
        for (name, body) in &records {
            assert_eq!(body.matches(['{', '[']).count(), body.matches(['}', ']']).count(), "{name}");
            assert!(!body.contains("NaN"), "{name}");
        }
    }
}
