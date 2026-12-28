use tetris_engine::*;

/// Rows are listed top first. Six pieces from `seed` are revealed, and the first one is active.
pub fn game(rows: &[&str], seed: u32) -> GameState {
    let mut columns = [0; WIDTH];
    for (y, row) in rows.iter().rev().enumerate() {
        for (x, _) in row.bytes().enumerate().filter(|cell| cell.1 == b'#') {
            columns[x] |= 1 << y;
        }
    }
    let mut game = GameState::new(Rules::tetris_friends(), seed);
    game.board = Board::from_columns(columns);
    for piece in Dealer::new(seed).take(6) {
        game.apply(Action::Reveal(piece)).unwrap();
    }
    game
}

/// Leaves no choice but to place `piece` now, with no T, I, J or L to come.
#[allow(dead_code)]
pub fn forced(rows: &[&str], piece: Piece) -> GameState {
    let mut game = with_active(game(rows, 1), piece);
    game.hold_available = false;
    game.queue = [Piece::S, Piece::Z, Piece::O, Piece::Z, Piece::S].into();
    game
}

/// The active piece becomes `piece` at the usual spawn.
pub fn with_active(mut game: GameState, piece: Piece) -> GameState {
    game.active = Some(ActivePiece::new(piece, 4, 19));
    game
}

pub const T_DOUBLE: [&str; 3] = ["####......", "###...####", "####.#####"];
pub const T_TRIPLE: [&str; 5] =
    ["....#.....", "..........", "####.#####", "####..####", "####.#####"];

#[allow(dead_code)]
pub const REGIMES: [&str; 4] = ["flat", "high stack", "T-spin tuck", "garbage defence"];

/// Position `seed` of a frozen regime. They differ in pieces, and every other one has a hold.
#[allow(dead_code)]
pub fn position(regime: &str, seed: u32) -> GameState {
    let mut game = match regime {
        "flat" => game(&["##......##", "####..####"], seed),
        "high stack" => {
            let mut rows = vec!["##.....#..", "####..###.", "#########."];
            rows.extend(["####.####.", "#########.", "##.######.", "#########."].repeat(3));
            game(&rows, seed)
        }
        "T-spin tuck" => {
            let rows = if seed % 4 < 2 { &T_DOUBLE[..] } else { &T_TRIPLE };
            with_active(game(rows, seed), Piece::T)
        }
        _ => {
            let mut rows = vec!["##.....###", "####.#####", "###.######"];
            rows.extend(["######.###"; 6]);
            let mut game = game(&rows, seed);
            game.garbage_rows = 6;
            game.apply(Action::Receive { lines: 4, hole_hint: None }).unwrap();
            game.apply(Action::Elapse { ms: 300 }).unwrap();
            game
        }
    };
    if seed % 2 == 1 {
        game.hold = Some(Piece::ALL[seed as usize % 7]);
    }
    game
}
