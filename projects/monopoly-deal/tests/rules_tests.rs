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
    // P0 has Yoink!; P1 has $2M in bank + Utility ($2M) on table -> total $4M < $10M -> goes into debt!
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
    // P0 (creditor) must play it now, and the chip comes back after that.
    assert_eq!(s.players[1].debt_chips_available, 2);
    assert_eq!(s.decision_player(), 0);
    assert!(matches!(s.decision, PendingDecision::DebtCardPlay { .. }));

    // P0 plays PassGoGoGo -> draws up to 7 cards!
    s.step(Action::PlayPassGo { hand_idx: 0 });
    assert_eq!(s.players[0].hand.len(), 7);
    assert_eq!(s.players[1].debt_chips_available, 3);
    assert!(s.players[1].debt_owed_to.is_empty());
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

/// An empty table where every card starts in the draw pile and Seat 0 is about to play.
fn empty_table(ruleset: Ruleset, players: usize) -> GameState {
    let mut s = GameState::new(ruleset, players, 21);
    for p in &mut s.players {
        p.hand.clear();
    }
    s.draw_pile = (0..s.catalog.len() as u16).collect();
    s
}

fn take(s: &mut GameState, kind: CardKind) -> u16 {
    let i = s
        .draw_pile
        .iter()
        .position(|&id| s.catalog[id as usize].kind == kind)
        .expect("card already used");
    s.draw_pile.remove(i)
}

fn to_hand(s: &mut GameState, p: usize, kind: CardKind) {
    let id = take(s, kind);
    s.players[p].hand.push(id);
}

fn to_bank(s: &mut GameState, p: usize, kind: CardKind) {
    let id = take(s, kind);
    s.players[p].bank.push(id);
}

fn to_set(s: &mut GameState, p: usize, color: Color, kind: CardKind) -> u16 {
    let id = take(s, kind);
    s.players[p].sets[color.idx()].push(id);
    id
}

fn to_buildings(s: &mut GameState, p: usize, color: Color, kind: CardKind) -> u16 {
    let id = take(s, kind);
    s.players[p].buildings[color.idx()].push(id);
    id
}

fn owe(s: &mut GameState, debtor: usize, creditor: u8) {
    s.players[debtor].debt_chips_available -= 1;
    s.players[debtor].debt_owed_to.push(creditor);
    s.debts_due += 1;
}

fn full_set(s: &mut GameState, p: usize, color: Color) {
    for _ in 0..color.set_size() {
        to_set(s, p, color, CardKind::Property(color));
    }
}

#[test]
fn test_unfair_trade_needs_a_card_in_your_own_bank() {
    let mut s = empty_table(Ruleset::NoMercy, 2);
    to_hand(&mut s, 0, CardKind::UnfairTrade);
    to_bank(&mut s, 1, CardKind::Money(10));
    let playable = |s: &GameState| {
        s.legal_actions()
            .iter()
            .any(|a| matches!(a, Action::PlayUnfairTrade { .. }))
    };
    assert!(!playable(&s));
    to_bank(&mut s, 0, CardKind::Money(1));
    assert!(playable(&s));
}

#[test]
fn test_shack_can_be_paid_and_goes_to_the_bank() {
    let mut s = empty_table(Ruleset::NoMercy, 2);
    to_hand(&mut s, 0, CardKind::Yoink);
    full_set(&mut s, 1, Color::Green);
    let shack = to_buildings(&mut s, 1, Color::Green, CardKind::Shack);

    s.step(Action::PlayYoink { hand_idx: 0, target: 1 });
    s.step(Action::PayProp { color: Color::Green, prop_idx: 0 });
    assert_eq!(s.players[1].buildings[Color::Green.idx()], vec![shack], "the set keeps its Shack");
    s.step(Action::PayBuilding { color: Color::Green, bld_idx: 0 });
    assert_eq!(s.players[0].bank, vec![shack]);
    assert_eq!(s.decision_player(), 1, "$7M of $10M paid");
    s.verify_invariants().unwrap();
}

