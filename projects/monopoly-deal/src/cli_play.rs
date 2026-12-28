//! Interactive terminal tabletop & live Apex Coach CLI (`md-arena play`).
//!
//! Renders turn state, every opponent's board, your sets/bank/debt chips/numbered hand,
//! numbered legal actions, and on-demand Apex Coach Top-3 recommendations + Bayesian
//! threat probabilities (`a`), auto-loading `ppo_v2`, `linear_es`, and `apex_profile`
//! checkpoints from `checkpoints/` when present.

use crate::apex::{ApexAdvice, ApexBot, ApexProfile};
use crate::bots::{Bot, GenomeBot, GreedyBot, MlpPolicyBot, RandomBot, StrategyGenome, TurnBeamBot};
use crate::cards::{CardCategory, CardDef, CardKind, Color, Ruleset};
use crate::cfr_micro::CfrReactionBot;
use crate::rl_trainer::LinearPolicyBot;
use crate::rng::Rng;
use crate::search_pro::GrandmasterBot;
use crate::state::{Action, GameState, PendingDecision, PendingEffect, MAX_PLAYERS};
use std::fmt::Write as FmtWrite;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_RECENT_EVENTS: usize = 8;

// ---------------------------------------------------------------------------
// Configuration & Outcomes
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct PlayConfig {
    pub ruleset: Ruleset,
    pub num_players: usize,
    pub bot_spec: String,
    pub seed: u64,
    pub checkpoints_dir: Option<PathBuf>,
    pub bot_simulations: usize,
    pub coach_simulations: usize,
}

