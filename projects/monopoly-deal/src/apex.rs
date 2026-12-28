//! `ApexBot`: turn planner plus information-set MCTS over an evaluator that adapts to the ruleset
//! and player count, with optional MLP and linear policy priors.
//!
//! The planner is a fork of the private one in `search_pro`, because every value function here
//! depends on an `ApexProfile`. Hidden cards never reach a decision: planning runs on
//! `blind_state`, rollouts on worlds sampled from public counts, and policies on `redacted`.

use crate::bots::{Bot, MlpPolicyBot};
use crate::cards::{CardCategory, CardDef, CardKind, Color, Ruleset, NUM_COLORS};
use crate::features::{encode_action, encode_obs, ACT_DIM, OBS_DIM};
use crate::linear_policy::{LinearPolicyBot, NUM_GATES};
use crate::rng::Rng;
use crate::search_pro::{after_counter, public_memory_sampling_multiplier, Belief, GrandmasterBot};
use crate::suphx_net::{from_logit, SuphxNet};
use crate::state::{Action, GameState, PendingDecision, PendingEffect, PlayerState, Telemetry, MAX_PLAYERS};
use std::cell::{LazyCell, OnceCell};
use std::collections::HashMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

const SCALE: f64 = 110.0;
const WIN_POINTS: f64 = 1000.0;
const SECOND_SET_BONUS: f64 = 18.0;
const FRESH_TURN_POINTS: f64 = 16.0;
const LETHAL_THRESHOLD: f64 = 0.55;
/// Odds or utility that count as a finished game. Only such a line may start by moving a wild back.
pub(crate) const CERTAIN_WIN: f64 = 0.9999;
const MIN_PAIRED_SAMPLES: usize = 6;
/// Payments compared on the whole position by `hand_aware_payment`.
const PAY_PLANS: usize = 8;
const UNKNOWN_KIND: CardKind = CardKind::Money(0);

/// `ApexProfile::fixes` bits for the playout repairs, one per group measured on its own.
pub(crate) const FIX_GO_AGAIN: u32 = 1 << 15;
pub(crate) const FIX_LAST_BLOCK: u32 = 1 << 16;
pub(crate) const FIX_FALSE_WINS: u32 = 1 << 17;
pub(crate) const FIX_PLAN_CARDS: u32 = 1 << 18;

type JsnDist = [f64; 4];
type JsnBeliefs = [JsnDist; MAX_PLAYERS];

// ---------------------------------------------------------------------------
// Ruleset and player-count profile
// ---------------------------------------------------------------------------

/// Concave bank utility: `(limit, slope)` segments in $M, then a flat tail.
#[derive(Clone, Debug, PartialEq)]
pub struct BankCurve {
    pub knots: [(f64, f64); 3],
    pub tail: f64,
}

impl BankCurve {
    pub fn points(&self, value: u32) -> f64 {
        let v = value as f64;
        let mut total = 0.0;
        let mut from = 0.0;
        for (limit, slope) in self.knots {
            total += (v.min(limit) - from).max(0.0) * slope;
            from = limit;
        }
        total + (v - from).max(0.0) * self.tail
    }
}

/// Number of continuous evaluator weights encoded by `ApexProfile::to_vec`.
pub const APEX_PROFILE_DIM: usize = 22 + HOLD_GROUPS;

/// Card groups whose end-of-turn hold value is scaled separately. See `hold_group`.
pub const HOLD_GROUPS: usize = 9;

/// Names of `ApexProfile::to_vec` entries, in order.
pub const APEX_PROFILE_FIELD_NAMES: [&str; APEX_PROFILE_DIM] = [
    "bank_limit_0",
    "bank_slope_0",
    "bank_limit_1",
    "bank_slope_1",
    "bank_limit_2",
    "bank_slope_2",
    "bank_tail",
    "jsn_hold",
    "jsn_reserve",
    "debt_held",
    "debt_held_leader",
    "debt_owed",
    "second_set_exposure",
    "duo_bonus",
    "leader_focus",
    "second_set_bonus",
    "burst_bonus",
    "opp_table_weight",
    "opp_two_sets_alarm",
    "hand_value_scale",
    "hold_money",
    "hold_property",
    "hold_deal_breaker",
    "hold_steal",
    "hold_draw",
    "hold_color_rent",
    "hold_wild_rent",
    "hold_charge",
    "hold_booster",
    "empty_hand_bonus",
    "near_empty",
];

/// Name, neutral value and allowed range of each `ApexProfile::situational` weight, in order.
/// They stay out of `to_vec`, so the tuner's parameter vector keeps its layout.
const SITUATIONAL: [(&str, f64, f64, f64); 11] = [
    ("behind_empty_bonus", 0.0, -40.0, 80.0),
    ("behind_opp_mult", 1.0, 0.1, 4.0),
    ("behind_bank_scale", 1.0, 0.0, 3.0),
    ("behind_exposure_scale", 1.0, 0.0, 3.0),
    ("behind_jsn_delta", 0.0, -15.0, 20.0),
    ("behind_hand_scale", 1.0, 0.1, 3.0),
    ("ahead_jsn_hold", 0.0, -10.0, 25.0),
    ("ahead_bank_scale", 1.0, 0.0, 3.0),
    ("ahead_exposure_scale", 1.0, 0.0, 3.0),
    ("early_prop_scale", 1.0, 0.1, 3.0),
    ("early_bank_scale", 1.0, 0.0, 3.0),
];

/// `hold_group` of property cards.
const HOLD_PROPERTY: usize = 1;

fn hold_group(kind: CardKind) -> Option<usize> {
    Some(match kind {
        CardKind::Money(0) | CardKind::JustSayNo => return None,
        CardKind::Money(_) => 0,
        CardKind::Property(_) | CardKind::DualWild(_, _) | CardKind::RainbowWild => HOLD_PROPERTY,
        CardKind::DealBreaker => 2,
        CardKind::SlyDeal
        | CardKind::ForcedDeal
        | CardKind::SuperSlyDeal
        | CardKind::MarketCrash
        | CardKind::Repossession
        | CardKind::ToughLuck => 3,
        CardKind::PassGo | CardKind::PassGoGoGo | CardKind::GoAgain => 4,
        CardKind::DualRent(_, _) | CardKind::DualDoubleRent(_, _) => 5,
        CardKind::WildRent | CardKind::WildDoubleRent => 6,
        CardKind::DebtCollector
        | CardKind::ItsMyBirthday
        | CardKind::Yoink
        | CardKind::ForcedDebt
        | CardKind::Heist
        | CardKind::UnfairTrade
        | CardKind::TaxCollector => 7,
        CardKind::DoubleTheRent | CardKind::House | CardKind::Hotel | CardKind::Shack => 8,
    })
}

/// Where a player stands in the race, from completed sets on the table and the turn count alone.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Phase {
    /// An opponent has two full sets and this player has fewer.
    pub behind: bool,
    /// This player has two full sets and no opponent does.
    pub ahead: bool,
    /// The first two rounds.
    pub opening: bool,
}

impl Phase {
    fn new(s: &GameState, complete: u8, rival_complete: u8) -> Self {
        Self {
            behind: rival_complete >= 2 && complete < 2,
            ahead: complete >= 2 && rival_complete < 2,
            opening: s.turn_number <= 2 * s.num_players as u32,
        }
    }

    pub(crate) fn of(s: &GameState, q: usize) -> Self {
        let sets = |p: usize| s.players[p].complete_sets_count(&s.catalog);
        let rival = (0..s.num_players).filter(|&o| o != q).map(sets).max().unwrap_or(0);
        Self::new(s, sets(q), rival)
    }
}

/// Table-dependent evaluation weights, in evaluator points unless noted.
#[derive(Clone, Debug, PartialEq)]
pub struct ApexProfile {
    pub bank: BankCurve,
    /// Value of holding a Just Say No.
    pub jsn_hold: f64,
    /// Extra swing required to spend a Just Say No on anything but a table-wiping effect.
    pub jsn_reserve: f64,
    pub debt_held: f64,
    pub debt_held_leader: f64,
    pub debt_owed: f64,
    /// Multiplier on the expected loss from exposing a second complete set.
    pub second_set_exposure: f64,
    /// Extra worth of a finished two-card set, before the per-color factor.
    pub duo_bonus: f64,
    /// Share of the opponent penalty charged to the single most threatening opponent.
    pub leader_focus: f64,
    /// Bonus points for reaching two complete sets.
    pub second_set_bonus: f64,
    /// Bonus points when hand properties can burst-finish the third set in one future turn.
    pub burst_bonus: f64,
    /// Weight on opponent table progress in the relative evaluation.
    pub opp_table_weight: f64,
    /// Extra threat charged when an opponent already holds two complete sets.
    pub opp_two_sets_alarm: f64,
    /// Multiplier on end-of-turn hand utility versus table progress.
    pub hand_value_scale: f64,
    /// Multipliers on the value of ending a turn with each `hold_group` of cards in hand.
    pub hold: [f64; HOLD_GROUPS],
    /// Points for ending a turn with no cards, which draws five next turn instead of two.
    pub empty_hand_bonus: f64,
    /// Share of `empty_hand_bonus` kept for each card still in hand, since a small hand can be
    /// emptied next turn.
    pub near_empty: f64,
    /// Added to `empty_hand_bonus` while behind. See `Phase` for when each of these applies.
    pub behind_empty_bonus: f64,
    /// Multiplier on every opponent's threat while behind.
    pub behind_opp_mult: f64,
    /// Multiplier on the worth of one's own bank while behind.
    pub behind_bank_scale: f64,
    /// Multiplier on the expected loss of one's own set to a steal while behind.
    pub behind_exposure_scale: f64,
    /// Added to `jsn_reserve` while behind.
    pub behind_jsn_delta: f64,
    /// Multiplier on `hand_value_scale` while behind.
    pub behind_hand_scale: f64,
    /// Added to `jsn_hold` while ahead.
    pub ahead_jsn_hold: f64,
    /// Multiplier on the worth of one's own bank while ahead.
    pub ahead_bank_scale: f64,
    /// Multiplier on `second_set_exposure` while ahead.
    pub ahead_exposure_scale: f64,
    /// Multiplier on the hold value of properties in the opening.
    pub early_prop_scale: f64,
    /// Multiplier on the worth of one's own bank in the opening.
    pub early_bank_scale: f64,
    /// Experiment switches, one bit per change under test.
    pub fixes: u32,
    pub bank_shield: f64,
    pub feed_penalty: f64,
    pub turn_urgency: f64,
    pub rollout_turns: u32,
    /// Utility gain, beyond noise, needed to override the planner.
    pub override_margin: f64,
    /// Standard errors subtracted from the paired gain before that comparison.
    pub override_z: f64,
    /// Whether quiet turns skip rollouts and trust the planner outright.
    pub trust_planner: bool,
}

impl ApexProfile {
    /// Weights that beat the untuned ones on held-out deals under the current rules. Classic 3P+
    /// keeps cards for one big turn. The other profiles play their hands out, holding steals at
    /// larger No Mercy tables.
    pub fn for_table(ruleset: Ruleset, num_players: usize) -> Self {
        let untuned = Self::untuned(ruleset, num_players);
        let curve = |a, b, c, tail| BankCurve { knots: [a, b, c], tail };
        // Order of `hold`: see `hold_group`.
        match (ruleset, num_players) {
            (Ruleset::Classic, 2) => Self {
                jsn_hold: 12.0,
                empty_hand_bonus: 8.0,
                near_empty: 0.5,
                hold: [0.65, 1.4, 1.0, 1.0, 1.0, 0.65, 1.0, 1.0, 1.0],
                fixes: 4096,
                ..untuned
            },
            (Ruleset::Classic, 3) => Self {
                second_set_exposure: 1.5,
                hand_value_scale: 1.5,
                empty_hand_bonus: 8.0,
                hold: [1.0, 1.5, 1.0, 1.5, 1.5, 1.5, 1.0, 1.0, 1.0],
                fixes: 4608,
                behind_opp_mult: 1.5,
                behind_jsn_delta: -5.0,
                behind_hand_scale: 0.66667,
                ..untuned
            },
            (Ruleset::Classic, _) => Self {
                second_set_bonus: 11.7,
                opp_table_weight: 0.5525,
                hand_value_scale: 1.5,
                empty_hand_bonus: 32.0,
                hold: [1.0, 1.5, 1.0, 1.5, 1.0, 1.5, 1.0, 1.0, 0.65],
                fixes: 514,
                bank_shield: 1.0,
                ..untuned
            },
            (Ruleset::NoMercy, 2) => Self {
                bank: curve((3.0, 1.7), (6.0, 1.1), (13.5, 0.675), 0.075),
                debt_held_leader: 8.0,
                hand_value_scale: 1.25,
                empty_hand_bonus: 20.0,
                near_empty: 0.65,
                hold: [1.0, 1.25, 1.0, 1.5, 1.5, 1.5, 1.0, 1.0, 1.0],
                fixes: 256,
                behind_jsn_delta: -5.0,
                ..untuned
            },
            (Ruleset::NoMercy, 3) => Self {
                second_set_exposure: 1.5,
                hand_value_scale: 1.5,
                empty_hand_bonus: 40.0,
                near_empty: 0.7,
                hold: [1.0, 1.5, 1.0, 2.25, 1.5, 1.5, 1.0, 1.0, 1.0],
                fixes: 512,
                ..untuned
            },
            (Ruleset::NoMercy, _) => Self {
                jsn_reserve: 6.0,
                second_set_exposure: 2.025,
                opp_table_weight: 0.5525,
                hand_value_scale: 1.5,
                empty_hand_bonus: 8.0,
                hold: [0.65, 0.66667, 1.0, 2.25, 1.0, 1.0, 1.5, 1.0, 1.0],
                ..untuned
            },
        }
    }

    /// Hand-set weights from before the hill climb, kept as the reference opponent for tuning.
    pub fn untuned(ruleset: Ruleset, num_players: usize) -> Self {
        let curve = |a, b, c, tail| BankCurve { knots: [a, b, c], tail };
        let base = Self {
            bank: curve((4.0, 1.7), (14.0, 1.2), (26.0, 0.55), 0.15),
            jsn_hold: 8.0,
            jsn_reserve: 0.0,
            debt_held: 0.0,
            debt_held_leader: 0.0,
            debt_owed: 0.0,
            second_set_exposure: 1.0,
            duo_bonus: 4.0,
            leader_focus: 0.72,
            second_set_bonus: SECOND_SET_BONUS,
            burst_bonus: 20.0,
            opp_table_weight: 0.85,
            opp_two_sets_alarm: 14.0,
            hand_value_scale: 1.0,
            hold: [1.0; HOLD_GROUPS],
            empty_hand_bonus: 0.0,
            near_empty: 0.0,
            behind_empty_bonus: 0.0,
            behind_opp_mult: 1.0,
            behind_bank_scale: 1.0,
            behind_exposure_scale: 1.0,
            behind_jsn_delta: 0.0,
            behind_hand_scale: 1.0,
            ahead_jsn_hold: 0.0,
            ahead_bank_scale: 1.0,
            ahead_exposure_scale: 1.0,
            early_prop_scale: 1.0,
            early_bank_scale: 1.0,
            fixes: 0,
            bank_shield: 0.0,
            feed_penalty: 0.0,
            turn_urgency: 0.0,
            rollout_turns: 3,
            override_margin: 0.03,
            override_z: 1.5,
            trust_planner: true,
        };
        match (ruleset, num_players) {
            (Ruleset::Classic, 2) => base,
            (Ruleset::Classic, _) => Self {
                bank: curve((4.0, 1.7), (16.0, 1.2), (26.0, 0.5), 0.15),
                jsn_hold: 9.5,
                jsn_reserve: 2.0,
                leader_focus: 0.76,
                rollout_turns: 4,
                override_margin: 0.015,
                override_z: 0.8,
                trust_planner: false,
                ..base
            },
            (Ruleset::NoMercy, 2) => Self {
                bank: curve((3.0, 1.7), (6.0, 1.1), (9.0, 0.45), 0.05),
                jsn_hold: 11.0,
                jsn_reserve: 5.0,
                debt_held: 13.0,
                debt_held_leader: 13.0,
                debt_owed: 13.0,
                rollout_turns: 4,
                override_margin: 0.012,
                override_z: 0.5,
                trust_planner: false,
                ..base
            },
            (Ruleset::NoMercy, 3) => Self {
                bank: curve((4.0, 1.7), (11.0, 1.15), (14.0, 0.4), 0.1),
                jsn_hold: 12.5,
                jsn_reserve: 8.0,
                debt_held: 7.0,
                debt_held_leader: 11.0,
                debt_owed: 13.5,
                second_set_exposure: 1.25,
                leader_focus: 0.76,
                rollout_turns: 4,
                override_margin: 0.012,
                override_z: 0.6,
                trust_planner: false,
                ..base
            },
            (Ruleset::NoMercy, _) => Self {
                bank: curve((4.0, 1.7), (14.0, 1.25), (18.0, 0.6), 0.1),
                jsn_hold: 14.0,
                jsn_reserve: 12.0,
                debt_held: 5.0,
                debt_held_leader: 11.0,
                debt_owed: 14.0,
                second_set_exposure: 1.35,
                leader_focus: 0.76,
                rollout_turns: 4,
                override_margin: 0.012,
                override_z: 0.6,
                trust_planner: false,
                ..base
            },
        }
    }

    /// Serializes the continuous evaluator weights in `APEX_PROFILE_FIELD_NAMES` order.
    pub fn to_vec(&self) -> Vec<f64> {
        let mut v = vec![
            self.bank.knots[0].0,
            self.bank.knots[0].1,
            self.bank.knots[1].0,
            self.bank.knots[1].1,
            self.bank.knots[2].0,
            self.bank.knots[2].1,
            self.bank.tail,
            self.jsn_hold,
            self.jsn_reserve,
            self.debt_held,
            self.debt_held_leader,
            self.debt_owed,
            self.second_set_exposure,
            self.duo_bonus,
            self.leader_focus,
            self.second_set_bonus,
            self.burst_bonus,
            self.opp_table_weight,
            self.opp_two_sets_alarm,
            self.hand_value_scale,
        ];
        v.extend(self.hold);
        v.extend([self.empty_hand_bonus, self.near_empty]);
        v
    }

    /// Reconstructs an `ApexProfile` from continuous weights, keeping search settings from `self`.
    pub fn with_vec(&self, v: &[f64]) -> Self {
        let get = |i: usize, fallback: f64| {
            v.get(i).copied().filter(|x| x.is_finite()).unwrap_or(fallback)
        };
        let k0_lim = get(0, self.bank.knots[0].0).clamp(1.0, 12.0);
        let k0_slope = get(1, self.bank.knots[0].1).clamp(0.1, 4.5);
        let k1_lim = get(2, self.bank.knots[1].0).clamp(k0_lim + 1.0, 28.0);
        let k1_slope = get(3, self.bank.knots[1].1).clamp(0.05, k0_slope);
        let k2_lim = get(4, self.bank.knots[2].0).clamp(k1_lim + 1.0, 42.0);
        let k2_slope = get(5, self.bank.knots[2].1).clamp(0.02, k1_slope);
        let tail = get(6, self.bank.tail).clamp(0.0, k2_slope);
        Self {
            bank: BankCurve {
                knots: [(k0_lim, k0_slope), (k1_lim, k1_slope), (k2_lim, k2_slope)],
                tail,
            },
            jsn_hold: get(7, self.jsn_hold).clamp(2.0, 30.0),
            jsn_reserve: get(8, self.jsn_reserve).clamp(0.0, 28.0),
            debt_held: get(9, self.debt_held).clamp(0.0, 30.0),
            debt_held_leader: get(10, self.debt_held_leader).clamp(0.0, 32.0),
            debt_owed: get(11, self.debt_owed).clamp(0.0, 32.0),
            second_set_exposure: get(12, self.second_set_exposure).clamp(0.2, 3.0),
            duo_bonus: get(13, self.duo_bonus).clamp(-2.0, 16.0),
            leader_focus: get(14, self.leader_focus).clamp(0.0, 1.0),
            second_set_bonus: get(15, self.second_set_bonus).clamp(4.0, 40.0),
            burst_bonus: get(16, self.burst_bonus).clamp(0.0, 45.0),
            opp_table_weight: get(17, self.opp_table_weight).clamp(0.3, 1.6),
            opp_two_sets_alarm: get(18, self.opp_two_sets_alarm).clamp(0.0, 40.0),
            hand_value_scale: get(19, self.hand_value_scale).clamp(0.4, 1.8),
            hold: std::array::from_fn(|i| get(20 + i, self.hold[i]).clamp(0.0, 4.0)),
            empty_hand_bonus: get(20 + HOLD_GROUPS, self.empty_hand_bonus).clamp(0.0, 40.0),
            near_empty: get(21 + HOLD_GROUPS, self.near_empty).clamp(0.0, 0.95),
            behind_empty_bonus: self.behind_empty_bonus,
            behind_opp_mult: self.behind_opp_mult,
            behind_bank_scale: self.behind_bank_scale,
            behind_exposure_scale: self.behind_exposure_scale,
            behind_jsn_delta: self.behind_jsn_delta,
            behind_hand_scale: self.behind_hand_scale,
            ahead_jsn_hold: self.ahead_jsn_hold,
            ahead_bank_scale: self.ahead_bank_scale,
            ahead_exposure_scale: self.ahead_exposure_scale,
            early_prop_scale: self.early_prop_scale,
            early_bank_scale: self.early_bank_scale,
            fixes: self.fixes,
            bank_shield: self.bank_shield,
            feed_penalty: self.feed_penalty,
            turn_urgency: self.turn_urgency,
            rollout_turns: self.rollout_turns,
            override_margin: self.override_margin,
            override_z: self.override_z,
            trust_planner: self.trust_planner,
        }
    }

    /// Reconstructs an `ApexProfile` from a parameter vector using Classic 2P search defaults.
    pub fn from_vec(v: &[f64]) -> Self {
        Self::for_table(Ruleset::Classic, 2).with_vec(v)
    }

    /// The phase weights, in `SITUATIONAL` order.
    fn situational(&mut self) -> [&mut f64; SITUATIONAL.len()] {
        [
            &mut self.behind_empty_bonus,
            &mut self.behind_opp_mult,
            &mut self.behind_bank_scale,
            &mut self.behind_exposure_scale,
            &mut self.behind_jsn_delta,
            &mut self.behind_hand_scale,
            &mut self.ahead_jsn_hold,
            &mut self.ahead_bank_scale,
            &mut self.ahead_exposure_scale,
            &mut self.early_prop_scale,
            &mut self.early_bank_scale,
        ]
    }

    /// Renders all profile fields (weights + search parameters) as JSON key-value lines.
    pub fn to_json_fields(&self) -> String {
        let round = |x: f64| (x * 1e5).round() / 1e5;
        let mut lines: Vec<String> = APEX_PROFILE_FIELD_NAMES
            .iter()
            .zip(self.to_vec())
            .map(|(name, val)| format!("  \"{name}\": {}", round(val)))
            .collect();
        lines.push(format!("  \"fixes\": {}", self.fixes));
        lines.push(format!("  \"bank_shield\": {}", round(self.bank_shield)));
        lines.push(format!("  \"feed_penalty\": {}", round(self.feed_penalty)));
        lines.push(format!("  \"turn_urgency\": {}", round(self.turn_urgency)));
        let mut copy = self.clone();
        for (&(name, ..), value) in SITUATIONAL.iter().zip(copy.situational()) {
            lines.push(format!("  \"{name}\": {}", round(*value)));
        }
        lines.push(format!("  \"rollout_turns\": {}", self.rollout_turns));
        lines.push(format!("  \"override_margin\": {}", round(self.override_margin)));
        lines.push(format!("  \"override_z\": {}", round(self.override_z)));
        lines.push(format!("  \"trust_planner\": {}", self.trust_planner));
        lines.join(",\n")
    }

    /// Saves the profile as a JSON object (atomically via a sibling temp file).
    pub fn save_json(&self, path: &Path) -> io::Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let text = format!("{{\n{}\n}}\n", self.to_json_fields());
        let mut tmp = path.as_os_str().to_owned();
        tmp.push(".tmp");
        let tmp = PathBuf::from(tmp);
        std::fs::write(&tmp, text.as_bytes())?;
        std::fs::rename(&tmp, path)
    }

    /// Loads an `ApexProfile` from JSON (flat object, or a wrapper containing `"best"`/`"profile"`).
    pub fn load_json(path: &Path) -> io::Result<Self> {
        let text = std::fs::read_to_string(path)?;
        let body = extract_json_object(&text, "best")
            .or_else(|| extract_json_object(&text, "profile"))
            .unwrap_or(&text);
        let fields = parse_flat_json_fields(body)?;
        let get_f64 = |key: &str| -> Option<f64> {
            fields.get(key).and_then(|v| v.parse::<f64>().ok())
        };
        let req_f64 = |key: &str| -> io::Result<f64> {
            get_f64(key).ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("missing or invalid ApexProfile field {key:?} in {}", path.display()),
                )
            })
        };
        let mut vals = Vec::with_capacity(APEX_PROFILE_DIM);
        for (i, &name) in APEX_PROFILE_FIELD_NAMES.iter().enumerate() {
            let v = if i < 15 {
                req_f64(name)?
            } else {
                get_f64(name).unwrap_or(match i {
                    15 => SECOND_SET_BONUS,
                    16 => 20.0,
                    17 => 0.85,
                    18 => 14.0,
                    i if i >= 20 + HOLD_GROUPS => 0.0,
                    _ => 1.0,
                })
            };
            vals.push(v);
        }
        let mut profile = Self::from_vec(&vals);
        profile.fixes = get_f64("fixes").unwrap_or(0.0) as u32;
        profile.bank_shield = get_f64("bank_shield").unwrap_or(0.0);
        profile.feed_penalty = get_f64("feed_penalty").unwrap_or(0.0);
        profile.turn_urgency = get_f64("turn_urgency").unwrap_or(0.0);
        for ((name, neutral, low, high), slot) in SITUATIONAL.into_iter().zip(profile.situational()) {
            *slot = get_f64(name).filter(|x| x.is_finite()).unwrap_or(neutral).clamp(low, high);
        }
        if let Some(v) = fields.get("rollout_turns").and_then(|s| s.parse::<u32>().ok()) {
            profile.rollout_turns = v.clamp(1, 10);
        }
        if let Some(v) = get_f64("override_margin") {
            profile.override_margin = v.clamp(0.0, 0.25);
        }
        if let Some(v) = get_f64("override_z") {
            profile.override_z = v.clamp(0.0, 4.0);
        }
        if let Some(v) = fields.get("trust_planner").and_then(|s| s.parse::<bool>().ok()) {
            profile.trust_planner = v;
        }
        Ok(profile)
    }

    /// Set progress in points. The two-card colors win far more often than their size suggests.
    fn progress(&self, color: Color, count: usize) -> f64 {
        let size = color.set_size();
        let n = count.min(size);
        let base = match size {
            2 => [0.0, 9.0, 34.0][n],
            3 => [0.0, 4.5, 12.5, 34.0][n],
            _ => [0.0, 3.0, 7.5, 13.5, 34.0][n],
        };
        let duo = match color {
            Color::DarkBlue => 1.0,
            Color::Utility => 0.85,
            Color::Brown => 0.7,
            _ => 0.0,
        };
        base + self.duo_bonus * duo * n as f64 / size as f64
    }

    fn fix(&self, bit: u32) -> bool {
        self.fixes & bit != 0
    }

    /// Multiplier on what Tough Luck strips from `target`. Emptying a trailing player's hand helps
    /// the other rivals, while a two-set leader loses the shields and bombs that finish the game.
    fn strip_weight(&self, s: &GameState, target: usize, leads: bool, category: CardCategory) -> f64 {
        if !self.fix(8192) {
            return 1.0;
        }
        let two_sets = s.players[target].complete_sets_count(&s.catalog) >= 2;
        if !leads && !two_sets {
            return 0.6;
        }
        let disarms = s.num_players > 2 && two_sets && category == CardCategory::Action;
        1.6 * if disarms { 1.2 } else { 1.0 }
    }

    fn empty_bonus(&self, cards: usize, phase: Phase) -> f64 {
        let full = if phase.behind {
            (self.empty_hand_bonus + self.behind_empty_bonus).max(0.0)
        } else {
            self.empty_hand_bonus
        };
        full * self.near_empty.powi(cards as i32)
    }

    /// `jsn_reserve` for a player in `phase`. Below zero means spending the card at a small loss.
    fn reserve(&self, phase: Phase) -> f64 {
        self.jsn_reserve + if phase.behind { self.behind_jsn_delta } else { 0.0 }
    }

    fn jsn_threshold(&self, bomb: bool, phase: Phase) -> f64 {
        10.0 + if bomb { 0.0 } else { self.reserve(phase) }
    }

    /// Multiplier on the worth of a player's own bank.
    fn bank_scale(&self, phase: Phase) -> f64 {
        let mut scale = 1.0;
        if phase.behind {
            scale *= self.behind_bank_scale;
        }
        if phase.ahead {
            scale *= self.ahead_bank_scale;
        }
        if phase.opening {
            scale *= self.early_bank_scale;
        }
        scale
    }

    fn hand_scale(&self, phase: Phase) -> f64 {
        self.hand_value_scale * if phase.behind { self.behind_hand_scale } else { 1.0 }
    }

    fn debt_value(&self, debtor_leads: bool) -> f64 {
        if debtor_leads {
            self.debt_held_leader
        } else {
            self.debt_held
        }
    }
}

fn building_points(ruleset: Ruleset) -> f64 {
    match ruleset {
        Ruleset::Classic => 5.0,
        Ruleset::NoMercy => 7.0,
    }
}

