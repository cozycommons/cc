use std::collections::HashSet;

use tetris_engine::*;

/// Rows are listed top first. Every bag is dealt in the order of `Piece::ALL`: Z L O S I J T.
fn game(rows: &[&str]) -> GameState {
    let mut columns = [0; WIDTH];
    for (y, row) in rows.iter().rev().enumerate() {
        for (x, _) in row.bytes().enumerate().filter(|cell| cell.1 == b'#') {
            columns[x] |= 1 << y;
        }
    }
    let mut game = GameState::new(Rules::tetris_friends(), 1);
    game.board = Board::from_columns(columns);
    for piece in Piece::ALL {
        game.apply(Action::Reveal(piece)).unwrap();
    }
    game
}

fn lock(game: &mut GameState) -> LockOutcome {
    match game.apply(Action::HardDrop) {
        Ok(Transition::Locked(outcome)) => outcome,
        other => panic!("{other:?}"),
    }
}

fn receive(game: &mut GameState, lines: u16) {
    game.apply(Action::Receive { lines, hole_hint: None }).unwrap();
}

fn receive_ready(game: &mut GameState, lines: u16) {
    receive(game, lines);
    game.apply(Action::Elapse { ms: 500 }).unwrap();
}

fn pending(game: &GameState) -> Vec<(u16, u32)> {
    game.garbage.batches().map(|batch| (batch.lines, batch.grace_ms)).collect()
}

/// Computed outside this crate by a JavaScript port of the game's generator. The holes are for
/// attacks of 1 and 4 rows in turn.
#[test]
fn seeded_pieces_and_holes_match_the_game() {
    for (seed, dealt) in [
        (0, "ZSLTOJIIZTJSOLTJZLSOILSIOJZT"),
        (1, "OITJSLZOIJTZLSSOTJLZILZOISJT"),
        (1234, "LSZJIOTJIZTLSOOIJZLSTLOTJZSI"),
        (65535, "OLISJZTISZTLJOLISJZTOOSLJTIZ"),
    ] {
        let pieces: String = Dealer::new(seed).take(28).map(|p| format!("{p:?}")).collect();
        assert_eq!(pieces, dealt);
    }
    let (mut game, mut holes) = (game(&[]), String::new());
    for i in 0..24 {
        game.active = Some(ActivePiece::new(Piece::O, 0, 5));
        receive_ready(&mut game, if i % 2 == 0 { 1 } else { 4 });
        lock(&mut game);
        holes += &(0..10).find(|&x| !game.board.is_filled(x, 0)).unwrap().to_string();
        (game.board, game.garbage_rows, game.top_out) = (Board::default(), 0, None);
    }
    assert_eq!(holes, "255778874084915126100746");
}

#[test]
fn garbage_waits_out_a_speed_adjusted_grace() {
    for (speed, ms, risen) in
        [(1000, 499, 0), (1000, 500, 3), (1000, 501, 3), (1500, 333, 0), (1500, 334, 3)]
    {
        let mut game = game(&[]);
        game.rules.speed_milli = speed.try_into().unwrap();
        receive(&mut game, 3);
        game.apply(Action::Elapse { ms }).unwrap();
        assert_eq!(lock(&mut game).garbage_risen, risen, "{ms} ms at speed {speed}");
    }
}

#[test]
fn a_rise_stops_at_eight_rows_and_the_rest_waits_again() {
    for (lines, risen, left) in [(7, 7, vec![]), (8, 8, vec![]), (9, 8, vec![(1, 500)])] {
        let mut game = game(&[]);
        receive_ready(&mut game, lines);
        assert_eq!(lock(&mut game).garbage_risen, risen);
        assert_eq!(pending(&game), left);
        assert_eq!(lock(&mut game).garbage_risen, 0);
    }
}

