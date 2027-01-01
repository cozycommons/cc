//! Strictly information-set-safe State Observation (`OBS_DIM`) and Action Feature (`ACT_DIM`)
//! extraction for both Rust ML/RL bots and PyTorch CUDA Deep RL via C-ABI.

use crate::cards::{CardCategory, CardDef, CardKind, Color, Ruleset, NUM_BUCKETS};
use crate::state::{Action, GameState, PendingDecision, PendingEffect, PlayerState};

/// Fixed-size observation vector dimension (never leaks opponent hands or draw order).
pub const OBS_DIM: usize = 256;
/// Fixed-size per-legal-action feature vector dimension.
pub const ACT_DIM: usize = 64;

/// Encodes the decision player's imperfect-information observation into `out[0..OBS_DIM]`.
pub fn encode_obs(state: &GameState, player: usize, out: &mut [f32; OBS_DIM]) {
    out.fill(0.0);
    let mut k = 0usize;

    // 1. Global context (16 floats)
    out[k] = if state.ruleset == Ruleset::NoMercy { 1.0 } else { 0.0 };
    k += 1;
    out[k] = state.num_players as f32 / 5.0;
    k += 1;
    out[k] = (state.turn_number as f32 / 60.0).min(2.0);
    k += 1;
    out[k] = state.plays_left as f32 / 3.0;
    k += 1;
    out[k] = state.flips_left.min(4) as f32 / 4.0;
    k += 1;
    out[k] = state.draw_pile.len() as f32 / 115.0;
    k += 1;
    out[k] = state.discard_pile.len() as f32 / 115.0;
    k += 1;
    out[k] = if state.active_player == player { 1.0 } else { 0.0 };
    k += 1;

    // Pending decision one-hot (8 floats)
    let dec_idx = match &state.decision {
        PendingDecision::MainTurn => 0,
        PendingDecision::RespondJsn { .. } => 1,
        PendingDecision::PayDebt { .. } => 2,
        PendingDecision::ChooseMarketCrashPick { .. } | PendingDecision::ChooseHeistPick { .. } => 3,
        PendingDecision::ChooseTaxKeep { .. } | PendingDecision::AssignTaxCard { .. } => 4,
        PendingDecision::ChooseRepossessionKeep { .. }
        | PendingDecision::AssignRepossessionCard { .. } => 5,
        PendingDecision::DebtCardPlay { .. } => 6,
        PendingDecision::Discard { .. } => 7,
    };
    out[k + dec_idx] = 1.0;
    k += 8;

    // Pending numeric context (6 floats)
    match &state.decision {
        PendingDecision::PayDebt { amount, paid, .. } => {
            out[k] = (*amount as f32) / 20.0;
            out[k + 1] = (amount.saturating_sub(*paid) as f32) / 20.0;
        }
        PendingDecision::RespondJsn {
            jsn_count, effect, ..
        } => {
            out[k] = (*jsn_count as f32) / 4.0;
            out[k + 1] = effect_severity(effect);
        }
        _ => {}
    }
    k += 6;

    // 2. My hand histogram (42 floats)
    let ps = &state.players[player];
    for &id in &ps.hand {
        let b = state.catalog[id as usize].canonical_bucket as usize;
        if b < NUM_BUCKETS {
            out[k + b] += 0.25;
        }
    }
    k += NUM_BUCKETS;

    // 3. My table state (30 floats)
    out[k] = ps.complete_sets_count(&state.catalog) as f32 / 3.0;
    k += 1;
    out[k] = (ps.bank_value(&state.catalog) as f32 / 25.0).min(2.0);
    k += 1;
    out[k] = ps.bank.len() as f32 / 10.0;
    k += 1;
    out[k] = ps
        .bank
        .iter()
        .map(|&id| state.catalog[id as usize].bank_value)
        .max()
        .unwrap_or(0) as f32
        / 15.0;
    k += 1;
    out[k] = ps.hand.len() as f32 / 7.0;
    k += 1;
    out[k] = ps.debt_chips_available as f32 / 3.0;
    k += 1;
    out[k] = ps.debt_owed_to.len() as f32 / 3.0;
    k += 1;
    let chips_owed_to_me = (0..state.num_players)
        .filter(|&o| o != player)
        .map(|o| {
            state.players[o]
                .debt_owed_to
                .iter()
                .filter(|&&c| c as usize == player)
                .count()
        })
        .sum::<usize>();
    out[k] = chips_owed_to_me as f32 / 6.0;
    k += 1;
    let mut my_max_rent = 0u8;
    for c in Color::ALL {
        let r = ps.rent_for_color(c, state.ruleset, &state.catalog);
        if r > my_max_rent {
            my_max_rent = r;
        }
        let frac = (ps.sets[c.idx()].len() as f32 / c.set_size() as f32).min(1.5);
        out[k + c.idx()] = frac;
        let has_b = if !ps.buildings[c.idx()].is_empty() { 1.0 } else { 0.0 };
        out[k + 10 + c.idx()] = has_b;
    }
    k += 20;
    out[k] = my_max_rent as f32 / 15.0;
    k += 1;
    out[k] = ps.total_properties() as f32 / 12.0;
    k += 1;

    // 4. Relative opponents (up to 4 opponents × 28 floats = 112 floats)
    // Ordered clockwise from `player`, zero-padded if num_players < 5.
    let mut max_opp_complete = 0u8;
    for offset in 1..5 {
        let base = k + (offset - 1) * 28;
        if offset >= state.num_players {
            continue;
        }
        let o = (player + offset) % state.num_players;
        let os = &state.players[o];
        let comp = os.complete_sets_count(&state.catalog);
        if comp > max_opp_complete {
            max_opp_complete = comp;
        }
        out[base] = 1.0; // opponent exists
        out[base + 1] = comp as f32 / 3.0;
        out[base + 2] = (os.bank_value(&state.catalog) as f32 / 25.0).min(2.0);
        out[base + 3] = os.bank.len() as f32 / 10.0;
        out[base + 4] = os
            .bank
            .iter()
            .map(|&id| state.catalog[id as usize].bank_value)
            .max()
            .unwrap_or(0) as f32
            / 15.0;
        out[base + 5] = os.hand.len() as f32 / 7.0;
        out[base + 6] = os.debt_chips_available as f32 / 3.0;
        out[base + 7] = os.debt_owed_to.len() as f32 / 3.0;
        out[base + 8] = os
            .debt_owed_to
            .iter()
            .filter(|&&c| c as usize == player)
            .count() as f32
            / 3.0;
        out[base + 9] = os.total_properties() as f32 / 12.0;
        let mut o_max_rent = 0u8;
        let mut o_almost_complete = 0u8;
        for c in Color::ALL {
            let cnt = os.sets[c.idx()].len();
            let sz = c.set_size();
            out[base + 10 + c.idx()] = (cnt as f32 / sz as f32).min(1.5);
            let r = os.rent_for_color(c, state.ruleset, &state.catalog);
            if r > o_max_rent {
                o_max_rent = r;
            }
            if cnt + 1 == sz && os.has_non_rainbow_in(c, &state.catalog) {
                o_almost_complete += 1;
            }
        }
        out[base + 20] = o_max_rent as f32 / 15.0;
        out[base + 21] = o_almost_complete as f32 / 4.0;
        out[base + 22] = if state.active_player == o { 1.0 } else { 0.0 };
        out[base + 23] = os.total_payable_value(&state.catalog) as f32 / 35.0;
        // Count shacks/houses/hotels on opponent
        let bld_cnt: usize = os.buildings.iter().map(|v| v.len()).sum();
        out[base + 24] = bld_cnt as f32 / 4.0;
        // Vulnerability: has 0 bank (easy debt chip!)
        out[base + 25] = if os.bank.is_empty() { 1.0 } else { 0.0 };
        // Has 2 complete sets (imminent threat!)
        out[base + 26] = if comp >= 2 { 1.0 } else { 0.0 };
        // Has rainbow wild on table (SuperSlyDeal jackpot!)
        let has_rw = os.sets.iter().any(|v| {
            v.iter()
                .any(|&id| state.catalog[id as usize].kind.is_rainbow_wild())
        });
        out[base + 27] = if has_rw { 1.0 } else { 0.0 };
    }
    k += 112;

    // 5. Card-counting tracker: unseen key threat cards (remaining in draw + opp hands)
    // Computed strictly from catalog minus (discard_pile + own_hand + all_tables)! (20 floats)
    let mut visible = [0u64; 4];
    let mut see = |ids: &[u16]| ids.iter().for_each(|&id| visible[id as usize / 64] |= 1 << (id % 64));
    see(&state.discard_pile);
    see(&ps.hand);
    for pl in &state.players {
        see(&pl.bank);
        pl.sets.iter().chain(&pl.buildings).for_each(|cards| see(cards));
    }
    let mut unseen_total = 0u32;
    let mut unseen_jsn = 0u32;
    let mut unseen_db = 0u32;
    let mut unseen_sly = 0u32;
    let mut unseen_mc = 0u32;
    let mut unseen_ssly = 0u32;
    let mut unseen_repo = 0u32;
    let mut unseen_tl = 0u32;
    let mut unseen_yoink = 0u32;
    let mut unseen_unfair = 0u32;
    let mut unseen_tax = 0u32;
    let mut unseen_goagain = 0u32;
    let mut unseen_drent = 0u32;
    let mut unseen_shack = 0u32;
    let mut unseen_wild = 0u32;
    for def in state.catalog.iter() {
        if visible[def.id as usize / 64] >> (def.id % 64) & 1 == 0 {
            unseen_total += 1;
            match def.kind {
                CardKind::JustSayNo => unseen_jsn += 1,
                CardKind::DealBreaker => unseen_db += 1,
                CardKind::SlyDeal | CardKind::ForcedDeal => unseen_sly += 1,
                CardKind::MarketCrash => unseen_mc += 1,
                CardKind::SuperSlyDeal => unseen_ssly += 1,
                CardKind::Repossession => unseen_repo += 1,
                CardKind::ToughLuck => unseen_tl += 1,
                CardKind::Yoink | CardKind::DebtCollector => unseen_yoink += 1,
                CardKind::UnfairTrade | CardKind::Heist => unseen_unfair += 1,
                CardKind::TaxCollector => unseen_tax += 1,
                CardKind::GoAgain => unseen_goagain += 1,
                CardKind::DoubleTheRent
                | CardKind::DualDoubleRent(_, _)
                | CardKind::WildDoubleRent => unseen_drent += 1,
                CardKind::Shack | CardKind::House | CardKind::Hotel => unseen_shack += 1,
                CardKind::DualWild(_, _) | CardKind::RainbowWild => unseen_wild += 1,
                _ => {}
            }
        }
    }
    let opp_cards_total: usize = (0..state.num_players)
        .filter(|&o| o != player)
        .map(|o| state.players[o].hand.len())
        .sum();
    let jsn_prob_any_opp = if unseen_total > 0 && unseen_jsn > 0 {
        let p_none = (1.0 - (unseen_jsn as f32 / unseen_total as f32))
            .max(0.0)
            .powi(opp_cards_total as i32);
        1.0 - p_none
    } else {
        0.0
    };
    let tracker = [
        unseen_jsn as f32 / 5.0,
        unseen_db as f32 / 3.0,
        unseen_sly as f32 / 7.0,
        unseen_mc as f32 / 3.0,
        unseen_ssly as f32 / 3.0,
        unseen_repo as f32 / 2.0,
        unseen_tl as f32 / 3.0,
        unseen_yoink as f32 / 3.0,
        unseen_unfair as f32 / 5.0,
        unseen_tax as f32 / 2.0,
        unseen_goagain as f32 / 3.0,
        unseen_drent as f32 / 8.0,
        unseen_shack as f32 / 6.0,
        unseen_wild as f32 / 11.0,
        jsn_prob_any_opp,
        max_opp_complete as f32 / 3.0,
        if ps.complete_sets_count(&state.catalog) > max_opp_complete { 1.0 } else { 0.0 },
        if max_opp_complete >= 2 { 1.0 } else { 0.0 },
        (ps.hand.iter().filter(|&&id| state.catalog[id as usize].kind == CardKind::JustSayNo).count() as f32) / 3.0,
        (opp_cards_total as f32 / 20.0).min(1.5),
    ];
    for (i, &v) in tracker.iter().enumerate() {
        if k + i < OBS_DIM {
            out[k + i] = v;
        }
    }
}

