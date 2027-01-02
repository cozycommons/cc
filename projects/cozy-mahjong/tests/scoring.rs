//! Faan for every pattern in RULES_SPEC.md section 5, and the payment tables.

use cozy_mahjong::score::Item::*;
use cozy_mahjong::score::*;
use cozy_mahjong::tiles::*;

const OPEN: u8 = 1;

fn pong(text: &str) -> Meld {
    Meld { kind: MeldKind::Pong, tile: parse(text)[0], claimed: parse(text)[0], from: OPEN }
}
fn chow(text: &str) -> Meld {
    Meld { kind: MeldKind::Chow, tile: parse(text)[0], claimed: parse(text)[0], from: OPEN }
}
fn kong(text: &str, kind: MeldKind) -> Meld {
    Meld { kind, tile: parse(text)[0], claimed: NONE, from: NONE }
}

/// South seat in the East round, holding one flower that is not its own, so neither adds faan.
fn plain() -> WinContext {
    WinContext { seat_wind: 1, round_wind: 0, flowers: 1 << 2, ..Default::default() }
}

fn full() -> Rules {
    Rules { max_faan: 13, ..Rules::CLASSIC }
}

#[track_caller]
fn check(hand: &str, melds: &[Meld], win: &str, ctx: WinContext, rules: Rules, faan: u8, items: &[Item]) {
    let s = score(&counts(&parse(hand)), melds, parse(win)[0], &ctx, &rules).expect("a complete hand");
    let mut got: Vec<String> = s.items().iter().map(|(i, _)| format!("{i:?}")).collect();
    let mut want: Vec<String> = items.iter().map(|i| format!("{i:?}")).collect();
    got.sort();
    want.sort();
    assert_eq!((got, s.raw), (want, faan), "{hand} + {melds:?}");
}

#[test]
fn everyday_hands() {
    let c = plain();
    let r = full();
    check("123m 456p 789s 222m 5p5p", &[], "5p", c, r, 1, &[Concealed]);
    check("456p 789s 222m 55p", &[chow("123m")], "5p", c, r, 0, &[Chicken]);
    check("456p 789s 234m 55p", &[chow("123m")], "5p", c, r, 1, &[AllChows]);
    // Any pair is fine for All Chows, even dragons.
    check("123m 456p 789s 234m RR", &[], "R", c, r, 2, &[AllChows, Concealed]);
    let own = WinContext { self_draw: true, ..c };
    check("123m 456p 789s 234m RR", &[], "R", own, r, 3, &[AllChows, Concealed, SelfDraw]);
    check("456p 234m 55p", &[pong("RRR"), chow("123m")], "5p", c, r, 1, &[RedDragon]);
    check("456p 234m 55p", &[pong("SSS"), chow("123m")], "5p", c, r, 1, &[SeatWind]);
    check("456p 234m 55p", &[pong("EEE"), chow("123m")], "5p", c, r, 1, &[RoundWind]);
    check("456p 234m 55p", &[pong("WWW"), chow("123m")], "5p", c, r, 0, &[Chicken]);
    let east = WinContext { seat_wind: 0, ..c };
    check("456p 234m 55p", &[pong("EEE"), chow("123m")], "5p", east, r, 2, &[SeatWind, RoundWind]);
}

#[test]
fn pongs_and_suits() {
    let c = plain();
    let r = full();
    check("222p 88s", &[pong("333m"), pong("444s"), pong("777p")], "2p", c, r, 3, &[AllPungs]);
    check("999p 11s", &[pong("111m"), pong("WWW"), pong("RRR")], "9p", c, r, 5, &[AllPungs, MixedTerminals, RedDragon]);
    check("234m 567m 99m", &[pong("111m"), pong("WWW")], "9m", c, r, 3, &[MixedSuit]);
    check("234m 567m 99m", &[pong("111m"), chow("678m")], "9m", c, r, 7, &[PureSuit]);
    check("234m 567m 99m", &[chow("123m"), chow("678m")], "9m", c, r, 8, &[PureSuit, AllChows]);
    check("222m 99m", &[pong("WWW"), pong("NNN"), pong("555m")], "9m", c, r, 6, &[MixedSuit, AllPungs]);
}

#[test]
fn dragons_and_winds() {
    let c = plain();
    let r = full();
    check("234m BB 567s", &[pong("RRR"), pong("GGG")], "B", c, r, 5, &[SmallDragons]);
    check("234m 55s", &[pong("RRR"), pong("GGG"), pong("BBB")], "5s", c, r, 8, &[BigDragons]);
    check("234m 55m", &[pong("RRR"), pong("GGG"), pong("BBB")], "5m", c, r, 11, &[BigDragons, MixedSuit]);
    // Two dragon pongs with another pair are just two pongs.
    check("234m 567s 55p", &[pong("RRR"), pong("GGG")], "5p", c, r, 2, &[RedDragon, GreenDragon]);
    let items = &[SmallWinds, MixedSuit, SeatWind, RoundWind];
    check("234m NN", &[pong("EEE"), pong("SSS"), pong("WWW")], "N", c, r, 11, items);
    check("55m", &[pong("EEE"), pong("SSS"), pong("WWW"), pong("NNN")], "5m", c, r, 13, &[BigWinds]);
}

