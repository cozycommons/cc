mod oracle;

use std::collections::BTreeMap;

use oracle::Oracle;
use tetris_engine::*;

type Seen = BTreeMap<String, u32>;

const PLACEMENTS_PER_HALF: u32 = 50_000;

fn random(rng: &mut TapRng, below: u32) -> u32 {
    u32::from(rng.draw()) % below
}

/// Starting wells: empty, perfect-clear gap, quad well, T double, T triple, cheese and tower.
fn well(kind: u32, rng: &mut TapRng) -> [[bool; 10]; 64] {
    let hole: [u32; 64] = std::array::from_fn(|_| random(rng, 10));
    let filled = |x: usize, y: usize| match (kind, y) {
        (1, 0..2) => x > 1,
        (2, 0..12) => x != 9,
        (3, 0) | (4, 0 | 2) => x != 4,
        (3, 1) => !(3..6).contains(&x),
        (3, 2) => x == 3,
        (4, 1) => x != 4 && x != 5,
        (4, 4) => x == 4,
        (5, 0..9) => x as u32 != hole[y],
        (6, 0..60) => x == 0,
        _ => false,
    };
    std::array::from_fn(|y| std::array::from_fn(|x| filled(x, y)))
}

/// Names every field, so adding one to the state breaks this until it is compared too.
fn assert_same(game: &GameState, oracle: &Oracle) {
    #[rustfmt::skip]
    let GameState {
        rules, board, active, hold, hold_available, queue, queue_cursor, bag, combo, b2b,
        garbage, garbage_rows, surge_charge, opener_pieces_placed, top_out,
    } = game;
    for (y, row) in oracle.grid.iter().enumerate() {
        for (x, &filled) in row.iter().enumerate() {
            assert_eq!(board.is_filled(x as i8, y as i8), filled, "cell {x},{y}");
        }
        assert_eq!(oracle.garbage[y], y < *garbage_rows as usize, "garbage row {y}");
    }
    let active = active.map(|p| {
        let mut cells = p.cells().map(|(x, y)| (x.into(), y.into())).to_vec();
        cells.sort_unstable();
        (p.piece, p.rotation as usize, p.spin, p.fifth_kick, cells)
    });
    let falling = oracle.falling.as_ref();
    assert_eq!(active, falling.map(|p| (p.piece, p.turn, p.spin, p.fifth, p.cells())));
    assert_eq!((*hold, *hold_available), (oracle.hold, !oracle.held));
    assert_eq!(*queue_cursor as usize, oracle.taken);
    assert!(queue.iter().eq(&oracle.revealed[oracle.taken..]));
    let bag_so_far = &oracle.revealed[oracle.revealed.len() / 7 * 7..];
    assert!(Piece::ALL.iter().all(|piece| bag.contains(*piece) != bag_so_far.contains(piece)));
    assert_eq!((*combo, *b2b, *top_out), (oracle.combo, oracle.b2b, oracle.over));
    assert!(garbage.batches().eq(&oracle.batches()), "{garbage:?} {:?}", oracle.batches());
    assert_eq!(garbage.hole_history(), (oracle.hole, oracle.random));
    let Rules { ruleset, ruleset_version, speed_milli, all_mini_plus } = *rules;
    assert_eq!((ruleset, ruleset_version, all_mini_plus), (Ruleset::TetrisFriends, 1, false));
    assert_eq!(u64::from(speed_milli.get()), oracle.speed_milli);
    assert_eq!((*surge_charge, *opener_pieces_placed), (0, 0));
}

/// Tries random key paths on copies and usually keeps the one that attacks most and stacks best.
fn choose_path(game: &GameState, rng: &mut TapRng) -> Vec<Action> {
    let keys = [Action::RotateCw, Action::RotateCcw, Action::Left, Action::Right];
    let mut best = (i32::MIN, Vec::new());
    for _ in 0..if random(rng, 5) == 0 { 1 } else { 24 } {
        let mut path = vec![keys[random(rng, 2) as usize]; random(rng, 3) as usize];
        path.extend(vec![keys[2 + random(rng, 2) as usize]; random(rng, 6) as usize]);
        if random(rng, 2) == 0 {
            path.extend(vec![Action::SoftDrop; 12 + random(rng, 9) as usize]);
            path.extend((0..random(rng, 4)).map(|_| keys[random(rng, 4) as usize]));
        }
        path.push(Action::HardDrop);
        let mut trial = game.clone();
        let last = path.iter().map(|&action| trial.apply(action).unwrap()).last();
        let Some(Transition::Locked(lock)) = last else { unreachable!() };
        let stack = |c: &u64| 4 * c.count_ones() as i32 - 5 * (64 - c.leading_zeros() as i32);
        let score =
            40 * i32::from(lock.attack) + trial.board.columns().iter().map(stack).sum::<i32>();
        if score > best.0 {
            best = (score, path);
        }
    }
    best.1
}

