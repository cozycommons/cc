//! TETRA LEAGUE Season 2, against numbers from the game's published tables and option values.

mod corpus;

use std::collections::{HashMap, HashSet};

use corpus::{forced, with_active, T_DOUBLE};
use tetris_engine::wasm::{explain_move_json, search_json};
use tetris_engine::*;

/// Rows are listed top first. The queue is Z L O S I J T with Z active, and the opener is over.
fn league(rows: &[&str]) -> GameState {
    let mut game = GameState::new(Rules::tetrio_league(2), 1);
    game.board = corpus::game(rows, 1).board;
    for piece in Piece::ALL {
        game.apply(Action::Reveal(piece)).unwrap();
    }
    game.opener_pieces_placed = 14;
    game
}

fn lock(game: &mut GameState) -> LockOutcome {
    match game.apply(Action::HardDrop) {
        Ok(Transition::Locked(outcome)) => outcome,
        other => panic!("{other:?}"),
    }
}

fn upright_i() -> ActivePiece {
    ActivePiece { rotation: Rotation::East, ..ActivePiece::new(Piece::I, 9, 2) }
}

/// Clears `lines` rows at once with an upright I at the right wall. The well is not empty after.
fn clear(game: &mut GameState, lines: usize, spin: Spin) -> LockOutcome {
    let rows: Vec<&str> = std::iter::once("#.........").chain(vec!["#########."; lines]).collect();
    game.board = corpus::game(&rows, 1).board;
    game.active = Some(ActivePiece { spin, ..upright_i() });
    let outcome = lock(game);
    assert_eq!(usize::from(outcome.lines), lines);
    outcome
}

fn receive(game: &mut GameState, lines: u16, hole_hint: Option<u8>) {
    game.apply(Action::Receive { lines, hole_hint }).unwrap();
}

fn pending(game: &GameState) -> Vec<(u16, u32)> {
    game.garbage.batches().map(|batch| (batch.lines, batch.grace_ms)).collect()
}

/// Messy wells of every height up to 16, half of them mostly full and half mostly empty.
fn messy(count: u32) -> impl Iterator<Item = Board> {
    let mut rng = TapRng::new(99);
    (0..count).map(move |index| {
        let height = rng.draw() % 17;
        let mut noise = || rng.draw() | rng.draw() << 11;
        let mut board = Board::from_columns(std::array::from_fn(|_| {
            let cells = if index % 2 == 0 { noise() | noise() } else { noise() & noise() };
            u64::from(cells) & ((1 << height) - 1)
        }));
        board.clear_full_rows();
        board
    })
}

type Kicks = &'static [(&'static str, &'static [(i8, i8)])];

/// As the game lists them: facings 0 to 3 clockwise and y pointing down.
const JLSTZ: Kicks = &[
    ("01 21", &[(-1, 0), (-1, -1), (0, 2), (-1, 2)]),
    ("10 12", &[(1, 0), (1, 1), (0, -2), (1, -2)]),
    ("23 03", &[(1, 0), (1, -1), (0, 2), (1, 2)]),
    ("32 30", &[(-1, 0), (-1, 1), (0, -2), (-1, -2)]),
    ("02", &[(0, -1), (1, -1), (-1, -1), (1, 0), (-1, 0)]),
    ("13", &[(1, 0), (1, -2), (1, -1), (0, -2), (0, -1)]),
    ("20", &[(0, 1), (-1, 1), (1, 1), (-1, 0), (1, 0)]),
    ("31", &[(-1, 0), (-1, -2), (-1, -1), (0, -2), (0, -1)]),
];
const I: Kicks = &[
    ("01", &[(1, 0), (-2, 0), (-2, 1), (1, -2)]),
    ("10", &[(-1, 0), (2, 0), (-1, 2), (2, -1)]),
    ("12", &[(-1, 0), (2, 0), (-1, -2), (2, 1)]),
    ("21", &[(-2, 0), (1, 0), (-2, -1), (1, 2)]),
    ("23", &[(2, 0), (-1, 0), (2, -1), (-1, 2)]),
    ("32", &[(1, 0), (-2, 0), (1, -2), (-2, 1)]),
    ("30", &[(1, 0), (-2, 0), (1, 2), (-2, -1)]),
    ("03", &[(-1, 0), (2, 0), (2, 1), (-1, -2)]),
    ("02", &[(0, -1)]),
    ("13", &[(1, 0)]),
    ("20", &[(0, 1)]),
    ("31", &[(-1, 0)]),
];

