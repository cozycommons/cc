//! TETRA LEAGUE Season 2, against numbers from the game's published tables and option values.

mod corpus;

use std::collections::{HashMap, HashSet};

use corpus::{forced, with_active, T_DOUBLE};
use serde_json::{json, Value};
use tetris_engine::wasm::{explain_move_json, play_json, search_json};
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

fn ask(call: fn(&str) -> String, request: &Value) -> Result<Value, String> {
    let mut reply: Value = serde_json::from_str(&call(&request.to_string())).unwrap();
    match reply["error"].as_str() {
        Some(error) => Err(error.into()),
        None => Ok(reply["ok"].take()),
    }
}

fn play(state: &Value, inputs: &[&str]) -> Value {
    ask(play_json, &json!({"state": state, "inputs": inputs})).unwrap()
}

fn season_2(board: &[&str], queue: &str, more: Value) -> Value {
    let queue: Vec<String> = queue.chars().map(String::from).collect();
    let mut state = json!({
        "ruleset": "tetrio_league", "ruleset_version": 2, "board": board, "active": queue[0],
        "queue": queue[1..], "pieces_placed": 14,
    });
    state.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
    state
}

/// Why the best move beats this one, for `rank`, with the topics and facts of the report.
fn explained(state: &Value, played: &Value, rank: &str) -> (Value, Vec<(String, String)>) {
    let config = json!({"depth": 3, "width": 60, "extension": 1});
    let request = json!({"state": state, "played": played, "rank": rank, "config": config});
    let report = ask(explain_move_json, &request).unwrap();
    let said = std::iter::once(&report["headline"]).chain(report["bullets"].as_array().unwrap());
    let text = |value: &Value| value.as_str().unwrap().to_owned();
    let said = said.map(|reason| (text(&reason["topic"]), text(&reason["text"]))).collect();
    (report, said)
}

const HALF_TURN_SLOT: [&str; 5] =
    [".........#", "....#.....", ".......#..", "...#......", "..#.....#."];

#[test]
fn json_play_steers_with_ordered_inputs_and_previews_the_landing() {
    let state = season_2(&HALF_TURN_SLOT, "TOSZLJI", json!({}));
    let spawn = play(&state, &[]);
    assert_eq!(
        spawn["active"],
        json!({"piece": "T", "rotation": "north", "x": 4, "y": 21,
        "spin": "none", "fifth_kick": false})
    );
    assert_eq!(spawn["landing"], json!([[3, 4], [4, 4], [5, 4], [4, 5]]));
    assert_eq!(
        (&spawn["blocked"], &spawn["lock"], &spawn["top_out"]),
        (&json!(false), &Value::Null, &Value::Null)
    );
    assert_ne!(play(&state, &["left", "rotate_cw"])["cells"], spawn["cells"]);
    assert_eq!(play(&state, &["rotate180"])["active"]["rotation"], "south");

    let wall = play(&state, &["left"; 9]);
    assert_eq!((&wall["blocked"], &wall["active"]["x"]), (&json!(true), &json!(1)));
    assert_eq!(play(&state, &["left", "left", "left"])["active"], wall["active"]);
    let held = play(&state, &["hold"]);
    assert_eq!((&held["held"], &held["active"]["piece"]), (&json!(true), &json!("O")));
    let twice = play(&state, &["hold", "hold"]);
    assert_eq!((&twice["held"], &twice["blocked"]), (&json!(true), &json!(true)));
    let last = play(&season_2(&[], "T", json!({})), &["hold"]);
    assert_eq!((&last["held"], &last["blocked"]), (&json!(false), &json!(true)), "nothing to swap");

    let request = |inputs: Value| ask(play_json, &json!({"state": state, "inputs": inputs}));
    for (inputs, problem) in [
        (json!(["hard_drop", "left"]), "inputs after"),
        (json!([{"receive": {"lines": 4, "hole_hint": 1}}]), "only a player's inputs"),
        (json!([{"elapse": {"ms": 9}}]), "only a player's inputs"),
        (json!([{"reveal": "I"}]), "only a player's inputs"),
        (json!(["jump"]), "unknown variant"),
        (json!(vec!["left"; 2049]), "more than 2048 inputs"),
    ] {
        let error = request(inputs).unwrap_err();
        assert!(error.contains(problem), "{error}");
    }
    assert!(request(json!(vec!["left"; 2048])).is_ok());

    for (key, value, problem) in [
        ("ruleset_version", json!(1), "unsupported ruleset"),
        ("ruleset_version", Value::Null, "unsupported ruleset"),
        ("speed_milli", json!(1500), "for tetris_friends"),
        ("active", Value::Null, "active is missing"),
    ] {
        let mut state = state.clone();
        state[key] = value;
        let error = ask(play_json, &json!({"state": state})).unwrap_err();
        assert!(error.contains(problem), "{error}");
    }
}

