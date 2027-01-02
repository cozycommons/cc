//! Random play must conserve tiles and chips, and the special claims must follow RULES_SPEC.md sections 3 and 4.

use cozy_mahjong::game::Match;
use cozy_mahjong::rng::Rng;
use cozy_mahjong::score::*;
use cozy_mahjong::state::*;
use cozy_mahjong::tiles::*;

fn all_rules() -> Vec<Rules> {
    let mut out = Vec::new();
    for base in [Rules::CLASSIC, Rules::CASUAL] {
        for flowers in [true, false] {
            for min_faan in [0, 1, 3] {
                for multi_win in [true, false] {
                    out.push(Rules { flowers, min_faan, multi_win, seven_pairs: min_faan == 1, ..base });
                }
            }
        }
    }
    out
}

fn check(h: &Hand) {
    let census = h.census();
    for (t, &n) in census.iter().enumerate() {
        let want = if t < 34 { 4 } else { u8::from(h.rules.flowers) };
        assert_eq!(n, want, "tile {t} in {h:?}");
    }
    assert_eq!(h.chips.iter().sum::<i32>(), 0);
    if h.is_over() {
        return;
    }
    for s in 0..4 {
        let held = h.hand_len(s) + 3 * h.melds(s).len() as u8;
        let extra = u8::from(h.phase == Phase::Turn && h.turn as usize == s);
        // An added kong waits on the table while it may be robbed.
        let declaring = h.phase == Phase::Rob && h.turn as usize == s;
        assert!(held == 13 + extra || declaring && held >= 13, "seat {s} holds {held}");
    }
}

#[test]
fn random_play_conserves_tiles_and_chips() {
    let mut rng = Rng::from_seed(20270102);
    let (mut wins, mut draws, mut kongs) = (0, 0, 0);
    for rules in all_rules() {
        for seed in 0..60 {
            let mut m = Match::new(rules, seed, 0, &mut ());
            loop {
                while !m.hand.is_over() {
                    check(&m.hand);
                    let legal = m.hand.legal();
                    assert!(!legal.is_empty());
                    let best = legal.iter().copied().find(|a| [SELF_DRAW, WIN, FLOWER_WIN].contains(a));
                    let a = best.unwrap_or(legal[rng.gen_range(legal.len())]);
                    kongs += usize::from((CONCEALED_KONG..SELF_DRAW).contains(&a) || a == KONG);
                    m.hand.apply(a, &mut ());
                }
                check(&m.hand);
                for w in m.hand.wins() {
                    wins += 1;
                    assert!(w.score.raw >= rules.min_faan);
                    assert!(w.score.faan <= rules.max_faan);
                    assert!(w.pays[w.seat as usize] > 0);
                }
                draws += usize::from(m.hand.wins().next().is_none());
                if m.is_over() {
                    break;
                }
                m.next_hand(&mut ());
            }
            assert_eq!(m.scores().iter().sum::<i32>(), 0);
        }
    }
    assert!(wins > 50 && draws > 50 && kongs > 200, "{wins} wins, {draws} draws, {kongs} kongs");
}

#[test]
fn the_same_seed_deals_the_same_match() {
    let a = Match::new(Rules::CLASSIC, 5, 2, &mut ());
    assert_eq!(a, Match::new(Rules::CLASSIC, 5, 2, &mut ()));
    assert_ne!(a.hand.wall, Match::new(Rules::CLASSIC, 6, 2, &mut ()).hand.wall);
}

/// Deals the given hands to seats 0-3 with seat 0 as dealer. `draws` come next from the wall and `back` from its end.
fn stack(rules: Rules, hands: [&str; 4], draws: &str, back: &str) -> Hand {
    let mut left = [4u8; KINDS];
    let mut front = Vec::new();
    for text in hands.into_iter().chain([draws]) {
        front.extend(parse(text));
    }
    let back = parse(back);
    for &t in front.iter().chain(&back) {
        left[t as usize] = left[t as usize].checked_sub(1).expect("at most four copies");
    }
    let mut wall: Vec<u8> = front;
    for t in 0..KINDS {
        wall.extend(std::iter::repeat(t as u8).take(left[t] as usize));
    }
    wall.extend(back.iter().rev());
    wall.resize(144, NONE);
    Hand::from_wall(Rules { flowers: false, ..rules }, 0, 0, wall.try_into().unwrap(), &mut ())
}