#[test]
fn limit_hands() {
    let c = plain();
    let r = full();
    let own = WinContext { self_draw: true, ..c };
    check("RR", &[pong("GGG"), pong("BBB"), pong("WWW"), pong("NNN")], "R", c, r, 10, &[AllHonors]);
    check("11s", &[pong("999s"), pong("111p"), pong("999p"), pong("111m")], "1s", c, r, 10, &[AllTerminals]);
    check("222m 444p 666s 888s 33m", &[], "3m", c, r, 10, &[ConcealedPungs]);
    check("222m 444p 666s 888s 33m", &[], "8s", own, r, 10, &[ConcealedPungs]);
    // The same hand on a discarded 8: the last pong was not concealed.
    check("222m 444p 666s 888s 33m", &[], "8s", c, r, 4, &[AllPungs, Concealed]);
    check("1112345678999m 5m", &[], "5m", c, r, 10, &[NineGates]);
    check("19m 19p 19s ESWNRGBB", &[], "B", c, r, 13, &[ThirteenOrphans]);
    let kongs = ["222m", "444p", "666s", "888s"].map(|t| kong(t, MeldKind::Kong));
    check("33m", &kongs, "3m", c, r, 13, &[AllKongs]);
    let heaven = WinContext { self_draw: true, heavenly: true, ..c };
    check("123m 456p 789s 222m 55p", &[], "5p", heaven, r, 13, &[Heavenly]);
    let earth = WinContext { earthly: true, ..c };
    check("123m 456p 789s 222m 55p", &[], "5p", earth, r, 13, &[Earthly]);
}

#[test]
fn lucky_wins() {
    let c = plain();
    let r = full();
    let hand = "456p 789s 234m 55p";
    let melds = [chow("123m")];
    check(hand, &melds, "5p", WinContext { rob_kong: true, ..c }, r, 2, &[AllChows, RobKong]);
    check(hand, &melds, "5p", WinContext { last_tile: true, ..c }, r, 2, &[AllChows, LastTile]);
    let melds = [kong("RRR", MeldKind::Kong)];
    let draw = WinContext { self_draw: true, kong_draw: true, ..c };
    check("456p 789s 234m 55p", &melds, "5p", draw, r, 3, &[RedDragon, SelfDraw, KongDraw]);
    let twice = WinContext { double_kong: true, ..draw };
    check("456p 789s 234m 55p", &melds, "5p", twice, r, 8, &[DoubleKong]);
    // A richer hand keeps its own value.
    let big = [pong("RRR"), pong("GGG"), pong("BBB")];
    check("234m 55s", &big, "5s", twice, r, 10, &[BigDragons, SelfDraw, KongDraw]);
}

#[test]
fn concealed_kongs_keep_the_hand_concealed() {
    let melds = [kong("RRR", MeldKind::ConcealedKong)];
    check("456p 789s 234m 55p", &melds, "5p", plain(), full(), 2, &[RedDragon, Concealed]);
}

#[test]
fn bonus_tiles() {
    let r = full();
    let hand = "456p 789s 222m 55p";
    let melds = [chow("123m")];
    let with = |flowers| WinContext { flowers, ..plain() };
    check(hand, &melds, "5p", with(0), r, 1, &[NoFlowers]);
    check(hand, &melds, "5p", with(0b0000_0010), r, 1, &[OwnFlower]);
    check(hand, &melds, "5p", with(0b0010_0010), r, 2, &[OwnFlower]);
    check(hand, &melds, "5p", with(0b0000_1111), r, 2, &[FlowerSet]);
    check(hand, &melds, "5p", with(0b0010_1111), r, 3, &[FlowerSet, OwnFlower]);
    check(hand, &melds, "5p", with(0), Rules { flowers: false, ..r }, 0, &[Chicken]);
    check(hand, &melds, "5p", with(0b0000_1111), Rules::CASUAL, 0, &[Chicken]);
    assert_eq!(flower_win(0x7F, &r).raw, 3);
    assert_eq!(flower_win(0xFF, &r).raw, 8);
}