fn effect_severity(e: &PendingEffect) -> f32 {
    match e {
        PendingEffect::DealBreaker { .. } => 1.0,
        PendingEffect::Repossession => 0.95,
        PendingEffect::SuperSlyDeal { .. } => 0.9,
        PendingEffect::MarketCrash => 0.8,
        PendingEffect::Yoink { .. } => 0.7,
        PendingEffect::UnfairTrade => 0.7,
        PendingEffect::TaxCollector => 0.65,
        PendingEffect::ToughLuck { .. } => 0.6,
        PendingEffect::ChargeRent { amount } => (*amount as f32 / 15.0).min(1.0),
        PendingEffect::ForcedDebt => 0.55,
        PendingEffect::SlyDeal { .. } => 0.55,
        PendingEffect::ForcedDeal { .. } => 0.5,
        PendingEffect::Heist => 0.45,
        PendingEffect::DebtCollector { .. } => 0.45,
        PendingEffect::Birthday { .. } => 0.25,
    }
}

/// Resolve transfers through the engine so swaps, wild placement and win order
/// stay in sync. Only this decision matters. No hidden cards or later effects
/// can influence an unblocked action.
pub(crate) fn public_table(s: &GameState, me: usize) -> GameState {
    let mut players: Vec<_> = s.players.iter().map(|p| PlayerState {
        hand: Vec::new(),
        bank: Vec::new(),
        sets: p.sets,
        buildings: p.buildings,
        debt_chips_available: p.debt_chips_available,
        debt_owed_to: Vec::new(),
    }).collect();
    match s.decision {
        PendingDecision::MainTurn => players[me].hand = s.players[me].hand.clone(),
        PendingDecision::PayDebt { .. } => players[me].bank = s.players[me].bank.clone(),
        _ => {}
    }
    GameState {
        ruleset: s.ruleset,
        catalog: s.catalog.clone(),
        num_players: s.num_players,
        players,
        draw_pile: Vec::new(),
        discard_pile: Vec::new(),
        active_player: s.active_player,
        plays_left: s.plays_left,
        flips_left: s.flips_left,
        flip_trail: Vec::new(),
        debts_due: 0,
        turn_number: s.turn_number,
        decision: s.decision.clone(),
        continuations: Vec::new(),
        winner: None,
        is_draw: false,
        rng: crate::rng::Rng::from_seed(0),
        telemetry: crate::state::Telemetry::new(),
        public_memory: Default::default(),
    }
}