#[test]
fn test_shack_goes_with_the_single_property_under_it() {
    let mut s = empty_table(Ruleset::NoMercy, 2);
    to_hand(&mut s, 0, CardKind::MarketCrash);
    to_set(&mut s, 1, Color::Railroad, CardKind::Property(Color::Railroad));
    let shack = to_buildings(&mut s, 1, Color::Railroad, CardKind::Shack);
    s.step(Action::PlayMarketCrash { hand_idx: 0 });
    s.step(Action::PickMarketCrashProp { color: Color::Railroad, prop_idx: 0 });
    assert_eq!(s.players[0].buildings[Color::Railroad.idx()], vec![shack]);
    s.verify_invariants().unwrap();
}

#[test]
fn test_shack_counts_toward_a_payment_that_takes_everything() {
    let mut s = empty_table(Ruleset::NoMercy, 2);
    to_hand(&mut s, 0, CardKind::Yoink);
    to_set(&mut s, 1, Color::Red, CardKind::Property(Color::Red));
    to_bank(&mut s, 1, CardKind::Money(4));
    let shack = to_buildings(&mut s, 1, Color::Red, CardKind::Shack);

    s.step(Action::PlayYoink { hand_idx: 0, target: 1 });
    let mut moved = s.clone();
    s.step(Action::PayBuilding { color: Color::Red, bld_idx: 0 });
    s.step(Action::PayBank { bank_idx: 0 });
    s.step(Action::PayProp { color: Color::Red, prop_idx: 0 });
    assert!(s.players[0].bank.contains(&shack));
    moved.step(Action::PayBank { bank_idx: 0 });
    moved.step(Action::PayProp { color: Color::Red, prop_idx: 0 });
    assert_eq!(moved.players[0].buildings[Color::Red.idx()], vec![shack]);
    assert!(moved.players[1].debt_owed_to.is_empty());
    assert!(s.players[1].debt_owed_to.is_empty(), "$3M + $4M + $3M covers $10M");
    s.verify_invariants().unwrap();
}

#[test]
fn test_repossession_moves_the_shack_with_the_split_set() {
    let mut s = empty_table(Ruleset::NoMercy, 3);
    to_hand(&mut s, 0, CardKind::Repossession);
    full_set(&mut s, 1, Color::DarkBlue);
    let shack = to_buildings(&mut s, 1, Color::DarkBlue, CardKind::Shack);

    s.step(Action::PlayRepossession { hand_idx: 0, target: 1 });
    s.step(Action::KeepRepossessionProp { color: Color::DarkBlue, prop_idx: 0 });
    assert_eq!(s.decision_player(), 1, "the victim decides who gets the rest");
    s.verify_invariants().unwrap();
    s.step(Action::AssignToPlayer { target: 2 });
    assert_eq!(s.players[2].buildings[Color::DarkBlue.idx()], vec![shack]);
    assert_eq!(s.players[1].sets[Color::DarkBlue.idx()].len(), 1);
    assert!(s.players[1].buildings[Color::DarkBlue.idx()].is_empty());
    s.verify_invariants().unwrap();
}

fn repossession_race() -> GameState {
    let mut s = empty_table(Ruleset::NoMercy, 3);
    to_hand(&mut s, 0, CardKind::Repossession);
    full_set(&mut s, 0, Color::Pink);
    full_set(&mut s, 0, Color::Orange);
    to_set(&mut s, 0, Color::Brown, CardKind::Property(Color::Brown));
    full_set(&mut s, 2, Color::Red);
    full_set(&mut s, 2, Color::Yellow);
    to_set(&mut s, 2, Color::DarkBlue, CardKind::Property(Color::DarkBlue));
    for color in [Color::Brown, Color::Green, Color::DarkBlue] {
        to_set(&mut s, 1, color, CardKind::Property(color));
    }
    s
}

#[test]
fn test_repossession_first_winning_transfer_is_immediate() {
    let mut s = repossession_race();
    s.step(Action::PlayRepossession { hand_idx: 0, target: 1 });
    s.step(Action::KeepRepossessionProp { color: Color::Green, prop_idx: 0 });
    s.step(Action::AssignToPlayer { target: 2 });

    assert_eq!(s.players[2].sets[Color::DarkBlue.idx()].len(), 2);
    assert_eq!(s.winner, Some(2));
    assert!(s.legal_actions().is_empty());
    s.verify_invariants().unwrap();

    // Brown would give the active player a third set, but the game is over.
    s.step(Action::AssignToPlayer { target: 0 });
    assert_eq!(s.players[0].sets[Color::Brown.idx()].len(), 1);
    assert_eq!(s.winner, Some(2));
    s.verify_invariants().unwrap();
}