type Shape = Vec<(i8, i8)>;

/// The filled cells of a piece's box, turned like a picture, with y pointing down.
fn turned_box(piece: Piece, facing: usize) -> Shape {
    let (size, picture) = match piece {
        Piece::I => (4, "....####"),
        Piece::J => (3, "#..###"),
        Piece::L => (3, "..####"),
        Piece::S => (3, ".####."),
        Piece::T => (3, ".#.###"),
        Piece::Z => (3, "##..##"),
        Piece::O => unreachable!(),
    };
    let cells = picture.bytes().enumerate().filter(|cell| cell.1 == b'#');
    let cells = cells.map(|(i, _)| (i as i8 % size, i as i8 / size));
    cells.map(|cell| (0..facing).fold(cell, |(x, y), _| (size - 1 - y, x))).collect()
}

/// A separate implementation built on boxes: the kick used, the cells and the spin.
fn oracle_turn(board: &Board, pose: &ActivePiece, turns: usize) -> Option<(usize, Shape, Spin)> {
    let (from, to) = (pose.rotation as usize, (pose.rotation as usize + turns) % 4);
    let shape = turned_box(pose.piece, from);
    let corner = |cells: &[(i8, i8)], pick: fn(i8, i8) -> i8, y: bool| {
        cells.iter().map(|c| if y { c.1 } else { c.0 }).reduce(pick).unwrap()
    };
    let left = corner(&pose.cells(), i8::min, false) - corner(&shape, i8::min, false);
    let top = corner(&pose.cells(), i8::max, true) + corner(&shape, i8::min, true);
    let table = if pose.piece == Piece::I { I } else { JLSTZ };
    let kicks = table.iter().find(|row| row.0.contains(&format!("{from}{to}"))).unwrap().1;
    let free = |cells: &[(i8, i8)]| cells.iter().all(|&(x, y)| !board.is_filled(x, y));
    std::iter::once(&(0, 0)).chain(kicks).enumerate().find_map(|(index, &(dx, dy))| {
        let at = |(x, y): (i8, i8)| (left + dx + x, top - dy - y);
        let mut cells: Shape = turned_box(pose.piece, to).into_iter().map(at).collect();
        free(&cells).then(|| {
            let shifted = |dx, dy| cells.iter().map(|c| (c.0 + dx, c.1 + dy)).collect::<Vec<_>>();
            let stuck =
                [(0, 1), (0, -1), (1, 0), (-1, 0)].iter().all(|d| !free(&shifted(d.0, d.1)));
            // Clockwise from the top left, so a T facing `to` has corners `to` and `to + 1` ahead.
            let corners = [(0, 0), (2, 0), (2, 2), (0, 2)].map(|c| !free(&[at(c)]));
            let three = pose.piece == Piece::T && corners.iter().filter(|f| **f).count() >= 3;
            let ahead = corners[to] && corners[(to + 1) % 4];
            let twist = turns != 2 && matches!((dx, dy), (1 | -1, 2));
            let spin = match (three, ahead || twist, stuck) {
                (true, true, _) => Spin::Full,
                (true, ..) | (.., true) => Spin::Mini,
                _ => Spin::None,
            };
            cells.sort_unstable();
            (index, cells, spin)
        })
    })
}