/// Gaining a color requires both enough cards and at least one solid card.
pub(crate) fn completes_with(ps: &PlayerState, c: Color, kind: CardKind, cat: &[CardDef]) -> bool {
    !ps.is_complete_set(c, cat)
        && ps.sets[c.idx()].len() + 1 >= c.set_size()
        && (!kind.is_rainbow_wild() || ps.has_non_rainbow_in(c, cat))
}

/// Encodes a candidate legal `Action` in `state` for `player` into `out[0..ACT_DIM]`.
/// Strictly information-set-safe (never peeks at opponent hands!).
pub fn encode_action(state: &GameState, player: usize, action: Action, out: &mut [f32; ACT_DIM]) {
    out.fill(0.0);
    let ps = &state.players[player];
    let cat = &state.catalog;

    // Slots 0..34: Action type one-hot
    let kind_slot: usize = match action {
        Action::EndTurn => 0,
        Action::BankCard { .. } => 1,
        Action::PlayProperty { .. } => 2,
        Action::FlipWild { .. } => 3,
        Action::PlayPassGo { .. } => 4,
        Action::PlayGoAgain { .. } => 5,
        Action::PlayHouse { .. } => 6,
        Action::PlayHotel { .. } => 7,
        Action::PlayShack { .. } => 8,
        Action::PlayRent { .. } => 9,
        Action::PlayDebtCollector { .. } => 10,
        Action::PlayBirthday { .. } => 11,
        Action::PlaySlyDeal { .. } => 12,
        Action::PlayForcedDeal { .. } => 13,
        Action::PlayDealBreaker { .. } => 14,
        Action::PlayYoink { .. } => 15,
        Action::PlayForcedDebt { .. } => 16,
        Action::PlayHeist { .. } => 17,
        Action::PlayUnfairTrade { .. } => 18,
        Action::PlayTaxCollector { .. } => 19,
        Action::PlayMarketCrash { .. } => 20,
        Action::PlaySuperSlyDeal { .. } => 21,
        Action::PlayRepossession { .. } => 22,
        Action::PlayToughLuck { .. } => 23,
        Action::SettleDebt { .. } => 24,
        Action::AcceptEffect => 25,
        Action::PlayJsn { .. } => 26,
        Action::PayBank { .. } => 27,
        Action::PayProp { .. } => 28,
        Action::PayBuilding { .. } => 29,
        Action::PickMarketCrashProp { .. } | Action::PickHeistCard { .. } => 30,
        Action::KeepTaxBank { .. } => 31,
        Action::KeepRepossessionProp { .. } => 32,
        Action::AssignToPlayer { .. } | Action::AssignWithoutShack { .. } => 33,
        Action::DiscardCard { .. } => 34,
    };
    out[kind_slot] = 1.0;

    // Slots 35..63: Rich semantic tactical features (29 floats!)
    // 35: change in distinct complete colors
    // 36: immediate_win (1.0 if this action immediately wins!)
    // 37: target_sets_broken
    // 38: target_complete_sets / 3.0
    // 39: target_is_leader
    // 40: target_bank_value / 25.0
    // 41: expected_cash_gain / 15.0
    // 42: card_bank_value / 15.0
    // 43: is_wild_card
    // 44: set_progress_after (0..1)
    // 45: set_size_inv (1 / set_size, favors 2-card sets like Brown/DarkBlue/Utility!)
    // 46: inflicts_debt_chip (probability/indicator)
    // 47: debt_gift_danger (how dangerous a card we're handing to creditor in SettleDebt!)
    // 48: payment_overpay / 10.0
    // 49: payment_breaks_complete_set
    // 50: payment_breaks_partial_set
    // 51: jsn_threat_severity
    // 52: jsn_saves_complete_set_or_game
    // 53: discard_card_utility
    // 54: action_card_sacrificed_to_bank (1.0 if banking an action card vs money)
    // 55: target_hand_size / 7.0
    // 56: multi_target_count / 4.0
    // 57: rent_total_expected / 25.0
    // 58: color_rent_max / 8.0
    // 59: tough_luck_cat_prop
    // 60: tough_luck_cat_act
    // 61: tough_luck_cat_money
    // 62: plays_left_after / 3.0
    // 63: bank_safety_ratio (my bank / 15.0)

    let max_opp_sets = (0..state.num_players)
        .filter(|&o| o != player)
        .map(|o| state.players[o].complete_sets_count(cat))
        .max()
        .unwrap_or(0);
    let my_sets = ps.complete_sets_count(cat);

    let transfer = |out: &mut [f32; ACT_DIM], incoming: Option<u16>| {
        let mut after = public_table(state, player);
        after.step(action);
        let mine = &after.players[player];
        out[35] = mine.complete_sets_count(cat) as f32 - my_sets as f32;
        out[36] = (after.winner == Some(player)) as u8 as f32;
        if let Some(id) = incoming {
            if let Some(c) = Color::ALL.into_iter().find(|c| mine.sets[c.idx()].contains(&id)) {
                out[44] = (mine.sets[c.idx()].len() as f32 / c.set_size() as f32).min(1.0);
            }
        }
    };

    out[62] = state.plays_left.saturating_sub(1) as f32 / 3.0;
    out[63] = (ps.bank_value(cat) as f32 / 15.0).min(2.0);

    let active_card_id = |hand_idx: u8| -> Option<u16> {
        match &state.decision {
            PendingDecision::DebtCardPlay { card_id, .. } => Some(*card_id),
            _ => ps.hand.get(hand_idx as usize).copied(),
        }
    };

    let fill_target = |out: &mut [f32; ACT_DIM], t: usize| {
        let ts = &state.players[t];
        let t_sets = ts.complete_sets_count(cat);
        out[38] = t_sets as f32 / 3.0;
        out[39] = if t_sets >= max_opp_sets && (t_sets > 0 || state.num_players == 2) {
            1.0
        } else {
            0.0
        };
        out[40] = (ts.bank_value(cat) as f32 / 25.0).min(2.0);
        out[55] = ts.hand.len() as f32 / 7.0;
    };

    match action {
        Action::EndTurn => {
            out[62] = 0.0;
        }
        Action::BankCard { hand_idx } => {
            if let Some(cid) = active_card_id(hand_idx) {
                let def = cat[cid as usize];
                out[41] = def.bank_value as f32 / 15.0;
                out[42] = def.bank_value as f32 / 15.0;
                out[54] = if matches!(def.kind, CardKind::Money(_)) {
                    0.0
                } else {
                    1.0
                };
                out[53] = card_hand_keep_value(def.kind, state.ruleset);
            }
        }
        Action::PlayProperty { hand_idx, color } => {
            if let Some(cid) = active_card_id(hand_idx) {
                let def = cat[cid as usize];
                let cur = ps.sets[color.idx()].len();
                let sz = color.set_size();
                let completes = completes_with(ps, color, def.kind, cat);
                out[35] = if completes { 1.0 } else { 0.0 };
                out[36] = if completes && my_sets + 1 >= 3 { 1.0 } else { 0.0 };
                out[42] = def.bank_value as f32 / 15.0;
                out[43] = if matches!(def.kind, CardKind::DualWild(_, _) | CardKind::RainbowWild) {
                    1.0
                } else {
                    0.0
                };
                out[44] = ((cur + 1) as f32 / sz as f32).min(1.0);
                out[45] = 1.0 / sz as f32;
                out[58] = color.base_rent(sz) as f32 / 8.0;
            }
        }
        Action::FlipWild {
            from_color,
            to_color,
            card_idx,
        } => {
            let id = ps.sets[from_color.idx()][card_idx as usize];
            let lost = ps.breaks_set(from_color, card_idx as usize, cat);
            let gained = completes_with(ps, to_color, cat[id as usize].kind, cat);
            let delta = gained as i32 - lost as i32;
            out[35] = delta as f32;
            out[36] = if delta > 0 && my_sets + 1 >= 3 { 1.0 } else { 0.0 };
            out[43] = 1.0;
            out[44] = ((ps.sets[to_color.idx()].len() + 1) as f32 / to_color.set_size() as f32).min(1.0);
        }
        Action::PlayPassGo { .. } => {
            out[41] = if state.ruleset == Ruleset::NoMercy {
                (7usize.saturating_sub(ps.hand.len().saturating_sub(1)) as f32) / 7.0
            } else {
                2.0 / 7.0
            };
        }
        Action::PlayGoAgain { .. } => {
            // Best when plays_left == 1 (last action of turn)!
            out[62] = if state.plays_left == 1 { 1.0 } else { -0.5 };
        }
        Action::PlayHouse { color, .. }
        | Action::PlayHotel { color, .. }
        | Action::PlayShack { color, .. } => {
            out[44] = (ps.sets[color.idx()].len() as f32 / color.set_size() as f32).min(1.0);
            out[58] = (ps.rent_for_color(color, state.ruleset, cat) as f32 + 5.0) / 15.0;
        }
        Action::PlayRent {
            hand_idx,
            color,
            target,
            double_count,
        } => {
            let mut mult = 1u8;
            if let Some(cid) = active_card_id(hand_idx) {
                if matches!(
                    cat[cid as usize].kind,
                    CardKind::DualDoubleRent(_, _) | CardKind::WildDoubleRent
                ) {
                    mult = 2;
                } else {
                    mult = 1u8 << double_count.min(2);
                }
            }
            let amt = ps.rent_for_color(color, state.ruleset, cat).saturating_mul(mult);
            let targets: Vec<usize> = match target {
                Some(t) => vec![t as usize],
                None => (0..state.num_players).filter(|&o| o != player).collect(),
            };
            out[56] = targets.len() as f32 / 4.0;
            let mut total_gain = 0u32;
            let mut debt_inflict = 0.0f32;
            for &t in &targets {
                let avail = state.players[t].total_payable_value(cat);
                total_gain += avail.min(amt as u32);
                if state.ruleset == Ruleset::NoMercy
                    && avail < amt as u32
                    && state.players[t].debt_chips_available > 0
                {
                    debt_inflict += 1.0;
                }
            }
            if let Some(t) = target {
                fill_target(out, t as usize);
            }
            out[41] = (total_gain as f32 / 15.0).min(2.0);
            out[46] = (debt_inflict / 3.0).min(1.0);
            out[57] = (amt as f32 * targets.len() as f32 / 25.0).min(2.0);
        }
        Action::PlayDebtCollector { target, .. } | Action::PlayYoink { target, .. } => {
            let amt = if matches!(action, Action::PlayYoink { .. }) {
                10u32
            } else {
                5u32
            };
            let t = target as usize;
            fill_target(out, t);
            let avail = state.players[t].total_payable_value(cat);
            out[41] = avail.min(amt) as f32 / 15.0;
            if state.ruleset == Ruleset::NoMercy
                && avail < amt
                && state.players[t].debt_chips_available > 0
            {
                out[46] = 1.0;
            }
        }
        Action::PlayBirthday { .. } => {
            let mut total = 0u32;
            for (o, opp) in state.players.iter().enumerate() {
                if o != player {
                    total += opp.total_payable_value(cat).min(2);
                }
            }
            out[41] = total as f32 / 15.0;
            out[56] = (state.num_players - 1) as f32 / 4.0;
        }
        Action::PlaySlyDeal {
            target,
            color,
            card_idx,
            ..
        } => {
            let t = target as usize;
            fill_target(out, t);
            if let Some(&cid) = state.players[t].sets[color.idx()].get(card_idx as usize) {
                transfer(out, Some(cid));
                out[43] = if matches!(
                    cat[cid as usize].kind,
                    CardKind::DualWild(_, _) | CardKind::RainbowWild
                ) {
                    1.0
                } else {
                    0.0
                };
            }
        }
        Action::PlayForcedDeal {
            my_color,
            target,
            target_color,
            target_card_idx,
            ..
        } => {
            let t = target as usize;
            fill_target(out, t);
            let id = state.players[t].sets[target_color.idx()][target_card_idx as usize];
            transfer(out, Some(id));
            out[50] = (ps.sets[my_color.idx()].len() as f32 / my_color.set_size() as f32).min(1.0);
        }
        Action::PlayDealBreaker { target, color, .. } => {
            let t = target as usize;
            fill_target(out, t);
            let new_set = !ps.is_complete_set(color, cat);
            out[35] = if new_set { 1.0 } else { 0.0 };
            out[36] = if new_set && my_sets + 1 >= 3 { 1.0 } else { 0.0 };
            out[37] = 1.0;
            out[58] = state.players[t].rent_for_color(color, state.ruleset, cat) as f32 / 15.0;
        }
        Action::PlayForcedDebt { target, .. } => {
            fill_target(out, target as usize);
            out[46] = 1.0;
        }
        Action::PlayHeist { .. } => {
            let mut gain = 0u32;
            let mut cnt = 0usize;
            for (o, opp) in state.players.iter().enumerate() {
                if o != player {
                    if let Some(m) = opp
                        .bank
                        .iter()
                        .map(|&id| cat[id as usize].bank_value)
                        .max()
                    {
                        gain += m as u32;
                        cnt += 1;
                    }
                }
            }
            out[41] = (gain as f32 / 15.0).min(2.0);
            out[56] = cnt as f32 / 4.0;
        }
        Action::PlayUnfairTrade { target, .. } => {
            let t = target as usize;
            fill_target(out, t);
            let diff = state.players[t].bank_value(cat) as i32 - ps.bank_value(cat) as i32;
            out[41] = (diff as f32 / 15.0).clamp(-2.0, 2.0);
        }
        Action::PlayTaxCollector { target, .. } => {
            let t = target as usize;
            fill_target(out, t);
            let tv = state.players[t].bank_value(cat);
            let max_c = state.players[t]
                .bank
                .iter()
                .map(|&id| cat[id as usize].bank_value as u32)
                .max()
                .unwrap_or(0);
            out[41] = ((tv.saturating_sub(max_c)) as f32 / 15.0).min(2.0);
        }
        Action::PlayMarketCrash { .. } => {
            let mut targets_hit = 0usize;
            let mut sets_broken = 0usize;
            for (o, opp) in state.players.iter().enumerate() {
                if o != player && opp.total_properties() > 0 {
                    targets_hit += 1;
                    if opp.complete_sets_count(cat) > 0 {
                        sets_broken += 1;
                    }
                }
            }
            out[37] = sets_broken as f32 / 3.0;
            out[56] = targets_hit as f32 / 4.0;
        }
        Action::PlaySuperSlyDeal { color, .. } => {
            let mut stolen_cnt = 0usize;
            let mut sets_broken = 0usize;
            for (o, opp) in state.players.iter().enumerate() {
                if o == player {
                    continue;
                }
                if opp.is_complete_set(color, cat) {
                    sets_broken += 1;
                }
                for c in Color::ALL {
                    for &id in &opp.sets[c.idx()] {
                        if c == color || cat[id as usize].kind.can_sit_on_color(color) {
                            stolen_cnt += 1;
                        }
                    }
                }
            }
            transfer(out, None);
            out[37] = sets_broken as f32;
            out[41] = (stolen_cnt as f32 / 5.0).min(2.0);
            out[44] = ((ps.sets[color.idx()].len() + stolen_cnt) as f32 / color.set_size() as f32)
                .min(1.5);
        }
        Action::PlayRepossession { target, .. } => {
            let t = target as usize;
            fill_target(out, t);
            let ts = &state.players[t];
            out[37] = ts.complete_sets_count(cat) as f32;
            out[41] = (ts.total_properties().saturating_sub(1) as f32 / 6.0).min(2.0);
        }
        Action::PlayToughLuck {
            target, category, ..
        } => {
            fill_target(out, target as usize);
            match category {
                CardCategory::Property => out[59] = 1.0,
                CardCategory::Action => out[60] = 1.0,
                CardCategory::Money => out[61] = 1.0,
            }
        }
        Action::SettleDebt { hand_idx, debt_idx } => {
            if let Some(&cid) = ps.hand.get(hand_idx as usize) {
                let def = cat[cid as usize];
                out[42] = def.bank_value as f32 / 15.0;
                out[47] = debt_gift_danger(state, player, ps.debt_owed_to[debt_idx as usize] as usize, def.kind);
                out[53] = card_hand_keep_value(def.kind, state.ruleset);
            }
            if let Some(&cred) = ps.debt_owed_to.get(debt_idx as usize) {
                fill_target(out, cred as usize);
            }
        }
        Action::AcceptEffect | Action::PlayJsn { .. } => {
            if let PendingDecision::RespondJsn {
                attacker,
                defender,
                jsn_count,
                effect,
                ..
            } = &state.decision
            {
                out[51] = effect_severity(effect);
                let is_defending = player == *defender && *jsn_count % 2 == 0;
                let saves_big = if is_defending {
                    match effect {
                        PendingEffect::DealBreaker { .. }
                        | PendingEffect::Repossession
                        | PendingEffect::SuperSlyDeal { .. } => 1.0,
                        PendingEffect::MarketCrash if ps.complete_sets_count(cat) >= 1 => 0.85,
                        PendingEffect::ChargeRent { amount } | PendingEffect::Yoink { amount }
                            if (*amount as u32) > ps.bank_value(cat) =>
                        {
                            0.75
                        }
                        _ => 0.2,
                    }
                } else {
                    // Counter-JSN as attacker!
                    match effect {
                        PendingEffect::DealBreaker { .. }
                        | PendingEffect::SuperSlyDeal { .. }
                        | PendingEffect::Repossession => {
                            if my_sets >= 2 { 1.0 } else { 0.8 }
                        }
                        _ => 0.35,
                    }
                };
                out[52] = saves_big;
                let other = if player == *defender {
                    *attacker
                } else {
                    *defender
                };
                fill_target(out, other);
            }
        }
        Action::PayBank { bank_idx } => {
            if let PendingDecision::PayDebt { amount, paid, .. } = state.decision {
                let rem = amount.saturating_sub(paid);
                let val = cat[ps.bank[bank_idx as usize] as usize].bank_value;
                out[42] = val as f32 / 15.0;
                out[48] = val.saturating_sub(rem) as f32 / 10.0;
            }
        }
        Action::PayProp { color, prop_idx } => {
            if let PendingDecision::PayDebt { amount, paid, .. } = state.decision {
                let rem = amount.saturating_sub(paid);
                let val = cat[ps.sets[color.idx()][prop_idx as usize] as usize].bank_value;
                out[42] = val as f32 / 15.0;
                out[48] = val.saturating_sub(rem) as f32 / 10.0;
                out[49] = ps.breaks_set(color, prop_idx as usize, cat) as u8 as f32;
                out[50] = (ps.sets[color.idx()].len() as f32 / color.set_size() as f32).min(1.0);
            }
        }
        Action::PayBuilding { color, bld_idx } => {
            if let PendingDecision::PayDebt { amount, paid, .. } = state.decision {
                let rem = amount.saturating_sub(paid);
                let val = cat[ps.buildings[color.idx()][bld_idx as usize] as usize].bank_value;
                out[42] = val as f32 / 15.0;
                out[48] = val.saturating_sub(rem) as f32 / 10.0;
            }
        }
        Action::PickMarketCrashProp { color, prop_idx } => {
            if let PendingDecision::ChooseMarketCrashPick { victim, .. } = state.decision {
                let v = &state.players[victim];
                let breaks = v.breaks_set(color, prop_idx as usize, cat);
                transfer(out, None);
                out[37] = if breaks { 1.0 } else { 0.0 };
                if let Some(&cid) = v.sets[color.idx()].get(prop_idx as usize) {
                    out[43] = if matches!(
                        cat[cid as usize].kind,
                        CardKind::DualWild(_, _) | CardKind::RainbowWild
                    ) {
                        1.0
                    } else {
                        0.0
                    };
                }
            }
        }
        Action::PickHeistCard { bank_idx } => {
            if let PendingDecision::ChooseHeistPick { victim, .. } = state.decision {
                let val = cat[state.players[victim].bank[bank_idx as usize] as usize].bank_value;
                out[41] = val as f32 / 15.0;
                out[42] = val as f32 / 15.0;
            }
        }
        Action::KeepTaxBank { bank_idx } => {
            let val = cat[ps.bank[bank_idx as usize] as usize].bank_value;
            out[42] = val as f32 / 15.0;
        }
        Action::KeepRepossessionProp { color, prop_idx } => {
            let cid = ps.sets[color.idx()][prop_idx as usize];
            out[42] = cat[cid as usize].bank_value as f32 / 15.0;
            out[43] = if matches!(
                cat[cid as usize].kind,
                CardKind::DualWild(_, _) | CardKind::RainbowWild
            ) {
                1.0
            } else {
                0.0
            };
            out[45] = 1.0 / color.set_size() as f32;
            out[58] = color.base_rent(color.set_size()) as f32 / 8.0;
        }
        Action::AssignToPlayer { target } | Action::AssignWithoutShack { target } => {
            fill_target(out, target as usize);
        }
        Action::DiscardCard { hand_idx } => {
            if let Some(&cid) = ps.hand.get(hand_idx as usize) {
                let def = cat[cid as usize];
                out[42] = def.bank_value as f32 / 15.0;
                out[53] = card_hand_keep_value(def.kind, state.ruleset);
            }
        }
    }
}

