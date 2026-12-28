//! Belief-based search bots: `GrandmasterBot` (full-turn expectimax planner) and
//! `AlphaDealMctsBot` (information-set MCTS guided by the same evaluator).
//!
//! Planning never steps the real state. The engine only raises `RespondJsn` when the defender
//! really holds a Just Say No, and draws come from the real pile, so either would leak hidden
//! cards. Planning runs on `blind_state`, where every hidden card is an UNKNOWN placeholder and
//! Just Say No risk comes from the card-counting belief instead.

use crate::bots::{Bot, MlpPolicyBot};
use crate::cards::{CardCategory, CardDef, CardKind, Color, Ruleset, NUM_COLORS};
use crate::features::{encode_action, encode_obs, ACT_DIM, OBS_DIM};
use crate::rng::Rng;
use crate::state::{Action, GameState, PendingDecision, PendingEffect, PlayerState, Telemetry, MAX_PLAYERS};
use std::collections::HashMap;
use std::sync::Arc;

const SCALE: f64 = 110.0;
const WIN_POINTS: f64 = 1000.0;
const SECOND_SET_BONUS: f64 = 18.0;
const FRESH_TURN_POINTS: f64 = 16.0;
const DEBT_OWED_POINTS: f64 = 13.0;
const DEBT_HELD_POINTS: f64 = 11.0;
const UNKNOWN_KIND: CardKind = CardKind::Money(0);

type JsnDist = [f64; 4];
type JsnBeliefs = [JsnDist; MAX_PLAYERS];

// ---------------------------------------------------------------------------
// Table arithmetic
// ---------------------------------------------------------------------------

fn progress(size: usize, count: usize) -> f64 {
    let n = count.min(size);
    match size {
        2 => [0.0, 9.0, 34.0][n],
        3 => [0.0, 4.5, 12.5, 34.0][n],
        _ => [0.0, 3.0, 7.5, 13.5, 34.0][n],
    }
}

fn building_points(ruleset: Ruleset) -> f64 {
    match ruleset {
        Ruleset::Classic => 5.0,
        Ruleset::NoMercy => 7.0,
    }
}

/// Concave bank utility: Classic rewards a thick defensive bank, No Mercy flattens early because
/// Unfair Trade, Tax Collector and Heist all punish a big pile.
fn bank_points(ruleset: Ruleset, value: u32) -> f64 {
    let v = value as f64;
    let (first, second, w1, w2, w3) = match ruleset {
        Ruleset::Classic => (4.0, 14.0, 1.7, 1.2, 0.3),
        Ruleset::NoMercy => (3.0, 8.0, 1.7, 1.0, 0.15),
    };
    v.min(first) * w1 + (v.min(second) - first).max(0.0) * w2 + (v - second).max(0.0) * w3
}

fn marginal(ps: &PlayerState, cat: &[CardDef], color: Color, rainbow: bool, complete: u8) -> f64 {
    let count = ps.sets[color.idx()].len();
    let size = color.set_size();
    if count >= size {
        return 0.8;
    }
    if rainbow && !ps.has_non_rainbow_in(color, cat) {
        return 2.0;
    }
    let mut v = progress(size, count + 1) - progress(size, count);
    if count + 1 == size {
        v += match complete {
            0 => 0.0,
            1 => SECOND_SET_BONUS,
            _ => WIN_POINTS,
        };
    }
    v
}

/// Value to `ps` of receiving property `kind`, placed as well as possible.
fn add_value(ps: &PlayerState, cat: &[CardDef], kind: CardKind) -> f64 {
    let complete = ps.complete_sets_count(cat);
    match kind {
        CardKind::Property(c) => marginal(ps, cat, c, false, complete),
        CardKind::DualWild(a, b) => {
            marginal(ps, cat, a, false, complete).max(marginal(ps, cat, b, false, complete)) + 1.5
        }
        CardKind::RainbowWild => {
            Color::ALL
                .iter()
                .map(|&c| marginal(ps, cat, c, true, complete))
                .fold(2.0, f64::max)
                + 3.0
        }
        _ => 0.0,
    }
}

/// Cost to `ps` of losing `id` from the `color` group.
fn remove_value(ps: &PlayerState, cat: &[CardDef], color: Color, id: u16) -> f64 {
    let premium = match cat[id as usize].kind {
        CardKind::DualWild(_, _) => 1.5,
        CardKind::RainbowWild => 3.0,
        _ => 0.0,
    };
    let count = ps.sets[color.idx()].len();
    let size = color.set_size();
    if count == 0 || !ps.has_non_rainbow_in(color, cat) {
        return 2.0 + premium;
    }
    if count > size {
        return 1.0 + premium;
    }
    let mut v = progress(size, count) - progress(size, count - 1) + premium;
    if count == size {
        v += ps.buildings[color.idx()].len() as f64 * 5.0;
        if ps.complete_sets_count(cat) >= 2 {
            v += SECOND_SET_BONUS;
        }
    }
    v
}

fn super_sly_match(ps: &PlayerState, cat: &[CardDef], color: Color) -> bool {
    ps.sets
        .iter()
        .flatten()
        .any(|&id| cat[id as usize].kind.can_sit_on_color(color))
}

/// Combined benefit to `attacker` and harm to `victim` when `color`'s matching cards are swept.
fn super_sly_swing(attacker: &PlayerState, victim: &PlayerState, cat: &[CardDef], color: Color) -> (f64, f64, usize) {
    let mut taken = 0;
    let mut harm = 0.0;
    for c in Color::ALL {
        let mut broke_set = false;
        for &id in &victim.sets[c.idx()] {
            if !cat[id as usize].kind.can_sit_on_color(color) {
                continue;
            }
            taken += 1;
            if victim.is_complete_set(c, cat) {
                if !broke_set {
                    harm += remove_value(victim, cat, c, id);
                    broke_set = true;
                }
            } else {
                harm += remove_value(victim, cat, c, id).min(8.0);
            }
        }
    }
    let size = color.set_size();
    let before = attacker.sets[color.idx()].len();
    let mut gain = progress(size, before + taken) - progress(size, before);
    if taken > 0 && before < size && before + taken >= size {
        gain += match attacker.complete_sets_count(cat) {
            0 => 0.0,
            1 => SECOND_SET_BONUS,
            _ => WIN_POINTS,
        };
    }
    (gain, harm, taken)
}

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

fn action_card(s: &GameState, action: Action) -> Option<u16> {
    let (_, slot) = hand_slot(action);
    let slot = slot?;
    if let PendingDecision::DebtCardPlay { card_id, .. } = s.decision {
        return Some(card_id);
    }
    s.players[s.decision_player()].hand.get(slot as usize).copied()
}

fn action_kind(s: &GameState, action: Action) -> Option<CardKind> {
    action_card(s, action).map(|id| s.catalog[id as usize].kind)
}

fn attack_targets(s: &GameState, action: Action) -> [bool; MAX_PLAYERS] {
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
        Action::PlaySuperSlyDeal { color, .. } => {
            all_where(&|ps| super_sly_match(ps, &s.catalog, color))
        }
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

// ---------------------------------------------------------------------------
// Card-counting belief
// ---------------------------------------------------------------------------

/// Copies of each swing card that are neither in our hand nor publicly visible.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct UnseenThreats {
    pub just_say_no: usize,
    pub deal_breaker: usize,
    pub super_sly_deal: usize,
    pub market_crash: usize,
    pub repossession: usize,
    pub tough_luck: usize,
}

/// Everything `me` can infer from public information plus their own hand.
#[derive(Clone, Debug)]
pub struct Belief {
    pub me: usize,
    pub use_public_memory: bool,
    pub threats: UnseenThreats,
    /// Card ids that may be in any opponent hand or the draw pile, ascending.
    pub unseen: Vec<u16>,
    /// Publicly-known card ids currently sitting in each opponent's hand (e.g. from ToughLuck).
    pub known_hands: [Vec<u16>; MAX_PLAYERS],
    /// Per player: P(exactly 0, 1, 2, or 3+ Just Say No in hand).
    pub jsn: JsnBeliefs,
    outs: [usize; NUM_COLORS],
    set_theft: [f64; MAX_PLAYERS],
    wild_sweep: [f64; MAX_PLAYERS],
    category_share: [f64; 3],
    category_value: [f64; 3],
    unknown_value: f64,
}

/// Likelihood a rational defender declines to JSN a catastrophic bomb when holding a JSN.
pub(crate) const BOMB_DECLINE_JSN_LIKELIHOOD: f64 = 0.06;

/// Distribution of unknown JSN cards in `unknown_slots`, incorporating public negative-JSN evidence.
pub(crate) fn jsn_unknown_distribution(
    total: usize,
    unseen_jsn: usize,
    unknown_slots: usize,
    draws_since_no_jsn: Option<u8>,
    hard_no_jsn: bool,
) -> JsnDist {
    if unknown_slots == 0 || unseen_jsn == 0 || total == 0 {
        return [1.0, 0.0, 0.0, 0.0];
    }
    let Some(draws) = draws_since_no_jsn else {
        return count_distribution(total, unseen_jsn, unknown_slots, 1.6);
    };
    let new_slots = (draws as usize).min(unknown_slots);
    let old_slots = unknown_slots.saturating_sub(new_slots);
    if hard_no_jsn {
        if new_slots == 0 {
            return [1.0, 0.0, 0.0, 0.0];
        }
        return count_distribution(total, unseen_jsn, new_slots, 1.3);
    }
    let old_prior = count_distribution(total, unseen_jsn, old_slots, 1.6);
    let mut old_post = old_prior;
    let mut factor = BOMB_DECLINE_JSN_LIKELIHOOD;
    for p in old_post.iter_mut().skip(1) {
        *p *= factor;
        factor *= BOMB_DECLINE_JSN_LIKELIHOOD;
    }
    let norm: f64 = old_post.iter().sum();
    if norm > 1e-12 {
        old_post.iter_mut().for_each(|p| *p /= norm);
    }
    if new_slots == 0 {
        return old_post;
    }
    let mut combined = [0.0; 4];
    let rem_total = total.saturating_sub(old_slots);
    for (k_old, &p_old) in old_post.iter().enumerate() {
        if p_old <= 0.0 {
            continue;
        }
        let rem_jsn = unseen_jsn.saturating_sub(k_old);
        let new_dist = count_distribution(rem_total, rem_jsn, new_slots, 1.3);
        for (k_new, &p_new) in new_dist.iter().enumerate() {
            combined[(k_old + k_new).min(3)] += p_old * p_new;
        }
    }
    combined
}

/// Public-memory multiplier for sampling `kind` into `o`'s unknown hand slots.
pub(crate) fn public_memory_sampling_multiplier(
    state: &GameState,
    o: usize,
    kind: CardKind,
    unknown_slots: usize,
    use_public_memory: bool,
) -> f64 {
    if !use_public_memory || unknown_slots == 0 {
        return 1.0;
    }
    let pm = &state.public_memory;
    let mut mult = 1.0;
    if let Some(d) = pm.draws_since_empty_category[o][kind.category() as usize] {
        let frac = (d as usize).min(unknown_slots) as f64 / unknown_slots as f64;
        mult *= frac;
    }
    if kind == CardKind::JustSayNo {
        if let Some(d) = pm.draws_since_no_jsn[o] {
            let new_frac = (d as usize).min(unknown_slots) as f64 / unknown_slots as f64;
            let jsn_mult = if pm.hard_no_jsn[o] {
                new_frac
            } else {
                new_frac + (1.0 - new_frac) * BOMB_DECLINE_JSN_LIKELIHOOD
            };
            mult = mult.min(jsn_mult);
        }
    }
    mult
}