#[test]
fn the_well_holds_twenty_garbage_rows() {
    let mut game = game(&[]);
    game.garbage_rows = 15;
    receive_ready(&mut game, 9);
    assert_eq!((lock(&mut game).garbage_risen, game.garbage_rows), (5, 20));
    game.apply(Action::Elapse { ms: 500 }).unwrap();
    assert_eq!((lock(&mut game).garbage_risen, pending(&game)), (0, vec![(4, 0)]));
    receive(&mut game, 0);
    assert_eq!(pending(&game), [(4, 500)], "a zero-line arrival restarts the clock");
}

#[test]
fn rise_if_no_clear_previews_friends_caps_without_mutating() {
    let mut game = game(&[]);
    receive(&mut game, 10);
    let before = game.key();
    assert_eq!(game.rise_if_no_clear(499), 0);
    assert_eq!(game.rise_if_no_clear(500), 8);
    assert_eq!(game.key(), before, "preview does not mutate state");

    game.garbage_rows = 15;
    assert_eq!(game.rise_if_no_clear(500), 5, "capped by the 20-row well limit");
    game.garbage_rows = 20;
    assert_eq!(game.rise_if_no_clear(500), 0);

    game.garbage_rows = 0;
    game.active = None;
    assert_eq!(game.rise_if_no_clear(500), 0, "no active piece means no lock");
}

#[test]
fn garbage_can_lift_a_stack_past_row_forty() {
    let mut game = GameState::new(Rules::tetris_friends(), 724);
    for piece in Dealer::new(723).take(10) {
        game.apply(Action::Reveal(piece)).unwrap();
    }
    let mut placed = String::new();
    for risen in [0, 0, 0, 0, 0, 0, 8, 8, 4] {
        receive_ready(&mut game, risen);
        placed += &format!("{:?}", game.active.unwrap().piece);
        game.apply(Action::RotateCw).unwrap();
        let side = if placed.len() <= 7 { Action::Left } else { Action::Right };
        while game.apply(side) == Ok(Transition::Done) {}
        assert_eq!(u16::from(lock(&mut game).garbage_risen), risen);
    }
    let height = game.board.columns().map(|column| 64 - column.leading_zeros()).into_iter().max();
    assert_eq!((placed.as_str(), height, game.top_out), ("TZLJOSIJZ", Some(41), None));
    game.apply(Action::RotateCcw).unwrap();
    let next = game.active.unwrap();
    assert_eq!((next.piece, next.cells().map(|cell| cell.0)), (Piece::I, [4; 4]));
    let clear = lock(&mut game);
    assert_eq!((clear.lines, clear.attack, game.garbage_rows), (4, 4, 16));
}

#[test]
fn only_filled_cells_leaving_row_sixty_three_overflow() {
    let mut board = Board::from_columns([1 << 62; WIDTH]);
    assert!(!board.raise(0, 0) && !board.raise(1, 1));
    assert_eq!((board.columns()[0], board.columns()[1]), (1 << 63, 1 << 63 | 1));
    assert!(board.clone().raise(1, 1));
    assert_eq!((board.clear_full_rows(), board.columns()[1]), (1 << 63, 1));
}

#[test]
fn only_an_empty_hold_takes_a_preview() {
    let mut game = game(&[]);
    let mut hold = || {
        let result = game.apply(Action::Hold).unwrap();
        (result, game.active.unwrap().piece, game.hold, game.queue.len())
    };
    assert_eq!(hold(), (Transition::Done, Piece::L, Some(Piece::Z), 5));
    assert_eq!(hold(), (Transition::Blocked, Piece::L, Some(Piece::Z), 5));
    lock(&mut game);
    game.active = game.active.unwrap().moved(&game.board, 1, -3);
    game.hold = Some(Piece::O);
    game.apply(Action::Hold).unwrap();
    assert_eq!(game.active, Some(ActivePiece::new(Piece::O, 4, 19)));
    assert_eq!((game.hold, game.queue.len()), (Some(Piece::O), 4));
}