#[test]
fn test_repossession_win_preserves_undistributed_properties_and_shacks() {
    let mut s = repossession_race();
    let brown = s.players[1].sets[Color::Brown.idx()][0];
    let blue = s.players[1].sets[Color::DarkBlue.idx()][0];
    to_set(&mut s, 1, Color::DarkBlue, CardKind::DualWild(Color::Green, Color::DarkBlue));
    let brown_shack = to_buildings(&mut s, 1, Color::Brown, CardKind::Shack);
    let blue_shack = to_buildings(&mut s, 1, Color::DarkBlue, CardKind::Shack);
    s.step(Action::PlayRepossession { hand_idx: 0, target: 1 });
    s.step(Action::KeepRepossessionProp { color: Color::Green, prop_idx: 0 });
    let give_wild = Action::AssignWithoutShack { target: 2 };
    assert!(s.legal_actions().contains(&give_wild));
    s.step(give_wild);

    assert_eq!(s.winner, Some(2));
    assert!(s.legal_actions().is_empty());
    let PendingDecision::AssignRepossessionCard { card_id, remaining, shacks, .. } = &s.decision
    else {
        panic!("undistributed cards must stay in the pending decision");
    };
    assert_eq!(*card_id, blue);
    assert_eq!(remaining, &[(Color::Brown, brown)]);
    assert!(shacks.contains(&(Color::Brown, brown_shack)));
    assert!(shacks.contains(&(Color::DarkBlue, blue_shack)));
    s.verify_invariants().unwrap();
}

fn banked(s: &GameState, p: usize) -> u8 {
    s.players[p].bank.iter().map(|&id| s.catalog[id as usize].bank_value).sum()
}

fn flips(s: &GameState) -> Vec<Color> {
    let to = |a| match a {
        Action::FlipWild { to_color, .. } => Some(to_color),
        _ => None,
    };
    s.legal_actions().into_iter().filter_map(to).collect()
}

#[test]
fn test_a_shack_moves_with_the_lone_wild_under_it() {
    let mut s = empty_table(Ruleset::NoMercy, 2);
    to_set(&mut s, 0, Color::Pink, CardKind::DualWild(Color::Pink, Color::Orange));
    let shack = to_buildings(&mut s, 0, Color::Pink, CardKind::Shack);
    let mut full = s.clone();
    s.step(Action::FlipWild { from_color: Color::Pink, card_idx: 0, to_color: Color::Orange });
    assert_eq!(s.players[0].buildings[Color::Orange.idx()], vec![shack]);
    s.verify_invariants().unwrap();

    to_set(&mut full, 0, Color::Orange, CardKind::Property(Color::Orange));
    to_buildings(&mut full, 0, Color::Orange, CardKind::Shack);
    assert!(flips(&full).is_empty(), "one Shack per set");
}

#[test]
fn test_a_shack_fits_any_property_group_once() {
    let mut s = empty_table(Ruleset::NoMercy, 2);
    to_hand(&mut s, 0, CardKind::Shack);
    to_set(&mut s, 0, Color::Railroad, CardKind::RainbowWild);
    let spots = |s: &GameState| {
        let shack = |a: &&Action| matches!(a, Action::PlayShack { .. });
        s.legal_actions().iter().filter(shack).count()
    };
    assert_eq!(spots(&s), 1, "even a lone wild or a Railroad");
    to_buildings(&mut s, 0, Color::Railroad, CardKind::Shack);
    assert_eq!(spots(&s), 0);
    for _ in 0..4 {
        to_set(&mut s, 0, Color::Railroad, CardKind::Property(Color::Railroad));
    }
    assert_eq!(spots(&s), 1, "the fifth card starts a second set");
}

#[test]
fn test_wilds_may_stand_for_any_of_their_colors() {
    for ruleset in [Ruleset::Classic, Ruleset::NoMercy] {
        let mut s = empty_table(ruleset, 2);
        full_set(&mut s, 0, Color::Brown);
        to_hand(&mut s, 0, CardKind::RainbowWild);
        let laid = |a: &&Action| matches!(a, Action::PlayProperty { .. });
        assert_eq!(s.legal_actions().iter().filter(laid).count(), 10);
        s.step(Action::PlayProperty { hand_idx: 0, color: Color::Red });
        assert_eq!(flips(&s).len(), 9);
    }
}