/// Distribution of how many of `copies` land in a `hand`-card sample from `total` cards, where
/// each copy is `bias` times likelier to still be held than an ordinary card.
fn count_distribution(total: usize, copies: usize, hand: usize, bias: f64) -> JsnDist {
    let mut dist = [1.0, 0.0, 0.0, 0.0];
    for drawn in 0..hand.min(total) {
        let mut next = [0.0; 4];
        for (k, &p) in dist.iter().enumerate() {
            if p == 0.0 {
                continue;
            }
            let copies_left = copies.saturating_sub(k) as f64 * bias;
            let others_left = (total - copies).saturating_sub(drawn.saturating_sub(k)) as f64;
            let pool = copies_left + others_left;
            let hit = if pool > 0.0 { copies_left / pool } else { 0.0 };
            next[(k + 1).min(3)] += p * hit;
            next[k] += p * (1.0 - hit);
        }
        dist = next;
    }
    dist
}

fn at_least(dist: &JsnDist, k: usize) -> f64 {
    dist.iter().skip(k).sum()
}

impl Belief {
    pub fn new(state: &GameState, me: usize) -> Self {
        Self::with_memory(state, me, true)
    }

    pub fn with_memory(state: &GameState, me: usize, use_public_memory: bool) -> Self {
        let cat = &state.catalog;
        let mut seen = vec![false; cat.len()];
        for &id in state.players[me].hand.iter().chain(&state.discard_pile) {
            seen[id as usize] = true;
        }
        for ps in &state.players {
            for &id in ps
                .bank
                .iter()
                .chain(ps.sets.iter().flatten())
                .chain(ps.buildings.iter().flatten())
            {
                seen[id as usize] = true;
            }
        }
        match &state.decision {
            PendingDecision::DebtCardPlay { card_id, .. } => seen[*card_id as usize] = true,
            PendingDecision::AssignTaxCard { card_id, remaining, .. } => {
                for &id in remaining.iter().chain(std::iter::once(card_id)) {
                    seen[id as usize] = true;
                }
            }
            PendingDecision::AssignRepossessionCard {
                card_id,
                remaining,
                shacks,
                ..
            } => {
                seen[*card_id as usize] = true;
                for &(_, id) in remaining {
                    seen[id as usize] = true;
                }
                for &(_, id) in shacks {
                    seen[id as usize] = true;
                }
            }
            _ => {}
        }

        let mut known_hands: [Vec<u16>; MAX_PLAYERS] = std::array::from_fn(|_| Vec::new());
        if use_public_memory {
            for o in 0..state.num_players {
                if o == me {
                    continue;
                }
                let cap = state.players[o].hand.len();
                for &id in &state.public_memory.known_hand[o] {
                    if known_hands[o].len() >= cap {
                        break;
                    }
                    let idx = id as usize;
                    if idx < cat.len() && !seen[idx] {
                        seen[idx] = true;
                        known_hands[o].push(id);
                    }
                }
            }
        }

        let unseen: Vec<u16> = (0..cat.len() as u16).filter(|&id| !seen[id as usize]).collect();

        let mut threats = UnseenThreats::default();
        let mut outs = [0usize; NUM_COLORS];
        let mut category_count = [0usize; 3];
        let mut category_sum = [0.0f64; 3];
        let view = HandView::new(state, me, 4.5);
        for &id in &unseen {
            let kind = cat[id as usize].kind;
            match kind {
                CardKind::JustSayNo => threats.just_say_no += 1,
                CardKind::DealBreaker => threats.deal_breaker += 1,
                CardKind::SuperSlyDeal => threats.super_sly_deal += 1,
                CardKind::MarketCrash => threats.market_crash += 1,
                CardKind::Repossession => threats.repossession += 1,
                CardKind::ToughLuck => threats.tough_luck += 1,
                _ => {}
            }
            if kind.is_property_like() {
                for c in Color::ALL {
                    if kind.can_sit_on_color(c) {
                        outs[c.idx()] += 1;
                    }
                }
            }
            let k = kind.category() as usize;
            category_count[k] += 1;
            category_sum[k] += view.value(kind);
        }
        let total = unseen.len();
        let mut category_share = [0.0; 3];
        let mut category_value = [0.0; 3];
        for k in 0..3 {
            category_share[k] = category_count[k] as f64 / total.max(1) as f64;
            category_value[k] = category_sum[k] / category_count[k].max(1) as f64;
        }
        let unknown_value = if total == 0 {
            0.0
        } else {
            category_sum.iter().sum::<f64>() / total as f64
        };

        let steals = threats.deal_breaker
            + threats.super_sly_deal
            + threats.market_crash
            + threats.repossession;
        let mut jsn = [[1.0, 0.0, 0.0, 0.0]; MAX_PLAYERS];
        let mut holds_steal = [0.0; MAX_PLAYERS];
        let mut holds_sweep = [0.0; MAX_PLAYERS];
        for (o, ps) in state.players.iter().enumerate() {
            let unknown_slots = ps.hand.len().saturating_sub(known_hands[o].len());
            if o != me {
                let known_jsn = known_hands[o]
                    .iter()
                    .filter(|&&id| cat[id as usize].kind == CardKind::JustSayNo)
                    .count();
                let unk_dist = jsn_unknown_distribution(
                    total,
                    threats.just_say_no,
                    unknown_slots,
                    if use_public_memory {
                        state.public_memory.draws_since_no_jsn[o]
                    } else {
                        None
                    },
                    state.public_memory.hard_no_jsn[o],
                );
                let mut dist = [0.0; 4];
                for (k, &p) in unk_dist.iter().enumerate() {
                    dist[(k + known_jsn).min(3)] += p;
                }
                jsn[o] = dist;
            }
            let has_known_steal = known_hands[o].iter().any(|&id| {
                matches!(
                    cat[id as usize].kind,
                    CardKind::DealBreaker
                        | CardKind::SuperSlyDeal
                        | CardKind::MarketCrash
                        | CardKind::Repossession
                )
            });
            let has_known_sweep = known_hands[o]
                .iter()
                .any(|&id| cat[id as usize].kind == CardKind::SuperSlyDeal);
            let next_hand = unknown_slots + 2;
            holds_steal[o] = if has_known_steal {
                1.0
            } else {
                at_least(&count_distribution(total, steals, next_hand, 1.25), 1)
            };
            holds_sweep[o] = if has_known_sweep {
                1.0
            } else {
                at_least(
                    &count_distribution(total, threats.super_sly_deal, next_hand, 1.25),
                    1,
                )
            };
        }
        let mut set_theft = [0.0; MAX_PLAYERS];
        let mut wild_sweep = [0.0; MAX_PLAYERS];
        for q in 0..state.num_players {
            let mut safe_steal = 1.0;
            let mut safe_sweep = 1.0;
            for o in (0..state.num_players).filter(|&o| o != q) {
                safe_steal *= 1.0 - holds_steal[o];
                safe_sweep *= 1.0 - holds_sweep[o];
            }
            set_theft[q] = 1.0 - safe_steal;
            wild_sweep[q] = 1.0 - safe_sweep;
        }

        Self {
            me,
            use_public_memory,
            threats,
            unseen,
            known_hands,
            jsn,
            outs,
            set_theft,
            wild_sweep,
            category_share,
            category_value,
            unknown_value,
        }
    }

    pub fn p_has_jsn(&self, opponent: usize) -> f64 {
        at_least(&self.jsn[opponent], 1)
    }