#[test]
fn t_spins_need_three_corners_and_the_fifth_kick_upgrades_minis() {
    let rows = ["....#.....", "..........", "...#.#....", "..........", "...#......"];
    let board = game(&rows).board;
    let mini = ActivePiece::new(Piece::T, 4, 1).rotated(&board, true).unwrap();
    let kicked = ActivePiece::new(Piece::T, 5, 3).rotated(&board, true).unwrap();
    assert_eq!((kicked.cells(), mini.spin, kicked.spin), (mini.cells(), Spin::Mini, Spin::Full));
    let turned = kicked.rotated(&board, true).unwrap();
    assert_eq!((turned.x, turned.y, turned.spin), (4, 1, Spin::Full));
    assert_eq!(kicked.rotated(&Board::default(), true).unwrap().spin, Spin::None);
}

#[test]
fn attacks_match_the_friends_table() {
    let bonuses = [0, 1, 1, 2, 2, 3, 3, 4, 4, 4];
    for (spin, table) in [
        (Spin::None, vec![(0, 0), (1, 1), (2, 2), (4, 6)]),
        (Spin::Mini, vec![(1, 2), (0, 0), (6, 9)]),
        (Spin::Full, vec![(2, 3), (4, 6), (6, 9)]),
    ] {
        for (combo, bonus) in (0..).zip(bonuses) {
            for (lines, &(plain, chained)) in (1..).zip(&table) {
                assert_eq!(friends_attack(lines, spin, false, combo, false), plain + bonus);
                assert_eq!(friends_attack(lines, spin, true, combo, true), chained + bonus + 10);
            }
            assert_eq!(friends_attack(0, spin, true, combo, true), 0);
        }
    }
    let mut game = game(&["####..####"; 2]);
    game.active = Some(ActivePiece::new(Piece::O, 4, 19));
    let clear = lock(&mut game);
    assert_eq!((clear.perfect_clear, clear.attack, clear.sent), (true, 11, 11));
}

#[test]
fn every_field_that_changes_the_future_changes_the_key() {
    let mut base = game(&[]);
    receive(&mut base, 4);
    let edits: [fn(&mut GameState); 18] = [
        |_| {},
        |g| g.board.place(&[(0, 0), (1, 0), (2, 0), (3, 0)]),
        |g| g.active = g.active.unwrap().moved(&g.board, 1, 0),
        |g| g.active.as_mut().unwrap().spin = Spin::Mini,
        |g| g.active.as_mut().unwrap().fifth_kick = true,
        |g| g.hold = Some(Piece::I),
        |g| g.hold_available = false,
        |g| g.queue.push_back(Piece::I),
        |g| g.queue_cursor += 1,
        |g| g.bag.reveal(Piece::I).unwrap(),
        |g| g.combo = 0,
        |g| g.b2b = 1,
        |g| g.surge_charge = 1,
        |g| g.opener_pieces_placed = 1,
        |g| receive(g, 1),
        |g| assert!(g.apply(Action::Elapse { ms: 1 }).is_ok()),
        |g| g.garbage_rows = 1,
        |g| g.rules.ruleset_version = 2,
    ];
    let keys = edits.map(|edit| {
        let mut game = base.clone();
        edit(&mut game);
        game.key()
    });
    assert_eq!(keys[0], base.key());
    assert_eq!(HashSet::from(keys).len(), edits.len());
}

#[test]
fn rejected_actions_change_nothing() {
    let mut game = game(&[]);
    let before = game.key();
    assert_eq!(game.apply(Action::Rotate180), Err(RuleError::No180));
    let bad_hole = Action::Receive { lines: 1, hole_hint: Some(10) };
    assert_eq!(game.apply(bad_hole), Err(RuleError::HoleOutOfRange(10)));
    assert_eq!(game.key(), before);
    let mut league = GameState::new(Rules::tetrio_league(1), 1);
    let unsupported = Err(RuleError::UnsupportedRuleset(Ruleset::TetrioLeague, 1));
    assert_eq!(league.apply(Action::Reveal(Piece::T)), unsupported);
}