#[test]
fn test_moving_a_wild_is_allowed_before_settling_a_debt() {
    let mut s = empty_table(Ruleset::NoMercy, 2);
    to_hand(&mut s, 0, CardKind::PassGoGoGo);
    to_set(&mut s, 0, Color::Pink, CardKind::DualWild(Color::Pink, Color::Orange));
    owe(&mut s, 0, 1);
    let legal = s.legal_actions();
    assert_eq!(flips(&s), vec![Color::Orange]);
    assert!(legal
        .iter()
        .all(|a| matches!(a, Action::SettleDebt { .. } | Action::FlipWild { .. })));
}

#[test]
fn test_a_debt_made_on_your_own_turn_is_due_next_turn() {
    let mut s = empty_table(Ruleset::NoMercy, 2);
    to_hand(&mut s, 0, CardKind::Yoink);
    to_hand(&mut s, 0, CardKind::PassGoGoGo);
    to_hand(&mut s, 0, CardKind::Property(Color::Red));
    owe(&mut s, 0, 1);
    s.step(Action::SettleDebt { hand_idx: 0, debt_idx: 0 });
    s.step(Action::PlayYoink { hand_idx: 0, target: 0 });
    assert_eq!(s.players[0].debt_owed_to, vec![1], "one debt settled, one made");
    assert_eq!(s.players[0].debt_chips_available, 2);
    assert!(s.legal_actions().contains(&Action::EndTurn));
    s.step(Action::EndTurn);
    s.step(Action::EndTurn);
    assert!(s.legal_actions().iter().all(|a| matches!(a, Action::SettleDebt { .. })));
    s.verify_invariants().unwrap();
}

#[test]
fn test_pass_go_cannot_draw_itself() {
    let mut s = empty_table(Ruleset::Classic, 2);
    to_hand(&mut s, 0, CardKind::PassGo);
    let pass_go = s.players[0].hand[0];
    let drawn = s.draw_pile.pop().unwrap();
    s.discard_pile = std::mem::take(&mut s.draw_pile);
    s.draw_pile.push(drawn);
    s.step(Action::PlayPassGo { hand_idx: 0 });
    assert_eq!(s.discard_pile, vec![pass_go]);
    assert_eq!(s.players[0].hand.len(), 2);
    s.verify_invariants().unwrap();
}

#[test]
fn test_heist_lets_the_player_pick_each_bank_card() {
    let mut s = empty_table(Ruleset::NoMercy, 3);
    to_hand(&mut s, 0, CardKind::Heist);
    to_bank(&mut s, 1, CardKind::Money(1));
    to_bank(&mut s, 1, CardKind::Money(10));
    to_bank(&mut s, 2, CardKind::Money(2));
    s.step(Action::PlayHeist { hand_idx: 0 });
    assert_eq!(s.decision_player(), 0);
    assert_eq!(s.legal_actions().len(), 2);
    s.step(Action::PickHeistCard { bank_idx: 0 });
    assert_eq!(banked(&s, 1), 10);
    assert_eq!(banked(&s, 0), 3);
    s.verify_invariants().unwrap();
}

#[test]
fn test_repossession_victim_picks_which_card_carries_the_shack() {
    let mut s = empty_table(Ruleset::NoMercy, 3);
    to_hand(&mut s, 0, CardKind::Repossession);
    full_set(&mut s, 1, Color::Pink);
    let shack = to_buildings(&mut s, 1, Color::Pink, CardKind::Shack);
    s.step(Action::PlayRepossession { hand_idx: 0, target: 1 });
    s.step(Action::KeepRepossessionProp { color: Color::Pink, prop_idx: 0 });
    s.step(Action::AssignWithoutShack { target: 0 });
    assert!(s.players[0].buildings[Color::Pink.idx()].is_empty());
    let last = s.legal_actions();
    assert!(last.iter().all(|a| matches!(a, Action::AssignToPlayer { .. })));
    s.step(Action::AssignToPlayer { target: 2 });
    assert_eq!(s.players[2].buildings[Color::Pink.idx()], vec![shack]);
    s.verify_invariants().unwrap();
}

