//! Baseline, archetype, parameterized-genome, turn-beam-search, determinized IS-MCTS,
//! and learned MLP/Linear policy bots for both Classic ("With Mercy") and No Mercy.

use crate::cards::{CardCategory, CardKind, Color, Ruleset};
use crate::features::{encode_action, encode_obs, ACT_DIM, OBS_DIM};
use crate::rng::Rng;
use crate::state::{Action, GameState, PendingDecision, PendingEffect};

pub trait Bot: Send + Sync {
    fn name(&self) -> &str;
    fn choose_action(&self, state: &GameState, legal: &[Action], rng: &mut Rng) -> Action;
}

/// 24-parameter strategic genome controlling table evaluation, risk, ambush, debt pressure,
/// JSN thresholds, and card valuation. Can be hand-tuned or evolved via ES/CMA-ES/RL!
#[derive(Clone, Debug)]
pub struct StrategyGenome {
    pub w_complete_set: f64,
    pub w_near_complete: f64,
    pub w_partial_prop: f64,
    pub w_two_card_color_bonus: f64,
    pub w_bank_value: f64,
    pub w_bank_cap: f64,           // Diminishing returns above this bank $M (anti-UnfairTrade/TaxCollector!)
    pub w_hand_size: f64,
    pub w_jsn_in_hand: f64,
    pub w_attack_in_hand: f64,
    pub w_building_bonus: f64,
    pub w_debt_owed_penalty: f64,  // Penalty per debt chip I owe
    pub w_debt_held_bonus: f64,    // Bonus per opponent debt chip I hold
    pub w_opp_complete_penalty: f64,
    pub w_opp_two_sets_alarm: f64, // Extra urgency when an opponent has 2 complete sets!
    pub w_opp_bank_penalty: f64,
    pub w_stealth_hold_set: f64,   // Bonus for holding completing prop in hand when vulnerable
    pub w_wild_in_hand: f64,
    pub w_high_rent_potential: f64,
    pub jsn_defense_threshold: f64,
    pub jsn_counter_threshold: f64,
    pub bank_action_reluctance: f64,
    pub tough_luck_prop_bias: f64,
    pub tough_luck_action_bias: f64,
    pub go_again_last_play_bonus: f64,
}

impl StrategyGenome {
    pub fn balanced() -> Self {
        Self {
            w_complete_set: 34.0,
            w_near_complete: 11.0,
            w_partial_prop: 4.5,
            w_two_card_color_bonus: 3.5,
            w_bank_value: 1.35,
            w_bank_cap: 14.0,
            w_hand_size: 1.6,
            w_jsn_in_hand: 8.5,
            w_attack_in_hand: 4.2,
            w_building_bonus: 5.5,
            w_debt_owed_penalty: 12.0,
            w_debt_held_bonus: 10.0,
            w_opp_complete_penalty: 28.0,
            w_opp_two_sets_alarm: 22.0,
            w_opp_bank_penalty: 0.45,
            w_stealth_hold_set: 0.0,
            w_wild_in_hand: 3.0,
            w_high_rent_potential: 0.7,
            jsn_defense_threshold: 0.55,
            jsn_counter_threshold: 0.65,
            bank_action_reluctance: 1.0,
            tough_luck_prop_bias: 1.2,
            tough_luck_action_bias: 1.0,
            go_again_last_play_bonus: 16.0,
        }
    }

    pub fn rush_builder() -> Self {
        let mut g = Self::balanced();
        g.w_complete_set = 44.0;
        g.w_near_complete = 15.0;
        g.w_two_card_color_bonus = 7.0;
        g.w_bank_value = 0.85;
        g.w_bank_cap = 8.0;
        g.w_stealth_hold_set = 0.0;
        g
    }

    pub fn fortress_banker() -> Self {
        let mut g = Self::balanced();
        g.w_bank_value = 2.2;
        g.w_bank_cap = 22.0;
        g.w_jsn_in_hand = 13.0;
        g.w_attack_in_hand = 6.5;
        g.w_complete_set = 29.0;
        g.jsn_defense_threshold = 0.45;
        g
    }

    pub fn no_mercy_predator() -> Self {
        let mut g = Self::balanced();
        g.w_bank_value = 1.1;
        g.w_bank_cap = 9.0; // Lean bank avoids UnfairTrade/TaxCollector/Heist!
        g.w_debt_owed_penalty = 19.0;
        g.w_debt_held_bonus = 16.0;
        g.w_building_bonus = 9.0; // Shacks + DoubleRent = debt chip factory!
        g.w_high_rent_potential = 1.4;
        g.w_opp_two_sets_alarm = 30.0;
        g.jsn_defense_threshold = 0.58;
        g.tough_luck_action_bias = 1.45;
        g.go_again_last_play_bonus = 22.0;
        g
    }

    pub fn stealth_ambush() -> Self {
        let mut g = Self::balanced();
        g.w_stealth_hold_set = 9.5; // Hold completing cards in hand until burst-win or protected by JSN!
        g.w_jsn_in_hand = 12.5;
        g.w_attack_in_hand = 7.0;
        g.w_hand_size = 2.6;
        g.w_bank_cap = 10.0;
        g.w_wild_in_hand = 7.5;
        g
    }