/// Heuristic intrinsic value of keeping a card in hand (0..1).
pub fn card_hand_keep_value(kind: CardKind, _ruleset: Ruleset) -> f32 {
    match kind {
        CardKind::DealBreaker => 1.0,
        CardKind::JustSayNo => 0.95,
        CardKind::SuperSlyDeal => 0.95,
        CardKind::Repossession => 0.92,
        CardKind::MarketCrash => 0.88,
        CardKind::RainbowWild => 0.85,
        CardKind::GoAgain => 0.80,
        CardKind::PassGoGoGo => 0.78,
        CardKind::ToughLuck => 0.76,
        CardKind::WildDoubleRent => 0.75,
        CardKind::Yoink => 0.72,
        CardKind::DualWild(_, _) => 0.70,
        CardKind::SlyDeal => 0.68,
        CardKind::UnfairTrade => 0.65,
        CardKind::DoubleTheRent | CardKind::DualDoubleRent(_, _) => 0.64,
        CardKind::PassGo => 0.62,
        CardKind::Shack => 0.60,
        CardKind::ForcedDebt => 0.58,
        CardKind::WildRent => 0.56,
        CardKind::Heist | CardKind::TaxCollector => 0.55,
        CardKind::DebtCollector => 0.52,
        CardKind::ForcedDeal => 0.48,
        CardKind::Property(_) => 0.45,
        CardKind::Money(15) => 0.55,
        CardKind::Money(10) => 0.48,
        CardKind::Money(5) => 0.38,
        CardKind::Hotel => 0.36,
        CardKind::House => 0.34,
        CardKind::ItsMyBirthday => 0.34,
        CardKind::DualRent(_, _) => 0.30,
        CardKind::Money(4) => 0.30,
        CardKind::Money(3) => 0.24,
        CardKind::Money(2) => 0.18,
        CardKind::Money(_) => 0.12,
    }
}