#[test]
fn test_super_sly_deal_carries_the_shack() {
    let mut s = empty_table(Ruleset::NoMercy, 2);
    to_hand(&mut s, 0, CardKind::SuperSlyDeal);
    full_set(&mut s, 1, Color::Green);
    let shack = to_buildings(&mut s, 1, Color::Green, CardKind::Shack);
    s.step(Action::PlaySuperSlyDeal { hand_idx: 0, color: Color::Green });
    assert_eq!(s.players[0].buildings[Color::Green.idx()], vec![shack]);
    assert_eq!(s.players[0].sets[Color::Green.idx()].len(), 3);
    s.verify_invariants().unwrap();
}

#[test]
fn test_a_stolen_set_keeps_its_own_house() {
    let mut s = empty_table(Ruleset::Classic, 2);
    to_hand(&mut s, 0, CardKind::DealBreaker);
    for p in 0..2 {
        to_set(&mut s, p, Color::Brown, CardKind::Property(Color::Brown));
        let other = [CardKind::RainbowWild, CardKind::DualWild(Color::LightBlue, Color::Brown)][p];
        to_set(&mut s, p, Color::Brown, other);
        to_buildings(&mut s, p, Color::Brown, CardKind::House);
    }
    s.step(Action::PlayDealBreaker { hand_idx: 0, target: 1, color: Color::Brown });
    assert_eq!(s.players[0].complete_sets_count(&s.catalog), 1, "wins need different colors");
    assert_eq!(s.players[0].buildings[Color::Brown.idx()].len(), 2);
    assert!(s.players[0].bank.is_empty());
    s.verify_invariants().unwrap();
}

#[test]
fn test_no_mercy_any_color_rent_charges_everyone() {
    let mut s = empty_table(Ruleset::NoMercy, 3);
    to_hand(&mut s, 0, CardKind::WildDoubleRent);
    full_set(&mut s, 0, Color::Brown);
    for p in 1..3 {
        to_bank(&mut s, p, CardKind::Money(4));
    }
    let rent = *s
        .legal_actions()
        .iter()
        .find(|a| matches!(a, Action::PlayRent { .. }))
        .unwrap();
    s.step(rent);
    assert_eq!(s.players[0].bank.len(), 2);
    s.verify_invariants().unwrap();
}

#[test]
fn test_cards_beyond_a_full_set_form_a_second_set() {
    let mut s = empty_table(Ruleset::Classic, 2);
    to_hand(&mut s, 0, CardKind::SlyDeal);
    to_hand(&mut s, 0, CardKind::DealBreaker);
    full_set(&mut s, 1, Color::Brown);
    let wild = to_set(&mut s, 1, Color::Brown, CardKind::RainbowWild);

    let sly: Vec<Action> = s
        .legal_actions()
        .into_iter()
        .filter(|a| matches!(a, Action::PlaySlyDeal { .. }))
        .collect();
    assert_eq!(sly.len(), 1, "only the extra card is outside the full set");

    s.step(Action::PlayDealBreaker { hand_idx: 1, target: 1, color: Color::Brown });
    assert_eq!(s.players[0].sets[Color::Brown.idx()].len(), 2);
    assert_eq!(s.players[1].sets[Color::Brown.idx()], vec![wild], "a wild added later is the loose card");
    s.verify_invariants().unwrap();
}

#[test]
fn test_two_color_wild_completes_a_rainbow_only_group() {
    let mut s = empty_table(Ruleset::Classic, 2);
    let wild = CardKind::DualWild(Color::Green, Color::DarkBlue);
    to_hand(&mut s, 0, wild);
    to_set(&mut s, 0, Color::DarkBlue, CardKind::RainbowWild);
    to_set(&mut s, 0, Color::DarkBlue, CardKind::RainbowWild);
    assert_eq!(s.players[0].complete_sets_count(&s.catalog), 0);
    let play = Action::PlayProperty { hand_idx: 0, color: Color::DarkBlue };
    assert!(s.legal_actions().contains(&play));
    s.step(play);
    assert_eq!(s.players[0].complete_sets_count(&s.catalog), 1);
}