    pub fn to_vec(&self) -> Vec<f64> {
        vec![
            self.w_complete_set,
            self.w_near_complete,
            self.w_partial_prop,
            self.w_two_card_color_bonus,
            self.w_bank_value,
            self.w_bank_cap,
            self.w_hand_size,
            self.w_jsn_in_hand,
            self.w_attack_in_hand,
            self.w_building_bonus,
            self.w_debt_owed_penalty,
            self.w_debt_held_bonus,
            self.w_opp_complete_penalty,
            self.w_opp_two_sets_alarm,
            self.w_opp_bank_penalty,
            self.w_stealth_hold_set,
            self.w_wild_in_hand,
            self.w_high_rent_potential,
            self.jsn_defense_threshold,
            self.jsn_counter_threshold,
            self.bank_action_reluctance,
            self.tough_luck_prop_bias,
            self.tough_luck_action_bias,
            self.go_again_last_play_bonus,
        ]
    }

    pub fn from_vec(v: &[f64]) -> Self {
        assert!(v.len() >= 24);
        Self {
            w_complete_set: v[0],
            w_near_complete: v[1],
            w_partial_prop: v[2],
            w_two_card_color_bonus: v[3],
            w_bank_value: v[4],
            w_bank_cap: v[5].clamp(3.0, 35.0),
            w_hand_size: v[6],
            w_jsn_in_hand: v[7],
            w_attack_in_hand: v[8],
            w_building_bonus: v[9],
            w_debt_owed_penalty: v[10],
            w_debt_held_bonus: v[11],
            w_opp_complete_penalty: v[12],
            w_opp_two_sets_alarm: v[13],
            w_opp_bank_penalty: v[14],
            w_stealth_hold_set: v[15],
            w_wild_in_hand: v[16],
            w_high_rent_potential: v[17],
            jsn_defense_threshold: v[18].clamp(0.1, 1.0),
            jsn_counter_threshold: v[19].clamp(0.1, 1.0),
            bank_action_reluctance: v[20].clamp(0.1, 3.0),
            tough_luck_prop_bias: v[21],
            tough_luck_action_bias: v[22],
            go_again_last_play_bonus: v[23],
        }
    }
}

/// Evaluates `state` from `player`'s information set (never peeks at opponent hands!).
/// Returns a value in approximately [-1.0, 1.0] (exact +1.0 for win, -1.0 for loss).
pub fn eval_state(state: &GameState, player: usize) -> f64 {
    eval_state_with_genome(state, player, &StrategyGenome::balanced())
}

pub fn eval_state_with_genome(state: &GameState, player: usize, g: &StrategyGenome) -> f64 {
    if let Some(w) = state.winner {
        return if w == player { 1.0 } else { -1.0 };
    }
    if state.is_draw {
        return 0.0;
    }

    let cat = &state.catalog;
    let ps = &state.players[player];
    let mut score = 0.0f64;

    // 1. My sets & properties
    let mut my_complete = 0usize;
    let mut my_best_rent = 0u8;
    for c in Color::ALL {
        let cnt = ps.sets[c.idx()].len();
        if cnt == 0 {
            continue;
        }
        let sz = c.set_size();
        let has_nr = ps.has_non_rainbow_in(c, cat);
        if cnt >= sz && has_nr {
            my_complete += 1;
            score += g.w_complete_set;
            if sz == 2 {
                score += g.w_two_card_color_bonus;
            }
        } else if cnt + 1 == sz && has_nr {
            score += g.w_near_complete;
            if sz == 2 {
                score += g.w_two_card_color_bonus * 0.6;
            }
        } else {
            score += (cnt as f64) * g.w_partial_prop;
        }
        if !ps.buildings[c.idx()].is_empty() {
            score += g.w_building_bonus * ps.buildings[c.idx()].len() as f64;
        }
        let r = ps.rent_for_color(c, state.ruleset, cat);
        if r > my_best_rent {
            my_best_rent = r;
        }
    }
    if my_complete >= 2 {
        score += 18.0;
    }
    score += my_best_rent as f64 * g.w_high_rent_potential;

    // 2. My bank (piecewise linear with cap to model vulnerability to UnfairTrade/TaxCollector/Heist)
    let bank_v = ps.bank_value(cat) as f64;
    let effective_bank = bank_v.min(g.w_bank_cap) + (bank_v - g.w_bank_cap).max(0.0) * 0.25;
    score += effective_bank * g.w_bank_value;

    // 3. My hand quality (strictly my own private hand!)
    let jsn_cnt = ps
        .hand
        .iter()
        .filter(|&&id| cat[id as usize].kind == CardKind::JustSayNo)
        .count();
    for &id in &ps.hand {
        let k = cat[id as usize].kind;
        match k {
            CardKind::JustSayNo => {
                score += g.w_jsn_in_hand;
            }
            CardKind::DealBreaker
            | CardKind::SuperSlyDeal
            | CardKind::Repossession
            | CardKind::MarketCrash => {
                score += g.w_attack_in_hand * 1.5;
            }
            CardKind::SlyDeal
            | CardKind::ToughLuck
            | CardKind::Yoink
            | CardKind::GoAgain
            | CardKind::PassGoGoGo
            | CardKind::PassGo
            | CardKind::WildDoubleRent
            | CardKind::DualDoubleRent(_, _)
            | CardKind::DoubleTheRent => {
                score += g.w_attack_in_hand;
            }
            CardKind::RainbowWild | CardKind::DualWild(_, _) => {
                score += g.w_wild_in_hand;
            }
            CardKind::Property(c) => {
                // Stealth ambush bonus: holding a completing property when not yet able to win
                // avoids DealBreaker/SuperSlyDeal exposure when JSN == 0!
                if g.w_stealth_hold_set > 0.0
                    && my_complete < 2
                    && jsn_cnt == 0
                    && !ps.is_complete_set(c, cat)
                    && ps.sets[c.idx()].len() + 1 == c.set_size()
                {
                    score += g.w_stealth_hold_set;
                }
            }
            _ => {}
        }
    }
    score += (ps.hand.len().min(7) as f64) * g.w_hand_size;

    // 4. Debt chips (No Mercy)
    if state.ruleset == Ruleset::NoMercy {
        score -= ps.debt_owed_to.len() as f64 * g.w_debt_owed_penalty;
        for (o, opp) in state.players.iter().enumerate() {
            if o == player {
                continue;
            }
            let owed_to_me = opp
                .debt_owed_to
                .iter()
                .filter(|&&c| c as usize == player)
                .count();
            score += owed_to_me as f64 * g.w_debt_held_bonus;
        }
    }

    // 5. Opponents (max threat weighted heavily in multiplayer!)
    let mut worst_opp_threat = 0.0f64;
    let mut sum_opp_threat = 0.0f64;
    for o in 0..state.num_players {
        if o == player {
            continue;
        }
        let os = &state.players[o];
        let o_comp = os.complete_sets_count(cat) as f64;
        let mut threat = o_comp * g.w_opp_complete_penalty;
        if o_comp >= 2.0 {
            threat += g.w_opp_two_sets_alarm;
        }
        for c in Color::ALL {
            let cnt = os.sets[c.idx()].len();
            if cnt > 0 && cnt < c.set_size() {
                threat += (cnt as f64 / c.set_size() as f64) * 7.5;
            }
        }
        threat += (os.bank_value(cat) as f64).min(20.0) * g.w_opp_bank_penalty;
        threat += (os.hand.len() as f64) * 0.9;
        if state.ruleset == Ruleset::NoMercy {
            threat -= os.debt_owed_to.len() as f64 * 4.0;
        }
        if threat > worst_opp_threat {
            worst_opp_threat = threat;
        }
        sum_opp_threat += threat;
    }
    let avg_opp = sum_opp_threat / ((state.num_players - 1) as f64);
    score -= worst_opp_threat * 0.72 + avg_opp * 0.28;

    (score / 120.0).tanh()
}

