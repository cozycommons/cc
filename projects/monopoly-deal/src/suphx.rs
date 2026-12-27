//! Feature layout the DealSuphx networks were trained on: perfect-information critic features and
//! hidden-hand belief targets.
//!
//! `encode_oracle_obs` and `encode_belief_targets` read hidden cards. They may feed a critic, a
//! teacher or a loss, never the policy that plays. `encode_obs` and `encode_action` stay the only
//! inputs of the policy.

use crate::cards::{CardDef, CardKind, Color, NUM_BUCKETS, NUM_COLORS};
use crate::state::{GameState, PlayerState, MAX_PLAYERS};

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
    use crate::cards::Ruleset;
    use crate::features::{encode_action, encode_obs, ACT_DIM, OBS_DIM};
    use crate::rng::Rng;
    use crate::state::Action;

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
}