#[test]
fn test_forced_deal_can_swap_within_a_color() {
    let mut s = empty_table(Ruleset::Classic, 2);
    to_hand(&mut s, 0, CardKind::ForcedDeal);
    let mine = to_set(&mut s, 0, Color::Red, CardKind::Property(Color::Red));
    let theirs = to_set(&mut s, 1, Color::Red, CardKind::RainbowWild);
    let swap = *s
        .legal_actions()
        .iter()
        .find(|a| matches!(a, Action::PlayForcedDeal { .. }))
        .expect("a property may be swapped for a wild on the same color");
    s.step(swap);
    assert!(s.players[0].sets.iter().any(|c| c.contains(&theirs)));
    assert!(s.players[1].sets[Color::Red.idx()].contains(&mine));
    s.verify_invariants().unwrap();
}

/// Seat 1 is one Brown card away from three sets.
fn one_brown_from_winning(ruleset: Ruleset) -> GameState {
    let mut s = empty_table(ruleset, 2);
    to_set(&mut s, 1, Color::Brown, CardKind::Property(Color::Brown));
    full_set(&mut s, 1, Color::DarkBlue);
    full_set(&mut s, 1, Color::Utility);
    s
}

#[test]
fn test_classic_win_is_immediate_on_any_turn() {
    let mut s = one_brown_from_winning(Ruleset::Classic);
    to_hand(&mut s, 0, CardKind::ForcedDeal);
    to_set(&mut s, 0, Color::Brown, CardKind::Property(Color::Brown));
    to_set(&mut s, 1, Color::Red, CardKind::Property(Color::Red));
    let swap = s
        .legal_actions()
        .into_iter()
        .find(|a| {
            matches!(a, Action::PlayForcedDeal { my_color, target_color, .. }
                if *my_color == Color::Brown && *target_color == Color::Red)
        })
        .unwrap();
    s.step(swap);
    assert_eq!(s.winner, Some(1));
}

#[test]
fn test_no_mercy_win_is_immediate_on_any_turn() {
    let mut s = one_brown_from_winning(Ruleset::NoMercy);
    to_hand(&mut s, 0, CardKind::Property(Color::Brown));
    owe(&mut s, 0, 1);
    s.step(Action::SettleDebt { hand_idx: 0, debt_idx: 0 });
    s.step(Action::PlayProperty { hand_idx: 0, color: Color::Brown });
    assert_eq!(s.active_player, 0);
    assert_eq!(s.winner, Some(1));
}

#[test]
fn test_classic_buildings_are_discarded_when_their_set_breaks() {
    let mut s = empty_table(Ruleset::Classic, 2);
    to_hand(&mut s, 0, CardKind::DebtCollector);
    full_set(&mut s, 1, Color::Green);
    let house = to_buildings(&mut s, 1, Color::Green, CardKind::House);

    s.step(Action::PlayDebtCollector { hand_idx: 0, target: 1 });
    s.step(Action::PayProp { color: Color::Green, prop_idx: 0 });
    assert!(s.legal_actions().contains(&Action::PayBuilding { color: Color::Green, bld_idx: 0 }));
    s.step(Action::PayProp { color: Color::Green, prop_idx: 0 });
    assert!(s.players[1].buildings[Color::Green.idx()].is_empty());
    assert!(s.discard_pile.contains(&house));
    s.verify_invariants().unwrap();
}

#[test]
fn test_forced_deal_may_give_from_your_own_full_set_but_not_take_from_one() {
    let mut s = empty_table(Ruleset::Classic, 2);
    to_hand(&mut s, 0, CardKind::ForcedDeal);
    full_set(&mut s, 0, Color::Brown);
    full_set(&mut s, 1, Color::DarkBlue);
    let swaps = |s: &GameState| {
        s.legal_actions()
            .iter()
            .filter(|a| matches!(a, Action::PlayForcedDeal { .. }))
            .count()
    };
    assert_eq!(swaps(&s), 0);
    to_set(&mut s, 1, Color::Red, CardKind::Property(Color::Red));
    assert_eq!(swaps(&s), 1);
}