// ---------------------------------------------------------------------------
// 1. RandomBot
// ---------------------------------------------------------------------------
pub struct RandomBot;

impl Bot for RandomBot {
    fn name(&self) -> &str {
        "random"
    }
    fn choose_action(&self, _state: &GameState, legal: &[Action], rng: &mut Rng) -> Action {
        legal[rng.gen_range(legal.len())]
    }
}

// ---------------------------------------------------------------------------
// 2. GreedyBot (simple rule-based baseline: build sets, bank money, fire big actions)
// ---------------------------------------------------------------------------
pub struct GreedyBot;

impl Bot for GreedyBot {
    fn name(&self) -> &str {
        "greedy"
    }
    fn choose_action(&self, state: &GameState, legal: &[Action], rng: &mut Rng) -> Action {
        let p = state.decision_player();
        let mut best_score = f64::NEG_INFINITY;
        let mut best = legal[0];
        let mut feat = [0.0f32; ACT_DIM];
        for &a in legal {
            encode_action(state, p, a, &mut feat);
            let s: f64 = match a {
                Action::PlayProperty { .. } => 25.0 + feat[35] as f64 * 40.0 + feat[36] as f64 * 500.0,
                Action::PlayDealBreaker { .. } => 55.0 + feat[36] as f64 * 500.0,
                Action::PlaySuperSlyDeal { .. } => 48.0 + feat[35] as f64 * 35.0 + feat[36] as f64 * 500.0,
                Action::PlayRepossession { .. } => 45.0 + feat[37] as f64 * 20.0,
                Action::PlayMarketCrash { .. } => 38.0 + feat[37] as f64 * 15.0,
                Action::PlayPassGo { .. } => 32.0,
                Action::PlayGoAgain { .. } => if state.plays_left == 1 { 34.0 } else { 5.0 },
                Action::PlayShack { .. } | Action::PlayHouse { .. } | Action::PlayHotel { .. } => 26.0,
                Action::PlayRent { .. } => 18.0 + feat[41] as f64 * 30.0,
                Action::PlayYoink { .. } | Action::PlayDebtCollector { .. } | Action::PlayBirthday { .. } => {
                    15.0 + feat[41] as f64 * 25.0
                }
                Action::PlaySlyDeal { .. } => 30.0 + feat[35] as f64 * 35.0 + feat[36] as f64 * 500.0,
                Action::PlayForcedDeal { .. } => 14.0 + feat[35] as f64 * 30.0,
                Action::PlayHeist { .. } | Action::PlayTaxCollector { .. } | Action::PlayForcedDebt { .. } => 20.0 + feat[41] as f64 * 20.0,
                Action::PlayUnfairTrade { .. } => feat[41] as f64 * 35.0,
                Action::PlayToughLuck { .. } => 22.0 + feat[55] as f64 * 12.0,
                Action::BankCard { .. } => {
                    if feat[54] > 0.5 {
                        2.0 + feat[42] as f64 * 5.0 - feat[53] as f64 * 12.0
                    } else {
                        20.0 + feat[42] as f64 * 15.0
                    }
                }
                Action::FlipWild { .. } => feat[35] as f64 * 45.0 + feat[36] as f64 * 500.0 - 2.0,
                Action::EndTurn => 0.0,
                Action::PlayJsn { .. } => if feat[52] > 0.6 { 50.0 } else { -10.0 },
                Action::AcceptEffect => 0.0,
                Action::PayBank { .. } => 20.0 - feat[48] as f64 * 10.0 - feat[42] as f64 * 5.0,
                Action::PayBuilding { .. } => 8.0 - feat[42] as f64 * 5.0,
                Action::PayProp { .. } => -10.0 - feat[49] as f64 * 40.0 - feat[50] as f64 * 15.0,
                Action::SettleDebt { .. } => -feat[47] as f64 * 40.0 - feat[53] as f64 * 15.0,
                Action::PickMarketCrashProp { .. } => 20.0 + feat[35] as f64 * 35.0 + feat[37] as f64 * 25.0 + feat[36] as f64 * 500.0,
                Action::PickHeistCard { .. } => feat[42] as f64 * 30.0,
                Action::KeepTaxBank { .. } => feat[42] as f64 * 30.0,
                Action::KeepRepossessionProp { .. } => feat[43] as f64 * 20.0 + feat[42] as f64 * 15.0,
                Action::AssignToPlayer { .. } => -feat[38] as f64 * 30.0 - feat[39] as f64 * 20.0,
                Action::AssignWithoutShack { .. } => 0.5 - feat[38] as f64 * 30.0 - feat[39] as f64 * 20.0,
                Action::DiscardCard { .. } => -feat[53] as f64 * 30.0,
            } + rng.next_f64() * 0.01;
            if s > best_score {
                best_score = s;
                best = a;
            }
        }
        best
    }
}