fn play(h: &mut Hand, seat: usize, action: u8) {
    assert_eq!(h.to_move(), seat, "{:?}", h.phase);
    assert!(h.legal().contains(&action), "{action} not in {:?}", &h.legal()[..]);
    h.apply(action, &mut ());
}

fn tile(text: &str) -> u8 {
    parse(text)[0]
}

const FREE: Rules = Rules { min_faan: 0, ..Rules::CLASSIC };
const JUNK: &str = "147m 258p 369s ESWN";
const JUNK2: &str = "147m 147p 258s ESWN";

#[test]
fn pong_beats_chow_and_a_win_beats_both() {
    // Seat 1 can chow the 5 Bamboo, seat 2 can pong it, seat 3 wins on it.
    let hands = ["5s 1199m 1199p 1199s R", "46s 258m 258p ESWNG", "55s 147m 369p ESWNB", "123456789m 46s RR"];
    let deal = || stack(FREE, hands, "", "");
    let mut h = deal();
    play(&mut h, 0, tile("5s"));
    play(&mut h, 1, CHOW_MID);
    play(&mut h, 2, PONG);
    play(&mut h, 3, PASS);
    assert_eq!((h.turn, h.melds(2).len(), h.melds(1).len(), h.drawn), (2, 1, 0, NONE));
    assert!(h.legal().iter().all(|&a| a < CONCEALED_KONG), "only discards after a claim");

    let mut h = deal();
    play(&mut h, 0, tile("5s"));
    play(&mut h, 1, CHOW_MID);
    play(&mut h, 2, PONG);
    play(&mut h, 3, WIN);
    assert!(h.is_over());
    assert_eq!(h.wins().map(|w| (w.seat, w.from)).collect::<Vec<_>>(), [(3, 0)]);
}

#[test]
fn only_the_next_player_may_chow() {
    let mut h = stack(FREE, ["5s 1199m 1199p 1199s R", JUNK2, "46s 258m 258p ESWNG", "147m 369p ESWN 37s B"], "", "");
    play(&mut h, 0, tile("5s"));
    assert_eq!((h.phase, h.turn), (Phase::Turn, 1));
}

#[test]
fn several_players_can_win_on_one_discard() {
    let hands = ["5s 1199m 1199p 1199s R", "123456789m 46s RR", JUNK2, "123456789p 46s GG"];
    for (multi_win, winners) in [(true, vec![1, 3]), (false, vec![1])] {
        let mut h = stack(Rules { multi_win, ..FREE }, hands, "", "");
        play(&mut h, 0, tile("5s"));
        play(&mut h, 1, WIN);
        if multi_win {
            play(&mut h, 3, WIN);
        }
        assert_eq!(h.wins().map(|w| w.seat).collect::<Vec<_>>(), winners);
        assert_eq!(h.chips.iter().sum::<i32>(), 0);
    }
}

#[test]
fn an_added_kong_can_be_robbed() {
    // Seat 1 pongs the 5 Bamboo, later draws the fourth, and seat 3 is waiting for it.
    let hands = ["5s 1199m 1199p 1199s R", "55s 258m 258p ESWNG", JUNK, "123456789m 46s RR"];
    for rob in [true, false] {
        let mut h = stack(FREE, hands, "B B B 5s", "W");
        play(&mut h, 0, tile("5s"));
        play(&mut h, 1, PONG);
        play(&mut h, 3, PASS);
        play(&mut h, 1, tile("G"));
        for seat in [2, 3, 0] {
            play(&mut h, seat, tile("B"));
        }
        assert_eq!((h.turn, h.drawn), (1, tile("5s")));
        play(&mut h, 1, ADDED_KONG + tile("5s"));
        assert_eq!((h.phase, h.to_move()), (Phase::Rob, 3));
        play(&mut h, 3, if rob { WIN } else { PASS });
        if rob {
            let w = h.wins().next().unwrap();
            assert_eq!((w.seat, w.from, w.score.has(Item::RobKong)), (3, 1, true));
            assert_eq!(h.melds(1)[0].kind, MeldKind::Pong);
        } else {
            assert_eq!((h.melds(1)[0].kind, h.drawn), (MeldKind::AddedKong, tile("W")));
        }
        check_no_flowers(&h);
    }
}

