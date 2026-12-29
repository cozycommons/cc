//! Gen 3 observations. The first 256 floats are the MDSW2 observation, unchanged.
//!
//! | Slots | Contents |
//! | --- | --- |
//! | 256..266 | Unseen properties playable on each color |
//! | 266..276 | Each color's deficit covered by hand properties, in fractions of a set |
//! | 276..279 | Burst including flips, sets from hand alone, largest playable rent |
//! | 279..283 | Small bills, smallest bills (mine and leader's), large bill |
//! | 283..299 | Clockwise rivals' no-JSN evidence, certainty, decay and hand threat |
//! | 299..304 | Distances to three colors, race lead, deck life, leader's steal plus JSN |

use crate::apex::standing;
use crate::cards::{CardKind, Color, Ruleset, NUM_COLORS};
use crate::features::{public_table, OBS_DIM};
use crate::features_v2::encode_obs_v2;
use crate::state::{GameState, PendingDecision, PlayerState, MAX_FLIPS_PER_TURN};

pub const OBS_DIM_V3: usize = OBS_DIM + 48;

// Both decks fit in 128 bits. One bit per physical card keeps two copies distinct
// and lets a wild match several colors without spending it more than once.
fn mask(ids: &[u16]) -> u128 {
    ids.iter().fold(0, |bits, &id| bits | (1 << id))
}

#[derive(Default)]
struct Deck {
    colors: [u128; NUM_COLORS],
    wilds: u128,
    rainbows: u128,
    steals: u128,
    jsn: u128,
}

impl Deck {
    fn new(s: &GameState) -> Self {
        debug_assert!(s.catalog.len() < 128);
        let mut deck = Self::default();
        for def in s.catalog.iter() {
            let bit = 1 << def.id;
            match def.kind {
                CardKind::Property(c) => deck.colors[c.idx()] |= bit,
                CardKind::DualWild(a, b) => {
                    deck.colors[a.idx()] |= bit;
                    deck.colors[b.idx()] |= bit;
                    deck.wilds |= bit;
                }
                CardKind::RainbowWild => deck.rainbows |= bit,
                CardKind::JustSayNo => deck.jsn |= bit,
                CardKind::DealBreaker | CardKind::SuperSlyDeal | CardKind::MarketCrash | CardKind::Repossession => {
                    deck.steals |= bit
                }
                _ => {}
            }
        }
        deck.wilds |= deck.rainbows;
        for color in &mut deck.colors {
            *color |= deck.rainbows;
        }
        deck
    }
}

fn unseen_cards(s: &GameState, me: usize) -> u128 {
    let mut seen = mask(&s.players[me].hand) | mask(&s.discard_pile);
    for (seat, ps) in s.players.iter().enumerate() {
        seen |= mask(&ps.bank) | mask(&s.public_memory.known_hand[seat]);
        for cards in ps.sets.iter().chain(&ps.buildings) {
            seen |= mask(cards);
        }
    }
    // These public transfers are temporarily on neither player's table.
    match &s.decision {
        PendingDecision::DebtCardPlay { card_id, .. } => seen |= 1 << card_id,
        PendingDecision::AssignTaxCard { card_id, remaining, .. } => {
            seen |= (1 << card_id) | mask(remaining);
        }
        PendingDecision::AssignRepossessionCard {
            card_id,
            remaining,
            shacks,
            ..
        } => {
            seen |= 1 << card_id;
            for &(_, id) in remaining.iter().chain(shacks) {
                seen |= 1 << id;
            }
        }
        _ => {}
    }
    ((1u128 << s.catalog.len()) - 1) & !seen
}

fn deficit(cards: u128, c: Color, deck: &Deck) -> usize {
    let missing = c.set_size().saturating_sub(cards.count_ones() as usize);
    missing.max((cards & !deck.rainbows == 0) as usize)
}

fn distance(ps: &PlayerState, deck: &Deck) -> usize {
    let mut gaps = Color::ALL.map(|c| deficit(mask(&ps.sets[c.idx()]), c, deck));
    gaps.sort_unstable();
    gaps[..3].iter().sum()
}

#[derive(Clone, Copy, Default)]
struct Gap {
    need: u32,
    matches: u128,
    // At least one of these cards must be used. A rainbow cannot anchor a set.
    anchors: u128,
}