    /// Samples a full world from `me`'s information set. Publicly-known opponent cards are pinned,
    /// and unknown opponent slots are weighted towards retained cards while respecting negative
    /// JSN / ToughLuck category evidence.
    pub fn sample_world(&self, state: &GameState, rng: &mut Rng) -> GameState {
        let mut world = state.clone();
        world.telemetry = Telemetry::new();
        let mut pool = self.unseen.clone();
        let first = rng.gen_range(state.num_players);
        for offset in 0..state.num_players {
            let o = (first + offset) % state.num_players;
            if o == self.me {
                continue;
            }
            let size = state.players[o].hand.len();
            world.players[o].hand.clear();
            world.players[o].hand.extend_from_slice(&self.known_hands[o]);
            let unknown_slots = size.saturating_sub(world.players[o].hand.len());
            let mut weights: Vec<f64> = pool
                .iter()
                .map(|&id| {
                    let kind = state.catalog[id as usize].kind;
                    retention(&state.players[o], &state.catalog, kind)
                        * public_memory_sampling_multiplier(
                            state,
                            o,
                            kind,
                            unknown_slots,
                            self.use_public_memory,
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
        world.rng = Rng::from_seed(rng.next_u64());
        world
    }
}

fn retention(ps: &PlayerState, cat: &[CardDef], kind: CardKind) -> f64 {
    match kind {
        CardKind::JustSayNo => 1.7,
        CardKind::DealBreaker => 1.45,
        CardKind::SuperSlyDeal | CardKind::MarketCrash | CardKind::Repossession => 1.3,
        CardKind::House | CardKind::Hotel | CardKind::DoubleTheRent => 1.3,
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
            } else if count > 0 {
                0.55
            } else {
                0.85
            }
        }
        _ => 1.0,
    }
}

/// `state` as `me` sees it: hidden cards become UNKNOWN placeholders that nobody can plan with.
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
    let players = state
        .players
        .iter()
        .enumerate()
        .map(|(o, ps)| PlayerState {
            hand: if o == me {
                ps.hand.clone()
            } else {
                vec![unknown; ps.hand.len()]
            },
            bank: ps.bank.clone(),
            sets: ps.sets.clone(),
            buildings: ps.buildings.clone(),
            debt_chips_available: ps.debt_chips_available,
            debt_owed_to: ps.debt_owed_to.clone(),
        })
        .collect();
    let drawable = state.draw_pile.len() + state.discard_pile.len();
    GameState {
        ruleset: state.ruleset,
        catalog: Arc::new(catalog),
        num_players: state.num_players,
        players,
        draw_pile: vec![unknown; drawable.min(24)],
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

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

struct HandView<'a> {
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
}

impl<'a> HandView<'a> {
    fn new(s: &'a GameState, q: usize, unknown_value: f64) -> Self {
        let cat = &s.catalog[..];
        let ps = &s.players[q];
        let mut rents = [0u8; NUM_COLORS];
        for c in Color::ALL {
            rents[c.idx()] = ps.rent_for_color(c, s.ruleset, cat);
        }
        let mut opp_complete = false;
        let mut opp_bank = 0;
        for (_, os) in s.players.iter().enumerate().filter(|&(o, _)| o != q) {
            opp_complete |= os.complete_sets_count(cat) > 0;
            opp_bank = opp_bank.max(os.bank_value(cat));
        }
        Self {
            ruleset: s.ruleset,
            ps,
            cat,
            rents,
            best_rent: rents.iter().copied().max().unwrap_or(0) as f64,
            complete: ps.complete_sets_count(cat),
            bank: ps.bank_value(cat),
            opponents: (s.num_players - 1) as f64,
            opp_complete,
            opp_bank,
            unknown_value,
        }
    }

    /// Points for still holding `kind` at the end of the turn.
    fn value(&self, kind: CardKind) -> f64 {
        let spread = 1.0 + 0.3 * (self.opponents - 1.0);
        let pair_rent = |a: Color, b: Color| self.rents[a.idx()].max(self.rents[b.idx()]) as f64;
        match kind {
            CardKind::Money(0) => self.unknown_value,
            CardKind::Money(v) => match self.ruleset {
                Ruleset::Classic => 0.3 + 0.35 * v as f64,
                Ruleset::NoMercy => 0.6 + 0.3 * v as f64,
            },
            CardKind::Property(_) | CardKind::DualWild(_, _) | CardKind::RainbowWild => {
                1.0 + 0.5 * add_value(self.ps, self.cat, kind).min(30.0)
            }
            CardKind::JustSayNo => 10.0 + 3.0 * self.complete as f64,
            CardKind::DealBreaker => 12.0 + if self.opp_complete { 5.0 } else { 0.0 },
            CardKind::SuperSlyDeal => 9.0,
            CardKind::MarketCrash => 8.5,
            CardKind::Repossession => 8.5,
            CardKind::GoAgain => 8.0,
            CardKind::SlyDeal => 8.0,
            CardKind::Yoink => 8.0,
            CardKind::ToughLuck => 7.0,
            CardKind::PassGoGoGo => 6.5,
            CardKind::DebtCollector => 6.0,
            CardKind::PassGo => 5.0,
            CardKind::ForcedDebt => 5.5,
            CardKind::ForcedDeal => 5.5,
            CardKind::Heist => 5.0,
            CardKind::Shack => 5.0,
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
        let mut values = [0.0f64; 32];
        let mut n = 0;
        let mut jsn = 0usize;
        for &id in self.ps.hand.iter().take(values.len()) {
            let kind = self.cat[id as usize].kind;
            let mut v = self.value(kind);
            if kind == CardKind::JustSayNo {
                v *= [1.0, 0.8, 0.5, 0.35, 0.2][jsn.min(4)];
                jsn += 1;
            }
            values[n] = v;
            n += 1;
        }
        let values = &mut values[..n];
        values.sort_unstable_by(f64::total_cmp);
        values[n.saturating_sub(7)..].iter().sum()
    }

    /// Whether hand properties alone can finish the third set within one future turn.
    fn burst_ready(&self) -> bool {
        let needed = 3usize.saturating_sub(self.complete as usize);
        if needed == 0 {
            return true;
        }
        let kinds = || self.ps.hand.iter().map(|&id| self.cat[id as usize].kind);
        let wilds = kinds()
            .filter(|k| matches!(k, CardKind::DualWild(_, _) | CardKind::RainbowWild))
            .count();
        let mut options = [(usize::MAX, 0usize); NUM_COLORS];
        for c in Color::ALL {
            let count = self.ps.sets[c.idx()].len();
            if count >= c.set_size() {
                continue;
            }
            let deficit = c.set_size() - count;
            let natural = kinds().filter(|&k| k == CardKind::Property(c)).count();
            let usable_wilds = kinds()
                .filter(|k| !matches!(k, CardKind::Property(_)) && k.can_sit_on_color(c))
                .count();
            let from_wilds = deficit.saturating_sub(natural);
            if deficit <= 3 && from_wilds <= usable_wilds {
                options[c.idx()] = (deficit, from_wilds);
            }
        }
        options.sort_unstable();
        let chosen = &options[..needed];
        chosen.iter().all(|&(d, _)| d != usize::MAX)
            && chosen.iter().map(|&(d, _)| d).sum::<usize>() <= 3
            && chosen.iter().map(|&(_, w)| w).sum::<usize>() <= wilds
    }
}

fn table_points(s: &GameState, q: usize, outs: &[usize; NUM_COLORS]) -> (f64, u8) {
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
        let mut v = progress(size, count);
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
        pts += SECOND_SET_BONUS;
    }
    pts += best_rent as f64 * 0.7 + bank_points(s.ruleset, ps.bank_value(cat));
    (pts, complete)
}

fn points(s: &GameState, q: usize, belief: &Belief) -> f64 {
    let cat = &s.catalog;
    let ps = &s.players[q];
    let (mut score, complete) = table_points(s, q, &belief.outs);
    let view = HandView::new(s, q, belief.unknown_value);
    score += view.total();

    let jsn = ps.hand.iter().filter(|&&id| cat[id as usize].kind == CardKind::JustSayNo).count();
    let unprotected = 0.3f64.powi(jsn.min(3) as i32);
    let burst = complete < 3 && view.burst_ready();
    if burst {
        score += 20.0;
    }
    if complete > 0 {
        let mut loss = if complete >= 2 { 42.0 } else { 24.0 };
        if burst {
            loss *= 0.6;
        }
        score -= belief.set_theft[q] * unprotected * loss;
    }
    if s.ruleset == Ruleset::NoMercy {
        let wilds = ps
            .sets
            .iter()
            .flatten()
            .filter(|&&id| {
                matches!(cat[id as usize].kind, CardKind::DualWild(_, _) | CardKind::RainbowWild)
            })
            .count();
        score -= belief.wild_sweep[q] * unprotected * wilds as f64 * 4.0;
        score -= ps.debt_owed_to.len() as f64 * DEBT_OWED_POINTS;
    }

    let mut worst = 0.0f64;
    let mut sum = 0.0;
    for (o, os) in s.players.iter().enumerate().filter(|&(o, _)| o != q) {
        let (table, o_complete) = table_points(s, o, &belief.outs);
        let mut threat = table * 0.85 + os.hand.len() as f64 * 3.0;
        if o_complete >= 2 {
            threat += 14.0;
        }
        for &creditor in &os.debt_owed_to {
            threat -= 5.0;
            if creditor as usize == q {
                score += DEBT_HELD_POINTS;
            }
        }
        worst = worst.max(threat);
        sum += threat;
    }
    score - (0.72 * worst + 0.28 * sum / (s.num_players - 1) as f64)
}

fn squash(pts: f64) -> f64 {
    0.98 * (pts / SCALE).tanh()
}

fn utility(s: &GameState, q: usize, belief: &Belief) -> f64 {
    match s.winner {
        Some(w) if w == q => 1.0,
        Some(_) => -1.0,
        None if s.is_draw => 0.0,
        None => squash(points(s, q, belief)),
    }
}

// ---------------------------------------------------------------------------
// Cloneless tactics: move ordering, rollout policy, and forced sub-decisions
// ---------------------------------------------------------------------------

struct Tactics<'a> {
    s: &'a GameState,
    p: usize,
    view: HandView<'a>,
    weight: [f64; MAX_PLAYERS],
}

impl<'a> Tactics<'a> {
    fn new(s: &'a GameState, unknown_value: f64) -> Self {
        let p = s.decision_player();
        let standing = |o: usize| standing(s, o);
        let leader = (0..s.num_players)
            .filter(|&o| o != p)
            .max_by(|&a, &b| standing(a).total_cmp(&standing(b)))
            .unwrap_or(p);
        let base = 0.28 / (s.num_players - 1) as f64;
        let mut weight = [base; MAX_PLAYERS];
        weight[leader] += 0.72;
        Self {
            s,
            p,
            view: HandView::new(s, p, unknown_value),
            weight,
        }
    }

    fn bank_gain(&self, extra: u32) -> f64 {
        let bank = self.view.bank;
        bank_points(self.s.ruleset, bank + extra) - bank_points(self.s.ruleset, bank)
    }

    fn charge(&self, amount: u32, target: Option<u8>) -> f64 {
        let mut collected = 0;
        let mut v = 0.0;
        for (o, os) in self.s.players.iter().enumerate() {
            if o == self.p || target.is_some_and(|t| t as usize != o) {
                continue;
            }
            let payable = os.total_payable_value(&self.s.catalog);
            let bank = os.bank_value(&self.s.catalog);
            let paid = amount.min(payable);
            collected += paid;
            v += self.weight[o] * paid as f64 * 0.9;
            v += paid.saturating_sub(bank) as f64 * (1.0 + 1.5 * self.weight[o]);
            if self.s.ruleset == Ruleset::NoMercy && payable < amount && os.debt_chips_available > 0 {
                v += DEBT_HELD_POINTS + 5.0 * self.weight[o];
            }
        }
        v + self.bank_gain(collected)
    }

    fn crash_pick(&self, victim: usize) -> f64 {
        let vs = &self.s.players[victim];
        let mut best = 0.0f64;
        for c in Color::ALL {
            for &id in &vs.sets[c.idx()] {
                best = best.max(theft_swing(self.s, self.p, victim, c, id, self.weight[victim]));
            }
        }
        best
    }