#[test]
fn every_kick_and_spin_matches_the_published_tables() {
    let mut used: HashMap<(bool, i16, usize), [u32; 7]> = HashMap::new();
    let mut spins = HashMap::new();
    for board in messy(400) {
        for piece in Piece::ALL.into_iter().filter(|&piece| piece != Piece::O) {
            for at in 0..4 * 180i16 {
                let mut pose = ActivePiece::new(piece, (at / 4 % 10) as i8, (at / 40) as i8);
                pose.rotation = (0..at % 4).fold(pose.rotation, |r, _| r.turned(true));
                if !board.fits(&pose.cells()) {
                    continue;
                }
                for quarters in 1..4 {
                    let expected = oracle_turn(&board, &pose, quarters);
                    let turned = pose.rotated_srs_plus(&board, quarters as u8);
                    let count = used.entry((piece == Piece::I, at % 4, quarters)).or_default();
                    count[expected.as_ref().map_or(6, |found| found.0)] += 1;
                    let expected = expected.map(|(_, cells, spin)| (cells, spin));
                    if let Some((_, spin)) = &expected {
                        *spins.entry((piece, *spin)).or_insert(0) += 1;
                    }
                    let turned = turned.map(|next| (next.shape().to_vec(), next.spin));
                    assert_eq!(turned, expected, "{pose:?} by {quarters} in {board:?}");
                }
            }
        }
    }
    assert!(used.values().any(|count| count[6] > 0), "some turns fail");
    for ((is_i, from, quarters), count) in used {
        let kicks = if quarters == 2 { [5, 1][usize::from(is_i)] } else { 4 };
        assert!(count[..=kicks].iter().all(|n| *n > 0), "{is_i} {from} {quarters}: {count:?}");
    }
    // None and Mini for six pieces, and Full for the T.
    assert!(spins.len() == 13 && spins.values().all(|count| *count > 100), "{spins:?}");
}

/// Floods the kernel one input at a time: the shortest inputs for each distinct result.
fn flood(state: &GameState, inputs: &[Action]) -> HashMap<(TranspositionKey, Spin), usize> {
    let mut found = HashMap::new();
    let mut poses = vec![(state.clone(), 1)];
    let mut seen = HashSet::from([state.active]);
    let mut at = 0;
    while let Some((start, length)) = poses.get(at).cloned() {
        for &input in inputs {
            let mut next = start.clone();
            next.apply(input).unwrap();
            if seen.insert(next.active) {
                poses.push((next, length + 1));
            }
        }
        let mut after = start;
        let outcome = lock(&mut after);
        found.entry((after.key(), outcome.spin)).or_insert(length);
        at += 1;
    }
    found
}

const INPUTS: [Action; 6] = {
    use Action::*;
    [Left, Right, SoftDrop, RotateCw, RotateCcw, Rotate180]
};

#[test]
fn placements_are_complete_shortest_and_replay_exactly() {
    let (mut replayed, mut half_turns, mut only_180) = (0, 0, 0);
    for (index, board) in messy(140).enumerate() {
        let mut state = with_active(league(&[]), Piece::ALL[index % 7]);
        (state.board, state.hold_available) = (board, false);
        let expected = flood(&state, &INPUTS);
        let quarter_turns = flood(&state, &INPUTS[..5]);
        only_180 += expected.keys().filter(|key| !quarter_turns.contains_key(key)).count();
        let mut found = HashMap::new();
        for Placement { choice, path } in placements(&state) {
            let mut after = state.clone();
            for &input in &path[..path.len() - 1] {
                assert_eq!(after.apply(input), Ok(Transition::Done), "wasted input");
            }
            let outcome = lock(&mut after);
            assert_eq!(outcome.spin, choice.piece.spin);
            assert_eq!(choice.play(&state, 0), Some((after.clone(), outcome)));
            assert_eq!(found.insert((after.key(), outcome.spin), path.len()), None, "twice");
            half_turns += usize::from(path.contains(&Action::Rotate180));
            replayed += 1;
        }
        assert!(found == expected, "{} found, {} expected", found.len(), expected.len());

        let start = state.active.unwrap();
        let key = |piece: ActivePiece| (piece.shape(), piece.spin);
        let slow = Reach::explore_with(&state.rules, &state.board, start);
        let fast = Reach::landings_with(&state.rules, &state.board, start);
        let slow: HashSet<_> = slow.landings().map(key).collect();
        assert_eq!(slow, fast.into_iter().map(key).collect());
    }
    assert!(replayed > 4000 && half_turns > 500 && only_180 > 50);
}

