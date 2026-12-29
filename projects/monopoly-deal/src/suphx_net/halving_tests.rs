use super::tests::fish;
use super::*;
use crate::cards::{
    CardKind::{DualWild, Money},
    Color::*,
};
use crate::puzzles::Board;

fn halving(rules: Ruleset, players: usize) -> DealFishBot {
    let mut bot = fish(rules, players);
    bot.up.gumbel_halving = true;
    bot
}

#[test]
fn halving_matches_the_same_worlds_played_without_cuts() {
    let bot = halving(Ruleset::Classic, 2);
    let net = bot.net.as_deref();
    let board = || {
        Board::new(Ruleset::Classic, 2)
            .hand(0, &[Money(1), Money(2), Money(3), Money(4), Money(5), Money(10)])
            .hidden(1, 5)
    };
    let tight = board().props(0, Brown, 2).props(0, Utility, 2).props(1, LightBlue, 3).props(1, DarkBlue, 2).done();
    for s in [board().done(), tight] {
        let legal = s.legal_actions();
        let mut apex = bot.apex.rate_moves(&s, &legal, &[]);
        let policy: Vec<_> = (0..legal.len()).map(|i| i as f64 / 21.0).collect();
        for count in 1..=6 {
            // The planner prefers the first four, the policy the last three.
            apex.deep.iter_mut().enumerate().for_each(|(i, d)| *d = i < count);
            let mut scores: Vec<_> = (0..legal.len()).map(|i| -0.01 * i as f64).collect();
            let (best, study) = bot.search(&s, &legal, &apex, 0, &mut scores, Some(&policy), true);
            assert!(scores.iter().all(|x| x.is_finite()));
            if count == 1 {
                assert!(best == 0 && study.is_none());
                continue;
            }
            let study = study.unwrap();
            let mut expected: Vec<_> = (0..count.min(4)).collect();
            expected.extend((4..count).rev());
            assert_eq!(study.picks, expected);

            // Replay every move in all 24 worlds, then independently rank the
            // prefixes with the Gen 2 prior at logit zero (slope 0.25).
            let all: Vec<_> = (0..count).collect();
            let mut games = bot.apex.playouts(&s, &legal, &expected, 24);
            let early = games.advance(net, &all, 0..24);
            let values: Vec<Vec<_>> = early.iter().map(|row| row.iter().map(|v| v[0] as f64).collect()).collect();
            let penalty = |k: usize| 0.38 * 0.25 * (0.01 * expected[k] as f64);
            let mut live = all[1..].to_vec();
            let mut shared = vec![4; count];
            shared[0] = 24;
            for (n, keep, next) in [(4, 2, 12), (12, 1, 24)] {
                let rank = |k: usize| values[k][..n].iter().sum::<f64>() / n as f64 - penalty(k);
                live.sort_by(|&a, &b| rank(b).total_cmp(&rank(a)));
                live.truncate(keep);
                for &k in &live {
                    shared[k] = next;
                }
            }
            assert_eq!(study.shared, shared);
            let rival = live[0];
            let close = paired(&values[rival], &values[0]).0.abs() < 0.04;
            let mut final_values = values.clone();
            if close || DealFishBot::tight_race(&s, 0) {
                let late = games.advance(net, &all, 0..24);
                for k in [0, rival] {
                    for (x, p) in final_values[k].iter_mut().zip(&late[k]) {
                        *x = 0.55 * *x + 0.45 * p[0] as f64;
                    }
                }
            }
            for (k, &n) in shared.iter().enumerate() {
                let reference = if n == 24 { &final_values } else { &values };
                assert_eq!(study.values[k], reference[k][..n]);
                let gain = paired(&reference[k][..n], &reference[0][..n]);
                assert_eq!(study.gains[k], gain);
                assert!(gain.0.is_finite() && gain.1.is_finite() && gain.1 >= 0.0);
            }
            assert_eq!(best, if study.gains[rival].0 > penalty(rival) { expected[rival] } else { 0 });
        }
    }
}

#[test]
fn hidden_hands_never_change_halving_in_any_format() {
    let bits = |xs: &[f64]| xs.iter().map(|x| x.to_bits()).collect::<Vec<_>>();
    for rules in [Ruleset::Classic, Ruleset::NoMercy] {
        for players in 2..=4 {
            let bot = halving(rules, players);
            for seed in [3, 29, 97] {
                let s = GameState::new(rules, players, seed);
                let other = s.determinize(s.decision_player(), &mut Rng::from_seed(seed + 1));
                assert_ne!(s.players[1].hand, other.players[1].hand);
                let legal = s.legal_actions();
                let a = bot.rate(&s, &legal, &[]);
                let b = bot.rate(&other, &legal, &[]);
                assert_eq!((a.best, a.win_prob.to_bits()), (b.best, b.win_prob.to_bits()));
                assert_eq!(bits(&a.scores), bits(&b.scores));
                assert_eq!(bits(&a.move_wp), bits(&b.move_wp));
                let (a, b) = (a.study.unwrap(), b.study.unwrap());
                assert_eq!((&a.picks, &a.shared, &a.gains, &a.values), (&b.picks, &b.shared, &b.gains, &b.values));
            }
        }
    }
}

#[test]
fn policy_expansion_respects_twins_end_turn_and_wild_guards() {
    let bot = halving(Ruleset::Classic, 2);
    let s = Board::new(Ruleset::Classic, 2)
        .group(0, Brown, &[DualWild(LightBlue, Brown)])
        .hand(0, &[Money(1), Money(1), Money(2), Money(3), Money(4), Money(5), Money(10)])
        .hidden(1, 5)
        .done();
    let legal = s.legal_actions();
    let (apex, eval) = bot.rate_apart(&s, &legal, &[Action::EndTurn]);
    assert_eq!(legal[0], Action::EndTurn);
    assert!(is_flip(legal[1]));
    assert_eq!(eval.unwrap().action_probs[1], 0.0);
    assert_eq!(apex.twin[3], 2);
    let mut scores: Vec<_> = (0..legal.len()).map(|i| -0.01 * i as f64).collect();
    let policy = pooled_policy(&apex.twin, &[0.0, 0.0, 0.18, 0.18, 0.0, 0.0, 0.23, 0.21, 0.20]);
    let (_, study) = bot.search(&s, &legal, &apex, 0, &mut scores, Some(&policy), true);
    assert_eq!(study.unwrap().picks, [0, 2, 4, 5, 6, 7]);
    scores[1] = 5.0;
    assert!(bot.search(&s, &legal, &apex, 1, &mut scores, Some(&policy), false).1.is_none());
    let (_, study) = bot.search(&s, &legal, &apex, 1, &mut scores, Some(&policy), true);
    let picks = study.unwrap().picks;
    assert_eq!(picks[0], 1);
    assert!(picks[1..].iter().all(|&i| !is_flip(legal[i])));

    let rating = bot.rate(&s, &legal, &[]);
    let report = crate::coach::CoachReport::new(&s, &legal, &rating, &["A".into(), "B".into()]);
    assert_eq!(report.top_moves[0].action_idx, rating.best);
    assert_eq!(report.win_prob, rating.win_prob);
}
