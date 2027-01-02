//! Bots must be legal, repeatable, and blind to hidden tiles.

use cozy_mahjong::bots::{self, choose};
use cozy_mahjong::coach;
use cozy_mahjong::features::observe;
use cozy_mahjong::puzzles;
use cozy_mahjong::rng::Rng;
use cozy_mahjong::rollout::{self, imagine};
use cozy_mahjong::score::*;
use cozy_mahjong::state::*;
use cozy_mahjong::tiles::{EAST, SUIT_EN};

fn rules() -> [Rules; 4] {
    [
        Rules::CLASSIC,
        Rules::CASUAL,
        Rules { flowers: false, seven_pairs: true, min_faan: 1, ..Rules::CLASSIC },
        Rules { flowers: false, multi_win: false, ..Rules::CASUAL },
    ]
}

/// Everything about the table that `seat` is allowed to know.
fn view(h: &Hand, seat: usize) -> String {
    let melds: Vec<String> = (0..4)
        .map(|s| {
            let hide = |m: &Meld| s != seat && m.kind == MeldKind::ConcealedKong;
            h.melds(s).iter().map(|m| if hide(m) { "hidden".into() } else { format!("{m:?}") }).collect()
        })
        .collect();
    format!(
        "{:?} {:?} {:?} {:?} {:?} {:?} {} {:?} {:?} {:?}",
        h.hands[seat],
        melds,
        h.discards(),
        h.flowers,
        h.phase,
        h.offer,
        h.wall_left(),
        h.chips,
        h.to_move(),
        h.legal().to_vec()
    )
}

#[test]
fn sampled_worlds_agree_with_what_the_player_sees() {
    for (i, rules) in rules().into_iter().enumerate() {
        for seed in 0..25 {
            let mut rng = Rng::from_seed(seed);
            let mut h = Hand::deal(rules, 0, 1, &mut rng, &mut ());
            while !h.is_over() {
                let seat = h.to_move();
                let world = imagine(&h, seat, &mut rng);
                assert_eq!(view(&world, seat), view(&h, seat), "rules {i} seed {seed}");
                assert_eq!(world.census(), h.census());
                assert_eq!(world.unseen(seat), h.unseen(seat));
                let style = bots::style((seed % 4) as usize);
                h.apply(choose(&h, &style, &mut rng), &mut ());
            }
        }
    }
}

#[test]
fn no_bot_reacts_to_hidden_tiles() {
    for rules in rules() {
        for seed in 100..120 {
            let mut rng = Rng::from_seed(seed);
            let mut h = Hand::deal(rules, 0, 0, &mut rng, &mut ());
            let mut step = 0;
            while !h.is_over() {
                let seat = h.to_move();
                let world = imagine(&h, seat, &mut rng);
                step += 1;
                for style in (0..4).map(bots::style).chain([bots::QUICK]) {
                    let pick = |h: &Hand| choose(h, &style, &mut Rng::from_seed(step));
                    assert_eq!(pick(&h), pick(&world), "{}", view(&h, seat));
                }
                let (seen, other) = (observe(&h), observe(&world));
                assert!(seen.planes == other.planes && seen.globals == other.globals, "features\n{}", view(&h, seat));
                if step % 16 == 0 {
                    let pick = |h: &Hand| bots::choose_by_search(h, 2, 3, &mut Rng::from_seed(step));
                    assert_eq!(pick(&h), pick(&world), "search\n{}", view(&h, seat));
                }
                h.apply(choose(&h, &bots::style(3), &mut rng), &mut ());
            }
        }
    }
}

#[test]
fn search_overrules_the_planner_only_when_playouts_did_better() {
    for (i, rules) in rules().iter().cycle().take(12).enumerate() {
        let mut rng = Rng::from_seed(70 + i as u64);
        let mut h = Hand::deal(*rules, 0, 0, &mut rng, &mut ());
        while !h.is_over() {
            let legal = h.legal();
            if legal.len() > 4 && rng.gen_range(6) == 0 {
                let best = &rollout::search(&h, &legal, 4, &mut rng)[0];
                assert!(best.planned == 0.0 || best.mean_gain() > 0.0, "{best:?}");
            }
            h.apply(choose(&h, &bots::style(3), &mut rng), &mut ());
        }
    }
}

#[test]
fn bots_only_play_legal_actions() {
    for rules in rules() {
        for tier in 0..5 {
            for seed in 0..40 {
                let mut rng = Rng::from_seed(seed);
                let mut h = Hand::deal(rules, 0, 0, &mut rng, &mut ());
                while !h.is_over() {
                    let action = choose(&h, &bots::style(tier), &mut rng);
                    assert!(h.legal().contains(&action), "tier {tier} seed {seed} played {action}");
                    h.apply(action, &mut ());
                }
            }
        }
    }
}

#[test]
fn puzzles_are_legal_positions() {
    for p in puzzles::ALL {
        let h = p.position();
        assert_eq!(h.to_move(), 0, "{}", p.id);
        assert!(h.census().iter().take(34).all(|&n| n == 4), "{}", p.id);
        let legal = h.legal();
        assert!(p.answers.iter().all(|a| legal.contains(a)) && legal.len() > p.answers.len(), "{}", p.id);
    }
}

/// In random play, the tiles the coach calls helpful belong to the goal it names.
#[test]
fn helpful_tiles_fit_the_goal_the_coach_names() {
    let mut rng = Rng::from_seed(77);
    let (mut seen, mut back) = (0, 0);
    while seen < 60 {
        let mut h = Hand::deal(Rules::CLASSIC, 0, 0, &mut rng, &mut ());
        for _ in 0..30 {
            if h.is_over() {
                break;
            }
            let advice = coach::advise(&h, 1, 1);
            let best = &advice.moves[0];
            let suit = (0..3).find(|&s| advice.plan.en.contains(&format!("One Suit in {}", SUIT_EN[s])));
            assert!(!advice.plan.en.contains("Orphans") || best.after.is_none_or(|d| d <= 5), "a dream at {:?}", best.after);
            if let (Some(suit), Some(2..)) = (suit, best.after) {
                seen += 1;
                assert!(best.improves.iter().all(|&(t, _)| t >= EAST || t as usize / 9 == suit), "{} {:?}", advice.plan.en, best.improves);
                assert_eq!(advice.distance, best.before);
                if best.after > best.before {
                    back += 1;
                    assert!(best.why.contains("gives up a step"), "{}", best.why);
                }
            }
            let action = best.action;
            h.apply(action, &mut ());
        }
    }
    println!("{back} of {seen} step back");
    assert!(back * 10 <= seen, "{back} of {seen} recommended moves step back");
}