fn check_no_flowers(h: &Hand) {
    assert!(h.census()[..34].iter().all(|&n| n == 4), "{:?}", h.census());
}

#[test]
fn a_concealed_kong_is_robbed_only_by_thirteen_orphans() {
    let orphans = ["RRRR 258m 258p 258s 3s", "19m 19p 19s ESWNGBB", JUNK, "147m 369p 147s SW 5s 6s"];
    let mut h = stack(FREE, orphans, "", "9s");
    play(&mut h, 0, CONCEALED_KONG + tile("R"));
    play(&mut h, 1, WIN);
    assert!(h.wins().next().unwrap().score.has(Item::ThirteenOrphans));
    check_no_flowers(&h);

    // An ordinary wait on the same tile gets no offer.
    let pair = ["RRRR 258m 258p 258s 3s", "123456789m 111p", JUNK, "147m 369p 147s SW 5s 6s"];
    let mut h = stack(FREE, [pair[0], "123456789m 111p G", pair[2], pair[3]], "", "9s");
    play(&mut h, 0, CONCEALED_KONG + tile("R"));
    assert_eq!((h.phase, h.turn, h.drawn), (Phase::Turn, 0, tile("9s")));
}

#[test]
fn a_kong_replacement_win_counts() {
    let hands = ["RRRR 123456m 78p 99s", JUNK, JUNK2, "147m 369p 147s SW 5s 6s"];
    let mut h = stack(FREE, hands, "", "9p");
    play(&mut h, 0, CONCEALED_KONG + tile("R"));
    play(&mut h, 0, SELF_DRAW);
    let s = h.wins().next().unwrap().score;
    assert!(s.has(Item::KongDraw) && s.has(Item::SelfDraw) && !s.has(Item::Heavenly), "{s:?}");
}

#[test]
fn a_passed_win_is_closed_until_the_next_draw() {
    let hands = ["5s 1199m 1199p 1199s R", "8s 258m 147p SSWNG B", JUNK2, "123456789m 67s RR"];
    let mut h = stack(FREE, hands, "G N W B 5s", "");
    play(&mut h, 0, tile("5s"));
    play(&mut h, 3, PASS);
    play(&mut h, 1, tile("8s"));
    // Seat 3 also waits for the 8 but is not asked, and seat 2 draws.
    assert_eq!((h.phase, h.turn), (Phase::Turn, 2));
    play(&mut h, 2, tile("N"));
    play(&mut h, 3, tile("W"));
    play(&mut h, 0, tile("B"));
    play(&mut h, 1, tile("5s"));
    assert_eq!(h.to_move(), 3);
    play(&mut h, 3, WIN);
}

#[test]
fn a_hand_below_the_minimum_is_never_offered() {
    // Seat 3 waits with All Chows and a concealed hand: 2 faan.
    let hands = ["B 2288m 2288p 1199s R", JUNK, JUNK2, "123456789m 46s RR"];
    for (min_faan, offered) in [(1, true), (3, false)] {
        let mut h = stack(Rules { min_faan, ..Rules::CLASSIC }, hands, "5s", "");
        play(&mut h, 0, tile("B"));
        play(&mut h, 1, tile("5s"));
        assert_eq!(h.phase == Phase::Claim && h.to_move() == 3, offered);
    }
}

#[test]
fn heavenly_and_earthly_hands() {
    let mut h = stack(Rules::CLASSIC, ["123456789m 46s RR 5s", JUNK, JUNK2, "147m 369p 147s SW 5s 6s"], "", "");
    play(&mut h, 0, SELF_DRAW);
    assert!(h.wins().next().unwrap().score.has(Item::Heavenly));
    let mut h = stack(Rules::CLASSIC, ["5s 2288m 2288p 1199s R", JUNK, JUNK2, "123456789m 46s RR"], "", "");
    play(&mut h, 0, tile("5s"));
    play(&mut h, 3, WIN);
    assert!(h.wins().next().unwrap().score.has(Item::Earthly));
}