#[test]
fn json_play_reaches_the_slot_that_needs_a_half_turn() {
    let state = season_2(&HALF_TURN_SLOT, "TOSZLJI", json!({"hold_available": false}));
    let moves = ask(search_json, &json!({"state": state, "top": 400, "config": {"depth": 1}}));
    let moves = moves.unwrap()["moves"].take();
    let slot =
        |choice: &Value| (choice["rotation"].clone(), choice["x"].clone(), choice["y"].clone());
    let wanted = (json!("west"), json!(9), json!(1));
    let found = moves.as_array().unwrap().iter().map(|root| &root["placement"]);
    let placement = found.into_iter().find(|p| slot(&p["choice"]) == wanted).unwrap();
    let mut inputs: Vec<&str> =
        placement["path"].as_array().unwrap().iter().map(|input| input.as_str().unwrap()).collect();
    assert!(inputs.contains(&"rotate180"));
    let lock = play(&state, &inputs)["lock"].take();
    assert_eq!(slot(&lock["played"]), wanted);
    assert_eq!(lock["played"], placement["choice"], "the page can send it to explain_move");
    let error = {
        let mut friends = state.clone();
        for key in ["pieces_placed", "ruleset_version"] {
            friends.as_object_mut().unwrap().remove(key);
        }
        friends["ruleset"] = json!("tetris_friends");
        ask(play_json, &json!({"state": friends, "inputs": inputs})).unwrap_err()
    };
    assert!(error.contains("rotate180 is for tetrio_league"), "{error}");
    inputs.pop();
    assert_eq!(play(&state, &inputs)["lock"], Value::Null);
}

#[test]
fn json_play_banks_a_surge_and_sends_it_in_packets() {
    let well = "#########.";
    let state = season_2(&["#.........", well, well, well, well], "IOTSZLJ", json!({"b2b": 4}));
    let upright = ["rotate_cw", "right", "right", "right", "right", "right", "hard_drop"];
    let quad = play(&state, &upright);
    assert_eq!(
        (&quad["b2b_level"], &quad["surge_charge"]),
        (&json!(4), &json!(4)),
        "five in a row"
    );
    assert_eq!(quad["lock"]["outcome"]["attack"], 5);
    assert_eq!(quad["lock"]["position"]["b2b"], 5);

    let garbage = json!([{"lines": 3, "grace_ms": 900, "hole_hint": 0}]);
    let more = json!({"b2b": 5, "garbage": garbage});
    let state = season_2(&["#.........", well], "IOTSZLJ", more);
    let broken = play(&state, &upright);
    let outcome = &broken["lock"]["outcome"];
    assert_eq!(
        (&outcome["surge"], &outcome["attack"], &outcome["sent"]),
        (&json!(4), &json!(4), &json!(1))
    );
    assert_eq!(outcome["packets"], json!([0, 0, 1, 0, 0]), "the oldest packets cancelled three");
    assert_eq!((&broken["b2b_level"], &broken["surge_charge"]), (&json!(0), &json!(0)));
    assert_eq!(broken["lock"]["position"]["garbage"], json!([]));
}

