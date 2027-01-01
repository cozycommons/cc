//! Training bridge for asymmetric actor-critic learners ("DealSuphx"): perfect-information critic
//! features, hidden-hand belief targets, a batched environment and a dataset exporter.
//!
//! `encode_oracle_obs` and `encode_belief_targets` read hidden cards. They may feed a critic, a
//! teacher or a loss, never the policy that plays. `encode_obs` and `encode_action` stay the only
//! inputs of the policy.

use crate::cards::{CardDef, CardKind, Color, NUM_BUCKETS, NUM_COLORS};
use crate::state::{GameState, PlayerState, MAX_PLAYERS};

#[cfg(not(target_arch = "wasm32"))]
pub use crate::suphx_env::*;

const MAX_OPPONENTS: usize = MAX_PLAYERS - 1;
const ORACLE_PER_OPP: usize = NUM_BUCKETS + 8;
const ORACLE_DRAW: usize = MAX_OPPONENTS * ORACLE_PER_OPP;

/// Privileged critic input.
pub const ORACLE_DIM: usize = 224;
pub const BELIEF_PER_OPP: usize = 16;
pub const BELIEF_DIM: usize = MAX_OPPONENTS * BELIEF_PER_OPP;

/// Divisors for the draw-pile counts that `draw_slot` maps to slots 0..12.
const DRAW_SCALE: [f32; 12] = [5.0, 3.0, 3.0, 3.0, 2.0, 3.0, 10.0, 3.0, 2.0, 9.0, 8.0, 6.0];

const _: () = assert!(ORACLE_DRAW + DRAW_SCALE.len() + NUM_COLORS + 2 == ORACLE_DIM);

/// Seats after `player` in turn order, paired with their slot.
pub(crate) fn opponents(state: &GameState, player: usize) -> impl Iterator<Item = (usize, &PlayerState)> {
    (0..state.num_players - 1).map(move |slot| (slot, &state.players[(player + 1 + slot) % state.num_players]))
}

pub(crate) fn is_steal(kind: CardKind) -> bool {
    matches!(
        kind,
        CardKind::SlyDeal
            | CardKind::ForcedDeal
            | CardKind::SuperSlyDeal
            | CardKind::MarketCrash
            | CardKind::Repossession
    )
}

pub(crate) fn is_wild(kind: CardKind) -> bool {
    matches!(kind, CardKind::DualWild(_, _) | CardKind::RainbowWild)
}

/// Whether laying at most `plays` properties from hand finishes a new set. Ignores steals, wild
/// moves on the table and debts.
fn can_complete_set(ps: &PlayerState, plays: usize, catalog: &[CardDef]) -> bool {
    let in_hand = |keep: &dyn Fn(CardKind) -> bool| {
        ps.hand.iter().filter(|&&id| keep(catalog[id as usize].kind)).count()
    };
    let rainbows = in_hand(&|kind| kind.is_rainbow_wild());
    Color::ALL.into_iter().any(|c| {
        let solid = in_hand(&|kind| !kind.is_rainbow_wild() && kind.can_sit_on_color(c));
        let anchored = ps.has_non_rainbow_in(c, catalog);
        let missing = c.set_size().saturating_sub(ps.sets[c.idx()].len()).max(!anchored as usize);
        !ps.is_complete_set(c, catalog)
            && (anchored || solid > 0)
            && missing <= plays
            && missing <= solid + rainbows
    })
}

fn draw_slot(kind: CardKind) -> Option<usize> {
    Some(match kind {
        CardKind::JustSayNo => 0,
        CardKind::DealBreaker => 1,
        CardKind::SuperSlyDeal => 2,
        CardKind::MarketCrash => 3,
        CardKind::Repossession => 4,
        CardKind::ToughLuck => 5,
        CardKind::PassGo | CardKind::PassGoGoGo => 6,
        CardKind::GoAgain => 7,
        CardKind::RainbowWild => 8,
        CardKind::DualWild(_, _) => 9,
        CardKind::DoubleTheRent | CardKind::DualDoubleRent(_, _) | CardKind::WildDoubleRent => 10,
        CardKind::DebtCollector | CardKind::Yoink | CardKind::ForcedDebt => 11,
        CardKind::Property(c) => DRAW_SCALE.len() + c.idx(),
        _ => return None,
    })
}