    /// Estimated point swing of `a`, net of the card it spends.
    fn score(&self, a: Action) -> f64 {
        let s = self.s;
        let cat = &s.catalog;
        let ps = &s.players[self.p];
        let kind = action_kind(s, a);
        let cost = kind.map_or(0.0, |k| self.view.value(k));
        let bank_value = action_card(s, a).map_or(0, |id| cat[id as usize].bank_value as u32);
        match a {
            Action::EndTurn => 0.0,
            Action::BankCard { .. } => self.bank_gain(bank_value) - cost,
            Action::PlayProperty { color, .. } => {
                let rainbow = kind == Some(CardKind::RainbowWild);
                let wild = kind.is_some_and(|k| matches!(k, CardKind::DualWild(_, _) | CardKind::RainbowWild));
                marginal(ps, cat, color, rainbow, self.view.complete) + if wild { 1.5 } else { 0.0 } - cost
                    + 1.0
            }
            Action::FlipWild { from_color, card_idx, to_color } => {
                let id = ps.sets[from_color.idx()][card_idx as usize];
                let k = cat[id as usize].kind;
                let premium = if k == CardKind::RainbowWild { 3.0 } else { 1.5 };
                marginal(ps, cat, to_color, k == CardKind::RainbowWild, self.view.complete) + premium
                    - remove_value(ps, cat, from_color, id)
                    - 0.3
            }
            Action::PlayPassGo { .. } => {
                let held = ps.hand.len();
                let draws = if kind == Some(CardKind::PassGo) {
                    2
                } else {
                    8usize.saturating_sub(held.max(1))
                };
                let info = if s.plays_left > 1 { 3.0 } else { 0.0 };
                draws as f64 * self.view.unknown_value - cost + if draws > 0 { info } else { 0.0 }
            }
            Action::PlayGoAgain { .. } => {
                if s.plays_left <= 1 {
                    FRESH_TURN_POINTS + 2.0 * self.view.unknown_value - cost
                } else {
                    -6.0
                }
            }
            Action::PlayHouse { .. } | Action::PlayHotel { .. } | Action::PlayShack { .. } => {
                let rent = match a {
                    Action::PlayHouse { color, .. }
                    | Action::PlayHotel { color, .. }
                    | Action::PlayShack { color, .. } => self.view.rents[color.idx()] as f64,
                    _ => 0.0,
                };
                building_points(s.ruleset) + 1.5 + 0.2 * rent - cost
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
                let id = s.players[t].sets[color.idx()][card_idx as usize];
                theft_swing(s, self.p, t, color, id, self.weight[t]) - cost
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
                theft_swing(s, self.p, t, target_color, theirs, self.weight[t])
                    - remove_value(ps, cat, my_color, mine)
                    - self.weight[t] * add_value(&s.players[t], cat, cat[mine as usize].kind)
                    - cost
            }
            Action::PlayDealBreaker { target, color, .. } => {
                let t = target as usize;
                self.deal_breaker_swing(t, color) - cost
            }
            Action::PlayForcedDebt { target, .. } => {
                DEBT_HELD_POINTS + 5.0 * self.weight[target as usize] - cost
            }
            Action::PlayHeist { .. } => {
                let mut taken = 0;
                let mut harm = 0.0;
                for (o, os) in s.players.iter().enumerate().filter(|&(o, _)| o != self.p) {
                    let top = os.bank.iter().map(|&id| cat[id as usize].bank_value).max().unwrap_or(0);
                    taken += top as u32;
                    harm += self.weight[o] * top as f64 * 0.9;
                }
                self.bank_gain(taken) + harm - cost
            }
            Action::PlayUnfairTrade { target, .. } => {
                let theirs = s.players[target as usize].bank_value(cat);
                let swing = bank_points(s.ruleset, theirs) - bank_points(s.ruleset, self.view.bank);
                swing * (1.0 + 0.85 * self.weight[target as usize]) - cost
            }
            Action::PlayTaxCollector { target, .. } => {
                let os = &s.players[target as usize];
                let top = os.bank.iter().map(|&id| cat[id as usize].bank_value).max().unwrap_or(0) as u32;
                let rest = os.bank_value(cat).saturating_sub(top);
                self.bank_gain(rest / (s.num_players - 1) as u32)
                    + self.weight[target as usize] * rest as f64 * 0.9
                    - cost
            }
            Action::PlayMarketCrash { .. } => {
                (0..s.num_players)
                    .filter(|&o| o != self.p)
                    .map(|o| self.crash_pick(o))
                    .sum::<f64>()
                    - cost
            }
            Action::PlaySuperSlyDeal { color, .. } => {
                let mut v = -cost;
                for (o, os) in s.players.iter().enumerate().filter(|&(o, _)| o != self.p) {
                    let (gain, harm, _) = super_sly_swing(ps, os, cat, color);
                    v += gain + harm * self.weight[o];
                }
                v
            }
            Action::PlayRepossession { target, .. } => {
                let t = target as usize;
                let (table, _) = table_points(s, t, &[1; NUM_COLORS]);
                let holdings = (table - bank_points(s.ruleset, s.players[t].bank_value(cat)) - 5.0).max(0.0);
                let share = 1.0 / (s.num_players - 1) as f64;
                holdings * (0.7 * share + 0.85 * self.weight[t]) - cost
            }
            Action::PlayToughLuck { target, category, .. } => {
                let share = match category {
                    CardCategory::Property => 0.33,
                    CardCategory::Action => 0.48,
                    CardCategory::Money => 0.12,
                };
                let info = if s.plays_left > 1 { 2.0 } else { 0.0 };
                s.players[target as usize].hand.len() as f64 * share * 6.5 + info - cost
            }
            Action::SettleDebt { debt_idx, .. } => {
                let creditor = ps.debt_owed_to[debt_idx as usize] as usize;
                -cost - kind.map_or(0.0, |k| gift_danger(s, self.p, creditor, k, bank_value))
            }
            _ => 0.0,
        }
    }

