//! Meta-game experiments: strong-bot self-play, single-rule deviations, and altered decks.
//!
//! Every experiment writes one JSON object per line. Differences are paired: both arms play the
//! same shuffles from the same seats, and standard errors treat each deal as one observation.

use crate::apex::ApexBot;
use crate::apex_tune::{mix_seed, parallel_map};
use crate::bots::Bot;
use crate::cards::{build_catalog, CardKind, Color, Ruleset};
use crate::rng::Rng;
use crate::state::{Action, GameState, PendingDecision, PendingEffect};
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
}

pub const RULES: [(&str, Rule); 14] = [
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

impl RuleBot<'_> {
    fn allows(&self, s: &GameState, legal: &[Action], action: Action) -> bool {
        let me = s.active_player;
        let ps = &s.players[me];
        let cat = &s.catalog;
        let lays_property = matches!(action, Action::PlayProperty { .. });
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
        }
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
}

fn play(mut s: GameState, bots: &[&dyn Bot], seed: u64) -> Game {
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
        s.step(action);
    }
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

struct Study {
    ruleset: Ruleset,
    players: usize,
    deals: usize,
    threads: usize,
    seed: u64,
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

    fn self_play(&self, removed: &[CardKind]) -> Vec<Game> {
        let bots: Vec<&dyn Bot> = vec![&self.bot; self.players];
        parallel_map(self.deals, self.threads, |d| play(self.deal(d, removed), &bots, self.seed(d)))
    }

    /// Paired win-rate gain, in points, of `trial(deal, seat)` over unmodified self-play.
    fn gain(&self, base: &[Game], trial: impl Fn(usize, usize) -> Option<Option<usize>> + Sync) -> (f64, f64, usize) {
        let n = self.players;
        let outcomes = parallel_map(self.deals * n, self.threads, |job| trial(job / n, job % n));
        let per_deal: Vec<f64> = outcomes
            .chunks(n)
            .enumerate()
            .filter_map(|(d, seats)| {
                let gains: Vec<f64> = seats
                    .iter()
                    .enumerate()
                    .filter_map(|(seat, winner)| {
                        let won = |w: Option<usize>| (w == Some(seat)) as u8 as f64;
                        winner.map(|w| won(w) - won(base[d].winner))
                    })
                    .collect();
                (!gains.is_empty()).then(|| 100.0 * gains.iter().sum::<f64>() / gains.len() as f64)
            })
            .collect();
        let (mean, se) = mean_se(&per_deal);
        (mean, se, per_deal.len())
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

/// Swaps a random card of `seat`'s opening five for a copy of `kind` from the draw pile.
fn swap_in(mut s: GameState, seat: usize, kind: CardKind, seed: u64) -> Option<GameState> {
    let at = s.draw_pile.iter().position(|&id| s.catalog[id as usize].kind == kind)?;
    let slot = Rng::from_seed(mix_seed(seed, 11, seat as u64)).gen_range(5);
    std::mem::swap(&mut s.draw_pile[at], &mut s.players[seat].hand[slot]);
    Some(s)
}

pub fn run_cli(args: &[String]) -> Result<(), String> {
    let usage = "study <format|rules|challenge|power|remove-one|remove-all> <classic|no_mercy> <2..5> <deals> <threads> <out.jsonl> [--profile p.json] [--budget plays] [--seed n] [--without Kind,...] [--only name,...]";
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
    let mut bot = ApexBot::new("apex", 0);
    let mut without = Vec::new();
    let mut seed = 20_261_225;
    let mut only: Vec<String> = Vec::new();
    for pair in flags.chunks(2) {
        let [flag, value] = pair else {
            return Err(usage.into());
        };
        match flag.as_str() {
            "--profile" => {
                bot = bot.with_profile_file(Path::new(value)).map_err(|e| format!("{value}: {e}"))?
            }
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
            "--budget" => bot = bot.with_plan_budget(count(value)?),
            "--only" => only = value.split(',').map(str::to_string).collect(),
            _ => return Err(usage.into()),
        }
    }
    let study = Study { ruleset, players, deals, threads, seed, without, bot };
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(out)
        .map_err(|e| format!("{out}: {e}"))?;
    let removed_names: Vec<String> = study.without.iter().map(|&k| kind_name(k)).collect();
    let mut emit = |name: &str, body: String| {
        writeln!(
            file,
            "{{\"experiment\":\"{experiment}\",\"ruleset\":\"{}\",\"players\":{players},\"without\":\"{}\",\"name\":\"{name}\",{body}}}",
            ruleset.name(),
            removed_names.join(","),
        )
        .map_err(|e| format!("{out}: {e}"))
    };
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
                let challenger = ApexBot::new("challenger", 0)
                    .with_plan_budget(study.bot.plan_budget)
                    .with_profile_file(Path::new(path))
                    .map_err(|e| format!("{path}: {e}"))?;
                let (gain, se, used) = study.gain(&base, |d, seat| {
                    let mut bots: Vec<&dyn Bot> = vec![&study.bot; players];
                    bots[seat] = &challenger;
                    Some(play(study.deal(d, &study.without), &bots, study.seed(d)).winner)
                });
                emit(path, format!("\"gain\":{gain:.3},\"se\":{se:.3},\"deals\":{used}"))?;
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
}