/// Encodes what `player` cannot see. Critic and teacher input only.
///
/// Four opponent blocks of 50 in turn order, zero for empty seats: the hand histogram (0.25 per
/// card), then has Just Say No, their number / 3, has Deal Breaker, has a steal, has Tough Luck,
/// has a wild, properties / 5, can finish a set this turn. Then 24 for the draw pile: counts of
/// the `draw_slot` groups, share left of each color's natural properties, draw and discard sizes.
pub fn encode_oracle_obs(state: &GameState, player: usize, out: &mut [f32; ORACLE_DIM]) {
    out.fill(0.0);
    let cat = &state.catalog;
    for (slot, ps) in opponents(state, player) {
        let block = &mut out[slot * ORACLE_PER_OPP..][..ORACLE_PER_OPP];
        for &id in &ps.hand {
            block[cat[id as usize].canonical_bucket as usize] += 0.25;
        }
        let count = |keep: &dyn Fn(CardKind) -> bool| {
            ps.hand.iter().filter(|&&id| keep(cat[id as usize].kind)).count() as f32
        };
        let has = |keep: &dyn Fn(CardKind) -> bool| count(keep).min(1.0);
        let is_active = std::ptr::eq(ps, &state.players[state.active_player]);
        let plays = if is_active { state.plays_left as usize } else { 3 };
        block[NUM_BUCKETS..].copy_from_slice(&[
            has(&|k| k == CardKind::JustSayNo),
            count(&|k| k == CardKind::JustSayNo) / 3.0,
            has(&|k| k == CardKind::DealBreaker),
            has(&is_steal),
            has(&|k| k == CardKind::ToughLuck),
            has(&is_wild),
            count(&CardKind::is_property_like) / 5.0,
            can_complete_set(ps, plays, cat) as u8 as f32,
        ]);
    }

    let draw = &mut out[ORACLE_DRAW..];
    for slot in state.draw_pile.iter().filter_map(|&id| draw_slot(cat[id as usize].kind)) {
        draw[slot] += 1.0;
    }
    let sizes = Color::ALL.into_iter().map(|c| c.set_size() as f32);
    for (x, scale) in draw.iter_mut().zip(DRAW_SCALE.into_iter().chain(sizes)) {
        *x /= scale;
    }
    let piles = DRAW_SCALE.len() + NUM_COLORS;
    draw[piles] = state.draw_pile.len() as f32 / 115.0;
    draw[piles + 1] = state.discard_pile.len() as f32 / 115.0;
}