#[test]
fn only_a_half_turn_reaches_this_slot() {
    let rows = [".........#", "....#.....", ".......#..", "...#......", "..#.....#."];
    let mut state = with_active(league(&rows), Piece::T);
    state.hold_available = false;
    let slot = ActivePiece { rotation: Rotation::West, ..ActivePiece::new(Piece::T, 9, 1) };
    let reached = placements(&state).into_iter().find(|p| p.choice.piece == slot).unwrap();
    assert_eq!(reached.path.iter().filter(|input| **input == Action::Rotate180).count(), 1);
    let (after, outcome) = reached.choice.play(&state, 0).unwrap();
    assert!(!flood(&state, &INPUTS[..5]).contains_key(&(after.key(), outcome.spin)));
    state.rules = Rules::tetris_friends();
    assert!(placements(&state).iter().all(|p| p.choice.piece.shape() != slot.shape()));
}

#[test]
fn an_o_that_spawned_stuck_can_spin() {
    let (mut state, o) = (league(&[]), ActivePiece::new(Piece::O, 4, 21));
    let (side, stem) = (3 << 21, 1 << 20 | 1 << 23);
    state.board = Board::from_columns([side, side, side, side, stem, 0, side, side, side, side]);
    state.active = Some(o);
    (state.hold_available, state.b2b, state.surge_charge) = (false, 5, 4);
    let found = placements(&state);
    assert_eq!((found.len(), flood(&state, &INPUTS).len()), (2, 2), "a plain drop and a spin");
    let spin = found.iter().find(|p| p.choice.piece.spin == Spin::Mini).unwrap();
    let (after, outcome) = spin.choice.play(&state, 0).unwrap();
    assert_eq!((outcome.lines, outcome.back_to_back, outcome.surge), (2, true, 0));
    assert_eq!((spin.path.len(), after.b2b, after.surge_charge), (2, 6, 5));

    let played = Move { hold: false, piece: o.rotated_srs_plus(&state.board, 2).unwrap() };
    let config = SearchConfig { depth: 1, extension: 0, ..SearchConfig::default() };
    let explain =
        |game: &GameState| explain_move(game, &played, &config, RankTier::BA, &mut || false);
    assert_eq!(explain(&state).unwrap().played_line[0].outcome, outcome);
    state.rules = Rules::tetris_friends();
    assert_eq!(placements(&state).len(), 1);
    assert_eq!(explain(&state), Err(ExplainError::IllegalMove));
}

#[test]
fn queued_garbage_is_dangerous_above_twenty_rows() {
    let measure = |rules, lines| {
        let mut state = league(&["#########."; 20]);
        (state.rules, state.garbage_rows) = (rules, 20);
        receive(&mut state, lines, Some(9));
        let played = placements(&state)[0].choice;
        let config = SearchConfig { depth: 1, ms_per_piece: 0, ..SearchConfig::default() };
        let report = explain_move(&state, &played, &config, RankTier::SSU, &mut || false).unwrap();
        let fact = report.proven_facts.iter().find(|fact| fact.kind == FactKind::PeakHeight);
        let danger = evaluate(&state, Earned::default()).counts.nonlinear_height_danger;
        (danger, fact.unwrap().before)
    };
    let [none, eight, twelve] = [0, 8, 12].map(|lines| measure(Rules::tetrio_league(2), lines));
    assert!(none.0 < eight.0 && eight.0 < twelve.0, "{none:?} {eight:?} {twelve:?}");
    assert_eq!([none.1, eight.1, twelve.1], [20, 28, 32]);
    assert_eq!([0, 8].map(|lines| measure(Rules::tetris_friends(), lines)), [none; 2]);
}