// ---------------------------------------------------------------------------
// 3. GenomeBot (1-step simulation with StrategyGenome — fast & evolvable!)
// ---------------------------------------------------------------------------
pub struct GenomeBot {
    pub label: String,
    pub genome: StrategyGenome,
}

fn blind_copy(state: &GameState, observer: usize) -> GameState {
    let mut sim = state.clone();
    // Strictly redact opponent hands, draw pile, discard pile, and RNG so lookahead never leaks hidden state.
    sim.draw_pile.clear();
    sim.discard_pile.clear();
    sim.rng = Rng::from_seed(1);
    for p in 0..sim.num_players {
        if p != observer {
            sim.players[p].hand.clear();
        }
    }
    sim
}

impl GenomeBot {
    pub fn new(label: impl Into<String>, genome: StrategyGenome) -> Self {
        Self {
            label: label.into(),
            genome,
        }
    }

    pub fn score_action(&self, state: &GameState, p: usize, a: Action) -> f64 {
        let g = &self.genome;
        // Fast tactical scoring for decisions that don't need full clone OR 1-ply clone for main plays
        match &state.decision {
            PendingDecision::RespondJsn {
                attacker,
                defender,
                jsn_count,
                effect,
                ..
            } => {
                let is_def = p == *defender && jsn_count % 2 == 0;
                let mut feat = [0.0f32; ACT_DIM];
                encode_action(state, p, a, &mut feat);
                let sev = feat[51] as f64;
                let big = feat[52] as f64;
                let thresh = if is_def {
                    g.jsn_defense_threshold
                } else {
                    g.jsn_counter_threshold
                };
                // Always JSN if accepting immediately loses the game (or counter-JSN if landing immediately wins!)
                let other = if p == *defender { *attacker } else { *defender };
                let opp_2_sets = state.players[other].complete_sets_count(&state.catalog) >= 2;
                let urgency = if opp_2_sets
                    && matches!(
                        effect,
                        PendingEffect::DealBreaker { .. }
                            | PendingEffect::SuperSlyDeal { .. }
                            | PendingEffect::MarketCrash
                            | PendingEffect::Repossession
                    )
                {
                    1.0
                } else {
                    big.max(sev * 0.85)
                };
                match a {
                    Action::PlayJsn { .. } if state.is_jsn_bystander() => -1.0,
                    Action::PlayJsn { .. } => urgency - thresh,
                    Action::AcceptEffect => 0.0,
                    _ => 0.0,
                }
            }
            _ => {
                // Use 1-step forward simulation on strictly hidden-card-redacted copy!
                let mut sim = blind_copy(state, p);
                // Zero-out opponent JSN reactions during deterministic 1-step lookahead estimate
                // by simulating the action and evaluating resulting position + immediate tactical bonus.
                let mut feat = [0.0f32; ACT_DIM];
                encode_action(state, p, a, &mut feat);

                // Immediate win shortcut!
                if feat[36] > 0.5 {
                    return 1000.0;
                }

                // Special handling for SettleDebt (creditor immediately plays the gifted card!)
                if let Action::SettleDebt { hand_idx, debt_idx } = a {
                    let danger = feat[47] as f64;
                    let keep = feat[53] as f64;
                    let cred = state.players[p].debt_owed_to[debt_idx as usize] as usize;
                    let cred_sets = state.players[cred].complete_sets_count(&state.catalog) as f64;
                    let cid = state.players[p].hand[hand_idx as usize];
                    let val = state.catalog[cid as usize].bank_value as f64;
                    return -danger * (3.5 + cred_sets * 1.5) - keep * 1.4 - val * 0.06;
                }

                if let Action::DiscardCard { .. } = a {
                    return -(feat[53] as f64) * 3.0 - (feat[42] as f64) * 0.2;
                }

                if let Action::PayBank { .. } | Action::PayProp { .. } | Action::PayBuilding { .. } = a {
                    let base = match a {
                        Action::PayBank { .. } => 2.0 - feat[48] as f64 * 1.4 - feat[42] as f64 * 0.8,
                        Action::PayBuilding { .. } => 0.5 - feat[42] as f64 * 0.6,
                        Action::PayProp { .. } => {
                            -2.5 - feat[49] as f64 * 6.0 - feat[50] as f64 * 2.2 - feat[42] as f64 * 0.4
                        }
                        _ => 0.0,
                    };
                    return base;
                }

                if let Action::PlayGoAgain { .. } = a {
                    if state.plays_left == 1 {
                        return eval_state_with_genome(state, p, g) + g.go_again_last_play_bonus / 120.0;
                    } else {
                        return eval_state_with_genome(state, p, g) - 0.12;
                    }
                }

                if let Action::PlayPassGo { .. } = a {
                    let cur_h = state.players[p].hand.len();
                    let draws = if state.ruleset == Ruleset::NoMercy {
                        7usize.saturating_sub(cur_h.saturating_sub(1)) as f64
                    } else {
                        2.0
                    };
                    return eval_state_with_genome(state, p, g) + (draws * g.w_hand_size * 1.35) / 120.0;
                }

                if let Action::PlayToughLuck { target, category, .. } = a {
                    let opp_h = state.players[target as usize].hand.len() as f64;
                    let cat_bias = match category {
                        CardCategory::Property => g.tough_luck_prop_bias,
                        CardCategory::Action => g.tough_luck_action_bias,
                        CardCategory::Money => 0.65,
                    };
                    let opp_leader = feat[39] as f64;
                    return eval_state_with_genome(state, p, g)
                        + (opp_h * cat_bias * (1.8 + opp_leader)) / 120.0;
                }

                if let Action::BankCard { .. } = a {
                    let reluctance = if feat[54] > 0.5 {
                        feat[53] as f64 * g.bank_action_reluctance * 14.0
                    } else {
                        0.0
                    };
                    sim.step(a);
                    return eval_state_with_genome(&sim, p, g) - reluctance / 120.0;
                }

                // Simulate deterministic resolution (assuming target accepts if JSN)
                sim.step(a);
                let mut guard = 0;
                while !sim.is_terminal() && guard < 12 {
                    guard += 1;
                    match &sim.decision {
                        PendingDecision::RespondJsn { .. } => sim.step(Action::AcceptEffect),
                        PendingDecision::PayDebt { payer, .. } => {
                            let l = sim.legal_actions();
                            if l.is_empty() {
                                break;
                            }
                            // Assume payer pays cheapest bank first
                            let pay_a = l
                                .iter()
                                .copied()
                                .min_by_key(|&pa| match pa {
                                    Action::PayBank { bank_idx } => {
                                        sim.players[*payer].bank[bank_idx as usize] as u32
                                    }
                                    Action::PayBuilding { .. } => 1000,
                                    Action::PayProp { color, .. } => {
                                        if sim.players[*payer].is_complete_set(color, &sim.catalog) {
                                            5000
                                        } else {
                                            2000
                                        }
                                    }
                                    _ => 9999,
                                })
                                .unwrap();
                            sim.step(pay_a);
                        }
                        PendingDecision::ChooseMarketCrashPick { attacker, .. } if *attacker == p => {
                            let l = sim.legal_actions();
                            if l.is_empty() {
                                break;
                            }
                            let best_pick = l
                                .iter()
                                .copied()
                                .max_by(|&a1, &a2| {
                                    let mut f1 = [0.0f32; ACT_DIM];
                                    let mut f2 = [0.0f32; ACT_DIM];
                                    encode_action(&sim, p, a1, &mut f1);
                                    encode_action(&sim, p, a2, &mut f2);
                                    let s1 = f1[36] * 100.0 + f1[35] * 20.0 + f1[37] * 15.0 + f1[43] * 10.0;
                                    let s2 = f2[36] * 100.0 + f2[35] * 20.0 + f2[37] * 15.0 + f2[43] * 10.0;
                                    s1.partial_cmp(&s2).unwrap()
                                })
                                .unwrap();
                            sim.step(best_pick);
                        }
                        PendingDecision::ChooseHeistPick { victim, .. } => {
                            let bank = sim.players[*victim].bank.clone();
                            let value = |a: &Action| match a {
                                Action::PickHeistCard { bank_idx } => {
                                    sim.catalog[bank[*bank_idx as usize] as usize].bank_value
                                }
                                _ => 0,
                            };
                            let Some(pick) = sim.legal_actions().into_iter().max_by_key(value) else {
                                break;
                            };
                            sim.step(pick);
                        }
                        PendingDecision::ChooseTaxKeep { victim, .. } => {
                            let l = sim.legal_actions();
                            if l.is_empty() {
                                break;
                            }
                            let best_keep = l
                                .iter()
                                .copied()
                                .max_by_key(|&ka| match ka {
                                    Action::KeepTaxBank { bank_idx } => {
                                        sim.catalog[sim.players[*victim].bank[bank_idx as usize] as usize].bank_value
                                    }
                                    _ => 0,
                                })
                                .unwrap();
                            sim.step(best_keep);
                        }
                        PendingDecision::ChooseRepossessionKeep { .. } => {
                            let l = sim.legal_actions();
                            if l.is_empty() {
                                break;
                            }
                            sim.step(l[0]);
                        }
                        PendingDecision::AssignTaxCard { .. }
                        | PendingDecision::AssignRepossessionCard { .. } => {
                            let l = sim.legal_actions();
                            if l.is_empty() {
                                break;
                            }
                            // In 3P+, victim tends to give to non-leader
                            let pick = l
                                .iter()
                                .copied()
                                .min_by_key(|&aa| match aa {
                                    Action::AssignToPlayer { target } => {
                                        sim.players[target as usize].complete_sets_count(&sim.catalog)
                                    }
                                    _ => 9,
                                })
                                .unwrap();
                            sim.step(pick);
                        }
                        _ => break,
                    }
                }
                eval_state_with_genome(&sim, p, g)
            }
        }
    }
}