/// Estimates how dangerous it is to hand `kind` to `creditor` during No Mercy debt settlement!
/// Remember: creditor IMMEDIATELY plays the card as if it were their turn!
fn debt_gift_danger(state: &GameState, debtor: usize, creditor: usize, kind: CardKind) -> f32 {
    let cs = &state.players[creditor];
    let cat = &state.catalog;
    match kind {
        CardKind::Money(v) => v as f32 / 25.0, // low danger: just gives them cash
        CardKind::JustSayNo => 0.15,          // safe! Creditor can only bank it for $4M!
        CardKind::GoAgain => 0.12,            // safe! Creditor can only bank it for $1M!
        CardKind::Property(c) => {
            if !cs.is_complete_set(c, cat) && cs.sets[c.idx()].len() + 1 >= c.set_size() {
                1.0 // NEVER hand a creditor a property that completes their set!
            } else if !cs.sets[c.idx()].is_empty() {
                0.7
            } else {
                0.35
            }
        }
        CardKind::DualWild(a, b) => {
            let ca = !cs.is_complete_set(a, cat) && cs.sets[a.idx()].len() + 1 >= a.set_size();
            let cb = !cs.is_complete_set(b, cat) && cs.sets[b.idx()].len() + 1 >= b.set_size();
            if ca || cb { 1.0 } else { 0.75 }
        }
        CardKind::RainbowWild => 0.95,
        CardKind::DealBreaker => {
            if state.players[debtor].complete_sets_count(cat) > 0 { 1.0 } else { 0.25 }
        }
        CardKind::SuperSlyDeal | CardKind::MarketCrash | CardKind::Repossession => 0.95,
        CardKind::ToughLuck | CardKind::PassGoGoGo | CardKind::Yoink => 0.85,
        CardKind::DualRent(a, b) | CardKind::DualDoubleRent(a, b) => {
            if cs.rent_for_color(a, state.ruleset, cat) > 0
                || cs.rent_for_color(b, state.ruleset, cat) > 0
            {
                0.75
            } else {
                0.08 // GENIUS MOVE: hand them a dead rent card they can only bank for $1M!
            }
        }
        CardKind::WildRent | CardKind::WildDoubleRent => {
            if cs.total_properties() > 0 { 0.8 } else { 0.15 }
        }
        CardKind::Shack => {
            if cs.total_properties() > 0 { 0.75 } else { 0.15 }
        }
        CardKind::UnfairTrade => {
            if state.players[debtor].bank_value(cat) > cs.bank_value(cat) { 0.9 } else { 0.1 }
        }
        CardKind::Heist | CardKind::TaxCollector | CardKind::ForcedDebt => 0.7,
        _ => 0.3,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cards::CardKind::*;
    use crate::cards::Color::*;
    use crate::puzzles::Board;

    fn check(mut s: GameState, a: Action, delta: i8, winner: Option<usize>) {
        assert!(s.legal_actions().contains(&a), "{a:?}");
        let mut features = [0.0; ACT_DIM];
        encode_action(&s, 0, a, &mut features);
        let before = s.players[0].complete_sets_count(&s.catalog);
        s.step(a);
        let after = s.players[0].complete_sets_count(&s.catalog);
        assert_eq!(after as i8 - before as i8, delta, "{a:?}");
        assert_eq!(s.winner, winner, "{a:?}");
        assert_eq!(features[35], delta as f32, "{a:?}");
        assert_eq!(features[36], (winner == Some(0)) as u8 as f32, "{a:?}");
    }

    #[test]
    fn dual_wild_completes_a_lone_rainbow() {
        let s = Board::new(Ruleset::Classic, 2)
            .props(0, DarkBlue, 2).props(0, Utility, 2)
            .group(0, Brown, &[RainbowWild])
            .group(0, LightBlue, &[DualWild(LightBlue, Brown)]).done();
        check(s, Action::FlipWild { from_color: LightBlue, card_idx: 0, to_color: Brown }, 1, Some(0));
    }

    #[test]
    fn a_pair_of_rainbows_only_counts_after_a_solid_card_arrives() {
        let board = || Board::new(Ruleset::Classic, 2)
            .props(0, DarkBlue, 2).props(0, Utility, 2).group(0, Brown, &[RainbowWild]);
        let s = board().hand(0, &[SlyDeal]).group(1, Brown, &[RainbowWild]).done();
        let steal = Action::PlaySlyDeal { hand_idx: 0, target: 1, color: Brown, card_idx: 0 };
        check(s, steal, 0, None);
        let s = board().group(0, Brown, &[RainbowWild]).hand(0, &[Property(Brown)]).done();
        check(s, Action::PlayProperty { hand_idx: 0, color: Brown }, 1, Some(0));
    }

    #[test]
    fn spare_wild_leaves_a_complete_set_intact() {
        let s = Board::new(Ruleset::Classic, 2)
            .props(0, DarkBlue, 2).props(0, Brown, 2)
            .group(0, Brown, &[RainbowWild]).props(0, Utility, 1).done();
        check(s, Action::FlipWild { from_color: Brown, card_idx: 2, to_color: Utility }, 1, Some(0));
    }

    #[test]
    fn forced_deal_counts_both_removals_before_placement() {
        let swap = Action::PlayForcedDeal {
            hand_idx: 0, my_color: Brown, my_card_idx: 0, target: 1,
            target_color: Brown, target_card_idx: 0,
        };
        let board = || Board::new(Ruleset::Classic, 2)
            .hand(0, &[ForcedDeal]).props(0, DarkBlue, 2).props(0, Utility, 2)
            .props(1, Red, 3).props(1, Yellow, 3)
            .group(1, Brown, &[DualWild(LightBlue, Brown)]);
        check(board().props(0, Brown, 1).done(), swap, 0, None);
        // Once Brown leaves, the incoming wild prefers the two Light Blues.
        check(board().props(0, Brown, 1).props(0, LightBlue, 2).done(), swap, 1, Some(0));
    }

    #[test]
    fn forced_deal_losing_one_set_and_gaining_another_is_not_a_win() {
        let s = Board::new(Ruleset::Classic, 2)
            .hand(0, &[ForcedDeal]).props(0, Brown, 2).props(0, Utility, 2)
            .props(0, DarkBlue, 1).props(1, DarkBlue, 1).done();
        let swap = Action::PlayForcedDeal {
            hand_idx: 0, my_color: Brown, my_card_idx: 0, target: 1,
            target_color: DarkBlue, target_card_idx: 0,
        };
        check(s, swap, 0, None);
    }

    #[test]
    fn wild_theft_uses_the_receiving_color() {
        let board = |rules| Board::new(rules, 2)
            .props(0, DarkBlue, 2).props(0, Utility, 2).props(0, Brown, 1)
            .group(1, LightBlue, &[DualWild(LightBlue, Brown)]);
        let sly = Action::PlaySlyDeal { hand_idx: 0, target: 1, color: LightBlue, card_idx: 0 };
        check(board(Ruleset::Classic).hand(0, &[SlyDeal]).done(), sly, 1, Some(0));
        let super_sly = Action::PlaySuperSlyDeal { hand_idx: 0, color: LightBlue };
        check(board(Ruleset::NoMercy).hand(0, &[SuperSlyDeal]).done(), super_sly, 1, Some(0));
        let mut s = board(Ruleset::NoMercy).done();
        s.decision = PendingDecision::ChooseMarketCrashPick { attacker: 0, victim: 1 };
        check(s, Action::PickMarketCrashProp { color: LightBlue, prop_idx: 0 }, 1, Some(0));
    }
}