impl PlayConfig {
    pub fn new(ruleset: Ruleset, num_players: usize, bot_spec: impl Into<String>) -> Self {
        Self {
            ruleset,
            num_players: num_players.clamp(2, MAX_PLAYERS),
            bot_spec: bot_spec.into(),
            seed: default_seed(),
            checkpoints_dir: None,
            bot_simulations: 48,
            coach_simulations: 32,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionOutcome {
    pub quit_by_user: bool,
    pub winner: Option<usize>,
    pub is_draw: bool,
    pub turns_played: u32,
    pub human_moves: usize,
    pub coach_queries: usize,
}

fn default_seed() -> u64 {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(20_261_225);
    nanos ^ 0xA5A5_5A5A_F0F0_0F0F
}

// ---------------------------------------------------------------------------
// Checkpoint Auto-Discovery (ppo_v2, linear_es, apex_profile)
// ---------------------------------------------------------------------------

#[derive(Clone, Default)]
pub struct CliCheckpoints {
    pub dir: Option<PathBuf>,
    pub mlp: Option<(MlpPolicyBot, String)>,
    pub linear: Option<(LinearPolicyBot, String)>,
    pub profile: Option<(ApexProfile, String)>,
    pub loaded_files: Vec<String>,
}

impl CliCheckpoints {
    /// Auto-loads `ppo_v2` (falling back to `ppo`), `linear_es`, and `apex_profile`
    /// checkpoints for `(ruleset, num_players)` from `checkpoints/` if present.
    pub fn discover(
        ruleset: Ruleset,
        num_players: usize,
        explicit_dir: Option<&Path>,
    ) -> Self {
        let dir = explicit_dir
            .map(PathBuf::from)
            .or_else(find_checkpoints_dir);
        let mut bank = Self {
            dir: dir.clone(),
            ..Self::default()
        };
        let Some(root) = dir.filter(|p| p.is_dir()) else {
            return bank;
        };

        let rs = ruleset.name();

        let mlp_candidates = if num_players == 2 {
            vec![
                format!("ppo_v2_{rs}_2p_best.mdn1"),
                format!("ppo_{rs}_2p_best.mdn1"),
                format!("ppo_{rs}_4p_best.mdn1"),
            ]
        } else {
            vec![
                format!("ppo_v2_{rs}_{num_players}p_best.mdn1"),
                format!("ppo_v2_{rs}_2p_best.mdn1"),
                format!("ppo_{rs}_{num_players}p_best.mdn1"),
                format!("ppo_{rs}_4p_best.mdn1"),
                format!("ppo_{rs}_2p_best.mdn1"),
            ]
        };
        for file in mlp_candidates {
            let path = root.join(&file);
            if path.is_file() {
                if let Ok(bot) = MlpPolicyBot::load_bin("ppo_v2", &path) {
                    bank.loaded_files.push(file.clone());
                    bank.mlp = Some((bot, file));
                    break;
                }
            }
        }

        let linear_candidates = if num_players == 2 {
            vec![format!("linear_{rs}_2p_best.mdl1")]
        } else {
            vec![
                format!("linear_{rs}_{num_players}p_best.mdl1"),
                format!("linear_{rs}_2p_best.mdl1"),
            ]
        };
        for file in linear_candidates {
            let path = root.join(&file);
            if path.is_file() {
                if let Ok(bot) = LinearPolicyBot::load_bin("linear_es", &path) {
                    bank.loaded_files.push(file.clone());
                    bank.linear = Some((bot, file));
                    break;
                }
            }
        }

        let profile_candidates = if num_players == 2 {
            vec![format!("apex_profile_{rs}_2p.json")]
        } else {
            vec![
                format!("apex_profile_{rs}_{num_players}p.json"),
                format!("apex_profile_{rs}_2p.json"),
            ]
        };
        for file in profile_candidates {
            let path = root.join(&file);
            if path.is_file() {
                if let Ok(profile) = ApexProfile::load_json(&path) {
                    bank.loaded_files.push(file.clone());
                    bank.profile = Some((profile, file));
                    break;
                }
            }
        }

        bank
    }

    pub fn make_apex_rl(&self, label: &str, simulations: usize) -> ApexBot {
        let mut bot = ApexBot::new(label, simulations);
        if let Some((profile, _)) = &self.profile {
            bot = bot.with_profile(profile.clone());
        }
        if let Some((mlp, _)) = &self.mlp {
            bot = bot.with_mlp(mlp.clone());
        }
        if let Some((linear, _)) = &self.linear {
            bot = bot.with_linear(linear.clone());
        }
        bot
    }

    pub fn build_opponent(
        &self,
        requested: &str,
        ruleset: Ruleset,
        simulations: usize,
    ) -> (String, Arc<dyn Bot>) {
        let key = requested.trim().to_ascii_lowercase();
        match key.as_str() {
            "apex_rl" | "apex-rl" | "apex_rl_48" => (
                format!("apex_rl({simulations})"),
                Arc::new(self.make_apex_rl("apex_rl", simulations)),
            ),
            "apex_profile" | "apex-profile" => {
                let mut bot = ApexBot::new("apex_profile", simulations);
                if let Some((profile, _)) = &self.profile {
                    bot = bot.with_profile(profile.clone());
                }
                (format!("apex_profile({simulations})"), Arc::new(bot))
            }
            "apex" | "apex_48" => (
                format!("apex({simulations})"),
                Arc::new(ApexBot::new("apex", simulations)),
            ),
            "cfr_apex" | "cfr-apex" => (
                format!("cfr_apex({simulations})"),
                Arc::new(CfrReactionBot::new(
                    "cfr_apex",
                    self.make_apex_rl("apex_rl", simulations),
                )),
            ),
            "grandmaster" | "gm" => (
                "grandmaster".to_string(),
                Arc::new(GrandmasterBot::new("grandmaster")),
            ),
            "cfr_gm" | "cfr-gm" => (
                "cfr_gm".to_string(),
                Arc::new(CfrReactionBot::new(
                    "cfr_gm",
                    GrandmasterBot::new("grandmaster"),
                )),
            ),
            "ppo" | "ppo_v2" | "ppo_pfsp" => {
                if let Some((mlp, _)) = &self.mlp {
                    ("ppo_v2".to_string(), Arc::new(mlp.clone()))
                } else {
                    (
                        "ppo_v2(fallback:grandmaster)".to_string(),
                        Arc::new(GrandmasterBot::new("grandmaster")),
                    )
                }
            }
            "linear" | "linear_es" => {
                if let Some((lin, _)) = &self.linear {
                    ("linear_es".to_string(), Arc::new(lin.clone()))
                } else {
                    (
                        "linear_es(fallback:grandmaster)".to_string(),
                        Arc::new(GrandmasterBot::new("grandmaster")),
                    )
                }
            }
            "beam" | "turn_beam" | "turn_beam_4" => {
                let genome = if ruleset == Ruleset::NoMercy {
                    StrategyGenome::no_mercy_predator()
                } else {
                    StrategyGenome::balanced()
                };
                (
                    "turn_beam_4".to_string(),
                    Arc::new(TurnBeamBot::new("turn_beam_4", genome, 4)),
                )
            }
            "predator" | "no_mercy_predator" => (
                "no_mercy_predator".to_string(),
                Arc::new(GenomeBot::new(
                    "no_mercy_predator",
                    StrategyGenome::no_mercy_predator(),
                )),
            ),
            "balanced" => (
                "balanced".to_string(),
                Arc::new(GenomeBot::new("balanced", StrategyGenome::balanced())),
            ),
            "greedy" => ("greedy".to_string(), Arc::new(GreedyBot)),
            "random" => ("random".to_string(), Arc::new(RandomBot)),
            _ => (
                format!("apex_rl({simulations})"),
                Arc::new(self.make_apex_rl("apex_rl", simulations)),
            ),
        }
    }
}

fn find_checkpoints_dir() -> Option<PathBuf> {
    let candidates = [
        PathBuf::from("checkpoints"),
        PathBuf::from("projects/monopoly-deal/checkpoints"),
        Path::new(env!("CARGO_MANIFEST_DIR")).join("checkpoints"),
    ];
    candidates.into_iter().find(|p| p.is_dir())
}

// ---------------------------------------------------------------------------
// Card, Set, Debt & Action Formatting
// ---------------------------------------------------------------------------

fn card_for_hand_slot(state: &GameState, seat: usize, hand_idx: u8) -> Option<u16> {
    if let PendingDecision::DebtCardPlay { card_id, .. } = state.decision {
        return Some(card_id);
    }
    state
        .players
        .get(seat)
        .and_then(|ps| ps.hand.get(hand_idx as usize).copied())
}

pub fn card_label(kind: CardKind) -> String {
    match kind {
        CardKind::Money(v) => format!("${v}M Cash"),
        CardKind::Property(c) => format!("{} Prop", c.name()),
        CardKind::DualWild(a, b) => format!("{}/{} Wild", a.name(), b.name()),
        CardKind::RainbowWild => "Rainbow Wild".into(),
        CardKind::DualRent(a, b) => format!("{}/{} Rent", a.name(), b.name()),
        CardKind::WildRent => "Wild Rent".into(),
        CardKind::DualDoubleRent(a, b) => format!("{}/{} 2xRent", a.name(), b.name()),
        CardKind::WildDoubleRent => "Wild 2xRent".into(),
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

fn seat_name(seat: usize) -> String {
    if seat == 0 {
        "You".into()
    } else {
        format!("Seat {seat}")
    }
}

fn format_buildings(building_ids: &[u16], cat: &[CardDef]) -> String {
    if building_ids.is_empty() {
        return String::new();
    }
    let tags: Vec<&'static str> = building_ids
        .iter()
        .filter_map(|&id| match cat[id as usize].kind {
            CardKind::House => Some("H"),
            CardKind::Hotel => Some("HT"),
            CardKind::Shack => Some("SHACK"),
            _ => None,
        })
        .collect();
    if tags.is_empty() {
        String::new()
    } else {
        format!(" [{}]", tags.join("+"))
    }
}

fn format_player_sets(state: &GameState, seat: usize) -> Vec<String> {
    let ps = &state.players[seat];
    let cat = &state.catalog;
    let mut lines = Vec::new();
    for c in Color::ALL {
        let cards = &ps.sets[c.idx()];
        if cards.is_empty() {
            continue;
        }
        let complete_tag = if ps.is_complete_set(c, cat) {
            " [COMPLETE]"
        } else {
            ""
        };
        let bldg_tag = format_buildings(&ps.buildings[c.idx()], cat);
        let rent = ps.rent_for_color(c, state.ruleset, cat);
        let card_names: Vec<String> = cards
            .iter()
            .map(|&id| match cat[id as usize].kind {
                CardKind::Property(_) => c.name().to_string(),
                other => card_label(other),
            })
            .collect();
        lines.push(format!(
            "{} ({}/{}, Rent ${}M){complete_tag}{bldg_tag} {{{}}}",
            c.name(),
            cards.len(),
            c.set_size(),
            rent,
            card_names.join(", ")
        ));
    }
    lines
}

fn debt_chips_held_by(state: &GameState, creditor: usize) -> Vec<usize> {
    let mut debtors = Vec::new();
    for (debtor, ps) in state.players.iter().enumerate() {
        for &c in &ps.debt_owed_to {
            if c as usize == creditor {
                debtors.push(debtor);
            }
        }
    }
    debtors
}

fn format_debt_summary(state: &GameState, seat: usize) -> String {
    let ps = &state.players[seat];
    let held = debt_chips_held_by(state, seat);
    let owed = &ps.debt_owed_to;

    let held_str = if held.is_empty() {
        "0".to_string()
    } else {
        let seats: Vec<String> = held.iter().map(|&d| seat_name(d)).collect();
        format!("{} (from {})", held.len(), seats.join(", "))
    };
    let owed_str = if owed.is_empty() {
        "0".to_string()
    } else {
        let seats: Vec<String> = owed.iter().map(|&c| seat_name(c as usize)).collect();
        format!("{} (to {})", owed.len(), seats.join(", "))
    };

    if state.ruleset == Ruleset::NoMercy {
        format!(
            "held={held_str} | owed={owed_str} | avail={}",
            ps.debt_chips_available
        )
    } else {
        format!("held={held_str} | owed={owed_str} (Classic)")
    }
}

fn describe_effect(effect: &PendingEffect, cat: &[CardDef]) -> String {
    match effect {
        PendingEffect::ChargeRent { amount } => format!("${amount}M Rent"),
        PendingEffect::DebtCollector { amount } => format!("Debt Collector (${amount}M)"),
        PendingEffect::Birthday { amount } => format!("It's My Birthday (${amount}M)"),
        PendingEffect::SlyDeal { color, card_id } => format!(
            "Sly Deal on {} ({})",
            card_label(cat[*card_id as usize].kind),
            color.name()
        ),
        PendingEffect::ForcedDeal {
            my_color,
            target_color,
            ..
        } => format!("Forced Deal ({} <-> {})", my_color.name(), target_color.name()),
        PendingEffect::DealBreaker { color } => format!("Deal Breaker on {} set", color.name()),
        PendingEffect::Yoink { amount } => format!("Yoink! (${amount}M)"),
        PendingEffect::ForcedDebt => "Forced Debt (take a Debt Chip)".into(),
        PendingEffect::Heist => "Heist (1 bank card)".into(),
        PendingEffect::UnfairTrade => "Unfair Trade (swap banks)".into(),
        PendingEffect::TaxCollector => "Tax Collector (keep 1 bank card)".into(),
        PendingEffect::MarketCrash => "Market Crash (lose 1 property)".into(),
        PendingEffect::SuperSlyDeal { color } => format!("Super Sly Deal ({})", color.name()),
        PendingEffect::Repossession => "Repossession (keep 1 property)".into(),
        PendingEffect::ToughLuck { category } => format!("Tough Luck ({category:?})"),
    }
}

fn describe_phase_banner(state: &GameState) -> (&'static str, String) {
    if let Some(w) = state.winner {
        return (
            "GameOver",
            if w == 0 {
                "VICTORY! You completed 3 full property sets!".into()
            } else {
                format!("DEFEAT: Seat {w} completed 3 full property sets.")
            },
        );
    }
    if state.is_draw {
        return ("GameOver", "DRAW: turn limit reached.".into());
    }
    match &state.decision {
        PendingDecision::MainTurn => {
            let p = state.active_player;
            if state.ruleset == Ruleset::NoMercy
                && !state.players[p].debt_owed_to.is_empty()
                && state.plays_left > 0
                && !state.players[p].hand.is_empty()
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
                        "{}'s Turn (Turn {}) — {} play(s) left.",
                        seat_name(p),
                        state.turn_number,
                        state.plays_left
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
                        "{} played {eff} against {} — Play Just Say No or Accept?",
                        seat_name(*attacker),
                        seat_name(*defender)
                    ),
                )
            } else {
                (
                    "RespondJsn",
                    format!(
                        "{} blocked {eff} with Just Say No (stack={jsn_count}) — Counter?",
                        seat_name(*defender)
                    ),
                )
            }
        }
        PendingDecision::PayDebt {
            payer,
            creditor,
            amount,
            paid,
        } => {
            let rem = amount.saturating_sub(*paid);
            (
                "PayDebt",
                format!(
                    "{} owes ${rem}M remaining (of ${amount}M) to {}.",
                    seat_name(*payer),
                    seat_name(*creditor)
                ),
            )
        }
        PendingDecision::ChooseMarketCrashPick { victim, .. } => (
            "MarketCrash",
            format!("Market Crash: pick 1 property to take from {}.", seat_name(*victim)),
        ),
        PendingDecision::ChooseHeistPick { victim, .. } => (
            "Heist",
            format!("Heist: pick 1 bank card to take from {}.", seat_name(*victim)),
        ),
        PendingDecision::ChooseTaxKeep { attacker, .. } => (
            "TaxCollector",
            format!(
                "Tax Collector ({}): choose 1 bank card to keep; surrender the rest.",
                seat_name(*attacker)
            ),
        ),
        PendingDecision::AssignTaxCard { card_id, .. } => (
            "AssignTax",
            format!(
                "Tax Collector: choose which opponent receives {}.",
                card_label(state.catalog[*card_id as usize].kind)
            ),
        ),
        PendingDecision::ChooseRepossessionKeep { attacker, .. } => (
            "Repossession",
            format!(
                "Repossession ({}): choose 1 property to keep; surrender the rest.",
                seat_name(*attacker)
            ),
        ),
        PendingDecision::AssignRepossessionCard { card_id, .. } => (
            "AssignRepo",
            format!(
                "Repossession: choose which opponent receives {}.",
                card_label(state.catalog[*card_id as usize].kind)
            ),
        ),
        PendingDecision::DebtCardPlay {
            debtor, card_id, ..
        } => (
            "DebtCardPlay",
            format!(
                "Debt Settled! {} gave you {} — play it immediately!",
                seat_name(*debtor),
                card_label(state.catalog[*card_id as usize].kind)
            ),
        ),
        PendingDecision::Discard { player } => (
            "Discard",
            format!(
                "Hand limit (7): discard {} card(s) to finish turn.",
                state.players[*player].hand.len().saturating_sub(7)
            ),
        ),
    }
}

pub fn format_action(state: &GameState, action: Action) -> String {
    let me = state.decision_player();
    let cat = &state.catalog;
    let card_info = |h: u8| -> (Option<u16>, String, u8) {
        if let Some(id) = card_for_hand_slot(state, me, h) {
            let def = &cat[id as usize];
            (Some(id), card_label(def.kind), def.bank_value)
        } else {
            (None, format!("Card #{}", h + 1), 0)
        }
    };

    match action {
        Action::EndTurn => format!("End Turn ({} play(s) left)", state.plays_left),
        Action::BankCard { hand_idx } => {
            let (_, name, val) = card_info(hand_idx);
            format!("Bank {name} (+${val}M) [hand #{}]", hand_idx + 1)
        }
        Action::PlayProperty { hand_idx, color } => {
            let (_, name, _) = card_info(hand_idx);
            let cur = state.players[me].sets[color.idx()].len();
            format!(
                "Play {name} -> {} ({}/{}) [hand #{}]",
                color.name(),
                cur + 1,
                color.set_size(),
                hand_idx + 1
            )
        }
        Action::FlipWild {
            from_color,
            card_idx,
            to_color,
        } => {
            let name = state.players[me].sets[from_color.idx()]
                .get(card_idx as usize)
                .map(|&id| card_label(cat[id as usize].kind))
                .unwrap_or_else(|| "Wild".into());
            format!("Flip {name}: {} -> {} (free)", from_color.name(), to_color.name())
        }
        Action::PlayPassGo { hand_idx } => {
            let (_, name, _) = card_info(hand_idx);
            let draw_n = if state.ruleset == Ruleset::NoMercy { 3 } else { 2 };
            format!("Play {name} (draw {draw_n}) [hand #{}]", hand_idx + 1)
        }
        Action::PlayGoAgain { hand_idx } => {
            format!("Play Go Again (extra turn) [hand #{}]", hand_idx + 1)
        }
        Action::PlayHouse { hand_idx, color } => {
            format!("Build House [H] on {} (+$3M) [hand #{}]", color.name(), hand_idx + 1)
        }
        Action::PlayHotel { hand_idx, color } => {
            format!("Build Hotel [HT] on {} (+$4M) [hand #{}]", color.name(), hand_idx + 1)
        }
        Action::PlayShack { hand_idx, color } => {
            format!("Build Shack [SHACK] on {} (+$5M) [hand #{}]", color.name(), hand_idx + 1)
        }
        Action::PlayRent {
            hand_idx,
            color,
            target,
            double_count,
        } => {
            let (id, _, _) = card_info(hand_idx);
            let base = state.players[me].rent_for_color(color, state.ruleset, cat);
            let is_built_in_2x = id.map_or(false, |cid| {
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
            let mult_tag = if mult > 1 { format!("{mult}x ") } else { String::new() };
            let tgt = match target {
                Some(t) => format!("vs {}", seat_name(t as usize)),
                None => "vs All".into(),
            };
            let dbl = if double_count > 0 {
                format!(" +{}x DoubleRent", double_count)
            } else {
                String::new()
            };
            format!(
                "{mult_tag}Rent {} (${total}M) {tgt}{dbl} [hand #{}]",
                color.name(),
                hand_idx + 1
            )
        }
        Action::PlayDebtCollector { hand_idx, target } => format!(
            "Debt Collector ($5M) -> {} [hand #{}]",
            seat_name(target as usize),
            hand_idx + 1
        ),
        Action::PlayBirthday { hand_idx } => {
            format!("It's My Birthday ($2M vs All) [hand #{}]", hand_idx + 1)
        }
        Action::PlaySlyDeal {
            hand_idx,
            target,
            color,
            card_idx,
        } => {
            let stolen = state.players[target as usize].sets[color.idx()]
                .get(card_idx as usize)
                .map(|&id| card_label(cat[id as usize].kind))
                .unwrap_or_else(|| "Prop".into());
            format!(
                "Sly Deal: steal {stolen} ({}) from {} [hand #{}]",
                color.name(),
                seat_name(target as usize),
                hand_idx + 1
            )
        }
        Action::PlayForcedDeal {
            hand_idx,
            my_color,
            my_card_idx,
            target,
            target_color,
            target_card_idx,
        } => {
            let mine = state.players[me].sets[my_color.idx()]
                .get(my_card_idx as usize)
                .map(|&id| card_label(cat[id as usize].kind))
                .unwrap_or_else(|| "Prop".into());
            let theirs = state.players[target as usize].sets[target_color.idx()]
                .get(target_card_idx as usize)
                .map(|&id| card_label(cat[id as usize].kind))
                .unwrap_or_else(|| "Prop".into());
            format!(
                "Forced Deal: give {mine} ({}) for {theirs} ({}) from {} [hand #{}]",
                my_color.name(),
                target_color.name(),
                seat_name(target as usize),
                hand_idx + 1
            )
        }
        Action::PlayDealBreaker {
            hand_idx,
            target,
            color,
        } => format!(
            "Deal Breaker: steal {} set from {} [hand #{}]",
            color.name(),
            seat_name(target as usize),
            hand_idx + 1
        ),
        Action::PlayYoink { hand_idx, target } => format!(
            "Yoink! ($10M) -> {} [hand #{}]",
            seat_name(target as usize),
            hand_idx + 1
        ),
        Action::PlayForcedDebt { hand_idx, target } => format!(
            "Forced Debt (give Debt Chip) -> {} [hand #{}]",
            seat_name(target as usize),
            hand_idx + 1
        ),
        Action::PlayHeist { hand_idx } => {
            format!("Heist (1 bank card from each opponent) [hand #{}]", hand_idx + 1)
        }
        Action::PlayUnfairTrade { hand_idx, target } => format!(
            "Unfair Trade: swap banks with {} (${}M <-> ${}M) [hand #{}]",
            seat_name(target as usize),
            state.players[me].bank_value(cat),
            state.players[target as usize].bank_value(cat),
            hand_idx + 1
        ),
        Action::PlayTaxCollector { hand_idx, target } => format!(
            "Tax Collector -> {} [hand #{}]",
            seat_name(target as usize),
            hand_idx + 1
        ),
        Action::PlayMarketCrash { hand_idx } => {
            format!("Market Crash (take 1 prop from each opp) [hand #{}]", hand_idx + 1)
        }
        Action::PlaySuperSlyDeal { hand_idx, color } => format!(
            "Super Sly Deal: sweep all {} props [hand #{}]",
            color.name(),
            hand_idx + 1
        ),
        Action::PlayRepossession { hand_idx, target } => format!(
            "Repossession -> {} [hand #{}]",
            seat_name(target as usize),
            hand_idx + 1
        ),
        Action::PlayToughLuck {
            hand_idx,
            target,
            category,
        } => {
            let cat_name = match category {
                CardCategory::Money => "Money",
                CardCategory::Property => "Property",
                CardCategory::Action => "Action",
            };
            format!(
                "Tough Luck ({cat_name}) -> {} [hand #{}]",
                seat_name(target as usize),
                hand_idx + 1
            )
        }
        Action::SettleDebt { hand_idx, debt_idx } => {
            let (_, name, _) = card_info(hand_idx);
            let cred = state.players[me]
                .debt_owed_to
                .get(debt_idx as usize)
                .copied()
                .unwrap_or(1);
            format!(
                "Settle Debt: hand {name} to {} [hand #{}]",
                seat_name(cred as usize),
                hand_idx + 1
            )
        }
        Action::AcceptEffect => "Accept Effect (Hold JSN)".into(),
        Action::PlayJsn { hand_idx } => {
            format!("Play Just Say No! [hand #{}]", hand_idx + 1)
        }
        Action::PayBank { bank_idx } => {
            let (name, val) = state.players[me]
                .bank
                .get(bank_idx as usize)
                .map(|&id| (card_label(cat[id as usize].kind), cat[id as usize].bank_value))
                .unwrap_or_else(|| (format!("Bank #{}", bank_idx + 1), 0));
            format!("Pay {name} (${val}M) from Bank")
        }
        Action::PayProp { color, prop_idx } => {
            let (name, val) = state.players[me].sets[color.idx()]
                .get(prop_idx as usize)
                .map(|&id| (card_label(cat[id as usize].kind), cat[id as usize].bank_value))
                .unwrap_or_else(|| ("Prop".into(), 0));
            format!("Pay {name} (${val}M) from {} set", color.name())
        }
        Action::PayBuilding { color, bld_idx } => {
            let (name, val) = state.players[me].buildings[color.idx()]
                .get(bld_idx as usize)
                .map(|&id| (card_label(cat[id as usize].kind), cat[id as usize].bank_value))
                .unwrap_or_else(|| ("Building".into(), 0));
            format!("Pay {name} (${val}M) from {} set", color.name())
        }
        Action::PickMarketCrashProp { color, prop_idx } => {
            let victim = match state.decision {
                PendingDecision::ChooseMarketCrashPick { victim, .. } => victim,
                _ => 0,
            };
            let name = state.players[victim].sets[color.idx()]
                .get(prop_idx as usize)
                .map(|&id| card_label(cat[id as usize].kind))
                .unwrap_or_else(|| "Prop".into());
            format!(
                "Market Crash Pick: take {name} ({}) from {}",
                color.name(),
                seat_name(victim)
            )
        }
        Action::PickHeistCard { bank_idx } => {
            let PendingDecision::ChooseHeistPick { victim, .. } = state.decision else {
                return "Take a bank card".into();
            };
            let def = &cat[state.players[victim].bank[bank_idx as usize] as usize];
            format!("Take {} (${}M) from {}", card_label(def.kind), def.bank_value, seat_name(victim))
        }
        Action::AssignWithoutShack { target } => {
            format!("Give surrendered card to {} without its Shack", seat_name(target as usize))
        }
        Action::KeepTaxBank { bank_idx } => {
            let (name, val) = state.players[me]
                .bank
                .get(bank_idx as usize)
                .map(|&id| (card_label(cat[id as usize].kind), cat[id as usize].bank_value))
                .unwrap_or_else(|| ("Bank card".into(), 0));
            format!("Keep {name} (${val}M) (surrender other bank cards)")
        }
        Action::KeepRepossessionProp { color, prop_idx } => {
            let name = state.players[me].sets[color.idx()]
                .get(prop_idx as usize)
                .map(|&id| card_label(cat[id as usize].kind))
                .unwrap_or_else(|| "Prop".into());
            format!("Keep {name} ({}) (surrender other properties)", color.name())
        }
        Action::AssignToPlayer { target } => {
            format!("Give surrendered card to {}", seat_name(target as usize))
        }
        Action::DiscardCard { hand_idx } => {
            let (_, name, val) = card_info(hand_idx);
            format!("Discard {name} (${val}M) [hand #{}]", hand_idx + 1)
        }
    }
}

// ---------------------------------------------------------------------------
// Terminal Tabletop Renderer & Apex Coach Output
// ---------------------------------------------------------------------------

pub fn render_table(
    state: &GameState,
    seat_labels: &[String],
    legal: &[Action],
    recent_events: &[String],
) -> String {
    let mut out = String::with_capacity(2048);
    let cat = &state.catalog;
    let ruleset_label = match state.ruleset {
        Ruleset::Classic => "Classic (With Mercy)",
        Ruleset::NoMercy => "No Mercy (G3071)",
    };
    let (phase, banner) = describe_phase_banner(state);
    let top_discard = state
        .discard_pile
        .last()
        .map(|&id| card_label(cat[id as usize].kind))
        .unwrap_or_else(|| "(empty)".into());

    let _ = writeln!(
        out,
        "\n=============================================================================="
    );
    let _ = writeln!(
        out,
        " MONOPOLY DEAL [{ruleset_label}] | Turn {} | Active: {} | Plays Left: {} | Flips: {}",
        state.turn_number,
        seat_name(state.active_player),
        state.plays_left,
        state.flips_left
    );
    let _ = writeln!(
        out,
        " Deck: {} | Discard: {} (Top: {top_discard}) | Phase: {phase}",
        state.draw_pile.len(),
        state.discard_pile.len()
    );
    let _ = writeln!(
        out,
        "=============================================================================="
    );

    if !recent_events.is_empty() {
        let _ = writeln!(out, "Recent Events:");
        let start = recent_events.len().saturating_sub(MAX_RECENT_EVENTS);
        for ev in &recent_events[start..] {
            let _ = writeln!(out, "  * {ev}");
        }
        let _ = writeln!(
            out,
            "------------------------------------------------------------------------------"
        );
    }

    // Opponents (Seats 1..num_players) — never peek at opponent hand cards!
    for seat in 1..state.num_players {
        let ps = &state.players[seat];
        let label = seat_labels
            .get(seat)
            .map(|s| s.as_str())
            .unwrap_or("Opponent");
        let comp = ps.complete_sets_count(cat);
        let bank_total = ps.bank_value(cat);
        let debt = format_debt_summary(state, seat);

        let _ = writeln!(
            out,
            "OPPONENT {label} | Complete Sets: {comp}/3 | Bank: ${bank_total}M ({} cards) | Hand: {} cards",
            ps.bank.len(),
            ps.hand.len()
        );
        let _ = writeln!(out, "  Debt Chips: {debt}");
        let sets = format_player_sets(state, seat);
        if sets.is_empty() {
            let _ = writeln!(out, "  Sets: (none)");
        } else {
            let _ = writeln!(out, "  Sets:");
            for sline in sets {
                let _ = writeln!(out, "    - {sline}");
            }
        }
    }

    let _ = writeln!(
        out,
        "------------------------------------------------------------------------------"
    );

    // Human Seat 0
    let me = &state.players[0];
    let my_comp = me.complete_sets_count(cat);
    let my_bank_total = me.bank_value(cat);
    let my_debt = format_debt_summary(state, 0);
    let _ = writeln!(
        out,
        "YOU (Seat 0) | Complete Sets: {my_comp}/3 | Bank Total: ${my_bank_total}M"
    );
    let _ = writeln!(out, "  Debt Chips: {my_debt}");

    let my_sets = format_player_sets(state, 0);
    if my_sets.is_empty() {
        let _ = writeln!(out, "  Your Sets: (none)");
    } else {
        let _ = writeln!(out, "  Your Sets:");
        for sline in my_sets {
            let _ = writeln!(out, "    - {sline}");
        }
    }

    if me.bank.is_empty() {
        let _ = writeln!(out, "  Your Bank ($0M): (empty)");
    } else {
        let bank_cards: Vec<String> = me
            .bank
            .iter()
            .map(|&id| {
                let d = &cat[id as usize];
                format!("{} (${}M)", card_label(d.kind), d.bank_value)
            })
            .collect();
        let _ = writeln!(
            out,
            "  Your Bank (${my_bank_total}M): {}",
            bank_cards.join(", ")
        );
    }

    if me.hand.is_empty() {
        let _ = writeln!(out, "  Your Hand (0 cards): (empty)");
    } else {
        let _ = writeln!(out, "  Your Hand ({} cards):", me.hand.len());
        for (i, &id) in me.hand.iter().enumerate() {
            let d = &cat[id as usize];
            let _ = writeln!(
                out,
                "    [{}] {} (bank ${}M)",
                i + 1,
                card_label(d.kind),
                d.bank_value
            );
        }
    }

    let _ = writeln!(
        out,
        "------------------------------------------------------------------------------"
    );
    let _ = writeln!(out, ">> {banner}");

    if !legal.is_empty() {
        let _ = writeln!(out, "Legal Actions:");
        for (i, &act) in legal.iter().enumerate() {
            let _ = writeln!(out, "  [{}] {}", i + 1, format_action(state, act));
        }
        let _ = writeln!(
            out,
            "Commands: [1..{}] choose action | [a] ask Apex Coach (Top-3 + threats) | [h] reprint | [q] quit",
            legal.len()
        );
    }

    out
}

pub fn render_advice(
    state: &GameState,
    legal: &[Action],
    advice: &ApexAdvice,
    checkpoints_loaded: &[String],
) -> String {
    let mut out = String::with_capacity(1024);
    let ckpt_info = if checkpoints_loaded.is_empty() {
        "none (pure Apex search)".to_string()
    } else {
        checkpoints_loaded.join(", ")
    };

    let _ = writeln!(
        out,
        "\n--- APEX COACH ({} sims | checkpoints: {ckpt_info}) ---",
        advice.simulations
    );
    let _ = writeln!(
        out,
        "Position: Win Prob {:.1}% (utility {:+.3})",
        advice.baseline_win_prob * 100.0,
        advice.baseline_utility
    );
    if let Some(lethal) = advice.lethal {
        let _ = writeln!(out, "  *** LETHAL WIN LINE DETECTED: {:.1}% ***", lethal * 100.0);
    }

    let _ = writeln!(out, "Top-3 Recommended Moves:");
    for (rank, m) in advice.top_moves.iter().take(3).enumerate() {
        let action_num = legal
            .iter()
            .position(|&a| a == m.action)
            .map(|idx| format!("[{}]", idx + 1))
            .unwrap_or_else(|| "[?]".into());
        let delta_wp = (m.win_prob - advice.baseline_win_prob) * 100.0;
        let visits_tag = if m.visits > 0 {
            format!(" | {} sims", m.visits)
        } else {
            String::new()
        };
        let lethal_tag = if m.is_lethal { " [LETHAL]" } else { "" };
        let _ = writeln!(
            out,
            "  #{:<1} {:>4} {:<44} | Win {:.1}% ({:+.1}%) | util {:+.3}{visits_tag}{lethal_tag}",
            rank + 1,
            action_num,
            format_action(state, m.action),
            m.win_prob * 100.0,
            delta_wp,
            m.utility
        );
    }

    let _ = writeln!(
        out,
        "Bayesian Threat Probabilities (unseen pool: {} cards | JSN left: {}, DB left: {}):",
        advice.unseen_count, advice.threats.just_say_no, advice.threats.deal_breaker
    );
    if state.ruleset == Ruleset::NoMercy {
        let _ = writeln!(
            out,
            "  Table Any: P(JSN)={:.0}% | P(DB)={:.0}% | P(SuperSly)={:.0}% | P(MktCrash)={:.0}% | P(Repo)={:.0}%",
            advice.p_any_jsn * 100.0,
            advice.p_any_deal_breaker * 100.0,
            advice.p_any_super_sly * 100.0,
            advice.p_any_market_crash * 100.0,
            advice.p_any_repossession * 100.0
        );
    } else {
        let _ = writeln!(
            out,
            "  Table Any: P(JSN)={:.0}% | P(DB)={:.0}%",
            advice.p_any_jsn * 100.0,
            advice.p_any_deal_breaker * 100.0
        );
    }
    for opp in &advice.opponents {
        if state.ruleset == Ruleset::NoMercy {
            let _ = writeln!(
                out,
                "  Seat {} ({} cards): P(JSN)={:.0}% | P(DB)={:.0}% | P(SSD)={:.0}% | P(MC)={:.0}% | P(Repo)={:.0}%",
                opp.seat,
                opp.hand_len,
                opp.p_jsn * 100.0,
                opp.p_deal_breaker * 100.0,
                opp.p_super_sly * 100.0,
                opp.p_market_crash * 100.0,
                opp.p_repossession * 100.0
            );
        } else {
            let _ = writeln!(
                out,
                "  Seat {} ({} cards): P(JSN)={:.0}% | P(DB)={:.0}%",
                opp.seat,
                opp.hand_len,
                opp.p_jsn * 100.0,
                opp.p_deal_breaker * 100.0
            );
        }
    }

    if !advice.explanation.is_empty() {
        let _ = writeln!(out, "Coach Read: {}", advice.explanation);
    }
    let _ = writeln!(
        out,
        "------------------------------------------------------------------------------"
    );
    out
}

// ---------------------------------------------------------------------------
// Interactive Session Loop
// ---------------------------------------------------------------------------

pub fn run_interactive_cli(cfg: &PlayConfig) -> io::Result<()> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = stdin.lock();
    let mut writer = stdout.lock();
    let _ = run_cli_session(cfg, &mut reader, &mut writer)?;
    Ok(())
}

pub fn run_cli_session<R: BufRead, W: Write>(
    cfg: &PlayConfig,
    reader: &mut R,
    writer: &mut W,
) -> io::Result<SessionOutcome> {
    let num_players = cfg.num_players.clamp(2, MAX_PLAYERS);
    let checkpoints = CliCheckpoints::discover(
        cfg.ruleset,
        num_players,
        cfg.checkpoints_dir.as_deref(),
    );

    let mut opponents: Vec<Arc<dyn Bot>> = Vec::with_capacity(num_players - 1);
    let mut seat_labels: Vec<String> = Vec::with_capacity(num_players);
    seat_labels.push("You (Seat 0)".into());
    let mut resolved_bot_name = String::new();
    for s in 1..num_players {
        let (label, bot) =
            checkpoints.build_opponent(&cfg.bot_spec, cfg.ruleset, cfg.bot_simulations);
        if resolved_bot_name.is_empty() {
            resolved_bot_name = label.clone();
        }
        seat_labels.push(format!("Seat {s} [{label}]"));
        opponents.push(bot);
    }

    let coach = checkpoints.make_apex_rl("apex_coach", cfg.coach_simulations);
    let mut state = GameState::new(cfg.ruleset, num_players, cfg.seed);
    let mut bot_rng = Rng::from_seed(cfg.seed ^ 0x5EED_CAFE_1234_5678);
    let mut coach_rng = Rng::from_seed(cfg.seed ^ 0xA9E1_C0AC_4001_0001);

    writeln!(
        writer,
        "Starting Monopoly Deal Tabletop CLI | ruleset={} | players={} | opponent={} | seed={}",
        cfg.ruleset.name(),
        num_players,
        resolved_bot_name,
        cfg.seed
    )?;
    if checkpoints.loaded_files.is_empty() {
        writeln!(writer, "Checkpoints: none found (using pure Apex search + evaluator)")?;
    } else {
        writeln!(
            writer,
            "Checkpoints loaded ({}): {}",
            checkpoints.loaded_files.len(),
            checkpoints.loaded_files.join(", ")
        )?;
    }
    writer.flush()?;

    let mut recent_events: Vec<String> = Vec::new();
    let mut human_moves = 0usize;
    let mut coach_queries = 0usize;
    let mut line = String::new();

    while !state.is_terminal() {
        let dp = state.decision_player();
        let legal = state.legal_actions();
        if legal.is_empty() {
            break;
        }

        if dp != 0 {
            let action = if legal.len() == 1 {
                legal[0]
            } else {
                opponents[dp - 1].choose_action(&state, &legal, &mut bot_rng)
            };
            recent_events.push(format!(
                "[T{}] Seat {}: {}",
                state.turn_number,
                dp,
                format_action(&state, action)
            ));
            state.step(action);
            continue;
        }

        let table = render_table(&state, &seat_labels, &legal, &recent_events);
        recent_events.clear();
        writer.write_all(table.as_bytes())?;
        writer.flush()?;

        loop {
            write!(writer, "Your move (1..={}, a=coach, h=table, q=quit)> ", legal.len())?;
            writer.flush()?;

            line.clear();
            let n = reader.read_line(&mut line)?;
            if n == 0 {
                writeln!(writer, "\nEOF received — leaving table.")?;
                writer.flush()?;
                return Ok(SessionOutcome {
                    quit_by_user: true,
                    winner: state.winner,
                    is_draw: state.is_draw,
                    turns_played: state.turn_number,
                    human_moves,
                    coach_queries,
                });
            }

            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }

            match trimmed.to_ascii_lowercase().as_str() {
                "q" | "quit" | "exit" => {
                    writeln!(writer, "Thanks for playing Monopoly Deal! Goodbye.")?;
                    writer.flush()?;
                    return Ok(SessionOutcome {
                        quit_by_user: true,
                        winner: state.winner,
                        is_draw: state.is_draw,
                        turns_played: state.turn_number,
                        human_moves,
                        coach_queries,
                    });
                }
                "a" | "advise" | "coach" => {
                    coach_queries += 1;
                    let advice = coach.advise(&state, &legal, &mut coach_rng);
                    let rendered =
                        render_advice(&state, &legal, &advice, &checkpoints.loaded_files);
                    writer.write_all(rendered.as_bytes())?;
                    writer.flush()?;
                }
                "h" | "help" | "?" => {
                    let reprinted = render_table(&state, &seat_labels, &legal, &[]);
                    writer.write_all(reprinted.as_bytes())?;
                    writer.flush()?;
                }
                other => {
                    if let Ok(choice) = other.parse::<usize>() {
                        if (1..=legal.len()).contains(&choice) {
                            let chosen = legal[choice - 1];
                            writeln!(writer, "-> You: {}", format_action(&state, chosen))?;
                            writer.flush()?;
                            state.step(chosen);
                            human_moves += 1;
                            break;
                        }
                    }
                    writeln!(
                        writer,
                        "Invalid input {trimmed:?}. Enter 1..={}, 'a' for Apex Coach, 'h' to reprint, or 'q' to quit.",
                        legal.len()
                    )?;
                    writer.flush()?;
                }
            }
        }
    }

    let final_table = render_table(&state, &seat_labels, &[], &recent_events);
    writer.write_all(final_table.as_bytes())?;
    if let Some(w) = state.winner {
        if w == 0 {
            writeln!(
                writer,
                "\n=== GAME OVER: YOU WIN in {} turns ({} moves)! ===",
                state.turn_number, human_moves
            )?;
        } else {
            writeln!(
                writer,
                "\n=== GAME OVER: {} WINS in {} turns ===",
                seat_labels
                    .get(w)
                    .map(|s| s.as_str())
                    .unwrap_or("Opponent"),
                state.turn_number
            )?;
        }
    } else if state.is_draw {
        writeln!(
            writer,
            "\n=== GAME OVER: DRAW after {} turns ===",
            state.turn_number
        )?;
    }
    writer.flush()?;

    Ok(SessionOutcome {
        quit_by_user: false,
        winner: state.winner,
        is_draw: state.is_draw,
        turns_played: state.turn_number,
        human_moves,
        coach_queries,
    })
}

// ---------------------------------------------------------------------------
// Fast Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn take_card(pool: &mut Vec<u16>, state: &GameState, kind: CardKind) -> u16 {
        let pos = pool
            .iter()
            .position(|&id| state.catalog[id as usize].kind == kind)
            .expect("card kind present in pool");
        pool.swap_remove(pos)
    }