#[test]
fn json_play_scores_spins_of_every_piece() {
    // The O spawned where it cannot move, so turning it in place is a mini spin.
    let mut rows = vec!["....#.....", "####..####", "####..####", "....#....."];
    rows.extend([".........."; 20]);
    let state = season_2(&rows, "OITSZLJ", json!({"b2b": 5, "hold_available": false}));
    let spin = play(&state, &["rotate180", "hard_drop"]);
    let Value::Object(outcome) = &spin["lock"]["outcome"] else { panic!("{spin}") };
    assert_eq!((&outcome["spin"], &outcome["lines"]), (&json!("mini"), &json!(2)));
    assert_eq!(
        (&spin["surge_charge"], outcome.get("surge")),
        (&json!(5), None),
        "the chain goes on"
    );
    let plain = play(&state, &["hard_drop"]);
    assert_eq!(plain["lock"]["outcome"]["surge"], 4, "without the turn it breaks");

    let slot = ["####......", "###...####", "####.#####"];
    let state = season_2(&slot, "TIOSZLJ", json!({"hold_available": false}));
    let moves = ask(search_json, &json!({"state": state, "top": 1})).unwrap();
    let path = moves["moves"][0]["placement"]["path"].as_array().unwrap();
    let path: Vec<&str> = path.iter().map(|input| input.as_str().unwrap()).collect();
    let full = play(&state, &path)["lock"]["outcome"].take();
    assert_eq!(
        (&full["spin"], &full["lines"], &full["attack"]),
        (&json!("full"), &json!(2), &json!(4))
    );
}

#[test]
fn json_play_keeps_every_garbage_batch_on_its_own_clock() {
    let batch = |lines, grace, hole| json!({"lines": lines, "grace_ms": grace, "hole_hint": hole});
    let garbage = json!([batch(10, 334, 2), batch(3, 900, 7)]);
    let state = season_2(&[], "OOOOOOO", json!({"garbage": garbage}));
    let first = play(&state, &["hard_drop"])["lock"].take();
    assert_eq!(first["outcome"]["garbage_risen"], 8);
    let next = &first["position"];
    assert_eq!((&next["garbage_rows"], &next["last_hole"]), (&json!(8), &json!(2)));
    assert_eq!(next["garbage"], json!([batch(2, 0, 2), batch(3, 300, 7)]), "no new wait");
    let second = play(next, &["left", "left", "hard_drop"])["lock"].take();
    assert_eq!(second["outcome"]["garbage_risen"], 5);
    assert_eq!(second["position"]["garbage_rows"], 13);

    // A row clear holds everything back, and more than 20 rows can be in the well.
    let well = ["#########."; 1];
    let mut rows = vec!["........#."];
    rows.extend(["####.#####"; 17]);
    let more = json!({"garbage_rows": 17, "garbage": [batch(8, 0, 4)]});
    let topped =
        play(&season_2(&rows, "OIOTSZL", more), &["left", "left", "left", "left", "hard_drop"]);
    assert_eq!(topped["lock"]["outcome"]["garbage_risen"], 8);
    assert_eq!(
        (&topped["lock"]["position"]["garbage_rows"], &topped["top_out"]),
        (&json!(25), &json!("block_out"))
    );
    assert_eq!(topped["lock"]["position"]["active"], Value::Null, "nothing left to play");
    let more = json!({"garbage": [batch(4, 0, 4)]});
    let cleared = play(
        &season_2(&[&["#........."], &well[..]].concat(), "IOTSZLJ", more),
        &["rotate_cw", "right", "right", "right", "right", "right", "hard_drop"],
    );
    assert_eq!(cleared["lock"]["outcome"]["garbage_risen"], 0);
    assert_eq!(cleared["lock"]["position"]["garbage"], json!([batch(4, 0, 4)]));

    let unknown = season_2(&[], "OITSZLJ", json!({"garbage": [{"lines": 2, "grace_ms": 0}]}));
    let error = ask(play_json, &json!({"state": unknown, "inputs": ["hard_drop"]})).unwrap_err();
    assert!(error.contains("without a hole_hint"), "{error}");
    assert_eq!(play(&unknown, &["left"])["lock"], Value::Null, "only the rise needs the hole");
    assert_eq!(play(&unknown, &[])["rise_if_no_clear"], 2);
}

