//! `MDSX2` and `MDSX3` datasets: decisions with the reply search's verdict on every move it played out.
//!
//! Little-endian, no padding. A 32-byte header:
//!
//! | offset | field | type |
//! | --- | --- | --- |
//! | 0 | magic `MDSX2` or `MDSX3` | `[u8; 5]` |
//! | 5 | version, 2 or 3 | `u8` |
//! | 6 | ruleset, 0 Classic, 1 No Mercy | `u8` |
//! | 7 | num_players, 2 to 4 | `u8` |
//! | 8, 12, 16, 20 | obs_dim 256 or 304, act_dim 64, belief_dim 64, flags 0 | `u32` |
//! | 24 | num_samples, 0 if the export did not finish | `u64` |
//!
//! Then `num_samples` records. Each has a 48-byte head:
//!
//! | offset | field | type |
//! | --- | --- | --- |
//! | 0 | game_id | `u32` |
//! | 4 | num_actions `n` | `u16` |
//! | 6 | chosen_idx, the engine's move | `u16` |
//! | 8 | seat | `u8` |
//! | 9 | winner seat, -1 for a draw | `i8` |
//! | 10, 11 | my_sets, max_opp_sets | `u8` |
//! | 12 | turn | `u16` |
//! | 14 | `EXPLORED`, `SEARCHED`, `TIGHT_RACE` | `u16` |
//! | 16, 24 | belief, belief_mask, target `i` in bit `i` | `u64` |
//! | 32 | root_value, uncalibrated win odds after chosen_idx, `seat` first, then clockwise | `[f32; 4]` |
//!
//! and a body of `2 * obs_dim + 147 * n` bytes:
//!
//! | field | type |
//! | --- | --- |
//! | obs, `encode_obs_v2` or `encode_obs_v3` | `[f16; obs_dim]` |
//! | actions, `features::encode_action` | `[[f16; 64]; n]` |
//! | codes, `features_v2::encode_action_codes` | `[[u8; 5]; n]` |
//! | search: mean_q `f32`, se_q `f32`, worlds `u16`, twin_id `u16` | `[12 bytes; n]` |
//! | prior, the network's policy | `[f16; n]` |
//!
//! `mean_q` is the seat's win chance after the network and planner's first choice, plus this move's gain over that
//! choice. `se_q` is the standard error of the gain, so it is 0 for the first choice itself. The gain only compares
//! the `worlds` both moves were played in, for the same number of rounds. Rank moves by `mean_q` within a decision,
//! but read win chances from `root_value`: the sum can leave `0..1`. All three are 0 for moves not searched.
//! `twin_id` is the first row that plays the same as this one.

use super::head_to_head::contender;
use super::*;
use crate::apex::ApexProfile;
use crate::apex_tune::mix_seed;
use crate::features_v2::{encode_action_codes, encode_obs_v2};
use crate::suphx::{capped_keeping, encode_belief_targets, set_counts, write_games, EXPLORED};
use std::{fs, io::Write, time::Instant};

const MAGIC: &[u8; 5] = b"MDSX2";
const VERSION: u8 = 2;
const MAGIC_V3: &[u8; 5] = b"MDSX3";
const VERSION_V3: u8 = 3;
const WINNER_AT: usize = 9;
/// Record flag: at least two moves were played out against each other.
pub const SEARCHED: u16 = 1 << 1;
/// Record flag: the seat and an opponent are both one set from winning.
pub const TIGHT_RACE: u16 = 1 << 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum OpponentKind {
    Mirror,
    Noisy,
    Apex,
    ApexRush,
    ApexFortress,
    ApexPredator,
}