fn blocked_debt_collector(ruleset: Ruleset, players: usize) -> GameState {
    let mut s = empty_table(ruleset, players);
    let attack = match ruleset {
        Ruleset::Classic => CardKind::DebtCollector,
        Ruleset::NoMercy => CardKind::Yoink,
    };
    to_hand(&mut s, 0, attack);
    for p in 0..players {
        to_hand(&mut s, p, CardKind::JustSayNo);
    }
    to_bank(&mut s, 1, CardKind::Money(5));
    s
}

fn attack(s: &mut GameState) {
    s.step(match s.ruleset {
        Ruleset::Classic => Action::PlayDebtCollector { hand_idx: 0, target: 1 },
        Ruleset::NoMercy => Action::PlayYoink { hand_idx: 0, target: 1 },
    });
}

#[test]
fn test_just_say_no_on_your_own_turn_uses_a_play() {
    for ruleset in [Ruleset::Classic, Ruleset::NoMercy] {
        let mut s = blocked_debt_collector(ruleset, 2);
        attack(&mut s);
        s.step(Action::PlayJsn { hand_idx: 0 });
        assert_eq!((s.decision_player(), s.plays_left), (0, 2), "blocking off-turn is free");
        s.step(Action::PlayJsn { hand_idx: 0 });
        assert_eq!(s.plays_left, 1);
        assert_eq!(s.players[0].bank.len(), 1);

        let mut s = blocked_debt_collector(ruleset, 2);
        s.plays_left = 1;
        attack(&mut s);
        s.step(Action::PlayJsn { hand_idx: 0 });
        assert!(matches!(s.decision, PendingDecision::MainTurn), "no play left to counter with");
        assert!(s.players[0].bank.is_empty());
        s.verify_invariants().unwrap();
    }
}

#[test]
fn test_just_say_no_during_a_debt_repayment_uses_the_debtors_play() {
    let mut s = empty_table(Ruleset::NoMercy, 2);
    to_hand(&mut s, 0, CardKind::Yoink);
    to_hand(&mut s, 0, CardKind::JustSayNo);
    to_bank(&mut s, 0, CardKind::Money(5));
    owe(&mut s, 0, 1);
    s.step(Action::SettleDebt { hand_idx: 0, debt_idx: 0 });
    s.step(Action::PlayYoink { hand_idx: 0, target: 0 });
    s.step(Action::PlayJsn { hand_idx: 0 });
    assert!(matches!(s.decision, PendingDecision::MainTurn));
    assert_eq!((s.active_player, s.plays_left, s.players[0].bank.len()), (0, 1, 1));
}

#[test]
fn test_any_player_may_cancel_a_just_say_no() {
    let mut s = blocked_debt_collector(Ruleset::NoMercy, 3);
    attack(&mut s);
    assert_eq!(s.decision_player(), 1);
    s.step(Action::PlayJsn { hand_idx: 0 });
    assert_eq!(s.decision_player(), 0, "the attacker answers first");
    s.step(Action::AcceptEffect);
    assert_eq!(s.decision_player(), 2);
    assert!(s.is_jsn_bystander());
    s.step(Action::PlayJsn { hand_idx: 0 });
    assert_eq!(s.decision_player(), 0, "anyone may cancel the bystander's card too");
    s.step(Action::AcceptEffect);
    assert!(s.players[1].bank.is_empty(), "the attack lands");
    s.verify_invariants().unwrap();

    let mut s = blocked_debt_collector(Ruleset::NoMercy, 3);
    attack(&mut s);
    s.step(Action::AcceptEffect);
    assert!(s.players[1].bank.is_empty(), "only the target may cancel the attack itself");
}