impl Bot for GenomeBot {
    fn name(&self) -> &str {
        &self.label
    }
    fn choose_action(&self, state: &GameState, legal: &[Action], rng: &mut Rng) -> Action {
        let p = state.decision_player();
        let mut best_score = f64::NEG_INFINITY;
        let mut best = legal[0];
        for &a in legal {
            let s = self.score_action(state, p, a) + rng.next_f64() * 1e-6;
            if s > best_score {
                best_score = s;
                best = a;
            }
        }
        best
    }
}

// ---------------------------------------------------------------------------
// 4. TurnBeamBot: Plans the FULL multi-card turn sequence (up to 3 plays + flips!)
//    Finds lethal combos like PlayProperty -> FlipWild -> PlayShack -> DoubleRent
//    or DealBreaker -> SuperSlyDeal -> Win!
// ---------------------------------------------------------------------------
pub struct TurnBeamBot {
    pub label: String,
    pub inner: GenomeBot,
    pub beam_width: usize,
}

impl TurnBeamBot {
    pub fn new(label: impl Into<String>, genome: StrategyGenome, beam_width: usize) -> Self {
        Self {
            label: label.into(),
            inner: GenomeBot::new("inner", genome),
            beam_width,
        }
    }

    fn plan_turn(&self, state: &GameState, p: usize, depth_left: usize) -> f64 {
        if state.is_terminal() || depth_left == 0 {
            return eval_state_with_genome(state, p, &self.inner.genome);
        }
        if state.decision_player() != p || !matches!(state.decision, PendingDecision::MainTurn) {
            return eval_state_with_genome(state, p, &self.inner.genome);
        }
        let legal = state.legal_actions();
        if legal.is_empty() {
            return eval_state_with_genome(state, p, &self.inner.genome);
        }
        // Score top-K candidates with 1-step evaluator, then expand beam
        let mut scored: Vec<(f64, Action)> = legal
            .iter()
            .map(|&a| (self.inner.score_action(state, p, a), a))
            .collect();
        scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap());
        let mut best = eval_state_with_genome(state, p, &self.inner.genome);
        for &(_, a) in scored.iter().take(self.beam_width) {
            if matches!(a, Action::EndTurn) {
                continue;
            }
            let mut next = blind_copy(state, p);
            next.step(a);
            // Fast-forward non-chance opponent responses optimistically with JSN discount
            let mut guard = 0;
            while !next.is_terminal() && next.decision_player() != p && guard < 8 {
                guard += 1;
                match &next.decision {
                    PendingDecision::RespondJsn { .. } => next.step(Action::AcceptEffect),
                    _ => {
                        let l = next.legal_actions();
                        if l.is_empty() {
                            break;
                        }
                        let mut dummy_rng = Rng::from_seed(42);
                        let opp_a = self.inner.choose_action(&next, &l, &mut dummy_rng);
                        next.step(opp_a);
                    }
                }
            }
            let v = if next.is_terminal() {
                eval_state_with_genome(&next, p, &self.inner.genome)
            } else if next.decision_player() == p && matches!(next.decision, PendingDecision::MainTurn) {
                self.plan_turn(&next, p, depth_left - 1)
            } else {
                eval_state_with_genome(&next, p, &self.inner.genome)
            };
            if v > best {
                best = v;
            }
        }
        best
    }
}