    #[test]
    fn test_state_formatting_sets_buildings_bank_debt_and_hand() {
        // 1. No Mercy 3P table: verify Turn/Plays/Deck/Discard, [COMPLETE], SHACK, Bank,
        //    Debt Chips held/owed, opponent hand size, numbered hand & legal actions.
        let mut s = GameState::new(Ruleset::NoMercy, 3, 42);
        let mut pool: Vec<u16> = (0..s.catalog.len() as u16).collect();
        for p in &mut s.players {
            p.hand.clear();
            p.bank.clear();
            for c in 0..10 {
                p.sets[c].clear();
                p.buildings[c].clear();
            }
            p.debt_chips_available = 3;
            p.debt_owed_to.clear();
        }
        s.discard_pile.clear();

        // Seat 0 (You): complete Brown + Shack, $5M in bank, 2 cards in hand
        let b1 = take_card(&mut pool, &s, CardKind::Property(Color::Brown));
        let b2 = take_card(&mut pool, &s, CardKind::Property(Color::Brown));
        let shack = take_card(&mut pool, &s, CardKind::Shack);
        let m5 = take_card(&mut pool, &s, CardKind::Money(5));
        let h1 = take_card(&mut pool, &s, CardKind::Money(2));
        let h2 = take_card(&mut pool, &s, CardKind::PassGoGoGo);
        s.players[0].sets[Color::Brown.idx()].extend([b1, b2]);
        s.players[0].buildings[Color::Brown.idx()].push(shack);
        s.players[0].bank.push(m5);
        s.players[0].hand.extend([h1, h2]);

        // Seat 1 (Opp): complete DarkBlue + Shack, $10M in bank, owes 1 Debt Chip to Seat 0
        let db1 = take_card(&mut pool, &s, CardKind::Property(Color::DarkBlue));
        let db2 = take_card(&mut pool, &s, CardKind::Property(Color::DarkBlue));
        let shack2 = take_card(&mut pool, &s, CardKind::Shack);
        let m10 = take_card(&mut pool, &s, CardKind::Money(10));
        let o1 = take_card(&mut pool, &s, CardKind::Money(1));
        s.players[1].sets[Color::DarkBlue.idx()].extend([db1, db2]);
        s.players[1].buildings[Color::DarkBlue.idx()].push(shack2);
        s.players[1].bank.push(m10);
        s.players[1].hand.push(o1);
        s.players[1].debt_chips_available = 2;
        s.players[1].debt_owed_to.push(0);

        // Seat 2 (Opp): owes 1 Debt Chip to Seat 1
        let o2 = take_card(&mut pool, &s, CardKind::Money(1));
        s.players[2].hand.push(o2);
        s.players[2].debt_chips_available = 2;
        s.players[2].debt_owed_to.push(1);

        let top_disc = take_card(&mut pool, &s, CardKind::Yoink);
        s.discard_pile.push(top_disc);
        s.draw_pile = pool;
        s.turn_number = 4;
        s.plays_left = 2;
        s.active_player = 0;
        s.decision = PendingDecision::MainTurn;
        s.verify_invariants().unwrap();

        let legal = s.legal_actions();
        let labels = vec![
            "You (Seat 0)".to_string(),
            "Seat 1 [apex_rl]".to_string(),
            "Seat 2 [apex_rl]".to_string(),
        ];
        let rendered = render_table(&s, &labels, &legal, &[]);

        assert!(rendered.contains("Turn 4"));
        assert!(rendered.contains("Plays Left: 2"));
        assert!(rendered.contains("Deck:"));
        assert!(rendered.contains("Discard: 1 (Top: Yoink!)"));
        assert!(rendered.contains("[COMPLETE]"));
        assert!(rendered.contains("[SHACK]"));
        assert!(rendered.contains("Bank: $10M"));
        assert!(rendered.contains("Hand: 1 cards"));
        assert!(rendered.contains("held=1 (from Seat 1)"));
        assert!(rendered.contains("owed=1 (to You)"));
        assert!(rendered.contains("Your Bank ($5M): $5M Cash ($5M)"));
        assert!(rendered.contains("[1] $2M Cash"));
        assert!(rendered.contains("[2] Pass Go Go Go"));
        assert!(rendered.contains("[a] ask Apex Coach"));
        assert!(rendered.contains("[q] quit"));

        // 2. Classic 2P check: verify H and HT building tags render cleanly.
        let mut classic = GameState::new(Ruleset::Classic, 2, 7);
        let mut cpool: Vec<u16> = (0..classic.catalog.len() as u16).collect();
        for p in &mut classic.players {
            p.hand.clear();
            p.bank.clear();
            for c in 0..10 {
                p.sets[c].clear();
                p.buildings[c].clear();
            }
        }
        classic.discard_pile.clear();
        let cb1 = take_card(&mut cpool, &classic, CardKind::Property(Color::DarkBlue));
        let cb2 = take_card(&mut cpool, &classic, CardKind::Property(Color::DarkBlue));
        let house = take_card(&mut cpool, &classic, CardKind::House);
        let hotel = take_card(&mut cpool, &classic, CardKind::Hotel);
        classic.players[1].sets[Color::DarkBlue.idx()].extend([cb1, cb2]);
        classic.players[1].buildings[Color::DarkBlue.idx()].extend([house, hotel]);
        classic.draw_pile = cpool;
        classic.verify_invariants().unwrap();

        let crendered = render_table(
            &classic,
            &["You (Seat 0)".into(), "Seat 1 [greedy]".into()],
            &classic.legal_actions(),
            &[],
        );
        assert!(crendered.contains("[COMPLETE] [H+HT]"));
    }