#[test]
fn test_printed_card_values() {
    let value = |ruleset, kind| {
        let s = GameState::new(ruleset, 2, 1);
        s.catalog.iter().find(|d| d.kind == kind).unwrap().bank_value
    };
    for (kind, printed) in [
        (CardKind::DealBreaker, 3),
        (CardKind::JustSayNo, 4),
        (CardKind::PassGoGoGo, 1),
        (CardKind::GoAgain, 1),
        (CardKind::Shack, 3),
        (CardKind::Yoink, 2),
        (CardKind::ForcedDebt, 2),
        (CardKind::Heist, 4),
        (CardKind::UnfairTrade, 4),
        (CardKind::TaxCollector, 5),
        (CardKind::MarketCrash, 4),
        (CardKind::SuperSlyDeal, 3),
        (CardKind::Repossession, 5),
        (CardKind::ToughLuck, 5),
        (CardKind::WildRent, 3),
        (CardKind::WildDoubleRent, 3),
        (CardKind::Property(Color::Utility), 2),
    ] {
        assert_eq!(value(Ruleset::NoMercy, kind), printed, "{kind:?}");
    }
    for (kind, printed) in [
        (CardKind::DealBreaker, 5),
        (CardKind::JustSayNo, 4),
        (CardKind::SlyDeal, 3),
        (CardKind::ForcedDeal, 3),
        (CardKind::DebtCollector, 3),
        (CardKind::ItsMyBirthday, 2),
        (CardKind::PassGo, 1),
        (CardKind::House, 3),
        (CardKind::Hotel, 4),
        (CardKind::DoubleTheRent, 1),
        (CardKind::WildRent, 3),
        (CardKind::Property(Color::Utility), 2),
    ] {
        assert_eq!(value(Ruleset::Classic, kind), printed, "{kind:?}");
    }
}

#[test]
fn test_end_of_turn_extras_go_to_the_discard_pile() {
    for ruleset in [Ruleset::Classic, Ruleset::NoMercy] {
        let mut s = empty_table(ruleset, 2);
        for v in [1, 1, 1, 1, 2, 2, 2, 2] {
            to_hand(&mut s, 0, CardKind::Money(v));
        }
        let discarded = s.players[0].hand[0];
        s.step(Action::EndTurn);
        s.step(Action::DiscardCard { hand_idx: 0 });
        assert_eq!(s.discard_pile, vec![discarded]);
        s.verify_invariants().unwrap();
    }
}

#[test]
fn test_paid_two_color_wild_completes_a_waiting_rainbow_wild() {
    let mut s = empty_table(Ruleset::Classic, 2);
    to_hand(&mut s, 0, CardKind::DebtCollector);
    to_set(&mut s, 0, Color::DarkBlue, CardKind::RainbowWild);
    to_set(&mut s, 1, Color::Green, CardKind::DualWild(Color::Green, Color::DarkBlue));
    s.step(Action::PlayDebtCollector { hand_idx: 0, target: 1 });
    while let PendingDecision::PayDebt { .. } = s.decision {
        let pay = s.legal_actions()[0];
        s.step(pay);
    }
    assert!(s.players[0].is_complete_set(Color::DarkBlue, &s.catalog));
    s.verify_invariants().unwrap();
}

#[test]
fn test_printed_set_sizes_and_rents() {
    let printed: [(Color, &[u8]); 10] = [
        (Color::Brown, &[1, 2]),
        (Color::LightBlue, &[1, 2, 3]),
        (Color::Pink, &[1, 2, 4]),
        (Color::Orange, &[1, 3, 5]),
        (Color::Red, &[2, 3, 6]),
        (Color::Yellow, &[2, 4, 6]),
        (Color::Green, &[2, 4, 7]),
        (Color::DarkBlue, &[3, 8]),
        (Color::Railroad, &[1, 2, 3, 4]),
        (Color::Utility, &[1, 2]),
    ];
    for ruleset in [Ruleset::Classic, Ruleset::NoMercy] {
        for (color, rents) in printed {
            assert_eq!(color.set_size(), rents.len());
            let mut s = empty_table(ruleset, 2);
            for &rent in rents {
                to_set(&mut s, 0, color, CardKind::Property(color));
                assert_eq!(s.players[0].rent_for_color(color, ruleset, &s.catalog), rent, "{color:?}");
            }
        }
    }
}

#[test]
fn test_owing_everything_includes_the_house() {
    let mut s = empty_table(Ruleset::Classic, 2);
    to_hand(&mut s, 0, CardKind::DebtCollector);
    full_set(&mut s, 1, Color::Brown);
    let house = to_buildings(&mut s, 1, Color::Brown, CardKind::House);
    s.step(Action::PlayDebtCollector { hand_idx: 0, target: 1 });
    assert_eq!(s.players[0].bank, vec![house]);
    assert_eq!(s.players[0].sets[Color::Brown.idx()].len(), 2);
    assert_eq!(s.players[1].total_properties(), 0);
    s.verify_invariants().unwrap();
}