/// Extracts the `{ ... }` slice for a named JSON object key if present.
fn extract_json_object<'a>(text: &'a str, key: &str) -> Option<&'a str> {
    let needle = format!("\"{key}\"");
    let mut rest = text;
    while let Some(pos) = rest.find(&needle) {
        let after = rest[pos + needle.len()..].trim_start();
        if let Some(after_colon) = after.strip_prefix(':') {
            let trimmed = after_colon.trim_start();
            if trimmed.starts_with('{') {
                let mut depth = 0usize;
                let mut in_str = false;
                let mut esc = false;
                for (i, ch) in trimmed.char_indices() {
                    if in_str {
                        if esc {
                            esc = false;
                        } else if ch == '\\' {
                            esc = true;
                        } else if ch == '"' {
                            in_str = false;
                        }
                        continue;
                    }
                    match ch {
                        '"' => in_str = true,
                        '{' => depth += 1,
                        '}' => {
                            depth -= 1;
                            if depth == 0 {
                                return Some(&trimmed[..=i]);
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        rest = &rest[pos + needle.len()..];
    }
    None
}

/// Parses scalar top-level `"key": value` pairs from a JSON object, skipping nested objects/arrays.
fn parse_flat_json_fields(text: &str) -> io::Result<HashMap<String, String>> {
    let start = text
        .find('{')
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "expected JSON object"))?;
    let mut map = HashMap::new();
    let bytes = text.as_bytes();
    let mut i = start + 1;
    let mut depth = 1usize;
    while i < bytes.len() && depth > 0 {
        while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b',') {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] == b'}' {
            break;
        }
        if bytes[i] != b'"' {
            i += 1;
            continue;
        }
        let k_start = i + 1;
        i += 1;
        while i < bytes.len() && bytes[i] != b'"' {
            if bytes[i] == b'\\' {
                i += 1;
            }
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let key = text[k_start..i].to_string();
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b':' {
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        if bytes[i] == b'{' || bytes[i] == b'[' {
            let mut sub = 0usize;
            let mut in_str = false;
            let mut esc = false;
            while i < bytes.len() {
                let c = bytes[i];
                if in_str {
                    if esc {
                        esc = false;
                    } else if c == b'\\' {
                        esc = true;
                    } else if c == b'"' {
                        in_str = false;
                    }
                } else {
                    match c {
                        b'"' => in_str = true,
                        b'{' | b'[' => sub += 1,
                        b'}' | b']' => {
                            sub -= 1;
                            if sub == 0 {
                                i += 1;
                                break;
                            }
                        }
                        _ => {}
                    }
                }
                i += 1;
            }
        } else if bytes[i] == b'"' {
            let v_start = i + 1;
            i += 1;
            while i < bytes.len() && bytes[i] != b'"' {
                if bytes[i] == b'\\' {
                    i += 1;
                }
                i += 1;
            }
            if i < bytes.len() {
                map.insert(key, text[v_start..i].to_string());
                i += 1;
            }
        } else {
            let v_start = i;
            while i < bytes.len() && bytes[i] != b',' && bytes[i] != b'}' {
                i += 1;
            }
            map.insert(key, text[v_start..i].trim().to_string());
            if i < bytes.len() && bytes[i] == b'}' {
                depth -= 1;
            }
        }
    }
    Ok(map)
}

// ---------------------------------------------------------------------------
// Belief
// ---------------------------------------------------------------------------

/// `Belief` plus the profile and the derived quantities the evaluator needs.
struct Read {
    belief: Belief,
    profile: ApexProfile,
    root_turn: u32,
    root_phase: [Phase; MAX_PLAYERS],
    outs: [usize; NUM_COLORS],
    set_theft: [f64; MAX_PLAYERS],
    wild_sweep: [f64; MAX_PLAYERS],
    category_share: [f64; 3],
    category_value: [f64; 3],
    unknown_value: f64,
}

fn at_least(dist: &JsnDist, k: usize) -> f64 {
    dist.iter().skip(k).sum()
}

/// P(at least one of `copies` cards is in a `hand`-card sample from `total`), with each copy
/// `bias` times likelier to be held than an ordinary card.
fn p_any(total: usize, copies: usize, hand: usize, bias: f64) -> f64 {
    let weight = copies as f64 * bias;
    let others = total.saturating_sub(copies);
    let mut none = 1.0;
    for drawn in 0..hand.min(total) {
        let left = others.saturating_sub(drawn) as f64;
        if left + weight <= 0.0 {
            break;
        }
        none *= left / (left + weight);
    }
    1.0 - none
}

impl Read {
    fn new(state: &GameState, me: usize, profile: ApexProfile, use_public_memory: bool) -> Self {
        let belief = Belief::with_memory(state, me, use_public_memory);
        let mut outs = [0usize; NUM_COLORS];
        let mut count = [0usize; 3];
        let mut sum = [0.0f64; 3];
        let view = HandView::new(&profile, state, me, 4.5);
        for &id in &belief.unseen {
            let kind = state.catalog[id as usize].kind;
            for c in Color::ALL {
                outs[c.idx()] += kind.can_sit_on_color(c) as usize;
            }
            let k = kind.category() as usize;
            count[k] += 1;
            sum[k] += view.value(kind);
        }
        let total = belief.unseen.len();
        let threats = belief.threats;
        let steals = threats.deal_breaker
            + threats.super_sly_deal
            + threats.market_crash
            + threats.repossession;
        let next_draw = |ps: &PlayerState| {
            if profile.fix(32) && ps.hand.is_empty() { 5 } else { 2 }
        };
        let horizon = 2 * state.num_players + 2;
        let (steals, sweeps, pool) = if profile.fix(1024) && state.draw_pile.len() < horizon {
            let w = 1.0 - state.draw_pile.len() as f64 / horizon as f64;
            let back = |sweep_only: bool| {
                let n = state
                    .discard_pile
                    .iter()
                    .filter(|&&id| match state.catalog[id as usize].kind {
                        CardKind::SuperSlyDeal => true,
                        CardKind::DealBreaker | CardKind::MarketCrash | CardKind::Repossession => !sweep_only,
                        _ => false,
                    })
                    .count();
                (w * n as f64).round() as usize
            };
            (
                steals + back(false),
                threats.super_sly_deal + back(true),
                total + (w * state.discard_pile.len() as f64) as usize,
            )
        } else {
            (steals, threats.super_sly_deal, total)
        };
        let holds_steal: [f64; MAX_PLAYERS] = std::array::from_fn(|o| {
            state.players.get(o).map_or(0.0, |ps| {
                let has_known = belief.known_hands[o].iter().any(|&id| {
                    matches!(
                        state.catalog[id as usize].kind,
                        CardKind::DealBreaker
                            | CardKind::SuperSlyDeal
                            | CardKind::MarketCrash
                            | CardKind::Repossession
                    )
                });
                if has_known {
                    1.0
                } else {
                    let unknown_slots = ps.hand.len().saturating_sub(belief.known_hands[o].len());
                    p_any(pool, steals, unknown_slots + next_draw(ps), 1.25)
                }
            })
        });
        let holds_sweep: [f64; MAX_PLAYERS] = std::array::from_fn(|o| {
            state.players.get(o).map_or(0.0, |ps| {
                let has_known = belief.known_hands[o]
                    .iter()
                    .any(|&id| state.catalog[id as usize].kind == CardKind::SuperSlyDeal);
                if has_known {
                    1.0
                } else {
                    let unknown_slots = ps.hand.len().saturating_sub(belief.known_hands[o].len());
                    p_any(pool, sweeps, unknown_slots + next_draw(ps), 1.25)
                }
            })
        });
        let any_other = |held: [f64; MAX_PLAYERS]| -> [f64; MAX_PLAYERS] {
            std::array::from_fn(|q| {
                1.0 - (0..state.num_players)
                    .filter(|&o| o != q)
                    .map(|o| 1.0 - held[o])
                    .product::<f64>()
            })
        };
        let set_theft = any_other(holds_steal);
        let wild_sweep = any_other(holds_sweep);
        let root_phase = std::array::from_fn(|q| {
            if q < state.num_players {
                Phase::of(state, q)
            } else {
                Phase { behind: false, ahead: false, opening: false }
            }
        });
        Self {
            root_turn: state.turn_number,
            root_phase,
            outs,
            set_theft,
            wild_sweep,
            category_share: std::array::from_fn(|k| count[k] as f64 / total.max(1) as f64),
            category_value: std::array::from_fn(|k| sum[k] / count[k].max(1) as f64),
            unknown_value: sum.iter().sum::<f64>() / total.max(1) as f64,
            belief,
            profile,
        }
    }

    /// Keeps phase weights fixed across states of the current turn so breaking a leader's set
    /// never loses a behind-mode bonus inside the turn planner; future rollout turns recompute.
    fn phase_for(&self, s: &GameState, q: usize) -> Phase {
        self.fixed_phase(s, q).unwrap_or_else(|| Phase::of(s, q))
    }

    /// The phase kept for the current turn, or `None` once it is over.
    fn fixed_phase(&self, s: &GameState, q: usize) -> Option<Phase> {
        (s.turn_number == self.root_turn).then(|| self.root_phase[q])
    }

    /// Samples a world from public information, pinning publicly-known opponent cards and
    /// weighting unknown slots using retention odds plus negative JSN / ToughLuck evidence.
    fn sample_world(&self, state: &GameState, rng: &mut Rng) -> GameState {
        let me = self.belief.me;
        let mut world = blind_shell(state, me, state.catalog.clone());
        let mut pool = self.belief.unseen.clone();
        let first = rng.gen_range(state.num_players);
        for offset in 0..state.num_players {
            let o = (first + offset) % state.num_players;
            if o == me {
                continue;
            }
            world.players[o].hand.extend_from_slice(&self.belief.known_hands[o]);
            let unknown_slots = state.players[o]
                .hand
                .len()
                .saturating_sub(world.players[o].hand.len());
            let mut weights: Vec<f64> = pool
                .iter()
                .map(|&id| {
                    let kind = state.catalog[id as usize].kind;
                    retention(state, o, kind)
                        * public_memory_sampling_multiplier(
                            state,
                            o,
                            kind,
                            unknown_slots,
                            self.belief.use_public_memory,
                        )
                })
                .collect();
            for _ in 0..unknown_slots.min(pool.len()) {
                let total_w: f64 = weights.iter().sum();
                let pick = if total_w <= 1e-12 {
                    rng.gen_range(pool.len())
                } else {
                    let mut roll = rng.next_f64() * total_w;
                    let mut chosen = pool.len() - 1;
                    for (i, &w) in weights.iter().enumerate() {
                        if roll < w {
                            chosen = i;
                            break;
                        }
                        roll -= w;
                    }
                    chosen
                };
                world.players[o].hand.push(pool.swap_remove(pick));
                weights.swap_remove(pick);
            }
        }
        rng.shuffle(&mut pool);
        world.draw_pile = pool;
        world.discard_pile = state.discard_pile.clone();
        world.rng = Rng::from_seed(rng.next_u64());
        world
    }
}

/// Relative odds that player `o` is still holding `kind` rather than having played it.
fn retention(state: &GameState, o: usize, kind: CardKind) -> f64 {
    let cat = &state.catalog;
    let ps = &state.players[o];
    let rivals = || state.players.iter().enumerate().filter(|&(i, _)| i != o).map(|(_, r)| r);
    match kind {
        CardKind::JustSayNo => 1.7,
        CardKind::DealBreaker => {
            if rivals().any(|r| r.complete_sets_count(cat) > 0) {
                1.0
            } else {
                1.6
            }
        }
        CardKind::SuperSlyDeal | CardKind::MarketCrash | CardKind::Repossession => {
            if rivals().any(|r| r.total_properties() >= 3) {
                1.1
            } else {
                1.45
            }
        }
        CardKind::SlyDeal | CardKind::ForcedDeal => {
            if rivals().any(|r| r.total_properties() > 0) {
                0.95
            } else {
                1.4
            }
        }
        CardKind::House | CardKind::Hotel => {
            if ps.complete_sets_count(cat) > 0 {
                0.8
            } else {
                1.4
            }
        }
        CardKind::DoubleTheRent => 1.3,
        CardKind::DualRent(a, b) | CardKind::DualDoubleRent(a, b) => {
            if ps.sets[a.idx()].is_empty() && ps.sets[b.idx()].is_empty() {
                1.4
            } else {
                0.8
            }
        }
        CardKind::Money(_) => 0.65,
        CardKind::PassGo | CardKind::PassGoGoGo => 0.7,
        CardKind::Property(c) => {
            let count = ps.sets[c.idx()].len();
            if ps.is_complete_set(c, cat) {
                1.2
            } else if count + 1 == c.set_size() && count > 0 {
                0.45
            } else if count > 0 {
                0.55
            } else {
                0.85
            }
        }
        _ => 1.0,
    }
}

/// Public state plus `me`'s hand. Opponent hands and both piles are left empty.
fn blind_shell(state: &GameState, me: usize, catalog: Arc<Vec<CardDef>>) -> GameState {
    let players = state
        .players
        .iter()
        .enumerate()
        .map(|(o, ps)| PlayerState {
            hand: if o == me { ps.hand.clone() } else { Vec::new() },
            bank: ps.bank.clone(),
            sets: ps.sets.clone(),
            buildings: ps.buildings.clone(),
            debt_chips_available: ps.debt_chips_available,
            debt_owed_to: ps.debt_owed_to.clone(),
        })
        .collect();
    GameState {
        ruleset: state.ruleset,
        catalog,
        num_players: state.num_players,
        players,
        draw_pile: Vec::new(),
        discard_pile: Vec::new(),
        active_player: state.active_player,
        plays_left: state.plays_left,
        flips_left: state.flips_left,
        flip_trail: state.flip_trail.clone(),
        debts_due: state.debts_due,
        turn_number: state.turn_number,
        decision: state.decision.clone(),
        continuations: state.continuations.clone(),
        winner: state.winner,
        is_draw: state.is_draw,
        rng: Rng::from_seed(1),
        telemetry: Telemetry::new(),
        public_memory: state.public_memory.clone(),
    }
}

/// Planning state: every hidden card is an UNKNOWN placeholder that nobody can plan with.
fn blind_state(state: &GameState, me: usize) -> GameState {
    let unknown = state.catalog.len() as u16;
    let mut catalog = Vec::with_capacity(state.catalog.len() + 1);
    catalog.extend_from_slice(&state.catalog);
    catalog.push(CardDef {
        id: unknown,
        kind: UNKNOWN_KIND,
        bank_value: 0,
        canonical_bucket: UNKNOWN_KIND.bucket(),
    });
    let mut blind = blind_shell(state, me, Arc::new(catalog));
    for (o, ps) in blind.players.iter_mut().enumerate().filter(|&(o, _)| o != me) {
        ps.hand = vec![unknown; state.players[o].hand.len()];
    }
    blind.draw_pile = vec![unknown; (state.draw_pile.len() + state.discard_pile.len()).min(24)];
    blind
}

/// Encoder input: real catalog and pile sizes, but hidden card ids overwritten. Never stepped.
fn redacted(state: &GameState, me: usize) -> GameState {
    let mut view = blind_shell(state, me, state.catalog.clone());
    for (o, ps) in view.players.iter_mut().enumerate().filter(|&(o, _)| o != me) {
        ps.hand = vec![0; state.players[o].hand.len()];
    }
    view.draw_pile = vec![0; state.draw_pile.len()];
    view.discard_pile = state.discard_pile.clone();
    view
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

fn marginal(p: &ApexProfile, ps: &PlayerState, cat: &[CardDef], color: Color, rainbow: bool, complete: u8) -> f64 {
    let count = ps.sets[color.idx()].len();
    let size = color.set_size();
    if count >= size {
        return 0.8;
    }
    if rainbow && !ps.has_non_rainbow_in(color, cat) {
        return 2.0;
    }
    let mut v = p.progress(color, count + 1) - p.progress(color, count);
    if count + 1 == size {
        v += completion_bonus(p, complete);
    }
    v
}

fn completion_bonus(p: &ApexProfile, complete: u8) -> f64 {
    match complete {
        0 => 0.0,
        1 => p.second_set_bonus,
        _ => WIN_POINTS,
    }
}

fn wild_premium(kind: CardKind) -> f64 {
    match kind {
        CardKind::DualWild(_, _) => 1.5,
        CardKind::RainbowWild => 3.0,
        _ => 0.0,
    }
}

/// Value to `ps` of receiving property `kind`, placed as well as possible.
fn add_value(p: &ApexProfile, ps: &PlayerState, cat: &[CardDef], kind: CardKind) -> f64 {
    if !kind.is_property_like() {
        return 0.0;
    }
    add_value_with(p, ps, cat, kind, ps.complete_sets_count(cat))
}

/// `add_value` for a player known to have `complete` full sets.
fn add_value_with(p: &ApexProfile, ps: &PlayerState, cat: &[CardDef], kind: CardKind, complete: u8) -> f64 {
    let on = |c: Color, rainbow: bool| marginal(p, ps, cat, c, rainbow, complete);
    let best = match kind {
        CardKind::Property(c) => on(c, false).max(0.0),
        CardKind::DualWild(a, b) => on(a, false).max(on(b, false)).max(0.0),
        CardKind::RainbowWild => Color::ALL.iter().map(|&c| on(c, true)).fold(0.0, f64::max),
        _ => return 0.0,
    };
    best + wild_premium(kind)
}

/// Cost to `ps` of losing `id` from the `color` group.
fn remove_value(p: &ApexProfile, ps: &PlayerState, cat: &[CardDef], color: Color, id: u16) -> f64 {
    let premium = wild_premium(cat[id as usize].kind);
    let count = ps.sets[color.idx()].len();
    let size = color.set_size();
    if count == 0 || !ps.has_non_rainbow_in(color, cat) {
        return 2.0 + premium;
    }
    if count > size {
        return 1.0 + premium;
    }
    let mut v = p.progress(color, count) - p.progress(color, count - 1) + premium;
    if count == size {
        v += ps.buildings[color.idx()].len() as f64 * 5.0;
        if ps.complete_sets_count(cat) >= 2 {
            v += p.second_set_bonus;
        }
    }
    v
}

/// The table in front of `ps`, without the rest of the position.
fn table_of(ps: &PlayerState) -> PlayerState {
    PlayerState {
        hand: Vec::new(),
        bank: Vec::new(),
        sets: ps.sets,
        buildings: ps.buildings,
        debt_chips_available: ps.debt_chips_available,
        debt_owed_to: Vec::new(),
    }
}

/// Attacker gain and weighted harm when `color`'s matching cards are swept from every victim.
fn super_sly_swing<'a>(
    p: &ApexProfile,
    attacker: &PlayerState,
    victims: impl Iterator<Item = (&'a PlayerState, f64)>,
    cat: &[CardDef],
    color: Color,
) -> (f64, f64) {
    let mut taken = 0;
    let mut harm = 0.0;
    let mut best_wild = 0.0f64;
    for (victim, weight) in victims {
        for c in Color::ALL {
            let mut broke_set = false;
            for &id in &victim.sets[c.idx()] {
                let kind = cat[id as usize].kind;
                if !kind.can_sit_on_color(color) {
                    continue;
                }
                taken += 1;
                if p.fix(FIX_PLAN_CARDS) && !matches!(kind, CardKind::Property(_)) {
                    best_wild = best_wild.max(add_value(p, attacker, cat, kind));
                }
                if !victim.is_complete_set(c, cat) {
                    harm += weight * remove_value(p, victim, cat, c, id).min(8.0);
                } else if !broke_set {
                    harm += weight * remove_value(p, victim, cat, c, id);
                    broke_set = true;
                }
            }
        }
    }
    let size = color.set_size();
    let before = attacker.sets[color.idx()].len();
    let mut gain = p.progress(color, before + taken) - p.progress(color, before);
    if taken > 0 && before < size && before + taken >= size {
        gain += completion_bonus(p, attacker.complete_sets_count(cat));
    }
    (gain.max(best_wild), harm)
}

struct HandView<'a> {
    profile: &'a ApexProfile,
    ruleset: Ruleset,
    ps: &'a PlayerState,
    cat: &'a [CardDef],
    rents: [u8; NUM_COLORS],
    best_rent: f64,
    complete: u8,
    bank: u32,
    opponents: f64,
    opp_complete: bool,
    opp_bank: u32,
    unknown_value: f64,
    phase: Phase,
}

impl<'a> HandView<'a> {
    fn new(profile: &'a ApexProfile, s: &'a GameState, q: usize, unknown_value: f64) -> Self {
        Self::build(profile, s, q, unknown_value, None)
    }

    fn with_phase(
        profile: &'a ApexProfile,
        s: &'a GameState,
        q: usize,
        unknown_value: f64,
        phase: Phase,
    ) -> Self {
        Self::build(profile, s, q, unknown_value, Some(phase))
    }

    /// Works out the phase `q` is in when it is not given, from the sets it counts anyway.
    fn build(profile: &'a ApexProfile, s: &'a GameState, q: usize, unknown_value: f64, phase: Option<Phase>) -> Self {
        let cat = &s.catalog[..];
        let ps = &s.players[q];
        let rents: [u8; NUM_COLORS] =
            std::array::from_fn(|c| ps.rent_for_color(Color::ALL[c], s.ruleset, cat));
        let complete = ps.complete_sets_count(cat);
        let mut opp_complete = 0u8;
        let mut opp_bank = 0;
        for (_, os) in s.players.iter().enumerate().filter(|&(o, _)| o != q) {
            opp_complete = opp_complete.max(os.complete_sets_count(cat));
            opp_bank = opp_bank.max(os.bank_value(cat));
        }
        Self {
            profile,
            ruleset: s.ruleset,
            ps,
            cat,
            rents,
            best_rent: rents.iter().copied().max().unwrap_or(0) as f64,
            complete,
            bank: ps.bank_value(cat),
            opponents: (s.num_players - 1) as f64,
            opp_complete: opp_complete > 0,
            opp_bank,
            unknown_value,
            phase: phase.unwrap_or_else(|| Phase::new(s, complete, opp_complete)),
        }
    }

    /// Points for still holding `kind` at the end of the turn.
    fn value(&self, kind: CardKind) -> f64 {
        let spread = 1.0 + 0.3 * (self.opponents - 1.0);
        let pair_rent = |a: Color, b: Color| self.rents[a.idx()].max(self.rents[b.idx()]) as f64;
        let scale = hold_group(kind).map_or(1.0, |g| {
            let early = g == HOLD_PROPERTY && self.phase.opening;
            self.profile.hold[g] * if early { self.profile.early_prop_scale } else { 1.0 }
        });
        scale * match kind {
            CardKind::Money(0) => self.unknown_value,
            CardKind::Money(v) => match self.ruleset {
                Ruleset::Classic => 0.3 + 0.35 * v as f64,
                Ruleset::NoMercy => 0.6 + 0.3 * v as f64,
            },
            CardKind::Property(_) | CardKind::DualWild(_, _) | CardKind::RainbowWild => {
                1.0 + 0.5 * add_value_with(self.profile, self.ps, self.cat, kind, self.complete).min(30.0)
            }
            CardKind::JustSayNo => {
                let extra = if self.phase.ahead { self.profile.ahead_jsn_hold } else { 0.0 };
                self.profile.jsn_hold + extra + 3.0 * self.complete as f64
            }
            CardKind::DealBreaker => 12.0 + if self.opp_complete { 5.0 } else { 0.0 },
            CardKind::SuperSlyDeal => 9.0,
            CardKind::MarketCrash | CardKind::Repossession => 8.5,
            CardKind::GoAgain | CardKind::SlyDeal | CardKind::Yoink => 8.0,
            CardKind::ToughLuck => 7.0,
            CardKind::PassGoGoGo => 6.5,
            CardKind::DebtCollector => 6.0,
            CardKind::ForcedDeal => 5.5,
            CardKind::ForcedDebt => (0.45 * self.profile.debt_held_leader).max(2.5),
            CardKind::PassGo | CardKind::Heist | CardKind::Shack => 5.0,
            CardKind::DualRent(a, b) => (1.2 + 0.4 * spread * pair_rent(a, b)).min(9.0),
            CardKind::DualDoubleRent(a, b) => (1.6 + 0.8 * spread * pair_rent(a, b)).min(11.0),
            CardKind::WildRent => (4.0 + 0.45 * self.best_rent).min(9.0),
            CardKind::WildDoubleRent => (4.8 + 0.7 * self.best_rent).min(12.0),
            CardKind::DoubleTheRent => 1.8 + 0.3 * self.best_rent,
            CardKind::UnfairTrade => {
                2.5 + 0.35 * (self.opp_bank as f64 - self.bank as f64).max(0.0)
            }
            CardKind::TaxCollector => (2.5 + 0.3 * self.opp_bank as f64).min(8.0),
            CardKind::ItsMyBirthday => 2.5 + 0.6 * (self.opponents - 1.0),
            CardKind::House => if self.complete > 0 { 3.5 } else { 2.5 },
            CardKind::Hotel => 2.5,
        }
    }

    /// Total hand value after the end-of-turn discard down to seven.
    fn total(&self) -> f64 {
        let mut jsn = 0usize;
        let mut few = [0.0; 24];
        let mut many = Vec::new();
        let values = match self.ps.hand.len() {
            n @ 0..=24 => &mut few[..n],
            n => {
                many.resize(n, 0.0);
                &mut many[..]
            }
        };
        for (slot, &id) in values.iter_mut().zip(&self.ps.hand) {
            let kind = self.cat[id as usize].kind;
            let mut v = self.value(kind);
            if kind == CardKind::JustSayNo {
                v *= [1.0, 0.8, 0.5, 0.35, 0.2][jsn.min(4)];
                jsn += 1;
            }
            *slot = v;
        }
        values.sort_unstable_by(f64::total_cmp);
        values[values.len().saturating_sub(7)..].iter().sum()
    }

    /// Whether hand properties alone can finish the third set within one future turn.
    fn burst_ready(&self) -> bool {
        let needed = 3usize.saturating_sub(self.complete as usize);
        if needed == 0 {
            return true;
        }
        let (mut naturals, mut duals) = ([0usize; NUM_COLORS], [0usize; NUM_COLORS]);
        let (mut wilds, mut rainbows) = (0, 0);
        for &id in &self.ps.hand {
            match self.cat[id as usize].kind {
                CardKind::Property(c) => naturals[c.idx()] += 1,
                CardKind::DualWild(a, b) => {
                    wilds += 1;
                    duals[a.idx()] += 1;
                    duals[b.idx()] += (a != b) as usize;
                }
                CardKind::RainbowWild => {
                    wilds += 1;
                    rainbows += 1;
                }
                _ => {}
            }
        }
        let mut options = [(0, 0); NUM_COLORS];
        let mut found = 0;
        for c in Color::ALL {
            let count = self.ps.sets[c.idx()].len();
            if count >= c.set_size() {
                continue;
            }
            let deficit = c.set_size() - count;
            let (natural, dual) = (naturals[c.idx()], duals[c.idx()]);
            let from_wilds = deficit.saturating_sub(natural);
            let solid = || natural > 0 || dual > 0 || self.ps.has_non_rainbow_in(c, self.cat);
            if deficit <= 3 && from_wilds <= dual + rainbows && (!self.profile.fix(2) || solid()) {
                options[found] = (deficit, from_wilds);
                found += 1;
            }
        }
        if found < needed {
            return false;
        }
        let options = &mut options[..found];
        options.sort_unstable();
        let chosen = &options[..needed];
        chosen.iter().map(|&(d, _)| d).sum::<usize>() <= 3
            && chosen.iter().map(|&(_, w)| w).sum::<usize>() <= wilds
    }
}

fn table_points(p: &ApexProfile, s: &GameState, q: usize, outs: &[usize; NUM_COLORS], bank_scale: f64) -> (f64, u8) {
    let cat = &s.catalog;
    let ps = &s.players[q];
    let mut pts = 0.0;
    let mut complete = 0u8;
    let mut best_rent = 0u8;
    for c in Color::ALL {
        let count = ps.sets[c.idx()].len();
        if count == 0 {
            continue;
        }
        if !ps.has_non_rainbow_in(c, cat) {
            pts += 2.0 * count as f64;
            continue;
        }
        let size = c.set_size();
        let mut v = p.progress(c, count);
        if count >= size {
            complete += 1;
            v += (count - size) as f64 * 0.8;
        } else if count + 1 == size && outs[c.idx()] == 0 {
            v *= 0.65;
        }
        pts += v + ps.buildings[c.idx()].len() as f64 * building_points(s.ruleset);
        best_rent = best_rent.max(ps.rent_for_color(c, s.ruleset, cat));
    }
    if complete >= 2 {
        pts += p.second_set_bonus;
    }
    let bank = bank_scale * p.bank.points(ps.bank_value(cat));
    (pts + best_rent as f64 * 0.7 + bank, complete)
}

pub(crate) fn standing(s: &GameState, o: usize) -> f64 {
    let ps = &s.players[o];
    ps.complete_sets_count(&s.catalog) as f64 * 40.0
        + ps.total_properties() as f64 * 5.0
        + ps.bank_value(&s.catalog) as f64 * 0.6
        + ps.hand.len() as f64
}

/// Strongest player other than `q`.
fn top_rival(s: &GameState, q: usize) -> usize {
    if s.num_players == 2 {
        return 1 - q;
    }
    (0..s.num_players)
        .filter(|&o| o != q)
        .map(|o| (o, standing(s, o)))
        .max_by(|a, b| a.1.total_cmp(&b.1))
        .map_or(q, |(o, _)| o)
}

/// Whether one more card finishes a set `ps` has started on the table.
pub(crate) fn one_card_short(ps: &PlayerState, cat: &[CardDef]) -> bool {
    Color::ALL
        .into_iter()
        .any(|c| ps.sets[c.idx()].len() + 1 == c.set_size() && ps.has_non_rainbow_in(c, cat))
}

/// Share of the two-set alarm added again for `o`, who is urgent when one card from winning and
/// less so for each other player who can still act between `q` and them.
fn leader_urgency(s: &GameState, q: usize, o: usize) -> f64 {
    let between = (o + s.num_players - q - 1) % s.num_players;
    let close = if one_card_short(&s.players[o], &s.catalog) { 1.35 } else { 1.0 };
    close * 0.72f64.powi(between as i32)
}

fn points(s: &GameState, q: usize, read: &Read) -> f64 {
    let p = &read.profile;
    let cat = &s.catalog;
    let ps = &s.players[q];
    let view = HandView::build(p, s, q, read.unknown_value, read.fixed_phase(s, q));
    let phase = view.phase;
    let (mut score, complete) = table_points(p, s, q, &read.outs, p.bank_scale(phase));
    score += p.hand_scale(phase) * view.total();
    score += p.empty_bonus(ps.hand.len(), phase);

    if p.bank_shield > 0.0 {
        let floor = if s.ruleset == Ruleset::NoMercy { 8.0 } else { 5.0 };
        let gap = (floor - ps.bank_value(cat) as f64).max(0.0);
        score -= p.bank_shield * gap * (ps.total_properties() as f64 / 3.0).min(1.0);
    }
    if p.feed_penalty > 0.0 {
        let fed = Color::ALL
            .into_iter()
            .filter(|&c| !ps.sets[c.idx()].is_empty() && !ps.is_complete_set(c, cat))
            .filter(|&c| {
                (0..s.num_players)
                    .any(|o| o != q && s.players[o].sets[c.idx()].len() + 1 == c.set_size())
            })
            .count();
        score -= p.feed_penalty * fed as f64;
    }

    let rival = top_rival(s, q);
    let jsn = ps.hand.iter().filter(|&&id| cat[id as usize].kind == CardKind::JustSayNo).count();
    let unprotected = 0.3f64.powi(jsn.min(3) as i32);
    let burst = complete < 3 && view.burst_ready();
    if burst {
        score += p.burst_bonus;
    }
    if complete > 0 {
        let mut loss = if complete >= 2 { 42.0 * p.second_set_exposure } else { 24.0 };
        if burst && !p.fix(512) {
            loss *= 0.6;
        }
        if phase.behind {
            loss *= p.behind_exposure_scale;
        } else if phase.ahead {
            loss *= p.ahead_exposure_scale;
        }
        // Several attackers can hold a steal, but at a big table they aim it at the leader.
        let aim = if s.num_players == 2 {
            1.0
        } else if standing(s, q) >= standing(s, rival) {
            1.15
        } else {
            0.75
        };
        score -= read.set_theft[q] * unprotected * loss * aim;
    }
    if s.ruleset == Ruleset::NoMercy {
        let wilds = ps
            .sets
            .iter()
            .flatten()
            .filter(|&&id| wild_premium(cat[id as usize].kind) > 0.0)
            .count();
        score -= read.wild_sweep[q] * unprotected * wilds as f64 * 4.0;
        score -= ps.debt_owed_to.len() as f64 * p.debt_owed;
    }

    let mut worst = 0.0f64;
    let mut sum = 0.0;
    for (o, os) in s.players.iter().enumerate().filter(|&(o, _)| o != q) {
        let (table, o_complete) = table_points(p, s, o, &read.outs, 1.0);
        let mut threat = table * p.opp_table_weight + os.hand.len() as f64 * 3.0;
        if o_complete >= 2 {
            threat += p.opp_two_sets_alarm;
            if p.fix(16384) {
                threat += p.opp_two_sets_alarm * leader_urgency(s, q, o);
            }
        }
        for &creditor in &os.debt_owed_to {
            threat -= 5.0;
            if creditor as usize == q {
                score += p.debt_value(o == rival);
            }
        }
        if p.turn_urgency > 0.0 && s.num_players > 2 {
            let gap = (o + s.num_players - q - 1) % s.num_players;
            threat *= 1.0 + p.turn_urgency * (1.0 - gap as f64 / (s.num_players - 2) as f64);
        }
        if phase.behind {
            threat *= p.behind_opp_mult;
        }
        worst = worst.max(threat);
        sum += threat;
    }
    score - (p.leader_focus * worst + (1.0 - p.leader_focus) * sum / (s.num_players - 1) as f64)
}

/// Utility of a `pts` lead. An even position is worth 0, or with bit 2048 the fair win rate `1/N`.
fn squash(pts: f64, s: &GameState, p: &ApexProfile) -> f64 {
    let mut x = pts / SCALE;
    if p.fix(2048) && s.num_players > 2 {
        x += (2.0 / s.num_players as f64 - 1.0).atanh();
    }
    0.98 * x.tanh()
}

fn utility(s: &GameState, q: usize, read: &Read) -> f64 {
    match s.winner {
        Some(w) if w == q => 1.0,
        Some(_) => -1.0,
        None if s.is_draw => squash(0.0, s, &read.profile),
        None => squash(points(s, q, read), s, &read.profile),
    }
}

// ---------------------------------------------------------------------------
// Action helpers
// ---------------------------------------------------------------------------

/// `action` with its hand index zeroed, plus that index.
fn hand_slot(mut action: Action) -> (Action, Option<u8>) {
    let slot = match &mut action {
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
        | Action::PlayToughLuck { hand_idx, .. }
        | Action::SettleDebt { hand_idx, .. }
        | Action::PlayJsn { hand_idx }
        | Action::DiscardCard { hand_idx } => std::mem::take(hand_idx),
        _ => return (action, None),
    };
    (action, Some(slot))
}

pub(crate) fn action_card(s: &GameState, action: Action) -> Option<u16> {
    let slot = hand_slot(action).1?;
    if let PendingDecision::DebtCardPlay { card_id, .. } = s.decision {
        return Some(card_id);
    }
    s.players[s.decision_player()].hand.get(slot as usize).copied()
}

pub(crate) fn action_kind(s: &GameState, action: Action) -> Option<CardKind> {
    action_card(s, action).map(|id| s.catalog[id as usize].kind)
}

pub(crate) fn attack_targets(s: &GameState, action: Action) -> [bool; MAX_PLAYERS] {
    let me = s.decision_player();
    let mut out = [false; MAX_PLAYERS];
    let mut all_where = |f: &dyn Fn(&PlayerState) -> bool| {
        for (o, ps) in s.players.iter().enumerate() {
            out[o] = o != me && f(ps);
        }
    };
    match action {
        Action::PlayRent { target: None, .. } | Action::PlayBirthday { .. } => all_where(&|_| true),
        Action::PlayHeist { .. } => all_where(&|ps| !ps.bank.is_empty()),
        Action::PlayMarketCrash { .. } => all_where(&|ps| ps.total_properties() > 0),
        Action::PlaySuperSlyDeal { color, .. } => all_where(&|ps| {
            ps.sets
                .iter()
                .flatten()
                .any(|&id| s.catalog[id as usize].kind.can_sit_on_color(color))
        }),
        Action::PlayRent { target: Some(t), .. }
        | Action::PlayDebtCollector { target: t, .. }
        | Action::PlaySlyDeal { target: t, .. }
        | Action::PlayForcedDeal { target: t, .. }
        | Action::PlayDealBreaker { target: t, .. }
        | Action::PlayYoink { target: t, .. }
        | Action::PlayForcedDebt { target: t, .. }
        | Action::PlayUnfairTrade { target: t, .. }
        | Action::PlayTaxCollector { target: t, .. }
        | Action::PlayRepossession { target: t, .. }
        | Action::PlayToughLuck { target: t, .. } => out[t as usize] = true,
        _ => {}
    }
    out
}

fn is_property_theft(action: Action) -> bool {
    matches!(
        action,
        Action::PlaySlyDeal { .. }
            | Action::PlayForcedDeal { .. }
            | Action::PlayDealBreaker { .. }
            | Action::PlayMarketCrash { .. }
            | Action::PlaySuperSlyDeal { .. }
            | Action::PlayRepossession { .. }
    )
}

fn best_by(legal: &[Action], mut score: impl FnMut(Action) -> f64) -> Option<Action> {
    let mut best: Option<(f64, Action)> = None;
    for &a in legal {
        let v = score(a);
        if best.is_none_or(|(b, _)| v > b) {
            best = Some((v, a));
        }
    }
    best.map(|(_, a)| a)
}

fn top_bank_card(ps: &PlayerState, cat: &[CardDef]) -> u32 {
    ps.bank.iter().map(|&id| cat[id as usize].bank_value).max().unwrap_or(0) as u32
}

// ---------------------------------------------------------------------------
// Cloneless tactics: move ordering, rollout policy, and forced sub-decisions
// ---------------------------------------------------------------------------

/// Cards of a hand whose worth `Tactics` works out ahead.
const COSTS_KEPT: usize = 12;

struct Tactics<'a> {
    s: &'a GameState,
    p: usize,
    profile: &'a ApexProfile,
    view: HandView<'a>,
    leader: usize,
    weight: [f64; MAX_PLAYERS],
    use_public_memory: bool,
    /// `HandView::value` of the first cards in hand. Many moves play the same card.
    costs: [f64; COSTS_KEPT],
    /// Total payable value and bank of every player, once a charge asks for them.
    purses: OnceCell<[(u32, u32); MAX_PLAYERS]>,
}

impl<'a> Tactics<'a> {
    fn new(s: &'a GameState, read: &'a Read) -> Self {
        let p = s.decision_player();
        let profile = &read.profile;
        let leader = top_rival(s, p);
        let mut weight = [(1.0 - profile.leader_focus) / (s.num_players - 1) as f64; MAX_PLAYERS];
        weight[leader] += profile.leader_focus;
        let view = HandView::build(profile, s, p, read.unknown_value, read.fixed_phase(s, p));
        let mut costs = [0.0; COSTS_KEPT];
        if matches!(s.decision, PendingDecision::MainTurn) {
            for (cost, &id) in costs.iter_mut().zip(&s.players[p].hand) {
                *cost = view.value(s.catalog[id as usize].kind);
            }
        }
        Self {
            s,
            p,
            profile,
            view,
            leader,
            weight,
            use_public_memory: read.belief.use_public_memory,
            costs,
            purses: OnceCell::new(),
        }
    }

    /// Worth of keeping the card `a` plays, whose kind is `kind`.
    fn cost(&self, a: Action, kind: Option<CardKind>) -> f64 {
        let Some(kind) = kind else { return 0.0 };
        match (&self.s.decision, hand_slot(a).1) {
            (PendingDecision::MainTurn, Some(slot)) if (slot as usize) < COSTS_KEPT => self.costs[slot as usize],
            _ => self.view.value(kind),
        }
    }

    fn bank_gain(&self, extra: u32) -> f64 {
        let bank = &self.profile.bank;
        self.profile.bank_scale(self.view.phase)
            * (bank.points(self.view.bank + extra) - bank.points(self.view.bank))
    }

    fn debt_gain(&self, debtor: usize) -> f64 {
        self.profile.debt_value(debtor == self.leader) + 5.0 * self.weight[debtor]
    }

    fn charge(&self, amount: u32, target: Option<u8>) -> f64 {
        let mut collected = 0;
        let mut v = 0.0;
        let purses = self.purses.get_or_init(|| {
            let mut purses = [(0, 0); MAX_PLAYERS];
            for (purse, ps) in purses.iter_mut().zip(&self.s.players) {
                *purse = (ps.total_payable_value(&self.s.catalog), ps.bank_value(&self.s.catalog));
            }
            purses
        });
        for (o, os) in self.s.players.iter().enumerate() {
            if o == self.p || target.is_some_and(|t| t as usize != o) {
                continue;
            }
            let (payable, bank) = purses[o];
            let paid = amount.min(payable);
            collected += paid;
            v += self.weight[o] * paid as f64 * 0.9;
            v += paid.saturating_sub(bank) as f64 * (1.0 + 1.5 * self.weight[o]);
            if self.s.ruleset == Ruleset::NoMercy && payable < amount && os.debt_chips_available > 0 {
                v += self.debt_gain(o);
            }
        }
        v + self.bank_gain(collected)
    }

    fn theft(&self, victim: usize, color: Color, id: u16) -> f64 {
        let cat = &self.s.catalog;
        add_value_with(self.profile, self.view.ps, cat, cat[id as usize].kind, self.view.complete)
            + self.weight[victim] * remove_value(self.profile, &self.s.players[victim], cat, color, id)
    }

    fn crash_pick(&self, victim: usize) -> f64 {
        let sets = &self.s.players[victim].sets;
        Color::ALL
            .iter()
            .flat_map(|&c| sets[c.idx()].iter().map(move |&id| (c, id)))
            .map(|(c, id)| self.theft(victim, c, id))
            .fold(0.0, f64::max)
    }

    /// Worth of taking the best card from each victim in turn, each pick building on the last.
    fn crash_haul(&self) -> f64 {
        let cat = &self.s.catalog;
        let mut mine = table_of(&self.s.players[self.p]);
        let mut total = 0.0;
        for o in (1..self.s.num_players).map(|i| (self.p + i) % self.s.num_players) {
            let victim = &self.s.players[o];
            let mut best: Option<(f64, u16)> = None;
            for c in Color::ALL {
                for &id in &victim.sets[c.idx()] {
                    let v = add_value(self.profile, &mine, cat, cat[id as usize].kind)
                        + self.weight[o] * remove_value(self.profile, victim, cat, c, id);
                    if best.is_none_or(|(b, _)| v > b) {
                        best = Some((v, id));
                    }
                }
            }
            let Some((v, id)) = best else { continue };
            total += v;
            let kind = cat[id as usize].kind;
            let complete = mine.complete_sets_count(cat);
            let worth = |c: Color| marginal(self.profile, &mine, cat, c, kind.is_rainbow_wild(), complete);
            let to = Color::ALL
                .into_iter()
                .filter(|&c| kind.can_sit_on_color(c))
                .max_by(|&a, &b| worth(a).total_cmp(&worth(b)));
            if let Some(c) = to {
                mine.sets[c.idx()].push(id);
            }
        }
        total
    }

    /// Estimated point swing of `a`, net of the card it spends.
    fn score(&self, a: Action) -> f64 {
        let s = self.s;
        let p = self.profile;
        let cat = &s.catalog;
        let ps = &s.players[self.p];
        let kind = action_kind(s, a);
        let cost = self.cost(a, kind);
        let bank_value = action_card(s, a).map_or(0, |id| cat[id as usize].bank_value as u32);
        match a {
            Action::BankCard { .. } => self.bank_gain(bank_value) - cost,
            Action::PlayProperty { color, .. } => {
                let k = kind.unwrap_or(UNKNOWN_KIND);
                marginal(p, ps, cat, color, k.is_rainbow_wild(), self.view.complete)
                    + wild_premium(k).min(1.5)
                    - cost
                    + 1.0
            }
            Action::FlipWild { from_color, card_idx, to_color } => {
                let id = ps.sets[from_color.idx()][card_idx as usize];
                let k = cat[id as usize].kind;
                let broken = p.fix(FIX_FALSE_WINS) && ps.breaks_set(from_color, card_idx as usize, cat);
                marginal(p, ps, cat, to_color, k.is_rainbow_wild(), self.view.complete - broken as u8)
                    + wild_premium(k)
                    - remove_value(p, ps, cat, from_color, id)
                    - 0.3
            }
            Action::PlayPassGo { .. } => {
                let draws = if kind == Some(CardKind::PassGo) {
                    2
                } else {
                    8usize.saturating_sub(ps.hand.len().max(1))
                };
                let info = if s.plays_left > 1 && draws > 0 { 3.0 } else { 0.0 };
                draws as f64 * self.view.unknown_value - cost + info
            }
            Action::PlayGoAgain { .. } => {
                if s.plays_left <= 1 {
                    FRESH_TURN_POINTS + 2.0 * self.view.unknown_value - cost
                } else {
                    -6.0
                }
            }
            Action::PlayHouse { color, .. }
            | Action::PlayHotel { color, .. }
            | Action::PlayShack { color, .. } => {
                building_points(s.ruleset) + 1.5 + 0.2 * self.view.rents[color.idx()] as f64 - cost
            }
            Action::PlayRent { color, target, double_count, .. } => {
                let builtin = matches!(
                    kind,
                    Some(CardKind::DualDoubleRent(_, _) | CardKind::WildDoubleRent)
                );
                let mult = if builtin { 2 } else { 1 << double_count.min(2) };
                let doubles = if builtin {
                    0.0
                } else {
                    double_count as f64 * (self.view.value(CardKind::DoubleTheRent) + 1.0)
                };
                let amount = self.view.rents[color.idx()] as u32 * mult;
                let grows_first = s.plays_left > 1
                    && ps.hand.iter().any(|&id| {
                        let k = cat[id as usize].kind;
                        (k == CardKind::Property(color)
                            && ps.sets[color.idx()].len() < color.set_size())
                            || (k == CardKind::Shack && ps.has_room_for(color, k, cat))
                    });
                self.charge(amount, target) - cost - doubles - if grows_first { 4.0 } else { 0.0 }
            }
            Action::PlayDebtCollector { target, .. } => self.charge(5, Some(target)) - cost,
            Action::PlayBirthday { .. } => self.charge(2, None) - cost,
            Action::PlayYoink { target, .. } => self.charge(10, Some(target)) - cost,
            Action::PlaySlyDeal { target, color, card_idx, .. } => {
                let t = target as usize;
                self.theft(t, color, s.players[t].sets[color.idx()][card_idx as usize]) - cost
            }
            Action::PlayForcedDeal {
                my_color,
                my_card_idx,
                target,
                target_color,
                target_card_idx,
                ..
            } => {
                let t = target as usize;
                let mine = ps.sets[my_color.idx()][my_card_idx as usize];
                let theirs = s.players[t].sets[target_color.idx()][target_card_idx as usize];
                let kind = cat[theirs as usize].kind;
                let mut gain = add_value(p, ps, cat, kind);
                if p.fix(FIX_FALSE_WINS) && gain >= WIN_POINTS {
                    let mut after = table_of(ps);
                    after.sets[my_color.idx()].remove(my_card_idx as usize);
                    gain = add_value(p, &after, cat, kind);
                }
                gain + self.weight[t] * remove_value(p, &s.players[t], cat, target_color, theirs)
                    - remove_value(p, ps, cat, my_color, mine)
                    - self.weight[t] * add_value(p, &s.players[t], cat, cat[mine as usize].kind)
                    - cost
            }
            Action::PlayDealBreaker { target, color, .. } => {
                let vs = &s.players[target as usize];
                let set = p.progress(color, color.set_size());
                let gain = if ps.is_complete_set(color, cat) {
                    5.0
                } else {
                    set + completion_bonus(p, self.view.complete)
                };
                let breaks_second = vs.complete_sets_count(cat) >= 2;
                let harm = set + if breaks_second { p.second_set_bonus + p.opp_two_sets_alarm } else { 0.0 };
                gain + harm * self.weight[target as usize]
                    + vs.buildings[color.idx()].len() as f64 * building_points(s.ruleset)
                    - cost
            }
            Action::PlayForcedDebt { target, .. } => self.debt_gain(target as usize) - cost,
            Action::PlayHeist { .. } => {
                let mut taken = 0;
                let mut harm = 0.0;
                for (o, os) in s.players.iter().enumerate().filter(|&(o, _)| o != self.p) {
                    let top = top_bank_card(os, cat);
                    taken += top;
                    harm += self.weight[o] * top as f64 * 0.9;
                }
                self.bank_gain(taken) + harm - cost
            }
            Action::PlayUnfairTrade { target, .. } => {
                let theirs = s.players[target as usize].bank_value(cat);
                let swing = p.bank.points(theirs) - p.bank.points(self.view.bank);
                swing * (p.bank_scale(self.view.phase) + 0.85 * self.weight[target as usize]) - cost
            }
            Action::PlayTaxCollector { target, .. } => {
                let os = &s.players[target as usize];
                let rest = os.bank_value(cat).saturating_sub(top_bank_card(os, cat));
                self.bank_gain(rest / (s.num_players - 1) as u32)
                    + self.weight[target as usize] * rest as f64 * 0.9
                    - cost
            }
            Action::PlayMarketCrash { .. } if p.fix(FIX_PLAN_CARDS) => self.crash_haul() - cost,
            Action::PlayMarketCrash { .. } => {
                (0..s.num_players)
                    .filter(|&o| o != self.p)
                    .map(|o| self.crash_pick(o))
                    .sum::<f64>()
                    - cost
            }
            Action::PlaySuperSlyDeal { color, .. } => {
                let victims = s.players.iter().enumerate().filter(|&(o, _)| o != self.p).map(|(o, os)| (os, self.weight[o]));
                if p.fix(FIX_PLAN_CARDS) {
                    let (gain, harm) = super_sly_swing(p, ps, victims, cat, color);
                    return gain + harm - cost;
                }
                let mut v = -cost;
                for victim in victims {
                    let (gain, harm) = super_sly_swing(p, ps, std::iter::once(victim), cat, color);
                    v += gain + harm;
                }
                v
            }
            Action::PlayRepossession { target, .. } => {
                let t = target as usize;
                let (table, _) = table_points(p, s, t, &[1; NUM_COLORS], 1.0);
                let holdings = (table - p.bank.points(s.players[t].bank_value(cat)) - 5.0).max(0.0);
                let share = 1.0 / (s.num_players - 1) as f64;
                holdings * (0.7 * share + 0.85 * self.weight[t]) - cost
            }
            Action::PlayToughLuck { target, category, .. } => {
                let t = target as usize;
                let share = match category {
                    CardCategory::Property => 0.33,
                    CardCategory::Action => 0.48,
                    CardCategory::Money => 0.12,
                };
                let info = if s.plays_left > 1 { 2.0 } else { 0.0 };
                let weight = p.strip_weight(s, t, t == self.leader, category);
                if !self.use_public_memory {
                    return s.players[t].hand.len() as f64 * share * 6.5 * weight + info - cost;
                }
                let known_hits = s.public_memory.known_hand[t]
                    .iter()
                    .filter(|&&id| {
                        (id as usize) < cat.len() && cat[id as usize].kind.category() == category
                    })
                    .count();
                let known_val: f64 = s.public_memory.known_hand[t]
                    .iter()
                    .filter(|&&id| {
                        (id as usize) < cat.len() && cat[id as usize].kind.category() == category
                    })
                    .map(|&id| self.view.value(cat[id as usize].kind) + 2.0)
                    .sum();
                let unknown_slots = s.players[t]
                    .hand
                    .len()
                    .saturating_sub(s.public_memory.known_hand[t].len());
                let eligible_unknown = match s.public_memory.draws_since_empty_category[t]
                    [category as usize]
                {
                    Some(d) => unknown_slots.min(d as usize),
                    None => unknown_slots,
                };
                let unknown_est = eligible_unknown as f64 * share * 6.5;
                (known_val + unknown_est) * weight + if known_hits > 0 || eligible_unknown > 0 { info } else { 0.0 } - cost
            }
            Action::SettleDebt { debt_idx, .. } => {
                let creditor = ps.debt_owed_to[debt_idx as usize] as usize;
                -cost - kind.map_or(0.0, |k| gift_danger(p, s, self.p, creditor, k, bank_value))
            }
            _ => 0.0,
        }
    }
}

fn theft_swing(p: &ApexProfile, s: &GameState, thief: usize, victim: usize, color: Color, id: u16, victim_weight: f64) -> f64 {
    let cat = &s.catalog;
    add_value(p, &s.players[thief], cat, cat[id as usize].kind)
        + victim_weight * remove_value(p, &s.players[victim], cat, color, id)
}

/// How much `creditor` gains by immediately playing `kind` handed over in debt settlement.
fn gift_danger(p: &ApexProfile, s: &GameState, debtor: usize, creditor: usize, kind: CardKind, bank_value: u32) -> f64 {
    let cat = &s.catalog;
    let cs = &s.players[creditor];
    let ds = &s.players[debtor];
    let sets = ds.complete_sets_count(cat) as f64;
    let payable = ds.total_payable_value(cat) as f64;
    let charge = |amount: f64| amount.min(payable) * 2.2 + if amount > payable { 16.0 } else { 0.0 };
    let rent = |colors: &[Color], mult: f64| {
        let best = colors
            .iter()
            .map(|&c| cs.rent_for_color(c, s.ruleset, cat) as f64)
            .fold(0.0, f64::max);
        if best > 0.0 { charge(mult * best) } else { 0.0 }
    };
    let use_now = match kind {
        CardKind::Property(_) | CardKind::DualWild(_, _) | CardKind::RainbowWild => {
            return add_value(p, cs, cat, kind);
        }
        CardKind::DualRent(a, b) => rent(&[a, b], 1.0),
        CardKind::DualDoubleRent(a, b) => rent(&[a, b], 2.0),
        CardKind::WildRent => rent(&Color::ALL, 1.0),
        CardKind::WildDoubleRent => rent(&Color::ALL, 2.0),
        CardKind::Yoink => charge(10.0),
        CardKind::DealBreaker => sets * 60.0,
        CardKind::SuperSlyDeal | CardKind::MarketCrash => {
            8.0 * ds.total_properties().min(3) as f64 + 25.0 * sets
        }
        CardKind::Repossession => 8.0 * ds.total_properties().saturating_sub(1) as f64 + 25.0 * sets,
        CardKind::ToughLuck => ds.hand.len() as f64 * 4.0,
        CardKind::PassGoGoGo => 7usize.saturating_sub(cs.hand.len()) as f64 * 4.0,
        CardKind::Shack => if cs.total_properties() > 0 { 9.0 } else { 0.0 },
        CardKind::ForcedDebt => 14.0,
        CardKind::UnfairTrade => (ds.bank_value(cat) as f64 - cs.bank_value(cat) as f64) * 1.5,
        CardKind::Heist | CardKind::TaxCollector => ds.bank_value(cat) as f64 * 0.8,
        _ => 0.0,
    };
    use_now.max(bank_value as f64 * 1.2)
}

fn charge_amount(effect: &PendingEffect) -> Option<u32> {
    match effect {
        PendingEffect::ChargeRent { amount }
        | PendingEffect::DebtCollector { amount }
        | PendingEffect::Birthday { amount }
        | PendingEffect::Yoink { amount } => Some(*amount as u32),
        _ => None,
    }
}

/// Effects worth a Just Say No under any profile: they wipe a table, break a set, or bankrupt.
fn is_bomb(s: &GameState, defender: usize, effect: &PendingEffect) -> bool {
    let cat = &s.catalog;
    let def = &s.players[defender];
    let sets = def.complete_sets_count(cat);
    if let Some(amount) = charge_amount(effect) {
        let payable = def.total_payable_value(cat);
        let bankrupts = s.ruleset == Ruleset::NoMercy && payable < amount && def.debt_chips_available > 0;
        let loose: u32 = Color::ALL
            .iter()
            .filter(|&&c| !def.is_complete_set(c, cat))
            .flat_map(|&c| def.sets[c.idx()].iter())
            .map(|&id| cat[id as usize].bank_value as u32)
            .sum();
        return (bankrupts && def.total_properties() > 0)
            || (sets > 0 && amount > def.bank_value(cat) + loose);
    }
    match effect {
        PendingEffect::DealBreaker { .. } => true,
        PendingEffect::Repossession => sets > 0 || def.total_properties() >= 3,
        PendingEffect::MarketCrash => sets > 0,
        PendingEffect::SuperSlyDeal { color } => {
            let mut taken = 0;
            let mut breaks = false;
            for c in Color::ALL {
                let hits = def.sets[c.idx()]
                    .iter()
                    .filter(|&&id| cat[id as usize].kind.can_sit_on_color(*color))
                    .count();
                taken += hits;
                breaks |= hits > 0 && def.is_complete_set(c, cat);
            }
            breaks || taken >= 3
        }
        _ => false,
    }
}

/// Points at stake for `defender` (including the attacker's gain) if `effect` resolves.
fn effect_severity(p: &ApexProfile, s: &GameState, attacker: usize, defender: usize, effect: &PendingEffect) -> f64 {
    let cat = &s.catalog;
    let atk = &s.players[attacker];
    let def = &s.players[defender];
    let bank = def.bank_value(cat);
    let completes = |ps: &PlayerState| ps.complete_sets_count(cat);
    if let Some(amount) = charge_amount(effect) {
        let payable = def.total_payable_value(cat);
        let paid = amount.min(payable);
        let shortfall = s.ruleset == Ruleset::NoMercy && payable < amount && def.debt_chips_available > 0;
        let bank_loss = p.bank.points(bank) - p.bank.points(bank - paid.min(bank));
        return p.bank_scale(Phase::of(s, defender)) * bank_loss
            + paid as f64 * 0.5
            + paid.saturating_sub(bank) as f64 * 3.5
            + if shortfall { p.debt_owed } else { 0.0 };
    }
    match effect {
        PendingEffect::SlyDeal { color, card_id } => {
            remove_value(p, def, cat, *color, *card_id)
                + 0.7 * add_value(p, atk, cat, cat[*card_id as usize].kind)
        }
        PendingEffect::ForcedDeal { my_card_id, target_color, target_card_id, .. } => {
            remove_value(p, def, cat, *target_color, *target_card_id)
                + 0.7 * add_value(p, atk, cat, cat[*target_card_id as usize].kind)
                - add_value(p, def, cat, cat[*my_card_id as usize].kind).min(25.0)
        }
        PendingEffect::DealBreaker { .. } => {
            58.0 + if completes(def) >= 2 { p.second_set_bonus } else { 0.0 }
                + if completes(atk) >= 2 { WIN_POINTS } else { 0.0 }
        }
        PendingEffect::ForcedDebt => p.debt_owed,
        PendingEffect::Heist => top_bank_card(def, cat) as f64 * 1.6,
        PendingEffect::UnfairTrade => (bank as f64 - atk.bank_value(cat) as f64) * 1.3,
        PendingEffect::TaxCollector => bank.saturating_sub(top_bank_card(def, cat)) as f64 * 1.4,
        PendingEffect::MarketCrash => Color::ALL
            .iter()
            .flat_map(|&c| def.sets[c.idx()].iter().map(move |&id| (c, id)))
            .map(|(c, id)| theft_swing(p, s, attacker, defender, c, id, 1.0))
            .fold(0.0, f64::max),
        PendingEffect::SuperSlyDeal { color } => {
            let (gain, harm) = super_sly_swing(p, atk, std::iter::once((def, 1.0)), cat, *color);
            0.7 * gain + harm
        }
        PendingEffect::Repossession => {
            def.total_properties().saturating_sub(1) as f64 * 7.0 + completes(def) as f64 * 34.0
        }
        PendingEffect::ToughLuck { category } => {
            let hit = def
                .hand
                .iter()
                .filter(|&&id| cat[id as usize].kind.category() == *category)
                .count();
            hit as f64 * 6.0
        }
        _ => 0.0,
    }
}

// ---------------------------------------------------------------------------
// Payment solver
// ---------------------------------------------------------------------------

/// One way to pay out of a single color group.
struct GroupPayment {
    mask: u16,
    paid: usize,
    cost: f64,
    lost: usize,
    gained: usize,
}

#[derive(Clone, Copy)]
struct PaymentCell {
    cost: f64,
    groups: [u16; NUM_COLORS],
    bank: u64,
}

struct PaymentSolver<'a> {
    s: &'a GameState,
    p: &'a ApexProfile,
    payer: &'a PlayerState,
    creditor: &'a PlayerState,
    creditor_weight: f64,
    payer_bank_scale: f64,
    flip_wins: bool,
    payer_bank: u32,
    creditor_bank: u32,
    /// Full sets of the payer and the creditor.
    sets: (usize, usize),
}

impl<'a> PaymentSolver<'a> {
    fn new(p: &'a ApexProfile, s: &'a GameState, payer: usize, creditor: usize) -> Self {
        let creditor_weight = if s.num_players == 2 || top_rival(s, payer) == creditor { 0.85 } else { 0.35 };
        Self {
            s,
            p,
            payer: &s.players[payer],
            creditor: &s.players[creditor],
            creditor_weight,
            payer_bank_scale: p.bank_scale(Phase::of(s, payer)),
            flip_wins: p.fix(128)
                && s.active_player == creditor
                && s.flips_left > 0
                && s.players[creditor].complete_sets_count(&s.catalog) >= 2,
            payer_bank: s.players[payer].bank_value(&s.catalog),
            creditor_bank: s.players[creditor].bank_value(&s.catalog),
            sets: (
                s.players[payer].complete_sets_count(&s.catalog) as usize,
                s.players[creditor].complete_sets_count(&s.catalog) as usize,
            ),
        }
    }

    fn group_items(&self, color: Color) -> Vec<(Action, u16)> {
        let value = |id: u16| self.s.catalog[id as usize].bank_value;
        let props = self.payer.sets[color.idx()]
            .iter()
            .enumerate()
            .filter(|&(_, &id)| value(id) > 0)
            .map(|(i, &id)| (Action::PayProp { color, prop_idx: i as u8 }, id));
        let buildings = self.payer.buildings[color.idx()]
            .iter()
            .enumerate()
            .map(|(i, &id)| (Action::PayBuilding { color, bld_idx: i as u8 }, id));
        props.chain(buildings).take(12).collect()
    }

    fn group_value(&self, color: Color, count: usize, solid: bool, buildings: usize) -> f64 {
        if !solid {
            return 2.0 * count as f64;
        }
        self.p.progress(color, count)
            + count.saturating_sub(color.set_size()) as f64 * 0.8
            + buildings as f64 * building_points(self.s.ruleset)
    }

    fn creditor_bank_gain(&self, extra: u32) -> f64 {
        let bank = self.creditor_bank;
        self.creditor_weight * (self.p.bank.points(bank + extra) - self.p.bank.points(bank))
    }

    fn group_payment(&self, color: Color, items: &[(Action, u16)], mask: u16) -> GroupPayment {
        let cat = &self.s.catalog;
        let size = color.set_size();
        let count = self.payer.sets[color.idx()].len();
        let buildings = &self.payer.buildings[color.idx()];
        let mut left = count;
        let mut naturals = self.payer.sets[color.idx()]
            .iter()
            .filter(|&&id| !cat[id as usize].kind.is_rainbow_wild())
            .count();
        let solid = naturals > 0;
        let mut kept_buildings = buildings.len();
        let mut paid = 0;
        let mut cost = 0.0;
        let mut gained = 0;
        let mut received = [0usize; NUM_COLORS];
        for (_, &(action, id)) in items.iter().enumerate().filter(|&(i, _)| mask >> i & 1 == 1) {
            let def = cat[id as usize];
            paid += def.bank_value as usize;
            cost += 0.01;
            if matches!(action, Action::PayBuilding { .. }) {
                kept_buildings -= 1;
                cost += self.creditor_bank_gain(def.bank_value as u32);
                continue;
            }
            left -= 1;
            naturals -= 1;
            let held = |c: Color| self.creditor.sets[c.idx()].len() + received[c.idx()];
            let finishes = |c: Color| {
                let solid = received[c.idx()] > 0 || self.creditor.has_non_rainbow_in(c, cat);
                let movable = if self.flip_wins {
                    Color::ALL
                        .into_iter()
                        .filter(|&d| d != c && !self.creditor.is_complete_set(d, cat))
                        .flat_map(|d| self.creditor.sets[d.idx()].iter())
                        .filter(|&&id| {
                            let k = cat[id as usize].kind;
                            matches!(k, CardKind::DualWild(_, _) | CardKind::RainbowWild) && k.can_sit_on_color(c)
                        })
                        .count()
                } else {
                    0
                };
                held(c) + movable + 1 >= c.set_size() && !(solid && held(c) >= c.set_size())
            };
            let gain_on = |c: Color| self.p.progress(c, held(c) + 1) - self.p.progress(c, held(c));
            let to = def
                .kind
                .valid_colors()
                .into_iter()
                .flatten()
                .max_by(|&a, &b| gain_on(a).total_cmp(&gain_on(b)))
                .unwrap_or(color);
            gained += finishes(to) as usize;
            let premium = wild_premium(def.kind);
            cost += premium + self.creditor_weight * (gain_on(to) + premium);
            received[to.idx()] += 1;
        }
        // A Hotel comes off before the House under it.
        let kept = |kind: CardKind| {
            let paid = |&(i, &(_, id)): &(usize, &(Action, u16))| mask >> i & 1 == 1 && cat[id as usize].kind == kind;
            self.payer.count_buildings(color, kind, cat) - items.iter().enumerate().filter(paid).count()
        };
        if kept(CardKind::Hotel) > kept(CardKind::House) {
            cost = f64::INFINITY;
        }
        let was_complete = solid && count >= size;
        let complete = naturals > 0 && left >= size;
        match self.s.ruleset {
            Ruleset::Classic if !complete => kept_buildings = 0,
            Ruleset::NoMercy if left == 0 => {
                let shacks = buildings.iter().map(|&id| cat[id as usize].bank_value as usize).sum::<usize>();
                paid += shacks * kept_buildings / buildings.len().max(1);
                cost += self.creditor_weight * kept_buildings as f64 * building_points(self.s.ruleset);
                kept_buildings = 0;
            }
            _ => {}
        }
        cost += self.group_value(color, count, solid, buildings.len())
            - self.group_value(color, left, naturals > 0, kept_buildings);
        GroupPayment {
            mask,
            paid,
            cost,
            lost: (was_complete && !complete) as usize,
            gained,
        }
    }

    fn bank_cost(&self, paid: u32, cards: u32) -> f64 {
        let bank = self.payer_bank;
        self.payer_bank_scale * (self.p.bank.points(bank) - self.p.bank.points(bank - paid))
            + self.creditor_bank_gain(paid)
            + 0.01 * cards as f64
    }

    /// Cost of changing how many complete sets each side ends up with.
    fn set_swing(&self, lost: usize, gained: usize) -> f64 {
        let (mine, theirs) = self.sets;
        let mut cost = 0.0;
        if mine >= 2 && mine - lost < 2 {
            cost += self.p.second_set_bonus;
        }
        if gained > 0 && theirs + gained >= 3 {
            cost += WIN_POINTS;
        } else if theirs < 2 && theirs + gained >= 2 {
            cost += self.creditor_weight * self.p.second_set_bonus;
        }
        cost
    }

    /// Minimum-loss set of table cards worth at least `due`, exact for the modelled loss. The DP
    /// state is (paid, sets the payer broke, sets the creditor finished); each color group and
    /// the bank contribute whole subsets, so cards in one group are never priced independently.
    fn solve(&self, due: usize) -> Option<Vec<Action>> {
        self.plans::<1>(due).into_iter().next().map(|(_, plan)| plan)
    }

    /// The `K` cheapest payments, cheapest first, no two giving up the same table cards. Each cell
    /// of the DP described at `solve` keeps its `K` cheapest entries in order.
    fn plans<const K: usize>(&self, due: usize) -> Vec<(f64, Vec<Action>)> {
        const SETS: usize = 4;
        let cat = &self.s.catalog;
        let due = due.max(1);
        let index = |paid: usize, lost: usize, gained: usize| (paid * SETS + lost) * SETS + gained;
        // Few cells are ever in use, so the grid holds places in `found` and starts out empty.
        const NONE: u32 = u32::MAX;
        let mut cells: Vec<[u32; K]> = vec![[NONE; K]; (due + 1) * SETS * SETS];
        let mut found: Vec<PaymentCell> = Vec::with_capacity(64);
        found.push(PaymentCell {
            cost: 0.0,
            groups: [0; NUM_COLORS],
            bank: 0,
        });
        cells[0][0] = 0;
        let items: [Vec<(Action, u16)>; NUM_COLORS] =
            std::array::from_fn(|c| self.group_items(Color::ALL[c]));
        let mut before: Vec<(usize, u32)> = Vec::new();
        for color in Color::ALL {
            let group = &items[color.idx()];
            if group.is_empty() {
                continue;
            }
            // Interchangeable copies are taken in order, so each distinct subset appears once.
            let twin: Vec<Option<usize>> = (0..group.len())
                .map(|i| {
                    (0..i).rev().find(|&j| {
                        cat[group[i].1 as usize].kind == cat[group[j].1 as usize].kind
                    })
                })
                .collect();
            let options: Vec<GroupPayment> = (1u16..1 << group.len())
                .filter(|mask| {
                    (0..group.len()).all(|i| {
                        mask >> i & 1 == 0 || twin[i].is_none_or(|j| mask >> j & 1 == 1)
                    })
                })
                .map(|mask| self.group_payment(color, group, mask))
                .filter(|option| option.cost.is_finite())
                .collect();
            before.clear();
            for (at, cell) in cells[..due * SETS * SETS].iter().enumerate() {
                before.extend(cell.iter().filter(|&&i| i != NONE).map(|&i| (at, i)));
            }
            for &(at, i) in &before {
                let (paid, lost, gained) = (at / (SETS * SETS), at / SETS % SETS, at % SETS);
                let from = found[i as usize];
                for option in &options {
                    let cost = from.cost + option.cost;
                    let at = index(
                        (paid + option.paid).min(due),
                        (lost + option.lost).min(SETS - 1),
                        (gained + option.gained).min(SETS - 1),
                    );
                    let cell = &mut cells[at];
                    let better = |&i: &u32| i == NONE || cost < found[i as usize].cost;
                    if let Some(rank) = cell.iter().position(better) {
                        cell[rank..].rotate_right(1);
                        cell[rank] = found.len() as u32;
                        let mut next = PaymentCell { cost, ..from };
                        next.groups[color.idx()] = option.mask;
                        found.push(next);
                    }
                }
            }
        }

        // Every bank sum, reached with as few cards as possible so small change survives.
        let bank = &self.payer.bank[..self.payer.bank.len().min(64)];
        let total: usize = bank.iter().map(|&id| cat[id as usize].bank_value as usize).sum();
        let mut sums: Vec<Option<u64>> = vec![None; total + 1];
        sums[0] = Some(0);
        for (i, &id) in bank.iter().enumerate() {
            let v = cat[id as usize].bank_value as usize;
            for sum in (v.max(1)..=total).rev() {
                if let Some(mask) = sums[sum - v] {
                    let mask = mask | 1 << i;
                    if sums[sum].is_none_or(|old| mask.count_ones() < old.count_ones()) {
                        sums[sum] = Some(mask);
                    }
                }
            }
        }
        let bank_costs: Vec<(usize, u64, f64)> = sums
            .iter()
            .enumerate()
            .skip(1)
            .filter_map(|(sum, mask)| {
                mask.map(|m| (sum, m, self.bank_cost(sum as u32, m.count_ones())))
            })
            .collect();

        let mut paying: Vec<PaymentCell> = Vec::new();
        for paid in 0..=due {
            // The cheapest way for the bank to cover the rest.
            let cheapest = LazyCell::new(|| {
                bank_costs.iter().filter(|&&(sum, _, _)| paid + sum >= due).min_by(|a, b| a.2.total_cmp(&b.2))
            });
            for lost in 0..SETS {
                for gained in 0..SETS {
                    for &i in cells[index(paid, lost, gained)].iter().filter(|&&i| i != NONE) {
                        let mut cell = found[i as usize];
                        cell.cost += self.set_swing(lost, gained);
                        if paid < due {
                            let Some(&(_, mask, cost)) = *cheapest else {
                                continue;
                            };
                            cell.bank = mask;
                            cell.cost += cost;
                        }
                        paying.push(cell);
                    }
                }
            }
        }
        // Stable, so the first of equally cheap payments stays first.
        paying.sort_by(|a, b| a.cost.total_cmp(&b.cost));

        let mut plans = Vec::with_capacity(K);
        for cell in paying {
            let mut chosen: Vec<(bool, u8, Action)> = Vec::new();
            for (c, group) in items.iter().enumerate() {
                for (i, &(action, id)) in group.iter().enumerate() {
                    if cell.groups[c] >> i & 1 == 1 {
                        let building = matches!(action, Action::PayBuilding { .. });
                        chosen.push((building, cat[id as usize].bank_value, action));
                    }
                }
            }
            for (i, &id) in bank.iter().enumerate() {
                if cell.bank >> i & 1 == 1 {
                    chosen.push((false, cat[id as usize].bank_value, Action::PayBank { bank_idx: i as u8 }));
                }
            }
            // Buildings go first: a Shack left on its last property would leave with it, unpaid.
            chosen.sort_by_key(|&(building, value, _)| std::cmp::Reverse((building, value)));
            // The bill closes once covered, so a plan with cards to spare repeats a smaller one.
            let spare = chosen.split_last().is_some_and(|(_, rest)| {
                rest.iter().map(|&(_, value, _)| value as usize).sum::<usize>() >= due
            });
            if K > 1 && spare {
                continue;
            }
            plans.push((cell.cost, chosen.into_iter().map(|(_, _, a)| a).collect()));
            if plans.len() == K {
                break;
            }
        }
        plans
    }
}

/// `s` once `payer` has handed over `plan` and nothing else has resolved.
fn after_payment(s: &GameState, payer: usize, plan: &[Action]) -> GameState {
    fn find(then: &[u16], now: &[u16], idx: u8) -> Option<u8> {
        now.iter().position(|&id| id == then[idx as usize]).map(|i| i as u8)
    }
    let then = &s.players[payer];
    let mut after = s.clone();
    after.continuations.clear();
    for &a in plan {
        if after.is_terminal() || !matches!(after.decision, PendingDecision::PayDebt { .. }) {
            break;
        }
        let now = &after.players[payer];
        let step = match a {
            Action::PayBank { bank_idx } => {
                find(&then.bank, &now.bank, bank_idx).map(|bank_idx| Action::PayBank { bank_idx })
            }
            Action::PayProp { color, prop_idx } => {
                find(&then.sets[color.idx()], &now.sets[color.idx()], prop_idx)
                    .map(|prop_idx| Action::PayProp { color, prop_idx })
            }
            Action::PayBuilding { color, bld_idx } => {
                find(&then.buildings[color.idx()], &now.buildings[color.idx()], bld_idx)
                    .map(|bld_idx| Action::PayBuilding { color, bld_idx })
            }
            _ => None,
        };
        let Some(step) = step else {
            break;
        };
        after.step(step);
    }
    after
}

/// First card of the payment, among the cheapest `PAY_PLANS` by table loss, that leaves `payer`
/// best placed with the hand they hold. Ties go to the smaller table loss.
fn hand_aware_payment(s: &GameState, payer: usize, creditor: usize, due: usize, read: &Read) -> Option<Action> {
    let plans = PaymentSolver::new(&read.profile, s, payer, creditor).plans::<PAY_PLANS>(due);
    let cheapest = plans.first()?.0;
    let mut best: Option<(f64, Action)> = None;
    for (cost, plan) in &plans {
        // `points` cannot see a win the solver expects the creditor to finish next.
        if *cost > cheapest + 0.5 * WIN_POINTS {
            break;
        }
        let after = after_payment(s, payer, plan);
        let value = if after.winner.is_some_and(|w| w != payer) {
            f64::NEG_INFINITY
        } else {
            points(&after, payer, read)
        };
        if best.is_none_or(|(b, _)| value > b + 1e-9) {
            best = Some((value, *plan.first()?));
        }
    }
    best.map(|(_, a)| a)
}

/// Cards `payer` should hand `creditor` to cover `due` at the least loss of board utility.
/// Indices refer to `state` as given; `None` if the table cannot cover `due`.
pub fn best_payment(state: &GameState, payer: usize, creditor: usize, due: usize) -> Option<Vec<Action>> {
    let profile = ApexProfile::for_table(state.ruleset, state.num_players);
    PaymentSolver::new(&profile, state, payer, creditor).solve(due)
}

/// Next card of a bill that takes everything. A Shack is better banked by the creditor than left on
/// the property they receive.
pub(crate) fn pay_everything(s: &GameState, payer: usize, due: usize, legal: &[Action]) -> Option<Action> {
    let ps = &s.players[payer];
    if ps.total_payable_value(&s.catalog) as usize > due {
        return None;
    }
    legal.iter().copied().find(|a| matches!(a, Action::PayBuilding { .. })).or(legal.first().copied())
}

// ---------------------------------------------------------------------------
// Reply and rollout policies
// ---------------------------------------------------------------------------

/// Whether `effect` takes `me`'s Just Say Nos, so that holding one back saves nothing.
fn strips_jsn(me: usize, defender: usize, effect: &PendingEffect) -> bool {
    me == defender && matches!(effect, PendingEffect::ToughLuck { category: CardCategory::Action })
}

/// Whether letting the pending action through hands somebody else the game at once.
fn accepting_loses(s: &GameState, me: usize, attacker: usize, read: &Read) -> bool {
    if s.players[attacker].complete_sets_count(&s.catalog) < 2 {
        return false;
    }
    let mut next = s.clone();
    next.continuations.clear();
    next.step(Action::AcceptEffect);
    settle_replies(&mut next, read);
    next.winner.is_some_and(|w| w != me)
}

/// Policy for every decision except choosing a card play.
fn reply_policy(s: &GameState, legal: &[Action], read: &Read) -> Action {
    let p = &read.profile;
    let cat = &s.catalog;
    let choice = match &s.decision {
        PendingDecision::RespondJsn { attacker, defender, jsn_count, effect, .. } => {
            let me = s.decision_player();
            let severe = || !s.is_jsn_bystander() && effect_severity(p, s, *attacker, *defender, effect)
                > p.jsn_threshold(is_bomb(s, *defender, effect), Phase::of(s, me));
            let answer = if p.fix(FIX_LAST_BLOCK) && me != *attacker {
                // Another No from anyone but the attacker would undo a block that already stands.
                jsn_count % 2 == 0
                    && (strips_jsn(me, *defender, effect) || severe() || accepting_loses(s, me, *attacker, read))
            } else {
                severe()
            };
            best_by(legal, |a| (matches!(a, Action::PlayJsn { .. }) == answer) as u8 as f64)
        }
        PendingDecision::PayDebt { payer, creditor, amount, paid } => {
            let due = amount.saturating_sub(*paid) as usize;
            pay_everything(s, *payer, due, legal).or_else(|| {
                if p.fix(4096) {
                    return hand_aware_payment(s, *payer, *creditor, due, read);
                }
                PaymentSolver::new(p, s, *payer, *creditor).solve(due).and_then(|plan| plan.first().copied())
            })
        }
        PendingDecision::ChooseMarketCrashPick { attacker, victim } => best_by(legal, |a| match a {
            Action::PickMarketCrashProp { color, prop_idx } => {
                let id = s.players[*victim].sets[color.idx()][prop_idx as usize];
                theft_swing(p, s, *attacker, *victim, color, id, 0.8)
            }
            _ => 0.0,
        }),
        PendingDecision::ChooseHeistPick { victim, .. } => best_by(legal, |a| match a {
            Action::PickHeistCard { bank_idx } => {
                cat[s.players[*victim].bank[bank_idx as usize] as usize].bank_value as f64
            }
            _ => 0.0,
        }),
        PendingDecision::ChooseTaxKeep { victim, .. } => best_by(legal, |a| match a {
            Action::KeepTaxBank { bank_idx } => {
                cat[s.players[*victim].bank[bank_idx as usize] as usize].bank_value as f64
            }
            _ => 0.0,
        }),
        PendingDecision::ChooseRepossessionKeep { attacker, victim } => best_by(legal, |a| match a {
            Action::KeepRepossessionProp { color, prop_idx } => {
                let id = s.players[*victim].sets[color.idx()][prop_idx as usize];
                let def = cat[id as usize];
                let usable = if def.kind.is_rainbow_wild() { 0.0 } else { 2.0 };
                usable
                    + def.bank_value as f64
                    + s.players[*victim].buildings[color.idx()].len() as f64 * 6.0
                    + 0.8 * add_value(p, &s.players[*attacker], cat, def.kind)
            }
            _ => 0.0,
        }),
        PendingDecision::AssignTaxCard { .. } => best_by(legal, |a| match a {
            Action::AssignToPlayer { target } => -standing(s, target as usize),
            _ => f64::NEG_INFINITY,
        }),
        PendingDecision::AssignRepossessionCard { card_id, .. } => best_by(legal, |a| match a {
            Action::AssignToPlayer { target } | Action::AssignWithoutShack { target } => {
                let t = target as usize;
                -standing(s, t) - 2.0 * add_value(p, &s.players[t], cat, cat[*card_id as usize].kind)
            }
            _ => f64::NEG_INFINITY,
        }),
        PendingDecision::Discard { player } => {
            if p.fix(4) {
                let mut kept = s.clone();
                return best_by(legal, |a| {
                    let Some(slot) = hand_slot(a).1 else { return f64::NEG_INFINITY };
                    let id = kept.players[*player].hand.remove(slot as usize);
                    let value = points(&kept, *player, read);
                    kept.players[*player].hand.insert(slot as usize, id);
                    value
                })
                .unwrap_or(legal[0]);
            }
            let view = HandView::new(p, s, *player, read.unknown_value);
            best_by(legal, |a| action_kind(s, a).map_or(f64::NEG_INFINITY, |k| -view.value(k)))
        }
        PendingDecision::MainTurn | PendingDecision::DebtCardPlay { .. } => None,
    };
    choice.unwrap_or(legal[0])
}

fn is_card_play(s: &GameState) -> bool {
    matches!(s.decision, PendingDecision::MainTurn | PendingDecision::DebtCardPlay { .. })
}

fn rollout_policy(s: &GameState, legal: &[Action], read: &Read, rng: &mut Rng) -> Action {
    const NOISE: f64 = 2.5;
    if !is_card_play(s) {
        return reply_policy(s, legal, read);
    }
    let tactics = Tactics::new(s, read);
    let tidy = read.profile.fix(FIX_FALSE_WINS);
    let pick = best_by(legal, |a| match tidy && s.retraces(a) {
        true => f64::NEG_INFINITY,
        false => tactics.score(a) + NOISE * rng.next_f64(),
    });
    let pick = pick.unwrap_or(legal[0]);
    if pick == Action::EndTurn && read.profile.fix(FIX_GO_AGAIN) {
        return go_again(legal).unwrap_or(pick);
    }
    pick
}

fn go_again(legal: &[Action]) -> Option<Action> {
    legal.iter().copied().find(|a| matches!(a, Action::PlayGoAgain { .. }))
}

/// Resolves reactions, payments and picks until the next card-play decision.
fn settle_replies(s: &mut GameState, read: &Read) {
    let mut legal = Vec::new();
    for _ in 0..80 {
        if s.is_terminal() || is_card_play(s) || matches!(s.decision, PendingDecision::Discard { .. }) {
            return;
        }
        s.legal_actions_into(&mut legal);
        if legal.is_empty() {
            return;
        }
        let reply = reply_policy(s, &legal, read);
        s.step(reply);
    }
}

// ---------------------------------------------------------------------------
// Turn planner
// ---------------------------------------------------------------------------

struct Outcome {
    landed: GameState,
    landed_beliefs: JsnBeliefs,
    /// The landed position after `me` spends a Just Say No to get there, and its probability.
    countered: Option<(GameState, f64)>,
    blocked: Option<(GameState, JsnBeliefs)>,
    p_block: f64,
    bonus: f64,
}

struct Planner<'a> {
    read: &'a Read,
    me: usize,
    nodes: usize,
    limit: usize,
    memo: HashMap<u64, f64>,
    /// States done with, whose lists the next copies reuse.
    spare: Vec<GameState>,
}

pub(crate) fn mix(mut z: u64) -> u64 {
    z = z.wrapping_add(0x9E37_79B9_7F4A_7C15);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

/// Order-independent key, so permutations of commuting plays share one search node.
fn state_key(s: &GameState, beliefs: &JsnBeliefs) -> u64 {
    let mut h = mix((s.plays_left as u64) << 8 | s.flips_left as u64);
    let mut add = |zone: u64, id: u16| h = h.wrapping_add(mix(zone << 16 | id as u64));
    for (p, ps) in s.players.iter().enumerate() {
        let base = 1 + p as u64 * 32;
        ps.hand.iter().for_each(|&id| add(base, id));
        ps.bank.iter().for_each(|&id| add(base + 1, id));
        for c in 0..NUM_COLORS {
            ps.sets[c].iter().for_each(|&id| add(base + 2 + c as u64, id));
            ps.buildings[c].iter().for_each(|&id| add(base + 12 + c as u64, id));
        }
        ps.debt_owed_to.iter().for_each(|&c| add(base + 22, c as u16));
        for (k, &p_k) in beliefs[p].iter().enumerate() {
            add(base + 23 + k as u64, (p_k * 4000.0) as u16);
        }
    }
    h
}

impl<'a> Planner<'a> {
    fn new(read: &'a Read) -> Self {
        Self {
            read,
            me: read.belief.me,
            nodes: 0,
            limit: usize::MAX,
            memo: HashMap::new(),
            spare: Vec::new(),
        }
    }

    fn copy(&mut self, s: &GameState) -> GameState {
        match self.spare.pop() {
            Some(mut next) => {
                next.clone_from(s);
                next
            }
            None => s.clone(),
        }
    }

    fn utility(&self, s: &GameState) -> f64 {
        utility(s, self.me, self.read)
    }

    fn simulate(&mut self, s: &GameState, a: Action) -> GameState {
        self.nodes += 1;
        let mut next = self.copy(s);
        next.step(a);
        settle_replies(&mut next, self.read);
        next
    }

    /// The position after `a` is cancelled: its cards and plays are spent, nothing else changes.
    fn spent(&mut self, s: &GameState, a: Action) -> GameState {
        self.nodes += 1;
        let p = s.decision_player();
        let card = action_card(s, a);
        let mut next = self.copy(s);
        next.step(Action::BankCard { hand_idx: hand_slot(a).1.unwrap_or(0) });
        if let Some(pos) = next.players[p].bank.iter().rposition(|&id| Some(id) == card) {
            next.players[p].bank.remove(pos);
        }
        if let (Action::PlayRent { double_count, .. }, Ruleset::Classic) = (a, s.ruleset) {
            for _ in 0..double_count {
                let hand = &mut next.players[p].hand;
                if let Some(pos) = hand
                    .iter()
                    .position(|&id| s.catalog[id as usize].kind == CardKind::DoubleTheRent)
                {
                    hand.remove(pos);
                    next.plays_left = next.plays_left.saturating_sub(1);
                }
            }
        }
        next
    }

    /// Just Say Nos `me` could still afford after the play that led to `landed`.
    fn jsn_plays(&self, s: &GameState, landed: &GameState) -> usize {
        if s.active_player == self.me { landed.plays_left as usize } else { usize::MAX }
    }

    /// Splits `a` into its landed and Just-Say-No'd branches and updates the JSN belief in each.
    fn outcome(&mut self, s: &GameState, a: Action, beliefs: &JsnBeliefs) -> Outcome {
        let targets = attack_targets(s, a);
        let mut bonus = 0.0;
        let mut landed_beliefs = *beliefs;
        let landed = if let Action::PlayToughLuck { target, category, .. } = a {
            let t = target as usize;
            let k = category as usize;
            let room = 8usize.saturating_sub(s.players[self.me].hand.len()) + s.plays_left as usize;
            let (expected, expected_val) = if self.read.belief.use_public_memory {
                let view = HandView::new(&self.read.profile, s, self.me, self.read.unknown_value);
                let mut known_cnt = 0usize;
                let mut known_sum = 0.0f64;
                for &id in &self.read.belief.known_hands[t] {
                    let kind = s.catalog[id as usize].kind;
                    if kind.category() == category {
                        known_cnt += 1;
                        known_sum += view.value(kind) + 2.0;
                    }
                }
                let unknown_slots = s.players[t]
                    .hand
                    .len()
                    .saturating_sub(self.read.belief.known_hands[t].len());
                let eligible_unknown = match s.public_memory.draws_since_empty_category[t][k] {
                    Some(d) => unknown_slots.min(d as usize),
                    None => unknown_slots,
                };
                let unk_exp = eligible_unknown as f64 * self.read.category_share[k];
                let total_exp = known_cnt as f64 + unk_exp;
                let room_scale = if total_exp > room as f64 && total_exp > 1e-9 {
                    room as f64 / total_exp
                } else {
                    1.0
                };
                let val = (known_sum + unk_exp * (self.read.category_value[k] + 2.0)) * room_scale;
                (total_exp, val)
            } else {
                let exp = s.players[t].hand.len() as f64 * self.read.category_share[k];
                (exp, exp.min(room as f64) * (self.read.category_value[k] + 2.0))
            };
            let leads = t == top_rival(s, self.me);
            bonus = expected_val * self.read.profile.strip_weight(s, t, leads, category)
                + 0.5 * expected * s.plays_left.saturating_sub(1) as f64;
            if category == CardCategory::Action {
                landed_beliefs[t] = [1.0, 0.0, 0.0, 0.0];
            }
            let mut landed = self.spent(s, a);
            if self.read.profile.fix(16) {
                let blank = s.catalog.len() as u16 - 1;
                let moved = (expected.round() as usize).min(s.players[t].hand.len());
                for _ in 0..moved {
                    landed.players[t].hand.pop();
                    landed.players[self.me].hand.push(blank);
                }
                let mut bare = landed.clone();
                let keep = bare.players[self.me].hand.len() - moved;
                bare.players[self.me].hand.truncate(keep);
                let phase = self.read.phase_for(&landed, self.me);
                let view = HandView::with_phase(&self.read.profile, &bare, self.me, self.read.unknown_value, phase);
                let with = HandView::with_phase(&self.read.profile, &landed, self.me, self.read.unknown_value, phase);
                bonus -= self.read.profile.hand_scale(phase) * (with.total() - view.total());
            }
            landed
        } else {
            self.simulate(s, a)
        };
        if matches!((a, &s.decision), (Action::PlayPassGo { .. }, PendingDecision::MainTurn)) {
            let drawn = (landed.players[self.me].hand.len() + 1)
                .saturating_sub(s.players[self.me].hand.len());
            bonus = 0.6 * drawn as f64 * landed.plays_left as f64;
        }
        let threatened = (0..s.num_players).any(|o| targets[o] && at_least(&beliefs[o], 1) > 1e-3);
        if !threatened {
            return Outcome {
                landed,
                landed_beliefs,
                countered: None,
                blocked: None,
                p_block: 0.0,
                bonus: bonus / SCALE,
            };
        }

        let blocked = self.spent(s, a);
        let wins = landed.winner == Some(self.me);
        let stake = if wins {
            WIN_POINTS
        } else {
            points(&landed, self.me, self.read) + bonus - points(&blocked, self.me, self.read)
        };
        let mut respond = ((stake - 5.0) / 22.0).clamp(0.08, 0.95);
        if wins {
            respond = 1.0;
        } else if is_property_theft(a) {
            respond = respond.max(0.5);
        }
        let my_jsn = if stake > 14.0 {
            s.players[self.me]
                .hand
                .iter()
                .filter(|&&id| s.catalog[id as usize].kind == CardKind::JustSayNo)
                .count()
                .min(self.jsn_plays(s, &landed))
        } else {
            0
        };

        let mut blocked_beliefs = *beliefs;
        let mut all_land = 1.0;
        let mut block_sum = 0.0;
        let mut counter_sum = 0.0;
        let count = targets.iter().filter(|&&t| t).count();
        for o in (0..s.num_players).filter(|&o| targets[o]) {
            let block = respond * at_least(&beliefs[o], 1 + my_jsn);
            all_land *= 1.0 - block;
            block_sum += block;
            counter_sum += respond * at_least(&beliefs[o], 1) - block;
            if landed_beliefs[o] == beliefs[o] {
                let mut post = beliefs[o];
                post.iter_mut().skip(1).for_each(|p| *p *= 1.0 - respond);
                let norm: f64 = post.iter().sum();
                if norm > 1e-9 {
                    post.iter_mut().for_each(|p| *p /= norm);
                    landed_beliefs[o] = post;
                }
            }
            let held = at_least(&beliefs[o], 1);
            if count == 1 && held > 1e-9 {
                let d = beliefs[o];
                blocked_beliefs[o] = [d[1] / held, d[2] / held, d[3] / held, 0.0];
            }
        }
        let p_block = if wins { 1.0 - all_land } else { block_sum / count as f64 };
        let countered = (self.read.profile.fix(64) && my_jsn > 0 && !landed.is_terminal())
            .then(|| (after_counter(&landed, self.me), counter_sum / count as f64));
        Outcome {
            landed,
            countered,
            landed_beliefs,
            blocked: Some((blocked, blocked_beliefs)),
            p_block,
            bonus: (1.0 - p_block) * bonus / SCALE,
        }
    }

    fn candidates(&self, s: &GameState, legal: &[Action], width: usize, per_card: usize) -> Vec<Action> {
        let tactics = Tactics::new(s, self.read);
        let hand = &s.players[self.me].hand;
        let kind_at = |i: usize| s.catalog[hand[i] as usize].kind;
        // Cards past the seventh are discarded anyway, and an emptied hand earns a bigger draw.
        let weakest = if hand.len() > 7 {
            let mut values: Vec<f64> =
                (0..hand.len()).map(|i| tactics.view.value(kind_at(i))).collect();
            values.sort_unstable_by(f64::total_cmp);
            Some(values[hand.len() - 8])
        } else {
            None
        };
        let profile = &self.read.profile;
        let emptying = if hand.is_empty() {
            0.0
        } else {
            let phase = tactics.view.phase;
            profile.empty_bonus(hand.len() - 1, phase) - profile.empty_bonus(hand.len(), phase)
        };
        let free_card = |kind: Option<CardKind>| {
            let cost = kind.map_or(0.0, |k| tactics.view.value(k));
            emptying + weakest.map_or(0.0, |w| (cost - w).max(0.0))
        };
        let mut scored: Vec<(f64, Action, Option<u8>)> = Vec::with_capacity(legal.len());
        for &a in legal {
            if a == Action::EndTurn || (matches!(a, Action::PlayGoAgain { .. }) && s.plays_left > 1) {
                continue;
            }
            let slot = hand_slot(a).1;
            if let Some(i) = slot {
                let kind = kind_at(i as usize);
                if kind == UNKNOWN_KIND || (0..i as usize).any(|j| kind_at(j) == kind) {
                    continue;
                }
            }
            let mut v = tactics.score(a);
            if self.read.profile.fix(8) && slot.is_some() {
                v += free_card(slot.map(|i| kind_at(i as usize)));
            }
            if v >= -9.0 {
                scored.push((v, a, slot));
            }
        }
        scored.sort_by(|x, y| y.0.total_cmp(&x.0));
        let mut out: Vec<(Action, Option<u8>)> = Vec::with_capacity(width);
        for (_, a, slot) in scored {
            if out.len() == width {
                break;
            }
            if out.iter().filter(|kept| kept.1 == slot).count() < per_card {
                out.push((a, slot));
            }
        }
        let mut out: Vec<Action> = out.into_iter().map(|(a, _)| a).collect();
        if self.read.profile.fix(FIX_GO_AGAIN) {
            out.extend(go_again(legal).filter(|a| !out.contains(a)));
        }
        out
    }

    /// Expected utility of the best continuation of this turn; ending it now is always an option.
    fn plan(&mut self, s: &GameState, beliefs: &JsnBeliefs) -> f64 {
        let mut best = self.utility(s);
        if s.is_terminal() || self.nodes >= self.limit {
            return best;
        }
        let key = state_key(s, beliefs);
        if let Some(&v) = self.memo.get(&key) {
            return v;
        }
        let width = if s.plays_left == 0 { 2 } else { 5 };
        for a in self.candidates(s, &s.legal_actions(), width, 2) {
            best = best.max(self.action_value(s, a, beliefs));
        }
        if self.nodes < self.limit {
            self.memo.insert(key, best);
        }
        best
    }

    fn action_value(&mut self, s: &GameState, a: Action, beliefs: &JsnBeliefs) -> f64 {
        if let Action::PlayGoAgain { .. } = a {
            let next = self.simulate(s, a);
            return if next.is_terminal() {
                self.utility(&next)
            } else {
                let p = &self.read.profile;
                let cards = next.players[self.me].hand.len();
                let refill = if p.fix(256) {
                    let phase = Phase::of(&next, self.me);
                    p.empty_bonus(cards.saturating_sub(3), phase) - p.empty_bonus(cards, phase)
                } else {
                    0.0
                };
                squash(points(&next, self.me, self.read) + FRESH_TURN_POINTS + refill, &next, p)
            };
        }
        let out = self.outcome(s, a, beliefs);
        let mut v = out.bonus;
        let mut p_land = 1.0 - out.p_block;
        if let Some((state, p)) = &out.countered {
            if *p > 1e-3 {
                p_land -= p;
                v += p * self.plan(state, &out.landed_beliefs);
            }
        }
        v += p_land * self.plan(&out.landed, &out.landed_beliefs);
        if let Some((blocked, blocked_beliefs)) = &out.blocked {
            if out.p_block > 0.0 {
                v += out.p_block * self.plan(blocked, blocked_beliefs);
            }
        }
        self.spare.push(out.landed);
        self.spare.extend(out.blocked.map(|(state, _)| state));
        self.spare.extend(out.countered.map(|(state, _)| state));
        v
    }

    fn root_values(&mut self, s: &GameState, legal: &[Action], width: usize, budget: usize) -> Vec<(f64, Action)> {
        let candidates = self.candidates(s, legal, width, 3);
        let mut out = Vec::with_capacity(candidates.len() + 1);
        if legal.contains(&Action::EndTurn) {
            out.push((self.utility(s), Action::EndTurn));
        }
        let slice = budget / candidates.len().max(1);
        for a in candidates {
            self.limit = self.nodes + slice;
            out.push((self.action_value(s, a, &self.read.belief.jsn), a));
        }
        self.limit = usize::MAX;
        out
    }

    /// Picks the gift whose best immediate use by the creditor leaves us in the best shape.
    fn settle_debt(&mut self, s: &GameState, legal: &[Action]) -> Option<Action> {
        let hand = &s.players[self.me].hand;
        let mut tried: Vec<(CardKind, u8)> = Vec::new();
        let mut best: Option<(f64, Action)> = None;
        for &a in legal {
            let Action::SettleDebt { hand_idx, debt_idx } = a else {
                continue;
            };
            let kind = s.catalog[hand[hand_idx as usize] as usize].kind;
            if tried.contains(&(kind, debt_idx)) {
                continue;
            }
            tried.push((kind, debt_idx));
            let value = self.gift_value(s, a);
            if best.is_none_or(|(v, _)| value > v) {
                best = Some((value, a));
            }
        }
        best.map(|(_, a)| a)
    }

    /// Our utility after the creditor makes the best immediate use of the card handed over by `a`.
    fn gift_value(&mut self, s: &GameState, a: Action) -> f64 {
        let mut gifted = s.clone();
        gifted.step(a);
        let creditor = gifted.decision_player();
        let mut reply = (f64::NEG_INFINITY, 0.0);
        for r in gifted.legal_actions() {
            let next = self.simulate(&gifted, r);
            let mine = self.utility(&next);
            let theirs = utility(&next, creditor, self.read);
            if theirs - mine > reply.0 {
                reply = (theirs - mine, mine);
            }
        }
        reply.1
    }

    /// Values of accepting and of saying no, with the profile's reserve charged to the latter.
    fn respond_jsn(&mut self, s: &GameState, legal: &[Action]) -> Option<JsnReply> {
        let PendingDecision::RespondJsn { attacker, defender, jsn_count, effect, .. } = &s.decision else {
            return None;
        };
        let opponent = if jsn_count % 2 == 1 { *defender } else { *attacker };
        let jsn = legal.iter().copied().find(|a| matches!(a, Action::PlayJsn { .. }))?;
        let accepted = self.simulate(s, Action::AcceptEffect);
        let refused = self.simulate(s, jsn);
        let accept = self.utility(&accepted);
        let refuse = self.utility(&refused);
        let profile = &self.read.profile;
        let stuck = opponent == s.active_player && s.plays_left == 0;
        let doomed = profile.fix(FIX_LAST_BLOCK) && jsn_count % 2 == 0 && strips_jsn(self.me, *defender, effect);
        let countered = if stuck && profile.fix(1 | FIX_FALSE_WINS) {
            0.0
        } else if profile.fix(1) {
            let spare = refused.players[self.me]
                .hand
                .iter()
                .filter(|&&id| s.catalog[id as usize].kind == CardKind::JustSayNo)
                .count()
                .min(self.jsn_plays(s, &refused));
            at_least(&self.read.belief.jsn[opponent], 1 + spare)
        } else {
            self.read.belief.p_has_jsn(opponent)
        };
        let lost_card = if doomed { 0.0 } else { 0.06 };
        let play = (1.0 - countered) * refuse + countered * (accept - lost_card).max(-1.0);
        let decisive = accepted.is_terminal() || refused.winner == Some(self.me);
        let reserve = if decisive || doomed || is_bomb(s, *defender, effect) {
            0.0
        } else {
            self.read.profile.reserve(Phase::of(s, self.me)) / SCALE
        };
        Some(JsnReply {
            accept,
            play: play - reserve + if doomed { 1e-3 } else { -0.012 },
            jsn,
            decisive,
            reserve,
        })
    }

    fn one_ply(&mut self, s: &GameState, a: Action) -> f64 {
        let out = self.outcome(s, a, &self.read.belief.jsn);
        let mut v = (1.0 - out.p_block) * self.utility(&out.landed) + out.bonus;
        if let Some((blocked, _)) = &out.blocked {
            v += out.p_block * self.utility(blocked);
        }
        v
    }
}

struct JsnReply {
    accept: f64,
    play: f64,
    jsn: Action,
    decisive: bool,
    reserve: f64,
}

// ---------------------------------------------------------------------------
// Learned priors
// ---------------------------------------------------------------------------

fn log_softmax(logits: &mut [f64]) {
    let top = logits.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    let norm = logits.iter().map(|&l| (l - top).exp()).sum::<f64>().ln();
    logits.iter_mut().for_each(|l| *l -= top + norm);
}

/// Scores of the gated linear policy. Mirrors its private `state_gates`; a test pins the match.
fn linear_scores(policy: &LinearPolicyBot, s: &GameState, me: usize, feats: &[[f32; ACT_DIM]]) -> Vec<f64> {
    let cat = &s.catalog;
    let ps = &s.players[me];
    let opp_sets = s
        .players
        .iter()
        .enumerate()
        .filter(|&(o, _)| o != me)
        .map(|(_, os)| os.complete_sets_count(cat))
        .max()
        .unwrap_or(0);
    let last_play = matches!(s.decision, PendingDecision::MainTurn) && s.plays_left <= 1;
    let gates: [f32; NUM_GATES] = [
        ps.complete_sets_count(cat) as f32 / 3.0,
        opp_sets as f32 / 3.0,
        (ps.bank_value(cat) as f32 / 15.0).min(1.0),
        ps.has_jsn(cat) as u8 as f32,
        ps.debt_owed_to.len() as f32 / 3.0,
        last_play as u8 as f32,
        feats[0][51],
        feats[0][52],
    ];
    let weights: [f32; ACT_DIM] = std::array::from_fn(|j| {
        policy.weights[j]
            + gates
                .iter()
                .enumerate()
                .map(|(g, v)| v * policy.weights[ACT_DIM * (g + 1) + j])
                .sum::<f32>()
    });
    feats
        .iter()
        .map(|f| f.iter().zip(&weights).map(|(a, b)| a * b).sum::<f32>() as f64)
        .collect()
}

// ---------------------------------------------------------------------------
// ApexBot
// ---------------------------------------------------------------------------

/// Hand positions differ between sampled worlds, so tree edges are keyed by card kind instead.
pub(crate) type EdgeKey = (Action, Option<CardKind>);

struct Edge {
    key: EdgeKey,
    logit: f64,
    mover: usize,
    visits: u32,
    available: u32,
    value: f64,
    child: usize,
}

impl Edge {
    fn new(key: EdgeKey, logit: f64, mover: usize) -> Self {
        Self {
            key,
            logit,
            mover,
            visits: 0,
            available: 0,
            value: 0.0,
            child: 0,
        }
    }

    fn mean(&self) -> f64 {
        self.value / self.visits.max(1) as f64
    }
}

#[derive(Default)]
struct Node {
    edges: Vec<Edge>,
    visits: u32,
}

/// A root move and its returns. The n-th visit of every move uses the same sampled world and
/// random stream, so two moves can be compared world by world.
struct RootMove {
    action: Action,
    returns: Vec<f64>,
}

fn edge_key(s: &GameState, a: Action) -> EdgeKey {
    (hand_slot(a).0, action_kind(s, a))
}

fn mean_and_error(xs: impl ExactSizeIterator<Item = f64> + Clone) -> (f64, f64) {
    let n = xs.len() as f64;
    let mean = xs.clone().sum::<f64>() / n;
    let var = xs.map(|x| (x - mean).powi(2)).sum::<f64>() / (n - 1.0).max(1.0);
    (mean, (var / n).sqrt())
}

/// Turns completed since the search began. `turn_number` would also count Go Again, which gives
/// that move a shorter horizon than its rivals.
struct Clock {
    active: usize,
    turns: u32,
}

impl Clock {
    fn step(&mut self, world: &mut GameState, a: Action) {
        world.step(a);
        if world.active_player != self.active {
            self.active = world.active_player;
            self.turns += 1;
        }
    }
}

struct Effort {
    simulations: usize,
    margin: f64,
    z: f64,
}

/// A decision with the search effort behind it.
#[derive(Clone, Debug, PartialEq)]
pub struct ApexDecision {
    pub action: Action,
    /// Rollouts actually run; zero when the move was forced, lethal or trusted to the planner.
    pub simulations: usize,
    /// Estimated chance of winning this turn, when a winning line was found.
    pub lethal: Option<f64>,
    /// Planner utility of each move it considered.
    pub planned: Vec<(f64, Action)>,
    /// Root moves the search tried: rollouts and mean utility.
    pub searched: Vec<(Action, usize, f64)>,
}

impl ApexDecision {
    fn planned(action: Action) -> Self {
        Self {
            action,
            simulations: 0,
            lethal: None,
            planned: Vec::new(),
            searched: Vec::new(),
        }
    }
}

pub struct ApexBot {
    pub label: String,
    /// Rollouts for a fully searched decision; easier decisions use fewer.
    pub simulations: usize,
    pub max_tree_depth: usize,
    pub exploration: f64,
    /// Root moves expanded by the turn planner.
    pub root_width: usize,
    /// Simulated plays the turn planner may spend per decision.
    pub plan_budget: usize,
    /// Replaces the profile chosen from the ruleset and player count.
    pub profile: Option<ApexProfile>,
    /// Whether to use `GameState::public_memory` in belief inference & determinization.
    pub use_public_memory: bool,
    pub mlp: Option<MlpPolicyBot>,
    pub linear: Option<LinearPolicyBot>,
    lethal: GrandmasterBot,
}

impl ApexBot {
    /// Search and calibrated evaluator only. `simulations == 0` plays the pure turn planner.
    pub fn new(label: impl Into<String>, simulations: usize) -> Self {
        Self {
            label: label.into(),
            simulations,
            max_tree_depth: 10,
            exploration: 0.9,
            root_width: 8,
            plan_budget: 360,
            profile: None,
            use_public_memory: true,
            mlp: None,
            linear: None,
            lethal: GrandmasterBot::new("lethal"),
        }
    }

    pub fn with_public_memory(mut self, enabled: bool) -> Self {
        self.use_public_memory = enabled;
        self.lethal.use_public_memory = enabled;
        self
    }

    /// Adds a PPO policy (`MDN1`) to the root prior.
    pub fn with_mlp(mut self, policy: MlpPolicyBot) -> Self {
        self.mlp = Some(policy);
        self
    }

    /// Adds a Linear-ES policy (`MDL1`) to the root prior.
    pub fn with_linear(mut self, policy: LinearPolicyBot) -> Self {
        self.linear = Some(policy);
        self
    }

    pub fn with_hybrid(self, mlp: MlpPolicyBot, linear: LinearPolicyBot) -> Self {
        self.with_mlp(mlp).with_linear(linear)
    }

    pub fn with_plan_budget(mut self, plays: usize) -> Self {
        self.plan_budget = plays;
        self
    }

    pub fn with_profile(mut self, profile: ApexProfile) -> Self {
        self.profile = Some(profile);
        self
    }

    pub fn with_profile_file(self, path: &Path) -> io::Result<Self> {
        let profile = ApexProfile::load_json(path)?;
        Ok(self.with_profile(profile))
    }

    /// `choose_action` plus the effort behind it.
    pub fn decide(&self, state: &GameState, legal: &[Action], rng: &mut Rng) -> ApexDecision {
        if legal.len() == 1 {
            return ApexDecision::planned(legal[0]);
        }
        let me = state.decision_player();
        let profile = self.table_profile(state);
        let read = Read::new(state, me, profile, self.use_public_memory);
        let blind = blind_state(state, me);
        let mut planner = Planner::new(&read);
        match &state.decision {
            PendingDecision::MainTurn if matches!(legal[0], Action::SettleDebt { .. }) => {
                let gift = blind.winning_flip().or_else(|| planner.settle_debt(&blind, legal));
                ApexDecision::planned(gift.unwrap_or(legal[0]))
            }
            PendingDecision::MainTurn => self.main_turn(state, &blind, legal, &mut planner, rng),
            PendingDecision::RespondJsn { .. } => {
                let Some(reply) = planner.respond_jsn(&blind, legal) else {
                    return ApexDecision::planned(legal[0]);
                };
                let choice = if reply.play > reply.accept { reply.jsn } else { Action::AcceptEffect };
                if reply.decisive {
                    return ApexDecision::planned(choice);
                }
                let planned = [(reply.accept, Action::AcceptEffect), (reply.play, reply.jsn)];
                let mut effort = self.effort(state, &read, &planned, choice, false);
                if choice == Action::AcceptEffect {
                    effort.margin += reply.reserve;
                }
                self.search(state, legal, choice, &planned, &read, effort, rng)
            }
            PendingDecision::DebtCardPlay { .. } => {
                let planned: Vec<(f64, Action)> =
                    legal.iter().map(|&a| (planner.one_ply(&blind, a), a)).collect();
                let choice = best_planned(&planned).unwrap_or(legal[0]);
                let effort = self.effort(state, &read, &planned, choice, false);
                self.search(state, legal, choice, &planned, &read, effort, rng)
            }
            PendingDecision::ChooseMarketCrashPick { .. }
            | PendingDecision::ChooseHeistPick { .. }
            | PendingDecision::ChooseRepossessionKeep { .. }
            | PendingDecision::AssignTaxCard { .. }
            | PendingDecision::AssignRepossessionCard { .. } => {
                let pick = best_by(legal, |a| planner.one_ply(&blind, a));
                ApexDecision::planned(pick.unwrap_or(legal[0]))
            }
            PendingDecision::PayDebt { .. }
            | PendingDecision::ChooseTaxKeep { .. }
            | PendingDecision::Discard { .. } => {
                ApexDecision::planned(reply_policy(&blind, legal, &read))
            }
        }
    }

    /// Rates every legal action on one utility scale, without search. The moves the planner likes and
    /// those in `focus` get a full look, the rest a short one.
    pub fn rate_moves(&self, state: &GameState, legal: &[Action], focus: &[Action]) -> MoveRatings {
        const GLANCE: usize = 8;
        let me = state.decision_player();
        let profile = self.table_profile(state);
        let read = Read::new(state, me, profile, self.use_public_memory);
        let blind = blind_state(state, me);
        let mut planner = Planner::new(&read);

        let mut classes: Vec<(EdgeKey, Vec<usize>)> = Vec::new();
        for (i, &a) in legal.iter().enumerate() {
            let key = twin_key(state, a);
            match classes.iter_mut().find(|(k, _)| *k == key) {
                Some((_, twins)) => twins.push(i),
                None => classes.push((key, vec![i])),
            }
        }
        let mut out = MoveRatings {
            utility: vec![utility(&blind, me, &read); legal.len()],
            deep: vec![false; legal.len()],
            twin: vec![0; legal.len()],
            lethal: None,
        };
        for (_, twins) in &classes {
            twins.iter().for_each(|&i| out.twin[i] = twins[0]);
        }
        if legal.len() < 2 {
            out.deep.fill(true);
            return out;
        }

        let main_turn = matches!(state.decision, PendingDecision::MainTurn);
        let settling = main_turn && matches!(legal[0], Action::SettleDebt { .. });
        let mut value = vec![0.0f64; classes.len()];
        let mut deep = vec![true; classes.len()];
        if main_turn && !settling {
            let slice = (self.plan_budget / self.root_width.max(1)).max(GLANCE);
            let mut rate = |a: Action, budget: usize| {
                if a == Action::EndTurn {
                    return planner.utility(&blind);
                }
                planner.limit = planner.nodes + budget;
                planner.action_value(&blind, a, &read.belief.jsn)
            };
            for (v, (_, twins)) in value.iter_mut().zip(&classes) {
                *v = rate(legal[twins[0]], GLANCE);
            }
            let mut order: Vec<usize> = (0..classes.len()).collect();
            order.sort_by(|&a, &b| value[b].total_cmp(&value[a]));
            let mut wanted = Planner::new(&read).candidates(&blind, legal, self.root_width, 3);
            wanted.extend(order.iter().take(5).map(|&c| legal[classes[c].1[0]]));
            wanted.extend_from_slice(focus);
            for (c, (_, twins)) in classes.iter().enumerate() {
                deep[c] = twins.iter().any(|&i| wanted.contains(&legal[i]));
                if deep[c] {
                    value[c] = rate(legal[twins[0]], slice);
                }
            }
            planner.limit = usize::MAX;

            out.lethal = self.lethal.find_lethal_with(state, read.profile.fix(64), read.profile.fix(FIX_GO_AGAIN));
            if let Some((action, p)) = out.lethal {
                if let Some(c) = legal.iter().position(|&a| a == action).and_then(|i| class_of(&classes, i)) {
                    let gamble = p + (1.0 - p) * (planner.utility(&blind) - 0.12);
                    value[c] = value[c].max(gamble);
                    deep[c] = true;
                }
            }
            // Go Again is the last play of any turn that would otherwise just end.
            let class = |want: fn(&Action) -> bool| classes.iter().position(|(_, t)| want(&legal[t[0]]));
            if let (Some(again), Some(end)) =
                (class(|a| matches!(a, Action::PlayGoAgain { .. })), class(|a| *a == Action::EndTurn))
            {
                value[again] = value[again].max(value[end] + 1e-3);
                deep[again] = true;
            }
        } else {
            let find = |a: Action| legal.iter().position(|&b| b == a).and_then(|i| class_of(&classes, i));
            let first: Vec<Action> = classes.iter().map(|(_, twins)| legal[twins[0]]).collect();
            if settling {
                let gifts = |a: &Action| matches!(a, Action::SettleDebt { .. });
                let mut best = f64::NEG_INFINITY;
                for (v, &a) in value.iter_mut().zip(&first).filter(|(_, a)| gifts(a)) {
                    *v = planner.gift_value(&blind, a);
                    best = best.max(*v);
                }
                // A wild move leaves the debt to settle, so it is worth the gift plus what it changes.
                let now = planner.utility(&blind);
                for (v, &a) in value.iter_mut().zip(&first).filter(|(_, a)| !gifts(a)) {
                    *v = best + planner.one_ply(&blind, a) - now - 1e-3;
                }
                if let Some(c) = blind.winning_flip().and_then(find) {
                    value[c] = 1.0;
                }
            } else if let Some(reply) = planner.respond_jsn(&blind, legal) {
                for (v, &a) in value.iter_mut().zip(&first) {
                    *v = if a == Action::AcceptEffect { reply.accept } else { reply.play };
                }
            } else {
                for (v, &a) in value.iter_mut().zip(&first) {
                    *v = planner.one_ply(&blind, a);
                }
                // The bot answers these with a dedicated solver, so its choice leads.
                let solved = matches!(
                    blind.decision,
                    PendingDecision::PayDebt { .. } | PendingDecision::ChooseTaxKeep { .. } | PendingDecision::Discard { .. }
                );
                if let Some(c) = solved.then(|| reply_policy(&blind, legal, &read)).and_then(find) {
                    value[c] = value.iter().copied().fold(f64::NEG_INFINITY, f64::max) + 1e-3;
                }
            }
        }
        for (c, (_, twins)) in classes.iter().enumerate() {
            for &i in twins {
                out.utility[i] = value[c].clamp(-1.0, 1.0);
                out.deep[i] = deep[c];
            }
        }
        out
    }

    pub(crate) fn blocked_logit(&self, state: &GameState, a: Action) -> f64 {
        let me = state.decision_player();
        let read = Read::new(state, me, self.table_profile(state), self.use_public_memory);
        let blind = blind_state(state, me);
        let mut planner = Planner::new(&read);
        planner.limit = (self.plan_budget / self.root_width.max(1)).max(8);
        let outcome = planner.outcome(&blind, a, &read.belief.jsn);
        let (spent, beliefs) = outcome.blocked.unwrap_or_else(|| (planner.spent(&blind, a), read.belief.jsn));
        let value = if spent.decision_player() == me && matches!(spent.decision, PendingDecision::MainTurn) {
            planner.plan(&spent, &beliefs)
        } else {
            planner.utility(&spent)
        };
        self.win_logit(state, value)
    }

    /// What the planner means to do from `first` on this turn, each move with the redacted table it is
    /// played on, assuming nobody interferes. Ends with `EndTurn` unless the line runs into a draw or
    /// another player's decision.
    fn line(&self, planner: &mut Planner, blind: &GameState, first: Action) -> Vec<(GameState, Action)> {
        const NODES: usize = 24;
        let me = planner.me;
        let mut s = blind.clone();
        let mut next = first;
        let mut out = Vec::new();
        loop {
            let after = planner.simulate(&s, next);
            out.push((s, next));
            s = after;
            let drew =
                matches!(next, Action::PlayPassGo { .. } | Action::PlayGoAgain { .. } | Action::PlayToughLuck { .. });
            let mine = !s.is_terminal() && s.active_player == me && matches!(s.decision, PendingDecision::MainTurn);
            if drew || !mine || out.len() == 8 {
                return out;
            }
            let mut legal = s.legal_actions();
            if matches!(legal[0], Action::SettleDebt { .. }) {
                return out;
            }
            legal.retain(|&a| !s.retraces(a));
            let mut best = planner.utility(&s);
            next = Action::EndTurn;
            for a in planner.candidates(&s, &legal, 5, 2) {
                planner.limit = planner.nodes + NODES;
                let v = planner.action_value(&s, a, &planner.read.belief.jsn);
                if v > best + 1e-9 {
                    (best, next) = (v, a);
                }
            }
            planner.limit = usize::MAX;
            if next == Action::EndTurn && planner.read.profile.fix(FIX_GO_AGAIN) {
                next = go_again(&legal).unwrap_or(next);
            }
        }
    }

    /// The part of the planned turn that depends on nobody else: it stops at the first draw or attack.
    pub(crate) fn plan(&self, state: &GameState, first: Action) -> Vec<(GameState, Action)> {
        let me = state.decision_player();
        let blind = blind_state(state, me);
        if !matches!(state.decision, PendingDecision::MainTurn) {
            return vec![(blind, first)];
        }
        let read = Read::new(state, me, self.table_profile(state), self.use_public_memory);
        let mut line = self.line(&mut Planner::new(&read), &blind, first);
        if let Some(i) = line.iter().position(|(s, a)| attack_targets(s, *a).contains(&true)) {
            line.truncate(i + 1);
        }
        line
    }

    /// Deals the cards `state`'s player cannot see `count` times, from public evidence.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn sample_worlds(&self, state: &GameState, count: usize, seed: u64) -> Vec<GameState> {
        let read = Read::new(state, state.decision_player(), self.table_profile(state), self.use_public_memory);
        let mut rng = Rng::from_seed(seed);
        (0..count).map(|_| read.sample_world(state, &mut rng)).collect()
    }

    /// Sets up the hidden hands and planned lines on which `picks` are compared.
    pub(crate) fn playouts(&self, state: &GameState, legal: &[Action], picks: &[usize], worlds: usize) -> Playouts<'_> {
        let me = state.decision_player();
        let read = Read::new(state, me, self.table_profile(state), self.use_public_memory);
        let blind = blind_state(state, me);
        let mut planner = Planner::new(&read);
        let main = matches!(state.decision, PendingDecision::MainTurn);
        let lines = picks
            .iter()
            .map(|&i| match main {
                true => self.line(&mut planner, &blind, legal[i]).into_iter().map(|(s, a)| (a, action_card(&s, a))).collect(),
                false => vec![(legal[i], None)],
            })
            .collect();
        let seed = state_key(&blind, &read.belief.jsn) ^ state.turn_number as u64;
        let worlds = (0..worlds)
            .map(|w| {
                let mut rng = Rng::from_seed(mix(seed ^ w as u64));
                (read.sample_world(state, &mut rng), rng.next_u64())
            })
            .collect();
        let runs = picks.iter().map(|_| Vec::new()).collect();
        Playouts { bot: self, me, read, lines, worlds, runs }
    }

    /// Win-odds logit for a planner utility. The planner is too hopeful, more so at bigger tables, so
    /// the slope and offset per table were fitted to who won 2,800 games between champions.
    pub fn win_logit(&self, state: &GameState, utility: f64) -> f64 {
        const CERTAIN: f64 = 9.0;
        if utility.abs() >= 0.9999 {
            return CERTAIN * utility.signum();
        }
        let (slope, offset) = match (state.ruleset, state.num_players) {
            (Ruleset::Classic, 2) => (1.49, -0.64),
            (Ruleset::Classic, 3) => (1.02, -0.98),
            (Ruleset::Classic, _) => (0.99, -1.28),
            (Ruleset::NoMercy, 2) => (0.85, -0.67),
            (Ruleset::NoMercy, 3) => (0.58, -1.04),
            (Ruleset::NoMercy, _) => (0.67, -0.98),
        };
        let hopeful = 2.0 * (utility / 0.98).clamp(-0.9999, 0.9999).atanh();
        slope * (hopeful - ((state.num_players - 1) as f64).ln()) + offset
    }

    fn table_profile(&self, state: &GameState) -> ApexProfile {
        self.profile.clone().unwrap_or_else(|| ApexProfile::for_table(state.ruleset, state.num_players))
    }

    fn main_turn(&self, state: &GameState, blind: &GameState, legal: &[Action], planner: &mut Planner, rng: &mut Rng) -> ApexDecision {
        let read = planner.read;
        // `find_lethal` plans on its own blinded copy of the state.
        let lethal = self.lethal.find_lethal_with(state, read.profile.fix(64), read.profile.fix(FIX_GO_AGAIN)).filter(|&(a, p)| p >= CERTAIN_WIN || !state.retraces(a));
        if let Some((action, p)) = lethal {
            if p >= LETHAL_THRESHOLD {
                return ApexDecision {
                    lethal: Some(p),
                    ..ApexDecision::planned(action)
                };
            }
        }
        let mut planned = planner.root_values(blind, legal, self.root_width, self.plan_budget);
        // A sure win may use an action the caller withheld, but a gamble may not.
        if let Some((a, p)) = lethal.filter(|(a, _)| legal.contains(a)) {
            let gamble = p + (1.0 - p) * (planner.utility(blind) - 0.12);
            match planned.iter_mut().find(|(_, b)| *b == a) {
                Some(entry) => entry.0 = entry.0.max(gamble),
                None => planned.push((gamble, a)),
            }
        }
        let mut choice = best_planned(&planned).unwrap_or(legal[0]);
        // With nothing else worth playing, Go Again is by definition the last play of the turn.
        if choice == Action::EndTurn {
            if let Some(&again) = legal.iter().find(|a| matches!(a, Action::PlayGoAgain { .. })) {
                return ApexDecision::planned(again);
            }
        }
        if !legal.contains(&choice) {
            choice = legal[0];
        }
        let effort = self.effort(state, read, &planned, choice, true);
        let mut decision = self.search(state, legal, choice, &planned, read, effort, rng);
        decision.lethal = lethal.map(|(_, p)| p);
        decision
    }

    /// Quiet turns have no interaction worth simulating: nobody is near winning and no attack or
    /// draw is close to the planner's best line.
    fn effort(&self, state: &GameState, read: &Read, planned: &[(f64, Action)], choice: Action, may_be_quiet: bool) -> Effort {
        const CLOSE: f64 = 0.08;
        let p = &read.profile;
        let best = planned.iter().map(|&(v, _)| v).fold(f64::NEG_INFINITY, f64::max);
        let interactive = planned.iter().any(|&(v, a)| {
            v >= best - CLOSE
                && (attack_targets(state, a).contains(&true)
                    || matches!(a, Action::PlayPassGo { .. } | Action::PlayGoAgain { .. }))
        });
        let near_win = state.players.iter().any(|ps| ps.complete_sets_count(&state.catalog) >= 2);
        let quiet = may_be_quiet && !interactive && !near_win && !self.policies_object(state, read, planned, choice);
        let simulations = match (p.trust_planner, quiet) {
            (true, true) => 0,
            (true, false) | (false, true) => self.simulations.div_ceil(2),
            (false, false) => self.simulations,
        };
        Effort {
            simulations,
            margin: p.override_margin,
            z: p.override_z,
        }
    }

    fn policies_object(&self, state: &GameState, read: &Read, planned: &[(f64, Action)], choice: Action) -> bool {
        let actions: Vec<Action> = planned.iter().map(|&(_, a)| a).collect();
        self.policy_priors(state, read.belief.me, &actions).iter().any(|prior| {
            let top = (0..actions.len()).max_by(|&i, &j| prior[i].total_cmp(&prior[j]));
            top.is_some_and(|i| actions[i] != choice)
        })
    }

    /// Log-probabilities over `actions` from each attached policy.
    fn policy_priors(&self, state: &GameState, me: usize, actions: &[Action]) -> Vec<Vec<f64>> {
        if actions.is_empty() || (self.mlp.is_none() && self.linear.is_none()) {
            return Vec::new();
        }
        let view = redacted(state, me);
        let feats: Vec<[f32; ACT_DIM]> = actions
            .iter()
            .map(|&a| {
                let mut f = [0.0; ACT_DIM];
                encode_action(&view, me, a, &mut f);
                f
            })
            .collect();
        let mut priors = Vec::with_capacity(2);
        if let Some(mlp) = &self.mlp {
            let mut obs = [0.0f32; OBS_DIM];
            encode_obs(&view, me, &mut obs);
            priors.push(feats.iter().map(|f| mlp.score(&obs, f) as f64).collect::<Vec<_>>());
        }
        if let Some(linear) = &self.linear {
            // ES only ever optimised the argmax, so the raw scale carries no confidence.
            let mut scores = linear_scores(linear, &view, me, &feats);
            let n = scores.len() as f64;
            let mean = scores.iter().sum::<f64>() / n;
            let sd = (scores.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / n).sqrt().max(1e-6);
            scores.iter_mut().for_each(|x| *x = 1.5 * (*x - mean) / sd);
            priors.push(scores);
        }
        for prior in &mut priors {
            log_softmax(prior);
            prior.iter_mut().for_each(|l| *l = l.max(-10.0));
        }
        priors
    }

    fn root(&self, state: &GameState, legal: &[Action], choice: Action, planned: &[(f64, Action)], read: &Read) -> (Node, Vec<RootMove>) {
        const TEMPERATURE: f64 = 0.06;
        const POLICY_SHARE: f64 = 0.45;
        let tactics = Tactics::new(state, read);
        let floor = planned.iter().map(|&(v, _)| v).fold(f64::INFINITY, f64::min);
        let mut keys: Vec<EdgeKey> = Vec::with_capacity(legal.len());
        let mut actions: Vec<Action> = Vec::with_capacity(legal.len());
        // The planner's exact move comes first, so it represents its key among duplicate cards.
        for a in std::iter::once(choice).chain(legal.iter().copied()) {
            let key = edge_key(state, a);
            if !keys.contains(&key) {
                keys.push(key);
                actions.push(a);
            }
        }
        let mut logits: Vec<f64> = actions
            .iter()
            .zip(&keys)
            .map(|(&a, key)| {
                let value = planned
                    .iter()
                    .find(|&&(_, b)| edge_key(state, b) == *key)
                    .map_or_else(
                        || floor - 0.05 + (tactics.score(a) / SCALE).clamp(-0.3, 0.05),
                        |&(v, _)| v,
                    );
                value / TEMPERATURE + if a == choice { 0.5 } else { 0.0 }
            })
            .collect();
        log_softmax(&mut logits);
        let priors = self.policy_priors(state, read.belief.me, &actions);
        if !priors.is_empty() {
            let share = POLICY_SHARE / priors.len() as f64;
            for (i, l) in logits.iter_mut().enumerate() {
                *l = (1.0 - POLICY_SHARE) * *l + share * priors.iter().map(|p| p[i]).sum::<f64>();
            }
        }
        let edges = keys
            .into_iter()
            .zip(logits)
            .map(|(key, logit)| Edge::new(key, logit, read.belief.me))
            .collect();
        let moves = actions
            .into_iter()
            .map(|action| RootMove { action, returns: Vec::new() })
            .collect();
        (Node { edges, visits: 0 }, moves)
    }

    /// PUCT over `open` edges, restricted by progressive widening.
    fn puct(&self, node: &mut Node, mut open: Vec<usize>) -> usize {
        let edges = &mut node.edges;
        open.sort_by(|&x, &y| edges[y].logit.total_cmp(&edges[x].logit));
        open.truncate(3 + (1.5 * (node.visits as f64).sqrt()) as usize);
        let top = edges[open[0]].logit;
        let norm: f64 = open.iter().map(|&i| (edges[i].logit - top).exp()).sum();
        let visits: u32 = open.iter().map(|&i| edges[i].visits).sum();
        let mean = open.iter().map(|&i| edges[i].value).sum::<f64>() / visits.max(1) as f64;
        let mut best = (f64::NEG_INFINITY, open[0]);
        for &i in &open {
            let e = &mut edges[i];
            e.available += 1;
            let q = if e.visits > 0 { e.mean() } else { mean - 0.05 };
            let prior = (e.logit - top).exp() / norm;
            let u = q + self.exploration * prior * (e.available as f64).sqrt() / (1.0 + e.visits as f64);
            if u > best.0 {
                best = (u, i);
            }
        }
        best.1
    }

    fn select(&self, node: &mut Node, world: &GameState, legal: &[Action], read: &Read) -> (usize, Action) {
        let mover = world.decision_player();
        let mut open: Vec<(usize, Action)> = Vec::with_capacity(legal.len());
        let mut tactics: Option<Tactics> = None;
        for &a in legal {
            let key = edge_key(world, a);
            let known = node.edges.iter().position(|e| e.key == key && e.mover == mover);
            let index = known.unwrap_or_else(|| {
                let score = match &world.decision {
                    PendingDecision::RespondJsn { attacker, defender, effect, .. } => {
                        if world.is_jsn_bystander() {
                            if matches!(a, Action::PlayJsn { .. }) { -14.0 } else { 0.0 }
                        } else if matches!(a, Action::PlayJsn { .. }) {
                            effect_severity(&read.profile, world, *attacker, *defender, effect)
                                - read.profile.jsn_threshold(is_bomb(world, *defender, effect), Phase::of(world, mover))
                        } else {
                            0.0
                        }
                    }
                    _ => tactics.get_or_insert_with(|| Tactics::new(world, read)).score(a),
                };
                node.edges.push(Edge::new(key, score.clamp(-60.0, 60.0) / 7.0, mover));
                node.edges.len() - 1
            });
            if !open.iter().any(|&(i, _)| i == index) {
                open.push((index, a));
            }
        }
        let picked = self.puct(node, open.iter().map(|&(i, _)| i).collect());
        let action = open.iter().find(|&&(i, _)| i == picked).map_or(legal[0], |&(_, a)| a);
        (picked, action)
    }

    fn simulate(&self, tree: &mut Vec<Node>, moves: &mut [RootMove], state: &GameState, read: &Read, seed: u64) {
        let horizon = read.profile.rollout_turns;
        // The planner's move needs enough samples to be compared against, whatever the priors say.
        let first = if moves[0].returns.len() < MIN_PAIRED_SAMPLES {
            0
        } else {
            self.puct(&mut tree[0], (0..moves.len()).collect())
        };
        let mut rng = Rng::from_seed(mix(seed ^ moves[first].returns.len() as u64));
        let mut world = read.sample_world(state, &mut rng);
        let mut clock = Clock { active: world.active_player, turns: 0 };
        let mut path = vec![(0, first)];
        clock.step(&mut world, moves[first].action);

        for _ in 0..80 {
            let &(node, edge) = path.last().unwrap();
            if world.is_terminal()
                || clock.turns >= horizon
                || path.len() >= self.max_tree_depth
                || tree[node].edges[edge].visits == 0
            {
                break;
            }
            let legal = world.legal_actions();
            if legal.is_empty() {
                break;
            }
            let branching = legal.len() > 1
                && matches!(
                    world.decision,
                    PendingDecision::MainTurn | PendingDecision::RespondJsn { .. }
                );
            if !branching {
                let a = rollout_policy(&world, &legal, read, &mut rng);
                clock.step(&mut world, a);
                continue;
            }
            if tree[node].edges[edge].child == 0 {
                tree.push(Node::default());
                tree[node].edges[edge].child = tree.len() - 1;
            }
            let child = tree[node].edges[edge].child;
            let (picked, a) = self.select(&mut tree[child], &world, &legal, read);
            clock.step(&mut world, a);
            path.push((child, picked));
        }

        for _ in 0..240 {
            if world.is_terminal() || clock.turns >= horizon {
                break;
            }
            let legal = world.legal_actions();
            if legal.is_empty() {
                break;
            }
            let a = rollout_policy(&world, &legal, read, &mut rng);
            clock.step(&mut world, a);
        }

        let mut value = [0.0f64; MAX_PLAYERS];
        for (q, v) in value.iter_mut().enumerate().take(world.num_players) {
            *v = utility(&world, q, read);
        }
        moves[first].returns.push(value[read.belief.me]);
        for (n, e) in path {
            tree[n].visits += 1;
            let edge = &mut tree[n].edges[e];
            edge.visits += 1;
            edge.value += value[edge.mover];
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn search(&self, state: &GameState, legal: &[Action], choice: Action, planned: &[(f64, Action)], read: &Read, effort: Effort, rng: &mut Rng) -> ApexDecision {
        let mut decision = ApexDecision {
            planned: planned.to_vec(),
            ..ApexDecision::planned(choice)
        };
        if effort.simulations == 0 {
            return decision;
        }
        let (root, mut moves) = self.root(state, legal, choice, planned, read);
        if moves.len() == 1 {
            return decision;
        }
        let mut tree = vec![root];
        let seed = rng.next_u64();
        for _ in 0..effort.simulations {
            self.simulate(&mut tree, &mut moves, state, read, seed);
        }
        decision.action = select_move(&moves, &effort);
        decision.simulations = effort.simulations;
        decision.searched = moves
            .iter()
            .filter(|m| !m.returns.is_empty())
            .map(|m| (m.action, m.returns.len(), mean_and_error(m.returns.iter().copied()).0))
            .collect();
        decision
    }

    /// Interactive Grandmaster Coach evaluation for the current decision player.
    /// Runs `decide()` plus Bayesian `Belief` threat estimation and produces Top-3 ranked moves.
    pub fn advise(&self, state: &GameState, legal: &[Action], rng: &mut Rng) -> ApexAdvice {
        let me = state.decision_player();
        let profile = self.table_profile(state);
        let read = Read::new(state, me, profile, self.use_public_memory);
        let blind = blind_state(state, me);
        let baseline_utility = utility(&blind, me, &read);
        let baseline_win_prob = util_to_win_prob(baseline_utility);

        let total = read.belief.unseen.len();
        let threats = read.belief.threats;
        let mut opponents = Vec::with_capacity(state.num_players.saturating_sub(1));
        for (o, opp) in state.players.iter().enumerate() {
            if o == me {
                continue;
            }
            let hand_len = opp.hand.len();
            opponents.push(OpponentThreat {
                seat: o,
                hand_len,
                p_jsn: read.belief.p_has_jsn(o),
                p_deal_breaker: p_any(total, threats.deal_breaker, hand_len, 1.35),
                p_super_sly: p_any(total, threats.super_sly_deal, hand_len, 1.30),
                p_market_crash: p_any(total, threats.market_crash, hand_len, 1.25),
                p_repossession: p_any(total, threats.repossession, hand_len, 1.25),
            });
        }
        let combine_any = |f: fn(&OpponentThreat) -> f64| -> f64 {
            1.0 - opponents.iter().map(|o| 1.0 - f(o)).product::<f64>()
        };
        let p_any_jsn = combine_any(|o| o.p_jsn);
        let p_any_deal_breaker = combine_any(|o| o.p_deal_breaker);
        let p_any_super_sly = combine_any(|o| o.p_super_sly);
        let p_any_market_crash = combine_any(|o| o.p_market_crash);
        let p_any_repossession = combine_any(|o| o.p_repossession);

        if legal.is_empty() {
            return ApexAdvice {
                best_action: Action::EndTurn,
                baseline_utility,
                baseline_win_prob,
                simulations: 0,
                lethal: None,
                top_moves: Vec::new(),
                unseen_count: total,
                threats,
                p_any_jsn,
                p_any_deal_breaker,
                p_any_super_sly,
                p_any_market_crash,
                p_any_repossession,
                opponents,
                explanation: "Game has ended; no legal moves remain.".into(),
            };
        }

        if legal.len() == 1 {
            let a = legal[0];
            return ApexAdvice {
                best_action: a,
                baseline_utility,
                baseline_win_prob,
                simulations: 0,
                lethal: None,
                top_moves: vec![RankedMove {
                    action: a,
                    utility: baseline_utility,
                    win_prob: baseline_win_prob,
                    delta_vs_baseline: 0.0,
                    delta_vs_best: 0.0,
                    visits: 0,
                    is_lethal: false,
                }],
                unseen_count: total,
                threats,
                p_any_jsn,
                p_any_deal_breaker,
                p_any_super_sly,
                p_any_market_crash,
                p_any_repossession,
                opponents,
                explanation: "Only one legal move is available here.".into(),
            };
        }

        let decision = self.decide(state, legal, rng);
        let mut planner = Planner::new(&read);

        // Deduplicated map: edge_key -> (action, score, visits, is_lethal)
        let mut candidates: Vec<(EdgeKey, Action, f64, usize, bool)> = Vec::new();
        let upsert = |cands: &mut Vec<(EdgeKey, Action, f64, usize, bool)>,
                      a: Action,
                      score: f64,
                      visits: usize,
                      is_lethal: bool| {
            let key = edge_key(state, a);
            if let Some(slot) = cands.iter_mut().find(|c| c.0 == key) {
                if visits > slot.3 || (visits == slot.3 && score > slot.2) || a == decision.action {
                    if a == decision.action {
                        slot.1 = a;
                    }
                    slot.2 = slot.2.max(score);
                    slot.3 = slot.3.max(visits);
                    slot.4 |= is_lethal;
                }
            } else {
                cands.push((key, a, score, visits, is_lethal));
            }
        };

        for &(a, visits, mean_u) in &decision.searched {
            if legal.contains(&a) {
                upsert(&mut candidates, a, mean_u, visits, false);
            }
        }
        for &(v, a) in &decision.planned {
            if legal.contains(&a) {
                upsert(&mut candidates, a, v, 0, false);
            }
        }

        // Fill in candidate scores for forced-lethal, SettleDebt, PayDebt, Discard, and Choice phases
        if candidates.len() < 3 {
            match &state.decision {
                PendingDecision::MainTurn if matches!(legal[0], Action::SettleDebt { .. }) => {
                    let hand = &state.players[me].hand;
                    let mut tried: Vec<(CardKind, u8)> = Vec::new();
                    for &a in legal {
                        let Action::SettleDebt { hand_idx, debt_idx } = a else {
                            continue;
                        };
                        let kind = state.catalog[hand[hand_idx as usize] as usize].kind;
                        if tried.contains(&(kind, debt_idx)) {
                            continue;
                        }
                        tried.push((kind, debt_idx));
                        let mut gifted = blind.clone();
                        gifted.step(a);
                        let creditor = gifted.decision_player();
                        let mut worst_mine = baseline_utility;
                        let mut worst_gap = f64::NEG_INFINITY;
                        for r in gifted.legal_actions() {
                            let next = planner.simulate(&gifted, r);
                            let mine = planner.utility(&next);
                            let theirs = utility(&next, creditor, &read);
                            if theirs - mine > worst_gap {
                                worst_gap = theirs - mine;
                                worst_mine = mine;
                            }
                        }
                        upsert(&mut candidates, a, worst_mine, 0, false);
                    }
                }
                PendingDecision::MainTurn => {
                    let extra = planner.root_values(&blind, legal, 6, 120);
                    for (v, a) in extra {
                        if legal.contains(&a) {
                            upsert(&mut candidates, a, v, 0, false);
                        }
                    }
                }
                PendingDecision::RespondJsn { .. } => {
                    if let Some(reply) = planner.respond_jsn(&blind, legal) {
                        upsert(&mut candidates, Action::AcceptEffect, reply.accept, 0, false);
                        upsert(&mut candidates, reply.jsn, reply.play, 0, false);
                    }
                }
                _ => {
                    let mut seen_keys: Vec<EdgeKey> = Vec::new();
                    for &a in legal {
                        let k = edge_key(state, a);
                        if seen_keys.contains(&k) {
                            continue;
                        }
                        seen_keys.push(k);
                        if seen_keys.len() > 18 && a != decision.action {
                            continue;
                        }
                        let v = planner.one_ply(&blind, a);
                        upsert(&mut candidates, a, v, 0, false);
                    }
                }
            }
        }

        // Ensure Apex's selected action is always present and ranked #1
        let best_seen = candidates
            .iter()
            .map(|c| c.2)
            .fold(baseline_utility, f64::max);
        let lethal_best = decision.lethal.filter(|&p| p >= LETHAL_THRESHOLD);
        let chosen_score = if let Some(p) = lethal_best {
            (2.0 * p - 1.0).max(best_seen + 0.01)
        } else {
            let existing = candidates
                .iter()
                .find(|c| c.1 == decision.action)
                .map(|c| c.2)
                .unwrap_or(baseline_utility);
            existing.max(best_seen)
        };
        upsert(&mut candidates, decision.action, chosen_score, 0, lethal_best.is_some());

        candidates.sort_by(|a, b| {
            let a_best = a.1 == decision.action;
            let b_best = b.1 == decision.action;
            b_best
                .cmp(&a_best)
                .then_with(|| b.2.total_cmp(&a.2))
                .then_with(|| b.3.cmp(&a.3))
        });

        let top_u = candidates.first().map(|c| c.2).unwrap_or(baseline_utility);
        let top_moves: Vec<RankedMove> = candidates
            .into_iter()
            .take(3)
            .map(|(_, action, u, visits, is_lethal)| {
                let win_prob = if is_lethal {
                    lethal_best.unwrap_or_else(|| util_to_win_prob(u)).clamp(0.01, 0.999)
                } else {
                    util_to_win_prob(u)
                };
                RankedMove {
                    action,
                    utility: u,
                    win_prob,
                    delta_vs_baseline: u - baseline_utility,
                    delta_vs_best: u - top_u,
                    visits,
                    is_lethal,
                }
            })
            .collect();

        let explanation = build_advice_explanation(
            state,
            me,
            &decision,
            &top_moves,
            p_any_jsn,
            p_any_deal_breaker,
            p_any_super_sly,
            self.mlp.is_some(),
            self.linear.is_some(),
        );

        ApexAdvice {
            best_action: decision.action,
            baseline_utility,
            baseline_win_prob,
            simulations: decision.simulations,
            lethal: decision.lethal,
            top_moves,
            unseen_count: total,
            threats,
            p_any_jsn,
            p_any_deal_breaker,
            p_any_super_sly,
            p_any_market_crash,
            p_any_repossession,
            opponents,
            explanation,
        }
    }
}

fn util_to_win_prob(u: f64) -> f64 {
    ((u + 1.0) * 0.5).clamp(0.01, 0.99)
}

#[allow(clippy::too_many_arguments)]
fn build_advice_explanation(
    state: &GameState,
    me: usize,
    decision: &ApexDecision,
    top_moves: &[RankedMove],
    p_any_jsn: f64,
    p_any_deal_breaker: f64,
    p_any_super_sly: f64,
    has_mlp: bool,
    has_linear: bool,
) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(p) = decision.lethal {
        if p >= LETHAL_THRESHOLD {
            parts.push(format!(
                "Lethal winning line found (~{:.0}% conversion after opponent JSN risk).",
                p * 100.0
            ));
        } else if p > 0.15 {
            parts.push(format!(
                "Aggressive lethal attempt exists (~{:.0}% odds vs unseen JSN).",
                p * 100.0
            ));
        }
    }

    if top_moves.len() >= 2 {
        let gap_wp = (top_moves[0].win_prob - top_moves[1].win_prob) * 100.0;
        let gap_u = top_moves[0].utility - top_moves[1].utility;
        if gap_wp >= 3.0 {
            parts.push(format!(
                "Top line leads #2 by +{gap_wp:.1}% win prob (Δ {gap_u:+.3})."
            ));
        } else {
            parts.push(format!(
                "Close decision: #1 edges #2 by +{gap_wp:.1}% win prob (Δ {gap_u:+.3})."
            ));
        }
    }

    match &state.decision {
        PendingDecision::RespondJsn { .. } => {
            if matches!(decision.action, Action::PlayJsn { .. }) {
                parts.push(format!(
                    "Defend with Just Say No — blocking preserves critical tempo/sets (counter-JSN risk {:.0}%).",
                    p_any_jsn * 100.0
                ));
            } else {
                parts.push(
                    "Hold Just Say No in reserve for game-swinging bombs (Deal Breaker / Super Sly / Repossession)."
                        .into(),
                );
            }
        }
        PendingDecision::PayDebt { amount, paid, .. } => {
            let rem = amount.saturating_sub(*paid);
            parts.push(format!(
                "Optimal payment for ${rem}M remaining protects complete sets and minimizes opponent set progress."
            ));
        }
        PendingDecision::Discard { .. } => {
            parts.push("Discard lowest marginal-value card while keeping JSN, lethal pieces, and high-impact actions.".into());
        }
        PendingDecision::MainTurn if matches!(decision.action, Action::SettleDebt { .. }) => {
            parts.push("No Mercy debt settlement: gift the card that gives the creditor the smallest immediate play.".into());
        }
        _ => {
            let ps = &state.players[me];
            let sets = ps.complete_sets_count(&state.catalog);
            if sets >= 2 && (p_any_deal_breaker >= 0.20 || p_any_super_sly >= 0.20) {
                parts.push(format!(
                    "Caution: with {sets} complete sets, unseen steal risk is elevated (DealBreaker {:.0}%, SuperSly {:.0}%).",
                    p_any_deal_breaker * 100.0,
                    p_any_super_sly * 100.0
                ));
            } else if p_any_jsn >= 0.35 && attack_targets(state, decision.action).contains(&true) {
                parts.push(format!(
                    "Opponent JSN probability is {:.0}% — factor block risk before committing key attacks.",
                    p_any_jsn * 100.0
                ));
            } else if state.ruleset == Ruleset::NoMercy && ps.bank_value(&state.catalog) >= 10 {
                parts.push("In No Mercy, keep banks lean to reduce Unfair Trade / Tax Collector exposure.".into());
            }
        }
    }

    let prior_tag = match (has_mlp, has_linear) {
        (true, true) => "PPO+Linear RL priors",
        (true, false) => "PPO RL prior",
        (false, true) => "Linear-ES prior",
        (false, false) => "calibrated evaluator",
    };
    if decision.simulations > 0 {
        parts.push(format!(
            "Evaluated via {} IS-MCTS rollouts + {prior_tag}.",
            decision.simulations
        ));
    } else {
        parts.push(format!("Evaluated via full-turn expectimax planner + {prior_tag}."));
    }

    parts.join(" ")
}

#[derive(Clone, Debug)]
pub struct OpponentThreat {
    pub seat: usize,
    pub hand_len: usize,
    pub p_jsn: f64,
    pub p_deal_breaker: f64,
    pub p_super_sly: f64,
    pub p_market_crash: f64,
    pub p_repossession: f64,
}

#[derive(Clone, Debug)]
pub struct RankedMove {
    pub action: Action,
    pub utility: f64,
    pub win_prob: f64,
    pub delta_vs_baseline: f64,
    pub delta_vs_best: f64,
    pub visits: usize,
    pub is_lethal: bool,
}

#[derive(Clone, Debug)]
pub struct ApexAdvice {
    pub best_action: Action,
    pub baseline_utility: f64,
    pub baseline_win_prob: f64,
    pub simulations: usize,
    pub lethal: Option<f64>,
    pub top_moves: Vec<RankedMove>,
    pub unseen_count: usize,
    pub threats: crate::search_pro::UnseenThreats,
    pub p_any_jsn: f64,
    pub p_any_deal_breaker: f64,
    pub p_any_super_sly: f64,
    pub p_any_market_crash: f64,
    pub p_any_repossession: f64,
    pub opponents: Vec<OpponentThreat>,
    pub explanation: String,
}

/// Output of `ApexBot::rate_moves`, indexed like the legal actions it was given.
#[derive(Clone, Debug, PartialEq)]
pub struct MoveRatings {
    /// Planner utility in [-1, 1] for the player deciding.
    pub utility: Vec<f64>,
    /// Whether the move got a full look. Only these are precise enough to rank.
    pub deep: Vec<bool>,
    /// First legal move that uses an identical card in the same way.
    pub twin: Vec<usize>,
    /// First move of a line that may win this turn, and its odds.
    pub lethal: Option<(Action, f64)>,
}

fn class_of(classes: &[(EdgeKey, Vec<usize>)], index: usize) -> Option<usize> {
    classes.iter().position(|(_, twins)| twins.contains(&index))
}

/// `edge_key`, extended to cards on the table: two $1M bills in one Bank are the same payment.
pub(crate) fn twin_key(s: &GameState, a: Action) -> EdgeKey {
    let kind = |id: Option<&u16>| id.map(|&id| s.catalog[id as usize].kind);
    let me = &s.players[s.decision_player()];
    match a {
        Action::PayBank { bank_idx } => (Action::PayBank { bank_idx: 0 }, kind(me.bank.get(bank_idx as usize))),
        Action::KeepTaxBank { bank_idx } => (Action::KeepTaxBank { bank_idx: 0 }, kind(me.bank.get(bank_idx as usize))),
        Action::PayProp { color, prop_idx } => {
            (Action::PayProp { color, prop_idx: 0 }, kind(me.sets[color.idx()].get(prop_idx as usize)))
        }
        Action::KeepRepossessionProp { color, prop_idx } => {
            (Action::KeepRepossessionProp { color, prop_idx: 0 }, kind(me.sets[color.idx()].get(prop_idx as usize)))
        }
        _ => edge_key(s, a),
    }
}

fn best_planned(planned: &[(f64, Action)]) -> Option<Action> {
    let mut best: Option<(f64, Action)> = None;
    for &(v, a) in planned {
        if best.is_none_or(|(b, _)| v > b + 1e-9) {
            best = Some((v, a));
        }
    }
    best.map(|(_, a)| a)
}

/// Risk-aware final choice. `moves[0]` is the planner's move. The challenger is the best blend of
/// lower-bounded value and visit share, and replaces it only if its gain over the worlds both
/// moves were tried in clears the margin after subtracting `z` standard errors.
fn select_move(moves: &[RootMove], effort: &Effort) -> Action {
    let planner = &moves[0];
    let total: usize = moves.iter().map(|m| m.returns.len()).sum();
    let rating = |m: &RootMove| {
        let (mean, error) = mean_and_error(m.returns.iter().copied());
        mean - 0.5 * error + 0.05 * m.returns.len() as f64 / total as f64
    };
    let challenger = moves[1..]
        .iter()
        .filter(|m| m.returns.len() >= MIN_PAIRED_SAMPLES)
        .max_by(|a, b| rating(a).total_cmp(&rating(b)));
    let Some(challenger) = challenger else {
        return planner.action;
    };
    if planner.returns.len() < MIN_PAIRED_SAMPLES {
        return planner.action;
    }
    let paired: Vec<f64> = challenger
        .returns
        .iter()
        .zip(&planner.returns)
        .map(|(c, p)| c - p)
        .collect();
    let (gain, error) = mean_and_error(paired.iter().copied());
    if gain - effort.z * error > effort.margin {
        challenger.action
    } else {
        planner.action
    }
}

/// Hidden hands sampled for each search. Every candidate meets the same ones.
pub(crate) const WORLDS: usize = 16;

/// Picks to compare and the worlds they share.
pub(crate) struct Playouts<'a> {
    bot: &'a ApexBot,
    me: usize,
    read: Read,
    /// Each pick's planned turn, with the hand card every move is meant to play.
    lines: Vec<Vec<(Action, Option<u16>)>>,
    worlds: Vec<(GameState, u64)>,
    /// One game per pick and world, as far as it has been played.
    runs: Vec<Vec<Run>>,
}