/// Can we fill `count` different gaps together? Each color has at most nine
/// compatible cards in either deck. Enumerate only subsets of those cards.
fn can_fill(gaps: &[Gap], count: usize, used: u128, hand: u128, plays: u32) -> bool {
    if count == 0 {
        return true;
    }
    for (i, gap) in gaps.iter().enumerate().take(gaps.len().saturating_sub(count - 1)) {
        let available = gap.matches & !used;
        if available.count_ones() < gap.need || available & gap.anchors == 0 {
            continue;
        }
        let mut pick = available;
        while pick != 0 {
            if pick.count_ones() == gap.need && pick & gap.anchors != 0 {
                let cost = (pick & hand).count_ones();
                if cost <= plays && can_fill(&gaps[i + 1..], count - 1, used | pick, hand, plays - cost) {
                    return true;
                }
            }
            pick = (pick - 1) & available;
        }
    }
    false
}

/// With free flips, return table wilds to the pool and rebuild even the sets
/// they came from. Merely trading one complete color for another is no gain.
fn completions(table: &[u128; NUM_COLORS], hand: u128, free: u128, deck: &Deck, goal: usize) -> usize {
    let mut gaps = [Gap::default(); NUM_COLORS];
    let (mut len, mut full) = (0, 0);
    for c in Color::ALL {
        let fixed = table[c.idx()] & !free;
        let need = deficit(fixed, c, deck) as u32;
        if need == 0 {
            full += 1;
            continue;
        }
        let matches = (hand | free) & deck.colors[c.idx()];
        let anchors = if fixed & !deck.rainbows == 0 {
            matches & !deck.rainbows
        } else {
            matches
        };
        if matches.count_ones() >= need && anchors != 0 {
            gaps[len] = Gap { need, matches, anchors };
            len += 1;
        }
    }
    (1..=goal.saturating_sub(full).min(len))
        .rev()
        .find(|&n| can_fill(&gaps[..len], n, 0, hand, 3))
        .unwrap_or(0)
        + full
}

/// Two Shacks can block an otherwise valid rearrangement. In that case
/// check the engine's legal moves on just the public table and my properties.
fn shack_burst(s: &GameState, me: usize, goal: usize) -> bool {
    use crate::state::Action;
    use std::collections::HashMap;

    const MAX_NODES: usize = 256;

    fn reaches(s: &GameState, goal: usize, hand: &[u16], visited: &mut HashMap<u64, u8>, budget: &mut usize) -> bool {
        *budget -= 1;
        let me = s.active_player;
        if s.players[me].complete_sets_count(&s.catalog) as usize >= goal {
            return true;
        }
        // A layout also determines which hand properties have been laid.
        let key = s.layout_key(me);
        if visited.get(&key).is_some_and(|&left| left >= s.flips_left) {
            return false;
        }
        visited.insert(key, s.flips_left);
        for a in s.legal_actions() {
            if *budget == 0 {
                return false;
            }
            if !matches!(a, Action::FlipWild { .. } | Action::PlayProperty { .. }) || s.retraces(a) {
                continue;
            }
            let mut next = s.clone();
            next.step(a);
            // Offer each kind once per decision, including its next copy after a lay.
            if let Action::PlayProperty { hand_idx, .. } = a {
                let id = s.players[me].hand[hand_idx as usize];
                let kind = s.catalog[id as usize].kind;
                if let Some(&copy) = hand.iter().find(|&&h| h > id && s.catalog[h as usize].kind == kind) {
                    next.players[me].hand.push(copy);
                }
            }
            if reaches(&next, goal, hand, visited, budget) {
                return true;
            }
        }
        false
    }

    let mut view = public_table(s, me);
    view.active_player = me;
    view.decision = PendingDecision::MainTurn;
    view.plays_left = 3;
    view.flips_left = MAX_FLIPS_PER_TURN;
    let mut hand: Vec<_> = s.players[me]
        .hand
        .iter()
        .copied()
        .filter(|&id| s.catalog[id as usize].kind.is_property_like())
        .collect();
    hand.sort_unstable();
    view.players[me].hand.clone_from(&hand);
    view.players[me].hand.dedup_by_key(|id| s.catalog[*id as usize].kind);
    let mut budget = MAX_NODES;
    reaches(&view, goal, &hand, &mut HashMap::new(), &mut budget)
}