/// The generator keeps 16 seed bits, so the halves must start less than 65,536 games apart.
#[test]
fn bitboards_match_the_row_grid_for_100_000_placements() {
    let halves = [0, 30_000].map(|start| std::thread::spawn(move || compare(start)));
    let seen = halves.map(|half| half.join().unwrap());
    println!("{seen:#?}");
    let expected = "None 1|None 2|None 3|None 4|Mini 1|Full 1|Full 2|Full 3|hold into empty\
        |hold into occupied|back-to-back|perfect clear|partial cancel|full cancel|whole rise\
        |split rise|BlockOut|LockOut|PushedOut";
    for event in expected.split('|') {
        assert!(seen.iter().any(|half| half.contains_key(event)), "never produced {event:?}");
    }
}

/// Applies one action to both engines, compares them, and counts what happened.
fn step(game: &mut GameState, oracle: &mut Oracle, action: Action, seen: &mut Seen) {
    if game.top_out.is_some() {
        return;
    }
    let held = game.hold.map_or("empty", |_| "occupied");
    let result = game.apply(action).unwrap();
    assert_eq!(result, oracle.step(action), "{action:?}");
    assert_same(game, oracle);
    let mut events = vec!["transitions".to_string()];
    events.extend(game.top_out.map(|top_out| format!("{top_out:?}")));
    if (action, result) == (Action::Hold, Transition::Done) {
        events.push(format!("hold into {held}"));
    }
    if let Transition::Locked(lock) = result {
        events.extend(["placements".into(), format!("{:?} {}", lock.spin, lock.lines)]);
        let (cut, left) = (lock.attack > lock.sent, game.garbage.lines() > 0);
        let happened = [
            (lock.back_to_back, "back-to-back"),
            (lock.perfect_clear, "perfect clear"),
            (cut, if left { "partial cancel" } else { "full cancel" }),
            (lock.garbage_risen > 0, if left { "split rise" } else { "whole rise" }),
        ];
        events.extend(happened.iter().filter(|event| event.0).map(|event| event.1.into()));
    }
    for event in events {
        *seen.entry(event).or_default() += 1;
    }
}

/// Plays games of up to 80 pieces, numbered from `first_game`, through both engines.
fn compare(first_game: u32) -> Seen {
    let mut rng = TapRng::new(0x5eed + first_game);
    let mut seen = Seen::new();
    let mut number = first_game;
    while seen.get("placements") < Some(&PLACEMENTS_PER_HALF) {
        number += 1;
        let grid = well(number % 7, &mut rng);
        let speed = [1000, 1500, 700][random(&mut rng, 3) as usize];
        let rules = Rules { speed_milli: speed.try_into().unwrap(), ..Rules::tetris_friends() };
        let mut game = GameState::new(rules, number);
        let columns = std::array::from_fn(|x| (0..64).map(|y| u64::from(grid[y][x]) << y).sum());
        game.board = Board::from_columns(columns);
        let mut oracle = Oracle::new(grid, speed, number);
        let mut dealer = Dealer::new(number);
        for _ in 0..80 {
            while game.queue.len() < 5 && game.top_out.is_none() {
                step(&mut game, &mut oracle, Action::Reveal(dealer.next().unwrap()), &mut seen);
            }
            if random(&mut rng, 3) == 0 {
                let hole_hint = (random(&mut rng, 8) == 0).then(|| random(&mut rng, 10) as u8);
                let lines = random(&mut rng, 13) as u16;
                step(&mut game, &mut oracle, Action::Receive { lines, hole_hint }, &mut seen);
            }
            let ms = [0, 333, 334, 499, 500, 501, 714, 715][random(&mut rng, 8) as usize];
            step(&mut game, &mut oracle, Action::Elapse { ms }, &mut seen);
            for _ in 0..if random(&mut rng, 6) == 0 { 2 } else { 0 } {
                step(&mut game, &mut oracle, Action::Hold, &mut seen);
            }
            if game.top_out.is_some() {
                break;
            }
            for action in choose_path(&game, &mut rng) {
                step(&mut game, &mut oracle, action, &mut seen);
            }
        }
    }
    seen
}