#[test]
fn feeding_the_third_dragon_pong_pays_for_a_self_draw() {
    let hands = ["R G B 1199m 1199p 119s", "RR GG BB 234m 5s 147p", JUNK2, "258m 369p 147s SW 66s"];
    let mut h = stack(Rules::CLASSIC, hands, "8s 8s 9s 8m 8m 7m 6m 6m 5m 5s", "");
    play(&mut h, 0, tile("R"));
    play(&mut h, 1, PONG);
    play(&mut h, 1, tile("1p"));
    while h.to_move() != 0 || h.phase != Phase::Turn {
        let a = if h.phase == Phase::Turn { h.drawn } else { PASS };
        let seat = h.to_move();
        play(&mut h, seat, a);
    }
    play(&mut h, 0, tile("G"));
    play(&mut h, 1, PONG);
    play(&mut h, 1, tile("4p"));
    while h.to_move() != 0 || h.phase != Phase::Turn {
        let a = if h.phase == Phase::Turn { h.drawn } else { PASS };
        let seat = h.to_move();
        play(&mut h, seat, a);
    }
    play(&mut h, 0, tile("B"));
    play(&mut h, 1, PONG);
    play(&mut h, 1, tile("7p"));
    // Seat 1 waits for the 5 Bamboo.
    while !h.is_over() {
        let seat = h.to_move();
        let legal = h.legal();
        let a = if seat == 1 && legal.contains(&SELF_DRAW) {
            SELF_DRAW
        } else if h.phase != Phase::Turn {
            PASS
        } else {
            h.drawn
        };
        play(&mut h, seat, a);
    }
    let w = *h.wins().next().expect("seat 1 draws its pair");
    assert!(w.score.has(Item::BigDragons));
    assert_eq!((w.seat, w.from, w.liable), (1, NONE, 0));
    assert_eq!((w.pays[2], w.pays[3], w.pays[0]), (0, 0, -w.pays[1]));
}

#[test]
fn naming_a_payer_never_reveals_a_face_down_kong() {
    let hands = ["G B 11999m 1199p 119s", "RRRR GG BB 14m 5s 47p", JUNK2, "258m 369p 147s SW 66s"];
    let mut h = stack(Rules::CLASSIC, hands, "8s 8s 9s 8m 8m 7m 6m 6m 5m 5s", "9s");
    // Everyone throws what they draw until seat 0 is up again.
    let around = |h: &mut Hand| {
        while h.to_move() != 0 || h.phase != Phase::Turn {
            let (seat, a) = (h.to_move(), if h.phase == Phase::Turn { h.drawn } else { PASS });
            play(h, seat, a);
        }
    };
    play(&mut h, 0, tile("1m"));
    while h.to_move() != 1 || h.phase != Phase::Turn {
        let seat = h.to_move();
        play(&mut h, seat, PASS);
    }
    play(&mut h, 1, CONCEALED_KONG + tile("R"));
    around(&mut h);
    for (feed, out) in [("G", "4p"), ("B", "7p")] {
        play(&mut h, 0, tile(feed));
        while h.to_move() != 1 {
            let seat = h.to_move();
            play(&mut h, seat, PASS);
        }
        play(&mut h, 1, PONG);
        play(&mut h, 1, tile(out));
        around(&mut h);
    }
    assert_eq!((h.melds(1).len(), h.liability(1)), (3, None));
}