    fn deal_breaker_swing(&self, victim: usize, color: Color) -> f64 {
        let vs = &self.s.players[victim];
        let cat = &self.s.catalog;
        let gain = 34.0
            + match self.view.complete {
                0 => 0.0,
                1 => SECOND_SET_BONUS,
                _ => WIN_POINTS,
            };
        let gain = if self.s.players[self.p].is_complete_set(color, cat) { 5.0 } else { gain };
        let harm = 34.0
            + if vs.complete_sets_count(cat) >= 2 { SECOND_SET_BONUS + 14.0 } else { 0.0 };
        gain + harm * self.weight[victim]
            + vs.buildings[color.idx()].len() as f64 * building_points(self.s.ruleset)
    }
}

fn standing(s: &GameState, o: usize) -> f64 {
    let ps = &s.players[o];
    ps.complete_sets_count(&s.catalog) as f64 * 40.0
        + ps.total_properties() as f64 * 5.0
        + ps.bank_value(&s.catalog) as f64 * 0.6
        + ps.hand.len() as f64
}

fn theft_swing(s: &GameState, thief: usize, victim: usize, color: Color, id: u16, victim_weight: f64) -> f64 {
    let cat = &s.catalog;
    add_value(&s.players[thief], cat, cat[id as usize].kind)
        + victim_weight * remove_value(&s.players[victim], cat, color, id)
}

/// How much `creditor` gains by immediately playing `kind` handed over in debt settlement.
fn gift_danger(s: &GameState, debtor: usize, creditor: usize, kind: CardKind, bank_value: u32) -> f64 {
    let cat = &s.catalog;
    let cs = &s.players[creditor];
    let ds = &s.players[debtor];
    let banked = bank_value as f64 * 1.2;
    let best_rent = |colors: &[Color]| {
        colors
            .iter()
            .map(|&c| cs.rent_for_color(c, s.ruleset, cat) as f64)
            .fold(0.0, f64::max)
    };
    let payable = ds.total_payable_value(cat) as f64;
    let charge = |amount: f64| amount.min(payable) * 2.2 + if amount > payable { 16.0 } else { 0.0 };
    match kind {
        CardKind::Property(_) | CardKind::DualWild(_, _) | CardKind::RainbowWild => add_value(cs, cat, kind),
        CardKind::DualRent(a, b) => banked.max(if best_rent(&[a, b]) > 0.0 { charge(best_rent(&[a, b])) } else { 0.0 }),
        CardKind::DualDoubleRent(a, b) => {
            banked.max(if best_rent(&[a, b]) > 0.0 { charge(2.0 * best_rent(&[a, b])) } else { 0.0 })
        }
        CardKind::WildRent | CardKind::WildDoubleRent => {
            let mult = if kind == CardKind::WildRent { 1.0 } else { 2.0 };
            let rent = best_rent(&Color::ALL);
            banked.max(if rent > 0.0 { charge(mult * rent) } else { 0.0 })
        }
        CardKind::Yoink => banked.max(charge(10.0)),
        CardKind::DealBreaker => banked.max(ds.complete_sets_count(cat) as f64 * 60.0),
        CardKind::SuperSlyDeal | CardKind::MarketCrash => {
            banked.max(8.0 * ds.total_properties().min(3) as f64 + 25.0 * ds.complete_sets_count(cat) as f64)
        }
        CardKind::Repossession => {
            banked.max(8.0 * ds.total_properties().saturating_sub(1) as f64 + 25.0 * ds.complete_sets_count(cat) as f64)
        }
        CardKind::ToughLuck => banked.max(ds.hand.len() as f64 * 4.0),
        CardKind::PassGoGoGo => banked.max(7usize.saturating_sub(cs.hand.len()) as f64 * 4.0),
        CardKind::Shack => if cs.total_properties() > 0 { 9.0 } else { banked },
        CardKind::ForcedDebt => 14.0,
        CardKind::UnfairTrade => {
            banked.max((ds.bank_value(cat) as f64 - cs.bank_value(cat) as f64) * 1.5)
        }
        CardKind::Heist | CardKind::TaxCollector => banked.max(ds.bank_value(cat) as f64 * 0.8),
        _ => banked,
    }
}

/// Points at stake for `defender` (including the attacker's gain) if `effect` resolves.
fn effect_severity(s: &GameState, attacker: usize, defender: usize, effect: &PendingEffect) -> f64 {
    let cat = &s.catalog;
    let atk = &s.players[attacker];
    let def = &s.players[defender];
    let bank = def.bank_value(cat);
    let completes = |ps: &PlayerState| ps.complete_sets_count(cat);
    match effect {
        PendingEffect::ChargeRent { amount }
        | PendingEffect::DebtCollector { amount }
        | PendingEffect::Birthday { amount }
        | PendingEffect::Yoink { amount } => {
            let amount = *amount as u32;
            let payable = def.total_payable_value(cat);
            let paid = amount.min(payable);
            let shortfall = s.ruleset == Ruleset::NoMercy && payable < amount && def.debt_chips_available > 0;
            bank_points(s.ruleset, bank) - bank_points(s.ruleset, bank - paid.min(bank))
                + paid as f64 * 0.5
                + paid.saturating_sub(bank) as f64 * 3.5
                + if shortfall { DEBT_OWED_POINTS } else { 0.0 }
        }
        PendingEffect::SlyDeal { color, card_id } => {
            remove_value(def, cat, *color, *card_id) + 0.7 * add_value(atk, cat, cat[*card_id as usize].kind)
        }
        PendingEffect::ForcedDeal { my_card_id, target_color, target_card_id, .. } => {
            remove_value(def, cat, *target_color, *target_card_id)
                + 0.7 * add_value(atk, cat, cat[*target_card_id as usize].kind)
                - add_value(def, cat, cat[*my_card_id as usize].kind).min(25.0)
        }
        PendingEffect::DealBreaker { .. } => {
            58.0 + if completes(def) >= 2 { SECOND_SET_BONUS } else { 0.0 }
                + if completes(atk) >= 2 { WIN_POINTS } else { 0.0 }
        }
        PendingEffect::ForcedDebt => DEBT_OWED_POINTS,
        PendingEffect::Heist => {
            def.bank.iter().map(|&id| cat[id as usize].bank_value).max().unwrap_or(0) as f64 * 1.6
        }
        PendingEffect::UnfairTrade => (bank as f64 - atk.bank_value(cat) as f64) * 1.3,
        PendingEffect::TaxCollector => {
            let top = def.bank.iter().map(|&id| cat[id as usize].bank_value).max().unwrap_or(0) as u32;
            bank.saturating_sub(top) as f64 * 1.4
        }
        PendingEffect::MarketCrash => {
            let mut worst = 0.0f64;
            for c in Color::ALL {
                for &id in &def.sets[c.idx()] {
                    worst = worst.max(theft_swing(s, attacker, defender, c, id, 1.0));
                }
            }
            worst
        }
        PendingEffect::SuperSlyDeal { color } => {
            let (gain, harm, _) = super_sly_swing(atk, def, cat, *color);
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
    }
}

/// Cheapest set of table cards covering the remaining bill, found by exact 0/1 knapsack.
fn payment_choice(s: &GameState, payer: usize, creditor: usize, due: usize) -> Option<Action> {
    let cat = &s.catalog;
    let ps = &s.players[payer];
    let cs = &s.players[creditor];
    let bank = ps.bank_value(cat);
    let bank_rate = bank_points(s.ruleset, bank) / bank.max(1) as f64;
    let mut items: Vec<(Action, usize, f64)> = Vec::with_capacity(24);
    for (i, &id) in ps.bank.iter().enumerate() {
        let v = cat[id as usize].bank_value as usize;
        items.push((Action::PayBank { bank_idx: i as u8 }, v, v as f64 * (bank_rate + 0.4) + 0.01));
    }
    for c in Color::ALL {
        for (i, &id) in ps.sets[c.idx()].iter().enumerate() {
            let v = cat[id as usize].bank_value as usize;
            if v > 0 {
                let shack = if ps.has_shack(c, cat) && ps.sets[c.idx()].len() == 1 {
                    1.7 * building_points(s.ruleset)
                } else {
                    0.0
                };
                let cost = remove_value(ps, cat, c, id) + 0.7 * add_value(cs, cat, cat[id as usize].kind) + shack;
                items.push((Action::PayProp { color: c, prop_idx: i as u8 }, v, cost));
            }
        }
        for (i, &id) in ps.buildings[c.idx()].iter().enumerate() {
            let v = cat[id as usize].bank_value as usize;
            items.push((
                Action::PayBuilding { color: c, bld_idx: i as u8 },
                v,
                building_points(s.ruleset) + 1.0 + v as f64 * 0.5,
            ));
        }
    }
    items.truncate(64);
    let due = due.clamp(1, 255);
    let mut best = [(f64::INFINITY, 0u64); 256];
    best[0] = (0.0, 0);
    for (i, &(_, v, cost)) in items.iter().enumerate() {
        for paid in (0..due).rev() {
            let (c0, mask) = best[paid];
            if !c0.is_finite() {
                continue;
            }
            let next = (paid + v).min(due);
            if next > paid && c0 + cost < best[next].0 {
                best[next] = (c0 + cost, mask | 1 << i);
            }
        }
    }
    let (cost, mask) = best[due];
    if !cost.is_finite() {
        return items.first().map(|item| item.0);
    }
    items
        .iter()
        .enumerate()
        .filter(|&(i, _)| mask >> i & 1 == 1)
        .max_by_key(|&(_, item)| item.1)
        .map(|(_, item)| item.0)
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

/// Policy for every decision except choosing a card play.
fn reply_policy(s: &GameState, legal: &[Action], unknown_value: f64) -> Action {
    let cat = &s.catalog;
    let choice = match &s.decision {
        PendingDecision::RespondJsn { attacker, defender, jsn_count, effect, .. } => {
            let threshold = if jsn_count % 2 == 0 { 12.0 } else { 14.0 };
            let severe = !s.is_jsn_bystander() && effect_severity(s, *attacker, *defender, effect) > threshold;
            best_by(legal, |a| (matches!(a, Action::PlayJsn { .. }) == severe) as u8 as f64)
        }
        PendingDecision::PayDebt { payer, creditor, amount, paid } => {
            let due = amount.saturating_sub(*paid) as usize;
            crate::apex::pay_everything(s, *payer, due, legal).or_else(|| payment_choice(s, *payer, *creditor, due))
        }
        PendingDecision::ChooseMarketCrashPick { attacker, victim } => best_by(legal, |a| match a {
            Action::PickMarketCrashProp { color, prop_idx } => {
                let id = s.players[*victim].sets[color.idx()][prop_idx as usize];
                theft_swing(s, *attacker, *victim, color, id, 0.8)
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
                    + 0.8 * add_value(&s.players[*attacker], cat, def.kind)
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
                -standing(s, t) - 2.0 * add_value(&s.players[t], cat, cat[*card_id as usize].kind)
            }
            _ => f64::NEG_INFINITY,
        }),
        PendingDecision::Discard { player } => {
            let view = HandView::new(s, *player, unknown_value);
            best_by(legal, |a| {
                action_kind(s, a).map_or(f64::NEG_INFINITY, |k| -view.value(k))
            })
        }
        PendingDecision::MainTurn | PendingDecision::DebtCardPlay { .. } => None,
    };
    choice.unwrap_or(legal[0])
}

/// Fast policy for any decision, used inside rollouts.
fn rollout_policy(s: &GameState, legal: &[Action], unknown_value: f64, rng: &mut Rng) -> Action {
    if matches!(s.decision, PendingDecision::MainTurn | PendingDecision::DebtCardPlay { .. }) {
        let tactics = Tactics::new(s, unknown_value);
        return best_by(legal, |a| tactics.score(a) + 2.5 * rng.next_f64()).unwrap_or(legal[0]);
    }
    reply_policy(s, legal, unknown_value)
}

/// Resolves reactions, payments and picks until the next card-play decision.
fn settle_replies(s: &mut GameState, unknown_value: f64) {
    for _ in 0..80 {
        if s.is_terminal()
            || matches!(
                s.decision,
                PendingDecision::MainTurn
                    | PendingDecision::DebtCardPlay { .. }
                    | PendingDecision::Discard { .. }
            )
        {
            return;
        }
        let legal = s.legal_actions();
        if legal.is_empty() {
            return;
        }
        let reply = reply_policy(s, &legal, unknown_value);
        s.step(reply);
    }
}

// ---------------------------------------------------------------------------
// Turn planner
// ---------------------------------------------------------------------------

struct Outcome {
    landed: GameState,
    landed_beliefs: JsnBeliefs,
    countered: Option<(GameState, f64)>,
    blocked: Option<(GameState, JsnBeliefs)>,
    p_block: f64,
    bonus: f64,
}

struct Planner<'a> {
    belief: &'a Belief,
    me: usize,
    nodes: usize,
    limit: usize,
    plan_memo: HashMap<u64, f64>,
    lethal_memo: HashMap<u64, f64>,
    pay_for_counters: bool,
}

fn mix(mut z: u64) -> u64 {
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

/// `landed` with one of `me`'s Just Say Nos, and its play, spent on cancelling a block.
pub(crate) fn after_counter(landed: &GameState, me: usize) -> GameState {
    let mut s = landed.clone();
    if let Some(pos) = s.players[me]
        .hand
        .iter()
        .position(|&id| s.catalog[id as usize].kind == CardKind::JustSayNo)
    {
        s.players[me].hand.remove(pos);
        if s.active_player == me {
            s.plays_left = s.plays_left.saturating_sub(1);
        }
    }
    s
}

fn lethal_possible(s: &GameState, me: usize) -> bool {
    let cat = &s.catalog;
    let ps = &s.players[me];
    let needed = 3usize.saturating_sub(ps.complete_sets_count(cat) as usize);
    if needed == 0 {
        return true;
    }
    let plays = s.plays_left as usize;
    let mut deficits = [usize::MAX; NUM_COLORS];
    for c in Color::ALL {
        if !ps.is_complete_set(c, cat) {
            deficits[c.idx()] = c.set_size().saturating_sub(ps.sets[c.idx()].len()).max(1);
        }
    }
    deficits.sort_unstable();
    let table_wilds = ps
        .sets
        .iter()
        .flatten()
        .filter(|&&id| !matches!(cat[id as usize].kind, CardKind::Property(_)))
        .count();
    let flips = table_wilds.min(s.flips_left as usize);
    let opponents = || s.players.iter().enumerate().filter(|&(o, _)| o != me).map(|(_, os)| os);
    let opp_sets = opponents().any(|os| os.complete_sets_count(cat) > 0);
    let opp_many = opponents().any(|os| os.total_properties() >= 2);
    let opp_broke = opponents().any(|os| os.total_properties() > 0 && os.total_payable_value(cat) <= 32);
    let bulk = ps
        .hand
        .iter()
        .filter(|&&id| match cat[id as usize].kind {
            CardKind::DealBreaker => opp_sets,
            CardKind::SuperSlyDeal | CardKind::Repossession | CardKind::MarketCrash => opp_many,
            CardKind::Yoink
            | CardKind::DebtCollector
            | CardKind::WildRent
            | CardKind::WildDoubleRent
            | CardKind::DualRent(_, _)
            | CardKind::DualDoubleRent(_, _) => opp_broke,
            _ => false,
        })
        .count();
    (0..=bulk.min(needed).min(plays)).any(|j| {
        deficits[..needed - j]
            .iter()
            .fold(0usize, |sum, &d| sum.saturating_add(d))
            <= plays - j + flips
    })
}

impl<'a> Planner<'a> {
    fn new(belief: &'a Belief) -> Self {
        Self {
            belief,
            me: belief.me,
            nodes: 0,
            limit: usize::MAX,
            plan_memo: HashMap::new(),
            pay_for_counters: false,
            lethal_memo: HashMap::new(),
        }
    }

    fn utility(&self, s: &GameState) -> f64 {
        utility(s, self.me, self.belief)
    }

    fn simulate(&mut self, s: &GameState, a: Action) -> GameState {
        self.nodes += 1;
        let mut next = s.clone();
        next.step(a);
        settle_replies(&mut next, self.belief.unknown_value);
        next
    }

    /// The position after `a` is cancelled: its cards and plays are spent, nothing else changes.
    fn spent(&mut self, s: &GameState, a: Action) -> GameState {
        self.nodes += 1;
        let p = s.decision_player();
        let card = action_card(s, a);
        let hand_idx = hand_slot(a).1.unwrap_or(0);
        let mut next = s.clone();
        next.step(Action::BankCard { hand_idx });
        if let Some(pos) = next.players[p].bank.iter().rposition(|&id| Some(id) == card) {
            next.players[p].bank.remove(pos);
        }
        if let (Action::PlayRent { double_count, .. }, Ruleset::Classic) = (a, s.ruleset) {
            for _ in 0..double_count {
                let hand = &next.players[p].hand;
                let double = hand
                    .iter()
                    .position(|&id| s.catalog[id as usize].kind == CardKind::DoubleTheRent);
                if let Some(pos) = double {
                    next.players[p].hand.remove(pos);
                    next.plays_left = next.plays_left.saturating_sub(1);
                }
            }
        }
        next
    }

    /// Splits `a` into its landed and Just-Say-No'd branches and updates the JSN belief in each.
    fn outcome(&mut self, s: &GameState, a: Action, beliefs: &JsnBeliefs) -> Outcome {
        let targets = attack_targets(s, a);
        let mut bonus = 0.0;
        let mut landed_beliefs = *beliefs;
        let landed = if let Action::PlayToughLuck { target, category, .. } = a {
            let k = category as usize;
            let room = 8usize.saturating_sub(s.players[self.me].hand.len()) + s.plays_left as usize;
            let expected = s.players[target as usize].hand.len() as f64 * self.belief.category_share[k];
            bonus = expected.min(room as f64) * (self.belief.category_value[k] + 2.0)
                + 0.5 * expected * s.plays_left.saturating_sub(1) as f64;
            if category == CardCategory::Action {
                landed_beliefs[target as usize] = [1.0, 0.0, 0.0, 0.0];
            }
            self.spent(s, a)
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
            points(&landed, self.me, self.belief) + bonus - points(&blocked, self.me, self.belief)
        };
        let mut respond = ((stake - 5.0) / 22.0).clamp(0.08, 0.95);
        if wins {
            respond = 1.0;
        } else if is_property_theft(a) {
            respond = respond.max(0.5);
        }
        let my_jsn = if stake > 14.0 {
            let cat = &s.catalog;
            s.players[self.me]
                .hand
                .iter()
                .filter(|&&id| cat[id as usize].kind == CardKind::JustSayNo)
                .count()
                .min(if s.active_player == self.me { landed.plays_left as usize } else { usize::MAX })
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
        let countered = (self.pay_for_counters && my_jsn > 0 && !landed.is_terminal())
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

    fn candidates(&self, s: &GameState, legal: &[Action], width: usize, per_card: usize, min_score: f64) -> Vec<(f64, Action)> {
        let tactics = Tactics::new(s, self.belief.unknown_value);
        let hand = &s.players[self.me].hand;
        let mut scored: Vec<(f64, Action, Option<u8>)> = Vec::with_capacity(legal.len());
        for &a in legal {
            if a == Action::EndTurn || (matches!(a, Action::PlayGoAgain { .. }) && s.plays_left > 1) {
                continue;
            }
            let slot = hand_slot(a).1;
            if let Some(i) = slot {
                let kind = s.catalog[hand[i as usize] as usize].kind;
                let twin = hand[..i as usize]
                    .iter()
                    .any(|&id| s.catalog[id as usize].kind == kind);
                if twin || kind == UNKNOWN_KIND {
                    continue;
                }
            }
            let v = tactics.score(a);
            if v >= min_score {
                scored.push((v, a, slot));
            }
        }
        scored.sort_by(|x, y| y.0.total_cmp(&x.0));
        let mut out: Vec<(f64, Action, Option<u8>)> = Vec::with_capacity(width);
        for item in scored {
            if out.len() == width {
                break;
            }
            if out.iter().filter(|kept| kept.2 == item.2).count() < per_card {
                out.push(item);
            }
        }
        out.into_iter().map(|(v, a, _)| (v, a)).collect()
    }

    /// Expected utility of the best continuation of this turn; ending it now is always an option.
    fn plan(&mut self, s: &GameState, beliefs: &JsnBeliefs) -> f64 {
        let mut best = self.utility(s);
        if s.is_terminal() || self.nodes >= self.limit {
            return best;
        }
        let key = state_key(s, beliefs);
        if let Some(&v) = self.plan_memo.get(&key) {
            return v;
        }
        let width = if s.plays_left == 0 { 2 } else { 5 };
        let legal = s.legal_actions();
        for (_, a) in self.candidates(s, &legal, width, 2, -9.0) {
            best = best.max(self.action_value(s, a, beliefs));
        }
        if self.nodes < self.limit {
            self.plan_memo.insert(key, best);
        }
        best
    }

    fn action_value(&mut self, s: &GameState, a: Action, beliefs: &JsnBeliefs) -> f64 {
        match a {
            Action::EndTurn => return self.utility(s),
            Action::PlayGoAgain { .. } => {
                let next = self.simulate(s, a);
                return if next.is_terminal() {
                    self.utility(&next)
                } else {
                    squash(points(&next, self.me, self.belief) + FRESH_TURN_POINTS)
                };
            }
            _ => {}
        }
        let out = self.outcome(s, a, beliefs);
        let mut v = (1.0 - out.p_block) * self.plan(&out.landed, &out.landed_beliefs) + out.bonus;
        if let Some((blocked, blocked_beliefs)) = &out.blocked {
            if out.p_block > 0.0 {
                v += out.p_block * self.plan(blocked, blocked_beliefs);
            }
        }
        v
    }

    fn root_values(&mut self, s: &GameState, legal: &[Action], width: usize, budget: usize) -> Vec<(f64, Action)> {
        let candidates = self.candidates(s, legal, width, 3, -9.0);
        let mut out = Vec::with_capacity(candidates.len() + 1);
        if legal.contains(&Action::EndTurn) {
            out.push((self.utility(s), Action::EndTurn));
        }
        let slice = budget / candidates.len().max(1);
        for (_, a) in candidates {
            self.limit = self.nodes + slice;
            out.push((self.action_value(s, a, &self.belief.jsn), a));
        }
        self.limit = usize::MAX;
        out
    }

    /// Cheap upper bound on whether the third set can still arrive this turn.
    fn lethal_candidates(&self, s: &GameState, beliefs: &JsnBeliefs) -> Vec<Action> {
        let cat = &s.catalog;
        let ps = &s.players[self.me];
        let threatened = beliefs.iter().any(|d| at_least(d, 1) > 0.02);
        let has_theft = ps.hand.iter().any(|&id| {
            matches!(
                cat[id as usize].kind,
                CardKind::DealBreaker
                    | CardKind::SuperSlyDeal
                    | CardKind::MarketCrash
                    | CardKind::Repossession
                    | CardKind::SlyDeal
                    | CardKind::ForcedDeal
            )
        });
        let baiting = threatened && has_theft && s.plays_left >= 2;
        let open = |c: Color| ps.sets[c.idx()].len() < c.set_size();
        let strips_table = |target: Option<u8>, amount: u32| {
            s.players.iter().enumerate().any(|(o, os)| {
                o != self.me
                    && target.is_none_or(|t| t as usize == o)
                    && os.total_properties() > 0
                    && os.total_payable_value(cat) <= amount
            })
        };
        let legal: Vec<Action> = s
            .legal_actions()
            .into_iter()
            .filter(|&a| match a {
                Action::PlayProperty { color, .. } => open(color),
                Action::FlipWild { to_color, .. } => open(to_color),
                Action::PlaySlyDeal { target, color, card_idx, .. } => {
                    let id = s.players[target as usize].sets[color.idx()][card_idx as usize];
                    baiting || add_value(ps, cat, cat[id as usize].kind) > 1.0
                }
                _ if is_property_theft(a) => true,
                Action::PlayYoink { target, .. } => baiting || strips_table(Some(target), 10),
                Action::PlayDebtCollector { target, .. } => baiting || strips_table(Some(target), 5),
                Action::PlayRent { target, color, double_count, .. } => {
                    let rent = ps.rent_for_color(color, s.ruleset, cat) as u32;
                    baiting || strips_table(target, rent << double_count.min(2))
                }
                Action::PlayToughLuck { category, .. } => baiting && category == CardCategory::Action,
                _ => false,
            })
            .collect();
        let mut picked = self.candidates(s, &legal, 16, 6, f64::NEG_INFINITY);
        // Attack first when odds are equal: a blocked attack then leaves our properties hidden.
        picked.sort_by_key(|&(_, a)| !attack_targets(s, a).contains(&true));
        picked.into_iter().map(|(_, a)| a).collect()
    }

    /// Probability of winning this turn under best play, branching on every Just Say No. Bait
    /// lines emerge here: a blocked decoy spends the JSN that would have stopped the real threat.
    fn lethal(&mut self, s: &GameState, beliefs: &JsnBeliefs) -> (f64, Option<Action>) {
        if let Some(w) = s.winner {
            return ((w == self.me) as u8 as f64, None);
        }
        if s.is_draw || self.nodes >= self.limit || !lethal_possible(s, self.me) {
            return (0.0, None);
        }
        let key = state_key(s, beliefs);
        if let Some(&p) = self.lethal_memo.get(&key) {
            return (p, None);
        }
        let mut best = (0.0, None);
        for a in self.lethal_candidates(s, beliefs) {
            let out = self.outcome(s, a, beliefs);
            let mut p = 0.0;
            let mut p_land = 1.0 - out.p_block;
            if let Some((state, q)) = &out.countered {
                if *q > 1e-3 {
                    p_land -= q;
                    p += q * self.lethal(state, &out.landed_beliefs).0;
                }
            }
            p += p_land * self.lethal(&out.landed, &out.landed_beliefs).0;
            if let Some((blocked, blocked_beliefs)) = &out.blocked {
                if out.p_block > 0.0 {
                    p += out.p_block * self.lethal(blocked, blocked_beliefs).0;
                }
            }
            if p > best.0 + 1e-9 {
                best = (p, Some(a));
            }
            if best.0 > 0.999 {
                break;
            }
        }
        if self.nodes < self.limit {
            self.lethal_memo.insert(key, best.0);
        }
        best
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
            let mut gifted = s.clone();
            gifted.step(a);
            let creditor = gifted.decision_player();
            let mut reply = (f64::NEG_INFINITY, 0.0);
            for r in gifted.legal_actions() {
                let next = self.simulate(&gifted, r);
                let mine = self.utility(&next);
                let theirs = utility(&next, creditor, self.belief);
                if theirs - mine > reply.0 {
                    reply = (theirs - mine, mine);
                }
            }
            if best.is_none_or(|(v, _)| reply.1 > v) {
                best = Some((reply.1, a));
            }
        }
        best.map(|(_, a)| a)
    }

    fn respond_jsn(&mut self, s: &GameState, legal: &[Action], opponent: usize) -> Option<Action> {
        let jsn = legal.iter().copied().find(|a| matches!(a, Action::PlayJsn { .. }))?;
        let accept = self.simulate(s, Action::AcceptEffect);
        let accept = self.utility(&accept);
        let cancel = self.simulate(s, jsn);
        let cancel = self.utility(&cancel);
        let countered = at_least(&self.belief.jsn[opponent], 1);
        let play = (1.0 - countered) * cancel + countered * (accept - 0.06).max(-1.0);
        Some(if play > accept + 0.012 { jsn } else { Action::AcceptEffect })
    }

    fn one_ply(&mut self, s: &GameState, a: Action) -> f64 {
        let out = self.outcome(s, a, &self.belief.jsn);
        let mut v = (1.0 - out.p_block) * self.utility(&out.landed);
        if let Some((blocked, _)) = &out.blocked {
            v += out.p_block * self.utility(blocked);
        }
        v
    }
}

// ---------------------------------------------------------------------------
// GrandmasterBot
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct GrandmasterBot {
    pub label: String,
    /// Root moves expanded by the turn planner.
    pub root_width: usize,
    /// Simulated plays the turn planner may spend per decision.
    pub plan_budget: usize,
    /// Simulated plays the lethal search may spend per decision.
    pub lethal_budget: usize,
    /// Whether to condition belief inference on `GameState::public_memory`.
    pub use_public_memory: bool,
}

impl Default for GrandmasterBot {
    fn default() -> Self {
        Self::new("grandmaster")
    }
}

impl GrandmasterBot {
    pub fn new(label: impl Into<String>) -> Self {
        Self {
            label: label.into(),
            root_width: 8,
            plan_budget: 320,
            lethal_budget: 160,
            use_public_memory: true,
        }
    }

    pub fn with_public_memory(mut self, enabled: bool) -> Self {
        self.use_public_memory = enabled;
        self
    }

    /// Best line that wins this turn: its first action and its estimated success probability.
    pub fn find_lethal(&self, state: &GameState) -> Option<(Action, f64)> {
        self.find_lethal_with(state, false)
    }

    pub(crate) fn find_lethal_with(&self, state: &GameState, pay_for_counters: bool) -> Option<(Action, f64)> {
        if !matches!(state.decision, PendingDecision::MainTurn) {
            return None;
        }
        self.lethal_within(state, pay_for_counters, self.lethal_budget)
    }

    /// `find_lethal_with` for a simulated player: nothing unless their own cards could win this turn.
    pub(crate) fn quick_lethal(&self, state: &GameState, nodes: usize) -> Option<(Action, f64)> {
        let main = matches!(state.decision, PendingDecision::MainTurn) && state.debts_due == 0;
        (main && lethal_possible(state, state.active_player)).then(|| self.lethal_within(state, false, nodes)).flatten()
    }

    fn lethal_within(&self, state: &GameState, pay_for_counters: bool, nodes: usize) -> Option<(Action, f64)> {
        let belief = Belief::with_memory(state, state.active_player, self.use_public_memory);
        let blind = blind_state(state, state.active_player);
        let mut planner = Planner::new(&belief);
        planner.pay_for_counters = pay_for_counters;
        planner.limit = nodes;
        let (p, action) = planner.lethal(&blind, &belief.jsn);
        action.map(|a| (a, p))
    }

    fn lethal_from(&self, planner: &mut Planner, blind: &GameState) -> Option<(Action, f64)> {
        planner.limit = planner.nodes + self.lethal_budget;
        let (p, action) = planner.lethal(blind, &planner.belief.jsn);
        planner.limit = usize::MAX;
        action.map(|a| (a, p))
    }

    fn main_turn(&self, planner: &mut Planner, blind: &GameState, legal: &[Action]) -> (Action, Vec<(f64, Action)>) {
        let lethal = self.lethal_from(planner, blind);
        if let Some((a, p)) = lethal {
            if p >= 0.5 {
                return (a, vec![(p, a)]);
            }
        }
        let mut values = planner.root_values(blind, legal, self.root_width, self.plan_budget);
        if let Some((a, p)) = lethal {
            let gamble = p + (1.0 - p) * (planner.utility(blind) - 0.12);
            match values.iter_mut().find(|(_, b)| *b == a) {
                Some(entry) => entry.0 = entry.0.max(gamble),
                None => values.push((gamble, a)),
            }
        }
        let mut best = (f64::NEG_INFINITY, legal[0]);
        for &(v, a) in &values {
            if v > best.0 + 1e-9 {
                best = (v, a);
            }
        }
        // With nothing else worth playing, Go Again is by definition the last play of the turn.
        if best.1 == Action::EndTurn {
            if let Some(&again) = legal.iter().find(|a| matches!(a, Action::PlayGoAgain { .. })) {
                return (again, values);
            }
        }
        (best.1, values)
    }

    fn decide(&self, state: &GameState, legal: &[Action], belief: &Belief) -> Action {
        let blind = blind_state(state, belief.me);
        let mut planner = Planner::new(belief);
        let choice = match &blind.decision {
            PendingDecision::MainTurn if matches!(legal[0], Action::SettleDebt { .. }) => {
                blind.winning_flip().or_else(|| planner.settle_debt(&blind, legal))
            }
            PendingDecision::MainTurn => Some(self.main_turn(&mut planner, &blind, legal).0),
            PendingDecision::RespondJsn { attacker, defender, jsn_count, .. } => {
                let opponent = if jsn_count % 2 == 1 { *defender } else { *attacker };
                planner.respond_jsn(&blind, legal, opponent)
            }
            PendingDecision::DebtCardPlay { .. }
            | PendingDecision::ChooseMarketCrashPick { .. }
            | PendingDecision::ChooseHeistPick { .. }
            | PendingDecision::ChooseRepossessionKeep { .. }
            | PendingDecision::AssignTaxCard { .. }
            | PendingDecision::AssignRepossessionCard { .. } => {
                best_by(legal, |a| planner.one_ply(&blind, a))
            }
            PendingDecision::PayDebt { .. }
            | PendingDecision::ChooseTaxKeep { .. }
            | PendingDecision::Discard { .. } => {
                Some(reply_policy(&blind, legal, belief.unknown_value))
            }
        };
        choice.filter(|a| legal.contains(a)).unwrap_or(legal[0])
    }
}

impl Bot for GrandmasterBot {
    fn name(&self) -> &str {
        &self.label
    }

    fn choose_action(&self, state: &GameState, legal: &[Action], _rng: &mut Rng) -> Action {
        if legal.len() == 1 {
            return legal[0];
        }
        self.decide(
            state,
            legal,
            &Belief::with_memory(state, state.decision_player(), self.use_public_memory),
        )
    }
}

// ---------------------------------------------------------------------------
// AlphaDealMctsBot
// ---------------------------------------------------------------------------

/// Hand positions differ between sampled worlds, so tree edges are keyed by card kind instead.
type EdgeKey = (Action, Option<CardKind>);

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
    fn mean(&self) -> f64 {
        self.value / self.visits.max(1) as f64
    }
}

#[derive(Default)]
struct Node {
    edges: Vec<Edge>,
    visits: u32,
}

fn edge_key(s: &GameState, a: Action) -> EdgeKey {
    (hand_slot(a).0, action_kind(s, a))
}

pub struct AlphaDealMctsBot {
    pub label: String,
    pub simulations: usize,
    /// Turns played out past the current one before the leaf is evaluated.
    pub rollout_turns: u32,
    pub max_tree_depth: usize,
    pub exploration: f64,
    pub prior: GrandmasterBot,
    pub policy: Option<MlpPolicyBot>,
}

impl AlphaDealMctsBot {
    pub fn new(label: impl Into<String>, simulations: usize, rollout_turns: u32) -> Self {
        Self {
            label: label.into(),
            simulations,
            rollout_turns,
            max_tree_depth: 10,
            exploration: 0.9,
            prior: GrandmasterBot::new("prior"),
            policy: None,
        }
    }

    pub fn with_policy(mut self, policy: MlpPolicyBot) -> Self {
        self.policy = Some(policy);
        self
    }

    fn root_edges(&self, state: &GameState, legal: &[Action], favourite: Action, planned: &[(f64, Action)], belief: &Belief) -> Vec<Edge> {
        const TEMPERATURE: f64 = 0.06;
        let tactics = Tactics::new(state, belief.unknown_value);
        let floor = planned.iter().map(|&(v, _)| v).fold(f64::INFINITY, f64::min);
        let floor = if floor.is_finite() { floor } else { 0.0 };
        let mut obs = [0.0f32; OBS_DIM];
        let mut feat = [0.0f32; ACT_DIM];
        if self.policy.is_some() {
            encode_obs(state, belief.me, &mut obs);
        }
        let mut edges: Vec<Edge> = Vec::with_capacity(legal.len());
        for &a in legal {
            let key = edge_key(state, a);
            if edges.iter().any(|e| e.key == key) {
                continue;
            }
            let value = planned
                .iter()
                .find(|&&(_, b)| edge_key(state, b) == key)
                .map_or_else(
                    || floor - 0.05 + (tactics.score(a) / SCALE).clamp(-0.3, 0.05),
                    |&(v, _)| v,
                );
            let mut logit = value / TEMPERATURE;
            if a == favourite {
                logit += 0.5;
            }
            if let Some(policy) = &self.policy {
                encode_action(state, belief.me, a, &mut feat);
                logit = 0.5 * logit + 0.5 * policy.score(&obs, &feat) as f64;
            }
            edges.push(Edge {
                key,
                logit,
                mover: belief.me,
                visits: 0,
                available: 0,
                value: 0.0,
                child: 0,
            });
        }
        edges
    }

    /// PUCT over the edges legal in this world, restricted by progressive widening.
    fn select(&self, node: &mut Node, world: &GameState, legal: &[Action], unknown_value: f64, root: bool) -> (usize, Action) {
        let mover = world.decision_player();
        let mut open: Vec<(usize, Action)> = Vec::with_capacity(legal.len());
        let mut tactics: Option<Tactics> = None;
        for &a in legal {
            let key = edge_key(world, a);
            let index = match node.edges.iter().position(|e| e.key == key && e.mover == mover) {
                Some(i) => i,
                None if root => continue,
                None => {
                    let score = match &world.decision {
                        PendingDecision::RespondJsn { attacker, defender, effect, .. } => {
                            if world.is_jsn_bystander() {
                                if matches!(a, Action::PlayJsn { .. }) { -14.0 } else { 0.0 }
                            } else if matches!(a, Action::PlayJsn { .. }) {
                                effect_severity(world, *attacker, *defender, effect) - 12.0
                            } else {
                                0.0
                            }
                        }
                        _ => tactics
                            .get_or_insert_with(|| Tactics::new(world, unknown_value))
                            .score(a),
                    };
                    node.edges.push(Edge {
                        key,
                        logit: score.clamp(-60.0, 60.0) / 7.0,
                        mover,
                        visits: 0,
                        available: 0,
                        value: 0.0,
                        child: 0,
                    });
                    node.edges.len() - 1
                }
            };
            if !open.iter().any(|&(i, _)| i == index) {
                open.push((index, a));
            }
        }
        if open.is_empty() {
            return (0, legal[0]);
        }
        let edges = &mut node.edges;
        open.sort_by(|x, y| edges[y.0].logit.total_cmp(&edges[x.0].logit));
        open.truncate(3 + (1.5 * (node.visits as f64).sqrt()) as usize);

        let top = edges[open[0].0].logit;
        let norm: f64 = open.iter().map(|&(i, _)| (edges[i].logit - top).exp()).sum();
        let visits: u32 = open.iter().map(|&(i, _)| edges[i].visits).sum();
        let mean = open.iter().map(|&(i, _)| edges[i].value).sum::<f64>() / visits.max(1) as f64;
        let mut best = (f64::NEG_INFINITY, open[0]);
        for &(i, a) in &open {
            let e = &mut edges[i];
            e.available += 1;
            let q = if e.visits > 0 { e.mean() } else { mean - 0.05 };
            let p = (e.logit - top).exp() / norm;
            let u = q + self.exploration * p * (e.available as f64).sqrt() / (1.0 + e.visits as f64);
            if u > best.0 {
                best = (u, (i, a));
            }
        }
        best.1
    }

    fn simulate(&self, tree: &mut Vec<Node>, state: &GameState, belief: &Belief, rng: &mut Rng) {
        let mut world = belief.sample_world(state, rng);
        let unknown = belief.unknown_value;
        let mut path: Vec<(usize, usize)> = Vec::with_capacity(self.max_tree_depth);
        let mut node = 0;
        for _ in 0..80 {
            if world.is_terminal() || path.len() >= self.max_tree_depth {
                break;
            }
            let legal = world.legal_actions();
            if legal.is_empty() {
                break;
            }
            let branching = path.is_empty()
                || (legal.len() > 1
                    && matches!(
                        world.decision,
                        PendingDecision::MainTurn | PendingDecision::RespondJsn { .. }
                    ));
            if !branching {
                let a = rollout_policy(&world, &legal, unknown, rng);
                world.step(a);
                continue;
            }
            let (edge, a) = self.select(&mut tree[node], &world, &legal, unknown, path.is_empty());
            world.step(a);
            path.push((node, edge));
            if tree[node].edges[edge].visits == 0 {
                break;
            }
            if tree[node].edges[edge].child == 0 {
                tree.push(Node::default());
                let child = tree.len() - 1;
                tree[node].edges[edge].child = child;
            }
            node = tree[node].edges[edge].child;
        }

        let horizon = state.turn_number + self.rollout_turns.max(1);
        for _ in 0..200 {
            if world.is_terminal() || world.turn_number >= horizon {
                break;
            }
            let legal = world.legal_actions();
            if legal.is_empty() {
                break;
            }
            let a = rollout_policy(&world, &legal, unknown, rng);
            world.step(a);
        }

        let mut value = [0.0f64; MAX_PLAYERS];
        for (q, v) in value.iter_mut().enumerate().take(world.num_players) {
            *v = utility(&world, q, belief);
        }
        for (n, e) in path {
            tree[n].visits += 1;
            let edge = &mut tree[n].edges[e];
            edge.visits += 1;
            edge.value += value[edge.mover];
        }
    }
}

impl Bot for AlphaDealMctsBot {
    fn name(&self) -> &str {
        &self.label
    }

    fn choose_action(&self, state: &GameState, legal: &[Action], rng: &mut Rng) -> Action {
        if legal.len() == 1 {
            return legal[0];
        }
        let belief = Belief::new(state, state.decision_player());
        let settling = matches!(legal[0], Action::SettleDebt { .. });
        let (favourite, planned) = match state.decision {
            PendingDecision::MainTurn if !settling => {
                let blind = blind_state(state, belief.me);
                let (a, values) = self.prior.main_turn(&mut Planner::new(&belief), &blind, legal);
                let certain = values.len() == 1 && values[0].0 >= 0.97;
                if certain && legal.contains(&a) {
                    return a;
                }
                (if legal.contains(&a) { a } else { legal[0] }, values)
            }
            PendingDecision::RespondJsn { .. } | PendingDecision::DebtCardPlay { .. } => {
                let a = self.prior.decide(state, legal, &belief);
                (a, vec![(0.0, a)])
            }
            _ => return self.prior.decide(state, legal, &belief),
        };
        let favourite_key = edge_key(state, favourite);
        let mut tree = vec![Node {
            edges: self.root_edges(state, legal, favourite, &planned, &belief),
            visits: 0,
        }];
        for _ in 0..self.simulations {
            self.simulate(&mut tree, state, &belief, rng);
        }

        let edges = &tree[0].edges;
        let Some(best) = edges.iter().max_by_key(|e| e.visits) else {
            return favourite;
        };
        // Only leave the planner's move when the search shows a real edge, not rollout noise.
        if let Some(planner) = edges.iter().find(|e| e.key == favourite_key) {
            if planner.visits > 0 && best.mean() < planner.mean() + 0.015 {
                return favourite;
            }
        }
        legal
            .iter()
            .copied()
            .find(|&a| edge_key(state, a) == best.key)
            .unwrap_or(favourite)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Two-player position builder that keeps every card accounted for.
    struct Setup {
        s: GameState,
    }

    impl Setup {
        fn new(ruleset: Ruleset) -> Self {
            let mut s = GameState::new(ruleset, 2, 7);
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

        fn bank(mut self, p: usize, kinds: &[CardKind]) -> Self {
            for &k in kinds {
                let id = self.take(k);
                self.s.players[p].bank.push(id);
            }
            self
        }

        fn done(self) -> GameState {
            self.s.verify_invariants().unwrap();
            self.s
        }
    }

    fn natural(c: Color) -> CardKind {
        CardKind::Property(c)
    }

    fn choose(bot: &dyn Bot, s: &GameState) -> Action {
        bot.choose_action(s, &s.legal_actions(), &mut Rng::from_seed(3))
    }

    #[test]
    fn finds_three_card_lethal_and_plays_it_out() {
        let mut s = Setup::new(Ruleset::Classic)
            .set(0, Color::Brown, &[natural(Color::Brown); 2])
            .set(0, Color::Red, &[natural(Color::Red)])
            .set(1, Color::DarkBlue, &[natural(Color::DarkBlue); 2])
            .hand(
                0,
                &[
                    CardKind::Money(5),
                    natural(Color::Red),
                    CardKind::RainbowWild,
                    CardKind::DealBreaker,
                    CardKind::PassGo,
                ],
            )
            .done();
        let bot = GrandmasterBot::default();
        let (_, p) = bot.find_lethal(&s).expect("lethal line");
        assert!(p > 0.999, "opponent has no hand, so the win is certain: {p}");
        for _ in 0..3 {
            let a = choose(&bot, &s);
            s.step(a);
        }
        assert_eq!(s.winner, Some(0));
    }

    #[test]
    fn wins_with_a_free_flip_after_all_plays_are_spent() {
        let mut s = Setup::new(Ruleset::NoMercy)
            .set(0, Color::Brown, &[natural(Color::Brown); 2])
            .set(0, Color::Utility, &[natural(Color::Utility); 2])
            .set(0, Color::Orange, &[natural(Color::Orange); 2])
            .set(0, Color::Pink, &[CardKind::DualWild(Color::Pink, Color::Orange)])
            .done();
        s.plays_left = 0;
        let a = choose(&GrandmasterBot::default(), &s);
        s.step(a);
        assert_eq!(s.winner, Some(0));
    }

    fn bait_position(opponent_hand: &[CardKind]) -> GameState {
        Setup::new(Ruleset::Classic)
            .set(0, Color::Brown, &[natural(Color::Brown); 2])
            .set(0, Color::Utility, &[natural(Color::Utility); 2])
            .set(1, Color::DarkBlue, &[natural(Color::DarkBlue); 2])
            .set(1, Color::Red, &[natural(Color::Red)])
            .hand(0, &[CardKind::DealBreaker, CardKind::SlyDeal])
            .hand(1, opponent_hand)
            .done()
    }

    #[test]
    fn baits_jsn_with_sly_deal_before_lethal_deal_breaker() {
        let hidden = [CardKind::Money(1), CardKind::Money(2), CardKind::PassGo, CardKind::House, CardKind::Money(3)];
        let s = bait_position(&hidden);
        assert!(Belief::new(&s, 0).p_has_jsn(1) > 0.1);
        assert!(matches!(choose(&GrandmasterBot::default(), &s), Action::PlaySlyDeal { .. }));

        let open = bait_position(&[]);
        assert!(matches!(choose(&GrandmasterBot::default(), &open), Action::PlayDealBreaker { .. }));
    }

    #[test]
    fn hidden_cards_never_change_the_decision() {
        let holds = bait_position(&[CardKind::JustSayNo, CardKind::JustSayNo, CardKind::Money(1)]);
        let bluffs = bait_position(&[CardKind::Money(1), CardKind::Money(2), CardKind::PassGo]);
        let bots: [&dyn Bot; 2] = [&GrandmasterBot::default(), &AlphaDealMctsBot::new("mcts", 12, 2)];
        for bot in bots {
            assert_eq!(choose(bot, &holds), choose(bot, &bluffs), "{}", bot.name());
        }
    }

    #[test]
    fn counts_unseen_threats_from_public_cards() {
        let mut setup = Setup::new(Ruleset::NoMercy).hand(0, &[CardKind::JustSayNo, CardKind::DealBreaker]);
        let discarded = setup.take(CardKind::JustSayNo);
        setup.s.discard_pile.push(discarded);
        let s = setup
            .bank(1, &[CardKind::MarketCrash])
            .hand(1, &[CardKind::JustSayNo, CardKind::ToughLuck])
            .done();
        assert_eq!(
            Belief::new(&s, 0).threats,
            UnseenThreats {
                just_say_no: 3,
                deal_breaker: 2,
                super_sly_deal: 3,
                market_crash: 2,
                repossession: 2,
                tough_luck: 3,
            }
        );
    }

    fn debt_position(hand: &[CardKind]) -> GameState {
        let mut s = Setup::new(Ruleset::NoMercy)
            .set(0, Color::DarkBlue, &[natural(Color::DarkBlue); 2])
            .set(0, Color::Green, &[natural(Color::Green)])
            .set(1, Color::Pink, &[natural(Color::Pink); 2])
            .bank(0, &[CardKind::Money(3)])
            .hand(0, hand)
            .hand(1, &[CardKind::Money(1), CardKind::Money(2)])
            .done();
        s.players[0].debt_chips_available = 2;
        s.players[0].debt_owed_to.push(1);
        s.debts_due = 1;
        s
    }

    fn settled_kind(s: &GameState) -> CardKind {
        match choose(&GrandmasterBot::default(), s) {
            Action::SettleDebt { hand_idx, .. } => {
                s.catalog[s.players[0].hand[hand_idx as usize] as usize].kind
            }
            other => panic!("expected SettleDebt, got {other:?}"),
        }
    }

    #[test]
    fn settles_debt_with_a_dead_card() {
        let dead_rent = CardKind::DualRent(Color::Brown, Color::LightBlue);
        let s = debt_position(&[natural(Color::Pink), CardKind::SuperSlyDeal, dead_rent, CardKind::DealBreaker]);
        assert_eq!(settled_kind(&s), dead_rent);

        let s = debt_position(&[natural(Color::Pink), CardKind::SuperSlyDeal, CardKind::GoAgain, CardKind::DealBreaker]);
        assert_eq!(settled_kind(&s), CardKind::GoAgain);
    }

    #[test]
    fn go_again_waits_for_the_last_play() {
        let mut s = Setup::new(Ruleset::NoMercy)
            .set(0, Color::Red, &[natural(Color::Red)])
            .hand(0, &[CardKind::GoAgain, natural(Color::Red), CardKind::Money(4)])
            .done();
        let bot = GrandmasterBot::default();
        assert!(!matches!(choose(&bot, &s), Action::PlayGoAgain { .. }));
        s.plays_left = 1;
        s.players[0].hand.truncate(1);
        let rest: Vec<u16> = (0..s.catalog.len() as u16)
            .filter(|id| !s.draw_pile.contains(id) && !s.players[0].hand.contains(id))
            .filter(|id| !s.players[0].sets.iter().flatten().any(|x| x == id))
            .collect();
        s.draw_pile.extend(rest);
        s.verify_invariants().unwrap();
        assert!(matches!(choose(&bot, &s), Action::PlayGoAgain { .. }));
    }

    #[test]
    fn sampled_worlds_conserve_cards_and_hand_sizes() {
        let s = GameState::new(Ruleset::NoMercy, 4, 11);
        let belief = Belief::new(&s, 0);
        let mut rng = Rng::from_seed(5);
        for _ in 0..20 {
            let world = belief.sample_world(&s, &mut rng);
            world.verify_invariants().unwrap();
            assert_eq!(world.players[0].hand, s.players[0].hand);
            for p in 0..4 {
                assert_eq!(world.players[p].hand.len(), s.players[p].hand.len());
            }
        }
    }

    #[test]
    fn short_games_only_produce_legal_actions() {
        let grandmaster = GrandmasterBot::default();
        let mcts = AlphaDealMctsBot::new("mcts", 6, 1);
        for ruleset in [Ruleset::Classic, Ruleset::NoMercy] {
            let mut s = GameState::new(ruleset, 3, 21);
            let mut rng = Rng::from_seed(9);
            for _ in 0..60 {
                if s.is_terminal() {
                    break;
                }
                let legal = s.legal_actions();
                let bot: &dyn Bot = if s.decision_player() == 0 { &mcts } else { &grandmaster };
                let a = bot.choose_action(&s, &legal, &mut rng);
                assert!(legal.contains(&a));
                s.step(a);
                s.verify_invariants().unwrap();
            }
        }
    }
}