/// Encodes what each opponent of `player` really holds, as 0/1 training targets.
///
/// Four opponent blocks of 16 in turn order: Just Say No, two or more of them, Deal Breaker,
/// another steal, a tempo card (Tough Luck, Pass Go, Go Again), a wild, then one flag per color
/// for a card that can sit on it. `mask` is 1 for real opponents and 0 for empty seats.
pub fn encode_belief_targets(
    state: &GameState,
    player: usize,
    out: &mut [f32; BELIEF_DIM],
    mask: &mut [f32; BELIEF_DIM],
) {
    out.fill(0.0);
    mask.fill(0.0);
    for (slot, ps) in opponents(state, player) {
        let base = slot * BELIEF_PER_OPP;
        mask[base..base + BELIEF_PER_OPP].fill(1.0);
        let block = &mut out[base..base + BELIEF_PER_OPP];
        for kind in ps.hand.iter().map(|&id| state.catalog[id as usize].kind) {
            match kind {
                CardKind::JustSayNo if block[0] == 1.0 => block[1] = 1.0,
                CardKind::JustSayNo => block[0] = 1.0,
                CardKind::DealBreaker => block[2] = 1.0,
                CardKind::ToughLuck | CardKind::PassGo | CardKind::PassGoGoGo | CardKind::GoAgain => {
                    block[4] = 1.0
                }
                kind if is_steal(kind) => block[3] = 1.0,
                kind if is_wild(kind) => block[5] = 1.0,
                _ => {}
            }
            for c in Color::ALL.into_iter().filter(|&c| kind.can_sit_on_color(c)) {
                block[6 + c.idx()] = 1.0;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::apex::ApexBot;
    use crate::arena::play_game;
    use crate::cards::Ruleset;
    use crate::features::{encode_action, encode_obs, ACT_DIM, OBS_DIM};
    use crate::ffi::*;
    use crate::rng::Rng;
    use crate::state::Action;
    use std::ffi::CString;

    const TABLES: [(Ruleset, usize); 4] =
        [(Ruleset::Classic, 2), (Ruleset::Classic, 4), (Ruleset::NoMercy, 2), (Ruleset::NoMercy, 5)];

    fn oracle(s: &GameState, p: usize) -> [f32; ORACLE_DIM] {
        let mut out = [f32::NAN; ORACLE_DIM];
        encode_oracle_obs(s, p, &mut out);
        out
    }

    fn belief(s: &GameState, p: usize) -> ([f32; BELIEF_DIM], [f32; BELIEF_DIM]) {
        let (mut out, mut mask) = ([f32::NAN; BELIEF_DIM], [f32::NAN; BELIEF_DIM]);
        encode_belief_targets(s, p, &mut out, &mut mask);
        (out, mask)
    }

    /// Everything the policy sees at the pending decision.
    fn policy_view(s: &GameState) -> (Vec<Action>, Vec<f32>) {
        let p = s.decision_player();
        let legal = s.legal_actions();
        let mut obs = [0.0; OBS_DIM];
        encode_obs(s, p, &mut obs);
        let mut view = obs.to_vec();
        for &a in &legal {
            let mut row = [0.0; ACT_DIM];
            encode_action(s, p, a, &mut row);
            view.extend(row);
        }
        (legal, view)
    }

    /// Trades `seat`'s whole hand for exactly `kinds`, taken from the draw pile.
    fn give(s: &mut GameState, seat: usize, kinds: &[CardKind]) {
        let hand = std::mem::take(&mut s.players[seat].hand);
        s.draw_pile.extend(hand);
        for &kind in kinds {
            let at = s.draw_pile.iter().position(|&id| s.catalog[id as usize].kind == kind).unwrap();
            let id = s.draw_pile.remove(at);
            s.players[seat].hand.push(id);
        }
    }

    #[test]
    fn hidden_hands_reach_the_critic_but_never_the_policy() {
        for (ruleset, players) in TABLES {
            let mut s = GameState::new(ruleset, players, 5);
            let mut rng = Rng::from_seed(9);
            let mut differed = 0;
            for _ in 0..300 {
                let legal = s.legal_actions();
                if legal.is_empty() {
                    break;
                }
                let me = s.decision_player();
                let other = s.determinize(me, &mut rng);
                assert_eq!(policy_view(&s), policy_view(&other));
                differed += (oracle(&s, me) != oracle(&other, me) && belief(&s, me) != belief(&other, me)) as u32;
                s.step(legal[rng.gen_range(legal.len())]);
            }
            assert!(differed > 20, "{ruleset:?} {players}p: {differed}");
        }
    }

    #[test]
    fn oracle_and_belief_describe_the_hands() {
        let mut s = GameState::new(Ruleset::Classic, 3, 1);
        give(&mut s, 2, &[CardKind::JustSayNo, CardKind::JustSayNo, CardKind::SlyDeal, CardKind::PassGo]);
        give(
            &mut s,
            0,
            &[
                CardKind::Property(Color::Brown),
                CardKind::DualWild(Color::LightBlue, Color::Brown),
                CardKind::DealBreaker,
            ],
        );
        s.verify_invariants().unwrap();
        let before = policy_view(&s);

        let (targets, _) = belief(&s, 1);
        let mut expected = [0.0; BELIEF_DIM];
        for i in [0, 1, 3, 4] {
            expected[i] = 1.0;
        }
        for i in [2, 5, 6 + Color::Brown.idx(), 6 + Color::LightBlue.idx()] {
            expected[BELIEF_PER_OPP + i] = 1.0;
        }
        assert_eq!(targets, expected);

        let view = oracle(&s, 1);
        assert_eq!(view[CardKind::JustSayNo.bucket() as usize], 0.5);
        assert_eq!(view[NUM_BUCKETS..ORACLE_PER_OPP], [1.0, 2.0 / 3.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0]);
        let second = &view[ORACLE_PER_OPP..2 * ORACLE_PER_OPP];
        assert_eq!(second[NUM_BUCKETS..], [0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.4, 1.0]);
        assert!(view[2 * ORACLE_PER_OPP..ORACLE_DRAW].iter().all(|&x| x == 0.0));
        let left = |kind| s.draw_pile.iter().filter(|&&id| s.catalog[id as usize].kind == kind).count() as f32;
        assert_eq!(view[ORACLE_DRAW], left(CardKind::JustSayNo) / 5.0);
        assert_eq!(view[ORACLE_DRAW + 1], left(CardKind::DealBreaker) / 3.0);
        assert_eq!(view[ORACLE_DRAW + 12], left(CardKind::Property(Color::Brown)) / 2.0);
        assert_eq!(view[ORACLE_DIM - 2], s.draw_pile.len() as f32 / 115.0);

        // One play is not enough for two cards.
        s.plays_left = 1;
        assert_eq!(oracle(&s, 1)[2 * ORACLE_PER_OPP - 1], 0.0);
        s.plays_left = 3;

        // Seat 0 decides. Swapping the cards of the other two is invisible to it.
        let hands = (s.players[1].hand.clone(), s.players[2].hand.clone());
        let old = (oracle(&s, 0), belief(&s, 0));
        s.players[1].hand[..4].copy_from_slice(&hands.1);
        s.players[2].hand.copy_from_slice(&hands.0[..4]);
        s.verify_invariants().unwrap();
        assert_eq!(policy_view(&s), before);
        assert_ne!(oracle(&s, 0), old.0);
        assert_ne!(belief(&s, 0), old.1);
    }

    #[test]
    fn a_set_of_rainbow_wilds_needs_a_solid_card() {
        let mut s = GameState::new(Ruleset::Classic, 2, 1);
        give(&mut s, 0, &[CardKind::RainbowWild, CardKind::RainbowWild]);
        let can = |s: &GameState, plays| can_complete_set(&s.players[0], plays, &s.catalog);
        assert!(!can(&s, 3));
        give(&mut s, 0, &[CardKind::RainbowWild, CardKind::Property(Color::Utility)]);
        assert!(can(&s, 2));
        assert!(!can(&s, 1));
    }

    #[test]
    fn belief_mask_covers_exactly_the_real_opponents() {
        for ruleset in [Ruleset::Classic, Ruleset::NoMercy] {
            for players in 2..=5 {
                let s = GameState::new(ruleset, players, 3);
                for p in 0..players {
                    let (targets, mask) = belief(&s, p);
                    let real = (players - 1) * BELIEF_PER_OPP;
                    assert!(mask[..real].iter().all(|&m| m == 1.0));
                    assert!(mask[real..].iter().chain(&targets[real..]).all(|&x| x == 0.0));
                    assert!(targets.iter().all(|&x| x == 0.0 || x == 1.0));
                    let hidden = &oracle(&s, p)[(players - 1) * ORACLE_PER_OPP..ORACLE_DRAW];
                    assert!(hidden.iter().all(|&x| x == 0.0));
                }
            }
        }
    }

    #[test]
    fn capping_thins_common_moves_and_keeps_the_pick() {
        let mut legal = vec![Action::EndTurn];
        legal.extend((0..50).map(|i| Action::PlaySlyDeal { hand_idx: 0, target: 1, color: Color::Red, card_idx: i }));
        legal.extend((0..5).map(|i| Action::BankCard { hand_idx: i }));
        legal.push(Action::PlayDealBreaker { hand_idx: 6, target: 1, color: Color::Red });
        for cap in 1..=legal.len() + 1 {
            let kept = capped(&legal, cap);
            assert_eq!(kept.len(), cap.min(legal.len()));
            assert!(kept.windows(2).all(|w| w[0] < w[1]));
            for pick in 0..legal.len() {
                let (kept, at) = capped_with(&legal, cap, pick);
                assert_eq!((kept.len(), kept[at]), (cap.min(legal.len()), pick));
                assert!(kept.windows(2).all(|w| w[0] < w[1]));
            }
        }
        let kept = capped(&legal, 16);
        assert!([0, 51, 52, 53, 54, 55, 56].iter().all(|i| kept.contains(i)));
    }

    /// Python's side of the C ABI.
    struct Client {
        ptr: *mut SuphxVecEnv,
        max_actions: usize,
        obs: Vec<f32>,
        oracle: Vec<f32>,
        belief: Vec<f32>,
        mask: Vec<f32>,
        actions: Vec<f32>,
        counts: Vec<u32>,
        players: Vec<u8>,
        meta: Vec<u16>,
        rewards: Vec<f32>,
        dones: Vec<u8>,
        winners: Vec<i8>,
        prev_seats: Vec<u8>,
    }

    impl Client {
        fn new(n: usize, (ruleset, players): (Ruleset, usize), threads: usize, mode: u8, max_actions: usize) -> Self {
            let ptr = unsafe {
                md_vec_new(n, ruleset as u8, players as u8, threads, 77, mode, 12, std::ptr::null())
            };
            assert!(!ptr.is_null());
            Self {
                ptr,
                max_actions,
                obs: vec![f32::NAN; n * md_obs_dim()],
                oracle: vec![f32::NAN; n * md_oracle_dim()],
                belief: vec![f32::NAN; n * md_belief_dim()],
                mask: vec![f32::NAN; n * md_belief_dim()],
                actions: vec![f32::NAN; n * max_actions * md_act_dim()],
                counts: vec![0; n],
                players: vec![9; n],
                meta: vec![999; n * 4],
                rewards: vec![f32::NAN; n],
                dones: vec![9; n],
                winners: vec![9; n],
                prev_seats: vec![9; n],
            }
        }

        fn env(&self) -> &SuphxVecEnv {
            unsafe { &*self.ptr }
        }

        fn observe(&mut self) {
            unsafe {
                md_vec_observe(
                    self.ptr,
                    self.max_actions,
                    self.obs.as_mut_ptr(),
                    self.oracle.as_mut_ptr(),
                    self.belief.as_mut_ptr(),
                    self.mask.as_mut_ptr(),
                    self.actions.as_mut_ptr(),
                    self.counts.as_mut_ptr(),
                    self.players.as_mut_ptr(),
                    self.meta.as_mut_ptr(),
                );
            }
        }

        fn step(&mut self, actions: &[u32], auto_reset: bool) {
            unsafe {
                md_vec_step(
                    self.ptr,
                    actions.as_ptr(),
                    self.rewards.as_mut_ptr(),
                    self.dones.as_mut_ptr(),
                    self.winners.as_mut_ptr(),
                    self.prev_seats.as_mut_ptr(),
                    auto_reset as u8,
                );
            }
        }

        fn random_actions(&self, rng: &mut Rng) -> Vec<u32> {
            self.counts.iter().map(|&n| rng.gen_range(n as usize) as u32).collect()
        }
    }

    impl Drop for Client {
        fn drop(&mut self) {
            unsafe { md_vec_free(self.ptr) };
        }
    }

    /// Plays random moves over the C ABI and returns everything it reported.
    fn drive(table: (Ruleset, usize), threads: usize, mode: u8, steps: usize) -> Vec<(Vec<u8>, Vec<i8>, Vec<u16>)> {
        let n = 6;
        let mut client = Client::new(n, table, threads, mode, 24);
        let mut rng = Rng::from_seed(3);
        let mut log = Vec::new();
        for _ in 0..steps {
            client.observe();
            for i in 0..n {
                let count = client.counts[i] as usize;
                let env = &client.env().envs[i];
                env.state.verify_invariants().unwrap();
                assert!((2..=24).contains(&count));
                assert_eq!(count, env.legal.len().min(24));
                assert_eq!(client.players[i] as usize, env.state.decision_player());
                assert_eq!(client.meta[i * 4 + 3] as usize, env.focal);
                if mode == 1 {
                    assert_eq!(client.players[i] as usize, env.focal);
                }
                let rows = &client.actions[i * 24 * ACT_DIM..][..24 * ACT_DIM];
                for (k, row) in rows.chunks(ACT_DIM).enumerate() {
                    assert_eq!(row[..35].iter().sum::<f32>(), (k < count) as u8 as f32);
                }
            }
            assert!(client.obs.iter().chain(&client.oracle).chain(&client.belief).all(|x| x.is_finite()));
            let (players, meta) = (client.players.clone(), client.meta.clone());
            client.step(&client.random_actions(&mut rng), true);
            for i in 0..n {
                assert_eq!(client.prev_seats[i], players[i]);
                let expected = match client.winners[i] {
                    -1 => 0.0,
                    w if w as u8 == players[i] => 1.0,
                    _ => -1.0,
                };
                assert_eq!(client.rewards[i], expected);
                assert!(client.dones[i] == 1 || client.winners[i] == -1);
                let focal = meta[i * 4 + 3] as usize;
                assert_eq!(client.env().envs[i].focal, (focal + client.dones[i] as usize) % table.1);
            }
            log.push((client.dones.clone(), client.winners.clone(), meta));
        }
        log
    }

    /// Games finish, and the thread count changes nothing.
    fn check_whole_games(ruleset: Ruleset, mode: u8, steps: usize) {
        for table in TABLES.into_iter().filter(|table| table.0 == ruleset) {
            let log = drive(table, 4, mode, steps);
            assert!(log.iter().any(|(dones, ..)| dones.contains(&1)), "{table:?} mode {mode}");
            assert_eq!(log, drive(table, 1, mode, steps));
        }
    }

    #[test]
    fn classic_self_play_runs_whole_games() {
        check_whole_games(Ruleset::Classic, 0, 900);
    }

    #[test]
    fn no_mercy_self_play_runs_whole_games() {
        check_whole_games(Ruleset::NoMercy, 0, 900);
    }

    #[test]
    fn classic_focal_play_runs_whole_games() {
        check_whole_games(Ruleset::Classic, 1, 160);
    }

    #[test]
    fn no_mercy_focal_play_runs_whole_games() {
        check_whole_games(Ruleset::NoMercy, 1, 160);
    }

    #[test]
    fn focal_games_on_given_deals_match_the_arena() {
        for (ruleset, players) in TABLES {
            let seeds: Vec<u64> = (0..4).map(|i| 1000 + i / 2).collect();
            let focal: Vec<u8> = (0..4).map(|i| (i % 2) as u8).collect();
            let bot = ApexBot::new("apex", 0).with_plan_budget(12);
            let mut client = Client::new(4, (ruleset, players), 2, 1, 64);
            unsafe { md_vec_reset_deals(client.ptr, seeds.as_ptr(), focal.as_ptr()) };
            client.observe();
            let first = client.obs.clone();
            let mut paid = [0.0; 4];
            while client.dones != [1; 4] {
                let actions: Vec<u32> = client
                    .env()
                    .envs
                    .iter()
                    .map(|env| {
                        if env.legal.is_empty() {
                            return 0;
                        }
                        let action = bot.decide(&env.state, &env.legal, &mut Rng::from_seed(0)).action;
                        env.legal.iter().position(|&a| a == action).unwrap() as u32
                    })
                    .collect();
                client.step(&actions, false);
                for (total, reward) in paid.iter_mut().zip(&client.rewards) {
                    *total += reward;
                }
            }
            for i in 0..4 {
                let winner = play_game(ruleset, &vec![&bot as &dyn crate::bots::Bot; players], seeds[i]).winner;
                assert_eq!(client.winners[i], winner.map_or(-1, |w| w as i8));
                let result = winner.map_or(0.0, |w| if w == focal[i] as usize { 1.0 } else { -1.0 });
                assert_eq!(paid[i], result);
            }

            // A finished game stays finished, pays once and still shows a usable row.
            client.observe();
            assert_eq!(client.counts, [1; 4]);
            assert!(client.actions.iter().all(|&x| x == 0.0));
            assert_eq!(client.players, focal);
            let winners = client.winners.clone();
            client.step(&[0; 4], false);
            assert_eq!((&client.dones, &client.winners), (&vec![1; 4], &winners));
            assert_eq!(client.rewards, [0.0; 4]);

            unsafe { md_vec_reset_deals(client.ptr, seeds.as_ptr(), focal.as_ptr()) };
            client.observe();
            assert_eq!(client.obs, first);
        }
    }

    #[test]
    fn bad_settings_give_a_null_env() {
        let missing = CString::new("/nonexistent/profile.json").unwrap();
        let make = |ruleset, players, mode, path| unsafe { md_vec_new(1, ruleset, players, 1, 1, mode, 12, path) };
        assert!(make(1, 2, 1, missing.as_ptr()).is_null());
        assert!(make(2, 2, 0, std::ptr::null()).is_null());
        assert!(make(1, 6, 0, std::ptr::null()).is_null());
        assert!(make(1, 2, 2, std::ptr::null()).is_null());
        let empty = CString::new("").unwrap();
        let env = make(1, 2, 1, empty.as_ptr());
        assert!(!env.is_null());
        unsafe { md_vec_free(env) };
    }

    #[test]
    fn exported_files_parse_and_do_not_depend_on_threads() {
        let u16_at = |b: &[u8], at: usize| u16::from_le_bytes(b[at..at + 2].try_into().unwrap());
        let u32_at = |b: &[u8], at: usize| u32::from_le_bytes(b[at..at + 4].try_into().unwrap()) as usize;
        let f32_at = |b: &[u8], at: usize| f32::from_le_bytes(b[at..at + 4].try_into().unwrap());
        let bot = ApexBot::new("apex", 0).with_plan_budget(12);
        for (ruleset, players) in TABLES {
            let export = |threads: usize| {
                let name = format!("suphx-{}-{ruleset:?}-{players}-{threads}.suphx", std::process::id());
                let path = std::env::temp_dir().join(name);
                let cfg = ExportConfig { ruleset, players, games: 5, threads, seed: 8, eps: 0.3, max_actions: 12 };
                let samples = export_suphx(&cfg, &bot, &path).unwrap();
                let bytes = std::fs::read(&path).unwrap();
                std::fs::remove_file(&path).unwrap();
                (samples, bytes)
            };
            let (samples, bytes) = export(3);
            assert_eq!(export(1), (samples, bytes.clone()));

            assert_eq!(bytes[..8], [b'M', b'D', b'S', b'X', b'1', 1, ruleset as u8, players as u8]);
            assert_eq!([8, 12, 16, 20].map(|at| u32_at(&bytes, at)), [OBS_DIM, ORACLE_DIM, BELIEF_DIM, ACT_DIM]);
            assert_eq!(u64::from_le_bytes(bytes[24..32].try_into().unwrap()), samples);
            let (mut at, mut read, mut explored) = (32, 0, 0);
            while at < bytes.len() {
                let record = &bytes[at..];
                let (n, chosen) = (u16_at(record, 0) as usize, u16_at(record, 2) as usize);
                assert!((2..=12).contains(&n) && chosen < n);
                assert!((record[4] as usize) < players);
                assert!((-1..players as i8).contains(&(record[5] as i8)));
                assert!(record[6] < 3 && record[7] < 3);
                assert!(u16_at(record, 8) >= 1 && u16_at(record, 10) <= EXPLORED);
                explored += u16_at(record, 10);
                let mask = 12 + 4 * (OBS_DIM + ORACLE_DIM + BELIEF_DIM);
                assert_eq!(f32_at(record, mask), 1.0);
                let rows = mask + 4 * BELIEF_DIM;
                for k in 0..n {
                    let kind: f32 = (0..35).map(|j| f32_at(record, rows + 4 * (k * ACT_DIM + j))).sum();
                    assert_eq!(kind, 1.0);
                }
                at += rows + 4 * n * ACT_DIM;
                read += 1;
            }
            assert_eq!((at, read), (bytes.len(), samples));
            assert!(explored > 0);
        }
    }
}