fn max_rent(s: &GameState, me: usize) -> u8 {
    let ps = &s.players[me];
    let (plays, due) = if me == s.active_player {
        (s.plays_left, s.debts_due)
    } else {
        (3, 0)
    };
    if plays <= due || ps.hand.len() <= due as usize {
        return 0;
    }
    let kinds = || ps.hand.iter().map(|&id| s.catalog[id as usize].kind);
    let doubles = kinds().filter(|&k| k == CardKind::DoubleTheRent).count();
    let mult = 1 << doubles.min((plays - due - 1) as usize).min(2);
    let rent = |c| ps.rent_for_color(c, s.ruleset, &s.catalog);
    let best = || Color::ALL.into_iter().map(rent).max().unwrap_or(0);
    kinds()
        .map(|kind| match kind {
            CardKind::DualRent(a, b) => rent(a).max(rent(b)) * mult,
            CardKind::DualDoubleRent(a, b) => rent(a).max(rent(b)) * 2,
            CardKind::WildRent => best() * mult,
            CardKind::WildDoubleRent => best() * 2,
            _ => 0,
        })
        .max()
        .unwrap_or(0)
}

/// Inclusion-exclusion with sampling without replacement. Publicly revealed
/// cards already in the rival's hand are certain and occupy no unknown slots.
fn protected_steal(s: &GameState, leader: usize, unseen: u128, deck: &Deck) -> f32 {
    let known = mask(&s.public_memory.known_hand[leader]);
    let n = unseen.count_ones() as usize;
    let slots = s.players[leader]
        .hand
        .len()
        .saturating_sub(known.count_ones() as usize)
        .min(n);
    let miss = |targets: u128| -> f64 {
        let other = n - (unseen & targets).count_ones() as usize;
        (0..slots)
            .map(|i| other.saturating_sub(i) as f64 / (n - i) as f64)
            .product()
    };
    let both = match (known & deck.steals != 0, known & deck.jsn != 0) {
        (true, true) => 1.0,
        (true, false) => 1.0 - miss(deck.jsn),
        (false, true) => 1.0 - miss(deck.steals),
        (false, false) if slots < 2 || unseen & deck.steals == 0 || unseen & deck.jsn == 0 => 0.0,
        (false, false) => 1.0 - miss(deck.steals) - miss(deck.jsn) + miss(deck.steals | deck.jsn),
    };
    both.clamp(0.0, 1.0) as f32
}