#[test]
fn json_play_previews_rise_if_no_clear_with_cap_and_delay() {
    let batch = |lines, grace, hole| json!({"lines": lines, "grace_ms": grace, "hole_hint": hole});
    let garbage = json!([batch(6, 0, 9), batch(4, 334, 4), batch(1, 900, 1)]);
    let board =
        ["###....###", "####...###", "###.######", "###.######", "###.######", "###.######"];
    let state = season_2(&board, "LOISZTJ", json!({"garbage_rows": 4, "garbage": garbage}));

    assert_eq!(play(&state, &[])["rise_if_no_clear"], 8, "10 ready rows cap at 8");
    let short =
        ask(play_json, &json!({"state": state, "inputs": [], "config": {"ms_per_piece": 200}}))
            .unwrap();
    assert_eq!(short["rise_if_no_clear"], 6, "the 334 ms batch has not arrived at 200 ms");

    let blocked = season_2(&[], "OOOOOOO", json!({"garbage": [batch(3, 900, 1), batch(5, 0, 2)]}));
    assert_eq!(
        play(&blocked, &[])["rise_if_no_clear"],
        0,
        "a delayed front batch holds back later batches in queue order"
    );

    // Clearing holds every batch back while keeping the 8-row preview for the next piece.
    let cleared = play(&state, &["right", "hard_drop"]);
    assert_eq!(cleared["lock"]["outcome"]["lines"], 1);
    assert_eq!(cleared["lock"]["outcome"]["garbage_risen"], 0);
    assert_eq!(cleared["rise_if_no_clear"], 8);
    assert_eq!(
        cleared["lock"]["position"]["garbage"],
        json!([batch(6, 0, 9), batch(4, 0, 4), batch(1, 300, 1)])
    );

    // Locking without a clear raises 8 rows and leaves 3 queued (2 ready, 1 delayed).
    let no_clear = play(&state, &["left", "left", "left", "hard_drop"]);
    assert_eq!(no_clear["lock"]["outcome"]["lines"], 0);
    assert_eq!(no_clear["lock"]["outcome"]["garbage_risen"], 8);
    assert_eq!(no_clear["rise_if_no_clear"], 3);
    assert_eq!(no_clear["lock"]["position"]["garbage"], json!([batch(2, 0, 4), batch(1, 300, 1)]));
    assert_eq!(play(&no_clear["lock"]["position"], &[])["rise_if_no_clear"], 3);

    // Top-out or no next piece previews zero rise.
    let last = season_2(&[], "O", json!({"garbage": [batch(10, 0, 2)]}));
    assert_eq!(play(&last, &[])["rise_if_no_clear"], 8);
    assert_eq!(play(&last, &["hard_drop"])["rise_if_no_clear"], 0);

    // Non-mutating kernel check.
    let mut kernel = league(&[]);
    receive(&mut kernel, 10, None);
    let before = kernel.key();
    assert_eq!(kernel.rise_if_no_clear(333), 0);
    assert_eq!(kernel.rise_if_no_clear(334), 8);
    assert_eq!(kernel.key(), before);
}

#[test]
fn json_play_counts_the_opener() {
    let well = "#########.";
    let rows = ["#.........", well, well, well, well];
    let upright = ["rotate_cw", "right", "right", "right", "right", "right", "hard_drop"];
    let quad = |placed: u16, sent: u16| {
        let garbage = json!([{"lines": 8, "grace_ms": 0, "hole_hint": 3}]);
        let more = json!({"pieces_placed": placed, "lines_sent": sent, "garbage": garbage});
        let lock = play(&season_2(&rows, "IOTSZLJ", more), &upright)["lock"].take();
        let extra = lock["outcome"]["opener_cancelled"].as_u64().unwrap_or(0);
        (extra, lock["position"]["pieces_placed"].clone(), lock["position"]["lines_sent"].clone())
    };
    assert_eq!(quad(0, 0), (4, json!(1), json!(0)));
    assert_eq!(quad(13, 8), (4, json!(14), json!(0)), "the fourteenth piece still counts");
    assert_eq!(quad(13, 9), (0, json!(14), json!(0)), "more sent than queued");
    assert_eq!(quad(14, 0), (0, json!(14), json!(0)));
    let state = season_2(&["#########."; 4], "IOTSZLJ", json!({"pieces_placed": 5}));
    let perfect = play(&state, &upright)["lock"].take();
    assert_eq!(perfect["outcome"]["packets"], json!([0, 0, 0, 4, 5]), "a perfect clear adds five");
    assert_eq!(perfect["position"]["lines_sent"], 9);
}