struct Run {
    world: GameState,
    rng: Rng,
    /// Moves of the planned line already made.
    made: usize,
    on_plan: bool,
    /// Whether the player's turn has ended since the last round.
    left: bool,
}

impl Playouts<'_> {
    /// Plays `picks` on for one more round in the worlds of `span`: until their owner's next turn starts. Then asks
    /// the network, or the planner without one, who is winning. Returns the seat odds, owner first, for each pick
    /// and world. New worlds must come in order.
    pub(crate) fn advance(&mut self, net: Option<&SuphxNet>, picks: &[usize], span: std::ops::Range<usize>) -> Vec<Vec<Vec<f32>>> {
        let me = self.me;
        let n = self.worlds[0].0.num_players;
        let mut legal = Vec::with_capacity(64);
        for w in span.clone() {
            for &k in picks {
                if self.runs[k].len() == w {
                    let (world, seed) = &self.worlds[w];
                    let mut world = world.clone();
                    world.step(self.lines[k][0].0);
                    let left = world.active_player != me;
                    self.runs[k].push(Run { world, rng: Rng::from_seed(*seed), made: 1, on_plan: true, left });
                }
                play_round(&mut self.runs[k][w], &self.lines[k], me, &self.read, &mut legal);
            }
        }
        let ends: Vec<&GameState> = span.flat_map(|w| picks.iter().map(move |&k| (k, w))).map(|(k, w)| &self.runs[k][w].world).collect();
        let mut odds: Vec<Vec<f32>> = ends
            .iter()
            .map(|s| s.winner.map_or(Vec::new(), |won| (0..n).map(|i| ((me + i) % n == won) as u8 as f32).collect()))
            .collect();
        let open: Vec<usize> = (0..ends.len()).filter(|&i| odds[i].is_empty()).collect();
        match net {
            Some(net) => {
                let states: Vec<&GameState> = open.iter().map(|&i| ends[i]).collect();
                open.iter().zip(net.seat_odds(&states, me)).for_each(|(&i, p)| odds[i] = p);
            }
            None => open.iter().for_each(|&i| {
                let p = from_logit(self.bot.win_logit(ends[i], utility(ends[i], me, &self.read))) as f32;
                odds[i] = (0..n).map(|seat| if seat == 0 { p } else { (1.0 - p) / (n - 1) as f32 }).collect();
            }),
        }
        let mut out = vec![Vec::new(); picks.len()];
        odds.into_iter().enumerate().for_each(|(i, p)| out[i % picks.len()].push(p));
        out
    }
}