/// Encode only `me`'s hand, public cards and history, and public pile and hand sizes.
pub fn encode_obs_v3(s: &GameState, me: usize, out: &mut [f32; OBS_DIM_V3]) {
    let (prefix, extra) = out.split_at_mut(OBS_DIM);
    encode_obs_v2(s, me, prefix.try_into().unwrap());
    extra.fill(0.0);

    let mine = &s.players[me];
    let deck = Deck::new(s);
    let unseen = unseen_cards(s, me);
    let hand = mask(&mine.hand);
    let table = Color::ALL.map(|c| mask(&mine.sets[c.idx()]));
    for c in Color::ALL {
        let i = c.idx();
        let size = c.set_size() as f32;
        let outs = (deck.colors[i] & unseen).count_ones();
        let before = deficit(table[i], c, &deck);
        let after = deficit(table[i] | (deck.colors[i] & hand), c, &deck);
        out[256 + i] = (outs as f32 / (size + 3.0)).min(2.0);
        out[266 + i] = (before - after) as f32 / size;
    }

    // Hand potential uses a full three-play turn. Rent uses the plays left now.
    let full = mine.complete_sets_count(&s.catalog) as usize;
    let from_hand = completions(&table, hand, 0, &deck, full + 3) - full;
    let free = table.iter().fold(0, |all, &group| all | group) & deck.wilds;
    let burst = from_hand > 0
        || (free != 0
            && completions(&table, hand, free, &deck, full + 1) > full
            && (s.ruleset != Ruleset::NoMercy
                || mine.buildings.iter().map(|b| b.len()).sum::<usize>() < 2
                || shack_burst(s, me, full + 1)));
    out[276] = burst as u8 as f32;
    out[277] = from_hand as f32 / 3.0;
    out[278] = (max_rent(s, me) as f32 / 16.0).min(2.0);

    let rivals = || (1..s.num_players).map(|offset| (me + offset) % s.num_players);
    let leader = rivals()
        .max_by(|&a, &b| standing(s, a).total_cmp(&standing(s, b)))
        .unwrap();
    let bills = |p: usize| s.players[p].bank.iter().map(|&id| s.catalog[id as usize].bank_value);
    let smallest = |p| bills(p).min().unwrap_or(0) as f32 / 10.0;
    out[279] = (bills(me).filter(|&v| (1..=2).contains(&v)).count() as f32 / 6.0).min(2.0);
    out[280] = smallest(me);
    out[281] = smallest(leader);
    out[282] = bills(me).any(|v| v >= 5) as u8 as f32;

    let memory = &s.public_memory;
    for slot in 0..s.num_players - 1 {
        let seat = (me + slot + 1) % s.num_players;
        let base = 283 + slot * 4;
        let known_jsn = mask(&memory.known_hand[seat]) & deck.jsn != 0;
        let draws = if known_jsn {
            None
        } else {
            memory.draws_since_no_jsn[seat]
        };
        let decay = draws.map_or(0.0, |n| (-0.35 * n as f32).exp());
        out[base] = draws.is_some() as u8 as f32;
        out[base + 1] = (!known_jsn && memory.hard_no_jsn[seat]) as u8 as f32;
        out[base + 2] = decay;
        out[base + 3] = s.players[seat].hand.len() as f32 / 7.0 * (1.0 - decay);
    }

    let my_gap = distance(mine, &deck) as f32;
    let their_gap = rivals().map(|o| distance(&s.players[o], &deck)).min().unwrap() as f32;
    out[299] = (my_gap / 6.0).min(2.0);
    out[300] = (their_gap / 6.0).min(2.0);
    out[301] = ((their_gap - my_gap) / 6.0).clamp(-1.0, 1.0);
    out[302] = (s.draw_pile.len() as f32 / (20.0 * s.num_players as f32)).min(2.0);
    out[303] = protected_steal(s, leader, unseen, &deck);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cards::{CardKind::*, Color::*, Ruleset::*};
    use crate::puzzles::Board;
    use crate::rng::Rng;
    use crate::state::Action;

    fn obs(s: &GameState, me: usize) -> [f32; 304] {
        let mut out = [f32::NAN; 304];
        encode_obs_v3(s, me, &mut out);
        out
    }

    fn games(per_format: u64, mut check: impl FnMut(&GameState, usize)) {
        for rules in [Classic, NoMercy] {
            for players in 2..=4 {
                for seed in 1..=per_format {
                    let mut s = GameState::new(rules, players, seed);
                    let mut rng = Rng::from_seed(seed + 100);
                    while !s.is_terminal() {
                        check(&s, s.decision_player());
                        let actions = s.legal_actions();
                        s.step(actions[rng.gen_range(actions.len())]);
                    }
                }
            }
        }
    }

    #[test]
    fn v3_prefix_matches_v2_bit_for_bit() {
        games(3, |s, me| {
            let mut old = [0.0; 256];
            encode_obs_v2(s, me, &mut old);
            assert_eq!(obs(s, me).map(f32::to_bits)[..256], old.map(f32::to_bits));
        });
    }

    #[test]
    fn v3_zero_hidden_hand_leak() {
        let mut rng = Rng::from_seed(8765);
        games(3, |s, me| {
            let expected = obs(s, me).map(f32::to_bits);
            // Pool and redistribute every unknown card, preserving public hand sizes.
            let mut other = s.determinize(me, &mut rng);
            assert_eq!(obs(&other, me).map(f32::to_bits), expected);
            // Even looking up an unknown card by ID must fail this test.
            other.draw_pile.fill(u16::MAX);
            for (p, ps) in other.players.iter_mut().enumerate() {
                if p != me {
                    ps.hand.fill(u16::MAX);
                }
            }
            assert_eq!(obs(&other, me).map(f32::to_bits), expected);
        });
    }

    #[test]
    fn v3_all_slots_finite_and_bounded() {
        games(50, |s, me| {
            let values = obs(s, me);
            for (i, x) in values.into_iter().enumerate() {
                let range = match i {
                    0..256 | 286 | 290 | 294 | 298 => 0.0..=8.0,
                    256..266 | 278..=281 | 302 => 0.0..=2.0,
                    301 => -1.0..=1.0,
                    _ => 0.0..=1.0,
                };
                assert!(x.is_finite() && range.contains(&x), "slot {i} = {x}");
            }
            assert!(values[283 + 4 * (s.num_players - 1)..299].iter().all(|&x| x == 0.0));
        });
    }

    #[test]
    fn unseen_outs_follow_both_sides_of_a_wild_and_every_public_zone() {
        let mut s = Board::new(NoMercy, 2)
            .hand(
                1,
                &[Property(Brown), DualWild(LightBlue, Brown), RainbowWild, Property(Red)],
            )
            .turn(12, 3)
            .done();
        s.active_player = 1;
        let outs = |s: &GameState| {
            let v = obs(s, 0);
            [v[256], v[257], v[260]]
        };
        assert_eq!(outs(&s), [1.0, 7.0 / 6.0, 7.0 / 6.0]);
        s.step(Action::PlayProperty {
            hand_idx: 0,
            color: Brown,
        });
        assert_eq!(outs(&s), [4.0 / 5.0, 7.0 / 6.0, 7.0 / 6.0]);
        s.step(Action::PlayProperty {
            hand_idx: 0,
            color: LightBlue,
        });
        assert_eq!(outs(&s), [3.0 / 5.0, 1.0, 7.0 / 6.0]);
        s.discard_pile.push(s.players[1].hand.remove(0));
        assert_eq!(outs(&s), [2.0 / 5.0, 5.0 / 6.0, 1.0]);
        let id = s.players[1].hand[0];
        s.public_memory.reveal_in_hand(1, id);
        assert_eq!(outs(&s)[2], 5.0 / 6.0);
        s.step(Action::EndTurn);
        s.verify_invariants().unwrap();
    }

    #[test]
    fn in_flight_debt_gift_is_already_public() {
        let mut s = Board::new(NoMercy, 2).owing(1).hand(0, &[RainbowWild]).done();
        let before = obs(&s, 0);
        s.step(Action::SettleDebt {
            hand_idx: 0,
            debt_idx: 0,
        });
        assert_eq!(obs(&s, 1)[256..266], before[256..266]);
    }

    #[test]
    fn matching_dual_wild_and_rent_use_their_actual_colors() {
        let position = |wild, rent| {
            let s = Board::new(Classic, 2)
                .props(0, DarkBlue, 1)
                .hand(0, &[wild, rent])
                .done();
            obs(&s, 0)
        };
        let hit = position(DualWild(Green, DarkBlue), DualRent(Green, DarkBlue));
        let miss = position(DualWild(Pink, Orange), DualRent(Red, Yellow));
        assert_eq!(hit[266 + Green.idx()], 1.0 / 3.0);
        assert_eq!(hit[266 + DarkBlue.idx()], 0.5);
        assert_eq!(miss[266 + DarkBlue.idx()], 0.0);
        assert_eq!(hit[276..279], [1.0, 1.0 / 3.0, 3.0 / 16.0]);
        assert_eq!(miss[276..279], [0.0; 3]);
    }

    #[test]
    fn three_plays_cannot_reuse_a_wild_or_complete_a_rainbow_only_set() {
        let board = || {
            Board::new(Classic, 2)
                .props(0, Pink, 2)
                .props(0, Orange, 2)
                .props(0, Brown, 1)
                .turn(12, 3)
        };
        let one = board().hand(0, &[DualWild(Pink, Orange)]).done();
        assert_eq!(obs(&one, 0)[277], 1.0 / 3.0);
        let three = board()
            .hand(0, &[DualWild(Pink, Orange), RainbowWild, Property(Pink)])
            .done();
        assert_eq!(obs(&three, 0)[277], 1.0);
        let four = Board::new(Classic, 2).hand(0, &[Property(Railroad); 4]).done();
        assert_eq!(obs(&four, 0)[276..278], [0.0; 2]);
        let rainbows = Board::new(Classic, 2).hand(0, &[RainbowWild; 2]).done();
        assert_eq!(obs(&rainbows, 0)[276..278], [0.0; 2]);
    }

    #[test]
    fn rainbow_only_coverage_still_needs_a_colored_card() {
        let empty = Board::new(Classic, 2).hand(0, &[RainbowWild; 2]).done();
        assert_eq!(obs(&empty, 0)[266 + Brown.idx()], 0.5);
        let waiting = Board::new(Classic, 2)
            .group(0, Brown, &[RainbowWild])
            .hand(0, &[RainbowWild])
            .done();
        assert_eq!(obs(&waiting, 0)[266 + Brown.idx()], 0.0);
    }

    #[test]
    fn burst_counts_only_net_gains_from_legal_flips() {
        let board = || {
            Board::new(NoMercy, 2)
                .props(0, Brown, 1)
                .group(0, LightBlue, &[DualWild(LightBlue, Brown)])
        };
        assert_eq!(obs(&board().done(), 0)[276..278], [1.0, 0.0]);
        let trade = board().props(0, LightBlue, 2).done();
        assert_eq!(obs(&trade, 0)[276], 0.0);
        let blocked = board().shack(0, Brown).shack(0, LightBlue).done();
        assert_eq!(obs(&blocked, 0)[276], 0.0);
        let unblocked = board()
            .shack(0, Brown)
            .shack(0, LightBlue)
            .hand(0, &[Property(LightBlue)])
            .done();
        assert_eq!(obs(&unblocked, 0)[276..278], [1.0, 0.0]);
        let copies = Board::new(NoMercy, 2)
            .group(0, Yellow, &[DualWild(Red, Yellow)])
            .shack(0, Yellow)
            .props(0, Brown, 1)
            .shack(0, Brown)
            .hand(0, &[Property(Red); 2])
            .done();
        assert_eq!(obs(&copies, 0)[276..278], [1.0, 0.0]);
    }

    #[test]
    fn off_turn_rent_uses_my_next_turn_even_after_the_attackers_last_play() {
        let mut s = Board::new(Classic, 2)
            .hand(0, &[DebtCollector])
            .hand(1, &[WildRent, DoubleTheRent])
            .props(1, DarkBlue, 2)
            .turn(12, 1)
            .done();
        s.step(Action::PlayDebtCollector { hand_idx: 0, target: 1 });
        assert_eq!(s.plays_left, 0);
        assert_eq!(s.decision_player(), 1);
        assert_eq!(obs(&s, 1)[278], 1.0);
    }

    #[test]
    fn rent_matches_legal_plays_with_classic_and_builtin_doubles() {
        for (rules, hand) in [
            (Classic, vec![WildRent, DoubleTheRent, DoubleTheRent]),
            (Classic, vec![DualRent(Green, DarkBlue), DoubleTheRent]),
            (NoMercy, vec![DualDoubleRent(Green, DarkBlue)]),
            (NoMercy, vec![WildDoubleRent]),
            (NoMercy, vec![DualDoubleRent(Red, Yellow), WildRent]),
        ] {
            for plays in 0..=3 {
                let board = Board::new(rules, 2)
                    .props(0, DarkBlue, 2)
                    .hand(0, &hand)
                    .turn(12, plays);
                let s = if rules == NoMercy {
                    board.shack(0, DarkBlue)
                } else {
                    board
                }
                .done();
                let best = s
                    .legal_actions()
                    .into_iter()
                    .filter_map(|a| match a {
                        Action::PlayRent {
                            color, double_count, ..
                        } => Some(s.players[0].rent_for_color(color, rules, &s.catalog) << double_count),
                        _ => None,
                    })
                    .max()
                    .unwrap_or(0);
                assert_eq!(obs(&s, 0)[278], best as f32 / 16.0);
            }
        }
    }

    #[test]
    fn equal_banks_have_different_denominations_and_leader_is_public() {
        let bank = |cards: &[CardKind]| {
            let s = Board::new(Classic, 3)
                .bank(0, cards)
                .bank(1, &[Money(10)])
                .props(2, Brown, 2)
                .bank(2, &[PassGo])
                .done();
            obs(&s, 0)
        };
        assert_eq!(bank(&[Money(5)])[279..283], [0.0, 0.5, 0.1, 1.0]);
        let small = bank(&[Money(1), Money(1), Money(1), Money(2)]);
        assert_eq!(small[279..283], [4.0 / 6.0, 0.1, 0.1, 0.0]);
        assert_eq!(bank(&[PassGo])[279], 1.0 / 6.0);
        assert_eq!(bank(&[])[279..283], [0.0, 0.0, 0.1, 0.0]);
    }

    #[test]
    fn tied_leaders_keep_the_same_relative_seat_after_rotation() {
        let mut s = Board::new(Classic, 3)
            .bank(1, &[Money(1), Money(1)])
            .bank(2, &[Money(2)])
            .done();
        let before = obs(&s, 0);
        s.players.rotate_right(1);
        s.active_player = 1;
        assert_eq!(obs(&s, 1)[281], before[281]);
    }

    #[test]
    fn jsn_evidence_is_relative_and_decays_with_draws() {
        let mut s = Board::new(NoMercy, 3)
            .hand(0, &[DealBreaker])
            .props(1, Brown, 2)
            .hand(1, &[JustSayNo])
            .done();
        // From seat 2, seat 1 is the second opponent.
        assert_eq!(obs(&s, 2)[287..291], [0.0, 0.0, 0.0, 1.0 / 7.0]);
        s.step(Action::PlayDealBreaker {
            hand_idx: 0,
            target: 1,
            color: Brown,
        });
        s.step(Action::AcceptEffect);
        assert_eq!(obs(&s, 2)[287..291], [1.0, 0.0, 1.0, 0.0]);
        s.draw_cards(1, 2);
        let decay = (-0.7f32).exp();
        assert_eq!(obs(&s, 2)[287..291], [1.0, 0.0, decay, 3.0 / 7.0 * (1.0 - decay)]);
        s.public_memory.record_no_jsn(0, true);
        assert_eq!(obs(&s, 2)[283..287], [1.0, 1.0, 1.0, 0.0]);
        assert_eq!(obs(&s, 2)[291..299], [0.0; 8]);
    }

    #[test]
    fn publicly_known_jsn_overrides_earlier_negative_evidence() {
        let mut s = Board::new(NoMercy, 2).hand(1, &[JustSayNo]).done();
        s.public_memory.record_no_jsn(1, true);
        s.public_memory.reveal_in_hand(1, s.players[1].hand[0]);
        assert_eq!(obs(&s, 0)[283..287], [0.0, 0.0, 0.0, 1.0 / 7.0]);
    }

    #[test]
    fn race_uses_three_distinct_colors_and_nearest_opponent() {
        let s = Board::new(Classic, 3)
            .props(0, Red, 3)
            .props(0, Brown, 1)
            .props(1, DarkBlue, 2)
            .props(1, Utility, 2)
            .props(1, Yellow, 2)
            .done();
        let v = obs(&s, 0);
        assert_eq!(v[299..302], [3.0 / 6.0, 1.0 / 6.0, -2.0 / 6.0]);
        assert_eq!(v[302], s.draw_pile.len() as f32 / 60.0);
        assert_eq!(obs(&s, 1)[301], 2.0 / 6.0);
    }

    #[test]
    fn one_unknown_card_cannot_be_both_a_steal_and_a_shield() {
        let s = Board::new(Classic, 2)
            .hand(0, &[Money(1); 6])
            .bank(0, &[Money(2); 2])
            .hidden(1, 1)
            .done();
        assert_eq!(obs(&s, 0)[303], 0.0);
    }

    #[test]
    fn protected_steal_is_a_joint_draw_without_replacement() {
        for (rules, steal, bombs, shields) in [(Classic, DealBreaker, 2, 3), (NoMercy, SuperSlyDeal, 11, 5)] {
            let mut s = Board::new(rules, 3).hand(2, &[steal, JustSayNo]).done();
            let n = s.catalog.len() as f32;
            let expected = (2 * bombs * shields) as f32 / (n * (n - 1.0));
            assert_eq!(obs(&s, 0)[303], expected);
            let hand = s.players[2].hand.clone();
            s.public_memory.reveal_in_hand(2, hand[0]);
            assert_eq!(obs(&s, 0)[303], shields as f32 / (n - 1.0));
            s.public_memory.reveal_in_hand(2, hand[1]);
            assert_eq!(obs(&s, 0)[303], 1.0);
            assert_eq!(obs(&s, 2)[303], 0.0);
        }
    }
}