impl Bot for TurnBeamBot {
    fn name(&self) -> &str {
        &self.label
    }

    fn choose_action(&self, state: &GameState, legal: &[Action], rng: &mut Rng) -> Action {
        let p = state.decision_player();
        if !matches!(state.decision, PendingDecision::MainTurn) || state.plays_left <= 1 || legal.len() <= 1 {
            return self.inner.choose_action(state, legal, rng);
        }
        // Rank legal actions with inner 1-step scorer, then run full-turn beam search on top candidates!
        let mut scored: Vec<(f64, Action)> = legal
            .iter()
            .map(|&a| (self.inner.score_action(state, p, a), a))
            .collect();
        scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap());

        // Immediate lethal win shortcut
        if scored[0].0 > 500.0 {
            return scored[0].1;
        }

        let mut best_val = f64::NEG_INFINITY;
        let mut best_act = scored[0].1;
        let expand_n = (self.beam_width + 2).min(scored.len());
        for &(_, a) in scored.iter().take(expand_n) {
            if matches!(a, Action::EndTurn) {
                let v = eval_state_with_genome(state, p, &self.inner.genome);
                if v > best_val {
                    best_val = v;
                    best_act = a;
                }
                continue;
            }
            let mut next = blind_copy(state, p);
            next.step(a);
            let mut guard = 0;
            while !next.is_terminal() && next.decision_player() != p && guard < 8 {
                guard += 1;
                match &next.decision {
                    PendingDecision::RespondJsn { .. } => next.step(Action::AcceptEffect),
                    _ => {
                        let l = next.legal_actions();
                        if l.is_empty() {
                            break;
                        }
                        let opp_a = self.inner.choose_action(&next, &l, rng);
                        next.step(opp_a);
                    }
                }
            }
            let v = if next.is_terminal() {
                eval_state_with_genome(&next, p, &self.inner.genome)
            } else if next.decision_player() == p && matches!(next.decision, PendingDecision::MainTurn) {
                self.plan_turn(&next, p, (state.plays_left as usize).saturating_sub(1).min(2))
            } else {
                eval_state_with_genome(&next, p, &self.inner.genome)
            };
            if v > best_val {
                best_val = v;
                best_act = a;
            }
        }
        best_act
    }
}