#[test]
fn attacks_match_the_season_2_table() {
    let plain = [0.0, 1.0, 2.0, 4.0];
    for (spin, table) in
        [(Spin::None, &plain[..]), (Spin::Mini, &plain), (Spin::Full, &[2.0, 4.0, 6.0])]
    {
        for (lines, base) in (1..).zip(table) {
            for (b2b, combo) in (0..120).map(|i| (i % 2 == 1, i / 2)) {
                let steps = f64::from(combo);
                let scaled = (base + f64::from(u8::from(b2b))) * (1.0 + 0.25 * steps);
                let least = if combo > 1 { (1.0 + 1.25 * steps).ln() } else { 0.0 };
                let expected = scaled.max(least).floor() as u16;
                assert_eq!(league_attack(lines, spin, b2b, combo, false), expected);
                let bonus = u16::from(spin != Spin::None || lines == 4);
                assert_eq!(league_attack(lines, spin, b2b, combo, true), expected + bonus);
            }
        }
        assert_eq!(league_attack(0, spin, true, 9, true), 0);
    }
    let quads = [0, 1, 2, 3, 4].map(|combo| league_attack(4, Spin::None, false, combo, false));
    assert_eq!(quads, [4, 5, 6, 7, 8]);

    let mut game = league(&[]);
    let singles = [(); 7].map(|()| clear(&mut game, 1, Spin::None).attack);
    assert_eq!((singles, game.combo), ([0, 0, 1, 1, 1, 1, 2], 6));
    game.combo = -1;
    game.garbage_rows = 1;
    let dug = clear(&mut game, 4, Spin::None);
    assert_eq!((dug.attack, game.garbage_rows), (5, 0), "a Quad through garbage sends one more");
}

#[test]
fn a_back_to_back_chain_stores_a_surge_and_breaking_it_sends_it() {
    let mut game = league(&[]);
    let mut seen = Vec::new();
    for spin in [Spin::None, Spin::Mini, Spin::None, Spin::None, Spin::None, Spin::None] {
        game.combo = -1;
        let quad = clear(&mut game, 4, spin);
        assert_eq!((quad.surge, quad.back_to_back), (0, game.b2b > 1));
        seen.push((quad.attack, game.b2b_level(), game.surge_charge));
    }
    assert_eq!(seen, [(4, 0, 0), (5, 1, 0), (5, 2, 0), (5, 3, 0), (5, 4, 4), (5, 5, 5)]);

    let mut idle = game.clone();
    idle.active = Some(ActivePiece::new(Piece::O, 4, 10));
    assert_eq!((lock(&mut idle).attack, idle.surge_charge), (0, 5), "only a clear breaks a chain");

    let mut mini = game.clone();
    mini.combo = -1;
    let clear_mini = clear(&mut mini, 1, Spin::Mini);
    assert_eq!((clear_mini.attack, clear_mini.surge, mini.surge_charge), (1, 0, 6));

    game.combo = -1;
    receive(&mut game, 3, Some(0));
    let broken = clear(&mut game, 2, Spin::None);
    assert_eq!((broken.surge, broken.attack, broken.sent), (5, 6, 3));
    assert_eq!((broken.packets, broken.cancelled()), ([0, 1, 1, 1, 0], 3));
    assert_eq!((game.b2b, game.surge_charge, pending(&game)), (0, 0, vec![]));
    assert_eq!(clear(&mut game, 1, Spin::None).surge, 0, "a surge is sent once");

    let surges = [4, 5, 6, 7, 21].map(|b2b| split_surge(league_surge(b2b)));
    assert_eq!(surges, [[0; 3], [1, 1, 2], [2, 2, 1], [2, 2, 2], [7, 7, 6]]);
}