/// Plays whole games through JSON alone, next to a kernel that never leaves memory.
#[test]
fn json_play_follows_the_kernel_through_whole_games() {
    let (mut locks, mut lost, mut holds, mut risen) = (0, 0, 0, 0);
    for (seed, rules) in
        (0..48).map(|n| (n, [Rules::tetris_friends(), Rules::tetrio_league(2)][n as usize % 2]))
    {
        let mut rng = TapRng::new(seed);
        let mut game = GameState::new(rules, seed);
        let mut dealer = Dealer::new(seed);
        for piece in dealer.by_ref().take(90) {
            game.apply(Action::Reveal(piece)).unwrap();
        }
        let mut position = json!({"ruleset": rules.ruleset, "board": [], "active": game.active.unwrap().piece,
            "ruleset_version": rules.ruleset_version, "queue": Vec::from(game.queue.clone())});
        while game.active.is_some() && game.top_out.is_none() {
            if rng.draw().is_multiple_of(4) {
                let (lines, hole) = (rng.draw() % 11 + 1, (rng.draw() % 10) as u8);
                receive(&mut game, lines, Some(hole));
                let all: Vec<_> = game.garbage.batches().collect();
                position["garbage"] = json!(all);
            }
            let options = placements(&game);
            // Mostly low placements, so that games last.
            let pick = |rng: &mut TapRng| &options[rng.draw() as usize % options.len()];
            let tried = [(); 6].map(|()| pick(&mut rng));
            let choice = tried.iter().min_by_key(|p| p.choice.piece.y).unwrap();
            game.apply(Action::Elapse { ms: 600 }).unwrap();
            let done = choice.path.iter().map(|&input| game.apply(input).unwrap()).last();
            let Some(Transition::Locked(outcome)) = done else { panic!("{done:?}") };
            let reply = ask(play_json, &json!({"state": position, "inputs": choice.path})).unwrap();
            let lock = &reply["lock"];
            assert_eq!(lock["outcome"], json!(outcome));
            assert_eq!(lock["played"], json!(choice.choice));
            assert_eq!(reply["top_out"], json!(game.top_out));
            assert_eq!(reply["surge_charge"], json!(game.surge_charge));
            assert_eq!(reply["rise_if_no_clear"], json!(game.rise_if_no_clear(600)));
            position = lock["position"].clone();
            assert_eq!(position["hold"], json!(game.hold));
            assert_eq!(position["garbage"], json!(game.garbage.batches().collect::<Vec<_>>()));
            let next = game.active.filter(|_| game.top_out.is_none());
            assert_eq!(position["active"], json!(next.map(|active| active.piece)));
            if let Some(next) = next {
                assert_eq!(
                    play(&position, &[])["active"],
                    json!(next),
                    "it appears in the same place"
                );
            }
            locks += 1;
            holds += u32::from(choice.choice.hold);
            risen += u32::from(outcome.garbage_risen);
        }
        lost += u32::from(game.top_out.is_some());
    }
    assert!(
        locks > 300 && lost > 10 && holds > 50 && risen > 200,
        "{locks} {lost} {holds} {risen}"
    );
}

const RANKS: [&str; 4] = ["DC", "BA", "S", "SSU"];