// ---------------------------------------------------------------------------
// 5. Determinized Information-Set Monte Carlo Search (IS-MCTS / Flat-UCB Rollout)
// ---------------------------------------------------------------------------
pub struct IsMctsBot {
    pub label: String,
    pub rollouts: usize,
    pub rollout_depth: usize,
    pub prior_bot: GenomeBot,
}

impl IsMctsBot {
    pub fn new(label: impl Into<String>, genome: StrategyGenome, rollouts: usize, rollout_depth: usize) -> Self {
        Self {
            label: label.into(),
            rollouts,
            rollout_depth,
            prior_bot: GenomeBot::new("prior", genome),
        }
    }
}

impl Bot for IsMctsBot {
    fn name(&self) -> &str {
        &self.label
    }

    fn choose_action(&self, state: &GameState, legal: &[Action], rng: &mut Rng) -> Action {
        if legal.len() <= 1 {
            return legal[0];
        }
        let p = state.decision_player();
        // Pre-filter top-K candidates via prior scorer so rollouts concentrate on strong moves
        let mut ranked: Vec<(f64, usize)> = legal
            .iter()
            .enumerate()
            .map(|(i, &a)| (self.prior_bot.score_action(state, p, a), i))
            .collect();
        ranked.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap());

        // Instant win check
        if ranked[0].0 > 500.0 {
            return legal[ranked[0].1];
        }

        let k = ranked.len().min(8);
        let cands: Vec<usize> = ranked.iter().take(k).map(|&(_, i)| i).collect();
        let mut visits = vec![0u32; k];
        let mut sum_val = vec![0.0f64; k];

        for r in 0..self.rollouts {
            // UCB1 selection across candidate actions
            let chosen = if r < k {
                r
            } else {
                let ln_t = (r as f64).ln();
                (0..k)
                    .max_by(|&i, &j| {
                        let ui = sum_val[i] / visits[i] as f64 + 0.65 * (ln_t / visits[i] as f64).sqrt();
                        let uj = sum_val[j] / visits[j] as f64 + 0.65 * (ln_t / visits[j] as f64).sqrt();
                        ui.partial_cmp(&uj).unwrap()
                    })
                    .unwrap()
            };

            // Sample a determinized world consistent with player `p`'s information set!
            let mut world = state.determinize(p, rng);
            world.step(legal[cands[chosen]]);

            // Guided rollout with fast prior policy
            let mut steps = 0usize;
            while !world.is_terminal() && steps < self.rollout_depth {
                steps += 1;
                let l = world.legal_actions();
                if l.is_empty() {
                    break;
                }
                let act = self.prior_bot.choose_action(&world, &l, rng);
                world.step(act);
            }
            let val = eval_state_with_genome(&world, p, &self.prior_bot.genome);
            visits[chosen] += 1;
            sum_val[chosen] += val;
        }

        let best_c = (0..k)
            .max_by(|&i, &j| {
                let mi = sum_val[i] / visits[i].max(1) as f64;
                let mj = sum_val[j] / visits[j].max(1) as f64;
                mi.partial_cmp(&mj).unwrap()
            })
            .unwrap();
        legal[cands[best_c]]
    }
}