#[test]
fn a_perfect_clear_sends_five_more_and_extends_the_chain() {
    for (b2b, attack) in [(0, 9), (1, 10)] {
        let mut game = league(&["#########."; 4]);
        (game.active, game.b2b) = (Some(upright_i()), b2b);
        let clear = lock(&mut game);
        assert_eq!((clear.perfect_clear, clear.attack, game.b2b), (true, attack, b2b + 1));
        assert_eq!(clear.packets, [0, 0, 0, attack - 5, 5]);
    }
    let mut game = league(&[]);
    game.board = Board::from_columns([1, 1, 1, 0, 0, 0, 0, 1, 1, 1]);
    (game.active, game.b2b, game.surge_charge) = (Some(ActivePiece::new(Piece::I, 4, 0)), 5, 4);
    let single = lock(&mut game);
    assert_eq!((single.attack, single.surge), (6, 0), "a plain perfect clear keeps the surge");
    assert_eq!((game.b2b, game.surge_charge), (6, 5));
}

#[test]
fn the_opener_cancels_double_until_the_fourteenth_piece() {
    let quad = |placed, sent: usize, incoming| {
        let mut game = league(&[]);
        game.opener_pieces_placed = 0;
        for _ in 0..sent {
            (game.combo, game.b2b) = (-1, 0);
            assert_eq!(clear(&mut game, 4, Spin::None).sent, 4);
        }
        (game.combo, game.b2b, game.opener_pieces_placed) = (-1, 0, placed);
        receive(&mut game, incoming, None);
        let quad = clear(&mut game, 4, Spin::None);
        assert_eq!(quad.cancelled(), incoming - game.garbage.lines() as u16);
        assert_eq!(game.opener_pieces_placed, (placed + 1).min(14));
        (quad.sent, quad.opener_cancelled, game.garbage.lines())
    };
    assert_eq!(quad(0, 0, 3), (1, 0, 0));
    assert_eq!(quad(0, 0, 6), (0, 2, 0));
    assert_eq!(quad(0, 0, 10), (0, 4, 2));
    assert_eq!(quad(13, 0, 10), (0, 4, 2));
    assert_eq!(quad(14, 0, 10), (0, 0, 6));
    assert_eq!(quad(3, 2, 8), (0, 4, 0), "as much queued as sent");
    assert_eq!(quad(3, 2, 7), (0, 0, 3), "less queued than sent");
}

#[test]
fn garbage_travels_on_its_own_clock_and_rises_eight_rows_at_a_time() {
    let drop_o = |game: &mut GameState, x| {
        game.active = Some(ActivePiece::new(Piece::O, x, 18));
        lock(game).garbage_risen
    };
    let wait = |game: &mut GameState, ms| game.apply(Action::Elapse { ms }).unwrap();
    let mut game = league(&[]);
    receive(&mut game, 2, None);
    wait(&mut game, 200);
    receive(&mut game, 3, None);
    wait(&mut game, 133);
    assert_eq!(drop_o(&mut game, 0), 0);
    wait(&mut game, 1);
    assert_eq!((drop_o(&mut game, 0), pending(&game)), (2, vec![(3, 200)]));

    let mut game = league(&[]);
    game.garbage_rows = 15;
    receive(&mut game, 12, None);
    wait(&mut game, 334);
    let mut blocked = game.clone();
    assert_eq!((clear(&mut blocked, 1, Spin::None).garbage_risen, pending(&blocked)[0].0), (0, 12));
    assert_eq!((drop_o(&mut game, 0), game.garbage_rows), (8, 23), "no limit of 20 rows");
    assert_eq!((pending(&game), drop_o(&mut game, 2)), (vec![(4, 0)], 4), "no second wait");
    let holes = (0..10).filter(|&x| (0..12).all(|y| !game.board.is_filled(x, y)));
    assert_eq!(holes.count(), 1, "one attack has one hole");
}