#[test]
fn seven_pairs_is_an_option() {
    let on = Rules { seven_pairs: true, ..full() };
    let hand = "1133m 5577p 2266s RR";
    check(hand, &[], "R", plain(), on, 4, &[SevenPairs]);
    assert!(score(&counts(&parse(hand)), &[], RED, &plain(), &full()).is_none());
    check("1133557799m RRGG", &[], "R", plain(), on, 7, &[SevenPairs, MixedSuit]);
    check("EESSWWNNRRGGBB", &[], "R", plain(), on, 10, &[AllHonors]);
    // Reads better as two sets of equal chows.
    check("112233m 445566m 77m", &[], "7m", plain(), on, 11, &[SevenPairs, PureSuit]);
}

#[test]
fn the_best_reading_wins() {
    // 111222333 as three pongs beats three chows.
    check("111222333m 55m", &[pong("RRR")], "5m", plain(), full(), 7, &[AllPungs, MixedSuit, RedDragon]);
    check("111222333m 456m 55p", &[], "5p", plain(), full(), 2, &[AllChows, Concealed]);
}

#[test]
fn incomplete_hands_score_nothing() {
    assert!(score(&counts(&parse("123m 456p 789s 22m 5p5p R")), &[], RED, &plain(), &full()).is_none());
}

fn worth(faan_hand: (&str, &[Meld]), ctx: WinContext, rules: Rules) -> Score {
    score(&counts(&parse(faan_hand.0)), faan_hand.1, parse("5p")[0], &ctx, &rules).unwrap()
}

#[test]
fn classic_payments() {
    let melds = [pong("RRR"), pong("GGG")];
    let three = worth(("456p 234m 55p", &melds), WinContext { rob_kong: true, ..plain() }, Rules::CLASSIC);
    assert_eq!(three.faan, 3);
    assert_eq!(payments(&three, 0, Some(2), None, &Rules::CLASSIC), [8, 0, -8, 0]);
    assert_eq!(payments(&three, 0, None, None, &Rules::CLASSIC), [12, -4, -4, -4]);
    assert_eq!(payments(&three, 0, None, Some(3), &Rules::CLASSIC), [12, 0, 0, -12]);
    let chicken = worth(("456p 789s 222m 55p", &[chow("123m")]), plain(), Rules::CLASSIC);
    assert_eq!(payments(&chicken, 1, Some(0), None, &Rules::CLASSIC), [-1, 1, 0, 0]);
}

#[test]
fn casual_payments() {
    let chicken = worth(("456p 789s 222m 55p", &[chow("123m")]), plain(), Rules::CASUAL);
    assert_eq!(payments(&chicken, 0, Some(1), None, &Rules::CASUAL), [8, -8, 0, 0]);
    assert_eq!(payments(&chicken, 0, None, None, &Rules::CASUAL), [12, -4, -4, -4]);
}

#[test]
fn the_cap_limits_pay() {
    let rules = Rules { max_faan: 8, ..Rules::CLASSIC };
    let s = worth(("RR 555p", &[pong("GGG"), pong("BBB"), pong("WWW")]), plain(), rules);
    assert!(s.limit && s.faan == 8 && s.raw > 8);
    assert_eq!(payments(&s, 0, Some(1), None, &rules), [64, -64, 0, 0]);
}

#[test]
fn terminals_and_honors_needs_both_kinds() {
    // All honors adds up to 10 faan here, so the limit hand does not replace it.
    let east = WinContext { seat_wind: 0, ..plain() };
    let melds = [pong("RRR"), pong("GGG"), pong("EEE"), pong("NNN")];
    check("BB", &melds, "B", east, full(), 10, &[SmallDragons, AllPungs, SeatWind, RoundWind]);
    let melds = [pong("111m"), pong("999p"), pong("RRR"), pong("WWW")];
    check("99m", &melds, "9m", plain(), full(), 5, &[RedDragon, AllPungs, MixedTerminals]);
}

#[test]
fn classic_pays_by_the_table() {
    let flush = [pong("111m"), pong("222m"), pong("555m")];
    for (hand, faan, pay) in [("789m 99m", 7, 48), ("888m 99m", 10, 128), ("888m SS", 6, 32), ("RRR 99m", 7, 48), ("RRR BB", 7, 48)] {
        let s = score(&counts(&parse(hand)), &flush, *parse(hand).last().unwrap(), &plain(), &full()).unwrap();
        assert_eq!((s.faan, payments(&s, 0, Some(1), None, &full())), (faan, [pay, -pay, 0, 0]), "{hand}");
    }
}

#[test]
fn casual_doubles_a_capped_hand() {
    let rules = Rules { max_faan: 8, ..Rules::CASUAL };
    let s = worth(("RR 555p", &[pong("GGG"), pong("BBB"), pong("WWW")]), plain(), rules);
    assert!(s.limit);
    assert_eq!(payments(&s, 0, Some(1), None, &rules), [80, -80, 0, 0]);
    assert_eq!(payments(&s, 0, None, None, &rules), [120, -40, -40, -40]);
}