/// One position for each League topic, its lowest rank and what its text has to say.
fn lessons() -> [(&'static str, &'static str, Value, &'static str, &'static str); 6] {
    let batch = |lines, grace, hole| json!({"lines": lines, "grace_ms": grace, "hole_hint": hole});
    let well = "#########.";
    let notch = ["##.....###", "###.######", "##..######"];
    let dug = [&["###....###", "####...###"][..], &["###.######"; 10]].concat();
    let arrived = json!({"garbage_rows": 10, "garbage": [batch(5, 0, 7), batch(3, 900, 5)]});
    let quads = ["###....###", "#######.##", "#######.##"];
    let opener = json!({"pieces_placed": 4, "garbage": [batch(8, 0, 4)]});
    let wedge = [".........#", "####..####", "###..#####"];
    let bank = ["######....", well, well, well, well];
    [
        (
            "half_turn",
            "DC",
            season_2(&notch, "JOISZTL", json!({})),
            "180° turn",
            "Try a 180° turn.",
        ),
        (
            "garbage_timing",
            "BA",
            season_2(&dug, "LOISZTJ", arrived),
            "Your move lets 5 rows rise",
            "Clear to hold the garbage.",
        ),
        (
            "surge",
            "S",
            season_2(&quads, "IOSZTLJ", json!({"b2b": 5, "garbage": [batch(2, 900, 0)]})),
            "breaks B2B x4 and adds its Surge for an attack of 4 lines: 2 sent and 2 cancelled",
            "Make the Surge count.",
        ),
        (
            "surge",
            "S",
            season_2(&bank, "IOTLJSZ", json!({"b2b": 4, "hold_available": false})),
            "stands at B2B x4 with 4 lines stored for a Surge, against 0",
            "Make the Surge count.",
        ),
        (
            "all_mini",
            "S",
            season_2(&wedge, "SOIZTLJ", json!({"b2b": 2})),
            "All-Mini+ scores a Mini Double that extends back-to-back and sends 2 lines",
            "Turn it last for the spin.",
        ),
        (
            "opener",
            "SSU",
            season_2(&bank, "IOTLJSZ", opener),
            "cancels 8 lines with an attack of 4; your move cancels 0",
            "Cancel double in the opener.",
        ),
    ]
}

#[test]
fn league_reasons_come_from_the_replay_and_wait_for_their_rank() {
    let config = json!({"depth": 3, "width": 60, "extension": 1});
    for (topic, tier, state, says, hint) in lessons() {
        let ranked = json!({"state": state, "config": config, "top": 400});
        let moves = ask(search_json, &ranked).unwrap()["moves"].take();
        let (mut headlines, mut hinted) = (0, false);
        for root in moves.as_array().unwrap().iter().step_by(5) {
            let played = &root["placement"]["choice"];
            for rank in RANKS {
                let (report, said) = explained(&state, played, rank);
                let [best, yours] =
                    ["best_line", "played_line"].map(|line| report[line][0]["outcome"].clone());
                let number = |outcome: &Value, key: &str| outcome[key].as_u64().unwrap_or(0);
                if report["estimated_advantage"]["about_equal"] == true {
                    assert_eq!((said.len(), &report["live_hint"]), (1, &Value::Null));
                    assert_eq!(said[0].0, "verdict");
                }
                for (topic, text) in &said {
                    let backed = match topic.as_str() {
                        "half_turn" => {
                            let turns = |line: &str| report[line][0]["path"].to_string();
                            turns("best_line").contains("rotate180")
                        }
                        "garbage_timing" => {
                            number(&yours, "garbage_risen") > 0
                                && number(&best, "garbage_risen") == 0
                                && number(&best, "lines") > 0
                        }
                        "surge" if text.contains("breaks") => {
                            number(&best, "surge") > number(&yours, "surge")
                        }
                        "surge" => number(&best, "surge") == 0,
                        "all_mini" => best["spin"] == "mini" && number(&best, "lines") > 0,
                        "opener" => {
                            number(&best, "opener_cancelled") > number(&yours, "opener_cancelled")
                        }
                        _ => true,
                    };
                    assert!(backed, "{topic}: {text}");
                }
                let lowest = |words: &str| match words {
                    "opener" => 3,
                    _ => 2,
                };
                let at = RANKS.iter().position(|each| *each == rank).unwrap();
                let minis = ["I", "J", "L", "O", "S", "Z"].map(|piece| format!("{piece}-Spin"));
                let minis = minis.iter().map(String::as_str);
                for words in ["Surge", "All-Mini", "opener"].into_iter().chain(minis) {
                    let heard = said.iter().any(|(_, text)| text.contains(words));
                    assert!(!heard || at >= lowest(words), "{words} at {rank}: {said:?}");
                }
                if rank == tier && said[0].0 == topic {
                    headlines += 1;
                    hinted |= report["live_hint"] == hint;
                }
                if rank == tier && said.iter().any(|(_, text)| text.contains(says)) {
                    headlines += 100;
                }
            }
        }
        assert!(headlines > 100, "{topic}: {headlines} for {says}");
        assert!(hinted || says.contains("stands at"), "{topic} never gave its hint");
    }
}