#[test]
fn a_clear_lets_the_next_piece_appear_above_the_stack() {
    let tower = |column_eight| {
        let middle = (1 << 23) - 1;
        let columns = [1, 1, 1, middle, middle, middle, middle, 1, column_eight, 0];
        let mut game = league(&[]);
        (game.board, game.active) = (Board::from_columns(columns), Some(upright_i()));
        game
    };
    let (mut saved, mut lost) = (tower(1), tower(0));
    let outcome = lock(&mut saved);
    assert_eq!((outcome.lines, outcome.clutch, saved.top_out), (1, true, None));
    assert_eq!(saved.active, Some(ActivePiece::new(Piece::L, 4, 22)));
    saved.apply(Action::Hold).unwrap();
    assert_eq!((saved.active.unwrap().y, saved.top_out), (22, None), "a hold is saved as well");
    assert_eq!((lock(&mut lost).clutch, lost.top_out), (false, Some(TopOut::BlockOut)));

    let mut side = league(&[]);
    assert_eq!(side.active, Some(ActivePiece::new(Piece::Z, 4, 21)));
    let tall = (1 << 22) - 1;
    side.board = Board::from_columns([tall, tall, 0, 0, 0, 0, 0, 0, 0, 0]);
    side.active = Some(ActivePiece::new(Piece::O, 0, 22));
    assert_eq!((lock(&mut side).clutch, side.top_out), (false, None), "there is no lock out");
}

#[test]
fn the_search_plays_league_without_hidden_information() {
    let config = SearchConfig { depth: 3, width: 40, ..SearchConfig::default() };
    let search = |seed| {
        let mut state = forced(&T_DOUBLE, Piece::T);
        (state.rules, state.opener_pieces_placed) = (Rules::tetrio_league(2), 14);
        state.garbage = GarbageQueue::new(seed);
        receive(&mut state, 12, None);
        state.apply(Action::Elapse { ms: 334 }).unwrap();
        (search(&state, &config, &mut || false).unwrap(), state)
    };
    let (report, state) = search(1);
    assert_eq!(report, search(4321).0);
    let (_, outcome) = report.moves[0].placement.choice.play(&state, 0).unwrap();
    assert_eq!((outcome.spin, outcome.lines, outcome.attack), (Spin::Full, 2, 4));
}

#[test]
fn json_callers_can_choose_the_ruleset() {
    let ask = |ruleset: &str| {
        let well = "#########.";
        let rows = serde_json::json!(["#######...", well, well, well, well]);
        let rest = r#""queue":["I","O","S","Z","T"],"hold_available":false,"b2b":1"#;
        let played = r#"{"piece":"J","x":8,"y":5,"rotation":"south"}"#;
        format!(
            r#"{{"state":{{{ruleset},"board":{rows},"active":"J",{rest}}},"played":{played},
            "config":{{"depth":2,"width":40}},"rank":"BA"}}"#
        )
    };
    let season_2 = r#""ruleset":"tetrio_league","ruleset_version":2"#;
    let explained = explain_move_json(&ask(season_2));
    assert!(explained.contains("a Quad worth 5 lines, not 4"), "{explained}");
    let friends = explain_move_json(&ask(r#""ruleset":"tetris_friends""#));
    assert!(friends.contains("a Quad worth 6 lines, not 4"), "{friends}");

    for (ruleset, problem) in [
        (r#""ruleset":"tetrio_league""#, "unsupported ruleset"),
        (r#""ruleset":"tetrio_league","ruleset_version":1"#, "unsupported ruleset"),
        (r#""ruleset":"tetris_friends","pieces_placed":3"#, "for tetrio_league"),
        (&format!(r#"{season_2},"speed_milli":1500"#), "for tetris_friends"),
        (&format!(r#"{season_2},"combo":1001"#), "too high"),
    ] {
        let reply = search_json(&ask(ruleset));
        assert!(reply.starts_with(r#"{"error":"#) && reply.contains(problem), "{reply}");
    }
}