#[test]
fn seven_flowers_win_when_the_wall_runs_out_on_a_kong() {
    // Seat 0 holds four Red Dragons and six flowers, seat 1 the eighth. The seventh waits at the end of the wall.
    let hand = parse("RRRR 2m 5m 8m 2p");
    let mut left = [4u8; KINDS];
    hand.iter().for_each(|&t| left[t as usize] -= 1);
    let mut rest: Vec<u8> = (0..KINDS as u8).flat_map(|t| vec![t; left[t as usize] as usize]).collect();
    let mut rng = Rng::from_seed(3);
    let end = (0..200).find_map(|_| {
        (1..rest.len()).for_each(|i| rest.swap(i, rng.gen_range(i + 1)));
        let (replacements, front) = rest.split_at(7);
        let mut wall = hand.clone();
        wall.extend((0..6).map(|i| FIRST_BONUS + i));
        wall.push(FIRST_BONUS + 7);
        wall.extend(front);
        wall.push(FIRST_BONUS + 6);
        wall.extend(replacements);
        let mut h = Hand::from_wall(Rules::CLASSIC, 0, 0, wall.try_into().unwrap(), &mut ());
        // Others claim at random, which shifts the turns. Seat 0 only waits for its moment.
        while !h.is_over() {
            let (seat, legal) = (h.to_move(), h.legal());
            if seat == 0 && h.phase == Phase::Turn && h.wall_left() == 1 {
                return Some(h);
            }
            let kongs = |a: u8| (CONCEALED_KONG..SELF_DRAW).contains(&a) || a == KONG || a == WIN || a == SELF_DRAW;
            let a = match (seat, h.phase) {
                (0, Phase::Turn) => if h.drawn != NONE { h.drawn } else { tile("2m") },
                (0, _) => PASS,
                _ => *legal.iter().filter(|&&a| !kongs(a)).nth(rng.gen_range(2).min(legal.len() - 1)).unwrap_or(&legal[0]),
            };
            play(&mut h, seat, a);
        }
        None
    });
    let mut h = end.expect("seat 0 gets the last turn once");
    play(&mut h, 0, CONCEALED_KONG + tile("R"));
    let w = h.wins().next().expect("the seventh flower wins");
    assert!(w.score.has(Item::SevenFlowers) && w.seat == 0);
}

#[test]
fn feeding_an_exposed_kong_pays_for_a_win_on_its_replacement() {
    let hands = ["R 5588m 1199p 3388s E", "RRR 123456m 78p 99s", JUNK, "147m 369p 147s SW 5s 6s"];
    let mut h = stack(Rules::CLASSIC, hands, "", "9p");
    play(&mut h, 0, tile("R"));
    play(&mut h, 1, KONG);
    play(&mut h, 1, SELF_DRAW);
    let w = *h.wins().next().unwrap();
    assert!(w.score.has(Item::KongDraw));
    assert_eq!((w.liable, w.pays), (0, [-12, 12, 0, 0]));
}

#[test]
fn a_face_down_kong_stays_unseen() {
    let mut h = stack(FREE, ["RRRR 258m 258p 258s 3s", JUNK, JUNK2, "147m 369p 147s SW 5s 6s"], "", "9s");
    play(&mut h, 0, CONCEALED_KONG + tile("R"));
    assert_eq!((h.unseen(0)[31], h.unseen(1)[31]), (0, 4));
}

#[test]
fn casual_kongs_pay_at_once() {
    let hands = ["RRRR 258m 258p 258s 3s", JUNK, JUNK2, "147m 369p 147s SW 5s 6s"];
    let mut h = stack(Rules::CASUAL, hands, "", "9s");
    play(&mut h, 0, CONCEALED_KONG + tile("R"));
    assert_eq!(h.chips, [6, -2, -2, -2]);
}

#[test]
fn eight_flowers_win_at_once() {
    let mut wall = [NONE; 144];
    let mut at = 0;
    for t in 0..34u8 {
        for _ in 0..4 {
            wall[at] = t;
            at += 1;
        }
    }
    // The dealer's first eight tiles are the flowers.
    wall.copy_within(0..136, 8);
    (0..8).for_each(|i| wall[i] = 34 + i as u8);
    for (rules, chips) in [(Rules::CLASSIC, [96, -32, -32, -32]), (Rules::CASUAL, [114, -38, -38, -38])] {
        let h = Hand::from_wall(rules, 0, 0, wall, &mut ());
        assert!(h.is_over() && h.wins().next().unwrap().score.has(Item::EightFlowers));
        // Casual first pays 2 x 2 for own flowers, 6 for the others and 2 x 4 for the sets. The win itself is 20 each.
        assert_eq!(h.chips, chips);
    }
}