    #[test]
    fn test_scripted_turn_input_coach_and_quit() {
        let mut cfg = PlayConfig::new(Ruleset::NoMercy, 2, "greedy");
        cfg.seed = 12_345;
        cfg.checkpoints_dir = Some(PathBuf::from("__nonexistent_cli_test_dir__"));
        cfg.coach_simulations = 4;
        cfg.bot_simulations = 4;

        // Script: invalid token -> ask Apex Coach ('a') -> play action #1 -> quit ('q')
        let mut input = Cursor::new(b"not_a_cmd\na\n1\nq\n".to_vec());
        let mut output: Vec<u8> = Vec::new();

        let outcome = run_cli_session(&cfg, &mut input, &mut output).expect("cli session succeeds");
        let text = String::from_utf8(output).expect("valid utf-8 output");

        assert!(outcome.quit_by_user);
        assert_eq!(outcome.human_moves, 1);
        assert_eq!(outcome.coach_queries, 1);
        assert!(text.contains("Invalid input"));
        assert!(text.contains("APEX COACH"));
        assert!(text.contains("Top-3 Recommended Moves:"));
        assert!(text.contains("Bayesian Threat Probabilities"));
        assert!(text.contains("P(JSN)="));
        assert!(text.contains("-> You:"));
        assert!(text.contains("Goodbye."));
    }
}
