use monopoly_deal::cards::{build_catalog, CardCategory, CardKind, Color, Ruleset};
use monopoly_deal::state::{Action, GameState, PendingDecision};

fn find_card(state: &GameState, kind: CardKind) -> u16 {
    state
        .catalog
        .iter()
        .find(|d| d.kind == kind)
        .map(|d| d.id)
        .expect("card kind not in catalog")
}

#[test]
fn test_deck_sizes() {
    assert_eq!(build_catalog(Ruleset::Classic).len(), 106);
    assert_eq!(build_catalog(Ruleset::NoMercy).len(), 115);
}

#[test]
fn test_no_mercy_debt_chip_and_repayment_flow() {
    let mut s = GameState::new(Ruleset::NoMercy, 2, 1);
    // Clear both hands/tables and set up exact rulebook example:
    // P0 has Yoink!; P1 has $2M in bank + Utility ($1M) on table -> total $3M < $10M -> goes into debt!
    let yoink = find_card(&s, CardKind::Yoink);
    let m2 = find_card(&s, CardKind::Money(2));
    let util = find_card(&s, CardKind::Property(Color::Utility));
    let pass_go = find_card(&s, CardKind::PassGoGoGo);

    // Collect all cards into draw pile first to keep conservation exact
    let mut all: Vec<u16> = (0..s.catalog.len() as u16).collect();
    for &rm in &[yoink, m2, util, pass_go] {
        all.retain(|&x| x != rm);
    }
    s.draw_pile = all;
    s.discard_pile.clear();
    for p in &mut s.players {
        p.hand.clear();
        p.bank.clear();
        for c in 0..10 {
            p.sets[c].clear();
            p.buildings[c].clear();
        }
    }
    s.players[0].hand.push(yoink);
    s.players[1].bank.push(m2);
    s.players[1].sets[Color::Utility.idx()].push(util);
    s.players[1].hand.push(pass_go);
    s.active_player = 0;
    s.plays_left = 3;
    s.decision = PendingDecision::MainTurn;
    s.verify_invariants().unwrap();

    // P0 plays Yoink! on P1
    s.step(Action::PlayYoink {
        hand_idx: 0,
        target: 1,
    });
    s.verify_invariants().unwrap();

    // P1 paid everything ($2M + Utility) AND gave 1 debt chip to P0!
    assert_eq!(s.players[1].debt_chips_available, 2);
    assert_eq!(s.players[1].debt_owed_to, vec![0]);
    assert_eq!(s.players[0].bank.len(), 1);
    assert_eq!(s.players[0].sets[Color::Utility.idx()].len(), 1);

    // P0 ends turn -> P1 draws 2 cards and MUST settle debt first!
    s.step(Action::EndTurn);
    assert_eq!(s.active_player, 1);
    assert_eq!(s.plays_left, 3);
    let legal = s.legal_actions();
    assert!(legal
        .iter()
        .all(|a| matches!(a, Action::SettleDebt { .. })));

    // P1 hands PassGoGoGo (idx 0) to P0 to settle debt
    s.step(Action::SettleDebt {
        hand_idx: 0,
        debt_idx: 0,
    });
    // Debt chip returned immediately; now P0 (creditor) MUST play PassGoGoGo immediately!
    assert_eq!(s.players[1].debt_chips_available, 3);
    assert!(s.players[1].debt_owed_to.is_empty());
    assert_eq!(s.decision_player(), 0);
    assert!(matches!(s.decision, PendingDecision::DebtCardPlay { .. }));

    // P0 plays PassGoGoGo -> draws up to 7 cards!
    s.step(Action::PlayPassGo { hand_idx: 0 });
    assert_eq!(s.players[0].hand.len(), 7);
    // Control returns cleanly to P1 with 2 plays left!
    assert_eq!(s.active_player, 1);
    assert_eq!(s.plays_left, 2);
    assert!(matches!(s.decision, PendingDecision::MainTurn));
    s.verify_invariants().unwrap();
}

#[test]
fn test_super_sly_deal_steals_complete_sets_offcolor_dual_wild_and_rainbow() {
    let mut s = GameState::new(Ruleset::NoMercy, 2, 2);
    let ssly = find_card(&s, CardKind::SuperSlyDeal);
    let pink_orange_wild = find_card(&s, CardKind::DualWild(Color::Pink, Color::Orange));
    let rainbow = find_card(&s, CardKind::RainbowWild);
    let pink1 = find_card(&s, CardKind::Property(Color::Pink));
    let orange1 = find_card(&s, CardKind::Property(Color::Orange));

    let mut all: Vec<u16> = (0..s.catalog.len() as u16).collect();
    for &rm in &[ssly, pink_orange_wild, rainbow, pink1, orange1] {
        all.retain(|&x| x != rm);
    }
    s.draw_pile = all;
    s.discard_pile.clear();
    for p in &mut s.players {
        p.hand.clear();
        p.bank.clear();
        for c in 0..10 {
            p.sets[c].clear();
            p.buildings[c].clear();
        }
    }
    s.players[0].hand.push(ssly);
    // P1 has Pink property, Pink/Orange wild sitting on ORANGE (not Pink!), and Rainbow on Orange!
    s.players[1].sets[Color::Pink.idx()].push(pink1);
    s.players[1].sets[Color::Orange.idx()].push(orange1);
    s.players[1].sets[Color::Orange.idx()].push(pink_orange_wild);
    s.players[1].sets[Color::Orange.idx()].push(rainbow);
    s.active_player = 0;
    s.plays_left = 3;
    s.decision = PendingDecision::MainTurn;
    s.verify_invariants().unwrap();

    // P0 plays SuperSlyDeal calling Pink -> steals Pink prop + off-color Pink/Orange wild + Rainbow wild!
    s.step(Action::PlaySuperSlyDeal {
        hand_idx: 0,
        color: Color::Pink,
    });
    s.verify_invariants().unwrap();
    assert!(s.players[1].sets[Color::Pink.idx()].is_empty());
    assert_eq!(s.players[1].sets[Color::Orange.idx()].len(), 1); // Only standard Orange left!
    assert_eq!(s.players[0].total_properties(), 3);
}