/// The best move is an S-Spin Mini, and every sentence about it uses its name.
#[test]
fn reports_name_an_all_mini_spin_from_rank_s_on() {
    let lessons = lessons();
    let state = &lessons.iter().find(|lesson| lesson.0 == "all_mini").unwrap().2;
    let config = json!({"depth": 3, "width": 60, "extension": 1});
    let ranked = json!({"state": state, "config": config, "top": 400});
    let moves = ask(search_json, &ranked).unwrap()["moves"].take();
    let played = &moves.as_array().unwrap().last().unwrap()["placement"]["choice"];
    for (rank, named) in RANKS.into_iter().zip([false, false, true, true]) {
        let (report, said) = explained(state, played, rank);
        assert_eq!(report["best_line"][0]["outcome"]["spin"], "mini");
        let says = |words: &str| said.iter().any(|(_, text)| text.contains(words));
        assert_eq!(says("S-Spin Mini"), named, "{rank}: {said:?}");
        assert!(named || says("playing the S in columns"), "{rank}: {said:?}");
    }
}

#[test]
fn league_reasons_never_use_a_hole_nobody_knows() {
    let (_, _, mut request, _, _) = lessons().into_iter().nth(1).unwrap();
    for batch in request["garbage"].as_array_mut().unwrap() {
        batch.as_object_mut().unwrap().remove("hole_hint");
    }
    let mut timed = 0;
    let moves = ask(search_json, &json!({"state": request, "top": 400, "config": {"depth": 1}}));
    for root in moves.unwrap()["moves"].as_array().unwrap().iter().step_by(4) {
        let (report, said) = explained(&request, &root["placement"]["choice"], "SSU");
        let risen = report["played_line"][0]["outcome"]["garbage_risen"].as_u64().unwrap();
        timed += usize::from(said.iter().any(|(topic, _)| topic == "garbage_timing"));
        if risen > 0 {
            assert_eq!(report["played_line"].as_array().unwrap().len(), 1, "it stops at the rise");
            let facts = report["proven_facts"].to_string();
            for hidden in ["bumpiness", "i_dependency", "t_spin_lines"] {
                assert!(!facts.contains(hidden), "{facts}");
            }
        }
    }
    assert!(timed > 0);
}

#[test]
fn friends_reports_have_no_league_facts_or_topics() {
    for (_, _, state, _, _) in lessons() {
        let mut state = state;
        for key in ["ruleset_version", "pieces_placed"] {
            state.as_object_mut().unwrap().remove(key);
        }
        state["ruleset"] = json!("tetris_friends");
        let moves = ask(search_json, &json!({"state": state, "top": 400, "config": {"depth": 1}}));
        for root in moves.unwrap()["moves"].as_array().unwrap().iter().step_by(6) {
            let (report, _) = explained(&state, &root["placement"]["choice"], "SSU");
            let report = report.to_string();
            for league in ["surge", "Surge", "opener", "180", "all_mini", "All-Mini", "timing"] {
                assert!(!report.contains(league), "{league}: {report}");
            }
        }
    }
}