#[test]
fn the_deal_passes_and_the_wind_turns() {
    let mut rng = Rng::from_seed(3);
    let mut m = Match::new(Rules { length: 16, ..FREE }, 11, 1, &mut ());
    loop {
        while !m.hand.is_over() {
            let legal = m.hand.legal();
            let a = legal.iter().copied().find(|&a| a == WIN || a == SELF_DRAW);
            m.hand.apply(a.unwrap_or(legal[rng.gen_range(legal.len())]), &mut ());
        }
        if m.is_over() {
            break;
        }
        let (before, stays) = (m, {
            let dealer = m.hand.dealer;
            m.hand.wins().next().is_none() || m.hand.wins().any(|w| w.seat == dealer)
        });
        m.next_hand(&mut ());
        if stays && before.repeats < 8 {
            assert_eq!((m.hand.dealer, m.repeats), (before.hand.dealer, before.repeats + 1));
        } else {
            assert_eq!((m.hand.dealer, m.repeats), ((before.hand.dealer + 1) % 4, 0));
        }
        assert_eq!(m.hand.round_wind, m.passes / 4);
    }
    assert_eq!(m.passes, 15);
}

#[test]
fn the_fourth_exposed_meld_names_a_payer() {
    let hands = ["1m 2p 3s R 1199s 9p 55p 88m W", "11m 22p 33s RR 5s 47p 69m", JUNK2, "258m 369p 147s SW 66s"];
    let mut h = stack(Rules::CLASSIC, hands, "8s 8s 9s 8m 7m 7m 6m 6m 5m 5s 4s 4s", "");
    for (feed, out) in [("1m", "4p"), ("2p", "7p"), ("3s", "6m"), ("R", "9m")] {
        while h.to_move() != 0 || h.phase != Phase::Turn {
            let (seat, a) = (h.to_move(), if h.phase == Phase::Turn { h.drawn } else { PASS });
            play(&mut h, seat, a);
        }
        assert_eq!(h.liability(1), None);
        play(&mut h, 0, tile(feed));
        while h.to_move() != 1 {
            let seat = h.to_move();
            play(&mut h, seat, PASS);
        }
        play(&mut h, 1, PONG);
        play(&mut h, 1, tile(out));
    }
    assert_eq!(h.liability(1), Some(0));
}

#[test]
fn casual_kongs_from_a_discard_are_paid_by_the_discarder() {
    let hands = ["R 5588m 1199p 3388s E", "RRR 123456m 78p 99s", JUNK, "147m 369p 147s SW 5s 6s"];
    let mut h = stack(Rules::CASUAL, hands, "", "E");
    play(&mut h, 0, tile("R"));
    play(&mut h, 1, KONG);
    assert_eq!(h.chips, [-3, 3, 0, 0]);
}

#[test]
fn the_third_dragon_payer_covers_four_kongs_too() {
    let hands = ["RGB 1199s 9p 88m WN 3m 6p", "RRR GGG BBB 222m 5p", JUNK2, "358m 369p 147s SW 66s"];
    let mut h = stack(Rules::CLASSIC, hands, "8s 8s 9s 8m 7m 7m 6m 6m 5m 2m 5m 4s 4s 5p", "3p 4p 7p 9m");
    let pass_until = |h: &mut Hand, seat: usize| {
        while h.to_move() != seat || h.phase != Phase::Turn {
            let (s, a) = (h.to_move(), if h.phase == Phase::Turn { h.drawn } else { PASS });
            play(h, s, a);
        }
    };
    for (feed, out) in [("R", "3p"), ("G", "4p"), ("B", "7p")] {
        pass_until(&mut h, 0);
        play(&mut h, 0, tile(feed));
        play(&mut h, 1, KONG);
        play(&mut h, 1, tile(out));
    }
    assert_eq!(h.liability(1), Some(0));
    pass_until(&mut h, 1);
    play(&mut h, 1, CONCEALED_KONG + tile("2m"));
    play(&mut h, 1, tile("9m"));
    pass_until(&mut h, 1);
    play(&mut h, 1, SELF_DRAW);
    let w = *h.wins().next().unwrap();
    assert!(w.score.has(Item::AllKongs));
    assert_eq!((w.liable, w.pays[2], w.pays[3]), (0, 0, 0));
}