/// Follows the planned `line` while its cards are still where the plan left them. Every other choice is a quick
/// noisy one. `legal` is scratch space.
fn play_round(run: &mut Run, line: &[(Action, Option<u16>)], me: usize, read: &Read, legal: &mut Vec<Action>) {
    let world = &mut run.world;
    for _ in 0..240 {
        run.left |= world.active_player != me;
        let mine = world.active_player == me && matches!(world.decision, PendingDecision::MainTurn);
        if run.left && mine {
            run.left = false;
            return;
        }
        if world.is_terminal() {
            return;
        }
        world.legal_actions_into(legal);
        if legal.is_empty() {
            return;
        }
        let next = line.get(run.made).filter(|_| mine && run.on_plan);
        run.made += next.is_some() as usize;
        let planned = next.filter(|(a, card)| {
            legal.contains(a) && (!read.profile.fix(FIX_PLAN_CARDS) || action_card(world, *a) == *card)
        });
        run.on_plan &= !mine || planned.is_some();
        let a = planned.map_or_else(|| rollout_policy(world, legal, read, &mut run.rng), |&(a, _)| a);
        world.step(a);
    }
}

impl Bot for ApexBot {
    fn name(&self) -> &str {
        &self.label
    }

    fn choose_action(&self, state: &GameState, legal: &[Action], rng: &mut Rng) -> Action {
        self.decide(state, legal, rng).action
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Setup {
        s: GameState,
    }

    impl Setup {
        fn new(ruleset: Ruleset, num_players: usize) -> Self {
            let mut s = GameState::new(ruleset, num_players, 7);
            s.draw_pile = (0..s.catalog.len() as u16).collect();
            for ps in &mut s.players {
                *ps = PlayerState::new(ruleset);
            }
            Self { s }
        }

        fn take(&mut self, kind: CardKind) -> u16 {
            let cat = &self.s.catalog;
            let pos = self
                .s
                .draw_pile
                .iter()
                .position(|&id| cat[id as usize].kind == kind)
                .expect("card available");
            self.s.draw_pile.remove(pos)
        }

        fn hand(mut self, p: usize, kinds: &[CardKind]) -> Self {
            for &k in kinds {
                let id = self.take(k);
                self.s.players[p].hand.push(id);
            }
            self
        }

        fn set(mut self, p: usize, color: Color, kinds: &[CardKind]) -> Self {
            for &k in kinds {
                let id = self.take(k);
                self.s.players[p].sets[color.idx()].push(id);
            }
            self
        }

        fn bank(mut self, p: usize, values: &[u8]) -> Self {
            for &v in values {
                let id = self.take(CardKind::Money(v));
                self.s.players[p].bank.push(id);
            }
            self
        }

        fn facing(mut self, defender: usize, effect: PendingEffect) -> GameState {
            self.s.active_player = 1;
            self.s.decision = PendingDecision::RespondJsn {
                attacker: 1,
                defender,
                whose_turn: defender,
                jsn_count: 0,
                passed: 0,
                effect,
            };
            self.done()
        }

        fn done(self) -> GameState {
            self.s.verify_invariants().unwrap();
            self.s
        }
    }

    fn natural(c: Color) -> CardKind {
        CardKind::Property(c)
    }

    fn decide(bot: &ApexBot, s: &GameState) -> ApexDecision {
        bot.decide(s, &s.legal_actions(), &mut Rng::from_seed(3))
    }

    #[test]
    fn a_blocked_debt_gift_returns_control_to_the_debtor() {
        let mut s = Setup::new(Ruleset::NoMercy, 2)
            .hand(0, &[CardKind::Yoink, CardKind::Money(2)])
            .done();
        s.players[0].debt_owed_to.push(1);
        s.players[0].debt_chips_available -= 1;
        s.debts_due = 1;
        s.step(Action::SettleDebt { hand_idx: 0, debt_idx: 0 });
        assert_eq!(s.decision_player(), 1);
        let a = s.legal_actions().into_iter().find(|a| matches!(a, Action::PlayYoink { .. })).unwrap();
        assert!(ApexBot::new("coach", 0).blocked_logit(&s, a).is_finite());
    }

    fn variants(simulations: usize) -> [ApexBot; 4] {
        let mlp = || MlpPolicyBot::new_random("mlp", 8, &mut Rng::from_seed(4));
        let linear = || LinearPolicyBot::greedy_prior("linear");
        [
            ApexBot::new("search", simulations),
            ApexBot::new("mlp", simulations).with_mlp(mlp()),
            ApexBot::new("linear", simulations).with_linear(linear()),
            ApexBot::new("hybrid", simulations).with_hybrid(mlp(), linear()),
        ]
    }

    /// Plays random moves and calls `visit` on every state that offers a choice.
    fn walk(ruleset: Ruleset, players: usize, seed: u64, steps: usize, mut visit: impl FnMut(&GameState, &[Action], &mut Rng)) {
        let mut s = GameState::new(ruleset, players, seed);
        let mut rng = Rng::from_seed(seed ^ 0xA5);
        for _ in 0..steps {
            let legal = s.legal_actions();
            if legal.is_empty() {
                return;
            }
            if legal.len() > 1 {
                visit(&s, &legal, &mut rng);
            }
            let a = legal[rng.gen_range(legal.len())];
            s.step(a);
        }
    }

    #[test]
    fn apex_hidden_cards_never_change_the_decision() {
        let bots = variants(8);
        let mut searched = 0;
        for (ruleset, players) in [(Ruleset::Classic, 2), (Ruleset::NoMercy, 2), (Ruleset::NoMercy, 4)] {
            let mut step = 0;
            walk(ruleset, players, 31, 90, |s, legal, rng| {
                step += 1;
                if step % 4 != 0 {
                    return;
                }
                let other = s.determinize(s.decision_player(), rng);
                let hidden = |s: &GameState| {
                    (s.draw_pile.clone(), s.players.iter().map(|p| p.hand.clone()).collect::<Vec<_>>())
                };
                assert_ne!(hidden(s), hidden(&other));
                let bot = &bots[step / 4 % bots.len()];
                let seed = rng.next_u64();
                // Compares every planner and rollout value, not just the move they lead to.
                let [a, b] = [s, &other].map(|s| bot.decide(s, legal, &mut Rng::from_seed(seed)));
                assert_eq!(a, b, "{} {ruleset:?} {players}P {:?}", bot.label, s.decision);
                searched += (a.simulations > 0) as usize;
            });
        }
        assert!(searched >= 10, "only {searched} decisions reached the search");
    }

    #[test]
    fn apex_plays_legally_from_random_positions() {
        let bots = variants(4);
        for (i, ruleset) in [Ruleset::Classic, Ruleset::NoMercy].into_iter().enumerate() {
            let mut s = GameState::new(ruleset, 4, 17 + i as u64);
            let mut rng = Rng::from_seed(2);
            for _ in 0..50 {
                let legal = s.legal_actions();
                if legal.is_empty() {
                    break;
                }
                let a = bots[s.decision_player()].choose_action(&s, &legal, &mut rng);
                assert!(legal.contains(&a));
                s.step(a);
                s.verify_invariants().unwrap();
            }
        }
    }

    #[test]
    fn apex_takes_a_lethal_line_without_searching() {
        let mut s = Setup::new(Ruleset::NoMercy, 2)
            .set(0, Color::Brown, &[natural(Color::Brown); 2])
            .set(0, Color::Utility, &[natural(Color::Utility); 2])
            .set(0, Color::DarkBlue, &[natural(Color::DarkBlue)])
            .hand(0, &[CardKind::Money(5), natural(Color::DarkBlue)])
            .hand(1, &[CardKind::Money(1)])
            .done();
        let d = decide(&ApexBot::new("apex", 64), &s);
        assert_eq!(d.simulations, 0);
        assert!(d.lethal.unwrap() > 0.99);
        s.step(d.action);
        assert_eq!(s.winner, Some(0));
    }

    #[test]
    fn apex_search_effort_depends_on_the_table() {
        let position = |ruleset| {
            Setup::new(ruleset, 2)
                .set(0, Color::Red, &[natural(Color::Red)])
                .hand(0, &[natural(Color::Red), CardKind::Money(3)])
                .hand(1, &[CardKind::Money(1), CardKind::Money(2)])
                .done()
        };
        let bot = ApexBot::new("apex", 8);
        assert_eq!(decide(&bot, &position(Ruleset::Classic)).simulations, 0);
        assert_eq!(decide(&bot, &position(Ruleset::NoMercy)).simulations, 4);
    }

    #[test]
    fn apex_profiles_follow_the_ablations() {
        let duel = ApexProfile::for_table(Ruleset::Classic, 2);
        let lean = ApexProfile::for_table(Ruleset::NoMercy, 2);
        let crowd = ApexProfile::for_table(Ruleset::NoMercy, 4);
        let gain = |p: &ApexProfile, from, to| p.bank.points(to) - p.bank.points(from);
        assert!(gain(&duel, 10, 20) > 2.0 * gain(&lean, 10, 20));
        assert!(gain(&crowd, 9, 16) > 2.0 * gain(&lean, 9, 16));
        assert!(gain(&crowd, 18, 28) < gain(&crowd, 9, 16));
        assert!(duel.jsn_reserve < lean.jsn_reserve && lean.jsn_reserve < crowd.jsn_reserve);
        assert!(crowd.debt_held < lean.debt_held && crowd.debt_held < crowd.debt_held_leader);
        for c in [Color::DarkBlue, Color::Utility, Color::Brown] {
            assert!(duel.progress(c, 2) > duel.progress(Color::Green, 3));
        }
    }

    #[test]
    fn apex_saves_just_say_no_for_bombs_at_a_big_table() {
        let position = |effect| {
            Setup::new(Ruleset::NoMercy, 4)
                .set(0, Color::Brown, &[natural(Color::Brown); 2])
                .set(1, Color::Red, &[natural(Color::Red); 2])
                .bank(0, &[5, 4, 3])
                .hand(0, &[CardKind::JustSayNo, CardKind::Money(1)])
                .facing(0, effect)
        };
        let bot = ApexBot::new("planner", 0);
        let small = position(PendingEffect::ChargeRent { amount: 6 });
        assert_eq!(decide(&bot, &small).action, Action::AcceptEffect);
        let bomb = position(PendingEffect::DealBreaker { color: Color::Brown });
        assert!(matches!(decide(&bot, &bomb).action, Action::PlayJsn { .. }));
    }

    #[test]
    fn apex_spends_just_say_no_on_tempo_in_a_classic_duel() {
        let effect = |s: &Setup| PendingEffect::SlyDeal {
            color: Color::DarkBlue,
            card_id: s.s.players[0].sets[Color::DarkBlue.idx()][0],
        };
        let setup = Setup::new(Ruleset::Classic, 2)
            .set(0, Color::DarkBlue, &[natural(Color::DarkBlue)])
            .set(1, Color::DarkBlue, &[natural(Color::DarkBlue)])
            .hand(0, &[CardKind::JustSayNo, CardKind::Money(1)]);
        let theft = effect(&setup);
        let s = setup.facing(0, theft);
        assert!(matches!(decide(&ApexBot::new("planner", 0), &s).action, Action::PlayJsn { .. }));
    }

    #[test]
    fn apex_payment_matches_brute_force() {
        let mut checked = 0;
        for (ruleset, players, seed) in [(Ruleset::Classic, 2, 5), (Ruleset::NoMercy, 2, 6), (Ruleset::NoMercy, 3, 8)] {
            let profile = ApexProfile::for_table(ruleset, players);
            walk(ruleset, players, seed, 400, |s, _, _| {
                let PendingDecision::PayDebt { payer, creditor, amount, paid } = s.decision else {
                    return;
                };
                let due = (amount - paid) as usize;
                let solver = PaymentSolver::new(&profile, s, payer, creditor);
                let groups: Vec<_> = Color::ALL.iter().map(|&c| (c, solver.group_items(c))).collect();
                let bank = &s.players[payer].bank;
                let props: usize = groups.iter().map(|(_, g)| g.len()).sum();
                if props + bank.len() > 13 {
                    return;
                }
                let value = |id: u16| s.catalog[id as usize].bank_value as usize;
                let loss = |mut bits: u32| -> Option<f64> {
                    let (mut worth, mut cost, mut lost, mut gained) = (0, 0.0, 0, 0);
                    for (c, items) in &groups {
                        let mask = (bits & ((1 << items.len()) - 1)) as u16;
                        bits >>= items.len();
                        if mask != 0 {
                            let g = solver.group_payment(*c, items, mask);
                            worth += g.paid;
                            cost += g.cost;
                            lost += g.lost;
                            gained += g.gained;
                        }
                    }
                    let cash: usize = bank.iter().enumerate().filter(|&(i, _)| bits >> i & 1 == 1).map(|(_, &id)| value(id)).sum();
                    (worth + cash >= due).then(|| {
                        cost + solver.bank_cost(cash as u32, bits.count_ones()) + solver.set_swing(lost, gained)
                    })
                };
                let brute = (1u32..1 << (props + bank.len()))
                    .filter_map(loss)
                    .fold(f64::INFINITY, f64::min);
                let plan = solver.solve(due).unwrap();
                let mut bits = 0u32;
                let mut offset = 0;
                for (_, items) in &groups {
                    for (action, _) in items {
                        bits |= (plan.contains(action) as u32) << offset;
                        offset += 1;
                    }
                }
                for i in 0..bank.len() {
                    bits |= (plan.contains(&Action::PayBank { bank_idx: i as u8 }) as u32) << (offset + i);
                }
                let solved = loss(bits).expect("plan covers the bill");
                assert!((solved - brute).abs() < 1e-6, "{solved} vs {brute} for {plan:?}");
                checked += 1;
            });
        }
        assert!(checked >= 5, "only {checked} payments checked");
    }

    #[test]
    fn apex_payment_never_takes_the_house_from_under_a_hotel() {
        let mut setup = Setup::new(Ruleset::Classic, 2).set(0, Color::Red, &[natural(Color::Red); 3]);
        for kind in [CardKind::House, CardKind::Hotel] {
            let id = setup.take(kind);
            setup.s.players[0].buildings[Color::Red.idx()].push(id);
        }
        let s = setup.done();
        for due in 1..=7 {
            let plan = best_payment(&s, 0, 1, due).unwrap();
            let at = |bld_idx| plan.iter().position(|&a| a == Action::PayBuilding { color: Color::Red, bld_idx });
            if let Some(house) = at(0) {
                assert!(at(1).is_some_and(|hotel| hotel < house), "due {due}: {plan:?}");
            }
        }
    }

    #[test]
    fn apex_payment_protects_sets_and_never_hands_over_the_win() {
        let s = Setup::new(Ruleset::Classic, 2)
            .set(0, Color::DarkBlue, &[natural(Color::DarkBlue); 2])
            .set(0, Color::Green, &[natural(Color::Green)])
            .set(0, Color::Red, &[natural(Color::Red)])
            .set(1, Color::Brown, &[natural(Color::Brown); 2])
            .set(1, Color::Utility, &[natural(Color::Utility); 2])
            .set(1, Color::Red, &[natural(Color::Red); 2])
            .bank(0, &[1])
            .done();
        let green = Action::PayProp { color: Color::Green, prop_idx: 0 };
        assert_eq!(best_payment(&s, 0, 1, 3), Some(vec![green]));
        assert_eq!(best_payment(&s, 0, 1, 60), None);
    }

    #[test]
    fn apex_linear_prior_matches_the_policy() {
        let mut rng = Rng::from_seed(12);
        let weights = (0..crate::linear_policy::LINEAR_DIM).map(|_| rng.next_normal() as f32).collect();
        let policy = LinearPolicyBot::new("linear", weights);
        walk(Ruleset::NoMercy, 3, 9, 200, |s, legal, _| {
            let me = s.decision_player();
            let mut feats = vec![[0.0f32; ACT_DIM]; legal.len()];
            for (f, &a) in feats.iter_mut().zip(legal) {
                encode_action(s, me, a, f);
            }
            if feats.iter().any(|f| f[36] > 0.5) {
                return;
            }
            let scores = linear_scores(&policy, s, me, &feats);
            let chosen = policy.choose_action(s, legal, &mut Rng::from_seed(1));
            let at = legal.iter().position(|&a| a == chosen).unwrap();
            let top = scores.iter().copied().fold(f64::NEG_INFINITY, f64::max);
            assert!(top - scores[at] < 1e-3, "{top} vs {}", scores[at]);
        });
    }

    #[test]
    fn apex_overrides_the_planner_only_beyond_noise() {
        let effort = Effort { simulations: 0, margin: 0.03, z: 1.5 };
        let world = |i: usize| if i % 2 == 0 { 0.4 } else { -0.4 };
        let moves = |edge: &dyn Fn(usize) -> f64| {
            let planner = (0..12).map(world).collect();
            let rival = (0..12).map(|i| world(i) + edge(i)).collect();
            [
                RootMove { action: Action::EndTurn, returns: planner },
                RootMove { action: Action::AcceptEffect, returns: rival },
            ]
        };
        assert_eq!(select_move(&moves(&|_| 0.1), &effort), Action::AcceptEffect);
        assert_eq!(select_move(&moves(&|_| 0.02), &effort), Action::EndTurn);
        assert_eq!(select_move(&moves(&|i| if i == 0 { 1.2 } else { 0.0 }), &effort), Action::EndTurn);
    }

    #[test]
    fn public_memory_tracks_tough_luck_and_forgets_on_exit() {
        let mut s = Setup::new(Ruleset::NoMercy, 2)
            .hand(0, &[CardKind::ToughLuck, CardKind::Money(1)])
            .hand(1, &[CardKind::DealBreaker, CardKind::Money(2), CardKind::Money(3)])
            .done();
        let db_id = s.players[1].hand[0];

        // P0 plays ToughLuck(Action) on P1 -> steals DealBreaker face-up into P0's hand.
        s.step(Action::PlayToughLuck {
            hand_idx: 0,
            target: 1,
            category: CardCategory::Action,
        });
        s.verify_invariants().unwrap();
        assert_eq!(s.public_memory.known_hand[0], vec![db_id]);
        assert!(s.public_memory.known_hand[1].is_empty());
        assert_eq!(s.public_memory.draws_since_no_jsn[1], Some(0));
        assert!(s.public_memory.hard_no_jsn[1]);
        assert_eq!(s.public_memory.draws_since_empty_category[1][CardCategory::Action as usize], Some(0));

        // From P1's perspective, DealBreaker is pinned in P0's known hand and NOT in unseen!
        let b1 = Belief::new(&s, 1);
        assert_eq!(b1.known_hands[0], vec![db_id]);
        assert!(!b1.unseen.contains(&db_id));

        // From P0's perspective, P1 has hard 0.0 JSN probability until P1 draws!
        let b0 = Belief::new(&s, 0);
        assert_eq!(b0.p_has_jsn(1), 0.0);

        // When P0 banks the stolen DealBreaker, PublicMemory forgets it immediately.
        let db_pos = s.players[0].hand.iter().position(|&id| id == db_id).unwrap();
        s.step(Action::BankCard { hand_idx: db_pos as u8 });
        s.verify_invariants().unwrap();
        assert!(s.public_memory.known_hand[0].is_empty());

        // When P0 ends turn, P1 draws 2 cards -> draws_since_no_jsn[1] advances to 2, p_has_jsn > 0!
        s.step(Action::EndTurn);
        assert_eq!(s.public_memory.draws_since_no_jsn[1], Some(2));
        let b0_after = Belief::new(&s, 0);
        assert!(b0_after.p_has_jsn(1) > 0.0);
        assert!(b0_after.p_has_jsn(1) < Belief::with_memory(&s, 0, false).p_has_jsn(1));
    }

    #[test]
    fn public_memory_tracks_declined_bombs_and_has_zero_hidden_info_leakage() {
        // Case A: P1 has NO JSN (fast path in begin_single_target)
        let mut s_no_jsn = Setup::new(Ruleset::NoMercy, 2)
            .set(1, Color::Brown, &[natural(Color::Brown); 2])
            .hand(0, &[CardKind::DealBreaker, CardKind::Money(1)])
            .hand(1, &[CardKind::Money(1), CardKind::Money(2), CardKind::Money(3), CardKind::Money(4)])
            .done();
        s_no_jsn.step(Action::PlayDealBreaker {
            hand_idx: 0,
            target: 1,
            color: Color::Brown,
        });
        assert_eq!(s_no_jsn.public_memory.draws_since_no_jsn[1], Some(0));
        assert!(!s_no_jsn.public_memory.hard_no_jsn[1]);

        // Case B: P1 DOES hold a JSN, receives RespondJsn, and chooses AcceptEffect!
        let mut s_declined = Setup::new(Ruleset::NoMercy, 2)
            .set(1, Color::Brown, &[natural(Color::Brown); 2])
            .hand(0, &[CardKind::DealBreaker, CardKind::Money(1)])
            .hand(1, &[CardKind::JustSayNo, CardKind::Money(2), CardKind::Money(3), CardKind::Money(4)])
            .done();
        s_declined.step(Action::PlayDealBreaker {
            hand_idx: 0,
            target: 1,
            color: Color::Brown,
        });
        assert!(matches!(s_declined.decision, PendingDecision::RespondJsn { .. }));
        s_declined.step(Action::AcceptEffect);

        // Strictly zero hidden-info leakage: PublicMemory is IDENTICAL in both cases!
        assert_eq!(s_no_jsn.public_memory, s_declined.public_memory);

        // Belief v2 sharply lowers P1's JSN probability compared to v1!
        let p_v1 = Belief::with_memory(&s_declined, 0, false).p_has_jsn(1);
        let p_v2 = Belief::with_memory(&s_declined, 0, true).p_has_jsn(1);
        assert!(p_v2 < p_v1 * 0.25, "expected sharp drop: v2={p_v2:.4} vs v1={p_v1:.4}");

        // And ApexBot::decide produces byte-for-byte identical output on both states
        // (even though P1's private hand differs: one holds JSN, one holds Money(1))!
        let bot = ApexBot::new("apex_v2", 12);
        let d_a = bot.decide(&s_no_jsn, &s_no_jsn.legal_actions(), &mut Rng::from_seed(99));
        let d_b = bot.decide(&s_declined, &s_declined.legal_actions(), &mut Rng::from_seed(99));
        assert_eq!(d_a, d_b);

        // Non-bomb (Birthday) does NOT trigger negative-JSN evidence, nor MarketCrash with no complete set.
        let mut s_non_bomb = Setup::new(Ruleset::NoMercy, 2)
            .set(1, Color::Red, &[natural(Color::Red)])
            .hand(0, &[CardKind::MarketCrash])
            .hand(1, &[CardKind::Money(1), CardKind::Money(2)])
            .done();
        s_non_bomb.step(Action::PlayMarketCrash { hand_idx: 0 });
        assert_eq!(s_non_bomb.public_memory.draws_since_no_jsn[1], None);
    }

    #[test]
    fn determinization_pins_known_cards_and_respects_negative_jsn() {
        let mut s = Setup::new(Ruleset::NoMercy, 2)
            .set(0, Color::Brown, &[natural(Color::Brown); 2])
            .hand(0, &[CardKind::ToughLuck, CardKind::Money(5)])
            .hand(1, &[CardKind::JustSayNo, CardKind::DealBreaker, CardKind::Money(1), CardKind::Money(2)])
            .done();
        // P0 steals P1's Action cards (JSN + DealBreaker) via ToughLuck(Action)!
        // First P1 declines JSN (AcceptEffect) so ToughLuck resolves.
        s.step(Action::PlayToughLuck {
            hand_idx: 0,
            target: 1,
            category: CardCategory::Action,
        });
        s.step(Action::AcceptEffect);
        s.verify_invariants().unwrap();
        assert_eq!(s.public_memory.known_hand[0].len(), 2);

        // From P1's perspective, P0 is publicly known to hold that JSN & DealBreaker!
        let read1 = Read::new(&s, 1, ApexProfile::for_table(Ruleset::NoMercy, 2), true);
        assert!((read1.belief.p_has_jsn(0) - 1.0).abs() < 1e-9);
        assert!((read1.set_theft[1] - 1.0).abs() < 1e-9);
        let mut rng = Rng::from_seed(77);
        for _ in 0..30 {
            let w = read1.sample_world(&s, &mut rng);
            w.verify_invariants().unwrap();
            for &kid in &s.public_memory.known_hand[0] {
                assert!(w.players[0].hand.contains(&kid), "known card {kid} must be pinned");
            }
        }

        // From P0's perspective, P1 has hard_no_jsn with 0 draws -> sampled worlds never give P1 a JSN!
        let read0 = Read::new(&s, 0, ApexProfile::for_table(Ruleset::NoMercy, 2), true);
        for _ in 0..50 {
            let w = read0.sample_world(&s, &mut rng);
            w.verify_invariants().unwrap();
            assert!(!w.players[1].has_jsn(&w.catalog));
        }
    }

    #[test]
    fn apex_profile_vec_and_json_round_trip() {
        let dir = std::env::temp_dir().join(format!("md_apex_profile_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        for (ruleset, players) in [
            (Ruleset::Classic, 2),
            (Ruleset::Classic, 4),
            (Ruleset::NoMercy, 2),
            (Ruleset::NoMercy, 4),
        ] {
            let p = ApexProfile::for_table(ruleset, players);
            let v = p.to_vec();
            assert_eq!(v.len(), APEX_PROFILE_DIM);
            assert_eq!(p.with_vec(&v), p);

            let path = dir.join(format!("p_{}_{}p.json", ruleset.name(), players));
            p.save_json(&path).unwrap();
            let loaded = ApexProfile::load_json(&path).unwrap();
            assert_eq!(loaded, p);

            let bot = ApexBot::new("loaded", 0).with_profile_file(&path).unwrap();
            assert_eq!(bot.profile, Some(p));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Seat 0 with `mine` full sets faces a rival with `theirs`, in a three-player game.
    fn race(mine: usize, theirs: usize, turn: u32) -> GameState {
        let mut setup = Setup::new(Ruleset::Classic, 3)
            .set(0, Color::Red, &[natural(Color::Red)])
            .bank(0, &[3])
            .bank(1, &[2])
            .hand(0, &[CardKind::JustSayNo, natural(Color::Red)])
            .hand(1, &[CardKind::Money(1); 3]);
        for c in [Color::Brown, Color::Utility].into_iter().take(mine) {
            setup = setup.set(0, c, &[natural(c); 2]);
        }
        for (c, size) in [(Color::DarkBlue, 2), (Color::Pink, 3)].into_iter().take(theirs) {
            setup = setup.set(1, c, &vec![natural(c); size]);
        }
        setup.s.turn_number = turn;
        setup.done()
    }

    #[test]
    fn apex_situational_weights_act_only_in_their_phase() {
        let score = |profile: &ApexProfile, s: &GameState| {
            points(&blind_state(s, 0), 0, &Read::new(s, 0, profile.clone(), true)).to_bits()
        };
        let mut neutral = ApexProfile::untuned(Ruleset::Classic, 3);
        neutral.near_empty = 0.5;
        let boards = [
            ("level", race(1, 1, 50)),
            ("level", race(2, 2, 50)),
            ("behind", race(1, 2, 50)),
            ("ahead", race(2, 1, 50)),
            ("early", race(0, 0, 1)),
        ];
        for (i, (name, neutral_value, ..)) in SITUATIONAL.into_iter().enumerate() {
            let mut changed = neutral.clone();
            assert_eq!(*changed.situational()[i], neutral_value, "{name}");
            *changed.situational()[i] += 0.5;
            for (phase, s) in &boards {
                let moves = name.starts_with(phase) && name != "behind_jsn_delta";
                assert_eq!(score(&changed, s) != score(&neutral, s), moves, "{name} on a {phase} board");
            }
        }

        let mut eager = neutral.clone();
        eager.behind_jsn_delta = -4.0;
        for (phase, s) in &boards {
            let shift = if *phase == "behind" { -4.0 } else { 0.0 };
            let at = Phase::of(s, 0);
            assert_eq!(eager.jsn_threshold(false, at), neutral.jsn_threshold(false, at) + shift);
            assert_eq!(eager.jsn_threshold(true, at), 10.0);
        }
    }

    #[test]
    fn apex_empty_hand_bonus_while_behind_needs_no_near_empty_share() {
        let behind = Phase::of(&race(1, 2, 50), 0);
        let level = Phase::of(&race(1, 1, 50), 0);
        let mut p = ApexProfile::untuned(Ruleset::Classic, 3);
        p.behind_empty_bonus = 12.0;
        assert_eq!((p.empty_bonus(0, behind), p.empty_bonus(1, behind)), (12.0, 0.0));
        assert_eq!(p.empty_bonus(0, level), 0.0);
        p.behind_empty_bonus = -5.0;
        assert_eq!(p.empty_bonus(0, behind), 0.0);
    }

    #[test]
    fn apex_situational_weights_survive_json_and_default_to_neutral() {
        let dir = std::env::temp_dir().join(format!("md_apex_situational_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("profile.json");
        let base = ApexProfile::untuned(Ruleset::NoMercy, 3);

        let mut tuned = base.clone();
        tuned.fixes = 21;
        tuned.bank_shield = 0.75;
        tuned.feed_penalty = 3.5;
        tuned.turn_urgency = 0.25;
        for (i, slot) in tuned.situational().into_iter().enumerate() {
            *slot += 0.125 * (i + 1) as f64;
        }
        tuned.save_json(&path).unwrap();
        assert_eq!(ApexProfile::load_json(&path).unwrap(), tuned);
        assert_eq!(base.with_vec(&base.to_vec()), base);
        assert_eq!(tuned.with_vec(&tuned.to_vec()), tuned);

        let text = std::fs::read_to_string(&path).unwrap();
        let old: Vec<&str> = text
            .lines()
            .filter(|line| {
                !SITUATIONAL.iter().any(|(name, ..)| line.contains(name))
                    && !["\"fixes\":", "\"bank_shield\":", "\"feed_penalty\":", "\"turn_urgency\":"]
                        .iter()
                        .any(|k| line.contains(k))
            })
            .collect();
        assert_eq!(old.len() + SITUATIONAL.len() + 4, text.lines().count());
        std::fs::write(&path, old.join("\n")).unwrap();
        assert_eq!(ApexProfile::load_json(&path).unwrap(), base);

        std::fs::write(&path, text.replace("\"behind_opp_mult\": 1.25", "\"behind_opp_mult\": 99")).unwrap();
        assert_eq!(ApexProfile::load_json(&path).unwrap().behind_opp_mult, 4.0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn apex_behind_phase_stays_frozen_during_same_turn_planning() {
        let behind = race(1, 2, 50);
        let knocked_down = race(1, 1, 50);
        let mut p = ApexProfile::for_table(Ruleset::Classic, 3);
        p.behind_empty_bonus = 60.0;
        p.near_empty = 0.5;
        let read = Read::new(&behind, 0, p, true);
        let s_stay = points(&blind_state(&behind, 0), 0, &read);
        let s_break = points(&blind_state(&knocked_down, 0), 0, &read);
        assert!(s_break > s_stay, "breaking leader's 2nd set must beat staying behind: {s_break} vs {s_stay}");
    }

    fn with_fixes(ruleset: Ruleset, players: usize, fixes: u32) -> ApexProfile {
        ApexProfile { fixes, ..ApexProfile::for_table(ruleset, players) }
    }

    #[test]
    fn apex_squash_baseline_puts_an_even_position_at_the_fair_win_rate() {
        for players in 2..=MAX_PLAYERS {
            let s = Setup::new(Ruleset::Classic, players).bank(0, &[3]).bank(1, &[2]).done();
            let [off, on] = [0, 2048].map(|fixes| with_fixes(Ruleset::Classic, players, fixes));
            for pts in [-400.0, -30.0, 0.0, 12.5, 400.0] {
                assert_eq!(squash(pts, &s, &off).to_bits(), (0.98 * (pts / SCALE).tanh()).to_bits());
                assert!(squash(pts, &s, &on).abs() < 0.98);
                assert!(squash(pts, &s, &on) < squash(pts + 1.0, &s, &on));
            }
            let fair = 2.0 / players as f64 - 1.0;
            assert!((squash(0.0, &s, &on) - 0.98 * fair).abs() < 1e-12);

            let [low, high] = [&on, &off].map(|p| utility(&s, 0, &Read::new(&s, 0, p.clone(), true)));
            if players == 2 {
                assert_eq!(low.to_bits(), high.to_bits());
            } else {
                assert!(low < high);
                // Winning halfway between the fair rate and a coin flip beats standing still.
                let gamble = 2.0 * (0.5 / players as f64 + 0.25) - 1.0;
                assert!(gamble < squash(0.0, &s, &off) && gamble > squash(0.0, &s, &on));
            }

            let mut drawn = s.clone();
            drawn.is_draw = true;
            let draw = |p: &ApexProfile| utility(&drawn, 0, &Read::new(&s, 0, p.clone(), true));
            assert_eq!(draw(&off), 0.0);
            assert_eq!(draw(&on), squash(0.0, &s, &on));
        }
    }

    fn bill(setup: Setup, amount: u8) -> GameState {
        let mut s = setup.done();
        s.active_player = 1;
        s.decision = PendingDecision::PayDebt { payer: 0, creditor: 1, amount, paid: 0 };
        s
    }

    #[test]
    fn apex_hand_aware_payment_keeps_the_partner_of_a_card_in_hand() {
        let pays = |held: Color, fixes: u32| {
            let s = bill(
                Setup::new(Ruleset::Classic, 2)
                    .set(0, Color::Red, &[natural(Color::Red)])
                    .set(0, Color::Yellow, &[natural(Color::Yellow)])
                    .hand(0, &[natural(held)]),
                3,
            );
            let bot = ApexBot::new("planner", 0).with_profile(with_fixes(Ruleset::Classic, 2, fixes));
            decide(&bot, &s).action
        };
        let red = Action::PayProp { color: Color::Red, prop_idx: 0 };
        let yellow = Action::PayProp { color: Color::Yellow, prop_idx: 0 };
        // Equal on the table, so the table-only solver gives up the first color whatever is held.
        assert_eq!([pays(Color::Red, 0), pays(Color::Yellow, 0)], [red, red]);
        assert_eq!([pays(Color::Red, 4096), pays(Color::Yellow, 4096)], [yellow, red]);
    }

    #[test]
    fn apex_payment_plans_are_legal_distinct_and_led_by_the_solver() {
        let mut checked = 0;
        for (ruleset, players, seed) in [(Ruleset::Classic, 2, 5), (Ruleset::NoMercy, 2, 6), (Ruleset::NoMercy, 3, 8)] {
            let profile = with_fixes(ruleset, players, 4096);
            walk(ruleset, players, seed, 400, |s, legal, _| {
                let PendingDecision::PayDebt { payer, creditor, amount, paid } = s.decision else {
                    return;
                };
                let due = (amount - paid) as usize;
                if s.players[payer].total_payable_value(&s.catalog) as usize <= due {
                    return;
                }
                let solver = PaymentSolver::new(&profile, s, payer, creditor);
                let plans = solver.plans::<PAY_PLANS>(due);
                assert!((1..=PAY_PLANS).contains(&plans.len()));
                assert!(plans.windows(2).all(|w| w[0].0 <= w[1].0));
                assert_eq!(plans[0].0.to_bits(), solver.plans::<1>(due)[0].0.to_bits());
                for (i, (_, plan)) in plans.iter().enumerate() {
                    assert!(plans[..i].iter().all(|(_, other)| other != plan));
                    assert!(legal.contains(&plan[0]), "{plan:?}");
                    let after = after_payment(s, payer, plan);
                    assert!(after.is_terminal() || matches!(after.decision, PendingDecision::MainTurn), "{plan:?}");
                    assert_eq!(after.players[payer].hand, s.players[payer].hand);
                }
                let read = Read::new(s, payer, profile.clone(), true);
                assert!(legal.contains(&reply_policy(&blind_state(s, payer), legal, &read)));
                checked += 1;
            });
        }
        assert!(checked >= 5, "only {checked} payments checked");
    }

    #[test]
    fn apex_hand_aware_payment_takes_the_hotel_before_the_house() {
        let mut setup = Setup::new(Ruleset::Classic, 2).set(0, Color::Red, &[natural(Color::Red); 3]);
        for kind in [CardKind::House, CardKind::Hotel] {
            let id = setup.take(kind);
            setup.s.players[0].buildings[Color::Red.idx()].push(id);
        }
        let s = setup.done();
        let profile = with_fixes(Ruleset::Classic, 2, 4096);
        for due in 1..=7 {
            for (_, plan) in PaymentSolver::new(&profile, &s, 0, 1).plans::<PAY_PLANS>(due) {
                let at = |bld_idx| plan.iter().position(|&a| a == Action::PayBuilding { color: Color::Red, bld_idx });
                if let Some(house) = at(0) {
                    assert!(at(1).is_some_and(|hotel| hotel < house), "due {due}: {plan:?}");
                }
            }
        }
    }

    #[test]
    fn apex_tough_luck_prefers_the_leader() {
        let s = Setup::new(Ruleset::NoMercy, 3)
            .hand(0, &[CardKind::ToughLuck, CardKind::Money(1)])
            .set(1, Color::Brown, &[natural(Color::Brown); 2])
            .set(1, Color::Utility, &[natural(Color::Utility); 2])
            .hand(1, &[CardKind::Money(1), CardKind::Money(2), CardKind::Money(3)])
            .hand(2, &[CardKind::Money(1), CardKind::Money(2), CardKind::Money(3)])
            .done();
        let blind = blind_state(&s, 0);
        let play = |target, category| Action::PlayToughLuck { hand_idx: 0, target, category };
        let values = |fixes: u32, target: u8| {
            let read = Read::new(&s, 0, with_fixes(Ruleset::NoMercy, 3, fixes), true);
            let a = play(target, CardCategory::Action);
            let planned = Planner::new(&read).outcome(&blind, a, &read.belief.jsn).bonus;
            (Tactics::new(&blind, &read).score(a), planned)
        };
        let (even_1, even_2) = (values(0, 1), values(0, 2));
        assert!((even_1.0 - even_2.0).abs() < 1e-9 && (even_1.1 - even_2.1).abs() < 1e-9);
        let (leader, trailer) = (values(8192, 1), values(8192, 2));
        assert!(leader.0 > even_1.0 && even_2.0 > trailer.0);
        assert!(leader.1 > even_1.1 && even_2.1 > trailer.1);

        let off = with_fixes(Ruleset::NoMercy, 3, 0);
        let on = with_fixes(Ruleset::NoMercy, 3, 8192);
        for category in [CardCategory::Money, CardCategory::Property, CardCategory::Action] {
            assert_eq!(off.strip_weight(&s, 1, true, category), 1.0);
            assert_eq!(off.strip_weight(&s, 2, false, category), 1.0);
        }
        let strip = |category| on.strip_weight(&s, 1, true, category);
        assert!(strip(CardCategory::Action) > strip(CardCategory::Property));
        assert_eq!(strip(CardCategory::Property), 1.6);
    }

    #[test]
    fn apex_leader_threat_follows_seat_order_and_missing_cards() {
        let board = |players: usize, leader: usize, sets: usize, close: bool| {
            let mut setup = Setup::new(Ruleset::Classic, players).bank(0, &[3]);
            for (c, size) in [(Color::DarkBlue, 2), (Color::Pink, 3)].into_iter().take(sets) {
                setup = setup.set(leader, c, &vec![natural(c); size]);
            }
            let started = if close { 2 } else { 1 };
            setup.set(leader, Color::Red, &vec![natural(Color::Red); started]).done()
        };
        let score = |s: &GameState, fixes: u32| {
            let read = Read::new(s, 0, with_fixes(Ruleset::Classic, s.num_players, fixes), true);
            points(&blind_state(s, 0), 0, &read)
        };
        for (players, leader, close, urgency) in [
            (2, 1, false, 1.0),
            (2, 1, true, 1.35),
            (3, 1, false, 1.0),
            (3, 1, true, 1.35),
            (3, 2, false, 0.72),
            (3, 2, true, 1.35 * 0.72),
            (4, 3, false, 0.72 * 0.72),
        ] {
            let s = board(players, leader, 2, close);
            let p = with_fixes(Ruleset::Classic, players, 16384);
            let share = p.leader_focus + (1.0 - p.leader_focus) / (players - 1) as f64;
            let drop = score(&s, 0) - score(&s, 16384);
            let expected = share * p.behind_opp_mult * p.opp_two_sets_alarm * urgency;
            assert!((drop - expected).abs() < 1e-9, "{players}P seat {leader}: {drop} vs {expected}");

            let calm = board(players, leader, 1, close);
            assert_eq!(score(&calm, 0).to_bits(), score(&calm, 16384).to_bits());
        }
    }

    #[test]
    fn apex_structural_fixes_never_read_hidden_cards() {
        for (ruleset, players) in [(Ruleset::Classic, 3), (Ruleset::NoMercy, 2), (Ruleset::NoMercy, 4)] {
            let profile = with_fixes(ruleset, players, FIX_PLAN_CARDS * 2 - 1);
            let bot = ApexBot::new("fixed", 6).with_profile(profile);
            let mut step = 0;
            walk(ruleset, players, 43, 80, |s, legal, rng| {
                step += 1;
                if step % 4 != 0 && !matches!(s.decision, PendingDecision::PayDebt { .. }) {
                    return;
                }
                let other = s.determinize(s.decision_player(), rng);
                let seed = rng.next_u64();
                let [a, b] = [s, &other].map(|s| bot.decide(s, legal, &mut Rng::from_seed(seed)));
                assert_eq!(a, b, "{ruleset:?} {players}P {:?}", s.decision);
                assert!(legal.contains(&a.action));
            });
        }
    }

    fn tactic(s: &GameState, me: usize, fixes: u32, a: Action) -> f64 {
        let read = Read::new(s, me, with_fixes(s.ruleset, s.num_players, fixes), true);
        Tactics::new(s, &read).score(a)
    }

    #[test]
    fn go_again_stays_in_view_while_plays_are_left() {
        let s = Setup::new(Ruleset::NoMercy, 2)
            .hand(0, &[natural(Color::Red), CardKind::GoAgain])
            .hand(1, &[CardKind::Money(1)])
            .done();
        assert_eq!(s.plays_left, 3);
        let again = Action::PlayGoAgain { hand_idx: 1 };
        let legal = s.legal_actions();
        for (fixes, seen) in [(0, false), (FIX_GO_AGAIN, true)] {
            let read = Read::new(&s, 0, with_fixes(Ruleset::NoMercy, 2, fixes), true);
            let kept = Planner::new(&read).candidates(&s, &legal, 1, 1);
            assert_eq!(kept.contains(&again), seen);

            let bot = ApexBot::new("planner", 0).with_profile(with_fixes(Ruleset::NoMercy, 2, fixes));
            let games = bot.playouts(&s, &legal, &[legal.iter().position(|&a| a == Action::PlayProperty { hand_idx: 0, color: Color::Red }).unwrap()], 1);
            assert_eq!(matches!(games.lines[0].last(), Some((Action::PlayGoAgain { .. }, _))), seen, "{:?}", games.lines);
        }

        let alone = Setup::new(Ruleset::NoMercy, 2).hand(0, &[CardKind::GoAgain]).done();
        let legal = [Action::EndTurn, Action::PlayGoAgain { hand_idx: 0 }];
        for (fixes, want) in [(0, legal[0]), (FIX_GO_AGAIN, legal[1])] {
            let read = Read::new(&alone, 0, with_fixes(Ruleset::NoMercy, 2, fixes), true);
            for seed in 0..20 {
                assert_eq!(rollout_policy(&alone, &legal, &read, &mut Rng::from_seed(seed)), want);
            }
        }
    }

    #[test]
    fn lethal_search_goes_again_for_the_last_set() {
        for plays in [1, 2] {
            let mut s = Setup::new(Ruleset::NoMercy, 2)
                .set(0, Color::Brown, &[natural(Color::Brown); 2])
                .set(0, Color::Utility, &[natural(Color::Utility); 2])
                .set(0, Color::Red, &vec![natural(Color::Red); 2 - plays as usize])
                .hand(0, &vec![natural(Color::Red); 1 + plays as usize])
                .hand(0, &[CardKind::GoAgain])
                .done();
            s.plays_left = plays;
            let finder = GrandmasterBot::new("lethal");
            assert!(finder.find_lethal_with(&s, false, false).is_none());
            let (_, p) = finder.find_lethal_with(&s, false, true).expect("a line through Go Again");
            assert!(p > 0.999, "{p}");
            let bot = ApexBot::new("planner", 0).with_profile(with_fixes(Ruleset::NoMercy, 2, FIX_GO_AGAIN));
            while s.winner.is_none() && s.active_player == 0 {
                let a = decide(&bot, &s).action;
                s.step(a);
            }
            assert_eq!(s.winner, Some(0));
        }
    }

    #[test]
    fn a_no_that_tough_luck_would_take_is_always_played() {
        let facing = |category| {
            Setup::new(Ruleset::NoMercy, 2)
                .hand(0, &[CardKind::JustSayNo, CardKind::Heist, CardKind::Money(3)])
                .bank(1, &[2])
                .facing(0, PendingEffect::ToughLuck { category })
        };
        let s = facing(CardCategory::Action);
        let legal = s.legal_actions();
        let read = |s: &GameState, fixes| Read::new(s, 0, with_fixes(Ruleset::NoMercy, 2, fixes), true);
        let block = Action::PlayJsn { hand_idx: 0 };
        assert_eq!(reply_policy(&s, &legal, &read(&s, 0)), Action::AcceptEffect);
        assert_eq!(reply_policy(&s, &legal, &read(&s, FIX_LAST_BLOCK)), block);

        let [old, new] = [0, FIX_LAST_BLOCK].map(|fixes| {
            let read = read(&s, fixes);
            Planner::new(&read).respond_jsn(&blind_state(&s, 0), &legal).unwrap()
        });
        assert!(new.play > new.accept && new.play > old.play + 0.012);
        assert_eq!(new.reserve, 0.0);

        let other = facing(CardCategory::Money);
        assert_eq!(reply_policy(&other, &legal, &read(&other, FIX_LAST_BLOCK)), Action::AcceptEffect);
    }

    /// Seat 1 is about to take a third set from seat 0. Every other seat holds one Just Say No.
    fn stolen_win() -> GameState {
        Setup::new(Ruleset::Classic, 4)
            .set(0, Color::DarkBlue, &[natural(Color::DarkBlue); 2])
            .set(1, Color::Brown, &[natural(Color::Brown); 2])
            .set(1, Color::Utility, &[natural(Color::Utility); 2])
            .hand(0, &[CardKind::JustSayNo])
            .hand(1, &[CardKind::JustSayNo])
            .hand(3, &[CardKind::JustSayNo])
            .facing(0, PendingEffect::DealBreaker { color: Color::DarkBlue })
    }

    #[test]
    fn a_bystander_stops_a_winning_deal_breaker_in_playouts() {
        for (fixes, winner) in [(0, Some(1)), (FIX_LAST_BLOCK, None)] {
            let mut s = stolen_win();
            let read = Read::new(&s, 0, with_fixes(Ruleset::Classic, 4, fixes), true);
            settle_replies(&mut s, &read);
            assert_eq!(s.winner, winner);
            // Seats 0 and 1 spent theirs on each other, and seat 3 answered last.
            assert_eq!(s.players[3].hand.is_empty(), winner.is_none());
        }
    }

    #[test]
    fn nobody_undoes_a_block_that_saved_them() {
        let mut s = stolen_win();
        s.players[1].hand.clear();
        s.decision = PendingDecision::RespondJsn {
            attacker: 1,
            defender: 0,
            whose_turn: 0,
            jsn_count: 1,
            passed: 1 << 3,
            effect: PendingEffect::DealBreaker { color: Color::DarkBlue },
        };
        let legal = s.legal_actions();
        let reply = |fixes| reply_policy(&s, &legal, &Read::new(&s, 0, with_fixes(Ruleset::Classic, 4, fixes), true));
        assert!(matches!(reply(0), Action::PlayJsn { .. }));
        assert_eq!(reply(FIX_LAST_BLOCK), Action::AcceptEffect);
    }

    #[test]
    fn an_attacker_without_plays_cannot_answer_a_no() {
        let mut s = Setup::new(Ruleset::Classic, 2)
            .set(0, Color::DarkBlue, &[natural(Color::DarkBlue); 2])
            .set(1, Color::Brown, &[natural(Color::Brown); 2])
            .set(1, Color::Utility, &[natural(Color::Utility); 2])
            .hand(0, &[CardKind::JustSayNo])
            .hand(1, &[CardKind::JustSayNo])
            .facing(0, PendingEffect::DealBreaker { color: Color::DarkBlue });
        let no = s.players[1].hand[0];
        s.public_memory.reveal_in_hand(1, no);
        s.plays_left = 0;
        assert!(!s.can_play_jsn(1));
        let choice = |s: &GameState, fixes| {
            decide(&ApexBot::new("planner", 0).with_profile(with_fixes(Ruleset::Classic, 2, fixes)), s).action
        };
        assert_eq!(choice(&s, 0), Action::AcceptEffect);
        assert_eq!(choice(&s, FIX_FALSE_WINS), Action::PlayJsn { hand_idx: 0 });
    }

    #[test]
    fn moving_a_set_is_not_a_third_set() {
        let brown_blue = CardKind::DualWild(Color::LightBlue, Color::Brown);
        let two_sets = |brown: &[CardKind]| {
            Setup::new(Ruleset::Classic, 2)
                .set(0, Color::Brown, brown)
                .set(0, Color::Utility, &[natural(Color::Utility); 2])
        };
        let s = two_sets(&[natural(Color::Brown), brown_blue])
            .set(0, Color::LightBlue, &[natural(Color::LightBlue); 2])
            .done();
        let flip = Action::FlipWild { from_color: Color::Brown, card_idx: 1, to_color: Color::LightBlue };
        assert!(s.legal_actions().contains(&flip));
        assert!(tactic(&s, 0, 0, flip) > 900.0);
        assert!(tactic(&s, 0, FIX_FALSE_WINS, flip) < 50.0);

        let spare = two_sets(&[natural(Color::Brown), natural(Color::Brown), brown_blue])
            .set(0, Color::LightBlue, &[natural(Color::LightBlue); 2])
            .done();
        let win = Action::FlipWild { from_color: Color::Brown, card_idx: 2, to_color: Color::LightBlue };
        assert!(tactic(&spare, 0, FIX_FALSE_WINS, win) > 900.0);

        let s = two_sets(&[natural(Color::Brown); 2])
            .set(0, Color::Red, &[natural(Color::Red), CardKind::DualWild(Color::Red, Color::Yellow)])
            .set(0, Color::Green, &[natural(Color::Green)])
            .set(1, Color::Red, &[natural(Color::Red)])
            .hand(0, &[CardKind::ForcedDeal])
            .done();
        let swap = |my_color, my_card_idx| Action::PlayForcedDeal {
            hand_idx: 0,
            my_color,
            my_card_idx,
            target: 1,
            target_color: Color::Red,
            target_card_idx: 0,
        };
        for (a, wins) in [(swap(Color::Brown, 0), false), (swap(Color::Red, 1), false), (swap(Color::Green, 0), true)] {
            assert!(s.legal_actions().contains(&a));
            assert!(tactic(&s, 0, 0, a) > 900.0);
            assert_eq!(tactic(&s, 0, FIX_FALSE_WINS, a) > 900.0, wins, "{a:?}");
            let mut next = s.clone();
            next.step(a);
            assert_eq!(next.winner == Some(0), wins, "{a:?}");
        }
    }

    #[test]
    fn playouts_do_not_flip_a_wild_back() {
        let mut s = Setup::new(Ruleset::Classic, 2)
            .set(0, Color::Red, &[CardKind::DualWild(Color::Red, Color::Yellow)])
            .done();
        s.step(Action::FlipWild { from_color: Color::Red, card_idx: 0, to_color: Color::Yellow });
        let legal = s.legal_actions();
        let back = Action::FlipWild { from_color: Color::Yellow, card_idx: 0, to_color: Color::Red };
        let undone = |fixes| {
            let read = Read::new(&s, 0, with_fixes(Ruleset::Classic, 2, fixes), true);
            (0..40).filter(|&seed| rollout_policy(&s, &legal, &read, &mut Rng::from_seed(seed)) == back).count()
        };
        assert!(undone(0) > 0);
        assert_eq!(undone(FIX_FALSE_WINS), 0);
    }

    #[test]
    fn a_plan_stops_when_its_card_has_moved() {
        let s = Setup::new(Ruleset::Classic, 2)
            .set(1, Color::DarkBlue, &[natural(Color::DarkBlue); 2])
            .hand(0, &[CardKind::JustSayNo, CardKind::DealBreaker, CardKind::Money(5), CardKind::DealBreaker])
            .hand(1, &[CardKind::JustSayNo])
            .done();
        let steal = Action::PlayDealBreaker { hand_idx: 1, target: 1, color: Color::DarkBlue };
        let legal = s.legal_actions();
        let pick = legal.iter().position(|&a| a == steal).unwrap();
        let hand = s.players[0].hand.clone();
        for (fixes, banked) in [(0, true), (FIX_PLAN_CARDS, false)] {
            let bot = ApexBot::new("planner", 0).with_profile(with_fixes(Ruleset::Classic, 2, fixes));
            let mut games = bot.playouts(&s, &legal, &[pick], 1);
            assert_eq!(games.lines[0][0], (steal, Some(hand[1])));
            // The plan banks the $5M. Once the Just Say No is spent, that slot holds the second Deal Breaker.
            games.lines[0].truncate(1);
            games.lines[0].push((Action::BankCard { hand_idx: 1 }, Some(hand[2])));
            let mut world = s.clone();
            world.step(steal);
            let mut run = Run { world, rng: Rng::from_seed(5), made: 1, on_plan: true, left: false };
            play_round(&mut run, &games.lines[0], 0, &games.read, &mut Vec::new());
            let world = run.world;
            assert!(world.players[0].sets[Color::DarkBlue.idx()].len() == 2, "the counter lands the steal");
            assert_eq!(world.players[0].bank.contains(&hand[3]), banked);
        }
    }

    #[test]
    fn sweeps_add_up_across_victims() {
        let red = natural(Color::Red);
        let table = |card| {
            Setup::new(Ruleset::NoMercy, 3)
                .set(0, Color::Brown, &[natural(Color::Brown); 2])
                .set(0, Color::Utility, &[natural(Color::Utility); 2])
                .hand(0, &[card])
        };
        let sweep = Action::PlaySuperSlyDeal { hand_idx: 0, color: Color::Red };
        let both = |card| table(card).set(0, Color::Red, &[red]).set(1, Color::Red, &[red]).set(2, Color::Red, &[red]).done();
        let crash = Action::PlayMarketCrash { hand_idx: 0 };
        for (card, a) in [(CardKind::SuperSlyDeal, sweep), (CardKind::MarketCrash, crash)] {
            let s = both(card);
            assert!(s.legal_actions().contains(&a));
            assert!(tactic(&s, 0, 0, a) < 900.0);
            assert!(tactic(&s, 0, FIX_PLAN_CARDS, a) > 900.0);
            let mut next = s.clone();
            next.step(a);
            settle_replies(&mut next, &Read::new(&s, 0, with_fixes(Ruleset::NoMercy, 3, 0), true));
            assert_eq!(next.winner, Some(0));
        }

        let s = table(CardKind::SuperSlyDeal)
            .set(0, Color::DarkBlue, &[natural(Color::DarkBlue)])
            .set(1, Color::Yellow, &[natural(Color::Yellow), CardKind::RainbowWild])
            .done();
        assert!(tactic(&s, 0, 0, sweep) < 900.0);
        assert!(tactic(&s, 0, FIX_PLAN_CARDS, sweep) > 900.0);
        let mut next = s.clone();
        next.step(sweep);
        assert_eq!(next.winner, Some(0));
    }
}