#[test]
fn test_shack_plus_double_rent_order_of_operations() {
    let mut s = GameState::new(Ruleset::NoMercy, 2, 3);
    let db1 = find_card(&s, CardKind::Property(Color::DarkBlue));
    let shack = find_card(&s, CardKind::Shack);
    let drent = find_card(&s, CardKind::DualDoubleRent(Color::Green, Color::DarkBlue));

    let mut all: Vec<u16> = (0..s.catalog.len() as u16).collect();
    for &rm in &[db1, shack, drent] {
        all.retain(|&x| x != rm);
    }
    s.draw_pile = all;
    s.discard_pile.clear();
    for p in &mut s.players {
        p.hand.clear();
        p.bank.clear();
        for c in 0..10 {
            p.sets[c].clear();
            p.buildings[c].clear();
        }
    }
    // 1 Dark Blue = $3M base rent + Shack ($5M) = $8M -> Double Rent = $16M!
    s.players[0].sets[Color::DarkBlue.idx()].push(db1);
    s.players[0].buildings[Color::DarkBlue.idx()].push(shack);
    s.players[0].hand.push(drent);
    assert_eq!(
        s.players[0].rent_for_color(Color::DarkBlue, Ruleset::NoMercy, &s.catalog),
        8
    );

    // Give P1 $15M + $2M in bank = $17M so PayDebt triggers with exact amount = 16!
    let m15 = find_card(&s, CardKind::Money(15));
    let m2 = find_card(&s, CardKind::Money(2));
    s.draw_pile.retain(|&x| x != m15 && x != m2);
    s.players[1].bank.push(m15);
    s.players[1].bank.push(m2);

    s.step(Action::PlayRent {
        hand_idx: 0,
        color: Color::DarkBlue,
        target: None,
        double_count: 1,
    });
    match s.decision {
        PendingDecision::PayDebt { amount, .. } => assert_eq!(amount, 16),
        ref other => panic!("expected PayDebt(16), got {other:?}"),
    }
    s.verify_invariants().unwrap();
}

#[test]
fn test_jsn_counter_stack_and_tough_luck() {
    let mut s = GameState::new(Ruleset::NoMercy, 2, 4);
    let tl = find_card(&s, CardKind::ToughLuck);
    let jsns: Vec<u16> = s
        .catalog
        .iter()
        .filter(|d| d.kind == CardKind::JustSayNo)
        .map(|d| d.id)
        .take(2)
        .collect();
    let prop = find_card(&s, CardKind::Property(Color::Brown));

    let mut all: Vec<u16> = (0..s.catalog.len() as u16).collect();
    for &rm in &[tl, jsns[0], jsns[1], prop] {
        all.retain(|&x| x != rm);
    }
    s.draw_pile = all;
    s.discard_pile.clear();
    for p in &mut s.players {
        p.hand.clear();
        p.bank.clear();
        for c in 0..10 {
            p.sets[c].clear();
            p.buildings[c].clear();
        }
    }
    s.players[0].hand.push(tl);
    s.players[0].hand.push(jsns[0]);
    s.players[1].hand.push(jsns[1]);
    s.players[1].hand.push(prop);

    // P0 plays ToughLuck(Property) -> P1 plays JSN -> P0 counter-JSNs -> ToughLuck lands & steals Brown!
    s.step(Action::PlayToughLuck {
        hand_idx: 0,
        target: 1,
        category: CardCategory::Property,
    });
    assert_eq!(s.decision_player(), 1);
    s.step(Action::PlayJsn { hand_idx: 0 });
    assert_eq!(s.decision_player(), 0);
    s.step(Action::PlayJsn { hand_idx: 0 });
    assert!(s.players[0].hand.contains(&prop));
    assert!(!s.players[1].hand.contains(&prop));
    s.verify_invariants().unwrap();
}