impl OpponentKind {
    fn parse(name: &str) -> Result<Self, String> {
        match name {
            "mirror" => Ok(Self::Mirror),
            "noisy" => Ok(Self::Noisy),
            "apex" => Ok(Self::Apex),
            "apex_rush" => Ok(Self::ApexRush),
            "apex_fortress" => Ok(Self::ApexFortress),
            "apex_predator" => Ok(Self::ApexPredator),
            _ => Err(format!("unknown opponent kind: {name:?}")),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
struct OpponentPool {
    cumulative: Vec<(OpponentKind, f64)>,
}

impl OpponentPool {
    fn mirror() -> Self {
        Self { cumulative: vec![(OpponentKind::Mirror, 1.0)] }
    }

    fn parse(spec: &str) -> Result<Self, String> {
        if spec.trim().is_empty() {
            return Err("opponents list must not be empty".into());
        }
        let mut entries = Vec::new();
        let mut total = 0.0f64;
        for raw in spec.split(',') {
            let entry = raw.trim();
            if entry.is_empty() {
                return Err("empty opponent entry in --opponents".into());
            }
            let (name, weight) = match entry.split_once(':') {
                Some((name, weight_str)) => {
                    let w: f64 = weight_str
                        .trim()
                        .parse()
                        .map_err(|_| format!("invalid opponent weight in {entry:?}"))?;
                    if !w.is_finite() || w <= 0.0 {
                        return Err(format!("opponent weight must be finite and > 0 in {entry:?}"));
                    }
                    (name.trim(), w)
                }
                None => (entry, 1.0),
            };
            entries.push((OpponentKind::parse(name)?, weight));
            total += weight;
        }
        if entries.is_empty() || !total.is_finite() || total <= 0.0 {
            return Err("opponents weights must sum to a finite positive number".into());
        }
        let mut acc = 0.0;
        let mut cumulative = Vec::with_capacity(entries.len());
        for (kind, weight) in entries {
            acc += weight / total;
            cumulative.push((kind, acc));
        }
        if let Some(last) = cumulative.last_mut() {
            last.1 = 1.0;
        }
        Ok(Self { cumulative })
    }

    fn is_pure_mirror(&self) -> bool {
        self.cumulative.iter().all(|&(k, _)| k == OpponentKind::Mirror)
    }

    /// Stratifies clean (`id % 10 < 3`) and non-clean games independently with a 64-bit
    /// golden-ratio sequence so bucket ratios and the 30% clean share hold in every bucket
    /// across small runs and multi-shard `--first-game` offsets.
    fn pick(&self, id: usize) -> OpponentKind {
        if self.cumulative.len() == 1 {
            return self.cumulative[0].0;
        }
        let block = id / 10;
        let rem = id % 10;
        let stream_idx = if rem < 3 { block * 3 + rem } else { block * 7 + (rem - 3) };
        const GOLDEN: u64 = 0x9E37_79B9_7F4A_7C15;
        const INV_U64: f64 = 1.0 / 18_446_744_073_709_551_616.0;
        let u = ((stream_idx as u64).wrapping_add(1).wrapping_mul(GOLDEN) as f64) * INV_U64;
        for &(kind, cutoff) in &self.cumulative {
            if u < cutoff {
                return kind;
            }
        }
        self.cumulative.last().unwrap().0
    }
}

struct OpponentBots {
    apex: ApexBot,
    rush: ApexBot,
    fortress: ApexBot,
    predator: ApexBot,
}

impl OpponentBots {
    fn new(ruleset: Ruleset, players: usize) -> Self {
        let base = ApexProfile::for_table(ruleset, players);
        let clamp = |p: ApexProfile| p.with_vec(&p.to_vec());

        // Rush: empties hand fast for 5-card draws, banks less, pushes sets aggressively.
        let mut rush = base.clone();
        rush.empty_hand_bonus = (rush.empty_hand_bonus + 18.0).min(40.0);
        rush.near_empty = rush.near_empty.max(0.75).min(0.95);
        for (_, slope) in &mut rush.bank.knots {
            *slope *= 0.65;
        }
        rush.bank.tail *= 0.65;
        rush.second_set_exposure = (rush.second_set_exposure * 0.55).clamp(0.2, 3.0);
        rush.second_set_bonus = (rush.second_set_bonus + 8.0).min(40.0);
        rush.hand_value_scale = (rush.hand_value_scale * 0.75).clamp(0.4, 1.8);
        rush.hold[1] = (rush.hold[1] * 0.7).clamp(0.0, 4.0);

        // Fortress/sniper: hoards Just Say No, builds a deeper bank, holds Deal Breakers and steals.
        let mut fortress = base.clone();
        fortress.jsn_hold = (fortress.jsn_hold + 8.0).min(30.0);
        fortress.jsn_reserve = (fortress.jsn_reserve + 5.0).min(28.0);
        for (_, slope) in &mut fortress.bank.knots {
            *slope = (*slope * 1.4).min(4.5);
        }
        fortress.bank.tail = (fortress.bank.tail * 1.4).min(fortress.bank.knots[2].1);
        fortress.second_set_exposure = (fortress.second_set_exposure * 1.4).min(3.0);
        fortress.hand_value_scale = (fortress.hand_value_scale * 1.2).min(1.8);
        fortress.hold[2] = (fortress.hold[2] * 1.75).min(4.0);
        fortress.hold[3] = (fortress.hold[3] * 1.5).min(4.0);
        fortress.empty_hand_bonus = (fortress.empty_hand_bonus * 0.4).clamp(0.0, 40.0);

        // Predator: aggressively disrupts opponents with attacks, steals, rents, and debt chips.
        let mut predator = base;
        predator.opp_table_weight = (predator.opp_table_weight * 1.45).clamp(0.3, 1.6);
        predator.opp_two_sets_alarm = (predator.opp_two_sets_alarm + 12.0).min(40.0);
        predator.leader_focus = predator.leader_focus.max(0.88).min(1.0);
        predator.debt_held = (predator.debt_held + 8.0).min(30.0);
        predator.debt_held_leader = (predator.debt_held_leader + 10.0).min(32.0);
        predator.hold[2] = (predator.hold[2] * 0.6).clamp(0.0, 4.0);
        predator.hold[3] = (predator.hold[3] * 0.6).clamp(0.0, 4.0);
        predator.hold[5] = (predator.hold[5] * 0.65).clamp(0.0, 4.0);
        predator.hold[6] = (predator.hold[6] * 0.65).clamp(0.0, 4.0);
        predator.hold[7] = (predator.hold[7] * 0.55).clamp(0.0, 4.0);
        predator.jsn_reserve = (predator.jsn_reserve * 0.5).clamp(0.0, 28.0);

        Self {
            apex: ApexBot::new("apex", 0),
            rush: ApexBot::new("apex_rush", 0).with_profile(clamp(rush)),
            fortress: ApexBot::new("apex_fortress", 0).with_profile(clamp(fortress)),
            predator: ApexBot::new("apex_predator", 0).with_profile(clamp(predator)),
        }
    }

    fn get(&self, kind: OpponentKind) -> Option<&ApexBot> {
        match kind {
            OpponentKind::Apex => Some(&self.apex),
            OpponentKind::ApexRush => Some(&self.rush),
            OpponentKind::ApexFortress => Some(&self.fortress),
            OpponentKind::ApexPredator => Some(&self.predator),
            OpponentKind::Mirror | OpponentKind::Noisy => None,
        }
    }
}

fn make_alone_bot(bot: &DealFishBot, study_worlds: usize) -> DealFishBot {
    let mut apex = ApexBot::new(bot.apex.label.clone(), bot.apex.simulations)
        .with_public_memory(bot.apex.use_public_memory);
    apex.max_tree_depth = bot.apex.max_tree_depth;
    apex.exploration = bot.apex.exploration;
    apex.root_width = bot.apex.root_width;
    apex.plan_budget = bot.apex.plan_budget;
    apex.profile = bot.apex.profile.clone();
    let mut copy = DealFishBot::new(bot.label.clone(), bot.net.clone(), apex);
    copy.up = bot.up;
    copy.up.gumbel_halving = false;
    copy.up.worlds = (study_worlds.min(bot.up.worlds.0).max(2), study_worlds);
    copy
}

fn can_reuse_eval(state: &GameState, legal: &[Action], eval: &SuphxEval) -> bool {
    let flips_separated = (state.ruleset, state.num_players) == (Ruleset::Classic, 2)
        && legal.iter().any(|a| matches!(a, Action::FlipWild { .. }));
    !flips_separated
        && eval.action_probs.len() == legal.len()
        && eval.action_logits.iter().all(|v| v.is_finite())
}

struct Export {
    /// The shard format is independent of the network playing the game.
    v3: bool,
    seed: u64,
    first_game: usize,
    /// Enables opening sampling and sets the chance of trying a close second on a reaction.
    eps: f64,
    max_actions: usize,
    /// 0 keeps the bot's default world count for unsearched decisions; 2..=64 overrides it.
    study_worlds: usize,
    opponents: OpponentPool,
}

fn bits(targets: &[f32]) -> u64 {
    targets.iter().enumerate().fold(0, |word, (i, &x)| word | ((x > 0.5) as u64) << i)
}

fn put_half(bytes: &mut Vec<u8>, values: &[f32]) {
    bytes.extend(values.iter().flat_map(|&x| f32_to_f16(x).to_le_bytes()));
}

fn valid_shortlist(study: &Study) -> bool {
    (1..=HALVING_CANDIDATES).contains(&study.picks.len())
        && study.picks.len() == study.gains.len()
        && study.gains.iter().all(|(gain, error)| gain.is_finite() && error.is_finite())
}

fn sample_study(study: &Study, temperature: f64, rng: &mut Rng) -> Option<usize> {
    if !valid_shortlist(study) {
        return None;
    }
    let max = study.gains.iter().map(|g| g.0).fold(f64::NEG_INFINITY, f64::max);
    let mut weights = [0.0; HALVING_CANDIDATES];
    for (w, &(gain, _)) in weights.iter_mut().zip(&study.gains) {
        *w = ((gain - max) / temperature).exp();
    }
    let mut draw = rng.next_f64() * weights.iter().sum::<f64>();
    for (&i, w) in study.picks.iter().zip(weights) {
        draw -= w;
        if draw < 0.0 {
            return Some(i);
        }
    }
    None
}

/// Each gain differs from mean_q by the same constant, which cancels in the softmax.
/// An invalid search leaves the engine's pick in place without spending a random draw.
fn sample_opening(study: &Study, rng: &mut Rng) -> Option<usize> {
    const TEMPERATURE: f64 = 0.03;
    sample_study(study, TEMPERATURE, rng)
}

fn is_reaction(state: &GameState, legal: &[Action]) -> bool {
    // Settling a Debt Chip is a mandatory choice at the start of MainTurn.
    matches!(state.decision, PendingDecision::RespondJsn { .. } | PendingDecision::PayDebt { .. })
        || matches!(legal.first(), Some(Action::SettleDebt { .. }))
}

fn play(state: &GameState, legal: &[Action], rating: &Rating, eps: f64, rng: &mut Rng) -> usize {
    let best = rating.best;
    if eps == 0.0 || rating.lethal.is_some() {
        return best;
    }
    let reaction = is_reaction(state, legal);
    if reaction {
        if rng.next_f64() >= eps {
            return best;
        }
    } else if !matches!(state.decision, PendingDecision::MainTurn) || !(1..=8).contains(&state.turn_number) {
        return best;
    }
    if matches!(state.decision, PendingDecision::MainTurn) && state.winning_flip().is_some() {
        return best;
    }

    let (second, gap) = if let Some(study) = &rating.study {
        if !reaction {
            return sample_opening(study, rng).unwrap_or(best);
        }
        if !valid_shortlist(study) {
            return best;
        }
        let scores = || study.picks.iter().copied().zip(study.gains.iter().map(|g| g.0));
        let Some((_, first)) = scores().find(|&(i, _)| i == best) else { return best };
        let Some((i, q)) = scores().filter(|&(i, _)| i != best).max_by(|a, b| a.1.total_cmp(&b.1)) else { return best };
        (i, (first - q).abs())
    } else {
        let others = (0..legal.len()).filter(|&i| rating.twin[i] == i && i != best && !state.retraces(legal[i]));
        let Some(i) = others.max_by(|&a, &b| rating.move_wp[a].total_cmp(&rating.move_wp[b])) else { return best };
        (i, rating.win_prob - rating.move_wp[i])
    };
    let take_second = if reaction { gap <= 0.06 } else { rng.gen_range(2) == 1 };
    if take_second { second } else { best }
}

fn play_noisy(state: &GameState, legal: &[Action], rating: &Rating, rng: &mut Rng) -> usize {
    const TEMPERATURE: f64 = 0.05;
    const CLOSE_REACTION_GAP: f64 = 0.08;
    let best = rating.best;
    if rating.lethal.is_some() {
        return best;
    }
    let reaction = is_reaction(state, legal);
    if !reaction
        && (!matches!(state.decision, PendingDecision::MainTurn)
            || !(1..=12).contains(&state.turn_number)
            || state.winning_flip().is_some())
    {
        return best;
    }
    if let Some(study) = &rating.study {
        if !valid_shortlist(study) {
            return best;
        }
        if reaction {
            let scores = || study.picks.iter().copied().zip(study.gains.iter().map(|g| g.0));
            let Some((_, first)) = scores().find(|&(i, _)| i == best) else { return best };
            let Some((_, q)) = scores().filter(|&(i, _)| i != best).max_by(|a, b| a.1.total_cmp(&b.1)) else { return best };
            if (first - q).abs() > CLOSE_REACTION_GAP {
                return best;
            }
        }
        return sample_study(study, TEMPERATURE, rng).unwrap_or(best);
    }
    let others = (0..legal.len()).filter(|&i| rating.twin[i] == i && i != best && !state.retraces(legal[i]));
    let Some(second) = others.max_by(|&a, &b| rating.move_wp[a].total_cmp(&rating.move_wp[b])) else {
        return best;
    };
    let gap = (rating.win_prob - rating.move_wp[second]).max(0.0);
    if reaction && gap > CLOSE_REACTION_GAP {
        return best;
    }
    let p_second = 1.0 / (1.0 + (gap / TEMPERATURE).exp());
    if rng.next_f64() < p_second { second } else { best }
}

impl Export {
    /// Keep the engine's choice and root value as the targets even when the game takes another line.
    #[cfg(test)]
    fn record(&self, bot: &DealFishBot, state: &GameState, legal: &[Action], rating: &Rating, bytes: &mut Vec<u8>) {
        let local_alone = (self.study_worlds > 0).then(|| make_alone_bot(bot, self.study_worlds));
        self.record_with(bot, local_alone.as_ref(), state, legal, rating, true, bytes);
    }

    fn record_with(
        &self,
        bot: &DealFishBot,
        alone_bot: Option<&DealFishBot>,
        state: &GameState,
        legal: &[Action],
        rating: &Rating,
        reuse_eval: bool,
        bytes: &mut Vec<u8>,
    ) {
        let net = bot.net.as_deref().expect("the exporter needs a network");
        let seat = state.decision_player();
        let pick = rating.best;
        let study_bot = alone_bot.unwrap_or(bot);
        let alone;
        let study = match rating.study.as_ref().filter(|s| valid_shortlist(s)) {
            Some(study) => study,
            None => {
                alone = study_bot.study_alone(state, legal, pick);
                &alone
            }
        };
        let searched = study.picks.len() > 1;
        let mut seen = vec![None; legal.len()];
        let lead = study.odds(0)[0];
        for (k, &i) in study.picks.iter().enumerate() {
            seen[i] = Some((lead + study.gains[k].0, study.gains[k].1, study.shared[k]));
        }
        let mut root = [0.0f32; 4];
        let odds = match study.picks.iter().position(|&i| i == pick) {
            Some(k) => study.odds(k),
            None => study_bot.study_alone(state, legal, pick).odds(0),
        };
        let total = odds.iter().sum::<f64>().max(1.0) * (1.0 + 1e-6);
        root.iter_mut().zip(odds).for_each(|(x, p)| *x = (p / total) as f32);

        let must: Vec<usize> = (0..legal.len()).filter(|&i| i == pick || seen[i].is_some()).collect();
        let kept = capped_keeping(legal, self.max_actions, &must);
        let row_of = |i: usize| kept.iter().position(|&j| j == i).unwrap();
        let (mine, rival) = set_counts(state, seat);
        let (mut belief, mut mask) = ([0.0; BELIEF_DIM], [0.0; BELIEF_DIM]);
        encode_belief_targets(state, seat, &mut belief, &mut mask);
        let tight = DealFishBot::tight_race(state, seat);

        bytes.extend([0; 4]);
        bytes.extend((kept.len() as u16).to_le_bytes());
        bytes.extend((row_of(pick) as u16).to_le_bytes());
        bytes.extend([seat as u8, 0, mine, rival]);
        bytes.extend((state.turn_number as u16).to_le_bytes());
        bytes.extend((searched as u16 * SEARCHED | tight as u16 * TIGHT_RACE).to_le_bytes());
        bytes.extend(bits(&belief).to_le_bytes());
        bytes.extend(bits(&mask).to_le_bytes());
        bytes.extend(root.iter().flat_map(|x| x.to_le_bytes()));

        if self.v3 {
            let mut obs = [0.0; OBS_DIM_V3];
            encode_obs_v3(state, seat, &mut obs);
            put_half(bytes, &obs);
        } else {
            let mut obs = [0.0; OBS_DIM];
            encode_obs_v2(state, seat, &mut obs);
            put_half(bytes, &obs);
        }
        let mut row = [0.0; ACT_DIM];
        for &i in &kept {
            encode_action(state, seat, legal[i], &mut row);
            put_half(bytes, &row);
        }
        kept.iter().for_each(|&i| bytes.extend(encode_action_codes(state, seat, legal[i])));
        for &i in &kept {
            let (mean, error, worlds) = seen[i].unwrap_or((0.0, 0.0, 0));
            let twin = kept.iter().position(|&j| rating.twin[j] == rating.twin[i]).unwrap();
            bytes.extend((mean as f32).to_le_bytes());
            bytes.extend((error as f32).to_le_bytes());
            bytes.extend((worlds as u16).to_le_bytes());
            bytes.extend((twin as u16).to_le_bytes());
        }
        let fallback;
        let probs: &[f32] = match rating.eval.as_ref().filter(|e| reuse_eval && can_reuse_eval(state, legal, e)) {
            Some(eval) => &eval.action_probs,
            None => {
                fallback = net.evaluate(state, seat, legal).action_probs;
                &fallback
            }
        };
        let mass: f32 = kept.iter().map(|&i| probs[i]).sum();
        put_half(bytes, &kept.iter().map(|&i| probs[i] / mass.max(1e-9)).collect::<Vec<_>>());
    }

    /// Plays one game and returns its records with their count.
    fn game(
        &self,
        bot: &DealFishBot,
        alone_bot: Option<&DealFishBot>,
        opponents: Option<&OpponentBots>,
        reuse_eval: bool,
        index: usize,
    ) -> (u64, Vec<u8>) {
        let net = bot.net.as_deref().expect("the exporter needs a network");
        let id = self.first_game + index;
        let eps = if id % 10 < 3 { 0.0 } else { self.eps };
        let opponent = self.opponents.pick(id);
        let hero_seat = id % net.num_players;
        let mut explorer = Rng::from_seed(mix_seed(self.seed, 2, id as u64));
        let mut opp_rng = (opponent != OpponentKind::Mirror).then(|| Rng::from_seed(mix_seed(self.seed, 4, id as u64)));
        let mut state = GameState::new(net.ruleset, net.num_players, mix_seed(self.seed, 1, id as u64));
        let mut bytes = Vec::new();
        let mut starts = Vec::new();
        loop {
            let legal = state.legal_actions();
            if legal.len() < 2 {
                let Some(&forced) = legal.first() else { break };
                state.step(forced);
                continue;
            }
            let rating = bot.rate(&state, &legal, &[]);
            let pick = rating.best;
            let seat = state.decision_player();
            let played = if opponent == OpponentKind::Mirror || seat == hero_seat {
                play(&state, &legal, &rating, eps, &mut explorer)
            } else {
                let rng = opp_rng.as_mut().unwrap();
                match opponent {
                    OpponentKind::Mirror => unreachable!(),
                    OpponentKind::Noisy => play_noisy(&state, &legal, &rating, rng),
                    _ => {
                        let action = opponents
                            .expect("non-mirror games need opponent bots")
                            .get(opponent)
                            .unwrap()
                            .choose_action(&state, &legal, rng);
                        legal.iter().position(|&a| a == action).unwrap_or(pick)
                    }
                }
            };
            let start = bytes.len();
            self.record_with(bot, alone_bot, &state, &legal, &rating, reuse_eval, &mut bytes);
            starts.push(start);
            bytes[start..start + 4].copy_from_slice(&(id as u32).to_le_bytes());
            bytes[start + 14] |= (played != pick) as u8 * EXPLORED as u8;
            state.step(legal[played]);
        }
        let winner = state.winner.map_or(-1, |w| w as i8);
        starts.iter().for_each(|&start| bytes[start + WINNER_AT] = winner as u8);
        (starts.len() as u64, bytes)
    }

    fn write(&self, bot: &DealFishBot, games: usize, threads: usize, out: &str) -> std::io::Result<u64> {
        self.write_inner(bot, games, threads, out, true)
    }

    fn write_inner(
        &self,
        bot: &DealFishBot,
        games: usize,
        threads: usize,
        out: &str,
        reuse_eval: bool,
    ) -> std::io::Result<u64> {
        let net = bot.net.as_deref().expect("the exporter needs a network");
        let (magic, version, dim) = if self.v3 { (MAGIC_V3, VERSION_V3, OBS_DIM_V3) } else { (MAGIC, VERSION, OBS_DIM) };
        let mut header = magic.to_vec();
        header.extend([version, net.ruleset as u8, net.num_players as u8]);
        header.extend([dim as u32, ACT_DIM as u32, BELIEF_DIM as u32, 0].iter().flat_map(|x| x.to_le_bytes()));
        header.extend(0u64.to_le_bytes());
        let mut file = fs::File::create(out)?;
        file.write_all(&header)?;
        let alone_bot = (self.study_worlds > 0).then(|| make_alone_bot(bot, self.study_worlds));
        let opponents = (!self.opponents.is_pure_mirror()).then(|| OpponentBots::new(net.ruleset, net.num_players));
        write_games(&mut file, games, threads, |index| {
            self.game(bot, alone_bot.as_ref(), opponents.as_ref(), reuse_eval, index)
        })
    }
}

pub fn run_export(args: &[String]) -> Result<(), String> {
    let usage = "export-gen2 <classic|no_mercy> <2..4> <games> <threads> <out> --model m.mdsw [--v3] [--engine gen2] [--seed 20261228] [--first-game 0] [--eps 0.05] [--max-actions 128] [--study-worlds 0] [--opponents mirror]";
    let [ruleset, players, games, threads, out, flags @ ..] = args else {
        return Err(usage.into());
    };
    fn number<T: std::str::FromStr>(text: &str) -> Result<T, String> {
        text.parse().map_err(|_| format!("not a valid number: {text}"))
    }
    let ruleset = Ruleset::from_str(ruleset).ok_or(usage)?;
    let (players, games, threads): (usize, usize, usize) = (number(players)?, number(games)?, number(threads)?);
    let mut export = Export {
        v3: false,
        seed: 20_261_228,
        first_game: 0,
        eps: 0.05,
        max_actions: 128,
        study_worlds: 0,
        opponents: OpponentPool::mirror(),
    };
    let (mut model, mut engine) = (None, "gen2");
    let mut flags = flags.iter();
    while let Some(flag) = flags.next() {
        if flag == "--v3" {
            export.v3 = true;
            continue;
        }
        let value = flags.next().ok_or(usage)?;
        match flag.as_str() {
            "--model" => model = Some(value),
            "--engine" => engine = value,
            "--seed" => export.seed = number(value)?,
            "--first-game" => export.first_game = number(value)?,
            "--eps" => export.eps = number(value)?,
            "--max-actions" => export.max_actions = number(value)?,
            "--study-worlds" => {
                let worlds: usize = number(value)?;
                if worlds != 0 && !(2..=64).contains(&worlds) {
                    return Err(format!("--study-worlds must be 0 or in 2..=64, got {worlds}"));
                }
                export.study_worlds = worlds;
            }
            "--opponents" => export.opponents = OpponentPool::parse(value)?,
            _ => return Err(usage.into()),
        }
    }
    let in_range = games > 0
        && export.first_game.checked_add(games).is_some_and(|end| end <= u32::MAX as usize)
        && (0.0..=1.0).contains(&export.eps)
        && (CANDIDATES + 1..=u16::MAX as usize).contains(&export.max_actions);
    let Some(path) = model.filter(|_| in_range) else {
        return Err(usage.into());
    };
    let bytes = fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    let net = Arc::new(SuphxNet::from_bytes(&bytes).map_err(|e| format!("{path}: {e}"))?);
    if (net.ruleset, net.num_players) != (ruleset, players) {
        return Err(format!("{path}: model does not match {ruleset:?} {players}p"));
    }
    let bot = contender(engine, &net)?.bot;
    if bot.up.gumbel_halving && export.max_actions < HALVING_CANDIDATES {
        return Err(format!("halving requires --max-actions >= {HALVING_CANDIDATES}"));
    }
    let start = Instant::now();
    let samples = export.write(&bot, games, threads, out).map_err(|e| format!("{out}: {e}"))?;
    let elapsed = start.elapsed().as_secs_f64();
    println!(
        "{{\"games\":{games},\"samples\":{samples},\"elapsed_s\":{elapsed:.3},\"samples_per_s\":{:.1}}}",
        samples as f64 / elapsed.max(1e-9)
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::suphx_net::tests::{synthetic_model, synthetic_v3};

    const HEAD: usize = 48;

    fn default_export(v3: bool, seed: u64, first_game: usize, eps: f64, max_actions: usize) -> Export {
        Export { v3, seed, first_game, eps, max_actions, study_worlds: 0, opponents: OpponentPool::mirror() }
    }

    fn half(bytes: &[u8]) -> f32 {
        f16_to_f32(u16::from_le_bytes([bytes[0], bytes[1]]))
    }

    fn word(bytes: &[u8]) -> usize {
        u16::from_le_bytes([bytes[0], bytes[1]]) as usize
    }

    fn float(bytes: &[u8]) -> f32 {
        f32::from_le_bytes(bytes[..4].try_into().unwrap())
    }

    struct ShardStats {
        samples: u64,
        searched: usize,
        explored: usize,
        unsearched_worlds: Vec<usize>,
    }

    fn verify_shard(
        bytes: &[u8],
        v3: bool,
        ruleset: Ruleset,
        players: usize,
        cap: usize,
        game_ids: std::ops::Range<usize>,
    ) -> ShardStats {
        let (magic, version, obs_dim) = if v3 { (MAGIC_V3, VERSION_V3, OBS_DIM_V3) } else { (MAGIC, VERSION, OBS_DIM) };
        assert_eq!(bytes[..8], [&magic[..], &[version, ruleset as u8, players as u8]].concat());
        let dims: Vec<usize> = bytes[8..24].chunks(4).map(word).collect();
        assert_eq!(dims, [obs_dim, ACT_DIM, BELIEF_DIM, 0]);
        let samples = u64::from_le_bytes(bytes[24..32].try_into().unwrap());
        let (mut at, mut count, mut searched, mut explored) = (32, 0u64, 0, 0);
        let mut unsearched_worlds = Vec::new();
        while at < bytes.len() {
            let head = &bytes[at..at + HEAD];
            let game_id = u32::from_le_bytes(head[..4].try_into().unwrap()) as usize;
            let (n, chosen) = (word(&head[4..]), word(&head[6..]));
            assert!(game_ids.contains(&game_id) && (2..=cap).contains(&n) && chosen < n);
            assert!((head[8] as usize) < players && (head[9] as i8) < players as i8);
            let root: Vec<f32> = head[32..].chunks(4).map(float).collect();
            let sum: f32 = root.iter().sum();
            assert!(root.iter().all(|&p| p >= 0.0) && sum <= 1.0 && sum > 0.99, "{root:?}");
            assert!(root[players..].iter().all(|&p| p == 0.0));
            let codes = &bytes[at + HEAD + 2 * obs_dim + 2 * ACT_DIM * n..];
            assert!(codes[..5 * n].chunks(5).all(|c| c[1] < 11 && c[2] < 11 && c[3] < 32));
            let search: Vec<&[u8]> = codes[5 * n..17 * n].chunks(12).collect();
            let tried = search.iter().filter(|row| word(&row[8..]) > 0).count();
            let flags = word(&head[14..]) as u16;
            assert_eq!(flags & SEARCHED != 0, tried > 1);
            let chosen_worlds = word(&search[chosen][8..]);
            assert!(chosen_worlds > 1);
            if tried == 1 {
                unsearched_worlds.push(chosen_worlds);
                assert!((float(search[chosen]) - root[0]).abs() < 1e-4);
            }
            let leads = |row: &&&[u8]| word(&row[8..]) > 0 && float(&row[4..]) == 0.0;
            assert!(search.iter().any(|row| leads(&row)));
            for (i, row) in search.iter().enumerate() {
                let twin = word(&row[10..]);
                assert!(twin <= i && word(&search[twin][10..]) == twin);
                assert!((-1.0..=2.0).contains(&float(row)) && (0.0..=1.0).contains(&float(&row[4..])));
            }
            let prior: f32 = codes[17 * n..19 * n].chunks(2).map(half).sum();
            assert!((prior - 1.0).abs() < 0.01, "{prior}");
            searched += (flags & SEARCHED != 0) as usize;
            explored += (flags & EXPLORED != 0) as usize;
            count += 1;
            at += HEAD + 2 * obs_dim + 147 * n;
        }
        assert_eq!((at, count), (bytes.len(), samples));
        ShardStats { samples, searched, explored, unsearched_worlds }
    }

    #[test]
    fn adaptive_records_keep_each_paired_prefix_and_the_selected_move() {
        let net = SuphxNet::from_bytes(&synthetic_v3(Ruleset::NoMercy, 2, Quant::F32, 3)).unwrap();
        let bot = contender("gen2+adaptive", &Arc::new(net)).unwrap().bot;
        let export = default_export(true, 5, 0, 0.0, 128);
        let state = GameState::new(Ruleset::NoMercy, 2, 29);
        let legal = state.legal_actions();
        let rating = bot.rate(&state, &legal, &[]);
        let study = rating.study.as_ref().unwrap();
        assert!(valid_shortlist(study) && study.picks.contains(&rating.best));
        let mut bytes = Vec::new();
        export.record(&bot, &state, &legal, &rating, &mut bytes);
        assert_eq!(word(&bytes[6..]), rating.best);
        assert_ne!(word(&bytes[14..]) & SEARCHED as usize, 0);
        let rows = &bytes[HEAD + 2 * OBS_DIM_V3 + (2 * ACT_DIM + CODE_DIM) * legal.len()..];
        for (k, &i) in study.picks.iter().enumerate() {
            let row = &rows[12 * i..];
            assert_eq!(float(row), (study.odds(0)[0] + study.gains[k].0) as f32);
            assert_eq!(float(&row[4..]), study.gains[k].1 as f32);
            assert_eq!(word(&row[8..]), study.shared[k]);
            assert!(word(&row[8..]) > 1);
        }
    }

    #[test]
    fn a_capped_halving_export_keeps_all_six_paired_estimates() {
        let net = SuphxNet::from_bytes(&synthetic_model(Ruleset::Classic, 4, Quant::F32, 7)).unwrap();
        let bot = contender("gen3+halving+window=100", &Arc::new(net)).unwrap().bot;
        let export = default_export(false, 5, 0, 0.0, 6);
        for seed in 1..=40 {
            let s = GameState::new(Ruleset::Classic, 4, seed);
            let legal = s.legal_actions();
            let rating = bot.rate(&s, &legal, &[]);
            let Some(study) = rating.study.as_ref().filter(|s| s.picks.len() == 6) else { continue };
            let mut bytes = Vec::new();
            export.record(&bot, &s, &legal, &rating, &mut bytes);
            assert_eq!(word(&bytes[4..]), 6);
            assert_ne!(word(&bytes[14..]) & SEARCHED as usize, 0);
            assert!(sample_opening(study, &mut Rng::from_seed(5)).is_some());
            let search = &bytes[HEAD + 2 * OBS_DIM + (2 * ACT_DIM + CODE_DIM) * 6..];
            let mut rows: Vec<_> = (0..6).collect();
            rows.sort_by_key(|&k| study.picks[k]);
            assert_eq!(study.picks[rows[word(&bytes[6..])]], rating.best);
            for (row, k) in search.chunks_exact(12).zip(rows) {
                assert_eq!(float(row), (study.odds(0)[0] + study.gains[k].0) as f32);
                assert_eq!(float(&row[4..]), study.gains[k].1 as f32);
                assert_eq!(word(&row[8..]), study.shared[k]);
            }
            return;
        }
        panic!("expected a six-move shortlist");
    }

    /// Lines from different numbers of worlds or rounds must not be ranked by their plain means.
    #[test]
    fn search_columns_hold_paired_gains_over_the_first_choice() {
        let net = SuphxNet::from_bytes(&synthetic_model(Ruleset::Classic, 2, Quant::F32, 7)).unwrap();
        let bot = contender("gen1+gap=0+pool+pass=4+drop=0.5", &Arc::new(net)).unwrap().bot;
        let export = default_export(false, 5, 0, 0.0, 128);
        let (mut checked, mut uneven, mut late, mut kept) = (0, 0, 0, 0);
        for seed in 1..=6 {
            let mut state = GameState::new(Ruleset::Classic, 2, seed);
            while !state.is_terminal() {
                let legal = state.legal_actions();
                if legal.len() < 2 {
                    state.step(legal[0]);
                    continue;
                }
                let mut bytes = Vec::new();
                let rating = bot.rate(&state, &legal, &[]);
                let pick = rating.best;
                export.record(&bot, &state, &legal, &rating, &mut bytes);
                if let Some(study) = rating.study {
                    let search = &bytes[HEAD + 2 * OBS_DIM + (2 * ACT_DIM + CODE_DIM) * legal.len()..];
                    let lead = study.odds(0)[0];
                    for (k, &i) in study.picks.iter().enumerate() {
                        let row = &search[12 * i..];
                        assert!((float(row) as f64 - lead - study.gains[k].0).abs() < 1e-6);
                        assert!((float(&row[4..]) as f64 - study.gains[k].1).abs() < 1e-6);
                        assert_eq!(word(&row[8..]), study.shared[k]);
                        kept += (study.shared[k] > study.values[0].len()) as usize;
                        uneven += (study.values[k].len() != study.values[0].len()) as usize;
                        late += (study.gain(k, 0).0 - study.gains[k].0).abs().gt(&1e-9) as usize;
                    }
                    assert_eq!(study.gains[0], (0.0, 0.0));
                    checked += 1;
                }
                state.step(legal[pick]);
            }
        }
        assert!(checked > 100 && uneven > 20 && late > 0 && kept > 0, "{checked} {uneven} {late} {kept}");
    }

    #[test]
    fn invalid_searches_keep_the_engine_pick_and_export_only_its_value() {
        let net = SuphxNet::from_bytes(&synthetic_model(Ruleset::Classic, 2, Quant::F32, 7)).unwrap();
        let bot = contender("gen2", &Arc::new(net)).unwrap().bot;
        let export = default_export(false, 5, 3, 1.0, 128);
        let state = GameState::new(Ruleset::Classic, 2, 5);
        let legal = state.legal_actions();
        let mut rating = bot.rate(&state, &legal, &[]);
        let best = rating.best;
        let other = (best + 1) % legal.len();
        let mut rng = Rng::from_seed(4);
        let before = rng.clone();
        rating.study = None;
        let mut expected = Vec::new();
        export.record(&bot, &state, &legal, &rating, &mut expected);
        for bad in [None, Some(f64::NAN), Some(f64::INFINITY), Some(f64::NEG_INFINITY)] {
            let mut study = Study::new(Vec::new());
            if let Some(gain) = bad {
                study = Study::new(vec![other, best]);
                study.gains[0].0 = gain;
            }
            assert_eq!(sample_opening(&study, &mut rng), None);
            rating.study = Some(study);
            assert_eq!(play(&state, &legal, &rating, export.eps, &mut rng), best);
            assert_eq!(rng, before);
            let mut bytes = Vec::new();
            export.record(&bot, &state, &legal, &rating, &mut bytes);
            assert_eq!(bytes, expected);
        }
    }

    #[test]
    fn opening_samples_only_searched_moves_or_the_two_highest_rated() {
        let mut state = GameState::new(Ruleset::Classic, 2, 5);
        let legal = state.legal_actions();
        let bot = DealFishBot::new("test", None, ApexBot::new("planner", 0));
        let mut rating = bot.rate(&state, &legal, &[]);
        let mut rng = Rng::from_seed(5);
        let best = rating.best;
        let mut others = (0..legal.len()).filter(|&i| rating.twin[i] == i && i != best);
        let (second, third) = (others.next().unwrap(), others.next().unwrap());
        rating.move_wp.fill(0.001);
        rating.move_wp[best] = 0.6;
        rating.move_wp[second] = 0.59;
        rating.win_prob = 0.6;
        rating.study = None;
        for searched in [false, true] {
            if searched {
                let mut study = Study::new(vec![best, third]);
                study.gains[1].0 = -0.03;
                rating.study = Some(study);
            }
            let alternative = if searched { third } else { second };
            let mut changed = 0usize;
            for _ in 0..1000 {
                let i = play(&state, &legal, &rating, 0.05, &mut rng);
                assert!(i == best || i == alternative);
                changed += (i != best) as usize;
            }
            let expected = if searched { 269 } else { 500 };
            assert!(changed.abs_diff(expected) < 65, "{changed}");
        }
        state.turn_number = 9;
        assert_eq!(play(&state, &legal, &rating, 1.0, &mut rng), best);
        state.turn_number = 8;
        rating.lethal = Some((best, 1.0));
        assert_eq!(play(&state, &legal, &rating, 1.0, &mut rng), best);
    }

    #[test]
    fn reactions_only_try_a_close_runner_up_even_after_the_opening() {
        let bot = DealFishBot::new("test", None, ApexBot::new("planner", 0));
        let mut rng = Rng::from_seed(3);
        for id in ["jsn-let-it-go", "classic-pay-one-big-bill", "debt-poison-gift"] {
            let mut state = crate::puzzles::Puzzle::find(id).unwrap().state();
            state.turn_number = 12;
            let legal = state.legal_actions();
            let mut rating = bot.rate(&state, &legal, &[]);
            let best = rating.best;
            let second = (0..legal.len()).find(|&i| i != best && rating.twin[i] == i).unwrap();
            for gap in [0.05, 0.07] {
                rating.win_prob = 0.6;
                rating.move_wp.fill(0.0);
                rating.move_wp[best] = 0.6;
                rating.move_wp[second] = 0.6 - gap;
                let mut study = Study::new(vec![best, second]);
                study.gains[1].0 = -gap;
                for search in [None, Some(study)] {
                    rating.study = search;
                    assert_eq!(play(&state, &legal, &rating, 0.0, &mut rng), best);
                    assert_eq!(play(&state, &legal, &rating, 1.0, &mut rng), if gap < 0.06 { second } else { best }, "{id}");
                }
            }
        }
    }

    #[test]
    fn v3_flag_extends_only_the_observation_of_each_record() {
        let base = std::env::temp_dir().join(format!("md-export-v3-{}", std::process::id()));
        let model = base.with_extension("mdsw");
        fs::write(&model, synthetic_model(Ruleset::Classic, 2, Quant::Int8PerRow, 7)).unwrap();
        let run = |v3| {
            let out = base.with_extension(if v3 { "mdsx3" } else { "mdsx2" });
            let mut args = vec!["classic", "2", "1", "1", out.to_str().unwrap(), "--model", model.to_str().unwrap()];
            if v3 {
                args.push("--v3");
            }
            args.extend(["--seed", "5", "--engine", "gen1"]);
            run_export(&args.into_iter().map(String::from).collect::<Vec<_>>()).unwrap();
            let bytes = fs::read(&out).unwrap();
            fs::remove_file(out).unwrap();
            bytes
        };
        let (old, new) = (run(false), run(true));
        fs::remove_file(model).unwrap();
        assert_eq!(&old[..8], b"MDSX2\x02\x00\x02");
        assert_eq!(&new[..8], b"MDSX3\x03\x00\x02");
        assert_eq!(&old[8..12], &256u32.to_le_bytes());
        assert_eq!(&new[8..12], &304u32.to_le_bytes());
        assert_eq!(&new[12..32], &old[12..32]);
        let count = u64::from_le_bytes(new[24..32].try_into().unwrap());
        assert!(count > 0);
        let state = GameState::new(Ruleset::Classic, 2, mix_seed(5, 1, 0));
        let mut obs = [0.0; OBS_DIM_V3];
        encode_obs_v3(&state, state.decision_player(), &mut obs);
        let mut encoded = Vec::new();
        put_half(&mut encoded, &obs);
        assert_eq!(&new[32 + HEAD..32 + HEAD + 608], encoded);
        let (mut a, mut b) = (32, 32);
        for _ in 0..count {
            let n = word(&new[b + 4..]);
            assert_eq!(old[a..a + HEAD + 512], new[b..b + HEAD + 512]);
            a += HEAD + 512;
            b += HEAD + 608;
            assert_eq!(old[a..a + 147 * n], new[b..b + 147 * n]);
            a += 147 * n;
            b += 147 * n;
        }
        assert_eq!((a, b), (old.len(), new.len()));
    }

    #[test]
    fn exported_records_are_clean_for_three_game_ids_and_do_not_depend_on_threads() {
        for (ruleset, players, cap, engine) in [(Ruleset::Classic, 3, 128, "gen1"), (Ruleset::NoMercy, 2, 6, "gen1+pool+pass=4+drop=1")] {
            let net = SuphxNet::from_bytes(&synthetic_model(ruleset, players, Quant::F32, 7)).unwrap();
            let bot = contender(engine, &Arc::new(net)).unwrap().bot;
            let export = default_export(false, 5, 39, 0.2, cap);
            let file = std::env::temp_dir().join(format!("mdsx2-{}-{players}", std::process::id()));
            let path = file.to_str().unwrap();
            let run = |threads| {
                let samples = export.write(&bot, 5, threads, path).unwrap();
                (samples, fs::read(path).unwrap())
            };
            let (samples, bytes) = run(2);
            assert_eq!(run(1), (samples, bytes.clone()));
            fs::remove_file(path).unwrap();

            let stats = verify_shard(&bytes, false, ruleset, players, cap, 39..44);
            assert_eq!(stats.samples, samples);
            let mut at = 32;
            while at < bytes.len() {
                let head = &bytes[at..at + HEAD];
                let n = word(&head[4..]);
                let flags = word(&head[14..]) as u16;
                if (40..=42).contains(&word(head)) {
                    assert_eq!(flags & EXPLORED, 0);
                }
                at += HEAD + 2 * OBS_DIM + 147 * n;
            }
            assert!(stats.searched > 0 && stats.explored > 0, "{} searched, {} explored of {samples}", stats.searched, stats.explored);
        }
    }

    #[test]
    fn eval_reuse_matches_unconditional_evaluate_byte_for_byte() {
        use crate::cards::{CardKind, Color};
        use crate::puzzles::Board;

        // 1. Classic 2P with legal wild flips: rate_apart masks flips to -inf, so fallback must run.
        let net_c2 = Arc::new(SuphxNet::from_bytes(&synthetic_v3(Ruleset::Classic, 2, Quant::F32, 11)).unwrap());
        let bot_c2 = contender("gen3+halving", &net_c2).unwrap().bot;
        let flip_state = Board::new(Ruleset::Classic, 2)
            .group(0, Color::Brown, &[CardKind::DualWild(Color::LightBlue, Color::Brown)])
            .hand(0, &[CardKind::Money(1), CardKind::Money(2)])
            .hidden(1, 3)
            .done();
        let flip_legal = flip_state.legal_actions();
        assert!(flip_legal.iter().any(|a| matches!(a, Action::FlipWild { .. })));
        let flip_rating = bot_c2.rate(&flip_state, &flip_legal, &[]);
        let flip_eval = flip_rating.eval.as_ref().unwrap();
        assert!(flip_eval.action_logits.iter().any(|v| !v.is_finite()));
        assert!(!can_reuse_eval(&flip_state, &flip_legal, flip_eval));
        let export_v3 = default_export(true, 13, 0, 0.05, 128);
        let (mut reused, mut fresh) = (Vec::new(), Vec::new());
        export_v3.record_with(&bot_c2, None, &flip_state, &flip_legal, &flip_rating, true, &mut reused);
        export_v3.record_with(&bot_c2, None, &flip_state, &flip_legal, &flip_rating, false, &mut fresh);
        assert_eq!(reused, fresh);

        // Regular states reuse rating.eval bit-identically to net.evaluate.
        let nm_net = Arc::new(SuphxNet::from_bytes(&synthetic_v3(Ruleset::NoMercy, 2, Quant::F32, 11)).unwrap());
        let nm_bot = contender("gen3+halving", &nm_net).unwrap().bot;
        let nm_state = GameState::new(Ruleset::NoMercy, 2, 19);
        let nm_legal = nm_state.legal_actions();
        let nm_rating = nm_bot.rate(&nm_state, &nm_legal, &[]);
        let nm_eval = nm_rating.eval.as_ref().unwrap();
        assert!(can_reuse_eval(&nm_state, &nm_legal, nm_eval));
        let direct = nm_net.evaluate(&nm_state, nm_state.decision_player(), &nm_legal);
        assert!(nm_eval
            .action_probs
            .iter()
            .zip(&direct.action_probs)
            .all(|(a, b)| a.to_bits() == b.to_bits()));

        // 2. Full MDSX2 and MDSX3 shards across Classic 2P, No Mercy 2P, and Classic 4P.
        for (ruleset, players, v3, engine) in [
            (Ruleset::Classic, 2, false, "gen2"),
            (Ruleset::Classic, 2, true, "gen3+halving"),
            (Ruleset::NoMercy, 2, false, "gen2"),
            (Ruleset::NoMercy, 2, true, "gen3+halving"),
            (Ruleset::Classic, 4, true, "gen2"),
        ] {
            let model_bytes = if v3 {
                synthetic_v3(ruleset, players, Quant::Int8PerRow, 17)
            } else {
                synthetic_model(ruleset, players, Quant::F32, 17)
            };
            let net = Arc::new(SuphxNet::from_bytes(&model_bytes).unwrap());
            let bot = contender(engine, &net).unwrap().bot;
            let export = default_export(v3, 29, 0, 0.05, 128);
            let path = std::env::temp_dir().join(format!(
                "md-reuse-{}-{players}-{v3}-{}.bin",
                ruleset as u8,
                std::process::id()
            ));
            let path_str = path.to_str().unwrap();
            let s_reused = export.write_inner(&bot, 3, 1, path_str, true).unwrap();
            let b_reused = fs::read(&path).unwrap();
            let s_fresh = export.write_inner(&bot, 3, 1, path_str, false).unwrap();
            let b_fresh = fs::read(&path).unwrap();
            fs::remove_file(&path).unwrap();
            assert_eq!(s_reused, s_fresh);
            assert_eq!(b_reused, b_fresh, "{ruleset:?} {players}p v3={v3} {engine}");
            assert!(s_reused > 0);
        }
    }

    #[test]
    fn study_worlds_reduces_unsearched_worlds_and_validates_flag() {
        let base = std::env::temp_dir().join(format!("md-study-worlds-{}", std::process::id()));
        let model = base.with_extension("mdsw");
        let out = base.with_extension("mdsx3");
        fs::write(&model, synthetic_v3(Ruleset::NoMercy, 2, Quant::F32, 23)).unwrap();
        let make_args = |worlds: &str| {
            [
                "no_mercy",
                "2",
                "1",
                "1",
                out.to_str().unwrap(),
                "--model",
                model.to_str().unwrap(),
                "--v3",
                "--engine",
                "gen3+halving",
                "--study-worlds",
                worlds,
            ]
            .into_iter()
            .map(String::from)
            .collect::<Vec<_>>()
        };
        for bad in ["1", "65", "999", "abc"] {
            assert!(run_export(&make_args(bad)).is_err(), "expected error for --study-worlds {bad}");
        }
        fs::remove_file(&model).unwrap();

        let net = Arc::new(SuphxNet::from_bytes(&synthetic_v3(Ruleset::NoMercy, 2, Quant::F32, 23)).unwrap());
        let bot = contender("gen3+halving", &net).unwrap().bot;
        for v3 in [false, true] {
            let full = default_export(v3, 31, 0, 0.05, 128);
            let mut fast = default_export(v3, 31, 0, 0.05, 128);
            fast.study_worlds = 8;
            let p_full = base.with_extension(format!("full-{v3}"));
            let p_fast = base.with_extension(format!("fast-{v3}"));
            let n_full = full.write(&bot, 4, 1, p_full.to_str().unwrap()).unwrap();
            let n_fast = fast.write(&bot, 4, 1, p_fast.to_str().unwrap()).unwrap();
            let b_full = fs::read(&p_full).unwrap();
            let b_fast = fs::read(&p_fast).unwrap();
            fs::remove_file(&p_full).unwrap();
            fs::remove_file(&p_fast).unwrap();
            assert_eq!(n_full, n_fast);
            let st_full = verify_shard(&b_full, v3, Ruleset::NoMercy, 2, 128, 0..4);
            let st_fast = verify_shard(&b_fast, v3, Ruleset::NoMercy, 2, 128, 0..4);
            assert!(!st_full.unsearched_worlds.is_empty());
            assert_eq!(st_full.unsearched_worlds.len(), st_fast.unsearched_worlds.len());
            assert!(st_full.unsearched_worlds.iter().all(|&w| w == FINAL_WORLDS));
            assert!(st_fast.unsearched_worlds.iter().all(|&w| w == 8));
            assert!(st_fast.searched > 0);
        }
    }

    #[test]
    fn opponents_parse_stratify_and_preserve_clean_rate_per_bucket() {
        let spec = "mirror:0.45,apex_rush:0.15,apex_fortress:0.15,apex_predator:0.15,noisy:0.10";
        let pool = OpponentPool::parse(spec).unwrap();
        assert!(!pool.is_pure_mirror());
        assert!(OpponentPool::parse("mirror").unwrap().is_pure_mirror());
        assert!(OpponentPool::parse("mirror:1.0").unwrap().is_pure_mirror());
        assert_eq!(OpponentPool::parse("apex,noisy").unwrap().cumulative.len(), 2);
        assert_eq!(
            OpponentPool::parse("mirror,noisy,apex,apex_rush,apex_fortress,apex_predator")
                .unwrap()
                .cumulative
                .len(),
            6
        );
        for bad in [
            "",
            "   ",
            "unknown",
            "mirror:0",
            "mirror:-0.5",
            "mirror:NaN",
            "mirror:inf",
            "mirror:abc",
            "mirror:0.5,",
            ",apex",
            "mirror:0.5:0.5",
        ] {
            assert!(OpponentPool::parse(bad).is_err(), "expected error for {bad:?}");
        }

        // Verify exact stratification and 30% clean preservation inside every bucket across 200 games.
        let kinds = [
            (OpponentKind::Mirror, 90usize, 27usize),
            (OpponentKind::ApexRush, 30, 9),
            (OpponentKind::ApexFortress, 30, 9),
            (OpponentKind::ApexPredator, 30, 9),
            (OpponentKind::Noisy, 20, 6),
        ];
        let mut total = [0usize; 5];
        let mut clean = [0usize; 5];
        let mut seat0_2p = [0usize; 5];
        for id in 0..200 {
            let kind = pool.pick(id);
            let idx = kinds.iter().position(|&(k, _, _)| k == kind).unwrap();
            total[idx] += 1;
            if id % 10 < 3 {
                clean[idx] += 1;
            }
            if id % 2 == 0 {
                seat0_2p[idx] += 1;
            }
        }
        for (i, &(kind, exp_total, exp_clean)) in kinds.iter().enumerate() {
            assert!(
                total[i].abs_diff(exp_total) <= 2,
                "{kind:?}: got {} total, expected {exp_total}",
                total[i]
            );
            assert!(
                clean[i].abs_diff(exp_clean) <= 1,
                "{kind:?}: got {} clean of {}, expected {exp_clean}",
                clean[i],
                total[i]
            );
            let half = total[i] / 2;
            assert!(
                seat0_2p[i].abs_diff(half) <= 4,
                "{kind:?}: imbalanced hero seat {} of {}",
                seat0_2p[i],
                total[i]
            );
        }
    }

    #[test]
    fn opponents_pool_exercises_all_six_styles_and_labels_with_teacher() {
        let base = std::env::temp_dir().join(format!("md-opponents-{}", std::process::id()));
        let model_2p = base.with_extension("2p.mdsw");
        let model_4p = base.with_extension("4p.mdsw");
        fs::write(&model_2p, synthetic_v3(Ruleset::NoMercy, 2, Quant::F32, 41)).unwrap();
        fs::write(&model_4p, synthetic_v3(Ruleset::Classic, 4, Quant::F32, 43)).unwrap();

        // 1. CLI validation and byte-identity of explicit "--opponents mirror" with default.
        let out_default = base.with_extension("default.mdsx3");
        let out_mirror = base.with_extension("mirror.mdsx3");
        let run_cli = |extra: &[&str], out: &std::path::Path| {
            let mut args = vec![
                "no_mercy",
                "2",
                "2",
                "1",
                out.to_str().unwrap(),
                "--model",
                model_2p.to_str().unwrap(),
                "--v3",
                "--engine",
                "gen2",
                "--seed",
                "77",
                "--study-worlds",
                "4",
            ];
            args.extend_from_slice(extra);
            run_export(&args.into_iter().map(String::from).collect::<Vec<_>>())
        };
        assert!(run_cli(&["--opponents", "bogus:0.5"], &out_mirror).is_err());
        assert!(run_cli(&["--opponents", "mirror:0"], &out_mirror).is_err());
        assert!(run_cli(&["--opponents", "mirror:-1"], &out_mirror).is_err());
        run_cli(&[], &out_default).unwrap();
        run_cli(&["--opponents", "mirror"], &out_mirror).unwrap();
        assert_eq!(fs::read(&out_default).unwrap(), fs::read(&out_mirror).unwrap());
        fs::remove_file(&out_default).unwrap();
        fs::remove_file(&out_mirror).unwrap();

        // 2. Mixed pool CLI run on both 2P No Mercy and 4P Classic, including all 6 styles.
        let mix_spec = "mirror:0.45,apex_rush:0.15,apex_fortress:0.15,apex_predator:0.15,noisy:0.10";
        let all_six = "mirror:1,noisy:1,apex:1,apex_rush:1,apex_fortress:1,apex_predator:1";
        for (ruleset, players, model_path, spec, games) in [
            (Ruleset::NoMercy, 2, &model_2p, mix_spec, 10),
            (Ruleset::NoMercy, 2, &model_2p, all_six, 6),
            (Ruleset::Classic, 4, &model_4p, all_six, 6),
        ] {
            let net = Arc::new(SuphxNet::from_bytes(&fs::read(model_path).unwrap()).unwrap());
            let bot = contender("gen2", &net).unwrap().bot;
            let export = Export {
                v3: true,
                seed: 91,
                first_game: 0,
                eps: 0.05,
                max_actions: 128,
                study_worlds: 4,
                opponents: OpponentPool::parse(spec).unwrap(),
            };
            let out = base.with_extension(format!("pool-{}-{players}-{games}.mdsx3", ruleset as u8));
            let s1 = export.write(&bot, games, 1, out.to_str().unwrap()).unwrap();
            let b1 = fs::read(&out).unwrap();
            let s2 = export.write(&bot, games, 2, out.to_str().unwrap()).unwrap();
            let b2 = fs::read(&out).unwrap();
            fs::remove_file(&out).unwrap();
            assert_eq!((s1, &b1), (s2, &b2));
            let stats = verify_shard(&b1, true, ruleset, players, 128, 0..games);
            assert!(stats.samples > 0 && stats.explored > 0, "{ruleset:?} {players}p {spec}");
        }

        // 3. Verify teacher-labeling invariant & EXPLORED bit on non-hero decisions across non-mirror styles.
        let net = Arc::new(SuphxNet::from_bytes(&fs::read(&model_2p).unwrap()).unwrap());
        let bot = contender("gen2", &net).unwrap().bot;
        let opp_bots = OpponentBots::new(Ruleset::NoMercy, 2);
        for style in ["noisy", "apex", "apex_rush", "apex_fortress", "apex_predator"] {
            let export = Export {
                v3: true,
                seed: 55,
                first_game: 0,
                eps: 0.0,
                max_actions: 1024,
                study_worlds: 4,
                opponents: OpponentPool::parse(style).unwrap(),
            };
            let alone = make_alone_bot(&bot, 4);
            let mut opp_diverged = 0usize;
            let mut non_hero_checked = 0usize;
            for index in 0..3 {
                let (count, bytes) = export.game(&bot, Some(&alone), Some(&opp_bots), true, index);
                assert!(count > 0);
                // Replay the exact game to verify every record stores teacher pick and EXPLORED iff played != pick.
                let id = export.first_game + index;
                let hero_seat = id % 2;
                let kind = export.opponents.pick(id);
                let mut opp_rng = Rng::from_seed(mix_seed(export.seed, 4, id as u64));
                let mut state = GameState::new(Ruleset::NoMercy, 2, mix_seed(export.seed, 1, id as u64));
                let mut at = 0usize;
                loop {
                    let legal = state.legal_actions();
                    if legal.len() < 2 {
                        let Some(&forced) = legal.first() else { break };
                        state.step(forced);
                        continue;
                    }
                    let rating = bot.rate(&state, &legal, &[]);
                    let pick = rating.best;
                    let seat = state.decision_player();
                    let played = if seat == hero_seat {
                        pick
                    } else {
                        match kind {
                            OpponentKind::Noisy => play_noisy(&state, &legal, &rating, &mut opp_rng),
                            _ => {
                                let a = opp_bots.get(kind).unwrap().choose_action(&state, &legal, &mut opp_rng);
                                legal.iter().position(|&x| x == a).unwrap_or(pick)
                            }
                        }
                    };
                    let head = &bytes[at..at + HEAD];
                    let n = word(&head[4..]);
                    let chosen = word(&head[6..]);
                    let rec_seat = head[8] as usize;
                    let flags = word(&head[14..]) as u16;
                    assert_eq!(rec_seat, seat);
                    assert_eq!(chosen, pick, "record must keep teacher pick even on non-hero seat ({style})");
                    assert_eq!(
                        flags & EXPLORED != 0,
                        played != pick,
                        "EXPLORED flag must match played != teacher_pick ({style})"
                    );
                    if seat != hero_seat {
                        non_hero_checked += 1;
                        opp_diverged += (played != pick) as usize;
                    }
                    at += HEAD + 2 * OBS_DIM_V3 + 147 * n;
                    state.step(legal[played]);
                }
                assert_eq!(at, bytes.len());
            }
            assert!(non_hero_checked > 20, "{style}: {non_hero_checked}");
            assert!(opp_diverged > 0, "{style}: expected opponent to diverge from teacher at least once");
        }

        fs::remove_file(&model_2p).unwrap();
        fs::remove_file(&model_4p).unwrap();
    }

    #[test]
    #[ignore]
    fn bench_gen3_export_speedup() {
        let net = Arc::new(SuphxNet::from_bytes(&synthetic_v3(Ruleset::NoMercy, 2, Quant::Int8PerRow, 7)).unwrap());
        let bot = contender("gen3+halving", &net).unwrap().bot;
        let base_export = default_export(true, 20_261_228, 0, 0.05, 128);
        let mut fast_export = default_export(true, 20_261_228, 0, 0.05, 128);
        fast_export.study_worlds = 8;
        let dir = std::env::temp_dir();
        let p_base = dir.join(format!("md-bench-base-{}.mdsx3", std::process::id()));
        let p_reuse = dir.join(format!("md-bench-reuse-{}.mdsx3", std::process::id()));
        let p_fast = dir.join(format!("md-bench-fast-{}.mdsx3", std::process::id()));
        let games = 20;

        let t0 = Instant::now();
        let s_base = base_export.write_inner(&bot, games, 1, p_base.to_str().unwrap(), false).unwrap();
        let d_base = t0.elapsed().as_secs_f64();

        let t1 = Instant::now();
        let s_reuse = base_export.write_inner(&bot, games, 1, p_reuse.to_str().unwrap(), true).unwrap();
        let d_reuse = t1.elapsed().as_secs_f64();

        let t2 = Instant::now();
        let s_fast = fast_export.write_inner(&bot, games, 1, p_fast.to_str().unwrap(), true).unwrap();
        let d_fast = t2.elapsed().as_secs_f64();

        assert_eq!(s_base, s_reuse);
        assert_eq!(s_base, s_fast);
        assert_eq!(fs::read(&p_base).unwrap(), fs::read(&p_reuse).unwrap());
        fs::remove_file(&p_base).unwrap();
        fs::remove_file(&p_reuse).unwrap();
        fs::remove_file(&p_fast).unwrap();

        println!(
            "20 synthetic No Mercy 2P games (--v3 --engine gen3+halving, 1 thread, {s_base} samples):\n  baseline (no reuse, study_worlds=0): {:.3}s ({:.1} samples/s)\n  eval reuse only (study_worlds=0):    {:.3}s ({:.1} samples/s, {:.2}x)\n  eval reuse + study_worlds=8:         {:.3}s ({:.1} samples/s, {:.2}x)",
            d_base,
            s_base as f64 / d_base,
            d_reuse,
            s_reuse as f64 / d_reuse,
            d_base / d_reuse,
            d_fast,
            s_fast as f64 / d_fast,
            d_base / d_fast,
        );
    }
}