// ---------------------------------------------------------------------------
// 6. Neural Policy Bot (MLP scoring `(obs, act_feat) -> logit`)
//    Loads weights trained by Rust ES/TD-Lambda OR PyTorch CUDA PPO/AlphaZero!
// ---------------------------------------------------------------------------
#[derive(Clone, Debug)]
pub struct MlpPolicyBot {
    pub label: String,
    pub hidden: usize,
    /// Input dim = OBS_DIM + ACT_DIM = 320
    pub w1: Vec<f32>, // [hidden * (OBS_DIM + ACT_DIM)]
    pub b1: Vec<f32>, // [hidden]
    pub w2: Vec<f32>, // [hidden]
    pub b2: f32,
}

impl MlpPolicyBot {
    pub const IN_DIM: usize = OBS_DIM + ACT_DIM;

    pub fn new_random(label: impl Into<String>, hidden: usize, rng: &mut Rng) -> Self {
        let scale1 = (2.0 / Self::IN_DIM as f64).sqrt();
        let scale2 = (2.0 / hidden as f64).sqrt();
        let w1 = (0..hidden * Self::IN_DIM)
            .map(|_| (rng.next_normal() * scale1) as f32)
            .collect();
        let b1 = vec![0.0; hidden];
        let w2 = (0..hidden)
            .map(|_| (rng.next_normal() * scale2) as f32)
            .collect();
        Self {
            label: label.into(),
            hidden,
            w1,
            b1,
            w2,
            b2: 0.0,
        }
    }

    pub fn score(&self, obs: &[f32; OBS_DIM], act: &[f32; ACT_DIM]) -> f32 {
        let mut out = self.b2;
        for h in 0..self.hidden {
            let row = &self.w1[h * Self::IN_DIM..(h + 1) * Self::IN_DIM];
            let mut sum = self.b1[h];
            for i in 0..OBS_DIM {
                sum += row[i] * obs[i];
            }
            for j in 0..ACT_DIM {
                sum += row[OBS_DIM + j] * act[j];
            }
            // Fast SiLU / ReLU activation (ReLU for blazing speed)
            if sum > 0.0 {
                out += self.w2[h] * sum;
            }
        }
        out
    }

    /// Saves flat binary weight file: magic(4) + hidden(u32) + b2(f32) + b1 + w2 + w1 (little-endian f32).
    pub fn save_bin(&self, path: &std::path::Path) -> std::io::Result<()> {
        use std::io::Write;
        let mut f = std::fs::File::create(path)?;
        f.write_all(b"MDN1")?;
        f.write_all(&(self.hidden as u32).to_le_bytes())?;
        f.write_all(&self.b2.to_le_bytes())?;
        for &v in &self.b1 {
            f.write_all(&v.to_le_bytes())?;
        }
        for &v in &self.w2 {
            f.write_all(&v.to_le_bytes())?;
        }
        for &v in &self.w1 {
            f.write_all(&v.to_le_bytes())?;
        }
        Ok(())
    }

    pub fn load_bin(label: impl Into<String>, path: &std::path::Path) -> std::io::Result<Self> {
        let bytes = std::fs::read(path)?;
        if bytes.len() < 12 || &bytes[0..4] != b"MDN1" {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "invalid MDN1 weight header",
            ));
        }
        let hidden = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
        if hidden == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "invalid MDN1 hidden size 0",
            ));
        }
        let b2 = f32::from_le_bytes(bytes[8..12].try_into().unwrap());
        if !b2.is_finite() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "non-finite MDN1 bias",
            ));
        }
        let expected = hidden
            .checked_mul(Self::IN_DIM + 2)
            .and_then(|n| n.checked_mul(4))
            .and_then(|n| n.checked_add(12))
            .ok_or_else(|| {
                std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "MDN1 weight size overflow",
                )
            })?;
        if bytes.len() != expected {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("weight size mismatch: got {}, expected {}", bytes.len(), expected),
            ));
        }
        let mut off = 12;
        let mut read_vec = |n: usize| -> std::io::Result<Vec<f32>> {
            let mut v = Vec::with_capacity(n);
            for _ in 0..n {
                let x = f32::from_le_bytes(bytes[off..off + 4].try_into().unwrap());
                if !x.is_finite() {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidData,
                        "non-finite MDN1 weight",
                    ));
                }
                v.push(x);
                off += 4;
            }
            Ok(v)
        };
        let b1 = read_vec(hidden)?;
        let w2 = read_vec(hidden)?;
        let w1 = read_vec(hidden * Self::IN_DIM)?;
        Ok(Self {
            label: label.into(),
            hidden,
            w1,
            b1,
            w2,
            b2,
        })
    }
}

impl Bot for MlpPolicyBot {
    fn name(&self) -> &str {
        &self.label
    }

    fn choose_action(&self, state: &GameState, legal: &[Action], _rng: &mut Rng) -> Action {
        if legal.len() == 1 {
            return legal[0];
        }
        let p = state.decision_player();
        let mut obs = [0.0f32; OBS_DIM];
        encode_obs(state, p, &mut obs);
        let mut act = [0.0f32; ACT_DIM];
        let mut best_s = f32::NEG_INFINITY;
        let mut best_a = legal[0];
        for &a in legal {
            encode_action(state, p, a, &mut act);
            // Hard tactical safety: always take an immediate winning play!
            if act[36] > 0.5 {
                return a;
            }
            let s = self.score(&obs, &act);
            if s > best_s {
                best_s = s;
                best_a = a;
            }
        }
        best_a
    }
}