#[test]
fn test_super_sly_deal_generates_off_color_wild_sweep() {
    let mut s = GameState::new(Ruleset::NoMercy, 2, 11);
    let ssd = find_card(&s, CardKind::SuperSlyDeal);
    let dual_po = find_card(&s, CardKind::DualWild(Color::Pink, Color::Orange));
    let orange = find_card(&s, CardKind::Property(Color::Orange));

    let mut all: Vec<u16> = (0..s.catalog.len() as u16).collect();
    for &rm in &[ssd, dual_po, orange] {
        all.retain(|&x| x != rm);
    }
    s.draw_pile = all;
    s.discard_pile.clear();
    for p in &mut s.players {
        p.hand.clear();
        p.bank.clear();
        for c in 0..10 {
            p.sets[c].clear();
            p.buildings[c].clear();
        }
    }
    // Opponent has Pink/Orange DualWild sitting on Orange and zero cards on Pink.
    s.players[0].hand.push(ssd);
    s.players[1].sets[Color::Orange.idx()].push(orange);
    s.players[1].sets[Color::Orange.idx()].push(dual_po);

    let legal = s.legal_actions();
    assert!(
        legal.contains(&Action::PlaySuperSlyDeal {
            hand_idx: 0,
            color: Color::Pink,
        }),
        "SuperSlyDeal(Pink) must be legal when opponent has Pink/Orange DualWild on Orange"
    );
    s.step(Action::PlaySuperSlyDeal {
        hand_idx: 0,
        color: Color::Pink,
    });
    assert!(s.players[0].sets[Color::Pink.idx()].contains(&dual_po));
    assert!(!s.players[1].sets[Color::Orange.idx()].contains(&dual_po));
    s.verify_invariants().unwrap();
}

#[test]
fn test_go_again_enforces_seven_card_discard_first() {
    let mut s = GameState::new(Ruleset::NoMercy, 2, 12);
    let ga = find_card(&s, CardKind::GoAgain);
    let mut all: Vec<u16> = (0..s.catalog.len() as u16).collect();
    all.retain(|&x| x != ga);
    let extras: Vec<u16> = all.drain(0..8).collect();
    s.draw_pile = all;
    s.discard_pile.clear();
    for p in &mut s.players {
        p.hand.clear();
        p.bank.clear();
        for c in 0..10 {
            p.sets[c].clear();
            p.buildings[c].clear();
        }
    }
    // P0 has 9 cards (GoAgain + 8 others) -> after playing GoAgain, 8 cards remain -> must discard 1 first.
    s.players[0].hand.push(ga);
    s.players[0].hand.extend(extras);
    let turn_before = s.turn_number;

    s.step(Action::PlayGoAgain { hand_idx: 0 });
    assert!(
        matches!(s.decision, PendingDecision::Discard { player: 0 }),
        "expected Discard before GoAgain extra turn, got {:?}",
        s.decision
    );
    s.step(Action::DiscardCard { hand_idx: 0 });
    assert_eq!(s.active_player, 0, "extra turn must still belong to Seat 0");
    assert_eq!(s.turn_number, turn_before + 1);
    assert_eq!(s.plays_left, 3);
    assert_eq!(s.players[0].hand.len(), 9, "7 kept + 2 drawn for extra turn");
    s.verify_invariants().unwrap();
}

#[test]
fn test_classic_hotel_prevents_house_payment_and_dealbreaker_no_dup_buildings() {
    let mut s = GameState::new(Ruleset::Classic, 2, 13);
    let db_cards: Vec<u16> = s
        .catalog
        .iter()
        .filter(|d| d.kind == CardKind::Property(Color::DarkBlue))
        .map(|d| d.id)
        .take(2)
        .collect();
    let house = find_card(&s, CardKind::House);
    let hotel = find_card(&s, CardKind::Hotel);
    let debt_col = find_card(&s, CardKind::DebtCollector);

    let mut all: Vec<u16> = (0..s.catalog.len() as u16).collect();
    for &rm in &[db_cards[0], db_cards[1], house, hotel, debt_col] {
        all.retain(|&x| x != rm);
    }
    s.draw_pile = all;
    s.discard_pile.clear();
    for p in &mut s.players {
        p.hand.clear();
        p.bank.clear();
        for c in 0..10 {
            p.sets[c].clear();
            p.buildings[c].clear();
        }
    }
    s.players[0].hand.push(debt_col);
    s.players[1].sets[Color::DarkBlue.idx()].extend(&db_cards);
    s.players[1].buildings[Color::DarkBlue.idx()].push(house);
    s.players[1].buildings[Color::DarkBlue.idx()].push(hotel);

    s.step(Action::PlayDebtCollector {
        hand_idx: 0,
        target: 1,
    });
    let legal = s.legal_actions();
    // House is at bld_idx=0, Hotel is at bld_idx=1: House must be blocked while Hotel is attached.
    assert!(
        !legal.contains(&Action::PayBuilding {
            color: Color::DarkBlue,
            bld_idx: 0,
        }),
        "cannot pay House while Hotel is attached"
    );
    assert!(legal.contains(&Action::PayBuilding {
        color: Color::DarkBlue,
        bld_idx: 1,
    }));
    s.verify_invariants().unwrap();
}
